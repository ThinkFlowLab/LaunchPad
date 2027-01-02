import { failureCause } from '../agent/failures.js';
import type { Json } from '../core/security.js';

export type DispatchPoisonTier = 'fast' | 'slow' | 'none';

export type DispatchPoisonReason =
  | 'permanent_model_4xx'
  | 'context_too_large'
  | 'content_moderation_rejected'
  | 'persistent_model_output_failure';

export interface DispatchPoisonClassification {
  tier: DispatchPoisonTier;
  degradeOnRetry: boolean;
  maxAttempts: number;
  reason: DispatchPoisonReason | null;
}

export interface DispatchFailureSample {
  attempt: number;
  error: Record<string, any> | null;
}

export interface DispatchDegradeHint {
  degraded: boolean;
  consecutivePoison: number;
  consecutiveFast: number;
  degradedAttempts: number;
  totalFailures: number;
  lastAttempt: number | null;
  lastErrorCode: string | null;
}

export interface DispatchCircuitBreakerEvaluation {
  classification: DispatchPoisonClassification;
  trip: boolean;
  nextAttemptDegraded: boolean;
  consecutivePoison: number;
  consecutiveFast: number;
  degradedAttempts: number;
}

/** Deterministic model 4xx / context-limit / moderation rejections: normal -> degraded -> degraded confirm -> break. */
export const FAST_POISON_MAX_ATTEMPTS = 3;
export const FAST_POISON_DEGRADE_AFTER = 1;

/** Persistent non-transient model/output/decision failures: 2 normal -> 3 degraded -> break. */
export const SLOW_POISON_MAX_ATTEMPTS = 5;
export const SLOW_POISON_DEGRADE_AFTER = 2;

/** Bounded recovery payload limits for normal (non-degraded) LLM retries. */
export const PROMPT_RECOVERY_MAX_FAILURES = 4;
export const PROMPT_RECOVERY_MAX_REPORTS = 4;
export const PROMPT_RECOVERY_DETAIL_MAX_CHARS = 300;
export const PROMPT_RECOVERY_MAX_BYTES = 2400;

/** Operator-authored trigger/schedule instruction limit matching `src/dispatch/schedule.ts` & `src/triggers/`. */
export const DEGRADED_INSTRUCTION_MAX_CHARS = 4000;

const SLOW_POISON_CODES = new Set([
  'model_response_invalid',
  'dispatch_decision_invalid',
  'agent_output_invalid',
  'manager_dispatch_failed',
  'model_request_invalid',
  'agent_turn_limit',
]);

const CONTENT_MODERATION_CODES = new Set([
  'model_response_invalid',
  'model_request_invalid',
  'manager_dispatch_failed',
]);

const HARNESS_DETERMINISTIC_REJECTION_CODES = new Set([
  'codex_turn_failed',
  'claude_execution_failed',
  'claude_model_unavailable',
]);

const PROTECTED_NON_POISON_CODES = new Set([
  'dispatch_cancelled',
  'dispatch_lease_lost',
  'dispatch_context_changed',
  'role_authority_revoked',
  'model_authentication_failed',
  'model_http_402',
  'model_not_configured',
  'model_not_available',
  'model_key_missing',
  'model_configuration_changed',
  'task_models_invalid',
]);

const PROTECTED_CAUSES = new Set([
  'external',
  'environment',
  'github_access',
  'github_rejected',
  'task_changed',
  'person',
  'role_configuration',
  'publication',
]);

const CONTENT_MODERATION_PATTERN = /inappropriate\s+content|data\s*inspection\s*failed|datainspectionfailed|content[_\s-]?filter|content[_\s-]?policy|safety[_\s-]?(?:filter|block|policy|violation|check)|moderation|prohibited[_\s-]?content|blocked\s+by\s+(?:content|safety|policy)|sensitive\s+content|输入(?:内容)?(?:不合法|敏感|违规)|输出(?:内容)?(?:不合法|敏感|违规)|内容安全|安全审核/i;

const CONTEXT_LIMIT_DETAIL_PATTERN = /context[_\s-]?window[_\s-]?exceeded|context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|too\s+many\s+tokens/i;

const CODEX_DETAIL_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)(?:\s*\(HTTP\s+(\d{3})\))?\s*:\s*([\s\S]*)$/;
const EXPLICIT_HTTP_STATUS_PATTERN = /\b(?:HTTP\s*|status(?:\s*code)?\s*[:=]?\s*|API\s+Error\s*:\s*)([45]\d\d)\b/i;
const NON_POISON_HTTP_STATUSES = new Set([401, 402, 403, 408, 429]);
const CODEX_PROTECTED_KINDS = new Set([
  'usageLimitExceeded',
  'serverError',
  'httpConnectionFailed',
  'responseStreamDisconnected',
  'sandboxError',
  'threadRollbackFailed',
  'unauthorized',
  'modelNotFound',
]);
const HARNESS_ACCOUNT_OR_AUTH_BODY_PATTERN = /billing|insufficient[_\s-]?(?:quota|balance|credit)|payment\s+required|unauthorized|invalid[_\s-]?api[_\s-]?key/i;
const HARNESS_BODY_TRANSIENT_OR_ACCOUNT_PATTERN = /\b(?:40[1238]|429|5\d\d)\b|rate[_\s-]?limit|usageLimitExceeded|overloaded|billing|insufficient[_\s-]?(?:quota|balance|credit)|payment\s+required|unauthorized|invalid[_\s-]?api[_\s-]?key|server[_\s-]?error|timed?\s*out|timeout|connection\s+(?:reset|refused|closed|lost|timed)|network\s+error|econn|socket\s+hang|service\s+unavailable|temporarily\s+unavailable/i;
const DETERMINISTIC_PROVIDER_400_BODY_PATTERN = /\b(?:invalid_request_error|invalid_parameter|bad[_\s]+request|unprocessable\s+entity|malformed\s+(?:request|json|payload))\b/i;

function classifyHarnessFailure(code: string, text: string): DispatchPoisonClassification {
  const none: DispatchPoisonClassification = { tier: 'none', degradeOnRetry: false, maxAttempts: 0, reason: null };
  if (!text) return none;

  let kind: string | null = null;
  let status: number | null = null;
  let body = text;

  if (code === 'codex_turn_failed') {
    const match = CODEX_DETAIL_PATTERN.exec(text);
    if (match) {
      kind = match[1] ?? null;
      status = match[2] ? Number(match[2]) : null;
      body = match[3] ?? '';
    }
  }
  if (status === null) {
    const statusMatch = EXPLICIT_HTTP_STATUS_PATTERN.exec(body);
    if (statusMatch) status = Number(statusMatch[1]);
  }

  // Step 1: Explicit HTTP status takes precedence over wrapper error kinds such as
  // Codex `httpConnectionFailed (HTTP 422)` or Claude `unknown API Error: 400`.
  if (status !== null) {
    if (status >= 500 || NON_POISON_HTTP_STATUSES.has(status)) return none;
    if (status >= 400 && status < 500) {
      if (HARNESS_ACCOUNT_OR_AUTH_BODY_PATTERN.test(body)) return none;
      if (isContentModerationDetail(body)) {
        return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'content_moderation_rejected' };
      }
      if (CONTEXT_LIMIT_DETAIL_PATTERN.test(body)) {
        return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'context_too_large' };
      }
      if (code === 'claude_model_unavailable' && ![400, 413, 422].includes(status)) return none;
      return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'permanent_model_4xx' };
    }
  }

  // Step 2: Structured Codex error kinds when no HTTP status is present.
  if (code === 'codex_turn_failed' && kind !== null) {
    if (CODEX_PROTECTED_KINDS.has(kind)) return none;
    if (kind === 'contextWindowExceeded') {
      return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'context_too_large' };
    }
    if (kind === 'invalidPrompt') {
      return {
        tier: 'fast',
        degradeOnRetry: true,
        maxAttempts: FAST_POISON_MAX_ATTEMPTS,
        reason: isContentModerationDetail(body)
          ? 'content_moderation_rejected'
          : CONTEXT_LIMIT_DETAIL_PATTERN.test(body)
            ? 'context_too_large'
            : 'permanent_model_4xx',
      };
    }
  }

  // Step 3: Inspect pure error body (never the wrapper kind name) when status is absent.
  if (HARNESS_BODY_TRANSIENT_OR_ACCOUNT_PATTERN.test(body)) return none;
  if (isContentModerationDetail(body)) {
    return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'content_moderation_rejected' };
  }
  if (CONTEXT_LIMIT_DETAIL_PATTERN.test(body)) {
    return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'context_too_large' };
  }
  // Codex 0.166.0 collapses generic HTTP 400 into `CodexErrorInfo::Other` without a status field in local_config mode.
  if (code === 'codex_turn_failed' && kind === 'other' && DETERMINISTIC_PROVIDER_400_BODY_PATTERN.test(body)) {
    return { tier: 'fast', degradeOnRetry: true, maxAttempts: FAST_POISON_MAX_ATTEMPTS, reason: 'permanent_model_4xx' };
  }
  return none;
}

export const DEGRADED_DISPATCH_SYSTEM_ADDENDUM =
  '\n\n# Degraded minimal-context retry\n'
  + 'This dispatch attempt uses a minimized payload because an earlier attempt received a deterministic model, context-size, or content-moderation rejection. '
  + 'Thread history, prior failure details, repository skill listings, and raw body excerpts were omitted. '
  + 'Call read-only tools if you need to inspect live GitHub or task state, keep your decision reason brief and objective, and avoid quoting raw body text verbatim.';

export function isContentModerationDetail(detail?: string | null): boolean {
  return typeof detail === 'string' && detail.length > 0 && CONTENT_MODERATION_PATTERN.test(detail);
}

/**
 * Single source of truth for classifying dispatch failures into poison tiers.
 * Reuses `failureCause()` from `src/agent/failures.ts` so transient `408`/`429`/`5xx`,
 * billing `402`, network/GitHub/environment/configuration/auth errors are strictly protected,
 * while deterministic 4xx/moderation/context rejections (including via Codex and Claude Code harnesses)
 * and repeated non-transient output/decision failures (including `agent_turn_limit`) degrade and circuit-break.
 */
export function classifyDispatchPoisonFailure(
  code: string,
  detail?: string | null,
  errorState?: string,
): DispatchPoisonClassification {
  const none: DispatchPoisonClassification = { tier: 'none', degradeOnRetry: false, maxAttempts: 0, reason: null };
  if (!code || errorState === 'cancelled' || PROTECTED_NON_POISON_CODES.has(code)) return none;

  // `agent_context_too_large` may be raised with `waiting_configuration` by runner/pi size guards,
  // yet trimming dispatch payload directly addresses the root cause.
  if (code === 'agent_context_too_large') {
    return {
      tier: 'fast',
      degradeOnRetry: true,
      maxAttempts: FAST_POISON_MAX_ATTEMPTS,
      reason: 'context_too_large',
    };
  }

  // External harness (Codex / Claude Code) surfaced rejections (note: Claude Code maps `invalid_request` to
  // `claude_model_unavailable` with state `waiting_configuration`). Only classify as fast poison when explicit
  // deterministic 4xx / context-limit / content-moderation evidence is present; missing model, auth, billing,
  // rate-limit, and transient transport/process failures stay strictly protected (`none`).
  if (HARNESS_DETERMINISTIC_REJECTION_CODES.has(code)) {
    return classifyHarnessFailure(code, typeof detail === 'string' ? detail : '');
  }

  if (errorState === 'waiting_environment' || errorState === 'waiting_configuration' || errorState === 'waiting_permission') {
    return none;
  }

  const cause = failureCause(code, errorState);
  if (PROTECTED_CAUSES.has(cause)) return none;

  // Deterministic provider 4xx rejections (strictly excludes 402 billing and 408/429 which map to cause='external').
  if (/^model_http_4\d\d$/.test(code) && cause === 'model') {
    return {
      tier: 'fast',
      degradeOnRetry: true,
      maxAttempts: FAST_POISON_MAX_ATTEMPTS,
      reason: 'permanent_model_4xx',
    };
  }

  // Upstream content moderation / safety filter rejections surfaced as model_response_invalid / model_request_invalid.
  if (CONTENT_MODERATION_CODES.has(code) && isContentModerationDetail(detail)) {
    return {
      tier: 'fast',
      degradeOnRetry: true,
      maxAttempts: FAST_POISON_MAX_ATTEMPTS,
      reason: 'content_moderation_rejected',
    };
  }

  // Slow safety net for persistent non-transient model/decision output failures (including repeated agent_turn_limit).
  if (SLOW_POISON_CODES.has(code)) {
    return {
      tier: 'slow',
      degradeOnRetry: true,
      maxAttempts: SLOW_POISON_MAX_ATTEMPTS,
      reason: 'persistent_model_output_failure',
    };
  }

  return none;
}

function classifySample(sample: DispatchFailureSample): { tier: DispatchPoisonTier; degraded: boolean } {
  const err = sample.error ?? {};
  const degraded = err.degraded === true;
  // Prefer the recorded classification from current versions so state-protected failures
  // (e.g. waiting_configuration) keep their original tier, while legacy rows fall back to dynamic classification.
  if (err.poison_tier === 'fast' || err.poison_tier === 'slow' || err.poison_tier === 'none') {
    return { tier: err.poison_tier, degraded };
  }
  const code = typeof err.code === 'string' ? err.code : '';
  const detail = typeof err.detail === 'string' ? err.detail : '';
  const classified = classifyDispatchPoisonFailure(code, detail);
  return { tier: classified.tier, degraded };
}

function countConsecutivePoisonStreak(samplesNewestFirst: { tier: DispatchPoisonTier; degraded: boolean }[]): {
  consecutivePoison: number;
  consecutiveFast: number;
  degradedAttempts: number;
} {
  let consecutivePoison = 0;
  let consecutiveFast = 0;
  let countingFast = true;
  let degradedAttempts = 0;
  for (const sample of samplesNewestFirst) {
    if (sample.tier === 'none') break;
    consecutivePoison++;
    if (sample.degraded) degradedAttempts++;
    if (countingFast) {
      if (sample.tier === 'fast') consecutiveFast++;
      else countingFast = false;
    }
  }
  return { consecutivePoison, consecutiveFast, degradedAttempts };
}

/**
 * Decides before invoking the Manager LLM whether the current attempt should run in degraded minimal-context mode.
 * `failuresSinceLastRetry` must be ordered newest-first (`attempt DESC`) and scoped after the latest manual retry.
 */
export function shouldDegradeDispatchAttempt(failuresSinceLastRetry: DispatchFailureSample[]): DispatchDegradeHint {
  if (!failuresSinceLastRetry.length) {
    return {
      degraded: false,
      consecutivePoison: 0,
      consecutiveFast: 0,
      degradedAttempts: 0,
      totalFailures: 0,
      lastAttempt: null,
      lastErrorCode: null,
    };
  }
  const latest = failuresSinceLastRetry[0]!;
  const classified = failuresSinceLastRetry.map(classifySample);
  const { consecutivePoison, consecutiveFast, degradedAttempts } = countConsecutivePoisonStreak(classified);
  const latestTier = classified[0]!.tier;
  const degraded = (latestTier === 'fast' && consecutiveFast >= FAST_POISON_DEGRADE_AFTER)
    || (latestTier === 'slow' && consecutivePoison >= SLOW_POISON_DEGRADE_AFTER);
  return {
    degraded,
    consecutivePoison,
    consecutiveFast,
    degradedAttempts,
    totalFailures: failuresSinceLastRetry.length,
    lastAttempt: Number.isFinite(latest.attempt) ? latest.attempt : null,
    lastErrorCode: typeof latest.error?.code === 'string' ? latest.error.code : null,
  };
}

/**
 * Evaluates after a failed attempt whether to trip the poison circuit breaker or schedule a degraded retry.
 * Transient failures (`tier === 'none'`) never trip the breaker and break the consecutive poison streak.
 */
export function evaluatePoisonCircuitBreaker(
  priorFailuresSinceLastRetry: DispatchFailureSample[],
  currentFailure: { code: string; detail?: string | null; errorState?: string; degraded: boolean },
): DispatchCircuitBreakerEvaluation {
  const classification = classifyDispatchPoisonFailure(currentFailure.code, currentFailure.detail, currentFailure.errorState);
  if (classification.tier === 'none') {
    return {
      classification,
      trip: false,
      nextAttemptDegraded: false,
      consecutivePoison: 0,
      consecutiveFast: 0,
      degradedAttempts: 0,
    };
  }
  const chain = [
    { tier: classification.tier, degraded: currentFailure.degraded },
    ...priorFailuresSinceLastRetry.map(classifySample),
  ];
  const { consecutivePoison, consecutiveFast, degradedAttempts } = countConsecutivePoisonStreak(chain);
  const thresholdReached = (classification.tier === 'fast' && consecutiveFast >= FAST_POISON_MAX_ATTEMPTS)
    || consecutivePoison >= SLOW_POISON_MAX_ATTEMPTS;
  // Require at least one degraded attempt before tripping, so pre-existing legacy poison rows get one degraded rescue attempt first.
  const trip = thresholdReached && degradedAttempts >= 1;
  const nextAttemptDegraded = !trip && (
    (classification.tier === 'fast' && consecutiveFast >= FAST_POISON_DEGRADE_AFTER)
    || (classification.tier === 'slow' && consecutivePoison >= SLOW_POISON_DEGRADE_AFTER)
    || thresholdReached
  );
  return {
    classification,
    trip,
    nextAttemptDegraded,
    consecutivePoison,
    consecutiveFast,
    degradedAttempts,
  };
}

const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const clipText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
};

function preserveInstruction(value: unknown): { instruction: string; instruction_truncated?: true } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= DEGRADED_INSTRUCTION_MAX_CHARS) return { instruction: trimmed };
  return { instruction: trimmed.slice(0, DEGRADED_INSTRUCTION_MAX_CHARS), instruction_truncated: true };
}

function pickScalars(source: Record<string, any>, keys: readonly string[], maxString = 240): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = value.length > maxString ? value.slice(0, maxString) : value;
    }
  }
  return out;
}

function sanitizeLabels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((l: unknown) => typeof l === 'string' ? l : isRecord(l) && typeof l.name === 'string' ? l.name : null)
    .filter((l): l is string => !!l)
    .slice(0, 30);
}

function sanitizeFailedJobs(raw: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 15).map((job: unknown) => {
    if (!isRecord(job)) return null;
    const item: Record<string, unknown> = {
      ...pickScalars(job, ['id', 'job_id', 'conclusion', 'status', 'url', 'log_problem'], 300),
      ...(clipText(job.name, 160) !== null ? { name: clipText(job.name, 160) } : {}),
    };
    if (Array.isArray(job.failed_steps)) {
      item.failed_steps = job.failed_steps
        .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(0, 10)
        .map(s => s.slice(0, 120));
    }
    if (typeof job.output_tail === 'string' && job.output_tail.length > 0) {
      item.output_tail_omitted = true;
    }
    return item;
  }).filter((item): item is Record<string, unknown> => item !== null);
}

function sanitizeActiveDevTasks(raw: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 20).map((t: unknown) =>
    isRecord(t)
      ? pickScalars(t, [
          'task_id', 'id', 'status', 'kind', 'object_type', 'object_number',
          'target_ref', 'bot_pr_number', 'root_issue_number', 'created_at',
        ], 200)
      : null,
  ).filter((item): item is Record<string, unknown> => item !== null);
}

function sanitizeOpenBotPrs(raw: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 20).map((p: unknown) =>
    isRecord(p)
      ? pickScalars(p, [
          'number', 'branch', 'head_sha', 'base_ref', 'html_url', 'url',
          'draft', 'root_issue_number', 'source_task_id', 'source_task_status',
        ], 300)
      : null,
  ).filter((item): item is Record<string, unknown> => item !== null);
}

function sanitizeClaims(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const claims: Record<string, unknown> = {};
  if (Array.isArray(raw.assignees)) {
    claims.assignees = raw.assignees.slice(0, 20).map((a: unknown) =>
      typeof a === 'string' ? a : isRecord(a) ? pickScalars(a, ['login', 'assigned_by', 'by_bot'], 120) : null,
    ).filter(Boolean);
  }
  if (Array.isArray(raw.pull_requests)) {
    claims.pull_requests = raw.pull_requests.slice(0, 10).map((pr: unknown) =>
      isRecord(pr)
        ? {
            ...pickScalars(pr, ['number', 'repository', 'author', 'draft', 'url', 'closes'], 300),
            ...(clipText(pr.title, 200) !== null ? { title: clipText(pr.title, 200) } : {}),
          }
        : null,
    ).filter(Boolean);
  }
  if (Array.isArray(raw.linked_pull_requests)) {
    claims.linked_pull_requests = raw.linked_pull_requests.slice(0, 10).map((pr: unknown) =>
      isRecord(pr) ? pickScalars(pr, ['number', 'state', 'author', 'draft', 'url', 'by_bot'], 240) : null,
    ).filter(Boolean);
  }
  if (clipText(raw.unavailable, 300) !== null) {
    claims.unavailable = clipText(raw.unavailable, 300);
  }
  if (Array.isArray(raw.comments)) {
    claims.comments_count = raw.comments.length;
    claims.comments_omitted = true;
  }
  return claims;
}

/**
 * Whitelist-based fact minimizer for degraded dispatch retries, aligned with every event producer in the codebase:
 * - GitHub webhooks (`src/review/queue.ts`, `src/events/envelope.ts`)
 * - Event triggers (`src/triggers/engine.ts`) & schedules (`src/dispatch/schedule.ts`) & caretaking (`src/caretaking/dispatch.ts`)
 * - Bot PR wake/checks/conflict/patrol (`src/review/bot-pr-wake.ts`)
 * - Same-head review blocking/passed (`src/review/blocking-state.ts`)
 * - PR overlap convergence (`src/review/pr-overlap.ts`)
 * - Review/development lifecycle (`src/review/development.ts`)
 * - Actions failures (`src/actions/analysis.ts`) & Releases (`src/releases/notes.ts`, `src/releases/observe.ts`)
 *
 * Strips raw free-form text (`body_excerpt`, `comment.body`, `review.body`, `trigger.previous`, `output_tail`, etc.)
 * while preserving every structured decision fact and operator-authored `instruction`.
 */
export function degradeDispatchFacts(facts: unknown): Record<string, unknown> {
  if (!isRecord(facts)) return { degraded_omitted_text: true };
  const out: Record<string, unknown> = {
    ...pickScalars(facts, [
      // Common webhook / object / envelope scalars
      'event', 'action', 'actor', 'actor_id', 'label', 'bot_pull_request',
      'pr_number', 'issue_number', 'root_issue_number',
      'head_sha', 'head_ref', 'base_sha', 'base_ref', 'ref', 'branch', 'tag',
      'merge_group', 'merge_group_sha', 'merge_group_branch', 'merge_group_base_ref', 'dequeued_reason',
      'workflow_run_id', 'check_suite_id', 'check_run_id', 'run_id', 'run_attempt',
      'check_name', 'workflow_name', 'conclusion', 'status', 'state', 'draft', 'merged', 'author', 'url',
      'comment_id', 'review_id', 'review_state', 'release_tag', 'release_name',
      // Event triggers, schedules, caretaking
      'trigger_id', 'trigger_name', 'trigger_source',
      'schedule_id', 'occurrence_id', 'logical_at', 'mode', 'file_issues',
      // Control-plane lifecycle & patrol metadata
      'source_task_id', 'review_task', 'review_task_id', 'carried_from',
      'internal_patrol', 'no_external_notifications', 'is_conflicted', 'sources',
      'event_id', 'event_type', 'repository',
    ], 300),
    ...(clipText(facts.title, 200) !== null ? { title: clipText(facts.title, 200) } : {}),
    ...(clipText(facts.reason, 300) !== null ? { reason: clipText(facts.reason, 300) } : {}),
    degraded_omitted_text: true,
  };

  // Preserve operator-authored instructions intact up to the configured 4000-char limit (explicitly marking any truncation).
  const preservedInstruction = preserveInstruction(facts.instruction);
  if (preservedInstruction) Object.assign(out, preservedInstruction);

  const topLabels = sanitizeLabels(facts.labels);
  if (topLabels) out.labels = topLabels;

  if (isRecord(facts.object)) {
    const obj: Record<string, unknown> = {
      ...pickScalars(facts.object, ['number', 'state', 'author', 'draft', 'head', 'base', 'url'], 300),
      ...(clipText(facts.object.title, 200) !== null ? { title: clipText(facts.object.title, 200) } : {}),
    };
    const objLabels = sanitizeLabels(facts.object.labels);
    if (objLabels) obj.labels = objLabels;
    if (facts.object.body_excerpt || facts.object.body) obj.body_omitted = true;
    out.object = obj;
  }

  if (isRecord(facts.trigger)) {
    const trig: Record<string, unknown> = {
      ...pickScalars(facts.trigger, [
        'event', 'action', 'reason', 'actor', 'actor_id', 'actor_type',
        'label', 'url', 'edited', 'state', 'before', 'after',
        'pr_number', 'head_sha', 'base_ref', 'base_sha', 'mergeable',
        'check_name', 'run_or_suite_id', 'workflow_run_id', 'check_suite_id', 'attempt', 'conclusion',
        'task_id', 'code', 'review_task', 'actionable_findings', 'count', 'wake_type',
      ], 300),
    };
    if (isRecord(facts.trigger.source)) {
      trig.source = pickScalars(facts.trigger.source, ['type', 'id', 'url'], 300);
    }
    if (facts.trigger.previous !== undefined) trig.previous_omitted = true;
    out.trigger = trig;
  }

  if (isRecord(facts.comment)) {
    out.comment = {
      ...pickScalars(facts.comment, ['id', 'author', 'association', 'url'], 300),
      body_omitted: true,
    };
  }

  if (isRecord(facts.review)) {
    const rev: Record<string, unknown> = {
      ...pickScalars(facts.review, [
        'id', 'author', 'association', 'state', 'verdict', 'conclusion',
        'actionable_findings', 'url', 'commit_id', 'task_id',
      ], 300),
    };
    if (facts.review.body || facts.review.summary || facts.review.recommendation) {
      rev.body_omitted = true;
    }
    out.review = rev;
  }

  if (isRecord(facts.push)) {
    out.push = pickScalars(facts.push, ['event', 'action', 'reason', 'actor', 'before', 'after'], 200);
  }

  // `pull_request.checks_failed` structured check payload (`src/review/bot-pr-wake.ts`)
  if (isRecord(facts.check)) {
    const c = facts.check;
    const minCheck: Record<string, unknown> = {
      ...pickScalars(c, [
        'source', 'name', 'workflow_name', 'run_or_suite_id',
        'workflow_run_id', 'check_suite_id', 'check_run_id',
        'attempt', 'conclusion', 'url',
        'merge_group', 'merge_group_sha', 'merge_group_branch', 'merge_group_base_ref', 'dequeued_reason',
      ], 300),
    };
    if (typeof c.summary === 'string' && c.summary.trim()) {
      const trimmed = c.summary.trim();
      minCheck.summary = trimmed.length > 400 ? trimmed.slice(0, 400) : trimmed;
      if (trimmed.length > 400) minCheck.summary_truncated = true;
    }
    const checkJobs = sanitizeFailedJobs(c.failed_jobs);
    if (checkJobs) minCheck.failed_jobs = checkJobs;
    out.check = minCheck;
  }

  // `pull_request.conflicted` structured conflict payload (`src/review/bot-pr-wake.ts`)
  if (isRecord(facts.conflict)) {
    out.conflict = {
      ...pickScalars(facts.conflict, [
        'pr_number', 'head_sha', 'head_ref', 'base_sha', 'base_ref',
        'mergeable', 'mergeable_state', 'detected_via', 'url',
      ], 300),
      ...(clipText(facts.conflict.summary, 300) !== null ? { summary: clipText(facts.conflict.summary, 300) } : {}),
    };
  }

  // `pull_request.patrol` structured patrol payload (`src/review/bot-pr-wake.ts`)
  if (isRecord(facts.patrol)) {
    const p = facts.patrol;
    const minPatrol: Record<string, unknown> = pickScalars(p, [
      'is_conflicted', 'mergeable', 'mergeable_state', 'base_moved',
      'previous_base_sha', 'current_base_sha', 'checks_pending',
      'previous_patrol_at', 'previous_patrol_status',
    ], 240);
    if (Array.isArray(p.failed_checks)) {
      minPatrol.failed_checks = p.failed_checks.slice(0, 10).map((fc: unknown) =>
        isRecord(fc) ? pickScalars(fc, ['name', 'workflow_name', 'conclusion', 'run_or_suite_id', 'url'], 300) : null,
      ).filter(Boolean);
    }
    if (Array.isArray(p.unresolved_changes_requested)) {
      minPatrol.unresolved_changes_requested = p.unresolved_changes_requested.slice(0, 10).map((ur: unknown) =>
        isRecord(ur) ? { ...pickScalars(ur, ['id', 'review_id', 'author', 'state', 'submitted_at', 'url'], 300), body_omitted: true } : null,
      ).filter(Boolean);
    }
    if (Array.isArray(p.stalled_tasks)) {
      minPatrol.stalled_tasks = p.stalled_tasks.slice(0, 10).map((st: unknown) =>
        isRecord(st) ? pickScalars(st, ['id', 'task_id', 'kind', 'status', 'error_code', 'updated_at'], 200) : null,
      ).filter(Boolean);
    }
    if (isRecord(p.last_pr_task)) {
      minPatrol.last_pr_task = pickScalars(p.last_pr_task, ['id', 'task_id', 'kind', 'status', 'error_code', 'updated_at'], 200);
    }
    if (isRecord(p.environment_snapshot)) {
      minPatrol.environment_snapshot = pickScalars(p.environment_snapshot, [
        'capability_ceiling', 'enabled', 'review_pull_requests', 'development_enabled', 'auto_merge_policy',
      ], 160);
    }
    out.patrol = minPatrol;
  }

  if (isRecord(facts.environment_snapshot)) {
    out.environment_snapshot = pickScalars(facts.environment_snapshot, [
      'capability_ceiling', 'enabled', 'review_pull_requests', 'development_enabled', 'auto_merge_policy',
    ], 160);
  }

  // Same-head review blocking / passed (`src/review/blocking-state.ts`)
  if (isRecord(facts.bot_review_blocking)) {
    const b = facts.bot_review_blocking;
    out.bot_review_blocking = {
      ...pickScalars(b, ['blocking', 'head_sha', 'has_changes_requested', 'has_blocking_check_run', 'pending_blockers_total'], 120),
      pending_blockers_count: Array.isArray(b.pending_blockers) ? b.pending_blockers.length : 0,
      ...(Array.isArray(b.pending_blockers)
        ? {
            pending_blockers: b.pending_blockers.slice(0, 10).map((item: unknown) =>
              isRecord(item)
                ? {
                    ...pickScalars(item, ['id', 'finding_ref', 'severity', 'needs_human', 'path', 'comment_id'], 160),
                    ...(item.title ? { title_omitted: true } : {}),
                  }
                : {},
            ),
          }
        : {}),
    };
  }

  if (isRecord(facts.bot_review_passed)) {
    out.bot_review_passed = pickScalars(facts.bot_review_passed, ['passed', 'head_sha', 'via', 'has_passing_check_run'], 120);
  }

  // Development facts (`src/review/queue.ts`, `src/review/development.ts`)
  if (isRecord(facts.development)) {
    const dev = facts.development;
    const minDev: Record<string, unknown> = pickScalars(dev, [
      'task_id', 'status', 'label', 'labeled_by', 'bot_pull_request',
      'claimed', 'can_develop', 'auto_develop_ready', 'needs_human',
    ], 160);
    if (clipText(dev.detail, 300) !== null) minDev.detail = clipText(dev.detail, 300);
    if (Array.isArray(dev.assignees)) {
      minDev.assignees = dev.assignees.slice(0, 20).map((a: unknown) =>
        typeof a === 'string' ? a : isRecord(a) ? pickScalars(a, ['login', 'assigned_by', 'by_bot'], 120) : null,
      ).filter(Boolean);
    }
    if (Array.isArray(dev.linked_pull_requests)) {
      minDev.linked_pull_requests = dev.linked_pull_requests.slice(0, 10).map((pr: unknown) =>
        isRecord(pr) ? pickScalars(pr, ['number', 'state', 'author', 'draft', 'url', 'by_bot'], 240) : null,
      ).filter(Boolean);
    }
    if (isRecord(dev.review)) {
      minDev.review = {
        ...pickScalars(dev.review, ['status', 'verdict', 'conclusion', 'actionable_findings', 'needs_human', 'head_sha', 'task_id', 'comment_id'], 160),
        ...(dev.review.summary || dev.review.recommendation ? { body_omitted: true } : {}),
      };
    }
    if (isRecord(dev.basis)) {
      minDev.basis = pickScalars(dev.basis, ['kind', 'label', 'labeled_by', 'comment_id'], 160);
    }
    const devClaims = sanitizeClaims(dev.claims);
    if (devClaims) minDev.claims = devClaims;
    out.development = minDev;
  }

  // Carried revision requests (`src/review/development.ts` carryRevisionRequests)
  if (Array.isArray(facts.requests)) {
    out.requests = facts.requests.slice(0, 20).map((r: unknown) =>
      isRecord(r) ? { ...pickScalars(r, ['type', 'id', 'author', 'author_id', 'author_type', 'actor', 'url', 'edited'], 300), body_omitted: true } : null,
    ).filter(Boolean);
  }

  // Revisions facts (`src/review/repo.ts`, `src/review/bot-pr-wake.ts`)
  if (isRecord(facts.revisions)) {
    const rev = facts.revisions;
    const minRev: Record<string, unknown> = pickScalars(rev, [
      'for_checks_or_conflicts', 'for_checks_failed', 'for_conflicts',
      'for_requests', 'for_this_author', 'for_patrol',
      'rounds_truncated', 'has_new_human_comments', 'human_comments_since_first_revision',
      'round', 'count', 'max_rounds', 'limit', 'remaining', 'source_task_id', 'pr_number', 'head_sha',
    ], 160);
    if (Array.isArray(rev.requests)) {
      minRev.requests = rev.requests.slice(0, 10).map((r: unknown) =>
        isRecord(r) ? { ...pickScalars(r, ['type', 'id', 'author', 'author_id', 'actor', 'url', 'edited'], 240), body_omitted: true } : null,
      ).filter(Boolean);
    }
    if (Array.isArray(rev.rounds)) {
      minRev.rounds = rev.rounds.slice(-20).map((rd: unknown) => {
        if (!isRecord(rd)) return null;
        const item: Record<string, unknown> = pickScalars(rd, [
          'round', 'task_id', 'task_round', 'status', 'role', 'kind',
          'head_sha', 'published_sha', 'no_changes', 'error_code',
          'source', 'reason', 'created_at', 'updated_at',
        ], 160);
        if (Array.isArray(rd.triggers)) {
          item.triggers = rd.triggers
            .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
            .slice(0, 10)
            .map(t => t.slice(0, 80));
        }
        return item;
      }).filter(Boolean);
    }
    if (Array.isArray(rev.new_human_comments)) {
      minRev.new_human_comments = rev.new_human_comments.slice(-10).map((c: unknown) =>
        isRecord(c) ? { ...pickScalars(c, ['type', 'id', 'author', 'created_at', 'url'], 240), body_omitted: true } : null,
      ).filter(Boolean);
    }
    out.revisions = minRev;
  }

  // Actions run & failed jobs (`src/actions/analysis.ts`, `src/releases/observe.ts`)
  if (isRecord(facts.run)) {
    out.run = {
      ...pickScalars(facts.run, [
        'id', 'attempt', 'head_sha', 'workflow', 'workflow_path',
        'branch', 'tag_run', 'tag', 'conclusion', 'status', 'url', 'event',
      ], 240),
      ...(clipText(facts.run.display_title, 160) !== null ? { display_title: clipText(facts.run.display_title, 160) } : {}),
    };
  }

  const topFailedJobs = sanitizeFailedJobs(facts.failed_jobs);
  if (topFailedJobs) out.failed_jobs = topFailedJobs;

  if (isRecord(facts.release)) {
    out.release = pickScalars(facts.release, ['version', 'target_sha', 'tag', 'url'], 240);
  }

  if (isRecord(facts.automation_rule)) {
    const ruleInstruction = preserveInstruction(facts.automation_rule.instruction);
    out.automation_rule = {
      ...pickScalars(facts.automation_rule, ['rule_id', 'rule_name', 'reason'], 240),
      ...(ruleInstruction ?? {}),
    };
  }

  // PR overlap convergence (`src/review/pr-overlap.ts`)
  if (isRecord(facts.linked_pull_request)) {
    const lpr = facts.linked_pull_request;
    const minLpr: Record<string, unknown> = {
      ...pickScalars(lpr, ['number', 'state', 'author', 'draft', 'head', 'base', 'url', 'matched_by', 'linked_issue_number'], 300),
      ...(clipText(lpr.title, 200) !== null ? { title: clipText(lpr.title, 200) } : {}),
    };
    const lprLabels = sanitizeLabels(lpr.labels);
    if (lprLabels) minLpr.labels = lprLabels;
    if (lpr.body_excerpt || lpr.body) minLpr.body_omitted = true;
    out.linked_pull_request = minLpr;
  }

  if (Array.isArray(facts.overlap_reasons)) {
    out.overlap_reasons = facts.overlap_reasons
      .filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0)
      .slice(0, 10)
      .map(r => r.trim().slice(0, 200));
  }

  const topActiveTasks = sanitizeActiveDevTasks(facts.active_development_tasks);
  if (topActiveTasks) out.active_development_tasks = topActiveTasks;

  const topOpenBotPrs = sanitizeOpenBotPrs(facts.open_bot_pull_requests);
  if (topOpenBotPrs) out.open_bot_pull_requests = topOpenBotPrs;

  if (isRecord(facts.repository_active_work)) {
    const aw = facts.repository_active_work;
    const awTasks = sanitizeActiveDevTasks(aw.active_development_tasks ?? aw.active_tasks);
    const awPrs = sanitizeOpenBotPrs(aw.open_bot_pull_requests);
    out.repository_active_work = {
      ...(awTasks ? { active_development_tasks: awTasks } : {}),
      ...(awPrs ? { open_bot_pull_requests: awPrs } : {}),
    };
  }

  if (Array.isArray(facts.changes_since_last_check)) {
    out.changes_since_last_check = facts.changes_since_last_check
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 10);
  }

  if (Array.isArray(facts.environment_changes)) {
    out.environment_changes = facts.environment_changes
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 20)
      .map(s => s.slice(0, 160));
  }

  return out;
}

function compactErrorForPrompt(raw: unknown, maxDetailChars: number): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  if (typeof raw.code === 'string') out.code = raw.code;
  if (typeof raw.detail === 'string' && raw.detail.trim()) {
    const clean = raw.detail.trim();
    out.detail = clean.length > maxDetailChars ? clean.slice(0, maxDetailChars) + '…' : clean;
  }
  if (typeof raw.poison_tier === 'string') out.poison_tier = raw.poison_tier;
  if (raw.degraded === true) out.degraded = true;
  if (raw.circuit_breaker === true) out.circuit_breaker = true;
  if (typeof raw.circuit_breaker_reason === 'string') out.circuit_breaker_reason = raw.circuit_breaker_reason;
  if (raw.terminal === true) out.terminal = true;
  return out;
}

/**
 * Bounds a normal (non-degraded) `dispatchRecovery` payload before inserting it into the Manager LLM user message,
 * preventing unbounded growth from repeated failures while preserving the latest attempt/code and legacy_failure shape.
 */
export function compactDispatchRecoveryForPrompt(recovery: Json | null): Json | null {
  if (!recovery || !isRecord(recovery)) return recovery;
  if (isRecord(recovery.legacy_failure)) {
    return {
      ...recovery,
      legacy_failure: {
        ...recovery.legacy_failure,
        error: compactErrorForPrompt(recovery.legacy_failure.error, PROMPT_RECOVERY_DETAIL_MAX_CHARS),
      },
    };
  }
  const rawFailures = Array.isArray(recovery.failures) ? recovery.failures : [];
  const rawReports = Array.isArray(recovery.reports) ? recovery.reports : [];
  const build = (maxFailures: number, detailChars: number, maxReports: number) => ({
    failures: rawFailures.slice(0, maxFailures).map((row: any) => ({
      attempt: row.attempt,
      created_at: row.created_at,
      error: compactErrorForPrompt(row.error, detailChars),
      next_run_at: row.next_run_at,
      report: row.report,
      ref: row.ref,
    })),
    ...(rawFailures.length > maxFailures ? { failures_truncated: rawFailures.length - maxFailures } : {}),
    next_before_attempt: recovery.next_before_attempt ?? null,
    history_entry: recovery.history_entry,
    reports: rawReports.slice(0, maxReports).map((row: any) => ({
      attempt: row.attempt,
      created_at: row.created_at,
      code: isRecord(row.error) && typeof row.error.code === 'string' ? row.error.code : null,
      ref: row.ref,
    })),
    instruction: recovery.instruction,
  });

  let compacted = build(PROMPT_RECOVERY_MAX_FAILURES, PROMPT_RECOVERY_DETAIL_MAX_CHARS, PROMPT_RECOVERY_MAX_REPORTS);
  if (Buffer.byteLength(JSON.stringify(compacted)) > PROMPT_RECOVERY_MAX_BYTES) {
    compacted = build(2, 120, 2);
  }
  if (Buffer.byteLength(JSON.stringify(compacted)) > PROMPT_RECOVERY_MAX_BYTES) {
    compacted = build(1, 80, 0);
  }
  return compacted;
}

/** Minimal recovery summary for degraded retries (strips all historical error details). */
export function buildDegradedDispatchRecovery(params: {
  repositoryId: string;
  eventId: string;
  hint: DispatchDegradeHint;
}): Record<string, unknown> {
  return {
    degraded_retry: true,
    total_failures: params.hint.totalFailures,
    consecutive_poison_failures: params.hint.consecutivePoison,
    degraded_attempts: params.hint.degradedAttempts,
    last_attempt: params.hint.lastAttempt,
    last_error_code: params.hint.lastErrorCode,
    history_entry: '/api/repositories/' + encodeURIComponent(params.repositoryId) + '/dispatch/' + encodeURIComponent(params.eventId),
    instruction: 'Degraded minimal-context retry after a deterministic model/context rejection. Full thread history, prior error details, and raw body excerpts were omitted. Use read-only tools if you need to check live object state, keep your reason brief and objective, and avoid quoting raw body text.',
  };
}
