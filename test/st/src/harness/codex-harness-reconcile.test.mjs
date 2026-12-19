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

