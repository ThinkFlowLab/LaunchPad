// Races the PostgreSQL authority of management commands, start requests and App manifest states decides (W4c): two
// writers on separate PostgreSQL connections act on the same row at once, and exactly one of them wins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { resolveActor } from '../../../../dist/identity/authorization.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { Onboarding } from '../../../../dist/onboarding/service.js';
import { managementFixture } from '../../../fixtures/management-fixture.mjs';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { installed, repositoryRoutes, person } from '../../../fixtures/onboarding-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, auditGet } from '../../../fixtures/identity-copies.mjs';

/** A second control plane store on the same PostgreSQL database, with an SQLite file of its own. */
async function peerStore(t, store, key) {
  const url = new URL(process.env.BOT_TEST_DATABASE_URL);
  url.pathname = '/' + store.pg.pool.options.database;
  const database = new Database({ url: url.toString(), applicationName: 'bot-test-management-peer', max: 2 });
  const peer = await Store.open(':memory:', key, { database });
  t.after(async () => { await peer.closeAsync(); await database.close(); });
  return peer;
}
const outcomes = results => ({ wins: results.filter(row => row.status === 'fulfilled'), misses: results.filter(row => row.status === 'rejected') });

// Both submits come from one control plane; each runs its statements on its own pool connection, and only the unique
// key settles the race.
test('two submits of the same management command at once create one command and execute it once', async t => {
  const { h, admin } = await managementFixture(t);
  const actor = resolveActor(h.store, admin.cookie().slice('bot_session='.length));
  let executions = 0;
  const services = [h.store, h.store].map(store => {
    const svc = new ManagementService(store, new RuleService(store), new TaskCommands(store));
    svc.register('knowledge.revise', { execute: async () => { executions++; await new Promise(resolve => setTimeout(resolve, 50)); return { revised: true }; } });
    return svc;
  });
  const target = { project_id: '101' };
  const input = { operation: 'knowledge.revise', target, arguments: { id: 'fixture-entry', revision: 1, body: 'Raced knowledge' },
    expected_revision: await services[0].revision(target), idempotency_key: 'raced', source_conversation: 'fixture', source_message: 'raced' };
  const receipts = await Promise.all(services.map(svc => svc.submit(actor, input)));
  assert.equal(receipts[0].id, receipts[1].id);
  assert.equal(executions, 1);
  const rows = await h.store.pg.sql`SELECT id, state FROM management_commands WHERE idempotency_key = 'raced'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'succeeded');
  // The same key with other arguments is a different command: refused, never executed.
  await assert.rejects(services[1].submit(actor, { ...input, arguments: { ...input.arguments, body: 'Other knowledge' } }), error => error.code === 'idempotency_conflict');
  assert.equal(executions, 1);
});

test('two super administrators approving one start request at once start the project once; the other finds it closed', async t => {
  const f = await identityFixture(t, { github: true }), { h, admin, state } = f;
  await installed(f, '103'); state.accessible = ['103'];
  repositoryRoutes(f);
  const requester = await person(f, 42, 'admin');
  const ts = new Date().toISOString();
  await seed(h.store, "INSERT INTO onboarding_requests(id,repository_id,application_id,requested_by,requested_at,state,summary,updated_at) VALUES('feedface11330002','103',NULL,?,?,'pending','{}',?)",
    requester.principal, ts, ts);
  const approve = () => admin('/api/management/onboarding-requests/feedface11330002/approve', 'POST', { capability_ceiling: 'issue' });
  const results = await Promise.all([approve(), approve()]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409], JSON.stringify(results.map(result => result.value)));
  assert.equal(results.find(result => result.status === 409).value.error, 'onboarding_request_closed');
  const [request] = await h.store.pg.sql`SELECT state FROM onboarding_requests WHERE id = 'feedface11330002'`;
  assert.equal(request.state, 'approved');
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='onboarding.request_approved' AND resource_id='feedface11330002'")).n, 1);
});

test('two callbacks of one App manifest state: one claims it and converts the code once, the other is refused', async t => {
  const { h } = await managementFixture(t);
  const peer = await peerStore(t, h.store, h.key);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  let conversions = 0;
  const fetcher = async url => {
    if (!String(url).endsWith('/app-manifests/raced-code/conversions')) return new Response('{}', { status: 404 });
    conversions++;
    await new Promise(resolve => setTimeout(resolve, 50));
    return Response.json({ id: 999, slug: 'raced-app', name: 'Raced App', pem, webhook_secret: 'whsec_raced_123456', owner: { login: 'acme', type: 'Organization' } });
  };
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const state = 'd'.repeat(48), account = 'e'.repeat(48), endpoint = 'f'.repeat(48);
  await seed(h.store, "INSERT INTO app_manifest_states(state,user_id,account_id,endpoint_id,expires_at,status) VALUES(?,?,?,?,?,'pending')", state, adminUser.id, account, endpoint, Date.now() + 60_000);
  const { wins, misses } = outcomes(await Promise.allSettled([h.store, peer].map(store => new Onboarding(store, { fetcher }).callback('raced-code', state))));
  assert.equal(wins.length, 1);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason.code, 'manifest_state_invalid_or_used');
  assert.equal(conversions, 1);
  const [row] = await h.store.pg.sql`SELECT status FROM app_manifest_states WHERE state = ${state}`;
  assert.equal(row.status, 'completed');
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM accounts WHERE id = ${account}`)[0].n, 1);
});
