import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, testPassword } from '../../../fixtures/helpers.mjs';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { createSession } from '../../../../dist/identity/users.js';
import { InstallationSync, recordInstallationEvent } from '../../../../dist/app/installations.js';
import { commitInstallationProjection } from '../../../../dist/installations/projection.js';
import { archiveInstallationEvent } from '../../../../dist/installations/archive.js';
import { InstallationSetup } from '../../../../dist/installations/setup.js';
import { acceptWebhook } from '../../../../dist/app/webhook.js';
import { Onboarding } from '../../../../dist/onboarding/service.js';
import { allEvents, allPermissions, appGaps } from '../../../../dist/app/access.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { RepositoryOnboarding } from '../../../../dist/management/onboarding.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

function sessionClient(h, creds) {
  return async (path, method = 'GET', body) => {
    const response = await fetch(h.admin + path, {
      method,
      headers: {
        Cookie: 'bot_session=' + creds.token,
        ...(method === 'GET' ? {} : { 'X-CSRF-Token': creds.csrf, 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json(), headers: response.headers };
  };
}

async function seedInstall(store, acc, installationId, owner, repos, options = {}) {
  const now = new Date().toISOString();
  const status = options.status ?? 'active';
  for (const repo of repos) {
    await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,?,?,?,?,?,?,1,?,?,?,?)
       ON CONFLICT(account_id,repository_id) DO UPDATE SET installation_id=excluded.installation_id,full_name=excluded.full_name,
         owner_id=excluded.owner_id,owner_login=excluded.owner_login,private=excluded.private,installed=1,synced_at=excluded.synced_at`,
      acc.id,
      String(repo.id),
      String(installationId),
      repo.full_name,
      String(owner.id),
      owner.login,
      Number(Boolean(repo.private)),
      now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']),
      now,
    );
  }
  const accountRow = copyGet(store, 'SELECT * FROM accounts WHERE id=?', acc.id);
  await commitInstallationProjection(
    store,
    accountRow,
    [{
      id: Number(installationId),
      app_id: Number(acc.app_id),
      account: { id: Number(owner.id), login: owner.login, type: owner.type || 'Organization' },
      repository_selection: 'selected',
      permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
      events: ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'],
      ...(status === 'suspended' ? { suspended_at: now } : {}),
    }],
    repos.map(r => ({
      repository_id: String(r.id),
      installation_id: String(installationId),
      full_name: r.full_name,
      owner_id: String(owner.id),
      owner_login: owner.login,
      private: Boolean(r.private),
    })),
    now,
  );
}

test('organization-exclusive GitHub App enforces strict scope_owner_id isolation across sync, projection, archive, webhook, setup, candidates, activate, and switch', async t => {
  const keyA = pem(), keyB = pem(), keyPlatform = pem();
  const mockServer = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path === '/app') {
      return res.end(JSON.stringify({
        id: 7001,
        slug: 'org-a-scoped-bot',
        name: 'Org A Scoped Bot',
        owner: { id: 100, login: 'org-a', type: 'Organization' },
        permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
        events: ['issues', 'pull_request'],
      }));
    }
    if (path === '/app/installations') {
      // Simulate the org-exclusive App accidentally installed on BOTH org-a (100) AND foreign org-b (200).
      return res.end(JSON.stringify([
        { id: 8100, app_id: 7001, account: { id: 100, login: 'org-a', type: 'Organization' }, repository_selection: 'selected', permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }, events: ['issues', 'pull_request'] },
        { id: 8200, app_id: 7001, account: { id: 200, login: 'org-b', type: 'Organization' }, repository_selection: 'selected', permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }, events: ['issues', 'pull_request'] },
      ]));
    }
    if (path === '/app/installations/8100/access_tokens') return res.end(JSON.stringify({ token: 'tok-8100' }));
    if (path === '/app/installations/8200/access_tokens') return res.end(JSON.stringify({ token: 'tok-8200' }));
    if (path === '/installation/repositories') {
      if (req.headers.authorization === 'Bearer tok-8100') {
        return res.end(JSON.stringify({ total_count: 1, repositories: [{ id: 1001, full_name: 'org-a/repo-1', private: false, owner: { id: 100, login: 'org-a' } }] }));
      }
      return res.end(JSON.stringify({ total_count: 1, repositories: [{ id: 2001, full_name: 'org-b/repo-1', private: false, owner: { id: 200, login: 'org-b' } }] }));
    }
    if (path === '/rate_limit') return res.end(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 } } }));
    res.statusCode = 404; res.end('{}');
  });
  mockServer.listen(0, '127.0.0.1'); await once(mockServer, 'listening');
  t.after(() => new Promise(r => mockServer.close(r)));
  const githubUrl = `http://127.0.0.1:${mockServer.address().port}`;

  const h = await harness(t, undefined, store => ({
    githubUrl,
    onboarding: new Onboarding(store, { githubUrl }),
    installations: new InstallationSync(store, githubUrl),
  }));
  const { admin } = await setup(h);
  const platformApp = await account(admin, { name: 'Platform App', type: 'github_app', app_id: '7000', private_key: keyPlatform, token: undefined });
  const orgAApp = await account(admin, { name: 'Org A App', type: 'github_app', app_id: '7001', private_key: keyA, token: undefined });
  const orgBApp = await account(admin, { name: 'Org B App', type: 'github_app', app_id: '7002', private_key: keyB, token: undefined });
  await seed(h.store, "UPDATE accounts SET scope_owner_id='100' WHERE id=?", orgAApp.id);
  await seed(h.store, "UPDATE accounts SET scope_owner_id='200' WHERE id=?", orgBApp.id);

  // 1) InstallationSync filters out foreign org-b (200) installation when syncing Org A App (scope_owner_id = 100).
  const sync = new InstallationSync(h.store, githubUrl);
  const syncResult = await sync.sync(orgAApp.id);
  assert.equal(syncResult.account_id, orgAApp.id);
  assert.equal(syncResult.repositories, 1);
  assert.deepEqual(
    copyAll(h.store, 'SELECT repository_id,owner_id FROM installed_repositories WHERE account_id=?', orgAApp.id).map(r => ({ ...r })),
    [{ repository_id: '1001', owner_id: '100' }],
  );
  assert.deepEqual(
    copyAll(h.store, 'SELECT target_id FROM github_installations WHERE account_id=?', orgAApp.id).map(r => String(r.target_id)),
    ['100'],
  );

  // 2) archiveInstallationEvent & recordInstallationEvent refuse/ignore foreign org-b events on Org A App.
  const foreignPayload = {
    action: 'created',
    installation: { id: 8200, app_id: 7001, account: { id: 200, login: 'org-b', type: 'Organization' }, repository_selection: 'selected' },
    repositories: [{ id: 2001, full_name: 'org-b/repo-1', private: false }],
  };
  assert.equal(
    await archiveInstallationEvent(h.store, orgAApp.id, orgAApp.endpoints[0].id, 'del-foreign-1', 'installation', foreignPayload, Buffer.from(JSON.stringify(foreignPayload))),
    'ignored',
  );
  assert.equal(await recordInstallationEvent(h.store, orgAApp.id, 'installation', foreignPayload), false);
  assert.equal(copyGet(h.store, "SELECT 1 FROM installed_repositories WHERE account_id=? AND repository_id='2001'", orgAApp.id), undefined);

  // 3) Webhook private=true narrowing from Org A App cannot mutate foreign org-b's installed_repositories row.
  await seedInstall(h.store, platformApp, '8000', { id: '100', login: 'org-a' }, [{ id: '1001', full_name: 'org-a/repo-1', private: false }]);
  await seedInstall(h.store, platformApp, '8001', { id: '200', login: 'org-b' }, [{ id: '2001', full_name: 'org-b/repo-1', private: false }]);
  await seedInstall(h.store, orgBApp, '8201', { id: '200', login: 'org-b' }, [{ id: '2001', full_name: 'org-b/repo-1', private: false }]);
  const spoofBody = Buffer.from(JSON.stringify({ action: 'opened', repository: { id: 2001, full_name: 'org-b/repo-1', private: true, owner: { id: 200, login: 'org-b' } } }));
  const sig = 'sha256=' + createHmac('sha256', orgAApp.secret).update(spoofBody).digest('hex');
  await acceptWebhook(h.store, orgAApp.id, orgAApp.endpoints[0].id, { 'x-hub-signature-256': sig, 'x-github-delivery': 'del-spoof-priv', 'x-github-event': 'issues' }, spoofBody, true);
  assert.equal(copyGet(h.store, "SELECT private FROM installed_repositories WHERE account_id=? AND repository_id='2001'", platformApp.id).private, 0);

  // 4) InstallationSetup.begin pins expected_target_id to scope_owner_id and rejects foreign target.
  const setupSvc = new InstallationSetup(h.store);
  await assert.rejects(setupSvc.begin(orgAApp.id, '200'), /account_scope_mismatch/);
  const allowedIntent = await setupSvc.begin(orgAApp.id, null);
  assert.ok(allowedIntent.state);

  // 5) Onboarding use-app rejects org-scoped app.
  const useScoped = await admin('/api/onboarding/use-app', 'POST', { account_id: orgAApp.id });
  assert.equal(useScoped.status, 409);
  assert.equal(useScoped.value.error, 'org_scoped_app_not_allowed');

  // 6) Even if a stale foreign installed_repositories row were forced in DB, candidates/activate/switch all reject cross-org binding!
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,'2001','8200','org-b/repo-1','200','org-b',0,1,?)`,
    orgAApp.id, new Date().toISOString(),
  );
  const instList = (await admin('/api/installations')).value.repositories;
  const repoB = instList.find(r => r.id === '2001');
  assert.equal(repoB.available_accounts.some(c => c.account_id === orgAApp.id), false);
  assert.equal(repoB.available_accounts.some(c => c.account_id === orgBApp.id), true);
  assert.equal(repoB.available_accounts.some(c => c.account_id === platformApp.id), true);

  const badActivate = await admin('/api/installations/2001/activate', 'POST', { account_id: orgAApp.id });
  assert.equal(badActivate.status, 403);
  assert.equal(badActivate.value.error, 'account_scope_mismatch');

  assert.equal((await admin('/api/installations/2001/activate', 'POST', { account_id: platformApp.id })).status, 201);
  const badSwitch = await admin('/api/repositories/2001/account', 'PATCH', { account_id: orgAApp.id });
  assert.equal(badSwitch.status, 403);
  assert.equal(badSwitch.value.error, 'account_scope_mismatch');
});

test('trusted organization self-service Manifest & manual GitHub App creation verify ownership, enforce limits, and leave global onboarding untouched', async t => {
  const keyOrg = pem();
  const mockState = {
    manifestOwnerId: 10,
    manifestOwnerLogin: 'fixture',
    manualOwnerId: 10,
    manualAppId: 8801,
    manualSlug: 'fixture-manual-bot',
    manifestSlug: 'fixture-manifest-bot',
    manifestAppId: 8800,
  };
  let manifestSeq = 0;

  const f = await identityFixture(t, {
    github: true,
    extra: store => ({
      installations: new InstallationSync(store, undefined),
    }),
  });
  // Point Onboarding & Sync at identityFixture's mock GitHub server.
  const { h, state, admin, base } = f;
  // Rebind route handler on identityFixture's mock GitHub server for manifest conversion & /app ownership check!
  state.route = async (path, method, _body, send) => {
    if (method === 'POST' && /^\/app-manifests\/([^/]+)\/conversions$/.test(path)) {
      manifestSeq++;
      const appId = mockState.manifestAppId + manifestSeq;
      const slug = `${mockState.manifestSlug}-${manifestSeq}`;
      send({
        id: appId,
        slug,
        name: `Fixture Manifest App ${manifestSeq}`,
        pem: keyOrg,
        webhook_secret: 'whsec_super_secret_never_leak',
        client_id: 'Iv1.testclient',
        client_secret: 'client_secret_never_leak',
        html_url: `https://github.com/apps/${slug}`,
        owner: { id: mockState.manifestOwnerId, login: mockState.manifestOwnerLogin, type: 'Organization' },
      });
      return true;
    }
    if (method === 'GET' && path === '/app') {
      send({
        id: mockState.manualAppId,
        slug: mockState.manualSlug,
        name: 'Fixture Manual App',
        html_url: `https://github.com/apps/${mockState.manualSlug}`,
        owner: { id: mockState.manualOwnerId, login: 'fixture', type: 'Organization' },
        permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
        events: ['issues', 'pull_request'],
      });
      return true;
    }
    return false;
  };

  // Seed an untrusted organization (30) and a second trusted organization (20) alongside fixture (10).
  const now = new Date().toISOString();
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,'301','78','untrusted-org/repo-301','30','untrusted-org',0,1,?)`,
    f.a.id, now,
  );
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,'201','79','other/project-201','20','other',0,1,?)
     ON CONFLICT(account_id,repository_id) DO UPDATE SET owner_id='20',owner_login='other',full_name='other/project-201',installed=1`,
    f.a.id, now,
  );
  // Seed global onboarding public origin & existing global onboarding.app to verify org manifest NEVER overwrites it.
  await h.store.settings.set('onboarding.public', { origin: 'https://bot.example.test', verified_at: now });
  const sentinelGlobalApp = { account_id: f.a.id, app_id: '123', slug: 'platform-global-bot', owner: 'platform' };
  await h.store.settings.set('onboarding.app', sentinelGlobalApp);

  // Sign in an org admin (uid 42) and a plain member (uid 43, write/no config.write) for fixture (10).
  state.accessible = ['101', '103'];
  Object.assign(state, {
    id: 42,
    login: 'org-admin',
    owner: true,
    owners: [{ id: 42, login: 'org-admin' }],
    collaborators: [
      { id: 42, login: 'org-admin', role_name: 'admin' },
      { id: 43, login: 'org-member', role_name: 'write' },
    ],
  });
  const loginAdmin = await f.login();
  const orgAdmin = sessionClient(h, await createSession(h.store, loginAdmin.result.principal_id, loginAdmin.result.identity_id));

  Object.assign(state, { id: 43, login: 'org-member', owner: false, permission: 'write' });
  const loginMember = await f.login();
  const orgMember = sessionClient(h, await createSession(h.store, loginMember.result.principal_id, loginMember.result.identity_id));

  // Give orgAdmin explicit org_admin on untrusted org 30 too, to verify untrusted org is still blocked.
  await seed(h.store, "INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:30','github.com','30','untrusted-org')");
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('grant-untrusted-30',?,'github.com:30','tenant','tenant','org_admin','[\"config.write\",\"tasks.read\"]','explicit_delegation','independent','test org admin',?)",
    loginAdmin.result.principal_id, Date.now(),
  );

  // Before fixture (10) is trusted: neither orgAdmin nor super_admin has manageable trusted orgs.
  assert.equal((await admin('/api/auth/me')).value.can_manage_org_github_apps, false);
  assert.equal((await admin('/api/identity')).value.can_manage_org_github_apps, false);
  assert.equal((await orgAdmin('/api/auth/me')).value.can_manage_org_github_apps, false);
  assert.equal((await orgAdmin('/api/identity')).value.can_manage_org_github_apps, false);
  assert.equal((await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'Too Early' })).value.error, 'organization_not_trusted');
  assert.equal((await orgAdmin('/api/org-github-apps', 'POST', { owner_id: '10', app_id: '8801', private_key: keyOrg, webhook_secret: 'whsec-1' })).value.error, 'organization_not_trusted');

  // Trust fixture (10) and other (20).
  const model = (await admin('/api/models', 'POST', { model_name: 'Shared M1', api_url: 'http://127.0.0.1:9/v1', api_key: 'k' })).value.model;
  assert.equal((await admin('/api/trusted-organizations/10', 'PUT', { model_id: model.id, capability_ceiling: 'develop' })).status, 200);
  assert.equal((await admin('/api/trusted-organizations/20', 'PUT', { model_id: model.id, capability_ceiling: 'issue' })).status, 200);

  // After trusting fixture: both super_admin and orgAdmin get can_manage_org_github_apps=true; orgMember stays false & forbidden!
  assert.equal((await admin('/api/auth/me')).value.can_manage_org_github_apps, true);
  assert.equal((await admin('/api/identity')).value.can_manage_org_github_apps, true);
  const superOrgList = await admin('/api/org-github-apps');
  assert.equal(superOrgList.status, 200);
  assert.equal(superOrgList.value.can_manage, true);
  assert.deepEqual(superOrgList.value.organizations.map(o => o.owner_id).sort(), ['10', '20']);
  // When super_admin switches session tenant to an untrusted org (30), can_manage_org_github_apps reflects that scope.
  assert.equal((await admin('/api/identity/tenant', 'POST', { tenant_id: 'github.com:30' })).status, 201);
  assert.equal((await admin('/api/auth/me')).value.can_manage_org_github_apps, false);
  assert.equal((await admin('/api/identity')).value.can_manage_org_github_apps, false);
  assert.equal((await admin('/api/identity/tenant', 'POST', { tenant_id: null })).status, 201);
  assert.equal((await orgAdmin('/api/auth/me')).value.can_manage_org_github_apps, true);
  assert.equal((await orgAdmin('/api/identity')).value.can_manage_org_github_apps, true);
  assert.equal((await orgMember('/api/auth/me')).value.can_manage_org_github_apps, false);
  assert.equal((await orgMember('/api/org-github-apps')).value.can_manage, false);
  assert.equal((await orgMember('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'Member Try' })).value.error, 'org_github_app_forbidden');
  assert.equal((await orgMember('/api/org-github-apps', 'POST', { owner_id: '10', app_id: '8801', private_key: keyOrg, webhook_secret: 'whsec-1' })).value.error, 'org_github_app_forbidden');

  // Untrusted org 30 stays blocked even though orgAdmin holds org_admin on org 30; foreign trusted org 20 is blocked because orgAdmin has no grant on 20!
  assert.equal((await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '30', name: 'Untrusted' })).value.error, 'organization_not_trusted');
  assert.equal((await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '20', name: 'Other Org' })).value.error, 'org_github_app_forbidden');

  // Tenant-confined session pinned to org 20 cannot act on org 10.
  const confinedCreds = await createSession(h.store, loginAdmin.result.principal_id, loginAdmin.result.identity_id);
  await seed(h.store, "UPDATE sessions SET tenant_id='github.com:20' WHERE token_hash IS NOT NULL");
  const confinedClient = sessionClient(h, confinedCreds);
  assert.equal((await confinedClient('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'Wrong Tenant' })).value.error, 'tenant_forbidden');
  await seed(h.store, "UPDATE sessions SET tenant_id=NULL");

  // 1) Manifest preparation: Organization & User URLs, default public=false, full allPermissions + allEvents with zero gaps.
  const prepOrg = await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'Fixture Private Bot' });
  assert.equal(prepOrg.status, 201);
  assert.equal(prepOrg.value.manifest.public, false);
  assert.deepEqual(prepOrg.value.manifest.default_permissions, allPermissions);
  assert.equal(prepOrg.value.manifest.default_permissions.workflows, 'write');
  assert.equal(prepOrg.value.manifest.default_permissions.members, undefined);
  assert.deepEqual(prepOrg.value.manifest.default_events, allEvents);
  assert.deepEqual(appGaps(prepOrg.value.manifest.default_permissions, prepOrg.value.manifest.default_events), []);
  assert.match(prepOrg.value.create_url, /^https:\/\/github\.com\/organizations\/fixture\/settings\/apps\/new\?state=[a-f0-9]{48}$/);
  const stateMismatch = new URL(prepOrg.value.create_url).searchParams.get('state');

  const prepUser = await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'Personal Bot', owner_type: 'User' });
  assert.equal(prepUser.status, 201);
  assert.deepEqual(prepUser.value.manifest.default_permissions, allPermissions);
  assert.deepEqual(prepUser.value.manifest.default_events, allEvents);
  assert.deepEqual(appGaps(prepUser.value.manifest.default_permissions, prepUser.value.manifest.default_events), []);
  assert.match(prepUser.value.create_url, /^https:\/\/github\.com\/settings\/apps\/new\?state=[a-f0-9]{48}$/);
  const stateSuccess = new URL(prepUser.value.create_url).searchParams.get('state');

  // 2) Manifest callback rejects owner.id !== scope_owner_id (403 manifest_owner_mismatch) and leaves DB untouched.
  mockState.manifestOwnerId = 999;
  const cbMismatch = await fetch(`${h.admin}/onboarding/github/callback?code=code-bad-owner&state=${stateMismatch}`, { redirect: 'manual' });
  assert.equal(cbMismatch.status, 403);
  assert.equal((await cbMismatch.json()).error, 'manifest_owner_mismatch');
  assert.equal(copyGet(h.store, 'SELECT status FROM app_manifest_states WHERE state=?', stateMismatch).status, 'failed');
  assert.equal(copyGet(h.store, 'SELECT 1 FROM accounts WHERE id=?', prepOrg.value.account_id), undefined);

  // 3) Manifest callback succeeds when owner.id === scope_owner_id, persists scope_owner_id & github_actors, does NOT overwrite global onboarding.app!
  mockState.manifestOwnerId = 10;
  const cbOk = await fetch(`${h.admin}/onboarding/github/callback?code=code-good-owner&state=${stateSuccess}`, { redirect: 'manual' });
  assert.equal(cbOk.status, 303);
  assert.equal(cbOk.headers.get('location'), `/#/settings/github/org-apps/${prepUser.value.account_id}?created=1`);
  const createdRow = copyGet(h.store, 'SELECT * FROM accounts WHERE id=?', prepUser.value.account_id);
  assert.equal(String(createdRow.scope_owner_id), '10');
  assert.equal(String(createdRow.created_by), loginAdmin.result.principal_id);
  assert.match(copyGet(h.store, 'SELECT login FROM github_actors WHERE account_id=?', prepUser.value.account_id).login, /^fixture-manifest-bot-\d+\[bot\]$/);
  assert.deepEqual(h.store.settings.get('onboarding.app'), sentinelGlobalApp);
  // Replay rejected.
  const cbReplay = await fetch(`${h.admin}/onboarding/github/callback?code=code-good-owner&state=${stateSuccess}`, { redirect: 'manual' });
  assert.equal(cbReplay.status, 409);

  // 4) Manual registration calls live GET /app: rejects mismatched owner, succeeds on matching owner, never returns secrets.
  mockState.manualOwnerId = 20;
  const manualBad = await orgAdmin('/api/org-github-apps', 'POST', {
    owner_id: '10',
    name: 'Stolen Org B App',
    app_id: String(mockState.manualAppId),
    private_key: keyOrg,
    webhook_secret: 'whsec_manual_secret',
  });
  assert.equal(manualBad.status, 403);
  assert.equal(manualBad.value.error, 'app_owner_mismatch');

  mockState.manualOwnerId = 10;
  const manualOk = await orgAdmin('/api/org-github-apps', 'POST', {
    owner_id: '10',
    name: 'Fixture Manual App',
    app_id: String(mockState.manualAppId),
    private_key: keyOrg,
    webhook_secret: 'whsec_manual_secret',
  });
  assert.equal(manualOk.status, 201);
  assert.equal(manualOk.value.account.scope_owner_id, '10');
  assert.equal(manualOk.value.account.scope_owner_login, 'fixture');
  assert.equal(manualOk.value.account.app_slug, 'fixture-manual-bot');
  const serialized = JSON.stringify(manualOk.value);
  assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(serialized.includes('whsec_manual_secret'), false);

  // 5) Enforce per-org limit MAX_ORG_GITHUB_APPS = 5 (we already have 2; create 3 more, then 6th fails with 409).
  for (let i = 3; i <= 5; i++) {
    mockState.manualAppId = 8800 + i;
    mockState.manualSlug = `fixture-manual-bot-${i}`;
    const res = await orgAdmin('/api/org-github-apps', 'POST', {
      owner_id: '10',
      name: `Fixture App ${i}`,
      app_id: String(mockState.manualAppId),
      private_key: keyOrg,
      webhook_secret: 'whsec-' + i,
    });
    assert.equal(res.status, 201, JSON.stringify(res.value));
  }
  const overManifest = await orgAdmin('/api/org-github-apps/manifest', 'POST', { owner_id: '10', name: 'App 6' });
  assert.equal(overManifest.status, 409);
  assert.equal(overManifest.value.error, 'org_github_app_limit_reached');
  const overManual = await orgAdmin('/api/org-github-apps', 'POST', {
    owner_id: '10', name: 'App 6', app_id: '8899', private_key: keyOrg, webhook_secret: 'whsec-6',
  });
  assert.equal(overManual.status, 409);
  assert.equal(overManual.value.error, 'org_github_app_limit_reached');
  assert.ok(base);
});

test('trusted-org self-service lifecycle: install-link, sync, self-start account choice, project admin switch, org batch migrate, delete, and strict super-admin boundaries', async t => {
  const keyOrg = pem();
  const f = await identityFixture(t, {
    github: true,
    extra: store => {
      // `base` is resolved at runtime via closure below; pass a dynamic wrapper via InstallationSync after creation.
      return {};
    },
  });
  const { h, state, admin, base } = f;
  // Re-initialize server with InstallationSync pointing at mock GitHub server so POST /api/org-github-apps/:id/sync works end-to-end!
  await h.stop();
  const { createControlPlane } = await import('../../../../dist/server.js');
  const { GitHubIdentity } = await import('../../../../dist/identity/github.js');
  const { fixtureStore } = await import('../../../fixtures/database-fixture.mjs');
  const store2 = await fixtureStore(h.database, h.key);
  const ghIdentity2 = new GitHubIdentity(store2, { clientId: 'fixture-client', clientSecret: 'fixture-secret', redirectUri: 'http://127.0.0.1/auth/github/callback', apiUrl: base, webUrl: base });
  const sync2 = new InstallationSync(store2, base);
  const cp2 = createControlPlane({ store: store2, staticDirectory: 'static', githubIdentity: ghIdentity2, githubUrl: base, installations: sync2 }, {});
  cp2.server.listen(0, '127.0.0.1'); await once(cp2.server, 'listening');
  const adminBase2 = `http://127.0.0.1:${cp2.server.address().port}`;
  ghIdentity2.config.redirectUri = adminBase2 + '/auth/github/callback';
  t.after(async () => {
    await new Promise(r => { cp2.server.close(r); cp2.server.closeAllConnections(); });
    await store2.closeAsync();
  });
  const h2 = { store: store2, admin: adminBase2 };
  const adminRow = copyGet(store2, "SELECT id FROM users WHERE role='super_admin'");
  const admin2 = sessionClient(h2, await createSession(store2, adminRow.id));

  const now = new Date().toISOString();
  await store2.settings.set('onboarding.public', { origin: 'https://bot.example.test', verified_at: now });

  // Configure mock GitHub server for our Org A Exclusive App (app_id 9100).
  state.route = async (path, method, _body, send) => {
    if (method === 'GET' && path === '/app') {
      send({
        id: 9100,
        slug: 'fixture-org-bot',
        name: 'Fixture Org Bot',
        html_url: 'https://github.com/apps/fixture-org-bot',
        owner: { id: 10, login: 'fixture', type: 'Organization' },
        permissions: { contents: 'write', issues: 'write', pull_requests: 'write', statuses: 'write', actions: 'write', checks: 'write', metadata: 'read' },
        events: ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'release'],
      });
      return true;
    }
    if (method === 'GET' && path === '/app/installations') {
      // Return BOTH fixture (10) AND foreign org (20) installations to verify org-app sync ignores org 20!
      send([
        { id: 910, app_id: 9100, account: { id: 10, login: 'fixture', type: 'Organization' }, repository_selection: 'selected', permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }, events: ['issues', 'pull_request'] },
        { id: 920, app_id: 9100, account: { id: 20, login: 'other', type: 'Organization' }, repository_selection: 'selected', permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }, events: ['issues', 'pull_request'] },
      ]);
      return true;
    }
    if (method === 'POST' && path === '/app/installations/910/access_tokens') { send({ token: 'tok-org-910' }); return true; }
    if (method === 'POST' && path === '/app/installations/920/access_tokens') { send({ token: 'tok-org-920' }); return true; }
    if (method === 'GET' && path === '/installation/repositories') {
      if (state.requests.at(-1)?.authorization === 'Bearer tok-org-910') {
        send({
          total_count: 3,
          repositories: [
            { id: 101, full_name: 'fixture/project-101', private: false, owner: { id: 10, login: 'fixture' } },
            { id: 103, full_name: 'fixture/project-103', private: false, owner: { id: 10, login: 'fixture' } },
            { id: 104, full_name: 'fixture/project-104', private: false, owner: { id: 10, login: 'fixture' } },
          ],
        });
        return true;
      }
      if (state.requests.at(-1)?.authorization === 'Bearer tok-org-920') {
        send({ total_count: 1, repositories: [{ id: 201, full_name: 'other/project-201', private: false, owner: { id: 20, login: 'other' } }] });
        return true;
      }
    }
    if (method === 'GET' && path === '/rate_limit') {
      send({ resources: { core: { limit: 5000, remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 } } });
      return true;
    }
    return false;
  };

  // Seed pending repos 103 & 104 on platform App (f.a), plus untrusted org 30 pending repo 301.
  for (const rid of ['103', '104']) {
    await seed(store2, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,?,'77',?,'10','fixture',0,1,?,?,?,?)`,
      f.a.id, rid, `fixture/project-${rid}`, now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request']), now,
    );
    await seed(store2, "INSERT OR REPLACE INTO installation_repositories VALUES('github.com/123/77',?,?,'10','fixture',0,1,?)", rid, `fixture/project-${rid}`, now);
  }
  await seed(store2, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,'301','78','untrusted/repo-301','30','untrusted',0,1,?)`,
    f.a.id, now,
  );
  // Seed another org's exclusive App (org 20) to verify it NEVER leaks into fixture's candidates.
  const otherOrgApp = await account(admin2, { name: 'Other Org Exclusive', type: 'github_app', app_id: '9200', private_key: pem(), token: undefined });
  await seed(store2, "UPDATE accounts SET scope_owner_id='20' WHERE id=?", otherOrgApp.id);

  // Trust fixture (10).
  const model = (await admin2('/api/models', 'POST', { model_name: 'Shared M', api_url: 'http://127.0.0.1:9/v1', api_key: 'k' })).value.model;
  assert.equal((await admin2('/api/trusted-organizations/10', 'PUT', { model_id: model.id, capability_ceiling: 'develop' })).status, 200);

  // Sign in orgAdmin (uid 42) and orgMember (uid 43) via ghIdentity2.
  const signIn = async () => {
    const begun = await ghIdentity2.begin('b-test', 'login', ''), url = new URL(begun.url);
    const authorized = await fetch(begun.url, { redirect: 'manual' });
    const code = new URL(authorized.headers.get('location')).searchParams.get('code');
    const result = await ghIdentity2.callback('b-test', url.searchParams.get('state'), code, '');
    await result.verification;
    return result;
  };
  state.accessible = ['101', '103', '104'];
  Object.assign(state, {
    id: 42,
    login: 'org-admin',
    owner: true,
    owners: [{ id: 42, login: 'org-admin' }],
    collaborators: [
      { id: 42, login: 'org-admin', role_name: 'admin' },
      { id: 43, login: 'org-member', role_name: 'write' },
    ],
  });
  const resAdmin = await signIn();
  const orgAdmin = sessionClient(h2, await createSession(store2, resAdmin.principal_id, resAdmin.identity_id));

  Object.assign(state, { id: 43, login: 'org-member', owner: false, permission: 'write' });
  const resMember = await signIn();
  const orgMember = sessionClient(h2, await createSession(store2, resMember.principal_id, resMember.identity_id));

  // 1) orgAdmin registers org-exclusive GitHub App for fixture (10).
  const created = await orgAdmin('/api/org-github-apps', 'POST', {
    owner_id: '10',
    name: 'Fixture Exclusive App',
    app_id: '9100',
    private_key: keyOrg,
    webhook_secret: 'whsec_fixture_1',
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const orgAppId = created.value.account.id;
  const endpointId = created.value.account.endpoints[0].id;

  // 2) Generate install-link, sync single org App, check permissions, rename, rotate webhook secret & private key, revoke/restore.
  const link = await orgAdmin(`/api/org-github-apps/${orgAppId}/install-link`, 'POST', {});
  assert.equal(link.status, 201);
  assert.match(link.value.url, /^https:\/\/github\.com\/apps\/fixture-org-bot\/installations\/new\/permissions\?suggested_target_id=10/);
  assert.match(new URL(link.value.url).searchParams.get('state'), /^[a-f0-9]{48}$/);
  // Local super_admin without a GitHub binding also receives a setup state, and returning does not trigger installation_forbidden.
  const adminLink = await admin2(`/api/org-github-apps/${orgAppId}/install-link`, 'POST', {});
  assert.equal(adminLink.status, 201);
  const adminLinkUrl = new URL(adminLink.value.url);
  assert.equal(adminLinkUrl.searchParams.get('suggested_target_id'), '10');
  assert.match(adminLinkUrl.searchParams.get('state'), /^[a-f0-9]{48}$/);
  const adminSetup = await fetch(h2.admin + '/onboarding/github/setup?state=' + adminLinkUrl.searchParams.get('state') + '&installation_id=910&setup_action=install', { redirect: 'manual' });
  assert.equal(adminSetup.status, 303);
  assert.equal(adminSetup.headers.get('location'), '/?github_setup=waiting_identity#/identity');

  const synced = await orgAdmin(`/api/org-github-apps/${orgAppId}/sync`, 'POST', {});
  assert.equal(synced.status, 201);
  assert.equal(synced.value.result.account_id, orgAppId);
  assert.equal(synced.value.result.repositories, 3);
  assert.equal(copyGet(store2, "SELECT 1 FROM installed_repositories WHERE account_id=? AND repository_id='201'", orgAppId), undefined);

  const perms = await orgAdmin(`/api/org-github-apps/${orgAppId}/permissions`);
  assert.equal(perms.status, 200);
  assert.equal(perms.value.ok, true);
  assert.deepEqual(perms.value.app.feature_gaps, [
    { kind: 'permission', name: 'workflows', required: 'write', current: null, features: ['ci_changes'] },
  ]);

  const renamed = await orgAdmin(`/api/org-github-apps/${orgAppId}`, 'PATCH', { name: 'Fixture Exclusive App v2', private_key: keyOrg });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.value.account.name, 'Fixture Exclusive App v2');
  assert.equal(JSON.stringify(renamed.value).includes('BEGIN PRIVATE KEY'), false);

  assert.equal((await orgAdmin(`/api/org-github-apps/${orgAppId}/endpoints/${endpointId}`, 'PATCH', { webhook_secret: 'whsec_rotated' })).status, 200);
  assert.equal((await orgAdmin(`/api/org-github-apps/${orgAppId}/credentials/revoke`, 'POST', {})).status, 201);
  assert.equal((await orgAdmin(`/api/org-github-apps/${orgAppId}`)).value.account.credentials_configured, false);
  assert.equal((await orgAdmin(`/api/org-github-apps/${orgAppId}`, 'PATCH', { private_key: keyOrg })).status, 200);
  assert.equal((await orgAdmin(`/api/org-github-apps/${orgAppId}`)).value.account.credentials_configured, true);

  // 3) Pending repositories for orgAdmin expose scoped available_accounts when self_start=true; selfStart accepts account_id and rejects policy overrides.
  const identityInfo = (await orgAdmin('/api/identity')).value;
  const pending103 = identityInfo.github_connection.pending_repositories.find(r => r.id === '103');
  assert.equal(pending103.self_start, true);
  assert.equal(pending103.available_accounts.some(c => c.account_id === f.a.id && c.ready), true);
  assert.equal(pending103.available_accounts.some(c => c.account_id === orgAppId && c.ready), true);
  assert.equal(pending103.available_accounts.some(c => c.account_id === otherOrgApp.id), false);

  // Still rejects super-admin-only activation fields!
  for (const forbidden of [
    { account_id: orgAppId, model_id: model.id },
    { account_id: orgAppId, capability_ceiling: 'merge' },
    { account_id: orgAppId, development_enabled: false },
    { account_id: orgAppId, trust_organization: true },
  ]) {
    const rejected = await orgAdmin('/api/installations/103/activate', 'POST', forbidden);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.value.error, 'unknown_field');
  }
  // Rejects foreign org's app on self-start!
  const badSelfStart = await orgAdmin('/api/installations/103/activate', 'POST', { account_id: otherOrgApp.id });
  assert.equal(badSelfStart.status, 403);
  assert.equal(badSelfStart.value.error, 'account_scope_mismatch');

  // Self-start 103 explicitly with org-exclusive App!
  const started103 = await orgAdmin('/api/installations/103/activate', 'POST', { account_id: orgAppId });
  assert.equal(started103.status, 201);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id, orgAppId);
  assert.equal(copyGet(store2, "SELECT model_id FROM policies WHERE repository_id='103'").model_id, model.id);
  assert.equal(copyGet(store2, "SELECT capability_ceiling FROM policies WHERE repository_id='103'").capability_ceiling, 'develop');

  // Self-start 104 via management assistant `start_repository` tool with explicit account_id!
  const rules = new RuleService(store2);
  const taskCommands = new TaskCommands(store2, { active: () => false, tick: () => {} });
  const mgmtSvc = new ManagementService(store2, rules, taskCommands, undefined, base);
  const onboardingTools = new RepositoryOnboarding(store2, mgmtSvc);
  const actorAdmin = resolvePrincipalActor(store2, resAdmin.principal_id, undefined, undefined, 'web');
  const toolStart104 = await onboardingTools.tool(actorAdmin, { repository: 'fixture/project-104', account_id: orgAppId });
  assert.equal(toolStart104.state, 'started');
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='104'").account_id, orgAppId);

  // 4) Project admin single-project hot switch (PATCH /api/repositories/:id/account): allowed for orgAdmin, forbidden for orgMember!
  const repo103View = (await orgAdmin('/api/repositories/103')).value;
  assert.equal(repo103View.account.id, orgAppId);
  assert.equal(repo103View.account.scope_owner_id, '10');
  assert.equal(repo103View.available_accounts.length, 2);

  const memberView = (await orgMember('/api/repositories/103')).value;
  assert.equal(memberView.available_accounts, undefined);
  assert.equal((await orgMember('/api/repositories/103/account', 'PATCH', { account_id: f.a.id })).status, 403);

  const switchedBack = await orgAdmin('/api/repositories/103/account', 'PATCH', { account_id: f.a.id });
  assert.equal(switchedBack.status, 200);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id, f.a.id);

  // 5) Org-scoped batch migration: platform App -> org App, atomic rollback on running task, then offboard org App -> platform App & delete org App!
  await seed(store2, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES('t-busy-101','101','review.issue','running','busy','{}',1,'2026-01-01','2026-01-01')",
  );
  const blockedBatch = await orgAdmin('/api/org-github-apps/organizations/10/migrate-projects', 'POST', {
    target_account_id: orgAppId,
    repository_ids: ['101', '103'],
  });
  assert.equal(blockedBatch.status, 409);
  assert.equal(blockedBatch.value.error, 'project_has_running_tasks');
  // Atomic: 103 was NOT moved when 101 failed!
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id, f.a.id);
  await seed(store2, "UPDATE tasks SET status='completed' WHERE id='t-busy-101'");

  const migratedToOrg = await orgAdmin('/api/org-github-apps/organizations/10/migrate-projects', 'POST', {
    target_account_id: orgAppId,
    repository_ids: ['101', '103'],
  });
  assert.equal(migratedToOrg.status, 201);
  assert.deepEqual(migratedToOrg.value.repository_ids.sort(), ['101', '103']);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='101'").account_id, orgAppId);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id, orgAppId);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='104'").account_id, orgAppId);

  // Deleting org App while projects remain bound -> 409 account_has_projects.
  const delBlocked = await orgAdmin(`/api/org-github-apps/${orgAppId}`, 'DELETE', { confirm: true });
  assert.equal(delBlocked.status, 409);
  assert.equal(delBlocked.value.error, 'account_has_projects');

  // Offboard all projects from org App -> platform App via /api/org-github-apps/:id/migrate-projects.
  const offboarded = await orgAdmin(`/api/org-github-apps/${orgAppId}/migrate-projects`, 'POST', {
    target_account_id: f.a.id,
  });
  assert.equal(offboarded.status, 201);
  assert.equal(offboarded.value.source_remaining_projects, 0);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='101'").account_id, f.a.id);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id, f.a.id);
  assert.equal(copyGet(store2, "SELECT account_id FROM repositories WHERE id='104'").account_id, f.a.id);

  // Now delete succeeds cleanly!
  const deleted = await orgAdmin(`/api/org-github-apps/${orgAppId}`, 'DELETE', { confirm: true });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.value.deleted, true);
  assert.equal(copyGet(store2, 'SELECT 1 FROM accounts WHERE id=?', orgAppId), undefined);

  // 6) Verify EVERY remaining super-admin boundary stays strictly super-admin-only for orgAdmin!
  const superOnlyCalls = [
    ['/api/accounts', 'GET'],
    ['/api/accounts', 'POST', { name: 'X', type: 'bot_account', token: 't', webhook_secret: 's' }],
    [`/api/accounts/${f.a.id}/migrate-projects`, 'POST', { target_account_id: otherOrgApp.id }],
    ['/api/trusted-organizations', 'GET'],
    ['/api/trusted-organizations/10', 'PUT', { model_id: model.id, capability_ceiling: 'issue' }],
    ['/api/onboarding', 'GET'],
    ['/api/onboarding/manifest', 'POST', { organization: 'fixture', name: 'X' }],
    ['/api/installations/103/board', 'PATCH', { public_board_enabled: true }],
    ['/api/installations/103/disable', 'POST', {}],
    ['/api/installations/103/activate', 'POST', {}],
    ['/api/projects/103', 'DELETE', { confirm: true }],
    ['/api/project-admin-assignments', 'GET'],
    ['/api/repositories/103/node', 'PUT', { node_id: null }],
    ['/api/ssh-targets', 'GET'],
    ['/api/repositories/103/ssh-targets', 'POST', { alias: 'x', host: '1.2.3.4', username: 'u' }],
  ];
  for (const [path, method, payload] of superOnlyCalls) {
    const res = await orgAdmin(path, method, payload);
    assert.equal(res.status, 403, `Expected 403 for ${method} ${path}, got ${res.status}: ${JSON.stringify(res.value)}`);
  }
});
