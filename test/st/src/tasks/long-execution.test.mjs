import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { openStore, pgStatements, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {traceEvent,beginRun} from '../../../../dist/tasks/trace.js';
import {Redactor} from '../../../../dist/agent/common.js';
import {firstReportMs,reportIntervalMs,longExecutionThreshold,observeLongExecution,decideLongExecution} from '../../../../dist/roles/long-execution.js';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
async function fixture(t){const s=await openStore(':memory:',Buffer.alloc(32,6));let action='continue',fail=false,release,answer=null,lastBody=null,requests=0;
 const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;lastBody=JSON.parse(raw);requests++;if(release)await release;if(fail){res.writeHead(503);res.end('{}');return;}res.setHeader('content-type','application/json');if(answer){res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'other',type:'function',function:answer}]}}]}));return;}res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'decision',type:'function',function:{name:'submit_long_execution_decision',arguments:JSON.stringify({action,reason:'Observed progress and exact run status'})}}]}}]}));});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();s.close();});await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','1','a')");await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+'/v1',s.secrets.seal({value:'fixture'},'model:m'));await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");await seedRoleHead(s, 'r', {enabled:true,harnesses:{manager:'scripted'}});await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','progress','{}')");await new TaskRecords(s).contract('t',{goal:'Observe progress',criteria:['Preserve results'],scope:[],endpoint:'report'});const task=copyGet(s, "SELECT * FROM tasks WHERE id='t'"),run=await beginRun(s,task,'execution',{});await seed(s, "UPDATE task_runs SET role='dev',harness='codex',started_at=? WHERE id=?",new Date(0).toISOString(),run.id);return {s,task,run,answer(call){answer=call;},get lastBody(){return lastBody;},get requests(){return requests;},setAction(v){action=v;},setFail(v){fail=v;},pause(){let resume;release=new Promise(r=>resume=r);return ()=>{resume();release=null;};},spec:{store:s,task,guard:async()=>{},redactor:new Redactor()}};}
async function waitForControlRequest(f) {
 const deadline=Date.now()+5000;
 while(!f.requests&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(f.requests,1);
}
test('60/80/100 minute reports, never a 20-minute stop, independent of recent activity',async t=>{const f=await fixture(t);for(const min of [20,59])assert.equal(await observeLongExecution(f.s,f.task,f.run.id,min*60000),undefined);assert.equal(longExecutionThreshold(firstReportMs-1),null);for(const min of [60,80,100]){const report=await observeLongExecution(f.s,f.task,f.run.id,min*60000);assert.ok(report);await observeLongExecution(f.s,f.task,f.run.id,min*60000);assert.equal(copyGet(f.s, 'SELECT count(*) n FROM long_execution_reports').n,(min-60)/20+1);}assert.equal(reportIntervalMs,1200000);assert.equal(copyGet(f.s, 'SELECT status FROM task_runs WHERE id=?',f.run.id).status,'running');await seed(f.s, "UPDATE task_runs SET status='succeeded' WHERE id=?",f.run.id);assert.equal(await observeLongExecution(f.s,f.task,f.run.id,120*60000),undefined);});
// Every running role is observed once a second; a tick with nothing to report must not lock the task or its run.
test('ticks before a threshold or after its decision take no row lock',async t=>{const f=await fixture(t);
 const quiet=async at=>{const {result,seen}=await pgStatements(f.s,()=>observeLongExecution(f.s,f.task,f.run.id,at));assert.equal(result,undefined);
  assert.deepEqual(seen.filter(statement=>/\bFOR (UPDATE|SHARE)\b|^\s*begin\b/i.test(statement)),[]);};
 await quiet(20*60000);await quiet(firstReportMs-1);
 const report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);assert.ok(report);
 await decideLongExecution(f.spec,report,()=>true,()=>assert.fail());
 await quiet(firstReportMs+60000);
 assert.ok(await observeLongExecution(f.s,f.task,f.run.id,firstReportMs+reportIntervalMs));});
test('continue retains running worker; provider failure retains pending report without stopping',async t=>{const f=await fixture(t);let stopped=false;const report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);await decideLongExecution(f.spec,report,()=>true,()=>stopped=true);assert.equal(stopped,false);assert.equal(copyGet(f.s, 'SELECT state FROM long_execution_reports').state,'decided',JSON.stringify(copyGet(f.s, 'SELECT * FROM long_execution_reports')));assert.equal(copyGet(f.s, 'SELECT status FROM task_runs WHERE id=?',f.run.id).status,'running');const next=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs+reportIntervalMs);f.setFail(true);await decideLongExecution(f.spec,next,()=>true,()=>stopped=true);assert.equal(stopped,false);assert.equal(copyGet(f.s, 'SELECT state FROM long_execution_reports WHERE threshold_ms=?',firstReportMs+reportIntervalMs).state,'pending');});
test('Manager stop is bound to the exact active run; late decisions never stop a replacement',async t=>{const f=await fixture(t);f.setAction('stop');let current=true,stops=0;const report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);await decideLongExecution(f.spec,report,()=>current,()=>stops++);assert.equal(stops,1);const next=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs+reportIntervalMs);const resume=f.pause();const pending=decideLongExecution(f.spec,next,()=>current,()=>stops++);await new Promise(r=>setTimeout(r,50));current=false;resume();await pending;assert.equal(stops,1);assert.equal(copyGet(f.s, 'SELECT state FROM long_execution_reports WHERE threshold_ms=?',firstReportMs+reportIntervalMs).state,'ended');});
test('one Manager control operation per task; report can be processed while ordinary Manager awaits delegation',async t=>{const f=await fixture(t);const report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs),resume=f.pause();const first=decideLongExecution(f.spec,report,()=>true,()=>assert.fail());await waitForControlRequest(f);await decideLongExecution(f.spec,report,()=>true,()=>assert.fail());resume();await first;assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='long_execution_decision'").n,1);});


test('durable report nodes survive reopen without duplicate notifications or reporting an ended run',async t=>{
 const root=mkdtempSync(join(tmpdir(),'long-report-restart-')),key=Buffer.alloc(32,7),file=join(root,'state.sqlite');let s=await openStore(file,key);
 t.after(()=>{s.close();rmSync(root,{recursive:true,force:true});});await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','1','a')");await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','observe','{}')");const task=copyGet(s, "SELECT * FROM tasks WHERE id='t'"),run=await beginRun(s,task,'execution',{});await seed(s, 'UPDATE task_runs SET started_at=? WHERE id=?',new Date(0).toISOString(),run.id);
 await observeLongExecution(s,task,run.id,firstReportMs);s.close();s=await openStore(file,key);await observeLongExecution(s,task,run.id,firstReportMs);assert.equal(copyGet(s, 'SELECT count(*) n FROM long_execution_reports').n,1);await observeLongExecution(s,task,run.id,firstReportMs+reportIntervalMs);assert.equal(copyGet(s, 'SELECT count(*) n FROM long_execution_reports').n,2);await seed(s, "UPDATE task_runs SET status='stopped' WHERE id=?",run.id);assert.equal(await observeLongExecution(s,task,run.id,firstReportMs+2*reportIntervalMs),undefined);
});

test('an unanswered Manager does not pause work or prevent the next reporting node being retained',async t=>{
 const f=await fixture(t),resume=f.pause(),report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);let stopped=false;
 const pending=decideLongExecution(f.spec,report,()=>true,()=>stopped=true);await new Promise(r=>setTimeout(r,20));await observeLongExecution(f.s,f.task,f.run.id,firstReportMs+reportIntervalMs);assert.equal(copyGet(f.s, 'SELECT count(*) n FROM long_execution_reports').n,2);assert.equal(copyGet(f.s, 'SELECT status FROM task_runs WHERE id=?',f.run.id).status,'running');assert.equal(stopped,false);resume();await pending;
});


// #1256: one structured request, not an agent loop. The evidence the report names is offered up front under the
// Manager's ACL: the computer observation and the worker's run configuration of its own task.
test('Manager decides in one request from the computer facts and worker context its report names',async t=>{
 const f=await fixture(t);await seed(f.s, "UPDATE task_runs SET config_snapshot=? WHERE id=?",JSON.stringify({private:'PRIVATE_WORKER_CONTEXT'}),f.run.id);
 const ref=await traceEvent(f.s,f.task.id,'tool_observation',{name:'run_command',observation:{exit_code:0,output:'job is progressing'}},f.run.id,'tool');
 const report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);
 await decideLongExecution(f.spec,report,()=>true,()=>assert.fail());assert.equal(copyGet(f.s, 'SELECT state FROM long_execution_reports').state,'decided');
 assert.equal(f.requests,1);
 assert.deepEqual(f.lastBody.tools.map(tool=>tool.function.name),['submit_long_execution_decision']);
 assert.deepEqual(f.lastBody.tool_choice,{type:'function',function:{name:'submit_long_execution_decision'}});
 const evidence=JSON.parse(f.lastBody.messages.find(m=>m.role==='user').content).evidence;
 assert.equal(evidence.recent_tools[0].ref,ref);assert.match(evidence.recent_tools[0].content,/job is progressing/);
 assert.match(evidence.worker_configuration.content,/PRIVATE_WORKER_CONTEXT/);
});

test('the control decision offers no other tool, and any other call decides nothing',async t=>{
 const f=await fixture(t),report=await observeLongExecution(f.s,f.task,f.run.id,firstReportMs);
 f.answer({name:'github_write',arguments:JSON.stringify({operation:'merge_pull_request'})});
 await decideLongExecution(f.spec,report,()=>true,()=>assert.fail());
 assert.deepEqual({...copyGet(f.s,'SELECT state,error FROM long_execution_reports')},{state:'pending',error:'invalid_long_execution_decision'});
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='long_execution_decision'").n,0);
 assert.equal(copyGet(f.s, 'SELECT status FROM task_runs WHERE id=?',f.run.id).status,'running');
});
