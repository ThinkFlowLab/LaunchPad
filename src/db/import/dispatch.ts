import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

type SourceRow = Record<string, any>;

const tables = [
  { table: 'dispatch_events', key: ['id'], copy: true, order: 'created_at,rowid' },
  { table: 'dispatch_threads', key: ['thread_key'] },
  { table: 'dispatch_retries', key: ['id'], order: 'rowid' },
  { table: 'dispatch_failures', key: ['event_id', 'attempt'] },
  { table: 'dispatch_harness_sessions', key: ['event_id', 'attempt'] },
  { table: 'task_events', key: ['task_id', 'event_id'] },
  { table: 'review_updates', key: ['id'], copy: true, order: 'id' },
  { table: 'development_candidates', key: ['task_id'] },
] as const;

function readThreadKey(source: DatabaseSync, row: SourceRow): string {
  if (row.thread_key) return String(row.thread_key);
  const repo = row.repository_id;
  if (row.object_type === 'issue' && row.object_number) return `${repo}:issue:${row.object_number}`;
  if (row.object_type === 'pr' && row.object_number) {
    const root = hasSourceTable(source, 'bot_pull_requests') && source.prepare(`
      SELECT coalesce(t.object_number,json_extract(t.input,'$.target.number')) AS issue
      FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id AND t.repository_id=p.repository_id WHERE p.repository_id=? AND p.number=?
        AND (t.kind='development.issue' OR json_extract(t.input,'$.target.type')='issue')`).get(repo, row.object_number);
    return root && Number(root.issue) > 0 ? `${repo}:issue:${root.issue}` : `${repo}:pr:${row.object_number}`;
  }
  const facts = parse(row.facts);
  if (row.source === 'schedule' || row.type === 'schedule.due') return `${repo}:schedule:${facts?.schedule_id ?? facts?.occurrence_id ?? row.event_key}`;
  if (row.source === 'release' || row.type === 'release.manual') return `${repo}:release:${facts?.release?.version ?? row.event_key}`;
  if (row.source === 'actions' || row.type === 'actions.run_failed') return `${repo}:actions:${facts?.run?.workflow ?? facts?.run?.id ?? row.event_key}`;
  if (row.type === 'caretaking.manual') return `${repo}:caretaking`;
  return `${repo}:event:${row.event_key}`;
}
function parse(text: string): any { try { return JSON.parse(text); } catch { return null; } }

export const dispatchImport: ImportStep = {
  name: 'dispatch',
  read(source, earlier): ImportedTable[] {
    const tasks = earlier.find(table => table.table === 'tasks');
    const skippedTasks = new Set(tasks?.skipped.map(row => row.row));
    const taskExists = tasks ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    return tables.flatMap(spec => {
      if (!hasSourceTable(source, spec.table)) return [];
      const skipped: ImportedTable['skipped'] = [];
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${spec.table}`).get()!.n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        const hasOrder = 'order' in spec;
        const rows = source.prepare(`SELECT * FROM ${spec.table} ORDER BY ${hasOrder ? spec.order : spec.key.join(',')}`);
        let seq = 0;
        let batch: Record<string, unknown>[] = [];
        for (const row of rows.iterate() as Iterable<SourceRow>) {
          if (row.task_id && (skippedTasks.has(String(row.task_id)) || !taskExists?.get(row.task_id))) {
            skipped.push({ row: spec.key.map(column => String(row[column])).join(':'), reason: 'task was not imported' });
            continue;
          }
          if (spec.table === 'dispatch_events') {
            row.seq = ++seq;
            row.thread_key = readThreadKey(source, row);
            row.lease_owner = null;
          }
          if (spec.table === 'dispatch_retries') row.seq = ++seq;
          if (spec.table === 'development_candidates') {
            const data = parse(row.data);
            row.branch = data?.branch ?? null;
            row.remote_sha = data?.branch_confirmed?.sha ?? null;
            row.source_workspace_id = data?.source_workspace_id ?? null;
          }
          batch.push(row);
          if (batch.length === 500) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      return [{ table: spec.table, key: [...spec.key], sourceRows, rows: [], batches, skipped, copy: 'copy' in spec }];
    });
  },
  async finish(sql) {
    for (const [table, column] of [['dispatch_events', 'seq'], ['dispatch_retries', 'seq'], ['review_updates', 'id']] as const) {
      await sql`SELECT setval(pg_get_serial_sequence(${table},${column}), greatest(coalesce(max(${sql(column)}),0),1), count(*)>0) FROM ${sql(table)}`;
    }
  },
};
