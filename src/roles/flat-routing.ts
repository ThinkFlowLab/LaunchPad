import type { RoleConfiguration } from './definition.js';

export type FlatRoutingCategory =
  | 'pr_issue_review'
  | 'script_fallback'
  | 'single_step_attribution';

export interface FlatSingleRoleRoute {
  flat: true;
  role: string;
  category: FlatRoutingCategory;
  reason: string;
}

export interface TeamCoordinationRoute {
  flat: false;
  reason: string;
}

export type TaskExecutionRoute = FlatSingleRoleRoute | TeamCoordinationRoute;

function normalizeRoleId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function resolveEligibleWorkerRole(
  config: RoleConfiguration,
  preferred: Array<string | null | undefined>,
): string | null {
  const controller = config.controller.role;
  for (const candidate of preferred) {
    const id = normalizeRoleId(candidate);
    if (!id || id === controller) continue;
    const def = config.roles.find(r => r.role_id === id && r.enabled);
    if (def && (def.kind === 'writer' || def.kind === 'observer')) return def.role_id;
  }
  return null;
}

/**
 * Resolves whether a task entering `runTeam` should run flat as a single target role
 * (whitelisted single-responsibility tasks: PR/Issue review, deterministic script fallback,
 * or single-step attribution/testing) or use full Task Manager team coordination (#421 Option A).
 *
 * Security & quality invariants:
 * - Complex code development (`pull_request` write grant, `reviewable_pull_request` endpoint,
 *   `task.development`, `intent: "development"`, `task_type: "develop"`, child tasks, or integration)
 *   NEVER flat-routes; it always runs inside Task Manager team coordination (`dev` + independent
 *   `reviewer`/`test`/`ux` + independent QA).
 * - Flat-routed runs stay inside `runTeam` and retain identical write grants (`spec.grants`),
 *   delivery validation (`validateOwnNomination`), and independent QA gates.
 */
export function resolveFlatSingleRoleRoute(params: {
  task: { kind?: unknown };
  input: Record<string, any>;
  contract?: { endpoint?: string | null; source?: unknown } | null;
  config: RoleConfiguration;
  effectiveWrites: readonly string[];
  entry?: string;
  hasChildren?: boolean;
}): TaskExecutionRoute {
  const { task, input, contract, config, effectiveWrites, entry, hasChildren = false } = params;

  // Hard disqualifiers: only generic `task.request` non-development single-responsibility tasks may flat-route.
  if (String(task.kind ?? '') !== 'task.request') {
    return { flat: false, reason: 'non_generic_task_kind' };
  }
  if (input?.flat_routing === false || input?.execution_mode === 'team') {
    return { flat: false, reason: 'explicit_team_mode' };
  }
  if (hasChildren) {
    return { flat: false, reason: 'has_child_tasks' };
  }
  if (input?.integration) {
    return { flat: false, reason: 'integration_task' };
  }

  const hasPullRequestWrite = effectiveWrites.includes('pull_request');
  const contractEndpoint = typeof contract?.endpoint === 'string' ? contract.endpoint : '';
  const intent = typeof input?.intent === 'string' ? input.intent : '';
  const taskType = typeof input?.task_type === 'string' ? input.task_type : '';

  if (
    hasPullRequestWrite
    || contractEndpoint === 'reviewable_pull_request'
    || intent === 'development'
    || taskType === 'develop'
  ) {
    return { flat: false, reason: 'development_requires_team_coordination' };
  }

  // Whitelist 1: Deterministic script failure / escalate fallback -> target role (default `dev`).
  const isScriptFallback = Boolean(
    typeof input?.source_rule_id === 'string' && input.source_rule_id.trim()
    && input?.script_fallback_context && typeof input.script_fallback_context === 'object',
  );
  if (isScriptFallback) {
    const role = resolveEligibleWorkerRole(config, [input.direct_executor_role, input.executor_role, 'dev']);
    if (!role) return { flat: false, reason: 'fallback_role_unavailable' };
    return {
      flat: true,
      role,
      category: 'script_fallback',
      reason: `Deterministic script fallback routes directly to ${role}`,
    };
  }

  // Whitelist 2: PR / Issue review -> `reviewer`.
  const hasReviewWrite = effectiveWrites.includes('review');
  const targetType = typeof input?.target?.type === 'string' ? input.target.type : '';
  const isReviewSignal =
    contractEndpoint === 'review'
    || intent === 'review'
    || taskType === 'review'
    || input?.delivery === 'review'
    || ((entry === 'review' || hasReviewWrite) && (targetType === 'pr' || targetType === 'issue'));

  if (isReviewSignal) {
    const role = resolveEligibleWorkerRole(config, ['reviewer']);
    if (!role) return { flat: false, reason: 'reviewer_role_unavailable' };
    return {
      flat: true,
      role,
      category: 'pr_issue_review',
      reason: `Single-responsibility ${targetType || 'object'} review routes directly to ${role}`,
    };
  }

  // Whitelist 3: Single-step attribution / diagnostics / standalone test -> target worker role (`dev` or `test`).
  if (!hasReviewWrite) {
    const contractSourceType = typeof contract?.source === 'object' && contract?.source
      ? String((contract.source as { type?: unknown }).type ?? '')
      : '';
    const isActionsFailure = Boolean(input?.actions_failure) || contractSourceType === 'actions.run_failed';
    const isPrCheckFailure =
      input?.trigger?.kind === 'pull_request.checks_failed'
      || input?.context?.event_type === 'pull_request.checks_failed';
    const isStandaloneTest = intent === 'test' || taskType === 'test';
    const isTriageAttribution = taskType === 'triage' || taskType === 'issue_ops';
    const isEventTriggerReport = Boolean(input?.event_trigger_id) && contractEndpoint === 'report';

    if (isActionsFailure || isPrCheckFailure) {
      const role = resolveEligibleWorkerRole(config, [input?.suggested_role, 'dev']);
      if (!role) return { flat: false, reason: 'attribution_role_unavailable' };
      return {
        flat: true,
        role,
        category: 'single_step_attribution',
        reason: `Single-step CI/check attribution routes directly to ${role}`,
      };
    }

    if (isStandaloneTest) {
      const role = resolveEligibleWorkerRole(config, [input?.suggested_role, 'test', 'dev']);
      if (!role) return { flat: false, reason: 'test_role_unavailable' };
      return {
        flat: true,
        role,
        category: 'single_step_attribution',
        reason: `Single-step test execution routes directly to ${role}`,
      };
    }

    if (isTriageAttribution || isEventTriggerReport) {
      const role = resolveEligibleWorkerRole(config, [input?.executor_role, input?.suggested_role, 'dev']);
      if (!role) return { flat: false, reason: 'attribution_role_unavailable' };
      return {
        flat: true,
        role,
        category: 'single_step_attribution',
        reason: `Single-step ${isEventTriggerReport ? 'event-trigger' : taskType} attribution routes directly to ${role}`,
      };
    }
  }

  return { flat: false, reason: 'default_team_coordination' };
}
