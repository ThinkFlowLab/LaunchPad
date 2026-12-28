import { clip, Redactor } from '../agent/common.js';
import { configuredRedactor, publicText } from '../core/redaction.js';
import type { Store } from '../storage/database.js';
import { matchGlob } from './envelope.js';
import { computeScriptDigest, computeScriptErrorFingerprint, evaluateFilterScript } from './sandbox.js';
import { detectScriptDataDependencies } from './schemas.js';
import type { CanonicalEventEnvelope } from './types.js';
import type { NormalizedWebhookContext } from './webhook-intake.js';

export const TASK_WAIT_SCRIPT_LIMITS = {
  /** Per-script QuickJS WASM hard timeout in milliseconds (zero I/O, 16 MiB memory). */
  timeout_ms: 50,
  /** Maximum number of QuickJS filter_script evaluations executed on a single webhook delivery. */
  max_scripts_per_webhook: 20,
  /** Total wall-clock script evaluation budget per webhook delivery (ms). */
  max_total_script_ms_per_webhook: 400,
  /** Minimum interval between DB updates for the same error fingerprint on one subscription (ms). */
  diagnostic_rate_limit_ms: 60_000,
  /** Maximum sanitized reason length persisted in `event_subscriptions.last_filter_error`. */
  max_diagnostic_reason_chars: 180,
} as const;

const COMPLETION_DEFAULT_EVENTS = new Set(['workflow_run', 'workflow_job', 'check_suite', 'check_run']);

/** Normalizes a raw GitHub webhook event name to the canonical family stored in `event_subscriptions.events`. */
export function normalizeTaskWaitEventName(raw: string): string {
  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed === '*') return '*';
  const base = trimmed.split('.')[0]!;
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(base)) return trimmed;
  return base === 'issue' ? 'issues' : base === 'pr' ? 'pull_request' : base;
}

/**
 * Pure event + action coarse pre-filter shared between Phase A webhook admission (`shouldEnqueueWebhook`)
 * and Phase B task-wait matching (`matchTaskWaitFastPath`) so unrelated intermediate CI deliveries never enter
 * `webhook_inbox` solely because a repository has an active subscription on another event or action.
 */
export function matchesTaskWaitEventAndAction(
  events: readonly string[],
  hints: Pick<TaskWaitHints, 'action' | 'scheduled'> | null | undefined,
  normalizedEvent: string,
  action: string | null | undefined,
  merged?: boolean | null,
): boolean {
  if (!events.length) return false;
  if (!events.includes('*') && !events.includes(normalizedEvent)) return false;

  const observedAction = typeof action === 'string' && action.trim() ? action.trim().toLowerCase() : null;
  const expectedAction = typeof hints?.action === 'string' && hints.action.trim()
    ? hints.action.trim().toLowerCase()
    : null;
  if (expectedAction && expectedAction !== '*') {
    if (expectedAction === 'merged' && normalizedEvent === 'pull_request') {
      return observedAction === 'merged' || (observedAction === 'closed' && merged === true);
    }
    return observedAction === expectedAction;
  }
  if (!expectedAction && COMPLETION_DEFAULT_EVENTS.has(normalizedEvent)) {
    return observedAction === 'completed';
  }
  return true;
}

export interface TaskWaitHints {
  run_id?: number;
  workflow?: string;
  job_name?: string;
  trigger_event?: string;
  created_after?: number;
  head_sha?: string;
  branch?: string;
  object_number?: number;
  action?: string;
  conclusion?: string;
  scheduled?: boolean;
  previous_status?: string;
  previous_error_code?: string | null;
  [key: string]: unknown;
}

export interface TaskWaitSubscriptionCandidate {
  id: string;
  events: readonly string[];
  hints: TaskWaitHints;
  filter_script?: string | null;
  last_filter_error?: string | null;
}

export interface TaskWaitFilterDiagnostic {
  decision: 'unknown' | 'error';
  error_code: string;
  line: number | null;
  fingerprint: string;
  reason: string;
  event_type: string;
  occurrences: number;
  updated_at: string;
}

export type TaskWaitMatchOutcome =
  | {
      subscription_id: string;
      outcome: 'match';
      stage: 'fast_path' | 'script';
      wake_reason: 'webhook_matched' | 'webhook_script_matched';
      script_reason: string | null;
      script_tags: string[];
      duration_ms: number;
    }
  | {
      subscription_id: string;
      outcome: 'ignore';
      stage: 'fast_path' | 'script';
      script_reason: string | null;
      duration_ms: number;
    }
  | {
      subscription_id: string;
      outcome: 'unknown' | 'error' | 'budget_skipped';
      stage: 'script';
      diagnostic: TaskWaitFilterDiagnostic;
      serialized_diagnostic: string;
      should_persist_diagnostic: boolean;
      duration_ms: number;
    };

export interface MatchTaskWaitOptions {
  store?: Store | null;
  nowMs?: number;
  scriptTimeoutMs?: number;
  maxScriptsPerWebhook?: number;
  maxTotalScriptMs?: number;
  diagnosticRateLimitMs?: number;
}

function basenameOf(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return null;
  const parts = path.trim().split('/');
  return parts.at(-1) || null;
}

function effectiveRunId(ctx: NormalizedWebhookContext): number | null {
  return ctx.normalizedEvent === 'check_suite' ? null : ctx.run_id;
}

function sanitizeDiagnosticReason(reason: string, redactor: Parameters<typeof publicText>[1]): string {
  const clean = publicText(reason, redactor)
    .replace(/\/(?:home|root|app|tmp|var|usr|etc)\/[^\s):'"]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'Filter script diagnostic').slice(0, TASK_WAIT_SCRIPT_LIMITS.max_diagnostic_reason_chars);
}

/** Parses a persisted `event_subscriptions.last_filter_error` JSON diagnostic (returns null for empty/malformed text). */
export function parseTaskWaitFilterDiagnostic(raw: string | null | undefined): TaskWaitFilterDiagnostic | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const decision = parsed.decision === 'error' ? 'error' : parsed.decision === 'unknown' ? 'unknown' : null;
    if (!decision) return null;
    const error_code = typeof parsed.error_code === 'string' && parsed.error_code.trim()
      ? parsed.error_code.trim().slice(0, 64)
      : decision;
    const line = typeof parsed.line === 'number' && Number.isSafeInteger(parsed.line) && parsed.line > 0
      ? parsed.line
      : null;
    const fingerprint = typeof parsed.fingerprint === 'string' && parsed.fingerprint.trim()
      ? parsed.fingerprint.trim().slice(0, 32)
      : '';
    const reason = typeof parsed.reason === 'string'
      ? parsed.reason.slice(0, TASK_WAIT_SCRIPT_LIMITS.max_diagnostic_reason_chars)
      : '';
    const event_type = typeof parsed.event_type === 'string' ? parsed.event_type.slice(0, 80) : '';
    const occurrences = typeof parsed.occurrences === 'number' && Number.isSafeInteger(parsed.occurrences) && parsed.occurrences >= 1
      ? parsed.occurrences
      : 1;
    const updated_at = typeof parsed.updated_at === 'string' ? parsed.updated_at.slice(0, 40) : '';
    return { decision, error_code, line, fingerprint, reason, event_type, occurrences, updated_at };
  } catch {
    return null;
  }
}

/** Formats a parsed diagnostic into a concise single-line summary safe for task logs and timeout wakeups. */
export function formatTaskWaitFilterDiagnostic(diag: TaskWaitFilterDiagnostic): string {
  const loc = diag.line != null ? ` line=${diag.line}` : '';
  const count = diag.occurrences > 1 ? ` (${diag.occurrences}x)` : '';
  const ev = diag.event_type ? ` on ${diag.event_type}` : '';
  return `[${diag.decision}:${diag.error_code}${loc}${ev}${count}] ${diag.reason}`;
}

function buildDeduplicatedDiagnostic(input: {
  existingRaw: string | null | undefined;
  decision: 'unknown' | 'error';
  error_code: string;
  line: number | null;
  fingerprint: string;
  reason: string;
  event_type: string;
  nowMs: number;
  rateLimitMs: number;
  preserveExistingNonBudgetError?: boolean;
}): { diagnostic: TaskWaitFilterDiagnostic; serialized: string; shouldPersist: boolean } {
  const existing = parseTaskWaitFilterDiagnostic(input.existingRaw);
  const nowIso = new Date(input.nowMs).toISOString();

  if (
    input.preserveExistingNonBudgetError
    && existing
    && existing.error_code !== 'webhook_script_budget_exceeded'
  ) {
    const diagnostic: TaskWaitFilterDiagnostic = {
      decision: input.decision,
      error_code: input.error_code,
      line: input.line,
      fingerprint: input.fingerprint,
      reason: input.reason,
      event_type: input.event_type,
      occurrences: 1,
      updated_at: nowIso,
    };
    return { diagnostic, serialized: JSON.stringify(diagnostic), shouldPersist: false };
  }

  if (existing && existing.fingerprint === input.fingerprint) {
    const lastMs = Date.parse(existing.updated_at);
    const withinRateLimit = Number.isFinite(lastMs) && (input.nowMs - lastMs) < input.rateLimitMs;
    const diagnostic: TaskWaitFilterDiagnostic = {
      decision: input.decision,
      error_code: input.error_code,
      line: input.line,
      fingerprint: input.fingerprint,
      reason: input.reason,
      event_type: input.event_type,
      occurrences: existing.occurrences + 1,
      updated_at: nowIso,
    };
    return {
      diagnostic,
      serialized: JSON.stringify(diagnostic),
      shouldPersist: !withinRateLimit,
    };
  }

  const diagnostic: TaskWaitFilterDiagnostic = {
    decision: input.decision,
    error_code: input.error_code,
    line: input.line,
    fingerprint: input.fingerprint,
    reason: input.reason,
    event_type: input.event_type,
    occurrences: 1,
    updated_at: nowIso,
  };
  return {
    diagnostic,
    serialized: JSON.stringify(diagnostic),
    shouldPersist: true,
  };
}

/**
 * Stage 1 (Fast Path, zero sandbox overhead):
 * Deterministic coarse event, exact key (`run_id`, `object_number + action`), and structured `hints` check
 * reading directly from Phase 1's single-pass `NormalizedWebhookContext` (never re-parsing raw payloads).
 */
export function matchTaskWaitFastPath(
  sub: Pick<TaskWaitSubscriptionCandidate, 'events' | 'hints'>,
  ctx: NormalizedWebhookContext,
  nowMs = ctx.nowMs,
): boolean {
  if (!matchesTaskWaitEventAndAction(sub.events, sub.hints, ctx.normalizedEvent, ctx.action, ctx.merged)) {
    return false;
  }

  const runId = effectiveRunId(ctx);
  if (sub.hints.run_id !== undefined && runId !== Number(sub.hints.run_id)) return false;

  if (sub.hints.workflow !== undefined) {
    const wanted = String(sub.hints.workflow).trim().toLowerCase();
    const wantedBase = basenameOf(wanted) ?? wanted;
    const matchedWorkflow = ctx.workflow_candidates.some(
      candidate => candidate === wanted || candidate === wantedBase || basenameOf(candidate) === wantedBase,
    );
    if (!matchedWorkflow) return false;
  }

  if (sub.hints.job_name !== undefined) {
    const wantedJob = String(sub.hints.job_name).trim().toLowerCase();
    const observedJob = ctx.job_name ? ctx.job_name.trim().toLowerCase() : null;
    if (!observedJob) return false;
    const matchedJob = wantedJob.includes('*') || wantedJob.includes('?')
      ? matchGlob(observedJob, wantedJob, true)
      : observedJob === wantedJob;
    if (!matchedJob) return false;
  }

  if (sub.hints.trigger_event !== undefined) {
    const wantedTrigger = String(sub.hints.trigger_event).trim().toLowerCase();
    if (!ctx.trigger_event || ctx.trigger_event !== wantedTrigger) return false;
  }

  if (sub.hints.created_after !== undefined) {
    const minMs = Number(sub.hints.created_after);
    // Allow 15s clock skew between control-plane dispatch timestamp and GitHub's run.created_at.
    const observedMs = ctx.created_at_ms ?? nowMs;
    if (Number.isFinite(minMs) && observedMs < minMs - 15_000) return false;
  }

  if (sub.hints.head_sha !== undefined) {
    const wantedSha = String(sub.hints.head_sha).trim().toLowerCase();
    if (!ctx.head_sha || !ctx.head_sha.startsWith(wantedSha)) return false;
  }

  if (sub.hints.branch !== undefined) {
    const wantedBranch = String(sub.hints.branch).trim().replace(/^refs\/heads\//, '').toLowerCase();
    const observedBranch = ctx.branch ? ctx.branch.trim().toLowerCase() : null;
    if (observedBranch !== wantedBranch) return false;
  }

  if (sub.hints.object_number !== undefined) {
    const wantedNumber = Number(sub.hints.object_number);
    // When hints.run_id already matched runId exactly, GitHub may omit pull_requests[] on fork/dispatched
    // workflow_run / workflow_job / check_run webhooks (object_numbers = []); never reject an exact run_id hit
    // solely for an empty object_numbers array, while still rejecting explicit conflicts with non-empty object_numbers.
    const runIdMatched = sub.hints.run_id !== undefined && runId === Number(sub.hints.run_id);
    if (ctx.object_numbers.length > 0) {
      if (!ctx.object_numbers.includes(wantedNumber)) return false;
    } else if (!runIdMatched) {
      return false;
    }
  }

  if (sub.hints.conclusion !== undefined) {
    if (ctx.conclusion !== String(sub.hints.conclusion).trim().toLowerCase()) return false;
  }

  return true;
}

/**
 * Two-stage deterministic matcher for task wait subscriptions (`event_subscriptions`):
 * 1. Fast path (zero sandbox cost): runs `matchTaskWaitFastPath` on every candidate. Subscriptions without
 *    `filter_script` that pass Stage 1 immediately resolve as `webhook_matched`.
 * 2. Optional QuickJS WASM script path (strictly outside DB transactions/locks, zero LLM calls): evaluates
 *    `filter_script` against Phase 1's redacted Draft 2020-12 `CanonicalEventEnvelope` under bounded per-script
 *    and per-webhook budgets. `match` -> `webhook_script_matched`; `ignore` -> skip; `unknown`/`error` ->
 *    fingerprint-deduplicated sanitized diagnostic for `last_filter_error` (never invokes Manager AI).
 */
export async function matchTaskWaitSubscriptions(
  candidates: readonly TaskWaitSubscriptionCandidate[],
  ctx: NormalizedWebhookContext,
  options: MatchTaskWaitOptions = {},
): Promise<TaskWaitMatchOutcome[]> {
  const nowMs = options.nowMs ?? ctx.nowMs;
  const scriptTimeoutMs = options.scriptTimeoutMs ?? TASK_WAIT_SCRIPT_LIMITS.timeout_ms;
  const maxScripts = Math.max(0, options.maxScriptsPerWebhook ?? TASK_WAIT_SCRIPT_LIMITS.max_scripts_per_webhook);
  const maxTotalMs = Math.max(0, options.maxTotalScriptMs ?? TASK_WAIT_SCRIPT_LIMITS.max_total_script_ms_per_webhook);
  const rateLimitMs = Math.max(0, options.diagnosticRateLimitMs ?? TASK_WAIT_SCRIPT_LIMITS.diagnostic_rate_limit_ms);

  const outcomes: TaskWaitMatchOutcome[] = [];
  const scriptQueue: TaskWaitSubscriptionCandidate[] = [];

  for (const sub of candidates) {
    if (!matchTaskWaitFastPath(sub, ctx, nowMs)) {
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'ignore',
        stage: 'fast_path',
        script_reason: null,
        duration_ms: 0,
      });
      continue;
    }
    const script = typeof sub.filter_script === 'string' && sub.filter_script.trim() ? sub.filter_script : null;
    if (!script) {
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'match',
        stage: 'fast_path',
        wake_reason: 'webhook_matched',
        script_reason: null,
        script_tags: [],
        duration_ms: 0,
      });
      continue;
    }
    scriptQueue.push(sub);
  }

  if (!scriptQueue.length) return outcomes;

  const redactor = options.store ? configuredRedactor(options.store, ctx.repositoryId) : new Redactor();
  let cachedEnvelope: CanonicalEventEnvelope | null | undefined;
  let cachedEnvelopeWithRaw: CanonicalEventEnvelope | null | undefined;
  const resolveEnvelope = (needsRaw: boolean): CanonicalEventEnvelope | null => {
    if (needsRaw) {
      if (cachedEnvelopeWithRaw === undefined) {
        cachedEnvelopeWithRaw = ctx.toCanonicalEnvelope({ store: options.store ?? null, includeRaw: true });
      }
      return cachedEnvelopeWithRaw;
    }
    if (cachedEnvelope === undefined) {
      cachedEnvelope = ctx.toCanonicalEnvelope({ store: options.store ?? null, includeRaw: false });
    }
    return cachedEnvelope;
  };

  let scriptsEvaluated = 0;
  let totalScriptMs = 0;

  for (const sub of scriptQueue) {
    const script = sub.filter_script!;
    const scriptDigest = computeScriptDigest(script);

    if (scriptsEvaluated >= maxScripts || totalScriptMs >= maxTotalMs) {
      const reason = sanitizeDiagnosticReason(
        `Per-webhook filter_script budget exceeded (${scriptsEvaluated}/${maxScripts} scripts, ${Math.round(totalScriptMs)}/${maxTotalMs}ms); waiting for subsequent event or timeout.`,
        redactor,
      );
      const fingerprint = computeScriptErrorFingerprint({
        script_digest: scriptDigest,
        error_code: 'webhook_script_budget_exceeded',
        line: null,
        reason: 'webhook_script_budget_exceeded',
      });
      const dedup = buildDeduplicatedDiagnostic({
        existingRaw: sub.last_filter_error,
        decision: 'unknown',
        error_code: 'webhook_script_budget_exceeded',
        line: null,
        fingerprint,
        reason,
        event_type: ctx.canonicalEventType ?? ctx.route,
        nowMs,
        rateLimitMs,
        preserveExistingNonBudgetError: true,
      });
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'budget_skipped',
        stage: 'script',
        diagnostic: dedup.diagnostic,
        serialized_diagnostic: dedup.serialized,
        // Per-webhook script budget is a hot-path capacity guard, not a script defect:
        // never trigger per-subscription DB writes for skipped rows under webhook floods.
        should_persist_diagnostic: false,
        duration_ms: 0,
      });
      continue;
    }

    const needsRaw = detectScriptDataDependencies(script).includes('raw');
    const envelope = resolveEnvelope(needsRaw);
    if (!envelope) {
      const reason = sanitizeDiagnosticReason(
        `Event "${ctx.route}" has no canonical Event JSON Schema for filter_script; use structured hints or subscribe to a canonical event type.`,
        redactor,
      );
      const fingerprint = computeScriptErrorFingerprint({
        script_digest: scriptDigest,
        error_code: 'canonical_envelope_unavailable',
        line: null,
        reason: ctx.route,
      });
      const dedup = buildDeduplicatedDiagnostic({
        existingRaw: sub.last_filter_error,
        decision: 'unknown',
        error_code: 'canonical_envelope_unavailable',
        line: null,
        fingerprint,
        reason,
        event_type: ctx.route,
        nowMs,
        rateLimitMs,
      });
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'unknown',
        stage: 'script',
        diagnostic: dedup.diagnostic,
        serialized_diagnostic: dedup.serialized,
        should_persist_diagnostic: dedup.shouldPersist,
        duration_ms: 0,
      });
      continue;
    }

    const started = performance.now();
    const res = await evaluateFilterScript(script, envelope, { timeoutMs: scriptTimeoutMs });
    const elapsedMs = Math.max(0, performance.now() - started);
    scriptsEvaluated += 1;
    totalScriptMs += Math.max(elapsedMs, res.duration_ms);

    if (res.decision === 'match') {
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'match',
        stage: 'script',
        wake_reason: 'webhook_script_matched',
        script_reason: res.reason ? sanitizeDiagnosticReason(res.reason, redactor) : null,
        script_tags: res.tags,
        duration_ms: res.duration_ms,
      });
      continue;
    }

    if (res.decision === 'ignore') {
      outcomes.push({
        subscription_id: sub.id,
        outcome: 'ignore',
        stage: 'script',
        script_reason: res.reason ? sanitizeDiagnosticReason(res.reason, redactor) : null,
        duration_ms: res.duration_ms,
      });
      continue;
    }

    const decision: 'unknown' | 'error' = res.decision === 'error' ? 'error' : 'unknown';
    const errorCode = decision === 'error' ? (res.error_code ?? 'runtime_error') : 'unknown';
    const line = decision === 'error' ? (res.line ?? null) : null;
    const cleanReason = sanitizeDiagnosticReason(
      res.reason || (decision === 'unknown' ? 'Filter script returned unknown.' : 'Filter script error.'),
      redactor,
    );
    const fingerprint = (decision === 'error' && res.fingerprint)
      ? res.fingerprint
      : computeScriptErrorFingerprint({
          script_digest: scriptDigest,
          error_code: errorCode,
          line,
          reason: cleanReason,
        });
    const dedup = buildDeduplicatedDiagnostic({
      existingRaw: sub.last_filter_error,
      decision,
      error_code: errorCode,
      line,
      fingerprint,
      reason: cleanReason,
      event_type: envelope.event_type,
      nowMs,
      rateLimitMs,
    });
    outcomes.push({
      subscription_id: sub.id,
      outcome: decision,
      stage: 'script',
      diagnostic: dedup.diagnostic,
      serialized_diagnostic: dedup.serialized,
      should_persist_diagnostic: dedup.shouldPersist,
      duration_ms: res.duration_ms,
    });
  }

  return outcomes;
}

/** Evaluates a single task wait subscription via the shared two-stage deterministic matcher. */
export async function evaluateTaskWaitSubscription(
  sub: TaskWaitSubscriptionCandidate,
  ctx: NormalizedWebhookContext,
  options: MatchTaskWaitOptions = {},
): Promise<TaskWaitMatchOutcome> {
  const [outcome] = await matchTaskWaitSubscriptions([sub], ctx, options);
  return outcome!;
}

/** Builds a concise wakeup summary directly from `NormalizedWebhookContext`. */
export function summarizeNormalizedWebhook(ctx: NormalizedWebhookContext): string {
  const p = ctx.payload as any;
  let summary = ctx.route;
  if (ctx.normalizedEvent === 'workflow_run' && p?.workflow_run) {
    summary = `workflow_run.${ctx.action ?? 'event'} ${p.workflow_run.name || p.workflow_run.path || '#' + p.workflow_run.id} (${p.workflow_run.conclusion || p.workflow_run.status || 'unknown'})`;
  } else if (ctx.normalizedEvent === 'workflow_job' && p?.workflow_job) {
    summary = `workflow_job.${ctx.action ?? 'event'} ${p.workflow_job.name || '#' + p.workflow_job.id} (${p.workflow_job.conclusion || p.workflow_job.status || 'unknown'})`;
  } else if (ctx.normalizedEvent === 'check_suite' && p?.check_suite) {
    summary = `check_suite.${ctx.action ?? 'event'} (${p.check_suite.conclusion || p.check_suite.status || 'unknown'}) on ${(ctx.head_sha || '').slice(0, 12)}`;
  } else if (ctx.normalizedEvent === 'check_run' && p?.check_run) {
    summary = `check_run.${ctx.action ?? 'event'} ${p.check_run.name || '#' + p.check_run.id} (${p.check_run.conclusion || p.check_run.status || 'unknown'})`;
  } else if (p?.pull_request?.number) {
    summary = `${ctx.route} PR #${p.pull_request.number}: ${String(p.pull_request.title || '').slice(0, 120)}`;
  } else if (p?.issue?.number) {
    summary = `${ctx.route} #${p.issue.number}: ${String(p.issue.title || '').slice(0, 120)}`;
  }
  return summary.slice(0, 300);
}

/** Builds the structured wakeup payload excerpt directly from `NormalizedWebhookContext` without re-parsing facts. */
export function buildNormalizedWebhookExcerpt(ctx: NormalizedWebhookContext): Record<string, unknown> {
  const p = ctx.payload as any;
  const runId = effectiveRunId(ctx);
  const branch = ctx.branch ? ctx.branch.toLowerCase() : null;
  const resolvedJobPath = ctx.normalizedEvent === 'workflow_job' ? ctx.workflow_path : null;
  const resolvedJobWorkflowName = ctx.normalizedEvent === 'workflow_job' ? (ctx.resolvedJobMeta?.workflow_name ?? null) : null;

  const excerpt: Record<string, unknown> = {
    event: ctx.normalizedEvent,
    action: ctx.action,
    ...(ctx.canonicalEventType ? { canonical_event_type: ctx.canonicalEventType } : {}),
    ...(runId ? { run_id: runId } : {}),
    ...(ctx.head_sha ? { head_sha: ctx.head_sha } : {}),
    ...(branch ? { branch } : {}),
    ...(ctx.object_numbers.length ? { object_numbers: [...ctx.object_numbers] } : {}),
    ...(ctx.conclusion ? { conclusion: ctx.conclusion } : {}),
    ...(p?.sender?.login ? { sender: String(p.sender.login) } : {}),
  };
  if (p?.workflow_run) {
    excerpt.workflow_run = {
      id: p.workflow_run.id,
      name: p.workflow_run.name ?? null,
      display_title: ctx.display_title ?? null,
      path: p.workflow_run.path ?? null,
      workflow_id: p.workflow_run.workflow_id ?? null,
      run_number: p.workflow_run.run_number ?? null,
      run_attempt: p.workflow_run.run_attempt ?? null,
      event: p.workflow_run.event ?? null,
      status: p.workflow_run.status ?? null,
      conclusion: p.workflow_run.conclusion ?? null,
      head_branch: p.workflow_run.head_branch ?? null,
      head_sha: p.workflow_run.head_sha ?? null,
      created_at: p.workflow_run.created_at ?? null,
      html_url: p.workflow_run.html_url ?? null,
    };
  }
  if (p?.workflow_job) {
    excerpt.workflow_job = {
      id: p.workflow_job.id,
      run_id: p.workflow_job.run_id ?? null,
      name: p.workflow_job.name ?? null,
      workflow_name: p.workflow_job.workflow_name ?? resolvedJobWorkflowName ?? null,
      ...(resolvedJobPath ? { workflow_path: resolvedJobPath } : {}),
      ...(ctx.trigger_event ? { trigger_event: ctx.trigger_event } : {}),
      status: p.workflow_job.status ?? null,
      conclusion: p.workflow_job.conclusion ?? null,
      head_branch: p.workflow_job.head_branch ?? null,
      head_sha: p.workflow_job.head_sha ?? null,
      started_at: p.workflow_job.started_at ?? null,
      completed_at: p.workflow_job.completed_at ?? null,
      html_url: p.workflow_job.html_url ?? null,
    };
  }
  if (p?.check_suite) {
    excerpt.check_suite = {
      id: p.check_suite.id,
      status: p.check_suite.status ?? null,
      conclusion: p.check_suite.conclusion ?? null,
      head_branch: p.check_suite.head_branch ?? null,
      head_sha: p.check_suite.head_sha ?? null,
      app: p.check_suite.app?.slug ?? p.check_suite.app?.name ?? null,
    };
  }
  if (p?.check_run) {
    excerpt.check_run = {
      id: p.check_run.id,
      name: p.check_run.name ?? null,
      status: p.check_run.status ?? null,
      conclusion: p.check_run.conclusion ?? null,
      head_sha: p.check_run.head_sha ?? null,
      html_url: p.check_run.html_url ?? null,
    };
  }
  if (p?.comment) {
    excerpt.comment = {
      id: p.comment.id,
      author: p.comment.user?.login ?? null,
      html_url: p.comment.html_url ?? null,
      body: clip(p.comment.body, 1500),
    };
  }
  if (p?.review) {
    excerpt.review = {
      id: p.review.id,
      state: p.review.state ?? null,
      author: p.review.user?.login ?? null,
      html_url: p.review.html_url ?? null,
      body: clip(p.review.body, 1500),
    };
  }
  if (p?.pull_request) {
    excerpt.pull_request = {
      number: p.pull_request.number,
      state: p.pull_request.state ?? null,
      merged: p.pull_request.merged ?? null,
      draft: p.pull_request.draft ?? null,
      title: String(p.pull_request.title ?? '').slice(0, 240),
      head_sha: p.pull_request.head?.sha ?? null,
      head_ref: p.pull_request.head?.ref ?? null,
      base_ref: p.pull_request.base?.ref ?? null,
      html_url: p.pull_request.html_url ?? null,
    };
  } else if (p?.issue) {
    excerpt.issue = {
      number: p.issue.number,
      state: p.issue.state ?? null,
      title: String(p.issue.title ?? '').slice(0, 240),
      html_url: p.issue.html_url ?? null,
    };
  }
  return excerpt;
}
