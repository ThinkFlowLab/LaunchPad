import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, connector, envelope, inGroup, post, finished, until, digest, transport } from '../../../fixtures/channel-fixture.mjs';
import { managementFixture } from '../../../fixtures/management-fixture.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';
import { normalizeBindingCode } from '../../../../dist/channels/binding.js';

// #236 & #112: the console issues an 8-char Base32 short code (XXXX-XXXX) for the chosen bot, and sending it in
// private chat completes binding in one step. Nothing is bound before that message, and a consumed code cannot bind twice.
const CODE_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;
const dm = (content, actor = 'ou_console', chat = 'oc_console') =>
  envelope(content, { sender: { sender_id: { open_id: actor } }, message: { chat_id: chat } });
const unlinkCardEvent = (identityId, actor = 'ou_console', chat = 'oc_console', message = 'om_receipt') => {
  const e = envelope();
  e.header.event_type = 'card.action.trigger';
  e.event = {
    operator: { open_id: actor, tenant_key: 'actor-tenant' },
    context: { open_chat_id: chat, open_message_id: message },
    action: { value: { card: 'binding:' + identityId, act: 'unlink' } },
  };
  return e;
};

test('the console issues an 8-char short code that an unbound private message completes directly with a receipt card and one-click unlink', async t => {
  const { h, id, admin, wire } = await channelFixture(t);
  const identities = () => copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_console'").n;
  const grants = () => copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n;
  const issuedResponse = await admin('/api/channels/bindings/issue', 'POST', { connector_id: id });
  const issued = issuedResponse.value;
  assert.match(issued.code, CODE_PATTERN);
  assert.ok(issued.expires_at - Date.now() <= 300000);
  // Legacy pending list and legacy endpoints are removed.
  const bindingsData = (await admin('/api/channels/bindings')).value;
  assert.equal(bindingsData.pending, undefined);
  assert.equal(identities(), 0);
  const startGrants = grants();

  // Legacy endpoints are gone.
  assert.equal((await fetch(h.admin + '/auth/channels/start?challenge=' + 'a'.repeat(48), { redirect: 'manual' })).status, 404);
  assert.equal((await admin('/api/channels/bindings/claim', 'POST', { challenge: 'a'.repeat(48) })).status, 404);
  assert.equal((await admin('/api/channels/bindings/confirm', 'POST', { code: issued.code, connector_id: id })).status, 404);

  const unknown = await finished(h, (await post(h, id, dm('绑定 2345-6789'))).value.operation_id);
  assert.equal(unknown.error, 'binding_code_invalid');
  const group = await finished(h, (await post(h, id, inGroup('绑定 ' + issued.code, 'ou_console'))).value.operation_id);
  assert.equal(group.error, 'binding_private_chat_required');
  assert.equal(identities(), 0);

  // An expired code is refused before any identity is minted, and the console can issue another one.
  const expired = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  await seed(h.store, 'UPDATE channel_bind_requests SET expires_at=0 WHERE code_hash=?', digest(normalizeBindingCode(expired.code)));
  const late = await finished(h, (await post(h, id, dm('绑定 ' + expired.code))).value.operation_id);
  assert.equal(late.error, 'binding_expired');
  assert.equal(identities(), 0);

  // Unbound user sends the bare 8-char code in lowercase without hyphen or prefix -> binds directly!
  const fresh = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const bareLower = fresh.code.replace('-', '').toLowerCase();
  // Unbound bare 8-char code message is marked sensitive in the local ledger so it stays hidden.
  const bareMsg = dm(bareLower);
  const bound = await finished(h, (await post(h, id, bareMsg)).value.operation_id);
  assert.equal(bound.state, 'completed');
  assert.equal((await channelGet(h.store, 'SELECT sensitive FROM channel_messages WHERE message_id=?', bareMsg.event.message.message_id)).sensitive, 1);
  const identity = copyGet(h.store, "SELECT * FROM external_identities WHERE external_actor='ou_console'");
  assert.equal(identity.connector, id + ':cli_fixture');
  assert.equal(identity.external_tenant, 'actor-tenant');
  assert.equal(grants(), startGrants);
  assert.equal((await channelGet(h.store, 'SELECT consumed_at IS NOT NULL c FROM channel_bind_requests WHERE code_hash=?', digest(normalizeBindingCode(fresh.code)))).c, 1);

  // Redeeming the short code immediately records channel_personal_owners without needing a second ordinary message.
  const dmChat = await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_console' AND chat_type='p2p'");
  assert.ok(dmChat, 'DM chat row exists right after binding');
  const dmOwner = await channelGet(h.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=?', dmChat.id);
  assert.deepEqual(
    { principal_id: dmOwner?.principal_id, actor_id: dmOwner?.actor_id, actor_tenant: dmOwner?.actor_tenant },
    { principal_id: identity.principal_id, actor_id: 'ou_console', actor_tenant: 'actor-tenant' },
  );
  const immediateList = await admin('/api/channels/conversations');
  assert.equal(immediateList.status, 200);
  assert.ok(immediateList.value.conversations.some(c => c.id === dmChat.id), 'newly bound DM is immediately visible in /api/channels/conversations');
  const immediateEmployees = await admin('/api/channels/employees');
  assert.ok(immediateEmployees.value.personal_chats.some(c => c.id === dmChat.id), 'newly bound DM is immediately listed in personal_chats');

  // Binding receipt card names the bound platform account, scope and offers one-click unlink.
  const receipt = await until(() => wire.sent.find(m => m.msg_type === 'interactive' && JSON.stringify(m.content).includes('双端身份绑定成功')));
  assert.equal(receipt.msg_type, 'interactive');
  const receiptJson = JSON.stringify(receipt.content);
  assert.ok(receiptJson.includes('双端身份绑定成功'), receiptJson);
  assert.ok(receiptJson.includes('administrator'), receiptJson);
  assert.ok(receiptJson.includes('如非本人，立即解绑'), receiptJson);
  assert.ok(receiptJson.includes('binding:' + identity.id), receiptJson);

  // Replaying the consumed code with explicit prefix is refused.
  const replay = await finished(h, (await post(h, id, dm('绑定 ' + fresh.code))).value.operation_id);
  assert.equal(replay.error, 'binding_replayed');
  assert.equal(identities(), 1);

  // Bound user sending a bare 8-char code without prefix does NOT hit the binding path (routes to management assistant).
  const nextForBound = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const normalChat = await finished(h, (await post(h, id, dm(nextForBound.code))).value.operation_id);
  assert.equal(normalChat.state, 'completed');
  assert.equal((await channelGet(h.store, 'SELECT consumed_at FROM channel_bind_requests WHERE challenge_hash=?', nextForBound.request_id)).consumed_at, null);

  // Bound user using explicit 重新绑定 prefix DOES redeem the code.
  const rebound = await finished(h, (await post(h, id, dm('重新绑定 ' + nextForBound.code.toLowerCase()))).value.operation_id);
  assert.equal(rebound.state, 'completed');
  assert.equal((await channelGet(h.store, 'SELECT consumed_at IS NOT NULL c FROM channel_bind_requests WHERE challenge_hash=?', nextForBound.request_id)).c, 1);

  // Wrong operator cannot unlink via the receipt card button.
  const otherClick = await post(h, id, unlinkCardEvent(identity.id, 'ou_intruder', 'oc_console'));
  assert.equal(otherClick.status, 200);
  assert.equal(otherClick.value.toast?.type, 'error');
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', identity.id).status, 'active');

  // Owner clicking the one-click unlink button revokes the identity and updates the card.
  const ownerClick = await post(h, id, unlinkCardEvent(identity.id, 'ou_console', 'oc_console'));
  assert.equal(ownerClick.status, 200);
  assert.equal(ownerClick.value.toast?.type, 'success');
  assert.ok(JSON.stringify(ownerClick.value.card).includes('已解除飞书绑定'));
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', identity.id).status, 'revoked');
  // Unlinked DM disappears from /api/channels/conversations immediately.
  assert.ok(!(await admin('/api/channels/conversations')).value.conversations.some(c => c.id === dmChat.id));

  // Explicit prefixed binding code for a different user also immediately writes/updates channel_personal_owners without a second message.
  const secondUser = await h.client();
  const secondPassword = 'test-pass-binding-338';
  assert.equal((await admin('/api/users', 'POST', { username: 'explicit-bind-user', password: secondPassword, repository_ids: ['101'] })).status, 201);
  assert.equal((await secondUser('/api/auth/login', 'POST', { username: 'explicit-bind-user', password: secondPassword })).status, 200);
  const secondPrincipal = (await secondUser('/api/auth/me')).value.id;
  const explicitIssued = (await secondUser('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const explicitBound = await finished(h, (await post(h, id, dm('绑定 ' + explicitIssued.code, 'ou_explicit_338', 'oc_explicit_338'))).value.operation_id);
  assert.equal(explicitBound.state, 'completed');
  const explicitChat = await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_explicit_338' AND chat_type='p2p'");
  const explicitOwner = await channelGet(h.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=?', explicitChat.id);
  assert.equal(explicitOwner?.principal_id, secondPrincipal);
  assert.ok((await secondUser('/api/channels/conversations')).value.conversations.some(c => c.id === explicitChat.id));
});

test('unbound DM messages and 绑定 command reply with a bot-scoped binding card (and degrade to plain text without origin)', async t => {
  const { h, id, wire } = await channelFixture(t);
  const startLen = wire.sent.length;
  // Unbound user sends an arbitrary message -> inbox fails with external_binding_required and replies with the binding card.
  const first = await finished(h, (await post(h, id, dm('你好，帮我查一下任务', 'ou_newcomer', 'oc_newcomer'))).value.operation_id);
  assert.equal(first.error, 'external_binding_required');
  const promptCard = await until(() => wire.sent.slice(startLen).find(m => m.msg_type === 'interactive' && JSON.stringify(m.content).includes('绑定飞书个人身份')));
  assert.equal(promptCard.msg_type, 'interactive');
  const cardJson = JSON.stringify(promptCard.content);
  assert.ok(cardJson.includes('绑定飞书个人身份'), cardJson);
  assert.ok(cardJson.includes(`#/identity/feishu?bind=${id}`), cardJson);
  // Binding card URL never leaks Feishu user identity.
  assert.ok(!cardJson.includes('ou_newcomer'), cardJson);
  assert.ok(!cardJson.includes('oc_newcomer'), cardJson);
  assert.ok(!cardJson.includes('actor-tenant'), cardJson);

  // Sending 绑定 also returns the binding card.
  const len2 = wire.sent.length;
  const explicit = await finished(h, (await post(h, id, dm('绑定', 'ou_newcomer', 'oc_newcomer'))).value.operation_id);
  assert.equal(explicit.state, 'completed');
  const explicitCard = await until(() => wire.sent.slice(len2).find(m => m.msg_type === 'interactive' && JSON.stringify(m.content).includes(`#/identity/feishu?bind=${id}`)));
  assert.equal(explicitCard.msg_type, 'interactive');

  // Without BOT_PUBLIC_ORIGIN, binding prompt degrades cleanly to plain post text with no URL/button.
  const noOriginWire = transport();
  const noOriginFixture = await managementFixture(t, { channels: { origin: '', fetch: noOriginWire.fetch, longConnections: false } });
  const noOriginId = await connector(noOriginFixture.admin);
  const noOrigin = await finished(noOriginFixture.h, (await post(noOriginFixture.h, noOriginId, dm('/bind', 'ou_newcomer', 'oc_newcomer'))).value.operation_id);
  assert.equal(noOrigin.state, 'completed');
  await until(() => noOriginWire.sent.length > 0);
  const degraded = noOriginWire.sent.at(-1);
  assert.equal(degraded.msg_type, 'post');
  const textJson = JSON.stringify(degraded.content);
  assert.ok(textJson.includes('8 位绑定码'), textJson);
  assert.ok(!textJson.includes('console.example.test'), textJson);
});

test('a new code from the console retires the previous unused one', async t => {
  const { h, id, admin } = await channelFixture(t);
  const identities = () => copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_console'").n;
  const first = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const second = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const old = await finished(h, (await post(h, id, dm(first.code))).value.operation_id);
  assert.equal(old.error, 'binding_superseded');
  assert.equal(identities(), 0);
  assert.ok((await channelGet(h.store, 'SELECT superseded_at FROM channel_bind_requests WHERE challenge_hash=?', first.request_id)).superseded_at);
  const fresh = await finished(h, (await post(h, id, dm(second.code))).value.operation_id);
  assert.equal(fresh.state, 'completed');
  assert.equal(identities(), 1);
});

test('wrong-connector code returns binding_wrong_connector without consuming it and never leaks private org names', async t => {
  const { h, id, admin, wire } = await channelFixture(t);
  const otherPlatform = await connector(admin, { app_id: 'cli_other_platform', installation_tenant: 'install-other', bot_open_id: 'ou_bot_other' });
  await seed(h.store, "UPDATE channel_connectors SET app_name='全平台目标助手' WHERE id=?", otherPlatform);
  const tenant = copyGet(h.store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', '101').tenant_id;
  const orgBot = await connector(admin, { app_id: 'cli_secret_org', installation_tenant: 'install-org', bot_open_id: 'ou_bot_org', owner_tenant: tenant });
  await seed(h.store, "UPDATE channel_connectors SET app_name='机密组织专用机器人' WHERE id=?", orgBot);

  // 1. Platform-wide target code sent to wrong bot -> mentions platform bot name and links to current bot ?bind=.
  const platformIssued = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: otherPlatform })).value;
  const len1 = wire.sent.length;
  const wrongPlatform = await finished(h, (await post(h, id, dm(platformIssued.code, 'ou_wrong_1', 'oc_wrong_1'))).value.operation_id);
  assert.equal(wrongPlatform.error, 'binding_wrong_connector');
  assert.equal((await channelGet(h.store, 'SELECT consumed_at FROM channel_bind_requests WHERE challenge_hash=?', platformIssued.request_id)).consumed_at, null);
  const sent1 = await until(() => wire.sent.slice(len1).find(m => JSON.stringify(m.content).includes('不是为当前机器人生成')));
  const reply1 = JSON.stringify(sent1.content);
  assert.ok(reply1.includes('不是为当前机器人生成'), reply1);
  assert.ok(reply1.includes('全平台目标助手'), reply1);
  assert.ok(reply1.includes(`#/identity/feishu?bind=${id}`), reply1);

  // 2. Organization-scoped target code sent to wrong bot -> NEVER leaks org bot name or org login!
  const orgIssued = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: orgBot })).value;
  const len2 = wire.sent.length;
  const wrongOrg = await finished(h, (await post(h, id, dm(orgIssued.code, 'ou_wrong_2', 'oc_wrong_2'))).value.operation_id);
  assert.equal(wrongOrg.error, 'binding_wrong_connector');
  assert.equal((await channelGet(h.store, 'SELECT consumed_at FROM channel_bind_requests WHERE challenge_hash=?', orgIssued.request_id)).consumed_at, null);
  const sent2 = await until(() => wire.sent.slice(len2).find(m => JSON.stringify(m.content).includes('不是为当前机器人生成')));
  const reply2 = JSON.stringify(sent2.content);
  assert.ok(reply2.includes('不是为当前机器人生成'), reply2);
  assert.ok(!reply2.includes('机密组织专用机器人'), reply2);
  assert.ok(!reply2.includes('agent-test-zone'), reply2);
  assert.ok(reply2.includes(`#/identity/feishu?bind=${id}`), reply2);
});

test('per-sender rate limit blocks brute force after 5 failures within 5 minutes and recovers after window expires', async t => {
  const { h, id, admin, service } = await channelFixture(t);
  let now = Date.now();
  service.clock = () => now;
  const valid = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  for (let i = 0; i < 5; i++) {
    const bad = await finished(h, (await post(h, id, dm(`2345-678${i + 2}`, 'ou_brute', 'oc_brute'))).value.operation_id);
    assert.equal(bad.error, 'binding_code_invalid');
  }
  // 6th attempt is rejected with binding_rate_limited even if the code is valid!
  const limited = await finished(h, (await post(h, id, dm(valid.code, 'ou_brute', 'oc_brute'))).value.operation_id);
  assert.equal(limited.error, 'binding_rate_limited');
  assert.equal((await channelGet(h.store, 'SELECT consumed_at FROM channel_bind_requests WHERE challenge_hash=?', valid.request_id)).consumed_at, null);
  // Another sender is unaffected by ou_brute's rate limit.
  const another = await finished(h, (await post(h, id, dm(valid.code, 'ou_other_ok', 'oc_other_ok'))).value.operation_id);
  assert.equal(another.state, 'completed');
  // Advancing clock past 5 minutes lifts ou_brute's rate limit.
  now += 5 * 60_000 + 1000;
  const fresh = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const recovered = await finished(h, (await post(h, id, dm(fresh.code, 'ou_brute', 'oc_brute'))).value.operation_id);
  assert.equal(recovered.state, 'completed');
});

test('GET /api/channels/bindings reports organization project reach for upfront warnings (including super_admin stripped of platform grant)', async t => {
  const f = await channelFixture(t), tenant = copyGet(f.h.store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', '101').tenant_id;
  const orgId = await connector(f.admin, { app_id: 'cli_org_warn', owner_tenant: tenant });
  const orgMember = await f.member('org-member-warn', { repository_ids: ['101'] });
  // Super admin has only platform grant (no org-specific explicit/GitHub grant) -> has_org_projects is false!
  const adminApps = (await f.admin('/api/channels/bindings')).value.applications;
  const adminOrgApp = adminApps.find(a => a.id === orgId);
  assert.equal(adminOrgApp.organization, 'agent-test-zone');
  assert.equal(adminOrgApp.has_org_projects, false);
  // Member with project 101 in that org -> has_org_projects is true!
  const memberApps = (await orgMember.client('/api/channels/bindings')).value.applications;
  assert.equal(memberApps.find(a => a.id === orgId).has_org_projects, true);
});

const status = (client, id) => client('/api/channels/bindings/requests/' + id);
const event = (f, actor, chat, overrides = {}) => f.service.adapter(f.service.connector(f.id)).normalize(
  envelope('binding proof', { sender: { sender_id: { open_id: actor } }, message: { chat_id: chat }, ...overrides }));

test('request results retain the organization application visibility boundary after a member leaves', async t => {
  const f = await channelFixture(t), tenant = copyGet(f.h.store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', '101').tenant_id;
  const id = await connector(f.admin, { app_id: 'cli_status_org', owner_tenant: tenant });
  const member = await f.member('request-status-member', { repository_ids: ['101'] });
  const completed = (await member.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  assert.equal((await status(member.client, completed.request_id)).value.state, 'pending');
  const proof = f.service.adapter(f.service.connector(id)).normalize(envelope('binding proof', {
    header: { app_id: 'cli_status_org' }, sender: { sender_id: { open_id: 'ou_status_org' } }, message: { chat_id: 'oc_status_org' }
  }));
  await f.service.bindings.redeem(completed.code, proof);
  assert.equal((await status(member.client, completed.request_id)).value.state, 'completed');
  await member.client('/api/auth/me');
  const pending = (await member.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  assert.equal((await f.admin('/api/project-admin-assignments', 'PUT', { user_id: member.id, repository_ids: [], organization_ids: [] })).status, 200);
  for (const request of [completed, pending]) {
    const denied = await status(member.client, request.request_id);
    assert.equal(denied.status, 403);
    assert.equal(denied.value.error, 'channel_application_forbidden');
  }
});

test('the owner reads only this request result, creating a fresh active identity after unlinking while keeping revoked history intact', async t => {
  const f = await channelFixture(t), { admin, h, id } = f;
  const original = copyGet(h.store, "SELECT id FROM external_identities WHERE external_actor='ou_alice'");
  assert.equal((await admin('/api/identity/bindings/' + original.id, 'DELETE', {})).status, 200);
  await admin('/api/auth/me');
  const issued = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  assert.match(issued.request_id, /^[a-f0-9]{64}$/);
  const pending = await status(admin, issued.request_id);
  assert.deepEqual(Object.keys(pending.value).sort(), ['expires_at', 'request_id', 'state']);
  assert.equal(pending.value.state, 'pending');
  assert.doesNotMatch(JSON.stringify(pending.value), /code_hash|session_ref|subject|credentials/);
  const other = await f.member('other-request-reader', { repository_ids: ['101'] });
  assert.equal((await status(other.client, issued.request_id)).status, 404);
  const grants = copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n;
  const rebound = await f.service.bindings.redeem(issued.code, event(f, 'ou_alice', 'oc_reactivated'));
  assert.notEqual(rebound.identity_id, original.id);
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', original.id).status, 'revoked');
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', rebound.identity_id).status, 'active');
  assert.deepEqual((await status(admin, issued.request_id)).value, {
    request_id: issued.request_id, expires_at: issued.expires_at, state: 'completed', identity_id: rebound.identity_id });
  await seed(h.store, 'UPDATE channel_bind_requests SET expires_at=0 WHERE challenge_hash=?', issued.request_id);
  assert.equal((await status(admin, issued.request_id)).value.state, 'completed', 'a late read still proves a completed binding');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n, grants);
  await admin('/api/auth/me');
  assert.equal((await admin('/api/identity/bindings/' + rebound.identity_id, 'DELETE', {})).status, 200);
  await admin('/api/auth/me');
  assert.equal((await status(admin, issued.request_id)).value.state, 'revoked');
});

test('unlinking a Feishu identity allows rebinding to another account while keeping old request status revoked and old codes non-replayable', async t => {
  const f = await channelFixture(t), { admin, h, id } = f;
  const other = await f.member('feishu-rebind-target', { repository_ids: ['101'] });

  // 1. Admin binds ou_transfer.
  const adminIssued = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const adminBound = await finished(h, (await post(h, id, dm(adminIssued.code, 'ou_transfer', 'oc_transfer'))).value.operation_id);
  assert.equal(adminBound.state, 'completed');
  const firstIdentity = copyGet(h.store, "SELECT id FROM external_identities WHERE external_actor='ou_transfer' AND status='active'");
  assert.equal((await status(admin, adminIssued.request_id)).value.state, 'completed');

  // 2. While active, another account cannot hijack ou_transfer.
  const blockedIssued = (await other.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const blocked = await finished(h, (await post(h, id, dm('重新绑定 ' + blockedIssued.code, 'ou_transfer', 'oc_transfer'))).value.operation_id);
  assert.equal(blocked.error, 'external_identity_conflict');

  // 3. Admin unlinks ou_transfer -> request status becomes revoked; clicking the old unlink receipt card reports already unlinked.
  assert.equal((await admin('/api/identity/bindings/' + firstIdentity.id, 'DELETE', {})).status, 200);
  await admin('/api/auth/me');
  assert.equal((await status(admin, adminIssued.request_id)).value.state, 'revoked');
  const staleCardBeforeRebind = await post(h, id, unlinkCardEvent(firstIdentity.id, 'ou_transfer', 'oc_transfer'));
  assert.equal(staleCardBeforeRebind.status, 200);
  assert.equal(staleCardBeforeRebind.value.toast?.type, 'info');
  assert.ok(JSON.stringify(staleCardBeforeRebind.value.card).includes('已解除飞书绑定'));

  // 4. Other account issues a fresh code and binds ou_transfer cleanly.
  const otherIssued = (await other.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const rebound = await finished(h, (await post(h, id, dm(otherIssued.code, 'ou_transfer', 'oc_transfer'))).value.operation_id);
  assert.equal(rebound.state, 'completed');
  const secondIdentity = copyGet(h.store, "SELECT id, principal_id FROM external_identities WHERE external_actor='ou_transfer' AND status='active'");
  assert.equal(secondIdentity.principal_id, other.id);
  assert.notEqual(secondIdentity.id, firstIdentity.id);
  assert.equal((await status(other.client, otherIssued.request_id)).value.state, 'completed');
  assert.equal((await status(admin, adminIssued.request_id)).value.state, 'revoked');

  // 5. Replaying admin's old consumed code is still rejected, and clicking admin's old receipt card never unlinks other's active binding.
  const replayOld = await finished(h, (await post(h, id, dm('重新绑定 ' + adminIssued.code, 'ou_transfer', 'oc_transfer'))).value.operation_id);
  assert.equal(replayOld.error, 'binding_replayed');
  const staleCardAfterRebind = await post(h, id, unlinkCardEvent(firstIdentity.id, 'ou_transfer', 'oc_transfer'));
  assert.equal(staleCardAfterRebind.status, 200);
  assert.equal(staleCardAfterRebind.value.toast?.type, 'info');
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', secondIdentity.id).status, 'active');
});

test('request reads identify expiration, regeneration, connector replacement and a revoked issuing session', async t => {
  const f = await channelFixture(t), { admin, h, id } = f;
  const issue = async () => (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const first = await issue(), next = await issue();
  assert.equal((await status(admin, first.request_id)).value.state, 'superseded');
  await seed(h.store, 'UPDATE channel_bind_requests SET expires_at=0 WHERE challenge_hash=?', next.request_id);
  assert.equal((await status(admin, next.request_id)).value.state, 'expired');
  const disabled = await issue();
  await seed(h.store, 'UPDATE channel_connectors SET enabled=0,revision=revision+1 WHERE id=?', id);
  assert.equal((await status(admin, disabled.request_id)).value.state, 'invalidated');
  await seed(h.store, 'UPDATE channel_connectors SET enabled=1,revision=revision+1 WHERE id=?', id);
  assert.equal((await status(admin, disabled.request_id)).value.state, 'invalidated', 'reenabling does not revive an old code');
  await assert.rejects(() => f.service.bindings.redeem(disabled.code, event(f, 'ou_disabled', 'oc_disabled')), /binding_code_invalid/);
  const replaced = await issue();
  await seed(h.store, "UPDATE channel_connectors SET app_id='cli_replaced' WHERE id=?", id);
  assert.equal((await status(admin, replaced.request_id)).value.state, 'invalidated');
  await assert.rejects(() => f.service.bindings.redeem(replaced.code,
    event(f, 'ou_replaced', 'oc_replaced', { header: { app_id: 'cli_replaced' } })), /binding_code_invalid/);
  await seed(h.store, "UPDATE channel_connectors SET app_id='cli_fixture' WHERE id=?", id);
  const signedOut = await issue(), secondSession = h.client();
  await secondSession('/api/auth/login', 'POST', { username: 'administrator', password: f.password });
  await admin('/api/auth/logout', 'POST', {});
  assert.equal((await status(secondSession, signedOut.request_id)).value.state, 'invalidated');
  await assert.rejects(() => f.service.bindings.redeem(signedOut.code, event(f, 'ou_signed_out', 'oc_signed_out')), /binding_session_changed/);
});

test('two senders redeeming one console code cannot overwrite the winning proof', async t => {
  const f = await channelFixture(t), issued = (await f.admin('/api/channels/bindings/issue', 'POST', { connector_id: f.id })).value;
  const before = copyGet(f.h.store, 'SELECT count(*) n FROM external_identities').n;
  const results = await Promise.allSettled([
    f.service.bindings.redeem(issued.code, event(f, 'ou_first', 'oc_first')),
    f.service.bindings.redeem(issued.code, event(f, 'ou_second', 'oc_second')),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM external_identities').n, before + 1);
  assert.equal((await status(f.admin, issued.request_id)).value.state, 'completed');
});

test('regenerating during proof verification retires the earlier sender before it can bind', async t => {
  const f = await channelFixture(t), bindings = f.service.bindings;
  const first = (await f.admin('/api/channels/bindings/issue', 'POST', { connector_id: f.id })).value;
  const begin = bindings.identities.beginVerifiedExternalBinding.bind(bindings.identities);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  bindings.identities.beginVerifiedExternalBinding = async (...args) => { const result = await begin(...args); entered(); await gate; return result; };
  const old = bindings.redeem(first.code, event(f, 'ou_outdated', 'oc_outdated'));
  const rejected = assert.rejects(old, /binding_superseded/);
  await started;
  const next = (await f.admin('/api/channels/bindings/issue', 'POST', { connector_id: f.id })).value;
  release(); await rejected;
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_outdated'").n, 0);
  bindings.identities.beginVerifiedExternalBinding = begin;
  await bindings.redeem(next.code, event(f, 'ou_current', 'oc_current'));
  assert.equal((await status(f.admin, next.request_id)).value.state, 'completed');
});

test('a committed identity remains provable if recording the channel receipt is interrupted', async t => {
  const f = await channelFixture(t), bindings = f.service.bindings;
  const issued = (await f.admin('/api/channels/bindings/issue', 'POST', { connector_id: f.id })).value;
  const complete = bindings.identities.completeExternalBinding.bind(bindings.identities);
  bindings.identities.completeExternalBinding = async (...args) => { await complete(...args); throw new Error('fixture_after_identity_commit'); };
  await assert.rejects(() => bindings.redeem(issued.code, event(f, 'ou_committed', 'oc_committed')), /fixture_after_identity_commit/);
  assert.equal((await channelGet(f.h.store, 'SELECT identity_id FROM channel_bind_requests WHERE challenge_hash=?', issued.request_id)).identity_id, null);
  const identity = copyGet(f.h.store, "SELECT id FROM external_identities WHERE external_actor='ou_committed'");
  const read = await status(f.admin, issued.request_id);
  assert.equal(read.value.state, 'completed'); assert.equal(read.value.identity_id, identity.id);
  assert.equal((await channelGet(f.h.store, 'SELECT identity_id FROM channel_bind_requests WHERE challenge_hash=?', issued.request_id)).identity_id, null, 'status reconciliation stays read-only');
});
