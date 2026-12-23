import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { matchWebhookSubscriptions, resumeExpiredEventSubscriptions, taskEventSubscriptionsDetail } from '../../../../dist/tasks/event-subscriptions.js';

// The wakeup reuses the event-subscription wake path: a timer is a subscription with no event filter. These tests pin
// the two things a person relies on — the task only resumes at the arranged time, and cancelling puts it back where it
// was — plus the refusals that keep a scheduled wake from bypassing a human decision.

async function fixture(t) {
  const s = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(async () => { try { await s.closeAsync(); } catch {} });
  await seed(s, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(s, "INSERT OR IGNORE INTO repositories VALUES('r','fixture/repo','o','a')");
  await seed(s, "INSERT OR IGNORE INTO policies(repository_id,enabled,task_concurrency) VALUES('r',1,2)");
  const create = async (id, status = 'paused', error = null) => await seed(
    s,
    "INSERT INTO tasks(id,repository_id,kind,status,error_code,summary,input,priority,created_at,updated_at) VALUES(?,'r','task.request',?,?,?,'{}','P2',?,?)",
    id, status, error, id, new Date().toISOString(), new Date().toISOString(),
  );
  return { s, create, commands: new TaskCommands(s), owner: { id: 'u', username: 'u', role: 'super_admin', repositories: [] } };
}

const row = async (s, id) => (await s.pg.sql`SELECT status,error_code,next_run_at,input FROM tasks WHERE id=${id}`)[0];
const post = (f, path, body = {}) => f.commands.api(f.owner, 'POST', new URL('http://local' + path), body);
const wakeups = async (f, id) => (await taskEventSubscriptionsDetail(f.s, id)).filter(sub => sub.events.length === 0);

test('arranging a wakeup parks a paused task in waiting_event with a timer subscription', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused', 'user_pause');
  const before = Date.now();
  const result = await post(f, '/api/tasks/t1/wakeup', { in_seconds: 3600, note: '早上核对 CI' });
  const after = Date.now();

  const task = await row(f.s, 't1');
  assert.equal(task.status, 'waiting_event', 'the task waits instead of resuming immediately');
  assert.equal(task.error_code, 'user_pause', 'the reason it was parked stays readable');
  assert.equal(Number(task.next_run_at), 0, 'the queue ticket is untouched');

  const subs = await wakeups(f, 't1');
  assert.equal(subs.length, 1);
  const [sub] = subs;
  assert.equal(sub.state, 'active');
  assert.equal(sub.created_by, 'user:u');
  assert.equal(sub.note, '早上核对 CI');
  assert.equal(sub.hints.scheduled, true);
  assert.equal(sub.hints.previous_status, 'paused');
  assert.equal(sub.hints.previous_error_code, 'user_pause');
  assert.ok(sub.timeout_at >= before + 3600_000 && sub.timeout_at <= after + 3600_000, 'wakes one hour from the request');
  assert.equal(result.wakeup.id, sub.id);
});

test('an absolute time is accepted and a wakeup that already exists is refused', async t => {
  const f = await fixture(t);
  await f.create('t1');
  const at = new Date(Date.now() + 2 * 3600_000).toISOString();
  await post(f, '/api/tasks/t1/wakeup', { at });
  assert.equal((await wakeups(f, 't1'))[0].timeout_at, Date.parse(at));
  await assert.rejects(post(f, '/api/tasks/t1/wakeup', { in_seconds: 600 }), { code: 'task_wakeup_exists' });
  assert.equal((await wakeups(f, 't1')).length, 1, 'the second arrangement writes nothing');
});

test('a wakeup is refused for a task another decision owns, and for a time outside the window', async t => {
  const f = await fixture(t);
  await f.create('running', 'running');
  await f.create('queued', 'queued');
  await f.create('needs-help', 'needs_help');
  await f.create('paused', 'paused');
  for (const id of ['running', 'queued', 'needs-help']) {
    await assert.rejects(post(f, '/api/tasks/' + id + '/wakeup', { in_seconds: 600 }), { code: 'task_not_wakeable' }, id + ' keeps its own decision');
  }
  await assert.rejects(post(f, '/api/tasks/paused/wakeup', {}), { code: 'invalid_task_wakeup' });
  await assert.rejects(post(f, '/api/tasks/paused/wakeup', { at: 'tomorrow' }), { code: 'invalid_task_wakeup' });
  await assert.rejects(post(f, '/api/tasks/paused/wakeup', { in_seconds: 30 }), { code: 'invalid_task_wakeup' }, 'too soon');
  await assert.rejects(post(f, '/api/tasks/paused/wakeup', { in_seconds: 31 * 86400 }), { code: 'invalid_task_wakeup' }, 'too far');
  await assert.rejects(post(f, '/api/tasks/paused/wakeup', { in_seconds: 600, note: 'x'.repeat(2001) }), { code: 'invalid_task_wakeup' });
  assert.equal((await row(f.s, 'paused')).status, 'paused', 'a refused arrangement changes nothing');
});

test('cancelling a wakeup puts the task back where it was and restores its reason', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused', 'user_pause');
  await post(f, '/api/tasks/t1/wakeup', { in_seconds: 600 });
  const result = await post(f, '/api/tasks/t1/wakeup/cancel', { reason: '改成手动处理' });

  const task = await row(f.s, 't1');
  assert.equal(task.status, 'paused');
  assert.equal(task.error_code, 'user_pause');
  const [sub] = await wakeups(f, 't1');
  assert.equal(sub.state, 'cancelled');
  assert.equal(sub.wake_reason, 'operator_cancelled');
  assert.equal(result.previous_status, 'paused');
  await assert.rejects(post(f, '/api/tasks/t1/wakeup/cancel', {}), { code: 'task_wakeup_not_found' }, 'cancelling twice reports nothing left to cancel');
});

test('the task resumes at the arranged time and reports a scheduled wake, not an event timeout', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused', 'user_pause');
  await post(f, '/api/tasks/t1/wakeup', { in_seconds: 600, note: '看看夜间 CI' });
  const due = (await wakeups(f, 't1'))[0].timeout_at;

  assert.deepEqual(await resumeExpiredEventSubscriptions(f.s, () => false, due - 1), [], 'nothing happens before the arranged time');
  assert.equal((await row(f.s, 't1')).status, 'waiting_event');

  assert.deepEqual(await resumeExpiredEventSubscriptions(f.s, () => false, due + 1), ['t1']);
  const task = await row(f.s, 't1');
  assert.equal(task.status, 'queued');
  assert.equal(task.error_code, null);

  const [sub] = await wakeups(f, 't1');
  assert.equal(sub.state, 'timed_out');
  assert.equal(sub.wake_reason, 'scheduled');
  assert.equal(sub.note, '看看夜间 CI');
});

test('a terminal task cancels its pending wakeup through the existing task-ended trigger', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused');
  await post(f, '/api/tasks/t1/wakeup', { in_seconds: 600 });
  await seed(f.s, "UPDATE tasks SET status='cancelled' WHERE id='t1'");
  const [sub] = await wakeups(f, 't1');
  assert.equal(sub.state, 'cancelled');
  assert.equal(sub.wake_reason, 'task_cancelled');
});

// A timer promises one wake at a time. If the task moves again first — a webhook arrived, a person resumed it — the
// timer must go quiet instead of later reporting a wake that never happened.
async function addWebhookSubscription(f, id, events) {
  const now = new Date().toISOString();
  await seed(
    f.s,
    `INSERT INTO event_subscriptions(id,repository_id,task_id,events,hints,note,state,timeout_at,created_by,created_at,updated_at)
     VALUES(?,?,?,?,'{}','等 PR 评审','active',?, 'agent:dev', ?, ?)`,
    id, 'r', 't1', JSON.stringify(events), Date.now() + 7200_000, now, now,
  );
}

test('a webhook that resumes the task withdraws the pending timer instead of leaving it armed', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused');
  await post(f, '/api/tasks/t1/wakeup', { in_seconds: 3600 });
  await addWebhookSubscription(f, 'sub-pr', ['pull_request']);

  const res = await matchWebhookSubscriptions(
    f.s,
    'r',
    'pull_request',
    {
      action: 'synchronize',
      pull_request: { number: 42, title: 'PR #42', state: 'open', head: { sha: 'a'.repeat(40), ref: 'feat/42' }, base: { ref: 'main' } },
    },
    'd1',
  );

  assert.deepEqual(res.tasksWoken, ['t1']);
  assert.equal((await row(f.s, 't1')).status, 'queued', 'the webhook resumes the task now');
  const [timer] = await wakeups(f, 't1');
  assert.equal(timer.state, 'cancelled');
  assert.equal(timer.wake_reason, 'task_resumed');
  assert.equal((await f.s.pg.sql`SELECT state FROM event_subscriptions WHERE id='sub-pr'`)[0].state, 'matched');
});

test('a timer whose task already resumed is cancelled at its time, not replayed as a wakeup', async t => {
  const f = await fixture(t);
  await f.create('t1', 'paused');
  await post(f, '/api/tasks/t1/wakeup', { in_seconds: 600 });
  const due = (await wakeups(f, 't1'))[0].timeout_at;
  await seed(f.s, "UPDATE tasks SET status='queued' WHERE id='t1'");

  assert.deepEqual(await resumeExpiredEventSubscriptions(f.s, () => false, due + 1), [], 'nobody is woken twice');
  const [timer] = await wakeups(f, 't1');
  assert.equal(timer.state, 'cancelled');
  assert.equal(timer.wake_reason, 'task_resumed');
  assert.equal((await row(f.s, 't1')).status, 'queued', 'the task keeps the state it resumed to');
  const stored = (await row(f.s, 't1')).input;
  const input = typeof stored === 'string' ? JSON.parse(stored) : stored;
  assert.equal(input.event_wakeups, undefined, 'no wakeup entry is invented for a wake that did not happen');
});
