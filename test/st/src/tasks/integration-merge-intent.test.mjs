import test from 'node:test';
import assert from 'node:assert/strict';
import {Workspace} from '../../../../dist/agent/workspace.js';
import {GitHub} from '../../../../dist/github/client.js';
import {Redactor} from '../../../../dist/agent/common.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {savedDevelopmentCandidate} from '../../../../dist/tasks/repo/reads.js';
import {setGrant} from '../../../../dist/tasks/grants.js';
import {checkpoint} from '../../../../dist/tasks/checkpoint.js';
import {acceptanceFixture} from '../../../fixtures/acceptance-fixture.mjs';
import {randomWorkspaceId} from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
import { fixture, revalidate, toolCall } from '../../../fixtures/integration-engine.mjs';

test('an overlapping background merge poll cannot replace or block an integration already requested',async t=>{
 const h=await fixture(t,'clean',{failedChecks:1});await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),resume=h.pauseFacts();
 t.after(()=>resume());
 const initial=h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:JSON.parse(task.result).sha,merge_method:'squash'});
 for(let n=0;n<100&&!h.factsEntered;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(h.factsEntered,true);await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();
 assert.equal(h.engine.merging.size,1);resume();assert.equal((await initial).status,'integrating');await Promise.all(h.engine.merging.values());
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,1);
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'integrating');
 assert.equal(copyGet(h.s, "SELECT attempt FROM tasks WHERE id='t'").attempt,2);
});

for(const revoked of [false,true])test(`persisted scoped merge intent refreshes current task-write grants (revoked=${revoked})`,async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 await seed(h.s, "INSERT INTO users VALUES('member','member','fixture-password-hash','project_admin',1)");
 await seed(h.s, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('grant','member','github.com:10','101','project','project_admin',?,'explicit','manual','fixture',?)",JSON.stringify(['tasks.read','tasks.write']),Date.now());
 const operator={id:'member',role:'project_admin',repositories:['101'],context:(await import('../../../../dist/identity/authorization.js')).resolvePrincipalActor(h.s,'member','github.com:10','101')},task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 await revalidate(h,operator,JSON.parse(task.result).sha,'squash');
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 if(revoked)await seed(h.s, "UPDATE scoped_grants SET revoked_at=? WHERE id='grant'",Date.now());
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());
 assert.equal(h.counts().puts,revoked?0:1);
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,revoked?'blocked':'merged');
});

for(const kind of ['task.request','task.development'])test(`${kind} preserves the integrated tree and carries merge intent through fresh QA and PR update`,async t=>{
 const verdict={outcome:'pass',reason:'Verified retained candidate and combined policy check',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
 const h=await fixture(t,'clean',{
  evaluate:(qaCalls,...args)=>qaCalls===2?{outcome:'return',reason:'Verify Manager entry after clean integration',gaps:['Re-verify retained integrated tree via Manager'],residuals:[],core_complete:false,required_evidence_complete:true,acceptable_risk:false}:acceptanceFixture(...args),
  respond:async(body,{pr,called,results})=>{
   if(body.tools.some(x=>x.function.name==='submit_acceptance'))return toolCall('submit_acceptance',verdict);
   if(!pr)return undefined;
   if(body.tools.some(x=>x.function.name==='delegate_role')){
    const result=results.findLast(x=>x?.result_ref);
    return result?toolCall('nominate_delivery',{result_ref:result.result_ref}):toolCall('delegate_role',{role:'dev',purpose:'Verify the retained integrated tree, preserving both features, and push with push_bot_branch.',refs:['task:t']});
   }
   if(body.tools.some(x=>['submit_report','submit_delivery'].includes(x.function.name))){
    const submitName=body.tools.some(x=>x.function.name==='submit_report')?'submit_report':'submit_delivery';
    if(!called.includes('push_bot_branch'))return toolCall('push_bot_branch',{force_with_lease:true,summary:'Verified the integrated candidate while preserving main changes',test_command:'node check.cjs'});
    return toolCall(submitName,{summary:'Verified the integrated candidate while preserving main changes',artifacts:[],evidence:[],unknowns:[]});
   }
   return undefined;
  },
 });
 if(kind==='task.development'){const {roleApi}=await import('../../../../dist/roles/api.js'),{liveRoleConfiguration}=await import('../../../../dist/roles/definition.js');await roleApi(h.s,{id:'operator',role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:(await liveRoleConfiguration(h.s, '101')).revision,enabled:true,controller:{role:'manager',entries:{development:true,request:false,review:true,actions:true}}});}
 const {setGrant}=await import('../../../../dist/tasks/grants.js');const records=new TaskRecords(h.s),row=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 await seed(h.s, "UPDATE tasks SET kind=?,object_number=NULL,input=? WHERE id='t'",kind,JSON.stringify({...JSON.parse(row.input),request:'Preserve both features',contract:(await records.get('t')).contract}));
 if(kind==='task.development')await seed(h.s, "DELETE FROM task_write_grants WHERE task_id='t'");
 if(kind==='task.request')await setGrant(h.s,copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),['pull_request'],'user:operator','Allow PR delivery');
 await h.engine.tick();await Promise.all(h.engine.active.values());let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(task.status,'pr_opened',JSON.stringify({status:task.status,error_code:task.error_code}));const oldHead=JSON.parse(task.result).sha;
 const request=await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},oldHead);assert.equal(request.status,'integrating');
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 if(task.status==='queued'){await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");}
 assert.equal(task.status,'pr_opened',JSON.stringify(copyAll(h.s, "SELECT type,data FROM task_history WHERE type IN ('retry_failure','checkpoint_fault')")));
 const result=JSON.parse(task.result);assert.notEqual(result.sha,oldHead);assert.equal(h.git(['show',result.sha+':other.txt']),'independent feature');assert.equal(h.git(['show',result.sha+':a.txt']),'2');assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'waiting');assert.ok(copyGet(h.s, "SELECT id FROM task_history WHERE type='integration_result'"));assert.ok(copyGet(h.s, "SELECT id FROM task_history WHERE type='merge_candidate_revalidated'"));assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='controller_entry' ORDER BY id DESC LIMIT 1").data).entry,kind==='task.development'?'development':'request');
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());assert.equal(h.counts().puts,1);assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'merged');
});


test('integration replays identical operations but accepts a changed checkpoint within the same attempt',async t=>{
 const {applyIntegration}=await import('../../../../dist/tasks/integration.js');
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),code=await savedDevelopmentCandidate(h.s,'t');
 const integration={id:'checkpoint-retry',state:'pending',source_workspace_id:task.workspace_id,sha:code.local_sha,tree_sha:code.tree_sha,base_tree:code.source_tree};
 const target={...task,claim_token:null,attempt:task.attempt+1,workspace_id:randomWorkspaceId()};await seed(h.s, "UPDATE tasks SET workspace_id=?,attempt=? WHERE id='t'",target.workspace_id,target.attempt);
 const space=new Workspace(h.s,h.manager,target,new Redactor(),async()=>{},()=>{}),gh=new GitHub(h.s,copyGet(h.s, "SELECT * FROM repositories WHERE id='101'"),new Redactor(),async()=>{},h.endpoint);await gh.connect(true);await space.bind(gh,task.head_sha,await h.gitCache.open('101',{url:h.cloneUrl,token:'fixture-token-for-GitHub',commits:[task.head_sha],refs:['refs/heads/main']}),[],'write');
 const first=await applyIntegration(h.s,target,space,task.head_sha,integration);
 assert.equal((await applyIntegration(h.s,target,space,task.head_sha,integration)).result_ref!==undefined,true);
 await seed(h.s, "UPDATE tasks SET input=? WHERE id='t'",JSON.stringify({...JSON.parse(task.input),integration:first}));
 await space.write('repair-checkpoint','repair.txt',Buffer.from('retained progress'));
 await checkpoint(h.s,target,space);
 const next=JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input).integration;
 assert.equal(next.state,'pending');assert.notEqual(next.tree_sha,integration.tree_sha);
 await applyIntegration(h.s,target,space,task.head_sha,next);
 const file=await space.call('read-retained-repair',{type:'workspace_read',path:'repair.txt'});assert.equal(file.content,'retained progress');
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_tools WHERE json_extract(request,'$.request.type')='workspace_integrate'").n,1);
});


test('independent PR merges its accepted head after main advances, retaining both changes without reexecution',async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const before=h.counts(),task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),head=JSON.parse(task.result).sha;h.stalePRBase=true;
 const merged=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:head,merge_method:'merge'});
 assert.equal(merged.merged,true);assert.equal(h.counts().modelCalls,before.modelCalls);assert.equal(h.counts().qaCalls,before.qaCalls);
 assert.equal(h.git(['show',h.main+':a.txt']),'2');assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,0);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='repository_evolved'").data).head_sha,head);
});


test('a reported Git conflict still requests repair while an ordinary main advance does not',async t=>{
 const h=await fixture(t,'conflict',{mergeable:false});await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),head=JSON.parse(task.result).sha;
 const result=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:head,merge_method:'merge'});
 assert.equal(result.status,'integrating');assert.equal(h.counts().puts,0);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='integration_requested'").data).reason,'pull_request_conflict');
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'integrating');
});


test('a legacy SHA fence resumes Manager with retained facts instead of forcing an integration',async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const saved=await savedDevelopmentCandidate(h.s,'t'),started=[];
 await seed(h.s, "UPDATE tasks SET status='needs_replan',error_code='base_branch_changed' WHERE id='t'");h.engine.run=async id=>{started.push(id);};
 await h.engine.tick();await Promise.all(h.engine.active.values());
 assert.deepEqual(started,['t']);assert.deepEqual(await savedDevelopmentCandidate(h.s,'t'),saved);
 const input=JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input);assert.equal(input.manager_feedback.code,'base_branch_changed');assert.equal(input.integration,undefined);
 const facts=(await new TaskRecords(h.s).context('t')).facts;assert.equal(facts.recovery_events[0].code,'base_branch_changed');assert.ok(facts.recovery_events[0].ref.startsWith('task_history:'));assert.equal((await new TaskRecords(h.s).tool('t','read_task_history',{})).observations.some(x=>x.type==='manager_recovery_queued'),true);
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,0);
});

test('publication head divergence preserves candidate and wakes normal Manager to query facts and decide',async t=>{
 let observed=false;
 const h=await fixture(t,'clean',{respond:body=>{
  if(!body.tools.some(x=>x.function.name==='finish_coordination')||body.tools.some(x=>x.function.name==='delegate_role'))return undefined;
  assert.ok(body.tools.some(x=>x.function.name==='finish_coordination'),'normal coordination tools are offered');
  const response=body.messages.filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}}).find(x=>x.remote?.observed_sha);
  if(!response)return toolCall('read_publication_context',{});
  observed=true;assert.equal(response.remote.observed_sha,h.main);assert.ok(response.remote.ref);assert.ok(response.candidate.created_commit);
  return toolCall('finish_coordination',{action:'continue',reason:'Read the publication mismatch; investigate before deciding whether to update this branch.'});
 }});
 await h.engine.tick();await Promise.all(h.engine.active.values());
 const opened=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),openedRes=JSON.parse(opened.result),firstHead=openedRes.sha,writesBefore=h.counts().branchWrites;
 await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},firstHead);
 h.git(['update-ref','refs/heads/'+openedRes.branch,h.main]);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(task.status,'retry_wait');assert.equal(task.phase,'prepare');assert.equal(task.error_code,'branch_head_changed');
 const input=JSON.parse(task.input);assert.ok(input.recovery.tree_sha);assert.equal(input.manager_feedback.discovery.tool,'read_publication_context');assert.equal(h.counts().branchWrites,writesBefore);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(observed,true,JSON.stringify({status:task.status,phase:task.phase,error:task.error_code,history:copyAll(h.s, "SELECT type,data FROM task_history WHERE type IN ('runtime_log','role_assignment_fault','tool_observation') ORDER BY id DESC LIMIT 6")}));assert.equal(task.error_code,'manager_deferred');assert.equal(task.status,'retry_wait');assert.equal(h.counts().branchWrites,writesBefore);
});
