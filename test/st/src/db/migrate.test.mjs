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

// A migration merged after higher numbers moves to the next free version with its name and content (#249).
const late = 'CREATE TABLE late(id int);\nINSERT INTO late VALUES (1);';
const oldLayout = { '0001_create.sql': 'CREATE TABLE a(id int);', '0002_late.sql': late, '0003_next.sql': 'CREATE TABLE next(id int);' };
const newLayout = { '0001_create.sql': 'CREATE TABLE a(id int);', '0003_next.sql': 'CREATE TABLE next(id int);', '0004_late.sql': late };

test('a renumbered migration runs once on fresh and gapped databases and is only re-recorded where it already ran', async t => {
  const fresh = await connect(t);
  assert.deepEqual((await migrate(fresh.sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0001_create.sql', '0003_next.sql', '0004_late.sql']);

  // Migrated before the late migration was merged: the gap is filled by its new number.
  const gapped = await connect(t);
  await migrate(gapped.sql, loadMigrations(directory(t, { '0001_create.sql': newLayout['0001_create.sql'], '0003_next.sql': newLayout['0003_next.sql'] })), () => {});
  assert.deepEqual((await migrate(gapped.sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0004_late.sql']);
  assert.deepEqual(await versions(gapped.sql), [1, 3, 4]);

  // Ran the late migration under its old number: the row moves, the file does not run again and its data stays.
  const moved = await connect(t);
  await migrate(moved.sql, loadMigrations(directory(t, oldLayout)), () => {});
  const before = (await moved.sql`SELECT applied_at FROM schema_migrations WHERE version = 2`)[0].applied_at;
  await moved.sql`INSERT INTO late VALUES (2)`;
  const log = [];
  assert.deepEqual(await migrate(moved.sql, loadMigrations(directory(t, newLayout)), line => log.push(line)), { applied: [], current: 4 });
  assert.deepEqual(log, ['[db] migration 0004_late.sql already ran as version 2; recorded under its new version']);
  assert.deepEqual(await versions(moved.sql), [1, 3, 4]);
  assert.deepEqual((await moved.sql`SELECT applied_at FROM schema_migrations WHERE version = 4`)[0].applied_at, before);
  assert.deepEqual((await moved.sql`SELECT id FROM late ORDER BY id`).map(r => r.id), [1, 2]);
  assert.deepEqual(await migrate(moved.sql, loadMigrations(directory(t, newLayout)), () => {}), { applied: [], current: 4 });
});

test('a database that stopped at the old number still runs the migrations between the old and the new number', async t => {
  const { sql } = await connect(t);
  await migrate(sql, loadMigrations(directory(t, { '0001_create.sql': oldLayout['0001_create.sql'], '0002_late.sql': late })), () => {});
  assert.deepEqual((await migrate(sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0003_next.sql']);
  assert.deepEqual(await versions(sql), [1, 3, 4]);
});

test('only the same name and content under a higher free version counts as a renumbering', async t => {
  const { sql } = await connect(t);
  await migrate(sql, loadMigrations(directory(t, oldLayout)), () => {});
  // Edited while moving: still a version this build does not know.
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { ...newLayout, '0004_late.sql': `${late}\nSELECT 1;` })), () => {}),
    /migration 2 \(late\) that this build does not know/);
  // Same content under another name.
  const { '0004_late.sql': content, ...rest } = newLayout;
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { ...rest, '0004_later.sql': content })), () => {}), /migration 2 \(late\) that this build does not know/);
  // A move to a lower version is not a renumbering either.
  const lower = await connect(t);
  await migrate(lower.sql, loadMigrations(directory(t, newLayout)), () => {});
  await assert.rejects(migrate(lower.sql, loadMigrations(directory(t, oldLayout)), () => {}), /migration 4 \(late\) that this build does not know/);
  assert.deepEqual(await versions(sql), [1, 2, 3]);
  assert.deepEqual(await versions(lower.sql), [1, 3, 4]);
});

test('a renumbering is not recorded when another migration would run out of order', async t => {
  const { sql } = await connect(t);
  const next = 'CREATE TABLE next(id int);';
  await migrate(sql, loadMigrations(directory(t, { '0001_create.sql': oldLayout['0001_create.sql'], '0002_late.sql': late, '0005_next.sql': next })), () => {});
  const build = { '0001_create.sql': oldLayout['0001_create.sql'], '0003_retired.sql': 'SELECT 1;', '0005_next.sql': next, '0006_late.sql': late };
  await assert.rejects(migrate(sql, loadMigrations(directory(t, build)), () => {}), /0003_retired\.sql would run out of order/);
  assert.deepEqual(await versions(sql), [1, 2, 5]);
});

test('control migration 0077 runs once on a database recorded up to 0076 and is re-recorded where it ran as 0051', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const profile = control.find(m => m.name === 'user_profile_and_quiet_hours');
  assert.equal(profile.version, 77);

  const gapped = await connect(t);
  await migrate(gapped.sql, control.filter(m => m !== profile), () => {});
  assert.deepEqual((await migrate(gapped.sql, control, () => {})).applied, [profile.file]);

  // As the build of #122 recorded it: version 51, after 0050 and before 0052.
  const asMerged = await connect(t);
  await migrate(asMerged.sql, control.map(m => m === profile ? { ...m, version: 51, file: '0051_user_profile_and_quiet_hours.sql' } : m).sort((a, b) => a.version - b.version), () => {});
  assert.deepEqual(await migrate(asMerged.sql, control, () => {}), { applied: [], current: control.at(-1).version });
  assert.deepEqual(await versions(asMerged.sql), control.map(m => m.version));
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
