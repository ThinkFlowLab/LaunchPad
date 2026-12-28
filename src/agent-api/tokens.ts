import { personalJobsConsole } from './personal-jobs.js';
import { randomBytes } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { registeredNames } from '../projects/registry.js';
import type { Actor } from '../app/auth.js';
import { digest, fail, fields, randomId, text, type Json } from '../core/security.js';
import {
  assertCurrent,
  effectiveRepositories,
  narrowActor,
  resolvePrincipalActor,
  restrictActor,
  type ActorContext,
} from '../identity/authorization.js';

export const AGENT_API_SCOPES = ['read', 'tasks', 'knowledge', 'board', 'config'] as const;
export type AgentApiScope = (typeof AGENT_API_SCOPES)[number];

export interface AgentApiScopeInfo {
  id: AgentApiScope;
  capabilities: readonly string[];
  summary: string;
}

/**
 * Curated scope groups for Personal Agent API Tokens.
 * Platform-level capabilities (`platform.manage`, `grants.manage`) are deliberately never mapped here,
 * even when the token owner is a super administrator, keeping external agent blast radius bounded to
 * governed project operations.
 *
 * Self-service personal-events exception on `read`:
 * - Personal Agent event subscription CRUD (`events_subscription_save`, `events_subscription_delete`) and
 *   consumer cursor acknowledgement (`events_ack`) are intentionally grouped under `read` (marked
 *   `read_only: false` in `AGENT_TOOL_CATALOG`) because they only manage the caller's own personal delivery
 *   subscriptions and inbox cursor scoped to readable projects, and never mutate project configuration,
 *   tasks, knowledge, or GitHub state.
 */
export const AGENT_API_SCOPE_CATALOG: readonly AgentApiScopeInfo[] = [
  {
    id: 'read',
    capabilities: ['tasks.read', 'knowledge.read', 'audit.read'],
    summary: 'Read projects, effective configs, tasks/logs, knowledge, skills, overview goals/findings, project computer status, schedules, usage, and audit history; also includes self-service personal Agent event subscriptions, 48h inbox/ACK, and WebSocket/SSE push (personal-only, never writes project config or GitHub).',
  },
  {
    id: 'tasks',
    capabilities: ['tasks.write', 'tasks.manage_own'],
    summary: 'Create and control tasks (pause, cancel, retry, priority, instructions, contract), manage overview goals, findings, and caretaking evaluations, and upload personal hosted images (media_upload) as the project user.',
  },
  {
    id: 'knowledge',
    capabilities: ['knowledge.write'],
    summary: 'Create, update, delete, and restore versioned project knowledge files.',
  },
  {
    id: 'board',
    capabilities: ['config.write'],
    summary: 'Inspect and update public board settings, manage board scripts/data ($BOARD_SCRIPTS_DIR / $BOARD_DATA_DIR), configure GitHub Actions OIDC upload rules, and configure/dry-run/publish/delete custom static-site tabs.',
  },
  {
    id: 'config',
    capabilities: ['config.write', 'roles.edit', 'schedules.manage'],
    summary: 'Update project policy, Manager rules, roles/skills, project computer environments, schedules/subscriptions, and list/add-only project secrets (never reads or overwrites existing secrets).',
  },
] as const;

const SCOPE_MAP = new Map<AgentApiScope, AgentApiScopeInfo>(AGENT_API_SCOPE_CATALOG.map(entry => [entry.id, entry]));

export const AGENT_TOKEN_LIMITS = {
  max_active_per_user: 20,
  min_expires_days: 1,
  max_expires_days: 365,
  default_expires_days: 30,
  max_name_length: 80,
  max_project_ids: 100,
} as const;

const AGENT_TOKEN_RE = /^bpat_[a-f0-9]{12}\.[a-f0-9]{48}$/;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export interface AgentTokenRecord {
  id: string;
  principal_id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  scopes: AgentApiScope[];
  project_ids: string[] | null;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  status: 'active' | 'expired' | 'revoked';
  viewable: boolean;
}

export interface AuthenticatedAgentToken {
  actor: ActorContext;
  token: AgentTokenRecord;
  user: { id: string; username: string; role: 'super_admin' | 'project_admin' };
}

// Tokens live in PostgreSQL (db/migrations/control/0033_automation_eval_tokens.sql) and go with their user. Revoking one
// deletes its row, which announces the id on `agent_token_revoked`; updating scopes/project_ids/expires_at announces the
// id on `agent_token_updated`. Every process that heard it stops or refreshes active authorizations immediately
// (authenticateAgentToken listens before it reads a token).
const revokedChannel = 'agent_token_revoked';
export const AGENT_TOKEN_UPDATED_CHANNEL = 'agent_token_updated';
const DEFAULT_MAX_TRACKED_TOKENS = 4096;
const DEFAULT_MAX_REVOKED_TOKENS = 4096;
const DEFAULT_UNKNOWN_REVOKED_RETENTION_MS = 10 * 60_000;

let maxTrackedTokens = DEFAULT_MAX_TRACKED_TOKENS;
let maxRevokedTokens = DEFAULT_MAX_REVOKED_TOKENS;
let unknownRevokedRetentionMs = DEFAULT_UNKNOWN_REVOKED_RETENTION_MS;

const revokedTokens = new WeakMap<Store, Map<string, number>>();
const authenticatedTokens = new WeakMap<Store, Set<string>>();
const tokenVersions = new WeakMap<Store, Map<string, number>>();
const tokenFingerprints = new WeakMap<Store, Map<string, string>>();
const tokenExpiries = new WeakMap<Store, Map<string, number>>();
const listening = new WeakMap<Store, Promise<void>>();

function idsOf(sets: WeakMap<Store, Set<string>>, store: Store): Set<string> {
  let ids = sets.get(store);
  if (!ids) sets.set(store, ids = new Set());
  return ids;
}
function revokedMapOf(store: Store): Map<string, number> {
  let map = revokedTokens.get(store);
  if (!map) revokedTokens.set(store, map = new Map());
  return map;
}
function versionsOf(store: Store): Map<string, number> {
  let versions = tokenVersions.get(store);
  if (!versions) tokenVersions.set(store, versions = new Map());
  return versions;
}
function fingerprintsOf(store: Store): Map<string, string> {
  let map = tokenFingerprints.get(store);
  if (!map) tokenFingerprints.set(store, map = new Map());
  return map;
}
function expiriesOf(store: Store): Map<string, number> {
  let map = tokenExpiries.get(store);
  if (!map) tokenExpiries.set(store, map = new Map());
  return map;
}
function tokenFingerprint(scopes: readonly AgentApiScope[], projectIds: readonly string[] | null, expiresAtMs: number): string {
  return `${scopes.join(',')}|${projectIds ? projectIds.join(',') : '*'}|${expiresAtMs}`;
}
function pruneAgentTokenCaches(store: Store, now = Date.now()): void {
  const revoked = revokedMapOf(store);
  for (const [id, retainUntil] of revoked) {
    if (now >= retainUntil) revoked.delete(id);
  }
  const expiries = expiriesOf(store);
  const authenticated = idsOf(authenticatedTokens, store);
  const fingerprints = fingerprintsOf(store);
  const versions = versionsOf(store);
  for (const [id, expiresAt] of expiries) {
    if (now >= expiresAt) {
      expiries.delete(id);
      authenticated.delete(id);
      fingerprints.delete(id);
      versions.delete(id);
    }
  }
  while (revoked.size > maxRevokedTokens) {
    const oldest = revoked.keys().next().value;
    if (oldest === undefined) break;
    revoked.delete(oldest);
    // Fail-closed: if any in-flight actor somehow survived past revocation eviction, clearing its fingerprint forces 409.
    fingerprints.delete(oldest);
    authenticated.delete(oldest);
    versions.delete(oldest);
    expiries.delete(oldest);
  }
  while (fingerprints.size > maxTrackedTokens) {
    const oldest = fingerprints.keys().next().value;
    if (oldest === undefined) break;
    fingerprints.delete(oldest);
    authenticated.delete(oldest);
    versions.delete(oldest);
    expiries.delete(oldest);
  }
  while (versions.size > maxTrackedTokens) {
    const oldest = versions.keys().next().value;
    if (oldest === undefined) break;
    versions.delete(oldest);
    fingerprints.delete(oldest);
    authenticated.delete(oldest);
    expiries.delete(oldest);
  }
  while (authenticated.size > maxTrackedTokens) {
    const oldest = authenticated.values().next().value;
    if (oldest === undefined) break;
    authenticated.delete(oldest);
    fingerprints.delete(oldest);
    versions.delete(oldest);
    expiries.delete(oldest);
  }
}
function recordRevokedToken(store: Store, id: string, explicitExpiresAtMs?: number, now = Date.now()): void {
  const expiries = expiriesOf(store);
  const knownExpiry = explicitExpiresAtMs ?? expiries.get(id);
  const retainUntil = knownExpiry !== undefined ? Math.max(now + 1000, knownExpiry) : now + unknownRevokedRetentionMs;
  const revoked = revokedMapOf(store);
  revoked.delete(id);
  revoked.set(id, retainUntil);
  idsOf(authenticatedTokens, store).delete(id);
  fingerprintsOf(store).delete(id);
  versionsOf(store).delete(id);
  expiries.delete(id);
  pruneAgentTokenCaches(store, now);
}
function isTokenRevoked(store: Store, id: string, now = Date.now()): boolean {
  const revoked = revokedMapOf(store);
  const retainUntil = revoked.get(id);
  if (retainUntil === undefined) return false;
  if (now >= retainUntil) {
    revoked.delete(id);
    return false;
  }
  return true;
}
function bumpTokenVersion(store: Store, id: string, now = Date.now()): void {
  const versions = versionsOf(store);
  const next = (versions.get(id) ?? 0) + 1;
  versions.delete(id);
  versions.set(id, next);
  pruneAgentTokenCaches(store, now);
}

/** Allows tests to configure bounded in-memory agent token cache limits and revocation retention windows. */
export function setAgentTokenCacheLimitsForTest(
  overrides: { maxTrackedTokens?: number; maxRevokedTokens?: number; unknownRevokedRetentionMs?: number } | null,
): void {
  maxTrackedTokens = overrides?.maxTrackedTokens !== undefined ? Math.max(1, Math.floor(overrides.maxTrackedTokens)) : DEFAULT_MAX_TRACKED_TOKENS;
  maxRevokedTokens = overrides?.maxRevokedTokens !== undefined ? Math.max(1, Math.floor(overrides.maxRevokedTokens)) : DEFAULT_MAX_REVOKED_TOKENS;
  unknownRevokedRetentionMs = overrides?.unknownRevokedRetentionMs !== undefined ? Math.max(10, Math.floor(overrides.unknownRevokedRetentionMs)) : DEFAULT_UNKNOWN_REVOKED_RETENTION_MS;
}

/** Diagnostic snapshot of per-store in-memory agent token tracking maps, for tests. */
export function getAgentTokenCacheStatsForTest(store: Store, now = Date.now()) {
  pruneAgentTokenCaches(store, now);
  return {
    revoked: revokedMapOf(store).size,
    authenticated: idsOf(authenticatedTokens, store).size,
    versions: versionsOf(store).size,
    fingerprints: fingerprintsOf(store).size,
    expiries: expiriesOf(store).size,
  };
}

/**
 * Listens for revocations and live scope/project/expiry updates once per store; a failed attempt is retried by the
 * next request. A revocation or update committed while the listening connection was down is not heard: each time it
 * listens again, `recheckAuthenticated` inspects PostgreSQL for both deleted rows and changed scopes/projects/expiry.
 */
async function followRevocations(store: Store): Promise<void> {
  let ready = listening.get(store);
  if (!ready) {
    ready = Promise.all([
      store.notifications.listen(revokedChannel, id => { recordRevokedToken(store, id); }, () => {
        recheckAuthenticated(store).catch(error => console.error('[agent-api] rechecking authenticated tokens failed:', error));
      }),
      store.notifications.listen(AGENT_TOKEN_UPDATED_CHANNEL, id => { bumpTokenVersion(store, id); }),
    ]).then(() => {}, error => { listening.delete(store); throw error; });
    listening.set(store, ready);
  }
  await ready;
}

async function recheckAuthenticated(store: Store): Promise<void> {
  const now = Date.now();
  pruneAgentTokenCaches(store, now);
  const authenticated = idsOf(authenticatedTokens, store);
  const fingerprints = fingerprintsOf(store);
  const expiries = expiriesOf(store);
  const ids = [...authenticated].filter(id => !isTokenRevoked(store, id, now));
  if (!ids.length) return;
  const rows = await store.pg.sql`
    SELECT id, principal_id, user_id, name, token_prefix, scopes, project_ids, expires_at, last_used_at, revoked_at, created_at
    FROM agent_api_tokens
    WHERE id = ANY(${ids}::text[]) AND revoked_at IS NULL`;
  const present = new Map(rows.map(row => [String(row.id), toAgentTokenRecord(row)]));
  for (const id of ids) {
    const rec = present.get(id);
    if (!rec) {
      recordRevokedToken(store, id, undefined, now);
      continue;
    }
    const expiresAtMs = Date.parse(rec.expires_at);
    const nextFp = tokenFingerprint(rec.scopes, rec.project_ids, expiresAtMs);
    const prevFp = fingerprints.get(id);
    if (prevFp !== undefined && prevFp !== nextFp) {
      bumpTokenVersion(store, id, now);
    }
    fingerprints.delete(id);
    fingerprints.set(id, nextFp);
    expiries.set(id, expiresAtMs);
  }
  pruneAgentTokenCaches(store, now);
}

function parseScopes(raw: unknown): AgentApiScope[] {
  if (raw === undefined || raw === null) return [...AGENT_API_SCOPES];
  if (!Array.isArray(raw) || !raw.length) return fail(400, 'invalid_token_scopes', 'scopes');
  const seen = new Set<AgentApiScope>();
  for (const item of raw) {
    if (typeof item !== 'string' || !SCOPE_MAP.has(item as AgentApiScope)) {
      return fail(400, 'invalid_token_scopes', 'scopes');
    }
    seen.add(item as AgentApiScope);
  }
  return AGENT_API_SCOPES.filter(scope => seen.has(scope));
}

function parseProjectIds(store: Store, user: Actor, raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return fail(400, 'invalid_project_ids', 'project_ids');
  if (!raw.length) return null;
  if (raw.length > AGENT_TOKEN_LIMITS.max_project_ids) return fail(400, 'invalid_project_ids', 'project_ids');
  const accessible = new Set(effectiveRepositories(store, user.context!));
  const unique = new Set<string>();
  for (const item of raw) {
    const id = text(item, 64);
    if (!/^[1-9]\d{0,19}$/.test(id)) return fail(400, 'invalid_project_ids', 'project_ids');
    if (!accessible.has(id)) return fail(403, 'repository_forbidden', 'project_ids');
    unique.add(id);
  }
  return [...unique].sort();
}

function parseStrictDays(raw: unknown, field: 'expires_in_days' | 'extend_days'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)
    || raw < AGENT_TOKEN_LIMITS.min_expires_days || raw > AGENT_TOKEN_LIMITS.max_expires_days) {
    return fail(400, 'invalid_expires_in_days', field);
  }
  return raw;
}

function parseExpiresDays(raw: unknown): number {
  if (raw === undefined || raw === null) return AGENT_TOKEN_LIMITS.default_expires_days;
  return parseStrictDays(raw, 'expires_in_days');
}

export function toAgentTokenRecord(row: Row, now = Date.now()): AgentTokenRecord {
  const scopes = (JSON.parse(String(row.scopes || '[]')) as string[]).filter((s): s is AgentApiScope => SCOPE_MAP.has(s as AgentApiScope));
  const projectIds = row.project_ids ? (JSON.parse(String(row.project_ids)) as string[]) : null;
  const expiresAt = Number(row.expires_at);
  const revokedAt = row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at);
  const lastUsedAt = row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at);
  const status: AgentTokenRecord['status'] = revokedAt ? 'revoked' : expiresAt <= now ? 'expired' : 'active';
  return {
    id: String(row.id),
    principal_id: String(row.principal_id),
    user_id: String(row.user_id),
    name: String(row.name),
    token_prefix: String(row.token_prefix),
    scopes,
    project_ids: projectIds,
    expires_at: new Date(expiresAt).toISOString(),
    last_used_at: lastUsedAt ? new Date(lastUsedAt).toISOString() : null,
    revoked_at: revokedAt ? new Date(revokedAt).toISOString() : null,
    created_at: new Date(Number(row.created_at)).toISOString(),
    status,
    viewable: Boolean(row.token_encrypted) && !revokedAt,
  };
}

export function extractBearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1]! : null;
}

export async function createAgentToken(
  store: Store,
  user: Actor,
  input: Json,
): Promise<{ token: string; record: AgentTokenRecord }> {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');

  fields(input, ['name', 'scopes', 'project_ids', 'expires_in_days']);
  const name = text(input.name, AGENT_TOKEN_LIMITS.max_name_length);
  const scopes = parseScopes(input.scopes);
  const projectIds = parseProjectIds(store, user, input.project_ids);
  const expiresDays = parseExpiresDays(input.expires_in_days);

  const now = Date.now();
  const prefixHex = randomBytes(6).toString('hex');
  const secretHex = randomBytes(24).toString('hex');
  const tokenPrefix = `bpat_${prefixHex}`;
  const rawToken = `${tokenPrefix}.${secretHex}`;
  const tokenHash = digest(rawToken);
  const id = randomId();
  const tokenEncrypted = store.secrets.seal({ token: rawToken }, 'agent-token:' + id);
  const expiresAt = now + expiresDays * 24 * 3600_000;

  const row = await store.pg.transaction(async () => {
    const statements = oldSql(store.pg);
    // The user's row stays locked while its active tokens are counted and the new one is added, so two creations at once
    // cannot both pass the limit.
    if (!await statements.get('SELECT 1 FROM users WHERE id=? FOR NO KEY UPDATE', user.id)) return fail(401, 'login_required');
    const activeCount = Number((await statements.get(
      'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=? AND revoked_at IS NULL AND expires_at>?',
      user.id,
      now,
    ))?.n ?? 0);
    if (activeCount >= AGENT_TOKEN_LIMITS.max_active_per_user) {
      fail(409, 'agent_token_limit_reached');
    }
    const inserted = await statements.get(
      `INSERT INTO agent_api_tokens(id,principal_id,user_id,name,token_prefix,token_hash,token_encrypted,scopes,project_ids,expires_at,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      id,
      context.principal_id,
      user.id,
      name,
      tokenPrefix,
      tokenHash,
      tokenEncrypted,
      JSON.stringify(scopes),
      projectIds ? JSON.stringify(projectIds) : null,
      expiresAt,
      now,
    );
    store.audit(user.id, 'agent_token.created', id, projectIds?.length === 1 ? projectIds[0]! : null);
    return inserted!;
  });
  return { token: rawToken, record: toAgentTokenRecord(row, now) };
}

export async function updateAgentToken(
  store: Store,
  user: Actor,
  tokenId: string,
  input: Json,
): Promise<{ ok: true; record: AgentTokenRecord }> {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');

  fields(input, ['name', 'scopes', 'project_ids', 'expires_in_days', 'extend_days']);
  const hasName = input.name !== undefined;
  const hasScopes = input.scopes !== undefined;
  const hasProjectIds = input.project_ids !== undefined;
  const hasExpiresInDays = input.expires_in_days !== undefined;
  const hasExtendDays = input.extend_days !== undefined;
  if (!hasName && !hasScopes && !hasProjectIds && !hasExpiresInDays && !hasExtendDays) {
    return fail(400, 'invalid_field');
  }
  if (hasExpiresInDays && hasExtendDays) {
    return fail(400, 'invalid_expires_in_days', 'expires_in_days');
  }

  const nextName = hasName ? text(input.name, AGENT_TOKEN_LIMITS.max_name_length) : undefined;
  const nextScopes = hasScopes
    ? (input.scopes === null ? fail(400, 'invalid_token_scopes', 'scopes') : parseScopes(input.scopes))
    : undefined;
  const nextProjectIds = hasProjectIds ? parseProjectIds(store, user, input.project_ids) : undefined;
  const expiresInDays = hasExpiresInDays ? parseStrictDays(input.expires_in_days, 'expires_in_days') : undefined;
  const extendDays = hasExtendDays ? parseStrictDays(input.extend_days, 'extend_days') : undefined;

  let now = Date.now();
  const row = await store.pg.transaction(async () => {
    const statements = oldSql(store.pg);
    // Serialize with concurrent creates/extensions on the same user row so reactivating an expired token
    // can never bypass the per-user active token limit.
    if (!await statements.get('SELECT 1 FROM users WHERE id=? FOR NO KEY UPDATE', user.id)) return fail(401, 'login_required');
    const existing = await statements.get(
      'SELECT * FROM agent_api_tokens WHERE id=? AND user_id=? AND revoked_at IS NULL FOR UPDATE',
      tokenId,
      user.id,
    );
    if (!existing) return fail(404, 'agent_token_not_found');

    assertCurrent(context);
    if (nextProjectIds && nextProjectIds.length) {
      const accessible = new Set(effectiveRepositories(store, context));
      for (const pid of nextProjectIds) {
        if (!accessible.has(pid)) return fail(403, 'repository_forbidden', 'project_ids');
      }
    }

    now = Date.now();
    const currentExpiresAt = Number(existing.expires_at);
    const wasExpired = currentExpiresAt <= now;
    const maxExpiresAt = now + AGENT_TOKEN_LIMITS.max_expires_days * 24 * 3600_000;
    let nextExpiresAt = currentExpiresAt;
    if (expiresInDays !== undefined) {
      nextExpiresAt = now + expiresInDays * 24 * 3600_000;
    } else if (extendDays !== undefined) {
      const base = Math.max(currentExpiresAt, now);
      const candidate = base + extendDays * 24 * 3600_000;
      if (candidate > maxExpiresAt) {
        fail(400, 'agent_token_expiry_exceeds_limit', 'extend_days', {
          max_expires_days: AGENT_TOKEN_LIMITS.max_expires_days,
        });
      }
      nextExpiresAt = candidate;
    }

    if (wasExpired && nextExpiresAt > now) {
      const activeCount = Number((await statements.get(
        'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=? AND revoked_at IS NULL AND expires_at>?',
        user.id,
        now,
      ))?.n ?? 0);
      if (activeCount >= AGENT_TOKEN_LIMITS.max_active_per_user) {
        fail(409, 'agent_token_limit_reached');
      }
    }

    const finalName = nextName ?? String(existing.name);
    const prevScopesJson = String(existing.scopes);
    const finalScopesJson = nextScopes ? JSON.stringify(nextScopes) : prevScopesJson;
    const prevProjectIdsJson = existing.project_ids === null || existing.project_ids === undefined ? null : String(existing.project_ids);
    const finalProjectIdsJson = hasProjectIds
      ? (nextProjectIds ? JSON.stringify(nextProjectIds) : null)
      : prevProjectIdsJson;
    const finalProjectIdsList = finalProjectIdsJson ? (JSON.parse(finalProjectIdsJson) as string[]) : null;

    const updated = await statements.get(
      `UPDATE agent_api_tokens
       SET name=?, scopes=?, project_ids=?, expires_at=?
       WHERE id=? AND user_id=? AND revoked_at IS NULL
       RETURNING *`,
      finalName,
      finalScopesJson,
      finalProjectIdsJson,
      nextExpiresAt,
      tokenId,
      user.id,
    );
    store.audit(user.id, 'agent_token.updated', tokenId, finalProjectIdsList?.length === 1 ? finalProjectIdsList[0]! : null);
    if (finalScopesJson !== prevScopesJson || finalProjectIdsJson !== prevProjectIdsJson || nextExpiresAt !== currentExpiresAt) {
      await store.pg.afterCommit(() => bumpTokenVersion(store, tokenId));
    }
    return updated!;
  });
  return { ok: true, record: toAgentTokenRecord(row, now) };
}

export async function listAgentTokens(store: Store, user: Actor): Promise<AgentTokenRecord[]> {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  const now = Date.now();
  return (await oldSql(store.pg).all('SELECT * FROM agent_api_tokens WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC', user.id))
    .map(row => toAgentTokenRecord(row, now));
}

export async function readAgentTokenSecret(
  store: Store,
  user: Actor,
  tokenId: string,
): Promise<{ ok: true; token: string; record: AgentTokenRecord }> {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');
  const row = await oldSql(store.pg).get('SELECT * FROM agent_api_tokens WHERE id=? AND user_id=?', tokenId, user.id);
  if (!row) return fail(404, 'agent_token_not_found');
  if (row.revoked_at) return fail(410, 'agent_token_revoked');
  if (!row.token_encrypted) return fail(404, 'agent_token_secret_unavailable');
  let unsealed: Json;
  try {
    unsealed = store.secrets.open(String(row.token_encrypted), 'agent-token:' + tokenId);
  } catch {
    return fail(404, 'agent_token_secret_unavailable');
  }
  const rawToken = typeof unsealed.token === 'string' ? unsealed.token : '';
  if (!AGENT_TOKEN_RE.test(rawToken)) return fail(404, 'agent_token_secret_unavailable');
  return { ok: true, token: rawToken, record: toAgentTokenRecord(row) };
}

export async function revokeAgentToken(
  store: Store,
  user: Actor,
  tokenId: string,
): Promise<{ ok: true; deleted: true; id: string; record: AgentTokenRecord }> {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');
  const now = Date.now();
  const row = await store.pg.transaction(async () => {
    const deleted = await oldSql(store.pg).get('DELETE FROM agent_api_tokens WHERE id=? AND user_id=? RETURNING *', tokenId, user.id);
    if (!deleted) return fail(404, 'agent_token_not_found');
    store.audit(user.id, 'agent_token.revoked', tokenId);
    // This process stops the token's requests as soon as the deletion commits; others hear it on revokedChannel.
    const deletedExpiresAt = Number(deleted.expires_at);
    await store.pg.afterCommit(() => recordRevokedToken(store, tokenId, Number.isFinite(deletedExpiresAt) ? deletedExpiresAt : undefined));
    return deleted;
  });
  const record: AgentTokenRecord = {
    ...toAgentTokenRecord(row, now),
    status: 'revoked',
    revoked_at: new Date(now).toISOString(),
    viewable: false,
  };
  return { ok: true, deleted: true, id: tokenId, record };
}

/**
 * Authenticates a `Bearer bpat_<12hex>.<48hex>` Agent API Token and resolves a live,
 * capability-attenuated `ActorContext` bound to the token owner's current grants.
 *
 * Security invariants:
 * - Never trusts cached permissions: re-projects identity & installation grants live on every request.
 * - Attenuates `ActorContext` strictly to the token's granted scope capabilities (`platform.manage`
 *   and `grants.manage` are never included, even for `super_admin` owners).
 * - Attaches a live revocation/expiry guard so mid-flight revocations abort immediately.
 */
/**
 * Rebuilds a live, capability-attenuated `ActorContext` for an already-authenticated Agent API token
 * after the principal's `authorization_revision` advances (e.g. a grant change on one project while the
 * principal remains active), preserving the exact same scope attenuation and live revocation/expiry guard.
 */
export function buildLiveAgentTokenActor(
  store: Store,
  record: AgentTokenRecord,
  clock: () => number = Date.now,
): ActorContext {
  const allowedCapabilities = new Set<string>();
  for (const scope of record.scopes) {
    for (const cap of SCOPE_MAP.get(scope)?.capabilities ?? []) {
      allowedCapabilities.add(cap);
    }
  }
  if (record.scopes.length > 0) {
    allowedCapabilities.add('tasks.read');
  }
  const baseActor = resolvePrincipalActor(store, record.principal_id, null, undefined, 'api');
  const narrowed = narrowActor(baseActor, [...allowedCapabilities]);
  const expiresAt = Date.parse(record.expires_at);
  const now = clock();
  pruneAgentTokenCaches(store, now);
  const versions = versionsOf(store);
  const fingerprints = fingerprintsOf(store);
  const expiries = expiriesOf(store);
  const actorFp = tokenFingerprint(record.scopes, record.project_ids, expiresAt);
  const prevFp = fingerprints.get(record.id);
  if (prevFp !== undefined && prevFp !== actorFp) {
    bumpTokenVersion(store, record.id, now);
  }
  fingerprints.delete(record.id);
  fingerprints.set(record.id, actorFp);
  expiries.set(record.id, expiresAt);
  const version = versions.get(record.id) ?? 0;
  const authenticated = idsOf(authenticatedTokens, store);
  authenticated.delete(record.id);
  authenticated.add(record.id);
  pruneAgentTokenCaches(store, now);
  return restrictActor(narrowed, () => {
    const currentNow = clock();
    if (isTokenRevoked(store, record.id, currentNow) || currentNow >= expiresAt) fail(401, 'invalid_agent_token');
    if ((versions.get(record.id) ?? 0) !== version || fingerprints.get(record.id) !== actorFp) {
      fail(409, 'authorization_changed');
    }
  });
}

export async function authenticateAgentToken(store: Store, authorization: string | undefined): Promise<AuthenticatedAgentToken> {
  const rawToken = extractBearerToken(authorization);
  if (!rawToken) return fail(401, 'agent_token_required');
  if (!AGENT_TOKEN_RE.test(rawToken)) return fail(401, 'invalid_agent_token');

  // Listening first: a revocation that commits after the read below is always heard.
  await followRevocations(store);
  const now = Date.now();
  const hash = digest(rawToken);
  const row = await oldSql(store.pg).get(
    'SELECT * FROM agent_api_tokens WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?',
    hash,
    now,
  );
  if (!row) return fail(401, 'invalid_agent_token');
  // The owner and its principal from the identity directory (PostgreSQL's, in memory): a deleted or disabled user's
  // token authenticates no more.
  const owner = store.directory.user(String(row.user_id));
  const principal = store.directory.principal(String(row.principal_id));
  if (!owner?.active || !principal?.active || principal.kind !== 'human') return fail(401, 'invalid_agent_token');

  const record = toAgentTokenRecord(row, now);
  let guarded: ActorContext;
  try {
    guarded = buildLiveAgentTokenActor(store, record);
  } catch {
    return fail(401, 'invalid_agent_token');
  }

  const lastUsed = row.last_used_at === null || row.last_used_at === undefined ? 0 : Number(row.last_used_at);
  if (now - lastUsed >= LAST_USED_TOUCH_INTERVAL_MS) {
    try {
      await oldSql(store.pg).run('UPDATE agent_api_tokens SET last_used_at=? WHERE id=?', now, record.id);
      record.last_used_at = new Date(now).toISOString();
    } catch {
      // Best-effort touch; never fail an authorized request on contention.
    }
  }

  return {
    actor: guarded,
    token: record,
    user: {
      id: String(row.user_id),
      username: String(owner.username),
      role: owner.role === 'super_admin' ? 'super_admin' : 'project_admin',
    },
  };
}

/**
 * Console session-only REST API for users to self-manage their own Personal Agent API Tokens:
 * - `GET /api/identity/tokens`
 * - `POST /api/identity/tokens`
 * - `GET /api/identity/tokens/:id/secret`
 * - `PATCH /api/identity/tokens/:id`
 * - `DELETE /api/identity/tokens/:id`
 */
export async function agentTokensConsoleApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  body: Json,
  publicOrigin?: string,
): Promise<{ status: number; body: Json; headers?: Record<string, string> } | undefined> {
  const path = url.pathname;
  if (path === '/api/identity/personal-jobs') return personalJobsConsole(store, user, method, url, body);
  if (path === '/api/identity/tokens') {
    if (method === 'GET') {
      const origin = (publicOrigin || '').replace(/\/+$/, '');
      const visibleProjects = effectiveRepositories(store, user.context!);
      const projects = registeredNames(store, visibleProjects);
      return {
        status: 200,
        body: {
          tokens: await listAgentTokens(store, user) as unknown as Json,
          scopes: AGENT_API_SCOPE_CATALOG as unknown as Json,
          limits: AGENT_TOKEN_LIMITS as unknown as Json,
          projects: projects as unknown as Json,
          endpoints: {
            base_url: origin ? `${origin}/api/agent/v1` : '/api/agent/v1',
            mcp_url: origin ? `${origin}/api/agent/v1/mcp` : '/api/agent/v1/mcp',
            tools_url: origin ? `${origin}/api/agent/v1/tools` : '/api/agent/v1/tools',
            bootstrap_url: origin ? `${origin}/docs/agent-bootstrap.md` : '/docs/agent-bootstrap.md',
            docs_url: origin ? `${origin}/docs/agent-api.md` : '/docs/agent-api.md',
            skill_url: origin ? `${origin}/docs/agent-skill/SKILL.md` : '/docs/agent-skill/SKILL.md',
            skill_manifest_url: origin ? `${origin}/docs/agent-skill/manifest.json` : '/docs/agent-skill/manifest.json',
            tools_reference_url: origin ? `${origin}/docs/agent-skill/references/tools.md` : '/docs/agent-skill/references/tools.md',
            workflows_reference_url: origin ? `${origin}/docs/agent-skill/references/workflows.md` : '/docs/agent-skill/references/workflows.md',
            board_ingest_url: origin ? `${origin}/api/board-ingest/v1` : '/api/board-ingest/v1',
          },
        },
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    if (method === 'POST') {
      const created = await createAgentToken(store, user, body);
      return {
        status: 201,
        body: {
          token: created.token,
          record: created.record as unknown as Json,
        },
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  const secretMatch = /^\/api\/identity\/tokens\/([a-f0-9]+)\/secret$/.exec(path);
  if (secretMatch) {
    if (method === 'GET') {
      return {
        status: 200,
        body: await readAgentTokenSecret(store, user, secretMatch[1]!) as unknown as Json,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  const match = /^\/api\/identity\/tokens\/([a-f0-9]+)$/.exec(path);
  if (match) {
    if (method === 'PATCH') {
      const updated = await updateAgentToken(store, user, match[1]!, body);
      return {
        status: 200,
        body: updated as unknown as Json,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    if (method === 'DELETE') {
      fields(body, []);
      const revoked = await revokeAgentToken(store, user, match[1]!);
      return {
        status: 200,
        body: revoked as unknown as Json,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  return undefined;
}
