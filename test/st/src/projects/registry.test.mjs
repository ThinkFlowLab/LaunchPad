import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account } from '../../../fixtures/helpers.mjs';
import { clearAbandonedRemovals, markRemoving, registerRepository, removalMark, renameRepositories, unmarkRemoving } from '../../../../dist/projects/registry.js';
import { pgFault, seed } from '../../../fixtures/store.mjs';
import { auditAll, copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

// Project registration and its account in PostgreSQL (src/projects/registry.ts): what two requests on the same project
// leave behind, and what a start or a switch that fails in SQLite takes back. Every case also checks the SQLite copy.

const installed = async (h, accountId, id, name = `fixture/project-${id}`) => await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
  VALUES(?,?,?,'10','fixture',0,1,?) ON CONFLICT DO NOTHING`, accountId, id, name, new Date().toISOString());
const registered = async h => [...await h.store.pg.sql`SELECT id, full_name, account_id FROM repositories ORDER BY id`];
const copied = h => copyAll(h.store, 'SELECT id, full_name, account_id FROM repositories ORDER BY id').map(row => ({ ...row }));

async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h);
  const source = await account(admin), target = await account(admin, { name: 'Target account' });
  return { h, admin, source, target };
}

test('two starts of the same repository register it once; the later one gets 409 repository_exists', async t => {
  const { h, admin, source } = await fixture(t);
  await installed(h, source.id, '101');
  const results = await Promise.all([1, 2].map(() => admin('/api/installations/101/activate', 'POST', { account_id: source.id })));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409], JSON.stringify(results.map(result => result.value)));
  assert.equal(results.find(result => result.status === 409).value.error, 'repository_exists');
  assert.deepEqual(await registered(h), [{ id: '101', full_name: 'fixture/project-101', account_id: source.id }]);
  assert.deepEqual(copied(h), await registered(h));
  assert.equal(copyGet(h.store, "SELECT count(*) AS n FROM policies WHERE repository_id='101'").n, 1);
});

test('the database refuses a second registration of the same repository, or of its name in another case', async t => {
  const { h, source } = await fixture(t);
  const conflict = error => error.status === 409 && error.code === 'repository_exists';
  const twice = await Promise.allSettled([1, 2].map(() => registerRepository(h.store, { id: '301', full_name: 'fixture/same', owner_id: '10', account_id: source.id })));
  assert.deepEqual(twice.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.ok(conflict(twice.find(result => result.status === 'rejected').reason));
  await assert.rejects(registerRepository(h.store, { id: '302', full_name: 'FIXTURE/Same', owner_id: '10', account_id: source.id }), conflict);
  await assert.rejects(registerRepository(h.store, { id: '303', full_name: 'fixture/other', owner_id: '10', account_id: 'missing' }),
    error => error.status === 404 && error.code === 'account_not_found');
  assert.deepEqual(copied(h), await registered(h));
});

test('a start whose policy insert fails rolls back registration and leaves the SQLite copies unchanged', async t => {
  const { h, admin, source } = await fixture(t);
  await installed(h, source.id, '101');
  await h.store.pg.sql`ALTER TABLE policies ADD CONSTRAINT refuse_policy CHECK (repository_id <> '101')`;
  const refused = await admin('/api/installations/101/activate', 'POST', { account_id: source.id });
  assert.ok(refused.status >= 500, JSON.stringify(refused));
  assert.deepEqual(await registered(h), []);
  assert.deepEqual(copied(h), []);
  await h.store.pg.sql`ALTER TABLE policies DROP CONSTRAINT refuse_policy`;
  assert.equal((await admin('/api/installations/101/activate', 'POST', { account_id: source.id })).status, 201);
});

test('two switches of one project to the same account move it once; the later one finds it moved', async t => {
  const { h, admin, source, target } = await fixture(t);
  await installed(h, source.id, '101'); await installed(h, target.id, '101');
  assert.equal((await admin('/api/installations/101/activate', 'POST', { account_id: source.id })).status, 201);
  const results = await Promise.all([1, 2].map(() => admin('/api/repositories/101/account', 'PATCH', { account_id: target.id })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409], JSON.stringify(results.map(result => result.value)));
  assert.equal(results.find(result => result.status === 409).value.error, 'account_unchanged');
  assert.deepEqual(await registered(h), [{ id: '101', full_name: 'fixture/project-101', account_id: target.id }]);
  assert.deepEqual(copied(h), await registered(h));
  assert.deepEqual((await auditAll(h.store, "SELECT resource_id FROM audit WHERE action='repository.account_switched'")).map(row => row.resource_id), [`${source.id} -> ${target.id}`]);
});

test('a switch whose audit fails leaves the project on its account', async t => {
  const { h, admin, source, target } = await fixture(t);
  await installed(h, source.id, '101'); await installed(h, target.id, '101');
  assert.equal((await admin('/api/installations/101/activate', 'POST', { account_id: source.id })).status, 201);
  const allow = await pgFault(h.store, 'refuse_switch_audit', 'INSERT ON audit', 'refused by the test', "NEW.action = 'repository.account_switched'");
  const refused = await admin('/api/repositories/101/account', 'PATCH', { account_id: target.id });
  assert.ok(refused.status >= 500, JSON.stringify(refused));
  assert.deepEqual(await registered(h), [{ id: '101', full_name: 'fixture/project-101', account_id: source.id }]);
  assert.deepEqual(copied(h), await registered(h));
  await allow();
  assert.equal((await admin('/api/repositories/101/account', 'PATCH', { account_id: target.id })).status, 200);
  assert.deepEqual(await registered(h), [{ id: '101', full_name: 'fixture/project-101', account_id: target.id }]);
});

test('an account deleted while one of its repositories starts: either the start or the deletion is refused', async t => {
  const { h, admin, source } = await fixture(t);
  await installed(h, source.id, '101');
  const [start, removal] = await Promise.all([admin('/api/installations/101/activate', 'POST', { account_id: source.id }),
    admin(`/api/accounts/${source.id}`, 'DELETE', { confirm: true })]);
  const accounts = [...await h.store.pg.sql`SELECT id FROM accounts WHERE id = ${source.id}`];
  if (start.status === 201) {
    assert.deepEqual([removal.status, removal.value.error], [409, 'account_has_projects']);
    assert.equal(accounts.length, 1);
    assert.deepEqual((await registered(h)).map(row => row.id), ['101']);
  } else {
    assert.equal(removal.status, 200, JSON.stringify(removal.value));
    assert.equal(accounts.length, 0);
    assert.deepEqual(await registered(h), []);
  }
  assert.deepEqual(copied(h), await registered(h));
  assert.deepEqual(copyAll(h.store, 'SELECT id FROM accounts ORDER BY id').map(row => row.id), [...await h.store.pg.sql`SELECT id FROM accounts ORDER BY id`].map(row => row.id));
});

test('renames follow the listing, except to a name another project still holds', async t => {
  const { h, admin, source } = await fixture(t);
  for (const id of ['101', '102']) { await installed(h, source.id, id); assert.equal((await admin(`/api/installations/${id}/activate`, 'POST', { account_id: source.id })).status, 201); }
  await renameRepositories(h.store, source.id, [
    { id: '101', full_name: 'Fixture/Project-102', owner_id: '10' },
    { id: '102', full_name: 'fixture/renamed', owner_id: '11' },
  ]);
  assert.deepEqual((await registered(h)).map(row => row.full_name), ['fixture/project-101', 'fixture/renamed']);
  assert.deepEqual(copied(h), await registered(h));
  // Once the other project moved away, the name is free on the next listing.
  await renameRepositories(h.store, source.id, [{ id: '101', full_name: 'Fixture/Project-102', owner_id: '10' }]);
  assert.deepEqual((await registered(h)).map(row => row.full_name), ['Fixture/Project-102', 'fixture/renamed']);
});

// The removal fence: what started work for the project first (and locked its row FOR SHARE) commits before the mark; what
// starts after the mark sees it. One removal at a time, in any process; an abandoned mark goes at the next reconcile.
test('the removal mark waits for work that locked the project first, then fences out new work and a second removal', async t => {
  const { h, source } = await fixture(t);
  await registerRepository(h.store, { id: '401', full_name: 'fixture/fenced', owner_id: '10', account_id: source.id });
  const mark = () => h.store.pg.transaction(sql => removalMark(sql, '401'));
  let entered, release;
  const inside = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const starter = h.store.pg.transaction(async sql => { const found = await removalMark(sql, '401'); entered(); await held; return found; });
  await inside;
  let marked = false;
  const marking = markRemoving(h.store, '401', 'engine-a').then(() => { marked = true; });
  const waiting = async () => Number((await h.store.pg.sql`SELECT count(*) AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n);
  for (const end = Date.now() + 5_000; await waiting() < 1;) { if (Date.now() > end) throw new Error('the mark never waited'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(marked, false);
  release();
  assert.equal(await starter, null);
  await marking;
  assert.equal(await mark(), 'engine-a');
  assert.equal(h.store.directory.project('401')?.removing_by, 'engine-a');
  // A second removal is refused, by another instance or by the same one.
  for (const owner of ['engine-b', 'engine-a']) await assert.rejects(markRemoving(h.store, '401', owner), { code: 'repository_deleting' });
  // Only the instance that marked the project ends its removal.
  await unmarkRemoving(h.store, '401', 'engine-b');
  assert.equal(await mark(), 'engine-a');
  // engine-a is no running engine (it holds no instance lock): the reconcile clears its mark.
  await clearAbandonedRemovals(h.store);
  assert.equal(await mark(), null);
  assert.equal(h.store.directory.project('401')?.removing_by, null);
  assert.equal(await h.store.pg.transaction(sql => removalMark(sql, 'missing')), undefined);
});
