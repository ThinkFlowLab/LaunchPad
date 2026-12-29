import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { piAdapter } from '../../../../dist/agent/pi.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { HttpError } from '../../../../dist/core/security.js';
import { deliverMailboxTokenReply, deliverMailboxToolReply } from '../../../../dist/roles/task-tools.js';
import { agentOperation, agentPollWaitLimit } from '../../../../runner/agent.mjs';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../../../runner/command-policy.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// The control plane's side of a Pi session's mailbox (src/agent/pi.ts): how it starts the session and how often it polls,
// against a runner that holds polls (#1277) and against one that answers at once (an older image, a test double).
const T = 'a'.repeat(48), M = 'b'.repeat(48);
async function open() {
  const directory = mkdtempSync(join(tmpdir(), 'pi-mailbox-'));
  const value = await openStore(join(directory, 'control.sqlite'), Buffer.alloc(32, 7));
  await seed(value, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(value, "INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  await seed(value, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','running','Fixture','{}')");
  return { value, close: () => { value.close(); rmSync(directory, { recursive: true, force: true }); } };
}
async function store(t) { const opened = await open(); t.after(opened.close); return opened.value; }
// A runner mailbox; polls(request, n) answers the n-th poll (from 1), runtimes(n) the n-th runtime query. answer() is
// what the runner says, before any transport; logs holds what the session logged.
function computer({ legacy = false, version = '1.4.0', polls, runtimes = () => ({ agent: 'pi', version }) }) {
  const calls = [], logs = [];
  const answer = async request => {
    const call = { type: request.type, request, at: Date.now() }; calls.push(call);
    if (request.type === 'workspace_agent_config') {
      if (legacy || !request.start) return { written: true };
      const runtime = { agent: 'pi', package: '@earendil-works/pi-coding-agent', version };
      return request.runtime_version !== undefined && request.runtime_version !== version ? { written: false, started: false, runtime } : { written: true, started: true, runtime };
    }
    if (request.type === 'workspace_agent_runtime') return runtimes(calls.filter(c => c.type === 'workspace_agent_runtime').length);
    if (request.type === 'workspace_agent_start') return { started: true };
    if (request.type === 'workspace_agent_poll') { const value = await polls(request, calls.filter(c => c.type === 'workspace_agent_poll').length); call.returned = Date.now(); return value; }
    return { written: true };
  };
  return { calls, logs, answer, workspace: { call: (_key, request) => answer(request), deliver: answer, log: value => logs.push(value) } };
}
async function run(t, mailbox, { store: given, ...extra } = {}) {
  const db = given ?? await store(t);
  const adapter = piAdapter({ store: db, taskId: 't', task: copyGet(db, "SELECT * FROM tasks WHERE id='t'"), workspace: mailbox.workspace, redactor: new Redactor(), guard: async () => {},
    config: { prompt: 'hello', tools: [], control_tools: ['probe'] }, runtime: { version: '1.4.0', report: () => {} }, offered: () => true,
    control: async () => ({ result: { ok: true } }), complete: state => state.result, ...extra });
  return adapter({ request: async () => ({ value: { choices: [{ message: { role: 'assistant', content: 'ok' } }] }, status: 200, model: { model: 'm' } }), model: { id: 'm', model: 'm', url: 'http://127.0.0.1:9/v1', key: 'k' } });
}
const types = mailbox => mailbox.calls.map(call => call.type);
const gaps = mailbox => { const polls = mailbox.calls.filter(call => call.type === 'workspace_agent_poll'); return polls.slice(1).map((call, i) => call.at - polls[i].returned); };

test('with a runner that holds polls, one call starts the session and polls follow each other, naming what is already handled', async t => {
  const mailbox = computer({ polls: (_request, n) => [
    { state: 'running', long_poll: true, events: [], offset: 0, tool_requests: [{ id: T, kind: 'control', name: 'probe', arguments: {} }] },
    { state: 'running', long_poll: true, events: [], offset: 0, tool_requests: [{ id: T, stub: true }], token_requests: [{ id: M }] },
    { state: 'running', long_poll: true, events: [], offset: 0, tool_requests: [{ id: T, stub: true }], token_requests: [{ id: M, stub: true }] },
    { state: 'completed', long_poll: true, events: [], offset: 0, result: { summary: 'done' } },
  ][n - 1] });
  assert.deepEqual(await run(t, mailbox), { summary: 'done' });
  const [gateway, config, ...rest] = mailbox.calls;
  assert.equal(gateway.type, 'workspace_agent_gateway');
  assert.deepEqual([config.type, config.request.start, config.request.runtime_version], ['workspace_agent_config', true, '1.4.0']);
  assert.ok(!types(mailbox).includes('workspace_agent_runtime') && !types(mailbox).includes('workspace_agent_start'), types(mailbox).join());
  const parsedGateway = JSON.parse(Buffer.from(gateway.request.base64, 'base64').toString('utf8'));
  const parsedConfig = JSON.parse(Buffer.from(config.request.base64, 'base64').toString('utf8'));
  assert.ok(typeof parsedGateway.model_gateway_url === 'string' && parsedGateway.model_gateway_url.startsWith('http://127.0.0.1:'));
  assert.ok(typeof parsedGateway.run_token === 'string' && parsedGateway.run_token.length > 10);
  assert.equal(parsedConfig.run_token, undefined);
  assert.equal(parsedConfig.model_gateway_url, undefined);
  const polls = rest.filter(call => call.type === 'workspace_agent_poll').map(call => call.request);
  // The control plane asks for exactly what the runner allows (runner/agent.mjs).
  assert.ok(polls.every(request => request.wait_ms === agentPollWaitLimit));
  // The control tool and token request are tracked as known IDs across subsequent polls (model requests go over the HTTP/UDS gateway, not the mailbox).
  assert.deepEqual([polls[0].known_tool_ids, polls[0].known_token_ids], [undefined, undefined]);
  assert.deepEqual(polls[1].known_tool_ids, [T]); assert.deepEqual(polls[2].known_token_ids, [M]);
  assert.deepEqual([polls[3].known_tool_ids, polls[3].known_token_ids], [[T], [M]]);
  assert.ok(gaps(mailbox).every(gap => gap < 450), gaps(mailbox).join());
});

test('with a runner that answers at once, the runtime query and start follow the configuration and polls keep 500 ms apart', async t => {
  const mailbox = computer({ legacy: true, polls: (_request, n) => n < 3 ? { state: 'running', events: [], offset: 0 } : { state: 'completed', events: [], offset: 0, result: { summary: 'done' } } });
  assert.deepEqual(await run(t, mailbox), { summary: 'done' });
  assert.deepEqual(types(mailbox).slice(0, 5), ['workspace_agent_gateway', 'workspace_agent_config', 'workspace_agent_runtime', 'workspace_agent_start', 'workspace_agent_poll']);
  assert.ok(gaps(mailbox).length === 2 && gaps(mailbox).every(gap => gap >= 450), gaps(mailbox).join());
});

test('another Pi version stops a new session before it starts, as the separate runtime query did', async t => {
  for (const legacy of [false, true]) {
    const mailbox = computer({ legacy, version: '9.9.9', polls: () => assert.fail('no poll') });
    await assert.rejects(run(t, mailbox), error => error.code === 'harness_version_mismatch' && /9\.9\.9/.test(error.detail));
    assert.ok(!types(mailbox).includes('workspace_agent_start') && !types(mailbox).includes('workspace_agent_poll'), types(mailbox).join());
  }
});

// A run that ignores the cancel keeps polling for good; the timeout turns that into a failure.
test('a held poll ends at once when the session is cancelled or background work fails', { timeout: 60_000 }, async t => {
  // Like the runner, a held poll answers "nothing new" once its wait_ms is over, so a run that did not cut the poll short
  // ends only after agentPollWaitLimit. The stores are created before the clock starts: a new schema alone takes seconds
  // on a busy machine.
  const held = request => new Promise(resolve => {
    const timer = setTimeout(resolve, request.wait_ms, { state: 'running', long_poll: true, events: [], offset: 0 });
    t.after(() => clearTimeout(timer));
  });
  const controller = new AbortController(), cancelled = new Error('cancelled by the user');
  const waiting = computer({ polls: held }), first = await store(t);
  setTimeout(() => controller.abort(cancelled), 100);
  const start = Date.now();
  await assert.rejects(run(t, waiting, { store: first, signal: controller.signal }), error => error === cancelled);
  assert.ok(Date.now() - start < agentPollWaitLimit, `${Date.now() - start} ms`);

  // The tool's reply cannot be delivered while the next poll is held.
  const failing = computer({ polls: (request, n) => n === 1 ? { state: 'running', long_poll: true, events: [], offset: 0, tool_requests: [{ id: T, kind: 'repository', name: 'github_read', arguments: {} }] } : held(request) });
  const deliver = failing.workspace.deliver;
  failing.workspace.deliver = async request => request.type === 'workspace_agent_tool' ? { error: 'runner_operation_failed' } : deliver(request);
  const second = await store(t), began = Date.now();
  await assert.rejects(run(t, failing, { store: second }), error => error.code === 'execution_interrupted');
  assert.ok(Date.now() - began < agentPollWaitLimit, `${Date.now() - began} ms`);
});

// #1460: a poll the manager did not answer (Workspace.deliver's manager_unavailable: ManagerClient's timeout during a
// control-plane stall, a dropped connection, an unreadable body) is asked again for a bounded window instead of ending a
// session that is still running. The task, conversation and service-turn sessions share the loop; each is run here.
const unanswered = { error: 'manager_unavailable' }, quick = { windowMs: 60_000, delaysMs: [5, 10] };
const shapes = {
  task: () => ({}),
  conversation: () => ({ conversation: { offset: 0, boundary: async () => ({}) } }),
  'service turn': () => ({ service: { steer: () => [], boundary: async () => ({ messages: [] }), text: async () => {}, responded: () => {}, retry: async () => {} } }),
};
const retries = mailbox => mailbox.logs.filter(entry => entry.type === 'manager_retry');
// One store for the tests below: a new schema takes seconds on a busy machine, and their sessions only read task 't'.
let kept = null; after(() => kept?.close());
const shared = async () => (kept ??= await open()).value;
const pollRequests = mailbox => mailbox.calls.filter(call => call.type === 'workspace_agent_poll').map(call => call.request);

for (const [name, shape] of Object.entries(shapes)) {
  test(`${name}: unanswered polls are asked again from the same offset with the same handled ids, and the session completes`, async t => {
    const mailbox = computer({ polls: (_request, n) => [
      { state: 'running', long_poll: true, events: [{ type: 'model', step: 1 }], offset: 1, tool_requests: [{ id: T, kind: 'control', name: 'probe', arguments: {} }] },
      unanswered,
      unanswered,
      { state: 'running', long_poll: true, events: [{ type: 'model', step: 2 }], offset: 2, tool_requests: [{ id: T, stub: true }] },
      { state: 'completed', long_poll: true, events: [], offset: 2, result: { summary: 'done' } },
    ][n - 1] });
    const extra = shape();
    assert.deepEqual(await run(t, mailbox, { ...extra, store: await shared(), managerReadRetry: quick }), { summary: 'done' });
    const polls = pollRequests(mailbox);
    assert.equal(polls.length, 5);
    assert.deepEqual(polls.slice(1, 4).map(request => [request.offset, request.known_tool_ids]), [[1, [T]], [1, [T]], [1, [T]]]);
    // Every event is logged once, and every retry once, with its delay.
    assert.deepEqual(mailbox.logs.filter(entry => entry.type === 'model').map(entry => entry.step), [1, 2]);
    assert.deepEqual(retries(mailbox).map(entry => [entry.operation, entry.attempt, entry.delay_ms, entry.offset]), [['workspace_agent_poll', 1, 5, 1], ['workspace_agent_poll', 2, 10, 1]]);
    if (extra.conversation) assert.equal(extra.conversation.offset, 2);
  });

  test(`${name}: polls the manager keeps leaving unanswered end the session as before once the window is over`, async t => {
    const mailbox = computer({ polls: (_request, n) => n === 1 ? { state: 'running', long_poll: true, events: [], offset: 0 } : unanswered });
    const began = Date.now();
    await assert.rejects(run(t, mailbox, { ...shape(), store: await shared(), managerReadRetry: { windowMs: 150, delaysMs: [10, 20] } }),
      error => error.code === 'execution_interrupted' && error.state === 'waiting_environment' && /manager 连续 \d+ 次没有回答.*offset=0/.test(error.detail));
    assert.ok(Date.now() - began >= 150, `${Date.now() - began} ms`);
    // The first answered poll, a poll per retry, and the unanswered poll after the window that ends the session. The last
    // delay repeats; how many retries fit depends on how late the timers fire.
    const delays = retries(mailbox).map(entry => entry.delay_ms);
    assert.equal(pollRequests(mailbox).length, delays.length + 2);
    assert.ok(delays.length >= 2 && delays[0] === 10 && delays.slice(1).every(delay => delay === 20), delays.join());
  });

  test(`${name}: what the runner answers stops the session at once, an error included`, async t => {
    for (const answer of [{ state: 'interrupted', events: [], offset: 0 }, { state: 'missing', events: [], offset: 0 }, { error: 'runner_operation_failed', detail: 'workspace_agent_poll: EIO' }]) {
      const mailbox = computer({ polls: () => answer });
      await assert.rejects(run(t, mailbox, { ...shape(), store: await shared(), managerReadRetry: quick }), error => error.code === 'execution_interrupted');
      assert.deepEqual([pollRequests(mailbox).length, retries(mailbox).length], [1, 0], JSON.stringify(answer));
    }
  });
}

test('the runtime query is asked again too, and ends the session as an interruption when the window is over', async t => {
  const mailbox = computer({ legacy: true, runtimes: n => n === 1 ? unanswered : { agent: 'pi', version: '1.4.0' }, polls: () => ({ state: 'completed', events: [], offset: 0, result: { summary: 'done' } }) });
  assert.deepEqual(await run(t, mailbox, { store: await shared(), managerReadRetry: quick }), { summary: 'done' });
  assert.deepEqual(retries(mailbox).map(entry => [entry.operation, entry.attempt]), [['workspace_agent_runtime', 1]]);

  const silent = computer({ legacy: true, runtimes: () => unanswered, polls: () => assert.fail('no poll') });
  await assert.rejects(run(t, silent, { store: await shared(), managerReadRetry: { windowMs: 50, delaysMs: [10] } }), error => error.code === 'execution_interrupted' && /运行时/.test(error.detail));
  assert.ok(!types(silent).includes('workspace_agent_start'), types(silent).join());
});

// The project computer's manager as Workspace sees it. lost(type, n) is what the n-th call of a type throws instead of an
// answer, as ManagerClient does; the calls it lets through reach the runner.
function manager(mailbox, lost) {
  const seen = new Map();
  return { async call(_method, _path, input) {
    const type = input.request.type, n = (seen.get(type) ?? 0) + 1; seen.set(type, n);
    const error = lost(type, n); if (error) throw error;
    return { ok: true, result: await mailbox.answer(input.request) };
  } };
}

test('through Workspace, only a call the manager did not answer is retried, for a task and for a service turn', async t => {
  const value = await shared();   // Each session records its configuration under its own attempt, so the recorded operations of one never answer another.
  let attempt = 0;
  for (const kind of ['task', 'service turn']) {
    const row = { ...copyGet(value, "SELECT * FROM tasks WHERE id='t'"), workspace_id: 'd'.repeat(48), generation: 1, ...(kind === 'service turn' ? { conversation_id: 'c' } : {}) };
    const session = (mailbox, lost) => ({ ...mailbox, workspace: new Workspace(value, manager(mailbox, lost), { ...row, attempt: ++attempt }, new Redactor(), async () => {},
      entry => mailbox.logs.push(entry), kind === 'service turn' ? 'service_role_operations' : undefined) });
    const polls = (_request, n) => n === 1 ? { state: 'running', long_poll: true, events: [], offset: 0 } : { state: 'completed', long_poll: true, events: [], offset: 0, result: { summary: kind } };
    const riding = computer({ polls });
    const lost = (type, n) => type === 'workspace_agent_poll' && [2, 3].includes(n) ? new HttpError(503, 'manager_unavailable') : null;
    assert.deepEqual(await run(t, session(riding, lost), { store: value, managerReadRetry: quick }), { summary: kind });
    assert.equal(retries(riding).length, 2, kind);

    // A refusal the manager did give (here: the runner is not ready or the assistant lease was released) still ends the
    // session at once and preserves the manager error code in the interruption detail instead of reporting unknown only.
    for (const code of ['runner_not_ready', 'assistant_computer_released']) {
      const refused = computer({ polls });
      const refusal = (type, n) => type === 'workspace_agent_poll' && n === 2 ? new HttpError(code === 'assistant_computer_released' ? 410 : 503, code) : null;
      await assert.rejects(
        run(t, session(refused, refusal), { store: value, managerReadRetry: quick }),
        error => error.code === 'execution_interrupted' && new RegExp(`状态=未知（${code}）`).test(error.detail),
      );
      assert.equal(retries(refused).length, 0, `${kind}:${code}`);
    }
  }
});

test('piAdapter propagates upstream HTTP 422 gatewayFailure even if the runner reports completed, while ignoring subagent/compaction errors and clearing on retry success', async t => {
  let responder;
  const upstream = createServer(async (req, res) => {
    for await (const _ of req);
    responder(req, res);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections?.(); }));
  const host = '127.0.0.1:' + upstream.address().port;
  const apiKey = 'sk-fixture-secret-value-422-test';

  const setupStore = async () => {
    const db = await store(t);
    await seed(db,
      'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
      'm422', '101', `http://${host}/v1`, 'deepseek-flash', db.secrets.seal({ value: apiKey }, 'model:m422'), 1, '2026-12-08',
    );
    return db;
  };
  const runWithGateway = (db, mailbox) => {
    const adapter = piAdapter({
      store: db, taskId: 't', task: copyGet(db, "SELECT * FROM tasks WHERE id='t'"), workspace: mailbox.workspace, redactor: new Redactor(), guard: async () => {},
      config: { prompt: 'hello', tools: [], control_tools: [], accept_turn_result: true },
      runtime: { version: '1.4.0', report: () => {} }, offered: () => false, complete: state => state.result,
    });
    return adapter({
      request: async () => assert.fail('direct request unused'),
      model: { id: 'm422', version: 1, model: 'deepseek-flash', url: `http://${host}/v1`, key: apiKey },
    });
  };

  // Case 1: main request returns HTTP 422 and runner still reports state='completed' with empty text -> must raise model_http_422 + redacted detail.
  responder = (_req, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `model not found: deepseek-flash (key=${apiKey})` } }));
  };
  let gw1 = null;
  const mailbox422 = computer({
    polls: async () => {
      const res = await fetch(`${gw1.model_gateway_url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gw1.run_token },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 422);
      return { state: 'completed', events: [], offset: 0, result: { harness_turn: true, text: '' } };
    },
  });
  const origDeliver1 = mailbox422.workspace.deliver;
  mailbox422.workspace.deliver = async request => {
    if (request.type === 'workspace_agent_gateway') gw1 = JSON.parse(Buffer.from(request.base64, 'base64').toString('utf8'));
    return origDeliver1(request);
  };
  await assert.rejects(
    runWithGateway(await setupStore(), mailbox422),
    err => err.code === 'model_http_422'
      && err.state === 'failed'
      && /模型 deepseek-flash（.*）返回 HTTP 422：model not found: deepseek-flash \(key=\[REDACTED\]\)/.test(err.detail)
      && !err.detail.includes(apiKey),
  );

  // Case 2: subagent and compaction HTTP 422 failures must NOT poison main session gatewayFailure.
  let reqIndex = 0;
  responder = (_req, res) => {
    reqIndex++;
    if (reqIndex <= 2) {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'subagent/compaction error' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'main ok' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  };
  let gw2 = null;
  const mailboxSub = computer({
    polls: async () => {
      await fetch(`${gw2.model_gateway_url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gw2.run_token, 'x-bot-subagent': '1' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'sub' }] }),
      });
      await fetch(`${gw2.model_gateway_url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gw2.run_token, 'x-bot-compaction': '1' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'compact' }] }),
      });
      return { state: 'completed', events: [], offset: 0, result: { harness_turn: true, text: 'main ok' } };
    },
  });
  const origDeliver2 = mailboxSub.workspace.deliver;
  mailboxSub.workspace.deliver = async request => {
    if (request.type === 'workspace_agent_gateway') gw2 = JSON.parse(Buffer.from(request.base64, 'base64').toString('utf8'));
    return origDeliver2(request);
  };
  assert.deepEqual(await runWithGateway(await setupStore(), mailboxSub), { harness_turn: true, text: 'main ok' });

  // Case 3: main request hits HTTP 422 then succeeds on retry -> onResponseComplete clears gatewayFailure.
  let retryAttempt = 0;
  responder = (_req, res) => {
    retryAttempt++;
    if (retryAttempt === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary outage' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'recovered' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  };
  let gw3 = null;
  const mailboxRecover = computer({
    polls: async () => {
      await fetch(`${gw3.model_gateway_url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gw3.run_token },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'first' }] }),
      });
      await fetch(`${gw3.model_gateway_url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gw3.run_token },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'second' }] }),
      });
      return { state: 'completed', events: [], offset: 0, result: { harness_turn: true, text: 'recovered' } };
    },
  });
  const origDeliver3 = mailboxRecover.workspace.deliver;
  mailboxRecover.workspace.deliver = async request => {
    if (request.type === 'workspace_agent_gateway') gw3 = JSON.parse(Buffer.from(request.base64, 'base64').toString('utf8'));
    return origDeliver3(request);
  };
  assert.deepEqual(await runWithGateway(await setupStore(), mailboxRecover), { harness_turn: true, text: 'recovered' });
});

test('deliverMailboxToolReply rides out manager_unavailable on single and multi-chunk replies, restarts from offset 0 without agent_reply_offset, and stops on agent_request_changed or window expiry', async t => {
  // 1. Multi-chunk (>1 MiB) against real runner/agent.mjs: chunk 1 actually writes and renames on disk before
  // manager_unavailable simulates a lost HTTP response, then retry restarts at offset 0 cleanly without agent_reply_offset.
  const root = mkdtempSync(join(tmpdir(), 'pi-mailbox-reply-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reqDir = join(root, 'agent', 'tool-requests');
  mkdirSync(reqDir, { recursive: true });
  const reqId = 'c'.repeat(48);
  writeFileSync(join(reqDir, `${reqId}.json`), JSON.stringify({ id: reqId, kind: 'control', name: 'probe', arguments: {} }));

  const bigPayload = { result: { text: 'M'.repeat(RUNNER_TRANSFER_CHUNK_BYTES + 128 * 1024) } };
  const logs = [];
  const seen = [];
  let droppedSecondChunk = false;
  const delivered = await deliverMailboxToolReply(
    bigPayload,
    reqId,
    async (chunk, attempt) => {
      seen.push({ offset: chunk.offset, final: chunk.final, attempt });
      await agentOperation(chunk, root);
      if (!droppedSecondChunk && chunk.offset > 0) {
        droppedSecondChunk = true;
        return { error: 'manager_unavailable' };
      }
      return { written: true };
    },
    '发送控制面工具结果时中断。',
    { policy: quick, log: entry => logs.push(entry) },
  );
  assert.equal(delivered, true);
  assert.deepEqual(seen, [
    { offset: 0, final: false, attempt: 0 },
    { offset: RUNNER_TRANSFER_CHUNK_BYTES, final: true, attempt: 0 },
    { offset: 0, final: false, attempt: 1 },
    { offset: RUNNER_TRANSFER_CHUNK_BYTES, final: true, attempt: 1 },
  ]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${reqId}.json`), 'utf8')), bigPayload);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 'manager_retry');
  assert.equal(logs[0].operation, 'workspace_agent_tool');
  assert.equal(logs[0].offset, RUNNER_TRANSFER_CHUNK_BYTES);
  assert.equal(logs[0].restart_from_offset, 0);

  // 2. Multi-chunk where runner already consumed the reply after a lost response -> retry gets agent_request_changed and ends cleanly.
  let consumedCalls = 0;
  const consumed = await deliverMailboxToolReply(
    bigPayload,
    reqId,
    async chunk => {
      consumedCalls++;
      if (consumedCalls === 1) return { written: true };
      if (consumedCalls === 2) return { error: 'manager_unavailable' };
      assert.equal(chunk.offset, 0);
      return { error: 'runner_operation_failed', detail: 'workspace_agent_tool: agent_request_changed' };
    },
    '发送工具结果时中断。',
    { policy: quick },
  );
  assert.equal(consumed, false);
  assert.equal(consumedCalls, 3);

  // 3. Exhausting managerReadRetry.windowMs ends with execution_interrupted (waiting_environment).
  const expiredLogs = [];
  const began = Date.now();
  await assert.rejects(
    deliverMailboxToolReply(
      { ok: true },
      reqId,
      async () => ({ error: 'manager_unavailable' }),
      '发送控制面工具结果时中断。',
      { policy: { windowMs: 80, delaysMs: [10, 15] }, log: entry => expiredLogs.push(entry) },
    ),
    err => err instanceof TaskError && err.code === 'execution_interrupted' && err.state === 'waiting_environment' && /manager 连续 \d+ 次没有回答/.test(err.detail),
  );
  assert.ok(Date.now() - began >= 80, `${Date.now() - began} ms`);
  assert.ok(expiredLogs.length >= 2);

  // 4. Aborting signal or failing guard() stops retry immediately without waiting out backoff/window.
  const ac = new AbortController();
  const abortErr = new Error('aborted during reply retry');
  let abortCalls = 0;
  const abortStart = Date.now();
  setTimeout(() => ac.abort(abortErr), 30);
  await assert.rejects(
    deliverMailboxToolReply(
      { ok: true },
      reqId,
      async () => { abortCalls++; return { error: 'manager_unavailable' }; },
      '发送工具结果时中断。',
      { policy: { windowMs: 60_000, delaysMs: [5_000] }, signal: ac.signal },
    ),
    err => err === abortErr,
  );
  assert.equal(abortCalls, 1);
  assert.ok(Date.now() - abortStart < 1000, `${Date.now() - abortStart} ms`);

  let guardOk = true;
  let guardCalls = 0;
  await assert.rejects(
    deliverMailboxToolReply(
      { ok: true },
      reqId,
      async () => { guardCalls++; guardOk = false; return { error: 'manager_unavailable' }; },
      '发送工具结果时中断。',
      {
        policy: { windowMs: 60_000, delaysMs: [5_000] },
        guard: async () => { if (!guardOk) throw new TaskError('task_cancelled', 'cancelled'); },
      },
    ),
    err => err instanceof TaskError && err.code === 'task_cancelled',
  );
  assert.equal(guardCalls, 1);
});

test('piAdapter retries workspace_agent_tool (deliver + Workspace.call single/multi-chunk) and workspace_agent_token across task and service turns without retrying side-effecting calls', async t => {
  const value = await shared();
  let attemptSeq = 100;
  for (const kind of ['task', 'service turn']) {
    const root = mkdtempSync(join(tmpdir(), `pi-mailbox-${kind.replace(/\s+/g, '-')}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const reqDir = join(root, 'agent', 'tool-requests');
    const tokDir = join(root, 'agent', 'token-requests');
    mkdirSync(reqDir, { recursive: true });
    mkdirSync(tokDir, { recursive: true });

    const controlId = '1'.repeat(48), repoId = '2'.repeat(48), prId = '3'.repeat(48), tokId = '4'.repeat(48);
    for (const id of [controlId, repoId, prId]) writeFileSync(join(reqDir, `${id}.json`), JSON.stringify({ id }));
    writeFileSync(join(tokDir, `${tokId}.json`), JSON.stringify({ id: tokId }));

    const bigControlPayload = { ok: true, blob: 'C'.repeat(RUNNER_TRANSFER_CHUNK_BYTES + 64 * 1024) };
    const seenToolOps = new Map();
    const seenTokens = [];
    let droppedControlChunk1 = false, droppedRepo = false, droppedPr = false, droppedToken = 0;
    const logs = [];
    const row = {
      ...copyGet(value, "SELECT * FROM tasks WHERE id='t'"),
      workspace_id: 'e'.repeat(48),
      generation: 1,
      attempt: ++attemptSeq,
      ...(kind === 'service turn' ? { conversation_id: 'c-reply' } : {}),
    };

    const fakeManager = {
      async call(_method, _path, input) {
        const req = input.request;
        if (req.type === 'workspace_agent_gateway') return { ok: true, result: { written: true } };
        if (req.type === 'workspace_agent_config') return { ok: true, result: { written: true, started: true, runtime: { agent: 'pi', package: '@earendil-works/pi-coding-agent', version: '1.4.0' } } };
        if (req.type === 'workspace_agent_poll') {
          const doneAll = [controlId, repoId, prId].every(id => (req.known_tool_ids ?? []).includes(id))
            && (req.known_token_ids ?? []).includes(tokId);
          if (!doneAll) {
            return {
              ok: true,
              result: {
                state: 'running',
                long_poll: true,
                events: [],
                offset: 0,
                token_requests: [{ id: tokId }],
                tool_requests: [
                  { id: controlId, kind: 'control', name: 'probe', arguments: {} },
                  { id: repoId, kind: 'repository', name: 'github_read', arguments: { path: '/issues/1' } },
                  { id: prId, kind: 'pull_request', name: 'create_pull_request', arguments: { summary: 'fix', test_command: 'npm test' } },
                ],
              },
            };
          }
          return { ok: true, result: { state: 'completed', long_poll: true, events: [], offset: 0, result: { summary: `recovered:${kind}` } } };
        }
        if (req.type === 'workspace_agent_tool') {
          const opList = seenToolOps.get(req.request_id) ?? [];
          opList.push({ op: input.operation_id, offset: req.offset, final: req.final });
          seenToolOps.set(req.request_id, opList);
          // Execute against the real runner file writer first so a dropped chunk leaves real .tmp/.json state on disk!
          const res = await agentOperation(req, root);
          if (req.request_id === controlId && req.offset > 0 && !droppedControlChunk1) {
            droppedControlChunk1 = true;
            throw new HttpError(503, 'manager_unavailable');
          }
          if (req.request_id === repoId && !droppedRepo) {
            droppedRepo = true;
            throw new HttpError(503, 'manager_unavailable');
          }
          if (req.request_id === prId && !droppedPr) {
            droppedPr = true;
            throw new HttpError(503, 'manager_unavailable');
          }
          return { ok: true, result: res };
        }
        if (req.type === 'workspace_agent_token') {
          seenTokens.push(input.operation_id);
          const res = await agentOperation(req, root);
          if (droppedToken < 2) {
            droppedToken++;
            throw new HttpError(503, 'manager_unavailable');
          }
          return { ok: true, result: res };
        }
        return { ok: true, result: { written: true } };
      },
    };

    const ws = new Workspace(
      value,
      fakeManager,
      row,
      new Redactor(),
      async () => {},
      entry => logs.push(entry),
      kind === 'service turn' ? 'service_role_operations' : undefined,
    );

    const out = await run(t, { workspace: ws, calls: [], logs }, {
      store: value,
      managerReadRetry: quick,
      control: async () => ({ result: bigControlPayload }),
      repository: async () => ({ issue: 1 }),
      publication: 'pull_request',
      createPullRequest: async () => ({ pr: { number: 42 } }),
      token: async () => ({ token: 'ghs_test_token', expires_at: '2026-12-31T00:00:00Z', permissions: { contents: 'read' } }),
    });

    assert.deepEqual(out, { summary: `recovered:${kind}` });
    // Multi-chunk control tool reply over Workspace.call restarted from offset 0 with fresh operation_ids (no conflict/offset error).
    const controlOps = seenToolOps.get(controlId);
    assert.deepEqual(controlOps.map(x => [x.offset, x.final]), [
      [0, false],
      [RUNNER_TRANSFER_CHUNK_BYTES, true],
      [0, false],
      [RUNNER_TRANSFER_CHUNK_BYTES, true],
    ]);
    assert.equal(new Set(controlOps.map(x => x.op)).size, 4, `${kind}: every chunk attempt uses a distinct operation_id`);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${controlId}.json`), 'utf8')).result, bigControlPayload);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${repoId}.json`), 'utf8')), { issue: 1 });
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${prId}.json`), 'utf8')), { pr: { number: 42 } });
    assert.equal(seenTokens.length, 3);
    assert.equal(JSON.parse(readFileSync(join(root, 'agent', 'token-replies', `${tokId}.json`), 'utf8')).token, 'ghs_test_token');
    const tokenLog = logs.find(entry => entry.type === 'github_read_token');
    assert.ok(tokenLog && tokenLog.delivered !== false);
    const retryOps = logs.filter(entry => entry.type === 'manager_retry').map(entry => entry.operation);
    assert.equal(retryOps.filter(op => op === 'workspace_agent_tool').length, 3, `${kind}: control + repo + pr retries`);
    assert.equal(retryOps.filter(op => op === 'workspace_agent_token').length, 2, `${kind}: token retries`);
  }

  // Non-manager_unavailable refusal on Workspace.call (runner_not_ready / assistant_computer_released) must NOT retry.
  for (const code of ['runner_not_ready', 'assistant_computer_released']) {
    let calls = 0;
    const row = { ...copyGet(value, "SELECT * FROM tasks WHERE id='t'"), workspace_id: 'f'.repeat(48), generation: 1, attempt: ++attemptSeq };
    const ws = new Workspace(value, {
      async call(_m, _p, input) {
        if (input.request.type === 'workspace_agent_tool') { calls++; throw new HttpError(code === 'assistant_computer_released' ? 410 : 503, code); }
        return { ok: true, result: { written: true } };
      },
    }, row, new Redactor(), async () => {}, () => {});
    await assert.rejects(
      deliverMailboxToolReply({ ok: true }, '9'.repeat(48), (chunk, a) => ws.call(`k:${chunk.offset}:${a}`, chunk, { returnUnavailable: true }), 'err', { policy: quick }),
      err => err instanceof TaskError && err.code === 'execution_interrupted' && err.detail.includes(code),
    );
    assert.equal(calls, 1, `${code} must not retry`);
  }

  // Side-effecting runner calls (workspace_command, workspace_write) MUST NOT opt into manager_unavailable auto-retry.
  for (const type of ['workspace_command', 'workspace_write']) {
    let calls = 0;
    const row = { ...copyGet(value, "SELECT * FROM tasks WHERE id='t'"), workspace_id: 'f'.repeat(48), generation: 1, attempt: ++attemptSeq };
    const ws = new Workspace(value, {
      async call(_m, _p, input) {
        if (input.request.type === type) { calls++; throw new HttpError(503, 'manager_unavailable'); }
        return { ok: true, result: { written: true } };
      },
    }, row, new Redactor(), async () => {}, () => {});
    const req = type === 'workspace_command'
      ? { type, command: 'echo hi' }
      : { type, path: 'a.txt', base64: Buffer.from('x').toString('base64'), offset: 0, final: true };
    await assert.rejects(
      ws.call(`side-effect:${type}`, req, { returnUnavailable: true }),
      err => err instanceof TaskError && err.code === 'execution_interrupted' && /manager_unavailable/.test(err.detail),
    );
    assert.equal(calls, 1, `${type} must fail immediately on manager_unavailable`);
  }

  // deliverMailboxTokenReply stops immediately on agent_request_changed after a transient manager_unavailable.
  let tokCalls = 0;
  const tokRes = await deliverMailboxTokenReply(
    { token: 'ghs_x' },
    '8'.repeat(48),
    async () => {
      tokCalls++;
      return tokCalls === 1
        ? { error: 'manager_unavailable' }
        : { error: 'runner_operation_failed', detail: 'workspace_agent_token: agent_request_changed' };
    },
    { policy: quick },
  );
  assert.equal(tokCalls, 2);
  assert.equal(tokRes.detail, 'workspace_agent_token: agent_request_changed');
});
