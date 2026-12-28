import type { Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { authorize, resolvePrincipalActor } from '../identity/authorization.js';
import { digest, fail, HttpError, randomId, type Json } from '../core/security.js';
import { scheduleGateOpen } from '../dispatch/schedule.js';
import { ChannelRateLimitError } from '../channels/feishu.js';
import { parameterHash } from '../management/service.js';
import { ScheduleService, reasonOf } from './service.js';
import { nextTime, quietUntil } from './time.js';
import { categoryOf, concurrencyAvailable, notificationSlot, releaseNotificationSlot, lockScopes, reserve, budgetScopes, terminalRunStates, tryLockScopes } from './budget.js';
import { decideDeferredDelivery, profileUnavailableBackoff, type DeliveryPolicyDecision } from '../identity/profile/delivery.js';
import { nextAllowedTime } from '../identity/profile/quiet-hours.js';
import type { ControlledTrigger, Plan, SubscriptionSpec } from './types.js';
import { channelGet } from '../channels/repo.js';
import {
  acquirePlatformEventFeedHorizon,
  advanceEventFeedCursor,
  computeScriptDigest,
  computeScriptErrorFingerprint,
  evaluateFilterScript,
  evaluatePersonalEventMatch,
  fromChannelEventItem,
  isPersonalMatcherActive,
  notificationSubscriptionConsumerId,
  readEventFeedCursor,
  recordAndEvaluateScriptErrorEscalation,
  type EventFilterDecision,
  type EventFilterResult,
  type PersonalMatchReason,
} from '../events/index.js';
import { localDayKey, matchEventFilters } from '../channels/event-filter.js';
import { processPendingTaskChannelEvents, readEventFeedRow } from '../channels/event-ingest.js';
import type { ChannelEventSubscriptionSpec, ChannelEventType } from '../channels/event-catalog.js';
import { buildDirectNotificationCardContent, renderDirectTemplatePayload, type DirectTemplateEventEntry } from './direct-template.js';

export interface NotificationTransport {
  send(row: Row, guard: () => Promise<void>): Promise<string>;
  reconcile?(row: Row, guard: () => Promise<void>): Promise<string | null>;
}
/** The timer only wakes a durable queue. Every due time, claim, cursor and attempt lives in PostgreSQL. */
/** A project's repository name, for the text of its notifications. */
async function repositoryName(sql: Queryable, project: string): Promise<string> {
  return String((await sql`SELECT full_name FROM repositories WHERE id=${project}`)[0]?.full_name ?? project);
}

export class Scheduler {
  readonly worker = randomId();
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stopped = false;
  constructor(readonly service: ScheduleService, readonly transport?: NotificationTransport) {}
  get store() { return this.service.store; }
  start(): void { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 1000); this.timer.unref(); }
  async close(): Promise<void> { this.stopped = true; clearInterval(this.timer); await this.active; }
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.active) return this.active;
    return this.store.pg.outside(() => {
      this.active = this.work().finally(() => { this.active = undefined; });
      return this.active;
    });
  }
  private async work(): Promise<void> {
    const now = this.service.clock();
    // Single non-transactional probe avoids 4 empty BEGIN/COMMIT transactions and advisory locks per idle second.
    const [probe] = await this.store.pg.sql<{
      active_runs: boolean; active_schedules: boolean; active_subs: boolean; due_occ: boolean; due_notif: boolean;
    }[]>`SELECT
      EXISTS(SELECT 1 FROM schedule_business_runs WHERE state NOT IN ${this.store.pg.sql.unsafe(terminalRunStates)}) AS active_runs,
      EXISTS(SELECT 1 FROM schedules WHERE state='active') AS active_schedules,
      (EXISTS(SELECT 1 FROM channel_event_subscriptions WHERE state='active' AND delivery_mode='direct_template')
        OR EXISTS(SELECT 1 FROM notification_subscriptions n WHERE n.state='active'
          AND NOT EXISTS(SELECT 1 FROM channel_event_subscriptions c WHERE c.id=n.id)
          AND NOT EXISTS(SELECT 1 FROM notification_subscription_migrations m WHERE m.subscription_id=n.id))) AS active_subs,
      EXISTS(SELECT 1 FROM schedule_occurrences WHERE (state IN ('pending','retry') AND next_attempt<=${now}) OR (state='running' AND lease_until<=${now})) AS due_occ,
      EXISTS(SELECT 1 FROM notification_outbox WHERE (state IN ('pending','retry') AND GREATEST(next_attempt, profile_deferred_until, policy_deferred_until)<=${now}) OR (state='sending' AND lease_until<=${now})) AS due_notif`;
    const activeRuns = !!probe?.active_runs, activeSchedules = !!probe?.active_schedules, activeSubs = !!probe?.active_subs;
    if (activeRuns || activeSchedules) await this.produce(activeRuns, activeSchedules);
    if (activeSubs) await this.fanout({ waitForWriters: false });
    let dispatched = false;
    if (probe?.due_occ || activeSchedules) {
      for (let i = 0; i < 20 && !this.stopped; i++) { const claim = await this.claimOccurrence(); if (!claim) break; dispatched = true; await this.dispatch(claim); }
    }
    if (probe?.due_notif || activeSubs || activeRuns || activeSchedules || dispatched) {
      for (let i = 0; i < 20 && !this.stopped; i++) { const claim = await this.claimNotification(); if (!claim) break; await this.send(claim); }
    }
  }
  /**
   * Ends business runs past their runtime budget, then makes the due occurrence of each active plan and moves its due
   * time. A plan another control plane is producing (its row locked) is left to that one; the occurrence's logical key is
   * unique besides, so a replayed tick never makes a second one.
   */
  async produce(checkRuns = true, checkSchedules = true): Promise<void> {
    const now = this.service.clock();
    if (checkRuns) {
      await this.store.pg.transaction(async sql => {
        for (const row of await sql`SELECT o.* FROM schedule_occurrences o JOIN schedule_business_runs b ON b.occurrence_id=o.id
            WHERE b.state NOT IN ${sql.unsafe(terminalRunStates)} FOR UPDATE OF o SKIP LOCKED`) {
          const plan = JSON.parse(row.snapshot).plan as Plan;
          if (now - row.started_at >= Math.min(...(await budgetScopes(sql, row, plan)).map(s => s.limits.runtime_ms))) {
            await sql`UPDATE schedule_business_runs SET state='budget_exhausted' WHERE occurrence_id=${row.id}`;
            await this.finishOccurrence(sql, row, 'budget_exhausted', 'runtime_budget_exhausted');
          }
        }
      });
    }
    if (!checkSchedules) return;
    // Check active plans even before their next due time so revocation is observable promptly; one plan per transaction.
    // What each plan's project allows is read once for all of them; a plan's own transaction then holds its row.
    const active = await this.store.pg.sql`SELECT id,project_id FROM schedules WHERE state='active' ORDER BY next_at,id`;
    const scopes = await this.service.executionScopes(active.map(row => String(row.project_id)));
    for (const { id } of active) {
      if (this.stopped) return;
      await this.store.pg.transaction(async sql => {
        const [row] = await sql`SELECT * FROM schedules WHERE id=${id} AND state='active' FOR UPDATE SKIP LOCKED`;
        if (!row) return;
        const plan = JSON.parse(row.spec) as Plan;
        try {
          this.service.actor(row, plan);
          // A plan whose project changed since the list was read is checked on its own.
          const denied = scopes.has(String(row.project_id)) ? scopes.get(String(row.project_id)) : (await this.service.executionScopes([row.project_id], sql)).get(String(row.project_id));
          if (denied) fail(403, denied);
        } catch (error) { await this.service.pause(sql, row, reasonOf(error)); return; }
        if (row.next_at === null) {
          await sql`UPDATE schedules SET state='expired',reason='validity_ended',revision=revision+1 WHERE id=${row.id}`;
          return;
        }
        if (row.next_at > now) return;
        const late = now - row.next_at, missed = late > plan.grace_ms || plan.misfire === 'skip' && late >= 60000;
        const overlap = !missed && plan.workflow === 'manager.check' && await this.service.busyManagerCheck(sql, row.id, row.project_id);
        await this.service.occurrence(sql, row, 'time:' + row.next_at, row.next_at, 'timer', missed || overlap ? 'skipped' : 'pending', missed ? 'misfire' : overlap ? 'overlap' : undefined);
        // One due cursor per tick, then jump to the future. Never enumerate an unbounded history.
        await sql`UPDATE schedules SET next_at=${nextTime(plan, now)},updated_at=${now} WHERE id=${row.id}`;
      });
    }
  }
  /**
   * Claims the next due occurrence with a lease. Rows another worker is claiming are skipped (SKIP LOCKED); a scope whose
   * budget lock another claim holds is tried again on a later tick, so a claim never waits while it holds others.
   */
  async claimOccurrence(): Promise<Row | null> {
    const now = this.service.clock();
    return this.store.pg.transaction(async sql => {
      const due = await sql`SELECT * FROM schedule_occurrences WHERE (state IN ('pending','retry') AND next_attempt<=${now}) OR (state='running' AND lease_until<=${now})
          ORDER BY logical_at,id LIMIT 100 FOR UPDATE SKIP LOCKED`;
      const scopes = await this.service.executionScopes(due.map(row => String(row.project_id)), sql);
      for (const row of due) {
        const plan = JSON.parse(row.snapshot).plan as Plan;
        const [schedule] = await sql`SELECT * FROM schedules WHERE id=${row.schedule_id}`;
        if (!schedule || schedule.state !== 'active') { await this.finishOccurrence(sql, row, 'blocked', 'schedule_not_active'); continue; }
        try {
          this.service.actor({ ...schedule, grant_snapshot: JSON.stringify(JSON.parse(row.authorization).grant_snapshot) }, plan);
          const denied = scopes.get(String(row.project_id)); if (denied) fail(403, denied);
        }
        catch (error) { await this.service.pause(sql, schedule, reasonOf(error)); await this.finishOccurrence(sql, row, 'blocked', reasonOf(error)); continue; }
        const limits = await budgetScopes(sql, row, plan), runtime = Math.min(...limits.map(s => s.limits.runtime_ms)), maxRetries = Math.min(...limits.map(s => s.limits.retries));
        if (row.started_at !== null && now - row.started_at >= runtime) { await this.finishOccurrence(sql, row, 'budget_exhausted', 'runtime_budget_exhausted'); continue; }
        if (row.attempts >= maxRetries + 1) { await this.finishOccurrence(sql, row, 'dead', 'retry_budget_exhausted'); continue; }
        // An expired claim still consumes a slot until this transaction reclaims it.
        if (row.state !== 'running' && (!await tryLockScopes(sql, limits) || !await concurrencyAvailable(sql, limits, plan))) continue;
        const lease = this.worker + ':' + randomId();
        const [claimed] = await sql`UPDATE schedule_occurrences SET state='running',lease=${lease},lease_until=${now + Math.min(30000, runtime)},attempts=attempts+1,
          started_at=coalesce(started_at,${now}) WHERE id=${row.id} RETURNING *`;
        return claimed!;
      }
      return null;
    });
  }
  async dispatch(claim: Row): Promise<void> {
    // The handler's step after commit runs only once its run is committed.
    let pending: (() => Promise<void>) | undefined, committed: (() => Promise<void>) | undefined;
    try {
      await this.store.pg.transaction(async sql => {
        const [row] = await sql`SELECT * FROM schedule_occurrences WHERE id=${claim.id} AND lease=${claim.lease} AND state='running' AND lease_until>${this.service.clock()} FOR UPDATE`;
        if (!row) return;
        const snapshot = JSON.parse(row.snapshot), plan = snapshot.plan as Plan;
        // The plan's row is held until this commits, so it cannot be paused or deleted halfway; the guard reads it as held.
        // Locked for update, not share: a check that succeeds records the plan's last success.
        const [schedule] = await sql`SELECT * FROM schedules WHERE id=${row.schedule_id} FOR UPDATE`;
        const runtime = Math.min(...(await budgetScopes(sql, row, plan)).map(s => s.limits.runtime_ms));
        const guard = () => {
          if (schedule?.state !== 'active') fail(403, 'schedule_not_active');
          this.service.actor({ ...schedule, grant_snapshot: JSON.stringify(JSON.parse(row.authorization).grant_snapshot) }, plan);
          if (this.service.clock() - row.started_at >= runtime) fail(409, 'runtime_budget_exhausted');
        };
        // The guard is synchronous (handlers call it as they go); what the project allows is read here, before the
        // handler, and again after it, before its run is recorded.
        guard(); const actor = this.service.actor(schedule!, plan); await this.service.executionScope(row.project_id, sql);
        const [existing] = await sql`SELECT * FROM schedule_business_runs WHERE occurrence_id=${row.id}`;
        if (existing) { await this.finishOccurrence(sql, row, ['queued', 'running'].includes(existing.state) ? 'dispatched' : existing.state, null, JSON.parse(existing.result ?? '{}')); return; }
        // A project plan only hands its occurrence to a registered handler; its results stay in the project, never in a chat (#1027).
        const handler = this.service.handlers.get(plan.workflow)!;
        if (!await scheduleGateOpen(this.store, row.project_id, plan.workflow)) fail(403, 'schedule_workflow_gate_closed');
        authorize(actor, handler.capability, { project_id: row.project_id });
        await reserve(sql, row, plan, this.service.clock(), 'runs');
        const trigger: ControlledTrigger = { schedule_id: String(row.schedule_id), occurrence_id: row.id, run_id: row.run_id, project_id: row.project_id, tenant_id: row.tenant_id,
          workflow: plan.workflow, parameters: plan.parameters, logical_at: row.logical_at, source: row.source,
          authorization_revision: actor.authorization_revision, config: snapshot.config };
        // The handler records its business run in this transaction (the Manager check its dispatch event).
        const { committed: after, ...dispatched } = await handler.dispatch(trigger, actor, guard); pending = after;
        if (dispatched.run_id !== row.run_id || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(dispatched.state)) fail(500, 'trigger_requires_transactional_dispatch');
        // Persist the downstream run identifier; a dispatched business run is not a completed workflow.
        const result: Json = { ...dispatched, business_state: dispatched.state };
        guard(); await this.service.executionScope(row.project_id, sql);
        if (plan.workflow === 'manager.check' && String(result.business_state) !== 'cancelled') {
          await this.service.supersedeStalledManagerCheckTasks(sql, String(row.schedule_id), String(row.project_id), String(row.id));
        }
        await sql`INSERT INTO schedule_business_runs VALUES(${row.run_id},${row.id},${plan.workflow},${categoryOf(plan)},${String(result.business_state)},${JSON.stringify(result)},${this.service.clock()})`;
        const state = ['queued', 'running'].includes(String(result.business_state)) ? 'dispatched' : String(result.business_state);
        await this.finishOccurrence(sql, row, state, null, { ...result, scheduler_run_id: row.run_id });
        if (state === 'succeeded') { await sql`UPDATE schedules SET last_success=${this.service.clock()} WHERE id=${schedule!.id}`; }
      });
      committed = pending;
    } catch (error) {
      await this.store.pg.transaction(async sql => {
        const [row] = await sql`SELECT * FROM schedule_occurrences WHERE id=${claim.id} AND lease=${claim.lease} AND state='running' FOR UPDATE`;
        if (!row) return;
        const reason = reasonOf(error), exhausted = ['schedule_budget_exhausted', 'runtime_budget_exhausted'].includes(reason);
        const retry = !(error instanceof HttpError) || error.status >= 500;
        await this.finishOccurrence(sql, row, exhausted ? 'budget_exhausted' : retry ? 'retry' : 'blocked', reason);
        if (retry) await sql`UPDATE schedule_occurrences SET next_attempt=${this.service.clock() + Math.min(3600000, 1000 * 2 ** row.attempts)} WHERE id=${row.id}`;
      });
    }
    // The occurrence is already settled; a failure here is the business service's to report (its event stays pending).
    await committed?.().catch(error => console.error('[schedules] after dispatch:', error));
  }
  private async finishOccurrence(sql: Queryable, row: Row, state: string, reason?: string | null, result?: Json): Promise<void> {
    await sql`UPDATE schedule_occurrences SET state=${state},reason=${reason ?? null},result=${result ? JSON.stringify(result) : row.result ?? null},finished_at=${this.service.clock()},
      lease=NULL,lease_until=0 WHERE id=${row.id}`;
    await this.service.audit(sql, { ...row, actor_id: JSON.parse(row.authorization).actor_id, creator_id: JSON.parse(row.authorization).initiator }, 'occurrence.' + state, null, row.source,
      { occurrence_id: row.id, run_id: row.run_id, reason, attempt: row.attempts });
  }
  async enqueue(sql: Queryable, input: Row): Promise<string> {
    const id = 'msg_' + parameterHash(input.logical_key);
    await sql`INSERT INTO notification_outbox(id,tenant_id,project_id,destination_id,schedule_id,occurrence_id,subscription_id,subscription_revision,
      actor_id,"authorization",logical_key,incident,parent_id,payload,state,next_attempt,created_at,profile_recipient_id,profile_deferred_until,policy_deferred_until,delivery_class)
      VALUES(${id},${input.tenant_id},${input.project_id},${input.destination_id},
      ${input.schedule_id ?? null},${input.occurrence_id ?? null},${input.subscription_id ?? null},${input.subscription_revision ?? null},${input.actor_id},${input.authorization},
      ${input.logical_key},${input.incident},${input.parent_id ?? null},${JSON.stringify(input.payload)},'pending',${input.next_attempt},${this.service.clock()},
      ${input.profile_recipient_id ?? null},0,${input.policy_deferred_until ?? 0},${input.delivery_class ?? 'legacy_unknown'}) ON CONFLICT DO NOTHING`;
    return id;
  }
  /**
   * Fans out unified `channel_event_feed` events for active `direct_template` subscriptions (0 LLM, QuickJS
   * `filter_script` strictly outside PostgreSQL row locks) plus any unmigrated legacy `notification_subscriptions`.
   * Uses non-blocking `pg_try_advisory_xact_lock` horizon acquisition so concurrent writers are never stalled.
   */
  async fanout(options: { waitForWriters?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    const now = this.service.clock();

    // Enrich any queued task events if a direct_template subscription listens for task.needs_human / task.completed.
    const unifiedActive = await this.store.pg.sql`SELECT * FROM channel_event_subscriptions
      WHERE state='active' AND delivery_mode='direct_template' ORDER BY created_at ASC, id ASC`;
    if (unifiedActive.some(sub => {
      const ev = String(sub.events ?? '');
      return ev.includes('task.needs_human') || ev.includes('task.completed');
    })) {
      await processPendingTaskChannelEvents(this.store, { origin: this.service.channels.options.origin, nowMs: now });
    }

    const horizon = await acquirePlatformEventFeedHorizon(this.store, {
      waitForWriters: options.waitForWriters ?? true,
      isStopped: () => this.stopped,
    });
    if (horizon === null) return;

    // 1. Unified `channel_event_subscriptions` (`delivery_mode = 'direct_template'`).
    for (const sub of unifiedActive) {
      if (this.stopped) return;
      await this.fanoutUnifiedDirectSubscription(sub, horizon, now);
    }

    // 2. Legacy unmigrated `notification_subscriptions` fallback (Slice 3A rollback / rolling-upgrade safety).
    const legacyActive = await this.store.pg.sql`SELECT id FROM notification_subscriptions n
      WHERE n.state='active'
        AND NOT EXISTS (SELECT 1 FROM channel_event_subscriptions c WHERE c.id = n.id)
        AND NOT EXISTS (SELECT 1 FROM notification_subscription_migrations m WHERE m.subscription_id = n.id)`;
    for (const sub of legacyActive) {
      if (this.stopped) return;
      await this.store.pg.transaction(async sql => {
        const [current] = await sql`SELECT * FROM notification_subscriptions WHERE id=${sub.id} AND state='active' FOR UPDATE SKIP LOCKED`;
        if (!current) return;
        let spec: SubscriptionSpec;
        let authorization: Json, destination: { event: { connector_id: string; chat_type: string }; profileRecipientId: string | null };
        try {
          spec = JSON.parse(String(current.spec)) as SubscriptionSpec;
          if (!spec || typeof spec !== 'object' || !Array.isArray(spec.events)) fail(400, 'invalid_subscription_spec');
          await this.service.executionScope(current.project_id, sql);
          destination = await this.service.destination(spec.destination_id, current.project_id);
          const actor = resolvePrincipalActor(this.store, current.principal_id, current.tenant_id, current.project_id, 'service');
          authorize(actor, 'schedules.manage', { project_id: current.project_id });
          authorize(actor, 'tasks.read', { project_id: current.project_id });
          authorization = { initiator: current.principal_id, actor_id: actor.principal_id, authorization_revision: actor.authorization_revision, subscription_revision: current.revision };
        } catch (error) {
          await sql`UPDATE notification_subscriptions SET state='paused',reason=${reasonOf(error)},revision=revision+1 WHERE id=${current.id}`;
          return;
        }
        const deliveryClass = destination.event.chat_type === 'group' ? 'group' : destination.profileRecipientId ? 'async_personal' : 'interactive';
        const consumerId = notificationSubscriptionConsumerId(String(current.id));
        const savedCursor = await readEventFeedCursor(sql, consumerId, { forUpdate: true });
        const initialCursor = savedCursor.found ? savedCursor.sequence : Number(current.event_cursor ?? 0);
        let cursor = initialCursor;
        let batches = 0;
        while (cursor < horizon && batches < 20) {
          batches++;
          const rows = await sql`SELECT id, event_key, project_id, event_type, incident, payload, created_at
            FROM channel_event_feed
            WHERE project_id=${current.project_id} AND id>${cursor} AND id<=${horizon}
            ORDER BY id ASC LIMIT 500`;
          for (const event of rows) {
            const eventType = String(event.event_type);
            const eventId = Number(event.id);
            const createdAt = Number(event.created_at);
            if (spec.events.includes(eventType)) {
              const incident = String(event.incident ?? event.event_key);
              const [original] = await sql`SELECT * FROM notification_outbox WHERE subscription_id=${current.id} AND incident=${incident} ORDER BY created_at,id LIMIT 1`;
              if (eventType !== 'ci.recovered' || original) {
                const key = `sub:${current.id}:${current.revision}:${incident}:${spec.aggregate_ms ? Math.floor(createdAt / Math.max(1, spec.aggregate_ms)) : 'incident'}:${eventType === 'ci.recovered' ? 'recovery' : 'failure'}`;
                const [pending] = await sql`SELECT * FROM notification_outbox WHERE logical_key=${key}`;
                const previous = pending ? JSON.parse(pending.payload) : { events: [], text: '' };
                const events = [...previous.events, { sequence: eventId, type: eventType, evidence: JSON.parse(String(event.payload)), at: createdAt }];
                const repo = await repositoryName(sql, current.project_id);
                const payload = renderDirectTemplatePayload({
                  repo,
                  projectId: String(current.project_id),
                  subscriptionId: String(current.id),
                  subscriptionName: spec.name,
                  eventType,
                  incident,
                  timezone: spec.timezone,
                  origin: this.service.channels.options.origin ?? '',
                  events,
                });
                if (pending && ['pending', 'retry'].includes(pending.state)) await sql`UPDATE notification_outbox SET payload=${JSON.stringify(payload)} WHERE id=${pending.id}`;
                else if (!pending) {
                  const baseAt = Math.max(now, createdAt + spec.aggregate_ms), policyUntil = quietUntil(spec, baseAt);
                  await this.enqueue(sql, { tenant_id: current.tenant_id, project_id: current.project_id, destination_id: spec.destination_id, subscription_id: current.id,
                    subscription_revision: current.revision, actor_id: current.principal_id, authorization: JSON.stringify(authorization),
                    logical_key: key, incident, parent_id: original?.id, payload,
                    next_attempt: baseAt, delivery_class: deliveryClass, profile_recipient_id: deliveryClass === 'async_personal' ? destination.profileRecipientId : null,
                    policy_deferred_until: policyUntil > baseAt ? policyUntil : 0 });
                }
              }
            }
            cursor = eventId;
          }
          if (rows.length < 500) {
            cursor = horizon;
            break;
          }
        }
        if (!savedCursor.found || cursor !== initialCursor || cursor !== Number(current.event_cursor ?? 0)) {
          await advanceEventFeedCursor(sql, consumerId, cursor, now);
          await sql`UPDATE notification_subscriptions SET event_cursor=${cursor} WHERE id=${current.id}`;
        }
      });
    }
  }

  private async fanoutUnifiedDirectSubscription(sub: Row, horizon: number, now: number): Promise<void> {
    const subId = String(sub.id);
    const spec: ChannelEventSubscriptionSpec = this.service.channels.eventSubscriptions.parseSpec(sub);
    const isAllAccessible = sub.kind === 'personal' && spec.project_scope === 'all_accessible';
    if ((!isAllAccessible && !spec.projects.length) || !spec.events.length) {
      await this.store.pg.sql`UPDATE channel_event_subscriptions SET state='paused', reason='authority_revoked', revision=revision+1, updated_at=${now}
        WHERE id=${subId} AND state='active' AND revision=${Number(sub.revision)}`;
      return;
    }

    const consumerId = notificationSubscriptionConsumerId(subId);
    const initialSaved = await readEventFeedCursor(this.store.pg.sql, consumerId);
    let cursor = initialSaved.sequence;
    const destinationId = isAllAccessible
      ? ('chat:' + String(sub.chat_id))
      : (sub.destination_id ? String(sub.destination_id) : ('chat:' + String(sub.chat_id)));
    const fallbackOwner = sub.owner_id ? String(sub.owner_id) : String(sub.created_by);

    // For `all_accessible` personal subscriptions, verify the private chat + owner Feishu binding is still live
    // and dynamically resolve all accessible projects inside this Feishu app connector's allowed tenant scope.
    const resolveAllAccessibleChatAndProjects = async (): Promise<{ chat: Row; projectIds: string[] }> => {
      const chat = await this.service.channels.employees.chat(String(sub.chat_id));
      if (chat.chat_type !== 'p2p') fail(403, 'channel_event_personal_scope_p2p_only');
      await this.service.channels.schedules.owner(chat, fallbackOwner);
      const projectIds = this.service.channels.eventSubscriptions.resolveAccessibleProjectIds(chat, fallbackOwner, 'service');
      return { chat, projectIds };
    };

    let candidateProjects: string[] = spec.projects;
    if (isAllAccessible) {
      try {
        const resolved = await resolveAllAccessibleChatAndProjects();
        candidateProjects = resolved.projectIds;
      } catch (error) {
        const denial = reasonOf(error);
        await this.store.pg.sql`UPDATE channel_event_subscriptions SET state='paused', reason=${denial}, revision=revision+1, updated_at=${now}
          WHERE id=${subId} AND state='active' AND revision=${Number(sub.revision)}`;
        return;
      }
    }

    // Helper verifying live project execution scope + chat/destination authority inside the commit transaction.
    const resolveAuthorizedProjects = async (sql: Queryable, projectsToCheck: readonly string[]) => {
      const scopes = await this.service.executionScopes(projectsToCheck, sql);
      const authorized = new Map<string, {
        tenantId: string;
        deliveryClass: string;
        profileRecipientId: string | null;
        authorization: Json;
      }>();
      let lastDenial = 'authority_revoked';
      for (const projectId of projectsToCheck) {
        const denied = scopes.get(projectId);
        if (denied) { lastDenial = denied; continue; }
        const projectInfo = this.store.directory.project(projectId);
        if (!projectInfo) { lastDenial = 'schedule_destination_project_mismatch'; continue; }
        try {
          const dest = await this.service.resolveDeliveryDestination(destinationId, projectId, fallbackOwner);
          let actorId = fallbackOwner;
          let authRev = 0;
          if (sub.kind === 'personal') {
            const actor = resolvePrincipalActor(this.store, fallbackOwner, projectInfo.tenant_id, projectId, 'service');
            authorize(actor, 'tasks.read', { project_id: projectId });
            actorId = actor.principal_id;
            authRev = actor.authorization_revision;
          } else {
            const binding = await this.service.channels.serviceBindings.active(String(sub.chat_id));
            actorId = binding?.principal_id ? String(binding.principal_id) : String(sub.created_by);
            authRev = Number(binding?.revision ?? 0);
          }
          const deliveryClass = dest.event.chat_type === 'group'
            ? 'group'
            : dest.profileRecipientId ? 'async_personal' : 'interactive';
          authorized.set(projectId, {
            tenantId: String(projectInfo.tenant_id),
            deliveryClass,
            profileRecipientId: deliveryClass === 'async_personal' ? dest.profileRecipientId : null,
            authorization: {
              initiator: String(sub.created_by),
              actor_id: actorId,
              authorization_revision: authRev,
              subscription_revision: Number(sub.revision),
            },
          });
        } catch (error) {
          lastDenial = reasonOf(error);
        }
      }
      return { authorized, lastDenial };
    };

    // Even when no new events arrived (or an `all_accessible` owner currently has 0 accessible repos), verify
    // live authority so revoked chats/subscriptions pause promptly and cursors advance without replaying stale history.
    if (cursor >= horizon || (isAllAccessible && candidateProjects.length === 0)) {
      await this.store.pg.transaction(async sql => {
        const [current] = await sql`SELECT * FROM channel_event_subscriptions
          WHERE id=${subId} AND state='active' AND delivery_mode='direct_template' FOR UPDATE SKIP LOCKED`;
        if (!current || Number(current.revision) !== Number(sub.revision)) return;
        if (isAllAccessible) {
          try {
            await resolveAllAccessibleChatAndProjects();
          } catch (error) {
            await sql`UPDATE channel_event_subscriptions SET state='paused', reason=${reasonOf(error)}, revision=revision+1, updated_at=${now} WHERE id=${subId}`;
            return;
          }
          if (!initialSaved.found || cursor < horizon) {
            await advanceEventFeedCursor(sql, consumerId, horizon, now);
          }
          return;
        }
        const { authorized, lastDenial } = await resolveAuthorizedProjects(sql, candidateProjects);
        if (authorized.size === 0) {
          await sql`UPDATE channel_event_subscriptions SET state='paused', reason=${lastDenial}, revision=revision+1, updated_at=${now} WHERE id=${subId}`;
        } else if (!initialSaved.found) {
          await advanceEventFeedCursor(sql, consumerId, horizon, now);
        }
      });
      return;
    }

    const usePersonalMatcher = sub.kind === 'personal' && isPersonalMatcherActive(spec.personal_filters);
    let batches = 0;
    while (cursor < horizon && batches < 20 && !this.stopped) {
      batches++;
      const rows = candidateProjects.length === 1
        ? await this.store.pg.sql`SELECT id, event_key, project_id, event_type, dedup_key, incident, payload, created_at
            FROM channel_event_feed
            WHERE project_id = ${candidateProjects[0]!} AND id > ${cursor} AND id <= ${horizon}
            ORDER BY id ASC LIMIT 500`
        : await this.store.pg.sql`SELECT id, event_key, project_id, event_type, dedup_key, incident, payload, created_at
            FROM channel_event_feed
            WHERE project_id = ANY(${candidateProjects}::text[]) AND id > ${cursor} AND id <= ${horizon}
            ORDER BY id ASC LIMIT 500`;

      type PreparedEvent = {
        eventId: number;
        eventKey: string;
        projectId: string;
        eventType: string;
        incident: string;
        createdAt: number;
        payload: Json;
        matchReasons: PersonalMatchReason[];
        scriptDecision: EventFilterDecision | null;
        scriptReason: string | null;
        scriptTags: string[];
        scriptErrorCode: string | null;
        scriptErrorLine: number | null;
      };
      const prepared: PreparedEvent[] = [];
      const circuitAlerts: Array<{ day: number; res: EventFilterResult }> = [];
      const scriptDigest = spec.filter_script ? computeScriptDigest(spec.filter_script) : null;

      // Evaluate Stage 1 filters + personal_filters + QuickJS WASM `filter_script` strictly OUTSIDE any PostgreSQL lock/transaction.
      for (const raw of rows) {
        const parsed = readEventFeedRow(raw);
        if (!spec.events.includes(parsed.event_type as ChannelEventType)) continue;

        let matchReasons: PersonalMatchReason[] = [];
        let scriptRes: EventFilterResult | null = null;

        if (usePersonalMatcher) {
          const personalRes = await evaluatePersonalEventMatch(
            this.store,
            fallbackOwner,
            {
              events: spec.events,
              filters: spec.filters,
              personal_filters: spec.personal_filters,
              filter_script: spec.filter_script,
            },
            {
              project_id: parsed.project_id,
              repository: typeof parsed.payload.repository === 'string' ? parsed.payload.repository : null,
              event_type: parsed.event_type,
              dedup_key: parsed.dedup_key,
              created_at: parsed.created_at,
              payload: parsed.payload,
            },
            {
              githubUrl: this.service.channels.options.githubUrl,
              codeownersResolver: this.service.channels.eventSubscriptions.codeownersResolver,
              scriptNonMatchPolicy: 'escalate',
            },
          );
          if (!personalRes.matched) continue;
          matchReasons = personalRes.match_reasons;
          scriptRes = personalRes.script_result ?? null;
        } else {
          if (!matchEventFilters(spec.filters, parsed)) continue;
          if (spec.filter_script) {
            const envelope = fromChannelEventItem(parsed, this.store);
            scriptRes = await evaluateFilterScript(spec.filter_script, envelope);
            if (scriptRes.decision === 'ignore') continue;
          }
        }

        let scriptDecision: EventFilterDecision | null = null;
        let scriptReason: string | null = null;
        let scriptTags: string[] = [];
        let scriptErrorCode: string | null = null;
        let scriptErrorLine: number | null = null;

        if (scriptRes) {
          scriptDecision = scriptRes.decision;
          scriptReason = scriptRes.reason;
          scriptTags = scriptRes.tags;
          if (scriptRes.decision === 'error') {
            scriptErrorCode = scriptRes.error_code ?? 'runtime_error';
            scriptErrorLine = scriptRes.line ?? null;
            const errorDay = localDayKey(now, spec.timezone);
            const fingerprint = scriptRes.fingerprint ?? computeScriptErrorFingerprint({
              script_digest: scriptDigest!,
              error_code: scriptErrorCode,
              line: scriptErrorLine,
              reason: scriptRes.reason,
            });
            const escalation = await recordAndEvaluateScriptErrorEscalation(this.store, {
              scope_kind: 'channel_subscription',
              scope_id: subId,
              day: errorDay,
              fingerprint,
              error_code: scriptErrorCode,
              error_line: scriptErrorLine,
              sample_reason: scriptRes.reason,
              max_escalations_per_day: spec.max_script_error_escalations_per_day,
              now_ms: now,
            });
            if (escalation.action === 'fold') continue;
            if (escalation.action === 'circuit_open') {
              if (escalation.first_trip) circuitAlerts.push({ day: errorDay, res: scriptRes });
              continue;
            }
          }
        }

        prepared.push({
          eventId: parsed.id,
          eventKey: String(raw.event_key),
          projectId: parsed.project_id,
          eventType: parsed.event_type,
          incident: parsed.incident ?? parsed.dedup_key ?? String(raw.event_key),
          createdAt: parsed.created_at,
          payload: parsed.payload,
          matchReasons,
          scriptDecision,
          scriptReason,
          scriptTags,
          scriptErrorCode,
          scriptErrorLine,
        });
      }

      const nextCursor = rows.length < 500 ? horizon : Number(rows.at(-1)!.id);
      let stopSub = false;

      await this.store.pg.transaction(async sql => {
        const [current] = await sql`SELECT * FROM channel_event_subscriptions
          WHERE id=${subId} AND state='active' AND delivery_mode='direct_template' FOR UPDATE SKIP LOCKED`;
        if (!current || Number(current.revision) !== Number(sub.revision)) {
          stopSub = true;
          return;
        }
        let projectsToAuthorize: readonly string[] = candidateProjects;
        if (isAllAccessible) {
          try {
            projectsToAuthorize = (await resolveAllAccessibleChatAndProjects()).projectIds;
          } catch (error) {
            await sql`UPDATE channel_event_subscriptions SET state='paused', reason=${reasonOf(error)}, revision=revision+1, updated_at=${now} WHERE id=${subId}`;
            stopSub = true;
            return;
          }
        }
        const { authorized, lastDenial } = await resolveAuthorizedProjects(sql, projectsToAuthorize);
        if (!isAllAccessible && authorized.size === 0) {
          await sql`UPDATE channel_event_subscriptions SET state='paused', reason=${lastDenial}, revision=revision+1, updated_at=${now} WHERE id=${subId}`;
          stopSub = true;
          return;
        }

        const lockedCursor = await readEventFeedCursor(sql, consumerId, { forUpdate: true });
        if (lockedCursor.found && lockedCursor.sequence >= nextCursor) {
          cursor = lockedCursor.sequence;
          return;
        }

        const today = localDayKey(now, spec.timezone);
        const recentOutboxRows = await sql`SELECT created_at FROM notification_outbox
          WHERE subscription_id=${subId} AND created_at >= ${now - 86_400_000} AND state <> 'blocked'`;
        let todayCount = recentOutboxRows.filter(r => localDayKey(Number(r.created_at), spec.timezone) === today).length;
        let lastTriggeredAt = current.last_triggered_at != null ? Number(current.last_triggered_at) : null;
        let enqueuedAny = false;
        const quietPolicyArg = {
          timezone: spec.timezone,
          ...(spec.quiet_start ? { quiet_start: spec.quiet_start } : {}),
          ...(spec.quiet_end ? { quiet_end: spec.quiet_end } : {}),
        };

        for (const ev of prepared) {
          if (lockedCursor.found && ev.eventId <= lockedCursor.sequence) continue;
          const auth = authorized.get(ev.projectId);
          if (!auth) continue;

          const [original] = await sql`SELECT * FROM notification_outbox
            WHERE subscription_id=${subId} AND incident=${ev.incident} ORDER BY created_at, id LIMIT 1`;
          // Ignore a recovery without a prior failure in this subscription.
          if (ev.eventType === 'ci.recovered' && !original) continue;

          const baseAt = Math.max(now, ev.createdAt + spec.aggregate_ms);
          const policyUntil = quietUntil(quietPolicyArg, baseAt);
          if (policyUntil > baseAt && spec.quiet_policy === 'drop') continue;

          const key = `sub:${subId}:${current.revision}:${ev.incident}:${spec.aggregate_ms ? Math.floor(ev.createdAt / Math.max(1, spec.aggregate_ms)) : 'incident'}:${ev.eventType === 'ci.recovered' ? 'recovery' : 'failure'}`;
          const [pending] = await sql`SELECT * FROM notification_outbox WHERE logical_key=${key}`;
          const previous = pending ? JSON.parse(String(pending.payload)) : { events: [], text: '' };
          const entry: DirectTemplateEventEntry = {
            sequence: ev.eventId,
            type: ev.eventType,
            evidence: ev.payload,
            at: ev.createdAt,
            ...(ev.matchReasons.length ? { match_reasons: ev.matchReasons } : {}),
            ...(ev.scriptDecision ? { script_decision: ev.scriptDecision } : {}),
            ...(ev.scriptReason ? { script_reason: ev.scriptReason } : {}),
            ...(ev.scriptTags.length ? { script_tags: ev.scriptTags } : {}),
            ...(ev.scriptErrorCode ? { script_error_code: ev.scriptErrorCode } : {}),
            ...(ev.scriptErrorLine != null ? { script_error_line: ev.scriptErrorLine } : {}),
          };
          const events: DirectTemplateEventEntry[] = [...(previous.events ?? []), entry];
          const repo = await repositoryName(sql, ev.projectId);
          const payload = renderDirectTemplatePayload({
            repo,
            projectId: ev.projectId,
            subscriptionId: subId,
            subscriptionName: spec.name,
            chatId: String(current.chat_id),
            eventType: ev.eventType,
            incident: ev.incident,
            timezone: spec.timezone,
            origin: this.service.channels.options.origin ?? '',
            events,
          });

          if (pending && ['pending', 'retry'].includes(String(pending.state))) {
            await sql`UPDATE notification_outbox SET payload=${JSON.stringify(payload)} WHERE id=${String(pending.id)}`;
          } else if (!pending) {
            if (spec.cooldown_ms > 0 && lastTriggeredAt !== null && lastTriggeredAt > 0 && now - lastTriggeredAt < spec.cooldown_ms) {
              continue;
            }
            if (todayCount >= spec.max_triggers_per_day) {
              continue;
            }
            await this.enqueue(sql, {
              tenant_id: auth.tenantId,
              project_id: ev.projectId,
              destination_id: destinationId,
              subscription_id: subId,
              subscription_revision: Number(current.revision),
              actor_id: fallbackOwner,
              authorization: JSON.stringify(auth.authorization),
              logical_key: key,
              incident: ev.incident,
              parent_id: original?.id ?? null,
              payload,
              next_attempt: baseAt,
              delivery_class: auth.deliveryClass,
              profile_recipient_id: auth.profileRecipientId,
              policy_deferred_until: policyUntil > baseAt ? policyUntil : 0,
            });
            lastTriggeredAt = now;
            todayCount++;
            enqueuedAny = true;
          }
        }

        if (enqueuedAny) {
          await sql`UPDATE channel_event_subscriptions SET last_triggered_at=${now}, updated_at=${now} WHERE id=${subId}`;
        }
        await advanceEventFeedCursor(sql, consumerId, nextCursor, now);
      });

      for (const alert of circuitAlerts) {
        await this.service.channels.eventSubscriptions.notifyScriptCircuitOpen(sub, spec, alert.day, alert.res);
      }

      if (stopSub) break;
      cursor = nextCursor;
      if (rows.length < 500) break;
    }
  }
  /**
   * Claims the next due notification with a lease, skipping rows another sender is claiming (SKIP LOCKED). The
   * subscription is read as committed, never locked: a change of it blocks its queued rows itself, and a row claimed
   * before the change commits is checked again by `send` before it goes out.
   */
  async claimNotification(): Promise<Row | null> {
    const now = this.service.clock();
    return this.store.pg.transaction(async sql => {
      // A crashed sender may already have crossed the network boundary. Never blindly resend.
      for (const stale of await sql`UPDATE notification_outbox SET state='unknown',last_error='sender_lease_expired',lease=NULL
          WHERE state='sending' AND lease_until<=${now} RETURNING id, attempts`)
        await sql`UPDATE notification_attempts SET state='unknown',error='sender_lease_expired',finished_at=${now} WHERE outbox_id=${stale.id} AND attempt=${stale.attempts}`;
      for (const row of await sql`SELECT * FROM notification_outbox WHERE state IN ('pending','retry')
          AND GREATEST(next_attempt, profile_deferred_until, policy_deferred_until)<=${now}
          ORDER BY GREATEST(next_attempt, profile_deferred_until, policy_deferred_until),id LIMIT 100 FOR UPDATE SKIP LOCKED`) {
        const subscription = await this.service.findSubscriptionForDelivery(sql, row.subscription_id);
        let authorization: Json;
        try { const actor = await this.service.deliveryGuard(row, subscription); authorization = { actor_id: actor.principal_id, authorization_revision: actor.authorization_revision, initiator: JSON.parse(row.authorization).initiator }; }
        catch (error) { await sql`UPDATE notification_outbox SET state='blocked',last_error=${reasonOf(error)} WHERE id=${row.id}`; continue; }
        const fallbackOwner = subscription && 'delivery_mode' in subscription
          ? (subscription.owner_id ? String(subscription.owner_id) : String(subscription.created_by))
          : (row.actor_id ? String(row.actor_id) : null);
        const destination = await this.service.resolveDeliveryDestination(String(row.destination_id), String(row.project_id), fallbackOwner);
        // Existing rows default to legacy_unknown; classify once from trusted destination metadata, never from body text.
        if (row.delivery_class === 'legacy_unknown') {
          const derived = destination.event.chat_type === 'group' ? 'group' : destination.profileRecipientId ? 'async_personal' : 'interactive';
          row.delivery_class = derived;
          row.profile_recipient_id = derived === 'async_personal' ? destination.profileRecipientId : null;
          await sql`UPDATE notification_outbox SET delivery_class=${derived}, profile_recipient_id=${row.profile_recipient_id ?? null} WHERE id=${row.id}`;
        }
        const subscriptionSpec = this.service.extractQuietPolicy(subscription);
        if (row.delivery_class === 'async_personal' && row.profile_recipient_id) {
          // Personal quiet hours and subscription quiet hours keep separate clocks; both are checked before any slot is taken.
          const decision = await decideDeferredDelivery(this.store, String(row.profile_recipient_id), now, subscriptionSpec, sql, 'notification');
          if (decision.kind === 'unavailable') {
            const backoff = profileUnavailableBackoff(row.last_error, now);
            await sql`UPDATE notification_outbox SET profile_deferred_until=${backoff.until}, last_error=${backoff.lastError} WHERE id=${row.id}`;
            continue;
          }
          if (decision.kind === 'quiet') {
            // profile_deferred_until holds the combined allowed instant (profile + subscription, or the 24h
            // re-evaluation horizon when no common window exists) so a profile change resets only this clock;
            // policy_deferred_until keeps the subscription's own next allowed instant.
            const profileClock = decision.combinedUntil;
            const policyClock = subscriptionSpec ? decision.policyUntil : 0;
            await sql`UPDATE notification_outbox SET profile_deferred_until=${profileClock}, policy_deferred_until=${policyClock} WHERE id=${row.id}`;
            continue;
          }
          if (typeof row.last_error === 'string' && row.last_error.startsWith('profile_unavailable:')) {
            row.last_error = null;
            await sql`UPDATE notification_outbox SET last_error=NULL WHERE id=${row.id}`;
          }
        } else if (subscription && subscriptionSpec) {
          const next = nextAllowedTime(now, { timezone: subscriptionSpec.timezone, subscription: subscriptionSpec });
          if (next === null) { await sql`UPDATE notification_outbox SET policy_deferred_until=${now + 24 * 3600_000} WHERE id=${row.id}`; continue; }
          if (next > now) { await sql`UPDATE notification_outbox SET policy_deferred_until=${next} WHERE id=${row.id}`; continue; }
        }
        const connector = destination.event.connector_id;
        const platformWait = (await sql`SELECT next_at FROM notification_channel_limits WHERE connector_id=${connector}`)[0]?.next_at ?? 0;
        if (platformWait > now) { await sql`UPDATE notification_outbox SET next_attempt=${platformWait},last_error='platform_rate_limited' WHERE id=${row.id}`; continue; }
        const plan = await this.service.notificationPlan(sql, row), scopes = await budgetScopes(sql, { ...row, schedule_id: row.schedule_id ?? row.subscription_id }, plan);
        const maxRetries = Math.min(...scopes.map(s => s.limits.retries));
        if (row.attempts >= maxRetries + 1 + row.manual_retries) { await sql`UPDATE notification_outbox SET state='dead',last_error='notification_retry_budget_exhausted' WHERE id=${row.id}`; continue; }
        // A scope another claim is counting is tried on a later tick (see claimOccurrence).
        if (!await tryLockScopes(sql, scopes)) continue;
        if (!await notificationSlot(sql, scopes, plan, now)) { await sql`UPDATE notification_outbox SET next_attempt=${(Math.floor(now / 60000) + 1) * 60000},last_error='notification_rate_limited' WHERE id=${row.id}`; continue; }
        const lease = this.worker + ':' + randomId();
        const [claimed] = await sql`UPDATE notification_outbox SET state='sending',lease=${lease},lease_until=${now + 60000},attempts=attempts+1 WHERE id=${row.id} RETURNING *`;
        await sql`INSERT INTO notification_attempts(outbox_id,attempt,worker,state,started_at,"authorization") VALUES(${row.id},${row.attempts + 1},${this.worker},'sending',${now},${JSON.stringify(authorization)})`;
        return claimed!;
      }
      return null;
    });
  }
  async send(row: Row): Promise<void> {
    let timedOut = false;
    // Called before each request to the chat platform: the lease as claimed (only an expired one is taken over), then the
    // whole delivery check in PostgreSQL (project, installation, subscription and destination), so a change that commits
    // while the adapter awaits its token still stops the request.
    const guard = async () => {
      if (this.stopped || timedOut || this.service.clock() >= row.lease_until) fail(403, 'notification_lease_lost');
      await this.service.deliveryGuard(row);
    };
    let state = 'sent', reason: string | null = null, remote: string | null = null, next = this.service.clock();
    try {
      // A subscription change that committed after the claim stops the notification here, whichever control plane made it.
      const subscription = await this.service.findSubscriptionForDelivery(this.store.pg.sql, row.subscription_id);
      if (!(await this.store.pg.sql`SELECT 1 FROM notification_outbox WHERE id=${row.id} AND lease=${row.lease} AND state='sending'`).length) fail(403, 'notification_lease_lost');
      // Quiet hours may have started (or a profile read may fail) after the claim; release the lease and slot before the
      // first remote request, without recording a fake network attempt or consuming retry budget.
      if (row.delivery_class === 'async_personal' && row.profile_recipient_id) {
        const spec = this.service.extractQuietPolicy(subscription);
        const decision = await decideDeferredDelivery(this.store, String(row.profile_recipient_id), this.service.clock(), spec, this.store.pg.sql, 'notification');
        if (decision.kind !== 'allowed') { await this.releaseDeferred(row, decision, subscription); return; }
      }
      await this.service.deliveryGuard(row, subscription);
      if (this.stopped || timedOut || this.service.clock() >= row.lease_until) fail(403, 'notification_lease_lost');
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        remote = await Promise.race([this.transport?.send(row, guard) ?? this.sendChannel(row, guard), new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => { timedOut = true; reject(new Error('notification_timeout')); }, 20000); timeout.unref();
        })]);
      } finally { clearTimeout(timeout); }
    } catch (error) {
      reason = error instanceof HttpError ? error.code : timedOut ? 'notification_timeout' : 'notification_result_unknown';
      if (reason === 'channel_rate_limited' || reason === 'channel_delivery_rejected') {
        state = 'retry'; next += Math.min(3600000, 1000 * 2 ** Math.min(row.attempts, 12));
        if (reason === 'channel_rate_limited') {
          next = Math.max(next, this.service.clock() + (error instanceof ChannelRateLimitError ? error.retryAfterMs : 1000));
          const connectorRow = String(row.destination_id).startsWith('chat:')
            ? await channelGet(this.store, 'SELECT connector_id FROM channel_chats WHERE id=?', String(row.destination_id).slice(5))
            : await channelGet(this.store, 'SELECT connector_id FROM channel_outbox WHERE id=?', row.destination_id);
          if (connectorRow) await this.store.pg.sql`INSERT INTO notification_channel_limits VALUES(${connectorRow.connector_id},${next})
            ON CONFLICT(connector_id) DO UPDATE SET next_at=greatest(notification_channel_limits.next_at,excluded.next_at)`;
        }
      } else if (error instanceof HttpError && error.status < 500) state = 'blocked';
      else state = 'unknown';
    }
    if (this.stopped) return;
    await this.store.pg.transaction(async sql => {
      const [current] = await sql`SELECT 1 FROM notification_outbox WHERE id=${row.id} AND lease=${row.lease} AND state='sending' FOR UPDATE`; if (!current) return;
      await sql`UPDATE notification_outbox SET state=${state},last_error=${reason},remote_message_id=${remote},next_attempt=${next},lease=NULL,lease_until=0,
        sent_at=${state === 'sent' ? this.service.clock() : null} WHERE id=${row.id}`;
      await sql`UPDATE notification_attempts SET state=${state},error=${reason},finished_at=${this.service.clock()} WHERE outbox_id=${row.id} AND attempt=${row.attempts}`;
      await this.service.audit(sql, { ...row, revision: row.subscription_revision ?? 0 }, 'notification.' + state, null, row.logical_key,
        { attempt: row.attempts, occurrence_id: row.occurrence_id, remote_message_id: remote, reason });
    });
  }
  /** Releases a claimed notification that is now quiet (or whose profile cannot be read): lease, attempt row and slot
   * are rolled back atomically, so the row stays pending/retry with its network backoff untouched. */
  private async releaseDeferred(row: Row, decision: DeliveryPolicyDecision, subscription: Row | null): Promise<void> {
    const now = this.service.clock();
    await this.store.pg.transaction(async sql => {
      const [current] = await sql`SELECT 1 FROM notification_outbox WHERE id=${row.id} AND lease=${row.lease} AND state='sending' FOR UPDATE`;
      if (!current) return;
      const [attempt] = await sql`SELECT started_at FROM notification_attempts WHERE outbox_id=${row.id} AND attempt=${row.attempts}`;
      const plan = await this.service.notificationPlan(sql, row);
      const scopes = await budgetScopes(sql, { ...row, schedule_id: row.schedule_id ?? row.subscription_id }, plan);
      await lockScopes(sql, scopes);
      if (attempt) await releaseNotificationSlot(sql, scopes, plan, Number(attempt.started_at));
      await sql`DELETE FROM notification_attempts WHERE outbox_id=${row.id} AND attempt=${row.attempts}`;
      const original = Math.max(0, Number(row.attempts) - 1);
      const state = original > 0 ? 'retry' : 'pending';
      let lastError: string | null = typeof row.last_error === 'string' ? row.last_error : null;
      let profileClock = 0, policyClock = Number(row.policy_deferred_until ?? 0);
      if (decision.kind === 'unavailable') {
        const backoff = profileUnavailableBackoff(lastError, now);
        profileClock = backoff.until; lastError = backoff.lastError;
      } else if (decision.kind === 'quiet') {
        profileClock = decision.combinedUntil;
        policyClock = subscription ? decision.policyUntil : 0;
        if (lastError?.startsWith('profile_unavailable:')) lastError = null;
      }
      await sql`UPDATE notification_outbox SET state=${state},attempts=${original},lease=NULL,lease_until=0,
        profile_deferred_until=${profileClock},policy_deferred_until=${policyClock},last_error=${lastError} WHERE id=${row.id}`;
    });
  }
  private async sendChannel(row: Row, guard: () => Promise<void>): Promise<string> {
    const subscription = await this.service.findSubscriptionForDelivery(this.store.pg.sql, row.subscription_id);
    const fallbackOwner = subscription && 'delivery_mode' in subscription
      ? (subscription.owner_id ? String(subscription.owner_id) : String(subscription.created_by))
      : (row.actor_id ? String(row.actor_id) : null);
    const { event } = await this.service.resolveDeliveryDestination(String(row.destination_id), String(row.project_id), fallbackOwner);
    const c = await this.service.channels.connectorNow(event.connector_id);
    const payload = JSON.parse(row.payload) as Json;
    const [parent] = row.parent_id ? await this.store.pg.sql`SELECT remote_message_id FROM notification_outbox WHERE id=${row.parent_id}` : [];
    const target = {
      receive_id: event.chat_type === 'p2p' ? event.actor_id : event.chat_id,
      receive_id_type: (event.chat_type === 'p2p' ? 'open_id' : 'chat_id') as 'open_id' | 'chat_id',
    };
    const built = buildDirectNotificationCardContent(payload, {
      parentRemoteMessageId: parent?.remote_message_id ? String(parent.remote_message_id) : null,
    });
    const adapter = this.service.channels.adapter(c, guard);
    try {
      return await adapter.send({ ...target, content: built.content }, row.id);
    } catch (error) {
      if (!(built.isCardV2 && error instanceof HttpError && error.code === 'channel_card_rejected')) throw error;
      await guard();
      const fallbackContent: Json = {
        elements: [{ tag: 'div', text: { tag: 'plain_text', content: built.fallbackText.slice(0, 12000) } }],
      };
      return await adapter.send({ ...target, content: fallbackContent }, digest(`${row.id}:fallback`));
    }
  }
  async reconcile(id: string): Promise<Json> {
    const [row] = await this.store.pg.sql`SELECT * FROM notification_outbox WHERE id=${id} AND state='unknown'`;
    if (!row) return fail(409, 'notification_not_unknown');
    const guard = async () => { await this.service.deliveryGuard(row!); }; await guard();
    const remote = await this.transport?.reconcile?.(row!, guard);
    if (remote) await this.store.pg.sql`UPDATE notification_outbox SET state='sent',remote_message_id=${remote},sent_at=${this.service.clock()},last_error=NULL WHERE id=${id} AND state='unknown'`;
    return { id, state: remote ? 'sent' : 'unknown', reconcile_supported: !!this.transport?.reconcile };
  }
}
