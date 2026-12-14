import { restoreSequence } from './engine.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importOptionalTime, importTime, notTime } from './convert.js';

// Project configuration, rules and the board's projections (design/postgresql W9a): the computers' shared worktrees with
// their bindings and plans, the project tool revisions, the secret environments and variables (values stay sealed text),
// labels, cached rule files (with the trusted commit the SQLite settings kept as `rules:trusted_sha:<id>`), the .bot/
// import reports, project facts, console computer specs, gate/dashboard status, commit checks and the board's projections.
//
// A row of a repository, task or parent that did not come over is skipped. Nothing here is claimed or leased: a plan
// stays planned or bound and a binding held or released, as the stopped process left them. Preserve the original
// projections even where the corresponding delivery bodies have already expired.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => SourceRow | string;

const streamBatchSize = 2000;
const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

export const projectConfigurationImport: ImportStep = {
  name: 'project-configuration',
  // The console spec's one-time drop of default resources (src/rules/service.ts) ran on the SQLite file.
  requires: ['computer.own_resources', 'board_projection_v1', 'board_issue_tasks_v3', 'board_pr_tasks_v2'],
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const skippedTasks = new Set(earlier.find(table => table.table === 'tasks')?.skipped.map(row => row.row));
    const taskExists = hasSourceTable(source, 'tasks') ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    const written: Record<string, Set<string>> = {};
    const has = (table: string, key: string) => written[table]?.has(key) ?? false;
    const repository = (row: SourceRow) => repositories.has(String(row.repository_id)) ? undefined : `repository ${String(row.repository_id)} was not imported`;
    const task = (row: SourceRow) => !skippedTasks.has(String(row.task_id)) && taskExists?.get(String(row.task_id)) ? undefined : `task ${String(row.task_id)} was not imported`;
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
    // An older source can predate the workbench columns. When present, its projections may outlive the task body.
    const boardTask = (row: SourceRow, columns: string[], pr: boolean) => {
      const workbench = ['human_decision_json', 'diff_files_count', 'workflows_touched', 'delivered_at',
        ...(pr ? ['findings_count', 'actionable_findings_count'] : [])];
      const present = workbench.filter(name => Object.hasOwn(row, name));
      return task(row) ?? times(row, ['created_at', 'updated_at'], present.includes('delivered_at') ? ['delivered_at'] : [])
        ?? pick(row, [...columns, ...present]);
    };
    const trusted = new Map((hasSourceTable(source, 'settings')
      ? source.prepare("SELECT key,value FROM settings WHERE key LIKE 'rules:trusted\\_sha:%' ESCAPE '\\'").all() as SourceRow[] : [])
      .map(row => [String(row.key).slice('rules:trusted_sha:'.length), String(row.value)]));

    const tables: [table: string, key: string[], select: string, convert: Convert, streamCopy?: boolean][] = [
      // Historical memory bodies remain text, including malformed legacy JSON that the note migration reports.
      ['project_memories', ['id'], 'SELECT * FROM project_memories ORDER BY id', row => repository(row)
        ?? pick(row, ['id', 'repository_id', 'fact_key', 'revision', 'data', 'updated_at'])],
      ['project_memory_versions', ['memory_id', 'revision'], 'SELECT * FROM project_memory_versions ORDER BY memory_id, revision', row => has('project_memories', String(row.memory_id))
        ? pick(row, ['memory_id', 'revision', 'data', 'actor', 'reason', 'created_at'])
        : `memory ${String(row.memory_id)} was not imported`],
      ['worktrees', ['repository_id', 'id'], 'SELECT * FROM worktrees ORDER BY repository_id, id', row => repository(row) ?? times(row, ['created_at', 'used_at'])
        ?? pick(row, ['repository_id', 'id', 'generation', 'head_sha', 'tree_sha', 'mode', 'state', 'created_by', 'created_at', 'used_at', 'state_reason'])],
      // The bindings keep their ids: the newest binding of a task is the one with the highest id.
      ['worktree_bindings', ['id'], 'SELECT * FROM worktree_bindings ORDER BY id', row => !has('worktrees', `${row.repository_id}/${row.worktree_id}`)
        ? `worktree ${String(row.repository_id)}/${String(row.worktree_id)} was not imported`
        : times(row, ['bound_at'], ['released_at'])
          ?? pick(row, ['id', 'repository_id', 'worktree_id', 'task_id', 'workspace_id', 'mode', 'head_sha', 'tree_sha', 'bound_at', 'released_at', 'release_reason'])],
      ['worktree_plans', ['task_id', 'workspace_id'], 'SELECT * FROM worktree_plans ORDER BY task_id, workspace_id', row => repository(row) ?? times(row, ['created_at'], ['decided_at'])
        ?? pick(row, ['task_id', 'workspace_id', 'repository_id', 'head_sha', 'tree_sha', 'mode', 'author_email', 'state', 'decided_by', 'reason', 'created_at', 'decided_at'])],
      ['project_tool_state', ['repository_id'], 'SELECT * FROM project_tool_state ORDER BY repository_id', row => repository(row) ?? times(row, ['updated_at'])
        ?? pick(row, ['repository_id', 'active_revision', 'next_revision', 'updated_at', 'updated_by'])],
      ['project_tool_revisions', ['repository_id', 'revision'], 'SELECT * FROM project_tool_revisions ORDER BY repository_id, revision', row => repository(row) ?? times(row, ['created_at'])
        ?? pick(row, ['repository_id', 'revision', 'status', 'mode', 'files_count', 'total_bytes', 'manifest', 'sha256', 'actor', 'source', 'note', 'created_at'])],
      ['project_secret_environments', ['id'], 'SELECT * FROM project_secret_environments ORDER BY id', row => repository(row) ?? times(row, ['created_at', 'updated_at'])
        ?? pick(row, ['id', 'repository_id', 'name', 'name_lower', 'description', 'allow_untrusted_pr', 'version', 'created_by', 'updated_by', 'created_at', 'updated_at'])],
      // A secret's value moves sealed, unchanged; one that also held a plain value never came from this code and is refused.
      ['project_secret_variables', ['id'], 'SELECT * FROM project_secret_variables ORDER BY id', row => !has('project_secret_environments', String(row.environment_id))
        ? `environment ${String(row.environment_id)} was not imported`
        : Number(row.is_secret) === 1 && row.value_plain != null ? 'a secret variable holds a plain value'
          : times(row, ['created_at', 'updated_at']) ?? pick(row, ['id', 'environment_id', 'repository_id', 'name', 'name_lower', 'description', 'is_secret',
            'has_value', 'value_plain', 'value_sealed', 'created_by', 'updated_by', 'created_at', 'updated_at'])],
      ['project_labels', ['repository_id'], 'SELECT * FROM project_labels ORDER BY repository_id', row => repository(row)
        ?? pick(row, ['repository_id', 'review_label', 'development_label', 'developing_label', 'needs_human_label'])],
      ['repository_rule_sources', ['repository_id'], 'SELECT * FROM repository_rule_sources ORDER BY repository_id', row => repository(row) ?? times(row, ['updated_at'])
        ?? { ...pick(row, ['repository_id', 'sha', 'files', 'updated_at']), trusted_sha: trusted.get(String(row.repository_id)) ?? null }],
      ['rule_imports', ['repository_id'], 'SELECT * FROM rule_imports ORDER BY repository_id', row => repository(row) ?? times(row, [], ['imported_at'])
        ?? { ...pick(row, ['repository_id', 'sha', 'imported_at', 'report', 'computer']), pending: Number(row.pending) === 1 ? 1 : 0 }],
      ['project_context', ['repository_id'], 'SELECT * FROM project_context ORDER BY repository_id', row => repository(row) ?? times(row, ['updated_at'])
        ?? pick(row, ['repository_id', 'revision', 'facts', 'updated_at'])],
      ['computer_console_specs', ['repository_id'], 'SELECT * FROM computer_console_specs ORDER BY repository_id', row => repository(row)
        ?? { ...pick(row, ['repository_id', 'spec']), spec_revision: Number(row.spec_revision ?? 0) }],
      // What an installation checked of a repository it can see, registered as a project or not.
      ['repo_integrations', ['repository_id'], 'SELECT * FROM repo_integrations ORDER BY repository_id', row => times(row, ['checked_at'])
        ?? pick(row, ['repository_id', 'gate_state', 'gate_detail', 'dashboard_state', 'dashboard_detail', 'checked_at'])],
      ['commit_checks', ['repository_id', 'head_sha', 'check_key'], 'SELECT * FROM commit_checks ORDER BY repository_id, head_sha, check_key', row => repository(row)
        ?? times(row, ['updated_at']) ?? pick(row, ['repository_id', 'head_sha', 'check_key', 'name', 'status', 'conclusion', 'details_url', 'updated_at']), true],
      ['board_objects', ['repository_id', 'object_type', 'object_number'], 'SELECT * FROM board_objects ORDER BY repository_id, object_type, object_number', row => repository(row)
        ?? times(row, ['last_seen'], ['title_at', 'state_at', 'draft_at'])
        ?? pick(row, ['repository_id', 'object_type', 'object_number', 'title', 'github_state', 'draft', 'title_at', 'state_at', 'draft_at', 'last_seen'])],
      ['board_issue_tasks', ['task_id'], 'SELECT * FROM board_issue_tasks ORDER BY task_id', row => boardTask(row,
        ['task_id', 'repository_id', 'object_number', 'role_kind', 'status', 'error_code', 'conclusion', 'recommendation', 'human_action', 'pr_number',
          'pr_url', 'no_changes', 'summary', 'created_at', 'updated_at'], false)],
      ['board_pr_tasks', ['task_id'], 'SELECT * FROM board_pr_tasks ORDER BY task_id', row => boardTask(row,
        ['task_id', 'repository_id', 'object_number', 'role_kind', 'status', 'error_code', 'conclusion', 'recommendation', 'human_action', 'head_sha',
          'no_changes', 'summary', 'created_at', 'updated_at'], true)],
    ];

    return tables.flatMap(([table, key, select, convert, streamCopy]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const skipped: ImportedTable['skipped'] = [];
      if (streamCopy) {
        const sourceRows = Number((source.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n);
        function* batches(): Iterable<SourceRow[]> {
          let batch: SourceRow[] = [];
          for (const row of source.prepare(select).iterate() as Iterable<SourceRow>) {
            const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
            const result = nul ? `${nul} holds a NUL character` : convert({ ...row });
            if (typeof result === 'string') { skipped.push({ row: id, reason: result }); continue; }
            batch.push(result);
            if (batch.length === streamBatchSize) { yield batch; batch = []; }
          }
          if (batch.length) yield batch;
        }
        return [{ table, key, copy: true, sourceRows, rows: [], batches, skipped }];
      }
      const keys = written[table] = new Set<string>(), rows: SourceRow[] = [];
      const read = source.prepare(select).all() as SourceRow[];
      for (const row of read) {
        const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
        const result = nul ? `${nul} holds a NUL character` : convert({ ...row });
        if (typeof result === 'string') { skipped.push({ row: id, reason: result }); continue; }
        keys.add(id);
        rows.push(result);
      }
      return [{ table, key, sourceRows: read.length, rows, skipped }];
    });
  },
  async finish(sql, source) {
    await restoreSequence(sql, source, 'worktree_bindings', 'id');
  },
};
