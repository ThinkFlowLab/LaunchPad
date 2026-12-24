import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { authorize, createProjectServicePrincipal, rehearseProjectServicePrincipal, projectServicePrincipal, listEffectiveScopes, narrowActor, resolvePrincipalActor, resolveServiceActor, type ActorContext } from '../identity/authorization.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { executionDenials } from '../installations/archive.js';
import { policyCopyColumns, readPolicy } from '../projects/repo/configuration.js';
import type { ChannelService } from '../channels/service.js';
import type { ChannelEvent } from '../channels/types.js';
import { chatProfile } from '../channels/profiles.js';
import type { ManagementCommand, ManagementService } from '../management/service.js';
import { parameterHash } from '../management/service.js';
import { validate } from '../management/catalog.js';
import { planSchema, schedulingCommands, subscriptionSchema } from './schema.js';
import { localParts, nextTime, parseCron, previewTimes, quietUntil } from './time.js';
import { defaultLimits, type Plan, type SubscriptionSpec, type TriggerHandler, type ActionUsage } from './types.js';
import { budgetScopes, notificationWorkflow, reserve, terminalRunStates } from './budget.js';
import { traceEvent } from '../tasks/trace.js';
import { updateTask } from '../tasks/repo/tasks.js';
import { insertTaskLog } from '../storage/payloads.js';
import { channelAll, channelGet } from '../channels/repo.js';
import {
  CHANNEL_EVENT_LIMITS,
  CHANNEL_EVENT_METADATA,
  CHANNEL_EVENT_TYPES,
  type DeliveryMode,
} from '../channels/event-catalog.js';
import {
  matchStage1,
  normalizeChannelEventType,
  normalizeOptionalFilterScript,
  validateDeliveryMode,
  validateFilters,
  validateSubscriptionTimingAndBudgets,
} from '../channels/event-filter.js';
import {
  hasAnyPersonalFilterKey,
  hasPositivePersonalFilters,
  isPersonalMatcherActive,
  validatePersonalEventFilters,
} from '../events/personal-filters.js';
import { validateFilterScript } from '../events/sandbox.js';
import { advanceEventFeedCursor, deleteEventFeedCursor, notificationSubscriptionConsumerId } from '../events/feed.js';

// Actively running, queued, or engine-managed wait states that legitimately block a new scheduled occurrence as overlap.
// Parked/stalled states waiting on human intervention (waiting_permission, waiting_configuration, waiting_environment,
// waiting_publication, needs_replan, needs_help, paused) must never permanently jam future scheduled runs.
const activeScheduledTaskStatuses = "('queued','preparing','running','implementing','validating','publishing','result_ready','retry_wait','waiting_coordination','waiting_event','waiting_pr_head')";
// Prior scheduled tasks parked in these stalled states are superseded once the next occurrence of the same schedule dispatches,
// preventing stale permission/config/env waits from cluttering 待处理 or waking up later to duplicate the fresh cycle.
// `paused` (explicit human hold) and `waiting_publication` (unconfirmed external write) stay untouched.
const supersedableStalledTaskStatuses = "('waiting_permission','waiting_configuration','waiting_environment','needs_replan','needs_help')";

export const reasonOf = (e: unknown): string => e instanceof HttpError ? e.code : 'schedule_service_failed';
const missingServiceIdentity = 'actor_id is not a service identity of this project, and a project plan runs as one. For a new project plan pass actor_id "auto": '
  + 'schedule.register then uses the project\'s service identity or, when it has none, creates one holding the project capabilities you hold; '
  + 'preview_schedule previews "auto" the same way without creating anything. list_schedule_destinations lists the existing ones as services.';
/** A preview run inside a savepoint that is rolled back: the identity "auto" would create is checked, then undone (#1362). */
class Rehearsal extends Error { constructor(readonly plan: Plan) { super('schedule_preview_rehearsal'); } }
export class ScheduleService {
  readonly handlers = new Map<string, TriggerHandler>();
  constructor(readonly store: Store, readonly management: ManagementService, readonly channels: ChannelService, readonly clock: () => number = Date.now) {
    for (const operation of Object.keys(schedulingCommands)) management.register(operation, {
      execute: async (actor, command, key) => {
        await this.prepareIdentities(actor, command, key);
        await this.prepareSubscriptionScript(command);
        await this.registerChosen(actor, command, key);
        return this.command(actor, command, key);
      },
      reconcile: async (actor, command, key) => {
        const [row] = await store.pg.sql`SELECT result FROM schedule_operations WHERE effect_key=${key} AND project_id=${command.target.project_id ?? null}`;
        // These effects are entirely local: absence of a committed effect receipt proves no write
        // committed. Re-entering the idempotent transaction is safe after checking its revision.
        if (row) return JSON.parse(row.result);
        await this.prepareIdentities(actor, command, key);
        await this.prepareSubscriptionScript(command);
        await this.registerChosen(actor, command, key);
        return this.command(actor, command, key);
      },
    });
    management.schedulingQuery = (actor, operation, project, args) => this.query(actor, operation, project, args);
  }
  register(workflow: string, handler: TriggerHandler): void {
    if (this.handlers.has(workflow) || !handler.capability) throw new Error('invalid_trigger_registration');
    this.handlers.set(workflow, handler);
  }
  /** A project plan runs a registered handler: in production only the project scheduled task, manager.check (#1027). A plan
   * saved for a workflow that has none, such as a retired daily report, can no longer be saved, resumed or run. */
  private required(workflow: string): string[] {
    const handler = this.handlers.get(workflow);
    if (!handler) return fail(409, 'schedule_workflow_unsupported');
    return ['tasks.read', 'schedules.manage', handler.capability];
  }
  /** A plan's, occurrence's, subscription's or notification's audit entry, in the transaction of its change. */
  async audit(sql: Queryable, row: Row, action: string, actor: ActorContext | null, source: string, detail: Json = {}): Promise<void> {
    const authorization = typeof row.authorization === 'string' ? JSON.parse(row.authorization) : {};
    const execution = row.actor_id ?? actor?.principal_id ?? authorization.actor_id;
    const initiator = actor && !action.startsWith('action.') ? actor.principal_id : authorization.initiator ?? row.creator_id ?? execution;
    const authorizationRevision = execution === actor?.principal_id ? actor!.authorization_revision : row.authorization_revision ?? authorization.authorization_revision ?? 0;
    await sql`INSERT INTO schedule_audit(project_id,resource_id,initiator,actor_id,authorization_revision,revision,source,action,detail,created_at)
      VALUES(${row.project_id},${row.id},${initiator ?? null},${execution ?? null},${authorizationRevision},${row.revision ?? 0},${source},${action},${JSON.stringify(detail)},${this.clock()})`;
  }
  async destination(id: string, project: string): Promise<{ row: Row; event: ChannelEvent; profileRecipientId: string | null }> {
    const row = await channelGet(this.store, 'SELECT * FROM channel_outbox WHERE id=? AND state=\'registered\'', id);
    if (!row) return fail(403, 'schedule_destination_unavailable');
    const payload = this.store.secrets.open(row.payload, 'channel-outbox:' + row.id), protection = payload.protection as Json;
    if (!protection || protection.project_id !== project) fail(403, 'schedule_destination_project_mismatch');
    const event = payload.event as unknown as ChannelEvent;
    await this.channels.sourceNow(event);
    const tenant = this.store.directory.project(project)?.tenant_id;
    if (!tenant) return fail(403, 'schedule_destination_project_mismatch');
    let profileRecipientId: string | null = null;
    if (event.chat_type === 'group') await this.channels.groupDestination(event, project);
    else {
      const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?', event.provider, event.app_id, event.installation_tenant, event.chat_id);
      if (!chat) return fail(403, 'schedule_destination_unavailable');
      this.channels.assertApplicationProject(chat, project);
      // A recipient's present read access is separate from a service schedule's execution rights.
      const recipient = resolvePrincipalActor(this.store, String(protection.principal_id), tenant, project, 'service');
      authorize(recipient, 'tasks.read', { project_id: project });
      const connector = event.connector_id + ':' + event.app_id;
      if (!this.store.directory.identities(recipient.principal_id).some(i => i.provider === 'feishu' && i.connector === connector && i.external_tenant === event.actor_tenant &&
        i.external_actor === event.actor_id && i.status === 'active')) fail(403, 'schedule_destination_binding_revoked');
      // Only a verified private-chat owner with an active human account can carry a personal quiet-hours policy.
      const user = this.store.directory.userOfPrincipal(recipient.principal_id);
      profileRecipientId = user && user.active ? String(user.id) : null;
    }
    return { row, event, profileRecipientId };
  }
  /**
   * Resolves a direct-template destination directly from `channel_chats` (`chat:<chatId>`) for unified subscriptions
   * created from conversation view or covering multiple projects without a single-project `channel_outbox` registration.
   */
  async resolveChatDestination(
    chatId: string,
    project: string,
    ownerPrincipalId?: string | null,
  ): Promise<{ row: Row; event: ChannelEvent; profileRecipientId: string | null }> {
    const chat = await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'", chatId);
    if (!chat) return fail(403, 'schedule_destination_unavailable');
    const c = await this.channels.connectorNow(chat.connector_id);
    this.channels.assertApplicationProject(chat, project);
    const tenant = this.store.directory.project(project)?.tenant_id;
    if (!tenant) return fail(403, 'schedule_destination_project_mismatch');
    const base = {
      provider: 'feishu' as const,
      connector_id: String(c.id),
      connector_revision: Number(c.revision ?? 0),
      app_id: String(chat.app_id),
      installation_tenant: String(chat.installation_tenant),
      chat_id: String(chat.chat_id),
      chat_type: String(chat.chat_type) as 'p2p' | 'group',
      message_id: '',
      event_id: '',
      thread_id: '',
      created_at: this.clock(),
      kind: 'message' as const,
      content: '',
    };
    if (chat.chat_type === 'group') {
      const event: ChannelEvent = { ...base, actor_id: '', actor_tenant: '' };
      await this.channels.groupDestination(event, project);
      return { row: chat, event, profileRecipientId: null };
    }
    const owner = ownerPrincipalId
      ? await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, ownerPrincipalId)
      : await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=?', chat.id);
    if (!owner) return fail(403, 'schedule_destination_binding_revoked');
    const recipient = resolvePrincipalActor(this.store, String(owner.principal_id), tenant, project, 'service');
    authorize(recipient, 'tasks.read', { project_id: project });
    const connectorKey = `${chat.connector_id}:${chat.app_id}`;
    if (!this.store.directory.identities(recipient.principal_id).some(i =>
      i.provider === 'feishu' && i.connector === connectorKey && i.external_tenant === owner.actor_tenant
      && i.external_actor === owner.actor_id && i.status === 'active')) {
      return fail(403, 'schedule_destination_binding_revoked');
    }
    const user = this.store.directory.userOfPrincipal(recipient.principal_id);
    const profileRecipientId = user && user.active ? String(user.id) : null;
    const event: ChannelEvent = { ...base, actor_id: String(owner.actor_id), actor_tenant: String(owner.actor_tenant) };
    return { row: chat, event, profileRecipientId };
  }
  /** Resolves either a registered `channel_outbox` destination or a direct `chat:<id>` destination. */
  async resolveDeliveryDestination(
    destinationId: string,
    project: string,
    fallbackOwnerId?: string | null,
  ): Promise<{ row: Row; event: ChannelEvent; profileRecipientId: string | null }> {
    if (destinationId.startsWith('chat:')) {
      return this.resolveChatDestination(destinationId.slice(5), project, fallbackOwnerId);
    }
    return this.destination(destinationId, project);
  }
  /** Resolves the underlying `channel_chats` row for either a registered `channel_outbox.id` or `chat:<id>`. */
  async destinationChat(destinationId: string): Promise<Row> {
    if (destinationId.startsWith('chat:')) {
      const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', destinationId.slice(5));
      if (!chat) return fail(403, 'schedule_destination_unavailable');
      return chat;
    }
    const row = await channelGet(this.store, "SELECT * FROM channel_outbox WHERE id=? AND state='registered'", destinationId);
    if (!row) return fail(403, 'schedule_destination_unavailable');
    const payload = this.store.secrets.open(row.payload, 'channel-outbox:' + row.id);
    const protection = (payload.protection ?? {}) as Json;
    const event = (payload.event ?? {}) as Json;
    const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', String(protection.chat_id ?? '')))
      ?? (await channelGet(
        this.store,
        'SELECT * FROM channel_chats WHERE app_id=? AND installation_tenant=? AND chat_id=?',
        String(event.app_id ?? ''),
        String(event.installation_tenant ?? ''),
        String(event.chat_id ?? ''),
      ));
    if (!chat) return fail(403, 'schedule_destination_unavailable');
    return chat;
  }
  /** Reads a subscription row from unified `channel_event_subscriptions` first, falling back to legacy `notification_subscriptions`. */
  async findSubscriptionForDelivery(sql: Queryable, subscriptionId: string | null | undefined): Promise<Row | null> {
    if (!subscriptionId) return null;
    const [unified] = await sql`SELECT * FROM channel_event_subscriptions WHERE id=${subscriptionId}`;
    if (unified) return unified;
    const [legacy] = await sql`SELECT * FROM notification_subscriptions WHERE id=${subscriptionId}`;
    return legacy ?? null;
  }
  /** Extracts quiet-hours policy (`timezone`, `quiet_start`, `quiet_end`) uniformly from unified or legacy subscription rows. */
  extractQuietPolicy(subscription: Row | null | undefined): { timezone: string; quiet_start?: string; quiet_end?: string } | null {
    if (!subscription) return null;
    if ('delivery_mode' in subscription) {
      return {
        timezone: String(subscription.timezone || 'Asia/Shanghai'),
        ...(subscription.quiet_start ? { quiet_start: String(subscription.quiet_start) } : {}),
        ...(subscription.quiet_end ? { quiet_end: String(subscription.quiet_end) } : {}),
      };
    }
    try {
      const spec = JSON.parse(String(subscription.spec ?? '{}')) as SubscriptionSpec;
      return {
        timezone: String(spec.timezone || 'Asia/Shanghai'),
        ...(spec.quiet_start ? { quiet_start: spec.quiet_start } : {}),
        ...(spec.quiet_end ? { quiet_end: spec.quiet_end } : {}),
      };
    } catch {
      return null;
    }
  }
  private grants(actor: ActorContext, plan: Plan, project: string, existing?: Row): Row {
    const required = this.required(plan.workflow);
    if (plan.kind === 'personal') {
      if (plan.actor_id !== actor.principal_id || plan.owner_id !== actor.principal_id || plan.maintainer_id !== actor.principal_id) fail(403, 'personal_schedule_identity_mismatch');
      return { approver_id: null, capabilities: required, grants: listEffectiveScopes(this.store, actor.principal_id).filter(g => g.state === 'active') };
    }
    // Project plans run as the project's service identity; its administrators (config.write) set them up (#851).
    authorize(actor, 'config.write', { project_id: project });
    const found = this.store.directory.principal(plan.actor_id), principal = found?.kind === 'service' && found.project_id === project ? found : undefined;
    // #1362: an actor_id that is no service identity of this project is a missing identity, not a paused one. Reported as
    // service_paused, the assistant told people the scheduling service was paused. 409: the console's schedule panel reads a
    // 403 as its own access being lost.
    if (!principal) return fail(409, 'project_service_identity_missing', 'actor_id', { message: missingServiceIdentity });
    if (!principal.maintenance) return fail(403, 'service_paused');
    // An existing owner is an immutable audit reference, not the current maintenance authority.
    const people: [string, string][] = existing ? [['maintainer', plan.maintainer_id]] : [['owner', plan.owner_id], ['maintainer', plan.maintainer_id]];
    for (const [role, id] of people) {
      if (!this.store.directory.activePerson(id)) fail(403, 'schedule_' + role + '_required');
      try { authorize(resolvePrincipalActor(this.store, id, principal.tenant_id, project), 'schedules.manage', { project_id: project }); }
      catch { return fail(403, 'schedule_' + role + '_required'); }
    }
    const grants = listEffectiveScopes(this.store, plan.actor_id).filter(g => g.state === 'active' && g.scope === 'project' && g.project_id === project && g.source === 'explicit_delegation' &&
      !!this.store.directory.grant(g.grant_id)?.grantor_id);
    if (required.some(c => !grants.some(g => g.capabilities.includes(c)))) fail(403, 'schedule_service_delegation_required');
    return { approver_id: actor.principal_id, grants: grants.map(g => ({ ...g, grantor_id: this.store.directory.grant(g.grant_id)!.grantor_id })), capabilities: required };
  }
  /** The plan's execution identity, narrowed to what it was approved for. Project plans have no Feishu destination (#1027),
   * so a chat's binding or audience never pauses one: its results stay in the project's task records and on GitHub. */
  actor(row: Row, plan: Plan): ActorContext {
    const required = this.required(plan.workflow);
    const actor = plan.kind === 'project' ? resolveServiceActor(this.store, plan.actor_id) : resolvePrincipalActor(this.store, plan.actor_id, row.tenant_id, row.project_id, 'service');
    const approved = JSON.parse(row.grant_snapshot);
    if (required.some(c => !(approved.capabilities as string[]).includes(c))) fail(403, 'schedule_capability_changed');
    if (plan.kind === 'project') {
      const principal = this.store.directory.principal(plan.actor_id)!;
      if (principal.project_id !== row.project_id || principal.tenant_id !== row.tenant_id) fail(403, 'schedule_service_scope_changed');
      const current = listEffectiveScopes(this.store, plan.actor_id);
      for (const g of approved.grants ?? []) {
        const actual = current.find(c => c.grant_id === g.grant_id && c.state === 'active' && c.project_id === row.project_id && c.source === 'explicit_delegation');
        if (!actual || parameterHash(actual.capabilities) !== parameterHash(g.capabilities) || actual.verified_at !== g.verified_at || actual.expires_at !== g.expires_at) fail(403, 'schedule_service_delegation_changed');
      }
      // A handover changes the maintainer explicitly, never the service's granted capabilities.
      const maintainer = resolvePrincipalActor(this.store, plan.maintainer_id, row.tenant_id, row.project_id, 'service');
      authorize(maintainer, 'schedules.manage', { project_id: row.project_id });
    }
    authorize(actor, 'schedules.manage', { project_id: row.project_id });
    authorize(actor, 'tasks.read', { project_id: row.project_id });
    authorize(actor, required[2]!, { project_id: row.project_id });
    return narrowActor(actor, required);
  }
  /** `actor`, and the project may still run it (`executionScope`): the whole check of a plan's identity. */
  async checkedActor(row: Row, plan: Plan, sql: Queryable = this.store.pg.sql): Promise<ActorContext> {
    const actor = this.actor(row, plan);
    await this.executionScope(row.project_id, sql);
    return actor;
  }
  /** Fails unless the project is enabled and its installation and account can still act for it. */
  async executionScope(project: string, sql: Queryable = this.store.pg.sql): Promise<void> {
    const denied = (await this.executionScopes([project], sql)).get(project);
    if (denied) fail(403, denied);
  }
  /**
   * Why each project may not run plans now (null when it may), read in one statement for all of them: the scheduler's
   * round checks every active plan with it. `actor` reads the identity directory, which is in memory; this is the part
   * in PostgreSQL.
   */
  async executionScopes(projects: readonly string[], sql: Queryable = this.store.pg.sql): Promise<Map<string, string | null>> {
    const unique = [...new Set(projects.map(String))];
    const rows = unique.length ? await sql`SELECT k.id,r.account_id,p.enabled,a.id AS account,a.credentials,
        EXISTS(SELECT 1 FROM installed_repositories i WHERE i.account_id=r.account_id AND i.repository_id=r.id AND i.installed) AS installed
      FROM unnest(${unique}::text[]) AS k(id) LEFT JOIN repositories r ON r.id=k.id LEFT JOIN policies p ON p.repository_id=r.id
      LEFT JOIN accounts a ON a.id=r.account_id` : [];
    const result = new Map<string, string | null>();
    const denied = await executionDenials(this.store, rows.filter(row => row.account_id != null).map(row => ({ account_id: String(row.account_id), repository_id: String(row.id) })));
    for (const row of rows) {
      const id = String(row.id);
      if (!row.enabled) { result.set(id, 'schedule_project_disabled'); continue; }
      if (denied.has(`${row.account_id}\n${id}`) || !row.installed) { result.set(id, 'schedule_installation_unavailable'); continue; }
      if (!row.account) { result.set(id, 'schedule_account_unavailable'); continue; }
      const credential = this.store.secrets.open(row.credentials, 'account:' + row.account);
      result.set(id, !credential.token && !credential.private_key ? 'schedule_account_credentials_revoked' : null);
    }
    return result;
  }
  /** Business handlers persist occurrence_id with their run and call this again before each tool or
   * model action, including after restart. No creator session or login token is needed. Costs are
   * reserved before calling a model; unknown prices must fail in the caller rather than count as zero. */
  async authorizeAction(occurrenceId: string, capability: string, usage: ActionUsage = {}): Promise<ActorContext> {
    for (const [key, value] of Object.entries(usage)) if (!['model_calls', 'cost_micros'].includes(key) || !Number.isSafeInteger(value) || value < 0) fail(400, 'invalid_schedule_usage');
    const [row] = await this.store.pg.sql`SELECT * FROM schedule_occurrences WHERE id=${occurrenceId}`;
    if (!row) return fail(404, 'occurrence_not_found');
    try {
      return await this.store.pg.transaction(async sql => {
        if (usage.model_calls && usage.cost_micros === undefined) fail(409, 'schedule_budget_price_unknown');
        const schedule = await this.schedule(sql, row.project_id, row.schedule_id), plan = JSON.parse(row.snapshot).plan as Plan;
        if (schedule.state !== 'active' || ['blocked', 'budget_exhausted', 'dead'].includes(row.state)) fail(403, 'schedule_not_active');
        const [business] = await sql`SELECT state FROM schedule_business_runs WHERE occurrence_id=${row.id}`;
        if (business && !['queued', 'running'].includes(business.state)) fail(403, 'schedule_business_run_finished');
        const actor = await this.checkedActor({ ...schedule, grant_snapshot: JSON.stringify(JSON.parse(row.authorization).grant_snapshot) }, plan, sql);
        authorize(actor, capability, { project_id: row.project_id });
        if (row.started_at === null || this.clock() - row.started_at >= Math.min(...(await budgetScopes(sql, row, plan)).map(s => s.limits.runtime_ms))) fail(409, 'runtime_budget_exhausted');
        for (const [key, amount] of Object.entries(usage)) await reserve(sql, row, plan, this.clock(), key as 'model_calls' | 'cost_micros', amount);
        await this.audit(sql, row, 'action.authorized', actor, row.source, { capability, usage });
        return actor;
      });
    } catch (error) {
      const reason = reasonOf(error);
      await this.store.pg.transaction(async sql => {
        if (reason !== 'schedule_business_run_finished') {
          await sql`UPDATE schedule_occurrences SET state=${reason.includes('budget') ? 'budget_exhausted' : 'blocked'},reason=${reason} WHERE id=${occurrenceId}`;
          await sql`UPDATE schedule_business_runs SET state='blocked' WHERE occurrence_id=${occurrenceId} AND state IN ('queued','running')`;
        }
        await this.audit(sql, row, 'action.blocked', null, row.source, { reason, capability });
      });
      throw error;
    }
  }
  /** Trusted business services report terminal results against their persisted occurrence, not a
   * new dispatch. Completion only records facts; it never performs another external action. */
  async settleRun(occurrenceId: string, state: 'succeeded' | 'failed' | 'cancelled', result: Json): Promise<void> {
    if (!['succeeded', 'failed', 'cancelled'].includes(state)) fail(400, 'invalid_business_run_state');
    await this.store.pg.transaction(async sql => {
      const [row] = await sql`SELECT * FROM schedule_occurrences WHERE id=${occurrenceId} FOR UPDATE`;
      const [business] = await sql`SELECT * FROM schedule_business_runs WHERE occurrence_id=${occurrenceId}`;
      if (!row || !business) return fail(404, 'schedule_business_run_not_found');
      if (!['queued', 'running'].includes(business.state)) return;
      await sql`UPDATE schedule_business_runs SET state=${state},result=${JSON.stringify(result)} WHERE occurrence_id=${occurrenceId}`;
      await sql`UPDATE schedule_occurrences SET state=${state},result=${JSON.stringify({ ...JSON.parse(row.result ?? '{}'), business_state: state, business_result: result })},
        finished_at=${this.clock()} WHERE id=${occurrenceId}`;
      if (state === 'succeeded') { await sql`UPDATE schedules SET last_success=${this.clock()} WHERE id=${row.schedule_id}`; }
      await this.audit(sql, row, 'business.' + state, null, row.source, { run_id: row.run_id });
    });
  }
  /** Chats the actor may name as a subscription's destination without registering them first (#330): a private chat of the
   * actor's own with read access to the project, or a group whose assistant the actor manages and whose scope reaches it. */
  async chatDestinations(actor: ActorContext, project: string): Promise<Json[]> {
    const usable = async (check: () => Promise<unknown>) => { try { await check(); return true; } catch (error) { if (error instanceof HttpError) return false; throw error; } };
    const channels = this.channels, chosen: Row[] = [];
    for (const chat of await channelAll(this.store, "SELECT c.* FROM channel_personal_owners o JOIN channel_chats c ON c.id=o.chat_id WHERE o.principal_id=? AND c.chat_type='p2p'", actor.principal_id))
      if (await usable(async () => { await channels.schedules.owner(await channels.employees.chat(chat.id), actor.principal_id); authorize(actor, 'tasks.read', { project_id: project }); await channels.assertApplicationProject(chat, project); })) chosen.push(chat);
    for (const chat of await channelAll(this.store, "SELECT c.* FROM channel_service_bindings b JOIN channel_chats c ON c.id=b.chat_id WHERE b.enabled=1 AND c.chat_type='group'"))
      if (await usable(async () => {
        const binding = await channels.serviceBindings.canView(actor, chat.id);
        if (!binding || !await channels.serviceBindings.reachable(await channels.serviceBindings.assertUsable(binding), project, ['tasks.read'])) fail(403, 'schedule_destination_unavailable');
      })) chosen.push(chat);
    const result: Json[] = [];
    for (const chat of chosen) result.push({ id: 'chat:' + chat.id, type: chat.chat_type, chat_id: chat.chat_id, name: await this.chatName(chat.id) });
    return result;
  }
  /** A destination chat's name (#1360): a group's Feishu name or the private chat person's, as stored; null when none is known. */
  private async chatName(id: string | undefined): Promise<string | null> {
    return (id ? String((await chatProfile(this.store, id)).display_name ?? '') : '') || null;
  }
  /** A chosen chat ('chat:<id>') is registered for this project and registrant when saved, with every check of a registration;
   * the saved subscription keeps the registered destination. Previews only check that the chat may be chosen. */
  private async chosen(actor: ActorContext, project: string, id: string, register = true): Promise<string> {
    if (!id.startsWith('chat:')) return id;
    if (!register) { if (!(await this.chatDestinations(actor, project)).some(d => d.id === id)) fail(403, 'schedule_destination_unavailable'); return id; }
    return await this.channels.registeredDestination(actor, id.slice(5), { project_id: project });
  }
  /** Validates any optional `filter_script` in QuickJS WASM sandbox strictly outside the DB command transaction. */
  private async prepareSubscriptionScript(command: ManagementCommand): Promise<void> {
    if (!['notification.register', 'subscription.update'].includes(command.operation)) return;
    const sub = (command.arguments as Json | undefined)?.subscription as Json | undefined;
    if (!sub || typeof sub !== 'object') return;
    const normalized = normalizeOptionalFilterScript(sub.filter_script);
    if (!normalized) return;
    const checked = await validateFilterScript(normalized);
    if (!checked.valid) {
      fail(400, 'channel_event_filter_script_invalid', 'filter_script', {
        detail: checked.reason,
        error_code: checked.error_code,
        line: checked.line ?? null,
        column: checked.column ?? null,
      });
    }
  }
  /** A subscription's chosen chat is registered before its command's transaction (the registration is a chat outbox row);
   * `chosen` checks it again in the transaction and finds it by its key. A command that fails after leaves it unused. */
  private async registerChosen(actor: ActorContext, command: ManagementCommand, key: string): Promise<void> {
    const project = command.target.project_id, destination = ((command.arguments as Json | undefined)?.subscription as Json | undefined)?.destination_id;
    if (!['notification.register', 'subscription.update'].includes(command.operation) || !project || typeof destination !== 'string' || !destination.startsWith('chat:')) return;
    if ((await this.store.pg.sql`SELECT 1 FROM schedule_operations WHERE effect_key=${key}`).length) return;
    await this.channels.registerDestination(actor, destination.slice(5), { project_id: project });
  }
  /** The project's automation principal, which a project plan's actor_id "auto" stands for. */
  private projectService(project: string): string | undefined { return projectServicePrincipal(this.store, project); }
  private static auto(value: unknown): boolean {
    return !!value && typeof value === 'object' && (value as Json).kind === 'project' && (value as Json).actor_id === 'auto';
  }
  /**
   * A registration whose plan says actor_id "auto" for a project without a service identity creates it first, as the
   * console's schedule panel does (#851), in its own PostgreSQL transaction before the registration transaction. A registration that
   * then fails leaves the identity for the next one.
   */
  private async prepareIdentities(actor: ActorContext, command: ManagementCommand, key: string): Promise<void> {
    const project = command.target.project_id, plan = (command.arguments as Json | undefined)?.plan;
    if (command.operation !== 'schedule.register' || !project || !ScheduleService.auto(plan) || this.projectService(project)) return;
    if ((await this.store.pg.sql`SELECT 1 FROM schedule_operations WHERE effect_key=${key}`).length) return;
    await this.management.scope(actor, project, 'schedules.manage');
    authorize(actor, 'config.write', { project_id: project });
    await createProjectServicePrincipal(this.store, actor, project, '项目定时检查');
  }
  /** A new plan's shorthand identities: 'self' is the actor, and a project plan's actor_id "auto" the project's service identity
   * (prepareIdentities created it when missing; a preview rehearses it). Registration and preview both use this. */
  private resolveIdentities(actor: ActorContext, project: string, value: unknown, rehearse = false): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const next = { ...value } as Json;
    if (next.owner_id === 'self') next.owner_id = actor.principal_id;
    if (next.maintainer_id === 'self') next.maintainer_id = actor.principal_id;
    if (next.kind === 'personal' && next.actor_id === 'self') next.actor_id = actor.principal_id;
    if (ScheduleService.auto(next)) {
      authorize(actor, 'config.write', { project_id: project });
      next.actor_id = this.projectService(project)
        ?? (rehearse ? rehearseProjectServicePrincipal(this.store, actor, project, '项目定时检查') : fail(409, 'schedule_service_identity_missing'));
    }
    return next;
  }
  validatePlan(actor: ActorContext, project: string, value: unknown, existing?: Row): { plan: Plan; grant: Row; execution: ActorContext } {
    validate(planSchema, value); const plan = value as Plan;
    if (!this.handlers.has(plan.workflow)) fail(400, 'schedule_workflow_unsupported');
    if (existing && (plan.kind !== existing.kind || plan.actor_id !== existing.actor_id || plan.owner_id !== existing.owner_id)) fail(403, 'schedule_identity_immutable');
    if (!!plan.cron === !!plan.interval_ms || plan.end_at !== undefined && plan.end_at <= plan.start_at) fail(400, 'invalid_schedule_recurrence');
    localParts(this.clock(), plan.timezone); if (plan.cron) parseCron(plan.cron);
    if (plan.enabled && nextTime(plan, this.clock()) === null) fail(400, 'schedule_has_no_future_occurrence');
    if (plan.workflow === 'manager.check') {
      if (Object.keys(plan.parameters).some(k => k !== 'instruction' && k !== 'file_issues' && k !== 'mode')) fail(400, 'invalid_schedule_parameters');
      const instruction = plan.parameters.instruction;
      if (instruction !== undefined && (typeof instruction !== 'string' || instruction.length > 4000)) fail(400, 'invalid_schedule_parameters');
      if (plan.parameters.file_issues !== undefined && typeof plan.parameters.file_issues !== 'boolean') fail(400, 'invalid_schedule_parameters');
      if (plan.parameters.mode !== undefined && plan.parameters.mode !== 'default' && plan.parameters.mode !== 'overview_caretaking') fail(400, 'invalid_schedule_parameters');
    }
    const grant = this.grants(actor, plan, project, existing), tenant = this.store.directory.project(project)!.tenant_id;
    const execution = this.actor({ tenant_id: tenant, project_id: project, grant_snapshot: JSON.stringify(grant) }, plan);
    return { plan, grant, execution };
  }
  async pause(sql: Queryable, row: Row, reason: string): Promise<void> {
    await sql`UPDATE schedules SET state='paused',reason=${reason},revision=revision+1,updated_at=${this.clock()} WHERE id=${row.id} AND state='active'`;
    await this.audit(sql, row, 'paused', null, 'security_recheck', { reason });
  }
  /** A project's plan; `lock` holds its row for the caller's transaction, so a change of it waits for this one. */
  private async schedule(sql: Queryable, project: string, id: string, lock = false): Promise<Row> {
    const [row] = await sql`SELECT * FROM schedules WHERE id=${id ?? null} AND project_id=${project ?? null} ${lock ? sql`FOR UPDATE` : sql``}`;
    if (!row) return fail(404, 'schedule_not_found'); return row;
  }
  private owned(actor: ActorContext, row: Row): void {
    if (row.kind === 'personal' && row.owner_id !== actor.principal_id) fail(403, 'personal_schedule_owner_required');
    if (row.kind === 'project') authorize(actor, 'config.write', { project_id: row.project_id });
  }
  /** A later tick or run-now must not stack on a check that is still queued, running, or waiting on active runtime progress.
   *  Finished tasks and parked human-intervention states (waiting_permission, waiting_configuration, waiting_environment,
   *  waiting_publication, needs_replan, needs_help, paused) are not busy, so a single stalled run never wedges future ticks.
   *  Only active occurrences, runs, events, or tasks are considered, so a long history of finished checks is not scanned. */
  async busyManagerCheck(sql: Queryable, scheduleId: string, projectId: string): Promise<boolean> {
    const taskKey = `${projectId}:task.request:`;
    const [row] = await sql`SELECT EXISTS(
        SELECT 1 FROM schedule_occurrences o
        WHERE o.schedule_id=${scheduleId} AND o.state IN ('pending','retry','running','dispatched')
      ) OR EXISTS(
        SELECT 1 FROM schedule_business_runs b
        JOIN schedule_occurrences o ON o.id=b.occurrence_id
        WHERE o.schedule_id=${scheduleId} AND b.state NOT IN ${sql.unsafe(terminalRunStates)}
      ) OR EXISTS(
        SELECT 1 FROM dispatch_events e
        WHERE e.repository_id=${projectId} AND e.type='schedule.due' AND e.state IN ('pending','dispatching')
          AND EXISTS(SELECT 1 FROM schedule_occurrences o WHERE o.schedule_id=${scheduleId} AND o.id=e.facts::jsonb->>'occurrence_id')
      ) OR EXISTS(
        SELECT 1 FROM tasks t
        WHERE t.status IN ${sql.unsafe(activeScheduledTaskStatuses)}
          AND t.unique_key LIKE ${taskKey + '%'}
          AND EXISTS(SELECT 1 FROM schedule_occurrences o WHERE o.schedule_id=${scheduleId} AND t.unique_key=${taskKey} || o.id)
      ) AS busy`;
    return !!row!.busy;
  }
  /** Moves prior stalled tasks of the same scheduled check out of 待处理 when a newer occurrence dispatches, so old
   *  waiting_permission/waiting_configuration/waiting_environment/needs_* rows cannot wake up later as duplicates.
   *  Runs in the dispatching transaction (`sql`), so the supersede commits or rolls back with the new run. */
  async supersedeStalledManagerCheckTasks(sql: Queryable, scheduleId: string, projectId: string, newOccurrenceId: string): Promise<string[]> {
    const taskKey = `${projectId}:task.request:`;
    const stalled = await sql`SELECT t.id, t.repository_id, t.status, t.error_code, o.id AS occurrence_id
         FROM tasks t
         JOIN schedule_occurrences o ON o.schedule_id=${scheduleId} AND t.unique_key=${taskKey} || o.id
        WHERE t.status IN ${sql.unsafe(supersedableStalledTaskStatuses)}
          AND t.unique_key LIKE ${taskKey + '%'}
          AND o.id<>${newOccurrenceId}`;
    if (!stalled.length) return [];
    const at = new Date(this.clock()).toISOString();
    const superseded: string[] = [];
    for (const row of stalled) {
      const taskId = String(row.id), prevStatus = String(row.status), prevCode = row.error_code ?? null;
      if ((await sql`SELECT 1 FROM task_claims WHERE task_id=${taskId}`).length) continue;
      // updated_at stays, as in ObsoleteSweep (#713); the task change itself ends a permission wait (taskChanged).
      const changed = await updateTask(this.store, taskId, { status: 'cancelled', claim_token: null, error_code: 'obsolete_superseded', next_run_at: 0 },
        sql => sql`status=${prevStatus}`);
      if (!changed) continue;
      const was = `原状态 ${prevStatus}${prevCode ? `（${prevCode}）` : ''}`;
      const record = {
        rule: 'superseded',
        previous_status: prevStatus,
        previous_error_code: prevCode,
        status: 'cancelled',
        code: 'obsolete_superseded',
        schedule_id: scheduleId,
        newer_occurrence_id: newOccurrenceId,
      };
      await traceEvent(this.store, taskId, 'obsolete_dismissed', record, null, 'framework');
      await insertTaskLog(this.store, { id: taskId, repository_id: row.repository_id }, JSON.stringify({
        type: 'obsolete',
        ...record,
        detail: `同一计划已进入新周期（${newOccurrenceId}），此前停滞的旧巡检任务已自动移出待处理；${was}，可手动重试。`,
      }), at);
      superseded.push(taskId);
    }
    return superseded;
  }
  async occurrence(sql: Queryable, row: Row, key: string, logical: number, source: string, state = 'pending', reason?: string, initiator?: string): Promise<Row> {
    const [previous] = await sql`SELECT * FROM schedule_occurrences WHERE schedule_id=${row.id} AND logical_key=${key}`;
    if (previous) return previous;
    const id = 'occ_' + parameterHash([row.id, key]), plan = JSON.parse(row.spec) as Plan, run = 'run_' + parameterHash(id);
    const currentActor = this.actor(row, plan);
    const authorization = { actor_id: row.actor_id, initiator: initiator ?? row.creator_id, authorization_revision: currentActor.authorization_revision, grant_snapshot: JSON.parse(row.grant_snapshot), source };
    // The policy as its copy had it (the columns the management revision hashes), in the old row shape.
    const policy = await readPolicy(this.store, row.project_id), [rules] = await sql`SELECT sha,files FROM repository_rule_sources WHERE repository_id=${row.project_id}`;
    const config = { policy: policy && Object.fromEntries(policyCopyColumns.map(column => [column, policy[column]])), work: plan.workflow, work_settings: policy?.work_settings ?? null,
      rules: rules ? { sha: rules.sha, files: rules.files } : undefined, management_revision: await this.management.revision({ project_id: row.project_id }) };
    // Snapshots contain configuration and references, never account or model credentials. A peer that made the same
    // occurrence first keeps it: the logical key and the derived id are unique.
    const [created] = await sql`INSERT INTO schedule_occurrences(id,schedule_id,tenant_id,project_id,revision,logical_key,logical_at,scheduled_at,source,snapshot,"authorization",run_id,state,reason)
      VALUES(${id},${row.id},${row.tenant_id},${row.project_id},${row.revision},${key},${logical},${this.clock()},${source},${JSON.stringify({ plan, config })},${JSON.stringify(authorization)},
        ${run},${state},${reason ?? null}) ON CONFLICT DO NOTHING RETURNING *`;
    if (!created) return (await sql`SELECT * FROM schedule_occurrences WHERE schedule_id=${row.id} AND logical_key=${key}`)[0]!;
    await this.audit(sql, row, 'occurrence.' + state, null, source, { occurrence_id: id, run_id: run, logical_at: logical, reason });
    return created;
  }
  private command(actor: ActorContext, command: ManagementCommand, key: string): Promise<Json> {
    return this.store.pg.transaction(async sql => {
      // Two executions of one command (a retry racing the first) run one after the other; the second finds the receipt.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'schedule-command:' + key}, 0))`;
      const [previous] = await sql`SELECT result FROM schedule_operations WHERE effect_key=${key}`; if (previous) return JSON.parse(previous.result);
      this.management.expectRevision(command.target, command.expected_revision, await this.management.revision(command.target));
      const project = command.target.project_id, args = command.arguments as any, operation = command.operation;
      await this.management.scope(actor, project, 'schedules.manage');
      let result: Json;
      if (operation === 'schedule.register' || operation === 'schedule.update') {
        const old = operation === 'schedule.update' ? await this.schedule(sql, project, args.id, true) : undefined;
        if (old) { this.owned(actor, old); if (old.state === 'deleted' || old.revision !== args.revision) fail(409, 'schedule_revision_conflict'); }
        const inputPlan = old ? args.plan : this.resolveIdentities(actor, project, args.plan);
        const { plan, grant, execution } = this.validatePlan(actor, project, inputPlan, old), id = old?.id ?? randomId(), now = this.clock();
        await this.executionScope(project, sql);
        if (old) await sql`UPDATE schedules SET spec=${JSON.stringify(plan)},maintainer_id=${plan.maintainer_id},grant_snapshot=${JSON.stringify(grant)},approver_id=${grant.approver_id},
          authorization_revision=${execution.authorization_revision},revision=revision+1,state=${plan.enabled ? 'active' : 'paused'},reason=NULL,next_at=${nextTime(plan, now)},updated_at=${now}
          WHERE id=${id}`;
        else await sql`INSERT INTO schedules(id,tenant_id,project_id,creator_id,owner_id,maintainer_id,actor_id,kind,approver_id,authorization_revision,grant_snapshot,spec,revision,state,next_at,created_at,updated_at)
          VALUES(${id},${this.store.directory.project(project)!.tenant_id},${project},${actor.principal_id},${plan.owner_id},${plan.maintainer_id},${plan.actor_id},${plan.kind},
            ${grant.approver_id},${execution.authorization_revision},${JSON.stringify(grant)},${JSON.stringify(plan)},1,${plan.enabled ? 'active' : 'paused'},${nextTime(plan, now)},${now},${now})`;
        const row = await this.schedule(sql, project, id); await this.audit(sql, row, operation, actor, key); result = { schedule: await this.view(sql, row) };
      } else if (operation.startsWith('schedule.')) {
        const row = await this.schedule(sql, project, args.id, true), plan = JSON.parse(row.spec) as Plan; this.owned(actor, row);
        if (row.revision !== args.revision || row.state === 'deleted') fail(409, 'schedule_revision_conflict');
        if (operation === 'schedule.run-now') {
          if (row.state !== 'active') fail(409, 'schedule_not_active'); await this.checkedActor(row, plan, sql);
          if (plan.workflow === 'manager.check' && await this.busyManagerCheck(sql, row.id, project)) fail(409, 'schedule_occurrence_in_progress');
          result = { occurrence: await this.occurrence(sql, row, 'manual:' + key, this.clock(), 'run-now:' + actor.principal_id, 'pending', undefined, actor.principal_id) };
        } else {
          const state = operation === 'schedule.delete' ? 'deleted' : operation === 'schedule.resume' ? 'active' : 'paused';
          if (state === 'active') await this.checkedActor(row, plan, sql);
          plan.enabled = state === 'active';
          await sql`UPDATE schedules SET state=${state},reason=${state === 'active' ? null : 'user_' + state},spec=${JSON.stringify(plan)},
            next_at=${state === 'active' ? nextTime(plan, this.clock()) : row.next_at},revision=revision+1,updated_at=${this.clock()} WHERE id=${row.id}`;
          if (state !== 'active') await sql`UPDATE notification_outbox SET state='blocked',last_error='schedule_not_active' WHERE schedule_id=${row.id} AND state IN ('pending','retry')`;
          await this.audit(sql, row, operation, actor, key); result = { schedule: await this.view(sql, await this.schedule(sql, project, row.id)) };
        }
      } else if (operation === 'notification.retry') {
        const [row] = await sql`SELECT * FROM notification_outbox WHERE id=${args.id ?? null} AND project_id=${project} FOR UPDATE`;
        if (!row || !['dead', 'unknown'].includes(row.state)) fail(409, 'notification_not_retryable');
        const sub = await this.findSubscriptionForDelivery(sql, row!.subscription_id);
        if (row!.schedule_id) this.owned(actor, await this.schedule(sql, project, row!.schedule_id));
        else if (!sub || !(await this.canManageSubscriptionRow(actor, sub))) fail(403, 'subscription_owner_required');
        if (row!.state === 'unknown' && args.acknowledge_unknown !== true) fail(409, 'notification_duplicate_risk_acknowledgement_required');
        const scopes = await budgetScopes(sql, { ...row!, schedule_id: row!.schedule_id ?? row!.subscription_id }, await this.notificationPlan(sql, row!));
        if (row!.manual_retries >= Math.min(...scopes.map(s => s.limits.manual_retries))) fail(409, 'notification_manual_retry_budget_exhausted');
        await this.deliveryGuard(row!, sub);
        await sql`UPDATE notification_outbox SET state='retry',manual_retries=manual_retries+1,next_attempt=${this.clock()},last_error='manual_retry' WHERE id=${row!.id}`;
        await this.audit(sql, { ...row!, revision: 0 }, operation, actor, key, { possible_duplicate: row!.state === 'unknown' }); result = { id: row!.id, state: 'retry', sent: false };
      } else result = await this.subscriptionCommand(sql, actor, project, operation, args, key);
      await sql`INSERT INTO schedule_operations VALUES(${key},${project},${JSON.stringify(result)})`; return result;
    });
  }
  private async canManageSubscriptionRow(actor: ActorContext, row: Row): Promise<boolean> {
    if (row.state === 'deleted') return false;
    if ('delivery_mode' in row) {
      if (row.kind === 'personal') return String(row.owner_id ?? row.created_by) === actor.principal_id;
      if (String(row.created_by) === actor.principal_id) return true;
      return this.channels.eventSubscriptions.canManageChat(actor, String(row.chat_id));
    }
    return String(row.principal_id) === actor.principal_id;
  }
  private async validateSubscription(actor: ActorContext, project: string, input: unknown, register = true) {
    const normalizedInput = input && typeof input === 'object' && !Array.isArray(input) && Array.isArray((input as Json).events)
      ? {
          ...(input as Json),
          events: [...new Set(((input as Json).events as unknown[]).map(e => typeof e === 'string' ? (normalizeChannelEventType(e) ?? e) : e))],
        }
      : input;
    validate(subscriptionSchema, normalizedInput); const spec = normalizedInput as SubscriptionSpec;
    if (spec.project_scope === 'all_accessible') fail(400, 'subscription_project_scope_required');
    // Each project has an independent authorization and subscription cursor.
    if (spec.projects.length !== 1 || spec.projects[0] !== project) fail(400, 'subscription_project_scope_required');
    const deliveryMode: DeliveryMode = validateDeliveryMode(spec.delivery_mode, 'direct_template');
    localParts(this.clock(), spec.timezone);
    if (!!spec.quiet_start !== !!spec.quiet_end || [spec.quiet_start, spec.quiet_end].some(v => v !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) || spec.quiet_start && spec.quiet_start === spec.quiet_end) fail(400, 'invalid_subscription_quiet_hours');
    const filters = validateFilters(spec.filters);
    const personalFilters = validatePersonalEventFilters(spec.personal_filters);
    const filterScript = normalizeOptionalFilterScript(spec.filter_script);
    const timing = validateSubscriptionTimingAndBudgets(spec as unknown as Json, this.clock(), deliveryMode);
    const rawPrompt = typeof spec.prompt === 'string' ? spec.prompt.trim() : '';
    let prompt = '';
    if (deliveryMode === 'assistant_readonly') {
      if (!rawPrompt) fail(400, 'invalid_field', 'prompt');
      prompt = rawPrompt.slice(0, CHANNEL_EVENT_LIMITS.max_prompt_length);
    } else if (rawPrompt) {
      prompt = rawPrompt.slice(0, CHANNEL_EVENT_LIMITS.max_prompt_length);
    }
    const previewChat = !register && spec.destination_id.startsWith('chat:');
    spec.destination_id = await this.chosen(actor, project, spec.destination_id, register);
    // Chosen chats are authorized above; a read-only preview must not materialize a registration.
    const chat = previewChat ? await this.channels.employees.chat(spec.destination_id.slice(5)) : await this.destinationChat(spec.destination_id);
    if (chat.chat_type !== 'p2p' && hasAnyPersonalFilterKey(personalFilters)) {
      fail(403, 'channel_event_personal_filters_p2p_only', 'personal_filters');
    }
    if (chat.chat_type === 'p2p' && hasPositivePersonalFilters(personalFilters)) {
      const gh = this.channels.eventSubscriptions.resolveGitHubIdentitySummary(actor.principal_id);
      if (!gh.bound) fail(400, 'github_identity_required', 'personal_filters');
    }
    const event = previewChat ? chat : (await this.destination(spec.destination_id, project)).event;
    const normalizedSpec: SubscriptionSpec = {
      ...spec,
      delivery_mode: deliveryMode,
      project_scope: 'selected',
      prompt,
      filters,
      personal_filters: personalFilters,
      filter_script: filterScript,
      aggregate_ms: timing.aggregate_ms,
      cooldown_ms: timing.cooldown_ms,
      quiet_policy: timing.quiet_policy,
      max_triggers_per_day: timing.max_triggers_per_day,
      max_script_error_escalations_per_day: timing.max_script_error_escalations_per_day,
    };
    return {
      spec: normalizedSpec,
      chat,
      destination: { id: spec.destination_id, type: event.chat_type, chat_id: event.chat_id },
    };
  }
  private async subscriptionCommand(sql: Queryable, actor: ActorContext, project: string, operation: string, args: any, key: string): Promise<Json> {
    let [oldUnified] = args.id
      ? await sql`SELECT * FROM channel_event_subscriptions WHERE id=${args.id} AND project_ids @> ARRAY[${project}]::text[] FOR UPDATE`
      : [];
    if (args.id && !oldUnified) {
      const [allAcc] = await sql`SELECT * FROM channel_event_subscriptions
        WHERE id=${args.id} AND project_scope='all_accessible' AND kind='personal' AND owner_id=${actor.principal_id} FOR UPDATE`;
      if (allAcc && await this.channels.eventSubscriptions.canAccessAllAccessibleProject(allAcc, project)) {
        oldUnified = allAcc;
      }
    }
    const [oldLegacy] = args.id && !oldUnified
      ? await sql`SELECT * FROM notification_subscriptions WHERE id=${args.id} AND project_id=${project} FOR UPDATE`
      : [];
    const old = oldUnified ?? oldLegacy;
    if (args.id && !old) fail(404, 'subscription_not_found');
    if (old && (!(await this.canManageSubscriptionRow(actor, old)) || Number(old.revision) !== args.revision || old.state === 'deleted')) {
      fail(409, 'subscription_revision_conflict');
    }
    if (oldUnified && oldUnified.project_scope === 'all_accessible' && operation === 'subscription.update') {
      fail(400, 'subscription_project_scope_required');
    }

    // Legacy unmigrated row fallback (Slice 3A rollback/rolling-upgrade safety).
    if (oldLegacy && !oldUnified) {
      if (operation === 'subscription.update') {
        const { spec } = await this.validateSubscription(actor, project, args.subscription);
        const now = this.clock();
        await sql`UPDATE notification_subscriptions SET spec=${JSON.stringify(spec)},revision=revision+1,state=${spec.enabled ? 'active' : 'paused'},reason=NULL,updated_at=${now} WHERE id=${oldLegacy.id}`;
        const [row] = await sql`SELECT * FROM notification_subscriptions WHERE id=${oldLegacy.id}`;
        await sql`UPDATE notification_outbox SET state='blocked',last_error='subscription_revoked_or_changed' WHERE subscription_id=${oldLegacy.id} AND state IN ('pending','retry')`;
        await this.audit(sql, { ...row!, actor_id: actor.principal_id }, operation, actor, key);
        return { subscription: this.subscriptionView(row!) };
      }
      const state = operation === 'subscription.delete' ? 'deleted' : operation === 'subscription.resume' ? 'active' : 'paused';
      const spec = JSON.parse(String(oldLegacy.spec));
      if (state === 'active') await this.destination(spec.destination_id, project);
      spec.enabled = state === 'active';
      await sql`UPDATE notification_subscriptions SET state=${state},spec=${JSON.stringify(spec)},reason=${state === 'active' ? null : 'user_' + state},revision=revision+1,updated_at=${this.clock()} WHERE id=${oldLegacy.id}`;
      if (state === 'deleted') await deleteEventFeedCursor(sql, notificationSubscriptionConsumerId(String(oldLegacy.id)));
      await sql`UPDATE notification_outbox SET state='blocked',last_error='subscription_revoked_or_changed' WHERE subscription_id=${oldLegacy.id} AND state IN ('pending','retry')`;
      await this.audit(sql, { ...oldLegacy, actor_id: actor.principal_id }, operation, actor, key);
      return { subscription: this.subscriptionView((await sql`SELECT * FROM notification_subscriptions WHERE id=${oldLegacy.id}`)[0]!) };
    }

    // Unified single-source-of-truth writes into `channel_event_subscriptions`.
    if (operation === 'notification.register' || operation === 'subscription.update') {
      const { spec, chat } = await this.validateSubscription(actor, project, args.subscription);
      const id = oldUnified ? String(oldUnified.id) : randomId();
      const now = this.clock();
      const deliveryMode: DeliveryMode = spec.delivery_mode ?? 'direct_template';
      const sealedPrompt = this.store.secrets.seal({ prompt: spec.prompt ?? '' }, 'channel-event-sub:' + id);
      const kind = chat.chat_type === 'p2p' ? 'personal' : 'group';
      const ownerId = kind === 'personal' ? actor.principal_id : null;

      if (oldUnified) {
        const prevMode: DeliveryMode = oldUnified.delivery_mode === 'direct_template' ? 'direct_template' : 'assistant_readonly';
        const modeChanged = prevMode !== deliveryMode;
        const scriptChanged = (spec.filter_script ?? null) !== (oldUnified.filter_script ?? null);
        const nextPersonalFilters = kind === 'personal'
          ? (args.subscription?.personal_filters !== undefined
              ? (spec.personal_filters ?? {})
              : this.channels.eventSubscriptions.parseSpec(oldUnified).personal_filters)
          : {};
        await sql`UPDATE channel_event_subscriptions
          SET chat_id=${String(chat.id)}, kind=${kind}, owner_id=${ownerId}, name=${spec.name},
              delivery_mode=${deliveryMode}, destination_id=${spec.destination_id}, prompt=${sealedPrompt},
              filter_script=${spec.filter_script ?? null}, project_scope='selected', projects=${JSON.stringify(spec.projects)},
              events=${JSON.stringify(spec.events)}, filters=${JSON.stringify(spec.filters ?? {})},
              personal_filters=${JSON.stringify(nextPersonalFilters)}::text::jsonb,
              timezone=${spec.timezone}, aggregate_ms=${spec.aggregate_ms}, cooldown_ms=${spec.cooldown_ms ?? 0},
              quiet_start=${spec.quiet_start ?? null}, quiet_end=${spec.quiet_end ?? null},
              quiet_policy=${spec.quiet_policy ?? 'defer'}, max_triggers_per_day=${spec.max_triggers_per_day ?? CHANNEL_EVENT_LIMITS.default_triggers_per_day_direct},
              max_script_error_escalations_per_day=${spec.max_script_error_escalations_per_day ?? CHANNEL_EVENT_LIMITS.default_script_error_escalations_per_day},
              revision=revision+1, state=${spec.enabled ? 'active' : 'paused'}, reason=${spec.enabled ? null : 'user_paused'}, updated_at=${now}
          WHERE id=${id}`;
        await sql`UPDATE notification_outbox SET state='blocked',last_error='subscription_revoked_or_changed'
          WHERE subscription_id=${id} AND state IN ('pending','retry')`;
        if (deliveryMode === 'direct_template' && modeChanged) {
          const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS n FROM channel_event_feed`;
          await advanceEventFeedCursor(sql, notificationSubscriptionConsumerId(id), Number(maxRow?.n ?? 0), now);
          await sql`UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=${now}
            WHERE subscription_id=${id} AND state='pending'`;
        } else if (deliveryMode === 'assistant_readonly' && modeChanged) {
          await deleteEventFeedCursor(sql, notificationSubscriptionConsumerId(id));
        } else if (deliveryMode === 'assistant_readonly') {
          const pending = await sql`SELECT id, project_id, event_type, event_payload FROM channel_event_deliveries WHERE subscription_id=${id} AND state='pending' FOR UPDATE`;
          const nextRev = Number(oldUnified.revision) + 1;
          for (const item of pending) {
            let payload: Json = {};
            try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
            const stillOk = matchStage1({ projects: spec.projects, events: spec.events, filters: spec.filters ?? {} }, {
              project_id: String(item.project_id), event_type: String(item.event_type), payload,
            });
            if (!stillOk) {
              await sql`UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=${now} WHERE id=${String(item.id)}`;
            } else if (scriptChanged) {
              await sql`UPDATE channel_event_deliveries SET subscription_revision=${nextRev}, script_digest=NULL, updated_at=${now} WHERE id=${String(item.id)}`;
            } else {
              await sql`UPDATE channel_event_deliveries SET subscription_revision=${nextRev}, updated_at=${now} WHERE id=${String(item.id)}`;
            }
          }
        }
        await sql`UPDATE channel_event_script_proposals SET status='expired' WHERE subscription_id=${id} AND status='pending'`;
      } else {
        const initialPersonalFilters = kind === 'personal' ? (spec.personal_filters ?? {}) : {};
        await sql`INSERT INTO channel_event_subscriptions
          (id, chat_id, kind, owner_id, created_by, name, delivery_mode, destination_id, prompt, filter_script,
           project_scope, projects, events, filters, personal_filters, has_semantic_filter, timezone, aggregate_ms, cooldown_ms,
           quiet_start, quiet_end, quiet_policy, max_triggers_per_day, max_script_error_escalations_per_day,
           write_policy, state, reason, revision, conversation_id, last_triggered_at, created_at, updated_at)
          VALUES (
            ${id}, ${String(chat.id)}, ${kind}, ${ownerId}, ${actor.principal_id},
            ${spec.name}, ${deliveryMode}, ${spec.destination_id}, ${sealedPrompt}, ${spec.filter_script ?? null},
            'selected', ${JSON.stringify(spec.projects)}, ${JSON.stringify(spec.events)}, ${JSON.stringify(spec.filters ?? {})},
            ${JSON.stringify(initialPersonalFilters)}::text::jsonb, 0,
            ${spec.timezone}, ${spec.aggregate_ms}, ${spec.cooldown_ms ?? 0},
            ${spec.quiet_start ?? null}, ${spec.quiet_end ?? null}, ${spec.quiet_policy ?? 'defer'},
            ${spec.max_triggers_per_day ?? CHANNEL_EVENT_LIMITS.default_triggers_per_day_direct},
            ${spec.max_script_error_escalations_per_day ?? CHANNEL_EVENT_LIMITS.default_script_error_escalations_per_day},
            'read_only', ${spec.enabled ? 'active' : 'paused'}, ${spec.enabled ? null : 'user_paused'}, 1,
            ${null}, ${null}, ${now}, ${now}
          )`;
        if (deliveryMode === 'direct_template') {
          const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS n FROM channel_event_feed`;
          await advanceEventFeedCursor(sql, notificationSubscriptionConsumerId(id), Number(maxRow?.n ?? 0), now);
        }
      }
      const [row] = await sql`SELECT * FROM channel_event_subscriptions WHERE id=${id}`;
      await this.audit(sql, { ...row!, project_id: project, actor_id: actor.principal_id }, operation, actor, key);
      return { subscription: await this.unifiedSubscriptionView(row!, project, actor) };
    }

    const state = operation === 'subscription.delete' ? 'deleted' : operation === 'subscription.resume' ? 'active' : 'paused';
    const now = this.clock();
    if (state === 'active') {
      const destId = oldUnified!.destination_id ? String(oldUnified!.destination_id) : ('chat:' + String(oldUnified!.chat_id));
      await this.resolveDeliveryDestination(destId, project, oldUnified!.owner_id ? String(oldUnified!.owner_id) : String(oldUnified!.created_by));
      if (oldUnified!.kind === 'personal') {
        const parsedOld = this.channels.eventSubscriptions.parseSpec(oldUnified!);
        if (hasPositivePersonalFilters(parsedOld.personal_filters)) {
          const ownerId = String(oldUnified!.owner_id ?? oldUnified!.created_by);
          if (!this.channels.eventSubscriptions.resolveGitHubIdentitySummary(ownerId).bound) {
            fail(400, 'github_identity_required', 'personal_filters');
          }
        }
      }
    }
    await sql`UPDATE channel_event_subscriptions
      SET state=${state}, reason=${state === 'active' ? null : (state === 'deleted' ? null : 'user_' + state)},
          revision=revision+1, updated_at=${now}
      WHERE id=${String(oldUnified!.id)}`;
    if (state === 'deleted') {
      await deleteEventFeedCursor(sql, notificationSubscriptionConsumerId(String(oldUnified!.id)));
      await sql`UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_deleted', updated_at=${now}
        WHERE subscription_id=${String(oldUnified!.id)} AND state='pending'`;
    }
    await sql`UPDATE notification_outbox SET state='blocked',last_error='subscription_revoked_or_changed'
      WHERE subscription_id=${String(oldUnified!.id)} AND state IN ('pending','retry')`;
    await sql`UPDATE channel_event_script_proposals SET status='expired' WHERE subscription_id=${String(oldUnified!.id)} AND status='pending'`;
    await this.audit(sql, { ...oldUnified!, project_id: project, actor_id: actor.principal_id }, operation, actor, key);
    const [updated] = await sql`SELECT * FROM channel_event_subscriptions WHERE id=${String(oldUnified!.id)}`;
    return { subscription: await this.unifiedSubscriptionView(updated!, project, actor) };
  }
  subscriptionView(row: Row): Json {
    const spec = JSON.parse(String(row.spec));
    return {
      ...row,
      delivery_mode: spec.delivery_mode ?? 'direct_template',
      spec: { delivery_mode: 'direct_template', ...spec },
      unsubscribe: { operation: 'subscription.delete', arguments: { id: row.id, revision: row.revision } },
    };
  }
  async unifiedSubscriptionView(row: Row, project: string, actor?: ActorContext): Promise<Json> {
    const parsed = this.channels.eventSubscriptions.parseSpec(row);
    const chat = await channelGet(this.store, 'SELECT id, chat_id, chat_type FROM channel_chats WHERE id=?', String(row.chat_id));
    const chatName = await this.chatName(String(row.chat_id));
    const destinationId = row.destination_id ? String(row.destination_id) : ('chat:' + String(row.chat_id));
    const editable = actor ? await this.canManageSubscriptionRow(actor, row) : false;
    const projectEntries = parsed.projects.map(id => {
      const repo = this.store.directory.project(id);
      return { id, full_name: repo ? String(repo.full_name) : id };
    });
    const spec: SubscriptionSpec = {
      name: parsed.name,
      destination_id: destinationId,
      delivery_mode: parsed.delivery_mode,
      project_scope: parsed.project_scope,
      prompt: parsed.prompt,
      filter_script: parsed.filter_script,
      filters: parsed.filters,
      personal_filters: parsed.personal_filters,
      events: parsed.events,
      projects: parsed.projects,
      aggregate_ms: parsed.aggregate_ms,
      cooldown_ms: parsed.cooldown_ms,
      timezone: parsed.timezone,
      ...(parsed.quiet_start ? { quiet_start: parsed.quiet_start } : {}),
      ...(parsed.quiet_end ? { quiet_end: parsed.quiet_end } : {}),
      quiet_policy: parsed.quiet_policy,
      max_triggers_per_day: parsed.max_triggers_per_day,
      max_script_error_escalations_per_day: parsed.max_script_error_escalations_per_day,
      enabled: row.state === 'active',
    };
    const conversationTarget = actor ? await this.channels.conversationLinkTarget(actor, String(row.chat_id)) : 'daily';
    const conversationUrl = conversationTarget === 'daily'
      ? `#/conversations/${row.chat_id}?section=subscriptions`
      : conversationTarget === 'admin'
        ? `#/settings/feishu/conversations/${row.chat_id}?section=subscriptions`
        : null;
    return {
      id: row.id,
      project_id: project,
      principal_id: row.owner_id ?? row.created_by,
      chat_id: row.chat_id,
      feishu_chat_id: chat?.chat_id ?? null,
      chat_type: chat?.chat_type ?? (row.kind === 'personal' ? 'p2p' : 'group'),
      chat_name: chatName,
      kind: row.kind,
      delivery_mode: parsed.delivery_mode,
      project_scope: parsed.project_scope,
      personal_filters: parsed.personal_filters,
      destination_id: destinationId,
      has_filter_script: Boolean(parsed.filter_script),
      projects: projectEntries,
      project_ids: parsed.projects,
      multi_project: parsed.projects.length > 1,
      all_accessible: parsed.project_scope === 'all_accessible',
      conversation_url: conversationUrl,
      spec,
      revision: Number(row.revision),
      state: row.state,
      reason: row.reason ?? null,
      last_triggered_at: row.last_triggered_at != null ? Number(row.last_triggered_at) : null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      editable,
      unsubscribe: { operation: 'subscription.delete', arguments: { id: row.id, revision: Number(row.revision) } },
    };
  }
  async view(sql: Queryable, row: Row): Promise<Json> {
    const plan = JSON.parse(row.spec) as Plan;
    return { ...row, next_at: row.state === 'active' ? row.next_at : null, spec: plan, grant_snapshot: JSON.parse(row.grant_snapshot), parsed: { timezone: plan.timezone, recurrence: plan.cron ?? `每 ${plan.interval_ms} 毫秒`,
      dst: 'gap_skip_fold_first', misfire: plan.misfire, timezone_change: '新版本保存后仅影响新实例' }, future: row.state === 'active' ? previewTimes(plan, this.clock()) : [],
      supported: this.handlers.has(plan.workflow), handover: { maintainer_id: plan.maintainer_id, required: row.kind === 'project' && row.state === 'paused' },
      migration: (await sql`SELECT outcome,reason,chat_type,channel_schedule_id,created_at FROM schedule_migrations WHERE schedule_id=${row.id}`)[0] ?? null,
      latest: (await sql`SELECT id,state,reason,run_id,logical_at FROM schedule_occurrences WHERE schedule_id=${row.id} ORDER BY scheduled_at DESC,id DESC LIMIT 1`)[0] ?? null };
  }
  async query(actor: ActorContext, operation: string, project: string, args: any): Promise<Json> {
    if (!project) fail(400, 'project_target_required'); await this.management.scope(actor, project, 'schedules.manage');
    const sql = this.store.pg.sql;
    const revision = await this.management.revision({ project_id: project }), limit = args.limit ?? 20, offset = args.offset ?? 0;
    if (operation === 'preview_schedule') {
      const existing = args.schedule_id ? await this.schedule(sql, project, args.schedule_id) : undefined;
      if (existing) this.owned(actor, existing);
      const check = () => this.validatePlan(actor, project, existing ? args.plan : this.resolveIdentities(actor, project, args.plan, true), existing).plan;
      // #1362: "auto" previews as registration resolves it. When registration would create the project's service identity,
      // the preview creates and checks it in a savepoint that is then rolled back: the same rules, and nothing is left behind.
      const auto = !existing && ScheduleService.auto(args.plan), creates = auto && !this.projectService(project);
      const rehearse = (): Plan => {
        try { return this.store.directory.rehearsing(() => { throw new Rehearsal(check()); }); }
        catch (error) { if (error instanceof Rehearsal) return { ...error.plan, actor_id: 'auto' }; throw error; }
      };
      const plan = creates ? rehearse() : check();
      await this.executionScope(project);
      return { revision, plan, timezone: plan.timezone, future: previewTimes(plan, this.clock()), supported: this.handlers.has(plan.workflow),
        ...(auto ? { service_identity: creates ? { id: null, created_on_register: true } : { id: plan.actor_id, created_on_register: false } } : {}) };
    }
    if (operation === 'preview_subscription') {
      const { spec, chat, destination } = await this.validateSubscription(actor, project, args.subscription, false), now = this.clock();
      if (spec.filter_script) {
        const checked = await validateFilterScript(spec.filter_script);
        if (!checked.valid) {
          fail(400, 'channel_event_filter_script_invalid', 'filter_script', {
            detail: checked.reason,
            error_code: checked.error_code,
            line: checked.line ?? null,
            column: checked.column ?? null,
          });
        }
      }
      const aggregationEnds = now + spec.aggregate_ms;
      const dryRun = args.include_dry_run === true
        ? await this.channels.eventSubscriptions.runDryRunForResolvedProjects(
            [project],
            spec as unknown as Json,
            spec.delivery_mode ?? 'direct_template',
            {
              projectScope: 'selected',
              personal: chat.chat_type === 'p2p' && isPersonalMatcherActive(spec.personal_filters)
                ? { principalId: actor.principal_id, personalFilters: spec.personal_filters ?? {} }
                : null,
            },
          )
        : undefined;
      // This is a hypothetical single event at the server's current time, not a saved trigger or delivery.
      return {
        revision,
        subscription: spec,
        preview_at: now,
        event_received_at: now,
        aggregation_ends_at: aggregationEnds,
        first_send_at: spec.enabled ? quietUntil(spec, aggregationEnds) : null,
        timezone: spec.timezone,
        destination,
        hypothetical: true,
        ...(dryRun ? { dry_run: dryRun } : {}),
      };
    }
    if (operation === 'list_schedules') {
      const rows = [...await sql`SELECT * FROM schedules WHERE project_id=${project} ORDER BY created_at DESC,id LIMIT ${limit + 1} OFFSET ${offset}`];
      const more = rows.length > limit; rows.splice(limit);
      const items: Json[] = [];
      for (const r of rows) items.push(await this.view(sql, r));
      return { revision, schedules: items, next_offset: more ? offset + limit : null };
    }
    if (operation === 'list_subscriptions') {
      const exactId = typeof args.id === 'string' && args.id ? args.id : null;
      const eventCatalog = CHANNEL_EVENT_TYPES.map(type => ({ type, ...CHANNEL_EVENT_METADATA[type] }));
      if (exactId) {
        const [u] = await sql`SELECT * FROM channel_event_subscriptions WHERE id=${exactId} AND project_ids @> ARRAY[${project}]::text[]`;
        if (u) {
          return { revision, event_catalog: eventCatalog, subscriptions: [await this.unifiedSubscriptionView(u, project, actor)], next_offset: null };
        }
        const [allAcc] = await sql`SELECT * FROM channel_event_subscriptions
          WHERE id=${exactId} AND project_scope='all_accessible' AND kind='personal' AND owner_id=${actor.principal_id}`;
        if (allAcc && await this.channels.eventSubscriptions.canAccessAllAccessibleProject(allAcc, project)) {
          return { revision, event_catalog: eventCatalog, subscriptions: [await this.unifiedSubscriptionView(allAcc, project, actor)], next_offset: null };
        }
        const [legacy] = await sql`SELECT * FROM notification_subscriptions WHERE id=${exactId} AND project_id=${project}`;
        return {
          revision,
          event_catalog: eventCatalog,
          subscriptions: legacy ? [{ ...this.subscriptionView(legacy), editable: legacy.principal_id === actor.principal_id && legacy.state !== 'deleted' }] : [],
          next_offset: null,
        };
      }
      const unifiedRows = [...await sql`SELECT * FROM channel_event_subscriptions
        WHERE project_ids @> ARRAY[${project}]::text[] AND state <> 'deleted'
        ORDER BY created_at DESC, id ASC`];
      const allAccessibleCandidates = [...await sql`SELECT * FROM channel_event_subscriptions
        WHERE owner_id=${actor.principal_id} AND project_scope='all_accessible' AND state <> 'deleted'
        ORDER BY created_at DESC, id ASC`];
      for (const candidate of allAccessibleCandidates) {
        if (await this.channels.eventSubscriptions.canAccessAllAccessibleProject(candidate, project)) {
          unifiedRows.push(candidate);
        }
      }
      const legacyRows = [...await sql`SELECT * FROM notification_subscriptions n
        WHERE n.project_id=${project} AND n.state <> 'deleted'
          AND NOT EXISTS (SELECT 1 FROM channel_event_subscriptions c WHERE c.id = n.id)
          AND NOT EXISTS (SELECT 1 FROM notification_subscription_migrations m WHERE m.subscription_id = n.id)
        ORDER BY n.created_at DESC, n.id ASC`];
      const combined: Array<{ kind: 'unified' | 'legacy'; row: Row; created_at: number; id: string }> = [
        ...unifiedRows.map(row => ({ kind: 'unified' as const, row, created_at: Number(row.created_at), id: String(row.id) })),
        ...legacyRows.map(row => ({ kind: 'legacy' as const, row, created_at: Number(row.created_at), id: String(row.id) })),
      ].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const slice = combined.slice(offset, offset + limit + 1);
      const more = slice.length > limit;
      if (more) slice.splice(limit);
      const items: Json[] = [];
      for (const entry of slice) {
        items.push(entry.kind === 'unified'
          ? await this.unifiedSubscriptionView(entry.row, project, actor)
          : { ...this.subscriptionView(entry.row), editable: entry.row.principal_id === actor.principal_id && entry.row.state !== 'deleted' });
      }
      return { revision, event_catalog: eventCatalog, subscriptions: items, next_offset: more ? offset + limit : null };
    }
    if (operation === 'list_schedule_destinations') {
      const destinations: Json[] = [];
      for (const r of await channelAll(this.store, "SELECT id,created_at FROM channel_outbox WHERE state='registered'")) {
        try {
          const d = await this.destination(r.id, project), chat = await channelGet(this.store, 'SELECT id FROM channel_chats WHERE connector_id=? AND chat_id=?', d.event.connector_id, d.event.chat_id);
          destinations.push({ id: r.id, type: d.event.chat_type, chat_id: d.event.chat_id, name: await this.chatName(chat?.id) });
        } catch { /* Not a destination of this project, or no longer valid. */ }
      }
      // Chats that may receive this project's event notifications are offered directly; no separate registration step (#330).
      destinations.push(...(await this.chatDestinations(actor, project)).filter(chat => !destinations.some(d => d.chat_id === chat.chat_id)));
      let canDelegate = false; try { authorize(actor, 'config.write', { project_id: project }); canDelegate = true; } catch { /* Personal schedules need no delegation capability. */ }
      const tenant = this.store.directory.project(project)!.tenant_id;
      const directory = this.store.directory;
      const services = canDelegate ? directory.principals().filter(p => p.kind === 'service' && p.active && p.project_id === project && p.tenant_id === tenant && !!p.maintenance)
        .map(p => ({ id: p.id, maintenance: p.maintenance })).sort((a, b) => a.id < b.id ? -1 : 1) : [];
      const maintainers = directory.principals().filter(p => directory.activePerson(p.id)).map(p => ({ id: p.id, name: directory.user(p.user_id!)!.username }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1).filter(p => {
        try { authorize(resolvePrincipalActor(this.store, p.id, tenant, project), 'schedules.manage', { project_id: project }); return canDelegate || p.id === actor.principal_id; } catch { return false; }
      });
      // can_manage_project: the caller sets up project plans here and may create the project's service identity (#851).
      return { revision, principal_id: actor.principal_id, destinations, services, maintainers, can_manage_project: canDelegate };
    }
    if (operation === 'list_schedule_migrations') {
      // The migration report of this project's daily report plans (#1027): every plan, where it went, or why it did not.
      const rows = [...await sql`SELECT * FROM schedule_migrations WHERE project_id=${project} ORDER BY created_at,schedule_id LIMIT ${limit + 1} OFFSET ${offset}`], more = rows.length > limit; rows.splice(limit);
      return { revision, migrations: rows.map(r => ({ ...r, detail: JSON.parse(r.detail) })), next_offset: more ? offset + limit : null };
    }
    const table = ({ list_occurrences: 'schedule_occurrences', list_notification_deliveries: 'notification_outbox', list_schedule_audit: 'schedule_audit' } as Record<string, string>)[operation];
    if (!table) return fail(400, 'unknown_schedule_query');
    const rows = [...await sql`SELECT * FROM ${sql(table)} WHERE project_id=${project} ORDER BY ${sql(table === 'schedule_occurrences' ? 'scheduled_at' : 'created_at')} DESC,id DESC
      LIMIT ${limit + 1} OFFSET ${offset}`];
    const more = rows.length > limit; rows.splice(limit);
    const records: Json[] = [];
    for (const r of rows) records.push({ ...r, ...Object.fromEntries(['snapshot', 'authorization', 'payload', 'result', 'detail'].filter(k => typeof r[k] === 'string').map(k => [k, JSON.parse(r[k])])),
      ...(table === 'notification_outbox' ? { ...await this.deliveryContext(sql, r, project), attempts_detail: [...await sql`SELECT * FROM notification_attempts WHERE outbox_id=${r.id} ORDER BY attempt`] } : {}) });
    return { revision, records,
      budgets: [...await sql`SELECT * FROM schedule_budgets WHERE (scope='project' AND scope_id=${project}) OR (scope='tenant' AND scope_id=${actor.tenant_id ?? null})`],
      usage: [...await sql`SELECT * FROM schedule_usage WHERE scope='project' AND scope_id=${project} ORDER BY day DESC`], next_offset: more ? offset + limit : null };
  }
  private async deliveryContext(sql: Queryable, row: Row, project: string): Promise<Json> {
    // Use the occurrence snapshot, not a plan edited after this notification was produced.
    const [occurrence] = row.occurrence_id ? await sql`SELECT * FROM schedule_occurrences WHERE id=${row.occurrence_id} AND project_id=${project}` : [];
    const plan = occurrence ? JSON.parse(occurrence.snapshot).plan as Plan : undefined;
    const subscription = await this.findSubscriptionForDelivery(sql, row.subscription_id);
    let originName: string | null = null;
    let originTimezone: string | null = null;
    if (subscription && Number(subscription.revision) === Number(row.subscription_revision)) {
      if ('delivery_mode' in subscription) {
        originName = String(subscription.name ?? '');
        originTimezone = String(subscription.timezone ?? 'Asia/Shanghai');
      } else {
        const spec = JSON.parse(String(subscription.spec)) as SubscriptionSpec;
        originName = spec.name ?? null;
        originTimezone = spec.timezone ?? null;
      }
    }
    let destination: Json;
    try {
      const fallbackOwner = subscription && 'delivery_mode' in subscription
        ? (subscription.owner_id ? String(subscription.owner_id) : String(subscription.created_by))
        : (row.actor_id ? String(row.actor_id) : null);
      const current = await this.resolveDeliveryDestination(String(row.destination_id), project, fallbackOwner);
      destination = { valid: true, type: current.event.chat_type, chat_id: current.event.chat_id };
    } catch (error) { destination = { valid: false, reason: error instanceof HttpError ? error.code : 'destination_unavailable' }; }
    return { origin: plan && occurrence ? { name: plan.name, timezone: plan.timezone, revision: occurrence.revision,
      logical_at: occurrence.logical_at, run_id: occurrence.run_id, state: occurrence.state, reason: occurrence.reason } :
      { name: originName, timezone: originTimezone, revision: row.subscription_revision }, destination };
  }

  /**
   * Whether a notification may still go out, and as whom. `subscription` is its subscription as the caller read it from
   * PostgreSQL (null: there is none); left out, it is read here. The project, its installation, the subscription and the
   * destination's chat registration, connection and binding all live in PostgreSQL, so the check is asynchronous; a send
   * runs it before each request to Feishu (the adapter awaits its guard).
   */
  async deliveryGuard(row: Row, subscription?: Row | null): Promise<ActorContext> {
    await this.executionScope(row.project_id);
    // A plan's own notification came only from a daily report (#1027): one still queued from before is never sent.
    if (row.schedule_id) return fail(403, 'schedule_notifications_retired');
    const sub = subscription !== undefined ? subscription
      : await this.findSubscriptionForDelivery(this.store.pg.sql, row.subscription_id);
    if (!sub) return fail(403, 'subscription_revoked_or_changed');
    if ('delivery_mode' in sub) {
      if (sub.state !== 'active' || sub.delivery_mode !== 'direct_template' || Number(sub.revision) !== Number(row.subscription_revision)) {
        return fail(403, 'subscription_revoked_or_changed');
      }
      const isAllAccessible = sub.kind === 'personal' && sub.project_scope === 'all_accessible';
      if (!isAllAccessible) {
        const projects = Array.isArray(sub.project_ids)
          ? sub.project_ids.map(String)
          : (JSON.parse(String(sub.projects || '[]')) as string[]).map(String);
        if (!projects.includes(String(row.project_id))) return fail(403, 'subscription_revoked_or_changed');
      }
      const fallbackOwner = sub.owner_id ? String(sub.owner_id) : String(sub.created_by);
      await this.resolveDeliveryDestination(String(row.destination_id), String(row.project_id), fallbackOwner);
      const tenant = this.store.directory.project(String(row.project_id))?.tenant_id ?? String(row.tenant_id);
      if (sub.kind === 'personal') {
        const chat = await this.channels.employees.chat(String(sub.chat_id));
        const actor = this.channels.personalActor(fallbackOwner, chat, 'service');
        this.channels.assertApplicationProject(chat, String(row.project_id));
        authorize(actor, 'tasks.read', { project_id: String(row.project_id) });
        return actor;
      }
      // Group direct_template subscriptions follow the group binding (verified above); resolve binding service principal or creator.
      const binding = await this.channels.serviceBindings.active(String(sub.chat_id));
      const actorPrincipal = binding?.principal_id ? String(binding.principal_id) : String(sub.created_by);
      try {
        const principalRecord = this.store.directory.principal(actorPrincipal);
        if (principalRecord?.kind === 'service') return resolveServiceActor(this.store, actorPrincipal);
        return resolvePrincipalActor(this.store, actorPrincipal, tenant, String(row.project_id), 'service');
      } catch {
        const actor = resolvePrincipalActor(this.store, String(sub.created_by), tenant, String(row.project_id), 'service');
        authorize(actor, 'tasks.read', { project_id: String(row.project_id) });
        return actor;
      }
    }
    const actor = this.subscriptionActor(row, sub);
    await this.destination(row.destination_id, row.project_id);
    return actor;
  }
  private subscriptionActor(row: Row, sub: Row | null): ActorContext {
    if (!sub) return fail(403, 'subscription_revoked_or_changed');
    if (sub.state !== 'active' || sub.revision !== row.subscription_revision) fail(403, 'subscription_revoked_or_changed');
    const actor = resolvePrincipalActor(this.store, sub.principal_id, sub.tenant_id, sub.project_id, 'service');
    authorize(actor, 'tasks.read', { project_id: sub.project_id }); authorize(actor, 'schedules.manage', { project_id: sub.project_id });
    return actor;
  }
  /** Budget limits of a notification: an event subscription's are the defaults, bounded by project and tenant budgets. */
  async notificationPlan(sql: Queryable, row: Row): Promise<Plan> {
    if (row.occurrence_id) return JSON.parse((await sql`SELECT snapshot FROM schedule_occurrences WHERE id=${row.occurrence_id}`)[0]!.snapshot).plan;
    return { workflow: notificationWorkflow, limits: defaultLimits } as Plan;
  }
}
