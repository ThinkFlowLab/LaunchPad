import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { openStore, seed, seedRoleHead } from '../../fixtures/store.mjs';
import {TaskRecords} from '../../../dist/tasks/service.js';
import {recoverWithManager} from '../../../dist/roles/manager-recovery.js';
import {runTeam} from '../../../dist/roles/team.js';
import {roleBackendWorkspace} from '../../../dist/roles/workspace.js';
import {Workspace} from '../../../dist/agent/workspace.js';
import {automaticState} from '../../../dist/agent/failures.js';
import {Redactor} from '../../../dist/agent/common.js';
import {configureModelRetry} from '../../../dist/agent/runtime.js';
import {fakeRunner} from '../../fixtures/pi-mailbox.mjs';
import '../../fixtures/scripted-driver.mjs';
import { copyGet, copyAll } from '../../fixtures/identity-copies.mjs';
const call=(name,args)=>({role:'assistant',tool_calls:[{id:Math.random().toString(36).slice(2),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
async function setup(t,handler){const root=mkdtempSync(join(tmpdir(),'manager-recovery-'));let s=await openStore(join(root,'control.sqlite'),Buffer.alloc(32,4));let failing=false,action='resume';const requests=[];const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):null;if(body)requests.push(body);res.setHeader('content-type','application/json');if(failing){res.writeHead(503);res.end('{"error":{"message":"injected outage"}}');return;}const message=handler?await handler(body,requests.length):{role:'assistant',tool_calls:[{id:'finish',type:'function',function:{name:'finish_coordination',arguments:JSON.stringify({action,reason:'Coordinate recovery using retained evidence',help_from:'project owner',resume_condition:'CI budget restored',delay_seconds:30})}}]};res.end(JSON.stringify({choices:[{message}]}));});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{s.close();server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true});});await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/project','o','a')");await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+'/v1',s.secrets.seal({value:'fixture'},'model:m'));await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");await seedRoleHead(s, 'r', {enabled:true,harnesses:{manager:'scripted'}});await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input) VALUES('t','r','task.request','retry_wait','prepare','Recover',?)",JSON.stringify({manager_feedback:{code:'team_no_progress',detail:'retained interruption'}}));await new TaskRecords(s).contract('t',{goal:'Recover without publication',scope:[],criteria:['retain evidence'],endpoint:'artifact'});return {get s(){return s;},requests,setFail(v){failing=v;},setAction(v){action=v;},async reopen(){s.close();s=await openStore(join(root,'control.sqlite'),Buffer.alloc(32,4));},task(){return copyGet(s, "SELECT * FROM tasks WHERE id='t'");}};}
test('Manager provider failure retains recovery state; restart and retry resume without publication',async t=>{
 configureModelRetry({baseMs:1});t.after(()=>configureModelRetry(null));
 const f=await setup(t);f.setFail(true);
 await assert.rejects(recoverWithManager(f.s,f.task(),async()=>{},new Redactor()),e=>/model_/.test(e.code));
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE state='http_error'").n,6,'exhaust the initial request and all five retries');
 assert.ok(JSON.parse(f.task().input).manager_feedback);assert.equal(automaticState('team_no_progress','needs_replan'),'retry_wait');
 await f.reopen();assert.equal(f.task().status,'retry_wait');f.setFail(false);await recoverWithManager(f.s,f.task(),async()=>{},new Redactor());
 assert.equal(JSON.parse(f.task().input).manager_feedback,undefined);assert.equal(copyGet(f.s, 'SELECT count(*) n FROM github_effects').n,0);
 assert.ok(copyGet(f.s, "SELECT count(*) n FROM task_runs WHERE role='manager' AND status='fault'").n>=1);
 assert.ok(copyGet(f.s, "SELECT count(*) n FROM task_runs WHERE role='manager' AND status='succeeded'").n>=1);
});
for(const action of ['wait','needs_help'])test(`Manager explicitly chooses ${action} with retained wake/help condition`,async t=>{const f=await setup(t);f.setAction(action);await seed(f.s, "UPDATE tasks SET kind='review.issue' WHERE id='t'");await assert.rejects(recoverWithManager(f.s,f.task(),async()=>{},new Redactor()),e=>e.code===(action==='wait'?'manager_deferred':'manager_needs_help'));const v=JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE type='manager_disposition' ORDER BY id DESC LIMIT 1").data);assert.equal(v.resume_condition,'CI budget restored');assert.equal(v.help_from,'project owner');
 // A review Manager's defer is auditable; asking for help is not a deferral and records none (F5).
 const decisions=copyAll(f.s, "SELECT data FROM task_history WHERE type='publication_decision' ORDER BY id").map(row=>JSON.parse(row.data));
 assert.deepEqual(decisions.map(value=>[value.decision,value.manager_action,value.reason,value.coverage]),action==='wait'?[['defer','wait','Coordinate recovery using retained evidence','available']]:[]);});

test('Manager recovery of an unsupported legacy phase preserves task identity and confirmed effects',async t=>{const f=await setup(t);await seed(f.s, "UPDATE tasks SET phase='validate' WHERE id='t'");await seed(f.s, "INSERT INTO github_effects VALUES('confirmed','t','branch','{}','sent','{}','marker')");await recoverWithManager(f.s,f.task(),async()=>{},new Redactor());assert.equal(f.task().phase,'prepare');assert.equal(copyGet(f.s, "SELECT state FROM github_effects WHERE id='confirmed'").state,'sent');});

test('Manager recovery control session aligns prompt/toolset, preserves main session and steering, and transitions to runTeam nominating an accepted child',async t=>{
 let phase='recovery',recoveryTurns=0;
 const f=await setup(t,(body)=>{
  const toolNames=body.tools.map(tool=>tool.function.name);
  if(phase==='recovery'){
   recoveryTurns++;
   if(recoveryTurns===1){
    assert.match(body.messages[0].content,/Task Manager recovery gate/);
    assert.match(body.messages[0].content,/action: "resume"/);
    assert.doesNotMatch(body.messages[0].content,/You coordinate this task\./);
    for(const required of ['finish_coordination','read_publication_context','read_task_record','read_task_history','read_recovery_source','read_managed_task']){
     assert.ok(toolNames.includes(required),`missing recovery tool ${required}`);
    }
    for(const forbidden of ['nominate_delivery','delegate_role','create_task','manage_task','grant_writes','list_managed_tasks','web_read','list_project_secrets','add_project_secrets']){
     assert.ok(!toolNames.includes(forbidden),`unexpected recovery tool ${forbidden}`);
    }
    const input=JSON.parse(body.messages[1].content);
    assert.match(input.instructions,/nominate_delivery/);
    assert.equal(input.live_steering,undefined,'control session must not consume human live_steering');
    return call('finish_coordination',{action:'wait',reason:''});
   }
   const repairMsg=JSON.stringify(body.messages.at(-1));
   assert.match(repairMsg,/finish_coordination/);
   assert.doesNotMatch(repairMsg,/Delivery nomination requires an exact offered latest worker result_ref/);
   return call('finish_coordination',{action:'resume',reason:'Child task is accepted; enter normal team coordination to nominate it'});
  }
  // Normal runTeam turn immediately after recovery resume.
  assert.ok(toolNames.includes('nominate_delivery'),'runTeam must offer nominate_delivery');
  assert.ok(toolNames.includes('read_child_tasks'),'runTeam must offer read_child_tasks');
  const teamInput=JSON.parse(body.messages[1].content);
  assert.ok(Array.isArray(teamInput.live_steering)&&teamInput.live_steering.some(m=>String(m).includes('Prefer child summary')),'runTeam receives preserved live_steering');
  return call('nominate_delivery',{result_ref:'task:child',summary:'Parent aggregated delivery from accepted child'});
 });
 const {taskAuthorizationFence}=await import('../../../dist/tasks/management.js');
 const fence=await taskAuthorizationFence(f.s,f.task(),'manager');
 const savedSession=[{role:'assistant',content:'main team state'}];
 const savedState={harness:'scripted',marker:'keep-main-state'};
 const savedRuntime={workspace_id:'main-ws',generation:1};
 await seed(f.s, "INSERT INTO role_instances(id,task_id,role,definition,harness,session,harness_state,runtime,source_fence,sequence,updated_at) VALUES('mgr-main','t','manager',?,'scripted',?,?,?,?,2,'now')",
  JSON.stringify({id:'manager',prompt:'prior',version:'v0'}),JSON.stringify(savedSession),JSON.stringify(savedState),JSON.stringify(savedRuntime),fence);
 await seed(f.s, "INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES('t','live_steering',?,'2026-12-25T00:00:00Z','human')",
  JSON.stringify({guidance_id:'g-keep',instruction:'Prefer child summary',actor:'human',source:'console'}));
 await seed(f.s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,result) VALUES('child','r','task.request','running','Child work','{}',?)",
  JSON.stringify({summary:'Child completed cleanly',artifacts:[]}));
 const records=new TaskRecords(f.s);
 await records.contract('child',{goal:'Child goal',scope:[],criteria:['done'],endpoint:'artifact'});
 const childRec=await records.get('child');
 await seed(f.s, "UPDATE tasks SET status='completed' WHERE id='child'");
 await seed(f.s, "INSERT INTO task_children VALUES('t','child','now')");
 await seed(f.s, "UPDATE task_records SET candidate=?,acceptance=? WHERE task_id='child'",
  JSON.stringify({id:'c1',revision:childRec.revision,artifacts:[]}),
  JSON.stringify({outcome:'pass',revision:childRec.revision,candidate_id:'c1'}));

 await recoverWithManager(f.s,f.task(),async()=>{},new Redactor());
 assert.equal(recoveryTurns,2);
 assert.equal(JSON.parse(f.task().input).manager_feedback,undefined,'resume clears manager_feedback');
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='steering_delivered'").n,0,'recovery control session leaves live_steering untouched');
 const instAfterRecovery=copyGet(f.s, "SELECT session,harness_state,runtime FROM role_instances WHERE id='mgr-main'");
 assert.deepEqual(JSON.parse(instAfterRecovery.session),savedSession,'recovery preserves main manager session');
 assert.deepEqual(JSON.parse(instAfterRecovery.harness_state),savedState,'recovery preserves main manager harness_state');
 assert.deepEqual(JSON.parse(instAfterRecovery.runtime),savedRuntime,'recovery preserves main manager runtime');

 phase='team';
 await seed(f.s, "UPDATE tasks SET status='running' WHERE id='t'");
 const submitTool={type:'function',function:{name:'submit_report',description:'Submit report',parameters:{type:'object',properties:{summary:{type:'string'}},required:['summary']}}};
 const nominated=await runTeam({store:f.s,task:f.task(),redactor:new Redactor(),guard:async()=>{},system:'Team task',prompt:'{}',tools:[submitTool],finish:{name:'submit_report',validate:v=>v},maxTurns:6},{prepare:async()=>{}});
 assert.equal(nominated.summary,'Parent aggregated delivery from accepted child');
 const nominationEvent=JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE task_id='t' AND type='delivery_nominated'").data);
 assert.equal(nominationEvent.sources[0].task_id,'child');
});

test('Pi recovery control session runs ephemerally without native_access or clobbering main Pi harness_state',async t=>{
 const f=await setup(t);
 await seedRoleHead(f.s, 'r', {enabled:true,harnesses:{manager:'pi'}});
 await seed(f.s, "UPDATE tasks SET generation=1 WHERE id='t'");
 const {taskAuthorizationFence}=await import('../../../dist/tasks/management.js');
 const fence=await taskAuthorizationFence(f.s,f.task(),'manager');
 const savedState={harness:'pi',sessionId:'main-pi-session',transcript:'/tmp/main-pi.jsonl'};
 const savedRuntime={workspace_id:'main-pi-ws',generation:1};
 await seed(f.s, "INSERT INTO role_instances(id,task_id,role,definition,harness,session,harness_state,runtime,source_fence,sequence,updated_at) VALUES('mgr-pi','t','manager',?,'pi','[]',?,?,?,3,'now')",
  JSON.stringify({id:'manager',prompt:'prior',version:'v0'}),JSON.stringify(savedState),JSON.stringify(savedRuntime),fence);
 const runner=fakeRunner(),task=f.task();
 const workspace=new Workspace(f.s,runner.manager,task,new Redactor(),async()=>{},()=>{});
 await recoverWithManager(f.s,task,async()=>{},new Redactor(),undefined,roleBackendWorkspace(workspace,undefined,{ephemeral:true}));
 assert.equal(JSON.parse(f.task().input).manager_feedback,undefined);
 const parsed=[...runner.spaces.values()].map(sp=>sp.parsed).find(Boolean);
 assert.ok(parsed,'Pi runner received recovery config');
 assert.deepEqual(parsed.finish_tools,['finish_coordination']);
 assert.equal(parsed.native_access,undefined);
 assert.equal(parsed.session_store,undefined);
 assert.equal(parsed.task_steering,undefined);
 const toolNames=parsed.tools.map(tool=>tool.function.name);
 assert.ok(toolNames.includes('finish_coordination'));
 for(const forbidden of ['create_task','manage_task','grant_writes','list_managed_tasks','nominate_delivery','web_read']){
  assert.ok(!toolNames.includes(forbidden),`unexpected Pi recovery tool ${forbidden}`);
 }
 const inst=copyGet(f.s, "SELECT harness_state,runtime FROM role_instances WHERE id='mgr-pi'");
 assert.deepEqual(JSON.parse(inst.harness_state),savedState,'Pi recovery control session preserves main harness_state');
 assert.deepEqual(JSON.parse(inst.runtime),savedRuntime,'Pi recovery control session preserves main runtime');
});
