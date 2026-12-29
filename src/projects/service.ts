import { applyEnvironmentPolicy } from './repo/configuration.js';
import { projectResultOwner } from '../agent/tool-results.js';
import { request as httpRequest } from 'node:http';
import { historyData, logContent, unreadable } from '../storage/payloads.js';
import { request as httpsRequest } from 'node:https';
import { type Store, type Row } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { extractCommandToolLog } from '../tasks/evidence.js';
import { type Actor, pgScope, repository, superAdmin } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, fields, randomId, HttpError, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { FailureLog } from '../core/log.js';
import { withTaskMetrics } from '../metrics/accounting.js';
import { defaultConcurrency, repositoryConcurrency } from '../app/settings.js';
import { consoleComputer, ownComputer, rememberConsoleComputer, saveConsoleComputer, syncConsoleComputer } from '../rules/service.js';
import { activeProjectToolRevision } from './tools.js';
import { recentProjectLogs } from './recent-logs.js';
import { ensureProjectSkillScope, resolveSkillStoreRoot } from '../roles/skill-store.js';
import { MAX_CLI_CONFIG_BYTES } from '../../runner/cli-config.mjs';
import { ephemeralNoteArtifact } from '../../runner/note-path.mjs';
import { isRepositoryNodeClaimable, LOCAL_NODE_ID, recordOperationNodeBinding, repositoryNodesClaimable } from '../cluster/storage.js';
import { clusterSql } from '../cluster/repo.js';
import { clusterView } from '../cluster/view.js';
import { oldShape } from '../db/old-sql.js';
import { clearAbandonedRemovals, removalMark } from './registry.js';

// Resource and network policy fields remain super-administrator-only; project administrators may configure software overlays.
export const superAdminComputerFields = new Set(['cpus', 'memory_mb', 'pids', 'tmp_mb', 'egress']);
export const projectAdminComputerFields = new Set(['packages', 'setup_script', 'env', 'rebuild', 'rerun_setup']);

export function canConfigureProject(user: Actor, projectId: string): boolean {
  if (user.role === 'super_admin') return true;
  if (!user.context) return false;
  try { authorize(user.context, 'config.write', { project_id: projectId }); return true; } catch { return false; }
}

export function requireProjectConfigWrite(user: Actor, projectId: string): void {
  if (user.role === 'super_admin') return;
  if (!user.context) return fail(403, 'forbidden');
  authorize(user.context, 'config.write', { project_id: projectId });
}

export function authorizeComputerSpec(user: Actor, spec: Json): void {
  const keys = Object.keys(spec);
  if (keys.some(key => superAdminComputerFields.has(key) || !projectAdminComputerFields.has(key))) superAdmin(user);
}

/** Strips raw global setup_script text and global env values (both in global_defaults and merged top-level env) for non-super actors. */
export function sanitizeComputerForActor(user: Actor, computer: any): any {
  if (!computer || typeof computer !== 'object' || user.role === 'super_admin') return computer;
  const ownEnv = computer.own && typeof computer.own.env === 'object' && computer.own.env !== null
    ? { ...computer.own.env }
    : {};
  const gd = computer.global_defaults;
  const sanitizedGlobal = gd && typeof gd === 'object' ? (() => {
    const { setup_script: globalScript, env: globalEnv, ...restGlobal } = gd;
    return {
      ...restGlobal,
      has_setup_script: typeof globalScript === 'string' && globalScript.trim().length > 0,
      env_keys: globalEnv && typeof globalEnv === 'object' ? Object.keys(globalEnv).sort() : [],
    };
  })() : gd;
  return {
    ...computer,
    ...(computer.own ? { env: ownEnv } : {}),
    ...(gd !== undefined ? { global_defaults: sanitizedGlobal } : {}),
  };
}

// timeoutMs 0 waits until the manager answers, for commands that have no time limit.
export interface Manager { call(method: string, path: string, input?: Json, timeoutMs?: number): Promise<any>; }
export class ManagerClient implements Manager {
  private readonly failures = new FailureLog('manager');
  constructor(private readonly url: string, private readonly token: Buffer) {}
  private report(error: unknown, stage: string, timedOut: boolean): void {
    // Never log the URL, exception message, request or response: all may contain credentials or project data.
    const name = error instanceof Error && ['Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(error.name) ? error.name : 'Error';
    const code = (error as NodeJS.ErrnoException)?.code;
    const safeCode = typeof code === 'string' && /^(?:E[A-Z0-9_]{1,40}|ERR_[A-Z0-9_]{1,40})$/.test(code) ? code : 'none';
    this.failures.report('request', `target=manager stage=${stage} name=${name} code=${safeCode} timeout=${timedOut}`);
  }
  async call(method: string, path: string, input?: Json, timeoutMs = 90000) {
    // node:http rather than fetch: fetch stops waiting for response headers after 5 minutes, and the manager answers a command only when it ends.
    const url = new URL(this.url + path), body = input ? JSON.stringify(input) : undefined;
    let status: number, text: string, timedOut = false;
    try {
      ({ status, text } = await new Promise<{ status: number, text: string }>((resolve, reject) => {
        const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method,
          headers: { Authorization: 'Bearer ' + this.token.toString('base64'), 'Content-Type': 'application/json', ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
          const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', error => { clearTimeout(timer); reject(error); });
          res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString() }); });
        });
        const timer = timeoutMs ? setTimeout(() => { timedOut = true; req.destroy(Object.assign(new Error('manager_timeout'), { code: 'ETIMEDOUT' })); }, timeoutMs) : undefined;
        req.on('error', error => { clearTimeout(timer); reject(error); }); req.end(body);
      }));
    } catch (error) { this.report(error, 'request', timedOut); return fail(503, 'manager_unavailable'); }
    let value: Json; try { value = JSON.parse(text); } catch (error) { this.report(error, 'response_json', false); return fail(503, 'manager_unavailable'); }
    this.failures.clear('request');
    if (status < 200 || status >= 300) {
      const extra: Json = {};
      if (Number.isSafeInteger(value.limit)) extra.limit = value.limit as number;
      if (Number.isSafeInteger(value.length)) extra.length = value.length as number;
      if (typeof value.detail === 'string') extra.detail = value.detail;
      fail(status, typeof value.error === 'string' ? value.error : 'manager_unavailable', undefined, Object.keys(extra).length ? extra : undefined);
    }
    return value.result;
  }
}
export class ProjectService {
  private syncing: Promise<void> | null = null;
  private stateSyncing: Promise<Map<string, any>> | null = null;
  private batchDescribeSupported = true;
  private steady = false;
  // Projects this process is deleting, and the reconciliation step running for a project right now. Reconciliation
  // leaves a project being deleted (here, or by another process: the removal fence in src/projects/registry.ts) alone,
  // so it cannot start or recreate its computer while the deletion runs.
  private readonly removing = new Set<string>();
  private readonly working = new Map<string, Promise<void>>();
  private readonly failures = new FailureLog('projects');
  // Automatic starts of failed computers: how many in a row, and when the next one may be sent.
  private readonly restarts = new Map<string, { attempts: number, at: number }>();
  // Starts the manager refused because a deleted project's notes could not be cleared yet (#783): the row stays deleted,
  // so the deletion itself is not retried on every pass. Same 30 s → 1, 2 … minutes (at most 30) spacing as a failed
  // computer; one answered start clears it.
  private readonly notesRetries = new Map<string, { attempts: number, at: number }>();
  constructor(readonly store: Store, readonly manager: Manager) {}
  /** True after a clean reconciliation pass with every project matching its policy and nothing pending. */
  isSteady(): boolean { return this.steady; }
  /**
   * Fail closed at control-plane startup before TaskEngine starts: mark every saved project_environments row
   * toolchain_pending=1 so queued tasks cannot claim against stale rows persisted before a restart/upgrade.
   * Each repository's flag is updated only once GET /v1/projects/:id succeeds and save() writes live state.
   */
  async markStartupPending(): Promise<void> {
    this.steady = false;
    await clusterSql.run(this.store, 'UPDATE project_environments SET toolchain_pending=1');
  }
  async save(row: Row, prefetchedExisting?: Row | null): Promise<void> {
    if (!row) return;
    const error = row.error || null;
    const startedAt = row.started_at || null;
    const revision = row.revision || 0;
    const toolchainPending = (row as any).computer?.toolchain_pending ? 1 : 0;
    const existing = prefetchedExisting !== undefined ? prefetchedExisting : await clusterSql.get(this.store,
      'SELECT generation,state,desired,error,started_at,revision,toolchain_pending FROM project_environments WHERE repository_id=?',
      row.repository_id,
    );
    if (existing) {
      if (existing.generation > row.generation || (existing.generation === row.generation && existing.revision > revision)) {
        return;
      }
      if (
        existing.generation === row.generation &&
        existing.state === row.state &&
        existing.desired === row.desired &&
        (existing.error ?? null) === error &&
        (existing.started_at ?? null) === startedAt &&
        existing.revision === revision &&
        existing.toolchain_pending === toolchainPending
      ) {
        return;
      }
    }
    await clusterSql.run(this.store, `INSERT INTO project_environments(repository_id,generation,state,desired,error,started_at,revision,toolchain_pending) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(repository_id) DO UPDATE SET generation=excluded.generation,state=excluded.state,desired=excluded.desired,error=excluded.error,
      started_at=excluded.started_at,revision=excluded.revision,toolchain_pending=excluded.toolchain_pending WHERE excluded.generation>project_environments.generation
      OR (excluded.generation=project_environments.generation AND excluded.revision>=project_environments.revision)`,
    row.repository_id, row.generation, row.state, row.desired, error, startedAt, revision, toolchainPending);
  }
  /**
   * Fast read-only state sync across repositories, decoupled from long-running pending environment_operations
   * so one repository's slow start/configure/refresh never delays toolchain_pending sync for healthy repositories.
   */
  async syncStates(): Promise<Map<string, any>> {
    if (this.stateSyncing) return this.stateSyncing;
    this.stateSyncing = (async () => {
      const fetched = new Map<string, any>();
      const repos = await this.configured();
      if (!repos.length) return fetched;
      const ids = repos.map(repo => repo.id);
      const envRows = oldShape(await this.store.pg.sql`SELECT repository_id,generation,state,desired,error,started_at,revision,toolchain_pending
        FROM project_environments WHERE repository_id = ANY(${ids}::text[])`) as Row[];
      const envByRepo = new Map<string, Row>(envRows.map(row => [String(row.repository_id), row]));
      let usedBatch = false;
      if (this.batchDescribeSupported) {
        try {
          const listed = await this.manager.call('GET', '/v1/projects?detail=1', undefined, 10_000);
          if (Array.isArray(listed) && listed.every(row => row && typeof row === 'object' && 'repository_id' in row && 'computer' in row)) {
            usedBatch = true;
            const byId = new Map<string, any>(listed.map(row => [String(row.repository_id), row]));
            const view = clusterView(this.store);
            for (const repo of repos) {
              if (this.isRemoving(repo.id)) continue;
              const state = byId.get(repo.id);
              if (state) {
                const live = view.binding(repo.id);
                const liveNodeId = live ? String(live.node_id) : LOCAL_NODE_ID;
                const liveEpoch = live ? Number(live.binding_epoch) : 1;
                if (live?.state === 'rebinding'
                  || (state.node_id !== undefined && String(state.node_id) !== liveNodeId)
                  || (state.binding_epoch !== undefined && Number(state.binding_epoch) !== liveEpoch)) continue;
                fetched.set(repo.id, state);
                await this.save(state, envByRepo.get(repo.id) ?? null);
              }
            }
          } else {
            this.batchDescribeSupported = false;
          }
        } catch (error) {
          if (error instanceof HttpError && (error.status === 404 || error.status === 405 || error.code === 'not_found')) {
            this.batchDescribeSupported = false;
          } else {
            // Transient manager outage: leave fetched empty so reconcileProject handles unavailable status per repo.
            return fetched;
          }
        }
      }
      if (!usedBatch) {
        for (const repo of repos) {
          if (this.isRemoving(repo.id)) continue;
          try {
            const state = await this.manager.call('GET', '/v1/projects/' + repo.id, undefined, 10_000);
            if (state && !this.isRemoving(repo.id)) {
              fetched.set(repo.id, state);
              await this.save(state, envByRepo.get(repo.id) ?? null);
            }
          } catch {
            // Fail closed: keep existing toolchain_pending (1 after markStartupPending) while manager is not ready or unavailable.
          }
        }
      }
      return fetched;
    })().finally(() => { this.stateSyncing = null; });
    return this.stateSyncing;
  }
  async reconcile(): Promise<void> {
    const states = this.syncStates();
    if (this.syncing) { await states; return this.syncing; }
    this.syncing = states.then(prefetched => this.sync(prefetched)).finally(() => { this.syncing = null; }); return this.syncing;
  }
  private async sync(prefetched?: Map<string, any>): Promise<void> {
    // Retry persisted intentions with their original id, never create another reset after a lost response.
    const pendingOps = await clusterSql.all(this.store, "SELECT * FROM environment_operations WHERE state='pending' ORDER BY id");
    let allSteady = pendingOps.length === 0 && this.restarts.size === 0 && this.notesRetries.size === 0;
    for (const op of pendingOps) {
      if (this.isRemoving(op.repository_id)) continue;
      prefetched?.delete(String(op.repository_id));
      // Keep the last durable manager state; the operation API exposes failure and the log says why.
      const key = `operation ${op.action} ${op.id} of ${op.repository_id}`;
      try { await this.send(op); this.failures.clear(key); }
      catch (error) {
        // send() marks an operation the manager refused for certain as failed; it is not sent again, so the log says so once.
        const abandoned = (await clusterSql.get(this.store, 'SELECT state FROM environment_operations WHERE id=?', op.id))?.state === 'failed';
        this.failures.report(key, abandoned ? `${(error as Error)?.message || error} (given up, not retried)` : error);
        if (abandoned) this.failures.forget(key);
      }
    }
    await clearAbandonedRemovals(this.store);
    const repos = await this.configured();
    if (!repos.length) { this.steady = allSteady; return; }
    const ids = repos.map(repo => repo.id);
    const view = clusterView(this.store);
    const bindingKey = (id: string) => {
      const b = view.binding(id);
      const nodeId = b ? String(b.node_id) : LOCAL_NODE_ID;
      const nodeStatus = view.node(nodeId)?.status ?? null;
      return `${nodeId}:${b ? Number(b.binding_epoch) : 1}:${b ? String(b.state) : ''}:${nodeStatus ?? ''}`;
    };
    const initialBindings = new Map(ids.map(id => [id, bindingKey(id)]));
    await this.store.auditWritten();
    const [unreclaimedRows, claimableMap, claimCountRows, toolStateRows, consoleSpecRows] = await Promise.all([
      this.store.pg.sql<{ repository_id: string; t: Date | null }[]>`SELECT f.repository_id, max(f.created_at) AS t FROM audit f
        WHERE f.repository_id = ANY(${ids}::text[]) AND f.action='repository.notes_removal_failed'
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.repository_id=f.repository_id AND r.action='repository.notes_volume_reclaimed' AND r.created_at >= f.created_at)
        GROUP BY f.repository_id`,
      repositoryNodesClaimable(this.store, ids),
      this.store.pg.sql<{ repository_id: string; n: number }[]>`SELECT repository_id, count(*)::int AS n FROM task_claims
        WHERE repository_id = ANY(${ids}::text[]) GROUP BY repository_id`,
      this.store.pg.sql<{ repository_id: string; active_revision: number | null }[]>`SELECT repository_id, active_revision FROM project_tool_state
        WHERE repository_id = ANY(${ids}::text[])`,
      this.store.pg.sql<{ repository_id: string; spec_revision: number }[]>`SELECT repository_id, spec_revision FROM computer_console_specs
        WHERE repository_id = ANY(${ids}::text[])`,
    ]);
    const unreclaimedByRepo = new Map<string, string | null>(unreclaimedRows.map(row => [String(row.repository_id), row.t ? (row.t as Date).toISOString() : null]));
    const claimsByRepo = new Map<string, number>(claimCountRows.map(row => [String(row.repository_id), Number(row.n)]));
    const toolsByRepo = new Map<string, number | null>(toolStateRows.map(row => {
      const rev = row.active_revision == null ? null : Number(row.active_revision);
      return [String(row.repository_id), Number.isSafeInteger(rev) && (rev as number) >= 1 ? Number(rev) : null];
    }));
    const specRevByRepo = new Map<string, number>(consoleSpecRows.map(row => [String(row.repository_id), Number(row.spec_revision)]));
    const platformConcurrency = defaultConcurrency(this.store);
    for (const repo of repos) {
      if (this.isRemoving(repo.id)) { allSteady = false; continue; }
      const batch = {
        prefetchedState: prefetched?.get(repo.id),
        bindingKey: initialBindings.get(repo.id) ?? '',
        notesFailedAt: unreclaimedByRepo.get(repo.id) ?? null,
        nodeClaimable: claimableMap.get(repo.id) ?? true,
        claimCount: claimsByRepo.get(repo.id) ?? 0,
        concurrency: repo.task_concurrency == null ? platformConcurrency : repo.task_concurrency,
        desiredToolsRev: toolsByRepo.get(repo.id) ?? null,
        consoleSpecRev: specRevByRepo.get(repo.id) ?? 0,
      };
      let repoSteady = false;
      const step = this.reconcileProject(repo, batch).then(ok => { repoSteady = ok; }); this.working.set(repo.id, step);
      try { await step; }
      catch (error) { repoSteady = false; this.failures.report('project ' + repo.id, error); }
      finally { this.working.delete(repo.id); }
      if (!repoSteady) allSteady = false;
    }
    this.steady = allSteady && this.restarts.size === 0 && this.notesRetries.size === 0;
  }
  /**
   * When the latest committed deletion of this repository that still owes a notes removal happened (#771), or null.
   * The reclaim audit only answers failures it is newer than: a repository connected, deleted and failed again has a
   * new intent even though an earlier reclaim answered the earlier one.
   */
  private async notesUnreclaimedAt(id: string): Promise<string | null> {
    await this.store.auditWritten();
    const [row] = await this.store.pg.sql`SELECT max(f.created_at) AS t FROM audit f WHERE f.repository_id=${id} AND f.action='repository.notes_removal_failed'
      AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.repository_id=f.repository_id AND r.action='repository.notes_volume_reclaimed' AND r.created_at >= f.created_at)`;
    return row?.t ? (row.t as Date).toISOString() : null;
  }
  private async reconcileProject(repo: Row, batch?: {
    prefetchedState?: any;
    bindingKey: string;
    notesFailedAt: string | null;
    nodeClaimable: boolean;
    claimCount: number;
    concurrency: number;
    desiredToolsRev: number | null;
    consoleSpecRev: number;
  }): Promise<boolean> {
    this.store.trajectories.results.directory(projectResultOwner(repo.id));
    const skillRoot = resolveSkillStoreRoot(this.store);
    if (skillRoot) {
      try { ensureProjectSkillScope(skillRoot, String(repo.id)); }
      catch (error) { this.failures.report('skill-store ' + repo.id, error); }
    }
    try {
      // The repository is connected again while the notes volume of the project it used to be is still there: the old
      // notes must never be readable by the new project, so the volume goes before anything can start against it (#771).
      const failedAt = batch ? batch.notesFailedAt : await this.notesUnreclaimedAt(repo.id);
      if (failedAt) {
        const listed = await this.manager.call('GET', '/v1/notes-volumes').catch(() => null);
        const volumes = (Array.isArray(listed) ? listed : Array.isArray((listed as any)?.volumes) ? (listed as any).volumes : null) as
          { repository_id?: unknown; created_at?: unknown; node_id?: unknown }[] | null;
        // A manager that cannot list its volumes is asked again on the next pass; deleting blind is what lost real notes.
        if (volumes) {
          const matched = volumes.filter(row => String(row.repository_id) === repo.id);
          // A volume created after the failure belongs to the project connected since: the notes of the deleted project
          // are already gone, so only the intent closes. An old volume, or none at all, is the residue that must go.
          if (matched.length === 0) {
            await this.reclaimNotes(repo.id);
          } else {
            for (const volume of matched) {
              const stale = !volume.created_at || !Number.isFinite(Date.parse(String(volume.created_at))) ||
                Date.parse(String(volume.created_at)) <= Date.parse(failedAt);
              if (stale) await this.reclaimNotes(repo.id, undefined, typeof volume.node_id === 'string' ? volume.node_id : undefined);
            }
          }
          this.store.audit('system', 'repository.notes_volume_reclaimed', repo.id, repo.id);
        }
      }
      const view = clusterView(this.store);
      const liveBinding = view.binding(repo.id);
      const liveNodeId = liveBinding ? String(liveBinding.node_id) : LOCAL_NODE_ID;
      const liveEpoch = liveBinding ? Number(liveBinding.binding_epoch) : 1;
      const liveBindingKey = `${liveNodeId}:${liveEpoch}:${liveBinding ? String(liveBinding.state) : ''}:${view.node(liveNodeId)?.status ?? ''}`;
      const bindingChanged = batch ? batch.bindingKey !== liveBindingKey : false;
      const nodeClaimable = batch && !bindingChanged ? batch.nodeClaimable : await isRepositoryNodeClaimable(this.store, repo.id);
      let state = batch?.prefetchedState;
      if (state !== undefined && (bindingChanged
        || liveBinding?.state === 'rebinding'
        || (state.node_id !== undefined && String(state.node_id) !== liveNodeId)
        || (state.binding_epoch !== undefined && Number(state.binding_epoch) !== liveEpoch))) {
        state = undefined;
      }
      const usedPrefetched = state !== undefined;
      if (!usedPrefetched) state = await this.manager.call('GET', '/v1/projects/' + repo.id);
      if (this.isRemoving(repo.id)) return false;
      let mutated = false;
      if (!state && repo.enabled && nodeClaimable) { state = await this.manager.call('PUT', '/v1/projects/' + repo.id); mutated = true; }
      if (!state || this.isRemoving(repo.id)) return false;
      if (!usedPrefetched || mutated) await this.save(state);
      await syncConsoleComputer(this.store, repo.id, (state as any)?.computer, batch?.consoleSpecRev);
      // The manager admits as many runner calls at once as tasks may run, never fewer than hold a claim right now.
      const claimCount = batch ? batch.claimCount : Number((await this.store.pg.sql`SELECT count(*)::int AS n FROM task_claims WHERE repository_id=${repo.id}`)[0]!.n);
      const parallel = Math.max(batch ? batch.concurrency : await repositoryConcurrency(this.store, repo.id), claimCount);
      if (Number.isSafeInteger(state.parallel) && state.parallel !== parallel) {
        mutated = true;
        await this.manager.call('PUT', `/v1/projects/${repo.id}/parallel`, { tasks: parallel }).catch(() => {});
      }
      // Sync desired read-only project tools revision (#1322) so manager restarts self-heal before idle rotation.
      const desiredToolsRev = batch ? batch.desiredToolsRev : await activeProjectToolRevision(this.store, repo.id);
      const currentToolsRev = Number.isSafeInteger(state.computer?.tools_revision) ? Number(state.computer.tools_revision) : null;
      if (state.computer && currentToolsRev !== desiredToolsRev) {
        mutated = true;
        const synced = await this.manager.call('PUT', `/v1/projects/${repo.id}/tools`, { revision: desiredToolsRev }).catch(() => null);
        if (synced) { state = synced; await this.save(state); }
      }
      // An enabled project's computer that failed (a lost container, a failed recovery or restart) is started again, after
      // 30 s, 1, 2, 4 … minutes (at most 30) between attempts, so it never stays down with its tasks waiting for it.
      // A failed reset is left for a person: starting the old generation is refused until it is reset again.
      if (state.state !== 'failed') this.restarts.delete(repo.id);
      const retry = repo.enabled && nodeClaimable && state.state === 'failed' && Date.now() >= (this.restarts.get(repo.id)?.at ?? 0);
      if (retry) { const attempts = (this.restarts.get(repo.id)?.attempts ?? 0) + 1; this.restarts.set(repo.id, { attempts, at: Date.now() + Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000) }); }
      // A start still owed a notes purge waits for its retry slot: the manager answered why it could not clear the residue,
      // and asking again on this pass would only repeat that answer (#783).
      const notesWaiting = (this.notesRetries.get(repo.id)?.at ?? 0) > Date.now();
      const action = !repo.enabled && !['stopped','deleted'].includes(state.desired) ? 'stop'
        : repo.enabled && nodeClaimable && !notesWaiting && (['stopped','deleted'].includes(state.state) || retry) ? 'start' : null;
      if (action) {
        mutated = true;
        const input = { operation_id: randomId(), generation: state.generation };
        const result = await this.send(await this.queueOperation(input.operation_id, repo.id, action, JSON.stringify(input)));
        // A start that brought the computer up ends the backoff, so a later failure is retried at once.
        if (result?.state !== 'failed') this.restarts.delete(repo.id);
        // An answered start also clears the notes-retry slot: the residue it owed is gone, or the manager no longer refuses it.
        this.notesRetries.delete(repo.id);
        if (result?.state) state = result;
      } else if (repo.enabled && nodeClaimable && state.state === 'ready' && (state.computer?.resources_pending || state.computer?.image_pending || state.computer?.tools_pending || state.computer?.skills_pending)) {
        // Resource defaults changed, a deferred precompiled image finished building, a new project tools revision was
        // published, or the project skill-store subpath became available: rebuild once no task runs on the computer.
        mutated = true;
        const queued = await this.queueRefresh(repo.id, state.generation);
        if (queued) await this.send(queued);
      }
      // A pass that did not throw has not fixed a computer the manager still reports as failed.
      if (!['failed', 'reset_failed'].includes(state.state)) this.failures.clear('project ' + repo.id);
      const computer = state.computer;
      const pendingFlag = !!(computer?.resources_pending || computer?.image_pending || computer?.tools_pending || computer?.skills_pending || computer?.toolchain_pending);
      const stateMatchesPolicy = repo.enabled ? ['ready', 'busy'].includes(state.state) : ['stopped', 'deleted'].includes(state.state);
      return !mutated && !failedAt && nodeClaimable && stateMatchesPolicy && !pendingFlag;
    } catch (error) { /* The environment page retains a visible fault instead of claiming readiness. */
      this.failures.report('project ' + repo.id, error);
      // A start refused because the old notes are still there keeps the row deleted; space the retries out instead of
      // sending one on every pass, and let a successful start clear the slot (#783).
      if (error instanceof HttpError && error.code === 'notes_residue_unclearable') {
        const attempts = (this.notesRetries.get(repo.id)?.attempts ?? 0) + 1;
        this.notesRetries.set(repo.id, { attempts, at: Date.now() + Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000) });
      }
      // Recovery is a temporary fence, not a new durable fault of this project's computer.
      if (error instanceof HttpError && error.code === 'manager_not_ready') return false;
      if (this.isRemoving(repo.id) || !this.store.directory.project(repo.id)) return false;
      // A manager that answered with its own code has saved what failed (a stopped or failed computer and its code);
      // that state is shown as it is. Only a manager or bound remote node that could not be reached marks the environment unavailable.
      const unreachableCodes = new Set(['manager_unavailable', 'node_offline', 'node_revoked', 'node_disconnected', 'node_not_found']);
      const unreachable = error instanceof HttpError && unreachableCodes.has(error.code);
      const answered = error instanceof HttpError && !unreachable;
      const state = answered ? await this.manager.call('GET', '/v1/projects/' + repo.id).catch(() => null) : null;
      if (state) { await this.save(state); return false; }
      const unavailableError = error instanceof HttpError ? error.code : 'manager_unavailable';
      const currentEnv = await clusterSql.get(this.store, 'SELECT state,error FROM project_environments WHERE repository_id=?', repo.id);
      if (!currentEnv || currentEnv.state !== 'unavailable' || (currentEnv.error ?? null) !== unavailableError) {
        await clusterSql.run(this.store, `INSERT INTO project_environments(repository_id,state,error) VALUES(?,'unavailable',?)
          ON CONFLICT(repository_id) DO UPDATE SET state='unavailable',error=excluded.error`, repo.id, unavailableError);
      }
      return false;
    }
  }
  // Deleting a project runs the existing environment deletion: the containers and networks of every generation go, and the
  // work volumes stay, including those an earlier reset left behind; the project notes volume goes with the project.
  // The project stays marked as being deleted until endRemoval, also when this throws.
  async removeEnvironment(id: string, waitMs = 120_000, deleteNotes = false): Promise<void> {
    this.steady = false;
    this.removing.add(id);
    const step = this.working.get(id);
    if (step) { let timer: ReturnType<typeof setTimeout> | undefined; await Promise.race([step.catch(() => {}), new Promise(r => { timer = setTimeout(r, waitMs); })]); clearTimeout(timer); }
    let state: any;
    try {
      state = await this.manager.call('GET', '/v1/projects/' + id);
    } catch (error) {
      // A project bound to an offline or revoked remote node must still be deletable without wedging removal;
      // residual notes cleanup is tracked via removeNotes -> NotesReclaimer when the node returns.
      if (error instanceof HttpError && ['node_offline', 'node_revoked', 'node_disconnected', 'node_not_found'].includes(error.code)) {
        return;
      }
      throw error;
    }
    if (!state) return;
    const input = { operation_id: randomId(), generation: state.generation, ...(deleteNotes ? { request: { delete_notes: true } } : {}) };
    await this.send(await this.queueOperation(input.operation_id, id, 'delete', JSON.stringify(input)));
  }
  /**
   * Records a refresh of an idle project computer, or null while a task holds a claim or another operation is pending.
   * claimQueuedTask takes the project's lock and excludes repositories with a pending environment_operations row. The
   * claims are checked and `refresh` recorded in one PostgreSQL transaction holding the same lock, so a claim either
   * committed before and is seen here, or waits and then sees the pending refresh: no race window.
   */
  async queueRefresh(repositoryId: string, generation: number): Promise<Row | null> {
    const input = { operation_id: randomId(), generation };
    return this.store.pg.transaction(async sql => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'project:' + repositoryId},0))`;
      if ((await sql`SELECT 1 FROM task_claims WHERE repository_id=${repositoryId} LIMIT 1`).length) return null;
      if (await clusterSql.get(this.store, "SELECT 1 FROM environment_operations WHERE repository_id=? AND state='pending'", repositoryId)) return null;
      return this.queueOperation(input.operation_id, repositoryId, 'refresh', JSON.stringify(input));
    });
  }
  /**
   * Records a pending environment operation with the node and binding epoch it is meant for; returns the row to send.
   * A project being removed gets none but the removal's own deletion of its computer (the removal fence).
   */
  private async queueOperation(operationId: string, repositoryId: string, action: string, input: string): Promise<Row> {
    this.steady = false;
    return this.store.pg.transaction(async sql => {
      if (action !== 'delete' && await removalMark(sql, repositoryId)) fail(409, 'repository_deleting');
      const { rows } = await clusterSql.run(this.store,
        "INSERT INTO environment_operations(id,repository_id,action,input,state,result) VALUES(?,?,?,?,'pending',NULL) RETURNING *",
        operationId, repositoryId, action, input);
      await recordOperationNodeBinding(this.store, operationId, repositoryId);
      return rows[0]!;
    });
  }
  /**
   * Deletes only the project's notes volume, best effort, after the row-deleting transaction has committed. The manager
   * keeps its own project row, so the deletion still works; nothing is saved back, the project no longer exists here for
   * the save to refer to. The caller records a failure instead of reporting the committed deletion as failed.
   */
  /** Every notes volume the manager owns, including ones no project row here refers to any more (#771). */
  async notesVolumes(): Promise<{ name: string; repository_id: string; created_at: string | null; node_id?: string }[]> {
    const answer = await this.manager.call('GET', '/v1/notes-volumes') as unknown;
    // The manager answers the bare array today; a proxy or a newer manager may wrap it in `volumes`. Any other answer is
    // unreadable rather than empty: an empty list would claim nothing is left behind while the read actually failed,
    // so every caller takes its documented failure path instead (#808).
    const volumes = Array.isArray(answer) ? answer : (answer as { volumes?: unknown } | null | undefined)?.volumes;
    if (!Array.isArray(volumes)) fail(503, 'manager_notes_volumes_unavailable');
    return volumes as { name: string; repository_id: string; created_at: string | null; node_id?: string }[];
  }
  /** Idempotent, name-based reclaim: it works after the project row is gone, which a retried deletion needs (#771). */
  async reclaimNotes(id: string, waitMs = 120_000, nodeId?: string): Promise<void> {
    await this.manager.call('POST', `/v1/projects/${id}/notes/reclaim`, nodeId ? { node_id: nodeId } : {}, waitMs);
  }
  async removeNotes(id: string, waitMs = 120_000): Promise<void> {
    const state = await this.manager.call('GET', '/v1/projects/' + id);
    // Without the manager's state the volume cannot be identified, so the caller's audit names a removal that did not
    // happen; the volume, if any, is left behind for a later sweep.
    if (!state) fail(503, 'manager_project_missing');
    const input = { operation_id: randomId(), generation: state.generation, request: { delete_notes: true } };
    await this.manager.call('POST', `/v1/projects/${id}/delete`, input, waitMs);
  }
  /** This process removes the project: background work here leaves it alone at once, before the mark is read back. */
  beginRemoval(id: string): void { this.removing.add(id); }
  endRemoval(id: string): void { this.removing.delete(id); }
  /** True while the project is being deleted, here or by another process; background work leaves its computer alone. */
  isRemoving(id: string): boolean { return this.removing.has(id) || !!this.store.directory.project(id)?.removing_by; }
  /** The projects with a policy (the ones reconciliation looks after), with whether each is enabled, by name. */
  private async configured(): Promise<{ id: string; enabled: number; task_concurrency: number | null }[]> {
    return (await this.store.pg.sql`SELECT r.id, p.enabled, p.task_concurrency FROM repositories r JOIN policies p ON p.repository_id = r.id
      ORDER BY r.full_name, r.id`).map(row => ({
      id: String(row.id),
      enabled: Number(row.enabled),
      task_concurrency: row.task_concurrency == null ? null : Number(row.task_concurrency),
    }));
  }
  private async notesApi(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const match = /^\/api\/repositories\/([^/]+)\/notes(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return undefined;
    const id = match[1]!; let name = match[2]; repository(this.store, user, id);
    try { if (name !== undefined) name = decodeURIComponent(name); } catch { return fail(400, 'invalid_note_name'); }
    if (this.isRemoving(id)) fail(409, 'repository_deleting');
    if (!['GET','PUT','DELETE'].includes(method) || method !== 'GET' && !name) fail(404, 'not_found');
    fields(input, method === 'PUT' ? ['content'] : []);
    if (method === 'PUT') {
      const blocked = ephemeralNoteArtifact(name);
      if (blocked) fail(400, blocked.code, 'name', { reason: blocked.reason, message: blocked.message });
      const content = input.content;
      if (typeof content !== 'string') return fail(400, 'invalid_note_content');
    }
    const result = await this.manager.call(method, `/v1/projects/${id}/notes${name === undefined ? '' : '/' + encodeURIComponent(name)}`, method === 'PUT' ? { content: configuredRedactor(this.store).text(String(input.content)) } : undefined);
    if (method !== 'GET') this.store.audit(user.id, method === 'PUT' ? 'notes.written' : 'notes.deleted', name!, id);
    return result;
  }
  private async send(op: Row): Promise<Json> {
    this.store.trajectories.results.directory(projectResultOwner(op.repository_id));
    const { policy_enabled, ...request } = JSON.parse(op.input);
    if (op.state === 'pending' && typeof policy_enabled === 'boolean')
      await applyEnvironmentPolicy(this.store, String(op.repository_id), String(op.id), policy_enabled);
    try {
      // Starting, resetting, reconfiguring or refreshing may build a package image and run the setup script: allow up to 35 minutes.
      const result = await this.manager.call('POST', `/v1/projects/${op.repository_id}/${op.action}`, request, ['start', 'reset', 'configure', 'refresh'].includes(op.action) ? 35 * 60000 : 90000);
      if(op.action==='configure'){
        const computer = (result as any)?.computer;
        const buildState = String(computer?.build?.state || '');
        // Only commit the console spec layer when the change applied synchronously; async builds sync via spec_revision once ready.
        // The layer lives in PostgreSQL and is saved before the operation completes: should completing fail, the retry of the
        // same operation merges the same keys again.
        if (!['queued', 'building', 'cancelling'].includes(buildState)) {
          const base = await consoleComputer(this.store, op.repository_id, computer);
          const { rerun_setup: _rerun, rebuild: _rebuild, ...values } = JSON.parse(op.input).request;
          // Merge requested keys into the existing console layer (preserving any unapplied imported fields);
          // a null resource follows the default again, so it leaves the console layer.
          const spec: Record<string, unknown> = { ...base, ...values };
          for (const key of Object.keys(spec)) if (spec[key] === null) delete spec[key];
          const rev = typeof computer?.spec_revision === 'number' ? Number(computer.spec_revision) : undefined;
          await saveConsoleComputer(this.store, op.repository_id, spec, rev);
        }
      }
      await this.store.pg.transaction(async () => {
        await this.save(result); await clusterSql.run(this.store, "UPDATE environment_operations SET state='completed',result=? WHERE id=?", JSON.stringify(result), op.id);
      }); return result;
    } catch (error) {
      // No project operation ran during recovery. Keep the intention pending with its original id for the next pass.
      if (error instanceof HttpError && error.code === 'manager_not_ready') throw error;
      // A timeout may mean the operation completed. Leave it pending and reconcile the same id.
      const state = await this.manager.call('GET', `/v1/projects/${op.repository_id}`).catch(() => null);
      if (state) await this.save(state);
      if (error instanceof Error && !['manager_unavailable','service_unavailable'].includes(error.message)) await clusterSql.run(this.store, "UPDATE environment_operations SET state='failed',result=? WHERE id=?", JSON.stringify({ error: error.message }), op.id);
      throw error;
    }
  }
  // One project computer: its fixed spec, current queue and recent execution history.
  async detail(id: string, user?: Actor): Promise<Json> {
    const { operation_pending: pending, ...saved } = (await clusterSql.get(this.store, `SELECT r.full_name,p.enabled,e.repository_id,e.generation,e.state,
        e.desired,e.error,e.started_at,e.revision,e.toolchain_pending,
        EXISTS(SELECT 1 FROM environment_operations o WHERE o.repository_id=r.id AND o.state='pending') AS operation_pending
      FROM repositories r JOIN policies p ON p.repository_id=r.id LEFT JOIN project_environments e ON e.repository_id=r.id WHERE r.id=?`, id))!;
    let observed = 'available';
    const live = await this.manager.call('GET', '/v1/projects/' + id).catch(error => {
      observed = error instanceof HttpError && error.code === 'manager_not_ready' ? 'recovering'
        : error instanceof HttpError && error.code !== 'manager_unavailable' ? 'error' : 'unavailable';
      return null;
    });
    if (!live && observed === 'available') observed = 'absent';
    if (live?.computer) await syncConsoleComputer(this.store, id, live.computer);
    // The recent tasks (tasks_repo_created), the running ones (by their claims) and the whole queue, read together.
    const sql = this.store.pg.sql;
    const [tasks, running, queued] = (await Promise.all([
      sql`SELECT id,kind,status,phase,object_number,generation,error_code,updated_at FROM tasks WHERE repository_id=${id}
        ORDER BY created_at DESC,id DESC LIMIT 20`,
      sql`SELECT t.id,t.kind,t.status,t.phase,t.object_number,c.claimed_at FROM task_claims c JOIN tasks t ON t.id=c.task_id
        WHERE c.repository_id=${id} ORDER BY c.claimed_at,t.id`,
      sql`SELECT id,kind,status,phase,object_number,created_at FROM tasks WHERE repository_id=${id} AND status='queued' ORDER BY created_at,id`,
    ])).map(rows => oldRows(rows) as Row[]) as [Row[], Row[], Row[]];
    const commands: Json[] = [];
    const logs = await recentProjectLogs(this.store, { repository_id: id });
    for (const row of logs) {
      let entry: Json; try { entry = JSON.parse(row.content); } catch { continue; }
      // Only command logs are read whole: the header of a large one keeps its type and name, not its arguments.
      const isCommandTool = entry.type === 'tool' && (entry.name === 'run_command' || entry.name === 'bash') && entry.phase !== 'started';
      if (row.content_ref && (entry.type === 'command' || isCommandTool)) try { entry = JSON.parse(await logContent(this.store, row)); } catch { continue; }
      const command = entry.type === 'command' ? entry : isCommandTool ? extractCommandToolLog(entry) : null;
      if (!command) continue;
      commands.push({ task_id: row.task_id, kind: row.kind, object_number: row.object_number, created_at: row.created_at, command: command.command,
        exit_code: command.exit_code ?? null, timed_out: !!command.timed_out, error: command.error ?? null });
      if (commands.length >= 30) break;
    }
    const computer = live?.computer ? (user ? sanitizeComputerForActor(user, live.computer) : live.computer) : null;
    const nodes = clusterView(this.store), bindingRow = nodes.binding(id), boundNode = bindingRow ? nodes.node(String(bindingRow.node_id)) : undefined;
    const localNodeRow = bindingRow ? undefined : nodes.node(LOCAL_NODE_ID);
    const node_binding = bindingRow
      ? {
          node_id: String(bindingRow.node_id),
          node_name: boundNode?.name ? String(boundNode.name) : String(bindingRow.node_id),
          node_status: boundNode?.status ? String(boundNode.status) : 'unknown',
          node_arch: boundNode?.arch ? String(boundNode.arch) : null,
          state: String(bindingRow.state),
          binding_epoch: Number(bindingRow.binding_epoch || 1),
        }
      : {
          node_id: LOCAL_NODE_ID,
          node_name: localNodeRow?.name ? String(localNodeRow.name) : '本机节点 (local)',
          node_status: localNodeRow?.status ? String(localNodeRow.status) : 'online',
          node_arch: localNodeRow?.arch ? String(localNodeRow.arch) : null,
          state: 'bound',
          binding_epoch: 1,
        };
    return { observation: { status: observed, checked_at: new Date().toISOString(), state: live?.state ?? null },
      can_configure: user ? canConfigureProject(user, id) : undefined,
      node_binding,
      environment: { ...saved, repository_id: id, state: saved.state || (saved.enabled ? 'provisioning' : 'stopped'), computer,
        operation_pending: !!pending },
      running_tasks: running,
      // The queue is independent of the recent-history window, so older waiting tasks stay visible.
      queued_tasks: queued,
      task_concurrency: await repositoryConcurrency(this.store, id), tasks:await withTaskMetrics(this.store,tasks), commands };
  }
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const notes = await this.notesApi(user, method, url, input); if (notes) return notes;
    if (!url.pathname.startsWith('/api/environments')) return undefined;
    if (url.pathname === '/api/environments' && method === 'GET') {
      const sql = this.store.pg.sql, filters = [pgScope(sql, user, 'r.id')];
      for (const [key, column] of [['repository_id','r.id'],['account_id','r.account_id'],['owner_id','r.owner_id']]) {
        const value = url.searchParams.get(key!); if (value) { if (key === 'repository_id') repository(this.store, user, value); filters.push(sql`${sql(column!)} = ${value}`); }
      }
      // By name without (ASCII) case, as the SQLite column's NOCASE ordered it; flags as 0/1. The claims (one per running
      // task, so few) are grouped once: a correlated aggregate per project cost about 0.3 ms a project.
      const rows = oldShape(await sql`SELECT r.id AS repository_id,r.full_name,r.account_id,r.owner_id,p.enabled,
        e.generation,coalesce(e.state,CASE WHEN p.enabled=1 THEN 'provisioning' ELSE 'stopped' END) AS state,e.desired,e.error,e.started_at,
        EXISTS(SELECT 1 FROM environment_operations o WHERE o.repository_id=r.id AND o.state='pending') AS operation_pending,
        coalesce(running.tasks, '[]') AS running_tasks
        FROM repositories r JOIN policies p ON p.repository_id=r.id LEFT JOIN project_environments e ON e.repository_id=r.id
        LEFT JOIN (SELECT c.repository_id, json_agg(json_build_object('id',t.id,'kind',t.kind,'status',t.status,'object_number',t.object_number)
            ORDER BY c.claimed_at,t.id) AS tasks
          FROM task_claims c JOIN tasks t ON t.id=c.task_id GROUP BY c.repository_id) running ON running.repository_id=r.id
        WHERE ${filters.reduce((all, part) => sql`${all} AND ${part}`)} ORDER BY lower(r.full_name) COLLATE "C", r.id`);
      return { environments: rows.map(row => ({ ...row, running_tasks: JSON.parse(String(row.running_tasks)) })) };
    }
    const cliConfigMatch = /^\/api\/environments\/([^/]+)\/cli-config$/.exec(url.pathname);
    if (cliConfigMatch) {
      const id = cliConfigMatch[1]!;
      repository(this.store, user, id);
      if (this.isRemoving(id) && method !== 'GET') fail(409, 'repository_deleting');
      if (method === 'GET') {
        return await this.manager.call('GET', `/v1/projects/${id}/cli-config`, undefined, 15_000);
      }
      requireProjectConfigWrite(user, id);
      if (method === 'PUT') {
        fields(input, ['cli', 'file', 'content']);
        const cli = input.cli, file = input.file, content = input.content;
        if (typeof cli !== 'string' || typeof file !== 'string' || typeof content !== 'string') {
          return fail(400, 'invalid_cli_config');
        }
        if (!content.trim() || content.includes('\0') || Buffer.byteLength(content, 'utf8') > MAX_CLI_CONFIG_BYTES) {
          return fail(400, 'invalid_cli_config_content');
        }
        // Forward directly to manager → runner; control plane never stores or logs config file contents (#1260).
        const written = await this.manager.call('PUT', `/v1/projects/${id}/cli-config`, { cli, file, content }, 15_000);
        this.store.audit(user.id, 'environment.cli_config_written', `${cli}:${file}`, id);
        return written;
      }
      if (method === 'DELETE') {
        fields(input, ['cli', 'file']);
        const cli = typeof input.cli === 'string' ? input.cli : url.searchParams.get('cli');
        const file = typeof input.file === 'string' ? input.file : url.searchParams.get('file');
        if (!cli || !file) fail(400, 'invalid_cli_config');
        const removed = await this.manager.call('DELETE', `/v1/projects/${id}/cli-config`, { cli, file }, 15_000);
        this.store.audit(user.id, 'environment.cli_config_deleted', `${cli}:${file}`, id);
        return removed;
      }
      return fail(405, 'method_not_allowed');
    }
    const cancelBuild = /^\/api\/environments\/([^/]+)\/build\/cancel$/.exec(url.pathname);
    if (cancelBuild) {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      const id = cancelBuild[1]!; repository(this.store, user, id);
      requireProjectConfigWrite(user, id);
      if (this.isRemoving(id)) fail(409, 'repository_deleting');
      const result = await this.manager.call('POST', `/v1/projects/${id}/build/cancel`, {});
      if (result?.environment) await this.save(result.environment);
      this.store.audit(user.id, 'environment.build_cancelled', id, id);
      return result?.environment?.computer ? { ...result, environment: { ...result.environment, computer: sanitizeComputerForActor(user, result.environment.computer) } } : result;
    }
    const match = /^\/api\/environments\/([^/]+)(?:\/(start|stop|reset|delete|configure|stats))?$/.exec(url.pathname);
    if (!match) return fail(404, 'not_found');
    const id = match[1]!; repository(this.store, user, id);
    if (!match[2] && method === 'GET') return this.detail(id, user);
    if (this.isRemoving(id) && method !== 'GET') fail(409, 'repository_deleting');
    if (match[2] === 'stats' && method === 'GET') return { stats: await this.manager.call('GET', `/v1/projects/${id}/stats`) };
    if (method !== 'POST' || !match[2]) return fail(404, 'not_found');
    fields(input, ['operation_id','generation','confirm','spec']);
    if (!/^[a-f0-9]{48}$/.test(String(input.operation_id || '')) || !Number.isSafeInteger(input.generation)) fail(400, 'invalid_operation');
    if (match[2] === 'delete') { superAdmin(user); if (input.confirm !== true) fail(400, 'confirmation_required'); }
    // Resource limits and network egress remain super-admin-only; project admins (config.write) may configure software overlays.
    if (match[2] === 'configure') {
      requireProjectConfigWrite(user, id);
      if (!input.spec || typeof input.spec !== 'object' || Array.isArray(input.spec)) fail(400, 'invalid_spec');
      authorizeComputerSpec(user, input.spec as Json);
    }
    else if (input.spec !== undefined) fail(400, 'invalid_operation');
    const previous = await clusterSql.get(this.store, 'SELECT * FROM environment_operations WHERE id=?', String(input.operation_id));
    const payload = JSON.stringify({ operation_id: input.operation_id, generation: input.generation, ...(match[2] === 'configure' ? { request: input.spec } : { policy_enabled: match[2] === 'start' || match[2] === 'reset' }) });
    if (previous && (previous.repository_id !== id || previous.action !== match[2] || previous.input !== payload && previous.input !== JSON.stringify({ operation_id: input.operation_id, generation: input.generation }))) fail(409, 'operation_id_conflict');
    if (!previous && await clusterSql.get(this.store, "SELECT 1 FROM environment_operations WHERE repository_id=? AND state='pending'", id)) fail(409, 'environment_operation_pending');
    this.store.trajectories.results.directory(projectResultOwner(id));
    const state = await this.manager.call('GET', '/v1/projects/' + id) || await this.manager.call('PUT', '/v1/projects/' + id);
    await this.save(state);
    if(match[2]==='configure'&&!previous)await rememberConsoleComputer(this.store,id,state.computer);
    if (!previous && input.generation !== state.generation) fail(409, 'stale_generation');
    const operation = previous ?? await this.queueOperation(String(input.operation_id), id, match[2]!, payload);
    if (!previous) this.store.audit(user.id, 'environment.' + match[2], String(input.operation_id), id);
    return { environment: await this.send(operation) };
  }
}

/**
 * Control-plane startup sequence: fail closed by marking saved project_environments rows toolchain_pending=1,
 * start TaskEngine immediately without blocking on long-running pending environment_operations, and launch
 * background reconciliation so each repository's live toolchain_pending clears once the manager answers.
 */
export async function startProjectRuntime(
  projects: Pick<ProjectService, 'markStartupPending' | 'reconcile'>,
  engine: { start(): void },
  onError: (error: unknown) => void = error => console.error('[projects] reconciliation failed:', error),
  options: { background?: boolean } = {},
): Promise<void> {
  await projects.markStartupPending();
  engine.start();
  const firstPass = projects.reconcile().catch(onError);
  if (!options.background) await firstPass;
}
