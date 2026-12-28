import { claimDispatchEvent, readDispatchEvent, recoverDispatchClaims, returnDispatchClaim, validDispatchLease } from './repo.js';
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
  decideImmediately,
  onDispatchEvent,
  InvalidDecision,
  genericRefusal,
  isObjectContinuation,
  pruneFiltered,
  type Decision,
  type DispatchContext,
  resumeDispatchHandoffs,
} from './store.js';
import { evaluateUnifiedDispatchRules } from '../triggers/automation-rules.js';
import { managerDecision } from './manager.js';
import { isEmptyApprovedPullRequestReview } from '../review/blocking-state.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';

export type Decider = (store: Store, context: DispatchContext) => Promise<Decision>;
const reportEvery = 3;
const backoff = (attempts: number) => Math.min(5000 * 3 ** Math.max(0, attempts - 1), 10 * 60000);

/**
 * Decides pending events in the background, serialized per Object Manager `thread_key` (#1122).
 * Events on the same root Issue (and its bot PR) or standalone PR run one at a time in arrival order.
 */
export class Dispatcher {
  private readonly running = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private scheduled: ReturnType<typeof setImmediate> | undefined;
  private closing = false;
  private unpause: (() => void)[] = [];
  constructor(readonly store: Store, readonly decide: Decider = managerDecision, readonly onApplied: () => void = () => {}, readonly concurrency = 4, readonly now?: () => number) {}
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
    this.listener = this.store.notifications.listen('dispatch', () => { void this.tick(); })
      .catch(error => { console.error('[dispatch] could not subscribe to wake-ups:', error); return async () => {}; });
    onDispatchEvent(() => this.scheduleTick());
    // Safe shutdown (#1463): events stay pending while paused; a decision already running finishes (it changes nothing
    // until it is applied in one transaction) and is what the pause waits for.
    this.unpause = [safeShutdown.provide('dispatch', () => [...this.running.keys()].map(id => ({ kind: 'dispatch_event', id }))), safeShutdown.onResume(() => this.scheduleTick())];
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
    await Promise.allSettled([...this.running.values()]);
  }
  async idle() {
    await this.polling;
    return Promise.allSettled([...this.running.values()]);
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
    while (!this.closing && !safeShutdown.pausing && this.running.size < this.concurrency) {
      const pendingNowMs = this.now?.();
      const event = await claimDispatchEvent(this.store, [...this.running.keys()], pendingNowMs);
      if (!event) return;
      const work = this.run(event, String(event.lease))
        .catch(error => console.error('[dispatch] could not record failure:', error))
        .finally(() => {
          this.running.delete(event.id);
          // Yield to timers and I/O between events, so a large backlog cannot starve heartbeats or HTTP callbacks.
          this.scheduleTick();
        });
      this.running.set(event.id, work);
    }
  }

  private async run(event: Row, lease: string) {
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
            { onDispatchAi: ctx => { dispatchAiHolder.current = ctx; } },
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
      const decision: Decision = ruled
        ?? (staleUnblockedEmptyApproval
          ? {
              decision: 'ignore',
              option_ids: [],
              model: null,
              reason: '当前 head 的 Bot 阻塞评审已解除，无需再因空正文 APPROVED 触发复检。',
            }
          : (answering || (context.options.length || context.continuations.length)
              ? await this.decide(this.store, decisionContext)
              : {
                  decision: 'ignore',
                  option_ids: [],
                  model: null,
                  reason: context.unavailable.length
                    ? `没有可以新建的工作，也没有可续接的任务：${[...new Set(context.unavailable.map(work => work.reason))].join(' ')}`.slice(0, 1000)
                    : '没有可选的处理方式：相关工作已关闭，或可续接的任务已经结束。',
                }));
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
           WHERE dispatch_event_id = ${String(event.id)}
             AND task_id IS NULL
        `.catch(() => {});
      }
      if (applied.created.length || applied.continued.length) this.onApplied();
    } catch (error) {
      if (error instanceof InvalidDecision && error.code === 'dispatch_lease_lost') return;
      if (error instanceof InvalidDecision && error.code === 'dispatch_context_changed') {
        await returnDispatchClaim(this.store, String(event.id), lease);
        return;
      }
      const code = error instanceof TaskError || error instanceof InvalidDecision ? error.code : 'dispatch_runtime_failure';
      const detail = error instanceof TaskError ? String(error.detail ?? '') : String((error as Error)?.message ?? '');
      if (!(error instanceof TaskError || error instanceof InvalidDecision)) console.error(`[dispatch] event ${event.id}: ${detail}`);
      await this.store.pg.transaction(async sql => {
        const current = await readDispatchEvent(this.store, String(event.id), true);
        if (!current || !validDispatchLease(current, lease)) return;
        const terminal = error instanceof TaskError && error.state === 'cancelled';
        const attempt = Number(current.attempts), next = Date.now() + backoff(attempt), report = !terminal && attempt % reportEvery === 0;
        const evidenceRef = 'dispatch_failures:' + event.id + ':' + attempt;
        const failure = traceClean({ code, detail: detail.slice(0, 2000), ...(terminal ? { terminal: true } : {}) });
        await sql`INSERT INTO dispatch_failures (event_id,attempt,created_at,error,next_run_at,report)
          VALUES (${event.id},${attempt},${new Date().toISOString()},${JSON.stringify(failure)},${next},${report ? 1 : 0})`;
        await sql`UPDATE dispatch_events SET state=${terminal ? 'failed' : 'pending'},lease=NULL,lease_owner=NULL,lease_until=NULL,
          next_run_at=${next},error=${JSON.stringify({ ...failure, attempts: attempt, evidence_ref: evidenceRef, ...(report ? { retry_report: true } : {}) })}
          WHERE id=${event.id}`;
        if (report) this.store.audit('system', 'dispatch.retry_report', event.id, event.repository_id);
        if (terminal) {
          for (const option of dispatchPayloads(this.store, current).options(true)) {
            if (option.hook) await enqueueDispatchHandoff(this.store, `failure:${event.id}:${attempt}:${option.id}`, {
              kind: 'declined', hook: option.hook, event: current, reason: code, ref: option.ref ?? null,
            });
          }
        }
      });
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
    await store.notifications.notify('dispatch');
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
