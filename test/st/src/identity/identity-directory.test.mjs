import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { Store } from '../../../../dist/storage/database.js';
import { Database } from '../../../../dist/db/database.js';
import { authorize, assertCurrent, changeAuthority, resolveActor, revision } from '../../../../dist/identity/authorization.js';
import { createSession } from '../../../../dist/identity/users.js';

// Authorization reads the identity directory, an in-memory snapshot of the identity tables in PostgreSQL. Two control
// plane processes share the database: what one revokes reaches the other's snapshot through `NOTIFY identity`, and a
// guarded write that runs before the notification arrives still checks the revocation under a lock.

const waitUntil = async (fn, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
};

// A user who may write tasks in project 101, signed in; `b` is a second process on the same PostgreSQL database.
async function twoProcesses(t) {
  const dir = await mkdtemp(join(tmpdir(), 'identity-directory-')), key = randomBytes(32), path = join(dir, 'a.db');
  const a = await openStore(path, key);
  await seed(a, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','github_app','1',?,'now')", a.secrets.seal({ private_key: 'pem-stub' }, 'account:acc-1'));
  await seed(a, "INSERT INTO repositories VALUES('101','acme/directory','10','acc-1')");
  await seed(a, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-1','member','h','project_admin',1)");
  await seed(a, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-1','u-1','github.com:10','101','project','project_admin',?,'console',NULL,'direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write']), Date.now());
  const { token } = await createSession(a, 'u-1');
  const database = new Database({ url: storeDatabaseUrl(path), applicationName: 'bot-test', max: 4, log: () => {} });
  const b = await Store.open(join(dir, 'b.db'), key, { database });
  t.after(async () => {
    await b.closeAsync(); await database.close();
    await a.closeAsync(); await rm(dir, { recursive: true, force: true });
  });
  const revoke = () => changeAuthority(a, ['u-1'], async sql => {
    await sql`UPDATE scoped_grants SET revoked_at = now() WHERE id = 'g-1'`;
    await a.changes.changed('scoped_grants');
  });
  return { a, b, token, revoke };
}

test('a revocation in one process reaches the other process\'s authorization through the notification', async t => {
  const { a, b, token, revoke } = await twoProcesses(t);
  const actor = resolveActor(b, token), r0 = revision(b, 'u-1');
  authorize(actor, 'tasks.write', { project_id: '101' });
  await revoke();
  // The writer's own snapshot is current once its transaction returns; the other one follows the notification.
  assert.equal(revision(a, 'u-1'), r0 + 1);
  await waitUntil(() => revision(b, 'u-1') === r0 + 1);
  assert.throws(() => assertCurrent(actor), { code: 'capability_forbidden' });
  assert.throws(() => authorize(resolveActor(b, token), 'tasks.write', { project_id: '101' }), { code: 'capability_forbidden' });
});

test('a guarded write locks its principal: a revocation waits for it, and a later write sees the revocation before the notification', async t => {
  const { a, b, token, revoke } = await twoProcesses(t);
  // The second process stops hearing notifications, as if the revocation's had not arrived yet.
  await b.directory.stop();
  const actor = resolveActor(b, token), r0 = revision(b, 'u-1'), guard = () => authorize(actor, 'tasks.write', { project_id: '101' });
  guard();
  // A write that passed its check holds the principal's row; the revocation commits only after it.
  let release, entered;
  const held = new Promise(resolve => { release = resolve; }), inside = new Promise(resolve => { entered = resolve; });
  const write = b.withAuthorizationGuard(guard, () => b.pg.transaction(async () => { entered(); await held; return 'written'; }), 'u-1');
  await inside;
  let revoked = false;
  const revocation = revoke().then(() => { revoked = true; });
  const waiting = async () => Number((await a.pg.sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n);
  for (const end = Date.now() + 5_000; await waiting() < 1;) { if (Date.now() > end) throw new Error('the revocation never waited'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(revoked, false);
  release();
  assert.equal(await write, 'written');
  await revocation;
  assert.equal(revision(a, 'u-1'), r0 + 1);
  // Without the notification the snapshot still has the old revision; the next guarded write reads the row, reloads, and stops.
  assert.equal(revision(b, 'u-1'), r0);
  let ran = false;
  await assert.rejects(b.withAuthorizationGuard(guard, () => b.pg.transaction(async () => { ran = true; }), 'u-1'), { code: 'capability_forbidden' });
  assert.equal(ran, false);
  assert.equal(revision(b, 'u-1'), r0 + 1);
});
