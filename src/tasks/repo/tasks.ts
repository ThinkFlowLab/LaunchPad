import type { TransactionSql } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import type { OldRow } from '../../db/old-sql.js';
import { appendHistory } from './history.js';
import { guardChanged } from '../guard-state.js';
import { at, oldRow } from './shape.js';

// Writes of `tasks` (design/postgresql W2 §4.1). Columns derived from the row itself (queue ticket, run time, target
// type) are kept by the `tasks_derive` trigger; the rows other tables get when a task is created or changes state
// (record, origin, timeline, child events) are written here, in the same transaction.

/** A column value that is an SQL expression over the row's current values, e.g. expr(sql => sql`retry_count + 1`). */
export interface Expression { readonly expression: (sql: TransactionSql) => unknown }
export const expr = (expression: (sql: TransactionSql) => unknown): Expression => ({ expression });
const isExpression = (value: unknown): value is Expression => typeof (value as Expression | null)?.expression === 'function';

const jsonColumns = new Set(['input', 'result']);
const millisecondColumns = new Set(['next_run_at', 'retry_cycle_started_at', 'active_since']);
const booleanColumns = new Set(['model_started', 'publication_started', 'runtime_complete']);
const writable = new Set(['repository_id', 'kind', 'status', 'priority', 'phase', 'summary', 'unique_key', 'input', 'result', 'object_number',
  'head_sha', 'source_task_id', 'source_delivery_id', 'workflow_id', 'generation', 'workspace_id', 'claim_token', 'error_code', 'attempt',
  'next_run_at', 'retry_count', 'retry_error_code', 'retry_cycle_started_at', 'wait_count', 'rate_limit_bucket', 'review_update_cursor',
  'model_started', 'publication_started', 'runtime_ms', 'active_since', 'runtime_complete', 'created_at', 'updated_at']);

/** A column value as the old code passes it (JSON text, epoch ms, 0/1), as PostgreSQL takes it. */
function value(sql: TransactionSql, column: string, given: unknown) {
  if (!writable.has(column)) throw new Error(`tasks.${column} is not a writable column`);
  if (isExpression(given)) return given.expression(sql);
  if (given === undefined || given === null) return sql`${null}`;
  if (jsonColumns.has(column)) return sql`${typeof given === 'string' ? given : JSON.stringify(given)}::text::jsonb`;
  if (millisecondColumns.has(column)) return sql`${at(Number(given))}::timestamptz`;
  if (booleanColumns.has(column)) return sql`${Boolean(Number(given))}`;
  return sql`${given as string}`;
}
const list = (sql: TransactionSql, parts: unknown[]): never => parts.reduce((joined, part) => sql`${joined as never}, ${part as never}`) as never;

export interface NewTask {
  id: string; repository_id: string; kind: string; status: string; summary: string;
  /** JSON text (as storedInput returns it) or a value. */
  input?: unknown;
  [column: string]: unknown;
}
export interface InsertOptions {
  /** Return false instead of failing when the id or unique_key exists. */
  ignoreConflict?: boolean;
  /** The task record's contract; by default one made from the summary. */
  contract?: unknown;
}

/** Creates a task with what comes with it (taskCreated). */
export async function insertTask(store: Store, task: NewTask, options: InsertOptions = {}): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const columns = Object.keys(task).filter(column => task[column] !== undefined);
    // The id is set once, here; every other column goes through the same conversion as an update.
    const [row] = await sql`INSERT INTO tasks (${sql(columns)}) VALUES (${list(sql, columns.map(column => column === 'id' ? sql`${String(task.id)}` : value(sql, column, task[column])))})
      ${options.ignoreConflict ? sql`ON CONFLICT DO NOTHING` : sql``} RETURNING id, repository_id, kind, summary, status, phase, attempt, source_task_id, source_delivery_id`;
    if (!row) return false;
    await taskCreated(store, sql, row, options.contract);
    return true;
  });
}

/**
 * What a new task brings with it, in the transaction that inserted `row` (id, repository_id, kind, summary, status,
 * phase, attempt, source_task_id, source_delivery_id): its record, its `created` row, and for a task created from
 * another (`source_task_id`) that task's origin and authorization, as a follow-up acts for whoever started its source.
 */
export async function taskCreated(store: Store, sql: TransactionSql, row: Record<string, unknown>, contract?: unknown): Promise<void> {
  const id = String(row.id);
  contract ??= { goal: row.summary, scope: [], criteria: [], endpoint: null,
    source: { kind: row.kind, delivery_id: row.source_delivery_id ?? null }, completeness: 'unspecified' };
  await sql`INSERT INTO task_records (task_id, contract) VALUES (${id}, ${JSON.stringify(contract)}::text::jsonb)`;
  if (row.source_task_id) {
    const source = String(row.source_task_id);
    await sql`INSERT INTO task_origins (task_id, source_kind, project_id, source_role, principal_id, conversation_id, source_message, source_task_id,
        source_run_id, owner_key, executor_role, permissions, config_revision, authorization_revision, principal_capabilities)
      SELECT ${id}, source_kind, project_id, source_role, principal_id, conversation_id, source_message, ${source}, source_run_id,
        owner_key, executor_role, permissions, config_revision, authorization_revision, principal_capabilities
      FROM task_origins WHERE task_id = ${source} ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
      SELECT ${id}, principal_id, tenant_id, project_id, capability FROM task_authorizations WHERE task_id = ${source}
      ON CONFLICT DO NOTHING`;
  }
  await appendHistory(store, id, 'created', JSON.stringify({ status: row.status, phase: row.phase, attempt: row.attempt }), { repositoryId: String(row.repository_id) });
}
/** States in which a child task's parent hears that it returned. */
const returnedStates = new Set(['completed', 'succeeded', 'pr_opened', 'failed', 'cancelled', 'superseded', 'needs_help', 'needs_replan', 'paused']);
/** States after which a task no longer waits for a write permission. */
const finishedStates = new Set(['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed']);

export type ChangedTask = OldRow & { previous: { status: string; priority: string; phase: string; attempt: number; error_code: string | null; queue_seq: number } };

/**
 * Updates the tasks `where` selects (a fragment over `tasks`) and returns them as changed, in the old row shape with
 * their previous state. Each change of status, phase, attempt or reason gets a `progress` row, a new queue ticket a
 * `queue_entered` row, a returned child an event for its parent, and a finished task loses its permission wait.
 */
export async function updateTasks(store: Store, where: (sql: TransactionSql) => unknown, set: Record<string, unknown>): Promise<ChangedTask[]> {
  return store.pg.transaction(async sql => {
    const columns = Object.keys(set).filter(column => set[column] !== undefined);
    if (!columns.length) throw new Error('updateTasks needs a column to set');
    const assignments = columns.map(column => sql`${sql(column)} = ${value(sql, column, set[column]) as never}`);
    const rows = await sql`UPDATE tasks SET ${list(sql, assignments)} WHERE ${where(sql) as never}
      RETURNING old.status AS previous_status, old.priority AS previous_priority, old.phase AS previous_phase, old.attempt AS previous_attempt,
        old.error_code AS previous_error_code, old.queue_seq AS previous_queue_seq, new.*`;
    const changed: ChangedTask[] = [];
    for (const row of rows) {
      const { previous_status, previous_priority, previous_phase, previous_attempt, previous_error_code, previous_queue_seq, ...current } = row;
      const task = oldRow(current) as ChangedTask;
      task.previous = { status: previous_status, priority: previous_priority, phase: previous_phase, attempt: previous_attempt, error_code: previous_error_code, queue_seq: previous_queue_seq };
      await taskChanged(store, sql, task);
      changed.push(task);
    }
    await guardChanged(store, changed.map(task => String(task.id)));
    return changed;
  });
}

/**
 * What a change of `task` (in the old shape, with `previous`) brings with it, in the transaction that changed it: the
 * `progress` and `queue_entered` rows, a returned child's event for its parent, a finished task's permission wait gone.
 */
export async function taskChanged(store: Store, sql: TransactionSql, task: ChangedTask): Promise<void> {
  const id = String(task.id), { status: previous_status, phase: previous_phase, attempt: previous_attempt, error_code: previous_error_code,
    queue_seq: previous_queue_seq } = task.previous;
  const options = { repositoryId: String(task.repository_id) };
  if (previous_status !== task.status || previous_phase !== task.phase || previous_attempt !== task.attempt || previous_error_code !== task.error_code) {
    await appendHistory(store, id, 'progress', JSON.stringify({ status: task.status, phase: task.phase, attempt: task.attempt, reason: task.error_code }), options);
  }
  if (previous_queue_seq !== task.queue_seq) {
    await appendHistory(store, id, 'queue_entered', JSON.stringify({ priority: task.priority, previous_status, status: task.status, sequence: task.queue_seq }), options);
  }
  if (previous_status !== task.status && returnedStates.has(String(task.status))) {
    // Under the parent's timeline lock, so the parent's `id > after_event_id` cursor never skips an event.
    for (const { parent_id } of await sql`SELECT parent_id FROM task_children WHERE child_id = ${id}`) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + parent_id}, 0))`;
      await sql`INSERT INTO task_child_events (parent_id, child_id, status, reason) VALUES (${parent_id}, ${id}, ${String(task.status)}, ${(task.error_code ?? null) as string | null})`;
    }
  }
  if (previous_status !== task.status && finishedStates.has(String(task.status))) await sql`DELETE FROM task_permission_waits WHERE task_id = ${id}`;
}

/** Updates one task; `when` adds conditions (a status, a claim token). Returns the changed task, or undefined. */
export async function updateTask(store: Store, id: string, set: Record<string, unknown>, when?: (sql: TransactionSql) => unknown): Promise<ChangedTask | undefined> {
  const [task] = await updateTasks(store, sql => when ? sql`id = ${id} AND (${when(sql) as never})` : sql`id = ${id}`, set);
  return task;
}

/** The task row in the old shape, read from PostgreSQL (in the caller's transaction, if any). */
export async function readTask(store: Store, id: string, lock = false): Promise<OldRow | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM tasks WHERE id = ${id} ${lock ? store.pg.sql`FOR UPDATE` : store.pg.sql``}`;
  return row ? oldRow(row) : undefined;
}
