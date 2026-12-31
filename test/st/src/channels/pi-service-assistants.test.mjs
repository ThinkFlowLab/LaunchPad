import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { channelFixture, repositoryAssistant, boundGroup, privateChat, envelope, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { emitReviewPublishedChannelEvent } from '../../../../dist/channels/event-ingest.js';
// The management assistant and group assistants on Pi (#1253) work their turns as the native loop does: the console shows
// the answer as it is written, the group's context is the native one, merged messages join the turn and stay_silent ends it.
const piSkip = !existsSync('runner/node_modules/@earendil-works/pi-coding-agent/package.json') && process.env.BOT_REQUIRE_PI !== '1'
  ? 'Pi SDK not installed: npm ci --prefix runner --omit=dev --ignore-scripts' : false;
const answer = (res, message) => replyChatCompletion(res, message, { stream: true, usage: { prompt_tokens: 12, completion_tokens: 4 } });
const say = (res, content) => answer(res, { role: 'assistant', content });
const call = (res, name, args = {}) => answer(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
async function stream(res, parts) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const content of parts) { res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`); await new Promise(r => setTimeout(r, 60)); }
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
const text = m => typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p.text ?? '').join('');
const users = body => body.messages.filter(m => m.role === 'user').map(text);
const toolResults = body => body.messages.filter(m => m.role === 'tool').map(text);
const sent = f => f.wire.sent.map(s => JSON.stringify(s.content));
const row = async (f, receipt) => (await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id));
const done = (f, receipt) => until(() => row(f, receipt), r => ['completed', 'failed'].includes(r?.state), 60000);
const ambient = (content, actor = 'ou_bob') => { const message = inGroup(content, actor); message.event.message.mentions = []; return message; };
// A management message once it has ended; a Pi turn first starts its session on the computer.
const settled = (f, conversation, message) => until(async () => (await f.admin('/api/management/conversations/' + conversation + '/events')).value,
  value => value.messages?.some(m => m.id === message && !['pending', 'running'].includes(m.state)), 60000);
// Create gates before the fixture: t.after hooks run in the order they were added, so a release then runs before the
// fixture's teardown, which would otherwise wait forever for the work a held gate blocks after a failed assertion.
function gate(t) { let release; const wait = new Promise(r => { release = r; }); t.after(() => release()); return { wait, release }; }

// Each conversation owner's computer is a workspace of a local project computer running this checkout's runner and Pi SDK.
// f.computerCalls records when a turn starts taking its computer early (#1254) and when its Pi session takes it. With
// `commands`, the assistant offers its computer tools, so its Pi session runs native commands in that workspace.
function piComputers(t, f, { commands = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-assistants-')), manager = new LocalManager('101', root), store = f.h.store;
  t.after(async () => { await manager.recover(); rmSync(root, { recursive: true, force: true }); });
  f.computerCalls = [];
  const computer = () => ({ egress: true, async close() {}, async execute() { return { error: 'computer_not_configured' }; }, warm() { f.computerCalls.push('warm'); },
    async sessionWorkspace(task, workspaceId, redactor, log) {
      f.computerCalls.push('session');
      const workspace = new Workspace(store, manager, { ...task, repository_id: '101', workspace_id: workspaceId, generation: 1 }, redactor, async () => {}, log, 'service_role_operations');
      await workspace.call('init', { type: 'workspace_init' }); return workspace;
    } });
  f.service.management.service.assistants = { turn: computer, available: () => commands, resolve() {}, start() {}, async close() {} };
  return manager.call('PUT', '/v1/projects/101');
}
async function piManagement(t, f, options) {
  await piComputers(t, f, options);
  const role = (await f.admin('/api/service-roles')).value.service_roles.find(r => r.id === 'management-assistant');
  assert.equal((await f.admin('/api/service-roles/management-assistant', 'PATCH', { expected_revision: role.revision, harness: 'pi' })).status, 200);
}
async function piGroup(t, options) {
  const f = await channelFixture(t); await repositoryAssistant(f); f.chat = await boundGroup(f); await piComputers(t, f, options);
  const binding = (await f.service.serviceBindings.get(f.chat.id));
  const saved = await f.admin(`/api/channels/chats/${f.chat.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] }, participation: 'all', harness: 'pi', enabled: true, expected_revision: binding.revision });
  assert.equal(saved.status, 200); assert.equal((await f.service.serviceBindings.get(f.chat.id)).harness, 'pi');
  return f;
}

test('the console shows a Pi management turn\'s answer as it is written, after its tool steps (#1253)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await channelFixture(t); await piManagement(t, f); const bodies = [];
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    if (bodies.length === 1) return call(res, 'management_query', { operation: 'get_task', target: { project_id: '101', task_id: 'blocked' }, arguments: {} });
    return stream(res, ['任务在等待', '项目电脑。']);
  };
  const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const message = (await f.admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'pi-console', content: '那个任务怎么了？' })).value;
  const events = (await settled(f, conversation, message.id)).events.filter(e => e.message_id === message.id);
  assert.deepEqual(events.filter(e => e.type === 'error'), []);
  // The context is the native one, and the answer is text: no finish tool.
  assert.equal(JSON.parse(users(bodies[0])[0]).request, '那个任务怎么了？');
  assert.ok(!bodies[0].tools.some(tool => tool.function.name === 'finish'));
  const types = events.map(e => e.type), deltas = events.filter(e => e.type === 'text');
  assert.ok(deltas.length >= 2 && deltas.every(e => e.data.provisional === true));
  assert.equal(deltas.map(e => e.data.delta).join(''), '任务在等待项目电脑。');
  assert.ok(types.indexOf('tool_result') < types.indexOf('text') && types.lastIndexOf('text') < types.indexOf('reply'));
  assert.equal(events.find(e => e.type === 'reply').data.text, '任务在等待项目电脑。');
  // The computer is taken as the turn starts, before the request is put together and the session needs it (#1254).
  assert.deepEqual(f.computerCalls, ['warm', 'session']);
});

// The page shows what a Pi turn does on its computer (#1296): each native command and model step, bounded and redacted.
test('a Pi management turn records its native commands as bounded, redacted steps in order; its answer is unchanged (#1296)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await channelFixture(t); await piManagement(t, f, { commands: true }); const bodies = [];
  const token = 'ghp_' + 'A'.repeat(36);
  const command = `echo ${token} build ok; API_TOKEN=s3cr3t-value-0001 true --password=pa55word-0001 -u admin:pa55word-0002; exit 3\necho never-shown-second-line`;
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    if (bodies.length === 1) return call(res, 'bash', { command });
    return stream(res, ['命令以退出码 3 结束', '。']);
  };
  const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const message = (await f.admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'pi-native', content: '跑一下构建' })).value;
  const events = (await settled(f, conversation, message.id)).events.filter(e => e.message_id === message.id);
  assert.deepEqual(events.filter(e => e.type === 'error'), []);
  assert.ok(bodies[0].tools.some(tool => tool.function.name === 'bash'), 'the session runs commands natively');
  assert.match(toolResults(bodies[1]).join('\n'), /Command exited with code 3/);
  // In order: the model step, the command as it starts and as it ends, the next step, then the answer as it was written.
  const steps = events.filter(e => e.data.native || e.type === 'model_start').map(e => [e.type, e.data.name ?? e.data.turn]);
  assert.deepEqual(steps, [['model_start', 0], ['tool_call', 'bash'], ['tool_result', 'bash'], ['model_start', 1]]);
  const started = events.find(e => e.type === 'tool_call' && e.data.native), ended = events.find(e => e.type === 'tool_result' && e.data.native);
  assert.equal(started.data.preview, 'echo [REDACTED] build ok; API_TOKEN=[REDACTED] true --password=[REDACTED] -u [REDACTED]; exit 3 …');
  assert.equal(ended.data.call_id, started.data.call_id);
  assert.equal(ended.data.result.state, 'failed'); assert.equal(ended.data.result.exit_code, 3);
  assert.ok(Number.isFinite(ended.data.result.duration_ms));
  assert.match(ended.data.result.tail, /^\[REDACTED\] build ok\n/); assert.match(ended.data.result.tail, /Command exited with code 3$/);
  // Payloads are small, and no credential of the command reaches the conversation.
  for (const event of events.filter(e => e.data.native)) assert.ok(JSON.stringify(event.data).length < 1024, JSON.stringify(event.data));
  const stored = JSON.stringify(copyAll(f.h.store, 'SELECT data FROM management_events WHERE message_id=?', message.id));
  for (const secret of [token, 's3cr3t-value-0001', 'pa55word-0001', 'pa55word-0002', 'never-shown-second-line']) assert.ok(!stored.includes(secret), secret);
  const types = events.map(e => e.type);
  assert.ok(types.lastIndexOf('model_start') < types.indexOf('text') && types.lastIndexOf('text') < types.indexOf('reply'));
  assert.equal(events.find(e => e.type === 'reply').data.text, '命令以退出码 3 结束。');
  // Once the turn has ended nothing more is recorded for it.
  const count = () => copyGet(f.h.store, 'SELECT count(*) n FROM management_events WHERE message_id=?', message.id).n, before = count();
  const late = f.service.management.piSteps(message.id);
  late.record({ kind: 'model_step', step: 3 }); late.record({ kind: 'tool_started', call_id: 'late', name: 'bash', preview: 'echo late' }); late.close();
  assert.equal(count(), before);
});

test('a stopped Pi management turn records no more progress, though its command still runs (#1296)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await channelFixture(t); await piManagement(t, f, { commands: true }); let requests = 0;
  f.modelState.respond = async (body, res) => { requests++; return requests === 1 ? call(res, 'bash', { command: 'sleep 2; echo finished-after-stop' }) : say(res, '不该出现'); };
  const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const message = (await f.admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'pi-stop', content: '等一会儿' })).value;
  const running = () => copyGet(f.h.store, "SELECT 1 FROM management_events WHERE message_id=? AND type='tool_call' AND json_extract(data,'$.native')", message.id);
  await until(running, Boolean, 60000);
  assert.equal((await f.admin('/api/management/conversations/' + conversation + '/messages/' + message.id + '/stop', 'POST', {})).value.state, 'stopped');
  const stoppedAt = copyGet(f.h.store, "SELECT sequence FROM management_events WHERE message_id=? AND type='stopped'", message.id).sequence;
  // The command ends on the computer after the stop: its end, and anything after it, is not recorded.
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.deepEqual(copyAll(f.h.store, 'SELECT type FROM management_events WHERE message_id=? AND sequence>?', message.id, stoppedAt), []);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM management_events WHERE message_id=? AND type='tool_result'", message.id).n, 0);
  assert.equal(requests, 1);
});

test('a Pi group turn lists its native commands and model steps among its steps, by name only (#1296)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await piGroup(t, { commands: true }), bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return bodies.length === 1 ? call(res, 'bash', { command: 'echo group-output GH_TOKEN=s3cr3t-group' }) : say(res, '电脑上看过了。'); };
  const asked = await post(f.h, f.id, inGroup('帮我在电脑上看一下'));
  assert.equal((await done(f, asked)).state, 'completed');
  assert.ok(bodies[0].tools.some(tool => tool.function.name === 'bash'));
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns'));
  assert.deepEqual((await channelAll(f.h.store, "SELECT type,name FROM channel_service_events WHERE turn_id=? AND type IN ('model_start','tool_call','tool_result','tool_error') ORDER BY sequence", turn.id))
    .map(e => [e.type, e.name]), [['model_start', ''], ['tool_call', 'bash'], ['tool_result', 'bash'], ['model_start', '']]);
  await until(() => sent(f).some(s => s.includes('电脑上看过了')));
});

// Pi's provider may hand out one call id per tool name ('call-' + name in this fixture), so two calls of one tool in the
// same turn would share it; the turn must give each invocation its own identity (#1313).
test('two Pi calls of one tool keep identities of their own, not the provider id both were given (#1313)', { skip: piSkip, timeout: 240000 }, async t => {
  const f = await piGroup(t, { commands: true }), bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return bodies.length <= 2 ? call(res, 'bash', { command: `echo run-${bodies.length}` }) : say(res, '两次都跑完了。'); };
  const asked = await post(f.h, f.id, inGroup('在电脑上跑两次'));
  assert.equal((await until(() => row(f, asked), r => ['completed', 'failed'].includes(r?.state), 180000)).state, 'completed');
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns'));
  const calls = (await channelAll(f.h.store, "SELECT call_id,started_at FROM channel_service_events WHERE turn_id=? AND type='tool_call' ORDER BY sequence", turn.id));
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.call_id && c.started_at !== null));
  assert.notEqual(calls[0].call_id, calls[1].call_id, 'one provider id for two invocations must not become one identity');
  const view = (await f.admin(`/api/channels/chats/${f.chat.id}/turns/${turn.id}`)).value.events.filter(e => e.type === 'tool_call');
  assert.deepEqual(view.map(e => e.call_id), calls.map(c => c.call_id));
  assert.ok(view.every(e => Number.isInteger(e.duration_ms) && e.duration_ms >= 0), 'each call measures its own window');
});

test('a Pi group turn starts from the native context and ends silently through stay_silent (#1253, #489)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await piGroup(t), bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return call(res, 'stay_silent', { reason: '群友在闲聊午饭' }); };
  const lunch = await post(f.h, f.id, ambient('大家中午吃什么？'));
  assert.equal((await done(f, lunch)).state, 'completed');
  assert.equal(bodies.length, 1);
  const seed = JSON.parse(users(bodies[0])[0]);
  assert.match(seed.request, /大家中午吃什么？/); assert.equal(seed.context.bot_identity.open_id, 'ou_bot');
  assert.equal(seed.context.current_message.is_direct_mention, false); assert.ok(Array.isArray(seed.context.recent_messages));
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_outbox WHERE source_event=?', lunch.value.operation_id)).n, 0);
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns'));
  assert.deepEqual((await channelAll(f.h.store, 'SELECT type,name FROM channel_service_events WHERE turn_id=? AND type LIKE ?', turn.id, 'tool_%')).map(e => [e.type, e.name]),
    [['tool_call', 'stay_silent'], ['tool_result', 'stay_silent']]);
  const view = (await f.admin(`/api/channels/chats/${f.chat.id}/timeline`)).value.conversation.turns[0];
  assert.equal(view.reply, ''); assert.equal(view.silent, true); assert.equal(view.silent_reason, '群友在闲聊午饭');
  assert.deepEqual(f.computerCalls, ['warm', 'session'], 'the group computer is taken as the turn starts (#1254)');
});

test('a mention merged into a Pi group turn joins after the tool batch, refuses stay_silent and is answered (#1253, #458)', { skip: piSkip, timeout: 120000 }, async t => {
  const held = gate(t), f = await piGroup(t), bodies = []; let executing = false;
  f.service.serviceSessions.own.invoke = async () => { executing = true; await held.wait; return { conclusion: '没有相关内容' }; };
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    if (bodies.length === 1) return call(res, 'platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: { title: '群聊', instruction: '看看群里在聊什么' } });
    if (bodies.length === 2) return call(res, 'stay_silent', {});
    return say(res, '王成照：最近一次失败是 lint。');
  };
  const chat = await post(f.h, f.id, ambient('今天天气怎么样'));
  await until(async () => executing || (await channelGet(f.h.store, "SELECT state,error FROM channel_service_turns WHERE state<>'running'")), undefined, 60000);
  assert.ok(executing, JSON.stringify((await channelAll(f.h.store, 'SELECT state,error,error_detail FROM channel_service_turns'))));
  const mention = await post(f.h, f.id, inGroup('最近一次失败是什么？', 'ou_alice')); assert.equal((await row(f, mention)).state, 'merged');
  held.release(); await done(f, chat); await done(f, mention);
  assert.equal(bodies.length, 3);
  assert.match(users(bodies[1]).at(-1), /incoming_during_turn/); assert.match(users(bodies[1]).at(-1), /最近一次失败是什么/);
  assert.match(toolResults(bodies[2]).at(-1), /reply_required/);
  const delivered = await until(() => sent(f).find(s => s.includes('最近一次失败是 lint')));
  assert.ok(delivered);
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns ORDER BY created_at LIMIT 1'));
  assert.deepEqual((await channelAll(f.h.store, 'SELECT type,name FROM channel_service_events WHERE turn_id=? AND type LIKE ?', turn.id, 'tool_%')).map(e => [e.type, e.name]),
    [['tool_call', 'platform_call:own_tasks/start'], ['tool_result', 'platform_call:own_tasks/start'], ['tool_call', 'stay_silent'], ['tool_error', 'stay_silent']]);
  const view = (await f.admin(`/api/channels/chats/${f.chat.id}/timeline`)).value.conversation.turns[0];
  assert.equal(view.silent, undefined); assert.match(view.reply, /最近一次失败是 lint/);
});

test('an edit during a Pi private chat turn starts it again from the current source; the late answer is never sent (#1253)', { skip: piSkip, timeout: 120000 }, async t => {
  const waiting = gate(t), release = gate(t), f = await channelFixture(t);
  await piManagement(t, f);
  const early = '引用 old-source-unique 的早期回答'; let calls = 0, last;
  f.modelState.respond = async (body, res) => {
    calls++;
    if (calls === 1) return say(res, early);
    if (calls === 2) { waiting.release(); await release.wait; return say(res, '依赖旧正文的迟到回答'); }
    last = body; return say(res, '基于当前原文完成');
  };
  const send = content => post(f.h, f.id, envelope(content));
  const first = await send('old-source-unique'); assert.equal((await done(f, first)).state, 'completed');
  const event = f.service.turnMessages.event((await row(f, first)));
  await until(() => sent(f).some(s => s.includes('old-source-unique')));
  const next = await send('现在继续'); await waiting.wait;
  await f.service.ledger.accept({ ...event, content: 'new-source-unique', raw_content: JSON.stringify({ text: 'new-source-unique' }), updated_at: Date.now() + 1 });
  release.release(); assert.equal((await done(f, next)).state, 'completed');
  assert.equal(calls, 3);
  const seen = JSON.stringify(last);
  assert.ok(!seen.includes('依赖旧正文的迟到回答')); assert.match(seen, /new-source-unique/); assert.match(seen, /edited/);
  assert.ok(!seen.includes('old-source-unique'), seen);
  await until(() => sent(f).some(s => s.includes('基于当前原文完成')));
  assert.ok(!sent(f).some(s => s.includes('依赖旧正文的迟到回答')));
});

test('Pi group session feeds incrementally, survives roster changes and live edits via steer without resetting, falls back to cold start when .jsonl is missing, and resets on cleanup (#1508)', { skip: piSkip, timeout: 240000 }, async t => {
  const f = await piGroup(t);
  const bodies = [];
  const latestSessionState = () => {
    const rows = copyAll(f.h.store, 'SELECT id,state FROM service_harness_sessions ORDER BY updated_at DESC');
    return rows.length ? { id: rows[0].id, state: JSON.parse(rows[0].state) } : null;
  };
  let turnPhase = 1;
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    if (turnPhase === 1) return say(res, '收到第一轮问题。');
    if (turnPhase === 2) return say(res, '收到第二轮增量提问。');
    if (turnPhase === 3) {
      turnPhase = 3.5;
      return call(res, 'list_projects', {});
    }
    if (turnPhase === 3.5) {
      return say(res, '已根据增量编辑更新回答。');
    }
    if (turnPhase === 4) return say(res, '会话重建完成。');
    return say(res, '清理后新会话已建立。');
  };

  // Turn 1: cold start
  const first = await post(f.h, f.id, inGroup('第一轮唯一上下文 first-turn-token'));
  assert.equal((await done(f, first)).state, 'completed');
  const firstPrompt = JSON.parse(users(bodies[0])[0]);
  assert.equal(firstPrompt.session_mode, 'cold_start');
  assert.ok(Array.isArray(firstPrompt.context.recent_messages));
  const s1 = latestSessionState();
  assert.ok(s1?.state?.sessionId && s1?.state?.transcript && s1?.state?.cursor?.last_message_id);
  const firstEvent = f.service.turnMessages.event((await row(f, first)));
  const fence1 = (await f.service.serviceBindings.fence(f.chat.id));
  const seal = f.h.store.secrets.seal({ title: 'Keep across roster', summary: 'Should survive roster change', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: [firstEvent.message_id] }, 'channel-topic-summary:' + f.chat.id + ':ts-keep');
  await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('ts-keep',?,'w-keep',?,'2026-06-01',1,2,'m0','m0',1,2,'m0','m0',1,0,1,1,?)`, f.chat.id, fence1, seal);

  // Roster change must NOT clear Pi session or topic summaries.
  const roster = await post(f.h, f.id, { header: { ...envelope().header, event_type: 'im.chat.member.user.added_v1' }, event: { chat_id: 'oc_group' } });
  assert.equal(roster.status, 200);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', f.chat.id)).n, 1);

  // Turn 2: warm incremental resume on the SAME Pi sessionId
  turnPhase = 2;
  const second = await post(f.h, f.id, inGroup('第二轮增量提问 second-turn-token'));
  assert.equal((await done(f, second)).state, 'completed');
  const s2 = latestSessionState();
  assert.equal(s2.state.sessionId, s1.state.sessionId, 'roster change and warm follow-up must keep the same Pi session');
  const secondNewUserMsg = JSON.parse(users(bodies[1]).at(-1));
  assert.equal(secondNewUserMsg.session_mode, 'incremental');
  assert.equal(secondNewUserMsg.context.recent_messages, undefined, 'incremental turn must not resend full recent_messages');
  assert.ok(Array.isArray(secondNewUserMsg.context.new_messages));
  assert.ok(!secondNewUserMsg.context.new_messages.some(m => m.message_id === firstEvent.message_id), 'already-consumed message must not be re-fed');
  assert.ok(secondNewUserMsg.context.new_messages.some(m => m.content.includes('second-turn-token')));

  // Turn 3: edit earlier message during a tool call -> injected via steer without resetting Pi session
  turnPhase = 3;
  const origQuery = f.service.serviceBindings.reach.bind(f.service.serviceBindings);
  let intercepted = false;
  // The edit lands through the ledger's own transaction; the tool call it races with reads the chat after it commits.
  let edited = Promise.resolve();
  f.service.serviceBindings.reach = (...args) => {
    const out = origQuery(...args);
    if (!intercepted && turnPhase === 3.5) {
      intercepted = true;
      edited = f.service.ledger.accept({ ...firstEvent, content: 'edited-first-msg-live', raw_content: JSON.stringify({ text: 'edited-first-msg-live' }), updated_at: Date.now() + 5 });
    }
    return out;
  };
  const third = await post(f.h, f.id, inGroup('第三轮执行工具并观察编辑'));
  assert.equal((await done(f, third)).state, 'completed');
  await edited;
  f.service.serviceBindings.reach = origQuery;
  const s3 = latestSessionState();
  assert.equal(s3.state.sessionId, s1.state.sessionId, 'live edit during group turn must NOT wipe or restart Pi session');
  const steeredUsers = users(bodies.at(-1));
  assert.ok(steeredUsers.some(u => u.includes('source_updates_during_turn') && u.includes('edited-first-msg-live')), 'live edit must be steered into the running Pi session');

  // Turn 4: delete .jsonl on disk -> runner falls back to cold_start via boundary('start')
  assert.ok(existsSync(s3.state.transcript), 'Pi session transcript should exist on disk');
  rmSync(s3.state.transcript, { force: true });
  turnPhase = 4;
  const fourth = await post(f.h, f.id, inGroup('第四轮验证缺失文件冷启动回退'));
  assert.equal((await done(f, fourth)).state, 'completed');
  const s4 = latestSessionState();
  assert.notEqual(s4.state.sessionId, s1.state.sessionId, 'missing .jsonl starts a new Pi session');
  const coldFallbackPrompt = JSON.parse(users(bodies.at(-1))[0]);
  assert.equal(coldFallbackPrompt.session_mode, 'cold_start');
  assert.equal(coldFallbackPrompt.session_recovery, 'rebuilt_from_task_records');
  assert.ok(Array.isArray(coldFallbackPrompt.context.recent_messages));
  assert.ok(coldFallbackPrompt.context.topic_summaries_index?.some(item => item.title === 'Keep across roster'));

  // Hard boundary: admin cleanup rotates fence, purges topic summaries, and forces a fresh Pi session
  // Delivering an answer records the sent message in the ledger, which moves the chat's revision: read it once the fourth
  // answer is out.
  await until(async () => (await channelAll(f.h.store, 'SELECT state FROM channel_outbox WHERE source_event=?', fourth.value.operation_id)),
    rows => rows.length > 0 && rows.every(r => r.state === 'sent'), 60000);
  const chatRev = Number((await f.h.store.pg.sql`SELECT revision FROM channel_chats WHERE id=${f.chat.id}`)[0].revision);
  await f.service.ledger.cleanup(f.chat.id, Date.now() - 10, chatRev);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', f.chat.id)).n, 0);
  await new Promise(r => setTimeout(r, 15));
  turnPhase = 5;
  const fifth = await post(f.h, f.id, inGroup('第五轮清理后新会话'));
  assert.equal((await done(f, fifth)).state, 'completed');
  const s5 = latestSessionState();
  assert.notEqual(s5.id, s4.id, 'cleanup must rotate binding key and Pi session');
  assert.notEqual(s5.state.sessionId, s4.state.sessionId);
});

test('a maintenance-paused Pi group turn resumed after an earlier message is edited still delivers source_updates_during_turn (#1508)', { skip: piSkip, timeout: 180000 }, async t => {
  const { safeShutdown, maintenanceResumeMessage } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await piGroup(t);
  const bodies = [];
  const latestSessionState = () => {
    const rows = copyAll(f.h.store, 'SELECT id,state FROM service_harness_sessions ORDER BY updated_at DESC');
    return rows.length ? { id: rows[0].id, state: JSON.parse(rows[0].state) } : null;
  };
  let phase = 1, armPause = false;
  const origReach = f.service.serviceBindings.reach.bind(f.service.serviceBindings);
  f.service.serviceBindings.reach = (...args) => {
    const out = origReach(...args);
    if (armPause) {
      armPause = false;
      safeShutdown.begin({ waitMs: 60_000, by: 'test' });
    }
    return out;
  };
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    if (phase === 1) return say(res, '第一轮完成。');
    if (phase === 2) {
      phase = 2.5;
      armPause = true;
      return call(res, 'list_projects', {});
    }
    return say(res, '恢复后已收到暂停期间的编辑通知。');
  };

  // Turn 1 establishes the persistent Pi session + cursor.
  const first = await post(f.h, f.id, inGroup('暂停前第一条原始消息 orig-pause-token'));
  assert.equal((await done(f, first)).state, 'completed');
  const s1 = latestSessionState();
  assert.ok(s1?.state?.sessionId && s1?.state?.cursor?.last_message_id);
  const firstEvent = f.service.turnMessages.event((await row(f, first)));

  // Turn 2 executes list_projects and pauses for maintenance before the post-tool model request.
  phase = 2;
  const second = await post(f.h, f.id, inGroup('第二轮将在工具调用后暂停'));
  await until(async () => {
    const inbox = (await row(f, second));
    const turn = (await channelGet(f.h.store, 'SELECT state,error FROM channel_service_turns WHERE source_message=?', second.value.operation_id));
    return inbox?.state === 'queued' && inbox?.error === 'maintenance_paused' && turn?.state === 'paused';
  }, Boolean, 60000);
  f.service.serviceBindings.reach = origReach;
  assert.equal(bodies.length, 2, 'post-tool request was held during maintenance pause');

  // Edit the earlier message while the turn is paused.
  await f.service.ledger.accept({
    ...firstEvent,
    content: '暂停期间被编辑后的正文 edited-during-pause-token',
    raw_content: JSON.stringify({ text: '暂停期间被编辑后的正文 edited-during-pause-token' }),
    updated_at: Date.now() + 20,
  });

  // Resume after maintenance: the reopened Pi session must receive both the continue message and source_updates_during_turn.
  safeShutdown.reset();
  await f.service.tick();
  assert.equal((await done(f, second)).state, 'completed');
  const s2 = latestSessionState();
  assert.equal(s2.state.sessionId, s1.state.sessionId, 'maintenance resume must reopen the same Pi session');
  assert.equal(bodies.length, 3);
  const resumedUsers = users(bodies[2]);
  assert.ok(resumedUsers.includes(maintenanceResumeMessage), 'resumed request must carry maintenance resume message');
  assert.ok(
    resumedUsers.some(u => u.includes('source_updates_during_turn') && u.includes('edited-during-pause-token')),
    `expected paused-period edit to be steered on resume, got user messages: ${JSON.stringify(resumedUsers.slice(-3))}`,
  );
  assert.ok(s2.state.cursor.last_source_revision > s1.state.cursor.last_source_revision, 'persisted cursor must advance source revision after delivery');
});

test('a private timer on Pi with nothing to report ends silently; nothing is sent (#1253, #489)', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await channelFixture(t), chat = await privateChat(f); await piManagement(t, f); const bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return call(res, 'stay_silent', { reason: '没有失败的任务' }); };
  const schedule = (await f.admin(`/api/channels/chats/${chat.id}/schedules`, 'POST', { name: '每日汇总', prompt: '有失败的任务才告诉我。', timezone: 'UTC', interval_minutes: 60 })).value.schedule;
  await f.admin(`/api/channels/schedules/${schedule.id}/run`, 'POST', {});
  const run = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=?', schedule.id)), r => r && r.state !== 'running', 60000);
  assert.equal(run.state, 'silent', run.error);
  assert.equal(bodies.length, 1); assert.ok(bodies[0].tools.some(tool => tool.function.name === 'stay_silent'));
  assert.ok(!bodies[0].tools.some(tool => tool.function.name === 'send_message'));
  const reply = JSON.parse(copyGet(f.h.store, "SELECT data FROM management_events WHERE message_id=? AND type='reply'", run.message_id).data);
  assert.equal(reply.text, ''); assert.equal(reply.silent, true); assert.equal(reply.reason, '没有失败的任务');
  await f.service.tick(); assert.deepEqual(sent(f).filter(s => s.includes('每日汇总') || s.includes('没有失败')), []);
});

for (const personal of [false, true]) test(`#1359 Feishu ${personal ? 'private' : 'group'} card turn with assistant computer omits read_skill, aligns card instructions, and loads mounted feishu-cards natively`, { skip: piSkip, timeout: 120000 }, async t => {
  const f = personal ? await channelFixture(t) : await piGroup(t, { commands: true });
  if (personal) {
    await privateChat(f);
    await piManagement(t, f, { commands: true });
  } else {
    const binding = (await f.service.serviceBindings.get(f.chat.id));
    const saved = await f.admin(`/api/channels/chats/${f.chat.id}/service-binding`, 'PUT', {
      scope: { kind: 'repositories', repositories: ['101'] },
      participation: 'all',
      harness: 'pi',
      permissions: { computer: 'allow' },
      enabled: true,
      expected_revision: binding.revision,
    });
    assert.equal(saved.status, 200);
  }
  const bodies = [];
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    return say(res, '已收到。');
  };
  const req = await post(f.h, f.id, personal ? envelope('整理一下状态卡片') : inGroup('整理一下状态卡片', 'ou_alice'));
  assert.equal((await done(f, req)).state, 'completed');
  assert.ok(bodies.length >= 1);
  const offeredTools = (bodies[0].tools ?? []).map(tool => tool.function.name);
  if (personal) assert.ok(offeredTools.includes('set_feishu_card'), 'Feishu personal card turn must offer set_feishu_card');
  else assert.ok(offeredTools.includes('platform_call'), 'Feishu group card turn must offer platform_call');
  assert.ok(!offeredTools.includes('read_skill'), 'native Pi service turn with assistant computer must omit read_skill');
  const systemText = bodies[0].messages.filter(m => m.role === 'system' || m.role === 'developer').map(text).join('\n');
  assert.ok(!systemText.includes('via read_skill'), 'card instructions must not direct the model to call omitted read_skill');
  assert.match(systemText, /Consult the natively loaded feishu-cards skill/, 'card instructions must match native skill loading');
  assert.match(systemText, /<location>[^<]*\/sets\/[a-f0-9]{64}\/bot\/skills\/feishu-cards\/SKILL\.md<\/location>/, 'Pi must natively load mounted feishu-cards/SKILL.md');
});

test('a Pi group turn hitting upstream HTTP 422 records model_http_422 + redacted error_detail instead of conversation_reply_invalid, notifies maintainer DM, and keeps group notice minimal', { skip: piSkip, timeout: 120000 }, async t => {
  const f = await piGroup(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_maintainer_dm');
  f.modelState.respond = async (_body, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'model not found: deepseek-flash (token fixture-provider-key)' } }));
  };
  const asked = await post(f.h, f.id, inGroup('帮我查下最近的 PR', 'ou_bob'));
  const failed = await done(f, asked);
  assert.deepEqual([failed.state, failed.error], ['failed', 'model_http_422']);
  const turn = await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE source_message=?', asked.value.operation_id);
  assert.equal(turn.state, 'failed');
  assert.equal(turn.error, 'model_http_422');
  assert.match(turn.error_detail, /返回 HTTP 422：model not found: deepseek-flash/);
  assert.ok(!turn.error_detail.includes('fixture-provider-key'), 'model API key must be redacted from error_detail');
  const groupNotice = await until(() => f.wire.sent.find(s => s.receive_id === 'oc_group'));
  assert.match(JSON.stringify(groupNotice.content), /暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。/);
  assert.doesNotMatch(JSON.stringify(groupNotice.content), /conversation_reply_invalid|model_http_422|无法处理的结果|deepseek-flash/);
  const dmAlert = await until(() => f.wire.sent.find(s => s.receive_id === 'oc_maintainer_dm'));
  const dmText = JSON.stringify(dmAlert.content);
  assert.match(dmText, /项目讨论群/);
  assert.match(dmText, /错误码：model_http_422/);
  assert.match(dmText, /model not found: deepseek-flash/);
  assert.match(dmText, new RegExp(`https://console\\.example\\.test/#/conversations/${f.chat.id}`));
  assert.ok(!dmText.includes('fixture-provider-key') && !dmText.includes('帮我查下最近的 PR'));
});

test('Pi group timers and read-only event subscriptions run in isolated ephemeral sessions backed by channel_messages without bloating the persistent group Pi session (#537)', { skip: piSkip, timeout: 240000 }, async t => {
  const f = await piGroup(t);
  const bodies = [];
  const listSessions = () => copyAll(f.h.store, 'SELECT id,state FROM service_harness_sessions ORDER BY updated_at DESC')
    .map(r => ({ id: r.id, state: JSON.parse(r.state) }));

  // Turn 1 (interactive): establishes the persistent group Pi session + transcript file + cursor.
  let mode = 'human-1';
  f.modelState.respond = async (body, res) => {
    bodies.push({ mode, body });
    if (mode === 'human-1') return say(res, '主会话第一轮已建立。');
    if (mode === 'timer-silent') return call(res, 'stay_silent', { reason: '巡检无异常' });
    if (mode === 'timer-post') return say(res, '巡检提醒：PR #537 已准备好合入。');
    if (mode === 'event-sub') return say(res, '只读事件汇报：PR #537 检视已通过。');
    return say(res, '主会话已感知定时与事件汇报，继续跟进。');
  };

  const first = await post(f.h, f.id, inGroup('第一轮建立群主会话 anchor-msg-1', 'ou_alice'));
  assert.equal((await done(f, first)).state, 'completed');
  await until(async () => (await channelAll(f.h.store, 'SELECT state FROM channel_outbox WHERE source_event=?', first.value.operation_id)),
    rows => rows.length > 0 && rows.every(r => r.state === 'sent'), 60000);

  const sessionsAfterTurn1 = listSessions();
  assert.equal(sessionsAfterTurn1.length, 1);
  const mainSession = sessionsAfterTurn1[0];
  assert.ok(mainSession.state.sessionId && mainSession.state.transcript && existsSync(mainSession.state.transcript));
  const transcriptSizeBefore = statSync(mainSession.state.transcript).size;
  const cursorBefore = { ...mainSession.state.cursor };
  const eventsCountBefore = copyGet(f.h.store, 'SELECT count(*) n FROM service_harness_events').n;

  // Seed a topic summary so we can verify isolated timers read topic_summaries_index from the shared ledger.
  const fence = await f.service.serviceBindings.fence(f.chat.id);
  const sealedSummary = f.h.store.secrets.seal(
    { title: '共享话题纪要-PR537', summary: '群内已讨论 PR #537 优化方案', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: [] },
    'channel-topic-summary:' + f.chat.id + ':ts-537',
  );
  await seed(
    f.h.store,
    `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
     VALUES('ts-537',?,'w-537',?,'2026-12-30',1,2,'m0','m0',1,2,'m0','m0',1,0,1,1,?)`,
    f.chat.id, fence, sealedSummary,
  );

  // Create group timer and read-only event subscription.
  const schedRes = await f.admin(`/api/channels/chats/${f.chat.id}/schedules`, 'POST', {
    name: 'PR 巡检定时器',
    prompt: '巡检 PR 状态，无异常保持安静，有异常则发消息。',
    timezone: 'Asia/Shanghai',
    interval_minutes: 20,
  });
  assert.equal(schedRes.status, 201, JSON.stringify(schedRes.value));
  const sched = schedRes.value.schedule;

  const subRes = await f.admin(`/api/channels/chats/${f.chat.id}/event-subscriptions`, 'POST', {
    name: 'PR 检视只读订阅',
    delivery_mode: 'assistant_readonly',
    prompt: '只读总结检视结论。',
    projects: ['101'],
    events: ['review.published'],
    timezone: 'Asia/Shanghai',
  });
  assert.equal(subRes.status, 201, JSON.stringify(subRes.value));
  const sub = subRes.value.subscription;

  // 2. Silent group timer runs in isolated ephemeral session: cold_start with recent_messages + topic_summaries_index,
  //    does NOT touch persistent main Pi session or leak DB rows.
  mode = 'timer-silent';
  await f.admin(`/api/channels/schedules/${sched.id}/run`, 'POST', {});
  const runSilent = await until(
    async () => (await channelAll(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at,seq', sched.id)).at(-1),
    r => r && r.state !== 'running',
    60000,
  );
  assert.equal(runSilent.state, 'silent', runSilent.error);
  const silentSeed = JSON.parse(users(bodies.at(-1).body)[0]);
  assert.equal(silentSeed.session_mode, 'cold_start');
  assert.ok(silentSeed.context.recent_messages.some(m => m.content.includes('anchor-msg-1')), 'isolated timer sees group ledger messages');
  assert.ok(silentSeed.context.topic_summaries_index?.some(item => item.title === '共享话题纪要-PR537'), 'isolated timer sees topic summaries index');
  assert.equal(listSessions().length, 1, 'no leaked ephemeral service_harness_sessions row after silent timer');
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM service_harness_events').n, eventsCountBefore, 'no leaked ephemeral service_harness_events');
  assert.equal(statSync(mainSession.state.transcript).size, transcriptSizeBefore, 'persistent group Pi transcript must NOT grow on silent timer');

  // 3. Posting group timer sends a message into channel_messages without touching the persistent main Pi transcript.
  mode = 'timer-post';
  await f.admin(`/api/channels/schedules/${sched.id}/run`, 'POST', {});
  const runPost = await until(
    async () => (await channelAll(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at,seq', sched.id)).at(-1),
    r => r && r.id !== runSilent.id && r.state !== 'running',
    60000,
  );
  assert.equal(runPost.state, 'completed', runPost.error);
  await until(() => sent(f).some(s => s.includes('PR #537 已准备好合入')), Boolean, 60000);
  await until(async () => (await channelAll(f.h.store, "SELECT state FROM channel_outbox WHERE id=?", runPost.outbox_id)).every(r => r.state === 'sent'), Boolean, 60000);

  // 4. Read-only event subscription also runs in isolated ephemeral session, posts to channel_messages, leaves main session untouched.
  mode = 'event-sub';
  await emitReviewPublishedChannelEvent(f.h.store, {
    repositoryId: '101',
    taskId: 'task-pi-537',
    targetType: 'pr',
    targetNumber: 537,
    conclusion: 'approve',
    findingsCount: 0,
    actionableFindingsCount: 0,
    requiresHumanDecision: false,
    summary: 'Approved',
    reviewedSha: 'deadbeef5370',
  });
  await f.service.eventSubscriptions.tick();
  const delivery = await until(
    async () => (await channelGet(f.h.store, 'SELECT * FROM channel_event_deliveries WHERE subscription_id=?', sub.id)),
    r => r && r.state === 'delivered',
    60000,
  );
  await until(() => sent(f).some(s => s.includes('只读事件汇报：PR #537 检视已通过')), Boolean, 60000);
  await until(async () => (await channelAll(f.h.store, "SELECT state FROM channel_outbox WHERE id=?", delivery.outbox_id)).every(r => r.state === 'sent'), Boolean, 60000);

  const eventSeed = JSON.parse(users(bodies.at(-1).body)[0]);
  assert.equal(eventSeed.session_mode, 'cold_start');
  assert.ok(eventSeed.context.recent_messages.some(m => m.content.includes('PR #537 已准备好合入')), 'event subscription sees timer message posted to ledger');
  assert.equal(listSessions().length, 1, 'no leaked ephemeral session rows after timer + event sub');
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM service_harness_events').n, eventsCountBefore, 'no leaked ephemeral harness events');
  assert.equal(statSync(mainSession.state.transcript).size, transcriptSizeBefore, 'main Pi transcript byte size unchanged across all automated turns');
  assert.equal(readdirSync(dirname(mainSession.state.transcript)).length, 1, 'no extra Pi session files created in main session dir');
  assert.equal(readdirSync(resolve(dirname(mainSession.state.transcript), '../../../../..')).length, 1, 'ephemeral task directories must be removed from disk');
  assert.deepEqual(listSessions()[0].state.cursor, cursorBefore, 'main session cursor unchanged until next interactive turn');

  // 5. Turn 2 (interactive): resumes the EXACT SAME persistent Pi sessionId incrementally and automatically perceives
  //    both the timer message and the event subscription message from channel_messages without any timer tool bloat!
  mode = 'human-2';
  const second = await post(f.h, f.id, inGroup('刚才定时和订阅报的 PR #537 帮我再确认一下', 'ou_alice'));
  assert.equal((await done(f, second)).state, 'completed');
  const sessionsAfterTurn2 = listSessions();
  assert.equal(sessionsAfterTurn2.length, 1);
  assert.equal(sessionsAfterTurn2[0].state.sessionId, mainSession.state.sessionId, 'interactive turn 2 must natively resume main Pi session');
  const turn2Prompt = JSON.parse(users(bodies.at(-1).body).at(-1));
  assert.equal(turn2Prompt.session_mode, 'incremental');
  assert.ok(turn2Prompt.context.new_messages.some(m => m.content.includes('PR #537 已准备好合入')), 'main session incrementally receives posted timer message');
  assert.ok(turn2Prompt.context.new_messages.some(m => m.content.includes('只读事件汇报：PR #537 检视已通过')), 'main session incrementally receives posted event subscription message');
  assert.ok(turn2Prompt.context.new_messages.some(m => m.content.includes('刚才定时和订阅报的 PR #537')));
  // Main session history does NOT contain the silent timer's prompt or tool calls.
  const turn2FullRequest = JSON.stringify(bodies.at(-1).body);
  assert.ok(!turn2FullRequest.includes('巡检无异常'), 'silent timer stay_silent reason must never pollute main Pi session');
});
