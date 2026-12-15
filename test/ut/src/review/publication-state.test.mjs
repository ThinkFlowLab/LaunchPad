import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {Publisher} from '../../../../dist/github/publisher.js';
import {publicationContext,publicationDecision} from '../../../../dist/tasks/publication.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
const sha=c=>c.repeat(40);
async function fixture(t){
 const s=await openStore(':memory:',Buffer.alloc(32,3));t.after(()=>s.close());
 await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/repo','1','a')");
 await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number) VALUES('t','r','task.request','running','fixture','{}',1)");
 const branch='bot/issue-1-t';await seed(s, "INSERT INTO bot_branches VALUES('r',?,'t')", branch);
 const task=copyGet(s, "SELECT * FROM tasks WHERE id='t'");let head=null;
 const github={defaultBranch:'main',path:p=>p,authorEmail:()=> 'fixture@example.com',ref:async()=>head?{object:{sha:head}}:null,request:async(_m,p)=>{throw Error(p);}};
 return {s,task,branch,github,publisher:new Publisher(s,github,task,async()=>{}),head:v=>{head=v;}};
}
test('mismatched Publisher.effect receipts never count as success, and publicationContext reads pushed-branch metadata without development_candidates',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.publisher.effect('mismatch','branch',{sha:'new'},async()=>({}),async()=>null,true).then(async()=>f.publisher.effect('mismatch','branch',{sha:'other'},async()=>assert.fail(),async()=>null,true)),{code:'publication_receipt_mismatch'});
 await seed(f.s,"INSERT INTO task_history(task_id,type,data,created_at) VALUES('t','branch_pushed',?,'2026-11-12T00:00:00Z')",JSON.stringify({branch:f.branch,remote_sha:sha('c'),workspace_sha:sha('c'),tree_sha:sha('d'),base_sha:sha('a')}));
 f.head(sha('c'));
 const ctx=await publicationContext(f.s,f.task,{},async()=>f.github);
 assert.equal(ctx.remote.observed_sha,sha('c'));
 assert.equal(ctx.candidate.branch,f.branch);
 assert.equal(ctx.candidate.created_commit,sha('c'));
 assert.equal(ctx.candidate.branch_confirmation.sha,sha('c'));
 assert.equal(ctx.candidate.tree_sha,sha('d'));
});

test('publish, defer and next-round decisions stay auditable with coverage, carried updates and safe paging',async t=>{
 const f=await fixture(t);
 await seed(f.s, "UPDATE tasks SET kind='review.issue' WHERE id='t'");
 const add=async data=>{
  const key='fixture:'+Math.random();
  await seed(f.s,"INSERT INTO review_updates(task_id,event_key,data) VALUES('t',?,?)",key,JSON.stringify(data));
  return copyGet(f.s, 'SELECT id FROM review_updates WHERE event_key=?',key).id;
 };
 const covered=await add({reason:'comment',actor:'maintainer',url:'https://github.invalid/1'}),carriedA=await add({reason:'comment',actor:'maintainer',url:'https://github.invalid/2'}),carriedB=await add({reason:'pushed',after:sha('e')});
 await seed(f.s, 'UPDATE tasks SET review_update_cursor=? WHERE id=?',covered,'t');
 const task=copyGet(f.s, "SELECT * FROM tasks WHERE id='t'");
 await publicationDecision(f.s,task,'publish',{reason:'accepted_result_publishes_by_default',covered_through:covered,carried:[carriedA,carriedB],reasons:['comment','pushed']});
 await publicationDecision(f.s,task,'defer',{reason:'Manager wants a design answer first',manager_action:'wait',covered_through:covered,pending_update_ids:[carriedA,carriedB]});
 await publicationDecision(f.s,task,'next_round',{reason:'published_result_has_uncovered_updates',round:2,covered_through:covered,pending_update_ids:[carriedA,carriedB]});
 const history=copyAll(f.s, "SELECT id,data FROM task_history WHERE task_id='t' AND type='publication_decision' ORDER BY id").map(row=>({id:Number(row.id),...JSON.parse(row.data)}));
 assert.deepEqual(history.map(value=>[value.decision,value.covered_through,value.carried,value.carried_updates]),[
  ['publish',covered,[carriedA,carriedB],2],['defer',covered,[carriedA,carriedB],2],['next_round',covered,[carriedA,carriedB],2]]);
 assert.deepEqual([history[1].manager_action,history[1].reason,history[2].round],['wait','Manager wants a design answer first',2]);
 assert.ok(history.every(value=>value.at));
 // publicationContext used to return only publication_state attempts; decisions make all three choices visible without changing attempts.
 const context=await publicationContext(f.s,task);
 assert.deepEqual(context.attempts,[]);
 assert.deepEqual(context.decisions.map(value=>value.decision),['publish','defer','next_round']);
 assert.equal(context.latest_decision.decision,'next_round');
 assert.deepEqual(context.decisions.map(value=>value.ref),history.map(value=>'task_history:'+value.id));
 // read_task_history exposes the same decisions on the ordinary task timeline.
 const timeline=await new TaskRecords(f.s).tool('t','read_task_history',{limit:20});
 assert.deepEqual(timeline.observations.filter(value=>value.type==='publication_decision').map(value=>value.data.decision),['publish','defer','next_round']);
 // Decisions keep their own cursor: `before` pages attempts only and never drops decisions from the page.
 const older=await publicationContext(f.s,task,{decisions_before:history[1].id});
 assert.deepEqual(older.decisions.map(value=>value.decision),['publish']);
 assert.equal(older.latest_decision.decision,'publish');
 assert.deepEqual((await publicationContext(f.s,task,{before:history[1].id})).decisions.map(value=>value.decision),['publish','defer','next_round']);
 assert.equal((await publicationContext(f.s,task,{before:0})).error,'invalid_publication_cursor');
 assert.equal((await publicationContext(f.s,task,{decisions_before:0})).error,'invalid_decisions_cursor');
});

test('defer decisions page through their own returned cursor and truncation marker without publication attempts',async t=>{
 const f=await fixture(t);
 await seed(f.s, "UPDATE tasks SET kind='review.issue' WHERE id='t'");
 const task=copyGet(f.s, "SELECT * FROM tasks WHERE id='t'"),ids=[];
 // The stuck-review shape: many defers and not a single publication attempt.
 for(let n=1;n<=25;n++)ids.push(Number(String(await publicationDecision(f.s,task,'defer',{reason:'manager deferred '+n,manager_action:'wait'})).split(':')[1]));
 const first=await publicationContext(f.s,task);
 assert.deepEqual(first.attempts,[]);
 assert.equal(first.decisions.length,20);
 assert.equal(first.decisions_truncated,true);
 assert.equal(first.latest_decision.reason,'manager deferred 25');
 // The returned cursor reaches the older decisions; the two pages together are the whole history, without repeats.
 const second=await publicationContext(f.s,task,{decisions_before:first.decisions_next_before});
 assert.deepEqual(second.decisions.map(value=>Number(value.ref.split(':')[1])),ids.slice(0,5));
 assert.equal(second.decisions_truncated,false);
 assert.equal(second.decisions_next_before,null);
 assert.deepEqual([...second.decisions,...first.decisions].map(value=>Number(value.ref.split(':')[1])),ids);
});

test('a defer whose coverage cannot be read records unknown coverage instead of a real zero',async t=>{
 const f=await fixture(t);
 await seed(f.s, "UPDATE tasks SET kind='review.issue' WHERE id='t'");
 await seed(f.s,"INSERT INTO review_updates(task_id,event_key,data) VALUES('t','fixture:broken','{not json')");
 const task=copyGet(f.s, "SELECT * FROM tasks WHERE id='t'");
 await publicationDecision(f.s,task,'defer',{reason:'Manager is unsure',manager_action:'wait'});
 const [row]=copyAll(f.s, "SELECT data FROM task_history WHERE task_id='t' AND type='publication_decision'").map(value=>JSON.parse(value.data));
 assert.deepEqual([row.coverage,row.covered_through,row.pending_updates,row.carried_updates],['unavailable',null,null,null]);
 // Explicit facts from the caller are still recorded, even when the task's own facts cannot be read.
 await publicationDecision(f.s,task,'defer',{reason:'Manager has facts',manager_action:'continue',covered_through:4,pending_update_ids:[7,8]});
 const [,explicit]=copyAll(f.s, "SELECT data FROM task_history WHERE task_id='t' AND type='publication_decision' ORDER BY id").map(value=>JSON.parse(value.data));
 assert.deepEqual([explicit.coverage,explicit.covered_through,explicit.pending_updates,explicit.carried_updates],['unavailable',4,2,2]);
});
