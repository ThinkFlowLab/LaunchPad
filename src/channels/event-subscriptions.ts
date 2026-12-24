import { TaskError } from '../agent/common.js';
import { digest, fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import {
  acquirePlatformEventFeedWindow,
  advanceEventFeedCursor,
  CHANNEL_SUBSCRIPTIONS_CONSUMER_ID,
  computeScriptDigest,
  computeScriptErrorFingerprint,
  createPersonalEventMatchContext,
  deleteEventFeedCursor,
  describeEventSchemas,
  detectScriptDataDependencies,
  dryRunFilterScript,
  evaluateFilterScript,
  evaluatePersonalEventMatch,
  fromChannelEventItem,
  hasAnyPersonalFilterKey,
  hasPositivePersonalFilters,
  isPersonalMatcherActive,
  notificationSubscriptionConsumerId,
  readEventFeedCursor,
  recordAndEvaluateScriptErrorEscalation,
  requiresCodeownersResolution,
  validateFilterScript,
  validatePersonalEventFilters,
  type EventFilterDecision,
  type EventFilterResult,
  type PersonalCodeownersResolver,
  type PersonalEventFilters,
  type PersonalEventMatchContext,
  type PersonalMatchReason,
} from '../events/index.js';
import { assertCurrent, authorize, confinedTenants, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { lastEvent, readMessage } from '../management/repo.js';
import { sameRepositoryName } from '../management/repository-name.js';
import { quietUntil } from '../schedules/time.js';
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
  type DeliveryMode,
  type ProjectScope,
  type QuietPolicy,
} from './event-catalog.js';
import {
  buildEventCallbackPrompt,
  computeDeliverAfter,
  localDayKey,
  matchEventFilters,
  matchStage1,
  normalizeOptionalFilterScript,
  validateDeliveryMode,
  validateEvents,
  validateFilters,
  validateProjectScope,
  validateProjectSelectors,
  validateSubscriptionSpec,
  validateSubscriptionTimingAndBudgets,
  type EventCallbackItemInput,
} from './event-filter.js';
import { processPendingTaskChannelEvents, pruneChannelEventHistory, readEventFeedRow, recoverPendingTaskChannelEvents } from './event-ingest.js';
import { createEventScriptProposal, type ScriptDryRunDiffSummary } from './event-script-proposals.js';
import { chatProfiles } from './profiles.js';
import { channelAll, channelGet, channelRun, channelTransaction, notifyChannelWork } from './repo.js';
import { transient as scheduleTransient, withdrawn as scheduleWithdrawn } from './schedules.js';
import type { ChannelService } from './service.js';

const code = (error: unknown) => (error instanceof HttpError || error instanceof TaskError ? error.code : 'channel_event_delivery_failed');

const isWithdrawnAuthority = (error: unknown): boolean =>
  (error instanceof HttpError && (error.code === 'authority_revoked' || error.code === 'channel_event_project_out_of_scope'))
  || scheduleWithdrawn(error);

export interface ChannelEventSubscriptionOptions {
  scriptTimeoutMs?: number;
  codeownersResolver?: PersonalCodeownersResolver;
}

const MUTABLE_FIELDS = [
  'name',
  'delivery_mode',
  'prompt',
  'filter_script',
  'project_scope',
  'projects',
  'events',
  'filters',
  'personal_filters',
  'timezone',
  'aggregate_ms',
  'cooldown_ms',
  'quiet_start',
  'quiet_end',
  'quiet_policy',
  'max_triggers_per_day',
  'max_script_error_escalations_per_day',
  'enabled',
] as const;

const ZERO_API_DRY_RUN_CODEOWNERS_RESOLVER: PersonalCodeownersResolver = {
  resolveCodeowners: async ({ existingChangedFiles }) => ({
    changedFiles: [...existingChangedFiles],
    resolved: null,
  }),
};

function parseJsonArrayStrings(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseStoredPersonalFilters(raw: unknown): PersonalEventFilters {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return {}; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  try {
    return validatePersonalEventFilters(obj);
  } catch {
    return {};
  }
}

export class ChannelEventSubscriptions {
  private readonly running = new Map<string, Promise<void>>();
  private readonly runningChats = new Set<string>();
  private readonly shutdownController = new AbortController();
  private ticking?: Promise<void>;
  private stopped = false;
  private lastPruneAt = 0;
  private readonly scriptTimeoutMs?: number;
  readonly codeownersResolver?: PersonalCodeownersResolver;

  constructor(
    readonly store: Store,
    readonly host: ChannelService,
    readonly clock = () => Date.now(),
    options: ChannelEventSubscriptionOptions = {},
  ) {
    this.scriptTimeoutMs = options.scriptTimeoutMs;
    this.codeownersResolver = options.codeownersResolver;
  }

  /** At start-up: mark any in-flight deliveries owned by dead engine instances as failed without blind replay,
   * and release stale `processing` task-event queue rows back to `pending`. */
  async recover(): Promise<void> {
    await recoverPendingTaskChannelEvents(this.store);
    const claims = await this.store.pg.sql`SELECT DISTINCT engine_owner FROM channel_event_deliveries
      WHERE state = 'running' AND engine_owner IS NOT NULL`;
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
  }

  close(): void {
    this.stopped = true;
    this.shutdownController.abort();
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.running.values()]);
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

  /** Public authorization guard used by controlled Feishu card confirmation callbacks. */
  async assertCanManageChat(actor: ActorContext, chat: Row): Promise<void> {
    await this.manage(actor, chat);
  }

  /** Non-throwing management check used by project-view projection and ScheduleService compatibility layer. */
  async canManageChat(actor: ActorContext, chatId: string): Promise<boolean> {
    try {
      const chat = await this.host.employees.chat(chatId);
      await this.manage(actor, chat);
      return true;
    } catch (error) {
      if (error instanceof HttpError) return false;
      throw error;
    }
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

  async canManage(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.manage(actor, chat); return true; }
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
      `SELECT c.*, n.owner_tenant AS _c_owner_tenant, n.owner_tenants AS _c_owner_tenants FROM channel_personal_owners o
       JOIN channel_chats c ON c.id=o.chat_id
       JOIN channel_connectors n ON n.id=c.connector_id
       WHERE o.principal_id=? AND c.chat_type='p2p' AND c.state='active' AND n.enabled=1
       ORDER BY c.last_received_at DESC, c.id ASC`,
      actor.principal_id,
    );
    const confined = confinedTenants(actor);
    const active: Row[] = [];
    for (const raw of rows) {
      const { _c_owner_tenant, _c_owner_tenants, ...chat } = raw;
      if (confined) {
        const chatTenants = this.host.applicationTenants({ ...chat, connector: { owner_tenant: _c_owner_tenant, owner_tenants: _c_owner_tenants } });
        if (!chatTenants.length || chatTenants.some(t => !confined.includes(t))) continue;
      }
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
      const ids = this.resolveAccessibleProjectIds(chat, caller.actor.principal_id, caller.actor.channel);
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

  /**
   * Resolves all project IDs a private-chat owner can currently access within this Feishu app connector's
   * allowed tenant scope (`personalActor` ∩ `assertApplicationProject`).
   */
  resolveAccessibleProjectIds(
    chat: Row,
    principalId: string,
    channel: ActorContext['channel'] = 'service',
  ): string[] {
    if (chat.chat_type !== 'p2p') return [];
    const scopedActor = this.host.personalActor(principalId, chat, channel);
    const ids = this.host.management.service.projects(scopedActor);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawId of ids) {
      const id = String(rawId);
      if (seen.has(id)) continue;
      try {
        this.host.assertApplicationProject(chat, id);
        seen.add(id);
        out.push(id);
      } catch {
        // Strictly confine to Feishu app's allowlisted tenants.
      }
    }
    return out;
  }

  /** Checks whether an `all_accessible` personal subscription currently reaches `projectId`. */
  async canAccessAllAccessibleProject(row: Row, projectId: string): Promise<boolean> {
    if (row.kind !== 'personal' || row.project_scope !== 'all_accessible' || !row.owner_id) return false;
    try {
      const chat = await this.host.employees.chat(String(row.chat_id));
      if (chat.chat_type !== 'p2p') return false;
      await this.owner(chat, String(row.owner_id));
      this.host.assertApplicationProject(chat, projectId);
      return this.resolveAccessibleProjectIds(chat, String(row.owner_id), 'api').includes(projectId);
    } catch {
      return false;
    }
  }

  /** Resolves whether a LaunchPad principal currently has an active bound GitHub identity. */
  resolveGitHubIdentitySummary(principalId: string): { bound: boolean; login: string | null } {
    const profile = resolvePersonalIdentityByPrincipal(this.store, principalId);
    const gh = profile?.github;
    if (!gh || (!gh.github_user_id && !gh.login)) {
      return { bound: false, login: null };
    }
    return { bound: true, login: gh.login || null };
  }

  private assertPersonalCapabilitiesAllowed(
    chat: Row,
    projectScope: ProjectScope,
    personalFilters: PersonalEventFilters,
  ): void {
    if (chat.chat_type === 'p2p') return;
    if (projectScope === 'all_accessible') {
      fail(403, 'channel_event_personal_scope_p2p_only', 'project_scope', {
        detail: '仅飞书私聊个人订阅支持「我有权限的全部项目」（all_accessible），群聊订阅必须显式指定本群绑定范围内的项目。',
      });
    }
    if (hasAnyPersonalFilterKey(personalFilters)) {
      fail(403, 'channel_event_personal_filters_p2p_only', 'personal_filters', {
        detail: '个人事件筛选条件（personal_filters）仅支持飞书私聊个人订阅，群聊订阅不支持。',
      });
    }
  }

  private assertGitHubIdentityBoundIfRequired(
    principalId: string,
    personalFilters: PersonalEventFilters,
  ): void {
    if (!hasPositivePersonalFilters(personalFilters)) return;
    const gh = this.resolveGitHubIdentitySummary(principalId);
    if (gh.bound) return;
    const base = this.host.options.origin ? this.host.options.origin.replace(/\/+$/, '') : '';
    const bindUrl = base ? `${base}/#/identity` : '/#/identity';
    fail(400, 'github_identity_required', 'personal_filters', {
      detail: `启用个人 GitHub 事件筛选（如 @我、请求我检视、指派给我、CODEOWNERS 或我创建的 PR/Issue）前，请先在「账号与权限」（${bindUrl}）完成 GitHub 身份绑定。`,
      bind_url: bindUrl,
    });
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

  private async resolveProjectScopeAndIds(
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
    rawScope: unknown,
    rawProjects: unknown,
    fallbackScope: ProjectScope = 'selected',
  ): Promise<{ projectScope: ProjectScope; resolvedProjectIds: string[] }> {
    const projectScope = validateProjectScope(rawScope, fallbackScope);
    if (projectScope === 'all_accessible') {
      if (chat.chat_type !== 'p2p') {
        fail(403, 'channel_event_personal_scope_p2p_only', 'project_scope', {
          detail: '仅飞书私聊个人订阅支持「我有权限的全部项目」（all_accessible），群聊订阅必须显式指定本群绑定范围内的项目。',
        });
      }
      if (rawProjects !== undefined && rawProjects !== null) {
        if (!Array.isArray(rawProjects)) {
          fail(400, 'channel_event_project_invalid', 'projects');
        } else if (rawProjects.length > 0) {
          fail(400, 'channel_event_project_scope_conflict', 'projects', {
            detail: '当 project_scope 为 all_accessible 时无需指定 projects，请省略或传空数组。',
          });
        }
      }
      return { projectScope: 'all_accessible', resolvedProjectIds: [] };
    }
    const resolvedProjectIds = await this.resolveProjects(chat, caller, rawProjects);
    return { projectScope: 'selected', resolvedProjectIds };
  }

  // --- Serialization & Views -----------------------------------------------------------------------------------------
  private openPrompt(row: Row): string {
    if (!row.prompt) return '';
    const opened = this.store.secrets.open(row.prompt, 'channel-event-sub:' + row.id) as Json;
    return String(opened.prompt ?? '');
  }

  parseSpec(row: Row): ChannelEventSubscriptionSpec {
    const deliveryMode: DeliveryMode = row.delivery_mode === 'direct_template' ? 'direct_template' : 'assistant_readonly';
    const projectScope: ProjectScope = row.kind === 'personal' && row.project_scope === 'all_accessible'
      ? 'all_accessible'
      : 'selected';
    const prompt = this.openPrompt(row);
    const projects = projectScope === 'all_accessible'
      ? []
      : (JSON.parse(String(row.projects || '[]')) as string[]);
    const events = JSON.parse(String(row.events || '[]')) as ChannelEventType[];
    const filters = JSON.parse(String(row.filters || '{}')) as ChannelEventFilters;
    const personalFilters = row.kind === 'personal' ? parseStoredPersonalFilters(row.personal_filters) : {};
    const filterScript = typeof row.filter_script === 'string' && row.filter_script.trim()
      ? row.filter_script
      : null;
    const defaultTriggers = deliveryMode === 'direct_template'
      ? CHANNEL_EVENT_LIMITS.default_triggers_per_day_direct
      : CHANNEL_EVENT_LIMITS.default_triggers_per_day;
    return {
      name: String(row.name),
      delivery_mode: deliveryMode,
      prompt,
      filter_script: filterScript,
      project_scope: projectScope,
      projects,
      events,
      filters,
      personal_filters: personalFilters,
      timezone: String(row.timezone || 'Asia/Shanghai'),
      aggregate_ms: Number(row.aggregate_ms ?? 0),
      cooldown_ms: Number(row.cooldown_ms ?? 0),
      quiet_start: row.quiet_start ? String(row.quiet_start) : null,
      quiet_end: row.quiet_end ? String(row.quiet_end) : null,
      quiet_policy: (row.quiet_policy === 'drop' ? 'drop' : 'defer') as QuietPolicy,
      max_triggers_per_day: Number(row.max_triggers_per_day ?? defaultTriggers),
      max_script_error_escalations_per_day: Number(
        row.max_script_error_escalations_per_day ?? CHANNEL_EVENT_LIMITS.default_script_error_escalations_per_day,
      ),
      write_policy: 'read_only',
    };
  }

  private renderOutboxDelivery(row: Row): Json {
    let payload: Json = {};
    try { payload = JSON.parse(String(row.payload || '{}')) as Json; } catch {}
    const events = Array.isArray(payload.events) ? (payload.events as Json[]) : [];
    const latestEv = events.at(-1) as Json | undefined;
    const evidence = (latestEv?.evidence && typeof latestEv.evidence === 'object' ? latestEv.evidence : {}) as Json;
    const repo = this.store.directory.project(String(row.project_id));
    const state = String(row.state ?? 'pending');
    const lastError = row.last_error ? String(row.last_error) : null;
    const deliverAfter = Math.max(
      Number(row.next_attempt ?? 0),
      Number(row.profile_deferred_until ?? 0),
      Number(row.policy_deferred_until ?? 0),
    );
    return {
      id: row.id,
      subscription_id: row.subscription_id,
      project_id: row.project_id,
      repository: String(evidence.repository ?? repo?.full_name ?? row.project_id),
      event_type: String(latestEv?.type ?? 'notification'),
      dedup_key: row.logical_key,
      incident: row.incident ?? null,
      parent_id: row.parent_id ?? null,
      state,
      batch_id: null,
      reason: lastError,
      error: ['dead', 'unknown', 'blocked', 'failed'].includes(state) ? lastError : null,
      match_reasons: parseJsonArrayStrings(latestEv?.match_reasons),
      script_decision: latestEv?.script_decision ?? null,
      script_reason: latestEv?.script_reason ?? null,
      script_tags: parseJsonArrayStrings(latestEv?.script_tags),
      script_error_code: latestEv?.script_error_code ?? null,
      script_error_line: latestEv?.script_error_line != null ? Number(latestEv.script_error_line) : null,
      script_error_fingerprint: null,
      deliver_after: deliverAfter,
      profile_deferred_until: Number(row.profile_deferred_until ?? 0),
      policy_deferred_until: Number(row.policy_deferred_until ?? 0),
      delivery_class: row.delivery_class ?? 'legacy_unknown',
      attempts: Number(row.attempts ?? 0),
      manual_retries: Number(row.manual_retries ?? 0),
      turn_id: null,
      message_id: row.remote_message_id ?? null,
      outbox_id: row.id,
      remote_message_id: row.remote_message_id ?? null,
      can_retry: state === 'dead' || state === 'unknown',
      title: evidence.title ?? evidence.display_title ?? evidence.workflow_run_name ?? evidence.tag_name ?? row.incident ?? null,
      html_url: evidence.html_url ?? evidence.console_url ?? null,
      created_at: Number(row.created_at),
      sent_at: row.sent_at != null ? Number(row.sent_at) : null,
      updated_at: Number(row.sent_at ?? row.created_at),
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
      match_reasons: parseJsonArrayStrings(row.match_reasons),
      script_decision: row.script_decision ?? null,
      script_reason: row.script_reason ?? null,
      script_tags: parseJsonArrayStrings(row.script_tags),
      script_error_code: row.script_error_code ?? null,
      script_error_line: row.script_error_line != null ? Number(row.script_error_line) : null,
      script_error_fingerprint: row.script_error_fingerprint ?? null,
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

  private render(row: Row, deliveries: Json[], manageable: boolean): Json {
    const spec = this.parseSpec(row);
    const projectEntries = spec.projects.map(id => {
      const repo = this.store.directory.project(id);
      return { id, full_name: repo ? String(repo.full_name) : id };
    });
    return {
      id: row.id,
      chat_id: row.chat_id,
      kind: row.kind,
      delivery_mode: spec.delivery_mode,
      destination_id: row.destination_id ?? null,
      name: spec.name,
      prompt: spec.prompt,
      filter_script: spec.filter_script,
      has_filter_script: Boolean(spec.filter_script),
      script_dependencies: spec.filter_script ? detectScriptDataDependencies(spec.filter_script) : [],
      project_scope: spec.project_scope,
      projects: projectEntries,
      project_ids: spec.projects,
      project_names: projectEntries.map(p => p.full_name),
      events: spec.events,
      filters: spec.filters,
      personal_filters: spec.personal_filters,
      timezone: spec.timezone,
      aggregate_ms: spec.aggregate_ms,
      cooldown_ms: spec.cooldown_ms,
      quiet_start: spec.quiet_start,
      quiet_end: spec.quiet_end,
      quiet_policy: spec.quiet_policy,
      max_triggers_per_day: spec.max_triggers_per_day,
      max_script_error_escalations_per_day: spec.max_script_error_escalations_per_day,
      write_policy: 'read_only',
      state: row.state,
      reason: row.reason ?? null,
      revision: Number(row.revision),
      last_triggered_at: row.last_triggered_at != null ? Number(row.last_triggered_at) : null,
      deliveries,
      can_manage: manageable,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  async view(row: Row, manageable = true): Promise<Json> {
    return (await this.views([row], manageable))[0]!;
  }

  private async views(rows: Row[], manageable = true): Promise<Json[]> {
    const recent = new Map<string, Json[]>();
    const assistantIds = rows.filter(r => r.delivery_mode !== 'direct_template').map(r => String(r.id));
    const directIds = rows.filter(r => r.delivery_mode === 'direct_template').map(r => String(r.id));
    if (assistantIds.length) {
      for (const delivery of await channelAll(
        this.store,
        `SELECT * FROM (
           SELECT d.*, row_number() OVER (PARTITION BY subscription_id ORDER BY created_at DESC, seq DESC) AS n
           FROM channel_event_deliveries d
           WHERE subscription_id = ANY(?::text[])
         ) ranked WHERE n <= 8 ORDER BY subscription_id, n`,
        assistantIds,
      )) {
        const key = String(delivery.subscription_id);
        recent.set(key, [...(recent.get(key) ?? []), this.renderDelivery(delivery)]);
      }
    }
    if (directIds.length) {
      for (const outbox of await this.store.pg.sql`
        SELECT * FROM (
          SELECT o.*, row_number() OVER (PARTITION BY subscription_id ORDER BY created_at DESC, id DESC) AS n
          FROM notification_outbox o
          WHERE subscription_id = ANY(${directIds}::text[])
        ) ranked WHERE n <= 8 ORDER BY subscription_id, n`) {
        const key = String(outbox.subscription_id);
        recent.set(key, [...(recent.get(key) ?? []), this.renderOutboxDelivery(outbox)]);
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

  private async assertValidFilterScript(script: string | null): Promise<void> {
    if (!script) return;
    const checked = await validateFilterScript(script, { timeoutMs: this.scriptTimeoutMs });
    if (!checked.valid) {
      fail(400, 'channel_event_filter_script_invalid', 'filter_script', {
        detail: checked.reason,
        error_code: checked.error_code,
        line: checked.line ?? null,
        column: checked.column ?? null,
      });
    }
  }

  // --- Console / REST API --------------------------------------------------------------------------------------------
  describeSchemas(rawEvents?: string[] | null): Json {
    return describeEventSchemas({
      ...(rawEvents?.length ? { event_types: rawEvents } : { surface: 'channel_subscription' }),
      include_examples: true,
    });
  }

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
    const githubIdentity = chat.chat_type === 'p2p'
      ? this.resolveGitHubIdentitySummary(actor.principal_id)
      : undefined;
    return {
      chat_type: String(chat.chat_type),
      ...(githubIdentity ? { github_identity: githubIdentity } : {}),
      can_manage: manageable,
      available_projects: availableProjects,
      event_catalog: CHANNEL_EVENT_TYPES.map(type => ({ type, ...CHANNEL_EVENT_METADATA[type] })),
      subscriptions: await this.views(rows, manageable),
    };
  }

  /** Super-admin global debug listing, including inactive or disconnected chats. */
  async listForAdmin(actor: ActorContext, chatId: string): Promise<Json> {
    assertCurrent(actor);
    authorize(actor, 'platform.manage');
    const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', chatId);
    if (!chat) return fail(404, 'channel_chat_not_found');
    let manageable = false;
    let activeChat: Row | undefined;
    try {
      activeChat = await this.host.employees.chat(chatId);
      await this.manage(actor, activeChat);
      manageable = true;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
    const rows = await channelAll(
      this.store,
      "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND state<>'deleted' ORDER BY created_at, seq",
      chat.id,
    );
    const availableProjects = manageable && activeChat
      ? await this.allowedProjects(activeChat, { actor }).catch(() => [])
      : [];
    let githubIdentity: { bound: boolean; login: string | null } | undefined;
    if (chat.chat_type === 'p2p') {
      const ownerRow = await channelGet(this.store, 'SELECT principal_id FROM channel_personal_owners WHERE chat_id=?', chat.id);
      githubIdentity = ownerRow?.principal_id
        ? this.resolveGitHubIdentitySummary(String(ownerRow.principal_id))
        : { bound: false, login: null };
    }
    return {
      chat_type: String(chat.chat_type),
      ...(githubIdentity ? { github_identity: githubIdentity } : {}),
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
    const personalFilters = validatePersonalEventFilters(input.personal_filters);
    const { projectScope, resolvedProjectIds } = await this.resolveProjectScopeAndIds(
      chat,
      { actor },
      input.project_scope,
      input.projects,
    );
    this.assertPersonalCapabilitiesAllowed(chat, projectScope, personalFilters);
    if (chat.chat_type === 'p2p') {
      this.assertGitHubIdentityBoundIfRequired(actor.principal_id, personalFilters);
    }
    const saved = await this.insert(
      chat,
      actor.principal_id,
      { ...input, project_scope: projectScope, personal_filters: personalFilters },
      resolvedProjectIds,
    );
    const warnProjectIds = projectScope === 'all_accessible'
      ? (await this.allowedProjects(chat, { actor })).slice(0, 20).map(p => p.id)
      : resolvedProjectIds;
    const warnings = await this.webhookWarnings(warnProjectIds, validateEvents(input.events));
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
    const spec = validateSubscriptionSpec(input, resolvedProjectIds, { nowMs: now });
    this.assertPersonalCapabilitiesAllowed(chat, spec.project_scope, spec.personal_filters);
    if (chat.chat_type === 'p2p') {
      this.assertGitHubIdentityBoundIfRequired(by, spec.personal_filters);
    }
    await this.assertValidFilterScript(spec.filter_script);

    const enabled = input.enabled !== false;
    const id = randomId();
    const sealed = this.store.secrets.seal({ prompt: spec.prompt }, 'channel-event-sub:' + id);
    await this.store.pg.transaction(async sql => {
      await sql`INSERT INTO channel_event_subscriptions
        (id, chat_id, kind, owner_id, created_by, name, delivery_mode, destination_id, prompt, filter_script,
         project_scope, projects, events, filters, personal_filters, has_semantic_filter,
         timezone, aggregate_ms, cooldown_ms, quiet_start, quiet_end, quiet_policy, max_triggers_per_day,
         max_script_error_escalations_per_day, write_policy, state, reason, revision, conversation_id, last_triggered_at, created_at, updated_at)
       VALUES (${id}, ${chat.id}, ${chat.chat_type === 'p2p' ? 'personal' : 'group'}, ${chat.chat_type === 'p2p' ? by : null}, ${by},
         ${spec.name}, ${spec.delivery_mode}, ${null}, ${sealed}, ${spec.filter_script},
         ${spec.project_scope}, ${JSON.stringify(spec.projects)}, ${JSON.stringify(spec.events)}, ${JSON.stringify(spec.filters)},
         ${JSON.stringify(spec.personal_filters)}::text::jsonb, 0,
         ${spec.timezone}, ${spec.aggregate_ms}, ${spec.cooldown_ms}, ${spec.quiet_start}, ${spec.quiet_end}, ${spec.quiet_policy},
         ${spec.max_triggers_per_day}, ${spec.max_script_error_escalations_per_day}, 'read_only',
         ${enabled ? 'active' : 'paused'}, ${enabled ? null : 'user_paused'}, 1, ${null}, ${null}, ${now}, ${now})`;
      if (spec.delivery_mode === 'direct_template') {
        const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS n FROM channel_event_feed`;
        await advanceEventFeedCursor(sql, notificationSubscriptionConsumerId(id), Number(maxRow?.n ?? 0), now);
      }
    });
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
    const warnProjectIds = spec.project_scope === 'all_accessible'
      ? (await this.allowedProjects(chat, { actor })).slice(0, 20).map(p => p.id)
      : spec.projects;
    const warnings = await this.webhookWarnings(warnProjectIds, spec.events);
    return { subscription: await this.view(updated), ...(warnings.length ? { warnings } : {}) };
  }

  /** Controlled helper used by Feishu card confirmation callback after verifying clicking actor & expected_revision. */
  async applyProposedFilterScript(
    actor: ActorContext,
    old: Row,
    chat: Row,
    proposedScript: string,
    expectedRevision: number,
  ): Promise<Row> {
    if (Number(old.revision) !== expectedRevision) {
      fail(409, 'channel_event_subscription_revision_conflict');
    }
    return this.change(old, chat, { actor }, actor.principal_id, { filter_script: proposedScript });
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
      const nextPersonalFilters = input.personal_filters !== undefined
        ? validatePersonalEventFilters(input.personal_filters)
        : current.personal_filters;
      const nextRawScope = input.project_scope !== undefined ? input.project_scope : current.project_scope;
      const nextRawProjects = input.projects !== undefined
        ? input.projects
        : (nextRawScope === 'all_accessible' ? undefined : current.projects);
      const { projectScope: nextProjectScope, resolvedProjectIds: resolvedProjects } = await this.resolveProjectScopeAndIds(
        chat,
        caller,
        nextRawScope,
        nextRawProjects,
        current.project_scope,
      );
      this.assertPersonalCapabilitiesAllowed(chat, nextProjectScope, nextPersonalFilters);
      if (chat.chat_type === 'p2p') {
        this.assertGitHubIdentityBoundIfRequired(String(old.owner_id ?? by), nextPersonalFilters);
      }
      const merged: Json = {
        name: input.name !== undefined ? input.name : current.name,
        delivery_mode: input.delivery_mode !== undefined ? input.delivery_mode : current.delivery_mode,
        prompt: input.prompt !== undefined ? input.prompt : current.prompt,
        filter_script: input.filter_script !== undefined ? input.filter_script : current.filter_script,
        project_scope: nextProjectScope,
        events: input.events !== undefined ? input.events : current.events,
        filters: input.filters !== undefined ? input.filters : current.filters,
        personal_filters: nextPersonalFilters,
        timezone: input.timezone !== undefined ? input.timezone : current.timezone,
        aggregate_ms: input.aggregate_ms !== undefined ? input.aggregate_ms : current.aggregate_ms,
        cooldown_ms: input.cooldown_ms !== undefined ? input.cooldown_ms : current.cooldown_ms,
        quiet_start: input.quiet_start !== undefined ? input.quiet_start : current.quiet_start,
        quiet_end: input.quiet_end !== undefined ? input.quiet_end : current.quiet_end,
        quiet_policy: input.quiet_policy !== undefined ? input.quiet_policy : current.quiet_policy,
        max_triggers_per_day: input.max_triggers_per_day !== undefined
          ? input.max_triggers_per_day
          : (input.delivery_mode !== undefined && input.delivery_mode !== current.delivery_mode ? undefined : current.max_triggers_per_day),
        max_script_error_escalations_per_day: input.max_script_error_escalations_per_day !== undefined
          ? input.max_script_error_escalations_per_day
          : current.max_script_error_escalations_per_day,
      };
      nextSpec = validateSubscriptionSpec(merged, resolvedProjects, {
        nowMs: now,
        defaultDeliveryMode: current.delivery_mode,
        defaultProjectScope: current.project_scope,
      });
      if (input.filter_script !== undefined) {
        await this.assertValidFilterScript(nextSpec.filter_script);
      }
    } else if (input.enabled === true) {
      if (current.project_scope === 'selected') {
        await this.resolveProjects(chat, caller, current.projects);
      }
      if (chat.chat_type === 'p2p') {
        this.assertGitHubIdentityBoundIfRequired(String(old.owner_id ?? by), current.personal_filters);
      }
    }

    const enabled = input.enabled === undefined ? old.state === 'active' : input.enabled === true;
    const sealed = hasSpecChange
      ? this.store.secrets.seal({ prompt: nextSpec.prompt }, 'channel-event-sub:' + old.id)
      : old.prompt;
    const scriptChanged = nextSpec.filter_script !== current.filter_script;
    const modeChanged = nextSpec.delivery_mode !== current.delivery_mode;
    const personalCriteriaChanged = nextSpec.project_scope !== current.project_scope
      || JSON.stringify(nextSpec.personal_filters) !== JSON.stringify(current.personal_filters);

    const updatedRow = await channelTransaction(this.store, async () => {
      const locked = await channelGet(this.store, "SELECT * FROM channel_event_subscriptions WHERE id=? AND state<>'deleted' FOR UPDATE", old.id);
      if (!locked || Number(locked.revision) !== Number(old.revision)) {
        return fail(409, 'channel_event_subscription_revision_conflict');
      }
      const nextDestinationId = nextSpec.delivery_mode === 'direct_template' && nextSpec.project_scope === 'selected'
        ? (nextSpec.projects.length === 1 && current.projects.length === 1 && nextSpec.projects[0] === current.projects[0] ? (locked.destination_id ?? null) : null)
        : null;
      const result = await channelRun(
        this.store,
        `UPDATE channel_event_subscriptions
         SET name=?, delivery_mode=?, destination_id=?, prompt=?, filter_script=?, project_scope=?, projects=?, events=?, filters=?, personal_filters=?::text::jsonb, has_semantic_filter=0,
             timezone=?, aggregate_ms=?, cooldown_ms=?, quiet_start=?, quiet_end=?, quiet_policy=?,
             max_triggers_per_day=?, max_script_error_escalations_per_day=?, state=?, reason=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND state<>'deleted'
         RETURNING *`,
        nextSpec.name,
        nextSpec.delivery_mode,
        nextDestinationId,
        sealed,
        nextSpec.filter_script,
        nextSpec.project_scope,
        JSON.stringify(nextSpec.projects),
        JSON.stringify(nextSpec.events),
        JSON.stringify(nextSpec.filters),
        JSON.stringify(nextSpec.personal_filters),
        nextSpec.timezone,
        nextSpec.aggregate_ms,
        nextSpec.cooldown_ms,
        nextSpec.quiet_start,
        nextSpec.quiet_end,
        nextSpec.quiet_policy,
        nextSpec.max_triggers_per_day,
        nextSpec.max_script_error_escalations_per_day,
        enabled ? 'active' : 'paused',
        enabled ? null : (old.state === 'paused' ? old.reason : 'user_paused'),
        now,
        old.id,
        old.revision,
      );
      if (!result.changes) return fail(409, 'channel_event_subscription_revision_conflict');
      const nextRow = result.rows[0]!;
      const sql = this.store.pg.sql;
      if (current.delivery_mode === 'direct_template' || nextSpec.delivery_mode === 'direct_template') {
        await sql`UPDATE notification_outbox
          SET state='blocked', last_error='subscription_revoked_or_changed'
          WHERE subscription_id=${String(old.id)} AND state IN ('pending', 'retry')`;
        if (nextSpec.delivery_mode === 'direct_template' && modeChanged) {
          const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS n FROM channel_event_feed`;
          await advanceEventFeedCursor(sql, notificationSubscriptionConsumerId(String(old.id)), Number(maxRow?.n ?? 0), now);
        } else if (nextSpec.delivery_mode === 'assistant_readonly' && modeChanged) {
          await deleteEventFeedCursor(sql, notificationSubscriptionConsumerId(String(old.id)));
        }
      }
      if (hasSpecChange) {
        if (nextSpec.delivery_mode === 'direct_template' || personalCriteriaChanged) {
          await sql`UPDATE channel_event_deliveries
            SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=${now}
            WHERE subscription_id=${String(old.id)} AND state='pending'`;
        } else {
          const pendingRows = await channelAll(
            this.store,
            "SELECT id, project_id, event_type, event_payload FROM channel_event_deliveries WHERE subscription_id=? AND state='pending' FOR UPDATE",
            old.id,
          );
          const accessibleForPending = nextSpec.project_scope === 'all_accessible' && old.kind === 'personal' && old.owner_id
            ? new Set(this.resolveAccessibleProjectIds(chat, String(old.owner_id), 'service'))
            : null;
          const suppressIds: string[] = [];
          const keepIds: string[] = [];
          for (const item of pendingRows) {
            let payload: Json = {};
            try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
            const pid = String(item.project_id);
            const stillMatches = nextSpec.project_scope === 'all_accessible'
              ? Boolean(accessibleForPending?.has(pid)) && matchStage1({ ...nextSpec, projects: [pid] }, {
                  project_id: pid,
                  event_type: String(item.event_type) as ChannelEventType,
                  payload,
                })
              : matchStage1(nextSpec, {
                  project_id: pid,
                  event_type: String(item.event_type) as ChannelEventType,
                  payload,
                });
            if (!stillMatches) suppressIds.push(String(item.id));
            else keepIds.push(String(item.id));
          }
          const nextRev = Number(nextRow.revision);
          if (suppressIds.length) {
            await sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='subscription_updated', engine_owner=NULL, updated_at=${now}
              WHERE id = ANY(${suppressIds}::text[]) AND state='pending'`;
          }
          if (keepIds.length) {
            if (scriptChanged) {
              await sql`UPDATE channel_event_deliveries
                SET subscription_revision=${nextRev},
                    script_digest=NULL,
                    updated_at=${now}
                WHERE id = ANY(${keepIds}::text[]) AND state='pending'`;
            } else {
              await sql`UPDATE channel_event_deliveries
                SET subscription_revision=${nextRev},
                    updated_at=${now}
                WHERE id = ANY(${keepIds}::text[]) AND state='pending'`;
            }
          }
        }
        // Expire any pending card proposals tied to the superseded revision.
        await sql`UPDATE channel_event_script_proposals
          SET status='expired'
          WHERE subscription_id=${String(old.id)} AND status='pending'`;
      }
      return nextRow;
    });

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
    await this.store.pg.transaction(async sql => {
      const updated = await sql`UPDATE channel_event_subscriptions
        SET state='deleted', reason=NULL, revision=revision+1, updated_at=${now}
        WHERE id=${String(old.id)} AND revision=${Number(old.revision)} AND state<>'deleted'
        RETURNING id`;
      if (!updated.length) fail(409, 'channel_event_subscription_revision_conflict');
      await sql`UPDATE channel_event_deliveries
        SET state='suppressed', reason='subscription_deleted', updated_at=${now}
        WHERE subscription_id=${String(old.id)} AND state='pending'`;
      await sql`UPDATE notification_outbox
        SET state='blocked', last_error='subscription_revoked_or_changed'
        WHERE subscription_id=${String(old.id)} AND state IN ('pending', 'retry')`;
      await deleteEventFeedCursor(sql, notificationSubscriptionConsumerId(String(old.id)));
      await sql`UPDATE channel_event_script_proposals
        SET status='expired'
        WHERE subscription_id=${String(old.id)} AND status='pending'`;
    });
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
    const deliveryMode: DeliveryMode = sub.delivery_mode === 'direct_template' ? 'direct_template' : 'assistant_readonly';
    if (deliveryMode === 'direct_template') {
      const outboxRows = await this.store.pg.sql`SELECT * FROM notification_outbox
        WHERE subscription_id=${String(sub.id)}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}`;
      return {
        subscription_id: sub.id,
        name: sub.name,
        delivery_mode: deliveryMode,
        state: sub.state,
        deliveries: outboxRows.map(r => this.renderOutboxDelivery(r)),
      };
    }
    const rows = await channelAll(
      this.store,
      'SELECT * FROM channel_event_deliveries WHERE subscription_id=? ORDER BY created_at DESC, seq DESC LIMIT ?',
      sub.id,
      limit,
    );
    return {
      subscription_id: sub.id,
      name: sub.name,
      delivery_mode: deliveryMode,
      state: sub.state,
      deliveries: rows.map(r => this.renderDelivery(r)),
    };
  }

  /** Dry-run preview against up to 7 days of recorded `channel_event_feed` history (Stage 1 + personal_filters + QuickJS WASM four-state script, 0 LLM cost). */
  async previewDryRun(
    actor: ActorContext,
    chatId: string,
    input: Json,
  ): Promise<Json> {
    fields(input, [
      'delivery_mode',
      'project_scope',
      'projects',
      'events',
      'filters',
      'personal_filters',
      'filter_script',
      'timezone',
      'aggregate_ms',
      'cooldown_ms',
      'quiet_start',
      'quiet_end',
      'quiet_policy',
      'max_triggers_per_day',
      'max_script_error_escalations_per_day',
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
        continue;
      }
      if (lastTriggerAt >= 0 && timing.cooldown_ms > 0 && dueAt - lastTriggerAt < timing.cooldown_ms) {
        continue;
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

  private async loadRecentFeedMatched(
    projectIds: string[],
    events: ChannelEventType[],
    filters: ChannelEventFilters,
    now: number,
    personal?: {
      principalId: string;
      personalFilters: PersonalEventFilters;
    } | null,
  ): Promise<{
    scanned: number;
    truncated: boolean;
    matched: Array<ReturnType<typeof readEventFeedRow> & { match_reasons?: PersonalMatchReason[] }>;
    warnings: Json[];
  }> {
    if (!projectIds.length) {
      return { scanned: 0, truncated: false, matched: [], warnings: [] };
    }
    const since = now - CHANNEL_EVENT_LIMITS.dry_run_window_ms;
    const scanLimit = CHANNEL_EVENT_LIMITS.dry_run_scan_limit;
    const rawFeedRows = await this.store.pg.sql`SELECT id, project_id, event_type, dedup_key, incident, payload, created_at
      FROM channel_event_feed
      WHERE project_id = ANY(${projectIds}::text[])
        AND event_type = ANY(${events}::text[])
        AND created_at >= ${since}
      ORDER BY created_at DESC, id DESC
      LIMIT ${scanLimit + 1}`;
    const truncated = rawFeedRows.length > scanLimit;
    const feedRows = (truncated ? rawFeedRows.slice(0, scanLimit) : rawFeedRows).reverse();
    const warnings: Json[] = [];

    const usePersonal = Boolean(personal && isPersonalMatcherActive(personal.personalFilters));
    const matched: Array<ReturnType<typeof readEventFeedRow> & { match_reasons?: PersonalMatchReason[] }> = [];
    let missingReviewRequestFields = false;
    let sawPrForCodeowners = false;

    for (const row of feedRows) {
      const parsed = readEventFeedRow(row);
      if (usePersonal && personal) {
        if (
          personal.personalFilters.review_requested_for_me
          && parsed.event_type.startsWith('pull_request.')
          && !Array.isArray(parsed.payload.requested_reviewers)
          && !parsed.payload.requested_reviewer
          && !Array.isArray(parsed.payload.requested_teams)
          && !parsed.payload.requested_team
        ) {
          missingReviewRequestFields = true;
        }
        if (requiresCodeownersResolution(personal.personalFilters) && parsed.event_type.startsWith('pull_request.')) {
          sawPrForCodeowners = true;
        }
        const res = await evaluatePersonalEventMatch(
          this.store,
          personal.principalId,
          {
            events,
            filters,
            personal_filters: personal.personalFilters,
            filter_script: null,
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
            // Strictly zero GitHub API calls during dry-run previews.
            codeownersResolver: ZERO_API_DRY_RUN_CODEOWNERS_RESOLVER,
          },
        );
        if (res.matched) {
          matched.push({ ...parsed, match_reasons: res.match_reasons });
        }
      } else if (matchStage1({ projects: projectIds, events, filters }, parsed)) {
        matched.push(parsed);
      }
    }

    if (usePersonal && personal && requiresCodeownersResolution(personal.personalFilters)) {
      warnings.push({
        code: 'codeowner_preview_skipped_zero_api',
        message: sawPrForCodeowners
          ? '试跑模式不调用 GitHub API 拉取历史 PR 改动文件与 CODEOWNERS；保存订阅后，新到达的 PR 事件将按需基于基准分支 CODEOWNERS 实时匹配。'
          : '试跑模式不调用 GitHub API 解析 CODEOWNERS；保存订阅后，新到达的 PR 事件将按需基于基准分支 CODEOWNERS 实时匹配。',
      });
    }
    if (missingReviewRequestFields) {
      warnings.push({
        code: 'personal_fields_missing_in_history',
        message: '部分历史 PR 事件记录早于个人关联字段扩展，缺少 requested_reviewers 快照；保存订阅后新到达的事件将包含完整字段。',
      });
    }

    return { scanned: feedRows.length, truncated, matched, warnings };
  }

  /** Used by read-only callback `event_filter_script_assist` to produce a before/after 7-day dry-run comparison. */
  async compareScriptDryRunForSubscription(
    sub: Row,
    candidateScript: string,
  ): Promise<ScriptDryRunDiffSummary> {
    const spec = this.parseSpec(sub);
    const now = this.clock();
    const projectIds = spec.project_scope === 'all_accessible' && sub.kind === 'personal' && sub.owner_id
      ? await this.host.employees.chat(String(sub.chat_id))
          .then(chat => this.resolveAccessibleProjectIds(chat, String(sub.owner_id), 'service'))
          .catch(() => [])
      : spec.projects;
    const personal = sub.kind === 'personal' && sub.owner_id && isPersonalMatcherActive(spec.personal_filters)
      ? { principalId: String(sub.owner_id), personalFilters: spec.personal_filters }
      : null;
    const { scanned, matched } = await this.loadRecentFeedMatched(projectIds, spec.events, spec.filters, now, personal);
    const envelopes = matched.map(ev => fromChannelEventItem(ev, this.store));

    const evaluateCounts = async (script: string) => {
      const run = await dryRunFilterScript(script, envelopes, { timeoutMs: this.scriptTimeoutMs });
      const forwarded: Array<{ created_at: number }> = [];
      for (let i = 0; i < run.results.length && i < matched.length; i++) {
        if (run.results[i]!.decision !== 'ignore') forwarded.push(matched[i]!);
      }
      const sim = this.simulateTriggerBatches(forwarded, spec);
      return {
        ignore: run.counts.ignore,
        match: run.counts.match,
        unknown: run.counts.unknown,
        error: run.counts.error,
        estimated_triggers: sim.estimatedTriggers,
      };
    };

    const before = spec.filter_script ? await evaluateCounts(spec.filter_script) : null;
    const after = await evaluateCounts(candidateScript);
    return {
      scanned_events: scanned,
      stage1_matched: matched.length,
      before,
      after,
    };
  }

  /** Reusable read-only 7-day dry-run runner shared by conversation API, conversational tool, and project-view preview. */
  async runDryRunForResolvedProjects(
    projectIds: string[],
    input: Json,
    defaultDeliveryMode: DeliveryMode = 'assistant_readonly',
    options: {
      projectScope?: ProjectScope;
      personal?: { principalId: string; personalFilters: PersonalEventFilters } | null;
    } = {},
  ): Promise<Json> {
    const now = this.clock();
    const deliveryMode = validateDeliveryMode(input.delivery_mode, defaultDeliveryMode);
    const projectScope = options.projectScope ?? validateProjectScope(input.project_scope, 'selected');
    const events = validateEvents(input.events);
    const filters = validateFilters(input.filters);
    const timing = validateSubscriptionTimingAndBudgets(input, now, deliveryMode);
    const filterScript = normalizeOptionalFilterScript(input.filter_script);

    const { scanned, truncated, matched, warnings: feedWarnings } = await this.loadRecentFeedMatched(
      projectIds,
      events,
      filters,
      now,
      options.personal ?? null,
    );
    const warnings = [
      ...feedWarnings,
      ...(await this.webhookWarnings(projectIds.slice(0, 20), events)),
    ];
    if (projectScope === 'all_accessible' && projectIds.length === 0) {
      warnings.push({
        code: 'no_accessible_projects',
        message: '当前飞书应用范围内暂无你有权访问的项目。',
      });
    }

    let scriptSummary: Json | null = null;
    const scriptByIndex = new Map<number, {
      decision: EventFilterDecision;
      reason: string;
      tags: string[];
      error_code?: string;
      line?: number | null;
      duration_ms: number;
    }>();
    let triggerCandidates: Array<{ created_at: number }> = matched;

    if (filterScript !== null) {
      const validation = await validateFilterScript(filterScript, { timeoutMs: this.scriptTimeoutMs });
      if (!validation.valid) {
        fail(400, 'channel_event_filter_script_invalid', 'filter_script', {
          detail: validation.reason,
          error_code: validation.error_code,
          line: validation.line ?? null,
          column: validation.column ?? null,
        });
      }
      if (validation.dependencies.includes('pr.changed_files') && events.some(e => e.startsWith('pull_request.'))) {
        const missingFiles = matched.some(m => m.event_type.startsWith('pull_request.') && !Array.isArray(m.payload.changed_files));
        if (missingFiles) {
          warnings.push({
            code: 'pr_changed_files_not_recorded_in_history',
            message: '检测到脚本引用了 data.changed_files；部分历史 PR 事件入库时未开启按需拉取，保存本订阅后新到达的 PR 事件会自动拉取 changed_files。',
          });
        }
      }

      const envelopes = matched.map(ev => fromChannelEventItem(ev, this.store));
      const dryRun = await dryRunFilterScript(filterScript, envelopes, { timeoutMs: this.scriptTimeoutMs });
      const forwarded: Array<{ created_at: number }> = [];
      for (let i = 0; i < dryRun.results.length && i < matched.length; i++) {
        const res = dryRun.results[i]!;
        scriptByIndex.set(i, {
          decision: res.decision,
          reason: res.reason,
          tags: res.tags,
          ...(res.error_code ? { error_code: res.error_code } : {}),
          ...(res.line !== undefined ? { line: res.line } : {}),
          duration_ms: res.duration_ms,
        });
        if (res.decision !== 'ignore') forwarded.push(matched[i]!);
      }
      triggerCandidates = forwarded;
      if (dryRun.truncated_by_budget) {
        warnings.push({
          code: 'script_dry_run_budget_truncated',
          message: '脚本试跑超出时间预算已提前结束，仅展示已完成样本的四态结果。',
        });
      }
      scriptSummary = {
        script_evaluated: dryRun.evaluated,
        script_counts: dryRun.counts,
        script_dependencies: dryRun.dependencies,
        script_truncated: dryRun.truncated_by_budget,
      };
    }

    const sim = this.simulateTriggerBatches(triggerCandidates, timing);
    const sampleStart = Math.max(0, matched.length - 10);
    const sampleMatches = matched.slice(sampleStart).map((m, offset) => {
      const idx = sampleStart + offset;
      const scriptRes = scriptByIndex.get(idx);
      return {
        event_type: m.event_type,
        project_id: m.project_id,
        repository: String(m.payload.repository ?? this.store.directory.project(m.project_id)?.full_name ?? m.project_id),
        dedup_key: m.dedup_key,
        title: m.payload.title ?? m.payload.display_title ?? m.payload.workflow_run_name ?? m.payload.tag_name ?? null,
        html_url: m.payload.html_url ?? m.payload.console_url ?? null,
        created_at: m.created_at,
        ...(m.match_reasons?.length ? { match_reasons: m.match_reasons } : {}),
        ...(scriptRes
          ? {
              script_decision: scriptRes.decision,
              script_reason: scriptRes.reason,
              script_tags: scriptRes.tags,
              ...(scriptRes.error_code ? { script_error_code: scriptRes.error_code } : {}),
              ...(scriptRes.line != null ? { script_error_line: scriptRes.line } : {}),
              script_duration_ms: scriptRes.duration_ms,
            }
          : {}),
      };
    }).reverse();

    return {
      window_days: 7,
      delivery_mode: deliveryMode,
      project_scope: projectScope,
      ...(projectScope === 'all_accessible' ? { resolved_project_count: projectIds.length } : {}),
      ...(options.personal && isPersonalMatcherActive(options.personal.personalFilters)
        ? { personal_filters: options.personal.personalFilters }
        : {}),
      scanned_events: scanned,
      truncated,
      stage1_matched: matched.length,
      ...(scriptSummary ?? {}),
      quiet_dropped: sim.quietDropped,
      estimated_triggers: sim.estimatedTriggers,
      sample_matches: sampleMatches,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  private async executeDryRun(
    chat: Row,
    caller: { actor: ActorContext } | { binding: Row },
    input: Json,
  ): Promise<Json> {
    const personalFilters = validatePersonalEventFilters(input.personal_filters);
    const { projectScope, resolvedProjectIds } = await this.resolveProjectScopeAndIds(
      chat,
      caller,
      input.project_scope,
      input.projects,
    );
    this.assertPersonalCapabilitiesAllowed(chat, projectScope, personalFilters);
    if (chat.chat_type === 'p2p' && 'actor' in caller) {
      this.assertGitHubIdentityBoundIfRequired(caller.actor.principal_id, personalFilters);
    }
    const effectiveProjectIds = projectScope === 'all_accessible'
      ? (await this.allowedProjects(chat, caller)).map(p => p.id)
      : resolvedProjectIds;
    const personal = chat.chat_type === 'p2p' && 'actor' in caller && isPersonalMatcherActive(personalFilters)
      ? { principalId: caller.actor.principal_id, personalFilters }
      : null;
    return this.runDryRunForResolvedProjects(effectiveProjectIds, input, 'assistant_readonly', {
      projectScope,
      personal,
    });
  }

  /**
   * Builds the strict read-only + controlled-proposal tool handler (`event_filter_script_assist`) bound
   * exclusively to the single subscription that triggered this callback turn.
   */
  createCallbackScriptAssistTool(
    sub: Row,
    chat: Row,
    sourceDeliveryId: string,
    deliverCard?: (card: Json, idempotencyKey: string) => Promise<void>,
  ): (input: Json) => Promise<Json> {
    let proposalsSent = 0;
    return async (input: Json): Promise<Json> => {
      fields(input, ['action', 'events', 'filter_script', 'summary']);
      const action = String(input.action ?? '');
      const liveSub = await channelGet(this.store, "SELECT * FROM channel_event_subscriptions WHERE id=? AND state<>'deleted'", String(sub.id));
      if (!liveSub) return fail(404, 'channel_event_subscription_not_found');
      const liveSpec = this.parseSpec(liveSub);

      if (action === 'describe_schema') {
        const requested = Array.isArray(input.events) && input.events.length
          ? validateEvents(input.events)
          : liveSpec.events;
        return this.describeSchemas(requested);
      }

      if (action === 'preview_dry_run') {
        const candidate = normalizeOptionalFilterScript(input.filter_script);
        if (!candidate) return fail(400, 'channel_event_filter_script_invalid', 'filter_script');
        await this.assertValidFilterScript(candidate);
        const diff = await this.compareScriptDryRunForSubscription(liveSub, candidate);
        const now = this.clock();
        const projectIds = liveSpec.project_scope === 'all_accessible' && liveSub.kind === 'personal' && liveSub.owner_id
          ? this.resolveAccessibleProjectIds(chat, String(liveSub.owner_id), 'service')
          : liveSpec.projects;
        const personal = liveSub.kind === 'personal' && liveSub.owner_id && isPersonalMatcherActive(liveSpec.personal_filters)
          ? { principalId: String(liveSub.owner_id), personalFilters: liveSpec.personal_filters }
          : null;
        const { matched } = await this.loadRecentFeedMatched(projectIds, liveSpec.events, liveSpec.filters, now, personal);
        const envelopes = matched.map(ev => fromChannelEventItem(ev, this.store));
        const afterRun = await dryRunFilterScript(candidate, envelopes, { timeoutMs: this.scriptTimeoutMs });
        return {
          subscription_id: String(liveSub.id),
          subscription_name: liveSpec.name,
          current_revision: Number(liveSub.revision),
          comparison: diff,
          dependencies: afterRun.dependencies,
          sample_results: afterRun.results.slice(-10).reverse(),
        };
      }

      if (action === 'propose_script_update') {
        if (proposalsSent >= 1) {
          return fail(429, 'channel_event_script_proposal_limit', 'action', {
            detail: '单次事件订阅回调回合最多发送 1 张脚本更新确认卡片。',
          });
        }
        const candidate = normalizeOptionalFilterScript(input.filter_script);
        if (!candidate) return fail(400, 'channel_event_filter_script_invalid', 'filter_script');
        const summary = text(input.summary, 300);
        const created = await createEventScriptProposal({
          store: this.store,
          subscriptions: this,
          subscription: liveSub,
          chat,
          proposedScript: candidate,
          summary,
          sourceDeliveryId,
          deliverCard,
          nowMs: this.clock(),
        });
        proposalsSent++;
        return created;
      }

      return fail(400, 'channel_event_subscription_action_invalid', 'action');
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

    if (action === 'describe_schema') {
      const events = input.events !== undefined ? validateEvents(input.events) : null;
      return this.describeSchemas(events);
    }

    if ('actor' in caller && action === 'groups') {
      const [groups, personal] = await Promise.all([this.groups(caller.actor), this.personalChats(caller.actor)]);
      const allIds = [...groups, ...personal].map(c => String(c.id));
      const profiles = await chatProfiles(this.store, allIds);
      return {
        github_identity: this.resolveGitHubIdentitySummary(caller.actor.principal_id),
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
        chat_type: String(targetChat.chat_type),
        kind: targetChat.chat_type === 'p2p' ? 'personal' : 'group',
        ...(targetChat.chat_type === 'p2p' ? { github_identity: this.resolveGitHubIdentitySummary(authorId) } : {}),
        subscriptions: await this.views(rows),
      };
    }
    if (action === 'preview_dry_run') {
      return this.executeDryRun(targetChat, scopeCaller, spec);
    }
    if (action === 'create') {
      const personalFilters = validatePersonalEventFilters(spec.personal_filters);
      const { projectScope, resolvedProjectIds } = await this.resolveProjectScopeAndIds(
        targetChat,
        scopeCaller,
        spec.project_scope,
        spec.projects,
      );
      this.assertPersonalCapabilitiesAllowed(targetChat, projectScope, personalFilters);
      if (targetChat.chat_type === 'p2p') {
        this.assertGitHubIdentityBoundIfRequired(authorId, personalFilters);
      }
      const saved = await this.insert(
        targetChat,
        authorId,
        { timezone: 'Asia/Shanghai', ...spec, project_scope: projectScope, personal_filters: personalFilters },
        resolvedProjectIds,
      );
      const warnProjectIds = projectScope === 'all_accessible'
        ? (await this.allowedProjects(targetChat, scopeCaller)).slice(0, 20).map(p => p.id)
        : resolvedProjectIds;
      const warnings = await this.webhookWarnings(warnProjectIds, validateEvents(spec.events));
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
    const warnProjectIds = parsed.project_scope === 'all_accessible'
      ? (await this.allowedProjects(targetChat, scopeCaller)).slice(0, 20).map(p => p.id)
      : parsed.projects;
    const warnings = await this.webhookWarnings(warnProjectIds, parsed.events);
    return { subscription: await this.view(updated), ...(warnings.length ? { warnings } : {}) };
  }

  // --- Event Feed Fan-out & Delivery Pipeline ------------------------------------------------------------------------
  async notifyScriptCircuitOpen(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    day: number,
    res: EventFilterResult,
  ): Promise<void> {
    const chatId = String(sub.chat_id);
    const lineInfo = res.line != null ? `（第 ${res.line} 行）` : '';
    const detail = `筛选脚本今日连续出现异常${lineInfo}：${res.reason}。已达到当日错误升级上限（${spec.max_script_error_escalations_per_day} 次），今日将暂停因脚本报错自动唤醒助手；请在控制台或对话中检查并修复筛选脚本。`;
    try {
      if (sub.kind === 'group') {
        await this.host.notifyGroupBackgroundFailure(
          chatId,
          new TaskError('script_error_circuit_open', 'failed', detail),
          {
            source: 'event_subscription',
            sourceId: `circuit:${sub.id}:${day}`,
            label: `事件订阅「${spec.name}」（脚本错误熔断）`,
          },
        );
      } else {
        const chat = await this.host.employees.chat(chatId);
        const ownerId = String(sub.owner_id ?? '');
        const protection: Json = {
          kind: 'channel_event_subscription',
          alert: 'script_circuit_open',
          subscription_id: String(sub.id),
          chat_id: chat.id,
          principal_id: ownerId,
          authorization_revision: revision(this.store, ownerId),
        };
        await this.host.post(
          chat,
          `事件订阅「${spec.name}」脚本异常熔断提醒\n\n${detail}`,
          `channel-event-sub-circuit:${sub.id}:${day}`,
          `event_sub_circuit:${sub.id}:${day}`,
          protection,
        );
      }
    } catch (error) {
      console.error('[channel-events] script circuit-open alert failed:', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Evaluates one delivery through `filter_script` (when configured), applying four-state routing plus
   * error-fingerprint folding and daily circuit breaking. Always runs outside DB row locks.
   */
  private async evaluateSubscriptionScriptForEvent(
    sub: Row,
    spec: ChannelEventSubscriptionSpec,
    ev: { project_id: string; event_type: string; dedup_key: string; created_at: number; payload: Json },
    now: number,
    options: {
      preEvaluatedScript?: EventFilterResult | null;
      matchReasons?: PersonalMatchReason[];
    } = {},
  ): Promise<{
    state: 'pending' | 'filtered_script' | 'suppressed';
    reason: string | null;
    deliverAfter: number;
    day: number;
    matchReasons: PersonalMatchReason[];
    scriptDecision: EventFilterDecision | null;
    scriptReason: string | null;
    scriptTags: string[] | null;
    scriptErrorCode: string | null;
    scriptErrorLine: number | null;
    scriptErrorFingerprint: string | null;
    scriptDigest: string | null;
    circuitAlert?: { sub: Row; spec: ChannelEventSubscriptionSpec; day: number; res: EventFilterResult };
  }> {
    const plan = computeDeliverAfter(spec, now);
    const deliverAfter = plan.action === 'drop' ? now : plan.deliverAfter;
    const day = localDayKey(deliverAfter, spec.timezone);
    const matchReasons = options.matchReasons ?? [];

    if (!spec.filter_script) {
      return {
        state: plan.action === 'drop' ? 'suppressed' : 'pending',
        reason: plan.action === 'drop' ? plan.reason : null,
        deliverAfter,
        day,
        matchReasons,
        scriptDecision: null,
        scriptReason: null,
        scriptTags: null,
        scriptErrorCode: null,
        scriptErrorLine: null,
        scriptErrorFingerprint: null,
        scriptDigest: null,
      };
    }

    const scriptDigest = computeScriptDigest(spec.filter_script);
    const res = options.preEvaluatedScript
      ?? await evaluateFilterScript(spec.filter_script, fromChannelEventItem(ev, this.store), { timeoutMs: this.scriptTimeoutMs });

    if (res.decision === 'ignore') {
      return {
        state: 'filtered_script',
        reason: res.reason,
        deliverAfter: now,
        day: localDayKey(now, spec.timezone),
        matchReasons,
        scriptDecision: 'ignore',
        scriptReason: res.reason,
        scriptTags: res.tags,
        scriptErrorCode: null,
        scriptErrorLine: null,
        scriptErrorFingerprint: null,
        scriptDigest,
      };
    }

    if (res.decision === 'match' || res.decision === 'unknown') {
      return {
        state: plan.action === 'drop' ? 'suppressed' : 'pending',
        reason: plan.action === 'drop' ? plan.reason : (res.decision === 'unknown' ? `script_unknown:${res.reason}`.slice(0, 180) : null),
        deliverAfter,
        day,
        matchReasons,
        scriptDecision: res.decision,
        scriptReason: res.reason,
        scriptTags: res.tags,
        scriptErrorCode: null,
        scriptErrorLine: null,
        scriptErrorFingerprint: null,
        scriptDigest,
      };
    }

    // res.decision === 'error': enforce fingerprint folding & daily circuit breaking before waking the agent.
    const errorDay = localDayKey(now, spec.timezone);
    const fingerprint = res.fingerprint ?? computeScriptErrorFingerprint({
      script_digest: scriptDigest,
      error_code: res.error_code ?? 'runtime_error',
      line: res.line ?? null,
      reason: res.reason,
    });
    const escalation = await recordAndEvaluateScriptErrorEscalation(this.store, {
      scope_kind: 'channel_subscription',
      scope_id: String(sub.id),
      day: errorDay,
      fingerprint,
      error_code: res.error_code ?? 'runtime_error',
      error_line: res.line ?? null,
      sample_reason: res.reason,
      max_escalations_per_day: spec.max_script_error_escalations_per_day,
      now_ms: now,
    });

    if (escalation.action === 'fold') {
      return {
        state: 'suppressed',
        reason: 'script_error_folded',
        deliverAfter: now,
        day: errorDay,
        matchReasons,
        scriptDecision: 'error',
        scriptReason: res.reason,
        scriptTags: res.tags,
        scriptErrorCode: res.error_code ?? 'runtime_error',
        scriptErrorLine: res.line ?? null,
        scriptErrorFingerprint: fingerprint,
        scriptDigest,
      };
    }

    if (escalation.action === 'circuit_open') {
      return {
        state: 'suppressed',
        reason: 'script_error_circuit_open',
        deliverAfter: now,
        day: errorDay,
        matchReasons,
        scriptDecision: 'error',
        scriptReason: res.reason,
        scriptTags: res.tags,
        scriptErrorCode: res.error_code ?? 'runtime_error',
        scriptErrorLine: res.line ?? null,
        scriptErrorFingerprint: fingerprint,
        scriptDigest,
        ...(escalation.first_trip ? { circuitAlert: { sub, spec, day: errorDay, res } } : {}),
      };
    }

    // escalation.action === 'escalate': deliver to assistant with Schema & error diagnostics so event is not lost.
    return {
      state: plan.action === 'drop' ? 'suppressed' : 'pending',
      reason: plan.action === 'drop' ? plan.reason : `script_error:${res.error_code ?? 'runtime_error'}`.slice(0, 180),
      deliverAfter,
      day,
      matchReasons,
      scriptDecision: 'error',
      scriptReason: res.reason,
      scriptTags: res.tags,
      scriptErrorCode: res.error_code ?? 'runtime_error',
      scriptErrorLine: res.line ?? null,
      scriptErrorFingerprint: fingerprint,
      scriptDigest,
    };
  }

  private async resolveAllAccessibleAuthority(
    sub: Row,
    cache: Map<string, { accessible: Set<string>; authorityRevoked: boolean }>,
  ): Promise<{ accessible: Set<string>; authorityRevoked: boolean }> {
    const key = `${sub.chat_id}:${sub.owner_id ?? ''}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const accessible = new Set<string>();
    if (sub.kind !== 'personal' || !sub.owner_id) {
      const res = { accessible, authorityRevoked: true };
      cache.set(key, res);
      return res;
    }
    try {
      const chat = await this.host.employees.chat(String(sub.chat_id));
      if (chat.chat_type !== 'p2p') {
        const res = { accessible, authorityRevoked: true };
        cache.set(key, res);
        return res;
      }
      await this.owner(chat, String(sub.owner_id));
      for (const pid of this.resolveAccessibleProjectIds(chat, String(sub.owner_id), 'service')) {
        accessible.add(pid);
      }
      const res = { accessible, authorityRevoked: false };
      cache.set(key, res);
      return res;
    } catch (error) {
      if (error instanceof HttpError || isWithdrawnAuthority(error)) {
        const res = { accessible, authorityRevoked: true };
        cache.set(key, res);
        return res;
      }
      throw error;
    }
  }

  private async pauseAllAccessibleAuthorityRevoked(sub: Row, now: number): Promise<void> {
    await channelTransaction(this.store, async () => {
      const updated = await channelRun(
        this.store,
        "UPDATE channel_event_subscriptions SET state='paused', reason='authority_revoked', revision=revision+1, updated_at=? WHERE id=? AND revision=? AND state='active'",
        now,
        sub.id,
        sub.revision,
      );
      if (updated.changes) {
        await this.store.pg.sql`UPDATE channel_event_deliveries
          SET state='suppressed', reason='authority_revoked', engine_owner=NULL, updated_at=${now}
          WHERE subscription_id=${String(sub.id)} AND state='pending'`;
      }
    });
  }

  /**
   * Drains pending task event queue rows and fans out new `channel_event_feed` entries through Stage 1
   * + optional QuickJS WASM `filter_script` into `channel_event_deliveries` for `assistant_readonly`
   * subscriptions, advancing the shared `event_feed_cursors` consumer row (`channel_event_subscriptions`) atomically.
   */
  async fanOut(options: { waitForWriters?: boolean } = {}): Promise<number> {
    if (this.stopped) return 0;
    await processPendingTaskChannelEvents(this.store, { origin: this.host.options.origin, nowMs: this.clock() });

    const now = this.clock();
    const window = await acquirePlatformEventFeedWindow(this.store, CHANNEL_SUBSCRIPTIONS_CONSUMER_ID, {
      waitForWriters: options.waitForWriters ?? true,
      isStopped: () => this.stopped,
    });
    if (!window) return 0;
    if (window.horizon <= window.cursor) {
      // Even when no new feed events arrived, auto-pause idle `all_accessible` assistant subscriptions
      // whose private chat or Feishu binding authority was revoked.
      const idleAllAccessible = await channelAll(
        this.store,
        "SELECT * FROM channel_event_subscriptions WHERE project_scope='all_accessible' AND state='active' AND delivery_mode='assistant_readonly'",
      );
      if (idleAllAccessible.length) {
        const cache = new Map<string, { accessible: Set<string>; authorityRevoked: boolean }>();
        for (const sub of idleAllAccessible) {
          const auth = await this.resolveAllAccessibleAuthority(sub, cache);
          if (auth.authorityRevoked) {
            await this.pauseAllAccessibleAuthorityRevoked(sub, now);
          }
        }
      }
      return 0;
    }

    let cursor = window.cursor;
    let enqueued = 0;

    while (cursor < window.horizon && !this.stopped) {
      const feedBatch = await this.store.pg.sql`SELECT id, project_id, event_type, dedup_key, incident, payload, created_at
        FROM channel_event_feed
        WHERE id > ${cursor} AND id <= ${window.horizon}
        ORDER BY id ASC
        LIMIT 100`;
      if (!feedBatch.length) {
        await this.store.pg.transaction(async sql => {
          await advanceEventFeedCursor(sql, CHANNEL_SUBSCRIPTIONS_CONSUMER_ID, window.horizon, now);
          await sql`UPDATE channel_event_cursor SET sequence = GREATEST(sequence, ${window.horizon}) WHERE id = 1`;
        });
        break;
      }

      const activeSubs = await channelAll(
        this.store,
        "SELECT * FROM channel_event_subscriptions WHERE state='active' AND delivery_mode='assistant_readonly' ORDER BY created_at, seq",
      );
      const parsedSubs = activeSubs.map(row => ({ row, spec: this.parseSpec(row) }));
      const parsedEvents = feedBatch.map(r => readEventFeedRow(r));
      const lastId = parsedEvents.at(-1)!.id;

      // Pre-resolve live accessible projects for all `all_accessible` personal subscriptions once per batch,
      // auto-pausing any whose private chat or Feishu binding authority was revoked.
      const accessibleCache = new Map<string, { accessible: Set<string>; authorityRevoked: boolean }>();
      const revokedSubIds = new Set<string>();
      for (const { row: sub, spec } of parsedSubs) {
        if (spec.project_scope !== 'all_accessible') continue;
        const auth = await this.resolveAllAccessibleAuthority(sub, accessibleCache);
        if (auth.authorityRevoked) {
          revokedSubIds.add(String(sub.id));
          await this.pauseAllAccessibleAuthorityRevoked(sub, now);
        }
      }

      // Evaluate Stage 1 + personal_filters + QuickJS filter_script outside the cursor lock transaction.
      type PreparedDelivery = {
        sub: Row;
        ev: ReturnType<typeof readEventFeedRow>;
        outcome: Awaited<ReturnType<ChannelEventSubscriptions['evaluateSubscriptionScriptForEvent']>>;
      };
      const prepared: PreparedDelivery[] = [];
      const circuitAlerts: Array<{ sub: Row; spec: ChannelEventSubscriptionSpec; day: number; res: EventFilterResult }> = [];

      for (const ev of parsedEvents) {
        let sharedPersonalCtx: PersonalEventMatchContext | null = null;
        for (const { row: sub, spec } of parsedSubs) {
          if (revokedSubIds.has(String(sub.id))) continue;
          if (!spec.events.includes(ev.event_type as ChannelEventType)) continue;
          if (spec.project_scope === 'all_accessible') {
            if (sub.kind !== 'personal' || !sub.owner_id) continue;
            const auth = await this.resolveAllAccessibleAuthority(sub, accessibleCache);
            if (auth.authorityRevoked || !auth.accessible.has(ev.project_id)) continue;
          } else if (!spec.projects.includes(ev.project_id)) {
            continue;
          }

          // Skip pre-existing dedup keys before spending personal-matcher / CODEOWNERS / sandbox accounting.
          const existing = await this.store.pg.sql`SELECT 1 FROM channel_event_deliveries
            WHERE subscription_id=${String(sub.id)} AND project_id=${ev.project_id} AND dedup_key=${ev.dedup_key} LIMIT 1`;
          if (existing.length) continue;

          if (sub.kind === 'personal' && sub.owner_id && isPersonalMatcherActive(spec.personal_filters)) {
            if (!sharedPersonalCtx) {
              sharedPersonalCtx = createPersonalEventMatchContext(
                this.store,
                {
                  project_id: ev.project_id,
                  repository: typeof ev.payload.repository === 'string' ? ev.payload.repository : null,
                  event_type: ev.event_type,
                  dedup_key: ev.dedup_key,
                  created_at: ev.created_at,
                  payload: ev.payload,
                },
                {
                  githubUrl: this.host.options.githubUrl,
                  codeownersResolver: this.codeownersResolver,
                },
              );
            }
            const personalRes = await evaluatePersonalEventMatch(
              this.store,
              String(sub.owner_id),
              {
                events: spec.events,
                filters: spec.filters,
                personal_filters: spec.personal_filters,
                filter_script: spec.filter_script,
              },
              sharedPersonalCtx.event,
              {
                context: sharedPersonalCtx,
                githubUrl: this.host.options.githubUrl,
                scriptTimeoutMs: this.scriptTimeoutMs,
                scriptNonMatchPolicy: 'escalate',
                codeownersResolver: this.codeownersResolver,
              },
            );
            if (!personalRes.matched && personalRes.stage !== 'script') continue;
            const outcome = await this.evaluateSubscriptionScriptForEvent(sub, spec, ev, now, {
              preEvaluatedScript: personalRes.script_result ?? null,
              matchReasons: personalRes.match_reasons,
            });
            prepared.push({ sub, ev, outcome });
            if (outcome.circuitAlert) circuitAlerts.push(outcome.circuitAlert);
          } else {
            if (!matchEventFilters(spec.filters, ev)) continue;
            const outcome = await this.evaluateSubscriptionScriptForEvent(sub, spec, ev, now);
            prepared.push({ sub, ev, outcome });
            if (outcome.circuitAlert) circuitAlerts.push(outcome.circuitAlert);
          }
        }
      }

      await this.store.pg.transaction(async sql => {
        const cur = await readEventFeedCursor(sql, CHANNEL_SUBSCRIPTIONS_CONSUMER_ID, { forUpdate: true });
        if (cur.sequence >= lastId) return;

        for (const { sub, ev, outcome } of prepared) {
          const deliveryId = randomId();
          const inserted = await sql`INSERT INTO channel_event_deliveries
            (id, subscription_id, chat_id, event_id, project_id, event_type, dedup_key, event_payload,
             state, batch_id, reason, error, subscription_revision, deliver_after, attempts, day,
             message_id, turn_id, outbox_id, engine_owner, match_reasons,
             script_decision, script_reason, script_tags, script_error_code, script_error_line, script_error_fingerprint, script_digest,
             created_at, updated_at)
            VALUES (${deliveryId}, ${String(sub.id)}, ${String(sub.chat_id)}, ${ev.id}, ${ev.project_id},
              ${ev.event_type}, ${ev.dedup_key}, ${JSON.stringify(ev.payload)}, ${outcome.state}, NULL, ${outcome.reason},
              NULL, ${Number(sub.revision)}, ${outcome.deliverAfter}, 0, ${outcome.day}, NULL, NULL, NULL, NULL,
              ${outcome.matchReasons.length ? JSON.stringify(outcome.matchReasons) : null},
              ${outcome.scriptDecision}, ${outcome.scriptReason}, ${outcome.scriptTags ? JSON.stringify(outcome.scriptTags) : null},
              ${outcome.scriptErrorCode}, ${outcome.scriptErrorLine}, ${outcome.scriptErrorFingerprint}, ${outcome.scriptDigest},
              ${now}, ${now})
            ON CONFLICT (subscription_id, project_id, dedup_key) DO NOTHING
            RETURNING id`;
          if (inserted.length) enqueued++;
        }
        await advanceEventFeedCursor(sql, CHANNEL_SUBSCRIPTIONS_CONSUMER_ID, lastId, now);
        await sql`UPDATE channel_event_cursor SET sequence = GREATEST(sequence, ${lastId}) WHERE id = 1`;
      });

      for (const alert of circuitAlerts) {
        await this.notifyScriptCircuitOpen(alert.sub, alert.spec, alert.day, alert.res);
      }

      cursor = lastId;
    }

    return enqueued;
  }

  /** Processes feed fan-out and claims due delivery batches for read-only assistant turns. */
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

  /**
   * Re-evaluates any queued `pending` deliveries whose `script_digest` drifted after a subscription's
   * `filter_script` was edited, running QuickJS outside the claim transaction so edited scripts always take effect.
   */
  private async reconcileStalePendingScripts(subId: string, now: number): Promise<void> {
    const sub = await channelGet(this.store, "SELECT * FROM channel_event_subscriptions WHERE id=? AND state='active'", subId);
    if (!sub) return;
    const spec = this.parseSpec(sub);
    if (!spec.filter_script) return;
    const currentDigest = computeScriptDigest(spec.filter_script);
    const staleRows = await channelAll(
      this.store,
      `SELECT * FROM channel_event_deliveries
       WHERE subscription_id=? AND state='pending' AND (script_digest IS NULL OR script_digest <> ?)
       ORDER BY created_at ASC, seq ASC
       LIMIT 30`,
      subId,
      currentDigest,
    );
    for (const item of staleRows) {
      let payload: Json = {};
      try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
      const outcome = await this.evaluateSubscriptionScriptForEvent(
        sub,
        spec,
        {
          project_id: String(item.project_id),
          event_type: String(item.event_type) as ChannelEventType,
          dedup_key: String(item.dedup_key),
          created_at: Number(item.created_at),
          payload,
        },
        now,
      );
      await this.store.pg.sql`UPDATE channel_event_deliveries
        SET state=${outcome.state},
            reason=${outcome.reason},
            script_decision=${outcome.scriptDecision},
            script_reason=${outcome.scriptReason},
            script_tags=${outcome.scriptTags ? JSON.stringify(outcome.scriptTags) : null},
            script_error_code=${outcome.scriptErrorCode},
            script_error_line=${outcome.scriptErrorLine},
            script_error_fingerprint=${outcome.scriptErrorFingerprint},
            script_digest=${outcome.scriptDigest},
            updated_at=${now}
        WHERE id=${String(item.id)} AND state='pending'`;
      if (outcome.circuitAlert) {
        await this.notifyScriptCircuitOpen(outcome.circuitAlert.sub, outcome.circuitAlert.spec, outcome.circuitAlert.day, outcome.circuitAlert.res);
      }
    }
  }

  private async runTick(): Promise<void> {
    if (this.stopped) return;
    await this.fanOut({ waitForWriters: false });
    if (this.stopped || safeShutdown.pausing) return;

    const now = this.clock();
    if (now - this.lastPruneAt > 3_600_000) {
      this.lastPruneAt = now;
      void pruneChannelEventHistory(this.store, now).catch(() => {});
    }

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

      await this.reconcileStalePendingScripts(subId, now);
      if (this.stopped || safeShutdown.pausing) return;

      this.runningChats.add(chatId);
      let started = false;
      try {
        await engineInstance(this.store).start(this.store.pg);
        const claimed = await channelTransaction(this.store, async () => {
          const sub = await channelGet(this.store, 'SELECT * FROM channel_event_subscriptions WHERE id=? FOR UPDATE', subId);
          if (!sub || sub.state !== 'active' || sub.delivery_mode === 'direct_template') {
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

          const runningRow = await channelGet(this.store, "SELECT 1 FROM channel_event_deliveries WHERE subscription_id=? AND state='running' LIMIT 1", subId);
          if (runningRow) return null;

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

          const currentRev = Number(sub.revision);
          const expectedDigest = spec.filter_script ? computeScriptDigest(spec.filter_script) : null;
          const staleIds: string[] = [];
          const dueItems: Row[] = [];
          for (const item of candidateItems) {
            if (Number(item.subscription_revision) !== currentRev) {
              let payload: Json = {};
              try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
              const projectOk = spec.project_scope === 'all_accessible' || spec.projects.includes(String(item.project_id));
              if (!projectOk || !spec.events.includes(String(item.event_type) as ChannelEventType) || !matchEventFilters(spec.filters, { event_type: String(item.event_type), payload })) {
                staleIds.push(String(item.id));
                continue;
              }
            }
            // If filter_script changed right before locking, defer this item to next tick's reconcile pass.
            if (expectedDigest !== null && String(item.script_digest ?? '') !== expectedDigest) {
              continue;
            }
            dueItems.push(item);
          }
          if (staleIds.length) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='subscription_updated', updated_at=${now}
              WHERE id = ANY(${staleIds}::text[]) AND state='pending'`;
          }
          if (!dueItems.length || !dueItems.some(item => Number(item.deliver_after) <= now)) return null;
          const dueLeaderIdx = dueItems.findIndex(item => Number(item.deliver_after) <= now);
          if (dueLeaderIdx > 0) {
            const [picked] = dueItems.splice(dueLeaderIdx, 1);
            dueItems.unshift(picked!);
          }
          const itemIds = dueItems.map(item => String(item.id));

          const previousLastTriggeredAt = sub.last_triggered_at != null ? Number(sub.last_triggered_at) : null;
          if (previousLastTriggeredAt !== null && previousLastTriggeredAt > 0 && spec.cooldown_ms > 0 && now - previousLastTriggeredAt < spec.cooldown_ms) {
            await this.store.pg.sql`UPDATE channel_event_deliveries
              SET state='suppressed', reason='cooldown_active', updated_at=${now}
              WHERE id = ANY(${itemIds}::text[]) AND state='pending'`;
            return null;
          }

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
    const allSubProjectsRevoked = spec.project_scope === 'selected'
      && spec.projects.every(id => !allowedProjectIds.has(id));
    const authorized: Row[] = [];
    const revokedIds: string[] = [];
    for (const item of batch) {
      if (allowedProjectIds.has(String(item.project_id))) authorized.push(item);
      else revokedIds.push(String(item.id));
    }
    return { authorized, revokedIds, allSubProjectsRevoked };
  }

  private parseBatchEvents(items: Row[]): EventCallbackItemInput[] {
    return items.map(item => {
      let payload: Json = {};
      try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
      const repo = this.store.directory.project(String(item.project_id));
      const matchReasons = parseJsonArrayStrings(item.match_reasons) as PersonalMatchReason[];
      return {
        event_type: String(item.event_type),
        repository: String(payload.repository ?? repo?.full_name ?? item.project_id),
        dedup_key: String(item.dedup_key),
        created_at: Number(item.created_at),
        payload,
        ...(matchReasons.length ? { match_reasons: matchReasons } : {}),
        script_decision: (item.script_decision ?? null) as EventFilterDecision | null,
        script_reason: item.script_reason ? String(item.script_reason) : null,
        script_tags: parseJsonArrayStrings(item.script_tags),
        script_error_code: item.script_error_code ? String(item.script_error_code) : null,
        script_error_line: item.script_error_line != null ? Number(item.script_error_line) : null,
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
    const confined = this.host.applicationTenants(chat).length > 0;
    await this.host.renewal([String(sub.owner_id)], { confined });
    const owner = await this.owner(chat, String(sub.owner_id));
    let actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), syncGuard);
    const management = this.host.management;

    if (confined && !management.service.projects(actor).length && !await this.host.proofLapsed(owner.principal_id, { confined: true })) {
      await this.host.syncPrincipalFromCache(owner.principal_id);
      actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), syncGuard);
    }

    const allowedSet = new Set(
      management.service.projects(actor).filter(pid => {
        try { this.host.assertApplicationProject(chat, String(pid)); return true; }
        catch { return false; }
      }),
    );
    const { authorized, revokedIds, allSubProjectsRevoked } = this.filterAuthorizedBatch(spec, batch, allowedSet);
    if (allSubProjectsRevoked) {
      fail(403, 'authority_revoked');
    }
    if (!authorized.length) {
      await this.finishBatch(runState.leaderId, 'suppressed', { reason: 'authority_revoked' });
      return;
    }
    const leaderId = await this.suppressRevokedAndPromoteLeader(runState, authorized, revokedIds);

    const expectedScope = this.host.personalScope(actor);
    let conversation: string | null = null;
    const activeSession = await channelGet(
      this.store,
      `SELECT s.conversation_id FROM channel_sessions s
       JOIN management_conversations m ON m.id=s.conversation_id AND m.deleted_at IS NULL
       WHERE s.connector_id=? AND s.chat_id=? AND s.project_id='' AND s.principal_id=? AND m.scope=?
       ORDER BY s.last_message_at DESC LIMIT 1`,
      chat.connector_id,
      chat.chat_id,
      actor.principal_id,
      expectedScope,
    );
    if (activeSession?.conversation_id) {
      conversation = String(activeSession.conversation_id);
    } else if (sub.conversation_id) {
      const exists = await this.store.pg.sql`SELECT 1 FROM management_conversations WHERE id=${String(sub.conversation_id)} AND principal_id=${actor.principal_id} AND scope=${expectedScope} AND deleted_at IS NULL`;
      if (exists.length) conversation = String(sub.conversation_id);
    }
    if (!conversation) {
      conversation = String(((await management.create(actor, { scope: expectedScope })).conversation as Json).id);
      await channelRun(this.store, 'UPDATE channel_event_subscriptions SET conversation_id=? WHERE id=?', conversation, sub.id);
    }

    const requestPrompt = buildEventCallbackPrompt({
      subscriptionName: spec.name,
      subscriptionPrompt: spec.prompt,
      filterScript: spec.filter_script,
      timezone: spec.timezone,
      nowMs: this.clock(),
      events: this.parseBatchEvents(authorized),
    });

    const scriptAssist = this.createCallbackScriptAssistTool(
      sub,
      chat,
      leaderId,
      (card, idem) => this.host.deliverDirectCard(chat, card, idem),
    );

    const sent = await management.send(
      actor,
      conversation,
      { content: requestPrompt, source_message: 'event_sub:' + leaderId },
      { eventSubscription: true, eventScriptAssist: scriptAssist },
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
      filterScript: spec.filter_script,
      timezone: spec.timezone,
      nowMs: this.clock(),
      events: this.parseBatchEvents(authorized),
    });

    const scriptAssist = this.createCallbackScriptAssistTool(
      sub,
      chat,
      leaderId,
      (card, idem) => this.host.deliverDirectCard(chat, card, idem),
    );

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
          scriptAssist,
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
    if (protection.alert === 'script_circuit_open') {
      const subRow = await channelGet(
        this.store,
        `SELECT chat_id, kind, state FROM channel_event_subscriptions WHERE id=?`,
        String(protection.subscription_id ?? ''),
      );
      if (!subRow || subRow.state === 'deleted') return fail(409, 'channel_event_delivery_inactive');
      const chat = await this.host.employees.chat(String(protection.chat_id));
      if (subRow.chat_id !== chat.id || subRow.kind !== 'personal') return fail(409, 'channel_event_delivery_inactive');
      await this.owner(chat, String(protection.principal_id));
      if (revision(this.store, String(protection.principal_id)) !== protection.authorization_revision) {
        return fail(409, 'authorization_changed');
      }
      return;
    }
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
