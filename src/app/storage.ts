import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import type { Store } from '../storage/database.js';
import { runApprovalStickinessSweep } from '../approval/gate/sweep.js';
import type { SettingValue } from './platform-settings.js';
import type { Manager } from '../projects/service.js';
import { superAdmin, type Actor } from './auth.js';
import { RetentionCleanup, resolveCiDeliveryRetentionFromEnv, retentionBounds, retentionDefaults, retentionSettings, saveRetention } from '../storage/retention.js';
import { fail, HttpError, type Json } from '../core/security.js';
import type { StallMonitor } from '../core/stalls.js';
import type { DispatchBacklogMonitor } from '../dispatch/backlog.js';
import type { RuntimeHealthMonitor } from '../core/runtime-health.js';
import type { ResourceMetrics } from '../core/resource-metrics.js';
import { diskState, noteTaskUsage } from '../storage/disk.js';
import { storageFootprint, type Footprint, type Category } from '../../manager/storage-footprint.mjs';
import {
  DEFAULT_STORAGE_SCAN_TIME,
  DEFAULT_STORAGE_SCAN_TIMEZONE,
  DEFAULT_STORAGE_SCAN_WINDOW_MS,
  defaultStorageScanSchedule,
  isDailyScanDue,
  nextScheduledSlotMs,
  normalizeStorageScanSchedule,
  parseStorageScanScheduleInput,
  type StorageScanSchedule,
} from '../../manager/storage-schedule.mjs';
import { machineSample, storageOverview, type MachineSample } from '../storage/overview.js';
import { ManualReclaim } from '../storage/reclaim.js';
import { computeStorageDbSnapshot, computeTaskWorkspaces, databaseStats, type StorageComputerClassifyInput } from './storage-snapshot.js';
import { projectToolUsage, projectToolsQuotaBytes } from '../projects/tools.js';
import { queryStats } from '../db/query-stats.js';
import { slowStatements } from '../storage/sql-telemetry.js';
import { openFiles, usageRows } from '../storage/repo/trajectories.js';
import { channelGet } from '../channels/repo.js';

/** An object a platform setting holds, or an empty one. */
const objectSetting = (store: Store, key: 'workspace_cleanup') => {
  const value = store.settings.get(key);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
};

// The storage page (#436, #671): every kind of storage the bot uses. Per project, what its trajectory files, records and
// blobs take on the control plane, its runner-call files in the manager, and its project computer's work volume (task
// workspaces by retention class, runner journal, git store, HOME caches, other files). For platform administrators also
// the two PostgreSQL databases (size, largest tables, dead rows), the control plane's git cache and public boards, the data disk with
// Docker's images, containers, build cache, the volumes outside what is already counted and the assistant HOME, "other"
// (used less everything known), what can be reclaimed and what the last
// cleanups freed, and an alert for each data disk below its reserve, when background writes pause.
//
// A page load reads the counters added when files close (trajectory_usage in PostgreSQL, a few rows per project
// updated every ten seconds), one statfs and a
// snapshot the background refresh keeps: it never walks files or scans tables. The refresh (every five minutes) sizes
// the files still open, reads the database's statistics views, asks the manager for its numbers (which carry the computers' last volume scans and Docker's
// usage, both measured once per day at the configured local scan time), classifies each newly scanned computer's task
// directories, and measures the control-plane directories with du once per day at the same configured local scan time.

interface Usage { count: number; bytes: number }
interface Measured { bytes: number | null; measured_at: string }
// manager_error: why the last refresh could not read the manager (null once a read succeeds); manager_read_at: when the
// numbers in `manager` and `computers` were read, kept as they are across a failed refresh (#793).
interface Snapshot { refreshed_at: string; control: Json; manager: Json | null; open: Record<string, Usage>; computers: Record<string, Json>; cleanup: Record<string, Json>;
  unfinished: Record<string, Json>; project_tools: Record<string, Json>; manager_error: string | null; manager_read_at: string | null }

const run = (command: string, args: string[], timeout: number) => new Promise<{ error: Error | null; stdout: string }>(resolve =>
  execFile(command, args, { timeout, maxBuffer: 65536 }, (error, stdout) => resolve({ error, stdout: String(stdout) })));
/** Disk space a directory uses, measured at the lowest CPU priority; 0 when it does not exist, null when du failed. */
export async function directoryBytes(path: string, timeoutMs = 10 * 60_000): Promise<number | null> {
  if (!existsSync(path)) return 0;
  const { error, stdout } = await run('nice', ['-n', '19', 'du', '-skx', '--', path], timeoutMs), kib = Number(stdout.split('\t')[0]);
  return error || !Number.isFinite(kib) ? null : kib * 1024;
}

export class StorageReport {
  private footprint: Footprint | null = null;
  private machine: MachineSample | null = null;
  private readonly reclaim: ManualReclaim;
  private snapshot: Snapshot | null = null;
  private refreshing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  // The directories measured with du (once per day at the configured local time), and each computer's classification by the scan it came from.
  private directories: { at: number; values: Record<string, Measured> } = { at: 0, values: {} };
  private scanScheduleCache: StorageScanSchedule;
  footprintIntervalMs: number | null = null;
  private readonly classified = new Map<string, { scanned_at: string; value: Json | null }>();
  private readonly unfinishedCache = new Map<string, { scanKey: string; at: number; value: Json | null }>();
  private readonly machineDirectory?: string;
  private readonly extra: string[];
  private readonly paths: Record<string, string>;
  constructor(private readonly store: Store, private readonly manager?: Manager, paths: { git_cache?: string; public_boards?: string; homes?: string; tools?: string; project_tools?: string; skill_store?: string; machine?: string } = {},
    // The approval gate's sweep is the retention cleanup's second daily task; the two never affect each other.
    retention = new RetentionCleanup(store, manager, { daily: () => runApprovalStickinessSweep({ store }) }), workspaces?: { run(): Promise<{ count: number; bytes: number; failed: number }> },
    private readonly stalls?: StallMonitor, private readonly dispatchBacklog?: DispatchBacklogMonitor, private readonly runtimeHealth?: RuntimeHealthMonitor,
    private readonly resourceMetrics?: ResourceMetrics) {
    this.machineDirectory = paths.machine;
    this.extra = [paths.homes, paths.tools].filter((path): path is string => Boolean(path));
    this.reclaim = new ManualReclaim(store, retention, manager, workspaces, async () => {
      await this.refreshing;
      this.directories.at = 0;
      this.unfinishedCache.clear();
      await this.refresh({ forceFootprint: true });
    });
    const data = store.trajectories.root ? dirname(store.trajectories.root) : null;
    this.paths = Object.fromEntries(Object.entries({ git_cache: paths.git_cache ?? (data && join(data, 'git-cache')), public_boards: paths.public_boards ?? (data && join(data, 'public-boards')), browser_evidence: data && join(data, 'browser-evidence'), channel_resources: data && join(data, 'channel-resources'), channel_cards: data && join(data, 'channel-cards'), feedback: store.path === ':memory:' ? undefined : store.feedbackDir, caretaking: store.path === ':memory:' ? undefined : store.caretakingDir, sync_blobs: store.path === ':memory:' ? undefined : store.syncBlobsDir, webhook_bodies: store.path === ':memory:' ? undefined : store.webhookBodiesDir, ...(paths.project_tools ? { project_tools: paths.project_tools } : {}), ...(paths.skill_store ? { skill_store: paths.skill_store } : {}) })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    this.scanScheduleCache = this.loadScanSchedule();
    if (store.path !== ':memory:') this.hydrateFootprint();
  }

  private loadScanSchedule(): StorageScanSchedule {
    try {
      const saved = this.store.settings.get('storage_scan_schedule');
      if (saved) return normalizeStorageScanSchedule(saved, defaultStorageScanSchedule());
    } catch {}
    return defaultStorageScanSchedule();
  }

  private hydrateFootprint(): void {
    try {
      const saved = this.store.settings.get('storage_footprint') as unknown as Footprint | undefined;
      if (!saved) return;
      const measuredAt = saved && typeof saved === 'object' && typeof saved.measured_at === 'string' ? Date.parse(saved.measured_at) : NaN;
      if (!Number.isFinite(measuredAt) || measuredAt <= 0 || !Array.isArray(saved.entries)) return;
      this.footprint = saved;
      const values: Record<string, Measured> = {};
      for (const key of Object.keys(this.paths)) {
        values[key] = {
          bytes: saved.entries.find(row => row.label === key)?.bytes ?? null,
          measured_at: saved.measured_at,
        };
      }
      this.directories = { at: measuredAt, values };
    } catch {}
  }

  scanScheduleView(now = Date.now()): Json {
    const current = this.scanScheduleCache;
    return {
      time: current.time,
      timezone: current.timezone,
      next_run_at: new Date(nextScheduledSlotMs(now, current)).toISOString(),
      window_hours: Math.round(DEFAULT_STORAGE_SCAN_WINDOW_MS / 3600_000),
      defaults: { time: DEFAULT_STORAGE_SCAN_TIME, timezone: DEFAULT_STORAGE_SCAN_TIMEZONE },
    };
  }

  /** Refreshes now and then every intervalMs; call after the service listens. */
  start(intervalMs = 5 * 60_000): void {
    void this.refresh().catch(error => console.error('[storage] refresh failed:', error));
    this.timer = setInterval(() => void this.refresh().catch(error => console.error('[storage] refresh failed:', error)), intervalMs);
    this.timer.unref?.();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.reclaim.settle();
    await this.refreshing;
  }

  refresh(options: { forceFootprint?: boolean; now?: number } = {}): Promise<void> {
    return this.refreshing ??= (async () => {
      try {
        const now = options.now ?? Date.now();
        // A read that fails keeps the numbers the manager gave last (#793): a timeout or a 5xx must not turn the project
        // computers, its database and disk figures and its alerts into "unknown" until it answers again.
        const previous = this.snapshot;
        let manager = previous?.manager ?? null, managerError: string | null = null, managerReadAt = previous?.manager_read_at ?? null;
        if (this.manager) {
          try {
            manager = await this.manager.call('GET', '/v1/storage') as Json;
            managerReadAt = new Date().toISOString();
            const remoteSchedule = manager?.scan_schedule as Record<string, unknown> | undefined;
            if (remoteSchedule && typeof remoteSchedule === 'object'
              && (remoteSchedule.time !== this.scanScheduleCache.time || remoteSchedule.timezone !== this.scanScheduleCache.timezone)) {
              const synced = await this.manager.call('PUT', '/v1/storage/scan-schedule', { ...this.scanScheduleCache }).catch(() => null);
              if (synced) manager = { ...manager, scan_schedule: synced };
            }
          }
          catch (error) {
            // Only the client's own code leaves the server: an unexpected error's message may carry a host, an address or
            // text out of a manager response, and the API never returns those (docs/design/console-and-api.md).
            managerError = error instanceof HttpError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : 'manager_unavailable';
          }
        }
        this.machine = await machineSample(this.machineDirectory);
        const dueFootprint = Boolean(options.forceFootprint)
          || (this.footprintIntervalMs !== null
            ? now - this.directories.at >= this.footprintIntervalMs
            : isDailyScanDue(this.directories.at, now, this.scanScheduleCache));
        if (dueFootprint) {
          const measuredAtIso = options.now !== undefined ? new Date(now).toISOString() : new Date().toISOString();
          const values: Record<string, Measured> = {};
          if (this.store.path !== ':memory:') {
            const locations: [Category, string, boolean?, string?][] = [
              ['trajectories', this.store.trajectories.root, true], ['trajectories', this.store.trajectories.blobs],
              ['other', this.store.trajectories.results.root], ...this.extra.map(path => ['other', path] as [Category, string]),
              ...Object.entries(this.paths).map(([name, path]) => ['other', path, name === 'project_tools', name] as [Category, string, boolean, string]),
            ];
            // The database is in PostgreSQL's volume, out of reach: what else /data holds (an SQLite file left from
            // before the move included) counts as "other".
            const measured = await storageFootprint(null, locations, dirname(this.store.path));
            this.footprint = options.now !== undefined ? { ...measured, measured_at: measuredAtIso } : measured;
            try {
              if (!this.store.isClosed) await this.store.settings.set('storage_footprint', this.footprint as unknown as SettingValue);
            } catch {}
          }
          const timestamp = this.footprint?.measured_at ?? measuredAtIso;
          for (const key of Object.keys(this.paths)) values[key] = {
            bytes: this.footprint?.entries.find(row => row.label === key)?.bytes ?? null,
            measured_at: timestamp,
          };
          this.directories = { at: options.now !== undefined ? now : Date.now(), values };
        }
        // Identify which computers need workspace classification and which repositories already have fresh unfinished caches.
        const managerComputers = !managerError && Array.isArray(manager?.computers) ? manager!.computers as Record<string, any>[] : [];
        const scannedTasks = new Map<string, { scanned_at: string; tasks?: { name: string; bytes: number }[] }>();
        const scannedTasksRecord: Record<string, { name: string; bytes: number }[]> = {};
        const classify: StorageComputerClassifyInput[] = [];
        for (const row of managerComputers) {
          const repo = String(row.repository_id);
          const tasks = Array.isArray(row.result?.tasks) ? row.result.tasks : undefined;
          scannedTasks.set(repo, { scanned_at: String(row.scanned_at || ''), tasks });
          if (tasks) scannedTasksRecord[repo] = tasks;
          const prevClass = this.classified.get(repo);
          if ((!prevClass || prevClass.scanned_at !== row.scanned_at) && Array.isArray(tasks)) {
            classify.push({ repository_id: repo, tasks });
          }
        }
        const nowMs = Date.now();
        const cachedUnfinishedRepos: string[] = [];
        for (const [repoId, cached] of this.unfinishedCache) {
          const scanKey = scannedTasks.get(repoId)?.scanned_at ?? '';
          if (cached.scanKey === scanKey && nowMs - cached.at < 60_000) cachedUnfinishedRepos.push(repoId);
        }
        const toolsFootprint = (this.footprint?.entries.find(row => row.label === 'project_tools')?.projects ?? {}) as Record<string, number>;
        const snapshotInput = {
          classify,
          scanned_tasks: scannedTasksRecord,
          cached_unfinished_repos: cachedUnfinishedRepos,
          tools_footprint: toolsFootprint,
          tools_quota_bytes: projectToolsQuotaBytes(this.store),
          tools_usage: await projectToolUsage(this.store),
        };
        const dbSnapshot = computeStorageDbSnapshot(this.store, snapshotInput);
        // A failed read keeps the figures of the last one, with the error beside them.
        let database = (previous?.control as Record<string, any> | undefined)?.database ?? null, databaseError: string | null = null;
        try { database = await databaseStats(this.store.pg); }
        catch (error) {
          console.error('[storage] reading the database statistics failed:', error);
          const code = (error as { code?: unknown })?.code;
          databaseError = typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'database_unavailable';
        }
        const taskWorkspaces = await computeTaskWorkspaces(this.store, snapshotInput, dbSnapshot.repository_ids);

        const open: Record<string, Usage> = {};
        for (const row of await openFiles(this.store.pg)) {
          let bytes = 0;
          try { bytes = (await stat(join(this.store.trajectories.root, row.path))).size; } catch {}
          const entry = open[row.repository_id ?? ''] ??= { count: 0, bytes: 0 };
          entry.count++;
          entry.bytes += bytes;
        }

        // A failed read keeps the computers of the last one; only a read that answered replaces them.
        const computers: Record<string, Json> = managerError ? { ...(previous?.computers ?? {}) } : {};
        if (!managerError) {
          for (const row of managerComputers) {
            const repo = String(row.repository_id), result = (row.result ?? {}) as Record<string, any>, { tasks, ...scan } = result;
            let classes = this.classified.get(repo);
            if (!classes || classes.scanned_at !== row.scanned_at) {
              const value = Object.hasOwn(taskWorkspaces.classified, repo) ? taskWorkspaces.classified[repo]! : null;
              if (Array.isArray(tasks)) {
                try { await noteTaskUsage(this.store, repo, tasks); }
                catch (error) { console.error(`[storage] recording project ${repo} task usage failed:`, error); }
              }
              this.classified.set(repo, classes = { scanned_at: String(row.scanned_at), value });
            }
            computers[repo] = { ...scan, generation: row.generation, scanned_at: row.scanned_at, workspaces: classes.value };
          }
        }

        const unfinished: Record<string, Json> = {};
        const finishedAt = Date.now();
        for (const repoId of dbSnapshot.repository_ids) {
          const scanKey = scannedTasks.get(repoId)?.scanned_at ?? '';
          let cached = this.unfinishedCache.get(repoId);
          if (Object.hasOwn(taskWorkspaces.unfinished, repoId)) {
            cached = { scanKey, at: finishedAt, value: taskWorkspaces.unfinished[repoId]! };
            this.unfinishedCache.set(repoId, cached);
          }
          if (cached?.value) unfinished[repoId] = cached.value;
        }

        this.snapshot = {
          refreshed_at: new Date().toISOString(),
          open,
          manager,
          computers,
          // What each project's last workspace sweep freed (platform settings, written by the sweep).
          cleanup: objectSetting(this.store, 'workspace_cleanup') as Record<string, Json>,
          unfinished,
          project_tools: dbSnapshot.project_tools,
          manager_error: managerError,
          manager_read_at: managerReadAt,
          control: {
            database, database_error: databaseError,
            disk: this.disk(),
            directories: this.directories.values,
          },
        };
      } finally { this.refreshing = undefined; }
    })();
  }

  /** The control plane's data disk now (one statfs, cached for a few seconds). */
  private disk(): Json | null {
    return (this.store.disk?.check() ?? (this.store.trajectories.root ? diskState(dirname(this.store.trajectories.root)) : null)) as Json | null;
  }

  async api(user: Actor, method: string, path: string, input: Json = {}, query?: URLSearchParams): Promise<Json | undefined> {
    if (path === '/api/storage/precompiled-images') {
      superAdmin(user);
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      if (!this.manager) return { images: [], queue_length: 0, active_build: null };
      return this.manager.call('GET', '/v1/precompiled-images');
    }
    if (path === '/api/storage/precompiled-images/prune') {
      superAdmin(user);
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      if (!this.manager) fail(503, 'manager_not_configured');
      const result = await this.manager!.call('POST', '/v1/precompiled-images/prune', {});
      this.store.audit(user.id, 'storage.precompiled_images_pruned', 'precompiled_images');
      const list = await this.manager!.call('GET', '/v1/precompiled-images').catch(() => null);
      return { ...result, ...(list ?? {}) };
    }
    if (path === '/api/storage/reclaim') {
      superAdmin(user);
      if (method === 'POST') return await this.reclaim.start(user.id);
      if (method === 'GET') return this.reclaim.state();
      return fail(405, 'method_not_allowed');
    }
    if (path === '/api/storage/dispatch-backlog') {
      superAdmin(user);
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      return { dispatch_backlog: this.dispatchBacklog?.status() ?? null };
    }
    if (path === '/api/storage/metrics') {
      superAdmin(user);
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      return this.resourceMetrics ? await this.resourceMetrics.view(query?.get('range') ?? '24h') : fail(503, 'resource_metrics_unavailable');
    }
    if (path === '/api/storage/retention') return this.retention(user, method, input);
    if (path === '/api/storage/scan-schedule') return this.scanSchedule(user, method, input);
    if (path !== '/api/storage' || method !== 'GET') return undefined;
    // While the production sampler warms up, return an explicitly incomplete overview without waiting on du.
    if (!this.snapshot && !this.timer) await this.refresh().catch(() => {});
    return await this.view(user);
  }

  /** Daily disk-scan schedule (platform administrators only): GET reads the active schedule, PUT validates, persists, audits, and syncs to manager. */
  private async scanSchedule(user: Actor, method: string, input: Json): Promise<Json> {
    superAdmin(user);
    if (method === 'PUT') {
      let saved: StorageScanSchedule;
      try { saved = parseStorageScanScheduleInput(input, this.scanScheduleCache); }
      catch (error) { return fail(400, (error as { code?: string })?.code || 'invalid_storage_scan_schedule'); }
      await this.store.pg.transaction(async () => {
        await this.store.settings.set('storage_scan_schedule', { ...saved }, user.id);
        this.store.audit(user.id, 'storage.scan_schedule.updated', 'storage_scan_schedule');
      });
      this.scanScheduleCache = saved;
      const managerSynced = this.manager
        ? await this.manager.call('PUT', '/v1/storage/scan-schedule', { ...saved }).then(() => true, () => false)
        : true;
      return { ...this.scanScheduleView(), manager_synced: managerSynced };
    }
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return this.scanScheduleView();
  }

  /**
   * Cleanup by days (#671), platform administrators only: the settings with their defaults and bounds, the projects a
   * trajectory window can be set for, the last daily cleanup, and the group chats' own retention (set per chat in the
   * channel console), shown here so every window is in one place. PUT saves a change (validated, audited).
   */
  private async retention(user: Actor, method: string, input: Json): Promise<Json> {
    superAdmin(user);
    if (method === 'PUT') {
      const saved = await saveRetention(this.store, user.id, input);
      // The manager uses the new window from its next pass; the daily cleanup sends it again if this fails.
      if (input.manager_payload_days !== undefined) await this.manager?.call('PUT', '/v1/storage/retention', { payload_days: saved.manager_payload_days }).catch(() => null);
    } else if (method !== 'GET') fail(405, 'method_not_allowed');
    const cleanup = (this.store.settings.get('retention_cleanup') ?? null) as Json | null;
    const chats: Json | null = (await channelGet(this.store, 'SELECT count(*) AS chats,count(retention_days) AS configured,min(retention_days) AS min_days,max(retention_days) AS max_days FROM channel_chats')) ?? null;
    const ci = resolveCiDeliveryRetentionFromEnv();
    return { settings: retentionSettings(this.store), defaults: retentionDefaults, bounds: retentionBounds,
      ci_deliveries: { payload_days: ci.payloadDays, row_days: ci.rowDays },
      last_cleanup: cleanup, reclaim: this.reclaim.state(), chats,
      projects: this.store.directory.projects().map(row => ({ id: row.id, name: row.full_name })) };
  }

  /** Projects the user may see: every one for a platform administrator (plus records without a project), else their own. */
  async view(user: Actor): Promise<Json> {
    const platform = user.role === 'super_admin' && !user.context?.tenant_id, directory = this.store.directory;
    const projects = new Map<string, Record<string, any>>(), snapshot = this.snapshot;
    const project = (id: string, name: string | null) => {
      let entry = projects.get(id);
      if (!entry) projects.set(id, entry = { repository_id: id || null, name: name ?? (id ? id : '不属于项目的会话'), files: { count: 0, bytes: 0 }, records: {}, blobs: { count: 0, bytes: 0 },
        open: snapshot?.open[id] ?? { count: 0, bytes: 0 }, manager: null,
        unfinished_workspaces: snapshot?.unfinished[id] ?? [],
        project_tools: snapshot?.project_tools[id] ?? null,
        computer: snapshot?.computers[id] ? { ...snapshot.computers[id] as object, cleanup: snapshot.cleanup[id] ?? null } : null });
      return entry;
    };
    // The projects from the identity directory, in name order as before; nothing is read per record below.
    for (const row of directory.projects()) if (platform || user.repositories.includes(row.id)) project(row.id, row.full_name);
    const registered = new Set(projects.keys());
    const allowed = (id: string) => projects.has(id) || platform && !directory.project(id);
    const add = (target: Record<string, any>, kind: string, value: Usage) => {
      // expired: the manager's files removed after their retention window (#671).
      if (kind === 'files' || kind === 'blobs' || kind === 'open' || kind === 'expired') target[kind] = value;
      else if (kind.startsWith('records:')) target.records[kind.slice(8)] = value;
    };
    for (const row of await usageRows(this.store.pg)) {
      if (allowed(row.repository_id)) add(project(row.repository_id, null), row.kind, { count: row.count, bytes: row.bytes });
    }
    const manager = snapshot?.manager as Record<string, any> | null | undefined;
    for (const row of (Array.isArray(manager?.usage) ? manager!.usage : []) as Record<string, any>[]) {
      const id = String(row.repository_id);
      if (!allowed(id)) continue;
      const entry = project(id, null);
      entry.manager ??= { files: { count: 0, bytes: 0 }, records: {}, open: { count: 0, bytes: 0 }, expired: { count: 0, bytes: 0 } };
      add(entry.manager, String(row.kind), { count: Number(row.count), bytes: Number(row.bytes) });
    }
    // A computer whose project is not listed yet (only its scan is known) still counts for platform administrators.
    for (const id of Object.keys(snapshot?.computers ?? {})) if (allowed(id)) project(id, null);
    const list = [...projects.values()];
    const managerError = snapshot?.manager_error ?? null, managerReadAt = snapshot?.manager_read_at ?? null;
    const scanSchedule = this.scanScheduleView();
    if (!platform) return { refreshed_at: snapshot?.refreshed_at ?? null, manager_read_at: managerReadAt, manager_error: managerError, scan_schedule: scanSchedule, projects: list };
    const control: Record<string, any> | null = snapshot ? { ...snapshot.control, disk: this.disk() } : null;
    // An alert the manager's last read raised stays, marked stale when the numbers beside it could not be read again (#793).
    const alerts = ([['control', control?.disk], ['manager', manager?.disk]] as [string, any][]).filter(([, disk]) => disk?.low)
      .map(([where, disk]) => ({ where, free_bytes: disk.free_bytes, total_bytes: disk.total_bytes, reserve_bytes: disk.reserve_bytes, stale: where === 'manager' && managerError !== null }));
    return { refreshed_at: snapshot?.refreshed_at ?? null, manager_read_at: managerReadAt, manager_error: managerError, scan_schedule: scanSchedule, projects: list, alerts, overview: storageOverview(list.filter(p => registered.has(p.repository_id)) as {repository_id: string | null; name: string}[], this.footprint, manager?.footprint, manager?.workspace_projects, this.machine && Date.now() - Date.parse(this.machine.measured_at) <= 15 * 60_000 ? this.machine : null,
      { control: measured(control?.database?.bytes), manager: manager ? measured(manager.database?.bytes) : null }), ...summary(list, control, manager, snapshot?.cleanup ?? {}),
      runtime: {
        sampled_at: new Date().toISOString(),
        stalls: this.stalls?.summary() ?? null,
        slow_sql: slowStatements.summary(),
        // Statements per guard check and per model request in this process (design/postgresql W2 §4.3).
        database_queries: queryStats(),
        dispatch_backlog: this.dispatchBacklog?.status() ?? null,
        ...(this.runtimeHealth ? this.runtimeHealth.status() : {}),
      },
      totals: { control, manager: manager ? { database: manager.database ?? null, disk: manager.disk ?? null, expiry: manager.expiry ?? null, docker: manager.docker ?? null,
        precompiled_images: manager.precompiled_images ?? null } : null } };
  }
}

const bytesOf = (value: any) => Math.max(0, Number(value) || 0);
// A size that was measured, or null when it was not (not read yet, the reader failed, or the manager answered with a total
// it could not measure — a container or build-cache row Docker left unsized keeps the kind null instead of a short number).
const measured = (value: any) => value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.max(0, Number(value));
/**
 * Legacy diagnostic rows from distinct scopes. They remain available to API consumers, but their sum
 * cannot be subtracted from the control data filesystem. The verified split is in overview.machine.
 */
function summary(projects: Record<string, any>[], control: Record<string, any> | null, manager: Record<string, any> | null | undefined, cleanup: Record<string, any>): Json {
  const sum = (pick: (project: Record<string, any>) => unknown) => projects.reduce((total, project) => total + bytesOf(pick(project)), 0);
  // A computer whose last scan failed or did not finish counts as not fully measured.
  const scans = projects.map(p => p.computer).filter(Boolean), partial = scans.some(scan => scan.error || scan.complete === false);
  const known: Record<string, number | null> = {
    control_database: measured(control?.database?.bytes),
    control_trajectories: sum(p => bytesOf(p.files.bytes) + bytesOf(p.open.bytes) + bytesOf(p.blobs.bytes)),
    git_cache: measured(control?.directories?.git_cache?.bytes), public_boards: measured(control?.directories?.public_boards?.bytes),
    browser_evidence: measured(control?.directories?.browser_evidence?.bytes),
    channel_resources: measured(control?.directories?.channel_resources?.bytes),
    channel_cards: measured(control?.directories?.channel_cards?.bytes),
    feedback: measured(control?.directories?.feedback?.bytes),
    caretaking: measured(control?.directories?.caretaking?.bytes),
    sync_blobs: measured(control?.directories?.sync_blobs?.bytes),
    webhook_bodies: measured(control?.directories?.webhook_bodies?.bytes),
    ...(control?.directories && Object.hasOwn(control.directories, 'project_tools') ? { project_tools: measured(control.directories.project_tools?.bytes) } : {}),
    ...(control?.directories && Object.hasOwn(control.directories, 'skill_store') ? { skill_store: measured(control.directories.skill_store?.bytes) } : {}),
    manager_database: measured(manager?.database?.bytes),
    manager_trajectories: manager ? sum(p => bytesOf(p.manager?.files?.bytes) + bytesOf(p.manager?.open?.bytes)) : null,
    computers: manager?.computers ? sum(p => p.computer?.total_bytes) : null,
    docker_images: measured(manager?.docker?.images?.bytes), docker_build_cache: measured(manager?.docker?.build_cache?.bytes),
    docker_containers: measured(manager?.docker?.containers?.bytes),
    // #968: the volumes no other row counts, and the assistant HOME, which used to sit in "other".
    docker_volumes: measured(manager?.docker?.volumes?.bytes), assistant_homes: measured(manager?.docker?.assistant_homes?.bytes),
  };
  const unmeasured = [...Object.entries(known).filter(([, value]) => value === null).map(([key]) => key), ...partial && known.computers !== null ? ['computers'] : []];
  const knownBytes = Object.values(known).reduce((total: number, value) => total + (value ?? 0), 0), disk = control?.disk;
  const used = disk && Number.isFinite(disk.used_bytes) ? disk.used_bytes : disk ? bytesOf(disk.total_bytes) - bytesOf(disk.free_bytes) : null;
  const reclaimable = [
    { key: 'expiring_workspaces', bytes: sum(p => p.computer?.workspaces?.expiring?.bytes), count: projects.reduce((total, p) => total + bytesOf(p.computer?.workspaces?.expiring?.count), 0) },
    { key: 'docker_build_cache', bytes: measured(manager?.docker?.build_cache?.reclaimable_bytes) },
    { key: 'docker_unused_images', bytes: measured(manager?.docker?.images?.reclaimable_bytes), count: manager?.docker ? bytesOf(manager.docker.images?.unused_count) : null },
  ];
  // The workspace cleanup sweeps project by project: its entry adds up each project's latest sweep, dated by the newest.
  const sweeps = Object.values(cleanup) as Record<string, any>[], latest = sweeps.map(sweep => String(sweep.at ?? '')).sort().at(-1) ?? null;
  const freed = [
    { key: 'manager_expiry', at: manager?.expiry?.last_pass?.finished_at ?? null, bytes: bytesOf(manager?.expiry?.last_pass?.bytes), count: bytesOf(manager?.expiry?.last_pass?.files) },
    { key: 'workspace_cleanup', at: latest, bytes: sweeps.reduce((total, sweep) => total + bytesOf(sweep.bytes), 0), count: sweeps.reduce((total, sweep) => total + bytesOf(sweep.removed), 0) },
  ];
  return { host: { disk: disk ?? null, used_bytes: used, known, known_bytes: knownBytes, unmeasured, other_bytes: null }, reclaimable, freed };
}

