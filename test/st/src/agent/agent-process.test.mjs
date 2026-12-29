import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { harness, setup, account, repository, saveManager, pinLegacyTaskConfiguration } from '../../../fixtures/helpers.mjs';
import { runAgent } from '../../../../dist/agent/runtime.js';
import { piAdapter, piRuntime } from '../../../../dist/agent/pi.js';
import { workspaceProfile } from '../../../../dist/agent/profiles.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { autoMergePolicy } from '../../../../dist/github/merge-policy.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
async function legacyAgentLoop(store, task, workspace, redactor, guard, context = {}, readTokens, createPullRequest) {
  await pinLegacyTaskConfiguration(store, task.id);
  const profile = workspaceProfile(task.kind, context, await taskPermissions(store, task), undefined, autoMergePolicy(store, String(task.repository_id)));
  const { effective_rules: _e, review_rules: _r, ...promptContext } = context ?? {};
  const promptText = JSON.stringify(promptContext);
  const token = async () => {
    if (!readTokens) return { error: 'github_read_token_unavailable' };
    const scopes = await readTokens.allowedScopes();
    if (!scopes.length) return { error: 'github_read_token_not_allowed' };
    if (scopes.length < 7) return { structured_only: true };
    return readTokens.issueRepository();
  };
  try {
    return await runAgent({
      store, task, redactor, guard,
      system: profile.system,
      prompt: promptText,
      tools: profile.tools,
      adapter: piAdapter({
        store, taskId: task.id, task, guard, workspace, redactor,
        config: { system: profile.system, prompt: promptText, tools: profile.tools, capabilities: profile.capabilities, finish_tools: profile.finishTools, control_tools: [] },
        offered: name => profile.tools.some(t => t.function.name === name),
        token,
        createPullRequest,
        publication: profile.capabilities.github.publication,
        complete: state => state.result,
      }),
    });
  } finally {
    await readTokens?.revoke?.();
  }
}
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { GitCache } from '../../../../dist/agent/git-cache.js';
import { resolveRules } from '../../../../dist/rules/service.js';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { resolveTaskBotBranch } from '../../../../dist/github/git-push.js';
import { savedDevelopmentCandidate } from '../../../../dist/tasks/repo/reads.js';
import { roleConfiguration, saveConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { server as githubFixture } from '../../../fixtures/agent-server.mjs';
import { gitServer, git as runFixtureGit } from '../../../fixtures/git-server.mjs';
import { agentOperation, waitingAgent } from '../../../../runner/agent.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

function proxyWorkspace(logs=[]) {
  let configBytes=[],config,gateway={},replyBody=null,publication;
  return {log:value=>logs.push(value),call:async(_key,request)=>{
    if(request.type==='workspace_agent_gateway'){gateway=JSON.parse(Buffer.from(request.base64,'base64').toString('utf8'));return {written:true};}
    if(request.type==='workspace_agent_config'){configBytes.push(Buffer.from(request.base64,'base64'));if(request.final)config=JSON.parse(Buffer.concat(configBytes));return {written:true};}
    if(request.type==='workspace_agent_start')return {started:true};
    if(request.type==='workspace_agent_tool'){if(request.final)publication=true;return {written:true};}
    if(request.type==='workspace_agent_poll'){
      if(!replyBody){
        const res=await fetch(gateway.model_gateway_url+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+gateway.run_token},body:JSON.stringify({model:config.model_name,stream:false,messages:[{role:'system',content:config.system},{role:'user',content:config.prompt}]})});
        assert.equal(res.status,200);replyBody=await res.json();
        return {state:'running',events:[],offset:0};
      }
      const call=replyBody.choices[0].message.tool_calls[0];
      if(call.function.name==='create_pull_request'&&!publication)return {state:'running',tool_requests:[{id:'b'.repeat(48),kind:'pull_request',name:'create_pull_request',arguments:JSON.parse(call.function.arguments)}]};
      return {state:'completed',result:JSON.parse(call.function.arguments),events:[{type:'model',content:'Pi finished',tool_calls:[{name:call.function.name}]}],offset:1};
    }
    throw new Error('unexpected runner request');
  }};
}

// The kinds of the task's GitHub effects in the order they were written: a write's place is its first publication row.
const effectKinds = store => copyAll(store, `SELECT kind FROM github_effects e
  ORDER BY (SELECT min(h.id) FROM task_history h WHERE h.task_id=e.task_id AND h.type='publication' AND h.source_ref='github_effects:'||e.id), e.id`).map(row => row.kind);

test('the control plane relays Pi model requests with the configured model and keeps its key out of the runner', async t => {
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const received=[],finish={summary:'Short summary.',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]};
  const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;received.push({authorization:req.headers.authorization,body:JSON.parse(raw)});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({usage:{prompt_tokens:1000,completion_tokens:200,prompt_tokens_details:{cached_tokens:750}},choices:[{message:{role:'assistant',content:null,tool_calls:[call('f','finish_review',finish)]}}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:`http://127.0.0.1:${server.address().port}/v1`,api_key:'process-fixture-key',model_name:'fixture',pricing:{currency:'USD',input_per_million:2,output_per_million:10,cache_per_million:0.2}})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id,review_enabled:true});
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token) VALUES('process','101','review.pr','running','pr',4,'claim')");
  const logs=[],workspace=proxyWorkspace(logs),requests=[],original=workspace.call;workspace.call=async(...args)=>{requests.push(args[1]);return original(...args);};
  const result=await legacyAgentLoop(h.store,copyGet(h.store, "SELECT * FROM tasks WHERE id='process'"),workspace,new Redactor(),async()=>{},{mode:'review',materials:[{path:'a.js',content:'code'}]});
  assert.equal(result.summary,'Short summary.');assert.equal(received[0].authorization,'Bearer process-fixture-key');assert.equal(received[0].body.model,'fixture');assert.ok(!JSON.stringify(requests).includes('process-fixture-key'));assert.equal(logs[0].tool_calls[0].name,'finish_review');
  const usage=copyGet(h.store, 'SELECT * FROM model_requests');assert.equal(usage.task_id,'process');assert.equal(usage.state,'received');assert.equal(usage.input_tokens,1000);assert.equal(usage.cached_input_tokens,750);assert.equal(usage.cost,0.00265);
});

test('a task may make any number of model requests, and a request still visible after its reply is not sent twice', async t => {
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const finish={summary:'Done after many steps.',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]};
  let received=0;const server=createServer(async(req,res)=>{for await(const _ of req);received++;res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[call('c'+received,'finish_review',finish)]}}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:`http://127.0.0.1:${server.address().port}/v1`,api_key:'budget-fixture-key',model_name:'fixture'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id});
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token) VALUES('many','101','review.pr','running','pr',4,'claim')");
  // 40 model requests over the passthrough gateway, more than the former limit of 32, without mailbox polling overhead.
  let configBytes=[],config,gateway={},step=0,polls=0;const total=40;
  const workspace={log:()=>{},call:async(_key,input)=>{
    if(input.type==='workspace_agent_gateway'){gateway=JSON.parse(Buffer.from(input.base64,'base64').toString('utf8'));return {written:true};}
    if(input.type==='workspace_agent_config'){configBytes.push(Buffer.from(input.base64,'base64'));if(input.final)config=JSON.parse(Buffer.concat(configBytes));return {written:true};}
    if(input.type==='workspace_agent_poll'){
      polls++;
      while(step<total){
        step++;
        const res=await fetch(gateway.model_gateway_url+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+gateway.run_token},body:JSON.stringify({model:config.model_name,stream:false,messages:[{role:'user',content:'step '+step}]})});
        assert.equal(res.status,200);await res.json();
      }
      return {state:'completed',result:finish,events:[],offset:0};
    }
    return {written:true,started:true};
  }};
  const result=await legacyAgentLoop(h.store,copyGet(h.store, "SELECT * FROM tasks WHERE id='many'"),workspace,new Redactor(),async()=>{},{mode:'review'});
  assert.equal(result.summary,'Done after many steps.');assert.equal(received,total);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM model_requests').n,total,'each gateway call creates one usage entry');
  assert.equal(polls,1,'passthrough requests run directly without mailbox polling rounds');
});

test('the control plane drains paged events before returning a completed or failed agent',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:'https://model.invalid/v1',api_key:'page-fixture-key',model_name:'fixture'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id});
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('pages','101','review.issue','running','pages',1)");
  const events=Array.from({length:45},(_,index)=>({type:'tool_start',name:'read_file',path:`src/${index}.js`}));
  const result={summary:'Reviewed.',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]};
  for(const state of ['completed','failed']){
    const logs=[];let polls=0;
    const workspace={log:event=>logs.push(event),call:async(_key,input)=>{
      if(input.type!=='workspace_agent_poll')return {};
      polls++;const offset=input.offset+20;
      return {state,result,events:events.slice(input.offset,offset),offset:Math.min(offset,events.length),has_more:offset<events.length};
    }};
    const running=legacyAgentLoop(h.store,copyGet(h.store, "SELECT * FROM tasks WHERE id='pages'"),workspace,new Redactor(),async()=>{},{mode:'review'});
    if(state==='completed')assert.equal((await running).summary,result.summary);
    else await assert.rejects(running,error=>error.code==='pi_execution_failed');
    // A failed agent adds the reason it gave (none here) after its events.
    assert.equal(polls,3);assert.deepEqual(logs,state==='failed'?[...events,{type:'agent_failure',error:null,detail:null}]:events);
  }
});

test('a relayed model request carries exactly one output limit, the field the runner chose', async t => {
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const finish={summary:'Done.',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]};
  const received=[];const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;received.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'}}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:`http://127.0.0.1:${server.address().port}/v1`,api_key:'limit-fixture-key',model_name:'fixture'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id});
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token) VALUES('limit','101','review.pr','running','pr',4,'claim')");
  // Inbound limit fields and the single field expected on the wire.
  const shapes=[[{max_completion_tokens:65536,max_tokens:65536},'max_completion_tokens',32768],[{max_completion_tokens:1024},'max_completion_tokens',1024],[{max_tokens:1024},'max_tokens',1024],[{},'max_completion_tokens',32768]];
  let configBytes=[],config,gateway={};
  const workspace={log:()=>{},call:async(_key,input)=>{
    if(input.type==='workspace_agent_gateway'){gateway=JSON.parse(Buffer.from(input.base64,'base64').toString('utf8'));return {written:true};}
    if(input.type==='workspace_agent_config'){configBytes.push(Buffer.from(input.base64,'base64'));if(input.final)config=JSON.parse(Buffer.concat(configBytes));return {written:true};}
    if(input.type==='workspace_agent_poll'){
      for(let i=0;i<shapes.length;i++){
        const res=await fetch(gateway.model_gateway_url+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+gateway.run_token},body:JSON.stringify({model:config.model_name,stream:true,stream_options:{include_usage:true},messages:[{role:'user',content:'step '+(i+1)}],...shapes[i][0]})});
        assert.equal(res.status,200);await res.json();
      }
      return {state:'completed',result:finish,events:[],offset:0};
    }
    return {written:true,started:true};
  }};
  await legacyAgentLoop(h.store,copyGet(h.store, "SELECT * FROM tasks WHERE id='limit'"),workspace,new Redactor(),async()=>{},{mode:'review'});
  assert.equal(received.length,shapes.length);
  received.forEach((body,i)=>{
    const field=shapes[i][1],expected=shapes[i][2],other=field==='max_tokens'?'max_completion_tokens':'max_tokens';
    assert.equal(body[field],expected,`request ${i+1} sets ${field}`);assert.ok(!(other in body),`request ${i+1} omits ${other}`);
    assert.equal(body.stream,true);assert.deepEqual(body.stream_options,{include_usage:true});assert.equal(body.model,'fixture');
  });
});

test('task lists split review and development work, and logs carry their time', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  for (const [id, kind] of [['r1', 'review.issue'], ['r2', 'review.pr'], ['d1', 'development.issue']])
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at) VALUES(?,?,?,?,?,?,?)", id, '101', kind, 'queued', id, 1, id);
  await seed(h.store, "INSERT INTO task_logs(id,task_id,content,created_at) VALUES('l1','r1','{\"type\":\"prepared\"}','2026-10-22T12:00:00.000Z')");
  const reviews = (await admin('/api/tasks?kind=review')).value.tasks, developments = (await admin('/api/tasks?kind=development')).value.tasks;
  assert.deepEqual(reviews.map(r => r.id).sort(), ['r1', 'r2']); assert.deepEqual(developments.map(r => r.id), ['d1']);
  assert.equal(reviews[0].full_name, 'fixture/project-101');
  assert.equal((await admin('/api/tasks?kind=other')).status, 400);
  assert.deepEqual((await admin('/api/tasks/r1/logs')).value.logs.map(l => l.created_at), ['2026-10-22T12:00:00.000Z']);
});

test('environment detail shows the project computer, the tasks running on it and recent commands', async t => {
  const computer = { container: 'dbot-x-101-g1', volume: 'dbot-x-101-g1-work', network: 'dbot-x-101-g1-net', memory_mb: 512, cpus: 1, pids: 128 };
  const manager = { call: async (_method, path) => path === '/v1/projects/101' ? { repository_id: '101', generation: 1, state: 'busy', desired: 'ready', revision: 1, computer } : null };
  const h = await harness(t, manager), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,generation) VALUES('t1','101','review.pr','running','pr',4,1)");
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,generation) VALUES('t2','101','review.issue','running','issue',5,1)");
  await seed(h.store, "INSERT INTO task_claims VALUES('t1','101','claim','2026-10-22T12:00:00.000Z'),('t2','101','other','2026-10-22T12:00:03.000Z')");
  await seed(h.store, `INSERT INTO task_logs(id,task_id,content,created_at) VALUES('c1','t1',?,'2026-10-22T12:00:01.000Z'),('c2','t1',?,'2026-10-22T12:00:02.000Z')`,
    JSON.stringify({ type: 'tool', name: 'run_command', arguments: { command: 'node --test' }, result: { exit_code: 1, output: 'fail' } }), JSON.stringify({ type: 'model', step: 1 }));
  await h.projects.reconcile();
  const detail = (await admin('/api/environments/101')).value;
  assert.deepEqual(detail.environment.computer, computer);
  assert.equal(detail.environment.full_name, 'fixture/project-101');
  assert.deepEqual(detail.running_tasks.map(task => [task.id, task.object_number]), [['t1', 4], ['t2', 5]]); assert.equal(detail.task_concurrency, 1);
  assert.deepEqual(detail.commands.map(c => [c.command, c.exit_code, c.object_number]), [['node --test', 1, 4]]);
  assert.deepEqual((await admin('/api/environments?repository_id=101')).value.environments[0].running_tasks.map(task => task.id).sort(), ['t1', 't2']);
});

test('only super administrators change the computer spec, which is forwarded to the manager without disabling the repository', async t => {
  const calls = [], manager = { call: async (method, path, input) => { calls.push([method, path, input]);
    return path.endsWith('/configure') ? { repository_id: '101', generation: 1, state: 'ready', desired: 'ready', revision: 3 } : { repository_id: '101', generation: 1, state: 'ready', desired: 'ready', revision: 2 }; } };
  const h = await harness(t, manager), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const member = h.client(), memberPassword = randomBytes(16).toString('hex');
  await admin('/api/users', 'POST', { username: 'member', password: memberPassword, repository_ids: ['101'] });
  await member('/api/auth/login', 'POST', { username: 'member', password: memberPassword });
  const op = () => randomBytes(24).toString('hex'), spec = { memory_mb: 1024, egress: false };
  assert.equal((await member('/api/environments/101/configure', 'POST', { operation_id: op(), generation: 1, spec })).status, 403);
  assert.equal((await admin('/api/environments/101/configure', 'POST', { operation_id: op(), generation: 1, spec: 'big' })).status, 400);
  assert.equal((await admin('/api/environments/101/start', 'POST', { operation_id: op(), generation: 1, spec })).status, 400);
  assert.equal((await admin('/api/environments/101/configure', 'POST', { operation_id: op(), generation: 1, spec })).status, 201);
  const sent = calls.find(c => c[1] === '/v1/projects/101/configure');
  assert.deepEqual([sent[2].generation, sent[2].request], [1, spec]);
  assert.equal(copyGet(h.store, "SELECT enabled FROM policies WHERE repository_id='101'").enabled, 1);
});

test('a super administrator choosing a restricted shared model grants it to the repository; a project administrator cannot', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const shared = (await admin('/api/models', 'POST', { repository_id: null, api_url: 'https://model.invalid/v1', api_key: randomBytes(12).toString('hex'), model_name: 'shared' })).value.model;
  const member = h.client(), memberPassword = randomBytes(16).toString('hex');
  await admin('/api/users', 'POST', { username: 'member', password: memberPassword, repository_ids: ['101'] });
  await member('/api/auth/login', 'POST', { username: 'member', password: memberPassword });
  // Shared models serve every project unless restricted (#850); restricted to none, 101 may not choose it.
  await admin(`/api/models/${shared.id}/projects`, 'PUT', { repository_ids: [] });
  assert.equal((await member('/api/repositories/101/policy', 'PATCH', { model_id: shared.id })).status, 400);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { model_id: shared.id })).value.policy.model_id, shared.id);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { test_command: 'npm test' })).status, 400);
  assert.ok(copyGet(h.store, 'SELECT 1 FROM model_projects WHERE model_id=? AND repository_id=?', shared.id, '101'));
  assert.equal((await member('/api/repositories/101/policy', 'PATCH', { review_pr_updates: false })).value.policy.review_pr_updates, 0);
});

test('review rules choose the triggers, and the comment language and only the effective file text reaches the model, with language as a separate setting', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  // Review guidance is the Manager's review sections, so the policy no longer accepts it; the labels are settings (#935).
  for (const body of [{ review_issues: 'yes' }, { review_language: 'fr' }, { review_language: ['zh'] }, { review_instructions: 'x' }, { test_command: 'npm test' }])
    assert.equal((await admin('/api/repositories/101/policy', 'PATCH', body)).status, 400);
  const saved = (await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, review_issues: false, review_pr_updates: false, review_language: 'zh' })).value.policy;
  assert.deepEqual([saved.review_issues, saved.review_pull_requests, saved.review_pr_updates, saved.review_language], [0, 1, 0, 'zh']);
  const pr = (action, sha) => ({ repository: { id: 101 }, action, pull_request: { number: 7, draft: false, state: 'open', head: { sha } } });
  assert.equal((await h.hook(a.path, a.secret, 'issue', { repository: { id: 101 }, action: 'opened', issue: { number: 1, title: 'x', body: 'x' } })).value.tasks_created, 0);
  assert.equal((await h.hook(a.path, a.secret, 'pr-open', pr('opened', 'a'.repeat(40)), { 'X-GitHub-Event': 'pull_request' })).value.tasks_created, 1);
  assert.equal((await h.hook(a.path, a.secret, 'pr-push', pr('synchronize', 'b'.repeat(40)), { 'X-GitHub-Event': 'pull_request' })).value.tasks_created, 0);
  const prompts = [], requestTexts=[], reply = { role: 'assistant', content: null, tool_calls: [call('f', 'finish_review', { summary: 's', requires_code_change: false, issue_requests_code: false, clarification_required: false, implementation_goal: '', request_quote: '', findings: [] })] };
  const server = createServer(async (req, res) => { let raw = ''; for await (const b of req) raw += b; requestTexts.push(raw);prompts.push(JSON.parse(raw).messages[0].content); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: reply }] })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: `http://127.0.0.1:${server.address().port}/v1`, api_key: 'rules-fixture-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });
  let workspace = proxyWorkspace(); const rules = { language: 'zh', instructions: 'Focus on API compatibility.' };
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='101'");
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token) VALUES('r','101','review.pr','running','pr',7,'c'),('d','101','development.issue','running','dev',1,'c')");
  await legacyAgentLoop(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='r'"), workspace, new Redactor(), async () => {}, { mode: 'review', review_rules: rules, effective_rules:{files:[{path:'.bot/rules/pr-review.md',source:'console',effective:'Repository review content.'}]} });
  assert.match(prompts[0], /Simplified Chinese/); assert.doesNotMatch(prompts[0], /Administrator review guidance|Focus on API compatibility/);assert.match(prompts[0],/Repository review content\./);assert.doesNotMatch(requestTexts[0],/Focus on API compatibility|Administrator review guidance/);
  reply.tool_calls = [call('g', 'create_pull_request', { summary: 'done', test_command: 'true' })]; workspace=proxyWorkspace();
  await legacyAgentLoop(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='d'"), workspace, new Redactor(), async () => {}, { mode: 'development', review_rules: rules }, undefined, async()=>({status:'no_changes'}));
  assert.doesNotMatch(prompts[1], /Focus on API compatibility/);
  // With no console text, the system prompt carries each docs/prompts file in full under its Manager section, the labels
  // sections opened by the label the project setting names.
  workspace=proxyWorkspace();
  await legacyAgentLoop(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='d'"), workspace, new Redactor(), async () => {}, { mode: 'development', effective_rules: resolveRules({}, {}) }, undefined, async()=>({status:'no_changes'}));
  for (const [name, heading] of [['labels.md', 'Labeling (Manager section `labels`, builtin)\nreview_label: bot-reviewed\n'], ['issue-review.md', 'Issue review (Manager section `review.issue`, builtin)'], ['pr-review.md', 'Pull request review (Manager section `review.pr`, builtin)'],
    ['issue-development.md', 'Development and bot pull request follow-up (Manager section `development`, builtin)\ndevelopment_label: bot-develop\n']])
    assert.ok(prompts[2].includes(`## ${heading}\n` + readFileSync(new URL('../../../../docs/prompts/' + name, import.meta.url), 'utf8')), name);
});

test('the agent exchanges a read-only GitHub token that is not stored, never reaches the provider and is revoked at the end', async t => {
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const finish={summary:'Read the checks.',requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:'',findings:[]},bodies=[];
  const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;bodies.push(raw);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[call('f','finish_review',finish)]}}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:`http://127.0.0.1:${server.address().port}/v1`,api_key:'token-fixture-key',model_name:'fixture'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id});
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token,generation,workspace_id) VALUES('tok','101','review.pr','running','pr',4,'claim',1,?),('none','101','review.pr','running','pr',5,'claim',1,?)",'d'.repeat(48),'e'.repeat(48));
  const token='ghs_'+randomBytes(18).toString('hex');
  // The manager plays the runner: the agent asks for a token, then a command echoes it into the next model request.
  const runner=()=>{const delivered=[];let configBytes=[],config,gateway={},phase='token';return {delivered,manager:{call:async(_method,_path,input)=>{const r=input.request;
    if(r.type==='workspace_agent_gateway'){gateway=JSON.parse(Buffer.from(r.base64,'base64').toString('utf8'));return {ok:true,result:{written:true}};}
    if(r.type==='workspace_agent_config'){configBytes.push(Buffer.from(r.base64,'base64'));if(r.final)config=JSON.parse(Buffer.concat(configBytes));return {ok:true,result:{written:true}};}
    if(r.type==='workspace_agent_token'){delivered.push(JSON.parse(Buffer.from(r.base64,'base64')));phase='model';return {ok:true,result:{written:true}};}
    if(r.type==='workspace_agent_poll'){
      if(phase==='token')return {ok:true,result:{state:'running',token_requests:[{id:'b'.repeat(48)}],events:[],offset:0}};
      if(phase==='model'){
        const res=await fetch(gateway.model_gateway_url+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+gateway.run_token},body:JSON.stringify({model:config.model_name,stream:false,messages:[{role:'tool',content:'GH_TOKEN='+token}]})});
        assert.equal(res.status,200);await res.json();phase='done';
        return {ok:true,result:{state:'running',events:[],offset:0}};
      }
      return {ok:true,result:{state:'completed',result:finish,events:[],offset:0}};
    }
    return {ok:true,result:{written:true,started:true}};
  }}};};
  const redactor=new Redactor(),logs=[];let revoked=0;
  const tokens={allowedScopes:()=>['contents','issues','pull_requests','actions','checks','statuses','metadata'],issueRepository:async()=>{redactor.add(token);return {token,expiresAt:'2099-01-01T00:00:00Z',permissions:{contents:'read',actions:'read'},fullName:'fixture/project-101'};},revoke:async()=>{revoked++;}};
  let task=copyGet(h.store, "SELECT * FROM tasks WHERE id='tok'"),fake=runner();
  const result=await legacyAgentLoop(h.store,task,new Workspace(h.store,fake.manager,task,redactor,async()=>{},value=>logs.push(value)),redactor,async()=>{},{mode:'review'},tokens);
  assert.equal(result.summary,'Read the checks.');assert.equal(fake.delivered[0].token,token);assert.equal(revoked,1);
  assert.ok(!JSON.stringify(copyAll(h.store, 'SELECT * FROM task_tools')).includes('workspace_agent_token'),'the delivery is not recorded');
  assert.ok(!bodies[0].includes(token)&&bodies[0].includes('[REDACTED]'),'the provider never sees the token');
  assert.ok(!JSON.stringify(logs).includes(token));assert.deepEqual(logs.find(l=>l.type==='github_read_token').permissions,{contents:'read',actions:'read'});
  // Partial resource policies keep the raw token out of the runner; structured tools still have the permitted scopes.
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token,generation,workspace_id) VALUES('partial','101','review.pr','running','pr',6,'claim',1,?)",'f'.repeat(48));
  task=copyGet(h.store, "SELECT * FROM tasks WHERE id='partial'");tokens.allowedScopes=()=>['contents'];fake=runner();
  await legacyAgentLoop(h.store,task,new Workspace(h.store,fake.manager,task,redactor,async()=>{},()=>{}),redactor,async()=>{},{mode:'review'},tokens);
  assert.equal(fake.delivered[0].structured_only,true);assert.equal(fake.delivered[0].token,undefined);
  // Without a token issuer the agent gets the reason and the task carries on.
  task=copyGet(h.store, "SELECT * FROM tasks WHERE id='none'");fake=runner();
  await legacyAgentLoop(h.store,task,new Workspace(h.store,fake.manager,task,new Redactor(),async()=>{},()=>{}),new Redactor(),async()=>{},{mode:'review'});
  assert.deepEqual(fake.delivered,[{error:'github_read_token_unavailable'}]);
});

// Run the control-plane push_bot_branch + scoped github_write PR delivery path against a real local bare Git repository
// and GitHub HTTP fixture. LocalManager executes real workspace git/command operations while the Pi poll loop is scripted.
async function developmentHarness(t, { policy = '', change = true, extraFiles = [], repair = true, custom, acceptor = acceptanceFixture, milestones = [] } = {}) {
  let repoWorkspaceId = null, revision = 0, terminal = false, lastConfig = null, configBytes = [];
  let committed = false, pushedBranch = null, prOpened = false, filed = false;
  const replies = [], commands = [], requests = [], toolReplies = [], milestoneReplies = [];
  let toolBytes = [], milestoneBytes = [], pushBytes = [], prBytes = [], submitBytes = [];
  const milestoneIds = milestones.map(() => randomBytes(24).toString('hex'));
  let pushReqId = null, prReqId = null, submitReqId = null;

  const computerDir = mkdtempSync(join(tmpdir(), 'bot-agent-process-computer-'));
  const realManager = new LocalManager('101', computerDir);
  t.after(() => { realManager.close(); rmSync(computerDir, { recursive: true, force: true }); });
  await realManager.call('PUT', '/v1/projects/101');

  const manager = { call: async (method, path, input) => {
    if (!path.endsWith('/execute')) return realManager.call(method, path, input);
    const r = input.request;
    requests.push(r);
    if (['workspace_worktree_create', 'workspace_worktree_bind', 'workspace_checkout'].includes(r.type) && r.workspace_id) repoWorkspaceId = r.workspace_id;
    if (r.type === 'workspace_command') commands.push(r.command);
    if (r.type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
    if (r.type === 'workspace_agent_gateway' || r.type === 'workspace_agent_start') return { ok: true, result: { written: true, started: true } };
    if (r.type === 'workspace_agent_config') {
      if (r.offset === 0) configBytes = [];
      configBytes.push(Buffer.from(r.base64, 'base64'));
      if (r.final) lastConfig = JSON.parse(Buffer.concat(configBytes).toString('utf8'));
      return { ok: true, result: { written: true } };
    }
    if (r.type === 'workspace_agent_poll') {
      if (terminal) return { ok: true, result: { state: 'completed', result: { submitted: true } } };
      if (custom?.issue && !filed) {
        return { ok: true, result: { state: 'running', tool_requests: [{ id: 'f'.repeat(48), kind: 'control', name: 'github_write', arguments: { method: 'POST', path: '/issues', key: 'follow-up', body: { title: 'Follow-up: @someone document add', body: 'Ask @someone to document add.' } } }] } };
      }
      if (milestoneReplies.length < milestones.length) {
        return { ok: true, result: { state: 'running', tool_requests: [{ id: milestoneIds[milestoneReplies.length], kind: 'control', name: 'report_development_milestone', arguments: milestones[milestoneReplies.length] }] } };
      }
      if (custom?.development === false || custom?.reportOnly || !change) {
        submitReqId ||= randomBytes(24).toString('hex');
        return { ok: true, result: { state: 'running', tool_requests: [{ id: submitReqId, kind: 'control', name: 'submit_report', arguments: { summary: change ? 'Opened a fix for the addition.' : 'No code changes needed.', artifacts: [], evidence: [], unknowns: [] } }] } };
      }
      if (!committed) {
        committed = true;
        const calcBody = revision ? `export const add = (a, b) => Number(a) + Number(b); // rev-${revision}\n` : 'export const add = (a, b) => a + b;\n';
        const filesToWrite = [['calc.mjs', calcBody], ...extraFiles];
        const writeSteps = filesToWrite.map(([relPath, fileContent]) => {
          const b64 = Buffer.from(fileContent).toString('base64');
          const dir = dirname(relPath);
          const mk = dir && dir !== '.' ? `mkdir -p ${JSON.stringify(dir)} && ` : '';
          return `${mk}printf '%s' ${JSON.stringify(b64)} | base64 -d > ${JSON.stringify(relPath)}`;
        });
        const commitMsg = revision ? `Follow-up fix revision ${revision}` : 'Fix requested addition';
        const res = await realManager.call('POST', '/v1/projects/101/execute', {
          operation_id: randomBytes(24).toString('hex'),
          generation: input.generation,
          request: {
            type: 'workspace_command',
            workspace_id: repoWorkspaceId || r.workspace_id,
            command: `${writeSteps.join(' && ')} && git add --all && git -c user.name=Fixture -c user.email=fixture@invalid commit -m ${JSON.stringify(commitMsg)}`,
            timeout_ms: 30_000,
          },
        });
        if (Number(res?.result?.exit_code) !== 0) throw new Error('workspace_command commit failed: ' + JSON.stringify(res));
      }
      if (!pushedBranch) {
        pushReqId ||= randomBytes(24).toString('hex');
        return { ok: true, result: { state: 'running', tool_requests: [{ id: pushReqId, kind: 'control', name: 'push_bot_branch', arguments: { summary: 'Fix requested addition', test_command: 'agent-already-ran-tests' } }] } };
      }
      if (!prOpened && !pushedBranch.existing_pr_number) {
        prReqId ||= randomBytes(24).toString('hex');
        return { ok: true, result: { state: 'running', tool_requests: [{ id: prReqId, kind: 'control', name: 'github_write', arguments: { method: 'POST', path: '/pulls', key: `open-pr-${revision}`, body: { title: 'Fix requested addition', head: pushedBranch.branch, base: pushedBranch.base_branch, body: `Fix requested addition (\`${pushedBranch.remote_sha}\`).` } } }] } };
      }
      submitReqId ||= randomBytes(24).toString('hex');
      return { ok: true, result: { state: 'running', tool_requests: [{ id: submitReqId, kind: 'control', name: 'submit_report', arguments: { summary: 'Fix requested addition', artifacts: [{ path: 'calc.mjs', description: 'Fixed add' }], evidence: [], unknowns: [] } }] } };
    }
    if (r.type === 'workspace_agent_tool') {
      if (milestoneIds.includes(r.request_id)) {
        milestoneBytes.push(Buffer.from(r.base64, 'base64'));
        if (r.final) { milestoneReplies.push(JSON.parse(Buffer.concat(milestoneBytes).toString('utf8'))); milestoneBytes = []; }
        return { ok: true, result: { written: true } };
      }
      if (r.request_id === 'f'.repeat(48)) {
        toolBytes.push(Buffer.from(r.base64, 'base64'));
        if (r.final) { const raw = JSON.parse(Buffer.concat(toolBytes).toString('utf8')); toolReplies.push(raw.result ?? raw); toolBytes = []; filed = true; }
        return { ok: true, result: { written: true } };
      }
      if (r.request_id === pushReqId) {
        pushBytes.push(Buffer.from(r.base64, 'base64'));
        if (r.final) {
          const raw = JSON.parse(Buffer.concat(pushBytes).toString('utf8')); pushBytes = [];
          const reply = raw.result ?? raw;
          replies.push(reply);
          if (reply?.error === 'qa_rejected' && repair) {
            revision++;
            committed = false;
            pushedBranch = null;
            pushReqId = null;
          } else {
            pushedBranch = reply;
            if (!reply?.ok || reply?.error) terminal = true;
          }
        }
        return { ok: true, result: { written: true } };
      }
      if (r.request_id === prReqId) {
        prBytes.push(Buffer.from(r.base64, 'base64'));
        if (r.final) {
          const raw = JSON.parse(Buffer.concat(prBytes).toString('utf8')); prBytes = [];
          const reply = raw.result ?? raw;
          replies.push(reply);
          prOpened = true;
          if (reply?.error) terminal = true;
        }
        return { ok: true, result: { written: true } };
      }
      submitBytes.push(Buffer.from(r.base64, 'base64'));
      if (r.final) {
        const raw = JSON.parse(Buffer.concat(submitBytes).toString('utf8')); submitBytes = [];
        replies.push(raw.result ?? raw);
        if (raw.finish === true) terminal = true;
      }
      return { ok: true, result: { written: true } };
    }
    return realManager.call(method, path, input);
  } };

  // Nightly consolidation shares this scripted manager and can replace the development run's lastConfig.
  const h = await harness(t, manager, { consolidation: { automatic: false } });
  const { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');

  const gitRoot = join(h.directory, 'git-root');
  const bareDir = join(gitRoot, 'fixture', 'project-101.git');
  const seedDir = join(h.directory, 'seed-repo');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  runFixtureGit(bareDir, 'init', '--bare', '--initial-branch=trunk');
  runFixtureGit(bareDir, 'config', 'http.receivepack', 'true');
  runFixtureGit(seedDir, 'init', '--initial-branch=trunk');
  writeFileSync(join(seedDir, 'calc.mjs'), 'export const add = (a, b) => a - b; // REPO_101_ONLY\n');
  writeFileSync(join(seedDir, 'calc.test.mjs'), "import test from 'node:test';import assert from 'node:assert/strict';import {add} from './calc.mjs';test('addition',()=>assert.equal(add(2,3),5));\n");
  writeFileSync(join(seedDir, 'README.md'), 'REPO_101_ONLY. Run tests with node --test.\n');
  runFixtureGit(seedDir, 'add', '--all');
  runFixtureGit(seedDir, 'commit', '-m', 'initial');
  runFixtureGit(seedDir, 'remote', 'add', 'origin', bareDir);
  runFixtureGit(seedDir, 'push', 'origin', 'trunk');
  const trunkSha = runFixtureGit(bareDir, 'rev-parse', 'refs/heads/trunk');
  const gitSrv = await gitServer(t, gitRoot, a.token);
  const gitCache = new GitCache(join(h.directory, 'git-cache'));
  const cloneUrl = `${gitSrv.url}/fixture/project-101.git`;

  const readRef = branch => { try { return runFixtureGit(bareDir, 'rev-parse', '--verify', 'refs/heads/' + branch) || null; } catch { return null; } };
  const state = { issues: [], prs: [], comments: [], commentEdits: [], labels: [], unlabels: [], createdLabels: [], gitRequests: gitSrv.requests, nextPr: 70, nextIssue: 20, nextComment: 100 };
  const api = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture'), p = decodeURIComponent(url.pathname);
    const send = (v, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (p === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (p === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'trunk', clone_url: cloneUrl });
    const prefix = '/repos/fixture/project-101';
    if (!p.startsWith(prefix)) return send({ message: 'Not Found' }, 404);
    const sub = p.slice(prefix.length);
    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(sub);
    if (refMatch && req.method === 'GET') {
      const sha = readRef(refMatch[1]);
      return sha ? send({ ref: 'refs/heads/' + refMatch[1], object: { sha, type: 'commit' } }) : send({ message: 'Not Found' }, 404);
    }
    if (sub === '/labels' && req.method === 'GET') return send(state.createdLabels);
    if (sub === '/labels' && req.method === 'POST') { state.createdLabels.push(body); return send(body, 201); }
    if (sub.startsWith('/labels/') && req.method === 'GET') {
      const found = state.createdLabels.find(l => l.name === decodeURIComponent(sub.slice('/labels/'.length)));
      return found ? send(found) : send({ message: 'Not Found' }, 404);
    }
    if (sub === '/issues' && req.method === 'POST') {
      const issue = { id: 3000 + state.nextIssue, number: state.nextIssue++, title: body.title, body: body.body, state: 'open', html_url: `https://github.invalid/fixture/project-101/issues/${state.nextIssue - 1}` };
      state.issues.push(issue);
      return send(issue, 201);
    }
    if (sub === '/issues/1' && req.method === 'GET') {
      return send({ id: 1001, number: 1, title: 'Fix add to sum both numbers.', body: 'Fix add to sum both numbers.', state: 'open', assignees: [], labels: [{ name: 'bot-develop' }] });
    }
    const commentsMatch = /^\/issues\/(\d+)\/comments$/.exec(sub);
    if (commentsMatch) {
      const num = Number(commentsMatch[1]);
      if (req.method === 'GET') return send(state.comments.filter(c => c.number === num));
      const c = { id: state.nextComment++, number: num, body: body.body, html_url: `https://github.invalid/fixture/project-101/issues/${num}#issuecomment-${state.nextComment - 1}`, user: { id: 999 } };
      state.comments.push(c);
      return send(c, 201);
    }
    const editCommentMatch = /^\/issues\/comments\/(\d+)$/.exec(sub);
    if (editCommentMatch && req.method === 'PATCH') {
      const id = Number(editCommentMatch[1]);
      const found = state.comments.find(c => c.id === id);
      if (!found) return send({ message: 'Not Found' }, 404);
      found.body = body.body;
      state.commentEdits.push({ id, body: body.body });
      return send(found);
    }
    const labelsMatch = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(sub);
    if (labelsMatch) {
      const num = Number(labelsMatch[1]);
      if (req.method === 'POST') state.labels.push({ number: num, labels: body.labels || [] });
      if (req.method === 'DELETE' && labelsMatch[2]) state.unlabels.push({ number: num, label: decodeURIComponent(labelsMatch[2]) });
      return send([]);
    }
    if (sub === '/pulls' && req.method === 'GET') return send(state.prs);
    if (sub === '/pulls' && req.method === 'POST') {
      const headSha = readRef(body.head);
      if (!headSha) return send({ message: 'Head branch not found' }, 422);
      const pr = {
        id: 5000 + state.nextPr, number: state.nextPr++, state: 'open', draft: false,
        title: body.title, body: body.body,
        html_url: `https://github.invalid/fixture/project-101/pull/${state.nextPr - 1}`,
        head: { ref: body.head, sha: headSha, repo: { id: 101 } },
        base: { ref: body.base || 'trunk', sha: readRef(body.base || 'trunk') || trunkSha },
        user: { id: 999, login: 'fixture-bot' },
      };
      state.prs.push(pr);
      return send(pr, 201);
    }
    const prMatch = /^\/pulls\/(\d+)$/.exec(sub);
    if (prMatch) {
      const pr = state.prs.find(item => item.number === Number(prMatch[1]));
      if (!pr) return send({ message: 'Not Found' }, 404);
      if (req.method === 'PATCH') Object.assign(pr, body);
      const liveSha = readRef(pr.head.ref);
      return send({ ...pr, head: { ...pr.head, sha: liveSha || pr.head.sha } });
    }
    return send({ message: 'Not Found' }, 404);
  });
  api.listen(0, '127.0.0.1'); await once(api, 'listening');
  t.after(() => new Promise(resolve => { api.close(resolve); api.closeAllConnections(); }));
  const endpoint = 'http://127.0.0.1:' + api.address().port;

  if (custom?.permissions) await saveConfiguration(h.store, '101', { expected_revision: (await liveRoleConfiguration(h.store, '101')).revision, enabled: true, roles: [{ role_id: 'manager', permissions: custom.permissions }] }, 'fixture');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'publication-fixture-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id, capability_ceiling: custom?.development === false ? 'comment' : 'develop' });
  if (policy) await seed(h.store, 'UPDATE policies SET test_command=? WHERE repository_id=?', policy, '101');
  const taskId = randomBytes(24).toString('hex');
  const mappedWrites = custom?.writes
    ? [...new Set(custom.writes.map(w => w === 'reply' ? 'github' : w).filter(w => ['pull_request', 'review', 'github', 'actions_rerun'].includes(w)))]
    : ['pull_request'];
  const input = { generic: true, intent: custom?.reportOnly ? 'report' : 'development', target: { type: 'issue', number: 1 }, request: 'Fix requested addition', ...(custom ? {} : { review: { implementation_goal: 'Fix requested addition' } }) };
  if (custom) assert.equal((await saveManager(admin, '101', { content: 'Fix what the Issue asks.\n' })).status, 200);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token,input,created_at) VALUES(?,'101','task.request','running','dev',1,'claim',?,?)", taskId, JSON.stringify(input), new Date().toISOString());
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId), mappedWrites, 'fixture', null);
  await seed(h.store, "INSERT INTO task_claims VALUES(?,'101','claim',?)", taskId, new Date().toISOString());
  const engine = new TaskEngine(h.store, manager, endpoint, gitCache, acceptor);
  t.after(() => engine.close());
  await engine.run(taskId, 'claim');
  const task = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const candidate = await savedDevelopmentCandidate(h.store, taskId) ?? undefined;
  const continueIssue = async () => {
    revision++;
    terminal = false; committed = false; pushedBranch = null; prOpened = false;
    pushReqId = null; prReqId = null; submitReqId = null;
    const nextId = randomBytes(24).toString('hex');
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,claim_token,input,created_at) VALUES(?,'101','task.request','running','dev',1,'claim',?,?)", nextId, JSON.stringify(input), new Date().toISOString());
    await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', nextId), mappedWrites, 'fixture', null);
    await seed(h.store, 'DELETE FROM task_claims'); await seed(h.store, "INSERT INTO task_claims VALUES(?,'101','claim',?)", nextId, new Date().toISOString());
    await engine.run(nextId, 'claim');
    return { task: copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', nextId), candidate: await savedDevelopmentCandidate(h.store, nextId) };
  };
  const rerunTask = async () => {
    revision++;
    terminal = false; committed = false; pushedBranch = null; prOpened = false;
    pushReqId = null; prReqId = null; submitReqId = null;
    await seed(h.store, "UPDATE tasks SET status='running',claim_token='claim',next_run_at=0 WHERE id=?", taskId);
    await seed(h.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim',?)", taskId, new Date().toISOString());
    await engine.run(taskId, 'claim');
    return copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  };
  return { h, task, candidate, replies, toolReplies, milestoneReplies, commands, requests, state, endpoint, engine, bareDir, continueIssue, rerunTask, get lastConfig() { return lastConfig; } };
}

test('an Issue development shows on the Issue: the developing label while it works and one status comment from start to pull request (#1047)', async t => {
  const plan = { milestone: 'plan', conclusion: 'add() subtracts instead of adding.', decisions: [{ decision: 'Fix add() in place', reason: 'No caller relies on the old result' }],
    changes: ['Return a + b from add()'], acceptance: ['A test for add(1, 2)'] };
  const d = await developmentHarness(t, { milestones: [{ milestone: 'plan' }, plan, { milestone: 'completed', changes: ['add() returns the sum'], tests: ['npm test: 3 passed'] }] });
  assert.equal(d.task.status, 'pr_opened', JSON.stringify(copyAll(d.h.store, 'SELECT content FROM task_logs')));
  // The milestone tool is offered to an Issue development as a control tool; an incomplete plan is refused with what to add.
  const config = d.lastConfig;
  assert.ok(config.tools.some(tool => tool.function.name === 'report_development_milestone')); assert.ok(config.control_tools.includes('report_development_milestone'));
  assert.deepEqual(d.milestoneReplies.map(reply => reply.result.error ?? reply.result.milestone), ['milestone_invalid', 'plan', 'completed']);
  const state = d.state, result = JSON.parse(d.task.result);
  const [row] = await d.h.store.pg.sql`SELECT * FROM issue_development_progress WHERE task_id=${d.task.id}`;
  assert.deepEqual([row.label, row.label_on, row.final, row.pending, row.error], ['bot-developing', 0, 1, 0, null]);
  // The repository had no developing label: the control plane created it with its color and meaning, then put it on and took it off.
  assert.ok(state.createdLabels.some(label => label.name === 'bot-developing' && label.color === 'fbca04' && /removed when its pull request is opened/.test(label.description)));
  assert.ok(state.labels.some(entry => entry.number === 1 && entry.labels.includes('bot-developing')));
  assert.ok(state.unlabels.some(entry => entry.number === 1 && entry.label === 'bot-developing'));
  const labelWrites = state.labels.slice(state.labels.findLastIndex(entry => entry.number === 1 && entry.labels.includes('bot-developing')));
  assert.deepEqual(labelWrites.map(entry => [entry.number, entry.labels]), [[1, ['bot-developing']], [1, ['bot-developed']]]);
  // One comment for this development, created once and edited: the plan, then the pull request with its key changes and tests.
  const marker = `<!-- dept-bot:development-status:${d.task.id} -->`, mine = state.comments.filter(comment => comment.body.includes(marker));
  assert.equal(mine.length, 1); assert.equal(String(mine[0].id), row.comment_id);
  const final = state.commentEdits.filter(edit => edit.id === mine[0].id).at(-1).body;
  assert.match(final, /add\(\) subtracts instead of adding\./); assert.match(final, /Fix add\(\) in place/); assert.match(final, /No caller relies on the old result/);
  assert.ok(final.includes(`[#${result.pr_number}](${result.pr_url})`)); assert.match(final, /add\(\) returns the sum/); assert.match(final, /npm test: 3 passed/);
  assert.ok(final.includes(marker));
  assert.ok(!state.comments.some(comment => comment.number === 1 && /^Implemented in/.test(comment.body)));
});

test('a task whose role writes Issues files one with github_write and opens a bot PR via push_bot_branch', async t => {
  const d = await developmentHarness(t, { custom: { writes: ['github', 'pull_request'], issue: true, permissions: { github_issues: 'write' } } });
  assert.equal(d.task.status, 'pr_opened', JSON.stringify(copyAll(d.h.store, 'SELECT content FROM task_logs')));
  const state = d.state, result = JSON.parse(d.task.result);
  // github_write POST /issues: one Issue, written as given, GitHub's useful answer returned to the agent and audited.
  const issue = state.issues.at(-1); assert.match(issue.body, /^Ask @someone to document add\./); assert.equal(issue.title, 'Follow-up: @someone document add');
  assert.equal(d.toolReplies.length, 1); assert.equal(d.toolReplies[0].number, issue.number); assert.equal(d.toolReplies[0].html_url, issue.html_url); assert.equal(d.toolReplies[0].status, 201);
  const ledger = copyGet(d.h.store, "SELECT * FROM github_writes WHERE scope=? AND path='/issues'", 'task:' + d.task.id);
  assert.deepEqual([ledger.method, ledger.path, ledger.state, ledger.status, ledger.html_url, JSON.parse(ledger.actor).role], ['POST', '/issues', 'sent', 201, issue.html_url, 'manager']);
  assert.ok((await auditGet(d.h.store, "SELECT 1 FROM audit WHERE action='github.write.sent' AND repository_id='101' AND resource_id LIKE 'POST /issues 201%'")));
  assert.equal(state.prs.at(-1).number, result.pr_number);
  assert.equal(copyGet(d.h.store, 'SELECT source_task_id FROM bot_pull_requests').source_task_id, d.task.id);
  assert.equal(copyGet(d.h.store, "SELECT count(*) n FROM development_candidates").n, 0);
  assert.equal(copyGet(d.h.store, "SELECT count(*) n FROM tasks WHERE kind LIKE 'development.%'").n, 0);
});

test('a task whose role only reads refuses unauthorized Issue github_write while delivering its own bot PR under pull_request grant', async t => {
  const d = await developmentHarness(t, { custom: { writes: ['github', 'pull_request'], issue: true, permissions: { github_issues: 'read', github_pull_requests: 'read', github_contents: 'read', github_actions: 'read' } } });
  assert.equal(d.task.status, 'pr_opened', JSON.stringify(copyAll(d.h.store, 'SELECT content FROM task_logs')));
  assert.ok(['tool_not_allowed', 'write_not_allowed', 'github_write_tier_insufficient'].includes(d.toolReplies[0]?.error), JSON.stringify(d.toolReplies));
  assert.equal(copyGet(d.h.store, "SELECT count(*) n FROM github_writes WHERE path='/issues'").n, 0);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM bot_pull_requests').n, 1);
});

test('a task is not offered push_bot_branch while the project capability ceiling is below develop (#850)', async t => {
  const d = await developmentHarness(t, { custom: { writes: ['github', 'pull_request'], development: false } });
  const offered = d.lastConfig.tools.map(tool => tool.function?.name ?? tool.name);
  assert.ok(!offered.includes('push_bot_branch') && !offered.includes('open_pull_request'), offered.join(','));
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM bot_pull_requests').n, 0);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM development_candidates').n, 0);
});

test('legacy actions.failures tasks settle cleanly as legacy_work_retired while unified task.request runs Actions investigation in the project computer', async t => {
  githubFixture.listen(0, '127.0.0.1'); await once(githubFixture, 'listening');
  t.after(() => new Promise(resolve => { githubFixture.close(resolve); githubFixture.closeAllConnections(); }));
  const endpoint = 'http://127.0.0.1:' + githubFixture.address().port, head = (await fetch(endpoint + '/fixture/state').then(r => r.json())).repositories.find(r => r.id === 101).refs.trunk;
  let repoDirectory, config, configBytes = [];
  const context = {}, git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repoDirectory, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const write = (path, content) => { mkdirSync(dirname(join(repoDirectory, path)), { recursive: true }); writeFileSync(join(repoDirectory, path), content); };
  const manager = { call: async (_method, path, input) => {
    if (!path.endsWith('/execute')) return { state: 'ready', generation: 1, computer: resolveRules({}, {}).computer };
    const r = input.request; let value = {};
    if (r.type === 'workspace_init') git('init', '--initial-branch=bot-local');
    else if (r.type === 'workspace_write') write(r.path, Buffer.from(r.base64, 'base64'));
    else if (r.type === 'workspace_snapshot') { git('add', '--all'); value = { tree_sha: git('write-tree') }; }
    else if (r.type === 'workspace_finalize') { git('add', '--all'); const tree_sha = git('write-tree'); value = { tree_sha, local_sha: tree_sha, files: [] }; }
    else if (r.type === 'workspace_context') { context[r.path] = (context[r.path] || '') + Buffer.from(r.base64, 'base64').toString(); value = { written: true }; }
    else if (r.type === 'workspace_agent_runtime') value = { ...piRuntime };
    else if (r.type === 'workspace_agent_config') { if (r.offset === 0) configBytes = []; configBytes.push(Buffer.from(r.base64, 'base64')); if (r.final) config = JSON.parse(Buffer.concat(configBytes)); value = { written: true }; }
    else if (r.type === 'workspace_agent_gateway' || r.type === 'workspace_agent_start' || r.type === 'workspace_source') value = { written: true, started: true };
    else if (r.type === 'workspace_agent_poll') value = { state: 'completed', result: { submitted: true, submission_name: 'submit_report', submission: { summary: 'One external, one code failure.', artifacts: [] } } };
    else if (r.type !== 'reap') throw new Error('Unexpected fixture operation ' + r.type);
    return { ok: true, result: value };
  } };
  const h = await harness(t, manager), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  repoDirectory = join(h.directory, 'repo'); mkdirSync(repoDirectory);
  await fetch(endpoint + '/fixture/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ github_token: a.token }) });
  await fetch(endpoint + '/fixture/ref', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repository_id: '101', branch: 'bot/issue-1', delete: true }) });
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'analysis-fixture-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id, actions_failures_enabled: true, capability_ceiling: 'comment' });
  await seed(h.store, "INSERT INTO actions_failure_attempts(repository_id,run_id,attempt) VALUES('101',800,1)");
  const actionsFailure = { run: { id: 800, attempt: 1, workflow: 'CI', head_sha: head, url: 'https://github.com/fixture/project-101/actions/runs/800' },
    failed_jobs: [{ job_id: 91, name: 'install', failed_steps: [{ number: 2, name: 'Install' }], failed_step_output: 'HTTPError: HTTP 429 Too Many Requests' },
      { job_id: 92, name: 'test', failed_steps: [{ number: 3, name: 'Test' }], failed_step_output: 'AssertionError: 1 + 1 !== 2' }] };
  const engine = new TaskEngine(h.store, manager, endpoint + '/github', undefined, acceptanceFixture);
  // 1) Pre-upgrade legacy actions.failures task retires cleanly without touching GitHub or workspaces.
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,head_sha,claim_token,created_at) VALUES('legacy-actions','101','actions.failures','running','analysis','101:actions.failures:800:0',?,?,'claim',?)", JSON.stringify(actionsFailure), head, new Date().toISOString());
  await seed(h.store, "INSERT INTO task_claims VALUES('legacy-actions','101','claim',?)", new Date().toISOString());
  await engine.run('legacy-actions', 'claim');
  const retired = copyGet(h.store, "SELECT status,error_code FROM tasks WHERE id='legacy-actions'");
  assert.deepEqual([retired.status, retired.error_code], ['cancelled', 'legacy_work_retired']);
  // 2) Unified task.request runs Actions failure investigation in the project computer.
  const unifiedInput = { generic: true, intent: 'report', target: { type: 'commit', ref: head }, request: 'Investigate failed Actions run 800.', actions_failure: actionsFailure };
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,head_sha,claim_token,created_at) VALUES('analysis','101','task.request','running','analysis','101:actions.failures:800:1',?,?,'claim',?)", JSON.stringify(unifiedInput), head, new Date().toISOString());
  await setGrant(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='analysis'"), [], 'fixture', null);
  await seed(h.store, "INSERT INTO task_claims VALUES('analysis','101','claim',?)", new Date().toISOString());
  await engine.run('analysis', 'claim');
  const task = copyGet(h.store, "SELECT * FROM tasks WHERE id='analysis'");
  assert.equal(task.status, 'completed', JSON.stringify(copyAll(h.store, "SELECT content FROM task_logs WHERE task_id='analysis'")));
  assert.equal(JSON.parse(task.input).snapshot_sha, head); assert.match(context['run.json'], /"head_sha"/);
  for (const name of ['submit_report', 'read_job_log']) assert.ok(config.tools.some(tool => tool.function.name === name), name);
  assert.equal(config.native_access?.commands, true, 'Pi Actions investigation enables native bash/manage_background');
  assert.ok(!config.tools.some(tool => tool.function.name === 'run_command'), 'legacy run_command is deduplicated under native_access');
  assert.equal(JSON.parse(task.result).summary, 'One external, one code failure.');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM github_effects').n, 0);
  // 3) The run.json written at dispatch is kept when the stored context files are a blob reference (#1403), instead of
  // being replaced by the shorter run summary in actions_failure.
  const runJson = JSON.stringify({ ...actionsFailure, log_tail: 'line\n'.repeat(1024) }, null, 2);
  const storedInput = { ...unifiedInput, actions_failure: { attempt: 1, head_sha: head }, context_files: await h.store.trajectories.putBlob({ 'run.json': runJson }, '101') };
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,head_sha,claim_token,created_at) VALUES('stored','101','task.request','running','analysis','101:actions.failures:800:2',?,?,'claim',?)", JSON.stringify(storedInput), head, new Date().toISOString());
  await setGrant(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='stored'"), [], 'fixture', null);
  await seed(h.store, "INSERT INTO task_claims VALUES('stored','101','claim',?)", new Date().toISOString());
  delete context['run.json'];
  await engine.run('stored', 'claim');
  assert.equal(copyGet(h.store, "SELECT status FROM tasks WHERE id='stored'").status, 'completed', JSON.stringify(copyAll(h.store, "SELECT content FROM task_logs WHERE task_id='stored'")));
  assert.equal(context['run.json'], runJson);
});

test('a later call for the same Issue appends to the same bot branch and PR via push_bot_branch', async t => {
  const d = await developmentHarness(t), first = JSON.parse(d.task.result), next = await d.continueIssue();
  assert.equal(next.task.status, 'pr_opened', JSON.stringify(copyAll(d.h.store, 'SELECT content FROM task_logs')));
  const result = JSON.parse(next.task.result);
  assert.equal(result.pr_number, first.pr_number); assert.equal(result.branch, first.branch); assert.notEqual(result.sha, first.sha);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM bot_pull_requests').n, 1);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM bot_branches').n, 1);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM development_candidates').n, 0);
  assert.equal(d.state.gitRequests.filter(r => r.method === 'POST' && r.path.includes('git-receive-pack')).length, 2);
});

test('an unchanged workspace ends development normally without tests, a candidate or a PR', async t => {
  const d = await developmentHarness(t, { change: false, policy: 'exit 99' });
  assert.equal(d.task.status, 'completed'); assert.equal(d.task.error_code, null);
  assert.deepEqual(d.commands, []);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM bot_pull_requests').n, 0);
  assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM development_candidates').n, 0);
});

test('controlled branch resolution rejects a registered branch outside bot/*', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('owner','101','task.request','running','dev',1)");
  await seed(h.store, "INSERT INTO bot_branches VALUES('101','contributor','owner')");
  const resolved = await resolveTaskBotBranch(h.store, copyGet(h.store, "SELECT * FROM tasks WHERE id='owner'"), {}, 'contributor', 'main', 'main');
  assert.equal(resolved.ok, false);
  assert.ok(['invalid_bot_branch', 'branch_not_owned'].includes(resolved.error), JSON.stringify(resolved));
});

test('fresh start keys reuse a living runner PID without killing it or spawning another process',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:'https://model.invalid/v1',api_key:'living-fixture-key',model_name:'fixture'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{model_id:model.id});
  const root=join(h.directory,'living-agent'),dir=join(root,'agent');mkdirSync(dir,{recursive:true});
  const saved={state:'running',pid:process.pid,boot:'fixture-boot'};writeFileSync(join(dir,'state.json'),JSON.stringify(saved));
  // Keep the computer's boot identity local to this fixture; the saved PID and signal-0 liveness checks are real.
  const readFile=fsPromises.readFile,read=t.mock.method(fsPromises,'readFile',(path,...args)=>path==='/proc/1/stat'
    ?Promise.resolve('1 (fixture) '+[...Array(19).fill('0'),saved.boot].join(' ')):readFile(path,...args));
  const spawned=t.mock.method(childProcess,'spawn',()=>assert.fail('a living agent must not be spawned again'));
  const kill=process.kill.bind(process),signals=t.mock.method(process,'kill',(pid,signal)=>{assert.equal(pid,saved.pid);assert.equal(signal,0);return kill(pid,signal);});
  syncBuiltinESMExports();
  try{
    const starts=[],manager={call:async(_method,_path,input)=>{
      if(input.request.type==='workspace_agent_start'){starts.push(input.operation_id);return {ok:true,result:await agentOperation(input.request,root)};}
      return {ok:true,result:input.request.type==='workspace_agent_poll'?{state:'completed',result:{summary:'Reviewed.',findings:[],requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:''}}:{written:true}};
    }};
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,workspace_id,generation) VALUES('living','101','review.issue','running','living',1,'living-workspace',1)");
    const task=copyGet(h.store, "SELECT * FROM tasks WHERE id='living'"),workspace=new Workspace(h.store,manager,task,new Redactor(),async()=>{},()=>{});
    for(let i=0;i<2;i++)await legacyAgentLoop(h.store,task,workspace,new Redactor(),async()=>{},{mode:'review'});
    assert.equal(new Set(starts).size,2);assert.equal(signals.mock.callCount(),2);assert.equal(spawned.mock.callCount(),0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'state.json'),'utf8')),saved);
  }finally{read.mock.restore();spawned.mock.restore();signals.mock.restore();syncBuiltinESMExports();}
});

test('the runner mailbox waits for publication replies and preserves only the exact waiting Pi process', async t => {
  const h = await harness(t), root = join(h.directory, 'workspace'), dir = join(root, 'agent'); mkdirSync(dir, { recursive: true });
  const id = 'a'.repeat(48), args = { summary: 'Ready', test_command: 'true' };
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'running', pid: 123 }));
  mkdirSync(join(dir, 'tool-requests'), { recursive: true });
  writeFileSync(join(dir, 'tool-requests', id + '.json'), JSON.stringify({ id, kind: 'pull_request', name: 'create_pull_request', arguments: args }));
  const value = { pr: { number: 70, html_url: 'https://github.invalid/pull/70', sha: 'b'.repeat(40) } }, reply = Buffer.from(JSON.stringify(value));
  const pending = await agentOperation({ type: 'workspace_agent_poll' }, root);
  assert.deepEqual(pending.tool_requests, [{ id, kind: 'pull_request', name: 'create_pull_request', arguments: args }]);
  assert.ok(!existsSync(join(dir, 'tool-replies', id + '.json')));
  for (let offset = 0; offset < reply.length; offset += 20) await agentOperation({ type: 'workspace_agent_tool', request_id: id, base64: reply.subarray(offset, offset + 20).toString('base64'), offset, final: offset + 20 >= reply.length }, root);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tool-replies', id + '.json'))), value);
  const processes = [{ pid: 123, cmdline: 'node /opt/runner/pi-entry.mjs ' + root }, { pid: 124, cmdline: 'test child' }];
  assert.equal(await waitingAgent(root, processes), 123);
  assert.equal(await waitingAgent(root, [{ pid: 123, cmdline: 'another process' }]), null);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'completed', pid: 123 }));
  assert.equal(await waitingAgent(root, processes), null);
  writeFileSync(join(dir, 'harness-state.json'), JSON.stringify({ state: 'running', pid: 200 }));
  const harnessProcs = [
    { pid: 200, ppid: 1, pgid: 200, cmdline: 'node /opt/runner/harness-entry.mjs ' + root },
    { pid: 201, ppid: 200, pgid: 200, cmdline: '/opt/agent-tools/codex/0.166.0/bin/codex app-server' },
    { pid: 202, ppid: 201, pgid: 202, cmdline: 'node /opt/runner/mcp-bridge.mjs' },
    { pid: 300, ppid: 1, pgid: 300, cmdline: 'sh -c leftover' },
  ];
  assert.deepEqual(await waitingAgent(root, harnessProcs), [200, 201, 202]);
});

for(const outcome of ['return','insufficient_evidence'])test('independent acceptance '+outcome+' feeds back to the same development task and completes after repair',async t=>{
 let evaluations=0;
 const d=await developmentHarness(t,{acceptor:async(store,task)=>{
  evaluations++;
  if(evaluations===1)return {outcome,reason:'A specific verifiable gap',gaps:['Repair the candidate and include raw evidence'],residuals:[],core_complete:false,required_evidence_complete:false,acceptable_risk:true};
  return acceptanceFixture(store,task);
 }});
 assert.equal(d.task.status,'pr_opened');assert.equal(evaluations,2);
 assert.equal(d.replies[0]?.error,'qa_rejected');assert.equal(d.replies[0]?.outcome,outcome);
 const history=copyAll(d.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='acceptance'",d.task.id).map(r=>JSON.parse(r.data));
 assert.deepEqual(history.map(a=>a.outcome),['pass']);
});
test('pre-publication pass with issues delivers the PR and retains observations without starting tasks',async t=>{
 let checked=false;
 const d=await developmentHarness(t,{acceptor:async(store,task)=>{
  assert.equal(copyGet(store, 'SELECT count(*) n FROM task_followups').n,0);checked=true;
  return {...await acceptanceFixture(store,task),outcome:'pass_with_issues',residuals:[{key:'docs',description:'Document an independent edge case',evidence:'The requested arithmetic change is complete',impact:'Documentation clarity',nonblocking_reason:'Does not affect the requested addition behavior',goal:'Document numeric strings',criteria:['Explain numeric string behavior with an example']}]};
 }});
 assert.ok(checked);assert.equal(d.task.status,'pr_opened');assert.equal(copyGet(d.h.store, 'SELECT count(*) n FROM task_followups').n,0);
 const acceptance=JSON.parse(copyGet(d.h.store, 'SELECT acceptance FROM task_records WHERE task_id=?',d.task.id).acceptance);
 assert.equal(acceptance.residuals[0].key,'docs');assert.deepEqual(acceptance.followups,[]);
 assert.equal(copyGet(d.h.store, "SELECT count(*) n FROM tasks WHERE kind='task.request' AND status='queued'").n,0);
});

test('a restarted acceptance phase rejected by acceptance queues execution repair and completes on rerun',async t=>{
 let calls=0;
 const d=await developmentHarness(t,{custom:{writes:[],reportOnly:true},repair:false,acceptor:async(store,task)=>{
  calls++;
  if(calls===1)throw new TaskError('model_unavailable','retry_wait');
  if(calls===2)return {outcome:'return',reason:'Repair a specific candidate gap',gaps:['Recheck candidate behavior'],residuals:[],core_complete:false,required_evidence_complete:true,acceptable_risk:true};
  return acceptanceFixture(store,task);
 }});
 assert.equal(d.task.phase,'acceptance');assert.equal(d.task.status,'retry_wait');
 await d.engine.run(d.task.id,'claim');
 let row=copyGet(d.h.store, 'SELECT * FROM tasks WHERE id=?',d.task.id);assert.equal(row.status,'queued');assert.equal(row.phase,'model');
 row=await d.rerunTask();
 assert.equal(row.status,'completed',JSON.stringify(copyAll(d.h.store, 'SELECT content FROM task_logs WHERE task_id=?',row.id)));
 assert.equal(calls,3);
});
test('mutating retired policies.test_command during evaluation does not invalidate the QA verdict',async t=>{
 const d=await developmentHarness(t,{acceptor:async(store,task)=>{
  await seed(store, "UPDATE policies SET test_command='new-required-command' WHERE repository_id=?",task.repository_id);
  return acceptanceFixture(store,task);
 }});
 assert.equal(d.task.status,'pr_opened');assert.equal(d.task.error_code,null);assert.ok(copyGet(d.h.store, 'SELECT count(*) n FROM bot_pull_requests').n>0);
});

for (const outcome of ['return','insufficient_evidence']) test('a rejected report task reaps the old workspace and requeues for repair: '+outcome, async t => {
  let oldWorkspace;
  const d = await developmentHarness(t, { custom: { writes: ['github'], reportOnly: true }, repair: false, acceptor: async (store,task) => {
    const record = JSON.parse(copyGet(store, 'SELECT candidate FROM task_records WHERE task_id=?',task.id).candidate);
    if (record.artifacts.some(a => a.kind === 'report')) {
      oldWorkspace = task.workspace_id;
      return { outcome, reason: 'Report needs a concrete correction', gaps: ['Add the missing observation'], residuals: [], core_complete: false, required_evidence_complete: false, acceptable_risk: true };
    }
    return acceptanceFixture(store,task);
  }});
  assert.ok(oldWorkspace);
  assert.equal(d.task.status,'queued');
  assert.equal(d.task.phase,'model');
  assert.ok(d.requests.filter(r => r.type === 'reap' && r.workspace_id === oldWorkspace).length >= 1);
});
