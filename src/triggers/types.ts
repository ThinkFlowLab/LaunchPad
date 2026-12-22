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
  'preview_event_trigger_script',
] as const;

export const EVENT_TRIGGER_MANAGEMENT_COMMANDS = [
  'event_trigger.save',
  'event_trigger.pause',
  'event_trigger.resume',
  'event_trigger.delete',
] as const;

export const EVENT_TRIGGER_MANAGEMENT_QUERY_SET = new Set<string>(EVENT_TRIGGER_MANAGEMENT_QUERIES);
export const EVENT_TRIGGER_MANAGEMENT_COMMAND_SET = new Set<string>(EVENT_TRIGGER_MANAGEMENT_COMMANDS);

export const EVENT_TRIGGER_TYPES = ['workflow_run', 'workflow_job', 'board_data.uploaded'] as const;
export type EventTriggerType = (typeof EVENT_TRIGGER_TYPES)[number];

export const EVENT_TRIGGER_ALLOWED_WRITES = [
  'github',
  'actions_rerun',
  'workflow_dispatch',
  'board_data',
  'review',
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
  max_name_length: 120,
  max_instruction_length: 8000,
  max_summary_length: 160,
  max_workflow_length: 200,
  max_job_name_length: 200,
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
} as const;

export interface EventTriggerFilters {
  action?: 'completed';
  workflow?: string;
  job_name?: string;
  branch?: string;
  conclusions?: string[];
  trigger_events?: string[];
  path_prefix?: string;
  rule_ids?: string[];
  sources?: EventTriggerBoardDataSource[];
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

export interface EventTriggerSpec {
  name: string;
  enabled: boolean;
  event: EventTriggerType;
  actor_id: string;
  owner_id: string;
  maintainer_id: string;
  filters: EventTriggerFilters;
  filter_script?: string | null;
  max_script_error_escalations_per_day?: number;
  guardrails: EventTriggerGuardrails;
  task: EventTriggerTaskConfig;
}

export type EventTriggerState = 'active' | 'paused' | 'deleted';

export type EventTriggerRunStatus =
  | 'created'
  | 'skipped_bot_dispatched'
  | 'skipped_cooldown'
  | 'skipped_budget'
  | 'skipped_overlap'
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
  script_decision?: 'ignore' | 'match' | 'unknown' | 'error' | null;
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

export interface EventTriggerView {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  enabled: boolean;
  state: EventTriggerState;
  reason: string | null;
  creator_id: string;
  owner_id: string;
  maintainer_id: string;
  actor_id: string;
  approver_id: string | null;
  authorization_revision: number;
  revision: number;
  spec: EventTriggerSpec;
  last_triggered_at: number | null;
  latest_run: EventTriggerRunRecord | null;
  created_at: number;
  updated_at: number;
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
  code: 'workflow_job_webhook_missing' | 'workflow_run_webhook_missing';
  event: 'workflow_job' | 'workflow_run';
  message: string;
}

export interface EventTriggerWebhookPreflight {
  account_type: string | null;
  workflow_run_webhook_ok: boolean | null;
  workflow_job_webhook_ok: boolean | null;
  warnings: EventTriggerPreflightWarning[];
}
