import type { Store } from '../storage/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { projectCeiling, type WriteTier } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { isDispatchAutomationEvent } from './builtin-rules.js';
import { resolveEventTriggerActorTier } from './service.js';
import {
  listAutomationRules,
  listAutomationRuns,
  previewDispatchAutomationRule,
  reorderAutomationRules,
  saveAutomationRule,
} from './automation-rules.js';
import {
  adoptRuleSuggestion,
  dismissRuleSuggestion,
  getRuleSuggestion,
  listRuleSuggestions,
} from './suggestions.js';
import {
  AUTOMATION_RULE_MANAGEMENT_COMMAND_SET,
  AUTOMATION_RULE_MANAGEMENT_COMMANDS,
  AUTOMATION_RULE_MANAGEMENT_QUERY_SET,
  AUTOMATION_RULE_MANAGEMENT_QUERIES,
  RULE_SUGGESTION_MANAGEMENT_COMMAND_SET,
  RULE_SUGGESTION_MANAGEMENT_COMMANDS,
  RULE_SUGGESTION_MANAGEMENT_QUERY_SET,
  RULE_SUGGESTION_MANAGEMENT_QUERIES,
} from './types.js';

export {
  AUTOMATION_RULE_MANAGEMENT_COMMAND_SET,
  AUTOMATION_RULE_MANAGEMENT_COMMANDS,
  AUTOMATION_RULE_MANAGEMENT_QUERY_SET,
  AUTOMATION_RULE_MANAGEMENT_QUERIES,
  RULE_SUGGESTION_MANAGEMENT_COMMAND_SET,
  RULE_SUGGESTION_MANAGEMENT_COMMANDS,
  RULE_SUGGESTION_MANAGEMENT_QUERY_SET,
  RULE_SUGGESTION_MANAGEMENT_QUERIES,
};

export const UNIFIED_AUTOMATION_QUERY_SET = new Set<string>([
  ...AUTOMATION_RULE_MANAGEMENT_QUERIES,
  ...RULE_SUGGESTION_MANAGEMENT_QUERIES,
]);

export const UNIFIED_AUTOMATION_COMMAND_SET = new Set<string>([
  ...AUTOMATION_RULE_MANAGEMENT_COMMANDS,
  ...RULE_SUGGESTION_MANAGEMENT_COMMANDS,
]);

export async function runUnifiedAutomationManagementQuery(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
): Promise<Json> {
  authorize(actor, 'tasks.read', { project_id: projectId });

  if (operation === 'preview_event_trigger_script' && typeof args.event === 'string' && isDispatchAutomationEvent(args.event.trim())) {
    const preview = await previewDispatchAutomationRule(store, projectId, {
      event: args.event.trim(),
      action_mode: typeof args.action_mode === 'string' ? args.action_mode : undefined,
      filters: args.filters,
      filter_script: args.filter_script,
      script: args.script,
      permissions: args.permissions,
    });
    return { revision: projectRevision, ...preview } as Json;
  }

  const hasCapability = (cap: string) => {
    try { authorize(actor, cap, { project_id: projectId }); return true; } catch { return false; }
  };
  const safeActorTier = async (): Promise<WriteTier> => {
    try { return await resolveEventTriggerActorTier(store, actor, projectId); } catch { return 'read'; }
  };

  if (operation === 'list_automation_rules') {
    const [listed, policy, actorTier] = await Promise.all([
      listAutomationRules(store, projectId, {
        eventType: typeof args.event_type === 'string' && args.event_type.trim() ? args.event_type.trim() : undefined,
        ruleOrigin: typeof args.rule_origin === 'string' && args.rule_origin.trim() ? args.rule_origin.trim() : undefined,
        actionMode: typeof args.action_mode === 'string' && args.action_mode.trim() ? args.action_mode.trim() : undefined,
        state: typeof args.status === 'string' && args.status.trim() ? args.status.trim() : undefined,
        includeDeleted: args.include_deleted === true,
        offset: typeof args.offset === 'number' ? args.offset : 0,
        limit: typeof args.limit === 'number' ? args.limit : 100,
      }),
      readPolicy(store, projectId),
      safeActorTier(),
    ]);
    return {
      revision: projectRevision,
      ...listed,
      project_capability_ceiling: projectCeiling(store, projectId, policy),
      actor_write_tier: actorTier,
      can_write_config: hasCapability('config.write'),
      can_manage_schedules: hasCapability('schedules.manage'),
    } as unknown as Json;
  }

  if (operation === 'list_automation_runs') {
    const listed = await listAutomationRuns(store, projectId, {
      ruleId: typeof args.rule_id === 'string' && args.rule_id.trim()
        ? args.rule_id.trim()
        : typeof args.trigger_id === 'string' && args.trigger_id.trim()
          ? args.trigger_id.trim()
          : undefined,
      eventType: typeof args.event_type === 'string' && args.event_type.trim() ? args.event_type.trim() : undefined,
      sourceKind: typeof args.source_kind === 'string' && args.source_kind.trim() ? args.source_kind.trim() : undefined,
      outcomeCategory: typeof args.outcome_category === 'string' && args.outcome_category.trim() ? args.outcome_category.trim() : undefined,
      status: typeof args.status === 'string' && args.status.trim() ? args.status.trim() : undefined,
      fromMs: typeof args.from_ms === 'number' ? args.from_ms : undefined,
      untilMs: typeof args.until_ms === 'number' ? args.until_ms : undefined,
      offset: typeof args.offset === 'number' ? args.offset : 0,
      limit: typeof args.limit === 'number' ? args.limit : 50,
    });
    return { revision: projectRevision, ...listed } as unknown as Json;
  }

  if (operation === 'list_rule_suggestions') {
    const actorTier = await safeActorTier();
    const listed = await listRuleSuggestions(store, projectId, {
      status: typeof args.status === 'string' && args.status.trim() ? args.status.trim() : 'pending',
      eventType: typeof args.event_type === 'string' && args.event_type.trim() ? args.event_type.trim() : undefined,
      refresh: args.refresh === true,
      offset: typeof args.offset === 'number' ? args.offset : 0,
      limit: typeof args.limit === 'number' ? args.limit : 30,
      actorTier,
    });
    return {
      revision: projectRevision,
      ...listed,
      can_write_config: hasCapability('config.write'),
      can_manage_schedules: hasCapability('schedules.manage'),
    } as unknown as Json;
  }

  if (operation === 'get_rule_suggestion') {
    const id = typeof args.id === 'string' && args.id.trim()
      ? args.id.trim()
      : typeof args.suggestion_id === 'string' && args.suggestion_id.trim()
        ? args.suggestion_id.trim()
        : '';
    if (!id) return fail(400, 'invalid_management_arguments', 'id');
    const actorTier = await safeActorTier();
    const detail = await getRuleSuggestion(store, projectId, id, { actorTier });
    return {
      revision: projectRevision,
      ...detail,
      can_write_config: hasCapability('config.write'),
      can_manage_schedules: hasCapability('schedules.manage'),
    } as unknown as Json;
  }

  return fail(400, 'unsupported_management_query');
}

export async function executeUnifiedAutomationManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  options: { callerTier?: WriteTier | null; githubUrl?: string } = {},
): Promise<Json> {
  if (operation === 'automation_rule.save') {
    return await saveAutomationRule(store, actor, projectId, args, Date.now, {
      callerTier: options.callerTier,
    }) as unknown as Json;
  }
  if (operation === 'automation_rule.reorder') {
    return await reorderAutomationRules(store, actor, projectId, args, Date.now) as unknown as Json;
  }
  if (operation === 'rule_suggestion.adopt') {
    return await adoptRuleSuggestion(store, actor, projectId, args, Date.now, {
      callerTier: options.callerTier,
      githubUrl: options.githubUrl,
    }) as unknown as Json;
  }
  if (operation === 'rule_suggestion.dismiss') {
    return await dismissRuleSuggestion(store, actor, projectId, args, Date.now) as unknown as Json;
  }
  return fail(400, 'unsupported_management_operation');
}
