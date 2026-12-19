import { createHash } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Row, Store } from '../storage/database.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { BOARD_EXTENSION_SLUG_RE, listBoardExtensions } from './extensions.js';
import { matchesBranchPattern } from './extension-triggers.js';
import {
  BOARD_DATA_LIMITS,
  BOARD_OIDC_ALLOWED_EVENTS,
  BOARD_OIDC_DEFAULT_EVENTS,
  BOARD_OIDC_LIMITS,
  saveBoardDataBatch,
  validateBoardDataPath,
  validateBoardDataPrefix,
  type BoardDataEntry,
  type BoardDataWriteItem,
  type BoardOidcAllowedEvent,
} from './data.js';
import { consoleOriginCandidates, independentBoardOrigin, publicOrigin, publishedRepositories, resolveBoardNow } from './state.js';
import { evaluateBoardDataUploadedTriggers } from '../triggers/engine.js';
import { emitBoardDataUploadedChannelEvent } from '../channels/event-ingest.js';
import { onboardingObject } from '../onboarding/settings.js';
import { oldSql } from '../db/old-sql.js';
import { lockProjectConfiguration } from '../projects/repo/configuration.js';

export { BOARD_OIDC_ALLOWED_EVENTS, BOARD_OIDC_DEFAULT_EVENTS, BOARD_OIDC_LIMITS, type BoardOidcAllowedEvent };

export const GITHUB_ACTIONS_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

const defaultActionsJwks = createRemoteJWKSet(new URL(`${GITHUB_ACTIONS_OIDC_ISSUER}/.well-known/jwks`), {
  timeoutDuration: 5000,
  [customFetch]: (url, options) => fetch(url, { ...options, redirect: 'error' }),
});

const ALLOWED_EVENT_SET = new Set<string>(BOARD_OIDC_ALLOWED_EVENTS);

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;

export interface BoardOidcRuleView {
  id: string;
  repository_id: string;
  name: string;
  enabled: boolean;
  workflow: string;
  refs: string[];
  events: BoardOidcAllowedEvent[];
  environment: string | null;
  path_prefix: string;
  allow_overwrite: boolean;
  trigger_extensions: string[];
  max_file_bytes: number;
  last_used_at: number | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface BoardOidcUploadRecord {
  id: string;
  repository_id: string;
  rule_id: string;
  rule_name: string;
  paths: string[];
  file_count: number;
  total_bytes: number;
  sha256: string;
  workflow_ref: string;
  git_ref: string;
  commit_sha: string | null;
  event_name: string;
  run_id: string | null;
  run_attempt: string | null;
  actor: string | null;
  triggered_extensions: string[];
  created_at_ms: number;
  created_at: string;
}

export interface VerifiedGithubOidcClaims {
  sub: string;
  jti: string;
  repository: string;
  repository_id: string;
  repository_owner_id: string | null;
  workflow_ref: string;
  ref: string;
  ref_type: 'branch' | 'tag';
  event_name: BoardOidcAllowedEvent;
  environment: string | null;
  sha: string | null;
  run_id: string;
  run_attempt: string;
  actor: string | null;
}

export interface BoardOidcIngestResult {
  upload_id: string;
  repository: string;
  repository_id: string;
  rule: { id: string; name: string };
  files: BoardDataEntry[];
  total_files: number;
  total_bytes: number;
  revision: number;
  triggered_extensions: string[];
}

function normalizeOriginBase(raw: unknown, allowHttp: boolean): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    const okProto = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
    if (!okProto || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    if (parsed.pathname && parsed.pathname !== '/') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the canonical GitHub Actions OIDC audience for board data ingest.
 * Always bound to a server-side trusted origin (never derived from an untrusted request `Host` header),
 * and strictly distinct from `/external/token` to prevent cross-endpoint JWT confusion.
 */
export function boardIngestAudience(store: Store, fallbackOrigin?: string): string | undefined {
  const explicit = store.settings.get('board_ingest_audience');
  if (typeof explicit === 'string' && explicit.trim()) {
    try {
      const url = new URL(explicit.trim());
      if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
        return url.href.replace(/\/$/, '');
      }
    } catch { /* fall through */ }
  }
  const origin = normalizeOriginBase(onboardingObject(store, 'public')?.origin, false);
  if (origin) return `${origin}/api/board-ingest/v1`;
  const fallback = normalizeOriginBase(fallbackOrigin, true)
    || consoleOriginCandidates(store).map(c => normalizeOriginBase(c, true)).find(Boolean);
  if (fallback) return `${fallback}/api/board-ingest/v1`;
  return undefined;
}

export function normalizeWorkflowPath(raw: unknown, field = 'workflow'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_oidc_workflow', field);
  let value = raw.trim();
  while (value.startsWith('./')) value = value.slice(2);
  while (value.startsWith('/')) value = value.slice(1);
  if (!value || value.length > BOARD_OIDC_LIMITS.max_workflow_length || /[\x00-\x1f\x7f\\*]/.test(value)) {
    return fail(400, 'invalid_board_oidc_workflow', field);
  }
  if (!value.startsWith('.github/workflows/')) {
    if (value.includes('/')) {
      return fail(400, 'invalid_board_oidc_workflow', field);
    }
    value = `.github/workflows/${value}`;
  }
  if (!WORKFLOW_FILE_RE.test(value) || value.includes('..')) {
    return fail(400, 'invalid_board_oidc_workflow', field);
  }
  return value;
}

export function validateOidcRefPattern(raw: unknown, field = 'refs'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_oidc_refs', field);
  const value = raw.trim();
  if (!value || value.length > BOARD_OIDC_LIMITS.max_ref_length || /[\x00-\x1f\x7f\s\\~^:?[]/.test(value)) {
    return fail(400, 'invalid_board_oidc_refs', field);
  }
  let suffix = '';
  if (value.startsWith('refs/heads/')) suffix = value.slice('refs/heads/'.length);
  else if (value.startsWith('refs/tags/')) suffix = value.slice('refs/tags/'.length);
  else return fail(400, 'invalid_board_oidc_refs', field);

  if (!suffix || suffix.includes('..') || suffix.startsWith('/') || suffix.endsWith('/')) {
    return fail(400, 'invalid_board_oidc_refs', field);
  }
  // Require at least one concrete non-wildcard character so rules never degenerate into matching every branch/tag.
  if (!suffix.replace(/\*/g, '').replace(/\//g, '').trim()) {
    return fail(400, 'invalid_board_oidc_refs', field);
  }
  return value;
}

export function matchesOidcRefPattern(actualRef: string, pattern: string): boolean {
  if (actualRef.startsWith('refs/heads/') && pattern.startsWith('refs/heads/')) {
    return matchesBranchPattern(actualRef.slice('refs/heads/'.length), pattern.slice('refs/heads/'.length));
  }
  if (actualRef.startsWith('refs/tags/') && pattern.startsWith('refs/tags/')) {
    return matchesBranchPattern(actualRef.slice('refs/tags/'.length), pattern.slice('refs/tags/'.length));
  }
  return false;
}

function validateName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_oidc_name', field);
  const name = raw.trim();
  if (!name || name.length > BOARD_OIDC_LIMITS.max_name_length || /[\x00-\x1f\x7f]/.test(name)) {
    return fail(400, 'invalid_board_oidc_name', field);
  }
  return name;
}

function validateRefsList(raw: unknown, field = 'refs'): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOARD_OIDC_LIMITS.max_refs_per_rule) {
    return fail(400, 'invalid_board_oidc_refs', field);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const clean = validateOidcRefPattern(raw[i], `${field}[${i}]`);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function validateEventsList(raw: unknown, field = 'events'): BoardOidcAllowedEvent[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOARD_OIDC_ALLOWED_EVENTS.length) {
    return fail(400, 'invalid_board_oidc_events', field);
  }
  const seen = new Set<BoardOidcAllowedEvent>();
  const out: BoardOidcAllowedEvent[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = typeof raw[i] === 'string' ? raw[i].trim() : '';
    if (!ALLOWED_EVENT_SET.has(val)) {
      return fail(400, 'invalid_board_oidc_events', `${field}[${i}]`);
    }
    const typed = val as BoardOidcAllowedEvent;
    if (!seen.has(typed)) {
      seen.add(typed);
      out.push(typed);
    }
  }
  return out;
}

function validateEnvironment(raw: unknown, field = 'environment'): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'invalid_board_oidc_environment', field);
  const val = raw.trim();
  if (!val) return null;
  if (val.length > BOARD_OIDC_LIMITS.max_environment_length || /[\x00-\x1f\x7f]/.test(val)) {
    return fail(400, 'invalid_board_oidc_environment', field);
  }
  return val;
}

function validateTriggerExtensions(raw: unknown, field = 'trigger_extensions'): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_OIDC_LIMITS.max_trigger_extensions) {
    return fail(400, 'invalid_board_oidc_trigger_extensions', field);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== 'string') return fail(400, 'invalid_board_oidc_trigger_extensions', `${field}[${i}]`);
    const slug = raw[i].trim().toLowerCase();
    if (!BOARD_EXTENSION_SLUG_RE.test(slug)) {
      return fail(400, 'invalid_board_oidc_trigger_extensions', `${field}[${i}]`);
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

function validateMaxFileBytes(raw: unknown, field = 'max_file_bytes'): number {
  if (raw === undefined || raw === null) return BOARD_OIDC_LIMITS.max_file_bytes;
  if (
    typeof raw !== 'number'
    || !Number.isSafeInteger(raw)
    || raw < BOARD_OIDC_LIMITS.min_file_bytes
    || raw > BOARD_OIDC_LIMITS.max_file_bytes
  ) {
    return fail(400, 'invalid_board_oidc_max_file_bytes', field);
  }
  return raw;
}

export function projectOidcRuleRow(row: Row): BoardOidcRuleView {
  let refs: string[] = [];
  let events: BoardOidcAllowedEvent[] = [];
  let triggerExtensions: string[] = [];
  try {
    const parsed = JSON.parse(String(row.refs_json || '[]'));
    if (Array.isArray(parsed)) refs = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  try {
    const parsed = JSON.parse(String(row.events_json || '[]'));
    if (Array.isArray(parsed)) events = parsed.filter(x => typeof x === 'string' && ALLOWED_EVENT_SET.has(x)) as BoardOidcAllowedEvent[];
  } catch { /* ignore */ }
  try {
    const parsed = JSON.parse(String(row.trigger_extensions_json || '[]'));
    if (Array.isArray(parsed)) triggerExtensions = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    name: String(row.name),
    enabled: Number(row.enabled) === 1,
    workflow: String(row.workflow),
    refs,
    events,
    environment: typeof row.environment === 'string' && row.environment ? row.environment : null,
    path_prefix: String(row.path_prefix || ''),
    allow_overwrite: Number(row.allow_overwrite) !== 0,
    trigger_extensions: triggerExtensions,
    max_file_bytes: Number(row.max_file_bytes || BOARD_OIDC_LIMITS.max_file_bytes),
    last_used_at: row.last_used_at != null ? Number(row.last_used_at) : null,
    created_by: String(row.created_by),
    updated_by: String(row.updated_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function projectOidcUploadRow(row: Row): BoardOidcUploadRecord {
  let paths: string[] = [];
  let triggeredExtensions: string[] = [];
  try {
    const parsed = JSON.parse(String(row.paths_json || '[]'));
    if (Array.isArray(parsed)) paths = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  try {
    const parsed = JSON.parse(String(row.triggered_extensions_json || '[]'));
    if (Array.isArray(parsed)) triggeredExtensions = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    rule_id: String(row.rule_id),
    rule_name: String(row.rule_name),
    paths,
    file_count: Number(row.file_count || paths.length),
    total_bytes: Number(row.total_bytes || 0),
    sha256: String(row.sha256 || ''),
    workflow_ref: String(row.workflow_ref || ''),
    git_ref: String(row.git_ref || ''),
    commit_sha: typeof row.commit_sha === 'string' && row.commit_sha ? row.commit_sha : null,
    event_name: String(row.event_name || ''),
    run_id: typeof row.run_id === 'string' && row.run_id ? row.run_id : null,
    run_attempt: typeof row.run_attempt === 'string' && row.run_attempt ? row.run_attempt : null,
    actor: typeof row.actor === 'string' && row.actor ? row.actor : null,
    triggered_extensions: triggeredExtensions,
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: String(row.created_at || ''),
  };
}

export async function listBoardOidcRules(store: Store, repositoryId: string): Promise<BoardOidcRuleView[]> {
  return (await oldSql(store.pg).all(
    `SELECT * FROM public_board_oidc_rules
      WHERE repository_id=?
      ORDER BY created_at ASC, id ASC`,
    repositoryId,
  )).map(projectOidcRuleRow);
}

export async function getBoardOidcRule(store: Store, repositoryId: string, ruleId: string): Promise<BoardOidcRuleView | null> {
  const row = await oldSql(store.pg).get(
    'SELECT * FROM public_board_oidc_rules WHERE repository_id=? AND id=?',
    repositoryId,
    ruleId,
  );
  return row ? projectOidcRuleRow(row) : null;
}

export async function listBoardOidcUploads(
  store: Store,
  repositoryId: string,
  limit = 30,
  offset = 0,
): Promise<BoardOidcUploadRecord[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const safeOffset = Math.max(0, Math.floor(offset));
  return (await oldSql(store.pg).all(
    `SELECT * FROM public_board_oidc_uploads
      WHERE repository_id=?
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ? OFFSET ?`,
    repositoryId,
    safeLimit,
    safeOffset,
  )).map(projectOidcUploadRow);
}

export async function createBoardOidcRule(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<BoardOidcRuleView> {
  const input = object(rawInput);
  fields(input, [
    'name', 'enabled', 'workflow', 'refs', 'events', 'environment',
    'path_prefix', 'allow_overwrite', 'trigger_extensions', 'max_file_bytes',
  ]);
  if (!await oldSql(store.pg).get('SELECT 1 FROM repositories WHERE id=?', repositoryId)) return fail(404, 'repository_not_found');

  const name = validateName(input.name);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    return fail(400, 'invalid_field', 'enabled');
  }
  const enabled = input.enabled !== false;
  const workflow = normalizeWorkflowPath(input.workflow);
  const refs = validateRefsList(input.refs);
  const events = input.events === undefined
    ? [...BOARD_OIDC_DEFAULT_EVENTS]
    : validateEventsList(input.events);
  const environment = validateEnvironment(input.environment);
  const pathPrefix = validateBoardDataPrefix(input.path_prefix, 'path_prefix');
  if (input.allow_overwrite !== undefined && typeof input.allow_overwrite !== 'boolean') {
    return fail(400, 'invalid_field', 'allow_overwrite');
  }
  const allowOverwrite = input.allow_overwrite !== false;
  const triggerExtensions = validateTriggerExtensions(input.trigger_extensions);
  const maxFileBytes = validateMaxFileBytes(input.max_file_bytes);

  // The project's configuration lock serializes rule writes, so two creations cannot both pass the per-project limit.
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const db = oldSql(store.pg);
    const count = Number(
      (await db.get('SELECT COUNT(*) AS count FROM public_board_oidc_rules WHERE repository_id=?', repositoryId))?.count ?? 0,
    );
    if (count >= BOARD_OIDC_LIMITS.max_rules_per_repo) {
      return fail(400, 'board_oidc_rule_limit_reached', undefined, { limit: BOARD_OIDC_LIMITS.max_rules_per_repo });
    }
    const id = `boidc_${randomId().slice(0, 16)}`;
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO public_board_oidc_rules
        (id, repository_id, name, enabled, workflow, refs_json, events_json, environment,
         path_prefix, allow_overwrite, trigger_extensions_json, max_file_bytes,
         created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      repositoryId,
      name,
      enabled ? 1 : 0,
      workflow,
      JSON.stringify(refs),
      JSON.stringify(events),
      environment,
      pathPrefix,
      allowOverwrite ? 1 : 0,
      JSON.stringify(triggerExtensions),
      maxFileBytes,
      actorId,
      actorId,
      now,
      now,
    );
    store.audit(actorId, 'repository.board.oidc_rule_created', `${repositoryId}/${id}`, repositoryId);
    return (await getBoardOidcRule(store, repositoryId, id))!;
  });
}

export async function updateBoardOidcRule(
  store: Store,
  repositoryId: string,
  ruleId: string,
  rawInput: unknown,
  actorId: string,
): Promise<BoardOidcRuleView> {
  const input = object(rawInput);
  fields(input, [
    'name', 'enabled', 'workflow', 'refs', 'events', 'environment',
    'path_prefix', 'allow_overwrite', 'trigger_extensions', 'max_file_bytes',
  ]);
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const existing = await getBoardOidcRule(store, repositoryId, ruleId);
    if (!existing) return fail(404, 'board_oidc_rule_not_found');

    const name = input.name !== undefined ? validateName(input.name) : existing.name;
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      return fail(400, 'invalid_field', 'enabled');
    }
    const enabled = input.enabled !== undefined ? input.enabled : existing.enabled;
    const workflow = input.workflow !== undefined ? normalizeWorkflowPath(input.workflow) : existing.workflow;
    const refs = input.refs !== undefined ? validateRefsList(input.refs) : existing.refs;
    const events = input.events !== undefined ? validateEventsList(input.events) : existing.events;
    const environment = input.environment !== undefined ? validateEnvironment(input.environment) : existing.environment;
    const pathPrefix = input.path_prefix !== undefined ? validateBoardDataPrefix(input.path_prefix, 'path_prefix') : existing.path_prefix;
    if (input.allow_overwrite !== undefined && typeof input.allow_overwrite !== 'boolean') {
      return fail(400, 'invalid_field', 'allow_overwrite');
    }
    const allowOverwrite = input.allow_overwrite !== undefined ? input.allow_overwrite : existing.allow_overwrite;
    const triggerExtensions = input.trigger_extensions !== undefined
      ? validateTriggerExtensions(input.trigger_extensions)
      : existing.trigger_extensions;
    const maxFileBytes = input.max_file_bytes !== undefined
      ? validateMaxFileBytes(input.max_file_bytes)
      : existing.max_file_bytes;

    const now = new Date().toISOString();
    await oldSql(store.pg).run(
      `UPDATE public_board_oidc_rules
          SET name=?, enabled=?, workflow=?, refs_json=?, events_json=?, environment=?,
              path_prefix=?, allow_overwrite=?, trigger_extensions_json=?, max_file_bytes=?,
              updated_by=?, updated_at=?
        WHERE repository_id=? AND id=?`,
      name,
      enabled ? 1 : 0,
      workflow,
      JSON.stringify(refs),
      JSON.stringify(events),
      environment,
      pathPrefix,
      allowOverwrite ? 1 : 0,
      JSON.stringify(triggerExtensions),
      maxFileBytes,
      actorId,
      now,
      repositoryId,
      ruleId,
    );
    store.audit(actorId, 'repository.board.oidc_rule_updated', `${repositoryId}/${ruleId}`, repositoryId);
    return (await getBoardOidcRule(store, repositoryId, ruleId))!;
  });
}

export async function deleteBoardOidcRule(
  store: Store,
  repositoryId: string,
  ruleId: string,
  actorId: string,
): Promise<{ deleted: true; id: string }> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const deleted = await sql`DELETE FROM public_board_oidc_rules WHERE repository_id=${repositoryId} AND id=${ruleId} RETURNING id`;
    if (!deleted.length) return fail(404, 'board_oidc_rule_not_found');
    store.audit(actorId, 'repository.board.oidc_rule_deleted', `${repositoryId}/${ruleId}`, repositoryId);
    return { deleted: true, id: ruleId };
  });
}

/**
 * Cryptographically verifies a GitHub Actions OIDC bearer token against GitHub's JWKS
 * and enforces strict issuer, audience, lifetime, algorithm, header, ref, and event constraints.
 */
export async function verifyGithubBoardOidcToken(
  authorization: string,
  audience: string,
  oidcKeys: JWTVerifyGetKey = defaultActionsJwks,
): Promise<VerifiedGithubOidcClaims> {
  const token = /^Bearer ([^\s]+)$/.exec(authorization || '')?.[1];
  if (!token || token.length > 16384) {
    return fail(401, 'board_oidc_unauthorized');
  }
  let payload: Record<string, unknown>;
  let protectedHeader: Record<string, unknown>;
  try {
    const verified = await jwtVerify(token, oidcKeys, {
      issuer: GITHUB_ACTIONS_OIDC_ISSUER,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp', 'iat', 'nbf', 'jti'],
      maxTokenAge: '10m',
      clockTolerance: 5,
    });
    payload = verified.payload as Record<string, unknown>;
    protectedHeader = verified.protectedHeader as Record<string, unknown>;
  } catch {
    return fail(401, 'board_oidc_unauthorized');
  }

  if (
    (protectedHeader.typ !== undefined && protectedHeader.typ !== 'JWT')
    || protectedHeader.jku
    || protectedHeader.jwk
    || protectedHeader.x5u
  ) {
    return fail(401, 'board_oidc_unauthorized');
  }

  const iat = typeof payload.iat === 'number' ? payload.iat : NaN;
  const exp = typeof payload.exp === 'number' ? payload.exp : NaN;
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat || exp - iat > 600 || !jti || jti.length > 512 || !sub) {
    return fail(401, 'board_oidc_unauthorized');
  }

  const repository = typeof payload.repository === 'string' ? payload.repository.trim() : '';
  const repositoryId = typeof payload.repository_id === 'string'
    ? payload.repository_id.trim()
    : (typeof payload.repository_id === 'number' ? String(payload.repository_id) : '');
  const ref = typeof payload.ref === 'string' ? payload.ref.trim() : '';
  const refType = typeof payload.ref_type === 'string' ? payload.ref_type.trim() : '';
  const eventName = typeof payload.event_name === 'string' ? payload.event_name.trim() : '';
  const workflowRef = typeof payload.workflow_ref === 'string' ? payload.workflow_ref.trim() : '';
  const runId = typeof payload.run_id === 'string'
    ? payload.run_id.trim()
    : (typeof payload.run_id === 'number' ? String(payload.run_id) : '');
  const runAttempt = typeof payload.run_attempt === 'string'
    ? payload.run_attempt.trim()
    : (typeof payload.run_attempt === 'number' ? String(payload.run_attempt) : '');

  if (
    !/^[-\w.]+\/[-\w.]+$/.test(repository)
    || !/^[1-9]\d*$/.test(repositoryId)
    || !/^[1-9]\d*$/.test(runId)
    || !/^[1-9]\d*$/.test(runAttempt)
  ) {
    return fail(403, 'board_oidc_forbidden');
  }

  const validBranch = ref.startsWith('refs/heads/') && refType === 'branch';
  const validTag = ref.startsWith('refs/tags/') && refType === 'tag';
  if (!validBranch && !validTag) {
    return fail(403, 'board_oidc_forbidden');
  }
  if (!ALLOWED_EVENT_SET.has(eventName)) {
    return fail(403, 'board_oidc_event_forbidden');
  }
  const expectedPrefix = `${repository.toLowerCase()}/.github/workflows/`;
  if (!workflowRef.toLowerCase().startsWith(expectedPrefix) || !workflowRef.endsWith(`@${ref}`)) {
    return fail(403, 'board_oidc_forbidden');
  }

  const environment = typeof payload.environment === 'string' && payload.environment.trim()
    ? payload.environment.trim()
    : null;
  const sha = typeof payload.sha === 'string' && /^[a-f0-9]{40}$/i.test(payload.sha)
    ? payload.sha.toLowerCase()
    : null;
  const actor = typeof payload.actor === 'string' && payload.actor.trim()
    ? payload.actor.trim().slice(0, 120)
    : null;
  const ownerId = typeof payload.repository_owner_id === 'string'
    ? payload.repository_owner_id.trim()
    : (typeof payload.repository_owner_id === 'number' ? String(payload.repository_owner_id) : null);

  return {
    sub,
    jti,
    repository,
    repository_id: repositoryId,
    repository_owner_id: ownerId && /^[1-9]\d*$/.test(ownerId) ? ownerId : null,
    workflow_ref: workflowRef,
    ref,
    ref_type: validBranch ? 'branch' : 'tag',
    event_name: eventName as BoardOidcAllowedEvent,
    environment,
    sha,
    run_id: runId,
    run_attempt: runAttempt,
    actor,
  };
}

function pathAllowedByPrefix(relPath: string, pathPrefix: string): boolean {
  if (!pathPrefix) return true;
  return relPath.startsWith(`${pathPrefix}/`);
}

function ruleMatchesClaims(rule: BoardOidcRuleView, repoFullName: string, claims: VerifiedGithubOidcClaims): boolean {
  if (!rule.enabled) return false;
  const expectedWorkflowRef = `${repoFullName}/${rule.workflow}@${claims.ref}`.toLowerCase();
  if (claims.workflow_ref.toLowerCase() !== expectedWorkflowRef) return false;
  if (!rule.events.includes(claims.event_name)) return false;
  if (!rule.refs.some(pat => matchesOidcRefPattern(claims.ref, pat))) return false;
  if (rule.environment !== null && claims.environment !== rule.environment) return false;
  return true;
}

/**
 * Enqueues coalesced rebuild triggers for custom static-site tabs linked to an OIDC ingest rule,
 * respecting each tab's `cooldown_ms` and requiring both independent board origin and published status.
 */
export async function enqueueOidcTriggeredExtensions(
  store: Store,
  repositoryId: string,
  slugs: readonly string[],
  meta: {
    uploadId: string;
    rule: BoardOidcRuleView;
    claims: VerifiedGithubOidcClaims;
    paths: readonly string[];
  },
  options: { now?: number } = {},
): Promise<string[]> {
  if (!slugs.length || !independentBoardOrigin(store)) return [];
  const isPublished = (await publishedRepositories(store, repositoryId)).some(row => String(row.repository_id) === repositoryId);
  if (!isPublished) return [];

  const wanted = new Set(slugs.map(s => s.toLowerCase()));
  const nowMs = resolveBoardNow(store, options.now);
  const triggered: string[] = [];
  const pending: { id: string; payload: string; eligibleAt: number }[] = [];

  for (const ext of await listBoardExtensions(store, repositoryId)) {
    if (!ext.enabled || !wanted.has(ext.slug)) continue;
    const cooldownUntil = ext.last_collected_at && ext.triggers.cooldown_ms > 0
      ? ext.last_collected_at + ext.triggers.cooldown_ms
      : 0;
    const eligibleAt = Math.max(nowMs, cooldownUntil);
    const pendingPayload = JSON.stringify({
      triggerKind: 'oidc_ingest',
      triggerRef: `oidc:${meta.rule.id}:run:${meta.claims.run_id}`,
      triggerContext: {
        kind: 'oidc_ingest',
        upload_id: meta.uploadId,
        rule_id: meta.rule.id,
        rule_name: meta.rule.name,
        paths: meta.paths.slice(0, 50),
        workflow_ref: meta.claims.workflow_ref,
        ref: meta.claims.ref,
        sha: meta.claims.sha,
        event_name: meta.claims.event_name,
        run_id: meta.claims.run_id,
        run_attempt: meta.claims.run_attempt,
        actor: meta.claims.actor,
      },
    });
    pending.push({ id: ext.id, payload: pendingPayload, eligibleAt });
    triggered.push(ext.slug);
  }
  // Same coalescing as a webhook trigger (extension-triggers.ts), in the caller's transaction when it has one (the upload's
  // receipt records what was queued).
  if (pending.length) await store.pg.transaction(async sql => {
    for (const item of pending) await sql`UPDATE public_board_extensions
          SET pending_trigger_json=${item.payload},
              pending_trigger_at=CASE
                WHEN pending_trigger_at IS NOT NULL AND pending_trigger_at < ${item.eligibleAt} THEN pending_trigger_at
                ELSE ${item.eligibleAt}::bigint
              END
        WHERE id=${item.id} AND enabled=1`;
  });
  return triggered;
}

async function pruneBoardOidcUploads(store: Store, repositoryId: string): Promise<void> {
  await oldSql(store.pg).run(
    `DELETE FROM public_board_oidc_uploads
      WHERE repository_id=?
        AND id NOT IN (
          SELECT id FROM public_board_oidc_uploads
           WHERE repository_id=?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?
        )`,
    repositoryId,
    repositoryId,
    BOARD_OIDC_LIMITS.max_uploads_retained_per_repo,
  );
}

export interface IngestBoardOidcOptions {
  store: Store;
  boardDirectory: string;
  authorization: string;
  items: readonly BoardDataWriteItem[];
  expectedRepository?: string;
  ruleId?: string;
  trigger?: boolean;
  fallbackOrigin?: string;
  oidcKeys?: JWTVerifyGetKey;
  now?: () => number;
}

/**
 * Authenticates a GitHub Actions OIDC upload, enforces repository/rule/path/rate/content policies,
 * atomically writes into `<boardDirectory>/data/<repository_id>/`, records an audit receipt, and
 * optionally enqueues linked custom board tab rebuilds.
 */
export async function ingestBoardDataViaOidc(opts: IngestBoardOidcOptions): Promise<BoardOidcIngestResult> {
  const { store, boardDirectory } = opts;
  const audience = boardIngestAudience(store, opts.fallbackOrigin);
  if (!audience) {
    return fail(503, 'board_ingest_audience_not_configured');
  }

  const claims = await verifyGithubBoardOidcToken(opts.authorization, audience, opts.oidcKeys);
  const repo = await oldSql(store.pg).get('SELECT id, full_name FROM repositories WHERE id=?', claims.repository_id);
  if (!repo) {
    return fail(403, 'board_oidc_forbidden');
  }
  const repoId = String(repo.id);
  const repoFullName = String(repo.full_name);
  if (repoFullName.toLowerCase() !== claims.repository.toLowerCase()) {
    return fail(403, 'board_oidc_repository_mismatch');
  }
  if (opts.expectedRepository) {
    const exp = opts.expectedRepository.trim().toLowerCase();
    if (exp !== repoId.toLowerCase() && exp !== repoFullName.toLowerCase()) {
      return fail(403, 'board_oidc_repository_mismatch');
    }
  }

  if (!opts.items.length) {
    return fail(400, 'invalid_board_data_batch', 'files');
  }
  const cleanPaths = opts.items.map(item => validateBoardDataPath(item.path, 'path'));

  const allRules = await listBoardOidcRules(store, repoId);
  const candidateRules = opts.ruleId
    ? allRules.filter(r => r.id === opts.ruleId)
    : allRules;

  const claimMatchingRules = candidateRules.filter(rule => ruleMatchesClaims(rule, repoFullName, claims));
  if (!claimMatchingRules.length) {
    return fail(403, 'board_oidc_forbidden');
  }

  const matchedRule = claimMatchingRules.find(rule =>
    cleanPaths.every(p => pathAllowedByPrefix(p, rule.path_prefix)),
  );
  if (!matchedRule) {
    return fail(403, 'board_oidc_path_forbidden', 'path');
  }

  const nowMs = opts.now ? opts.now() : resolveBoardNow(store);
  const windowStart = nowMs - 3600_000;
  // Counted before the files are written, outside any transaction: uploads that run at the same time may each pass a
  // limit the last one fills.
  const db = oldSql(store.pg);
  const repoCount = Number(
    (await db.get(
      'SELECT COUNT(*) AS count FROM public_board_oidc_uploads WHERE repository_id=? AND created_at_ms>=?',
      repoId,
      windowStart,
    ))?.count ?? 0,
  );
  if (repoCount >= BOARD_OIDC_LIMITS.max_uploads_per_repo_hour) {
    return fail(429, 'board_oidc_rate_limited');
  }
  const ruleCount = Number(
    (await db.get(
      'SELECT COUNT(*) AS count FROM public_board_oidc_uploads WHERE repository_id=? AND rule_id=? AND created_at_ms>=?',
      repoId,
      matchedRule.id,
      windowStart,
    ))?.count ?? 0,
  );
  if (ruleCount >= BOARD_OIDC_LIMITS.max_uploads_per_rule_hour) {
    return fail(429, 'board_oidc_rate_limited');
  }

  const saved = await saveBoardDataBatch(
    store,
    boardDirectory,
    repoId,
    opts.items.map((item, idx) => ({ path: cleanPaths[idx]!, bytes: item.bytes })),
    `oidc:${matchedRule.id}`,
    {
      allowOverwrite: matchedRule.allow_overwrite,
      maxFileBytes: matchedRule.max_file_bytes,
      skipAudit: true,
    },
  );

  const uploadId = `bup_${randomId().slice(0, 16)}`;
  const batchHash = createHash('sha256')
    .update(saved.files.map(f => `${f.path}:${f.sha256}`).join('\n'))
    .digest('hex');
  const uploadedBytes = saved.files.reduce((sum, f) => sum + f.bytes, 0);
  const uploadedPaths = saved.files.map(f => f.path);
  const createdIso = new Date(nowMs).toISOString();

  // The receipt, the tabs it queues for a rebuild and the board_data.uploaded triggers it fires commit together, or none
  // of them does; the files are written before it. Each trigger fires in a savepoint of this transaction.
  const triggered = await store.pg.transaction(async () => {
    const queued = opts.trigger === false
      ? []
      : await enqueueOidcTriggeredExtensions(
          store,
          repoId,
          matchedRule.trigger_extensions,
          { uploadId, rule: matchedRule, claims, paths: uploadedPaths },
          { now: nowMs },
        );
    await db.run('UPDATE public_board_oidc_rules SET last_used_at=? WHERE id=?', nowMs, matchedRule.id);
    await db.run(
      `INSERT INTO public_board_oidc_uploads
        (id, repository_id, rule_id, rule_name, paths_json, file_count, total_bytes, sha256,
         workflow_ref, git_ref, commit_sha, event_name, run_id, run_attempt, actor,
         triggered_extensions_json, created_at_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uploadId,
      repoId,
      matchedRule.id,
      matchedRule.name,
      JSON.stringify(uploadedPaths),
      saved.files.length,
      uploadedBytes,
      batchHash,
      claims.workflow_ref,
      claims.ref,
      claims.sha,
      claims.event_name,
      claims.run_id,
      claims.run_attempt,
      claims.actor,
      JSON.stringify(queued),
      nowMs,
      createdIso,
    );
    await pruneBoardOidcUploads(store, repoId);
    store.audit(
      `oidc:${matchedRule.id}`,
      'repository.board.oidc_uploaded',
      `${repoId}/${uploadedPaths.length === 1 ? uploadedPaths[0] : `(${uploadedPaths.length} files)`}`,
      repoId,
    );
    await evaluateBoardDataUploadedTriggers(store, {
      repository_id: repoId,
      upload_id: uploadId,
      source: 'oidc',
      rule_id: matchedRule.id,
      rule_name: matchedRule.name,
      paths: uploadedPaths,
      total_bytes: uploadedBytes,
      sha256: batchHash,
      workflow_ref: claims.workflow_ref,
      git_ref: claims.ref,
      commit_sha: claims.sha,
      event_name: claims.event_name,
      run_id: claims.run_id,
      run_attempt: claims.run_attempt,
      actor: claims.actor,
      created_at_ms: nowMs,
    });
    await emitBoardDataUploadedChannelEvent(store, {
      repository_id: repoId,
      upload_id: uploadId,
      source: 'oidc',
      rule_id: matchedRule.id,
      rule_name: matchedRule.name,
      paths: uploadedPaths,
      total_bytes: uploadedBytes,
      sha256: batchHash,
      workflow_ref: claims.workflow_ref,
      git_ref: claims.ref,
      commit_sha: claims.sha,
      event_name: claims.event_name,
      run_id: claims.run_id,
      actor: claims.actor,
      created_at_ms: nowMs,
    });
    return queued;
  });

  return {
    upload_id: uploadId,
    repository: repoFullName,
    repository_id: repoId,
    rule: { id: matchedRule.id, name: matchedRule.name },
    files: saved.files,
    total_files: saved.total_files,
    total_bytes: saved.total_bytes,
    revision: saved.revision,
    triggered_extensions: triggered,
  };
}

export async function buildBoardOidcConfigView(store: Store, repositoryId: string, fallbackOrigin?: string): Promise<Json> {
  const audience = boardIngestAudience(store, fallbackOrigin) ?? null;
  const endpointOrigin = normalizeOriginBase(publicOrigin(store), false)
    || normalizeOriginBase(fallbackOrigin, true)
    || consoleOriginCandidates(store).map(c => normalizeOriginBase(c, true)).find(Boolean)
    || (audience && audience.endsWith('/api/board-ingest/v1') ? audience.slice(0, -'/api/board-ingest/v1'.length) : null);
  return {
    rules: await listBoardOidcRules(store, repositoryId) as unknown as Json,
    audience,
    ingest_base_url: endpointOrigin ? `${endpointOrigin}/api/board-ingest/v1` : audience,
    single_file_endpoint: endpointOrigin ? `${endpointOrigin}/api/board-ingest/v1/files/<path>` : null,
    batch_upload_endpoint: endpointOrigin ? `${endpointOrigin}/api/board-ingest/v1/uploads` : null,
    limits: BOARD_OIDC_LIMITS as unknown as Json,
    data_limits: BOARD_DATA_LIMITS as unknown as Json,
    allowed_events: [...BOARD_OIDC_ALLOWED_EVENTS],
    default_events: [...BOARD_OIDC_DEFAULT_EVENTS],
  };
}
