import { boardWebhook } from '../public-board/state.js';
import { boardExtensionWebhook } from '../public-board/extension-triggers.js';
import { evaluateWebhookEventTriggers } from '../triggers/engine.js';
import { recordWorkflowRunMetadata } from '../triggers/storage.js';
import type { Row, Store } from '../storage/database.js';
import { HttpError, type Json } from '../core/security.js';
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
 * Durable queue of accepted GitHub webhook deliveries awaiting asynchronous downstream processing (#1402).
 * Inbound HTTP acceptance commits only validation, deduplication, fail-closed revocations and an inbox row here,
 * keeping external GitHub preflight and downstream fan-out off the webhook request path.
 */
export function webhookInboxStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_inbox(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_record_id TEXT NOT NULL UNIQUE REFERENCES deliveries(id),
      queue_key TEXT NOT NULL,
      account_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      repository_id TEXT,
      delivery_id TEXT NOT NULL,
      event TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK(state IN ('pending','processing','completed','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS webhook_inbox_queue_fifo
      ON webhook_inbox(queue_key, seq, delivery_record_id)
      WHERE state='pending';
    CREATE INDEX IF NOT EXISTS webhook_inbox_processing
      ON webhook_inbox(queue_key, seq, delivery_record_id)
      WHERE state='processing';
    CREATE INDEX IF NOT EXISTS webhook_inbox_repository
      ON webhook_inbox(repository_id)
      WHERE repository_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS webhook_inbox_terminal
      ON webhook_inbox(updated_at, seq)
      WHERE state IN ('completed','failed');
  `);
}

export function enqueueWebhookInbox(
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
): WebhookInboxRow {
  const now = entry.now ?? Date.now();
  const queueKey = webhookQueueKey(entry.repositoryId, entry.accountId);
  const res = store.run(
    `INSERT INTO webhook_inbox(delivery_record_id,queue_key,account_id,endpoint_id,repository_id,delivery_id,event,action,state,attempts,next_attempt_at,last_error,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,'pending',0,0,NULL,?,?)`,
    entry.deliveryRecordId,
    queueKey,
    entry.accountId,
    entry.endpointId,
    entry.repositoryId,
    entry.deliveryId,
    entry.event,
    entry.action,
    now,
    now,
  );
  return {
    seq: Number(res.lastInsertRowid),
    delivery_record_id: entry.deliveryRecordId,
    queue_key: queueKey,
    account_id: entry.accountId,
    endpoint_id: entry.endpointId,
    repository_id: entry.repositoryId,
    delivery_id: entry.deliveryId,
    event: entry.event,
    action: entry.action,
    state: 'pending',
    attempts: 0,
    next_attempt_at: 0,
    last_error: null,
    created_at: now,
    updated_at: now,
  };
}

/** Removes terminal webhook_inbox rows older than beforeMs in bounded batches using webhook_inbox_terminal. */
export function pruneWebhookInbox(store: Store, beforeMs: number, limit = 500): number {
  if (!store.hasTable('webhook_inbox')) return 0;
  return Number(store.run(
    `DELETE FROM webhook_inbox WHERE seq IN (
      SELECT seq FROM webhook_inbox
      WHERE state IN ('completed','failed') AND updated_at<?
      ORDER BY updated_at, seq LIMIT ?
    )`,
    beforeMs,
    limit,
  ).changes);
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
    const record = cursor as { name?: unknown; code?: unknown; errcode?: unknown; message?: unknown; cause?: unknown };
    if (record.name === 'AbortError' || record.name === 'TimeoutError') {
      return String(record.name).toLowerCase();
    }
    if (typeof record.errcode === 'number') {
      const base = record.errcode & 0xff;
      if (base === 5 || base === 6) return 'sqlite_busy';
    }
    const code = typeof record.code === 'string' ? record.code : '';
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return 'sqlite_busy';
    if (code === 'ERR_SQLITE_ERROR' && typeof record.message === 'string' && /database(?: table)? is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(record.message)) {
      return 'sqlite_busy';
    }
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
 * 2. Performs any needed read-only GitHub API preflight outside SQLite transactions.
 * 3. Commits all downstream mutations, updates deliveries.response, and marks webhook_inbox completed atomically.
 */
export async function processWebhookDelivery(
  store: Store,
  item: WebhookInboxRow,
  options: { githubUrl?: string; now?: () => number; requireProcessing?: boolean } = {},
): Promise<WebhookProcessResult> {
  const delivery = store.get(
    `SELECT id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,payload,payload_ref,payload_sha256,payload_bytes,payload_removed_at,response
     FROM deliveries WHERE id=?`,
    item.delivery_record_id,
  );
  if (!delivery) {
    store.run('DELETE FROM webhook_inbox WHERE delivery_record_id=?', item.delivery_record_id);
    return { processed: false, response: null, branchCleanup: null };
  }
  const bytes = await readDeliveryBody(store, delivery);
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('delivery payload must be a JSON object');
  }
  const payload = parsed as Json;
  const repoId = item.repository_id || '';
  const owner = repoId ? store.get('SELECT * FROM repositories WHERE id=? AND account_id=?', repoId, item.account_id) : undefined;

  let currentPullRequest: Json | undefined;
  let botWakePreflight: BotWakePreflight | undefined;
  if (owner) {
    // A PR conversation comment (a mention or an update, created or edited) is reviewed at the PR's current head, which the comment does not carry.
    if (pullRequestNeeded(store, repoId, item.event, payload)) {
      const github = new GitHub(store, owner, new Redactor(), async () => {}, options.githubUrl);
      await github.connect(false, { pull_requests: 'read' }, undefined, false);
      try {
        currentPullRequest = await github.object('review.pr', Number((payload.issue as Json).number));
      } finally {
        if (github.token && store.get('SELECT type FROM accounts WHERE id=?', owner.account_id)?.type === 'github_app') {
          await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
        }
      }
    }
    const wakePlan = botWakePreflightPlan(store, repoId, item.event, payload);
    if (wakePlan) {
      botWakePreflight = await collectBotWakePreflight(store, owner, wakePlan, options.githubUrl, item.delivery_id);
    }
  }

  const nowMs = Math.max(options.now?.() ?? Date.now(), Number(item.updated_at || 0));
  return store.transaction(() => {
    const current = store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', item.delivery_record_id);
    if (!current || (options.requireProcessing && current.state !== 'processing')) {
      return { processed: false, response: null, branchCleanup: null };
    }
    const freshOwner = repoId ? store.get('SELECT * FROM repositories WHERE id=? AND account_id=?', repoId, item.account_id) : undefined;
    boardWebhook(store, item.account_id, item.event, payload);
    boardExtensionWebhook(store, item.account_id, item.event, payload, { now: nowMs });
    const response: Json = {
      ok: true,
      record_id: item.delivery_record_id,
      duplicate: false,
      accepted: true,
      queued: false,
      tasks_created: 0,
    };
    let branchCleanup: BranchCleanupTarget | null = null;
    let scheduleGuardWake = false;
    if (freshOwner) {
      const ownerId = String(freshOwner.id);
      actionsWebhook(store, ownerId, item.event, payload);
      scheduleGuardWake = scheduleGuardWebhook(store, ownerId, item.event, payload, nowMs).wake;
      recordWorkflowRunMetadata(store, ownerId, item.event, payload, nowMs);
      recordCheckWebhook(store, ownerId, item.event, payload);
      collectPrMetricsWebhook(store, ownerId, item.event, payload, item.delivery_id, nowMs);
      if (['issues', 'pull_request'].includes(item.event)) {
        store.run('DELETE FROM external_events WHERE received_at<=?', new Date(nowMs - 86_400_000).toISOString());
        // Cross-endpoint redeliveries must not restart the first delivery's 24-hour window.
        store.run(
          `INSERT OR IGNORE INTO external_events(source_id,repository_id,delivery_id,received_at)
           SELECT d.id,d.repository_id,d.delivery_id,d.received_at FROM deliveries d WHERE d.id=?
           AND NOT EXISTS(SELECT 1 FROM deliveries first WHERE first.repository_id=d.repository_id AND first.delivery_id=d.delivery_id
             AND first.status='accepted' AND first.rowid<d.rowid)`,
          item.delivery_record_id,
        );
      }
      const policy = store.get('SELECT * FROM policies WHERE repository_id=?', ownerId);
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
      const subscriptionMatch = policy?.enabled
        ? matchWebhookSubscriptions(store, ownerId, item.event, payload, item.delivery_record_id)
        : { matched: [], tasksWoken: [] };
      if (subscriptionMatch.matched.length) {
        Object.assign(response, {
          subscriptions_matched: subscriptionMatch.matched.length,
          tasks_woken: subscriptionMatch.tasksWoken.length,
        });
      }
      response.tasks_created = queueWebhook(store, ownerId, item.event, payload, item.delivery_record_id, currentPullRequest,
        { botWakePreflight, archived: delivery.status === 'accepted' && delivery.repository_id === ownerId });
      const eventTriggerMatch = policy?.enabled
        ? evaluateWebhookEventTriggers(store, ownerId, item.event, payload, item.delivery_record_id, { now: nowMs })
        : { matched: 0, createdTaskIds: [], skipped: [] };
      if (eventTriggerMatch.matched > 0) {
        response.tasks_created = Number(response.tasks_created || 0) + eventTriggerMatch.createdTaskIds.length;
        Object.assign(response, {
          event_triggers_matched: eventTriggerMatch.matched,
          event_trigger_tasks_created: eventTriggerMatch.createdTaskIds.length,
        });
      }
      if (
        policy?.enabled
        && !subscriptionMatch.matched.length
        && shouldFallbackWebhookToManager(store, ownerId, item.event, payload)
        && !store.get("SELECT 1 FROM dispatch_events WHERE repository_id=? AND delivery_id=? AND state='pending' LIMIT 1", ownerId, item.delivery_record_id)
      ) {
        const fallbackQueued = queueSubscriptionFallbackEvent(store, ownerId, item.event, payload, item.delivery_record_id);
        if (fallbackQueued) Object.assign(response, { subscription_fallback_queued: fallbackQueued });
      }
      Object.assign(response, { forwards_created: enqueueForwards(store, ownerId, item.event, payload, item.delivery_record_id) });
      if (item.event === 'pull_request' && item.action === 'closed') {
        const closedPr = payload.pull_request as any;
        const prNumber = Number(closedPr?.number);
        const isMerged = closedPr?.merged === true
          || (typeof closedPr?.merged_at === 'string' && Number.isFinite(Date.parse(closedPr.merged_at)));
        if (isMerged && Number.isSafeInteger(prNumber) && prNumber >= 1 && store.hasTable('bot_pr_states')) {
          const st = store.get(
            'SELECT state,merged,branch_cleanup_status FROM bot_pr_states WHERE repository_id=? AND number=?',
            ownerId,
            prNumber,
          );
          if (st && String(st.state || '').toLowerCase() === 'closed' && Number(st.merged) === 1 && st.branch_cleanup_status === 'pending') {
            branchCleanup = { repositoryId: ownerId, prNumber };
          }
        }
      }
    }
    store.run('UPDATE deliveries SET response=? WHERE id=?', JSON.stringify(response), item.delivery_record_id);
    store.run(
      "UPDATE webhook_inbox SET state='completed', attempts=attempts+1, next_attempt_at=0, last_error=NULL, updated_at=? WHERE delivery_record_id=?",
      nowMs,
      item.delivery_record_id,
    );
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
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly activeItems = new Map<string, { item: WebhookInboxRow; promise: Promise<void> }>();
  private readonly activeRepos = new Set<string>();
  private readonly itemWaiters = new Map<string, Set<() => void>>();
  private readonly idleWaiters = new Set<() => void>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private wakeScheduled = false;
  private unprovide: (() => void) | undefined;
  private unresume: (() => void) | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly store: Store, private readonly options: WebhookProcessorOptions = {}) {
    webhookInboxStorage(store);
    this.concurrency = Math.max(1, Math.min(16, Math.floor(options.concurrency ?? 4)));
    this.pollIntervalMs = Math.max(50, Math.floor(options.pollIntervalMs ?? 1000));
    this.retryBaseMs = Math.max(1, Math.floor(options.retryBaseMs ?? 2000));
    this.retryMaxMs = Math.max(this.retryBaseMs, Math.floor(options.retryMaxMs ?? 15 * 60_000));
    this.retryAfterMaxMs = Math.max(this.retryMaxMs, Math.floor(options.retryAfterMaxMs ?? 24 * 60 * 60_000));
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (line => console.warn('[webhook-inbox] ' + line));
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.recoverInterrupted();
    this.unprovide = safeShutdown.provide('webhook_inbox', () =>
      [...this.activeItems.values()].map(({ item }) => ({
        kind: 'webhook_inbox',
        id: item.delivery_record_id,
        label: item.event + (item.action ? '.' + item.action : ''),
        ...(item.repository_id ? { detail: `repo ${item.repository_id}` } : {}),
      })),
    );
    this.unresume = safeShutdown.onResume(() => this.wake());
    this.pollTimer = setInterval(() => this.pump(), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.wake();
  }

  /** Requeues deliveries left in 'processing' after an unclean process stop so no accepted webhook is lost. */
  recoverInterrupted(): number {
    if (this.stopped) return 0;
    const recovered = Number(this.store.run(
      "UPDATE webhook_inbox SET state='pending', next_attempt_at=0, updated_at=? WHERE state='processing'",
      this.now(),
    ).changes);
    if (recovered > 0) this.log(`recovered ${recovered} interrupted webhook delivery(s) to pending`);
    return recovered;
  }

  /** Schedules an asynchronous pump without blocking the caller (e.g. right after HTTP 200 acknowledgement). */
  wake(): void {
    if (this.stopped || this.wakeScheduled) return;
    this.wakeScheduled = true;
    setImmediate(() => {
      this.wakeScheduled = false;
      this.pump();
    });
  }

  /** Claims and starts due pending items up to the concurrency limit, serializing items per repository. */
  tick(nowOverride?: number): number {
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
    const read = (): WebhookWaitResult => {
      const row = this.store.get(
        'SELECT state,attempts,next_attempt_at,last_error FROM webhook_inbox WHERE delivery_record_id=?',
        recordId,
      );
      const delivery = this.store.get('SELECT response FROM deliveries WHERE id=?', recordId);
      const response = parseDeliveryResponse(delivery?.response);
      if (!row) return { state: 'missing', attempts: 0, next_attempt_at: 0, last_error: null, response };
      return {
        state: row.state as WebhookInboxState,
        attempts: Number(row.attempts ?? 0),
        next_attempt_at: Number(row.next_attempt_at ?? 0),
        last_error: row.last_error ? String(row.last_error) : null,
        response,
      };
    };
    const settled = (result: WebhookWaitResult) =>
      result.state === 'missing'
      || result.state === 'completed'
      || result.state === 'failed'
      || (result.state === 'pending' && result.attempts > 0 && !this.activeItems.has(recordId));

    const initial = read();
    if (settled(initial)) return initial;
    if (!this.stopped && !safeShutdown.pausing) this.pump();
    const afterPump = read();
    if (settled(afterPump)) return afterPump;

    return await new Promise<WebhookWaitResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        const set = this.itemWaiters.get(recordId);
        if (set) {
          set.delete(check);
          if (!set.size) this.itemWaiters.delete(recordId);
        }
      };
      const check = () => {
        try {
          const current = read();
          if (settled(current)) {
            cleanup();
            resolve(current);
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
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
      if (!this.stopped && !safeShutdown.pausing) this.pump(nowOverride);
      if (!this.activeItems.size) {
        const now = nowOverride ?? this.now();
        const due = !this.stopped && !safeShutdown.pausing && this.findReadyHeads(now).length > 0;
        if (!due) return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('webhook_drain_timeout');
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (timer) clearTimeout(timer);
          this.idleWaiters.delete(done);
          resolve();
        };
        this.idleWaiters.add(done);
        timer = setTimeout(() => {
          this.idleWaiters.delete(done);
          reject(new Error('webhook_drain_timeout'));
        }, Math.min(remaining, 250));
        timer.unref?.();
      });
    }
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.unprovide?.();
    this.unprovide = undefined;
    this.unresume?.();
    this.unresume = undefined;
    await Promise.allSettled([...this.activeItems.values()].map(entry => entry.promise));
    this.notifyAllWaiters();
  }

  /**
   * Selects the single earliest pending FIFO head (lowest seq) for each distinct queue_key that has no active
   * or in-DB processing work and whose head is due (next_attempt_at <= now).
   *
   * Strict per-repository FIFO head-of-line wait: when an earlier delivery for repository R is waiting in retry
   * backoff (next_attempt_at > now), later deliveries for R are never claimed ahead of it, while other repositories
   * continue making progress without starvation.
   */
  private findReadyHeads(now: number): WebhookInboxRow[] {
    const groups = this.store.all(
      "SELECT queue_key, MIN(seq) AS head_seq FROM webhook_inbox WHERE state='pending' GROUP BY queue_key",
    ) as Array<{ queue_key: string; head_seq: number | bigint }>;
    if (!groups.length) return [];
    const ready: WebhookInboxRow[] = [];
    for (const group of groups) {
      const queueKey = String(group.queue_key);
      if (this.activeRepos.has(queueKey)) continue;
      if (this.store.get("SELECT 1 FROM webhook_inbox WHERE state='processing' AND queue_key=? LIMIT 1", queueKey)) {
        continue;
      }
      const head = this.store.get(
        `SELECT seq,delivery_record_id,queue_key,account_id,endpoint_id,repository_id,delivery_id,event,action,state,attempts,next_attempt_at,last_error,created_at,updated_at
         FROM webhook_inbox
         WHERE seq=? AND state='pending'`,
        Number(group.head_seq),
      ) as unknown as WebhookInboxRow | undefined;
      if (!head) continue;
      if (Number(head.next_attempt_at) > now) continue;
      if (this.activeItems.has(head.delivery_record_id)) continue;
      ready.push(head);
    }
    ready.sort((a, b) => (Number(a.next_attempt_at) - Number(b.next_attempt_at)) || (Number(a.seq) - Number(b.seq)));
    return ready;
  }

  private pump(nowOverride?: number): number {
    if (this.stopped || safeShutdown.pausing) return 0;
    const freeSlots = this.concurrency - this.activeItems.size;
    if (freeSlots <= 0) return 0;
    const now = nowOverride ?? this.now();
    const candidates = this.findReadyHeads(now);

    let started = 0;
    for (const candidate of candidates) {
      if (started >= freeSlots) break;
      const lock = candidate.queue_key;
      if (this.activeRepos.has(lock) || this.activeItems.has(candidate.delivery_record_id)) continue;
      const claimed = this.store.transaction(() => {
        if (this.store.get("SELECT 1 FROM webhook_inbox WHERE state='processing' AND queue_key=? LIMIT 1", lock)) {
          return false;
        }
        if (this.store.get("SELECT 1 FROM webhook_inbox WHERE state='pending' AND queue_key=? AND seq<? LIMIT 1", lock, candidate.seq)) {
          return false;
        }
        return Number(this.store.run(
          "UPDATE webhook_inbox SET state='processing', updated_at=? WHERE seq=? AND state='pending'",
          now,
          candidate.seq,
        ).changes) > 0;
      });
      if (!claimed) continue;
      const activeItem: WebhookInboxRow = { ...candidate, state: 'processing', updated_at: now };
      this.activeRepos.add(lock);
      const promise = this.runItem(activeItem, lock);
      this.activeItems.set(candidate.delivery_record_id, { item: activeItem, promise });
      started++;
    }
    return started;
  }

  private async runItem(item: WebhookInboxRow, lock: string): Promise<void> {
    try {
      const outcome = await processWebhookDelivery(this.store, item, {
        githubUrl: this.options.githubUrl,
        now: this.now,
        requireProcessing: true,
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
      this.handleFailure(item, error);
    } finally {
      this.activeItems.delete(item.delivery_record_id);
      this.activeRepos.delete(lock);
      this.notifyItem(item.delivery_record_id);
      if (!this.activeItems.size) this.notifyIdle();
      if (!this.stopped && !safeShutdown.pausing) this.wake();
    }
  }

  private handleFailure(item: WebhookInboxRow, error: unknown): void {
    const info = classifyProcessingError(error);
    const nextAttemptCount = Number(item.attempts ?? 0) + 1;
    const now = Math.max(this.now(), Number(item.updated_at || 0));
    // Transient upstream/OS failures (rate limits, 5xx/429/408, network errors, fd/memory pressure, SQLITE_BUSY)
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
      this.store.transaction(() => {
        const current = this.store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', item.delivery_record_id);
        if (!current || current.state !== 'processing') return;
        if (shouldRetry) {
          this.store.run(
            "UPDATE webhook_inbox SET state='pending', attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE delivery_record_id=?",
            nextAttemptCount,
            now + delay,
            info.code,
            now,
            item.delivery_record_id,
          );
        } else {
          this.store.run(
            "UPDATE webhook_inbox SET state='failed', attempts=?, next_attempt_at=0, last_error=?, updated_at=? WHERE delivery_record_id=?",
            nextAttemptCount,
            info.code,
            now,
            item.delivery_record_id,
          );
          const delivery = this.store.get('SELECT response FROM deliveries WHERE id=?', item.delivery_record_id);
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
          this.store.run('UPDATE deliveries SET response=? WHERE id=?', JSON.stringify(failedResponse), item.delivery_record_id);
        }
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
