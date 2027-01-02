// ST: `activity` of GET /api/tasks/:id says who did what to a task between its role runs and where it stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { taskActivity } from '../../../../dist/tasks/activity.js';
import { appendHistory } from '../../../../dist/tasks/repo/history.js';
import { seed } from '../../../fixtures/store.mjs';

const kinds = activity => activity.entries.map(entry => entry.kind);

test('the time line names each person\'s action once, folds a message with what became of it and hides other names from a project member', async t => {
  const h = await harness(t, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-act','101','development.issue','paused','Act','model','2026-11-16T08:00:00Z','2026-11-16T08:00:00Z')");
  const post = async (path, body = {}) => { const r = await admin('/api/tasks/t-act/' + path, 'POST', body); assert.ok(r.status < 300, JSON.stringify(r.value)); return r.value; };
  const { guidance_id } = await post('steering', { instruction: 'Keep the public API.\nSay so in the docs.' });
  await post('instructions', { instruction: 'Add a test.' });
  await post('pause');
  await post('wakeup', { in_seconds: 3600, note: 'CI is done by then' });
  await post('wakeup/cancel', { reason: 'not needed' });
  const say = (type, data, options) => appendHistory(h.store, 't-act', type, JSON.stringify(data), options);
  await say('steering_delivered', { guidance_id, attempt: 1, role: 'developer', mode: 'execute' });
  await say('steering_absorbed', { guidance_id, role: 'developer', summary: 'The API stays as it is.' });
  await say('steering_delivered', { guidance_id, attempt: 2, role: 'developer', mode: 'execute' });

  const { activity } = (await admin('/api/tasks/t-act')).value;
  assert.equal(activity.truncated, false);
  assert.deepEqual(kinds(activity), ['steering', 'instruction', 'paused', 'timer_set', 'timer_cancelled']);
  const [steering, instruction, paused, timer, cancelled] = activity.entries;
  assert.deepEqual([steering.actor, steering.text, steering.state, steering.role, steering.reply],
    [{ by: 'self', name: null }, 'Keep the public API.\nSay so in the docs.', 'absorbed', 'developer', 'The API stays as it is.']);
  assert.ok(steering.state_at >= steering.at);
  assert.deepEqual([instruction.actor.by, instruction.text], ['self', 'Add a test.']);
  assert.deepEqual([timer.note, Date.parse(timer.wake_at) > Date.now(), cancelled.reason, paused.actor.by], ['CI is done by then', true, 'not needed', 'self']);

  const password = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username: 'member', password, role: 'project_admin', repository_ids: ['101'] })).status, 201);
  const member = h.client();
  assert.equal((await member('/api/auth/login', 'POST', { username: 'member', password })).status, 200);
  assert.deepEqual((await member('/api/tasks/t-act')).value.activity.entries.map(entry => entry.actor), Array(5).fill({ by: 'user', name: null }));
  const other = { id: 'someone-else', role: 'super_admin' };
  assert.deepEqual((await taskActivity(h.store, other, { id: 't-act', repository_id: '101' })).entries[0].actor, { by: 'user', name: 'administrator' });
});

test('stops, answers, waits, the Manager and GitHub writes are told once each, in order, and only the newest 200', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-old','101','development.issue','succeeded','Old','publish','2026-11-16T08:00:00Z','2026-11-16T08:00:00Z')");
  const say = (type, data, options) => appendHistory(h.store, 't-old', type, JSON.stringify(data), options);
  const status = (value, reason = null, attempt = 1, phase = 'model') => say('progress', { status: value, phase, attempt, reason });
  await say('intervention', { action: 'task.create', resource_id: 't-old' }, { actor: 'user:gone' });
  await status('queued'); await status('running');
  await status('retry_wait', 'model_unavailable'); await status('retry_wait', 'model_unavailable', 1, 'prepare'); // one stop, two rows
  await status('running', null, 2);
  await say('manager_disposition', { action: 'needs_help', reason: 'Two ways to go', help_from: 'a maintainer', resume_condition: 'one is chosen' }, { actor: 'role:manager' });
  await status('needs_help', 'manager_needs_help', 2);
  await say('human_decision_response', { option_id: 'a', option_title: 'Keep both', instruction: 'and say why', actor: 'gone' });
  await say('supplemental_instruction', { instruction: 'Option a was chosen: and say why', actor: 'gone' });
  await say('intervention', { action: 'respond_decision', option_id: 'a', option_title: 'Keep both', instruction: 'and say why' }, { actor: 'user:gone' });
  await say('event_subscribed', { subscription_id: 's', events: ['workflow_run'], hints: { run_id: 7 }, note: 'CI', timeout_at: '2026-11-16T09:00:00.000Z' }, { actor: 'role:developer' });
  await status('waiting_event', 'event_subscription_pending', 2);
  await say('event_woken', { subscription_id: 's', wake_reason: 'webhook_matched', event: 'workflow_run', action: 'completed', summary: 'CI run 7 completed' });
  await say('supplemental_instruction', { instruction: 'Rebase first.', actor: 'role:manager', reason: 'main moved' });
  await say('intervention', { action: 'instructions', instruction: 'Rebase first.', reason: 'main moved' }, { actor: 'role:manager' });
  await say('intervention', { action: 'pause', reason: 'duplicate work' }, { actor: 'role:manager' });
  await say('intervention', { action: 'task.pause', resource_id: 't-old' }, { actor: 'user:role:manager' });
  await status('paused', 'manager_pause', 2);
  await say('priority_changed', { previous: 'P2', priority: 'P1', reason: 'release' }, { actor: 'user:gone' });
  await h.store.pg.sql`INSERT INTO github_effects(id,task_id,kind,request,state,response,marker) VALUES('e-1','t-old','pull_request','{}','sent',${JSON.stringify({ html_url: 'https://github.com/o/r/pull/9', number: 9 })},'m-1')`;
  for (const state of ['pending', 'sent']) await say('publication', { schema_version: 1, data: { operation_id: 'e-1', kind: 'pull_request', state } }, { sourceRef: 'github_effects:e-1' });
  await status('pr_opened', null, 2, 'publish');

  const { activity } = (await admin('/api/tasks/t-old')).value, { entries } = activity;
  assert.deepEqual(kinds(activity), ['created', 'stopped', 'stopped', 'decided', 'waiting', 'woken', 'instruction', 'paused', 'priority', 'published', 'finished']);
  const [created, retry, help, decided, waiting, woken, instruction, paused, priority, published, finished] = entries;
  assert.deepEqual(created.actor, { by: 'user', name: null });
  assert.deepEqual([retry.status, retry.code, retry.cause], ['retry_wait', 'model_unavailable', 'external']);
  assert.ok(retry.label && !retry.asked);
  assert.deepEqual([help.status, help.asked], ['needs_help', { reason: 'Two ways to go', help_from: 'a maintainer', resume_condition: 'one is chosen' }]);
  assert.deepEqual([decided.option, decided.text], ['Keep both', 'and say why']);
  assert.deepEqual([waiting.actor, waiting.events, waiting.hints, waiting.note], [{ by: 'role', role: 'developer' }, ['workflow_run'], { run_id: 7 }, 'CI']);
  assert.deepEqual([woken.reason, woken.event, woken.action, woken.summary], ['webhook_matched', 'workflow_run', 'completed', 'CI run 7 completed']);
  assert.deepEqual([instruction.actor, instruction.text, instruction.reason], [{ by: 'manager' }, 'Rebase first.', 'main moved']);
  assert.deepEqual([paused.actor, paused.reason], [{ by: 'manager' }, 'duplicate work']);
  assert.deepEqual([priority.from, priority.to, priority.reason], ['P2', 'P1', 'release']);
  assert.deepEqual([published.what, published.url, finished.status], ['pull_request', 'https://github.com/o/r/pull/9', 'pr_opened']);

  await h.store.pg.sql`INSERT INTO task_history(task_id,type,actor,source_ref,data) SELECT 't-old','priority_changed','user:gone','x-'||n,json_build_object('previous','P1','priority','P2','reason','r'||n)::text FROM generate_series(1,250) n`;
  const long = (await admin('/api/tasks/t-old')).value.activity;
  assert.deepEqual([long.truncated, long.entries.length, long.entries[0].reason, long.entries.at(-1).reason], [true, 200, 'r51', 'r250']);
});
