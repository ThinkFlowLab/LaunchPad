import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { createUser, usersChanged } from '../../../../dist/identity/users.js';
import {
  invalidateGitHubTeamMembers,
  matchCodeownersForPath,
  matchCodeownersForPaths,
  matchesCodeownersPattern,
  parseCodeowners,
  readGitHubTeamMembers,
  upsertGitHubTeamMembers,
} from '../../../../dist/identity/codeowners.js';
import {
  listGitHubNativeRepoAccesses,
  resolveCodeownersForPullRequest,
  resolveGitHubNativeRepoRole,
  resolvePersonalIdentityByFeishu,
  resolvePersonalIdentityByGitHub,
  resolvePersonalIdentityByPrincipal,
} from '../../../../dist/identity/personal-identity.js';

test('CODEOWNERS parser handles globs, directories, escaped spaces, comments, unowned overrides, and last-match-wins', () => {
  const doc = `
# Global fallback
* @global-owner

# Language wildcard
*.ts @ts-owner @Org/frontend-team

# Directory & anchored rules
/src/security/ @sec-lead
docs/ @docs-team # inline comment
docs/generated/
src/my\\ file.ts @space-owner
`;
  const rules = parseCodeowners(doc);
  assert.equal(rules.length, 6);
  assert.equal(matchesCodeownersPattern('*.ts', 'src/a/b.ts'), true);
  assert.equal(matchesCodeownersPattern('/src/security/', 'src/security/auth.ts'), true);
  assert.equal(matchesCodeownersPattern('/src/security/', 'other/src/security/auth.ts'), false);
  assert.equal(matchesCodeownersPattern('docs/', 'nested/docs/guide.md'), true);

  // Last-match-wins: /src/security/ overrides *.ts and *.
  const sec = matchCodeownersForPath(rules, 'src/security/auth.ts');
  assert.deepEqual(sec.owners.map(o => o.handle), ['@sec-lead']);
  assert.equal(sec.matched_pattern, '/src/security/');

  // Explicit unowned rule clears prior owners.
  const gen = matchCodeownersForPath(rules, 'docs/generated/api.md');
  assert.deepEqual(gen.owners, []);
  assert.equal(gen.matched_pattern, 'docs/generated/');

  // Escaped space pattern.
  const spaced = matchCodeownersForPath(rules, 'src/my file.ts');
  assert.deepEqual(spaced.owners.map(o => o.handle), ['@space-owner']);

  // Deduplicated owners across paths.
  const multi = matchCodeownersForPaths(rules, ['src/a.ts', 'src/b.ts', 'src/security/auth.ts', 'README.md']);
  assert.equal(multi.by_path.length, 4);
  assert.deepEqual(multi.owners.map(o => o.handle), ['@ts-owner', '@Org/frontend-team', '@sec-lead', '@global-owner']);
});

test('personal identity resolver maps GitHub <-> Feishu, passes through native GitHub roles verbatim, and resolves CODEOWNERS teams', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-app','Work App','github_app','1001',?,'2026-12-21T00:00:00Z')",
    store.secrets.seal({ private_key: 'k' }, 'account:acc-app'));
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/widget','5000','acc-app')");
  await seed(store,
    `INSERT INTO github_installations
      (ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,scope_pending,updated_at)
     VALUES ('github.com:1001:900','github.com','1001','900','acc-app','5000','Organization','acme','selected','{}','[]','active','complete',0,'2026-12-21T00:00:00Z')`,
  );
  await seed(store,
    `INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
     VALUES ('github.com:1001:900','repo-1','acme/widget','5000','acme',0,1,'2026-12-21T00:00:00Z')`,
  );

  // Two bound users: alice (maintain) and bob (write), plus org owner carol (admin via org owner).
  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice','active',now(),'sealed'),
    ('id-fs-alice','p-alice','feishu','open.feishu.cn','conn-1:cli_1','tenant-1','ou_alice','Alice','active',now(),NULL),
    ('id-gh-bob','p-bob','github','github.com','','','10002','bob','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  await store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role,source) VALUES
    ('github.com:1001:900','repo-1','10001','alice','maintain','collaborators'),
    ('github.com:1001:900','repo-1','10002','bob','write','collaborators')`;
  await store.pg.sql`INSERT INTO github_installation_owners(installation_ref,github_user_id,login) VALUES
    ('github.com:1001:900','10003','carol')`;

  await store.pg.sql`INSERT INTO personal_github_delegations
    (id,principal_id,account_id,auth_kind,github_user_id,github_login,app_id,status)
    VALUES ('pgd-alice','p-alice','acc-app','login_app_reuse','10001','alice','1001','active')`;

  // Bidirectional identity lookups.
  const byPrincipal = resolvePersonalIdentityByPrincipal(store, 'p-alice');
  assert.equal(byPrincipal?.github?.github_user_id, '10001');
  assert.deepEqual(byPrincipal?.feishu.map(f => f.open_id), ['ou_alice']);
  assert.equal(resolvePersonalIdentityByGitHub(store, { githubUserId: '10001' })?.principal_id, 'p-alice');
  assert.equal(resolvePersonalIdentityByGitHub(store, { login: 'ALICE' })?.principal_id, 'p-alice');
  assert.equal(resolvePersonalIdentityByFeishu(store, { openId: 'ou_alice' })?.principal_id, 'p-alice');

  // Native GitHub roles pass through verbatim (distinguishing maintain vs write vs admin).
  const aliceAccess = await resolveGitHubNativeRepoRole(store, 'repo-1', '10001');
  const bobAccess = await resolveGitHubNativeRepoRole(store, 'repo-1', '10002');
  const carolAccess = await resolveGitHubNativeRepoRole(store, 'repo-1', '10003');
  assert.equal(aliceAccess?.github_role, 'maintain');
  assert.equal(aliceAccess?.is_org_owner, false);
  assert.equal(bobAccess?.github_role, 'write');
  assert.equal(carolAccess?.github_role, 'admin');
  assert.equal(carolAccess?.is_org_owner, true);

  const listed = await listGitHubNativeRepoAccesses(store, '10001');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].github_role, 'maintain');

  // Team cache + CODEOWNERS resolution.
  await upsertGitHubTeamMembers(store, 'github.com:1001:900', '5000', 'core-reviewers', [
    { github_user_id: '10001', github_login: 'alice' },
    { github_user_id: '10002', github_login: 'bob' },
  ]);
  const resolved = await resolveCodeownersForPullRequest(
    store,
    'repo-1',
    `src/ @acme/core-reviewers\nops/ @acme/unknown-team\n`,
    ['src/index.ts', 'ops/deploy.sh'],
  );
  assert.deepEqual(resolved.unresolved_teams, ['@acme/unknown-team']);
  assert.equal(resolved.people.length, 2);
  const alice = resolved.people.find(p => p.github_login === 'alice');
  const bob = resolved.people.find(p => p.github_login === 'bob');
  assert.equal(alice?.github_role, 'maintain');
  assert.equal(alice?.principal_id, 'p-alice');
  assert.deepEqual(alice?.feishu_open_ids, ['ou_alice']);
  assert.equal(alice?.delegation_active, true);
  assert.equal(bob?.github_role, 'write');
  assert.equal(bob?.delegation_active, false);

  // Invalidation clears cached team members cleanly.
  await invalidateGitHubTeamMembers(store, '5000', 'core-reviewers');
  const afterClear = await readGitHubTeamMembers(store, '5000', ['core-reviewers']);
  assert.equal(afterClear.size, 0);
});

test('listGitHubNativeRepoAccesses, resolveGitHubNativeRepoRole, and resolveCodeownersForPullRequest filter disabled repos, stale removed installations, and cross-App caches', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 13));
  t.after(() => store.close());

  const sealed = id => store.secrets.seal({ private_key: 'k' }, `account:${id}`);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-a','App A','github_app','2001',?,'2026-12-25T00:00:00Z')", sealed('acc-a'));
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-b','App B','github_app','2002',?,'2026-12-25T00:00:00Z')", sealed('acc-b'));
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-pat','PAT Bot','bot_account',?,'2026-12-25T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_token' }, 'account:acc-pat'));

  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-carol', username: 'carol', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice','active',now(),'sealed'),
    ('id-gh-carol','p-carol','github','github.com','','','10003','carol','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  // 1) Enabled active repo on App A (should appear).
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-ok','acme/ok','5000','acc-a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-ok',1)");
  // 2) Disabled repo on App A (policies.enabled = 0 -> must be excluded).
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-disabled','acme/disabled','5000','acc-a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-disabled',0)");
  // 3) Repo removed from installation (installation_repositories.present = false with stale collaborator row -> excluded).
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-removed','acme/removed','5000','acc-a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-removed',1)");
  // 4) Repo switched to App B while only App A's installation has collaborator/owner cache -> excluded until App B covers it.
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-switched','acme/switched','5000','acc-b')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-switched',1)");
  // 5) Repo on App B where user has no collaborator or org-owner role -> excluded.
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-noaccess','acme/noaccess','5000','acc-b')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-noaccess',1)");
  // 6) Enabled repo bound to bot_account PAT (non-github_app): still resolves via active installation cache for unsupported_token_account detection.
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-pat','acme/pat','5000','acc-pat')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('repo-pat',1)");

  await store.pg.sql`
    INSERT INTO github_installations
      (ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,scope_pending,updated_at)
    VALUES
      ('inst-a','github.com','2001','901','acc-a','5000','Organization','acme','selected','{}','[]','active','complete',false,now()),
      ('inst-b','github.com','2002','902','acc-b','5000','Organization','acme','selected','{}','[]','active','complete',false,now())
  `;
  await store.pg.sql`
    INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES
      ('inst-a','repo-ok','acme/ok','5000','acme',false,true,now()),
      ('inst-a','repo-disabled','acme/disabled','5000','acme',false,true,now()),
      ('inst-a','repo-removed','acme/removed','5000','acme',false,false,now()),
      ('inst-a','repo-switched','acme/switched','5000','acme',false,true,now()),
      ('inst-a','repo-pat','acme/pat','5000','acme',false,true,now()),
      ('inst-b','repo-noaccess','acme/noaccess','5000','acme',false,true,now())
  `;
  await store.pg.sql`
    INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role,source)
    VALUES
      ('inst-a','repo-ok','10001','alice','maintain','collaborators'),
      ('inst-a','repo-disabled','10001','alice','admin','collaborators'),
      ('inst-a','repo-removed','10001','alice','write','collaborators'),
      ('inst-a','repo-switched','10001','alice','admin','collaborators'),
      ('inst-a','repo-pat','10001','alice','write','collaborators'),
      ('inst-b','repo-noaccess','10002','bob','admin','collaborators')
  `;
  // Carol is org owner ONLY on inst-a (App A), NOT on inst-b (App B).
  await store.pg.sql`
    INSERT INTO github_installation_owners(installation_ref,github_user_id,login)
    VALUES ('inst-a','10003','carol')
  `;

  const aliceList = await listGitHubNativeRepoAccesses(store, '10001');
  assert.deepEqual(aliceList.map(r => [r.repository_id, r.account_id, r.github_role]), [
    ['repo-ok', 'acc-a', 'maintain'],
    ['repo-pat', 'acc-pat', 'write'],
  ]);

  const carolList = await listGitHubNativeRepoAccesses(store, '10003');
  assert.deepEqual(carolList.map(r => [r.repository_id, r.account_id, r.github_role, r.is_org_owner]), [
    ['repo-ok', 'acc-a', 'admin', true],
    ['repo-pat', 'acc-pat', 'admin', true],
  ]);

  // resolveGitHubNativeRepoRole enforces the exact same boundaries.
  assert.equal(await resolveGitHubNativeRepoRole(store, 'repo-disabled', '10001'), null);
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-removed', '10001'))?.github_role, 'none');
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-switched', '10001'))?.github_role, 'none');
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-switched', '10003'))?.github_role, 'none');
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-noaccess', '10001'))?.github_role, 'none');
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-ok', '10001'))?.github_role, 'maintain');
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-pat', '10001'))?.github_role, 'write');

  // resolveCodeownersForPullRequest also rejects stale removed-installation and cross-App caches.
  const coRemoved = await resolveCodeownersForPullRequest(store, 'repo-removed', '* @alice @carol\n', ['src/a.ts']);
  assert.deepEqual(
    coRemoved.people.map(p => [p.github_login, p.github_role, p.is_org_owner]),
    [['alice', 'none', false], ['carol', 'none', false]],
  );
  const coSwitchedBefore = await resolveCodeownersForPullRequest(store, 'repo-switched', '* @alice @carol\n', ['src/a.ts']);
  assert.deepEqual(
    coSwitchedBefore.people.map(p => [p.github_login, p.github_role, p.is_org_owner]),
    [['alice', 'none', false], ['carol', 'none', false]],
  );
  const coPat = await resolveCodeownersForPullRequest(store, 'repo-pat', '* @alice @carol\n', ['src/a.ts']);
  assert.deepEqual(
    coPat.people.map(p => [p.github_login, p.github_role, p.is_org_owner]),
    [['alice', 'write', false], ['carol', 'admin', true]],
  );

  // Once App B's own active installation covers repo-switched with Alice's collaborator and Carol's org-owner cache,
  // both list/role APIs and CODEOWNERS enrichment reflect App B's roles.
  await store.pg.sql`
    INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES ('inst-b','repo-switched','acme/switched','5000','acme',false,true,now())
  `;
  await store.pg.sql`
    INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role,source)
    VALUES ('inst-b','repo-switched','10001','alice','write','collaborators')
  `;
  await store.pg.sql`
    INSERT INTO github_installation_owners(installation_ref,github_user_id,login)
    VALUES ('inst-b','10003','carol')
  `;
  const aliceAfterSwitch = await listGitHubNativeRepoAccesses(store, '10001');
  assert.deepEqual(aliceAfterSwitch.map(r => [r.repository_id, r.account_id, r.github_role]), [
    ['repo-ok', 'acc-a', 'maintain'],
    ['repo-pat', 'acc-pat', 'write'],
    ['repo-switched', 'acc-b', 'write'],
  ]);
  assert.equal((await resolveGitHubNativeRepoRole(store, 'repo-switched', '10001'))?.github_role, 'write');
  const coSwitchedAfter = await resolveCodeownersForPullRequest(store, 'repo-switched', '* @alice @carol\n', ['src/a.ts']);
  assert.deepEqual(
    coSwitchedAfter.people.map(p => [p.github_login, p.github_role, p.is_org_owner]),
    [['alice', 'write', false], ['carol', 'admin', true]],
  );
});
