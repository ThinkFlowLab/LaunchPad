import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Database, TransactionSql } from '../database.js';
import { hasSourceTable, jsonNul } from './convert.js';
import type { Migration } from '../migrate.js';

// The one-time move of a service's SQLite file into PostgreSQL (design/postgresql, W1 §5), shared by the control plane
// (control.ts) and the manager (manager.ts), run while the service is stopped. Each domain contributes a step that reads
// its old tables and converts the rows; this module checks that the move may start, writes every step's rows in one
// transaction, and reports per table what it read, wrote and skipped, after comparing a sample of the written rows with
// what it meant to write.
//
// Conversion rules every step follows: ISO text and millisecond times become Date, 0/1 become booleans, JSON text is
// parsed, sealed values move unchanged (their SecretBox scopes hold only ids, which stay). A value a step cannot
// convert is never guessed: the step skips the row and says why.

export interface ImportedTable {
  /** The PostgreSQL table. */
  table: string;
  /** Its primary key, for the sample comparison. */
  key: string[];
  /** Columns of type jsonb; their values are plain JSON values. */
  json?: string[];
  /** Stream the table through PostgreSQL COPY in the same import transaction. */
  copy?: boolean;
  /** Rows the step read from SQLite for this table. */
  sourceRows: number;
  /** Rows to write, all with the same columns, valued as PostgreSQL returns them (Date for timestamptz). */
  rows: Record<string, unknown>[];
  /**
   * For a table too large to hold at once (the task timeline): its rows read batch by batch while the import writes
   * them, instead of `rows`. `skipped` fills as they are read.
   */
  /** Keys known before streaming large payloads, for later steps' parent checks. */
  acceptedKeys?: Set<string>;
  batches?: () => Iterable<Record<string, unknown>[]>;
  skipped: { row: string; reason: string }[];
}
export interface ImportStep {
  name: string;
  /**
   * Keys of the SQLite `settings` table the source must have: markers the startup migrations of the last SQLite
   * version write once done. Without them the file is older than the conversion assumes.
   */
  requires?: string[];
  /** `earlier` holds the tables the steps before this one converted, for rows that reference them. */
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[];
  /** Run in the import's transaction before and after the step's rows are written (a trigger set aside, sequences moved). */
  start?(sql: TransactionSql, source: DatabaseSync): Promise<void>;
  finish?(sql: TransactionSql, source: DatabaseSync): Promise<void>;
}
export interface TableReport { step: string; table: string; source_rows: number; written: number; skipped: { row: string; reason: string }[]; sampled: number }
export interface ImportReport { source: string; tables: TableReport[] }

const batchSize = 500;
const identifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/** Detects NUL in SQLite itself: node:sqlite truncates the TEXT it returns to JavaScript at that byte. */
function checkSourceText(source: DatabaseSync): void {
  const utf8 = source.prepare('PRAGMA encoding').get()?.encoding === 'UTF-8';
  const tables = source.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as { name: string }[];
  for (const { name } of tables) {
    const columns = source.prepare("SELECT name FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(name) as { name: string }[];
    const matches = columns.map(({ name: column }) => {
      const value = identifier(column);
      const containsNul = utf8 ? `instr(CAST(${value} AS BLOB), x'00')` : `instr(${value}, char(0))`;
      return `(typeof(${value}) = 'text' AND ${containsNul} > 0)`;
    });
    if (!matches.length) continue;
    const row = source.prepare(`SELECT ${matches.map((match, i) => `${match} AS c${i}`).join(', ')}
      FROM main.${identifier(name)} WHERE ${matches.join(' OR ')} LIMIT 1`).get();
    if (!row) continue;
    const column = columns.find((_, i) => row[`c${i}`] === 1)?.name;
    throw new Error(`SQLite source contains a NUL character in ${JSON.stringify(name)}.${JSON.stringify(column)}; no data was imported`);
  }
}

/**
 * Fires the transaction's pending deferred trigger events and leaves every deferrable constraint deferred again.
 *
 * A deferred constraint trigger (the decision projection's dirty marks, for one) queues an event per changed row and
 * runs it at commit. `ALTER TABLE` refuses to run while such events are pending for the table, so a transaction that
 * writes rows and then alters their table — the import cutover, which disables and re-enables triggers around its rows —
 * has to settle them first. Settling changes nothing but when those triggers run: they run in the transaction that
 * changed the row, as they would have at commit.
 */
export async function settleDeferred(sql: TransactionSql): Promise<void> {
  await sql`SET CONSTRAINTS ALL IMMEDIATE`;
  await sql`SET CONSTRAINTS ALL DEFERRED`;
}

/** Imports `sourcePath` with `steps` into the empty database `db`, which must be at the last of `migrations`. */
export async function importDatabase(sourcePath: string, db: Database, options: {
  steps: ImportStep[]; migrations: Migration[]; sample?: number;
  log?: (line: string) => void;
  finish?: (sql: TransactionSql, report: ImportReport) => Promise<void>;
}): Promise<ImportReport> {
  const { steps, migrations } = options, sample = options.sample ?? 20, log = options.log;
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    source.exec('BEGIN');
    const checkStart = Date.now();
    checkSourceText(source);
    log?.(`[import] verified source text in ${((Date.now() - checkStart) / 1000).toFixed(1)}s`);
    const missing = steps.flatMap(step => (step.requires ?? []).filter(key => !source.prepare('SELECT 1 FROM settings WHERE key=?').get(key)));
    if (missing.length) throw new Error(`the source has not run every startup migration of the last SQLite version; missing markers: ${missing.join(', ')}`);
    const read: { step: ImportStep; tables: ImportedTable[] }[] = [];
    for (const step of steps) read.push({ step, tables: step.read(source, read.flatMap(entry => entry.tables)) });
    return await db.transaction(async sql => {
      // Large COPY streams and synchronous reads of the stopped source may outlive request limits.
      await sql`SET LOCAL statement_timeout = 0`;
      await sql`SET LOCAL idle_in_transaction_session_timeout = 0`;
      const [applied] = await sql<{ version: number | null }[]>`SELECT max(version) AS version FROM schema_migrations`;
      const latest = migrations.at(-1)?.version ?? 0;
      if (applied?.version !== latest) throw new Error(`the database is at migration ${applied?.version ?? 0}, not ${latest}: start the new version's migrations first`);
      for (const table of new Set(read.flatMap(entry => entry.tables.map(table => table.table)))) {
        const [row] = await sql<{ used: boolean }[]>`SELECT EXISTS (SELECT 1 FROM ${sql(table)}) AS used`;
        if (row?.used) throw new Error(`table ${table} already has rows: the import only fills an empty database`);
      }
      const requiredJson = new Set((await sql`SELECT attrelid::regclass::text AS relation, attname FROM pg_attribute
        WHERE attnotnull AND atttypid='jsonb'::regtype AND NOT attisdropped AND pg_table_is_visible(attrelid)`)
        .map(row => row.relation + '.' + row.attname));
      const tables: TableReport[] = [];
      for (const { step, tables: converted } of read) {
        // A step's own statements may alter a table this transaction has already written rows to (the cutover turns
        // projection triggers off before its rows and on again after them), and PostgreSQL refuses to alter a table
        // that still has pending deferred trigger events (55006). Everything the transaction deferred is therefore
        // settled before a step's own statements run, and deferred again for the rows that follow.
        await settleDeferred(sql);
        await step.start?.(sql, source);
        for (const table of converted) {
          // Every stride-th written row is read back; a streamed table strides by the rows it read.
          const stride = Math.max(1, Math.ceil((table.batches ? table.sourceRows : table.rows.length) / sample)), picked: Record<string, unknown>[] = [];
          let written = 0, nextLog = 500_000;
          const tableStart = Date.now();
          function* batches() {
            for (const rows of table.batches ? table.batches() : [table.rows]) {
              for (const row of rows) {
                for (const key of table.json ?? []) {
                  if (row[key] == null && requiredJson.has(table.table + '.' + key))
                    throw new Error(`invalid JSON in ${table.table}.${key}: required value is null`);
                  if (jsonNul(row[key])) throw new Error(`invalid JSON in ${table.table}.${key}: decoded NUL character`);
                }
                if ((written++) % stride === 0 && picked.length < sample) picked.push(row);
              }
              if (log && written >= nextLog) {
                log(`[import] ${table.table}: ${written}/${table.sourceRows} rows (${((Date.now() - tableStart) / 1000).toFixed(1)}s)`);
                while (nextLog <= written) nextLog += 500_000;
              }
              if (rows.length) yield rows;
            }
          }
          if (table.copy) await copyTable(sql, table, batches());
          else for (const rows of batches()) {
            const values = rows.map(row => Object.fromEntries(Object.entries(row).map(([column, value]) =>
              [column, table.json?.includes(column) && value !== null ? sql.json(value as never) : value])));
            for (let start = 0; start < values.length; start += batchSize) {
              const batch = values.slice(start, start + batchSize);
              await sql`INSERT INTO ${sql(table.table)} ${sql(batch as never, Object.keys(batch[0]!))}`;
            }
          }
          const sampled = await compare(sql, table, picked);
          if (log && table.sourceRows > 0) {
            log(`[import] ${table.table}: ${written}/${table.sourceRows} rows (${table.copy ? 'copy' : 'insert'}, ${((Date.now() - tableStart) / 1000).toFixed(1)}s)`);
          }
          tables.push({ step: step.name, table: table.table, source_rows: table.sourceRows, written, skipped: table.skipped, sampled });
        }
        await settleDeferred(sql);
        await step.finish?.(sql, source);
      }
      const report = { source: sourcePath, tables };
      await options.finish?.(sql, report);
      return report;
    }, { retries: 0 });
  } finally { source.close(); }
}

// Pruning or cascading a deletion never lowered an SQLite AUTOINCREMENT high-water mark.
// Older schemas may lack sqlite_sequence, so also honor durable consumers of a pruned feed.
const cursors: Record<string, [string, string]> = {
  external_events: ['external_event_cursors', 'last_sequence'],
  channel_task_results: ['channel_result_cursor', 'sequence'],
  schedule_events: ['notification_subscriptions', 'event_cursor'],
  task_child_events: ['task_child_waits', 'after_event_id'],
  review_updates: ['tasks', 'review_update_cursor'],
};
export async function restoreSequence(sql: TransactionSql, source: DatabaseSync, table: string, column: string): Promise<void> {
  const high = hasSourceTable(source, 'sqlite_sequence')
    ? source.prepare('SELECT max(seq) AS n FROM sqlite_sequence WHERE name=?').get(table)?.n : null;
  const cursor = cursors[table];
  const consumed = cursor ? sql`(SELECT max(${sql(cursor[1])}) FROM ${sql(cursor[0])})` : sql`0`;
  await sql`SELECT setval(pg_get_serial_sequence(${table}, ${column}), greatest(watermark, 1), watermark > 0)
    FROM (SELECT greatest(max(${sql(column)}), ${Number(high ?? 0)}::bigint, ${consumed}, 0) AS watermark FROM ${sql(table)}) AS marks`;
}

/** Records completion only after every step and its readback have succeeded. The same transaction commits the rows. */
export async function recordImport(sql: TransactionSql, report: ImportReport,
  mayDiscard: (table: TableReport, skip: TableReport['skipped'][number]) => boolean): Promise<void> {
  for (const table of report.tables) {
    const unexpected = table.skipped.find(skip => !mayDiscard(table, skip));
    if (unexpected || table.written + table.skipped.length !== table.source_rows) {
      const detail = unexpected ? `row ${unexpected.row} (${unexpected.reason})` : 'row count mismatch';
      throw new Error(`incomplete ${table.step} import: ${table.table} ${detail}`);
    }
  }
  const value = {
    source: report.source,
    imported_at: new Date().toISOString(),
    rows: report.tables.reduce((total, table) => total + table.written, 0),
  };
  await sql`INSERT INTO settings (key, value) VALUES ('sqlite_import', ${sql.json(value)})`;
}

/** Reads back the `picked` written rows by key and fails the import (and so rolls it back) on any difference. */
async function compare(sql: TransactionSql, table: ImportedTable, picked: Record<string, unknown>[]): Promise<number> {
  for (const expected of picked) {
    const where = table.key.map((column, index) => sql`${index ? sql`AND` : sql``} ${sql(column)} = ${expected[column] as never}`);
    const [actual] = await sql`SELECT ${sql(Object.keys(expected))} FROM ${sql(table.table)} WHERE ${where}`;
    const differs = Object.keys(expected).filter(column => !isDeepStrictEqual(comparable(actual?.[column]), comparable(expected[column])));
    if (!actual || differs.length) throw new Error(`table ${table.table}, row ${JSON.stringify(table.key.map(column => expected[column]))}: written ${actual ? 'differently in ' + differs.join(', ') : 'nowhere'}`);
  }
  return picked.length;
}
const comparable = (value: unknown) => value instanceof Date ? value.toISOString() : value;

/** Streams the rows through COPY: text and numbers as they are, times as ISO text, booleans as t/f, bytes as hex, jsonb columns as JSON. */
async function copyTable(sql: TransactionSql, table: ImportedTable, batches: IterableIterator<Record<string, unknown>[]>): Promise<void> {
  const first = batches.next().value;
  if (!first) return;
  const columns = Object.keys(first[0]!);
  const text = (column: string, value: unknown) => {
    if (table.json?.includes(column)) return JSON.stringify(value);
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return String(value);
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'boolean') return value ? 't' : 'f';
    if (value instanceof Uint8Array) return '\\x' + Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');
    throw new Error(`COPY ${table.table}.${column}: expected text, a number, a time, a boolean, bytes or a jsonb value`);
  };
  function* encode() {
    function encodeRows(rows: Record<string, unknown>[]) {
      return rows.map(row => columns.map(column => {
        const value = row[column];
        return value == null ? '' : '"' + text(column, value).replaceAll('"', '""') + '"';
      }).join(',') + '\n').join('');
    }
    yield encodeRows(first!);
    for (const rows of batches) yield encodeRows(rows);
  }
  await pipeline(Readable.from(encode()), await sql`COPY ${sql(table.table)} (${sql(columns)}) FROM STDIN WITH (FORMAT csv)`.writable());
}
