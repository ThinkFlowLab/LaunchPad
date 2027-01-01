import type {
  DoubleCapEvaluation,
  GithubPermissionGrant,
  GithubWriteGrantTier,
  PermissionGrantDisplay,
} from '../projects/permission-grant.js';

export const WORKFLOW_DISPATCH_LIMITS = {
  max_allowed_workflows: 20,
  max_allowed_refs: 20,
  max_dispatches_cap: 20,
  default_max_dispatches: 3,
  max_inputs_keys: 20,
  max_input_value_length: 4000,
  max_key_length: 120,
  max_reason_length: 1000,
  max_ref_length: 240,
} as const;

export interface TaskWorkflowDispatchPolicy {
  allowed_workflows: string[];
  allowed_refs?: string[];
  max_dispatches: number;
}

export const EVENT_TRIGGER_MANAGEMENT_QUERIES = [
  'list_event_triggers',
  'list_event_trigger_runs',
  'describe_event_schemas',
  'describe_automation_script_sdk',
  'preview_event_trigger_script',
  'list_event_trigger_script_revisions',
] as const;

export const EVENT_TRIGGER_MANAGEMENT_COMMANDS = [
  'event_trigger.save',
  'event_trigger.pause',
  'event_trigger.resume',
  'event_trigger.delete',
  'event_trigger.rollback_script',
  'event_trigger.apply_script_proposal',
] as const;

export const AUTOMATION_RULE_MANAGEMENT_QUERIES = [
  'list_automation_rules',
  'list_automation_runs',
] as const;

export const AUTOMATION_RULE_MANAGEMENT_COMMANDS = [
  'automation_rule.save',
  'automation_rule.reorder',
] as const;

export const RULE_SUGGESTION_MANAGEMENT_QUERIES = [
  'list_rule_suggestions',
  'get_rule_suggestion',
] as const;

export const RULE_SUGGESTION_MANAGEMENT_COMMANDS = [
  'rule_suggestion.adopt',
  'rule_suggestion.dismiss',
] as const;

export const EVENT_TRIGGER_MANAGEMENT_QUERY_SET = new Set<string>(EVENT_TRIGGER_MANAGEMENT_QUERIES);
export const EVENT_TRIGGER_MANAGEMENT_COMMAND_SET = new Set<string>(EVENT_TRIGGER_MANAGEMENT_COMMANDS);
export const AUTOMATION_RULE_MANAGEMENT_QUERY_SET = new Set<string>(AUTOMATION_RULE_MANAGEMENT_QUERIES);
export const AUTOMATION_RULE_MANAGEMENT_COMMAND_SET = new Set<string>(AUTOMATION_RULE_MANAGEMENT_COMMANDS);
export const RULE_SUGGESTION_MANAGEMENT_QUERY_SET = new Set<string>(RULE_SUGGESTION_MANAGEMENT_QUERIES);
export const RULE_SUGGESTION_MANAGEMENT_COMMAND_SET = new Set<string>(RULE_SUGGESTION_MANAGEMENT_COMMANDS);

export const EVENT_TRIGGER_TYPES = [
  'workflow_run',
  'workflow_job',
  'status',
  'check_run',
  'board_data.uploaded',
] as const;
export type EventTriggerType = (typeof EVENT_TRIGGER_TYPES)[number];

export const DISPATCH_AUTOMATION_EVENT_TYPES = [
  'issue.opened',
  'issue.updated',
  'issue.mention',
  'issue.labeled',
  'issue.linked_pull_request',
  'pull_request.opened',
  'pull_request.synchronize',
  'pull_request.updated',
  'pull_request.mention',
  'pull_request.labeled',
  'pull_request.checks_failed',
  'pull_request.conflicted',
  'pull_request.patrol',
  'review.published',
  'development.stopped',
  'development.continuation',
  'release.manual',
  'actions.run_failed',
  'schedule.due',
] as const;
export type DispatchAutomationEventType = (typeof DISPATCH_AUTOMATION_EVENT_TYPES)[number];

export const AUTOMATION_RULE_EVENT_TYPES = [
  ...EVENT_TRIGGER_TYPES,
  ...DISPATCH_AUTOMATION_EVENT_TYPES,
] as const;
export type AutomationRuleEventType = (typeof AUTOMATION_RULE_EVENT_TYPES)[number];

export const AUTOMATION_RULE_ORIGINS = ['custom', 'builtin', 'migrated_standing', 'suggested'] as const;
export type AutomationRuleOrigin = (typeof AUTOMATION_RULE_ORIGINS)[number];

export const BUILTIN_AUTOMATION_RULE_KEYS = [
  'issue-opened',
  'pull-request-opened',
  'pull-request-push',
  'issue-update',
  'pull-request-update',
  'actions-run-failed',
] as const;
export type BuiltinAutomationRuleKey = (typeof BUILTIN_AUTOMATION_RULE_KEYS)[number];

export const DISPATCH_RULE_ACTIONS = [
  'create',
  'continue',
  'continue_active',
  'continue_or_create',
  'ignore',
] as const;
export type DispatchRuleAction = (typeof DISPATCH_RULE_ACTIONS)[number];

export const RULE_SUGGESTION_STATUSES = ['pending', 'adopted', 'dismissed', 'expired'] as const;
export type RuleSuggestionStatus = (typeof RULE_SUGGESTION_STATUSES)[number];

export const EVENT_TRIGGER_ACTION_MODES = ['task', 'script', 'dispatch_ai', 'ignore'] as const;
export type EventTriggerActionMode = (typeof EVENT_TRIGGER_ACTION_MODES)[number];

export const AUTOMATION_SCRIPT_SELF_HEAL_MODES = ['auto_apply', 'propose_only', 'disabled'] as const;
export type AutomationScriptSelfHealMode = (typeof AUTOMATION_SCRIPT_SELF_HEAL_MODES)[number];

export const EVENT_TRIGGER_STATUS_STATES = ['pending', 'success', 'failure', 'error'] as const;
export type EventTriggerStatusState = (typeof EVENT_TRIGGER_STATUS_STATES)[number];

export const EVENT_TRIGGER_ALLOWED_WRITES = [
  'github',
  'actions_rerun',
  'workflow_dispatch',
  'board_data',
  'review',
  'pull_request',
] as const;
export type EventTriggerAllowedWrite = (typeof EVENT_TRIGGER_ALLOWED_WRITES)[number];

export const EVENT_TRIGGER_CONCLUSIONS = [
  'success',
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
] as const;

export const EVENT_TRIGGER_BOARD_DATA_SOURCES = ['oidc', 'task'] as const;
export type EventTriggerBoardDataSource = (typeof EVENT_TRIGGER_BOARD_DATA_SOURCES)[number];

export const EVENT_TRIGGER_OVERLAP_POLICIES = ['skip', 'queue'] as const;
export type EventTriggerOverlapPolicy = (typeof EVENT_TRIGGER_OVERLAP_POLICIES)[number];

export const EVENT_TRIGGER_TARGET_MODES = ['branch', 'pull_request'] as const;
export type EventTriggerTargetMode = (typeof EVENT_TRIGGER_TARGET_MODES)[number];

export const EVENT_TRIGGER_LIMITS = {
  max_triggers_per_repo: 30,
  max_automation_rules_per_repo: 100,
  default_rule_priority: 100,
  suggested_rule_priority: 150,
  migrated_standing_priority_base: 200,
  min_rule_priority: 1,
  max_rule_priority: 10000,
  max_name_length: 120,
  max_instruction_length: 8000,
  max_dispatch_instruction_length: 4000,
  max_summary_length: 160,
  max_script_summary_length: 500,
  max_workflow_length: 200,
  max_job_name_length: 200,
  max_context_length: 200,
  max_check_name_length: 200,
  max_branch_length: 200,
  max_cooldown_ms: 86_400_000,
  default_cooldown_ms: 60_000,
  max_runs_per_day_cap: 500,
  default_max_runs_per_day: 20,
  max_concurrency: 10,
  default_concurrency: 1,
  max_runs_retained_per_repo: 500,
  default_script_error_escalations_per_day: 5,
  max_script_error_escalations_per_day: 20,
  default_script_auto_heals_per_day: 3,
  max_script_auto_heals_per_day: 10,
} as const;

export interface EventTriggerFilters {
  action?: 'completed';
  workflow?: string;
  job_name?: string;
  context?: string;
  state?: EventTriggerStatusState;
  states?: EventTriggerStatusState[];
  check_name?: string;
  branch?: string;
  conclusions?: string[];
  trigger_events?: string[];
  path_prefix?: string;
  rule_ids?: string[];
  sources?: EventTriggerBoardDataSource[];
  labels_any?: string[];
  labels_none?: string[];
  actor?: string;
}

export interface EventTriggerGuardrails {
  exclude_bot_dispatched: boolean;
  cooldown_ms: number;
  max_runs_per_day: number;
  concurrency: number;
  overlap_policy: EventTriggerOverlapPolicy;
}

export interface EventTriggerTaskConfig {
  instruction: string;
  summary_template?: string;
  target_mode?: EventTriggerTargetMode;
  target_branch?: string;
  writes: EventTriggerAllowedWrite[];
  workflow_dispatch_policy?: TaskWorkflowDispatchPolicy;
  board_data_rule_ids?: string[];
  file_issues?: boolean;
  executor_role?: string | null;
}

export interface EventTriggerScriptConfig {
  code: string;
  fallback_role?: string;
  self_heal_mode?: AutomationScriptSelfHealMode;
  max_auto_heals_per_day?: number;
  updated_summary?: string | null;
  workflow_dispatch_policy?: TaskWorkflowDispatchPolicy;
  board_data_rule_ids?: string[];
}

export interface EventTriggerDispatchAiConfig {
  instruction?: string;
}

export interface EventTriggerSpec {
  name: string;
  enabled: boolean;
  event: AutomationRuleEventType;
  action_mode: EventTriggerActionMode;
  permissions: GithubPermissionGrant;
  priority?: number;
  stop_on_match?: boolean;
  dispatch_action?: DispatchRuleAction;
  role?: string;
  writes?: string[];
  reason?: string;
  standing_revision?: number;
  standing_bypass?: boolean;
  actor_id: string;
  owner_id: string;
  maintainer_id: string;
  filters: EventTriggerFilters;
  filter_script?: string | null;
  max_script_error_escalations_per_day?: number;
  guardrails: EventTriggerGuardrails;
  task?: EventTriggerTaskConfig;
  script?: EventTriggerScriptConfig;
  dispatch_ai?: EventTriggerDispatchAiConfig;
}

export type EventTriggerState = 'active' | 'paused' | 'deleted';

export type EventTriggerRunStatus =
  | 'created'
  | 'continued'
  | 'script_done'
  | 'script_skipped'
  | 'script_escalated'
  | 'script_failed_fallback'
  | 'dispatched_ai'
  | 'ignored'
  | 'skipped_bot_dispatched'
  | 'skipped_cooldown'
  | 'skipped_budget'
  | 'skipped_overlap'
  | 'skipped_dev_active'
  | 'skipped_no_pr'
  | 'skipped_disabled'
  | 'skipped_auth'
  | 'skipped_script'
  | 'skipped_script_error_folded'
  | 'skipped_script_error_circuit_open';

export interface EventTriggerRunRecord {
  id: string;
  trigger_id: string;
  project_id: string;
  dedup_key: string;
  event_type: string;
  delivery_id: string | null;
  task_id: string | null;
  status: EventTriggerRunStatus;
  reason: string | null;
  action_mode?: EventTriggerActionMode | null;
  script_decision?: 'ignore' | 'match' | 'unknown' | 'error' | null;
  script_outcome?: 'done' | 'skip' | 'escalate' | 'error' | null;
  script_revision?: number | null;
  script_duration_ms?: number | null;
  dispatch_event_id?: string | null;
  script_reason?: string | null;
  script_tags?: string[];
  script_error_code?: string | null;
  script_error_line?: number | null;
  script_error_fingerprint?: string | null;
  facts: Record<string, unknown>;
  day: number;
  created_at_ms: number;
  created_at: string;
}

export type AutomationScriptRevisionSource = 'manual' | 'auto_heal' | 'proposal' | 'rollback';
export type AutomationScriptRevisionStatus = 'applied' | 'proposed' | 'rejected' | 'rolled_back';

export interface AutomationScriptRevisionRecord {
  id: string;
  trigger_id: string;
  project_id: string;
  script_revision: number | null;
  previous_revision: number | null;
  source_kind: AutomationScriptRevisionSource;
  status: AutomationScriptRevisionStatus;
  script: string;
  previous_script: string | null;
  script_digest: string;
  summary: string;
  diff_text: string | null;
  source_task_id: string | null;
  failed_event: Record<string, unknown> | null;
  dry_run_comparison: Record<string, unknown> | null;
  actor_id: string;
  day: number;
  created_at_ms: number;
  created_at: string;
}

export interface EventTriggerView {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  enabled: boolean;
  state: EventTriggerState;
  reason: string | null;
  priority: number;
  rule_origin: AutomationRuleOrigin;
  builtin_key: BuiltinAutomationRuleKey | null;
  standing_rule_id: string | null;
  source_suggestion_id: string | null;
  stop_on_match: boolean;
  policy_switch_key: string | null;
  dispatch_action: DispatchRuleAction | null;
  event_category: 'ci_webhook' | 'board_data' | 'issue_pr' | 'actions' | 'other';
  creator_id: string;
  owner_id: string;
  maintainer_id: string;
  actor_id: string;
  approver_id: string | null;
  authorization_revision: number;
  revision: number;
  action_mode: EventTriggerActionMode;
  github_write_tier: GithubWriteGrantTier;
  permissions: GithubPermissionGrant;
  permission_display: PermissionGrantDisplay;
  script_revision: number;
  script_self_heal_mode: AutomationScriptSelfHealMode;
  spec: EventTriggerSpec;
  last_triggered_at: number | null;
  latest_run: EventTriggerRunRecord | null;
  created_at: number;
  updated_at: number;
}

export type AutomationRunOutcomeCategory =
  | 'matched'
  | 'script_done'
  | 'script_fallback'
  | 'dispatched_ai'
  | 'ignored'
  | 'skipped'
  | 'failed';

export interface AutomationRuleRunAuditRecord {
  run_id: string;
  source_kind: 'automation_rule' | 'dispatch_ai' | 'standing_rule' | 'filtered';
  project_id: string;
  rule_id: string | null;
  rule_name: string | null;
  rule_origin: AutomationRuleOrigin | null;
  builtin_key: BuiltinAutomationRuleKey | null;
  standing_rule_id: string | null;
  priority: number | null;
  event_type: string;
  dedup_key: string;
  delivery_id: string | null;
  action_mode: EventTriggerActionMode | null;
  status: string;
  outcome_category: AutomationRunOutcomeCategory;
  reason: string | null;
  task_id: string | null;
  dispatch_event_id: string | null;
  model: string | null;
  dispatch_decision: string | null;
  script_decision: 'ignore' | 'match' | 'unknown' | 'error' | null;
  script_outcome: 'done' | 'skip' | 'escalate' | 'error' | null;
  script_revision: number | null;
  script_duration_ms: number | null;
  script_error_code: string | null;
  script_error_line: number | null;
  object_type: string | null;
  object_number: number | null;
  facts: Record<string, unknown>;
  created_at_ms: number;
  created_at: string;
}

export interface RuleSuggestionSampleEvent {
  event_id: string;
  event_type: string;
  object_type: string | null;
  object_number: number | null;
  summary: string;
  decision: string;
  reason: string;
  model: string;
  url: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface RuleSuggestionCandidateRule {
  name: string;
  event: AutomationRuleEventType;
  priority: number;
  action_mode: EventTriggerActionMode;
  dispatch_action: DispatchRuleAction;
  filters: EventTriggerFilters;
  filter_script: string | null;
  permissions: GithubPermissionGrant;
  role: string | null;
  writes: string[];
  reason: string;
}

export interface AutomationRuleSuggestionView {
  id: string;
  project_id: string;
  pattern_fingerprint: string;
  status: RuleSuggestionStatus;
  event_type: AutomationRuleEventType;
  pattern: EventTriggerFilters;
  decision_kind: DispatchRuleAction;
  suggested_role: string | null;
  suggested_writes: string[];
  suggested_permissions: GithubPermissionGrant;
  permission_display: PermissionGrantDisplay;
  double_cap?: DoubleCapEvaluation;
  candidate_rule: RuleSuggestionCandidateRule;
  window_days: number;
  configured_retention_days: number | null;
  window_start_at: string;
  window_end_at: string;
  total_matches: number;
  consistent_matches: number;
  consistency_ratio: number;
  estimated_ai_calls_saved: number;
  estimated_monthly_ai_calls_saved: number;
  sample_events: RuleSuggestionSampleEvent[];
  adopted_rule_id: string | null;
  adopted_by: string | null;
  adopted_at: string | null;
  dismissed_by: string | null;
  dismissed_at: string | null;
  dismiss_reason: string | null;
  cooldown_until_ms: number | null;
  expired_reason: string | null;
  expired_at: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  created_at: string;
  updated_at: string;
}

export interface BoardDataUploadedTriggerEvent {
  repository_id: string;
  upload_id: string;
  source: EventTriggerBoardDataSource;
  rule_id: string;
  rule_name: string;
  paths: string[];
  total_bytes: number;
  sha256: string;
  task_id?: string | null;
  source_trigger_id?: string | null;
  workflow_ref?: string | null;
  git_ref?: string | null;
  commit_sha?: string | null;
  event_name?: string | null;
  run_id?: string | null;
  run_attempt?: string | null;
  actor?: string | null;
  created_at_ms: number;
}

export interface EventTriggerPreflightWarning {
  code:
    | 'workflow_job_webhook_missing'
    | 'workflow_run_webhook_missing'
    | 'status_webhook_missing'
    | 'check_run_webhook_missing';
  event: 'workflow_job' | 'workflow_run' | 'status' | 'check_run';
  message: string;
}

export interface EventTriggerWebhookPreflight {
  account_type: string | null;
  workflow_run_webhook_ok: boolean | null;
  workflow_job_webhook_ok: boolean | null;
  status_webhook_ok: boolean | null;
  check_run_webhook_ok: boolean | null;
  warnings: EventTriggerPreflightWarning[];
}
