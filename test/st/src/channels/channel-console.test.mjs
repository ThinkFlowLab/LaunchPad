import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, boundGroup, privateChat, bindFixture, repositoryAssistant, scriptedModel, inGroup, envelope, post, finished, until, credentials } from '../../../fixtures/channel-fixture.mjs';
import { testPassword } from '../../../fixtures/helpers.mjs';
import { loadConsole } from '../../../fixtures/console-page.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';
import { TaskError } from '../../../../dist/agent/common.js';
test('group names migrate, fill existing views and refresh without changing chat or assistant revisions', async t => {
  const f = await channelFixture(t), chat = await boundGroup(f), path = `/api/channels/chats/${chat.id}/name`;
  await seed(f.h.store, "UPDATE channel_connectors SET tenant_name='Fixture enterprise' WHERE id=?", f.id);
  const before = { ...(await channelGet(f.h.store, 'SELECT * FROM channel_chats WHERE id=?', chat.id)) };
  // Binding the group read its name once (#1360).
  assert.equal(before.display_name, '项目讨论群'); assert.equal(f.wire.state.chatRequests.length, 1);
  await seed(f.h.store, "UPDATE channel_chats SET display_name='' WHERE id=?", chat.id);
  assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '');
  const list = await f.admin('/api/channels/conversations');
  assert.equal(list.value.conversations[0].display_name, ''); assert.equal(f.wire.state.chatRequests.length, 1, 'listing reads only local metadata');
  f.wire.state.chatName = '  研发讨论群  ';
  const named = await f.admin(path, 'POST', {}); assert.equal(named.status, 201, JSON.stringify(named.value));
  assert.equal(named.value.display_name, '研发讨论群'); assert.equal(named.value.tenant_name, 'Fixture enterprise');
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT * FROM channel_chats WHERE id=?', chat.id)) }, { ...before, display_name: '研发讨论群' });
  assert.equal((await f.service.serviceBindings.get(chat.id)).revision, 1);
  assert.equal((await f.admin('/api/channels/conversations')).value.conversations[0].display_name, '研发讨论群');
  const bindings = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(bindings.bindings[0].chat.display_name, '研发讨论群');
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/timeline`)).value.chat.display_name, '研发讨论群');
  assert.doesNotMatch(JSON.stringify(named.value), /description|fixture-only-access-token/);
  for (const [code, name] of [[99991672, 'ignored'], [0, ''], [999, 'ignored']]) {
    f.wire.state.chatCode = code; f.wire.state.chatName = name;
    assert.ok((await f.admin(path, 'POST', {})).status >= 400);
    assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '研发讨论群');
  }
});

test('group name refresh checks group visibility before provider access and again after asynchronous lookup', async t => {
  const f = await channelFixture(t), chat = await boundGroup(f, ['101']), reader = await f.member('name-reader', {});
  const route = `/api/channels/chats/${chat.id}/name`, bound = f.wire.state.chatRequests.length;
  // The name binding read (#1360) stays whenever a later refresh is refused.
  f.wire.state.chatName = '改名后的群';
  assert.equal((await reader.client(route, 'POST', {})).status, 403); assert.equal(f.wire.state.chatRequests.length, bound);
  await bindFixture(f.h, f.id, reader.id, 'ou_name_reader');
  const quiet = inGroup('pick this group', 'ou_name_reader'); quiet.event.message.mentions = []; await post(f.h, f.id, quiet);
  assert.equal((await reader.client(route, 'POST', {})).status, 403); assert.equal(f.wire.state.chatRequests.length, bound);
  assert.equal((await f.admin('/api/project-admin-assignments', 'PUT', { user_id: reader.id, repository_ids: ['101'], organization_ids: [] })).status, 200);
  await reader.client('/api/auth/me');
  let release; f.wire.state.chatGate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const pending = reader.client(route, 'POST', {}); await until(() => f.wire.state.chatRequests.length === bound + 1);
  assert.equal((await f.admin('/api/project-admin-assignments', 'PUT', { user_id: reader.id, repository_ids: [], organization_ids: [] })).status, 200);
  release();
  assert.equal((await pending).status, 403);
  assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '项目讨论群');
  f.wire.state.chatGate = new Promise(resolve => { release = resolve; });
  const changed = f.admin(route, 'POST', {}); await until(() => f.wire.state.chatRequests.length === bound + 2);
  await seed(f.h.store, 'UPDATE channel_connectors SET revision=revision+1 WHERE id=?', f.id); release();
  assert.equal((await changed).status, 409);
  assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '项目讨论群');
});

test('private conversation names require the exact active owner binding and keep the robot enterprise distinct', async t => {
  const f = await channelFixture(t), chat = await privateChat(f);
  await seed(f.h.store, "UPDATE channel_connectors SET tenant_name='Fixture enterprise' WHERE id=?", f.id);
  await seed(f.h.store, "UPDATE external_identities SET display_name='张小明' WHERE principal_id=?", f.principal);
  const read = async () => (await f.admin('/api/channels/employees')).value.personal_chats[0];
  assert.equal((await read()).display_name, '张小明'); assert.equal((await read()).tenant_name, 'Fixture enterprise');
  assert.equal((await read()).can_refresh_name, false, 'an external member cannot be queried with this installation token');
  await seed(f.h.store, 'UPDATE channel_personal_owners SET actor_tenant=? WHERE chat_id=?', 'install-tenant', chat.id);
  assert.equal((await read()).display_name, '', 'a name from a different tenant cannot label this chat');
  await bindFixture(f.h, f.id, f.principal, 'ou_alice', 'install-tenant');
  const identity = copyGet(f.h.store, "SELECT id FROM external_identities WHERE external_tenant='install-tenant'");
  assert.equal((await read()).can_refresh_name, true);
  assert.equal((await f.admin('/api/channels/bindings/' + identity.id + '/name', 'POST', {})).status, 201);
  assert.equal((await read()).display_name, '张小明');
  assert.equal((await f.admin('/api/channels/conversations')).value.conversations[0].display_name, '张小明');
  await seed(f.h.store, 'UPDATE external_identities SET expires_at=0 WHERE id=?', identity.id);
  assert.equal((await read()).display_name, ''); assert.equal((await read()).can_refresh_name, false);
  assert.equal((await f.admin('/api/channels/bindings/' + identity.id + '/name', 'POST', {})).status, 404);
});

test('conversation console enforces strict personal/in-group isolation without platform.manage bypass and exposes super-admin global debug API', async t => {
  const f = await channelFixture(t), group = await boundGroup(f, ['101', '102']), mine = await privateChat(f);
  const password = testPassword(), created = await f.admin('/api/users', 'POST', { username: 'console-member', password, repository_ids: ['101'] });
  assert.equal(created.status, 201);
  const member = f.h.client(); assert.equal((await member('/api/auth/login', 'POST', { username: 'console-member', password })).status, 200);
  const principal = (await member('/api/auth/me')).value.id;
  await bindFixture(f.h, f.id, principal, 'ou_member');
  const theirs = await privateChat(f, 'ou_member', principal, 'oc_member');
  // Regular /api/channels/conversations strictly isolates super_admin to own DM + groups they belong to (excludes theirs!).
  const adminList = await f.admin('/api/channels/conversations');
  assert.equal(adminList.status, 200); assert.deepEqual(new Set(adminList.value.conversations.map(c => c.id)), new Set([mine.id, group.id]));
  for (const section of ['timeline', 'tasks', 'conversation', 'messages']) assert.equal((await f.admin(`/api/channels/chats/${theirs.id}/${section}`)).status, 403);
  // Super-admin global debug endpoint sees all platform conversations including others' private chats.
  const adminDebugList = await f.admin('/api/channels/admin/conversations');
  assert.equal(adminDebugList.status, 200);
  assert.equal(adminDebugList.value.admin_view, true);
  assert.deepEqual(new Set(adminDebugList.value.conversations.map(c => c.id)), new Set([mine.id, group.id, theirs.id]));
  for (const section of ['timeline', 'tasks', 'conversation', 'messages']) assert.equal((await f.admin(`/api/channels/admin/conversations/${theirs.id}/${section}`)).status, 200);
  // Non-super-admin cannot access /api/channels/admin/conversations*.
  assert.equal((await member('/api/channels/admin/conversations')).status, 403);
  assert.equal((await member(`/api/channels/admin/conversations/${theirs.id}/timeline`)).status, 403);
  // Member is not in group (ou_member not in wire.state.members), so only sees own private chat.
  const list = await member('/api/channels/conversations'); assert.equal(list.status, 200);
  assert.deepEqual(list.value.conversations.map(c => c.id), [theirs.id]);
  for (const section of ['timeline', 'tasks']) assert.equal((await member(`/api/channels/chats/${group.id}/${section}`)).status, 403);
  assert.equal((await member(`/api/channels/chats/${mine.id}/timeline`)).status, 403);
  assert.equal((await member('/api/channels/conversations?offset=NaN')).status, 400);
  await seed(f.h.store, "UPDATE external_identities SET status='revoked' WHERE principal_id=? AND provider='feishu'", principal);
  const revoked = await member('/api/channels/conversations'); assert.equal(revoked.status, 200, JSON.stringify(revoked.value)); assert.deepEqual(revoked.value.conversations, []);
  await seed(f.h.store, "UPDATE external_identities SET status='active' WHERE principal_id=? AND provider='feishu'", principal);
  await seed(f.h.store, 'UPDATE channel_connectors SET enabled=0 WHERE id=?', f.id);
  const inactive = await member('/api/channels/conversations'); assert.equal(inactive.status, 200); assert.deepEqual(inactive.value.conversations, []);
  // Super-admin global debug still reads chats when connector is disabled, whereas regular list returns empty.
  assert.deepEqual((await f.admin('/api/channels/conversations')).value.conversations, []);
  assert.deepEqual(new Set((await f.admin('/api/channels/admin/conversations')).value.conversations.map(c => c.id)), new Set([mine.id, group.id, theirs.id]));
});

test('timeline pages newest messages without duplication and keeps tombstones and sensitive text redacted', async t => {
  const f = await channelFixture(t), chat = await boundGroup(f), now = Date.now() - 20000;
  await seed(f.h.store, "UPDATE external_identities SET display_name='张小明' WHERE principal_id=? AND provider='feishu'", f.principal);
  for (let i = 0; i < 110; i++) await f.service.ledger.merge(chat, { message_id: 'page-' + String(i).padStart(3, '0'), sender_id: 'ou_member', sender_tenant: 'actor-tenant', sender_type: 'user', message_type: 'text',
    created_at: now, updated_at: now, content: 'discussion ' + i, raw_content: '{}', parent_id: '', root_id: '', thread_id: '', deleted: i === 100 }, 'history');
  await f.service.ledger.merge(chat, { message_id: 'sensitive', sender_id: 'ou_member', sender_tenant: 'actor-tenant', sender_type: 'user', message_type: 'text',
    created_at: now + 1, updated_at: now + 1, content: '/confirm never-expose-this', raw_content: '/confirm never-expose-this', parent_id: '', root_id: '', thread_id: '', deleted: false }, 'history');
  let cursor = '', ids = [], pages = [];
  do {
    const result = await f.admin(`/api/channels/chats/${chat.id}/timeline${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`);
    assert.equal(result.status, 200, JSON.stringify(result.value)); pages.push(result.value);
    ids.push(...result.value.messages.map(m => m.message_id)); cursor = result.value.next_cursor;
  } while (cursor);
  assert.equal(new Set(ids).size, ids.length); assert.equal(ids.filter(id => id.startsWith('page-')).length, 110);
  assert.ok(pages[0].messages.find(m => m.message_id === 'sensitive'));
  assert.ok(!JSON.stringify(pages).includes('never-expose-this'));
  assert.equal(pages.flatMap(p => p.messages).find(m => m.sender_id === 'ou_alice').sender_name, '张小明');
  assert.equal(pages.flatMap(p => p.messages).find(m => m.message_id === 'page-100').content, '[消息已撤回]');
  const other = await boundGroup(f, ['101'], 'oc_other');
  assert.equal((await f.admin(`/api/channels/chats/${other.id}/timeline?cursor=${encodeURIComponent(pages[0].next_cursor)}`)).status, 400);
});

test('assistant steps stay linked to their chat, paginated and erased with local history', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f); const chat = await boundGroup(f);
  scriptedModel(f, [['platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '正在核对当前项目。' } }], ['list_projects', {}], '当前项目已核对。']);
  const receipt = await post(f.h, f.id, inGroup('查看项目范围', 'ou_bob'));
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');
  await until(async () => (await channelGet(f.h.store, "SELECT state FROM channel_outbox WHERE idempotency_key LIKE '%:stage:1'")), row => row?.state === 'sent');
  const timeline = await f.admin(`/api/channels/chats/${chat.id}/timeline`), turn = timeline.value.conversation.turns[0];
  assert.equal(turn.messages[0].text, '正在核对当前项目。'); assert.equal(turn.messages[0].delivery.state, 'sent');
  const steps = await f.admin(`/api/channels/chats/${chat.id}/turns/${turn.id}`);
  assert.equal(steps.status, 200); assert.ok(steps.value.events.some(e => e.type === 'tool_call' && e.name === 'list_projects'));
  assert.ok(steps.value.events.some(e => e.type === 'tool_result')); assert.equal(steps.value.events.at(-1).type, 'done');
  assert.ok(steps.value.events.every(e => !e.arguments && !e.result && !e.reasoning));
  for (let i = 0; i < 105; i++) await seed(f.h.store, "INSERT INTO channel_service_events(turn_id,type,name,created_at) VALUES(?,'tool_result','list_projects',?)", turn.id, Date.now());
  const page1 = (await f.admin(`/api/channels/chats/${chat.id}/turns/${turn.id}`)).value;
  const page2 = (await f.admin(`/api/channels/chats/${chat.id}/turns/${turn.id}?after=${page1.next_after}`)).value;
  assert.equal(page1.events.length, 100); assert.ok(page1.has_more); assert.ok(page2.events.length > 0);
  assert.ok(page2.events[0].sequence > page1.events.at(-1).sequence);
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
  const stale = (await f.admin(`/api/channels/chats/${chat.id}/turns/${turn.id}`)).value;
  assert.ok(stale.events.length > 0); assert.equal(stale.stale_source, undefined);
  const otherChat = await boundGroup(f, ['101'], 'oc_other_steps');
  assert.equal((await f.admin(`/api/channels/chats/${otherChat.id}/turns/${turn.id}`)).status, 404);
  await f.service.ledger.cleanup(chat.id, Date.now(), (await channelGet(f.h.store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_events WHERE turn_id=?', turn.id)).n, 0);
});

test('conversation own task history remains visible across service binding source changes', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f); const chat = await boundGroup(f);
  const binding = (await f.service.serviceBindings.get(chat.id)), id = 'a'.repeat(48);
  await seed(f.h.store, `INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at)
    VALUES(?,'repository-assistant','channel',?,?,?,'核对文档','completed',?,?,?)`, id, binding.id, binding.principal_id, (await f.service.serviceBindings.fence(chat.id)),
    f.h.store.secrets.seal({ rounds: [{ instruction: '核对', conclusion: '证据已找到。', at: Date.now() }] }, 'own-task:' + id), Date.now(), Date.now());
  let result = await f.admin(`/api/channels/chats/${chat.id}/tasks`); assert.equal(result.status, 200);
  assert.equal(result.value.own_tasks[0].last_conclusion, '证据已找到。');
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
  result = await f.admin(`/api/channels/chats/${chat.id}/tasks`); assert.equal(result.value.own_tasks[0].last_conclusion, '证据已找到。');
});

test('a project task delegated by the group is linked to its conversation and disappears when its source changes', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create' });
  const chat = await boundGroup(f);
  scriptedModel(f, [['platform_call', { action: 'call', endpoint: 'tasks/create', arguments: { repository: 'agent-test-zone/admin-fixture-101', request: '核对群助手的页面入口并给出报告',
    contract: { goal: '核对群助手的入口', scope: ['static/channels.js'], criteria: ['报告包含实际路径'], endpoint: '提交核对报告' } } }], '任务已交给项目团队。']);
  const receipt = await post(f.h, f.id, inGroup('请创建项目任务核对页面入口', 'ou_bob'));
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');
  const related = await f.admin(`/api/channels/chats/${chat.id}/tasks`);
  assert.equal(related.status, 200, JSON.stringify(related.value)); assert.equal(related.value.tasks.length, 1);
  const task = related.value.tasks[0]; assert.equal(task.project_id, '101'); assert.match(task.summary, /核对群助手/);
  assert.equal((await f.admin('/api/tasks/' + task.id)).status, 200);
  assert.equal(related.value.next_offset, null);
  const member = await f.member('conversation-owner', { repository_ids: ['101', '201'] });
  const principal = (await member.client('/api/auth/me')).value.id;
  await bindFixture(f.h, f.id, principal, 'ou_bob');
  const transfer = await f.admin(`/api/channels/chats/${chat.id}/service-binding/owner`, 'PUT', { owner_id: principal, expected_revision: 1 });
  assert.equal(transfer.status, 200, JSON.stringify(transfer.value));
  assert.equal((await member.client(`/api/channels/chats/${chat.id}/tasks`)).value.tasks.length, 1);
  const tenant = copyGet(f.h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='201'").tenant_id;
  assert.equal((await member.client('/api/identity/tenant', 'POST', { tenant_id: tenant })).status, 201);
  const narrowed = await member.client(`/api/channels/chats/${chat.id}/tasks`);
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.value)); assert.deepEqual(narrowed.value.tasks, []);
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/tasks`)).value.tasks.length, 1);
});

test('private turns keep delivery facts and own task history after the local source changes', async t => {
  const f = await channelFixture(t); scriptedModel(f, [['send_message', { text: '正在读取本人私聊的项目。' }], '私聊中核对当前项目。']);
  const receipt = await post(f.h, f.id, envelope('请核对当前项目'));
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');
  await until(async () => (await channelGet(f.h.store, "SELECT state FROM channel_outbox WHERE idempotency_key=?", receipt.value.operation_id + ':result')), row => row?.state === 'sent');
  const chat = (await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_type='p2p'"));
  const timeline = (await f.admin(`/api/channels/chats/${chat.id}/timeline`)).value, conversation = timeline.conversation;
  assert.equal(conversation.turns[0].messages[0].text, '正在读取本人私聊的项目。');
  assert.equal(conversation.turns[0].messages[0].delivery.state, 'sent');
  assert.equal(conversation.turns[0].state, 'completed'); assert.equal(conversation.mode, 'management'); assert.equal(conversation.turns[0].delivery.state, 'sent');
  const id = 'b'.repeat(48);
  await seed(f.h.store, `INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at)
    VALUES(?,'management-assistant','management',?,?,?,'私聊独立任务','completed',?,?,?)`, id, conversation.management_conversation_id, f.principal,
    String((await f.admin('/api/identity')).value.actor.authorization_revision), f.h.store.secrets.seal({ rounds: [] }, 'own-task:' + id), Date.now(), Date.now());
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/tasks`)).value.own_tasks.length, 1);
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
  const stale = (await f.admin(`/api/channels/chats/${chat.id}/timeline`)).value;
  assert.equal(stale.conversation.management_conversation_id, conversation.management_conversation_id);
  assert.equal(stale.conversation.turns[0].reply, '私聊中核对当前项目。');
  assert.equal(stale.conversation.turns[0].messages[0].text, '正在读取本人私聊的项目。');
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/tasks`)).value.own_tasks.length, 1);
});


test('whole-chat membership access keeps historical group replies visible across scope changes while model input stays fenced and removal revokes visibility', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  f.wire.state.members.push(
    { member_id_type: 'open_id', member_id: 'ou_old', tenant_key: 'actor-tenant' },
    { member_id_type: 'open_id', member_id: 'ou_next', tenant_key: 'actor-tenant' },
  );
  const chat = await boundGroup(f, ['101']);
  scriptedModel(f, [['platform_call', { action: 'call', endpoint: 'feishu/send_message', arguments: { text: '旧范围的执行进展。' } }], ['list_projects', {}], '旧范围的完整历史回答。']);
  const first = await post(f.h, f.id, inGroup('核对原范围')); assert.equal((await finished(f.h, first.value.operation_id)).state, 'completed');
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_outbox WHERE idempotency_key=?', first.value.operation_id + ':business-result')), row => row?.state === 'sent');
  const old = await f.member('old-scope-viewer', { repository_ids: ['101'] }), next = await f.member('new-scope-viewer', { repository_ids: ['102'] });
  await bindFixture(f.h, f.id, old.id, 'ou_old');
  await bindFixture(f.h, f.id, next.id, 'ou_next');
  assert.equal((await old.client(`/api/channels/chats/${chat.id}/timeline`)).status, 200);
  const binding = (await f.service.serviceBindings.get(chat.id));
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/service-binding`, 'PUT', { scope: { kind: 'repositories', repositories: ['102'] }, enabled: true, expected_revision: binding.revision })).status, 200);
  // Changing binding scope revokes old's management/sync rights, while in-group membership keeps read-only visibility until removed from Feishu group.
  const oldAfterScope = await old.client(`/api/channels/chats/${chat.id}/timeline`);
  assert.equal(oldAfterScope.status, 200);
  assert.equal(oldAfterScope.value.chat.can_sync, false);
  assert.equal(oldAfterScope.value.chat.can_refresh_name, false);
  // Removing old from the Feishu group immediately invalidates channel_audiences and revokes visibility.
  f.wire.state.members = f.wire.state.members.filter(m => m.member_id !== 'ou_old');
  const removedEvent = envelope('', { header: { event_type: 'im.chat.member.user.deleted_v1' } });
  removedEvent.event = { chat_id: chat.chat_id, users: [{ user_id: { open_id: 'ou_old' } }] };
  assert.equal((await post(f.h, f.id, removedEvent)).status, 200);
  assert.equal((await old.client(`/api/channels/chats/${chat.id}/timeline`)).status, 403);
  assert.ok(!(await old.client('/api/channels/conversations')).value.conversations.some(c => c.id === chat.id));
  const timeline = await next.client(`/api/channels/chats/${chat.id}/timeline`); assert.equal(timeline.status, 200, JSON.stringify(timeline.value));
  const turn = timeline.value.conversation.turns[0];
  assert.equal(turn.reply, '旧范围的完整历史回答。'); assert.equal(turn.messages[0].text, '旧范围的执行进展。'); assert.equal(turn.stale_source, undefined);
  assert.ok(timeline.value.messages.some(m => m.content.includes('旧范围的完整历史回答')));
  assert.ok((await next.client(`/api/channels/chats/${chat.id}/messages`)).value.messages.some(m => m.content.includes('旧范围的完整历史回答')));
  assert.ok((await next.client(`/api/channels/chats/${chat.id}/turns/${turn.id}`)).value.events.some(e => e.type === 'tool_call'));
  f.modelState.respond = async (body, res) => {
    assert.ok(!JSON.stringify(body).includes('旧范围的完整历史回答。'), 'console access does not widen the assistant runtime history');
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '按当前范围继续。' } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
  };
  assert.equal((await finished(f.h, (await post(f.h, f.id, inGroup('按新范围继续'))).value.operation_id)).state, 'completed');
});

test('platform managers read another owner’s complete private history only via admin debug API across authorization changes and session rotation without acting as the owner', async t => {
  const f = await channelFixture(t), owner = await f.member('private-history-owner', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, owner.id, 'ou_history_owner');
  const send = content => post(f.h, f.id, envelope(content, { sender: { sender_id: { open_id: 'ou_history_owner' } }, message: { chat_id: 'oc_history_owner' } }));
  scriptedModel(f, [['send_message', { text: '第一轮的进展。' }], '第一轮的回答。']);
  const first = await send('第一轮的问题'); assert.equal((await finished(f.h, first.value.operation_id)).state, 'completed');
  const chat = (await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_history_owner'"));
  const firstView = (await owner.client(`/api/channels/chats/${chat.id}/conversation`)).value;
  await seed(f.h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', owner.id);
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
  scriptedModel(f, ['会话轮换后的回答。']);
  const second = await send('第二轮的问题'); assert.equal((await finished(f.h, second.value.operation_id)).state, 'completed');
  scriptedModel(f, ['管理员自己的回答。']);
  assert.equal((await finished(f.h, (await post(f.h, f.id, envelope('另一个私聊的请求'))).value.operation_id)).state, 'completed');
  // Regular /api/channels/conversations* denies super_admin from seeing another user's private chat.
  assert.ok(!(await f.admin('/api/channels/conversations')).value.conversations.some(c => c.id === chat.id));
  assert.equal((await f.admin(`/api/channels/chats/${chat.id}/timeline`)).status, 403);
  // Super-admin global debug API reads the full diagnostic history without acting as the owner.
  const actual = (await f.admin(`/api/channels/admin/conversations/${chat.id}/timeline`)).value;
  assert.equal(actual.admin_view, true);
  assert.equal(actual.conversation.turns.length, 2, JSON.stringify(actual));
  assert.deepEqual(new Set(actual.conversation.turns.map(t => t.reply)), new Set(['第一轮的回答。', '会话轮换后的回答。']));
  assert.equal(actual.conversation.can_continue, false); assert.equal(actual.chat.can_refresh_name, false); assert.equal(actual.chat.binding_id, null);
  assert.notEqual(actual.conversation.management_conversation_id, firstView.management_conversation_id);
  const firstTurn = actual.conversation.turns.find(t => t.reply === '第一轮的回答。'); assert.equal(firstTurn.messages[0].text, '第一轮的进展。');
  assert.ok((await f.admin(`/api/channels/admin/conversations/${chat.id}/turns/${firstTurn.id}`)).value.events.length > 0);
  assert.ok((await f.admin(`/api/channels/admin/conversations/${chat.id}/events?turn_id=${firstTurn.id}`)).value.events.length > 0);
  const own = (await owner.client(`/api/channels/chats/${chat.id}/conversation`)).value; assert.equal(own.turns.length, 2); assert.equal(own.can_continue, true);
  const stranger = await f.member('private-history-stranger', { repository_ids: ['101'] });
  for (const part of ['timeline', 'conversation', 'messages', 'tasks']) {
    assert.equal((await stranger.client(`/api/channels/chats/${chat.id}/${part}`)).status, 403);
    assert.equal((await stranger.client(`/api/channels/admin/conversations/${chat.id}/${part}`)).status, 403);
  }
  assert.equal((await f.admin('/api/management/conversations/' + actual.conversation.management_conversation_id)).status, 404);
  await seed(f.h.store, 'UPDATE channel_connectors SET enabled=0 WHERE id=?', f.id);
  assert.equal((await f.admin(`/api/channels/admin/conversations/${chat.id}/timeline`)).value.conversation.turns.length, 2);
  assert.ok((await f.admin('/api/channels/admin/conversations')).value.conversations.some(c => c.id === chat.id));
});

// #870: a missing Feishu name used to be looked up again on every draw, because the only state the console kept was the
// render it started in. The page is driven here as the browser runs it (`static/channels.js` in the console sandbox), so
// the number that counts is the provider-side one: each POST the page starts reaches the fixture's Feishu transport.
// What the page decides, counted on the page's own side: a slow fixture cannot hide a lookup it started, and a redraw
// that starts none leaves the number where it was.
const nameLookups = page => page.run('globalThis.__nameLookups.length');
const pendingLookups = page => page.run('channelNameRequests.size');
const settle = async page => {
  let last = -1, quiet = 0;
  while (quiet < 5) {
    await new Promise(resolve => setTimeout(resolve, 10));
    const now = nameLookups(page);
    if (now === last && pendingLookups(page) === 0) quiet += 1; else { quiet = 0; last = now; }
  }
  return last;
};
const consoleAgainst = f => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'],
    async (method, path, body) => { const response = await f.admin(path, method, body); return [response.status, response.value]; });
  page.run('globalThis.__nameLookups = []; const countedNameRequest = channelNameRequest; channelNameRequest = route => { globalThis.__nameLookups.push(route); return countedNameRequest(route); };');
  return page;
};
// The reader of a console page: the fixture's own session, as the console script's `api()` asks it.
const signInSandbox = page => page.run("me = { role: 'super_admin', csrf_token: 'fixture-csrf' }; renderVersion = 0;");

test('a refused name lookup is tried once per chat, not on every redraw, and the button still retries it (#870)', async t => {
  const f = await channelFixture(t);
  f.wire.state.chatCode = 99991672; // the app is missing the contact scope, so the provider refuses every lookup
  // Binding still succeeds when its name lookup (#1360) is refused; the chat stays without a name.
  const chat = await boundGroup(f), bound = f.wire.state.chatRequests.length;
  assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '', 'the fixture chat starts without a name');
  const page = consoleAgainst(f), profile = JSON.stringify({ ...chat, can_refresh_name: true });
  signInSandbox(page);
  page.run(`var chat = ${profile};`);
  const draw = async () => { page.run('renderVersion++; var box = channelProfileDetails(chat)'); await settle(page); };
  await draw();
  assert.equal(nameLookups(page), 1, 'the first draw reads the missing name once');
  await until(() => f.wire.state.chatRequests.length, count => count >= bound + 1);
  await draw(); await draw();
  assert.equal(nameLookups(page), 1, 'redrawing the same chat does not ask the provider again');
  const refresh = page.run('box.children.find(node => node.tagName === "BUTTON")');
  assert.ok(refresh, 'the details still offer the reader a retry');
  refresh.listeners.click[0]();
  await settle(page);
  assert.equal(nameLookups(page), 2, 'the reader can still retry by hand');
  await until(() => f.wire.state.chatRequests.length, count => count >= bound + 2);
  await draw();
  assert.equal(nameLookups(page), 2, 'and that failed retry is remembered too');
});

test('the group bindings section does not name every group again on each redraw (#870)', async t => {
  const f = await channelFixture(t);
  f.wire.state.chatCode = 99991672;
  const chat = await boundGroup(f), bound = f.wire.state.chatRequests.length;
  assert.equal((await channelGet(f.h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name, '', 'the fixture chat starts without a name');
  const page = consoleAgainst(f), data = (await f.admin('/api/channels/service-bindings')).value;
  signInSandbox(page);
  page.run(`var groupData = ${JSON.stringify(data)}, options = { targetChatId: "${chat.id}" };`);
  await page.run('buildGroupBindingEditor(groupData, options)');
  await settle(page);
  const attempts = nameLookups(page);
  assert.ok(attempts > 0, 'the group editor reads the missing name');
  await until(() => f.wire.state.chatRequests.length, count => count >= bound + 1);
  const requests = f.wire.state.chatRequests.length;
  page.run('renderVersion++; buildGroupBindingEditor(groupData, options); buildGroupBindingsList(groupData)');
  await settle(page);
  assert.equal(nameLookups(page), attempts, 'and a redraw of the editor or list does not read any name again');
  assert.equal(f.wire.state.chatRequests.length, requests, 'so the provider is not asked again either');
});

// #870: the personal binding row on the Feishu page is a third automatic entry: it enqueues its own refresh when the
// name is missing, and that entry has to remember a refusal as well.
test('the personal Feishu binding row reads a refused name once, not on every redraw (#870)', async t => {
  const f = await channelFixture(t);
  // Only a binding in the robot's own enterprise reads names (`can_read_name`); console tests bind there too.
  await seed(f.h.store, "UPDATE external_identities SET external_tenant='install-tenant' WHERE connector LIKE ?", f.id + ':%');
  f.wire.state.profileCode = 99991672; // the app is missing the contact scope, so the provider refuses every lookup
  const page = consoleAgainst(f);
  signInSandbox(page);
  const draw = async () => { page.run('renderVersion++; renderFeishuBindingsPage(document.getElementById("identity-feishu"), () => true)'); await settle(page); };
  await draw();
  assert.equal(nameLookups(page), 1, 'the first draw reads the missing personal name once');
  await until(() => f.wire.state.profileRequests.length, count => count >= 1);
  await draw();
  assert.equal(nameLookups(page), 1, 'redrawing the page does not look the refused name up again');
  assert.equal(f.wire.state.profileRequests.length, 1, 'and the provider is not asked a second time');
});

test('conversations list filters by connector_id with authorization isolation and timeline exposes sync/retention capabilities (#1228)', async t => {
  const f = await channelFixture(t), { admin, h, member, id } = f;
  const second = await admin('/api/channels/connectors', 'POST', {
    app_id: 'cli_second_console', application_type: 'enterprise', transport: 'http', enabled: true,
    credentials, expected_revision: 0,
  });
  assert.equal(second.status, 201, JSON.stringify(second.value));
  const secondId = second.value.connector_id;
  await seed(h.store, "UPDATE channel_connectors SET app_name='应用一',tenant_name='企业一' WHERE id=?", id);
  await seed(h.store, "UPDATE channel_connectors SET app_name='应用二',tenant_name='企业二' WHERE id=?", secondId);
  const chat1Post = await post(h, id, envelope('chat in app 1', { message: { chat_id: 'oc_app1', chat_type: 'group' } }));
  assert.equal(chat1Post.status, 200, JSON.stringify(chat1Post.value));
  await finished(h, chat1Post.value.operation_id);
  const chat2Post = await post(h, secondId, envelope('chat in app 2', { header: { app_id: 'cli_second_console' }, message: { chat_id: 'oc_app2', chat_type: 'group' } }));
  assert.equal(chat2Post.status, 200, JSON.stringify(chat2Post.value));
  await finished(h, chat2Post.value.operation_id);
  const chat1 = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE connector_id=? AND chat_id='oc_app1'", id));
  const chat2 = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE connector_id=? AND chat_id='oc_app2'", secondId));

  const filtered1 = await admin('/api/channels/conversations?connector_id=' + id);
  assert.equal(filtered1.status, 200);
  assert.deepEqual(filtered1.value.conversations.map(c => c.id), [chat1.id]);
  assert.equal(filtered1.value.conversations[0].connector_id, id);
  assert.deepEqual(filtered1.value.connector, { id, app_name: '应用一', tenant_name: '企业一' });

  // Admin has no Feishu binding on connector 2, so regular /api/channels/conversations omits chat2 while admin debug lists it.
  const regularFiltered2 = await admin('/api/channels/conversations?connector_id=' + secondId);
  assert.equal(regularFiltered2.status, 200);
  assert.deepEqual(regularFiltered2.value.conversations, []);
  const filtered2 = await admin('/api/channels/admin/conversations?connector_id=' + secondId + '&type=group');
  assert.equal(filtered2.status, 200);
  assert.deepEqual(filtered2.value.conversations.map(c => c.id), [chat2.id]);
  assert.deepEqual(filtered2.value.connector, { id: secondId, app_name: '应用二', tenant_name: '企业二' });
  assert.equal((await admin('/api/channels/admin/conversations?type=invalid')).status, 400);

  // An ordinary member with no chats in connector 2 cannot discover its name via connector_id filtering.
  const ordinary = await member('conv-filter-ordinary', { repository_ids: ['101'] });
  const ordinaryFiltered = await ordinary.client('/api/channels/conversations?connector_id=' + secondId);
  assert.equal(ordinaryFiltered.status, 200);
  assert.deepEqual(ordinaryFiltered.value.conversations, []);
  assert.equal(ordinaryFiltered.value.connector, null);

  // Timeline exposes revision, connector_id, can_sync, can_manage_retention and can_view_schedules accurately per role.
  const adminTimeline = await admin(`/api/channels/chats/${chat1.id}/timeline`);
  assert.equal(adminTimeline.status, 200);
  assert.equal(adminTimeline.value.chat.connector_id, id);
  assert.equal(adminTimeline.value.chat.revision, chat1.revision);
  assert.equal(adminTimeline.value.chat.can_sync, true);
  assert.equal(adminTimeline.value.chat.can_manage_retention, true);
  assert.equal(adminTimeline.value.chat.can_view_schedules, true);

  // Retention PUT/DELETE via admin debug endpoint return the bumped revision for subsequent optimistic updates.
  const retained = await admin(`/api/channels/admin/conversations/${chat1.id}/retention`, 'PUT', { days: 15, expected_revision: adminTimeline.value.chat.revision });
  assert.equal(retained.status, 200);
  assert.equal(retained.value.retention.days, 15);
  assert.equal(retained.value.revision, chat1.revision + 1);

  // Personal chat owner can view, sync and manage schedules on their own active chat, but cannot manage retention.
  await bindFixture(h, id, ordinary.id, 'ou_ordinary_p2p');
  const p2pPost = await post(h, id, envelope('hello', { sender: { sender_id: { open_id: 'ou_ordinary_p2p' } }, message: { chat_id: 'oc_ordinary_p2p', chat_type: 'p2p' } }));
  await finished(h, p2pPost.value.operation_id);
  const p2pChat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_ordinary_p2p'"));
  const ownerTimeline = await ordinary.client(`/api/channels/chats/${p2pChat.id}/timeline`);
  assert.equal(ownerTimeline.status, 200);
  assert.equal(ownerTimeline.value.chat.can_sync, true);
  assert.equal(ownerTimeline.value.chat.can_manage_retention, false);
  assert.equal(ownerTimeline.value.chat.can_view_schedules, true);
  assert.equal(ownerTimeline.value.chat.can_manage_schedules, true);
  assert.equal(ownerTimeline.value.chat.can_manage_subscriptions, true);

  // Disabling the connector turns regular /timeline to 403 and keeps admin debug timeline diagnostic (can_sync=false, can_view_schedules=true).
  await seed(h.store, 'UPDATE channel_connectors SET enabled=0 WHERE id=?', id);
  assert.equal((await admin(`/api/channels/chats/${chat1.id}/timeline`)).status, 403);
  const disabledAdminTimeline = await admin(`/api/channels/admin/conversations/${chat1.id}/timeline`);
  assert.equal(disabledAdminTimeline.status, 200);
  assert.equal(disabledAdminTimeline.value.chat.can_sync, false);
  assert.equal(disabledAdminTimeline.value.chat.can_view_schedules, true);
  assert.equal((await admin(`/api/channels/admin/conversations/${chat1.id}/schedules`)).status, 200);
  assert.equal((await admin(`/api/channels/admin/conversations/${chat1.id}/event-subscriptions`)).status, 200);
});

test('in-group non-admin member gets read-only visibility, per-repo task filtering, fine-grained flags and strict 403 on all mutations (#338)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { project_tasks: 'create' });
  const group = await boundGroup(f, ['101', '102']);
  scriptedModel(f, [
    ['platform_call', { action: 'call', endpoint: 'tasks/create', arguments: { repository: 'agent-test-zone/admin-fixture-101', request: '核对 101 仓库状态', contract: { goal: '核对 101', scope: ['README.md'], criteria: ['完成'], endpoint: '提交' } } }],
    ['platform_call', { action: 'call', endpoint: 'tasks/create', arguments: { repository: 'agent-test-zone/admin-fixture-102', request: '核对 102 仓库状态', contract: { goal: '核对 102', scope: ['README.md'], criteria: ['完成'], endpoint: '提交' } } }],
    '已分别为两个仓库创建任务。',
  ]);
  const receipt = await post(f.h, f.id, inGroup('请创建 101 和 102 的任务', 'ou_bob'));
  assert.equal((await finished(f.h, receipt.value.operation_id)).state, 'completed');

  // Configure a private system prompt on the binding to confirm read-only group members cannot read full binding config.
  const initialBinding = await f.service.serviceBindings.get(group.id);
  assert.equal((await f.admin(`/api/channels/chats/${group.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['101', '102'] },
    prompt: 'INTERNAL_SECRET_GROUP_PROMPT',
    enabled: true,
    expected_revision: initialBinding.revision,
  })).status, 200);

  // Ordinary read-only user with tasks.read ONLY on 101 (no config.write anywhere), bound to ou_bob (who is in group).
  const viewer = await f.member('readonly-group-member', { repository_ids: [] });
  const tenant101 = copyGet(f.h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  assert.equal((await f.admin('/api/identity/grants', 'POST', { principal_id: viewer.id, tenant_id: tenant101, project_id: '101', capabilities: ['tasks.read'] })).status, 201);
  await bindFixture(f.h, f.id, viewer.id, 'ou_bob');

  const list = await viewer.client('/api/channels/conversations');
  assert.equal(list.status, 200);
  const item = list.value.conversations.find(c => c.id === group.id);
  assert.ok(item, 'in-group non-admin member sees the group in regular list');
  assert.equal(item.can_manage, false);
  assert.equal(item.can_refresh_name, false);

  const timeline = await viewer.client(`/api/channels/chats/${group.id}/timeline`);
  assert.equal(timeline.status, 200, JSON.stringify(timeline.value));
  assert.equal(timeline.value.chat.can_manage, false);
  assert.equal(timeline.value.chat.can_stop, false);
  assert.equal(timeline.value.chat.can_sync, false);
  assert.equal(timeline.value.chat.can_refresh_name, false);
  assert.equal(timeline.value.chat.can_manage_schedules, false);
  assert.equal(timeline.value.chat.can_manage_subscriptions, false);
  assert.equal(timeline.value.chat.can_manage_retention, false);
  assert.equal(timeline.value.chat.can_view_schedules, false);
  assert.equal(timeline.value.chat.can_view_event_subscriptions, false);
  // Minimal safe binding projection only: never leak prompt, permissions, SSH targets, model api_url, usernames or reachability.
  const roBinding = timeline.value.conversation.binding;
  assert.deepEqual(Object.keys(roBinding).sort(), ['chat_id', 'enabled', 'id', 'model', 'scope']);
  assert.equal(roBinding.enabled, true);
  assert.equal(roBinding.prompt, undefined);
  assert.equal(roBinding.permissions, undefined);
  assert.equal(roBinding.ssh_targets, undefined);
  assert.equal(roBinding.owner, undefined);
  assert.equal(roBinding.configured_by, undefined);
  assert.equal(roBinding.reachable, undefined);
  assert.equal(roBinding.model?.api_url, undefined);
  assert.ok(typeof roBinding.model?.model_name === 'string' && roBinding.model.model_name.length > 0);
  const convDirect = await viewer.client(`/api/channels/chats/${group.id}/conversation`);
  assert.equal(convDirect.status, 200);
  assert.deepEqual(Object.keys(convDirect.value.binding).sort(), ['chat_id', 'enabled', 'id', 'model', 'scope']);
  assert.equal(convDirect.value.binding.prompt, undefined);
  // Managers / super-admin debug still receive the full binding configuration.
  const adminTimeline = await f.admin(`/api/channels/admin/conversations/${group.id}/timeline`);
  assert.equal(adminTimeline.status, 200);
  assert.equal(adminTimeline.value.conversation.binding.prompt, 'INTERNAL_SECRET_GROUP_PROMPT');
  assert.ok(adminTimeline.value.conversation.binding.permissions);
  assert.ok(adminTimeline.value.conversation.binding.model?.api_url);
  const turn = timeline.value.conversation.turns[0];
  assert.equal(turn.can_stop, false);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/turns/${turn.id}`)).status, 200);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/messages`)).status, 200);

  // Related tasks are strictly filtered by per-project tasks.read (only 101, never 102).
  const related = await viewer.client(`/api/channels/chats/${group.id}/tasks`);
  assert.equal(related.status, 200);
  assert.deepEqual(related.value.tasks.map(task => task.project_id), ['101']);

  // Every management / write action returns 403 for the ordinary member.
  const binding = await f.service.serviceBindings.get(group.id);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/service-turns/${turn.id}/stop`, 'POST', {})).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/sync`, 'POST', { full: true })).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/name`, 'POST', {})).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/service-binding`, 'PUT', { scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: binding.revision })).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/schedules`)).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/schedules`, 'POST', { name: 'x', prompt: 'x', timezone: 'UTC', interval_minutes: 10 })).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/event-subscriptions`)).status, 403);
  assert.equal((await viewer.client(`/api/channels/chats/${group.id}/retention`, 'PUT', { days: 7, expected_revision: group.revision })).status, 403);
  assert.equal((await viewer.client('/api/channels/admin/conversations')).status, 403);
  assert.equal((await viewer.client(`/api/channels/admin/conversations/${group.id}/timeline`)).status, 403);
});

test('group visibility fails closed on missing scope/bot removal, deduplicates concurrent verifies, backs off failures and refreshes on audience_changed (#338)', async t => {
  const f = await channelFixture(t);
  const group = await boundGroup(f, ['101']);
  const outsider = await f.member('group-outsider', { repository_ids: ['101'] });
  // Unbound user (even with config.write on 101) cannot see the group.
  assert.equal((await outsider.client(`/api/channels/chats/${group.id}/timeline`)).status, 403);
  assert.deepEqual((await outsider.client('/api/channels/conversations')).value.conversations, []);

  // Expire cached audience and verify 3 concurrent /timeline requests trigger only 1 Feishu membership lookup (single-flight).
  await seed(f.h.store, 'UPDATE channel_audiences SET verified_until=0 WHERE chat_id=?', group.id);
  let releaseAudience;
  const audienceGate = new Promise(resolve => { releaseAudience = resolve; });
  let memberReads = 0;
  f.wire.state.audience = async url => {
    if (url.pathname.endsWith('/is_in_chat')) return Response.json({ code: 0, data: { is_in_chat: true } });
    memberReads++;
    await audienceGate;
    return Response.json({ code: 0, data: { items: f.wire.state.members, has_more: false } });
  };
  const concurrent = Promise.all([
    f.admin(`/api/channels/chats/${group.id}/timeline`),
    f.admin(`/api/channels/chats/${group.id}/timeline`),
    f.admin(`/api/channels/chats/${group.id}/timeline`),
  ]);
  await until(() => memberReads === 1);
  releaseAudience();
  const results = await concurrent;
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.equal(memberReads, 1, 'concurrent timeline reads share a single in-flight verify()');

  // Missing im:chat.members:read fails closed and backs off repeated list calls until audience_changed invalidates it.
  await seed(f.h.store, 'UPDATE channel_audiences SET verified_until=0,checked_at=0,last_error=NULL WHERE chat_id=?', group.id);
  let permReads = 0;
  f.wire.state.audience = url => {
    if (url.pathname.endsWith('/is_in_chat')) return Response.json({ code: 0, data: { is_in_chat: true } });
    permReads++;
    return Response.json({ code: 99991672 }, { status: 400 });
  };
  assert.deepEqual((await f.admin('/api/channels/conversations')).value.conversations, []);
  assert.equal(permReads, 1);
  // Second list call within backoff window skips Feishu API and still fails closed.
  assert.deepEqual((await f.admin('/api/channels/conversations')).value.conversations, []);
  assert.equal(permReads, 1, 'list backs off repeated failed audience checks');
  // Super-admin global debug still sees the group even when im:chat.members:read is missing.
  assert.ok((await f.admin('/api/channels/admin/conversations')).value.conversations.some(c => c.id === group.id));

  // Restore permission + send im.chat.member.user.added_v1 -> bypasses failure backoff and immediately restores visibility.
  f.wire.state.audience = null;
  const addedEvent = envelope('', { header: { event_type: 'im.chat.member.user.added_v1' } });
  addedEvent.event = { chat_id: group.chat_id, users: [{ user_id: { open_id: 'ou_alice' } }] };
  assert.equal((await post(f.h, f.id, addedEvent)).status, 200);
  assert.ok((await f.admin('/api/channels/conversations')).value.conversations.some(c => c.id === group.id));

  // Non-super-admin bound manager: sees daily link while in group, and immediately loses it (null) once deleted_v1 invalidates the snapshot.
  const memberManager = await f.member('group-member-manager', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, memberManager.id, 'ou_bob');
  assert.equal((await memberManager.client('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === group.id).conversation_url, `#/conversations/${group.id}`);
  f.wire.state.members = f.wire.state.members.filter(m => m.member_id !== 'ou_bob');
  const bobLeft = envelope('', { header: { event_type: 'im.chat.member.user.deleted_v1' } });
  bobLeft.event = { chat_id: group.chat_id, users: [{ user_id: { open_id: 'ou_bob' } }] };
  assert.equal((await post(f.h, f.id, bobLeft)).status, 200);
  assert.equal((await memberManager.client('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === group.id).conversation_url, null, 'removed non-super-admin manager gets null instead of a 403 daily link even when cache was invalidated');

  // Super_admin removed from Feishu group disappears from regular /api/channels/conversations immediately, while remaining in /api/channels/admin/conversations.
  const bindingsWhileMember = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === group.id);
  assert.equal(bindingsWhileMember.conversation_url, `#/conversations/${group.id}`);
  const outsiderBindings = (await outsider.client('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === group.id);
  assert.equal(outsiderBindings.conversation_url, null, 'non-super-admin outside the group gets no dead #/conversations link');
  f.wire.state.members = f.wire.state.members.filter(m => m.member_id !== 'ou_alice');
  const leftEvent = envelope('', { header: { event_type: 'im.chat.member.user.deleted_v1' } });
  leftEvent.event = { chat_id: group.chat_id, users: [{ user_id: { open_id: 'ou_alice' } }] };
  assert.equal((await post(f.h, f.id, leftEvent)).status, 200);
  assert.deepEqual((await f.admin('/api/channels/conversations')).value.conversations, []);
  assert.equal((await f.admin(`/api/channels/chats/${group.id}/timeline`)).status, 403);
  assert.ok((await f.admin('/api/channels/admin/conversations')).value.conversations.some(c => c.id === group.id));
  assert.equal((await f.admin(`/api/channels/admin/conversations/${group.id}/timeline`)).status, 200);
  const bindingsAfterLeave = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === group.id);
  assert.equal(bindingsAfterLeave.conversation_url, `#/settings/feishu/conversations/${group.id}`, 'super_admin outside the group routes to global debug page');
});

test('Feishu private conversation console exposes redacted failure details on turns and error/tool_error/model_retry steps without leaking payloads', async t => {
  const secretToken = 'sk-proj-secret1234567890abcdef';
  let injectDiskFull = false;
  const f = await channelFixture(t);
  const assistants = f.service.management.service.assistants;
  const origTurn = assistants.turn.bind(assistants);
  assistants.turn = options => {
    const computer = origTurn(options);
    const origSessionWorkspace = computer.sessionWorkspace.bind(computer);
    computer.sessionWorkspace = async (...args) => {
      if (injectDiskFull) {
        throw new TaskError('assistant_computer_disk_full', 'failed', `宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。（${secretToken}）`);
      }
      return origSessionWorkspace(...args);
    };
    return computer;
  };

  // 1. Real private DM turn failing with assistant_computer_disk_full:
  //    Feishu reply gets actionable Chinese copy, timeline/conversation expose error + redacted error_detail, and steps expose error + detail.
  injectDiskFull = true;
  const dmReceipt = await post(f.h, f.id, envelope('帮我查下今天构建失败原因'));
  assert.equal((await finished(f.h, dmReceipt.value.operation_id)).state, 'failed');
  await until(() => f.wire.sent.some(item => JSON.stringify(item.content).includes('系统设置 → 监控与存储')));
  const sentDmText = f.wire.sent.map(item => JSON.stringify(item.content)).join('\n');
  assert.match(sentDmText, /宿主机数据盘剩余空间低于安全预留/);
  assert.equal(sentDmText.includes(secretToken), false);

  const dmChat = await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_type='p2p'");
  const timeline = (await f.admin(`/api/channels/chats/${dmChat.id}/timeline`)).value;
  const dmTurn = timeline.conversation.turns[0];
  assert.equal(dmTurn.state, 'failed');
  assert.equal(dmTurn.error, 'assistant_computer_disk_full');
  assert.match(dmTurn.error_detail, /宿主机数据盘剩余空间低于安全预留.*\[REDACTED\]/);
  assert.equal(dmTurn.error_detail.includes(secretToken), false);
  assert.match(dmTurn.reply, /系统设置 → 监控与存储/);
  const convView = (await f.admin(`/api/channels/chats/${dmChat.id}/conversation`)).value;
  assert.equal(convView.turns[0].error, 'assistant_computer_disk_full');
  assert.equal(convView.turns[0].error_detail, dmTurn.error_detail);

  // Seed tool_call / tool_error / model_retry rows on the same management message to verify projection preserves safe metadata and omits payloads.
  await f.h.store.pg.sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES
    (${dmTurn.id}, 'tool_call', ${JSON.stringify({ name: 'management_command', call_id: 'c1', arguments: { secret_arg: 'DO_NOT_LEAK_ARGS' } })}, now()),
    (${dmTurn.id}, 'tool_error', ${JSON.stringify({ name: 'management_command', call_id: 'c1', error: 'capability_forbidden', detail: `权限不足（${secretToken}）`, result: 'DO_NOT_LEAK_RESULT' })}, now()),
    (${dmTurn.id}, 'model_retry', ${JSON.stringify({ retry: 2, retries: 5, error: 'model_unavailable', delay_ms: 500, detail: `上游超时（${secretToken}）` })}, now())`;

  const steps = (await f.admin(`/api/channels/chats/${dmChat.id}/turns/${dmTurn.id}`)).value;
  const serializedSteps = JSON.stringify(steps);
  assert.equal(serializedSteps.includes('DO_NOT_LEAK_ARGS'), false);
  assert.equal(serializedSteps.includes('DO_NOT_LEAK_RESULT'), false);
  assert.equal(serializedSteps.includes(secretToken), false);

  const errorStep = steps.events.find(e => e.type === 'error');
  assert.equal(errorStep.error, 'assistant_computer_disk_full');
  assert.match(errorStep.detail, /宿主机数据盘剩余空间低于安全预留.*\[REDACTED\]/);

  const toolErrStep = steps.events.find(e => e.type === 'tool_error');
  assert.equal(toolErrStep.name, 'management_command');
  assert.equal(toolErrStep.error, 'capability_forbidden');
  assert.match(toolErrStep.detail, /权限不足（\[REDACTED\]）/);
  assert.equal(toolErrStep.arguments, undefined);
  assert.equal(toolErrStep.result, undefined);

  const retryStep = steps.events.find(e => e.type === 'model_retry');
  assert.equal(retryStep.retry, 2);
  assert.equal(retryStep.retries, 5);
  assert.equal(retryStep.error, 'model_unavailable');
  assert.match(retryStep.detail, /上游超时（\[REDACTED\]）/);

  // 2. Group chat failed turn also attaches redacted error + detail onto its error step in turns/:turnId.
  injectDiskFull = false;
  await repositoryAssistant(f);
  const group = await boundGroup(f);
  injectDiskFull = true;
  const grpReceipt = await post(f.h, f.id, inGroup('群里查下状态', 'ou_bob'));
  assert.equal((await finished(f.h, grpReceipt.value.operation_id)).state, 'failed');
  const grpTimeline = (await f.admin(`/api/channels/chats/${group.id}/timeline`)).value;
  const grpTurn = grpTimeline.conversation.turns[0];
  assert.equal(grpTurn.error, 'assistant_computer_disk_full');
  assert.match(grpTurn.error_detail, /宿主机数据盘剩余空间低于安全预留.*\[REDACTED\]/);
  const grpSteps = (await f.admin(`/api/channels/chats/${group.id}/turns/${grpTurn.id}`)).value;
  const grpErrStep = grpSteps.events.find(e => e.type === 'error');
  assert.equal(grpErrStep.error, 'assistant_computer_disk_full');
  assert.match(grpErrStep.detail, /宿主机数据盘剩余空间低于安全预留.*\[REDACTED\]/);
  assert.equal(JSON.stringify(grpSteps).includes(secretToken), false);
});


