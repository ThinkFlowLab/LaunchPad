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
export type AgingBucketKey = 'lt_24h' | 'd1_3' | 'd3_7' | 'gt_7d';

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
  observability: DeliveryObservability;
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
  opened_count: number | null;
  closed_unmerged_count: number | null;
  ttfr_p50_hours: number | null;
  ttfr_p90_hours: number | null;
  feedback_within_30m_pct: number | null;
  feedback_within_1h_pct: number | null;
  conflict_ratio_pct: number | null;
  ever_conflicted_rate_pct: number | null;
  review_coverage_rate_pct: number | null;
  bare_merge_rate_pct: number | null;
  ai_resolution_rate_pct: number | null;
  ai_dismissed_rate_pct: number | null;
  issue_created_count: number | null;
  issue_closed_count: number | null;
  issue_close_p50_hours: number | null;
  ci_first_pass_rate_pct: number | null;
  ci_rerun_rate_pct: number | null;
  ci_duration_p50_hours: number | null;
}

export type DeliveryWindowRange = { from: string; to: string };

export interface DwellMetricSummary {
  samples: number;
  p50_hours: number | null;
  p90_hours: number | null;
}

export interface TtfrSummary extends DwellMetricSummary {
  within_30m_pct: number | null;
  within_1h_pct: number | null;
  working_hours: DwellMetricSummary;
  non_working_hours: DwellMetricSummary;
}

export interface AuthorKindSummary {
  prs: number;
  share_pct: number | null;
  merged: number;
  closed_unmerged: number;
  adoption_rate_pct: number | null;
  multi_round_prs: number;
  multi_round_adoption_rate_pct: number | null;
  median_changed_lines: number | null;
  reverts: number;
  revert_rate_per_1k: number | null;
}

export interface AgingPrItem {
  pr_number: number;
  title: string;
  age_hours: number;
  is_draft: boolean;
  is_bot_pr: boolean;
  author_login: string | null;
  mergeable_state: MergeableState;
  waiting_on: 'conflict' | 'author' | 'ci' | 'review';
  review_rounds: number;
  latest_ai_review_verdict: string | null;
}

export interface ConflictHotspotItem {
  path: string;
  pr_count: number;
  concurrent_pr_count: number;
  conflicted_pr_count: number;
}

export interface AiReviewFindingItem {
  id: string;
  pr_number: number;
  comment_id: number | null;
  format: string;
  actionable: boolean;
  severity: string | null;
  title: string;
  resolved: boolean;
  resolved_at: string | null;
  dismissed: boolean;
  created_at: string;
}

export interface IssueLifecycleItem {
  issue_number: number;
  title: string;
  state: 'open' | 'closed';
  is_bot_issue: boolean;
  created_at: string;
  closed_at: string | null;
  first_effective_response_at: string | null;
  ttfr_hours: number | null;
  close_cycle_hours: number | null;
  reopened_count: number;
  waiting_human: boolean;
}

export interface CiGateRunSummary {
  pr_number: number | null;
  head_sha: string | null;
  workflow_name: string;
  run_attempt: number;
  conclusion: string;
  duration_hours: number | null;
  concluded_at: string;
}

export interface AiTaskRoiRow {
  category: 'issue_review' | 'pr_review' | 'dev_pr' | 'other';
  tasks: number;
  avg_e2e_hours: number | null;
  p50_execution_hours: number | null;
  model_requests: number;
  cache_hit_rate_pct: number | null;
  cost_by_currency: Array<{ currency: string; amount: number }>;
  avg_cost_by_currency: Array<{ currency: string; amount: number }>;
}

export interface EffectiveThroughput {
  merge_from: string;
  merge_to: string;
  samples: number;
  effective: number | null;
  reverted: number;
  revert_rate_per_1k: number | null;
}

export interface DeliveryObservability {
  definitions_version: string;
  window: { from: string; to: string; days: number };
  funnel: {
    throughput_30d: EffectiveThroughput;
    opened: number;
    opened_default: number;
    merged_default: number;
    merged_other: number;
    closed_unmerged: number;
    closed_unmerged_rate_pct: number | null;
    net_backlog_change: number;
    human: AuthorKindSummary;
    bot: AuthorKindSummary;
  };
  wip: {
    open_total: number;
    draft: number;
    non_draft: number;
    waiting_review: number;
    waiting_author: number;
    waiting_ci: number;
    conflicted: number;
    aging_buckets: Record<AgingBucketKey, number>;
    oldest: AgingPrItem[];
  };
  dwell: {
    draft_to_ready: DwellMetricSummary;
    ready_to_merge: DwellMetricSummary;
    ttfr: TtfrSummary;
    review_to_approval: DwellMetricSummary;
    approval_to_merge: DwellMetricSummary;
    review_rounds: { samples: number; p50: number | null; p95: number | null };
    changes_requested_rate_pct: number | null;
    changes_requested_samples: number;
  };
  conflicts: {
    open_non_draft: number;
    conflicted: number;
    open_conflict_ratio_pct: number | null;
    ever_conflicted_merged_samples: number;
    ever_conflicted_rate_pct: number | null;
    resolution_count: { samples: number; p50: number | null; p90: number | null };
    hotspots: ConflictHotspotItem[];
    hotspots_available: boolean;
  };
  quality_review: {
    merged_default_samples: number;
    review_coverage_rate_pct: number | null;
    bare_merge_rate_pct: number | null;
    bare_merge_count: number;
    formal_approved_rate_pct: number | null;
    human_approved_rate_pct: number | null;
    ai_approved_rate_pct: number | null;
    fix_forward_count: number;
    short_term_rework_files: Array<{ path: string; count: number }>;
  };
  ai_review: {
    available: boolean;
    findings_total: number;
    must_fix_total: number;
    resolved_total: number;
    must_fix_resolved_total: number;
    dismissed_total: number;
    resolution_rate_pct: number | null;
    must_fix_resolution_rate_pct: number | null;
    dismissed_rate_pct: number | null;
    avg_blocking_per_pr: number | null;
    merged_context_prs: number;
  };
  issues: {
    available: boolean;
    opened: number | null;
    closed: number | null;
    open_backlog: number | null;
    net_change: number | null;
    response_coverage_pct: number | null;
    ttfr: TtfrSummary;
    close_cycle: DwellMetricSummary;
    lead_time: DwellMetricSummary;
    waiting_human_avg_hours: number | null;
    waiting_human_p90_hours: number | null;
  };
  ci_gate: {
    available: boolean;
    first_pass_rate_pct: number | null;
    rerun_waste_rate_pct: number | null;
    duration: DwellMetricSummary;
    runs: number;
    queue_exit_rate_pct: number | null;
    queue_exit_available: boolean;
  };
  ai_roi: {
    non_working_share_pct: number | null;
    non_working_samples: number;
    tasks: AiTaskRoiRow[];
  };
  notes: string[];
}

export interface DeliveryMetricComparisonRow {
  id: string;
  label: string;
  category: string;
  unit: string;
  base: number | null;
  compare: number | null;
  absolute_delta: number | null;
  relative_delta_pct: number | null;
  base_samples: number | null;
  compare_samples: number | null;
}

export interface DeliveryComparisonResponse {
  definitions_version: string;
  base: DeliveryWindowRange;
  compare: DeliveryWindowRange;
  rows: DeliveryMetricComparisonRow[];
}

export type EfficiencyLampStatus = 'green' | 'yellow' | 'red' | 'gray';

export interface EfficiencyHeadlineMetric {
  key: 'ready_to_merge' | 'review_round_trip' | 'ai_review_dismissal' | 'ci_first_pass';
  value: number | null;
  baseline: number | null;
  unit: 'hours' | 'pct' | 'rounds';
  /** lower_is_better: value / baseline; higher_is_better: baseline / value. Both express risk vs the repo baseline. */
  direction: 'lower_is_better' | 'higher_is_better';
  ratio: number | null;
  status: EfficiencyLampStatus;
  sample_count: number;
  baseline_sample_count: number;
  details: Record<string, number | null>;
}

export interface CrossRepoEfficiencyHeadline {
  window: { name: DeliveryWindow; days: number; from: string; to: string; baseline_from: string; baseline_to: string };
  merged_current: number;
  merged_baseline: number;
  /** True when both the current and baseline windows contain at least 10 merged default-branch PRs. */
  sufficient: boolean;
  rollback_escape: boolean;
  metrics: EfficiencyHeadlineMetric[];
}

export interface CrossRepoDeliveryRow {
  throughput_30d: EffectiveThroughput;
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
  public_board_url: string | null;
  headline?: CrossRepoEfficiencyHeadline;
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

/** Aggregate-only observability subset safe for the public board (no PR titles, logins, paths or task ids). */
export interface PublicBoardObservability {
  definitions_version: string;
  window: { from: string; to: string; days: number };
  funnel: DeliveryObservability['funnel'];
  wip: Omit<DeliveryObservability['wip'], 'oldest'>;
  dwell: DeliveryObservability['dwell'];
  conflicts: {
    open_non_draft: number;
    conflicted: number;
    open_conflict_ratio_pct: number | null;
    ever_conflicted_merged_samples: number;
    ever_conflicted_rate_pct: number | null;
    resolution_count: { samples: number; p50: number | null; p90: number | null };
    hotspots_available: boolean;
    hotspots_count: number;
  };
  quality_review: Omit<DeliveryObservability['quality_review'], 'short_term_rework_files' | 'fix_forward_count'> & {
    short_term_rework_files_count: number;
  };
  ai_review: DeliveryObservability['ai_review'];
  issues: DeliveryObservability['issues'];
  ci_gate: DeliveryObservability['ci_gate'];
  ai_roi: Omit<DeliveryObservability['ai_roi'], 'tasks'>;
  notes: string[];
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
  observability?: PublicBoardObservability;
  weekly_trend: DeliveryTimeseriesPoint[];
}
