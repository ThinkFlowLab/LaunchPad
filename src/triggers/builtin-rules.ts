import { createHash } from 'node:crypto';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';
import { advanceActionsGeneration } from '../actions/storage.js';
import { ownerTenant } from '../identity/records.js';
import { lockProjectConfiguration, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import type { GithubPermissionGrant, GithubWriteGrantTier } from '../projects/permission-grant.js';
import {
  BUILTIN_AUTOMATION_RULE_KEYS,
  DISPATCH_AUTOMATION_EVENT_TYPES,
  EVENT_TRIGGER_LIMITS,
  EVENT_TRIGGER_TYPES,
  type AutomationRuleEventType,
  type BuiltinAutomationRuleKey,
  type DispatchRuleAction,
  type EventTriggerActionMode,
  type EventTriggerSpec,
  type EventTriggerType,
} from './types.js';
import { builtinRules, normalizeSavedRule, type StandingRule } from '../dispatch/rules.js';

export interface BuiltinAutomationRuleDef {
  key: BuiltinAutomationRuleKey;
  name: string;
  event: AutomationRuleEventType;
  priority: number;
  action_mode: EventTriggerActionMode;
  dispatch_action: DispatchRuleAction | null;
  standing_rule_id: string | null;
  permissions: GithubPermissionGrant;
  writes: string[];
  reason: string;
  policy_column:
    | 'review_issues'
    | 'review_pull_requests'
    | 'review_pr_updates'
    | 'review_issue_updates'
    | 'review_pr_discussion'
    | 'actions_failures_enabled';
  event_filter_key:
    | 'issue.opened'
    | 'pull_request.opened'
    | 'pull_request.synchronize'
    | 'issue.updated'
    | 'pull_request.updated'
    | 'actions.run_failed';
}

export const BUILTIN_AUTOMATION_RULE_DEFS: readonly BuiltinAutomationRuleDef[] = [
  {
    key: 'issue-opened',
    name: '内置：新 Issue 自动检视',
    event: 'issue.opened',
    priority: 500,
    action_mode: 'task',
    dispatch_action: 'create',
    standing_rule_id: 'issue-opened',
    permissions: { github_write_tier: 'none', capabilities: ['review'] },
    writes: ['review'],
    reason: '常设规则：新 Issue 交由 Manager 团队检视。',
    policy_column: 'review_issues',
    event_filter_key: 'issue.opened',
  },
  {
    key: 'pull-request-opened',
    name: '内置：新 PR 自动检视',
    event: 'pull_request.opened',
    priority: 510,
    action_mode: 'task',
    dispatch_action: 'continue_or_create',
    standing_rule_id: 'pull-request-opened',
    permissions: { github_write_tier: 'none', capabilities: ['review'] },
    writes: ['review'],
    reason: '常设规则：PR 打开或转为 Ready 时续接已有检视，否则交由 Manager 团队检视当前 head。',
    policy_column: 'review_pull_requests',
    event_filter_key: 'pull_request.opened',
  },
  {
    key: 'pull-request-push',
    name: '内置：PR 推送新提交续接或检视',
    event: 'pull_request.synchronize',
    priority: 520,
    action_mode: 'task',
    dispatch_action: 'continue_or_create',
    standing_rule_id: 'pull-request-push',
    permissions: { github_write_tier: 'none', capabilities: ['review'] },
    writes: ['review'],
    reason: '常设规则：新提交并入进行中的 PR 检视，否则交由 Manager 团队检视当前 head。',
    policy_column: 'review_pr_updates',
    event_filter_key: 'pull_request.synchronize',
  },
  {
    key: 'issue-update',
    name: '内置：Issue 更新并入活跃任务',
    event: 'issue.updated',
    priority: 530,
    action_mode: 'task',
    dispatch_action: 'continue_active',
    standing_rule_id: 'issue-update',
    permissions: { github_write_tier: 'none', capabilities: [] },
    writes: [],
    reason: '常设规则：更新并入还在进行的 Issue 任务。',
    policy_column: 'review_issue_updates',
    event_filter_key: 'issue.updated',
  },
  {
    key: 'pull-request-update',
    name: '内置：PR 讨论更新并入活跃任务',
    event: 'pull_request.updated',
    priority: 540,
    action_mode: 'task',
    dispatch_action: 'continue_active',
    standing_rule_id: 'pull-request-update',
    permissions: { github_write_tier: 'none', capabilities: [] },
    writes: [],
    reason: '常设规则：更新并入还在进行的 PR 任务。',
    policy_column: 'review_pr_discussion',
    event_filter_key: 'pull_request.updated',
  },
  {
    key: 'actions-run-failed',
    name: '内置：默认分支/标签 Actions 失败排查',
    event: 'actions.run_failed',
    priority: 550,
    action_mode: 'dispatch_ai',
    dispatch_action: null,
    standing_rule_id: null,
    permissions: { github_write_tier: 'issue', capabilities: ['actions_rerun'] },
    writes: ['actions_rerun', 'github'],
    reason: '默认分支与版本标签 Actions 失败统一排查（配合 10 分钟补扫器）。',
    policy_column: 'actions_failures_enabled',
    event_filter_key: 'actions.run_failed',
  },
] as const;

export const BUILTIN_RULE_BY_KEY = new Map<BuiltinAutomationRuleKey, BuiltinAutomationRuleDef>(
  BUILTIN_AUTOMATION_RULE_DEFS.map(def => [def.key, def]),
);

const BUILTIN_STANDING_KEYS = new Set<string>([
  'issue-opened',
  'pull-request-opened',
  'pull-request-push',
  'issue-update',
  'pull-request-update',
]);

const DISPATCH_EVENT_SET = new Set<string>(DISPATCH_AUTOMATION_EVENT_TYPES);
const WEBHOOK_TRIGGER_EVENT_SET = new Set<string>(EVENT_TRIGGER_TYPES);

export function isDispatchAutomationEvent(eventType: string): boolean {
  return DISPATCH_EVENT_SET.has(eventType);
}

export function isWebhookTriggerEvent(eventType: string): eventType is EventTriggerType {
  return WEBHOOK_TRIGGER_EVENT_SET.has(eventType);
}

export function builtinRuleRowId(projectId: string, key: BuiltinAutomationRuleKey): string {
  const hash = createHash('sha256').update(`${projectId}:${key}`).digest('hex').slice(0, 16);
  return `rule_bi_${hash}`;
}

export function migratedStandingRuleRowId(projectId: string, standingRuleId: string): string {
  const hash = createHash('sha256').update(`${projectId}:${standingRuleId}`).digest('hex').slice(0, 16);
  return `rule_ms_${hash}`;
}

function parseJsonObject(raw: unknown): Record<string, any> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function policySwitchEnabled(policy: Row | undefined, def: BuiltinAutomationRuleDef): boolean {
  if (!policy) {
    return def.key !== 'actions-run-failed';
  }
  const evFilters = parseJsonObject(policy.event_filters);
  if (def.key === 'issue-opened') return Boolean(policy.review_issues);
  if (def.key === 'pull-request-opened') return Boolean(policy.review_pull_requests);
  if (def.key === 'pull-request-push') return Boolean(policy.review_pr_updates);
  if (def.key === 'issue-update') {
    return typeof evFilters['issue.updated'] === 'boolean'
      ? evFilters['issue.updated']
      : Boolean(policy.review_issues) && Boolean(policy.review_issue_updates);
  }
  if (def.key === 'pull-request-update') {
    return typeof evFilters['pull_request.updated'] === 'boolean'
      ? evFilters['pull_request.updated']
      : Boolean(policy.review_pull_requests) && Boolean(policy.review_pr_discussion);
  }
  if (def.key === 'actions-run-failed') return Boolean(policy.actions_failures_enabled);
  return true;
}

function defaultBuiltinSpec(def: BuiltinAutomationRuleDef, enabled: boolean): EventTriggerSpec {
  return {
    name: def.name,
    enabled,
    event: def.event,
    action_mode: def.action_mode,
    ...(def.dispatch_action ? { dispatch_action: def.dispatch_action } : {}),
    ...(def.writes.length && def.dispatch_action ? { writes: [...def.writes] } : {}),
    permissions: {
      github_write_tier: def.permissions.github_write_tier,
      capabilities: [...def.permissions.capabilities],
    },
    priority: def.priority,
    stop_on_match: true,
    reason: def.reason,
    actor_id: 'system',
    owner_id: 'system',
    maintainer_id: 'system',
    filters: {},
    guardrails: {
      exclude_bot_dispatched: true,
      cooldown_ms: 0,
      max_runs_per_day: EVENT_TRIGGER_LIMITS.max_runs_per_day_cap,
      concurrency: EVENT_TRIGGER_LIMITS.max_concurrency,
      overlap_policy: 'queue',
    },
  };
}

function standingRuleToSpec(rule: StandingRule, revision: number, priority: number): {
  actionMode: EventTriggerActionMode;
  tier: GithubWriteGrantTier;
  spec: EventTriggerSpec;
  state: 'active' | 'paused';
} {
  const creates = rule.action === 'create' || rule.action === 'continue_or_create';
  const actionMode: EventTriggerActionMode = rule.action === 'ignore' ? 'ignore' : 'task';
  const writes = creates ? (rule.writes ?? (rule.role === 'reviewer' ? ['review'] : [])) : [];
  const tier: GithubWriteGrantTier = actionMode === 'task' && writes.includes('github') ? 'issue' : 'none';
  const capabilities = actionMode === 'task'
    ? (['review', 'actions_rerun'] as const).filter(c => writes.includes(c))
    : [];
  const enabled = rule.enabled !== false;
  const spec: EventTriggerSpec = {
    name: BUILTIN_STANDING_KEYS.has(rule.id) ? (BUILTIN_RULE_BY_KEY.get(rule.id as BuiltinAutomationRuleKey)?.name ?? rule.id) : rule.id,
    enabled,
    event: rule.event as AutomationRuleEventType,
    action_mode: actionMode,
    dispatch_action: rule.action,
    ...(creates && rule.role ? { role: rule.role } : {}),
    ...(creates ? { writes: [...writes] } : {}),
    permissions: { github_write_tier: tier, capabilities: [...capabilities] },
    priority,
    stop_on_match: true,
    reason: rule.reason,
    standing_revision: revision,
    standing_bypass: false,
    actor_id: 'system',
    owner_id: 'system',
    maintainer_id: 'system',
    filters: {
      ...(rule.when?.labels_any?.length ? { labels_any: [...rule.when.labels_any] } : {}),
      ...(rule.when?.labels_none?.length ? { labels_none: [...rule.when.labels_none] } : {}),
    },
    guardrails: {
      exclude_bot_dispatched: true,
      cooldown_ms: 0,
      max_runs_per_day: EVENT_TRIGGER_LIMITS.max_runs_per_day_cap,
      concurrency: EVENT_TRIGGER_LIMITS.max_concurrency,
      overlap_policy: 'queue',
    },
  };
  return {
    actionMode,
    tier,
    spec,
    state: enabled ? 'active' : 'paused',
  };
}

/**
 * Ensures all 6 preset built-in automation rules exist in `project_event_triggers` for `projectId`,
 * projected from live `policies` (and migrating any un-synced `manager_rules` snapshot).
 * Fast no-op when all 6 built-in rows are already materialized.
 */
async function resolveProjectTenantId(store: Store, q: Queryable, projectId: string): Promise<string | null> {
  const dirTenant = store.directory.project(projectId)?.tenant_id;
  if (dirTenant) return dirTenant;
  const [repo] = await q`SELECT id, tenant_id, owner_id FROM repositories WHERE id = ${projectId}`;
  if (!repo) return null;
  if (typeof repo.tenant_id === 'string' && repo.tenant_id.trim()) return repo.tenant_id.trim();
  const ownerId = String(repo.owner_id || '').trim();
  return (ownerId ? ownerTenant(ownerId) : null) ?? (ownerId || 'default');
}

export async function ensureBuiltinAutomationRules(
  store: Store,
  projectId: string,
  options: { sql?: Queryable; policy?: Row; nowMs?: number } = {},
): Promise<void> {
  const q = options.sql ?? store.pg.sql;
  const existing = await q`
    SELECT builtin_key
      FROM project_event_triggers
     WHERE project_id = ${projectId}
       AND builtin_key IS NOT NULL
       AND state <> 'deleted'
  `;
  if (existing.length >= BUILTIN_AUTOMATION_RULE_KEYS.length) return;

  const tenantId = await resolveProjectTenantId(store, q, projectId);
  if (!tenantId) return;
  const policy = options.policy ?? await readPolicy(store, projectId);
  const nowMs = options.nowMs ?? Date.now();
  const present = new Set(existing.map(r => String(r.builtin_key)));

  for (const def of BUILTIN_AUTOMATION_RULE_DEFS) {
    if (present.has(def.key)) continue;
    const enabled = policySwitchEnabled(policy, def);
    const spec = defaultBuiltinSpec(def, enabled);
    const id = builtinRuleRowId(projectId, def.key);
    await q`
      INSERT INTO project_event_triggers (
        id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
        script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
        standing_rule_id, stop_on_match,
        creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
        grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
      ) VALUES (
        ${id}, ${tenantId}, ${projectId}, ${def.name}, ${def.event}, ${def.action_mode},
        ${def.permissions.github_write_tier}, 0, 'auto_apply', ${def.priority}, 'builtin',
        ${def.key}, ${def.standing_rule_id}, true,
        'system', 'system', 'system', 'system', NULL, 0, '{}',
        ${JSON.stringify(spec)}, 1, ${enabled ? 'active' : 'paused'},
        ${enabled ? null : 'policy_disabled'}, NULL, ${nowMs}, ${nowMs}
      )
      ON CONFLICT DO NOTHING
    `;
  }

  // If this repository already had saved `manager_rules` before builtins materialized (e.g. seeded directly in a test),
  // mirror the latest snapshot into the unified table once.
  const [latestMr] = await q`
    SELECT revision, rules
      FROM manager_rules
     WHERE repository_id = ${projectId}
     ORDER BY revision DESC
     LIMIT 1
  `;
  if (latestMr) {
    try {
      const parsed = JSON.parse(String(latestMr.rules));
      if (Array.isArray(parsed)) {
        const normalized = parsed.map(normalizeSavedRule).filter((r): r is StandingRule => Boolean(r));
        await syncStandingRulesToUnifiedRules(store, q, projectId, normalized, Number(latestMr.revision), nowMs, {
          skipInvalidate: true,
        });
      }
    } catch { /* ignore unparseable legacy JSON */ }
  }
}

/**
 * Projects legacy `policies` switch changes (`review_*` and `actions_failures_enabled`) onto the 6 preset
 * built-in automation rules inside the caller's configuration transaction, and expires stale pending suggestions.
 */
export async function syncPolicySwitchesToBuiltinRules(
  store: Store,
  sql: Queryable,
  projectId: string,
  policy: Row,
  nowMs = Date.now(),
  explicitKeys?: Iterable<string>,
): Promise<void> {
  await ensureBuiltinAutomationRules(store, projectId, { sql, policy, nowMs });
  const explicit = explicitKeys ? new Set(explicitKeys) : null;
  for (const def of BUILTIN_AUTOMATION_RULE_DEFS) {
    const enabled = policySwitchEnabled(policy, def);
    const [row] = await sql`
      SELECT id, spec, state
        FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND builtin_key = ${def.key}
         AND state <> 'deleted'
       LIMIT 1
    `;
    if (!row) continue;
    const spec = parseJsonObject(row.spec);
    const nextState = enabled ? 'active' : 'paused';
    const currentEnabled = String(row.state) === 'active' && spec.enabled !== false;
    const explicitlyToggled = Boolean(explicit && (explicit.has(def.policy_column) || explicit.has(def.event_filter_key)));
    const shouldClearBypass = enabled && spec.standing_bypass === true && (!currentEnabled || explicitlyToggled);
    if (currentEnabled === enabled && String(row.state) === nextState && !shouldClearBypass) continue;
    spec.enabled = enabled;
    if (shouldClearBypass) spec.standing_bypass = false;
    await sql`
      UPDATE project_event_triggers
         SET state = ${nextState},
             reason = ${enabled ? null : 'policy_disabled'},
             spec = ${JSON.stringify(spec)},
             revision = revision + 1,
             updated_at = ${nowMs}
       WHERE id = ${String(row.id)}
    `;
  }
  await invalidateProjectRuleSuggestions(store, projectId, 'policy_updated', { sql, nowMs });
  await store.notifications.notify('dispatch', 'rules');
}

/**
 * Projects a built-in automation rule toggle back onto the legacy `policies` switch column
 * (and activates Actions failure scanning when `actions-run-failed` turns on).
 * Must be called inside a PostgreSQL transaction.
 */
export async function projectBuiltinRuleToPolicy(
  store: Store,
  sql: Queryable,
  projectId: string,
  builtinKey: BuiltinAutomationRuleKey,
  enabled: boolean,
): Promise<void> {
  const def = BUILTIN_RULE_BY_KEY.get(builtinKey);
  if (!def) return;
  await lockProjectConfiguration(sql, projectId);
  const policy = await readPolicy(store, projectId);
  if (!policy) return;
  const savedFilters = parseJsonObject(policy.event_filters);
  if (def.key === 'issue-update' || def.key === 'pull-request-update') {
    savedFilters[def.event_filter_key] = enabled;
  }
  const patch: Record<string, string | number> = {
    [def.policy_column]: Number(enabled),
    event_filters: JSON.stringify(savedFilters),
  };
  await writePolicy(store, sql, projectId, patch);
  if (def.key === 'actions-run-failed' && enabled && !policy.actions_failures_enabled) {
    const [previous] = await sql`SELECT enabled_at FROM actions_failure_scans WHERE repository_id=${projectId}`;
    const latest = previous?.enabled_at ? Date.parse(String(previous.enabled_at)) : 0;
    const stamp = new Date(Math.max(Date.now(), latest + 1)).toISOString();
    await advanceActionsGeneration(sql, projectId, stamp);
  }
}

/**
 * Mirrors a saved `standing_rules` list into the unified `project_event_triggers` table (Option A).
 * Built-in standing rules omitted from `standingRules` are marked `standing_bypass: true` so those events
 * flow directly to Object Manager AI without turning off `policies.review_*`.
 */
export async function syncStandingRulesToUnifiedRules(
  store: Store,
  sql: Queryable,
  projectId: string,
  standingRules: StandingRule[],
  revision: number,
  nowMs = Date.now(),
  options: { skipInvalidate?: boolean } = {},
): Promise<void> {
  await ensureBuiltinAutomationRules(store, projectId, { sql, nowMs });
  const tenantId = (await resolveProjectTenantId(store, sql, projectId)) ?? 'default';

  const presentBuiltinIds = new Set<string>();
  const keptMigratedIds = new Set<string>();

  for (let i = 0; i < standingRules.length; i++) {
    const rule = standingRules[i]!;
    const priority = EVENT_TRIGGER_LIMITS.migrated_standing_priority_base + i;
    const mapped = standingRuleToSpec(rule, revision, priority);

    if (BUILTIN_STANDING_KEYS.has(rule.id)) {
      presentBuiltinIds.add(rule.id);
      await sql`
        UPDATE project_event_triggers
           SET event_type = ${rule.event},
               action_mode = ${mapped.actionMode},
               github_write_tier = ${mapped.tier},
               priority = ${priority},
               standing_rule_id = ${rule.id},
               spec = ${JSON.stringify(mapped.spec)},
               state = ${mapped.state},
               reason = ${mapped.state === 'active' ? null : 'standing_rule_disabled'},
               revision = revision + 1,
               updated_at = ${nowMs}
         WHERE project_id = ${projectId}
           AND builtin_key = ${rule.id}
           AND state <> 'deleted'
      `;
    } else {
      const rowId = migratedStandingRuleRowId(projectId, rule.id);
      keptMigratedIds.add(rowId);
      await sql`
        INSERT INTO project_event_triggers (
          id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
          script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
          standing_rule_id, stop_on_match,
          creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
          grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
        ) VALUES (
          ${rowId}, ${tenantId}, ${projectId}, ${rule.id}, ${rule.event}, ${mapped.actionMode},
          ${mapped.tier}, 0, 'auto_apply', ${priority}, 'migrated_standing', NULL,
          ${rule.id}, true,
          'system', 'system', 'system', 'system', NULL, 0, '{}',
          ${JSON.stringify(mapped.spec)}, 1, ${mapped.state},
          ${mapped.state === 'active' ? null : 'standing_rule_disabled'}, NULL, ${nowMs}, ${nowMs}
        )
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          event_type = EXCLUDED.event_type,
          action_mode = EXCLUDED.action_mode,
          github_write_tier = EXCLUDED.github_write_tier,
          priority = EXCLUDED.priority,
          standing_rule_id = EXCLUDED.standing_rule_id,
          spec = EXCLUDED.spec,
          state = EXCLUDED.state,
          reason = EXCLUDED.reason,
          revision = project_event_triggers.revision + 1,
          updated_at = EXCLUDED.updated_at
      `;
    }
  }

  // Mark omitted built-in standing rules as bypassed during standing-rule matching (preserving policy switches).
  for (const key of BUILTIN_STANDING_KEYS) {
    if (presentBuiltinIds.has(key)) continue;
    const [row] = await sql`
      SELECT id, spec
        FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND builtin_key = ${key}
         AND state <> 'deleted'
       LIMIT 1
    `;
    if (!row) continue;
    const spec = parseJsonObject(row.spec);
    spec.standing_bypass = true;
    spec.standing_revision = revision;
    await sql`
      UPDATE project_event_triggers
         SET spec = ${JSON.stringify(spec)},
             revision = revision + 1,
             updated_at = ${nowMs}
       WHERE id = ${String(row.id)}
    `;
  }

  // Soft-delete previously migrated standing rules no longer in the saved list.
  const existingMigrated = await sql`
    SELECT id
      FROM project_event_triggers
     WHERE project_id = ${projectId}
       AND rule_origin = 'migrated_standing'
       AND state <> 'deleted'
  `;
  for (const row of existingMigrated) {
    const id = String(row.id);
    if (keptMigratedIds.has(id)) continue;
    await sql`
      UPDATE project_event_triggers
         SET state = 'deleted',
             reason = 'standing_rule_removed',
             revision = revision + 1,
             updated_at = ${nowMs}
       WHERE id = ${id}
    `;
  }

  if (!options.skipInvalidate) {
    await invalidateProjectRuleSuggestions(store, projectId, 'standing_rules_updated', { sql, nowMs });
    await store.notifications.notify('dispatch', 'rules');
  }
}

/**
 * Transitional read projection for `GET /api/repositories/:id/manager` (`standing_rules`):
 * - Fresh repositories (no `manager_rules` snapshot and no custom/suggested dispatch rules) return
 *   `{ revision: 0, source: 'builtin', rules: builtinRules }`.
 * - Repositories with saved standing rules or adopted/custom unified dispatch rules project them in
 *   priority order from the unified table while preserving legacy `StandingRule` shape.
 */
export async function readUnifiedStandingRules(
  store: Store,
  repositoryId: string,
): Promise<{ revision: number; source: 'builtin' | 'saved'; rules: StandingRule[] }> {
  const [mrRow] = await store.pg.sql`
    SELECT revision, rules
      FROM manager_rules
     WHERE repository_id = ${repositoryId}
     ORDER BY revision DESC
     LIMIT 1
  `;

  const unifiedRows = await store.pg.sql`
    SELECT id, event_type, action_mode, priority, rule_origin, builtin_key, standing_rule_id, spec, state, revision
      FROM project_event_triggers
     WHERE project_id = ${repositoryId}
       AND state <> 'deleted'
       AND event_type = ANY(${[...DISPATCH_AUTOMATION_EVENT_TYPES]}::text[])
     ORDER BY priority ASC, created_at ASC, id ASC
  `;

  const hasCustomOrSuggested = unifiedRows.some(r =>
    r.rule_origin === 'migrated_standing' || r.rule_origin === 'suggested' || r.rule_origin === 'custom',
  );

  if (!mrRow && !hasCustomOrSuggested) {
    return { revision: 0, source: 'builtin', rules: builtinRules };
  }

  // If manager_rules exists and unified table hasn't materialized yet, fall back to manager_rules.
  if (mrRow && unifiedRows.length === 0) {
    try {
      const parsed = JSON.parse(String(mrRow.rules));
      const rules = Array.isArray(parsed) ? parsed.map(normalizeSavedRule).filter((r): r is StandingRule => Boolean(r)) : [];
      return { revision: Number(mrRow.revision), source: 'saved', rules };
    } catch {
      return { revision: Number(mrRow.revision), source: 'saved', rules: [] };
    }
  }

  const projected: StandingRule[] = [];
  let maxRev = mrRow ? Number(mrRow.revision) : 0;
  for (const row of unifiedRows) {
    if (row.builtin_key === 'actions-run-failed') continue;
    const spec = parseJsonObject(row.spec);
    if (spec.standing_bypass === true) continue;
    if (String(row.action_mode) === 'dispatch_ai' || String(row.action_mode) === 'script') continue;
    const action: DispatchRuleAction =
      spec.dispatch_action && ['create', 'continue', 'continue_active', 'continue_or_create', 'ignore'].includes(String(spec.dispatch_action))
        ? (String(spec.dispatch_action) as DispatchRuleAction)
        : String(row.action_mode) === 'ignore'
          ? 'ignore'
          : 'create';
    const creates = action === 'create' || action === 'continue_or_create';
    const role = creates && typeof spec.role === 'string' && spec.role.trim() ? spec.role.trim() : undefined;
    const writes = creates && Array.isArray(spec.writes)
      ? spec.writes.filter((w: unknown): w is string => typeof w === 'string')
      : creates && Array.isArray(spec.permissions?.capabilities)
        ? [
            ...(spec.permissions.capabilities.filter((c: unknown): c is string => c === 'review' || c === 'actions_rerun')),
            ...(spec.permissions.github_write_tier && spec.permissions.github_write_tier !== 'none' ? ['github'] : []),
          ]
        : undefined;
    const filters = spec.filters && typeof spec.filters === 'object' ? spec.filters : {};
    const when: StandingRule['when'] = {};
    if (Array.isArray(filters.labels_any) && filters.labels_any.length) when.labels_any = filters.labels_any.map(String);
    if (Array.isArray(filters.labels_none) && filters.labels_none.length) when.labels_none = filters.labels_none.map(String);
    const hasWhen = Boolean(when.labels_any?.length || when.labels_none?.length);
    const enabled = String(row.state) === 'active' && spec.enabled !== false;
    const id = String(row.standing_rule_id || row.builtin_key || row.id);
    const rev = Number(spec.standing_revision ?? row.revision ?? 1);
    if (rev > maxRev) maxRev = rev;

    projected.push({
      id,
      event: String(row.event_type),
      action,
      ...(creates && role ? { role } : {}),
      ...(creates && writes !== undefined ? { writes } : {}),
      reason: String(spec.reason || spec.name || id),
      ...(!enabled ? { enabled: false } : {}),
      ...(hasWhen ? { when } : {}),
    });
  }
  return { revision: Math.max(1, maxRev), source: 'saved', rules: projected };
}

/**
 * Expires pending offline rule suggestions for a project when project rules, Manager config, or policy change.
 */
export async function invalidateProjectRuleSuggestions(
  store: Store,
  projectId: string,
  reason: string,
  options: { sql?: Queryable; excludeId?: string; eventType?: string; nowMs?: number } = {},
): Promise<number> {
  const q = options.sql ?? store.pg.sql;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const res = await q`
    UPDATE automation_rule_suggestions
       SET status = 'expired',
           expired_reason = ${reason},
           expired_at = ${nowIso}::timestamptz,
           updated_at_ms = ${nowMs},
           updated_at = ${nowIso}::timestamptz
     WHERE project_id = ${projectId}
       AND status = 'pending'
       ${options.excludeId ? q`AND id <> ${options.excludeId}` : q``}
       ${options.eventType ? q`AND event_type = ${options.eventType}` : q``}
  `;
  return res.count;
}

/**
 * Stable hash of a project's live automation rules, Manager standing rules, and policy switches.
 * Stored on each generated rule suggestion and rechecked at adoption time to prevent stale drafts.
 */
export async function computeAutomationConfigSnapshotHash(
  store: Store,
  projectId: string,
  sql?: Queryable,
): Promise<string> {
  const q = sql ?? store.pg.sql;
  const [[policy], rules, [mr]] = await Promise.all([
    q`SELECT enabled, capability_ceiling, review_issues, review_pull_requests, review_pr_updates,
             review_issue_updates, review_pr_discussion, actions_failures_enabled, event_filters
        FROM policies WHERE repository_id = ${projectId}`,
    q`SELECT id, event_type, action_mode, github_write_tier, priority, rule_origin, builtin_key,
             standing_rule_id, state, revision, spec
        FROM project_event_triggers
       WHERE project_id = ${projectId} AND state <> 'deleted'
       ORDER BY id ASC`,
    q`SELECT revision FROM manager_rules WHERE repository_id = ${projectId} ORDER BY revision DESC LIMIT 1`,
  ]);
  return createHash('sha256')
    .update(JSON.stringify({
      policy: policy ?? null,
      manager_rules_revision: mr ? Number(mr.revision) : 0,
      rules: rules.map(r => ({
        id: r.id,
        event_type: r.event_type,
        action_mode: r.action_mode,
        tier: r.github_write_tier,
        priority: Number(r.priority),
        origin: r.rule_origin,
        state: r.state,
        revision: Number(r.revision),
      })),
    }))
    .digest('hex')
    .slice(0, 32);
}
