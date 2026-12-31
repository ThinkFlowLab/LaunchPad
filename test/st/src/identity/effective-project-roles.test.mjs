import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { listActorProjectRoles, resolveActorProjectRole, listEffectiveProjectAccess } from '../../../../dist/identity/authorization.js';

test('listActorProjectRoles & resolveActorProjectRole distinguish project_admin / project_member / project_reader / delegated and merge multi-grant precedence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'effective-roles-'));
  const store = await openStore(join(dir, 'test.db'), randomBytes(32));
  t.after(async () => {
    await store.closeAsync();
    await rm(dir, { recursive: true, force: true });
  });

  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','github_app','1',?,'now')",
    store.secrets.seal({ private_key: 'pem-stub' }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/admin-repo','10','acc-1')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('102','acme/member-repo','10','acc-1')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('103','acme/reader-repo','10','acc-1')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('104','acme/delegated-repo','10','acc-1')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','101','acme/admin-repo','10','acme',0,1,'2026-12-31T00:00:00.000Z')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','102','acme/member-repo','10','acme',0,1,'2026-12-31T00:00:00.000Z')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','103','acme/reader-repo','10','acme',0,1,'2026-12-31T00:00:00.000Z')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','104','acme/delegated-repo','10','acme',0,1,'2026-12-31T00:00:00.000Z')");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-super','root','h','super_admin',1)");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-mixed','alice','h','project_admin',1)");

  const now = Date.now();
  const instRef = 'github.com/1/1001';
  await seed(
    store,
    "INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at) VALUES('ext-1','u-mixed','github','github.com','oauth','10','9001','alice','active',?)",
    now,
  );
  await seed(
    store,
    "INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,status,completeness,revision,scope_pending,updated_at) VALUES(?,'github.com','1','1001','acc-1','10','Organization','acme','all','active','complete',1,0,?)",
    instRef, now,
  );
  for (const [repoId, fullName] of [['101', 'acme/admin-repo'], ['102', 'acme/member-repo'], ['103', 'acme/reader-repo'], ['104', 'acme/delegated-repo']]) {
    await seed(
      store,
      "INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present) VALUES(?,?,?,?,?,0,1)",
      instRef, repoId, fullName, '10', 'acme',
    );
  }
  // Project 101: both github_derived project_member AND manual project_admin -> highest role project_admin with merged sources
  await seed(
    store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-1a','u-mixed','github.com:10','101','project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
    JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
  );
  await seed(
    store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-1b','u-mixed','github.com:10','101','project','project_admin',?,'manual','u-super','direct','manual',?)",
    JSON.stringify(['tasks.read', 'tasks.write', 'config.write']), now,
  );
  // Project 102: github_derived project_member only -> project_member, can_configure=false, can_write=true
  await seed(
    store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-2','u-mixed','github.com:10','102','project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
    JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
  );
  // Project 103: github_derived project_reader only -> project_reader, can_configure=false, can_write=false
  await seed(
    store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-3','u-mixed','github.com:10','103','project','project_reader',?,'github_derived',NULL,'direct','repository_read',?,?,1)",
    JSON.stringify(['tasks.read']), now, instRef,
  );
  // Project 104: explicit_delegation -> delegated, can_configure=false, can_write=true
  await seed(
    store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-4','u-mixed','github.com:10','104','project','delegated',?,'explicit_delegation','u-super','direct','delegated',?)",
    JSON.stringify(['tasks.read', 'tasks.write']), now,
  );
  await store.directory.refresh();

  const roles = listActorProjectRoles(store, 'u-mixed', { accountRole: 'project_admin' });
  assert.deepEqual(roles.get('101'), {
    role: 'project_admin',
    sources: ['github_derived', 'manual'],
    can_configure: true,
    can_write: true,
  });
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
  assert.deepEqual(roles.get('104'), {
    role: 'delegated',
    sources: ['explicit_delegation'],
    can_configure: false,
    can_write: true,
  });

  // Single-project resolver agrees with batch resolver and super_admin resolves platform super_admin.
  assert.deepEqual(resolveActorProjectRole(store, 'u-mixed', '102', { accountRole: 'project_admin' }), roles.get('102'));
  assert.deepEqual(resolveActorProjectRole(store, 'u-super', '102', { accountRole: 'super_admin' }), {
    role: 'super_admin',
    sources: ['platform'],
    can_configure: true,
    can_write: true,
  });

  // listEffectiveProjectAccess includes the resolved role per project.
  const access = new Map(listEffectiveProjectAccess(store, 'u-mixed').map(item => [item.id, item.role]));
  assert.equal(access.get('101'), 'project_admin');
  assert.equal(access.get('102'), 'project_member');
  assert.equal(access.get('103'), 'project_reader');
  assert.equal(access.get('104'), 'delegated');
});
