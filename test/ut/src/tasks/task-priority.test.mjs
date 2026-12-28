import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// Import first: store fixtures can mask cycles through the role pool.
import {claimQueuedTask,preemptedCode,selectFairRepository,setTaskPriority} from '../../../../dist/tasks/priority.js';
import {isReviewTask,isReviewTaskRow} from '../../../../dist/tasks/classification.js';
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

test('#493: shared review task classification covers review.* and task.request review signals while excluding development tasks', async t => {
 assert.equal(isReviewTaskRow({ kind: 'review.pr' }), true);
 assert.equal(isReviewTaskRow({ kind: 'review.issue' }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.development' }), false);
 assert.equal(isReviewTaskRow({ kind: 'release.notes' }), false);
 assert.equal(isReviewTaskRow({ kind: 'task.request', writes: ['review'] }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.request', input: JSON.stringify({ intent: 'review' }) }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.request', input: JSON.stringify({ task_type: 'review' }) }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.request', contractEndpoint: 'review' }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.request', originExecutorRole: 'reviewer' }), true);
 assert.equal(isReviewTaskRow({ kind: 'task.request', input: JSON.stringify({ suggested_role: 'reviewer' }) }), true);
 // PR-writing development tasks must never classify as review even if they also mention review or reviewer.
 assert.equal(isReviewTaskRow({ kind: 'task.request', writes: ['pull_request', 'review'] }), false);
 assert.equal(isReviewTaskRow({ kind: 'task.request', writes: ['review'], input: JSON.stringify({ intent: 'development' }) }), false);
 assert.equal(isReviewTaskRow({ kind: 'task.request', writes: ['review'], contractEndpoint: 'reviewable_pull_request' }), false);

 const f = await fixture(t);
 await f.create('rev-req');
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('rev-req','[\"review\"]',1,'now')");
 await f.create('dev-req');
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('dev-req','[\"pull_request\"]',1,'now')");
 assert.equal(await isReviewTask(f.s, copyGet(f.s, "SELECT * FROM tasks WHERE id='rev-req'")), true);
 assert.equal(await isReviewTask(f.s, copyGet(f.s, "SELECT * FROM tasks WHERE id='dev-req'")), false);
});

test('#493: selectFairRepository favors fewest running tasks, then priority, then round-robin sequence', () => {
 // Idle repo always beats busy repo even when busy repo has higher priority or earlier queue ticket.
 assert.equal(selectFairRepository([
  { repositoryId: 'hot', running: 2, minPriority: 'P0', lastServedSeq: 1, minQueueSeq: 1 },
  { repositoryId: 'quiet', running: 0, minPriority: 'P2', lastServedSeq: 5, minQueueSeq: 99 },
 ])?.repositoryId, 'quiet');
 // Tied running count and priority rotates by least-recently-served sequence.
 assert.equal(selectFairRepository([
  { repositoryId: 'a', running: 1, minPriority: 'P2', lastServedSeq: 3, minQueueSeq: 1 },
  { repositoryId: 'b', running: 1, minPriority: 'P2', lastServedSeq: 2, minQueueSeq: 50 },
 ])?.repositoryId, 'b');
 // Tied running count lets strictly higher priority go first.
 assert.equal(selectFairRepository([
  { repositoryId: 'a', running: 0, minPriority: 'P2', lastServedSeq: 0, minQueueSeq: 1 },
  { repositoryId: 'b', running: 0, minPriority: 'P0', lastServedSeq: 4, minQueueSeq: 20 },
 ])?.repositoryId, 'b');
});

test('#493: review_reserved_slots enforces work-conserving bucketing and skips head-of-line non-review tasks', async t => {
 const f = await fixture(t);
 // N = 3, R = 1 => non-review cap = 2, review may use all 3 when non-review is idle.
 await seed(f.s, "UPDATE policies SET task_concurrency=3, review_reserved_slots=1 WHERE repository_id='r'");
 await f.create('dev-1', 'P2');
 await f.create('dev-2', 'P2');
 await f.create('dev-3', 'P2');
 await f.create('rev-1', 'P2');
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('rev-1','[\"review\"]',1,'now')");
 await f.create('rev-2', 'P2');
 await seed(f.s, "UPDATE tasks SET input=? WHERE id='rev-2'", JSON.stringify({ intent: 'review' }));
 await f.create('rev-3', 'P2');
 await seed(f.s, "UPDATE tasks SET input=? WHERE id='rev-3'", JSON.stringify({ suggested_role: 'reviewer' }));

 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3)).id, 'dev-1');
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3)).id, 'dev-2');
 // Non-review bucket (N - R = 2) is full: dev-3 at head-of-line is skipped and rev-1 is claimed immediately!
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3)).id, 'rev-1');
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='dev-3'").status, 'queued');
 assert.equal(await claimQueuedTask(f.s, 'r', kind, 3), undefined);

 // Work-conserving: once dev-1 and dev-2 finish, review tasks borrow the idle non-review slots up to full N = 3.
 await release(f.s, 'dev-1');
 await release(f.s, 'dev-2');
 await seed(f.s, "UPDATE tasks SET status='paused' WHERE id='dev-3'");
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3)).id, 'rev-2');
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3)).id, 'rev-3');
 assert.equal(await claimQueuedTask(f.s, 'r', kind, 3), undefined);
});

test('#493: pre-admission role_concurrency skips saturated roles without claim/retry_wait churn while letting other roles run', async t => {
 const f = await fixture(t);
 await seed(f.s, "UPDATE policies SET task_concurrency=4, role_concurrency=? WHERE repository_id='r'", JSON.stringify({ dev: 1, manager: 1 }));
 // Two tasks directly entering dev, one task in retry_wait/role_capacity waiting on dev, and one flat-routed PR review (observer).
 await f.create('dev-a', 'P2');
 await seed(f.s, "UPDATE tasks SET input=? WHERE id='dev-a'", JSON.stringify({ executor_role: 'dev' }));
 await f.create('dev-b', 'P2');
 await seed(f.s, "UPDATE tasks SET input=? WHERE id='dev-b'", JSON.stringify({ executor_role: 'dev' }));
 await f.create('dev-cap', 'P2', 'retry_wait');
 await seed(f.s, "UPDATE tasks SET error_code='role_capacity', next_run_at=0 WHERE id='dev-cap'");
 await seed(f.s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,stop_reason,context_snapshot,config_snapshot,role,harness) VALUES('r-stop','dev-cap','role',1,1,'2026-12-01T00:00:00Z','2026-12-01T00:00:01Z','stopped','role_capacity','{}','{}','dev','pi')");
 await f.create('mgr-1', 'P2');
 await f.create('pr-rev', 'P2');
 await seed(f.s, "UPDATE tasks SET input=? WHERE id='pr-rev'", JSON.stringify({ target: { type: 'pr', number: 7 }, intent: 'review' }));
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('pr-rev','[\"review\"]',1,'now')");

 // Claim 1 takes dev-a; before dev-a even inserts a task_runs row, dev-b and dev-cap are skipped pre-admission!
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 4)).id, 'dev-a');
 // Claim 2 skips dev-b & dev-cap and immediately claims mgr-1.
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 4)).id, 'mgr-1');
 // Claim 3 skips dev-b & dev-cap; manager is now full (1/1), yet pr-rev flat-routes to observer reviewer and IS claimed!
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 4)).id, 'pr-rev');
 // Claim 4 finds only dev-b & dev-cap left; both are skipped with zero new task_runs rows created.
 assert.equal(await claimQueuedTask(f.s, 'r', kind, 4), undefined);
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='dev-b'").status, 'queued');
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_runs WHERE task_id='dev-b'").n, 0);
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_runs WHERE task_id='dev-cap'").n, 1);

 // Once dev-a's dev run completes (and dev-a itself ends), dev-b is immediately claimed.
 await release(f.s, 'dev-a');
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 4)).id, 'dev-b');
});

test('#493: tasks.platform_concurrency enforces an atomic cross-repository running guardrail under concurrent claims', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'priority-platform-cap-'));
 t.after(() => rmSync(dir, { recursive: true, force: true }));
 const dbPath = join(dir, 'db');
 const f = await fixture(t, dbPath);
 for (const repo of ['r2', 'r3', 'r4']) {
  await seed(f.s, "INSERT INTO repositories VALUES(?,?,'o','a')", repo, 'fixture/' + repo);
  await seed(f.s, "INSERT INTO policies(repository_id,enabled,task_concurrency) VALUES(?,1,3)", repo);
 }
 await f.s.settings.set('tasks.platform_concurrency', 2, 'admin');

 // Open a second independent Store + PostgreSQL pool against the same database to race concurrent cross-repo claims.
 const { Store } = await import('../../../../dist/storage/database.js');
 const { Database } = await import('../../../../dist/db/database.js');
 const peerDb = new Database({ url: storeDatabaseUrl(dbPath), applicationName: 'bot-test-peer', max: 6 });
 const peer = await Store.open(dbPath, Buffer.alloc(32, 7), { database: peerDb });
 t.after(async () => { await peer.closeAsync(); await peerDb.close(); });

 // Run 3 concurrent waves across 4 repos simultaneously (6 concurrent transactions per wave, cap = 2).
 const nowIso = new Date().toISOString();
 for (let wave = 1; wave <= 3; wave++) {
  for (const repo of ['r', 'r2', 'r3', 'r4']) {
   await seed(f.s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,priority,created_at,updated_at) VALUES(?,?,'task.request','queued',?,'{}','P2',?,?)", `${repo}-w${wave}-a`, repo, `${repo}-w${wave}-a`, nowIso, nowIso);
   await seed(f.s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,priority,created_at,updated_at) VALUES(?,?,'task.request','queued',?,'{}','P2',?,?)", `${repo}-w${wave}-b`, repo, `${repo}-w${wave}-b`, nowIso, nowIso);
  }
  const raced = await Promise.all([
   claimQueuedTask(f.s, 'r', kind, 3),
   claimQueuedTask(peer, 'r2', kind, 3),
   claimQueuedTask(f.s, 'r3', kind, 3),
   claimQueuedTask(peer, 'r4', kind, 3),
   claimQueuedTask(peer, 'r', kind, 3),
   claimQueuedTask(f.s, 'r2', kind, 3),
  ]);
  const winners = raced.filter(Boolean);
  assert.equal(winners.length, 2, `wave ${wave} must admit strictly platform_concurrency=2 concurrent cross-repo claims`);
  const runningCount = Number((await f.s.pg.sql`SELECT count(*)::int AS n FROM task_claims c JOIN tasks t ON t.id=c.task_id WHERE t.status='running'`)[0].n);
  assert.equal(runningCount, 2);
  // No additional claim may slip through while 2 tasks are running.
  assert.equal(await claimQueuedTask(f.s, 'r3', kind, 3), undefined);
  for (const winner of winners) await release(f.s, winner.id);
 }
});

test('#493: review_reserved_slots preemption lets P0 non-review preempt P3 non-review but never preempts reserved review tasks', async t => {
 const f = await fixture(t);
 // limit=3, reserved=2 => nonReviewCap=1, review gets 2 reserved slots.
 await seed(f.s, "UPDATE policies SET task_concurrency=3, review_reserved_slots=2 WHERE repository_id='r'");
 const now = Date.now();
 const oldStart = new Date(now - 5 * 60000).toISOString();
 await f.create('dev-low', 'P3');
 await f.create('rev-low-1', 'P3');
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('rev-low-1','[\"review\"]',1,'now')");
 await f.create('dev-p0', 'P0');
 await f.create('rev-low-2', 'P3');
 await seed(f.s, "INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES('rev-low-2','[\"review\"]',1,'now')");
 await f.create('dev-p0-blocked', 'P0');

 // Claim dev-low (1/1 non-review) and rev-low-1 (1/2 review), leaving 1 reserved review slot free (claimed=2 < limit=3).
 await seed(f.s, "UPDATE tasks SET status='paused' WHERE id IN ('dev-p0','rev-low-2','dev-p0-blocked')");
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3, now)).id, 'dev-low');
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3, now)).id, 'rev-low-1');
 await seed(f.s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-dev-low','dev-low','role',1,1,?,'running','{}','{}','dev','pi'),('run-rev-low-1','rev-low-1','role',1,1,?,'running','{}','{}','reviewer','pi')", oldStart, oldStart);

 // Unpause dev-p0 and rev-low-2; with preempt=true, dev-p0 preempts dev-low (never rev-low-1!) even though claimed=2 < 3.
 await seed(f.s, "UPDATE tasks SET status='queued' WHERE id IN ('dev-p0','rev-low-2')");
 const claimedP0 = await claimQueuedTask(f.s, 'r', kind, 3, now, [], true);
 assert.equal(claimedP0.id, 'dev-p0');
 assert.equal(copyGet(f.s, "SELECT status, error_code FROM tasks WHERE id='dev-low'").error_code, preemptedCode);
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='rev-low-1'").status, 'running');
 // The remaining reserved review slot is still free for rev-low-2 (now project is full: 1 P0 non-review + 2 P3 review).
 assert.equal((await claimQueuedTask(f.s, 'r', kind, 3, now, [], true)).id, 'rev-low-2');
 await seed(f.s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-dev-p0','dev-p0','role',1,1,?,'running','{}','{}','dev','pi'),('run-rev-low-2','rev-low-2','role',1,1,?,'running','{}','{}','reviewer','pi')", oldStart, oldStart);

 // Negative full-limit guard: non-review cap (1/1) is held by non-preemptible P0 dev-p0 while both reserved review slots
 // are held by lower-priority P3 review tasks. Another P0 non-review task MUST NOT preempt either reserved review task!
 await seed(f.s, "UPDATE tasks SET status='queued' WHERE id='dev-p0-blocked'");
 assert.equal(await claimQueuedTask(f.s, 'r', kind, 3, now, [], true), undefined);
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='rev-low-1'").status, 'running');
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='rev-low-2'").status, 'running');
 assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='dev-p0-blocked'").status, 'queued');
});
