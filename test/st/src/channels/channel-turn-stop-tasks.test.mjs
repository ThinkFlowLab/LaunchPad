import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, boundGroup, repositoryAssistant, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { randomId } from '../../../../dist/core/security.js';

// Stopping a group answer in the console (#56): the receipt lists the project tasks that turn dispatched, and `tasks: 'cancel'`
// cancels them through the group's own binding. Feishu and the model are local protocol fixtures; a turn only ends when the
// console stops it, so every case reads what the stop did to what the turn dispatched.

const contract = { goal: '修复停止回答后任务无人接手的问题', scope: ['src/channels'], criteria: ['停止回执列出本轮派出的任务'], endpoint: 'report' };
const repo101 = 'agent-test-zone/admin-fixture-101';
const reply = (res, message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } })); };
const call = (res, name, args) => reply(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const observations = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const stopPath = (chat, turn) => '/api/channels/chats/' + chat.id + '/service-turns/' + turn.id + '/stop';
const cancelCommands = h => copyAll(h.store, "SELECT * FROM management_commands WHERE operation='task.cancel'");
const audits = (h, action, turn) => auditGet(h.store, 'SELECT count(*) n FROM audit WHERE action=? AND resource_id=?', action, turn.id).then(row => row.n);
const itemKeys = ['children', 'command_id', 'console_url', 'error_code', 'outcome', 'project', 'project_id', 'reason', 'status', 'summary', 'task_id'];

/** A bound group whose assistant dispatches one project task and then never answers, so the console stops the turn mid-flight. */
async function dispatching(t) {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const chat = await boundGroup(f, ['101']);
  let started, dispatched = false; const waiting = new Promise(resolve => { started = resolve; });
  f.modelState.respond = async (body, res) => {
    // Only the group's own answer dispatches; a task-result callback that wakes the group later is answered by nobody.
    if (!observations(body).length && !dispatched) { dispatched = true; return call(res, 'create_project_task', { repository: repo101, request: contract.goal, contract }); }
    started(); await new Promise(() => {});
  };
  const receipt = await post(f.h, f.id, inGroup('请派发一个任务', 'ou_bob'));
  await waiting;
  const turn = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE chat_id=?', chat.id)), row => row?.state === 'running');
  const command = copyGet(f.h.store, "SELECT * FROM management_commands WHERE operation='task.create' AND source_message=?", 'feishu:' + receipt.value.operation_id);
  assert.equal(command.state, 'succeeded', command.result);
  return { ...f, chat, turn, inbox: receipt.value.operation_id, command, taskId: JSON.parse(command.result).id,
    binding: await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', chat.id) };
}

test('stopping a group answer reports the project tasks that turn dispatched and leaves them running; nothing new reaches the group (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const sentBefore = f.wire.sent.length;
  const stopped = await f.admin(stopPath(chat, turn), 'POST', {});
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  // The receipt of #435 keeps its shape; the tasks it dispatched are added next to it.
  assert.deepEqual(Object.keys(stopped.value).sort(), ['id', 'state', 'stopped', 'tasks']);
  assert.deepEqual([stopped.value.id, stopped.value.state, stopped.value.stopped], [turn.id, 'stopped', true]);
  const { tasks } = stopped.value;
  assert.deepEqual(Object.keys(tasks).sort(), ['count', 'items', 'requested', 'settled']);
  assert.deepEqual([tasks.requested, tasks.settled, tasks.count], ['keep', true, 1]);
  const [item] = tasks.items;
  assert.deepEqual(Object.keys(item).sort(), itemKeys);
  const task = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.deepEqual({ ...item }, { task_id: taskId, project_id: '101', project: repo101, summary: task.summary, status: 'queued', error_code: null,
    console_url: 'https://console.example.test/#/tasks/' + taskId, outcome: 'kept', reason: null, command_id: f.command.id, children: [] });
  // Reported, never cancelled: no cancel command, no cancel audit, and the task still waits for the project team.
  assert.equal(cancelCommands(h).length, 0);
  assert.equal(await audits(h, 'channel.service_turn.tasks.cancel_requested', turn), 0);
  assert.equal(await audits(h, 'channel.service_turn.stopped', turn), 1);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
  // The console counts what the turn dispatched, and the group hears only the stop it already heard before (#435).
  const view = (await f.admin('/api/channels/chats/' + chat.id + '/conversation')).value;
  assert.deepEqual([view.turns[0].state, view.turns[0].can_stop, view.turns[0].tasks_dispatched], ['stopped', false, 1]);
  await until(async () => (await channelGet(h.store, 'SELECT * FROM channel_inbox WHERE id=?', f.inbox)), row => row && ['completed', 'failed'].includes(row.state));
  await until(() => f.wire.sent.length > sentBefore);
  const added = f.wire.sent.slice(sentBefore).map(s => JSON.stringify(s.content));
  assert.ok(added.length >= 1 && added.every(text => text.includes('已在控制台停止')), JSON.stringify(added));
});

test('`tasks: "cancel"` cancels what the turn dispatched through the group\'s own binding, so the task result still returns (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  assert.deepEqual([stopped.value.id, stopped.value.state, stopped.value.stopped, stopped.value.tasks.requested], [turn.id, 'stopped', true, 'cancel']);
  const [item] = stopped.value.tasks.items;
  assert.deepEqual([item.task_id, item.outcome, item.reason], [taskId, 'cancelled', null]);
  // The cancel is the command the group's own assistant would run: its binding's principal, its channel, this stop as its source.
  const cancel = copyGet(h.store, 'SELECT * FROM management_commands WHERE id=?', item.command_id);
  assert.deepEqual({ operation: cancel.operation, channel: cancel.channel, principal_id: cancel.principal_id, project_id: cancel.project_id,
    source_conversation: cancel.source_conversation, source_message: cancel.source_message, state: cancel.state },
    { operation: 'task.cancel', channel: 'im', principal_id: f.binding.principal_id, project_id: '101',
      source_conversation: chat.id, source_message: 'turn_stop:' + turn.id, state: 'succeeded' });
  assert.deepEqual(JSON.parse(cancel.target), { project_id: '101', task_id: taskId });
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'cancelled');
  // The task stays linked to the group, so what it ends with still comes back to the group.
  assert.deepEqual({ ...(await channelGet(h.store, 'SELECT binding_id,chat_id FROM channel_service_tasks WHERE task_id=?', taskId)) }, { binding_id: f.binding.id, chat_id: chat.id });
  assert.equal(await audits(h, 'channel.service_turn.tasks.cancel_requested', turn), 1);
  assert.equal(await audits(h, 'channel.service_turn.stopped', turn), 1);
});

test('a task that already ended is reported as such and never cancelled a second time (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", taskId);
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  const [item] = stopped.value.tasks.items;
  assert.deepEqual([item.task_id, item.status, item.outcome, item.reason], [taskId, 'succeeded', 'already_terminal', 'task_already_delivered']);
  assert.equal(cancelCommands(h).length, 0);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'succeeded');
});

test('a dispatch command that never produced a task is listed as incomplete and never cancelled (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const now = new Date().toISOString();
  await h.store.pg.sql`INSERT INTO management_commands(id,principal_id,tenant_id,project_id,channel,operation,target,arguments,expected_revision,idempotency_key,
      parameter_hash,authorization_revision,execution_fence,source_conversation,source_message,state,result,created_at,updated_at)
    VALUES(${randomId()},${f.binding.principal_id},${null},${'101'},'im','task.create',${JSON.stringify({ project_id: '101' })},${JSON.stringify({ request: '没有完成的派发' })},
      ${'fixture-revision'},${'incomplete-' + randomId()},${'fixture-hash'},${0},${'fixture-fence'},${chat.id},${'feishu:' + turn.source_message},'failed',
      ${JSON.stringify({ error: 'task_operation_unavailable' })},${now},${now})`;
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  const items = stopped.value.tasks.items;
  assert.equal(items.length, 2);
  assert.deepEqual({ ...items[1] }, { task_id: null, project_id: '101', project: repo101, summary: null, status: null, error_code: null, console_url: null,
    outcome: 'skipped', reason: 'command_incomplete', command_id: copyGet(h.store, "SELECT id FROM management_commands WHERE source_message=? AND state='failed'", 'feishu:' + turn.source_message).id, children: [] });
  assert.deepEqual([items[0].task_id, items[0].outcome], [taskId, 'cancelled']);
  assert.deepEqual(cancelCommands(h).map(row => JSON.parse(row.target).task_id), [taskId]);
});

test('a task the group no longer owns is reported and never cancelled (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  await seed(h.store, 'DELETE FROM channel_service_tasks WHERE task_id=?', taskId);
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  const [item] = stopped.value.tasks.items;
  assert.deepEqual([item.task_id, item.status, item.outcome, item.reason, item.children], [taskId, 'queued', 'skipped', 'not_group_owned', []]);
  assert.equal(cancelCommands(h).length, 0);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
});

test('tasks a dispatched task spawned are listed under it and never cancelled by the stop (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const child = await f.admin('/api/tasks', 'POST', { repository_id: '101', request: '由本轮任务派生的子任务', contract });
  assert.equal(child.status, 201, JSON.stringify(child.value));
  await h.store.pg.sql`INSERT INTO task_children(child_id,parent_id) VALUES(${child.value.id},${taskId})`;
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  const [item] = stopped.value.tasks.items;
  assert.deepEqual([item.task_id, item.outcome, item.children.length], [taskId, 'cancelled', 1]);
  const [spawned] = item.children;
  assert.deepEqual(Object.keys(spawned).sort(), ['console_url', 'outcome', 'project_id', 'reason', 'status', 'summary', 'task_id']);
  assert.deepEqual({ ...spawned }, { task_id: child.value.id, project_id: '101', summary: copyGet(h.store, 'SELECT summary FROM tasks WHERE id=?', child.value.id).summary,
    status: 'queued', console_url: 'https://console.example.test/#/tasks/' + child.value.id, outcome: 'skipped', reason: 'child_of_group_task' });
  // Only what the group's own binding dispatched was cancelled.
  assert.deepEqual(cancelCommands(h).map(row => JSON.parse(row.target).task_id), [taskId]);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', child.value.id).status, 'queued');
});

test('a cancel the binding refuses is that task\'s outcome: the stop still succeeds and no cancel command is left behind (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const current = (await f.admin('/api/channels/service-bindings')).value.bindings.find(binding => binding.chat_id === chat.id);
  const narrowed = await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', { scope: { kind: 'repositories', repositories: ['101'] },
    enabled: true, expected_revision: current.revision, permissions: { project_tasks: 'read' } });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.value));
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
  assert.deepEqual([stopped.value.id, stopped.value.state, stopped.value.stopped], [turn.id, 'stopped', true]);
  const [item] = stopped.value.tasks.items;
  assert.deepEqual([item.task_id, item.outcome, item.reason], [taskId, 'failed', 'channel_service_permission_revoked']);
  assert.equal(cancelCommands(h).length, 0);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
  assert.equal(await audits(h, 'channel.service_turn.tasks.cancel_requested', turn), 1);
});

test('a task the operator may not read is left out of the receipt entirely and never cancelled (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  // Someone who governs the binding (config.write over its tenant) but holds no task capability at all.
  const tenant = copyGet(h.store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', '101').tenant_id;
  await seed(h.store, "INSERT OR IGNORE INTO users(id,username,password_hash,role) VALUES(?,?,?,'project_admin')", 'governor', 'governor', 'fixture-unused-password');
  await seed(h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
    VALUES(?,?,?,NULL,'tenant','org_admin',?,'explicit_delegation','fixture','explicit fixture grant',0)`, 'governor:org', 'governor', tenant, JSON.stringify(['config.write']));
  const governor = resolvePrincipalActor(h.store, 'governor', null);
  const stopped = await f.service.stopServiceTurn(governor, chat.id, turn.id, { tasks: 'cancel' });
  assert.deepEqual([stopped.id, stopped.state, stopped.stopped, stopped.tasks.requested, stopped.tasks.count, stopped.tasks.items], [turn.id, 'stopped', true, 'cancel', 0, []]);
  assert.equal(cancelCommands(h).length, 0);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
  // The owner still sees it, still running: only the operator who may read a task is told about it.
  const seen = await f.service.stopServiceTurn(resolvePrincipalActor(h.store, f.principal, null), chat.id, turn.id);
  assert.deepEqual([seen.tasks.count, seen.tasks.items[0].task_id, seen.tasks.items[0].outcome], [1, taskId, 'kept']);
});

test('the stop body accepts only `tasks`, and only keep or cancel; a refused value stops nothing (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn } = f;
  const wrong = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'delete' });
  assert.deepEqual([wrong.status, wrong.value.error, wrong.value.field], [400, 'invalid_field', 'tasks']);
  const unknown = await f.admin(stopPath(chat, turn), 'POST', { task: 'cancel' });
  assert.deepEqual([unknown.status, unknown.value.error], [400, 'unknown_field']);
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_service_turns WHERE id=?', turn.id)).state, 'running');
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'keep' });
  assert.deepEqual([stopped.status, stopped.value.tasks.requested, stopped.value.stopped, stopped.value.tasks.items[0].outcome], [201, 'keep', true, 'kept']);
});

test('stopping the same turn again keeps the receipt stable: one stop audit, and an ended task is not cancelled twice (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const first = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.deepEqual([first.value.stopped, first.value.tasks.items[0].outcome], [true, 'cancelled']);
  const again = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.equal(again.status, 201, JSON.stringify(again.value));
  assert.deepEqual([again.value.id, again.value.state, again.value.stopped, again.value.tasks.settled, again.value.tasks.count], [turn.id, 'stopped', true, true, 1]);
  assert.deepEqual([again.value.tasks.items[0].task_id, again.value.tasks.items[0].status, again.value.tasks.items[0].outcome, again.value.tasks.items[0].reason],
    [taskId, 'cancelled', 'already_terminal', 'task_already_delivered']);
  assert.equal(cancelCommands(h).length, 1);
  assert.equal(await audits(h, 'channel.service_turn.stopped', turn), 1);
  assert.equal(await audits(h, 'channel.service_turn.tasks.cancel_requested', turn), 2);
});

test('a stop waits for the turn to finish what it dispatched, and says so when the wait runs out (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  // The turn's own step log cannot be written while this lock is held, so its teardown cannot end inside the stop's wait.
  let locked, release; const holding = new Promise(resolve => { locked = resolve; }), released = new Promise(resolve => { release = resolve; });
  const transaction = h.store.pg.transaction(async sql => { await sql`LOCK TABLE channel_service_events IN EXCLUSIVE MODE`; locked(); await released; });
  await holding;
  try {
    const stopped = await f.admin(stopPath(chat, turn), 'POST', {});
    assert.equal(stopped.status, 201, JSON.stringify(stopped.value));
    assert.deepEqual([stopped.value.state, stopped.value.stopped, stopped.value.tasks.settled, stopped.value.tasks.count], ['stopped', true, false, 1]);
    assert.deepEqual([stopped.value.tasks.items[0].task_id, stopped.value.tasks.items[0].outcome], [taskId, 'kept']);
  } finally { release(); await transaction; }
  // With the lock gone the turn's own teardown ends, so nothing of it is left running behind the test.
  await until(async () => (await channelGet(h.store, 'SELECT * FROM channel_inbox WHERE id=?', f.inbox)), row => row && ['completed', 'failed'].includes(row.state));
});

test('a cancel command that names a stop of another turn is refused when it executes; the task stays as it was (#56)', async t => {
  const f = await dispatching(t), { h, chat, turn, taskId } = f;
  const binding = await f.service.serviceBindings.get(chat.id);
  const actor = await f.service.serviceBindings.actor(binding, '101', ['tasks.read', 'tasks.write']);
  const target = { project_id: '101', task_id: taskId };
  const submitted = await f.service.management.service.submit(actor, { operation: 'task.cancel', target, arguments: {},
    expected_revision: await f.service.management.service.taskRevision(target), idempotency_key: 'guard-' + randomId(),
    source_conversation: chat.id, source_message: 'turn_stop:' + 'b'.repeat(48) });
  assert.deepEqual([submitted.state, submitted.result.error], ['failed', 'channel_command_source_required']);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
  // The same check reads the stop's own source: this group's turn passes, a name that is no turn and another conversation do not.
  const command = { channel: 'im', principal_id: binding.principal_id, project_id: '101', operation: 'task.cancel',
    source_conversation: chat.id, source_message: 'turn_stop:' + turn.id, target: JSON.stringify(target) };
  await assert.doesNotReject(() => f.service.management.service.sourceGuard(command));
  await assert.rejects(() => f.service.management.service.sourceGuard({ ...command, source_message: 'turn_stop:not-a-turn' }), { code: 'channel_command_source_required' });
  await assert.rejects(() => f.service.management.service.sourceGuard({ ...command, source_conversation: 'c'.repeat(48) }), { code: 'channel_command_source_required' });
  // The stop of this turn still cancels what it dispatched.
  const stopped = await f.admin(stopPath(chat, turn), 'POST', { tasks: 'cancel' });
  assert.deepEqual([stopped.value.tasks.items[0].outcome, stopped.value.tasks.items[0].reason], ['cancelled', null]);
});
