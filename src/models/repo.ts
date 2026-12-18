import type { Queryable } from '../db/database.js';
import { oldRow } from '../tasks/repo/shape.js';
import type { Row, Store } from '../storage/database.js';
import { ledgerRowsChanged } from '../roles/usage-counter.js';

// Models, their prices, project grants and catalog choices, and the request ledger live in PostgreSQL (design/postgresql
// W8), without SQLite copies since W12c. The configuration is an in-memory view (catalog.ts) that follows `changedModels`;
// the usage counters of running role instances follow the ledger rows a writer names (`changedModelRequests`).

const requestColumns = `id, task_id, repository_id, service_role_id, request_id, model_id, model_name, requested_at, finished_at,
  http_status, state, input_tokens, output_tokens, cached_input_tokens, currency, input_per_million, output_per_million,
  cache_per_million, cost, run_id, request_snapshot, response_snapshot, request_ref, response_ref, conversation_id, role_id,
  source_message, external_key, accounting_source`;

/** The catalog view (catalog.ts) reads `tables` again once the caller's transaction commits. */
export const changedModels = (store: Store, ...tables: string[]) =>
  store.changes.changed(...(tables.length ? tables : ['models', 'model_projects', 'model_pricing', 'model_catalog_overrides']));

/** The usage counters of running role instances read the request rows `ids` again once the caller's transaction commits. */
export async function changedModelRequests(store: Store, ids: readonly unknown[]): Promise<void> {
  if (ids.length) await store.pg.afterCommit(() => ledgerRowsChanged(store, ids.map(String)));
}

/** A model in its old SQLite shape (ISO times, 0/1 restricted). */
export async function readModel(sql: Queryable, id: string): Promise<Row | undefined> {
  const [row] = await sql`SELECT * FROM models WHERE id = ${id}`;
  return row ? oldRow(row) as Row : undefined;
}

/** A ledger row in its old SQLite shape. */
export async function readModelRequest(sql: Queryable, id: string): Promise<Row | undefined> {
  const [row] = await sql`SELECT ${sql.unsafe(requestColumns)} FROM model_requests WHERE id = ${id}`;
  return row ? oldRow(row) as Row : undefined;
}

// The retired Kanban's tables (#1222) moved whole: nothing reads them, so they have no copy and the cutover drops them.
// (The public board's old tables are checked by retireBoardCopies, the model tables' copies by retireUnreadCopies.)
const retired = ['board_values', 'board_options', 'board_fields', 'board_views'];

// The bodies of a ledger row: what a conversation's deletion clears, and what a request that outlived it must not write
// back (#56). Every other column is a fact of the request and is written whatever became of its conversation.
const requestContentColumns = new Set(['request_snapshot', 'response_snapshot', 'request_ref', 'response_ref']);

/** Sets columns of one ledger row (refs or snapshots of its bodies, its run) outside any other write. */
export async function updateModelRequest(store: Store, id: string, values: Record<string, string | number | null>): Promise<void> {
  const sql = store.pg.sql;
  const entries = Object.entries(values);
  const content = Object.fromEntries(entries.filter(([column]) => requestContentColumns.has(column)));
  const facts = Object.fromEntries(entries.filter(([column]) => !requestContentColumns.has(column)));
  if (Object.keys(facts).length) await sql`UPDATE model_requests SET ${sql(facts)} WHERE id = ${id}`;
  // A turn of another process can answer after its conversation was deleted: its bodies go only to a conversation that
  // is still there (a request of no conversation is not held back).
  if (Object.keys(content).length) await sql`UPDATE model_requests SET ${sql(content)} WHERE id = ${id}
    AND (conversation_id IS NULL OR NOT EXISTS (SELECT 1 FROM management_conversations c WHERE c.id = model_requests.conversation_id AND c.deleted_at IS NOT NULL))`;
  await changedModelRequests(store, [id]);
}

/** Serializes the model writes of one scope (a project's models, or the shared ones): provider names stay unique in it. */
export async function lockModelScope(sql: Queryable, repositoryId: string | null): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'models:' + (repositoryId ?? '')}, 0))`;
}

/**
 * Keeps a model from being deleted until the caller's transaction ends, for a writer that saves a reference to it (a
 * project's model, a service role's): a deletion that came first has committed by the time this returns undefined, and
 * one that comes later waits, then clears the reference it finds. Take it after the project configuration lock.
 */
export async function holdModel(sql: Queryable, id: string): Promise<Row | undefined> {
  const [row] = await sql`SELECT * FROM models WHERE id = ${id} FOR KEY SHARE`;
  return row ? oldRow(row) as Row : undefined;
}
