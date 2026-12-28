import test from 'node:test';
import { taskInput } from '../../../../dist/storage/payloads.js';
import { dispatchUpdateDataPg } from '../../../../dist/storage/dispatch-payloads.js';
import assert from 'node:assert/strict';
import {harness,setup,account,repository} from '../../../fixtures/helpers.mjs';
import {queueWebhook} from '../../../../dist/review/queue.js';
import {setGrant} from '../../../../dist/tasks/grants.js';
import {randomBytes} from 'node:crypto';
import {reviewObjectState,pendingReviewUpdates,resultCoverage,reviewUpdateFacts,reviewUpdateLog,pushUpdate,updateFact} from '../../../../dist/review/sessions.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import {continueFinishedReview,continuationUpdates,resumeFinishedReviews} from '../../../../dist/review/continuation.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
async function enqueueUnified(store,repositoryId,kind,number,head,input={},_delivery=null,_sourceTask=null,_commentId=null,updateId=null){
  const id=randomBytes(16).toString('hex'),now=new Date().toISOString();
  const isDev=kind.startsWith('development.'),targetType=kind.endsWith('.pr')?'pr':'issue';
  const payload={generic:true,intent:isDev?'development':'review',target:{type:targetType,number,...(head?{ref:head}:{})},request:`${kind} #${number}`,...input};
  const key=`${repositoryId}:test:${kind}:${number}:${updateId||head||'opened'}:${id}`;
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,object_number,head_sha,created_at,updated_at) VALUES(?,?,'task.request','queued',?,?,?,?,?,?,?)",
    id,repositoryId,`${kind} #${number}`,key,JSON.stringify(payload),number,head,now,now);
  await setGrant(store,copyGet(store, 'SELECT * FROM tasks WHERE id=?',id),[isDev?'pull_request':'review'],'fixture',null);
  return id;
}

const user={id:5,login:'alice',type:'User'},issue={number:1,state:'open',user};
async function fixture(t){
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,development_enabled:true});return {...h,admin};
}
for(const status of ['queued','retry_wait','waiting_configuration','waiting_environment','running'])test(`26 updates including mentions stay on one ${status} review without truncation`,async t=>{
  const h=await fixture(t),id=await enqueueUnified(h.store,'101','review.issue',1,null,{issue});
  await seed(h.store, 'UPDATE tasks SET status=?,phase=? WHERE id=?',status,status==='running'?'prepare':'model',id);
  for(let n=0;n<26;n++)assert.equal(await queueWebhook(h.store,'101','issue_comment',{action:'created',issue,sender:user,comment:{id:n+1,body:n%2?'plain '+n:'@bot update '+n}},'update-'+n),0);
  const task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id);
  assert.equal(task.status,status);assert.equal(taskInput(h.store,task.input).merged_updates.length,26);
  const updates=await pendingReviewUpdates(h.store,task);
  assert.equal(updates.length,26);
  assert.match((await dispatchUpdateDataPg(h.store,updates.at(-1).data)).comment.body,/25/);
  assert.equal(copyAll(h.store, "SELECT * FROM tasks WHERE kind='task.request'").length,1);
  const count=copyGet(h.store, 'SELECT count(*) n FROM review_updates').n;
  await queueWebhook(h.store,'101','issue_comment',{action:'created',issue,sender:user,comment:{id:27,body:'@bot done <!-- dept-bot:marker -->'}},'own-comment');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates').n,count);
});

test('Issue updates join the Issue\'s active development before its review, all of them (#1104)',async t=>{
  const h=await fixture(t),review=await enqueueUnified(h.store,'101','review.issue',1,null,{issue}),development=await enqueueUnified(h.store,'101','development.issue',1,null,{review:{}});
  await seed(h.store, "UPDATE tasks SET status='running',phase='model' WHERE id=?",development);
  for(let n=0;n<26;n++)assert.equal(await queueWebhook(h.store,'101','issue_comment',{action:'created',issue,sender:user,comment:{id:n+1,body:n%2?'plain '+n:'@bot update '+n}},'update-'+n),0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?',development).n,26);
  assert.equal(taskInput(h.store,copyGet(h.store, 'SELECT input FROM tasks WHERE id=?',development).input).merged_updates.length,26);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?',review).n,0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,2);
});

test('parallel reviews receive updates on the most recently claimed task, which answers those after its publication in its next round',async t=>{
  const h=await fixture(t),old=await enqueueUnified(h.store,'101','review.issue',1,null,{},null,null,null,'older'),recent=await enqueueUnified(h.store,'101','review.issue',1,null,{},null,null,null,'recent');
  await seed(h.store, "UPDATE tasks SET status='running'");await seed(h.store, "INSERT INTO task_claims VALUES(?,'101','old','2026-11-01T00:00:00Z')",old);
  await seed(h.store, "INSERT INTO task_claims VALUES(?,'101','recent','2026-11-01T01:00:00Z')",recent);
  const send=n=>queueWebhook(h.store,'101','issue_comment',{action:'created',issue,sender:user,comment:{id:n,body:'@bot update '+n}},'update-'+n);
  assert.equal(await send(1),0);assert.equal(copyGet(h.store, 'SELECT task_id FROM review_updates').task_id,recent);
  // The agent took the first update; then the review started publishing. It finishes that publication, and what comes
  // meanwhile still joins it (#770) instead of queueing another review.
  await seed(h.store, 'UPDATE tasks SET publication_started=1,review_update_cursor=(SELECT max(id) FROM review_updates) WHERE id=?',recent);
  assert.equal(await send(2),0);assert.equal(await send(3),0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,2);
  assert.equal((await pendingReviewUpdates(h.store,{id:recent})).length,2);assert.equal((await pendingReviewUpdates(h.store,{id:old})).length,0);
  // The publication succeeded, but its run still holds the claim: the next round starts when the engine lets go.
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?",recent);
  assert.equal(await continueFinishedReview(h.store,recent),false);
  await seed(h.store, 'DELETE FROM task_claims WHERE task_id=?',recent);assert.equal(await continueFinishedReview(h.store,recent),true);
  const next=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',recent),input=JSON.parse(next.input);
  assert.deepEqual([next.status,next.phase,next.attempt,input.round],['queued','prepare',2,2]);
  // Shaped like a review those updates would have created: the latest comment is the trigger, the earlier one is merged.
  assert.equal(input.comment.id,3);assert.equal(input.trigger.source.id,3);assert.deepEqual(input.merged_updates.map(update=>update.source.id),[2]);
  assert.equal(await continueFinishedReview(h.store,recent),false);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?',old).status,'running');
});

test('a finished review takes the next update as its next round, once; a push of a head it read needs none',async t=>{
  const h=await fixture(t),head='a'.repeat(40),pr={...issue,draft:false,head:{sha:head}};
  const id=await enqueueUnified(h.store,'101','review.pr',1,head,{pull_request:pr});
  await seed(h.store, "UPDATE tasks SET status='succeeded',phase='done',result=?,input=json_set(input,'$.heads',json_array(?)) WHERE id=?",
    JSON.stringify({summary:'One finding.',reviewed_sha:head,findings:[{body:'Off by one.',format:'inline',path:'a.js',line:3}],outputs:[{html_url:'https://github.invalid/c/1'}]}),head,id);
  // A push of the head the review already published on (the webhook came late): answered, no round, and not asked again.
  await seed(h.store, "INSERT INTO review_updates(task_id,event_key,data) VALUES(?,'late',?)",id,JSON.stringify({reason:'pushed',after:head}));
  assert.equal(await continueFinishedReview(h.store,id),false);
  assert.equal(copyGet(h.store, 'SELECT review_update_cursor c FROM tasks WHERE id=?',id).c,copyGet(h.store, 'SELECT max(id) m FROM review_updates').m);
  // The Manager is offered the finished review to continue, and no new review of the push.
  const next='b'.repeat(40);
  assert.equal(await queueWebhook(h.store,'101','pull_request',{action:'synchronize',before:head,pull_request:{...pr,head:{sha:next}},sender:user},'push'),0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
  const task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id),input=JSON.parse(task.input);
  assert.deepEqual([task.status,task.attempt,input.round],['queued',2,2]);
  // A push asks nobody's question: no trigger, the push is the update; the earlier result is summarized for a fresh session.
  assert.equal(input.trigger,undefined);assert.deepEqual(input.merged_updates.map(update=>[update.reason,update.after]),[['pushed',next]]);
  const {finished_at,...previous}=input.previous_result;assert.ok(finished_at);
  assert.deepEqual(previous,{round:1,reviewed_sha:head,summary:'One finding.',findings:[{body:'Off by one.',format:'inline',path:'a.js',line:3}],published:['https://github.invalid/c/1']});
  const log=copyAll(h.store, 'SELECT content FROM task_logs WHERE task_id=?',id).map(row=>JSON.parse(row.content)).find(value=>value.type==='continued');
  assert.deepEqual([log.round,log.updates,log.reasons],[2,1,['pushed']]);
  // While the round waits, the next push joins it as an ordinary update.
  assert.equal(await queueWebhook(h.store,'101','pull_request',{action:'synchronize',before:next,pull_request:{...pr,head:{sha:'c'.repeat(40)}},sender:user},'push-2'),0);
  assert.equal(JSON.parse(copyGet(h.store, 'SELECT input FROM tasks WHERE id=?',id).input).round,2);
  // After a restart, a finished review whose round was due (its run ended as the process stopped) starts it.
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?",id);
  await resumeFinishedReviews(h.store);
  assert.deepEqual(Object.values(copyGet(h.store, 'SELECT status,attempt FROM tasks WHERE id=?',id)),['queued',3]);
});

test('ready_for_review head-sync updates skip known heads and continue finished reviews on new heads without forging a trigger (#490)', async t => {
  const h = await fixture(t), head1 = 'a'.repeat(40), head2 = 'b'.repeat(40);
  const pr = { ...issue, draft: false, head: { sha: head1 } };
  const id = await enqueueUnified(h.store, '101', 'review.pr', 1, head1, { pull_request: pr, heads: [head1], round: 4 });
  await seed(
    h.store,
    "UPDATE tasks SET status='succeeded',phase='done',result=? WHERE id=?",
    JSON.stringify({ summary: 'Round 4 done.', reviewed_sha: head1, findings: [], outputs: [{ html_url: 'https://github.invalid/c/4' }] }),
    id,
  );
  // Known-head ready_for_review is filtered by filterKnownHeadUpdates and only advances review_update_cursor.
  await seed(h.store, "INSERT INTO review_updates(task_id,event_key,data) VALUES(?,'ready-same',?)", id, JSON.stringify({ event: 'pull_request', action: 'ready_for_review', reason: 'ready_for_review', actor: 'alice', before: null, after: head1 }));
  assert.equal(await continueFinishedReview(h.store, id), false);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', id).status, 'succeeded');
  assert.equal(copyGet(h.store, 'SELECT review_update_cursor c FROM tasks WHERE id=?', id).c, copyGet(h.store, 'SELECT max(id) m FROM review_updates').m);

  // Session helpers recognize ready_for_review as a head-sync update carrying `after`.
  assert.equal(pushUpdate({ reason: 'ready_for_review', after: head2 }), true);
  assert.equal(reviewUpdateLog({ reason: 'ready_for_review', actor: 'alice', after: head2 }).after, head2);
  assert.deepEqual(updateFact({ id: 9, data: { reason: 'ready_for_review', actor: 'alice', before: null, after: head2 } }), {
    id: 9, reason: 'ready_for_review', push: true, actor: 'alice', at: null, url: null, excerpt: null, before: null, after: head2,
  });

  // New-head ready_for_review via webhook continues the finished review into round 5 with ruleDecider too.
  assert.equal(await queueWebhook(h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr, head: { sha: head2 } }, sender: user }, 'ready-new'), 0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n, 1);
  const task = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id), input = JSON.parse(task.input);
  assert.deepEqual([task.status, task.head_sha, input.round], ['queued', head2, 5]);
  assert.equal(input.trigger, undefined);
  assert.equal(input.previous_result.round, 4);
  assert.equal(input.previous_result.reviewed_sha, head1);
  assert.deepEqual(input.merged_updates.map(u => [u.reason, u.after]), [['ready_for_review', head2]]);
});

test('a next round keeps each role instance\'s Pi session binding, clears other backends and keeps no conversation copy',async t=>{
  const h=await fixture(t),id=await enqueueUnified(h.store,'101','review.issue',1,null,{issue});
  await seed(h.store, "UPDATE tasks SET status='succeeded',phase='done',result=? WHERE id=?",JSON.stringify({summary:'Reviewed.',findings:[]}),id);
  // Bindings as the harnesses save them: Pi's session and file (src/roles/harness.ts), and a Codex thread.
  const pi={harness:'pi',sessionId:'s1',transcript:'/workspace/tasks/'+'c'.repeat(48)+'/cli-state/pi/dev-instance/sessions/a_s1.jsonl'};
  for(const [role,harness,state] of [['dev','pi',pi],['manager','codex',{sessionId:'thread-1'}]])
    await seed(h.store, 'INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,harness_state,session) VALUES(?,?,?,?,?,?,?,?)',role+'-instance',id,role,'{}',harness,'now',JSON.stringify(state),'[{"role":"user","content":"x"}]');
  await seed(h.store, "INSERT INTO review_updates(task_id,event_key,data) VALUES(?,'next',?)",id,JSON.stringify({reason:'commented',actor:'alice'}));
  assert.equal(await continueFinishedReview(h.store,id),true);
  // #1040: the next round reopens the Pi session it had; other backends start again as before.
  assert.deepEqual(copyAll(h.store, 'SELECT role,harness_state,session FROM role_instances ORDER BY role').map(r=>[r.role,JSON.parse(r.harness_state),r.session]),[['dev',pi,'[]'],['manager',{},'[]']]);
  // The conversation lives in the session file only: the control plane keeps no copy, and project removal still works.
  assert.equal((await h.store.pg.sql`SELECT to_regclass('review_sessions') AS name`)[0].name, null);
  await reviewObjectState(h.store,'101','review.issue',1,true);
  await removeProjectRecords(h.store,'101');assert.equal((await h.store.pg.sql`SELECT count(*) n FROM review_objects`)[0].n,0);assert.equal(copyGet(h.store, 'SELECT count(*) n FROM role_instances').n,0);
});

test('a new PR head joins the running review as an update, like discussion of any head; close and draft cancellation remain',async t=>{
  const h=await fixture(t),oldHead='a'.repeat(40),head='b'.repeat(40),pr={...issue,draft:false,head:{sha:head}};
  const old=await enqueueUnified(h.store,'101','review.pr',1,oldHead,{pull_request:{...pr,head:{sha:oldHead}}});await seed(h.store, "UPDATE tasks SET status='running' WHERE id=?",old);
  assert.equal(await queueWebhook(h.store,'101','pull_request',{action:'synchronize',before:oldHead,pull_request:pr,sender:user},'push'),0);
  assert.equal(await queueWebhook(h.store,'101','pull_request_review',{action:'submitted',pull_request:pr,sender:user,review:{body:'New head discussion',author_association:'MEMBER'}},'discussion'),0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
  assert.deepEqual((await Promise.all((await pendingReviewUpdates(h.store,{id:old})).map(row=>dispatchUpdateDataPg(h.store,row.data)))).map(({reason,before,after})=>({reason,before,after})),
    [{reason:'pushed',before:oldHead,after:head},{reason:'review_submitted',before:undefined,after:undefined}]);
  assert.deepEqual(JSON.parse(copyGet(h.store, 'SELECT input FROM tasks WHERE id=?',old).input).merged_updates.map(update=>update.reason),['pushed','review_submitted']);
  // A review that has started publishing finishes on the head it reviewed; a push meanwhile still joins it, for its next round.
  await seed(h.store, 'UPDATE tasks SET publication_started=1 WHERE id=?',old);
  assert.equal(await queueWebhook(h.store,'101','pull_request',{action:'synchronize',pull_request:{...pr,head:{sha:'c'.repeat(40)}},sender:user},'push-2'),0);
  assert.equal((await dispatchUpdateDataPg(h.store,(await pendingReviewUpdates(h.store,{id:old})).at(-1).data)).after,'c'.repeat(40));
  await queueWebhook(h.store,'101','pull_request',{action:'converted_to_draft',pull_request:{...pr,draft:true},sender:user},'draft');
  assert.deepEqual(copyAll(h.store, 'SELECT status,error_code FROM tasks').map(t=>[t.status,t.error_code]),[['cancelled','object_closed_or_draft']]);
  const dev=await enqueueUnified(h.store,'101','development.issue',1,null,{});await queueWebhook(h.store,'101','issues',{action:'closed',issue:{...issue,state:'closed'},sender:user},'close');
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?',dev).status,'cancelled');
});


// #1100: what a review result covers is stamped on it; the Manager reads every update after the result it would nominate.
test('a review result covers what its session was given and at least its round\'s start; the Manager reads each update after it',async t=>{
  const h=await fixture(t),head='a'.repeat(40),id=await enqueueUnified(h.store,'101','review.pr',1,head,{pull_request:{...issue,draft:false,head:{sha:head}}});
  const add = async (key, data) => {
    await seed(h.store, 'INSERT INTO review_updates(task_id,event_key,data) VALUES(?,?,?)', id, key, JSON.stringify(data));
    return copyGet(h.store, 'SELECT id FROM review_updates WHERE event_key=?', key).id;
  };
  const comment=await add('comment',{reason:'comment',actor:'alice',url:'https://github.invalid/c/1',source:{type:'comment',id:1},at:'2026-11-19T03:11:00Z',comment:{body:'Please check the error path. '+'x'.repeat(700)}});
  const push=await add('push',{reason:'pushed',actor:'alice',before:head,after:'b'.repeat(40),at:'2026-11-19T03:20:00Z'});
  const moved=await add('moved',{reason:'pull_request_head_changed',previous_head:head,current_head:'b'.repeat(40)});
  // An update from before #1100 has no `at`: its review's own time stands in.
  const older=await add('review',{reason:'review_submitted',actor:'bob',review:{body:'Looks fine.',submitted_at:'2026-11-19T03:30:00Z',html_url:'https://github.invalid/r/2'}});
  let task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id);
  // The stamp counts; without one, or below it, the round's start does (round 1 starts at 0).
  assert.deepEqual([resultCoverage(task,{updates_through:push}),resultCoverage(task,{}),resultCoverage(task,null)],[push,0,0]);
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round_update_cursor',?) WHERE id=?",comment,id);task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id);
  assert.deepEqual([resultCoverage(task,{updates_through:0}),resultCoverage(task,{updates_through:moved}),resultCoverage(task,{})],[comment,moved,comment]);
  // No Dev result yet: everything after the round's start is listed. Then the latest Dev result's stamp decides.
  assert.deepEqual((await reviewUpdateFacts(h.store,task)).uncovered.map(u=>u.id),[push,moved,older]);
  await seed(h.store, "INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'role_result',?,'now')",id,JSON.stringify({role:'dev',result:{summary:'Reviewed.',findings:[],updates_through:push}}));
  const facts=await reviewUpdateFacts(h.store,task);
  assert.equal(facts.covered_through,push);assert.equal(facts.uncovered_count,2);assert.match(facts.instruction,/Unless you act, the platform publishes/);
  assert.deepEqual(facts.uncovered,[{id:moved,reason:'pull_request_head_changed',push:true,actor:null,at:null,url:null,excerpt:null,before:head,after:'b'.repeat(40)},
    {id:older,reason:'review_submitted',push:false,actor:'bob',at:'2026-11-19T03:30:00Z',url:'https://github.invalid/r/2',excerpt:'Looks fine.'}]);
  await seed(h.store, "INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'role_result',?,'now')",id,JSON.stringify({role:'dev',result:{summary:'Reviewed.',findings:[],updates_through:older}}));
  assert.deepEqual([(await reviewUpdateFacts(h.store,task)).uncovered,(await reviewUpdateFacts(h.store,task)).instruction],[[],'No update came after what the latest Dev result covers.']);
  // A comment is excerpted; a push carries its heads.
  await seed(h.store, "DELETE FROM task_history WHERE task_id=? AND type='role_result'",id);await seed(h.store, "UPDATE tasks SET input=json_remove(input,'$.round_update_cursor') WHERE id=?",id);
  const first=(await reviewUpdateFacts(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id))).uncovered;
  assert.equal(first[0].excerpt.length,601);assert.deepEqual([first[0].at,first[0].push],['2026-11-19T03:11:00Z',false]);
  assert.deepEqual([first[1].push,first[1].before,first[1].after],[true,head,'b'.repeat(40)]);
  // What a publication carries to the next round: the updates after the coverage, but not a push of a head it read.
  // The Manager is told the same set, so it never hears of an update the next round would skip.
  await seed(h.store, "UPDATE tasks SET head_sha=? WHERE id=?",'b'.repeat(40),id);
  const atB=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',id);
  assert.deepEqual((await continuationUpdates(h.store,atB,comment)).map(u=>u.id),[moved,older]);
  assert.deepEqual((await reviewUpdateFacts(h.store,atB)).uncovered.map(u=>u.id),[comment,moved,older]);
});

// #1100: a retry, automatic or a person's, keeps the update cursor: a result an earlier attempt made keeps what it covered.
test('a person\'s retry of a review keeps its update cursor',async t=>{
  const h=await fixture(t),id=await enqueueUnified(h.store,'101','review.issue',1,null,{issue,round_update_cursor:1});
  for(const key of ['a','b','c'])await seed(h.store, 'INSERT INTO review_updates(task_id,event_key,data) VALUES(?,?,?)',id,key,JSON.stringify({reason:'comment'}));
  await seed(h.store, "UPDATE tasks SET status='failed',phase='model',error_code='model_unavailable',review_update_cursor=3,attempt=2 WHERE id=?",id);
  assert.equal((await h.admin(`/api/tasks/${id}/retry`,'POST',{})).status,201);
  assert.deepEqual(Object.values(copyGet(h.store, 'SELECT status,phase,attempt,review_update_cursor FROM tasks WHERE id=?',id)),['queued','prepare',3,3]);
  assert.equal((await pendingReviewUpdates(h.store,{id})).length,0);
});
