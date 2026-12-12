import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { harness, setup, account, testPassword, fixtureClient } from '../../../fixtures/helpers.mjs';
import { InstallationSync } from '../../../../dist/app/installations.js';
import { seed } from '../../../fixtures/store.mjs';

function makePem() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
}

test('GET /api/github/connections aggregates Bot -> Organization -> Repository topology, isolates non-super-admins, and hides secrets', async () => {
  const h = await harness();
  try {
    const { admin, password: _p } = await setup(h);
    const pemA = makePem();
    const pemB = makePem();
    const tokenC = 'ghp_secret_token_never_leak_987654321';
    const webhookSecret = 'whsec_never_leak_123456';

    // 1) Platform-shared GitHub App covering 2 orgs (acme: 2 repos, empty-org: 0 repos) + 1 deleted historical org.
    const appA = await account(admin, {
      name: 'Platform Shared App',
      type: 'github_app',
      app_id: '1001',
      private_key: pemA,
      webhook_secret: webhookSecret,
      token: undefined,
    });

    // 2) Org-exclusive GitHub App scoped to acme (owner_id 5001) covering acme/alpha (which is bound to appA!).
    const appB = await account(admin, {
      name: 'Acme Org App',
      type: 'github_app',
      app_id: '1002',
      private_key: pemB,
      webhook_secret: webhookSecret,
      token: undefined,
    });
    await seed(h.store, "UPDATE accounts SET scope_owner_id='5001' WHERE id=?", appB.id);

    // 3) Token bot account covering org beta (owner_id 5002, 1 repo) plus a bound project not yet synced into installed_repositories.
    const botC = await account(admin, {
      name: 'Ops Token Bot',
      type: 'bot_account',
      token: tokenC,
      webhook_secret: webhookSecret,
    });

    const now = '2026-12-05T06:00:00.000Z';
    // Trusted org acme (5001)
    await seed(h.store, 'INSERT INTO trusted_organizations(owner_id,owner_login,model_id,capability_ceiling,trusted_by,trusted_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      '5001', 'acme', null, 'issue', 'administrator', now, now,
    );

    // Authoritative installation archives for appA: active acme (701), zero-repo active empty-org (702), deleted old-org (703)
    await seed(h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,revision,scope_version,permissions_version,last_success_at,updated_at)
       VALUES('github.com/1001/701','github.com','1001','701',?,'5001','Organization','acme','selected','{"contents":"write","issues":"write","pull_requests":"write","statuses":"write","actions":"write","checks":"write","metadata":"read"}','["issues","pull_request","issue_comment","pull_request_review","pull_request_review_comment","check_run","check_suite","status","workflow_run","push","release"]','active','complete',3,2,1,?,?)`,
      appA.id, now, now,
    );
    await seed(h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,revision,scope_version,permissions_version,last_success_at,updated_at)
       VALUES('github.com/1001/702','github.com','1001','702',?,'5003','Organization','empty-org','selected','{"contents":"read"}','[]','active','complete',1,1,1,?,?)`,
      appA.id, now, now,
    );
    await seed(h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,revision,scope_version,permissions_version,last_success_at,updated_at)
       VALUES('github.com/1001/703','github.com','1001','703',?,'5004','Organization','old-org','all','{}','[]','deleted','complete',2,2,1,?,?)`,
      appA.id, now, now,
    );

    // Orphan archive installation whose App (9999) is no longer registered.
    await seed(h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,revision,scope_version,permissions_version,last_success_at,updated_at)
       VALUES('github.com/9999/801','github.com','9999','801','deleted-account','5099','Organization','orphan-org','selected','{}','[]','suspended','stale',1,1,1,NULL,?)`,
      now,
    );

    // Archive repositories for appA / 701
    await seed(h.store, `INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
       VALUES('github.com/1001/701','101','acme/alpha','5001','acme',1,1,?),
             ('github.com/1001/701','102','acme/beta','5001','acme',0,1,?)`,
      now, now,
    );

    // Installed repositories for appA, appB (without github_installations archive row), and botC
    await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,'101','701','acme/alpha','5001','acme',1,1,?,'{"contents":"write"}','["issues"]',?),
             (?,'102','701','acme/beta','5001','acme',0,1,?,'{"contents":"write"}','["issues"]',?),
             (?,'101','750','acme/alpha','5001','acme',1,1,?,'{"contents":"write"}','["issues"]',?),
             (?,'201',NULL,'beta/gamma','5002','beta',0,1,?,'{"push":true}',NULL,?)`,
      appA.id, now, now,
      appA.id, now, now,
      appB.id, now, now,
      botC.id, now, now,
    );

    // Register projects: 101 enabled on appA, 202 disabled on botC (not in installed_repositories yet!)
    await seed(h.store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/alpha','5001',?),('202','delta/unsynced','5005',?)", appA.id, botC.id);
    await seed(h.store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1),('202',0)");

    // Non-super-admin must be rejected with 403.
    const memberPw = testPassword();
    await admin('/api/users', 'POST', { username: 'project-admin-user', password: memberPw, role: 'project_admin', repository_ids: ['101'] });
    const member = fixtureClient(h);
    assert.equal((await member('/api/auth/login', 'POST', { username: 'project-admin-user', password: memberPw })).status, 200);
    const forbidden = await member('/api/github/connections');
    assert.equal(forbidden.status, 403);

    // Super-admin fetches unified topology.
    const res = await admin('/api/github/connections');
    assert.equal(res.status, 200);
    const rawJson = JSON.stringify(res.value);
    for (const secret of [pemA, pemB, tokenC, webhookSecret]) {
      assert.equal(rawJson.includes(secret), false, 'must never leak sealed credentials or webhook secrets');
    }

    const { summary, accounts, unmatched_installations: unmatched } = res.value;
    assert.equal(summary.accounts, 3);
    assert.equal(summary.github_apps, 2);
    assert.equal(summary.bot_accounts, 1);
    // Unique active orgs: acme (5001), empty-org (5003), beta (5002), delta (5005) = 4
    assert.equal(summary.organizations, 4);
    // Unique active repos: 101, 102, 201 = 3 (101 covered by both appA and appB is deduplicated in summary.repositories)
    assert.equal(summary.repositories, 3);
    assert.equal(summary.mounted_repositories, 4);
    assert.equal(summary.registered_projects, 2);
    assert.equal(summary.enabled_projects, 1);
    assert.equal(summary.unmatched_installations, 1);

    // App A: 2 active orgs (acme + empty-org) + 1 deleted org (old-org), 2 active repos, 1 registered & enabled project
    const viewA = accounts.find(a => a.id === appA.id);
    assert.ok(viewA);
    assert.equal(viewA.organization_count, 2);
    assert.equal(viewA.total_organization_count, 3);
    assert.equal(viewA.deleted_organization_count, 1);
    assert.equal(viewA.repository_count, 2);
    assert.equal(viewA.registered_project_count, 1);
    assert.equal(viewA.enabled_project_count, 1);
    const acmeOnA = viewA.organizations.find(o => o.installation_id === '701');
    assert.ok(acmeOnA);
    assert.equal(acmeOnA.trusted, true);
    assert.equal(acmeOnA.has_archive, true);
    assert.equal(acmeOnA.installation_ref, 'github.com/1001/701');
    assert.equal(acmeOnA.repository_count, 2);
    const alphaOnA = acmeOnA.repositories.find(r => r.repository_id === '101');
    assert.equal(alphaOnA.registered, true);
    assert.equal(alphaOnA.enabled, true);
    assert.equal(alphaOnA.bound_here, true);
    assert.equal(alphaOnA.bound_account_name, 'Platform Shared App');
    const emptyOrgOnA = viewA.organizations.find(o => o.installation_id === '702');
    assert.ok(emptyOrgOnA);
    assert.equal(emptyOrgOnA.repository_count, 0);
    assert.deepEqual(emptyOrgOnA.repositories, []);

    // App B: org-exclusive to acme, sees acme/alpha with bound_here=false and bound_account_name='Platform Shared App'
    const viewB = accounts.find(a => a.id === appB.id);
    assert.ok(viewB);
    assert.equal(viewB.scope_owner_id, '5001');
    assert.equal(viewB.organization_count, 1);
    assert.equal(viewB.repository_count, 1);
    assert.equal(viewB.registered_project_count, 0);
    assert.equal(viewB.covered_registered_count, 1);
    const alphaOnB = viewB.organizations[0].repositories[0];
    assert.equal(alphaOnB.full_name, 'acme/alpha');
    assert.equal(alphaOnB.registered, true);
    assert.equal(alphaOnB.bound_here, false);
    assert.equal(alphaOnB.bound_account_name, 'Platform Shared App');

    // Bot C: grouped by owner_id -> beta (installed repo 201) + delta (bound unregistered-sync project 202)
    const viewC = accounts.find(a => a.id === botC.id);
    assert.ok(viewC);
    assert.equal(viewC.organization_count, 2);
    assert.equal(viewC.repository_count, 1);
    assert.equal(viewC.registered_project_count, 1);
    assert.equal(viewC.enabled_project_count, 0);
    assert.deepEqual(viewC.organizations.map(o => o.target_login).sort(), ['beta', 'delta']);

    // Unmatched archive preserved
    assert.equal(unmatched.length, 1);
    assert.equal(unmatched[0].app_id, '9999');
    assert.equal(unmatched[0].target_login, 'orphan-org');
    assert.equal(unmatched[0].status, 'suspended');
    assert.equal(unmatched[0].installation_ref, 'github.com/9999/801');
  } finally {
    await h.stop();
    rmSync(h.directory, { recursive: true, force: true });
  }
});

test('POST /api/accounts/:id/sync syncs a single account and returns refreshed topology (super_admin only)', async () => {
  const github = createServer((req, res) => {
    if (req.url === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 700, login: 'sync-bot' }));
      return;
    }
    if (req.url?.startsWith('/user/repos')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        id: 301,
        full_name: 'synced-org/demo',
        owner: { id: 6001, login: 'synced-org' },
        private: true,
        permissions: { push: true },
      }]));
      return;
    }
    if (req.url === '/rate_limit') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, used: 1, reset: Math.floor(Date.now() / 1000) + 3600 } } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  const h = await harness(undefined, undefined, store => ({
    installations: new InstallationSync(store, 'http://127.0.0.1:' + github.address().port),
  }));
  try {
    const { admin } = await setup(h);
    const bot = await account(admin, { name: 'Single Sync Token', type: 'bot_account', token: 'ghp_single_sync' });
    const memberPw = testPassword();
    await admin('/api/users', 'POST', { username: 'member-no-sync', password: memberPw, role: 'project_admin' });
    const member = fixtureClient(h);
    assert.equal((await member('/api/auth/login', 'POST', { username: 'member-no-sync', password: memberPw })).status, 200);

    assert.equal((await member(`/api/accounts/${bot.id}/sync`, 'POST', {})).status, 403);
    assert.equal((await admin('/api/accounts/nonexistent/sync', 'POST', {})).status, 404);

    const synced = await admin(`/api/accounts/${bot.id}/sync`, 'POST', {});
    assert.equal(synced.status, 201);
    assert.equal(synced.value.result.repositories, 1);
    const updated = synced.value.accounts.find(a => a.id === bot.id);
    assert.equal(updated.organization_count, 1);
    assert.equal(updated.repository_count, 1);
    assert.equal(updated.organizations[0].target_login, 'synced-org');
    assert.equal(updated.organizations[0].repositories[0].full_name, 'synced-org/demo');

    // Revoking credentials causes single-account sync to fail with 409 github_credentials_missing.
    await admin(`/api/accounts/${bot.id}/credentials/revoke`, 'POST', {});
    const revokedSync = await admin(`/api/accounts/${bot.id}/sync`, 'POST', {});
    assert.equal(revokedSync.status, 409);
    assert.equal(revokedSync.value.error, 'github_credentials_missing');
  } finally {
    await h.stop();
    rmSync(h.directory, { recursive: true, force: true });
    await new Promise(resolve => github.close(resolve));
  }
});
