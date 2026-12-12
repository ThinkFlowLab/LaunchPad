import { fail } from '../../core/security.js';
import type { Row, Store } from '../../storage/database.js';
import { oldRows } from '../../tasks/repo/shape.js';
import { changedModelRequests } from '../../models/repo.js';

const leaseMs = 120_000;

export interface ConversationTurn {
  id: string;
  conversation_id: string;
  source_message: string;
  project_id: string;
  role_id: string;
  principal_id: string | null;
  fence: string;
  snapshot_id: string;
  harness: string;
}

export async function readConversationSource(store: Store, conversationId: string, sourceMessage: string): Promise<Row | undefined> {
  return oldRows(await store.pg.sql`SELECT * FROM role_conversation_turns
    WHERE conversation_id=${conversationId} AND source_message=${sourceMessage}`)[0];
}

/** Allocates a turn and its holder only while the parent row is locked. */
export async function claimConversationTurn(store: Store, turn: ConversationTurn, lease: string,
  validate: () => void | Promise<void>, initialize: () => Promise<Row>, now = Date.now()): Promise<{ instance: Row } | { prior: Row }> {
  return store.pg.transaction(async sql => {
    await sql`INSERT INTO role_conversations(id,created_at) VALUES(${turn.conversation_id},${now}) ON CONFLICT DO NOTHING`;
    const [parent] = await sql`SELECT lease_until FROM role_conversations WHERE id=${turn.conversation_id} FOR UPDATE`;
    await validate();
    const prior = await readConversationSource(store, turn.conversation_id, turn.source_message);
    if (prior) return { prior };
    if (Number(parent!.lease_until) > now) return fail(409, 'conversation_busy');
    await sql`UPDATE role_conversation_turns SET state='interrupted',error='conversation_interrupted',updated_at=${now}
      WHERE conversation_id=${turn.conversation_id} AND state='running'`;
    await sql`UPDATE role_conversations SET lease=${lease},lease_until=${now+leaseMs},project_id=${turn.project_id}
      WHERE id=${turn.conversation_id}`;
    await sql`INSERT INTO role_conversation_turns ${sql({...turn,state:'running',created_at:now,updated_at:now})}`;
    return { instance: await initialize() };
  });
}

/** Writes from turn callbacks require an active turn under the current holder. */
export async function withConversationTurn<T>(store: Store, turnId: string, lease: string | undefined,
  write: () => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    const [parent] = await sql`SELECT c.id,c.lease,c.lease_until,t.state
      FROM role_conversation_turns t JOIN role_conversations c ON c.id=t.conversation_id
      WHERE t.id=${turnId} FOR UPDATE OF c`;
    // Read the turn state after acquiring the parent lock, so a completion ahead of this writer is visible.
    const [turn] = parent ? await sql`SELECT state FROM role_conversation_turns WHERE id=${turnId}` : [];
    if (!parent?.lease || (lease !== undefined && parent.lease !== lease) || Number(parent.lease_until) <= Date.now()
        || turn?.state !== 'running') return fail(409, 'conversation_lease_lost');
    return await write();
  });
}

export async function renewConversationTurn(store: Store, turnId: string, conversationId: string, lease: string): Promise<void> {
  await withConversationTurn(store, turnId, lease, async () => {
    await store.pg.sql`UPDATE role_conversations SET lease_until=${Date.now()+leaseMs} WHERE id=${conversationId}`;
  });
}

export async function finishConversationTurn(store: Store, turnId: string, conversationId: string, lease: string,
  outcome: { reply: string } | { error: string }, validate?: () => Promise<void>): Promise<void> {
  await withConversationTurn(store, turnId, lease, async () => {
    await validate?.();
    const sql=store.pg.sql, state='reply' in outcome?'completed':'failed';
    await sql`UPDATE role_conversation_turns SET ${sql({...outcome,state,updated_at:Date.now()})} WHERE id=${turnId}`;
    await sql`UPDATE role_conversations SET lease=NULL,lease_until=0 WHERE id=${conversationId}`;
  });
}


/**
 * Clears a role conversation's turns up to `cutoff` (a channel history clean), in the caller's transaction: replies
 * and per-turn events go, a running turn ends interrupted, and the request bodies the model ledger kept for it go too.
 */
export async function cleanRoleConversation(store: Store, id: string, cutoff: number): Promise<void> {
  await store.pg.transaction(async sql=>{
    await sql`SELECT id FROM role_conversations WHERE id=${id} FOR UPDATE`;
    const turns=await sql`UPDATE role_conversation_turns SET reply=NULL,
      updated_at=CASE WHEN state='running' THEN ${cutoff} ELSE updated_at END,
      state=CASE WHEN state='running' THEN 'interrupted' ELSE state END,
      error=CASE WHEN state='running' THEN 'conversation_history_cleaned' ELSE error END
      WHERE conversation_id=${id} AND created_at<=${cutoff} RETURNING id`;
    const ids=turns.map(row=>String(row.id));
    await sql`DELETE FROM role_conversation_events WHERE turn_id=ANY(${ids})`;
    await sql`DELETE FROM role_conversation_operations WHERE turn_id=ANY(${ids})`;
    await sql`UPDATE role_conversations c SET lease=NULL,lease_until=0 WHERE id=${id}
      AND NOT EXISTS (SELECT 1 FROM role_conversation_turns t WHERE t.conversation_id=c.id AND t.state='running')`;
    const requests=await sql`UPDATE model_requests SET request_snapshot=NULL,response_snapshot=NULL,request_ref=NULL,response_ref=NULL
      WHERE conversation_id=${id} AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0 RETURNING id`;
    await changedModelRequests(store,requests.map(row=>row.id));
  });
}
