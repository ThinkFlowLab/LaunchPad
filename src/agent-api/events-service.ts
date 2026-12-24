import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { assertCurrent, effectiveRepositories } from '../identity/authorization.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { sameRepositoryName } from '../management/repository-name.js';
import { registeredNames } from '../projects/registry.js';
import type { ChannelEventFilters } from '../channels/event-catalog.js';
import { normalizeOptionalFilterScript, validateFilters } from '../channels/event-filter.js';
import { readEventFeedRow } from '../channels/event-ingest.js';
import { advanceEventFeedCursor, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID } from '../events/feed.js';
import {
  EVENT_FILTER_LIMITS,
  PERSONAL_SUBSCRIPTION_EVENT_TYPES,
  PERSONAL_SUBSCRIPTION_EVENT_TYPE_SET,
  type CanonicalEventEnvelope,
  type EventFilterDecision,
  type PersonalSubscriptionEventType,
} from '../events/types.js';
import { validateFilterScript } from '../events/sandbox.js';
import { detectScriptDataDependencies } from '../events/schemas.js';
import {
  evaluatePersonalEventMatch,
  hasPositivePersonalFilters,
  validatePersonalEventFilters,
  type PersonalCodeownersResolver,
  type PersonalEventFilters,
  type PersonalMatchStage,
} from '../events/personal-matcher.js';
import type { AuthenticatedAgentToken } from './tokens.js';

export const AGENT_EVENT_INBOX_NOTIFY_CHANNEL = 'agent_event_inbox';

export const AGENT_EVENT_LIMITS = {
  max_subscriptions_per_user: 30,
  max_projects_per_subscription: 50,
  max_events_per_subscription: PERSONAL_SUBSCRIPTION_EVENT_TYPES.length,
  max_name_length: 100,
  max_consumer_id_length: 80,
  max_filter_script_bytes: EVENT_FILTER_LIMITS.max_script_bytes,
  inbox_retention_hours: 48,
  inbox_retention_ms: 48 * 3600_000,
  max_inbox_items_per_user: 5000,
  default_inbox_limit: 50,
  max_inbox_limit: 200,
  max_connections_per_user: 5,
  ws_max_frame_bytes: 64 * 1024,
  ws_max_buffered_bytes: 2 * 1024 * 1024,
  sse_keepalive_ms: 25_000,
  ws_ping_interval_ms: 25_000,
  dry_run_default_window_hours: 168,
  dry_run_max_window_hours: 168,
  dry_run_scan_limit: 500,
  dry_run_default_limit: 20,
  dry_run_max_limit: 50,
  dry_run_max_codeowners_fetches: 10,
} as const;

export type AgentEventProjectScope = 'all_accessible' | 'selected';

export interface AgentEventSubscriptionView {
  id: string;
  principal_id: string;
  name: string;
  enabled: boolean;
  project_scope: AgentEventProjectScope;
  project_ids: string[];
  projects: { id: string; full_name: string }[];
  target_token_id: string | null;
  events: PersonalSubscriptionEventType[];
  personal_filters: PersonalEventFilters;
  filters: ChannelEventFilters;
  filter_script: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface AgentEventInboxItem {
  seq: number;
  id: string;
  subscription_id: string;
  subscription_name: string | null;
  target_token_id: string | null;
  repository_id: string;
  repository: string;
  event_key: string;
  event_type: string;
  match_reasons: string[];
  payload: CanonicalEventEnvelope;
  created_at: string;
  expires_at: string;
}

export interface AgentEventInboxQueryResult {
  consumer_key: string;
  cursor_seq: number;
  last_acked_seq: number;
  items: AgentEventInboxItem[];
  next_seq: number;
  latest_seq: number;
  has_more: boolean;
  retention_hours: number;
  expired_gap: boolean;
}

export interface AgentEventAckResult {
  consumer_key: string;
  requested_seq: number;
  last_acked_seq: number;
  advanced: boolean;
  updated_at: string;
}

export interface AgentEventStreamInitState {
  consumer_key: string;
  cursor_seq: number;
  last_acked_seq: number;
  latest_seq: number;
  retention_hours: number;
  expired_gap: boolean;
}

export interface AgentEventsServiceOptions {
  clock?: () => number;
  githubUrl?: string;
  scriptTimeoutMs?: number;
  maxInboxItemsPerUser?: number;
  codeownersResolver?: PersonalCodeownersResolver;
}

const CONSUMER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return new Date(String(value)).toISOString();
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(v => String(v));
}

function asJsonObject(raw: unknown): Json {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Json;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Resolves the consumer cursor key: `token:<token_id>` by default, or `consumer:<consumer_id>`
 * when the caller explicitly passes `consumer_id`.
 */
export function resolveAgentEventConsumerKey(tokenId: string, rawConsumerId?: unknown): string {
  if (rawConsumerId === undefined || rawConsumerId === null || rawConsumerId === '') {
    return `token:${tokenId}`;
  }
  if (typeof rawConsumerId !== 'string') {
    return fail(400, 'invalid_consumer_id', 'consumer_id');
  }
  const trimmed = rawConsumerId.trim();
  if (!trimmed || trimmed.length > AGENT_EVENT_LIMITS.max_consumer_id_length || !CONSUMER_ID_RE.test(trimmed)) {
    return fail(400, 'invalid_consumer_id', 'consumer_id');
  }
  return `consumer:${trimmed}`;
}

export function parseAgentEventSince(raw: unknown): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return fail(400, 'invalid_since', 'since');
    const dt = new Date(raw);
    if (!Number.isFinite(dt.getTime())) return fail(400, 'invalid_since', 'since');
    return dt;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num)) return fail(400, 'invalid_since', 'since');
      const dt = new Date(num);
      if (!Number.isFinite(dt.getTime())) return fail(400, 'invalid_since', 'since');
      return dt;
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return fail(400, 'invalid_since', 'since');
    return new Date(ms);
  }
  return fail(400, 'invalid_since', 'since');
}

/**
 * Computes the live set of repository IDs accessible to this authenticated Agent API token
 * (`owner live effectiveRepositories` ∩ `token.project_ids`). Always checks `assertCurrent(auth.actor)` first.
 */
export function liveAllowedEventRepositories(store: Store, auth: AuthenticatedAgentToken): string[] {
  assertCurrent(auth.actor);
  const ownerRepos = effectiveRepositories(store, auth.actor);
  if (!auth.token.project_ids) return ownerRepos;
  const allowed = new Set(auth.token.project_ids);
  return ownerRepos.filter(id => allowed.has(id));
}

/**
 * Resolves a single project selector (numeric repository ID or `"owner/repo"`) against the caller's
 * live accessible repositories and token `project_ids` allowlist.
 */
export function resolveAgentEventProject(
  store: Store,
  auth: AuthenticatedAgentToken,
  rawSelector: unknown,
  fieldName = 'project',
): string {
  if (typeof rawSelector !== 'string' || !rawSelector.trim()) {
    return fail(400, 'project_required', fieldName);
  }
  const selector = rawSelector.trim();
  if (selector.includes('*')) {
    return fail(400, 'invalid_project_ids', fieldName);
  }
  const allowedIds = liveAllowedEventRepositories(store, auth);
  const accessible = registeredNames(store, allowedIds);
  const matched = accessible.find(
    item => item.id === selector || sameRepositoryName(item.full_name, selector),
  );
  if (matched) return matched.id;

  if (auth.token.project_ids) {
    const ownerAll = effectiveRepositories(store, auth.actor);
    if (ownerAll.includes(selector)) return fail(403, 'token_project_forbidden', fieldName);
    const byName = registeredNames(store, ownerAll);
    if (byName.some(row => sameRepositoryName(String(row.full_name), selector))) {
      return fail(403, 'token_project_forbidden', fieldName);
    }
  }
  return fail(404, 'repository_not_found', fieldName);
}

function validatePersonalEvents(raw: unknown): PersonalSubscriptionEventType[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > AGENT_EVENT_LIMITS.max_events_per_subscription) {
    return fail(400, 'agent_event_types_required', 'events');
  }
  const seen = new Set<string>();
  const out: PersonalSubscriptionEventType[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !PERSONAL_SUBSCRIPTION_EVENT_TYPE_SET.has(item.trim())) {
      return fail(400, 'agent_event_type_invalid', 'events');
    }
    const ev = item.trim() as PersonalSubscriptionEventType;
    if (!seen.has(ev)) {
      seen.add(ev);
      out.push(ev);
    }
  }
  return out;
}

function validateProjectScopeAndIds(
  store: Store,
  auth: AuthenticatedAgentToken,
  rawScope: unknown,
  rawIds: unknown,
): { project_scope: AgentEventProjectScope; project_ids: string[] } {
  const hasExplicitIds = Array.isArray(rawIds) && rawIds.length > 0;
  let scope: AgentEventProjectScope;
  if (rawScope === undefined || rawScope === null || rawScope === '') {
    scope = hasExplicitIds ? 'selected' : 'all_accessible';
  } else if (rawScope === 'all_accessible' || rawScope === 'selected') {
    scope = rawScope;
  } else {
    return fail(400, 'invalid_project_scope', 'project_scope');
  }

  if (scope === 'all_accessible') {
    if (rawIds !== undefined && rawIds !== null) {
      if (!Array.isArray(rawIds) || rawIds.length > 0) {
        return fail(400, 'invalid_project_ids', 'project_ids');
      }
    }
    return { project_scope: 'all_accessible', project_ids: [] };
  }

  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > AGENT_EVENT_LIMITS.max_projects_per_subscription) {
    return fail(400, 'invalid_project_ids', 'project_ids');
  }
  const unique = new Set<string>();
  for (const item of rawIds) {
    unique.add(resolveAgentEventProject(store, auth, item, 'project_ids'));
  }
  return { project_scope: 'selected', project_ids: [...unique].sort() };
}

async function assertValidTargetToken(
  sql: Queryable,
  auth: AuthenticatedAgentToken,
  rawTarget: unknown,
  nowMs: number,
): Promise<string | null> {
  if (rawTarget === undefined || rawTarget === null || rawTarget === '') return null;
  if (typeof rawTarget !== 'string') return fail(400, 'invalid_target_token_id', 'target_token_id');
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  const resolvedId = trimmed === 'self' ? auth.token.id : trimmed;
  if (resolvedId.length > 120) return fail(400, 'invalid_target_token_id', 'target_token_id');

  const [tok] = await sql`SELECT id, scopes, project_ids, expires_at, revoked_at
    FROM agent_api_tokens
    WHERE id = ${resolvedId}
      AND principal_id = ${auth.actor.principal_id}
      AND user_id = ${auth.user.id}
      AND revoked_at IS NULL
    FOR SHARE`;
  if (!tok || Number(tok.expires_at) <= nowMs) {
    return fail(404, 'target_token_not_found', 'target_token_id');
  }
  let scopes: string[] = [];
  try { scopes = JSON.parse(String(tok.scopes || '[]')) as string[]; } catch {}
  if (!scopes.includes('read')) {
    return fail(400, 'target_token_missing_read_scope', 'target_token_id');
  }
  return String(tok.id);
}

async function assertValidAgentFilterScript(script: string | null, timeoutMs?: number): Promise<void> {
  if (script === null) return;
  const validation = await validateFilterScript(script, { timeoutMs });
  if (!validation.valid) {
    fail(400, 'agent_event_filter_script_invalid', 'filter_script', {
      reason: validation.reason ?? 'Filter script validation failed.',
      error_code: validation.error_code ?? 'syntax_error',
      line: validation.line ?? null,
      column: validation.column ?? null,
    });
  }
}

function formatSubscriptionRow(store: Store, row: Row): AgentEventSubscriptionView {
  const projectIds = asStringArray(row.project_ids);
  return {
    id: String(row.id),
    principal_id: String(row.principal_id),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    project_scope: String(row.project_scope) === 'selected' ? 'selected' : 'all_accessible',
    project_ids: projectIds,
    projects: projectIds.length ? registeredNames(store, projectIds) : [],
    target_token_id: row.target_token_id ? String(row.target_token_id) : null,
    events: asStringArray(row.events) as PersonalSubscriptionEventType[],
    personal_filters: asJsonObject(row.personal_filters) as PersonalEventFilters,
    filters: asJsonObject(row.filters) as ChannelEventFilters,
    filter_script: typeof row.filter_script === 'string' ? row.filter_script : null,
    revision: Number(row.revision),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

export function formatInboxRow(store: Store, row: Row): AgentEventInboxItem {
  const repoId = String(row.repository_id);
  const payload = asJsonObject(row.payload_json) as unknown as CanonicalEventEnvelope;
  const repoName = String(
    payload?.project?.repository
    || store.directory.project(repoId)?.full_name
    || repoId,
  );
  return {
    seq: Number(row.seq),
    id: String(row.id),
    subscription_id: String(row.subscription_id),
    subscription_name: row.subscription_name ? String(row.subscription_name) : null,
    target_token_id: row.target_token_id ? String(row.target_token_id) : null,
    repository_id: repoId,
    repository: repoName,
    event_key: String(row.event_key),
    event_type: String(row.event_type),
    match_reasons: asStringArray(row.match_reasons),
    payload,
    created_at: toIso(row.created_at),
    expires_at: toIso(row.expires_at),
  };
}

/**
 * Enforces the per-user inbox retention cap (default 5000 newest items) for one principal inside
 * an active transaction, atomically recording the highest evicted `seq` / `created_at` per
 * `(principal_id, subscription_id, target_token_key, repository_id)` into `agent_event_inbox_watermarks`.
 */
export async function trimPrincipalInboxOverflow(
  sql: Queryable,
  principalId: string,
  maxItems: number,
  nowDate: Date,
): Promise<number> {
  const [countRow] = await sql`SELECT count(*)::int AS n FROM agent_event_inbox WHERE principal_id = ${principalId}`;
  const total = Number(countRow?.n ?? 0);
  if (total <= maxItems) return 0;

  const deleted = await sql`
    WITH overflow AS (
      SELECT seq
      FROM agent_event_inbox
      WHERE principal_id = ${principalId}
      ORDER BY seq DESC
      OFFSET ${maxItems}
    ),
    removed AS (
      DELETE FROM agent_event_inbox
      WHERE seq IN (SELECT seq FROM overflow)
      RETURNING principal_id, subscription_id, COALESCE(target_token_id, '') AS target_token_key, repository_id, seq, created_at
    ),
    marks AS (
      INSERT INTO agent_event_inbox_watermarks (
        principal_id, subscription_id, target_token_key, repository_id,
        max_pruned_seq, max_pruned_created_at, updated_at
      )
      SELECT principal_id, subscription_id, target_token_key, repository_id, MAX(seq), MAX(created_at), ${nowDate}
      FROM removed
      GROUP BY principal_id, subscription_id, target_token_key, repository_id
      ON CONFLICT (principal_id, subscription_id, target_token_key, repository_id) DO UPDATE SET
        max_pruned_seq = GREATEST(agent_event_inbox_watermarks.max_pruned_seq, EXCLUDED.max_pruned_seq),
        max_pruned_created_at = GREATEST(agent_event_inbox_watermarks.max_pruned_created_at, EXCLUDED.max_pruned_created_at),
        updated_at = EXCLUDED.updated_at
    )
    SELECT count(*)::int AS removed_count FROM removed`;
  return Number(deleted[0]?.removed_count ?? 0);
}

/**
 * Deletes expired rows (`expires_at <= now`) from `agent_event_inbox` and atomically records
 * their per-visibility-tuple high-water marks in `agent_event_inbox_watermarks`.
 */
export async function pruneExpiredAgentEventInbox(
  store: Store,
  options: { nowMs?: number; maxInboxItemsPerUser?: number } = {},
): Promise<{ expired_removed: number; cap_removed: number }> {
  const nowDate = new Date(options.nowMs ?? Date.now());
  const maxItems = options.maxInboxItemsPerUser ?? AGENT_EVENT_LIMITS.max_inbox_items_per_user;

  return await store.pg.transaction(async sql => {
    const expiredRes = await sql`
      WITH removed AS (
        DELETE FROM agent_event_inbox
        WHERE expires_at <= ${nowDate}
        RETURNING principal_id, subscription_id, COALESCE(target_token_id, '') AS target_token_key, repository_id, seq, created_at
      ),
      marks AS (
        INSERT INTO agent_event_inbox_watermarks (
          principal_id, subscription_id, target_token_key, repository_id,
          max_pruned_seq, max_pruned_created_at, updated_at
        )
        SELECT principal_id, subscription_id, target_token_key, repository_id, MAX(seq), MAX(created_at), ${nowDate}
        FROM removed
        GROUP BY principal_id, subscription_id, target_token_key, repository_id
        ON CONFLICT (principal_id, subscription_id, target_token_key, repository_id) DO UPDATE SET
          max_pruned_seq = GREATEST(agent_event_inbox_watermarks.max_pruned_seq, EXCLUDED.max_pruned_seq),
          max_pruned_created_at = GREATEST(agent_event_inbox_watermarks.max_pruned_created_at, EXCLUDED.max_pruned_created_at),
          updated_at = EXCLUDED.updated_at
      )
      SELECT count(*)::int AS removed_count FROM removed`;
    const expiredRemoved = Number(expiredRes[0]?.removed_count ?? 0);

    const overCapPrincipals = await sql`
      SELECT principal_id
      FROM agent_event_inbox
      GROUP BY principal_id
      HAVING count(*) > ${maxItems}`;
    let capRemoved = 0;
    for (const row of overCapPrincipals) {
      capRemoved += await trimPrincipalInboxOverflow(sql, String(row.principal_id), maxItems, nowDate);
    }

    return { expired_removed: expiredRemoved, cap_removed: capRemoved };
  });
}

export class PersonalAgentEventsService {
  private readonly clock: () => number;

  constructor(
    readonly store: Store,
    readonly options: AgentEventsServiceOptions = {},
  ) {
    this.clock = options.clock ?? Date.now;
  }

  private assertCanManageSubscriptionRow(auth: AuthenticatedAgentToken, row: Row): void {
    if (String(row.principal_id) !== auth.actor.principal_id) {
      fail(404, 'agent_event_subscription_not_found');
    }
    if (row.target_token_id && String(row.target_token_id) !== auth.token.id) {
      fail(404, 'agent_event_subscription_not_found');
    }
    if (auth.token.project_ids && String(row.project_scope) === 'selected') {
      const allowed = new Set(auth.token.project_ids);
      const existingIds = asStringArray(row.project_ids);
      if (existingIds.some(id => !allowed.has(id))) {
        fail(403, 'token_project_forbidden', 'project_ids');
      }
    }
  }

  async listSubscriptions(auth: AuthenticatedAgentToken, args: Json = {}): Promise<Json> {
    assertCurrent(auth.actor);
    fields(args, ['enabled_only']);
    const enabledOnly = args.enabled_only === true;
    const rows = await this.store.pg.sql`
      SELECT *
      FROM agent_event_subscriptions
      WHERE principal_id = ${auth.actor.principal_id}
        AND (target_token_id IS NULL OR target_token_id = ${auth.token.id})
        AND (${enabledOnly}::boolean = false OR enabled = true)
      ORDER BY created_at DESC, id DESC`;
    assertCurrent(auth.actor);

    const allowedTokenProjects = auth.token.project_ids ? new Set(auth.token.project_ids) : null;
    const visible = rows.filter(row => {
      if (!allowedTokenProjects || String(row.project_scope) !== 'selected') return true;
      const ids = asStringArray(row.project_ids);
      return ids.every(id => allowedTokenProjects.has(id));
    });
    const identity = resolvePersonalIdentityByPrincipal(this.store, auth.actor.principal_id);

    return {
      subscriptions: visible.map(row => formatSubscriptionRow(this.store, row)) as unknown as Json,
      limits: {
        max_subscriptions_per_user: AGENT_EVENT_LIMITS.max_subscriptions_per_user,
        inbox_retention_hours: AGENT_EVENT_LIMITS.inbox_retention_hours,
        max_inbox_items_per_user: this.options.maxInboxItemsPerUser ?? AGENT_EVENT_LIMITS.max_inbox_items_per_user,
        max_connections_per_user: AGENT_EVENT_LIMITS.max_connections_per_user,
      },
      available_events: [...PERSONAL_SUBSCRIPTION_EVENT_TYPES],
      github_identity_bound: Boolean(identity?.github),
    };
  }

  async saveSubscription(auth: AuthenticatedAgentToken, args: Json): Promise<Json> {
    assertCurrent(auth.actor);
    fields(args, [
      'id',
      'expected_revision',
      'name',
      'enabled',
      'project_scope',
      'project_ids',
      'target_token_id',
      'events',
      'personal_filters',
      'filters',
      'filter_script',
    ]);

    const isUpdate = typeof args.id === 'string' && args.id.trim().length > 0;
    const hasFilterScriptField = Object.hasOwn(args, 'filter_script');
    const normalizedFilterScript = hasFilterScriptField ? normalizeOptionalFilterScript(args.filter_script) : undefined;
    if (normalizedFilterScript !== undefined) {
      // Validate QuickJS script syntax outside DB transactions so sandbox execution never holds locks.
      await assertValidAgentFilterScript(normalizedFilterScript, this.options.scriptTimeoutMs);
    }

    if (!isUpdate) {
      const name = text(args.name, AGENT_EVENT_LIMITS.max_name_length);
      const enabled = args.enabled === undefined ? true : Boolean(args.enabled);
      if (args.enabled !== undefined && typeof args.enabled !== 'boolean') {
        fail(400, 'invalid_field', 'enabled');
      }
      const { project_scope, project_ids } = validateProjectScopeAndIds(
        this.store,
        auth,
        args.project_scope,
        args.project_ids,
      );
      const events = validatePersonalEvents(args.events);
      const personal_filters = validatePersonalEventFilters(args.personal_filters);
      const filters = validateFilters(args.filters);
      const filter_script = normalizedFilterScript ?? null;
      const id = randomId();
      const nowMs = this.clock();

      const inserted = await this.store.pg.transaction(async sql => {
        await sql`SELECT id FROM principals WHERE id = ${auth.actor.principal_id} FOR NO KEY UPDATE`;
        const [cnt] = await sql`SELECT count(*)::int AS n FROM agent_event_subscriptions WHERE principal_id = ${auth.actor.principal_id}`;
        if (Number(cnt?.n ?? 0) >= AGENT_EVENT_LIMITS.max_subscriptions_per_user) {
          fail(409, 'agent_event_subscription_limit_reached');
        }
        const target_token_id = await assertValidTargetToken(sql, auth, args.target_token_id, nowMs);
        assertCurrent(auth.actor);
        const [activeBefore] = await sql`SELECT 1 FROM agent_event_subscriptions WHERE enabled = true LIMIT 1`;
        const [maxFeed] = await sql`SELECT COALESCE(MAX(id), 0) AS max_id FROM channel_event_feed`;
        const createdFeedId = Number(maxFeed?.max_id ?? 0);
        if (enabled && !activeBefore && createdFeedId > 0) {
          await advanceEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, createdFeedId, nowMs);
        }
        const [row] = await sql`
          INSERT INTO agent_event_subscriptions (
            id, principal_id, name, enabled, project_scope, project_ids, target_token_id,
            events, personal_filters, filters, filter_script, created_feed_id, revision, created_at, updated_at
          )
          VALUES (
            ${id}, ${auth.actor.principal_id}, ${name}, ${enabled}, ${project_scope},
            ${project_ids}::text[], ${target_token_id}, ${events}::text[],
            ${sql.json(personal_filters as never)}, ${sql.json(filters as never)}, ${filter_script},
            ${createdFeedId}, 1, ${new Date(nowMs)}, ${new Date(nowMs)}
          )
          RETURNING *`;
        this.store.audit(auth.user.id, 'agent_event_subscription.created', id);
        return row!;
      });

      const identity = resolvePersonalIdentityByPrincipal(this.store, auth.actor.principal_id);
      const warnings: Json[] = [];
      if (hasPositivePersonalFilters(personal_filters) && !identity?.github) {
        warnings.push({
          code: 'github_identity_unbound',
          message: 'Your LaunchPad account has no bound GitHub identity yet; personal_filters will not match until you bind GitHub in Personal Settings.',
        });
      }
      return {
        subscription: formatSubscriptionRow(this.store, inserted) as unknown as Json,
        ...(warnings.length ? { warnings } : {}),
      };
    }

    // Update existing subscription with optimistic concurrency control.
    const subId = String(args.id).trim();
    const expectedRevision = args.expected_revision;
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      return fail(400, 'expected_revision_required', 'expected_revision');
    }
    const nowMs = this.clock();

    const updated = await this.store.pg.transaction(async sql => {
      const [existing] = await sql`
        SELECT * FROM agent_event_subscriptions
        WHERE id = ${subId} AND principal_id = ${auth.actor.principal_id}
        FOR UPDATE`;
      if (!existing) return fail(404, 'agent_event_subscription_not_found');
      this.assertCanManageSubscriptionRow(auth, existing);

      const currentRevision = Number(existing.revision);
      if (currentRevision !== expectedRevision) {
        fail(409, 'agent_event_subscription_revision_conflict', 'expected_revision', {
          current_revision: currentRevision,
        });
      }

      const nextName = Object.hasOwn(args, 'name')
        ? text(args.name, AGENT_EVENT_LIMITS.max_name_length)
        : String(existing.name);
      if (Object.hasOwn(args, 'enabled') && typeof args.enabled !== 'boolean') {
        fail(400, 'invalid_field', 'enabled');
      }
      const nextEnabled = Object.hasOwn(args, 'enabled') ? Boolean(args.enabled) : Boolean(existing.enabled);

      const scopeChanged = Object.hasOwn(args, 'project_scope') || Object.hasOwn(args, 'project_ids');
      const { project_scope: nextScope, project_ids: nextProjectIds } = scopeChanged
        ? validateProjectScopeAndIds(
            this.store,
            auth,
            Object.hasOwn(args, 'project_scope') ? args.project_scope : existing.project_scope,
            Object.hasOwn(args, 'project_ids')
              ? args.project_ids
              : (args.project_scope === 'all_accessible' ? [] : asStringArray(existing.project_ids)),
          )
        : {
            project_scope: (String(existing.project_scope) === 'selected' ? 'selected' : 'all_accessible') as AgentEventProjectScope,
            project_ids: asStringArray(existing.project_ids),
          };

      const nextTargetTokenId = Object.hasOwn(args, 'target_token_id')
        ? await assertValidTargetToken(sql, auth, args.target_token_id, nowMs)
        : (existing.target_token_id ? String(existing.target_token_id) : null);

      const nextEvents = Object.hasOwn(args, 'events')
        ? validatePersonalEvents(args.events)
        : (asStringArray(existing.events) as PersonalSubscriptionEventType[]);

      const nextPersonalFilters = Object.hasOwn(args, 'personal_filters')
        ? validatePersonalEventFilters(args.personal_filters)
        : (asJsonObject(existing.personal_filters) as PersonalEventFilters);

      const nextFilters = Object.hasOwn(args, 'filters')
        ? validateFilters(args.filters)
        : (asJsonObject(existing.filters) as ChannelEventFilters);

      const nextFilterScript = hasFilterScriptField
        ? (normalizedFilterScript ?? null)
        : (typeof existing.filter_script === 'string' ? existing.filter_script : null);

      assertCurrent(auth.actor);

      let nextCreatedFeedId = Number(existing.created_feed_id ?? 0);
      if (!existing.enabled && nextEnabled) {
        const [otherActive] = await sql`SELECT 1 FROM agent_event_subscriptions WHERE enabled = true AND id <> ${subId} LIMIT 1`;
        const [maxFeed] = await sql`SELECT COALESCE(MAX(id), 0) AS max_id FROM channel_event_feed`;
        const maxFeedId = Number(maxFeed?.max_id ?? 0);
        nextCreatedFeedId = Math.max(nextCreatedFeedId, maxFeedId);
        if (!otherActive && maxFeedId > 0) {
          await advanceEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, maxFeedId, nowMs);
        }
      }

      const [row] = await sql`
        UPDATE agent_event_subscriptions
        SET
          name = ${nextName},
          enabled = ${nextEnabled},
          project_scope = ${nextScope},
          project_ids = ${nextProjectIds}::text[],
          target_token_id = ${nextTargetTokenId},
          events = ${nextEvents}::text[],
          personal_filters = ${sql.json(nextPersonalFilters as never)},
          filters = ${sql.json(nextFilters as never)},
          filter_script = ${nextFilterScript},
          created_feed_id = ${nextCreatedFeedId},
          revision = revision + 1,
          updated_at = ${new Date(nowMs)}
        WHERE id = ${subId}
        RETURNING *`;
      this.store.audit(auth.user.id, 'agent_event_subscription.updated', subId);
      return row!;
    });

    const personalFilters = asJsonObject(updated.personal_filters) as PersonalEventFilters;
    const identity = resolvePersonalIdentityByPrincipal(this.store, auth.actor.principal_id);
    const warnings: Json[] = [];
    if (hasPositivePersonalFilters(personalFilters) && !identity?.github) {
      warnings.push({
        code: 'github_identity_unbound',
        message: 'Your LaunchPad account has no bound GitHub identity yet; personal_filters will not match until you bind GitHub in Personal Settings.',
      });
    }
    return {
      subscription: formatSubscriptionRow(this.store, updated) as unknown as Json,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async deleteSubscription(auth: AuthenticatedAgentToken, args: Json): Promise<Json> {
    assertCurrent(auth.actor);
    fields(args, ['id']);
    const id = text(args.id, 120);
    await this.store.pg.transaction(async sql => {
      const [existing] = await sql`
        SELECT * FROM agent_event_subscriptions
        WHERE id = ${id} AND principal_id = ${auth.actor.principal_id}
        FOR UPDATE`;
      if (!existing) return fail(404, 'agent_event_subscription_not_found');
      this.assertCanManageSubscriptionRow(auth, existing);
      assertCurrent(auth.actor);
      await sql`DELETE FROM agent_event_subscriptions WHERE id = ${id}`;
      this.store.audit(auth.user.id, 'agent_event_subscription.deleted', id);
    });
    return { deleted: true, id };
  }

  async dryRunSubscription(auth: AuthenticatedAgentToken, args: Json): Promise<Json> {
    assertCurrent(auth.actor);
    fields(args, [
      'subscription_id',
      'project_scope',
      'project_ids',
      'events',
      'personal_filters',
      'filters',
      'filter_script',
      'window_hours',
      'limit',
    ]);

    let baseRow: Row | null = null;
    if (typeof args.subscription_id === 'string' && args.subscription_id.trim()) {
      const [found] = await this.store.pg.sql`
        SELECT * FROM agent_event_subscriptions
        WHERE id = ${args.subscription_id.trim()} AND principal_id = ${auth.actor.principal_id}`;
      if (!found) return fail(404, 'agent_event_subscription_not_found', 'subscription_id');
      this.assertCanManageSubscriptionRow(auth, found);
      baseRow = found;
    }

    const scopeArg = Object.hasOwn(args, 'project_scope') ? args.project_scope : baseRow?.project_scope;
    const idsArg = Object.hasOwn(args, 'project_ids')
      ? args.project_ids
      : (scopeArg === 'all_accessible' ? [] : (baseRow ? asStringArray(baseRow.project_ids) : undefined));
    const { project_scope, project_ids } = validateProjectScopeAndIds(this.store, auth, scopeArg, idsArg);

    const events = Object.hasOwn(args, 'events')
      ? validatePersonalEvents(args.events)
      : baseRow
        ? validatePersonalEvents(asStringArray(baseRow.events))
        : fail(400, 'agent_event_types_required', 'events');

    const personal_filters = Object.hasOwn(args, 'personal_filters')
      ? validatePersonalEventFilters(args.personal_filters)
      : baseRow
        ? (asJsonObject(baseRow.personal_filters) as PersonalEventFilters)
        : {};

    const filters = Object.hasOwn(args, 'filters')
      ? validateFilters(args.filters)
      : baseRow
        ? (asJsonObject(baseRow.filters) as ChannelEventFilters)
        : {};

    const filter_script = Object.hasOwn(args, 'filter_script')
      ? normalizeOptionalFilterScript(args.filter_script)
      : (baseRow && typeof baseRow.filter_script === 'string' ? baseRow.filter_script : null);

    await assertValidAgentFilterScript(filter_script, this.options.scriptTimeoutMs);

    const windowHours = args.window_hours === undefined
      ? AGENT_EVENT_LIMITS.dry_run_default_window_hours
      : Number(args.window_hours);
    if (!Number.isSafeInteger(windowHours) || windowHours < 1 || windowHours > AGENT_EVENT_LIMITS.dry_run_max_window_hours) {
      fail(400, 'invalid_field', 'window_hours');
    }
    const sampleLimit = args.limit === undefined
      ? AGENT_EVENT_LIMITS.dry_run_default_limit
      : Number(args.limit);
    if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > AGENT_EVENT_LIMITS.dry_run_max_limit) {
      fail(400, 'invalid_field', 'limit');
    }

    const allowedRepos = liveAllowedEventRepositories(this.store, auth);
    const targetRepoIds = project_scope === 'all_accessible'
      ? allowedRepos
      : project_ids.filter(id => allowedRepos.includes(id));

    const identity = resolvePersonalIdentityByPrincipal(this.store, auth.actor.principal_id);
    const warnings: Json[] = [];
    if (hasPositivePersonalFilters(personal_filters) && !identity?.github) {
      warnings.push({
        code: 'github_identity_unbound',
        message: 'No active GitHub identity is bound to your account; personal_filters conditions will evaluate to non-match.',
      });
    }

    const scriptDependencies = filter_script ? detectScriptDataDependencies(filter_script) : [];
    const stageCounts: Record<PersonalMatchStage, number> = {
      events: 0,
      exclude_self: 0,
      filters: 0,
      personal_filters: 0,
      script: 0,
      matched: 0,
    };
    const scriptCounts: Record<EventFilterDecision, number> = {
      match: 0,
      ignore: 0,
      unknown: 0,
      error: 0,
    };

    if (!targetRepoIds.length) {
      return {
        window_hours: windowHours,
        scanned_events: 0,
        truncated: false,
        matched_count: 0,
        stage_counts: stageCounts,
        ...(filter_script ? { script_counts: scriptCounts, script_dependencies: scriptDependencies } : {}),
        github_identity_bound: Boolean(identity?.github),
        warnings,
        sample_matches: [],
      };
    }

    const nowMs = this.clock();
    const sinceMs = nowMs - windowHours * 3600_000;
    const scanLimit = AGENT_EVENT_LIMITS.dry_run_scan_limit;
    const rawRows = await this.store.pg.sql`
      SELECT id, event_key, project_id, event_type, dedup_key, incident, payload, created_at
      FROM channel_event_feed
      WHERE project_id = ANY(${targetRepoIds}::text[])
        AND event_type = ANY(${events}::text[])
        AND created_at >= ${sinceMs}
      ORDER BY created_at DESC, id DESC
      LIMIT ${scanLimit + 1}`;
    const truncatedByScan = rawRows.length > scanLimit;
    const feedRows = (truncatedByScan ? rawRows.slice(0, scanLimit) : rawRows).reverse();

    const budgetDeadline = Date.now() + EVENT_FILTER_LIMITS.dry_run_total_budget_ms;
    let truncatedByBudget = false;
    let scanned = 0;
    let codeownersFetches = 0;
    const matches: Json[] = [];

    const boundedResolver: PersonalCodeownersResolver | undefined = this.options.codeownersResolver
      ? this.options.codeownersResolver
      : undefined;

    for (const rawRow of feedRows) {
      if (Date.now() >= budgetDeadline) {
        truncatedByBudget = true;
        break;
      }
      assertCurrent(auth.actor);
      scanned++;
      const parsed = readEventFeedRow(rawRow);
      const repoName = String(
        parsed.payload.repository
        ?? this.store.directory.project(parsed.project_id)?.full_name
        ?? parsed.project_id,
      );

      // Cap lazy CODEOWNERS network lookups during dry-run so historical previews stay fast and bounded.
      const effectivePf = personal_filters.codeowner_me && codeownersFetches >= AGENT_EVENT_LIMITS.dry_run_max_codeowners_fetches
        ? { ...personal_filters, codeowner_me: undefined }
        : personal_filters;
      if (personal_filters.codeowner_me && !effectivePf.codeowner_me && !warnings.some(w => w.code === 'codeowners_dry_run_capped')) {
        warnings.push({
          code: 'codeowners_dry_run_capped',
          message: `CODEOWNERS lookups in dry-run are capped at ${AGENT_EVENT_LIMITS.dry_run_max_codeowners_fetches} PRs to keep previews bounded.`,
        });
      }

      const res = await evaluatePersonalEventMatch(
        this.store,
        auth.actor.principal_id,
        { events, personal_filters: effectivePf, filters, filter_script },
        {
          project_id: parsed.project_id,
          repository: repoName,
          event_type: parsed.event_type,
          dedup_key: parsed.dedup_key,
          created_at: parsed.created_at,
          payload: parsed.payload,
        },
        {
          githubUrl: this.options.githubUrl,
          scriptTimeoutMs: this.options.scriptTimeoutMs,
          scriptNonMatchPolicy: 'fail_closed',
          codeownersResolver: boundedResolver,
        },
      );
      if (effectivePf.codeowner_me && (res.match_reasons.includes('codeowner_me') || res.stage === 'personal_filters')) {
        codeownersFetches++;
      }

      stageCounts[res.stage]++;
      if (res.script_result) {
        scriptCounts[res.script_result.decision]++;
      }

      if (res.matched) {
        matches.push({
          event_key: String(rawRow.event_key),
          event_type: parsed.event_type,
          project_id: parsed.project_id,
          repository: repoName,
          dedup_key: parsed.dedup_key,
          occurred_at: new Date(parsed.created_at).toISOString(),
          match_reasons: res.match_reasons,
          title: parsed.payload.title ?? parsed.payload.display_title ?? parsed.payload.workflow_run_name ?? parsed.payload.tag_name ?? null,
          html_url: parsed.payload.html_url ?? parsed.payload.console_url ?? null,
          ...(res.script_result
            ? {
                script_result: {
                  decision: res.script_result.decision,
                  reason: res.script_result.reason,
                  tags: res.script_result.tags,
                  duration_ms: res.script_result.duration_ms,
                },
              }
            : {}),
        });
      }
    }

    if (truncatedByBudget) {
      warnings.push({
        code: 'dry_run_budget_truncated',
        message: 'Dry-run reached its evaluation time budget; results reflect the scanned subset.',
      });
    }

    return {
      window_hours: windowHours,
      scanned_events: scanned,
      truncated: truncatedByScan || truncatedByBudget,
      matched_count: matches.length,
      stage_counts: stageCounts,
      ...(filter_script ? { script_counts: scriptCounts, script_dependencies: scriptDependencies } : {}),
      github_identity_bound: Boolean(identity?.github),
      warnings,
      sample_matches: matches.slice(-sampleLimit).reverse(),
    };
  }

  /**
   * Resolves stream / inbox filter parameters (`consumer_key`, `subscription_id`, `repoIds`,
   * stored cursor `last_acked_seq`, `effectiveAfterSeq`) while enforcing live permissions.
   */
  async resolveConsumerScope(
    auth: AuthenticatedAgentToken,
    params: {
      consumer_id?: unknown;
      after_seq?: unknown;
      project?: unknown;
      subscription_id?: unknown;
    },
  ): Promise<{
    consumerKey: string;
    lastAckedSeq: number;
    effectiveAfterSeq: number;
    repoIds: string[];
    subscriptionId: string | null;
  }> {
    const allowedRepos = liveAllowedEventRepositories(this.store, auth);
    const consumerKey = resolveAgentEventConsumerKey(auth.token.id, params.consumer_id);

    let repoIds = allowedRepos;
    if (params.project !== undefined && params.project !== null && params.project !== '') {
      const resolved = resolveAgentEventProject(this.store, auth, params.project, 'project');
      repoIds = [resolved];
    }

    let subscriptionId: string | null = null;
    if (params.subscription_id !== undefined && params.subscription_id !== null && params.subscription_id !== '') {
      const subId = text(params.subscription_id, 120);
      const [sub] = await this.store.pg.sql`
        SELECT id, principal_id, target_token_id, project_scope, project_ids
        FROM agent_event_subscriptions
        WHERE id = ${subId} AND principal_id = ${auth.actor.principal_id}`;
      if (!sub || (sub.target_token_id && String(sub.target_token_id) !== auth.token.id)) {
        return fail(404, 'agent_event_subscription_not_found', 'subscription_id');
      }
      subscriptionId = String(sub.id);
    }

    const [cursorRow] = await this.store.pg.sql`
      SELECT last_acked_seq
      FROM agent_event_cursors
      WHERE principal_id = ${auth.actor.principal_id} AND consumer_key = ${consumerKey}`;
    const lastAckedSeq = Number(cursorRow?.last_acked_seq ?? 0);

    let effectiveAfterSeq = lastAckedSeq;
    if (params.after_seq !== undefined && params.after_seq !== null && params.after_seq !== '') {
      const val = typeof params.after_seq === 'number' ? params.after_seq : Number(params.after_seq);
      if (!Number.isSafeInteger(val) || val < 0) {
        return fail(400, 'invalid_after_seq', 'after_seq');
      }
      effectiveAfterSeq = val;
    }

    return { consumerKey, lastAckedSeq, effectiveAfterSeq, repoIds, subscriptionId };
  }

  /** Computes exact per-visibility-scope `latest_seq` and `expired_gap` for inbox & WS/SSE `hello`. */
  private async computeVisibilityWatermarks(
    auth: AuthenticatedAgentToken,
    repoIds: string[],
    subscriptionId: string | null,
    effectiveAfterSeq: number,
    sinceDate: Date | null,
    nowDate: Date,
  ): Promise<{ latestSeq: number; expiredGap: boolean }> {
    if (!repoIds.length) {
      return { latestSeq: 0, expiredGap: false };
    }
    const tokenKeys = ['', auth.token.id];
    const [summary] = await this.store.pg.sql`
      SELECT
        COALESCE((
          SELECT MAX(seq)
          FROM agent_event_inbox
          WHERE principal_id = ${auth.actor.principal_id}
            AND (target_token_id IS NULL OR target_token_id = ${auth.token.id})
            AND repository_id = ANY(${repoIds}::text[])
            AND (${subscriptionId}::text IS NULL OR subscription_id = ${subscriptionId})
            AND expires_at > ${nowDate}
            AND (${sinceDate}::timestamptz IS NULL OR created_at >= ${sinceDate})
        ), 0) AS max_live_seq,
        COALESCE((
          SELECT MAX(seq)
          FROM agent_event_inbox
          WHERE principal_id = ${auth.actor.principal_id}
            AND (target_token_id IS NULL OR target_token_id = ${auth.token.id})
            AND repository_id = ANY(${repoIds}::text[])
            AND (${subscriptionId}::text IS NULL OR subscription_id = ${subscriptionId})
            AND expires_at <= ${nowDate}
            AND (${sinceDate}::timestamptz IS NULL OR created_at >= ${sinceDate})
        ), 0) AS max_expired_live_seq,
        COALESCE((
          SELECT MAX(max_pruned_seq)
          FROM agent_event_inbox_watermarks
          WHERE principal_id = ${auth.actor.principal_id}
            AND target_token_key = ANY(${tokenKeys}::text[])
            AND repository_id = ANY(${repoIds}::text[])
            AND (${subscriptionId}::text IS NULL OR subscription_id = ${subscriptionId})
            AND (${sinceDate}::timestamptz IS NULL OR max_pruned_created_at >= ${sinceDate})
        ), 0) AS max_pruned_seq`;

    const maxLiveSeq = Number(summary?.max_live_seq ?? 0);
    const maxExpiredLiveSeq = Number(summary?.max_expired_live_seq ?? 0);
    const maxPrunedSeq = Number(summary?.max_pruned_seq ?? 0);
    const expiredGap = maxExpiredLiveSeq > effectiveAfterSeq || maxPrunedSeq > effectiveAfterSeq;
    const latestSeq = Math.max(maxLiveSeq, maxExpiredLiveSeq, maxPrunedSeq);
    return { latestSeq, expiredGap };
  }

  async getStreamInitialState(
    auth: AuthenticatedAgentToken,
    params: {
      consumer_id?: unknown;
      after_seq?: unknown;
      project?: unknown;
      subscription_id?: unknown;
    },
  ): Promise<{
    state: AgentEventStreamInitState;
    subscriptionId: string | null;
    projectId: string | null;
  }> {
    const scope = await this.resolveConsumerScope(auth, params);
    const nowDate = new Date(this.clock());
    const { latestSeq, expiredGap } = await this.computeVisibilityWatermarks(
      auth,
      scope.repoIds,
      scope.subscriptionId,
      scope.effectiveAfterSeq,
      null,
      nowDate,
    );
    assertCurrent(auth.actor);
    const projectId = params.project !== undefined && params.project !== null && params.project !== ''
      ? scope.repoIds[0] ?? null
      : null;
    return {
      state: {
        consumer_key: scope.consumerKey,
        cursor_seq: scope.effectiveAfterSeq,
        last_acked_seq: scope.lastAckedSeq,
        latest_seq: latestSeq,
        retention_hours: AGENT_EVENT_LIMITS.inbox_retention_hours,
        expired_gap: expiredGap,
      },
      subscriptionId: scope.subscriptionId,
      projectId,
    };
  }

  /** Fetches the next batch of live unexpired visible inbox items strictly after `afterSeq`. */
  async fetchInboxBatch(
    auth: AuthenticatedAgentToken,
    params: {
      afterSeq: number;
      projectId?: string | null;
      subscriptionId?: string | null;
      sinceDate?: Date | null;
      limit: number;
    },
  ): Promise<{ items: AgentEventInboxItem[]; hasMore: boolean }> {
    const allowedRepos = liveAllowedEventRepositories(this.store, auth);
    const repoIds = params.projectId
      ? (allowedRepos.includes(params.projectId) ? [params.projectId] : [])
      : allowedRepos;
    if (!repoIds.length) {
      return { items: [], hasMore: false };
    }
    const nowDate = new Date(this.clock());
    const rows = await this.store.pg.sql`
      SELECT i.*, s.name AS subscription_name
      FROM agent_event_inbox i
      LEFT JOIN agent_event_subscriptions s ON s.id = i.subscription_id
      WHERE i.principal_id = ${auth.actor.principal_id}
        AND i.seq > ${params.afterSeq}
        AND i.expires_at > ${nowDate}
        AND (i.target_token_id IS NULL OR i.target_token_id = ${auth.token.id})
        AND i.repository_id = ANY(${repoIds}::text[])
        AND (${params.subscriptionId ?? null}::text IS NULL OR i.subscription_id = ${params.subscriptionId ?? null})
        AND (${params.sinceDate ?? null}::timestamptz IS NULL OR i.created_at >= ${params.sinceDate ?? null})
      ORDER BY i.seq ASC
      LIMIT ${params.limit + 1}`;
    // Re-check live authority after DB read before exposing rows.
    const postAllowed = new Set(liveAllowedEventRepositories(this.store, auth));
    const filtered = rows.filter(row => postAllowed.has(String(row.repository_id)));
    const hasMore = filtered.length > params.limit;
    const page = hasMore ? filtered.slice(0, params.limit) : filtered;
    return {
      items: page.map(row => formatInboxRow(this.store, row)),
      hasMore,
    };
  }

  async readInbox(auth: AuthenticatedAgentToken, args: Json = {}): Promise<AgentEventInboxQueryResult> {
    assertCurrent(auth.actor);
    fields(args, ['consumer_id', 'after_seq', 'since', 'project', 'subscription_id', 'limit']);

    const limit = args.limit === undefined ? AGENT_EVENT_LIMITS.default_inbox_limit : Number(args.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > AGENT_EVENT_LIMITS.max_inbox_limit) {
      fail(400, 'invalid_limit', 'limit');
    }

    const sinceDate = parseAgentEventSince(args.since);
    const scope = await this.resolveConsumerScope(auth, args);
    const nowDate = new Date(this.clock());

    const { latestSeq, expiredGap } = await this.computeVisibilityWatermarks(
      auth,
      scope.repoIds,
      scope.subscriptionId,
      scope.effectiveAfterSeq,
      sinceDate,
      nowDate,
    );

    const projectId = args.project !== undefined && args.project !== null && args.project !== ''
      ? scope.repoIds[0] ?? null
      : null;
    const { items, hasMore } = await this.fetchInboxBatch(auth, {
      afterSeq: scope.effectiveAfterSeq,
      projectId,
      subscriptionId: scope.subscriptionId,
      sinceDate,
      limit,
    });

    const nextSeq = items.length > 0
      ? items[items.length - 1]!.seq
      : (expiredGap ? Math.max(scope.effectiveAfterSeq, latestSeq) : scope.effectiveAfterSeq);

    return {
      consumer_key: scope.consumerKey,
      cursor_seq: scope.effectiveAfterSeq,
      last_acked_seq: scope.lastAckedSeq,
      items,
      next_seq: nextSeq,
      latest_seq: Math.max(latestSeq, items.length ? items[items.length - 1]!.seq : 0),
      has_more: hasMore,
      retention_hours: AGENT_EVENT_LIMITS.inbox_retention_hours,
      expired_gap: expiredGap,
    };
  }

  async ackCursor(auth: AuthenticatedAgentToken, args: Json): Promise<AgentEventAckResult> {
    assertCurrent(auth.actor);
    fields(args, ['consumer_id', 'seq']);
    const seq = args.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      return fail(400, 'invalid_ack_seq', 'seq');
    }
    const consumerKey = resolveAgentEventConsumerKey(auth.token.id, args.consumer_id);
    const allowedRepos = liveAllowedEventRepositories(this.store, auth);
    const tokenKeys = ['', auth.token.id];
    const nowDate = new Date(this.clock());

    return await this.store.pg.transaction(async sql => {
      const [bounds] = await sql`
        SELECT
          GREATEST(
            COALESCE((
              SELECT MAX(seq)
              FROM agent_event_inbox
              WHERE principal_id = ${auth.actor.principal_id}
                AND (target_token_id IS NULL OR target_token_id = ${auth.token.id})
                AND repository_id = ANY(${allowedRepos}::text[])
            ), 0),
            COALESCE((
              SELECT MAX(max_pruned_seq)
              FROM agent_event_inbox_watermarks
              WHERE principal_id = ${auth.actor.principal_id}
                AND target_token_key = ANY(${tokenKeys}::text[])
                AND repository_id = ANY(${allowedRepos}::text[])
            ), 0),
            COALESCE((
              SELECT last_acked_seq
              FROM agent_event_cursors
              WHERE principal_id = ${auth.actor.principal_id}
                AND consumer_key = ${consumerKey}
            ), 0)
          ) AS max_ackable_seq,
          COALESCE((
            SELECT last_acked_seq
            FROM agent_event_cursors
            WHERE principal_id = ${auth.actor.principal_id}
              AND consumer_key = ${consumerKey}
          ), 0) AS prev_acked_seq`;

      const maxAckableSeq = Number(bounds?.max_ackable_seq ?? 0);
      const prevAckedSeq = Number(bounds?.prev_acked_seq ?? 0);
      if (seq > maxAckableSeq) {
        fail(400, 'agent_event_ack_out_of_range', 'seq', {
          max_ackable_seq: maxAckableSeq,
        });
      }
      assertCurrent(auth.actor);

      const [row] = await sql`
        INSERT INTO agent_event_cursors (principal_id, consumer_key, last_acked_seq, updated_at)
        VALUES (${auth.actor.principal_id}, ${consumerKey}, ${seq}, ${nowDate})
        ON CONFLICT (principal_id, consumer_key) DO UPDATE SET
          last_acked_seq = GREATEST(agent_event_cursors.last_acked_seq, EXCLUDED.last_acked_seq),
          updated_at = CASE
            WHEN EXCLUDED.last_acked_seq > agent_event_cursors.last_acked_seq THEN EXCLUDED.updated_at
            ELSE agent_event_cursors.updated_at
          END
        RETURNING last_acked_seq, updated_at`;

      const lastAckedSeq = Number(row?.last_acked_seq ?? prevAckedSeq);
      return {
        consumer_key: consumerKey,
        requested_seq: seq,
        last_acked_seq: lastAckedSeq,
        advanced: lastAckedSeq > prevAckedSeq,
        updated_at: toIso(row?.updated_at ?? nowDate),
      };
    });
  }
}
