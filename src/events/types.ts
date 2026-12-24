import type { Json } from '../core/security.js';

export const EVENT_FILTER_DECISIONS = ['ignore', 'match', 'unknown', 'error'] as const;
export type EventFilterDecision = (typeof EVENT_FILTER_DECISIONS)[number];
export const EVENT_FILTER_DECISION_SET: ReadonlySet<string> = new Set(EVENT_FILTER_DECISIONS);

export type EventFilterErrorCode =
  | 'script_too_large'
  | 'event_too_large'
  | 'syntax_error'
  | 'missing_filter_function'
  | 'runtime_error'
  | 'timeout'
  | 'memory_limit'
  | 'invalid_return'
  | 'sandbox_error';

export const EVENT_FILTER_LIMITS = {
  max_script_bytes: 16 * 1024,
  max_event_bytes: 128 * 1024,
  memory_limit_bytes: 16 * 1024 * 1024,
  max_stack_bytes: 512 * 1024,
  min_timeout_ms: 50,
  default_timeout_ms: 80,
  max_timeout_ms: 100,
  max_reason_chars: 240,
  max_tags: 10,
  max_tag_chars: 40,
  min_error_escalations_per_day: 1,
  default_error_escalations_per_day: 5,
  max_error_escalations_per_day: 20,
  max_dry_run_events: 500,
  dry_run_total_budget_ms: 6_000,
} as const;

export const EVENT_SURFACES = [
  'channel_subscription',
  'personal_subscription',
  'project_trigger',
  'personal_delegate',
  'notification_subscription',
  'task_wait',
  'public_board_extension',
] as const;
export type EventSurface = (typeof EVENT_SURFACES)[number];

export type EventDataDependency =
  | 'pr.changed_files'
  | 'pr.changed_lines'
  | 'pr.checks'
  | 'pr.reviews'
  | 'raw';

export const PLATFORM_ALERT_EVENT_TYPES = [
  'task.failed',
  'ci.failed',
  'ci.recovered',
  'approval.tightened',
  'review.pruning.suggested',
  'review.hotspot.concurrency',
] as const;

export type PlatformAlertEventType = (typeof PLATFORM_ALERT_EVENT_TYPES)[number];
export const PLATFORM_ALERT_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PLATFORM_ALERT_EVENT_TYPES);

export const GITHUB_FEED_EVENT_TYPES = [
  // Core Feishu channel subscription GitHub events (12)
  'issue.opened',
  'issue.labeled',
  'issue.closed',
  'issue.commented',
  'pull_request.opened',
  'pull_request.ready_for_review',
  'pull_request.merged',
  'pull_request.closed',
  'pull_request.review_submitted',
  'workflow_run.completed',
  'workflow_job.completed',
  'release.published',
  // Extended GitHub events ingested into channel_event_feed for personal subscriptions & real-time push (11)
  'pull_request_review_comment.created',
  'pull_request.synchronize',
  'pull_request.review_requested',
  'pull_request.labeled',
  'pull_request.assigned',
  'pull_request.edited',
  'pull_request.reopened',
  'issue.assigned',
  'issue.edited',
  'issue.reopened',
  'check_run.completed',
] as const;

export type GitHubFeedEventType = (typeof GITHUB_FEED_EVENT_TYPES)[number];
export const GITHUB_FEED_EVENT_TYPE_SET: ReadonlySet<string> = new Set(GITHUB_FEED_EVENT_TYPES);

export const PERSONAL_SUBSCRIPTION_EVENT_TYPES = [
  ...GITHUB_FEED_EVENT_TYPES,
  // LaunchPad platform events
  'task.needs_human',
  'task.completed',
  'review.published',
  'board_data.uploaded',
  // LaunchPad platform alert events
  ...PLATFORM_ALERT_EVENT_TYPES,
] as const;

export type PersonalSubscriptionEventType = (typeof PERSONAL_SUBSCRIPTION_EVENT_TYPES)[number];
export const PERSONAL_SUBSCRIPTION_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PERSONAL_SUBSCRIPTION_EVENT_TYPES);

export const PLATFORM_EVENT_TYPES = [
  // Feishu channel subscriptions & GitHub events
  'issue.opened',
  'issue.labeled',
  'issue.closed',
  'issue.commented',
  'issue.assigned',
  'issue.edited',
  'issue.reopened',
  'pull_request.opened',
  'pull_request.ready_for_review',
  'pull_request.merged',
  'pull_request.closed',
  'pull_request.review_submitted',
  'pull_request_review_comment.created',
  'pull_request.assigned',
  'pull_request.edited',
  'workflow_run.completed',
  'workflow_job.completed',
  'release.published',
  // LaunchPad platform events
  'task.needs_human',
  'task.completed',
  'review.published',
  'board_data.uploaded',
  // LaunchPad platform alert events (unified from schedule_events)
  ...PLATFORM_ALERT_EVENT_TYPES,
  // Personal delegate PR / Check / Review / Comment events
  'pull_request.review_requested',
  'pull_request.labeled',
  'pull_request.synchronize',
  'pull_request.reopened',
  'check_run.completed',
  'pull_request_review.submitted',
  'issue_comment.created',
  // Task wait & public-board GitHub webhook events
  'push',
  'check_suite.completed',
  'status',
  'deployment_status',
] as const;

export type PlatformEventType = (typeof PLATFORM_EVENT_TYPES)[number];
export const PLATFORM_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PLATFORM_EVENT_TYPES);

/** Maps module-local short names (e.g. project event trigger `workflow_run`) to canonical schema event types. */
export const EVENT_TYPE_ALIASES: Readonly<Record<string, PlatformEventType>> = {
  workflow_run: 'workflow_run.completed',
  workflow_job: 'workflow_job.completed',
  check_run: 'check_run.completed',
  check_suite: 'check_suite.completed',
  release: 'release.published',
};

export function resolveCanonicalEventType(raw: string): PlatformEventType | null {
  const key = raw.trim();
  if (PLATFORM_EVENT_TYPE_SET.has(key)) return key as PlatformEventType;
  return EVENT_TYPE_ALIASES[key] ?? null;
}

export const EVENT_ENVELOPE_SCHEMA_VERSION = '1.0' as const;

export interface CanonicalEventEnvelope {
  schema_version: typeof EVENT_ENVELOPE_SCHEMA_VERSION;
  event_type: PlatformEventType;
  occurred_at: string;
  project: {
    id: string;
    repository: string;
  };
  actor: string | null;
  dedup_key: string;
  data: Json;
  raw?: Json;
}

export interface EventFilterResult {
  decision: EventFilterDecision;
  reason: string;
  tags: string[];
  duration_ms: number;
  error_code?: EventFilterErrorCode;
  line?: number | null;
  column?: number | null;
  fingerprint?: string | null;
}

export interface EventFilterScriptValidation {
  valid: boolean;
  bytes: number;
  error_code?: EventFilterErrorCode;
  reason?: string;
  line?: number | null;
  column?: number | null;
  dependencies: EventDataDependency[];
}

export interface EventFilterDryRunItem {
  event_type: PlatformEventType;
  project_id: string;
  repository: string;
  dedup_key: string;
  occurred_at: string;
  decision: EventFilterDecision;
  reason: string;
  tags: string[];
  duration_ms: number;
  error_code?: EventFilterErrorCode;
  line?: number | null;
  fingerprint?: string | null;
}

export interface EventFilterDryRunSummary {
  total: number;
  evaluated: number;
  truncated_by_budget: boolean;
  counts: Record<EventFilterDecision, number>;
  dependencies: EventDataDependency[];
  results: EventFilterDryRunItem[];
}
