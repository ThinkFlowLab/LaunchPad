import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { guardStates } from '../../../../dist/tasks/guard-state.js';
import { allocateLease, issueRunToken } from '../../../../dist/roles/role-run.js';
import { measured, observeMeasurements } from '../../../../dist/db/query-stats.js';

// A running task's guard state is kept in memory by the process that runs it (src/tasks/guard-state.ts). What another
// control plane process changes reaches it through the notification the write's transaction sends: a user's pause or
// cancel, a preemption by a higher priority task, a revoked run token, a lease another run took over. The other process
// is a real one (test/fixtures/guard-writer.mjs) on the same PostgreSQL database.

const now = () => performance.timeOrigin + performance.now();

test('pause, cancel, preemption, a revoked token and a lease taken over in another process reach a running task\'s guard within milliseconds', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-processes-')), key = randomBytes(32), path = join(dir, 'control.db');
  const s = await openStore(path, key);
  t.after(async () => { await s.closeAsync(); rmSync(dir, { recursive: true, force: true }); });
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", s.secrets.seal({ token: 'fixture' }, 'account:a'));
  await seed(s, "INSERT INTO repositories VALUES('101','fixture/guard','10','a')");
  const running = async () => {
    await seed(s, "UPDATE tasks SET status='running',claim_token='claim',error_code=NULL WHERE id='t'");
    await seed(s, "INSERT OR REPLACE INTO task_claims VALUES('t','101','claim','now')");
  };
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,priority) VALUES('t','101','task.request','queued','Guarded','{}',1,'P2')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,priority,next_run_at) VALUES('u','101','task.request','queued','Urgent','{}',1,'P0',0)");
  await running();
  // A role run of the task on a backend that stops at a safe point, running longer than the protected slice, with its lease and token.
  for (const id of ['r', 'r-next']) await s.pg.sql`INSERT INTO task_runs (id, task_id, kind, attempt, revision, started_at, status, context_snapshot, config_snapshot, role, harness)
    VALUES (${id}, 't', 'role', 1, 0, ${new Date(Date.now() - 600_000)}, ${id === 'r' ? 'running' : 'stopped'}, '{}', '{}', 'dev', 'pi')`;
  const { epoch } = await allocateLease(s, 't', 'scope', 'r', 'claim');
  const token = await issueRunToken(s, { tenant_id: 'github.com:10', project_id: '101', task_id: 't', run_id: 'r', lease_epoch: epoch, role: 'dev' }, ['model:invoke']);

  const states = guardStates(s), release = states.holdRun('t', 'r', token.id);
  t.after(release);
  assert.equal((await states.task('t')).row.status, 'running');
  assert.deepEqual(await states.run('t', 'r', epoch), { lease: true, token: true });
  // Checked again and again, the state comes from memory.
  const statements = [], stop = observeMeasurements(m => statements.push(m));
  await measured('guard_probe', async () => { for (let i = 0; i < 50; i++) { await states.task('t'); await states.run('t', 'r', epoch); } });
  stop();
  assert.deepEqual(statements.map(m => [m.kind, m.pg]), [['guard_probe', 0]]);

  const writer = fork(fileURLToPath(new URL('../../../fixtures/guard-writer.mjs', import.meta.url)), {
    env: { ...process.env, GUARD_WRITER_URL: storeDatabaseUrl(path), GUARD_WRITER_KEY: key.toString('hex'), GUARD_WRITER_DIR: dir }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => { if (writer.connected) writer.disconnect(); });
  const replies = [];
  writer.on('message', message => replies.push(message));
  const reply = async write => {
    for (;;) { const found = replies.find(m => m.write === write); if (found) return found; await once(writer, 'message'); }
  };
  await (async () => { for (;;) { if (replies.some(m => m.ready)) return; await once(writer, 'message'); } })();
  // The other process writes; this one checks the guard state until it sees the change. The delay is from the commit
  // there to the check here that saw it.
  const latencies = {};
  const observe = async (write, seen) => {
    const sent = now();
    writer.send({ write });
    let seenAt;
    const deadline = Date.now() + 10_000;
    while (!(await seen())) {
      const failed = replies.find(m => m.write === write && m.error);
      assert.ok(!failed, failed?.error);
      assert.ok(Date.now() < deadline, `${write} not seen`);
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    seenAt = now();
    const answer = await reply(write);
    assert.equal(answer.error, undefined, answer.error);
    // Seen before the other process could even report its commit: 0. The time from asking for the write bounds it too.
    latencies[write] = { after_commit: Math.max(0, +(seenAt - answer.at).toFixed(1)), after_request: +(seenAt - sent).toFixed(1) };
  };
  await observe('revoke', async () => !(await states.run('t', 'r', epoch)).token);
  await observe('takeover', async () => !(await states.run('t', 'r', epoch)).lease);
  await observe('preempt', async () => { const { row, claim } = await states.task('t'); return row.status === 'queued' && row.error_code === 'preempted_by_priority' && claim === null; });
  await running();
  await observe('pause', async () => (await states.task('t')).row.status === 'paused');
  await running();
  await observe('cancel', async () => (await states.task('t')).row.status === 'cancelled');
  t.diagnostic('guard sees the change (ms): ' + JSON.stringify(latencies));
  for (const [write, { after_commit: ms }] of Object.entries(latencies)) assert.ok(ms < 1000, `${write} took ${ms} ms`);
});
