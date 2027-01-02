export const MERGE_QUEUE_VALIDATION_MODES = ['temp_branch'] as const;
export type MergeQueueValidationMode = typeof MERGE_QUEUE_VALIDATION_MODES[number];

export const DEFAULT_BUILD_CONCURRENCY = 5;
export const MIN_BUILD_CONCURRENCY = 1;
export const MAX_BUILD_CONCURRENCY = 100;

export const MERGE_QUEUE_METHODS = ['merge', 'squash', 'rebase'] as const;
export type MergeQueueMethod = typeof MERGE_QUEUE_METHODS[number];

export const MERGE_QUEUE_ENTRY_STATES = [
  'queued',
  'preparing',
  'verifying',
  'merging',
  'merged',
  'removed',
  'cancelled',
] as const;
export type MergeQueueEntryState = typeof MERGE_QUEUE_ENTRY_STATES[number];

export const ACTIVE_QUEUE_ENTRY_STATES: readonly MergeQueueEntryState[] = [
  'queued',
  'preparing',
  'verifying',
  'merging',
];

export const INFLIGHT_QUEUE_ENTRY_STATES: readonly MergeQueueEntryState[] = [
  'preparing',
  'verifying',
  'merging',
];

export const MERGE_QUEUE_ENQUEUE_SOURCES = [
  'github_write',
  'console',
  'personal_delegate',
  'approval_gate',
  'api',
] as const;
export type MergeQueueEnqueueSource = typeof MERGE_QUEUE_ENQUEUE_SOURCES[number];

export type RequiredCheckSource = 'manual' | 'github_ruleset' | 'github_protection';

export interface RequiredCheckRow {
  repository_id: string;
  base_branch: string;
  check_key: string;
  display_name: string;
  source: RequiredCheckSource;
  updated_by: string | null;
  updated_at: string;
}

export interface RequiredCheckInput {
  check_key: string;
  display_name?: string;
  source?: RequiredCheckSource;
}

export interface CommitCheckCandidate {
  check_key: string;
  display_name: string;
  kind: 'status' | 'check';
  last_status: string;
  last_conclusion: string | null;
  last_seen_at: string;
}

export interface MergeQueueConfigRow {
  repository_id: string;
  base_branch: string;
  enabled: boolean;
  validation_mode: MergeQueueValidationMode;
  merge_method: MergeQueueMethod;
  build_concurrency: number;
  timeout_minutes: number;
  paused: boolean;
  paused_reason: string | null;
  paused_at: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface MergeQueueEntryRow {
  id: string;
  repository_id: string;
  base_branch: string;
  pr_number: number;
  pr_node_id: string | null;
  pr_title: string | null;
  pr_url: string | null;
  is_fork: boolean;
  fork_approved_by: string | null;
  locked_head_sha: string;
  candidate_base_sha: string | null;
  speculative_parent_entry_id: string | null;
  base_tree_sha: string | null;
  temp_branch: string | null;
  temp_commit_sha: string | null;
  verified_tree_sha: string | null;
  checks_passed: boolean;
  merge_method: MergeQueueMethod;
  validation_mode: MergeQueueValidationMode;
  state: MergeQueueEntryState;
  position: number;
  attempt: number;
  enqueued_by: string;
  enqueued_source: MergeQueueEnqueueSource;
  merge_request_ref: string | null;
  merge_commit_sha: string | null;
  verification_started_at: string | null;
  last_checked_at: string | null;
  next_poll_at: string;
  failure_code: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export type PrMergeQueueStateValue =
  | 'queued'
  | 'preparing'
  | 'verifying'
  | 'merging'
  | 'merged'
  | 'removed'
  | 'cancelled'
  | 'paused';

export interface PrMergeQueueStateRow {
  repository_id: string;
  pr_number: number;
  source: 'github_native' | 'launchpad';
  state: PrMergeQueueStateValue;
  base_branch: string;
  position: number | null;
  locked_head_sha: string | null;
  temp_branch: string | null;
  reason: string | null;
  updated_at: string;
}

export const PLATFORM_QUEUE_BRANCH_PREFIX = 'launchpad-queue/';

export function isValidationMode(value: unknown): value is MergeQueueValidationMode {
  return (MERGE_QUEUE_VALIDATION_MODES as readonly unknown[]).includes(value);
}

export function isMergeQueueMethod(value: unknown): value is MergeQueueMethod {
  return (MERGE_QUEUE_METHODS as readonly unknown[]).includes(value);
}

/** Validates a base branch ref name suitable for merge queue configuration. */
export function normalizeBaseBranch(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^refs\/heads\//, '');
  if (!trimmed || trimmed.length > 200) return null;
  if (
    trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
    || trimmed.includes('//')
    || trimmed.includes('..')
    || trimmed.includes('@{')
    || trimmed.includes('/.')
    || trimmed.includes('.lock/')
    || /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Normalizes a required check identifier shared by the delivery mainline (#608) and the platform merge queue (#609).
 * Accepts:
 * - `status:<context>` (explicit GitHub Commit Status context)
 * - `check:<name>` (explicit GitHub Check Run name)
 * - `<context>` (unprefixed GitHub ruleset / branch protection context, matched against Commit Status or Check Run)
 * Rejects `workflow:*` keys, empty prefix payloads, control characters, and overlong names.
 */
export function normalizeRequiredCheckInput(item: unknown): { check_key: string; display_name: string; source: RequiredCheckSource } | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const rawKey = typeof rec.check_key === 'string' ? rec.check_key.trim() : '';
  if (!rawKey || rawKey.length > 200 || /[\u0000-\u001f]/.test(rawKey)) return null;
  if (/^workflow:/i.test(rawKey)) return null;

  let normalizedKey: string;
  let namePart: string;
  if (rawKey.startsWith('status:')) {
    namePart = rawKey.slice('status:'.length).trim();
    normalizedKey = 'status:' + namePart;
  } else if (rawKey.startsWith('check:')) {
    namePart = rawKey.slice('check:'.length).trim();
    normalizedKey = 'check:' + namePart;
  } else {
    namePart = rawKey;
    normalizedKey = rawKey;
  }
  if (!namePart || namePart.length > 160 || normalizedKey.length > 200) return null;
  const rawDisplay = typeof rec.display_name === 'string' && rec.display_name.replace(/\s+/g, ' ').trim()
    ? rec.display_name.replace(/\s+/g, ' ').trim().slice(0, 160)
    : namePart;
  const rawSource = rec.source;
  const source: RequiredCheckSource = rawSource === 'github_ruleset' || rawSource === 'github_protection'
    ? rawSource
    : 'manual';
  return {
    check_key: normalizedKey,
    display_name: rawDisplay,
    source,
  };
}

/** Builds the deterministic LaunchPad queue verification branch name (`launchpad-queue/<base>/pr-<N>-<sha12>`). */
export function buildTempQueueBranch(baseBranch: string, prNumber: number, headSha: string): string {
  const shortSha = headSha.toLowerCase().slice(0, 12);
  return `${PLATFORM_QUEUE_BRANCH_PREFIX}${baseBranch}/pr-${prNumber}-${shortSha}`;
}

export function isTempQueueBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && branch.startsWith(PLATFORM_QUEUE_BRANCH_PREFIX);
}
