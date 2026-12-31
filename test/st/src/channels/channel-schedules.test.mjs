import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, privateChat, boundGroup, scriptedModel, repositoryAssistant, until, bindFixture, envelope, inGroup, post, finished } from '../../../fixtures/channel-fixture.mjs';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { defaultLimits } from '../../../../dist/schedules/types.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyAll, auditAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
// Prompt-driven timers on a Feishu chat (#330). Model and Feishu traffic go to local protocol fixtures.
const timer = (client, chat, input = {}) => client('/api/channels/chats/' + chat.id + '/schedules', 'POST',
  { name: '每日汇总', prompt: '汇总我可读的所有项目里失败的任务；没有异常就简短告知一切正常。', timezone: 'Asia/Shanghai', cron: '0 9 * * *', ...input });
const runs = async (f, id) => (await channelAll(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at,seq', id));
const settled = (f, id, key) => until(async () => (await runs(f, id)).filter(r => !key || r.logical_key === key).at(-1), run => run && run.state !== 'running');
const cards = (f, chat) => f.wire.sent.filter(s => s.receive_id === chat.chat_id).map(s => JSON.stringify(s.content));
const due = async (f, id, at) => await seed(f.h.store, 'UPDATE channel_schedules SET next_at=? WHERE id=?', at, id);

test('a private chat owner runs a prompt timer through the management assistant across projects; nobody else may manage it (#330)', async t => {
  const f = await channelFixture(t), chat = await privateChat(f);
  let request;
  scriptedModel(f, [(done, context) => { request = context.request; return ['management_query', { operation: 'list_projects', target: {}, arguments: {} }]; },
    done => `共 ${done[0].projects.length} 个项目，没有失败的任务。`]);
  const created = await timer(f.admin, chat); assert.equal(created.status, 201, JSON.stringify(created.value));
  const s = created.value.schedule;
  assert.equal(s.kind, 'personal'); assert.equal(s.state, 'active'); assert.equal(s.future.length, 3); assert.equal(s.future[0], s.next_at);
  assert.equal(new Date(s.next_at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' }), '09:00');
  assert.ok(!JSON.stringify((await channelGet(f.h.store, 'SELECT prompt FROM channel_schedules'))).includes('汇总'), 'the prompt is sealed at rest');
  // Only the bound owner manages a private chat's timers; another member with the same projects cannot even read them.
  const member = await f.member('timer-member', { repository_ids: ['101'] }); await bindFixture(f.h, f.id, member.id, 'ou_member');
  assert.equal((await timer(member.client, chat)).value.error, 'channel_schedule_forbidden');
  assert.equal((await member.client('/api/channels/chats/' + chat.id + '/schedules')).value.error, 'channel_schedule_forbidden');
  assert.equal((await member.client('/api/channels/schedules/' + s.id + '/run', 'POST', {})).value.error, 'channel_schedule_forbidden');
  assert.equal((await timer(f.admin, chat, { interval_minutes: 1, cron: undefined })).value.error, 'channel_schedule_interval_invalid');
  assert.equal((await timer(f.admin, chat, { interval_minutes: 60 })).value.error, 'channel_schedule_recurrence_required');
  // Run once now: the owner's management assistant answers in a conversation of this timer; the result returns to the chat.
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).status, 201);
  const run = await settled(f, s.id); assert.equal(run.state, 'completed', run.error); assert.equal(run.trigger, 'manual');
  await until(() => cards(f, chat).find(c => c.includes('定时任务「每日汇总」') && c.includes('共 3 个项目，没有失败的任务')));
  assert.match(request, /定时任务「每日汇总」/); assert.match(request, /汇总我可读的所有项目里失败的任务/);
  const message = copyGet(f.h.store, 'SELECT * FROM management_messages WHERE id=?', run.message_id);
  assert.equal(message.source_message, 'schedule:' + run.id); assert.equal(message.state, 'completed');
  assert.deepEqual(copyAll(f.h.store, 'SELECT DISTINCT repository_id,service_role_id FROM model_requests WHERE conversation_id=?', message.conversation_id).map(r => ({ ...r })),
    [{ repository_id: null, service_role_id: 'management-assistant' }], 'usage belongs to the management assistant');
  // A prompt that allows silence and finds nothing to report sends no empty card.
  scriptedModel(f, ['']); const quiet = cards(f, chat).length;
  await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {});
  assert.equal((await settled(f, s.id)).state, 'silent'); await f.service.tick(); assert.equal(cards(f, chat).length, quiet);
  // The timer: one run per logical occurrence, even when two workers tick; a missed occurrence is skipped, not run late.
  scriptedModel(f, ['定时汇报：一切正常。']);
  const at = Date.now() - 1000; await due(f, s.id, at);
  await Promise.all([f.service.schedules.tick(), f.service.schedules.tick()]);
  const timed = await settled(f, s.id, 'timer:' + at);
  assert.equal((await runs(f, s.id)).filter(r => r.logical_key === 'timer:' + at).length, 1); assert.equal(timed.state, 'completed', timed.error); assert.equal(timed.trigger, 'timer');
  assert.ok((await channelGet(f.h.store, 'SELECT next_at FROM channel_schedules WHERE id=?', s.id)).next_at > Date.now());
  const missed = Date.now() - 20 * 60000; await due(f, s.id, missed); await f.service.schedules.tick();
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,error FROM channel_schedule_runs WHERE logical_key=?', 'timer:' + missed)) }, { state: 'skipped', error: 'channel_schedule_missed' });
  // Pausing stops the timer; editing keeps its id and bumps its revision; a stale revision is refused.
  const paused = (await f.admin('/api/channels/schedules/' + s.id, 'PATCH', { expected_revision: s.revision, enabled: false })).value.schedule;
  assert.equal(paused.state, 'paused'); assert.equal(paused.reason, 'user_paused'); assert.equal(paused.next_at, null);
  assert.equal((await f.admin('/api/channels/schedules/' + s.id, 'PATCH', { expected_revision: s.revision, enabled: true })).value.error, 'channel_schedule_revision_conflict');
  const edited = (await f.admin('/api/channels/schedules/' + s.id, 'PATCH', { expected_revision: paused.revision, name: '工作日汇总', prompt: '只汇总失败的 CI。', timezone: 'UTC', interval_minutes: 30, enabled: true })).value.schedule;
  assert.equal(edited.state, 'active'); assert.equal(edited.interval_minutes, 30); assert.equal(edited.cron, null); assert.equal(edited.prompt, '只汇总失败的 CI。');
  // The owner unbinds Feishu: the next occurrence fails its check and pauses the timer with the reason; nothing is sent.
  await seed(f.h.store, "UPDATE external_identities SET status='revoked' WHERE principal_id=?", f.principal);
  const sent = cards(f, chat).length, later = Date.now() - 1000; await due(f, s.id, later); await f.service.schedules.tick();
  const blocked = await settled(f, s.id, 'timer:' + later);
  assert.equal(blocked.state, 'failed'); assert.equal(blocked.error, 'external_binding_required');
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,reason FROM channel_schedules WHERE id=?', s.id)) }, { state: 'paused', reason: 'external_binding_required' });
  await f.service.tick(); assert.equal(cards(f, chat).length, sent);
  assert.deepEqual((await auditAll(f.h.store, "SELECT action FROM audit WHERE action LIKE 'channel.schedule.%' ORDER BY created_at")).map(a => a.action),
    ['channel.schedule.created', 'channel.schedule.paused', 'channel.schedule.updated']);
});

test('a group timer runs the bound service role within the group scope and its tools; a disabled binding pauses it (#330)', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const group = await boundGroup(f, ['101']);
  let request;
  scriptedModel(f, [(done, context) => { request = context.request; return ['list_projects', {}]; },
    () => ['list_project_tasks', { repository: 'agent-test-zone/admin-fixture-101' }],
    done => `本群范围：${done[0].projects.map(p => p.repository).join('、')}；任务工具：${done[1].error}`]);
  const created = await timer(f.admin, group, { name: '群巡检', prompt: '检查本群仓库今天新开的 bug 和未合入的 PR，整理成简报。', cron: undefined, interval_minutes: 60 });
  assert.equal(created.status, 201, JSON.stringify(created.value)); const s = created.value.schedule;
  assert.equal(s.kind, 'group'); assert.equal(s.interval_minutes, 60);
  // Managing a group's timers needs the right to manage its assistant binding.
  const member = await f.member('group-member', {});
  assert.equal((await timer(member.client, group)).value.error, 'channel_schedule_forbidden');
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).status, 201);
  const run = await settled(f, s.id); assert.equal(run.state, 'completed', run.error);
  // The role sees only the bound repository and cannot use a tool its permissions do not offer, whatever the prompt asks.
  const card = await until(() => cards(f, group).find(c => c.includes('定时任务「群巡检」')));
  assert.match(card, /本群范围：agent-test-zone\/admin-fixture-101；任务工具：tool_not_allowed/);
  assert.match(request, /检查本群仓库今天新开的 bug/);
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE id=?', run.turn_id));
  assert.equal(turn.source_message, 'schedule:' + run.id); assert.equal(turn.service_role_id, 'group-assistant'); assert.equal(turn.state, 'completed');
  const system = f.requests.at(-1).messages[0].content;
  // Only the timer branch is appended, never the one for a group message without an @ (both turns allow silence).
  assert.match(system, /started by one of this group's timers/); assert.doesNotMatch(system, /This message did not mention you\./);
  // Billed to group-assistant; the group is scoped to one repository, so its usage also counts in that project (#849, #1249).
  assert.ok(copyAll(f.h.store, 'SELECT * FROM model_requests WHERE conversation_id=?', group.id).every(r => r.repository_id === '101' && r.service_role_id === 'group-assistant'));
  // The report joins the group's own context under the binding, like the assistant's answers.
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id));
  await until(async () => (await channelGet(f.h.store, 'SELECT 1 FROM channel_message_scopes WHERE chat_id=? AND project_id=?', group.id, 'binding:' + binding.id)));
  // Disabling the group's assistant pauses its timer at the next occurrence, with the reason.
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', { enabled: false, expected_revision: binding.revision })).status, 200);
  const at = Date.now() - 1000; await due(f, s.id, at); await f.service.schedules.tick();
  const blocked = await settled(f, s.id, 'timer:' + at);
  assert.equal(blocked.state, 'failed'); assert.equal(blocked.error, 'channel_service_binding_disabled');
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,reason FROM channel_schedules WHERE id=?', s.id)) }, { state: 'paused', reason: 'channel_service_binding_disabled' });
  // A platform manager still sees the timer, but nobody may run it until the group has an assistant again.
  const listed = (await f.admin('/api/channels/chats/' + group.id + '/schedules')).value;
  assert.equal(listed.can_manage, false); assert.equal(listed.schedules[0].reason, 'channel_service_binding_disabled');
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).value.error, 'channel_schedule_forbidden');
});

const offeredTools = f => (f.requests.at(-1).tools ?? []).map(tool => tool.function.name);

test('the management assistant manages its private chat\'s timers for the owner, from the conversation (#851)', async t => {
  const f = await channelFixture(t), chat = await privateChat(f);
  const ask = { action: 'create', name: '每日检查', prompt: '检查 main 的 CI 和新 Issue；有失败时提 Issue 并告诉我，没有就保持沉默。', cron: '0 9 * * *' };
  scriptedModel(f, [['conversation_schedules', ask], done => ['conversation_schedules', { action: 'update', id: done[0].schedule.id, cron: '30 8 * * *' }],
    done => ['conversation_schedules', { action: 'list' }], done => `已设置，下次运行 ${new Date(done[1].schedule.next_at).toISOString()}`]);
  const row = await finished(f.h, (await post(f.h, f.id, envelope('每天早上检查 main 的 CI，有问题提 Issue 告诉我'))).value.operation_id);
  assert.equal(row.state, 'completed', row.error);
  assert.ok(offeredTools(f).includes('conversation_schedules'));
  const scheduleTool = f.requests.at(-1).tools.find(tool => tool.function.name === 'conversation_schedules');
  assert.match(scheduleTool.function.description, /without mid-turn progress narration.*separate completed result messages/i);
  const saved = (await channelGet(f.h.store, "SELECT * FROM channel_schedules WHERE state<>'deleted'"));
  // A personal timer of this chat, owned by the person: the same timer the console shows them, at the default time zone.
  assert.deepEqual({ kind: saved.kind, chat: saved.chat_id, owner: saved.owner_id, by: saved.created_by, timezone: saved.timezone, cron: saved.cron, revision: saved.revision },
    { kind: 'personal', chat: chat.id, owner: f.principal, by: f.principal, timezone: 'Asia/Shanghai', cron: '30 8 * * *', revision: 2 });
  const listed = (await f.admin('/api/channels/chats/' + chat.id + '/schedules')).value.schedules;
  assert.equal(listed.length, 1); assert.equal(listed[0].prompt, ask.prompt); assert.equal(listed[0].name, ask.name);
  assert.equal(new Date(listed[0].next_at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' }), '08:30');
  assert.deepEqual((await auditAll(f.h.store, "SELECT action,user_id FROM audit WHERE action LIKE 'channel.schedule.%' ORDER BY rowid")).map(r => [r.action, r.user_id]),
    [['channel.schedule.created', f.principal], ['channel.schedule.updated', f.principal]]);
});

test('any member of an active bound group manages its own timers through the assistant even at GitHub read-only (#851, #1206)', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const group = await boundGroup(f, ['101']), binding = async () => (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id));
  const level = async value => assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT',
    { scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, level: value, expected_revision: (await binding()).revision })).status, 200);
  const ask = { action: 'create', name: '群巡检', prompt: '每天早 8 点统计昨天的 PR 和 Issue 情况并在群里汇报。', cron: '0 8 * * *' };
  // #1206: every active bound group may manage its own conversation timers, even at GitHub read-only with project schedules off.
  await level('read');
  let describedSchedule;
  scriptedModel(f, [
    ['platform_call', { action: 'describe', endpoint: 'feishu/schedules' }],
    done => { describedSchedule = done[0]; return ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: ask }]; },
    done => ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'pause', id: done[1].schedule.id } }],
    done => `已创建「${done[2].schedule.name}」，状态 ${done[2].schedule.state}`,
  ]);
  let row = await finished(f.h, (await post(f.h, f.id, inGroup('每天早 8 点统计昨天的 PR 和 Issue 情况', 'ou_stranger'))).value.operation_id);
  assert.equal(row.state, 'completed', row.error);
  assert.ok(offeredTools(f).includes('platform_call'));
  assert.match(describedSchedule.description, /without mid-turn progress narration.*separate completed result messages/i);
  assert.ok(!offeredTools(f).includes('github_write'), 'conversation timers stay decoupled from GitHub writes');
  assert.match(f.requests.at(-1).messages[0].content, /platform_call \(feishu\/schedules\) manages this group's own timers/);
  const saved = (await channelGet(f.h.store, 'SELECT * FROM channel_schedules'));
  assert.deepEqual({ kind: saved.kind, chat: saved.chat_id, owner: saved.owner_id, by: saved.created_by, state: saved.state, reason: saved.reason },
    { kind: 'group', chat: group.id, owner: null, by: (await binding()).principal_id, state: 'paused', reason: 'user_paused' });
  // The console shows it to the binding's managers like any group timer; another chat's timer is out of reach.
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/schedules')).value.schedules[0].name, '群巡检');
  await assert.rejects(async () => f.service.schedules.conversation(group.id, { binding: 'another-binding' }, { action: 'list' }), { code: 'channel_schedule_forbidden' });
});

test('a console management turn sets up a daily push in a bound group the person manages, never in one they do not (#1362)', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const allowed = await boundGroup(f, ['101']), other = await boundGroup(f, ['102'], 'oc_other');
  await seed(f.h.store, "UPDATE channel_chats SET display_name='仓库日报群' WHERE id=?", allowed.id);
  // A project administrator of 101 manages the group bound over 101 (config.write over its whole scope), not the one over 102.
  const member = await f.member('group-timer-admin', { repository_ids: ['101'] });
  const ask = { name: '仓库日报', prompt: '汇总本群仓库昨天的 PR 和 Issue，在群里发日报。', cron: '0 9 * * *' };
  // The production turn first tried a project plan: its refusal now names the missing identity and how to get one.
  const plan = { name: '仓库日报', kind: 'project', actor_id: 'not-a-service', owner_id: 'self', maintainer_id: 'self', workflow: 'manager.check', parameters: { instruction: '汇总昨天的 PR 和 Issue' },
    timezone: 'Asia/Shanghai', cron: '0 9 * * *', start_at: Date.now(), enabled: true, misfire: 'skip', grace_ms: 60000, limits: { ...defaultLimits } };
  scriptedModel(f, [['management_query', { operation: 'preview_schedule', target: { project_id: '101' }, arguments: { plan } }],
    ['group_schedules', { action: 'groups' }],
    done => ['group_schedules', { action: 'create', group_id: done[1].groups[0].group_id, ...ask }],
    ['group_schedules', { action: 'create', group_id: other.id, ...ask }],
    done => `已在「${done[1].groups[0].name}」创建「${done[2].schedule.name}」`]);
  const conversation = (await member.client('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const sent = (await member.client(`/api/management/conversations/${conversation}/messages`, 'POST', { source_message: 'web-1362', content: '每天北京时间 9 点在两个群里推送仓库日报' })).value;
  const message = await until(async () => (await member.client(`/api/management/conversations/${conversation}`)).value.messages.find(m => m.id === sent.id), m => m && !['pending', 'running'].includes(m.state));
  assert.equal(message.state, 'completed');
  const results = copyAll(f.h.store, "SELECT data FROM management_events WHERE message_id=? AND type IN ('tool_result','tool_error') ORDER BY sequence", sent.id).map(e => JSON.parse(e.data));
  assert.ok(offeredTools(f).includes('group_schedules') && !offeredTools(f).includes('conversation_schedules'), 'a console conversation has no private chat timers');
  const system = f.requests.at(-1).messages[0].content;
  assert.match(system, /A project scheduled task never posts to Feishu/); assert.match(system, /manage it with group_schedules/);
  // What the model was given back: the refusal with its detail, then only the group it manages, by name.
  const observations = f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  assert.equal(observations[0].error, 'project_service_identity_missing'); assert.match(observations[0].detail.message, /actor_id "auto"/);
  assert.deepEqual(observations[1].groups, [{ group_id: allowed.id, name: '仓库日报群', chat_id: 'oc_group' }]);
  assert.equal(observations[3].error, 'channel_schedule_forbidden');
  assert.equal(results.at(-1).error, 'channel_schedule_forbidden');
  // One timer, on the managed group: a group timer authored by the person, at the default time zone, as the console shows it.
  const saved = (await channelAll(f.h.store, "SELECT * FROM channel_schedules WHERE state<>'deleted'"));
  assert.deepEqual(saved.map(s => ({ chat: s.chat_id, kind: s.kind, by: s.created_by, timezone: s.timezone, cron: s.cron })),
    [{ chat: allowed.id, kind: 'group', by: member.id, timezone: 'Asia/Shanghai', cron: '0 9 * * *' }]);
  assert.equal((await member.client('/api/channels/chats/' + allowed.id + '/schedules')).value.schedules[0].prompt, ask.prompt);
  // It runs as the group's own assistant turn and posts its answer in the group, like a timer set up in the group.
  scriptedModel(f, ['昨日日报：新开 2 个 Issue，合入 1 个 PR。']);
  assert.equal((await member.client('/api/channels/schedules/' + saved[0].id + '/run', 'POST', {})).status, 201);
  const run = await settled(f, saved[0].id); assert.equal(run.state, 'completed', run.error);
  assert.equal((await channelGet(f.h.store, 'SELECT service_role_id FROM channel_service_turns WHERE id=?', run.turn_id)).service_role_id, 'group-assistant');
  await until(() => cards(f, allowed).find(c => c.includes('定时任务「仓库日报」') && c.includes('昨日日报')));
  // Updates go through the same checks: a timer of the other group is out of reach even by id.
  const foreign = (await f.service.schedules.create(resolvePrincipalActor(f.h.store, f.principal, null), other.id, { ...ask, timezone: 'UTC' })).schedule;
  const actor = resolvePrincipalActor(f.h.store, member.id, null);
  await assert.rejects(async () => f.service.schedules.managed(actor, { action: 'pause', id: foreign.id }), { code: 'channel_schedule_forbidden' });
  const paused = (await f.service.schedules.managed(actor, { action: 'update', id: saved[0].id, cron: '30 8 * * *' })).schedule;
  assert.deepEqual([paused.cron, paused.prompt, paused.revision], ['30 8 * * *', ask.prompt, 2]);
});

test('a group timer holds the chat while its grantors are re-verified; a group message arriving meanwhile waits and runs in its own turn after the timer (#857, #851, #537)', async t => {
  // Released before the fixture's teardown, which waits for the held timer run, also when an assertion fails.
  let release = () => {}; t.after(() => release());
  const f = await channelFixture(t); await repositoryAssistant(f);
  const group = await boundGroup(f, ['101']);
  const requests = [];
  scriptedModel(f, [(done, context) => {
    requests.push(context.request);
    return context.request.includes('群巡检任务') ? '定时巡检结果' : '群主会话答复';
  }]);
  const s = (await timer(f.admin, group, { name: '群巡检', prompt: '群巡检任务：汇总本群仓库的情况。' })).value.schedule;
  // Re-verifying the grantors' GitHub proofs (#846) takes a while: the timer already holds the chat.
  const renewal = f.service.renewal.bind(f.service); let renewing = 0;
  const gate = new Promise(resolve => { release = resolve; });
  f.service.renewal = async (...args) => { renewing++; await gate; return renewal(...args); };
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).status, 201);
  await until(() => renewing, n => n >= 1);
  const receipt = await post(f.h, f.id, inGroup('现在情况怎么样？', 'ou_bob'));
  // The message does not take the chat from the timer: no turn starts while the timer's renewal runs.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns WHERE chat_id=?', group.id)).n, 0);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', receipt.value.operation_id)).state, 'queued');
  release();
  const run = await settled(f, s.id); assert.equal(run.state, 'completed', run.error);
  // The isolated timer finishes first, then the queued human message runs in its own persistent main-session turn (#537).
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');
  const turns = (await channelAll(f.h.store, 'SELECT id,source_message FROM channel_service_turns WHERE chat_id=? ORDER BY created_at,id', group.id));
  assert.deepEqual(turns.map(turn => turn.source_message.startsWith('schedule:')), [true, false]);
  assert.equal(await channelGet(f.h.store, 'SELECT 1 FROM channel_turn_inputs WHERE turn_id=? AND source_event=?', turns[0].id, receipt.value.operation_id), undefined, 'the human message must not join the isolated timer turn');
  assert.match(requests[0], /群巡检任务/);
  assert.match(requests[1], /现在情况怎么样/);
  await until(() => cards(f, group).find(c => c.includes('定时巡检结果')));
  await until(() => cards(f, group).find(c => c.includes('群主会话答复')));
});

test('two groups each run their own timers by their own assistant and answer in their own chat; a member moves one to 10:00 from the chat (#1027)', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const first = await boundGroup(f, ['101'], 'oc_group'), second = await boundGroup(f, ['101'], 'oc_group_second');
  const morning = (await timer(f.admin, first, { name: '早间 CI', prompt: '甲群任务：汇报 main 的 CI。', cron: '0 9 * * *' })).value.schedule;
  const evening = (await timer(f.admin, second, { name: '晚间 Issue', prompt: '乙群任务：汇总今天的新 Issue。', cron: '30 18 * * 1-5' })).value.schedule;
  // Both are due: each group's assistant gets only its own prompt, and its answer goes back to its own chat.
  scriptedModel(f, [(done, context) => context.request.includes('甲群任务') ? '甲群：CI 正常。' : '乙群：今天有 2 个新 Issue。']);
  const at = Date.now() - 1000; await due(f, morning.id, at); await due(f, evening.id, at);
  await f.service.schedules.tick();
  for (const s of [morning, evening]) { const run = await settled(f, s.id, 'timer:' + at); assert.equal(run.state, 'completed', run.error); }
  await until(() => cards(f, first).find(c => c.includes('定时任务「早间 CI」') && c.includes('甲群：CI 正常。')));
  await until(() => cards(f, second).find(c => c.includes('定时任务「晚间 Issue」') && c.includes('乙群：今天有 2 个新 Issue。')));
  assert.ok(!cards(f, first).some(c => c.includes('乙群')) && !cards(f, second).some(c => c.includes('甲群')));
  const turns = async id => (await channelAll(f.h.store, "SELECT service_role_id FROM channel_service_turns WHERE chat_id=? AND source_message LIKE 'schedule:%'", id));
  assert.deepEqual([(await turns(first.id)).length, (await turns(second.id)).length], [1, 1]);
  // In the second group a member asks to move "this timer" to 10:00: the assistant sees only this group's.
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', second.id));
  assert.equal((await f.admin('/api/channels/chats/' + second.id + '/service-binding', 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, level: 'comment', expected_revision: binding.revision })).status, 200);
  scriptedModel(f, [['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'list' } }], done => ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'update', id: done[0].schedules[0].id, cron: '0 10 * * 1-5' } }],
    done => `已改到 10:00，下次运行 ${new Date(done[1].schedule.next_at).toISOString()}`]);
  const ask = inGroup('把这个定时改到 10 点', 'ou_carol'); ask.event.message.chat_id = 'oc_group_second';
  const row = await finished(f.h, (await post(f.h, f.id, ask)).value.operation_id); assert.equal(row.state, 'completed', row.error);
  const listedHere = JSON.parse(f.requests.at(-1).messages.find(m => m.role === 'tool').content);
  assert.deepEqual(listedHere.schedules.map(s => s.id), [evening.id]);
  const moved = (await channelGet(f.h.store, 'SELECT * FROM channel_schedules WHERE id=?', evening.id)), kept = (await channelGet(f.h.store, 'SELECT * FROM channel_schedules WHERE id=?', morning.id));
  assert.deepEqual([moved.cron, moved.timezone, moved.state, moved.revision], ['0 10 * * 1-5', 'Asia/Shanghai', 'active', evening.revision + 1]);
  assert.equal(new Date(moved.next_at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' }), '10:00');
  assert.deepEqual([kept.cron, kept.revision], ['0 9 * * *', morning.revision]);
  await until(() => cards(f, second).find(c => c.includes('已改到 10:00')));
});

test('two writers cannot both update one schedule revision, and a live owner blocks a second run', async t => {
  const f = await channelFixture(t), chat = await privateChat(f);
  const { id, revision } = (await timer(f.admin, chat)).value.schedule;
  const path = '/api/channels/schedules/' + id;
  const raced = await Promise.all([true, false].map(enabled => f.admin(path, 'PATCH', { expected_revision: revision, enabled })));
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
  assert.equal(raced.find(r => r.status === 409).value.error, 'channel_schedule_revision_conflict');
  const gate = Promise.withResolvers(), schedules = f.service.schedules;
  const previous = schedules.execute;
  schedules.execute = async (_row, run) => { await gate.promise; await schedules.finish(run, 'silent', null); };
  try {
    const results = await Promise.all([1, 2].map(() => f.admin(path + '/run', 'POST', {})));
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    assert.equal(results.find(r => r.status === 409).value.error, 'channel_schedule_running');
    await schedules.recover();
    assert.deepEqual((await runs(f, id)).map(row => row.state), ['running']);
  } finally {
    gate.resolve();
    await schedules.drain();
    schedules.execute = previous;
  }
});

test('one-shot (run_at) timers validate future times, fire once, complete on success/silence/misfire, and reactivate when re-edited', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const group = await boundGroup(f, ['101']);
  const now = { value: Date.UTC(2026, 11, 15, 6, 0, 0) }; // 2026-12-15 14:00:00 Asia/Shanghai
  f.service.schedules.clock = () => now.value;

  // Validation: past, invalid, and mutually exclusive combinations are refused with clear codes.
  assert.equal((await timer(f.admin, group, { cron: undefined, run_at: now.value - 60000 })).value.error, 'channel_schedule_run_at_past');
  assert.equal((await timer(f.admin, group, { cron: undefined, run_at: '2026-12-15T14:00:00+08:00' })).value.error, 'channel_schedule_run_at_past');
  assert.equal((await timer(f.admin, group, { cron: undefined, run_at: 'not-a-timestamp' })).value.error, 'channel_schedule_run_at_invalid');
  assert.equal((await timer(f.admin, group, { cron: '0 9 * * *', run_at: now.value + 3600_000 })).value.error, 'channel_schedule_recurrence_required');
  assert.equal((await timer(f.admin, group, { cron: undefined, interval_minutes: 10, run_at: now.value + 3600_000 })).value.error, 'channel_schedule_recurrence_required');

  // Preview accepts naive wall-clock in timezone and returns the single planned epoch ms.
  const expectedAt = Date.UTC(2026, 11, 15, 7, 30, 0); // 15:30 Asia/Shanghai
  const preview = await f.admin('/api/channels/schedules/preview', 'POST', { timezone: 'Asia/Shanghai', run_at: '2026-12-15T15:30' });
  assert.equal(preview.status, 201, JSON.stringify(preview.value));
  assert.deepEqual(preview.value.future, [expectedAt]);

  // Create via API with naive wall-clock string; check rendered fields.
  const created = await timer(f.admin, group, { name: '发版复查', prompt: '检查发版是否稳定并汇报。', cron: undefined, run_at: '2026-12-15T15:30' });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const s = created.value.schedule;
  assert.deepEqual({ cron: s.cron, interval: s.interval_minutes, run_at: s.run_at, next_at: s.next_at, future: s.future, state: s.state },
    { cron: null, interval: null, run_at: expectedAt, next_at: expectedAt, future: [expectedAt], state: 'active' });

  // Manual runNow before the scheduled time runs once without completing or clearing next_at.
  scriptedModel(f, ['手动预检：一切正常。']);
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).status, 201);
  assert.equal((await settled(f, s.id)).state, 'completed');
  const afterManual = await channelGet(f.h.store, 'SELECT state,next_at,run_at FROM channel_schedules WHERE id=?', s.id);
  assert.deepEqual({ ...afterManual }, { state: 'active', next_at: expectedAt, run_at: expectedAt });

  // Concurrent ticks at run_at claim only one timer run, clear next_at atomically, deliver final reply, and complete the schedule.
  scriptedModel(f, ['一次性发版复查：全部服务健康。']);
  now.value = expectedAt + 1000;
  await Promise.all([f.service.schedules.tick(), f.service.schedules.tick()]);
  await f.service.schedules.drain();
  const timerRuns = (await runs(f, s.id)).filter(r => r.trigger === 'timer');
  assert.equal(timerRuns.length, 1);
  assert.equal(timerRuns[0].state, 'completed', timerRuns[0].error);
  await until(() => cards(f, group).find(c => c.includes('一次性发版复查：全部服务健康')));
  const completedRow = await channelGet(f.h.store, 'SELECT state,reason,next_at,run_at FROM channel_schedules WHERE id=?', s.id);
  assert.deepEqual({ ...completedRow }, { state: 'completed', reason: null, next_at: null, run_at: expectedAt });
  // Subsequent ticks never fire again.
  now.value += 60_000;
  await f.service.schedules.tick();
  assert.equal((await runs(f, s.id)).filter(r => r.trigger === 'timer').length, 1);

  // Pause/resume on a completed one-shot timer is refused cleanly; manual runNow still works and preserves completed state.
  const revCompleted = (await channelGet(f.h.store, 'SELECT revision FROM channel_schedules WHERE id=?', s.id)).revision;
  assert.equal((await f.admin('/api/channels/schedules/' + s.id, 'PATCH', { expected_revision: revCompleted, enabled: true })).value.error, 'channel_schedule_completed');
  assert.equal((await f.admin('/api/channels/schedules/' + s.id, 'PATCH', { expected_revision: revCompleted, enabled: false })).value.error, 'channel_schedule_completed');
  scriptedModel(f, ['再次手动运行完成。']);
  assert.equal((await f.admin('/api/channels/schedules/' + s.id + '/run', 'POST', {})).status, 201);
  await f.service.schedules.drain();
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', s.id)).state, 'completed');

  // Re-editing a completed one-shot timer with a new future run_at reactivates it; switching to cron also works.
  const nextRunAt = now.value + 3600_000;
  const reactivated = await f.admin('/api/channels/schedules/' + s.id, 'PATCH', {
    expected_revision: revCompleted, name: '发版复查', prompt: '检查发版是否稳定并汇报。', timezone: 'Asia/Shanghai', run_at: nextRunAt,
  });
  assert.equal(reactivated.status, 200, JSON.stringify(reactivated.value));
  assert.equal(reactivated.value.schedule.state, 'active');
  assert.equal(reactivated.value.schedule.next_at, nextRunAt);
  // Silent one-shot completion also transitions to completed.
  scriptedModel(f, ['']);
  now.value = nextRunAt + 1000;
  await f.service.schedules.tick();
  await f.service.schedules.drain();
  assert.equal((await runs(f, s.id)).at(-1).state, 'silent');
  assert.equal((await channelGet(f.h.store, 'SELECT state,reason,next_at FROM channel_schedules WHERE id=?', s.id)).state, 'completed');

  // Missed one-shot timer (past 10-minute grace window) skips and transitions to completed with reason=channel_schedule_missed.
  const missedAt = now.value + 60_000;
  const missedCreated = await timer(f.admin, group, { name: '错过的一次性检查', prompt: '检查日志。', cron: undefined, run_at: missedAt });
  assert.equal(missedCreated.status, 201);
  const mId = missedCreated.value.schedule.id;
  now.value = missedAt + 20 * 60_000;
  await f.service.schedules.tick();
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,error FROM channel_schedule_runs WHERE schedule_id=?', mId)) },
    { state: 'skipped', error: 'channel_schedule_missed' });
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,reason,next_at FROM channel_schedules WHERE id=?', mId)) },
    { state: 'completed', reason: 'channel_schedule_missed', next_at: null });

  // Editing the missed/completed timer via conversation_schedules (switching to cron without explicit enabled) reactivates it and clears reason.
  const binding = await channelGet(f.h.store, 'SELECT id FROM channel_service_bindings WHERE chat_id=?', group.id);
  const switched = await f.service.schedules.conversation(group.id, { binding: binding.id }, { action: 'update', id: mId, cron: '0 10 * * *' });
  assert.equal(switched.schedule.state, 'active');
  assert.equal(switched.schedule.reason, null);
  assert.equal(switched.schedule.cron, '0 10 * * *');
  assert.equal(switched.schedule.run_at, null);
  assert.ok(switched.schedule.next_at > now.value);

  // Pausing a one-shot timer before its run_at, letting run_at pass, then trying to resume refuses with channel_schedule_run_at_past.
  const pausedAt = now.value + 60_000;
  const pausedCreated = (await timer(f.admin, group, { name: '待暂停一次性', prompt: '检查。', cron: undefined, run_at: pausedAt })).value.schedule;
  const pausedRes = (await f.admin('/api/channels/schedules/' + pausedCreated.id, 'PATCH', { expected_revision: pausedCreated.revision, enabled: false })).value.schedule;
  assert.equal(pausedRes.state, 'paused');
  now.value = pausedAt + 5000;
  assert.equal((await f.admin('/api/channels/schedules/' + pausedCreated.id, 'PATCH', { expected_revision: pausedRes.revision, enabled: true })).value.error, 'channel_schedule_run_at_past');
});

test('conversation_schedules and group_schedules expose native run_at guidance and create one-shot timers', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const chat = await privateChat(f);
  const group = await boundGroup(f, ['101']);
  const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();

  // Group chat: assistant creates a one-shot timer with run_at via platform_call feishu/schedules.
  let describedGroupSched;
  scriptedModel(f, [
    ['platform_call', { action: 'describe', endpoint: 'feishu/schedules' }],
    done => { describedGroupSched = done[0]; return ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'create', name: '14点复查', prompt: '检查 PR 状态并汇报。', run_at: futureIso } }]; },
    done => `已设置一次性复查，计划时间 ${new Date(done[1].schedule.run_at).toISOString()}`,
  ]);
  const groupRow = await finished(f.h, (await post(f.h, f.id, inGroup('两小时后帮我检查一次 PR 状态', 'ou_alice'))).value.operation_id);
  assert.equal(groupRow.state, 'completed', groupRow.error);
  assert.ok(describedGroupSched.arguments_schema.properties.run_at, 'feishu/schedules exposes run_at parameter');
  assert.match(describedGroupSched.description, /run_at.*one-shot/i);
  assert.match(describedGroupSched.description, /never simulate a one-shot timer with a yearly cron/i);
  assert.match(f.requests.at(-1).messages[0].content, /always use run_at directly rather than a yearly cron/i);

  // Private chat: management assistant creates a one-shot private timer via conversation_schedules and a group one-shot via group_schedules.
  scriptedModel(f, [
    ['conversation_schedules', { action: 'create', name: '私聊提醒', prompt: '提醒我看 CI。', run_at: futureIso }],
    ['group_schedules', { action: 'create', group_id: group.id, name: '群一次性提醒', prompt: '群里提醒发版检查。', run_at: futureIso }],
    done => `私聊与群一次性定时均已创建（${done[0].schedule.id} / ${done[1].schedule.id}）`,
  ]);
  const dmRow = await finished(f.h, (await post(f.h, f.id, envelope('两小时后私聊和群里各提醒一次'))).value.operation_id);
  assert.equal(dmRow.state, 'completed', dmRow.error);
  const groupSchedulesTool = f.requests.at(-1).tools.find(tool => tool.function.name === 'group_schedules');
  assert.ok(groupSchedulesTool.function.parameters.properties.run_at, 'group_schedules exposes run_at parameter');
  assert.match(groupSchedulesTool.function.description, /never fake a one-shot timer with a yearly cron/i);
  assert.match(f.requests.at(-1).messages[0].content, /one-shot future run_at/i);
  const dmTimers = (await f.admin('/api/channels/chats/' + chat.id + '/schedules')).value.schedules;
  assert.equal(dmTimers.length, 1);
  assert.equal(dmTimers[0].run_at, Date.parse(futureIso));
  const groupTimers = (await f.admin('/api/channels/chats/' + group.id + '/schedules')).value.schedules;
  assert.equal(groupTimers.length, 2);
  assert.ok(groupTimers.every(item => item.run_at === Date.parse(futureIso)));
});

test('in-flight schedule runs survive self-delete, self-pause and self-update and deliver final results without alerting maintainers', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  // 1. Group recurring timer deletes itself during its own run: run completes, message delivers, zero maintainer alerts.
  const selfDelete = (await timer(f.admin, group, { name: '巡检自删', prompt: '发现目标已完成后删除本定时任务并汇报。', cron: '0 9 * * *' })).value.schedule;
  scriptedModel(f, [
    ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'delete', id: selfDelete.id } }],
    '目标已完成，我已自动删除本巡检任务。',
  ]);
  const at1 = Date.now() - 1000; await due(f, selfDelete.id, at1);
  await f.service.schedules.tick();
  const run1 = await settled(f, selfDelete.id, 'timer:' + at1);
  assert.equal(run1.state, 'completed', run1.error);
  assert.equal(run1.error, null);
  await until(() => cards(f, group).find(c => c.includes('目标已完成，我已自动删除本巡检任务')));
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', selfDelete.id)).state, 'deleted');
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
  assert.ok(!cards(f, dm).some(c => c.includes('群聊助手异常告警')));

  // 2. Group recurring timer pauses itself during its own run: run completes and delivers final report cleanly.
  const selfPause = (await timer(f.admin, group, { name: '巡检自停', prompt: '完成后暂停本定时任务并汇报。', cron: '0 10 * * *' })).value.schedule;
  scriptedModel(f, [
    ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'pause', id: selfPause.id } }],
    '本轮达标，已暂停后续巡检。',
  ]);
  const at2 = Date.now() - 1000; await due(f, selfPause.id, at2);
  await f.service.schedules.tick();
  const run2 = await settled(f, selfPause.id, 'timer:' + at2);
  assert.equal(run2.state, 'completed', run2.error);
  await until(() => cards(f, group).find(c => c.includes('本轮达标，已暂停后续巡检')));
  assert.equal((await channelGet(f.h.store, 'SELECT state,reason FROM channel_schedules WHERE id=?', selfPause.id)).state, 'paused');

  // 3. Group one-shot timer reschedules itself to a new future run_at mid-run: finish() must NOT clobber it to completed!
  const rescheduleTarget = Date.now() + 3 * 3600_000;
  const selfReschedule = (await timer(f.admin, group, { name: '一次延期', prompt: '若未就绪则改到 3 小时后再查。', cron: undefined, run_at: Date.now() + 60_000 })).value.schedule;
  scriptedModel(f, [
    ['platform_call', { action: 'call', endpoint: 'feishu/schedules', arguments: { action: 'update', id: selfReschedule.id, run_at: rescheduleTarget } }],
    'PR 尚未合入，已改期至 3 小时后再次检查。',
  ]);
  const at3 = Date.now() - 1000; await due(f, selfReschedule.id, at3);
  await f.service.schedules.tick();
  const run3 = await settled(f, selfReschedule.id, 'timer:' + at3);
  assert.equal(run3.state, 'completed', run3.error);
  await until(() => cards(f, group).find(c => c.includes('PR 尚未合入，已改期至 3 小时后再次检查')));
  const rescheduledRow = await channelGet(f.h.store, 'SELECT state,run_at,next_at FROM channel_schedules WHERE id=?', selfReschedule.id);
  assert.deepEqual({ ...rescheduledRow }, { state: 'active', run_at: rescheduleTarget, next_at: rescheduleTarget });

  // 4. Private chat timer deletes itself via conversation_schedules during its own run and still delivers its final reply.
  const dmSelfDelete = (await timer(f.admin, dm, { name: '私聊巡检自删', prompt: '完成后删除自己并汇报。', cron: '0 11 * * *' })).value.schedule;
  scriptedModel(f, [
    ['conversation_schedules', { action: 'delete', id: dmSelfDelete.id }],
    '私聊检查已完成并清理定时任务。',
  ]);
  const at4 = Date.now() - 1000; await due(f, dmSelfDelete.id, at4);
  await f.service.schedules.tick();
  const run4 = await settled(f, dmSelfDelete.id, 'timer:' + at4);
  assert.equal(run4.state, 'completed', run4.error);
  await until(() => cards(f, dm).find(c => c.includes('私聊检查已完成并清理定时任务')));
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_schedules WHERE id=?', dmSelfDelete.id)).state, 'deleted');
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
});

test('authority revocation, binding changes and manual console stop still strictly abort schedule runs and delivery without false alerts', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  // 1. Mid-run group binding edit (scope/prompt change -> binding_revision/fence moves) aborts the run cleanly and sends no alert.
  const s1 = (await timer(f.admin, group, { name: '边界变更测试', prompt: '检查仓库状态。', cron: '0 9 * * *' })).value.schedule;
  let holdBinding = Promise.withResolvers();
  const origListProjects = f.service.serviceBindings.reach.bind(f.service.serviceBindings);
  let calls = 0;
  f.modelState.respond = async (body, res) => {
    calls++;
    if (calls === 1) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_projects', arguments: '{}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      return;
    }
    await holdBinding.promise;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '不应送达的旧范围报告' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  };
  const beforeSent = cards(f, group).length;
  assert.equal((await f.admin('/api/channels/schedules/' + s1.id + '/run', 'POST', {})).status, 201);
  await until(() => calls === 2);
  const binding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id);
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] }, prompt: '更新后的提示词', enabled: true, expected_revision: binding.revision,
  })).status, 200);
  holdBinding.resolve();
  const failed1 = await settled(f, s1.id);
  assert.equal(failed1.state, 'failed');
  assert.equal(failed1.error, 'conversation_source_changed');
  await f.service.tick();
  assert.equal(cards(f, group).length, beforeSent);
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);
  f.service.serviceBindings.reach = origListProjects;

  // 2. Manual console stop on a running group schedule turn aborts delivery and triggers no maintainer alert.
  const s2 = (await timer(f.admin, group, { name: '手动停止测试', prompt: '长时间巡检。', cron: '0 10 * * *' })).value.schedule;
  let stopGate = Promise.withResolvers();
  let stoppedModelCalled = false;
  f.modelState.respond = async (_body, res) => {
    stoppedModelCalled = true;
    await stopGate.promise;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '不应发出的已停止结果' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  };
  t.after(() => stopGate.resolve());
  const beforeStopSent = cards(f, group).length;
  assert.equal((await f.admin('/api/channels/schedules/' + s2.id + '/run', 'POST', {})).status, 201);
  await until(() => stoppedModelCalled);
  const runningTurn = await until(async () => channelGet(f.h.store, "SELECT * FROM channel_service_turns WHERE chat_id=? AND state='running'", group.id));
  const stopRes = await f.admin(`/api/channels/chats/${group.id}/service-turns/${runningTurn.id}/stop`, 'POST', {});
  assert.equal(stopRes.status, 201, JSON.stringify(stopRes.value));
  stopGate.resolve();
  const stoppedRun = await settled(f, s2.id);
  assert.equal(stoppedRun.state, 'failed');
  assert.equal(stoppedRun.error, 'conversation_stopped');
  await f.service.tick();
  assert.equal(cards(f, group).length, beforeStopSent);
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);

  // 3. guardDelivery still rejects delivery if authorization_revision changes before send (private chat) or binding changes (group).
  const dmSched = (await timer(f.admin, dm, { name: '投递校验', prompt: '私聊汇报。', cron: '0 11 * * *' })).value.schedule;
  clearInterval(f.service.timer);
  scriptedModel(f, ['不应送达的旧权限私聊报告']);
  const dmSentBefore = cards(f, dm).length;
  assert.equal((await f.admin('/api/channels/schedules/' + dmSched.id + '/run', 'POST', {})).status, 201);
  const dmRun = await settled(f, dmSched.id);
  assert.equal(dmRun.state, 'completed');
  // Bump the owner's authorization_revision before outbox delivery runs.
  await seed(f.h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', f.principal);
  await f.service.tick();
  assert.equal(cards(f, dm).length, dmSentBefore);
  const blockedOutbox = await channelGet(f.h.store, 'SELECT state,last_error FROM channel_outbox WHERE id=?', dmRun.outbox_id);
  assert.equal(blockedOutbox.state, 'failed');
  assert.equal(blockedOutbox.last_error, 'authorization_changed');
});
