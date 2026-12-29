import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness,setup,account,repository,pinLegacyTaskConfiguration } from '../../../fixtures/helpers.mjs';
import { inlineLocation,validateReview } from '../../../../dist/review/findings.js';
import { Redactor, sha } from '../../../../dist/agent/common.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { developmentReady, enqueue, queueWebhook } from '../../../../dist/review/queue.js';
import { emptyRepositoryFixture } from '../../../fixtures/empty-repository-helpers.mjs';
import { classificationLabels, repositoryLabels } from '../../../../dist/review/labels.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { dispatchUpdateDataPg } from '../../../../dist/storage/dispatch-payloads.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { ReadTokens } from '../../../../dist/agent/read-token.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { generateKeyPairSync,createVerify,randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
function mentionNames(t,value) {
  const previous=process.env.BOT_MENTION_NAMES;
  t.after(()=>{if(previous===undefined)delete process.env.BOT_MENTION_NAMES;else process.env.BOT_MENTION_NAMES=previous;});
  if(value===undefined)delete process.env.BOT_MENTION_NAMES;else process.env.BOT_MENTION_NAMES=value;
}

test('Issue comment mentions join pending reviews, continue it after success and deduplicate comments and deliveries',async t=>{
  mentionNames(t,undefined);
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  // Only the mention rule here; comments and edits as updates are covered in test/st/src/review/review-updates.test.mjs.
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,development_enabled:true,review_issue_updates:false,review_pr_discussion:false});
  const issue={number:1,state:'open',title:'Fix the bug',body:'Fix the bug',labels:[{name:'bot-develop'}],assignees:[]};
  const opened={repository:{id:101},action:'opened',issue};
  assert.equal((await h.hook(a.path,a.secret,'opened',opened)).value.tasks_created,1);
  const comment={id:123,body:'@bot please review this change.',html_url:'https://github.invalid/issue/1#issuecomment-123'};
  const payload={repository:{id:101},action:'created',sender:{type:'User'},issue,comment};
  const send=(delivery,value=payload,event='issue_comment')=>h.hook(a.path,a.secret,delivery,value,{'X-GitHub-Event':event});
  assert.equal((await send('comment')).value.tasks_created,0);
  const task=copyGet(h.store, "SELECT * FROM tasks WHERE kind='task.request' AND object_number=1");
  const update=copyGet(h.store, 'SELECT data FROM review_updates WHERE task_id=?',task.id).data;
  assert.equal(task.kind,'task.request');assert.equal(task.head_sha,null);
  assert.equal(typeof JSON.parse(update).$dispatchMerge,'string');assert.equal(JSON.parse(update).comment,undefined);
  assert.deepEqual((await dispatchUpdateDataPg(h.store,update)).comment,comment);
  const replay=(await send('comment')).value;assert.equal(replay.duplicate,true);assert.equal(replay.tasks_created,0);
  assert.equal((await send('same-comment-new-delivery')).value.tasks_created,0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates').n,1);
  // The review answered the comment and published; the next mention continues it as its next round (#770).
  await seed(h.store, "UPDATE tasks SET status='succeeded',review_update_cursor=(SELECT max(id) FROM review_updates) WHERE id=?",task.id);
  assert.equal((await send('another-comment',{...payload,comment:{...comment,id:124,body:'Please, @Agent-CI-Infra-Bot!'}})).value.tasks_created,0);
  const round=copyGet(h.store, 'SELECT status,input FROM tasks WHERE id=?',task.id);
  assert.equal(round.status,'queued');assert.equal(JSON.parse(round.input).round,2);assert.equal(JSON.parse(round.input).comment.id,124);
  assert.equal((await h.hook(a.path,a.secret,'opened-again',opened)).value.tasks_created,0);
  for(const [index,body] of ['No mention here','user@bot','1@bot','@bot-extra','@bot2','@botany','@agent-ci-infra-bot-extra'].entries())
    assert.equal((await send('text-'+index,{...payload,comment:{...comment,id:200+index,body}})).value.tasks_created,0,body);
  for(const [index,change] of [{sender:{type:'Bot'}},{issue:{...issue,state:'closed'}},{action:'edited'},{action:'deleted'},{action:'reopened'},
    {comment:{...comment,id:'invalid'}},{comment:{...comment,id:0}},{comment:{...comment,id:Number.MAX_SAFE_INTEGER+1}}].entries())
    assert.equal((await send('ignored-'+index,{...payload,...change})).value.tasks_created,0);
  for(const event of ['pull_request_review','pull_request_review_comment'])assert.equal((await send(event,payload,event)).value.tasks_created,0);
  await admin('/api/repositories/101/policy','PATCH',{review_issues:false});assert.equal((await send('issue-disabled')).value.tasks_created,0);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE kind='development.issue'").n,0);
  // Comment deliveries do not start an external event's 24-hour authorization window.
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM external_events').n,2);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
});

test('mention configuration can disable comments or replace default names, with literal case-insensitive boundaries',async t=>{
  mentionNames(t,'off');
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,review_issue_updates:false,review_pr_discussion:false});
  let id=300;const send=body=>h.hook(a.path,a.secret,'config-'+(++id),{repository:{id:101},action:'created',sender:{type:'User'},
    issue:{number:3,state:'open'},comment:{id,body}},{'X-GitHub-Event':'issue_comment'});
  for(const off of ['off',' OFF ']){process.env.BOT_MENTION_NAMES=off;assert.equal((await send('@bot @agent-ci-infra-bot')).value.tasks_created,0);}
  process.env.BOT_MENTION_NAMES='  Custom-Reviewer , Robot.v2 , ';
  for(const body of ['@bot','@agent-ci-infra-bot','@custom-reviewer-extra','mail@custom-reviewer','@robotXv2'])assert.equal((await send(body)).value.tasks_created,0,body);
  // The first mention reviews the Issue; each later one continues that review as its next round (#770).
  const queued=()=>copyGet(h.store, "SELECT count(*) n FROM tasks WHERE status='queued'").n,done=async ()=>await seed(h.store, "UPDATE tasks SET status='succeeded',review_update_cursor=coalesce((SELECT max(id) FROM review_updates),0)");
  for(const [index,body] of ['@CUSTOM-reviewer please','(@Robot.v2)','_@custom-reviewer','-@custom-reviewer'].entries()){assert.equal((await send(body)).value.tasks_created,index?0:1,body);assert.equal(queued(),1,body);await done();}
  process.env.BOT_MENTION_NAMES='';assert.equal((await send('@bot')).value.tasks_created,0);assert.equal(queued(),0);
  assert.equal(JSON.parse(copyGet(h.store, 'SELECT input FROM tasks').input).round,4);
});

test('PR conversation mentions read the current head with read-only permissions, without looking up users',async t=>{
  mentionNames(t,undefined);
  const requests=[],tokens=[];let pull={number:7,state:'open',draft:false,head:{sha:'b'.repeat(40)}},failRead=false;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const path=new URL(req.url,'http://fixture').pathname;requests.push(req.method+' '+path);res.setHeader('Content-Type','application/json');
    if(path.endsWith('/installation'))return res.end(JSON.stringify({id:9,account:{id:10},permissions:{pull_requests:'write',contents:'write',workflows:'write',administration:'write'}}));
    if(path.endsWith('/access_tokens')){tokens.push(JSON.parse(raw));return res.end(JSON.stringify({token:'comment-read-token'}));}
    if(path==='/repositories/101')return res.end(JSON.stringify({id:101,owner:{id:10},full_name:'fixture/project-101',default_branch:'main'}));
    if(path.endsWith('/pulls/7')){res.statusCode=failRead?500:200;return res.end(JSON.stringify(failRead?{message:'Unavailable'}:pull));}
    res.statusCode=404;res.end('{}');
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const h=await harness(t,undefined,{githubUrl:'http://127.0.0.1:'+server.address().port}),{admin}=await setup(h);
  const pem=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  const a=await account(admin,{type:'github_app',app_id:'1',private_key:pem,token:undefined});await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,review_issue_updates:false,review_pr_discussion:false});
  const payload={repository:{id:101},action:'created',sender:{type:'User'},issue:{number:7,state:'open',pull_request:{url:'https://api.github.invalid/repos/fixture/project-101/pulls/7'}},
    comment:{id:400,body:'@Agent-CI-Infra-Bot please recheck',html_url:'https://github.invalid/issue/7#issuecomment-400'}};
  const send=(delivery,value=payload)=>h.hook(a.path,a.secret,delivery,value,{'X-GitHub-Event':'issue_comment'});
  assert.equal((await h.hook(a.path,a.secret,'pr-opened',{repository:{id:101},action:'opened',pull_request:{...pull,head:{sha:'a'.repeat(40)}}},{'X-GitHub-Event':'pull_request'})).value.tasks_created,1);
  // A mention joins a review of the PR that has not published yet, at any head (#770); once that review is done it continues
  // it as its next round, which prepares the PR's current head.
  const opened=copyGet(h.store, 'SELECT id FROM tasks').id;
  assert.equal((await send('pr-comment-joins',{...payload,comment:{...payload.comment,id:399}})).value.tasks_created,0);assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?',opened).n,1);
  await seed(h.store, "UPDATE tasks SET status='succeeded',review_update_cursor=(SELECT max(id) FROM review_updates) WHERE id=?",opened);
  assert.equal((await send('pr-comment')).value.tasks_created,0);
  const task=copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',opened);
  assert.equal(task.status,'queued');assert.equal(JSON.parse(task.input).round,2);assert.deepEqual(JSON.parse(task.input).comment,payload.comment);
  const count=requests.length;assert.equal((await send('pr-comment')).value.tasks_created,0);assert.equal(requests.length,count);
  assert.equal((await send('another-pr-comment',{...payload,comment:{...payload.comment,id:'401'}})).value.tasks_created,0);
  assert.equal((await dispatchUpdateDataPg(h.store,copyGet(h.store, 'SELECT data FROM review_updates WHERE task_id=? ORDER BY id DESC',task.id).data)).comment.id,'401');
  for(const [id,change] of [[402,{draft:true}],[403,{state:'closed'}],[404,{head:{sha:'bad'}}]]){
    const previous=pull;pull={...pull,...change};assert.equal((await send('skip-'+id,{...payload,comment:{...payload.comment,id}})).value.tasks_created,0);pull=previous;
  }
  const before=copyGet(h.store, 'SELECT count(*) n FROM deliveries').n;failRead=true;
  // #1402: inbound webhook acceptance returns HTTP 200 immediately and retries transient GitHub 5xx off-path via webhook_inbox.
  const retryable=await send('retryable-read',{...payload,comment:{...payload.comment,id:405}});
  assert.equal(retryable.status,200);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM deliveries').n,before+1);
  assert.equal(retryable.inbox.state,'pending');
  assert.equal(retryable.inbox.attempts,1);
  assert.equal(retryable.inbox.last_error,'github_http_500');
  failRead=false;
  const redelivery=await send('retryable-read',{...payload,comment:{...payload.comment,id:405}});
  assert.equal(redelivery.value.duplicate,true);
  await h.webhooks.drain(15000,Date.now()+60000);
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?',retryable.accepted.record_id).state,'completed');
  const concurrent=await Promise.all([send('concurrent',{...payload,comment:{...payload.comment,id:406}}),send('concurrent',{...payload,comment:{...payload.comment,id:406}})]);
  assert.equal(concurrent.reduce((sum,response)=>sum+response.value.tasks_created,0),0);
  assert.equal(concurrent.filter(response=>response.value.duplicate).length,1);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?',task.id).n,5);
  const reads=requests.length;
  for(const change of [{sender:{type:'Bot'}},{action:'edited'},{comment:{...payload.comment,body:'No mention'}},{issue:{...payload.issue,state:'closed'}}])assert.equal((await send('no-read-'+requests.length+JSON.stringify(change),{...payload,...change})).value.tasks_created,0);
  await admin('/api/repositories/101/policy','PATCH',{review_pull_requests:false});assert.equal((await send('pr-disabled')).value.tasks_created,0);
  assert.equal(requests.length,reads);assert.ok(requests.every(request=>!request.includes('/users/')&&!request.endsWith('/user')));
  assert.ok(tokens.length>0);for(const body of tokens)assert.deepEqual(body,{repository_ids:[101],permissions:{pull_requests:'read'}});
  assert.doesNotMatch(JSON.stringify(copyAll(h.store, 'SELECT input FROM tasks')),/comment-read-token|PRIVATE KEY/);
});

test('a comment continues the published Issue review as its next round, with trigger context, before starting authorized development',async t=>{
  mentionNames(t,undefined);
  const issue={id:1,number:1,state:'open',title:'Fix the bug.',body:'Please fix.',labels:[{name:'bot-develop'}],assignees:[]};
  const review={summary:'A code fix is requested.',findings:[],requires_code_change:true,issue_requests_code:true,clarification_required:false,implementation_goal:'Fix the bug.',request_quote:'Fix the bug.'};
  const config=[];let failPublication=true;
  const h=await emptyRepositoryFixture(t,{
    github:(path,send,res)=>{
      if(path.endsWith('/issues/1')){send(issue);return true;}
      if(path.endsWith('/issues/1/events')){send([{event:'labeled',label:{name:'bot-develop'},actor:{type:'User'}}]);return true;}
      if(path.endsWith('/issues/1/comments')&&res.req.method==='GET'){send(Array.from({length:55},(_,id)=>({id,body:'Later discussion'})));return true;}
      if(path.endsWith('/issues/1/comments')&&res.req.method==='POST'&&failPublication){send({message:'Permission denied'},403);return true;}
    },
    execute:request=>{
      if(request.type==='workspace_agent_config')config.push(Buffer.from(request.base64,'base64'));
      if(request.type==='workspace_agent_poll')return {ok:true,result:{state:'completed',result:review}};
    }
  });
  h.setBranch('ready');await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?",h.taskId);
  await h.admin('/api/repositories/101/policy','PATCH',{development_enabled:true});
  const comment={id:500,body:'@bot review the updated requirements',html_url:'https://github.invalid/issue/1#issuecomment-500'};
  // The Issue's review has published; the comment continues it as its next round (#770) instead of starting another review.
  assert.equal(await queueWebhook(h.store,'101','issue_comment',{repository:{id:101},action:'created',sender:{type:'User'},issue,comment},copyGet(h.store, 'SELECT source_delivery_id FROM tasks WHERE id=?',h.taskId).source_delivery_id),0);
  const task={id:h.taskId};assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND g.writes LIKE '%pull_request%'").n,0);
  await pinLegacyTaskConfiguration(h.store);await h.engine.tick();await Promise.all(h.engine.active.values());
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?',task.id).status,'waiting_permission');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND g.writes LIKE '%pull_request%'").n,0);assert.equal(h.comments.length,0);
  const prompt=JSON.parse(JSON.parse(Buffer.concat(config).toString()).prompt);
  // The whole discussion is a file the agent reads on demand, no longer the latest 50 comments in the prompt.
  assert.deepEqual(prompt.trigger_comment,comment);assert.equal(prompt.comments,undefined);
  assert.ok(prompt.context_files.includes('../context/comments.json'));
  // The first round left no conversation here, so the round is told about the result it published instead.
  assert.equal(prompt.continuation.round,2);assert.equal(prompt.continuation.previous_result.round,1);assert.match(prompt.continuation.instruction,/previous_result/);
  failPublication=false;assert.equal((await h.admin('/api/tasks/'+task.id+'/retry','POST',{})).status,201);
  await Promise.all(h.engine.active.values());
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?',task.id).status,'succeeded');assert.equal(h.comments.length,1);
  const development=copyGet(h.store, "SELECT t.* FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND g.writes LIKE '%pull_request%'");
  assert.equal(development.object_number,1);assert.equal(development.status,'queued');assert.match(development.unique_key,/^101:dispatch:/);
});

test('every published Issue review offers development without a label at the develop ceiling, whatever it concluded (#1026, #1104)',async t=>{
  for(const [ceiling,conclusion,offered,said] of [['develop','ready_for_development',true,/结论为可开发/],['develop','needs_information',true,/结论为缺信息/],['comment','ready_for_development',false]]){
    const issue={id:1,number:1,state:'open',title:'Fix the bug.',body:'Please fix.',labels:[],assignees:[{login:'someone'}]};
    const h=await emptyRepositoryFixture(t,{
      github:(path,send)=>{if(path.endsWith('/issues/1')){send(issue);return true;}if(path.endsWith('/issues/1/events')){send([]);return true;}},
      execute:request=>{if(request.type==='workspace_agent_poll')return {ok:true,result:{state:'completed',result:{summary:'parse() drops the last line.',recommendation:'Keep the last line.',conclusion,findings:[]}}};}});
    h.setBranch('ready');
    if(ceiling==='develop')await h.admin('/api/repositories/101/policy','PATCH',{development_enabled:true});
    assert.equal((await h.run()).status,'succeeded',`${ceiling} ${conclusion}`);
    const event=copyGet(h.store, "SELECT * FROM dispatch_events WHERE type='review.published'");
    assert.equal(!!event,offered,`${ceiling} ${conclusion}`);
    if(!offered)continue;
    // No label is on the Issue, so the Manager needs a basis of its own; the rule decider of the tests never develops.
    const facts=JSON.parse(event.facts),[option]=JSON.parse(event.options);
    assert.deepEqual([facts.development.label,facts.development.labeled_by,facts.development.assignees],[null,null,['someone']]);
    assert.equal(facts.review.conclusion,conclusion);
    assert.deepEqual([option.id,option.work,option.default],['development','development.issue',false]);
    assert.match(event.summary,said);
    assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE kind='development.issue'").n,0);
  }
});

test('an Issue review reads the claim facts, and its publication hands them to the Manager as read then (#1047)',async t=>{
  const issue={id:1,number:1,state:'open',title:'Fix the bug.',body:'Please fix.',labels:[],assignees:[{login:'someone'}]},config=[],queries=[];
  const linked={closedByPullRequestsReferences:{nodes:[{number:8,title:'Fix it',url:'https://github.example/fixture/project-101/pull/8',state:'OPEN',isDraft:true,author:{login:'carol'},repository:{nameWithOwner:'fixture/project-101'}}]},timelineItems:{nodes:[]}};
  const comments=[{id:51,user:{login:'carol'},author_association:'CONTRIBUTOR',created_at:'2026-11-18T01:00:00Z',body:'I will take this one.',html_url:'https://github.example/c/51'}];
  const h=await emptyRepositoryFixture(t,{
    github:(path,send,res,body)=>{
      if(path==='/graphql'){queries.push(body.variables);send({data:{repository:{issue:linked}}});return true;}
      if(path.endsWith('/issues/1')){send(issue);return true;}if(path.endsWith('/issues/1/events')){send([]);return true;}
      if(path.endsWith('/issues/1/comments')&&res.req.method==='GET'){send(comments);return true;}},
    execute:request=>{
      if(request.type==='workspace_agent_config')config.push(Buffer.from(request.base64,'base64'));
      if(request.type==='workspace_agent_poll')return {ok:true,result:{state:'completed',result:{summary:'parse() drops the last line.',recommendation:'Keep the last line; carol said she will take it.',conclusion:'ready_for_development',findings:[]}}};
    }});
  h.setBranch('ready');await h.admin('/api/repositories/101/policy','PATCH',{development_enabled:true});
  assert.equal((await h.run()).status,'succeeded');
  // The review gets assignees and linked pull requests in its context; the comments are its comments.json.
  const prompt=JSON.parse(JSON.parse(Buffer.concat(config).toString()).prompt);
  assert.deepEqual(prompt.claims,{assignees:[{login:'someone',assigned_by:null,by_bot:false}],pull_requests:[{number:8,title:'Fix it',author:'carol',draft:true,url:'https://github.example/fixture/project-101/pull/8',closes:true}]});
  // Published, it offers development with the facts read again, now with the latest comments as written.
  const facts=JSON.parse(copyGet(h.store, "SELECT facts FROM dispatch_events WHERE type='review.published'").facts);
  assert.deepEqual(facts.development.claims,{...prompt.claims,comments:[{id:'51',author:'carol',association:'CONTRIBUTOR',created_at:'2026-11-18T01:00:00Z',body:'I will take this one.',url:'https://github.example/c/51'}]});
  assert.deepEqual(queries,[{owner:'fixture',name:'project-101',number:1},{owner:'fixture',name:'project-101',number:1}]);
});

test('an Issue development the Manager started on a label works to its brief and is not held back by the review asking for a person',async t=>{
  const issue={id:1,number:1,state:'open',title:'Fix the bug.',body:'Please fix.',labels:[{name:'bot-develop'}],assignees:[{login:'someone'}]};
  const config=[];
  const h=await emptyRepositoryFixture(t,{taskKind:'task.request',
    github:(path,send)=>{if(path.endsWith('/issues/1')){send(issue);return true;}},
    execute:request=>{if(request.type==='workspace_agent_config')config.push(Buffer.from(request.base64,'base64'));}});
  h.setBranch('ready');
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='101'");
  const review={summary:'The Issue reserves the work; a maintainer must decide.',findings:[],requires_code_change:true,issue_requests_code:false,clarification_required:true,implementation_goal:'',request_quote:''};
  await seed(h.store, 'UPDATE tasks SET input=? WHERE id=?',JSON.stringify({generic:true,target:{type:'issue',number:1},request:'Keep the last line of CRLF files.',review,object_hash:sha(JSON.stringify([issue.title,issue.body])),
    manager:{event_id:'e',reason:'维护者已放行',brief:{goal:'Keep the last line of CRLF files.',criteria:['A regression test']}}}),h.taskId);
  await setGrant(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',h.taskId),['pull_request'],'role:manager','Allow PR');
  await h.run();
  assert.ok(config.length,JSON.stringify(copyAll(h.store, 'SELECT content FROM task_logs')));
  const prompt=JSON.parse(JSON.parse(Buffer.concat(config).toString()).prompt);
  assert.equal(prompt.implementation_goal,'Keep the last line of CRLF files.');assert.equal(prompt.manager.brief.criteria[0],'A regression test');
  assert.ok(!copyAll(h.store, 'SELECT content FROM task_logs').some(row=>/review_requires_human_decision|development_not_approved/.test(row.content)));
});

test('a later attempt gets the candidate of an earlier one as references, not the logs of every command it ran',async t=>{
  const issue={id:1,number:1,state:'open',title:'Fix the bug.',body:'Please fix.',labels:[{name:'bot-develop'}]};
  const config=[];
  const h=await emptyRepositoryFixture(t,{taskKind:'task.request',
    github:(path,send)=>{if(path.endsWith('/issues/1')){send(issue);return true;}},
    execute:request=>{
      if(request.type==='workspace_agent_config')config.push(Buffer.from(request.base64,'base64'));
      // Only the delivered prompt matters here; end the attempt at its first poll.
      if(request.type==='workspace_agent_poll')return {ok:true,result:{state:'failed',error:'pi_execution_failed',detail:'fixture stop'}};
    }});
  h.setBranch('ready');
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='101'");
  await seed(h.store, 'UPDATE tasks SET input=? WHERE id=?',JSON.stringify({generic:true,target:{type:'issue',number:1},request:'Fix the bug.',object_hash:sha(JSON.stringify([issue.title,issue.body])),
    manager:{event_id:'e',reason:'维护者已放行',brief:{goal:'Fix the bug.',criteria:['A regression test']}}}),h.taskId);
  await setGrant(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',h.taskId),['pull_request'],'role:manager','Allow PR');
  // An earlier attempt submitted a candidate with the full log of each of its 109 commands as evidence.
  const records=new TaskRecords(h.store);
  await records.contract(h.taskId,{goal:'Fix the bug.',scope:['Fix the bug.'],criteria:['A regression test'],endpoint:'reviewable_pull_request',source:{kind:'task.request'},completeness:'explicit'});
  const evidence=Array.from({length:109},(_,i)=>({source:'task_log:'+i,version:'v'+i,verified:true,result:{type:'tool',name:'run_command',output:'command output '.repeat(300)}}));
  await records.submit(h.taskId,[{kind:'report',reference:'report',version:'r1',content:'artifact body '.repeat(300)}],evidence,{summary:'Earlier attempt.'});
  await h.run();
  assert.ok(config.length,JSON.stringify(copyAll(h.store, 'SELECT content FROM task_logs')));
  const raw=Buffer.concat(config).toString(),candidate=JSON.parse(JSON.parse(raw).prompt).current_state.candidate;
  assert.deepEqual(candidate.evidence[108],{source:'task_log:108',version:'v108',verified:true});
  assert.deepEqual(candidate.artifacts,[{kind:'report',reference:'report',version:'r1'}]);assert.deepEqual(candidate.claims,{summary:'Earlier attempt.'});
  assert.ok(!raw.includes('command output')&&!raw.includes('artifact body'),'bodies stay out of the prompt');
  // The bound is about the earlier attempt's bodies (~490 KB if leaked); the built-in rule sections (in the system
  // prompt) and the unified Manager's coordination + repository tool schemas account for most of the rest (#1026, #1413).
  // Raised from 150000 for the optional finding `rule_id` telemetry contract in docs/prompts/pr-review.md (#48),
  // to 158000 for UI screenshot authenticity and visual review contracts in roles/media/prompts (#227), and to
  // 160000 for durable project-notes ephemeral-artifact isolation instructions (#228); the earlier attempt's
  // bodies (~490 KB if leaked) still stay out.
  assert.ok(raw.length<160000,'the prompt does not grow with the earlier attempt: '+raw.length);
});

test('active Issue development blocks another task, and a review someone asked for on the bot PR offers one revision at a time',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,development_enabled:true});
  for(const status of ['queued','retry_wait','waiting_configuration','waiting_environment','waiting_permission','waiting_pr_head','waiting_publication','running','preparing','implementing','validating','publishing','result_ready']){
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES(?,'101','development.issue',?,'existing',9)",status,status);
    assert.equal(await enqueue(h.store,'101','development.issue',9,null,{}),null,status);
    await seed(h.store, 'DELETE FROM tasks WHERE id=?',status);
  }
  const engine=new TaskEngine(h.store,{}, undefined, undefined, acceptanceFixture),result={requires_code_change:true,clarification_required:false,findings:[{actionable:true,within_goal:true,requires_human_decision:false}]};
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('source','101','task.request','succeeded','source',?)",JSON.stringify({target:{type:'issue',number:9},review:{implementation_goal:'Fix the bug'}}));
  engine.owned=()=>({source_task_id:'source',revisions:0});
  const task={id:'review',repository_id:'101',kind:'task.request',object_number:7,head_sha:'c'.repeat(40),source_delivery_id:null};
  // A review a mention asked for offers what it found as a revision (#1104); a second one waits for that revision to end.
  await engine.queueDevelopment({},task,{target:{type:'pr',number:7},object:{},comment:{id:501,body:'@bot'}},result,true);
  const prDevs=()=>copyGet(h.store, "SELECT count(*) n FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND json_extract(t.input,'$.target.type')='pr' AND g.writes LIKE '%pull_request%'").n;
  assert.equal(prDevs(),1);
  await engine.queueDevelopment({},task,{target:{type:'pr',number:7},object:{}},result,true);
  assert.equal(prDevs(),1);
});

test('a queued PR comment review takes the new head before it starts, and creates no other task',async t=>{
  // The fixture serves the files of commit a…a, the PR's head by now.
  const current={number:1,state:'open',draft:false,title:'Change',body:'',head:{sha:'a'.repeat(40)},base:{ref:'main'}};
  const h=await emptyRepositoryFixture(t,{github:(path,send)=>{
    if(path.endsWith('/pulls/1')){send(current);return true;}
    if(/\/pulls\/1\/(files|reviews|comments)$/.test(path)){send([]);return true;}
  }});
  h.setBranch('ready');await seed(h.store, "UPDATE tasks SET kind='task.request',head_sha=?,unique_key='101:review.pr:1:comment:502',input=? WHERE id=?",'c'.repeat(40),JSON.stringify({generic:true,target:{type:'pr',number:1,ref:'c'.repeat(40)},request:'Review PR #1',comment:{id:502,body:'@bot review this PR'}}),h.taskId);
  await setGrant(h.store,copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',h.taskId),['review'],'role:manager','Allow review');
  const task=await h.run();assert.equal(task.status,'succeeded');assert.equal(task.head_sha,current.head.sha);
  assert.equal(JSON.parse(task.result).reviewed_sha,current.head.sha);assert.deepEqual(JSON.parse(task.input).heads,[current.head.sha]);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);assert.equal(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE type='pull_request.synchronize'").n,0);
});

test('review queue is atomic with archive and deduplicates logical events across deliveries',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true});
  const payload={repository:{id:101},action:'opened',issue:{number:1,title:'Fix the bug',body:'Fix the bug'}};
  // Phase A acceptance atomicity: a failure writing webhook_inbox rolls back deliveries + processed_deliveries and returns 503.
  await h.store.pg.sql.unsafe("CREATE FUNCTION fail_inbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected inbox failure'; END $$; CREATE TRIGGER fail_inbox BEFORE INSERT ON webhook_inbox FOR EACH ROW EXECUTE FUNCTION fail_inbox()");
  assert.equal((await h.hook(a.path,a.secret,'queue-atomic-accept',payload)).status,503);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM deliveries').n,0);assert.equal(copyGet(h.store, 'SELECT count(*) n FROM processed_deliveries').n,0);
  await h.store.pg.sql`DROP TRIGGER fail_inbox ON webhook_inbox`;
  // Phase B processing atomicity: a failure inserting tasks rolls back downstream writes and keeps webhook_inbox pending for retry.
  // Tasks are written in PostgreSQL first, so the failure is injected there.
  const sql=h.store.pg.sql;
  await sql`CREATE FUNCTION fail_task() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected enqueue failure'; END $$`;
  await sql`CREATE TRIGGER fail_task BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION fail_task()`;
  const retryQueued=await h.hook(a.path,a.secret,'queue-atomic',payload);
  assert.equal(retryQueued.status,200);assert.equal(retryQueued.inbox.state,'pending');assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,0);
  await sql`DROP TRIGGER fail_task ON tasks`;
  await h.webhooks.drain(15000,Date.now()+60000);
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?',retryQueued.accepted.record_id).state,'completed');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
  assert.equal((await h.hook(a.path,a.secret,'other-delivery',payload)).value.tasks_created,0);
  assert.equal((await h.hook(a.path,a.secret,'edit',{...payload,action:'edited'})).value.tasks_created,0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n,1);
  const pull={number:42,draft:true,state:'open',head:{sha:'a'.repeat(40)}};
  assert.equal((await h.hook(a.path,a.secret,'draft',{repository:{id:101},action:'opened',pull_request:pull},{'X-GitHub-Event':'pull_request'})).value.tasks_created,0);
  const opened={repository:{id:101},action:'ready_for_review',pull_request:{...pull,draft:false}};
  assert.equal((await h.hook(a.path,a.secret,'ready',opened,{'X-GitHub-Event':'pull_request'})).value.tasks_created,1);
  assert.equal((await h.hook(a.path,a.secret,'same-head',{...opened,action:'synchronize'},{'X-GitHub-Event':'pull_request'})).value.tasks_created,0);
  // A new head joins the review that waits (#770); it reviews a head of its own once no review can take it.
  const push=head=>h.hook(a.path,a.secret,'push-'+head[0],{...opened,action:'synchronize',pull_request:{...pull,draft:false,head:{sha:head}}},{'X-GitHub-Event':'pull_request'});
  assert.equal((await push('b'.repeat(40))).value.tasks_created,0);assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE kind='task.request' AND json_extract(input,'$.target.type')='pr'").n,1);
  // Once that review has published, the next push is its next round.
  await seed(h.store, "UPDATE tasks SET status='succeeded',review_update_cursor=(SELECT max(id) FROM review_updates) WHERE kind='task.request' AND json_extract(input,'$.target.type')='pr'");
  assert.equal((await push('c'.repeat(40))).value.tasks_created,0);
  const review=copyGet(h.store, "SELECT status,input FROM tasks WHERE kind='task.request' AND json_extract(input,'$.target.type')='pr'");
  assert.equal(review.status,'queued');assert.deepEqual(JSON.parse(review.input).merged_updates.map(update=>update.after),['c'.repeat(40)]);
});
test('inline positions use real hunk lines and models cannot choose approval events',()=>{
  const files=[{filename:'a.js',patch:'@@ -10,2 +10,2 @@\n-old\n+new\n context'}];
  assert.deepEqual(inlineLocation({path:'a.js',line:10,side:'RIGHT'},files),{path:'a.js',line:10,side:'RIGHT'});
  assert.equal(inlineLocation({path:'a.js',line:999,side:'RIGHT'},files),null);
  assert.equal(inlineLocation({path:'missing',line:10,side:'RIGHT'},files),null);
  assert.equal(inlineLocation({path:'a.js',line:11,start_line:1,start_side:'RIGHT',side:'RIGHT'},files),null);
  assert.throws(()=>validateReview({summary:'x',findings:[],requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',event:'APPROVE'}),/model_review_invalid/);
});
test('recovery preserves terminal tasks and never treats a running container as a finished task',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  for(const [id,status,phase]of [['done','pr_opened','done'],['cancelled','cancelled','model'],['running','running','model']])await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,phase,next_run_at) VALUES(?,?,?,?,?,?,?)',id,'101','task.request',status,id,phase,Date.now()+100000);
  const engine=new TaskEngine(h.store,{call:async()=>({state:'ready',generation:1})}, undefined, undefined, acceptanceFixture);engine.start();await engine.close();
  assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='done'").status,'pr_opened');assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='cancelled'").status,'cancelled');assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='running'").status,'queued');
});
test('credential redaction covers structured model output including multiline secrets',()=>{
  const redactor=new Redactor();redactor.add('model-key-fixture');redactor.add('private\nkey\nfixture');
  const result=redactor.clean({a:'model-key-fixture',nested:[{body:'private\nkey\nfixture'}]});
  assert.equal(JSON.stringify(result),' {"a":"[REDACTED]","nested":[{"body":"[REDACTED]"}]}'.trim());
});
test('GitHub App tokens are signed in the control plane and restricted to the configured repository',async t=>{
  const h=await harness(t),{admin}=await setup(h),keys=generateKeyPairSync('rsa',{modulusLength:2048}),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'});
  const a=await account(admin,{type:'github_app',app_id:'123',private_key:privateKey,token:undefined});await repository(admin,a.id,'101');
  const installationToken=randomBytes(24).toString('hex');let tokenRequest;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const b of req)raw+=b;const path=decodeURIComponent(new URL(req.url,'http://fake').pathname),authorization=req.headers.authorization?.slice(7);
    res.setHeader('Content-Type','application/json');
    if(path==='/app'||path.includes('/installation')||path.includes('/access_tokens')){
      const [head,payload,signature]=authorization.split('.');const verifier=createVerify('RSA-SHA256').update(head+'.'+payload);assert.ok(verifier.verify(keys.publicKey,Buffer.from(signature,'base64url')));
      const claims=JSON.parse(Buffer.from(payload,'base64url'));assert.equal(claims.iss,'123');assert.ok(claims.exp>claims.iat);
    }else assert.ok(authorization===installationToken);
    if(path==='/app')res.end(JSON.stringify({slug:'fixture-app'}));
    else if(path.endsWith('/installation'))res.end(JSON.stringify({id:7,account:{id:10},permissions:{contents:'write',issues:'write',pull_requests:'write'}}));
    else if(path.endsWith('/access_tokens')){tokenRequest=JSON.parse(raw);res.end(JSON.stringify({token:installationToken}));}
    else if(path.startsWith('/users/'))res.end(JSON.stringify({id:999}));
    else if(path==='/repositories/101')res.end(JSON.stringify({id:101,full_name:'fixture/project-101',owner:{id:10},default_branch:'trunk'}));
    else{res.statusCode=404;res.end('{}');}
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const redactor=new Redactor(),github=new GitHub(h.store,copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"),redactor,async()=>{},'http://127.0.0.1:'+server.address().port);
  await github.connect(false);assert.deepEqual(tokenRequest.repository_ids,[101]);assert.equal(tokenRequest.permissions.contents,'read');assert.equal(github.actorId,'999');
  assert.equal(redactor.text(installationToken),'[REDACTED]');assert.equal(redactor.text(privateKey.trim()),'[REDACTED]');
});
test('the review label is a project setting, validated when it is saved (#935)',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const label=async()=>(await admin('/api/repositories/101/rules')).value.rules.review_label,put=review_label=>admin('/api/repositories/101/policy','PATCH',{review_label});
  assert.equal(await label(),'bot-reviewed');
  for(const name of ['x'.repeat(51),'tab\tlabel',' padded'])assert.equal((await put(name)).status,400);
  assert.equal((await put('project-reviewed')).status,200);assert.equal(await label(),'project-reviewed');
  assert.equal((await put('')).status,200);assert.equal(await label(),'');
});
test('reviews always publish one summary comment and the policy label is applied once',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha) VALUES('label-task','101','review.pr','publishing','pr',7,?)",'c'.repeat(40));
  const requests=[],comments=[],reviews=[];let labels=[],dropLabel=true;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const b of req)raw+=b;const path=new URL(req.url,'http://fake').pathname,body=raw?JSON.parse(raw):{};requests.push(req.method+' '+path);
    res.setHeader('Content-Type','application/json');
    if(path.endsWith('/issues/7/comments')){if(req.method==='POST'){const c={id:comments.length+1,body:body.body,user:{id:999}};comments.push(c);return res.end(JSON.stringify(c));}return res.end(JSON.stringify(comments));}
    if(path.endsWith('/pulls/7/reviews')){if(req.method==='POST'){const r={id:reviews.length+1,...body,user:{id:999}};reviews.push(r);return res.end(JSON.stringify(r));}return res.end(JSON.stringify(reviews));}
    if(path.endsWith('/comments'))return res.end('[]');
    if(path.endsWith('/issues/7/labels')){
      // The first POST is lost before GitHub applies it; an idempotent label may be sent again.
      if(req.method==='POST'){if(dropLabel){dropLabel=false;return req.socket.destroy();}labels=[...new Set([...labels,...body.labels])];}
      return res.end(JSON.stringify(labels.map(name=>({name}))));
    }
    res.statusCode=404;res.end('{}');
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const github=new GitHub(h.store,copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"),new Redactor(),async()=>{},'http://127.0.0.1:'+server.address().port);
  Object.assign(github,{token:'fixture-token',actorId:'999',fullName:'fixture/project-101'});
  const publisher=new Publisher(h.store,github,copyGet(h.store, "SELECT * FROM tasks WHERE id='label-task'"),async()=>{});
  const files=[{filename:'a.js',patch:'@@ -1 +1 @@\n-old\n+new'}];
  const result={summary:'Short summary.',reviewed_sha:'c'.repeat(40),coverage:['Snapshot'],findings:[{id:'f1',body:'Inline note',format:'inline',selection_reason:'On the changed line',path:'a.js',line:1,side:'RIGHT'}]};
  await publisher.review(result,files);await publisher.review(result,files);
  assert.equal(reviews.length,1);assert.equal(reviews[0].event,'COMMENT');
  assert.equal(comments.length,1);assert.ok(comments[0].body.startsWith('Short summary.'));assert.doesNotMatch(JSON.stringify([...comments,...reviews]),/Selection:|On the changed line/);
  await assert.rejects(publisher.label('bot-reviewed'),/github_response_unknown/);
  assert.deepEqual((await publisher.label('bot-reviewed')).map(l=>l.name),['bot-reviewed']);
  assert.deepEqual((await publisher.label('bot-reviewed')).map(l=>l.name),['bot-reviewed']);
  assert.equal(requests.filter(r=>r==='POST /repos/fixture/project-101/issues/7/labels').length,2);
  assert.equal(copyGet(h.store, "SELECT state FROM github_effects WHERE kind='label'").state,'sent');
});
test('a person\'s development label reaches the Manager with the facts it judges by, whether it comes before or after the review',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,development_enabled:true});
  const review={summary:'s',requires_code_change:true,issue_requests_code:true,clarification_required:false,implementation_goal:'Fix add',request_quote:'Fix add.',findings:[],object_hash:'h'},now=new Date().toISOString();
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,result,object_number,created_at,updated_at) VALUES('rv','101','review.issue','succeeded','r','101:review.issue:5:opened','{}',?,5,?,?)",JSON.stringify(review),now,now);
  const issue=(labels,assignees=[])=>({number:5,title:'Fix add.',body:'Please fix.',state:'open',labels:labels.map(name=>({name})),assignees});
  const labeled=async(delivery,name,type,labels,assignees)=>(await h.hook(a.path,a.secret,delivery,{repository:{id:101},action:'labeled',label:{name},sender:{id:5,login:'maintainer',type},issue:issue(labels,assignees)})).value.tasks_created;
  const count=()=>copyGet(h.store, "SELECT count(*) n FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND g.writes LIKE '%pull_request%'").n;
  const events=()=>copyAll(h.store, "SELECT * FROM dispatch_events WHERE type='issue.labeled' AND state<>'filtered' ORDER BY created_at,rowid");
  // Another label, or a label added by an app, never reaches the Manager.
  assert.equal(await labeled('l1','bug','User',['bug']),0);
  assert.equal(await labeled('l2','bot-develop','Bot',['bot-develop']),0);
  assert.equal(events().length,0);
  // #815: both are kept as filtered events with the reason.
  assert.deepEqual(copyAll(h.store, "SELECT result FROM dispatch_events WHERE state='filtered' ORDER BY created_at,rowid").map(row=>JSON.parse(row.result).filtered),['label_not_dispatched','label_by_app']);
  // Whether an Issue someone is assigned to is developed is the Manager's judgement: it is offered development and a
  // review that answers the label, with the facts. (The rule decider of these tests keeps the old answer: nothing.)
  assert.equal(await labeled('l3','bot-develop','User',['bot-develop'],[{login:'someone'}]),0);
  const event=events().at(-1),facts=JSON.parse(event.facts);
  // #815: work the project does not allow now (reply is off by default) is kept too, so the Manager is told why.
  assert.deepEqual(JSON.parse(event.options).map(o=>o.id),['development','review','reply']);
  const {dispatchContext}=await import('../../../../dist/dispatch/store.js'),context=await dispatchContext(h.store,event);
  assert.deepEqual(context.options.map(o=>o.id),['development','review','reply']);assert.deepEqual(context.unavailable,[]);
  assert.deepEqual([facts.development.label,facts.development.labeled_by,facts.development.assignees],['bot-develop','maintainer',['someone']]);
  // The review is reported by its summary and recommendation; it carries no authorization fields since #815.
  assert.deepEqual([facts.development.review.task_id,facts.development.review.summary,facts.development.review.issue_requests_code],['rv','s',undefined]);
  // The label name is the project's development label setting.
  await admin('/api/repositories/101/policy','PATCH',{development_label:'ship-it'});
  assert.equal((await admin('/api/repositories/101/rules')).value.rules.development_label,'ship-it');
  assert.equal(await labeled('l4','bot-develop','User',['bot-develop']),0);
  await admin('/api/repositories/101/policy','PATCH',{development_label:'bot-develop'});
  // A project that does not develop still brings the label to the Manager (#815): development is listed as not allowed,
  // with the reason, and a review can answer the person.
  await admin('/api/repositories/101/policy','PATCH',{development_enabled:false});assert.equal(await labeled('l5','bot-develop','User',['bot-develop']),0);
  const off=await dispatchContext(h.store,events().at(-1));
  assert.deepEqual([off.options.map(o=>o.id),off.unavailable.map(w=>[w.id,w.code])],[['review','reply'],[['development','capability_ceiling']]]);
  await admin('/api/repositories/101/policy','PATCH',{development_enabled:true});assert.equal(count(),0);assert.equal(events().length,2);
  // A person's label after the review starts development, keyed by that labeling; another one meanwhile is refused.
  assert.equal(await labeled('l6','BOT-develop','User',['bot-develop']),1);assert.equal(await labeled('l7','bot-develop','User',['bot-develop']),0);
  const devId=copyGet(h.store, "SELECT t.id FROM tasks t JOIN task_write_grants g ON g.task_id=t.id WHERE t.kind='task.request' AND g.writes LIKE '%pull_request%'").id;
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM task_logs WHERE task_id=? AND json_extract(content,'$.type')='queued'",devId).n,1);
  const created=copyGet(h.store, 'SELECT input,unique_key FROM tasks WHERE id=?',devId),input=JSON.parse(created.input);
  assert.match(created.unique_key,/^101:dispatch:/);
  assert.equal(input.object_hash,sha(JSON.stringify(['Fix add.','Please fix.'])));
  // The development keeps its basis: the person's label (#815).
  assert.deepEqual(JSON.parse(copyGet(h.store, 'SELECT detail FROM task_development_basis WHERE task_id=?',devId).detail),{kind:'label',label:'bot-develop',labeled_by:'maintainer'});
  // A label already on the Issue when the review is published is a go-ahead only if a user account added it last.
  const engine=new TaskEngine(h.store,{}, undefined, undefined, acceptanceFixture),task=copyGet(h.store, "SELECT * FROM tasks WHERE id='rv'"),user={event:'labeled',label:{name:'bot-develop'},actor:{type:'User',login:'maintainer'}};
  const github=(object,events)=>({object:async()=>object,pages:async()=>events,path:p=>p});
  const goAhead=await engine.developmentApproved(github(issue(['bot-develop']),[{event:'labeled',label:{name:'bug'},actor:{type:'User'}},user]),task);
  assert.deepEqual(goAhead,{label:'bot-develop',labeled_by:'maintainer',assignees:[]});
  assert.equal(await engine.developmentApproved(github(issue(['bot-develop']),[user,{...user,actor:{type:'Bot'}}]),task),null);
  assert.deepEqual((await engine.developmentApproved(github(issue(['bot-develop'],[{login:'x'}]),[user]),task)).assignees,['x']);
  assert.equal(await engine.developmentApproved(github(issue([]),[user]),task),null);
  // The second labeling joined the running development as an update (#815: a labeling can resume a stopped one).
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?',devId).n,1);
  await seed(h.store, 'DELETE FROM task_logs WHERE task_id=?',devId);
  await seed(h.store, 'DELETE FROM review_updates WHERE task_id=?',devId);
  await seed(h.store, 'DELETE FROM task_write_grants WHERE task_id=?',devId);
  await seed(h.store, 'DELETE FROM tasks WHERE id=?',devId);
  await engine.queueDevelopment({},task,{object:issue(['bot-develop']),object_hash:'h'},review,null);assert.equal(count(),0);
  await engine.queueDevelopment({},task,{object:issue(['bot-develop']),object_hash:'h'},review,goAhead);assert.equal(count(),1);
  // Only the label is rechecked until publication.
  assert.equal(developmentReady({labels:['Bot-Develop'],assignees:[]},'bot-develop'),true);
  assert.equal(developmentReady({labels:[{name:'bot-develop'}],assignee:{login:'x'}},'bot-develop'),true);
  assert.equal(developmentReady({labels:[],assignees:[]},'bot-develop'),false);
});
test('task read tokens cover one repository with read permissions only, need a GitHub App and are revoked',async t=>{
  const h=await harness(t),{admin}=await setup(h),keys=generateKeyPairSync('rsa',{modulusLength:2048}),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'});
  const app=await account(admin,{type:'github_app',app_id:'123',private_key:privateKey,token:undefined});await repository(admin,app.id,'101');
  const bot=await account(admin);await repository(admin,bot.id,'202');
  const minted=[],tokenRequests=[],deleted=[];let granted=null;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const b of req)raw+=b;const path=new URL(req.url,'http://fake').pathname,authorization=req.headers.authorization?.slice(7);res.setHeader('Content-Type','application/json');
    if(path==='/app')res.end(JSON.stringify({slug:'fixture-app'}));
    // The installation may write, and has a permission the agent never asks for.
    else if(path.endsWith('/installation'))res.end(JSON.stringify({id:7,account:{id:10},permissions:{metadata:'read',contents:'write',issues:'write',pull_requests:'write',actions:'read',administration:'write'}}));
    else if(path.endsWith('/access_tokens')){const body=JSON.parse(raw);tokenRequests.push(body);const token=randomBytes(24).toString('hex');minted.push(token);res.end(JSON.stringify({token,expires_at:'2099-01-01T00:00:00Z',permissions:granted||body.permissions}));}
    else if(path==='/installation/token'&&req.method==='DELETE'){deleted.push(authorization);res.statusCode=204;res.end();}
    else if(path.startsWith('/users/'))res.end(JSON.stringify({id:999}));
    else if(path==='/repositories/101')res.end(JSON.stringify({id:101,full_name:'fixture/project-101',owner:{id:10},default_branch:'trunk'}));
    else{res.statusCode=404;res.end('{}');}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}`,redactor=new Redactor(),repo=id=>copyGet(h.store, 'SELECT * FROM repositories WHERE id=?',id);
  const tokens=new ReadTokens(h.store,repo('101'),redactor,async()=>{},url);
  const grant=await tokens.issue();
  assert.deepEqual(tokenRequests[0],{repository_ids:[101],permissions:{metadata:'read',contents:'read',issues:'read',pull_requests:'read',actions:'read'}});
  assert.deepEqual([grant.token,grant.repository,grant.permissions.contents],[minted[0],'fixture/project-101','read']);assert.equal(redactor.text(grant.token),'[REDACTED]');
  // A grant that could write anything is refused, and still revoked with the rest.
  granted={contents:'write'};await assert.rejects(tokens.issue(),/github_read_token_not_read_only/);
  await tokens.revoke();assert.deepEqual(deleted,minted);
  await assert.rejects(new ReadTokens(h.store,repo('202'),new Redactor(),async()=>{},url).issue(),/github_app_required/);
});
test('classification labels come only from the repository, skip reserved labels and decided axes, and go on with the review label',async t=>{
  const available=[{name:'type/bug'},{name:'type/feature'},{name:'Priority/High'},{name:'priority/low'},{name:'priority/critical'},{name:'area/inventory'},{name:'agent/ok'},{name:'blocker'},{name:'bot-develop'},{name:'bot-reviewed'},{name:'size/s'}];
  const own=['bot-reviewed','bot-develop'];
  // Names are matched case-insensitively and returned as the repository spells them; unknown names are dropped.
  assert.deepEqual(classificationLabels(['type/bug','priority/high','area/inventory','type/made-up'],available,[],own),['type/bug','Priority/High','area/inventory']);
  // Reserved labels never go on, whatever the model says.
  assert.deepEqual(classificationLabels(['agent/ok','blocker','priority/critical','bot-develop','bot-reviewed','size/s'],available,[],own),['size/s']);
  // A value a person already chose on an axis stays; only one priority is added.
  assert.deepEqual(classificationLabels(['type/feature','priority/low','size/s'],available,[{name:'type/bug'}],own),['priority/low','size/s']);
  assert.deepEqual(classificationLabels(['priority/high','priority/low'],available,[],own),['Priority/High']);
  assert.deepEqual(classificationLabels(undefined,available,[],own),[]);assert.deepEqual(classificationLabels(['type/bug'],[],[],own),[]);
  assert.deepEqual(repositoryLabels([{name:'type/bug',description:'A defect'},{name:''},{id:3}]),[{name:'type/bug',description:'A defect'}]);
  const review={summary:'s',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]};
  assert.deepEqual(validateReview({...review,labels:['type/bug']}).labels,['type/bug']);
  for(const labels of ['type/bug',[1],['x'.repeat(51)],Array(21).fill('a')])assert.throws(()=>validateReview({...review,labels}),/model_review_invalid/);
  // The review label and the classification labels go on in one idempotent call.
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('labels-task','101','review.issue','publishing','issue',9)");
  let labels=[];const posts=[];
  const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;res.setHeader('Content-Type','application/json');
    if(new URL(req.url,'http://fake').pathname.endsWith('/issues/9/labels')){if(req.method==='POST'){posts.push(JSON.parse(raw).labels);labels=[...new Set([...labels,...JSON.parse(raw).labels])];}return res.end(JSON.stringify(labels.map(name=>({name}))));}
    res.statusCode=404;res.end('{}');});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const github=new GitHub(h.store,copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"),new Redactor(),async()=>{},'http://127.0.0.1:'+server.address().port);
  Object.assign(github,{token:'fixture-token',actorId:'999',fullName:'fixture/project-101'});
  const publisher=new Publisher(h.store,github,copyGet(h.store, "SELECT * FROM tasks WHERE id='labels-task'"),async()=>{});
  assert.deepEqual((await publisher.labels(['bot-reviewed','type/bug','priority/high'])).map(l=>l.name),['bot-reviewed','type/bug','priority/high']);
  await publisher.labels(['bot-reviewed','type/bug','priority/high']);assert.deepEqual(posts,[['bot-reviewed','type/bug','priority/high']]);
});

test('PR review round-1 and moved-head follow-up deliver runtime-loaded rules, round guidance, and continuation instructions to workspace_agent_config (#491)',async t=>{
  const headA='a'.repeat(40),headB='b'.repeat(40);
  const runPrReviewConfig=async(round,head,extraInput={})=>{
    const config=[];
    const pr={number:1,state:'open',draft:false,title:'Refactor review flow',body:'Keeps existing behavior.',head:{sha:head},base:{ref:'main',sha:headA}};
    const h=await emptyRepositoryFixture(t,{
      taskKind:'task.request',
      github:(path,send)=>{
        if(path.endsWith('/pulls/1')){send(pr);return true;}
        if(/\/pulls\/1\/(files|reviews|comments)$/.test(path)){send([]);return true;}
        if(path.endsWith('/git/commits/'+head)){send({sha:head,tree:{sha:'b'.repeat(40)}});return true;}
      },
      execute:request=>{
        if(request.type==='workspace_agent_config')config.push(Buffer.from(request.base64,'base64'));
        if(request.type==='workspace_agent_poll')return {ok:true,result:{state:'failed',error:'pi_execution_failed',detail:'fixture stop'}};
      },
    });
    h.setBranch('ready');
    await seed(h.store,'UPDATE tasks SET head_sha=?,object_number=1,input=? WHERE id=?',head,JSON.stringify({
      generic:true,intent:'review',round,target:{type:'pr',number:1,ref:head},request:'Review PR #1',
      ...extraInput,
    }),h.taskId);
    await setGrant(h.store,copyGet(h.store,'SELECT * FROM tasks WHERE id=?',h.taskId),['review'],'role:manager','Allow review');
    await h.run();
    assert.ok(config.length,'expected workspace_agent_config to be delivered: '+JSON.stringify(copyAll(h.store,'SELECT content FROM task_logs')));
    const delivered=JSON.parse(Buffer.concat(config).toString('utf8'));
    return {system:String(delivered.system||''),prompt:JSON.parse(String(delivered.prompt||'{}'))};
  };

  const round1=await runPrReviewConfig(1,headA);
  assert.match(round1.system,/Pull request review \(Manager section `review\.pr`, builtin\)/);
  assert.match(round1.system,/only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*affected call sites/i);
  assert.match(round1.system,/repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally/i);
  assert.match(round1.system,/batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
  assert.match(String(round1.prompt.review_round_guidance||''),/first review round of this pull request.*repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
  assert.doesNotMatch(String(round1.prompt.review_round_guidance||''),/only merge or rebase the base branch/i);
  assert.equal(round1.prompt.continuation,undefined);

  const round2=await runPrReviewConfig(2,headB,{previous_result:{round:1,reviewed_sha:headA,summary:'One finding.',findings:[],published:[]}});
  assert.match(round2.system,/Pull request review \(Manager section `review\.pr`, builtin\)/);
  assert.match(String(round2.prompt.review_round_guidance||''),/follow-up review round 2.*only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*unchanged modules.*repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
  assert.equal(round2.prompt.continuation?.round,2);
  assert.deepEqual(round2.prompt.continuation?.changed_since,{from:headA,to:headB,log:`git log --oneline ${headA}..${headB}`,diff:`git diff ${headA} ${headB}`});
  assert.match(String(round2.prompt.continuation?.instruction||''),/new commits in changed_since only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*affected call sites.*open prior blockers/i);
  assert.match(String(round2.prompt.continuation?.instruction||''),/repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally.*batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
});
