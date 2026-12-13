export type PrLifecycleState = 'open' | 'closed' | 'merged';
export type MergeableState = 'clean' | 'dirty' | 'blocked' | 'unknown';
export type HumanParticipantsTier = 'zero' | 'one' | 'two_plus';
export type HighRiskSource = 'heuristic' | 'ai_classifier' | 'hard_floor';
export type AiReviewVerdict = 'clean' | 'suggestions_only' | 'must_fix' | 'unknown';
export type SecurityVerdict = 'clean' | 'findings' | 'unknown';
export type PrMetricsSource = 'webhook' | 'backfill';

export type PrLifecycleEventType =
  | 'opened'
  | 'ready_for_review'
  | 'converted_to_draft'
  | 'synchronize'
  | 'ai_review_completed'
  | 'bot_approved'
  | 'human_review_commented'
  | 'human_changes_requested'
  | 'human_approved'
  | 'review_dismissed'
  | 'sticky_approval_preserved'
  | 'merged'
  | 'closed'
  | 'reopened'
  | 'deployed';

export type PrOutcomeKind =
  | 'revert'
  | 'fix_forward'
  | 'incident_issue'
  | 'nightly_regression'
  | 'release_block';

export type PrOutcomeEvidenceType = 'pr' | 'issue' | 'commit' | 'workflow_run' | 'release' | 'manual';

export type PrOutcomeConfidence = 'deterministic' | 'inferred' | 'manual_confirmed' | 'manual_dismissed';

export type MainCiStatus = 'healthy' | 'broken' | 'recovering' | 'unknown';

export type BackfillJobStatus = 'pending' | 'running' | 'completed' | 'paused' | 'failed';
export type BackfillPauseReason = 'rate_limited' | 'permission' | 'retry_wait' | 'yielding';

export type DeliveryWindow = '7d' | '30d' | '90d' | '180d';

export type DeliveryHealthStatus = 'healthy' | 'attention' | 'breached';

export const DELIVERY_WINDOWS: readonly DeliveryWindow[] = ['7d', '30d', '90d', '180d'] as const;

export const PR_OUTCOME_KINDS: readonly PrOutcomeKind[] = [
  'revert',
  'fix_forward',
  'incident_issue',
  'nightly_regression',
  'release_block',
] as const;

export const PR_OUTCOME_EVIDENCE_TYPES: readonly PrOutcomeEvidenceType[] = [
  'pr',
  'issue',
  'commit',
  'workflow_run',
  'release',
  'manual',
] as const;

export const PR_OUTCOME_CONFIDENCES: readonly PrOutcomeConfidence[] = [
  'deterministic',
  'inferred',
  'manual_confirmed',
  'manual_dismissed',
] as const;

export const DEFAULT_MERGE_P90_TARGET_HOURS = 72;
export const DEFAULT_CONFLICT_RATIO_TARGET_PCT = 20;
export const DEFAULT_HIGH_RISK_SLA_HOURS = 24;
export const DEFAULT_MAIN_CI_RED_SLA_HOURS = 2;
export const DEFAULT_NIGHTLY_CONSECUTIVE_FAILURES_THRESHOLD = 2;
export const DEFAULT_NIGHTLY_STALE_GAP_HOURS = 36;
export const DEFAULT_NIGHTLY_MIN_DAYS_7D = 6;
export const DEFAULT_RELEASE_OVERDUE_DAYS_THRESHOLD = 2;
export const DEFAULT_BACKFILL_LOOKBACK_DAYS = 180;

export interface HighRiskPatternRule {
  id: string;
  label: string;
  pattern: string;
}

export const DEFAULT_HIGH_RISK_RULES: readonly HighRiskPatternRule[] = [
  {
    id: 'workflows_ci',
    label: 'CI/工作流配置',
    pattern: '(^|/)\\.github/workflows/',
  },
  {
    id: 'release_deploy_scripts',
    label: '发版与部署脚本',
    pattern: '(^|/)(?:scripts?/)?(?:release|deploy)[^/]*\\.(?:sh|mjs|js|ts|py|ya?ml)$',
  },
  {
    id: 'auth_credentials_security',
    label: '凭据与鉴权安全',
    pattern: '(^|/)(?:auth|oauth|rbac|acl|security|secrets?|credentials?|tokens?|crypto|cipher|kms|jwt|permissions?)([/._-]|$)',
  },
  {
    id: 'legal_compliance',
    label: '法务与合规协议',
    pattern: '(^|/)(?:LICENSE|LICENCE|COPYING|NOTICE|PATENTS|THIRD[_-]PARTY|LEGAL)(\\.[^/]+)?$',
  },
  {
    id: 'embedded_third_party',
    label: '第三方内嵌依赖',
    pattern: '(^|/)(?:vendor|third[_-]party|thirdparty|external[_-]deps|submodules)/',
  },
] as const;

export interface RepositoryDeliveryHealthRow {
  repository_id: string;
  default_branch: string;
  main_ci_status: MainCiStatus;
  main_ci_broken_since: string | null;
  main_ci_broken_sha: string | null;
  main_ci_failing_workflows: string[];
  main_ci_workflow_states: Record<string, { status: 'healthy' | 'failing'; sha: string | null; concluded_at: string; name: string }>;
  main_ci_last_green_at: string | null;
  main_ci_last_green_sha: string | null;
  release_cadence_days: number | null;
  next_planned_release_at: string | null;
  last_release_tag: string | null;
  last_release_at: string | null;
  release_overdue_days: number | null;
  merge_p90_target_hours: number;
  conflict_ratio_target_pct: number;
  high_risk_sla_hours: number;
  main_ci_red_sla_hours: number;
  high_risk_patterns: string[];
  updated_at: string;
}

export interface RepositoryNightlyHealthRow {
  repository_id: string;
  workflow_path: string;
  workflow_name: string;
  is_primary: boolean;
  enabled: boolean;
  runs_7d_total: number;
  runs_7d_passed: number;
  distinct_days_7d: number;
  consecutive_failures: number;
  last_run_id: number | null;
  last_run_conclusion: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_success_sha: string | null;
  updated_at: string;
}

export interface PrOutcomeAttributionRow {
  id: string;
  repository_id: string;
  target_pr_number: number;
  outcome_kind: PrOutcomeKind;
  evidence_type: PrOutcomeEvidenceType;
  evidence_ref: string;
  confidence: PrOutcomeConfidence;
  reason: string;
  detected_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

export interface BackfillJobRow {
  repository_id: string;
  status: BackfillJobStatus;
  lookback_days: number;
  cursor: string | null;
  scanned_prs: number;
  attributed_outcomes: number;
  last_error: string | null;
  next_run_at: number;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export interface DeliveryBreachItem {
  code:
    | 'revert_attention'
    | 'revert_rate_spike'
    | 'merge_p90_exceeded'
    | 'nightly_consecutive_failures'
    | 'nightly_stale_gap'
    | 'nightly_under_run'
    | 'release_overdue'
    | 'high_risk_pr_stale'
    | 'conflict_ratio_exceeded'
    | 'main_ci_red_exceeded';
  severity: 'breach' | 'attention';
  label: string;
  detail: string;
  workflow_path?: string;
}

export interface NightlyWorkflowSnapshot {
  workflow_path: string;
  workflow_name: string;
  is_primary: boolean;
  enabled: boolean;
  runs_7d_total: number;
  runs_7d_passed: number;
  pass_rate_7d: number | null;
  distinct_days_7d: number;
  consecutive_failures: number;
  last_run_id: number | null;
  last_run_conclusion: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_success_sha: string | null;
  hours_since_last_run: number | null;
  consecutive_failures_breached: boolean;
  stale_gap_breached: boolean;
  under_run_7d_breached: boolean;
  breached: boolean;
  regression_candidates: Array<{
    pr_number: number;
    title: string;
    merged_at: string;
    merge_commit_sha: string | null;
  }>;
}

export interface StaleHighRiskPrItem {
  pr_number: number;
  title: string;
  age_hours: number;
  ready_for_review_at: string;
  high_risk_source: HighRiskSource | null;
  high_risk_reasons: string[];
  mergeable_state: MergeableState;
  author_login: string | null;
  head_ref: string;
  is_bot_pr: boolean;
}

export interface ConflictedPrItem {
  pr_number: number;
  title: string;
  age_hours: number;
  is_high_risk: boolean;
  author_login: string | null;
  head_ref: string;
  is_bot_pr: boolean;
}

export interface RepositoryDeliveryGuardrails {
  repository_id: string;
  default_branch: string;
  sampled_at: string;
  main_ci: {
    status: MainCiStatus;
    broken_since: string | null;
    broken_sha: string | null;
    failing_workflows: string[];
    last_green_at: string | null;
    last_green_sha: string | null;
    red_duration_hours: number;
    sla_hours: number;
    breached: boolean;
  };
  high_risk_stale: {
    count: number;
    sla_hours: number;
    breached: boolean;
    pr_numbers: number[];
    items: StaleHighRiskPrItem[];
  };
  open_conflicts: {
    open_non_draft_count: number;
    conflicted_count: number;
    conflict_ratio_pct: number;
    target_pct: number;
    breached: boolean;
    pr_numbers: number[];
    items: ConflictedPrItem[];
  };
}

export interface RepositoryDeliverySnapshot {
  repository_id: string;
  full_name: string;
  default_branch: string;
  window: DeliveryWindow;
  sampled_at: string;
  health_status: DeliveryHealthStatus;
  breaches: DeliveryBreachItem[];
  settings: {
    merge_p90_target_hours: number;
    conflict_ratio_target_pct: number;
    high_risk_sla_hours: number;
    main_ci_red_sla_hours: number;
    release_cadence_days: number | null;
    next_planned_release_at: string | null;
    high_risk_patterns: string[];
  };
  quality: {
    merged_7d_default: number;
    merged_30d_default: number;
    reverts_7d_count: number;
    reverts_7d_rate_per_1k: number;
    reverts_30d_count: number;
    reverts_30d_rate_per_1k: number;
    baseline_revert_rate_per_1k: number;
    fix_forward_30d_count: number;
    incident_30d_count: number;
    attention: boolean;
    breached: boolean;
  };
  velocity: {
    merged_7d_count: number;
    merged_30d_count: number;
    merged_window_count: number;
    merge_time_p50_hours: number | null;
    merge_time_p90_hours: number | null;
    merge_time_window_p50_hours: number | null;
    merge_time_window_p90_hours: number | null;
    review_rounds_p95: number | null;
    wait_for_approval_p50_hours: number | null;
    merge_p90_target_hours: number;
    breached: boolean;
  };
  nightly: {
    workflows: NightlyWorkflowSnapshot[];
    primary: NightlyWorkflowSnapshot | null;
    breached_count: number;
    breached: boolean;
  };
  release: {
    cadence_days: number | null;
    next_planned_release_at: string | null;
    last_release_tag: string | null;
    last_release_at: string | null;
    overdue_days: number | null;
    overdue_threshold_days: number;
    breached: boolean;
  };
  guardrails: {
    high_risk_stale: RepositoryDeliveryGuardrails['high_risk_stale'];
    open_conflicts: RepositoryDeliveryGuardrails['open_conflicts'];
    main_ci: RepositoryDeliveryGuardrails['main_ci'];
  };
  formal_approval: {
    report_only: true;
    merged_7d_count: number;
    formal_approved_7d_count: number;
    formal_approved_7d_rate_pct: number | null;
    human_approved_7d_count: number;
    human_approved_7d_rate_pct: number | null;
    ai_approved_7d_count: number;
    ai_approved_7d_rate_pct: number | null;
    merged_window_count: number;
    formal_approved_window_count: number;
    formal_approved_window_rate_pct: number | null;
    human_approved_window_count: number;
    human_approved_window_rate_pct: number | null;
    ai_approved_window_count: number;
    ai_approved_window_rate_pct: number | null;
    ai_only_window_count: number;
    both_window_count: number;
  };
  change_size_reference: {
    reference_only: true;
    sample_count: number;
    median_changed_lines: number | null;
    over_200_lines_pct: number | null;
    median_changed_files: number | null;
  };
  backfill: {
    status: BackfillJobStatus | 'not_started';
    pause_reason: BackfillPauseReason | null;
    lookback_days: number;
    scanned_prs: number;
    attributed_outcomes: number;
    finished_at: string | null;
    last_error: string | null;
  };
}

export interface DeliveryTimeseriesPoint {
  week_start: string;
  merged_count: number;
  merge_p50_hours: number | null;
  merge_p90_hours: number | null;
  reverts_count: number;
  revert_rate_per_1k: number;
  fix_forward_count: number;
  formal_approved_rate_pct: number | null;
  human_approved_rate_pct: number | null;
  ai_approved_rate_pct: number | null;
}

export interface CrossRepoDeliveryRow {
  repository_id: string;
  full_name: string;
  default_branch: string;
  health_status: DeliveryHealthStatus;
  breach_count: number;
  attention_count: number;
  breaches: DeliveryBreachItem[];
  merged_7d: number;
  merge_p50_hours: number | null;
  merge_p90_hours: number | null;
  merge_p90_target_hours: number;
  merge_p90_breached: boolean;
  reverts_7d_count: number;
  reverts_7d_rate_per_1k: number;
  reverts_30d_count: number;
  reverts_30d_rate_per_1k: number;
  fix_forward_30d_count: number;
  revert_attention: boolean;
  revert_breached: boolean;
  high_risk_stale_count: number;
  high_risk_stale_breached: boolean;
  open_non_draft_count: number;
  conflicted_count: number;
  conflict_ratio_pct: number;
  conflict_breached: boolean;
  main_ci_status: MainCiStatus;
  main_ci_red_hours: number;
  main_ci_breached: boolean;
  nightly_count: number;
  nightly_breached_count: number;
  primary_nightly: {
    workflow_path: string;
    workflow_name: string;
    pass_rate_7d: number | null;
    runs_7d_passed: number;
    runs_7d_total: number;
    consecutive_failures: number;
    distinct_days_7d: number;
    hours_since_last_run: number | null;
    breached: boolean;
  } | null;
  release_last_tag: string | null;
  release_last_at: string | null;
  release_cadence_days: number | null;
  release_overdue_days: number | null;
  release_breached: boolean;
  formal_approved_rate_pct: number | null;
  human_approved_rate_pct: number | null;
  ai_approved_rate_pct: number | null;
  backfill_status: BackfillJobStatus | 'not_started';
}

export interface CrossRepoDeliverySnapshot {
  sampled_at: string;
  window: DeliveryWindow;
  totals: {
    repositories: number;
    breached: number;
    attention: number;
    healthy: number;
    merged_7d: number;
    reverts_7d: number;
    reverts_30d: number;
    fix_forward_30d: number;
    high_risk_stale_total: number;
    open_non_draft_total: number;
    conflicted_total: number;
    main_ci_red_repos: number;
    nightly_breached_repos: number;
  };
  repositories: CrossRepoDeliveryRow[];
}

export interface DeliveryMetricsSettingsPatch {
  default_branch?: string;
  release_cadence_days?: number | null;
  next_planned_release_at?: string | null;
  merge_p90_target_hours?: number;
  conflict_ratio_target_pct?: number;
  high_risk_sla_hours?: number;
  main_ci_red_sla_hours?: number;
  high_risk_patterns?: string[];
  nightly_workflows?: Array<{
    workflow_path: string;
    workflow_name?: string;
    is_primary?: boolean;
    enabled?: boolean;
  }>;
}

export interface PublicBoardDeliveryHealth {
  schema_version: 1;
  sampled_at: string;
  default_branch: string;
  health_status: DeliveryHealthStatus;
  breaches: DeliveryBreachItem[];
  quality: RepositoryDeliverySnapshot['quality'];
  velocity: RepositoryDeliverySnapshot['velocity'];
  nightly: {
    workflows: Array<Omit<NightlyWorkflowSnapshot, 'regression_candidates'> & { regression_candidates_count: number }>;
    primary: (Omit<NightlyWorkflowSnapshot, 'regression_candidates'> & { regression_candidates_count: number }) | null;
    breached_count: number;
    breached: boolean;
  };
  release: RepositoryDeliverySnapshot['release'];
  guardrails: {
    high_risk_stale: {
      count: number;
      sla_hours: number;
      breached: boolean;
      pr_numbers: number[];
    };
    open_conflicts: {
      open_non_draft_count: number;
      conflicted_count: number;
      conflict_ratio_pct: number;
      target_pct: number;
      breached: boolean;
      pr_numbers: number[];
    };
    main_ci: {
      status: MainCiStatus;
      broken_since: string | null;
      failing_workflows: string[];
      last_green_at: string | null;
      red_duration_hours: number;
      sla_hours: number;
      breached: boolean;
    };
  };
  formal_approval: RepositoryDeliverySnapshot['formal_approval'];
  change_size_reference: RepositoryDeliverySnapshot['change_size_reference'];
  weekly_trend: DeliveryTimeseriesPoint[];
}
