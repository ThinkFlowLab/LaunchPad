import { configuredRedactor, configuredRedactorFingerprint, registeredRedactor } from '../core/redaction.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Store, Row } from '../storage/database.js';
import type { OldValue } from '../db/old-sql.js';
import { oldSql } from '../db/old-sql.js';
import type { Manager } from '../projects/service.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub } from '../github/client.js';
import { openGithubApiProxy, storeGithubGateway, type GithubApiProxyHandle } from '../github/gateway.js';
import { backgroundQuotaBlockedUntil, blockedUntil } from '../github/rate-limits.js';
import { Redactor, TaskError } from '../agent/common.js';
import { fail } from '../core/security.js';
import {
  readProjectBoardSettings,
  type ProjectBoardConfig,
} from './config.js';
import {
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  sanitizeDeliverySnapshotForPublicBoard,
} from '../pr-metrics/snapshot.js';
import {
  configurePublicBoard,
  independentBoardOrigin,
  parseBoardScopes,
  publishedRepositories,
  queueBoard,
  resolveBoardCooldownMs,
  resolveBoardNow,
  resolveBoardReconcileMs,
  type BoardScope,
} from './state.js';
import {
  BoardStagingSecurityError,
  RETIRED_PREV_PATHS,
  runFinalizeBoardStagingWorker,
  type FinalizeBoardStagingInput,
  type FinalizeBoardStagingResult,
  type SeedExtensionCacheEntry,
} from './redaction-worker.js';
import {
  buildManagedBoardManifestEntry,
  buildManagedBoardStaticStage,
  getManagedBoardView,
  readManagedBoardRow,
  recordManagedBoardPublished,
  recordManagedBoardPublishFailure,
  type ManagedBoardStateView,
} from './managed.js';
import { recordManagedBoardAiStepWrite } from './managed-ai-steps.js';
import { defaultManagedBoardDocument, type ManagedBoardDocument } from './managed-schema.js';
import {
  buildManifestExtensions,
  getBoardExtensionRow,
  listBoardExtensions,
  type BoardExtensionRunView,
  type BoardManifestExtensionEntry,
} from './extensions.js';
import {
  copyDirectoryTree,
  replaceDirectoryFromStage,
  runBoardExtension,
  type PublishExtensionOutputsInput,
  type RunBoardExtensionRequest,
} from './extension-runner.js';
import { claimDueExtensionTriggers } from './extension-triggers.js';
import { updateBoardJob } from './repo.js';
import { removeProjectBoardScripts } from './scripts.js';
import { removeProjectBoardData } from './data.js';
import { addObsoleteCiShards } from './ci-shards.js';
import { servePublishedBoard, type ServeBoardOptions } from './serve.js';
import { setRepositoryPrivacy } from '../installations/repositories.js';

export type { ServeBoardOptions } from './serve.js';

const run = promisify(execFile);
// checks: what a scheduled run reports in its check runs (#938); dropped where the installation does not grant it.
const readPermissions = { contents: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read', metadata: 'read' };
const MAX_EXTENSION_CONCURRENCY_PER_REPO = 2;

export interface CollectorBoardConfig extends ProjectBoardConfig {
  revision: number;
  internal_contributors_explicit?: boolean;
}
export interface Collection {
  repository: Row;
  token: string;
  apiUrl: string;
  directory: string;
  stateDirectory: string;
  allowPrivate: boolean;
  prevDirectory?: string;
  dirtyScopes?: readonly BoardScope[];
  reconcileMs?: number;
  boardConfig?: CollectorBoardConfig;
}
export interface PublicBoardsOptions {
  cooldownMs?: number;
  reconcileMs?: number;
  now?: () => number;
  manager?: Manager;
  gitCache?: GitCache;
  maxExtensionConcurrencyPerRepo?: number;
  finalizer?: (input: FinalizeBoardStagingInput) => Promise<FinalizeBoardStagingResult>;
  onFinalized?: (info: { repositoryId: string; fullName: string; fullRedaction: boolean; result: FinalizeBoardStagingResult }) => void;
}
export async function collectBoard(input: Collection): Promise<void> {
  // Only the source read token enters the subprocess. App keys and the host's credentials stay in the control plane.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    GITHUB_TOKEN: input.token,
    BOT_GITHUB_API_URL: input.apiUrl,
    GSB_ALLOW_PRIVATE: input.allowPrivate ? '1' : '0',
    GSB_DATA_DIR: join(input.stateDirectory, '.data'),
    GSB_CACHE_DIR: join(input.stateDirectory, '.cache'),
  };
  if (input.prevDirectory) env.BOT_PUBLIC_BOARD_PREV_DIR = input.prevDirectory;
  if (input.dirtyScopes?.length) env.BOT_PUBLIC_BOARD_DIRTY_SCOPES = input.dirtyScopes.join(',');
  env.BOT_PUBLIC_BOARD_RECONCILE_MS = String(input.reconcileMs ?? resolveBoardReconcileMs());
  if (input.boardConfig) {
    await mkdir(input.stateDirectory, { recursive: true });
    const configPath = join(input.stateDirectory, '.board-config.json');
    const tmpPath = `${configPath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    await writeFile(tmpPath, JSON.stringify(input.boardConfig), 'utf8');
    await rename(tmpPath, configPath);
    env.BOT_PUBLIC_BOARD_CONFIG_FILE = configPath;
  }
  await run(process.execPath, [resolve('public-board/collect.mjs'), String(input.repository.full_name), input.directory, input.stateDirectory],
    { env, timeout: 12 * 60_000, maxBuffer: 1024 * 1024 });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function regularFileExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

function boardRedactorForRepo(store: Store, repositoryId: string, base = new Redactor()): Redactor {
  registeredRedactor(store, base);
  for (const value of configuredRedactor(store, repositoryId).values) base.addExact(value);
  return base;
}

async function listSubdirNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAtomicJson(target: string, value: unknown): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  await writeFile(tmp, JSON.stringify(value), 'utf8');
  await rename(tmp, target);
}

/** A durable, coalescing queue: collection never holds up GitHub's delivery response. */
export class PublicBoards {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private readonly activePublishExtensions = new Set<string>();
  private readonly activeExtCountByRepo = new Map<string, number>();
  private readonly workingByRepo = new Map<string, Set<Promise<unknown>>>();
  private readonly allActiveExtensions = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    readonly store: Store,
    readonly directory: string,
    readonly apiUrl = 'https://api.github.com',
    readonly collector = collectBoard,
    readonly options: PublicBoardsOptions = {},
  ) {
    if (options.cooldownMs !== undefined || options.reconcileMs !== undefined || options.now !== undefined) {
      configurePublicBoard(store, { cooldownMs: options.cooldownMs, reconcileMs: options.reconcileMs, now: options.now });
    }
  }
  /** Resolves once the first tick recovered interrupted runs and seeded new boards. */
  start(): Promise<void> {
    this.closed = false;
    // Each tick recovers (until that succeeded once), periodically seeds, then probes before draining; a tick still running when the next is due is skipped.
    let recovered = false, lastSeedAt = -Infinity, ticking: Promise<void> | undefined;
    const tick = () => ticking ??= (async () => {
      if (!recovered) { await this.recoverInterruptedExtensionRuns(); recovered = true; }
      const nowMs = this.now();
      if (!Number.isFinite(lastSeedAt) || Math.abs(nowMs - lastSeedAt) >= 30_000) {
        lastSeedAt = nowMs;
        await this.seed();
      }
      if (!independentBoardOrigin(this.store)) return;
      const [probe] = await this.store.pg.sql<{ boards: boolean; extensions: boolean }[]>`SELECT
        EXISTS(SELECT 1 FROM public_board_jobs WHERE generation > collected_generation AND next_attempt <= ${nowMs}) AS boards,
        ${this.options.manager ? this.store.pg.sql`EXISTS(SELECT 1 FROM public_board_extensions WHERE enabled=1 AND (
          (next_scheduled_at IS NOT NULL AND next_scheduled_at <= ${nowMs})
          OR (pending_trigger_at IS NOT NULL AND pending_trigger_at <= ${nowMs})
        ))` : this.store.pg.sql`false`} AS extensions`;
      if (probe?.boards) void this.drain().catch(() => {});
      if (probe?.extensions) void this.drainExtensions().catch(() => {});
    })().catch(() => {}).finally(() => { ticking = undefined; });
    this.timer = setInterval(tick, 1000);
    this.timer.unref();
    return tick();
  }
  async seed(): Promise<void> {
    if (!independentBoardOrigin(this.store)) return;
    for (const repo of await publishedRepositories(this.store)) {
      if (repo.generation == null) await queueBoard(this.store, repo.account_id, repo.repository_id, { immediate: true, scopes: ['all'] });
    }
  }
  drain(): Promise<void> {
    return this.running ||= this.work().finally(() => { this.running = undefined; });
  }
  /** Immediately wakes the extension scheduler so newly queued rebuilds start without waiting for the next tick. */
  pokeExtensions(): void {
    void this.drainExtensions().catch(() => {});
  }
  /** Claims due Webhook/Cron extension triggers and starts them concurrently up to per-repo limits. */
  async drainExtensions(): Promise<void> {
    if (this.closed || !this.options.manager || !independentBoardOrigin(this.store)) return;
    const claimed = await claimDueExtensionTriggers(this.store, this.now(), {
      activeExtensionIds: this.activePublishExtensions,
      activeCountsByRepo: this.activeExtCountByRepo,
      maxPerRepo: this.options.maxExtensionConcurrencyPerRepo ?? MAX_EXTENSION_CONCURRENCY_PER_REPO,
    });
    // The claim read each tab: its run starts (and shows in workingForProject) before this resolves.
    for (const item of claimed) {
      void this.startExtension(item.extension.id, {
        repositoryId: item.extension.repository_id,
        slug: item.extension.slug,
        mode: 'publish',
        triggerKind: item.triggerKind,
        triggerRef: item.triggerRef,
        triggerContext: item.triggerContext,
      }).catch(() => {});
    }
  }
  /** Runs one custom static-site tab build (`dry_run` or `publish`) deterministically on the repository's project computer. */
  async runExtension(req: RunBoardExtensionRequest): Promise<BoardExtensionRunView> {
    const extRow = await getBoardExtensionRow(this.store, req.repositoryId, req.slug);
    if (!extRow) return fail(404, 'board_extension_not_found');
    return this.startExtension(String(extRow.id), req);
  }
  /** Registers the run synchronously, so a publish already running refuses the next one and removal waits for it. */
  private async startExtension(extId: string, req: RunBoardExtensionRequest): Promise<BoardExtensionRunView> {
    if (req.mode === 'publish' && this.activePublishExtensions.has(extId)) {
      return fail(409, 'board_extension_run_in_progress');
    }
    if (req.mode === 'publish') this.activePublishExtensions.add(extId);
    this.activeExtCountByRepo.set(req.repositoryId, (this.activeExtCountByRepo.get(req.repositoryId) ?? 0) + 1);

    const runPromise = runBoardExtension(
      {
        store: this.store,
        boardDirectory: this.directory,
        manager: this.options.manager,
        apiUrl: this.apiUrl,
        gitCache: this.options.gitCache,
        now: () => this.now(),
        publishOutputs: input => this.publishExtensionOutputs(input),
      },
      req,
    );

    const repoSet = this.workingByRepo.get(req.repositoryId) ?? new Set<Promise<unknown>>();
    this.workingByRepo.set(req.repositoryId, repoSet);
    repoSet.add(runPromise);
    this.allActiveExtensions.add(runPromise);

    try {
      return await runPromise;
    } finally {
      if (req.mode === 'publish') this.activePublishExtensions.delete(extId);
      const nextCount = Math.max(0, (this.activeExtCountByRepo.get(req.repositoryId) ?? 1) - 1);
      if (nextCount === 0) this.activeExtCountByRepo.delete(req.repositoryId);
      else this.activeExtCountByRepo.set(req.repositoryId, nextCount);
      repoSet.delete(runPromise);
      if (!repoSet.size && this.workingByRepo.get(req.repositoryId) === repoSet) {
        this.workingByRepo.delete(req.repositoryId);
      }
      this.allActiveExtensions.delete(runPromise);
    }
  }
  /** Active in-flight board extension promises for a repository (awaited by ProjectRemoval before deleting rows). */
  workingForProject(repositoryId: string): Promise<unknown>[] {
    return [...(this.workingByRepo.get(repositoryId) ?? [])];
  }
  /** Removes all on-disk board snapshots, extension state directories, board scripts, and board data for a deleted repository. */
  async removeProject(repositoryId: string): Promise<void> {
    await removeProjectBoardScripts(this.directory, repositoryId);
    await removeProjectBoardData(this.directory, repositoryId);
    let entries;
    try { entries = await readdir(this.directory, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'scripts' || entry.name === 'data') continue;
      await rm(join(this.directory, entry.name, repositoryId), { recursive: true, force: true }).catch(() => {});
    }
  }
  /**
   * Re-synchronizes `board/data/manifest.json` (and optionally purges a deleted tab's files and private state)
   * on the active published snapshot without waiting for a full GitHub re-collection.
   */
  async syncManifestAndPruneExtension(
    repositoryId: string,
    options: { removeSlug?: string } = {},
  ): Promise<void> {
    await this.withRepoLock(repositoryId, async () => {
      const jobs = await oldSql(this.store.pg).all(
        `SELECT j.account_id, j.repository_id, j.active_path, j.redaction_fingerprint,
                COALESCE(i.full_name, r.full_name) AS full_name
           FROM public_board_jobs j
           LEFT JOIN installed_repositories i ON i.account_id=j.account_id AND i.repository_id=j.repository_id
           LEFT JOIN repositories r ON r.id=j.repository_id
          WHERE j.repository_id=?`,
        repositoryId,
      );
      if (options.removeSlug) {
        const accountIds = new Set(jobs.map(j => String(j.account_id)));
        try {
          for (const entry of await readdir(this.directory, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== 'scripts' && entry.name !== 'data') accountIds.add(entry.name);
          }
        } catch { /* directory may not exist yet */ }
        for (const accountId of accountIds) {
          const boardRoot = resolve(this.directory, accountId, repositoryId);
          await rm(join(boardRoot, 'state/extensions', options.removeSlug), { recursive: true, force: true }).catch(() => {});
          await rm(join(boardRoot, 'state/published-ext', options.removeSlug), { recursive: true, force: true }).catch(() => {});
          await rm(join(boardRoot, 'state/published-apps', options.removeSlug), { recursive: true, force: true }).catch(() => {});
        }
      }
      for (const job of jobs) {
        const prevDir = typeof job.active_path === 'string' && job.active_path ? job.active_path : '';
        const fullName = typeof job.full_name === 'string' && job.full_name ? job.full_name : '';
        if (!prevDir || !fullName || !(await pathExists(join(prevDir, 'board/data/snapshot.json')))) continue;
        const accountId = String(job.account_id);
        const root = resolve(this.directory, accountId, repositoryId);
        await mkdir(root, { recursive: true });
        let staging: string | undefined = await mkdtemp(join(root, 'snapshot-'));
        try {
          const redactor = boardRedactorForRepo(this.store, repositoryId);
          const removedSet = options.removeSlug ? new Set([options.removeSlug]) : new Set<string>();
          const seedCaches = await this.collectSeedCaches(repositoryId, prevDir, root, removedSet);
          const seedManagedCacheDir = await this.detectSeedManagedCacheDir(repositoryId, prevDir, root);
          const skipPrevPaths = await this.computeSkipPrevPaths(
            repositoryId,
            prevDir,
            options.removeSlug ? [options.removeSlug] : [],
          );
          const publishedSlugs = await this.detectPublishedSlugs(repositoryId, prevDir, root, removedSet);
          const hasManagedFiles = await this.detectPublishedManagedBoard(repositoryId, prevDir, root);
          await this.writeMergedManifest(staging, repositoryId, fullName, prevDir, publishedSlugs, undefined, hasManagedFiles);
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          await finalize({
            stagingDir: staging,
            prevDir,
            redactorValues: [...redactor.values],
            fullRedaction: false,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/', 'board/managed/'],
            seedCaches,
            seedManagedCacheDir,
            stateRoot: join(root, 'state'),
          });
          await updateBoardJob(this.store, accountId, repositoryId, { active_path: staging });
          staging = undefined;
          setTimeout(() => { void rm(prevDir, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        } finally {
          if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }
    });
  }

  private async recoverInterruptedExtensionRuns(): Promise<void> {
    const nowMs = this.now();
    await this.store.pg.sql`UPDATE public_board_extension_runs
          SET status='failed',
              finished_at=${nowMs},
              duration_ms=CASE WHEN started_at IS NOT NULL THEN GREATEST(0, ${nowMs}::bigint - started_at) ELSE 0 END,
              error_code='interrupted_by_restart',
              error_message='Build run was interrupted by a control-plane restart.'
        WHERE status IN ('queued','running')`;
  }
  private now(): number {
    return resolveBoardNow(this.store, this.options.now?.());
  }
  private cooldownMs(): number {
    return resolveBoardCooldownMs(this.store, this.options.cooldownMs);
  }
  private reconcileMs(): number {
    return resolveBoardReconcileMs(this.store, this.options.reconcileMs);
  }
  private withRepoLock<T>(repositoryId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repositoryId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => {}, () => {});
    this.repoLocks.set(repositoryId, tail);
    void tail.then(() => { if (this.repoLocks.get(repositoryId) === tail) this.repoLocks.delete(repositoryId); });
    return next;
  }
  private async computeSkipPrevPaths(
    repositoryId: string,
    prevDir: string | undefined,
    extraRemoveSlugs: readonly string[] = [],
    stagingDir?: string,
  ): Promise<string[]> {
    const skip = new Set<string>(RETIRED_PREV_PATHS);
    const hasIndependentOrigin = Boolean(independentBoardOrigin(this.store));
    const activeBySlug = new Map((await listBoardExtensions(this.store, repositoryId)).map(ext => [ext.slug, ext]));
    for (const slug of extraRemoveSlugs) {
      skip.add(`board/apps/${slug}`);
    }
    if (prevDir) {
      for (const slug of await listSubdirNames(join(prevDir, 'board/apps'))) {
        const ext = activeBySlug.get(slug);
        if (!ext || !ext.enabled || !hasIndependentOrigin) {
          skip.add(`board/apps/${slug}`);
        }
      }
      const managedRow = await readManagedBoardRow(this.store, repositoryId);
      if (!managedRow || Number(managedRow.enabled) !== 1 || !hasIndependentOrigin) {
        skip.add('board/managed');
      }
      if (stagingDir) await addObsoleteCiShards(skip, prevDir, stagingDir);
    }
    return [...skip];
  }
  private async detectSeedManagedCacheDir(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
  ): Promise<string | undefined> {
    if (!independentBoardOrigin(this.store)) return undefined;
    const managedRow = await readManagedBoardRow(this.store, repositoryId);
    if (!managedRow || Number(managedRow.enabled) !== 1 || !managedRow.published_json) return undefined;
    const prevHasManaged = prevDir ? await regularFileExists(join(prevDir, 'board/managed/index.html')) : false;
    if (prevHasManaged) return undefined;
    const cacheDir = join(boardRoot, 'state/published-managed');
    return (await regularFileExists(join(cacheDir, 'index.html'))) ? cacheDir : undefined;
  }
  private async detectPublishedManagedBoard(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    forcePublished = false,
  ): Promise<boolean> {
    if (!independentBoardOrigin(this.store)) return false;
    const managedRow = await readManagedBoardRow(this.store, repositoryId);
    if (!managedRow || Number(managedRow.enabled) !== 1) return false;
    if (forcePublished) return true;
    if (!managedRow.published_json) return false;
    if (prevDir && await regularFileExists(join(prevDir, 'board/managed/index.html'))) return true;
    return regularFileExists(join(boardRoot, 'state/published-managed/index.html'));
  }
  private async collectSeedCaches(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    excludedSlugs: ReadonlySet<string> = new Set(),
  ): Promise<SeedExtensionCacheEntry[]> {
    const seeds: SeedExtensionCacheEntry[] = [];
    if (!independentBoardOrigin(this.store)) return seeds;
    for (const ext of await listBoardExtensions(this.store, repositoryId)) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      const prevHasApp = prevDir ? await pathExists(join(prevDir, 'board/apps', ext.slug)) : false;
      const appDir = join(boardRoot, 'state/published-apps', ext.slug);
      const appCacheDir = !prevHasApp && (await pathExists(appDir)) ? appDir : undefined;
      if (appCacheDir) {
        seeds.push({ slug: ext.slug, appCacheDir });
      }
    }
    return seeds;
  }
  private async detectPublishedSlugs(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    excludedSlugs: ReadonlySet<string> = new Set(),
    addedSlug?: string,
  ): Promise<Set<string>> {
    const published = new Set<string>();
    if (!independentBoardOrigin(this.store)) return published;
    for (const ext of await listBoardExtensions(this.store, repositoryId)) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      if (ext.slug === addedSlug) {
        published.add(ext.slug);
        continue;
      }
      const inPrev = prevDir
        ? await regularFileExists(join(prevDir, 'board/apps', ext.slug, 'index.html'))
        : false;
      if (inPrev) {
        published.add(ext.slug);
        continue;
      }
      const inStagedState = await regularFileExists(join(boardRoot, 'state/published-apps', ext.slug, 'index.html'));
      if (inStagedState) published.add(ext.slug);
    }
    return published;
  }
  private async writeMergedManifest(
    stagingDir: string,
    repositoryId: string,
    fullName: string,
    snapshotSourceDir: string | undefined,
    publishedSlugs: ReadonlySet<string>,
    overrideExt?: { slug: string; lastCollectedAt: number; lastStatus: string; lastError: string | null },
    hasManagedFiles = false,
    overrideManaged?: { published: boolean; revision: number; publishedAt: number },
  ): Promise<void> {
    let generatedAt: string | null = null;
    const candidates: Array<{ dir: string; file: string }> = [
      { dir: stagingDir, file: 'board/data/snapshot.json' },
      ...(snapshotSourceDir
        ? [
            { dir: snapshotSourceDir, file: 'board/data/manifest.json' },
            { dir: snapshotSourceDir, file: 'board/data/snapshot.json' },
          ]
        : []),
    ];
    for (const { dir, file } of candidates) {
      try {
        const doc = JSON.parse(await readFile(join(dir, file), 'utf8'));
        if (typeof doc?.generated_at === 'string' && doc.generated_at) {
          generatedAt = doc.generated_at;
          break;
        }
      } catch { /* try next candidate */ }
    }
    const [settings, manifestExtensions, managedEntryRaw] = await Promise.all([
      readProjectBoardSettings(this.store, repositoryId, fullName),
      buildManifestExtensions(this.store, repositoryId, publishedSlugs),
      buildManagedBoardManifestEntry(this.store, repositoryId, hasManagedFiles || Boolean(overrideManaged?.published)),
    ]);
    const managedBoard = managedEntryRaw && overrideManaged
      ? {
          ...managedEntryRaw,
          published: overrideManaged.published,
          published_revision: overrideManaged.revision,
          published_at: overrideManaged.publishedAt,
          last_publish_status: 'succeeded',
          last_publish_error: null,
        }
      : managedEntryRaw;
    const extensions: BoardManifestExtensionEntry[] = manifestExtensions
      .map(entry =>
        overrideExt && entry.slug === overrideExt.slug
          ? {
              ...entry,
              published: true,
              last_collected_at: overrideExt.lastCollectedAt,
              last_status: overrideExt.lastStatus,
              last_error: overrideExt.lastError,
            }
          : entry,
      );
    const manifest = {
      schema: 'launchpad.board-manifest/v1',
      repository: fullName,
      title_label: settings.config.title_label,
      revision: settings.revision,
      generated_at: generatedAt,
      independent_origin: Boolean(independentBoardOrigin(this.store)),
      builtin_tabs: settings.config.builtin_tabs,
      ...(managedBoard ? { managed_board: managedBoard } : {}),
      extensions,
    };
    await writeAtomicJson(join(stagingDir, 'board/data/manifest.json'), manifest);
  }
  /**
   * Deterministically renders and atomically publishes a project's managed structured public board
   * onto the independent public-board domain (fail-closed scanned off the main thread).
   */
  async publishManagedBoard(
    repositoryId: string,
    actorId: string,
    options: { expectedRevision?: number; summary?: string; refreshOnly?: boolean } = {},
  ): Promise<ManagedBoardStateView> {
    if (!independentBoardOrigin(this.store)) return fail(409, 'board_origin_required');
    const publishedRepo = (await publishedRepositories(this.store, repositoryId)).find(
      row => String(row.repository_id) === repositoryId,
    );
    if (!publishedRepo) return fail(409, 'board_not_enabled');

    const accountId = String(publishedRepo.account_id);
    const fullName = String(publishedRepo.full_name);

    return this.withRepoLock(repositoryId, async () => {
      const row = await readManagedBoardRow(this.store, repositoryId);
      const currentRevision = row ? Number(row.draft_revision ?? 1) : 1;
      if (!options.refreshOnly && options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
        return fail(409, 'board_revision_conflict', 'expected_revision', {
          expected_revision: options.expectedRevision,
          current_revision: currentRevision,
        });
      }
      if (options.refreshOnly && (!row || !row.published_json || Number(row.enabled) !== 1)) {
        return getManagedBoardView(this.store, repositoryId, this.directory);
      }

      const rawJson = options.refreshOnly ? String(row!.published_json) : (row ? String(row.draft_json) : '');
      const doc: ManagedBoardDocument = rawJson
        ? (JSON.parse(rawJson) as ManagedBoardDocument)
        : defaultManagedBoardDocument(fullName);
      const targetRevision = options.refreshOnly
        ? Number(row!.published_revision ?? currentRevision)
        : currentRevision;

      let built: { stageDir: string; fullName: string; redactorValues: string[] };
      try {
        built = await buildManagedBoardStaticStage(this.store, repositoryId, this.directory, doc, targetRevision);
      } catch (err) {
        if (err instanceof BoardStagingSecurityError) {
          if (row) await recordManagedBoardPublishFailure(this.store, repositoryId, 'rejected', err.code).catch(() => {});
          return fail(400, 'managed_board_secret_blocked', 'publish', { code: err.code, reason: err.reason });
        }
        if (row) await recordManagedBoardPublishFailure(this.store, repositoryId, 'failed', 'managed_board_publish_failed').catch(() => {});
        throw err;
      }

      const boardRoot = resolve(this.directory, accountId, repositoryId);
      const nowMs = this.now();
      try {
        if (!options.refreshOnly) {
          await recordManagedBoardPublished(this.store, repositoryId, doc, targetRevision, actorId, {
            summary: options.summary,
            nowMs,
          });
        }
        await mkdir(boardRoot, { recursive: true });
        await replaceDirectoryFromStage(join(boardRoot, 'state/published-managed'), built.stageDir);

        const [job] = await this.store.pg.sql`SELECT active_path FROM public_board_jobs WHERE account_id=${accountId} AND repository_id=${repositoryId}`;
        const prevDir = typeof job?.active_path === 'string' && job.active_path ? job.active_path : undefined;
        if (prevDir && await pathExists(join(prevDir, 'board/data/snapshot.json'))) {
          let staging: string | undefined = await mkdtemp(join(boardRoot, 'snapshot-'));
          try {
            await copyDirectoryTree(join(boardRoot, 'state/published-managed'), join(staging, 'board/managed'));
            const seedRedactor = boardRedactorForRepo(this.store, repositoryId);
            const seedCaches = await this.collectSeedCaches(repositoryId, prevDir, boardRoot);
            const skipPrevPaths = [...(await this.computeSkipPrevPaths(repositoryId, prevDir)), 'board/managed'];
            const publishedSlugs = await this.detectPublishedSlugs(repositoryId, prevDir, boardRoot);
            await this.writeMergedManifest(
              staging,
              repositoryId,
              fullName,
              prevDir,
              publishedSlugs,
              undefined,
              true,
              { published: true, revision: targetRevision, publishedAt: nowMs },
            );
            const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
            const finalized = await finalize({
              stagingDir: staging,
              prevDir,
              redactorValues: [...new Set([...seedRedactor.values, ...built.redactorValues])],
              fullRedaction: false,
              skipPrevPaths,
              failClosedPrefixes: ['board/apps/', 'board/managed/'],
              seedCaches,
              stateRoot: join(boardRoot, 'state'),
            });
            if (String(finalized.snapshotRepoName || '').toLowerCase() !== fullName.toLowerCase()) {
              throw new Error('snapshot_scope_changed');
            }
            await updateBoardJob(this.store, accountId, repositoryId, { active_path: staging });
            staging = undefined;
            setTimeout(() => { void rm(prevDir, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
          } finally {
            if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
          }
        }
      } finally {
        await rm(built.stageDir, { recursive: true, force: true }).catch(() => {});
      }

      return getManagedBoardView(this.store, repositoryId, this.directory);
    });
  }
  /**
   * Called after `write_board_data` or OIDC ingest persists new `$BOARD_DATA_DIR` files:
   * updates matching managed AI step status and automatically refreshes the published managed board.
   */
  async onBoardDataUpdated(
    repositoryId: string,
    writtenPaths: readonly string[],
    meta: { source: 'task' | 'oidc'; taskId?: string | null; nowMs?: number },
  ): Promise<void> {
    const nowMs = meta.nowMs ?? this.now();
    if (meta.source === 'task') {
      await recordManagedBoardAiStepWrite(this.store, repositoryId, writtenPaths, meta.taskId ?? null, nowMs).catch(() => {});
    }
    if (!independentBoardOrigin(this.store)) return;
    const row = await readManagedBoardRow(this.store, repositoryId);
    if (!row || Number(row.enabled) !== 1 || !row.published_json) return;
    const publishedRepo = (await publishedRepositories(this.store, repositoryId)).find(
      r => String(r.repository_id) === repositoryId,
    );
    if (!publishedRepo) return;
    await this.publishManagedBoard(repositoryId, meta.source === 'task' ? `task:${meta.taskId ?? 'ai'}` : 'oidc', {
      refreshOnly: true,
    }).catch(() => {});
  }
  private async publishExtensionOutputs(input: PublishExtensionOutputsInput): Promise<void> {
    await this.withRepoLock(input.repositoryId, async () => {
      // Re-verify inside the repository lock that the tab is still enabled at the expected revision,
      // independent board origin is configured, and the repository board is still published.
      const [freshExt] = await this.store.pg.sql`SELECT id, slug, enabled, revision FROM public_board_extensions WHERE id=${input.extensionId}`;
      const stillPublished = Boolean(independentBoardOrigin(this.store)) && (await publishedRepositories(this.store, input.repositoryId)).some(
        row => String(row.account_id) === input.accountId && String(row.repository_id) === input.repositoryId,
      );
      if (
        !freshExt
        || String(freshExt.slug) !== input.slug
        || Number(freshExt.enabled) !== 1
        || Number(freshExt.revision) !== input.expectedRevision
        || !stillPublished
        || !independentBoardOrigin(this.store)
      ) {
        throw Object.assign(
          new Error('Tab was deleted, disabled, updated, independent origin cleared, or repository board was unpublished before publish commit.'),
          { runnerCode: 'board_extension_publish_aborted' },
        );
      }

      const boardRoot = resolve(this.directory, input.accountId, input.repositoryId);
      const [job] = await this.store.pg.sql`SELECT active_path FROM public_board_jobs WHERE account_id=${input.accountId} AND repository_id=${input.repositoryId}`;
      const prevDir = typeof job?.active_path === 'string' && job.active_path ? job.active_path : undefined;

      // If an active built-in snapshot exists, stage + off-main-thread fail-closed finalize + atomic swap BEFORE committing private state.
      if (prevDir && (await pathExists(join(prevDir, 'board/data/snapshot.json')))) {
        await mkdir(boardRoot, { recursive: true });
        let staging: string | undefined = await mkdtemp(join(boardRoot, 'snapshot-'));
        try {
          await copyDirectoryTree(input.appStageDir, join(staging, 'board/apps', input.slug));
          const seedRedactor = boardRedactorForRepo(this.store, input.repositoryId);
          const seedCaches = await this.collectSeedCaches(input.repositoryId, prevDir, boardRoot, new Set([input.slug]));
          const seedManagedCacheDir = await this.detectSeedManagedCacheDir(input.repositoryId, prevDir, boardRoot);
          const skipPrevPaths = await this.computeSkipPrevPaths(input.repositoryId, prevDir, [input.slug]);
          const publishedSlugs = await this.detectPublishedSlugs(input.repositoryId, prevDir, boardRoot, new Set(), input.slug);
          const hasManagedFiles = await this.detectPublishedManagedBoard(input.repositoryId, prevDir, boardRoot);
          await this.writeMergedManifest(staging, input.repositoryId, input.fullName, prevDir, publishedSlugs, {
            slug: input.slug,
            lastCollectedAt: input.finishedAt,
            lastStatus: 'succeeded',
            lastError: null,
          }, hasManagedFiles);
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          const finalized = await finalize({
            stagingDir: staging,
            prevDir,
            redactorValues: [...new Set([...seedRedactor.values, ...input.redactorValues])],
            fullRedaction: false,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/', 'board/managed/'],
            seedCaches,
            seedManagedCacheDir,
            stateRoot: join(boardRoot, 'state'),
          });
          if (String(finalized.snapshotRepoName || '').toLowerCase() !== input.fullName.toLowerCase()) {
            throw new Error('snapshot_scope_changed');
          }
          await updateBoardJob(this.store, input.accountId, input.repositoryId, { active_path: staging });
          staging = undefined;
          setTimeout(() => { void rm(prevDir, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        } finally {
          if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }

      // Persist extension private state and published static-site cache for inheritance by future built-in snapshots.
      await replaceDirectoryFromStage(join(boardRoot, 'state/extensions', input.slug), input.stateStageDir);
      await replaceDirectoryFromStage(join(boardRoot, 'state/published-apps', input.slug), input.appStageDir);
    });
  }

  private async work(): Promise<void> {
    if (!independentBoardOrigin(this.store)) return;
    // Which published repositories have a due job, in two reads per pass rather than one per repository; a due job is
    // read again just before it is collected, since the collections before it take time.
    const dueJob = (sql: string, ...params: OldValue[]) => oldSql(this.store.pg).all(`SELECT * FROM public_board_jobs
      WHERE generation>collected_generation AND next_attempt<=?${sql}`, this.now(), ...params);
    const due = new Set((await dueJob('')).map(row => `${row.account_id}\n${row.repository_id}`));
    const repos = due.size ? await publishedRepositories(this.store) : [];
    for (const repo of repos) {
      if (!due.has(`${repo.account_id}\n${repo.repository_id}`)) continue;
      const [job] = await dueJob(' AND account_id=? AND repository_id=?', String(repo.account_id), String(repo.repository_id)) as Row[];
      if (!job) continue;
      const root = resolve(this.directory, repo.account_id, repo.repository_id), github = new GitHub(this.store, { ...repo, id: repo.repository_id }, new Redactor(), async () => {}, this.apiUrl);
      let staging: string | undefined;
      let proxy: GithubApiProxyHandle | undefined;
      try {
        const meta = await github.connect(false, undefined, readPermissions, false);
        if (meta.full_name.toLowerCase() !== String(repo.full_name).toLowerCase()) throw new Error('repository_changed');
        if (typeof meta.private !== 'boolean') throw new Error('repository_visibility_unknown');
        await setRepositoryPrivacy(this.store, String(repo.repository_id), meta.private);
        const eligible = async () => Boolean(independentBoardOrigin(this.store))
          && (await publishedRepositories(this.store, String(repo.repository_id))).some(row => row.account_id === repo.account_id && row.repository_id === repo.repository_id);
        if (!await eligible()) continue;
        await mkdir(root, { recursive: true }); staging = await mkdtemp(join(root, 'snapshot-'));
        const initialPrev = job.active_path ? String(job.active_path) : undefined;
        const dirtyScopes = parseBoardScopes(job.dirty_scopes);
        const settings = await readProjectBoardSettings(this.store, String(repo.repository_id), String(repo.full_name));
        // Route 100% of built-in collector traffic through the unified GitHub quota pool & pacer;
        // the real GitHub credential stays in control-plane memory and never enters subprocess env.
        proxy = await openGithubApiProxy({
          store: this.store,
          apiUrl: this.apiUrl,
          token: github.token,
          bucket: github.bucket,
          readOnly: true,
          priority: 'background',
          allowedRepoFullName: String(repo.full_name),
          allowedRepoId: String(repo.repository_id),
        });
        github.redactor.add(proxy.token);
        await this.collector({
          repository: repo,
          token: proxy.token,
          apiUrl: proxy.url,
          directory: staging,
          stateDirectory: join(root, 'state'),
          allowPrivate: !!meta.private,
          prevDirectory: initialPrev,
          dirtyScopes,
          reconcileMs: this.reconcileMs(),
          boardConfig: {
            ...settings.config,
            revision: settings.revision,
          },
        });
        // Serialize final merge + active_path swap with any concurrent extension publish on this repository.
        await this.withRepoLock(String(repo.repository_id), async () => {
          const [freshJob] = await this.store.pg.sql`SELECT active_path, redaction_fingerprint FROM public_board_jobs
            WHERE account_id=${String(repo.account_id)} AND repository_id=${String(repo.repository_id)}`;
          const prevDirectory = freshJob?.active_path ? String(freshJob.active_path) : undefined;
          const redactor = boardRedactorForRepo(this.store, String(repo.repository_id), github.redactor);
          const seedCaches = await this.collectSeedCaches(String(repo.repository_id), prevDirectory, root);
          const seedManagedCacheDir = await this.detectSeedManagedCacheDir(String(repo.repository_id), prevDirectory, root);
          const skipPrevPaths = await this.computeSkipPrevPaths(String(repo.repository_id), prevDirectory, [], staging!);
          const publishedSlugs = await this.detectPublishedSlugs(String(repo.repository_id), prevDirectory, root);
          const hasManagedFiles = await this.detectPublishedManagedBoard(String(repo.repository_id), prevDirectory, root);
          await this.writeMergedManifest(staging!, String(repo.repository_id), String(repo.full_name), prevDirectory, publishedSlugs, undefined, hasManagedFiles);
          {
            try {
              const deliverySnap = await getRepositoryDeliverySnapshot(this.store, String(repo.repository_id), { window: '7d', nowMs: this.now() });
              const deliveryTrend = await getRepositoryDeliveryTimeseries(this.store, String(repo.repository_id), { window: '180d', nowMs: this.now() });
              const sanitizedDelivery = sanitizeDeliverySnapshotForPublicBoard(deliverySnap, deliveryTrend);
              await mkdir(join(staging!, 'board/data'), { recursive: true });
              await writeFile(join(staging!, 'board/data/delivery-health.json'), JSON.stringify(sanitizedDelivery));
              const summaryPath = join(staging!, 'summary.json');
              try {
                const rawSummary = JSON.parse(await readFile(summaryPath, 'utf8'));
                if (rawSummary && typeof rawSummary === 'object' && !Array.isArray(rawSummary)) {
                  rawSummary.deliveryHealth = sanitizedDelivery;
                  await writeFile(summaryPath, JSON.stringify(rawSummary));
                }
              } catch {}
            } catch {}
          }

          const fingerprint = configuredRedactorFingerprint(this.store);
          const fullRedaction = !prevDirectory || freshJob?.redaction_fingerprint !== fingerprint;
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          const finalized = await finalize({
            stagingDir: staging!,
            prevDir: prevDirectory,
            redactorValues: [...redactor.values],
            fullRedaction,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/', 'board/managed/'],
            seedCaches,
            seedManagedCacheDir,
            isolateFailClosedSlugs: fullRedaction,
            stateRoot: join(root, 'state'),
          });
          this.options.onFinalized?.({ repositoryId: String(repo.repository_id), fullName: String(repo.full_name), fullRedaction, result: finalized });
          if (String(finalized.snapshotRepoName || '').toLowerCase() !== String(repo.full_name).toLowerCase()) throw new Error('snapshot_scope_changed');
          if (!await eligible()) return;
          const completedAt = this.now(), cd = this.cooldownMs();
          // The generation collected is the one read at the start: a webhook that came meanwhile (queueBoard, which locks
          // the row) left a later generation and its scopes, which stay due after the cooldown.
          const generation = Number(job.generation);
          await this.store.pg.sql`UPDATE public_board_jobs
                SET active_path=${staging!},
                    collected_generation=${generation},
                    attempts=0,
                    last_error=NULL,
                    last_collected_at=${completedAt},
                    redaction_fingerprint=${fingerprint},
                    next_attempt=CASE WHEN generation>${generation} THEN ${cd > 0 ? completedAt + cd : 0}::bigint ELSE 0 END,
                    dirty_scopes=CASE WHEN generation>${generation} THEN dirty_scopes ELSE '' END
              WHERE account_id=${String(repo.account_id)} AND repository_id=${String(repo.repository_id)}`;
          staging = undefined;
          if (prevDirectory) setTimeout(() => { void rm(prevDirectory, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        });
      } catch (error) {
        const nowMs = this.now();
        const attempts = Number(job.attempts) + 1;
        const backoffUntil = nowMs + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10));
        // A rate-limited collection waits for the quota window (the proxy's, the bucket's background reserve or its block)
        // instead of the plain backoff.
        const bucket = github.bucket;
        const rateLimitUntil = Math.max(
          proxy?.lastRateLimitUntil ?? 0,
          bucket ? (await backgroundQuotaBlockedUntil(this.store, bucket, nowMs, 'core')) ?? 0 : 0,
          bucket ? (await backgroundQuotaBlockedUntil(this.store, bucket, nowMs, 'graphql')) ?? 0 : 0,
          bucket ? (await blockedUntil(this.store, bucket, nowMs, 'core')) ?? 0 : 0,
          bucket ? (await blockedUntil(this.store, bucket, nowMs, 'graphql')) ?? 0 : 0,
          error instanceof TaskError && error.code === 'github_rate_limited' && error.retryAfterMs !== undefined
            ? nowMs + error.retryAfterMs
            : 0,
        );
        const isRateLimited = rateLimitUntil > nowMs || (error instanceof TaskError && error.code === 'github_rate_limited');
        await updateBoardJob(this.store, String(repo.account_id), String(repo.repository_id),
          { attempts, next_attempt: Math.max(backoffUntil, rateLimitUntil), last_error: isRateLimited ? 'github_rate_limited' : 'collection_failed' });
      } finally {
        if (proxy) await proxy.close().catch(() => {});
        if (staging) await rm(staging, { recursive: true, force: true });
        if (github.token && (await this.store.pg.sql`SELECT type FROM accounts WHERE id=${String(repo.account_id)}`)[0]?.type === 'github_app') {
          await storeGithubGateway(this.store).revokeToken(this.apiUrl, github.token, { by: 'public_board', bucket: github.bucket }).catch(() => false);
        }
      }
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled([this.running, ...this.allActiveExtensions]);
  }
  async serve(req: IncomingMessage, res: ServerResponse, url: URL, serveOptions: ServeBoardOptions = {}): Promise<boolean> {
    return servePublishedBoard(this.store, req, res, url, serveOptions, { boardRedactorForRepo, regularFileExists, boardDirectory: this.directory });
  }
}
