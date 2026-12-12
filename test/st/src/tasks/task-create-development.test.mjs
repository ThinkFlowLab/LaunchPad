import {digest} from '../../../../dist/core/security.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {historyData} from '../../../../dist/storage/payloads.js';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {roleTaskCaller,taskToolAllowed} from '../../../../dist/tasks/management.js';
import {assertRequestPullRequest} from '../../../../dist/tasks/pull-request.js';
import {taskPermissions} from '../../../../dist/tasks/configuration.js';
import {TaskError} from '../../../../dist/agent/common.js';
import {roleConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
async function fixture(t){
 const s=await openStore(':memory:',Buffer.alloc(32,7));t.after(()=>s.close());
 await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','1','a')");await scriptedRoles(s,'r');
 await seed(s, "INSERT INTO policies(repository_id,enabled,development_enabled) VALUES('r',1,1)");
 const cfg=(await liveRoleConfiguration(s, 'r'));cfg.enabled=true;await seedRoleHead(s, 'r', cfg);
 await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('parent','r','development.issue','running','Full roadmap','{}')");
 await new TaskRecords(s).contract('parent',{goal:'Full roadmap',scope:['Full roadmap'],criteria:['Both capabilities and integration'],endpoint:'reviewable_pull_request'});
 const caller=(await roleTaskCaller(s,'r','manager',{source_task_id:'parent',guard(){if(copyGet(s, "SELECT status FROM tasks WHERE id='parent'").status==='cancelled')throw new TaskError('task_claim_revoked','cancelled');}}));
 return {s,caller,commands:new TaskCommands(s),args:{request:'Deliver an independent capability',criteria:['Executable tests and working capability'],endpoint:'reviewable_pull_request'}};
}
test('D admission uses ordinary development authority, with identical independent and child execution',async t=>{
 const {s,caller,commands,args}=await fixture(t);assert.equal(copyGet(s, 'SELECT work_settings FROM policies').work_settings,'{}');
 const plain=await commands.tool(caller,'create_task',args),child=await commands.tool(caller,'create_task',{...args,as_child:true});
 assert.ok(plain.id);assert.ok(child.id);assert.notEqual(plain.id,child.id);
 for(const result of [plain,child]){const task=copyGet(s, 'SELECT * FROM tasks WHERE id=?',result.id);assert.equal(task.kind,'task.request');assert.deepEqual(JSON.parse(copyGet(s, 'SELECT writes FROM task_write_grants WHERE task_id=?',task.id).writes),['pull_request']);assert.equal(task.object_number,null);await assertRequestPullRequest(s,task);assert.deepEqual((await taskPermissions(s,task)).writes,['code','pull_request']);assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',task.id).executor_role,null);assert.equal(await taskToolAllowed(s,task,'dev','write_file'),true);assert.equal((await commands.tool(caller,'create_task',{...args,...(result===child?{as_child:true}:{})})).id,result.id);}
 assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,1);
 const report=await commands.tool(caller,'create_task',{request:'Observe repository facts',criteria:['Factual report']});assert.equal(copyGet(s, 'SELECT kind FROM tasks WHERE id=?',report.id).kind,'task.request');
 // An ordinary task inherits the capability ceiling (#850) for its own checkout; a PR needs a grant (#814).
 assert.deepEqual((await taskPermissions(s,copyGet(s, 'SELECT * FROM tasks WHERE id=?',report.id))).writes,['code']);
});
test('refused development creation returns useful feedback, leaves no task and allows a different decision',async t=>{
 const {s,caller,commands,args}=await fixture(t);await seed(s, "UPDATE policies SET capability_ceiling='comment'");const before=copyGet(s, 'SELECT count(*) n FROM tasks').n;
 const refused=await commands.tool(caller,'create_task',{...args,as_child:true});assert.equal(refused.error,'capability_ceiling');assert.equal(refused.needed,'develop');assert.equal(refused.ceiling,'comment');assert.equal(refused.created,false);assert.match(refused.instruction,/capability ceiling/);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,before);assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,0);
 assert.ok((await commands.tool(caller,'create_task',{request:'Report missing development setup',criteria:['Name missing setup']})).id);
});
test('development intent and parent linkage cannot turn an ordinary report into source write authority',async t=>{
 // Ordinary tasks inherit the ceiling (#850); one an administrator narrowed to no writes lends none.
 const {s,commands,args}=await fixture(t);await seed(s, "UPDATE tasks SET kind='task.request' WHERE id='parent'");await seed(s, `UPDATE policies SET work_settings='{"task.request":{"writes":[]}}'`);
 const caller=(await roleTaskCaller(s,'r','manager',{source_task_id:'parent',guard(){}}));
 for(const as_child of [false,true])assert.equal((await commands.tool(caller,'create_task',{...args,as_child})).error,'task_external_write_forbidden');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,1);
});
test('task creation feedback never swallows live cancellation; ordinary development can be revoked',async t=>{
 const {s,caller,commands,args}=await fixture(t);const {id}=await commands.tool(caller,'create_task',args);await seed(s, "UPDATE policies SET capability_ceiling='comment'");await assert.rejects(()=>assertRequestPullRequest(s,copyGet(s, 'SELECT * FROM tasks WHERE id=?',id)),{code:'granted_write_lowered',state:'waiting_permission'});
 await seed(s, "UPDATE tasks SET status='cancelled' WHERE id='parent'");await assert.rejects(()=>commands.tool(caller,'create_task',args),{code:'task_claim_revoked'});
});

test('an upgraded create retry reuses a legacy software request instead of duplicating it',async t=>{
 const {s,caller,commands,args}=await fixture(t);const first=await commands.tool(caller,'create_task',args);
 const contract={goal:args.request,criteria:args.criteria,scope:[args.request],endpoint:args.endpoint};
 const revision=copyGet(s, "SELECT revision FROM task_records WHERE task_id='parent'").revision;
 const key='managed:'+digest(JSON.stringify([caller.owner_key,caller.source_message,caller.source_task_id,revision,args.request,contract,caller.role]));
 await seed(s, "UPDATE tasks SET kind='task.request',unique_key=? WHERE id=?",key,first.id);
 const retry=await commands.tool(caller,'create_task',args);assert.equal(retry.id,first.id);assert.equal(retry.replayed,true);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,2);
});

test('a native Manager observes admission failure and finishes a coordination turn without a runtime retry',async t=>{
 const {createServer}=await import('node:http'),{once}=await import('node:events');
 const {runRole}=await import('../../../../dist/roles/run.js'),{Redactor}=await import('../../../../dist/agent/common.js');
 const {s}=await fixture(t);let requests=0;
 const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);requests++;
  const observations=body.messages.filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}});
  const error=observations.find(m=>m.error==='invalid_task_endpoint');
  const name=error?'finish_coordination':'create_task',args=error?{action:'continue',reason:'Keep the full parent goal; correct the endpoint and continue planning.'}:{request:'Invalid endpoint combination',criteria:['Working code'],intent:'development',endpoint:'report',as_child:true};
  if(error){assert.equal(error.created,false);assert.equal(error.source_ref,'task:parent');}
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'call-'+requests,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+'/v1',s.secrets.seal({value:'fixture'},'model:m'));await seed(s, "UPDATE policies SET model_id='m'");
 const task=copyGet(s, "SELECT * FROM tasks WHERE id='parent'");
 const result=await runRole({store:s,task,redactor:new Redactor(),guard:async()=>{},system:'Coordinate without accepting or publishing. Preserve the full parent goal.',prompt:'Use tool feedback to continue this coordination turn.',tools:[{type:'function',function:{name:'finish_coordination',description:'Return a coordination note, without completing the task.',parameters:{type:'object',properties:{action:{type:'string'},reason:{type:'string'}},required:['action','reason']}}}],execute:async()=>{throw Error('unexpected tool');},finish:{name:'finish_coordination',validate:x=>x}},'manager');
 assert.match(result.result.reason,/full parent goal/);assert.equal(requests,2);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,1);assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,0);assert.equal(copyGet(s, "SELECT count(*) n FROM task_runs WHERE role='manager' AND status='fault'").n,0);assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='parent'").status,'running');
 const observations=copyAll(s, "SELECT type,data FROM task_history WHERE task_id='parent' AND type='tool_observation'");
 assert.ok((await Promise.all(observations.map(row=>historyData(s,row)))).some(data=>data.includes('invalid_task_endpoint')));
});
