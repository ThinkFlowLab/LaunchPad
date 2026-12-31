import test from 'node:test';
import assert from 'node:assert/strict';
import {
  channelFixture,
  boundGroup,
  repositoryAssistant,
  scriptedModel,
  inGroup,
  envelope,
  post,
  finished,
  until,
  bindFixture,
} from '../../../fixtures/channel-fixture.mjs';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelAll, channelGet, channelRun } from '../../../../dist/channels/repo.js';
const contract = {
  goal: '修复飞书群任务回传与 PR 链接提取问题',
  scope: ['src/channels'],
  criteria: ['回调群助手自然汇报', '保留 PR 与后台链接'],
  endpoint: 'report',
};
const repo101 = 'agent-test-zone/admin-fixture-101';
// Separate transactions queue their timeline writes after commit. Either entry can become visible first.
const deliveries = (f, taskId, ...states) => until(async () => {
  const rows = await f.h.store.pg.sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='channel_result_delivery' ORDER BY id`;
  return rows.map(row => JSON.parse(row.data));
}, history => states.every(state => history.some(entry => entry.state === state)));
const resultRows = async (f, taskId) =>
  (await channelAll(f.h.store, 'SELECT * FROM channel_task_results WHERE task_id=? ORDER BY id', taskId));
const extractCallbackPayload = requestText => {
  const start = requestText.indexOf('{');
  assert.ok(start >= 0, 'callback request must contain structured JSON payload: ' + requestText);
  return JSON.parse(requestText.slice(start));
};

async function createGroupTask(f, groupChatId = 'oc_group', requestText = '请修复任务结果回传问题', target = { type: 'issue', number: 1827 }) {
  const sentBefore = f.wire.sent.length;
  scriptedModel(f, [
    ['platform_call', { action: 'call', endpoint: 'tasks/create', arguments: { repository: repo101, request: requestText, contract, target, intent: 'report' } }],
    '已派发给项目团队处理。',
  ]);
  const msg = inGroup('请派发一个任务修复 #1827', 'ou_bob');
  msg.event.message.chat_id = groupChatId;
  const receipt = await post(f.h, f.id, msg);
  const done = await finished(f.h, receipt.value.operation_id);
  assert.equal(done.state, 'completed', done.error);
  await until(async () => f.wire.sent.length > sentBefore);
  const cmd = copyGet(f.h.store, "SELECT * FROM management_commands WHERE operation='task.create' AND source_message=?", 'feishu:' + receipt.value.operation_id);
  assert.equal(cmd.state, 'succeeded', cmd.result);
  return {
    taskId: JSON.parse(cmd.result).id,
    sourceInboxId: receipt.value.operation_id,
    sourceMessageId: msg.event.message.message_id,
  };
}

test('group-delegated generic task completion wakes group assistant with structured payload, PR/Issue links, reply_target, and real @ mention (#1544)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);

  const longRequest =
    '请在 agent-test-zone/admin-fixture-101#1827 中修复群派发项目任务回执直接砸英文总结且漏贴 PR 链接的问题，同时补充多轮更新区分、权限校验与降级卡片支持，并保持与私聊回执和定时任务回调模式完全一致，还要核对历史任务记录、并发串行与幂等状态机，确保重启后不会重复发送；「我要把这里的逻辑重构并补齐全部测试」';
  assert.ok(longRequest.length > 160 && longRequest.slice(0, 160).includes('「'));
  const { taskId, sourceMessageId } = await createGroupTask(f, 'oc_group', longRequest);

  // Stored task.summary must already be safely truncated without dangling 「我要.
  const storedTask = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.ok(storedTask.summary.length <= 160);
  assert.ok(!storedTask.summary.includes('「我要'), storedTask.summary);
  assert.ok(storedTask.summary.endsWith('…'), storedTask.summary);

  // Simulate generic task.request opening a PR via github_writes (NO top-level result.pr_url).
  const nowIso = new Date().toISOString();
  await seed(f.h.store, `INSERT INTO github_writes(id,scope,key,repository_id,actor,method,path,request_digest,state,status,html_url,response,error,created_at,updated_at,marker)
     VALUES('gw-1',?,'open-pr','101','{}','POST','/pulls','hash1','sent',201,
       'https://github.com/agent-test-zone/admin-fixture-101/pull/1828',
       '{"number":1828,"title":"Fix #1827","state":"open","html_url":"https://github.com/agent-test-zone/admin-fixture-101/pull/1828"}',
       NULL,?,?,'')`, 'task:' + taskId, nowIso, nowIso);

  let callbackSystem = '';
  let callbackTools = [];
  let callbackPayload = null;
  scriptedModel(f, [
    (done, ctx) => {
      const req = f.requests.at(-1);
      callbackSystem = req.messages[0].content;
      callbackTools = (req.tools ?? []).map(tool => tool.function.name);
      callbackPayload = extractCallbackPayload(ctx.request);
      return ['platform_call', { action: 'call', endpoint: 'feishu/reply_target', arguments: { reply_to_message_id: sourceMessageId } }];
    },
    () => `<at user_id="ou_bob">Bob</at> #1827 的修复已完成，已提交 [PR #1828](https://github.com/agent-test-zone/admin-fixture-101/pull/1828)，[控制台详情](https://console.example.test/#/tasks/${taskId})。`,
  ]);

  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?",
    JSON.stringify({
      summary: 'All acceptance criteria passed across 12 unit tests. Updated handler and validated PR.',
      artifacts: [{ path: 'src/channels/service.ts', description: 'Refactored callback handler' }],
      evidence: [{ source: 'npm test', result: 'pass' }],
      unknowns: [],
      delivery: 'pull_request',
    }),
    taskId,
  );

  const sent = await until(async () => f.wire.sent.find(s => JSON.stringify(s.content).includes('PR #1828')));
  assert.match(sent.url, new RegExp(`/im/v1/messages/${sourceMessageId}/reply`));
  const contentStr = JSON.stringify(sent.content);
  assert.match(contentStr, /PR #1828/);
  assert.match(contentStr, /https:\/\/github\.com\/agent-test-zone\/admin-fixture-101\/pull\/1828/);
  assert.match(contentStr, /<at user_id=\\"ou_bob\\">Bob<\/at>/, 'group assistant callback may mention current group members');
  assert.ok(!contentStr.includes('All acceptance criteria passed across 12 unit tests'), 'should post assistant summary instead of dumping raw English acceptance log');

  // Verify callback prompt contract & tools.
  assert.match(callbackSystem, /automated system callback reporting an update or completion/i);
  assert.doesNotMatch(callbackSystem, /This message did not mention you\./);
  assert.ok(!callbackTools.includes('send_message'), 'no mid-turn progress messages in task result callback');
  assert.ok(callbackTools.includes('stay_silent'));
  assert.ok(callbackTools.includes('platform_call'));

  // Verify structured callback payload.
  assert.equal(callbackPayload.event_type, 'project_task_result');
  assert.equal(callbackPayload.repository, repo101);
  assert.equal(callbackPayload.task_id, taskId);
  assert.equal(callbackPayload.console_url, `https://console.example.test/#/tasks/${taskId}`);
  assert.equal(callbackPayload.is_first_result, true);
  assert.equal(callbackPayload.update_round, 1);
  assert.equal(callbackPayload.previous_reports_count, 0);
  assert.equal(callbackPayload.delivery.pull_requests[0].number, 1828);
  assert.equal(callbackPayload.delivery.pull_requests[0].url, 'https://github.com/agent-test-zone/admin-fixture-101/pull/1828');
  assert.equal(callbackPayload.delivery.issues[0].number, 1827);
  assert.equal(callbackPayload.source_message_ref.kind, 'group_message');
  assert.equal(callbackPayload.source_message_ref.message_id, sourceMessageId);
  assert.equal(callbackPayload.source_message_ref.sender_id, 'ou_bob');

  // Verify DB state, ledger scope, cursor, and console timeline delivery visibility.
  const firstEvent = await until(async () => (await resultRows(f, taskId))[0], r => r && r.state === 'delivered');
  assert.ok(firstEvent.turn_id);
  assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence, firstEvent.id);
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id));
  const remoteId = 'remote-' + (f.wire.sent.indexOf(sent) + 1);
  const scopeRow = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_message_scopes WHERE chat_id=? AND message_id=?', group.id, remoteId)));
  assert.equal(scopeRow.project_id, 'binding:' + binding.id);
  const timeline = (await f.admin(`/api/channels/chats/${group.id}/timeline`)).value;
  const callbackTurn = timeline.conversation.turns.find(turn => turn.id === firstEvent.turn_id);
  assert.ok(callbackTurn, 'callback turn appears in console timeline');
  assert.equal(callbackTurn.delivery?.state, 'sent');

  // --- Round 2 follow-up update: assistant sees is_first_result=false, update_round=2, and chooses stay_silent ---
  const sentBeforeRound2 = f.wire.sent.length;
  let round2Payload = null;
  scriptedModel(f, [
    (done, ctx) => {
      round2Payload = extractCallbackPayload(ctx.request);
      return ['stay_silent', { reason: 'PR 仅同步了一个微小格式化提交，无需打扰群聊' }];
    },
  ]);
  await seed(f.h.store, "UPDATE tasks SET status='pr_opened', result=? WHERE id=?",
    JSON.stringify({
      summary: 'Round 2: minor lint formatting pushed to PR #1828.',
      delivery: 'pull_request',
    }),
    taskId,
  );

  const secondEvent = await until(async () => (await resultRows(f, taskId))[1], r => r && r.state === 'silent');
  assert.equal(round2Payload.is_first_result, false);
  assert.equal(round2Payload.update_round, 2);
  assert.equal(round2Payload.previous_reports_count, 1);
  assert.equal(round2Payload.previous_posted_count, 1);
  assert.equal(f.wire.sent.length, sentBeforeRound2, 'stay_silent must not post to Feishu');
  await until(async () => (await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence >= secondEvent.id);
  assert.ok((await deliveries(f, taskId, 'silent')).some(d => d.state === 'silent' && d.phase === 'assistant'));
});

test('group assistant callback supports set_feishu_card and deduplicates duplicate result rows & restart replays', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);
  const { taskId } = await createGroupTask(f, 'oc_group', '生成任务总结卡片');

  // Stop timer to insert duplicate channel_task_results rows deterministically before processing.
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);
  await until(async () => !f.service.busy);

  let callbackCalls = 0;
  scriptedModel(f, [
    () => {
      callbackCalls++;
      return [
        'platform_call',
        {
          action: 'call',
          endpoint: 'feishu/card',
          arguments: {
            card: {
              header: { title: '任务完成汇报', template: 'green' },
              elements: [{ tag: 'markdown', content: '已完成处理，详情见 [PR #99](https://github.com/agent-test-zone/admin-fixture-101/pull/99)。' }],
            },
          },
        },
      ];
    },
    '任务汇报已通过卡片发出。',
  ]);

  await seed(f.h.store, "UPDATE tasks SET status='pr_opened', result=? WHERE id=?",
    JSON.stringify({ summary: 'Opened PR #99', pr_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/99' }),
    taskId,
  );
  // Insert a duplicate channel_task_results row for the exact same task snapshot.
  (await channelRun(f.h.store, 'INSERT INTO channel_task_results(task_id) VALUES(?)', taskId));
  assert.equal((await resultRows(f, taskId)).length, 2);

  await f.service.tick();
  await f.service.drain();
  await f.service.tick();
  await f.service.drain();
  await f.service.tick();
  await f.service.drain();

  assert.equal(callbackCalls, 1, 'duplicate snapshot must not run a second assistant turn');
  const cardSends = f.wire.sent.filter(s => s.msg_type === 'interactive' && JSON.stringify(s.content).includes('任务完成汇报'));
  assert.equal(cardSends.length, 1, 'must send rich card exactly once');
  assert.match(JSON.stringify(cardSends[0].content), /登录后台查看/);
  const rows = (await resultRows(f, taskId));
  assert.deepEqual(rows.map(r => r.state), ['delivered', 'delivered']);
  assert.equal(rows[0].outbox_id, rows[1].outbox_id);
  assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence, rows[1].id);
});

test('authority withdrawal suppresses task result pre-flight and mid-turn without sending any fallback card', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);
  const { taskId: taskPre } = await createGroupTask(f, 'oc_group', '预检前停用绑定');
  const { taskId: taskMid } = await createGroupTask(f, 'oc_group', '回合中撤销权限');

  // Part 1: mid-turn binding disable suppresses delivery and never sends fallback card.
  let started, release;
  const seen = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.modelState.respond = async (_body, res) => {
    started();
    await gate;
    replyChatCompletion(res, { role: 'assistant', content: 'SHOULD_NOT_SEND_MID_TURN' });
  };
  const sentBefore = f.wire.sent.length;
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'MID_TURN_SECRET_SUMMARY' }), taskMid);
  await seen;
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id));
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', { enabled: false, expected_revision: binding.revision })).status, 200);
  release();
  await until(async () => (await resultRows(f, taskMid))[0]?.state === 'suppressed');
  assert.equal(f.wire.sent.length, sentBefore, 'revoked binding mid-turn must never send assistant reply or fallback card');
  assert.ok(!JSON.stringify(f.wire.sent).includes('MID_TURN_SECRET_SUMMARY'));

  // Part 2: pre-flight disabled binding suppresses immediately with zero model calls.
  const requestsBefore = f.requests.length;
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'PRE_FLIGHT_DISABLED' }), taskPre);
  await until(async () => (await resultRows(f, taskPre))[0]?.state === 'suppressed');
  assert.equal(f.requests.length, requestsBefore, 'disabled binding must suppress before invoking model');
  assert.equal(f.wire.sent.length, sentBefore);
});

test('model failures degrade gracefully to concise structured card with PR/Issue links and clean title (permanent & exhausted retries)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);

  // Case A: permanent model auth error (HTTP 401) -> immediate degradation on attempt 1.
  const { taskId: task401 } = await createGroupTask(f, 'oc_group', '验证 401 立即降级');
  const nowIso = new Date().toISOString();
  await seed(f.h.store, `INSERT INTO github_writes(id,scope,key,repository_id,actor,method,path,request_digest,state,status,html_url,response,error,created_at,updated_at,marker)
     VALUES('gw-401',?,'open-pr','101','{}','POST','/pulls','h401','sent',201,
       'https://github.com/agent-test-zone/admin-fixture-101/pull/401',
       '{"number":401,"html_url":"https://github.com/agent-test-zone/admin-fixture-101/pull/401"}',
       NULL,?,?,'')`, 'task:' + task401, nowIso, nowIso);
  f.modelState.respond = async (_body, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  };
  await seed(f.h.store, "UPDATE tasks SET status='pr_opened', result=? WHERE id=?",
    JSON.stringify({ summary: 'DEGRADED_401_SUMMARY', delivery: 'pull_request' }),
    task401,
  );
  const sent401 = await until(async () => f.wire.sent.find(s => JSON.stringify(s.content).includes('DEGRADED_401_SUMMARY')));
  const text401 = JSON.stringify(sent401.content);
  assert.match(text401, /admin-fixture-101 的任务「验证 401 立即降级」已提交 PR/);
  assert.match(text401, /PR：\[https:\/\/github\.com\/agent-test-zone\/admin-fixture-101\/pull\/401\]/);
  assert.match(text401, /Issue：\[https:\/\/github\.com\/agent-test-zone\/admin-fixture-101\/issues\/1827\]/);
  const row401 = await until(async () => (await resultRows(f, task401))[0], r => r && r.state === 'delivered');
  assert.equal(row401.attempts, 1, 'permanent model error degrades immediately without extra retry');
  const hist401 = await deliveries(f, task401, 'fallback', 'delivered');
  assert.ok(hist401.some(h => h.state === 'fallback' && h.error_code === 'model_authentication_failed'));
  assert.ok(hist401.some(h => h.state === 'delivered'));

  // Case B: transient empty non-silent response -> retries once, then degrades cleanly instead of dropping result.
  const { taskId: taskEmpty } = await createGroupTask(f, 'oc_group', '验证空白响应重试后降级');
  let emptyCalls = 0;
  f.modelState.respond = async (_body, res) => {
    emptyCalls++;
    replyChatCompletion(res, { role: 'assistant', content: '   ' });
  };
  await seed(f.h.store, "UPDATE tasks SET status='failed', result=?, error_code='validation_failed' WHERE id=?",
    JSON.stringify({ summary: 'DEGRADED_EMPTY_SUMMARY' }),
    taskEmpty,
  );
  // Wait for first attempt to record retry, then fast-forward next_attempt so test doesn't wait for backoff.
  await until(async () => (await resultRows(f, taskEmpty))[0]?.attempts === 1 && (await resultRows(f, taskEmpty))[0]?.state === 'pending');
  (await channelRun(f.h.store, 'UPDATE channel_task_results SET next_attempt=0 WHERE task_id=?', taskEmpty));
  const sentEmpty = await until(async () => f.wire.sent.find(s => JSON.stringify(s.content).includes('DEGRADED_EMPTY_SUMMARY')));
  const textEmpty = JSON.stringify(sentEmpty.content);
  assert.match(textEmpty, /验证空白响应重试后降级」失败/);
  assert.match(textEmpty, /原因：validation_failed/);
  assert.equal(emptyCalls, 2, 'must retry once before degrading');
  const rowEmpty = await until(async () => (await resultRows(f, taskEmpty))[0], r => r && r.state === 'delivered');
  assert.equal(rowEmpty.attempts, 2);
  assert.ok((await deliveries(f, taskEmpty, 'fallback')).some(h => h.state === 'fallback' && h.error_code === 'conversation_reply_invalid'));
});

test('safe shutdown pauses a running group task-result callback without degrading, then resumes and delivers once (#1463, #1544)', async t => {
  t.after(() => safeShutdown.reset());
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  await boundGroup(f, ['101']);
  const { taskId } = await createGroupTask(f, 'oc_group', '验证安全停机续跑');

  let begun = false;
  scriptedModel(f, [
    () => {
      if (!begun) {
        begun = true;
        safeShutdown.begin({ waitMs: 60_000, by: 'test' });
      }
      return ['list_projects', {}];
    },
    '安全停机恢复后的自然中文任务汇报。',
  ]);
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'SAFE_SHUTDOWN_RESULT' }), taskId);

  // Turn pauses at the next model boundary; channel_task_results returns to pending with attempts=0 and nothing sent.
  const pausedRow = await until(
    async () => (await resultRows(f, taskId))[0],
    r => r && r.state === 'pending' && r.last_error === 'maintenance_paused',
  );
  assert.equal(pausedRow.attempts, 0, 'safe shutdown pause must not consume retry attempts');
  const pausedTurn = (await channelGet(f.h.store, "SELECT * FROM channel_service_turns WHERE source_message=?", 'task_result:' + pausedRow.id));
  assert.equal(pausedTurn.state, 'paused');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(!JSON.stringify(f.wire.sent).includes('安全停机恢复后'), 'must stay paused while maintenance pause is active');
  assert.ok(!JSON.stringify(f.wire.sent).includes('SAFE_SHUTDOWN_RESULT'), 'must not send fallback card while paused');

  // Lift pause: the same paused turn resumes and delivers exactly once.
  safeShutdown.cancel('test');
  await until(async () => f.wire.sent.find(s => JSON.stringify(s.content).includes('安全停机恢复后的自然中文任务汇报')));
  const doneRow = await until(async () => (await resultRows(f, taskId))[0], r => r && r.state === 'delivered');
  assert.equal(doneRow.turn_id, pausedTurn.id, 'must resume the exact same paused turn');
  assert.equal((await channelAll(f.h.store, "SELECT id FROM channel_service_turns WHERE source_message LIKE ?", 'task_result:' + doneRow.id + '%')).length, 1);
});

test('slow task-result callback in group A does not block group B and serializes cleanly within group A', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  await boundGroup(f, ['101'], 'oc_group_a');
  await boundGroup(f, ['101'], 'oc_group_b');

  const { taskId: taskA1 } = await createGroupTask(f, 'oc_group_a', '甲群任务一');
  const { taskId: taskA2 } = await createGroupTask(f, 'oc_group_a', '甲群任务二');
  const { taskId: taskB } = await createGroupTask(f, 'oc_group_b', '乙群任务');

  let releaseA1, a1Started;
  const a1Gate = new Promise(resolve => { releaseA1 = resolve; });
  const a1Seen = new Promise(resolve => { a1Started = resolve; });
  f.modelState.respond = async (body, res) => {
    const req = String(JSON.parse(body.messages[1].content).request ?? '');
    if (req.includes('GROUP_A_ONE')) {
      a1Started();
      await a1Gate;
      return replyChatCompletion(res, { role: 'assistant', content: '甲群汇报一完成' });
    }
    if (req.includes('GROUP_A_TWO')) {
      return replyChatCompletion(res, { role: 'assistant', content: '甲群汇报二完成' });
    }
    return replyChatCompletion(res, { role: 'assistant', content: '乙群汇报完成' });
  };

  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'GROUP_A_ONE' }), taskA1);
  await a1Seen;
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'GROUP_A_TWO' }), taskA2);
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'GROUP_B_ONE' }), taskB);

  // Group B delivers immediately while Group A's first callback is still in flight.
  await until(async () => f.wire.sent.find(s => s.receive_id === 'oc_group_b' && JSON.stringify(s.content).includes('乙群汇报完成')));
  assert.equal((await resultRows(f, taskA2))[0].state, 'pending', 'second callback in group A waits while group A is busy');

  releaseA1();
  await until(async () => f.wire.sent.find(s => s.receive_id === 'oc_group_a' && JSON.stringify(s.content).includes('甲群汇报一完成')));
  await until(async () => f.wire.sent.find(s => s.receive_id === 'oc_group_a' && JSON.stringify(s.content).includes('甲群汇报二完成')));
  await until(async () => (await resultRows(f, taskA1))[0].state === 'delivered' && (await resultRows(f, taskA2))[0].state === 'delivered' && (await resultRows(f, taskB))[0].state === 'delivered');
});

test('private-chat task receipt (channel_personal_tasks) extracts generic PR links and formats clean truncated titles (#1544)', async t => {
  const f = await channelFixture(t);
  const member = await f.member('private-generic-links', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, member.id, 'ou_priv');

  const longReq =
    '请在 agent-test-zone/admin-fixture-101 中修复私聊任务回执未提取通用任务 PR 链接并且截断长标题时出现半个左引号的问题，确保同时兼容 github_writes 与 delivery 字段并保持现有私聊回执权限复核、脱敏、游标推进与失败重试状态机逻辑完全不变，不再出现残句；「我要把这里彻底改干净」';
  assert.ok(longReq.length > 160 && longReq.slice(0, 160).includes('「'));
  scriptedModel(f, [
    ['management_query', { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} }],
    done => ['management_command', { operation: 'task.create', target: { project_id: '101' }, arguments: { request: longReq, contract }, expected_revision: done[0].revision }],
    '已创建任务。',
  ]);
  const receipt = await post(f.h, f.id, envelope(longReq, { sender: { sender_id: { open_id: 'ou_priv' } }, message: { chat_id: 'oc_priv' } }));
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');
  const cmd = copyGet(f.h.store, "SELECT * FROM management_commands WHERE operation='task.create' AND source_message=?", 'feishu:' + receipt.value.operation_id);
  const taskId = JSON.parse(cmd.result).id;

  // Generic task.request without top-level pr_url; PR created via github_writes.
  const nowIso = new Date().toISOString();
  await seed(f.h.store, `INSERT INTO github_writes(id,scope,key,repository_id,actor,method,path,request_digest,state,status,html_url,response,error,created_at,updated_at,marker)
     VALUES('gw-priv',?,'open-pr','101','{}','POST','/pulls','hp','sent',201,
       'https://github.com/agent-test-zone/admin-fixture-101/pull/555',
       '{"number":555,"html_url":"https://github.com/agent-test-zone/admin-fixture-101/pull/555"}',
       NULL,?,?,'')`, 'task:' + taskId, nowIso, nowIso);
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?",
    JSON.stringify({ summary: 'PRIVATE_GENERIC_DONE', delivery: 'pull_request', artifacts: [] }),
    taskId,
  );

  const sent = await until(async () => f.wire.sent.find(s => s.receive_id === 'oc_priv' && JSON.stringify(s.content).includes('PRIVATE_GENERIC_DONE')));
  const text = JSON.stringify(sent.content);
  assert.match(text, /PR：\[https:\/\/github\.com\/agent-test-zone\/admin-fixture-101\/pull\/555\]/);
  assert.ok(!text.includes('「我要'), 'private receipt title must not have dangling opening quote: ' + text);
});

test('restart recovery replays completed task-result turns without extra model calls and retries interrupted turns (#1544)', async t => {
  const { ChannelService } = await import('../../../../dist/channels/service.js');
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id));
  const { taskId: taskReplay } = await createGroupTask(f, 'oc_group', '重启回放已完成回合');
  const { taskId: taskInterrupted } = await createGroupTask(f, 'oc_group', '重启恢复中断回合');

  // Stop original background timer before simulating an unclean crash state.
  f.service.close();
  await f.service.drain();

  const fence = (await f.service.serviceBindings.fence(group.id));
  // Seed both tasks as completed (triggers insert two pending channel_task_results rows).
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'REPLAY_AFTER_RESTART' }), taskReplay);
  await seed(f.h.store, "UPDATE tasks SET status='completed', result=? WHERE id=?", JSON.stringify({ summary: 'RETRY_AFTER_INTERRUPTED' }), taskInterrupted);
  const replayEvent = (await resultRows(f, taskReplay))[0];
  const interruptedEvent = (await resultRows(f, taskInterrupted))[0];

  // Simulate crash right after turn #1 committed 'completed' (before outbox/result commit),
  // and crash mid-turn for turn #2 (turn still 'running').
  const replayTurnId = 'turn-replay-1';
  const interruptedTurnId = 'turn-interrupted-2';
  await seed(f.h.store, `INSERT INTO channel_service_turns(id,chat_id,binding_id,binding_revision,service_role_id,source_message,fence,state,reply,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,'completed',?,?,?)`,
    replayTurnId, group.id, binding.id, binding.revision, binding.service_role_id, 'task_result:' + replayEvent.id, fence,
    f.h.store.secrets.seal({ message: '已缓存的重启回放中文汇报。', attachments: [] }, 'service-turn-reply:' + replayTurnId),
    Date.now(), Date.now(),
  );
  (await channelRun(f.h.store, "UPDATE channel_task_results SET state='running',turn_id=? WHERE id=?", replayTurnId, replayEvent.id));

  await seed(f.h.store, `INSERT INTO channel_service_turns(id,chat_id,binding_id,binding_revision,service_role_id,source_message,fence,state,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,'running',?,?)`,
    interruptedTurnId, group.id, binding.id, binding.revision, binding.service_role_id, 'task_result:' + interruptedEvent.id, fence,
    Date.now(), Date.now(),
  );
  (await channelRun(f.h.store, "UPDATE channel_task_results SET state='running',turn_id=? WHERE id=?", interruptedTurnId, interruptedEvent.id));

  // Simulate process restart by constructing a new ChannelService over the same SQLite store.
  const restarted = new ChannelService(f.h.store, f.service.management, { origin: 'https://console.example.test', fetch: f.wire.fetch, longConnections: false });
  t.after(async () => { restarted.close(); await restarted.drain(); });
  await restarted.restore();

  const recoveredReplay = (await channelGet(f.h.store, 'SELECT * FROM channel_task_results WHERE id=?', replayEvent.id));
  assert.equal(recoveredReplay.state, 'pending');
  assert.equal(recoveredReplay.attempts, 0, 'completed turn recovery must not consume attempts');

  const recoveredInterrupted = (await channelGet(f.h.store, 'SELECT * FROM channel_task_results WHERE id=?', interruptedEvent.id));
  assert.equal(recoveredInterrupted.state, 'pending');
  assert.equal(recoveredInterrupted.attempts, 1, 'interrupted turn recovery consumes one attempt');
  assert.equal(recoveredInterrupted.last_error, 'task_result_interrupted');

  // Replay taskReplay first with zero model calls, then retry taskInterrupted on :r1.
  let modelCalls = 0;
  f.modelState.respond = async (body, res) => {
    modelCalls++;
    const req = String(JSON.parse(body.messages[1].content).request ?? '');
    assert.match(req, /RETRY_AFTER_INTERRUPTED/, 'completed turn must replay without invoking model');
    return replyChatCompletion(res, { role: 'assistant', content: '中断恢复后的重试中文汇报。' });
  };

  for (let i = 0; i < 4; i++) {
    await restarted.tick();
    await restarted.drain();
  }
  assert.equal(modelCalls, 1, 'only the interrupted turn calls the model; the completed turn replays');
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('已缓存的重启回放中文汇报')));
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('中断恢复后的重试中文汇报')));
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_task_results WHERE id=?', replayEvent.id)).state, 'delivered');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_task_results WHERE id=?', interruptedEvent.id)).state, 'delivered');
  assert.ok((await channelGet(f.h.store, "SELECT 1 FROM channel_service_turns WHERE source_message=?", `task_result:${interruptedEvent.id}:r1`)));
});

test('channel_task_result_rows trigger deduplicates multi-table linkage and consecutive terminal updates, and consumer coalesces duplicate pending rows', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);
  const { taskId: multiTaskId } = await createGroupTask(f, 'oc_group', '验证多表关联与同事务双次更新去重');
  const { taskId: cancelTaskId } = await createGroupTask(f, 'oc_group', '验证取消态连续更新与残留双行合并');

  // Stop background polling so trigger rows and consumer coalescing are asserted deterministically.
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);
  await until(async () => !f.service.busy);

  // 1. Link the same task via BOTH channel_service_tasks AND task_origins(source_kind='role', conversation_id=group.id),
  //    then perform two back-to-back updates in one transaction (matching records.decide + result write).
  await f.h.store.pg.sql`UPDATE task_origins SET source_kind='role', conversation_id=${group.id} WHERE task_id=${multiTaskId}`;
  await f.h.store.pg.transaction(async sql => {
    await sql`UPDATE tasks SET status='succeeded', error_code=NULL WHERE id=${multiTaskId}`;
    await sql`UPDATE tasks SET status='succeeded', result=${JSON.stringify({ summary: 'MULTI_LINK_SINGLE_ROW' })}::jsonb WHERE id=${multiTaskId}`;
  });
  const multiRows = await resultRows(f, multiTaskId);
  assert.equal(multiRows.length, 1, 'multi-table linkage + back-to-back updates in one transaction must emit only 1 result row');

  // 2. Two consecutive cancellation updates with changing error_code before claim emit only 1 untouched pending row.
  await seed(f.h.store, "UPDATE tasks SET status='cancelled', error_code='user_cancel' WHERE id=?", cancelTaskId);
  await seed(f.h.store, "UPDATE tasks SET status='cancelled', error_code='pull_request_closed' WHERE id=?", cancelTaskId);
  assert.equal((await resultRows(f, cancelTaskId)).length, 1, 'consecutive terminal updates before claim must reuse existing untouched pending row');

  // Also simulate a legacy/manual duplicate pending row on the cancelled task so consumer-side coalescing is verified.
  await channelRun(f.h.store, 'INSERT INTO channel_task_results(task_id) VALUES(?)', cancelTaskId);
  assert.equal((await resultRows(f, cancelTaskId)).length, 2);

  const callbackTaskIds = [];
  let cancelPayload = null;
  f.modelState.respond = async (body, res) => {
    const req = String(JSON.parse(body.messages[1].content).request ?? '');
    const payload = extractCallbackPayload(req);
    callbackTaskIds.push(payload.task_id);
    if (payload.task_id === cancelTaskId) cancelPayload = payload;
    return replyChatCompletion(res, { role: 'assistant', content: `已完成汇报：${payload.task_id}` });
  };

  for (let i = 0; i < 6; i++) {
    await f.service.tick();
    await f.service.drain();
  }

  assert.deepEqual(
    callbackTaskIds.sort(),
    [multiTaskId, cancelTaskId].sort(),
    'each task must trigger exactly one assistant callback turn',
  );
  assert.equal(cancelPayload?.status, 'cancelled');
  assert.equal(cancelPayload?.error_code, 'pull_request_closed');
  const settledCancelRows = await resultRows(f, cancelTaskId);
  assert.deepEqual(settledCancelRows.map(r => r.state), ['delivered', 'delivered']);
  assert.equal(settledCancelRows[0].outbox_id, settledCancelRows[1].outbox_id);
  assert.equal(settledCancelRows[0].turn_id, settledCancelRows[1].turn_id);
});

test('task resuming into active state suppresses stale callbacks before turn creation and never fails active turns with task_not_found', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);
  const { taskId: preClaimTask } = await createGroupTask(f, 'oc_group', '认领前续接压下旧回调');
  const { taskId: preTurnTask } = await createGroupTask(f, 'oc_group', '认领后建回合前续接压下旧回调');
  const { taskId: midTurnTask } = await createGroupTask(f, 'oc_group', '回合运行中续接不误报失败');
  const { taskId: midTurnFailTask } = await createGroupTask(f, 'oc_group', '回合异常且已续接不发降级卡');

  // Create a private-chat task while background polling is active so Window 4 can test resume suppression deterministically.
  const member = await f.member('private-resume-race', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, member.id, 'ou_priv_resume');
  scriptedModel(f, [
    ['management_query', { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} }],
    done => ['management_command', { operation: 'task.create', target: { project_id: '101' }, arguments: { request: '私聊任务续接压下测试', contract }, expected_revision: done[0].revision }],
    '已创建任务。',
  ]);
  const privReceipt = await post(f.h, f.id, envelope('私聊任务续接压下测试', { sender: { sender_id: { open_id: 'ou_priv_resume' } }, message: { chat_id: 'oc_priv_resume' } }));
  assert.equal((await finished(f.h, privReceipt.value.operation_id)).state, 'completed');
  const privCmd = copyGet(f.h.store, "SELECT * FROM management_commands WHERE operation='task.create' AND source_message=?", 'feishu:' + privReceipt.value.operation_id);
  const privTaskId = JSON.parse(privCmd.result).id;

  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);
  await until(async () => !f.service.busy);

  const turnsOf = async eventId =>
    channelAll(f.h.store, 'SELECT * FROM channel_service_turns WHERE chat_id=? AND (source_message=? OR source_message LIKE ?)',
      group.id, `task_result:${eventId}`, `task_result:${eventId}:r%`);

  // --- Window 1: task resumes from succeeded -> queued BEFORE prepareServiceTaskResult claims the row ---
  const requestsBeforeW1 = f.requests.length;
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'ROUND_1_STALE' }), preClaimTask);
  const w1Row = (await resultRows(f, preClaimTask))[0];
  assert.ok(w1Row);
  await seed(f.h.store, "UPDATE tasks SET status='queued', result=NULL WHERE id=?", preClaimTask);

  await f.service.tick();
  await f.service.drain();

  const w1Settled = (await resultRows(f, preClaimTask))[0];
  assert.equal(w1Settled.state, 'suppressed');
  assert.equal(w1Settled.last_error, 'task_result_superseded');
  assert.equal(w1Settled.attempts, 0, 'resumed suppression must not count as a failure attempt');
  assert.equal((await turnsOf(w1Row.id)).length, 0, 'must not create channel_service_turns for resumed task');
  assert.equal(f.requests.length, requestsBeforeW1, 'must not invoke model for superseded result');
  assert.ok((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence >= w1Row.id);
  const w1Hist = await deliveries(f, preClaimTask, 'suppressed');
  assert.ok(w1Hist.some(h => h.error_code === 'task_result_superseded' && h.message.includes('新一轮执行')));

  // Round 2 later finishes cleanly and delivers normally.
  scriptedModel(f, ['第 2 轮续接完成汇报。']);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'ROUND_2_FINAL' }), preClaimTask);
  for (let i = 0; i < 3; i++) {
    await f.service.tick();
    await f.service.drain();
  }
  const w1RowsAfterR2 = await resultRows(f, preClaimTask);
  assert.equal(w1RowsAfterR2.length, 2);
  assert.equal(w1RowsAfterR2[1].state, 'delivered');
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('第 2 轮续接完成汇报')));

  // --- Window 2: task resumes AFTER prepareServiceTaskResult claims running, BEFORE channel_service_turns is created ---
  const requestsBeforeW2 = f.requests.length;
  const sentBeforeW2 = f.wire.sent.length;
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'PRE_TURN_STALE' }), preTurnTask);
  const w2Row = (await resultRows(f, preTurnTask))[0];
  const origFence = f.service.serviceBindings.fence.bind(f.service.serviceBindings);
  let tripped = false;
  f.service.serviceBindings.fence = async chatId => {
    const val = await origFence(chatId);
    if (!tripped) {
      tripped = true;
      await seed(f.h.store, "UPDATE tasks SET status='running', result=NULL WHERE id=?", preTurnTask);
    }
    return val;
  };
  try {
    await f.service.tick();
    await f.service.drain();
  } finally {
    f.service.serviceBindings.fence = origFence;
  }

  assert.equal(tripped, true, 'test hook must intercept right before serviceSessions.run');
  const w2Settled = (await resultRows(f, preTurnTask))[0];
  assert.equal(w2Settled.state, 'suppressed');
  assert.equal(w2Settled.last_error, 'task_result_superseded');
  assert.equal(w2Settled.attempts, 0, 'pre-turn resumed suppression must not consume retry attempts');
  assert.equal((await turnsOf(w2Row.id)).length, 0, 'must suppress before creating channel_service_turns');
  assert.equal(f.requests.length, requestsBeforeW2, 'must not invoke model after pre-turn resume');
  assert.equal(f.wire.sent.length, sentBeforeW2, 'must not send fallback card or alert for resumed task');

  // --- Window 3: task resumes mid-turn while LLM is generating the report -> completes cleanly without failed task_not_found ---
  let midStarted, releaseMid;
  const midSeen = new Promise(resolve => { midStarted = resolve; });
  const midGate = new Promise(resolve => { releaseMid = resolve; });
  f.modelState.respond = async (_body, res) => {
    midStarted();
    await midGate;
    replyChatCompletion(res, { role: 'assistant', content: '第 1 轮检视汇报完成，任务已继续下一轮。' });
  };
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'MID_TURN_ROUND_1' }), midTurnTask);
  const w3Row = (await resultRows(f, midTurnTask))[0];
  const w3Tick = f.service.tick();
  await midSeen;
  await seed(f.h.store, "UPDATE tasks SET status='running', result=NULL WHERE id=?", midTurnTask);
  releaseMid();
  await w3Tick;
  await f.service.drain();
  await f.service.tick();
  await f.service.drain();

  const w3Settled = (await resultRows(f, midTurnTask))[0];
  assert.equal(w3Settled.state, 'delivered');
  const w3Turns = await turnsOf(w3Row.id);
  assert.equal(w3Turns.length, 1);
  assert.equal(w3Turns[0].state, 'completed');
  assert.equal(w3Turns[0].error, null);
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('第 1 轮检视汇报完成')));

  // --- Window 3b: model errors mid-turn after task resumed -> suppresses cleanly without retry or stale fallback card ---
  let failStarted, releaseFail;
  const failSeen = new Promise(resolve => { failStarted = resolve; });
  const failGate = new Promise(resolve => { releaseFail = resolve; });
  f.modelState.respond = async (_body, res) => {
    failStarted();
    await failGate;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  };
  const sentBeforeW3b = f.wire.sent.length;
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'MID_TURN_FAIL_RESUMED' }), midTurnFailTask);
  const w3bTick = f.service.tick();
  await failSeen;
  await seed(f.h.store, "UPDATE tasks SET status='queued', result=NULL WHERE id=?", midTurnFailTask);
  releaseFail();
  await w3bTick;
  await f.service.drain();

  const w3bSettled = (await resultRows(f, midTurnFailTask))[0];
  assert.equal(w3bSettled.state, 'suppressed');
  assert.equal(w3bSettled.last_error, 'task_result_superseded');
  assert.equal(w3bSettled.attempts, 0);
  assert.equal(f.wire.sent.length, sentBeforeW3b, 'resumed task must not receive a stale fallback card after model error');

  // --- Window 4: private-chat task (channel_personal_tasks) resumed before tick suppresses cleanly ---
  const sentBeforePriv = f.wire.sent.length;
  await seed(f.h.store, "UPDATE tasks SET status='pr_opened', result=? WHERE id=?", JSON.stringify({ summary: 'PRIV_STALE_ROUND_1' }), privTaskId);
  await seed(f.h.store, "UPDATE tasks SET status='running', result=NULL WHERE id=?", privTaskId);
  await f.service.tick();
  await f.service.drain();

  const privRow = (await resultRows(f, privTaskId))[0];
  assert.equal(privRow.state, 'suppressed');
  assert.equal(privRow.last_error, 'task_result_superseded');
  assert.equal(f.wire.sent.length, sentBeforePriv, 'resumed private task must not send stale receipt card');
});

test('group-delegated task suppresses subsequent external GitHub auto-continuation rounds after first report while preserving explicit group follow-ups and private-chat receipts', async t => {
  const { continueFinishedReview } = await import('../../../../dist/review/continuation.js');
  const { insertReviewUpdate } = await import('../../../../dist/storage/dispatch-payloads.js');
  const { setGrant } = await import('../../../../dist/tasks/grants.js');
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create', delegation: 'allow' });
  const group = await boundGroup(f, ['101']);

  const createReviewTask = async requestText => {
    const created = await createGroupTask(f, 'oc_group', requestText, { type: 'pr', number: 456 });
    await setGrant(f.h.store, { id: created.taskId, repository_id: '101' }, ['review'], 'test', null);
    return created.taskId;
  };

  const taskDelivered = await createReviewTask('检视 PR #456（首轮已回报后自动续跑静默）');
  const taskSilent = await createReviewTask('检视 PR #456（首轮静默后自动续跑不再唤醒）');
  const taskFirstSuperseded = await createReviewTask('检视 PR #456（首轮被压下后第 2 轮仍应完成首次回报）');
  const taskGroupFollowup = await createReviewTask('检视 PR #456（外部续跑中群内显式追加指令后应回传）');

  // Create a private-chat review task to confirm private-chat receipts are unaffected by external task_continued.
  const member = await f.member('private-external-cont', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, member.id, 'ou_priv_cont');
  scriptedModel(f, [
    ['management_query', { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} }],
    done => ['management_command', { operation: 'task.create', target: { project_id: '101' }, arguments: { request: '私聊 PR #456 检视任务', contract, target: { type: 'pr', number: 456 } }, expected_revision: done[0].revision }],
    '已创建私聊任务。',
  ]);
  const privReceipt = await post(f.h, f.id, envelope('私聊 PR #456 检视任务', { sender: { sender_id: { open_id: 'ou_priv_cont' } }, message: { chat_id: 'oc_priv_cont' } }));
  assert.equal((await finished(f.h, privReceipt.value.operation_id)).state, 'completed');
  const privTaskId = JSON.parse(copyGet(f.h.store, "SELECT result FROM management_commands WHERE operation='task.create' AND source_message=?", 'feishu:' + privReceipt.value.operation_id).result).id;
  await setGrant(f.h.store, { id: privTaskId, repository_id: '101' }, ['review'], 'test', null);

  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);
  await until(async () => !f.service.busy);

  const drive = async (rounds = 3) => {
    for (let i = 0; i < rounds; i++) {
      await f.service.tick();
      await f.service.drain();
    }
  };
  const continueExternally = async (taskId, key, sha) => {
    await insertReviewUpdate(f.h.store, taskId, '101', key, {
      event: 'pull_request.synchronize',
      reason: 'pushed',
      after: sha,
      at: new Date().toISOString(),
    });
    assert.equal(await continueFinishedReview(f.h.store, taskId), true);
  };

  // --- Case 1: Round 1 delivered -> Rounds 2 & 3 driven purely by GitHub auto-continuation emit 0 rows & 0 turns ---
  scriptedModel(f, ['PR #456 首轮检视已完成并发布。']);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'DELIVERED_R1' }), taskDelivered);
  await drive();
  assert.equal((await resultRows(f, taskDelivered)).length, 1);
  assert.equal((await resultRows(f, taskDelivered))[0].state, 'delivered');

  const reqBeforeExt = f.requests.length;
  const sentBeforeExt = f.wire.sent.length;
  await continueExternally(taskDelivered, 'ext-del-r2', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'DELIVERED_R2_EXTERNAL' }), taskDelivered);
  await continueExternally(taskDelivered, 'ext-del-r3', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'DELIVERED_R3_EXTERNAL' }), taskDelivered);
  await drive();

  assert.equal((await resultRows(f, taskDelivered)).length, 1, 'external GitHub auto-continuations after first report must not enqueue new callback rows');
  assert.equal(f.requests.length, reqBeforeExt, 'must not invoke model for suppressed external continuation rounds');
  assert.equal(f.wire.sent.length, sentBeforeExt, 'must not spam group on external continuation rounds');

  // Consumer-side fallback: a pre-existing/manual pending row on an externally continued task suppresses cleanly with 0 turns.
  await channelRun(f.h.store, 'INSERT INTO channel_task_results(task_id) VALUES(?)', taskDelivered);
  const manualRow = (await resultRows(f, taskDelivered))[1];
  await drive();
  const manualSettled = (await resultRows(f, taskDelivered))[1];
  assert.equal(manualSettled.state, 'suppressed');
  assert.equal(manualSettled.last_error, 'task_result_external_continuation');
  assert.equal(manualSettled.attempts, 0);
  assert.equal((await channelAll(f.h.store, 'SELECT id FROM channel_service_turns WHERE chat_id=? AND source_message LIKE ?', group.id, `task_result:${manualRow.id}%`)).length, 0);
  assert.equal(f.requests.length, reqBeforeExt);

  // --- Case 2: Round 1 stayed silent -> external auto-continuation Round 2 does not wake assistant again ---
  scriptedModel(f, [['stay_silent', { reason: '首轮检视已在 GitHub 发布，无需群内打扰' }]]);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'SILENT_R1' }), taskSilent);
  await drive();
  assert.equal((await resultRows(f, taskSilent))[0].state, 'silent');

  const reqBeforeSilentExt = f.requests.length;
  await continueExternally(taskSilent, 'ext-sil-r2', 'cccccccccccccccccccccccccccccccccccccccc');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'SILENT_R2_EXTERNAL' }), taskSilent);
  await drive();
  assert.equal((await resultRows(f, taskSilent)).length, 1, 'external continuation after silent report must not enqueue new rows');
  assert.equal(f.requests.length, reqBeforeSilentExt);

  // --- Case 3: Round 1 suppressed before reporting (task_result_superseded) -> Round 2 still delivers first report, Round 3 stops ---
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'SUPERSEDED_R1' }), taskFirstSuperseded);
  await continueExternally(taskFirstSuperseded, 'ext-sup-r2', 'dddddddddddddddddddddddddddddddddddddddd');
  await drive();
  assert.equal((await resultRows(f, taskFirstSuperseded))[0].state, 'suppressed');
  assert.equal((await resultRows(f, taskFirstSuperseded))[0].last_error, 'task_result_superseded');

  scriptedModel(f, ['首次完成汇报（第 2 轮）。']);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'SUPERSEDED_R2_FIRST_DELIVERY' }), taskFirstSuperseded);
  await drive();
  const supRowsAfterR2 = await resultRows(f, taskFirstSuperseded);
  assert.equal(supRowsAfterR2.length, 2, 'must deliver first report even when round 1 was superseded before delivery');
  assert.equal(supRowsAfterR2[1].state, 'delivered');
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('首次完成汇报（第 2 轮）')));

  await continueExternally(taskFirstSuperseded, 'ext-sup-r3', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'SUPERSEDED_R3_EXTERNAL' }), taskFirstSuperseded);
  await drive();
  assert.equal((await resultRows(f, taskFirstSuperseded)).length, 2, 'subsequent external round after first delivered report must be suppressed');

  // --- Case 4: Explicit group follow-up (task.instructions) during an externally continued round re-enables callback for that round ---
  scriptedModel(f, ['群追问任务首轮完成。']);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'FOLLOWUP_R1' }), taskGroupFollowup);
  await drive();
  assert.equal((await resultRows(f, taskGroupFollowup))[0].state, 'delivered');

  await continueExternally(taskGroupFollowup, 'ext-fu-r2', '1111111111111111111111111111111111111111');
  // Group explicitly adds instructions to this running/queued task via group assistant management_command.
  scriptedModel(f, [
    ['read_project_task', { repository: repo101, task_id: taskGroupFollowup }],
    done => ['platform_call', {
      action: 'call',
      endpoint: 'tasks/manage',
      arguments: {
        repository: repo101,
        task_id: taskGroupFollowup,
        operation: 'instructions',
        instruction: '请重点检查并发加锁顺序',
        expected_revision: done[0].revision,
      },
    }],
    '已追加补充指令。',
  ]);
  const followMsg = inGroup('请给这个 PR 检视任务追加并发加锁检查要求', 'ou_bob');
  followMsg.event.message.chat_id = 'oc_group';
  const followReceipt = await post(f.h, f.id, followMsg);
  await drive(4);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', followReceipt.value.operation_id)).state, 'completed');
  const followCmd = copyGet(f.h.store, "SELECT state FROM management_commands WHERE operation='task.instructions' AND source_message=?", 'feishu:' + followReceipt.value.operation_id);
  assert.equal(followCmd?.state, 'succeeded');

  scriptedModel(f, ['群追加指令后的第 2 轮检视已完成。']);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'FOLLOWUP_R2_AFTER_GROUP_CMD' }), taskGroupFollowup);
  await drive();
  const followupRows = await resultRows(f, taskGroupFollowup);
  assert.equal(followupRows.length, 2, 'explicit group task.* command after task_continued must restore callback delivery');
  assert.equal(followupRows[1].state, 'delivered');
  assert.ok(f.wire.sent.some(s => JSON.stringify(s.content).includes('群追加指令后的第 2 轮检视已完成')));

  // Next pure external continuation (Round 3, no newer group command) stops spamming again.
  await continueExternally(taskGroupFollowup, 'ext-fu-r3', '2222222222222222222222222222222222222222');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'FOLLOWUP_R3_EXTERNAL' }), taskGroupFollowup);
  await drive();
  assert.equal((await resultRows(f, taskGroupFollowup)).length, 2, 'later external round without new group command must not enqueue again');

  // --- Case 5: Private-chat task (channel_personal_tasks) continues to deliver normally even after external task_continued ---
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'PRIV_CONT_R1' }), privTaskId);
  await drive();
  assert.ok(f.wire.sent.some(s => s.receive_id === 'oc_priv_cont' && JSON.stringify(s.content).includes('PRIV_CONT_R1')));

  await continueExternally(privTaskId, 'ext-priv-r2', '3333333333333333333333333333333333333333');
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', result=? WHERE id=?", JSON.stringify({ summary: 'PRIV_CONT_R2' }), privTaskId);
  await drive();
  assert.ok(f.wire.sent.some(s => s.receive_id === 'oc_priv_cont' && JSON.stringify(s.content).includes('PRIV_CONT_R2')));
});
