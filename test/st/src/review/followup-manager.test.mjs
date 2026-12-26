import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {assessFollowups} from '../../../../dist/tasks/followups.js';
import {Redactor} from '../../../../dist/agent/common.js';
import {configureModelRetry} from '../../../../dist/agent/runtime.js';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
const call=(name,args)=>({role:'assistant',tool_calls:[{id:'tool',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const residual={key:'e2e-documentation',description:'A stale E2E absence claim remains',evidence:'docs/known-issues.md versus package.json',impact:'Documentation ambiguity only',conditions:'Reading the inherited known-issues header',workaround:'Use package.json as the tooling authority',delivery_impact:'Does not block delivered functionality',nonblocking_reason:'All required product behavior and tests pass',goal:'Fix this specific stale E2E claim',criteria:['The absence claim agrees with actual scripts']};
const verdict={outcome:'pass_with_issues',reason:'Core is verified',gaps:[],residuals:[residual],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
async function fixture(t,respond){
 const s=await openStore(':memory:',Buffer.alloc(32,5));t.after(()=>s.close());await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','test','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/repo','o','a')");
 for(const id of ['parent','existing'])await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'r','task.request','queued',?,'{}')",id,id);
 await seedRoleHead(s, 'r', {enabled:true,harnesses:{manager:'scripted'}});
 const requests=[];const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;const body=JSON.parse(raw);requests.push(body);try{const message=await respond(body,requests.length);res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:200,completion_tokens:80}}));}catch(e){res.writeHead(502);res.end('{}');}});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+'/v1',s.secrets.seal({value:'test'},'model:m'));await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");
 const records=new TaskRecords(s);await records.contract('parent',{goal:'Verified delivery',scope:['docs'],criteria:['Evidence checked'],endpoint:'artifact',source:{}});const candidate=await records.submit('parent',[{kind:'report',reference:'report.md',version:'v1'}],[],{});
 const task=copyGet(s, "SELECT * FROM tasks WHERE id='parent'");return {s,records,candidate,task,requests,workspace:{store:s,task,guard:async()=>{},redactor:new Redactor(),log:()=>{}}};
}
test('real Native Manager tool loop consumes objective QA impact, searches existing work and ranks/links without changing QA',async t=>{
 const f=await fixture(t,(body,n)=>{
 if(n===1){assert.ok(body.messages[0].content.includes('P0:'));assert.ok(body.messages[0].content.includes('not QA'));
 assert.match(body.messages[0].content,/submit_followup_plan/);
 assert.doesNotMatch(body.messages[0].content,/You coordinate this task\./);
 const toolNames=body.tools.map(t=>t.function.name);
 assert.ok(toolNames.includes('submit_followup_plan'));assert.ok(toolNames.includes('search_project_tasks'));
 for(const forbidden of ['create_task','manage_task','grant_writes','list_managed_tasks','nominate_delivery','finish_coordination','web_read','list_project_secrets','add_project_secrets']){
  assert.ok(!toolNames.includes(forbidden),`unexpected tool in followup control session: ${forbidden}`);
 }
 // Role runs keep the role's system prompt, so the planning rules (#710) travel in the prompt.
 const input=JSON.parse(body.messages[1].content);assert.match(input.instructions,/Choose none to keep a residual as a suggestion/);assert.match(input.instructions,/without its author's quoted request/);
 assert.equal(input.reviewed_object,null);assert.deepEqual(input.executor,{role:'dev',can:{edit_files:false,run_commands:true,github_write:false}});
 assert.ok(body.tools.find(t=>t.function.name==='submit_followup_plan').function.parameters.properties.items.items.required.includes('needs'));
 return call('search_project_tasks',{query:'existing'});}
 assert.ok(body.messages.at(-1).content.includes('existing'));assert.ok(!body.messages.at(-1).content.includes('task_record_not_found'));
 return call('submit_followup_plan',{items:[{key:residual.key,priority:'P3',reason:'Only stale documentation; package.json is a workaround, no delivery blocked',evidence_refs:[residual.evidence],action:'supplement',task_id:'existing',needs:[]}]});});
 const original=JSON.stringify(verdict);await assessFollowups(f.s,f.task,f.candidate,verdict,f.workspace,async()=>{},new Redactor());assert.equal(JSON.stringify(verdict),original);
 const row=copyGet(f.s, 'SELECT * FROM task_followup_plans');assert.ok(row,JSON.stringify(copyAll(f.s, "SELECT type,data FROM task_history WHERE type='followup_plan_deferred'")));assert.equal(JSON.parse(row.plan)[0].priority,'P3');assert.equal(f.requests.length,2);
 const accepted=await f.records.decide('parent',f.candidate.id,f.candidate.revision,verdict);assert.deepEqual(accepted.followups,['existing']);assert.equal(accepted.outcome,'pass_with_issues');assert.equal(copyGet(f.s, 'SELECT count(*) n FROM tasks').n,2);
});
test('Manager infrastructure failure does not invalidate an independent pass or stop residual queue admission',async t=>{
 configureModelRetry({baseMs:1});t.after(()=>configureModelRetry(null));
 const f=await fixture(t,()=>{throw Error('provider unavailable');});await assessFollowups(f.s,f.task,f.candidate,verdict,f.workspace,async()=>{},new Redactor());assert.equal(copyGet(f.s, 'SELECT manager_ref FROM task_followup_plans').manager_ref,'framework:default-P2');
 assert.equal(f.requests.length,6,'the initial request and all five retries fail before the fallback');
 const accepted=await f.records.decide('parent',f.candidate.id,f.candidate.revision,verdict);const child=copyGet(f.s, 'SELECT * FROM tasks WHERE id=?',accepted.followups[0]);assert.equal(child.status,'queued');assert.equal(child.priority,'P2');assert.ok(copyGet(f.s, "SELECT id FROM task_history WHERE type='followup_plan_deferred'"));
});

test('QA impact → Manager related-work plan queues follow-up directly with recorded relation without pausing for Coordinator',async t=>{
 const f=await fixture(t,()=>call('submit_followup_plan',{items:[{key:residual.key,priority:'P3',reason:'Distinct docs defect on a shared surface, core delivery is complete',evidence_refs:[residual.evidence],action:'related',task_id:'existing',needs:[]}]}));
 await seed(f.s, "UPDATE tasks SET status='running' WHERE id='existing'");await assessFollowups(f.s,f.task,f.candidate,verdict,f.workspace,async()=>{},new Redactor());
 const accepted=await f.records.decide('parent',f.candidate.id,f.candidate.revision,verdict),child=accepted.followups[0];
 assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',child).status,'queued');
 assert.equal(copyGet(f.s, "SELECT relationship FROM task_relations WHERE source_task_id=? AND target_task_id='existing'",child).relationship,'related');
 assert.equal((await f.records.get(child)).acceptance,null);assert.equal((await f.records.get(child)).priority.level,'P3');
});

test('Pi Manager planning uses the same post-QA decision protocol through the control mailbox',async t=>{
 const {fakeRunner}=await import('../../../fixtures/pi-mailbox.mjs'),{Workspace}=await import('../../../../dist/agent/workspace.js'),{taskAuthorizationFence}=await import('../../../../dist/tasks/management.js');
 const f=await fixture(t,()=>call('submit_followup_plan',{items:[{key:residual.key,priority:'P3',reason:'Only optional docs, no core delivery blocked',evidence_refs:[residual.evidence],action:'new',needs:[]}]}));
 await seedRoleHead(f.s, 'r', {enabled:true,harnesses:{manager:'pi'}});f.task.generation=1;
 const fence=await taskAuthorizationFence(f.s,f.task,'manager');
 const savedState={harness:'pi',sessionId:'main-manager-session',transcript:'/tmp/main-manager.jsonl'};
 const savedRuntime={workspace_id:'main-manager-ws',generation:1};
 await seed(f.s, "INSERT INTO role_instances(id,task_id,role,definition,harness,session,harness_state,runtime,source_fence,sequence,updated_at) VALUES('mgr-inst','parent','manager',?,'pi','[]',?,?,?,2,'now')",JSON.stringify({id:'manager',prompt:'prior',version:'v0'}),JSON.stringify(savedState),JSON.stringify(savedRuntime),fence);
 const runner=fakeRunner(),workspace=new Workspace(f.s,runner.manager,f.task,new Redactor(),async()=>{},()=>{});
 await assessFollowups(f.s,f.task,f.candidate,verdict,workspace,async()=>{},new Redactor());
 assert.equal(JSON.parse(copyGet(f.s, 'SELECT plan FROM task_followup_plans')?.plan??'[]')[0]?.priority,'P3',JSON.stringify(copyAll(f.s, "SELECT data FROM task_history WHERE type='followup_plan_deferred'")));
 assert.ok(runner.operations.some(o=>o.type==='workspace_agent_start'));assert.equal(copyGet(f.s, "SELECT harness FROM task_runs WHERE role='manager' ORDER BY started_at DESC LIMIT 1").harness,'pi');
 const parsed=[...runner.spaces.values()].map(sp=>sp.parsed).find(Boolean);
 assert.deepEqual(parsed.finish_tools,['submit_followup_plan']);
 assert.equal(parsed.native_access,undefined);
 assert.equal(parsed.session_store,undefined);
 assert.equal(parsed.task_steering,undefined);
 const inst=copyGet(f.s, "SELECT harness_state,runtime FROM role_instances WHERE id='mgr-inst'");
 assert.deepEqual(JSON.parse(inst.harness_state),savedState,'followup control session preserves main manager harness_state');
 assert.deepEqual(JSON.parse(inst.runtime),savedRuntime,'followup control session preserves main manager runtime');
});
