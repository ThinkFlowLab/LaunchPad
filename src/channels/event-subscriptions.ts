import { TaskError } from '../agent/common.js';
import type { RuntimeModel } from '../agent/model.js';
import { digest, fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { assertCurrent, authorize, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { lastEvent, readMessage } from '../management/repo.js';
import { sameRepositoryName } from '../management/repository-name.js';
import { quietUntil } from '../schedules/time.js';
import { groupBindingModel, managementAssistant, serviceRoleModel } from '../service-roles/roles.js';
import type { Row, Store } from '../storage/database.js';
import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';
import { computeEventTriggerWebhookPreflight } from '../triggers/service.js';
import type { StagedFeishuCard } from './cards.js';
import {
  CHANNEL_EVENT_LIMITS,
  CHANNEL_EVENT_METADATA,
  CHANNEL_EVENT_TYPES,
  type ChannelEventFilters,
  type ChannelEventSubscriptionSpec,
  type ChannelEventType,
  type QuietPolicy,
} from './event-catalog.js';
import {
  buildEventCallbackPrompt,
  computeDeliverAfter,
  localDayKey,
  matchStage1,
  validateEvents,
  validateFilters,
  validateProjectSelectors,
  validateSubscriptionSpec,
  validateSubscriptionTimingAndBudgets,
} from './event-filter.js';
import { processPendingTaskChannelEvents, pruneChannelEventHistory, readEventFeedRow, recoverPendingTaskChannelEvents } from './event-ingest.js';
import { DEFAULT_SEMANTIC_TIMEOUT_MS, evaluateEventSemanticMatch } from './event-semantic.js';
import { chatProfiles } from './profiles.js';
import { channelAll, channelGet, channelRun, channelTransaction, notifyChannelWork } from './repo.js';
import { transient as scheduleTransient, withdrawn as scheduleWithdrawn } from './schedules.js';
import { scopeProjects } from './service-bindings.js';
import type { ChannelService } from './service.js';

const MAX_CONCURRENT_SEMANTIC = 4;
const SEMANTIC_LEASE_STALE_MS = 60_000;
const DRY_RUN_SEMANTIC_CONCURRENCY = 3;
const DRY_RUN_SEMANTIC_DEADLINE_MS = 25_000;
const DRY_RUN_MAX_CONSECUTIVE_ERRORS = 2;

const code = (error: unknown) => (error instanceof HttpError || error instanceof TaskError ? error.code : 'channel_event_delivery_failed');

const isWithdrawnAuthority = (error: unknown): boolean =>
  (error instanceof HttpError && (error.code === 'authority_revoked' || error.code === 'channel_event_project_out_of_scope'))
  || scheduleWithdrawn(error);

export interface ChannelEventSubscriptionOptions {
  allowSemanticFilter?: boolean;
  semanticTimeoutMs?: number;
  semanticRetryDelayMs?: number;
  dryRunSemanticDeadlineMs?: number;
}

const MUTABLE_FIELDS = [
  'name',
  'prompt',
  'match_prompt',
  'projects',
  'events',
  'filters',
  'timezone',
  'aggregate_ms',
  'cooldown_ms',
  'quiet_start',
  'quiet_end',
  'quiet_policy',
  'max_triggers_per_day',
  'max_semantic_evals_per_day',
  'enabled',
] as const;

export class ChannelEventSubscriptions {
  private readonly running = new Map<string, Promise<void>>();
  private readonly runningChats = new Set<string>();
  private readonly runningSemantic = new Set<Promise<void>>();
  private readonly inFlightSemanticIds = new Set<string>();
  private readonly shutdownController = new AbortController();
  private ticking?: Promise<void>;
  private stopped = false;
  private lastPruneAt = 0;
  private allowSemanticFilter: boolean;
  private readonly semanticTimeoutMs: number;
  private readonly semanticRetryDelayMs: number;
  private readonly dryRunSemanticDeadlineMs: number;

  constructor(
    readonly store: Store,
    readonly host: ChannelService,
    readonly clock = () => Date.now(),
    options: ChannelEventSubscriptionOptions = {},
  ) {
    this.allowSemanticFilter = options.allowSemanticFilter ?? true;
    this.semanticTimeoutMs = options.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS;
    this.semanticRetryDelayMs = options.semanticRetryDelayMs ?? 1000;
    this.dryRunSemanticDeadlineMs = options.dryRunSemanticDeadlineMs ?? DRY_RUN_SEMANTIC_DEADLINE_MS;
  }

  /** At start-up: mark any in-flight deliveries owned by dead engine instances as failed without blind replay,
   * release stale Stage 2 semantic leases, and release stale `processing` task-event queue rows back to `pending`. */
  async recover(): Promise<void> {
    await recoverPendingTaskChannelEvents(this.store);
    const claims = await this.store.pg.sql`SELECT DISTINCT engine_owner FROM channel_event_deliveries
      WHERE state IN ('running', 'pending_semantic') AND engine_owner IS NOT NULL`;
    const dead = await orphanedOwners(this.store, claims.map(row => String(row.engine_owner)));
    const now = this.clock();
    await this.store.pg.sql`WITH interrupted AS (
        UPDATE channel_event_deliveries
        SET state='failed', error='channel_event_delivery_interrupted', updated_at=${now}
        WHERE state='running' AND (engine_owner IS NULL OR engine_owner=ANY(${dead}::text[]))
        RETURNING id
      )
      UPDATE channel_event_deliveries d
      SET state='failed', error='channel_event_delivery_interrupted', updated_at=${now}
      FROM interrupted i
      WHERE d.batch_id=i.id AND d.state='batched'`;
    if (dead.length) {
      await this.store.pg.sql`UPDATE channel_event_deliveries
        SET engine_owner=NULL, updated_at=${now}
        WHERE state='pending_semantic' AND engine_owner=ANY(${dead}::text[])`;
    }
  }

  close(): void {
    this.stopped = true;
    this.shutdownController.abort();
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.runningSemantic, ...this.running.values()]);
  }

  // --- Authority & Scope ---------------------------------------------------------------------------------------------
  private async owner(chat: Row, principal: string): Promise<Row> {
    try {
      return await this.host.schedules.owner(chat, principal);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'channel_schedule_forbidden') {
        return fail(403, 'channel_event_subscription_forbidden');
      }
      throw error;
    }
  }

  private async manage(actor: ActorContext, chat: Row): Promise<void> {
    assertCurrent(actor);
    if (chat.chat_type === 'p2p') {
      await this.owner(chat, actor.principal_id);
      return;
    }
    const binding = await this.host.serviceBindings.canView(actor, chat.id);
    if (!binding?.enabled) fail(403, 'channel_event_subscription_forbidden');
    await this.host.serviceBindings.assertUsable(binding!);
  }

  private platform(actor: ActorContext): boolean {
    try { authorize(actor, 'platform.manage'); return true; }
    catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
  }

  private async readable(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.manage(actor, chat); return true; }
    catch (error) { if (!(error instanceof HttpError) || !this.platform(actor)) throw error; return false; }
  }

  async canView(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.readable(actor, chat); return true; }
    catch (error) { if (error instanceof HttpError) return false; throw error; }
  }

  private async subscription(id: string): Promise<Row> {
    const row = await channelGet(this.store, "SELECT * FROM channel_event_subscriptions WHERE id=? AND state<>'deleted'", id);
    if (!row) return fail(404, 'channel_event_subscription_not_found');
    return row;
  }

  /** Bound groups whose subscriptions the actor may manage, by the console's rule. */
  async groups(actor: ActorContext): Promise<Row[]> {
    const groups: Row[] = [];
    for (const row of await channelAll(this.store, "SELECT c.id FROM channel_service_bindings b JOIN channel_chats c ON c.id=b.chat_id WHERE b.enabled=1 AND c.chat_type<>'p2p' ORDER BY c.id")) {
      try { const chat = await this.host.employees.chat(row.id); await this.manage(actor, chat); groups.push(chat); }
      catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
    return groups;
  }

  /** Active Feishu private chats owned by this actor (used by Web console management assistant). */
  async personalChats(actor: ActorContext): Promise<Row[]> {
    const rows = await channelAll(
      this.store,
      `SELECT c.* FROM channel_personal_owners o
       JOIN channel_chats c ON c.id=o.chat_id
       JOIN channel_connectors n ON n.id=c.connector_id
       WHERE o.principal_id=? AND c.chat_type='p2p' AND c.state='active' AND n.enabled=1
       ORDER BY c.last_received_at DESC, c.id ASC`,
      actor.principal_id,
    );
    const active: Row[] = [];
    for (const chat of rows) {
      try { await this.owner(chat, actor.principal_id); active.push(chat); }
      catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
    return active;
  }

  /** Projects a chat is currently permitted to subscribe to. */
  private async allowedProjects(
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
  ): Promise<Array<{ id: string; full_name: string }>> {
    if (chat.chat_type === 'p2p') {
      if (!('actor' in caller)) return fail(403, 'channel_event_subscription_forbidden');
      const scopedActor = this.host.personalActor(caller.actor.principal_id, chat, caller.actor.channel);
      const ids = this.host.management.service.projects(scopedActor);
      const out: Array<{ id: string; full_name: string }> = [];
      for (const id of ids) {
        const p = this.store.directory.project(id);
        if (p) out.push({ id: String(p.id), full_name: String(p.full_name) });
      }
      return out;
    }
    const binding = 'binding' in caller
      ? caller.binding
      : await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding);
    const reach = this.host.serviceBindings.reach(binding);
    return reach.projects.map(p => ({ id: String(p.id), full_name: String(p.full_name) }));
  }

  /** Resolves explicit project names/IDs strictly inside the chat's current authorized scope. */
  private async resolveProjects(
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
    rawProjects: unknown,
  ): Promise<string[]> {
    const selectors = validateProjectSelectors(rawProjects);
    const allowed = await this.allowedProjects(chat, caller);
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const selector of selectors) {
      const found = allowed.find(p => p.id === selector || sameRepositoryName(p.full_name, selector));
      if (!found) {
        return fail(403, 'channel_event_project_out_of_scope', 'projects', { project: selector });
      }
      if (!seen.has(found.id)) {
        seen.add(found.id);
        resolved.push(found.id);
      }
    }
    return resolved;
  }

  // --- Serialization & Views -----------------------------------------------------------------------------------------
  private openPrompts(row: Row): { prompt: string; match_prompt: string | null } {
    const opened = this.store.secrets.open(row.prompt, 'channel-event-sub:' + row.id) as Json;
    return {
      prompt: String(opened.prompt ?? ''),
      match_prompt: typeof opened.match_prompt === 'string' && opened.match_prompt.trim() ? opened.match_prompt : null,
    };
  }

  private parseSpec(row: Row): ChannelEventSubscriptionSpec {
    const { prompt, match_prompt } = this.openPrompts(row);
    const projects = JSON.parse(String(row.projects || '[]')) as string[];
    const events = JSON.parse(String(row.events || '[]')) as ChannelEventType[];
    const filters = JSON.parse(String(row.filters || '{}')) as ChannelEventFilters;
    return {
      name: String(row.name),
      prompt,
      match_prompt,
      projects,
      events,
      filters,
      timezone: String(row.timezone || 'Asia/Shanghai'),
      aggregate_ms: Number(row.aggregate_ms ?? 0),
      cooldown_ms: Number(row.cooldown_ms ?? 0),
      quiet_start: row.quiet_start ? String(row.quiet_start) : null,
      quiet_end: row.quiet_end ? String(row.quiet_end) : null,
      quiet_policy: (row.quiet_policy === 'drop' ? 'drop' : 'defer') as QuietPolicy,
      max_triggers_per_day: Number(row.max_triggers_per_day ?? CHANNEL_EVENT_LIMITS.default_triggers_per_day),
      max_semantic_evals_per_day: Number(row.max_semantic_evals_per_day ?? CHANNEL_EVENT_LIMITS.default_semantic_evals_per_day),
      write_policy: 'read_only',
    };
  }

  private renderDelivery(row: Row): Json {
    let payload: Json = {};
    try { payload = JSON.parse(String(row.event_payload || '{}')) as Json; } catch {}
    const repo = this.store.directory.project(String(row.project_id));
    return {
      id: row.id,
      subscription_id: row.subscription_id,
      project_id: row.project_id,
      repository: String(payload.repository ?? repo?.full_name ?? row.project_id),
      event_type: row.event_type,
      dedup_key: row.dedup_key,
      state: row.state,
      batch_id: row.batch_id ?? null,
      reason: row.reason ?? null,
      error: row.error ?? null,
      deliver_after: Number(row.deliver_after),
      attempts: Number(row.attempts ?? 0),
      turn_id: row.turn_id ?? null,
      message_id: row.message_id ?? null,
      outbox_id: row.outbox_id ?? null,
      title: payload.title ?? payload.display_title ?? payload.workflow_run_name ?? payload.tag_name ?? null,
      html_url: payload.html_url ?? payload.console_url ?? null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  private render(row: Row, deliveries: Row[], manageable: boolean): Json {
    const spec = this.parseSpec(row);
    const projectEntries = spec.projects.map(id => {
      const repo = this.store.directory.project(id);
      return { id, full_name: repo ? String(repo.full_name) : id };
    });
    return {
      id: row.id,
      chat_id: row.chat_id,
      kind: row.kind,
      name: spec.name,
      prompt: spec.prompt,
      match_prompt: spec.match_prompt,
      has_semantic_filter: Boolean(Number(row.has_semantic_filter)),
      projects: projectEntries,
      project_ids: spec.projects,
      project_names: projectEntries.map(p => p.full_name),
      events: spec.events,
      filters: spec.filters,
      timezone: spec.timezone,
      aggregate_ms: spec.aggregate_ms,
      cooldown_ms: spec.cooldown_ms,
      quiet_start: spec.quiet_start,
      quiet_end: spec.quiet_end,
      quiet_policy: spec.quiet_policy,
      max_triggers_per_day: spec.max_triggers_per_day,
      max_semantic_evals_per_day: spec.max_semantic_evals_per_day,
      write_policy: 'read_only',
      state: row.state,
      reason: row.reason ?? null,
      revision: Number(row.revision),
      last_triggered_at: row.last_triggered_at != null ? Number(row.last_triggered_at) : null,
      deliveries: deliveries.map(d => this.renderDelivery(d)),
      can_manage: manageable,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  async view(row: Row, manageable = true): Promise<Json> {
    return (await this.views([row], manageable))[0]!;
  }

  private async views(rows: Row[], manageable = true): Promise<Json[]> {
    const recent = new Map<string, Row[]>();
    if (rows.length) {
      const ids = rows.map(row => String(row.id));
      for (const delivery of await channelAll(
        this.store,
        `SELECT * FROM (
           SELECT d.*, row_number() OVER (PARTITION BY subscription_id ORDER BY created_at DESC, seq DESC) AS n
           FROM channel_event_deliveries d
           WHERE subscription_id = ANY(?::text[])
         ) ranked WHERE n <= 8 ORDER BY subscription_id, n`,
        ids,
      )) {
        const key = String(delivery.subscription_id);
        recent.set(key, [...(recent.get(key) ?? []), delivery]);
      }
    }
    return rows.map(row => this.render(row, recent.get(String(row.id)) ?? [], manageable));
  }

  private async webhookWarnings(projectIds: string[], events: ChannelEventType[]): Promise<Json[]> {
    const triggerEvents: Array<'workflow_run' | 'workflow_job'> = [];
    if (events.includes('workflow_run.completed')) triggerEvents.push('workflow_run');
    if (events.includes('workflow_job.completed')) triggerEvents.push('workflow_job');
    if (!triggerEvents.length) return [];
    const warnings: Json[] = [];
    for (const projectId of projectIds) {
      try {
        const preflight = await computeEventTriggerWebhookPreflight(this.store, projectId, triggerEvents);
        const repoName = String(this.store.directory.project(projectId)?.full_name ?? projectId);
        for (const w of preflight.warnings) {
          warnings.push({ project_id: projectId, repository: repoName, code: w.code, event: w.event, message: w.message });
        }
      } catch { /* non-fatal */ }
    }
    return warnings;
  }

  // --- Console / REST API --------------------------------------------------------------------------------------------
  async list(actor: ActorContext, chatId: string): Promise<Json> {
    const chat = await this.host.employees.chat(chatId);
    const manageable = await this.readable(actor, chat);
    const rows = await channelAll(
      this.store,
      "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND state<>'deleted' ORDER BY created_at, seq",
      chat.id,
    );
    const availableProjects = manageable
      ? await this.allowedProjects(chat, { actor }).catch(() => [])
      : [];
    return {
      can_manage: manageable,
      available_projects: availableProjects,
      event_catalog: CHANNEL_EVENT_TYPES.map(type => ({ type, ...CHANNEL_EVENT_METADATA[type] })),
      subscriptions: await this.views(rows, manageable),
    };
  }

  async create(actor: ActorContext, chatId: string, input: Json): Promise<Json> {
    fields(input, [...MUTABLE_FIELDS]);
    const chat = await this.host.employees.chat(chatId);
    await this.manage(actor, chat);
    const projectIds = await this.resolveProjects(chat, { actor }, input.projects);
    const saved = await this.insert(chat, actor.principal_id, input, projectIds);
    const warnings = await this.webhookWarnings(projectIds, validateEvents(input.events));
    return { subscription: await this.view(saved), ...(warnings.length ? { warnings } : {}) };
  }

  private async insert(chat: Row, by: string, input: Json, resolvedProjectIds: string[]): Promise<Row> {
    const existingCount = Number(
      (await channelGet(this.store, "SELECT count(*) AS n FROM channel_event_subscriptions WHERE chat_id=? AND state<>'deleted'", chat.id))?.n ?? 0,
    );
    if (existingCount >= CHANNEL_EVENT_LIMITS.max_subscriptions_per_chat) {
      fail(409, 'channel_event_subscription_limit_exceeded');
    }
    const now = this.clock();
    const spec = validateSubscriptionSpec(input, resolvedProjectIds, { nowMs: now, allowSemanticFilter: this.allowSemanticFilter });
    const enabled = input.enabled !== false;
    const id = randomId();
    const sealed = this.store.secrets.seal({ prompt: spec.prompt, match_prompt: spec.match_prompt }, 'channel-event-sub:' + id);
    await channelRun(
      this.store,
      `INSERT INTO channel_event_subscriptions
        (id, chat_id, kind, owner_id, created_by, name, prompt, projects, events, filters, has_semantic_filter,
         timezone, aggregate_ms, cooldown_ms, quiet_start, quiet_end, quiet_policy, max_triggers_per_day,
         max_semantic_evals_per_day, write_policy, state, reason, revision, conversation_id, last_triggered_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'read_only', ?, ?, 1, NULL, NULL, ?, ?)`,
      id,
      chat.id,
      chat.chat_type === 'p2p' ? 'personal' : 'group',
      chat.chat_type === 'p2p' ? by : null,
      by,
      spec.name,
      sealed,
      JSON.stringify(spec.projects),
      JSON.stringify(spec.events),
      JSON.stringify(spec.filters),
      spec.match_prompt ? 1 : 0,
      spec.timezone,
      spec.aggregate_ms,
      spec.cooldown_ms,
      spec.quiet_start,
      spec.quiet_end,
      spec.quiet_policy,
      spec.max_triggers_per_day,
      spec.max_semantic_evals_per_day,
      enabled ? 'active' : 'paused',
      enabled ? null : 'user_paused',
      now,
      now,
    );
    this.store.audit(by, 'channel.event_subscription.created', id, chat.id);
    return this.subscription(id);
  }

  async update(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['expected_revision', ...MUTABLE_FIELDS]);
    const old = await this.subscription(id);
    const chat = await this.host.employees.chat(old.chat_id);
    if (input.expected_revision !== Number(old.revision)) fail(409, 'channel_event_subscription_revision_conflict');
    const pauseOnly = Object.keys(input).every(key => key === 'expected_revision' || key === 'enabled') && input.enabled === false;
    if (!(pauseOnly && this.platform(actor))) await this.manage(actor, chat);
    const updated = await this.change(old, chat, { actor }, actor.principal_id, input);
    const spec = this.parseSpec(updated);
    const warnings = await this.webhookWarnings(spec.projects, spec.events);
    return { subscription: await this.view(updated), ...(warnings.length ? { warnings } : {}) };
  }

  private async change(
    old: Row,
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
    by: string,
    input: Json,
  ): Promise<Row> {
    const now = this.clock();
    const specKeys = MUTABLE_FIELDS.filter(k => k !== 'enabled');
    const hasSpecChange = specKeys.some(k => input[k] !== undefined);
    const current = this.parseSpec(old);
    let nextSpec = current;
    if (hasSpecChange) {
      const resolvedProjects = input.projects !== undefined
        ? await this.resolveProjects(chat, caller, input.projects)
        : await this.resolveProjects(chat, caller, current.projects);
      const merged: Json = {
        name: input.name !== undefined ? input.name : current.name,
        prompt: input.prompt !== undefined ? input.prompt : current.prompt,
        match_prompt: input.match_prompt !== undefined ? input.match_prompt : current.match_prompt,
        events: input.events !== undefined ? input.events : current.events,
        filters: input.filters !== undefined ? input.filters : current.filters,
        timezone: input.timezone !== undefined ? input.timezone : current.timezone,
        aggregate_ms: input.aggregate_ms !== undefined ? input.aggregate_ms : current.aggregate_ms,
        cooldown_ms: input.cooldown_ms !== undefined ? input.cooldown_ms : current.cooldown_ms,
        quiet_start: input.quiet_start !== undefined ? input.quiet_start : current.quiet_start,
        quiet_end: input.quiet_end !== undefined ? input.quiet_end : current.quiet_end,
        quiet_policy: input.quiet_policy !== undefined ? input.quiet_policy : current.quiet_policy,
        max_triggers_per_day: input.max_triggers_per_day !== undefined ? input.max_triggers_per_day : current.max_triggers_per_day,
        max_semantic_evals_per_day: input.max_semantic_evals_per_day !== undefined ? input.max_semantic_evals_per_day : current.max_semantic_evals_per_day,
      };
      nextSpec = validateSubscriptionSpec(merged, resolvedProjects, { nowMs: now, allowSemanticFilter: this.allowSemanticFilter });
    } else if (input.enabled === true) {
      // Resuming re-validates that the subscribed projects are still in scope.
      await this.resolveProjects(chat, caller, current.projects);
    }

    const enabled = input.enabled === undefined ? old.state === 'active' : input.enabled === true;
    const sealed = hasSpecChange
      ? this.store.secrets.seal({ prompt: nextSpec.prompt, match_prompt: nextSpec.match_prompt }, 'channel-event-sub:' + old.id)
      : old.prompt;
    let shouldNotify = false;
    const updatedRow = await channelTransaction(this.store, async () => {
      const locked = await channelGet(this.store, "SELECT * FROM channel_event_subscriptions WHERE id=? AND state<>'deleted' FOR UPDATE", old.id);
      if (!locked || Number(locked.revision) !== Number(old.revision)) {
        return fail(409, 'channel_event_subscription_revision_conflict');
      }
      const result = await channelRun(
        this.store,
        `UPDATE channel_event_subscriptions
         SET name=?, prompt=?, projects=?, events=?, filters=?, has_semantic_filter=?,
             timezone=?, aggregate_ms=?, cooldown_ms=?, quiet_start=?, quiet_end=?, quiet_policy=?,
             max_triggers_per_day=?, max_semantic_evals_per_day=?, state=?, reason=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND state<>'deleted'
         RETURNING *`,
        nextSpec.name,
        sealed,
        JSON.stringify(nextSpec.projects),
        JSON.stringify(nextSpec.events),
        JSON.stringify(nextSpec.filters),
        nextSpec.match_prompt ? 1 : 0,
        nextSpec.timezone,
        nextSpec.aggregate_ms,
        nextSpec.cooldown_ms,
        nextSpec.quiet_start,
        nextSpec.quiet_end,
        nextSpec.quiet_policy,
        nextSpec.max_triggers_per_day,
        nextSpec.max_semantic_evals_per_day,
        enabled ? 'active' : 'paused',
        enabled ? null : (old.state === 'paused' ? old.reason : 'user_paused'),
        now,
        old.id,
        old.revision,
      );
      if (!result.changes) return fail(409, 'channel_event_subscription_revision_conflict');
      const nextRow = result.rows[0]!;
      if (hasSpecChange) {
        // Atomically re-evaluate queued pending deliveries inside the same transaction as the subscription update
        // so concurrent Stage 3 ticks can never claim an un-migrated pending row and bypass Stage 2 semantic filtering.
        const pendingRows = await channelAll(
          this.store,
          "SELECT id, project_id, event_type, event_payload, state, reason, semantic_digest FROM channel_event_deliveries WHERE subscription_id=? AND state IN ('pending', 'pending_semantic') FOR UPDATE",
          old.id,
        );
        const matchPromptChanged = nextSpec.match_prompt !== current.match_prompt;
        const nextSemanticDigest = nextSpec.match_prompt ? digest(nextSpec.match_prompt) : null;
        const suppressIds: string[] = [];
        const toPendingIds: string[] = [];
        const toSemanticIds: string[] = [];
        const resetSemanticIds: string[] = [];
        const keepIds: string[] = [];
        for (const item of pendingRows) {
          let payload: Json = {};
          try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
          const stillMatches = matchStage1(nextSpec, {
            project_id: String(item.project_id),
            event_type: String(item.event_type) as ChannelEventType,
            payload,
          });
          if (!stillMatches) {
            suppressIds.push(String(item.id));
          } else if (nextSemanticDigest !== null && item.state === 'pending' && String(item.semantic_digest ?? '') !== nextSemanticDigest) {
            toSemanticIds.push(String(item.id));
          } else if (nextSemanticDigest === null && item.state === 'pending_semantic') {
            toPendingIds.push(String(item.id));
          } else if (matchPromptChanged && item.state === 'pending_semantic') {
            resetSemanticIds.push(String(item.id));
          } else {
            keepIds.push(String(item.id));
          }
        }
        const nextRev = Number(nextRow.revision);
        if (suppressIds.length) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=${now}
            WHERE id = ANY(${suppressIds}::text[]) AND state IN ('pending', 'pending_semantic')`;
        }
        if (toSemanticIds.length) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='pending_semantic', engine_owner=NULL, reason=NULL, semantic_digest=NULL, subscription_revision=${nextRev}, updated_at=${now}
            WHERE id = ANY(${toSemanticIds}::text[]) AND state='pending'`;
        }
        if (toPendingIds.length) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='pending', engine_owner=NULL, semantic_digest=NULL, subscription_revision=${nextRev}, updated_at=${now}
            WHERE id = ANY(${toPendingIds}::text[]) AND state='pending_semantic'`;
        }
        if (resetSemanticIds.length) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET engine_owner=NULL, semantic_digest=NULL, subscription_revision=${nextRev}, updated_at=${now}
            WHERE id = ANY(${resetSemanticIds}::text[]) AND state='pending_semantic'`;
        }
        if (keepIds.length) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET subscription_revision=${nextRev}, updated_at=${now}
            WHERE id = ANY(${keepIds}::text[]) AND state IN ('pending', 'pending_semantic')`;
        }
        shouldNotify = enabled && (toSemanticIds.length > 0 || toPendingIds.length > 0 || resetSemanticIds.length > 0);
      }
      if (!enabled) {
        await channelRun(
          this.store,
          "UPDATE channel_event_deliveries SET engine_owner=NULL, updated_at=? WHERE subscription_id=? AND state='pending_semantic' AND engine_owner IS NOT NULL",
          now,
          old.id,
        );
      }
      return nextRow;
    });
    if (shouldNotify && !this.stopped) {
      void notifyChannelWork(this.store).catch(() => {});
    }
    this.store.audit(by, 'channel.event_subscription.' + (hasSpecChange ? 'updated' : enabled ? 'resumed' : 'paused'), old.id, chat.id);
    return updatedRow;
  }

  async remove(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['expected_revision']);
    const old = await this.subscription(id);
    await this.manage(actor, await this.host.employees.chat(old.chat_id));
    if (input.expected_revision !== Number(old.revision)) fail(409, 'channel_event_subscription_revision_conflict');
    await this.drop(old, actor.principal_id);
    return { id, state: 'deleted' };
  }

  private async drop(old: Row, by: string): Promise<void> {
    const now = this.clock();
    const res = await channelRun(
      this.store,
      "UPDATE channel_event_subscriptions SET state='deleted', reason=NULL, revision=revision+1, updated_at=? WHERE id=? AND revision=? AND state<>'deleted'",
      now,
      old.id,
      old.revision,
    );
    if (!res.changes) fail(409, 'channel_event_subscription_revision_conflict');
    await channelRun(
      this.store,
      "UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_deleted', updated_at=? WHERE subscription_id=? AND state IN ('pending_semantic','pending')",
      now,
      old.id,
    );
    this.store.audit(by, 'channel.event_subscription.deleted', old.id, old.chat_id);
  }

  async history(actor: ActorContext, id: string, limitRaw: unknown = 30): Promise<Json> {
    const sub = await this.subscription(id);
    const chat = await this.host.employees.chat(sub.chat_id);
    await this.readable(actor, chat);
    return this.readHistory(sub, limitRaw);
  }

  private async readHistory(sub: Row, limitRaw: unknown = 30): Promise<Json> {
    const limit = limitRaw === undefined || limitRaw === null ? 30 : Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400, 'invalid_pagination');
    const rows = await channelAll(
      this.store,
      'SELECT * FROM channel_event_deliveries WHERE subscription_id=? ORDER BY created_at DESC, seq DESC LIMIT ?',
      sub.id,
      limit,
    );
    return {
      subscription_id: sub.id,
      name: sub.name,
      state: sub.state,
      deliveries: rows.map(r => this.renderDelivery(r)),
    };
  }

  /** Dry-run preview against up to 7 days of recorded `channel_event_feed` history (Stage 1 + optional Stage 2 semantic sample). */
  async previewDryRun(
    actor: ActorContext,
    chatId: string,
    input: Json,
  ): Promise<Json> {
    fields(input, [
      'projects',
      'events',
      'filters',
      'match_prompt',
      'timezone',
      'aggregate_ms',
      'cooldown_ms',
      'quiet_start',
      'quiet_end',
      'quiet_policy',
      'max_triggers_per_day',
      'max_semantic_evals_per_day',
    ]);
    const chat = await this.host.employees.chat(chatId);
    await this.manage(actor, chat);
    return this.executeDryRun(chat, { actor }, input);
  }

  private simulateTriggerBatches(
    events: Array<{ created_at: number }>,
    timing: Pick<
      ChannelEventSubscriptionSpec,
      'timezone' | 'aggregate_ms' | 'cooldown_ms' | 'quiet_start' | 'quiet_end' | 'quiet_policy' | 'max_triggers_per_day'
    >,
  ): { quietDropped: number; estimatedTriggers: number } {
    let quietDropped = 0;
    let estimatedTriggers = 0;
    let windowEnd = -1;
    let lastTriggerAt = -1;
    const dayCounts = new Map<number, number>();
    for (const ev of events) {
      const plan = computeDeliverAfter(timing, ev.created_at);
      if (plan.action === 'drop') {
        quietDropped++;
        continue;
      }
      const dueAt = plan.deliverAfter;
      if (windowEnd >= 0 && ev.created_at <= windowEnd && dueAt <= windowEnd + Math.max(0, timing.aggregate_ms)) {
        continue; // merged into current batch
      }
      if (lastTriggerAt >= 0 && timing.cooldown_ms > 0 && dueAt - lastTriggerAt < timing.cooldown_ms) {
        continue; // suppressed by cooldown
      }
      const day = localDayKey(dueAt, timing.timezone);
      const count = dayCounts.get(day) ?? 0;
      if (count >= timing.max_triggers_per_day) continue;
      dayCounts.set(day, count + 1);
      estimatedTriggers++;
      windowEnd = dueAt;
      lastTriggerAt = dueAt;
    }
    return { quietDropped, estimatedTriggers };
  }

  /** Resolves the existing conversation model (group binding or management assistant) used for Stage 2 semantic judging. */
  private async resolveChatSemanticModel(
    chat: Row,
    bindingOverride?: Row,
  ): Promise<{ kind: 'group' | 'personal'; model: RuntimeModel; billedRepo: string | null }> {
    if (chat.chat_type === 'p2p') {
      const model = await serviceRoleModel(this.store, managementAssistant);
      return { kind: 'personal', model, billedRepo: null };
    }
    const binding = bindingOverride ?? await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding);
    const projects = scopeProjects(this.store, String(binding.principal_id));
    if (!projects.length) return fail(403, 'authority_revoked');
    const model = groupBindingModel(this.store, binding, projects);
    const billedRepo = binding.scope === 'repositories' && projects.length === 1 ? projects[0]! : null;
    return { kind: 'group', model, billedRepo };
  }

  private async executeDryRun(
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
    input: Json,
  ): Promise<Json> {
    const now = this.clock();
    const projectIds = await this.resolveProjects(chat, caller, input.projects);
    const events = validateEvents(input.events);
    const filters = validateFilters(input.filters);
    const timing = validateSubscriptionTimingAndBudgets(input, now);
    const rawMatchPrompt = input.match_prompt === undefined || input.match_prompt === null || input.match_prompt === ''
      ? null
      : text(input.match_prompt, CHANNEL_EVENT_LIMITS.max_match_prompt_length);
    if (rawMatchPrompt !== null && !this.allowSemanticFilter) {
      fail(400, 'channel_event_semantic_filter_unavailable', 'match_prompt');
    }

    const since = now - CHANNEL_EVENT_LIMITS.dry_run_window_ms;
    const scanLimit = CHANNEL_EVENT_LIMITS.dry_run_scan_limit;
    const rawFeedRows = await this.store.pg.sql`SELECT id, project_id, event_type, dedup_key, payload, created_at
      FROM channel_event_feed
      WHERE project_id = ANY(${projectIds}::text[])
        AND event_type = ANY(${events}::text[])
        AND created_at >= ${since}
      ORDER BY created_at DESC, id DESC
      LIMIT ${scanLimit + 1}`;
    const truncated = rawFeedRows.length > scanLimit;
    const feedRows = (truncated ? rawFeedRows.slice(0, scanLimit) : rawFeedRows).reverse();

    const matched: Array<ReturnType<typeof readEventFeedRow>> = [];
    for (const row of feedRows) {
      const parsed = readEventFeedRow(row);
      if (matchStage1({ projects: projectIds, events, filters }, parsed)) {
        matched.push(parsed);
      }
    }

    const stage1Sim = this.simulateTriggerBatches(matched, timing);
    let quietDropped = stage1Sim.quietDropped;
    let estimatedTriggers = stage1Sim.estimatedTriggers;
    const warnings = await this.webhookWarnings(projectIds, events);

    let semanticSummary: Json | null = null;
    const semanticById = new Map<number, { match: boolean | null; reason: string | null }>();

    if (rawMatchPrompt !== null) {
      const sampleLimit = CHANNEL_EVENT_LIMITS.dry_run_semantic_sample_limit;
      const sampleEvents = matched.slice(-sampleLimit);
      let semanticEvaluated = 0;
      let semanticMatched = 0;
      let semanticFiltered = 0;
      let semanticErrors = 0;
      let abortedReason: 'timeout' | 'errors' | 'stopped' | null = null;

      if (sampleEvents.length) {
        let modelTarget: { kind: 'group' | 'personal'; model: RuntimeModel; billedRepo: string | null } | null = null;
        try {
          modelTarget = await this.resolveChatSemanticModel(chat, 'binding' in caller ? caller.binding : undefined);
        } catch (error) {
          warnings.push({
            code: code(error),
            message: error instanceof TaskError && error.detail ? error.detail : '当前会话尚未配置可用的模型，无法试跑 Stage 2 语义精筛。',
          });
        }

        if (modelTarget) {
          const previewController = new AbortController();
          const onShutdown = () => {
            abortedReason ??= 'stopped';
            previewController.abort();
          };
          this.shutdownController.signal.addEventListener('abort', onShutdown, { once: true });
          if (this.shutdownController.signal.aborted) onShutdown();
          const deadlineAt = Date.now() + this.dryRunSemanticDeadlineMs;
          const deadlineTimer = setTimeout(() => {
            abortedReason ??= 'timeout';
            previewController.abort();
          }, this.dryRunSemanticDeadlineMs);
          deadlineTimer.unref?.();

          let nextIndex = 0;
          let consecutiveErrors = 0;
          const worker = async () => {
            for (;;) {
              if (this.stopped || previewController.signal.aborted) break;
              const remainingMs = deadlineAt - Date.now();
              if (remainingMs <= 0) {
                abortedReason ??= 'timeout';
                previewController.abort();
                break;
              }
              const idx = nextIndex++;
              if (idx >= sampleEvents.length) break;
              const ev = sampleEvents[idx]!;
              const repoName = String(ev.payload.repository ?? this.store.directory.project(ev.project_id)?.full_name ?? ev.project_id);
              const sampleTimeoutMs = Math.min(this.semanticTimeoutMs, remainingMs);
              const sampleStart = Date.now();
              try {
                const judged = await evaluateEventSemanticMatch({
                  store: this.store,
                  kind: modelTarget!.kind,
                  chatId: String(chat.id),
                  billedRepo: modelTarget!.billedRepo,
                  model: modelTarget!.model,
                  subscriptionName: 'preview_dry_run',
                  matchPrompt: rawMatchPrompt,
                  event: {
                    project_id: ev.project_id,
                    event_type: ev.event_type,
                    repository: repoName,
                    dedup_key: ev.dedup_key,
                    created_at: ev.created_at,
                    payload: ev.payload,
                  },
                  requestKey: 'preview-' + randomId(),
                  timeoutMs: sampleTimeoutMs,
                  guard: async () => {
                    if (this.stopped) fail(409, 'channel_stopped');
                    if (previewController.signal.aborted) fail(408, 'semantic_preview_aborted');
                  },
                  externalSignal: previewController.signal,
                });
                consecutiveErrors = 0;
                semanticEvaluated++;
                if (judged.match) semanticMatched++;
                else semanticFiltered++;
                semanticById.set(ev.id, { match: judged.match, reason: judged.reason });
              } catch (error) {
                if (this.stopped) {
                  abortedReason ??= 'stopped';
                  previewController.abort();
                  break;
                }
                const errCode = code(error);
                if (abortedReason && (errCode === 'semantic_preview_aborted' || errCode === 'model_unavailable' || previewController.signal.aborted)) {
                  break;
                }
                semanticErrors++;
                semanticById.set(ev.id, { match: null, reason: errCode });
                consecutiveErrors++;
                const hitTimeout = Date.now() >= deadlineAt
                  || (errCode === 'model_unavailable' && (Date.now() - sampleStart >= Math.max(0, sampleTimeoutMs - 50)
                    || (error instanceof TaskError && /超时|abort|取消/i.test(error.detail || ''))));
                if (hitTimeout) {
                  abortedReason ??= 'timeout';
                  previewController.abort();
                  break;
                }
                if (consecutiveErrors >= DRY_RUN_MAX_CONSECUTIVE_ERRORS) {
                  abortedReason ??= 'errors';
                  previewController.abort();
                  break;
                }
              }
            }
          };

          try {
            const workerCount = Math.min(DRY_RUN_SEMANTIC_CONCURRENCY, sampleEvents.length);
            await Promise.all(Array.from({ length: workerCount }, () => worker()));
          } finally {
            clearTimeout(deadlineTimer);
            this.shutdownController.signal.removeEventListener('abort', onShutdown);
          }

          if (abortedReason && abortedReason !== 'stopped') {
            warnings.push({
              code: 'semantic_preview_truncated',
              message: abortedReason === 'timeout'
                ? '语义试跑因模型响应较慢已提前结束，仅基于已完成样本估算；可稍后重试或先收窄 Stage 1 过滤条件。'
                : '语义试跑遇到连续模型异常已提前停止剩余样本，已降级保留已完成样本或 Stage 1 估算结果。',
            });
          }

          const truncatedByBreaker = abortedReason !== null && semanticEvaluated < sampleEvents.length;
          const semanticSampledForEstimate = matched.length > sampleEvents.length || truncatedByBreaker;
          if (semanticEvaluated > 0) {
            const passedEvents = sampleEvents.filter(ev => semanticById.get(ev.id)?.match === true);
            const stage2Sim = this.simulateTriggerBatches(passedEvents, timing);
            if (!semanticSampledForEstimate) {
              quietDropped = stage2Sim.quietDropped;
              estimatedTriggers = stage2Sim.estimatedTriggers;
            } else {
              const passRate = semanticMatched / semanticEvaluated;
              estimatedTriggers = semanticMatched === 0
                ? 0
                : Math.max(stage2Sim.estimatedTriggers, Math.round(stage1Sim.estimatedTriggers * passRate));
            }
          } else if (semanticErrors > 0 && !abortedReason) {
            estimatedTriggers = 0;
          }
        }
      }

      const semanticSampled = matched.length > sampleEvents.length || (abortedReason !== null && semanticEvaluated < sampleEvents.length);
      semanticSummary = {
        semantic_evaluated: semanticEvaluated,
        semantic_matched: semanticMatched,
        semantic_filtered: semanticFiltered,
        semantic_errors: semanticErrors,
        semantic_sampled: semanticSampled,
      };
    }

    return {
      window_days: 7,
      scanned_events: feedRows.length,
      truncated,
      stage1_matched: matched.length,
      ...(semanticSummary ?? {}),
      quiet_dropped: quietDropped,
      estimated_triggers: estimatedTriggers,
      sample_matches: matched.slice(-10).reverse().map(m => {
        const sem = semanticById.get(m.id);
        return {
          event_type: m.event_type,
          project_id: m.project_id,
          repository: String(m.payload.repository ?? this.store.directory.project(m.project_id)?.full_name ?? m.project_id),
          dedup_key: m.dedup_key,
          title: m.payload.title ?? m.payload.display_title ?? m.payload.workflow_run_name ?? m.payload.tag_name ?? null,
          html_url: m.payload.html_url ?? m.payload.console_url ?? null,
          created_at: m.created_at,
          ...(rawMatchPrompt !== null ? { semantic_match: sem?.match ?? null, semantic_reason: sem?.reason ?? null } : {}),
        };
      }),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /** Resolves a chat target by either internal `channel_chats.id` or external Feishu `chat_id` (`oc_...`) within actor authority. */
  private async resolveTargetChat(actor: ActorContext, rawTarget: string): Promise<Row> {
    const byId = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', rawTarget);
    if (byId) {
      const chat = await this.host.employees.chat(String(byId.id));
      await this.manage(actor, chat);
      return chat;
    }
    const candidates = await channelAll(this.store, "SELECT * FROM channel_chats WHERE chat_id=? AND state='active'", rawTarget);
    if (!candidates.length) return fail(404, 'channel_chat_not_found');
    const authorized: Row[] = [];
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const chat = await this.host.employees.chat(String(candidate.id));
        await this.manage(actor, chat);
        authorized.push(chat);
      } catch (error) {
        lastError = error;
      }
    }
    if (authorized.length === 1) return authorized[0]!;
    if (authorized.length > 1) return fail(400, 'channel_event_target_ambiguous');
    if (lastError instanceof HttpError) throw lastError;
    return fail(403, 'channel_event_subscription_forbidden');
  }

  // --- Conversational Tool (`conversation_subscriptions`) ------------------------------------------------------------
  /**
   * Unified tool entrypoint for:
   * - Group assistant (`caller = { binding }`): operates strictly on its own bound group (scheme B: any group member via @bot,
   *   projects strictly locked inside the group's bound scope).
   * - Feishu private chat & Web management assistant (`caller = { actor }`): manages own private chat subscriptions by default,
   *   lists manageable groups & personal chats via `action: "groups"`, or manages a specific bound group via `group_id` / `chat_id`.
   */
  async conversation(
    currentChatId: string | null,
    caller: { actor: ActorContext } | { binding: string },
    input: Json,
  ): Promise<Json> {
    const allowedKeys = 'actor' in caller
      ? ['action', 'group_id', 'chat_id', 'id', 'limit', ...MUTABLE_FIELDS]
      : ['action', 'id', 'limit', ...MUTABLE_FIELDS];
    fields(input, allowedKeys);
    const action = String(input.action ?? '');

    if ('actor' in caller && action === 'groups') {
      const [groups, personal] = await Promise.all([this.groups(caller.actor), this.personalChats(caller.actor)]);
      const allIds = [...groups, ...personal].map(c => String(c.id));
      const profiles = await chatProfiles(this.store, allIds);
      return {
        groups: groups.map(c => ({
          group_id: c.id,
          chat_id: c.id,
          feishu_chat_id: c.chat_id,
          name: profiles.get(String(c.id))?.display_name || null,
        })),
        personal_chats: personal.map(c => ({
          chat_id: c.id,
          feishu_chat_id: c.chat_id,
          name: profiles.get(String(c.id))?.display_name || null,
        })),
      };
    }

    // Resolve target chat and authority mode.
    let targetChat: Row;
    let scopeCaller: { actor: ActorContext } | { binding: Row };
    let authorId: string;

    if ('binding' in caller) {
      if (!currentChatId) return fail(403, 'channel_event_subscription_forbidden');
      targetChat = await this.host.employees.chat(currentChatId);
      const binding = targetChat.chat_type === 'p2p' ? undefined : await this.host.serviceBindings.active(targetChat.id);
      if (!binding || binding.id !== caller.binding) return fail(403, 'channel_event_subscription_forbidden');
      await this.host.serviceBindings.assertUsable(binding);
      scopeCaller = { binding };
      authorId = String(binding.principal_id);
    } else {
      const actor = caller.actor;
      // For actions targeting an existing subscription ID, resolve chat from that subscription if group_id/chat_id omitted.
      const explicitGroup = input.group_id !== undefined && input.group_id !== null && input.group_id !== '' ? text(input.group_id, 64) : null;
      const explicitChat = input.chat_id !== undefined && input.chat_id !== null && input.chat_id !== '' ? text(input.chat_id, 64) : null;

      if (!explicitGroup && !explicitChat && ['update', 'pause', 'resume', 'delete', 'history'].includes(action) && input.id) {
        const existing = await this.subscription(text(input.id, 64));
        targetChat = await this.host.employees.chat(existing.chat_id);
        await this.manage(actor, targetChat);
      } else if (explicitGroup || explicitChat) {
        const resolvedGroup = explicitGroup ? await this.resolveTargetChat(actor, explicitGroup) : null;
        if (resolvedGroup && resolvedGroup.chat_type === 'p2p') fail(400, 'group_chat_required', 'group_id');
        const resolvedChat = explicitChat ? await this.resolveTargetChat(actor, explicitChat) : null;
        if (resolvedGroup && resolvedChat && resolvedGroup.id !== resolvedChat.id) {
          fail(400, 'channel_event_target_ambiguous');
        }
        targetChat = (resolvedGroup ?? resolvedChat)!;
      } else if (currentChatId) {
        targetChat = await this.host.employees.chat(currentChatId);
        if (targetChat.chat_type !== 'p2p') fail(403, 'channel_event_subscription_forbidden');
        await this.manage(actor, targetChat);
      } else {
        // Web console without explicit target: auto-pick only when the user has exactly one active personal chat.
        const personal = await this.personalChats(actor);
        if (personal.length === 1) {
          targetChat = personal[0]!;
        } else if (personal.length === 0) {
          return fail(400, 'channel_event_target_chat_required', 'group_id', {
            detail: '当前未指定目标飞书会话；请先调用 action="groups" 查看可管理的群聊，或先在飞书私聊完成个人绑定。',
          });
        } else {
          return fail(400, 'channel_event_target_chat_required', 'chat_id', {
            detail: '检测到多个已绑定的飞书私聊，请先调用 action="groups" 并指定 chat_id 或 group_id。',
          });
        }
      }
      scopeCaller = { actor };
      authorId = actor.principal_id;
    }

    const { action: _a, group_id: _g, chat_id: _c, id, limit, ...spec } = input;
    if (action === 'list') {
      const rows = await channelAll(
        this.store,
        "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND state<>'deleted' ORDER BY created_at, seq",
        targetChat.id,
      );
      return {
        chat_id: targetChat.id,
        kind: targetChat.chat_type === 'p2p' ? 'personal' : 'group',
        subscriptions: await this.views(rows),
      };
    }
    if (action === 'preview_dry_run') {
      return this.executeDryRun(targetChat, scopeCaller, spec);
    }
    if (action === 'create') {
      const projectIds = await this.resolveProjects(targetChat, scopeCaller, spec.projects);
      const saved = await this.insert(targetChat, authorId, { timezone: 'Asia/Shanghai', ...spec }, projectIds);
      const warnings = await this.webhookWarnings(projectIds, validateEvents(spec.events));
      return { subscription: await this.view(saved), ...(warnings.length ? { warnings } : {}) };
    }
    if (!['update', 'pause', 'resume', 'delete', 'history'].includes(action)) {
      return fail(400, 'channel_event_subscription_action_invalid', 'action');
    }
    const old = await this.subscription(text(id, 64));
    if (old.chat_id !== targetChat.id) fail(404, 'channel_event_subscription_not_found');
    if (action === 'history') return this.readHistory(old, limit);
    if (action === 'delete') {
      await this.drop(old, authorId);
      return { id: old.id, state: 'deleted' };
    }
    if (action === 'pause' || action === 'resume') {
      return { subscription: await this.view(await this.change(old, targetChat, scopeCaller, authorId, { enabled: action === 'resume' })) };
    }
    const updated = await this.change(old, targetChat, scopeCaller, authorId, spec);
    const parsed = this.parseSpec(updated);
    const warnings = await this.webhookWarnings(parsed.projects, parsed.events);
    return { subscription: await this.view(updated), ...(warnings.length ? { warnings } : {}) };
  }

  // --- Event Feed Fan-out & Delivery Pipeline ------------------------------------------------------------------------
  /**
   * Drains pending task event queue rows and fans out new `channel_event_feed` entries through Stage 1 filters
   * into `channel_event_deliveries`, advancing `channel_event_cursor` atomically up to the exclusive-locked horizon.
   */
  async fanOut(): Promise<number> {
    if (this.stopped) return 0;
    await processPendingTaskChannelEvents(this.store, { origin: this.host.options.origin, nowMs: this.clock() });

    const window = await this.store.pg.transaction(async sql => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('channel_event_feed', 0))`;
      const [cursorRow] = await sql`SELECT sequence FROM channel_event_cursor WHERE id=1 FOR UPDATE`;
      const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS max_id FROM channel_event_feed`;
      const cursor = Number(cursorRow?.sequence ?? 0);
      const horizon = Number(maxRow?.max_id ?? 0);
      return { cursor, horizon };
    });
    if (window.horizon <= window.cursor) return 0;

    let cursor = window.cursor;
    let enqueued = 0;
    const now = this.clock();

    while (cursor < window.horizon && !this.stopped) {
      const feedBatch = await this.store.pg.sql`SELECT id, project_id, event_type, dedup_key, payload, created_at
        FROM channel_event_feed
        WHERE id > ${cursor} AND id <= ${window.horizon}
        ORDER BY id ASC
        LIMIT 100`;
      if (!feedBatch.length) {
        await this.store.pg.sql`UPDATE channel_event_cursor SET sequence = GREATEST(sequence, ${window.horizon}) WHERE id = 1`;
        break;
      }

      const activeSubs = await channelAll(this.store, "SELECT * FROM channel_event_subscriptions WHERE state='active' ORDER BY created_at, seq");
      const parsedSubs = activeSubs.map(row => ({ row, spec: this.parseSpec(row) }));
      const parsedEvents = feedBatch.map(r => readEventFeedRow(r));
      const lastId = parsedEvents.at(-1)!.id;

      await this.store.pg.transaction(async sql => {
        const [cur] = await sql`SELECT sequence FROM channel_event_cursor WHERE id=1 FOR UPDATE`;
        if (Number(cur?.sequence ?? 0) >= lastId) return;

        for (const ev of parsedEvents) {
          for (const { row: sub, spec } of parsedSubs) {
            if (!matchStage1(spec, ev)) continue;
            const plan = computeDeliverAfter(spec, now);
            const state = plan.action === 'drop'
              ? 'suppressed'
              : (Number(sub.has_semantic_filter) === 1 ? 'pending_semantic' : 'pending');
            const reason = plan.action === 'drop' ? plan.reason : null;
            const deliverAfter = plan.action === 'drop' ? now : plan.deliverAfter;
            const day = localDayKey(deliverAfter, spec.timezone);
            const deliveryId = randomId();
            const inserted = await sql`INSERT INTO channel_event_deliveries
              (id, subscription_id, chat_id, event_id, project_id, event_type, dedup_key, event_payload,
               state, batch_id, reason, error, subscription_revision, deliver_after, attempts, day,
               message_id, turn_id, outbox_id, engine_owner, created_at, updated_at)
              VALUES (${deliveryId}, ${String(sub.id)}, ${String(sub.chat_id)}, ${ev.id}, ${ev.project_id},
                ${ev.event_type}, ${ev.dedup_key}, ${JSON.stringify(ev.payload)}, ${state}, NULL, ${reason},
                NULL, ${Number(sub.revision)}, ${deliverAfter}, 0, ${day}, NULL, NULL, NULL, NULL, ${now}, ${now})
              ON CONFLICT (subscription_id, project_id, dedup_key) DO NOTHING
              RETURNING id`;
            if (inserted.length) enqueued++;
          }
        }
        await sql`UPDATE channel_event_cursor SET sequence = GREATEST(sequence, ${lastId}) WHERE id = 1`;
      });

      cursor = lastId;
    }

    return enqueued;
  }

  /** Processes feed fan-out and claims due Stage 3 delivery batches for read-only assistant turns. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    while (this.ticking) {
      await this.ticking;
      if (this.stopped) return;
    }
    const work = this.runTick().finally(() => { if (this.ticking === work) this.ticking = undefined; });
    this.ticking = work;
    await work;
  }

  private async runTick(): Promise<void> {
    if (this.stopped) return;
    await this.fanOut();
    if (this.stopped || safeShutdown.pausing) return;

    const now = this.clock();
    if (now - this.lastPruneAt > 3_600_000) {
      this.lastPruneAt = now;
      void pruneChannelEventHistory(this.store, now).catch(() => {});
    }

    // Stage 2: claim & launch lightweight semantic filtering without blocking group/personal chats.
    await this.processPendingSemantic(now);
    if (this.stopped || safeShutdown.pausing) return;

    const dueSubs = await channelAll(
      this.store,
      `SELECT subscription_id, chat_id, min(deliver_after) AS earliest
       FROM channel_event_deliveries
       WHERE state='pending' AND deliver_after <= ?
       GROUP BY subscription_id, chat_id
       ORDER BY earliest ASC
       LIMIT 20`,
      now,
    );

    for (const due of dueSubs) {
      if (this.stopped || safeShutdown.pausing) return;
      const subId = String(due.subscription_id);
      const chatId = String(due.chat_id);
      if (this.running.has(subId) || this.runningChats.has(chatId)) continue;
      if (this.host.chatBusy(chatId)) continue;

      this.runningChats.add(chatId);
      let started = false;
      try {
        await engineInstance(this.store).start(this.store.pg);
        const claimed = await channelTransaction(this.store, async () => {
          const sub = await channelGet(this.store, 'SELECT * FROM channel_event_subscriptions WHERE id=? FOR UPDATE', subId);
          if (!sub || sub.state !== 'active') {
            await channelRun(
              this.store,
              "UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_inactive', updated_at=? WHERE subscription_id=? AND state='pending' AND deliver_after<=?",
              now,
              subId,
              now,
            );
            return null;
          }
          const spec = this.parseSpec(sub);

          // Re-check live quiet window before waking the assistant.
          if (spec.quiet_start && spec.quiet_end) {
            const quietEnd = quietUntil({ timezone: spec.timezone, quiet_start: spec.quiet_start, quiet_end: spec.quiet_end }, now);
            if (quietEnd > now) {
              if (spec.quiet_policy === 'drop') {
                await channelRun(
                  this.store,
                  "UPDATE channel_event_deliveries SET state='suppressed', reason='quiet_dropped', updated_at=? WHERE subscription_id=? AND state='pending' AND deliver_after<=?",
                  now,
                  subId,
                  now,
                );
              } else {
                await channelRun(
                  this.store,
                  "UPDATE channel_event_deliveries SET deliver_after=?, updated_at=? WHERE subscription_id=? AND state='pending' AND deliver_after<=?",
                  quietEnd,
                  now,
                  subId,
                  now,
                );
              }
              return null;
            }
          }

          // Cross-process busy check.
          const runningRow = await channelGet(this.store, "SELECT 1 FROM channel_event_deliveries WHERE subscription_id=? AND state='running' LIMIT 1", subId);
          if (runningRow) return null;

          // Serialize personal subscription callbacks behind any active turn in the owner's private chat conversation.
          if (sub.kind === 'personal' && sub.owner_id) {
            const chatRow = await channelGet(this.store, 'SELECT connector_id, chat_id FROM channel_chats WHERE id=?', chatId);
            if (chatRow) {
              const busyPersonal = await this.store.pg.sql`SELECT 1 FROM management_messages m
                WHERE m.state IN ('pending', 'running')
                  AND (m.conversation_id = ${sub.conversation_id ? String(sub.conversation_id) : ''}
                    OR m.conversation_id IN (
                      SELECT s.conversation_id FROM channel_sessions s
                      WHERE s.connector_id=${String(chatRow.connector_id)}
                        AND s.chat_id=${String(chatRow.chat_id)}
                        AND s.project_id=''
                        AND s.principal_id=${String(sub.owner_id)}
                    ))
                LIMIT 1`;
              if (busyPersonal.length) return null;
            }
          }

          // Collect already-due deliveries first (deliver_after <= now) so an older future-deferred row can never
          // block a newly due delivery; then append optional sibling deliveries within the active aggregation window.
          const dueNow = await channelAll(
            this.store,
            "SELECT * FROM channel_event_deliveries WHERE subscription_id=? AND state='pending' AND deliver_after<=? ORDER BY deliver_after ASC, created_at ASC, seq ASC LIMIT ?",
            subId,
            now,
            CHANNEL_EVENT_LIMITS.max_batch_size,
          );
          if (!dueNow.length) return null;

          let candidateItems = dueNow;
          if (spec.aggregate_ms > 0 && dueNow.length < CHANNEL_EVENT_LIMITS.max_batch_size) {
            const siblings = await channelAll(
              this.store,
              "SELECT * FROM channel_event_deliveries WHERE subscription_id=? AND state='pending' AND deliver_after>? AND deliver_after<=? ORDER BY created_at ASC, seq ASC LIMIT ?",
              subId,
              now,
              now + spec.aggregate_ms,
              CHANNEL_EVENT_LIMITS.max_batch_size - dueNow.length,
            );
            if (siblings.length) candidateItems = [...dueNow, ...siblings];
          }

          // Re-verify any pending items queued under an older subscription revision against current Stage 1 scope/filters,
          // and verify `semantic_digest` against current `match_prompt` so pause/resume or non-semantic revision bumps
          // preserve valid Stage 2 verdicts (F4) while added/changed `match_prompt` rules can never be bypassed (F2).
          const currentRev = Number(sub.revision);
          const expectedSemanticDigest = spec.match_prompt ? digest(spec.match_prompt) : null;
          const staleIds: string[] = [];
          const reSemanticIds: string[] = [];
          const dueItems: Row[] = [];
          for (const item of candidateItems) {
            if (Number(item.subscription_revision) !== currentRev) {
              let payload: Json = {};
              try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
              const stillMatches = matchStage1(spec, {
                project_id: String(item.project_id),
                event_type: String(item.event_type) as ChannelEventType,
                payload,
              });
              if (!stillMatches) {
                staleIds.push(String(item.id));
                continue;
              }
            }
            if (expectedSemanticDigest !== null && String(item.semantic_digest ?? '') !== expectedSemanticDigest) {
              reSemanticIds.push(String(item.id));
              continue;
            }
            dueItems.push(item);
          }
          if (staleIds.length) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='subscription_updated', updated_at=${now}
              WHERE id = ANY(${staleIds}::text[]) AND state='pending'`;
          }
          if (reSemanticIds.length) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='pending_semantic', engine_owner=NULL, reason=NULL, semantic_digest=NULL, subscription_revision=${currentRev}, updated_at=${now}
              WHERE id = ANY(${reSemanticIds}::text[]) AND state='pending'`;
            await notifyChannelWork(this.store);
          }
          if (!dueItems.length || !dueItems.some(item => Number(item.deliver_after) <= now)) return null;
          // Ensure the batch leader is always an already-due item.
          const dueLeaderIdx = dueItems.findIndex(item => Number(item.deliver_after) <= now);
          if (dueLeaderIdx > 0) {
            const [picked] = dueItems.splice(dueLeaderIdx, 1);
            dueItems.unshift(picked!);
          }
          const itemIds = dueItems.map(item => String(item.id));

          // Cooldown guardrail.
          const previousLastTriggeredAt = sub.last_triggered_at != null ? Number(sub.last_triggered_at) : null;
          if (previousLastTriggeredAt !== null && previousLastTriggeredAt > 0 && spec.cooldown_ms > 0 && now - previousLastTriggeredAt < spec.cooldown_ms) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='cooldown_active', updated_at=${now}
              WHERE id = ANY(${itemIds}::text[]) AND state='pending'`;
            return null;
          }

          // Daily quota guardrail (counts batches, not individual aggregated events).
          const today = localDayKey(now, spec.timezone);
          const [quotaRow] = await this.store.pg.sql`SELECT count(*)::int AS count
            FROM channel_event_deliveries
            WHERE subscription_id=${subId} AND day=${today}
              AND state IN ('running', 'delivered', 'silent')
              AND (batch_id IS NULL OR batch_id = id)`;
          if (Number(quotaRow?.count ?? 0) >= spec.max_triggers_per_day) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='daily_quota_exceeded', updated_at=${now}
              WHERE id = ANY(${itemIds}::text[]) AND state='pending'`;
            return null;
          }

          const leader = dueItems[0]!;
          const leaderId = String(leader.id);
          const memberIds = itemIds.slice(1);
          const owner = engineInstance(this.store).id;

          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='running', batch_id=${leaderId}, subscription_revision=${currentRev},
                day=${today}, attempts=attempts+1, engine_owner=${owner}, updated_at=${now}
            WHERE id=${leaderId} AND state='pending'`;
          if (memberIds.length) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='batched', batch_id=${leaderId}, subscription_revision=${currentRev},
                  day=${today}, updated_at=${now}
              WHERE id = ANY(${memberIds}::text[]) AND state='pending'`;
          }
          await channelRun(this.store, 'UPDATE channel_event_subscriptions SET last_triggered_at=?, updated_at=? WHERE id=?', now, now, subId);

          return { sub, spec, leader, batch: dueItems, claimedAt: now, previousLastTriggeredAt };
        });

        if (claimed) {
          started = true;
          this.start(claimed.sub, claimed.spec, claimed.leader, claimed.batch, claimed.claimedAt, claimed.previousLastTriggeredAt);
        }
      } finally {
        if (!started) this.runningChats.delete(chatId);
      }
    }
  }

  private start(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    leader: Row,
    batch: Row[],
    claimedAt: number,
    previousLastTriggeredAt: number | null,
  ): void {
    const subId = String(sub.id);
    const chatId = String(sub.chat_id);
    const runState = { leaderId: String(leader.id) };
    const work = this.execute(sub, spec, runState, batch).catch(async error => {
      if (this.stopped) return;
      const reason = code(error);
      const withdrawn = isWithdrawnAuthority(error);
      const now = this.clock();
      const activeLeaderId = runState.leaderId;

      // If another turn entered this chat right before host.exclusive(), requeue cleanly and restore last_triggered_at
      // so cooldown windows never swallow the re-queued event.
      if (reason === 'channel_chat_busy') {
        await channelTransaction(this.store, async () => {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='pending', batch_id=NULL, engine_owner=NULL,
                deliver_after=${now + 2000}, attempts=GREATEST(0, attempts - 1), updated_at=${now}
            WHERE (id=${activeLeaderId} OR batch_id=${activeLeaderId}) AND state IN ('running', 'batched')`;
          await channelRun(
            this.store,
            'UPDATE channel_event_subscriptions SET last_triggered_at=?, updated_at=? WHERE id=? AND last_triggered_at=?',
            previousLastTriggeredAt,
            now,
            subId,
            claimedAt,
          );
        });
        return;
      }

      await channelTransaction(this.store, async () => {
        if (withdrawn) {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='suppressed', reason=${reason}, error=NULL, updated_at=${now}
            WHERE (id=${activeLeaderId} OR batch_id=${activeLeaderId}) AND state IN ('running', 'batched')`;
          await channelRun(
            this.store,
            "UPDATE channel_event_subscriptions SET state='paused', reason=?, revision=revision+1, updated_at=? WHERE id=? AND state='active'",
            reason === 'channel_event_project_out_of_scope' ? 'authority_revoked' : reason,
            now,
            subId,
          );
        } else {
          await this.store.pg.sql`UPDATE channel_event_deliveries
            SET state='failed', error=${reason}, updated_at=${now}
            WHERE (id=${activeLeaderId} OR batch_id=${activeLeaderId}) AND state IN ('running', 'batched')`;
        }
      });

      if (withdrawn) return;
      if (sub.kind === 'group') {
        await this.host.notifyGroupBackgroundFailure(chatId, error, {
          source: 'event_subscription',
          sourceId: activeLeaderId,
          label: `事件订阅「${spec.name}」`,
        });
      }
    }).catch(err => console.error('[channel-events] delivery completion failed:', err))
      .finally(() => {
        if (this.running.get(subId) === work) this.running.delete(subId);
        this.runningChats.delete(chatId);
        if (!this.stopped) void notifyChannelWork(this.store).catch(() => {});
      });
    this.running.set(subId, work);
  }

  /** Re-verifies delivery liveness, chat authority, and live project access before execution and each tool call. */
  private async guard(subId: string, leaderId: string): Promise<void> {
    if (this.stopped) fail(409, 'channel_stopped');
    const row = await channelGet(
      this.store,
      `SELECT s.chat_id, s.kind, s.owner_id, s.projects, d.id AS delivery_id, d.state AS delivery_state
       FROM channel_event_subscriptions s
       LEFT JOIN channel_event_deliveries d ON d.id=? AND d.subscription_id=s.id
       WHERE s.id=?`,
      leaderId,
      subId,
    );
    if (!row || row.delivery_id === null || row.delivery_state !== 'running') {
      return fail(409, 'channel_event_delivery_inactive');
    }
    const chat = await this.host.employees.chat(row.chat_id);
    if (row.kind === 'personal') {
      await this.owner(chat, row.owner_id);
      return;
    }
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding);
  }

  // --- Stage 2 Semantic Filter Pipeline ------------------------------------------------------------------------------
  /**
   * Claims `pending_semantic` deliveries with bounded concurrency, enforcing daily semantic evaluation budgets
   * (`max_semantic_evals_per_day`) fail-closed before launching tool-free single-shot model evaluations.
   */
  private async processPendingSemantic(now: number): Promise<void> {
    const slots = MAX_CONCURRENT_SEMANTIC - this.inFlightSemanticIds.size;
    if (slots <= 0) return;

    const staleBefore = now - SEMANTIC_LEASE_STALE_MS;
    const candidates = await channelAll(
      this.store,
      `SELECT id, subscription_id FROM channel_event_deliveries
       WHERE state='pending_semantic' AND (engine_owner IS NULL OR updated_at < ?)
       ORDER BY created_at ASC, seq ASC
       LIMIT ?`,
      staleBefore,
      Math.max(slots * 2, 8),
    );
    if (!candidates.length) return;

    await engineInstance(this.store).start(this.store.pg);
    const owner = engineInstance(this.store).id;
    let launched = 0;

    for (const candidate of candidates) {
      if (this.stopped || safeShutdown.pausing || launched >= slots) break;
      const deliveryId = String(candidate.id);
      if (this.inFlightSemanticIds.has(deliveryId)) continue;

      const claimed = await channelTransaction(this.store, async () => {
        // Strict lock order: subscription -> delivery -> semantic_usage (matches change() and runTick(), preventing deadlocks).
        const sub = await channelGet(this.store, 'SELECT * FROM channel_event_subscriptions WHERE id=? FOR UPDATE', String(candidate.subscription_id));
        const item = await channelGet(
          this.store,
          `SELECT * FROM channel_event_deliveries
           WHERE id=? AND state='pending_semantic' AND (engine_owner IS NULL OR updated_at < ?)
           FOR UPDATE SKIP LOCKED`,
          deliveryId,
          staleBefore,
        );
        if (!item) return null;

        if (!sub || sub.state !== 'active') {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_inactive', engine_owner=NULL, updated_at=? WHERE id=?",
            now,
            deliveryId,
          );
          return null;
        }
        const spec = this.parseSpec(sub);

        // Re-check Stage 1 if subscription revision changed after fan-out.
        if (Number(item.subscription_revision) !== Number(sub.revision)) {
          let payload: Json = {};
          try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
          if (!matchStage1(spec, { project_id: String(item.project_id), event_type: String(item.event_type) as ChannelEventType, payload })) {
            await channelRun(
              this.store,
              "UPDATE channel_event_deliveries SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=? WHERE id=?",
              now,
              deliveryId,
            );
            return null;
          }
        }

        // If semantic filter was removed on update, promote straight to Stage 3 pending.
        if (!spec.match_prompt) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='pending', engine_owner=NULL, subscription_revision=?, updated_at=? WHERE id=?",
            Number(sub.revision),
            now,
            deliveryId,
          );
          return null;
        }

        // Save semantic tokens when live quiet window drops events.
        if (spec.quiet_start && spec.quiet_end && spec.quiet_policy === 'drop') {
          const quietEnd = quietUntil({ timezone: spec.timezone, quiet_start: spec.quiet_start, quiet_end: spec.quiet_end }, now);
          if (quietEnd > now) {
            await channelRun(
              this.store,
              "UPDATE channel_event_deliveries SET state='suppressed', reason='quiet_dropped', engine_owner=NULL, updated_at=? WHERE id=?",
              now,
              deliveryId,
            );
            return null;
          }
        }

        // Save semantic tokens if cooldown already suppresses this delivery at its scheduled delivery time.
        const lastTriggeredAt = sub.last_triggered_at != null ? Number(sub.last_triggered_at) : null;
        if (lastTriggeredAt !== null && lastTriggeredAt > 0 && spec.cooldown_ms > 0
          && Math.max(now, Number(item.deliver_after)) - lastTriggeredAt < spec.cooldown_ms) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason='cooldown_active', engine_owner=NULL, updated_at=? WHERE id=?",
            now,
            deliveryId,
          );
          return null;
        }

        // Save semantic tokens if today's Stage 3 trigger quota is already exhausted and this event delivers today.
        const today = localDayKey(now, spec.timezone);
        const deliverDay = localDayKey(Math.max(now, Number(item.deliver_after)), spec.timezone);
        if (deliverDay === today) {
          const [triggerQuotaRow] = await this.store.pg.sql`SELECT count(*)::int AS count
            FROM channel_event_deliveries
            WHERE subscription_id=${String(sub.id)} AND day=${today}
              AND state IN ('running', 'delivered', 'silent')
              AND (batch_id IS NULL OR batch_id = id)`;
          if (Number(triggerQuotaRow?.count ?? 0) >= spec.max_triggers_per_day) {
            await channelRun(
              this.store,
              "UPDATE channel_event_deliveries SET state='suppressed', reason='daily_quota_exceeded', engine_owner=NULL, updated_at=? WHERE id=?",
              now,
              deliveryId,
            );
            return null;
          }
        }

        // Immutable daily semantic evaluation budget guardrail (F1): tracked per (subscription_id, eval local day)
        // in `channel_event_semantic_usage`, decoupled from mutable delivery `day`/`reason` fields.
        await this.store.pg.sql`INSERT INTO channel_event_semantic_usage (subscription_id, day, eval_count, updated_at)
          VALUES (${String(sub.id)}, ${today}, 0, ${now})
          ON CONFLICT (subscription_id, day) DO NOTHING`;
        const [budgetRow] = await this.store.pg.sql`SELECT eval_count
          FROM channel_event_semantic_usage
          WHERE subscription_id=${String(sub.id)} AND day=${today}
          FOR UPDATE`;
        if (Number(budgetRow?.eval_count ?? 0) >= spec.max_semantic_evals_per_day) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason='semantic_budget_exceeded', engine_owner=NULL, updated_at=? WHERE id=?",
            now,
            deliveryId,
          );
          return null;
        }
        await this.store.pg.sql`UPDATE channel_event_semantic_usage
          SET eval_count = eval_count + 1, updated_at = ${now}
          WHERE subscription_id=${String(sub.id)} AND day=${today}`;

        await channelRun(
          this.store,
          `UPDATE channel_event_deliveries
           SET engine_owner=?, subscription_revision=?, attempts=attempts+1, updated_at=?
           WHERE id=? AND state='pending_semantic'`,
          owner,
          Number(sub.revision),
          now,
          deliveryId,
        );
        return { sub, spec, item };
      });

      if (!claimed) continue;
      launched++;
      this.startSemanticEvaluation(claimed.sub, claimed.spec, claimed.item, owner);
    }
  }

  private startSemanticEvaluation(sub: Row, spec: ChannelEventSubscriptionSpec, item: Row, owner: string): void {
    const deliveryId = String(item.id);
    this.inFlightSemanticIds.add(deliveryId);
    const work = this.runSemanticEvaluation(sub, spec, item, owner)
      .catch(err => console.error('[channel-events] semantic evaluation completion failed:', err))
      .finally(() => {
        this.inFlightSemanticIds.delete(deliveryId);
        this.runningSemantic.delete(work);
      });
    this.runningSemantic.add(work);
  }

  private async runSemanticEvaluation(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    item: Row,
    owner: string,
  ): Promise<void> {
    const subId = String(sub.id);
    const deliveryId = String(item.id);
    const chatId = String(sub.chat_id);
    const guard = async () => {
      if (this.stopped) fail(409, 'channel_stopped');
      const live = await channelGet(
        this.store,
        `SELECT s.state AS sub_state, d.state AS del_state, d.engine_owner
         FROM channel_event_subscriptions s
         LEFT JOIN channel_event_deliveries d ON d.id=? AND d.subscription_id=s.id
         WHERE s.id=?`,
        deliveryId,
        subId,
      );
      if (!live || live.sub_state !== 'active' || live.del_state !== 'pending_semantic' || live.engine_owner !== owner) {
        fail(409, 'channel_event_delivery_inactive');
      }
    };

    try {
      await guard();
      const chat = await this.host.employees.chat(chatId);
      let modelTarget: { kind: 'group' | 'personal'; model: RuntimeModel; billedRepo: string | null };

      if (sub.kind === 'personal') {
        const confined = Boolean(this.host.applicationTenant(chat));
        await this.host.renewal([String(sub.owner_id)], { confined });
        const ownerRow = await this.owner(chat, String(sub.owner_id));
        const syncGuard = () => { if (this.stopped) fail(409, 'channel_stopped'); };
        let actor = restrictActor(this.host.personalActor(ownerRow.principal_id, chat, 'api'), syncGuard);
        if (confined && !this.host.management.service.projects(actor).length && !await this.host.proofLapsed(ownerRow.principal_id, { confined: true })) {
          await this.host.syncPrincipalFromCache(ownerRow.principal_id);
          actor = restrictActor(this.host.personalActor(ownerRow.principal_id, chat, 'api'), syncGuard);
        }
        const allowedSet = new Set(this.host.management.service.projects(actor));
        if (spec.projects.every(id => !allowedSet.has(id))) {
          fail(403, 'authority_revoked');
        }
        if (!allowedSet.has(String(item.project_id))) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason='authority_revoked', engine_owner=NULL, updated_at=? WHERE id=? AND state='pending_semantic' AND engine_owner=?",
            this.clock(),
            deliveryId,
            owner,
          );
          return;
        }
        modelTarget = await this.resolveChatSemanticModel(chat);
      } else {
        const binding = await this.host.serviceBindings.active(chat.id);
        if (!binding) return fail(403, 'channel_service_binding_disabled');
        await this.host.serviceBindings.assertUsable(binding);
        const reach = this.host.serviceBindings.reach(binding);
        const allowedSet = new Set(reach.projects.map(p => String(p.id)));
        if (spec.projects.every(id => !allowedSet.has(id))) {
          fail(403, 'authority_revoked');
        }
        if (!allowedSet.has(String(item.project_id))) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason='authority_revoked', engine_owner=NULL, updated_at=? WHERE id=? AND state='pending_semantic' AND engine_owner=?",
            this.clock(),
            deliveryId,
            owner,
          );
          return;
        }
        modelTarget = await this.resolveChatSemanticModel(chat, binding);
      }

      const parsedEvent = this.parseBatchEvents([item])[0]!;
      let judged;
      let attempt = 0;
      for (;;) {
        attempt++;
        try {
          judged = await evaluateEventSemanticMatch({
            store: this.store,
            kind: modelTarget.kind,
            chatId,
            billedRepo: modelTarget.billedRepo,
            model: modelTarget.model,
            subscriptionName: spec.name,
            matchPrompt: spec.match_prompt!,
            event: parsedEvent,
            requestKey: `${deliveryId}:a${attempt}`,
            timeoutMs: this.semanticTimeoutMs,
            guard,
            externalSignal: this.shutdownController.signal,
          });
          break;
        } catch (error) {
          if (attempt < 2 && !this.stopped && scheduleTransient(error)) {
            await new Promise(resolve => setTimeout(resolve, this.semanticRetryDelayMs));
            await guard();
            continue;
          }
          throw error;
        }
      }

      const now = this.clock();
      await guard();
      if (judged.match) {
        const reasonTag = `semantic:${judged.reason}`.slice(0, 180);
        const promptDigest = digest(spec.match_prompt!);
        const updated = await channelRun(
          this.store,
          `UPDATE channel_event_deliveries
           SET state='pending', reason=?, semantic_digest=?, error=NULL, engine_owner=NULL, attempts=0, updated_at=?
           WHERE id=? AND state='pending_semantic' AND engine_owner=?`,
          reasonTag,
          promptDigest,
          now,
          deliveryId,
          owner,
        );
        if (updated.changes && !this.stopped) {
          await notifyChannelWork(this.store);
        }
      } else {
        await channelRun(
          this.store,
          `UPDATE channel_event_deliveries
           SET state='filtered_semantic', reason=?, error=NULL, engine_owner=NULL, updated_at=?
           WHERE id=? AND state='pending_semantic' AND engine_owner=?`,
          judged.reason || 'semantic_no_match',
          now,
          deliveryId,
          owner,
        );
      }
    } catch (error) {
      if (this.stopped) return;
      const reason = code(error);
      if (reason === 'channel_event_delivery_inactive') return;
      const withdrawn = isWithdrawnAuthority(error);
      const now = this.clock();

      await channelTransaction(this.store, async () => {
        if (withdrawn) {
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='suppressed', reason=?, error=NULL, engine_owner=NULL, updated_at=? WHERE id=? AND state='pending_semantic' AND engine_owner=?",
            reason,
            now,
            deliveryId,
            owner,
          );
          await channelRun(
            this.store,
            "UPDATE channel_event_subscriptions SET state='paused', reason=?, revision=revision+1, updated_at=? WHERE id=? AND state='active'",
            reason === 'channel_event_project_out_of_scope' ? 'authority_revoked' : reason,
            now,
            subId,
          );
        } else {
          // Fail closed: never silently promote unjudged events to Stage 3; stamp `semantic:failed` so it counts against daily budget.
          await channelRun(
            this.store,
            "UPDATE channel_event_deliveries SET state='failed', reason='semantic:failed', error=?, engine_owner=NULL, updated_at=? WHERE id=? AND state='pending_semantic' AND engine_owner=?",
            reason,
            now,
            deliveryId,
            owner,
          );
        }
      });

      if (withdrawn) return;
      if (sub.kind === 'group') {
        await this.host.notifyGroupBackgroundFailure(chatId, error, {
          source: 'event_subscription',
          sourceId: deliveryId,
          label: `事件订阅「${spec.name}」（语义筛选）`,
        });
      }
    }
  }

  private async finishBatch(
    leaderId: string,
    state: 'delivered' | 'silent' | 'suppressed' | 'failed',
    options: { reason?: string | null; error?: string | null; outboxId?: string | null; turnId?: string | null; messageId?: string | null } = {},
  ): Promise<void> {
    const now = this.clock();
    await this.store.pg.sql`UPDATE channel_event_deliveries
      SET state=${state},
          reason=COALESCE(${options.reason ?? null}, reason),
          error=${options.error ?? null},
          outbox_id=COALESCE(${options.outboxId ?? null}, outbox_id),
          turn_id=COALESCE(${options.turnId ?? null}, turn_id),
          message_id=COALESCE(${options.messageId ?? null}, message_id),
          updated_at=${now}
      WHERE (id=${leaderId} OR batch_id=${leaderId}) AND state IN ('running', 'batched')`;
  }

  private async execute(sub: Row, spec: ChannelEventSubscriptionSpec, runState: { leaderId: string }, batch: Row[]): Promise<void> {
    const subId = String(sub.id);
    let failure: unknown;
    const check = async () => { try { await this.guard(subId, runState.leaderId); } catch (error) { failure ??= error; throw error; } };
    const syncGuard = () => { if (this.stopped) fail(409, 'channel_stopped'); if (failure) throw failure; };
    await check();

    const chat = await this.host.employees.chat(sub.chat_id);
    if (sub.kind === 'personal') {
      await this.executePersonal(sub, spec, chat, runState, batch, syncGuard, check);
    } else {
      await this.executeGroup(sub, spec, chat, runState, batch, check);
    }
  }

  /**
   * Suppresses revoked deliveries inside a mixed-project batch; if the original batch leader itself was revoked,
   * atomically promotes the first authorized delivery to leader so `guard()` and `finishBatch()` remain valid.
   */
  private async suppressRevokedAndPromoteLeader(
    runState: { leaderId: string },
    authorized: Row[],
    revokedIds: string[],
  ): Promise<string> {
    if (!revokedIds.length) return runState.leaderId;
    const now = this.clock();
    const oldLeaderId = runState.leaderId;
    if (!revokedIds.includes(oldLeaderId)) {
      await this.store.pg.sql`UPDATE channel_event_deliveries
        SET state='suppressed', reason='authority_revoked', batch_id=NULL, updated_at=${now}
        WHERE id = ANY(${revokedIds}::text[])`;
      return oldLeaderId;
    }
    const newLeaderId = String(authorized[0]!.id);
    const remainingIds = authorized.slice(1).map(r => String(r.id));
    const owner = engineInstance(this.store).id;
    await channelTransaction(this.store, async () => {
      await this.store.pg.sql`UPDATE channel_event_deliveries
        SET state='suppressed', reason='authority_revoked', batch_id=NULL, engine_owner=NULL, updated_at=${now}
        WHERE id = ANY(${revokedIds}::text[])`;
      await this.store.pg.sql`UPDATE channel_event_deliveries
        SET state='running', batch_id=${newLeaderId}, engine_owner=${owner},
            attempts=GREATEST(attempts, 1), updated_at=${now}
        WHERE id=${newLeaderId} AND state='batched'`;
      if (remainingIds.length) {
        await this.store.pg.sql`UPDATE channel_event_deliveries
          SET batch_id=${newLeaderId}, updated_at=${now}
          WHERE id = ANY(${remainingIds}::text[]) AND state='batched'`;
      }
    });
    runState.leaderId = newLeaderId;
    return newLeaderId;
  }

  private filterAuthorizedBatch(
    spec: ChannelEventSubscriptionSpec,
    batch: Row[],
    allowedProjectIds: Set<string>,
  ): { authorized: Row[]; revokedIds: string[]; allSubProjectsRevoked: boolean } {
    const allSubProjectsRevoked = spec.projects.every(id => !allowedProjectIds.has(id));
    const authorized: Row[] = [];
    const revokedIds: string[] = [];
    for (const item of batch) {
      if (allowedProjectIds.has(String(item.project_id))) authorized.push(item);
      else revokedIds.push(String(item.id));
    }
    return { authorized, revokedIds, allSubProjectsRevoked };
  }

  private parseBatchEvents(items: Row[]): Array<{ project_id: string; event_type: string; repository: string; dedup_key: string; created_at: number; payload: Json }> {
    return items.map(item => {
      let payload: Json = {};
      try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
      const repo = this.store.directory.project(String(item.project_id));
      return {
        project_id: String(item.project_id),
        event_type: String(item.event_type),
        repository: String(payload.repository ?? repo?.full_name ?? item.project_id),
        dedup_key: String(item.dedup_key),
        created_at: Number(item.created_at),
        payload,
      };
    });
  }

  /** Wakes the private chat owner's management assistant in strict read-only mode. */
  private async executePersonal(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    chat: Row,
    runState: { leaderId: string },
    batch: Row[],
    syncGuard: () => void,
    check: () => Promise<void>,
  ): Promise<void> {
    const confined = Boolean(this.host.applicationTenant(chat));
    await this.host.renewal([String(sub.owner_id)], { confined });
    const owner = await this.owner(chat, String(sub.owner_id));
    let actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), syncGuard);
    const management = this.host.management;

    if (confined && !management.service.projects(actor).length && !await this.host.proofLapsed(owner.principal_id, { confined: true })) {
      await this.host.syncPrincipalFromCache(owner.principal_id);
      actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), syncGuard);
    }

    // Live project scope check before waking the model.
    const allowedSet = new Set(management.service.projects(actor));
    const { authorized, revokedIds, allSubProjectsRevoked } = this.filterAuthorizedBatch(spec, batch, allowedSet);
    if (allSubProjectsRevoked) {
      fail(403, 'authority_revoked');
    }
    if (!authorized.length) {
      await this.finishBatch(runState.leaderId, 'suppressed', { reason: 'authority_revoked' });
      return;
    }
    const leaderId = await this.suppressRevokedAndPromoteLeader(runState, authorized, revokedIds);

    // Prefer the chat's active personal management session so follow-up questions in the private chat keep full context.
    let conversation: string | null = null;
    const activeSession = await channelGet(
      this.store,
      `SELECT s.conversation_id FROM channel_sessions s
       JOIN management_conversations m ON m.id=s.conversation_id AND m.deleted_at IS NULL
       WHERE s.connector_id=? AND s.chat_id=? AND s.project_id='' AND s.principal_id=?
       ORDER BY s.last_message_at DESC LIMIT 1`,
      chat.connector_id,
      chat.chat_id,
      actor.principal_id,
    );
    if (activeSession?.conversation_id) {
      conversation = String(activeSession.conversation_id);
    } else if (sub.conversation_id) {
      const exists = await this.store.pg.sql`SELECT 1 FROM management_conversations WHERE id=${String(sub.conversation_id)} AND principal_id=${actor.principal_id} AND deleted_at IS NULL`;
      if (exists.length) conversation = String(sub.conversation_id);
    }
    if (!conversation) {
      conversation = String(((await management.create(actor, { scope: this.host.personalScope(actor) })).conversation as Json).id);
      await channelRun(this.store, 'UPDATE channel_event_subscriptions SET conversation_id=? WHERE id=?', conversation, sub.id);
    }

    const requestPrompt = buildEventCallbackPrompt({
      subscriptionName: spec.name,
      subscriptionPrompt: spec.prompt,
      timezone: spec.timezone,
      nowMs: this.clock(),
      events: this.parseBatchEvents(authorized),
    });

    const sent = await management.send(
      actor,
      conversation,
      { content: requestPrompt, source_message: 'event_sub:' + leaderId },
      { eventSubscription: true },
    );
    await channelRun(this.store, 'UPDATE channel_event_deliveries SET message_id=? WHERE id=?', String(sent.id), leaderId);

    const refresh = setInterval(() => { void check().catch(() => {}); }, 1000);
    refresh.unref();
    try { await management.active.get(String(sent.id))?.work; }
    finally { clearInterval(refresh); }

    await check();
    assertCurrent(actor);
    const message = (await readMessage(this.store, String(sent.id)))!;
    if (message.state === 'stopped') fail(409, 'conversation_stopped');
    const answer = await lastEvent(this.store, String(message.id), 'reply');
    const cardEvent = await lastEvent(this.store, String(message.id), 'feishu_card');
    const reply = answer ? JSON.parse(String(answer.data)) : {};
    const stagedCard = message.state === 'completed' && cardEvent ? JSON.parse(String(cardEvent.data)).card as StagedFeishuCard : undefined;

    if (message.state === 'completed' && (reply.silent || (!String(reply.text ?? '').trim() && !stagedCard))) {
      await this.finishBatch(leaderId, 'silent', { messageId: String(message.id) });
      return;
    }

    if (message.state !== 'completed') {
      const errorEv = await lastEvent(this.store, String(message.id), 'error');
      const errCode = errorEv ? String(JSON.parse(String(errorEv.data)).error ?? message.state) : String(message.state);
      fail(502, errCode);
    }

    const replyText = stagedCard && !reply.silent ? '' : await this.host.personalReply(actor, message);
    const protection = {
      kind: 'channel_event_subscription',
      subscription_id: sub.id,
      delivery_id: leaderId,
      chat_id: chat.id,
      principal_id: actor.principal_id,
      authorization_revision: actor.authorization_revision,
    };
    const cardFence = stagedCard && !reply.silent ? this.host.personalCardFence(chat, actor.principal_id) : undefined;
    await channelTransaction(this.store, async () => {
      const outbox = stagedCard && !reply.silent
        ? await this.host.postCard(
            chat,
            stagedCard,
            'channel-event-sub:' + leaderId,
            'event_sub:' + leaderId,
            protection,
            { kind: 'personal', id: actor.principal_id, fence: cardFence! },
            { footerNote: `事件订阅「${spec.name}」` },
          )
        : await this.host.post(
            chat,
            `事件订阅「${spec.name}」\n\n${replyText}`,
            'channel-event-sub:' + leaderId,
            'event_sub:' + leaderId,
            protection,
          );
      await this.finishBatch(leaderId, 'delivered', { outboxId: outbox, messageId: String(message.id) });
    });
  }

  /** Wakes the bound group's assistant in strict read-only mode under the group's exclusive queue. */
  private async executeGroup(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    chat: Row,
    runState: { leaderId: string },
    batch: Row[],
    guard: () => Promise<void>,
  ): Promise<void> {
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding);

    // Re-verify live group project scope.
    const reach = this.host.serviceBindings.reach(binding);
    const allowedSet = new Set(reach.projects.map(p => String(p.id)));
    const { authorized, revokedIds, allSubProjectsRevoked } = this.filterAuthorizedBatch(spec, batch, allowedSet);
    if (allSubProjectsRevoked) {
      fail(403, 'authority_revoked');
    }
    if (!authorized.length) {
      await this.finishBatch(runState.leaderId, 'suppressed', { reason: 'authority_revoked' });
      return;
    }
    const leaderId = await this.suppressRevokedAndPromoteLeader(runState, authorized, revokedIds);

    const requestPrompt = buildEventCallbackPrompt({
      subscriptionName: spec.name,
      subscriptionPrompt: spec.prompt,
      timezone: spec.timezone,
      nowMs: this.clock(),
      events: this.parseBatchEvents(authorized),
    });

    const protection = (turn: string, fence: string) => ({
      kind: 'channel_event_subscription',
      subscription_id: sub.id,
      delivery_id: leaderId,
      chat_id: chat.id,
      binding_id: binding.id,
      binding_revision: binding.revision,
      turn_id: turn,
      source_fence: fence,
    });

    const result = await this.host.exclusive(chat.id, async () => {
      await this.host.renewal((await this.host.serviceBindings.grants(binding)).map(g => String(g.grantor_id)));
      return this.host.serviceSessions.run({
        chat,
        binding,
        source_message: 'event_sub:' + leaderId,
        request: requestPrompt,
        allowSilence: true,
        eventSubscription: {
          subscription_id: String(sub.id),
          delivery_id: leaderId,
          name: spec.name,
          readOnly: true,
          guard,
        },
      });
    });

    await channelRun(this.store, 'UPDATE channel_event_deliveries SET turn_id=? WHERE id=?', result.id, leaderId);
    this.host.clearGroupFailureCooldown(String(chat.id));

    try {
      await guard();
      await this.host.serviceBindings.assertUsable(binding);
      if (await this.host.serviceBindings.fence(chat.id) !== result.fence) fail(409, 'conversation_source_changed');
      await channelTransaction(this.store, async () => {
        let outbox: string | undefined;
        if (result.silent || (!result.message.trim() && !result.card)) {
          await this.finishBatch(leaderId, 'silent', { turnId: result.id });
        } else if (result.card) {
          outbox = await this.host.postCard(
            chat,
            result.card,
            'channel-event-sub:' + leaderId,
            'event_sub:' + leaderId,
            protection(result.id, result.fence),
            { kind: 'group', id: binding.id, fence: result.fence },
            { footerNote: `事件订阅「${spec.name}」` },
          );
          await this.finishBatch(leaderId, 'delivered', { outboxId: outbox, turnId: result.id });
        } else {
          outbox = await this.host.post(
            chat,
            `事件订阅「${spec.name}」\n\n${result.message}`,
            'channel-event-sub:' + leaderId,
            'event_sub:' + leaderId,
            protection(result.id, result.fence),
          );
          await this.finishBatch(leaderId, 'delivered', { outboxId: outbox, turnId: result.id });
        }
        await this.host.turnMessages.complete(result.id, outbox);
      });
    } catch (error) {
      await this.host.turnMessages.release(result.id);
      throw error;
    }
  }

  // --- Outbox Delivery Guard -----------------------------------------------------------------------------------------
  async guardDelivery(protection: Json): Promise<void> {
    const row = await channelGet(
      this.store,
      `SELECT s.chat_id, s.kind, d.id AS delivery_id, d.state AS delivery_state
       FROM channel_event_subscriptions s
       LEFT JOIN channel_event_deliveries d ON d.id=? AND d.subscription_id=s.id
       WHERE s.id=?`,
      String(protection.delivery_id ?? ''),
      String(protection.subscription_id ?? ''),
    );
    if (!row || row.delivery_id === null) return fail(409, 'channel_event_delivery_inactive');
    const chat = await this.host.employees.chat(String(protection.chat_id));
    if (row.chat_id !== chat.id) return fail(409, 'channel_event_delivery_inactive');
    if (row.kind === 'personal') {
      if (!['running', 'delivered'].includes(String(row.delivery_state))) return fail(409, 'channel_event_delivery_inactive');
      await this.owner(chat, String(protection.principal_id));
      if (revision(this.store, String(protection.principal_id)) !== protection.authorization_revision) {
        return fail(409, 'authorization_changed');
      }
      return;
    }
    if (!['running', 'delivered'].includes(String(row.delivery_state))) return fail(409, 'channel_event_delivery_inactive');
    const binding = await this.host.serviceBindings.get(chat.id);
    if (!binding || binding.id !== protection.binding_id || binding.revision !== protection.binding_revision) {
      return fail(409, 'conversation_source_changed');
    }
    await this.host.serviceBindings.assertUsable(binding);
    await this.host.serviceTurnLive(protection);
  }
}

export { scheduleTransient as isTransientEventSubscriptionError };
