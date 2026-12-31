// Contract tests of the Codex app-server dialect inside the container runner against test/fixtures/codex-app-server.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRole } from '../../../../dist/roles/run.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { LineRpc, codexAppServer, enabledFeatures, deniedFeatures } from '../../../../dist/harness/app-server.js';
import { classifyDispatchPoisonFailure } from '../../../../dist/dispatch/poison.js';
import { codexConfiguration } from '../../../../dist/harness/codex.js';
import { instanceUsage } from '../../../../dist/roles/role-run.js';
import { roleHarness } from '../../../../dist/roles/harness.js';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import {
  tool,
  fixture,
  results,
  DEFAULT_CANCEL_GRACE_MS,
  TERMINAL_GRACE_MS,
  HANG_MS,
} from '../../../fixtures/codex-harness-fixture.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

test('Codex failures and version, model, tool or ownership mismatches are explicit and never complete the role', async t => {
  const cases = [
    [{ FIXTURE_FAIL: 'true' }, 'codex_authentication_failed'],
    [{ FIXTURE_NO_SUBMIT: 'true' }, 'codex_submission_required'],
    [{ FIXTURE_VERSION: '0.165.0' }, 'codex_version_unsupported'],
    [{ FIXTURE_MODEL: 'other-model' }, 'codex_model_mismatch', { model: 'gpt-fixture' }],
    [{ FIXTURE_REROUTE: 'true' }, 'codex_model_rerouted'],
    [{ FIXTURE_MCP_FAIL: 'true' }, 'codex_task_tools_unavailable'],
    [{ FIXTURE_HOME: '/elsewhere' }, 'codex_home_unexpected'],
    [{ FIXTURE_EXIT: 'true' }, 'codex_connection_lost'],
    [{}, 'codex_configuration_invalid', { version: '0.165.0' }],
  ];
  for (const [env, code, config] of cases) {
    await t.test(code + ' ' + JSON.stringify(env), async t => {
      const f = await fixture(t, env, config);
      await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code });
      assert.equal(results(f.s), 0);
      assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='t'").status, 'running');
      if (code === 'codex_submission_required') assert.equal(f.lines('prompts.jsonl').length, 3, 'two repair turns, then refusal');
      if (code === 'codex_authentication_failed') assert.equal(f.events().filter(e => e.type === 'turn').at(-1).status, 'failed');
    });
  }
  await t.test('resume under another configured model is refused', async t => {
    const f = await fixture(t, {}, { model: 'gpt-fixture' });
    await runRole(f.spec, 'dev', undefined, 'codex');
    f.configure({}, { model: 'gpt-other' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_resume_incompatible' });
  });
  await t.test('a resumed thread from another session directory is refused', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    f.configure({ FIXTURE_FOREIGN_CWD: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_thread_ownership_mismatch' });
  });
});

test('Codex cancel interrupts the turn, waits for the terminal receipt, then reclaims the process; late results never complete', async t => {
  for (const [env, receipt] of [
    [{ FIXTURE_WAIT: 'true' }, 'terminal'],
    [{ FIXTURE_WAIT: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' }, 'timeout'],
    [{ FIXTURE_LATE: 'true' }, 'terminal'],
  ]) {
    await t.test(JSON.stringify(env), async t => {
      // A terminal receipt has to cross several runner round trips (each one a node process here, and FIXTURE_LATE adds
      // a tools/call), which under load outlast the file's 800 ms grace. The cases expecting it get a grace that only a
      // missing terminal would use up; a run that really ignores the interrupt keeps the short grace and still reports
      // 'timeout'.
      const f = await fixture(t, env, receipt === 'terminal' ? { cancelGraceMs: TERMINAL_GRACE_MS } : {});
      let cancel = false;
      const run = runRole({ ...f.spec, guard: async () => { if (cancel) throw new TaskError('task_cancelled', 'cancelled'); } }, 'dev', undefined, 'codex');
      // The prompt file is written before the start reply; wait until the client records its turn (or fallback to prompts.jsonl).
      const poll = setInterval(() => { if (!cancel && f.events().some(e => e.type === 'turn' && e.phase === 'started')) cancel = true; }, 20);
      t.after(() => clearInterval(poll));
      try { await assert.rejects(run, { code: 'task_cancelled' }); } finally { clearInterval(poll); }
      const turnId = f.state().lastTurnId;
      assert.deepEqual(f.lines('interrupts.jsonl').map(i => i.turnId), [turnId]);
      const turns = f.events().filter(e => e.type === 'turn');
      assert.deepEqual(turns.filter(e => e.phase === 'interrupt_receipt').map(e => e.receipt), [receipt]);
      assert.equal(results(f.s), 0);
      assert.equal(copyGet(f.s, 'SELECT status FROM task_runs ORDER BY rowid DESC LIMIT 1').status, 'fault');
    });
  }
});

// A stop whose interrupt the server ignores: one interrupt, ended by the grace timer after the configured 800 ms rather
// than the 5 s default. Both timestamps are taken in the harness around that wait, so process start-up and teardown do
// not count.
function graceStop(f) {
  const rows = copyAll(f.s, "SELECT created_at,data FROM task_history WHERE type='harness_event' ORDER BY id").map(r => ({ at: Date.parse(r.created_at), ...JSON.parse(r.data) }));
  const requested = rows.filter(e => e.phase === 'interrupt_requested'), receipts = rows.filter(e => e.phase === 'interrupt_receipt');
  assert.equal(requested.length, 1);
  assert.deepEqual(receipts.map(e => [e.turnId, e.receipt]), [[requested[0].turnId, 'timeout']], 'the interrupted turn was given up on at the grace timeout');
  const waited = receipts[0].at - requested[0].at;
  assert.ok(waited >= 750 && waited < DEFAULT_CANCEL_GRACE_MS, `the configured grace (800 ms) ended the wait, not the 5 s default: ${waited} ms`);
}

async function stopped(f) {
  const pid = Number(readFileSync(join(f.home, 'pid'), 'utf8'));
  // The run already waited for the kill; the margin is for a busy machine.
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    try { process.kill(pid, 0); } catch { break; }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'process reclaimed');
  assert.deepEqual(f.lines('late-tools.jsonl').map(l => l.accepted), [false], 'tool call after the stop refused');
  assert.equal(results(f.s), 0);
  assert.equal(copyGet(f.s, 'SELECT status FROM task_runs ORDER BY rowid DESC LIMIT 1').status, 'fault');
}

test('Codex container policy enables native workspace tools, verifies feature/sandbox state before first turn, and stops unapproved dynamic/web/MCP tools immediately', async t => {
  await t.test('thread policy and its verification', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    assert.deepEqual(f.lines('thread-params.jsonl'), [{
      method: 'thread/start',
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      features: {
        ...Object.fromEntries(enabledFeatures.map(n => [n, true])),
        ...Object.fromEntries(deniedFeatures.map(n => [n, false])),
      },
      web_search: 'disabled',
    }]);
    assert.equal(f.lines('requests.jsonl').filter(r => r.method === 'experimentalFeature/list').length, 2, 'every page of the feature state is read');
  });

  for (const env of [
    { FIXTURE_MISSING_NATIVE_FEATURE: 'true' },
    { FIXTURE_SANDBOX_IGNORED: 'true' },
    { FIXTURE_APPROVAL_IGNORED: 'true' },
  ]) {
    await t.test('server did not apply ' + JSON.stringify(env), async t => {
      const f = await fixture(t, env);
      await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code: 'codex_builtin_tools_enabled' });
      assert.equal(f.lines('requests.jsonl').filter(r => r.method === 'turn/start').length, 0, 'no turn starts');
    });
  }

  for (const [env, code, toolName] of [
    [{ FIXTURE_DYNAMIC_TOOL: 'true' }, 'codex_builtin_tool_refused', 'codex:dynamicToolCall'],
    [{ FIXTURE_WEB_SEARCH: 'true' }, 'codex_builtin_tool_refused', 'codex:webSearch'],
    [{ FIXTURE_SAME_CHUNK: 'true' }, 'codex_builtin_tool_refused', 'codex:dynamicToolCall'],
  ]) {
    await t.test(code + ' ' + toolName + ' ' + Object.keys(env)[0], { timeout: HANG_MS }, async t => {
      const f = await fixture(t, { ...env, FIXTURE_IGNORE_INTERRUPT: 'true' });
      await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code });
      graceStop(f);
      const denied = copyAll(f.s, "SELECT data FROM task_history WHERE type='capability_denied'").map(r => JSON.parse(r.data));
      assert.ok(denied.some(d => d.tool === toolName), toolName);
      assert.equal(f.lines('responses.jsonl').length, 0, 'no approval request was involved');
      assert.equal(f.lines('interrupts.jsonl').length, 1);
      await stopped(f);
    });
  }
});

test('Codex model reroute stops the run within the grace period even when the interrupt is ignored', { timeout: HANG_MS }, async t => {
  const f = await fixture(t, { FIXTURE_REROUTE: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' });
  await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code: 'codex_model_rerouted' });
  graceStop(f);
  await stopped(f);
});

test('legacy absolute Harness timeout no longer kills active execution; explicit cancellation still interrupts', async t => {
  const f = await fixture(t, { FIXTURE_WAIT: 'true' }, { timeoutMs: 1000 });
  let cancel = false, settled = false;
  const run = runRole({ ...f.spec, guard: async () => { if (cancel) throw new TaskError('task_cancelled', 'cancelled'); } }, 'dev', undefined, 'codex');
  const observed = run.finally(() => { settled = true; });
  observed.catch(() => {});
  // Outlast the legacy 1 s timeout counted from the turn start; on a busy machine the start alone can take longer.
  while (!settled && !f.events().some(e => e.type === 'turn' && e.phase === 'started')) await new Promise(r => setTimeout(r, 20));
  await new Promise(r => setTimeout(r, 1600));
  assert.equal(settled, false);
  assert.ok(f.events().some(e => e.stage === 'legacy_timeout_ignored'));
  cancel = true;
  await assert.rejects(observed, { code: 'task_cancelled' });
  assert.equal(f.events().some(e => e.code === 'harness_timeout'), false);
});

test('Codex propagates upstream HTTP 400 from model gateway onto CodexErrorInfo::Other for poison classification', async t => {
  const upstream = createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'opaque upstream rejection' } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(done => { upstream.close(done); upstream.closeAllConnections(); }));

  const f = await fixture(t, { FIXTURE_FAIL_HTTP_400_OTHER: 'true' });
  const credFile = join(f.root, 'codex-upstream.key');
  writeFileSync(credFile, 'codex-fixture-key', { mode: 0o600 });
  f.configure(
    { FIXTURE_FAIL_HTTP_400_OTHER: 'true' },
    {
      model: 'gpt-fixture',
      provider: { baseUrl: 'http://127.0.0.1:' + upstream.address().port, credentialFile: credFile, interfaceType: 'openai-responses' },
    },
  );

  let caught;
  try {
    await runRole(f.spec, 'dev', undefined, 'codex');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected runRole to reject');
  assert.equal(caught.code, 'codex_turn_failed');
  assert.match(String(caught.detail), /^other \(HTTP 400\):/);
  const cls = classifyDispatchPoisonFailure(caught.code, caught.detail, caught.state);
  assert.equal(cls.tier, 'fast');
  assert.equal(cls.reason, 'permanent_model_4xx');
});

