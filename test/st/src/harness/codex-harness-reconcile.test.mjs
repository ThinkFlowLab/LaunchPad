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
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

test('Codex rebuilds only an explicitly missing thread, and never onto another model or provider', async t => {
  await t.test('another resume error keeps the binding and fails for retry', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const before = f.state();
    f.configure({ FIXTURE_RESUME_ERROR: '-32603:temporary database read failed; retry later', FIXTURE_MODEL: 'different-default-model', FIXTURE_PROVIDER: 'different-provider' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_resume_failed' });
    assert.deepEqual(f.state(), before);
    assert.equal(f.lines('requests.jsonl').filter(r => r.method === 'thread/start').length, 1, 'no new thread');
  });
  await t.test('a lost thread is not rebuilt on a different default model or provider', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const before = f.state();
    rmSync(join(f.home, 'threads'), { recursive: true });
    f.configure({ FIXTURE_MODEL: 'different-default-model', FIXTURE_PROVIDER: 'different-provider' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_resume_incompatible' });
    assert.deepEqual(f.state(), before);
  });
});

test('Codex turns without any usage report count as unknown requests, never as exact zero', async t => {
  for (const [env, code] of [
    [{ FIXTURE_DISCONNECT: 'true' }, 'codex_connection_lost'],
    [{ FIXTURE_WAIT: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' }, 'task_cancelled'],
    [{ FIXTURE_EXIT: 'true' }, 'codex_connection_lost'],
  ]) {
    await t.test(JSON.stringify(env), async t => {
      const f = await fixture(t, env);
      let cancel = false, running = null;
      const poll = setInterval(async () => {
        if (env.FIXTURE_WAIT && !cancel && copyGet(f.s, "SELECT 1 FROM task_history WHERE type='harness_event' AND json_extract(data,'$.type')='turn' AND json_extract(data,'$.phase')='started'")) {
          const u = await instanceUsage(f.s, copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id);
          running = [u.model_requests, u.unknown_requests];
          cancel = true;
        }
      }, 20);
      t.after(() => clearInterval(poll));
      try {
        await assert.rejects(runRole({ ...f.spec, guard: async () => { if (cancel) throw new TaskError('task_cancelled', 'cancelled'); } }, 'dev', undefined, 'codex'), { code });
      } finally { clearInterval(poll); }
      if (env.FIXTURE_WAIT) assert.deepEqual(running, [0, 0]);
      const instance = copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id, usage = await instanceUsage(f.s, instance);
      assert.deepEqual([usage.model_requests, usage.unknown_requests, usage.total_tokens, usage.semantics], [1, 1, 0, 'lower_bound']);
    });
  }
});

test('A turn start the server never answered is kept for reconciliation and counted once', async t => {
  const run = async (env, expected) => {
    const f = await fixture(t, env);
    await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code: 'codex_connection_lost' });
    const [{ turnId }] = f.lines('unanswered.jsonl');
    const instance = copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id;
    const count = async () => { const u = await instanceUsage(f.s, instance); return [u.model_requests, u.unknown_requests, u.total_tokens, u.semantics]; };
    assert.deepEqual(await count(), expected.first);
    assert.deepEqual([f.state().lastTurnId, f.state().lastTurnStatus], [expected.known ? turnId : null, expected.known ? 'inProgress' : 'startRequested']);
    f.configure({});
    await runRole(f.spec, 'dev');
    const methods = f.lines('requests.jsonl').map(r => r.method), resumed = methods.lastIndexOf('thread/resume'), listed = methods.indexOf('thread/turns/list');
    assert.ok(resumed >= 0 && listed > resumed && listed < methods.lastIndexOf('turn/start'), 'thread/turns/list after resume, before the turn');
    const bound = f.events().filter(e => e.type === 'session_bound').at(-1);
    assert.deepEqual(bound.reconciled, { turnId, recorded: expected.known ? 'inProgress' : 'startRequested', observed: 'interrupted' });
    assert.match(f.lines('prompts.jsonl').at(-1).prompt, new RegExp(`previous turn ${turnId} did not end with a confirmed completion \\(observed: interrupted\\)`));
    assert.deepEqual(await count(), expected.second);
  };
  await t.test('usage and turn id arrived first', () => run({ FIXTURE_START_UNANSWERED: 'true' }, { known: true, first: [1, 0, 110, 'exact'], second: [2, 0, 220, 'exact'] }));
  await t.test('no turn id ever arrived', () => run({ FIXTURE_START_SILENT: 'true' }, { known: false, first: [1, 1, 0, 'lower_bound'], second: [2, 1, 110, 'lower_bound'] }));
  await t.test('a late notification of the previous turn', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const previous = f.state().lastTurnId;
    f.configure({ FIXTURE_START_SILENT: 'true', FIXTURE_LATE_PREVIOUS: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_connection_lost' });
    assert.deepEqual([f.state().lastTurnId, f.state().lastTurnStatus, f.state().knownTurnId], [null, 'startRequested', previous]);
    const [{ turnId }] = f.lines('unanswered.jsonl');
    f.configure({});
    await runRole(f.spec, 'dev');
    assert.deepEqual(f.events().filter(e => e.type === 'session_bound').at(-1).reconciled, { turnId, recorded: 'startRequested', observed: 'interrupted' });
    const u = await instanceUsage(f.s, copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id);
    assert.deepEqual([u.model_requests, u.unknown_requests, u.semantics], [3, 1, 'lower_bound']);
  });
});

test('The last known turn survives a reconciliation that found nothing, and a standard turn/started names an unanswered turn', async t => {
  const turns = f => [f.state().lastTurnId, f.state().lastTurnStatus, f.state().knownTurnId];
  const bound = f => f.events().filter(e => e.type === 'session_bound').at(-1);
  await t.test('a late notification after a not_started reconciliation does not pose as the new turn', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const a = f.state().lastTurnId;
    f.configure({ FIXTURE_EXIT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_connection_lost' });
    assert.deepEqual(turns(f).slice(0, 2), [null, 'startRequested']);
    const afterExit = f.state().knownTurnId;
    f.configure({ FIXTURE_START_SILENT: 'true', FIXTURE_LATE_PREVIOUS: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_connection_lost' });
    assert.deepEqual(bound(f).reconciled, { turnId: null, recorded: 'startRequested', observed: 'not_started' });
    assert.deepEqual(turns(f).slice(0, 2), [null, 'startRequested'], 'the late notification of A does not name the new start');
    assert.deepEqual([afterExit, f.state().knownTurnId], [a, a], 'A stays the last known turn through both');
    const [{ turnId: c }] = f.lines('unanswered.jsonl');
    f.configure({});
    await runRole(f.spec, 'dev');
    assert.deepEqual(bound(f).reconciled, { turnId: c, recorded: 'startRequested', observed: 'interrupted' });
  });
  await t.test('only a standard turn/started, no usage, then a cancel', async t => {
    const f = await fixture(t, { FIXTURE_START_HANG: 'true' }, { cancelGraceMs: TERMINAL_GRACE_MS });
    let cancel = false, seen = 0;
    const poll = setInterval(() => { if (existsSync(join(f.home, 'unanswered.jsonl')) && ++seen > 5) cancel = true; }, 20);
    t.after(() => clearInterval(poll));
    try {
      await assert.rejects(runRole({ ...f.spec, guard: async () => { if (cancel) throw new TaskError('task_cancelled', 'cancelled'); } }, 'dev', undefined, 'codex'), { code: 'task_cancelled' });
    } finally { clearInterval(poll); }
    const [{ turnId }] = f.lines('unanswered.jsonl');
    assert.deepEqual(f.lines('interrupts.jsonl').map(i => i.turnId), [turnId], 'the cancel interrupts the turn named by turn/started');
    assert.deepEqual(f.events().filter(e => e.phase === 'interrupt_receipt').map(e => [e.turnId, e.receipt]), [[turnId, 'terminal']]);
    assert.deepEqual(turns(f), [turnId, 'interrupted', turnId]);
    const u = await instanceUsage(f.s, copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id);
    assert.deepEqual([u.model_requests, u.unknown_requests, u.total_tokens, u.semantics], [1, 1, 0, 'lower_bound']);
  });
  await t.test('an explicitly refused start leaves the turn binding as it was', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const before = turns(f);
    f.configure({ FIXTURE_START_REFUSED: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_execution_failed' });
    assert.deepEqual(turns(f).slice(0, 2), [before[0], 'completed']);
    assert.ok(!Object.hasOwn(f.state(), 'previousTurnId'), 'no field is left behind by the refused start');
    assert.deepEqual(turns(f), [before[0], 'completed', before[0]]);
  });
});

test('Only the turn named by the start answer ends the start; a late turn id or terminal of an older turn does not', async t => {
  const setup = async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const b = f.state().lastTurnId;
    await runRole(f.spec, 'dev');
    return { f, b, a: f.state().lastTurnId };
  };
  await t.test('answer C, then a late item and the terminal of B, in one chunk', async t => {
    const { f, b } = await setup(t);
    f.configure({ FIXTURE_STALE_TERMINAL: 'true' });
    const out = await runRole(f.spec, 'dev');
    const c = f.lines('prompts.jsonl')[2].turnId, events = f.events(), ended = events.slice(events.findLastIndex(e => e.type === 'session_bound')).filter(e => e.type === 'turn' && e.phase === 'ended');
    assert.notEqual(c, b);
    assert.deepEqual(ended.map(e => [e.turnId, e.status]), [[c, 'completed']], 'one turn in this run, ended by C and not by the terminal of B');
    assert.deepEqual([f.state().lastTurnId, f.state().lastTurnStatus, f.state().knownTurnId], [c, 'completed', c]);
    assert.equal(f.lines('prompts.jsonl').length, 3, 'no further turn started while C was still running');
    assert.equal(out.result.summary, 'actual fixture result');
  });
  await t.test('no answer: a late item of B, then the turn/started of C', async t => {
    const { f } = await setup(t);
    f.configure({ FIXTURE_STALE_HINT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_connection_lost' });
    const [{ turnId: c }] = f.lines('unanswered.jsonl');
    assert.deepEqual([f.state().lastTurnId, f.state().lastTurnStatus, f.state().knownTurnId], [c, 'inProgress', c], 'turn/started replaces the guess from the late item');
    f.configure({});
    await runRole(f.spec, 'dev');
    assert.deepEqual(f.events().filter(e => e.type === 'session_bound').at(-1).reconciled, { turnId: c, recorded: 'inProgress', observed: 'interrupted' });
  });
  await t.test('cancel after a stale terminal waits for the answered turn itself', async t => {
    const { f } = await setup(t), before = results(f.s);
    f.configure({ FIXTURE_STALE_TERMINAL: 'true', FIXTURE_WAIT: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' });
    let cancelAt = 0;
    const poll = setInterval(() => { if (!cancelAt && f.lines('prompts.jsonl').length === 3) cancelAt = Date.now(); }, 20);
    t.after(() => clearInterval(poll));
    await assert.rejects(runRole({ ...f.spec, guard: async () => { if (cancelAt) throw new TaskError('task_cancelled', 'cancelled'); } }, 'dev'), { code: 'task_cancelled' });
    clearInterval(poll);
    const c = f.lines('prompts.jsonl')[2].turnId, events = f.events(), run = events.slice(events.findLastIndex(e => e.type === 'session_bound'));
    assert.deepEqual(f.lines('interrupts.jsonl').map(i => i.turnId), [c]);
    assert.deepEqual(run.filter(e => e.phase === 'interrupt_receipt').map(e => [e.turnId, e.receipt]), [[c, 'timeout']], 'the terminal of B is no receipt for C');
    const at = phase => Date.parse(copyAll(f.s, "SELECT created_at,data FROM task_history WHERE type='harness_event' ORDER BY id").filter(r => JSON.parse(r.data).phase === phase).at(-1).created_at);
    assert.ok(at('interrupt_receipt') - at('interrupt_requested') >= 750, 'the grace period (800 ms) was waited for C');
    assert.deepEqual(run.filter(e => e.type === 'turn' && e.phase === 'ended'), [], 'C never ended');
    assert.equal(results(f.s), before, 'no role result');
  });
  await t.test('answer C, the late item and terminal of B, and an item of C that stops the run, all in one chunk', async t => {
    const { f, b } = await setup(t), before = results(f.s);
    f.configure({ FIXTURE_STALE_TERMINAL: 'true', FIXTURE_STALE_STOP: 'true', FIXTURE_WAIT: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_builtin_tool_refused' });
    const c = f.lines('prompts.jsonl')[2].turnId;
    const rows = copyAll(f.s, "SELECT created_at,data FROM task_history WHERE type='harness_event' ORDER BY id").map(r => ({ at: Date.parse(r.created_at), ...JSON.parse(r.data) }));
    const run = rows.slice(rows.findLastIndex(e => e.type === 'session_bound')), requested = run.filter(e => e.phase === 'interrupt_requested'), receipts = run.filter(e => e.phase === 'interrupt_receipt');
    assert.notEqual(c, b);
    assert.deepEqual(f.lines('interrupts.jsonl').map(i => i.turnId), [c], 'the stop interrupts C, not B');
    assert.deepEqual([requested.map(e => e.turnId), receipts.map(e => [e.turnId, e.receipt])], [[c], [[c, 'timeout']]], 'the same turn id is interrupted and awaited');
    assert.ok(receipts[0].at - requested[0].at >= 750, 'the grace period (800 ms) was waited for C');
    assert.deepEqual(run.filter(e => e.type === 'turn' && e.phase === 'ended'), [], 'C never ended');
    assert.equal(results(f.s), before, 'no role result');
  });
});

test('A failure after the start answer named the turn keeps that turn for reconciliation', async t => {
  // TAP only prints TaskError.code. Identify the interrupted turn without logging runner paths or payloads.
  const runTurn = async (f, phase, backend) => {
    try { return await runRole(f.spec, 'dev', undefined, backend); }
    catch (error) {
      if (error instanceof TaskError && error.code === 'execution_interrupted') {
        const reason = [
          'state:starting', 'state:failed', 'state:interrupted', 'state:configuring', 'state:completed',
          'harness_exited_during_startup', 'harness_instance_superseded', 'local_runner_invalid_response',
          'EAGAIN', 'EMFILE', 'ENOENT', 'EACCES', 'ENOMEM', 'ENOSPC', 'EADDRINUSE', 'local_runner_failed', 'startup_failed',
        ].find(code => error.detail?.includes(code));
        t.diagnostic(`Reconciliation interrupted during ${phase} (${reason ?? 'unclassified'})`);
      }
      throw error;
    }
  };
  // task_history lives in PostgreSQL: the injected failure is a trigger there.
  const failStarted = async f => {
    await f.s.pg.sql`CREATE OR REPLACE FUNCTION fail_started() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected started failure'; END $$`;
    await f.s.pg.sql`CREATE TRIGGER fail_started BEFORE INSERT ON task_history FOR EACH ROW
      WHEN (NEW.type = 'harness_event' AND task_history_field(NEW.data, 'phase') = 'started') EXECUTE FUNCTION fail_started()`;
  };
  const turns = f => [f.state().lastTurnId, f.state().lastTurnStatus, f.state().knownTurnId];
  const resumed = async (f, c) => {
    await f.s.pg.sql`DROP TRIGGER fail_started ON task_history`;
    f.configure({});
    await runTurn(f, 'reconciliation');
    assert.deepEqual(f.events().filter(e => e.type === 'session_bound').at(-1).reconciled, { turnId: c, recorded: 'inProgress', observed: 'interrupted' });
  };
  await t.test('B was the hint and has a terminal, then the answer names C', async t => {
    const f = await fixture(t);
    await runTurn(f, 'first turn', 'codex');
    await runTurn(f, 'hint turn');
    await failStarted(f);
    f.configure({ FIXTURE_STALE_BEFORE: 'true', FIXTURE_WAIT: 'true' });
    await assert.rejects(runTurn(f, 'injected failure'), { code: 'codex_execution_failed' });
    const c = f.lines('prompts.jsonl')[2].turnId;
    assert.ok(f.events().some(e => e.anomaly === 'hint_not_started_turn'), 'B was the hint when the answer named C');
    assert.deepEqual(turns(f), [c, 'inProgress', c], 'C stays the unconfirmed turn, not B/completed');
    assert.equal(f.events().filter(e => e.phase === 'start_unconfirmed').length, 0);
    await resumed(f, c);
  });
  await t.test('no hint at all', async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    await failStarted(f);
    f.configure({ FIXTURE_WAIT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_execution_failed' });
    const c = f.lines('prompts.jsonl')[1].turnId;
    assert.deepEqual(turns(f), [c, 'inProgress', c]);
    assert.equal(f.events().filter(e => e.phase === 'start_unconfirmed').length, 0, 'the accepted C is not reported as a start without an answer');
    await resumed(f, c);
  });
  await t.test('the first save of C fails, after B was the hint and has a terminal', { timeout: HANG_MS }, async t => {
    const f = await fixture(t);
    await runRole(f.spec, 'dev', undefined, 'codex');
    const b = f.state().lastTurnId;
    await runRole(f.spec, 'dev');
    const sql = f.s.pg.sql;
    await sql`CREATE TABLE prior_turn_fixture (id text NOT NULL)`;
    await sql`INSERT INTO prior_turn_fixture VALUES (${b})`;
    // Sequence advancement survives the deliberately rolled-back write.
    await sql`CREATE SEQUENCE turn_save_attempt`;
    await sql`CREATE FUNCTION fail_turn_save() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF task_history_field(NEW.harness_state, 'lastTurnId') <> (SELECT id FROM prior_turn_fixture) THEN
          IF nextval('turn_save_attempt') = 1 THEN RAISE EXCEPTION 'injected harness_state failure'; END IF;
        END IF;
        RETURN NEW;
      END $$`;
    await sql`CREATE TRIGGER fail_turn_save BEFORE UPDATE OF harness_state ON role_instances FOR EACH ROW
      WHEN (task_history_field(NEW.harness_state, 'lastTurnStatus') = 'inProgress'
        AND task_history_field(NEW.harness_state, 'lastTurnId') IS NOT NULL)
      EXECUTE FUNCTION fail_turn_save()`;
    f.configure({ FIXTURE_STALE_BEFORE: 'true', FIXTURE_WAIT: 'true', FIXTURE_IGNORE_INTERRUPT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), /injected harness_state failure/);
    await sql`DROP TRIGGER fail_turn_save ON role_instances`;
    const c = f.lines('prompts.jsonl')[2].turnId;
    assert.deepEqual(turns(f), [c, 'inProgress', c], 'the database row names C, not the hint B');
    assert.equal(f.events().filter(e => e.phase === 'start_unconfirmed').length, 0);
    f.configure({});
    await runRole(f.spec, 'dev');
    assert.deepEqual(f.events().filter(e => e.type === 'session_bound').at(-1).reconciled, { turnId: c, recorded: 'inProgress', observed: 'interrupted' });
  });
  await t.test('an answered turn whose started event is missing counts once as unknown, by its id', async t => {
    const f = await fixture(t);
    const first = await runRole(f.spec, 'dev', undefined, 'codex');
    const usage = async () => { const u = await instanceUsage(f.s, first.instance_id); return [u.model_requests, u.unknown_requests, u.total_tokens, u.semantics]; };
    assert.deepEqual(await usage(), [1, 0, 110, 'exact'], 'A');
    await failStarted(f);
    f.configure({ FIXTURE_WAIT: 'true' });
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_execution_failed' });
    const c = f.lines('prompts.jsonl')[1].turnId;
    assert.deepEqual(await usage(), [2, 1, 110, 'lower_bound'], 'A and the unreported C');
    assert.deepEqual(f.events().filter(e => e.type === 'turn' && e.phase === 'answered').map(e => [e.turnId, e.usage]), [[c, 'unknown']]);
    assert.equal(f.events().filter(e => e.phase === 'start_unconfirmed').length, 0);
    await f.s.pg.sql`DROP TRIGGER fail_started ON task_history`;
    f.configure({});
    await runRole(f.spec, 'dev');
    assert.deepEqual(await usage(), [3, 1, 220, 'lower_bound'], 'A, C unknown once, D');
    const runId = copyGet(f.s, "SELECT run_id FROM task_history WHERE type='harness_event' AND json_extract(data,'$.phase')='answered'").run_id;
    await seed(f.s, "INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES('t','harness_event',?,?,?,'harness')", JSON.stringify({ type: 'usage', source: 'codex_app_server', turnId: c, delta: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } }), new Date().toISOString(), runId);
    assert.deepEqual(await usage(), [3, 0, 270, 'exact'], 'A, C by its report, D');
  });
});

test('A session refused before its binding counts a restated usage increment once, on the attempt that binds', async t => {
  const f = await fixture(t);
  const first = await runRole(f.spec, 'dev', undefined, 'codex');
  const before = f.state();
  assert.equal(before.usage.total, 110);
  f.configure({ FIXTURE_MCP_FAIL: 'true', FIXTURE_EARLY_USAGE: 'true' });
  for (let i = 0; i < 2; i++) await assert.rejects(runRole(f.spec, 'dev'), { code: 'codex_task_tools_unavailable' });
  assert.deepEqual(f.state(), before);
  assert.equal(f.events().filter(e => e.type === 'usage').length, 1, 'the refused attempts recorded no usage');
  let usage = await instanceUsage(f.s, first.instance_id);
  assert.deepEqual([usage.model_requests, usage.total_tokens], [1, 110]);
  f.configure({ FIXTURE_EARLY_USAGE: 'true' });
  await runRole(f.spec, 'dev');
  usage = await instanceUsage(f.s, first.instance_id);
  assert.deepEqual([usage.model_requests, usage.total_tokens, usage.unknown_requests], [3, 330, 0], '110 + the restated 110 once + the new turn');
  assert.equal(f.state().usage.total, 330);
});

