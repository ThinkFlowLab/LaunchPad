import {digest} from '../../../../dist/core/security.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
import {taskToolAllowed,roleTaskCaller} from '../../../../dist/tasks/management.js';
import {attachChild,childTaskContext,waitForChildren,resumeParentTasks} from '../../../../dist/tasks/children.js';
import {roleConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
async function fixture(t){const dir=mkdtempSync(join(tmpdir(),'children-'));let s=await openStore(join(dir,'state.sqlite'),Buffer.alloc(32,5));t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','1','a')");await seed(s, "INSERT INTO policies(repository_id,enabled) VALUES('r',1)");const config=(await liveRoleConfiguration(s, 'r'));config.enabled=true;await seedRoleHead(s, 'r', config);
 const add=async id=>await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'r','task.request','queued',?,'{}')",id,id);await add('parent');
 return {get s(){return s;},add,async reopen(){s.close();s=await openStore(join(dir,'state.sqlite'),Buffer.alloc(32,5));},parent(){return copyGet(s, "SELECT * FROM tasks WHERE id='parent'");},async park(after=0){const result=await waitForChildren(s,this.parent(),{after_event_id:after,reason:'Await work'});if(result.waiting)await seed(s, "UPDATE tasks SET status='waiting_coordination',error_code='task_children_pending' WHERE id='parent'");return result;}};}
test('authorized explicit children are durable, idempotent, and distinct from ordinary task origins',async t=>{const f=await fixture(t),s=f.s;const caller=(await roleTaskCaller(s,'r','manager',{source_task_id:'parent',guard(){}})),cmd=new TaskCommands(s);
 const args={request:'Independent capability',criteria:['observable result'],as_child:true,execute:false};const a=await cmd.tool(caller,'create_task',args),b=await cmd.tool(caller,'create_task',args);assert.equal(a.id,b.id);assert.equal((await childTaskContext(s,'parent')).children.length,1);assert.equal((await childTaskContext(s,'parent')).events.length,0);const child=copyGet(s, 'SELECT * FROM tasks WHERE id=?',a.id);assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',a.id).executor_role,null);assert.equal(await taskToolAllowed(s,child,'dev','write_file'),true);assert.equal(await taskToolAllowed(s,child,'dev','run_command'),true);
 assert.equal(await taskToolAllowed(s,child,'dev','browser'),false);
 await cmd.tool(caller,'create_task',{request:'Separate report',criteria:['report']});assert.equal((await childTaskContext(s,'parent')).children.length,1);
 await assert.rejects(async ()=>cmd.tool((await roleTaskCaller(s,'r','dev',{source_task_id:'parent',guard(){}})),'create_task',args),{code:'task_management_forbidden'});
});
for(const status of ['completed','failed','cancelled','superseded','needs_help'])test(`any ${status} child wakes the parent while its sibling continues`,async t=>{const f=await fixture(t);for(const id of ['a','b']){await f.add(id);await attachChild(f.s,'parent',id);await seed(f.s, "UPDATE tasks SET status='running' WHERE id=?",id);}assert.equal((await f.park()).waiting,true);await seed(f.s, 'UPDATE tasks SET status=? WHERE id=?',status,'a');await f.reopen();await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'queued');assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='b'").status,'running');const ctx=await childTaskContext(f.s,'parent');assert.equal(ctx.events.length,1);assert.equal((await new TaskRecords(f.s).get('parent')).children.events.length,1);assert.equal((await f.park(ctx.after_event_id)).waiting,true);await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'waiting_coordination');});
test('early results, concurrent returns, active Manager and cancelled parent do not lose or replay wakes',async t=>{const f=await fixture(t);for(const id of ['a','b']){await f.add(id);await attachChild(f.s,'parent',id);}await seed(f.s, "UPDATE tasks SET status='completed' WHERE id='a'");assert.equal((await f.park()).waiting,false);const first=(await childTaskContext(f.s,'parent')).after_event_id;assert.equal((await f.park(first)).waiting,true);await seed(f.s, "UPDATE tasks SET status='needs_help' WHERE id='b'");await resumeParentTasks(f.s,()=>true);assert.equal(f.parent().status,'waiting_coordination');await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'queued');const last=(await childTaskContext(f.s,'parent')).after_event_id;assert.equal((await f.park(last)).waiting,false);assert.match((await f.park(last)).instruction,/No child/);await seed(f.s, "UPDATE tasks SET status='cancelled' WHERE id='parent'");await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'cancelled');});
test('internal retries do not wake; cursors cannot acknowledge another parent or unobserved future',async t=>{const f=await fixture(t);await f.add('a');await attachChild(f.s,'parent','a');assert.equal((await f.park()).waiting,true);for(const status of ['running','retry_wait','queued','running'])await seed(f.s, 'UPDATE tasks SET status=? WHERE id=?',status,'a');await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'waiting_coordination');assert.equal((await childTaskContext(f.s,'parent')).events.length,0);assert.equal((await f.park(10000)).error,'invalid_child_cursor');});
test('all unreturned children waiting on the environment or configuration aggregate once without waking the parent',async t=>{
 const f=await fixture(t);for(const id of ['env','config']){await f.add(id);await attachChild(f.s,'parent',id);}
 await seed(f.s, "UPDATE tasks SET status='waiting_environment',error_code='fixture_tool_scope_denied' WHERE id='env'");
 await seed(f.s, "UPDATE tasks SET status='waiting_configuration',error_code='model_not_configured' WHERE id='config'");
 assert.equal((await f.park()).waiting,true);
 const first=await new TaskRecords(f.s).get('parent'), block=first.progress.blocked_children;
 assert.equal(block.count,2);assert.deepEqual(block.statuses,['waiting_environment','waiting_configuration']);
 assert.deepEqual(block.error_codes,['fixture_tool_scope_denied','model_not_configured']);
 // The environment wait and the model configuration wait disagree, so the aggregate guesses no settings page.
 assert.equal(block.cause,null);assert.equal(block.destination,null);assert.equal(block.mixed,true);
 assert.equal(block.label,'子任务分别等待不同原因');
 const byId=Object.fromEntries(block.children.map(c=>[c.id,c]));
 assert.deepEqual([byId.env.status,byId.env.error_code,byId.config.status,byId.config.error_code],
  ['waiting_environment','fixture_tool_scope_denied','waiting_configuration','model_not_configured']);
 assert.match(byId.config.recovery,/配置/);assert.match(byId.env.recovery,/环境/);
 assert.equal(first.children.blocked.count,2);
 // Repeating the wait only records the wait trace: no child return event and no parent notification/wake.
 const before=copyGet(f.s, "SELECT count(*) n FROM task_child_events WHERE parent_id='parent'").n;
 assert.equal((await f.park()).waiting,true);assert.equal((await f.park()).waiting,true);
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_child_events WHERE parent_id='parent'").n,before);
 await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'waiting_coordination');
 assert.deepEqual((await new TaskRecords(f.s).get('parent')).progress.blocked_children,block);
 // Any sibling that can still return keeps the ordinary wait-first contract and no aggregate block.
 await seed(f.s, "UPDATE tasks SET status='running',error_code=NULL WHERE id='env'");
 const mixed=await new TaskRecords(f.s).get('parent');assert.equal(mixed.progress.blocked_children,null);assert.equal(mixed.children.blocked,null);
 assert.equal((await f.park()).waiting,true);assert.equal(f.parent().status,'waiting_coordination');
});

test('the aggregate cause and destination come from each child failure cause, not from its waiting status',async t=>{
 const block=async (children)=>{
  const f=await fixture(t);for(const [id,status,error] of children){await f.add(id);await attachChild(f.s,'parent',id);await seed(f.s, 'UPDATE tasks SET status=?,error_code=? WHERE id=?',status,error,id);}
  assert.equal((await f.park()).waiting,true);
  return (await new TaskRecords(f.s).get('parent')).progress.blocked_children;
 };
 // Model, role and repository causes are classified by explainFailure, so only the matching settings page is offered.
 const model=await block([['model','waiting_configuration','model_not_configured']]);
 assert.deepEqual([model.cause,model.destination,model.mixed,model.label],
  ['model',{section:'model',caption:'打开项目模型配置'},false,'子任务等待模型配置']);
 const roles=await block([['role','waiting_configuration','role_configuration_changed'],['harness','waiting_configuration','unknown_role_harness']]);
 assert.deepEqual([roles.cause,roles.destination,roles.mixed],['role_configuration',{section:'roles',caption:'打开角色配置'},false]);
 for(const code of ['repository_has_no_commit','unsafe_skill_file']){
  const repository=await block([['repo','waiting_configuration',code]]);
  assert.deepEqual([repository.cause,repository.destination,repository.mixed,repository.label],
   ['repository',null,false,'子任务等待仓库内容或规则修正'],code);
  assert.match(repository.children[0].recovery,/仓库内容或规则/);
 }
 // Bot-attributed waits stay bot-attributed even in a configuration/environment wait and offer no settings page.
 for(const [status,code] of [['waiting_configuration','pi_environment_required'],['waiting_environment','repository_tree_invalid']]){
  const bot=await block([['bot',status,code]]);
  assert.deepEqual([bot.cause,bot.destination,bot.mixed,bot.label],['bot',null,false,'子任务等待处理'],code);
  // The child recovery names the bot cause instead of the waiting state's environment/configuration wording.
  assert.match(bot.children[0].recovery,/bot 自身/);
  assert.doesNotMatch(bot.children[0].recovery,/环境或外部条件恢复/);
  assert.doesNotMatch(bot.children[0].recovery,/修正配置/);
 }
 // Disagreement (including a model child next to a repository child) falls back to the neutral child entry.
 const mixed=await block([['model','waiting_configuration','model_not_configured'],['repo','waiting_configuration','repository_has_no_commit']]);
 assert.deepEqual([mixed.cause,mixed.destination,mixed.mixed,mixed.label,mixed.action],
  [null,null,true,'子任务分别等待不同原因','请打开子任务查看各自的阻塞原因；条件恢复后子任务会自动继续。']);
});

test('dependency decisions remain with parent: failure does not start successors, ready work keeps FIFO',async t=>{
 const f=await fixture(t),cmd=new TaskCommands(f.s),caller=(await roleTaskCaller(f.s,'r','manager',{source_task_id:'parent',guard(){}}));
 const make=async (name,execute)=>(await cmd.tool(caller,'create_task',{request:name,criteria:['Accept '+name],as_child:true,execute})).id;
 const a=await make('A independent',true),b=await make('B independent',true),c=await make('C requires A',false),d=await make('D requires B and C',false);
 assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',c).status,'paused');assert.equal((await f.park()).waiting,true);
 await seed(f.s, "UPDATE tasks SET status='failed' WHERE id=?",a);await resumeParentTasks(f.s,()=>false);assert.equal(f.parent().status,'queued');assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',c).status,'paused');
 await cmd.tool(caller,'manage_task',{task_id:a,action:'retry'});await seed(f.s, "UPDATE tasks SET status='completed' WHERE id=?",a);await cmd.tool(caller,'manage_task',{task_id:c,action:'retry'});
 assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',c).status,'queued');assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',d).status,'paused');
 assert.ok(copyGet(f.s, 'SELECT queue_seq FROM tasks WHERE id=?',b).queue_seq<copyGet(f.s, 'SELECT queue_seq FROM tasks WHERE id=?',c).queue_seq);
 await seed(f.s, "UPDATE tasks SET status='completed' WHERE id IN (?,?)",b,c);await cmd.tool(caller,'manage_task',{task_id:d,action:'retry'});assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',d).status,'queued');assert.notEqual(f.parent().status,'completed');
});

test('an assigned child can read its parent contract but cannot acquire unrelated task or parent write access',async t=>{
 const f=await fixture(t),cmd=new TaskCommands(f.s),manager=(await roleTaskCaller(f.s,'r','manager',{source_task_id:'parent',guard(){}}));
 const {id}=await cmd.tool(manager,'create_task',{request:'Independent child',criteria:['Deliver evidence'],as_child:true});
 await seed(f.s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,role,context_snapshot,config_snapshot) VALUES('child-run',?,'execution',1,1,'now','running','dev','{}','{}')",id);
 const child=(await roleTaskCaller(f.s,'r','dev',{source_task_id:id,source_run_id:'child-run',guard(){}}));
 assert.ok((await cmd.tool(child,'read_managed_task',{task_id:'parent'})).task.contract);
 const sibling=(await cmd.tool(manager,'create_task',{request:'Sibling capability',criteria:['Deliver sibling evidence'],as_child:true})).id;
 assert.ok((await cmd.tool(child,'read_managed_task',{task_id:sibling})).task.contract);
 // Family reads retain original shared evidence, in both directions, without a management grant.
 for(const target of ['parent',sibling]){
  const records=new TaskRecords(f.s);await records.history(target,'repository_evolved',{merge_sha:target+'-original-evidence'});
  const source='task_history:'+copyGet(f.s, 'SELECT max(id) id FROM task_history WHERE task_id=?',target).id;
  assert.equal(JSON.parse((await cmd.tool(child,'read_managed_task',{task_id:target,source})).record.chunk).data.merge_sha,target+'-original-evidence');
 }
 await seed(f.s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,role,context_snapshot,config_snapshot) VALUES('parent-run','parent','execution',1,1,'now','running','reviewer','{}','{}')");
 const parentWorker=(await roleTaskCaller(f.s,'r','reviewer',{source_task_id:'parent',source_run_id:'parent-run',guard(){}}));
 assert.ok((await cmd.tool(parentWorker,'read_managed_task',{task_id:id})).task.contract);
 await assert.rejects(()=>cmd.tool(child,'manage_task',{task_id:sibling,action:'pause'}),{code:'task_management_forbidden'});
 await seed(f.s, "UPDATE task_runs SET status='succeeded' WHERE id='child-run'");
 await assert.rejects(()=>cmd.tool(child,'read_managed_task',{task_id:sibling}),{code:'task_not_owned'});
 await seed(f.s, "UPDATE task_runs SET status='running' WHERE id='child-run'");
 await assert.rejects(()=>cmd.tool(child,'manage_task',{task_id:'parent',action:'pause'}),{code:'task_management_forbidden'});
 await f.add('unrelated');await assert.rejects(()=>cmd.tool(child,'read_managed_task',{task_id:'unrelated'}),{code:'task_not_owned'});
});


test('ordinary create_task retries retain their pre-child-feature idempotency key across upgrade',async t=>{
 const f=await fixture(t),cmd=new TaskCommands(f.s),caller=(await roleTaskCaller(f.s,'r','manager',{source_task_id:'parent',guard(){}}));
 const request='Existing ordinary report',criteria=['Report facts'];const first=await cmd.tool(caller,'create_task',{request,criteria});
 const contract={goal:request,criteria,scope:[request],endpoint:'report'},revision=copyGet(f.s, "SELECT revision FROM task_records WHERE task_id='parent'").revision;
 const legacy='managed:'+digest(JSON.stringify([caller.owner_key,caller.source_message,caller.source_task_id,revision,request,contract,caller.role]));
 await seed(f.s, 'UPDATE tasks SET unique_key=? WHERE id=?',legacy,first.id);
 const retried=await cmd.tool(caller,'create_task',{request,criteria});assert.equal(retried.id,first.id);assert.equal(retried.replayed,true);
});

test('accepted children do not satisfy a missing parent integration criterion or override parent QA',async t=>{
 const f=await fixture(t),records=new TaskRecords(f.s);
 await records.contract('parent',{goal:'Deliver both products and their integrated journey',scope:['suite'],criteria:['A works','B works','Integrated journey invokes A and B'],endpoint:'report'});
 const pass={outcome:'pass',reason:'Verified child capability',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
 for(const id of ['a','b']){await f.add(id);await attachChild(f.s,'parent',id);const c=await records.submit(id,[{kind:'report',reference:id+'.md',version:'v1',content:'Verified product'}],[],{summary:'Child delivered'});await records.decide(id,c.id,c.revision,pass);}
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM tasks WHERE id IN ('a','b') AND status='completed'").n,2);
 assert.notEqual(f.parent().status,'completed');
 const c=await records.submit('parent',[{kind:'report',reference:'suite.md',version:'v1',content:'A and B delivered, no integration'}],[],{summary:'Both children accepted'});
 await records.decide('parent',c.id,c.revision,{...pass,outcome:'return',reason:'Parent integrated journey is missing',gaps:['No runnable journey invokes both real products'],core_complete:false,required_evidence_complete:false});
 assert.notEqual(f.parent().status,'completed');assert.equal((await records.get('parent')).acceptance.outcome,'return');
 assert.equal((await childTaskContext(f.s,'parent')).children.every(c=>c.acceptance.outcome==='pass'),true);
});
