// Contract tests of the Codex app-server dialect: stale terminals, start-answer failure recovery and restated usage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runRole } from '../../../../dist/roles/run.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { instanceUsage } from '../../../../dist/roles/role-run.js';
import { fixture, results, HANG_MS } from '../../../fixtures/codex-harness-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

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
