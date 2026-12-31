import { oldSql } from '../db/old-sql.js';
import type { Store, Row } from '../storage/database.js';
import { onboardingObject } from '../onboarding/settings.js';
import { fail, type Json } from '../core/security.js';
import { executionDenials } from '../installations/archive.js';
import { sameOriginHostname, savedBoardOriginRecord } from '../onboarding/public-url.js';
import { setRepositoryPrivacy } from '../installations/repositories.js';
import { oldRows } from '../tasks/repo/shape.js';
import { parseProjectBoardConfigInput, projectBoardSettings, type ProjectBoardConfig } from './config.js';

export const DEFAULT_BOARD_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_BOARD_RECONCILE_MS = 24 * 60 * 60_000;
export const MIN_BOARD_RECONCILE_MS = 60_000;
export type BoardScope = 'repo' | 'issues' | 'pulls' | 'contributors' | 'releases' | 'ci' | 'reviews' | 'all';
const validScopes = new Set<BoardScope>(['repo', 'issues', 'pulls', 'contributors', 'releases', 'ci', 'reviews', 'all']);

export interface PublicBoardRuntimeOptions {
  cooldownMs?: number;
  reconcileMs?: number;
  now?: () => number;
  publicOrigin?: string;
  publicBoardOrigin?: string;
}

export interface BoardOriginView {
  origin: string | null;
  source: 'console' | 'deployment' | 'none';
  saved_origin: string | null;
  checked_at: string | null;
  deployment_origin: string | null;
  console_origin: string | null;
}

export interface QueueBoardOptions {
  scopes?: readonly BoardScope[];
  immediate?: boolean;
  cooldownMs?: number;
  now?: number;
}

const runtimeOptions = new WeakMap<Store, PublicBoardRuntimeOptions>();

export function configurePublicBoard(store: Store, options: PublicBoardRuntimeOptions): void {
  const prev = runtimeOptions.get(store) ?? {};
  runtimeOptions.set(store, { ...prev, ...options });
}

export function resolveBoardCooldownMs(store?: Store, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  const configured = store ? runtimeOptions.get(store)?.cooldownMs : undefined;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) return Math.floor(configured);
  const envRaw = process.env.BOT_PUBLIC_BOARD_COOLDOWN_MS?.trim();
  if (envRaw !== undefined && envRaw !== '') {
    const parsed = /^\d+$/.test(envRaw) ? Number(envRaw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`BOT_PUBLIC_BOARD_COOLDOWN_MS must be an integer >= 0, got ${JSON.stringify(process.env.BOT_PUBLIC_BOARD_COOLDOWN_MS)}`);
    }
    return parsed;
  }
  return DEFAULT_BOARD_COOLDOWN_MS;
}

export function resolveBoardReconcileMs(store?: Store, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  const configured = store ? runtimeOptions.get(store)?.reconcileMs : undefined;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) return Math.floor(configured);
  const envRaw = process.env.BOT_PUBLIC_BOARD_RECONCILE_MS?.trim();
  if (envRaw !== undefined && envRaw !== '') {
    const parsed = /^\d+$/.test(envRaw) ? Number(envRaw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0 || (parsed > 0 && parsed < MIN_BOARD_RECONCILE_MS)) {
      throw new Error(`BOT_PUBLIC_BOARD_RECONCILE_MS must be 0 or an integer >= ${MIN_BOARD_RECONCILE_MS}, got ${JSON.stringify(process.env.BOT_PUBLIC_BOARD_RECONCILE_MS)}`);
    }
    return parsed;
  }
  return DEFAULT_BOARD_RECONCILE_MS;
}

export function resolveBoardNow(store?: Store, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const clock = store ? runtimeOptions.get(store)?.now : undefined;
  return clock ? clock() : Date.now();
}

export function parseBoardScopes(raw: unknown): BoardScope[] {
  if (typeof raw !== 'string' || !raw.trim()) return ['all'];
  const parsed = raw.split(',').map(part => part.trim() as BoardScope).filter(part => validScopes.has(part));
  if (!parsed.length || parsed.includes('all')) return ['all'];
  return [...new Set(parsed)].sort();
}

export function mergeBoardScopes(existing: unknown, incoming: readonly BoardScope[] | undefined, pending: boolean): string {
  const next = (incoming ?? []).filter(scope => validScopes.has(scope));
  if (!next.length || next.includes('all')) return 'all';
  if (!pending) return [...new Set(next)].sort().join(',');
  if (typeof existing !== 'string' || !existing.trim()) return 'all';
  const prev = parseBoardScopes(existing);
  if (prev.includes('all')) return 'all';
  return [...new Set([...prev, ...next])].sort().join(',');
}

/**
 * Maps a GitHub webhook to the public-board domains it affects, or null for noise events
 * (such as ping, status, check_run, check_suite, workflow_job and deployment events) that
 * neither the single-repository board nor the multi-repository dashboard consumes.
 */
export function classifyBoardWebhook(event: string, payload: Record<string, any>): BoardScope[] | null {
  const action = typeof payload.action === 'string' ? payload.action : '';
  switch (event) {
    case 'issues':
      return ['issues'];
    case 'label':
      return ['issues', 'pulls'];
    case 'issue_comment':
      if (action && action !== 'created' && action !== 'deleted') return null;
      return payload.issue?.pull_request ? ['issues', 'pulls'] : ['issues'];
    case 'pull_request':
      return action === 'closed' && payload.pull_request?.merged ? ['pulls', 'contributors'] : ['pulls'];
    case 'pull_request_review':
      if (action && action !== 'submitted' && action !== 'dismissed') return null;
      return ['reviews'];
    case 'workflow_run':
      if (action ? action !== 'completed' : Boolean(payload.workflow_run?.status && payload.workflow_run.status !== 'completed')) return null;
      return ['ci'];
    case 'release':
      return ['releases'];
    case 'push':
      return ['repo', 'contributors'];
    case 'repository':
    case 'public':
    case 'star':
    case 'watch':
    case 'fork':
      return ['repo'];
    default:
      return null;
  }
}

export const validRepository = (full: string) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(full) && !full.split('/').some(p => p === '.' || p === '..');
export function boardLocation(origin: string, full: string) {
  const key = full.toLowerCase();
  return { key, url: `${origin.replace(/\/$/, '')}/boards/${key}/` };
}
export function publicOrigin(store: Store): string {
  return String(onboardingObject(store, 'public')?.origin || '');
}
/** All configured console origins for this store (verified wizard origin plus deployment BOT_PUBLIC_ORIGIN). */
export function consoleOriginCandidates(store: Store): string[] {
  const runtime = runtimeOptions.get(store);
  const out: string[] = [];
  const push = (value: string | undefined) => {
    if (value && !out.includes(value)) out.push(value);
  };
  push(publicOrigin(store) || undefined);
  push(runtime?.publicOrigin);
  return out;
}
/** Resolved independent public-board origin: saved global setting takes precedence over BOT_PUBLIC_BOARD_ORIGIN. */
export function boardOriginView(store: Store): BoardOriginView {
  const runtime = runtimeOptions.get(store);
  const consoleOrigins = consoleOriginCandidates(store);
  const consoleOrigin = consoleOrigins[0] || null;
  const collidesConsole = (candidate: string) => consoleOrigins.some(existing => sameOriginHostname(candidate, existing));
  const saved = savedBoardOriginRecord(store);
  const deployment = runtime?.publicBoardOrigin || null;
  let origin: string | null = null;
  let source: 'console' | 'deployment' | 'none' = 'none';
  if (saved && !collidesConsole(saved.origin)) {
    origin = saved.origin;
    source = 'console';
  } else if (deployment && !collidesConsole(deployment)) {
    origin = deployment;
    source = 'deployment';
  }
  return {
    origin,
    source,
    saved_origin: saved?.origin ?? null,
    checked_at: saved?.checked_at ?? null,
    deployment_origin: deployment,
    console_origin: consoleOrigin,
  };
}
/** Independent public-board origin when configured and distinct from the console hostname; otherwise undefined. */
export function independentBoardOrigin(store: Store): string | undefined {
  return boardOriginView(store).origin || undefined;
}
/** Preferred origin for public board URLs: requires an independent board origin (never falls back to the console origin). */
export function effectiveBoardOrigin(store: Store): string {
  return independentBoardOrigin(store) || '';
}
/** Saved publication choices persist; only repositories without an explicit visibility choice use visibility defaults. */
export async function publishedRepositories(store: Store, repositoryId?: string): Promise<Row[]> {
  // One read of PostgreSQL per call: the collector's tick, a public page and the console each ask once; a caller about one
  // repository (a webhook, a status) reads only its installation rows.
  const listed = (await oldSql(store.pg).all(`SELECT i.*,j.active_path,j.generation,j.collected_generation,j.redaction_fingerprint,
      s.config_json AS board_config_json, COALESCE(s.revision, 1) AS board_config_revision,
      CASE WHEN r.account_id=i.account_id THEN 0 ELSE 1 END AS registered_account_rank
    FROM installed_repositories i
    LEFT JOIN repositories r ON r.id=i.repository_id
    LEFT JOIN public_board_jobs j ON j.account_id=i.account_id AND j.repository_id=i.repository_id
    LEFT JOIN public_board_settings s ON s.repository_id=i.repository_id
    WHERE i.installed${repositoryId === undefined ? '' : ' AND i.repository_id=?'} AND (
      (s.repository_id IS NOT NULL AND s.enabled_explicit=1 AND s.enabled=1)
      OR ((s.repository_id IS NULL OR s.enabled_explicit=0) AND NOT i.private)
    )
    ORDER BY registered_account_rank,i.full_name,i.account_id`, ...repositoryId === undefined ? [] : [repositoryId]) as Row[]);
  // Every listing's installation in one more read.
  const denied = await executionDenials(store, listed.map(row => ({ account_id: String(row.account_id), repository_id: String(row.repository_id) })));
  const rows = listed.filter(row => validRepository(String(row.full_name)) && !denied.has(`${row.account_id}\n${row.repository_id}`));
  // Multiple App accounts can cover the same GitHub repository; publish one dataset per repository, preferring the
  // account the registered project is currently bound to.
  const picked = new Map<string, Row>();
  for (const row of rows) {
    const id = String(row.repository_id);
    if (!picked.has(id)) picked.set(id, row);
  }
  return [...picked.values()].sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)) || String(a.account_id).localeCompare(String(b.account_id)));
}
export interface BoardStatus { enabled: boolean; state: 'off' | 'origin_required' | 'published' | 'collecting'; url: string | null }
function statusOf(store: Store, row: Row | undefined): BoardStatus {
  const origin = independentBoardOrigin(store);
  return {
    enabled: !!row,
    state: !row ? 'off' : !origin ? 'origin_required' : row.active_path ? 'published' : 'collecting',
    url: row && origin ? boardLocation(origin, String(row.full_name)).url : null,
  };
}
/** Live publication state, independent of project activation and cached integration checks. */
export async function boardStatus(store: Store, repositoryId: string): Promise<BoardStatus> {
  return statusOf(store, (await publishedRepositories(store, repositoryId)).find(repo => String(repo.repository_id) === repositoryId));
}
/** boardStatus of each of `repositoryIds`, from one read. */
export async function boardStatuses(store: Store, repositoryIds: readonly string[]): Promise<Map<string, BoardStatus>> {
  const published = new Map<string, Row>();
  for (const row of await publishedRepositories(store)) published.set(String(row.repository_id), row);
  return new Map(repositoryIds.map(id => [id, statusOf(store, published.get(id))]));
}

export interface SaveProjectBoardSettingsResult {
  revision: number;
  config: ProjectBoardConfig;
  queued: boolean;
}

export async function saveProjectBoardSettings(
  store: Store,
  repositoryId: string,
  input: Json,
  actorId: string,
  options: { expectedRevision?: number } = {},
): Promise<SaveProjectBoardSettingsResult> {
  const saved = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT full_name FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    const fullName = String(repo.full_name);
    // The repository also serializes the first save, when the settings row does not exist yet.
    const [row] = oldRows(await sql`SELECT repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by
      FROM public_board_settings WHERE repository_id=${repositoryId} FOR UPDATE`) as Row[];
    const current = projectBoardSettings(repositoryId, fullName, row);
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      fail(409, 'board_config_revision_conflict');
    }
    const nextConfig = parseProjectBoardConfigInput(input, current.config, fullName);
    const nextRevision = current.revision + 1;
    const now = new Date();
    const internalExplicit = input.internal_contributors === null
      ? false
      : input.internal_contributors !== undefined
        ? true
        : current.internal_contributors_explicit;
    const persisted: Record<string, unknown> = { ...nextConfig };
    if (!internalExplicit) delete persisted.internal_contributors;
    await sql`INSERT INTO public_board_settings(repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by)
       VALUES(${repositoryId}, 0, 0, ${JSON.stringify(persisted)}, ${nextRevision}, ${now}, ${actorId})
       ON CONFLICT(repository_id) DO UPDATE SET
         config_json = excluded.config_json,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`;
    store.audit(actorId, 'repository.board.config_updated', repositoryId, repositoryId);
    return { revision: nextRevision, config: nextConfig };
  });
  // Whether it is published is read once the settings are saved.
  const published = (await publishedRepositories(store, repositoryId)).find(row => String(row.repository_id) === repositoryId);
  const hasBoardOrigin = Boolean(independentBoardOrigin(store));
  if (published && hasBoardOrigin) {
    await queueBoard(store, String(published.account_id), repositoryId, { immediate: true, scopes: ['all'] });
  }
  return { ...saved, queued: Boolean(published && hasBoardOrigin) };
}

/**
 * Atomically updates a repository's explicit public-board visibility choice (`enabled_explicit = 1`),
 * enforces installation scope and independent board-origin presence when enabling, queues immediate
 * collection on enable, and writes a `repository.board.updated` audit entry.
 */
export async function setRepositoryBoardVisibility(
  store: Store,
  repositoryId: string,
  enabled: boolean,
  actorId: string,
): Promise<BoardStatus> {
  if (enabled && !independentBoardOrigin(store)) return fail(409, 'board_origin_required');
  await store.pg.transaction(async sql => {
    // The installation is checked where the choice is saved; FOR SHARE holds off its concurrent removal.
    const installed = await sql`SELECT 1 FROM installed_repositories WHERE repository_id=${repositoryId} AND installed LIMIT 1 FOR SHARE`;
    if (!installed.length) return fail(404, 'repository_not_installed');
    await sql`INSERT INTO public_board_settings(repository_id,enabled,enabled_explicit,updated_at,updated_by)
       VALUES(${repositoryId},${Number(enabled)},1,${new Date()},${actorId})
       ON CONFLICT(repository_id) DO UPDATE SET
         enabled=excluded.enabled,
         enabled_explicit=1,
         updated_at=excluded.updated_at,
         updated_by=excluded.updated_by`;
    store.audit(actorId, 'repository.board.updated', repositoryId, repositoryId);
  });
  // Once the choice is saved, an enabled board is collected at once.
  if (enabled) {
    const source = (await publishedRepositories(store, repositoryId)).find(row => String(row.repository_id) === repositoryId);
    if (source) await queueBoard(store, String(source.account_id), repositoryId, { immediate: true, scopes: ['all'] });
  }
  return boardStatus(store, repositoryId);
}
/**
 * Asks for a collection: a new job, or the next generation of the job with `options.scopes` merged into the scopes not
 * collected yet. The job row is locked, so webhooks of one repository merge one after the other and a collection that
 * completes meanwhile keeps the scopes of the generations it did not collect.
 */
export async function queueBoard(store: Store, accountId: string, repositoryId: string, options: QueueBoardOptions = {}): Promise<void> {
  const cooldownMs = resolveBoardCooldownMs(store, options.cooldownMs);
  const now = resolveBoardNow(store, options.now);
  await store.pg.transaction(async sql => {
    const created = await sql`INSERT INTO public_board_jobs(account_id,repository_id,generation,next_attempt,dirty_scopes)
      VALUES(${accountId},${repositoryId},1,0,${mergeBoardScopes('', options.scopes, false)}) ON CONFLICT DO NOTHING RETURNING account_id`;
    if (created.length) return;
    const [existing] = await sql`SELECT generation,collected_generation,active_path,next_attempt,last_collected_at,last_error,dirty_scopes
      FROM public_board_jobs WHERE account_id=${accountId} AND repository_id=${repositoryId} FOR UPDATE`;
    if (!existing) return;
    const pending = Number(existing.generation) > Number(existing.collected_generation);
    const scopes = mergeBoardScopes(String(existing.dirty_scopes), options.scopes, pending);
    let nextAttempt = 0;
    if (!options.immediate && cooldownMs > 0) {
      const existingNext = Number(existing.next_attempt) || 0;
      if (!existing.active_path) {
        // First collection runs immediately unless it already failed and is waiting in backoff.
        nextAttempt = existing.last_error && existingNext > now ? existingNext : 0;
      } else {
        const lastCollected = Number(existing.last_collected_at) || 0;
        const cooldownUntil = lastCollected > 0 ? lastCollected + cooldownMs : 0;
        const candidate = Math.max(cooldownUntil, existingNext > now ? existingNext : 0);
        nextAttempt = candidate > now ? candidate : 0;
      }
    }
    await sql`UPDATE public_board_jobs SET generation=generation+1,next_attempt=${nextAttempt},dirty_scopes=${scopes}
      WHERE account_id=${accountId} AND repository_id=${repositoryId}`;
  });
}
/**
 * Called before the verified delivery's transaction: records the visibility the event reports for a repository the
 * account sees, so it takes effect before a response or a new public read can see the old snapshot. Returns whether the
 * repository was private until now (undefined when the event says nothing about it), for `boardWebhook`.
 */
export async function boardVisibility(store: Store, accountId: string, event: string, payload: Record<string, any>): Promise<boolean | undefined> {
  const repo = payload.repository;
  if (!repo || event === 'ping' || typeof repo.private !== 'boolean') return undefined;
  const [installed] = await store.pg.sql`SELECT private FROM installed_repositories
    WHERE account_id=${accountId} AND repository_id=${String(repo.id || '')} AND installed`;
  if (!installed) return undefined;
  const wasPrivate = Boolean(installed.private);
  if (wasPrivate !== repo.private) await setRepositoryPrivacy(store, String(repo.id), repo.private);
  return wasPrivate;
}
/** Called for a verified delivery, including for installed but inactive repositories; a retried delivery queues again harmlessly. */
export async function boardWebhook(store: Store, accountId: string, event: string, payload: Record<string, any>, options: QueueBoardOptions = {}, wasPrivate?: boolean): Promise<void> {
  const repo = payload.repository;
  if (!repo || event === 'ping') return;
  const becamePublic = typeof repo.private === 'boolean' && wasPrivate === true && !repo.private;
  const scopes = classifyBoardWebhook(event, payload) ?? (becamePublic ? ['all'] : null);
  if (!scopes || !independentBoardOrigin(store)) return;
  const [installed] = await store.pg.sql`SELECT repository_id FROM installed_repositories
    WHERE account_id=${accountId} AND repository_id=${String(repo.id || '')} AND installed`;
  if (!installed) return;
  if ((await publishedRepositories(store, String(installed.repository_id))).some(row => row.account_id === accountId && row.repository_id === installed.repository_id)) {
    await queueBoard(store, accountId, String(installed.repository_id), { ...options, scopes });
  }
}
