import {oldRows} from '../tasks/repo/shape.js';
import type { ActorContext } from '../identity/authorization.js';
import { assertCurrent, authorize } from '../identity/authorization.js';
import { fail, HttpError, type Json } from '../core/security.js';
import { configuredRedactor, publicText } from '../core/redaction.js';
import { traceClean } from '../tasks/trace.js';
import type { Row, Store } from '../storage/database.js';
import type { ChannelEvent } from './types.js';
import type { ChannelService } from './service.js';
import { chatProfile, chatProfiles } from './profiles.js';
import { applicationVisible, canManageApplication, platformManager } from './applications.js';
import { AUDIENCE_FAILURE_BACKOFF_MS } from './employees.js';
import { groupAssistant, managementAssistant } from '../service-roles/roles.js';
import { commands } from '../management/catalog.js';
import { managementFailure, managementStates } from '../management/presentation.js';
import { lastEvent } from '../management/repo.js';
import { channelAll, channelRun, channelTransaction } from './repo.js';
import { channelGet } from './repo.js';

const LIST_VERIFY_CONCURRENCY = 4;

const parseEventData = (raw: unknown): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
};
const sanitizeErrorCode = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const code = value.trim();
  return code ? code.slice(0, 120) : undefined;
};
const sanitizeStepText = (store: Store, value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = publicText(value, configuredRedactor(store)).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 600) : undefined;
};

const pageOffset = (value: unknown): number => {
  const offset = Number(value ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_pagination');
  return offset;
};
// A group answer, and for a turn ended with stay_silent (#489) that it stayed silent on purpose and the model's reason.
const serviceReply = (store: Store, turn: Row): Json => {
  if (!turn.reply) return { reply: null };
  const saved = store.secrets.open(turn.reply, 'service-turn-reply:' + turn.id);
  return { reply: saved.message, ...(saved.silent ? { silent: true, silent_reason: String(saved.reason ?? '') } : {}) };
};
const denied = (error: unknown): boolean => error instanceof HttpError && error.status === 403 &&
  ['capability_forbidden', 'channel_history_forbidden', 'tenant_forbidden', 'external_binding_required', 'channel_employee_source_inactive',
    'channel_employee_member_required', 'channel_employee_revalidation_required', 'channel_audience_permission_required',
    'channel_audience_unverified', 'channel_bot_not_in_chat'].includes(error.code);

async function filterWithConcurrency<T>(items: readonly T[], limit: number, predicate: (item: T) => Promise<boolean>): Promise<T[]> {
  const results = new Array<boolean>(items.length).fill(false);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await predicate(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return items.filter((_, index) => results[index]);
}

/** Read-only console projections. Reading a project never grants access to its group's conversation. */
export class ChannelConsole {
  constructor(readonly service: ChannelService) {}
  async refreshName(actor: ActorContext, id: string, options: { admin?: boolean } = {}): Promise<Json> {
    if (options.admin) authorize(actor, 'platform.manage');
    const chat = await this.service.employees.chat(id);
    if (chat.chat_type !== 'group') return fail(400, 'channel_employee_group_required');
    const guard = async () => {
      assertCurrent(actor);
      if (options.admin) authorize(actor, 'platform.manage');
      const current = await this.service.employees.chat(id);
      if (current.connector_id !== chat.connector_id || current.connector.revision !== chat.connector.revision || current.revision !== chat.revision)
        fail(409, 'channel_configuration_changed');
      await this.service.authorizeHistory(actor, id);
    };
    await guard();
    const name = await (await this.service.adapter(chat.connector, guard)).chatName(chat.chat_id);
    await channelTransaction(this.service.store, async () => { await guard(); await channelRun(this.service.store, 'UPDATE channel_chats SET display_name=? WHERE id=?', name, id); });
    return { id, ...await chatProfile(this.service.store, id) };
  }
  private async chat(actor: ActorContext, id: string, options: { admin?: boolean; backoffMs?: number } = {}): Promise<Row> {
    return options.admin
      ? await this.service.authorizeAdminConversation(actor, id)
      : await this.service.authorizeConversation(actor, id, { backoffMs: options.backoffMs });
  }
  private async canAuthorizeHistory(actor: ActorContext, chatId: string): Promise<boolean> {
    try { await this.service.authorizeHistory(actor, chatId); return true; }
    catch (error) { if (denied(error)) return false; throw error; }
  }
  /** Projects chat profile metadata while strictly enforcing `can_refresh_name` and personal ownership boundaries. */
  private async profile(
    actor: ActorContext,
    chat: Row,
    options: { owner?: boolean; canRefreshGroupName?: boolean; preloaded?: Json } = {},
  ): Promise<Json> {
    const profile = options.preloaded ?? await chatProfile(this.service.store, chat.id);
    if (chat.chat_type === 'p2p') {
      const owns = options.owner ?? !!(await channelGet(this.service.store, 'SELECT 1 FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, actor.principal_id));
      return { ...profile, ...(owns ? {} : { binding_id: null, can_refresh_name: false }) };
    }
    const canRefresh = Boolean(profile.can_refresh_name) && (options.canRefreshGroupName ?? await this.canAuthorizeHistory(actor, String(chat.id)));
    return { ...profile, can_refresh_name: canRefresh };
  }
  /** Regular user conversation list: strictly isolated to own private chats + Feishu groups the actor belongs to (no platform.manage bypass). */
  async list(actor: ActorContext, offset: number, connectorId?: string): Promise<Json> {
    assertCurrent(actor);
    pageOffset(offset);
    const store = this.service.store;
    const all = (await channelAll(store,
      `SELECT h.*,c.app_name,c.tenant_name,c.enabled AS connection_enabled,c.owner_tenant,c.owner_tenants,c.provider AS c_provider,
         c.app_id AS c_app_id,c.installation_tenant AS c_installation_tenant
       FROM channel_chats h
       JOIN channel_connectors c ON c.id=h.connector_id
       WHERE h.state='active' AND c.enabled=1
         AND c.provider=h.provider AND c.app_id=h.app_id AND c.installation_tenant=h.installation_tenant
         ${connectorId ? 'AND h.connector_id=?' : ''}
       ORDER BY h.last_received_at DESC,h.id`,
      ...(connectorId ? [connectorId] : []),
    ));
    const ownedRows = await channelAll(store, 'SELECT chat_id,actor_id,actor_tenant FROM channel_personal_owners WHERE principal_id=?', actor.principal_id);
    const ownedByChat = new Map(ownedRows.map(row => [String(row.chat_id), { actor_id: String(row.actor_id), actor_tenant: String(row.actor_tenant) }]));
    // Local zero-network pre-filter: p2p requires active personal owner binding; group requires visible connector & active Feishu identity.
    const candidates = all.filter(chat => {
      if (!applicationVisible(store, actor.principal_id, chat)) return false;
      if (chat.chat_type === 'p2p') {
        const owner = ownedByChat.get(String(chat.id));
        return !!owner && this.service.employees.isActivePersonalIdentity(chat, actor.principal_id, owner);
      }
      if (chat.chat_type === 'group') {
        return this.service.employees.hasGroupBindingIdentity(chat, actor.principal_id);
      }
      return false;
    });
    const chats = await filterWithConcurrency(candidates, LIST_VERIFY_CONCURRENCY, async chat => {
      if (chat.chat_type === 'p2p') return true;
      try {
        await this.chat(actor, String(chat.id), { backoffMs: AUDIENCE_FAILURE_BACKOFF_MS });
        return true;
      } catch (error) {
        if (denied(error) || (error instanceof HttpError && error.status === 404 && error.code === 'channel_chat_not_found')) return false;
        throw error;
      }
    });
    let connector: Json | null = null;
    if (connectorId) {
      const row = (await channelGet(store, 'SELECT id,app_id,app_name,tenant_name,owner_tenant,owner_tenants,created_by FROM channel_connectors WHERE id=?', connectorId));
      if (row && (chats.length > 0 || canManageApplication(actor, row))) {
        connector = { id: row.id, app_name: row.app_name || '', tenant_name: row.tenant_name || '' };
      }
    }
    const page = chats.slice(offset, offset + 50), ids = page.map(chat => String(chat.id));
    const [bindingsRows, profiles] = await Promise.all([
      ids.length ? channelAll(store, 'SELECT chat_id,enabled FROM channel_service_bindings WHERE chat_id=ANY(?::text[])', ids) : Promise.resolve([]),
      chatProfiles(store, ids),
    ]);
    const bindings = new Map(bindingsRows.map(row => [String(row.chat_id), row]));
    return {
      conversations: await Promise.all(page.map(async chat => {
        const id = String(chat.id);
        const owns = ownedByChat.has(id);
        const canManage = chat.chat_type === 'p2p' ? owns : (bindings.has(id) && await this.service.serviceBindings.canManage(actor, id));
        return {
          id: chat.id, chat_id: chat.chat_id, connector_id: chat.connector_id, type: chat.chat_type,
          ...await this.profile(actor, chat, { owner: owns, preloaded: profiles.get(id) }),
          state: chat.state, connection_enabled: !!chat.connection_enabled,
          last_received_at: chat.last_received_at,
          binding: chat.chat_type === 'group' ? bindings.get(id)?.enabled === 1 : null,
          can_manage: canManage,
        };
      })),
      total: chats.length, next_offset: offset + 50 < chats.length ? offset + 50 : null,
      counts: { private: chats.filter(c => c.chat_type === 'p2p').length, group: chats.filter(c => c.chat_type === 'group').length },
      ...(connectorId ? { connector } : {}),
    };
  }
  /** Super-admin global debug list across all connectors and conversation states (strictly `platform.manage`). */
  async adminList(actor: ActorContext, offset: number, options: { connectorId?: string; type?: string } = {}): Promise<Json> {
    assertCurrent(actor);
    authorize(actor, 'platform.manage');
    pageOffset(offset);
    const { connectorId, type } = options;
    if (type !== undefined && type !== '' && type !== 'p2p' && type !== 'group') fail(400, 'invalid_field', 'type');
    const store = this.service.store;
    const where: string[] = [];
    const args: unknown[] = [];
    if (connectorId) { where.push('h.connector_id=?'); args.push(connectorId); }
    if (type) { where.push('h.chat_type=?'); args.push(type); }
    const chats = await channelAll(store,
      `SELECT h.*,c.app_name,c.tenant_name,c.enabled AS connection_enabled FROM channel_chats h
       LEFT JOIN channel_connectors c ON c.id=h.connector_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY h.last_received_at DESC,h.id`,
      ...args,
    );
    const connectors = (await channelAll(store, 'SELECT id,app_id,app_name,tenant_name,enabled FROM channel_connectors ORDER BY created_at,id'))
      .map(row => ({ id: row.id, app_id: row.app_id, app_name: row.app_name || '', tenant_name: row.tenant_name || '', enabled: !!row.enabled }));
    let connector: Json | null = null;
    if (connectorId) {
      const found = connectors.find(c => c.id === connectorId);
      if (found) connector = { id: found.id, app_name: found.app_name, tenant_name: found.tenant_name };
    }
    const page = chats.slice(offset, offset + 50), ids = page.map(chat => String(chat.id));
    const [bindingsRows, ownedRows, profiles] = await Promise.all([
      ids.length ? channelAll(store, 'SELECT chat_id,enabled FROM channel_service_bindings WHERE chat_id=ANY(?::text[])', ids) : Promise.resolve([]),
      ids.length ? channelAll(store, 'SELECT chat_id FROM channel_personal_owners WHERE chat_id=ANY(?::text[]) AND principal_id=?', ids, actor.principal_id) : Promise.resolve([]),
      chatProfiles(store, ids),
    ]);
    const bindings = new Map(bindingsRows.map(row => [String(row.chat_id), row]));
    const owned = new Set(ownedRows.map(row => String(row.chat_id)));
    return {
      admin_view: true,
      conversations: await Promise.all(page.map(async chat => {
        const id = String(chat.id);
        const owns = owned.has(id);
        const canManage = chat.chat_type === 'p2p' ? owns : (bindings.has(id) && await this.service.serviceBindings.canManage(actor, id));
        return {
          id: chat.id, chat_id: chat.chat_id, connector_id: chat.connector_id, type: chat.chat_type,
          ...await this.profile(actor, chat, { owner: owns, canRefreshGroupName: true, preloaded: profiles.get(id) }),
          state: chat.state, connection_enabled: !!chat.connection_enabled,
          last_received_at: chat.last_received_at,
          binding: chat.chat_type === 'group' ? bindings.get(id)?.enabled === 1 : null,
          can_manage: canManage,
        };
      })),
      total: chats.length, next_offset: offset + 50 < chats.length ? offset + 50 : null,
      counts: { private: chats.filter(c => c.chat_type === 'p2p').length, group: chats.filter(c => c.chat_type === 'group').length },
      connectors,
      ...(connectorId ? { connector } : {}),
    };
  }
  /** Session rotations keep old inbox/message links, so a logical private chat includes its earlier management sessions. */
  private async personalSessions(chat: Row): Promise<string[]> {
    const connectors = [...new Set([chat.connector_id, ...(await channelAll(this.service.store, 'SELECT id FROM channel_connectors WHERE provider=? AND app_id=? AND installation_tenant=?',
      chat.provider, chat.app_id, chat.installation_tenant)).map(row => row.id)])];
    return (await channelAll(this.service.store, `SELECT s.conversation_id AS id FROM channel_sessions s
      JOIN channel_connectors c ON c.id=s.connector_id JOIN management_conversations m ON m.id=s.conversation_id AND m.deleted_at IS NULL
      WHERE c.provider=? AND c.app_id=? AND c.installation_tenant=? AND s.installation_tenant=? AND s.chat_id=? AND s.project_id=''
      UNION SELECT m.conversation_id AS id FROM channel_messages h
      JOIN channel_inbox i ON i.connector_id IN (${connectors.map(() => '?').join(',')}) AND i.dedup_key='message:'||h.message_id
      JOIN management_messages m ON m.id=i.message_id AND m.conversation_id=i.conversation_id AND m.source_message='feishu:'||i.id
      JOIN management_conversations c ON c.id=m.conversation_id AND c.deleted_at IS NULL
      WHERE h.chat_id=?`,
      chat.provider, chat.app_id, chat.installation_tenant, chat.installation_tenant, chat.chat_id,
      ...connectors, chat.id)).map(row => row.id);
  }
  private async personalProjection(message: Row): Promise<{ reply: string; error: string | null; error_detail?: string }> {
    const store = this.service.store;
    const reply = await lastEvent(store, String(message.id), 'reply'), error = await lastEvent(store, String(message.id), 'error');
    const errorData = error ? parseEventData(error.data) : null;
    const errorCode = errorData ? sanitizeErrorCode(errorData.error) ?? null : null;
    const errorDetail = errorData ? (sanitizeStepText(store, errorData.detail) ?? sanitizeStepText(store, errorData.notice)) : undefined;
    const operations = oldRows(await store.pg.sql`SELECT * FROM management_commands WHERE source_conversation=${String(message.conversation_id)}
      AND source_message=${String(message.source_message)} ORDER BY created_at,id COLLATE "C"`) as Row[];
    const taskIds = operations.map(op => JSON.parse(op.target).task_id).filter(id => typeof id === 'string');
    const tasks = new Map(taskIds.length ? (await store.pg.sql`SELECT id,repository_id,summary FROM tasks WHERE id=ANY(${taskIds})`).map(row => [String(row.id), row]) : []);
    const receipts = operations.map(op => {
      const target = JSON.parse(op.target), result = op.result ? JSON.parse(op.result) : {};
      const project = store.directory.project(String(op.project_id))?.full_name ?? op.project_id;
      const found = target.task_id ? tasks.get(String(target.task_id)) : undefined, task = found?.repository_id === op.project_id ? found : undefined;
      return `${project}${task ? ' · ' + task.summary : ''}：${commands[op.operation]?.description ?? op.operation}\n${managementStates[op.state] ?? op.state}${result.error ? '；' + managementFailure(String(result.error)) : ''}`;
    });
    const answer = reply && !operations.some(op => op.state !== 'succeeded') ? JSON.parse(String(reply.data)).text : '';
    const text = [...receipts, answer, errorCode ? managementFailure(errorCode) : ''].filter(Boolean).join('\n\n') || managementStates[message.state] || '请求已记录，请在控制台查看进展。';
    return { reply: text, error: errorCode, ...(errorDetail ? { error_detail: errorDetail } : {}) };
  }
  async conversation(actor: ActorContext, id: string, offset = 0, options: { admin?: boolean } = {}): Promise<Json> {
    return this.view(actor, await this.chat(actor, id, options), pageOffset(offset), options);
  }
  private async view(actor: ActorContext, chat: Row, offset: number, options: { admin?: boolean; canHistory?: boolean } = {}): Promise<Json> {
    const store = this.service.store, binding = await this.service.serviceBindings.get(chat.id);
    const mode = chat.chat_type === 'p2p' ? 'management' : binding ? 'service' : 'legacy';
    const sessions = mode === 'management' ? await this.personalSessions(chat) : [];
    const marks = sessions.map(() => '?').join(',');
    const turns = mode === 'management' ? sessions.length ? oldRows(await store.pg.sql`SELECT * FROM management_messages WHERE conversation_id=ANY(${sessions}::text[])
        ORDER BY created_at DESC,id COLLATE "C" DESC LIMIT 51 OFFSET ${offset}`) : []
      : binding ? (await channelAll(store, 'SELECT * FROM channel_service_turns WHERE chat_id=? ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ?',chat.id,offset))
      : oldRows(await store.pg.sql`SELECT * FROM role_conversation_turns WHERE conversation_id=${String(chat.id)} ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ${offset}`);
    const sql = store.pg.sql;
    const usageWhere = mode === 'management' ? sessions.length ? sql`conversation_id=ANY(${sessions}) AND service_role_id=${managementAssistant}` : sql`false`
      : binding ? sql`conversation_id=${String(chat.id)} AND service_role_id IS NOT NULL` : sql`conversation_id=${String(chat.id)}`;
    // Sums as SQL has them: null over no rows (the console shows them as they come).
    const requests = (await sql`SELECT count(*)::int requests,sum(input_tokens)::bigint input_tokens,sum(output_tokens)::bigint output_tokens,
      sum(CASE WHEN finished_at IS NULL OR input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END)::int usage_missing_requests,
      sum(CASE WHEN accounting_source='acp_prompt' THEN 1 ELSE 0 END)::int provider_request_count_unknown,
      sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END)::int unpriced_requests FROM model_requests WHERE ${usageWhere}`)[0]!;
    const costs = [...await sql`SELECT currency,sum(cost) amount FROM model_requests WHERE ${usageWhere} AND cost IS NOT NULL GROUP BY currency ORDER BY currency COLLATE "C"`];
    const roles = new Map((await store.pg.sql`SELECT id,name FROM service_roles`).map(row => [row.id, row.name]));
    // How many project tasks each turn of this page dispatched (#56): one grouped read over the turn's own commands.
    const dispatched = new Map<string, number>();
    if (binding && turns.length) {
      const sources = turns.slice(0, 50).map(turn => 'feishu:' + String(turn.source_message));
      for (const row of await store.pg.sql`SELECT source_message,count(*)::int AS n FROM management_commands
        WHERE source_conversation=${String(chat.id)} AND operation='task.create' AND state='succeeded' AND source_message=ANY(${sources}::text[])
        GROUP BY source_message`) dispatched.set(String(row.source_message), Number(row.n));
    }
    const manageable = !!binding && await this.service.serviceBindings.canManage(actor, chat.id);
    const fullBinding = !!binding && (Boolean(options.admin) || manageable || (options.canHistory ?? await this.canAuthorizeHistory(actor, String(chat.id))));
    const name = await this.service.members.namer(chat), senderName = (event: ChannelEvent) => name({ id: event.actor_id, tenant: event.actor_tenant });
    // A personal turn's progress messages and reply are its events, in PostgreSQL.
    const said = new Map(mode === 'management' ? await Promise.all(turns.slice(0, 50).map(async turn => {
      const [messages, outcome] = await Promise.all([this.service.management.stageMessages(String(turn.id)), this.personalProjection(turn)]);
      return [String(turn.id), { messages, ...outcome }] as const;
    })) : []);
    const owner = mode === 'management' ? (await channelGet(store, 'SELECT principal_id FROM channel_personal_owners WHERE chat_id=?', chat.id))?.principal_id ?? '' : '';
    const current = mode === 'management' ? (await channelGet(store, "SELECT conversation_id FROM channel_sessions WHERE connector_id=? AND chat_id=? AND project_id='' AND principal_id=?", chat.connector_id, chat.chat_id,
      owner)) : undefined;
    return traceClean({ conversation_id: chat.id, ...(mode === 'legacy' ? {} : { mode }), current_project: null,
      ...(mode === 'management' ? { management_conversation_id: current?.conversation_id ?? null,
        can_continue: !!(await channelGet(store, 'SELECT 1 FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, actor.principal_id)) }
        : binding ? { binding: fullBinding ? await this.service.serviceBindings.view(binding) : this.service.serviceBindings.summaryView(binding), can_manage: manageable } : {}),
      turns: await Promise.all(turns.slice(0, 50).map(async turn => mode === 'management' ? (async () => {
        const entry = said.get(String(turn.id))!;
        return {
          id: turn.id, source_message: turn.source_message, created_at: turn.created_at,
          state: managementStates[turn.state] ?? turn.state, request: JSON.parse(turn.input).content, messages: entry.messages,
          incoming_messages: await this.service.turnMessages.list(turn.id, senderName),
          error: entry.error, ...(entry.error_detail ? { error_detail: entry.error_detail } : {}),
          reply: entry.reply, role_id: '管理助手',
        };
      })()
        : binding ? { id: turn.id, source_message: turn.source_message, state: turn.state, error: turn.error, ...(turn.error_detail ? { error_detail: turn.error_detail } : {}), created_at: turn.created_at, updated_at: turn.updated_at,
          role_id: turn.service_role_id === groupAssistant ? '群聊助手' : roles.get(turn.service_role_id) ?? '群聊助手', can_stop: manageable && turn.state === 'running',
          ...(dispatched.get('feishu:' + String(turn.source_message)) ? { tasks_dispatched: dispatched.get('feishu:' + String(turn.source_message))! } : {}),
          messages: (await this.service.serviceSessions.messages(turn.id)).map(m => ({ sequence: m.sequence, text: m.text, created_at: m.created_at })),
          incoming_messages: await this.service.turnMessages.list(turn.id, senderName),
          ...((incomingSchedules => incomingSchedules.length ? { incoming_schedules: incomingSchedules } : {})(await this.service.schedules.listMergedForTurn(turn.id))),
          ...serviceReply(store, turn) }
        : { id: turn.id, source_message: turn.source_message, project_id: turn.project_id, role_id: turn.role_id, state: turn.state, error: turn.error,
          created_at: turn.created_at, updated_at: turn.updated_at, reply: turn.reply ? store.secrets.open(turn.reply, 'conversation-reply:' + turn.id).message : null })),
      has_more: turns.length > 50, next_offset: turns.length > 50 ? offset + 50 : null,
      usage: { ...requests, costs, semantics: requests.usage_missing_requests ? 'lower_bound' : requests.unpriced_requests ? 'known usage; cost incomplete' : 'recorded estimates' },
      ...await this.service.ledger.diagnostics(chat.id) });
  }
  async timeline(actor: ActorContext, id: string, url: URL, options: { admin?: boolean } = {}): Promise<Json> {
    const chat = await this.chat(actor, id, options);
    const messages = await this.service.ledger.query(id, { direction: 'older', limit: 50, ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}) });
    // Resolve names only from local records: an exact, still-active identity for this connector, else the member name cache
    // the assistant uses (#458). Reading history makes no profile request.
    const connector = chat.connector_id + ':' + chat.app_id, cached = await this.service.members.namer(chat);
    messages.messages = (messages.messages as Json[]).map(message => {
      const found = this.service.store.directory.identityOf({ provider: String(chat.provider), host: 'open.feishu.cn', connector,
        external_tenant: String(message.sender_tenant), external_actor: String(message.sender_id) });
      const identity = found?.status === 'active' && (found.expires_at === null || found.expires_at > Date.now()) ? found : undefined;
      const name = identity?.display_name && identity.display_name !== message.sender_id ? identity.display_name
        : message.sender_type === 'user' ? cached({ id: String(message.sender_id), tenant: String(message.sender_tenant) }) : undefined;
      return { ...message, ...(name ? { sender_name: name } : {}) };
    });
    const canHistory = options.admin ? true : await this.canAuthorizeHistory(actor, id);
    const conversation = await this.view(actor, chat, pageOffset(url.searchParams.get('turn_offset')), { ...options, canHistory }) as any;
    // Task-result callback turns (#1544) report the outbox of their latest result, which only PostgreSQL holds.
    const resultTurns = conversation.mode === 'service' ? (conversation.turns as Json[]).filter(turn => String(turn.source_message).startsWith('task_result:')).map(turn => String(turn.id)) : [];
    const resultOutboxes = new Map((resultTurns.length ? await channelAll(this.service.store,
      'SELECT DISTINCT ON (turn_id) turn_id,outbox_id FROM channel_task_results WHERE turn_id=ANY(?::text[]) AND outbox_id IS NOT NULL ORDER BY turn_id,id DESC', resultTurns) : [])
      .map(row => [String(row.turn_id), String(row.outbox_id)]));
    // Every turn's delivery receipts in three queries: results and stages by idempotency key, task results by outbox id,
    // and a group turn's progress messages by turn.
    const turns = conversation.turns as Json[], service = conversation.mode === 'service', suffix = service ? ':business-result' : ':result';
    // A personal turn's raw state beside its label, read once for the page.
    const rawStates = new Map(conversation.mode === 'management' && turns.length ? (await this.service.store.pg.sql`SELECT id,state FROM management_messages
      WHERE id=ANY(${turns.map(turn => String(turn.id))}::text[])`).map(row => [String(row.id), String(row.state)]) : []);
    const sourceOf = (turn: Json) => String(turn.source_message).replace(/^feishu:/, '');
    const sequenceOf = (message: string | Json, index: number) => typeof message === 'string' ? index + 1 : Number(message.sequence);
    const keys = turns.flatMap(turn => {
      const source = sourceOf(turn);
      return [
        source + suffix,
        ...(source.startsWith('schedule:') ? ['channel-schedule:' + source.slice('schedule:'.length)] : []),
        ...(source.startsWith('event_sub:') ? ['channel-event-sub:' + source.slice('event_sub:'.length)] : []),
        ...(service ? [] : ((turn.messages ?? []) as (string | Json)[]).map((message, index) => source + ':stage:' + sequenceOf(message, index))),
      ];
    });
    const byKey = new Map((keys.length ? await channelAll(this.service.store, 'SELECT idempotency_key,state,last_error FROM channel_outbox WHERE connector_id=? AND idempotency_key=ANY(?::text[])',
      chat.connector_id, keys) : []).map(row => [String(row.idempotency_key), row]));
    const byId = new Map((resultOutboxes.size ? await channelAll(this.service.store, 'SELECT id,state,last_error FROM channel_outbox WHERE id=ANY(?::text[])', [...resultOutboxes.values()]) : [])
      .map(row => [String(row.id), row]));
    const staged = new Map((service && turns.length ? await channelAll(this.service.store, `SELECT m.turn_id,m.sequence,o.state,o.last_error FROM channel_service_turn_messages m
      JOIN channel_outbox o ON o.id=m.outbox_id WHERE m.turn_id=ANY(?::text[])`, turns.map(turn => String(turn.id))) : []).map(row => [row.turn_id + ':' + row.sequence, row]));
    conversation.turns = turns.map((turn: Json) => {
      const source = sourceOf(turn);
      const delivery = byKey.get(source + suffix)
        ?? (source.startsWith('schedule:') ? byKey.get('channel-schedule:' + source.slice('schedule:'.length)) : undefined)
        ?? (source.startsWith('event_sub:') ? byKey.get('channel-event-sub:' + source.slice('event_sub:'.length)) : undefined)
        ?? (service && source.startsWith('task_result:') ? byId.get(resultOutboxes.get(String(turn.id)) ?? '') : undefined);
      const rawState = rawStates.get(String(turn.id));
      const progress = ((turn.messages ?? []) as (string | Json)[]).map((message, index) => {
        const sequence = sequenceOf(message, index);
        const receipt = service ? staged.get(turn.id + ':' + sequence) : byKey.get(source + ':stage:' + sequence);
        return { sequence, text: typeof message === 'string' ? message : message.text,
          ...(typeof message === 'string' ? {} : { created_at: message.created_at }), delivery: receipt ? { state: receipt.state, error: receipt.last_error } : null };
      });
      return { ...turn, messages: progress, ...(rawState ? { state: rawState, state_label: turn.state } : {}), delivery: delivery ? { state: delivery.state, error: delivery.last_error } : null };
    });
    const activeForWrite = chat.state === 'active' && await this.service.employees.chat(id).then(() => true, () => false);
    const canSync = activeForWrite && canHistory;
    const canManageRetention = platformManager(actor);
    const canViewSchedules = await this.service.schedules.canView(actor, chat);
    const canManageSchedules = activeForWrite && await this.service.schedules.canManage(actor, chat);
    const canViewEventSubscriptions = await this.service.eventSubscriptions.canView(actor, chat);
    const canManageSubscriptions = activeForWrite && await this.service.eventSubscriptions.canManage(actor, chat);
    const owns = chat.chat_type === 'p2p'
      ? !!(await channelGet(this.service.store, 'SELECT 1 FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, actor.principal_id))
      : false;
    const canManage = chat.chat_type === 'p2p' ? owns : Boolean(conversation.can_manage);
    const canStop = chat.chat_type === 'group' && conversation.mode === 'service' ? Boolean(conversation.can_manage) : false;
    const profileData = await this.profile(actor, chat, { owner: owns, canRefreshGroupName: canHistory });
    return {
      ...messages,
      conversation,
      ...(options.admin ? { admin_view: true } : {}),
      chat: {
        id, chat_id: chat.chat_id, connector_id: chat.connector_id, type: chat.chat_type, state: chat.state, revision: chat.revision,
        can_manage: canManage,
        can_stop: canStop,
        can_sync: canSync,
        can_manage_schedules: canManageSchedules,
        can_manage_subscriptions: canManageSubscriptions,
        can_manage_retention: canManageRetention,
        can_view_schedules: canViewSchedules,
        can_view_event_subscriptions: canViewEventSubscriptions,
        ...profileData,
      },
      read_at: Date.now(),
    };
  }
  /** Event metadata is paginated independently of message history, so a long turn cannot silently truncate. */
  async events(actor: ActorContext, chatId: string, turnId: string, after: number, options: { admin?: boolean } = {}): Promise<Json> {
    const chat = await this.chat(actor, chatId, options); pageOffset(after);
    const store = this.service.store, binding = await this.service.serviceBindings.get(chatId);
    if (binding) {
      const turn = (await channelGet(store, 'SELECT * FROM channel_service_turns WHERE id=? AND chat_id=?', turnId, chatId));
      if (!turn) return fail(404, 'channel_turn_not_found');
      // A tool call's duration is its own start and its own result's end, paired by call id (#1313); a call recorded before
      // those columns existed projects duration_ms null, which the console reads as unrecorded rather than as zero.
      const rows = (await channelAll(store, `SELECT e.sequence,e.type,e.name,e.created_at,e.call_id,e.started_at,
        (SELECT MIN(r.ended_at) FROM channel_service_events r WHERE r.turn_id=e.turn_id AND r.call_id=e.call_id
          AND r.ended_at IS NOT NULL AND r.sequence>e.sequence) AS finished_at
        FROM channel_service_events e WHERE e.turn_id=? AND e.sequence>? ORDER BY e.sequence LIMIT 101`, turnId, after));
      const turnError = sanitizeErrorCode(turn.error);
      const turnDetail = sanitizeStepText(store, turn.error_detail);
      const events = rows.slice(0, 100).map(row => ({ sequence: row.sequence, type: row.type, name: row.name, created_at: row.created_at,
        ...(row.call_id ? { call_id: row.call_id } : {}),
        ...(row.type === 'tool_call' ? { duration_ms: row.started_at !== null && row.finished_at !== null ? Number(row.finished_at) - Number(row.started_at) : null } : {}),
        ...(row.type === 'error' && turnError ? { error: turnError } : {}),
        ...(row.type === 'error' && turnDetail ? { detail: turnDetail } : {}) }));
      return { events, has_more: rows.length > 100, next_after: events.at(-1)?.sequence ?? after,
        coverage: rows.length || after ? 'recorded_steps' : 'legacy_steps_unavailable' };
    }
    const sessions = chat.chat_type === 'p2p' ? await this.personalSessions(chat) : [];
    if (!sessions.length) return { events: [], has_more: false, coverage: 'legacy_steps_unavailable' };
    const [message] = await store.pg.sql`SELECT id FROM management_messages WHERE id=${turnId} AND conversation_id=ANY(${sessions}::text[])`;
    if (!message) return fail(404, 'channel_turn_not_found');
    // Publish step names and safe failure metadata, never tool arguments, result bodies or model reasoning.
    const rows = oldRows(await store.pg.sql`SELECT sequence,type,data,created_at FROM management_events WHERE message_id=${turnId} AND sequence>${after}
      AND type IN ('running','model_start','model_request','model_retry','tool_call','tool_result','tool_error','done','error','stopped') ORDER BY sequence LIMIT 101`);
    const page = rows.slice(0, 100).map(row => {
      const data = parseEventData(row.data);
      const step: Json = {
        sequence: row.sequence,
        type: row.type,
        name: typeof data.name === 'string' ? data.name : '',
        created_at: Date.parse(String(row.created_at)),
      };
      if (row.type === 'error' || row.type === 'tool_error' || row.type === 'model_retry') {
        const error = sanitizeErrorCode(data.error);
        const detail = sanitizeStepText(store, data.detail) ?? sanitizeStepText(store, data.notice);
        if (error) step.error = error;
        if (detail) step.detail = detail;
        if (row.type === 'model_retry') {
          if (Number.isSafeInteger(data.retry)) step.retry = data.retry;
          if (Number.isSafeInteger(data.retries)) step.retries = data.retries;
        }
      }
      return step;
    });
    return { events: page, has_more: rows.length > 100, next_after: page.at(-1)?.sequence ?? after, coverage: 'recorded_steps' };
  }
  async tasks(actor: ActorContext, id: string, offset: number, options: { admin?: boolean } = {}): Promise<Json> {
    const chat = await this.chat(actor, id, options); pageOffset(offset);
    const store = this.service.store, binding = await this.service.serviceBindings.get(id);
    const sessions = chat.chat_type === 'p2p' ? await this.personalSessions(chat) : [];
    let rows: Row[] = [];
    if (binding) {
      const links = new Map((await channelAll(store, 'SELECT task_id,source_message FROM channel_service_tasks WHERE chat_id=?', id)).map(row => [String(row.task_id), row.source_message]));
      rows = links.size ? oldRows(await store.pg.sql`SELECT t.* FROM tasks t WHERE t.id=ANY(${[...links.keys()]}) ORDER BY t.created_at DESC,t.id COLLATE "C"`)
        .map(task => ({ ...task, source_message: links.get(String(task.id)) })) : [];
    }
    else if (sessions.length) {
      // The tasks the private chat's commands created, in their old shape, as the group's are.
      const links = new Map<string, unknown>();
      for (const command of await store.pg.sql`SELECT result,source_message FROM management_commands WHERE source_conversation=ANY(${sessions}::text[])
        AND operation='task.create' AND state='succeeded' ORDER BY created_at,id COLLATE "C"`) {
        let task: unknown; try { task = JSON.parse(String(command.result)).id; } catch { continue; }
        if (typeof task === 'string' && !links.has(task)) links.set(task, command.source_message);
      }
      rows = links.size ? oldRows(await store.pg.sql`SELECT t.* FROM tasks t WHERE t.id=ANY(${[...links.keys()]}::text[]) ORDER BY t.created_at DESC,t.id COLLATE "C"`)
        .map(task => ({ ...task, source_message: links.get(String(task.id)) }) as Row) : [];
    }
    const visible = rows.filter(row => { try { authorize(actor, 'tasks.read', { project_id: row.repository_id }); return true; } catch (error) { if (denied(error)) return false; throw error; } });
    const owners = binding ? [binding.id] : sessions;
    const own = owners.length ? oldRows(await store.pg.sql`SELECT * FROM service_role_own_tasks
      WHERE owner_kind=${binding ? 'channel' : 'management'} AND owner_id=ANY(${owners})
      ORDER BY updated_at DESC,seq DESC LIMIT 20`).map(row => {
        const history = store.secrets.open(String(row.history), 'own-task:' + row.id).rounds as { conclusion: string }[];
        return { task_id: row.id, title: row.title, state: row.control ?? row.state, rounds: row.rounds, error: row.error ?? null,
          updated_at: row.updated_at, last_conclusion: (history.at(-1)?.conclusion ?? '').slice(0, 2000) };
      }) : [];
    return traceClean({ tasks: visible.slice(offset, offset + 20).map(t => ({ id: t.id, summary: t.summary, status: t.status,
      project_id: t.repository_id, project_name: store.directory.project(String(t.repository_id))?.full_name,
      source_message: t.source_message, updated_at: t.updated_at })), next_offset: offset + 20 < visible.length ? offset + 20 : null,
      own_tasks: own, own_tasks_limit: 20 });
  }
}
