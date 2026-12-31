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

/** Persistent non-transient model/output failures: 2 normal -> 3 degraded -> break. */
export const SLOW_POISON_MAX_ATTEMPTS = 5;
export const SLOW_POISON_DEGRADE_AFTER = 2;

/** Bounded recovery payload limits for normal (non-degraded) LLM retries. */
export const PROMPT_RECOVERY_MAX_FAILURES = 4;
export const PROMPT_RECOVERY_MAX_REPORTS = 4;
export const PROMPT_RECOVERY_DETAIL_MAX_CHARS = 300;
export const PROMPT_RECOVERY_MAX_BYTES = 2400;

const SLOW_POISON_CODES = new Set([
  'model_response_invalid',
  'dispatch_decision_invalid',
  'agent_output_invalid',
  'manager_dispatch_failed',
  'model_request_invalid',
]);

const CONTENT_MODERATION_CODES = new Set([
  'model_response_invalid',
  'model_request_invalid',
  'manager_dispatch_failed',
]);

const PROTECTED_NON_POISON_CODES = new Set([
  'dispatch_cancelled',
  'dispatch_lease_lost',
  'dispatch_context_changed',
  'agent_turn_limit',
  'role_authority_revoked',
  'model_authentication_failed',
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
  'role_configuration',
  'publication',
]);

const CONTENT_MODERATION_PATTERN = /inappropriate\s+content|data\s*inspection\s*failed|datainspectionfailed|content[_\s-]?filter|content[_\s-]?policy|safety[_\s-]?(?:filter|block|policy|violation|check)|moderation|prohibited[_\s-]?content|blocked\s+by\s+(?:content|safety|policy)|sensitive\s+content|输入(?:内容)?(?:不合法|敏感|违规)|输出(?:内容)?(?:不合法|敏感|违规)|内容安全|安全审核/i;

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
 * network/GitHub/environment/configuration/auth errors, and `agent_turn_limit` are strictly protected.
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

  if (errorState === 'waiting_environment' || errorState === 'waiting_configuration' || errorState === 'waiting_permission') {
    return none;
  }

  const cause = failureCause(code, errorState);
  if (PROTECTED_CAUSES.has(cause)) return none;

  // Deterministic provider 4xx rejections (strictly excludes 408/429 which map to cause='external').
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

  // Slow safety net for persistent non-transient model/decision output failures.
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

/**
 * Whitelist-based fact minimizer for degraded dispatch retries.
 * Strips raw free-form text (`body_excerpt`, `comment.body`, `review.body`, `trigger.previous.body`, etc.)
 * while preserving structured decision facts (PR/Issue metadata, blocking/passed state, development basis/claim
 * metadata, revisions, CI run/job metadata, and rule context).
 */
export function degradeDispatchFacts(facts: unknown): Record<string, unknown> {
  if (!isRecord(facts)) return { degraded_omitted_text: true };
  const out: Record<string, unknown> = {
    ...pickScalars(facts, [
      'event', 'action', 'actor', 'label', 'bot_pull_request',
      'head_sha', 'base_sha', 'base_ref',
      'merge_group', 'merge_group_sha', 'merge_group_branch',
      'workflow_run_id', 'check_suite_id',
      'schedule_id', 'occurrence_id', 'source_task_id',
      'is_conflicted', 'sources',
    ]),
    degraded_omitted_text: true,
  };

  if (isRecord(facts.object)) {
    const obj: Record<string, unknown> = {
      ...pickScalars(facts.object, ['number', 'state', 'author', 'draft', 'head', 'base', 'url'], 300),
      ...(clipText(facts.object.title, 200) !== null ? { title: clipText(facts.object.title, 200) } : {}),
    };
    if (Array.isArray(facts.object.labels)) {
      obj.labels = facts.object.labels
        .map((l: unknown) => typeof l === 'string' ? l : isRecord(l) && typeof l.name === 'string' ? l.name : null)
        .filter((l): l is string => !!l)
        .slice(0, 30);
    }
    if (facts.object.body_excerpt || facts.object.body) obj.body_omitted = true;
    out.object = obj;
  }

  if (isRecord(facts.trigger)) {
    const trig: Record<string, unknown> = {
      ...pickScalars(facts.trigger, [
        'event', 'action', 'reason', 'actor', 'actor_id', 'actor_type',
        'label', 'url', 'edited', 'state', 'before', 'after',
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
    out.review = {
      ...pickScalars(facts.review, ['id', 'author', 'association', 'state', 'verdict', 'url', 'commit_id'], 300),
      body_omitted: true,
    };
  }

  if (isRecord(facts.push)) {
    out.push = pickScalars(facts.push, ['event', 'action', 'reason', 'actor', 'before', 'after'], 200);
  }

  if (isRecord(facts.bot_review_blocking)) {
    const b = facts.bot_review_blocking;
    out.bot_review_blocking = {
      ...pickScalars(b, ['blocking', 'head_sha', 'has_changes_requested', 'has_blocking_check_run'], 120),
      pending_blockers_count: Array.isArray(b.pending_blockers) ? b.pending_blockers.length : 0,
      ...(Array.isArray(b.pending_blockers)
        ? {
            pending_blockers: b.pending_blockers.slice(0, 10).map((item: unknown) =>
              isRecord(item) ? pickScalars(item, ['id', 'finding_ref', 'severity', 'path', 'comment_id'], 160) : {},
            ),
          }
        : {}),
    };
  }

  if (isRecord(facts.bot_review_passed)) {
    out.bot_review_passed = pickScalars(facts.bot_review_passed, ['passed', 'head_sha', 'via', 'has_passing_check_run'], 120);
  }

  if (isRecord(facts.development)) {
    const dev = facts.development;
    const minDev: Record<string, unknown> = pickScalars(dev, [
      'label', 'labeled_by', 'claimed', 'can_develop', 'auto_develop_ready', 'needs_human',
    ], 160);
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
      minDev.review = pickScalars(dev.review, ['status', 'verdict', 'conclusion', 'needs_human', 'head_sha', 'task_id', 'comment_id'], 160);
    }
    if (isRecord(dev.basis)) {
      minDev.basis = pickScalars(dev.basis, ['kind', 'label', 'labeled_by', 'comment_id'], 160);
    }
    out.development = minDev;
  }

  if (isRecord(facts.revisions)) {
    const rev = facts.revisions;
    const minRev: Record<string, unknown> = pickScalars(rev, [
      'for_requests', 'for_this_author',
      'round', 'count', 'max_rounds', 'limit', 'remaining', 'source_task_id', 'pr_number', 'head_sha',
    ], 160);
    if (Array.isArray(rev.requests)) {
      minRev.requests = rev.requests.slice(0, 10).map((r: unknown) =>
        isRecord(r) ? pickScalars(r, ['type', 'id', 'author', 'actor', 'url', 'edited'], 240) : null,
      ).filter(Boolean);
    }
    out.revisions = minRev;
  }

  if (isRecord(facts.run)) {
    out.run = {
      ...pickScalars(facts.run, ['id', 'attempt', 'head_sha', 'workflow', 'workflow_path', 'branch', 'conclusion', 'status', 'url', 'event'], 240),
      ...(clipText(facts.run.display_title, 160) !== null ? { display_title: clipText(facts.run.display_title, 160) } : {}),
    };
  }

  if (Array.isArray(facts.failed_jobs)) {
    out.failed_jobs = facts.failed_jobs.slice(0, 10).map((job: unknown) =>
      isRecord(job)
        ? {
            ...pickScalars(job, ['id', 'conclusion', 'status', 'url'], 240),
            ...(clipText(job.name, 120) !== null ? { name: clipText(job.name, 120) } : {}),
          }
        : null,
    ).filter(Boolean);
  }

  if (isRecord(facts.release)) {
    out.release = pickScalars(facts.release, ['version', 'target_sha', 'tag', 'url'], 240);
  }

  if (isRecord(facts.automation_rule)) {
    out.automation_rule = {
      ...pickScalars(facts.automation_rule, ['rule_id', 'rule_name', 'reason'], 240),
      ...(clipText(facts.automation_rule.instruction, 300) !== null ? { instruction: clipText(facts.automation_rule.instruction, 300) } : {}),
    };
  }

  if (isRecord(facts.linked_pull_request)) {
    out.linked_pull_request = pickScalars(facts.linked_pull_request, ['number', 'state', 'author', 'draft', 'head', 'base', 'url'], 240);
  }

  if (isRecord(facts.repository_active_work)) {
    const aw = facts.repository_active_work;
    out.repository_active_work = {
      ...(Array.isArray(aw.active_tasks) ? { active_task_ids: aw.active_tasks.slice(0, 20).map((t: any) => t?.id).filter(Boolean) } : {}),
      ...(Array.isArray(aw.open_bot_pull_requests) ? { open_bot_pr_numbers: aw.open_bot_pull_requests.slice(0, 20).map((p: any) => p?.number).filter(Boolean) } : {}),
    };
  }

  if (Array.isArray(facts.changes_since_last_check)) {
    out.changes_since_last_check = facts.changes_since_last_check
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 10);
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
