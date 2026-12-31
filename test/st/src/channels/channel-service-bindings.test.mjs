import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { channelFixture, connector, envelope, inGroup, post, until, bindFixture, shareAssistantModel } from '../../../fixtures/channel-fixture.mjs';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { repository } from '../../../fixtures/helpers.mjs';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { authorize, invalidate, resolvePrincipalActor, revision } from '../../../../dist/identity/authorization.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { assertManagedExecution } from '../../../../dist/tasks/management.js';
import { serviceRole } from '../../../../dist/service-roles/roles.js';
import { digest } from '../../../../dist/core/security.js';
import { ChannelServiceBindings } from '../../../../dist/channels/service-bindings.js';
import { serviceRolesApi } from '../../../../dist/service-roles/api.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { OwnTasks } from '../../../../dist/service-roles/own-tasks.js';
import { scriptedGroup } from '../../../fixtures/scripted-roles.mjs';
import { seed as seedTable, seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll, auditAll, auditGet } from '../../../fixtures/identity-copies.mjs';
import { serviceToolResultInlineBytes } from '../../../../dist/agent/tool-context.js';
import { builtinSkillFiles } from '../../../../dist/roles/builtin-skills.js';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';

// Groups bind one service role and one project scope (#312). All GitHub and Feishu traffic goes to local protocol fixtures.
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
async function github(t) {
  const state = { requests: [], pulls: { 'admin-fixture-101': [{ number: 7, title: 'Bind group assistants', state: 'open' }], 'admin-fixture-201': [{ number: 9, title: 'Foreign PR', state: 'open' }] } };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://local'), path = decodeURIComponent(url.pathname), body = raw ? JSON.parse(raw) : undefined;
    state.requests.push({ method: req.method, path, body });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    let match;
    if ((match = /^\/repos\/agent-test-zone\/(admin-fixture-\d+)\/installation$/.exec(path))) return send({ id: 55, account: { id: match[1].endsWith('201') ? 20 : 10, login: 'agent-test-zone' },
      permissions: { contents: 'read', issues: 'write', pull_requests: 'read', actions: 'write', checks: 'read', statuses: 'read', metadata: 'read' } });
    if (path === '/app/installations/55/access_tokens') return send({ token: 'fixture-read-token-' + state.requests.length, expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: body.permissions }, 201);
    const issuePath = '/repos/agent-test-zone/admin-fixture-101/issues/12';
    if (path === issuePath && req.method === 'GET') return send({ number: 12, user: { login: 'outside-author' }, state: 'open' });
    if (req.method === 'POST' && [issuePath + '/labels', issuePath + '/assignees'].includes(path)) return send(body);
    if (path === '/installation/token') return send({});
    if ((match = /^\/repositories\/(\d+)$/.exec(path))) return send({ id: Number(match[1]), full_name: 'agent-test-zone/admin-fixture-' + match[1], owner: { id: match[1] === '201' ? 20 : 10 }, default_branch: 'main' });
    if ((match = /^\/repos\/agent-test-zone\/(admin-fixture-\d+)\/pulls$/.exec(path))) return send(state.pulls[match[1]] ?? []);
    if ((match = /^\/repos\/agent-test-zone\/(admin-fixture-\d+)\/issues$/.exec(path)) && req.method === 'POST') return send({ id: 4400, number: 44, title: body.title, body: body.body, state: 'open', html_url: `https://github.com/agent-test-zone/${match[1]}/issues/44` }, 201);
    if ((match = /^\/repos\/agent-test-zone\/(admin-fixture-\d+)\/actions\/workflows\/nightly\.yml\/dispatches$/.exec(path)) && req.method === 'POST')
      return send({ workflow_run_id: 9001, run_url: `https://api.github.com/repos/agent-test-zone/${match[1]}/actions/runs/9001`, html_url: `https://github.com/agent-test-zone/${match[1]}/actions/runs/9001` });
    if (path === '/repos/agent-test-zone/admin-fixture-101/contents/src/channels/service.ts') return send({ type: 'file', encoding: 'base64', content: Buffer.from('export class ChannelService {}').toString('base64') });
    send({ message: 'unexpected fixture request ' + path }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}
const reply = (res, message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } })); };
const call = (res, name, args) => reply(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const platformCall = (res, endpoint, args = {}, action = 'call') => call(res, 'platform_call', action === 'call' ? { action, endpoint, arguments: args } : endpoint ? { action, endpoint } : { action });
const say = (res, content) => reply(res, { role: 'assistant', content });
const observations = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const done = (f, receipt) => until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id)), r => r && ['completed', 'failed'].includes(r.state));
const repo = id => 'agent-test-zone/admin-fixture-' + id;
function groupMessage(text, actor = 'ou_bob', chat = 'oc_group') { const e = inGroup(text, actor); e.event.message.chat_id = chat; return e; }
async function fixture(t, manager = undefined) {
  const gh = await github(t), f = await channelFixture(t, { githubUrl: gh.url }, manager), { h } = f;
  // Read tokens are minted only for a GitHub App installation.
  const account = copyGet(h.store, 'SELECT * FROM accounts WHERE id=?', f.a.id), secrets = h.store.secrets.open(account.credentials, 'account:' + account.id);
  await seedTable(h.store, "UPDATE accounts SET type='github_app',app_id='123',credentials=? WHERE id=?", h.store.secrets.seal({ ...secrets, token: undefined, private_key: key }, 'account:' + account.id), account.id);
  await shareAssistantModel(f);
  const discovery = groupMessage('Group discussion before binding', 'ou_alice'); discovery.event.message.mentions = []; await post(h, f.id, discovery);
  const chat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'"));
  // A new binding runs the scripted test driver, as the in-process fixture model needs (#1256; scripted-roles.mjs).
  const bind = async (input = {}, chatId = chat.id) => {
    const saved = await f.admin('/api/channels/chats/' + chatId + '/service-binding', 'PUT', {
      model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['101', '102'] }, participation: 'mentions', enabled: true, expected_revision: 0, ...input });
    if (saved.status === 200 && input.harness === undefined) await scriptedGroup(h.store, chatId);
    return saved;
  };
  /** Change what the group may do (#849, #1249): a level name, or individual items as the advanced editor sends them. */
  const setLevel = async (value, chatId = chat.id) => {
    const current = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === chatId);
    const scope = current.scope.organization ? { kind: 'organization', organization: current.scope.organization.id } : { kind: 'repositories', repositories: current.scope.repositories.map(r => r.id) };
    const result = await f.admin('/api/channels/chats/' + chatId + '/service-binding', 'PUT', { scope, participation: current.participation,
      enabled: true, expected_revision: current.revision, ...(typeof value === 'string' ? { level: value } : { permissions: value }) });
    assert.equal(result.status, 200, JSON.stringify(result.value)); return result.value;
  };
  return { ...f, gh, chat, bind, setLevel };
}
/** A platform user with config.write (and task access) on the given projects, resolved without a session tenant. */
async function maintainer(f, name, projects, open_id) {
  for (const project of projects) await knowledgeActor(f.h.store, name, project, ['config.write', 'tasks.read', 'tasks.write']);
  if (open_id) { await bindFixture(f.h, f.id, name, open_id); f.wire.state.members.push({ member_id_type: 'open_id', member_id: open_id, tenant_key: 'actor-tenant' }); }
  return resolvePrincipalActor(f.h.store, name, null);
}

/** A platform user with config.write over a whole organization (an organization admin), outside every group. */
async function organizationAdmin(f, name, tenant = 'github.com:10') {
  await seedTable(f.h.store, "INSERT OR IGNORE INTO users(id,username,password_hash,role) VALUES(?,?,?,'project_admin')", name, name, 'fixture-unused-password');
  await seedTable(f.h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
    VALUES(?,?,?,NULL,'tenant','org_admin',?,'explicit_delegation','fixture','explicit fixture grant',0)`, name + ':org', name, tenant, JSON.stringify(['config.write', 'tasks.read', 'tasks.write']));
  return resolvePrincipalActor(f.h.store, name, null);
}

test('the repository assistant answers any member across its repositories without choosing a project and refuses the rest', async t => {
  const f = await fixture(t), baseline = copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, offered = [];
  const bound = await f.bind(); assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.deepEqual(bound.value.reachable, [repo(101), repo(102)]);
  f.modelState.respond = async (body, res) => {
    offered.push(body.tools.map(tool => tool.function.name));
    const seen = observations(body);
    if (seen.length === 0) return call(res, 'list_projects', {});
    if (seen.length === 1) return call(res, 'github_read', { repository: repo(101), path: '/pulls?state=open' });
    if (seen.length === 2) return call(res, 'github_read', { repository: repo(201), path: '/pulls?state=open' });
    if (seen.length === 3) return call(res, 'github_read', { repository: repo(101), path: '/contents/src/channels/service.ts' });
    return say(res, 'admin-fixture-101 有 1 个未关闭的 PR：#7 Bind group assistants。admin-fixture-201 不在本群范围内。');
  };
  const message = groupMessage('bot 仓库最近有哪些未关闭的 PR？顺便解释一下 src/channels/service.ts 的作用'), receipt = await post(f.h, f.id, message);
  const row = await done(f, receipt); assert.equal(row.state, 'completed', row.error);
  const answer = await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('#7 Bind group assistants')));
  assert.equal(answer.msg_type, 'post', 'a group answer is native rich text');
  assert.ok(!JSON.stringify(answer.content).includes('登录后台查看'));
  const last = f.requests.at(-1), seen = observations(last);
  assert.deepEqual(seen[0].projects.map(p => p.repository), [repo(101), repo(102)]);
  assert.ok(seen[0].projects.every(p => !('id' in p) && p.url === 'https://github.com/' + p.repository));
  assert.equal(seen[1].repository, repo(101)); assert.equal(seen[1].result[0].number, 7);
  assert.equal(seen[2].error, 'repository_out_of_scope');
  assert.match(seen[3].result.content, /class ChannelService/);
  assert.ok(!f.gh.state.requests.some(r => r.path.includes('admin-fixture-201')), 'an out-of-scope repository is never requested');
  const minted = f.gh.state.requests.filter(r => r.path.endsWith('/access_tokens'));
  assert.equal(minted.length, 1); assert.ok(Object.values(minted[0].body.permissions).every(v => v === 'read')); assert.deepEqual(minted[0].body.repository_ids, [101]);
  assert.ok(f.gh.state.requests.some(r => r.method === 'DELETE' && r.path === '/installation/token'), 'read tokens are revoked after the turn');
  const tools = offered[0];
  for (const name of ['list_projects', 'github_read', 'github_search', 'read_job_log', 'search_conversation_history']) assert.ok(tools.includes(name), name);
  for (const name of ['list_project_tasks', 'manage_project_task', 'create_task', 'delegate_role', 'github_read_token']) assert.ok(!tools.includes(name), name);
  const system = last.messages[0].content, input = JSON.parse(last.messages[1].content);
  assert.match(system, /cannot create, delegate or assign work/); assert.ok(!JSON.stringify(input).includes('"101"'), 'no internal project IDs in the prompt');
  assert.deepEqual(input.context.scope.repositories, [repo(101), repo(102)]);
  // Billing: every request belongs to the group assistant and this conversation, none to a project when spanning multiple repos; the speaker never needed a binding.
  const requests = copyAll(f.h.store, 'SELECT * FROM model_requests WHERE conversation_id=?', f.chat.id);
  assert.equal(requests.length, 5); assert.ok(requests.every(r => r.repository_id === null && r.service_role_id === 'group-assistant' && r.task_id === null));
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_bob'").n, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, baseline);
  const view = (await f.admin('/api/channels/chats/' + f.chat.id + '/conversation')).value;
  assert.equal(view.mode, 'service'); assert.equal(view.turns[0].role_id, '群聊助手'); assert.match(view.turns[0].reply, /#7/); assert.equal(view.usage.requests, 5);
  const bindingView = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.equal(bindingView.usage.requests, 5);
  // A repeated delivery of the same event is deduplicated: no second model turn.
  assert.equal((await post(f.h, f.id, message)).value.duplicate, true);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns')).n, 1); assert.equal(f.requests.length, 5);
});

test('a rate-limited first GitHub read is reported as a rate limit and a read after the reset in the same turn succeeds (#1393)', async t => {
  const f = await fixture(t), bound = await f.bind(); assert.equal(bound.status, 200, JSON.stringify(bound.value));
  let reset;
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (seen.length === 0) {
      // Message dispatch and database work may take longer than the entire window. Control only the application clock.
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      reset = Date.now() + 1500;
      await seed(f.h.store, `INSERT INTO github_rate_limits(bucket,resource,kind,account_id,installation_id,quota,remaining,used,reset_at,observed_at)
        VALUES('installation:55','core','installation',?,'55',5000,0,5000,?,?)`, f.a.id, reset, new Date().toISOString());
      return call(res, 'github_read', { repository: repo(101), path: '/pulls?state=open' });
    }
    if (seen.length === 1) return call(res, 'github_search', { repository: repo(101), query: 'is:open' });
    if (seen.length === 2) {
      t.mock.timers.setTime(reset + 1);
      return call(res, 'github_read', { repository: repo(101), path: '/pulls?state=open' });
    }
    t.mock.timers.reset();
    return say(res, 'admin-fixture-101 有 1 个未关闭的 PR：#7 Bind group assistants。');
  };
  const row = await done(f, await post(f.h, f.id, groupMessage('bot 仓库最近有哪些未关闭的 PR？')));
  assert.equal(row.state, 'completed', row.error);
  const seen = observations(f.requests.at(-1));
  assert.ok(!JSON.stringify(seen).includes('github_read_token_required'), JSON.stringify(seen));
  assert.deepEqual(seen.map(o => o.error ?? null), ['github_rate_limited', 'github_rate_limited', null]);
  for (const limited of seen.slice(0, 2)) {
    assert.equal(limited.bucket, 'installation:55');
    assert.match(limited.detail, /本小时的请求额度已用完/); assert.match(limited.instruction, /credentials and permissions are fine/);
  }
  assert.ok(Math.abs(Date.parse(seen[0].reset_at) - reset) < 1000, seen[0].reset_at);
  assert.equal(seen[2].repository, repo(101)); assert.equal(seen[2].result[0].number, 7);
  // One token for the refused connection, none while the window stayed used up, one after it reset; both revoked.
  assert.equal(f.gh.state.requests.filter(r => r.path.endsWith('/access_tokens')).length, 2);
  assert.equal(f.gh.state.requests.filter(r => r.method === 'DELETE' && r.path === '/installation/token').length, 2);
});

test('binding needs a Feishu-bound maintainer in the group with config.write over every repository or the organization', async t => {
  const f = await fixture(t), { h, chat } = f, bindings = f.service.serviceBindings;
  const input = { model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: 0 };
  await assert.rejects(bindings.configure(await maintainer(f, 'unbound-maintainer', ['101']), chat.id, input), { code: 'external_binding_required' });
  await knowledgeActor(h.store, 'reader', '101', ['tasks.read']); await bindFixture(h, f.id, 'reader', 'ou_bob');
  await assert.rejects(bindings.configure(resolvePrincipalActor(h.store, 'reader', null), chat.id, input), { code: 'capability_forbidden' });
  const outsider = await maintainer(f, 'outsider', ['101']); await bindFixture(h, f.id, 'outsider', 'ou_outsider');
  await assert.rejects(bindings.configure(outsider, chat.id, input), { code: 'channel_employee_member_required' });
  const actor = await maintainer(f, 'maintainer', ['101'], 'ou_maintainer'), tenant = copyGet(h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  await assert.rejects(bindings.configure(actor, chat.id, { ...input, scope: { kind: 'repositories', repositories: ['101', '201'] } }), { code: 'capability_forbidden' });
  await assert.rejects(bindings.configure(actor, chat.id, { ...input, scope: { kind: 'organization', organization: tenant } }), { code: 'capability_forbidden' });
  // A group assistant runs only on Pi (#1337).
  for (const harness of ['icode', 'codex', 'claude_code']) await assert.rejects(bindings.configure(actor, chat.id, { ...input, harness }), { code: 'unknown_role_harness' });
  await assert.rejects(bindings.configure(actor, chat.id, { ...input, scope: { kind: 'repositories', repositories: [] } }), { code: 'channel_service_scope_invalid' });
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_bindings')).n, 0);
  const bound = await bindings.configure(actor, chat.id, { ...input, harness: 'pi' });
  assert.equal(bound.harness, 'pi');
  assert.equal(bound.state, 'active'); assert.deepEqual(bound.reachable, [repo(101)]); assert.equal(bound.configured_by, 'maintainer');
  await assert.rejects(bindings.configure(actor, chat.id, input), { code: 'channel_revision_conflict' });
  const binding = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings')), principal = copyGet(h.store, 'SELECT * FROM principals WHERE id=?', binding.principal_id);
  assert.equal(principal.kind, 'service'); assert.equal(principal.project_id, null);
  assert.deepEqual(copyAll(h.store, 'SELECT project_id,grantor_id,capabilities FROM scoped_grants WHERE principal_id=?', binding.principal_id)
    .map(g => [g.project_id, g.grantor_id, JSON.parse(g.capabilities)]), [['101', 'maintainer', ['tasks.read', 'knowledge.read']]]);
  // The binding principal never holds configuration, grant, knowledge write or schedule authority, nor any project outside its scope.
  const scoped = resolvePrincipalActor(h.store, binding.principal_id, null, '101');
  for (const capability of ['config.write', 'grants.manage', 'knowledge.write', 'schedules.manage', 'roles.edit']) assert.throws(() => authorize(scoped, capability, { project_id: '101' }), { code: 'capability_forbidden' });
  assert.throws(() => authorize(resolvePrincipalActor(h.store, binding.principal_id, null, '201'), 'tasks.read', { project_id: '201' }), { code: 'capability_forbidden' });
  // Someone else may not disable it unless they hold config.write over its whole scope.
  const other = await maintainer(f, 'other-maintainer', ['102'], 'ou_other');
  await assert.rejects(bindings.configure(other, chat.id, { enabled: false, expected_revision: 1 }), { code: 'channel_service_binding_forbidden' });
  // An organization binding needs organization-level config.write: a super administrator has it.
  const organization = await bindings.configure(resolvePrincipalActor(h.store, f.principal, null), chat.id, { ...input, scope: { kind: 'organization', organization: tenant }, expected_revision: 1 });
  assert.deepEqual(organization.reachable, [repo(101), repo(102)]); assert.equal(organization.scope.organization.id, tenant);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM scoped_grants WHERE principal_id=?', binding.principal_id).n, 1);
  assert.deepEqual((await auditAll(h.store, "SELECT action FROM audit WHERE action LIKE 'channel.service_binding.%' ORDER BY created_at")).map(a => a.action), ['channel.service_binding.configured', 'channel.service_binding.configured']);
  const listed = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(listed.bindings[0].scope.organization.name, 'agent-test-zone');
  assert.ok(listed.models.some(m => m.id === f.assistantModel.id));
  assert.ok(typeof listed.default_prompt === 'string' && listed.default_prompt.length > 0);
  assert.ok(listed.organizations.some(o => o.id === tenant));
  // A legacy employee can no longer be enabled; disabling one stays possible.
  assert.equal((await f.admin('/api/channels/chats/' + chat.id + '/employee', 'PUT', { project_id: '101', role_id: 'reviewer', capabilities: ['tasks.read'], enabled: true, expected_revision: 0 })).value.error, 'channel_employee_retired');
});

test('a group binding has an owner: other repository admins in the group cannot take it over; owner, organization and platform administrators change it; ownership transfers (#424)', async t => {
  const f = await fixture(t), { h, chat } = f, bindings = f.service.serviceBindings;
  const input = (revision, repositories = ['101'], extra = {}) => ({ model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories }, enabled: true, expected_revision: revision, ...extra });
  const state = async () => ({ ...(await channelGet(h.store, 'SELECT owner_id,configured_by,revision,participation,enabled FROM channel_service_bindings WHERE chat_id=?', chat.id)) });
  const owner = await maintainer(f, 'owner', ['101'], 'ou_owner');
  const bound = await bindings.configure(owner, chat.id, input(0));
  assert.deepEqual([bound.owner, bound.configured_by], ['owner', 'owner']);
  // Admins of another repository, or of the same one, in the group: no re-scope, change, disable or transfer.
  const intruder = await maintainer(f, 'intruder', ['102'], 'ou_intruder'), peer = await maintainer(f, 'peer', ['101'], 'ou_peer');
  for (const [actor, repositories] of [[intruder, ['102']], [peer, ['101']]]) {
    await assert.rejects(bindings.configure(actor, chat.id, input(1, repositories, { participation: 'all' })), { code: 'channel_service_binding_forbidden' });
    await assert.rejects(bindings.configure(actor, chat.id, { enabled: false, expected_revision: 1 }), { code: 'channel_service_binding_forbidden' });
    await assert.rejects(bindings.transfer(actor, chat.id, { owner_id: actor.principal_id, expected_revision: 1 }), { code: 'channel_service_binding_forbidden' });
  }
  assert.deepEqual((await state()), { owner_id: 'owner', configured_by: 'owner', revision: 1, participation: 'mentions', enabled: 1 });
  const spoken = groupMessage('Just chatting', 'ou_intruder'); spoken.event.message.mentions = []; await post(h, f.id, spoken);
  const intruderView = (await bindings.list(intruder)).bindings.find(b => b.chat_id === chat.id);
  assert.equal(intruderView, undefined, 'an old message does not grant access to the binding');
  const peerView = (await bindings.list(peer)).bindings.find(b => b.chat_id === chat.id);
  assert.deepEqual([peerView.can_manage, peerView.can_view, peerView.can_transfer], [false, true, false]);
  // The owner edits from inside the group, never beyond their own repositories.
  await assert.rejects(bindings.configure(owner, chat.id, input(1, ['101', '102'])), { code: 'capability_forbidden' });
  assert.equal((await bindings.configure(owner, chat.id, input(1, ['101'], { participation: 'questions' }))).participation, 'questions');
  // An organization admin changes it from outside the group; the owner stays.
  const org = await organizationAdmin(f, 'org-admin');
  const widened = await bindings.configure(org, chat.id, input(2, ['101', '102']));
  assert.deepEqual([widened.owner, widened.configured_by, widened.reachable], ['owner', 'org-admin', [repo(101), repo(102)]]);
  // Ownership goes from an administrator to someone who could configure the whole current scope; the revision stays.
  const both = await maintainer(f, 'both', ['101', '102'], 'ou_both');
  const listed = (await bindings.list(org)).bindings.find(b => b.chat_id === chat.id);
  assert.deepEqual([listed.can_manage, listed.can_transfer], [true, true]);
  const candidates = listed.owner_candidates.map(c => c.username);
  assert.ok(candidates.includes('both') && candidates.includes('org-admin')); assert.ok(!['owner', 'peer', 'intruder'].some(name => candidates.includes(name)));
  await assert.rejects(bindings.transfer(owner, chat.id, { owner_id: 'both', expected_revision: 3 }), { code: 'channel_service_binding_forbidden' });
  await assert.rejects(bindings.transfer(org, chat.id, { owner_id: 'peer', expected_revision: 3 }), { code: 'channel_service_owner_ineligible' });
  await assert.rejects(bindings.transfer(org, chat.id, { owner_id: 'both', expected_revision: 2 }), { code: 'channel_revision_conflict' });
  const transferred = await bindings.transfer(org, chat.id, { owner_id: 'both', expected_revision: 3 });
  assert.deepEqual([transferred.owner, transferred.revision], ['both', 3]);
  assert.equal((await f.admin('/api/channels/chats/' + chat.id + '/service-binding/owner', 'PUT', { owner_id: 'owner', expected_revision: 3 })).value.error, 'channel_service_owner_ineligible');
  await assert.rejects(bindings.configure(owner, chat.id, input(3)), { code: 'channel_service_binding_forbidden' });
  // An organization admin governs only bindings inside their organizations; a platform administrator governs every one.
  const platform = resolvePrincipalActor(h.store, f.principal, null);
  assert.equal((await bindings.configure(platform, chat.id, input(3, ['101', '201']))).owner, 'both');
  await assert.rejects(bindings.configure(org, chat.id, input(4)), { code: 'channel_service_binding_forbidden' });
  // A disabled binding keeps its owner: only the owner and its governors enable it again.
  assert.equal((await bindings.configure(platform, chat.id, { enabled: false, expected_revision: 4 })).state, 'disabled');
  await assert.rejects(bindings.configure(intruder, chat.id, input(5, ['102'])), { code: 'channel_service_binding_forbidden' });
  const restored = await bindings.configure(both, chat.id, input(5, ['101', '102']));
  assert.deepEqual([restored.state, restored.owner, restored.configured_by], ['active', 'both', 'both']);
  // Bindings from before owners existed are owned by their configurer.
  await seed(h.store, "UPDATE channel_service_bindings SET owner_id=''");
  await h.stop(); await h.start();
  assert.equal((await state()).owner_id, 'both');
});

test('a group reached through an organization app can only be scoped to that organization (#424)', async t => {
  const f = await fixture(t), { h } = f;
  await seed(h.store, "UPDATE channel_connectors SET owner_tenant='github.com:10' WHERE id=?", f.id);
  for (const scope of [{ kind: 'repositories', repositories: ['101', '201'] }, { kind: 'organization', organization: 'github.com:20' }])
    assert.equal((await f.bind({ scope })).value.error, 'channel_service_scope_outside_organization');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_bindings')).n, 0);
  const bound = await f.bind({ scope: { kind: 'organization', organization: 'github.com:10' } });
  assert.equal(bound.status, 200, JSON.stringify(bound.value)); assert.equal(bound.value.chat.organization, 'github.com:10');
  const listed = (await f.admin('/api/channels/service-bindings')).value;
  assert.deepEqual(listed.bindings.map(b => b.chat.organization), ['github.com:10']);
  assert.deepEqual(listed.projects.map(p => [p.id, p.organization]), [['101', 'github.com:10'], ['102', 'github.com:10'], ['201', 'github.com:20']]);
});

test('group candidates use current Feishu membership without a message and do not grant history or name updates', async t => {
  const f = await fixture(t), { h, wire } = f;
  const member = await f.member('silent-member', { repository_ids: ['101'] });
  await bindFixture(h, f.id, member.id, 'ou_silent', 'other-tenant');
  await bindFixture(h, f.id, member.id, 'ou_silent');
  const join = async (id, chat, app = 'cli_fixture', tenant = 'install-tenant') => {
    const event = envelope('', { header: { event_type: 'im.chat.member.bot.added_v1', app_id: app, tenant_key: tenant } });
    event.event = { chat_id: chat };
    assert.equal((await post(h, id, event)).status, 200);
    return (await channelGet(h.store, 'SELECT id FROM channel_chats WHERE chat_id=?', chat)).id;
  };
  const silent = await join(f.id, 'oc_silent');
  const other = await connector(f.admin, { app_id: 'cli_foreign', installation_tenant: 'foreign-tenant', owner_tenant: 'github.com:20' });
  await bindFixture(h, other, member.id, 'ou_silent', 'actor-tenant', 'cli_foreign');
  await join(other, 'oc_foreign', 'cli_foreign', 'foreign-tenant');
  const stale = groupMessage('A former member spoke here', 'ou_silent');
  stale.event.message.mentions = [];
  await post(h, f.id, stale);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_messages WHERE chat_id=?', silent)).n, 0);
  const base = '/api/channels/chats/' + silent, candidates = '/api/channels/service-bindings/candidates';
  const check = () => member.client(candidates);
  const save = () => member.client(base + '/service-binding', 'PUT', { enabled: true, expected_revision: 0,
    model_id: null, scope: { kind: 'repositories', repositories: ['101'] } });
  const grant = { member_id_type: 'open_id', member_id: 'ou_silent', tenant_key: 'actor-tenant' };
  let present = true, available = true;
  wire.state.audience = url => {
    if (url.pathname.endsWith('/is_in_chat')) return Response.json({ code: 0, data: { is_in_chat: true } });
    if (!available && url.pathname.includes('/oc_silent/')) return Response.json({ code: 99991672 }, { status: 400 });
    return Response.json({ code: 0, data: { items: present && url.pathname.includes('/oc_silent/') ? [grant] : [], has_more: false } });
  };
  const before = wire.state.audienceRequests.length;
  for (const path of ['/api/channels/service-bindings', '/api/channels/employees'])
    assert.equal((await member.client(path)).status, 200);
  assert.equal(wire.state.audienceRequests.length, before);
  let releaseName;
  wire.state.chatGate = new Promise(resolve => { releaseName = resolve; });
  const nameRequests = wire.state.chatRequests.length;
  const checking = check();
  try {
    await until(() => wire.state.chatRequests.length > nameRequests);
    const discussion = groupMessage('A different member is already discussing this', 'ou_bob', 'oc_silent');
    discussion.event.message.mentions = [];
    await post(h, f.id, discussion);
  } finally {
    releaseName();
    wire.state.chatGate = null;
  }
  const discovered = await checking;
  assert.equal(discovered.status, 200, JSON.stringify(discovered.value));
  assert.deepEqual(discovered.value.chats.map(c => [c.id, c.display_name, c.can_refresh_name]), [[silent, '项目讨论群', false]]);
  assert.ok(!wire.state.audienceRequests.some(url => url.includes('/oc_foreign/')));
  const nameReads = wire.state.chatRequests.length;
  assert.equal((await member.client(base + '/name', 'POST', {})).status, 403);
  assert.equal(wire.state.chatRequests.length, nameReads);
  // In-group member may read oc_silent read-only, while foreign/non-member groups remain denied and management actions stay 403.
  assert.equal((await member.client(base + '/timeline')).status, 200);
  assert.equal((await member.client(base + '/sync', 'POST', {})).status, 403);
  for (const route of ['/messages', '/timeline', '/conversation'])
    assert.equal((await member.client('/api/channels/chats/' + f.chat.id + route)).status, 403);
  assert.equal((await member.client('/api/channels/chats/' + f.chat.id + '/name', 'POST', {})).status, 403);
  const oldSave = await member.client('/api/channels/chats/' + f.chat.id + '/service-binding', 'PUT', {
    enabled: true, expected_revision: 0, model_id: null, scope: { kind: 'repositories', repositories: ['101'] } });
  assert.equal(oldSave.value.error, 'channel_employee_member_required');

  available = false;
  const blocked = (await check()).value;
  assert.deepEqual(blocked.chats, []);
  assert.deepEqual(blocked.errors, ['channel_audience_permission_required']);
  available = true;
  present = false;
  assert.deepEqual((await check()).value.chats, []);
  assert.equal((await save()).value.error, 'channel_employee_member_required');
  present = true;
  const saved = await save();
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  present = false;
  const administrator = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === silent);
  assert.equal(administrator.can_manage, true);
  assert.equal((await f.admin(base + '/service-binding', 'PUT', { enabled: false, expected_revision: 1 })).status, 200);
});

test('a join-card link resolves only its own pending group and names why it cannot be configured (#21)', async t => {
  const f = await fixture(t), { h, wire } = f;
  const member = await f.member('linked-maintainer', { repository_ids: ['101'] });
  await bindFixture(h, f.id, member.id, 'ou_linked');
  // The maintainer is in the group, as a Feishu member read would report.
  wire.state.members.push({ member_id_type: 'open_id', member_id: 'ou_linked', tenant_key: 'actor-tenant' });
  // A bot join records the group before any message: the row has an id, not necessarily a name.
  const join = async (chatId, app = 'cli_fixture', tenant = 'install-tenant', id = f.id) => {
    const event = envelope('', { header: { event_type: 'im.chat.member.bot.added_v1', app_id: app, tenant_key: tenant } });
    event.event = { chat_id: chatId };
    assert.equal((await post(h, id, event)).status, 200);
    return (await channelGet(h.store, 'SELECT id FROM channel_chats WHERE chat_id=?', chatId)).id;
  };
  const linked = await join('oc_linked'), sibling = await join('oc_sibling');
  const candidates = '/api/channels/service-bindings/candidates';
  // The join card links one group: that group is the whole answer, with no page cursor into the others.
  const one = await member.client(candidates + '?chat=' + linked);
  assert.equal(one.status, 200, JSON.stringify(one.value));
  assert.deepEqual(one.value.chats.map(c => c.id), [linked]);
  assert.equal(one.value.next_after, null);
  // The same route without a chat still lists every eligible group, so ordinary creation is unchanged.
  const all = (await member.client(candidates)).value.chats.map(c => c.id);
  assert.ok(all.includes(linked) && all.includes(sibling) && all.includes(f.chat.id), JSON.stringify(all));
  // A malformed id is refused before any provider traffic.
  const refusal = async path => { const r = await member.client(path); return [r.status, r.value]; };
  assert.deepEqual(await refusal(candidates + '?chat=not-an-id'), [400, { error: 'invalid_chat' }]);
  assert.deepEqual(await refusal(candidates + '?chat=' + 'a'.repeat(48)), [404, { error: 'channel_chat_not_found' }]);
  // A saved binding is a conflict, not a silent fall back to the list.
  await f.bind();
  assert.deepEqual((await member.client(candidates + '?chat=' + f.chat.id)).value, { error: 'channel_service_binding_exists' });
  // A group whose bot or reader has left is refused for that group only, with the same code the save would give.
  wire.state.audience = url => url.pathname.endsWith('/is_in_chat')
    ? Response.json({ code: 0, data: { is_in_chat: false } })
    : Response.json({ code: 0, data: { items: [], has_more: false } });
  assert.deepEqual((await member.client(candidates + '?chat=' + linked)).value, { error: 'channel_bot_not_in_chat' });
  wire.state.audience = url => url.pathname.endsWith('/is_in_chat')
    ? Response.json({ code: 0, data: { is_in_chat: true } })
    : Response.json({ code: 0, data: { items: [], has_more: false } });
  assert.deepEqual((await member.client(candidates + '?chat=' + linked)).value, { error: 'channel_employee_member_required' });
  wire.state.audience = null;
  // No personal Feishu identity on an invisible organization connector: refuse with bare external_binding_required (no leakage).
  const foreign = await connector(f.admin, { app_id: 'cli_other', installation_tenant: 'other-tenant', owner_tenant: 'github.com:20' });
  const stranger = await join('oc_stranger', 'cli_other', 'other-tenant', foreign);
  assert.deepEqual((await member.client(candidates + '?chat=' + stranger)).value, { error: 'external_binding_required' });
  // No personal Feishu identity on a visible connector: returns binding_required with that single bot's metadata for inline binding.
  const unboundUser = await f.member('unbound-single-candidate', { repository_ids: ['101'] });
  const inlineRes = await unboundUser.client(candidates + '?chat=' + linked);
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.value.status, 'binding_required');
  assert.equal(inlineRes.value.binding_application.connector_id, f.id);
  assert.equal(inlineRes.value.binding_application.app_id, 'cli_fixture');
  assert.equal(inlineRes.value.binding_application.chat_url, 'https://applink.feishu.cn/client/bot/open?appId=cli_fixture');
  // Unbound user still gets bare external_binding_required (never foreign metadata) for an org app they cannot see.
  assert.deepEqual((await unboundUser.client(candidates + '?chat=' + stranger)).value, { error: 'external_binding_required' });
  // Bound identity but no config.write in that connector's organization: name the missing authority instead.
  await bindFixture(h, foreign, member.id, 'ou_linked', 'actor-tenant', 'cli_other');
  assert.deepEqual((await member.client(candidates + '?chat=' + stranger)).value, { error: 'capability_forbidden' });
  // The linked group still saves through the normal route once the reader qualifies.
  const saved = await member.client('/api/channels/chats/' + linked + '/service-binding', 'PUT', {
    enabled: true, expected_revision: 0, model_id: null, scope: { kind: 'repositories', repositories: ['101'] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.deepEqual((await member.client(candidates + '?chat=' + linked)).value, { error: 'channel_service_binding_exists' });
});

test('an app without a member-reading scope refuses the binding with an actionable 4xx code; other Feishu rejections stay upstream failures', async t => {
  const f = await fixture(t), { h, chat } = f;
  // Feishu answers HTTP 400 code 99991672 when the app holds none of the scopes that can read a chat's members.
  f.wire.state.audience = () => Response.json({ code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:chat.members:read].' }, { status: 400 });
  const refused = await f.bind();
  assert.deepEqual([refused.status, refused.value], [403, { error: 'channel_audience_permission_required' }]);
  assert.equal((await channelGet(h.store, 'SELECT last_error FROM channel_audiences WHERE chat_id=?', chat.id)).last_error, 'channel_audience_permission_required');
  f.wire.state.audience = () => Response.json({ code: 232011, msg: 'fixture rejection' }, { status: 400 });
  const rejected = await f.bind();
  assert.deepEqual([rejected.status, rejected.value], [502, { error: 'channel_delivery_rejected' }]);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_bindings')).n, 0);
  // Once the administrator grants the scope, the same save succeeds.
  f.wire.state.audience = null;
  const bound = await f.bind();
  assert.equal(bound.status, 200, JSON.stringify(bound.value)); assert.equal(bound.value.state, 'active');
});

test('binding a group reads its Feishu name once; a failed lookup keeps the binding and a later edit fills the missing name (#1360)', async t => {
  const f = await fixture(t), { h, chat, wire } = f, named = async () => (await channelGet(h.store, 'SELECT display_name FROM channel_chats WHERE id=?', chat.id)).display_name;
  const put = input => f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', input);
  const scope = { kind: 'repositories', repositories: ['101', '102'] };
  // The app may lack the scope to read chat details: Feishu refuses, and the binding is saved without a name.
  wire.state.chatCode = 99991672;
  const refused = await f.bind();
  assert.equal(refused.status, 200, JSON.stringify(refused.value));
  assert.deepEqual([refused.value.enabled, refused.value.state, refused.value.chat.display_name, (await named())], [true, 'active', '', '']);
  assert.equal(wire.state.chatRequests.length, 1);
  // A lookup that fails outright (the connection drops) leaves the edit saved as well.
  wire.state.chatCode = 0; wire.state.chatGate = { then: (_resolve, reject) => reject(new Error('fixture_network_down')) };
  const dropped = await f.setLevel('read');
  assert.deepEqual([dropped.revision, dropped.chat.display_name, (await named())], [2, '', '']); assert.equal(wire.state.chatRequests.length, 2);
  // The next edit while the group still has no name reads it, and the answer already carries it.
  wire.state.chatGate = null; wire.state.chatName = 'DM开发群';
  const edited = await f.setLevel('read');
  assert.deepEqual([edited.revision, edited.chat.display_name, (await named())], [3, 'DM开发群', 'DM开发群']); assert.equal(wire.state.chatRequests.length, 3);
  // A named group is not looked up again on each edit; binding it again after a disable reads its current name.
  wire.state.chatName = 'DM开发群（新）';
  assert.equal((await f.setLevel('read')).revision, 4); assert.equal(wire.state.chatRequests.length, 3); assert.equal((await named()), 'DM开发群');
  assert.equal((await put({ enabled: false, expected_revision: 4 })).value.state, 'disabled');
  const rebound = await put({ scope, enabled: true, expected_revision: 5 });
  assert.equal(rebound.status, 200, JSON.stringify(rebound.value));
  assert.equal(rebound.value.chat.display_name, 'DM开发群（新）'); assert.equal(wire.state.chatRequests.length, 4);
});

test('other roles\' tasks follow the binding\'s items: read lists progress, write pauses through the management service, revocation refuses the next call', async t => {
  const f = await fixture(t); assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings'));
  let script, tools;
  f.modelState.respond = async (body, res) => { tools = body.tools.map(tool => tool.function.name); return script(body, res, observations(body)); };
  // none: no task tools are offered, and a call to one is refused.
  script = (body, res, seen) => seen.length ? say(res, '无法查看任务。') : call(res, 'list_project_tasks', { repository: repo(101) });
  assert.equal((await done(f, await post(f.h, f.id, groupMessage('blocked 任务进展如何？')))).state, 'completed');
  assert.ok(!tools.includes('list_project_tasks')); assert.equal(observations(f.requests.at(-1))[0].error, 'tool_not_allowed');
  // read: list and read progress, no write tool.
  await f.setLevel({ project_tasks: 'read' });
  script = (body, res, seen) => !seen.length ? call(res, 'list_project_tasks', { repository: repo(101) }) : seen.length === 1 ? call(res, 'read_project_task', { repository: repo(101), task_id: 'blocked' }) : say(res, '任务在等待项目电脑。');
  assert.equal((await done(f, await post(f.h, f.id, groupMessage('blocked 任务进展如何？')))).state, 'completed');
  assert.ok(tools.includes('list_project_tasks') && tools.includes('read_project_task') && !tools.includes('create_project_task') && !tools.includes('manage_project_task'));
  const [listed, detail] = observations(f.requests.at(-1));
  const task = listed.tasks.find(item => item.task_id === 'blocked'); assert.equal(task.status, 'waiting_environment'); assert.ok(task.revision);
  assert.ok(!listed.tasks.some(item => item.task_id === 'foreign'), 'another organization\'s task is not listed');
  assert.equal(detail.task.id, 'blocked'); assert.equal(detail.revision, task.revision);
  // write: pause through ManagementService, with the same receipt the console shows.
  await f.setLevel({ project_tasks: 'write' });
  script = (body, res, seen) => !seen.length ? call(res, 'read_project_task', { repository: repo(101), task_id: 'blocked' })
    : seen.length === 1 ? platformCall(res, 'tasks/manage', { repository: repo(101), task_id: 'blocked', operation: 'pause', expected_revision: seen[0].revision }) : say(res, '已暂停 blocked 任务。');
  const pause = await post(f.h, f.id, groupMessage('暂停 blocked 任务'));
  assert.equal((await done(f, pause)).state, 'completed');
  const receipt = observations(f.requests.at(-1))[1]; assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='blocked'").status, 'paused');
  const command = copyGet(f.h.store, 'SELECT * FROM management_commands WHERE id=?', receipt.id);
  assert.equal(command.principal_id, binding.principal_id); assert.equal(command.channel, 'im'); assert.equal(command.source_conversation, f.chat.id);
  assert.equal(command.source_message, 'feishu:' + pause.value.operation_id);
  assert.equal((await f.admin('/api/management/commands/' + receipt.id)).value.state, 'succeeded');
  // A stale revision is refused and the observation names the task's current one (#1361); nothing changes.
  const paused = (await f.admin('/api/management/query', 'POST', { operation: 'get_task', target: { project_id: '101', task_id: 'blocked' }, arguments: {} })).value.revision;
  script = (body, res, seen) => !seen.length ? platformCall(res, 'tasks/manage', { repository: repo(101), task_id: 'blocked', operation: 'cancel', expected_revision: 'obsolete-revision' }) : say(res, '任务已变化。');
  await done(f, await post(f.h, f.id, groupMessage('取消 blocked 任务')));
  assert.deepEqual(observations(f.requests.at(-1))[0], { error: 'management_revision_conflict', detail: { current_revision: paused } });
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='blocked'").status, 'paused');
  // The foreign task is out of scope even with write access.
  script = (body, res, seen) => !seen.length ? platformCall(res, 'tasks/manage', { repository: repo(201), task_id: 'foreign', operation: 'cancel', expected_revision: 'x' }) : say(res, '不在范围内。');
  await done(f, await post(f.h, f.id, groupMessage('取消 foreign 任务')));
  assert.equal(observations(f.requests.at(-1))[0].error, 'repository_out_of_scope');
  // Revoking the permission while a turn runs ends that turn; its reply is never delivered.
  let release, started; const gate = new Promise(r => { release = r; }), seen = new Promise(r => { started = r; });
  script = async (body, res, observed) => { if (!observed.length) { started(); await gate; return call(res, 'list_project_tasks', { repository: repo(101) }); } return say(res, 'This late reply must be withheld'); };
  const slow = await post(f.h, f.id, groupMessage('列出任务')); await seen;
  await f.setLevel({ project_tasks: 'none' }); release();
  const failed = await done(f, slow); assert.equal(failed.state, 'failed'); assert.equal(failed.error, 'conversation_source_changed');
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('配置或来源消息刚刚变化')));
  assert.ok(!JSON.stringify(f.wire.sent).includes('This late reply must be withheld'));
  // Approval or a later resume cannot use a revoked permission either: it is checked against the binding as it is now.
  const revokedBinding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings');
  const pausedEvent = f.h.store.secrets.open((await channelGet(f.h.store, 'SELECT payload FROM channel_inbox WHERE id=?', pause.value.operation_id)).payload, 'channel-event:' + pause.value.operation_id);
  await assert.rejects(async () => f.service.serviceBindings.guardCommand(revokedBinding, command, pausedEvent),
    { code: 'channel_service_permission_revoked' });
});

test('two groups on the same role keep separate scopes; a grantor losing a repository pauses only that repository', async t => {
  const f = await fixture(t), { h } = f;
  const second = groupMessage('Second group discussion', 'ou_alice', 'oc_group_2'); second.event.message.mentions = []; await post(h, f.id, second);
  const chat2 = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group_2'"));
  const actor = await maintainer(f, 'maintainer', ['101', '102'], 'ou_maintainer');
  await f.service.serviceBindings.configure(actor, f.chat.id, { model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['101', '102'] }, enabled: true, expected_revision: 0 });
  await scriptedGroup(h.store, f.chat.id);
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['201'] } }, chat2.id)).status, 200);
  let target;
  f.modelState.respond = async (body, res) => { const seen = observations(body); return !seen.length ? call(res, 'list_projects', {}) : seen.length === 1 ? call(res, 'github_read', { repository: target, path: '/pulls' }) : say(res, 'done ' + target); };
  const ask = async (repository, chat) => { target = repository; const row = await done(f, await post(h, f.id, groupMessage('看看 PR', 'ou_bob', chat))); assert.equal(row.state, 'completed', row.error); return observations(f.requests.at(-1)); };
  let [projects, read] = await ask(repo(201), 'oc_group');
  assert.deepEqual(projects.projects.map(p => p.repository), [repo(101), repo(102)]); assert.equal(read.error, 'repository_out_of_scope');
  [projects, read] = await ask(repo(101), 'oc_group_2');
  assert.deepEqual(projects.projects.map(p => p.repository), [repo(201)]); assert.equal(read.error, 'repository_out_of_scope');
  [projects, read] = await ask(repo(201), 'oc_group_2'); assert.equal(read.result[0].number, 9);
  // Each group's replies are scoped to its own binding in the local ledger.
  await until(async () => (await channelGet(h.store, "SELECT count(*) n FROM channel_message_scopes WHERE project_id LIKE 'binding:%'")).n >= 3);
  const scopes = (await channelAll(h.store, 'SELECT s.chat_id,s.project_id FROM channel_message_scopes s')), b1 = (await channelGet(h.store, 'SELECT id FROM channel_service_bindings WHERE chat_id=?', f.chat.id)).id;
  assert.ok(scopes.filter(s => s.chat_id === f.chat.id).every(s => s.project_id === 'binding:' + b1));
  // The maintainer loses 102: only 102 pauses in the first group, and the console says why.
  await seedTable(h.store, "UPDATE scoped_grants SET revoked_at=? WHERE id='maintainer:102'", Date.now()); await invalidate(h.store, 'maintainer', 'fixture_revocation');
  [projects, read] = await ask(repo(102), 'oc_group');
  assert.deepEqual(projects.projects.map(p => p.repository), [repo(101)]); assert.equal(projects.paused_repositories, 1); assert.equal(read.error, 'repository_out_of_scope');
  const view = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.equal(view.state, 'active'); assert.deepEqual(view.paused, [repo(102)]); assert.deepEqual(view.reachable, [repo(101)]);
  // Losing the last repository pauses the whole binding.
  await seedTable(h.store, "UPDATE scoped_grants SET revoked_at=? WHERE id='maintainer:101'", Date.now()); await invalidate(h.store, 'maintainer', 'fixture_revocation');
  assert.equal((await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id).state, 'paused');
});

test('a group with legacy employees answers through its binding; the employees\' tasks keep their original authority', async t => {
  const f = await fixture(t), { h, chat } = f, admin = resolvePrincipalActor(h.store, f.principal, null, '101');
  await roleApi(h.store, { id: f.principal, role: 'super_admin', repositories: [] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: false, roles: [{ role_id: 'reviewer', permissions: { task_management: 'write' } }] });
  const legacy = await f.service.employees.configure(admin, chat.id, { project_id: '101', role_id: 'reviewer', capabilities: ['tasks.read', 'tasks.manage_own'], participation: 'questions', enabled: true, expected_revision: 0 });
  const source = await post(h, f.id, groupMessage('A request handled before the upgrade'));
  const caller = (await f.service.employees.caller(chat.id, '101', source.value.operation_id));
  const created = await new TaskCommands(h.store).tool(caller, 'create_task', { request: 'Report from before the upgrade', criteria: ['Keep the source'], execute: false });
  // Legacy employees became bindings once, in the last SQLite version (#849); the PostgreSQL import requires that.
  const bound = await f.bind(); assert.equal(bound.status, 200, JSON.stringify(bound.value));
  const binding = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', chat.id));
  await scriptedGroup(h.store, chat.id);
  assert.equal((await channelGet(h.store, 'SELECT enabled FROM channel_employee_grants WHERE id=?', legacy.id)).enabled, 1);
  await assertManagedExecution(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', created.id));
  // New messages go to the binding, not the legacy employee.
  f.modelState.respond = async (body, res) => say(res, body.tools.some(tool => tool.function.name === 'list_projects') ? 'Served by the binding' : 'unexpected');
  const after = await post(h, f.id, groupMessage('Who answers now?'));
  assert.equal((await done(f, after)).state, 'completed');
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('Served by the binding')));
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM role_conversation_turns').n, 0);
  await h.stop(); await h.start();
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_bindings')).n, 1);
  const listed = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(listed.bindings[0].id, binding.id); assert.equal(listed.legacy_employees[0].open_tasks, 1);
});

test('a disabled binding stops answering and history import; a binding without a model stops without borrowing another (#1249)', async t => {
  const f = await fixture(t), { h, chat } = f;
  assert.equal((await f.bind({ model_id: null })).status, 200);
  const noModel = await post(h, f.id, groupMessage('还在吗？'));
  const failed = await done(f, noModel);
  assert.deepEqual([failed.state, failed.error], ['failed', 'channel_service_model_not_configured']);
  await until(() => f.wire.sent.find(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('暂时遇到服务异常未能回复')));
  assert.ok(!f.wire.sent.some(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('个人设置 → 我的飞书')));
  const disabled = await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', { enabled: false, expected_revision: 1 });
  assert.equal(disabled.value.state, 'disabled');
  const binding = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings'));
  assert.equal(copyGet(h.store, 'SELECT active FROM principals WHERE id=?', binding.principal_id).active, 0);
  const disabledChat = await channelGet(h.store, 'SELECT * FROM channel_chats WHERE id=?', chat.id);
  await assert.rejects(async () => f.service.syncGuard(disabledChat), { code: 'channel_service_binding_disabled' });
  const before = f.requests.length, unbound = await post(h, f.id, groupMessage('你好'));
  assert.equal((await done(f, unbound)).state, 'completed'); assert.equal(f.requests.length, before);
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('本群尚未绑定群聊助手') && JSON.stringify(s.content).includes('个人设置 → 我的飞书')));
});

const contract = { goal: '群聊卡片的“登录后台查看”链接可以点击', scope: ['static/channels.js'], criteria: ['链接在桌面和手机上都能打开'], endpoint: '合入修复 PR' };
test('the dispatch level hands work to a project only through its Manager: create, change and cancel tasks, never steer a role; results return to the group', async t => {
  const f = await fixture(t); assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings'));
  let script, tools, system;
  f.modelState.respond = async (body, res) => { tools = body.tools.map(tool => tool.function.name); system = body.messages[0].content; return script(body, res, observations(body)); };
  // read (a new binding's level): no task endpoints, and the prompt says so.
  script = (body, res, seen) => seen.length ? say(res, '不能派活。') : platformCall(res, 'tasks/create', { repository: repo(101), request: '修复卡片链接', contract });
  await done(f, await post(f.h, f.id, groupMessage('帮忙建个任务修复卡片链接')));
  assert.ok(!tools.includes('create_project_task')); assert.equal(observations(f.requests.at(-1))[0].error, 'tool_not_allowed');
  assert.match(system, /cannot create, delegate or assign work/);
  // dispatch: a new task goes to the project team through the management service, as the binding principal.
  assert.equal((await f.setLevel('dispatch')).level, 'dispatch');
  const before = copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n;
  script = (body, res, seen) => !seen.length ? platformCall(res, undefined, {}, 'list')
    : seen.length === 1 ? platformCall(res, 'tasks/create', { repository: repo(101), request: '修复群聊卡片链接无法点击的问题', contract }) : say(res, '已交给 Manager。');
  const created = await post(f.h, f.id, groupMessage('帮忙建个任务修复卡片链接'));
  assert.equal((await done(f, created)).state, 'completed');
  for (const name of ['list_project_tasks', 'read_project_task', 'platform_call']) assert.ok(tools.includes(name), name);
  for (const name of ['delegate_role', 'delegate_roles', 'create_task']) assert.ok(!tools.includes(name), name);
  const [listedEndpoints, receipt] = observations(f.requests.at(-1));
  const endpoints = listedEndpoints.endpoints.map(entry => entry.endpoint);
  for (const ep of ['tasks/create', 'tasks/manage', 'own_tasks/start']) assert.ok(endpoints.includes(ep), ep);
  assert.match(system, /only through its Manager/); assert.match(system, /never choose which role executes/);
  assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt)); assert.equal(receipt.repository, repo(101));
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, before + 1);
  const command = copyGet(f.h.store, 'SELECT * FROM management_commands WHERE id=?', receipt.id), task = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', receipt.result.id);
  assert.equal(command.operation, 'task.create'); assert.equal(command.principal_id, binding.principal_id); assert.equal(command.channel, 'im');
  assert.equal(command.source_message, 'feishu:' + created.value.operation_id);
  assert.equal(task.repository_id, '101');
  // No executor was chosen: the task is the project's own work, linked back to this group.
  assert.equal(copyGet(f.h.store, 'SELECT source_kind FROM task_origins WHERE task_id=?', task.id).source_kind, 'operator');
  assert.ok(!copyGet(f.h.store, 'SELECT executor_role FROM task_origins WHERE task_id=?', task.id).executor_role);
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT binding_id,chat_id,source_message FROM channel_service_tasks WHERE task_id=?', task.id)) },
    { binding_id: binding.id, chat_id: f.chat.id, source_message: created.value.operation_id });
  // A dispatch group can add an instruction and cancel this task, but only write can change its contract.
  script = (body, res, seen) => !seen.length ? call(res, 'read_project_task', { repository: repo(101), task_id: task.id })
    : seen.length === 1 ? platformCall(res, 'tasks/manage', { repository: repo(101), task_id: task.id, operation: 'instructions', instruction: '优先修手机端', expected_revision: seen[0].revision }) : say(res, '已补充说明。');
  await done(f, await post(f.h, f.id, groupMessage('补充：优先修手机端')));
  const [, instruction] = observations(f.requests.at(-1));
  assert.equal(instruction.state, 'succeeded', JSON.stringify(instruction)); assert.equal(instruction.operation, 'task.instructions');
  script = (body, res, seen) => {
    const req = String(JSON.parse(body.messages[1].content).request ?? '');
    if (req.includes('"event_type": "project_task_result"')) {
      return say(res, `${repo(101)} 的「修复群聊卡片链接无法点击的问题」任务已取消。`);
    }
    return !seen.length ? call(res, 'read_project_task', { repository: repo(101), task_id: task.id })
      : seen.length === 1 ? platformCall(res, 'tasks/manage', { repository: repo(101), task_id: task.id, operation: 'contract', contract: { ...contract, criteria: ['链接在桌面和手机上都能打开', '有回归测试'] }, expected_revision: seen[0].revision })
      : seen.length === 2 ? call(res, 'read_project_task', { repository: repo(101), task_id: task.id })
      : seen.length === 3 ? platformCall(res, 'tasks/manage', { repository: repo(101), task_id: task.id, operation: 'cancel', expected_revision: seen[2].revision })
      : say(res, '已取消。');
  };
  await done(f, await post(f.h, f.id, groupMessage('加上回归测试的要求，然后取消吧')));
  const [, changed, , cancelled] = observations(f.requests.find(r => observations(r).length === 4));
  assert.equal(changed.error, 'operation_not_allowed');
  assert.equal(cancelled.state, 'succeeded', JSON.stringify(cancelled)); assert.equal(cancelled.operation, 'task.cancel');
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', task.id).status, 'cancelled');
  // The finished task wakes the group assistant to report back to the group, and that report joins only this binding's context.
  const report = await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('已取消') && JSON.stringify(s.content).includes(repo(101))));
  assert.match(JSON.stringify(report.content), /修复群聊卡片链接|卡片/);
  assert.ok((await channelGet(f.h.store, "SELECT 1 FROM channel_service_turns WHERE chat_id=? AND source_message LIKE 'task_result:%' AND state='completed'", f.chat.id)));
  // The local Feishu fixture names each sent message remote-<position>; read the scope of this report, not of earlier replies.
  const remote = 'remote-' + (f.wire.sent.indexOf(report) + 1);
  const scoped = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_message_scopes WHERE chat_id=? AND message_id=?', f.chat.id, remote)));
  assert.equal(scoped.project_id, 'binding:' + binding.id); assert.equal(scoped.fence, (await f.service.serviceBindings.fence(f.chat.id)));
  // A group without delegation can no longer create or resume the work it delegated, and its tasks stop at the next source check.
  const event = f.h.store.secrets.open((await channelGet(f.h.store, 'SELECT payload FROM channel_inbox WHERE id=?', created.value.operation_id)).payload, 'channel-event:' + created.value.operation_id);
  (await f.service.serviceBindings.guardCommand((await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings')), command, event));
  await assert.doesNotReject(() => assertManagedExecution(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task.id)));
  assert.equal((await f.setLevel({ delegation: 'deny' })).level, 'custom');
  const narrowed = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings');
  await assert.rejects(async () => f.service.serviceBindings.guardCommand(narrowed, command, event), { code: 'channel_service_permission_revoked' });
  await assert.rejects(() => assertManagedExecution(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task.id)), { code: 'channel_service_delegation_revoked' });
});

test('a group assistant works a side question in its own task with the same tools; only the conclusion returns and a changed scope hides it', async t => {
  const f = await fixture(t); assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  const binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings'));
  const own = body => body.messages[0].content.includes('one of your own independent tasks');
  const ownBodies = [];
  let main;
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (own(body)) {
      ownBodies.push(body);
      if (!seen.length) return platformCall(res, undefined, {}, 'list');
      return seen.length === 1 ? call(res, 'github_read', { repository: repo(101), path: '/pulls?state=open' })
        : say(res, 'admin-fixture-101 有 1 个未关闭的 PR：#7 Bind group assistants。');
    }
    return main(body, res, seen);
  };
  main = (body, res, seen) => !seen.length ? platformCall(res, 'own_tasks/start', { title: '整理未关闭的 PR', instruction: '列出 bot 仓库未关闭的 PR' }) : say(res, '整理好了：' + seen[0].conclusion);
  // A group scoped to one repository bills group-assistant and that project (#849, #1249).
  const roleRequests = () => copyGet(f.h.store, "SELECT count(*) n FROM model_requests WHERE service_role_id='group-assistant' AND repository_id='101'").n;
  const billed = roleRequests();
  assert.equal((await done(f, await post(f.h, f.id, groupMessage('有哪些未关闭的 PR？')))).state, 'completed');
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('整理好了') && JSON.stringify(s.content).includes('#7')));
  // The own task had the turn's tools minus its own-task & group-messaging platform_call endpoints, and a context of its own.
  const inner = ownBodies[0];
  assert.ok(inner.tools.some(t => t.function.name === 'github_read'));
  assert.ok(!inner.tools.some(t => ['start_own_task', 'continue_own_task', 'list_own_tasks', 'send_message', 'set_reply_target', 'set_feishu_card'].includes(t.function.name)));
  const innerListed = observations(ownBodies[1])[0].endpoints.map(entry => entry.endpoint);
  for (const forbidden of ['own_tasks/start', 'own_tasks/continue', 'own_tasks/list', 'feishu/send_message', 'feishu/reply_target', 'feishu/card']) {
    assert.ok(!innerListed.includes(forbidden), `own task must hide ${forbidden}`);
  }
  assert.equal(JSON.parse(inner.messages[1].content).instruction, '列出 bot 仓库未关闭的 PR');
  const row = copyGet(f.h.store, 'SELECT * FROM service_role_own_tasks');
  assert.equal(row.owner_kind, 'channel'); assert.equal(row.owner_id, binding.id); assert.equal(row.principal_id, binding.principal_id);
  assert.equal(row.state, 'completed'); assert.equal(row.rounds, 1); assert.ok(!row.history.includes('#7'), 'history is sealed');
  // Billed like the turn itself: main turn requests plus the own task's requests.
  assert.ok(roleRequests() >= billed + 4);
  // Roster changes retain the exact authorization fence, including its pre-existing context revision.
  const beforeFence=(await f.service.serviceBindings.fence(f.chat.id));
  const source=f.service.turnMessages.event((await channelGet(f.h.store, "SELECT * FROM channel_inbox WHERE chat_ref=? AND dedup_key LIKE 'message:%' LIMIT 1",f.chat.id)));
  await f.service.ledger.accept({...source,kind:'audience_changed'});
  assert.equal((await f.service.serviceBindings.fence(f.chat.id)),beforeFence);
  // Continue it later: it sees its earlier round; listing shows the latest conclusion.
  main = (body, res, seen) => !seen.length ? platformCall(res, 'own_tasks/list', {}) : seen.length === 1 ? platformCall(res, 'own_tasks/continue', { task_id: seen[0].own_tasks[0].task_id, instruction: '再看看有没有草稿 PR' })
    : say(res, '补充：' + seen[1].conclusion);
  assert.equal((await done(f, await post(f.h, f.id, groupMessage('再看看有没有草稿？')))).state, 'completed');
  const [listed, continued] = observations(f.requests.at(-1));
  assert.equal(listed.own_tasks[0].title, '整理未关闭的 PR'); assert.match(listed.own_tasks[0].last_conclusion, /#7/);
  assert.equal(continued.round, 2);
  const second = ownBodies.at(-1);
  assert.match(JSON.parse(second.messages[1].content).own_task.previous_rounds[0].conclusion, /#7/);
  assert.equal(copyGet(f.h.store, 'SELECT rounds FROM service_role_own_tasks').rounds, 2);
  // A changed level changes the group's fence: the old own task is no longer visible or continuable.
  await f.setLevel({ project_tasks: 'read' });
  main = (body, res, seen) => !seen.length ? platformCall(res, 'own_tasks/list', {}) : seen.length === 1 ? platformCall(res, 'own_tasks/continue', { task_id: row.id, instruction: '继续' }) : say(res, '没有可继续的独立任务。');
  assert.equal((await done(f, await post(f.h, f.id, groupMessage('继续刚才的独立任务')))).state, 'completed');
  const [hidden, refused] = observations(f.requests.at(-1));
  assert.deepEqual(hidden.own_tasks, []); assert.equal(refused.error, 'own_task_not_found');
});

// One model message may make many tool calls at once (#333). Each result is bounded by itself; the session's compaction and
// result files keep the conversation within the model's context (#1253).
test('a group assistant reads ten repositories with one tool call each in a single step; each result is bounded by itself (#333)', async t => {
  const f = await fixture(t), ids = ['101', '102', '103', '104', '105', '106', '107', '108', '109', '110'];
  for (const id of ids.slice(2)) await repository(f.admin, f.a.id, id);
  await seedTable(f.h.store, "UPDATE repositories SET full_name='agent-test-zone/admin-fixture-'||id,owner_id='10' WHERE id<>'201'");
  await shareAssistantModel(f);
  const bound = await f.bind({ scope: { kind: 'repositories', repositories: ids } }); assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.equal(bound.value.reachable.length, 10);
  // Every repository has many open PRs with long Chinese titles: each result alone is larger than its share.
  for (const id of ids) f.gh.state.pulls['admin-fixture-' + id] = Array.from({ length: 60 }, (_, n) => ({ number: n + 1, title: '修复跨仓库并发查询时的上下文膨胀问题'.repeat(8), state: 'open' }));
  const bodies = [];
  let spilledFile = '';
  let restoredJson = '';
  f.modelState.respond = async (body, res) => {
    bodies.push(body);
    const seen = observations(body);
    // The first answer asks for everything at once: eleven calls, more than the old limit of eight.
    if (!seen.length) return reply(res, { role: 'assistant', content: null, tool_calls: [
      { id: 'call-projects', type: 'function', function: { name: 'list_projects', arguments: '' } },
      ...ids.map(id => ({ id: 'call-pulls-' + id, type: 'function', function: { name: 'github_read', arguments: JSON.stringify({ repository: repo(id), path: '/pulls?state=open' }) } }))] });
    // Second turn: verify a spilled ~30 KB result is readable in full via read_tool_result without re-spilling (#576).
    if (seen.length === 11) {
      spilledFile = String(seen[1].file ?? '');
      return call(res, 'read_tool_result', { file: spilledFile, position: 0, length: 65536 }, 'call-read-spilled');
    }
    restoredJson = String(seen.at(-1)?.content ?? '');
    return say(res, '10 个仓库各有 60 个未关闭的 PR。');
  };
  const row = await done(f, await post(f.h, f.id, groupMessage('这 10 个仓库现在一共有多少未关闭的 PR？')));
  assert.equal(row.state, 'completed', row.error);
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('各有 60 个未关闭的 PR')));
  const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns ORDER BY created_at DESC LIMIT 1'));
  assert.equal(turn.state, 'completed'); assert.equal(turn.tool_calls, 12);
  // Every repository was read once; the second request answers all eleven calls.
  for (const id of ids) assert.ok(f.gh.state.requests.some(r => r.path === `/repos/${repo(id)}/pulls`), id);
  const second = bodies[1], tools = second.messages.filter(m => m.role === 'tool');
  assert.deepEqual(tools.map(m => m.tool_call_id), ['call-projects', ...ids.map(id => 'call-pulls-' + id)]);
  const projectsPayload = JSON.parse(tools[0].content);
  assert.equal(projectsPayload.projects.length, 10);
  assert.equal(projectsPayload.truncated, undefined, 'short results under the 8 KiB service inline cap remain whole');
  for (const message of tools.slice(1)) {
    const parsed = JSON.parse(message.content);
    assert.ok(Buffer.byteLength(message.content) <= serviceToolResultInlineBytes, `oversized group tool result must stay within ${serviceToolResultInlineBytes} bytes`);
    assert.equal(parsed.truncated, true, 'oversized ~30 KB group tool result spills to tool_result_files');
    assert.match(String(parsed.file), /^result:/);
    assert.match(String(parsed.notice), /read_tool_result/);
  }
  assert.match(spilledFile, /^result:/);
  assert.equal(JSON.parse(restoredJson).result.length, 60, 'read_tool_result restores the full spilled payload without re-truncating');
});

test('a group timer hands work to the Manager like a message would; the task is linked to the group and its result returns there (#330)', async t => {
  const f = await fixture(t); assert.equal((await f.bind({ level: 'dispatch' })).status, 200);
  f.modelState.respond = async (body, res) => observations(body).length ? say(res, '已交给 Manager。') : platformCall(res, 'tasks/create', { repository: repo(101), request: '修复群聊卡片链接无法点击的问题', contract });
  const created = await f.admin('/api/channels/chats/' + f.chat.id + '/schedules', 'POST', { name: '每周派活', prompt: '把群聊卡片链接的修复交给 bot 仓库的项目团队。', timezone: 'Asia/Shanghai', cron: '0 10 * * 1' });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const before = copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n;
  assert.equal((await f.admin('/api/channels/schedules/' + created.value.schedule.id + '/run', 'POST', {})).status, 201);
  const run = await until(async () => (await channelGet(f.h.store, 'SELECT * FROM channel_schedule_runs')), r => r && r.state !== 'running');
  assert.equal(run.state, 'completed', run.error);
  // The timer run is the command's source, as a message would be: same binding principal, idempotency and receipt.
  const receipt = observations(f.requests.at(-1))[0];
  assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt)); assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, before + 1);
  const command = copyGet(f.h.store, 'SELECT * FROM management_commands WHERE id=?', receipt.id), binding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings'));
  assert.equal(command.source_message, 'feishu:schedule:' + run.id); assert.equal(command.source_conversation, f.chat.id); assert.equal(command.principal_id, binding.principal_id);
  assert.equal((await channelGet(f.h.store, 'SELECT chat_id FROM channel_service_tasks WHERE task_id=?', receipt.result.id)).chat_id, f.chat.id);
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('定时任务「每周派活」') && JSON.stringify(s.content).includes('已交给 Manager')));
  // The finished task wakes the group assistant to report back to the group although no message started it.
  f.modelState.respond = async (body, res) => {
    const req = String(JSON.parse(body.messages[1].content).request ?? '');
    assert.match(req, /"event_type": "project_task_result"/);
    assert.match(req, /"kind": "group_schedule"/);
    return say(res, `${repo(101)} 的定时派发任务已取消。`);
  };
  const task = receipt.result.id, current = (await f.admin('/api/management/query', 'POST', { operation: 'get_task', target: { project_id: '101', task_id: task }, arguments: {} })).value;
  const cancel = await f.admin('/api/management/commands', 'POST', { operation: 'task.cancel', target: { project_id: '101', task_id: task }, arguments: {}, expected_revision: current.revision,
    idempotency_key: 'cancel-scheduled-task', source_conversation: 'web', source_message: 'cancel-scheduled-task' });
  assert.equal(cancel.value.state, 'succeeded', JSON.stringify(cancel.value));
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('已取消') && JSON.stringify(s.content).includes(repo(101))));
});

test('an existing dispatch or mixed binding keeps its original task scope until a new tier is selected', async t => {
  const f = await fixture(t);
  const bound = await f.bind({ level: 'dispatch' });
  const table = f.service.serviceBindings, current = () => table.get(f.chat.id);
  const view = async () => (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  for (const [project_tasks, delegation, mode] of [['write', 'allow', 'write'], ['write', 'deny', 'custom'], ['read', 'allow', 'custom']]) {
    const previous = { ...bound.value.permissions, project_tasks, delegation };
    await seed(f.h.store, 'UPDATE channel_service_bindings SET permissions=? WHERE chat_id=?', JSON.stringify(previous), f.chat.id);
    const shown = await view();
    assert.equal(shown.task_mode, mode);
    assert.deepEqual((await f.setLevel(shown.permissions)).permissions, previous, 'round-tripping the old grant is lossless');
    if (delegation === 'deny') await assert.rejects(async () => table.checkOperation(await current(), 'task.create', true), { code: 'operation_not_allowed' });
    else await table.checkOperation(await current(), 'task.create', true);
    if (project_tasks === 'read') await assert.rejects(async () => table.checkOperation(await current(), 'task.cancel', true, 'blocked'), { code: 'operation_not_allowed' });
  }
  assert.equal((await f.setLevel({ project_tasks: 'none' })).task_mode, 'none');
  await assert.rejects(async () => table.checkOperation(await current(), 'task.create', true), { code: 'operation_not_allowed' });
});

test('four groups in one project enforce task scope in both tool interfaces and on command replay', async t => {
  const f = await fixture(t), repoName = repo(101), scope = { kind: 'repositories', repositories: ['101'] };
  const groups = {};
  for (const mode of ['none', 'read', 'create', 'write']) {
    const chat = 'oc_' + mode, arrival = groupMessage('discovery', 'ou_alice', chat);
    arrival.event.message.mentions = []; await post(f.h, f.id, arrival);
    const local = (await channelGet(f.h.store, 'SELECT id FROM channel_chats WHERE chat_id=?', chat)).id;
    const bound = await f.bind({ scope, permissions: { project_tasks: mode } }, local);
    assert.equal(bound.value.task_mode, mode);
    groups[mode] = { chat, binding: (await f.service.serviceBindings.get(local)) };
  }
  async function invoke(mode, name, args) {
    let tools;
    f.modelState.respond = async (body, res) => {
      tools = body.tools.map(tool => tool.function.name);
      return observations(body).length ? say(res, '已核对。') : call(res, name, args);
    };
    const row = await done(f, await post(f.h, f.id, groupMessage(name, 'ou_bob', groups[mode].chat)));
    assert.equal(row.state, 'completed', row.error);
    return { result: observations(f.requests.at(-1))[0], tools };
  }
  const fresh = { repository: repoName, request: '核对项目文档', contract };
  for (const mode of ['none', 'read']) {
    const { result, tools } = await invoke(mode, 'platform_call', { action: 'call', endpoint: 'tasks/create', arguments: fresh });
    assert.equal(result.error, 'tool_not_allowed');
    assert.equal(tools.includes('list_project_tasks'), mode === 'read');
    assert.equal(tools.includes('read_project_task'), mode === 'read');
    assert.ok(!tools.includes('manage_project_task'));
  }
  const created = await invoke('write', 'platform_call', { action: 'call', endpoint: 'tasks/create', arguments: fresh });
  assert.equal(created.result.state, 'succeeded');
  const foreign = created.result.result.id;
  for (const task_id of ['blocked', foreign]) {
    const detail = await invoke('create', 'read_project_task', { repository: repoName, task_id });
    const expected_revision = detail.result.revision;
    const dedicated = await invoke('create', 'platform_call', { action: 'call', endpoint: 'tasks/manage', arguments: { repository: repoName, task_id, operation: 'cancel', expected_revision } });
    assert.equal(dedicated.result.error, 'channel_service_task_not_owned');
    const generic = await invoke('create', 'platform_call', { action: 'call', endpoint: 'management/task.instructions', arguments: { target: { project_id: '101', task_id },
      arguments: { instruction: '修改验收' }, expected_revision } });
    assert.equal(generic.result.error, 'channel_service_task_not_owned');
    const binding = groups.create.binding;
    await assert.rejects(async () => f.service.serviceBindings.guardCommand(binding, { source_conversation: binding.chat_id, project_id: '101',
      operation: 'task.cancel', target: JSON.stringify({ project_id: '101', task_id }) }), { code: 'channel_service_task_not_owned' });
  }
  for (const operation of ['contract', 'pause', 'retry', 'cancel']) {
    const task_id = 'blocked';
    const { result: detail } = await invoke('write', 'read_project_task', { repository: repoName, task_id });
    const changed = await invoke('write', 'platform_call', { action: 'call', endpoint: 'tasks/manage', arguments: { repository: repoName, task_id, operation,
      ...(operation === 'contract' ? { contract } : {}), expected_revision: detail.revision } });
    assert.equal(changed.result.state, 'succeeded', JSON.stringify(changed.result));
  }
});

test('a group task creation refusal names the accepted contract endpoints and creates nothing (#1560)', async t => {
  const f = await fixture(t);
  assert.equal((await f.bind()).status, 200);
  assert.equal((await f.setLevel('dispatch')).github_write, 'develop');
  await seedTable(f.h.store, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='101'");
  const contract = endpoint => ({ intent: 'development', repository: repo(101), request: '修复卡片登录跳转', contract: { goal: '修复卡片登录跳转', scope: ['static/channels.js'], criteria: ['点击卡片登录按钮能跳转'], endpoint } });
  const requests = [];
  f.modelState.respond = async (body, res) => {
    const seen = observations(body); requests.push({ tools: body.tools, seen });
    if (!seen.length) return platformCall(res, 'tasks/create', {}, 'describe');
    if (seen.length === 1) return platformCall(res, 'tasks/create', contract('pull_request'));
    if (seen.at(-1).state === 'failed') return platformCall(res, 'tasks/create', contract('reviewable_pull_request'));
    return say(res, '已交给项目团队修复卡片登录跳转。');
  };
  const before = copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n;
  const row = await done(f, await post(f.h, f.id, groupMessage('让项目团队修复卡片登录跳转')));
  assert.equal(row.state, 'completed', row.error);
  // The schema the model reads via platform_call describe states the three values and the development mapping.
  const [described, refused, created] = requests.at(-1).seen;
  const endpoint = described.arguments_schema.properties.contract.properties.endpoint;
  assert.deepEqual(endpoint.enum, ['report', 'review', 'reviewable_pull_request']);
  assert.match(described.description, /development/); assert.match(described.description, /reviewable_pull_request/);
  // A wrong value comes back as a failure receipt that names the accepted ones, and no task was created for it.
  assert.equal(refused.state, 'failed'); assert.equal(refused.result.error, 'invalid_task_endpoint');
  assert.deepEqual(refused.result.detail.accepted, ['report', 'review', 'reviewable_pull_request']);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM management_commands WHERE operation='task.create' AND state='failed'").n, 1);
  assert.equal(created.state, 'succeeded', JSON.stringify(created));
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, before + 1);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_tasks')).n, 1);
});

test('explicit group and private requests change another author’s Issue metadata with an audited source', async t => {
  const f = await fixture(t);
  assert.equal((await f.bind({ level: 'comment' })).status, 200);
  // Labels and assignees are issue-tier writes (#1540).
  await seedTable(f.h.store, "UPDATE policies SET capability_ceiling='issue' WHERE repository_id='101'");
  for (const [kind, issueEvent] of [['service', groupMessage], ['management', envelope]]) {
    let system;
    f.modelState.respond = async (body, res) => {
      system = body.messages[0].content;
      const count = observations(body).length;
      const action = ['labels', 'assignees'][count];
      if (!action) return say(res, '已更新 #12。');
      const writeArgs = { repository: repo(101), method: 'POST', path: '/issues/12/' + action, body: { [action]: [count === 0 ? 'bug' : 'alice'] }, key: action };
      return kind === 'service' ? platformCall(res, 'github/write', writeArgs) : call(res, 'github_write', writeArgs);
    };
    const row = await done(f, await post(f.h, f.id, issueEvent('给 #12 加 bug 标签，指派给 alice')));
    assert.equal(row.state, 'completed', row.error);
    assert.match(system, /explicit request in this (group|conversation)/i);
    const writes = copyAll(f.h.store, "SELECT path,actor FROM github_writes WHERE state='sent' ORDER BY path")
      .filter(w => JSON.parse(w.actor).kind === kind);
    assert.deepEqual(writes.map(w => w.path), ['/issues/12/assignees', '/issues/12/labels']);
    for (const w of writes) assert.ok(JSON.parse(w.actor).source_message);
  }
});

test('a group whose level writes Issues files one in a repository in scope with github_write; with read the tool is not offered and a forced call is refused (#381)', async t => {
  const f = await fixture(t), offered = [];
  assert.equal((await f.bind()).status, 200);
  await f.setLevel({ github_write: 'issue' });
  // The project's capability ceiling (#850) is the top of the group's tier: a new Issue needs issue (#1540).
  await seedTable(f.h.store, "UPDATE policies SET capability_ceiling='issue' WHERE repository_id='101'");
  const write = (repository, key) => ['platform_call', { action: 'call', endpoint: 'github/write', arguments: { repository, method: 'POST', path: '/issues', key, body: { title: 'Parser drops the last line', body: 'Reported in the group by @carol.' } } }];
  f.modelState.respond = async (body, res) => {
    offered.push(body.tools.map(tool => tool.function.name));
    const seen = observations(body);
    if (seen.length === 0) return call(res, 'platform_call', { action: 'list', domain: 'github' });
    if (seen.length === 1) return call(res, ...write(repo(101), 'group-report'));
    if (seen.length === 2) return call(res, ...write(repo(201), 'elsewhere'));
    return say(res, '已提报 Issue #44。');
  };
  const row = await done(f, await post(f.h, f.id, groupMessage('bot 帮我把这个问题提报成 Issue')));
  assert.equal(row.state, 'completed', row.error);
  const [githubList, wrote101, refused201] = observations(f.requests.at(-1));
  assert.ok(githubList.endpoints.some(entry => entry.endpoint === 'github/write'));
  assert.equal(wrote101.repository, repo(101), JSON.stringify(wrote101)); assert.deepEqual([wrote101.result.number, wrote101.result.status], [44, 201]);
  assert.equal(refused201.error, 'repository_out_of_scope');
  assert.ok(offered[0].includes('platform_call'));
  // #1170: the group's prompt states each repository's auto-merge policy as it is now, not a fixed ban.
  const system = f.requests.at(-1).messages[0].content;
  assert.ok(system.includes(`${repo(101)}: disallow`), system); assert.match(system, /disallow: never merge a pull request on your own/);
  // The write token carries exactly Issues write for this repository, and is revoked after the call.
  const posted = f.gh.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/issues'));
  assert.equal(posted.length, 1); assert.equal(posted[0].path, '/repos/agent-test-zone/admin-fixture-101/issues');
  assert.match(posted[0].body.body, /^Reported in the group by @carol\.\n\n<!-- dept-bot-write:[a-f0-9]{24} -->$/);
  const minted = f.gh.state.requests.filter(r => r.path.endsWith('/access_tokens')).map(r => r.body.permissions);
  assert.ok(minted.some(p => JSON.stringify(p) === JSON.stringify({ issues: 'write', metadata: 'read' })));
  assert.ok(minted.every(p => Object.entries(p).every(([name, level]) => level === 'read' || name === 'issues')));
  const ledger = copyGet(f.h.store, "SELECT * FROM github_writes WHERE state='sent'"), actor = JSON.parse(ledger.actor);
  assert.deepEqual([ledger.repository_id, ledger.method, ledger.path, ledger.status, ledger.html_url], ['101', 'POST', '/issues', 201, 'https://github.com/agent-test-zone/admin-fixture-101/issues/44']);
  assert.deepEqual([actor.kind, actor.service_role_id, actor.conversation_id], ['service', 'group-assistant', f.chat.id]); assert.ok(actor.grantor_id);
  // With Issues read only, github/write is omitted from list and a forced call is refused before GitHub.
  await f.setLevel('read'); offered.length = 0;
  f.modelState.respond = async (body, res) => {
    offered.push(body.tools.map(tool => tool.function.name));
    const seen = observations(body);
    if (!seen.length) return call(res, 'platform_call', { action: 'list', domain: 'github' });
    if (seen.length === 1) return call(res, ...write(repo(101), 'again'));
    return say(res, '不能提报。');
  };
  const second = await done(f, await post(f.h, f.id, groupMessage('bot 再提报一个')));
  assert.equal(second.state, 'completed', second.error);
  assert.ok(!offered[0].includes('github_write'));
  const [readList, readRefused] = observations(f.requests.at(-1));
  assert.deepEqual(readList.endpoints, []);
  assert.equal(readRefused.error, 'tool_not_allowed');
  assert.equal(f.gh.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/issues')).length, 1);
});

test('a develop group starts a workflow someone asks for and gets its run link, a comment group cannot; bindings saved before take Actions write once and keep their fence (#1072, #1540)', async t => {
  const f = await fixture(t), { h } = f;
  assert.equal((await f.bind()).status, 200);
  // Starting a workflow is a develop write (#1540): a group that creates tasks reads as develop, one at comment as issue.
  const level = await f.setLevel('dispatch');
  assert.deepEqual([level.level, level.github_write, level.permissions.github_actions], ['dispatch', 'develop', 'read']);
  await seedTable(h.store, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='101'");
  const nightly = ['platform_call', { action: 'call', endpoint: 'github/write', arguments: { repository: repo(101), method: 'POST', path: '/actions/workflows/nightly.yml/dispatches', key: 'nightly', body: { ref: 'main' } } }];
  f.modelState.respond = async (body, res) => observations(body).length ? say(res, '已触发 Nightly。') : call(res, ...nightly);
  const row = await done(f, await post(h, f.id, groupMessage('bot 跑一下 Nightly')));
  assert.equal(row.state, 'completed', row.error);
  const seen = observations(f.requests.at(-1))[0];
  assert.deepEqual([seen.repository, seen.result.workflow_run_id, seen.result.html_url, seen.result.status], [repo(101), 9001, 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9001', 200]);
  // A group that reads Actions routes late scheduled workflow advice to the built-in automation-rules skill (#1072, #576).
  assert.match(f.requests.at(-1).messages[0].content, /late scheduled workflow runs.*automation-rules\/SKILL\.md/i);
  const lateSkillRef = builtinSkillFiles('automation-rules').find(file => file.path === 'references/late-schedules.md')?.content ?? '';
  assert.match(lateSkillRef, /# Late scheduled workflow runs[\s\S]*Recommend once per repository/);
  // GitHub is asked for the run it started, with a token that holds Actions write only.
  const sent = f.gh.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/dispatches'));
  assert.deepEqual(sent.map(r => r.body), [{ ref: 'main', return_run_details: true }]);
  assert.ok(f.gh.state.requests.filter(r => r.path.endsWith('/access_tokens')).some(r => JSON.stringify(r.body.permissions) === JSON.stringify({ actions: 'write', metadata: 'read' })));
  assert.equal(copyGet(h.store, "SELECT html_url FROM github_writes WHERE state='sent' AND path LIKE '/actions/%'").html_url, 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9001');
  // A comment group (issue tier) reruns runs but does not start one: refused before GitHub.
  assert.equal((await f.setLevel('comment')).level, 'comment');
  f.modelState.respond = async (body, res) => observations(body).length ? say(res, '不能触发。') : call(res, ...nightly);
  assert.equal((await done(f, await post(h, f.id, groupMessage('bot 再跑一下 Nightly')))).state, 'completed');
  const refused = observations(f.requests.at(-1))[0].result;
  assert.deepEqual([refused.error, refused.needed, refused.tier], ['github_write_tier_insufficient', 'develop', 'issue']);
  assert.equal(f.gh.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/dispatches')).length, 1);
  // A comment binding saved before #1072 (per-resource writes, before the ladder) read Actions: on its own it now reads as
  // custom. The upgrade gives it Actions write once, so it reads as comment again, without a new revision or fence: the
  // group's history and computer stay. Nothing rewrites it onto the ladder (#1540): it reads as the issue tier as saved.
  const binding = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
  const legacy = { github_issues: 'write', github_pull_requests: 'write', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read',
    project_tasks: 'none', project_memory: 'read', project_configuration: 'none', schedules: 'none' };
  await seed(h.store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=?', JSON.stringify(legacy), binding.id);
  const view = async () => (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.equal((await view()).level, 'custom');
  const fence = await new ChannelServiceBindings(h.store, undefined).fence(f.chat.id);
  await h.store.settings.remove('channel_service_binding_actions_write_migrated');
  await h.stop(); await h.start();
  const upgraded = await view();
  assert.deepEqual([upgraded.level, upgraded.permissions.github_actions, upgraded.github_write, upgraded.revision], ['comment', 'write', 'issue', binding.revision]);
  assert.equal(await new ChannelServiceBindings(h.store, undefined).fence(f.chat.id), fence);
  assert.equal(JSON.parse((await channelGet(h.store, 'SELECT permissions FROM channel_service_bindings WHERE id=?', binding.id)).permissions).github_write, undefined);
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='channel.service_binding.actions_write_migrated'")).n, 1);
});

test('a project administrator binds one group at read and another at dispatch; every member of the dispatch group creates tasks, nobody in the read group writes (#849)', async t => {
  const f = await fixture(t), { h } = f, bindings = f.service.serviceBindings;
  const second = groupMessage('Second group discussion', 'ou_alice', 'oc_group_2'); second.event.message.mentions = []; await post(h, f.id, second);
  const chatB = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group_2'"));
  // A project administrator of 101 only, no super administrator involved.
  const admin = await maintainer(f, 'project-admin', ['101'], 'ou_project_admin');
  const scope = { kind: 'repositories', repositories: ['101'] };
  const a = await bindings.configure(admin, f.chat.id, { model_id: f.assistantModel.id, scope, level: 'read', enabled: true, expected_revision: 0 });
  await scriptedGroup(h.store, f.chat.id);
  const b = await bindings.configure(admin, chatB.id, { model_id: f.assistantModel.id, scope, level: 'dispatch', enabled: true, expected_revision: 0 });
  await scriptedGroup(h.store, chatB.id);
  assert.deepEqual([a.level, b.level, a.owner, b.owner], ['read', 'dispatch', 'project-admin', 'project-admin']);
  assert.equal(b.permissions.github_contents, 'read', 'dispatch never includes Contents write');
  const grants = async chat => JSON.parse((await channelGet(h.store, "SELECT g.capabilities FROM scoped_grants g JOIN channel_service_bindings b ON b.principal_id=g.principal_id WHERE b.chat_id=?", chat)).capabilities);
  assert.deepEqual([(await grants(f.chat.id)), (await grants(chatB.id))], [['tasks.read', 'knowledge.read'], ['tasks.read', 'tasks.write', 'knowledge.read']]);
  let offered;
  const create = (seen, res, request) => !seen.length ? platformCall(res, undefined, {}, 'list')
    : seen.length === 1 ? platformCall(res, 'tasks/create', { repository: repo(101), request, contract }) : say(res, '已处理。');
  // Group B: a member without a platform account and one with only read access both hand work to the Manager.
  await knowledgeActor(h.store, 'reader', '101', ['tasks.read']); await bindFixture(h, f.id, 'reader', 'ou_reader');
  for (const [speaker, request] of [['ou_stranger', '外部成员请求修复卡片链接'], ['ou_reader', '只读成员请求补充回归测试']]) {
    f.modelState.respond = async (body, res) => { offered = body.tools.map(tool => tool.function.name); return create(observations(body), res, request); };
    assert.equal((await done(f, await post(h, f.id, groupMessage(request, speaker, 'oc_group_2')))).state, 'completed');
    const [listed, receipt] = observations(f.requests.at(-1));
    assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
    assert.equal((await channelGet(h.store, 'SELECT chat_id FROM channel_service_tasks WHERE task_id=?', receipt.result.id)).chat_id, chatB.id);
    assert.ok(offered.includes('platform_call'));
    const eps = listed.endpoints.map(entry => entry.endpoint);
    assert.ok(eps.includes('tasks/create') && eps.includes('tasks/manage') && eps.includes('github/write'));
  }
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_stranger'").n, 0, 'the speaker never needed an account');
  // Group A: neither a task nor a GitHub write, whoever asks, and a forced call is refused before anything is sent.
  const tasks = copyGet(h.store, 'SELECT count(*) n FROM tasks').n;
  for (const [endpoint, args] of [['tasks/create', { repository: repo(101), request: '不该创建', contract }],
    ['github/write', { repository: repo(101), method: 'POST', path: '/issues', key: 'read-group', body: { title: 'No' } }]]) {
    f.modelState.respond = async (body, res) => { offered = body.tools.map(tool => tool.function.name); return observations(body).length ? say(res, '本群只读。') : platformCall(res, endpoint, args); };
    assert.equal((await done(f, await post(h, f.id, groupMessage('帮忙写一下', 'ou_project_admin')))).state, 'completed');
    assert.equal(observations(f.requests.at(-1))[0].error, 'tool_not_allowed');
    for (const tool of ['create_project_task', 'manage_project_task', 'github_write']) assert.ok(!offered.includes(tool), tool);
  }
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n, tasks);
  assert.ok(!f.gh.state.requests.some(r => r.method === 'POST' && r.path.endsWith('/issues')));
});

test('a binding takes a level or individual items; levels are exact sets and GitHub writes are one tier (#849, #1540)', async t => {
  const f = await fixture(t);
  for (const [input, error] of [[{ level: 'admin' }, 'channel_service_level_invalid'], [{ level: 'read', permissions: { delegation: 'allow' } }, 'channel_service_level_conflict'],
    [{ permissions: { github: 'read' } }, 'channel_service_permission_invalid'], [{ permissions: { delegation: 'write' } }, 'channel_service_permission_invalid'],
    [{ permissions: { project_tasks: 'custom' } }, 'channel_service_permission_invalid'],
    // A per-resource write is no longer an item (#1540): what a group writes is its github_write tier, and the code says so.
    [{ permissions: { github_issues: 'write' } }, 'channel_service_github_write_required'], [{ permissions: { github_write: 'admin' } }, 'channel_service_permission_invalid']]) {
    const refused = await f.bind(input); assert.equal(refused.status, 400); assert.equal(refused.value.error, error, JSON.stringify(input));
  }
  // Without a level or items a new binding starts at comment (#1540), which no old level equals; a level stays until it is changed.
  const bound = await f.bind(); assert.deepEqual([bound.value.level, bound.value.github_write, bound.value.task_mode], ['custom', 'comment', 'none']);
  assert.equal((await f.setLevel('comment')).level, 'comment');
  assert.equal((await f.bind({ participation: 'questions', expected_revision: 2 })).value.level, 'comment');
  // The old comment level is the issue tier, saved as a tier; every resource still reads.
  const comment = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.deepEqual([comment.github_write, comment.permissions.github_write, comment.permissions.github_issues], ['issue', 'issue', 'read']);
  // Each save says what changed in what the group may do (#1540): its tier, task mode and scope, before and after.
  const configured = async h => (await auditAll(h.store, "SELECT resource_id FROM audit WHERE action='channel.service_binding.configured' ORDER BY rowid")).map(row => row.resource_id);
  assert.match((await configured(f.h))[0], /: github_write - -> comment, project_tasks - -> none, scope - -> repositories$/);
  assert.match((await configured(f.h))[1], /: github_write comment -> issue$/);
  const merging = await f.setLevel({ github_write: 'merge' });
  assert.deepEqual([merging.level, merging.github_write, merging.permissions.github_contents], ['custom', 'merge', 'read']);
  // Choosing items that equal a level reads as that level again.
  assert.equal((await f.setLevel({ github_write: 'issue' })).level, 'comment');
  const listed = (await f.admin('/api/channels/service-bindings')).value;
  assert.deepEqual(listed.levels.map(l => l.id), ['read', 'comment', 'dispatch']);
  // The advertised presets are in the shape a save takes, so a client applying one is not refused.
  assert.deepEqual(listed.levels.map(l => [l.permissions.github_write, l.permissions.github_issues, l.permissions.project_tasks]), [['read', 'read', 'none'], ['issue', 'read', 'none'], ['develop', 'read', 'create']]);
  assert.equal((await f.setLevel(listed.levels.find(l => l.id === 'dispatch').permissions)).level, 'dispatch');
  assert.deepEqual(listed.github_levels.map(l => [l.id, l.permissions.github_write, l.permissions.github_actions, 'project_tasks' in l.permissions]), [['read', 'read', 'read', false], ['comment', 'issue', 'read', false]]);
  const preset = await f.setLevel(listed.github_levels.find(l => l.id === 'comment').permissions);
  assert.deepEqual([preset.github_write, preset.github_level, preset.task_mode], ['issue', 'comment', 'create']);
  assert.deepEqual(listed.github_write_tiers.map(tier => tier.id), ['read', 'comment', 'issue', 'develop', 'merge']);
  // The console starts a new binding at comment (#1540).
  assert.deepEqual([listed.default_permissions.github_write, listed.default_permissions.project_tasks], ['comment', 'none']);
  assert.ok(listed.permission_items.some(item => item.id === 'github_contents' && item.group === 'github'));
  assert.equal('service_roles' in listed, false, 'group bindings no longer depend on separate service role templates');
});

test('upgrading from pre-#1249 migrates role permissions, model, prompt and harness onto each binding while preserving its exact fence (#849, #1249)', async t => {
  const f = await fixture(t), { h } = f;
  // Seed pre-#1249 legacy service_roles rows directly, as an existing deployment before upgrade holds them.
  const now = new Date().toISOString();
  await seed(h.store, `INSERT INTO service_roles(id,builtin,enabled,name,responsibility,prompt,model_id,permissions,budget,revision,created_at,updated_at,harness)
    VALUES('custom-legacy',0,1,'派活助手','负责协助派活','先说结论。',?,?,NULL,1,?,?,'pi')`,
    f.assistantModel.id, JSON.stringify({ conversation_history: 'read', github: 'read', project_tasks: 'none', delegation: 'allow' }), now, now);
  await seed(h.store, `INSERT OR REPLACE INTO service_roles(id,builtin,enabled,name,responsibility,prompt,model_id,permissions,budget,revision,created_at,updated_at,harness)
    VALUES('repository-assistant',1,1,'仓库问答助手','群聊默认推荐的助手：查询 GitHub Issue 和 PR、解释代码仓，不给工作角色派活。','',?,?,NULL,1,?,?,'native')`,
    f.assistantModel.id, JSON.stringify({ github: 'read' }), now, now);
  const second = groupMessage('Second group discussion', 'ou_alice', 'oc_group_2'); second.event.message.mentions = []; await post(h, f.id, second);
  const chatB = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group_2'"));
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  assert.equal((await f.bind({}, chatB.id)).status, 200);
  // Rewind both bindings to their pre-#849 / pre-#1249 on-disk shape: legacy service_role_id, NULL permissions/model_id/prompt.
  await seed(h.store, "UPDATE channel_service_bindings SET service_role_id='custom-legacy',permissions=NULL,model_id=NULL,prompt=NULL,harness='native' WHERE chat_id=?", f.chat.id);
  await seed(h.store, "UPDATE channel_service_bindings SET service_role_id='repository-assistant',permissions=NULL,model_id=NULL,prompt=NULL,harness='native' WHERE chat_id=?", chatB.id);
  const previousFence = async chat => {
    const binding = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', chat)), role = serviceRole(h.store, binding.service_role_id);
    return digest(JSON.stringify({ context: (await channelGet(h.store, 'SELECT context_revision FROM channel_chats WHERE id=?', chat)).context_revision,
      binding: [binding.id, binding.revision, binding.enabled, revision(h.store, binding.principal_id)], role: [role.id, role.enabled, role.permissions],
      grants: copyAll(h.store, "SELECT * FROM scoped_grants WHERE principal_id=? AND policy='channel_service_binding' AND revoked_at IS NULL ORDER BY scope,tenant_id,project_id", binding.principal_id)
        .map(g => [g.id, revision(h.store, g.grantor_id)]) }));
  };
  const fences = [(await previousFence(f.chat.id)), (await previousFence(chatB.id))], revisions = (await channelAll(h.store, 'SELECT revision FROM channel_service_bindings ORDER BY chat_id')).map(r => r.revision);
  // Seed a pre-upgrade own task under the legacy service_role_id and fence.
  const bindingA = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
  new OwnTasks(h.store);
  await seed(h.store, `INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at)
    VALUES('own-legacy-1','custom-legacy','channel',?,?,?,'升级前分析','completed',?,1,1)`,
    bindingA.id, bindingA.principal_id, fences[0], h.store.secrets.seal({ rounds: [{ instruction: '核对', conclusion: '正常', at: 1 }] }, 'own-task:own-legacy-1'));
  await h.stop(); await h.start();
  // The restarted store has migrated permissions + inline assistant fields without incrementing revision or rotating fences.
  const restarted = new ChannelServiceBindings(h.store, undefined);
  assert.deepEqual([await restarted.fence(f.chat.id), await restarted.fence(chatB.id)], fences);
  assert.deepEqual((await channelAll(h.store, 'SELECT revision FROM channel_service_bindings ORDER BY chat_id')).map(r => r.revision), revisions);
  // Pre-upgrade own tasks remain accessible under the preserved fence & legacy service_role_id.
  assert.deepEqual((await new OwnTasks(h.store).list({ service_role_id: 'custom-legacy', kind: 'channel', owner_id: bindingA.id, principal_id: bindingA.principal_id, fence: await restarted.fence(f.chat.id) })).own_tasks.map(r => r.task_id), ['own-legacy-1']);
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='channel.service_binding.level_migrated'")).n, 2);
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='channel.service_binding.assistant_migrated'")).n, 2);
  const views = (await f.admin('/api/channels/service-bindings')).value.bindings, view = chat => views.find(b => b.chat_id === chat);
  assert.deepEqual([view(chatB.id).github_level, view(chatB.id).task_mode, view(chatB.id).permissions.project_memory], ['read', 'none', 'none']);
  // Saved on Native before the upgrade: Native is gone (#1257), so the group runs on Pi.
  assert.equal(view(chatB.id).harness, 'pi');
  assert.match(view(chatB.id).prompt, /由本群的权限档位决定/);
  const [repositoryRole] = await h.store.pg.sql`SELECT responsibility,harness FROM service_roles WHERE id='repository-assistant'`;
  assert.match(repositoryRole.responsibility, /由本群的权限档位决定/);
  assert.equal(repositoryRole.harness, 'pi');
  assert.deepEqual([view(f.chat.id).level, view(f.chat.id).model_id, view(f.chat.id).harness, view(f.chat.id).permissions.legacy_delegation_controls],
    ['custom', f.assistantModel.id, 'pi', 'allow']);
  assert.equal(view(f.chat.id).prompt, '负责协助派活\n\n先说结论。');
  // Mutating the retired service_roles row no longer affects the migrated binding's model, prompt or permissions.
  await seed(h.store, "UPDATE service_roles SET permissions=?,prompt='已被废弃',model_id=NULL WHERE id='custom-legacy'", JSON.stringify({ github: 'none', delegation: 'deny' }));
  // The migrated binding answers through the in-process fixture model on the scripted test driver.
  await scriptedGroup(h.store, f.chat.id);
  let system;
  f.modelState.respond = async (body, res) => {
    system = body.messages[0].content; const seen = observations(body);
    if (!seen.length) return platformCall(res, 'tasks/create', { repository: repo(101), request: '迁移后仍可派活', contract });
    if (seen.length === 1) return platformCall(res, 'tasks/manage', { repository: repo(101), task_id: seen[0].result.id, operation: 'pause', expected_revision: 'x' });
    if (seen.length === 2) return call(res, 'read_role_memory', { key: 'release-window' });
    return say(res, '已派活。');
  };
  assert.equal((await done(f, await post(h, f.id, groupMessage('迁移后派个活')))).state, 'completed');
  const [created, paused, mem] = observations(f.requests.at(-1));
  assert.equal(created.state, 'succeeded', JSON.stringify(created)); assert.equal(paused.error, 'operation_not_allowed', 'pausing was never part of the old set');
  assert.equal(mem.error, 'tool_not_allowed', 'retired SQLite role memory tool is no longer offered');
  assert.match(system, /负责协助派活[^]*先说结论/);
  assert.doesNotMatch(system, /已被废弃/);
  // An untouched legacy binding whose legacy service role is disabled (e.g. by project deletion) pauses until re-saved.
  await seed(h.store, "UPDATE service_roles SET enabled=0 WHERE id='custom-legacy'");
  const disabledView = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.deepEqual([disabledView.state, disabledView.error], ['paused', 'service_role_unavailable']);
  const recovered = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: f.assistantModel.id, prompt: '恢复后的提示', expected_revision: disabledView.revision });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.value));
  assert.deepEqual([recovered.value.state, recovered.value.error], ['active', null]);
  assert.equal((await channelGet(h.store, 'SELECT service_role_id FROM channel_service_bindings WHERE chat_id=?', f.chat.id)).service_role_id, 'group-assistant');
});

test('max-length legacy responsibility (2000) + prompt (32000) migrates losslessly and stays editable up to 35000 chars (#1249)', async t => {
  const f = await fixture(t), { h } = f;
  const now = new Date().toISOString();
  const maxResp = 'r'.repeat(2000), maxPrompt = 'p'.repeat(32000);
  await seed(h.store, `INSERT INTO service_roles(id,builtin,enabled,name,responsibility,prompt,model_id,permissions,budget,revision,created_at,updated_at,harness)
    VALUES('max-legacy',0,1,'超长角色',?,?,?,?,NULL,1,?,?,'native')`,
    maxResp, maxPrompt, f.assistantModel.id, JSON.stringify({ github: 'read' }), now, now);
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  await seed(h.store, "UPDATE channel_service_bindings SET service_role_id='max-legacy',prompt=NULL,model_id=NULL WHERE chat_id=?", f.chat.id);
  await h.stop(); await h.start();
  const migrated = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.equal(migrated.prompt.length, 34002);
  assert.equal(migrated.prompt, `${maxResp}\n\n${maxPrompt}`);
  // Re-saving with the full 34002-char migrated prompt (and up to 35000 chars) succeeds; 35001 chars is rejected.
  const keep = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: f.assistantModel.id, prompt: migrated.prompt, expected_revision: migrated.revision });
  assert.equal(keep.status, 200, JSON.stringify(keep.value));
  assert.equal(keep.value.prompt.length, 34002);
  const atCap = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: f.assistantModel.id, prompt: 'x'.repeat(35000), expected_revision: keep.value.revision });
  assert.equal(atCap.status, 200, JSON.stringify(atCap.value));
  const overCap = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: f.assistantModel.id, prompt: 'x'.repeat(35001), expected_revision: atCap.value.revision });
  assert.deepEqual([overCap.status, overCap.value.error], [400, 'invalid_field']);
});

test('organization scope refuses restricted shared models when empty and pauses fail-closed if a new unauthorized repo joins (#1249)', async t => {
  const f = await fixture(t), { h } = f, bindings = f.service.serviceBindings;
  const tenant = copyGet(h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  // Create a restricted shared model covering current org repos 101 & 102 only.
  const restricted = (await f.admin('/api/models', 'POST', { model_name: 'Org-restricted shared', api_url: f.assistantModel.api_url, api_key: 'fixture-provider-key' })).value.model;
  await f.admin('/api/models/' + restricted.id + '/projects', 'PUT', { repository_ids: ['101', '102'] });
  // Empty organization refuses a restricted shared model.
  await seedTable(h.store, "INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:99','github.com','99','empty-org')");
  const emptyRefused = await f.bind({ scope: { kind: 'organization', organization: 'github.com:99' }, model_id: restricted.id });
  assert.deepEqual([emptyRefused.status, emptyRefused.value.error], [409, 'channel_service_model_unavailable']);
  // Organization scope with 101 & 102 accepts the restricted shared model because every current repo is authorized.
  const bound = await f.bind({ scope: { kind: 'organization', organization: tenant }, model_id: restricted.id });
  assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.equal(bound.value.state, 'active');
  // A new repository 103 joins the organization without authorizing the restricted model -> binding pauses fail-closed.
  const accountId = copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id;
  await repository(f.admin, accountId, '103');
  await seedTable(h.store, 'INSERT OR REPLACE INTO identity_projects(project_id,tenant_id) VALUES(?,?)', '103', tenant);
  const pausedView = (await bindings.view((await bindings.get(f.chat.id))));
  assert.deepEqual([pausedView.state, pausedView.error, pausedView.model_gaps], ['paused', 'channel_service_model_unavailable', ['fixture/project-103']]);
  const callsBefore = f.requests.length;
  f.modelState.respond = async (_body, res) => say(res, '不应回答');
  const failedTurn = await done(f, await post(h, f.id, groupMessage('新仓库加入后提问')));
  assert.deepEqual([failedTurn.state, failedTurn.error], ['failed', 'channel_service_model_unavailable']);
  assert.equal(f.requests.length, callsBefore, 'group fails closed without calling the model when a new org repo lacks model grant');
  await until(() => f.wire.sent.find(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('暂时遇到服务异常未能回复')));
  assert.ok(!f.wire.sent.some(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('fixture/project-103')));
});

test('deleteProjectRecords clears group binding model_id, bumps revision and writes model_cleared audit (#1249)', async t => {
  const f = await fixture(t), { h } = f;
  const own = (await f.admin('/api/models', 'POST', { repository_id: '101', model_name: 'Project 101 own', api_url: f.assistantModel.api_url, api_key: 'fixture-provider-key' })).value.model;
  const bound = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: own.id });
  assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.deepEqual([bound.value.model_id, bound.value.revision], [own.id, 1]);
  await removeProjectRecords(h.store, '101');
  const after = (await channelGet(h.store, 'SELECT id,model_id,revision FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
  assert.deepEqual([after.model_id, after.revision], [null, 2]);
  assert.ok((await auditGet(h.store, "SELECT 1 FROM audit WHERE action='channel.service_binding.model_cleared' AND resource_id=?", after.id)));
});

/** A project administrator as the console sees one: a platform account with config.write on the given projects. */
async function projectAdmin(f, name, projects, open_id) {
  const context = await maintainer(f, name, projects, open_id);
  return { context, user: { id: name, username: name, role: 'project_admin', csrf: '', repositories: projects, context } };
}
const roles = async (f, user, method, path, body = {}) => { try { return { status: 200, value: await serviceRolesApi(f.h.store, user, method, path, body) }; } catch (error) { return { status: error.status, value: { error: error.code, detail: error.detail } }; } };

test('a project administrator configures a group directly with a project model or shared model and custom prompt, including multi-repo groups (#849, #1249)', async t => {
  const f = await fixture(t), { h } = f, bindings = f.service.serviceBindings;
  const second = groupMessage('Second group discussion', 'ou_alice', 'oc_group_2'); second.event.message.mentions = []; await post(h, f.id, second);
  const chatB = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group_2'"));
  const pa = await projectAdmin(f, 'project-admin', ['101', '102'], 'ou_project_admin');
  const own = (await f.admin('/api/models', 'POST', { repository_id: '101', model_name: 'Project 101 model', api_url: f.assistantModel.api_url, api_key: 'fixture-provider-key' })).value.model;
  // Project admins cannot access /api/service-roles; group models and prompts are set directly on each binding.
  assert.deepEqual((await roles(f, pa.user, 'GET', '/api/service-roles')).value.service_roles, []);
  assert.equal((await roles(f, pa.user, 'POST', '/api/service-roles', { project_id: '101', name: 'x' })).value.error, 'super_admin_required');
  // Single-repo group with project 101's own model and custom prompt: succeeds and bills project 101.
  const bound = await bindings.configure(pa.context, f.chat.id, { model_id: own.id, prompt: '先给结论。', scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: 0 });
  await scriptedGroup(h.store, f.chat.id);
  assert.deepEqual([bound.state, bound.model_id, bound.model.project_id, bound.prompt], ['active', own.id, '101', '先给结论。']);
  // Project 101's own model cannot cover a 2-repo group; refusal names project 102.
  await assert.rejects(bindings.configure(pa.context, chatB.id, { model_id: own.id, prompt: '跨仓问答。', scope: { kind: 'repositories', repositories: ['101', '102'] }, enabled: true, expected_revision: 0 }),
    error => error.code === 'channel_service_model_unavailable' && JSON.stringify(error.detail) === JSON.stringify({ projects: [repo(102)] }));
  // With a shared model covering both repos, the project admin configures a multi-repo group with a custom prompt without needing a super admin!
  const multi = await bindings.configure(pa.context, chatB.id, { model_id: f.assistantModel.id, prompt: '先汇总双仓差异。', scope: { kind: 'repositories', repositories: ['101', '102'] }, enabled: true, expected_revision: 0 });
  await scriptedGroup(h.store, chatB.id);
  assert.deepEqual([multi.state, multi.model_id, multi.prompt], ['active', f.assistantModel.id, '先汇总双仓差异。']);
  // Organization scope refuses a project-owned model.
  const tenant = copyGet(h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  await assert.rejects(bindings.configure(resolvePrincipalActor(h.store, f.principal, null), f.chat.id, { model_id: own.id, scope: { kind: 'organization', organization: tenant }, enabled: true, expected_revision: 1 }),
    { code: 'shared_model_required' });
  // Listed models for project-admin expose 101's own model and authorized shared model, never 201's.
  const listedModels = (await bindings.list(pa.context)).models;
  assert.ok(listedModels.some(m => m.id === own.id && m.project_id === '101'));
  assert.ok(listedModels.some(m => m.id === f.assistantModel.id && m.project_id === null));
  // Turns use the binding's model and custom prompt, and single-repo group bills project 101.
  f.modelState.respond = async (body, res) => say(res, '项目专属助手已回答。');
  assert.equal((await done(f, await post(h, f.id, groupMessage('你好')))).state, 'completed');
  const billed = copyAll(h.store, 'SELECT repository_id,service_role_id,model_id FROM model_requests WHERE conversation_id=?', f.chat.id).map(r => ({ ...r }));
  assert.ok(billed.length && billed.every(r => r.repository_id === '101' && r.service_role_id === 'group-assistant' && r.model_id === own.id), JSON.stringify(billed));
  assert.match(f.requests.at(-1).messages[0].content, /maintainers of this group assistant[^]*先给结论/);
});

test('a group may only use a model every project in its scope has: saves and each turn refuse otherwise, naming the projects (#849, #1249)', async t => {
  const f = await fixture(t), { h } = f;
  const share = repositories => f.admin('/api/models/' + f.assistantModel.id + '/projects', 'PUT', { repository_ids: repositories });
  // The shared model is authorized to 101 only: a group over 101 and 102 is refused, naming 102.
  await share(['101']);
  const refused = await f.bind();
  assert.deepEqual([refused.status, refused.value.error, refused.value.detail], [409, 'channel_service_model_unavailable', { projects: [repo(102)] }]);
  const bound = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } }); assert.equal(bound.status, 200, JSON.stringify(bound.value));
  // A group over one repository bills it; its model is checked against that repository per request too.
  f.modelState.respond = async (body, res) => say(res, '已回答。');
  assert.equal((await done(f, await post(h, f.id, groupMessage('第一次提问')))).state, 'completed');
  assert.ok(copyAll(h.store, 'SELECT repository_id FROM model_requests WHERE conversation_id=?', f.chat.id).every(r => r.repository_id === '101'));
  // Changing the binding to a model the group's project lacks is refused, naming the project.
  const lacking = (await f.admin('/api/models', 'POST', { model_name: 'Unshared', api_url: f.assistantModel.api_url, api_key: 'fixture-provider-key' })).value.model;
  await f.admin('/api/models/' + lacking.id + '/projects', 'PUT', { repository_ids: [] });
  const change = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] }, model_id: lacking.id, expected_revision: 1 });
  assert.deepEqual([change.status, change.value.error, change.value.detail], [409, 'channel_service_model_unavailable', { projects: [repo(101)] }]);
  // Withdrawn later: the next turn answers that the model is unavailable, names the project and sends no model request.
  await share([]);
  const before = f.requests.length;
  const row = await done(f, await post(h, f.id, groupMessage('第二次提问')));
  assert.deepEqual([row.state, row.error], ['failed', 'channel_service_model_unavailable']);
  assert.equal(f.requests.length, before, 'never another model');
  await until(() => f.wire.sent.find(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('暂时遇到服务异常未能回复')));
  assert.ok(!f.wire.sent.some(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes(repo(101))));
  const view = (await f.admin('/api/channels/service-bindings')).value.bindings[0];
  assert.deepEqual([view.state, view.error, view.model_gaps], ['paused', 'channel_service_model_unavailable', [repo(101)]]);
});

test('upgrading authorizes each enabled group\'s shared model to the projects it already read, so no group stops (#849)', async t => {
  const f = await fixture(t), { h } = f;
  assert.equal((await f.bind()).status, 200);
  // Before the model rule a group's model needed no authorization to its projects.
  await seed(h.store, 'DELETE FROM model_projects WHERE model_id=?', f.assistantModel.id);
  await h.store.settings.remove('channel_service_binding_models_migrated');
  await h.stop(); await h.start();
  assert.deepEqual(copyAll(h.store, 'SELECT repository_id FROM model_projects WHERE model_id=? ORDER BY repository_id', f.assistantModel.id).map(r => r.repository_id), ['101', '102']);
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='model.sharing_migrated'")).n, 2);
  assert.deepEqual((await f.admin('/api/channels/service-bindings')).value.bindings[0].model_gaps, []);
});

test('removing a project clears group bindings referencing that project\'s own model while leaving shared models intact (#849, #1249)', async t => {
  const f = await fixture(t), { h } = f;
  const second = groupMessage('Second group discussion', 'ou_alice', 'oc_group_2'); second.event.message.mentions = []; await post(h, f.id, second);
  const chatB = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group_2'"));
  const own = (await f.admin('/api/models', 'POST', { repository_id: '101', model_name: 'Project 101 model', api_url: f.assistantModel.api_url, api_key: 'fixture-provider-key' })).value.model;
  assert.equal((await f.bind({ model_id: own.id, scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  assert.equal((await f.bind({ model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['102'] } }, chatB.id)).status, 200);
  await removeProjectRecords(h.store, '101');
  assert.equal((await channelGet(h.store, 'SELECT model_id FROM channel_service_bindings WHERE chat_id=?', f.chat.id)).model_id, null);
  assert.equal((await channelGet(h.store, 'SELECT model_id FROM channel_service_bindings WHERE chat_id=?', chatB.id)).model_id, f.assistantModel.id);
});

test('decoupled group permissions default project_memory to read, preserve stored none, allow orthogonal read+dispatch, and always permit computer/browser (#1206)', async t => {
  const mgr = await managerFixture(t);
  const f = await fixture(t, mgr.manager), { h } = f;
  await f.admin('/api/repositories/101/knowledge-files', 'POST', { name: 'bot-notes.md', content: 'Project bot runtime guidance.' });
  const bound = await f.bind();
  assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.deepEqual([bound.value.github_write, bound.value.task_mode, bound.value.permissions.project_memory, bound.value.permissions.project_configuration, bound.value.permissions.schedules],
    ['comment', 'none', 'read', 'none', 'none']);
  assert.equal(bound.value.permissions.computer, undefined);
  assert.equal(bound.value.permissions.browser, undefined);
  const listed = (await f.admin('/api/channels/service-bindings')).value;
  assert.deepEqual(listed.github_levels.map(l => l.id), ['read', 'comment']);
  assert.equal(listed.default_permissions.project_memory, 'read');
  assert.ok(!listed.permission_items.some(item => ['computer', 'browser', 'delegation'].includes(item.id)));

  // Existing stored bindings keep project_memory=none while legacy computer/browser deny normalize to always allowed.
  const bindingRow = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
  await seed(h.store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=?',
    JSON.stringify({ ...JSON.parse(bindingRow.permissions), computer: 'deny', browser: 'deny', project_memory: 'none' }), bindingRow.id);
  const preserved = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
  assert.deepEqual([preserved.github_write, preserved.task_mode, preserved.permissions.project_memory], ['comment', 'none', 'none']);
  assert.equal(preserved.permissions.computer, undefined);
  assert.equal(preserved.permissions.browser, undefined);
  // An unrelated edit keeps stored project_memory=none unchanged.
  const reedit = await f.bind({ participation: 'questions', expected_revision: preserved.revision });
  assert.equal(reedit.status, 200, JSON.stringify(reedit.value));
  assert.equal(reedit.value.permissions.project_memory, 'none');

  // Orthogonal combination: GitHub read + tasks create + project_memory read (no GitHub write, no project schedules).
  const ortho = await f.setLevel({ github_write: 'read', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read', project_tasks: 'create', project_memory: 'read', schedules: 'none' });
  assert.deepEqual([ortho.github_level, ortho.task_mode, ortho.permissions.project_memory], ['read', 'create', 'read']);
  let offered;
  f.modelState.respond = async (body, res) => {
    offered = body.tools.map(tool => tool.function.name);
    const seen = observations(body);
    if (!seen.length) return platformCall(res, 'query/search_knowledge', { target: { project_id: repo(101) }, arguments: { query: 'bot' } });
    if (seen.length === 1) return platformCall(res, 'tasks/create', { repository: repo(101), request: '只读加派活测试', contract });
    if (seen.length === 2) return platformCall(res, 'github/write', { repository: repo(101), method: 'POST', path: '/issues', key: 'no-write', body: { title: 'Denied' } });
    return say(res, '完成验证。');
  };
  const row = await done(f, await post(h, f.id, groupMessage('查一下知识并派活')));
  assert.equal(row.state, 'completed', row.error);
  assert.ok(offered.includes('platform_call'));
  assert.ok(!offered.includes('github_write') && !offered.includes('management_query') && !offered.includes('create_project_task'));
  const groupSystem = f.requests.at(-1).messages[0].content;
  const groupSeed = JSON.parse(f.requests.at(-1).messages[1].content);
  assert.match(groupSystem, /same launchpad bot platform/);
  assert.match(groupSystem, /never contrast yourself with "the bot"/);
  assert.match(groupSystem, /never expose internal permission keys/);
  assert.doesNotMatch(groupSystem, /unless asked/);
  assert.match(groupSystem, /check the repository's tier in context\.scope\.repository_github_write \(or via list_projects\): only where it is "develop" or "merge"/);
  assert.doesNotMatch(groupSystem, /open a bot PR/);
  assert.equal(groupSeed.context.scope.repository_ceilings[repo(101)], 'read');
  assert.equal(groupSeed.context.scope.repository_github_write[repo(101)], 'read');
  const [knowledgeRes, createdRes, writeRes] = observations(f.requests.at(-1));
  assert.ok(!knowledgeRes.error, JSON.stringify(knowledgeRes));
  assert.equal(createdRes.state, 'succeeded', JSON.stringify(createdRes));
  assert.equal(writeRes.error, 'tool_not_allowed');
});

test('upgrading to #1206 preserves the exact authorization fence of pre-#1206 bindings carrying computer/browser/legacy keys', async t => {
  const f = await fixture(t), { h } = f;
  assert.equal((await f.bind()).status, 200);
  const bindings = new ChannelServiceBindings(h.store, undefined);
  const bindingRow = async () => (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
  const expectedFence = async slotJson => digest(JSON.stringify({
    context: (await channelGet(h.store, 'SELECT context_revision FROM channel_chats WHERE id=?', f.chat.id)).context_revision,
    binding: [(await bindingRow()).id, (await bindingRow()).revision, (await bindingRow()).enabled, revision(h.store, (await bindingRow()).principal_id)],
    role: ['group-assistant', 1, slotJson],
    grants: copyAll(h.store, "SELECT * FROM scoped_grants WHERE principal_id=? AND policy='channel_service_binding' AND revoked_at IS NULL ORDER BY scope,tenant_id,project_id", (await bindingRow()).principal_id)
      .map(g => [g.id, revision(h.store, g.grantor_id)]),
  }));
  const cases = [
    // Standard pre-#1206 read binding (computer: deny, browser: deny, project_memory: none).
    {
      raw: { computer: 'deny', browser: 'deny', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
      expected: { computer: 'deny', browser: 'deny', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
    },
    // Pre-#1206 comment binding with computer/browser allow and Actions write (Actions write masks to read in fence per #1072).
    {
      raw: { computer: 'allow', browser: 'allow', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'write', github_pull_requests: 'write', github_actions: 'write', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
      expected: { computer: 'allow', browser: 'allow', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'write', github_pull_requests: 'write', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
    },
    // Pre-browser binding (stored computer: allow without browser key; pre-#1206 normalized browser to allow).
    {
      raw: { computer: 'allow', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
      expected: { computer: 'allow', browser: 'allow', delegation: 'deny', project_tasks: 'none', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read' },
    },
    // Pre-#1206 custom computer + legacy task masks in original key order.
    {
      raw: { computer: 'custom', browser: 'allow', delegation: 'allow', project_tasks: 'custom', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read', legacy_repository: 'read', legacy_commands: 'allow', legacy_project_tasks: 'none', legacy_delegation_controls: 'allow' },
      expected: { computer: 'custom', browser: 'allow', delegation: 'allow', project_tasks: 'custom', project_memory: 'none', project_configuration: 'none', schedules: 'none', github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read', legacy_repository: 'read', legacy_commands: 'allow', legacy_project_tasks: 'none', legacy_delegation_controls: 'allow' },
    },
  ];
  for (const { raw, expected } of cases) {
    await seed(h.store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=?', JSON.stringify(raw), (await bindingRow()).id);
    assert.equal((await bindings.fence(f.chat.id)), (await expectedFence(JSON.stringify(expected))));
    const listed = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === f.chat.id);
    assert.equal(listed.permissions.computer, undefined);
    assert.equal(listed.permissions.browser, undefined);
    assert.equal(listed.permissions.legacy_repository, undefined);
    assert.equal(listed.permissions.legacy_commands, undefined);
  }
  // Explicitly saving the binding after #1206 increments revision, drops retired keys from storage, and rotates the fence.
  const beforeFence = (await bindings.fence(f.chat.id));
  const updated = await f.bind({ participation: 'questions', expected_revision: (await bindingRow()).revision });
  assert.equal(updated.status, 200, JSON.stringify(updated.value));
  assert.notEqual((await bindings.fence(f.chat.id)), beforeFence);
  const savedRaw = JSON.parse((await bindingRow()).permissions);
  assert.equal(Object.hasOwn(savedRaw, 'computer'), false);
  assert.equal(Object.hasOwn(savedRaw, 'browser'), false);
});

test('group list_projects and turn seed expose each repository capability_ceiling across mixed ceilings (#1270)', async t => {
  const f = await fixture(t), { h } = f;
  await seedTable(h.store, "UPDATE policies SET capability_ceiling='comment',review_enabled=1,development_enabled=0 WHERE repository_id='101'");
  await seedTable(h.store, "UPDATE policies SET capability_ceiling='develop',review_enabled=1,development_enabled=1 WHERE repository_id='102'");
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101', '102'] }, level: 'dispatch' })).status, 200);
  let seed, projects;
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (!seen.length) { seed = JSON.parse(body.messages[1].content); return call(res, 'list_projects', {}); }
    projects = seen[0].projects;
    return say(res, '已查看仓库上限。');
  };
  assert.equal((await done(f, await post(h, f.id, groupMessage('哪些仓库可以开 PR？')))).state, 'completed');
  assert.deepEqual(seed.context.scope.repository_ceilings, { [repo(101)]: 'comment', [repo(102)]: 'develop' });
  assert.deepEqual(projects.map(p => [p.repository, p.capability_ceiling]), [[repo(101), 'comment'], [repo(102), 'develop']]);
  // #1540: what this develop group may write in each repository is its tier capped by that ceiling, and the prompt says to check it first.
  assert.deepEqual(seed.context.scope.repository_github_write, { [repo(101)]: 'comment', [repo(102)]: 'develop' });
  assert.deepEqual(projects.map(p => [p.repository, p.github_write]), [[repo(101), 'comment'], [repo(102), 'develop']]);
});

// The prompt and seed only: whether a real model then declines up front is measured in the PR with the same model (#1540).
test('a group\'s seed gives each repository the lower of its tier and the ceiling, and its prompt says to check that before taking work (#1540)', async t => {
  const f = await fixture(t), { h } = f;
  await seedTable(h.store, "UPDATE policies SET capability_ceiling='merge' WHERE repository_id IN ('101','102')");
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101', '102'] }, permissions: { github_write: 'issue', project_tasks: 'create' } })).status, 200);
  let seed, system;
  f.modelState.respond = async (body, res) => { seed = JSON.parse(body.messages[1].content); system = body.messages[0].content; return say(res, '本群在这两个仓库是「可提 Issue」，派不了改代码开 PR 的任务。'); };
  assert.equal((await done(f, await post(h, f.id, groupMessage('帮忙改一下代码开个 PR')))).state, 'completed');
  assert.deepEqual(seed.context.scope.repository_github_write, { [repo(101)]: 'issue', [repo(102)]: 'issue' });
  assert.match(system, /GitHub write tiers: context\.scope\.repository_github_write/);
  assert.match(system, /code changes need develop\. Before taking on a request that needs a GitHub write or such a task, check the tier for that repository/);
  assert.match(system, /whoever configures this group's binding must raise its GitHub write tier/);
  assert.doesNotMatch(system, /unless someone here explicitly asks for that push/);
});

// Safe shutdown (#1463): a group turn stops at its next model request without a failure card; its message waits, and once
// the pause is lifted the same turn continues and the group gets exactly one answer.
test('a group turn paused for an update continues as the same turn and answers once', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await fixture(t); assert.equal((await f.bind()).status, 200);
  let begun = false;
  f.modelState.respond = async (body, res) => {
    if (!observations(body).length) {
      // The update is requested while the turn's first tool call runs.
      if (!begun) { begun = true; safeShutdown.begin({ waitMs: 60_000, by: 'test' }); }
      return call(res, 'list_projects', {});
    }
    return say(res, '本群范围内有两个仓库：admin-fixture-101 与 admin-fixture-102。');
  };
  const receipt = await post(f.h, f.id, groupMessage('本群能看哪些仓库？'));
  const turn = await until(async () => (await channelGet(f.h.store, "SELECT * FROM channel_service_turns WHERE state='paused'")));
  const inbox = await until(async () => (await channelGet(f.h.store, "SELECT * FROM channel_inbox WHERE state='queued' AND error='maintenance_paused'")));
  assert.equal(inbox.id, turn.source_message);
  assert.ok(safeShutdown.status.paused.some(p => p.kind === 'group_turn' && p.id === turn.id), 'the release report lists the paused turn');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(!f.wire.sent.some(s => JSON.stringify(s.content).includes('未执行或无法展示') || JSON.stringify(s.content).includes('maintenance_paused')), 'no failure card');
  assert.equal((await channelGet(f.h.store, "SELECT state FROM channel_inbox WHERE id=?", inbox.id)).state, 'queued', 'the message waits while paused');

  safeShutdown.cancel('test');
  const row = await done(f, receipt); assert.equal(row.state, 'completed', row.error);
  assert.equal(row.error, null, 'the completed message no longer carries maintenance_paused');
  await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('admin-fixture-102')));
  assert.deepEqual((await channelAll(f.h.store, 'SELECT id,state FROM channel_service_turns')).map(r => [r.id, r.state]), [[turn.id, 'completed']], 'the same turn continued');
  assert.equal(f.wire.sent.filter(s => JSON.stringify(s.content).includes('admin-fixture-102')).length, 1, 'answered once');
});

test('expanding Feishu app scope preserves group bindings losslessly; shrinking enforces fail-closed blocking across runtime, destinations and configure (#293)', async t => {
  const f = await fixture(t), { h, admin, a, chat, service } = f;
  await repository(admin, a.id, '301');
  await seedTable(h.store, "UPDATE repositories SET full_name='third-fixture/admin-fixture-301',owner_id='30' WHERE id='301'");
  await seedTable(h.store, "UPDATE installed_repositories SET full_name='third-fixture/admin-fixture-301',owner_id='30',owner_login='third-fixture' WHERE repository_id='301'");

  // Start with a single-org app [10] and bind group to repo 101 + create a group schedule.
  assert.equal((await admin('/api/channels/connectors/' + f.id, 'PATCH', { owner_tenants: ['github.com:10'], expected_revision: 1 })).status, 200);
  const initialBound = await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } });
  assert.equal(initialBound.status, 200, JSON.stringify(initialBound.value));
  const timer = await admin('/api/channels/chats/' + chat.id + '/schedules', 'POST', {
    name: '扩缩范围保留巡检', prompt: '汇总仓库状态', timezone: 'Asia/Shanghai', cron: '0 9 * * *', enabled: true,
  });
  assert.equal(timer.status, 201, JSON.stringify(timer.value));
  const fenceBeforeExpand = await service.serviceBindings.fence(chat.id);

  // 1) Lossless expansion: [10] -> [10, 20] keeps fence identical, preserves binding & schedule, and unlocks repo 201 (while still rejecting 301).
  assert.equal((await admin('/api/channels/connectors/' + f.id, 'PATCH', { owner_tenants: ['github.com:10', 'github.com:20'], expected_revision: 2 })).status, 200);
  assert.equal(await service.serviceBindings.fence(chat.id), fenceBeforeExpand, 'expanding app scope must not invalidate existing group fences');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_schedules WHERE id=?', timer.value.schedule.id)).state, 'active');
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101', '301'] }, expected_revision: 1 })).value.error, 'channel_service_scope_outside_organization');
  const widened = await f.bind({ scope: { kind: 'repositories', repositories: ['101', '201'] }, expected_revision: 1 });
  assert.equal(widened.status, 200, JSON.stringify(widened.value));
  assert.deepEqual(widened.value.reachable, [repo(101), repo(201)]);
  assert.deepEqual(widened.value.chat.organizations, ['github.com:10', 'github.com:20']);
  const fenceWide = await service.serviceBindings.fence(chat.id);

  // 2) Partial shrink: [10, 20] -> [10] changes fence immediately, blocks repo 201 fail-closed while keeping repo 101 reachable, and surfaces outside_application.
  assert.equal((await admin('/api/channels/connectors/' + f.id, 'PATCH', { owner_tenants: ['github.com:10'], expected_revision: 3 })).status, 200);
  assert.notEqual(await service.serviceBindings.fence(chat.id), fenceWide, 'shrinking app scope must invalidate group fence immediately');
  const bindingAfterPartial = await service.serviceBindings.get(chat.id);
  const partialReach = service.serviceBindings.reach(bindingAfterPartial);
  assert.deepEqual(partialReach.projects.map(p => p.id), ['101']);
  assert.deepEqual(partialReach.outside_application.map(p => p.id), ['201']);
  assert.equal(service.serviceBindings.reachable(bindingAfterPartial, '101', ['tasks.read']), true);
  assert.equal(service.serviceBindings.reachable(bindingAfterPartial, '201', ['tasks.read']), false);
  const groupEvent = service.adapter(service.connector(f.id)).normalize(groupMessage('check destination'));
  await service.groupDestination(groupEvent, '101');
  await assert.rejects(service.groupDestination(groupEvent, '201'), { code: 'channel_service_scope_paused' });
  const listedPartial = (await admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === chat.id);
  assert.equal(listedPartial.state, 'active');
  assert.deepEqual(listedPartial.reachable, [repo(101)]);
  assert.deepEqual(listedPartial.outside_application, [repo(201)]);
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101', '201'] }, expected_revision: 2 })).value.error, 'channel_service_scope_outside_organization');

  // 3) Full shrink: shrink to [30] so ALL bound repos [101, 201] fall outside the app allowlist -> assertUsable fails closed, group shows paused & direct @ receives clear notice without model calls.
  assert.equal((await admin('/api/channels/connectors/' + f.id, 'PATCH', { owner_tenants: ['github.com:30'], expected_revision: 4 })).status, 200);
  const bindingAfterFull = await service.serviceBindings.get(chat.id);
  await assert.rejects(service.serviceBindings.assertUsable(bindingAfterFull), { code: 'channel_service_scope_outside_organization' });
  const listedFull = (await admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === chat.id);
  assert.equal(listedFull.state, 'paused');
  assert.equal(listedFull.error, 'channel_service_scope_outside_organization');
  assert.deepEqual(listedFull.reachable, []);
  assert.deepEqual(listedFull.outside_application, [repo(101), repo(201)]);
  const requestsBefore = f.requests.length;
  const blockedMention = await done(f, await post(h, f.id, groupMessage('帮我查一下 101 仓库的 PR')));
  assert.equal(blockedMention.state, 'completed');
  assert.equal(f.requests.length, requestsBefore, 'a shrunk-out group must not invoke the model');
  const notice = await until(() => f.wire.sent.find(s => JSON.stringify(s.content).includes('飞书应用允许的组织范围')));
  assert.ok(notice);
});

test('existing group binding with custom explicit skill_ids still retains platform core SOP and launchpad-tools skills at API and runtime (#576, #577)', async t => {
  const f = await fixture(t), { h } = f;
  // Save a binding with explicit custom skill_ids=['feishu-cards'] (simulating an existing customized group before #576/#577).
  const bound = await f.bind({ skill_ids: ['feishu-cards'] });
  assert.equal(bound.status, 200, JSON.stringify(bound.value));
  assert.deepEqual(bound.value.skill_ids, ['feishu-cards']);
  assert.deepEqual(bound.value.effective_skill_ids, [
    'feishu-cards',
    'launchpad-tools',
    'automation-rules',
    'feishu-schedules-and-events',
    'feishu-github-and-media',
  ]);
  // Verify runtime offers read_skill for migrated core SOP & unified tool skills and routes to them in the system prompt, while omitting unselected merge-digest.
  f.modelState.respond = async (body, res) => {
    const seen = observations(body);
    if (seen.length === 0) return call(res, 'read_skill', { path: 'automation-rules/SKILL.md' });
    if (seen.length === 1) return call(res, 'read_skill', { path: 'feishu-github-and-media/SKILL.md' });
    return say(res, '已读取核心专题规范 Skill。');
  };
  const row = await done(f, await post(h, f.id, groupMessage('请按规范处理自动化规则与媒体附件')));
  assert.equal(row.state, 'completed', row.error);
  const lastReq = f.requests.at(-1);
  const sys = lastReq.messages[0].content;
  assert.match(sys, /launchpad-tools\/SKILL\.md/);
  assert.match(sys, /automation-rules\/SKILL\.md/);
  assert.match(sys, /feishu-schedules-and-events\/SKILL\.md/);
  assert.doesNotMatch(sys, /merge-digest\/SKILL\.md/);
  const seen = observations(lastReq);
  assert.equal(seen[0].path, 'automation-rules/SKILL.md');
  assert.match(seen[0].content, /permission_display\.summary_zh/);
  assert.equal(seen[1].path, 'feishu-github-and-media/SKILL.md');
  assert.match(seen[1].content, /!\[Screenshot\]\(resource:<resource_id>\)/);
});

test('group assistant keeps serialized tools under 25 KB and enforces live permissions, schema hiding, and self-explanatory errors on platform_call (#577)', async t => {
  const f = await fixture(t), { h } = f;
  assert.equal((await f.bind({ scope: { kind: 'repositories', repositories: ['101'] } })).status, 200);
  await f.setLevel({
    github_write: 'develop',
    project_tasks: 'write',
    project_memory: 'read',
    project_configuration: 'read',
    schedules: 'write',
  });
  let firstToolsBytes = 0;
  f.modelState.respond = async (body, res) => {
    if (!firstToolsBytes) firstToolsBytes = Buffer.byteLength(JSON.stringify(body.tools), 'utf8');
    const seen = observations(body);
    if (seen.length === 0) return platformCall(res, undefined, {}, 'list');
    // Describe an unauthorized management endpoint (board.* / project_secrets.* / project_configuration write) -> must refuse without schema.
    if (seen.length === 1) return platformCall(res, 'management/board.save', {}, 'describe');
    if (seen.length === 2) return platformCall(res, 'management/manager.update', {}, 'describe');
    // Describe an authorized query endpoint -> returns exact schema + example.
    if (seen.length === 3) return platformCall(res, 'query/get_effective_config', {}, 'describe');
    // Call with unexpected argument field -> self-explanatory expected_arguments returned.
    if (seen.length === 4) return platformCall(res, 'query/get_effective_config', { target: { project_id: repo(101) }, arguments: { bogus: 1 } });
    // Retry with the valid arguments -> succeeds cleanly.
    if (seen.length === 5) return platformCall(res, 'query/get_effective_config', { target: { project_id: repo(101) }, arguments: {} });
    // Describe query/list_tasks on group -> requires target.project_id; empty target returns self-explanatory error, scoped target succeeds.
    if (seen.length === 6) return platformCall(res, 'query/list_tasks', {}, 'describe');
    if (seen.length === 7) return platformCall(res, 'query/list_tasks', { target: {}, arguments: {} });
    if (seen.length === 8) return platformCall(res, 'query/list_tasks', { target: { project_id: repo(101) }, arguments: {} });
    return say(res, '已完成平台统一工具自检。');
  };
  const row = await done(f, await post(h, f.id, groupMessage('检查一下平台统一工具')));
  assert.equal(row.state, 'completed', row.error);
  assert.ok(firstToolsBytes > 0 && firstToolsBytes < 25 * 1024, `live group tools payload ${firstToolsBytes} bytes must stay < 25 KB`);
  const [listed, deniedBoard, deniedConfigWrite, describedCfg, badCfg, okCfg, describedTasks, badTasksTarget, okTasks] = observations(f.requests.at(-1));
  const endpoints = listed.endpoints.map(entry => entry.endpoint);
  assert.ok(endpoints.includes('query/get_effective_config'));
  assert.ok(endpoints.includes('query/list_tasks'));
  assert.ok(endpoints.includes('github/write'));
  assert.ok(endpoints.includes('tasks/create'));
  assert.ok(!endpoints.some(ep => ep.startsWith('management/board.') || ep.startsWith('query/list_boards') || ep.includes('project_secrets')));
  for (const hiddenPlatformOp of [
    'query/list_projects',
    'query/get_capabilities',
    'query/get_computer_defaults',
    'query/list_precompiled_images',
    'query/get_cross_repo_delivery_snapshot',
    'management/computer.update_defaults',
    'management/computer.cancel_build',
  ]) {
    assert.ok(!endpoints.includes(hiddenPlatformOp), `group list must hide platform-only ${hiddenPlatformOp}`);
  }
  assert.ok(!endpoints.includes('management/manager.update'), 'read-only project_configuration must hide management/manager.update');
  assert.equal(deniedBoard.error, 'tool_not_allowed');
  assert.equal(deniedBoard.arguments_schema, undefined);
  assert.equal(deniedConfigWrite.error, 'tool_not_allowed');
  assert.equal(deniedConfigWrite.arguments_schema, undefined);
  assert.equal(describedCfg.endpoint, 'query/get_effective_config');
  assert.ok(describedCfg.arguments_schema);
  assert.ok(describedCfg.example);
  assert.equal(badCfg.error, 'unexpected_management_field', JSON.stringify(badCfg));
  assert.ok(badCfg.expected_arguments, `validation failure must attach expected_arguments: ${JSON.stringify(badCfg)}`);
  assert.ok(!okCfg.error, JSON.stringify(okCfg));
  assert.deepEqual(describedTasks.arguments_schema.properties.target.required, ['project_id']);
  assert.equal(badTasksTarget.error, 'invalid_management_arguments', JSON.stringify(badTasksTarget));
  assert.ok(badTasksTarget.expected_arguments, 'missing group target.project_id must return expected_arguments');
  assert.ok(!okTasks.error && Array.isArray(okTasks.tasks), JSON.stringify(okTasks));

  // Console timeline records validated platform_call:<endpoint> step names (never untrusted raw args).
  const turn = await channelGet(h.store, 'SELECT id FROM channel_service_turns WHERE chat_id=? ORDER BY created_at DESC LIMIT 1', f.chat.id);
  const stepNames = (await channelAll(h.store, "SELECT name FROM channel_service_events WHERE turn_id=? AND type='tool_call'", turn.id)).map(e => e.name);
  assert.ok(stepNames.includes('platform_call:list'), JSON.stringify(stepNames));
  assert.ok(stepNames.includes('platform_call:query/get_effective_config'), JSON.stringify(stepNames));
  assert.ok(stepNames.includes('platform_call:query/list_tasks'), JSON.stringify(stepNames));
});
