import test from 'node:test';
import assert from 'node:assert/strict';
import {
  channelFixture,
  privateChat,
  boundGroup,
  repositoryAssistant,
  inGroup,
  post,
  until,
  finished,
} from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { HttpError } from '../../../../dist/core/security.js';
import { emitReviewPublishedChannelEvent } from '../../../../dist/channels/event-ingest.js';

// Group scheduled timer turn-merging, multi-message delivery, release/recovery, and read-only isolation (#379).
const reply = (res, message) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
};
const say = (res, content) => reply(res, { role: 'assistant', content });
const call = (res, name, args = {}, id = 'call-' + name) => {
  const mapped = { send_message: 'feishu/send_message', start_own_task: 'own_tasks/start', set_feishu_card: 'feishu/card' }[name];
  const toolName = mapped ? 'platform_call' : name;
  const toolArgs = mapped ? { action: 'call', endpoint: mapped, arguments: args } : args;
  return reply(res, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: toolName, arguments: JSON.stringify(toolArgs) } }] });
};
const incoming = body => body.messages
  .filter(m => m.role === 'user')
  .map(m => { try { return JSON.parse(m.content); } catch { return {}; } })
  .filter(m => m.incoming_during_turn);
const observations = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const cards = (f, chat) => f.wire.sent.filter(s => s.receive_id === chat.chat_id).map(s => JSON.stringify(s.content));
const runs = (f, id) => channelAll(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at,seq', id);
const settled = (f, id) => until(async () => (await runs(f, id)).at(-1), r => r && r.state !== 'running');
const timer = (client, chat, input = {}) => client('/api/channels/chats/' + chat.id + '/schedules', 'POST', {
  name: '群定时',
  prompt: '执行群定时检查。',
  timezone: 'Asia/Shanghai',
  cron: '0 10 * * *',
  ...input,
});
const due = (f, id, at) => seed(f.h.store, 'UPDATE channel_schedules SET next_at=? WHERE id=?', at, id);

function gate(t) {
  let release = () => {};
  const wait = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  return { wait, release };
}

async function setupGroup(t) {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);
  return { f, dm, group };
}

test('two group timers firing at the exact same timestamp merge into one turn without channel_chat_busy or alerts and deliver independent messages without mis-attributing the first timer name (#379)', async t => {
  const { f, dm, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) }; // 2026-12-25 10:00:00 Asia/Shanghai
  f.service.schedules.clock = () => now.value;

  const t1 = (await timer(f.admin, group, { name: '体验提醒-牛轶佩', prompt: '提醒牛轶佩今天体验最新功能。', cron: '0 10 * * *' })).value.schedule;
  const t2 = (await timer(f.admin, group, { name: 'PR-AI Review 巡检', prompt: '巡检开放 PR 的 AI Review 状态并汇报。', cron: '*/20 9-23 * * *' })).value.schedule;

  const bodies = [];
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    const seen = observations(body);
    if (!seen.length) {
      // Both timer 1 (initial prompt) and timer 2 (captured into incoming_during_turn.scheduled_timers) reach step 1.
      const mergedBatches = incoming(body);
      assert.equal(mergedBatches.length, 1, 'second co-firing timer must be injected before the first model step');
      assert.equal(mergedBatches[0].scheduled_timers.length, 1);
      assert.equal(mergedBatches[0].scheduled_timers[0].name, 'PR-AI Review 巡检');
      assert.match(mergedBatches[0].scheduled_timers[0].prompt, /巡检开放 PR/);
      assert.equal(mergedBatches[0].scheduled_timers[0].schedule_id, t2.id);
      return call(res, 'send_message', { text: '体验提醒：请牛轶佩今天体验新版本功能。' }, 'call-send-1');
    }
    return say(res, 'PR-AI Review 巡检结论：当前 2 个开放 PR 均已完成检视。');
  };

  await due(f, t1.id, now.value);
  await due(f, t2.id, now.value);
  // Concurrent ticks at the exact same timestamp must never race into channel_chat_busy.
  await Promise.all([f.service.schedules.tick(), f.service.schedules.tick()]);
  await f.service.schedules.drain();

  const run1 = await settled(f, t1.id);
  const run2 = await settled(f, t2.id);
  assert.equal(run1.state, 'completed', run1.error);
  assert.equal(run2.state, 'completed', run2.error);
  assert.equal(run1.turn_id, run2.turn_id, 'both co-firing timers must share one turn');
  assert.ok(run1.outbox_id && run2.outbox_id);

  // Only one service turn created; second timer recorded as answered in channel_turn_schedule_inputs.
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns WHERE chat_id=?', group.id)).n, 1);
  const mergedInput = await channelGet(f.h.store, 'SELECT * FROM channel_turn_schedule_inputs WHERE turn_id=? AND run_id=?', run1.turn_id, run2.id);
  assert.equal(mergedInput.state, 'answered');
  assert.ok(mergedInput.injected_at != null);

  // Both independent messages delivered to the group; final reply must NOT be wrongly prefixed with timer 1's name.
  await until(() => cards(f, group).length >= 2);
  await f.service.tick();
  const groupMessages = cards(f, group);
  assert.equal(groupMessages.length, 2);
  assert.match(groupMessages[0], /体验提醒：请牛轶佩今天体验新版本功能/);
  assert.match(groupMessages[1], /PR-AI Review 巡检结论：当前 2 个开放 PR 均已完成检视/);
  assert.doesNotMatch(groupMessages[1], /定时任务「体验提醒-牛轶佩」/, 'multi-timer final reply must not stamp the first timer name');

  // Zero maintainer failure alerts.
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
  assert.ok(!cards(f, dm).some(c => c.includes('群聊助手异常告警')));

  // Console timeline exposes incoming_schedules metadata on the merged turn.
  const timeline = (await f.admin(`/api/channels/chats/${group.id}/timeline`)).value;
  assert.equal(timeline.conversation.turns[0].incoming_schedules.length, 1);
  assert.equal(timeline.conversation.turns[0].incoming_schedules[0].name, 'PR-AI Review 巡检');
  assert.equal(timeline.conversation.turns[0].incoming_schedules[0].state, 'answered');
});

test('a mid-turn arriving one-shot timer merges into a long-running group timer turn, increases send_message budget, allows stay_silent finish after send_message, and completes the one-shot schedule (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  const toolHold = gate(t);
  let inTool = false;
  f.service.serviceSessions.own.invoke = async () => {
    inTool = true;
    await toolHold.wait;
    return { conclusion: '巡检数据拉取完毕' };
  };

  const t1 = (await timer(f.admin, group, { name: '长耗时巡检', prompt: '先拉取完整数据再汇报。', cron: '0 10 * * *' })).value.schedule;
  const t2 = (await timer(f.admin, group, { name: '发版一次性提醒', prompt: '提醒大家 10:05 封板。', cron: undefined, run_at: now.value + 5 * 60_000 })).value.schedule;

  let step = 0;
  let stageLimitResults = [];
  f.modelState.respond = async (body, res) => {
    step++;
    if (step === 1) return call(res, 'start_own_task', { title: '长巡检', instruction: '查数据' }, 'call-own');
    if (step === 2) {
      const batches = incoming(body);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].scheduled_timers.length, 1);
      assert.equal(batches[0].scheduled_timers[0].name, '发版一次性提醒');
      // Base limit is 10; 1 merged timer raises the budget to 11 (12th is refused with stage_message_limit).
      return reply(res, {
        role: 'assistant',
        content: null,
        tool_calls: Array.from({ length: 12 }, (_, i) => ({
          id: 'send-' + i,
          type: 'function',
          function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'feishu/send_message', arguments: { text: i === 0 ? '长耗时巡检结果：一切正常。' : i === 1 ? '发版一次性提醒：10:05 准时封板。' : '独立结果消息 #' + (i + 1) } }) },
        })),
      });
    }
    stageLimitResults = observations(body).slice(-12);
    // All results were already sent via send_message -> end cleanly via stay_silent with no duplicate summary.
    return call(res, 'stay_silent', { reason: '所有定时任务结果均已分别通过 send_message 发送' }, 'call-silent');
  };

  // Start timer 1; hold inside long tool call.
  await due(f, t1.id, now.value);
  await f.service.schedules.tick();
  await until(() => inTool);

  // Advance clock 5 minutes while timer 1 is still running: one-shot timer 2 becomes due and merges into turn 1!
  now.value += 5 * 60_000;
  await f.service.schedules.tick();
  await until(async () => (await channelGet(f.h.store, "SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?", t2.id))?.state === 'pending');

  toolHold.release();
  await f.service.schedules.drain();

  const run1 = await settled(f, t1.id);
  const run2 = await settled(f, t2.id);
  assert.equal(run1.state, 'completed', 'stay_silent after send_message must settle runs as completed, not silent');
  assert.equal(run2.state, 'completed', 'merged one-shot timer must settle as completed when turn sent messages');
  assert.equal(run1.turn_id, run2.turn_id);
  assert.ok(run1.outbox_id && run2.outbox_id);

  // One-shot schedule automatically transitioned to completed.
  const t2Row = await channelGet(f.h.store, 'SELECT state,reason,next_at FROM channel_schedules WHERE id=?', t2.id);
  assert.deepEqual({ ...t2Row }, { state: 'completed', reason: null, next_at: null });

  // Verify send_message budget scaled from 10 to 11 (+1 for merged timer) and 12th was refused.
  assert.deepEqual(stageLimitResults.slice(0, 11).map(r => r.sent), Array(11).fill(true));
  assert.deepEqual([stageLimitResults[10].remaining, stageLimitResults[11].error], [0, 'stage_message_limit']);
  await until(() => cards(f, group).length >= 11);
  await f.service.tick();
  assert.equal(cards(f, group).length, 11, 'stay_silent must send no extra 12th summary message');
});

test('a group timer due during an active group user message turn merges into it and delivers its own message (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  const toolHold = gate(t);
  let inTool = false;
  f.service.serviceSessions.own.invoke = async () => {
    inTool = true;
    await toolHold.wait;
    return { conclusion: '仓库检查完成' };
  };

  const sched = (await timer(f.admin, group, { name: '午间提醒', prompt: '提醒群里核对发布清单。', cron: '0 12 * * *' })).value.schedule;
  let step = 0;
  f.modelState.respond = async (body, res) => {
    step++;
    if (step === 1) return call(res, 'start_own_task', { title: '查仓', instruction: '检查' }, 'call-own');
    if (step === 2) {
      const batches = incoming(body);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].scheduled_timers[0].name, '午间提醒');
      return call(res, 'send_message', { text: '午间提醒：请各位核对今日发布清单。' }, 'call-send');
    }
    return say(res, '已帮你查完仓库，当前无阻塞问题。');
  };

  const receipt = await post(f.h, f.id, inGroup('帮我查一下仓库状态', 'ou_alice'));
  await until(() => inTool);

  await due(f, sched.id, now.value);
  await f.service.schedules.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', sched.id))?.state === 'pending');

  toolHold.release();
  const inboxRow = await finished(f.h, receipt.value.operation_id);
  assert.equal(inboxRow.state, 'completed');
  const run = await settled(f, sched.id);
  assert.equal(run.state, 'completed', run.error);
  assert.equal(run.turn_id, inboxRow.message_id);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns WHERE chat_id=?', group.id)).n, 1);
  await until(() => cards(f, group).length >= 2);
  assert.ok(cards(f, group).some(c => c.includes('午间提醒：请各位核对今日发布清单')));
  assert.ok(cards(f, group).some(c => c.includes('已帮你查完仓库')));
});

test('multi-timer card output omits the first timer footerNote, while a standalone single-timer card keeps it (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;

  // 1. Standalone single-timer card keeps footerNote.
  const single = (await timer(f.admin, group, { name: '独立卡片巡检', prompt: '发一张巡检卡片。', cron: '0 9 * * *' })).value.schedule;
  let step = 0;
  f.modelState.respond = async (_body, res) => {
    step++;
    if (step === 1) {
      return call(res, 'set_feishu_card', {
        card: { header: { title: '独立巡检' }, elements: [{ tag: 'markdown', content: '全部正常' }] },
      }, 'call-card-single');
    }
    return say(res, '');
  };
  await f.admin('/api/channels/schedules/' + single.id + '/run', 'POST', {});
  assert.equal((await settled(f, single.id)).state, 'completed');
  await until(() => cards(f, group).length >= 1);
  assert.match(cards(f, group)[0], /定时任务「独立卡片巡检」/);

  // 2. Co-firing two timers where final output is a card must NOT attach timer 1's footerNote.
  const a = (await timer(f.admin, group, { name: '甲任务', prompt: '执行甲任务。', cron: '0 10 * * *' })).value.schedule;
  const b = (await timer(f.admin, group, { name: '乙任务', prompt: '执行乙任务并用卡片汇报。', cron: '0 10 * * *' })).value.schedule;
  const before = cards(f, group).length;
  step = 0;
  f.modelState.respond = async (_body, res) => {
    step++;
    if (step === 1) return call(res, 'send_message', { text: '甲任务完成。' }, 'call-a');
    if (step === 2) {
      return call(res, 'set_feishu_card', {
        card: { header: { title: '乙任务汇报' }, elements: [{ tag: 'markdown', content: '乙任务已完成' }] },
      }, 'call-card-b');
    }
    return say(res, '');
  };
  await due(f, a.id, now.value);
  await due(f, b.id, now.value);
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  assert.equal((await settled(f, a.id)).state, 'completed');
  assert.equal((await settled(f, b.id)).state, 'completed');
  await until(() => cards(f, group).length >= before + 2);
  const delivered = cards(f, group).slice(before);
  assert.match(delivered[0], /甲任务完成/);
  assert.match(delivered[1], /乙任务汇报/);
  assert.doesNotMatch(delivered[1], /定时任务「甲任务」/);
});

test('a merged timer not yet injected when the primary turn seals is released back to pending_dispatch and runs in its own turn without being lost (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  // Pause automatic polling so we can deterministically inspect the released intermediate state before tick 2.
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);

  const t1 = (await timer(f.admin, group, { name: '首任务', prompt: '直接完成。', cron: '0 10 * * *' })).value.schedule;
  const t2 = (await timer(f.admin, group, { name: '晚到一次性任务', prompt: '检查发版后日志。', cron: undefined, run_at: now.value + 60_000 })).value.schedule;

  const modelHold = gate(t);
  let calls = 0;
  f.modelState.respond = async (body, res) => {
    calls++;
    if (calls === 1) {
      await modelHold.wait;
      return say(res, '首任务直接回答完毕');
    }
    assert.match(JSON.parse(body.messages[1].content).request, /晚到一次性任务/);
    return say(res, '晚到一次性任务独立回合完成');
  };

  await due(f, t1.id, now.value);
  await f.service.schedules.tick();
  await until(() => calls === 1);

  // Timer 2 arrives while turn 1 is awaiting its final model answer -> merges as pending (not yet injected).
  now.value += 60_000;
  await f.service.schedules.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id))?.state === 'pending');

  // Turn 1 answers without tool calls and seals -> timer 2 must be released, never marked completed or failed.
  modelHold.release();
  await f.service.schedules.drain();
  const run1 = await settled(f, t1.id);
  assert.equal(run1.state, 'completed');

  const releasedInput = await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id);
  assert.equal(releasedInput.state, 'released');
  const run2Pending = (await runs(f, t2.id)).at(-1);
  assert.equal(run2Pending.state, 'running');
  assert.equal(run2Pending.pending_dispatch, 1);
  assert.equal(run2Pending.turn_id, null);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', t2.id)).state, 'active', 'one-shot schedule must stay active until actually executed');

  // Next tick dispatches the released run in its own turn and completes the one-shot schedule!
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  const run2Done = await settled(f, t2.id);
  assert.equal(run2Done.state, 'completed', run2Done.error);
  assert.notEqual(run2Done.turn_id, run1.turn_id);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', t2.id)).state, 'completed');
  await f.service.tick();
  assert.ok(cards(f, group).some(c => c.includes('首任务直接回答完毕')));
  assert.ok(cards(f, group).some(c => c.includes('晚到一次性任务独立回合完成')));
});

test('stopping or failing a primary turn releases its injected merged timer with recovery notice and preserves one-shot state (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);

  const toolHold = gate(t), stopHold = gate(t);
  let inTool = false, inStep2 = false;
  f.service.serviceSessions.own.invoke = async () => {
    inTool = true;
    await toolHold.wait;
    return { conclusion: '步骤 1 完成' };
  };

  const t1 = (await timer(f.admin, group, { name: '会被中止的任务', prompt: '先查数据。', cron: '0 10 * * *' })).value.schedule;
  const t2 = (await timer(f.admin, group, { name: '并入的一次性任务', prompt: '核对灰度指标。', cron: undefined, run_at: now.value + 60_000 })).value.schedule;

  let calls = 0, recoveredRequest = '';
  f.modelState.respond = async (body, res) => {
    calls++;
    if (calls === 1) return call(res, 'start_own_task', { title: 't', instruction: 'x' }, 'call-1');
    if (calls === 2) {
      assert.equal(incoming(body)[0].scheduled_timers[0].name, '并入的一次性任务');
      inStep2 = true;
      await stopHold.wait;
      return say(res, '不应送达的被停止回答');
    }
    recoveredRequest = JSON.parse(body.messages[1].content).request;
    return say(res, '恢复后独立完成的灰度核对');
  };

  await due(f, t1.id, now.value);
  await f.service.schedules.tick();
  await until(() => inTool);

  now.value += 60_000;
  await f.service.schedules.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id))?.state === 'pending');

  toolHold.release();
  await until(() => inStep2);
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id))?.state === 'injected');

  const runningTurn = await channelGet(f.h.store, "SELECT * FROM channel_service_turns WHERE chat_id=? AND state='running'", group.id);
  assert.equal((await f.admin(`/api/channels/chats/${group.id}/service-turns/${runningTurn.id}/stop`, 'POST', {})).status, 201);
  stopHold.release();
  await f.service.schedules.drain();

  assert.equal((await settled(f, t1.id)).state, 'failed');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id)).state, 'released');
  const releasedRun2 = (await runs(f, t2.id)).at(-1);
  assert.deepEqual({ state: releasedRun2.state, pending_dispatch: releasedRun2.pending_dispatch, was_injected: releasedRun2.was_injected, turn_id: releasedRun2.turn_id },
    { state: 'running', pending_dispatch: 1, was_injected: 1, turn_id: null });
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', t2.id)).state, 'active');

  // Re-dispatch recovers cleanly with recovery hint and completes the one-shot schedule.
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  const done2 = await settled(f, t2.id);
  assert.equal(done2.state, 'completed', done2.error);
  assert.match(recoveredRequest, /曾并入一个已中断的回合/);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', t2.id)).state, 'completed');
});

test('startup recovery interrupts orphaned primary runs while releasing merged runs back to pending_dispatch (#379)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);

  const primary = (await timer(f.admin, group, { name: '重启前主任务', prompt: '主任务。', cron: '0 10 * * *' })).value.schedule;
  const merged = (await timer(f.admin, group, { name: '重启前并入任务', prompt: '并入任务。', cron: undefined, run_at: now.value + 60_000 })).value.schedule;

  await seed(
    f.h.store,
    `INSERT INTO channel_schedule_runs(id,schedule_id,logical_key,trigger,scheduled_at,state,error,schedule_revision,turn_id,started_by,created_at,updated_at,engine_owner,pending_dispatch)
     VALUES('primary-orphan',?,'timer:1','timer',?,'running',NULL,1,'crashed-turn',NULL,?,?,NULL,0)`,
    primary.id, now.value, now.value, now.value,
  );
  await seed(f.h.store, 'UPDATE channel_schedules SET next_at=NULL WHERE id=?', merged.id);
  await seed(
    f.h.store,
    `INSERT INTO channel_schedule_runs(id,schedule_id,logical_key,trigger,scheduled_at,state,error,schedule_revision,turn_id,started_by,created_at,updated_at,engine_owner,pending_dispatch)
     VALUES('merged-orphan',?,'timer:2','timer',?,'running',NULL,1,'crashed-turn',NULL,?,?,NULL,0)`,
    merged.id, now.value, now.value, now.value,
  );
  await seed(
    f.h.store,
    `INSERT INTO channel_turn_schedule_inputs(turn_id,run_id,schedule_id,chat_id,state,created_at)
     VALUES('crashed-turn','merged-orphan',?,?,'pending',?)`,
    merged.id, group.id, now.value,
  );

  // Simulate process startup recovery order (turnMessages.recover -> schedules.recover).
  await f.service.turnMessages.recover();
  await f.service.schedules.recover();

  assert.deepEqual(
    { ...(await channelGet(f.h.store, "SELECT state,error FROM channel_schedule_runs WHERE id='primary-orphan'")) },
    { state: 'failed', error: 'channel_schedule_interrupted' },
  );
  assert.deepEqual(
    { ...(await channelGet(f.h.store, "SELECT state,pending_dispatch,turn_id FROM channel_schedule_runs WHERE id='merged-orphan'")) },
    { state: 'running', pending_dispatch: 1, turn_id: null },
  );
  assert.equal((await channelGet(f.h.store, "SELECT state FROM channel_turn_schedule_inputs WHERE run_id='merged-orphan'")).state, 'released');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', merged.id)).state, 'active');

  f.modelState.respond = async (_body, res) => say(res, '重启后补跑成功');
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  assert.equal((await settled(f, merged.id)).state, 'completed');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', merged.id)).state, 'completed');
});

test('a group timer never merges into a read-only event subscription turn and runs cleanly once that turn finishes (#379)', async t => {
  const { f, dm, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  clearInterval(f.service.syncTimer);

  const subRes = await f.admin(`/api/channels/chats/${group.id}/event-subscriptions`, 'POST', {
    name: '只读检视事件订阅',
    delivery_mode: 'assistant_readonly',
    prompt: '只读分析检视发布事件并汇报。',
    projects: ['101'],
    events: ['review.published'],
    timezone: 'Asia/Shanghai',
  });
  assert.equal(subRes.status, 201, JSON.stringify(subRes.value));
  const sub = subRes.value.subscription;
  const sched = (await timer(f.admin, group, { name: '全权定时任务', prompt: '执行完整权限定时巡检。', cron: '0 10 * * *' })).value.schedule;

  const subHold = gate(t);
  let subInTool = false;
  f.service.serviceSessions.own.invoke = async () => {
    subInTool = true;
    await subHold.wait;
    return { conclusion: '只读分析完成' };
  };

  let calls = 0;
  f.modelState.respond = async (body, res) => {
    calls++;
    const sys = body.messages[0].content;
    if (sys.includes('STRICT READ-ONLY MODE')) {
      assert.equal(incoming(body).some(b => b.scheduled_timers?.length), false, 'timer must NEVER be injected into a read-only event subscription turn');
      if (calls === 1) return call(res, 'start_own_task', { title: 'ro', instruction: 'ro' }, 'call-ro');
      return say(res, '只读事件汇报完成');
    }
    assert.match(sys, /started by one of this group's timers/);
    return say(res, '全权定时任务独立执行完成');
  };

  // Trigger the read-only event subscription turn.
  await emitReviewPublishedChannelEvent(f.h.store, {
    repositoryId: '101',
    taskId: 'task-ro-1',
    targetType: 'pr',
    targetNumber: 12,
    conclusion: 'approve',
    findingsCount: 0,
    actionableFindingsCount: 0,
    requiresHumanDecision: false,
    summary: 'Looks good',
    reviewedSha: 'deadbeef1234',
  });
  await f.service.eventSubscriptions.tick();
  await until(() => subInTool);

  // Confirm admission rejects schedule merging while the read-only turn runs.
  assert.equal(f.service.chatBusy(group.id), true);
  assert.equal(f.service.turnMessages.acceptingSchedules(group.id), false);

  // Timer becomes due while read-only turn runs: must NOT merge, must NOT fail, must keep next_at due.
  await due(f, sched.id, now.value);
  await f.service.schedules.tick();
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_turn_schedule_inputs')).n, 0);
  assert.equal((await runs(f, sched.id)).length, 0);
  assert.equal((await channelGet(f.h.store, 'SELECT next_at FROM channel_schedules WHERE id=?', sched.id)).next_at, now.value);

  // Release read-only turn; once idle, timer runs in its own full-permission turn.
  subHold.release();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_event_deliveries WHERE subscription_id=?', sub.id))?.state === 'delivered');
  await until(() => !f.service.chatBusy(group.id));

  await f.service.schedules.tick();
  await f.service.schedules.drain();
  const run = await settled(f, sched.id);
  assert.equal(run.state, 'completed', run.error);
  await until(() => cards(f, group).some(c => c.includes('全权定时任务独立执行完成')));
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
  assert.ok(!cards(f, dm).some(c => c.includes('群聊助手异常告警')));
});

test('an extreme channel_chat_busy race defers a one-shot group timer cleanly without failing, pausing, or alerting maintainers (#379)', async t => {
  const { f, dm, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;
  clearInterval(f.service.timer);
  clearInterval(f.service.syncTimer);

  const sched = (await timer(f.admin, group, { name: '竞态兜底一次性', prompt: '汇报状态。', cron: undefined, run_at: now.value + 60_000 })).value.schedule;
  const origExclusive = f.service.exclusive.bind(f.service);
  let injectedBusy = false;
  f.service.exclusive = (chatId, work) => {
    if (!injectedBusy && chatId === group.id) {
      injectedBusy = true;
      throw new HttpError(409, 'channel_chat_busy');
    }
    return origExclusive(chatId, work);
  };
  f.modelState.respond = async (_body, res) => say(res, '顺延后执行成功');

  now.value += 60_000;
  await f.service.schedules.tick();
  await f.service.schedules.drain();

  assert.equal(injectedBusy, true);
  // Must NOT be failed, must NOT pause the one-shot schedule, must NOT send a maintainer ops alert!
  const deferredRun = (await runs(f, sched.id)).at(-1);
  assert.deepEqual({ state: deferredRun.state, error: deferredRun.error, pending_dispatch: deferredRun.pending_dispatch },
    { state: 'running', error: null, pending_dispatch: 1 });
  assert.equal((await channelGet(f.h.store, 'SELECT state,reason FROM channel_schedules WHERE id=?', sched.id)).state, 'active');
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
  assert.ok(!cards(f, dm).some(c => c.includes('群聊助手异常告警')));

  // Next tick runs the deferred run to completion.
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  assert.equal((await settled(f, sched.id)).state, 'completed');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', sched.id)).state, 'completed');
  await f.service.tick();
  assert.ok(cards(f, group).some(c => c.includes('顺延后执行成功')));
});

test('a human message arriving during an isolated group timer or read-only event subscription stays queued and runs on its own full-permission turn afterward (#537)', async t => {
  const { f, group } = await setupGroup(t);
  const now = { value: Date.UTC(2026, 11, 25, 2, 0, 0) };
  f.service.schedules.clock = () => now.value;

  const sched = (await timer(f.admin, group, { name: '孤立巡检定时', prompt: '先查数据再汇报。', cron: '0 10 * * *' })).value.schedule;
  const subRes = await f.admin(`/api/channels/chats/${group.id}/event-subscriptions`, 'POST', {
    name: '只读事件监听',
    delivery_mode: 'assistant_readonly',
    prompt: '只读分析事件并汇报。',
    projects: ['101'],
    events: ['review.published'],
    timezone: 'Asia/Shanghai',
  });
  assert.equal(subRes.status, 201, JSON.stringify(subRes.value));
  const sub = subRes.value.subscription;

  // 1. Human @mention arrives mid-turn while group timer is blocked inside a tool call -> stays queued (never merged),
  // while a co-firing second timer STILL merges into the timer turn.
  const t2 = (await timer(f.admin, group, { name: '并发合并定时', prompt: '顺便提醒封板。', cron: undefined, run_at: now.value + 60_000 })).value.schedule;
  const timerHold = gate(t);
  let inTimerTool = false, sawHumanTurn = false, humanTurnHadReplyTarget = false;
  f.service.serviceSessions.own.invoke = async () => {
    inTimerTool = true;
    await timerHold.wait;
    return { conclusion: '巡检完成' };
  };
  let timerSteps = 0, humanSteps = 0;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (sys.includes("started by one of this group's timers")) {
      timerSteps++;
      // Human message must never be merged into the isolated timer turn.
      assert.equal(incoming(body).some(b => b.messages?.length), false, 'human message must NOT merge into an isolated timer turn');
      if (timerSteps === 1) return call(res, 'platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: { title: 'timer', instruction: 'check' } }, 'call-t1');
      assert.equal(incoming(body).some(b => b.scheduled_timers?.some(s => s.name === '并发合并定时')), true, 'concurrent timer still merges');
      return say(res, '定时巡检与封板提醒均已完成。');
    }
    sawHumanTurn = true;
    humanSteps++;
    if (humanSteps === 1) return call(res, 'platform_call', { action: 'list', domain: 'feishu' }, 'call-h-list');
    const feishuList = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))[0];
    humanTurnHadReplyTarget = (feishuList?.endpoints ?? []).some(entry => entry.endpoint === 'feishu/reply_target');
    return say(res, '已收到你的提问，主会话完整回复。');
  };

  await due(f, sched.id, now.value);
  await f.service.schedules.tick();
  await until(() => inTimerTool);

  assert.equal(f.service.turnMessages.accepting(group.id), false, 'isolated timer must not accept human messages');
  assert.equal(f.service.turnMessages.acceptingSchedules(group.id), true, 'isolated timer still accepts concurrent timers');

  // Human sends @bot during timer -> stays queued, NOT merged.
  const humanReceipt = await post(f.h, f.id, inGroup('请帮我看看 PR #77', 'ou_alice'));
  assert.equal(humanReceipt.value.state, 'queued');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', humanReceipt.value.operation_id)).state, 'queued');

  // Second timer arrives -> merges into the timer turn!
  now.value += 60_000;
  await f.service.schedules.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_turn_schedule_inputs WHERE schedule_id=?', t2.id))?.state === 'pending');

  timerHold.release();
  await f.service.schedules.drain();
  assert.equal((await settled(f, sched.id)).state, 'completed');
  assert.equal((await settled(f, t2.id)).state, 'completed');

  // Queued human message immediately runs in its own interactive turn with full tools (including set_reply_target).
  const humanDone = await finished(f.h, humanReceipt.value.operation_id);
  assert.equal(humanDone.state, 'completed');
  assert.equal(sawHumanTurn, true);
  assert.equal(humanTurnHadReplyTarget, true);
  await until(() => cards(f, group).some(c => c.includes('已收到你的提问，主会话完整回复')));

  // 2. Human @mention arrives mid-turn during read-only event subscription -> stays queued, runs in full interactive turn afterward.
  const subHold = gate(t);
  let inSubTool = false, sawHumanAfterSub = false, sawWriteToolOnHuman = false;
  f.service.serviceSessions.own.invoke = async () => {
    inSubTool = true;
    await subHold.wait;
    return { conclusion: '只读分析完毕' };
  };
  let subSteps = 0, humanAfterSubSteps = 0;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (sys.includes('STRICT READ-ONLY MODE')) {
      subSteps++;
      assert.equal(incoming(body).some(b => b.messages?.length), false, 'human message must NOT merge into read-only event subscription turn');
      if (subSteps === 1) return call(res, 'platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: { title: 'ro', instruction: 'ro' } }, 'call-ro');
      return say(res, '只读事件分析汇报完成。');
    }
    sawHumanAfterSub = true;
    humanAfterSubSteps++;
    if (humanAfterSubSteps === 1) return call(res, 'platform_call', { action: 'list', domain: 'feishu' }, 'call-hs-list');
    const feishuList = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))[0];
    sawWriteToolOnHuman = (feishuList?.endpoints ?? []).some(entry => entry.endpoint === 'feishu/reply_target');
    return say(res, '事件订阅后的人类提问独立回复完成。');
  };

  await emitReviewPublishedChannelEvent(f.h.store, {
    repositoryId: '101',
    taskId: 'task-ro-human-wait',
    targetType: 'pr',
    targetNumber: 99,
    conclusion: 'approve',
    findingsCount: 0,
    actionableFindingsCount: 0,
    requiresHumanDecision: false,
    summary: 'LGTM',
    reviewedSha: 'cafebabe1234',
  });
  await f.service.eventSubscriptions.tick();
  await until(() => inSubTool);

  assert.equal(f.service.turnMessages.accepting(group.id), false);
  assert.equal(f.service.turnMessages.acceptingSchedules(group.id), false);

  const humanDuringSub = await post(f.h, f.id, inGroup('帮我处理一下线上问题', 'ou_alice'));
  assert.equal(humanDuringSub.value.state, 'queued');

  subHold.release();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_event_deliveries WHERE subscription_id=?', sub.id))?.state === 'delivered');

  const humanSubDone = await finished(f.h, humanDuringSub.value.operation_id);
  assert.equal(humanSubDone.state, 'completed');
  assert.equal(sawHumanAfterSub, true);
  assert.equal(sawWriteToolOnHuman, true);
  await until(() => cards(f, group).some(c => c.includes('事件订阅后的人类提问独立回复完成')));
});
