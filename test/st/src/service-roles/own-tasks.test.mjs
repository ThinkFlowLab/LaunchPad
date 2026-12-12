import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../../fixtures/store.mjs';
import { OwnTasks } from '../../../../dist/service-roles/own-tasks.js';

// #532: an own task is visible to the conversation that started it. The first page is a page, not the whole set: a task
// older than the newest twenty is still listed by offset, and can be read by the id its host already holds.
test('own tasks past the first page stay listed by offset and readable by id (#532)', async t => {
  const s = await openStore(':memory:', Buffer.alloc(32, 2)); t.after(() => s.close());
  const tasks = new OwnTasks(s);
  const owner = { service_role_id: 'repository-assistant', kind: 'channel', owner_id: 'chat-a', principal_id: 'binding-a', fence: 'v1' };
  const host = { owner, system: 'Scope', tools: () => [], check() {}, redact: v => v, execute() { throw Error('Unexpected tool'); },
    run: async () => 'done' };
  const ids = [];
  for (let i = 0; i < 21; i++) ids.push((await tasks.invoke('start_own_task', { title: `own ${i}`, instruction: `do ${i}` }, host)).task_id);

  const first = await tasks.invoke('list_own_tasks', {}, host);
  assert.equal(first.total, 21);
  assert.equal(first.own_tasks.length, 20);
  assert.equal(first.next_offset, 20);
  assert.equal(first.own_tasks.some(row => row.task_id === ids[0]), false);

  const second = await tasks.invoke('list_own_tasks', { offset: 20 }, host);
  assert.deepEqual(second.own_tasks.map(row => row.task_id), [ids[0]]);
  assert.equal(second.next_offset, null);

  assert.equal((await tasks.invoke('read_own_task', { task_id: ids[0] }, host)).history[0].conclusion, 'done');
});

// #532: 8,000 characters is not a conclusion boundary. An own task's whole answer reaches the host and stays readable;
// only the list preview keeps its display size.
test('an own-task conclusion longer than 8,000 characters is returned and kept whole (#532)', async t => {
  const s = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => s.close());
  const tasks = new OwnTasks(s);
  const owner = { service_role_id: 'repository-assistant', kind: 'channel', owner_id: 'chat-long', principal_id: 'binding-long', fence: 'v1' };
  const long = '结'.repeat(9000);
  const host = { owner, system: 'Scope', tools: () => [], check() {}, redact: v => v, execute() { throw Error('Unexpected tool'); },
    run: async () => long };
  const started = await tasks.invoke('start_own_task', { title: 'long answer', instruction: 'answer at length' }, host);
  assert.equal(started.conclusion.length, 9000);
  const read = await tasks.invoke('read_own_task', { task_id: started.task_id }, host);
  assert.equal(read.history[0].conclusion.length, 9000);
  assert.equal(read.history[0].conclusion, long);
  const listed = await tasks.invoke('list_own_tasks', {}, host);
  assert.equal(listed.own_tasks[0].last_conclusion.length, 2000);
});

// The lease is renewed while a round runs, not only at its checks: one model call or command longer than what is left of
// the lease still saves its conclusion under the same lease.
test('a round that runs longer than its lease still saves its conclusion', async t => {
  const s = await openStore(':memory:', Buffer.alloc(32, 4)); t.after(() => s.close());
  const tasks = new OwnTasks(s, { leaseMs: 1500, renewMs: 200 });
  const owner = { service_role_id: 'repository-assistant', kind: 'channel', owner_id: 'chat-slow', principal_id: 'binding-slow', fence: 'v1' };
  const host = { owner, system: 'Scope', tools: () => [], check() {}, redact: v => v, execute() { throw Error('Unexpected tool'); },
    run: async () => { await new Promise(resolve => setTimeout(resolve, 4000)); return 'finished after the first lease'; } };
  const started = await tasks.invoke('start_own_task', { title: 'slow', instruction: 'take long' }, host);
  assert.deepEqual([started.state, started.conclusion], ['completed', 'finished after the first lease']);
  const [row] = await s.pg.sql`SELECT state,lease,lease_until FROM service_role_own_tasks WHERE id=${started.task_id}`;
  assert.deepEqual([row.state, row.lease, Number(row.lease_until)], ['completed', null, 0]);
});

// The control plane is one process: at its start, an own task still running was left by the process that stopped. It
// fails as interrupted, and its earlier rounds stay readable.
test('a restart fails the own tasks the stopped process left running', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'own-tasks-')), file = join(dir, 'bot.sqlite'), key = Buffer.alloc(32, 5);
  let s = await openStore(file, key);
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = { service_role_id: 'repository-assistant', kind: 'channel', owner_id: 'chat-restart', principal_id: 'binding-restart', fence: 'v1' };
  const host = { owner, system: 'Scope', tools: () => [], check() {}, redact: v => v, execute() { throw Error('Unexpected tool'); },
    run: async () => 'first round' };
  const started = await new OwnTasks(s).invoke('start_own_task', { title: 'left running', instruction: 'begin' }, host);
  // The stopped process had begun a second round, with a lease that has not run out.
  await s.pg.sql`UPDATE service_role_own_tasks SET state='running',lease='stopped-process',lease_until=${Date.now() + 600_000} WHERE id=${started.task_id}`;
  s.close(); s = await openStore(file, key);
  const [row] = await s.pg.sql`SELECT state,error,lease FROM service_role_own_tasks WHERE id=${started.task_id}`;
  assert.deepEqual([row.state, row.error, row.lease], ['failed', 'own_task_interrupted', null]);
  const read = await new OwnTasks(s).invoke('read_own_task', { task_id: started.task_id }, host);
  assert.deepEqual(read.history.map(round => round.conclusion), ['first round']);
});
