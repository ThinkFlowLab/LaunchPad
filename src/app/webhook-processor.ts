import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { HttpError, randomId, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { scheduleBotPrBranchCleanup } from '../review/bot-pr-branch-cleanup.js';
import { DeliveryBodyError, transientBodyError } from '../storage/webhook-bodies.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import type { Queryable } from '../db/database.js';
import type { PublicBoards } from '../public-board/service.js';
import { processWebhookDelivery } from './webhook-delivery.js';

export { processWebhookDelivery };
export type { BranchCleanupTarget, WebhookProcessResult } from './webhook-delivery.js';

export type WebhookInboxState = 'pending' | 'processing' | 'completed' | 'failed';

export interface WebhookInboxRow {
  seq: number;
  delivery_record_id: string;
  queue_key: string;
  account_id: string;
  endpoint_id: string;
  repository_id: string | null;
  delivery_id: string;
  event: string;
  action: string;
  state: WebhookInboxState;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  /** The claim of a processing row: its token fences the outcome, lease_until (ms) lets another consumer take it over. */
  lease: string | null;
  lease_until: number;
  created_at: number;
  updated_at: number;
}

export interface WebhookProcessorOptions {
  githubUrl?: string;
  boards?: PublicBoards;
  engine?: { botPrWake?: { scheduleBranchCleanup(repositoryId: string, prNumber: number): unknown } };
  actionsScheduleGuard?: { wake(): void };
  personalDelegates?: { wake(): void; cancelRun(runId: string): void };
  concurrency?: number;
  pollIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  retryAfterMaxMs?: number;
  maxAttempts?: number;
  /** How long a claim holds a queue's head before another consumer may take it over. */
  leaseMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface WebhookWaitResult {
  state: WebhookInboxState | 'missing';
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  response: Json | null;
}

export type WebhookLane = 'interactive' | 'default' | 'ci';
export type WebhookQueueLane = WebhookLane | 'legacy';

export const DEFAULT_CI_WEBHOOK_SHARDS = 8;
export const DEFAULT_WEBHOOK_CONCURRENCY = 8;

const CI_QUEUE_KEY_SUFFIX = /:ci(?::\d+)?$/;

const INTERACTIVE_WEBHOOK_EVENTS = new Set([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
]);

const CI_WEBHOOK_EVENTS = new Set([
  'check_run',
  'workflow_job',
  'workflow_run',
  'check_suite',
]);

function positiveIntId(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizedSha(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(trimmed) || /^0+$/.test(trimmed)) return null;
  return trimmed;
}

export function webhookLane(event?: string | null): WebhookLane {
  const normalized = String(event ?? '').trim().toLowerCase();
  if (INTERACTIVE_WEBHOOK_EVENTS.has(normalized)) return 'interactive';
  if (CI_WEBHOOK_EVENTS.has(normalized)) return 'ci';
  return 'default';
}

/**
 * Extracts a stable per-commit / per-run affinity key for high-volume `:ci` webhook events so
 * related events for the same commit or run (`check_run`, `workflow_job`, `check_suite`, `workflow_run`)
 * hash onto the same FIFO shard while unrelated commits/PRs run in parallel across shards `0..N-1`.
 *
 * Priority order:
 * 1. `head_sha` (shared across all 4 CI event types for a commit/PR head)
 * 2. `workflow_run.id` / `workflow_job.run_id` (shared `run:<id>` namespace)
 * 3. `check_suite.id` / `check_run.check_suite.id` (shared `suite:<id>` namespace)
 * 4. `check_run.id` / `workflow_job.id`
 */
export function ciWebhookAffinityKey(event?: string | null, payload?: Json | null): string | null {
  if (webhookLane(event) !== 'ci' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const p = payload as Record<string, any>;
  const sha = normalizedSha(
    p.workflow_run?.head_sha
    ?? p.workflow_job?.head_sha
    ?? p.check_suite?.head_sha
    ?? p.check_run?.head_sha
    ?? p.check_run?.check_suite?.head_sha,
  );
  if (sha) return `sha:${sha}`;

  const runId = positiveIntId(p.workflow_run?.id ?? p.workflow_job?.run_id);
  if (runId !== null) return `run:${runId}`;

  const suiteId = positiveIntId(p.check_suite?.id ?? p.check_run?.check_suite?.id);
  if (suiteId !== null) return `suite:${suiteId}`;

  const checkRunId = positiveIntId(p.check_run?.id);
  if (checkRunId !== null) return `check_run:${checkRunId}`;

  const jobId = positiveIntId(p.workflow_job?.id);
  if (jobId !== null) return `job:${jobId}`;

  return null;
}

/** Deterministic uniform shard index in `[0, shardCount)` for a CI affinity key. */
export function ciWebhookShard(affinityKey: string, shardCount = DEFAULT_CI_WEBHOOK_SHARDS): number {
  const count = Math.max(1, Math.floor(shardCount));
  if (count === 1) return 0;
  return createHash('sha256').update(affinityKey).digest().readUInt32BE(0) % count;
}

export function webhookQueueKey(
  repositoryId: string | null | undefined,
  accountId: string,
  event?: string | null,
  payload?: Json | null,
  ciShardCount = DEFAULT_CI_WEBHOOK_SHARDS,
): string {
  const base = repositoryId ? `repo:${repositoryId}` : `account:${accountId}`;
  const lane = webhookLane(event);
  if (lane === 'ci' && ciShardCount > 1) {
    const affinity = ciWebhookAffinityKey(event, payload);
    if (affinity) {
      return `${base}:ci:${ciWebhookShard(affinity, ciShardCount)}`;
    }
  }
  return `${base}:${lane}`;
}

/** Classifies a persisted `webhook_inbox.queue_key` (including sharded `:ci:<shard>` and legacy un-laned keys). */
export function webhookQueueLane(queueKey: string): WebhookQueueLane {
  if (queueKey.endsWith(':interactive')) return 'interactive';
  if (queueKey.endsWith(':default')) return 'default';
  if (CI_QUEUE_KEY_SUFFIX.test(queueKey)) return 'ci';
  return 'legacy';
}

/**
 * Scheduling priority for a queue key (lower number = higher priority):
 * 0 = interactive (`*:interactive`) — human Issues, PRs, comments and reviews
 * 1 = default (`*:default`) — status (commit status gates), push, release, label, repository metadata/visibility
 * 2 = ci (`*:ci` or `*:ci:<shard>`) — high-frequency CI check_run / workflow_job / workflow_run / check_suite events
 * 3 = legacy un-laned keys (`repo:<id>`, `account:<id>`) left in webhook_inbox before upgrade
 */
export function webhookQueuePriority(queueKey: string): number {
  switch (webhookQueueLane(queueKey)) {
    case 'interactive': return 0;
    case 'default': return 1;
    case 'ci': return 2;
    case 'legacy': return 3;
  }
}

export function isLowPriorityWebhookQueue(queueKey: string): boolean {
  return webhookQueuePriority(queueKey) >= 2;
}

/**
 * Number of `WebhookProcessor` concurrency slots strictly reserved for high-priority (`:interactive` / `:default`)
 * lanes so CI bursts can never starve human interactions or commit-status gates:
 * - concurrency <= 1: 0 reserved (single slot serves all lanes in priority order)
 * - concurrency 2..3: 1 reserved
 * - concurrency >= 4 (default 8): 2 reserved (at default 8, up to 6 CI shards run in parallel while 2 slots stay reserved)
 */
export function reservedHighPriorityWebhookSlots(concurrency: number): number {
  if (concurrency <= 1) return 0;
  if (concurrency <= 3) return 1;
  return 2;
}

/**
 * Durable queue of accepted GitHub webhook deliveries awaiting asynchronous downstream processing (#1402), in
 * PostgreSQL (design/postgresql W5). Inbound HTTP acceptance commits only validation, deduplication, fail-closed
 * revocations and an inbox row here, keeping external GitHub preflight and downstream fan-out off the request path.
 *
 * Each repository (or account for an unregistered repository with public-board work) is split into independent lanes
 * (`:interactive`, `:default`, `:ci`) so high-frequency CI bursts cannot head-of-line block human interactive events.
 * Legacy un-laned keys (`repo:<id>` / `account:<id>`) remain drainable at lowest priority so new interactive traffic
 * bypasses pre-upgrade backlogs immediately. Within each queue_key, processing is strictly FIFO: only its head (the
 * lowest seq still pending or processing) is claimed, one at a time, under the queue's transaction-level advisory lock.
 * Appending takes the same lock before the row gets its seq, so seq order is commit order and a claimer never passes a
 * row still being committed. A claim is a lease: its token fences the outcome, and a head whose lease expired (its
 * consumer died or hangs) is claimed again. Other queues progress independently.
 */
const inboxColumns = `seq, delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, attempts,
  next_attempt_at, last_error, lease, lease_until, created_at, updated_at`;
const prefixedInboxColumns = `w.seq, w.delivery_record_id, w.queue_key, w.account_id, w.endpoint_id, w.repository_id, w.delivery_id, w.event, w.action, w.state, w.attempts,
  w.next_attempt_at, w.last_error, w.lease, w.lease_until, w.created_at, w.updated_at`;
const defaultLeaseMs = 15 * 60_000;

// The name of a queue's advisory lock, hashed to its key by hashtextextended(name, 0).
const queueLock = (queueKey: string) => 'webhook_inbox:' + queueKey;

function inboxRow(row: Record<string, unknown>): WebhookInboxRow {
  return {
    seq: Number(row.seq),
    delivery_record_id: String(row.delivery_record_id),
    queue_key: String(row.queue_key),
    account_id: String(row.account_id),
    endpoint_id: String(row.endpoint_id),
    repository_id: row.repository_id == null ? null : String(row.repository_id),
    delivery_id: String(row.delivery_id),
    event: String(row.event),
    action: String(row.action ?? ''),
    state: String(row.state) as WebhookInboxState,
    attempts: Number(row.attempts ?? 0),
    next_attempt_at: Number(row.next_attempt_at ?? 0),
    last_error: row.last_error == null ? null : String(row.last_error),
    lease: row.lease == null ? null : String(row.lease),
    lease_until: Number(row.lease_until ?? 0),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

/**
 * Appends an accepted delivery to its queue in a single PostgreSQL statement (no nested savepoint when called inside
 * `acceptWebhook`'s transaction, and zero extra client round-trips while holding the queue's transaction-level
 * advisory lock). Acquiring `pg_advisory_xact_lock` in a `MATERIALIZED` CTE before `INSERT` guarantees `seq` order
 * matches commit order so a claimer never overtakes an uncommitted delivery.
 */
export async function enqueueWebhookInbox(
  store: Store,
  entry: {
    deliveryRecordId: string;
    accountId: string;
    endpointId: string;
    repositoryId: string | null;
    deliveryId: string;
    event: string;
    action: string;
    payload?: Json | null;
    now?: number;
  },
  txSql?: Queryable,
): Promise<WebhookInboxRow> {
  const now = entry.now ?? Date.now();
  const queueKey = webhookQueueKey(entry.repositoryId, entry.accountId, entry.event, entry.payload);
  const sql = txSql ?? store.pg.sql;
  const [row] = await sql`
    WITH locked AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(hashtextextended(${queueLock(queueKey)}, 0))
    ),
    inserted AS (
      INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id,
          event, action, state, created_at, updated_at)
      SELECT ${entry.deliveryRecordId}, ${queueKey}, ${entry.accountId}, ${entry.endpointId}, ${entry.repositoryId}, ${entry.deliveryId},
             ${entry.event}, ${entry.action}, 'pending', ${now}, ${now}
      FROM locked
      RETURNING ${sql.unsafe(inboxColumns)}
    ),
    notified AS (
      SELECT pg_notify('webhook_inbox', ${queueKey})
      FROM inserted
    )
    SELECT inserted.*
    FROM inserted
    CROSS JOIN notified`;
  return inboxRow(row!);
}

/**
 * Claims the head of one queue when it is due: a pending head whose retry time came, or a processing head whose lease
 * expired. Runs as a single PostgreSQL statement so `pg_try_advisory_xact_lock` is acquired, checked, updated and
 * released inside the server with zero client round-trips while locked. Returns null when the head is not due or
 * another claimer/acceptance holds the queue right now (looked at again on the next pump).
 */
export async function claimWebhookHead(store: Store, queueKey: string, now: number, leaseMs = defaultLeaseMs): Promise<WebhookInboxRow | null> {
  const sql = store.pg.sql;
  const lease = randomId();
  const [claimed] = await sql`
    WITH lock AS MATERIALIZED (
      SELECT pg_try_advisory_xact_lock(hashtextextended(${queueLock(queueKey)}, 0)) AS locked
    ),
    head AS MATERIALIZED (
      SELECT seq
      FROM webhook_inbox
      WHERE (SELECT locked FROM lock)
        AND queue_key = ${queueKey}
        AND state IN ('pending', 'processing')
      ORDER BY seq
      LIMIT 1
    )
    UPDATE webhook_inbox AS w
       SET state = 'processing',
           lease = ${lease},
           lease_until = ${now + leaseMs},
           updated_at = ${now}
      FROM head
     WHERE w.seq = head.seq
       -- The statement snapshot can predate the advisory lock. PostgreSQL rechecks
       -- predicates on the UPDATE target after a concurrent write, not the materialized head.
       AND ((w.state = 'pending' AND w.next_attempt_at <= ${now})
         OR (w.state = 'processing' AND w.lease_until <= ${now}))
    RETURNING ${sql.unsafe(prefixedInboxColumns)}`;
  return claimed ? inboxRow(claimed) : null;
}

/** The inbox row of a delivery, or undefined. */
export async function readWebhookInbox(sql: Queryable, recordId: string): Promise<WebhookInboxRow | undefined> {
  const [row] = await sql`SELECT ${sql.unsafe(inboxColumns)} FROM webhook_inbox WHERE delivery_record_id = ${recordId}`;
  return row ? inboxRow(row) : undefined;
}

export const WEBHOOK_INBOX_RETENTION_DAYS = 3;
export const PROCESSED_DELIVERIES_RETENTION_DAYS = 7;
export const WEBHOOK_PRUNE_BATCH_SIZE = 2000;

/** Removes terminal webhook_inbox rows older than beforeMs in bounded batches using webhook_inbox_terminal. */
export async function pruneWebhookInbox(store: Store, beforeMs: number, limit = WEBHOOK_PRUNE_BATCH_SIZE): Promise<number> {
  const removed = await store.pg.sql`DELETE FROM webhook_inbox WHERE seq IN (
      SELECT seq FROM webhook_inbox WHERE state IN ('completed', 'failed') AND updated_at < ${beforeMs}
      ORDER BY updated_at, seq LIMIT ${limit})`;
  return removed.count;
}

/** Removes webhook idempotency receipts older than `before` in bounded batches using processed_deliveries_created. */
export async function pruneProcessedDeliveries(store: Store, before: Date | number, limit = WEBHOOK_PRUNE_BATCH_SIZE): Promise<number> {
  const cutoff = before instanceof Date ? before : new Date(before);
  const removed = await store.pg.sql`DELETE FROM processed_deliveries p USING (
      SELECT d.account_id, d.endpoint_id, d.delivery_id FROM processed_deliveries d
      WHERE d.created_at < ${cutoff}
        AND NOT EXISTS (
          SELECT 1 FROM webhook_inbox w
          WHERE w.account_id = d.account_id AND w.endpoint_id = d.endpoint_id AND w.delivery_id = d.delivery_id
            AND w.state IN ('pending', 'processing')
        )
      ORDER BY d.created_at, d.account_id, d.endpoint_id, d.delivery_id
      LIMIT ${limit}
    ) old
    WHERE p.account_id = old.account_id
      AND p.endpoint_id = old.endpoint_id
      AND p.delivery_id = old.delivery_id`;
  return removed.count;
}

type FailureKind = 'transient' | 'bounded_retry' | 'permanent';

const TRANSIENT_SYSTEM_CODES = new Set([
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EAGAIN',
  'EBUSY',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_DESTROYED',
  // PostgreSQL may still refuse a statement after the local transaction retries are exhausted.
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
]);

const TRANSIENT_TASK_ERROR_CODES = new Set([
  'github_rate_limited',
  'github_http_408',
  'github_http_429',
  'github_unavailable',
  'github_response_unknown',
]);

function transientSystemErrorCode(error: unknown): string | null {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth++) {
    const record = cursor as { name?: unknown; code?: unknown; cause?: unknown };
    if (record.name === 'AbortError' || record.name === 'TimeoutError') {
      return String(record.name).toLowerCase();
    }
    const code = typeof record.code === 'string' ? record.code : '';
    if (code && TRANSIENT_SYSTEM_CODES.has(code)) {
      return code.toLowerCase();
    }
    cursor = record.cause;
  }
  return null;
}

export function classifyProcessingError(error: unknown): { kind: FailureKind; code: string; retryAfterMs?: number } {
  if (transientBodyError(error)) {
    return { kind: 'transient', code: (error as DeliveryBodyError).code };
  }
  if (error instanceof DeliveryBodyError) {
    return { kind: 'permanent', code: error.code };
  }
  if (error instanceof TaskError) {
    const code = error.code || 'task_error';
    const isTransient = error.state === 'retry_wait' || TRANSIENT_TASK_ERROR_CODES.has(code);
    return {
      kind: isTransient ? 'transient' : 'permanent',
      code,
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error instanceof HttpError) {
    const isTransient = error.status >= 500 || error.status === 429 || error.status === 408;
    return {
      kind: isTransient ? 'transient' : 'permanent',
      code: error.code || `http_${error.status}`,
    };
  }
  if (error instanceof SyntaxError) {
    return { kind: 'permanent', code: 'invalid_payload' };
  }
  const sysCode = transientSystemErrorCode(error);
  if (sysCode) {
    return { kind: 'transient', code: sysCode };
  }
  return { kind: 'bounded_retry', code: 'webhook_processing_error' };
}

function parseDeliveryResponse(raw: unknown): Json | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : null;
  } catch {
    return null;
  }
}

export class WebhookProcessor {
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly retryAfterMaxMs: number;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly activeItems = new Map<string, { item: WebhookInboxRow; promise: Promise<void> }>();
  private readonly activeRepos = new Set<string>();
  private readonly itemWaiters = new Map<string, Set<() => void>>();
  private readonly idleWaiters = new Set<() => void>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private wakeScheduled = false;
  private pumping: Promise<number> | null = null;
  private repump = false;
  private recovery: Promise<unknown> | null = null;
  private unprovide: (() => void) | undefined;
  private unresume: (() => void) | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly store: Store, private readonly options: WebhookProcessorOptions = {}) {
    this.concurrency = Math.max(1, Math.min(32, Math.floor(options.concurrency ?? DEFAULT_WEBHOOK_CONCURRENCY)));
    this.pollIntervalMs = Math.max(50, Math.floor(options.pollIntervalMs ?? 5000));
    this.retryBaseMs = Math.max(1, Math.floor(options.retryBaseMs ?? 2000));
    this.retryMaxMs = Math.max(this.retryBaseMs, Math.floor(options.retryMaxMs ?? 15 * 60_000));
    this.retryAfterMaxMs = Math.max(this.retryMaxMs, Math.floor(options.retryAfterMaxMs ?? 24 * 60 * 60_000));
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6));
    this.leaseMs = Math.max(1000, Math.floor(options.leaseMs ?? defaultLeaseMs));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (line => console.warn('[webhook-inbox] ' + line));
  }

  /** O(1) runtime count of currently processing webhook deliveries and active queue lanes. */
  stats(): { activeItems: number; activeQueues: number; concurrency: number } {
    return {
      activeItems: this.activeItems.size,
      activeQueues: this.activeRepos.size,
      concurrency: this.concurrency,
    };
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    // A pump asked for meanwhile (a delivery accepted right away) waits for the recovery, so it claims nothing the
    // recovery would put back.
    this.recovery = this.recoverInterrupted().catch(error => this.log(`recovery failed: ${(error as Error)?.message ?? error}`));
    await this.recovery;
    this.unprovide = safeShutdown.provide('webhook_inbox', () =>
      [...this.activeItems.values()].map(({ item }) => ({
        kind: 'webhook_inbox',
        id: item.delivery_record_id,
        label: item.event + (item.action ? '.' + item.action : ''),
        ...(item.repository_id ? { detail: `repo ${item.repository_id}` } : {}),
      })),
    );
    this.unresume = safeShutdown.onResume(() => this.wake());
    void this.store.notifications.listen('webhook_inbox', () => this.wake(), () => this.wake())
      .then(unlisten => {
        if (this.stopped) void unlisten().catch(() => {});
        else this.unlisten = unlisten;
      })
      .catch(() => {});
    this.pollTimer = setInterval(() => this.wake(), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.wake();
  }

  /** Only abandoned or expired leases are recoverable. Another process may still be processing the head. */
  async recoverInterrupted(): Promise<number> {
    if (this.stopped) return 0;
    const own = [...this.activeItems.values()].map(({ item }) => String(item.lease));
    const recovered = (await this.store.pg.sql`UPDATE webhook_inbox SET state='pending', next_attempt_at=0, lease=NULL, lease_until=0, updated_at=${this.now()}
      WHERE state='processing' AND (lease IS NULL OR (lease_until <= ${this.now()} AND lease <> ALL(${own}::text[])))`).count;
    if (recovered > 0) this.log(`recovered ${recovered} interrupted webhook delivery(s) to pending`);
    return recovered;
  }

  /** Schedules an asynchronous pump without blocking the caller (e.g. right after HTTP 200 acknowledgement). */
  wake(): void {
    if (this.stopped || this.wakeScheduled) return;
    this.wakeScheduled = true;
    this.store.pg.outside(() => {
      setImmediate(() => {
        this.wakeScheduled = false;
        void this.pump();
      });
    });
  }

  /** Claims and starts due queue heads up to the concurrency limit, one item per queue at a time. */
  tick(nowOverride?: number): Promise<number> {
    return this.pump(nowOverride);
  }

  /** Returns active promises belonging to a specific repository so ProjectRemoval can wait for them cleanly. */
  workingForProject(repositoryId: string): Promise<unknown>[] {
    const list: Promise<unknown>[] = [];
    for (const { item, promise } of this.activeItems.values()) {
      if (item.repository_id === repositoryId) list.push(promise);
    }
    return list;
  }

  /** Waits until a specific delivery completes, fails, or finishes its first retryable attempt. */
  async waitFor(recordId: string, timeoutMs = 15_000): Promise<WebhookWaitResult> {
    const read = async (): Promise<WebhookWaitResult> => {
      const row = await readWebhookInbox(this.store.pg.sql, recordId);
      const [delivery] = await this.store.pg.sql`SELECT response FROM deliveries WHERE id=${recordId}`;
      const response = parseDeliveryResponse(delivery?.response);
      if (!row) return { state: 'missing', attempts: 0, next_attempt_at: 0, last_error: null, response };
      return { state: row.state, attempts: row.attempts, next_attempt_at: row.next_attempt_at, last_error: row.last_error, response };
    };
    const settled = (result: WebhookWaitResult) =>
      result.state === 'missing'
      || result.state === 'completed'
      || result.state === 'failed'
      || (result.state === 'pending' && result.attempts > 0 && !this.activeItems.has(recordId));

    const initial = await read();
    if (settled(initial)) return initial;
    if (!this.stopped && !safeShutdown.pausing) await this.pump();
    const afterPump = await read();
    if (settled(afterPump)) return afterPump;

    return await new Promise<WebhookWaitResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const cleanup = () => {
        done = true;
        if (timer) clearTimeout(timer);
        const set = this.itemWaiters.get(recordId);
        if (set) {
          set.delete(check);
          if (!set.size) this.itemWaiters.delete(recordId);
        }
      };
      const check = () => {
        read().then(current => {
          if (done || !settled(current)) return;
          cleanup();
          resolve(current);
        }, error => {
          if (done) return;
          cleanup();
          reject(error);
        });
      };
      let set = this.itemWaiters.get(recordId);
      if (!set) { set = new Set(); this.itemWaiters.set(recordId, set); }
      set.add(check);
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`webhook_wait_timeout: ${recordId}`));
      }, timeoutMs);
      timer.unref?.();
      check();
    });
  }

  /** Waits until all currently due FIFO head items and in-flight workers have finished. */
  async drain(timeoutMs = 15_000, nowOverride?: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (!this.stopped && !safeShutdown.pausing) await this.pump(nowOverride);
      if (!this.activeItems.size) {
        const now = nowOverride ?? this.now();
        const due = !this.stopped && !safeShutdown.pausing && (await this.findReadyHeads(now)).length > 0;
        if (!due) return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('webhook_drain_timeout');
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          this.idleWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(remaining, 250));
        this.idleWaiters.add(done);
        timer.unref?.();
      });
    }
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const unlisten = this.unlisten;
    this.unlisten = undefined;
    if (unlisten) void unlisten().catch(() => {});
    this.unprovide?.();
    this.unprovide = undefined;
    this.unresume?.();
    this.unresume = undefined;
    await this.pumping?.catch(() => 0);
    await Promise.allSettled([...this.activeItems.values()].map(entry => entry.promise));
    this.notifyAllWaiters();
  }

  /**
   * The head (lowest seq still pending or processing) of each queue that is due: pending with its retry time come, or
   * processing under an expired lease. Queues this process works on are left out.
   *
   * Uses a recursive loose index scan over `webhook_inbox_queue_open (queue_key, seq) WHERE state IN ('pending', 'processing')`
   * so finding the head of each distinct active queue takes O(K log N) instead of scanning all N queued rows when a CI
   * lane builds up a large backlog.
   *
   * Strict per-queue FIFO head-of-line wait: when an earlier delivery in queue Q is waiting in retry backoff
   * (next_attempt_at > now), later deliveries in Q are never claimed ahead of it, while other lanes and repositories
   * continue making progress without starvation. Ready heads are prioritized interactive -> default -> ci -> legacy.
   */
  private async findReadyHeads(now: number): Promise<WebhookInboxRow[]> {
    const heads = (await this.store.pg.sql`WITH RECURSIVE heads AS (
        (SELECT ${this.store.pg.sql.unsafe(inboxColumns)} FROM webhook_inbox
         WHERE state IN ('pending', 'processing')
         ORDER BY queue_key, seq LIMIT 1)
        UNION ALL
        SELECT next_head.*
        FROM heads h
        CROSS JOIN LATERAL (
          SELECT ${this.store.pg.sql.unsafe(prefixedInboxColumns)} FROM webhook_inbox w
          WHERE w.state IN ('pending', 'processing') AND w.queue_key > h.queue_key
          ORDER BY w.queue_key, w.seq LIMIT 1
        ) next_head
      )
      SELECT * FROM heads`).map(inboxRow);
    const ready: WebhookInboxRow[] = [];
    let soonestDeferred = Infinity;
    for (const head of heads) {
      if (this.activeRepos.has(head.queue_key) || this.activeItems.has(head.delivery_record_id)) continue;
      const dueAt = head.state === 'pending' ? head.next_attempt_at : head.lease_until;
      if (dueAt <= now) ready.push(head);
      else if (dueAt < soonestDeferred) soonestDeferred = dueAt;
    }
    if (Number.isFinite(soonestDeferred) && !this.stopped && this.started) {
      const delay = Math.max(10, soonestDeferred - now);
      if (delay < this.pollIntervalMs) {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.wake(); }, delay);
        this.retryTimer.unref?.();
      }
    }
    ready.sort(
      (a, b) =>
        (webhookQueuePriority(a.queue_key) - webhookQueuePriority(b.queue_key))
        || (a.next_attempt_at - b.next_attempt_at)
        || (a.seq - b.seq),
    );
    return ready;
  }

  /** One pump at a time; a pump asked for while one runs runs again right after it. */
  private pump(nowOverride?: number): Promise<number> {
    if (this.stopped || safeShutdown.pausing) return Promise.resolve(0);
    if (this.pumping) { this.repump = true; return this.pumping; }
    return this.store.pg.outside(() => {
      const run = async () => {
        await this.recovery;
        let started = 0;
        do {
          this.repump = false;
          started += await this.claimReadyHeads(nowOverride);
        } while (this.repump && !this.stopped && !safeShutdown.pausing);
        return started;
      };
      this.pumping = run().catch(error => {
        this.log(`pump failed: ${(error as Error)?.message ?? error}`);
        return 0;
      }).finally(() => { this.pumping = null; });
      return this.pumping;
    });
  }

  private async claimReadyHeads(nowOverride?: number): Promise<number> {
    const freeSlots = this.concurrency - this.activeItems.size;
    if (freeSlots <= 0) return 0;
    // Reserve dedicated slots for high-priority (`:interactive` / `:default`) lanes (1 slot at concurrency 2..3,
    // 2 slots at concurrency >= 4) so CI shard bursts or legacy backlogs can never starve human interactions.
    const maxLowPrioritySlots = Math.max(1, this.concurrency - reservedHighPriorityWebhookSlots(this.concurrency));
    let activeLowPriority = 0;
    for (const { item } of this.activeItems.values()) {
      if (isLowPriorityWebhookQueue(item.queue_key)) activeLowPriority++;
    }
    const now = nowOverride ?? this.now();
    let started = 0;
    for (const candidate of await this.findReadyHeads(now)) {
      if (started >= freeSlots || this.stopped || safeShutdown.pausing) break;
      const lock = candidate.queue_key;
      if (this.activeRepos.has(lock)) continue;
      const lowPriority = isLowPriorityWebhookQueue(lock);
      if (lowPriority && activeLowPriority >= maxLowPrioritySlots) continue;
      const claimed = await claimWebhookHead(this.store, lock, now, this.leaseMs);
      if (!claimed) continue;
      this.activeRepos.add(lock);
      const promise = this.runItem(claimed, lock);
      this.activeItems.set(claimed.delivery_record_id, { item: claimed, promise });
      if (lowPriority) activeLowPriority++;
      started++;
    }
    return started;
  }

  private async runItem(item: WebhookInboxRow, lock: string): Promise<void> {
    try {
      const outcome = await processWebhookDelivery(this.store, item, {
        githubUrl: this.options.githubUrl,
        boards: this.options.boards,
        now: this.now,
        lease: item.lease,
        personalDelegates: this.options.personalDelegates,
      });
      if (outcome.scheduleGuardWake && !this.stopped) {
        this.options.actionsScheduleGuard?.wake();
      }
      if (outcome.branchCleanup && !this.stopped) {
        const { repositoryId, prNumber } = outcome.branchCleanup;
        if (this.options.engine?.botPrWake) {
          void Promise.resolve(this.options.engine.botPrWake.scheduleBranchCleanup(repositoryId, prNumber))
            .catch(error => this.log(`branch cleanup scheduling failed for ${repositoryId}#${prNumber}: ${(error as Error)?.message ?? error}`));
        } else {
          void scheduleBotPrBranchCleanup(this.store, repositoryId, prNumber, this.options.githubUrl)
            .catch(error => this.log(`branch cleanup failed for ${repositoryId}#${prNumber}: ${(error as Error)?.message ?? error}`));
        }
      }
    } catch (error) {
      await this.handleFailure(item, error);
    } finally {
      this.activeItems.delete(item.delivery_record_id);
      this.activeRepos.delete(lock);
      this.notifyItem(item.delivery_record_id);
      if (!this.activeItems.size) this.notifyIdle();
      if (!this.stopped && !safeShutdown.pausing) this.wake();
    }
  }

  private async handleFailure(item: WebhookInboxRow, error: unknown): Promise<void> {
    const info = classifyProcessingError(error);
    const nextAttemptCount = Number(item.attempts ?? 0) + 1;
    const now = Math.max(this.now(), Number(item.updated_at || 0));
    // Transient upstream/OS failures (rate limits, 5xx/429/408, network errors, fd/memory pressure, PostgreSQL transaction contention)
    // never become terminal 'failed' because accepted deliveries are already deduplicated in processed_deliveries.
    // Unexpected non-transient errors retry up to maxAttempts; permanent errors fail immediately.
    const shouldRetry = info.kind === 'transient'
      || (info.kind === 'bounded_retry' && nextAttemptCount < this.maxAttempts);
    const expShift = Math.min(30, Math.max(0, nextAttemptCount - 1));
    const expDelay = Math.min(this.retryMaxMs, this.retryBaseMs * Math.pow(2, expShift));
    const retryAfterDelay = info.retryAfterMs && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0
      ? Math.min(this.retryAfterMaxMs, Math.ceil(info.retryAfterMs))
      : 0;
    const delay = Math.max(expDelay, retryAfterDelay);
    try {
      await this.store.pg.transaction(async sql => {
        // Only the claim that failed records its failure: a claim taken over after its lease expired is someone else's.
        const [current] = await sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id} FOR UPDATE`;
        if (!current || current.state !== 'processing' || current.lease !== item.lease) return;
        if (shouldRetry) {
          await sql`UPDATE webhook_inbox SET state='pending', attempts=${nextAttemptCount}, next_attempt_at=${now + delay}, last_error=${info.code},
            lease=NULL, lease_until=0, updated_at=${now} WHERE delivery_record_id=${item.delivery_record_id}`;
          return;
        }
        await sql`UPDATE webhook_inbox SET state='failed', attempts=${nextAttemptCount}, next_attempt_at=0, last_error=${info.code},
          lease=NULL, lease_until=0, updated_at=${now} WHERE delivery_record_id=${item.delivery_record_id}`;
        const [delivery] = await sql`SELECT response FROM deliveries WHERE id=${item.delivery_record_id}`;
        const existing = parseDeliveryResponse(delivery?.response) ?? {
          ok: true,
          record_id: item.delivery_record_id,
          duplicate: false,
          tasks_created: 0,
        };
        const failedResponse: Json = {
          ...existing,
          accepted: true,
          queued: false,
          review_outcome: 'processing_failed',
          processing_error: info.code,
        };
        await sql`UPDATE deliveries SET response=${JSON.stringify(failedResponse)} WHERE id=${item.delivery_record_id}`;
      });
    } catch (recordError) {
      this.log(`failed recording error for delivery ${item.delivery_record_id}: ${(recordError as Error)?.message ?? recordError}`);
    }
    const action = info.kind === 'transient'
      ? `scheduled transient retry #${nextAttemptCount} in ${delay}ms`
      : shouldRetry
        ? `scheduled retry ${nextAttemptCount}/${this.maxAttempts} in ${delay}ms`
        : 'marked failed';
    this.log(`delivery ${item.delivery_record_id} (${item.event}${item.action ? '.' + item.action : ''}) ${action}: ${info.code}`);
  }

  private notifyItem(recordId: string): void {
    const waiters = this.itemWaiters.get(recordId);
    if (!waiters) return;
    for (const cb of [...waiters]) try { cb(); } catch {}
  }

  private notifyIdle(): void {
    for (const cb of [...this.idleWaiters]) try { cb(); } catch {}
  }

  private notifyAllWaiters(): void {
    for (const recordId of [...this.itemWaiters.keys()]) this.notifyItem(recordId);
    this.notifyIdle();
  }
}
