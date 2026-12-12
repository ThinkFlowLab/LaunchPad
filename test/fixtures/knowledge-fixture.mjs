import { resolvePrincipalActor } from '../../dist/identity/authorization.js';
import { seed } from './store.mjs';
import { copyGet } from './identity-copies.mjs';

export async function knowledgeActor(store, principal = 'owner', repo = 'r', capabilities = ['tasks.read', 'tasks.write', 'knowledge.read', 'knowledge.write']) {
  await seed(store, "INSERT OR IGNORE INTO users(id,username,password_hash,role) VALUES(?,?,?,'project_admin')", principal, principal, 'fixture-unused-password');
  const owner = copyGet(store, 'SELECT owner_id FROM repositories WHERE id=?', repo).owner_id;
  if (!/^\d+$/.test(owner)) await seed(store, "UPDATE repositories SET owner_id='10' WHERE id=?", repo);
  const tenant = copyGet(store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', repo).tenant_id;
  await seed(store, `INSERT OR IGNORE INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
    VALUES(?,?,?,?,'project','project_admin',?,'explicit_delegation','fixture','explicit fixture grant',0)`, principal + ':' + repo, principal, tenant, repo, JSON.stringify(capabilities));
  return resolvePrincipalActor(store, principal, tenant);
}
export async function authorizeKnowledgeTask(store, task = 't', principal = 'owner') {
  const repo = copyGet(store, 'SELECT repository_id FROM tasks WHERE id=?', task).repository_id;
  const actor = await knowledgeActor(store, principal, repo);
  await seed(store, "INSERT OR REPLACE INTO task_authorizations VALUES(?,?,?,?,'tasks.write')", task, principal, actor.tenant_id, repo);
  return actor;
}
