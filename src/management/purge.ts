import type { Store } from '../storage/database.js';
import { changedModelRequests } from '../models/repo.js';
import { removeFeedbackFile } from '../feedback/storage.js';
import { managementTurnStates, messagesChanged } from './repo.js';
import { removeResourceFiles } from './resources.js';

// What a conversation's deletion removes, in one place, used by every entry point that deletes a management
// conversation: the console's DELETE (#56) and a channel history clean (src/channels/history-cleanup.ts). Both remove the same
// derived content, so neither can leave behind what the other took away.
//
// The rows go in the caller's transaction; what a row points at on disk (trajectory files, tool result files, feedback
// payloads) goes after it commits, recorded in management_conversation_purges and retried by the recovery that runs at
// the next start and every five minutes (src/main.ts) until it is done. The job that removes the files runs the rows
// once more and is done only when nothing of the conversation is left, so a writer that outlived the purge cannot keep
// content behind.

// The conversations this process deleted. A turn that is running checks synchronously whether its conversation is still
// there; the database answer comes with its next guard, this one answers at once. It holds the most recent ids only: a
// turn outlives its deletion by minutes, so an id older than the last few thousand is no longer being checked, and the
// database still answers for it.
const deletedConversations = new Set<string>();
const DELETED_CONVERSATIONS_KEPT = 5000;
/** Whether this process deleted the conversation; the synchronous liveness checks of a running turn read it. */
export function conversationDeleted(id: string): boolean { return deletedConversations.has(id); }
function rememberDeletedConversation(id: string): void {
  // A Set keeps insertion order, so re-adding an id moves it to the end and the first key is the oldest one.
  deletedConversations.delete(id); deletedConversations.add(id);
  while (deletedConversations.size > DELETED_CONVERSATIONS_KEPT) {
    const oldest = deletedConversations.values().next().value;
    if (oldest === undefined) break;
    deletedConversations.delete(oldest);
  }
}

/** What a purge of one conversation found, for the caller that removes its files afterwards. */
export interface ConversationPurgeFacts {
  conversation_id: string;
  /** The conversation's message ids, read before the rows that refer to them go. */
  messages: string[];
  /** Feedback entries of the conversation, whose payload files are removed after the rows commit. */
  feedback: string[];
  /** Console image attachments of the conversation, whose sealed files are removed after the rows commit (#56). */
  resources: string[];
}

interface PurgeStep {
  /** The table this step writes, for the reader of this manifest and of a failing statement. */
  table: string;
  /** What it does to the rows a conversation owns. */
  run: (store: Store, facts: ConversationPurgeFacts) => Promise<void>;
}

/**
 * Every table a management conversation's derived content lives in, in the order the rows have to go. A table added
 * here is removed by both entry points at once; nothing else in the control plane deletes these rows.
 */
export const conversationPurgeManifest: readonly PurgeStep[] = [
  // Before the messages: a bound resource points at the message it was sent with.
  { table: 'management_resources', run: async (store, facts) => {
    facts.resources = (await store.pg.sql`DELETE FROM management_resources WHERE conversation_id=${facts.conversation_id} RETURNING id`).map(row => String(row.id));
  } },
  { table: 'management_events', run: async (store, { messages }) => {
    if (messages.length) await store.pg.sql`DELETE FROM management_events WHERE message_id=ANY(${messages}::text[])`;
  } },
  { table: 'management_messages', run: async (store, { conversation_id }) => {
    await store.pg.sql`DELETE FROM management_messages WHERE conversation_id=${conversation_id}`;
  } },
  { table: 'personal_executor_tool_calls', run: async (store, { messages }) => {
    if (messages.length) await store.pg.sql`DELETE FROM personal_executor_tool_calls WHERE turn_id IN (SELECT id FROM personal_executor_turns WHERE management_message_id=ANY(${messages}::text[]))`;
  } },
  { table: 'personal_executor_turns', run: async (store, { messages }) => {
    // A turn the owner's own machine still holds finds no message behind it; the lease sweeper settles the turn row.
    if (messages.length) await store.pg.sql`DELETE FROM personal_executor_turns WHERE management_message_id=ANY(${messages}::text[])`;
  } },
  { table: 'service_harness_events', run: async (store, { messages }) => {
    if (!messages.length) return;
    await store.pg.sql`DELETE FROM service_harness_events WHERE session_id IN (
      SELECT id FROM service_harness_sessions WHERE split_part(turn_id,':',1)=ANY(${messages}::text[]))`;
  } },
  { table: 'service_harness_sessions', run: async (store, { messages }) => {
    if (!messages.length) return;
    await store.pg.sql`DELETE FROM service_harness_sessions WHERE split_part(turn_id,':',1)=ANY(${messages}::text[])`;
  } },
  { table: 'service_role_own_tasks', run: async (store, { conversation_id }) => {
    await store.pg.sql`DELETE FROM service_role_own_tasks WHERE owner_kind='management' AND owner_id=${conversation_id}`;
  } },
  { table: 'channel_turn_inputs', run: async (store, { messages }) => {
    if (messages.length) await store.pg.sql`DELETE FROM channel_turn_inputs WHERE turn_id=ANY(${messages}::text[])`;
  } },
  { table: 'feedback_entries', run: async (store, facts) => {
    facts.feedback = (await store.pg.sql`DELETE FROM feedback_entries WHERE conversation_id=${facts.conversation_id} RETURNING id`).map(row => String(row.id));
  } },
  { table: 'model_requests', run: async (store, { conversation_id }) => {
    // The billing facts stay (id, model, usage, state, times); the bodies of the requests and responses go.
    const requests = await store.pg.sql`UPDATE model_requests SET request_snapshot=NULL,response_snapshot=NULL,request_ref=NULL,response_ref=NULL
      WHERE conversation_id=${conversation_id} AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0 RETURNING id`;
    await changedModelRequests(store, requests.map(row => row.id));
  } },
  { table: 'management_commands', run: async (store, { conversation_id }) => {
    // What a command did stays (operation, target, state, revisions, idempotency key); what the person asked for goes.
    await store.pg.sql`UPDATE management_commands SET arguments='{}'
      WHERE source_conversation=ANY(${[conversation_id, 'console:conversation:' + conversation_id]}::text[]) AND arguments<>'{}'`;
  } },
  { table: 'channel_sessions', run: async (store, { conversation_id }) => {
    // A private chat or timer that used the conversation starts a new one at its next message or run.
    await store.pg.sql`DELETE FROM channel_sessions WHERE conversation_id=${conversation_id}`;
  } },
  { table: 'channel_inbox', run: async (store, { conversation_id }) => {
    // The receipt of a delivered message stays; its link to a conversation that no longer exists goes. A receipt of a turn
    // that was still running is settled here, because the channel settles a receipt by its message and that message is
    // gone; a message that has not started yet keeps its place and starts a new conversation.
    await store.pg.sql`UPDATE channel_inbox SET
      state=CASE WHEN message_id IS NOT NULL AND state IN ('running','submitted','merged') THEN 'failed' ELSE state END,
      error=CASE WHEN message_id IS NOT NULL AND state IN ('running','submitted','merged') THEN 'conversation_deleted' ELSE error END,
      conversation_id=NULL,message_id=NULL
      WHERE conversation_id=${conversation_id}`;
  } },
  { table: 'channel_schedules', run: async (store, { conversation_id }) => {
    await store.pg.sql`UPDATE channel_schedules SET conversation_id=NULL WHERE conversation_id=${conversation_id}`;
  } },
  { table: 'channel_event_subscriptions', run: async (store, { conversation_id }) => {
    await store.pg.sql`UPDATE channel_event_subscriptions SET conversation_id=NULL WHERE conversation_id=${conversation_id}`;
  } },
];

/**
 * Marks a conversation deleted in the caller's transaction: it keeps no title and no topic, and from then on no reader
 * and no writer finds it. Says whether it was still live.
 */
export async function tombstoneConversation(store: Store, id: string): Promise<boolean> {
  const rows = await store.pg.sql`UPDATE management_conversations
    SET deleted_at=now(),lifecycle_revision=lifecycle_revision+1,title=NULL,title_revision=NULL,topic_key=NULL
    WHERE id=${id} AND deleted_at IS NULL RETURNING id`;
  if (!rows.length) return false;
  await store.pg.afterCommit(() => { rememberDeletedConversation(id); });
  return true;
}

/**
 * Removes every row a conversation's derived content lives in, in the caller's transaction, and records what still has
 * to go from disk. Repeating it changes nothing more: `knownMessages` are the message ids an earlier pass found, so a
 * pass that runs after the messages went still reaches the rows that are keyed by a message. The conversation's own row
 * is the caller's to tombstone.
 */
export async function purgeConversationRows(store: Store, conversation: string, knownMessages: readonly string[] = []): Promise<ConversationPurgeFacts> {
  const found = (await store.pg.sql`SELECT id FROM management_messages WHERE conversation_id=${conversation} ORDER BY seq FOR UPDATE`).map(row => String(row.id));
  const facts: ConversationPurgeFacts = { conversation_id: conversation, messages: [...new Set([...knownMessages, ...found])], feedback: [], resources: [] };
  for (const step of conversationPurgeManifest) await step.run(store, facts);
  // A turn of this process follows its message's state in memory: a message that is gone is not running.
  const states = managementTurnStates(store);
  await store.pg.afterCommit(() => { for (const message of facts.messages) states.forget(message); });
  // A pass that runs again keeps what an earlier one still had to remove and adds what this one found: the payload, message
  // and resource ids are needed to remove files and the rows keyed by a message, and their own rows are gone by then.
  const [job] = await store.pg.sql`INSERT INTO management_conversation_purges(conversation_id,state,payload_ids,message_ids,resource_ids)
    VALUES(${conversation},'pending',${facts.feedback}::text[],${facts.messages}::text[],${facts.resources}::text[])
    ON CONFLICT (conversation_id) DO UPDATE SET state='pending',
      payload_ids=ARRAY(SELECT DISTINCT unnest(management_conversation_purges.payload_ids || excluded.payload_ids)),
      message_ids=ARRAY(SELECT DISTINCT unnest(management_conversation_purges.message_ids || excluded.message_ids)),
      resource_ids=ARRAY(SELECT DISTINCT unnest(management_conversation_purges.resource_ids || excluded.resource_ids)),
      next_attempt_at=now(),updated_at=now()
    RETURNING payload_ids,message_ids,resource_ids`;
  facts.feedback = (job?.payload_ids ?? []).map(String); facts.messages = (job?.message_ids ?? []).map(String); facts.resources = (job?.resource_ids ?? []).map(String);
  return facts;
}

/**
 * Erases what a channel history clean removes from a management conversation it keeps (#56): the events and the inputs
 * of the messages created before `before`, the bodies of the model requests those messages made, and the attachments
 * they bound. The conversation, its bindings (`channel_sessions`, `channel_schedules`) and its newer messages stay.
 * Returns what stripConversationFiles has to remove from disk.
 */
export async function stripConversationBefore(store: Store, conversation: string, before: number): Promise<{ turns: string[]; resources: string[] }> {
  const sql = store.pg.sql, cutoff = new Date(before);
  const messages = await sql`SELECT id,source_message FROM management_messages WHERE conversation_id=${conversation} AND created_at<${cutoff} ORDER BY seq FOR UPDATE`;
  if (!messages.length) return { turns: [], resources: [] };
  const ids = messages.map(row => String(row.id)), sources = messages.map(row => String(row.source_message));
  const resources = (await sql`DELETE FROM management_resources WHERE message_id=ANY(${ids}::text[]) RETURNING id`).map(row => String(row.id));
  await sql`DELETE FROM management_events WHERE message_id=ANY(${ids}::text[])`;
  for (const message of messages) await sql`UPDATE management_messages SET input=${JSON.stringify({ source_message: message.source_message, content: '本地保留范围已清理。' })},
    state=CASE WHEN state IN ('pending','running') THEN 'interrupted' ELSE state END WHERE id=${message.id}`;
  await messagesChanged(store, ids);
  // The request bodies the model ledger kept for those messages go with them. A management turn's ledger row carries
  // its message's source_message rather than its id, and (conversation_id, source_message) is unique, so that names its
  // requests exactly. A row without one is a title request or another writer of the turn: it goes by its time, or by the
  // turn of the file it points at when it was made after the cutoff for a message from before it.
  const requests = await sql`UPDATE model_requests SET request_snapshot=NULL,response_snapshot=NULL,request_ref=NULL,response_ref=NULL
    WHERE conversation_id=${conversation} AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0
      AND (source_message=ANY(${sources}::text[]) OR (source_message IS NULL AND (requested_at<${cutoff} OR EXISTS (
        SELECT 1 FROM trajectory_files f WHERE f.conversation_id=${conversation} AND f.turn_id=ANY(${ids}::text[])
          AND (split_part(model_requests.request_ref,':',1)=f.id OR split_part(model_requests.response_ref,':',1)=f.id)))))
    RETURNING id`;
  await changedModelRequests(store, requests.map(row => row.id));
  return { turns: ids, resources };
}

/**
 * Removes from disk what stripConversationBefore erased: the trajectory files of the turns it named, the tool results
 * registered before the cutoff and the sealed files of the attachments those turns bound (one of those that cannot be
 * removed is logged with its id by removeResourceFiles). What the conversation holds from at or after the cutoff stays.
 * Never rejects; a file it could not remove is audited through the store's cleanup hook and named in the result.
 */
export async function stripConversationFiles(store: Store, conversation: string, stripped: { turns: readonly string[]; resources: readonly string[] }, before: number): Promise<string[]> {
  const failed = await store.trajectories.removeBefore({ conversation_id: conversation, before: new Date(before), turns: stripped.turns });
  removeResourceFiles(store, stripped.resources);
  return failed;
}

/** Removes what a purged conversation left outside its rows. Throws when something of it is still there. */
export async function purgeConversationFiles(store: Store, conversation: string, feedback: readonly string[], resources: readonly string[] = []): Promise<void> {
  // Never rejects: a file it cannot remove is audited through the store's cleanup hook and named in what it returns.
  const failed = await store.trajectories.remove({ conversation_id: conversation });
  for (const id of feedback) removeFeedbackFile(store, id);
  const files = removeResourceFiles(store, resources);
  // A file whose removal failed, or one written after the purge, still has its row; the removal reports the files it
  // could not remove whose rows are gone. Either way the job is not done.
  const [left] = await store.pg.sql`SELECT (SELECT count(*) FROM trajectory_files WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM tool_result_files WHERE conversation_id=${conversation}) AS files`;
  if (failed.length || files.failed || Number(left?.files ?? 0) > 0) throw new Error('conversation_files_not_removed' + (failed.length ? ': ' + failed.join('; ') : ''));
}

/** How many rows of a purged conversation's derived content are still there: every table of the manifest, by its own key. */
async function conversationContentLeft(store: Store, conversation: string, messages: readonly string[]): Promise<number> {
  const [left] = await store.pg.sql`SELECT
    (SELECT count(*) FROM management_messages WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM management_resources WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM management_events WHERE message_id=ANY(${messages}::text[]))
    + (SELECT count(*) FROM service_harness_sessions WHERE split_part(turn_id,':',1)=ANY(${messages}::text[]))
    + (SELECT count(*) FROM service_harness_events WHERE session_id IN (SELECT id FROM service_harness_sessions WHERE split_part(turn_id,':',1)=ANY(${messages}::text[])))
    + (SELECT count(*) FROM channel_turn_inputs WHERE turn_id=ANY(${messages}::text[]))
    + (SELECT count(*) FROM feedback_entries WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM service_role_own_tasks WHERE owner_kind='management' AND owner_id=${conversation})
    + (SELECT count(*) FROM model_requests WHERE conversation_id=${conversation} AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0)
    + (SELECT count(*) FROM management_commands WHERE source_conversation=ANY(${[conversation, 'console:conversation:' + conversation]}::text[]) AND arguments<>'{}')
    + (SELECT count(*) FROM channel_sessions WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM channel_inbox WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM channel_schedules WHERE conversation_id=${conversation})
    + (SELECT count(*) FROM channel_event_subscriptions WHERE conversation_id=${conversation}) AS rows`;
  return Number(left?.rows ?? 0);
}

/**
 * Removes the files of a conversation whose rows are gone and records the outcome: completed, or a retry with a
 * backoff of one second to one hour. Never throws; a purge that keeps failing is audited, not raised to a caller.
 */
export async function settleConversationPurge(store: Store, conversation: string): Promise<void> {
  if (store.isClosed) return;
  const sql = store.pg.sql;
  const [job] = await sql`SELECT message_ids FROM management_conversation_purges WHERE conversation_id=${conversation} AND state<>'completed'`;
  if (!job) return;
  try {
    // A writer that outlived the purge (a turn of another process, or one the deletion could not wait for) puts rows
    // back after it: they go again here, and the job is done only when nothing of the conversation is left.
    const facts = await store.pg.transaction(() => purgeConversationRows(store, conversation, (job.message_ids ?? []).map(String)));
    await purgeConversationFiles(store, conversation, facts.feedback, facts.resources);
    if (await conversationContentLeft(store, conversation, facts.messages)) throw new Error('conversation_content_not_purged');
    await sql`UPDATE management_conversation_purges SET state='completed',last_error=NULL,updated_at=now() WHERE conversation_id=${conversation}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await sql`UPDATE management_conversation_purges SET state='retry',attempts=attempts+1,last_error=${message},
      next_attempt_at=now()+least(interval '1 hour',interval '1 second'*power(2,attempts)),updated_at=now() WHERE conversation_id=${conversation}`;
    console.error('[management] conversation purge failed for ' + conversation + ':', message);
    store.audit('system', 'management.conversation.purge_failed', conversation, null);
  }
}

/**
 * Runs the purges whose files are still to be removed; the control plane calls it when it starts and every five minutes
 * (src/main.ts), so a purge that failed is retried without waiting for a restart. It works through what is due in
 * batches of 100 until nothing is due any more, at most 50 batches a call.
 */
export async function recoverConversationPurges(store: Store): Promise<number> {
  if (store.isClosed) return 0;
  let settled = 0;
  for (let batch = 0; batch < 50; batch++) {
    const due = await store.pg.sql`SELECT conversation_id FROM management_conversation_purges
      WHERE state<>'completed' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT 100`;
    if (!due.length) break;
    for (const row of due) await settleConversationPurge(store, String(row.conversation_id));
    settled += due.length;
  }
  return settled;
}
