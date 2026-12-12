import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './engine.js';
import { hasSourceTable, importTime, notTime } from './convert.js';

// The audit and the ledger of the legacy project memory migration (design/postgresql W11a). The audit can be large: it
// is read in rowid order batch by batch and streamed through COPY. Both outlive the users and projects they name, so no
// row is skipped for a missing parent; a row is skipped only for a time that is not one or a NUL character.

type SourceRow = Record<string, unknown>;
const batchSize = 5000;

function table(source: DatabaseSync, name: string, key: string, columns: string[], times: string[]): ImportedTable {
  const skipped: ImportedTable['skipped'] = [];
  if (!hasSourceTable(source, name)) return { table: name, key: [key], copy: true, sourceRows: 0, rows: [], skipped };
  const sourceRows = Number((source.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n);
  const select = source.prepare(`SELECT rowid AS seq, ${columns.join(', ')} FROM "${name}" WHERE rowid > ? ORDER BY rowid LIMIT ${batchSize}`);
  function* batches(): Iterable<Record<string, unknown>[]> {
    for (let after = 0; ;) {
      const read = select.all(after) as SourceRow[];
      if (!read.length) return;
      after = Number(read.at(-1)!.seq);
      const rows: Record<string, unknown>[] = [];
      for (const { seq: _, ...row } of read) {
        const time = times.find(column => !importTime(row[column]));
        const nul = columns.find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));
        if (time) skipped.push({ row: String(row[key]), reason: notTime(time, row[time]) });
        else if (nul) skipped.push({ row: String(row[key]), reason: `${nul} holds a NUL character` });
        else rows.push({ ...row, ...Object.fromEntries(times.map(column => [column, importTime(row[column])])) });
      }
      if (rows.length) yield rows;
    }
  }
  return { table: name, key: [key], copy: true, sourceRows, rows: [], batches, skipped };
}

export const auditImport: ImportStep = {
  name: 'audit',
  read(source: DatabaseSync): ImportedTable[] {
    return [
      table(source, 'audit', 'id', ['id', 'user_id', 'repository_id', 'action', 'resource_id', 'created_at'], ['created_at']),
      table(source, 'project_memory_migrations', 'memory_id', ['memory_id', 'repository_id', 'note_path', 'status', 'migrated_at'], ['migrated_at']),
    ];
  },
};
