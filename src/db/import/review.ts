import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

const tables = [
  ['review_objects', ['repository_id', 'kind', 'object_number']],
  ['review_summaries', ['repository_id', 'object_number']],
  ['bot_branches', ['repository_id', 'branch']],
  ['bot_pull_requests', ['repository_id', 'number']],
  ['bot_pr_states', ['repository_id', 'number']],
  ['bot_pr_requests', ['repository_id', 'number', 'source_type', 'source_id']],
  ['issue_development_progress', ['task_id']],
] as const;

export const reviewImport: ImportStep = {
  name: 'review',
  read(source, earlier) {
    const skippedTasks = new Set(earlier.find(table => table.table === 'tasks')?.skipped.map(row => row.row));
    const taskExists = hasSourceTable(source, 'tasks') ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    return tables.flatMap(([table, key]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const skipped: ImportedTable['skipped'] = [];
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        let batch: Record<string, unknown>[] = [];
        const order = table === 'issue_development_progress' ? 'created_at,rowid' : key.join(',');
        for (const row of source.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate()) {
          if (table === 'issue_development_progress' && (skippedTasks.has(String(row.task_id)) || !taskExists?.get(row.task_id!))) {
            skipped.push({ row: String(row.task_id), reason: 'task was not imported' });
            continue;
          }
          batch.push(row);
          if (batch.length === 500) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key: [...key], sourceRows, rows: [], batches, skipped }];
    });
  },
  async finish(sql) {
    await sql`INSERT INTO bot_pr_revision_heads (repository_id,number,sha)
      SELECT repository_id,number,lower(sha) FROM bot_pull_requests WHERE sha<>'' ON CONFLICT DO NOTHING`;
  },
};
