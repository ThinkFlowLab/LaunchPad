import { credentialView } from '../core/credential-view.js';
import { oldShape, pgText } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';

// Chat channel tables live in PostgreSQL only (design/postgresql W6, W11b). Their statements still read like the SQLite
// statements they were (`pgText` turns the few SQLite-only forms into PostgreSQL), and rows come back in the SQLite shape
// (0/1 for booleans, numbers for integers). Every read is an asynchronous PostgreSQL query: inside a transaction it reads
// in that transaction (a read that decides a write adds `FOR UPDATE` or takes `lockChannelKey`), outside one it reads the
// pool. The redactor is synchronous, so the channel credentials it needs are kept in memory (`channelCredentialRows`).

export const channelTables = ['channel_credentials', 'channel_connectors', 'channel_inbox', 'channel_reactions', 'channel_sessions',
  'channel_bind_requests', 'channel_oauth_links', 'channel_outbox', 'channel_control_operations', 'channel_chats', 'channel_audiences',
  'channel_employee_grants', 'channel_personal_owners', 'channel_personal_tasks', 'channel_messages', 'channel_source_updates',
  'channel_message_scopes', 'channel_sync_jobs', 'channel_sync_cursors', 'channel_sync_ranges', 'channel_chat_summaries',
  'channel_topic_summaries', 'channel_topic_summary_state', 'channel_resources', 'channel_resource_data', 'channel_outbox_parts',
  'channel_user_names', 'channel_chat_rosters', 'channel_interactive_cards', 'channel_service_bindings', 'channel_service_turns',
  'channel_service_events', 'channel_service_tasks', 'channel_service_turn_messages', 'channel_turn_inputs', 'channel_turn_schedule_inputs', 'channel_schedules',
  'channel_schedule_runs', 'channel_task_results', 'channel_result_cursor',
  'channel_event_feed', 'channel_event_cursor', 'event_feed_cursors', 'channel_event_task_queue', 'channel_event_subscriptions', 'channel_event_deliveries', 'channel_event_script_proposals'];
const known = new Set(channelTables);

const writeTarget = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z_]+)/i;
const insertWrite = /^\s*INSERT(?:\s+OR\s+\w+)?\s+INTO\s+/i;
const workTables = new Set(['channel_inbox', 'channel_outbox', 'channel_reactions', 'channel_task_results', 'channel_event_feed', 'channel_event_task_queue', 'channel_event_deliveries']);
const workListeners = new WeakMap<Store, Set<() => void>>();
const syncWorkListeners = new WeakMap<Store, Set<() => void>>();
export function onChannelWork(store: Store, listener: () => void): () => void {
  let listeners = workListeners.get(store);
  if (!listeners) workListeners.set(store, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function onChannelSyncWork(store: Store, listener: () => void): () => void {
  let listeners = syncWorkListeners.get(store);
  if (!listeners) syncWorkListeners.set(store, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notifyListeners(store: Store, registry: WeakMap<Store, Set<() => void>>): Promise<void> {
  const listeners = registry.get(store);
  if (!listeners?.size) return Promise.resolve();
  return store.pg.afterCommitGather(listeners, () => null, () => {}, () => {
    for (const listener of [...listeners]) try { listener(); } catch {}
  });
}
export async function notifyChannelWork(store: Store): Promise<void> {
  await store.notifications.notify('channel_work');
  await notifyListeners(store, workListeners);
}
const values = (params: readonly unknown[]) => params.map(value => value === undefined ? null : typeof value === 'bigint' ? value.toString() : value);
/** Rows in the SQLite shape, without the arrival order (`seq`) that only orders reads, or a joined table's row version. */
function shaped(rows: readonly Record<string, unknown>[]): Row[] {
  const result = oldShape(rows);
  for (const row of result) delete row.seq;
  return result as Row[];
}

/** Runs one SQLite-dialect write of a channel table in PostgreSQL; `rows` holds what an explicit RETURNING asked for. */
export async function channelRun(store: Store, text: string, ...params: unknown[]): Promise<{ changes: number; rows: Row[] }> {
  const table = writeTarget.exec(text)?.[1];
  if (!table || !known.has(table)) throw new Error(`not a channel table write: ${text.slice(0, 80)}`);
  const result = await store.pg.sql.unsafe(pgText(text), values(params) as never);
  if (table === 'channel_credentials' && result.count) await loadChannelCredentials(store);
  if (result.count) {
    const isInsert = insertWrite.test(text);
    const queuesWork = workTables.has(table) && (
      isInsert
      || (table === 'channel_inbox' && /state\s*=\s*(?:'queued'|'submitted'|\?)/i.test(text))
      || (table === 'channel_task_results' && /state\s*=\s*'pending'/i.test(text))
      || (table === 'channel_event_deliveries' && /state\s*=\s*(?:'pending'|\?)/i.test(text))
    );
    if (queuesWork) {
      await store.notifications.notify('channel_work');
      await notifyListeners(store, workListeners);
    }
    const queuesSync = (table === 'channel_sync_jobs' && (isInsert || /state\s*=\s*(?:'pending'|'retry'|\?)/i.test(text)))
      || (table === 'channel_chats' && /\bretention_days\s*=/i.test(text));
    if (queuesSync) {
      await notifyListeners(store, syncWorkListeners);
    }
  }
  return { changes: result.count, rows: shaped(result) };
}
/** Runs several writes; each statement is one `channelRun`. */
export async function channelRunAll(store: Store, statements: [string, ...unknown[]][]): Promise<number> {
  let changes = 0;
  for (const [text, ...params] of statements) changes += (await channelRun(store, text, ...params)).changes;
  return changes;
}
/** PostgreSQL rows of a SQLite-dialect read, in the SQLite shape (0/1 for booleans). */
export async function channelAll(store: Store, text: string, ...params: unknown[]): Promise<Row[]> {
  return shaped(await store.pg.sql.unsafe(pgText(text), values(params) as never));
}
export async function channelGet(store: Store, text: string, ...params: unknown[]): Promise<Row | undefined> {
  return (await channelAll(store, text, ...params))[0];
}
/** A PostgreSQL transaction (a savepoint inside one) for several channel writes. */
export function channelTransaction<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  return store.pg.transaction(() => fn());
}
/** Serializes writers of one chat (or other key) until the transaction ends. */
export async function lockChannelKey(store: Store, key: string): Promise<void> {
  await store.pg.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'channel:' + key}, 0))`;
}

// The writes that change what the channel service's synchronous guards hold (a connection, a chat's state) tell it after
// their commit, before the writer goes on: an in-process change is seen at once, another process's within a tick.
const sourceListeners = new WeakMap<Store, Set<() => Promise<void>>>();
export function onChannelSources(store: Store, listener: () => Promise<void>): () => void {
  let listeners = sourceListeners.get(store);
  if (!listeners) sourceListeners.set(store, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** Called by a write that changes a connection or a chat's state; one notice per transaction, after it commits. */
export async function channelSourcesChanged(store: Store): Promise<void> {
  await store.notifications.notify('channel_sources');
  const listeners = sourceListeners.get(store);
  if (!listeners?.size) return;
  await store.pg.afterCommitGather(listeners, () => null, () => {}, () => Promise.all([...listeners].map(listener => listener())));
}

// Follow rotations, including in-place app tickets whose connector row does not change.
export function channelCredentialRows(store: Store) { return credentialView(store).channels(); }
export async function loadChannelCredentials(store: Store): Promise<void> {
  await credentialView(store).changedAll('channels');
}
