import { copyGet, auditGet } from '../../../fixtures/identity-copies.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { credentialExamples, maskedExamples } from '../../../fixtures/public-credentials.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { githubWrite, writeRoute, routeTier } from '../../../../dist/github/write.js';
import { defaultPermissions, githubWriteTier, permissionTools, updatePermissions } from '../../../../dist/roles/permissions.js';

// github_write starts a workflow (#1072): POST /actions/workflows/{file or id}/dispatches is an Actions write that needs the
// develop tier (#1540) from the ceiling and the role, and always asks GitHub for the run it started. Reruns need issue.
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 2)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,review_enabled,development_enabled) VALUES('r',1,1,0)");
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname, body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, path, body });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(value === undefined ? undefined : JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    const match = /^\/repos\/fixture\/r\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
    if (match && req.method === 'POST') {
      // A GitHub without return_run_details answers 204; a workflow without workflow_dispatch is refused with 422.
      if (match[1] === 'legacy.yml') { res.writeHead(204); return res.end(); }
      if (match[1] === 'push-only.yml') return send({ message: "Workflow does not have 'workflow_dispatch' trigger" }, 422);
      return send({ workflow_run_id: 77, run_url: 'https://api.github.com/repos/fixture/r/actions/runs/77', html_url: 'https://github.com/fixture/r/actions/runs/77' });
    }
    const actionRun = /^\/repos\/fixture\/r\/actions\/runs\/(\d+)\/(rerun|rerun-failed-jobs|rerun-pending-jobs|cancel|force-cancel)$/.exec(path);
    if (actionRun && req.method === 'POST') {
      res.writeHead(actionRun[2].includes('cancel') ? 202 : 201, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    const actionJob = /^\/repos\/fixture\/r\/actions\/jobs\/(\d+)\/rerun$/.exec(path);
    if (actionJob && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  let role = defaultPermissions('manager', 'controller');
  const repository = copyGet(store, "SELECT * FROM repositories WHERE id='r'");
  const write = args => githubWrite({ store, repository, redactor: new Redactor(), guard: async () => {}, apiUrl: 'http://127.0.0.1:' + server.address().port,
    scope: 'task:dispatch', actor: { kind: 'task', role: 'manager', task_id: 'dispatch' }, tier: () => githubWriteTier(role) }, args);
  const dispatches = () => requests.filter(r => r.method === 'POST' && r.path.endsWith('/dispatches'));
  const actionWrites = () => requests.filter(r => r.method === 'POST' && r.path.includes('/actions/'));
  return { store, write, dispatches, actionWrites, setRole: value => { role = value; }, setCeiling: level => seed(store, "UPDATE policies SET capability_ceiling=? WHERE repository_id='r'", level) };
}

test('Actions dispatch, rerun and cancel routes are Actions writes: reruns at issue, starts and cancels at develop (#1072, #1168, #1540)', () => {
  for (const [path, tier] of [
    ['/actions/workflows/nightly.yml/dispatches', 'develop'],
    ['/actions/workflows/1234/dispatches', 'develop'],
    ['/actions/runs/7/rerun', 'issue'],
    ['/actions/runs/7/rerun-failed-jobs', 'issue'],
    ['/actions/runs/7/rerun-pending-jobs', 'issue'],
    ['/actions/runs/7/cancel', 'develop'],
    ['/actions/runs/7/force-cancel', 'develop'],
    ['/actions/jobs/88/rerun', 'issue'],
  ]) assert.deepEqual([writeRoute('POST', path)?.resource, routeTier(writeRoute('POST', path), {})], ['actions', tier], path);
  for (const [method, path] of [['PUT', '/actions/workflows/nightly.yml/dispatches'], ['DELETE', '/actions/runs/7'], ['POST', '/actions/workflows/nightly.yml/enable']])
    assert.equal(writeRoute(method, path), null, method + ' ' + path);
  const manager = defaultPermissions('manager', 'controller');
  assert.equal(manager.github_actions, 'write');
  assert.equal(defaultPermissions('dev', 'writer').github_actions, 'read');
  // Actions write alone offers github_write, at the issue tier (reruns, not starts).
  const actionsOnly = updatePermissions(defaultPermissions('dev', 'writer'), { github_actions: 'write' });
  assert.ok(permissionTools(actionsOnly).includes('github_write'));
  assert.equal(githubWriteTier(actionsOnly), 'issue');
  assert.equal(githubWriteTier(manager), 'merge');
});

test('github_write starts a workflow at the develop ceiling, returns the run once per key and leaves the rest to GitHub (#1072, #1540)', async t => {
  const f = await fixture(t), body = { ref: 'main', inputs: { suite: 'full' } };
  // read and issue: refused before anything is sent, naming the tier needed.
  for (const level of ['read', 'issue']) {
    await f.setCeiling(level);
    const refused = await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'nightly', body });
    assert.deepEqual([refused.error, refused.needed, refused.ceiling], ['capability_ceiling', 'develop', level]);
  }
  assert.equal(f.dispatches().length, 0);
  // develop: sent, always asking for the run's details (even when the agent asked not to), and the run comes back.
  await f.setCeiling('develop');
  const started = await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'nightly', body: { ...body, return_run_details: false } });
  assert.deepEqual(started, { workflow_run_id: 77, run_url: 'https://api.github.com/repos/fixture/r/actions/runs/77', html_url: 'https://github.com/fixture/r/actions/runs/77', status: 200 });
  assert.deepEqual(f.dispatches().map(r => r.body), [{ ref: 'main', inputs: { suite: 'full' }, return_run_details: true }]);
  // The same key never starts a second run; another body under it is a conflict.
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'nightly', body: { ...body, return_run_details: false } }), { ...started, replayed: true });
  assert.equal((await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'nightly', body: { ref: 'release' } })).error, 'github_write_key_conflict');
  assert.equal(f.dispatches().length, 1);
  const sent = copyGet(f.store, "SELECT * FROM github_writes WHERE state='sent'");
  assert.deepEqual([sent.key, sent.method, sent.path, sent.status, sent.html_url], ['nightly', 'POST', '/actions/workflows/nightly.yml/dispatches', 200, 'https://github.com/fixture/r/actions/runs/77']);
  assert.equal(JSON.parse(sent.response).workflow_run_id, 77);
  assert.ok((await auditGet(f.store, "SELECT 1 FROM audit WHERE action='github.write.sent' AND resource_id LIKE '%/actions/runs/77'")));
  // GitHub without run details answers 204: sent, no run to report. A workflow without workflow_dispatch is GitHub's 422.
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/workflows/legacy.yml/dispatches', key: 'legacy', body: { ref: 'main' } }), { status: 204 });
  const refusedByGitHub = await f.write({ method: 'POST', path: '/actions/workflows/push-only.yml/dispatches', key: 'push-only', body: { ref: 'main' } });
  assert.equal(refusedByGitHub.error, 'github_http_422'); assert.match(refusedByGitHub.detail, /workflow_dispatch/);
  assert.equal(copyGet(f.store, "SELECT state FROM github_writes WHERE key='push-only'").state, 'failed');
  // A role below develop (Issues and Actions write only) is refused before GitHub.
  f.setRole(updatePermissions(defaultPermissions('manager', 'controller'), { github_pull_requests: 'read', github_contents: 'read' }));
  assert.equal((await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'again', body })).error, 'github_write_tier_insufficient');
  assert.equal(f.dispatches().length, 3);
});

test('a workflow input carrying a self-identifying token reaches GitHub without it', async t => {
  const f = await fixture(t); await f.setCeiling('develop');
  const started = await f.write({ method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'token', body: { ref: 'main', inputs: { note: `use ${credentialExamples}.`, suite: 'ghs_prefix' } } });
  assert.equal(started.workflow_run_id, 77);
  assert.deepEqual(f.dispatches().map(r => r.body.inputs), [{ note: `use ${maskedExamples}.`, suite: 'ghs_prefix' }]);
});

test('github_write supports native Actions run and job reruns and cancellations with ceiling, tier and idempotency checks (#1168, #1540)', async t => {
  const f = await fixture(t);
  await f.setCeiling('comment');
  assert.equal((await f.write({ method: 'POST', path: '/actions/runs/91/rerun-failed-jobs', key: 'rerun-91' })).error, 'capability_ceiling');
  assert.equal(f.actionWrites().length, 0);
  // issue: reruns, not cancellations.
  await f.setCeiling('issue');
  assert.deepEqual((await f.write({ method: 'POST', path: '/actions/runs/91/cancel', key: 'cancel-early' })).needed, 'develop');
  assert.equal(f.actionWrites().length, 0);
  const rerunFailed = await f.write({ method: 'POST', path: '/actions/runs/91/rerun-failed-jobs', key: 'rerun-91', body: { enable_debug_logging: true } });
  assert.deepEqual(rerunFailed, { status: 201 });
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/91/rerun-failed-jobs', key: 'rerun-91', body: { enable_debug_logging: true } }), { status: 201, replayed: true });
  assert.equal((await f.write({ method: 'POST', path: '/actions/runs/91/rerun-failed-jobs', key: 'rerun-91', body: { enable_debug_logging: false } })).error, 'github_write_key_conflict');

  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/91/rerun', key: 'rerun-all-91' }), { status: 201 });
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/91/rerun-pending-jobs', key: 'rerun-pending-91' }), { status: 201 });
  await f.setCeiling('develop');
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/91/cancel', key: 'cancel-91' }), { status: 202 });
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/91/force-cancel', key: 'force-cancel-91' }), { status: 202 });
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/jobs/404/rerun', key: 'rerun-job-404' }), { status: 201 });
  assert.equal(f.actionWrites().length, 6);

  // A role at issue reruns but does not cancel.
  f.setRole(updatePermissions(defaultPermissions('manager', 'controller'), { github_pull_requests: 'read', github_contents: 'read' }));
  assert.equal((await f.write({ method: 'POST', path: '/actions/runs/91/cancel', key: 'denied-cancel' })).error, 'github_write_tier_insufficient');
  assert.deepEqual(await f.write({ method: 'POST', path: '/actions/runs/92/rerun', key: 'issue-rerun' }), { status: 201 });

  // 64-bit (>10 digit) Actions run_id and job_id work end-to-end; invalid/20-digit/traversal IDs are refused.
  f.setRole(defaultPermissions('manager', 'controller'));
  const runId11 = '20512345678';
  const jobId12 = '123456789012';
  assert.deepEqual(await f.write({ method: 'POST', path: `/actions/runs/${runId11}/rerun`, key: 'rerun-11d' }), { status: 201 });
  assert.deepEqual(await f.write({ method: 'POST', path: `/actions/runs/${runId11}/rerun-failed-jobs`, key: 'rerun-failed-11d' }), { status: 201 });
  assert.deepEqual(await f.write({ method: 'POST', path: `/actions/runs/${runId11}/cancel`, key: 'cancel-11d' }), { status: 202 });
  assert.deepEqual(await f.write({ method: 'POST', path: `/actions/jobs/${jobId12}/rerun`, key: 'rerun-job-12d' }), { status: 201 });
  const sentPaths = f.actionWrites().map(r => r.path);
  assert.ok(sentPaths.includes(`/repos/fixture/r/actions/runs/${runId11}/rerun`));
  assert.ok(sentPaths.includes(`/repos/fixture/r/actions/runs/${runId11}/rerun-failed-jobs`));
  assert.ok(sentPaths.includes(`/repos/fixture/r/actions/runs/${runId11}/cancel`));
  assert.ok(sentPaths.includes(`/repos/fixture/r/actions/jobs/${jobId12}/rerun`));

  const writesBeforeInvalid = f.actionWrites().length;
  for (const [key, badPath] of [
    ['bad-zero', '/actions/runs/0/rerun'],
    ['bad-lead-zero', '/actions/runs/020512345678/rerun'],
    ['bad-alpha', '/actions/jobs/notanid/rerun'],
    ['bad-20d-run', '/actions/runs/12345678901234567890/rerun-failed-jobs'],
    ['bad-20d-job', '/actions/jobs/12345678901234567890/rerun'],
  ]) {
    assert.equal((await f.write({ method: 'POST', path: badPath, key })).error, 'github_write_route_unsupported', badPath);
  }
  assert.equal((await f.write({ method: 'POST', path: `/actions/runs/${runId11}/../cancel`, key: 'bad-traversal' })).error, 'invalid_arguments');
  assert.equal(f.actionWrites().length, writesBeforeInvalid);
});
