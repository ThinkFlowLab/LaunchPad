import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { releaseTestStores, seed } from '../../../fixtures/store.mjs';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { discardTestDatabase, testDatabase } from '../../../fixtures/postgres.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

function databases(t) {
  const root = mkdtempSync(join(tmpdir(), 'test-database-fixture-')), stores = new Set();
  t.after(() => { for (const store of stores) store.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    async open(name) {
      const key = randomBytes(32), path = join(root, name), store = await fixtureStore(path, key);
      stores.add(store); return { store, key, path };
    },
    close(store) { store.close(); stores.delete(store); },
  };
}
test('fixtures clone independent PostgreSQL databases without creating a SQLite file', async t => {
  const f = databases(t), first = await f.open('first'), second = await f.open('second');
  assert.notDeepEqual(first.key, second.key);
  for (const { store, path } of [first, second]) {
    assert.ok((await store.pg.sql`SELECT 1 FROM schema_migrations LIMIT 1`).length);
    assert.equal(existsSync(path), false);
  }
  await seed(first.store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('fixture','fixture','github_app','1','{}','now')");
  assert.equal(copyGet(first.store, 'SELECT count(*) n FROM accounts').n, 1);
  assert.equal(copyGet(second.store, 'SELECT count(*) n FROM accounts').n, 0);
});

test('schema fixtures generate current timestamps and reopening retains that database instead of reseeding it', async t => {
  const now = Date.parse('2026-02-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = databases(t), first = await f.open('first'), roles = store => copyAll(store, 'SELECT id,created_at FROM service_roles ORDER BY id');
  assert.ok(roles(first.store).length > 0);
  assert.ok(roles(first.store).every(row => row.created_at === new Date(now).toISOString()));
  t.mock.timers.tick(60_000);
  const second = await f.open('second');
  assert.ok(roles(second.store).every(row => row.created_at === new Date(now + 60_000).toISOString()));
  await seed(first.store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('kept','kept','github_app','1','{}','now')");
  f.close(first.store);
  const reopened = await fixtureStore(first.path, first.key);
  try {
    assert.equal(copyGet(reopened, "SELECT count(*) n FROM accounts WHERE id='kept'").n, 1);
    assert.ok(roles(reopened).every(row => row.created_at === new Date(now).toISOString()));
  } finally { reopened.close(); }
});

test('file teardown waits for synchronous store closes before draining the reset clients', async () => {
  const store = await fixtureStore(':memory:', randomBytes(32));
  const closing = Promise.withResolvers(), resume = Promise.withResolvers(), events = [];
  const close = store.pg.close.bind(store.pg);
  store.pg.close = async () => {
    closing.resolve();
    await resume.promise;
    await close();
    events.push('database closed');
  };
  store.close();
  await closing.promise;
  const teardown = releaseTestStores().then(() => events.push('stores released'));
  resume.resolve();
  await Promise.all([teardown, store.closeAsync()]);
  assert.deepEqual(events, ['database closed', 'stores released']);
});

test('pooled testDatabase reuses clean databases, resets rows/sequences/seed rows, and isolates concurrent handles', async t => {
  const a = await testDatabase(null), b = await testDatabase(null);
  t.after(async () => { await b.drop(); });
  assert.notEqual(a.name, b.name);
  let oidA;
  const sqlA = postgres(a.url, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    oidA = (await sqlA`SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`)[0].oid;
    await sqlA`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('pool-a','Pool A','bot_account','{}',now())`;
    await sqlA`ANALYZE accounts`;
    await sqlA`SELECT nextval('task_queue_seq')`;
    await sqlA`UPDATE channel_result_cursor SET sequence = 77 WHERE id = 1`;
  } finally { await sqlA.end(); }
  await a.drop();

  const c = await testDatabase(null);
  t.after(async () => { await c.drop(); });
  const sqlC = postgres(c.url, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    const oidC = (await sqlC`SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`)[0].oid;
    if (process.env.BOT_TEST_DATABASE_POOL === '1') {
      assert.equal(c.name, a.name, 'clean released database is recycled');
      assert.equal(oidC, oidA, 'recycled database keeps the same PostgreSQL OID without re-cloning');
    }
    assert.equal((await sqlC`SELECT count(*)::int AS n FROM accounts`)[0].n, 0);
    const [stats] = await sqlC`SELECT pg_relation_size(c.oid)::int AS bytes, c.reltuples::int AS tuples,
      (SELECT count(*)::int FROM pg_statistic WHERE starelid = c.oid) AS stats
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'accounts'`;
    assert.equal(stats.bytes, 0, 'VACUUM truncates empty touched tables back to zero heap bytes');
    assert.equal(stats.stats, 0, 'pg_statistic entries from earlier ANALYZE are cleared');
    assert.ok(stats.tuples <= 0, `planner tuple estimate resets after clear_stats (got ${stats.tuples})`);
    assert.equal((await sqlC`SELECT last_value FROM pg_sequences WHERE schemaname = 'public' AND sequencename = 'task_queue_seq'`)[0].last_value, null);
    assert.equal(Number((await sqlC`SELECT sequence FROM channel_result_cursor WHERE id = 1`)[0].sequence), 0);
    assert.equal((await sqlC`SELECT count(*)::int AS n FROM model_catalog_snapshot WHERE id = 1`)[0].n, 1);
  } finally { await sqlC.end(); }
});

test('a dirty database slot can only be claimed again after DROP succeeds', async () => {
  const slot = { name: 'dirty_slot', isSlot: true, ready: true, claimed: true };
  const dropping = Promise.withResolvers();
  const release = discardTestDatabase({ unsafe: () => dropping.promise }, slot);
  assert.equal(slot.claimed, true, 'another fixture cannot clone the same name while DROP is pending');
  dropping.resolve();
  await release;
  assert.equal(slot.ready, false, 'the next owner needs a fresh clone');
  assert.equal(slot.claimed, false);

  const failed = { ...slot, ready: true, claimed: true };
  await discardTestDatabase({ unsafe: async () => { throw new Error('DROP failed'); } }, failed);
  assert.equal(failed.claimed, true, 'a failed DROP must not release the name');
});

test('pooled testDatabase fails closed and drops databases mutated by DDL or schema_migrations edits', async t => {
  const ddl = await testDatabase(null);
  let oidDdl;
  const sqlDdl = postgres(ddl.url, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    oidDdl = (await sqlDdl`SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`)[0].oid;
    await sqlDdl.unsafe(`CREATE FUNCTION leaked_pool_fn() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
      CREATE TRIGGER leaked_pool_tr BEFORE INSERT ON settings FOR EACH ROW EXECUTE FUNCTION leaked_pool_fn()`);
  } finally { await sqlDdl.end(); }
  await ddl.drop();

  const afterDdl = await testDatabase(null);
  let oidAfterDdl;
  const sqlMig = postgres(afterDdl.url, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    oidAfterDdl = (await sqlMig`SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`)[0].oid;
    assert.notEqual(oidAfterDdl, oidDdl, 'DDL-mutated database must be dropped and replaced, never recycled');
    assert.equal((await sqlMig`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'leaked_pool_tr'`)[0].n, 0);
    await sqlMig`INSERT INTO schema_migrations(version, name, checksum) VALUES (999999, 'tampered_fixture', 'deadbeef')`;
  } finally { await sqlMig.end(); }
  await afterDdl.drop();

  const afterMig = await testDatabase(null);
  t.after(async () => { await afterMig.drop(); });
  const sqlClean = postgres(afterMig.url, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    const oidAfterMig = (await sqlClean`SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`)[0].oid;
    assert.notEqual(oidAfterMig, oidAfterDdl, 'schema_migrations-mutated database must be dropped and replaced, never recycled');
    assert.equal((await sqlClean`SELECT count(*)::int AS n FROM schema_migrations WHERE version = 999999`)[0].n, 0);
  } finally { await sqlClean.end(); }
});
