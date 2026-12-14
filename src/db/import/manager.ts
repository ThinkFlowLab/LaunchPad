import type { DatabaseSync } from 'node:sqlite';
import type { Database } from '../database.js';
import { loadMigrations, migrationsDir, type Migration } from '../migrate.js';
import { importDatabase, recordImport, type ImportReport, type ImportStep, type ImportedTable } from './engine.js';
import { hasSourceTable, importBool, importJson, importOptionalTime, importTime, notJson, notTime } from './convert.js';

// The one-time move of a manager's manager.sqlite into its PostgreSQL database (design/postgresql W10), run with the
// manager stopped: node dist/db/import/manager-main.js /data/manager.sqlite. The trajectory files stay where they are;
// their index and the ledger rows that refer to them move. The manager checks the import marker before opening a
// deployment that still has a manager.sqlite file.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => Record<string, unknown> | string;

const batchSize = 2000;
const projectStates = new Set(['provisioning', 'recovering', 'resetting', 'ready', 'busy', 'stopped', 'deleted', 'failed', 'reset_failed']);
const desiredStates = new Set(['ready', 'stopped', 'deleted']);
const actions = new Set(['start', 'stop', 'reset', 'delete', 'execute', 'configure', 'refresh']);
const operationStates = new Set(['running', 'completed', 'interrupted']);
const imageStates = new Set(['queued', 'building', 'cancelling', 'ready', 'failed', 'cancelled']);
/** The settings the manager still reads; the others were markers of SQLite-only migrations or SQLite maintenance. */
export const managerSettings = ['resource_defaults', 'computer_defaults_env', 'global_precompiled_image', 'global_build', 'docker_usage', 'payload_retention', 'trajectory_expiry', 'assistant_computers',
  // The daily disk-scan schedule and the last footprint it measured.
  'storage_scan_schedule', 'storage_footprint'];
const dropped: Record<string, string> = {
  own_resources: 'marker of a migration of the last SQLite version', assistant_idle_default: 'marker of a migration of the last SQLite version',
  assistant_resource_defaults_20g_16g: 'marker of a migration of the last SQLite version', assistant_unified_computer_defaults: 'marker of a migration of the last SQLite version',
  compaction: 'state of the SQLite compaction, which PostgreSQL does not need', trajectory_migration: 'state of the ledger migration, finished before the import',
};

const number = (value: unknown) => value === null || value === undefined ? null : Number(value);
/** Parses the listed JSON columns, or names the first that does not parse. */
function json(row: SourceRow, columns: string[]): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  for (const column of columns) {
    const parsed = importJson(row[column]);
    if (!parsed) return notJson(column);
    out[column] = parsed.value;
  }
  return out;
}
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

const projects: Convert = row => {
  if (!projectStates.has(String(row.state))) return `state ${JSON.stringify(row.state)} is not a project state`;
  if (!desiredStates.has(String(row.desired))) return `desired ${JSON.stringify(row.desired)} is not a project state`;
  const parsed = json(row, ['spec', 'configured_keys', 'build', 'setup', 'applied']);
  if (typeof parsed === 'string') return parsed;
  return { repository_id: row.repository_id, generation: Number(row.generation), state: row.state, desired: row.desired, error: row.error ?? null,
    started_at: row.started_at ?? null, revision: Number(row.revision ?? 0), spec_revision: Number(row.spec_revision ?? 0), ...parsed,
    parallel: Number(row.parallel ?? 1), notes_purge: importBool(row.notes_purge), tools_revision: number(row.tools_revision),
    applied_tools_revision: number(row.applied_tools_revision), applied_skills_mounted: importBool(row.applied_skills_mounted) };
};
const resources: Convert = row => ({ repository_id: row.repository_id, generation: Number(row.generation), image: row.image });
// Only the header of a call's input stays in its row since #436; the input and result are lines of trajectory files.
const operations: Convert = row => {
  if (!actions.has(String(row.action))) return `action ${JSON.stringify(row.action)} is not a manager action`;
  if (!operationStates.has(String(row.state))) return `state ${JSON.stringify(row.state)} is not an operation state`;
  if (!String(row.input_ref ?? '').trim() || !String(row.input_sha256 ?? '').trim()) return 'its input was never moved to a trajectory file';
  if (row.state === 'completed' && !String(row.result_ref ?? '').trim()) return 'completed without a result ref';
  const input = importJson(row.input);
  if (!input || input.value === null) return notJson('input');
  return { id: row.id, repository_id: row.repository_id, action: row.action, generation: Number(row.generation), input: input.value,
    input_sha256: row.input_sha256, input_ref: row.input_ref, state: row.state, result_ref: row.result_ref ?? null };
};
const computerStorage: Convert = row => {
  const at = times(row, ['scanned_at']);
  if (typeof at === 'string') return at;
  const result = importJson(row.result);
  if (!result || result.value === null) return notJson('result');
  return { repository_id: row.repository_id, generation: Number(row.generation), ...at, result: result.value };
};
const trajectoryFiles: Convert = row => {
  if (!row.repository_id) return 'a manager trajectory file without a project';
  const at = times(row, ['created_at'], ['closed_at', 'expired_at', 'deleted_at']);
  if (typeof at === 'string') return at;
  const counts = importJson(row.counts);
  if (!counts) return notJson('counts');
  return { id: row.id, repository_id: row.repository_id, workspace_id: row.workspace_id ?? null, path: row.path, ...at,
    bytes: number(row.bytes), records: number(row.records), last_sha256: row.last_sha256 ?? null, counts: counts.value };
};
const usage: Convert = row => ({ repository_id: row.repository_id, kind: row.kind, count: Number(row.count), bytes: Number(row.bytes) });
const images: Convert = row => {
  if (!imageStates.has(String(row.state))) return `state ${JSON.stringify(row.state)} is not an image build state`;
  const at = times(row, ['last_used_at', 'created_at'], ['finished_at']);
  if (typeof at === 'string') return at;
  const spec = importJson(row.spec_json);
  if (!spec || spec.value === null) return notJson('spec_json');
  return { image_key: row.image_key, tag: row.tag, kind: row.kind, parent_image_id: row.parent_image_id ?? null, base_image_id: row.base_image_id,
    spec: spec.value, state: row.state, output: row.output ?? null, size_bytes: number(row.size_bytes), ...at };
};

// copy: the ledger and the file index are the large tables (millions of rows in a busy installation): read while they
// are written and streamed through COPY.
const tables: { table: string; key: string[]; json?: string[]; copy?: boolean; query: string; convert: Convert }[] = [
  { table: 'projects', key: ['repository_id'], json: ['spec', 'configured_keys', 'build', 'setup', 'applied'], query: 'SELECT * FROM projects ORDER BY repository_id', convert: projects },
  { table: 'resources', key: ['repository_id', 'generation'], query: 'SELECT * FROM resources ORDER BY repository_id, generation', convert: resources },
  { table: 'operations', key: ['id'], json: ['input'], copy: true, query: 'SELECT id, repository_id, action, generation, input, state, input_ref, result_ref, input_sha256 FROM operations ORDER BY rowid', convert: operations },
  { table: 'computer_storage', key: ['repository_id'], json: ['result'], query: 'SELECT * FROM computer_storage ORDER BY repository_id', convert: computerStorage },
  { table: 'trajectory_files', key: ['id'], json: ['counts'], copy: true, query: 'SELECT * FROM trajectory_files ORDER BY rowid', convert: trajectoryFiles },
  { table: 'trajectory_usage', key: ['repository_id', 'kind'], query: 'SELECT * FROM trajectory_usage ORDER BY repository_id, kind', convert: usage },
  { table: 'precompiled_images', key: ['image_key'], json: ['spec'], query: 'SELECT * FROM precompiled_images ORDER BY image_key', convert: images },
];
/** The tables whose rows the import moves; settings is checked by key (managerSettings). */

/** The ledger migration of the last SQLite version (#436) moved every older body into a file and marked when it finished. */
function requireLedgerMigration(source: DatabaseSync): void {
  if (!hasSourceTable(source, 'operations')) return;
  const residual = source.prepare(`SELECT id FROM operations WHERE coalesce(trim(input_ref),'')=''
    OR coalesce(trim(input_sha256),'')='' OR (state='completed' AND coalesce(trim(result_ref),'')='') LIMIT 1`).get();
  if (!residual) return;
  const state = importJson((source.prepare("SELECT value FROM settings WHERE key='trajectory_migration'").get() as { value?: string } | undefined)?.value)?.value as
    { phases?: { operations?: { finished_at?: unknown } } } | null | undefined;
  if (!state?.phases?.operations?.finished_at) throw new Error('the ledger migration of the last SQLite version has not finished: let the manager of that version finish it before the import');
  // The old cursor reached the end even if individual rows failed. Losing an id allows a destructive replay.
  throw new Error(`incomplete manager ledger: operation ${residual.id} is missing its input reference, digest or completed result reference`);
}

export const managerImport: ImportStep = {
  name: 'manager',
  requires: ['own_resources', 'assistant_idle_default', 'assistant_resource_defaults_20g_16g', 'assistant_unified_computer_defaults'],
  read(source: DatabaseSync): ImportedTable[] {
    requireLedgerMigration(source);
    const converted = tables.filter(spec => hasSourceTable(source, spec.table)).map(spec => {
      const skipped: ImportedTable['skipped'] = [];
      const sourceRows = Number((source.prepare(`SELECT count(*) AS n FROM "${spec.table}"`).get() as { n: number }).n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        let rows: Record<string, unknown>[] = [];
        for (const row of source.prepare(spec.query).iterate() as Iterable<SourceRow>) {
          const out = spec.convert(row);
          if (typeof out === 'string' && spec.table === 'operations')
            throw new Error(`incomplete manager ledger: operation ${row.id}: ${out}`);
          if (typeof out === 'string') { skipped.push({ row: spec.key.map(column => String(row[column])).join(':'), reason: out }); continue; }
          rows.push(out);
          if (rows.length === batchSize) { yield rows; rows = []; }
        }
        if (rows.length) yield rows;
      }
      return { table: spec.table, key: spec.key, ...(spec.json ? { json: spec.json } : {}), ...(spec.copy ? { copy: true } : {}), sourceRows, rows: [], batches, skipped };
    });
    const skipped: ImportedTable['skipped'] = [], rows: Record<string, unknown>[] = [];
    const saved = hasSourceTable(source, 'settings') ? source.prepare('SELECT key, value FROM settings ORDER BY key').all() as { key: string; value: string }[] : [];
    for (const { key, value } of saved) {
      if (!managerSettings.includes(key)) { skipped.push({ row: key, reason: dropped[key] ?? 'not a setting the manager reads' }); continue; }
      const parsed = importJson(value);
      if (!parsed || parsed.value === null) { skipped.push({ row: key, reason: notJson('value') }); continue; }
      rows.push({ key, value: parsed.value });
    }
    return [...converted, { table: 'settings', key: ['key'], json: ['value'], sourceRows: saved.length, rows, skipped }];
  },
};

export function importManager(sourcePath: string, db: Database, options: { migrations?: Migration[]; sample?: number; log?: (line: string) => void } = {}): Promise<ImportReport> {
  return importDatabase(sourcePath, db, { steps: [managerImport], migrations: options.migrations ?? loadMigrations(migrationsDir('manager')), sample: options.sample, log: options.log,
    finish: (sql, report) => recordImport(sql, report, ({ table }, { row }) => table === 'settings' && !managerSettings.includes(row)) });
}
