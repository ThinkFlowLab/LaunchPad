import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { GitHubLogin } from '../../../../dist/identity/github-login.js';
import { Onboarding } from '../../../../dist/onboarding/service.js';
import { generateKeyPairSync } from 'node:crypto';
import { createSession } from '../../../../dist/identity/users.js';
import { authorize, listEffectiveScopes, resolveActor } from '../../../../dist/identity/authorization.js';
import { copyGet, auditGet } from '../../../fixtures/identity-copies.mjs';
import { seed } from '../../../fixtures/store.mjs';

const path = '/api/onboarding/github-login';
// A wizard configuration saved before the single entry, as an upgraded deployment still has it.
const legacyConfiguration = (h, origin, extra = {}) => h.store.settings.set('identity.github_login',
  h.store.secrets.seal({ enabled: false, client_id: '', client_secret: '', admin_origin: origin, account_id: null, ...extra }, 'identity.github_login'));
// fetch cannot set Host, and the Origin rules depend on it; these requests go through node:http with the client's session.
const hostRequest = (client, method, target, headers, data) => new Promise((resolve, reject) => {
  const req = request(new URL(client.harness.admin + target), { method, headers: { 'Content-Type': 'application/json', Cookie: client.cookie(), 'X-CSRF-Token': client.csrf(), ...headers } }, res => {
    let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(text || '{}') }));
  });
  req.on('error', reject); req.end(data === undefined ? undefined : JSON.stringify(data));
});
const verify = (h, origin) => h.store.settings.set('onboarding.public', { origin, checked_at: new Date().toISOString() });

test('writes stay possible from the deployment origin, the verified entry, a pre-migration console address and this machine', async t => {
  for (const publicOrigin of [undefined, 'https://deployment.invalid']) {
    const h = await harness(t, undefined, { publicOrigin }), { password } = await setup(h);
    const settings = (client, value, headers) => client('/api/settings', 'PATCH', { task_concurrency: value }, headers);
    // A browser on this machine can always log in and write, whichever origin the deployment names; the cookie stays usable over HTTP.
    const recovery = h.client(), login = await recovery('/api/auth/login', 'POST', { username: 'administrator', password }, { Origin: h.admin });
    assert.equal(login.status, 200); assert.ok(!login.headers.get('set-cookie').includes('; Secure'));
    assert.equal((await settings(recovery, 2, { Origin: h.admin })).status, 200);
    if (publicOrigin) assert.equal((await settings(recovery, 2, { Origin: publicOrigin })).status, 200);
    await legacyConfiguration(h, 'https://console.invalid');
    assert.equal((await settings(recovery, 3, { Origin: 'https://console.invalid' })).status, 200);
    await verify(h, 'https://bot.invalid');
    const entry = await h.client()('/api/auth/login', 'POST', { username: 'administrator', password }, { Origin: 'https://bot.invalid' });
    assert.equal(entry.status, 200); assert.match(entry.headers.get('set-cookie'), /; Secure/);
    assert.equal((await settings(recovery, 4, { Origin: 'https://bot.invalid' })).status, 200);
    assert.equal((await settings(recovery, 5, { Origin: 'https://other.invalid' })).value.error, 'origin_forbidden');
    // A deployment origin replaces the Host-derived one, so a rebound host name cannot write; a loopback Host always can.
    const rebound = await hostRequest(recovery, 'PATCH', '/api/settings', { Origin: 'http://rebound.invalid', Host: 'rebound.invalid' }, { task_concurrency: 6 });
    assert.equal(rebound.status, publicOrigin ? 403 : 200);
    assert.equal((await hostRequest(recovery, 'PATCH', '/api/settings', { Origin: 'http://localhost:9', Host: 'localhost:9' }, { task_concurrency: 7 })).status, 200);
  }
});

test('the login callback follows the single entry and points out a callback saved for another address', async t => {
  const h = await harness(t), { admin } = await setup(h), callback = origin => origin + '/auth/github/callback';
  const redirect = async () => new URL((await fetch(h.admin + '/auth/github/start', { redirect: 'manual' })).headers.get('location')).searchParams.get('redirect_uri');
  // Before a public address exists, the callback stays on the origin the configuration was saved from.
  const saved = (await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.fixture', client_secret: testPassword() })).value.github_login;
  assert.equal(saved.callback_url, callback(h.admin)); assert.equal(saved.origin_source, 'local'); assert.equal(saved.previous_callback_url, undefined);
  assert.equal(await redirect(), callback(h.admin));
  // Verifying the public address moves the live callback at once; the page names the old one until the configuration is saved again.
  await verify(h, 'https://bot.invalid');
  let view = (await admin('/api/onboarding')).value.github_login;
  assert.equal(view.callback_url, callback('https://bot.invalid')); assert.equal(view.origin_source, 'public_address');
  assert.equal(view.previous_callback_url, callback(h.admin)); assert.equal(await redirect(), callback('https://bot.invalid'));
  view = (await admin(path, 'PUT', { enabled: true })).value.github_login;
  assert.equal(view.previous_callback_url, undefined); assert.equal(view.callback_url, callback('https://bot.invalid'));
  // An upgraded configuration that named a separate console domain keeps its credentials and is told to update the App.
  await legacyConfiguration(h, 'https://console.invalid', { enabled: true, client_id: 'Ov23.fixture', client_secret: testPassword() });
  view = (await admin('/api/onboarding')).value.github_login;
  assert.equal(view.enabled, true); assert.equal(view.callback_url, callback('https://bot.invalid')); assert.equal(view.previous_callback_url, callback('https://console.invalid'));
  assert.equal(await redirect(), callback('https://bot.invalid'));
  assert.equal((await admin(path, 'PUT', { enabled: true, admin_origin: 'https://console.invalid' })).value.error, 'unknown_field');
});

test('a deployment BOT_PUBLIC_ORIGIN is the callback until the wizard verifies an address', async t => {
  const h = await harness(t, undefined, { publicOrigin: 'https://deployment.invalid' }), { admin } = await setup(h);
  let view = (await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.fixture', client_secret: testPassword() })).value.github_login;
  assert.equal(view.callback_url, 'https://deployment.invalid/auth/github/callback'); assert.equal(view.origin_source, 'deployment');
  await verify(h, 'https://bot.invalid'); view = (await admin('/api/onboarding')).value.github_login;
  assert.equal(view.callback_url, 'https://bot.invalid/auth/github/callback'); assert.equal(view.previous_callback_url, 'https://deployment.invalid/auth/github/callback');
});

test('super administrators configure login at runtime, preserve a write-only secret and retain configuration after restart', async t => {
  const h = await harness(t), { admin, password } = await setup(h), origin = h.admin, secret = testPassword();
  assert.equal((await admin('/api/auth/github/status')).value.enabled, false);
  const saved = await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.fixture', client_secret: secret });
  assert.equal(saved.status, 200); assert.equal(saved.value.github_login.secret_configured, true);
  assert.equal((await admin('/api/auth/github/status')).value.enabled, true);
  const first = await fetch(h.admin + '/auth/github/start', { redirect: 'manual' }); assert.equal(first.status, 303);
  const authorize = new URL(first.headers.get('location'));
  assert.equal(authorize.searchParams.get('client_id'), 'Ov23.fixture'); assert.equal(authorize.searchParams.get('redirect_uri'), origin + '/auth/github/callback');
  assert.ok(!JSON.stringify(saved.value).includes(secret)); assert.ok(!JSON.stringify((await admin('/api/onboarding')).value).includes(secret));
  const [stored] = await h.store.pg.sql`SELECT value FROM settings WHERE key='identity.github_login'`;
  assert.equal(stored.value, h.store.settings.get('identity.github_login'));
  assert.ok(!stored.value.includes(secret));
  assert.equal((await admin(path, 'PUT', { enabled: true, client_secret: '' })).value.github_login.secret_configured, true);
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'different-client' })).value.error, 'github_login_secret_required');
  assert.equal((await admin('/api/onboarding')).value.github_login.client_id, 'Ov23.fixture');
  assert.equal(h.store.secrets.open(h.store.settings.get('identity.github_login'), 'identity.github_login').client_secret, secret);
  assert.ok((await auditGet(h.store, "SELECT 1 FROM audit WHERE action='github_login.configured'")));
  await h.stop(); await h.start();
  assert.equal((await admin('/api/auth/github/status')).value.enabled, true);
  assert.equal((await admin('/api/onboarding')).value.github_login.callback_url, origin + '/auth/github/callback');
  assert.equal((await admin(path, 'PUT', { enabled: false, revoke_secret: true })).value.github_login.secret_configured, false);
  assert.equal((await admin('/api/auth/github/status')).value.enabled, false);
  assert.equal((await fetch(h.admin + '/auth/github/start')).status, 503);
  const recovery = h.client(); assert.equal((await recovery('/api/auth/login', 'POST', { username: 'administrator', password })).status, 200);
});

test('onboarding and OAuth secrets are restricted to platform super administrators with CSRF and origin checks', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const password = testPassword(); await admin('/api/users', 'POST', { username: 'tenant-admin', password, organization_ids: ['10'] });
  const member = h.client(); await member('/api/auth/login', 'POST', { username: 'tenant-admin', password });
  const config = { enabled: true, client_id: 'fixture', client_secret: testPassword() };
  assert.equal((await h.client()('/api/onboarding')).status, 401);
  assert.equal((await member('/api/onboarding')).status, 403);
  assert.equal((await member(path, 'PUT', config)).status, 403);
  assert.equal((await admin(path, 'PUT', config, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await admin(path, 'PUT', config, { Origin: 'https://other.invalid' })).status, 403);
  // The callback address comes from the single entry; a separate console address is no longer accepted.
  assert.equal((await admin(path, 'PUT', { ...config, admin_origin: 'https://admin.invalid' })).value.error, 'unknown_field');
  // Enabling needs an HTTPS or loopback callback: a plain HTTP console on another host cannot enable GitHub login.
  assert.equal((await hostRequest(admin, 'PUT', path, { Origin: 'http://lan.invalid', Host: 'lan.invalid' }, config)).value.error, 'github_login_https_required');
  assert.equal((await admin(path, 'PUT', { ...config, enabled: 'true' })).status, 400);
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'fixture' })).value.error, 'github_login_secret_required');
  assert.equal((await admin(path, 'PUT', { ...config, secret_file: '/private' })).status, 400);
  assert.equal(h.store.settings.get('identity.github_login'), undefined);
});

test('deployment configuration remains usable and explicit disable does not reactivate it on restart', async t => {
  const h = await harness(t, undefined, { githubOAuth: { clientId: 'deployment', clientSecret: testPassword(), redirectUri: 'http://127.0.0.1/auth/github/callback' } });
  const { admin } = await setup(h); assert.equal((await admin('/api/auth/github/status')).value.enabled, true);
  assert.equal((await admin('/api/onboarding')).value.github_login.source, 'deployment');
  assert.equal((await admin(path, 'PUT', { enabled: false })).status, 200);
  await h.stop(); await h.start(); assert.equal((await admin('/api/auth/github/status')).value.enabled, false);
  const login = new GitHubLogin(h.store, { environment: () => { throw new Error('unused deployment secret must not be read'); } });
  assert.equal(login.identity, undefined);
});

test('reconfiguration invalidates outstanding and in-flight OAuth callbacks without creating an identity', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  const config = { enabled: true, client_id: 'fixture-client', client_secret: 'fixture-secret' };
  assert.equal((await admin(path, 'PUT', config)).status, 200);
  const identity = f.githubLogin.identity, begun = new URL((await identity.begin('browser', 'login')).url);
  const authorized = await fetch(begun, { redirect: 'manual' }), callback = new URL(authorized.headers.get('location'));
  let entered, release; const waiting = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  f.state.exchangeGate = async () => { entered(); await gate; };
  const completing = identity.callback('browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
  await waiting;
  assert.equal((await admin(path, 'PUT', { ...config, client_secret: 'rotated-fixture' })).status, 200);
  release(); await assert.rejects(completing, /github_login_configuration_changed/);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM external_identities').n, 0);
  await assert.rejects(identity.callback('browser', callback.searchParams.get('state'), callback.searchParams.get('code')), /invalid_oauth_state/);
});

test('repository App credentials never populate login; switching or clearing OAuth leaves the repository App untouched', async t => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), appSecret = testPassword();
  let onboarding;
  const h = await harness(t, undefined, store => ({ onboarding: onboarding = new Onboarding(store, { fetcher: async () => new Response(JSON.stringify({
    id: 123, slug: 'new-app', pem, webhook_secret: testPassword(), client_id: 'Iv1.new-app', client_secret: appSecret,
  })) }) }));
  const { admin } = await setup(h); await onboarding.save('public', { origin: 'https://hooks.invalid' });
  const manifest = await admin('/api/onboarding/manifest', 'POST', { organization: 'fixture', name: 'new-app' });
  await onboarding.callback('manifest-code', new URL(manifest.value.create_url).searchParams.get('state'));
  const before = (await admin('/api/onboarding')).value.github_login;
  assert.equal(before.client_id, ''); assert.equal(before.secret_configured, false); assert.equal(before.enabled, false);
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Iv1.new-app', client_secret: appSecret })).value.error, 'github_login_oauth_app_required');
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.login' })).value.error, 'github_login_secret_required');
  const secret = testPassword();
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.login', client_secret: secret })).status, 200);
  const active = async () => new URL((await fetch(h.admin + '/auth/github/start', { redirect: 'manual' })).headers.get('location'));
  assert.equal((await active()).searchParams.get('client_id'), 'Ov23.login');
  assert.equal((await active()).searchParams.get('scope'), '');
  await onboarding.save('app', { account_id: 'another-app', app_id: '456', slug: 'another-app' });
  assert.equal((await admin('/api/onboarding')).value.github_login.client_id, 'Ov23.login');
  assert.equal((await admin('/api/onboarding')).value.github_login.enabled, true);
  await admin(path, 'PUT', { enabled: false, revoke_secret: true });
  const row = copyGet(h.store, "SELECT id,credentials FROM accounts WHERE app_id='123'");
  const credentials = h.store.secrets.open(row.credentials, 'account:' + row.id);
  assert.equal(credentials.oauth_client_secret, appSecret); assert.equal(credentials.private_key, pem);
  assert.equal((await admin('/api/onboarding')).value.github_login.secret_configured, false);
  assert.ok(!JSON.stringify((await admin('/api/onboarding')).value).includes(secret));
});

test('legacy App login stays active until an administrator replaces it; saved login is independent of App selection', async t => {
  const h = await harness(t), { admin } = await setup(h);
  await legacyConfiguration(h, h.admin, { enabled: true, client_id: 'Iv1.legacy', client_secret: testPassword(), account_id: 'legacy-app' });
  const view = (await admin('/api/onboarding')).value.github_login;
  assert.equal(view.migration_required, true); assert.equal(view.application_type, 'github_app');
  const started = await fetch(h.admin + '/auth/github/start', { redirect: 'manual' });
  assert.equal(new URL(started.headers.get('location')).searchParams.get('client_id'), 'Iv1.legacy');
  assert.equal((await admin(path, 'PUT', { enabled: true })).value.error, 'github_app_not_found');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', client_id: 'Iv1.legacy', client_secret: testPassword() })).value.error, 'github_login_oauth_app_required');
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.new-login' })).value.error, 'github_login_secret_required');
  const saved = await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.new-login', client_secret: testPassword() });
  assert.equal(saved.status, 200); assert.equal(saved.value.github_login.migration_required, false);
  assert.equal(saved.value.github_login.application_type, 'oauth_app'); assert.equal(saved.value.github_login.account_id, null);
});

test('disabling login while the sign-in permission check runs leaves no session or derived authority behind', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  await admin(path, 'PUT', { enabled: true, client_id: 'fixture-client', client_secret: 'fixture-secret' });
  const identity = f.githubLogin.identity, begun = new URL((await identity.begin('browser', 'login')).url);
  const response = await fetch(begun, { redirect: 'manual' }), callback = new URL(response.headers.get('location'));
  let entered, release; const waiting = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  f.state.apiGate = async path => { if (path === '/app/installations/77') { entered(); await gate; } };
  // Signing in does not wait for the permission check (#708); the check still in flight cannot restore anything.
  const completing = await identity.callback('browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
  await waiting;
  assert.equal((await admin(path, 'PUT', { enabled: false })).status, 200);
  release(); await completing.verification;
  const identityRow = copyGet(h.store, 'SELECT * FROM external_identities');
  assert.equal(identityRow.credentials, null);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM sessions WHERE identity_id=?', identityRow.id).n, 0);
  assert.equal(listEffectiveScopes(h.store, identityRow.principal_id).some(g => g.state === 'active'), false);
});

test('disabling login ends GitHub sessions and derived authority while retaining local sessions and explicit delegation', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  await admin(path, 'PUT', { enabled: true, client_id: 'fixture-client', client_secret: 'fixture-secret' });
  const identity = f.githubLogin.identity, begun = new URL((await identity.begin('browser', 'login')).url);
  const response = await fetch(begun, { redirect: 'manual' }), callback = new URL(response.headers.get('location'));
  const result = await identity.callback('browser', callback.searchParams.get('state'), callback.searchParams.get('code')); await result.verification;
  const externalSession = await createSession(h.store, result.principal_id, result.identity_id), localSession = await createSession(h.store, result.principal_id);
  assert.equal((await admin('/api/project-admin-assignments', 'PUT', { user_id: result.principal_id, repository_ids: ['101'] })).status, 200);
  const before = resolveActor(h.store, externalSession.token);
  authorize(before, 'config.write', { project_id: '101' });
  assert.equal((await admin(path, 'PUT', { enabled: false })).status, 200);
  // The GitHub session itself ended; a console actor is judged by its session and current grants, not a revision (#521).
  assert.throws(() => authorize(before, 'config.write', { project_id: '101' }), /login_required/);
  assert.throws(() => resolveActor(h.store, externalSession.token), /login_required/);
  assert.equal(copyGet(h.store, 'SELECT credentials FROM external_identities WHERE id=?', result.identity_id).credentials, null);
  const scopes = listEffectiveScopes(h.store, result.principal_id).filter(g => g.state === 'active');
  assert.equal(scopes.some(g => g.source === 'github_derived'), false);
  assert.equal(scopes.some(g => g.source === 'explicit_delegation'), true);
  authorize(resolveActor(h.store, localSession.token), 'config.write', { project_id: '101' });
  assert.equal((await admin('/api/onboarding')).status, 200);
});


test('migrating legacy App login clears old tokens and GitHub sessions but preserves identity ownership on the next OAuth login', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  await legacyConfiguration(h, h.admin, { enabled: true, client_id: 'Iv1.legacy', client_secret: 'legacy-secret', account_id: f.a.id });
  const complete = async () => {
    const identity = f.githubLogin.identity, begun = new URL((await identity.begin('migration-browser', 'login')).url);
    const response = await fetch(begun, { redirect: 'manual' }), callback = new URL(response.headers.get('location'));
    const result = await identity.callback('migration-browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
    await result.verification; return result;
  };
  const first = await complete(), external = await createSession(h.store, first.principal_id, first.identity_id), local = await createSession(h.store, first.principal_id);
  authorize(resolveActor(h.store, external.token), 'config.write', { project_id: '101' });
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.login', client_secret: 'new-secret' })).status, 200);
  assert.equal(copyGet(h.store, 'SELECT credentials FROM external_identities WHERE id=?', first.identity_id).credentials, null);
  assert.throws(() => resolveActor(h.store, external.token), /login_required/);
  assert.equal(resolveActor(h.store, local.token).principal_id, first.principal_id);
  const second = await complete(); assert.equal(second.principal_id, first.principal_id); assert.equal(second.identity_id, first.identity_id);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM external_identities').n, 1);
});

test('working GitHub App login reuses manifest OAuth credentials, enforces platform-shared scope, and leaves account credentials untouched', async t => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const appSecret = testPassword();
  let onboarding;
  const h = await harness(t, undefined, store => ({
    onboarding: onboarding = new Onboarding(store, {
      fetcher: async () => new Response(JSON.stringify({
        id: 123,
        slug: 'shared-app',
        name: 'Shared App',
        owner: { login: 'fixture-org', type: 'Organization' },
        html_url: 'https://github.com/apps/shared-app',
        pem,
        webhook_secret: testPassword(),
        client_id: 'Iv1.shared-app',
        client_secret: appSecret,
      })),
    }),
  }));
  const { admin } = await setup(h);
  await onboarding.save('public', { origin: 'https://bot.invalid' });
  const manifest = await admin('/api/onboarding/manifest', 'POST', { organization: 'fixture-org', name: 'Shared App' });
  const callbackRes = await onboarding.callback('manifest-code', new URL(manifest.value.create_url).searchParams.get('state'));
  const sharedAccountId = callbackRes.account_id;

  // Register a manual platform-shared GitHub App (no oauth_client_id / oauth_client_secret), a bot_account, and an org-scoped GitHub App.
  const manualApp = await account(admin, { name: 'Manual App', type: 'github_app', app_id: '456', token: undefined, private_key: pem });
  const patAccount = await account(admin, { name: 'PAT Bot', type: 'bot_account' });
  const orgAppId = 'org-scoped-app';
  await seed(h.store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at,scope_owner_id) VALUES(?,?,'github_app','789',?,?,'10')",
    orgAppId, 'Org Only App', h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.org-only', oauth_client_secret: testPassword() }, `account:${orgAppId}`), new Date().toISOString(),
  );

  // Onboarding view lists only platform-shared GitHub Apps (never org-scoped or PAT accounts) and never leaks secrets.
  const initialView = (await admin('/api/onboarding')).value.github_login;
  assert.deepEqual(initialView.available_apps.map(a => a.id), [sharedAccountId, manualApp.id]);
  const sharedCandidate = initialView.available_apps.find(a => a.id === sharedAccountId);
  assert.equal(sharedCandidate.oauth_client_id, 'Iv1.shared-app');
  assert.equal(sharedCandidate.oauth_secret_configured, true);
  assert.equal(sharedCandidate.settings_url, 'https://github.com/organizations/fixture-org/settings/apps/shared-app');
  assert.ok(!JSON.stringify(initialView).includes(appSecret));

  // Boundary rejections: org-scoped app, PAT account, missing account, invalid oauth_app + account_id combo, mismatched client_id.
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: orgAppId })).status, 409);
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: orgAppId })).value.error, 'org_scoped_app_not_allowed');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: patAccount.id })).status, 404);
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: 'nonexistent' })).value.error, 'github_app_not_found');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app' })).value.error, 'github_login_account_required');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', account_id: sharedAccountId, client_id: 'Ov23.x', client_secret: testPassword() })).value.error, 'invalid_github_login_configuration');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: sharedAccountId, client_id: 'Iv1.wrong' })).value.error, 'github_login_client_id_mismatch');

  // Enable login with manifest-created platform-shared GitHub App without supplying client_id or client_secret.
  const credentialsBefore = copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', sharedAccountId).credentials;
  const enabledRes = await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: sharedAccountId });
  assert.equal(enabledRes.status, 200);
  const login = enabledRes.value.github_login;
  assert.equal(login.enabled, true);
  assert.equal(login.application_type, 'github_app');
  assert.equal(login.account_id, sharedAccountId);
  assert.equal(login.account.name, 'Shared App');
  assert.equal(login.client_id, 'Iv1.shared-app');
  assert.equal(login.secret_configured, true);
  assert.equal(login.migration_required, false);
  assert.equal(login.legacy_unlinked, false);
  assert.ok(!JSON.stringify(enabledRes.value).includes(appSecret));
  assert.equal(copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', sharedAccountId).credentials, credentialsBefore);

  const started = await fetch(h.admin + '/auth/github/start', { redirect: 'manual' });
  assert.equal(started.status, 303);
  assert.equal(new URL(started.headers.get('location')).searchParams.get('client_id'), 'Iv1.shared-app');

  // Persists across restart.
  await h.stop();
  await h.start();
  const afterRestart = (await admin('/api/onboarding')).value.github_login;
  assert.equal(afterRestart.enabled, true);
  assert.equal(afterRestart.application_type, 'github_app');
  assert.equal(afterRestart.account_id, sharedAccountId);

  // Revoking login secret disables login, leaves accounts.credentials intact, and refuses bare re-enable without a new secret.
  const revokedRes = await admin(path, 'PUT', { enabled: false, application_type: 'github_app', account_id: sharedAccountId, revoke_secret: true });
  assert.equal(revokedRes.status, 200);
  assert.equal(revokedRes.value.github_login.secret_configured, false);
  assert.equal(copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', sharedAccountId).credentials, credentialsBefore);
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: sharedAccountId })).value.error, 'github_login_secret_required');

  // Manual GitHub App requires admin-supplied Client ID & secret, rejects Ov... or another App's Client ID, and never touches private_key.
  const manualCredBefore = copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', manualApp.id).credentials;
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: manualApp.id })).value.error, 'github_client_id_required');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: manualApp.id, client_id: 'Ov23.wrong', client_secret: testPassword() })).value.error, 'github_login_github_app_client_id_invalid');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: manualApp.id, client_id: 'Iv1.shared-app', client_secret: testPassword() })).value.error, 'github_login_client_id_mismatch');
  const manualSecret = testPassword();
  const manualRes = await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: manualApp.id, client_id: 'Iv1.manual-app', client_secret: manualSecret });
  assert.equal(manualRes.status, 200);
  assert.equal(manualRes.value.github_login.account_id, manualApp.id);
  assert.equal(manualRes.value.github_login.client_id, 'Iv1.manual-app');
  assert.equal(copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', manualApp.id).credentials, manualCredBefore);
});

test('switching between OAuth App and working GitHub Apps invalidates GitHub sessions, preserves identity ownership, and supports GitHub App token refresh', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  // Seed OAuth credentials on f.a (App A) and create a second platform-shared App B.
  const appASecrets = h.store.secrets.open(copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', f.a.id).credentials, `account:${f.a.id}`);
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ ...appASecrets, oauth_client_id: 'Iv1.app-a', oauth_client_secret: 'secret-a' }, `account:${f.a.id}`), f.a.id);
  const appB = await account(admin, { name: 'App B', type: 'github_app', app_id: '999', token: undefined, private_key: pem });
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.app-b', oauth_client_secret: 'secret-b' }, `account:${appB.id}`), appB.id);

  const complete = async () => {
    const identity = f.githubLogin.identity;
    const begun = new URL((await identity.begin('switch-browser', 'login')).url);
    const response = await fetch(begun, { redirect: 'manual' });
    const callback = new URL(response.headers.get('location'));
    const result = await identity.callback('switch-browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
    await result.verification;
    return result;
  };

  // 1. Start in independent OAuth App mode.
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', client_id: 'Ov23.login', client_secret: 'oauth-secret' })).status, 200);
  const first = await complete();
  const s1 = await createSession(h.store, first.principal_id, first.identity_id);
  const local = await createSession(h.store, first.principal_id);
  authorize(resolveActor(h.store, s1.token), 'config.write', { project_id: '101' });

  // 2. Switch to working GitHub App A -> old GitHub session & tokens cleared, local session preserved.
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: f.a.id })).status, 200);
  assert.equal(copyGet(h.store, 'SELECT credentials FROM external_identities WHERE id=?', first.identity_id).credentials, null);
  assert.throws(() => resolveActor(h.store, s1.token), /login_required/);
  assert.equal(resolveActor(h.store, local.token).principal_id, first.principal_id);

  // Re-sign in under GitHub App A (also verify GitHub App accepts non-empty/missing scope behavior and refreshes expiring token).
  f.state.scope = 'ignored-or-empty';
  const second = await complete();
  assert.equal(second.principal_id, first.principal_id);
  assert.equal(second.identity_id, first.identity_id);
  // Expire access token to test GitHub App user access token refresh flow.
  await seed(h.store, 'UPDATE external_identities SET expires_at=? WHERE id=?', Date.now() - 1000, second.identity_id);
  const refreshedBefore = f.state.refreshed;
  await f.githubLogin.identity.reverify(second.principal_id);
  assert.equal(f.state.refreshed, refreshedBefore + 1);
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', second.identity_id).status, 'active');

  // 3. Switch to working GitHub App B -> sessions invalidated again, next login preserves numeric identity.
  // Also verify non-expiring GitHub App user access tokens (no scope field, expires_in: null) do not expire immediately.
  const s2 = await createSession(h.store, second.principal_id, second.identity_id);
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: appB.id })).status, 200);
  assert.throws(() => resolveActor(h.store, s2.token), /login_required/);
  f.state.tokenResponse = id => ({ access_token: 'fixture-user-' + id, expires_in: null });
  const third = await complete();
  f.state.tokenResponse = null;
  assert.equal(third.principal_id, first.principal_id);
  assert.equal(third.identity_id, first.identity_id);
  assert.equal(copyGet(h.store, 'SELECT expires_at FROM external_identities WHERE id=?', third.identity_id).expires_at, null);
  await f.githubLogin.identity.reverify(third.principal_id);
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', third.identity_id).status, 'active');

  // 4. Switch back to independent OAuth App -> refuses reusing App B's secret, accepts new OAuth secret, preserves identity.
  f.state.scope = '';
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', client_id: 'Ov23.back' })).value.error, 'github_login_secret_required');
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', client_id: 'Ov23.back', client_secret: 'oauth-back' })).status, 200);
  const fourth = await complete();
  assert.equal(fourth.principal_id, first.principal_id);
  assert.equal(fourth.identity_id, first.identity_id);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM external_identities').n, 1);
});

test('active login GitHub App blocks deletion, fails closed on credential revocation, and isolates github_app_authorization.revoked webhooks', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const appA = await account(admin, { name: 'Login App A', type: 'github_app', app_id: '301', token: undefined, private_key: pem });
  const appB = await account(admin, { name: 'Other App B', type: 'github_app', app_id: '302', token: undefined, private_key: pem });
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.login-a', oauth_client_secret: 'sec-a' }, `account:${appA.id}`), appA.id);
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.other-b', oauth_client_secret: 'sec-b' }, `account:${appB.id}`), appB.id);

  const complete = async () => {
    const identity = f.githubLogin.identity;
    const begun = new URL((await identity.begin('guard-browser', 'login')).url);
    const response = await fetch(begun, { redirect: 'manual' });
    const callback = new URL(response.headers.get('location'));
    const result = await identity.callback('guard-browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
    await result.verification;
    return result;
  };

  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: appA.id })).status, 200);
  assert.equal((await admin(`/api/accounts/${appA.id}`)).value.account.used_for_github_login, true);
  assert.equal((await admin(`/api/accounts/${appB.id}`)).value.account.used_for_github_login, false);

  // Deletion of the active login App is refused with 409 account_used_for_github_login.
  const blockedDelete = await admin(`/api/accounts/${appA.id}`, 'DELETE', { confirm: true });
  assert.deepEqual([blockedDelete.status, blockedDelete.value.error], [409, 'account_used_for_github_login']);

  // Sign in under App A; webhook from unrelated App B must NOT revoke the user's session.
  const signedIn = await complete();
  const extSession = await createSession(h.store, signedIn.principal_id, signedIn.identity_id);
  assert.equal((await h.hook(appB.path, appB.secret, 'revoke-from-b', { action: 'revoked', sender: { id: 42 } }, { 'X-GitHub-Event': 'github_app_authorization' })).status, 200);
  assert.equal(resolveActor(h.store, extSession.token).principal_id, signedIn.principal_id);
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', signedIn.identity_id).status, 'active');

  // Webhook from the active login App A DOES revoke the user's identity & session immediately.
  assert.equal((await h.hook(appA.path, appA.secret, 'revoke-from-a', { action: 'revoked', sender: { id: 42 } }, { 'X-GitHub-Event': 'github_app_authorization' })).status, 200);
  assert.throws(() => resolveActor(h.store, extSession.token), /login_required/);
  assert.equal(copyGet(h.store, 'SELECT status FROM external_identities WHERE id=?', signedIn.identity_id).status, 'revoked');

  // In independent OAuth App mode, a GitHub App's github_app_authorization.revoked webhook does NOT revoke OAuth App sessions.
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'oauth_app', client_id: 'Ov23.isolated', client_secret: 'sec-oauth' })).status, 200);
  const oauthSignIn = await complete();
  const oauthSession = await createSession(h.store, oauthSignIn.principal_id, oauthSignIn.identity_id);
  assert.equal((await h.hook(appA.path, appA.secret, 'revoke-while-oauth', { action: 'revoked', sender: { id: 42 } }, { 'X-GitHub-Event': 'github_app_authorization' })).status, 200);
  assert.equal(resolveActor(h.store, oauthSession.token).principal_id, oauthSignIn.principal_id);

  // Switch back to App A, sign in, then revoke App A's account credentials -> fail-closed disables login & terminates GitHub session.
  assert.equal((await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: appA.id })).status, 200);
  const beforeRevoke = await complete();
  const activeSession = await createSession(h.store, beforeRevoke.principal_id, beforeRevoke.identity_id);
  assert.equal((await admin(`/api/accounts/${appA.id}/credentials/revoke`, 'POST', {})).status, 201);
  assert.equal((await admin('/api/auth/github/status')).value.enabled, false);
  const afterRevokeView = (await admin('/api/onboarding')).value.github_login;
  assert.equal(afterRevokeView.enabled, false);
  assert.equal(afterRevokeView.secret_configured, false);
  assert.throws(() => resolveActor(h.store, activeSession.token), /login_required/);
  // Re-enabling a credential-revoked App is refused with 409 github_credentials_missing.
  assert.deepEqual(
    [
      (await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: appA.id, client_id: 'Iv1.login-a', client_secret: 'new' })).status,
      (await admin(path, 'PUT', { enabled: true, application_type: 'github_app', account_id: appA.id, client_id: 'Iv1.login-a', client_secret: 'new' })).value.error,
    ],
    [409, 'github_credentials_missing'],
  );

  // Now that login is disabled, deleting App A succeeds and clears the stale account_id reference.
  assert.equal((await admin(`/api/accounts/${appA.id}`, 'DELETE', { confirm: true })).status, 200);
  assert.equal((await admin('/api/onboarding')).value.github_login.account_id, null);
});

// Registered login-only OAuth Apps (identity.github_login_oauth_apps): the login names one, switching never loses the others.
const oauthApps = '/api/onboarding/github-login/oauth-apps';
const openSetting = (h, key) => h.store.secrets.open(h.store.settings.get(key), key);

test('registered OAuth Apps keep their credentials across switches, so the login chooses a former App again without its secret', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const appSecrets = h.store.secrets.open(copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?', f.a.id).credentials, `account:${f.a.id}`);
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ ...appSecrets, private_key: pem, oauth_client_id: 'Iv1.work-app', oauth_client_secret: 'work-secret' }, `account:${f.a.id}`), f.a.id);
  const secretA = testPassword(), secretB = testPassword();
  const active = async () => new URL((await fetch(h.admin + '/auth/github/start', { redirect: 'manual' })).headers.get('location')).searchParams.get('client_id');
  const signIn = async () => {
    const identity = f.githubLogin.identity, begun = new URL((await identity.begin('apps-browser', 'login')).url);
    const callback = new URL((await fetch(begun, { redirect: 'manual' })).headers.get('location'));
    const result = await identity.callback('apps-browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
    await result.verification;
    return { ...await createSession(h.store, result.principal_id, result.identity_id), principal_id: result.principal_id };
  };

  // Registering does not change the login; choosing is a separate save.
  const addedA = await admin(oauthApps, 'POST', { name: 'Login A', client_id: 'Ov23.a', client_secret: secretA });
  assert.equal(addedA.status, 201);
  const idA = addedA.value.oauth_app_id;
  assert.deepEqual(addedA.value.github_login.oauth_apps.map(app => [app.id, app.name, app.client_id, app.secret_configured, app.selected]), [[idA, 'Login A', 'Ov23.a', true, false]]);
  assert.equal(addedA.value.github_login.oauth_apps[0].created_by_name, 'administrator');
  assert.equal(addedA.value.github_login.enabled, false);
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: idA })).value.github_login.oauth_app_id, idA);
  assert.equal(await active(), 'Ov23.a');
  const sessionA = await signIn();

  // B joins the list and becomes the login: the GitHub sessions made under A end, A stays registered with its secret.
  const idB = (await admin(oauthApps, 'POST', { name: 'Login B', client_id: 'Ov23.b', client_secret: secretB })).value.oauth_app_id;
  const onB = (await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: idB })).value.github_login;
  assert.equal(onB.oauth_app_id, idB); assert.equal(await active(), 'Ov23.b');
  assert.throws(() => resolveActor(h.store, sessionA.token), /login_required/);
  assert.deepEqual(onB.oauth_apps.map(app => [app.client_id, app.secret_configured, app.selected]), [['Ov23.a', true, false], ['Ov23.b', true, true]]);

  // The working GitHub App, then A again: no secret pasted, A's own secret signs in.
  assert.equal((await admin(path, 'PUT', { application_type: 'github_app', enabled: true, account_id: f.a.id })).status, 200);
  assert.equal(await active(), 'Iv1.work-app');
  assert.equal((await admin('/api/onboarding')).value.github_login.oauth_app_id, null);
  const back = await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: idA });
  assert.equal(back.status, 200); assert.equal(back.value.github_login.oauth_app_id, idA); assert.equal(await active(), 'Ov23.a');
  assert.equal(openSetting(h, 'identity.github_login').client_secret, secretA);
  const again = await signIn();
  // Saving the App already in use keeps its GitHub sessions, as saving the same Client ID always has.
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: idA })).status, 200);
  assert.equal(resolveActor(h.store, again.token).principal_id, again.principal_id);

  // A new secret for the App in use re-keys the login and keeps its sessions; renaming touches the list only.
  const rotated = testPassword(), before = h.store.settings.get('identity.github_login');
  const renamed = (await admin(oauthApps + '/' + idA, 'PATCH', { name: 'Login A (renamed)' })).value.github_login;
  assert.equal(renamed.oauth_apps.find(app => app.id === idA).name, 'Login A (renamed)');
  assert.equal(h.store.settings.get('identity.github_login'), before);
  assert.equal((await admin(oauthApps + '/' + idA, 'PATCH', { client_secret: rotated })).status, 200);
  assert.equal(openSetting(h, 'identity.github_login').client_secret, rotated);
  assert.equal(openSetting(h, 'identity.github_login').client_id, 'Ov23.a');
  assert.equal(resolveActor(h.store, again.token).principal_id, again.principal_id);
  // A new secret for an App the login does not use leaves the login alone.
  const unrelated = h.store.settings.get('identity.github_login');
  assert.equal((await admin(oauthApps + '/' + idB, 'PATCH', { client_secret: testPassword() })).status, 200);
  assert.equal(h.store.settings.get('identity.github_login'), unrelated);

  // Neither response nor stored list shows a secret.
  const view = JSON.stringify((await admin('/api/onboarding')).value);
  for (const secret of [secretA, secretB, rotated, 'work-secret']) assert.ok(!view.includes(secret));
  const [list] = await h.store.pg.sql`SELECT value FROM settings WHERE key='identity.github_login_oauth_apps'`;
  assert.ok(!list.value.includes(secretB) && !list.value.includes(rotated));
  assert.ok(await auditGet(h.store, "SELECT 1 FROM audit WHERE action='github_login.oauth_app_added'"));
  assert.ok(await auditGet(h.store, "SELECT 1 FROM audit WHERE action='github_login.oauth_app_updated'"));
});

test('the OAuth App list validates entries, is super-administrator only, and keeps the App in use from deletion', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const work = await account(admin, { name: 'Work App', type: 'github_app', app_id: '555', token: undefined, private_key: pem });
  await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
    h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Ov23.recorded-by-app', oauth_client_secret: testPassword() }, `account:${work.id}`), work.id);
  const add = body => admin(oauthApps, 'POST', { name: 'Login', client_id: 'Ov23.login', client_secret: testPassword(), ...body });
  assert.equal((await add({ name: ' ' })).value.error, 'invalid_github_login_oauth_app_name');
  assert.equal((await add({ name: 'x'.repeat(101) })).value.error, 'invalid_github_login_oauth_app_name');
  assert.equal((await add({ client_id: 'Iv1.repository-app' })).value.error, 'github_login_oauth_app_required');
  assert.equal((await add({ client_id: 'Ov23.recorded-by-app' })).value.error, 'github_login_oauth_app_required');
  assert.equal((await add({ client_id: 'not a client id' })).value.error, 'invalid_github_client_id');
  assert.equal((await add({ client_id: '' })).value.error, 'github_client_id_required');
  assert.equal((await add({ client_secret: '' })).value.error, 'github_login_secret_required');
  assert.equal((await add({ scope: 'repo' })).value.error, 'unknown_field');
  assert.equal(h.store.settings.get('identity.github_login_oauth_apps'), undefined);
  const id = (await add({})).value.oauth_app_id;
  assert.equal((await add({ name: 'Same App' })).status, 409);
  assert.equal((await add({ name: 'Same App' })).value.error, 'github_login_oauth_app_exists');

  // Platform super administrators only, with the console's CSRF check.
  const password = testPassword(); await admin('/api/users', 'POST', { username: 'tenant-admin', password, organization_ids: ['10'] });
  const member = h.client(); await member('/api/auth/login', 'POST', { username: 'tenant-admin', password });
  assert.equal((await member(oauthApps, 'POST', { name: 'Other', client_id: 'Ov23.other', client_secret: testPassword() })).status, 403);
  assert.equal((await member(oauthApps + '/' + id, 'PATCH', { name: 'Taken over' })).status, 403);
  assert.equal((await member(oauthApps + '/' + id, 'DELETE', {})).status, 403);
  assert.equal((await admin(oauthApps + '/' + id, 'DELETE', {}, { 'X-CSRF-Token': '' })).status, 403);

  // Choosing: an unknown App, a Client ID that is not the App's, and an OAuth App in GitHub App mode are refused.
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: 'abc123' })).value.error, 'github_login_oauth_app_not_found');
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: id, client_id: 'Ov23.other' })).value.error, 'github_login_client_id_mismatch');
  assert.equal((await admin(path, 'PUT', { application_type: 'github_app', enabled: true, oauth_app_id: id })).value.error, 'invalid_github_login_configuration');
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true })).value.error, 'github_client_id_required');
  assert.equal((await admin(oauthApps + '/' + id, 'PATCH', {})).value.error, 'invalid_github_login_oauth_app');
  assert.equal((await admin(oauthApps + '/abc123', 'PATCH', { name: 'Gone' })).value.error, 'github_login_oauth_app_not_found');

  // The App an enabled login uses cannot be deleted; once the login is disabled it can, and the login forgets its credentials.
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: id })).status, 200);
  assert.equal((await admin(oauthApps + '/' + id, 'DELETE', {})).status, 409);
  assert.equal((await admin(oauthApps + '/' + id, 'DELETE', {})).value.error, 'github_login_oauth_app_in_use');
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: false, oauth_app_id: id })).status, 200);
  const deleted = (await admin(oauthApps + '/' + id, 'DELETE', {})).value.github_login;
  assert.deepEqual(deleted.oauth_apps, []); assert.equal(deleted.oauth_app_id, null);
  assert.equal(deleted.client_id, ''); assert.equal(deleted.secret_configured, false);
  assert.equal(openSetting(h, 'identity.github_login').client_secret, '');
  assert.ok(await auditGet(h.store, "SELECT 1 FROM audit WHERE action='github_login.oauth_app_deleted'"));

  // Clearing the login secret clears the chosen App's too; a new secret for the App makes it usable again.
  const key = testPassword(), next = (await add({ client_id: 'Ov23.next' })).value.oauth_app_id;
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: next })).status, 200);
  const revoked = (await admin(path, 'PUT', { application_type: 'oauth_app', enabled: false, oauth_app_id: next, revoke_secret: true })).value.github_login;
  assert.equal(revoked.oauth_apps[0].secret_configured, false);
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: next })).value.error, 'github_login_secret_required');
  assert.equal((await admin(oauthApps + '/' + next, 'PATCH', { client_secret: key })).status, 200);
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: next })).status, 200);
  assert.equal(openSetting(h, 'identity.github_login').client_secret, key);
});

test('a login OAuth App saved before the list existed joins it on upgrade, and its sign-ins and sessions go on', async t => {
  const f = await identityFixture(t, { wizardOnly: true }), { h, admin } = f, secret = testPassword();
  // The configuration an upgraded deployment has: no list, the OAuth App only in the login configuration.
  await legacyConfiguration(h, h.admin, { enabled: true, client_id: 'Ov23.legacy', client_secret: secret, application_type: 'oauth_app' });
  const identity = f.githubLogin.identity, begun = new URL((await identity.begin('legacy-browser', 'login')).url);
  const callback = new URL((await fetch(begun, { redirect: 'manual' })).headers.get('location'));
  const signedIn = await identity.callback('legacy-browser', callback.searchParams.get('state'), callback.searchParams.get('code'));
  await signedIn.verification;
  const session = await createSession(h.store, signedIn.principal_id, signedIn.identity_id);
  const saved = h.store.settings.get('identity.github_login');

  const view = (await admin('/api/onboarding')).value.github_login;
  assert.equal(view.oauth_apps.length, 1);
  const [legacy] = view.oauth_apps;
  assert.deepEqual([legacy.name, legacy.client_id, legacy.secret_configured, legacy.selected], ['Ov23.legacy', 'Ov23.legacy', true, true]);
  assert.equal(view.oauth_app_id, legacy.id); assert.equal(view.enabled, true);
  assert.ok(!JSON.stringify(view).includes(secret));
  // The login configuration itself is untouched: the same sign-in path, the same session.
  assert.equal(h.store.settings.get('identity.github_login'), saved);
  assert.equal(f.githubLogin.identity, identity);
  assert.equal(resolveActor(h.store, session.token).principal_id, signedIn.principal_id);
  assert.equal((await admin('/api/onboarding')).value.github_login.oauth_apps.length, 1);

  // Switching away and back needs no secret: the list kept the one the old configuration had.
  const other = (await admin(oauthApps, 'POST', { name: 'Other', client_id: 'Ov23.other', client_secret: testPassword() })).value.oauth_app_id;
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: other })).status, 200);
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: legacy.id })).status, 200);
  assert.equal(openSetting(h, 'identity.github_login').client_secret, secret);

  // The form before the list (a Client ID and secret, no oauth_app_id) registers the App it names, or reuses it.
  const posted = (await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.posted', client_secret: testPassword() })).value.github_login;
  assert.deepEqual(posted.oauth_apps.map(app => app.client_id), ['Ov23.legacy', 'Ov23.other', 'Ov23.posted']);
  assert.equal(posted.oauth_apps.find(app => app.id === posted.oauth_app_id).client_id, 'Ov23.posted');
  assert.equal((await admin(path, 'PUT', { enabled: true, client_id: 'Ov23.other' })).value.github_login.oauth_apps.length, 3);
});

test('an OAuth App the deployment environment supplies stays out of the list until a listed App is chosen', async t => {
  const environmentSecret = testPassword();
  const h = await harness(t, undefined, { githubOAuth: { clientId: 'Ov23.deployment', clientSecret: environmentSecret, redirectUri: 'http://127.0.0.1/auth/github/callback' } });
  const { admin } = await setup(h);
  const listed = async () => (await admin('/api/onboarding')).value.github_login;
  const initial = await listed();
  assert.deepEqual([initial.source, initial.oauth_apps, initial.oauth_app_id], ['deployment', [], null]);

  // Saving without naming an App keeps the environment's App as the login and copies it into the configuration only.
  for (const body of [{ enabled: false }, { application_type: 'oauth_app', enabled: true, oauth_app_id: null }, { enabled: true }]) {
    assert.equal((await admin(path, 'PUT', body)).status, 200);
    const view = await listed();
    assert.deepEqual([view.client_id, view.oauth_apps, view.oauth_app_id], ['Ov23.deployment', [], null]);
    assert.equal(h.store.settings.get('identity.github_login_oauth_apps'), undefined);
  }
  assert.equal((await admin('/api/auth/github/status')).value.enabled, true);
  assert.equal(openSetting(h, 'identity.github_login').client_secret, environmentSecret);
  await h.stop(); await h.start();
  assert.deepEqual((await listed()).oauth_apps, []);

  // A registered App joins the list on its own; the login moves to it only when it is chosen, and the copy never joins.
  const id = (await admin(oauthApps, 'POST', { name: 'Listed', client_id: 'Ov23.listed', client_secret: testPassword() })).value.oauth_app_id;
  assert.equal((await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: null })).value.github_login.client_id, 'Ov23.deployment');
  const chosen = (await admin(path, 'PUT', { application_type: 'oauth_app', enabled: true, oauth_app_id: id })).value.github_login;
  assert.deepEqual([chosen.client_id, chosen.oauth_app_id], ['Ov23.listed', id]);
  assert.equal(openSetting(h, 'identity.github_login').from_environment, undefined);
  assert.equal((await admin(path, 'PUT', { enabled: false })).status, 200);
  assert.deepEqual((await listed()).oauth_apps.map(app => app.client_id), ['Ov23.listed']);
  assert.ok(!JSON.stringify(await listed()).includes(environmentSecret));
});

test('a work GitHub App added from the sign-in form joins the shared Apps without replacing the repository App, and GitHub returns to that form', async t => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const appSecret = testPassword();
  let onboarding, created = 0;
  const h = await harness(t, undefined, store => ({
    onboarding: onboarding = new Onboarding(store, {
      fetcher: async () => { created += 1; return new Response(JSON.stringify({
        id: 700 + created, slug: `login-app-${created}`, name: `Login App ${created}`, owner: { login: 'fixture-org', type: 'Organization' },
        html_url: `https://github.com/apps/login-app-${created}`, pem, webhook_secret: testPassword(), client_id: `Iv1.login-app-${created}`, client_secret: appSecret,
      })); },
    }),
  }));
  const { admin } = await setup(h);
  await onboarding.save('public', { origin: 'https://bot.invalid' });
  await onboarding.save('app', { account_id: 'repository-app', app_id: '123', slug: 'repository-app' });
  const manifest = body => admin('/api/onboarding/manifest', 'POST', { organization: 'fixture-org', name: 'Login App', ...body });
  assert.equal((await manifest({ for_login: 'elsewhere' })).value.error, 'invalid_manifest_for_login');

  const accounts = [];
  for (const [forLogin, form] of [['settings', '#/settings/github'], ['wizard', '#/settings/onboarding/2']]) {
    const prepared = (await manifest({ for_login: forLogin })).value;
    // The same manifest as onboarding's: GitHub keeps the sign-in callback with the App.
    assert.deepEqual(prepared.manifest.callback_urls, ['https://bot.invalid/auth/github/callback']);
    const state = new URL(prepared.create_url).searchParams.get('state');
    const returned = await fetch(`${h.admin}/onboarding/github/callback?code=manifest-code&state=${state}`, { redirect: 'manual' });
    assert.equal(returned.status, 303);
    const accountId = new URL(returned.headers.get('location'), h.admin).searchParams.get('github_login_app');
    assert.equal(returned.headers.get('location'), `/?github_login_app=${accountId}${form}`);
    accounts.push(accountId);
    const view = (await admin('/api/onboarding')).value;
    // The wizard's repository App and the sign-in settings stay as they were; the App waits in the list, ready for sign-in.
    assert.equal(view.app.account_id, 'repository-app');
    assert.deepEqual([view.github_login.enabled, view.github_login.application_type, view.github_login.account_id], [false, 'oauth_app', null]);
    const listed = view.github_login.available_apps.find(app => app.id === accountId);
    assert.deepEqual([listed.name, listed.oauth_client_id, listed.oauth_secret_configured], [`Login App ${created}`, `Iv1.login-app-${created}`, true]);
    assert.ok(!JSON.stringify(view).includes(appSecret));
  }
  // Choosing it is all the login needs: the App brought its Client ID and secret.
  const saved = await admin(path, 'PUT', { application_type: 'github_app', enabled: true, account_id: accounts[1], client_id: 'Iv1.login-app-2', client_secret: '' });
  assert.equal(saved.status, 200);
  assert.equal(new URL((await fetch(h.admin + '/auth/github/start', { redirect: 'manual' })).headers.get('location')).searchParams.get('client_id'), 'Iv1.login-app-2');
});
