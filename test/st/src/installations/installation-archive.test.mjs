import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { harness, setup, account, testPassword } from '../../../fixtures/helpers.mjs';
import { storeDatabaseUrl, seed } from '../../../fixtures/store.mjs';
import { InstallationSync } from '../../../../dist/app/installations.js';
import { InstallationArchive, archiveInstallationEvent, installationSnapshot, installationExecutionDenied } from '../../../../dist/installations/archive.js';
import { claimInstallationSync, finishInstallationSync } from '../../../../dist/installations/projection.js';
import { InstallationSetup, githubSetupErrorReturnPath, githubSetupReturnPath, untrackedGithubSetupStatus } from '../../../../dist/installations/setup.js';
import { GitHub, appPermissions, appEvents } from '../../../../dist/github/client.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { loadConsole } from '../../../fixtures/console-page.mjs';
import { ProjectRemoval } from '../../../../dist/projects/removal.js';
import { TaskEngine, resumeInstallationWaits } from '../../../../dist/agent/engine.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { explainFailure } from '../../../../dist/agent/failures.js';
import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const ref = { github_host: 'github.com', app_id: '123', installation_id: '77' }, key = 'github.com/123/77';
const target = { id: 10, type: 'Organization', login: 'agent-test-zone' };
const installation = (extra = {}) => ({ id: 77, app_id: 123, account: { ...target }, repository_selection: 'all', permissions: { ...appPermissions }, events: [...appEvents], suspended_at: null, ...extra });
const repo = (id = 101, extra = {}) => ({ id, full_name: `agent-test-zone/project-${id}`, owner: { ...target }, private: true, ...extra });
const created = (extra = {}) => ({ action: 'created', installation: installation(), repositories: [{ id: 101, full_name: repo().full_name }],
  sender: { id: 20, login: 'installer', type: 'User' }, requester: null, ...extra });
const verified = { github_user_id: '20', target_id: '10', repository_ids: null, can_manage: true, authorization_revision: 'verified-1' };

async function fixture(t, options = {}) {
  const state = { installations: [installation()], repositories: { 77: [repo()] }, failures: new Map(), requests: [], before: null, ...options };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture'), path = url.pathname, page = Number(url.searchParams.get('page') || 1);
    state.requests.push(`${req.method} ${path}?page=${page}`);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(status === 204 ? undefined : JSON.stringify(value)); };
    const failure = state.failures.get(path + '?page=' + page) || state.failures.get(path);
    if (failure === 'network') return req.socket.destroy();
    if (failure) { if (failure === 429) res.setHeader('retry-after', '1'); return send({ message: 'fixture failure' }, failure); }
    if (state.before) await state.before(req, url);
    if (path === '/app') return send({ slug: 'fixture-app', owner: target, permissions: appPermissions, events: appEvents });
    if (path === '/rate_limit') return send({});
    if (path === '/app/installations') return send(state.installations.slice((page - 1) * 100, page * 100));
    const detail = /^\/app\/installations\/(\d+)$/.exec(path);
    if (detail) return send(state.detail || state.installations.find(i => String(i.id) === detail[1]) || {}, state.installations.some(i => String(i.id) === detail[1]) ? 200 : 404);
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (mint) return send({ token: 'fixture-install-' + mint[1] }, 201);
    if (path === '/installation/token') return send(undefined, 204);
    if (path === '/installation/repositories') {
      const id = String(req.headers.authorization).replace('Bearer fixture-install-', ''), repositories = state.repositories[id] || [];
      return send({ total_count: repositories.length, repositories: repositories.slice((page - 1) * 100, page * 100) });
    }
    return send({}, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const h = await harness(t), { admin } = await setup(h), a = await account(admin, { type: 'github_app', app_id: '123', private_key: pem, token: undefined });
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const sync = () => new InstallationSync(h.store, apiUrl);
  const hook = (delivery, payload = created(), event = 'installation') => h.hook(a.path, a.secret, delivery, payload, { 'X-GitHub-Event': event });
  const snapshot = () => installationSnapshot(h.store, key);
  // The sync queue and the event archive live in PostgreSQL only.
  const job = async () => (await h.store.pg.sql`SELECT * FROM account_syncs WHERE account_id = ${a.id}`)[0];
  const count = async table => (await h.store.pg.sql`SELECT count(*)::int AS n FROM ${h.store.pg.sql(table)}`)[0].n;
  const archiveUrl = '/api/installations/archive/github.com/123/77';
  return { h, admin, a, state, sync, hook, snapshot, job, count, apiUrl, archiveUrl };
}

test('installation evidence distinguishes target, sender, requester, unknown approver and missing history without granting roles', async t => {
  for (const [name, payload] of [['self', created()], ['approval', created({ requester: { id: 30, login: 'requester', type: 'User' } })],
    ['nullable', created({ requester: null })], ['historical', null]]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      if (payload) assert.equal((await f.hook(name, payload)).status, 200);
      await f.sync().sync(f.a.id);
      const snapshot = (await f.snapshot());
      assert.equal(snapshot.target.id, '10'); assert.equal(snapshot.status, 'active');
      assert.equal(snapshot.evidence.history_missing, !payload);
      assert.equal(snapshot.evidence.sender?.id || null, payload ? '20' : null);
      assert.equal(snapshot.evidence.requester?.id || null, name === 'approval' ? '30' : null);
      assert.deepEqual(snapshot.evidence.approval, { status: 'unknown', label: '批准者未知' });
      assert.ok(!JSON.stringify(snapshot).includes('approved_by'));
      for (const table of ['project_admin_assignments', 'project_admin_organizations']) assert.equal(copyGet(f.h.store, `SELECT count(*) n FROM ${table}`).n, 0);
      const api = await f.admin(f.archiveUrl); assert.equal(api.status, 200); assert.deepEqual(api.value.installation, snapshot);
      assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM repositories').n, 0, 'scope does not activate projects');
    });
  }
});

test('a signed event is archived with its queued sync in one transaction, before the delivery, and retried after a failure', async t => {
  const f = await fixture(t), sql = f.h.store.pg.sql;
  await sql`CREATE FUNCTION fail_installation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rollback'; END $$`;
  await sql`CREATE TRIGGER fail_installation BEFORE INSERT ON installation_events FOR EACH ROW EXECUTE FUNCTION fail_installation()`;
  assert.ok((await f.hook('rollback')).status >= 500);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM deliveries').n, 0);
  for (const table of ['installation_events', 'github_installations', 'account_syncs']) assert.equal(await f.count(table), 0, table);
  await sql`DROP TRIGGER fail_installation ON installation_events`;
  assert.equal((await f.hook('rollback')).status, 200);
  assert.equal((await f.job()).state, 'pending');
  assert.equal((await f.snapshot()).status, 'pending_sync');
  assert.equal(f.state.requests.length, 0, 'control event ingestion never calls GitHub');
});

test('a duplicate is recognized after ordinary delivery cleanup and a process restart; raw evidence is encrypted and retained', async t => {
  const f = await fixture(t), payload = created({ access_token: 'ghs_never_return_this_fixture', private_key: pem });
  // Use a compact unexpected secret field to stay inside this harness webhook size limit.
  delete payload.private_key;
  const first = await f.hook('durable', payload); assert.equal(first.status, 200);
  const before = (await f.snapshot()).projection_version, [event] = await f.h.store.pg.sql`SELECT * FROM installation_events`;
  assert.ok(!event.payload.includes(payload.access_token));
  const raw = f.h.store.secrets.open(event.payload, 'installation-event:' + event.id);
  assert.deepEqual(JSON.parse(Buffer.from(raw.body, 'base64').toString()), payload);
  const ordinary = (await f.admin('/api/events/' + first.value.record_id)).value;
  assert.ok(!JSON.stringify(ordinary).includes(payload.access_token));
  await seed(f.h.store, 'DELETE FROM deliveries'); await seed(f.h.store, 'DELETE FROM processed_deliveries');
  await f.h.stop(); await f.h.start();
  const duplicate = await f.hook('durable', payload); assert.equal(duplicate.value.duplicate, true);
  const endpointId = randomBytes(24).toString('hex');
  await seed(f.h.store, 'INSERT INTO endpoints VALUES(?,?,?)', endpointId, f.a.id, f.h.store.secrets.seal({ value: f.a.secret }, 'endpoint:' + endpointId));
  const other = await f.h.hook(`/hooks/github/${f.a.id}/${endpointId}`, f.a.secret, 'durable', payload, { 'X-GitHub-Event': 'installation' });
  assert.equal(other.value.duplicate, true);
  assert.equal(await f.count('installation_events'), 1);
  assert.equal((await f.snapshot()).projection_version, before);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import {Store} from './dist/storage/database.js';
      import {Database} from './dist/db/database.js';
      import {InstallationSync} from './dist/app/installations.js';
      const database=new Database({url:process.env.FIXTURE_DATABASE_URL,applicationName:'bot-test',max:2});
      const s=await Store.open(process.env.FIXTURE_DB,Buffer.from(process.env.FIXTURE_KEY,'base64'),{database});
      await new InstallationSync(s,process.env.FIXTURE_API).sync(process.env.FIXTURE_ACCOUNT);await s.closeAsync();await database.close();
    `], { env: { ...process.env, FIXTURE_DB: f.h.database, FIXTURE_DATABASE_URL: storeDatabaseUrl(f.h.database), FIXTURE_KEY: f.h.key.toString('base64'), FIXTURE_API: f.apiUrl, FIXTURE_ACCOUNT: f.a.id }, stdio: ['ignore', 'pipe', 'pipe'] });
    let error = ''; child.stderr.on('data', bytes => { error += bytes; }); child.on('error', reject); child.on('exit', code => code === 0 ? resolve(code) : reject(new Error(error)));
  });
  assert.equal(result, 0); assert.equal((await f.snapshot()).status, 'active');
  assert.equal((await f.h.store.pg.sql`SELECT result FROM installation_events`)[0].result, 'synchronized');
  assert.equal((await f.job()).state, 'idle');
  const serialized = JSON.stringify((await f.admin(f.archiveUrl + '/events')).value);
  assert.ok(!serialized.includes(payload.access_token)); assert.ok(!serialized.includes('PRIVATE KEY'));
});

test('pagination failure, 403, rate limiting and network errors keep the last complete scope, then durable retry recovers', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id);
  const last = (await f.snapshot()).last_success_at;
  for (const failure of [403, 429, 'network']) {
    f.state.failures.set('/installation/repositories', failure);
    await assert.rejects(f.sync().sync(f.a.id));
    assert.equal((await f.snapshot()).status, 'active'); assert.equal((await f.snapshot()).completeness, 'error'); assert.equal((await f.snapshot()).last_success_at, last);
    assert.equal(copyGet(f.h.store, 'SELECT installed FROM installed_repositories').installed, 1);
    assert.equal(copyGet(f.h.store, 'SELECT present FROM installation_repositories').present, 1);
  }
  f.state.failures.clear(); f.state.repositories[77] = Array.from({ length: 101 }, (_, index) => repo(1000 + index));
  f.state.failures.set('/installation/repositories?page=2', 500);
  await assert.rejects(f.sync().sync(f.a.id), /github_http_500/);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM installed_repositories').n, 1);
  assert.equal((await f.snapshot()).last_success_at, last);
  assert.deepEqual([(await f.job()).state, (await f.job()).attempts], ['retry', 4]);
  f.state.failures.clear(); await f.h.store.pg.sql`UPDATE account_syncs SET next_attempt = '-infinity'`;
  const worker = f.sync(); worker.start();
  try {
    for (let i = 0; i < 200 && (await f.job()).state !== 'idle'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await f.job()).state, 'idle');
    assert.equal((await f.snapshot()).completeness, 'complete'); assert.equal((await f.snapshot()).error, null);
    assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM installed_repositories WHERE installed=1').n, 101);
  } finally { await worker.close(); }
});

test('an expired processing lease can be recovered and the previous worker cannot commit over its replacement', async t => {
  const f = await fixture(t); await f.hook('lease');
  let release, entered, heldOnce = false;
  const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  f.state.before = async (_req, url) => { if (url.pathname === '/installation/repositories' && !heldOnce) { heldOnce = true; entered(); await held; } };
  const stale = f.sync().sync(f.a.id); await started;
  const other = f.sync(); assert.equal((await other.sync(f.a.id)).status, 'sync_running');
  await f.h.store.pg.sql`UPDATE account_syncs SET lease_until = now() - interval '1 second'`;
  try { assert.equal((await other.sync(f.a.id)).repositories, 1); } finally { release(); }
  await assert.rejects(stale, /github_installation_sync_superseded/);
  assert.equal((await f.job()).state, 'idle');
  assert.equal((await f.snapshot()).status, 'active');
});

test('concurrent claims of one account hold one lease, and one delivery archived twice at once counts once', async t => {
  const f = await fixture(t), contenders = 8;
  // Each claim runs in its own pooled connection, so the transactions really overlap: one wins, the others see its lease.
  const claims = async () => (await Promise.all(Array.from({ length: contenders }, () => claimInstallationSync(f.h.store, f.a.id)))).filter(Boolean);
  const first = await claims();
  assert.equal(first.length, 1);
  assert.deepEqual(await claims(), [], 'a live lease is never claimed again');
  // Once the lease expires, again exactly one contender takes it over, and the expired holder can no longer finish.
  await f.h.store.pg.sql`UPDATE account_syncs SET lease_until = now() - interval '1 second' WHERE account_id = ${f.a.id}`;
  const second = await claims();
  assert.equal(second.length, 1); assert.notEqual(second[0].token, first[0].token);
  await finishInstallationSync(f.h.store, first[0]);
  assert.equal((await f.job()).lease_token, second[0].token);
  await finishInstallationSync(f.h.store, second[0]);
  assert.equal((await f.job()).state, 'idle');

  // The same signed delivery reaching two processes at once: the installation row lock orders them, the later one sees
  // the earlier one's event and reports a duplicate.
  const payload = created(), bytes = Buffer.from(JSON.stringify(payload));
  const results = await Promise.all([0, 1].map(() => archiveInstallationEvent(f.h.store, f.a.id, f.a.endpoints[0].id, 'twice', 'installation', payload, bytes)));
  assert.deepEqual(results.sort(), ['archived', 'duplicate']);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM installation_events WHERE delivery_id = 'twice'`)[0].n, 1);
});

test('two credential configurations for the same App share revocations and cannot commit a stale projection through the other job', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id);
  const second = await account(f.admin, { type: 'github_app', app_id: '123', private_key: pem, token: undefined });
  await f.sync().sync(second.id);
  let release, entered; const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  f.state.before = async (_req, url) => { if (url.pathname === '/installation/repositories') { entered(); await held; } };
  const old = f.sync().sync(f.a.id); await started;
  try {
    await f.h.hook(second.path, second.secret, 'other-credential-suspend', { ...created(), action: 'suspend' }, { 'X-GitHub-Event': 'installation' });
    for (const a of [f.a, second]) assert.equal(await installationExecutionDenied(f.h.store, a.id, '101'), true);
  } finally { release(); }
  await assert.rejects(old, /github_installation_sync_superseded/);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM installed_repositories WHERE installed=1').n, 0);
  assert.equal((await f.snapshot()).status, 'suspended');
});

test('a revocation during an in-flight sync fences the stale result; late created and unverified unsuspend cannot restore execution', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id);
  await f.admin('/api/installations/101/activate', 'POST', {});
  let release, started; const entered = new Promise(resolve => { started = resolve; }), held = new Promise(resolve => { release = resolve; });
  f.state.before = async (_req, url) => { if (url.pathname === '/installation/repositories') { started(); await held; } };
  const old = f.sync().sync(f.a.id); await entered;
  try {
    assert.equal((await f.hook('suspend', { ...created(), action: 'suspend' })).status, 200);
    assert.equal((await f.snapshot()).status, 'suspended'); assert.equal(await installationExecutionDenied(f.h.store, f.a.id, '101'), true);
  } finally { release(); }
  await assert.rejects(old, /github_installation_sync_superseded/); f.state.before = null;
  assert.equal(copyGet(f.h.store, 'SELECT installed FROM installed_repositories').installed, 0);
  await f.hook('late-created'); await f.hook('unsuspend', { ...created(), action: 'unsuspend' });
  assert.equal((await f.snapshot()).status, 'suspended');
  f.state.detail = installation({ suspended_at: '2026-11-07T01:00:00Z' });
  await f.sync().sync(f.a.id); assert.equal((await f.snapshot()).status, 'suspended');
  f.state.detail = installation(); await f.sync().sync(f.a.id);
  assert.equal((await f.snapshot()).status, 'active'); assert.equal(await installationExecutionDenied(f.h.store, f.a.id, '101'), false);
  assert.equal(copyGet(f.h.store, 'SELECT enabled FROM policies').enabled, 0, 'synchronization cannot undo administrative disablement');
  assert.ok(f.state.requests.some(path => path.startsWith('GET /app/installations/77?')), 'suspension recovery uses authoritative reread');
});

test('deleted installation IDs remain terminal and every GitHub operation is fenced after a deletion or removal', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id); await f.admin('/api/installations/101/activate', 'POST', {});
  const github = new GitHub(f.h.store, copyGet(f.h.store, 'SELECT * FROM repositories'), new Redactor(), async () => {}, f.apiUrl);
  await f.hook('deleted', { ...created(), action: 'deleted' });
  const count = f.state.requests.length;
  await assert.rejects(github.request('POST', '/fixture/write'), error => error.code === 'github_installation_access_revoked');
  assert.equal(f.state.requests.length, count);
  const removed = (await f.snapshot()).projection_version;
  assert.equal((await f.hook('deleted', { ...created(), action: 'deleted' })).value.duplicate, true);
  assert.equal((await f.snapshot()).projection_version, removed);
  await f.hook('late-created'); await f.hook('late-unsuspend', { ...created(), action: 'unsuspend' });
  f.state.installations = []; await f.sync().sync(f.a.id); assert.equal((await f.snapshot()).completeness, 'complete');
  f.state.installations = [installation()]; await f.sync().sync(f.a.id);
  assert.equal((await f.snapshot()).status, 'deleted'); assert.equal(copyGet(f.h.store, 'SELECT installed FROM installed_repositories').installed, 0);
});

test('repository removal fences cached GitHub tokens, and an unchanged snapshot leaves the installation revision alone', async t => {
  const f = await fixture(t); await f.hook('domain-created'); await f.sync().sync(f.a.id); await f.admin('/api/installations/101/activate', 'POST', {});
  const version = (await f.snapshot()).projection_version;
  await f.sync().sync(f.a.id); assert.equal((await f.snapshot()).projection_version, version);
  const github = new GitHub(f.h.store, copyGet(f.h.store, 'SELECT * FROM repositories'), new Redactor(), async () => {}, f.apiUrl);
  await f.hook('removed', { action: 'removed', installation: installation(), repositories_removed: [{ id: 101 }], repositories_added: [] }, 'installation_repositories');
  const count = f.state.requests.length;
  await assert.rejects(github.request('POST', '/fixture/write'), error => error.code === 'github_installation_access_revoked');
  assert.equal(f.state.requests.length, count);
  assert.equal((await f.snapshot()).projection_version, version + 1);
  assert.deepEqual([...await f.h.store.pg.sql`SELECT repository_id, present FROM installation_repositories`], [{ repository_id: '101', present: false }]);
});

test('tasks stopped while access was revoked or being re-verified resume once the projection allows the repository, and only then', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id); await f.admin('/api/installations/101/activate', 'POST', {});
  // Tasks as an earlier version left them: stopped at a checkpoint or a GitHub request, then never released.
  const parked = async (number, code = 'github_installation_access_revoked') => {
    const id = randomBytes(12).toString('hex');
    await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,error_code,next_run_at) VALUES(?,'101','task.request','waiting_permission',?,?,?, ?,?)",
      id, 'Review #' + number, number, JSON.stringify({ generic: true, intent: 'review', target: { type: 'issue', number }, request: 'Review issue #' + number }), code, Date.now() + 3600_000);
    await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    return id;
  };
  const task = id => copyGet(f.h.store, 'SELECT status,error_code,next_run_at FROM tasks WHERE id=?', id);
  const resumed = id => copyAll(f.h.store, "SELECT content FROM task_logs WHERE task_id=? AND json_extract(content,'$.type')='queued' AND json_extract(content,'$.code') IS NOT NULL", id).map(row => JSON.parse(row.content));
  const waiting = await parked(1), other = await parked(2, 'github_permission_403'), running = await parked(3);
  // all → selected with an empty removed list: the scope is re-verified and nothing may run until the sync completes.
  await f.hook('selected', { action: 'removed', installation: installation(), repository_selection: 'selected', repositories_added: [], repositories_removed: [] }, 'installation_repositories');
  assert.equal(await installationExecutionDenied(f.h.store, f.a.id, '101'), true);
  await resumeInstallationWaits(f.h.store, () => false);
  assert.equal(task(waiting).status, 'waiting_permission'); assert.equal(resumed(waiting).length, 0);
  f.state.installations[0].repository_selection = 'selected'; await f.sync().sync(f.a.id);
  assert.equal(await installationExecutionDenied(f.h.store, f.a.id, '101'), false);
  // A task that is still stopping is left to its own run; another waiting reason is not this wait's to end.
  await resumeInstallationWaits(f.h.store, id => id === running);
  assert.deepEqual({ ...task(waiting) }, { status: 'queued', error_code: null, next_run_at: 0 });
  assert.deepEqual(resumed(waiting).map(log => [log.code, log.detail]), [['github_installation_access_revoked', '安装同步已确认仓库可以执行，任务自动恢复排队。']]);
  assert.ok(copyGet(f.h.store, "SELECT 1 FROM task_history WHERE task_id=? AND type='installation_resumed' AND actor='framework'", waiting));
  assert.deepEqual([task(other).status, task(other).error_code], ['waiting_permission', 'github_permission_403']);
  assert.equal(task(running).status, 'waiting_permission');
  await resumeInstallationWaits(f.h.store, () => false);
  assert.equal(task(running).status, 'queued'); assert.equal(resumed(waiting).length, 1, 'a resumed task is not resumed again');
  // Suspension and removal are real revocations: the tasks keep waiting through every reconciliation.
  const suspended = await parked(4);
  await f.hook('suspend', { ...created(), action: 'suspend' }); await resumeInstallationWaits(f.h.store, () => false);
  assert.equal(task(suspended).status, 'waiting_permission');
  f.state.detail = installation(); await f.sync().sync(f.a.id); await resumeInstallationWaits(f.h.store, () => false);
  assert.equal(task(suspended).status, 'queued', 'a sync that confirms the installation is active again releases the wait');
  const removed = await parked(5);
  await f.hook('removed', { action: 'removed', installation: installation(), repositories_removed: [{ id: 101 }], repositories_added: [] }, 'installation_repositories');
  f.state.repositories[77] = []; await f.sync().sync(f.a.id); await resumeInstallationWaits(f.h.store, () => false);
  assert.equal(task(removed).status, 'waiting_permission');
});

test('a newly started engine releases installation waits left by an earlier process and runs them through its checkpoints', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id); await f.admin('/api/installations/101/activate', 'POST', {});
  const id = randomBytes(12).toString('hex');
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,error_code) VALUES(?,'101','task.request','waiting_permission','Review #1',1,?,'github_installation_access_revoked')",
    id, JSON.stringify({ generic: true, intent: 'review', target: { type: 'issue', number: 1 }, request: 'Review issue #1' }));
  await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
  const manager = { call: async (_method, path, body) => path.endsWith('/parallel') ? { parallel: body.tasks } : { repository_id: '101', state: 'failed', generation: 1, computer: {} } };
  const engine = new TaskEngine(f.h.store, manager, f.apiUrl, undefined, acceptanceFixture); t.after(() => engine.close());
  await engine.tick(); assert.ok(engine.active.has(id), 'the released task is claimed on the same tick'); await engine.active.get(id);
  const task = copyGet(f.h.store, 'SELECT status,error_code FROM tasks WHERE id=?', id);
  // Past the installation checkpoint the task stops on what it needs next (here, a model for the project).
  assert.deepEqual({ ...task }, { status: 'waiting_configuration', error_code: 'model_not_configured' });
  assert.equal(explainFailure('github_installation_access_revoked', 'waiting_permission').automatic, true);
  assert.match(explainFailure('github_installation_access_revoked', 'waiting_permission').action, /自动继续/);
});

test('scope contraction with empty removed, new repositories, renames and owner transfers reconcile without changing hidden or disabled settings', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id);
  await f.admin('/api/installations/101/activate', 'POST', {}); await f.admin('/api/installations/101/disable', 'POST', {});
  await f.admin('/api/installations/101', 'DELETE', {});
  await f.hook('selected', { action: 'removed', installation: installation(), repository_selection: 'selected', repositories_added: [], repositories_removed: [] }, 'installation_repositories');
  assert.equal((await f.snapshot()).execution_blocked, true);
  f.state.installations[0].repository_selection = 'selected'; f.state.repositories[77] = [];
  await f.sync().sync(f.a.id);
  assert.equal(copyGet(f.h.store, 'SELECT present FROM installation_repositories').present, 0);
  assert.equal((await f.snapshot()).repository_selection, 'selected');
  f.state.repositories[77] = [repo(101, { full_name: 'agent-test-zone/renamed' }), repo(202)];
  await f.sync().sync(f.a.id);
  assert.deepEqual({ ...copyGet(f.h.store, 'SELECT full_name,hidden,installed FROM installed_repositories WHERE repository_id=?', '101') },
    { full_name: 'agent-test-zone/renamed', hidden: 1, installed: 1 });
  assert.equal(copyGet(f.h.store, 'SELECT enabled FROM policies').enabled, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM repositories').n, 1);
  const nextTarget = { id: 11, login: 'new-owner', type: 'User' };
  f.state.installations.push(installation({ id: 88, account: nextTarget }));
  f.state.repositories[77] = [repo(202)]; f.state.repositories[88] = [repo(101, { full_name: 'new-owner/renamed', owner: nextTarget })];
  await f.sync().sync(f.a.id);
  assert.equal(copyGet(f.h.store, 'SELECT owner_id FROM repositories').owner_id, '11');
  assert.equal(copyGet(f.h.store, 'SELECT hidden FROM installed_repositories WHERE repository_id=?', '101').hidden, 1);
  assert.equal(await installationExecutionDenied(f.h.store, f.a.id, '101'), false);
  f.state.installations[1].account.login = 'renamed-owner';
  await f.hook('rename-target', { action: 'renamed', installation: { id: 88 }, account: f.state.installations[1].account, target_type: 'User',
    changes: { login: { from: 'new-owner' } }, sender: { id: 20, login: 'installer' } }, 'installation_target');
  await f.sync().sync(f.a.id);
  assert.equal((await installationSnapshot(f.h.store, 'github.com/123/88')).target.login, 'renamed-owner');
});

test('zero-repository installations remain independent records, and deleting projects or credentials preserves audit facts', async t => {
  const f = await fixture(t, { repositories: { 77: [] } });
  await f.hook('empty'); await f.sync().sync(f.a.id);
  assert.equal((await f.snapshot()).status, 'active'); assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM installed_repositories').n, 0);
  f.state.repositories[77] = [repo()]; await f.sync().sync(f.a.id); await f.admin('/api/installations/101/activate', 'POST', {});
  // Exercise the actual project-removal service; the fixture answers 404 for a direct repository read.
  const removal = new ProjectRemoval(f.h.store, f.sync());
  const removed = await removal.api({ role: 'super_admin', id: 'fixture' }, 'DELETE', new URL('http://local/api/installations/101/removal'), { confirm: true });
  assert.equal(removed.deleted, true);
  await seed(f.h.store, 'DELETE FROM deliveries'); await seed(f.h.store, 'DELETE FROM processed_deliveries');
  assert.equal((await f.admin('/api/accounts/' + f.a.id, 'DELETE', { confirm: true })).status, 200);
  assert.equal(await f.count('installation_events'), 1);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM installation_repositories').n, 1);
  assert.equal((await f.snapshot()).target.id, '10');
  assert.equal((await f.admin(f.archiveUrl)).status, 200);
  assert.equal((await f.admin(f.archiveUrl + '/sync', 'POST', {})).status, 409);
});

test('OAuth, Setup and webhook converge for all six arrival orders and duplicate callbacks attach to existing work', async t => {
  for (const order of ['OSW', 'OWS', 'SOW', 'SWO', 'WOS', 'WSO']) await t.test(order, async t => {
    const f = await fixture(t), setup = new InstallationSetup(f.h.store, { verifyInstallation: async (session, lookup) => session === 'verified-session' && lookup.installation_id === '77' ? verified : null });
    const intent = await setup.begin(f.a.id);
    for (const step of order) {
      if (step === 'O') await setup.bindIdentity(intent.state, 'verified-session');
      if (step === 'S') {
        const result = await setup.callback(intent.state, '77', 'install');
        assert.ok(['waiting_identity', 'waiting_sync'].includes(result.status));
      }
      if (step === 'W') await f.hook('permutation-' + order);
    }
    assert.equal((await setup.resume(intent.state)).status, 'waiting_sync');
    const generation = (await f.job()).generation;
    assert.equal((await setup.callback(intent.state, '77', 'install')).status, 'waiting_sync');
    assert.equal((await f.job()).generation, generation);
    await f.sync().sync(f.a.id);
    assert.deepEqual(await setup.callback(intent.state, '77', 'install'), { contract_version: 1, status: 'ready' });
    await assert.rejects(setup.callback(intent.state, '88', 'install'), error => error.code === 'installation_callback_conflict');
    assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM project_admin_organizations').n, 0);
  });
});

test('unverified setup, forged installation IDs, requests awaiting approval and cross-tenant readers disclose no scope', async t => {
  const f = await fixture(t); await f.sync().sync(f.a.id);
  const setup = new InstallationSetup(f.h.store), intent = await setup.begin(f.a.id);
  assert.deepEqual(await setup.callback(intent.state, '999', 'install'), { contract_version: 1, status: 'waiting_identity' });
  await setup.bindIdentity(intent.state, 'unverified');
  await assert.rejects(setup.resume(intent.state), error => error.code === 'installation_forbidden');
  const request = await setup.begin(f.a.id); await setup.bindIdentity(request.state, 'unverified');
  assert.equal((await setup.callback(request.state, '', 'request')).status, 'waiting_approval');
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM github_installations').n, 1);
  const wrongTarget = new InstallationSetup(f.h.store, { verifyInstallation: async () => verified }), wrongIntent = await wrongTarget.begin(f.a.id, '11');
  await wrongTarget.bindIdentity(wrongIntent.state, 'otherwise-valid');
  await assert.rejects(wrongTarget.callback(wrongIntent.state, '77', 'install'), error => error.code === 'installation_forbidden');
  const anonymous = new InstallationArchive(f.h.store);
  await assert.rejects(anonymous.getInstallationSnapshot('not-verified', ref), error => error.code === 'installation_forbidden');
  const identity = { verifyInstallation: async (session, lookup) => session === 'own-session' && lookup.installation_id === '77' ? verified : null };
  const archive = new InstallationArchive(f.h.store, identity);
  assert.equal((await archive.getInstallationSnapshot('own-session', ref)).target.id, '10');
  await assert.rejects(archive.getInstallationSnapshot('other-session', ref), error => error.code === 'installation_forbidden');
  await assert.rejects(archive.getInstallationSnapshot('own-session', { ...ref, installation_id: '88' }), error => error.code === 'installation_forbidden');
  const subset = new InstallationArchive(f.h.store, { verifyInstallation: async () => ({ ...verified, repository_ids: ['999'], can_manage: false }) });
  assert.deepEqual((await subset.listInstallationRepositories('subset', ref)).repositories, []);
  await assert.rejects(subset.getInstallationSnapshot('subset', ref), error => error.code === 'installation_target_access_required');
  await assert.rejects(subset.requestInstallationSync('subset', ref), error => error.code === 'installation_forbidden');
  const pass = testPassword(), member = f.h.client();
  await f.admin('/api/users', 'POST', { username: 'tenant-admin', password: pass, repository_ids: ['101'] });
  await member('/api/auth/login', 'POST', { username: 'tenant-admin', password: pass });
  for (const path of ['/api/installations/archive', f.archiveUrl, f.archiveUrl + '/events', f.archiveUrl + '/repositories']) assert.equal((await member(path)).status, 403);
  // InstallationSetup.callback() keeps strict 400 validation for missing/invalid state.
  await assert.rejects(setup.callback('', '77', 'install'), error => error.status === 400 && error.code === 'invalid_installation_state');
  await assert.rejects(setup.callback('forged-state', '77', 'install'), error => error.status === 400 && error.code === 'invalid_installation_state');
  const syncBefore = await f.job();
  // HTTP browser callback without state 303-redirects to a friendly console notice without triggering sync or disclosing scope.
  const untracked = await fetch(f.h.admin + '/onboarding/github/setup?installation_id=77', { redirect: 'manual' });
  assert.equal(untracked.status, 303);
  assert.equal(untracked.headers.get('location'), githubSetupReturnPath('untracked'));
  assert.equal(untracked.headers.get('cache-control'), 'no-store');
  assert.equal(untracked.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(await untracked.text(), '');
  const untrackedRequest = await fetch(f.h.admin + '/onboarding/github/setup?setup_action=request', { redirect: 'manual' });
  assert.equal(untrackedRequest.status, 303);
  assert.equal(untrackedRequest.headers.get('location'), githubSetupReturnPath('untracked_request'));
  assert.equal(await untrackedRequest.text(), '');
  // Malformed/expired state, missing parameters, or forbidden verification 303-redirect with stable setup_error codes instead of raw JSON.
  for (const query of ['?state=forged&installation_id=77', '', '?installation_id=77&setup_action=bogus', '?installation_id=not-numeric&setup_action=install']) {
    const failed = await fetch(f.h.admin + '/onboarding/github/setup' + query, { redirect: 'manual' });
    assert.equal(failed.status, 303, query);
    assert.equal(failed.headers.get('location'), githubSetupErrorReturnPath('invalid_installation_state'), query);
    assert.equal(failed.headers.get('cache-control'), 'no-store', query);
    assert.equal(failed.headers.get('referrer-policy'), 'no-referrer', query);
    assert.equal(await failed.text(), '', query);
  }
  const forbiddenCallback = await fetch(f.h.admin + '/onboarding/github/setup?state=' + intent.state + '&installation_id=999&setup_action=install', { redirect: 'manual' });
  assert.equal(forbiddenCallback.status, 303);
  assert.equal(forbiddenCallback.headers.get('location'), githubSetupErrorReturnPath('installation_forbidden'));
  assert.equal(await forbiddenCallback.text(), '');
  assert.deepEqual(await f.job(), syncBefore);
});

test('the setup URL sends the browser back to the console instead of leaving it on a JSON page', async t => {
  const f = await fixture(t);
  assert.equal(githubSetupReturnPath('waiting_sync'), '/?github_setup=waiting_sync#/identity');
  assert.equal(githubSetupReturnPath('ready'), '/?github_setup=ready#/identity');
  assert.equal(githubSetupReturnPath('untracked'), '/?github_setup=untracked#/identity');
  assert.equal(githubSetupErrorReturnPath('invalid_installation_state'), '/?setup_error=invalid_installation_state#/identity');
  assert.equal(untrackedGithubSetupStatus('77', 'install'), 'untracked');
  assert.equal(untrackedGithubSetupStatus('77', 'update'), 'untracked');
  assert.equal(untrackedGithubSetupStatus('', 'request'), 'untracked_request');
  assert.equal(untrackedGithubSetupStatus('', 'install'), null);
  assert.equal(untrackedGithubSetupStatus('77', 'bogus'), null);
  const setup = new InstallationSetup(f.h.store), intent = await setup.begin(f.a.id);
  const response = await fetch(f.h.admin + '/onboarding/github/setup?state=' + intent.state + '&installation_id=77&setup_action=install', { redirect: 'manual' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), githubSetupReturnPath('waiting_identity'));
  const body = await response.text();
  assert.equal(body, '');
  const reqIntent = await setup.begin(f.a.id);
  const reqResponse = await fetch(f.h.admin + '/onboarding/github/setup?state=' + reqIntent.state + '&setup_action=request', { redirect: 'manual' });
  assert.equal(reqResponse.status, 303);
  assert.equal(reqResponse.headers.get('location'), githubSetupReturnPath('waiting_approval_identity'));
  assert.equal(await reqResponse.text(), '');
});

test('verified consumers can request durable synchronization before the first webhook, while invalid signatures leave no installation facts', async t => {
  const f = await fixture(t), archive = new InstallationArchive(f.h.store, { verifyInstallation: async () => verified });
  const invalid = await f.h.hook(f.a.path, 'wrong-fixture-secret', 'invalid', created(), { 'X-GitHub-Event': 'installation' });
  assert.equal(invalid.status, 401); assert.equal(await f.count('installation_events'), 0);
  const pending = await archive.getInstallationSnapshot('verified-session', ref);
  assert.equal(pending.target.id, '10'); assert.equal(pending.status, 'pending_sync'); assert.equal(pending.execution_blocked, true);
  const request = await archive.requestInstallationSync('verified-session', ref); assert.equal(request.status, 'pending');
  assert.equal((await f.job()).state, 'pending');
  await f.sync().sync(f.a.id);
  assert.equal((await archive.getInstallationSnapshot('verified-session', ref)).status, 'active');
  assert.deepEqual((await archive.listInstallationRepositories('verified-session', ref)).repositories.map(row => [row.repository_id, row.present]), [['101', true]]);
});

test('the archive view displays evidence and unknowns without credentials or a fabricated approver', async t => {
  const f = await fixture(t); await f.hook('view', created({ requester: { id: 30, login: 'requester' } })); await f.sync().sync(f.a.id);
  const connections = (await f.admin('/api/github/connections')).value, snapshot = await f.snapshot();
  const view = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'], (_method, path) => {
    if (path === '/api/github/connections') return [200, connections];
    if (path === '/api/installations/archive') return [200, { installations: [snapshot] }];
    return [404, { error: 'not_found' }];
  });
  view.run("me={role:'super_admin'};var archiveCards;");
  await view.run("settingsCards.installations().then(value=>{archiveCards=value;})");
  // Expand all levels in the unified Bot -> Organization -> Repository table so archive evidence is mounted.
  view.run("archiveCards[0].querySelector('[data-testid=github-toggle-all]').listeners.click[0]({ stopPropagation() {} });");
  const text = view.run("(function text(nodes){return nodes.map(node=>node.textContent+' '+text(node.children)).join(' ')})(archiveCards)");
  for (const expected of ['agent-test-zone', 'installer', 'requester', '批准者未知']) assert.ok(text.includes(expected), text);
  assert.ok(!text.includes('PRIVATE KEY')); assert.ok(!text.includes('fixture-install-77'));
});

test('the archive attributes each installation to the account that owns it, without widening who may read it', async t => {
  const f = await fixture(t); await f.hook('owner', created()); await f.sync().sync(f.a.id);
  // The owning account is the row's own column, so the installation card can name the account it belongs to.
  const list = await f.admin('/api/installations/archive');
  assert.equal(list.status, 200);
  assert.deepEqual(list.value.installations.map(row => row.account_id), [f.a.id]);
  assert.equal((await f.admin(f.archiveUrl)).value.installation.account_id, f.a.id);
  // A historical row with no recorded owner says null; it is never attributed to whichever account is nearest.
  await seed(f.h.store, "UPDATE github_installations SET account_id='' WHERE ref=?", key);
  assert.equal((await f.snapshot()).account_id, null);
  assert.deepEqual((await f.admin('/api/installations/archive')).value.installations.map(row => row.account_id), [null]);
  // New attribution field changes no gate: signed-out callers and ordinary members still cannot read the archive.
  const signedOut = await f.h.client()('/api/installations/archive');
  assert.equal(signedOut.status, 401);
  assert.ok(!JSON.stringify(signedOut.value).includes(f.a.id));
  const pass = testPassword(), member = f.h.client();
  await f.admin('/api/users', 'POST', { username: 'archive-member', password: pass, repository_ids: ['101'] });
  await member('/api/auth/login', 'POST', { username: 'archive-member', password: pass });
  for (const path of ['/api/installations/archive', f.archiveUrl]) {
    const denied = await member(path);
    assert.equal(denied.status, 403, path);
    assert.ok(!JSON.stringify(denied.value).includes(f.a.id), path);
  }
});
