import { TaskError } from './common.js';

export interface ManagerRetryPolicy {
  readonly windowMs: number;
  readonly delaysMs: readonly number[];
}

/**
 * How control-plane mailbox loops ride out a call the manager did not answer (#1460, #505): ManagerClient gives up
 * on a call after 90 s; a control-plane main thread blocked longer than that by synchronous work (or a brief connection
 * drop) fails a call whose answer was already on its way all the same (production, 2026-12-01: one 95 s stall, and
 * 134 s of stalls within 140 s, each time with the session still running). Read-only polls/runtime queries and
 * idempotent mailbox replies (`workspace_agent_tool`, `workspace_agent_token`) retry after each delay in turn, the last
 * repeating: soon at first, since a stall is usually over by the time its call fails, then less often, so a manager
 * that is really down is not flooded. No retry starts once windowMs has passed since the first unanswered call: 3
 * minutes is twice the client timeout and outlasts the stalls seen, while a manager or computer that is really gone
 * still ends the session within minutes, as before.
 */
export const managerReadRetry: ManagerRetryPolicy = {
  windowMs: 180_000,
  delaysMs: [1_000, 2_000, 5_000, 10_000, 15_000],
} as const;

export interface ManagerRetryOptions {
  policy?: ManagerRetryPolicy;
  log?: (entry: { type: string; [key: string]: unknown }) => void;
  guard?: () => Promise<void>;
  signal?: AbortSignal;
  wait?: (ms: number) => Promise<void>;
}

/** True when a Workspace/transport answer represents an unanswered manager call (`manager_unavailable`). */
export const isManagerUnavailable = (answer: unknown): boolean =>
  Boolean(answer && typeof answer === 'object' && (answer as { error?: unknown }).error === 'manager_unavailable');

const cancelledError = (signal?: AbortSignal) => signal?.reason ?? new TaskError('harness_cancelled', 'cancelled');

/** Races `work` against `signal` so a cancelled session ends waiting immediately without leaking listeners. */
export function abortablePromise<V>(work: Promise<V>, signal?: AbortSignal): Promise<V> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(cancelledError(signal));
  return new Promise<V>((resolve, reject) => {
    const onAbort = () => reject(cancelledError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Abortable backoff timer that clears its timeout handle immediately when `signal` aborts. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(cancelledError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(cancelledError(signal)); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Tracks consecutive unanswered manager calls (`manager_unavailable`) for one operation within `policy.windowMs`.
 * `next()` logs a `manager_retry` event and returns the backoff delay, or `null` once the window is over;
 * `answered()` resets the count.
 */
export function createManagerRetry(
  operation: string,
  options?: Pick<ManagerRetryOptions, 'policy' | 'log'>,
) {
  const policy = options?.policy ?? managerReadRetry;
  const log = options?.log;
  let since: number | null = null;
  let failures = 0;
  const seconds = () => Math.round((Date.now() - (since ?? Date.now())) / 1000);
  return {
    get failures() { return failures; },
    seconds,
    answered() { since = null; failures = 0; },
    next(extra: Record<string, unknown> = {}): number | null {
      since ??= Date.now();
      failures++;
      if (Date.now() - since >= policy.windowMs) return null;
      const delay = policy.delaysMs[Math.min(failures, policy.delaysMs.length) - 1] ?? 0;
      log?.({
        type: 'manager_retry',
        operation,
        error: 'manager_unavailable',
        attempt: failures,
        delay_ms: delay,
        ...extra,
        detail: `manager 没有回答 ${operation}（超时、连接中断或回答无法解析），${delay / 1000} 秒后第 ${failures} 次重试。`,
      });
      return delay;
    },
  };
}

/**
 * Repeats a single idempotent manager call while it returns `manager_unavailable` within `managerReadRetry`.
 * Checks `signal` and `guard()` before sleeping and before each attempt so cancelled or revoked runs stop at once.
 */
export async function retryManagerUnavailable<T>(
  operation: string,
  attempt: (retryCount: number) => Promise<T>,
  options: ManagerRetryOptions & { extra?: Record<string, unknown> } = {},
): Promise<{ result: T; retries: ReturnType<typeof createManagerRetry> }> {
  const retries = createManagerRetry(operation, options);
  const wait = options.wait ?? ((ms: number) => abortableDelay(ms, options.signal));
  const checkLive = async () => {
    if (options.signal?.aborted) throw cancelledError(options.signal);
    await options.guard?.();
    if (options.signal?.aborted) throw cancelledError(options.signal);
  };
  let retryCount = 0;
  for (;;) {
    await checkLive();
    const result = await abortablePromise(attempt(retryCount), options.signal);
    if (!isManagerUnavailable(result)) return { result, retries };
    await checkLive();
    const delay = retries.next(options.extra);
    if (delay === null) return { result, retries };
    await wait(delay);
    retryCount++;
  }
}
