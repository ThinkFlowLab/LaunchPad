import { restoreSequence } from './engine.js';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { TransactionSql } from '../database.js';
import type { ImportStep, ImportedTable } from './control.js';
import { jsonNul, hasSourceTable, importBool, importJson, importOptionalTime, importTime, notJson, notTime, requirePayloadMigration } from './convert.js';

// The task engine's tables (design/postgresql W2 §6). The timeline, logs, ledgers and task inputs are large, so every
// table is read batch by batch. Diagnostic imports report conversion failures and dependent rows, while a full import
// rolls back on any missing task-domain row before it can mark the conversion complete.
//
// What moves as it is: queue tickets, the ids of the timeline and of child events (cursors such as
// `task_child_waits.after_event_id` and `tasks.review_update_cursor` point at them), the order of runs and logs (their
// `seq` follows the SQLite rowid). The `tasks_derive` trigger is set aside while tasks are written, so a ticket of 0 and
// a missing run-time start stay as they were; `target_type` and `wait_for_task_id` are derived here as it derives them.
// `task_metrics` becomes the run-time columns of `tasks`; a task without its row had no clock, which the statistics count
// as incomplete. Claims are not imported: the control plane is stopped, and its
// first start requeues what was running. `task_queue_counter` and the retired
// `task_coordinations` have no successor.

type SourceRow = Record<string, SQLOutputValue>;
type Skips = ImportedTable['skipped'];
/** A source row as the PostgreSQL row, or why it does not convert. */
type Convert = (row: SourceRow) => Record<string, unknown> | string;

const batchSize = 2000;
const priorities = new Set(['P0', 'P1', 'P2', 'P3']);
/**
 * The phases of the last SQLite version's payload migration (src/storage/migration-phases.ts) over the task tables, with
 * the table each walks. It moved old payloads out of rows into blobs and trajectory files; nothing runs it after the
 * move, so each must have finished a pass over its table before the import.
 */
const payloadPhases: [phase: string, table: string][] = [['task_runs', 'task_runs'], ['task_records_files', 'task_records'], ['tasks_context_files', 'tasks'],
  ['task_tools', 'task_tools'], ['task_logs', 'task_logs'], ['tasks', 'tasks'], ['task_history', 'task_history'], ['task_history_candidates', 'task_history'],
  ['task_history_copies', 'task_history'], ['task_records_bodies', 'task_records'], ['task_history_candidate_bodies', 'task_history'],
  ['tasks_input_values', 'tasks'], ['task_execution_configs', 'task_execution_configs'], ['task_history_large_bodies', 'task_history']];

/** The first text value PostgreSQL would refuse (it holds a NUL character). */
const withNul = (row: Record<string, unknown>) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\0'));

interface Table {
  table: string;
  key: string[];
  json?: string[];
  copy?: boolean;
  /** The source query, in the order rows are written. */
  query: string;
  /** Columns that name a task; a row whose task the import does not write is skipped. */
  tasks?: string[];
  convert: Convert;
}

export const tasksImport: ImportStep = {
  name: 'tasks',
  // The startup migrations that rewrote frozen task configurations (src/roles/definition.ts, native-to-pi.ts) ran on
  // SQLite; they no longer touch `task_execution_configs`, so the rows must arrive rewritten.
  requires: ['migration:705:retire-acp-task-configs', 'migration:1121:retire-isolated-profiles', 'migration:1255:native-to-pi', 'migration:1257:retire-native-roles'],
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const has = (table: string) => hasSourceTable(source, table);
    requirePayloadMigration(source, payloadPhases);
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const time = (row: SourceRow, column: string): Date | string => importTime(row[column]) ?? notTime(column, row[column]);
    const optionalTime = (row: SourceRow, column: string): Date | null | string => {
      const converted = importOptionalTime(row[column]);
      return converted ? converted.value : notTime(column, row[column]);
    };
    /** Converts the named columns with `fn`; returns the first failure, or the converted values. */
    const each = <T>(row: SourceRow, columns: string[], fn: (row: SourceRow, column: string) => T | string): Record<string, T> | string => {
      const out: Record<string, T> = {};
      for (const column of columns) {
        const value = fn(row, column);
        if (typeof value === 'string') return value;
        out[column] = value;
      }
      return out;
    };
    const jsonColumns = (row: SourceRow, columns: string[]) => {
      const out: Record<string, unknown> = {};
      for (const column of columns) {
        const converted = importJson(row[column]);
        if (!converted) return notJson(column);
        if (jsonNul(converted.value)) return `${column} holds \\u0000, which PostgreSQL JSON refuses`;
        out[column] = converted.value;
      }
      return out;
    };

    // A task whose creation time does not read takes its update time, then the first audit entry that names its project
    // (the nearest record of its registration: no table keeps that time), then the epoch. Every task arrives (W2 §6).
    // The audit has no index by project, so it is read once, and only when a task needs it.
    let firstAudit: Map<string, Date> | undefined;
    const registered = (repositoryId: string): Date => {
      firstAudit ??= new Map(has('audit') ? (source.prepare(`SELECT repository_id, min(created_at) AS first FROM audit
        WHERE repository_id IS NOT NULL AND created_at LIKE '____-__-__T%' GROUP BY repository_id`).all() as SourceRow[])
        .flatMap(row => { const at = importTime(row.first); return at ? [[String(row.repository_id), at] as [string, Date]] : []; }) : []);
      return firstAudit.get(repositoryId) ?? new Date(0);
    };

    // Run time moved into `tasks`.
    const metrics = new Map<string, SourceRow>();
    if (has('task_metrics')) for (const row of source.prepare('SELECT * FROM task_metrics').iterate() as Iterable<SourceRow>) metrics.set(String(row.task_id), row);
    const task: Convert = row => {
      if (!repositories.has(String(row.repository_id))) return `repository ${JSON.stringify(row.repository_id)} was not imported`;
      if (!priorities.has(String(row.priority))) return `unknown priority ${JSON.stringify(row.priority)}`;
      // An empty update time is a task never updated.
      const updatedAt = row.updated_at === '' ? undefined : importTime(row.updated_at);
      const created = importTime(row.created_at) ?? updatedAt ?? registered(String(row.repository_id)), updated = updatedAt ?? created;
      const times = each(row, ['next_run_at', 'retry_cycle_started_at'], optionalTime);
      if (typeof times === 'string') return times;
      const values = jsonColumns(row, ['input', 'result']);
      if (typeof values === 'string') return values;
      const run = metrics.get(String(row.id)), activeSince = run?.active_since == null ? { value: null } : importOptionalTime(run.active_since);
      if (!activeSince) return notTime('task_metrics.active_since', run!.active_since);
      const input = values.input as { target?: { type?: unknown }; wait_for_review?: unknown } | null;
      const waitFor = input?.wait_for_review == null ? '' : String(input.wait_for_review);
      return { id: row.id, repository_id: row.repository_id, kind: row.kind, status: row.status, priority: row.priority, queue_seq: Number(row.queue_seq ?? 0),
        phase: row.phase, summary: row.summary, unique_key: row.unique_key ?? null, input: values.input, result: values.result,
        target_type: typeof input?.target?.type === 'string' ? input.target.type : input?.target?.type == null ? null : JSON.stringify(input.target.type),
        wait_for_task_id: waitFor === '' || waitFor === '0' ? null : waitFor,
        object_number: row.object_number ?? null, head_sha: row.head_sha ?? null, source_task_id: row.source_task_id ?? null,
        source_delivery_id: row.source_delivery_id ?? null, workflow_id: row.workflow_id ?? null, generation: row.generation ?? null,
        workspace_id: row.workspace_id ?? null, claim_token: row.claim_token ?? null, error_code: row.error_code ?? null, attempt: Number(row.attempt),
        next_run_at: times.next_run_at ?? new Date(0), retry_count: Number(row.retry_count ?? 0), retry_error_code: row.retry_error_code ?? null,
        retry_cycle_started_at: times.retry_cycle_started_at, wait_count: Number(row.wait_count ?? 0), rate_limit_bucket: row.rate_limit_bucket ?? null,
        review_update_cursor: Number(row.review_update_cursor ?? 0), model_started: importBool(row.model_started), publication_started: importBool(row.publication_started),
        runtime_ms: Number(run?.runtime_ms ?? 0), active_since: activeSince.value, runtime_complete: run ? importBool(run.complete) : false,
        created_at: created, updated_at: updated };
    };

    // The tasks the import writes, and each one's project (task_logs carries it).
    const imported = new Map<string, { repository: string; created: Date }>(), taskSkips: Skips = [];
    for (const row of source.prepare('SELECT * FROM tasks').iterate() as Iterable<SourceRow>) {
      const converted = task(row), nul = typeof converted === 'string' ? undefined : withNul(converted);
      if (typeof converted === 'string' || nul) taskSkips.push({ row: String(row.id), reason: typeof converted === 'string' ? converted : `${nul} holds a NUL character` });
      else imported.set(String(row.id), { repository: String(row.repository_id), created: converted.created_at as Date });
    }

    const plain = (columns: string[]): Convert => row => Object.fromEntries(columns.map(column => [column, row[column] ?? null]));
    /** `plain` columns, `times` (required), `optional` times, `jsons` and `numbers`; `keep` adds computed columns. */
    const rowOf = (spec: { plain?: string[]; times?: string[]; optional?: string[]; jsons?: string[]; keep?: (row: SourceRow) => Record<string, unknown> | string }): Convert => row => {
      const required = each(row, spec.times ?? [], time);
      if (typeof required === 'string') return required;
      const optional = each(row, spec.optional ?? [], optionalTime);
      if (typeof optional === 'string') return optional;
      const values = jsonColumns(row, spec.jsons ?? []);
      if (typeof values === 'string') return values;
      const kept = spec.keep?.(row) ?? {};
      if (typeof kept === 'string') return kept;
      return { ...plain(spec.plain ?? [])(row) as Record<string, unknown>, ...required, ...optional, ...values, ...kept };
    };
    // A role run's epoch is unique per task (src/roles/role-run.ts takes the next one over all its scopes).
    const epochs = new Set<string>();

    const tables: Table[] = [
      { table: 'tasks', key: ['id'], json: ['input', 'result'], query: 'SELECT * FROM tasks ORDER BY rowid', convert: task },
      { table: 'task_records', key: ['task_id'], json: ['contract', 'completed', 'selections'], query: 'SELECT * FROM task_records ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'revision', 'next_action', 'candidate', 'acceptance', 'pending', 'rounds'], jsons: ['contract', 'completed', 'selections'] }) },
      { table: 'task_origins', key: ['task_id'], query: 'SELECT * FROM task_origins ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'source_kind', 'project_id', 'source_role', 'principal_id', 'conversation_id', 'source_message', 'source_task_id',
          'source_run_id', 'owner_key', 'executor_role', 'permissions', 'config_revision', 'authorization_revision', 'principal_capabilities'], times: ['created_at'] }) },
      { table: 'task_authorizations', key: ['task_id'], query: 'SELECT * FROM task_authorizations ORDER BY task_id', tasks: ['task_id'],
        convert: plain(['task_id', 'principal_id', 'tenant_id', 'project_id', 'capability']) },
      { table: 'task_write_grants', key: ['task_id'], json: ['writes'], query: 'SELECT * FROM task_write_grants ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'revision'], jsons: ['writes'], times: ['updated_at'] }) },
      { table: 'task_runs', key: ['id'], copy: true, query: 'SELECT * FROM task_runs ORDER BY rowid', tasks: ['task_id'],
        convert: rowOf({ plain: ['id', 'task_id', 'kind', 'attempt', 'revision', 'candidate_id', 'parent_run_id', 'previous_run_id', 'resume_from_run_id', 'status',
          'stop_reason', 'context_snapshot', 'config_snapshot', 'role_instance_id', 'role', 'role_version', 'harness', 'harness_version', 'cli_version', 'assignment_id',
          'recovery_mode', 'role_snapshot', 'lease_scope', 'lease_epoch', 'run_context', 'admission', 'protocol_recovery', 'operation_id'],
        times: ['started_at'], optional: ['ended_at'] }) },
      { table: 'role_run_leases', key: ['scope'], query: 'SELECT * FROM role_run_leases ORDER BY scope', tasks: ['task_id'],
        convert: rowOf({ plain: ['scope', 'task_id', 'epoch', 'run_id', 'claim_token'], times: ['updated_at'], keep: row => {
          const epoch = `${row.task_id}:${row.epoch}`;
          if (epochs.has(epoch)) return `epoch ${row.epoch} of task ${row.task_id} is held by another scope`;
          epochs.add(epoch);
          return {};
        } }) },
      { table: 'role_run_tokens', key: ['id'], json: ['capabilities'], query: 'SELECT * FROM role_run_tokens ORDER BY id', tasks: ['task_id'],
        convert: rowOf({ plain: ['id', 'token_hash', 'tenant_id', 'project_id', 'task_id', 'run_id', 'lease_epoch', 'role', 'revoke_reason'],
          jsons: ['capabilities'], times: ['issued_at', 'expires_at'], optional: ['revoked_at'] }) },
      { table: 'role_run_events', key: ['run_id', 'seq'], copy: true, query: 'SELECT * FROM role_run_events ORDER BY run_id, seq', tasks: ['task_id'],
        convert: rowOf({ plain: ['run_id', 'seq', 'task_id', 'lease_epoch', 'type', 'category', 'operation_id', 'source_version', 'digest', 'history_ref'], times: ['created_at'] }) },
      { table: 'task_history', key: ['id'], json: ['caused_by'], copy: true, query: 'SELECT * FROM task_history ORDER BY id', tasks: ['task_id'],
        convert: rowOf({ plain: ['id', 'task_id', 'run_id', 'type', 'actor', 'source_ref', 'data', 'schema_version'], jsons: ['caused_by'], times: ['created_at'] }) },
      { table: 'task_logs', key: ['id'], copy: true, query: 'SELECT * FROM task_logs ORDER BY rowid', tasks: ['task_id'],
        convert: rowOf({ plain: ['id', 'task_id', 'run_id', 'role', 'content', 'content_ref'], times: ['created_at'],
          keep: row => ({ repository_id: imported.get(String(row.task_id))!.repository }) }) },
      { table: 'task_tools', key: ['id'], copy: true, query: 'SELECT * FROM task_tools ORDER BY rowid', tasks: ['task_id'],
        convert: plain(['id', 'task_id', 'state', 'request', 'request_ref', 'request_sha256', 'result', 'result_ref']) },
      { table: 'github_effects', key: ['id'], copy: true, query: 'SELECT * FROM github_effects ORDER BY rowid', tasks: ['task_id'],
        convert: plain(['id', 'task_id', 'kind', 'request', 'state', 'response', 'marker']) },
      { table: 'task_children', key: ['child_id'], query: 'SELECT * FROM task_children ORDER BY rowid', tasks: ['child_id', 'parent_id'],
        convert: rowOf({ plain: ['child_id', 'parent_id'], times: ['created_at'] }) },
      { table: 'task_child_events', key: ['id'], query: 'SELECT * FROM task_child_events ORDER BY id', tasks: ['parent_id', 'child_id'],
        convert: rowOf({ plain: ['id', 'parent_id', 'child_id', 'status', 'reason'], times: ['created_at'] }) },
      { table: 'task_child_waits', key: ['parent_id'], query: 'SELECT * FROM task_child_waits ORDER BY parent_id', tasks: ['parent_id'],
        convert: plain(['parent_id', 'after_event_id']) },
      { table: 'task_relations', key: ['source_task_id', 'candidate_id', 'residual_key'], query: 'SELECT * FROM task_relations ORDER BY rowid',
        tasks: ['source_task_id', 'target_task_id'],
        convert: rowOf({ plain: ['source_task_id', 'candidate_id', 'residual_key', 'target_task_id', 'relationship', 'reason', 'evidence', 'issue_url'], times: ['created_at'] }) },
      { table: 'task_followups', key: ['parent_id', 'candidate_id', 'issue_key'], query: 'SELECT * FROM task_followups ORDER BY rowid', tasks: ['parent_id', 'task_id'],
        convert: plain(['parent_id', 'candidate_id', 'issue_key', 'task_id']) },
      { table: 'task_followup_plans', key: ['task_id', 'candidate_id'], query: 'SELECT * FROM task_followup_plans ORDER BY rowid', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'candidate_id', 'revision', 'plan', 'manager_ref'], times: ['created_at'] }) },
      { table: 'task_permission_waits', key: ['task_id'], query: 'SELECT * FROM task_permission_waits ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'write', 'missing'], times: ['created_at'], optional: ['resumed_at'] }) },
      { table: 'task_merge_requests', key: ['task_id'], query: 'SELECT * FROM task_merge_requests ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'expected_sha', 'method', 'actor', 'revision', 'state', 'error'], times: ['next_run_at', 'updated_at'] }) },
      { table: 'task_execution_configs', key: ['task_id'], query: 'SELECT * FROM task_execution_configs ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'revision', 'snapshot'], times: ['created_at'] }) },
      { table: 'task_development_basis', key: ['task_id'], query: 'SELECT * FROM task_development_basis ORDER BY task_id', tasks: ['task_id'],
        convert: rowOf({ plain: ['task_id', 'kind', 'detail'], times: ['recorded_at'] }) },
      // Kept after a task is gone, for the workspace cleanup sweep.
      { table: 'task_workspaces', key: ['repository_id', 'workspace_id', 'task_id'], copy: true, query: 'SELECT * FROM task_workspaces ORDER BY rowid',
        convert: rowOf({ plain: ['repository_id', 'workspace_id', 'task_id', 'task_kind', 'object_number', 'kind', 'release_reason', 'freed_bytes'],
          times: ['created_at'], optional: ['released_at'] }) },
    ];

    return tables.filter(spec => has(spec.table)).map(spec => {
      const name = spec.table, skipped: Skips = name === 'tasks' ? taskSkips : [];
      const id = (row: SourceRow) => spec.key.map(column => String(row[column])).join(':');
      const sourceRows = Number((source.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        let rows: Record<string, unknown>[] = [];
        for (const row of source.prepare(spec.query).iterate() as Iterable<SourceRow>) {
          if (name === 'tasks' && !imported.has(String(row.id))) continue;
          const missing = spec.tasks?.find(column => !imported.has(String(row[column])));
          // The SQLite upgrade added created_at with DEFAULT '' to historical log rows.
          if (!missing && name === 'task_logs' && row.created_at === '') row.created_at = imported.get(String(row.task_id))!.created.toISOString();
          const converted = missing ? `task ${JSON.stringify(row[missing])} was not imported` : spec.convert(row);
          const nul = typeof converted === 'string' ? undefined : withNul(converted);
          if (typeof converted === 'string' || nul) { skipped.push({ row: id(row), reason: typeof converted === 'string' ? converted : `${nul} holds a NUL character` }); continue; }
          rows.push(converted);
          if (rows.length === batchSize) { yield rows; rows = []; }
        }
        if (rows.length) yield rows;
      }
      return { table: name, key: spec.key, json: spec.json, ...(spec.copy ? { copy: true } : {}), sourceRows, rows: [], batches, skipped };
    });
  },
  // The trigger would give a ticket of 0 a new one and start a run time that never started.
  async start(sql: TransactionSql) { await sql`ALTER TABLE tasks DISABLE TRIGGER tasks_derive`; },
  async finish(sql, source) {
    await sql`ALTER TABLE tasks ENABLE TRIGGER tasks_derive`;
    // New tickets and ids follow the imported ones.
    await sql`SELECT setval('task_queue_seq', max(queue_seq)) FROM tasks HAVING max(queue_seq) > 0`;
    for (const table of ['task_history', 'task_child_events']) await restoreSequence(sql, source, table, 'id');
  },
};
