import test from 'node:test';
import assert from 'node:assert/strict';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {checkpoint} from '../../../../dist/tasks/checkpoint.js';
import {candidateKey,deliveryCandidate,latestRoleCandidate} from '../../../../dist/roles/schedule.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
import { fixture, revalidate } from '../../../fixtures/integration-engine.mjs';

test('a model-phase restart with a pending integration uses one no_changes source identity',async t=>{
 const h=await fixture(t,'unchanged'),task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),snapshot=await h.space.artifact('before-crash');
 const input={...JSON.parse(task.input),snapshot_sha:h.main,snapshot_tree:snapshot.tree_sha,source_tree:snapshot.tree_sha,integration:{id:'fixture',state:'applied',target_base:h.main}};
 await seed(h.s, "UPDATE tasks SET phase='model',input=? WHERE id='t'",JSON.stringify(input));
 // A checkpoint changes the persisted integration to pending. A process restart retains phase=model.
 await checkpoint(h.s,{...task,input:JSON.stringify(input)},h.space);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input).integration.state,'pending');
 assert.notEqual(task.head_sha,h.main);await h.engine.tick();await Promise.all(h.engine.active.values());
 const result=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(result.status,'completed',JSON.stringify(result));
 const role=await latestRoleCandidate(h.s,'t'),delivery=deliveryCandidate((await new TaskRecords(h.s).get('t')).candidate);
 assert.equal(role.kind,'no_changes');assert.equal(role.source_ref,'commit:'+task.head_sha);
 assert.equal(delivery.source_ref,role.source_ref);assert.equal(candidateKey(delivery),candidateKey(role));
 assert.equal(h.counts().branchWrites,0);assert.equal(h.counts().qaCalls,1);
});

for(const mode of ['clean','conflict','semantic'])test(`full engine ${mode}: stale-base publication, integration, fresh QA and authorized merge`,async t=>{
 const h=await fixture(t,mode);await h.engine.tick();await Promise.all(h.engine.active.values());
 let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(task.status,'pr_opened',JSON.stringify({status:task.status,error_code:task.error_code}));assert.equal(h.counts().puts,0);
 h.stalePRBase=true; // GitHub PR metadata deliberately lags the live default-branch ref.
 const before=h.counts().modelCalls,result=await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},JSON.parse(task.result).sha,'squash');
 assert.equal(result.status,'integrating');assert.equal(result.merged,false);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 if(mode==='semantic'&&task.status==='queued'){await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");}
 assert.ok(['completed','pr_opened'].includes(task.status),JSON.stringify({status:task.status,error_code:task.error_code}));
 if(process.env.DEBUG_INTEGRATION)console.error(mode,h.counts(),copyAll(h.s, "SELECT data FROM task_history WHERE type IN ('integration_result','integration_validation')").map(r=>JSON.parse(r.data)),copyAll(h.s, 'SELECT id,role,sequence FROM role_instances'));
 if(mode==='clean')assert.equal(h.counts().modelCalls,before,'clean integration should not ask the developer to reimplement');
 else{assert.equal(copyGet(h.s, 'SELECT sequence FROM role_instances WHERE id=?',h.dev).sequence,2);assert.ok(h.counts().modelCalls>before);}
 assert.equal(h.counts().qaCalls,mode==='semantic'?3:2,'new integrated candidate needs fresh QA');
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging?.values()||[]);
 assert.equal(h.counts().puts,1);assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='repository_evolved'").n,1);
 if(process.env.DEBUG_INTEGRATION)console.error(mode,h.counts(),copyAll(h.s, "SELECT data FROM task_history WHERE type IN ('integration_result','integration_validation')").map(r=>JSON.parse(r.data)),copyAll(h.s, 'SELECT id,role,sequence FROM role_instances'));
 if(mode==='clean')assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 if(mode==='semantic')assert.equal(h.git(['show',h.main+':b.txt']),'2');
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'merged');
});

test('QA return after an existing PR resumes Manager/Dev and updates that PR before merging',async t=>{
 const h=await fixture(t,'qa-return');await h.engine.tick();await Promise.all(h.engine.active.values());
 const original=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),first=JSON.parse(original.result);
 await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},first.sha);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 const returned=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(returned.status,'queued');assert.notEqual(returned.error_code,'acceptance_publication_changed');assert.equal(h.counts().puts,0);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 const repaired=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.ok(['completed','pr_opened'].includes(repaired.status),JSON.stringify({status:repaired.status,error_code:repaired.error_code}));
 assert.equal(JSON.parse(repaired.result).pr_number,first.pr_number);assert.notEqual(JSON.parse(repaired.result).sha,first.sha);
 assert.equal(h.counts().qaCalls,3);assert.ok(h.counts().modelCalls>0);assert.equal(copyGet(h.s, 'SELECT count(*) n FROM bot_pull_requests').n,1);
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());
 assert.equal(h.counts().puts,1);assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 assert.equal(h.git(['show',h.main+':regression.cjs']),'module.exports=1;');
});

for(const decision of ['continue_retry','investigate'])test(`three failed CI integrations notify Manager, which can ${decision}`,async t=>{
 const h=await fixture(t,'clean',{failedChecks:3,retryDecision:decision});await h.engine.tick();await Promise.all(h.engine.active.values());
 // Three actual failed CI attempts; a main advance adds no extra execution.
 for(let attempt=0;attempt<3;attempt++){
  const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
  const result=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:JSON.parse(task.result).sha,merge_method:'merge'});
  assert.equal(result.status,'integrating');await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 }
 const reports=copyAll(h.s, "SELECT data FROM task_history WHERE type='retry_report'").map(r=>JSON.parse(r.data));assert.deepEqual(reports.map(r=>r.count),[3]);
 const decided=copyGet(h.s, "SELECT data FROM task_history WHERE type='retry_decision'");assert.equal(JSON.parse(decided.data).action,decision);
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.ok(['completed','pr_opened'].includes(task.status),JSON.stringify({status:task.status,error_code:task.error_code}));
 assert.equal(copyGet(h.s, "SELECT sequence FROM role_instances WHERE id=?",h.dev).sequence,decision==='investigate'?2:1);
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());assert.equal(h.counts().puts,1);
});
