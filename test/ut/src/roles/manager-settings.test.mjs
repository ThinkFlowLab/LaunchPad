import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { roleConfiguration, saveConfiguration, resolveRole, roleAuthority, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { roleConfig, controlled } from '../../../../dist/roles/run.js';
import { captureTaskConfiguration, taskConfiguration } from '../../../../dist/tasks/configuration.js';
import { eventFilters, saveManager } from '../../../../dist/dispatch/settings.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { readPolicy } from '../../../../dist/projects/repo/configuration.js';
// The filters of a project's policy, as the webhook reads them.
const filters = async (store, id) => eventFilters(store, id, await readPolicy(store, id));

const entries = ['development', 'request', 'review', 'actions'];
async function fixture(t) {
  const s = await openStore(':memory:', randomBytes(32)); t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/project','o','a')");
  await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')",s.secrets.seal({value:'fixture-key'},'model:m'));
  await seed(s, "INSERT INTO policies(repository_id,enabled,model_id,actions_failures_enabled,event_filters) VALUES('r',1,'m',0,?)",JSON.stringify({'issue.mention':false,'pull_request.synchronize':false}));
  return s;
}
async function task(s,id,kind) {
  await seed(s, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,\'r\',?,\'queued\',\'fixture\',\'{}\')',id,kind);
  await captureTaskConfiguration(s,id);return copyGet(s, 'SELECT * FROM tasks WHERE id=?',id);
}
for (const format of ['default','legacy','v2']) test(`${format} projects use Manager for new work without changing event sources or saved authority`,async t=>{
  const s=await fixture(t);
  let original;
  if(format==='legacy') original={enabled:false,harnesses:{manager:'process',dev:'process'},roles:[]};
  if(format==='v2') {
    original=await saveConfiguration(s,'r',{expected_revision:0,roles:[{role_id:'manager',permissions:{github_issues:'read',github_contents:'none'}},{role_id:'dev',budget_policy_ref:{id:'bounded',max_turns:6,max_output_tokens:512}}]},'owner');
    original={...original,enabled:false,controller:{role:'manager',entries:Object.fromEntries(entries.map(e=>[e,false]))}};
  }
  if(original)await seedRoleHead(s, 'r', original);
  const before=copyGet(s, "SELECT * FROM policies WHERE repository_id='r'"),raw=copyGet(s, "SELECT value FROM settings WHERE key='roles:r'")?.value;
  const current=(await liveRoleConfiguration(s, 'r'));
  assert.equal(current.enabled,true);assert.ok(entries.every(entry=>current.controller.entries[entry]));
  for(const [i,kind] of ['development.issue','task.request','review.pr','actions.failures'].entries()) {
    const row=await task(s,'new-'+i,kind);
    assert.equal(await controlled(s,row,entries[i]),true);assert.equal((await roleConfig(s,row)).enabled,true);
  }
  assert.equal(copyGet(s, "SELECT value FROM settings WHERE key='roles:r'")?.value,raw,'reading/capturing must not rewrite old revisions');
  assert.deepEqual(copyGet(s, "SELECT * FROM policies WHERE repository_id='r'"),before);
  if(original?.schema===2) {
    assert.deepEqual(current.roles.map(r=>r.permissions),original.roles.map(r=>r.permissions));
    assert.deepEqual(current.roles.map(r=>r.budget_policy_ref),original.roles.map(r=>r.budget_policy_ref));
  }
  // Old clients can echo the retired values, but cannot disable Manager or erase an event's decision.
  const saved=await saveConfiguration(s,'r',{expected_revision:current.revision,enabled:false,controller:{entries:{review:false,actions:false}},roles:[]},'owner');
  assert.equal(saved.enabled,true);assert.ok(entries.every(entry=>saved.controller.entries[entry]));
  assert.deepEqual(copyGet(s, "SELECT * FROM policies WHERE repository_id='r'"),before);
  assert.equal((await liveRoleConfiguration(s, 'r')).revision,saved.revision);
});

test('historical execution snapshots retain their routes while current project defaults ignore retired switches',async t=>{
  const s=await fixture(t),row=await task(s,'old','review.pr'),fixed=await taskConfiguration(s,row);
  fixed.roles.enabled=false;fixed.roles.controller.entries.review=false;
  await seed(s, 'UPDATE task_execution_configs SET snapshot=? WHERE task_id=?',JSON.stringify(fixed),row.id);
  const bytes=copyGet(s, 'SELECT snapshot FROM task_execution_configs WHERE task_id=?',row.id).snapshot;
  await saveConfiguration(s,'r',{expected_revision:0,roles:[]},'owner');
  assert.equal(await controlled(s,row,'review'),false);assert.equal((await roleConfig(s,row)).enabled,false);
  assert.equal(await controlled(s,await task(s,'new','review.pr'),'review'),true);
  assert.equal(copyGet(s, 'SELECT snapshot FROM task_execution_configs WHERE task_id=?',row.id).snapshot,bytes);
});

test('event edits round-trip independently of role and prompt saves; live role permissions still revoke authority',async t=>{
  const s=await fixture(t),before=(await filters(s, 'r'));
  await saveManager(s,'r',{expected_revision:0,prompt:'Handle useful events.'},'owner');
  assert.deepEqual((await filters(s, 'r')),before);
  await saveManager(s,'r',{expected_revision:1,events:{'actions.run_failed':true}},'owner','console');
  assert.equal((await filters(s, 'r'))['actions.run_failed'],true);
  const [generation] = await s.pg.sql`SELECT enabled_at FROM actions_failure_scans WHERE repository_id='r'`;
  assert.ok(generation?.enabled_at);
  await saveConfiguration(s,'r',{expected_revision:0,roles:[]},'owner');
  await saveManager(s,'r',{expected_revision:2,prompt:'Preserve current event choices.'},'owner');
  assert.equal((await filters(s, 'r'))['actions.run_failed'],true);
  await saveManager(s,'r',{expected_revision:3,events:{'actions.run_failed':false}},'owner');
  assert.equal((await filters(s, 'r'))['actions.run_failed'],false);assert.deepEqual((await s.pg.sql`SELECT enabled_at FROM actions_failure_scans WHERE repository_id='r'`)[0],generation);
  assert.equal((await filters(s, 'r'))['issue.mention'],false);
  const snapshot=(await resolveRole(s,'r','manager','actions.failures')).snapshot;
  await saveConfiguration(s,'r',{expected_revision:1,roles:[{role_id:'manager',permissions:{github_issues:'none'}}]},'owner');
  assert.equal(roleAuthority((await liveRoleConfiguration(s, 'r')), snapshot),'capability_revoked');
});
