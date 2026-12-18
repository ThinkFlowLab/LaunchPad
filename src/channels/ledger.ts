import {purgeConversationRows, settleConversationPurge, stripConversationBefore, stripConversationFiles, tombstoneConversation} from '../management/purge.js';
import {cleanRoleConversation} from '../roles/repo/conversations.js';
import { channelAll, channelGet, channelRun, channelSourcesChanged, channelTransaction, lockChannelKey } from './repo.js';
import { configuredRedactor } from '../core/redaction.js';
import type { Row, Store } from '../storage/database.js';
import { digest, fail, randomId, type Json } from '../core/security.js';
import type { ChannelEvent, StoredMessage } from './types.js';
import { incomingResources, mergeResources, removeResourceFiles, resourceMetadata } from './media.js';


/** Hard-boundary purge of all derived summaries (both legacy rolling and structured topic summaries) for one chat. */
export async function clearChatTopicSummaries(store: Store, chatId: string): Promise<void> {
  await channelRun(store, 'DELETE FROM channel_chat_summaries WHERE chat_id=?', chatId);
  await channelRun(store, 'DELETE FROM channel_topic_summaries WHERE chat_id=?', chatId);
  await channelRun(store, 'DELETE FROM channel_topic_summary_state WHERE chat_id=?', chatId);
}

/** Hard-boundary purge of all derived summaries belonging to a connector's chats. */
export async function clearConnectorTopicSummaries(store: Store, connectorId: string): Promise<void> {
  await channelRun(store, 'DELETE FROM channel_chat_summaries WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)', connectorId);
  await channelRun(store, 'DELETE FROM channel_topic_summaries WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)', connectorId);
  await channelRun(store, 'DELETE FROM channel_topic_summary_state WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)', connectorId);
}

/** Marks only the topic summary shard(s) covering a changed or backfilled message for refresh, leaving other shards intact. */
export async function markTopicSummariesDirty(
  store: Store,
  chatId: string,
  createdAt: number,
  messageId: string,
  reason: 'edited' | 'recalled' | 'backfill',
  now = Date.now(),
): Promise<number> {
  let affected = 0;
  {
    // Match the exact (created_at, message_id) interval used by Phase A refresh and Phase B coverage so a same-millisecond
    // message outside [window_first_message_id, window_last_message_id] falls through to the state dirty range instead of
    // marking a window that cannot include it.
    const windowSubquery = `SELECT DISTINCT window_id FROM channel_topic_summaries
      WHERE chat_id=? AND (
        (window_start_time>0
          AND (window_start_time<? OR (window_start_time=? AND (window_first_message_id='' OR window_first_message_id<=?)))
          AND (window_end_time>? OR (window_end_time=? AND (window_last_message_id='' OR window_last_message_id>=?))))
        OR (window_start_time=0
          AND (start_time<? OR (start_time=? AND (first_message_id='' OR first_message_id<=?)))
          AND (end_time>? OR (end_time=? AND (last_message_id='' OR last_message_id>=?))))
        OR first_message_id=? OR last_message_id=?
        OR window_first_message_id=? OR window_last_message_id=?
      )`;
    const matchArgs = [
      chatId,
      createdAt, createdAt, messageId, createdAt, createdAt, messageId,
      createdAt, createdAt, messageId, createdAt, createdAt, messageId,
      messageId, messageId, messageId, messageId,
    ];
    if (reason === 'recalled') {
      // A recall dirties every shard in the same summarization window so no sibling shard can retain recalled text.
      affected = Number((await channelRun(store,
        `UPDATE channel_topic_summaries
         SET needs_refresh=1, refresh_reason='recalled', dirty_at=max(coalesce(dirty_at, 0) + 1, ?)
         WHERE chat_id=? AND window_id IN (${windowSubquery})`,
        now, chatId, ...matchArgs,
      )).changes);
    } else {
      affected = Number((await channelRun(store,
        `UPDATE channel_topic_summaries
         SET needs_refresh=1,
             refresh_reason=CASE WHEN refresh_reason='recalled' THEN 'recalled' ELSE ? END,
             dirty_at=max(coalesce(dirty_at, 0) + 1, ?)
         WHERE chat_id=? AND window_id IN (${windowSubquery})`,
        reason, now, chatId, ...matchArgs,
      )).changes);
    }
  }
  if ((reason === 'backfill' || reason === 'edited') && affected === 0) {
    await channelRun(store,
      `UPDATE channel_topic_summary_state
       SET dirty_from=CASE WHEN dirty_from IS NULL THEN ? ELSE min(dirty_from, ?) END,
           dirty_to=CASE WHEN dirty_to IS NULL THEN ? ELSE max(dirty_to, ?) END,
           dirty_revision=dirty_revision+1,
           updated_at=?
       WHERE chat_id=? AND (covered_time>? OR (covered_time=? AND covered_message_id>=?))`,
      createdAt, createdAt, createdAt, createdAt, now, chatId, createdAt, createdAt, messageId,
    );
  }
  return affected;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalizeJson(record[key]);
    return sorted;
  }
  return value;
}

function normalizedRawContent(messageType: string, raw: unknown): string {
  const value = String(raw ?? '');
  try {
    let parsed = JSON.parse(value);
    // Feishu live events and history APIs may wrap/unwrap single-locale post payloads identically.
    if (messageType === 'post' && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !Array.isArray((parsed as Record<string, unknown>).content)) {
      const keys = Object.keys(parsed as Record<string, unknown>);
      if (keys.length === 1 && Array.isArray((parsed as Record<string, any>)[keys[0]!]?.content)) {
        parsed = (parsed as Record<string, any>)[keys[0]!];
      }
    }
    return JSON.stringify(canonicalizeJson(parsed));
  } catch {
    return value;
  }
}

function normalizedMentions(value: unknown): string {
  if (!Array.isArray(value) || !value.length) return '[]';
  return JSON.stringify(value.map((m: any) => ({
    key: String(m?.key ?? ''),
    actor_id: String(m?.actor_id ?? ''),
    name: String(m?.name ?? ''),
    is_self: Boolean(m?.is_self),
  })));
}

function visibleContentSame(oldRow: Row, oldPayload: Json, nextData: StoredMessage, nextSensitive: boolean): boolean {
  if (Boolean(oldRow.deleted) !== Boolean(nextData.deleted)) return false;
  if (Boolean(oldRow.sensitive) !== nextSensitive) return false;
  if (String(oldRow.message_type) !== String(nextData.message_type)) return false;
  if (String(oldPayload.content ?? '') !== String(nextData.content ?? '')) return false;
  if (normalizedMentions(oldPayload.mentions) !== normalizedMentions(nextData.mentions)) return false;
  if (normalizedRawContent(String(oldRow.message_type), oldPayload.raw_content) !== normalizedRawContent(String(nextData.message_type), nextData.raw_content)) return false;
  return true;
}

export interface MessageQuery {
  message_id?: string; sender_id?: string; reply_to?: string; thread_id?: string;
  from?: number; to?: number; keyword?: string; cursor?: string; limit?: number;
  direction?: 'older';
}
const sensitive = (message: StoredMessage): boolean =>
  // Self mentions may touch a binding command; inspect the same text that command parsing receives.
  // Only explicit binding-command prefixes are marked sensitive statically here so ordinary messages from bound users
  // or group chats containing hyphenated 8-char codes (e.g. ticket/error codes) are never censored or rejected by
  // currentMessage(); unbound DM bare 8-char binding attempts are marked sensitive explicitly by ChannelService.
  [message.content, message.command_text ?? ''].some(value =>
    /(?:^|\s)(?:\/(?:bind|confirm|reauth)(?:\s|$)|(?:确认绑定|绑定|重新绑定|重新认证)\s+(?:FSB-[A-Z0-9]+|[A-Za-z0-9._~+/-]{16,}|[A-Za-z0-9]{4}[\s\-－—]?[A-Za-z0-9]{4}(?=\s|$)))/i.test(value));

/** Shared local visibility filter for `channel_messages` (scope and authorization fence). */
export function ledgerVisibility(projects?: string[], fence?: string): { sql: string; args: string[] } {
  if (projects === undefined && fence === undefined) return { sql: '', args: [] };
  const denied = projects === undefined ? 'false' : projects.length ? 's.project_id NOT IN (' + projects.map(() => '?').join(',') + ')' : 'true';
  return {
    sql: ` AND NOT EXISTS(SELECT 1 FROM channel_message_scopes s WHERE s.chat_id=channel_messages.chat_id AND s.message_id=channel_messages.message_id AND (${denied}${fence !== undefined ? ' OR (s.fence IS NOT NULL AND s.fence<>?)' : ''}))`,
    args: [...(projects ?? []), ...(fence !== undefined ? [fence] : [])],
  };
}

/** Only local persistence and reads. This repository deliberately has no provider client. */
export class ChannelLedger {
  constructor(readonly store: Store) {}
  /**
   * The chat row of an event, created on its first event, locked for the caller's transaction: events of one chat apply
   * one after another. Two first events of a new chat race on the unique key; the loser updates the winner's row.
   */
  async chat(event: ChannelEvent): Promise<Row> {
    const key = [event.provider, event.app_id, event.installation_tenant, event.chat_id], now = Date.now();
    const find = () => channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=? FOR UPDATE', ...key);
    let existing = await find();
    if (!existing) {
      const [created] = (await channelRun(this.store, `INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,created_at,last_received_at,type_verified)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider,app_id,installation_tenant,chat_id) DO NOTHING RETURNING *`,
        randomId(), ...key, event.chat_type, event.connector_id, now, now, event.kind==='message'?1:0)).rows;
      if (created) { await this.schedule(created, 'chat', event.chat_id); return created; }
      existing = (await find())!;
    }
    // Recall events omit chat_type. Only an authenticated message establishes a private/group audience.
    if(event.kind==='message'&&existing.type_verified&&existing.chat_type!==event.chat_type)fail(403,'channel_chat_type_changed');
    const revive = existing.state === 'connector_deleted';
    if (revive) await channelSourcesChanged(this.store);
    return (await channelRun(this.store, 'UPDATE channel_chats SET connector_id=?,last_received_at=?,chat_type=?,type_verified=?,state=?,context_revision=context_revision+? WHERE id=? RETURNING *',
      event.connector_id, now,
      event.kind==='message'?event.chat_type:existing.chat_type, event.kind==='message'?1:existing.type_verified,
      revive ? 'active' : existing.state, revive ? 1 : 0, existing.id)).rows[0]!;
  }
  /** Applies one inbound event to the ledger in one transaction (a savepoint of the caller's). */
  async accept(event: ChannelEvent): Promise<Row | undefined> {
    if (!event.chat_id || event.kind === 'card') return;
    return channelTransaction(this.store, () => this.apply(event));
  }
  private async apply(event: ChannelEvent): Promise<Row> {
    const chat = await this.chat(event);
    if (event.kind === 'bot_added') {
      await channelRun(this.store, "UPDATE channel_chats SET state='active',revision=revision+1,context_revision=context_revision+1 WHERE id=?", chat.id);
      if (chat.state !== 'active') await channelSourcesChanged(this.store);
      await this.resync(chat.id);
    } else if (event.kind === 'audience_changed') {
      // Roster changes do not erase topic summaries or Pi sessions (#1508); only advance chat revision.
      await channelRun(this.store, 'UPDATE channel_chats SET revision=revision+1 WHERE id=?', chat.id);
    } else if (['bot_removed', 'chat_archived'].includes(event.kind)) {
      await channelRun(this.store, 'UPDATE channel_chats SET state=?,revision=revision+1,context_revision=context_revision+1 WHERE id=?', event.kind === 'chat_archived' ? 'archived' : 'removed', chat.id);
      await channelSourcesChanged(this.store);
      await channelRun(this.store, "UPDATE channel_sync_jobs SET state='paused',lease_token=NULL,lease_until=0,last_error=? WHERE chat_id=?", event.kind, chat.id);
      await clearChatTopicSummaries(this.store, chat.id);
    } else if (event.kind === 'message' || event.kind === 'message_recalled') {
      await this.merge(chat, { message_id: event.message_id, sender_id: event.actor_id, sender_tenant: event.actor_tenant,
        sender_type: event.sender_type ?? 'user', message_type: event.message_type ?? 'text', created_at: event.created_at,
        updated_at: event.updated_at ?? event.created_at, content: event.content, command_text: event.command_text, mentions: event.mentions, raw_content: event.raw_content ?? JSON.stringify({ text: event.content }),
        parent_id: event.parent_id ?? '', root_id: event.root_id ?? '', thread_id: event.thread_id,
        deleted: event.kind === 'message_recalled' || !!event.deleted }, 'live');
    }
    return chat;
  }
  async merge(chat: Row, message: StoredMessage, source: 'live' | 'history'): Promise<boolean> {
    const old = await channelGet(this.store, 'SELECT * FROM channel_messages WHERE chat_id=? AND message_id=? FOR UPDATE', chat.id, message.message_id);
    // Recall is permanent. A delayed page/event must never restore deleted content.
    if (old?.deleted) {
      // A recall may arrive first, without its sender or original timestamp. Late history
      // can fill that metadata, while both the sealed payload and query stay tombstoned.
      if (message.deleted) return false;
      const metadata = { sender_id: old.sender_id || message.sender_id, sender_tenant: old.sender_tenant || message.sender_tenant,
        sender_type: old.sender_id ? old.sender_type : message.sender_type, message_type: old.sender_id ? old.message_type : message.message_type,
        created_at: Math.min(old.created_at, message.created_at), parent_id: old.parent_id || message.parent_id,
        root_id: old.root_id || message.root_id, thread_id: old.thread_id || message.thread_id };
      if (Object.entries(metadata).every(([key, value]) => old[key] === value)) return false;
      const payload = this.store.secrets.open(old.payload, 'channel-message:' + chat.id + ':' + message.message_id);
      await channelRun(this.store, `UPDATE channel_messages SET sender_id=?,sender_tenant=?,sender_type=?,message_type=?,created_at=?,parent_id=?,root_id=?,thread_id=?,payload=? WHERE chat_id=? AND message_id=?`,
        ...Object.values(metadata), this.store.secrets.seal({ ...payload, ...metadata, content: '', command_text: '', raw_content: '', mentions: [], deleted: true }, 'channel-message:' + chat.id + ':' + message.message_id), chat.id, message.message_id);
      await markTopicSummariesDirty(this.store, chat.id, metadata.created_at, message.message_id, 'recalled');
      await channelRun(this.store, 'UPDATE channel_chats SET revision=revision+1 WHERE id=?', chat.id);
      if (metadata.thread_id) await this.schedule(chat, 'thread', metadata.thread_id);
      return true;
    }
    if (message.created_at < chat.retained_after && !message.deleted) return false;
    if (old && !message.deleted && (message.updated_at < old.updated_at || message.updated_at === old.updated_at && (source === 'history' || old.source === 'live'))) return false;
    const data = message.deleted ? { ...message, content: '', command_text: '', raw_content: '', mentions: [] } : { ...message, ...configuredRedactor(this.store).clean({ content:message.content, command_text:message.command_text, raw_content:message.raw_content }) };
    const isSensitive = Boolean(old?.sensitive) || sensitive(data);
    // Feishu history APIs return update_time slightly after create_time (130-200ms text, 2-3s images) for untouched
    // messages (#1508). Compare real visible content before recording a source update or marking summaries dirty.
    if (old && !data.deleted) {
      const oldPayload = this.store.secrets.open(old.payload, 'channel-message:' + chat.id + ':' + message.message_id);
      if (visibleContentSame(old, oldPayload, data, isSensitive)) {
        const nextUpdatedAt = Math.max(data.updated_at, Number(old.updated_at));
        const nextParent = data.parent_id || String(old.parent_id || '');
        const nextRoot = data.root_id || String(old.root_id || '');
        const nextThread = data.thread_id || String(old.thread_id || '');
        const nextSenderId = String(old.sender_id || data.sender_id || '');
        const nextSenderTenant = String(old.sender_tenant || data.sender_tenant || '');
        const nextSenderType = old.sender_id ? String(old.sender_type) : data.sender_type;
        if (nextUpdatedAt !== Number(old.updated_at) || nextParent !== String(old.parent_id) || nextRoot !== String(old.root_id)
          || nextThread !== String(old.thread_id) || nextSenderId !== String(old.sender_id)
          || nextSenderTenant !== String(old.sender_tenant) || nextSenderType !== String(old.sender_type)) {
          const mergedPayload = { ...oldPayload, updated_at: nextUpdatedAt, parent_id: nextParent, root_id: nextRoot, thread_id: nextThread,
            sender_id: nextSenderId, sender_tenant: nextSenderTenant, sender_type: nextSenderType };
          await channelRun(this.store, `UPDATE channel_messages SET sender_id=?,sender_tenant=?,sender_type=?,updated_at=?,observed_at=?,parent_id=?,root_id=?,thread_id=?,payload=? WHERE chat_id=? AND message_id=?`,
            nextSenderId, nextSenderTenant, nextSenderType, nextUpdatedAt, Date.now(), nextParent, nextRoot, nextThread,
            this.store.secrets.seal(mergedPayload, 'channel-message:' + chat.id + ':' + message.message_id), chat.id, message.message_id);
        }
        if (nextThread) await this.schedule(chat, 'thread', nextThread);
        return false;
      }
    }
    const effectiveCreatedAt = old && message.deleted ? Number(old.created_at) : Number(data.created_at);
    const sealed = this.store.secrets.seal(data, 'channel-message:' + chat.id + ':' + message.message_id);
    await channelRun(this.store, `INSERT INTO channel_messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(chat_id,message_id) DO UPDATE SET sender_id=excluded.sender_id,sender_tenant=excluded.sender_tenant,
      sender_type=excluded.sender_type,message_type=excluded.message_type,created_at=excluded.created_at,updated_at=excluded.updated_at,
      observed_at=excluded.observed_at,source=excluded.source,parent_id=excluded.parent_id,root_id=excluded.root_id,
      thread_id=excluded.thread_id,deleted=excluded.deleted,sensitive=excluded.sensitive,payload=excluded.payload`,
      chat.id, data.message_id, old && message.deleted ? old.sender_id : data.sender_id,
      old && message.deleted ? old.sender_tenant : data.sender_tenant, old && message.deleted ? old.sender_type : data.sender_type,
      old && message.deleted ? old.message_type : data.message_type, effectiveCreatedAt,
      Math.max(data.updated_at, old?.updated_at ?? 0), Date.now(), source, data.parent_id || old?.parent_id || '',
      data.root_id || old?.root_id || '', data.thread_id || old?.thread_id || '', Number(data.deleted), Number(isSensitive), sealed);
    await mergeResources(this.store, chat, data, isSensitive);
    if (data.deleted || old) {
      await channelRun(this.store, `INSERT INTO channel_source_updates VALUES(?,?,(SELECT revision+1 FROM channel_chats WHERE id=?),?)
        ON CONFLICT(chat_id,message_id) DO UPDATE SET revision=excluded.revision,observed_at=excluded.observed_at`, chat.id, data.message_id, chat.id, Date.now());
      await markTopicSummariesDirty(this.store, chat.id, effectiveCreatedAt, data.message_id, data.deleted ? 'recalled' : 'edited');
      if (old && Number(old.created_at) !== effectiveCreatedAt) {
        await markTopicSummariesDirty(this.store, chat.id, Number(old.created_at), data.message_id, data.deleted ? 'recalled' : 'edited');
      }
      await channelRun(this.store, 'DELETE FROM channel_chat_summaries WHERE chat_id=?', chat.id);
    } else if (source === 'history') {
      await markTopicSummariesDirty(this.store, chat.id, effectiveCreatedAt, data.message_id, 'backfill');
    }
    await channelRun(this.store, 'UPDATE channel_chats SET revision=revision+1 WHERE id=?', chat.id);
    if (message.thread_id) await this.schedule(chat, 'thread', message.thread_id);
    return true;
  }
  async schedule(chat: Row, type: 'chat' | 'thread', container: string): Promise<void> {
    await channelRun(this.store, `INSERT OR IGNORE INTO channel_sync_jobs(id,chat_id,container_type,container_id,state,start_time,end_time,updated_at)
      VALUES(?,?,?,?,'pending',0,?,?)`, randomId(), chat.id, type, container, Math.ceil(Date.now() / 1000), Date.now());
  }
  /**
   * Explicit resync/reconnect work is separate from searches, and never resets an unfinished page cursor. A job that has
   * no cursor yet starts again with the window of the request, even while its first page is being fetched: that page was
   * asked for before the request, and taking over the lease keeps it from being committed as if it covered the request.
   */
  async resync(id: string, full = false): Promise<void> {
    const chat = await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'", id);
    if (!chat) return fail(409, 'channel_chat_inactive');
    await channelTransaction(this.store, async () => {
      await this.schedule(chat, 'chat', chat.chat_id);
      for (const job of await channelAll(this.store, "SELECT * FROM channel_sync_jobs WHERE chat_id=? AND (state IN ('complete','blocked','paused') OR page_token='') FOR UPDATE", id)) {
        await channelRun(this.store, `UPDATE channel_sync_jobs SET state='pending',page_token='',start_time=?,end_time=?,generation=generation+1,
          pages=0,messages=0,attempts=0,next_attempt=0,last_error=NULL,lease_token=NULL,lease_until=0,updated_at=? WHERE id=?`,
          full || job.state !== 'complete' || job.container_type === 'thread' ? 0 : Math.max(0, job.covered_until - 60), Math.ceil(Date.now() / 1000), Date.now(), job.id);
      }
    });
  }
  /**
   * Catch-up for events the live connection lost (#1399): the chat's finished job syncs again from just before the end it
   * covered, and so does each finished thread with a message since `since` (threads have no time bounds). Jobs still running,
   * blocked or paused are left alone, so a permanent history error is not retried on every catch-up.
   */
  async catchUp(id: string, since: number): Promise<void> {
    const chat = await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'", id);
    if (!chat) return;
    await channelTransaction(this.store, async () => {
      await this.schedule(chat, 'chat', chat.chat_id);
      const jobs = await channelAll(this.store, `SELECT * FROM channel_sync_jobs WHERE chat_id=? AND state='complete' AND (container_type='chat' OR container_id IN
        (SELECT thread_id FROM channel_messages WHERE chat_id=? AND thread_id<>'' AND created_at>=?))`, id, id, since);
      for (const job of jobs) await channelRun(this.store, `UPDATE channel_sync_jobs SET state='pending',page_token='',start_time=?,end_time=?,generation=generation+1,
        pages=0,messages=0,attempts=0,next_attempt=0,last_error=NULL,lease_token=NULL,lease_until=0,updated_at=? WHERE id=?`,
        job.container_type === 'chat' ? Math.max(0, job.covered_until - 60) : 0, Math.ceil(Date.now() / 1000), Date.now(), job.id);
    });
  }
  async diagnostics(id: string): Promise<Json> {
    // One round trip: the chat with its connector, then its jobs with their completed ranges.
    const chat = await channelGet(this.store, `SELECT h.*,c.enabled AS connector_enabled,c.app_id AS connector_app_id,c.installation_tenant AS connector_tenant
      FROM channel_chats h LEFT JOIN channel_connectors c ON c.id=h.connector_id WHERE h.id=?`, id);
    if (!chat) return fail(404, 'channel_chat_not_found');
    const jobs = await channelAll(this.store, `SELECT j.*,(SELECT coalesce(json_agg(json_build_object('start_time',r.start_time,'end_time',r.end_time) ORDER BY r.generation),'[]')
      FROM channel_sync_ranges r WHERE r.job_id=j.id) AS ranges FROM channel_sync_jobs j WHERE j.chat_id=? ORDER BY j.container_type,j.container_id`, id);
    const complete = jobs.length > 0 && jobs.every(j => j.state === 'complete');
    const connector = chat.connector_enabled === null ? undefined : { enabled: chat.connector_enabled, app_id: chat.connector_app_id, installation_tenant: chat.connector_tenant };
    const active = connector?.enabled && connector.app_id === chat.app_id && connector.installation_tenant === chat.installation_tenant;
    return { sync_state: chat.state !== 'active' ? chat.state : !active ? 'paused' : complete ? 'visible_range_complete' : jobs.some(j => j.state === 'blocked') ? 'blocked' : 'syncing',
      coverage: jobs.map(j => ({ container_type: j.container_type, container_id: j.container_id, state: j.state,
        from: j.start_time, to: j.covered_until, requested_to: j.end_time, pages: j.pages, messages: j.messages,
        next_attempt: j.next_attempt, last_error: j.last_error, lease_until: j.lease_until,
        completed_ranges: JSON.parse(String(j.ranges)) })),
      gaps: [...jobs.filter(j => j.state !== 'complete').map(j => ({ container_id: j.container_id, reason: j.last_error ?? 'sync_pending' })),
        { reason: 'platform_visibility_not_verified' }, { reason: 'message_edit_event_unavailable' },
        ...(jobs.some(j => j.container_type === 'thread') ? [{ reason: 'thread_time_boundary_unsupported' }] : []),
        ...(chat.retained_after ? [{ reason: 'retention', before: chat.retained_after }] : [])],
      retention: { days: chat.retention_days, policy: chat.retention_days === null ? 'hold_until_explicit_cleanup' : 'configured', retained_after: chat.retained_after } };
  }
  async retain(id: string, days: number | null, revision: number): Promise<Json> {
    if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > 3650)) fail(400, 'channel_retention_invalid');
    if (!(await channelRun(this.store, 'UPDATE channel_chats SET retention_days=?,revision=revision+1 WHERE id=? AND revision=?', days, id, revision)).changes) fail(409, 'channel_revision_conflict');
    return await this.diagnostics(id);
  }
  /** Refuses before changing anything; settles once the removed conversations' files are gone. */
  async cleanup(id: string, before: number, revision: number): Promise<void> {
    if (!Number.isSafeInteger(before) || before < 0 || before > Date.now()) fail(400, 'channel_retention_invalid');
    // Trajectory and encrypted resource files are removed only after the transaction commits: a later failure rolls the rows
    // back, and files of kept messages/conversations must not disappear with it.
    const removedConversations = new Set<string>();
    const purgedConversations = new Set<string>();
    const strippedConversations = new Map<string, string[]>();
    let removedResources: string[] = [];
    await channelTransaction(this.store, async () => {
      const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=? AND revision=? FOR UPDATE', id, revision);
      if (!chat) return fail(409, 'channel_revision_conflict');
      removedResources = (await channelAll(this.store,
        'SELECT r.id FROM channel_resources r JOIN channel_messages m ON m.chat_id=r.chat_id AND m.message_id=r.message_id WHERE m.chat_id=? AND m.created_at<?',
        id, before
      )).map(row => String(row.id));
      await channelRun(this.store, 'DELETE FROM channel_messages WHERE chat_id=? AND created_at<?', id, before);
      await clearChatTopicSummaries(this.store, id);
      await channelRun(this.store, 'UPDATE channel_chats SET retained_after=max(retained_after,?),revision=revision+1,context_revision=context_revision+1 WHERE id=?', before, id);
      // Inbox is an authorization receipt too. Keep trusted source IDs, erase the retained message body.
      const management=new Set<string>(),recent=new Set<string>();
      for (const row of await channelAll(this.store, 'SELECT * FROM channel_inbox WHERE connector_id=?', chat.connector_id)) {
        const event = this.store.secrets.open(row.payload, 'channel-event:' + row.id);
        if(event.chat_id === chat.chat_id && event.installation_tenant === chat.installation_tenant && event.app_id === chat.app_id){
          if(row.context_revision!==null&&row.conversation_id){management.add(row.conversation_id);if(Number(event.created_at)>=before)recent.add(row.conversation_id);}
          if(Number(event.created_at)<before)await channelRun(this.store, 'UPDATE channel_inbox SET payload=? WHERE id=?', this.store.secrets.seal({ ...event, content: '', raw_content: '', command_text: '', mentions: [] }, 'channel-event:' + row.id), row.id);
        }
      }
      // Personal management context is derived from the same local sources. Keep command audit/receipts. The conversations
      // and the group's role conversation are in PostgreSQL too: their derived content goes in this transaction, by the
      // same purge a conversation's deletion uses (#56), so a clean leaves nothing a deletion would have removed.
      // An inbox row of a group names the group's own conversation, which is not a management conversation: its derived
      // content goes with cleanRoleConversation below.
      for (const conversation of management) {
        if (!(await channelGet(this.store, 'SELECT 1 FROM management_conversations WHERE id=? AND deleted_at IS NULL', conversation))) continue;
        // A conversation that is still in use after the cutoff is kept, not deleted: a message of it created at or after
        // `before`, or a receipt of this chat that names it and is not older than `before`. Only what it holds from before
        // the cutoff is erased. Its bindings stay, and so do the files of its newer turns; the files of the older ones go
        // after this transaction, the way a deletion removes a conversation's files.
        const used=recent.has(conversation)||(await this.store.pg.sql`SELECT 1 FROM management_messages WHERE conversation_id=${conversation} AND created_at>=${new Date(before)} LIMIT 1`).length>0;
        if(used){strippedConversations.set(conversation,await stripConversationBefore(this.store,conversation,before));continue;}
        if (!(await tombstoneConversation(this.store, conversation))) continue;
        await purgeConversationRows(this.store, conversation);
        purgedConversations.add(conversation);
      }
      await channelRun(this.store, "UPDATE channel_service_turns SET reply=NULL,updated_at=CASE WHEN state='running' THEN ? ELSE updated_at END,state=CASE WHEN state='running' THEN 'interrupted' ELSE state END,error=CASE WHEN state='running' THEN 'conversation_history_cleaned' ELSE error END WHERE chat_id=?",Date.now(),id);
      await channelRun(this.store, 'DELETE FROM channel_service_events WHERE turn_id IN (SELECT id FROM channel_service_turns WHERE chat_id=?)', id);
      await cleanRoleConversation(this.store, id, Date.now());
      removedConversations.add(id);
      for(const row of await channelAll(this.store, 'SELECT id,payload,state FROM channel_outbox WHERE connector_id=?',chat.connector_id)){
        const payload=this.store.secrets.open(row.payload,'channel-outbox:'+row.id) as any;
        if(payload.event?.chat_id===chat.chat_id&&payload.event?.app_id===chat.app_id&&payload.event?.installation_tenant===chat.installation_tenant&&
          (payload.protection?.turn_id||payload.protection?.personal_chat===id||payload.event.created_at<before)){
          payload.event={...payload.event,content:'',raw_content:'',command_text:'',mentions:[]};payload.delivery.content={elements:[{tag:'div',text:{tag:'plain_text',content:'本地保留范围已清理。'}}]};
          payload.delivery.resources=[];
          for(const part of await channelAll(this.store, 'SELECT part,state FROM channel_outbox_parts WHERE outbox_id=?',row.id))await channelRun(this.store, 'UPDATE channel_outbox_parts SET payload=?,state=? WHERE outbox_id=? AND part=?',
            this.store.secrets.seal({},'channel-outbox-part:'+row.id+':'+part.part),part.state==='sent'?'sent':'failed',row.id,part.part);
          await channelRun(this.store, 'UPDATE channel_outbox SET payload=?,state=?,last_error=? WHERE id=?',this.store.secrets.seal(payload,'channel-outbox:'+row.id),row.state==='sent'?'sent':'failed','history_cleaned',row.id);
        }
      }
    });
    if (removedResources.length) {
      const removed = removeResourceFiles(this.store, removedResources);
      if (removed.failed) this.store.audit('system', 'channel.history_cleanup_failed', id, null);
    }
    // What the management conversations left on disk goes with their rows, and is retried until it does.
    await Promise.all([...purgedConversations].map(conversation => settleConversationPurge(this.store, conversation)));
    // What the kept conversations held from before the cutoff goes from disk too; a file that cannot be removed is
    // audited through the store's cleanup hook.
    await Promise.all([...strippedConversations].map(([conversation, turns]) => stripConversationFiles(this.store, conversation, turns, before)));
    // A failure here is audited after the rows committed, the same way a project deletion records files it could not remove (#771).
    await Promise.all([...removedConversations].map(async conversation => {
      try { await this.store.trajectories.remove({ conversation_id: conversation }); }
      catch (error) {
        console.error('[ledger] history cleanup failed for ' + conversation + ':', error);
        this.store.audit('system', 'channel.history_cleanup_failed', conversation, null);
      }
    }));
  }
  /** Views of `rows`, with the incoming resources of every visible one read in one query. */
  private async views(rows:Row[]):Promise<Json[]> {
    const visible=rows.filter(row=>!row.deleted&&!row.sensitive), byMessage=new Map<string,Row[]>();
    if(visible.length)for(const resource of await channelAll(this.store,`SELECT * FROM channel_resources WHERE (chat_id,message_id) IN
      (SELECT * FROM unnest(?::text[],?::text[])) AND kind='incoming' ORDER BY id`,visible.map(row=>String(row.chat_id)),visible.map(row=>String(row.message_id)))){
      const key=resource.chat_id+'\0'+resource.message_id;
      byMessage.set(key,[...byMessage.get(key)??[],resource]);
    }
    return rows.map(row=>this.view(row,byMessage.get(row.chat_id+'\0'+row.message_id)??[]));
  }
  private view(row:Row,resources:Row[]):Json {
    const payload=this.store.secrets.open(row.payload,'channel-message:'+row.chat_id+':'+row.message_id);
    return {message_id:row.message_id,sender_id:row.sender_id,sender_tenant:row.sender_tenant,sender_type:row.sender_type,message_type:row.message_type,
      created_at:row.created_at,updated_at:row.updated_at,parent_id:row.parent_id,root_id:row.root_id,thread_id:row.thread_id,deleted:!!row.deleted,sensitive:!!row.sensitive,
      content:row.deleted?'[消息已撤回]':row.sensitive?'[敏感消息已隐藏]':String(payload.content),
      ...(!row.deleted&&!row.sensitive&&Array.isArray(payload.mentions)&&payload.mentions.length?{mentions:payload.mentions}:{}),
      resources:row.deleted||row.sensitive?null:this.resources(row,payload,resources),resource_state:row.message_type==='text'?'text':'scoped_resources'};
  }
  /**
   * A visible message's incoming resources. Older ledgers kept authenticated raw references only: an authorized read
   * materializes their rows in the background and lists them as the pending rows it writes.
   */
  private resources(row:Row,payload:Json,rows:Row[]):Json[] {
    const wanted=incomingResources(String(row.chat_id),{message_id:String(row.message_id),message_type:String(payload.message_type??row.message_type),raw_content:payload.raw_content as string});
    const known=new Map(rows.map(resource=>[String(resource.id),resource]));
    if(wanted.length===rows.length&&wanted.every(({id})=>known.has(id)))return rows.map(resource=>resourceMetadata(this.store,resource));
    mergeResources(this.store,{id:row.chat_id},payload as unknown as StoredMessage,false)
      .catch(error=>console.error('[ledger] materializing resources failed for '+row.chat_id+':'+row.message_id+':',error));
    return wanted.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0).map(({id,ref})=>known.has(id)?resourceMetadata(this.store,known.get(id)!)
      :{resource_id:id,message_id:row.message_id,name:ref.name,mime:null,size:null,state:'pending',kind:'incoming'});
  }
  async sourceVersion(id: string): Promise<number> {
    return Number((await channelGet(this.store, 'SELECT coalesce(max(revision),0) revision FROM channel_source_updates WHERE chat_id=?', id))!.revision);
  }
  /** Changes carry current local projections only, never a second copy of the superseded body. */
  async sourceUpdates(id: string, projects?: string[], fence?: string): Promise<Json> {
    const visible = this.visibility(projects, fence);
    const revision = await this.sourceVersion(id), rows = await channelAll(this.store, `SELECT channel_messages.* FROM channel_messages JOIN channel_source_updates u USING(chat_id,message_id)
        WHERE chat_id=?${visible.sql} ORDER BY u.revision DESC LIMIT 40`, id, ...visible.args), views = await this.views(rows);
    return { revision, notice: 'Messages listed here were recalled or edited. Do not quote or rely on their previous content. Recheck facts and existing write receipts before acting; never repeat a write because context was refreshed.',
      messages: rows.map((row, i) => {
          const message = views[i]!, content = String(message.content ?? '');
          return { ...message, content: content.slice(0, 3000), truncated: content.length > 3000,
            ...(content.length > 3000 ? { notice: 'Read the current full message with read_message_text.' } : {}), change: row.deleted ? 'recalled' : 'edited' };
        }) };
  }
  /** Incremental source updates strictly newer than `afterRevision`, ordered chronologically for Pi session injection (#1508). */
  async sourceUpdatesSince(id: string, afterRevision: number, projects?: string[], fence?: string, limit = 40): Promise<{
    revision: number;
    through_revision: number;
    has_more: boolean;
    notice: string;
    messages: Json[];
  }> {
    const visible = this.visibility(projects, fence);
    const currentRevision = await this.sourceVersion(id);
    const rows = (await channelAll(this.store,
      `SELECT channel_messages.*, u.revision AS update_revision
       FROM channel_messages JOIN channel_source_updates u USING(chat_id,message_id)
       WHERE chat_id=? AND u.revision>?${visible.sql}
       ORDER BY u.revision ASC LIMIT ?`,
      id, afterRevision, ...visible.args, limit + 1,
    ));
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit), views = await this.views(slice);
    const throughRevision = hasMore
      ? Number(slice.at(-1)!.update_revision)
      : Math.max(afterRevision, currentRevision);
    return {
      revision: currentRevision,
      through_revision: throughRevision,
      has_more: hasMore,
      notice: 'Messages listed here were recalled or edited since your last turn. Do not quote or rely on their previous content. Recheck facts and existing write receipts before acting.',
      messages: slice.map((row, i) => {
        const message = views[i]!, content = String(message.content ?? '');
        return {
          ...message,
          content: content.slice(0, 3000),
          truncated: content.length > 3000,
          ...(content.length > 3000 ? { notice: 'Read the current full message with read_conversation_message.' } : {}),
          change: row.deleted ? 'recalled' : 'edited',
          update_revision: Number(row.update_revision),
        };
      }),
    };
  }
  private visibility(projects?:string[],fence?:string):{sql:string;args:string[]} {
    return ledgerVisibility(projects, fence);
  }
  async query(id: string, query: MessageQuery = {}, projects?:string[],fence?:string): Promise<Json> {
    const diagnostics = await this.diagnostics(id), limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || [query.from, query.to].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0)) ||
      query.keyword !== undefined && (typeof query.keyword !== 'string' || query.keyword.length > 200) || query.from !== undefined && query.to !== undefined && query.from > query.to) fail(400, 'invalid_pagination');
    if (query.direction !== undefined && query.direction !== 'older') fail(400, 'invalid_pagination');
    const descending = query.direction === 'older', comparison = descending ? '<' : '>', order = descending ? 'DESC' : 'ASC';
    let after = descending ? Number.MAX_SAFE_INTEGER : -1, afterId = '';
    if (query.cursor) {
      try {
        const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
        if (!Number.isSafeInteger(cursor.time) || cursor.time < 0 || typeof cursor.id !== 'string' || cursor.scope !== digest(JSON.stringify({ id, ...query, cursor: undefined, limit: undefined,projects,fence }))) throw new Error();
        after = cursor.time; afterId = cursor.id;
      } catch { fail(400, 'invalid_pagination'); }
    }
    const args: (string | number)[] = [id], conditions = ['chat_id=?'];
    for (const key of ['message_id', 'sender_id', 'thread_id'] as const) if (query[key] !== undefined) { conditions.push(key + '=?'); args.push(query[key]!); }
    if (query.reply_to !== undefined) { conditions.push('(parent_id=? OR root_id=?)'); args.push(query.reply_to, query.reply_to); }
    if (query.from !== undefined) { conditions.push('created_at>=?'); args.push(query.from); }
    if (query.to !== undefined) { conditions.push('created_at<=?'); args.push(query.to); }
    const visible=this.visibility(projects,fence);
    const messages: Json[] = [];
    let scanTime = after, scanId = afterId, exhausted = false;
    // Sealed text is searched in bounded batches; plaintext is never duplicated into a SQL index.
    while (messages.length <= limit) {
      const batch = (await channelAll(this.store, `SELECT * FROM channel_messages WHERE ${conditions.join(' AND ')}${visible.sql} AND
        (created_at${comparison}? OR (created_at=? AND message_id${comparison}?)) ORDER BY created_at ${order},message_id ${order} LIMIT 200`, ...args,...visible.args, scanTime, scanTime, scanId));
      if (!batch.length) { exhausted = true; break; }
      const views = await this.views(batch);
      for (const [i, row] of batch.entries()) {
        scanTime = row.created_at; scanId = row.message_id;
        const message=views[i]!,content=String(message.content);
        if (query.keyword && (row.sensitive || row.deleted || !content.toLocaleLowerCase().includes(query.keyword.toLocaleLowerCase()))) continue;
        messages.push(message);
        if (messages.length > limit) break;
      }
      if (messages.length > limit) break;
      if (batch.length < 200) { exhausted = true; break; }
    }
    const more = !exhausted && messages.length > limit, items = messages.slice(0, limit), last = items.at(-1);
    const cursor = more && last ? Buffer.from(JSON.stringify({ time: last.created_at, id: last.message_id,
      scope: digest(JSON.stringify({ id, ...query, cursor: undefined, limit: undefined,projects,fence })) })).toString('base64url') : null;
    return { chat_id: id, messages: items, next_cursor: cursor, has_more: more, ...diagnostics };
  }
  /** Bounded prompt windows and compaction use the same sealed local records as searches. */
  async recent(id: string, limit = 40, projects?:string[],fence?:string,excludePending=false): Promise<Json[]> {
    const visible=this.visibility(projects,fence);
    return this.views((await channelAll(this.store, `SELECT * FROM channel_messages WHERE chat_id=?${visible.sql}${excludePending?this.pendingFilter():''} ORDER BY created_at DESC,message_id DESC LIMIT ?`,id,...visible.args,limit)).reverse());
  }
  private pendingFilter():string {
    return ` AND NOT EXISTS(SELECT 1 FROM channel_inbox i WHERE i.chat_ref=channel_messages.chat_id AND i.dedup_key='message:'||channel_messages.message_id AND i.state IN ('queued','merged'))`;
  }
  async before(id: string, boundary: Json, after?: Json, projects?:string[],fence?:string,excludePending=false): Promise<Json[]> {
    const visible=this.visibility(projects,fence);
    return this.views(await channelAll(this.store, `SELECT * FROM channel_messages WHERE chat_id=?${visible.sql}${excludePending?this.pendingFilter():''} AND (created_at<? OR (created_at=? AND message_id<?))
      AND (created_at>? OR (created_at=? AND message_id>?)) ORDER BY created_at,message_id LIMIT 100`, id,
      ...visible.args,
      Number(boundary.created_at), Number(boundary.created_at), String(boundary.message_id), Number(after?.created_at??-1),Number(after?.created_at??-1),String(after?.message_id??'')));
  }
  /** Chronological visible messages strictly after `(created_at, message_id)` for incremental Pi session feeding (#1508).
   * When more than `limit` messages arrived since the cursor, returns the newest `limit` messages in chronological order
   * along with the exact `omitted` count so the assistant always sees the latest context leading up to the current turn. */
  async after(
    id: string,
    cursor: { created_at: number; message_id: string },
    projects?: string[],
    fence?: string,
    excludePending = false,
    limit = 120,
  ): Promise<{ messages: Json[]; omitted: number }> {
    const visible = this.visibility(projects, fence);
    const pending = excludePending ? this.pendingFilter() : '';
    const where = `chat_id=?${visible.sql}${pending} AND (created_at>? OR (created_at=? AND message_id>?))`;
    const args = [id, ...visible.args, cursor.created_at, cursor.created_at, cursor.message_id];
    const rows = (await channelAll(this.store,
      `SELECT * FROM channel_messages WHERE ${where} ORDER BY created_at DESC, message_id DESC LIMIT ?`,
      ...args, limit + 1,
    ));
    if (rows.length <= limit) {
      return { messages: await this.views(rows.reverse()), omitted: 0 };
    }
    const total = Number((await channelGet(this.store, `SELECT count(*) AS n FROM channel_messages WHERE ${where}`, ...args))?.n ?? rows.length);
    return {
      messages: await this.views(rows.slice(0, limit).reverse()),
      omitted: Math.max(1, total - limit),
    };
  }
  /** Non-deleted, non-sensitive visible messages strictly after `(created_at, message_id)` for topic summarization. */
  async visibleAfter(
    id: string,
    cursor: { created_at: number; message_id: string },
    projects?: string[],
    fence?: string,
    limit = 200,
  ): Promise<Json[]> {
    const visible = this.visibility(projects, fence);
    return this.views(await channelAll(this.store,
      `SELECT * FROM channel_messages
       WHERE chat_id=? AND deleted=0 AND sensitive=0${visible.sql}
         AND (created_at>? OR (created_at=? AND message_id>?))
       ORDER BY created_at ASC, message_id ASC LIMIT ?`,
      id, ...visible.args, cursor.created_at, cursor.created_at, cursor.message_id, limit,
    ));
  }
  /** `visibleAfter` as PostgreSQL rows (message ids and times, no views), for a check inside a writer's transaction. */
  async liveAfter(id: string, cursor: { created_at: number; message_id: string }, projects?: string[], fence?: string, limit = 200): Promise<Row[]> {
    const visible = this.visibility(projects, fence);
    return channelAll(this.store, `SELECT chat_id,message_id,created_at FROM channel_messages WHERE chat_id=? AND deleted=0 AND sensitive=0${visible.sql}
      AND (created_at>? OR (created_at=? AND message_id>?)) ORDER BY created_at ASC, message_id ASC LIMIT ?`,
      id, ...visible.args, cursor.created_at, cursor.created_at, cursor.message_id, limit);
  }
  /** `visibleInWindow` as PostgreSQL rows, for a check inside a writer's transaction. */
  async liveInWindow(id: string, bounds: { fromTime: number; toTime: number; fromMessageId?: string; toMessageId?: string }, projects?: string[], fence?: string, limit = 400): Promise<Row[]> {
    const visible = this.visibility(projects, fence), window = this.windowSql(bounds);
    return channelAll(this.store, `SELECT chat_id,message_id,created_at FROM channel_messages WHERE chat_id=? AND deleted=0 AND sensitive=0${visible.sql}
      AND ${window.sql} ORDER BY created_at ASC, message_id ASC LIMIT ?`, id, ...visible.args, ...window.args, limit);
  }
  private windowSql(bounds: { fromTime: number; toTime: number; fromMessageId?: string; toMessageId?: string }): { sql: string; args: (string | number)[] } {
    const lower = bounds.fromMessageId ? { sql: '(created_at>? OR (created_at=? AND message_id>=?))', args: [bounds.fromTime, bounds.fromTime, bounds.fromMessageId] }
      : { sql: 'created_at>=?', args: [bounds.fromTime] };
    const upper = bounds.toMessageId ? { sql: '(created_at<? OR (created_at=? AND message_id<=?))', args: [bounds.toTime, bounds.toTime, bounds.toMessageId] }
      : { sql: 'created_at<=?', args: [bounds.toTime] };
    return { sql: lower.sql + ' AND ' + upper.sql, args: [...lower.args, ...upper.args] };
  }
  /** Non-deleted, non-sensitive visible messages inside an inclusive window for dirty-shard refresh or backfill catch-up. */
  async visibleInWindow(
    id: string,
    bounds: { fromTime: number; toTime: number; fromMessageId?: string; toMessageId?: string },
    projects?: string[],
    fence?: string,
    limit = 400,
  ): Promise<Json[]> {
    const visible = this.visibility(projects, fence);
    const lowerSql = bounds.fromMessageId
      ? '(created_at>? OR (created_at=? AND message_id>=?))'
      : 'created_at>=?';
    const lowerArgs = bounds.fromMessageId
      ? [bounds.fromTime, bounds.fromTime, bounds.fromMessageId]
      : [bounds.fromTime];
    const upperSql = bounds.toMessageId
      ? '(created_at<? OR (created_at=? AND message_id<=?))'
      : 'created_at<=?';
    const upperArgs = bounds.toMessageId
      ? [bounds.toTime, bounds.toTime, bounds.toMessageId]
      : [bounds.toTime];
    return this.views(await channelAll(this.store,
      `SELECT * FROM channel_messages
       WHERE chat_id=? AND deleted=0 AND sensitive=0${visible.sql}
         AND ${lowerSql} AND ${upperSql}
       ORDER BY created_at ASC, message_id ASC LIMIT ?`,
      id, ...visible.args, ...lowerArgs, ...upperArgs, limit,
    ));
  }
}
