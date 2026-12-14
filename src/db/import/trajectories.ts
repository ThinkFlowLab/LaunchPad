import type { DatabaseSync } from 'node:sqlite';
import type { ImportStep, ImportedTable } from './control.js';
import { hasSourceTable, importJson, importOptionalTime, importTime, notJson, notTime, requirePayloadMigration } from './convert.js';

// The index of the files beside the database (design/postgresql W2 §4.6): trajectory files, blobs, their totals and the
// temporary tool results. The files stay where they are; their rows move. A file imported open has no owner, so the
// first sealer after the start closes it from its bytes on disk.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => Record<string, unknown> | string;

const batchSize = 2000;
// The task importer checks the phases that ran over tables already moved in W2b.
const payloadPhases: [phase: string, table: string][] = [
  ['deliveries', 'deliveries'], ['role_conversation_operations', 'role_conversation_operations'],
  ['service_role_operations', 'service_role_operations'], ['model_requests', 'model_requests'],
  ['development_candidates', 'development_candidates'], ['dispatch_event_payloads', 'dispatch_events'],
  ['review_update_bodies', 'review_updates'],
];

/** Converts the listed time columns (required or optional), or names the first that is not a time. */
function times(row: SourceRow, required: string[], optional: string[] = []): Record<string, Date | null> | string {
  const out: Record<string, Date | null> = {};
  for (const column of required) {
    const time = importTime(row[column]);
    if (!time) return notTime(column, row[column]);
    out[column] = time;
  }
  for (const column of optional) {
    const time = importOptionalTime(row[column]);
    if (!time) return notTime(column, row[column]);
    out[column] = time.value;
  }
  return out;
}
const count = (value: unknown) => value === null || value === undefined ? null : Number(value);

const files: Convert = row => {
  const at = times(row, ['created_at'], ['closed_at', 'expired_at', 'deleted_at']);
  if (typeof at === 'string') return at;
  const counts = importJson(row.counts);
  if (!counts) return notJson('counts');
  return { id: row.id, repository_id: row.repository_id ?? null, task_id: row.task_id ?? null, run_id: row.run_id ?? null,
    conversation_id: row.conversation_id ?? null, turn_id: row.turn_id ?? null, path: row.path, owner: null, ...at,
    bytes: count(row.bytes), records: count(row.records), last_sha256: row.last_sha256 ?? null, counts: counts.value };
};
const blobs: Convert = row => {
  const at = times(row, ['created_at']);
  return typeof at === 'string' ? at : { repository_id: row.repository_id, sha256: row.sha256, bytes: Number(row.bytes), ...at };
};
const usage: Convert = row => ({ repository_id: row.repository_id, kind: row.kind, count: Number(row.count), bytes: Number(row.bytes) });
// source_context is not kept: nothing reads it.
const results: Convert = row => {
  const at = times(row, ['created_at', 'expires_at']);
  return typeof at === 'string' ? at : { file: row.file, owner: row.owner, source: row.source, repository_id: row.repository_id ?? null,
    task_id: row.task_id ?? null, conversation_id: row.conversation_id ?? null, bytes: Number(row.bytes), ...at };
};

const tables: { table: string; key: string[]; json?: string[]; copy?: boolean; query: string; convert: Convert }[] = [
  { table: 'trajectory_files', key: ['id'], json: ['counts'], copy: true, query: 'SELECT * FROM trajectory_files ORDER BY rowid', convert: files },
  { table: 'trajectory_blobs', key: ['repository_id', 'sha256'], copy: true, query: 'SELECT * FROM trajectory_blobs ORDER BY rowid', convert: blobs },
  { table: 'trajectory_usage', key: ['repository_id', 'kind'], query: 'SELECT * FROM trajectory_usage ORDER BY repository_id, kind', convert: usage },
  { table: 'tool_result_files', key: ['file'], copy: true, query: 'SELECT * FROM tool_result_files ORDER BY rowid', convert: results },
];

export const trajectoriesImport: ImportStep = {
  name: 'trajectories',
  read(source: DatabaseSync): ImportedTable[] {
    requirePayloadMigration(source, payloadPhases);
    return tables.filter(spec => hasSourceTable(source, spec.table)).map(spec => {
      const skipped: ImportedTable['skipped'] = [];
      const sourceRows = Number((source.prepare(`SELECT count(*) AS n FROM "${spec.table}"`).get() as { n: number }).n);
      // Read while they are written: a busy control plane has hundreds of thousands of files.
      function* batches(): Iterable<Record<string, unknown>[]> {
        let rows: Record<string, unknown>[] = [];
        for (const row of source.prepare(spec.query).iterate() as Iterable<SourceRow>) {
          const converted = spec.convert(row);
          if (typeof converted === 'string') { skipped.push({ row: spec.key.map(column => String(row[column])).join(':'), reason: converted }); continue; }
          rows.push(converted);
          if (rows.length === batchSize) { yield rows; rows = []; }
        }
        if (rows.length) yield rows;
      }
      return { table: spec.table, key: spec.key, ...(spec.json ? { json: spec.json } : {}), ...(spec.copy ? { copy: true } : {}), sourceRows, rows: [], batches, skipped };
    });
  },
};
