import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importJson, importOptionalTime, importTime, notJson, notTime } from './convert.js';

// The evaluation bank, the feedback box, memory consolidation, project caretaking and the file sync's rows
// (design/postgresql W9b). Payload files stay where they are; the rows that index them move unchanged.
//
// A row of a repository or parent that did not come over is skipped; a finding whose adopting goal did not come over
// loses the goal, as deleting the goal would have done. SQLite's rowid becomes `seq`, the order of runs, conflicts and
// tokens recorded at the same time. A consolidation run the stopped process left running stays running (the start marks
// it interrupted); a second one of the same scope never came from this code and is skipped.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => SourceRow | string;

const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

export const projectOperationsImport: ImportStep = {
  name: 'project-operations',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const written: Record<string, Set<string>> = {};
    const has = (table: string, key: string) => written[table]?.has(key) ?? false;
    const repository = (row: SourceRow) => repositories.has(String(row.repository_id)) ? undefined : `repository ${String(row.repository_id)} was not imported`;
    const pick = (row: SourceRow, columns: string[]) => Object.fromEntries(columns.map(column => [column, row[column] ?? null]));
    /** Converts the time columns in place; `optional` ones may be empty. A reason when one is not a time. */
    const times = (row: SourceRow, required: string[], optional: string[] = []) => {
      for (const column of required) {
        const value = importTime(row[column]);
        if (!value) return notTime(column, row[column]);
        row[column] = value;
      }
      for (const column of optional) {
        const value = importOptionalTime(row[column]);
        if (!value) return notTime(column, row[column]);
        row[column] = value.value;
      }
      return undefined;
    };
    /** Parses the JSON columns in place; a reason when one does not parse. */
    const json = (row: SourceRow, columns: string[]) => {
      for (const column of columns) {
        const value = importJson(row[column]);
        if (!value) return notJson(column);
        row[column] = value.value;
      }
      return undefined;
    };
    const running = new Set<string>();
    const oneRunning = (row: SourceRow) => {
      if (row.status !== 'running') return undefined;
      const scope = `${String(row.scope_kind)}/${String(row.scope_id)}`;
      if (running.has(scope)) return `a second running run of ${scope}`;
      running.add(scope);
      return undefined;
    };

    const tables: [table: string, key: string[], select: string, convert: Convert, options?: { json?: string[]; copy?: boolean }][] = [
      ['eval_sets', ['id'], 'SELECT * FROM eval_sets ORDER BY id', row => repository(row) ?? times(row, ['created_at'])
        ?? pick(row, ['id', 'repository_id', 'name', 'description', 'created_at', 'created_by'])],
      ['eval_tasks', ['id'], 'SELECT * FROM eval_tasks ORDER BY id', row => !has('eval_sets', String(row.set_id))
        ? `evaluation set ${String(row.set_id)} was not imported`
        : times(row, ['created_at']) ?? json(row, ['context', 'expected', 'tags'])
          ?? pick(row, ['id', 'set_id', 'repository_id', 'split', 'task_key', 'title', 'prompt', 'context', 'expected', 'source', 'source_ref', 'tags',
            'status', 'created_at', 'created_by']), { json: ['context', 'expected', 'tags'] }],
      // Feedback outlives its project: no repository check.
      ['feedback_entries', ['id'], 'SELECT * FROM feedback_entries ORDER BY id', row => times(row, ['created_at', 'updated_at'], ['triaged_at'])
        ?? pick(row, ['id', 'status', 'category', 'severity', 'title', 'source_kind', 'repository_id', 'repository_full_name', 'role_id', 'harness_id',
          'model_name', 'task_id', 'run_id', 'conversation_id', 'untrusted_context', 'target_ref', 'idempotency_scope', 'idempotency_key',
          'payload_relpath', 'payload_bytes', 'payload_sha256', 'triage_note', 'triaged_by', 'triaged_at', 'created_at', 'updated_at'])],
      ['memory_consolidation_state', ['scope_kind', 'scope_id'], 'SELECT * FROM memory_consolidation_state ORDER BY scope_kind, scope_id',
        row => times(row, ['updated_at'], ['last_completed_at'])
          ?? pick(row, ['scope_kind', 'scope_id', 'enabled_override', 'model_id', 'last_run_id', 'last_logical_day', 'last_completed_at', 'last_status', 'updated_at'])],
      ['memory_consolidation_runs', ['id'], 'SELECT rowid AS seq, * FROM memory_consolidation_runs ORDER BY rowid DESC',
        row => times(row, ['started_at'], ['finished_at']) ?? json(row, ['changed_files_json', 'deleted_files_json']) ?? oneRunning(row)
          ?? pick(row, ['id', 'seq', 'scope_kind', 'scope_id', 'logical_day', 'trigger', 'status', 'model_id', 'started_at', 'finished_at', 'summary',
            'changed_files_json', 'deleted_files_json', 'error_code', 'error_detail']), { json: ['changed_files_json', 'deleted_files_json'] }],
      ['project_caretaking_settings', ['repository_id'], 'SELECT * FROM project_caretaking_settings ORDER BY repository_id',
        row => repository(row) ?? times(row, ['updated_at']) ?? json(row, ['target_scores_json'])
          ?? pick(row, ['repository_id', 'enabled', 'target_scores_json', 'schedule_id', 'goals_revision', 'revision', 'updated_by', 'updated_at']),
        { json: ['target_scores_json'] }],
      ['project_caretaking_runs', ['id'], 'SELECT * FROM project_caretaking_runs ORDER BY id', row => repository(row) ?? times(row, ['created_at'], ['finished_at'])
        ?? json(row, ['dim_scores_json']) ?? pick(row, ['id', 'repository_id', 'task_id', 'trigger_source', 'status', 'skip_reason', 'base_branch', 'head_sha',
          'overall_score', 'dim_scores_json', 'findings_open_count', 'payload_path', 'payload_sha256', 'payload_bytes', 'created_by', 'created_at', 'finished_at']),
        { json: ['dim_scores_json'] }],
      ['project_caretaking_goals', ['id'], 'SELECT * FROM project_caretaking_goals ORDER BY id', row => repository(row) ?? times(row, ['created_at', 'updated_at'])
        ?? pick(row, ['id', 'repository_id', 'kind', 'dimension_key', 'status', 'title', 'target_date', 'progress_pct', 'health_state', 'latest_summary',
          'finding_fingerprint', 'source_run_id', 'last_evaluated_run_id', 'payload_path', 'payload_sha256', 'payload_bytes', 'revision', 'created_by',
          'created_at', 'updated_at'])],
      ['project_caretaking_goal_snapshots', ['goal_id', 'run_id'], 'SELECT * FROM project_caretaking_goal_snapshots ORDER BY goal_id, run_id',
        row => !has('project_caretaking_goals', String(row.goal_id)) ? `goal ${String(row.goal_id)} was not imported`
          : !has('project_caretaking_runs', String(row.run_id)) ? `run ${String(row.run_id)} was not imported`
            : times(row, ['evaluated_at']) ?? pick(row, ['goal_id', 'run_id', 'repository_id', 'progress_pct', 'health_state', 'evaluated_at'])],
      ['project_caretaking_goal_links', ['goal_id', 'object_type', 'object_ref'], 'SELECT * FROM project_caretaking_goal_links ORDER BY goal_id, object_type, object_ref',
        row => !has('project_caretaking_goals', String(row.goal_id)) ? `goal ${String(row.goal_id)} was not imported`
          : times(row, ['updated_at']) ?? pick(row, ['goal_id', 'repository_id', 'object_type', 'object_ref', 'source', 'object_state', 'object_title', 'relation_note',
            'updated_at'])],
      ['project_caretaking_findings', ['repository_id', 'fingerprint'], 'SELECT * FROM project_caretaking_findings ORDER BY repository_id, fingerprint',
        row => repository(row) ?? times(row, ['updated_at'], ['snoozed_until'])
          ?? { ...pick(row, ['repository_id', 'fingerprint', 'primary_ref', 'dimension_key', 'state', 'snoozed_until', 'dismiss_reason', 'goal_id', 'first_run_id',
            'last_run_id', 'updated_by', 'updated_at']), goal_id: row.goal_id != null && has('project_caretaking_goals', String(row.goal_id)) ? row.goal_id : null }],
      ['sync_conflicts', ['id'], 'SELECT rowid AS seq, * FROM sync_conflicts ORDER BY rowid', row => times(row, ['created_at'])
        ?? pick(row, ['id', 'seq', 'namespace', 'scope', 'path', 'mode', 'resolution', 'actor', 'base_revision', 'current_revision', 'base_sha256', 'current_sha256',
          'local_sha256', 'conflict_path', 'reason', 'created_at'])],
      ['sync_scope_revisions', ['namespace', 'scope'], 'SELECT * FROM sync_scope_revisions ORDER BY namespace, scope', row => times(row, ['updated_at'])
        ?? pick(row, ['namespace', 'scope', 'digest', 'revision', 'updated_at'])],
      // One row per synced path: the largest of these tables.
      ['sync_scope_entries', ['namespace', 'scope', 'path'], 'SELECT * FROM sync_scope_entries ORDER BY namespace, scope, path',
        row => pick(row, ['namespace', 'scope', 'path', 'fingerprint', 'scope_rev']), { copy: true }],
      ['sync_blob_refs', ['namespace', 'scope', 'sha256'], 'SELECT * FROM sync_blob_refs ORDER BY namespace, scope, sha256', row => times(row, ['updated_at'])
        ?? pick(row, ['namespace', 'scope', 'sha256', 'bytes', 'staged', 'updated_at'])],
      ['sync_tokens', ['id'], 'SELECT rowid AS seq, * FROM sync_tokens ORDER BY rowid', row => times(row, ['created_at']) ?? json(row, ['grants'])
        ?? pick(row, ['id', 'seq', 'secret_hash', 'actor', 'actor_tag', 'grants', 'expires_at', 'revoked_at', 'created_at', 'created_by']), { json: ['grants'] }],
    ];

    return tables.flatMap(([table, key, select, convert, options]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const keys = written[table] = new Set<string>(), skipped: ImportedTable['skipped'] = [], rows: SourceRow[] = [];
      const read = source.prepare(select).all() as SourceRow[];
      for (const row of read) {
        const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
        const result = nul ? `${nul} holds a NUL character` : convert({ ...row });
        if (typeof result === 'string') { skipped.push({ row: id, reason: result }); continue; }
        keys.add(id);
        rows.push(result);
      }
      return [{ table, key, sourceRows: read.length, rows, skipped, ...options }];
    });
  },
  async finish(sql) {
    for (const table of ['memory_consolidation_runs', 'sync_conflicts', 'sync_tokens']) {
      await sql`SELECT setval(pg_get_serial_sequence(${table}, 'seq'), greatest((SELECT max(seq) FROM ${sql(table)}), 1))`;
    }
  },
};
