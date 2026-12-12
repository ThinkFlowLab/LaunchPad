import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

const tables = [
  ['actions_failure_scans', ['repository_id']],
  ['actions_failure_runs', ['repository_id', 'run_id']],
  ['actions_failure_attempts', ['repository_id', 'run_id', 'attempt']],
  ['actions_failure_issues', ['repository_id', 'number']],
  ['actions_failure_reports', ['id']],
  ['release_preflights', ['token']],
  ['project_releases', ['id']],
  ['release_effects', ['id']],
  ['release_attempts', ['release_id', 'run_id', 'attempt']],
  ['github_writes', ['id']],
  ['hosted_pr_media', ['token_hash']],
  ['github_rate_limits', ['bucket', 'resource']],
] as const;

export const deliveryImport: ImportStep = {
  name: 'delivery',
  read(source) {
    return tables.flatMap(([table, key]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const skipped: ImportedTable['skipped'] = [];
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        let batch: Record<string, unknown>[] = [], sequence = 0;
        const order = table === 'github_writes' ? 'rowid' : key.join(',');
        const projection = table === 'release_preflights' ? 'repository_id, rowid AS old_row' : '*';
        for (const row of source.prepare(`SELECT ${projection} FROM ${table} ORDER BY ${order}`).iterate()) {
          if (table === 'release_preflights') {
            // Keep bearer credentials out of the import report.
            skipped.push({ row: String(row.old_row), reason: 'preflight expired at cutover' });
            continue;
          }
          if (table === 'actions_failure_scans' || table === 'project_releases') {
            row.lease = null;
            row.lease_until = 0;
            if (table === 'project_releases' && row.stage === 'draft') row.active = 0;
          }
          if (table === 'github_writes') row.seq = ++sequence;
          batch.push(row);
          if (batch.length === 500) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key: [...key], sourceRows, rows: [], batches, skipped, copy: table === 'github_writes' }];
    });
  },
  async finish(sql) {
    await sql`SELECT setval(pg_get_serial_sequence('github_writes','seq'), greatest(coalesce(max(seq),0),1), count(*)>0)
      FROM github_writes`;
    await sql`INSERT INTO github_write_claims (scope, key, write_id, frozen)
      SELECT scope,key,CASE WHEN count(*)=1 THEN min(id) END,count(*)>1 FROM github_writes
      WHERE state IN ('inflight','unknown','sent') GROUP BY scope,key`;
  },
};
