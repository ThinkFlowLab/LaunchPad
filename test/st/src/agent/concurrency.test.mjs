import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { harness, setup, account, repository, testPassword, pinLegacyTaskConfiguration } from '../../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { piRuntime } from '../../../../dist/agent/pi.js';
import { treeSha } from '../../../../dist/agent/common.js';
import { explainFailure } from '../../../../dist/agent/failures.js';
import { Onboarding } from '../../../../dist/onboarding/service.js';
import { loadConsole } from '../../../fixtures/console-page.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';
const commit = 'a'.repeat(40), tree = treeSha([]);
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
// Issue reviews on one repository whose agents keep working until the test lets each one finish.
// holdReaps: release requests wait until that many have arrived, so tasks finishing together overlap in their release.
async function fixture(t, { holdReaps = 0, beforeQueue = null } = {}) {
  const comments = new Map();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname, send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const issue = /\/issues\/(\d+)(\/.*)?$/.exec(path);
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path.endsWith('/git/ref/heads/main')) return send({ object: { sha: commit } });
    if (path.endsWith('/git/commits/' + commit)) return send({ sha: commit, tree: { sha: tree } });
    if (path.endsWith('/git/trees/' + tree)) return send({ sha: tree, tree: [], truncated: false });
    if (path.endsWith('/labels')) return send([]);
    if (issue && !issue[2]) return send({ id: Number(issue[1]), number: Number(issue[1]), state: 'open', title: 'Issue ' + issue[1], body: 'Please review.' });
    if (issue?.[2] === '/comments') {
      const list = comments.get(issue[1]) || []; comments.set(issue[1], list);
      if (req.method !== 'POST') return send(list);
      const value = { id: Number(issue[1]) * 100 + list.length, body: JSON.parse(raw).body, user: { id: 999 }, html_url: 'https://github.invalid/c' }; list.push(value); return send(value, 201);
    }
    if (issue?.[2] === '/labels') return send([]);
    return send({}, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  // Each task's first agent poll waits for finish(issue); reached(issue) resolves once that task's agent is working.
  const gates = new Map(), gate = number => { if (!gates.has(number)) { let reach, release; gates.set(number, { reached: new Promise(r => { reach = r; }), released: new Promise(r => { release = r; }), reach, release }); } return gates.get(number); };
  t.after(() => { for (const g of gates.values()) g.release(); });
  const calls = [], heldReaps = [];
  let h;
  const manager = { call: async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.endsWith('/parallel')) return { parallel: body.tasks };
    if (!path.endsWith('/execute')) return { repository_id: '101', state: 'ready', generation: 1, desired: 'ready', revision: 1 };
    const request = body.request;
    if (request.type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
    if (request.type === 'workspace_snapshot') return { ok: true, result: { tree_sha: request.tree_sha } };
    if (request.type === 'workspace_finalize') return { ok: true, result: { tree_sha: tree, local_sha: commit, files: [] } };
    if (request.type === 'workspace_agent_start') return { ok: true, result: { started: true } };
    if (['workspace_agent_gateway', 'workspace_agent_config', 'workspace_context'].includes(request.type)) return { ok: true, result: { written: true } };
    if (request.type === 'workspace_agent_poll') {
      const taskRow = copyGet(h.store, 'SELECT object_number FROM tasks WHERE workspace_id=?', request.workspace_id)
        ?? copyGet(h.store, "SELECT t.object_number FROM role_instances r JOIN tasks t ON t.id=r.task_id WHERE json_extract(r.runtime,'$.workspace_id')=?", request.workspace_id);
      const number = taskRow.object_number, g = gate(number);
      g.reach(); await g.released;
      return { ok: true, result: { state: 'completed', result: { submitted: true, submission_name: 'post_review', submission: { summary: 'Reviewed.', findings: [], recommendation: 'comment' } } } };
    }
    if (request.type === 'reap' && holdReaps && copyGet(h.store, 'SELECT 1 FROM tasks WHERE workspace_id=?', request.workspace_id)) {
      await new Promise(resolve => { heldReaps.push(resolve); if (heldReaps.length >= holdReaps) heldReaps.forEach(release => release()); setTimeout(resolve, 3000); });
    }
    return { ok: true, result: {} };
  } };
  let engine;
  h = await harness(t, manager, store => ({ engine: engine = new TaskEngine(store, manager, 'http://127.0.0.1:' + server.address().port, undefined, acceptanceFixture) }));
  t.after(() => engine.close());
  const { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'fixture-model-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, model_id: model.id });
  await beforeQueue?.({h,admin,model});
  for (const number of [1, 2, 3]) await h.hook(a.path, a.secret, 'issue-' + number, { repository: { id: 101 }, action: 'opened', issue: { number, title: 'Issue ' + number, body: 'Please review.' } });
  await pinLegacyTaskConfiguration(h.store);
  const task = number => copyGet(h.store, 'SELECT * FROM tasks WHERE object_number=?', number);
  const statuses = () => [1, 2, 3].map(number => task(number).status);
  const finish = async number => { const id = task(number).id; gate(number).release(); await engine.active.get(id); };
  return { h, admin, engine, calls, task, statuses, finish, reached: number => gate(number).reached };
}

test('with nothing configured a repository runs one task at a time and the next waits for the first to end', async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.reached(1); await f.engine.tick(); await settle();
  assert.deepEqual(f.statuses(), ['running', 'queued', 'queued']); assert.equal(f.engine.active.size, 1);
  let activity = (await f.admin('/api/environments/101')).value;
  assert.deepEqual(activity.running_tasks.map(task => task.id), [f.task(1).id]);
  assert.deepEqual(activity.queued_tasks.map(task => task.id), [f.task(2).id, f.task(3).id]);
  assert.deepEqual(f.calls.filter(c => c.path.endsWith('/parallel')).map(c => c.body), [{ tasks: 1 }]);
  await f.finish(1); await f.engine.tick(); await f.reached(2);
  assert.deepEqual(f.statuses(), ['succeeded', 'running', 'queued']);
  activity = (await f.admin('/api/environments/101')).value;
  assert.deepEqual(activity.running_tasks.map(task => task.id), [f.task(2).id]);
  assert.deepEqual(activity.queued_tasks.map(task => task.id), [f.task(3).id]);
  // A task alone on its computer clears it when it ends.
  const reaps = f.calls.filter(c => c.body?.request?.type === 'reap' && c.body.request.workspace_id === f.task(1).workspace_id);
  assert.deepEqual(reaps.map(c => [c.body.request.workspace_id, c.body.request.idle]), [[f.task(1).workspace_id, true]]);
  await f.finish(2); await f.engine.tick(); await f.reached(3); await f.finish(3);
  assert.deepEqual(f.statuses(), ['succeeded', 'succeeded', 'succeeded']);
});

test('no task starts on a computer while it is rebuilt with new default resources', async t => {
  const f = await fixture(t);
  await seed(f.h.store, "INSERT INTO environment_operations VALUES('refresh-1','101','refresh','{}','pending',NULL)");
  await f.engine.tick(); await settle();
  assert.deepEqual(f.statuses(), ['queued', 'queued', 'queued']); assert.equal(f.engine.active.size, 0);
  await seed(f.h.store, "UPDATE environment_operations SET state='completed' WHERE id='refresh-1'");
  await f.engine.tick(); await f.reached(1); await f.finish(1);
  assert.equal(f.task(1).status, 'succeeded');
});

test('a project concurrency of 2 runs two tasks at once in their own workspaces and keeps the third queued', async t => {
  const f = await fixture(t);
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 2 })).status, 200);
  await f.engine.tick(); await Promise.all([f.reached(1), f.reached(2)]); await f.engine.tick(); await settle();
  assert.deepEqual(f.statuses(), ['running', 'running', 'queued']);
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM tasks WHERE status='running' AND phase='model'").n, 2);
  assert.notEqual(f.task(1).workspace_id, f.task(2).workspace_id);
  assert.deepEqual(copyAll(f.h.store, 'SELECT task_id FROM task_claims ORDER BY task_id').map(r => r.task_id), [f.task(1).id, f.task(2).id].sort());
  // The manager was told to admit two runner calls before the second task's first one.
  const parallel = f.calls.findIndex(c => c.path.endsWith('/parallel') && c.body.tasks === 2);
  const secondTask = f.calls.findIndex(c => c.body?.request?.workspace_id === f.task(2).workspace_id);
  assert.ok(parallel >= 0 && parallel < secondTask);
  // The first to end leaves the other running and ends only its own processes; the third then starts.
  await f.finish(1);
  const taskWorkspaces = () => new Set([1, 2, 3].map(n => f.task(n).workspace_id).filter(Boolean));
  assert.deepEqual(f.calls.filter(c => c.body?.request?.type === 'reap' && taskWorkspaces().has(c.body.request.workspace_id)).map(c => [c.body.request.workspace_id, c.body.request.idle]), [[f.task(1).workspace_id, undefined]]);
  await f.engine.tick(); await f.reached(3);
  assert.deepEqual(f.statuses(), ['succeeded', 'running', 'running']);
  await f.finish(2); await f.finish(3);
  assert.deepEqual(f.calls.filter(c => c.body?.request?.type === 'reap' && taskWorkspaces().has(c.body.request.workspace_id)).map(c => c.body.request.idle), [undefined, undefined, true]);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) AS n FROM task_claims').n, 0);
});

test('of two tasks that finish together, exactly one clears the computer', async t => {
  const f = await fixture(t, { holdReaps: 2 });
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 2 })).status, 200);
  await f.engine.tick(); await Promise.all([f.reached(1), f.reached(2)]);
  // Both releases are in flight at the same time: each task still sees the other as running.
  await Promise.all([f.finish(1), f.finish(2)]);
  const taskWs = new Set([f.task(1).workspace_id, f.task(2).workspace_id]);
  const reaps = f.calls.filter(c => c.body?.request?.type === 'reap' && taskWs.has(c.body.request.workspace_id)).map(c => c.body.request);
  assert.equal(reaps.length, 2); assert.deepEqual(reaps.map(r => r.idle).sort(), [true, undefined]);
  assert.deepEqual(reaps.map(r => r.workspace_id).sort(), [f.task(1).workspace_id, f.task(2).workspace_id].sort());
  assert.deepEqual(f.statuses(), ['succeeded', 'succeeded', 'queued']);
});

test('a project without its own value follows the global default, and each task checks only its own claim', async t => {
  const f = await fixture(t);
  assert.equal((await f.admin('/api/settings', 'PATCH', { task_concurrency: 2 })).status, 200);
  assert.equal((await f.admin('/api/repositories/101')).value.policy.task_concurrency, null);
  await f.engine.tick(); await Promise.all([f.reached(1), f.reached(2)]);
  assert.deepEqual(f.statuses(), ['running', 'running', 'queued']);
  // Revoking one task's claim stops that task only.
  await seed(f.h.store, 'DELETE FROM task_claims WHERE task_id=?', f.task(2).id);
  await f.finish(2); await f.finish(1);
  assert.deepEqual([f.task(1).status, f.task(2).status, f.task(2).error_code], ['succeeded', 'cancelled', 'task_claim_revoked']);
  // An explicit project value wins over the default; clearing it returns to the default.
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 1 })).value.policy.task_concurrency, 1);
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: null })).value.policy.task_concurrency, null);
  for (const value of [0, 33, 2.5, '2']) assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: value })).status, 400);
});

test('only super administrators read and change global settings; project administrators set their own project only', async t => {
  const h = await harness(t, undefined, { imageTag: 'v9.9.9' }), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101'); await repository(admin, a.id, '202');
  // Without a manager the default computer resources cannot be read.
  assert.deepEqual((await admin('/api/settings')).value, {
    settings: {
      task_concurrency: 1,
      task_concurrency_bounds: [1, 32],
      platform_task_concurrency: null,
      platform_task_concurrency_bounds: [1, 256],
      platform_capacity_summary: {
        enabled_projects: 2,
        project_overrides_count: 0,
        effective_concurrency_sum: 2,
        review_reserved_slots_sum: 0,
        running_tasks: 0,
        nominal_cpus_sum: null,
        nominal_memory_mb_sum: null,
        host_cpus: null,
        host_memory_mb: null,
      },
      project_tools_quota_gb: 20,
      project_tools_quota_bounds: [1, 200],
      eval_task_bank_ui: false,
      computer_defaults: null,
      assistant_computers: null,
    },
    version: { image_tag: 'v9.9.9', source: 'image' },
  });
  assert.equal((await admin('/api/settings', 'PATCH', { computer_defaults: { cpus: 1 } })).status, 503);
  // Nor are there assistant computers without a manager and the HOME volume (#457).
  assert.equal((await admin('/api/settings', 'PATCH', { assistant_computers: { idle_minutes: 5 } })).status, 503);
  assert.equal((await admin('/api/assistant-computers')).status, 503);
  for (const value of [0, 33, 1.5, '2', null]) assert.equal((await admin('/api/settings', 'PATCH', { task_concurrency: value })).status, 400);
  assert.equal((await admin('/api/settings', 'PATCH', { task_concurrency: 4 })).value.settings.task_concurrency, 4);
  assert.ok((await auditGet(h.store, "SELECT 1 FROM audit WHERE action='settings.updated'")));
  // The experimental eval task-bank console (#83) ships dark: off until a super admin opts in, and
  // only then does the super-admin /api/auth/me payload grow the flag (other sessions never see it).
  assert.equal((await admin('/api/auth/me')).value.eval_task_bank_ui, false);
  assert.equal((await admin('/api/settings', 'PATCH', { eval_task_bank_ui: 'yes' })).status, 400);
  assert.equal((await admin('/api/settings', 'PATCH', { eval_task_bank_ui: true })).value.settings.eval_task_bank_ui, true);
  assert.equal(h.store.settings.get('eval.task_bank_ui'), true);
  assert.equal((await admin('/api/auth/me')).value.eval_task_bank_ui, true);
  assert.equal((await admin('/api/settings', 'PATCH', { eval_task_bank_ui: false })).value.settings.eval_task_bank_ui, false);
  assert.equal((await admin('/api/auth/me')).value.eval_task_bank_ui, false);
  const password = testPassword();
  await admin('/api/users', 'POST', { username: 'project-admin', password, role: 'project_admin', repository_ids: ['101'] });
  const member = h.client(); assert.equal((await member('/api/auth/login', 'POST', { username: 'project-admin', password })).status, 200);
  assert.equal((await member('/api/settings')).status, 403);
  assert.equal((await member('/api/settings', 'PATCH', { task_concurrency: 8 })).status, 403);
  assert.equal((await member('/api/settings', 'PATCH', { eval_task_bank_ui: true })).status, 403);
  assert.equal((await member('/api/version')).status, 403);
  assert.equal((await admin('/api/settings')).value.settings.task_concurrency, 4);
  // A project admin's identity payload stays byte-identical to its pre-flag shape: no flag key at all.
  assert.equal('eval_task_bank_ui' in (await member('/api/auth/me')).value, false);
  const own = await member('/api/repositories/101/policy', 'PATCH', { task_concurrency: 3 });
  assert.equal(own.status, 200); assert.equal(own.value.policy.task_concurrency, 3); assert.equal(own.value.task_concurrency_default, 4);
  assert.equal((await member('/api/repositories/202/policy', 'PATCH', { task_concurrency: 3 })).status, 403);
  assert.equal((await member('/api/repositories/202')).status, 403);
});

test('the version comes from the image tag; a source run reports no tag instead of the package version', async t => {
  const tagged = await harness(t, undefined, { imageTag: 'sha-0123456789ab' }), { admin } = await setup(tagged);
  assert.deepEqual((await admin('/api/version')).value, { image_tag: 'sha-0123456789ab', source: 'image' });
  for (const imageTag of [undefined, '', '  ']) {
    const source = await harness(t, undefined, { imageTag }), { admin: other } = await setup(source), response = await other('/api/version');
    assert.deepEqual(response.value, { image_tag: null, source: 'source' }); assert.doesNotMatch(JSON.stringify(response.value), /0\.1\.0/);
  }
});

const settingsScripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'];
// What a fresh deployment answers: nothing verified, no tunnel token, no App and no models.
function emptyDeployment(path) {
  if (path === '/api/onboarding') return [200, { public_address: null, tunnel: { available: true, token_configured: false, origin: 'http://webhook:8791', state: 'waiting_token', routes: [] }, app: null, model_id: null }];
  if (path === '/api/accounts') return [200, { accounts: [] }];
  if (path === '/api/models') return [200, { models: [] }];
  throw new Error('Unexpected request: ' + path);
}
test('the global settings page shows the running tag or a source run and saves the default concurrency', async () => {
  let version = { image_tag: 'v9.9.9', source: 'image' }, saved = null;
  const page = loadConsole(settingsScripts, (method, path, body) => {
    if (path === '/api/settings' && method === 'PATCH') { saved = body; return [200, { settings: { task_concurrency: body.task_concurrency, task_concurrency_bounds: [1, 32] }, version }]; }
    if (path === '/api/settings') return [200, { settings: { task_concurrency: 1, task_concurrency_bounds: [1, 32] }, version }];
    return emptyDeployment(path);
  });
  const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
  page.run("me = { id: 'admin-1', role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/computers'");
  await page.run('renderSettings(renderVersion)');
  assert.match(text(page.$('settings-panel')), /v9\.9\.9/); assert.doesNotMatch(text(page.$('settings-panel')), /0\.1\.0/);
  const form = page.$('settings-panel').querySelector('form'), value = form.querySelectorAll('input').find(input => input.name === 'task_concurrency');
  assert.equal(String(value.value), '1'); value.value = '3'; value.checkValidity = () => true;
  await form.listeners.submit[0]({ preventDefault() {} });
  assert.deepEqual(saved, { task_concurrency: 3 });
  version = { image_tag: null, source: 'source' }; await page.run('renderSettings(renderVersion)');
  assert.match(text(page.$('settings-panel')), /源码运行/); assert.doesNotMatch(text(page.$('settings-panel')), /0\.1\.0|v0\.1\.3/);
});

test('global settings switch to a registered App through the wizard API, updating its webhook without returning credentials', async t => {
  let hook = null;
  const fetcher = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/app/hook/config' && init.method === 'PATCH') { hook = JSON.parse(init.body); return new Response('{}'); }
    if (path === '/app/hook/config') return new Response(JSON.stringify(hook));
    if (path === '/app') return new Response(JSON.stringify({ id: 456, slug: 'second-app' }));
    if (path === '/app/installations') return new Response(JSON.stringify([{ id: 1 }, { id: 2 }]));
    return new Response('{}', { status: 404 });
  };
  const h = await harness(t, undefined, store => ({ onboarding: new Onboarding(store, { fetcher }) })), { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), webhookSecret = randomBytes(24).toString('hex');
  const app = (await admin('/api/accounts', 'POST', { name: 'Second App', type: 'github_app', app_id: '456', private_key: privateKey, webhook_secret: webhookSecret })).value.account;
  // The webhook goes to the verified address, so an App is not switched before one exists.
  assert.notEqual((await admin('/api/onboarding/use-app', 'POST', { account_id: app.id, update_webhook: true })).status, 201);
  assert.equal((await admin('/api/onboarding')).value.app, null); assert.equal(hook, null);
  await h.store.settings.set('onboarding.public', { origin: 'https://hooks.example.com', checked_at: new Date().toISOString() });
  const used = await admin('/api/onboarding/use-app', 'POST', { account_id: app.id, update_webhook: true });
  assert.equal(used.status, 201);
  assert.deepEqual(hook, { url: `https://hooks.example.com${app.endpoints[0].webhook_path}`, content_type: 'json' });
  assert.deepEqual(used.value.app, { account_id: app.id, app_id: '456', slug: 'second-app', installations: 2, webhook_url: hook.url, install_url: 'https://github.com/apps/second-app/installations/select_target' });
  const visible = JSON.stringify([used.value, (await admin('/api/onboarding')).value, (await admin('/api/accounts')).value]);
  for (const secret of [privateKey, webhookSecret]) assert.ok(!visible.includes(secret));
});

// One deployment as the global settings page sees it; every request that changes something is recorded in `sent`.
function deployment() {
  const state = {
    onboarding: { public_address: { origin: 'https://hooks.example.com', checked_at: '2026-10-27T00:00:00.000Z' },
      tunnel: { available: true, token_configured: true, origin: 'http://webhook:8791', state: 'connected', routes: [] },
      app: { account_id: 'a1', app_id: '123', slug: 'first-app', installations: 1, webhook_url: 'https://old.example.com/hooks/github/a1/e1' }, model_id: 'm1',
      // 公网接入页的只读登录卡读的就是这一次 /api/onboarding 的 github_login，不另外取接口。
      github_login: { enabled: true, client_id: 'Iv1.console', secret_configured: true, origin: 'https://hooks.example.com', origin_source: 'public_address',
        callback_url: 'https://hooks.example.com/auth/github/callback', account_id: null, application_type: 'github_app', migration_required: true, source: 'wizard' } },
    accounts: [{ id: 'a1', name: 'First App', type: 'github_app', app_id: '123', credentials_configured: true, endpoints: [{ webhook_path: '/hooks/github/a1/e1' }] },
      { id: 'a2', name: 'Second App', type: 'github_app', app_id: '456', credentials_configured: true, endpoints: [] },
      { id: 'b1', name: 'Token account', type: 'bot_account', app_id: null, credentials_configured: false, endpoints: [] }],
    models: [{ id: 'm1', repository_id: null, provider_name: 'one', model_name: 'default-model', api_url: 'https://one.example.com/v1', key_configured: true, version: 1 },
      { id: 'm2', repository_id: null, provider_name: 'two', model_name: 'second-model', api_url: 'https://two.example.com/v1', key_configured: true, version: 1 },
      { id: 'p1', repository_id: '101', model_name: 'project-model', api_url: 'https://three.example.com/v1', key_configured: true, version: 1 }] };
  const sent = [];
  const respond = (method, path, body) => {
    if (method !== 'GET') sent.push([method, path, body]);
    if (method === 'GET' && path.startsWith('/api/models/catalog?')) return [200, {catalog:{revision:0,fetched_at:null,last_attempt_at:null,last_error:null,rejected:0,skipped:0,source:'https://models.dev/api.json',entries:0},entries:[],total:0,next_offset:null}];
    const { onboarding } = state;
    if (path === '/api/settings') return [200, { settings: { task_concurrency: 2, task_concurrency_bounds: [1, 32] }, version: { image_tag: 'v9.9.9', source: 'image' } }];
    if (path === '/api/onboarding') return [200, onboarding];
    if (path === '/api/public-board/report-schedule' && method === 'GET') {
      return [200, { schedule: { timezone: 'Asia/Shanghai', weekday: 1, time: '00:00', auto_rollover: true, current_period_key: '2026-W53', current_period_label: '12/28 – 1/3', current_period_locks_at: '2027-01-03T16:00:00.000Z' }, can_configure: true }];
    }
    if (path === '/api/accounts') return [200, { accounts: state.accounts }];
    if (path === '/api/models' && method === 'GET') return [200, { models: state.models }];
    if (path === '/api/onboarding/address') { onboarding.public_address = { origin: body.origin, checked_at: '2026-10-27T01:00:00.000Z' }; return [201, { public_address: onboarding.public_address }]; }
    if (path === '/api/onboarding/tunnel') { onboarding.tunnel = { ...onboarding.tunnel, token_configured: !body.revoke, state: body.revoke ? 'waiting_token' : 'connected' }; return [201, { tunnel: onboarding.tunnel }]; }
    if (path === '/api/onboarding/use-app') { onboarding.app = { account_id: body.account_id, app_id: '456', slug: 'second-app', installations: 2, webhook_url: onboarding.public_address.origin + '/hooks/github/a2/e2' }; return [201, { app: onboarding.app }]; }
    if (path === '/api/onboarding/model') { onboarding.model_id = body.model_id; return [201, { model_id: body.model_id }]; }
    if (path === '/api/models/provider' && method === 'POST') { const model = { id:'m3',repository_id:body.repository_id,api_url:body.api_url,model_name:body.model_names[0],key_configured:true,version:1 }; state.models.push(model); return [201,{models:[model]}]; }
    const id = /^\/api\/models\/(\w+)$/.exec(path)?.[1], model = state.models.find(row => row.id === id);
    if (model && method === 'GET') return [200, { model: { ...model, used_by: [{ repository_id: '101', full_name: 'fixture/one' }], role_used_by: [], onboarding_default: onboarding.model_id === id } }];
    if (model && method === 'PATCH') { Object.assign(model, { ...body, version: model.version + 1 }); return [200, { model }]; }
    if (model && method === 'DELETE') {
      state.models = state.models.filter(row => row !== model); if (onboarding.model_id === id) onboarding.model_id = null;
      return [200, { ok: true, cleared_repository_ids: ['101'] }];
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
  return { state, sent, respond };
}

test('global settings change the wizard settings and shared models without a project page or token echo', async () => {
  const { sent, respond } = deployment(), page = loadConsole(settingsScripts, respond);
  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; var reloads = 0; reloadProject = async () => { reloads++; };");
  const panel = page.$('settings-panel'), text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
  // Each category has its own address and draws only its own cards.
  const open = async key => { page.run(`location.hash = '#/settings/${key}'`); await page.run('renderSettings(renderVersion)'); };
  // #1039: settings cards are h2 under the page h1, and a card's own sub-sections are h3. The fake DOM cannot select
  // two tags in one query, so walk the tree and keep document order instead of concatenating one level after the other.
  const headingNodes = () => {
    const found = [], walk = node => { for (const child of node.children) { if (/^H[1-6]$/.test(child.tagName)) found.push(child); walk(child); } };
    walk(panel); return found;
  };
  // A card title is the first child of a card the page put directly into its content; a sub-section heading sits deeper
  // and is not a card, so the titles stay comparable across categories.
  const cards = () => headingNodes()
    .filter(node => node.parentElement?.tagName === 'SECTION' && node.parentElement.parentElement === panel.querySelector('.project-content'))
    .map(node => node.textContent);
  const section = title => panel.querySelectorAll('section').find(node => (node.querySelector('h2') || node.querySelector('h3'))?.textContent === title);
  const buttons = (node, caption) => node.querySelectorAll('button').filter(b => b.textContent === caption);
  const submit = form => form.listeners.submit[0]({ preventDefault() {} }), view = page.run('confirmView');
  const confirm = async opening => { await settle(); await submit(view.querySelector('form')); await opening; };
  await page.run('renderSettings(renderVersion)');
  assert.deepEqual(panel.querySelectorAll('.project-nav a').map(node => [node.textContent, node.href]), [
    ['公网接入', '#/settings/access'], ['GitHub 接入', '#/settings/github'], ['飞书接入', '#/settings/feishu'],
    ['共享模型', '#/settings/models'], ['平台助手与记忆', '#/settings/assistant'], ['工作电脑与工具', '#/settings/computers'], ['计算节点与 SSH', '#/settings/nodes'],
    ['组织与用户', '#/settings/organizations'], ['监控与存储', '#/settings/storage'], ['角色意见箱', '#/settings/feedback'],
  ]);
  assert.equal(panel.querySelector('.project-nav a[aria-current=page]').textContent, '公网接入');
  assert.deepEqual(cards(), ['公网 HTTPS 地址', '公开看板独立域名', '项目周报封存与切周时间', 'Cloudflare Tunnel', 'GitHub 登录（只读）']);
  assert.equal(panel.querySelector('[data-testid=settings-rerun-onboarding]').href, '#/settings/onboarding');
  // The category's old address (#/settings/general, 常规) still opens the first settings category.
  await open('general'); assert.equal(panel.querySelector('.project-nav a[aria-current=page]').textContent, '公网接入'); assert.deepEqual(cards(), ['公网 HTTPS 地址', '公开看板独立域名', '项目周报封存与切周时间', 'Cloudflare Tunnel', 'GitHub 登录（只读）']);
  await open('work-computers');
  assert.equal(panel.querySelector('.project-nav a[aria-current=page]').textContent, '工作电脑与工具');
  assert.equal(panel.querySelector('.project-subtabs a[aria-current=page]').textContent, '默认规格与并发');
  assert.deepEqual(cards(), ['同时运行的任务', '默认资源', '当前运行版本']);
  assert.match(text(section('当前运行版本')), /v9\.9\.9/);
  assert.equal(String(section('同时运行的任务').querySelector('input').value), '2');
  await open('access'); assert.deepEqual(cards(), ['公网 HTTPS 地址', '公开看板独立域名', '项目周报封存与切周时间', 'Cloudflare Tunnel', 'GitHub 登录（只读）']);
  // 登录配置在这页只读，值来自同一次 /api/onboarding；没有输入框，只有一条去「GitHub 接入 → GitHub 登录」的链接。
  assert.match(text(section('GitHub 登录（只读）')), /Iv1\.console/);
  assert.match(text(section('GitHub 登录（只读）')), /控制台保存/);
  assert.equal(section('GitHub 登录（只读）').querySelectorAll('input, select, textarea, button').length, 0);
  // One-time wizard steps stay in the wizard: nothing here creates an App or installs one.
  assert.ok(!panel.querySelectorAll('button').some(b => /创建|安装|跳过|manifest/i.test(b.textContent)));

  // The public address is checked again through the wizard API; the App card then flags the webhook left on the old address.
  const origin = section('公网 HTTPS 地址').querySelector('input'); origin.value = 'https://new.example.com';
  await submit(section('公网 HTTPS 地址').querySelector('form'));
  assert.deepEqual(sent.at(-1), ['POST', '/api/onboarding/address', { origin: 'https://new.example.com' }]);
  assert.match(text(section('公网 HTTPS 地址')), /已检查并保存 https:\/\/new\.example\.com/);

  // A pasted command is sent once and never drawn back; revoking asks first.
  const token = Buffer.from(JSON.stringify({ a: 'account', t: 'tunnel', s: 'secret-part' })).toString('base64');
  section('Cloudflare Tunnel').querySelector('input').value = `cloudflared tunnel run --token ${token}`;
  await submit(section('Cloudflare Tunnel').querySelector('form'));
  assert.deepEqual(sent.at(-1), ['POST', '/api/onboarding/tunnel', { token: `cloudflared tunnel run --token ${token}` }]);
  assert.ok(!text(panel).includes(token)); assert.ok(panel.querySelectorAll('input').every(node => !String(node.value).includes(token)));
  assert.match(text(section('Cloudflare Tunnel')), /已保存 tunnel token/);
  await confirm(buttons(section('Cloudflare Tunnel'), '撤销 token')[0].listeners.click[0]());
  assert.deepEqual(sent.at(-1), ['POST', '/api/onboarding/tunnel', { revoke: true }]);
  assert.match(text(section('Cloudflare Tunnel')), /未配置/); assert.equal(buttons(section('Cloudflare Tunnel'), '撤销 token').length, 0);

  // The accounts category merges bot accounts and installation archives into the unified Bot -> Org -> Repo table,
  // followed by the wizard's App (flagging the webhook left on the old address), the GitHub login editor and rate limits.
  await open('accounts'); assert.deepEqual(cards(), ['机器人与组织仓库', '系统初始化使用的 GitHub App', 'GitHub 登录', '平台排队限流状态', 'GitHub 请求额度']);
  // The login editor is the wizard's own form, drawn from the same /api/onboarding answer.
  assert.match(text(section('GitHub 登录')), /当前登录仍使用历史遗留的 GitHub App 凭据/);
  assert.equal(section('GitHub 登录').querySelectorAll('button').filter(b => b.textContent === '保存登录配置').length, 1);
  const app = () => section('系统初始化使用的 GitHub App');
  assert.match(text(app()), /webhook 不在当前公网地址下/);
  assert.deepEqual(section('机器人与组织仓库').querySelectorAll('tr.gh-account-row .gh-account-name').map(node => node.textContent), ['First App', 'Second App', 'Token account']);
  assert.match(text(section('机器人与组织仓库')), /凭据已撤销/); assert.ok(buttons(section('机器人与组织仓库'), '新增账号').length);
  // Only registered GitHub Apps are offered; switching writes the webhook to the verified address.
  const apps = app().querySelectorAll('li');
  assert.deepEqual(apps.map(row => row.querySelector('button').textContent), ['重新检查', '改用此 App']);
  await confirm(apps[1].querySelector('button').listeners.click[0]());
  assert.deepEqual(sent.at(-1), ['POST', '/api/onboarding/use-app', { account_id: 'a2', update_webhook: true }]);
  assert.match(text(app()), /已改用 Second App/); assert.match(text(app()), /second-app/);
  assert.doesNotMatch(text(app()), /webhook 不在当前公网地址下/);

  // The default is picked among shared models with a key; project models are not offered or listed.
  await open('models'); assert.deepEqual(cards(), ['默认共享模型', '平台共享模型']);
  const choices = () => section('默认共享模型').querySelector('select').children.map(option => option.value);
  assert.deepEqual(choices(), ['', 'm1', 'm2']); assert.doesNotMatch(text(panel), /project-model/);
  section('默认共享模型').querySelector('select').value = 'm2'; await submit(section('默认共享模型').querySelector('form'));
  assert.deepEqual(sent.at(-1), ['POST', '/api/onboarding/model', { model_id: 'm2' }]);
  assert.match(text(section('默认共享模型')), /second-model · two · https:\/\/two\.example\.com\/v1/);

  // Shared model rows edit, delete and add in place: no project is loaded or reloaded.
  const row = name => section('平台共享模型').querySelectorAll('li').find(node => text(node).includes(name));
  buttons(row('second-model'), '修改模型名')[0].listeners.click[0]();
  const edit = page.run("document.body.querySelector('#model-edit')"), name = edit.querySelector('input');
  name.value = 'renamed-model'; await submit(edit.querySelector('form'));
  assert.deepEqual(sent.at(-1), ['PATCH', '/api/models/m2', { version: 1, model_name: 'renamed-model' }]);
  assert.match(text(section('平台共享模型')), /已保存模型名 renamed-model/);
  const deleting = buttons(row('renamed-model'), '删除')[0].listeners.click[0](); await settle();
  assert.match(view.querySelectorAll('p').map(node => node.textContent).join('\n'), /所有项目都不能再选/);
  assert.match(view.querySelectorAll('p').map(node => node.textContent).join('\n'), /系统初始化的默认模型/);
  assert.deepEqual(view.querySelectorAll('li').map(node => node.textContent), ['fixture/one']);
  await confirm(deleting);
  assert.deepEqual(sent.at(-1), ['DELETE', '/api/models/m2', {}]);
  assert.match(text(section('平台共享模型')), /已删除模型 renamed-model/); assert.doesNotMatch(text(section('平台共享模型')), /renamed-model ·/);
  assert.match(text(section('默认共享模型')), /未设置/);
  buttons(section('平台共享模型'), '新增供应商')[0].listeners.click[0]();
  const add = page.run("document.body.querySelector('#provider-edit')").querySelector('form'), fields = Object.fromEntries(add.querySelectorAll('input').map(node => [node.name, node]));
  fields.api_url.value = 'https://four.example.com/v1'; fields.api_key.value = 'sk-fixture'; fields.model_name.value = 'added-model';
  // A provider needs a name (#1332); without one nothing is sent.
  await submit(add); assert.equal(sent.at(-1)[0], 'DELETE');
  fields.provider_name.value = 'four'; await submit(add);
  assert.deepEqual(sent.at(-1), ['POST', '/api/models/provider', { repository_id:null,name:'four',api_url:'https://four.example.com/v1',api_key:'sk-fixture',model_names:['added-model'],interface_type:'auto' }]);
  assert.match(text(section('平台共享模型')), /已新增供应商，已添加 added-model/); assert.ok(row('added-model'));
  assert.equal(page.run('reloads'), 0); assert.equal(page.run('current'), null);
});

// The deadline includes provisioning a full account/project/model fixture before exercising the engine.
test('TaskEngine runs a task using its pinned model snapshot even after policy model_id is cleared', {timeout: 15000}, async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', {model_id: null});
  await f.engine.tick(); await f.reached(1);
  assert.equal(f.task(1).status, 'running'); await f.finish(1);
  assert.equal(f.task(1).status, 'succeeded');
});

test('TaskEngine rejects a revoked pinned model before workspace execution, even with a valid current default', {timeout: 15000}, async t => {
  let chosen, fallback;
  const f = await fixture(t,{beforeQueue:async({admin,h})=>{
    fallback = copyGet(h.store, "SELECT model_id FROM policies WHERE repository_id='101'").model_id;
    chosen=(await admin('/api/models','POST',{repository_id:'101',api_url:'https://other.invalid/v1',api_key:testPassword(),model_name:'override'})).value.model;
    await admin('/api/repositories/101/policy','PATCH',{model_id:chosen.id});
  }});
  await f.admin('/api/repositories/101/policy', 'PATCH', {model_id: fallback});
  await f.admin(`/api/models/${chosen.id}/credentials/revoke`, 'POST', {});
  await f.engine.tick(); await f.engine.active.get(f.task(1).id);
  assert.equal(f.task(1).status, 'waiting_configuration');
  assert.equal(f.task(1).error_code, 'model_not_configured');
  assert.equal(f.calls.filter(call => call.body?.request?.type === 'workspace_agent_start').length, 0);
});

// #476: a full project still lets a strictly higher priority task in. The scheduler moves one running lower priority
// task back to its own queue ticket in the same transaction and starts the new task in that same tick; the mover keeps
// its attempt, workspace and ticket, and continues where it stood once a slot frees.
test('#476: a strictly higher priority task takes the slot of a running one in the same tick', {timeout: 20000}, async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.reached(1); await settle();
  const victim = f.task(1), workspace = victim.workspace_id, attempt = victim.attempt, sequence = victim.queue_seq;
  const config = () => copyGet(f.h.store, 'SELECT snapshot FROM task_execution_configs WHERE task_id=?', victim.id)?.snapshot, pinned = config();
  assert.equal(typeof pinned, 'string');
  assert.equal(victim.status, 'running');
  const roleRun = copyGet(f.h.store, "SELECT id,harness FROM task_runs WHERE task_id=? AND status='running' AND role IS NOT NULL", victim.id);
  assert.equal(roleRun.harness, 'pi');
  await seed(f.h.store, "UPDATE tasks SET priority='P0' WHERE id=?", f.task(2).id);
  // A run inside the protected slice is not interrupted, however urgent the waiting task: it just started spending.
  await settle(); await f.engine.tick(); await settle();
  assert.deepEqual([f.task(2).status, f.task(1).status], ['queued', 'running']);
  await seed(f.h.store, "UPDATE task_runs SET started_at=? WHERE id=?", new Date(Date.now() - 4 * 60000).toISOString(), roleRun.id);
  await f.engine.tick(); await f.reached(2);
  // The higher priority task runs while the victim is still at its poll: those two calls overlap until its next guard.
  assert.equal(f.task(2).status, 'running');
  assert.deepEqual([f.task(1).status, f.task(1).error_code, f.task(1).priority], ['queued', 'preempted_by_priority', 'P2']);
  assert.deepEqual([f.task(1).queue_seq, f.task(1).attempt, f.task(1).workspace_id, f.task(1).phase], [sequence, attempt, workspace, 'model']);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM task_claims WHERE task_id=?', victim.id).n, 0);
  assert.deepEqual(copyAll(f.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='queue_preempted'", victim.id).map(row => JSON.parse(row.data)),
    [{ priority: 'P2', sequence, by: f.task(2).id, by_priority: 'P0' }]);
  // The victim leaves at its next guard: it waits in the queue, spending no attempt, retry or workspace.
  await f.finish(1);
  const waiting = f.task(1);
  assert.deepEqual([waiting.status, waiting.error_code, waiting.attempt, waiting.retry_count, waiting.workspace_id], ['queued', 'preempted_by_priority', attempt, 0, workspace]);
  assert.deepEqual([...Object.values(copyGet(f.h.store, 'SELECT stop_reason FROM task_runs WHERE id=?', roleRun.id))], ['preempted_by_priority']);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM task_runs WHERE task_id=? AND status='running'", victim.id).n, 0);
  // Its pinned execution configuration is not rewritten either.
  assert.deepEqual([config(), 'json'], [pinned, 'json']);

  // A slot frees: the task that gave way continues at the attempt and workspace it kept, and it no longer carries the
  // preemption code — the console's fault row and error cause describe a waiting task, not a healthy running one.
  await f.finish(2); await f.engine.tick(); await f.reached(1);
  assert.deepEqual([f.task(1).status, f.task(1).attempt, f.task(1).workspace_id], ['running', attempt, workspace]);
  assert.equal(f.task(1).error_code, null);
  // The console derives `error_cause` from the code, so a cleared code is what keeps the fault row off a running task.
  assert.equal(explainFailure(f.task(1).error_code, f.task(1).status, f.task(1).error_detail, f.task(1).retry_cycle_started_at), null);
  await f.finish(1);
  assert.equal(f.task(1).status, 'succeeded');
});

test('#493: platform_task_concurrency guardrail, multi-repo fair-share scheduling, and platform_capacity_summary', { timeout: 20000 }, async t => {
  const comments = new Map();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname, send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const issue = /\/issues\/(\d+)(\/.*)?$/.exec(path);
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === '/repositories/202') return send({ id: 202, owner: { id: 10 }, full_name: 'fixture/project-202', default_branch: 'main' });
    if (path.endsWith('/git/ref/heads/main')) return send({ object: { sha: commit } });
    if (path.endsWith('/git/commits/' + commit)) return send({ sha: commit, tree: { sha: tree } });
    if (path.endsWith('/git/trees/' + tree)) return send({ sha: tree, tree: [], truncated: false });
    if (path.endsWith('/labels')) return send([]);
    if (issue && !issue[2]) return send({ id: Number(issue[1]), number: Number(issue[1]), state: 'open', title: 'Issue ' + issue[1], body: 'Please review.' });
    if (issue?.[2] === '/comments') {
      const list = comments.get(path) || []; comments.set(path, list);
      if (req.method !== 'POST') return send(list);
      const value = { id: Number(issue[1]) * 100 + list.length, body: JSON.parse(raw).body, user: { id: 999 }, html_url: 'https://github.invalid/c' }; list.push(value); return send(value, 201);
    }
    if (issue?.[2] === '/labels') return send([]);
    return send({}, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));

  const gates = new Map();
  const gate = key => {
    if (!gates.has(key)) {
      let reach, release;
      gates.set(key, { reached: new Promise(r => { reach = r; }), released: new Promise(r => { release = r; }), reach, release });
    }
    return gates.get(key);
  };
  t.after(() => { for (const g of gates.values()) g.release(); });

  let h;
  const manager = {
    call: async (method, path, body) => {
      if (path === '/v1/defaults') return { defaults: { cpus: 2, memory_mb: 4096, pids: 1024, tmp_mb: 1024 }, host: { cpus: 8, memory_mb: 16384 } };
      if (path.endsWith('/parallel')) return { parallel: body.tasks };
      if (!path.endsWith('/execute')) {
        const repoId = /\/v1\/projects\/([^/]+)/.exec(path)?.[1] || '101';
        return { repository_id: repoId, state: 'ready', generation: 1, desired: 'ready', revision: 1 };
      }
      const request = body.request;
      if (request.type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
      if (request.type === 'workspace_snapshot') return { ok: true, result: { tree_sha: request.tree_sha } };
      if (request.type === 'workspace_finalize') return { ok: true, result: { tree_sha: tree, local_sha: commit, files: [] } };
      if (request.type === 'workspace_agent_start') return { ok: true, result: { started: true } };
      if (['workspace_agent_gateway', 'workspace_agent_config', 'workspace_context'].includes(request.type)) return { ok: true, result: { written: true } };
      if (request.type === 'workspace_agent_poll') {
        const taskRow = copyGet(h.store, 'SELECT repository_id, object_number FROM tasks WHERE workspace_id=?', request.workspace_id)
          ?? copyGet(h.store, "SELECT t.repository_id, t.object_number FROM role_instances r JOIN tasks t ON t.id=r.task_id WHERE json_extract(r.runtime,'$.workspace_id')=?", request.workspace_id);
        const g = gate(`${taskRow.repository_id}:${taskRow.object_number}`);
        g.reach(); await g.released;
        return { ok: true, result: { state: 'completed', result: { submitted: true, submission_name: 'post_review', submission: { summary: 'Reviewed.', findings: [], recommendation: 'comment' } } } };
      }
      return { ok: true, result: {} };
    },
  };
  let engine;
  h = await harness(t, manager, store => ({ engine: engine = new TaskEngine(store, manager, 'http://127.0.0.1:' + server.address().port, undefined, acceptanceFixture) }));
  t.after(() => engine.close());
  const { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  const sharedModel = (await admin('/api/models', 'POST', { repository_id: null, api_url: 'https://model.invalid/v1', api_key: 'fixture-model-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, model_id: sharedModel.id, task_concurrency: 4, review_reserved_slots: 1 });
  await admin('/api/repositories/202/policy', 'PATCH', { review_enabled: true, model_id: sharedModel.id, task_concurrency: 4 });
  await seed(h.store, "INSERT INTO computer_console_specs(repository_id,spec,spec_revision) VALUES('101',?,1)", JSON.stringify({ cpus: 4, memory_mb: 8192 }));

  // Verify platform_task_concurrency validation & capacity summary with nominal CPU/memory calculation.
  for (const bad of [0, 257, -1, 1.5, '4']) {
    assert.equal((await admin('/api/settings', 'PATCH', { platform_task_concurrency: bad })).status, 400);
  }
  const patched = await admin('/api/settings', 'PATCH', { platform_task_concurrency: 3 });
  assert.equal(patched.status, 200);
  assert.equal(patched.value.settings.platform_task_concurrency, 3);
  assert.deepEqual(patched.value.settings.platform_capacity_summary, {
    enabled_projects: 2,
    project_overrides_count: 2,
    effective_concurrency_sum: 8,
    review_reserved_slots_sum: 1,
    running_tasks: 0,
    nominal_cpus_sum: 6,
    nominal_memory_mb_sum: 12288,
    host_cpus: 8,
    host_memory_mb: 16384,
  });

  // Queue 4 tasks on hot repo 101 first, then 2 tasks on quiet repo 202.
  for (const n of [1, 2, 3, 4]) {
    await h.hook(a.path, a.secret, `r101-issue-${n}`, { repository: { id: 101 }, action: 'opened', issue: { number: n, title: 'Hot ' + n, body: 'Please review.' } });
  }
  for (const n of [1, 2]) {
    await h.hook(a.path, a.secret, `r202-issue-${n}`, { repository: { id: 202 }, action: 'opened', issue: { number: n, title: 'Quiet ' + n, body: 'Please review.' } });
  }
  await pinLegacyTaskConfiguration(h.store);

  await engine.tick();
  // Platform guardrail caps total running to 3; fair-share gives repo 101 two slots and repo 202 one slot (never 3:0!).
  await Promise.all([gate('101:1').reached, gate('101:2').reached, gate('202:1').reached]);
  await settle();
  const runningByRepo = () => {
    const rows = copyAll(h.store, "SELECT repository_id, count(*) n FROM tasks WHERE status='running' GROUP BY repository_id ORDER BY repository_id");
    return Object.fromEntries(rows.map(r => [r.repository_id, Number(r.n)]));
  };
  assert.deepEqual(runningByRepo(), { '101': 2, '202': 1 });
  assert.equal((await admin('/api/settings')).value.settings.platform_capacity_summary.running_tasks, 3);

  // Release one task on repo 101 -> freed global slot goes to repo 202 (fair-share least-recently-served tie-break at 1:1).
  const first101Id = copyGet(h.store, "SELECT id FROM tasks WHERE repository_id='101' AND object_number=1").id;
  gate('101:1').release();
  await engine.active.get(first101Id);
  await engine.tick();
  await gate('202:2').reached;
  await settle();
  assert.deepEqual(runningByRepo(), { '101': 1, '202': 2 });

  // Clear platform guardrail back to null (unlimited) and drain remaining tasks cleanly.
  const cleared = await admin('/api/settings', 'PATCH', { platform_task_concurrency: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.value.settings.platform_task_concurrency, null);
  for (const g of gates.values()) g.release();
  await Promise.allSettled([...engine.active.values()]);

  // Same-tick priority refresh regression: repo 101 has [P0, P3], repo 202 has [P1, P1], platform_task_concurrency = 3.
  // After repo 101 claims P0 and repo 202 claims its first P1 (both now running=1), repo 101's remaining head must
  // refresh from P0 to P3 so repo 202's second P1 wins the 3rd global slot instead of repo 101's P3.
  gates.clear();
  assert.equal((await admin('/api/settings', 'PATCH', { platform_task_concurrency: 3 })).status, 200);
  for (const [repo, num, prio] of [['101', 10, 'P0'], ['101', 11, 'P3'], ['202', 10, 'P1'], ['202', 11, 'P1']]) {
    await h.hook(a.path, a.secret, `prio-${repo}-${num}`, { repository: { id: Number(repo) }, action: 'opened', issue: { number: num, title: `${prio} ${num}`, body: 'Please review.' } });
    await seed(h.store, "UPDATE tasks SET priority=? WHERE repository_id=? AND object_number=?", prio, repo, num);
  }
  await pinLegacyTaskConfiguration(h.store);
  await engine.tick();
  await Promise.all([gate('101:10').reached, gate('202:10').reached, gate('202:11').reached]);
  await settle();
  assert.deepEqual(runningByRepo(), { '101': 1, '202': 2 });
  assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE repository_id='101' AND object_number=11").status, 'queued');
  for (const g of gates.values()) g.release();
  await Promise.allSettled([...engine.active.values()]);
});

test('#493: TaskEngine pre-admission role_concurrency prevents claim/stopped/retry_wait churn across repeated ticks', { timeout: 20000 }, async t => {
  const f = await fixture(t, {
    beforeQueue: async ({ admin }) => {
      assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 3, role_concurrency: { manager: 1 } })).status, 200);
    },
  });
  // Force issues 1 & 2 into team coordination (entry role `manager`, limited to 1), while issue 3 stays flat-routed to `reviewer` (observer).
  await seed(f.h.store, "UPDATE tasks SET input=json_set(input,'$.flat_routing',json('false')) WHERE object_number IN (1, 2)");
  await f.engine.tick();
  await Promise.all([f.reached(1), f.reached(3)]);
  // Repeated ticks while issue 1 holds the single `manager` slot must skip issue 2 pre-admission with zero stopped task_runs.
  await f.engine.tick();
  await f.engine.tick();
  await settle();
  assert.deepEqual(f.statuses(), ['running', 'queued', 'running']);
  assert.equal(Number(copyGet(f.h.store, 'SELECT count(*) n FROM task_runs WHERE task_id=?', f.task(2).id).n), 0);
  // Once issue 1 finishes and frees `manager`, issue 2 is claimed and succeeds on the next tick.
  await f.finish(1);
  await f.finish(3);
  await f.engine.tick();
  await f.reached(2);
  await f.finish(2);
  assert.deepEqual(f.statuses(), ['succeeded', 'succeeded', 'succeeded']);
});

test('#493: policy API and management project.update validate, auto-clamp, and authorize review_reserved_slots', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');

  // Default effective concurrency is 1, so only 0 or null is valid until concurrency rises.
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { review_reserved_slots: 1 })).status, 400);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { review_reserved_slots: -1 })).status, 400);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { review_reserved_slots: 0 })).status, 200);

  // Setting task_concurrency=6 and review_reserved_slots=4 succeeds.
  const setBoth = await admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 6, review_reserved_slots: 4 });
  assert.equal(setBoth.status, 200);
  assert.equal(setBoth.value.policy.task_concurrency, 6);
  assert.equal(setBoth.value.policy.review_reserved_slots, 4);

  // Reject review_reserved_slots >= effective task_concurrency.
  const tooHigh = await admin('/api/repositories/101/policy', 'PATCH', { review_reserved_slots: 6 });
  assert.equal(tooHigh.status, 400);
  assert.equal(tooHigh.value.error, 'invalid_review_reserved_slots');

  // Lowering task_concurrency without passing review_reserved_slots auto-clamps review_reserved_slots to N - 1.
  const lowered = await admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 3 });
  assert.equal(lowered.status, 200);
  assert.equal(lowered.value.policy.task_concurrency, 3);
  assert.equal(lowered.value.policy.review_reserved_slots, 2);
  assert.deepEqual(lowered.value.review_reserved_slots_clamped, { previous: 4, current: 2, effective_task_concurrency: 3 });
  await h.store.auditWritten();
  assert.ok(await auditGet(h.store, "SELECT 1 FROM audit WHERE action='policy.review_reserved_slots' AND repository_id='101'"));

  // Platform guardrail is surfaced on GET /api/repositories/:id for non-super project admins too.
  await admin('/api/settings', 'PATCH', { platform_task_concurrency: 10 });
  const password = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password, role: 'project_admin', repository_ids: ['101'] });
  const member = h.client();
  assert.equal((await member('/api/auth/login', 'POST', { username: 'proj-admin', password })).status, 200);
  const repoView = await member('/api/repositories/101');
  assert.equal(repoView.status, 200);
  assert.equal(repoView.value.platform_task_concurrency, 10);
  assert.equal(repoView.value.policy.review_reserved_slots, 2);

  // Project admin can update review_reserved_slots via ManagementService `project.update` on own repo, but not repo 202.
  const cfg = await member('/api/management/query', 'POST', { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} });
  assert.equal(cfg.status, 201);
  assert.equal(cfg.value.review_reserved_slots, 2);
  assert.equal(cfg.value.platform_task_concurrency, 10);
  const cmdOk = await member('/api/management/commands', 'POST', {
    operation: 'project.update',
    target: { project_id: '101' },
    arguments: { review_reserved_slots: 1 },
    expected_revision: cfg.value.revision,
    idempotency_key: 'idem-493-ok',
    source_conversation: 'conv-493',
    source_message: 'msg-493',
  });
  assert.equal(cmdOk.status, 201);
  assert.equal(cmdOk.value.state, 'succeeded');
  assert.equal(cmdOk.value.result.policy.review_reserved_slots, 1);

  assert.equal((await member('/api/repositories/202/policy', 'PATCH', { review_reserved_slots: 0 })).status, 403);

  // Lowering global default `tasks.concurrency` clamps stored `review_reserved_slots` on inheriting projects
  // (`task_concurrency IS NULL`) while leaving projects with explicit `task_concurrency` overrides intact.
  assert.equal((await admin('/api/settings', 'PATCH', { task_concurrency: 10 })).status, 200);
  assert.equal((await admin('/api/repositories/202/policy', 'PATCH', { task_concurrency: null, review_reserved_slots: 4 })).status, 200);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { task_concurrency: 6, review_reserved_slots: 4 })).status, 200);
  assert.equal((await admin('/api/settings', 'PATCH', { task_concurrency: 2 })).status, 200);
  assert.equal((await admin('/api/repositories/202')).value.policy.review_reserved_slots, 1);
  assert.equal((await admin('/api/repositories/101')).value.policy.review_reserved_slots, 4);
  await h.store.auditWritten();
  assert.ok(await auditGet(h.store, "SELECT 1 FROM audit WHERE action='policy.review_reserved_slots' AND repository_id='202' AND resource_id LIKE '%4 -> 1 (clamped)%'"));
});
