import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// Import first: store fixtures can mask cycles through the role pool.
import {claimQueuedTask,setTaskPriority} from '../../../../dist/tasks/priority.js';
import { openStore, storeDatabaseUrl, seed } from '../../../fixtures/store.mjs';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import { deliverDispatchHandoffs, dispatchHandoffMaxAttempts, enqueueDispatchHandoff } from '../../../../dist/dispatch/handoffs.js';
import {validateFollowupPlan,relateTasks} from '../../../../dist/tasks/followups.js';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
const kind=['task.request'];
const pass={outcome:'pass',reason:'Actual goal complete',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
const residual={key:'docs',description:'Stale E2E tooling description',evidence:'docs/known-issues.md says E2E is absent although package.json has test:e2e',impact:'Reader confusion',nonblocking_reason:'Core delivery and required journeys are verified',goal:'Correct only stale E2E tooling description',criteria:['Tooling description agrees with package.json']};
async function fixture(t,path=':memory:'){
 const key=Buffer.alloc(32,7),s=await openStore(path,key);t.after(()=>{try{s.close();}catch{}});
 await seed(s, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT OR IGNORE INTO repositories VALUES('r','fixture/repo','o','a')");await seed(s, "INSERT OR IGNORE INTO policies(repository_id,enabled,task_concurrency) VALUES('r',1,2)");
 const create=async (id,priority='P2',status='queued')=>{await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,priority,created_at,updated_at) VALUES(?,'r','task.request',?,?,'{}',?,?,?)",id,status,id,priority,new Date().toISOString(),new Date().toISOString());return copyGet(s, 'SELECT * FROM tasks WHERE id=?',id);};
 return {s,key,create,records:new TaskRecords(s)};
}
test('a queued task can be claimed when its dispatch handoff has exhausted retries', async t => {
 const {s,create} = await fixture(t);
 await create('blocked');
 await s.pg.transaction(() => enqueueDispatchHandoff(s, 'failed-handoff', {kind:'created',hook:'test',taskId:'blocked',ref:null,event:{}}));
 const claims = [];
 const deliver = () => deliverDispatchHandoffs(s, async () => {}, async () => {}, () => async () => {
  claims.push(await claimQueuedTask(s,'r',kind,1));
  throw new Error('fixture handoff delivery failure');
 });
 for (let attempt = 0; attempt < dispatchHandoffMaxAttempts; attempt++) {
  assert.equal(await claimQueuedTask(s,'r',kind,1),undefined,'the handoff can still run');
  await s.pg.sql`UPDATE dispatch_handoffs SET next_run_at=0 WHERE key='failed-handoff'`;
  await deliver();
 }
 await deliver();
 assert.deepEqual(claims, Array(dispatchHandoffMaxAttempts).fill(undefined), 'a final live attempt still fences claims');
 assert.equal((await claimQueuedTask(s,'r',kind,1)).id,'blocked');
});

async function release(s,id,status='completed'){await seed(s, 'DELETE FROM task_claims WHERE task_id=?',id);await seed(s, 'UPDATE tasks SET status=? WHERE id=?',status,id);}
// #476: a running task is preemptable only through the role run it is executing right now; that run names the harness
// (pi can stop at its next safe point, an unknown or external backend cannot) and its start is the runtime clock.
let runSeq=0;
async function running(f,id,{priority='P2',harness='pi',startedAt=Date.now()-30*60000,role='dev',claim='claim-'+id}={}){
 await seed(f.s, "UPDATE tasks SET status='running',phase='model',claim_token=? WHERE id=?",claim,id);
 await seed(f.s, 'INSERT OR REPLACE INTO task_claims(task_id,repository_id,token,claimed_at) VALUES(?,?,?,?)',id,'r',claim,new Date().toISOString());
 if(priority)await seed(f.s, 'UPDATE tasks SET priority=? WHERE id=?',priority,id);
 const run='run-'+(++runSeq);
 await seed(f.s, 'INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,?,?,?,?,?,?,?,?,?)',run,id,'role',1,1,new Date(startedAt).toISOString(),'running','{}','{}',role,harness);
 return run;
}
async function stage(f,id){await f.records.contract(id,{goal:'Deliver bounded verified work',scope:['docs'],criteria:['Actual evidence'],endpoint:'artifact',source:{},completeness:'explicit'});return f.records.submit(id,[{kind:'report',reference:'report.md',version:'tree-'+id}],[],{summary:'Observed evidence'});}
async function plan(f,id,candidate,items){await seed(f.s, 'INSERT INTO task_followup_plans VALUES(?,?,?,?,?,?)',id,candidate.id,candidate.revision,JSON.stringify(await validateFollowupPlan(f.s,copyGet(f.s, 'SELECT * FROM tasks WHERE id=?',id),candidate,items.map(i=>({...residual,key:i.key})),{items})),'manager:actual-decision','now');}
const decision=(key,priority='P3',action='new',task_id)=>({key,priority,action,needs:[],...(task_id?{task_id}:{}),reason:'Only optional documentation; no core flow or delivery blocked',evidence_refs:[residual.evidence]});

test('P0-P3 and FIFO use persistent tickets and not task IDs or creation timestamps',async t=>{
 const f=await fixture(t);await f.create('z-first','P2');await f.create('a-second','P2');await f.create('low','P3');await f.create('critical','P0');
 const a=await claimQueuedTask(f.s,'r',kind,2),b=await claimQueuedTask(f.s,'r',kind,2);assert.deepEqual([a.id,b.id],['critical','z-first']);assert.equal(await claimQueuedTask(f.s,'r',kind,2),undefined);
 await f.create('urgent','P1');assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='z-first'").status,'running');await release(f.s,a.id);assert.equal((await claimQueuedTask(f.s,'r',kind,2)).id,'urgent');await release(f.s,b.id);assert.equal((await claimQueuedTask(f.s,'r',kind,2)).id,'a-second');
});
test('a strictly higher priority task preempts one running task, which keeps its queue ticket and place',async t=>{
 const f=await fixture(t);await f.create('solo','P2');await f.create('peer','P2');await f.create('tail','P3');await f.create('last','P3');
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'solo');await running(f,'solo');
 const victim=copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='solo'").queue_seq;await f.create('critical','P0');
 // Without preemption a full queue still waits; with it, only a strictly higher level takes the slot.
 assert.equal(await claimQueuedTask(f.s,'r',kind,1),undefined);
 assert.equal((await claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true)).id,'critical');
 assert.equal(await claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true),undefined);
 const queued=copyGet(f.s, "SELECT * FROM tasks WHERE id='solo'");
 assert.equal(queued.status,'queued');assert.equal(queued.error_code,'preempted_by_priority');assert.equal(queued.queue_seq,victim);assert.equal(queued.phase,'model');assert.equal(copyGet(f.s, "SELECT 1 FROM task_claims WHERE task_id='solo'"),undefined);
 // Returning to the queue keeps the ticket without writing a new queue entry: only the preemption itself is recorded.
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE task_id='solo' AND type='queue_entered'").n,0);
 assert.deepEqual(JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE task_id='solo' AND type='queue_preempted'").data),{priority:'P2',sequence:victim,by:'critical',by_priority:'P0'});
 // Freed slots go in order to the tasks that kept their place, ahead of the tasks that queued after them.
 await release(f.s,'critical');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'solo');
 // The preemption code describes the waiting task only: once it holds its own claim again the fault row and the console's
 // error cause must not report a healthy running task as still preempted.
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='solo'").status,'running');
 assert.equal(copyGet(f.s, "SELECT error_code FROM tasks WHERE id='solo'").error_code,null);
 await release(f.s,'solo');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'peer');
});
test('preemption leaves attempt, retry counters, workspace, generation and input untouched',async t=>{
 const f=await fixture(t);await f.create('work','P2');await claimQueuedTask(f.s,'r',kind,1);await running(f,'work');
 await seed(f.s, "UPDATE tasks SET attempt=3,retry_count=2,retry_cycle_started_at=1700000000000,workspace_id='w-work',generation=4,input='{\"kept\":true}',head_sha='abc' WHERE id='work'");
 await f.create('critical','P0');assert.equal((await claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true)).id,'critical');
 const row=copyGet(f.s, "SELECT * FROM tasks WHERE id='work'");assert.equal(row.attempt,3);assert.equal(row.retry_count,2);assert.equal(row.retry_cycle_started_at,1700000000000);assert.equal(row.workspace_id,'w-work');assert.equal(row.generation,4);assert.equal(row.input,'{"kept":true}');assert.equal(row.head_sha,'abc');assert.equal(row.error_code,'preempted_by_priority');
 await release(f.s,'critical');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'work');assert.equal(copyGet(f.s, "SELECT workspace_id FROM tasks WHERE id='work'").workspace_id,'w-work');
 // Resuming clears the preemption code; the counters and the workspace it kept are untouched.
 assert.notEqual(copyGet(f.s, "SELECT 1 FROM tasks WHERE id='work' AND error_code IS NULL"),undefined);
 assert.notEqual(copyGet(f.s, "SELECT 1 FROM tasks WHERE id='work' AND status='running' AND attempt=3 AND retry_count=2"),undefined);
});
// #1463: a task the safe shutdown paused keeps its place in line, and claiming it again clears the pause code.
test('a task paused for maintenance keeps its queue ticket and loses the pause code when claimed again',async t=>{
 const f=await fixture(t);await f.create('work','P2');await f.create('later','P2');await claimQueuedTask(f.s,'r',kind,1);
 const ticket=copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='work'").queue_seq;
 await seed(f.s, "DELETE FROM task_claims WHERE task_id='work'");
 await seed(f.s, "UPDATE tasks SET status='queued',error_code='maintenance_paused',next_run_at=0 WHERE id='work'");
 assert.equal(copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='work'").queue_seq,ticket,'the paused task keeps its ticket');
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'work','it goes before work queued after it');
 assert.deepEqual({...copyGet(f.s, "SELECT status,error_code FROM tasks WHERE id='work'")},{status:'running',error_code:null});
});
test('preemption skips publish, merging, external or unknown backends and too short a running slice',async t=>{
 const f=await fixture(t);await f.create('work','P2');await claimQueuedTask(f.s,'r',kind,1);const run=await running(f,'work');await f.create('critical','P0');
 const tryPreempt=()=>claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true);
 await seed(f.s, "UPDATE tasks SET phase='publish' WHERE id='work'");assert.equal(await tryPreempt(),undefined);
 await seed(f.s, "UPDATE tasks SET phase='model',publication_started=1 WHERE id='work'");assert.equal(await tryPreempt(),undefined);
 await seed(f.s, "UPDATE tasks SET publication_started=0 WHERE id='work'");
 await seed(f.s, "INSERT INTO task_merge_requests(task_id,expected_sha,method,revision,state,next_run_at,updated_at,actor) VALUES('work','abc','squash',1,'queued',0,'now','{}')");assert.equal(await tryPreempt(),undefined);
 await seed(f.s, "DELETE FROM task_merge_requests WHERE task_id='work'");
 // An equal priority never preempts: only a strictly higher level may.
 await seed(f.s, "UPDATE tasks SET priority='P2' WHERE id='critical'");assert.equal(await tryPreempt(),undefined);await seed(f.s, "UPDATE tasks SET priority='P0' WHERE id='critical'");
 // An external executor's own agent, an unknown backend, or a run whose backend is unrecorded cannot be stopped gracefully.
 // External harnesses and ACP agents the runner cannot interrupt losslessly, any unknown backend, and a run whose
 // backend is unrecorded are all skipped; only pi/native/process-like backends yield at a guard.
 for(const harness of ['claude_code','codex','acp','external_harness','icode','unknown_backend',null]){await seed(f.s, 'UPDATE task_runs SET harness=? WHERE id=?',harness,run);assert.equal(await tryPreempt(),undefined);}
 await seed(f.s, "UPDATE task_runs SET status='stopped' WHERE id=?",run);assert.equal(await tryPreempt(),undefined);
 // A run that started a moment ago is inside its protected slice; once that has passed the same task is preemptable.
 const fresh=await running(f,'work',{startedAt:Date.now()-5000});assert.equal(await tryPreempt(),undefined);
 await seed(f.s, 'UPDATE task_runs SET started_at=? WHERE id=?',new Date(Date.now()-3*60000).toISOString(),fresh);assert.equal((await tryPreempt()).id,'critical');
});
test('changing priority joins the target tail; no-op changes preserve position; retries cannot monopolize the head',async t=>{
 const f=await fixture(t);await f.create('one');await f.create('two');await f.create('three','P3');const old=copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='two'").queue_seq;
 await setTaskPriority(f.s,'two','P2','No change','user:owner');assert.equal(copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='two'").queue_seq,old);
 await setTaskPriority(f.s,'three','P2','Now normal scope','role:manager');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'one');await release(f.s,'one','retry_wait');await seed(f.s, "UPDATE tasks SET next_run_at=? WHERE id='one'",Date.now()+60000);
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'two');await release(f.s,'two');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'three');
});
test('unready dependencies do not hold the queue, and restart plus competing SQLite claimants preserve FIFO/capacity',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'priority-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'state.sqlite'),f=await fixture(t,path);
 await f.create('dependency','P3','paused');await f.create('waiting','P0');await seed(f.s, "UPDATE tasks SET input=? WHERE id='waiting'",JSON.stringify({wait_for_review:'dependency'}));await f.create('missing','P0');await seed(f.s, "UPDATE tasks SET input=? WHERE id='missing'",JSON.stringify({wait_for_review:'not-created'}));await f.create('first');await f.create('second');const sequence=copyGet(f.s, "SELECT queue_seq FROM tasks WHERE id='first'").queue_seq;
 const other=await openStore(path,f.key);t.after(()=>other.close());assert.equal(copyGet(other, "SELECT queue_seq FROM tasks WHERE id='first'").queue_seq,sequence);
 assert.equal((await claimQueuedTask(f.s,'r',kind,2)).id,'first');assert.equal((await claimQueuedTask(other,'r',kind,2)).id,'second');assert.equal(await claimQueuedTask(other,'r',kind,2),undefined);
});
test('QA cannot schedule urgency; residuals enter the normal queue and Manager plans may choose P3',async t=>{
 const f=await fixture(t);await f.create('parent');const c=await stage(f,'parent');const v={...pass,outcome:'pass_with_issues',residuals:[{...residual,priority:'P0'}]};const result=await f.records.decide('parent',c.id,c.revision,v);assert.deepEqual(result.followups,[]);assert.equal(copyGet(f.s, "SELECT priority FROM tasks WHERE id='parent'").priority,'P2');
 await f.create('second');const b=await stage(f,'second');await plan(f,'second',b,[decision('docs')]);const r=await f.records.decide('second',b.id,b.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(copyGet(f.s, 'SELECT priority FROM tasks WHERE id=?',r.followups[0]).priority,'P3');
 await f.create('final-integration');assert.equal((await claimQueuedTask(f.s,'r',kind,1)).priority,'P2');
});
test('different parents/keys can supplement one issue with complete multi-source evidence and replay idempotence',async t=>{
 const f=await fixture(t);await f.create('existing','P3');for(const [id,key] of [['parent-a','doc-claim'],['parent-b','different-wording']]){
 await f.create(id);const c=await stage(f,id);const d={...decision(key,'P3','supplement','existing'),issue_url:'https://github.com/fixture/repo/issues/42'};await plan(f,id,c,[d]);const verdict={...pass,outcome:'pass_with_issues',residuals:[{...residual,key}]};const a=await f.records.decide(id,c.id,c.revision,verdict);assert.deepEqual(a.followups,['existing']);assert.deepEqual((await f.records.decide(id,c.id,c.revision,verdict)).followups,['existing']);}
 assert.equal(copyGet(f.s, 'SELECT count(*) n FROM tasks').n,3);assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_relations WHERE target_task_id='existing'").n,2);
});
test('related and supplemental follow-ups record relations without pausing running work',async t=>{
 const f=await fixture(t);await f.create('active','P2','running');await f.create('parent');const c=await stage(f,'parent');await plan(f,'parent',c,[decision('docs','P3','related','active')]);const result=await f.records.decide('parent',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?',result.followups[0]).status,'queued');
 await f.create('another');const b=await stage(f,'another');await plan(f,'another',b,[decision('docs','P3','supplement','active')]);assert.deepEqual((await f.records.decide('another',b.id,b.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]})).followups,['active']);assert.equal(copyGet(f.s, "SELECT priority FROM tasks WHERE id='active'").priority,'P2');const activeCandidate=await stage(f,'active');assert.equal((await f.records.decide('active',activeCandidate.id,activeCandidate.revision,pass)).outcome,'pass');
});
test('distinct causes with the same title stay separate, and a solved issue recurs without rewriting its historical acceptance',async t=>{
 const f=await fixture(t);await f.create('solved');const accepted=await stage(f,'solved');await f.records.decide('solved',accepted.id,accepted.revision,pass);await f.create('parent');const c=await stage(f,'parent');await plan(f,'parent',c,[decision('docs','P2','supplement','solved')]);const result=await f.records.decide('parent',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.notEqual(result.followups[0],'solved');assert.equal((await f.records.get('solved')).acceptance.outcome,'pass');assert.equal(copyGet(f.s, "SELECT relationship FROM task_relations WHERE source_task_id=? AND target_task_id='solved'",result.followups[0]).relationship,'recurrence');
});
test('management priority/association APIs enforce project scope and retain reasons',async t=>{
 const f=await fixture(t);await f.create('a');await f.create('b');const commands=new TaskCommands(f.s),owner={id:'u',username:'u',role:'super_admin',repositories:[]};
 await commands.api(owner,'POST',new URL('http://local/api/tasks/a/priority'),{priority:'P1',reason:'Core export blocks required delivery, no workaround'});assert.equal((await f.records.get('a')).priority.level,'P1');await assert.rejects(()=>commands.api(owner,'POST',new URL('http://local/api/tasks/a/priority'),{priority:'P9',reason:'urgent'}),e=>e.code==='invalid_task_priority');
 const args={key:'same-report',task_id:'b',relationship:'related',reason:'Different cause, related surface',evidence:'Observed separate failure'};assert.equal((await relateTasks(f.s,copyGet(f.s, "SELECT * FROM tasks WHERE id='a'"),args)).target_task_id,'b');assert.equal((await relateTasks(f.s,copyGet(f.s, "SELECT * FROM tasks WHERE id='a'"),args)).reused,true);
});

test('two real worker processes claim FIFO exactly once under the shared project capacity',async t=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const dir=mkdtempSync(join(tmpdir(),'priority-workers-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'db'),f=await fixture(t,path);await f.create('z-first');await f.create('a-second');await f.create('third');
 const database=new URL('../../../../dist/storage/database.js',import.meta.url).href,pg=new URL('../../../../dist/db/database.js',import.meta.url).href,priority=new URL('../../../../dist/tasks/priority.js',import.meta.url).href;
 // Each worker opens the same store as the test: the SQLite file and its PostgreSQL database.
 const script=`import {Store} from ${JSON.stringify(database)};import {Database} from ${JSON.stringify(pg)};import {claimQueuedTask} from ${JSON.stringify(priority)};const database=new Database({url:process.argv[2],applicationName:'bot-test',max:2});const s=await Store.open(process.argv[1],Buffer.alloc(32,7),{database});const row=await claimQueuedTask(s,'r',['task.request'],2);console.log(JSON.stringify(row?.id??null));await s.closeAsync();await database.close();`;
 const outputs=await Promise.all([1,2].map(()=>promisify(execFile)(process.execPath,['--input-type=module','-e',script,path,storeDatabaseUrl(path)])));
 assert.deepEqual(outputs.map(r=>JSON.parse(r.stdout)).sort(),['a-second','z-first']);assert.deepEqual(copyAll(f.s, "SELECT task_id FROM task_history WHERE type='queue_claimed' ORDER BY id").map(r=>r.task_id),['z-first','a-second']);assert.equal(await claimQueuedTask(f.s,'r',kind,2),undefined);
});

test('Manager cannot silently create duplicate work with a contradictory new-plus-existing-reference plan',async t=>{
 const f=await fixture(t);await f.create('parent');await f.create('existing');const candidate=await stage(f,'parent');
 await assert.rejects(()=>validateFollowupPlan(f.s,copyGet(f.s, "SELECT * FROM tasks WHERE id='parent'"),candidate,[residual],{items:[decision('docs','P3','new','existing')]}),/followup_new_has_reference/);
});
