import {
  claimDispatchEvent,
  claimDispatchEventById,
  listDueDispatchHeads,
  readDispatchEvent,
  recoverDispatchClaims,
  returnDispatchClaim,
  validDispatchLease,
  type DispatchHeadCandidate,
} from './repo.js';
import { enqueueDispatchHandoff } from './handoffs.js';
import { traceClean } from '../tasks/trace.js';
import type { Store, Row } from '../storage/database.js';
import { dispatchPayloads } from '../storage/dispatch-payloads.js';
import { randomId } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { continuationMatchesRequiredWrites } from './continuation-matching.js';
import {
  applyDecision,
  dispatchContext,
  dispatchPrecheckContext,
  decideImmediately,
  onDispatchEvent,
  InvalidDecision,
  genericRefusal,
  isObjectContinuation,
  pruneFiltered,
  readFailuresSinceLastRetry,
  type Decision,
  type DispatchContext,
  resumeDispatchHandoffs,
  wakeDispatch,
} from './store.js';
import {
  evaluatePoisonCircuitBreaker,
  shouldDegradeDispatchAttempt,
} from './poison.js';
import { DEFAULT_DISPATCH_BACKLOG_AGE_MS } from './backlog.js';
import { evaluateUnifiedDispatchRules, inspectUnifiedDispatchRuleMode } from '../triggers/automation-rules.js';
import { managerDecision } from './manager.js';
import { isEmptyApprovedPullRequestReview } from '../review/blocking-state.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';

export type Decider = (store: Store, context: DispatchContext) => Promise<Decision>;
const reportEvery = 3;
const FAST_SCAN_LIMIT = 50;
const MAX_DEFERRED_LLM_IDS = 2000;
const backoff = (attempts: number) => Math.min(5000 * 3 ** Math.max(0, attempts - 1), 10 * 60000);

/**
 * Decides pending events in the background, serialized per Object Manager `thread_key` (#1122).
 * Events on the same root Issue (and its bot PR) or standalone PR run one at a time in arrival order.
 *
 * Concurrency is split between bounded LLM decision slots (`this.concurrency`) and an independent
 * zero-LLM deterministic fast lane (`Math.max(this.concurrency * 2, 8)`), so slow LLM dispatches on
 * some objects never head-of-line-block unrelated objects whose heads settle deterministically.
 */
export class Dispatcher {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly normalProbing = new Set<string>();
  private readonly llmRunning = new Set<string>();
  private readonly fastRunning = new Set<string>();
  private readonly deferredLlmIds = new Set<string>();
  private fastPassVersion = 1;
  private fastPassScannedVersion = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private scheduled: ReturnType<typeof setImmediate> | undefined;
  private closing = false;
  private unpause: (() => void)[] = [];
  constructor(readonly store: Store, readonly decide: Decider = managerDecision, readonly onApplied: () => void = () => {}, readonly concurrency = 4, readonly now?: () => number) {}

  private get fastConcurrency(): number {
    return Math.max(this.concurrency * 2, 8);
  }

  private llmOccupied(): number {
    return this.llmRunning.size + this.normalProbing.size;
  }

  private get isFastPassDirty(): boolean {
    return this.fastPassVersion !== this.fastPassScannedVersion;
  }

  private markFastPassDirty(clearDeferred = false): void {
    if (clearDeferred) this.deferredLlmIds.clear();
    this.fastPassVersion++;
  }

  scheduleTick() {
    if (this.closing || this.store.isClosed || safeShutdown.pausing || this.scheduled) return;
    // Yield to timers and I/O between dispatch batches so draining a large synchronous backlog
    // (such as rule-decided events) cannot starve heartbeats or HTTP poll callbacks.
    // Detach from any caller transaction AsyncLocalStorage so background ticks never inherit an ended tx.
    this.store.pg.outside(() => {
      this.scheduled = setImmediate(() => {
        this.scheduled = undefined;
        void this.tick();
      });
      this.scheduled.unref?.();
    });
  }
  start() {
    this.recovery = this.store.pg.outside(() => recoverDispatchClaims(this.store));
    let listenedOnce = false;
    this.listener = this.store.notifications.listen(
      'dispatch',
      payload => {
        this.markFastPassDirty(payload === 'rules' || payload === 'retry');
        void this.tick();
      },
      () => {
        if (!listenedOnce) {
          listenedOnce = true;
          return;
        }
        this.markFastPassDirty(true);
        this.scheduleTick();
      },
    ).catch(error => { console.error('[dispatch] could not subscribe to wake-ups:', error); return async () => {}; });
    onDispatchEvent(() => {
      this.markFastPassDirty(false);
      this.scheduleTick();
    });
    // Safe shutdown (#1463): events stay pending while paused; a decision already running finishes (it changes nothing
    // until it is applied in one transaction) and is what the pause waits for.
    this.unpause = [
      safeShutdown.provide('dispatch', () => [...this.inFlight.keys()].map(id => ({ kind: 'dispatch_event', id }))),
      safeShutdown.onResume(() => {
        this.markFastPassDirty(true);
        this.scheduleTick();
      }),
    ];
    this.timer = setInterval(() => this.tick(), 2000);
    void this.tick();
  }
  async close() {
    this.closing = true;
    for (const off of this.unpause.splice(0)) off();
    if (this.scheduled) { clearImmediate(this.scheduled); this.scheduled = undefined; }
    if (this.timer) clearInterval(this.timer);
    onDispatchEvent(null);
    if (this.listener) await (await this.listener)();
    await this.polling;
    await Promise.allSettled([...this.inFlight.values()]);
  }
  async idle() {
    await this.polling;
    return Promise.allSettled([...this.inFlight.values()]);
  }
  private recovery?: Promise<void>;
  private listener?: Promise<() => Promise<void>>;
  private polling?: Promise<void>;
  private pruned = 0;

  tick(): Promise<void> {
    if (this.closing || this.store.isClosed || safeShutdown.pausing) return Promise.resolve();
    return this.store.pg.outside(() => (this.polling ??= this.poll().catch(error => console.error('[dispatch] poll failed:', error))
      .finally(() => { this.polling = undefined; })));
  }

  private async poll(): Promise<void> {
    await this.recovery;
    await resumeDispatchHandoffs(this.store);
    if (Date.now() - this.pruned > 3600000) {
      let drained = true;
      for (let batches = 0; batches < 20; batches++) {
        if (this.closing || this.store.isClosed || safeShutdown.pausing) { drained = false; break; }
        const removed = await pruneFiltered(this.store);
        if (removed < 500) break;
        if (batches === 19) { drained = false; break; }
        await new Promise(resolve => setImmediate(resolve));
      }
      if (drained) this.pruned = Date.now();
    }
    let normalClaimed = 0;
    while (!this.closing && !safeShutdown.pausing && this.llmOccupied() < this.concurrency && normalClaimed < this.concurrency) {
      const pendingNowMs = this.now?.();
      const event = await claimDispatchEvent(this.store, [...this.inFlight.keys()], pendingNowMs);
      if (!event) {
        // Queue drained completely; clear any stale deferred IDs (e.g. closed out-of-band by closeObjectDispatches).
        if (this.inFlight.size === 0) this.deferredLlmIds.clear();
        return;
      }
      normalClaimed++;
      this.launch(event, 'normal');
    }
    if (!this.closing && !safeShutdown.pausing && this.llmOccupied() >= this.concurrency && this.isFastPassDirty && this.fastRunning.size < this.fastConcurrency) {
      await this.pollFastLane();
    }
  }

  private async pollFastLane(): Promise<void> {
    const scanVersion = this.fastPassVersion;
    const pendingNowMs = this.now?.();
    const excluded = [...this.inFlight.keys(), ...this.deferredLlmIds];
    const candidates = await listDueDispatchHeads(this.store, excluded, pendingNowMs, FAST_SCAN_LIMIT);
    if (!candidates.length) {
      this.fastPassScannedVersion = scanVersion;
      if (this.isFastPassDirty) this.scheduleTick();
      return;
    }

    let stoppedEarly = false;
    let fastClaimed = 0;
    for (const candidate of candidates) {
      if (this.closing || this.store.isClosed || safeShutdown.pausing) {
        stoppedEarly = true;
        break;
      }
      if (this.llmOccupied() < this.concurrency) {
        stoppedEarly = true;
        break;
      }
      if (this.fastRunning.size >= this.fastConcurrency || fastClaimed >= this.fastConcurrency) {
        stoppedEarly = true;
        break;
      }
      const id = String(candidate.id);
      if (this.inFlight.has(id) || this.deferredLlmIds.has(id)) continue;

      let deterministic = false;
      try {
        deterministic = await this.canSettleDeterministically(candidate);
      } catch (error) {
        console.error(`[dispatch] fast-lane precheck failed for ${id}:`, error);
      }
      if (!deterministic) {
        if (this.deferredLlmIds.size < MAX_DEFERRED_LLM_IDS) {
          this.deferredLlmIds.add(id);
        } else {
          // Cap memory on extreme LLM backlogs; pause fast-lane rescans until an LLM slot opens up.
          this.fastPassScannedVersion = this.fastPassVersion;
          return;
        }
        continue;
      }

      const headCandidate: DispatchHeadCandidate = {
        id,
        thread_key: String(candidate.thread_key),
        repository_id: String(candidate.repository_id),
        object_type: candidate.object_type != null ? String(candidate.object_type) : null,
        object_number: candidate.object_number != null ? Number(candidate.object_number) : null,
      };
      const claimed = await claimDispatchEventById(this.store, headCandidate, pendingNowMs);
      if (!claimed) continue;
      fastClaimed++;
      this.launch(claimed, 'fast');
    }

    if (!stoppedEarly && candidates.length < FAST_SCAN_LIMIT) {
      this.fastPassScannedVersion = scanVersion;
      if (this.isFastPassDirty) this.scheduleTick();
    } else if (!this.closing && !safeShutdown.pausing) {
      if (this.llmOccupied() < this.concurrency || this.fastRunning.size < this.fastConcurrency) {
        this.scheduleTick();
      }
    }
  }

  private async canSettleDeterministically(event: Row): Promise<boolean> {
    if (event.error || Number(event.answer_round)) return false;
    const context = await dispatchPrecheckContext(this.store, event);
    if (!context.options.length && !context.continuations.length) return true;
    const defaultTarget = event.object_type && event.object_number
      ? { type: event.object_type === 'pr' ? 'pr' as const : 'issue' as const, number: Number(event.object_number) }
      : null;
    const ruleMode = await inspectUnifiedDispatchRuleMode(
      this.store,
      context,
      async (role, writes, githubWriteTier) => !await genericRefusal(this.store, context, role, writes, defaultTarget, githubWriteTier),
      { nowMs: this.now?.() },
    );
    if (ruleMode === 'deterministic') return true;
    if (ruleMode === 'dispatch_ai') return false;
    return isEmptyApprovedPullRequestReview(event, context.facts as Record<string, any>)
      && !(context.facts as any)?.bot_review_blocking?.blocking;
  }

  private launch(event: Row, lane: 'normal' | 'fast'): void {
    const id = String(event.id);
    const lease = String(event.lease);
    this.deferredLlmIds.delete(id);
    if (lane === 'normal') this.normalProbing.add(id);
    else this.fastRunning.add(id);
    const work = this.run(event, lease)
      .catch(error => {
        console.error('[dispatch] could not record failure:', error);
        return 'done' as const;
      })
      .then(outcome => {
        const releasedLlm = this.llmRunning.delete(id) || this.normalProbing.delete(id);
        this.fastRunning.delete(id);
        this.inFlight.delete(id);
        if (outcome !== 'deferred_llm') {
          this.deferredLlmIds.delete(id);
        }
        if (releasedLlm) {
          // Keep unrelated deferredLlmIds intact so freeing one LLM slot does not trigger O(N^2) re-prechecks
          // across an LLM backlog; the normal lane claims deferred heads directly without excluding deferredLlmIds,
          // and markFastPassDirty(false) lets any newly unblocked same-object successor enter the fast lane.
          this.markFastPassDirty(false);
          // Yield to timers and I/O between events, so a large backlog cannot starve heartbeats or HTTP callbacks.
          this.scheduleTick();
        } else if (outcome !== 'deferred_llm') {
          this.markFastPassDirty(false);
          this.scheduleTick();
        } else if (this.llmOccupied() < this.concurrency) {
          // An LLM slot freed up while this event was releasing its claim back to pending.
          this.deferredLlmIds.delete(id);
          this.markFastPassDirty(false);
          this.scheduleTick();
        }
      });
    this.inFlight.set(id, work);
  }

  private acquireLlmSlot(eventId: string): boolean {
    if (this.llmRunning.has(eventId)) return true;
    if (this.normalProbing.delete(eventId)) {
      if (this.llmRunning.size >= this.concurrency) {
        this.fastRunning.add(eventId);
        return false;
      }
      this.llmRunning.add(eventId);
      return true;
    }
    if (this.llmOccupied() >= this.concurrency) return false;
    this.fastRunning.delete(eventId);
    this.llmRunning.add(eventId);
    return true;
  }

  private releaseLlmReservationToFastLane(eventId: string): void {
    // Enforce fastConcurrency on the normal-claim handoff path as well: when fastRunning is
    // already at capacity, keep the normal slot until applyDecision finishes so slow or blocked
    // transactions can never push total in-flight work past `concurrency + fastConcurrency` or
    // exhaust the PostgreSQL connection pool.
    if (this.fastRunning.size >= this.fastConcurrency) return;
    if (!this.normalProbing.delete(eventId)) return;
    this.fastRunning.add(eventId);
    this.markFastPassDirty(false);
    this.scheduleTick();
  }

  private async run(event: Row, lease: string): Promise<'done' | 'deferred_llm'> {
    const eventId = String(event.id);
    let usedDegraded = false;
    try {
      const context = await dispatchContext(this.store, event);
      const answering = !!event.error || !!Number(event.answer_round);
      const hasWork = context.options.length || context.continuations.length || !!event.object_number;
      const defaultTarget = event.object_type && event.object_number
        ? { type: event.object_type === 'pr' ? 'pr' as const : 'issue' as const, number: Number(event.object_number) }
        : null;
      const dispatchAiHolder: {
        current: { rule_id: string; rule_name: string; instruction: string | null; reason: string } | null;
      } = { current: null };
      const ruled = !answering && hasWork
        ? await evaluateUnifiedDispatchRules(
            this.store,
            context,
            async (role, writes, githubWriteTier) => !await genericRefusal(this.store, context, role, writes, defaultTarget, githubWriteTier),
            { nowMs: this.now?.(), onDispatchAi: ctx => { dispatchAiHolder.current = ctx; } },
          )
        : null;
      const matchedDispatchAi = dispatchAiHolder.current;
      const decisionContext = matchedDispatchAi
        ? {
            ...context,
            facts: {
              ...context.facts,
              automation_rule: matchedDispatchAi,
              ...(matchedDispatchAi.instruction ? { instruction: matchedDispatchAi.instruction } : {}),
            },
          }
        : context;
      const staleUnblockedEmptyApproval = !answering && !ruled && !matchedDispatchAi
        && isEmptyApprovedPullRequestReview(event, context.facts as Record<string, any>)
        && !(context.facts as any)?.bot_review_blocking?.blocking;
      const needsLlm = !ruled && !staleUnblockedEmptyApproval
        && Boolean(answering || context.options.length || context.continuations.length);
      let decision: Decision;
      if (needsLlm) {
        if (!this.acquireLlmSlot(eventId)) {
          await returnDispatchClaim(this.store, eventId, lease);
          if (this.deferredLlmIds.size < MAX_DEFERRED_LLM_IDS) this.deferredLlmIds.add(eventId);
          return 'deferred_llm';
        }
        let llmContext = decisionContext;
        if (event.error || Number(event.attempts) > 1) {
          const recentFailures = await readFailuresSinceLastRetry(this.store, eventId);
          const degradeHint = shouldDegradeDispatchAttempt(recentFailures);
          if (degradeHint.degraded) {
            usedDegraded = true;
            llmContext = { ...decisionContext, degraded: degradeHint };
          }
        }
        decision = await this.decide(this.store, llmContext);
      } else {
        this.releaseLlmReservationToFastLane(eventId);
        decision = ruled
          ?? (staleUnblockedEmptyApproval
            ? {
                decision: 'ignore',
                option_ids: [],
                model: null,
                reason: '当前 head 的 Bot 阻塞评审已解除，无需再因空正文 APPROVED 触发复检。',
              }
            : {
                decision: 'ignore',
                option_ids: [],
                model: null,
                reason: context.unavailable.length
                  ? `没有可以新建的工作，也没有可续接的任务：${[...new Set(context.unavailable.map(work => work.reason))].join(' ')}`.slice(0, 1000)
                  : '没有可选的处理方式：相关工作已关闭，或可续接的任务已经结束。',
              });
      }
      const applied = await applyDecision(this.store, event, {
        ...decision,
        seen: decision.seen ?? context.continuations.map(option => option.id),
        configuration_seen: context.configuration && { manager: context.configuration.manager.revision, roles: context.configuration.roles.revision },
      }, lease);
      const linkedTaskId = applied.created[0] ?? applied.continued[0] ?? null;
      if (ruled && linkedTaskId) {
        await this.store.pg.sql`
          UPDATE project_event_trigger_runs
             SET task_id = ${linkedTaskId}
           WHERE dispatch_event_id = ${eventId}
             AND task_id IS NULL
        `.catch(() => {});
      }
      if (applied.created.length || applied.continued.length) this.onApplied();
      return 'done';
    } catch (error) {
      if (error instanceof InvalidDecision && error.code === 'dispatch_lease_lost') return 'done';
      if (error instanceof InvalidDecision && error.code === 'dispatch_context_changed') {
        await returnDispatchClaim(this.store, eventId, lease);
        return 'done';
      }
      const code = error instanceof TaskError || error instanceof InvalidDecision ? error.code : 'dispatch_runtime_failure';
      const detail = error instanceof TaskError ? String(error.detail ?? '') : String((error as Error)?.message ?? '');
      const errorState = error instanceof TaskError ? error.state : undefined;
      if (!(error instanceof TaskError || error instanceof InvalidDecision)) console.error(`[dispatch] event ${event.id}: ${detail}`);
      let unblocked = false;
      await this.store.pg.transaction(async sql => {
        const current = await readDispatchEvent(this.store, eventId, true);
        if (!current || !validDispatchLease(current, lease)) return;
        const cancelled = error instanceof TaskError && error.state === 'cancelled';
        const attempt = Number(current.attempts);
        const priorFailures = cancelled
          ? []
          : (await readFailuresSinceLastRetry(this.store, eventId)).filter(row => row.attempt !== attempt);
        const breaker = cancelled
          ? null
          : evaluatePoisonCircuitBreaker(priorFailures, { code, detail, errorState, degraded: usedDegraded });
        const circuitBroken = !cancelled && breaker?.trip === true;
        const stopDispatch = cancelled || circuitBroken;
        const next = stopDispatch ? 0 : Date.now() + backoff(attempt);
        const report = !stopDispatch && attempt % reportEvery === 0;
        const evidenceRef = 'dispatch_failures:' + event.id + ':' + attempt;
        const failure = traceClean({
          code,
          detail: detail.slice(0, 2000),
          ...(usedDegraded ? { degraded: true } : {}),
          ...(breaker ? { poison_tier: breaker.classification.tier } : {}),
          ...(cancelled ? { terminal: true } : {}),
          ...(circuitBroken && breaker
            ? {
                circuit_breaker: true,
                circuit_breaker_reason: breaker.classification.reason,
                consecutive_poison_failures: breaker.consecutivePoison,
                degraded_attempts: breaker.degradedAttempts,
              }
            : {}),
        });
        await sql`INSERT INTO dispatch_failures (event_id,attempt,created_at,error,next_run_at,report)
          VALUES (${event.id},${attempt},${new Date().toISOString()},${JSON.stringify(failure)},${next},${report ? 1 : 0})`;
        await sql`UPDATE dispatch_events SET state=${stopDispatch ? 'failed' : 'pending'},lease=NULL,lease_owner=NULL,lease_until=NULL,
          next_run_at=${next},error=${JSON.stringify({
            ...failure,
            attempts: attempt,
            evidence_ref: evidenceRef,
            ...(report ? { retry_report: true } : {}),
            ...(!stopDispatch && breaker?.nextAttemptDegraded ? { next_attempt_degraded: true } : {}),
          })}
          WHERE id=${event.id}`;
        if (report) this.store.audit('system', 'dispatch.retry_report', event.id, event.repository_id);
        if (circuitBroken) this.store.audit('system', 'dispatch.poison_skipped', event.id, event.repository_id);
        if (stopDispatch) {
          unblocked = true;
          // Only terminal non-retryable stops (`cancelled`) send final `declined` handoffs; a retryable
          // circuit break keeps external hook bindings (e.g. `release.observe`) intact so manual `/retry`
          // can still bind the created task cleanly.
          if (cancelled) {
            let hasHandoff = false;
            for (const option of dispatchPayloads(this.store, current).options(true)) {
              if (option.hook) {
                hasHandoff = true;
                await enqueueDispatchHandoff(this.store, `failure:${event.id}:${attempt}:${option.id}`, {
                  kind: 'declined', hook: option.hook, event: current, reason: code, ref: option.ref ?? null,
                });
              }
            }
            if (hasHandoff) {
              const prefix = `failure:${event.id}:${attempt}:`;
              await this.store.pg.afterCommit(() => resumeDispatchHandoffs(this.store, prefix));
            }
          }
          await this.store.notifications.notify('dispatch', 'retry');
        }
      });
      if (unblocked) this.markFastPassDirty(true);
      return 'done';
    }
  }
}

export async function retryEvent(store: Store, repositoryId: string, id: string): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const [previous] = await sql`SELECT attempts,error FROM dispatch_events WHERE id=${id} AND repository_id=${repositoryId}
      AND (state='failed' OR (state='pending' AND error IS NOT NULL AND next_run_at>0)) FOR UPDATE`;
    if (!previous) return false;
    const failure = previous.error ? JSON.parse(previous.error) : null;
    if (failure?.terminal === true || failure?.code === 'dispatch_cancelled') return false;
    const retry = randomId();
    await sql`INSERT INTO dispatch_retries(id,event_id,requested_at,previous_attempts,previous_error)
      VALUES (${retry},${id},${new Date().toISOString()},${previous.attempts},${previous.error})`;
    await sql`UPDATE dispatch_events SET state='pending',next_run_at=0,error=NULL WHERE id=${id}`;
    await store.notifications.notify('dispatch', 'retry');
    return true;
  });
}

/**
 * Operator-controlled escape hatch to skip an errored/stalled `pending` event or a lease-expired `dispatching` event,
 * marking it terminal `failed`, releasing any lease, running declined handoffs, auditing `dispatch.skip`,
 * and waking the dispatcher immediately so subsequent events on the same `thread_key` proceed.
 * Healthy freshly-queued `pending` events and actively running `dispatching` events with a live lease are rejected.
 */
export async function skipEvent(
  store: Store,
  repositoryId: string,
  id: string,
  reason?: string,
  actorId?: string,
): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const [current] = await sql<Row[]>`SELECT *,
        (lease_until > (extract(epoch FROM clock_timestamp()) * 1000)::bigint) AS lease_live,
        (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS db_now_ms
      FROM dispatch_events
      WHERE id=${id} AND repository_id=${repositoryId}
        AND state IN ('pending', 'dispatching') FOR UPDATE`;
    if (!current) return false;
    const nowMs = Number(current.db_now_ms ?? Date.now());
    const createdAtMs = Date.parse(String(current.created_at ?? ''));
    const isStalledOrErroredPending = current.state === 'pending' && (
      current.error != null
      || Number(current.attempts) > 0
      || Number(current.next_run_at) > 0
      || (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= DEFAULT_DISPATCH_BACKLOG_AGE_MS)
    );
    const isExpiredDispatching = current.state === 'dispatching' && current.lease_live !== true;
    if (!isStalledOrErroredPending && !isExpiredDispatching) return false;
    const nowIso = new Date().toISOString();
    const cleanReason = (typeof reason === 'string' && reason.trim() ? reason.trim() : '运维手动跳过阻塞分派事件').slice(0, 1000);
    let previousError: Record<string, any> | null = null;
    try { previousError = current.error ? JSON.parse(String(current.error)) : null; } catch { previousError = null; }
    const failure = traceClean({
      code: 'dispatch_skipped',
      detail: cleanReason,
      terminal: true,
      skipped: true,
      reason: cleanReason,
      previous_state: String(current.state),
      ...(actorId ? { skipped_by: actorId } : {}),
      skipped_at: nowIso,
      ...(typeof previousError?.code === 'string' ? { previous_error_code: previousError.code } : {}),
    });
    await sql`UPDATE dispatch_events
      SET state='failed', lease=NULL, lease_owner=NULL, lease_until=NULL, next_run_at=0,
          error=${JSON.stringify({ ...failure, attempts: Number(current.attempts) })}
      WHERE id=${id}`;
    let hasHandoff = false;
    for (const option of dispatchPayloads(store, current).options(true)) {
      if (option.hook) {
        hasHandoff = true;
        await enqueueDispatchHandoff(store, `skip:${id}:${option.id}`, {
          kind: 'declined', hook: option.hook, event: current, reason: 'dispatch_skipped', ref: option.ref ?? null,
        });
      }
    }
    store.audit(actorId ?? 'system', 'dispatch.skip', id, repositoryId);
    await store.notifications.notify('dispatch', 'retry');
    if (hasHandoff) {
      const prefix = `skip:${id}:`;
      await store.pg.afterCommit(() => resumeDispatchHandoffs(store, prefix));
    }
    await store.pg.afterCommit(() => wakeDispatch());
    return true;
  });
}

/**
 * Deterministic test-only rule decider for legacy fixtures (`test/fixtures/helpers.mjs`).
 * Production never uses it.
 */
export function ruleDecider(context: DispatchContext): Decision {
  if (isEmptyApprovedPullRequestReview(context.event, context.facts as Record<string, any>)
    && !(context.facts as any)?.bot_review_blocking?.blocking) {
    return { decision: 'ignore', option_ids: [], reason: 'rule: same-head bot blocking review already cleared', model: 'rule' };
  }
  const updates = ['issue.updated', 'pull_request.opened', 'pull_request.updated', 'pull_request.synchronize', 'issue.mention', 'pull_request.mention', 'issue.labeled', 'pull_request.labeled'];
  const defaults = context.options.filter(option => option.default);
  const reviews = defaults.filter(option => option.work.startsWith('review.')), others = defaults.filter(option => !option.work.startsWith('review.'));
  const reviewOnlyEvent = ['pull_request.opened', 'pull_request.synchronize'].includes(String(context.event.type));
  const joinable = context.continuations.filter(option =>
    isObjectContinuation(option)
    && (!['succeeded', 'cancelled'].includes(option.status) || context.defaultReviewOffered)
    && (!reviewOnlyEvent || continuationMatchesRequiredWrites(option, ['review'])),
  );
  if (updates.includes(String(context.event.type)) && joinable.length && !others.length) {
    return { decision: 'continue', option_ids: [joinable[0]!.id], reason: 'rule: update joins the review', model: 'rule' };
  }
  if (String(context.event.type) === 'review.published' && others.some(o => o.work === 'development.pr') && joinable.length) {
    return { decision: 'continue', option_ids: [joinable[0]!.id], reason: 'rule: continue existing bot PR task', model: 'rule' };
  }
  const chosen = [...others, ...(updates.includes(String(context.event.type)) && joinable.length ? [] : reviews)];
  const development = (context.facts as any)?.development;
  const label = development?.label ? { kind: 'label' as const, label: String(development.label), labeled_by: String(development.labeled_by ?? '') } : null;
  const developing = chosen.some(option => option.work === 'development.issue'), review = (context.facts as any)?.review ?? development?.review;
  const brief = developing ? { goal: String(review?.recommendation || review?.summary || 'Develop the change the Issue asks for').slice(0, 1500), criteria: ['The change the Issue asks for works and is tested'] } : null;
  return chosen.length
    ? { decision: 'create', option_ids: chosen.slice(0, 3).map(option => option.id), reason: 'rule: default work for this event', model: 'rule', basis: label, brief }
    : { decision: 'ignore', option_ids: [], reason: 'rule: no default work', model: 'rule' };
}

export const configureDispatch = (decider: ((context: DispatchContext) => Decision) | null) => decideImmediately(decider);
