import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { managementFixture, query, command, settled } from '../../../fixtures/management-fixture.mjs';
import { managerSection, repository } from '../../../fixtures/helpers.mjs';
import { resolveActor, resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { ManagementAgent } from '../../../../dist/management/agent.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { executionModel, taskConfiguration } from '../../../../dist/tasks/configuration.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { settleManagementState } from '../../../../dist/management/storage.js';
import { messagesChanged } from '../../../../dist/management/repo.js';
import { commands as catalogCommands } from '../../../../dist/management/catalog.js';
import { batchBytes } from '../../../../dist/agent/tool-context.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, auditAll, copyAll } from '../../../fixtures/identity-copies.mjs';
import { TaskError } from '../../../../dist/agent/common.js';
const project={project_id:'101'},workflow={...project,workflow_id:'review.issue'},task={...project,task_id:'blocked'};
const service=h=>new ManagementService(h.store,new RuleService(h.store),new TaskCommands(h.store));

test('scoped facts, original logs and revisions agree with legacy API; forged actors and unknown fields never confer authority',async t=>{
  const {h,admin,member}=await managementFixture(t),single=await member('single',{repository_ids:['101']}),whole=await member('whole',{organization_ids:['10']}),ordinary=await member('ordinary',{});
  assert.deepEqual((await query(single.client,'list_projects')).value.projects.map(p=>p.id),['101']);
  assert.deepEqual((await query(whole.client,'list_projects')).value.projects.map(p=>p.id).sort(),['101','102']);
  assert.deepEqual((await query(ordinary.client,'list_projects')).value.projects,[]);
  assert.equal((await query(admin,'list_projects')).value.projects.length,3);
  for(const client of [single.client,whole.client,ordinary.client])assert.equal((await query(client,'get_task',{project_id:'201',task_id:'foreign'})).status,403);
  const read=(await query(single.client,'get_task',task)).value,legacy=(await single.client('/api/tasks/blocked')).value;
  assert.equal(read.task.status,legacy.task.status);assert.equal(read.task.error_code,'environment_not_ready');assert.ok(read.runs_url);assert.ok(read.allowed_next_steps.includes('task.retry'));
  const logs=(await query(single.client,'get_task',task,{section:'logs',limit:1})).value;
  assert.equal(logs.logs[0].source_ref,'task_logs:log-blocked');assert.ok(logs.logs[0].content.includes('Project computer is stopped'));
  assert.equal((await query(single.client,'get_task',task,{section:'source',source:'project_memories:foreign:1'})).status,404);
  assert.equal((await single.client('/api/management/query','POST',{operation:'list_projects',target:{},arguments:{},actor:{capabilities:['*'],tenant_id:'other'}})).status,400);
  assert.equal((await command(admin,'project.update',task,{review_enabled:true},'wrong-revision-resource',read.revision)).value.error,'invalid_management_target');
  const actor=resolveActor(h.store,single.client.cookie().slice('bot_session='.length));
  await assert.rejects(()=>service(h).query({...actor},{operation:'list_projects',target:{},arguments:{}}),{code:'untrusted_actor'});
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,2);
});

test('configuration commands execute normally, conflict without overwrite, replay the same result, and a repository .bot/ file overrides nothing',async t=>{
  const {h,admin}=await managementFixture(t),before=(await query(admin,'get_effective_config',project)).value;
  const bytes=Buffer.byteLength(JSON.stringify(before));
  assert.ok(bytes<=batchBytes,`The default effective configuration must fit the tool budget (${bytes} > ${batchBytes}); the query cannot page its omitted content.`);
  const result=await command(admin,'manager.update',project,{prompt:'New default'},'save-one',before.revision);
  assert.equal(result.status,201);assert.equal(result.value.state,'succeeded');assert.equal(result.value.channel,'api');assert.equal(result.value.result.diff.after.prompt,'New default');assert.equal(result.value.result.effect,'future_tasks');assert.equal(result.value.result.configuration_url,'#/projects/101/roles?tab=manager');
  assert.deepEqual((await command(admin,'manager.update',project,{prompt:'New default'},'save-one',before.revision)).value,result.value);
  const conflicting=await command(admin,'manager.update',project,{prompt:'Stale value'},'stale',before.revision);assert.equal(conflicting.status,409);assert.equal(conflicting.value.error,'management_revision_conflict');
  assert.deepEqual(conflicting.value.detail,{current_revision:(await query(admin,'get_effective_config',project)).value.revision});
  assert.equal((await managerSection(admin,'101')),'New default');
  assert.equal((await command(admin,'manager.update',project,{prompt:'Different payload'},'save-one',before.revision)).value.error,'idempotency_conflict');
  await seed(h.store, 'INSERT INTO repository_rule_sources(repository_id,sha,files,updated_at) VALUES(?,?,?,?)','101','a'.repeat(40),JSON.stringify({'.bot/rules/issue-review.md':'Repository rule'}),new Date().toISOString());
  // The repository's .bot/ files are no longer read (#935): the Manager prompt is the rule.
  const saved=await command(admin,'manager.update',project,{prompt:'Console text'});
  assert.equal(saved.value.result.effect,'future_tasks');assert.equal(saved.value.result.effective,true);assert.equal(saved.value.result.configuration_url,'#/projects/101/roles?tab=manager');
  const effective=(await query(admin,'get_effective_config',project)).value.manager.prompt;assert.equal(effective.source,'console');assert.equal(effective.effective,'Console text');
  assert.equal((await h.store.pg.sql`SELECT to_regclass('management_approvals') AS name`)[0].name, null);
  assert.equal((await query(admin,'list_audit',project)).value.audit.filter(r=>r.state==='succeeded'&&r.operation==='manager.update').length,2);
  const eventsOnly=await command(admin,'manager.update',project,{events:{'issue.opened':false}},'events-only');
  assert.equal(eventsOnly.value.state,'succeeded');assert.equal(eventsOnly.value.result.configuration_url,'#/projects/101/basic');
  const rulesOnly=await command(admin,'manager.update',project,{standing_rules:[]},'rules-only');
  assert.equal(rulesOnly.value.state,'succeeded');assert.equal(rulesOnly.value.result.configuration_url,'#/projects/101/roles?tab=manager');
});

test('disabled projects save review and development defaults without enabling execution',async t=>{
  const {h,admin,member}=await managementFixture(t),single=await member('project-admin',{repository_ids:['101']});
  assert.equal((await single.client('/api/repositories/101/policy','PATCH',{enabled:false})).status,200);
  const count=copyGet(h.store, 'SELECT count(*) n FROM tasks').n;
  assert.deepEqual((await query(single.client,'get_effective_config',project)).value.task_creation,{allowed:false,reason:'project_disabled'});
  for(const key of ['development_enabled','review_enabled']){
    await seed(h.store, `UPDATE policies SET ${key}=0 WHERE repository_id='101'`);
    const saved=await single.client('/api/repositories/101/policy','PATCH',{[key]:true});
    assert.equal(saved.status,200,JSON.stringify(saved.value));assert.equal(saved.value.policy[key],1);assert.equal(saved.value.policy.enabled,0);
    assert.equal(saved.value.management.state,'succeeded');
    assert.equal(copyGet(h.store, "SELECT * FROM policies WHERE repository_id='101'")[key],1);
    const managed=await command(single.client,'project.update',project,{[key]:false});
    assert.equal(managed.value.state,'succeeded');assert.equal(managed.value.result.policy.enabled,0);assert.equal(managed.value.result.policy[key],0);
  }
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,count,'saving defaults does not create work');
  const create=await command(single.client,'task.create',project,{request:'Inspect facts',contract:{goal:'Inspect facts',scope:['project'],criteria:['Cite records'],endpoint:'report'}});
  assert.equal(create.status,409);assert.equal(create.value.error,'project_disabled');
  const retry=await single.client('/api/tasks/blocked/retry','POST',{});assert.equal(retry.status,409);assert.equal(retry.value.error,'project_disabled');
  assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='blocked'").status,'waiting_environment');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,count);
  assert.equal((await admin('/api/repositories/101/policy','PATCH',{enabled:true})).value.policy.enabled,1);
  assert.deepEqual((await query(admin,'get_effective_config',project)).value.task_creation,{allowed:true,reason:null});
  assert.equal((await admin('/api/repositories/101/policy','PATCH',{enabled:false})).value.policy.enabled,0);
});

test('concurrent writes commit one revision; task commands create only one business task, append instructions and invalidate obsolete acceptance explicitly',async t=>{
  const {h,admin}=await managementFixture(t),rev=(await query(admin,'get_effective_config',project)).value.revision;
  const writes=await Promise.all(['a','b'].map(text=>command(admin,'manager.update',project,{prompt:text},text,rev)));
  assert.deepEqual(writes.map(r=>r.status).sort(),[201,409]);
  const winner=writes.findIndex(r=>r.status===201),loser=['a','b'][1-winner];
  assert.equal(writes[winner].value.state,'succeeded');
  assert.equal(writes[1-winner].value.error,'management_revision_conflict');
  const replayConflict=await command(admin,'manager.update',project,{prompt:loser},loser,rev);
  assert.equal(replayConflict.status,409);
  assert.deepEqual(replayConflict.value,writes[1-winner].value);
  const saved=await h.store.pg.sql`SELECT content FROM manager_revisions WHERE repository_id='101'`;
  assert.deepEqual(saved.map(row=>row.content),[['a','b'][winner]]);
  // Another process has committed a different policy field and the local projection has yet to catch up.
  await h.store.pg.sql`UPDATE policies SET base_branch='release/next' WHERE repository_id='101'`;
  const patched=await admin('/api/repositories/101/policy','PATCH',{review_language:'zh'});
  assert.equal(patched.status,200,JSON.stringify(patched.value));
  const [policy]=await h.store.pg.sql`SELECT base_branch,review_language FROM policies WHERE repository_id='101'`;
  assert.deepEqual({...policy},{base_branch:'release/next',review_language:'zh'});
  const args={request:'Write a bounded report',contract:{goal:'Inspect current state',scope:['project 101'],criteria:['Cite original facts'],endpoint:'report'}};
  const first=await command(admin,'task.create',project,args,'new-work');assert.equal(first.value.state,'succeeded');
  const replay=await command(admin,'task.create',project,args,'new-work',first.value.expected_revision);assert.deepEqual(replay.value,first.value);assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,3);
  const id=first.value.result.id;assert.equal(copyGet(h.store, 'SELECT kind FROM tasks WHERE id=?',id).kind,'task.request');assert.ok(copyGet(h.store, 'SELECT * FROM task_authorizations WHERE task_id=?',id));
  const record=new TaskRecords(h.store),snapshot=JSON.stringify((await record.get(id)).contract);
  assert.equal((await command(admin,'task.instructions',{...project,task_id:id},{instruction:'Cite the raw log link'})).value.state,'succeeded');
  assert.equal(JSON.stringify((await record.get(id)).contract),snapshot);assert.equal(copyGet(h.store, "SELECT count(*) n FROM task_history WHERE task_id=? AND type='supplemental_instruction'",id).n,1);
  const candidate=await record.submit(id,[{kind:'report',reference:'report',version:'v1'}],[],{});const previous=(await record.get(id)).revision;
  const changed=await command(admin,'task.contract',{...project,task_id:id},{contract:{...args.contract,goal:'A revised goal'}});assert.equal(changed.value.state,'succeeded');assert.equal((await record.get(id)).revision,previous+1);assert.equal((await record.get(id)).candidate,null);assert.equal((await record.get(id)).acceptance,null);
  await assert.rejects(()=>record.decide(id,candidate.id,previous,{outcome:'pass',reason:'Old',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true}),/stale_acceptance/);
  for(const operation of ['task.pause','task.retry','task.cancel'])assert.equal((await command(admin,operation,task)).value.state,'succeeded');
  assert.equal((await query(admin,'get_task',task)).value.task.status,'cancelled');
});

// A task's revision moves with what a person reads and acts on, not with the run clock or the copy version every UPDATE
// bumps; a console command on a task that moved between the console's read and the command's check reads it again.
test('a task revision ignores the run clock and copy version, and the console reads a task that moved meanwhile again',async t=>{
  const {h,admin}=await managementFixture(t),revision=async()=>(await query(admin,'get_task',task)).value.revision;
  const before=await revision();
  await h.store.pg.sql`UPDATE tasks SET active_since=now(),runtime_complete=false WHERE id='blocked'`;
  assert.equal(await revision(),before);
  const read=ManagementService.prototype.taskRevision;let moved=0;
  t.mock.method(ManagementService.prototype,'taskRevision',async function(target){
    const value=await read.call(this,target);
    if(!moved++)await seed(h.store,"UPDATE tasks SET summary='Inspect task facts again' WHERE id='blocked'");
    return value;
  });
  const paused=await admin('/api/tasks/blocked/pause','POST',{});
  assert.equal(paused.value.management?.state,'succeeded',JSON.stringify(paused.value));
  assert.ok(moved>=3,'the console read the moved task again');
  assert.equal((await query(admin,'get_task',task)).value.task.status,'paused');
});

test('an unsupported task endpoint is refused with the accepted values and creates nothing (#1560)',async t=>{
  const {h,admin}=await managementFixture(t);
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='101'");
  // The command schema the model reads states the values and the development mapping, so one call can choose correctly.
  const endpoint=catalogCommands['task.create'].arguments.properties.contract.properties.endpoint;
  assert.deepEqual(endpoint.enum,undefined,'the shared contract keeps a free string so legacy endpoints stay revisable');
  for(const value of ['report','review','reviewable_pull_request'])assert.match(endpoint.description,new RegExp(value));
  assert.match(endpoint.description,/development/i);
  assert.match(catalogCommands['task.create'].description,/reviewable_pull_request/);
  const count=copyGet(h.store, 'SELECT count(*) n FROM tasks').n;
  const guessed=await command(admin,'task.create',project,{request:'Fix the card link',intent:'development',contract:{goal:'Fix the card link',scope:['static/channels.js'],criteria:['The card link opens'],endpoint:'pull_request'}},'endpoint-guess');
  assert.equal(guessed.value.state,'failed');
  assert.equal(guessed.value.result.error,'invalid_task_endpoint');
  assert.equal(guessed.value.result.field,'contract.endpoint');
  assert.deepEqual(guessed.value.result.detail.accepted,['report','review','reviewable_pull_request']);
  assert.match(guessed.value.result.detail.message,/reviewable_pull_request/);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,count,'a refused endpoint creates no task');
  // The same request with the value the refusal named succeeds and stores it.
  const corrected=await command(admin,'task.create',project,{request:'Fix the card link',intent:'development',contract:{goal:'Fix the card link',scope:['static/channels.js'],criteria:['The card link opens'],endpoint:'reviewable_pull_request'}},'endpoint-corrected');
  assert.equal(corrected.value.state,'succeeded',JSON.stringify(corrected.value));
  assert.equal((await new TaskRecords(h.store).get(corrected.value.result.id)).contract.endpoint,'reviewable_pull_request');
  // intent and endpoint must agree, and that refusal names the values too.
  const mismatched=await command(admin,'task.create',project,{request:'Write a report',intent:'development',contract:{goal:'Write a report',scope:['project 101'],criteria:['Cite original facts'],endpoint:'report'}},'endpoint-mismatch');
  assert.equal(mismatched.value.result.error,'invalid_task_endpoint');
  assert.deepEqual(mismatched.value.result.detail.accepted,['report','review','reviewable_pull_request']);
});

test('run configuration stays pinned; explicit adoption ends the old run and uses a new execution revision',async t=>{
  const {h,admin}=await managementFixture(t),row=copyGet(h.store, "SELECT * FROM tasks WHERE id='blocked'");
  const original=await executionModel(h.store,row);const before=await taskConfiguration(h.store,row);
  const rejected=await command(admin,'project.update',project,{test_command:'npm test'});assert.equal(rejected.status,400);assert.equal(rejected.value.error,'unexpected_management_field');
  await command(admin,'project.update',project,{base_branch:'release/v1'});
  assert.deepEqual(await executionModel(h.store,row),original);assert.deepEqual(await taskConfiguration(h.store,row),before);
  await command(admin,'task.pause',task);const adopted=await command(admin,'task.adopt-config',task);assert.equal(adopted.value.state,'succeeded');
  await executionModel(h.store,copyGet(h.store, "SELECT * FROM tasks WHERE id='blocked'"));
  assert.equal(copyGet(h.store, "SELECT revision FROM task_execution_configs WHERE task_id='blocked'").revision,2);
  assert.notDeepEqual(await taskConfiguration(h.store,row),before);
});

test('changing defaults affects newly created tasks while a queued task retains its captured console defaults',async t=>{
  const {h,admin}=await managementFixture(t),args={request:'Inspect facts',contract:{goal:'Inspect facts',scope:['project'],criteria:['Cite original records'],endpoint:'report'}};
  const first=(await command(admin,'task.create',project,args,'before-default-change')).value.result.id;
  const before=await taskConfiguration(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',first));assert.ok(before);
  const roleRev=(await query(admin,'get_effective_config',project)).value.roles.revision;
  await command(admin,'roles.update',project,{expected_revision:roleRev,enabled:true,roles:[{role_id:'reviewer',persona_prompt:'A new default for future tasks'}]});
  const second=(await command(admin,'task.create',project,args,'after-default-change')).value.result.id;
  assert.deepEqual(await taskConfiguration(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',first)),before);
  const next=await taskConfiguration(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',second));assert.equal(next.roles.roles.find(r=>r.role_id==='reviewer').persona_prompt,'A new default for future tasks');
  const records=new TaskRecords(h.store),candidate=await records.submit(first,[{kind:'report',reference:'r',version:'tree'}],[],{});
  await command(admin,'task.pause',{...project,task_id:first});await command(admin,'task.adopt-config',{...project,task_id:first});
  const revised=await records.submit(first,[{kind:'report',reference:'r',version:'tree'}],[],{});assert.notEqual(candidate.id,revised.id);
});

test('commands execute directly: a leftover approval policy holds nothing back, the approval endpoint is gone and a waiting command never runs',async t=>{
  const {h,admin,member}=await managementFixture(t),single=await member('single',{repository_ids:['101']});
  // A policy written by an older version is no longer read: the authorized operator's command runs at once.
  await seed(h.store, "INSERT INTO management_policies(tenant_id,approval_operations) VALUES('github.com:10','[\"manager.update\",\"tasks.write\"]')");
  const direct=await command(single.client,'manager.update',project,{prompt:'Saved without approval'},'direct');
  assert.equal(direct.value.state,'succeeded',JSON.stringify(direct.value));assert.equal(await managerSection(admin,'101'),'Saved without approval');
  assert.equal((await h.store.pg.sql`SELECT to_regclass('management_approvals') AS name`)[0].name, null);
  assert.equal((await admin('/api/management/commands/'+direct.value.id+'/approval','POST',{parameter_hash:direct.value.parameter_hash,expected_revision:direct.value.expected_revision,decision:'approve'})).status,404);
  // Authorization is still the operator's own: a deactivated user cannot submit.
  await admin('/api/users/'+single.id,'PATCH',{active:false});
  const denied=await command(single.client,'manager.update',project,{prompt:'Must not save'},'revoked',direct.value.after_revision);
  assert.ok(denied.status>=400||denied.value.state==='failed');assert.equal(await managerSection(admin,'101'),'Saved without approval');
  // A command left waiting for approval by an older version ends as failed on startup and is never executed.
  const before=copyGet(h.store, "SELECT status FROM tasks WHERE id='blocked'").status;
  await seed(h.store, `INSERT INTO management_commands(id,principal_id,tenant_id,project_id,channel,operation,target,arguments,expected_revision,idempotency_key,parameter_hash,authorization_revision,execution_fence,source_conversation,source_message,state,before_revision,created_at,updated_at)
    VALUES('legacy-waiting',?,'github.com:10','101','web','task.pause',?,'{}','r','legacy-key','h',1,'f','fixture','legacy','awaiting_approval','r','2026-01-01','2026-01-01')`,direct.value.principal_id,JSON.stringify(task));
  await settleManagementState(h.store);
  const retired=copyGet(h.store, "SELECT * FROM management_commands WHERE id='legacy-waiting'");
  assert.equal(retired.state,'failed');assert.equal(JSON.parse(retired.result).error,'approval_retired');
  assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='blocked'").status,before);
  assert.ok((await auditAll(h.store, 'SELECT * FROM audit')).some(row=>Object.values(row).includes('management.failed')&&Object.values(row).includes('legacy-waiting')));
});

test('pending commands stop on project, installation, credentials or authorization changes; unknown effects reconcile without repeating creation',async t=>{
  const {h,admin}=await managementFixture(t),svc=service(h),actor=resolveActor(h.store,admin.cookie().slice('bot_session='.length));
  let sent=0,found=null;
  svc.register('knowledge.revise',{execute:async()=>{sent++;throw new Error('connection dropped after write');},reconcile:async()=>found});
  const rev=await svc.revision(project),input={operation:'knowledge.revise',target:project,arguments:{id:'fixture-entry',revision:1,body:'Updated knowledge'},expected_revision:rev,idempotency_key:'uncertain',source_conversation:'fixture',source_message:'uncertain'};
  const unknown=await svc.submit(actor,input);assert.equal(unknown.state,'unknown');assert.equal(sent,1);
  assert.equal((await svc.submit(actor,input)).state,'unknown');assert.equal(sent,1);
  assert.equal((await svc.resume(actor,unknown.id)).state,'unknown');assert.equal(sent,1);
  await seed(h.store, "UPDATE management_commands SET state='executing' WHERE id=?",unknown.id);
  found={registered:true,external_id:'schedule-1'};assert.equal((await svc.resume(actor,unknown.id)).state,'succeeded');assert.equal(sent,1);
  for(const mutation of [()=>seed(h.store, "UPDATE policies SET enabled=0 WHERE repository_id='101'"),async()=>await seed(h.store, "UPDATE installed_repositories SET installed=0 WHERE repository_id='101'")]){
    await mutation();await assert.rejects(()=>svc.submit(actor,{...input,idempotency_key:'deny-'+Math.random()}));
    await seed(h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");await seed(h.store, "UPDATE installed_repositories SET installed=1 WHERE repository_id='101'");
  }
  assert.equal((await command(admin,'knowledge.revise',project,{id:'entry',revision:1,body:'Updated'})).value.result.error,'manager_unavailable');
});

test('persistent conversations execute actual model tools, replay messages and survive reconnect without a second write',async t=>{
  const {h,admin,requests,member}=await managementFixture(t),created=await admin('/api/management/conversations','POST',{scope:'project:101'}),conversation=created.value.conversation.id;
  // A turn's end commits with its done event: even with a done event written late, a reader that sees the turn completed
  // has every event up to next_after.
  const event=ManagementAgent.prototype.event;t.after(()=>{ManagementAgent.prototype.event=event;});
  ManagementAgent.prototype.event=function(message,type,data){if(type!=='done')return event.call(this,message,type,data);setTimeout(()=>event.call(this,message,type,data),300);};
  const body={source_message:'message-1',content:'更新任务默认提示词'};
  const sent=await admin('/api/management/conversations/'+conversation+'/messages','POST',body);assert.equal(sent.status,201);
  const result=await settled(admin,conversation,sent.value.id);assert.equal(result.messages[0].state,'completed');assert.equal(result.events.at(-1).type,'done');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM management_commands WHERE source_conversation=?",conversation).n,1);
  assert.equal((await admin('/api/management/conversations/'+conversation+'/messages','POST',body)).value.id,sent.value.id);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM management_commands WHERE source_conversation=?",conversation).n,1);assert.ok(result.events.some(e=>e.type==='tool_result'&&e.data.result.state==='succeeded'));
  assert.ok(!JSON.stringify(requests).includes('fixture-provider-key'));
  // The assistant is not told about a repository .bot/ layer: none exists since #935, and a workflow.update takes effect.
  const system=requests[0].messages[0].content;assert.doesNotMatch(system,/\.bot\b/);assert.match(system,/pull request adding or changing repository skills \(\.agents\/skills\/\)/);
  // Built-in Actions Schedule Guard supersedes the old hardcoded nightly workflow-dispatch schedule example; assistant reminds users before creating duplicate schedules and understands empty-input event_branch_mismatch auto-skip.
  assert.doesNotMatch(system,/POST \/actions\/workflows\/nightly\.yml\/dispatches/);assert.match(system,/Actions Schedule Guard[\s\S]*empty-input workflow_dispatch[\s\S]*event_branch_mismatch[\s\S]*get_actions_schedule_guard[\s\S]*event_branch_mismatch_jobs[\s\S]*DO NOT create a duplicate/);assert.match(system,/# Late scheduled workflow runs[\s\S]*event_branch_mismatch[\s\S]*cancel-in-progress: false[\s\S]*no queue: max[\s\S]*When a periodic test or report\s+workflow has `queue: max`, recommend removing it and say why/);
  // #1123: a flow is explained from the project's own Manager prompt and changed only after a confirmed before/after flowchart.
  assert.match(system,/# Explaining and changing how the bot works[\s\S]*「当前流程」[\s\S]*「修改后流程」[\s\S]*Save only after the user confirms[\s\S]*manager\.update/);
  assert.equal(result.events.find(e=>e.type==='tool_result'&&e.data.result.state==='succeeded').data.result.result.effective,true);
  const starts=result.events.filter(e=>e.type==='model_start');assert.deepEqual(starts.map(e=>e.data.turn),[0,1,2]);
  for(const call of result.events.filter(e=>e.type==='tool_call')){
    assert.ok(call.data.call_id);
    const receipt=result.events.find(e=>e.type==='tool_result'&&e.data.call_id===call.data.call_id);
    assert.ok(receipt);assert.ok(receipt.sequence>call.sequence);
  }
  const other=await member('other',{repository_ids:['101']});assert.equal((await other.client('/api/management/conversations/'+conversation)).status,404);
  const last=result.next_after;assert.deepEqual((await admin('/api/management/conversations/'+conversation+'/events?after='+last)).value.events,[]);
});

test('stopping a stream before a tool call prevents writes; model faults are explicit and durable',async t=>{
  const {h,admin,requests,modelState}=await managementFixture(t);
  const conversation=(await admin('/api/management/conversations','POST',{scope:'project:101'})).value.conversation.id;
  let release;modelState.gate=new Promise(r=>release=r);
  const sent=(await admin('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'stop-before-tool',content:'更新任务默认提示词'})).value;
  for(let i=0;i<100&&!requests.length;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal((await admin('/api/management/conversations/'+conversation+'/messages/'+sent.id+'/stop','POST',{})).value.state,'stopped');
  release();modelState.gate=null;await new Promise(r=>setTimeout(r,50));
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM management_commands WHERE source_conversation=?',conversation).n,0);
  modelState.failure=503;
  const failure=(await admin('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'provider-failed',content:'任务为什么没继续'})).value;
  const events=await settled(admin,conversation,failure.id);assert.equal(events.messages.find(m=>m.id===failure.id).state,'failed');assert.ok(events.events.some(e=>e.type==='error'&&e.data.error==='model_http_503'));
});

test('console conversation titles and activity stay within the current authorization revision', async t => {
  const {h,member,titleRequests,modelState}=await managementFixture(t);
  const reader=await member('title-reader',{repository_ids:['101']});
  const collection='/api/management/conversations';
  const first=(await reader.client(collection,'POST',{scope:'project:101'})).value.conversation;
  const second=(await reader.client(collection,'POST',{scope:'project:101'})).value.conversation;
  assert.equal(first.last_activity_at,first.created_at);
  assert.equal(first.title,null);

  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  t.after(release);
  modelState.titleRespond=async(_body,res)=>{
    await gate;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'  排查项目电脑状态  '}}]}));
  };
  const body={source_message:'first-question',content:'任务为什么没有继续？'};
  const sent=(await reader.client(collection+'/'+first.id+'/messages','POST',body)).value;
  const page=await settled(reader.client,first.id,sent.id);
  assert.equal(page.messages.at(-1).state,'completed');
  assert.equal(page.title_pending,true);
  assert.equal(page.conversation.title,null);
  assert.equal(page.conversation.last_activity_at,page.messages.at(-1).updated_at);
  assert.deepEqual((await reader.client(collection)).value.conversations.map(c=>c.id),[first.id,second.id]);
  assert.equal((await reader.client(collection+'/'+first.id+'/messages','POST',body)).value.replayed,true);

  release();
  const stream=await fetch(h.admin+collection+'/'+first.id+'/events?stream=1',{headers:{Cookie:reader.client.cookie()}});
  assert.equal(stream.status,200);
  await stream.text();
  const named=(await reader.client(collection)).value.conversations[0];
  assert.equal(named.title,'排查项目电脑状态');
  assert.equal(named.last_activity_at,page.conversation.last_activity_at);
  assert.equal(titleRequests.length,1);
  assert.deepEqual(JSON.parse(titleRequests[0].messages[1].content),{request:body.content});
  assert.equal(titleRequests[0].tools,undefined);

  await seed(h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?',reader.id);
  const reopened=(await reader.client(collection+'/'+first.id)).value;
  assert.deepEqual(reopened.messages,[]);
  assert.equal(reopened.conversation.title,null);
  assert.equal(reopened.conversation.last_activity_at,first.created_at);
});

test('read-only grants cannot write through either API or agent, and revocation hides old conversation facts',async t=>{
  const {h,admin,member}=await managementFixture(t),reader=await member('reader',{repository_ids:['101']});
  await seed(h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=?",reader.id);
  assert.equal((await query(reader.client,'get_task',task)).status,201);
  assert.deepEqual((await query(reader.client,'get_effective_config',project)).value.task_creation,{allowed:false,reason:'capability_forbidden'});
  assert.equal((await command(reader.client,'task.pause',task)).status,403);
  assert.equal((await reader.client('/api/tasks/blocked/pause','POST',{})).status,403);
  const conversation=(await reader.client('/api/management/conversations','POST',{scope:'project:101'})).value.conversation.id;
  const sent=(await reader.client('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'read-only',command:{operation:'task.pause',target:task,arguments:{},expected_revision:(await query(reader.client,'get_task',task)).value.revision}})).value;
  const history=await settled(reader.client,conversation,sent.id);assert.equal(history.messages[0].state,'failed');assert.ok(history.events.some(e=>e.type==='tool_error'&&e.data.error==='capability_forbidden'));
  await admin('/api/project-admin-assignments','PUT',{user_id:reader.id,repository_ids:['201']});
  assert.equal((await reader.client('/api/management/conversations/'+conversation)).status,403);
});

test('direct commands recheck credentials and withdrawn grants before executing',async t=>{
  const {h,admin,a,member}=await managementFixture(t),operator=await member('operator',{repository_ids:['101']});
  const credentials=copyGet(h.store, 'SELECT credentials FROM accounts WHERE id=?',a.id).credentials;
  const mutations=[
    {expected:'account_credentials_revoked',apply:async()=>await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',h.store.secrets.seal({},'account:'+a.id),a.id),restore:async()=>await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',credentials,a.id)},
    // An installation change before submission is simply the context the command runs in; the execution fence still stops a
    // reconciliation whose context changed after submission (see the pending-command test above).
  ];
  const code=result=>result.value?.result?.error??result.value?.error;
  for(const [i,mutation] of mutations.entries()){
    // Without an approval step the same fences stop the command when it executes; nothing runs and the task is unchanged.
    const revision=(await query(operator.client,'get_task',task)).value.revision;
    await mutation.apply();
    const result=await command(operator.client,'task.retry',task,{},'direct-'+i,revision);
    assert.ok(result.status>=400||result.value.state==='failed',JSON.stringify(result.value));assert.equal(code(result),mutation.expected,JSON.stringify(result.value));
    assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='blocked'").status,'waiting_environment');await mutation.restore();
  }
  await admin('/api/project-admin-assignments','PUT',{user_id:operator.id,repository_ids:[]});
  const denied=await command(operator.client,'task.retry',task,{},'withdrawn','stale');
  assert.ok(denied.status>=400||denied.value.state==='failed');assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='blocked'").status,'waiting_environment');
});

test('management and the roles console share V2 configuration, revision errors and field diagnostics',async t=>{
  const {admin}=await managementFixture(t,s=>({engine:{active:new Map(),tick(){},api:(user,method,url,body)=>roleApi(s,user,method,url,body)}}));
  const initial=(await admin('/api/repositories/101/roles')).value;
  const saved=await command(admin,'roles.update',project,{expected_revision:initial.revision,enabled:true,roles:[{role_id:'reviewer',persona_prompt:'V2 through management.'}]},'v2-roles');
  assert.equal(saved.value.state,'succeeded');
  const current=(await admin('/api/repositories/101/roles')).value;
  assert.equal(current.configuration.roles.find(r=>r.role_id==='reviewer').persona_prompt,'V2 through management.');
  assert.equal((await query(admin,'get_effective_config',project)).value.roles.configuration.revision,current.revision);
  const stale=await admin('/api/repositories/101/roles','PUT',{expected_revision:initial.revision,enabled:true});
  assert.equal(stale.status,409);assert.equal(stale.value.error,'role_configuration_conflict');assert.equal(stale.value.field,'expected_revision');
  const invalid=await admin('/api/repositories/101/roles','PUT',{expected_revision:current.revision,enabled:true,roles:[{role_id:'manager',harness_ref:{id:'unregistered'}}]});
  assert.equal(invalid.status,400);assert.equal(invalid.value.error,'unknown_role_harness');assert.equal(invalid.value.field,'roles.manager.harness_ref.id');
});

// One model message may make many tool calls at once (#333). Each result is bounded by itself; the session's compaction and
// result files keep the conversation within the model's context (#1253).
test('one model message may query ten projects at once; unknown tools and malformed arguments come back to the model and each result is bounded by itself (#333)',async t=>{
  const {h,admin,a,requests,modelState}=await managementFixture(t);
  for(const id of ['103','104','105','106','107','108','109'])await repository(admin,a.id,id);
  const projects=copyAll(h.store, 'SELECT id FROM repositories ORDER BY id').map(r=>r.id),time=new Date().toISOString();assert.equal(projects.length,10);
  // Twenty failed tasks with long Chinese summaries per project: every list_tasks result is larger than its share.
  for(const project of projects)for(let n=0;n<20;n++)await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,error_code,created_at,updated_at) VALUES(?,?,'task.request','failed','prepare',?,'environment_not_ready',?,?)",
    project+'-'+n,project,'项目电脑没有启动，任务等待环境'.repeat(40),time,time);
  const conversation=(await admin('/api/management/conversations','POST',{scope:'platform'})).value.conversation.id;
  modelState.respond=async(body,res)=>{
    const message=body.messages.some(m=>m.role==='tool')?{role:'assistant',content:'10 个项目都有失败的任务，主要原因是项目电脑没有启动。'}
      :{role:'assistant',content:null,tool_calls:[...projects.map(id=>({id:'call-'+id,type:'function',function:{name:'management_query',arguments:JSON.stringify({operation:'list_tasks',target:{project_id:id},arguments:{limit:20}})}})),
        {id:'call-unknown',type:'function',function:{name:'drop_everything',arguments:'{}'}},{id:'call-broken',type:'function',function:{name:'management_query',arguments:'{broken'}},
        {id:'call-invalid',type:'function',function:{name:'management_query',arguments:JSON.stringify({operation:'no_such_query',target:{},arguments:{}})}}]};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:12,completion_tokens:6}}));
  };
  const sent=(await admin('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'many-projects',content:'汇总我所有项目里失败的任务'})).value;
  const result=await settled(admin,conversation,sent.id);
  assert.equal(result.messages.find(m=>m.id===sent.id).state,'completed',JSON.stringify(result.events.filter(e=>e.type==='error')));
  assert.ok(result.events.some(e=>e.type==='reply'&&/10 个项目/.test(e.data.text)));
  assert.equal(result.events.filter(e=>e.type==='tool_result').length,10,'every project was queried');
  // The second request answers all thirteen calls: the model can correct unknown tools and malformed arguments.
  const second=requests.at(-1),tools=second.messages.filter(m=>m.role==='tool'),seen=Object.fromEntries(tools.map(m=>[m.tool_call_id,JSON.parse(m.content)]));
  assert.equal(tools.length,13);
  assert.equal(seen['call-unknown'].error,'tool_not_allowed');assert.equal(seen['call-broken'].error,'invalid_arguments');assert.equal(seen['call-invalid'].error,'invalid_management_arguments');
  for(const id of projects){assert.equal(seen['call-'+id].truncated,undefined,id);assert.ok(Buffer.byteLength(tools.find(m=>m.tool_call_id==='call-'+id).content)<=256*1024+512,id);}
});

test('long earlier answers stay bounded in the history the management assistant continues from (#333)',async t=>{
  const {h,admin,requests,modelState}=await managementFixture(t);
  const conversation=(await admin('/api/management/conversations','POST',{scope:'platform'})).value.conversation.id;
  let answer='很长的回答'.repeat(4000);
  modelState.respond=async(body,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:answer}}],usage:{prompt_tokens:12,completion_tokens:6}}));};
  for(let n=0;n<20;n++){const sent=(await admin('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'long-'+n,content:'说明一下第 '+n+' 个问题'})).value;await settled(admin,conversation,sent.id);}
  answer='好的。';
  const sent=(await admin('/api/management/conversations/'+conversation+'/messages','POST',{source_message:'after-long',content:'继续'})).value;await settled(admin,conversation,sent.id);
  const context=JSON.parse(requests.at(-1).messages[1].content);
  assert.ok(context.history.length>=1&&context.history.length<20);assert.ok(context.earlier_rounds_omitted>0);
  assert.equal(context.history.at(-1).request.content,'说明一下第 19 个问题','the latest rounds stay');
  assert.ok(context.history.every(m=>m.reply.length===4000&&m.reply_truncated===true));
  assert.ok(Buffer.byteLength(JSON.stringify(context.history))<=96*1024);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM management_messages WHERE conversation_id=? AND state='completed'",conversation).n,21);
});

test('public task creation accepts development intent and PR endpoint inference through the management boundary',async t=>{
 const {h,admin}=await managementFixture(t);await admin('/api/repositories/101/policy','PATCH',{development_enabled:true});
 for(const intent of ['development',undefined,'report']){
  const software=intent!=='report',contract={goal:'Observable delivery '+String(intent),scope:['project'],criteria:['Executable result'],endpoint:software?'reviewable_pull_request':'report'};
  const response=await admin('/api/tasks','POST',{repository_id:'101',request:contract.goal,contract,...(intent?{intent}:{})});
  assert.equal(response.status,201,JSON.stringify(response.value));assert.ok(response.value.id);
  const task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',response.value.id);assert.equal(task.kind,'task.request');assert.equal(task.object_number,null);
  // One generic task (#814): development intent or a PR endpoint grants it pull_request.
  assert.deepEqual(JSON.parse(copyGet(h.store, 'SELECT writes FROM task_write_grants WHERE task_id=?',task.id).writes),software?['pull_request']:[]);
 }
 const before=copyGet(h.store, 'SELECT count(*) n FROM tasks').n;await admin('/api/repositories/101/policy','PATCH',{development_enabled:false});
 const refused=await admin('/api/tasks','POST',{repository_id:'101',request:'No grant',intent:'development',contract:{goal:'No grant',scope:['project'],criteria:['result'],endpoint:'reviewable_pull_request'}});
 assert.equal(refused.status,403);assert.equal(refused.value.error,'capability_ceiling');assert.equal(refused.value.detail?.needed,'develop',JSON.stringify(refused.value));assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,before);
});

test('a project administrator can list and open conversations on a started project, including when the session is tenant-scoped', async t => {
  const {h, member} = await managementFixture(t);
  const adminUser = await member('project-chat', { repository_ids: ['101'] });
  const listed = await adminUser.client('/api/management/conversations');
  assert.equal(listed.status, 200, JSON.stringify(listed.value));
  assert.deepEqual(listed.value.conversations, []);
  const created = await adminUser.client('/api/management/conversations', 'POST', { scope: 'project:101' });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.conversation.scope, 'project:101');
  assert.equal((await adminUser.client('/api/management/conversations')).value.conversations.length, 1);

  assert.equal((await adminUser.client('/api/identity/tenant', 'POST', { tenant_id: 'github.com:10' })).status, 201);
  const platform = await adminUser.client('/api/management/conversations', 'POST', { scope: 'platform' });
  assert.equal(platform.status, 201, JSON.stringify(platform.value));
  assert.equal(platform.value.conversation.scope, 'platform');
});

test('a project administrator with no started project can open a platform conversation and is told there are no projects', async t => {
  const {member} = await managementFixture(t);
  const empty = await member('no-project', {});
  assert.equal((await empty.client('/api/management/conversations')).status, 200);
  assert.deepEqual((await empty.client('/api/management/conversations')).value.conversations, []);
  const created = await empty.client('/api/management/conversations', 'POST', { scope: 'platform' });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const conversation = created.value.conversation.id;
  const sent = await empty.client('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'no-projects', content: '我有哪些项目' });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  const result = await settled(empty.client, conversation, sent.value.id);
  assert.equal(result.messages.find(m => m.id === sent.value.id).state, 'completed');
  assert.ok(result.events.some(e => e.type === 'reply' && /没有可访问的项目/.test(e.data.text)));
  const project = await empty.client('/api/management/conversations', 'POST', { scope: 'project:101' });
  assert.equal(project.status, 403);
});

test('a project-scoped actor can create a platform conversation on a started project, and still can after the grant is gone', async t => {
  const {h, member} = await managementFixture(t);
  const adminUser = await member('project-platform', { repository_ids: ['101'] });
  const principal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', adminUser.id).id;
  const tenant = copyGet(h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  const actor = resolvePrincipalActor(h.store, principal, tenant, '101');
  assert.equal(actor.project_id, '101');
  const agent = new ManagementAgent(h.store, service(h));
  const created = await agent.create(actor, { scope: 'platform' });
  assert.equal(created.conversation.scope, 'platform');
  assert.ok(created.conversation.id);

  await seed(h.store, 'UPDATE scoped_grants SET revoked_at=? WHERE principal_id=?', Date.now(), principal);
  const later = resolvePrincipalActor(h.store, principal, tenant, '101');
  assert.equal(later.project_id, '101');
  // Platform scope stays open after the grant is gone; run() explains that there are no projects.
  const after = await agent.create(later, { scope: 'platform' });
  assert.equal(after.conversation.scope, 'platform');
  assert.ok(after.conversation.id);
});

// Safe shutdown (#1463): a message sent while the control plane is paused is kept, not run; a running turn stops at its
// next model request with no failure; once the pause is lifted both continue and each answers exactly once.
test('a safe shutdown keeps console messages: one sent while paused waits, a running turn pauses, and both answer once',async t=>{
  const {safeShutdown}=await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(()=>safeShutdown.reset());
  const {h,admin,requests,modelState}=await managementFixture(t);
  let begun=false;
  modelState.respond=async(body,res)=>{
    const calls=body.messages.filter(m=>m.role==='assistant').flatMap(m=>m.tool_calls??[]);
    // The update is requested while the first turn's tool call runs.
    if(!calls.length&&!begun){begun=true;safeShutdown.begin({waitMs:60_000,by:'test'});}
    const message=!calls.length?{role:'assistant',content:null,tool_calls:[{id:'call-0',type:'function',function:{name:'management_query',arguments:JSON.stringify({operation:'get_task',target:task,arguments:{}})}}]}
      :{role:'assistant',content:'任务正在等待项目电脑。'};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:12,completion_tokens:6}}));
  };
  const state=async(conversation,id)=>(await admin('/api/management/conversations/'+conversation+'/events')).value.messages.find(m=>m.id===id)?.state;
  const until=async(conversation,id,expected)=>{for(let i=0;i<500;i++){if(await state(conversation,id)===expected)return;await new Promise(r=>setTimeout(r,20));}throw new Error('message never '+expected);};
  const first=(await admin('/api/management/conversations','POST',{scope:'project:101'})).value.conversation.id;
  const running=(await admin('/api/management/conversations/'+first+'/messages','POST',{source_message:'m1',content:'看看任务'})).value;
  await until(first,running.id,'paused');
  const second=(await admin('/api/management/conversations','POST',{scope:'project:101'})).value.conversation.id;
  const waiting=await admin('/api/management/conversations/'+second+'/messages','POST',{source_message:'m2',content:'再看看任务'});
  assert.deepEqual([waiting.status,waiting.value.state],[201,'queued']);
  const seen=requests.length;await new Promise(r=>setTimeout(r,200));
  assert.equal(requests.length,seen,'nothing reaches the model while paused');
  // The console's stream stays open for a paused message instead of ending at once (no busy reconnect loop).
  const opened=Date.now(),stream=await fetch(h.admin+'/api/management/conversations/'+first+'/events?stream=1',{headers:{Cookie:admin.cookie()},signal:AbortSignal.timeout(1500)}).catch(()=>null);
  assert.equal(stream?.status,200);
  await stream.text().catch(()=>{});
  assert.ok(Date.now()-opened>=1400,'the event stream waits while the turn is paused');
  const pausedEvents=(await admin('/api/management/conversations/'+first+'/events')).value.events;
  assert.ok(pausedEvents.some(e=>e.type==='paused'));
  assert.ok(!pausedEvents.some(e=>e.type==='error'),'a pause is no failure');
  assert.ok(safeShutdown.status.paused.some(p=>p.kind==='management_turn'&&p.id===running.id),'the release report lists the paused turn');

  safeShutdown.cancel('test');
  for(const [conversation,id] of [[first,running.id],[second,waiting.value.id]]){
    await until(conversation,id,'completed');
    const events=(await admin('/api/management/conversations/'+conversation+'/events')).value.events.filter(e=>e.message_id===id);
    assert.equal(events.filter(e=>e.type==='reply').length,1,'answered exactly once');
  }
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM management_messages WHERE state IN ('paused','queued')").n,0);
});

test('management conversation history supports reverse turn pagination past 100 turns, prunes superseded text deltas, respects authorization_revision fences, and keeps after/stream compatible', async t => {
  const { h, admin, member } = await managementFixture(t);
  const owner = await member('paged-owner', { repository_ids: ['101'] });
  const other = await member('paged-other', { repository_ids: ['101'] });
  const convId = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const foreignConvId = (await other.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const principalId = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', owner.id).id;
  const rev1 = copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principalId).authorization_revision;
  const baseTime = Date.parse('2026-11-20T00:00:00.000Z');

  // Seed 125 messages at once, in PostgreSQL as the agent writes them, to verify paging past the legacy 100-message cap.
  const seededMessages = [], seededEvents = [];
  {
    const addMsg = (id, src, content, state, at, conv = convId, rev = rev1) => seededMessages.push({ id, conversation_id: conv, source_message: src,
      input: JSON.stringify({ content }), state, authorization_revision: rev, created_at: at, updated_at: at });
    const addEv = (mid, type, data, at) => seededEvents.push({ message_id: mid, type, data: JSON.stringify(data), created_at: at });
    // Foreign conversation row interleaved to guarantee cross-conversation isolation.
    addMsg('foreign-m0', 'foreign-0', 'foreign secret', 'completed', new Date(baseTime).toISOString(), foreignConvId, 1);
    addEv('foreign-m0', 'reply', { text: 'foreign reply' }, new Date(baseTime).toISOString());

    for (let i = 1; i <= 125; i++) {
      const id = `turn-${String(i).padStart(3, '0')}`;
      const at = new Date(baseTime + i * 1000).toISOString();
      if (i === 123) {
        // Multi-step turn: intermediate prose before tool_call MUST survive (coalesced), while deltas before reply are skipped.
        addMsg(id, `src-${i}`, `第 ${i} 轮提问`, 'completed', at);
        addEv(id, 'running', {}, at);
        addEv(id, 'model_start', { turn: 0 }, at);
        addEv(id, 'text', { delta: '先检查', provisional: true }, at);
        addEv(id, 'text', { delta: '任务状态。', provisional: true }, at);
        addEv(id, 'tool_call', { call_id: 'c123', name: 'management_query', arguments: { operation: 'list_tasks' } }, at);
        addEv(id, 'tool_result', { call_id: 'c123', name: 'management_query', result: { tasks: [] } }, at);
        addEv(id, 'progress', { notice: 'compacted' }, at);
        addEv(id, 'message', { text: '阶段进展 1', sequence: 1 }, at);
        addEv(id, 'model_start', { turn: 1 }, at);
        addEv(id, 'text', { delta: '失败的草稿', provisional: true }, at);
        addEv(id, 'model_retry', { retry: 1, retries: 2, error: 'timeout', delay_ms: 100 }, at);
        addEv(id, 'text', { delta: '最终', provisional: true }, at);
        addEv(id, 'text', { delta: '回答 123', provisional: true }, at);
        addEv(id, 'reply', { text: '最终回答 123' }, at);
        addEv(id, 'done', { state: 'completed' }, at);
      } else if (i === 124) {
        // Stopped turn without reply: partial streamed text MUST be retained (coalesced).
        addMsg(id, `src-${i}`, `第 ${i} 轮提问`, 'stopped', at);
        addEv(id, 'running', {}, at);
        addEv(id, 'model_start', { turn: 0 }, at);
        addEv(id, 'text', { delta: '部分输出 A ', provisional: true }, at);
        addEv(id, 'text', { delta: '部分输出 B', provisional: true }, at);
        addEv(id, 'stopped', { notice: '已停止' }, at);
      } else {
        addMsg(id, `src-${i}`, `第 ${i} 轮提问`, 'completed', at);
        addEv(id, 'running', {}, at);
        addEv(id, 'model_start', { turn: 0 }, at);
        addEv(id, 'text', { delta: `增量1-${i}`, provisional: true }, at);
        addEv(id, 'text', { delta: `增量2-${i}`, provisional: true }, at);
        addEv(id, 'reply', { text: `完整回答 ${i}` }, at);
        addEv(id, 'done', { state: 'completed' }, at);
      }
    }
  }
  await h.store.pg.sql`INSERT INTO management_messages ${h.store.pg.sql(seededMessages)}`;
  await h.store.pg.sql`INSERT INTO management_events ${h.store.pg.sql(seededEvents)}`;
  await messagesChanged(h.store, seededMessages.map(message => message.id));

  const maxSeq = copyGet(h.store, 'SELECT max(e.sequence) AS s FROM management_events e JOIN management_messages m ON m.id=e.message_id WHERE m.conversation_id=?', convId).s;

  // 1. Latest page (default limit=15 via ?limit=15) returns only turns 111..125 in chronological order and only their events.
  const first = await owner.client(`/api/management/conversations/${convId}/events?limit=15`);
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.equal(first.value.messages.length, 15);
  assert.equal(first.value.messages[0].id, 'turn-111');
  assert.equal(first.value.messages.at(-1).id, 'turn-125');
  assert.equal(first.value.has_older, true);
  assert.ok(Number.isSafeInteger(first.value.oldest_cursor) && first.value.oldest_cursor > 0);
  assert.equal(first.value.latest_sequence, maxSeq);
  const firstIds = new Set(first.value.messages.map(m => m.id));
  assert.ok(first.value.events.every(e => firstIds.has(e.message_id)), 'events are strictly scoped to returned messages');

  // Verify terminal delta pruning and preservation rules.
  const turn125Events = first.value.events.filter(e => e.message_id === 'turn-125');
  assert.deepEqual(turn125Events.map(e => e.type), ['running', 'model_start', 'reply', 'done'], 'superseded text deltas are skipped');
  const turn123Events = first.value.events.filter(e => e.message_id === 'turn-123');
  assert.deepEqual(turn123Events.map(e => e.type), ['running', 'model_start', 'text', 'tool_call', 'tool_result', 'progress', 'message', 'model_start', 'model_retry', 'reply', 'done']);
  assert.equal(turn123Events.find(e => e.type === 'text').data.delta, '先检查任务状态。', 'intermediate prose before tool_call is coalesced and preserved');
  const turn124Events = first.value.events.filter(e => e.message_id === 'turn-124');
  assert.deepEqual(turn124Events.map(e => e.type), ['running', 'model_start', 'text', 'stopped']);
  assert.equal(turn124Events.find(e => e.type === 'text').data.delta, '部分输出 A 部分输出 B', 'partial text on stopped turn without reply is preserved');

  // 2. Walk backwards through ALL 125 messages using before & before_rowid, exceeding the old 100-message cap.
  const collected = [...first.value.messages];
  let cursor = first.value.oldest_cursor;
  let useAlias = true;
  while (cursor !== null) {
    const param = useAlias ? 'before_rowid' : 'before';
    useAlias = !useAlias;
    const page = await owner.client(`/api/management/conversations/${convId}/events?${param}=${cursor}&limit=50`);
    assert.equal(page.status, 200, JSON.stringify(page.value));
    assert.ok(page.value.messages.length > 0 && page.value.messages.length <= 50);
    const pageIds = new Set(page.value.messages.map(m => m.id));
    assert.ok(page.value.events.every(e => pageIds.has(e.message_id)));
    assert.ok(page.value.events.every(e => e.type !== 'text'), 'all earlier single-step completed turns skip streaming text deltas');
    collected.unshift(...page.value.messages);
    if (page.value.has_older) {
      assert.ok(Number.isSafeInteger(page.value.oldest_cursor) && page.value.oldest_cursor < cursor);
      cursor = page.value.oldest_cursor;
    } else {
      assert.equal(page.value.oldest_cursor, null);
      cursor = null;
    }
  }
  assert.equal(collected.length, 125);
  assert.deepEqual(collected.map(m => m.id), Array.from({ length: 125 }, (_, i) => `turn-${String(i + 1).padStart(3, '0')}`));

  // 3. Invalid pagination queries fail closed with 400 invalid_pagination.
  for (const qs of ['limit=0', 'limit=51', 'limit=abc', 'before=0', 'before=-1', 'before=1.5', 'after=0&limit=15', 'after=0&before=10', 'before=10&before_rowid=10', 'stream=1&limit=15']) {
    const bad = await owner.client(`/api/management/conversations/${convId}/events?${qs}`);
    assert.equal(bad.status, 400, qs);
    assert.equal(bad.value.error, 'invalid_pagination', qs);
  }

  // 4. Legacy ?after= and ?stream=1&after= stay backward compatible, and stream returns only events after latest_sequence.
  const legacyAtTip = await owner.client(`/api/management/conversations/${convId}/events?after=${maxSeq}`);
  assert.equal(legacyAtTip.status, 200);
  assert.deepEqual(legacyAtTip.value.events, []);
  assert.equal(legacyAtTip.value.has_more, false);
  assert.equal(legacyAtTip.value.next_after, maxSeq);
  await seed(h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)',
    'turn-125', 'progress', JSON.stringify({ notice: 'compacted' }), new Date(baseTime + 200_000).toISOString());
  const streamRes = await fetch(`${h.admin}/api/management/conversations/${convId}/events?stream=1&after=${maxSeq}`, { headers: { Cookie: owner.client.cookie() } });
  assert.equal(streamRes.status, 200);
  const streamedLines = (await streamRes.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(streamedLines.length, 1);
  assert.equal(streamedLines[0].type, 'progress');
  assert.ok(streamedLines[0].sequence > maxSeq);

  // 5. Cross-principal and authorization_revision fence isolation.
  assert.equal((await other.client(`/api/management/conversations/${convId}/events?limit=15`)).status, 404);
  await seed(h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', principalId);
  const afterFence = await owner.client(`/api/management/conversations/${convId}/events?limit=15`);
  assert.equal(afterFence.status, 200);
  assert.deepEqual(afterFence.value.messages, []);
  assert.deepEqual(afterFence.value.events, []);
  assert.equal(afterFence.value.has_older, false);
  assert.equal(afterFence.value.oldest_cursor, null);
  assert.equal(afterFence.value.latest_sequence, 0);
  // Passing an old cursor from before the authorization revision must never bypass the fence.
  const oldCursorProbe = await owner.client(`/api/management/conversations/${convId}/events?before=${first.value.oldest_cursor}&limit=15`);
  assert.equal(oldCursorProbe.status, 200);
  assert.deepEqual(oldCursorProbe.value.messages, []);
  assert.deepEqual(oldCursorProbe.value.events, []);
  assert.equal(oldCursorProbe.value.has_older, false);

  // 6. Snapshot consistency: historyPage runs inside one store.transaction and never returns a latest_sequence ahead of returned events.
  const snapConv = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const rev2 = copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principalId).authorization_revision;
  const snapAt = new Date(baseTime + 500_000).toISOString();
  await seed(h.store, 'INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    'snap-turn', snapConv, 'snap-1', JSON.stringify({ content: '流式快照测试' }), 'running', rev2, snapAt, snapAt);
  await seed(h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', 'snap-turn', 'running', '{}', snapAt);
  const seqBeforeReply = copyGet(h.store, "SELECT max(sequence) AS s FROM management_events WHERE message_id='snap-turn'").s;
  const snapAgent = new ManagementAgent(h.store, service(h));
  const snapActor = resolvePrincipalActor(h.store, principalId, undefined, undefined, 'web');
  // Right after the page's first read, another connection commits a reply and done: the page's reads share one snapshot,
  // so neither its events nor latest_sequence include them.
  // Only the transactions historyPage opens count: the copies and listeners of earlier writes may still open their own.
  let txCount = 0, injected = false;
  const pg = h.store.pg, origTx = pg.transaction.bind(pg), paging = new AsyncLocalStorage();
  const inject = () => pg.outside(async () => {
    await pg.sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES ('snap-turn','reply',${JSON.stringify({ text: '并发写入的回复' })},${snapAt}),
      ('snap-turn','done',${JSON.stringify({ state: 'completed' })},${snapAt})`;
    await pg.sql`UPDATE management_messages SET state='completed',updated_at=${snapAt} WHERE id='snap-turn'`;
  });
  pg.transaction = (fn, options) => { if (paging.getStore()) txCount++; return origTx(sql => fn(new Proxy(sql, { apply(target, self, args) {
    const query = Reflect.apply(target, self, args);
    if (injected || !Array.isArray(args[0]?.raw) || !args[0].join('?').includes('latest_sequence')) return query;
    injected = true;
    return query.then(async rows => { await inject(); return rows; });
  } })), options); };
  let snapPage;
  try {
    snapPage = await paging.run(true, () => snapAgent.historyPage(snapActor, snapConv, { limit: 15 }));
  } finally {
    pg.transaction = origTx;
  }
  await messagesChanged(h.store, ['snap-turn']);
  assert.equal(txCount, 1, 'historyPage reads inside a single transaction');
  assert.equal(injected, true);
  assert.equal(snapPage.events.some(e => e.type === 'reply'), false, 'reply arrived after the events read');
  assert.equal(snapPage.latest_sequence, seqBeforeReply, 'latest_sequence must not advance past returned events');
  const followUp = await owner.client(`/api/management/conversations/${snapConv}/events?after=${snapPage.latest_sequence}`);
  assert.equal(followUp.status, 200);
  assert.ok(followUp.value.events.some(e => e.type === 'reply' && e.data.text === '并发写入的回复'), 'follow-up ?after= receives the interleaved reply');
});

test('topic_key conversations are idempotently created or resumed per principal and scope with revision-fenced message_count and title', async t => {
  const { h, admin, member } = await managementFixture(t);
  const alice = await member('topic-alice', { repository_ids: ['101', '102'] });
  const bob = await member('topic-bob', { repository_ids: ['101'] });
  const topicKey = 'caretaking_finding:testing:hotspot-low-coverage:src/tasks/request.ts';

  // 1. Pre-existing normal conversation is untouched; topic_key creates a dedicated new session with initial title and message_count=0.
  const general = await alice.client('/api/management/conversations', 'POST', { scope: 'project:101' });
  assert.equal(general.status, 201);
  assert.equal(general.value.created, true);
  assert.equal(general.value.conversation.topic_key, null);
  assert.equal(general.value.conversation.message_count, 0);

  const first = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: topicKey,
    title: '热点调度文件缺少边界单测',
  });
  assert.equal(first.status, 201);
  assert.equal(first.value.created, true);
  assert.notEqual(first.value.conversation.id, general.value.conversation.id);
  assert.equal(first.value.conversation.topic_key, topicKey);
  assert.equal(first.value.conversation.title, '热点调度文件缺少边界单测');
  assert.equal(first.value.conversation.message_count, 0);

  // 2. Repeated call with the same (principal, scope, topic_key) resumes the exact same conversation without duplicates.
  const resumedEmpty = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: topicKey,
    title: '不会覆盖已有标题',
  });
  assert.equal(resumedEmpty.status, 201);
  assert.equal(resumedEmpty.value.created, false);
  assert.equal(resumedEmpty.value.conversation.id, first.value.conversation.id);
  assert.equal(resumedEmpty.value.conversation.title, '热点调度文件缺少边界单测');
  assert.equal(resumedEmpty.value.conversation.message_count, 0);

  // 3. Different topic_key, different scope, or different principal each gets its own isolated conversation.
  const otherTopic = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: 'caretaking_finding:docs:stale-example:docs/README.md',
    title: '文档索引缺少仓库概览入口说明',
  });
  assert.equal(otherTopic.status, 201);
  assert.equal(otherTopic.value.created, true);
  assert.notEqual(otherTopic.value.conversation.id, first.value.conversation.id);

  const otherRepo = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:102',
    topic_key: topicKey,
    title: '另一仓库同名发现',
  });
  assert.equal(otherRepo.status, 201);
  assert.equal(otherRepo.value.created, true);
  assert.notEqual(otherRepo.value.conversation.id, first.value.conversation.id);

  const bobConv = await bob.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: topicKey,
    title: 'Bob 的独立会话',
  });
  assert.equal(bobConv.status, 201);
  assert.equal(bobConv.value.created, true);
  assert.notEqual(bobConv.value.conversation.id, first.value.conversation.id);

  // 4. After chatting in the topic conversation, message_count reflects visible messages and survives across list/POST resume.
  const sent = await alice.client(`/api/management/conversations/${first.value.conversation.id}/messages`, 'POST', {
    source_message: 'topic-msg-1',
    content: '先讨论下热点调度文件的测试覆盖。',
  });
  assert.equal(sent.status, 201);
  await settled(alice.client, first.value.conversation.id, sent.value.id);

  const resumedChatted = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: topicKey,
    title: '热点调度文件缺少边界单测',
  });
  assert.equal(resumedChatted.status, 201);
  assert.equal(resumedChatted.value.created, false);
  assert.equal(resumedChatted.value.conversation.id, first.value.conversation.id);
  assert.equal(resumedChatted.value.conversation.message_count, 1);

  // 5. Authorization revision bump fences prior messages and title; reopening under new revision resets visible message_count to 0 and refreshes title cleanly.
  await seed(h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', alice.id);
  const listedAfterFence = (await alice.client('/api/management/conversations')).value.conversations.find(c => c.id === first.value.conversation.id);
  assert.equal(listedAfterFence.title, null);
  assert.equal(listedAfterFence.message_count, 0);

  const resumedAfterFence = await alice.client('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: topicKey,
    title: '新权限代次标题',
  });
  assert.equal(resumedAfterFence.status, 201);
  assert.equal(resumedAfterFence.value.created, false);
  assert.equal(resumedAfterFence.value.conversation.id, first.value.conversation.id);
  assert.equal(resumedAfterFence.value.conversation.message_count, 0);
  assert.equal(resumedAfterFence.value.conversation.title, '新权限代次标题');

  // 6. Strict closed schema & control-char rejection + secret redaction on title.
  assert.equal((await admin('/api/management/conversations', 'POST', { scope: 'project:101', topic_key: 'bad\nkey' })).status, 400);
  assert.equal((await admin('/api/management/conversations', 'POST', { scope: 'project:101', topic_key: '   ' })).status, 400);
  assert.equal((await admin('/api/management/conversations', 'POST', { scope: 'project:101', unknown_field: 'x' })).status, 400);
  const redacted = await admin('/api/management/conversations', 'POST', {
    scope: 'project:101',
    topic_key: 'caretaking_finding:secret-check',
    title: '泄漏检查 ghp_1234567890abcdefghijklmnopqrstuvwx1234',
  });
  assert.equal(redacted.status, 201);
  assert.doesNotMatch(redacted.value.conversation.title, /ghp_1234567890/);
});

test('ManagementAgent.stop() terminates paused and queued turns, preserves pause semantics, and advances queued turns when not pausing', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const { h, admin, requests, modelState } = await managementFixture(t);
  let begun = false;
  modelState.respond = async (body, res) => {
    const calls = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []);
    if (!calls.length && !begun) { begun = true; safeShutdown.begin({ waitMs: 60_000, by: 'test' }); }
    const message = !calls.length
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-0', type: 'function', function: { name: 'management_query', arguments: JSON.stringify({ operation: 'get_task', target: task, arguments: {} }) } }] }
      : { role: 'assistant', content: '已完成排查。' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 6 } }));
  };
  const stateOf = async (conversation, id) => (await admin('/api/management/conversations/' + conversation + '/events')).value.messages.find(m => m.id === id)?.state;
  const untilState = async (conversation, id, expected) => {
    for (let i = 0; i < 400; i++) {
      if (await stateOf(conversation, id) === expected) return;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`message ${id} never reached ${expected}, got ${await stateOf(conversation, id)}`);
  };

  // 1. Pause a running turn and queue a second message in the same conversation, plus a queued message in another conversation.
  const convA = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const msgPaused = (await admin(`/api/management/conversations/${convA}/messages`, 'POST', { source_message: 'stop-paused-1', content: '看看任务' })).value;
  await untilState(convA, msgPaused.id, 'paused');
  const msgQueuedSame = (await admin(`/api/management/conversations/${convA}/messages`, 'POST', { source_message: 'stop-queued-same', content: '同会话排队消息' })).value;
  assert.equal(msgQueuedSame.state, 'queued');

  const convB = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const msgQueuedOther = (await admin(`/api/management/conversations/${convB}/messages`, 'POST', { source_message: 'stop-queued-other', content: '另一会话排队消息' })).value;
  assert.equal(msgQueuedOther.state, 'queued');

  // 2. Stopping the paused turn succeeds, writes exactly one stopped event, is idempotent, and does NOT start the queued follow-up while pausing.
  const stoppedPaused = await admin(`/api/management/conversations/${convA}/messages/${msgPaused.id}/stop`, 'POST', {});
  assert.equal(stoppedPaused.status, 201, JSON.stringify(stoppedPaused.value));
  assert.deepEqual(stoppedPaused.value, { id: msgPaused.id, state: 'stopped' });
  const stoppedPausedAgain = await admin(`/api/management/conversations/${convA}/messages/${msgPaused.id}/stop`, 'POST', {});
  assert.deepEqual(stoppedPausedAgain.value, { id: msgPaused.id, state: 'stopped' });
  const pausedEvents = (await admin(`/api/management/conversations/${convA}/events`)).value.events.filter(e => e.message_id === msgPaused.id);
  assert.equal(pausedEvents.filter(e => e.type === 'stopped').length, 1, 'stopped event recorded once');
  assert.equal(await stateOf(convA, msgQueuedSame.id), 'queued', 'queued follow-up stays queued while safe shutdown is pausing');

  // 3. Stopping the queued turn in convB transitions it to stopped, emits stopped event, and ends streaming immediately.
  const stoppedQueued = await admin(`/api/management/conversations/${convB}/messages/${msgQueuedOther.id}/stop`, 'POST', {});
  assert.equal(stoppedQueued.status, 201, JSON.stringify(stoppedQueued.value));
  assert.deepEqual(stoppedQueued.value, { id: msgQueuedOther.id, state: 'stopped' });
  const convBEvents = (await admin(`/api/management/conversations/${convB}/events`)).value.events.filter(e => e.message_id === msgQueuedOther.id);
  assert.equal(convBEvents.filter(e => e.type === 'stopped').length, 1);
  const streamStart = Date.now();
  const streamB = await fetch(`${h.admin}/api/management/conversations/${convB}/events?stream=1`, { headers: { Cookie: admin.cookie() } });
  assert.equal(streamB.status, 200);
  await streamB.text();
  assert.ok(Date.now() - streamStart < 3000, 'stream closes promptly once queued message is stopped');

  // 4. Lifting safe shutdown resumes the remaining queued message in convA, while stopped messages stay stopped.
  safeShutdown.cancel('test');
  await untilState(convA, msgQueuedSame.id, 'completed');
  assert.equal(await stateOf(convA, msgPaused.id), 'stopped');
  assert.equal(await stateOf(convB, msgQueuedOther.id), 'stopped');

  // 5. When NOT pausing, stopping a paused head message unblocks and advances a later queued message in the same conversation,
  //    and invokes incomingRelease for non-active stopped messages.
  const convC = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const principalId = copyGet(h.store, "SELECT principal_id FROM management_conversations WHERE id=?", convC).principal_id;
  const rev = copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principalId).authorization_revision;
  const pausedHeadId = 'a1'.repeat(24), queuedTailId = 'b2'.repeat(24), queuedAfterRunningId = 'c3'.repeat(24);
  const t1 = new Date(Date.now() - 2000).toISOString(), t2 = new Date(Date.now() - 1000).toISOString();
  await h.store.pg.sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,origin_kind) VALUES
    (${pausedHeadId},${convC},${'head-c'},${JSON.stringify({ source_message: 'head-c', content: '头部暂停消息' })},${'paused'},${rev},${t1},${t1},${'project_private'}),
    (${queuedTailId},${convC},${'tail-c'},${JSON.stringify({ source_message: 'tail-c', content: '后续排队消息' })},${'queued'},${rev},${t2},${t2},${'project_private'})`;
  modelState.respond = async (_body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '排队消息已接续完成。' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  };
  const stopHead = await admin(`/api/management/conversations/${convC}/messages/${pausedHeadId}/stop`, 'POST', {});
  assert.equal(stopHead.status, 201);
  assert.equal(stopHead.value.state, 'stopped');
  await untilState(convC, queuedTailId, 'completed');
  assert.equal(await stateOf(convC, pausedHeadId), 'stopped');

  // 6. Stopping a later queued message while an earlier turn is running does not disturb the running turn.
  const convD = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  let releaseRunning;
  modelState.gate = new Promise(resolve => { releaseRunning = resolve; });
  const runningBefore = requests.length;
  const runningMsg = (await admin(`/api/management/conversations/${convD}/messages`, 'POST', { source_message: 'running-head-d', content: '正在执行的消息' })).value;
  for (let i = 0; i < 200 && requests.length === runningBefore; i++) await new Promise(r => setTimeout(r, 10));
  const t3 = new Date().toISOString();
  await h.store.pg.sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,origin_kind) VALUES
    (${queuedAfterRunningId},${convD},${'tail-d'},${JSON.stringify({ source_message: 'tail-d', content: '后面的排队消息' })},${'queued'},${rev},${t3},${t3},${'project_private'})`;
  const stopTail = await admin(`/api/management/conversations/${convD}/messages/${queuedAfterRunningId}/stop`, 'POST', {});
  assert.equal(stopTail.status, 201);
  assert.equal(stopTail.value.state, 'stopped');
  releaseRunning();
  modelState.gate = null;
  await untilState(convD, runningMsg.id, 'completed');
  assert.equal(await stateOf(convD, queuedAfterRunningId), 'stopped');
});

test('ManagementAgent.resumeWeb() compatibly resumes legacy_unknown web turns without profile injection, preserves channel rows, and settles unclaimed orphan rows to interrupted', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const { h, member, requests, modelState } = await managementFixture(t);
  const owner = await member('resume-owner', { repository_ids: ['101'] });

  // Configure an explicit private user profile with English + concise + sensitive free-text values.
  const savedProfile = await owner.client('/api/me/profile', 'PUT', {
    revision: '0',
    patch: {
      language: 'en',
      address: 'SecretProfileAlias',
      background: 'SecretProfileBackground',
      reporting: { detail: 'concise' },
    },
  });
  assert.equal(savedProfile.status, 200, JSON.stringify(savedProfile.value));

  modelState.respond = async (_body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已恢复并完成。' } }], usage: { prompt_tokens: 12, completion_tokens: 6 } }));
  };

  const convLegacyPaused = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const convLegacyQueued = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const convTrustedWeb = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const convChannels = (await owner.client('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const convOrphanOnly = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const convOrphanThenWeb = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;

  const principalId = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', owner.id).id;
  const rev = copyGet(h.store, 'SELECT authorization_revision FROM principals WHERE id=?', principalId).authorization_revision;
  const base = Date.now() - 20_000;
  const at = offset => new Date(base + offset * 1000).toISOString();

  await h.store.pg.sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,origin_kind) VALUES
    (${'m-legacy-web-paused'},${convLegacyPaused},${'legacy-web-paused-src'},${JSON.stringify({ source_message: 'legacy-web-paused-src', content: 'LEGACY_WEB_PAUSED_MARKER' })},${'paused'},${rev},${at(1)},${at(1)},${'legacy_unknown'}),
    (${'m-legacy-web-queued'},${convLegacyQueued},${'legacy-web-queued-src'},${JSON.stringify({ source_message: 'legacy-web-queued-src', content: 'LEGACY_WEB_QUEUED_MARKER' })},${'queued'},${rev},${at(2)},${at(2)},${'legacy_unknown'}),
    (${'m-trusted-project-queued'},${convTrustedWeb},${'trusted-project-src'},${JSON.stringify({ source_message: 'trusted-project-src', content: 'TRUSTED_PROJECT_MARKER' })},${'queued'},${rev},${at(3)},${at(3)},${'project_private'}),
    (${'m-feishu-typed'},${convChannels},${'feishu:typed-1'},${JSON.stringify({ source_message: 'feishu:typed-1', content: 'feishu typed' })},${'paused'},${rev},${at(4)},${at(4)},${'feishu_private'}),
    (${'m-timer-typed'},${convChannels},${'schedule:typed-1'},${JSON.stringify({ source_message: 'schedule:typed-1', content: 'timer typed' })},${'queued'},${rev},${at(5)},${at(5)},${'timer'}),
    (${'m-sub-typed'},${convChannels},${'event_sub:typed-1'},${JSON.stringify({ source_message: 'event_sub:typed-1', content: 'sub typed' })},${'queued'},${rev},${at(6)},${at(6)},${'event_subscription'}),
    (${'m-legacy-feishu'},${convChannels},${'feishu:legacy-1'},${JSON.stringify({ source_message: 'feishu:legacy-1', content: 'feishu legacy' })},${'paused'},${rev},${at(7)},${at(7)},${'legacy_unknown'}),
    (${'m-legacy-timer'},${convChannels},${'schedule:legacy-1'},${JSON.stringify({ source_message: 'schedule:legacy-1', content: 'timer legacy' })},${'queued'},${rev},${at(8)},${at(8)},${'legacy_unknown'}),
    (${'m-legacy-sub'},${convChannels},${'event_sub:legacy-1'},${JSON.stringify({ source_message: 'event_sub:legacy-1', content: 'sub legacy' })},${'queued'},${rev},${at(9)},${at(9)},${'legacy_unknown'}),
    (${'m-orphan-only'},${convOrphanOnly},${'orphan-diag-1'},${JSON.stringify({ source_message: 'orphan-diag-1', content: 'ORPHAN_DIAG_MARKER' })},${'paused'},${rev},${at(10)},${at(10)},${'diagnostic'}),
    (${'m-orphan-blocker'},${convOrphanThenWeb},${'orphan-own-1'},${JSON.stringify({ source_message: 'orphan-own-1', content: 'ORPHAN_OWN_MARKER' })},${'queued'},${rev},${at(11)},${at(11)},${'own_task'}),
    (${'m-web-behind-orphan'},${convOrphanThenWeb},${'web-after-orphan'},${JSON.stringify({ source_message: 'web-after-orphan', content: 'WEB_BEHIND_ORPHAN_MARKER' })},${'queued'},${rev},${at(12)},${at(12)},${'project_private'})`;

  // Trigger the live server's resumeWeb() via safeShutdown resume notification.
  safeShutdown.begin({ waitMs: 60_000, by: 'test' });
  safeShutdown.cancel('test');

  const untilDbState = async (id, expected) => {
    for (let i = 0; i < 400; i++) {
      const row = (await h.store.pg.sql`SELECT state, origin_kind FROM management_messages WHERE id=${id}`)[0];
      if (row?.state === expected) return row;
      await new Promise(r => setTimeout(r, 20));
    }
    const current = (await h.store.pg.sql`SELECT state, origin_kind FROM management_messages WHERE id=${id}`)[0];
    throw new Error(`message ${id} expected ${expected}, got ${current?.state}`);
  };

  // 1. Both legacy_unknown web console messages resume and complete while preserving origin_kind='legacy_unknown'.
  const legacyPausedRow = await untilDbState('m-legacy-web-paused', 'completed');
  const legacyQueuedRow = await untilDbState('m-legacy-web-queued', 'completed');
  assert.equal(legacyPausedRow.origin_kind, 'legacy_unknown');
  assert.equal(legacyQueuedRow.origin_kind, 'legacy_unknown');

  // 2. Trusted project_private message and web message queued behind an orphan both resume and complete.
  await untilDbState('m-trusted-project-queued', 'completed');
  await untilDbState('m-web-behind-orphan', 'completed');

  // 3. Unclaimed orphan rows are explicitly settled to interrupted with management_resume_unclaimed, and streamPoll stops reporting active.
  await untilDbState('m-orphan-only', 'interrupted');
  await untilDbState('m-orphan-blocker', 'interrupted');
  for (const [convId, orphanId] of [[convOrphanOnly, 'm-orphan-only'], [convOrphanThenWeb, 'm-orphan-blocker']]) {
    const events = (await owner.client(`/api/management/conversations/${convId}/events`)).value.events.filter(e => e.message_id === orphanId);
    assert.ok(events.some(e => e.type === 'error' && e.data?.error === 'management_resume_unclaimed'), `expected management_resume_unclaimed for ${orphanId}`);
  }
  const orphanStreamStart = Date.now();
  const orphanStream = await fetch(`${h.admin}/api/management/conversations/${convOrphanOnly}/events?stream=1`, { headers: { Cookie: owner.client.cookie() } });
  assert.equal(orphanStream.status, 200);
  await orphanStream.text();
  assert.ok(Date.now() - orphanStreamStart < 3000, 'orphan conversation stream exits instead of polling forever');

  // 4. Known async channel rows (both typed and legacy prefixes) remain untouched in paused/queued with zero error events.
  for (const [id, expectedState] of [
    ['m-feishu-typed', 'paused'],
    ['m-timer-typed', 'queued'],
    ['m-sub-typed', 'queued'],
    ['m-legacy-feishu', 'paused'],
    ['m-legacy-timer', 'queued'],
    ['m-legacy-sub', 'queued'],
  ]) {
    const [row] = await h.store.pg.sql`SELECT state FROM management_messages WHERE id=${id}`;
    assert.equal(row.state, expectedState, `channel message ${id} must remain ${expectedState}`);
    const errs = await h.store.pg.sql`SELECT 1 FROM management_events WHERE message_id=${id} AND type='error'`;
    assert.equal(errs.length, 0, `channel message ${id} must not receive an error event`);
  }

  // 5. Profile eligibility boundary: legacy_unknown resumed turns NEVER receive user profile presentation or private text,
  //    whereas the server-recorded project_private turn DOES receive the configured English/concise profile.
  const requestFor = marker => requests.find(req => JSON.stringify(req.messages).includes(marker));
  const legacyPausedReq = requestFor('LEGACY_WEB_PAUSED_MARKER');
  const legacyQueuedReq = requestFor('LEGACY_WEB_QUEUED_MARKER');
  const trustedReq = requestFor('TRUSTED_PROJECT_MARKER');
  assert.ok(legacyPausedReq && legacyQueuedReq && trustedReq, 'expected model requests for legacy and trusted turns');
  for (const [label, req] of [['legacy_paused', legacyPausedReq], ['legacy_queued', legacyQueuedReq]]) {
    const serialized = JSON.stringify(req.messages);
    assert.match(req.messages[0].content, /Reply in Simplified Chinese \(zh-CN\)\./, `${label} must keep default zh-CN presentation`);
    assert.doesNotMatch(req.messages[0].content, /Reply in English\./, `${label} must not inherit profile language`);
    assert.equal(serialized.includes('SecretProfileAlias'), false, `${label} must not inject profile address`);
    assert.equal(serialized.includes('SecretProfileBackground'), false, `${label} must not inject profile background`);
    assert.equal(serialized.includes('private_presentation_context'), false, `${label} must not inject private_presentation_context`);
  }
  assert.match(trustedReq.messages[0].content, /Reply in English\./, 'project_private turn must still receive profile language');
  assert.match(trustedReq.messages[0].content, /concise/, 'project_private turn must still receive profile detail');
  assert.ok(JSON.stringify(trustedReq.messages).includes('SecretProfileAlias'), 'project_private turn must still inject private_presentation_context');
});

test('management turns preserve assistant_computer_disk_full detail and log redacted diagnostics for unexpected errors', async t => {
  let injectMode = 'disk_full';
  const rawToken = 'ghp_1234567890abcdef1234567890abcdef1234';
  let capturedManagement = null;
  const { admin } = await managementFixture(t, {
    onChannels: service => {
      capturedManagement = service.management;
      const assistants = service.management.service.assistants;
      const origTurn = assistants.turn.bind(assistants);
      assistants.turn = options => {
        const computer = origTurn(options);
        computer.sessionWorkspace = async () => {
          if (injectMode === 'disk_full') {
            throw new TaskError('assistant_computer_disk_full', 'failed', `宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。（${rawToken}）`);
          }
          if (injectMode === 'unexpected') {
            throw new Error(`unexpected storage crash with secret ${rawToken}`);
          }
          return { manager: undefined, async release() {}, async call() { throw new Error('computer_not_configured'); } };
        };
        return computer;
      };
    },
  });
  assert.ok(capturedManagement);
  const convId = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;

  // 1. TaskError('assistant_computer_disk_full') records exact code + redacted detail instead of management_agent_failed.
  const first = (await admin(`/api/management/conversations/${convId}/messages`, 'POST', { source_message: 'disk-full-1', content: '查一下当前状态' })).value;
  const firstResult = await settled(admin, convId, first.id);
  assert.equal(firstResult.messages.find(m => m.id === first.id).state, 'failed');
  const firstError = firstResult.events.find(e => e.message_id === first.id && e.type === 'error');
  assert.equal(firstError.data.error, 'assistant_computer_disk_full');
  assert.match(firstError.data.detail, /宿主机数据盘剩余空间低于安全预留.*\[REDACTED\]/);
  assert.equal(firstError.data.detail.includes(rawToken), false);

  // 2. Unexpected non-HttpError / non-TaskError falls back to management_agent_failed and logs one redacted diagnostic line.
  injectMode = 'unexpected';
  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = origConsoleError; });
  const second = (await admin(`/api/management/conversations/${convId}/messages`, 'POST', { source_message: 'unexpected-1', content: 'PRIVATE_USER_PROMPT_NEVER_LOGGED' })).value;
  const secondResult = await settled(admin, convId, second.id);
  assert.equal(secondResult.messages.find(m => m.id === second.id).state, 'failed');
  const secondError = secondResult.events.find(e => e.message_id === second.id && e.type === 'error');
  assert.equal(secondError.data.error, 'management_agent_failed');
  const diag = logged.find(entry => entry[0] === '[management] unexpected turn error:');
  assert.ok(diag, 'expected redacted console.error diagnostic for unexpected error');
  assert.equal(diag[1].conversation_id, convId);
  assert.equal(diag[1].message_id, second.id);
  assert.equal(diag[1].name, 'Error');
  assert.match(diag[1].message, /unexpected storage crash with secret \[REDACTED\]/);
  assert.equal(JSON.stringify(diag).includes(rawToken), false);
  assert.equal(JSON.stringify(diag).includes('PRIVATE_USER_PROMPT_NEVER_LOGGED'), false);
});
