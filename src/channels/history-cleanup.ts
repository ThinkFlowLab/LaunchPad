import { purgeConversationRows, settleConversationPurge, stripConversationBefore, stripConversationFiles, tombstoneConversation } from '../management/purge.js';
import { cleanRoleConversation } from '../roles/repo/conversations.js';
import { channelAll, channelGet, channelRun, channelTransaction } from './repo.js';
import { fail } from '../core/security.js';
import type { Store } from '../storage/database.js';
import { removeResourceFiles } from './media.js';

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

export async function cleanupChannelHistory(store: Store, id: string, before: number, revision: number): Promise<void> {
  if (!Number.isSafeInteger(before) || before < 0 || before > Date.now()) fail(400, 'channel_retention_invalid');
  // Trajectory and encrypted resource files are removed only after the transaction commits: a later failure rolls the rows
  // back, and files of kept messages/conversations must not disappear with it.
  const removedConversations = new Set<string>();
  const purgedConversations = new Set<string>();
  const strippedConversations = new Map<string, { turns: string[]; resources: string[] }>();
  let removedResources: string[] = [];
  await channelTransaction(store, async () => {
    const chat = await channelGet(store, 'SELECT * FROM channel_chats WHERE id=? AND revision=? FOR UPDATE', id, revision);
    if (!chat) return fail(409, 'channel_revision_conflict');
    removedResources = (await channelAll(store,
      'SELECT r.id FROM channel_resources r JOIN channel_messages m ON m.chat_id=r.chat_id AND m.message_id=r.message_id WHERE m.chat_id=? AND m.created_at<?',
      id, before
    )).map(row => String(row.id));
    await channelRun(store, 'DELETE FROM channel_messages WHERE chat_id=? AND created_at<?', id, before);
    await clearChatTopicSummaries(store, id);
    await channelRun(store, 'UPDATE channel_chats SET retained_after=max(retained_after,?),revision=revision+1,context_revision=context_revision+1 WHERE id=?', before, id);
    // Inbox is an authorization receipt too. Keep trusted source IDs, erase the retained message body.
    const management=new Set<string>(),recent=new Set<string>();
    for (const row of await channelAll(store, 'SELECT * FROM channel_inbox WHERE connector_id=?', chat.connector_id)) {
      const event = store.secrets.open(row.payload, 'channel-event:' + row.id);
      if(event.chat_id === chat.chat_id && event.installation_tenant === chat.installation_tenant && event.app_id === chat.app_id){
        if(row.context_revision!==null&&row.conversation_id){management.add(row.conversation_id);if(Number(event.created_at)>=before)recent.add(row.conversation_id);}
        if(Number(event.created_at)<before)await channelRun(store, 'UPDATE channel_inbox SET payload=? WHERE id=?', store.secrets.seal({ ...event, content: '', raw_content: '', command_text: '', mentions: [] }, 'channel-event:' + row.id), row.id);
      }
    }
    // Personal management context is derived from the same local sources. Keep command audit/receipts. The conversations
    // and the group's role conversation are in PostgreSQL too: their derived content goes in this transaction, by the
    // same purge a conversation's deletion uses (#56), so a clean leaves nothing a deletion would have removed.
    // An inbox row of a group names the group's own conversation, which is not a management conversation: its derived
    // content goes with cleanRoleConversation below.
    for (const conversation of management) {
      if (!(await channelGet(store, 'SELECT 1 FROM management_conversations WHERE id=? AND deleted_at IS NULL', conversation))) continue;
      // A conversation that is still in use after the cutoff is kept, not deleted: a message of it created at or after
      // `before`, or a receipt of this chat that names it and is not older than `before`. Only what it holds from before
      // the cutoff is erased. Its bindings stay, and so do the files of its newer turns; the files of the older ones go
      // after this transaction, the way a deletion removes a conversation's files.
      const used=recent.has(conversation)||(await store.pg.sql`SELECT 1 FROM management_messages WHERE conversation_id=${conversation} AND created_at>=${new Date(before)} LIMIT 1`).length>0;
      if(used){strippedConversations.set(conversation,await stripConversationBefore(store,conversation,before));continue;}
      if (!(await tombstoneConversation(store, conversation))) continue;
      await purgeConversationRows(store, conversation);
      purgedConversations.add(conversation);
    }
    await channelRun(store, "UPDATE channel_service_turns SET reply=NULL,updated_at=CASE WHEN state='running' THEN ? ELSE updated_at END,state=CASE WHEN state='running' THEN 'interrupted' ELSE state END,error=CASE WHEN state='running' THEN 'conversation_history_cleaned' ELSE error END WHERE chat_id=?",Date.now(),id);
    await channelRun(store, 'DELETE FROM channel_service_events WHERE turn_id IN (SELECT id FROM channel_service_turns WHERE chat_id=?)', id);
    await cleanRoleConversation(store, id, Date.now());
    removedConversations.add(id);
    for(const row of await channelAll(store, 'SELECT id,payload,state FROM channel_outbox WHERE connector_id=?',chat.connector_id)){
      const payload=store.secrets.open(row.payload,'channel-outbox:'+row.id) as any;
      if(payload.event?.chat_id===chat.chat_id&&payload.event?.app_id===chat.app_id&&payload.event?.installation_tenant===chat.installation_tenant&&
        (payload.protection?.turn_id||payload.protection?.personal_chat===id||payload.event.created_at<before)){
        payload.event={...payload.event,content:'',raw_content:'',command_text:'',mentions:[]};payload.delivery.content={elements:[{tag:'div',text:{tag:'plain_text',content:'本地保留范围已清理。'}}]};
        payload.delivery.resources=[];
        for(const part of await channelAll(store, 'SELECT part,state FROM channel_outbox_parts WHERE outbox_id=?',row.id))await channelRun(store, 'UPDATE channel_outbox_parts SET payload=?,state=? WHERE outbox_id=? AND part=?',
          store.secrets.seal({},'channel-outbox-part:'+row.id+':'+part.part),part.state==='sent'?'sent':'failed',row.id,part.part);
        await channelRun(store, 'UPDATE channel_outbox SET payload=?,state=?,last_error=? WHERE id=?',store.secrets.seal(payload,'channel-outbox:'+row.id),row.state==='sent'?'sent':'failed','history_cleaned',row.id);
      }
    }
  });
  if (removedResources.length) {
    const removed = removeResourceFiles(store, removedResources);
    if (removed.failed) store.audit('system', 'channel.history_cleanup_failed', id, null);
  }
  // What the management conversations left on disk goes with their rows, and is retried until it does.
  await Promise.all([...purgedConversations].map(conversation => settleConversationPurge(store, conversation)));
  // What the kept conversations held from before the cutoff goes from disk too; a file that cannot be removed is
  // audited through the store's cleanup hook.
  await Promise.all([...strippedConversations].map(([conversation, stripped]) => stripConversationFiles(store, conversation, stripped, before)));
  // A failure here is audited after the rows committed, the same way a project deletion records files it could not remove (#771).
  await Promise.all([...removedConversations].map(async conversation => {
    try { await store.trajectories.remove({ conversation_id: conversation }); }
    catch (error) {
      console.error('[ledger] history cleanup failed for ' + conversation + ':', error);
      store.audit('system', 'channel.history_cleanup_failed', conversation, null);
    }
  }));
}
