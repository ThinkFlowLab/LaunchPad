import test from 'node:test';
import assert from 'node:assert/strict';
import {
  channelFixture,
  boundGroup,
  privateChat,
  bindFixture,
  repositoryAssistant,
  inGroup,
  envelope,
  post,
  until,
} from '../../../fixtures/channel-fixture.mjs';
import {
  GROUP_FAILURE_NOTICE_COOLDOWN_MS,
  MAINTAINER_FAILURE_ALERT_COOLDOWN_MS,
} from '../../../../dist/channels/service.js';
import { channelGet } from '../../../../dist/channels/repo.js';
import { seed } from '../../../fixtures/store.mjs';
import { auditGet } from '../../../fixtures/identity-copies.mjs';

const say = (res, content) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
};
const call = (res, name, args = {}) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
    usage: { prompt_tokens: 12, completion_tokens: 4 },
  }));
};
const fail422 = (res, msg = 'model not found: deepseek-flash') => {
  res.writeHead(422, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: msg } }));
};
const row = (f, receipt) => channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id);
const done = (f, receipt) => until(() => row(f, receipt), r => ['completed', 'failed'].includes(r?.state));
const indicator = (f, receipt, state) => until(
  () => channelGet(f.h.store, 'SELECT state FROM channel_reactions WHERE source_event=?', receipt.value.operation_id),
  r => r?.state === state,
);
const ambient = (content, actor = 'ou_bob') => {
  const e = inGroup(content, actor);
  e.event.message.mentions = [];
  return e;
};
const sentTo = (f, receiveId) => f.wire.sent.filter(s => s.receive_id === receiveId).map(s => JSON.stringify(s.content));
function gate(t) {
  let release;
  const wait = new Promise(r => { release = r; });
  t.after(() => release());
  return { wait, release };
}

async function setupGroup(t, { participation = 'all', withMaintainerDm = true } = {}) {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  f.chat = await boundGroup(f);
  const binding = await f.service.serviceBindings.get(f.chat.id);
  const saved = await f.admin(`/api/channels/chats/${f.chat.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] },
    participation,
    enabled: true,
    expected_revision: binding.revision,
  });
  assert.equal(saved.status, 200);
  if (withMaintainerDm) f.dm = await privateChat(f, 'ou_alice', f.principal, 'oc_owner_dm');
  return f;
}

test('non-direct group failures stay silent in the group while recording console details and alerting the bound maintainer DM', async t => {
  const f = await setupGroup(t, { participation: 'all', withMaintainerDm: true });
  const secretValue = 'sk-proj-secret1234567890abcdef';
  f.modelState.respond = async (_body, res) => fail422(res, `model not found: deepseek-flash (${secretValue})`);

  const msg = await post(f.h, f.id, ambient('敏感群聊讨论内容 GROUP_CHAT_SECRET_BODY'));
  const inbox = await done(f, msg);
  assert.deepEqual([inbox.state, inbox.error], ['failed', 'model_http_422']);

  const turn = await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE source_message=?', msg.value.operation_id);
  assert.equal(turn.state, 'failed');
  assert.equal(turn.error, 'model_http_422');
  assert.match(turn.error_detail, /返回 HTTP 422：model not found: deepseek-flash \(\[REDACTED\]\)/);
  assert.ok(!turn.error_detail.includes(secretValue));

  // Maintainer DM receives the redacted operational alert with group name, code, detail and console link.
  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  const alertText = sentTo(f, 'oc_owner_dm')[0];
  assert.match(alertText, /项目讨论群/);
  assert.match(alertText, /错误码：model_http_422/);
  assert.match(alertText, /model not found: deepseek-flash \(\[REDACTED\]\)/);
  assert.match(alertText, new RegExp(`https://console\\.example\\.test/#/conversations/${f.chat.id}`));
  assert.ok(!alertText.includes(secretValue), 'provider token shape must be redacted from maintainer alert');
  assert.ok(!alertText.includes('GROUP_CHAT_SECRET_BODY'), 'group message body must never enter maintainer alert');

  // Group chat receives zero error cards for non-direct triggers.
  await f.service.tick();
  assert.equal(sentTo(f, 'oc_group').length, 0);
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE '%:business-error'")).n, 0);
});

test('direct @ failures send one minimal notice per cooldown window, reset cooldown on recovery, and throttle maintainer DM alerts', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  let now = Date.now();
  f.service.clock = () => now;
  let shouldFail = true;
  f.modelState.respond = async (_body, res) => (shouldFail ? fail422(res) : say(res, '服务已恢复正常。'));

  // 1st direct @ failure: 1 minimal group notice + 1 maintainer DM alert + Typing reaction cleared.
  const first = await post(f.h, f.id, inGroup('第一次提问', 'ou_bob'));
  assert.equal((await done(f, first)).state, 'failed');
  await until(() => sentTo(f, 'oc_group').length === 1);
  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  await indicator(f, first, 'done');
  assert.match(sentTo(f, 'oc_group')[0], /暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。/);
  assert.doesNotMatch(sentTo(f, 'oc_group')[0], /model_http_422|deepseek-flash|无法处理的结果|个人设置|控制台/);

  // 2nd direct @ failure inside 5-minute group cooldown: group stays silent, reaction still clears, turn still recorded, DM throttled.
  now += 60_000;
  const second = await post(f.h, f.id, inGroup('第二次提问', 'ou_bob'));
  assert.equal((await done(f, second)).state, 'failed');
  await indicator(f, second, 'done');
  await f.service.tick();
  assert.equal(sentTo(f, 'oc_group').length, 1, 'second failure within 5 min must not spam the group');
  assert.equal(sentTo(f, 'oc_owner_dm').length, 1, 'second failure within 15 min must not spam maintainer DM');
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_service_turns WHERE state='failed' AND error='model_http_422'")).n, 2);

  // 3rd direct @ failure after 5-minute group cooldown expires (still inside 15-minute DM cooldown): group gets 2nd minimal notice, DM still 1.
  now += GROUP_FAILURE_NOTICE_COOLDOWN_MS + 1_000;
  const third = await post(f.h, f.id, inGroup('冷却后第三次提问', 'ou_bob'));
  assert.equal((await done(f, third)).state, 'failed');
  await until(() => sentTo(f, 'oc_group').length === 2);
  await f.service.tick();
  assert.equal(sentTo(f, 'oc_owner_dm').length, 1, 'maintainer DM still within 15 min cooldown');
  assert.match(sentTo(f, 'oc_group')[1], /暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。/);

  // 4th direct @ failure after 15-minute maintainer DM cooldown expires: maintainer gets 2nd DM alert.
  now += MAINTAINER_FAILURE_ALERT_COOLDOWN_MS + 1_000;
  const fourth = await post(f.h, f.id, inGroup('十五分钟后第四次提问', 'ou_bob'));
  assert.equal((await done(f, fourth)).state, 'failed');
  await until(() => sentTo(f, 'oc_group').length === 3);
  await until(() => sentTo(f, 'oc_owner_dm').length === 2);

  // Recovery: a successful reply clears the group's failure cooldown so an immediate recurrence notifies once again.
  shouldFail = false;
  const recovered = await post(f.h, f.id, inGroup('恢复后提问', 'ou_bob'));
  assert.equal((await done(f, recovered)).state, 'completed');
  await until(() => sentTo(f, 'oc_group').some(s => s.includes('服务已恢复正常')));
  const groupCountAfterRecovery = sentTo(f, 'oc_group').length;

  shouldFail = true;
  now += 2_000; // Only 2 seconds later — would be suppressed if recovery hadn't cleared cooldown.
  const relapsed = await post(f.h, f.id, inGroup('恢复后立刻再次失败', 'ou_bob'));
  assert.equal((await done(f, relapsed)).state, 'failed');
  await until(() => sentTo(f, 'oc_group').length === groupCountAfterRecovery + 1);
});

test('maintainer without a bound private chat degrades cleanly to console + audit without breaking the main flow', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: false });
  f.modelState.respond = async (_body, res) => fail422(res);

  const asked = await post(f.h, f.id, inGroup('无维护人私聊测试', 'ou_bob'));
  const inbox = await done(f, asked);
  assert.deepEqual([inbox.state, inbox.error], ['failed', 'model_http_422']);

  await until(() => sentTo(f, 'oc_group').length === 1);
  assert.match(sentTo(f, 'oc_group')[0], /暂时遇到服务异常未能回复，请稍后再试或联系维护人处理。/);
  assert.equal(f.wire.sent.length, 1, 'no private-chat alert should be sent when maintainer has no bound DM');
  const audit = await auditGet(f.h.store, "SELECT * FROM audit WHERE action='channel.group_failure_alert.skipped' AND resource_id LIKE ?", `${f.chat.id}:%`);
  assert.ok(audit, 'skipped maintainer alert should be audited');
  assert.equal(audit.repository_id, null);
  assert.match(String(audit.resource_id ?? ''), /model_http_422:no_personal_chat/);
});

test('an ambient turn that merges a direct @ message sends at most one minimal group notice on failure', async t => {
  const f = await setupGroup(t, { participation: 'all', withMaintainerDm: true });
  const held = gate(t);
  let executing = false, calls = 0;
  f.service.serviceSessions.own.invoke = async () => {
    executing = true;
    await held.wait;
    return { conclusion: '已检查' };
  };
  f.modelState.respond = async (_body, res) => {
    calls++;
    if (calls === 1) return call(res, 'platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: {} });
    return fail422(res);
  };

  const background = await post(f.h, f.id, ambient('后台讨论消息'));
  await until(() => executing);
  const directFollowup = await post(f.h, f.id, inGroup('顺便帮我查下这个问题', 'ou_bob'));
  assert.equal((await row(f, directFollowup)).state, 'merged');
  held.release();

  assert.equal((await done(f, background)).state, 'failed');
  assert.equal((await done(f, directFollowup)).state, 'failed');
  await until(() => sentTo(f, 'oc_group').length === 1);
  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  await f.service.tick();
  assert.equal(sentTo(f, 'oc_group').length, 1, 'cooldown deduplicates the initial merged turn and released direct-@ retry');
  assert.equal(sentTo(f, 'oc_owner_dm').length, 1);
});

test('a failing group schedule sends no error card to the group and alerts the maintainer DM', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  f.modelState.respond = async (_body, res) => fail422(res, 'model not found: deepseek-flash');

  const created = await f.admin(`/api/channels/chats/${f.chat.id}/schedules`, 'POST', {
    name: '每日巡检',
    prompt: '巡检失败任务',
    timezone: 'UTC',
    interval_minutes: 60,
  });
  assert.equal(created.status, 201);
  await f.admin(`/api/channels/schedules/${created.value.schedule.id}/run`, 'POST', {});

  const run = await until(
    () => channelGet(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', created.value.schedule.id),
    r => r && r.state !== 'running',
  );
  assert.equal(run.state, 'failed');
  assert.equal(run.error, 'model_http_422');
  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  assert.match(sentTo(f, 'oc_owner_dm')[0], /项目讨论群 · 定时任务「每日巡检」/);
  assert.match(sentTo(f, 'oc_owner_dm')[0], /错误码：model_http_422/);
  assert.equal(sentTo(f, 'oc_group').length, 0, 'failing group schedule must never post error cards in the group');
});

test('queued group_failure_alert is refused at delivery if the maintainer account is deactivated before send', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  clearInterval(f.service.timer);
  f.modelState.respond = async (_body, res) => fail422(res);

  const asked = await post(f.h, f.id, inGroup('停用维护人前触发故障', 'ou_bob'));
  await f.service.tick();
  await until(() => row(f, asked), r => r?.state === 'failed');
  // The inbox row fails before the maintainer alert is queued.
  const alertRow = await until(() => channelGet(f.h.store, "SELECT * FROM channel_outbox WHERE idempotency_key LIKE 'group-failure-alert:%'"));
  assert.ok(alertRow, 'maintainer alert should be queued in outbox');

  // Deactivate the maintainer before delivery executes -> guard must block delivery.
  await seed(f.h.store, 'UPDATE users SET active=0 WHERE id=?', f.principal);
  await f.service.tick();
  const after = await channelGet(f.h.store, 'SELECT state,last_error FROM channel_outbox WHERE id=?', alertRow.id);
  assert.equal(after.state, 'failed');
  assert.equal(after.last_error, 'principal_inactive');
  assert.equal(sentTo(f, 'oc_owner_dm').length, 0);
});

test('maintainer failure alert links route non-member super_admins to global debug and omit dead conversation links for non-member regular maintainers (#338)', async t => {
  // Case 1: super_admin maintainer removed from the Feishu group -> link targets #/settings/feishu/conversations/<chatId>.
  const f1 = await setupGroup(t, { participation: 'all', withMaintainerDm: true });
  f1.wire.state.members = f1.wire.state.members.filter(m => m.member_id !== 'ou_alice');
  const left = envelope('', { header: { event_type: 'im.chat.member.user.deleted_v1' } });
  left.event = { chat_id: f1.chat.chat_id, users: [{ user_id: { open_id: 'ou_alice' } }] };
  assert.equal((await post(f1.h, f1.id, left)).status, 200);
  f1.modelState.respond = async (_body, res) => fail422(res);
  const m1 = await post(f1.h, f1.id, ambient('超管不在群时触发故障'));
  assert.equal((await done(f1, m1)).state, 'failed');
  await until(() => sentTo(f1, 'oc_owner_dm').length === 1);
  assert.match(sentTo(f1, 'oc_owner_dm')[0], new RegExp(`https://console\\.example\\.test/#/settings/feishu/conversations/${f1.chat.id}`));
  assert.doesNotMatch(sentTo(f1, 'oc_owner_dm')[0], new RegExp(`https://console\\.example\\.test/#/conversations/${f1.chat.id}`));

  // Case 2: non-super-admin maintainer transferred ownership and no longer in the Feishu group -> omits #/conversations and links #/identity/feishu/groups/<chatId>.
  const f2 = await setupGroup(t, { participation: 'all', withMaintainerDm: false });
  const owner = await f2.member('non-member-maintainer', { repository_ids: ['101'] });
  await bindFixture(f2.h, f2.id, owner.id, 'ou_non_member_owner');
  await privateChat(f2, 'ou_non_member_owner', owner.id, 'oc_non_member_dm');
  const binding = await f2.service.serviceBindings.get(f2.chat.id);
  const transferred = await f2.admin(`/api/channels/chats/${f2.chat.id}/service-binding/owner`, 'PUT', {
    owner_id: owner.id,
    expected_revision: binding.revision,
  });
  assert.equal(transferred.status, 200);
  f2.modelState.respond = async (_body, res) => fail422(res);
  const m2 = await post(f2.h, f2.id, ambient('普通维护人不在群时触发故障'));
  assert.equal((await done(f2, m2)).state, 'failed');
  await until(() => sentTo(f2, 'oc_non_member_dm').length === 1);
  assert.doesNotMatch(sentTo(f2, 'oc_non_member_dm')[0], new RegExp(`/#/conversations/${f2.chat.id}`));
  assert.doesNotMatch(sentTo(f2, 'oc_non_member_dm')[0], new RegExp(`/#/settings/feishu/conversations/${f2.chat.id}`));
  assert.match(sentTo(f2, 'oc_non_member_dm')[0], new RegExp(`https://console\\.example\\.test/#/identity/feishu/groups/${f2.chat.id}`));
});

test('unexpected non-HttpError/TaskError group turn exceptions persist redacted error_detail, surface in maintainer alerts, and log structured diagnostics (#453)', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  const secretToken = 'ghp_1234567890abcdef1234567890abcdef1234';
  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = origConsoleError; });

  // Throw a PostgresError-shaped unexpected error inside a group turn tool call.
  f.service.serviceSessions.own.invoke = async () => {
    throw Object.assign(
      new Error(`duplicate key value violates unique constraint "channel_service_turn_messages_pkey" (${secretToken})`),
      {
        name: 'PostgresError',
        code: '23505',
        detail: 'Key (turn_id, sequence)=(RAW_SQL_PARAM_SECRET, 1) already exists.',
        query: 'INSERT INTO channel_service_turn_messages VALUES ($1, $2)',
        parameters: ['RAW_SQL_PARAM_SECRET'],
      },
    );
  };
  f.modelState.respond = async (_body, res) => call(res, 'platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: {} });

  const asked = await post(f.h, f.id, inGroup('触发未知数据库异常 GROUP_SECRET_MESSAGE_BODY', 'ou_bob'));
  const inbox = await done(f, asked);
  assert.deepEqual([inbox.state, inbox.error], ['failed', 'channel_processing_failed']);

  const turn = await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE source_message=?', asked.value.operation_id);
  assert.equal(turn.state, 'failed');
  assert.equal(turn.error, 'conversation_failed');
  assert.match(turn.error_detail, /PostgresError \(23505\): duplicate key value violates unique constraint "channel_service_turn_messages_pkey" \(\[REDACTED\]\)/);
  assert.ok(!turn.error_detail.includes(secretToken));
  assert.ok(!turn.error_detail.includes('RAW_SQL_PARAM_SECRET'));
  assert.ok(!turn.error_detail.includes('GROUP_SECRET_MESSAGE_BODY'));

  // Console turn view & step events project the redacted error_detail cleanly.
  const view = (await f.admin(`/api/channels/chats/${f.chat.id}/conversation`)).value;
  assert.equal(view.turns[0].error_detail, turn.error_detail);
  const steps = (await f.admin(`/api/channels/chats/${f.chat.id}/turns/${turn.id}`)).value;
  const errStep = steps.events.find(e => e.type === 'error');
  assert.equal(errStep.error, 'conversation_failed');
  assert.equal(errStep.detail, turn.error_detail);

  // Maintainer DM alert shows the redacted technical reason without secrets, SQL parameters or group chat body.
  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  const alertText = sentTo(f, 'oc_owner_dm')[0];
  assert.match(alertText, /错误码：channel_processing_failed/);
  assert.match(alertText, /PostgresError \(23505\): duplicate key value violates unique constraint/);
  assert.ok(!alertText.includes(secretToken));
  assert.ok(!alertText.includes('RAW_SQL_PARAM_SECRET'));
  assert.ok(!alertText.includes('GROUP_SECRET_MESSAGE_BODY'));

  // Direct @ group chat only receives the minimal jargon-free notice, never technical DB errors.
  await until(() => sentTo(f, 'oc_group').length === 1);
  assert.match(sentTo(f, 'oc_group')[0], /暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。/);
  assert.doesNotMatch(sentTo(f, 'oc_group')[0], /PostgresError|23505|channel_processing_failed/);

  // Server emits exactly one structured redacted console.error for the unexpected turn failure (no duplicate service log).
  const turnLogs = logged.filter(entry => entry[0] === '[channels] unexpected group turn error:');
  assert.equal(turnLogs.length, 1);
  assert.equal(turnLogs[0][1].chat_id, f.chat.id);
  assert.equal(turnLogs[0][1].turn_id, turn.id);
  assert.equal(turnLogs[0][1].inbox_id, asked.value.operation_id);
  assert.equal(turnLogs[0][1].code, 'conversation_failed');
  assert.equal(turnLogs[0][1].detail, turn.error_detail);
  assert.equal(logged.filter(entry => entry[0] === '[channels] unexpected group service error:').length, 0);
  assert.ok(!JSON.stringify(logged).includes(secretToken));
  assert.ok(!JSON.stringify(logged).includes('RAW_SQL_PARAM_SECRET'));
  assert.ok(!JSON.stringify(logged).includes('GROUP_SECRET_MESSAGE_BODY'));
});

test('unexpected errors outside group turn creation still log redacted diagnostics and surface in background schedule alerts (#453)', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  const secretToken = 'sk-proj-secret1234567890abcdef';
  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = origConsoleError; });

  // Simulate an unexpected failure before channel_service_turns is created in a group scheduled timer run.
  f.service.serviceSessions.run = async () => {
    throw Object.assign(new Error(`pg pool exhausted postgres://bot:hunter2@db/launchpad (${secretToken})`), { code: '08006' });
  };

  const created = await f.admin(`/api/channels/chats/${f.chat.id}/schedules`, 'POST', {
    name: '意外异常巡检',
    prompt: '巡检状态',
    timezone: 'UTC',
    interval_minutes: 60,
  });
  assert.equal(created.status, 201);
  await f.admin(`/api/channels/schedules/${created.value.schedule.id}/run`, 'POST', {});

  const run = await until(
    () => channelGet(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', created.value.schedule.id),
    r => r && r.state !== 'running',
  );
  assert.equal(run.state, 'failed');
  assert.equal(run.error, 'channel_schedule_failed');

  await until(() => sentTo(f, 'oc_owner_dm').length === 1);
  const alertText = sentTo(f, 'oc_owner_dm')[0];
  assert.match(alertText, /定时任务「意外异常巡检」/);
  assert.match(alertText, /Error \(08006\): pg pool exhausted postgres:\/\/\[REDACTED\]@db\/launchpad \(\[REDACTED\]\)/);
  assert.ok(!alertText.includes(secretToken));
  assert.ok(!alertText.includes('hunter2'));

  const bgLogs = logged.filter(entry => entry[0] === '[channels] unexpected group background error:');
  assert.equal(bgLogs.length, 1);
  assert.equal(bgLogs[0][1].chat_id, f.chat.id);
  assert.equal(bgLogs[0][1].source, 'schedule');
  assert.equal(bgLogs[0][1].source_id, run.id);
  assert.match(bgLogs[0][1].detail, /Error \(08006\): pg pool exhausted postgres:\/\/\[REDACTED\]@db\/launchpad \(\[REDACTED\]\)/);
  assert.ok(!JSON.stringify(bgLogs).includes(secretToken));
  assert.ok(!JSON.stringify(bgLogs).includes('hunter2'));
});

test('graceful shutdown via serviceSessions.stop() aborts running group turns as conversation_stopped without unexpected error_detail or logs (#453)', async t => {
  const f = await setupGroup(t, { participation: 'mentions', withMaintainerDm: true });
  const started = gate(t);
  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = origConsoleError; });

  f.modelState.respond = async (_body, res) => {
    started.release();
    await new Promise(() => {});
    say(res, 'unreachable');
  };

  const asked = await post(f.h, f.id, inGroup('停机中止测试', 'ou_bob'));
  await started.wait;
  f.service.serviceSessions.stop();

  const turn = await until(
    () => channelGet(f.h.store, 'SELECT state,error,error_detail FROM channel_service_turns WHERE source_message=?', asked.value.operation_id),
    row => row && row.state !== 'running',
  );
  assert.equal(turn.state, 'failed');
  assert.equal(turn.error, 'conversation_stopped');
  assert.equal(turn.error_detail, null);
  assert.equal(logged.filter(entry => entry[0] === '[channels] unexpected group turn error:').length, 0);
  assert.equal(logged.filter(entry => entry[0] === '[channels] unexpected group service error:').length, 0);
});
