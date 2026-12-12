import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seed } from '../../../fixtures/store.mjs';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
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
