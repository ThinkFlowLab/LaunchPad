import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../../fixtures/store.mjs';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { listActorProjectRoles, resolveActorProjectRole, listEffectiveProjectAccess } from '../../../../dist/identity/authorization.js';

async function installAndActivate(h, admin, accountId, id, fullName, ownerId = '10', ownerLogin = 'acme') {
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES(?,?,?,?,?,0,1,?)`,
    accountId, id, fullName, ownerId, ownerLogin, new Date().toISOString(),
  );
  const res = await admin(`/api/installations/${id}/activate`, 'POST', {});
  assert.equal(res.status, 201, JSON.stringify(res.value));
}

test('effective project roles distinguish manual admin grants, project-admin delegations, GitHub access, and require tasks.read', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);

  for (const [id, name] of [
    ['101', 'acme/manual-admin'],
    ['102', 'acme/member-repo'],
    ['103', 'acme/reader-repo'],
    ['104', 'acme/super-granted'],
    ['105', 'acme/delegated-by-padmin'],
    ['106', 'acme/config-only-repo'],
  ]) {
    await installAndActivate(h, admin, acc.id, id, name);
  }

  // Create target user via real /api/users with manual assignment on 101 (writes explicit_delegation + policy='legacy').
  const alicePassword = testPassword();
  const aliceCreated = await admin('/api/users', 'POST', {
    username: 'alice',
    password: alicePassword,
    role: 'project_admin',
    repository_ids: ['101'],
  });
  assert.equal(aliceCreated.status, 201, JSON.stringify(aliceCreated.value));
  const aliceId = aliceCreated.value.user.id;

  // Create a separate project administrator on 105 who will delegate to alice (writes policy='project_delegation').
  const padminPassword = testPassword();
  const padminCreated = await admin('/api/users', 'POST', {
    username: 'padmin',
    password: padminPassword,
    role: 'project_admin',
    repository_ids: ['105'],
  });
  assert.equal(padminCreated.status, 201, JSON.stringify(padminCreated.value));
  const padminClient = h.client();
  assert.equal((await padminClient('/api/auth/login', 'POST', { username: 'padmin', password: padminPassword })).status, 200);

  // Super admin grants alice tasks.read + tasks.write on 104 via real /api/identity/grants (writes policy='independent').
  const grant104 = await admin('/api/identity/grants', 'POST', {
    principal_id: aliceId,
    tenant_id: 'github.com:10',
    project_id: '104',
    capabilities: ['tasks.read', 'tasks.write'],
  });
  assert.equal(grant104.status, 201, JSON.stringify(grant104.value));

  // Project admin delegates tasks.read + tasks.write on 105 to alice via real /api/identity/grants (writes policy='project_delegation').
  const grant105 = await padminClient('/api/identity/grants', 'POST', {
    principal_id: aliceId,
    tenant_id: 'github.com:10',
    project_id: '105',
    capabilities: ['tasks.read', 'tasks.write'],
  });
  assert.equal(grant105.status, 201, JSON.stringify(grant105.value));

  // Super admin grants alice ONLY config.write (no tasks.read) on 106 via real /api/identity/grants.
  const grant106 = await admin('/api/identity/grants', 'POST', {
    principal_id: aliceId,
    tenant_id: 'github.com:10',
    project_id: '106',
    capabilities: ['config.write'],
  });
  assert.equal(grant106.status, 201, JSON.stringify(grant106.value));

  // Seed GitHub-derived member (102), reader (103), and secondary member grant on 101.
  const now = Date.now();
  const instRef = `github.com/1/1001`;
  await seed(
    h.store,
    "INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at) VALUES('ext-alice',?,'github','github.com','oauth','10','9001','alice','active',?)",
    aliceId, now,
  );
  await seed(
    h.store,
    "INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,status,completeness,revision,scope_pending,updated_at) VALUES(?,'github.com','1','1001',?,'10','Organization','acme','all','active','complete',1,0,?)",
    instRef, acc.id, now,
  );
  for (const [repoId, fullName] of [['101', 'acme/manual-admin'], ['102', 'acme/member-repo'], ['103', 'acme/reader-repo']]) {
    await seed(
      h.store,
      "INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present) VALUES(?,?,?,'10','acme',0,1)",
      instRef, repoId, fullName,
    );
  }
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-101-gh',?,'github.com:10','101','project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
    aliceId, JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
  );
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-102-gh',?,'github.com:10','102','project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
    aliceId, JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
  );
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-103-gh',?,'github.com:10','103','project','project_reader',?,'github_derived',NULL,'direct','repository_read',?,?,1)",
    aliceId, JSON.stringify(['tasks.read']), now, instRef,
  );
  await h.store.directory.refresh();

  const roles = listActorProjectRoles(h.store, aliceId, { accountRole: 'project_admin' });

  // 101: real manual assignment (policy='legacy') + github_derived -> project_admin with ['manual', 'github_derived'].
  assert.deepEqual(roles.get('101')?.role, 'project_admin');
  assert.deepEqual([...(roles.get('101')?.sources ?? [])].sort(), ['github_derived', 'manual']);
  assert.equal(roles.get('101')?.can_configure, true);
  assert.equal(roles.get('101')?.can_write, true);

  // 102 & 103: github_derived member / reader.
  assert.deepEqual(roles.get('102'), {
    role: 'project_member',
    sources: ['github_derived'],
    can_configure: false,
    can_write: true,
  });
  assert.deepEqual(roles.get('103'), {
    role: 'project_reader',
    sources: ['github_derived'],
    can_configure: false,
    can_write: false,
  });

  // 104: super admin grant via Members API (policy='independent') -> manual source, NOT project_delegation.
  assert.deepEqual(roles.get('104'), {
    role: 'delegated',
    sources: ['manual'],
    can_configure: false,
    can_write: true,
  });

  // 105: project admin delegation via Members API (policy='project_delegation') -> explicit_delegation source.
  assert.deepEqual(roles.get('105'), {
    role: 'delegated',
    sources: ['explicit_delegation'],
    can_configure: false,
    can_write: true,
  });

  // 106: config.write-only grant WITHOUT tasks.read MUST NOT appear in any effective project listing.
  assert.equal(roles.has('106'), false);
  assert.equal(resolveActorProjectRole(h.store, aliceId, '106', { accountRole: 'project_admin' }), null);
  const accessList = listEffectiveProjectAccess(h.store, aliceId);
  assert.equal(accessList.some(item => item.id === '106'), false);

  // GET /api/repositories agrees on both visibility (no 106) and source attribution.
  const aliceClient = h.client();
  assert.equal((await aliceClient('/api/auth/login', 'POST', { username: 'alice', password: alicePassword })).status, 200);
  const listed = await aliceClient('/api/repositories');
  assert.equal(listed.status, 200);
  const byId = new Map(listed.value.repositories.map(r => [r.id, r]));
  assert.equal(byId.has('106'), false);
  assert.deepEqual([...byId.get('101').my_role_sources].sort(), ['github_derived', 'manual']);
  assert.deepEqual(byId.get('104').my_role_sources, ['manual']);
  assert.deepEqual(byId.get('105').my_role_sources, ['explicit_delegation']);
});

test('GET /api/repositories applies role filter before pagination across > 50 projects', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);

  // Create 55 repositories alphabetically: repo-01..repo-52 are project_member, repo-53..repo-55 are project_admin.
  const adminRepoIds = [];
  const memberRepoIds = [];
  for (let i = 1; i <= 55; i++) {
    const id = String(1000 + i);
    const name = `acme/repo-${String(i).padStart(2, '0')}`;
    await installAndActivate(h, admin, acc.id, id, name);
    if (i >= 53) adminRepoIds.push(id);
    else memberRepoIds.push(id);
  }

  const userPassword = testPassword();
  const created = await admin('/api/users', 'POST', {
    username: 'many-projects-user',
    password: userPassword,
    role: 'project_admin',
    repository_ids: adminRepoIds,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const userId = created.value.user.id;

  const now = Date.now();
  const instRef = 'github.com/1/2001';
  await seed(
    h.store,
    "INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at) VALUES('ext-many',?,'github','github.com','oauth','10','9002','many-projects-user','active',?)",
    userId, now,
  );
  await seed(
    h.store,
    "INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,status,completeness,revision,scope_pending,updated_at) VALUES(?,'github.com','1','2001',?,'10','Organization','acme','all','active','complete',1,0,?)",
    instRef, acc.id, now,
  );
  for (const id of memberRepoIds) {
    const idx = Number(id) - 1000;
    const fullName = `acme/repo-${String(idx).padStart(2, '0')}`;
    await seed(
      h.store,
      "INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present) VALUES(?,?,?,'10','acme',0,1)",
      instRef, id, fullName,
    );
    await seed(
      h.store,
      "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES(?,?,'github.com:10',?,'project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
      `g-many-${id}`, userId, id, JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
    );
  }
  await h.store.directory.refresh();

  const client = h.client();
  assert.equal((await client('/api/auth/login', 'POST', { username: 'many-projects-user', password: userPassword })).status, 200);

  // Unfiltered full list returns all 55 projects.
  const all = await client('/api/repositories');
  assert.equal(all.status, 200);
  assert.equal(all.value.repositories.length, 55);

  // Filtered page 1 with role=admin returns the 3 administered projects (repo-53..55) immediately on page 1!
  const adminPage1 = await client('/api/repositories?offset=0&limit=51&role=admin');
  assert.equal(adminPage1.status, 200);
  assert.deepEqual(adminPage1.value.repositories.map(r => r.id), adminRepoIds);
  assert.ok(adminPage1.value.repositories.every(r => r.my_role === 'project_admin' && r.my_role_sources.includes('manual')));

  // Filtered page 1 with role=member returns 51 probe rows (out of 52) and page 2 returns the final 1.
  const memberPage1 = await client('/api/repositories?offset=0&limit=51&role=member');
  assert.equal(memberPage1.status, 200);
  assert.equal(memberPage1.value.repositories.length, 51);
  const memberPage2 = await client('/api/repositories?offset=50&limit=51&role=member');
  assert.equal(memberPage2.status, 200);
  assert.equal(memberPage2.value.repositories.length, 2);

  // Filtered role=reader returns 0 rows cleanly.
  const readerPage = await client('/api/repositories?offset=0&limit=51&role=reader');
  assert.equal(readerPage.status, 200);
  assert.deepEqual(readerPage.value.repositories, []);

  // Invalid role filter is rejected with 400.
  const invalid = await client('/api/repositories?role=invalid');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.value.error, 'invalid_role_filter');
});
