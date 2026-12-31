import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';
import { seed } from '../../../fixtures/store.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, boundGroup, privateChat, bindFixture, repositoryAssistant, scriptedModel, envelope, inGroup, post, until, finished } from '../../../fixtures/channel-fixture.mjs';
import { assistantManager } from '../../../fixtures/assistant-computer-fixture.mjs';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { bindingScope } from '../../../../dist/channels/service-bindings.js';
import { ChannelConsole } from '../../../../dist/channels/console.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { registerRoleHarness } from '../../../../dist/roles/harness.js';
import { createTaskToolDispatcher } from '../../../../dist/roles/task-tools.js';
import { toolArguments } from '../../../../dist/agent/tool-context.js';
import { stageMessageLimit } from '../../../../dist/service-roles/stage-messages.js';

// Test-only harness that executes all tool_calls returned in a single model step concurrently with Promise.all,
// reproducing Pi's parallel tool execution within a turn (#453).
const parallelHarness = 'scripted-parallel';
registerRoleHarness({
  id: parallelHarness,
  version: 'test',
  listed: false,
  session: 'checkpoint_transcript',
  events: 'tool_observations',
  kinds: ['controller', 'writer', 'observer', 'evaluator'],
  capabilities: {
    raw_evidence: 'control_plane_tools',
    cancel: 'abort_signal',
    isolation: 'none',
    version_binding: true,
    output_validation: true,
    fresh_context: true,
    recovery: ['checkpoint_restore', 'rebuilt_from_task_records'],
  },
  steered_turns: true,
}, spec => async services => {
  const steering = spec.pi?.service, maxTurns = spec.maxTurns ?? 32, tools = spec.tools ?? [];
  const messages = [{ role: 'system', content: spec.system }, { role: 'user', content: spec.prompt }];
  const join = added => { for (const content of added ?? []) messages.push({ role: 'user', content }); };
  if (steering) join(steering.steer());
  const dispatcher = createTaskToolDispatcher(spec, { includeSubmissionDetails: true });
  try {
    for (let turn = 0; turn < maxTurns; turn++) {
      await services.guard();
      const { value } = await services.request({ messages, tools, tool_choice: tools.length ? 'auto' : 'none' }, `turn:${turn}`);
      const message = value?.choices?.[0]?.message;
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      steering?.responded(calls.length > 0);
      if (!calls.length) return spec.onTurnEnd({ text: spec.redactor.text(typeof message?.content === 'string' ? message.content : '') });
      messages.push(spec.redactor.clean({ role: 'assistant', content: typeof message.content === 'string' ? message.content : null, tool_calls: calls }));
      const outputs = await Promise.all(calls.map(async c => {
        await services.guard();
        const args = toolArguments(c);
        const out = args === null || typeof args !== 'object' || Array.isArray(args)
          ? { observation: { error: 'invalid_arguments', detail: 'Tool arguments must be a JSON object.' } }
          : await dispatcher.call(dispatcher.token, { id: c.id, name: c.function.name, arguments: args, transport: 'mailbox' });
        return { id: c.id, out };
      }));
      for (const { id, out } of outputs) {
        messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(out.observation) });
        if (out.submitted) return dispatcher.result;
      }
      if (steering) join((await steering.boundary()).messages);
    }
    throw new Error('parallel_test_turn_limit');
  } finally { await dispatcher.close(); }
});

// Progress messages of service roles (#435) and their turns without a step limit. Feishu and the model are local protocol fixtures.
const reply = (res, message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } })); };
const call = (res, name, args, id = 'call-' + name) => reply(res, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const say = (res, content) => reply(res, { role: 'assistant', content });
const observations = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const sent = f => f.wire.sent.map(s => JSON.stringify(s.content));
const position = (f, text) => sent(f).findIndex(s => s.includes(text));
const inbox = (f, receipt) => until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id)), r => r && ['completed', 'failed'].includes(r.state));
const progress = text => ['send_message', { text }];
const groupProgress = text => ['platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text } }];
async function group(t) {
  const f = await channelFixture(t); await repositoryAssistant(f);
  return { ...f, chat: await boundGroup(f) };
}
async function completedHistory(f, conversation, message) {
  // A long scripted turn can outlast the fixture's poll count. Read its public history once the work finishes.
  await f.service.management.active.get(message.id)?.work;
  const result = await f.admin('/api/management/conversations/' + conversation + '/events');
  assert.equal(result.status, 200);
  assert.equal(result.value.messages.find(row => row.id === message.id)?.state, 'completed');
  return result.value;
}
async function web(f, content) {
  const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const message = (await f.admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'web-' + Math.random(), content })).value;
  return { conversation, message, history: await completedHistory(f, conversation, message) };
}

test('a group assistant sends progress messages while it works, before its final answer; the console and local history keep them in order (#435)', async t => {
  const f = await group(t), { h, chat } = f;
  let release, first; const gate = new Promise(r => { release = r; });
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (!seen.length) { first = body; return call(res, 'platform_call', { action: 'describe', endpoint: 'feishu/send_message' }, 'call-describe'); }
    if (seen.length === 1) return call(res, 'platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '正在查询仓库，请稍等。' } }, 'call-first');
    if (seen.length === 2) { await gate; return call(res, 'platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '找到 2 个相关 PR，正在整理。' } }, 'call-second'); }
    return say(res, '结论：有 2 个相关 PR。');
  };
  const receipt = await post(h, f.id, inGroup('帮我看看相关 PR', 'ou_bob'));
  // The first progress message reaches the group while the turn still runs; no permission item or approval is involved.
  await until(() => position(f, '正在查询仓库') >= 0);
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_service_turns')).state, 'running');
  assert.match(first.messages[0].content, /send_message/); assert.match(first.messages[0].content, /At most 10 per turn, plus one for each new message merged into the turn/);
  release();
  assert.equal((await inbox(f, receipt)).state, 'completed');
  await until(() => position(f, '结论：有 2 个相关 PR') >= 0);
  assert.ok(position(f, '正在查询仓库') < position(f, '找到 2 个相关 PR') && position(f, '找到 2 个相关 PR') < position(f, '结论：有 2 个相关 PR'));
  // The model learns how many remain; the final answer is still the reply without tool calls.
  const allObs = observations(f.requests.at(-1));
  const described = allObs[0];
  // #453: announce long work first, then only substance; nothing in a turn that may stay silent. The same rules reach the tool via platform_call describe.
  for (const text of [first.messages[0].content, described.description]) {
    assert.match(text, /before work that will take a while.*saying what you are about to do/i);
    assert.match(text, /key finding, new evidence or an intermediate conclusion/);
    assert.match(text, /"still working", "仍在执行" or "请稍候"/);
    assert.match(text, /a group message without an @ to you\), send nothing until you know you will answer/);
    assert.doesNotMatch(text, /timer with nothing to report/);
  }
  assert.match(described.description, /At most 10 per turn.*attachments are sent only with your final answer/);
  const results = allObs.slice(1);
  assert.deepEqual(results.map(r => [r.sent, r.sequence, r.remaining]), [[true, 1, 9], [true, 2, 8]]);
  assert.match(results[0].notice, /final answer is still sent automatically/);
  // The console shows them with the turn, in order; they enter the group's local history in the binding's scope.
  const view = (await f.admin('/api/channels/chats/' + chat.id + '/conversation')).value;
  assert.deepEqual(view.turns[0].messages.map(m => [m.sequence, m.text]), [[1, '正在查询仓库，请稍等。'], [2, '找到 2 个相关 PR，正在整理。']]);
  assert.deepEqual([view.turns[0].state, view.turns[0].reply, view.turns[0].can_stop, view.can_manage], ['completed', '结论：有 2 个相关 PR。', false, true]);
  const binding = (await channelGet(h.store, 'SELECT id FROM channel_service_bindings WHERE chat_id=?', chat.id));
  const remote = 'remote-' + (position(f, '正在查询仓库') + 1);
  assert.equal((await channelGet(h.store, 'SELECT project_id FROM channel_message_scopes WHERE chat_id=? AND message_id=?', chat.id, remote)).project_id, bindingScope(binding.id));
  assert.ok(!JSON.stringify((await channelAll(h.store, 'SELECT payload FROM channel_service_turn_messages'))).includes('正在查询仓库'), 'progress messages are sealed at rest');
});

test('a turn sends at most ten progress messages: the eleventh is refused with remaining 0 and the turn still completes (#435)', async t => {
  const f = await group(t), { h } = f;
  scriptedModel(f, [...Array.from({ length: 11 }, (_, i) => groupProgress('进展 ' + (i + 1) + ' 号')), done => '全部完成，第 11 条：' + done[10].error]);
  assert.equal((await inbox(f, await post(h, f.id, inGroup('做一件很长的事', 'ou_bob')))).state, 'completed');
  await until(() => position(f, '全部完成') >= 0);
  const results = observations(f.requests.at(-1));
  assert.deepEqual([results[9].sent, results[9].remaining], [true, 0]);
  assert.match(results[9].notice, /last progress message/);
  assert.deepEqual([results[10].error, results[10].sent, results[10].remaining], ['stage_message_limit', false, 0]);
  assert.match(results[10].detail, /final answer, which is still sent automatically/);
  assert.match(sent(f).at(-1), /全部完成，第 11 条：stage_message_limit/);
  assert.equal(sent(f).filter(s => /进展 \d+ 号/.test(s)).length, 10);
  assert.equal(position(f, '进展 11 号'), -1);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_turn_messages')).n, 10);
});

test('a queued progress message is not sent once its source message is recalled; the turn stops without an answer (#435)', async t => {
  const f = await group(t), { h } = f;
  let release, started; const gate = new Promise(r => { release = r; }), waiting = new Promise(r => { started = r; });
  f.modelState.respond = async (body, res) => {
    if (!observations(body).length) return call(res, 'platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: 'Progress that must stay unsent' } });
    started(); await gate; say(res, 'An answer that must stay unsent');
  };
  // The first delivery attempt fails transiently, so the progress message waits in the outbox for its retry.
  f.wire.state.sendFailures = 1;
  const source = inGroup('Look into this', 'ou_bob'), receipt = await post(h, f.id, source);
  await waiting;
  const queued = await until(async () => (await channelGet(h.store, "SELECT * FROM channel_outbox WHERE idempotency_key LIKE '%:stage:1'")), row => row?.state === 'retry');
  await post(h, f.id, { header: { ...source.header, event_id: 'recall-' + source.header.event_id, event_type: 'im.message.recalled_v1' },
    event: { chat_id: 'oc_group', message_id: source.event.message.message_id, recall_time: String(Date.now()) } });
  release();
  assert.equal((await inbox(f, receipt)).state, 'failed');
  const refused = await until(async () => (await channelGet(h.store, 'SELECT * FROM channel_outbox WHERE id=?', queued.id)), row => row.state === 'failed', 15000);
  assert.equal(refused.last_error, 'conversation_turn_inactive');
  assert.equal((await channelGet(h.store, 'SELECT error FROM channel_service_turns')).error,'channel_source_message_unavailable');
  assert.ok(!sent(f).some(s => s.includes('Progress that must stay unsent') || s.includes('An answer that must stay unsent')));
  assert.notEqual((await channelGet(h.store, 'SELECT state FROM channel_service_turns')).state, 'completed');
});

test('whoever manages the binding stops a running group answer in the console; sent progress stays and the group is told (#435)', async t => {
  const f = await group(t), { h, chat } = f;
  let started; const waiting = new Promise(r => { started = r; });
  f.modelState.respond = async (body, res) => {
    if (!observations(body).length) return call(res, 'platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '已开始处理。' } });
    started(); await new Promise(() => {}); // Never answers: only the stop ends this turn.
  };
  const receipt = await post(h, f.id, inGroup('一件要停下来的事', 'ou_bob'));
  await waiting; await until(() => position(f, '已开始处理') >= 0);
  const turn = (await channelGet(h.store, 'SELECT * FROM channel_service_turns')), path = '/api/channels/chats/' + chat.id + '/service-turns/' + turn.id + '/stop';
  // Someone in the group holding config.write over the scope may read the conversation but not stop it: only the owner and its governors (#424).
  await knowledgeActor(h.store, 'peer', '101', ['config.write', 'tasks.read', 'tasks.write']);
  await bindFixture(h, f.id, 'peer', 'ou_bob');
  const peer = resolvePrincipalActor(h.store, 'peer', null), peerView = await new ChannelConsole(f.service).conversation(peer, chat.id);
  assert.deepEqual([peerView.can_manage, peerView.turns[0].can_stop], [false, false]);
  await assert.rejects(async () => await f.service.stopServiceTurn(peer, chat.id, turn.id), { code: 'channel_service_binding_forbidden' });
  const view = (await f.admin('/api/channels/chats/' + chat.id + '/conversation')).value;
  assert.deepEqual([view.turns[0].state, view.turns[0].can_stop], ['running', true]);
  const stopped = await f.admin(path, 'POST', {});
  assert.equal(stopped.status, 201, JSON.stringify(stopped.value)); assert.equal(stopped.value.state, 'stopped');
  const row = await inbox(f, receipt);
  assert.deepEqual([row.state, row.error], ['failed', 'conversation_stopped']);
  await until(() => position(f, '已在控制台停止') >= 0);
  assert.ok(position(f, '已开始处理') < position(f, '已在控制台停止'));
  assert.deepEqual({ ...(await channelGet(h.store, 'SELECT state,error FROM channel_service_turns')) }, { state: 'stopped', error: 'conversation_stopped' });
  // Stopping again changes nothing; the audit names who stopped it.
  assert.equal((await f.admin(path, 'POST', {})).value.state, 'stopped');
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='channel.service_turn.stopped' AND resource_id=?", turn.id)).n, 1);
  const after = (await f.admin('/api/channels/chats/' + chat.id + '/conversation')).value.turns[0];
  assert.deepEqual([after.state, after.can_stop, after.messages.map(m => m.text), after.reply], ['stopped', false, ['已开始处理。'], null]);
  assert.equal((await f.admin('/api/channels/chats/' + chat.id + '/service-turns/' + 'a'.repeat(48) + '/stop', 'POST', {})).value.error, 'conversation_turn_not_found');
});

test('the management assistant sends progress messages to a private chat and records them for the console; the result follows (#435)', async t => {
  const f = await channelFixture(t), { h } = f;
  scriptedModel(f, [progress('先查一下你能访问的项目。'), ['management_query', { operation: 'list_projects', target: {}, arguments: {} }], done => `共 ${done[1].projects.length} 个项目。`]);
  const receipt = await post(h, f.id, envelope('我能访问几个项目？'));
  const row = await finished(h, receipt.value.operation_id); assert.equal(row.state, 'completed', row.error);
  await until(() => position(f, '共 3 个项目') >= 0);
  assert.ok(position(f, '先查一下你能访问的项目') >= 0 && position(f, '先查一下你能访问的项目') < position(f, '共 3 个项目'));
  // A progress message is an event of its own, not an execution step.
  const events = copyAll(h.store, 'SELECT type,data FROM management_events WHERE message_id=? ORDER BY sequence', row.message_id).map(e => ({ type: e.type, data: JSON.parse(e.data) }));
  assert.deepEqual(events.find(e => e.type === 'message').data, { text: '先查一下你能访问的项目。', sequence: 1, remaining: 9 });
  assert.deepEqual(events.filter(e => e.type === 'tool_call').map(e => e.data.name), ['management_query']);
  assert.ok(events.findIndex(e => e.type === 'message') < events.findIndex(e => e.type === 'reply'));
  const chat = (await channelGet(h.store, "SELECT id FROM channel_chats WHERE chat_id='oc_private'"));
  const turn = (await f.admin('/api/channels/chats/' + chat.id + '/conversation')).value.turns[0];
  assert.deepEqual([turn.messages, turn.reply], [['先查一下你能访问的项目。'], '共 3 个项目。']);
  // The next round sees what it already told the person.
  scriptedModel(f, ['好的。']);
  assert.equal((await finished(h, (await post(h, f.id, envelope('谢谢'))).value.operation_id)).state, 'completed');
  assert.deepEqual(JSON.parse(f.requests.at(-1).messages[1].content).history.at(-1).progress_messages, ['先查一下你能访问的项目。']);
});

test('in a console conversation progress messages only enter the event stream, ten at most, and the turn completes (#435)', async t => {
  const f = await channelFixture(t), { h } = f;
  scriptedModel(f, [...Array.from({ length: 11 }, (_, i) => progress('第 ' + (i + 1) + ' 条进展')), '完成了。']);
  const outbox = (await channelGet(h.store, 'SELECT count(*) n FROM channel_outbox')).n;
  const { history } = await web(f, '做一件长时间的事');
  assert.equal(history.messages[0].state, 'completed');
  const messages = history.events.filter(e => e.type === 'message');
  assert.deepEqual(messages.map(e => [e.data.sequence, e.data.remaining]), Array.from({ length: 10 }, (_, i) => [i + 1, 9 - i]));
  assert.equal(history.events.find(e => e.type === 'reply').data.text, '完成了。');
  assert.ok(!history.events.some(e => e.data?.name === 'send_message'));
  assert.equal(observations(f.requests.at(-1))[10].error, 'stage_message_limit');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_outbox')).n, outbox);
  assert.match(f.requests[0].messages[0].content, /At most 10 per turn/);
});

test('private timers stay single-output without send_message (#1367), while group timers allow independent send_message results without empty progress chatter (#379)', async t => {
  const f = await group(t), { h, chat } = f, own = await privateChat(f);
  const timer = async target => (await f.admin('/api/channels/chats/' + target.id + '/schedules', 'POST', { name: '巡检', prompt: '检查失败的任务。', timezone: 'Asia/Shanghai', cron: '0 9 * * *' })).value.schedule;

  // 1. Private chat timer keeps strict single-output contract (#1367): omits and refuses send_message.
  {
    const bodies = [];
    f.modelState.respond = async (body, res) => {
      bodies.push(body);
      const seen = observations(body);
      if (!seen.length) return call(res, 'send_message', { text: '私聊：开始巡检' });
      return say(res, '私聊：巡检完成，拒绝结果：' + seen[0].error);
    };
    const schedule = await timer(own);
    const beforeOutbox = (await channelGet(h.store, 'SELECT count(*) n FROM channel_outbox')).n;
    const beforeSent = f.wire.sent.filter(s => s.receive_id === own.chat_id).length;
    assert.equal((await f.admin('/api/channels/schedules/' + schedule.id + '/run', 'POST', {})).status, 201);
    const done = await until(async () => (await channelGet(h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', schedule.id)), r => r && r.state !== 'running');
    assert.equal(done.state, 'completed', done.error);
    await until(() => f.wire.sent.filter(s => s.receive_id === own.chat_id).length > beforeSent);
    await f.service.tick();
    const first = bodies[0], offered = first.tools.map(tool => tool.function.name), system = first.messages[0].content;
    const request = JSON.parse(first.messages[1].content).request;
    assert.ok(!offered.includes('send_message'), 'personal timer must not offer send_message');
    assert.ok(!offered.includes('set_reply_target'), 'personal timer must not offer set_reply_target');
    assert.ok(offered.includes('stay_silent'), 'personal timer keeps stay_silent');
    assert.ok(offered.includes('set_feishu_card'), 'personal timer keeps set_feishu_card');
    const cardSchemaProps = Object.keys(first.tools.find(tool => tool.function.name === 'set_feishu_card').function.parameters.properties);
    assert.ok(!cardSchemaProps.includes('reply_to_message_id') && !cardSchemaProps.includes('thread_id') && !cardSchemaProps.includes('reply_in_thread'), 'personal timer set_feishu_card must not expose reply target fields');
    assert.match(system, /Do not paste environment variables or real credentials into public comments, issues, pull requests or messages\./);
    assert.doesNotMatch(system, /Keep people informed with send_message|At most 10 per turn/);
    assert.match(system, /no progress-message channel in a timer turn/i);
    assert.match(system, /one complete, self-contained final result/i);
    assert.match(system, /Never output opening announcements/i);
    assert.match(request, /先完成全部数据收集与核对，再一次性给出完整最终结果/);
    assert.match(request, /不要输出“开始整理 \/ 先拉取数据 \/ 正在执行”等过程播报，也不要分多条发送/);
    assert.deepEqual(observations(bodies[1]), [{ error: 'tool_not_allowed' }]);
    const newCards = f.wire.sent.filter(s => s.receive_id === own.chat_id).slice(beforeSent).map(s => JSON.stringify(s.content));
    assert.equal(newCards.length, 1, 'personal timer must deliver exactly one final message');
    assert.match(newCards[0], /定时任务「巡检」/);
    assert.match(newCards[0], /私聊：巡检完成，拒绝结果：tool_not_allowed/);
    assert.doesNotMatch(newCards[0], /开始巡检/);
    assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_outbox')).n, beforeOutbox + 1);
    assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE '%:stage:%'")).n, 0);
    assert.equal(copyGet(h.store, "SELECT count(*) n FROM management_events WHERE message_id=? AND type='message'", done.message_id).n, 0);
    // Defensive delivery-layer guard: management.stageMessage never queues Feishu messages for schedule: turns.
    const actor = resolvePrincipalActor(h.store, f.principal, null);
    assert.equal(await f.service.management.stageMessage(actor, 'conv', { source_message: 'schedule:' + done.id }, done.message_id, '不应发出的中途消息', 1), undefined);
    assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE '%:stage:%'")).n, 0);
  }

  // 2. Group timer offers feishu/send_message via platform_call for independent completed results while still forbidding empty progress chatter and reply targeting (#379).
  {
    const bodies = [];
    f.modelState.respond = async (body, res) => {
      bodies.push(body);
      const seen = observations(body);
      if (!seen.length) return call(res, 'platform_call', { action: 'list', domain: 'feishu' }, 'call-list');
      if (seen.length === 1) return call(res, 'platform_call', { action: 'describe', endpoint: 'feishu/send_message' }, 'call-desc-send');
      if (seen.length === 2) return call(res, 'platform_call', { action: 'describe', endpoint: 'feishu/card' }, 'call-desc-card');
      if (seen.length === 3) return call(res, 'platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '定时任务「巡检」— 项目 A：CI 全部通过。' } }, 'call-send');
      return say(res, '定时任务「巡检」— 项目 B：1 个 PR 待检视。');
    };
    const schedule = await timer(chat);
    const beforeSent = f.wire.sent.filter(s => s.receive_id === chat.chat_id).length;
    assert.equal((await f.admin('/api/channels/schedules/' + schedule.id + '/run', 'POST', {})).status, 201);
    const done = await until(async () => (await channelGet(h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', schedule.id)), r => r && r.state !== 'running');
    assert.equal(done.state, 'completed', done.error);
    await until(() => f.wire.sent.filter(s => s.receive_id === chat.chat_id).length >= beforeSent + 2);
    await f.service.tick();
    const first = bodies[0], offered = first.tools.map(tool => tool.function.name), system = first.messages[0].content;
    const request = JSON.parse(first.messages[1].content).request;
    const [feishuList, sendDesc, cardDesc, sentRes] = observations(bodies.at(-1));
    const feishuEndpoints = feishuList.endpoints.map(entry => entry.endpoint);
    assert.ok(offered.includes('platform_call'), 'group timer must offer platform_call');
    assert.ok(feishuEndpoints.includes('feishu/send_message'), 'group timer must offer feishu/send_message for multi-message delivery');
    assert.ok(!feishuEndpoints.includes('feishu/reply_target'), 'group timer must not offer feishu/reply_target');
    assert.ok(offered.includes('stay_silent'), 'group timer keeps stay_silent');
    assert.ok(feishuEndpoints.includes('feishu/card'), 'group timer keeps feishu/card');
    const sendProps = Object.keys(sendDesc.arguments_schema.properties);
    assert.deepEqual(sendProps, ['text'], 'group timer feishu/send_message exposes only text (no reply target fields)');
    assert.match(sendDesc.description, /completed, independent result message/i);
    assert.match(sendDesc.description, /Never send opening announcements.*empty progress chatter/i);
    const cardSchemaProps = Object.keys(cardDesc.arguments_schema.properties);
    assert.ok(!cardSchemaProps.includes('reply_to_message_id') && !cardSchemaProps.includes('thread_id') && !cardSchemaProps.includes('reply_in_thread'), 'group timer feishu/card must not expose reply target fields');
    assert.match(system, /Do not paste environment variables or real credentials into public comments, issues, pull requests or messages\./);
    assert.doesNotMatch(system, /Keep people informed with send_message|no progress-message channel in a timer turn/i);
    assert.match(system, /Never output opening announcements, status preambles, or empty progress chatter/i);
    assert.match(system, /use platform_call \(feishu\/send_message\) to deliver completed, independent result messages/i);
    assert.match(request, /不要输出“开始整理 \/ 先拉取数据 \/ 正在执行 \/ 请稍候”等无实质内容的过程播报/);
    assert.match(request, /send_message/);
    assert.equal(sentRes.sent, true);
    const newCards = f.wire.sent.filter(s => s.receive_id === chat.chat_id).slice(beforeSent).map(s => JSON.stringify(s.content));
    assert.equal(newCards.length, 2, 'group timer delivered both staged and final result messages');
    assert.match(newCards[0], /项目 A：CI 全部通过/);
    assert.match(newCards[1], /项目 B：1 个 PR 待检视/);
    assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_turn_messages WHERE turn_id=?', done.turn_id)).n, 1);
  }
});

test('group and private timers queued behind a busy assistant computer send no queuing notice to Feishu (#1367)', async t => {
  const assistant = await assistantManager(t);
  let queued = 0;
  const origCall = assistant.manager.call.bind(assistant.manager);
  const manager = {
    call: async (method, path, input, timeout) => {
      if (!path.startsWith('/v1/assistant-computers')) return method === 'GET' ? { generation: 1, state: 'ready' } : { ok: true, result: {} };
      const res = await origCall(method, path, input, timeout);
      if (method === 'PUT' && path !== '/v1/assistant-computers/settings' && res?.state === 'queued') queued++;
      return res;
    },
  };
  const f = await channelFixture(t, store => ({ engine: new TaskEngine(store, manager), assistantHomes: assistant.homes }));
  await repositoryAssistant(f);
  const chat = await boundGroup(f), own = await privateChat(f);
  const service = f.service.management.service.assistants;
  await until(() => service.reconciled);
  await service.saveSettings({ max_containers: 1 });
  const timer = async target => (await f.admin('/api/channels/chats/' + target.id + '/schedules', 'POST', { name: '电脑巡检', prompt: '在电脑上检查环境。', timezone: 'Asia/Shanghai', cron: '0 9 * * *' })).value.schedule;
  const runQueued = async (target, label, kind) => {
    const holder = service.turn({
      owner: { kind: 'person', subject: 'busy-holder-' + kind, tenant: '' }, turn: 'holder-' + kind,
      fence: () => 'e'.repeat(64), check: () => {}, facts: () => ({ repositories: ['101'] }), commands: () => true, eligible: () => {},
    });
    t.after(async () => { await holder.close().catch(() => {}); });
    await holder.execute('run_command', { command: 'true' });
    const queuedBefore = queued;
    const sentBefore = f.wire.sent.filter(s => s.receive_id === target.chat_id).length;
    scriptedModel(f, [['run_command', { command: 'printf ok-' + kind }], done => `${label}：执行完成（${done[0].output}）`]);
    const schedule = await timer(target);
    assert.equal((await f.admin('/api/channels/schedules/' + schedule.id + '/run', 'POST', {})).status, 201);
    await until(() => queued > queuedBefore, Boolean, 15000);
    await holder.close();
    const done = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', schedule.id)), r => r && r.state !== 'running', 15000);
    assert.equal(done.state, 'completed', done.error);
    await until(() => f.wire.sent.filter(s => s.receive_id === target.chat_id).length > sentBefore, Boolean, 15000);
    await f.service.tick();
    const delivered = f.wire.sent.filter(s => s.receive_id === target.chat_id).slice(sentBefore).map(s => JSON.stringify(s.content));
    assert.equal(delivered.length, 1, `${kind} timer must send only the single final message even after computer queuing`);
    assert.match(delivered[0], new RegExp(`${label}：执行完成（ok-${kind}）`));
    assert.doesNotMatch(delivered[0], /助手电脑繁忙|正在排队|正在被你的另一个会话使用/);
    if (kind === 'group') {
      assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turn_messages WHERE turn_id=?', done.turn_id)).n, 0);
    } else {
      assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM management_events WHERE message_id=? AND type='message'", done.message_id).n, 0);
    }
  };
  await runQueued(chat, '群', 'group');
  await runQueued(own, '私聊', 'personal');
});

test('assistant turns and own tasks have no step limit: a long group answer, a long console answer and a long own task complete (#435)', async t => {
  const f = await group(t), { h } = f;
  const steps = n => Array.from({ length: n }, () => ['list_projects', {}]);
  scriptedModel(f, [...steps(20), '查了 20 次，完成。']);
  assert.equal((await inbox(f, await post(h, f.id, inGroup('反复查一查', 'ou_bob')))).state, 'completed');
  await until(() => position(f, '查了 20 次，完成') >= 0);
  // The management assistant: twenty steps in one answer, and an own task of twelve steps continued past its twentieth round.
  const query = ['management_query', { operation: 'list_projects', target: {}, arguments: {} }];
  scriptedModel(f, [...Array.from({ length: 20 }, () => query), '二十步后完成。']);
  assert.equal((await web(f, '查二十次')).history.events.find(e => e.type === 'reply').data.text, '二十步后完成。');
  let main;
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (body.messages[0].content.includes('one of your own independent tasks')) {
      assert.ok(!body.tools.some(tool => tool.function.name === 'send_message'), 'an own task does not address people');
      return seen.length < 12 ? call(res, query[0], query[1], 'own-' + seen.length) : say(res, '独立任务查了 12 次。');
    }
    return main(body, res, seen);
  };
  main = (_, res, seen) => !seen.length ? call(res, 'start_own_task', { title: '长任务', instruction: '查 12 次' }) : say(res, '结论：' + seen[0].conclusion);
  const first = await web(f, '开一个长的独立任务');
  assert.match(first.history.events.find(e => e.type === 'reply').data.text, /独立任务查了 12 次/);
  const own = copyGet(h.store, 'SELECT * FROM service_role_own_tasks');
  await seed(h.store, 'UPDATE service_role_own_tasks SET rounds=20 WHERE id=?', own.id);
  main = (_, res, seen) => !seen.length ? call(res, 'continue_own_task', { task_id: own.id, instruction: '再查一轮' }) : say(res, '第 21 轮：' + (seen[0].conclusion ?? seen[0].error));
  const conversation = first.conversation, message = (await f.admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'web-continue', content: '继续' })).value;
  const continued = await completedHistory(f, conversation, message);
  assert.match(continued.events.filter(e => e.type === 'reply').at(-1).data.text, /第 21 轮：独立任务查了 12 次/);
  assert.equal(copyGet(h.store, 'SELECT rounds FROM service_role_own_tasks WHERE id=?', own.id).rounds, 21);
});

test('concurrent send_message calls in one group turn step serialize without PK collisions and return stage_message_limit above quota (#453)', async t => {
  const f = await group(t), { h, chat } = f;
  await seed(h.store, 'UPDATE channel_service_bindings SET harness=? WHERE chat_id=?', parallelHarness, chat.id);

  // Inject staggered async delays on stage queueing so any missing lock/queue deterministically collides.
  const origRun = f.service.serviceSessions.run.bind(f.service.serviceSessions);
  f.service.serviceSessions.run = turn => origRun({
    ...turn,
    ...(turn.stage ? {
      stage: async m => {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, (12 - m.sequence) * 2)));
        return turn.stage(m);
      },
    } : {}),
  });

  const totalCalls = stageMessageLimit + 2;
  const label = i => `并发群进展 #${String(i + 1).padStart(2, '0')}`;
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (!seen.length) {
      return reply(res, {
        role: 'assistant',
        content: null,
        tool_calls: Array.from({ length: totalCalls }, (_, i) => ({
          id: `parallel-group-${i + 1}`,
          type: 'function',
          function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'feishu/send_message', arguments: { text: label(i) } }) },
        })),
      });
    }
    return say(res, `群并发收尾：成功 ${seen.filter(r => r.sent).length} 条，限流 ${seen.filter(r => r.error === 'stage_message_limit').length} 条。`);
  };

  const receipt = await post(h, f.id, inGroup('并发发多条阶段消息', 'ou_bob'));
  const doneInbox = await inbox(f, receipt);
  assert.equal(doneInbox.state, 'completed', doneInbox.error);
  await until(() => position(f, '群并发收尾：成功 10 条，限流 2 条') >= 0);

  const results = observations(f.requests.at(-1));
  assert.equal(results.length, totalCalls);
  const succeeded = results.map((r, i) => ({ ...r, text: label(i) })).filter(r => r.sent === true);
  const refused = results.map((r, i) => ({ ...r, text: label(i) })).filter(r => r.error === 'stage_message_limit');
  assert.equal(succeeded.length, stageMessageLimit);
  assert.equal(refused.length, totalCalls - stageMessageLimit);
  const bySeq = [...succeeded].sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(
    bySeq.map(r => [r.sent, r.sequence, r.remaining]),
    Array.from({ length: stageMessageLimit }, (_, i) => [true, i + 1, stageMessageLimit - 1 - i]),
  );
  for (const overflow of refused) {
    assert.deepEqual([overflow.error, overflow.sent, overflow.sent_count, overflow.remaining], ['stage_message_limit', false, stageMessageLimit, 0]);
  }

  const turn = await channelGet(h.store, 'SELECT * FROM channel_service_turns WHERE source_message=?', receipt.value.operation_id);
  assert.equal(turn.state, 'completed');
  assert.equal(turn.error, null);
  const stored = await f.service.serviceSessions.messages(turn.id);
  assert.deepEqual(
    stored.map(m => [m.sequence, m.text]),
    bySeq.map(r => [r.sequence, r.text]),
  );
  const outboxStages = await channelAll(h.store, "SELECT idempotency_key FROM channel_outbox WHERE source_event=? AND idempotency_key LIKE '%:stage:%'", receipt.value.operation_id);
  assert.deepEqual(
    outboxStages.map(r => r.idempotency_key).sort((a, b) => Number(a.split(':').at(-1)) - Number(b.split(':').at(-1))),
    Array.from({ length: stageMessageLimit }, (_, i) => `${receipt.value.operation_id}:stage:${i + 1}`),
  );
  for (const overflow of refused) {
    assert.equal(position(f, overflow.text), -1);
  }
});

test('concurrent send_message calls in one management turn step serialize cleanly in both Feishu private chat and web console (#453)', async t => {
  const f = await channelFixture(t), { h } = f;
  await seed(h.store, "UPDATE service_roles SET harness=? WHERE id='management-assistant'", parallelHarness);

  const origStageMessage = f.service.management.stageMessage;
  f.service.management.stageMessage = async (actor, conversation, input, message, text, sequence, replyTarget) => {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, (12 - sequence) * 2)));
    return origStageMessage(actor, conversation, input, message, text, sequence, replyTarget);
  };

  const totalCalls = stageMessageLimit + 2;
  const msgLabel = (prefix, i) => `${prefix}进展 #${String(i + 1).padStart(2, '0')}`;
  const parallelResponder = prefix => async (body, res) => {
    const seen = observations(body);
    if (!seen.length) {
      return reply(res, {
        role: 'assistant',
        content: null,
        tool_calls: Array.from({ length: totalCalls }, (_, i) => ({
          id: `parallel-mgmt-${prefix}-${i + 1}`,
          type: 'function',
          function: { name: 'send_message', arguments: JSON.stringify({ text: msgLabel(prefix, i) }) },
        })),
      });
    }
    return say(res, `${prefix}收尾：成功 ${seen.filter(r => r.sent).length} 条，限流 ${seen.filter(r => r.error === 'stage_message_limit').length} 条。`);
  };

  // 1. Feishu private chat: all 10 staged messages get distinct :stage:1..10 outbox keys without collision or limit bypass.
  f.modelState.respond = parallelResponder('私聊并发');
  const dmReceipt = await post(h, f.id, envelope('私聊并发阶段消息测试'));
  const dmDone = await finished(h, dmReceipt.value.operation_id);
  assert.equal(dmDone.state, 'completed', dmDone.error);
  await until(() => position(f, '私聊并发收尾：成功 10 条，限流 2 条') >= 0);

  const dmResults = observations(f.requests.at(-1));
  assert.equal(dmResults.length, totalCalls);
  const dmSucceeded = dmResults.map((r, i) => ({ ...r, text: msgLabel('私聊并发', i) })).filter(r => r.sent === true);
  const dmRefused = dmResults.map((r, i) => ({ ...r, text: msgLabel('私聊并发', i) })).filter(r => r.error === 'stage_message_limit');
  assert.equal(dmSucceeded.length, stageMessageLimit);
  assert.equal(dmRefused.length, totalCalls - stageMessageLimit);
  const dmBySeq = [...dmSucceeded].sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(
    dmBySeq.map(r => [r.sent, r.sequence, r.remaining]),
    Array.from({ length: stageMessageLimit }, (_, i) => [true, i + 1, stageMessageLimit - 1 - i]),
  );
  for (const overflow of dmRefused) {
    assert.deepEqual([overflow.error, overflow.sent, overflow.sent_count, overflow.remaining], ['stage_message_limit', false, stageMessageLimit, 0]);
  }
  const dmEvents = copyAll(h.store, "SELECT data FROM management_events WHERE message_id=? AND type='message' ORDER BY sequence", dmDone.message_id).map(e => JSON.parse(e.data));
  assert.deepEqual(
    dmEvents.map(e => [e.sequence, e.remaining, e.text]),
    dmBySeq.map(r => [r.sequence, r.remaining, r.text]),
  );
  const dmOutboxStages = await channelAll(h.store, "SELECT idempotency_key FROM channel_outbox WHERE source_event=? AND idempotency_key LIKE '%:stage:%'", dmReceipt.value.operation_id);
  assert.deepEqual(
    dmOutboxStages.map(r => r.idempotency_key).sort((a, b) => Number(a.split(':').at(-1)) - Number(b.split(':').at(-1))),
    Array.from({ length: stageMessageLimit }, (_, i) => `${dmReceipt.value.operation_id}:stage:${i + 1}`),
  );
  for (const overflow of dmRefused) {
    assert.equal(position(f, overflow.text), -1);
  }

  // 2. Web console conversation: exact sequence 1..10 in management_events, 11..12 refused with stage_message_limit.
  f.modelState.respond = parallelResponder('控制台并发');
  const { history } = await web(f, '控制台并发阶段消息测试');
  const webResults = observations(f.requests.at(-1));
  const webSucceeded = webResults.map((r, i) => ({ ...r, text: msgLabel('控制台并发', i) })).filter(r => r.sent === true);
  const webRefused = webResults.map((r, i) => ({ ...r, text: msgLabel('控制台并发', i) })).filter(r => r.error === 'stage_message_limit');
  assert.equal(webSucceeded.length, stageMessageLimit);
  assert.equal(webRefused.length, totalCalls - stageMessageLimit);
  const webBySeq = [...webSucceeded].sort((a, b) => a.sequence - b.sequence);
  const webMessages = history.events.filter(e => e.type === 'message');
  assert.deepEqual(
    webMessages.map(e => [e.data.sequence, e.data.remaining, e.data.text]),
    webBySeq.map(r => [r.sequence, r.remaining, r.text]),
  );
  assert.equal(history.events.find(e => e.type === 'reply').data.text, '控制台并发收尾：成功 10 条，限流 2 条。');
});
