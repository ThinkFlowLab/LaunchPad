import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, connector, credentials, until, envelope, post, finished, bindFixture, privateChat, registerDestination } from '../../../fixtures/channel-fixture.mjs';
import { harness, repository, setup } from '../../../fixtures/helpers.mjs';
import { readFileSync } from 'node:fs';
import { FEISHU_SCOPES, feishuScopes } from '../../../../dist/channels/feishu.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
const probe = (admin, id, revision = 1) => admin('/api/channels/feishu/probe', 'POST', { connector_id: id, expected_revision: revision });
test('personal name discovery is owner-only, returns only the matched name and leaves identity proof and grants unchanged', async t => {
  const { h, id, admin, member, wire } = await channelFixture(t);
  await probe(admin, id);
  const local = await member('readable-name-user', {});
  await bindFixture(h, id, local.id, 'ou_readable', 'install-tenant');
  const binding = (await local.client('/api/channels/bindings')).value.bindings[0];
  assert.equal(binding.app_name, 'Fixture bot'); assert.equal(binding.tenant_name, 'Fixture enterprise');
  assert.equal(binding.can_read_name, 1); assert.equal(wire.state.profileRequests.length, 0);
  const route = '/api/channels/bindings/' + binding.id + '/name';
  assert.equal((await admin(route, 'POST', {})).status, 404);
  assert.equal((await h.client()(route, 'POST', {})).status, 401);
  assert.equal((await local.client(route, 'POST', {}, { 'X-CSRF-Token': '' })).value.error, 'csrf_required');
  assert.equal((await local.client(route, 'POST', { open_id: 'ou_someone_else' })).value.error, 'unknown_field');
  assert.equal(wire.state.profileRequests.length, 0);
  const before = copyGet(h.store, 'SELECT * FROM external_identities WHERE id=?', binding.id);
  const grants = JSON.stringify(copyAll(h.store, 'SELECT * FROM scoped_grants ORDER BY id'));
  const refreshed = await local.client(route, 'POST', {});
  assert.equal(refreshed.status, 201);
  assert.deepEqual(refreshed.value, { id: binding.id, display_name: '张小明' });
  assert.doesNotMatch(JSON.stringify(refreshed.value), /must-not-expose|fixture-only|email|mobile/);
  assert.deepEqual({ ...copyGet(h.store, 'SELECT * FROM external_identities WHERE id=?', binding.id) }, { ...before, display_name: '张小明' });
  assert.equal(JSON.stringify(copyAll(h.store, 'SELECT * FROM scoped_grants ORDER BY id')), grants);
  wire.state.profileCode = 99991672;
  for (const status of [200, 400, 403]) {
    wire.state.profileStatus = status;
    const denied = await local.client(route, 'POST', {});
    assert.equal(denied.status, 403);
    assert.equal(denied.value.error, 'channel_user_name_permission_required');
    assert.doesNotMatch(JSON.stringify(denied.value), /fixture-only|must-not-expose|email|mobile/);
  }
  wire.state.profileStatus = 200;
  wire.state.profileCode = 0; wire.state.profileName = '';
  assert.equal((await local.client(route, 'POST', {})).value.error, 'channel_user_name_unavailable');
  wire.state.profileName = 'Wrong person'; wire.state.profileOpenId = 'ou_wrong';
  assert.equal((await local.client(route, 'POST', {})).value.error, 'channel_user_name_unavailable');
  assert.equal(copyGet(h.store, 'SELECT display_name FROM external_identities WHERE id=?', binding.id).display_name, '张小明');
  const requests = wire.state.profileRequests.length;
  await h.stop(); await h.start();
  assert.equal((await local.client('/api/channels/bindings')).value.bindings[0].display_name, '张小明');
  assert.equal(wire.state.profileRequests.length, requests);
});

test('name lookups never use another enterprise or a replaced app and do not disclose another user binding', async t => {
  const { admin, h, id, wire } = await channelFixture(t);
  const binding = (await admin('/api/channels/bindings')).value.bindings[0];
  assert.equal(binding.can_read_name, 0);
  const route = '/api/channels/bindings/' + binding.id + '/name';
  assert.equal((await admin(route, 'POST', {})).value.error, 'channel_user_name_unavailable');
  assert.equal(wire.state.profileRequests.length, 0);
  // An app's App ID is fixed (#424); a connection replaced before that keeps its bound identities unusable.
  assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { app_id: 'cli_replaced', expected_revision: 1 })).value.error, 'channel_application_immutable');
  await seed(h.store, "UPDATE channel_connectors SET app_id='cli_replaced',revision=revision+1 WHERE id=?", id);
  const after = (await admin('/api/channels/bindings')).value.bindings[0];
  assert.equal(after.app_name, null); assert.equal(after.tenant_name, null); assert.equal(after.can_read_name, 0);
  assert.equal((await admin(route, 'POST', {})).value.error, 'channel_connector_inactive');
  assert.equal(copyGet(h.store, 'SELECT display_name FROM external_identities WHERE id=?', binding.id).display_name, 'ou_alice');
  assert.equal(wire.state.profileRequests.length, 0);
});

test('asynchronous name refresh rechecks revocation and the current connector revision before caching', async t => {
  for (const change of ['disable', 'revision', 'revoke']) await t.test(change, async t => {
    const { admin, h, id, wire, principal } = await channelFixture(t);
    await bindFixture(h, id, principal, 'ou_profile_race', 'install-tenant');
    const binding = copyGet(h.store, "SELECT * FROM external_identities WHERE external_actor='ou_profile_race'");
    let release; wire.state.profileGate = new Promise(r => { release = r; }); t.after(() => release());
    const pending = admin('/api/channels/bindings/' + binding.id + '/name', 'POST', {});
    await until(() => wire.state.profileRequests.length);
    if (change === 'revoke') await admin('/api/identity/bindings/' + binding.id, 'DELETE', {});
    else await admin('/api/channels/connectors/' + id, 'PATCH', { enabled: change !== 'disable', expected_revision: 1 });
    release();
    const result = await pending;
    assert.ok(result.status >= 400);
    assert.match(result.value.error, /authorization_changed|external_binding_required|channel_connector_inactive|channel_configuration_changed/);
    assert.equal(copyGet(h.store, 'SELECT display_name FROM external_identities WHERE id=?', binding.id).display_name, 'ou_profile_race');
  });
});

test('platform-wide apps are managed only by platform administrators; their public discovery is independent of project grants and selected organization', async t => {
  const f = await channelFixture(t), { admin, h, id, member } = f;
  const other = await connector(admin, { app_id: 'cli_other' });
  const org = await member('org-configurator', { organization_ids: ['10'] });
  // An organization admin opens the app console for their own organization only: platform-wide apps stay out of reach.
  const own = (await org.client('/api/channels/setup')).value;
  assert.deepEqual([own.platform, own.organizations, own.connectors], [false, [{ id: 'github.com:10', name: 'agent-test-zone' }], []]);
  assert.deepEqual((await org.client('/api/channels/connectors')).value.connectors, []);
  assert.equal((await org.client('/api/channels/connectors/' + id, 'PATCH', { enabled: false, expected_revision: 1 })).value.error, 'channel_application_forbidden');
  assert.equal((await org.client('/api/channels/connectors', 'POST', { app_id: 'cli_platform', application_type: 'enterprise', transport: 'websocket', enabled: true,
    credentials: { app_secret: credentials.app_secret }, expected_revision: 0 })).value.error, 'channel_application_forbidden');
  for (const suffix of ['outbox', 'events']) assert.equal((await org.client('/api/channels/connectors/' + id + '/' + suffix)).status, 403);
  assert.equal((await probe(org.client, id)).status, 403);
  assert.equal((await org.client('/api/channels/feishu/probe', 'POST', { app_id: 'cli_fixture', app_secret: credentials.app_secret })).status, 201);
  const personal = (await org.client('/api/channels/bindings')).value;
  assert.deepEqual(personal.applications, [{ id, app_id: 'cli_fixture' }, { id: other, app_id: 'cli_other' }].map(a => ({ ...a, app_name: '', tenant_name: '', organization: null,
    organizations: [], has_org_projects: true, chat_url: 'https://applink.feishu.cn/client/bot/open?appId=' + a.app_id })));
  assert.equal(personal.can_manage_applications, true);
  assert.doesNotMatch(JSON.stringify(personal), /credential_ref|actor_tenants|installation_tenant|fixture-feishu|tenant_id|owner_tenant/);
  // Someone who can add no app anywhere has no app console at all, yet still discovers platform-wide apps.
  const ordinary = await member('no-project-access', {});
  for (const route of ['/api/channels/setup', '/api/channels/connectors']) assert.equal((await ordinary.client(route)).value.error, 'channel_application_forbidden');
  assert.equal((await ordinary.client('/api/channels/feishu/probe', 'POST', { app_id: 'cli_fixture', app_secret: credentials.app_secret })).status, 403);
  const discovered = (await ordinary.client('/api/channels/bindings')).value;
  assert.deepEqual(discovered.applications, personal.applications); assert.equal(discovered.can_manage_applications, false);
  const global = await admin('/api/channels/setup');
  assert.equal(global.value.origin, 'https://console.example.test'); assert.equal(global.value.connectors.length, 2);
  await admin('/api/identity/tenant', 'POST', { tenant_id: 'github.com:10' });
  assert.equal((await admin('/api/channels/setup')).value.connectors.length, 2);
  assert.equal((await admin('/api/channels/bindings')).value.applications.length, 2);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_connectors')).n, 2);
  const receipt = (await channelGet(h.store, 'SELECT id FROM channel_control_operations WHERE project_id IS NULL')).id;
  assert.equal((await org.client('/api/channels/operations/' + receipt)).status, 403);
  assert.equal((await admin('/api/channels/operations/' + receipt)).status, 200);
});

test('organization apps: organization and repository admins add them on a long connection, the organization sees and binds them, creator and admins manage them (#424)', async t => {
  const f = await channelFixture(t), { admin, h, member, service } = f, tenant = 'github.com:10';
  const repoAdmin = await member('repo-admin-424', { repository_ids: ['101'] }), orgAdmin = await member('org-admin-424', { organization_ids: ['10'] });
  const foreign = await member('foreign-admin-424', { repository_ids: ['201'] }), plain = await member('plain-424', {}), reader = await member('reader-424', {});
  // A member of the organization without configuration authority.
  await seed(h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
    VALUES('reader-424:101',?,?,'101','project','delegated','["tasks.read"]','explicit_delegation','fixture','explicit fixture grant',0)`, reader.id, tenant);
  const socket = { app_id: 'cli_org', application_type: 'enterprise', transport: 'websocket', enabled: true, credentials: { app_secret: credentials.app_secret }, expected_revision: 0, owner_tenant: tenant };
  const save = (client, input) => client('/api/channels/connectors', 'POST', { ...socket, ...input });
  for (const client of [foreign.client, plain.client, reader.client]) assert.equal((await save(client)).value.error, 'channel_application_forbidden');
  assert.equal((await save(orgAdmin.client, { owner_tenant: 'github.com:20' })).value.error, 'channel_application_forbidden');
  assert.equal((await save(repoAdmin.client, { owner_tenant: undefined })).value.error, 'channel_application_forbidden', 'only platform administrators add platform-wide apps');
  // Whoever holds an HTTP app's verification secrets could forge any member's message.
  assert.equal((await save(repoAdmin.client, { transport: 'http', credentials })).value.error, 'channel_transport_forbidden');
  assert.equal((await save(orgAdmin.client, { application_type: 'saas', transport: 'http', installation_tenant: 'store-tenant', credentials })).value.error, 'channel_transport_forbidden');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_connectors')).n, 1);
  const created = await save(repoAdmin.client); assert.equal(created.status, 201, JSON.stringify(created.value));
  const id = created.value.connector_id, row = async () => (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
  assert.deepEqual([(await row()).owner_tenant, (await row()).created_by, (await row()).installation_tenant], [tenant, repoAdmin.id, 'install-tenant']);
  assert.equal((await repoAdmin.client('/api/channels/operations/' + created.value.operation_id)).status, 200);
  // A platform administrator may add an organization's app with any transport.
  assert.equal((await admin('/api/channels/connectors', 'POST', { ...socket, app_id: 'cli_org_http', transport: 'http', credentials })).status, 201);
  // The organization sees its apps; everyone else only the platform-wide one.
  const apps = async client => (await client('/api/channels/bindings')).value.applications.map(a => a.app_id + (a.organization ? '@' + a.organization : ''));
  for (const client of [repoAdmin.client, orgAdmin.client, reader.client, admin]) assert.deepEqual(await apps(client), ['cli_fixture', 'cli_org@agent-test-zone', 'cli_org_http@agent-test-zone']);
  for (const client of [foreign.client, plain.client]) assert.deepEqual(await apps(client), ['cli_fixture']);
  // Binding follows visibility: 8-char code is checked when issued and again when the private chat redeems it.
  assert.equal((await plain.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value.error, 'channel_application_forbidden');
  const readerIssued = (await reader.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  assert.match(readerIssued.code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
  const readerBound = await service.receiveLongConnection(id, envelope(readerIssued.code, { header: { app_id: 'cli_org' }, sender: { sender_id: { open_id: 'ou_reader' } }, message: { chat_id: 'oc_reader' } }));
  assert.equal((await finished(h, readerBound.operation_id)).state, 'completed');
  assert.equal(copyGet(h.store, "SELECT principal_id FROM external_identities WHERE external_actor='ou_reader'").principal_id, reader.id);
  const leaver = await member('leaver-424', { repository_ids: ['102'] }), issued = (await leaver.client('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  assert.match(issued.code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
  assert.equal((await admin('/api/project-admin-assignments', 'PUT', { user_id: leaver.id, repository_ids: [], organization_ids: [] })).status, 200);
  const redeem = await service.receiveLongConnection(id, envelope('绑定 ' + issued.code, { header: { app_id: 'cli_org' }, sender: { sender_id: { open_id: 'ou_leaver' } }, message: { chat_id: 'oc_leaver' } }));
  assert.equal((await finished(h, redeem.operation_id)).error, 'channel_application_forbidden');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_leaver'").n, 0);
  // Creator, organization admins and platform administrators manage it; others see nothing of it.
  const listed = (await repoAdmin.client('/api/channels/setup')).value;
  assert.deepEqual(listed.connectors.map(c => [c.app_id, c.owner, c.creator]), [['cli_org', { id: tenant, name: 'agent-test-zone' }, 'repo-admin-424']]);
  assert.deepEqual((await orgAdmin.client('/api/channels/connectors')).value.connectors.map(c => c.app_id), ['cli_org', 'cli_org_http']);
  assert.deepEqual((await foreign.client('/api/channels/connectors')).value.connectors, []);
  assert.equal((await foreign.client('/api/channels/connectors/' + id, 'PATCH', { enabled: false, expected_revision: 1 })).value.error, 'channel_application_forbidden');
  assert.equal((await foreign.client('/api/channels/connectors/' + id + '/events')).status, 403);
  assert.equal((await probe(foreign.client, id)).status, 403);
  assert.equal((await probe(repoAdmin.client, id)).status, 201);
  let revision = (await row()).revision;
  for (const client of [orgAdmin.client, repoAdmin.client, admin]) {
    const changed = await client('/api/channels/connectors/' + id, 'PATCH', { enabled: !(await row()).enabled, expected_revision: revision });
    assert.equal(changed.status, 200, JSON.stringify(changed.value)); revision = changed.value.revision;
  }
  // App ID and installation are fixed for everyone; non-super-admins cannot change owner scope or switch to HTTP (#424, #293).
  for (const input of [{ app_id: 'cli_moved' }, { installation_tenant: 'other-tenant' }])
    assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { ...input, expected_revision: revision })).value.error, 'channel_application_immutable');
  for (const input of [{ owner_tenant: null }, { owner_tenant: 'github.com:20' }, { owner_tenants: [] }, { owner_tenants: ['github.com:10', 'github.com:20'] }]) {
    const refused = await orgAdmin.client('/api/channels/connectors/' + id, 'PATCH', { ...input, expected_revision: revision });
    assert.equal(refused.status, 403);
    assert.equal(refused.value.error, 'channel_application_forbidden');
  }
  assert.equal((await orgAdmin.client('/api/channels/connectors/' + id, 'PATCH', { transport: 'http', credentials, expected_revision: revision })).value.error, 'channel_transport_forbidden');
  assert.equal((await row()).transport, 'websocket');
  // The creator manages the app only while they could still add one in the organization.
  assert.equal((await admin('/api/project-admin-assignments', 'PUT', { user_id: repoAdmin.id, repository_ids: [], organization_ids: [] })).status, 200);
  await repoAdmin.client('/api/identity/refresh', 'POST', {});
  assert.equal((await repoAdmin.client('/api/channels/connectors/' + id, 'PATCH', { enabled: false, expected_revision: revision })).value.error, 'channel_application_forbidden');
  assert.deepEqual(await apps(repoAdmin.client), ['cli_fixture']);
  assert.equal((await orgAdmin.client('/api/channels/connectors/' + id, 'PATCH', { enabled: false, expected_revision: revision })).status, 200);
});

test('an administrator can connect Feishu before any GitHub organization or project exists', async t => {
  const h = await harness(t), { admin } = await setup(h);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tenants').n, 0);
  const id = await connector(admin);
  assert.equal((await admin('/api/channels/setup')).value.connectors[0].id, id);
  assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { tenant_id: 'github.com:10', expected_revision: 1 })).value.error, 'unknown_field');
});

test('a restart keeps credentials, bindings, group grants, destinations and receipts as they are', async t => {
  const f = await channelFixture(t), { h, id, service, admin } = f;
  const destination = await registerDestination(admin, await privateChat(f));
  service.close();
  assert.equal((await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).status, 201);
  const tables = ['channel_connectors', 'channel_control_operations', 'channel_credentials', 'external_identities', 'channel_bind_requests', 'channel_outbox', 'scoped_grants'];
  const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, await channelAll(h.store, `SELECT * FROM ${table} ORDER BY 1`)])));
  const before = await snapshot();
  await h.stop(); await h.start();
  assert.deepEqual(await snapshot(), before);
  const external = await post(h, id, envelope('/bind', { sender: { tenant_key: 'external-tenant' } }));
  assert.equal((await finished(h, external.value.operation_id)).state, 'completed');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_outbox WHERE id=?', destination)).state, 'registered');
  assert.equal((await probe(admin, id)).status, 201);
  const r = await post(h, id, envelope('看看 201/foreign 任务'));
  assert.equal((await finished(h, r.value.operation_id)).state, 'completed');
  await h.stop(); await h.start();
  assert.equal((await admin('/api/channels/setup')).value.connectors[0].id, id);
});

test('legacy channel_bind_requests rows remain schema-compatible across restarts while legacy endpoints stay retired', async t => {
  const { admin, h, id, service } = await channelFixture(t);
  service.close();
  const issued = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  // Simulate a historical pre-8-char row without code_hash.
  await seed(h.store, 'UPDATE channel_bind_requests SET code_hash=NULL WHERE challenge_hash=?', issued.request_id);
  const before = (await channelGet(h.store, 'SELECT subject,expires_at FROM channel_bind_requests WHERE challenge_hash=?', issued.request_id));
  await h.stop(); await h.start();
  const after = (await channelGet(h.store, 'SELECT subject,expires_at,code_hash FROM channel_bind_requests WHERE challenge_hash=?', issued.request_id));
  assert.equal(after.subject, before.subject); assert.equal(after.expires_at, before.expires_at); assert.equal(after.code_hash, null);
  assert.equal((await admin('/api/channels/bindings/claim', 'POST', { challenge: 'a'.repeat(48) })).status, 404);
  assert.equal((await admin('/api/channels/bindings/confirm', 'POST', { code: issued.code, connector_id: id })).status, 404);
  const fresh = (await admin('/api/channels/bindings/issue', 'POST', { connector_id: id })).value;
  const confirmed = await post(h, id, envelope(fresh.code, { sender: { sender_id: { open_id: 'ou_legacy_migration' } } }));
  assert.equal((await finished(h, confirmed.value.operation_id)).state, 'completed');
});

test('Feishu probes use saved or ephemeral credentials, return safe bot facts and never claim event delivery', async t => {
  const { admin, id, wire, h } = await channelFixture(t);
  const checked = await probe(admin, id);
  assert.deepEqual(checked.value, { bot_open_id: 'ou_bot', name: 'Fixture bot', name_source: 'application', tenant_name: 'Fixture enterprise', revision: 1, state: 'verified', event_delivery_verified: false,
    scopes: { required: feishuScopes('enterprise'), missing: [], pending: [] } });
  const preview = await admin('/api/channels/feishu/probe', 'POST', { app_id: 'cli_preview', app_secret: 'unsaved-preview-secret' });
  assert.equal(preview.status, 201); assert.equal(preview.value.bot_open_id, 'ou_bot');
  assert.equal(wire.state.authRequests.at(-1).app_id, 'cli_preview');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_credentials')).n, 1);
  assert.equal((await channelGet(h.store, 'SELECT last_received_at FROM channel_connectors WHERE id=?', id)).last_received_at, null);
  wire.state.authCode = 10003;
  const rejected = await probe(admin, id); assert.equal(rejected.status, 502); assert.equal(rejected.value.error, 'channel_auth_failed');
  assert.doesNotMatch(JSON.stringify(rejected.value), /fixture-feishu-app-secret|fixture-only-access-token/);
  wire.state.authCode = 0; wire.state.botCode = 999;
  assert.equal((await probe(admin, id)).value.error, 'channel_bot_unavailable');
  wire.state.botCode = 0; wire.state.botOpenId = '';
  assert.equal((await probe(admin, id)).value.error, 'channel_bot_unavailable');
  assert.equal(wire.sent.length, 0);
});

test('credential probes reject stale revisions and recheck live configuration after asynchronous authentication', async t => {
  const { admin, id, wire, h } = await channelFixture(t);
  assert.equal((await probe(admin, id, 0)).value.error, 'channel_revision_conflict');
  assert.equal(wire.state.authRequests.length, 0);
  let release; wire.state.authGate = new Promise(r => { release = r; }); t.after(() => release());
  const pending = probe(admin, id);
  await until(() => wire.state.authStarted);
  assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: 1, enabled: false })).status, 200);
  release();
  assert.equal((await pending).value.error, 'channel_revision_conflict');
  assert.equal((await channelGet(h.store, 'SELECT enabled FROM channel_connectors WHERE id=?', id)).enabled, 0);
});

test('connection names are discovered, cached across restarts and refreshed without invalidating channel configuration', async t => {
  const { admin, h, wire, service } = await channelFixture(t);
  const id = await connector(admin, { app_id: 'cli_names', installation_tenant: undefined, bot_open_id: undefined });
  const read = async () => ({ ...(await channelGet(h.store, 'SELECT app_name,tenant_name,revision FROM channel_connectors WHERE id=?', id)) });
  assert.deepEqual((await read()), { app_name: 'Fixture bot', tenant_name: 'Fixture enterprise', revision: 1 });
  const requests = wire.state.authRequests.length;
  for (let i = 0; i < 2; i++) {
    const c = (await admin('/api/channels/setup')).value.connectors.find(c => c.id === id);
    assert.equal(c.app_name, 'Fixture bot'); assert.equal(c.tenant_name, 'Fixture enterprise');
  }
  assert.equal(wire.state.authRequests.length, requests);
  const event = service.adapter(service.connector(id)).normalize(envelope('/bind', { header: { app_id: 'cli_names' } }));
  wire.state.currentAppName = 'Renamed app'; wire.state.tenantName = 'Renamed enterprise';
  assert.equal((await probe(admin, id)).value.revision, 1);
  assert.deepEqual((await read()), { app_name: 'Renamed app', tenant_name: 'Renamed enterprise', revision: 1 });
  const personal = (await admin('/api/channels/bindings')).value.applications.find(a => a.id === id);
  assert.equal(personal.app_name, 'Renamed app'); assert.equal(personal.tenant_name, 'Renamed enterprise');
  assert.doesNotMatch(JSON.stringify(personal), /must-not-return|credential|secret|installation_tenant/);
  wire.state.applicationCode = 99991672;
  const fallback = await probe(admin, id);
  assert.equal(fallback.value.app_error, 'channel_application_permission_required');
  assert.equal(fallback.value.name, 'Renamed app');
  assert.deepEqual((await read()), { app_name: 'Renamed app', tenant_name: 'Renamed enterprise', revision: 1 });
  wire.state.applicationCode = 0; wire.state.applicationId = 'cli_wrong_source';
  assert.equal((await probe(admin, id)).value.error, 'channel_source_mismatch');
  assert.deepEqual((await read()), { app_name: 'Renamed app', tenant_name: 'Renamed enterprise', revision: 1 });
  assert.equal(service.source(event).id, id);
  await h.stop(); await h.start();
  assert.deepEqual((await read()), { app_name: 'Renamed app', tenant_name: 'Renamed enterprise', revision: 1 });
  // Legacy or bot-only metadata can advance even if current-application permissions have never been granted.
  const botOnly = await connector(admin, { app_id: 'cli_bot_only' });
  wire.state.applicationId = null; wire.state.applicationCode = 99991672;
  wire.state.appName = 'Bot-only original';
  assert.equal((await probe(admin, botOnly)).value.name, 'Bot-only original');
  wire.state.appName = 'Bot-only renamed';
  assert.equal((await probe(admin, botOnly)).value.name, 'Bot-only renamed');
  assert.equal((await channelGet(h.store, 'SELECT app_name_source FROM channel_connectors WHERE id=?', botOnly)).app_name_source, 'bot');
});

test('missing display information preserves cached names; an installation mismatch never updates labels', async t => {
  const { admin, id, h, wire } = await channelFixture(t);
  assert.equal((await probe(admin, id)).status, 201);
  wire.state.appName = ''; wire.state.tenantCode = 1184001;
  const partial = await probe(admin, id);
  assert.equal(partial.status, 201); assert.equal(partial.value.tenant_error, 'channel_tenant_unavailable');
  const read = async () => ({ ...(await channelGet(h.store, 'SELECT app_name,tenant_name,revision FROM channel_connectors WHERE id=?', id)) });
  const saved = { app_name: 'Fixture bot', tenant_name: 'Fixture enterprise', revision: 1 };
  assert.deepEqual((await read()), saved);
  wire.state.tenantCode = 0; wire.state.tenantName = '';
  assert.equal((await probe(admin, id)).status, 201); assert.deepEqual((await read()), saved);
  wire.state.installationTenant = 'other-installation'; wire.state.appName = 'Wrong app'; wire.state.tenantName = 'Wrong enterprise';
  assert.equal((await probe(admin, id)).value.error, 'channel_source_mismatch'); assert.deepEqual((await read()), saved);
  // App ID and installation never change, so cached labels always describe the same app.
  for (const input of [{ app_id: 'cli_new' }, { installation_tenant: 'other-installation' }])
    assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { ...input, expected_revision: 1 })).value.error, 'channel_application_immutable');
  assert.deepEqual((await read()), saved);
});

test('a label refresh rechecks configuration after the enterprise lookup returns', async t => {
  const { admin, id, h, wire } = await channelFixture(t);
  let release; wire.state.tenantGate = new Promise(r => { release = r; }); t.after(() => release());
  const pending = probe(admin, id);
  await until(() => wire.state.tenantStarted);
  assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: 1, enabled: false })).status, 200);
  release();
  assert.equal((await pending).value.error, 'channel_revision_conflict');
  assert.equal((await channelGet(h.store, 'SELECT app_name FROM channel_connectors WHERE id=?', id)).app_name, '');
});

test('a restart keeps a connection whose display fields are empty, and its credentials, as they are', async t => {
  const { h, id, service } = await channelFixture(t);
  service.close();
  const credentials = (await channelAll(h.store, 'SELECT * FROM channel_credentials'));
  // A connection from before the display fields has them empty.
  await seed(h.store, "UPDATE channel_connectors SET app_name='',tenant_name='' WHERE id=?", id);
  const before = { ...(await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id)) };
  for (let i = 0; i < 2; i++) {
    await h.stop(); await h.start();
    const after = await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id);
    assert.equal(after.app_name, ''); assert.equal(after.tenant_name, ''); assert.deepEqual(after, before);
    assert.deepEqual((await channelAll(h.store, 'SELECT * FROM channel_credentials')), credentials);
  }
});

test('socket setup needs only an app secret; switching to HTTP requires signing keys and partial edits preserve saved secrets', async t => {
  const { admin, h } = await channelFixture(t);
  const id = await connector(admin, { app_id: 'cli_socket', transport: 'websocket', credentials: { app_secret: 'socket-secret' } });
  const edit = input => admin('/api/channels/connectors/' + id, 'PATCH', input);
  assert.equal((await edit({ expected_revision: 1, transport: 'http' })).value.error, 'channel_http_credentials_required');
  assert.equal((await channelGet(h.store, 'SELECT revision FROM channel_connectors WHERE id=?', id)).revision, 1);
  assert.equal((await edit({ expected_revision: 1, transport: 'http', credentials: { verification_token: 'http-token', encrypt_key: 'http-key' } })).status, 200);
  assert.equal((await edit({ expected_revision: 2, credentials: { app_secret: 'rotated-secret' } })).status, 200);
  const c = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id)), row = (await channelGet(h.store, 'SELECT * FROM channel_credentials WHERE id=?', c.credential_ref));
  assert.deepEqual(h.store.secrets.open(row.sealed, 'channel-credential:' + c.credential_ref), { app_secret: 'rotated-secret', verification_token: 'http-token', encrypt_key: 'http-key' });
  assert.equal((await edit({ expected_revision: 3, application_type: 'saas', transport: 'websocket' })).value.error, 'channel_transport_invalid');
  assert.doesNotMatch(JSON.stringify((await admin('/api/channels/setup')).value), /socket-secret|rotated-secret|http-token|http-key/);
});

test('enterprise saves discover the bot from effective credentials and failed discovery leaves no partial configuration', async t => {
  const { admin, h, wire } = await channelFixture(t);
  wire.state.botOpenId = 'ou_discovered';
  const id = await connector(admin, { app_id: 'cli_auto', bot_open_id: undefined });
  const before = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
  assert.equal(before.bot_open_id, 'ou_discovered');
  const edit = credentials => admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: 1, credentials });
  wire.state.authCode = 10003;
  assert.equal((await edit({ app_secret: 'invalid-secret' })).value.error, 'channel_auth_failed');
  assert.deepEqual((await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id)), before);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_credentials')).n, 2);
  wire.state.authCode = 0; wire.state.botOpenId = 'ou_rotated';
  assert.equal((await edit({ app_secret: 'valid-rotated-secret' })).status, 200);
  const after = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
  assert.equal(after.bot_open_id, 'ou_rotated'); assert.equal(after.revision, 2);
  const stored = (await channelGet(h.store, 'SELECT sealed FROM channel_credentials WHERE id=?', after.credential_ref));
  assert.equal(h.store.secrets.open(stored.sealed, 'channel-credential:' + after.credential_ref).app_secret, 'valid-rotated-secret');
});

test('automatic discovery rechecks the revision after asynchronous authentication before saving rotated credentials', async t => {
  const { admin, id, h, wire } = await channelFixture(t);
  let release; wire.state.authGate = new Promise(r => { release = r; }); t.after(() => release());
  const pending = admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: 1, credentials: { app_secret: 'pending-secret' } });
  await until(() => wire.state.authStarted);
  assert.equal((await admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: 1, enabled: false })).status, 200);
  release();
  assert.equal((await pending).value.error, 'channel_revision_conflict');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_credentials')).n, 1);
  assert.equal((await channelGet(h.store, 'SELECT revision,enabled FROM channel_connectors WHERE id=?', id)).enabled, 0);
});

test('enterprise saves discover the installation without an actor enterprise list and reject failed or duplicate discovery atomically', async t => {
  const { admin, h, wire } = await channelFixture(t);
  const create = () => connector(admin, { app_id: 'cli_auto_tenant', installation_tenant: undefined, bot_open_id: undefined, actor_tenants: ['legacy-home-only'] });
  for (const [code, tenant] of [[1184001, 'install-tenant'], [0, '']]) {
    wire.state.tenantCode = code; wire.state.installationTenant = tenant;
    await assert.rejects(create(), /channel_tenant_unavailable/);
    assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_connectors')).n, 1);
    assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_credentials')).n, 1);
  }
  wire.state.installationTenant = 'discovered-installation';
  const id = await create(), c = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
  assert.equal(c.installation_tenant, 'discovered-installation'); assert.equal(c.bot_open_id, 'ou_bot');
  assert.ok(!Object.hasOwn(c, 'actor_tenants'));
  const listed = (await admin('/api/channels/setup')).value.connectors.find(row => row.id === id);
  assert.ok(!Object.hasOwn(listed, 'actor_tenants'));
  await assert.rejects(create(), /channel_installation_conflict/);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_credentials')).n, 2);
  const r = await post(h, id, envelope('/bind', { header: { app_id: 'cli_auto_tenant', tenant_key: 'discovered-installation' }, sender: { tenant_key: 'external-tenant' } }));
  assert.equal((await finished(h, r.value.operation_id)).state, 'completed');
});

test('store apps bootstrap without a bot ID, then persist discovery after a verified ticket and retain revision checks', async t => {
  const { admin, h, wire } = await channelFixture(t);
  const id = await connector(admin, { app_id: 'cli_auto_store', application_type: 'saas', bot_open_id: undefined });
  assert.equal(wire.state.authRequests.length, 0);
  assert.equal((await channelGet(h.store, 'SELECT bot_open_id FROM channel_connectors WHERE id=?', id)).bot_open_id, '');
  const message = () => envelope('/bind', { header: { app_id: 'cli_auto_store' } });
  assert.equal((await post(h, id, message())).value.error, 'channel_bot_unavailable');
  assert.equal((await probe(admin, id)).value.error, 'channel_app_ticket_required');
  const ticket = { ts: String(Date.now() / 1000), uuid: 'auto-ticket', token: credentials.verification_token, type: 'event_callback',
    event: { type: 'app_ticket', app_id: 'cli_auto_store', app_ticket: 'fixture-store-ticket' } };
  assert.equal((await post(h, id, ticket, { encrypted: true })).value.state, 'completed');
  assert.equal((await probe(admin, id)).value.revision, 2);
  assert.equal((await channelGet(h.store, 'SELECT bot_open_id FROM channel_connectors WHERE id=?', id)).bot_open_id, 'ou_bot');
  assert.equal((await probe(admin, id)).value.error, 'channel_revision_conflict');
  assert.equal((await probe(admin, id, 2)).value.revision, 2);
  assert.equal((await post(h, id, message())).value.state, 'queued');
  assert.ok(wire.state.authRequests.some(a => a.tenant_key === 'install-tenant'));
});

test('connection probes compare tenant grants with the one required scope list and stay usable when the grant check fails', async t => {
  const { admin, id, wire, h } = await channelFixture(t);
  const absent = 'contact:contact.base:readonly', pending = 'im:message:readonly', userOnly = 'im:message.group_msg';
  wire.state.scopes = [...FEISHU_SCOPES.filter(s => ![absent, pending, userOnly].includes(s.scope)).map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' })),
    { scope_name: pending, grant_status: 2, scope_type: 'tenant' }, { scope_name: userOnly, grant_status: 1, scope_type: 'user' }];
  const checked = await probe(admin, id);
  assert.equal(checked.status, 201);
  assert.ok(checked.value.scopes.required.includes('contact:user.base:readonly'));
  assert.ok(!checked.value.scopes.missing.includes('contact:user.base:readonly'), 'a granted name field scope does not grant directory endpoint access');
  // A user-identity grant does not satisfy a tenant scope; a requested but unapproved scope is reported as pending.
  assert.deepEqual(checked.value.scopes, { required: feishuScopes('enterprise'), missing: [userOnly, pending, absent], pending: [pending] });
  const preview = await admin('/api/channels/feishu/probe', 'POST', { app_id: 'cli_preview', app_secret: 'unsaved-preview-secret' });
  assert.deepEqual(preview.value.scopes.missing, [userOnly, pending, absent]);
  wire.state.scopeCode = 99991663;
  const degraded = await probe(admin, id);
  assert.equal(degraded.status, 201); assert.equal(degraded.value.bot_open_id, 'ou_bot');
  assert.equal(degraded.value.scope_error, 'channel_scope_check_unavailable'); assert.equal(degraded.value.scopes, undefined);
  assert.doesNotMatch(JSON.stringify(degraded.value), /fixture-only-access-token|fixture-feishu-app-secret/);
  assert.equal((await channelGet(h.store, 'SELECT revision FROM channel_connectors WHERE id=?', id)).revision, 1);
  // The wizard and connection settings render the same list the check uses; store apps omit the enterprise-only scope.
  assert.deepEqual((await admin('/api/channels/setup')).value.feishu_scopes, JSON.parse(JSON.stringify(FEISHU_SCOPES)));
  assert.ok(feishuScopes('enterprise').includes('admin:app.info:readonly'));
  assert.ok(!feishuScopes('enterprise').includes('application:application:self_manage'));
  assert.ok(!feishuScopes('saas').includes('admin:app.info:readonly'));
  assert.deepEqual(feishuScopes('saas'), feishuScopes('enterprise').filter(s => !['tenant:tenant:readonly', 'im:message.group_msg.include_bot:read', 'admin:app.info:readonly'].includes(s)));
});

test('a granted self_manage grant satisfies the app-name scope while pending or user grants do not', async t => {
  const { admin, id, wire } = await channelFixture(t);
  const nameScope = 'admin:app.info:readonly', selfManage = 'application:application:self_manage';
  const grants = () => FEISHU_SCOPES.filter(s => s.scope !== nameScope).map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
  wire.state.scopes = grants();
  const absent = (await probe(admin, id)).value.scopes;
  assert.ok(absent.required.includes(nameScope));
  assert.deepEqual(absent.missing, [nameScope]);
  // The wider self_manage grant also authorizes reading this app's metadata; it is never part of the required import list.
  wire.state.scopes = [...grants(), { scope_name: selfManage, grant_status: 1, scope_type: 'tenant' }];
  const satisfied = (await probe(admin, id)).value.scopes;
  assert.ok(!satisfied.required.includes(selfManage));
  assert.deepEqual(satisfied.missing, []); assert.deepEqual(satisfied.pending, []);
  // Requested but unpublished, or granted to the user identity only, does not satisfy the tenant scope.
  wire.state.scopes = [...grants(), { scope_name: selfManage, grant_status: 2, scope_type: 'tenant' }];
  assert.deepEqual((await probe(admin, id)).value.scopes.missing, [nameScope]);
  wire.state.scopes = [...grants(), { scope_name: selfManage, grant_status: 1, scope_type: 'user' }];
  assert.deepEqual((await probe(admin, id)).value.scopes.missing, [nameScope]);
});

test('enterprise connections require the bot-inclusive tenant grant while preserving group history scopes', async t => {
  const { admin, id, wire, h } = await channelFixture(t), includeBot = 'im:message.group_msg.include_bot:read';
  assert.ok(feishuScopes('enterprise').includes(includeBot));
  assert.ok(feishuScopes('enterprise').includes('im:message.group_msg'));
  assert.ok(feishuScopes('enterprise').includes('im:message:readonly'));
  assert.ok(!feishuScopes('saas').includes(includeBot));
  wire.state.scopes = FEISHU_SCOPES.filter(s => s.scope !== includeBot).map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
  wire.state.scopes.push({ scope_name: includeBot, grant_status: 1, scope_type: 'user' });
  assert.deepEqual((await probe(admin, id)).value.scopes.missing, [includeBot]);
  wire.state.scopes.push({ scope_name: includeBot, grant_status: 2, scope_type: 'tenant' });
  const pending = (await probe(admin, id)).value.scopes;
  assert.deepEqual(pending.missing, [includeBot]); assert.deepEqual(pending.pending, [includeBot]);
  wire.state.scopes.at(-1).grant_status = 1;
  assert.deepEqual((await probe(admin, id)).value.scopes.missing, []);
  const saas = await connector(admin, { app_id: 'cli_store_without_bot_scope', application_type: 'saas' });
  const ticket = { ts: String(Date.now() / 1000), uuid: 'bot-scope-store-ticket', token: credentials.verification_token,
    type: 'event_callback', event: { type: 'app_ticket', app_id: 'cli_store_without_bot_scope', app_ticket: 'fixture-store-ticket' } };
  assert.equal((await post(h, saas, ticket)).status, 200);
  wire.state.scopes = wire.state.scopes.filter(s => s.scope_name !== includeBot);
  const storeCheck = (await probe(admin, saas)).value.scopes;
  assert.ok(!storeCheck.required.includes(includeBot)); assert.deepEqual(storeCheck.missing, []);
});

test('the documented Feishu scope table lists exactly the required scopes', () => {
  const documented = [...readFileSync(new URL('../../../../docs/features/assistants-and-channels.md', import.meta.url), 'utf8').matchAll(/^\| `([a-z]+:[^`]+)` \|/gm)].map(m => m[1]);
  assert.deepEqual(documented, FEISHU_SCOPES.map(s => s.scope));
});


test('deleting a Feishu connector checks management authority and revision, revokes active bindings/timers/credentials, keeps history readable, and allows reconnecting the same app (#1220)', async t => {
  const f = await channelFixture(t), { admin, h, member, id, principal } = f;
  // Create a group chat + binding + timer + queued inbox/outbox + personal binding + pending bind request under this connector.
  const chat = await privateChat(f);
  const groupPost = await post(h, id, envelope('hello group', { message: { chat_id: 'oc_del_group', chat_type: 'group' } }));
  await finished(h, groupPost.value.operation_id);
  const groupChat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE connector_id=? AND chat_id='oc_del_group'", id));
  assert.ok(groupChat);
  // Also create a chat already disbanded by Feishu so reconnect must NOT revive it.
  const disbandedMsg = await post(h, id, envelope('before disband', { message: { chat_id: 'oc_disbanded_group', chat_type: 'group' } }));
  await finished(h, disbandedMsg.value.operation_id);
  const disbandedEvent = await post(h, id, { schema: '2.0', header: { event_id: 'evt_disband_del', event_type: 'im.chat.disbanded_v1', create_time: String(Date.now()), token: credentials.verification_token, app_id: 'cli_fixture', tenant_key: 'install-tenant' }, event: { chat_id: 'oc_disbanded_group' } });
  await finished(h, disbandedEvent.value.operation_id);
  const disbandedChat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE connector_id=? AND chat_id='oc_disbanded_group'", id));
  assert.equal(disbandedChat.state, 'archived');
  const bound = await admin('/api/channels/chats/' + groupChat.id + '/service-binding', 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: 0,
  });
  assert.equal(bound.status, 200, JSON.stringify(bound.value));
  const bindingRow = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', groupChat.id));
  const timer = await admin('/api/channels/chats/' + groupChat.id + '/schedules', 'POST', {
    name: '删除前巡检', prompt: '汇报仓库进展', timezone: 'Asia/Shanghai', cron: '0 9 * * *', enabled: true,
  });
  assert.equal(timer.status, 201, JSON.stringify(timer.value));
  const issued = await admin('/api/channels/bindings/issue', 'POST', { connector_id: id });
  assert.equal(issued.status, 201);
  // Seed in-flight/queued/sending/registered items to confirm deletion terminates all non-terminal items.
  await seed(h.store, "INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES('del_in_1',?,'evt_del_1','dedup_del_1',?,'submitted',?)",
    id, h.store.secrets.seal({}, 'channel-event:del_in_1'), Date.now());
  await seed(h.store, "INSERT INTO channel_outbox(id,connector_id,idempotency_key,payload,state,next_attempt,created_at) VALUES('del_out_1',?,'key_del_1',?,'queued',?,?)",
    id, h.store.secrets.seal({}, 'channel-outbox:del_out_1'), Date.now() + 60_000, Date.now());
  await seed(h.store, "INSERT INTO channel_outbox(id,connector_id,idempotency_key,payload,state,next_attempt,created_at) VALUES('del_out_2',?,'key_del_2',?,'sending',?,?)",
    id, h.store.secrets.seal({}, 'channel-outbox:del_out_2'), Date.now() + 60_000, Date.now());
  await seed(h.store, "INSERT INTO channel_outbox(id,connector_id,idempotency_key,payload,state,next_attempt,created_at) VALUES('del_out_3',?,'key_del_3',?,'registered',?,?)",
    id, h.store.secrets.seal({}, 'channel-outbox:del_out_3'), Date.now() + 60_000, Date.now());

  const connectorRow = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
  const orgAdmin = await member('del-org-admin', { organization_ids: ['10'] });
  const ordinary = await member('del-ordinary', {});
  // Non-platform admins cannot delete a platform-wide connector.
  assert.equal((await orgAdmin.client('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision })).value.error, 'channel_application_forbidden');
  assert.equal((await ordinary.client('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision })).value.error, 'channel_application_forbidden');
  // Stale revision is refused with 409.
  assert.equal((await admin('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision + 1 })).value.error, 'channel_revision_conflict');
  assert.equal((await admin('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision, extra: 1 })).value.error, 'unknown_field');

  const principalRevBefore = copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principal).authorization_revision;
  const deleted = await admin('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.value));
  assert.deepEqual(deleted.value, { deleted: true, connector_id: id });
  assert.equal((await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id)), undefined);
  assert.equal((await channelGet(h.store, 'SELECT * FROM channel_credentials WHERE id=?', connectorRow.credential_ref)), undefined);
  assert.equal((await admin('/api/channels/connectors/' + id, 'DELETE', { expected_revision: connectorRow.revision })).value.error, 'channel_connector_not_found');

  // Linked group binding disabled, service principal deactivated & grants revoked, schedule paused, personal identity revoked, bind requests cleared.
  assert.equal((await channelGet(h.store, 'SELECT enabled FROM channel_service_bindings WHERE id=?', bindingRow.id)).enabled, 0);
  assert.equal(copyGet(h.store, 'SELECT active FROM principals WHERE id=?', bindingRow.principal_id).active, 0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM scoped_grants WHERE principal_id=? AND revoked_at IS NULL', bindingRow.principal_id).n, 0);
  const pausedSchedule = (await channelGet(h.store, 'SELECT state,reason FROM channel_schedules WHERE id=?', timer.value.schedule.id));
  assert.deepEqual({ ...pausedSchedule }, { state: 'paused', reason: 'connector_deleted' });
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE provider='feishu' AND connector=? AND status='active'", id + ':' + connectorRow.app_id).n, 0);
  assert.ok(copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principal).authorization_revision > principalRevBefore);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_bind_requests WHERE connector_id=?', id)).n, 0);
  assert.equal((await channelGet(h.store, "SELECT state,error FROM channel_inbox WHERE id='del_in_1'")).error, 'channel_connector_deleted');
  assert.equal((await channelGet(h.store, "SELECT state,last_error FROM channel_outbox WHERE id='del_out_1'")).last_error, 'channel_connector_deleted');
  assert.equal((await channelGet(h.store, "SELECT state,last_error FROM channel_outbox WHERE id='del_out_2'")).last_error, 'channel_connector_deleted');
  assert.equal((await channelGet(h.store, "SELECT state,last_error FROM channel_outbox WHERE id='del_out_3'")).last_error, 'channel_connector_deleted');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_chats WHERE id=?', chat.id)).state, 'connector_deleted');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_chats WHERE id=?', groupChat.id)).state, 'connector_deleted');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_chats WHERE id=?', disbandedChat.id)).state, 'archived');
  const auditRow = (await auditGet(h.store, "SELECT resource_id,repository_id FROM audit WHERE action='channel.connector.deleted' AND resource_id=?", id));
  assert.ok(auditRow);
  assert.equal(auditRow.repository_id, null);
  // Historical local messages remain readable by platform admin via the admin debug endpoint after deletion, while regular user view fails closed.
  assert.equal((await admin('/api/channels/chats/' + chat.id + '/messages')).status, 403);
  assert.equal((await admin('/api/channels/admin/conversations/' + chat.id + '/messages')).status, 200);
  // Reconnecting the same app frees (app_id, installation_tenant), revives chats paused by deletion
  // (without reviving Feishu-disbanded chats), and processes new messages end-to-end.
  const recreated = await admin('/api/channels/connectors', 'POST', {
    app_id: connectorRow.app_id, application_type: 'enterprise', transport: 'http', enabled: true,
    credentials, expected_revision: 0,
  });
  assert.equal(recreated.status, 201, JSON.stringify(recreated.value));
  const newId = recreated.value.connector_id;
  assert.equal((await channelGet(h.store, 'SELECT state,connector_id FROM channel_chats WHERE id=?', chat.id)).state, 'active');
  assert.equal((await channelGet(h.store, 'SELECT state,connector_id FROM channel_chats WHERE id=?', chat.id)).connector_id, newId);
  assert.equal((await channelGet(h.store, 'SELECT state,connector_id FROM channel_chats WHERE id=?', groupChat.id)).state, 'active');
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_chats WHERE id=?', disbandedChat.id)).state, 'archived');
  // Deliver a fresh p2p message through the reconnected connector and verify it completes with an outbound reply.
  const afterReconnect = await post(h, newId, envelope('/bind', { message: { chat_id: chat.chat_id, chat_type: 'p2p' } }));
  assert.equal(afterReconnect.status, 200, JSON.stringify(afterReconnect.value));
  const inboxAfter = await finished(h, afterReconnect.value.operation_id);
  assert.equal(inboxAfter.state, 'completed');
  assert.equal(inboxAfter.error, null);
  assert.ok((await channelGet(h.store, 'SELECT id FROM channel_outbox WHERE connector_id=? AND source_event=?', newId, afterReconnect.value.operation_id)));
  // Meanwhile a mentioned message to the Feishu-disbanded chat is still rejected as inactive.
  const toDisbanded = await post(h, newId, envelope('@_user_1 still archived', {
    message: { chat_id: 'oc_disbanded_group', chat_type: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Fixture bot' }] },
  }));
  const disbandedResult = await finished(h, toDisbanded.value.operation_id);
  assert.equal(disbandedResult.state, 'failed');
  assert.equal(disbandedResult.error, 'channel_chat_inactive');

  // Organization app deletion: creator and org admin may delete; foreign org admin cannot.
  const repoAdmin = await member('del-repo-admin', { repository_ids: ['101'] });
  const foreignAdmin = await member('del-foreign-admin', { repository_ids: ['201'] });
  const orgApp = await repoAdmin.client('/api/channels/connectors', 'POST', {
    app_id: 'cli_org_delete', application_type: 'enterprise', transport: 'websocket', enabled: true,
    owner_tenant: 'github.com:10', credentials: { app_secret: credentials.app_secret }, expected_revision: 0,
  });
  assert.equal(orgApp.status, 201);
  assert.equal((await foreignAdmin.client('/api/channels/connectors/' + orgApp.value.connector_id, 'DELETE', { expected_revision: 1 })).value.error, 'channel_application_forbidden');
  assert.equal((await orgAdmin.client('/api/channels/connectors/' + orgApp.value.connector_id, 'DELETE', { expected_revision: 1 })).status, 200);
});

test('super administrator creates and updates Feishu app scope in-place across single-org, multi-org allowlist and platform-wide while keeping non-super-admin boundaries (#293)', async t => {
  const f = await channelFixture(t), { admin, h, a, member, service, wire } = f;
  // Seed distinct display names for org 20 and add org 30 so multi-org allowlists can be verified cleanly.
  await seed(h.store, "UPDATE repositories SET full_name='second-fixture/admin-fixture-201',owner_id='20' WHERE id='201'");
  await seed(h.store, "UPDATE installed_repositories SET full_name='second-fixture/admin-fixture-201',owner_id='20',owner_login='second-fixture' WHERE repository_id='201'");
  await repository(admin, a.id, '301');
  await seed(h.store, "UPDATE repositories SET full_name='third-fixture/admin-fixture-301',owner_id='30' WHERE id='301'");
  await seed(h.store, "UPDATE installed_repositories SET full_name='third-fixture/admin-fixture-301',owner_id='30',owner_login='third-fixture' WHERE repository_id='301'");

  const org10Admin = await member('scope293-org10', { organization_ids: ['10'] });
  const org20Admin = await member('scope293-org20', { organization_ids: ['20'] });
  const dualOrgAdmin = await member('scope293-dual', { organization_ids: ['10', '20'] });
  const org30Admin = await member('scope293-org30', { organization_ids: ['30'] });
  const plain = await member('scope293-plain', {});

  const baseSocket = { application_type: 'enterprise', transport: 'websocket', enabled: true, credentials: { app_secret: credentials.app_secret }, expected_revision: 0 };
  // Non-super-admins cannot create multi-org or platform-wide apps.
  assert.equal((await dualOrgAdmin.client('/api/channels/connectors', 'POST', { ...baseSocket, app_id: 'cli_dual_denied', owner_tenants: ['github.com:10', 'github.com:20'] })).value.error, 'channel_application_forbidden');
  assert.equal((await org10Admin.client('/api/channels/connectors', 'POST', { ...baseSocket, app_id: 'cli_plat_denied', owner_tenants: [] })).value.error, 'channel_application_forbidden');
  // Super-admin validation: conflicting single + multi inputs or non-existent organization.
  assert.equal((await admin('/api/channels/connectors', 'POST', { ...baseSocket, app_id: 'cli_conflict', owner_tenant: 'github.com:10', owner_tenants: ['github.com:20'] })).value.error, 'invalid_field');
  assert.equal((await admin('/api/channels/connectors', 'POST', { ...baseSocket, app_id: 'cli_missing_org', owner_tenants: ['github.com:10', 'github.com:999'] })).value.error, 'organization_not_found');

  // Super admin creates a multi-org allowlist app (deduped & canonically sorted).
  const created = await admin('/api/channels/connectors', 'POST', {
    ...baseSocket, app_id: 'cli_multi_293', owner_tenants: ['github.com:20', 'github.com:10', 'github.com:20'],
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const multiId = created.value.connector_id;
  const rowOf = id => channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', id);
  const multiRow = await rowOf(multiId);
  assert.equal(multiRow.owner_tenants, '["github.com:10","github.com:20"]');
  assert.equal(multiRow.owner_tenant, 'github.com:10');

  // Visibility: org 10, org 20, dual and super admin see it; org 30 and plain do not.
  const visibleIds = async client => (await client('/api/channels/bindings')).value.applications.map(app => app.app_id);
  for (const client of [org10Admin.client, org20Admin.client, dualOrgAdmin.client, admin]) {
    assert.ok((await visibleIds(client)).includes('cli_multi_293'));
  }
  for (const client of [org30Admin.client, plain.client]) {
    assert.ok(!(await visibleIds(client)).includes('cli_multi_293'));
  }
  const bindingApp = (await org20Admin.client('/api/channels/bindings')).value.applications.find(app => app.id === multiId);
  assert.equal(bindingApp.organization, 'agent-test-zone、second-fixture');
  assert.deepEqual(bindingApp.organizations, ['agent-test-zone', 'second-fixture']);
  assert.equal(bindingApp.has_org_projects, true);

  // Management boundary: multi-org allowlist app is managed ONLY by super admin (not even an admin of both orgs).
  for (const client of [org10Admin.client, org20Admin.client, dualOrgAdmin.client]) {
    assert.ok(!(await client('/api/channels/connectors')).value.connectors.some(c => c.id === multiId));
    assert.equal((await client('/api/channels/connectors/' + multiId, 'PATCH', { enabled: false, expected_revision: 1 })).value.error, 'channel_application_forbidden');
    assert.equal((await client('/api/channels/connectors/' + multiId, 'DELETE', { expected_revision: 1 })).value.error, 'channel_application_forbidden');
  }
  const adminList = (await admin('/api/channels/connectors')).value.connectors.find(c => c.id === multiId);
  assert.equal(adminList.owner, null);
  assert.deepEqual(adminList.owner_tenants, ['github.com:10', 'github.com:20']);
  assert.deepEqual(adminList.owners, [{ id: 'github.com:10', name: 'agent-test-zone' }, { id: 'github.com:20', name: 'second-fixture' }]);
  assert.equal(adminList.organization_name, 'agent-test-zone、second-fixture');

  // Wrong-connector privacy boundary: multi-org app name is NOT disclosed when its code is sent to another bot.
  const issuedMulti = (await org10Admin.client('/api/channels/bindings/issue', 'POST', { connector_id: multiId })).value;
  const wrongSent = await post(h, f.id, envelope(issuedMulti.code, { sender: { sender_id: { open_id: 'ou_wrong_multi' } }, message: { chat_id: 'oc_wrong_multi' } }));
  assert.equal((await finished(h, wrongSent.value.operation_id)).error, 'binding_wrong_connector');
  const wrongNotice = await until(() => wire.sent.find(s => s.receive_id === 'oc_wrong_multi'));
  assert.ok(!JSON.stringify(wrongNotice.content).includes('cli_multi_293'));

  // Org 10 admin creates a single-org app; super admin adjusts it in-place across single -> multi -> platform -> single.
  const orgCreated = await org10Admin.client('/api/channels/connectors', 'POST', {
    ...baseSocket, app_id: 'cli_inplace_293', owner_tenant: 'github.com:10',
  });
  assert.equal(orgCreated.status, 201);
  const inplaceId = orgCreated.value.connector_id;
  assert.equal((await rowOf(inplaceId)).owner_tenants, '["github.com:10"]');

  // 1) single-org (10) -> multi-org (10, 20): revision increments, audit logged, org10Admin loses manage access, org20 gains visibility.
  const toMulti = await admin('/api/channels/connectors/' + inplaceId, 'PATCH', {
    owner_tenants: ['github.com:20', 'github.com:10'], expected_revision: 1,
  });
  assert.equal(toMulti.status, 200, JSON.stringify(toMulti.value));
  assert.equal(toMulti.value.revision, 2);
  assert.equal((await rowOf(inplaceId)).owner_tenants, '["github.com:10","github.com:20"]');
  assert.equal((await rowOf(inplaceId)).owner_tenant, 'github.com:10');
  assert.ok(await auditGet(h.store, "SELECT * FROM audit WHERE action='channel.connector.scope_updated' AND resource_id LIKE ?", inplaceId + ':%'));
  assert.equal((await org10Admin.client('/api/channels/connectors/' + inplaceId, 'PATCH', { enabled: false, expected_revision: 2 })).value.error, 'channel_application_forbidden');
  assert.ok((await visibleIds(org20Admin.client)).includes('cli_inplace_293'));
  assert.ok(!(await visibleIds(plain.client)).includes('cli_inplace_293'));

  // 2) multi-org (10, 20) -> platform-wide ([]): plain user gains visibility, owner_tenant cleared.
  const toPlatform = await admin('/api/channels/connectors/' + inplaceId, 'PATCH', {
    owner_tenants: [], expected_revision: 2,
  });
  assert.equal(toPlatform.status, 200);
  assert.equal(toPlatform.value.revision, 3);
  assert.equal((await rowOf(inplaceId)).owner_tenants, '[]');
  assert.equal((await rowOf(inplaceId)).owner_tenant, '');
  assert.ok((await visibleIds(plain.client)).includes('cli_inplace_293'));

  // 3) platform-wide -> single-org (10) via legacy owner_tenant param: plain & org20 lose visibility, org10Admin regains manage access.
  const backToSingle = await admin('/api/channels/connectors/' + inplaceId, 'PATCH', {
    owner_tenant: 'github.com:10', expected_revision: 3,
  });
  assert.equal(backToSingle.status, 200);
  assert.equal(backToSingle.value.revision, 4);
  assert.equal((await rowOf(inplaceId)).owner_tenants, '["github.com:10"]');
  assert.equal((await rowOf(inplaceId)).owner_tenant, 'github.com:10');
  assert.ok(!(await visibleIds(plain.client)).includes('cli_inplace_293'));
  assert.ok(!(await visibleIds(org20Admin.client)).includes('cli_inplace_293'));
  assert.equal((await org10Admin.client('/api/channels/connectors/' + inplaceId, 'PATCH', { enabled: false, expected_revision: 4 })).status, 200);
  assert.equal((await org10Admin.client('/api/channels/connectors/' + inplaceId, 'PATCH', { owner_tenants: [], expected_revision: 5 })).value.error, 'channel_application_forbidden');
  assert.equal((await admin('/api/channels/connectors/' + inplaceId, 'PATCH', { owner_tenants: ['github.com:999'], expected_revision: 5 })).value.error, 'organization_not_found');

  // Legacy backfill verification across restart: clear owner_tenants while keeping owner_tenant.
  await seed(h.store, "UPDATE channel_connectors SET owner_tenants='[]' WHERE id=?", inplaceId);
  await h.stop(); await h.start();
  assert.equal((await rowOf(inplaceId)).owner_tenant, 'github.com:10');
  assert.ok(!(await visibleIds(plain.client)).includes('cli_inplace_293'));
});
