import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import {
  acknowledgeSteeringFromReply,
  clearAwaitingSteeringAck,
  getAwaitingSteeringAckCountForTest,
  setAwaitingSteeringAckLimitsForTest,
  STEERING_MAX_CHARS,
  steeringReplyExpected,
  submitSteering,
  takeSteering,
  validateSteeringInstruction,
} from '../../../../dist/tasks/steering.js';

async function login(h, username, password) {
  const client = h.client();
  const res = await client('/api/auth/login', 'POST', { username, password });
  assert.equal(res.status, 200);
  return client;
}

async function steeringHarness(t) {
  const h = await harness(t, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '202');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-steer','101','task.request','running','运行中指导测试','model','2026-12-19T00:00:00Z','2026-12-19T00:00:00Z')");
  const records = new TaskRecords(h.store);
  await records.contract('t-steer', { goal: '验证运行中指导', scope: ['console'], criteria: ['显式确认'], endpoint: 'report' });
  return { h, admin, records };
}

test('POST /api/tasks/:id/steering reuses task instruction permissions, records actor/source in timeline and audit, and leaves the contract unchanged', async t => {
  const { h, admin, records } = await steeringHarness(t);
  const passwords = { collab: testPassword(), viewer: testPassword(), outsider: testPassword() };
  const users = {};
  for (const [name, repos] of [['collab', ['101']], ['viewer', ['101']], ['outsider', ['202']]]) {
    users[name] = (await admin('/api/users', 'POST', { username: 'steer-' + name, password: passwords[name], repository_ids: repos })).value.user;
  }
  const collabPrincipal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', users.collab.id).id;
  const viewerPrincipal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', users.viewer.id).id;
  const outsiderPrincipal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', users.outsider.id).id;
  await seed(h.store, "UPDATE scoped_grants SET role='collaborator',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read', 'tasks.write']), collabPrincipal);
  await seed(h.store, "UPDATE scoped_grants SET role='viewer',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), viewerPrincipal);
  await seed(h.store, "UPDATE scoped_grants SET role='collaborator',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read', 'tasks.write']), outsiderPrincipal);
  const collab = await login(h, 'steer-collab', passwords.collab);
  const viewer = await login(h, 'steer-viewer', passwords.viewer);
  const outsider = await login(h, 'steer-outsider', passwords.outsider);
  const before = JSON.stringify(await records.get('t-steer'));

  const sent = await collab('/api/tasks/t-steer/steering', 'POST', { instruction: '不要改 A 模块，改用 B 接口' });
  assert.equal(sent.status, 201);
  assert.equal(sent.value.status, 'pending');
  assert.equal(sent.value.task_id, 't-steer');
  assert.match(sent.value.guidance_id, /^[a-f0-9]{48}$/);

  const live = copyAll(h.store, "SELECT * FROM task_history WHERE task_id='t-steer' AND type='live_steering'");
  assert.equal(live.length, 1);
  const data = JSON.parse(live[0].data);
  assert.deepEqual([data.instruction, data.actor, data.source, data.guidance_id], ['不要改 A 模块，改用 B 接口', users.collab.id, 'console', sent.value.guidance_id]);
  assert.equal(live[0].actor, users.collab.id);
  const logs = copyAll(h.store, 'SELECT content FROM task_logs WHERE task_id=?', 't-steer').map(row => JSON.parse(row.content));
  const submitted = logs.find(log => log.type === 'steering' && log.phase === 'submitted');
  assert.ok(submitted);
  assert.deepEqual([submitted.actor, submitted.source, submitted.instruction], [users.collab.id, 'console', '不要改 A 模块，改用 B 接口']);
  const audits = copyAll(h.store, "SELECT * FROM audit WHERE action='task.steering' AND resource_id='t-steer'");
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].user_id, audits[0].repository_id], [users.collab.id, '101']);
  assert.equal(JSON.stringify(await records.get('t-steer')), before, 'steering never revises the contract or its revision');

  for (const [client, label] of [[viewer, 'viewer without tasks.write'], [outsider, 'member of another project']]) {
    const refused = await client('/api/tasks/t-steer/steering', 'POST', { instruction: '不能写入' });
    assert.equal(refused.status, 403, label);
  }
  assert.equal((await collab('/api/tasks/t-steer/steering', 'POST', {})).status, 400);
  assert.equal((await collab('/api/tasks/t-steer/steering', 'POST', { instruction: '   ' })).status, 400);
  assert.equal((await collab('/api/tasks/t-steer/steering', 'POST', { instruction: 'x'.repeat(STEERING_MAX_CHARS + 1) })).status, 400);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-done','101','task.request','cancelled','已完成','done','2026-12-19T00:00:00Z','2026-12-19T00:00:00Z')");
  const terminal = await collab('/api/tasks/t-done/steering', 'POST', { instruction: '不要再运行' });
  assert.equal(terminal.status, 409);
  assert.equal(terminal.value.error, 'task_already_delivered');
});

test('guidance is delivered on the next safe role boundary, absorbed by an explicit reply, reminded once, then marked unacknowledged', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(async () => { await s.closeAsync(); });
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('101','fixture/steer','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,created_at,updated_at) VALUES('t','101','task.request','running','指导投递测试','{}',1,1,'2026-12-19T00:00:00Z','2026-12-19T00:00:00Z')");
  const records = new TaskRecords(s);
  await records.contract('t', { goal: '验证指导投递', scope: ['runner'], criteria: ['吸收并回报摘要'], endpoint: 'report' });
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  const contract = JSON.stringify(await records.get('t'));

  assert.equal(validateSteeringInstruction('  保持现有工作区  '), '  保持现有工作区  ');
  for (const bad of ['', '   ', 'x'.repeat(STEERING_MAX_CHARS + 1), 42, null]) {
    assert.throws(() => validateSteeringInstruction(bad), { code: 'invalid_task_instruction' });
  }

  const first = await submitSteering(s, task, { instruction: '不要动 A 模块，改用 B 接口', actor: 'user:u-1', source: 'console' });
  assert.deepEqual([first.status, first.task_id], ['pending', 't']);
  assert.equal(JSON.stringify(await records.get('t')), contract);

  assert.deepEqual(await takeSteering(s, task, 'qa', 'start_boundary'), { messages: [], guidance_ids: [] },
    'independent QA never receives operator steering and cannot be steered into relaxing acceptance');
  assert.equal(copyAll(s, "SELECT 1 FROM task_history WHERE task_id='t' AND type='steering_delivered'").length, 0);

  const delivered = await takeSteering(s, task, 'dev', 'tool_turn_boundary');
  assert.deepEqual(delivered.guidance_ids, [first.guidance_id]);
  assert.match(delivered.messages[0], /^Human live steering \(guidance_id=/);
  assert.match(delivered.messages[0], /不要动 A 模块，改用 B 接口/);
  assert.match(delivered.messages[0], /cannot revise the contract, grant writes or waive acceptance/);
  const deliveredRows = copyAll(s, "SELECT * FROM task_history WHERE task_id='t' AND type='steering_delivered'");
  assert.equal(deliveredRows.length, 1);
  const deliveredData = JSON.parse(deliveredRows[0].data);
  assert.deepEqual([deliveredData.guidance_id, deliveredData.attempt, deliveredData.role, deliveredData.mode], [first.guidance_id, 1, 'dev', 'tool_turn_boundary']);
  assert.equal(deliveredRows[0].actor, 'role:dev');
  const logs = () => copyAll(s, 'SELECT content FROM task_logs WHERE task_id=?', 't').map(row => JSON.parse(row.content));
  const deliveredLog = logs().find(log => log.type === 'steering' && log.phase === 'delivered');
  assert.deepEqual([deliveredLog.actor, deliveredLog.source, deliveredLog.role, deliveredLog.attempt], ['user:u-1', 'console', 'dev', 1]);

  assert.equal(await acknowledgeSteeringFromReply(s, task, 'test', 'wrong role cannot acknowledge'), false);
  assert.equal(await acknowledgeSteeringFromReply(s, task, 'dev', '调整摘要：先补单测，再改用 B 接口'), true);
  assert.equal(await acknowledgeSteeringFromReply(s, task, 'dev', '再次回复不重复确认'), false);
  const absorbedRows = copyAll(s, "SELECT * FROM task_history WHERE task_id='t' AND type='steering_absorbed'");
  assert.equal(absorbedRows.length, 1);
  const absorbed = JSON.parse(absorbedRows[0].data);
  assert.deepEqual([absorbed.guidance_id, absorbed.summary, absorbed.role, absorbed.source], [first.guidance_id, '调整摘要：先补单测，再改用 B 接口', 'dev', 'executing_role_reply']);
  assert.equal(absorbedRows[0].actor, 'role:dev');
  const absorbedLog = logs().find(log => log.type === 'steering' && log.phase === 'absorbed');
  assert.equal(absorbedLog.summary, '调整摘要：先补单测，再改用 B 接口');
  const ackAudit = copyAll(s, "SELECT * FROM audit WHERE action='task.steering.ack' AND resource_id='t'");
  assert.equal(ackAudit.length, 1);
  assert.equal(ackAudit[0].user_id, 'role:dev');
  assert.deepEqual(await takeSteering(s, task, 'dev', 'tool_turn_boundary'), { messages: [], guidance_ids: [] });
  assert.equal(JSON.stringify(await records.get('t')), contract, 'acknowledging guidance never revises the contract');

  const second = await submitSteering(s, task, { instruction: '保持现有工作区，不要重开', actor: 'user:u-2', source: 'console' });
  const firstPass = await takeSteering(s, task, 'dev', 'start_boundary');
  assert.deepEqual(firstPass.guidance_ids, [second.guidance_id]);
  assert.match(firstPass.messages[0], /^Human live steering/);
  const reminder = await takeSteering(s, task, 'dev', 'tool_turn_boundary');
  assert.deepEqual(reminder.guidance_ids, [second.guidance_id]);
  assert.match(reminder.messages[0], /^Reminder - human live steering/);
  const unacked = await takeSteering(s, task, 'dev', 'tool_turn_boundary');
  assert.deepEqual(unacked.messages, []);
  const unackRows = copyAll(s, "SELECT * FROM task_history WHERE task_id='t' AND type='steering_unacknowledged'");
  assert.equal(unackRows.length, 1);
  const unackData = JSON.parse(unackRows[0].data);
  assert.deepEqual([unackData.guidance_id, unackData.role, unackData.attempts, unackRows[0].actor], [second.guidance_id, 'dev', 2, 'framework']);
  const unackLog = logs().find(log => log.type === 'steering' && log.phase === 'unacknowledged');
  assert.deepEqual([unackLog.actor, unackLog.attempts, unackLog.role], ['framework', 2, 'dev']);
  assert.equal(logs().filter(log => log.type === 'steering' && log.phase === 'delivered').length, 3, 'two attempts for the second guidance, not three');
  assert.deepEqual(await takeSteering(s, task, 'dev', 'tool_turn_boundary'), { messages: [], guidance_ids: [] });
});

test('concurrent safe boundaries deliver one pending guidance to one role only', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(async () => { await s.closeAsync(); });
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('101','fixture/steer','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,created_at,updated_at) VALUES('t','101','task.request','running','并发投递测试','{}',1,1,'2026-12-19T00:00:00Z','2026-12-19T00:00:00Z')");
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  const guidance = await submitSteering(s, task, { instruction: '只投递一次', actor: 'user:u-1', source: 'console' });
  const results = await Promise.all([
    takeSteering(s, task, 'dev', 'tool_turn_boundary'),
    takeSteering(s, task, 'reviewer', 'tool_turn_boundary'),
  ]);
  assert.deepEqual(results.map(result => result.messages.length).sort(), [0, 1]);
  const winner = results.find(result => result.messages.length > 0);
  assert.deepEqual(winner.guidance_ids, [guidance.guidance_id]);
  assert.ok(results.every(result => result.messages.length === 0 || result.guidance_ids[0] === guidance.guidance_id));
  assert.equal(copyAll(s, "SELECT 1 FROM task_history WHERE task_id='t' AND type='steering_delivered'").length, 1);
});

test('awaitingAck tracking enforces explicit clear, capacity bound, and TTL fallback cleanup', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(async () => {
    setAwaitingSteeringAckLimitsForTest(null);
    await s.closeAsync();
  });
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('101','fixture/steer-ttl','o','a')");
  for (const id of ['t1', 't2', 't3']) {
    await seed(s, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,created_at,updated_at) VALUES('${id}','101','task.request','running','TTL test','{}',1,1,'2026-12-19T00:00:00Z','2026-12-19T00:00:00Z')`);
  }

  setAwaitingSteeringAckLimitsForTest({ ttlMs: 80, maxEntries: 2 });
  for (const id of ['t1', 't2', 't3']) {
    const task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', id);
    await submitSteering(s, task, { instruction: 'keep bounded', actor: 'user:u-1', source: 'console' });
    await takeSteering(s, task, 'dev', 'tool_turn_boundary');
  }

  assert.equal(getAwaitingSteeringAckCountForTest(s), 2, 'awaitingAck stays capped at maxEntries=2');
  assert.equal(steeringReplyExpected(s, 't3', 'dev'), true);
  clearAwaitingSteeringAck(s, 't3', 'dev');
  assert.equal(steeringReplyExpected(s, 't3', 'dev'), false);
  assert.equal(getAwaitingSteeringAckCountForTest(s), 1);

  await new Promise(resolve => setTimeout(resolve, 110));
  assert.equal(steeringReplyExpected(s, 't2', 'dev'), false, 'stale awaitingAck expires automatically');
  assert.equal(getAwaitingSteeringAckCountForTest(s), 0);
});
