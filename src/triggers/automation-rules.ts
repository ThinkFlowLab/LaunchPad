import type { Row, Store } from '../storage/database.js';
import {
  authorize,
  createProjectServicePrincipal,
  projectServicePrincipal,
  type ActorContext,
} from '../identity/authorization.js';
import { fail, object, randomId, type Json } from '../core/security.js';
import { readPolicy, lockProjectConfiguration } from '../projects/repo/configuration.js';
import { readRepository } from '../tasks/repo/reads.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import type { WriteTier } from '../projects/ceiling.js';
import {
  permissionGrantFromWrites,
  permissionGrantToWrites,
  validateGithubPermissionGrant,
  type GithubGrantCapability,
  type GithubPermissionGrant,
  type GithubWriteGrantTier,
} from '../projects/permission-grant.js';
import {
  detectScriptDataDependencies,
  dryRunAutomationScript,
  dryRunFilterScript,
  evaluateFilterScript,
  validateAutomationScript,
  type AutomationScriptHostResponse,
  type CanonicalEventEnvelope,
} from '../events/index.js';
import { findRuleContinuation } from '../dispatch/continuation-matching.js';
import type { Decision, DispatchContext } from '../dispatch/store.js';
import { createAutomationScriptHostHandlers } from './script-host.js';
import { recordAutomationScriptRevision } from './script-assist.js';
import {
  DISPATCH_TO_CANONICAL_EVENT,
  buildDispatchRuleEnvelope,
  matchesDispatchRuleFilters,
} from './dispatch-envelope.js';
import {
  BUILTIN_RULE_BY_KEY,
  ensureBuiltinAutomationRules,
  invalidateProjectRuleSuggestions,
  isDispatchAutomationEvent,
  isWebhookTriggerEvent,
  projectBuiltinRuleToPolicy,
} from './builtin-rules.js';
import {
  assertDoubleCapPermissions,
  captureTriggerServiceGrants,
  computeEventTriggerWebhookPreflight,
  eventTriggerViews,
  normalizeStoredTriggerSpec,
  readTrigger,
  resolveEventTriggerActorTier,
  saveEventTrigger,
  validateDispatchAiConfig,
  validateGuardrails,
  validateOptionalTriggerFilterScript,
  validateRulePriority,
  validateScriptConfig,
  validateTriggerMaxScriptErrorEscalations,
  validateTriggerName,
  verifyTriggerExecutionActor,
} from './service.js';
import {
  executeDispatchScriptRule,
  recordTriggerRun,
  type EvaluateTriggersOptions,
} from './engine.js';
import {
  AUTOMATION_RULE_EVENT_TYPES,
  DISPATCH_RULE_ACTIONS,
  EVENT_TRIGGER_ACTION_MODES,
  EVENT_TRIGGER_ALLOWED_WRITES,
  EVENT_TRIGGER_LIMITS,
  type AutomationRuleEventType,
  type AutomationRuleOrigin,
  type AutomationRuleRunAuditRecord,
  type AutomationRunOutcomeCategory,
  type AutomationScriptSelfHealMode,
  type BuiltinAutomationRuleKey,
  type DispatchRuleAction,
  type EventTriggerActionMode,
  type EventTriggerFilters,
  type EventTriggerScriptConfig,
  type EventTriggerSpec,
  type EventTriggerState,
  type EventTriggerType,
  type EventTriggerView,
  type EventTriggerWebhookPreflight,
} from './types.js';

const ACTION_MODE_SET = new Set<string>(EVENT_TRIGGER_ACTION_MODES);
const DISPATCH_ACTION_SET = new Set<string>(DISPATCH_RULE_ACTIONS);
const DISPATCH_ALLOWED_CAPABILITIES: readonly GithubGrantCapability[] = ['review', 'actions_rerun'];
const DISPATCH_SCRIPT_CAPABILITIES: readonly GithubGrantCapability[] = ['workflow_dispatch', 'board_data'];

export { buildDispatchRuleEnvelope, matchesDispatchRuleFilters };

function parseJsonObject(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function validateDispatchRuleFilters(raw: unknown): EventTriggerFilters {
  const input: Record<string, any> = raw === undefined || raw === null ? {} : object(raw);
  const allowed = new Set(['labels_any', 'labels_none', 'workflow', 'branch', 'actor']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) fail(400, 'invalid_event_trigger_filters', `filters.${key}`);
  }
  const out: EventTriggerFilters = {};
  for (const key of ['labels_any', 'labels_none'] as const) {
    if (input[key] !== undefined && input[key] !== null) {
      if (!Array.isArray(input[key]) || input[key].length > 20) {
        fail(400, 'invalid_event_trigger_filters', `filters.${key}`);
      }
      const list: string[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < input[key].length; i++) {
        const val = typeof input[key][i] === 'string' ? input[key][i].trim() : '';
        if (!val || val.length > 50 || /[\x00-\x1f\x7f]/.test(val)) {
          fail(400, 'invalid_event_trigger_filters', `filters.${key}[${i}]`);
        }
        const lc = val.toLowerCase();
        if (!seen.has(lc)) {
          seen.add(lc);
          list.push(val);
        }
      }
      if (list.length) out[key] = list;
    }
  }
  for (const [key, maxLen] of [['workflow', 200], ['branch', 200], ['actor', 120]] as const) {
    if (input[key] !== undefined && input[key] !== null) {
      if (typeof input[key] !== 'string') fail(400, 'invalid_event_trigger_filters', `filters.${key}`);
      let val = input[key].trim();
      if (key === 'branch' && val.startsWith('refs/heads/')) val = val.slice('refs/heads/'.length);
      if (val) {
        if (val.length > maxLen || /[\x00-\x1f\x7f\\]/.test(val)) {
          fail(400, 'invalid_event_trigger_filters', `filters.${key}`);
        }
        out[key] = val;
      }
    }
  }
  return out;
}

/**
 * Lists ALL unified automation rules for a project (built-in presets, migrated standing rules,
 * custom webhook/board_data/dispatch rules, and adopted suggestions) ordered by explicit priority.
 */
export async function listAutomationRules(
  store: Store,
  projectId: string,
  options: {
    eventType?: string;
    ruleOrigin?: string;
    actionMode?: string;
    state?: string;
    offset?: number;
    limit?: number;
    includeDeleted?: boolean;
  } = {},
): Promise<{
  rules: EventTriggerView[];
  total: number;
  next_offset: number | null;
  counts: { total: number; active: number; paused: number; builtin: number; custom: number; migrated_standing: number; suggested: number };
  limits: typeof EVENT_TRIGGER_LIMITS;
  preflight: EventTriggerWebhookPreflight;
  allowed_events: readonly AutomationRuleEventType[];
  allowed_action_modes: readonly EventTriggerActionMode[];
  allowed_writes: readonly string[];
}> {
  await ensureBuiltinAutomationRules(store, projectId);
  const preflight = await computeEventTriggerWebhookPreflight(store, projectId);
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 100;

  const sql = store.pg.sql;
  const allNonDeleted = await sql`
    SELECT state, rule_origin
      FROM project_event_triggers
     WHERE project_id = ${projectId}
       AND state <> 'deleted'
  `;
  const counts = {
    total: allNonDeleted.length,
    active: allNonDeleted.filter(r => r.state === 'active').length,
    paused: allNonDeleted.filter(r => r.state === 'paused').length,
    builtin: allNonDeleted.filter(r => r.rule_origin === 'builtin').length,
    custom: allNonDeleted.filter(r => r.rule_origin === 'custom').length,
    migrated_standing: allNonDeleted.filter(r => r.rule_origin === 'migrated_standing').length,
    suggested: allNonDeleted.filter(r => r.rule_origin === 'suggested').length,
  };

  const rows = await sql`
    SELECT *
      FROM project_event_triggers
     WHERE project_id = ${projectId}
       ${options.includeDeleted ? sql`` : sql`AND state <> 'deleted'`}
       ${options.eventType ? sql`AND event_type = ${options.eventType}` : sql``}
       ${options.ruleOrigin ? sql`AND rule_origin = ${options.ruleOrigin}` : sql``}
       ${options.actionMode ? sql`AND action_mode = ${options.actionMode}` : sql``}
       ${options.state && ['active', 'paused', 'deleted'].includes(options.state) ? sql`AND state = ${options.state}` : sql``}
     ORDER BY priority ASC, created_at ASC, id ASC
  `;
  const total = rows.length;
  const pageRows = rows.slice(offset, offset + limit);
  const rules = await eventTriggerViews(store, projectId, pageRows);
  const nextOffset = offset + rules.length < total ? offset + rules.length : null;
  return {
    rules,
    total,
    next_offset: nextOffset,
    counts,
    limits: EVENT_TRIGGER_LIMITS,
    preflight,
    allowed_events: AUTOMATION_RULE_EVENT_TYPES,
    allowed_action_modes: EVENT_TRIGGER_ACTION_MODES,
    allowed_writes: EVENT_TRIGGER_ALLOWED_WRITES,
  };
}

/**
 * Unified create/update entry point for ALL 23 project automation rule event types.
 * Delegates webhook/board_data event triggers directly to `saveEventTrigger` and handles
 * dispatch/standing/built-in rules with identical double-cap permission enforcement.
 */
export async function saveAutomationRule(
  store: Store,
  actor: ActorContext,
  projectId: string,
  rawArgs: unknown,
  clock: () => number = Date.now,
  options: {
    callerTier?: WriteTier | null;
    ruleOrigin?: AutomationRuleOrigin;
    sourceSuggestionId?: string | null;
    skipInvalidate?: boolean;
    allowDevelopmentCapability?: boolean;
  } = {},
): Promise<{ rule: EventTriggerView; trigger: EventTriggerView; preflight: EventTriggerWebhookPreflight }> {
  const args = object(rawArgs);
  const rawId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
  const rawSpec = args.rule && typeof args.rule === 'object' && !Array.isArray(args.rule)
    ? (args.rule as Record<string, unknown>)
    : args.trigger && typeof args.trigger === 'object' && !Array.isArray(args.trigger)
      ? (args.trigger as Record<string, unknown>)
      : args;

  await ensureBuiltinAutomationRules(store, projectId);
  const existing = rawId ? await readTrigger(store, projectId, rawId) : undefined;
  if (rawId && !existing) fail(404, 'event_trigger_not_found');

  const eventRaw = rawSpec.event !== undefined
    ? String(rawSpec.event).trim()
    : existing
      ? String(existing.event_type)
      : '';

  // Webhook / board_data event types reuse M1 saveEventTrigger directly (no parallel implementation).
  if (isWebhookTriggerEvent(eventRaw)) {
    const saved = await saveEventTrigger(store, actor, projectId, rawArgs, clock, { callerTier: options.callerTier });
    if (options.ruleOrigin || options.sourceSuggestionId) {
      await store.pg.sql`
        UPDATE project_event_triggers
           SET rule_origin = ${options.ruleOrigin ?? 'custom'},
               source_suggestion_id = ${options.sourceSuggestionId ?? null}
         WHERE id = ${saved.trigger.id}
      `;
      const refreshed = (await readTrigger(store, projectId, saved.trigger.id))!;
      const view = (await eventTriggerViews(store, projectId, [refreshed]))[0]!;
      return { rule: view, trigger: view, preflight: saved.preflight };
    }
    return { rule: saved.trigger, trigger: saved.trigger, preflight: saved.preflight };
  }

  // Dispatch / standing / built-in event types require config.write + double-cap permissions.
  authorize(actor, 'config.write', { project_id: projectId });

  if (!isDispatchAutomationEvent(eventRaw)) {
    fail(400, 'invalid_event_trigger_event', 'event', { allowed: [...AUTOMATION_RULE_EVENT_TYPES] });
  }
  const event = eventRaw as AutomationRuleEventType;

  if (existing) {
    if (existing.state === 'deleted') fail(409, 'event_trigger_revision_conflict');
    const expectedRev = args.revision ?? rawSpec.revision;
    if (expectedRev !== undefined && Number(expectedRev) !== Number(existing.revision)) {
      fail(409, 'event_trigger_revision_conflict');
    }
    if (existing.builtin_key && event !== String(existing.event_type)) {
      fail(400, 'builtin_rule_event_immutable', 'event');
    }
  } else {
    const [countRow] = await store.pg.sql`
      SELECT count(*)::int AS count
        FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND state <> 'deleted'
         AND rule_origin <> 'builtin'
    `;
    if (Number(countRow?.count ?? 0) >= EVENT_TRIGGER_LIMITS.max_automation_rules_per_repo) {
      fail(400, 'automation_rule_limit_reached', undefined, { max: EVENT_TRIGGER_LIMITS.max_automation_rules_per_repo });
    }
  }

  const existingSpec = existing ? normalizeStoredTriggerSpec(existing) : undefined;
  const name = rawSpec.name !== undefined
    ? validateTriggerName(rawSpec.name)
    : existingSpec?.name ?? fail(400, 'invalid_event_trigger_name', 'name');
  const enabled = rawSpec.enabled !== undefined ? Boolean(rawSpec.enabled) : existingSpec?.enabled ?? true;
  const defaultPriority = existing?.priority != null
    ? Number(existing.priority)
    : options.ruleOrigin === 'suggested'
      ? EVENT_TRIGGER_LIMITS.suggested_rule_priority
      : EVENT_TRIGGER_LIMITS.default_rule_priority;
  const priority = validateRulePriority(rawSpec.priority, defaultPriority);
  const stopOnMatch = rawSpec.stop_on_match !== undefined
    ? Boolean(rawSpec.stop_on_match)
    : existing?.stop_on_match !== undefined && existing?.stop_on_match !== null
      ? Boolean(existing.stop_on_match)
      : true;

  const actionModeRaw = rawSpec.action_mode !== undefined
    ? String(rawSpec.action_mode).trim().toLowerCase()
    : existingSpec?.action_mode ?? 'ignore';
  if (!ACTION_MODE_SET.has(actionModeRaw)) {
    fail(400, 'invalid_event_trigger_action_mode', 'action_mode', { allowed: [...EVENT_TRIGGER_ACTION_MODES] });
  }
  const actionMode = actionModeRaw as EventTriggerActionMode;

  let dispatchAction: DispatchRuleAction | undefined;
  if (actionMode === 'ignore') {
    dispatchAction = 'ignore';
  } else if (actionMode === 'task') {
    const rawDa = rawSpec.dispatch_action !== undefined
      ? String(rawSpec.dispatch_action).trim()
      : existingSpec?.dispatch_action ?? 'create';
    if (!DISPATCH_ACTION_SET.has(rawDa) || rawDa === 'ignore') {
      fail(400, 'invalid_automation_rule_dispatch_action', 'dispatch_action', {
        allowed: ['create', 'continue', 'continue_active', 'continue_or_create'],
      });
    }
    dispatchAction = rawDa as DispatchRuleAction;
  }

  const filters = validateDispatchRuleFilters(rawSpec.filters !== undefined ? rawSpec.filters : existingSpec?.filters);
  const filterScript = rawSpec.filter_script !== undefined
    ? await validateOptionalTriggerFilterScript(rawSpec.filter_script)
    : (existingSpec?.filter_script ?? null);
  const maxScriptErrorEscalations = validateTriggerMaxScriptErrorEscalations(
    rawSpec.max_script_error_escalations_per_day,
    existingSpec?.max_script_error_escalations_per_day,
  );
  const guardrails = validateGuardrails(
    rawSpec.guardrails !== undefined
      ? rawSpec.guardrails
      : existingSpec?.guardrails ?? { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 500, concurrency: 10, overlap_policy: 'queue' },
  );

  const [policy, actorTier, roleConfig] = await Promise.all([
    readPolicy(store, projectId),
    resolveEventTriggerActorTier(store, actor, projectId, { callerTier: options.callerTier }),
    liveRoleConfiguration(store, projectId),
  ]);
  const roleIds = roleConfig.roles.map(r => r.role_id);

  let role: string | undefined;
  if (rawSpec.role !== undefined && rawSpec.role !== null && String(rawSpec.role).trim()) {
    const candidateRole = String(rawSpec.role).trim();
    if (!roleIds.includes(candidateRole) || candidateRole === 'qa') {
      fail(400, 'invalid_standing_rules', 'role');
    }
    role = candidateRole;
  } else if (rawSpec.role === undefined && existingSpec?.role) {
    role = existingSpec.role;
  }

  const reason = rawSpec.reason !== undefined
    ? (typeof rawSpec.reason === 'string' && rawSpec.reason.trim() && rawSpec.reason.length <= 500
        ? rawSpec.reason.trim()
        : fail(400, 'invalid_automation_rule_reason', 'reason'))
    : (existingSpec?.reason || name);

  let permissions: GithubPermissionGrant;
  let writes: string[] = [];
  let scriptConfig: EventTriggerScriptConfig | undefined;
  let dispatchAiConfig = existingSpec?.dispatch_ai;

  if (actionMode === 'task') {
    const creates = dispatchAction === 'create' || dispatchAction === 'continue_or_create';
    if (creates) {
      if (rawSpec.permissions !== undefined && rawSpec.permissions !== null) {
        permissions = validateGithubPermissionGrant(rawSpec.permissions, 'permissions', {
          allowedCapabilities: options.allowDevelopmentCapability
            ? [...DISPATCH_ALLOWED_CAPABILITIES, 'pull_request']
            : DISPATCH_ALLOWED_CAPABILITIES,
        });
      } else if (Array.isArray(rawSpec.writes)) {
        const rawWrites = rawSpec.writes.map(String);
        if (rawWrites.includes('pull_request') && !options.allowDevelopmentCapability) {
          fail(400, 'standing_rule_development', 'writes');
        }
        permissions = permissionGrantFromWrites(rawWrites, null, 'comment');
      } else if (existingSpec?.permissions) {
        permissions = existingSpec.permissions;
      } else {
        permissions = { github_write_tier: 'none', capabilities: role === 'reviewer' ? ['review'] : [] };
      }
      assertDoubleCapPermissions(store, projectId, policy, actorTier, permissions, 'permissions');
      writes = permissionGrantToWrites(permissions);
    } else {
      permissions = { github_write_tier: 'none', capabilities: [] };
      writes = [];
    }
  } else if (actionMode === 'script') {
    if (rawSpec.permissions !== undefined && rawSpec.permissions !== null) {
      permissions = validateGithubPermissionGrant(rawSpec.permissions, 'permissions', {
        allowedCapabilities: DISPATCH_SCRIPT_CAPABILITIES,
      });
    } else if (existingSpec?.permissions) {
      permissions = {
        github_write_tier: existingSpec.permissions.github_write_tier,
        capabilities: existingSpec.permissions.capabilities.filter(c => DISPATCH_SCRIPT_CAPABILITIES.includes(c)),
      };
    } else {
      permissions = { github_write_tier: 'none', capabilities: [] };
    }
    assertDoubleCapPermissions(store, projectId, policy, actorTier, permissions, 'permissions');
    scriptConfig = await validateScriptConfig(store, actor, projectId, rawSpec.script, permissions, existingSpec?.script);
  } else if (actionMode === 'dispatch_ai') {
    permissions = existing?.builtin_key === 'actions-run-failed'
      ? { github_write_tier: 'issue', capabilities: ['actions_rerun'] }
      : { github_write_tier: 'none', capabilities: [] };
    dispatchAiConfig = validateDispatchAiConfig(rawSpec.dispatch_ai, existingSpec?.dispatch_ai);
  } else {
    permissions = { github_write_tier: 'none', capabilities: [] };
  }

  // Script-mode rules need a project service principal for direct dev fallback task authorization.
  let actorId = existing ? String(existing.actor_id) : 'system';
  let grantSnapshot = existing ? String(existing.grant_snapshot || '{}') : '{}';
  let authorizationRevision = existing ? Number(existing.authorization_revision || 0) : 0;
  let approverId: string | null = existing?.approver_id ? String(existing.approver_id) : null;
  const tenant = store.directory.project(projectId)?.tenant_id ?? 'default';

  const standingRuleId = existing?.standing_rule_id
    ? String(existing.standing_rule_id)
    : typeof rawSpec.standing_rule_id === 'string' && rawSpec.standing_rule_id.trim()
      ? rawSpec.standing_rule_id.trim().slice(0, 80)
      : null;

  if (actionMode === 'script' && actorId === 'system') {
    actorId = projectServicePrincipal(store, projectId)
      ?? await createProjectServicePrincipal(store, actor, projectId, '项目自动化规则脚本');
  }

  const spec: EventTriggerSpec = {
    name,
    enabled,
    event,
    action_mode: actionMode,
    permissions,
    priority,
    stop_on_match: stopOnMatch,
    ...(dispatchAction ? { dispatch_action: dispatchAction } : {}),
    ...(role ? { role } : {}),
    ...(writes.length ? { writes } : {}),
    reason,
    standing_bypass: false,
    actor_id: actorId,
    owner_id: existing ? String(existing.owner_id) : actor.principal_id,
    maintainer_id: actor.principal_id,
    filters,
    ...(filterScript ? { filter_script: filterScript } : {}),
    max_script_error_escalations_per_day: maxScriptErrorEscalations,
    guardrails,
    ...(scriptConfig ? { script: scriptConfig } : {}),
    ...(dispatchAiConfig ? { dispatch_ai: dispatchAiConfig } : {}),
  };

  if (actionMode === 'script') {
    const grant = captureTriggerServiceGrants(store, actor, spec, projectId, existing);
    grantSnapshot = JSON.stringify(grant);
    approverId = actor.principal_id;
    const execution = await verifyTriggerExecutionActor(
      store,
      { tenant_id: tenant, project_id: projectId, grant_snapshot: grantSnapshot },
      spec,
    );
    authorizationRevision = execution.authorization_revision;
  }

  return store.pg.transaction(async sql => {
    // Always acquire project-config lock BEFORE row-level FOR UPDATE to prevent deadlock with updatePolicy.
    await lockProjectConfiguration(sql, projectId);
    let previousScriptRevision = 0;
    let previousScriptCode: string | null = null;
    if (existing) {
      const [current] = await sql`
        SELECT state, revision, script_revision, spec, builtin_key
          FROM project_event_triggers
         WHERE id = ${String(existing.id)} AND project_id = ${projectId}
         FOR UPDATE
      `;
      if (!current || current.state === 'deleted' || Number(current.revision) !== Number(existing.revision)) {
        return fail(409, 'event_trigger_revision_conflict');
      }
      previousScriptRevision = Number(current.script_revision || 0);
      try { previousScriptCode = (JSON.parse(String(current.spec)) as EventTriggerSpec)?.script?.code ?? null; } catch { previousScriptCode = null; }
    }
    const nowMs = clock();
    const id = existing ? String(existing.id) : `rule_${randomId().slice(0, 16)}`;
    const nextState: EventTriggerState = enabled ? 'active' : 'paused';
    const scriptChanged = actionMode === 'script'
      && Boolean(scriptConfig?.code)
      && (previousScriptRevision === 0 || scriptConfig!.code !== previousScriptCode);
    const nextScriptRevision = actionMode === 'script'
      ? (scriptChanged ? previousScriptRevision + 1 : Math.max(1, previousScriptRevision))
      : previousScriptRevision;
    const nextSelfHealMode: AutomationScriptSelfHealMode = scriptConfig?.self_heal_mode ?? 'auto_apply';
    const origin: AutomationRuleOrigin = existing
      ? (String(existing.rule_origin || 'custom') as AutomationRuleOrigin)
      : (options.ruleOrigin ?? 'custom');

    if (existing) {
      await sql`
        UPDATE project_event_triggers
           SET tenant_id = ${tenant},
               name = ${name},
               event_type = ${event},
               action_mode = ${actionMode},
               github_write_tier = ${permissions.github_write_tier},
               script_revision = ${nextScriptRevision},
               script_self_heal_mode = ${nextSelfHealMode},
               priority = ${priority},
               stop_on_match = ${stopOnMatch},
               maintainer_id = ${actor.principal_id},
               actor_id = ${actorId},
               approver_id = ${approverId},
               authorization_revision = ${authorizationRevision},
               grant_snapshot = ${grantSnapshot},
               spec = ${JSON.stringify(spec)},
               revision = revision + 1,
               state = ${nextState},
               reason = ${enabled ? null : 'user_paused'},
               updated_at = ${nowMs}
         WHERE id = ${id} AND project_id = ${projectId}
      `;
      if (existing.builtin_key) {
        await projectBuiltinRuleToPolicy(store, sql, projectId, String(existing.builtin_key) as BuiltinAutomationRuleKey, enabled);
      }
      store.audit(actor.principal_id, 'automation_rule.updated', `${id}:${event}:${actionMode}:${permissions.github_write_tier}:${name}`, projectId);
    } else {
      await sql`
        INSERT INTO project_event_triggers (
          id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
          script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
          standing_rule_id, source_suggestion_id, stop_on_match,
          creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
          grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
        ) VALUES (
          ${id}, ${tenant}, ${projectId}, ${name}, ${event}, ${actionMode}, ${permissions.github_write_tier},
          ${nextScriptRevision}, ${nextSelfHealMode}, ${priority}, ${origin}, NULL,
          ${standingRuleId ?? id}, ${options.sourceSuggestionId ?? null}, ${stopOnMatch},
          ${actor.principal_id}, ${actor.principal_id}, ${actor.principal_id}, ${actorId}, ${approverId}, ${authorizationRevision},
          ${grantSnapshot}, ${JSON.stringify(spec)}, 1, ${nextState}, ${enabled ? null : 'user_paused'}, NULL, ${nowMs}, ${nowMs}
        )
      `;
      store.audit(actor.principal_id, 'automation_rule.created', `${id}:${event}:${actionMode}:${permissions.github_write_tier}:${name}`, projectId);
    }

    if (scriptChanged && scriptConfig) {
      await recordAutomationScriptRevision(store, {
        triggerId: id,
        projectId,
        scriptRevision: nextScriptRevision,
        previousRevision: previousScriptRevision > 0 ? previousScriptRevision : null,
        sourceKind: 'manual',
        status: 'applied',
        script: scriptConfig.code,
        previousScript: previousScriptCode,
        summary: scriptConfig.updated_summary || (previousScriptRevision === 0 ? '初始确定性脚本版本' : `手动更新脚本至 v${nextScriptRevision}`),
        actorId: actor.principal_id,
        nowMs,
      });
    }

    if (!options.skipInvalidate) {
      await invalidateProjectRuleSuggestions(store, projectId, 'automation_rule_saved', { sql, nowMs });
    }
    await store.notifications.notify('dispatch', 'rules');

    const row = (await readTrigger(store, projectId, id))!;
    const preflight = await computeEventTriggerWebhookPreflight(store, projectId);
    const view = (await eventTriggerViews(store, projectId, [row]))[0]!;
    return { rule: view, trigger: view, preflight };
  });
}

/** Atomically updates explicit rule priorities (`priorities: [{ id, priority }]`) for deterministic matching order. */
export async function reorderAutomationRules(
  store: Store,
  actor: ActorContext,
  projectId: string,
  rawArgs: unknown,
  clock: () => number = Date.now,
): Promise<{ updated_count: number; rules: EventTriggerView[] }> {
  authorize(actor, 'config.write', { project_id: projectId });
  await ensureBuiltinAutomationRules(store, projectId);
  const args = object(rawArgs);
  const rawPriorities = args.priorities;
  if (!Array.isArray(rawPriorities) || rawPriorities.length === 0 || rawPriorities.length > 100) {
    return fail(400, 'invalid_automation_rule_priorities', 'priorities');
  }
  const updates: Array<{ id: string; priority: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawPriorities.length; i++) {
    const entry = object(rawPriorities[i]);
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || seen.has(id)) return fail(400, 'invalid_automation_rule_priorities', `priorities[${i}].id`);
    seen.add(id);
    const priority = validateRulePriority(entry.priority, undefined as any, `priorities[${i}].priority`);
    updates.push({ id, priority });
  }

  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, projectId);
    const nowMs = clock();
    let updatedCount = 0;
    for (const item of updates) {
      const [row] = await sql`
        SELECT id, spec, priority
          FROM project_event_triggers
         WHERE id = ${item.id}
           AND project_id = ${projectId}
           AND state <> 'deleted'
         FOR UPDATE
      `;
      if (!row) return fail(404, 'event_trigger_not_found', item.id);
      const spec = parseJsonObject(row.spec);
      spec.priority = item.priority;
      await sql`
        UPDATE project_event_triggers
           SET priority = ${item.priority},
               spec = ${JSON.stringify(spec)},
               revision = revision + 1,
               updated_at = ${nowMs}
         WHERE id = ${item.id} AND project_id = ${projectId}
      `;
      updatedCount++;
    }
    await invalidateProjectRuleSuggestions(store, projectId, 'automation_rules_reordered', { sql, nowMs });
    await store.notifications.notify('dispatch', 'rules');
    store.audit(actor.principal_id, 'automation_rule.reordered', `${updatedCount} rule(s)`, projectId);
    const rows = await sql`
      SELECT *
        FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND state <> 'deleted'
       ORDER BY priority ASC, created_at ASC, id ASC
    `;
    return { updated_count: updatedCount, rules: await eventTriggerViews(store, projectId, rows) };
  });
}

function projectAuditRunRow(row: Row): AutomationRuleRunAuditRecord {
  return {
    run_id: String(row.run_id),
    source_kind: String(row.source_kind) as AutomationRuleRunAuditRecord['source_kind'],
    project_id: String(row.project_id),
    rule_id: row.rule_id ? String(row.rule_id) : null,
    rule_name: row.rule_name ? String(row.rule_name) : null,
    rule_origin: row.rule_origin ? (String(row.rule_origin) as AutomationRuleOrigin) : null,
    builtin_key: row.builtin_key ? (String(row.builtin_key) as BuiltinAutomationRuleKey) : null,
    standing_rule_id: row.standing_rule_id ? String(row.standing_rule_id) : null,
    priority: row.priority != null ? Number(row.priority) : null,
    event_type: String(row.event_type),
    dedup_key: String(row.dedup_key),
    delivery_id: row.delivery_id ? String(row.delivery_id) : null,
    action_mode: row.action_mode ? (String(row.action_mode) as EventTriggerActionMode) : null,
    status: String(row.status),
    outcome_category: String(row.outcome_category) as AutomationRunOutcomeCategory,
    reason: row.reason ? String(row.reason) : null,
    task_id: row.task_id ? String(row.task_id) : null,
    dispatch_event_id: row.dispatch_event_id ? String(row.dispatch_event_id) : null,
    model: row.model ? String(row.model) : null,
    dispatch_decision: row.dispatch_decision ? String(row.dispatch_decision) : null,
    script_decision: row.script_decision ? (String(row.script_decision) as AutomationRuleRunAuditRecord['script_decision']) : null,
    script_outcome: row.script_outcome ? (String(row.script_outcome) as AutomationRuleRunAuditRecord['script_outcome']) : null,
    script_revision: row.script_revision != null ? Number(row.script_revision) : null,
    script_duration_ms: row.script_duration_ms != null ? Number(row.script_duration_ms) : null,
    script_error_code: row.script_error_code ? String(row.script_error_code) : null,
    script_error_line: row.script_error_line != null ? Number(row.script_error_line) : null,
    object_type: row.object_type ? String(row.object_type) : null,
    object_number: row.object_number != null ? Number(row.object_number) : null,
    facts: parseJsonObject(row.facts_json),
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
  };
}

/**
 * Unified Rule Run Audit Ledger query over `automation_rule_runs_v`:
 * integrates rule matches, skips, deterministic script executions, script fallbacks, standing rules, and AI dispatches.
 */
export async function listAutomationRuns(
  store: Store,
  projectId: string,
  options: {
    ruleId?: string;
    eventType?: string;
    sourceKind?: string;
    outcomeCategory?: string;
    status?: string;
    fromMs?: number;
    untilMs?: number;
    offset?: number;
    limit?: number;
  } = {},
): Promise<{
  runs: AutomationRuleRunAuditRecord[];
  total: number;
  next_offset: number | null;
  summary: Record<AutomationRunOutcomeCategory, number>;
}> {
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 50;
  const sql = store.pg.sql;
  const filterSource = options.sourceKind && options.sourceKind !== 'all' ? options.sourceKind : null;
  const filterOutcome = options.outcomeCategory && options.outcomeCategory !== 'all' ? options.outcomeCategory : null;

  const [countRows, summaryRows, pageRows] = await Promise.all([
    sql`
      SELECT count(*)::int AS count
        FROM automation_rule_runs_v
       WHERE project_id = ${projectId}
         ${options.ruleId ? sql`AND (rule_id = ${options.ruleId} OR standing_rule_id = ${options.ruleId} OR builtin_key = ${options.ruleId})` : sql``}
         ${options.eventType ? sql`AND event_type = ${options.eventType}` : sql``}
         ${filterSource ? sql`AND source_kind = ${filterSource}` : sql``}
         ${filterOutcome ? sql`AND outcome_category = ${filterOutcome}` : sql``}
         ${options.status ? sql`AND status = ${options.status}` : sql``}
         ${options.fromMs != null ? sql`AND created_at_ms >= ${options.fromMs}` : sql``}
         ${options.untilMs != null ? sql`AND created_at_ms < ${options.untilMs}` : sql``}
    `,
    sql`
      SELECT outcome_category, count(*)::int AS count
        FROM automation_rule_runs_v
       WHERE project_id = ${projectId}
         ${options.ruleId ? sql`AND (rule_id = ${options.ruleId} OR standing_rule_id = ${options.ruleId} OR builtin_key = ${options.ruleId})` : sql``}
         ${options.eventType ? sql`AND event_type = ${options.eventType}` : sql``}
         ${filterSource ? sql`AND source_kind = ${filterSource}` : sql``}
         ${options.fromMs != null ? sql`AND created_at_ms >= ${options.fromMs}` : sql``}
         ${options.untilMs != null ? sql`AND created_at_ms < ${options.untilMs}` : sql``}
       GROUP BY outcome_category
    `,
    sql`
      SELECT *
        FROM automation_rule_runs_v
       WHERE project_id = ${projectId}
         ${options.ruleId ? sql`AND (rule_id = ${options.ruleId} OR standing_rule_id = ${options.ruleId} OR builtin_key = ${options.ruleId})` : sql``}
         ${options.eventType ? sql`AND event_type = ${options.eventType}` : sql``}
         ${filterSource ? sql`AND source_kind = ${filterSource}` : sql``}
         ${filterOutcome ? sql`AND outcome_category = ${filterOutcome}` : sql``}
         ${options.status ? sql`AND status = ${options.status}` : sql``}
         ${options.fromMs != null ? sql`AND created_at_ms >= ${options.fromMs}` : sql``}
         ${options.untilMs != null ? sql`AND created_at_ms < ${options.untilMs}` : sql``}
       ORDER BY created_at_ms DESC, run_id DESC
       LIMIT ${limit} OFFSET ${offset}
    `,
  ]);

  const total = Number(countRows[0]?.count ?? 0);
  const summary: Record<AutomationRunOutcomeCategory, number> = {
    matched: 0,
    script_done: 0,
    script_fallback: 0,
    dispatched_ai: 0,
    ignored: 0,
    skipped: 0,
    failed: 0,
  };
  for (const r of summaryRows) {
    const cat = String(r.outcome_category) as AutomationRunOutcomeCategory;
    if (cat in summary) summary[cat] = Number(r.count || 0);
  }
  const runs = pageRows.map(projectAuditRunRow);
  const nextOffset = offset + runs.length < total ? offset + runs.length : null;
  return { runs, total, next_offset: nextOffset, summary };
}

/**
 * Zero-LLM 7-day dry-run preview for any of the 18 dispatch automation event types over historical `dispatch_events`.
 * Shared by `preview_event_trigger_script` and mandatory validation in `rule_suggestion.adopt`.
 */
export async function previewDispatchAutomationRule(
  store: Store,
  projectId: string,
  rawArgs: {
    event: string;
    action_mode?: string;
    filters?: unknown;
    filter_script?: unknown;
    script?: unknown;
    permissions?: unknown;
    name?: string;
    id?: string;
  },
  clock: () => number = Date.now,
  options: { githubUrl?: string } = {},
): Promise<Json> {
  const event = String(rawArgs.event || '').trim();
  if (!isDispatchAutomationEvent(event)) {
    return fail(400, 'invalid_event_trigger_event', 'event', { allowed: [...AUTOMATION_RULE_EVENT_TYPES] });
  }
  const filters = validateDispatchRuleFilters(rawArgs.filters);
  const filterScript = await validateOptionalTriggerFilterScript(rawArgs.filter_script);
  const actionModeRaw = typeof rawArgs.action_mode === 'string' && rawArgs.action_mode.trim()
    ? rawArgs.action_mode.trim().toLowerCase()
    : 'ignore';
  const actionScriptCode = actionModeRaw === 'script'
    ? (typeof rawArgs.script === 'string'
        ? rawArgs.script
        : typeof (rawArgs.script as any)?.code === 'string'
          ? String((rawArgs.script as any).code)
          : null)
    : null;
  if (actionModeRaw === 'script' && actionScriptCode) {
    const checked = await validateAutomationScript(actionScriptCode);
    if (!checked.valid) {
      return fail(400, 'invalid_event_trigger_script', 'script', {
        error_code: checked.error_code ?? 'syntax_error',
        reason: checked.reason ?? 'Invalid automation script',
        line: checked.line ?? null,
      });
    }
  }

  const nowMs = clock();
  const windowDays = 7;
  const sinceIso = new Date(nowMs - windowDays * 86_400_000).toISOString();
  const repositoryName = String(store.directory.project(projectId)?.full_name ?? projectId);

  const eventRows = await store.pg.sql`
    SELECT id, type, summary, facts, decision, model, created_at
      FROM dispatch_events
     WHERE repository_id = ${projectId}
       AND type = ${event}
       AND created_at >= ${sinceIso}
     ORDER BY created_at DESC, seq DESC
     LIMIT 501
  `;
  const truncated = eventRows.length > 500;
  const items = eventRows.slice(0, 500).map(row => {
    const facts = parseJsonObject(row.facts);
    const createdMs = Date.parse(String(row.created_at)) || nowMs;
    return {
      id: String(row.id),
      summary: String(row.summary || ''),
      decision: row.decision ? String(row.decision) : null,
      facts,
      created_at: createdMs,
      envelope: buildDispatchRuleEnvelope(store, {
        projectId,
        repository: repositoryName,
        eventType: event,
        dispatchEventId: String(row.id),
        facts,
        occurredAtMs: createdMs,
      }),
    };
  });

  const matched = items.filter(item => matchesDispatchRuleFilters(filters, event, item.facts));
  let scriptCounts: { ignore: number; match: number; unknown: number; error: number } | null = null;
  let actionScriptCounts: { done: number; skip: number; escalate: number; error: number } | null = null;
  let scriptEvaluated = 0;
  let scriptTruncated = false;
  let estimatedTriggers = matched.length;
  const samples: Json[] = [];

  if (actionModeRaw === 'script' && actionScriptCode) {
    const repository = await readRepository(store, projectId);
    const permissions = rawArgs.permissions
      ? validateGithubPermissionGrant(rawArgs.permissions, 'permissions', { allowedCapabilities: DISPATCH_SCRIPT_CAPABILITIES })
      : { github_write_tier: 'none' as const, capabilities: [] };
    const readCache = new Map<string, AutomationScriptHostResponse>();
    const disposers: Array<() => Promise<void>> = [];
    const dummySpec: EventTriggerSpec = {
      name: typeof rawArgs.name === 'string' && rawArgs.name.trim() ? rawArgs.name.trim() : 'dry-run-preview',
      enabled: true,
      event: event as AutomationRuleEventType,
      action_mode: 'script',
      permissions,
      actor_id: 'preview',
      owner_id: 'preview',
      maintainer_id: 'preview',
      filters,
      guardrails: validateGuardrails({}),
      script: { code: actionScriptCode },
    };
    try {
      const dryRun = await dryRunAutomationScript({
        script: actionScriptCode,
        envelopes: matched.slice(0, 25).map(m => m.envelope),
        rule: {
          id: rawArgs.id ?? 'preview',
          name: dummySpec.name,
          revision: 1,
          script_revision: 1,
          dry_run: true,
          project_id: projectId,
          repository: repositoryName,
          permissions,
        },
        createHandlers: env => {
          const session = createAutomationScriptHostHandlers({
            store,
            repository: repository ?? { id: projectId, full_name: repositoryName, account_id: '' },
            triggerId: 'preview',
            scriptRevision: 1,
            dedupKey: `preview:${env.dedup_key}`,
            spec: dummySpec,
            permissions,
            dryRun: true,
            githubUrl: options.githubUrl,
            readCache,
            now: () => nowMs,
          });
          disposers.push(session.dispose);
          return session.handlers;
        },
      });
      actionScriptCounts = dryRun.counts;
      scriptEvaluated = dryRun.results.length;
      scriptTruncated = dryRun.truncated_by_budget;
      estimatedTriggers = dryRun.counts.done + dryRun.counts.escalate + dryRun.counts.error;
      for (let i = 0; i < dryRun.results.length && samples.length < 25; i++) {
        const m = matched[i]!;
        const res = dryRun.results[i]!;
        samples.push({
          event_id: m.id,
          event_type: event,
          created_at: m.created_at,
          title: m.summary,
          historical_decision: m.decision,
          script_outcome: res.outcome,
          script_summary: res.summary ?? null,
          script_reason: res.reason ?? null,
          script_error_code: res.error_code ?? null,
          script_error_line: res.line ?? null,
          planned_writes: res.planned_writes as unknown as Json,
          logs: res.logs as unknown as Json,
        });
      }
    } finally {
      for (const d of disposers) await d().catch(() => {});
    }
  } else if (filterScript) {
    const dryRun = await dryRunFilterScript(filterScript, matched.map(m => m.envelope));
    scriptCounts = dryRun.counts;
    scriptEvaluated = dryRun.results.length;
    scriptTruncated = dryRun.truncated_by_budget;
    estimatedTriggers = dryRun.counts.match + dryRun.counts.unknown + dryRun.counts.error;
    for (let i = 0; i < dryRun.results.length && samples.length < 25; i++) {
      const m = matched[i]!;
      const res = dryRun.results[i]!;
      samples.push({
        event_id: m.id,
        event_type: event,
        created_at: m.created_at,
        title: m.summary,
        historical_decision: m.decision,
        script_decision: res.decision,
        script_reason: res.reason,
        script_tags: res.tags,
        script_error_code: res.error_code ?? null,
        script_error_line: res.line ?? null,
      });
    }
  } else {
    for (const m of matched.slice(0, 25)) {
      samples.push({
        event_id: m.id,
        event_type: event,
        created_at: m.created_at,
        title: m.summary,
        historical_decision: m.decision,
      });
    }
  }

  return {
    window_days: windowDays,
    event,
    action_mode: actionModeRaw,
    canonical_event_type: DISPATCH_TO_CANONICAL_EVENT[event] ?? event,
    scanned_events: items.length,
    truncated,
    structured_matched: matched.length,
    script_evaluated: scriptEvaluated,
    script_counts: scriptCounts,
    action_script_counts: actionScriptCounts,
    script_dependencies: filterScript ? detectScriptDataDependencies(filterScript) : [],
    script_truncated: scriptTruncated,
    estimated_triggers: estimatedTriggers,
    samples,
  };
}

/**
 * Unified single-match priority rule evaluator for `Dispatcher.run` (all 18 dispatch event types).
 * Evaluates active rules from `project_event_triggers` ordered by `priority ASC, created_at ASC, id ASC`,
 * supports structured filters, QuickJS `filter_script`, and all 4 exits (`ignore` / `script` / `task` / `dispatch_ai`),
 * and records every rule decision into the unified run ledger (`project_event_trigger_runs`).
 */
export interface DispatchAiRuleContext {
  rule_id: string;
  rule_name: string;
  instruction: string | null;
  reason: string;
}

export type UnifiedDispatchRuleMode = 'deterministic' | 'dispatch_ai' | 'none';

type UnifiedDispatchRuleContext = Pick<DispatchContext, 'event' | 'facts' | 'continuations'>;
type CanCreateDispatchTask = (
  role: string | null,
  writes: string[],
  githubWriteTier?: GithubWriteGrantTier | null,
) => boolean | Promise<boolean>;

async function resolveTaskDispatchRuleDecision(
  spec: EventTriggerSpec,
  facts: Record<string, any>,
  continuations: DispatchContext['continuations'],
  canCreate: CanCreateDispatchTask,
): Promise<Omit<Decision, 'reason'> | null> {
  const dispatchAction: DispatchRuleAction = spec.dispatch_action ?? 'create';
  const requiredWrites = Array.isArray(spec.writes)
    ? spec.writes
    : permissionGrantToWrites(spec.permissions);
  const create = async (): Promise<Omit<Decision, 'reason'> | null> => {
    const role = spec.role ?? null;
    const explicitTier = spec.permissions?.github_write_tier && spec.permissions.github_write_tier !== 'none'
      ? spec.permissions.github_write_tier
      : null;
    if (!await canCreate(role, requiredWrites, explicitTier)) return null;
    return {
      decision: 'create',
      option_ids: [],
      role,
      writes: requiredWrites,
      ...(explicitTier ? { github_write_tier: explicitTier } : {}),
    };
  };
  const continued = (active: boolean): Omit<Decision, 'reason'> | null => {
    if (active && facts?.trigger?.edited === true) return null;
    const target = findRuleContinuation(continuations, requiredWrites, active);
    return target ? { decision: 'continue', option_ids: [target.id] } : null;
  };
  return dispatchAction === 'create'
    ? await create()
    : dispatchAction === 'continue'
      ? continued(false)
      : dispatchAction === 'continue_active'
        ? continued(true)
        : continued(false) ?? await create();
}

/**
 * Side-effect-free precheck mirroring `evaluateUnifiedDispatchRules` for the Dispatcher's zero-LLM fast lane.
 * Runs static filters and read-only QuickJS `filter_script` checks only—never executes `action_mode='script'`
 * action scripts or writes `project_event_trigger_runs` without an active `dispatch_events` lease.
 */
export async function inspectUnifiedDispatchRuleMode(
  store: Store,
  context: UnifiedDispatchRuleContext,
  canCreate: CanCreateDispatchTask,
  options: { nowMs?: number } = {},
): Promise<UnifiedDispatchRuleMode> {
  const repositoryId = String(context.event.repository_id);
  const eventType = String(context.event.type);
  const eventId = String(context.event.id);
  const nowMs = options.nowMs ?? Date.now();
  await ensureBuiltinAutomationRules(store, repositoryId, { nowMs });

  const rows = await store.pg.sql`
    SELECT *
      FROM project_event_triggers
     WHERE project_id = ${repositoryId}
       AND state = 'active'
       AND event_type = ${eventType}
     ORDER BY priority ASC, created_at ASC, id ASC
  `;
  if (!rows.length) return 'none';

  const facts = parseJsonObject(context.facts);
  const repoFullName = String(store.directory.project(repositoryId)?.full_name ?? repositoryId);
  let cachedEnvelope: CanonicalEventEnvelope | null = null;
  const getEnvelope = () => {
    cachedEnvelope ??= buildDispatchRuleEnvelope(store, {
      projectId: repositoryId,
      repository: repoFullName,
      eventType,
      dispatchEventId: eventId,
      facts,
      occurredAtMs: nowMs,
    });
    return cachedEnvelope;
  };

  for (const row of rows) {
    const spec = normalizeStoredTriggerSpec(row);
    if (spec.enabled === false || spec.standing_bypass === true) continue;
    if (!matchesDispatchRuleFilters(spec.filters, eventType, facts)) continue;

    if (spec.filter_script && spec.filter_script.trim()) {
      const filterRes = await evaluateFilterScript(spec.filter_script, getEnvelope());
      if (filterRes.decision === 'ignore') continue;
    }

    if (spec.action_mode === 'dispatch_ai') return 'dispatch_ai';
    if (spec.action_mode === 'ignore' || spec.dispatch_action === 'ignore') return 'deterministic';
    if (spec.action_mode === 'script') {
      const stopOnMatch = row.stop_on_match === undefined || row.stop_on_match === null
        ? (spec.stop_on_match !== false)
        : Boolean(row.stop_on_match);
      return stopOnMatch && Boolean(spec.script?.code) ? 'deterministic' : 'dispatch_ai';
    }

    const decision = await resolveTaskDispatchRuleDecision(spec, facts, context.continuations, canCreate);
    if (decision) return 'deterministic';
  }
  return 'none';
}

export async function evaluateUnifiedDispatchRules(
  store: Store,
  context: DispatchContext,
  canCreate: CanCreateDispatchTask,
  options: {
    nowMs?: number;
    triggerOptions?: EvaluateTriggersOptions;
    onDispatchAi?: (ctx: DispatchAiRuleContext) => void;
  } = {},
): Promise<(Decision & { rule: { id: string; revision: number } }) | null> {
  const repositoryId = String(context.event.repository_id);
  const eventType = String(context.event.type);
  const eventId = String(context.event.id);
  const nowMs = options.nowMs ?? Date.now();
  await ensureBuiltinAutomationRules(store, repositoryId, { nowMs });

  const rows = await store.pg.sql`
    SELECT *
      FROM project_event_triggers
     WHERE project_id = ${repositoryId}
       AND state = 'active'
       AND event_type = ${eventType}
     ORDER BY priority ASC, created_at ASC, id ASC
  `;
  if (!rows.length) return null;

  const facts = parseJsonObject(context.facts);
  const repoFullName = String(store.directory.project(repositoryId)?.full_name ?? repositoryId);
  let cachedEnvelope: CanonicalEventEnvelope | null = null;
  const getEnvelope = () => {
    cachedEnvelope ??= buildDispatchRuleEnvelope(store, {
      projectId: repositoryId,
      repository: repoFullName,
      eventType,
      dispatchEventId: eventId,
      facts,
      occurredAtMs: nowMs,
    });
    return cachedEnvelope;
  };

  for (const row of rows) {
    const spec = normalizeStoredTriggerSpec(row);
    if (spec.enabled === false || spec.standing_bypass === true) continue;
    if (!matchesDispatchRuleFilters(spec.filters, eventType, facts)) continue;

    // Optional QuickJS filter_script gate.
    if (spec.filter_script && spec.filter_script.trim()) {
      const filterRes = await evaluateFilterScript(spec.filter_script, getEnvelope());
      if (filterRes.decision === 'ignore') {
        await recordTriggerRun(store, {
          triggerId: String(row.id),
          projectId: repositoryId,
          dedupKey: `dispatch:${eventId}`,
          eventType,
          deliveryId: context.event.delivery_id ? String(context.event.delivery_id) : null,
          taskId: null,
          dispatchEventId: eventId,
          actionMode: spec.action_mode,
          status: 'skipped_script',
          reason: filterRes.reason,
          facts,
          nowMs,
          script: { decision: 'ignore', reason: filterRes.reason, tags: filterRes.tags },
        }).catch(() => {});
        continue;
      }
    }

    const ruleOrigin = String(row.rule_origin || 'custom');
    const ruleRefId = String(row.standing_rule_id || row.builtin_key || row.id);
    const ruleRefRevision = spec.standing_revision != null
      ? Number(spec.standing_revision)
      : ruleOrigin === 'builtin'
        ? 0
        : Number(row.revision || 1);
    const ruleRef = { id: ruleRefId, revision: ruleRefRevision };
    const reasonText = String(spec.reason || spec.name || ruleRefId);

    // Exit 1: explicit dispatch_ai -> stop lower-priority rules and hand off to Object Manager AI with rule context/instruction.
    if (spec.action_mode === 'dispatch_ai') {
      await recordTriggerRun(store, {
        triggerId: String(row.id),
        projectId: repositoryId,
        dedupKey: `dispatch:${eventId}`,
        eventType,
        deliveryId: context.event.delivery_id ? String(context.event.delivery_id) : null,
        taskId: null,
        dispatchEventId: eventId,
        actionMode: 'dispatch_ai',
        status: 'dispatched_ai',
        reason: reasonText,
        facts,
        nowMs,
      }).catch(() => {});
      options.onDispatchAi?.({
        rule_id: String(row.id),
        rule_name: spec.name,
        instruction: spec.dispatch_ai?.instruction ?? null,
        reason: reasonText,
      });
      return null;
    }

    // Exit 2: ignore (0 LLM).
    if (spec.action_mode === 'ignore' || spec.dispatch_action === 'ignore') {
      await recordTriggerRun(store, {
        triggerId: String(row.id),
        projectId: repositoryId,
        dedupKey: `dispatch:${eventId}`,
        eventType,
        deliveryId: context.event.delivery_id ? String(context.event.delivery_id) : null,
        taskId: null,
        dispatchEventId: eventId,
        actionMode: 'ignore',
        status: 'ignored',
        reason: reasonText,
        facts,
        nowMs,
      }).catch(() => {});
      return { decision: 'ignore', option_ids: [], model: null, reason: reasonText, rule: ruleRef };
    }

    // Exit 3: deterministic script (0 LLM happy path, direct dev fallback on error/escalate).
    if (spec.action_mode === 'script') {
      const outcome = await executeDispatchScriptRule(store, row, spec, {
        eventType,
        dispatchEventId: eventId,
        deliveryId: context.event.delivery_id ? String(context.event.delivery_id) : null,
        facts,
        envelope: getEnvelope(),
        nowMs,
        options: options.triggerOptions,
      });
      if (outcome) {
        if (outcome.status === 'skipped_script' || outcome.status === 'skipped_disabled') {
          continue;
        }
        const stopOnMatch = row.stop_on_match === undefined || row.stop_on_match === null
          ? (spec.stop_on_match !== false)
          : Boolean(row.stop_on_match);
        if (stopOnMatch) {
          return {
            decision: 'ignore',
            option_ids: [],
            model: null,
            reason: outcome.reason || `确定性脚本已处理（${outcome.status}）`,
            rule: ruleRef,
          };
        }
      }
      continue;
    }

    // Exit 4: deterministic task / continuation (`create` | `continue` | `continue_active` | `continue_or_create`).
    const baseDecision = await resolveTaskDispatchRuleDecision(spec, facts, context.continuations, canCreate);
    const decision = baseDecision
      ? {
          ...baseDecision,
          reason: reasonText,
          model: null,
          rule: ruleRef,
        }
      : null;

    if (decision) {
      await recordTriggerRun(store, {
        triggerId: String(row.id),
        projectId: repositoryId,
        dedupKey: `dispatch:${eventId}`,
        eventType,
        deliveryId: context.event.delivery_id ? String(context.event.delivery_id) : null,
        taskId: decision.decision === 'continue' && decision.option_ids[0]
          ? decision.option_ids[0].replace(/^continue:/, '')
          : null,
        dispatchEventId: eventId,
        actionMode: 'task',
        status: decision.decision === 'continue' ? 'continued' : 'created',
        reason: reasonText,
        facts,
        nowMs,
      }).catch(() => {});
      return decision;
    }
  }

  return null;
}

/** True when `actions.run_failed` unified rule (builtin or custom) is active for a project. */
export async function hasActiveActionsFailureRule(store: Store, projectId: string): Promise<boolean> {
  const policy = await readPolicy(store, projectId);
  if (!policy?.enabled) return false;
  if (policy.actions_failures_enabled) return true;
  const [custom] = await store.pg.sql`
    SELECT 1
      FROM project_event_triggers
     WHERE project_id = ${projectId}
       AND event_type = 'actions.run_failed'
       AND state = 'active'
       AND rule_origin <> 'builtin'
     LIMIT 1
  `;
  return Boolean(custom);
}
