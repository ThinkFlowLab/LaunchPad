import { boardVisibility, boardWebhook } from '../public-board/state.js';
import { boardExtensionWebhook } from '../public-board/extension-triggers.js';
import { evaluateWebhookEventTriggers } from '../triggers/engine.js';
import { recordWorkflowRunMetadata } from '../triggers/storage.js';
import type { Row, Store } from '../storage/database.js';
import { HttpError, randomId, type Json } from '../core/security.js';
import { Redactor, TaskError } from '../agent/common.js';
import { pullRequestNeeded, queueWebhook } from '../review/queue.js';
import { botWakePreflightPlan, collectBotWakePreflight, type BotWakePreflight } from '../review/bot-pr-wake.js';
import { scheduleBotPrBranchCleanup } from '../review/bot-pr-branch-cleanup.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { enqueueForwards } from '../external/forward.js';
import { actionsWebhook } from '../actions/storage.js';
import { scheduleGuardWebhook } from '../actions/schedule-guard-storage.js';
import { recordCheckWebhook } from '../tasks/external-links.js';
import { collectPrMetricsWebhook } from '../pr-metrics/collector.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { matchWebhookSubscriptions, shouldFallbackWebhookToManager } from '../tasks/event-subscriptions.js';
import { queueSubscriptionFallbackEvent } from '../dispatch/store.js';
import { DeliveryBodyError, readDeliveryBody, transientBodyError } from '../storage/webhook-bodies.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { readDelivery } from '../storage/repo/event-intake.js';
import type { Queryable } from '../db/database.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { readPolicy } from '../projects/repo/configuration.js';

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

export interface BranchCleanupTarget {
  repositoryId: string;
  prNumber: number;
}

export interface WebhookProcessResult {
  processed: boolean;
  response: Json | null;
  branchCleanup: BranchCleanupTarget | null;
  scheduleGuardWake?: boolean;
}

export interface WebhookProcessorOptions {
  githubUrl?: string;
  engine?: { botPrWake?: { scheduleBranchCleanup(repositoryId: string, prNumber: number): unknown } };
  actionsScheduleGuard?: { wake(): void };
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

export function webhookQueueKey(repositoryId: string | null | undefined, accountId: string): string {
  return repositoryId ? `repo:${repositoryId}` : `account:${accountId}`;
}

/**
 * Durable queue of accepted GitHub webhook deliveries awaiting asynchronous downstream processing (#1402), in
 * PostgreSQL (design/postgresql W5). Inbound HTTP acceptance commits only validation, deduplication, fail-closed
 * revocations and an inbox row here, keeping external GitHub preflight and downstream fan-out off the request path.
 *
 * Each queue (a repository, or an account for a delivery of no known repository) is strictly FIFO: only its head (the
 * lowest seq still pending or processing) is claimed, one at a time, under the queue's transaction-level advisory lock.
 * Appending takes the same lock before the row gets its seq, so seq order is commit order and a claimer never passes a
 * row still being committed. A claim is a lease: its token fences the outcome, and a head whose lease expired (its
 * consumer died or hangs) is claimed again. Other queues progress independently.
 */
const inboxColumns = `seq, delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, attempts,
  next_attempt_at, last_error, lease, lease_until, created_at, updated_at`;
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

/** Appends an accepted delivery to its queue, in the caller's transaction (acceptWebhook's), which holds the queue's lock until it commits. */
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
    now?: number;
  },
): Promise<WebhookInboxRow> {
  const now = entry.now ?? Date.now();
  const queueKey = webhookQueueKey(entry.repositoryId, entry.accountId);
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLock(queueKey)}, 0))`;
    const [row] = await sql`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id,
        event, action, state, created_at, updated_at)
      VALUES (${entry.deliveryRecordId}, ${queueKey}, ${entry.accountId}, ${entry.endpointId}, ${entry.repositoryId}, ${entry.deliveryId},
        ${entry.event}, ${entry.action}, 'pending', ${now}, ${now})
      RETURNING ${sql.unsafe(inboxColumns)}`;
    await sql`SELECT pg_notify('webhook_inbox', ${queueKey})`;
    return inboxRow(row!);
  });
}

/**
 * Claims the head of one queue when it is due: a pending head whose retry time came, or a processing head whose lease
 * expired. null when the head is not due, or another claimer or acceptance holds the queue right now (it is looked at
 * again on the next pump).
 */
export async function claimWebhookHead(store: Store, queueKey: string, now: number, leaseMs = defaultLeaseMs): Promise<WebhookInboxRow | null> {
  return store.pg.transaction(async sql => {
    const [lock] = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${queueLock(queueKey)}, 0)) AS locked`;
    if (!lock?.locked) return null;
    const [head] = await sql`SELECT seq, state, next_attempt_at, lease_until FROM webhook_inbox
      WHERE queue_key = ${queueKey} AND state IN ('pending', 'processing') ORDER BY seq LIMIT 1`;
    if (!head || (head.state === 'pending' ? Number(head.next_attempt_at) : Number(head.lease_until)) > now) return null;
    const [claimed] = await sql`UPDATE webhook_inbox SET state = 'processing', lease = ${randomId()}, lease_until = ${now + leaseMs}, updated_at = ${now}
      WHERE seq = ${head.seq} RETURNING ${sql.unsafe(inboxColumns)}`;
    return inboxRow(claimed!);
  });
}

/** The inbox row of a delivery, or undefined. */
export async function readWebhookInbox(sql: Queryable, recordId: string): Promise<WebhookInboxRow | undefined> {
  const [row] = await sql`SELECT ${sql.unsafe(inboxColumns)} FROM webhook_inbox WHERE delivery_record_id = ${recordId}`;
  return row ? inboxRow(row) : undefined;
}

/** Removes terminal webhook_inbox rows older than beforeMs in bounded batches using webhook_inbox_terminal. */
export async function pruneWebhookInbox(store: Store, beforeMs: number, limit = 500): Promise<number> {
  const removed = await store.pg.sql`DELETE FROM webhook_inbox WHERE seq IN (
      SELECT seq FROM webhook_inbox WHERE state IN ('completed', 'failed') AND updated_at < ${beforeMs}
      ORDER BY updated_at, seq LIMIT ${limit})`;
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

/**
 * Executes Phase B downstream processing for one accepted delivery:
 * 1. Reads the persisted delivery payload off the event loop (with SHA-256 verification for externalized bodies).
 * 2. Performs any needed read-only GitHub API preflight outside database transactions.
 * 3. Writes what the board and check tables still keep in SQLite (upserts a repeated attempt writes again harmlessly),
 *    then commits the PostgreSQL rest (event feed, forwards, deliveries.response) with the inbox row's completion in
 *    one transaction. Given `lease`, nothing is written unless the row is still processing under that claim.
 */
export async function processWebhookDelivery(
  store: Store,
  item: WebhookInboxRow,
  options: { githubUrl?: string; now?: () => number; lease?: string | null } = {},
): Promise<WebhookProcessResult> {
  const notProcessed = { processed: false, response: null, branchCleanup: null };
  const delivery = await readDelivery(store.pg.sql, item.delivery_record_id);
  if (!delivery) {
    await store.pg.sql`DELETE FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id}`;
    return notProcessed;
  }
  const bytes = await readDeliveryBody(store, delivery);
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('delivery payload must be a JSON object');
  }
  const payload = parsed as Json;
  const repoId = item.repository_id || '';
  // The project, while the delivery's account still owns it; read again before each later step, which may follow a move.
  const project = async () => {
    const row = repoId ? await readRepository(store, repoId) : undefined;
    return row?.account_id === item.account_id ? row : undefined;
  };
  const owner = await project();

  let currentPullRequest: Json | undefined;
  let botWakePreflight: BotWakePreflight | undefined;
  if (owner) {
    // A PR conversation comment (a mention or an update, created or edited) is reviewed at the PR's current head, which the comment does not carry.
    if (await pullRequestNeeded(store, repoId, item.event, payload)) {
      const github = new GitHub(store, owner, new Redactor(), async () => {}, options.githubUrl);
      await github.connect(false, { pull_requests: 'read' }, undefined, false);
      try {
        currentPullRequest = await github.object('review.pr', Number((payload.issue as Json).number));
      } finally {
        if (github.token && (await readAccount(store, String(owner.account_id)))?.type === 'github_app') {
          await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
        }
      }
    }
    const wakePlan = await botWakePreflightPlan(store, repoId, item.event, payload);
    if (wakePlan) {
      botWakePreflight = await collectBotWakePreflight(store, owner, wakePlan, options.githubUrl, item.delivery_id);
    }
  }

  // Kept in PostgreSQL, the visibility the event reports commits before this delivery's transaction.
  const wasPrivate = await boardVisibility(store, item.account_id, item.event, payload);
  const nowMs = Math.max(options.now?.() ?? Date.now(), Number(item.updated_at || 0));
  // A processor's claim may have been taken over (its lease expired) while it worked; a direct caller holds none.
  const unclaimed = (current: Row | undefined) => !current || (options.lease !== undefined && (current.state !== 'processing' || current.lease !== options.lease));
  const inboxState = async (sql: Queryable, lock = false) => (await (lock
    ? sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id} FOR UPDATE`
    : sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id}`))[0] as Row | undefined;
  if (unclaimed(await inboxState(store.pg.sql))) return notProcessed;
  // The tasks the delivery wakes or creates live in PostgreSQL and commit before the delivery's own transaction. A retry
  // after a failure in between finds them again by their unique and event keys.
  const taskOwner = await project();
  const tasks: Json = {};
  let scheduleGuardWake = false;
  if (taskOwner) {
    const ownerId = String(taskOwner.id), policy = await readPolicy(store, ownerId);
    await actionsWebhook(store, ownerId, item.event, payload);
    // The schedule guard's and the workflow runs' records are keyed by run and cycle: a retry writes none twice.
    scheduleGuardWake = (await scheduleGuardWebhook(store, ownerId, item.event, payload, nowMs)).wake;
    await recordWorkflowRunMetadata(store, ownerId, item.event, payload, nowMs);
    await collectPrMetricsWebhook(store, ownerId, item.event, payload, item.delivery_id, nowMs);
    const subscriptionMatch = policy?.enabled
      ? await matchWebhookSubscriptions(store, ownerId, item.event, payload, item.delivery_record_id)
      : { matched: [], tasksWoken: [] };
    if (subscriptionMatch.matched.length) {
      Object.assign(tasks, {
        subscriptions_matched: subscriptionMatch.matched.length,
        tasks_woken: subscriptionMatch.tasksWoken.length,
      });
    }
    tasks.tasks_created = await queueWebhook(store, ownerId, item.event, payload, item.delivery_record_id, currentPullRequest,
      { botWakePreflight });
    const eventTriggerMatch = policy?.enabled
      ? await evaluateWebhookEventTriggers(store, ownerId, item.event, payload, item.delivery_record_id, { now: nowMs })
      : { matched: 0, createdTaskIds: [], skipped: [] };
    if (eventTriggerMatch.matched > 0) {
      tasks.tasks_created = Number(tasks.tasks_created || 0) + eventTriggerMatch.createdTaskIds.length;
      Object.assign(tasks, {
        event_triggers_matched: eventTriggerMatch.matched,
        event_trigger_tasks_created: eventTriggerMatch.createdTaskIds.length,
      });
    }
    if (
      policy?.enabled
      && !subscriptionMatch.matched.length
      && await shouldFallbackWebhookToManager(store, ownerId, item.event, payload)
      && !(await store.pg.sql`SELECT 1 FROM dispatch_events WHERE repository_id=${ownerId} AND delivery_id=${item.delivery_record_id}
        AND state='pending' LIMIT 1`).length
    ) {
      const fallbackQueued = await queueSubscriptionFallbackEvent(store, ownerId, item.event, payload, item.delivery_record_id);
      if (fallbackQueued) Object.assign(tasks, { subscription_fallback_queued: fallbackQueued });
    }
  }
  if (unclaimed(await inboxState(store.pg.sql))) return notProcessed;
  // The public board's queue and the commit checks are written before the delivery's own transaction: a later attempt of
  // a delivery whose transaction below failed queues and upserts them again harmlessly.
  const freshOwner = await project();
  await boardWebhook(store, item.account_id, item.event, payload, {}, wasPrivate);
  await boardExtensionWebhook(store, item.account_id, item.event, payload, { now: nowMs });
  if (freshOwner) await recordCheckWebhook(store, String(freshOwner.id), item.event, payload);
  return store.pg.transaction(async sql => {
    if (unclaimed(await inboxState(sql, true))) return notProcessed;
    const response: Json = {
      ok: true,
      record_id: item.delivery_record_id,
      duplicate: false,
      accepted: true,
      queued: false,
      tasks_created: 0,
    };
    let branchCleanup: BranchCleanupTarget | null = null;
    if (freshOwner) {
      const ownerId = String(freshOwner.id);
      if (['issues', 'pull_request'].includes(item.event)) {
        await sql`DELETE FROM external_events WHERE received_at<=${new Date(nowMs - 86_400_000)}`;
        // Cross-endpoint redeliveries must not restart the first delivery's 24-hour window.
        await sql`INSERT INTO external_events (source_id, repository_id, delivery_id, received_at)
          SELECT d.id, d.repository_id, d.delivery_id, d.received_at FROM deliveries d WHERE d.id=${item.delivery_record_id}
            AND NOT EXISTS (SELECT 1 FROM deliveries first WHERE first.repository_id=d.repository_id AND first.delivery_id=d.delivery_id
              AND first.status='accepted' AND first.seq<d.seq)
          ON CONFLICT DO NOTHING`;
      }
      const policy = await readPolicy(store, ownerId);
      const pr = payload.pull_request as Json | undefined;
      // A disabled project archives everything, whatever its review switch says; the deliveries page says which one held it back.
      Object.assign(response, {
        review_outcome: pr?.draft === true
          ? 'draft'
          : policy && !policy.enabled
            ? 'project_disabled'
            : !covers(projectCeiling(store, ownerId, policy), 'comment')
              ? 'review_disabled'
              : 'not_trigger',
      });
      Object.assign(response, tasks);
      Object.assign(response, { forwards_created: await enqueueForwards(store, ownerId, item.event, payload, item.delivery_record_id) });
      if (item.event === 'pull_request' && item.action === 'closed') {
        const closedPr = payload.pull_request as any;
        const prNumber = Number(closedPr?.number);
        const isMerged = closedPr?.merged === true
          || (typeof closedPr?.merged_at === 'string' && Number.isFinite(Date.parse(closedPr.merged_at)));
        if (isMerged && Number.isSafeInteger(prNumber) && prNumber >= 1) {
          const [st] = await sql`SELECT state,merged,branch_cleanup_status FROM bot_pr_states WHERE repository_id=${ownerId} AND number=${prNumber}`;
          if (st && String(st.state || '').toLowerCase() === 'closed' && Number(st.merged) === 1 && st.branch_cleanup_status === 'pending') {
            branchCleanup = { repositoryId: ownerId, prNumber };
          }
        }
      }
    }
    await sql`UPDATE deliveries SET response=${JSON.stringify(response)} WHERE id=${item.delivery_record_id}`;
    await sql`UPDATE webhook_inbox SET state='completed', attempts=attempts+1, next_attempt_at=0, last_error=NULL, lease=NULL, lease_until=0,
      updated_at=${nowMs} WHERE delivery_record_id=${item.delivery_record_id}`;
    return { processed: true, response, branchCleanup, scheduleGuardWake };
  });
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
    this.concurrency = Math.max(1, Math.min(16, Math.floor(options.concurrency ?? 4)));
    this.pollIntervalMs = Math.max(50, Math.floor(options.pollIntervalMs ?? 5000));
    this.retryBaseMs = Math.max(1, Math.floor(options.retryBaseMs ?? 2000));
    this.retryMaxMs = Math.max(this.retryBaseMs, Math.floor(options.retryMaxMs ?? 15 * 60_000));
    this.retryAfterMaxMs = Math.max(this.retryMaxMs, Math.floor(options.retryAfterMaxMs ?? 24 * 60 * 60_000));
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6));
    this.leaseMs = Math.max(1000, Math.floor(options.leaseMs ?? defaultLeaseMs));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (line => console.warn('[webhook-inbox] ' + line));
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
    setImmediate(() => {
      this.wakeScheduled = false;
      void this.pump();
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
   * Strict per-repository FIFO head-of-line wait: when an earlier delivery for repository R is waiting in retry
   * backoff (next_attempt_at > now), later deliveries for R are never claimed ahead of it, while other repositories
   * continue making progress without starvation.
   */
  private async findReadyHeads(now: number): Promise<WebhookInboxRow[]> {
    const heads = (await this.store.pg.sql`SELECT DISTINCT ON (queue_key) ${this.store.pg.sql.unsafe(inboxColumns)} FROM webhook_inbox
      WHERE state IN ('pending', 'processing') ORDER BY queue_key, seq`).map(inboxRow);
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
    ready.sort((a, b) => (a.next_attempt_at - b.next_attempt_at) || (a.seq - b.seq));
    return ready;
  }

  /** One pump at a time; a pump asked for while one runs runs again right after it. */
  private pump(nowOverride?: number): Promise<number> {
    if (this.stopped || safeShutdown.pausing) return Promise.resolve(0);
    if (this.pumping) { this.repump = true; return this.pumping; }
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
  }

  private async claimReadyHeads(nowOverride?: number): Promise<number> {
    const freeSlots = this.concurrency - this.activeItems.size;
    if (freeSlots <= 0) return 0;
    const now = nowOverride ?? this.now();
    let started = 0;
    for (const candidate of await this.findReadyHeads(now)) {
      if (started >= freeSlots || this.stopped || safeShutdown.pausing) break;
      const lock = candidate.queue_key;
      if (this.activeRepos.has(lock)) continue;
      const claimed = await claimWebhookHead(this.store, lock, now, this.leaseMs);
      if (!claimed) continue;
      this.activeRepos.add(lock);
      const promise = this.runItem(claimed, lock);
      this.activeItems.set(claimed.delivery_record_id, { item: claimed, promise });
      started++;
    }
    return started;
  }

  private async runItem(item: WebhookInboxRow, lock: string): Promise<void> {
    try {
      const outcome = await processWebhookDelivery(this.store, item, {
        githubUrl: this.options.githubUrl,
        now: this.now,
        lease: item.lease,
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
