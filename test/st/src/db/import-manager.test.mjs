import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../../../../dist/db/database.js';
import { importManager } from '../../../../dist/db/import/manager.js';
import { openManagerDatabase } from '../../../../manager/database.mjs';
import { testDatabase } from '../../../fixtures/postgres.mjs';

// The tables of the last SQLite manager, as far as the import reads them.
const schema = `
CREATE TABLE projects(repository_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, state TEXT NOT NULL, desired TEXT NOT NULL, error TEXT,
  started_at TEXT, revision INTEGER NOT NULL DEFAULT 0, spec TEXT, spec_revision INTEGER NOT NULL DEFAULT 0, configured_keys TEXT, build TEXT,
  setup TEXT, applied TEXT, parallel INTEGER NOT NULL DEFAULT 1, notes_purge INTEGER NOT NULL DEFAULT 0, tools_revision INTEGER,
  applied_tools_revision INTEGER, applied_skills_mounted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE resources(repository_id TEXT, generation INTEGER, image TEXT, PRIMARY KEY(repository_id, generation));
CREATE TABLE operations(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, action TEXT NOT NULL, generation INTEGER NOT NULL, input TEXT NOT NULL,
  state TEXT NOT NULL, result TEXT, input_ref TEXT, result_ref TEXT, input_sha256 TEXT);
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE computer_storage(repository_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, scanned_at TEXT NOT NULL, result TEXT NOT NULL);
CREATE TABLE trajectory_files(id TEXT PRIMARY KEY, repository_id TEXT, workspace_id TEXT, path TEXT NOT NULL, created_at TEXT NOT NULL,
  closed_at TEXT, bytes INTEGER, records INTEGER, last_sha256 TEXT, counts TEXT, expired_at TEXT, deleted_at TEXT);
CREATE TABLE trajectory_usage(repository_id TEXT, kind TEXT, count INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repository_id, kind));
CREATE TABLE precompiled_images(image_key TEXT PRIMARY KEY, tag TEXT NOT NULL, kind TEXT NOT NULL, parent_image_id TEXT, base_image_id TEXT NOT NULL,
  spec_json TEXT NOT NULL, state TEXT NOT NULL, output TEXT, size_bytes INTEGER, last_used_at TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT);`;
const markers = ['own_resources', 'assistant_idle_default', 'assistant_resource_defaults_20g_16g', 'assistant_unified_computer_defaults'];

// A manager.sqlite in its own directory, and an empty bot_manager database with every manager migration.
async function setup(t, fill) {
  const directory = mkdtempSync(join(tmpdir(), 'import-manager-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'manager.sqlite'), sqlite = new DatabaseSync(source);
  sqlite.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; BEGIN');
  sqlite.exec(schema); fill(sqlite);
  sqlite.exec('COMMIT');
  sqlite.close();
  const { url, drop } = await testDatabase(null, { target: 'manager' });
  const db = new Database({ url, applicationName: 'import-test', log: () => {} });
  t.after(async () => { await db.close(); await drop(); });
  return { directory, source, url, db };
}
const insert = (sqlite, table, ...rows) => {
  for (const row of rows) sqlite.prepare(`INSERT INTO ${table} VALUES(${row.map(() => '?').join(',')})`).run(...row);
};
const migrated = sqlite => insert(sqlite, 'settings', ...markers.map(key => [key, '{"done":true}']));

test('a finished SQLite manager imports with its conversions, reports what it skipped, and leaves its source intact at start', async t => {
  const spec = JSON.stringify({ memory_mb: 4096, packages: ['jq'] });
  const { directory, source, url, db } = await setup(t, sqlite => {
    migrated(sqlite);
    insert(sqlite, 'settings', ['resource_defaults', '{"cpus":4}'], ['assistant_computers', '{"idle_minutes":15}'], ['payload_retention', 'not json'],
      ['compaction', '{"state":"done"}'], ['trajectory_migration', JSON.stringify({ phases: { operations: { finished_at: '2026-11-01T00:00:00Z' } } })]);
    insert(sqlite, 'projects',
      ['101', 2, 'ready', 'ready', null, '2026-11-30T10:00:00.123456789Z', 7, spec, 3, '["memory_mb"]', null, null, '{"cpus":2}', 2, 1, 4, 4, 1],
      ['102', 1, 'sleeping', 'ready', null, null, 1, null, 0, null, null, null, null, 1, 0, null, null, 0]);
    insert(sqlite, 'resources', ['101', 2, 'sha256:aaa']);
    insert(sqlite, 'operations',
      ['op-1', '101', 'execute', 2, '{"type":"command"}', 'completed', null, 'f1:0:10:h1', 'f1:10:5:h2', 'h1'],
      ['op-2', '101', 'start', 2, '{}', 'running', null, 'f1:15:3:h3', null, 'h3']);
    insert(sqlite, 'computer_storage', ['101', 2, '2026-12-01T00:00:00.000Z', '{"total_bytes":1000}']);
    insert(sqlite, 'trajectory_files',
      ['f1', '101', null, '101/f1.jsonl', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', 18, 3, 'h3', '{"input":2}', null, null],
      ['f2', '101', 'w', '101/f2.jsonl', 'yesterday', null, null, null, null, null, null, null]);
    insert(sqlite, 'trajectory_usage', ['101', 'files', 1, 18]);
    insert(sqlite, 'precompiled_images', ['key1', 'tag:key1', 'global', null, 'sha256:base', '{"packages":[]}', 'ready', 'done', 5, '2026-12-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:10:00.000Z']);
  });
  await assert.rejects(importManager(source, db), /incomplete manager import: projects row 102/);
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec("DELETE FROM projects WHERE repository_id='102'");
    await assert.rejects(importManager(source, db), /incomplete manager import: trajectory_files row f2/);
    sqlite.exec("DELETE FROM trajectory_files WHERE id='f2'");
    await assert.rejects(importManager(source, db), /incomplete manager import: settings row payload_retention/);
    assert.equal((await db.sql`SELECT count(*) AS n FROM settings`)[0].n, 0);
    sqlite.exec("DELETE FROM settings WHERE key='payload_retention'");
  } finally { sqlite.close(); }
  const report = await importManager(source, db);
  const summary = report.tables.map(({ table, source_rows, written, skipped }) => ({ table, source_rows, written, skipped }));
  assert.deepEqual(summary, [
    { table: 'projects', source_rows: 1, written: 1, skipped: [] },
    { table: 'resources', source_rows: 1, written: 1, skipped: [] },
    { table: 'operations', source_rows: 2, written: 2, skipped: [] },
    { table: 'computer_storage', source_rows: 1, written: 1, skipped: [] },
    { table: 'trajectory_files', source_rows: 1, written: 1, skipped: [] },
    { table: 'trajectory_usage', source_rows: 1, written: 1, skipped: [] },
    { table: 'precompiled_images', source_rows: 1, written: 1, skipped: [] },
    { table: 'settings', source_rows: 8, written: 2, skipped: [
      ...['assistant_idle_default', 'assistant_resource_defaults_20g_16g', 'assistant_unified_computer_defaults'].map(row => ({ row, reason: 'marker of a migration of the last SQLite version' })),
      { row: 'compaction', reason: 'state of the SQLite compaction, which PostgreSQL does not need' },
      { row: 'own_resources', reason: 'marker of a migration of the last SQLite version' },
      { row: 'trajectory_migration', reason: 'state of the ledger migration, finished before the import' }] },
  ]);
  // JSON becomes jsonb, flags booleans and times timestamptz; Docker's StartedAt stays the exact text it compares.
  const [project] = await db.sql`SELECT * FROM projects`;
  assert.deepEqual([project.spec, project.configured_keys, project.applied, project.notes_purge, project.applied_skills_mounted, project.started_at, project.revision],
    [JSON.parse(spec), ['memory_mb'], { cpus: 2 }, true, true, '2026-11-30T10:00:00.123456789Z', 7]);
  assert.deepEqual((await db.sql`SELECT id, input, state, result_ref FROM operations ORDER BY id`).map(row => ({ ...row })),
    [{ id: 'op-1', input: { type: 'command' }, state: 'completed', result_ref: 'f1:10:5:h2' }, { id: 'op-2', input: {}, state: 'running', result_ref: null }]);
  const [file] = await db.sql`SELECT * FROM trajectory_files`;
  assert.deepEqual([file.created_at.toISOString(), file.closed_at.toISOString(), file.expired_at, file.counts], ['2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', null, { input: 2 }]);
  assert.deepEqual((await db.sql`SELECT spec FROM precompiled_images`)[0].spec, { packages: [] });
  assert.deepEqual(Object.fromEntries((await db.sql`SELECT key, value FROM settings WHERE key <> 'sqlite_import'`).map(row => [row.key, row.value])),
    { resource_defaults: { cpus: 4 }, assistant_computers: { idle_minutes: 15 } });
  const [marker] = await db.sql`SELECT value FROM settings WHERE key = 'sqlite_import'`;
  assert.equal(marker.value.source, source);
  assert.ok(marker.value.rows > 0);
  const opened = await openManagerDatabase({ url, data: directory, log: () => {} });
  await opened.close();
  assert.ok(existsSync(source));
  await assert.rejects(importManager(source, db), /table projects already has rows/);
});

test('the import refuses a manager that has not finished the last SQLite version', async t => {
  const missing = await setup(t, sqlite => insert(sqlite, 'settings', ['own_resources', '1']));
  await assert.rejects(importManager(missing.source, missing.db), /missing markers: assistant_idle_default, assistant_resource_defaults_20g_16g, assistant_unified_computer_defaults/);
  // Rows whose bodies are still in the ledger, without the ledger migration's end.
  const ledger = await setup(t, sqlite => { migrated(sqlite); insert(sqlite, 'operations', ['op', '101', 'execute', 1, '{}', 'completed', '{"ok":true}', null, null, null]); });
  await assert.rejects(importManager(ledger.source, ledger.db), /the ledger migration of the last SQLite version has not finished/);
  assert.equal((await ledger.db.sql`SELECT count(*) AS n FROM operations`)[0].n, 0, 'a refused import writes nothing');
});

test('a finished scan with residual operations cannot discard replay protection for the current generation', async t => {
  const { source, db } = await setup(t, sqlite => {
    migrated(sqlite);
    insert(sqlite, 'settings', ['trajectory_migration', JSON.stringify({ phases: { operations: { finished_at: '2026-11-01T00:00:00Z', failed: 1 } } })]);
    insert(sqlite, 'projects', ['101', 2, 'ready', 'ready', null, null, 1, null, 0, null, null, null, null, 1, 0, null, null, 0]);
    insert(sqlite, 'operations', ['stop-current', '101', 'stop', 2, '{}', 'completed', '{"ok":true}', null, null, null]);
  });
  for (const refs of [[null, null, null], ['file:0', '', 'file:1'], ['file:0', 'hash', null]]) {
    const sqlite = new DatabaseSync(source);
    sqlite.prepare('UPDATE operations SET input_ref=?,input_sha256=?,result_ref=?').run(...refs);
    sqlite.close();
    await assert.rejects(importManager(source, db), /incomplete manager ledger: operation stop-current/);
    assert.equal((await db.sql`SELECT key FROM settings WHERE key='sqlite_import'`).length, 0);
    assert.equal((await db.sql`SELECT id FROM operations`).length, 0);
  }
  const sqlite = new DatabaseSync(source);
  sqlite.exec("UPDATE operations SET input_ref='file:0',input_sha256='hash',result_ref='file:1',result=NULL");
  sqlite.close();
  await importManager(source, db);
  assert.deepEqual([...await db.sql`SELECT id,generation,state,input_sha256,result_ref FROM operations`],
    [{ id: 'stop-current', generation: 2, state: 'completed', input_sha256: 'hash', result_ref: 'file:1' }]);
});

test('the manager does not start over a manager.sqlite that was never imported', async t => {
  const { directory, source, url } = await setup(t, migrated);
  await assert.rejects(openManagerDatabase({ url, data: directory, log: () => {} }),
    /was never imported into PostgreSQL.*node dist\/db\/import\/manager-main.js/);
  assert.ok(existsSync(source), 'the file stays for the import');
});
