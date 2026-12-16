import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import{harness,setup,account,repository}from'../../../fixtures/helpers.mjs';import{TaskEngine}from'../../../../dist/agent/engine.js';import{assertOwnedPR}from'../../../../dist/github/publisher.js';import{shortTitle,reviewText}from'../../../../dist/github/text.js';

test('titles truncate at word boundaries; findings are routed once without selection reasons',()=>{
 const title=shortTitle('Implement #5: '+('Useful complete words ').repeat(20));assert.ok(title.length<=160);assert.match(title,/words…$|complete…$|Useful…$/);
 assert.equal(shortTitle('Short title'),'Short title');assert.ok(shortTitle('x'.repeat(300)).length<=160);
 const findings=[{id:'a',body:'An exact inline finding.'},{id:'b',body:'A discussion finding.'},{id:'c',body:'A discussion finding.'}];
 const text=reviewText('Scope.\n\nAn exact inline finding.\n\nA discussion finding.',findings,new Set(['a']));
 assert.doesNotMatch(text.overview,/exact inline/);assert.deepEqual(text.discussion,[]);assert.equal(text.findings.length,2);assert.ok(text.embedded.has('b'));
});

test('ownership changes explain the field',async t=>{
 const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
 const old='a'.repeat(40),pr={id:55,number:7,user:{id:999},head:{sha:old,ref:'bot/issue-1-original',repo:{id:101}}};
 await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('owner','101','development.issue','succeeded','owner',1)");
 await seed(h.store, "INSERT INTO bot_pull_requests VALUES('101',7,'55','999','101','bot/issue-1-original',?,'owner',0)", old);
 const owned=copyGet(h.store, 'SELECT * FROM bot_pull_requests');
 for(const [field,value,code]of [['user',{id:33},'author'],['head',{...pr.head,repo:{id:202}},'head_repository'],['head',{...pr.head,ref:'other'},'branch']])assert.throws(()=>assertOwnedPR(owned,{...pr,[field]:value},'999','101'),e=>e.code===`bot_pr_${code}_changed`);
});

test('revision scopes retain the original goal and exclude human decisions and unspecified changes',async t=>{
 const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,development_enabled:true});
 const sha='a'.repeat(40),pr={id:77,number:7,user:{id:999},head:{sha,ref:'bot/issue-1-owner',repo:{id:101}}};
 await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number) VALUES('owner','101','development.issue','pr_opened','owner',?,1),('r','101','review.pr','succeeded','r','{}',7)",JSON.stringify({review:{implementation_goal:'Add clamp and requested tests'}}));
 await seed(h.store, "INSERT INTO bot_pull_requests VALUES('101',7,'77','999','101','bot/issue-1-owner',?,'owner',0)", sha);
 const engine=new TaskEngine(h.store,{}, undefined, undefined, acceptanceFixture),task={...copyGet(h.store, "SELECT * FROM tasks WHERE id='r'"),head_sha:sha},result={requires_code_change:true,clarification_required:false,implementation_goal:'Add unrequested TypeErrors',findings:[{body:'Optional TypeError',actionable:true,within_goal:false,requires_human_decision:true}]};
 await engine.queueDevelopment({actorId:'999'},task,{object:pr},result);assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE kind='task.request'").n,0);
 result.findings.push({body:'Fix a failing requested boundary case',actionable:true,within_goal:true,requires_human_decision:false});await engine.queueDevelopment({actorId:'999'},task,{object:pr},result);const input=JSON.parse(copyGet(h.store, "SELECT input FROM tasks WHERE kind='task.request'").input);assert.equal(input.review.implementation_goal,'Add clamp and requested tests');assert.equal(input.review.findings.length,1);assert.match(input.review.findings[0].body,/failing/);
});

test('the review label is one project setting, and delivery outcomes link tasks without exposing JSON',async t=>{
 const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await admin('/api/repositories/101/policy','PATCH',{review_enabled:true});
 assert.equal((await admin('/api/repositories/101/policy','PATCH',{review_label:'third-label'})).status,200);assert.equal((await admin('/api/repositories/101/rules')).value.rules.review_label,'third-label');
 assert.doesNotMatch((await admin('/api/repositories/101/rules')).value.rules.files.find(f=>f.path==='.bot/rules/labels.md').effective,/third-label/);
 const opened={repository:{id:101,full_name:'fixture/project-101'},action:'opened',issue:{number:1,title:'Review'}};await h.hook(a.path,a.secret,'opened',opened);await h.hook(a.path,a.secret,'logical-duplicate',opened);await h.hook(a.path,a.secret,'draft',{repository:{id:101},action:'opened',pull_request:{number:2,draft:true,head:{sha:'a'.repeat(40)}}},{'X-GitHub-Event':'pull_request'});
 const rows=(await admin('/api/events')).value.events,first=rows.find(r=>r.delivery_id==='opened'),duplicate=rows.find(r=>r.delivery_id==='logical-duplicate');assert.equal(first.processing_result,'tasks_created');assert.equal(first.full_name,'fixture/project-101');assert.equal(first.tasks.length,1);assert.equal(first.payload,undefined);assert.equal(rows.find(r=>r.delivery_id==='draft').processing_result,'draft');assert.equal(duplicate.processing_result,'duplicate');assert.equal(duplicate.tasks[0].id,first.tasks[0].id);
 // Review switched off and a disabled project both only archive, and the page tells them apart.
 await admin('/api/repositories/101/policy','PATCH',{review_enabled:false});await h.hook(a.path,a.secret,'review-off',{...opened,issue:{number:3,title:'Off'}});
 await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,enabled:false});await h.hook(a.path,a.secret,'project-off',{...opened,issue:{number:4,title:'Disabled'}});
 const later=(await admin('/api/events')).value.events;assert.equal(later.find(r=>r.delivery_id==='review-off').processing_result,'review_disabled');assert.equal(later.find(r=>r.delivery_id==='project-off').processing_result,'project_disabled');
});
