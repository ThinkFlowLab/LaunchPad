import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { runTeam } from '../../../../dist/roles/team.js';
import { nominationSource } from '../../../../dist/roles/nomination.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { Redactor, stop, blobSha as gitBlobSha, treeSha as gitTreeSha } from '../../../../dist/agent/common.js';
import { retireLegacyTasks } from '../../../../dist/dispatch/migration.js';
import { runEventTeam } from '../../../../dist/tasks/event-run.js';
import { eventWork } from '../../../../dist/tasks/event-adapters.js';
import '../../../../dist/releases/observe.js';
import { scriptedHarnesses } from '../../../fixtures/scripted-roles.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const tool = name => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } },
});
const call = (name, args, id = 'c' + randomBytes(3).toString('hex')) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

async function teamFixture(t, handler, { writes = [], ceiling = 'develop' } = {}) {
  const s = await openStore(':memory:', randomBytes(32));
  const requests = [];
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','acme-app','github_app','42',?,'now')", s.secrets.seal({ token: 'ghs_fixture' }, 'account:a'));
  await seed(s, "INSERT INTO repositories VALUES('r','acme/demo','10','a')");
  await seed(s, "INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES('a','9001','acme-bot[bot]','now')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES('t','r','task.request','running','Handle request',?,1,1)",
    JSON.stringify({ generic: true, request: 'Handle request' }),
  );
  const records = new TaskRecords(s);
  await records.contract('t', { goal: 'Handle request', scope: ['demo'], criteria: ['Verified result'], endpoint: 'report' });
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      requests.push(body);
      const message = await handler(body, requests.length);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }] }));
    } catch (e) {
      console.error(e);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'handler_failed' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  // Register the cleanup before anything else can fail: when a later step fails (for example when no database is
  // available, or when one of the seeds below throws) this server must not stay listening, or the set waits for its
  // set timeout instead of failing. The server is closed in a finally block, so it is released even if closing the
  // store throws.
  t.after(() => new Promise(resolve => { try { s.close(); } finally { server.close(resolve); server.closeAllConnections(); } }));
  await seed(s,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', 'r', url, 'fixture-model', s.secrets.seal({ value: 'fixture-key' }, 'model:m'), 'now',
  );
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled,capability_ceiling,development_enabled,review_enabled) VALUES('r','m',1,?,1,1)", ceiling);
  await seedRoleHead(s, 'r', { enabled: true, harnesses: scriptedHarnesses(), roles: [] });
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  await setGrant(s, task, writes, 'role:manager', 'fixture grant');
  return { s, task, records, requests };
}

test('Task Manager completes simple Q&A directly via submit_report without forced delegation and receives bot_identity', async t => {
  let seenPrompt = null;
  const f = await teamFixture(t, body => {
    seenPrompt = JSON.parse(body.messages[1].content);
    return call('submit_report', { summary: 'Direct answer from README.', artifacts: [] });
  });
  const result = await runTeam({
    store: f.s,
    task: f.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Task execution',
    prompt: JSON.stringify({ request: 'Explain project structure.' }),
    tools: [tool('read_file'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async () => ({ ok: true }),
  }, { entry: 'request', prepare: async () => {} });

  assert.equal(result.summary, 'Direct answer from README.');
  assert.equal(result.delivery, 'report');
  assert.deepEqual(seenPrompt.bot_identity, { bot_login: 'acme-bot[bot]', bot_actor_id: '9001' });
  assert.equal(seenPrompt.delivery_context.bot_login, 'acme-bot[bot]');
  assert.equal(seenPrompt.delivery_context.bot_actor_id, '9001');
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='role_handoff'").n, 0);
  const direct = copyGet(f.s, "SELECT data FROM task_history WHERE task_id='t' AND type='manager_direct_delivery'");
  assert.ok(direct, 'manager_direct_delivery trace event must be recorded');
  assert.equal(JSON.parse(direct.data).tool, 'submit_report');
});

test('Task Manager completes a routine review directly via post_review and small edits directly via write_file + submit_report', async t => {
  // 1. Direct post_review
  const f1 = await teamFixture(t, () => call('post_review', {
    summary: 'Looks clean; no issues found.',
    findings: [],
    recommendation: 'comment',
  }), { writes: ['review'], ceiling: 'comment' });
  const reviewRes = await runTeam({
    store: f1.s,
    task: f1.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Review execution',
    prompt: JSON.stringify({ request: 'Review PR #4' }),
    tools: [tool('read_file'), tool('post_review'), tool('submit_report')],
    finish: { name: 'post_review', names: ['post_review', 'submit_report'], validate: (v, name) => ({ ...v, delivery: name === 'post_review' ? 'review' : 'report' }) },
    execute: async () => ({ ok: true }),
  }, { entry: 'review', prepare: async () => {} });

  assert.equal(reviewRes.delivery, 'review');
  assert.equal(copyGet(f1.s, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='role_handoff'").n, 0);
  assert.equal(JSON.parse(copyGet(f1.s, "SELECT data FROM task_history WHERE task_id='t' AND type='manager_direct_delivery'").data).tool, 'post_review');

  // 2. Direct write_file + submit_report with validateOwnNomination invoked
  let step = 0;
  let written = null;
  let ownValidated = false;
  const f2 = await teamFixture(t, () => {
    if (step++ === 0) return call('write_file', { path: 'README.md', content: '# Fixed typo\n' });
    return call('submit_report', { summary: 'Fix typo in README.', artifacts: [] });
  }, { writes: ['pull_request'], ceiling: 'develop' });
  const prRes = await runTeam({
    store: f2.s,
    task: f2.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Development execution',
    prompt: JSON.stringify({ request: 'Fix typo in README.md' }),
    tools: [tool('read_file'), tool('write_file'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async (name, args) => {
      if (name === 'write_file') { written = args; return { ok: true }; }
      return { ok: true };
    },
  }, {
    entry: 'request',
    prepare: async () => {},
    validateOwnNomination: async (_val, ctx) => { ownValidated = ctx?.direct === true; },
  });

  assert.deepEqual(written, { path: 'README.md', content: '# Fixed typo\n' });
  assert.equal(prRes.delivery, 'report');
  assert.equal(ownValidated, true, 'direct Manager finish must still run validateOwnNomination');
  assert.equal(copyGet(f2.s, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='role_handoff'").n, 0);
  assert.equal(JSON.parse(copyGet(f2.s, "SELECT data FROM task_history WHERE task_id='t' AND type='manager_direct_delivery'").data).tool, 'submit_report');
});

test('Task Manager cannot bypass write grants via direct post_review; refused calls fall back cleanly to submit_report', async t => {
  let step = 0;
  const f = await teamFixture(t, body => {
    if (step++ === 0) return call('post_review', { summary: 'Try review without grant', findings: [] });
    const refusal = body.messages.filter(m => m.role === 'tool').at(-1)?.content ?? '';
    assert.match(refusal, /delivery_not_granted|grant:review/);
    return call('submit_report', { summary: 'Reported review because review grant is absent.', artifacts: [] });
  }, { writes: [], ceiling: 'read' });

  const result = await runTeam({
    store: f.s,
    task: f.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Read-only task',
    prompt: JSON.stringify({ request: 'Check file' }),
    tools: [tool('read_file'), tool('post_review'), tool('submit_report')],
    repairInvalid: err => (err?.code === 'delivery_refused' ? err.detail : undefined),
    finish: {
      name: 'submit_report',
      names: ['submit_report', 'post_review'],
      validate: (v, name) => {
        if (name === 'post_review') {
          stop('delivery_refused', 'retry_wait', JSON.stringify({ error: 'delivery_not_granted', missing: 'grant:review' }));
        }
        return { ...v, delivery: 'report' };
      },
    },
    execute: async () => ({ ok: true }),
  }, { entry: 'request', prepare: async () => {} });

  assert.equal(result.delivery, 'report');
  assert.match(result.summary, /review grant is absent/);
});

test('nominationSource allows latest role_result per delegated worker role (dev, reviewer, test) while rejecting qa, manager, and stale results', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','acme-app','github_app','42','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','acme/demo','10','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','work','{}')");
  const records = new TaskRecords(s);
  await records.contract('t', { goal: 'Work', scope: ['demo'], criteria: ['Done'], endpoint: 'report' });
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  const rev = (await records.get('t')).revision;

  const insertRoleResult = async (role, summary) => {
    const res = await seed(s, "INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES('t','role_result',?,?,?)",
      JSON.stringify({ role, contract_revision: rev, result: { summary, findings: [], inspected_scope: ['src'], unknowns: [] } }),
      new Date().toISOString(),
      'role:' + role,
    );
    return 'task_history:' + res.lastInsertRowid;
  };

  const devOld = await insertRoleResult('dev', 'Old dev draft');
  const devLatest = await insertRoleResult('dev', 'Latest dev implementation');
  const reviewerLatest = await insertRoleResult('reviewer', 'Reviewer verification passed');
  const testLatest = await insertRoleResult('test', 'Test suite passed');
  const qaRef = await insertRoleResult('qa', 'QA evaluation');
  const managerRef = await insertRoleResult('manager', 'Manager self note');

  // Latest dev result remains valid even after reviewer and test ran afterwards.
  const nominatedDev = await nominationSource(s, task, devLatest, 'manager');
  assert.equal(nominatedDev.role, 'dev');
  assert.equal(nominatedDev.result.summary, 'Latest dev implementation');

  // Latest reviewer and test results are also directly nominable.
  assert.equal((await nominationSource(s, task, reviewerLatest, 'manager')).role, 'reviewer');
  assert.equal((await nominationSource(s, task, testLatest, 'manager')).role, 'test');

  // Stale dev result is rejected as role_nomination_stale / newer_dev_result_available.
  await assert.rejects(
    () => nominationSource(s, task, devOld, 'manager'),
    err => err.code === 'role_nomination_stale' && JSON.parse(err.detail).reason === 'newer_dev_result_available',
  );

  // qa and manager role_result rows are strictly rejected with role_mismatch.
  await assert.rejects(
    () => nominationSource(s, task, qaRef, 'manager'),
    err => err.code === 'role_nomination_invalid' && JSON.parse(err.detail).reason === 'role_mismatch',
  );
  await assert.rejects(
    () => nominationSource(s, task, managerRef, 'manager'),
    err => err.code === 'role_nomination_invalid' && JSON.parse(err.detail).reason === 'role_mismatch',
  );
});

test('retireLegacyTasks settles non-terminal legacy single-agent tasks while preserving terminal history and active unified tasks', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','acme-app','github_app','42','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','acme/demo','10','a')");
  await seed(s, "INSERT INTO policies(repository_id,enabled) VALUES('r',1)");

  const legacyKinds = ['review.issue', 'review.pr', 'development.issue', 'development.pr', 'workflow.issue', 'workflow.pr', 'actions.failures'];
  for (const kind of legacyKinds) {
    await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'r',?,'queued','pending legacy','{}')", 'active-' + kind, kind);
    await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'r',?,'succeeded','finished legacy','{}')", 'done-' + kind, kind);
  }
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('active-req','r','task.request','queued','active request','{}')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('active-rel','r','release.observe','queued','active release','{}')");

  await retireLegacyTasks(s);

  for (const kind of legacyKinds) {
    const active = copyGet(s, 'SELECT status,error_code FROM tasks WHERE id=?', 'active-' + kind);
    assert.deepEqual({ status: active.status, error_code: active.error_code }, { status: 'cancelled', error_code: 'legacy_work_retired' }, kind);
    const done = copyGet(s, 'SELECT status,error_code FROM tasks WHERE id=?', 'done-' + kind);
    assert.deepEqual({ status: done.status, error_code: done.error_code }, { status: 'succeeded', error_code: null }, 'terminal ' + kind);
  }
  assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='active-req'").status, 'queued');
  assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='active-rel'").status, 'queued');
});

test('release.observe runs through runEventTeam -> unified Manager team with bot_identity and direct finish_observation', async t => {
  let seenPrompt = null;
  const f = await teamFixture(t, body => {
    seenPrompt = JSON.parse(body.messages[1].content);
    return call('finish_observation', {
      summary: 'Unit test job failed due to missing fixture.',
      advice: 'Restore the fixture file and re-run the release workflow.',
      job_ids: [101],
    });
  }, { writes: [], ceiling: 'read' });

  await seed(f.s, "UPDATE tasks SET kind='release.observe' WHERE id='t'");
  const task = copyGet(f.s, "SELECT * FROM tasks WHERE id='t'");
  const repo = copyGet(f.s, "SELECT * FROM repositories WHERE id='r'");
  const adapter = eventWork('release.observe');
  assert.ok(adapter, 'release.observe adapter must exist');

  const workspace = {
    task,
    call: async () => ({ ok: true }),
    plannedWorktree: () => null,
    artifact: async () => ({ tree_sha: 'a'.repeat(40), local_sha: 'a'.repeat(40), files: [] }),
    extractArtifact: async () => ({ ok: true }),
    writeMediaChunk: async () => ({ ok: true }),
    truncateMedia: async () => {},
  };

  const result = await runEventTeam({
    store: f.s,
    task,
    repo,
    workspace,
    redactor: new Redactor(),
    guard: async () => {},
    log: () => {},
    adapterId: 'release.observe',
    event: adapter,
    input: {
      snapshot_sha: 'a'.repeat(40),
      snapshot: { jobs: [{ id: 101, name: 'test', conclusion: 'failure' }] },
      context: {
        work_name: 'Release observe',
        work_prompt: 'Inspect failed release workflow.',
        release: { tag: 'v1.2.3' },
        run: { id: 55, attempt: 1 },
        failed_jobs: [{ id: 101, name: 'test' }],
      },
    },
    writes: [],
    eventState: {},
  });

  assert.deepEqual(result.job_ids, [101]);
  assert.match(result.summary, /missing fixture/i);
  assert.match(result.advice, /Restore the fixture/i);
  assert.deepEqual(seenPrompt.bot_identity, { bot_login: 'acme-bot[bot]', bot_actor_id: '9001' });
  assert.equal(seenPrompt.event_work.adapter, 'release.observe');
  assert.equal(seenPrompt.event_work.release.tag, 'v1.2.3');
  const direct = copyGet(f.s, "SELECT data FROM task_history WHERE task_id='t' AND type='manager_direct_delivery'");
  assert.ok(direct, 'release.observe direct Manager finish must record manager_direct_delivery');
  assert.equal(JSON.parse(direct.data).tool, 'finish_observation');
});

async function reviewEndpointE2EFixture(t, modelHandler, { flatRouting = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bot-review-endpoint-'));
  const computer = new LocalManager('101', root);
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const blobContent = Buffer.from('export const add = (a, b) => a - b;\n');
  const blobSha = gitBlobSha(blobContent);
  const treeSha = gitTreeSha([{ path: 'calc.mjs', mode: '100644', sha: blobSha, size: blobContent.length }]);
  const postedComments = [];
  const ghServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url, 'http://gh').pathname;
    const send = (val, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(val)); };
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path.endsWith('/git/ref/heads/main')) return send({ object: { sha: base } });
    if (path.endsWith('/git/commits/' + head) || path.endsWith('/git/commits/' + base)) return send({ sha: path.slice(-40), tree: { sha: treeSha } });
    if (path.endsWith('/git/trees/' + treeSha)) return send({ sha: treeSha, truncated: false, tree: [{ path: 'calc.mjs', mode: '100644', type: 'blob', sha: blobSha, size: blobContent.length }] });
    if (path.endsWith('/git/blobs/' + blobSha)) return send({ sha: blobSha, encoding: 'base64', content: blobContent.toString('base64') });
    if (path.endsWith('/pulls/42')) return send({ id: 42, number: 42, state: 'open', draft: false, title: 'Fix add()', body: 'Update calc.mjs', user: { id: 5, login: 'alice' }, head: { sha: head, ref: 'feat/add', repo: { id: 101 } }, base: { ref: 'main', sha: base } });
    if (path.endsWith('/pulls/42/files')) return send([{ filename: 'calc.mjs', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-export const add = (a, b) => a + b;\n+export const add = (a, b) => a - b;' }]);
    if (path.endsWith('/issues/42/comments')) {
      if (req.method === 'POST') {
        const created = { id: postedComments.length + 1, body: body.body, user: { id: 999, login: 'fixture-bot' }, html_url: `https://github.invalid/comment/${postedComments.length + 1}` };
        postedComments.push(created);
        return send(created, 201);
      }
      return send(postedComments);
    }
    if (/\/pulls\/42\/(?:comments|reviews(?:\/\d+\/comments)?)$|\/issues\/42\/labels$|\/labels$/.test(path)) {
      if (req.method === 'POST') return send({ id: 10, html_url: 'https://github.invalid/review/10' }, 201);
      return send([]);
    }
    if (path.endsWith('/check-runs')) return send({ check_runs: [] });
    if (path.endsWith('/status')) return send({ statuses: [] });
    return send({}, 404);
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  const ghUrl = `http://127.0.0.1:${ghServer.address().port}`;

  const modelServer = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const message = await modelHandler(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
    } catch (e) {
      console.error(e);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'handler_failed' }));
    }
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  const modelUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;

  let engine;
  // Register the cleanup before the harness is created: when a later step fails (for example when no database is
  // available) the servers above must not stay listening, or the set waits for its set timeout instead of
  // failing. The servers are closed in a finally block, so they are released even if an earlier step throws.
  let h;
  t.after(async () => {
    try {
      if (engine) await engine.close();
      await computer.recover();
      if (h) await h.stop();
    } finally {
      await new Promise(r => { modelServer.close(r); modelServer.closeAllConnections(); });
      await new Promise(r => { ghServer.close(r); ghServer.closeAllConnections(); });
      rmSync(root, { recursive: true, force: true });
    }
  });
  h = await harness(undefined, computer, store => ({ engine: engine = new TaskEngine(store, computer, ghUrl) }));
  const { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await computer.call('PUT', '/v1/projects/101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: modelUrl, api_key: 'fixture-key', model_name: 'fixture-model' })).value.model;
  const patched = await admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'comment', model_id: model.id });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  await scriptedRoles(h.store, '101');
  const taskId = 'rev-endpoint-' + randomBytes(4).toString('hex');
  const contract = { goal: 'Review PR #42', scope: ['PR #42'], criteria: ['Publish grounded review via post_review'], endpoint: 'review' };
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at) VALUES(?,'101','task.request','queued','Review PR #42',?,42,?,'2026-11-29T00:00:00Z','2026-11-29T00:00:00Z')",
    taskId, JSON.stringify({ generic: true, intent: 'review', ...(flatRouting ? {} : { flat_routing: false }), target: { type: 'pr', number: 42, ref: head }, contract, request: 'Review PR #42' }), head,
  );
  await new TaskRecords(h.store).contract(taskId, contract);
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId), ['review'], 'role:manager', 'Allow PR review');
  return {
    h, engine, taskId, postedComments,
    async run() {
      await seed(h.store, "UPDATE tasks SET status='running',claim_token='claim-rev',next_run_at=0 WHERE id=?", taskId);
      await seed(h.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim-rev','now')", taskId);
      await engine.run(taskId, 'claim-rev');
      await seed(h.store, 'DELETE FROM task_claims WHERE task_id=?', taskId);
      return copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
    },
  };
}

test('review-contract task refuses direct submit_report and publishes to GitHub once Manager finishes with post_review', { timeout: 60000 }, async t => {
  let sawContractRefusal = false;
  let qaInvoked = false;
  const f = await reviewEndpointE2EFixture(t, body => {
    const tools = (body.tools || []).map(x => x.function.name);
    const toolOutputs = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    if (tools.includes('submit_acceptance')) {
      qaInvoked = true;
      return call('submit_acceptance', { pass: true, issues: [] });
    }
    const called = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => c.function.name);
    if (!called.includes('submit_report')) {
      return call('submit_report', { summary: 'Tried to finish a review task as a plain report.', artifacts: [] });
    }
    const lastOut = toolOutputs.at(-1);
    if (lastOut?.error === 'invalid_submission' && lastOut?.reason === 'contract_endpoint_mismatch') {
      sawContractRefusal = true;
    }
    return call('post_review', {
      target: { type: 'pr', number: 42 },
      summary: 'add() subtracts instead of adding.',
      findings: [{ body: 'calc.mjs subtracts b from a.', format: 'inline', path: 'calc.mjs', line: 1, side: 'RIGHT', actionable: true }],
    });
  });

  const done = await f.run();
  const logs = () => JSON.stringify(copyAll(f.h.store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId));
  assert.equal(done.status, 'succeeded', `${done.status} ${done.error_code} ${logs()}`);
  assert.equal(sawContractRefusal, true, 'direct submit_report on endpoint:"review" must be refused with contract_endpoint_mismatch');
  assert.equal(qaInvoked, true, 'QA must run before publishing the review');
  assert.equal(f.postedComments.length, 1, 'review summary comment must be published to GitHub');
  assert.match(f.postedComments[0].body, /add\(\) subtracts instead of adding/);
});

test('review-contract task refuses delivery:"report" nomination and defaults reviewer nomination without delivery to post_review + QA + GitHub publish', { timeout: 60000 }, async t => {
  let sawNominationRefusal = false;
  let qaInvoked = false;
  let triedReportNomination = false;
  const f = await reviewEndpointE2EFixture(t, body => {
    const tools = (body.tools || []).map(x => x.function.name);
    const toolOutputs = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    if (tools.includes('submit_acceptance')) {
      qaInvoked = true;
      return call('submit_acceptance', { pass: true, issues: [] });
    }
    if (tools.includes('submit_role_result')) {
      return call('submit_role_result', {
        summary: 'calc.mjs subtracts b from a on line 1.',
        findings: [{ description: 'add(a, b) returns a - b instead of a + b', evidence: ['calc.mjs:1'], severity: 'high' }],
        inspected_scope: ['calc.mjs'],
        unknowns: [],
      });
    }
    const delegatedRef = toolOutputs.find(o => typeof o?.result_ref === 'string')?.result_ref;
    if (!delegatedRef) {
      return call('delegate_role', { role: 'reviewer', purpose: 'Inspect PR #42 diff for bugs', refs: [] });
    }
    if (!triedReportNomination) {
      triedReportNomination = true;
      return call('nominate_delivery', { result_ref: delegatedRef, delivery: 'report' });
    }
    const lastOut = toolOutputs.at(-1);
    if (lastOut?.error === 'invalid_submission' && lastOut?.reason === 'contract_endpoint_mismatch') {
      sawNominationRefusal = true;
    }
    // Omit `delivery`: review-contract task must default to `post_review`, validate reviewer findings, run QA, and publish!
    return call('nominate_delivery', { result_ref: delegatedRef });
  }, { flatRouting: false });

  const done = await f.run();
  const logs = () => JSON.stringify(copyAll(f.h.store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId));
  assert.equal(done.status, 'succeeded', `${done.status} ${done.error_code} ${logs()}`);
  assert.equal(sawNominationRefusal, true, 'nominate_delivery(delivery:"report") on endpoint:"review" must be refused');
  assert.equal(qaInvoked, true, 'QA must run on nominated reviewer delivery');
  assert.equal(f.postedComments.length, 1, 'nominated reviewer result must publish a GitHub review comment');
  assert.match(f.postedComments[0].body, /calc\.mjs subtracts b from a/);
});

// #476 with a delegation: a higher priority task takes the slot while the reviewer works. The reviewer's holder lost its
// claim, so it cannot record its assignment's end; once the task runs again, the Manager's same delegation continues that
// assignment under the new claim instead of being refused as already running.
test('a review preempted while its reviewer works continues the same assignment when it runs again', { timeout: 60000 }, async t => {
  const { updateTask } = await import('../../../../dist/tasks/repo/tasks.js');
  const { guardChanged } = await import('../../../../dist/tasks/guard-state.js');
  let f, preempted = false;
  // The scheduler's own preemption, as tasks/priority.ts does it: queued again, claim gone, the code says why.
  const preempt = async () => f.h.store.pg.transaction(async sql => {
    await updateTask(f.h.store, f.taskId, { status: 'queued', claim_token: null, error_code: 'preempted_by_priority', next_run_at: 0, updated_at: new Date().toISOString() });
    await sql`DELETE FROM task_claims WHERE task_id=${f.taskId}`;
    await f.h.store.changes.changed('task_claims');
    await guardChanged(f.h.store, [f.taskId]);
  });
  f = await reviewEndpointE2EFixture(t, async body => {
    const tools = (body.tools || []).map(x => x.function.name);
    const toolOutputs = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    if (tools.includes('submit_acceptance')) return call('submit_acceptance', { pass: true, issues: [] });
    if (tools.includes('submit_role_result')) {
      if (!toolOutputs.length) {
        if (!preempted) { preempted = true; await preempt(); }
        const ref = /task_history:\d+/.exec(JSON.stringify(body.messages))?.[0];
        return call('read_task_record', { ref });
      }
      return call('submit_role_result', { summary: 'calc.mjs subtracts b from a on line 1.', findings: [{ description: 'add(a, b) returns a - b', evidence: ['calc.mjs:1'], severity: 'high' }], inspected_scope: ['calc.mjs'], unknowns: [] });
    }
    const delegatedRef = toolOutputs.find(o => typeof o?.result_ref === 'string')?.result_ref;
    if (!delegatedRef) return call('delegate_role', { role: 'reviewer', purpose: 'Inspect PR #42 diff for bugs', refs: [] });
    return call('nominate_delivery', { result_ref: delegatedRef });
  }, { flatRouting: false });
  const store = f.h.store, logs = () => JSON.stringify(copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId));
  const reviewer = () => copyAll(store, "SELECT a.status FROM role_assignments a JOIN role_instances i ON i.id=a.instance_id WHERE a.task_id=? AND i.role='reviewer'", f.taskId);
  await seed(store, "UPDATE tasks SET status='queued',claim_token=NULL,next_run_at=0 WHERE id=?", f.taskId);
  await f.engine.tick();
  assert.ok(f.engine.active.has(f.taskId), 'the engine claimed the task');
  await f.engine.active.get(f.taskId);
  let task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', f.taskId);
  assert.deepEqual([task.status, task.error_code], ['queued', 'preempted_by_priority'], logs());
  assert.deepEqual(reviewer().map(a => a.status), ['running'], 'the preempted holder could not end the assignment');

  task = await f.run();
  assert.equal(task.status, 'succeeded', `${task.status} ${task.error_code} ${logs()}`);
  assert.ok(!logs().includes('role_run_already_active'), logs());
  assert.deepEqual(reviewer().map(a => a.status), ['completed'], 'the same assignment continued');
  assert.equal(f.postedComments.length, 1, 'the review is published once');
});

// Safe shutdown (#1463): a run stops at its next model request while the control plane is paused. The task waits queued
// with its phase, workspace and attempt; the paused process claims nothing; a new process continues the same assignment,
// so no tool runs twice and the review is published once.
test('a review paused at the reviewer\'s model boundary continues after a restart without repeating a tool or a comment', { timeout: 60000 }, async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  const { interruptRuns } = await import('../../../../dist/tasks/trace.js');
  t.after(() => safeShutdown.reset());
  let paused = false, seen = null;
  const f = await reviewEndpointE2EFixture(t, body => {
    const tools = (body.tools || []).map(x => x.function.name);
    const toolOutputs = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    if (tools.includes('submit_acceptance')) return call('submit_acceptance', { pass: true, issues: [] });
    if (tools.includes('submit_role_result')) {
      if (!toolOutputs.length) {
        // The reviewer's first step reads its handoff; the update is requested while that tool call runs. The pause
        // reports the running task as work it waits for (the engine's own report, not a stand-in).
        if (!paused) { paused = true; safeShutdown.begin({ waitMs: 60_000, by: 'test' }); seen = safeShutdown.current; }
        const ref = /task_history:\d+/.exec(JSON.stringify(body.messages))?.[0];
        return call('read_task_record', { ref });
      }
      return call('submit_role_result', { summary: 'calc.mjs subtracts b from a on line 1.', findings: [{ description: 'add(a, b) returns a - b', evidence: ['calc.mjs:1'], severity: 'high' }], inspected_scope: ['calc.mjs'], unknowns: [] });
    }
    const delegatedRef = toolOutputs.find(o => typeof o?.result_ref === 'string')?.result_ref;
    if (!delegatedRef) return call('delegate_role', { role: 'reviewer', purpose: 'Inspect PR #42 diff for bugs', refs: [] });
    return call('nominate_delivery', { result_ref: delegatedRef });
  }, { flatRouting: false });
  const store = f.h.store, logs = () => JSON.stringify(copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId));
  const reads = () => copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id=? AND type='role_record_read'", f.taskId).n;

  // Claimed by the engine itself, so the task is in its running work while it runs.
  await seed(store, "UPDATE tasks SET status='queued',claim_token=NULL,next_run_at=0 WHERE id=?", f.taskId);
  const ticket = copyGet(store, 'SELECT queue_seq FROM tasks WHERE id=?', f.taskId).queue_seq;
  await f.engine.tick();
  assert.ok(f.engine.active.has(f.taskId), 'the engine claimed the task');
  await f.engine.active.get(f.taskId);
  assert.equal(seen.state, 'pausing', 'the pause waits while the task runs');
  assert.deepEqual(seen.working.filter(w => w.kind === 'task').map(w => w.id), [f.taskId]);
  assert.match(seen.working.find(w => w.id === f.taskId).detail, /reviewer/, 'the report names the role working now');
  safeShutdown.tick();
  assert.equal(safeShutdown.current.state, 'paused', 'the pause completes once the run stopped at its boundary');
  let task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', f.taskId);
  assert.deepEqual([task.status, task.error_code, task.attempt], ['queued', 'maintenance_paused', 1], logs());
  assert.equal(task.queue_seq, ticket, 'a paused task keeps its place in line');
  const workspace = task.workspace_id, phase = task.phase;
  assert.ok(workspace, 'the workspace is kept');
  assert.equal(reads(), 1, 'the tool that had started finished and its result was recorded');
  const assignment = copyGet(store, "SELECT a.status FROM role_assignments a JOIN role_instances i ON i.id=a.instance_id WHERE a.task_id=? AND i.role='reviewer'", f.taskId);
  assert.equal(assignment.status, 'paused', 'a paused worker keeps its assignment');
  const reviewerRun = copyGet(store, "SELECT status,stop_reason FROM task_runs WHERE task_id=? AND role='reviewer' ORDER BY rowid LIMIT 1", f.taskId);
  assert.deepEqual([reviewerRun.status, reviewerRun.stop_reason], ['stopped', 'maintenance_paused']);
  const contents = copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId).map(r => JSON.parse(r.content));
  assert.ok(contents.some(c => c.type === 'paused' && c.code === 'maintenance_paused'));
  assert.ok(!contents.some(c => c.type === 'fault'), 'a pause is no fault');
  assert.equal(f.postedComments.length, 0);
  // While paused, nothing is claimed: the paused task is queued and due, yet the engine leaves it.
  await f.engine.tick();
  assert.equal(f.engine.active.size, 0);

  // The next process: the pause is gone and the restart ends whatever was left running.
  safeShutdown.reset(); await interruptRuns(store);
  task = await f.run();
  assert.equal(task.status, 'succeeded', `${task.status} ${task.error_code} ${logs()}`);
  assert.deepEqual([task.attempt, task.workspace_id], [1, workspace], `continued in phase ${phase} with the same attempt and workspace`);
  assert.equal(reads(), 1, 'the reviewer continued from its transcript instead of running its tool again');
  const assignments = copyAll(store, "SELECT a.status FROM role_assignments a JOIN role_instances i ON i.id=a.instance_id WHERE a.task_id=? AND i.role='reviewer'", f.taskId);
  assert.deepEqual(assignments.map(a => a.status), ['completed'], 'the same assignment continued');
  assert.equal(f.postedComments.length, 1, 'the review is published once');
});

test('a review paused during independent QA (phase=acceptance) resumes after restart without fault or extra attempt (#428)', { timeout: 60000 }, async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  const { interruptRuns } = await import('../../../../dist/tasks/trace.js');
  t.after(() => safeShutdown.reset());
  let paused = false;
  const f = await reviewEndpointE2EFixture(t, body => {
    const tools = (body.tools || []).map(x => x.function.name);
    const toolOutputs = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    if (tools.includes('submit_acceptance')) {
      if (!paused) {
        paused = true;
        safeShutdown.begin({ waitMs: 60_000, by: 'test' });
        return call('read_task_history', { offset: 0, limit: 5 });
      }
      return call('submit_acceptance', { pass: true, issues: [] });
    }
    if (tools.includes('submit_role_result')) {
      return call('submit_role_result', { summary: 'calc.mjs subtracts b from a on line 1.', findings: [{ description: 'add(a, b) returns a - b', evidence: ['calc.mjs:1'], severity: 'high' }], inspected_scope: ['calc.mjs'], unknowns: [] });
    }
    const delegatedRef = toolOutputs.find(o => typeof o?.result_ref === 'string')?.result_ref;
    if (!delegatedRef) return call('delegate_role', { role: 'reviewer', purpose: 'Inspect PR #42 diff for bugs', refs: [] });
    return call('nominate_delivery', { result_ref: delegatedRef });
  }, { flatRouting: false });
  const store = f.h.store, logs = () => JSON.stringify(copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', f.taskId));
  await seed(store, "UPDATE tasks SET status='queued',claim_token=NULL,next_run_at=0 WHERE id=?", f.taskId);
  const ticket = copyGet(store, 'SELECT queue_seq FROM tasks WHERE id=?', f.taskId).queue_seq;
  await f.engine.tick();
  assert.ok(f.engine.active.has(f.taskId), 'the engine claimed the task');
  await f.engine.active.get(f.taskId);
  safeShutdown.tick();
  assert.equal(safeShutdown.current.state, 'paused');

  let task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', f.taskId);
  assert.deepEqual([task.status, task.phase, task.error_code, task.attempt], ['queued', 'acceptance', 'maintenance_paused', 1], logs());
  assert.equal(task.queue_seq, ticket, 'a paused acceptance task keeps its place in line');
  const workspace = task.workspace_id;
  assert.ok(workspace);
  const qaRun = copyGet(store, "SELECT status,stop_reason FROM task_runs WHERE task_id=? AND role='qa' ORDER BY rowid DESC LIMIT 1", f.taskId);
  const verificationRun = copyGet(store, "SELECT status,stop_reason FROM task_runs WHERE task_id=? AND kind='verification' ORDER BY rowid DESC LIMIT 1", f.taskId);
  assert.deepEqual([qaRun.status, qaRun.stop_reason], ['stopped', 'maintenance_paused']);
  assert.deepEqual([verificationRun.status, verificationRun.stop_reason], ['stopped', 'maintenance_paused']);
  assert.equal(Number(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id=? AND type='acceptance_fault'", f.taskId).n), 0);
  assert.equal(Number(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id=? AND type='acceptance_paused'", f.taskId).n), 1);
  assert.equal(f.postedComments.length, 0);

  safeShutdown.reset();
  await interruptRuns(store);
  task = await f.run();
  assert.equal(task.status, 'succeeded', `${task.status} ${task.error_code} ${logs()}`);
  assert.deepEqual([task.attempt, task.workspace_id], [1, workspace]);
  assert.equal(f.postedComments.length, 1, 'the review is published once after QA resumes');
});

test('M3 Option A: whitelisted flat single-role routing executes reviewer/dev directly inside runTeam while complex development stays in team coordination', { timeout: 60000 }, async t => {
  // 1. PR review flat-routes directly to `reviewer` inside runTeam (zero manager turn), keeps QA & GitHub publish.
  let flatReviewerSawFlatMetadata = false;
  const fRev = await reviewEndpointE2EFixture(t, body => {
    const tools = (body.tools || []).map(x => x.function.name);
    if (tools.includes('submit_acceptance')) return call('submit_acceptance', { pass: true, issues: [] });
    if (body.messages.some(m => typeof m.content === 'string' && m.content.includes('"category":"pr_issue_review"'))) {
      flatReviewerSawFlatMetadata = true;
    }
    return call('post_review', {
      target: { type: 'pr', number: 42 },
      summary: 'Flat reviewer inspection completed cleanly.',
      findings: [{ body: 'calc.mjs subtracts b from a.', format: 'inline', path: 'calc.mjs', line: 1, side: 'RIGHT', actionable: true }],
    });
  });
  const doneRev = await fRev.run();
  assert.equal(doneRev.status, 'succeeded', `${doneRev.status} ${doneRev.error_code}`);
  assert.equal(flatReviewerSawFlatMetadata, true, 'flat-routed reviewer must receive flat_routing metadata');
  const revEntry = JSON.parse(copyGet(fRev.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='controller_entry' ORDER BY id DESC LIMIT 1", fRev.taskId).data);
  assert.equal(revEntry.execution_mode, 'flat_single_role');
  assert.equal(revEntry.flat_role, 'reviewer');
  assert.equal(revEntry.flat_category, 'pr_issue_review');
  const revRoles = copyAll(fRev.h.store, "SELECT role FROM task_runs WHERE task_id=? ORDER BY rowid", fRev.taskId).map(r => r.role);
  assert.ok(revRoles.includes('reviewer') && revRoles.includes('qa'), `expected reviewer+qa runs, got ${revRoles.join(',')}`);
  assert.ok(!revRoles.includes('manager'), `flat review must skip manager orchestration turn, got ${revRoles.join(',')}`);
  assert.equal(copyGet(fRev.h.store, "SELECT count(*) n FROM task_history WHERE task_id=? AND type='flat_role_direct_delivery'", fRev.taskId).n, 1);

  // 2. Script fallback flat-routes directly to `dev` inside runTeam and still runs validateOwnNomination.
  let ownValidatedRole = null;
  const fFb = await teamFixture(t, () => call('submit_report', { summary: 'Handled script fallback directly.', artifacts: [] }), { writes: ['github'], ceiling: 'comment' });
  await seed(
    fFb.s,
    "UPDATE tasks SET input=? WHERE id='t'",
    JSON.stringify({ generic: true, source_rule_id: 'rule_fb_1', script_fallback_context: { error_code: 'runtime_error' } }),
  );
  fFb.task = copyGet(fFb.s, "SELECT * FROM tasks WHERE id='t'");
  const fbRes = await runTeam({
    store: fFb.s,
    task: fFb.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Script fallback',
    prompt: JSON.stringify({ request: 'Fix failed script event' }),
    tools: [tool('read_file'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async () => ({ ok: true }),
  }, {
    entry: 'request',
    prepare: async () => {},
    validateOwnNomination: async (_v, ctx) => { ownValidatedRole = ctx?.nominatedRole || null; },
  });
  assert.equal(fbRes.summary, 'Handled script fallback directly.');
  assert.equal(ownValidatedRole, 'dev');
  const fbEntry = JSON.parse(copyGet(fFb.s, "SELECT data FROM task_history WHERE task_id='t' AND type='controller_entry' ORDER BY id DESC LIMIT 1").data);
  assert.equal(fbEntry.execution_mode, 'flat_single_role');
  assert.equal(fbEntry.flat_role, 'dev');
  assert.equal(fbEntry.flat_category, 'script_fallback');

  // 3. Complex pull_request development NEVER flat-routes — always executes Task Manager team coordination!
  const fDev = await teamFixture(t, () => call('submit_report', { summary: 'Coordinated dev delivery.', artifacts: [] }), { writes: ['pull_request'], ceiling: 'develop' });
  await seed(fDev.s, "UPDATE tasks SET input=? WHERE id='t'", JSON.stringify({ generic: true, intent: 'development', task_type: 'develop' }));
  fDev.task = copyGet(fDev.s, "SELECT * FROM tasks WHERE id='t'");
  await runTeam({
    store: fDev.s,
    task: fDev.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Complex dev',
    prompt: JSON.stringify({ request: 'Implement feature PR' }),
    tools: [tool('read_file'), tool('write_file'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async () => ({ ok: true }),
  }, { entry: 'request', prepare: async () => {} });
  const devEntry = JSON.parse(copyGet(fDev.s, "SELECT data FROM task_history WHERE task_id='t' AND type='controller_entry' ORDER BY id DESC LIMIT 1").data);
  assert.equal(devEntry.execution_mode, 'team_coordination');
  assert.equal(devEntry.route_reason, 'development_requires_team_coordination');
});

test('runTeam avoids duplicating supplemental tools in flat and delegated specs while still surfacing upstream duplicate spec.tools as agent_tools_invalid (#471)', async t => {
  // 1. Flat single-role route: pre-existing read_task_record / workspace tool in spec.tools must not be duplicated.
  const flatSeenTools = [];
  const fFlat = await teamFixture(t, body => {
    flatSeenTools.push((body.tools || []).map(x => x.function.name));
    return call('submit_report', { summary: 'Flat dedup ok.', artifacts: [] });
  }, { writes: ['github'], ceiling: 'issue' });
  await seed(
    fFlat.s,
    "UPDATE tasks SET input=? WHERE id='t'",
    JSON.stringify({ generic: true, event_trigger_id: 'etr_flat_dedup' }),
  );
  fFlat.task = copyGet(fFlat.s, "SELECT * FROM tasks WHERE id='t'");
  const flatRes = await runTeam({
    store: fFlat.s,
    task: fFlat.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Flat dedup',
    prompt: JSON.stringify({ request: 'Check flat supplemental tools' }),
    tools: [tool('read_file'), tool('read_task_record'), tool('list_workspaces'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async () => ({ ok: true }),
  }, {
    entry: 'request',
    prepare: async () => {},
    workspace: { plannedWorktree: async () => ({ state: 'planned', head_sha: 'a'.repeat(40), mode: 'read' }) },
  });
  assert.equal(flatRes.summary, 'Flat dedup ok.');
  assert.equal(flatSeenTools[0].filter(n => n === 'read_task_record').length, 1);
  assert.equal(flatSeenTools[0].filter(n => n === 'list_workspaces').length, 1);
  assert.equal(flatSeenTools[0].filter(n => n === 'use_workspace').length, 1);

  // 2. Delegated dev & observer (reviewer): pre-existing read_task_record / submit_role_result must not be duplicated.
  const delegatedSeen = { dev: [], reviewer: [] };
  const fDel = await teamFixture(t, body => {
    const names = (body.tools || []).map(x => x.function.name);
    if (names.includes('delegate_role')) {
      const results = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      const refs = results.filter(r => typeof r?.result_ref === 'string').map(r => r.result_ref);
      if (refs.length === 0) return call('delegate_role', { role: 'dev', purpose: 'Run dev with pre-existing read_task_record', refs: [] });
      if (refs.length === 1) return call('delegate_role', { role: 'reviewer', purpose: 'Run observer with pre-existing supplemental tools', refs: [refs[0]] });
      return call('nominate_delivery', { result_ref: refs[0] });
    }
    if (names.includes('submit_role_result')) {
      delegatedSeen.reviewer.push(names);
      return call('submit_role_result', { summary: 'Observer ok.', findings: [], inspected_scope: ['demo'], unknowns: [] });
    }
    delegatedSeen.dev.push(names);
    return call('submit_report', { summary: 'Delegated dev ok.', artifacts: [] });
  }, { writes: [], ceiling: 'develop' });
  const delRes = await runTeam({
    store: fDel.s,
    task: fDel.task,
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Delegation dedup',
    prompt: JSON.stringify({ request: 'Check delegated supplemental tools' }),
    tools: [tool('read_file'), tool('read_task_record'), tool('submit_report')],
    finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
    execute: async () => ({ ok: true }),
  }, {
    entry: 'request',
    prepare: async () => {},
    observerTools: [tool('read_file'), tool('read_task_record'), tool('submit_role_result')],
  });
  assert.equal(delRes.summary, 'Delegated dev ok.');
  assert.equal(delegatedSeen.dev[0].filter(n => n === 'read_task_record').length, 1);
  assert.equal(delegatedSeen.reviewer[0].filter(n => n === 'read_task_record').length, 1);
  assert.equal(delegatedSeen.reviewer[0].filter(n => n === 'submit_role_result').length, 1);

  // 3. Upstream duplicate tools in spec.tools must NOT be masked in either flat mode or Manager team mode.
  for (const [label, extraInput] of [
    ['flat_single_role', { event_trigger_id: 'etr_dup_check' }],
    ['team_coordination', { flat_routing: false }],
  ]) {
    const fDup = await teamFixture(t, () => {
      throw new Error(`model should never be called when upstream spec.tools has duplicates (${label})`);
    }, { writes: ['github'], ceiling: 'issue' });
    await seed(
      fDup.s,
      "UPDATE tasks SET input=? WHERE id='t'",
      JSON.stringify({ generic: true, ...extraInput }),
    );
    fDup.task = copyGet(fDup.s, "SELECT * FROM tasks WHERE id='t'");
    await assert.rejects(
      runTeam({
        store: fDup.s,
        task: fDup.task,
        redactor: new Redactor(),
        guard: async () => {},
        system: 'Duplicate upstream tool test',
        prompt: JSON.stringify({ request: 'Should reject duplicate github_write' }),
        tools: [tool('read_file'), tool('github_write'), tool('github_write'), tool('submit_report')],
        grants: name => (name === 'github_write' || name === 'submit_report' ? true : undefined),
        finish: { name: 'submit_report', names: ['submit_report'], validate: v => ({ ...v, delivery: 'report' }) },
        execute: async () => ({ ok: true }),
      }, { entry: 'request', prepare: async () => {} }),
      err => err?.code === 'agent_tools_invalid' && err?.state === 'waiting_configuration',
      `expected agent_tools_invalid for ${label}`,
    );
  }
});
