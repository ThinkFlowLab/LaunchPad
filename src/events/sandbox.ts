import { Worker } from 'node:worker_threads';
import { Redactor } from '../agent/common.js';
import { publicText } from '../core/redaction.js';
import { digest } from '../core/security.js';
import { detectScriptDataDependencies } from './schemas.js';
import type {
  SandboxDryRunRequest,
  SandboxDryRunResponse,
  SandboxEvaluateRequest,
  SandboxEvaluateResponse,
  SandboxValidateRequest,
  SandboxValidateResponse,
  SandboxWorkerRequest,
  SandboxWorkerResponse,
} from './sandbox-worker.js';
import {
  EVENT_FILTER_LIMITS,
  type CanonicalEventEnvelope,
  type EventFilterDryRunItem,
  type EventFilterDryRunSummary,
  type EventFilterErrorCode,
  type EventFilterResult,
  type EventFilterScriptValidation,
} from './types.js';

const DEFAULT_POOL_SIZE = 2;
const DEFAULT_MAX_QUEUE_SIZE = 128;
const WORKER_WATCHDOG_SLACK_MS = 1_500;
const WORKER_IDLE_TTL_MS = 120_000;

let configuredPoolSize = DEFAULT_POOL_SIZE;
let configuredMaxQueueSize = DEFAULT_MAX_QUEUE_SIZE;

export function computeScriptDigest(script: string): string {
  return digest(script);
}

/**
 * Computes a stable error fingerprint tied to `(scriptDigest, error_code, line, normalizedMessage)`
 * so identical repeated failures fold cleanly, while editing the script produces a fresh fingerprint.
 */
export function computeScriptErrorFingerprint(input: {
  script_digest: string;
  error_code?: EventFilterErrorCode | string;
  line?: number | null;
  reason: string;
}): string {
  const normalizedReason = input.reason
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return digest(
    `${input.script_digest}|${input.error_code ?? 'runtime_error'}|${input.line ?? 0}|${normalizedReason}`,
  ).slice(0, 16);
}

function sanitizeErrorReason(reason: string): string {
  const clean = publicText(reason, new Redactor())
    .replace(/\/(?:home|root|app|tmp|var|usr|etc)\/[^\s):'"]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'Filter script error').slice(0, EVENT_FILTER_LIMITS.max_reason_chars);
}

interface PendingJob {
  id: number;
  request: SandboxWorkerRequest;
  watchdogMs: number;
  resolve: (res: SandboxWorkerResponse) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  activeJob: PendingJob | null;
  timer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Unprivileged `worker_threads` pool running isolated QuickJS WASM sandboxes (`env: {}`).
 * Every execution gets a fresh QuickJSRuntime + QuickJSContext that is disposed immediately;
 * main-thread watchdogs terminate & replace any stuck worker.
 */
class EventFilterSandboxPool {
  private readonly maxWorkers: number;
  private readonly maxQueueSize: number;
  private readonly slots = new Set<WorkerSlot>();
  private readonly queue: PendingJob[] = [];
  private nextId = 1;
  private closed = false;
  private rejectedOverflow = 0;

  constructor(maxWorkers = DEFAULT_POOL_SIZE, maxQueueSize = DEFAULT_MAX_QUEUE_SIZE) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxQueueSize = Math.max(1, maxQueueSize);
  }

  private createSlot(): WorkerSlot {
    const worker = new Worker(new URL('./sandbox-worker.js', import.meta.url), {
      env: {},
      workerData: {},
    });
    worker.unref();
    const slot: WorkerSlot = {
      worker,
      busy: false,
      activeJob: null,
      timer: null,
      idleTimer: null,
    };
    this.slots.add(slot);

    worker.on('message', (msg: SandboxWorkerResponse) => {
      const job = slot.activeJob;
      if (!job || msg.id !== job.id) return;
      this.clearSlotTimer(slot);
      slot.activeJob = null;
      slot.busy = false;
      job.resolve(msg);
      this.drainQueue();
      this.armIdleTimer(slot);
    });

    worker.on('error', err => {
      this.evictSlot(slot, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on('exit', code => {
      if (this.slots.has(slot)) {
        this.evictSlot(slot, new Error(`QuickJS sandbox worker exited (code ${code})`));
      }
    });

    // Call unref() AFTER registering the 'message' listener, because attaching a message
    // listener implicitly re-refs a Node.js Worker and would otherwise keep CLI/test processes alive.
    worker.unref();

    return slot;
  }

  private clearSlotTimer(slot: WorkerSlot): void {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  private armIdleTimer(slot: WorkerSlot): void {
    if (slot.busy || !this.slots.has(slot)) return;
    slot.worker.unref();
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy && this.slots.has(slot)) {
        this.evictSlot(slot, null);
      }
    }, WORKER_IDLE_TTL_MS);
    slot.idleTimer.unref?.();
  }

  private evictSlot(slot: WorkerSlot, err: Error | null): void {
    this.clearSlotTimer(slot);
    this.slots.delete(slot);
    const job = slot.activeJob;
    slot.activeJob = null;
    slot.busy = false;
    void slot.worker.terminate().catch(() => {});
    if (job) {
      job.reject(err ?? new Error('QuickJS sandbox worker terminated'));
    }
    if (!this.closed) this.drainQueue();
  }

  private dispatch(slot: WorkerSlot, job: PendingJob): void {
    this.clearSlotTimer(slot);
    slot.busy = true;
    slot.activeJob = job;
    // Keep the event loop alive while a job is in flight; armIdleTimer() unrefs the worker once idle.
    slot.worker.ref();
    slot.timer = setTimeout(() => {
      this.evictSlot(slot, new Error('QuickJS sandbox watchdog timeout'));
    }, job.watchdogMs);
    slot.timer.unref?.();
    slot.worker.postMessage(job.request);
  }

  private drainQueue(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      let freeSlot: WorkerSlot | null = null;
      for (const slot of this.slots) {
        if (!slot.busy) {
          freeSlot = slot;
          break;
        }
      }
      if (!freeSlot && this.slots.size < this.maxWorkers) {
        freeSlot = this.createSlot();
      }
      if (!freeSlot) return;
      const job = this.queue.shift()!;
      this.dispatch(freeSlot, job);
    }
  }

  submit<T extends SandboxWorkerResponse>(
    build: (id: number) => SandboxWorkerRequest,
    watchdogMs: number,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Event filter sandbox pool is closed'));
    }
    let hasFreeSlot = false;
    for (const slot of this.slots) {
      if (!slot.busy) {
        hasFreeSlot = true;
        break;
      }
    }
    const canSpawn = this.slots.size < this.maxWorkers;
    if (!hasFreeSlot && !canSpawn && this.queue.length >= this.maxQueueSize) {
      this.rejectedOverflow++;
      return Promise.reject(new Error(`Event filter sandbox queue limit exceeded (${this.maxQueueSize})`));
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const job: PendingJob = {
        id,
        request: build(id),
        watchdogMs,
        resolve: resolve as (res: SandboxWorkerResponse) => void,
        reject,
      };
      this.queue.push(job);
      this.drainQueue();
    });
  }

  stats() {
    let busy = 0;
    for (const slot of this.slots) if (slot.busy) busy++;
    return {
      workers: this.slots.size,
      busy,
      queued: this.queue.length,
      maxWorkers: this.maxWorkers,
      maxQueueSize: this.maxQueueSize,
      rejectedOverflow: this.rejectedOverflow,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.queue.length) {
      this.queue.shift()!.reject(new Error('Event filter sandbox pool closed'));
    }
    const terminations: Array<Promise<unknown>> = [];
    for (const slot of [...this.slots]) {
      this.clearSlotTimer(slot);
      const job = slot.activeJob;
      slot.activeJob = null;
      slot.busy = false;
      this.slots.delete(slot);
      if (job) job.reject(new Error('Event filter sandbox pool closed'));
      terminations.push(slot.worker.terminate().catch(() => {}));
    }
    await Promise.allSettled(terminations);
  }
}

let sharedPool: EventFilterSandboxPool | null = null;

function getSharedPool(): EventFilterSandboxPool {
  if (!sharedPool) {
    sharedPool = new EventFilterSandboxPool(configuredPoolSize, configuredMaxQueueSize);
  }
  return sharedPool;
}

/** Terminates pooled QuickJS sandbox workers cleanly (used during graceful shutdown and test teardown). */
export async function closeEventFilterSandbox(): Promise<void> {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.close();
}

/** Allows tests to configure EventFilterSandboxPool worker/queue bounds cleanly. */
export async function configureEventFilterSandboxForTest(
  overrides: { maxWorkers?: number; maxQueueSize?: number } | null,
): Promise<void> {
  await closeEventFilterSandbox();
  configuredPoolSize = overrides?.maxWorkers !== undefined ? Math.max(1, Math.floor(overrides.maxWorkers)) : DEFAULT_POOL_SIZE;
  configuredMaxQueueSize = overrides?.maxQueueSize !== undefined ? Math.max(1, Math.floor(overrides.maxQueueSize)) : DEFAULT_MAX_QUEUE_SIZE;
}

/** O(1) runtime snapshot of the event-filter sandbox worker pool for runtime health gauges and tests. */
export function getEventFilterSandboxStats() {
  return sharedPool?.stats() ?? {
    workers: 0,
    busy: 0,
    queued: 0,
    maxWorkers: configuredPoolSize,
    maxQueueSize: configuredMaxQueueSize,
    rejectedOverflow: 0,
  };
}

/** Diagnostic snapshot of the event-filter sandbox pool, for tests. */
export function getEventFilterSandboxStatsForTest() {
  return getEventFilterSandboxStats();
}

function clampTimeout(ms?: number): number {
  if (ms === undefined || !Number.isFinite(ms)) return EVENT_FILTER_LIMITS.default_timeout_ms;
  return Math.max(EVENT_FILTER_LIMITS.min_timeout_ms, Math.min(EVENT_FILTER_LIMITS.max_timeout_ms, Math.round(ms)));
}

function decorateResult(scriptDigest: string, raw: EventFilterResult): EventFilterResult {
  if (raw.decision !== 'error') {
    return {
      decision: raw.decision,
      reason: sanitizeErrorReason(raw.reason),
      tags: raw.tags,
      duration_ms: raw.duration_ms,
    };
  }
  const cleanReason = sanitizeErrorReason(raw.reason);
  const errorCode = raw.error_code ?? 'runtime_error';
  const line = raw.line ?? null;
  return {
    decision: 'error',
    reason: cleanReason,
    tags: raw.tags,
    duration_ms: raw.duration_ms,
    error_code: errorCode,
    line,
    column: raw.column ?? null,
    fingerprint: computeScriptErrorFingerprint({
      script_digest: scriptDigest,
      error_code: errorCode,
      line,
      reason: cleanReason,
    }),
  };
}

/**
 * Validates script byte limit (<= 16 KiB), JS syntax, and presence of `function filter(event, helpers)`
 * inside an isolated QuickJS WASM sandbox (never parsed on the control-plane main thread).
 */
export async function validateFilterScript(
  script: string,
  options: { timeoutMs?: number } = {},
): Promise<EventFilterScriptValidation> {
  if (typeof script !== 'string' || !script.trim()) {
    return {
      valid: false,
      bytes: 0,
      error_code: 'syntax_error',
      reason: 'Filter script cannot be empty.',
      line: null,
      column: null,
      dependencies: [],
    };
  }
  const bytes = Buffer.byteLength(script, 'utf8');
  if (bytes > EVENT_FILTER_LIMITS.max_script_bytes) {
    return {
      valid: false,
      bytes,
      error_code: 'script_too_large',
      reason: `Filter script is ${bytes} bytes, exceeding the ${EVENT_FILTER_LIMITS.max_script_bytes}-byte (16 KiB) limit.`,
      line: null,
      column: null,
      dependencies: [],
    };
  }
  const timeoutMs = clampTimeout(options.timeoutMs);
  const dependencies = detectScriptDataDependencies(script);
  try {
    const res = await getSharedPool().submit<SandboxValidateResponse>(
      id => ({ id, kind: 'validate', script, timeout_ms: timeoutMs } satisfies SandboxValidateRequest),
      timeoutMs + WORKER_WATCHDOG_SLACK_MS,
    );
    if (res.valid) {
      return { valid: true, bytes, dependencies };
    }
    return {
      valid: false,
      bytes,
      error_code: res.error_code ?? 'syntax_error',
      reason: sanitizeErrorReason(res.reason || 'Filter script validation failed.'),
      line: res.line ?? null,
      column: res.column ?? null,
      dependencies,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Validation worker error';
    return {
      valid: false,
      bytes,
      error_code: /timeout/i.test(msg) ? 'timeout' : 'sandbox_error',
      reason: sanitizeErrorReason(msg),
      line: null,
      column: null,
      dependencies,
    };
  }
}

/**
 * Evaluates a user filter script against a single canonical event envelope inside an isolated QuickJS WASM sandbox.
 * Never throws on script errors: syntax errors, exceptions, timeouts, OOM, and invalid return shapes are normalized
 * to `{ decision: 'error', reason, error_code, line, fingerprint }`.
 */
export async function evaluateFilterScript(
  script: string,
  envelope: CanonicalEventEnvelope,
  options: { timeoutMs?: number } = {},
): Promise<EventFilterResult> {
  const scriptDigest = computeScriptDigest(script || '');
  const scriptBytes = Buffer.byteLength(script || '', 'utf8');
  if (scriptBytes === 0 || scriptBytes > EVENT_FILTER_LIMITS.max_script_bytes) {
    return decorateResult(scriptDigest, {
      decision: 'error',
      reason: scriptBytes === 0
        ? 'Filter script is empty.'
        : `Filter script exceeds ${EVENT_FILTER_LIMITS.max_script_bytes}-byte (16 KiB) limit.`,
      tags: [],
      duration_ms: 0,
      error_code: scriptBytes === 0 ? 'syntax_error' : 'script_too_large',
      line: null,
      column: null,
    });
  }

  const eventJson = JSON.stringify(envelope);
  const eventBytes = Buffer.byteLength(eventJson, 'utf8');
  if (eventBytes > EVENT_FILTER_LIMITS.max_event_bytes) {
    return decorateResult(scriptDigest, {
      decision: 'error',
      reason: `Event payload is ${eventBytes} bytes, exceeding the ${EVENT_FILTER_LIMITS.max_event_bytes}-byte (128 KiB) sandbox limit.`,
      tags: [],
      duration_ms: 0,
      error_code: 'event_too_large',
      line: null,
      column: null,
    });
  }

  const timeoutMs = clampTimeout(options.timeoutMs);
  try {
    const res = await getSharedPool().submit<SandboxEvaluateResponse>(
      id => ({ id, kind: 'evaluate', script, event_json: eventJson, timeout_ms: timeoutMs } satisfies SandboxEvaluateRequest),
      timeoutMs + WORKER_WATCHDOG_SLACK_MS,
    );
    return decorateResult(scriptDigest, res.result);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Sandbox evaluation failed';
    return decorateResult(scriptDigest, {
      decision: 'error',
      reason: msg,
      tags: [],
      duration_ms: timeoutMs,
      error_code: /timeout/i.test(msg) ? 'timeout' : 'sandbox_error',
      line: null,
      column: null,
    });
  }
}

/**
 * Batch four-state dry-run against historical canonical event envelopes inside the QuickJS WASM sandbox.
 * Zero LLM cost; each event runs in its own isolated fresh QuickJS runtime.
 */
export async function dryRunFilterScript(
  script: string,
  envelopes: readonly CanonicalEventEnvelope[],
  options: { timeoutMs?: number; totalBudgetMs?: number } = {},
): Promise<EventFilterDryRunSummary> {
  const counts: Record<'ignore' | 'match' | 'unknown' | 'error', number> = {
    ignore: 0,
    match: 0,
    unknown: 0,
    error: 0,
  };
  const dependencies = detectScriptDataDependencies(script);
  const capped = envelopes.slice(0, EVENT_FILTER_LIMITS.max_dry_run_events);
  if (!capped.length) {
    return {
      total: 0,
      evaluated: 0,
      truncated_by_budget: false,
      counts,
      dependencies,
      results: [],
    };
  }

  const scriptDigest = computeScriptDigest(script || '');
  const scriptBytes = Buffer.byteLength(script || '', 'utf8');
  if (scriptBytes === 0 || scriptBytes > EVENT_FILTER_LIMITS.max_script_bytes) {
    const errRes = decorateResult(scriptDigest, {
      decision: 'error',
      reason: scriptBytes === 0
        ? 'Filter script is empty.'
        : `Filter script exceeds ${EVENT_FILTER_LIMITS.max_script_bytes}-byte (16 KiB) limit.`,
      tags: [],
      duration_ms: 0,
      error_code: scriptBytes === 0 ? 'syntax_error' : 'script_too_large',
      line: null,
      column: null,
    });
    const results: EventFilterDryRunItem[] = capped.map(env => ({
      event_type: env.event_type,
      project_id: env.project.id,
      repository: env.project.repository,
      dedup_key: env.dedup_key,
      occurred_at: env.occurred_at,
      decision: 'error',
      reason: errRes.reason,
      tags: [],
      duration_ms: 0,
      error_code: errRes.error_code,
      line: null,
      fingerprint: errRes.fingerprint ?? null,
    }));
    counts.error = results.length;
    return {
      total: capped.length,
      evaluated: results.length,
      truncated_by_budget: false,
      counts,
      dependencies,
      results,
    };
  }

  const timeoutMs = clampTimeout(options.timeoutMs);
  const totalBudgetMs = Math.max(
    timeoutMs * 2,
    Math.min(EVENT_FILTER_LIMITS.dry_run_total_budget_ms, options.totalBudgetMs ?? EVENT_FILTER_LIMITS.dry_run_total_budget_ms),
  );
  const eventJsons = capped.map(env => JSON.stringify(env));

  let rawResults: EventFilterResult[] = [];
  let truncatedByBudget = false;
  try {
    const res = await getSharedPool().submit<SandboxDryRunResponse>(
      id => ({
        id,
        kind: 'dry_run',
        script,
        event_jsons: eventJsons,
        timeout_ms: timeoutMs,
        total_budget_ms: totalBudgetMs,
      } satisfies SandboxDryRunRequest),
      totalBudgetMs + WORKER_WATCHDOG_SLACK_MS,
    );
    rawResults = res.results;
    truncatedByBudget = res.truncated_by_budget;
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Sandbox dry-run failed';
    truncatedByBudget = true;
    rawResults = [
      {
        decision: 'error',
        reason: msg,
        tags: [],
        duration_ms: totalBudgetMs,
        error_code: /timeout/i.test(msg) ? 'timeout' : 'sandbox_error',
        line: null,
        column: null,
      },
    ];
  }

  const results: EventFilterDryRunItem[] = [];
  for (let i = 0; i < rawResults.length && i < capped.length; i++) {
    const env = capped[i]!;
    const decorated = decorateResult(scriptDigest, rawResults[i]!);
    counts[decorated.decision]++;
    results.push({
      event_type: env.event_type,
      project_id: env.project.id,
      repository: env.project.repository,
      dedup_key: env.dedup_key,
      occurred_at: env.occurred_at,
      decision: decorated.decision,
      reason: decorated.reason,
      tags: decorated.tags,
      duration_ms: decorated.duration_ms,
      ...(decorated.error_code ? { error_code: decorated.error_code } : {}),
      ...(decorated.line !== undefined ? { line: decorated.line } : {}),
      ...(decorated.fingerprint ? { fingerprint: decorated.fingerprint } : {}),
    });
  }

  return {
    total: capped.length,
    evaluated: results.length,
    truncated_by_budget: truncatedByBudget || results.length < capped.length,
    counts,
    dependencies,
    results,
  };
}
