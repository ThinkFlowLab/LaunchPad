import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { loadMigrations, migrate, migrationsDir } from '../../../../dist/db/migrate.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';

function directory(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
async function connect(t) {
  const { url, drop } = await testDatabase(null, { empty: true });
  const sql = postgres(url, { max: 3, onnotice: () => {} });
  const pools = [sql];
  t.after(async () => { await Promise.all(pools.map(pool => pool.end())); await drop(); });
  return { sql, url, pools };
}
const versions = async sql => (await sql`SELECT version FROM schema_migrations ORDER BY version`).map(r => r.version);

test('pending migrations run once, in order, and are recorded', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, {
    '0002_add_column.sql': 'ALTER TABLE things ADD COLUMN size integer;',
    '0001_create.sql': 'CREATE TABLE things(id text PRIMARY KEY);\nCREATE INDEX things_id ON things(id);',
    'README.md': 'not a migration',
  });
  const log = [];
  assert.deepEqual((await migrate(sql, loadMigrations(dir), line => log.push(line))).applied, ['0001_create.sql', '0002_add_column.sql']);
  assert.deepEqual(await versions(sql), [1, 2]);
  assert.equal(log.length, 2);
  assert.deepEqual(await migrate(sql, loadMigrations(dir), () => {}), { applied: [], current: 2 });
});

test('a retired version cannot be inserted behind the latest applied migration', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);', '0003_next.sql': 'SELECT 1;' });
  await migrate(sql, loadMigrations(dir), () => {});
  writeFileSync(join(dir, '0002_retired.sql'), 'SELECT 1;');
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /out of order/);
  assert.deepEqual(await versions(sql), [1, 3]);
});

test('a migration that fails leaves nothing behind and names its file', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_ok.sql': 'CREATE TABLE a(id int);', '0002_broken.sql': 'CREATE TABLE b(id int);\nSELECT * FROM missing;' });
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /migration 0002_broken\.sql failed: .*missing/);
  assert.deepEqual(await versions(sql), [1]);
  assert.equal((await sql`SELECT to_regclass('b') AS b`)[0].b, null);
});

test('an edited migration or one from a newer build stops the start', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);' });
  await migrate(sql, loadMigrations(dir), () => {});
  writeFileSync(join(dir, '0001_create.sql'), 'CREATE TABLE a(id bigint);');
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /0001_create\.sql changed after it ran/);
  await sql`INSERT INTO schema_migrations(version, name, checksum) VALUES (7, 'future', 'x')`;
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);' })), () => {}), /migration 7 \(future\) that this build does not know/);
});

test('a no-transaction migration can build an index concurrently', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, {
    '0001_create.sql': 'CREATE TABLE a(id int);',
    '0002_index.sql': '-- migrate: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_id ON a(id);',
  });
  assert.equal(loadMigrations(dir)[1].transactional, false);
  await migrate(sql, loadMigrations(dir), () => {});
  assert.equal((await sql`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'a_id'::regclass`)[0].valid, true);
});

test('two processes migrating at once apply each migration once', async t => {
  const { url, pools } = await connect(t);
  const dir = directory(t, { '0001_slow.sql': 'SELECT pg_sleep(0.3);\nCREATE TABLE a(id int);' });
  const racing = [postgres(url, { max: 1, onnotice: () => {} }), postgres(url, { max: 1, onnotice: () => {} })];
  pools.push(...racing);
  const results = await Promise.all(racing.map(pool => migrate(pool, loadMigrations(dir), () => {})));
  assert.deepEqual(results.map(r => r.applied.length).sort(), [0, 1]);
});

test('file names must be NNNN_<name>.sql with distinct versions', t => {
  assert.throws(() => loadMigrations(directory(t, { '1_short.sql': '' })), /is not named NNNN_<lowercase_name>\.sql/);
  assert.throws(() => loadMigrations(directory(t, { '0001_a.sql': '', '0001_b.sql': '' })), /two migrations share version 0001/);
});

test('migrationsDir points at db/migrations/<target> of the repository', () => {
  assert.equal(migrationsDir('control'), fileURLToPath(new URL('../../../../db/migrations/control/', import.meta.url)));
});
