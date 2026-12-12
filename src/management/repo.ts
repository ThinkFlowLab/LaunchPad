import { changedModelRequests } from '../models/repo.js';
import type { Row, Store } from '../storage/database.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';

// Management conversations, messages, events and commands live in PostgreSQL (design/postgresql W4 §2.3), and every
// reader reads them there (W12d). The synchronous checks of a turn that runs in this process (is its message still
// running?) read the state of its message from memory: `TurnStates` follows the writes this process announces with
// `messagesChanged`, as the SQLite copy did before. Turns run in the control plane that accepted their message.

/** The states of the messages whose turns this process runs, as its last write of each left them. */
export class TurnStates {
  private readonly states = new Map<string, string>();
  // One read at a time, in the order they were asked for: a later read never loses to an earlier one.
  private reads: Promise<void> = Promise.resolve();
  constructor(private readonly store: Store) {}
  /** Follows the message from now on, starting from its state in PostgreSQL. */
  async watch(id: string): Promise<void> { this.states.set(id, ''); await this.read([id]); }
  forget(id: string): void { this.states.delete(id); }
  /** The state of a followed message; undefined for one this process does not follow. */
  state(id: string): string | undefined { return this.states.get(id) || undefined; }
  /** Reads the followed messages among `ids` back once the caller's transaction commits (at once outside one). */
  async changed(ids: readonly string[]): Promise<void> {
    const followed = ids.filter(id => this.states.has(id));
    if (followed.length) await this.store.pg.afterCommit(() => this.read(followed));
  }
  private read(ids: string[]): Promise<void> {
    const run = this.reads.then(async () => {
      const rows = await this.store.pg.outside(() => this.store.pg.sql`SELECT id, state FROM management_messages WHERE id = ANY(${ids}::text[])`);
      for (const row of rows) if (this.states.has(String(row.id))) this.states.set(String(row.id), String(row.state));
    });
    this.reads = run.catch(() => {});
    return run;
  }
}
const turnStates = new WeakMap<Store, TurnStates>();
export function managementTurnStates(store: Store): TurnStates {
  let states = turnStates.get(store);
  if (!states) turnStates.set(store, states = new TurnStates(store));
  return states;
}
/** After writing messages' states: the turns this process runs see them once the write commits. */
export const messagesChanged = (store: Store, ids: string[]) => managementTurnStates(store).changed(ids);

/** Sets a message's state (and updated_at), only from one of `from` when given; says whether it changed. */
/**
 * Sets a message's state (only from `from` when given) and records `event` (its `data` JSON text) in the same transaction:
 * whoever sees a turn end also sees the event that ends it.
 */
export async function setMessageState(store: Store, id: string, state: string, from?: string[], event?: { type: string; data: string }): Promise<boolean> {
  const rows = await store.pg.transaction(async sql => {
    const rows = from
      ? await sql`UPDATE management_messages SET state=${state}, updated_at=now() WHERE id=${id} AND state=ANY(${from}) RETURNING id`
      : await sql`UPDATE management_messages SET state=${state}, updated_at=now() WHERE id=${id} RETURNING id`;
    if (rows.length && event) await sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES(${id},${event.type},${event.data},now())`;
    return rows;
  });
  if (rows.length) await messagesChanged(store, [id]);
  return rows.length > 0;
}

/** The newest event of `type` of each message, as SQLite rows (`data` JSON text). */
export async function lastEvents(store: Store, messageIds: string[], type: string): Promise<Map<string, Row>> {
  if (!messageIds.length) return new Map();
  const rows = await store.pg.sql`SELECT DISTINCT ON (message_id) sequence, message_id, type, data, created_at FROM management_events
    WHERE message_id = ANY(${messageIds}) AND type = ${type} ORDER BY message_id, sequence DESC`;
  return new Map(oldRows(rows).map(row => [String(row.message_id), row]));
}
export async function lastEvent(store: Store, messageId: string, type: string): Promise<Row | undefined> {
  return (await lastEvents(store, [messageId], type)).get(messageId);
}
/** A message's events in order, as SQLite rows. */
export async function messageEvents(store: Store, messageId: string, options: { type?: string; limit?: number } = {}): Promise<Row[]> {
  const sql = store.pg.sql;
  return oldRows(await sql`SELECT sequence, message_id, type, data, created_at FROM management_events WHERE message_id=${messageId}
    ${options.type ? sql`AND type=${options.type}` : sql``} ORDER BY sequence ${options.limit ? sql`LIMIT ${options.limit}` : sql``}`);
}
/** A message row from PostgreSQL in the SQLite shape. */
export async function readMessage(store: Store, id: string): Promise<Row | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM management_messages WHERE id=${id}`;
  return row ? oldRow(row) : undefined;
}
/** Commands a message started, oldest first. */
export async function messageCommands(store: Store, conversations: string[], sourceMessage: string): Promise<Row[]> {
  return oldRows(await store.pg.sql`SELECT * FROM management_commands WHERE source_conversation=ANY(${conversations}) AND source_message=${sourceMessage}
    ORDER BY created_at, id`);
}

/**
 * Clears personal management conversations a channel history clean named, in the caller's transaction: their events
 * go, each message keeps only its source. Repeating it changes nothing more.
 */
export async function clearManagementConversations(store: Store, conversations: string[]): Promise<void> {
  if (!conversations.length) return;
  await store.pg.transaction(async sql => {
    const messages = await sql`SELECT id,source_message FROM management_messages WHERE conversation_id=ANY(${conversations}) ORDER BY seq FOR UPDATE`;
    const ids = messages.map(row => String(row.id));
    await sql`DELETE FROM management_events WHERE message_id=ANY(${ids})`;
    for (const message of messages) await sql`UPDATE management_messages SET input=${JSON.stringify({ source_message: message.source_message, content: '本地保留范围已清理。' })},
      state=CASE WHEN state IN ('pending','running') THEN 'interrupted' ELSE state END WHERE id=${message.id}`;
    await messagesChanged(store, ids);
    // The request bodies the model ledger kept for these conversations go with them.
    const requests = await sql`UPDATE model_requests SET request_snapshot=NULL,response_snapshot=NULL,request_ref=NULL,response_ref=NULL
      WHERE conversation_id=ANY(${conversations}) AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0 RETURNING id`;
    await changedModelRequests(store, requests.map(row => row.id));
  });
}
