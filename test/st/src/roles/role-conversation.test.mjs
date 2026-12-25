import { importControl } from '../../../../dist/db/import/control.js';
import { roleRuntimeImport } from '../../../../dist/db/import/role-runtime.js';
import test from 'node:test';
import { modelSnapshot } from '../../../../dist/storage/payloads.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { RoleConversations } from '../../../../dist/roles/conversation.js';
import { roleHarness } from '../../../../dist/roles/harness.js';
import { roleTaskCaller } from '../../../../dist/tasks/management.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { beginModelRequest,finishModelRequest,externalModelRecorder } from '../../../../dist/metrics/accounting.js';
import { instanceUsage, activeCliVersions } from '../../../../dist/roles/role-run.js';
import { interruptRuns } from '../../../../dist/tasks/trace.js';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

async function fixture(t,harness,budget,stall=false){
  const store=await openStore(':memory:',Buffer.alloc(32,8)),root=mkdtempSync(join(tmpdir(),'role-conversation-')),manager=new LocalManager('101',root),requests=[];
  let response=()=>({role:'assistant',content:null,tool_calls:[{id:'reply-'+requests.length,type:'function',function:{name:'finish',arguments:JSON.stringify({message:'A source-bound response'})}}]});
  const external=['codex','claude_code'].includes(harness),claudeModel='claude-sonnet-4-5-20250929';let began,releaseStall;const started=new Promise(resolve=>{began=resolve;}),stallGate=new Promise(resolve=>{releaseStall=resolve;});
  const server=createServer(async(req,res)=>{
    if(req.method==='GET'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{id:claudeModel}]}));return;}
    let text='';for await(const c of req)text+=c;const body=JSON.parse(text);requests.push(body);began();if(stall)await stallGate;
    if(harness==='claude_code'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture-provider-response',type:'message',model:claudeModel,role:'assistant',content:[{type:'text',text:'Fixture response'}],usage:{input_tokens:9,output_tokens:3}}));return;}
    replyChatCompletion(res,response(body),{stream:Boolean(body.stream),usage:{prompt_tokens:9,completion_tokens:3}});});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  if(external){
    const name=harness==='codex'?'BOT_CODEX_CONFIG':'BOT_CLAUDE_CODE_CONFIG',file=join(root,'config.json'),prior=process.env[name];
    const stateDirectory=join(root,'sessions');mkdirSync(stateDirectory,{mode:0o700});
    const config={command:process.execPath,args:[resolve('test/fixtures/codex-app-server.mjs'),'app-server'],env:{FIXTURE_CONVERSATION:'true',CODEX_HOME:join(root,'codex-home')},stateDirectory,version:'0.166.0',timeoutMs:8000,cancelGraceMs:400,toolStartupMs:3000};
    if(harness==='claude_code'){const credentialFile=join(root,'provider.key');writeFileSync(credentialFile,'fixture-provider-secret',{mode:0o600});Object.assign(config,{command:resolve('test/fixtures/claude-code.mjs'),version:'2.1.319',model:claudeModel,provider:{baseUrl:'http://127.0.0.1:'+server.address().port,credentialFile}});delete config.args;delete config.env;delete config.cancelGraceMs;delete config.toolStartupMs;}
    writeFileSync(file,JSON.stringify(config));process.env[name]=file;t.after(()=>{if(prior===undefined)delete process.env[name];else process.env[name]=prior;});
  }
  t.after(async()=>{await manager.recover();await new Promise(r=>{server.close(r);server.closeAllConnections();});store.close();rmSync(root,{recursive:true,force:true});});
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  const modelUrlSuffix = harness === 'codex' ? '/v1/responses' : harness === 'claude_code' ? '/v1/messages' : '/v1';
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+modelUrlSuffix,store.secrets.seal({value:'fixture-model-secret'},'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,enabled,model_id) VALUES('101',1,'m')");
  await roleApi(store,{id:'operator',role:'project_admin',repositories:['101']},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:false,
    roles:[{role_id:'reviewer',harness_ref:{id:harness},permissions:{task_management:'none',conversation_history:'read'},...(budget?{budget_policy_ref:budget}:{})}]});
  const actor=await knowledgeActor(store,'reader','101',['tasks.read','knowledge.read']),caller=(await roleTaskCaller(store,'101','reviewer',{actor,conversation_id:'one-logical-conversation',source_message:'source-1',guard(){}}));
  const conversations=new RoleConversations(store,new TaskCommands(store),manager);let current='original';
  const source={id:'one-logical-conversation',source_message:'source-1',caller,request:'Read the local context',guard(){},fence:()=>current,context:()=>({fixture_mode:'conversation',messages:[{content:'Local context'}]}),query:()=>({messages:[]}),summary:()=>({state:'none'})};
  return {store,requests,started,releaseStall,conversations,source,respond:handler=>{response=handler;},next:async ()=>({...source,source_message:'source-2',caller:(await roleTaskCaller(store,'101','reviewer',{actor,conversation_id:source.id,source_message:'source-2',guard(){}}))}),change:()=>{current='changed';}};
}
for(const harness of ['scripted','pi'])test(`generic conversation uses the configured ${harness} harness without a business task or fake writer`,async t=>{
  const f=await fixture(t,harness),result=await f.conversations.run(f.source);
  assert.equal(result.message,'A source-bound response');assert.equal(copyGet(f.store, 'SELECT count(*) n FROM tasks').n,0);
  const turn=copyGet(f.store, 'SELECT * FROM role_conversation_turns');assert.equal(turn.role_id,'reviewer');assert.equal(turn.state,'completed');
  const instance=copyGet(f.store, 'SELECT * FROM role_instances WHERE conversation_id=?',f.source.id);assert.equal(instance.task_id,null);assert.equal(instance.role,'reviewer');
  const request=copyGet(f.store, 'SELECT * FROM model_requests WHERE conversation_id=?',f.source.id);
  // The exchange is in the conversation turn's trajectory file (plain text since #436); the ledger row keeps only refs.
  assert.equal(request.request_snapshot,null);assert.equal(request.response_snapshot,null);assert.ok(request.request_ref&&request.response_ref);
  assert.ok((await modelSnapshot(f.store,request,'request')).includes('Local context'));assert.ok((await modelSnapshot(f.store,request,'response')).includes('A source-bound response'));
  assert.equal((await f.store.pg.sql`SELECT conversation_id FROM trajectory_files WHERE id=${request.request_ref.split(':')[0]}`)[0].conversation_id,f.source.id);
  assert.ok(copyGet(f.store, 'SELECT count(*) n FROM role_conversation_events').n>0);
  assert.ok(f.requests.every(r=>!r.tools.some(t=>['run_command','delegate_role','create_pull_request'].includes(t.function.name))));
  const ledger=copyGet(f.store, 'SELECT * FROM model_requests');assert.equal(ledger.task_id,null);assert.equal(ledger.conversation_id,f.source.id);assert.equal(ledger.role_id,'reviewer');assert.equal(ledger.source_message,'source-1');
  if(harness==='pi'){
    const firstSession=JSON.parse(copyGet(f.store, 'SELECT harness_state FROM role_instances WHERE conversation_id=?',f.source.id).harness_state).sessionId;
    assert.ok(firstSession);await f.conversations.run(await f.next());
    assert.equal(JSON.parse(copyGet(f.store, 'SELECT harness_state FROM role_instances WHERE conversation_id=?',f.source.id).harness_state).sessionId,firstSession);
    assert.ok(copyGet(f.store, 'SELECT count(*) n FROM role_conversation_operations').n>0);
    assert.equal(copyGet(f.store, 'SELECT count(*) n FROM task_tools').n,0);
    assert.ok(!JSON.stringify(copyAll(f.store, 'SELECT request,result FROM role_conversation_operations')).includes('A source-bound response'));
  }
  const before=f.requests.length;assert.equal((await f.conversations.run(f.source)).replayed,true);assert.equal(f.requests.length,before);
  await f.conversations.run(await f.next());assert.equal(copyGet(f.store, 'SELECT id FROM role_instances WHERE conversation_id=?',f.source.id).id,instance.id);
  assert.equal(copyGet(f.store, 'SELECT sequence FROM role_instances WHERE id=?',instance.id).sequence,2);
  f.change();await assert.rejects(f.conversations.run(f.source),{code:'conversation_turn_not_replayable'});
});
for(const harness of ['codex','claude_code'])test(`non-task ${harness} uses its real protocol adapter, persistent role instance and one external request ledger (fixtures)`,async t=>{
  const f=await fixture(t,harness),result=await f.conversations.run(f.source);assert.equal(result.message,'A source-bound response');
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM tasks').n,0);
  const turn=copyGet(f.store, 'SELECT * FROM role_conversation_turns WHERE id=?',result.id);
  assert.equal(turn.harness,harness);
  assert.equal(turn.cli_version,harness==='codex'?'0.166.0':'2.1.319');
  const instance=copyGet(f.store, 'SELECT * FROM role_instances WHERE conversation_id=?',f.source.id);assert.equal(instance.task_id,null);
  const event=copyGet(f.store, "SELECT payload FROM role_conversation_events WHERE type='conversation_run'");
  const context=f.store.secrets.open(event.payload,'conversation-event:'+result.id+':conversation_run').data.run_context;
  assert.equal(context.task_id,null);assert.equal(context.conversation_id,f.source.id);assert.equal(context.execution_context.role_instance_id,instance.id);
  const rows=copyAll(f.store, 'SELECT * FROM model_requests');assert.equal(rows.length,1);assert.equal(rows[0].task_id,null);assert.equal(rows[0].role_id,'reviewer');assert.equal(rows[0].source_message,'source-1');assert.equal(rows[0].cost,null);
  if(harness==='codex'){assert.equal(rows[0].input_tokens,100);assert.equal(rows[0].output_tokens,10);}
  if(harness==='claude_code'){assert.equal(rows[0].input_tokens,9);assert.equal(rows[0].output_tokens,3);assert.equal(f.requests.length,1);}
  const text=JSON.stringify(copyAll(f.store, 'SELECT * FROM role_conversation_events'));assert.ok(!text.includes('PRIVATE_FIXTURE_REASONING'));
  const nativeSession=JSON.parse(instance.harness_state).sessionId;assert.ok(nativeSession);
  await f.conversations.run(await f.next());assert.equal(copyGet(f.store, 'SELECT count(*) n FROM role_instances WHERE conversation_id=?',f.source.id).n,1);
  assert.equal(JSON.parse(copyGet(f.store, 'SELECT harness_state FROM role_instances WHERE id=?',instance.id).harness_state).sessionId,nativeSession);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM model_requests').n,2);
});

// Keep the configured driver's metadata, preparation and real ledger. Control only the order in which
// the adapter emits synchronous notifications and returns its response.
function controlledConversation(f,respond){
  const {store,tasks,manager}=f.conversations;
  return new RoleConversations(store,tasks,manager,id=>({...roleHarness(id),adapter:spec=>()=>respond(spec)}));
}

test('conversation waits for a pending receipt and reconciles usage on the same row',{timeout:45000},async t=>{
  const f=await fixture(t,'codex'),db=f.store.pg;
  const pending=Promise.withResolvers(),emitted=Promise.withResolvers(),release=Promise.withResolvers();
  t.signal.addEventListener('abort',()=>{pending.resolve();release.resolve();},{once:true});
  let sequence=0,finished=false;
  const conversations=controlledConversation(f,async spec=>{
    const n=++sequence,turn={threadId:'thread',turnId:'turn-'+n};
    spec.onHarnessEvent({type:'turn',phase:'started',...turn});
    if(n===2)await pending.promise;
    const usage=spec.onHarnessEvent({type:'usage',source:'codex_app_server',...turn,
      delta:{input_tokens:100,output_tokens:10},thread_total:{input:100*n,output:10*n,total:110*n}});
    spec.onHarnessEvent({type:'turn',phase:'ended',...turn});
    // The callback is synchronous. If a bare write promise escapes, let it finish behind the barrier.
    if(n===2)emitted.resolve(usage);
    return 'A source-bound response';
  });
  await conversations.run(f.source);
  // Hold the second insert inside its transaction while the adapter delivers usage and returns.
  db.onBegin(async sql=>db.beforeCommit(async()=>{
    const [row]=await sql`SELECT id FROM model_requests WHERE source_message='source-2' AND external_key LIKE '%:pending'`;
    if(row){pending.resolve(row.id);await release.promise;}
  },null));
  const running=conversations.run(await f.next()).finally(()=>{finished=true;});
  try{
    await Promise.race([emitted.promise,running.then(()=>assert.fail('completed before usage'))]);
    const [visible]=await db.sql`SELECT count(*)::int AS n FROM model_requests`;
    assert.equal(visible.n,1);
    assert.equal(finished,false);
  }finally{release.resolve();}
  await running;
  const rows=await db.sql`SELECT id,source_message,input_tokens,output_tokens FROM model_requests ORDER BY source_message`;
  assert.equal(rows.length,2);
  assert.equal(rows[1].id,await pending.promise);
  assert.deepEqual(rows.map(r=>[r.source_message,Number(r.input_tokens),Number(r.output_tokens)]),
    [['source-1',100,10],['source-2',100,10]]);
});

test('a rejected external request write fails the conversation instead of completing the turn',async t=>{
  const f=await fixture(t,'codex'),db=f.store.pg,error=new Error('receipt write rejected');
  db.onBegin(async sql=>db.beforeCommit(async()=>{
    if((await sql`SELECT 1 FROM model_requests WHERE external_key LIKE '%:rejected'`).length)throw error;
  },null));
  const conversations=controlledConversation(f,async spec=>{
    spec.onExternalRequest({key:'rejected',model:'external',source:'provider_requests',input_tokens:10,output_tokens:1,finished:true});
    return 'A source-bound response';
  });
  await assert.rejects(conversations.run(f.source),reason=>reason===error);
  const [turn]=await db.sql`SELECT state FROM role_conversation_turns`;
  assert.equal(turn.state,'failed');
});

test('conversation limits honor configured values beyond the default reply limit and preserve default output',async t=>{
  for(const budget of [undefined,{id:'bounded',max_turns:200,max_output_tokens:16384}]){
    const f=await fixture(t,'scripted',budget);
    f.source.compact={input:{messages:[]},commit(){}};
    let replies=0;
    f.respond(body=>{
      const summary=body.messages[0].content.startsWith('Summarize only'),name=budget&&!summary&&++replies<=25?'read_conversation_summary':'finish';
      return {role:'assistant',content:null,tool_calls:[{id:'response-'+f.requests.length,type:'function',function:{name,arguments:JSON.stringify(name==='finish'?{message:'A source-bound response'}:{})}}]};
    });
    await f.conversations.run(f.source);
    assert.equal(f.requests.length,budget?27:2);
    assert.ok(f.requests.every(body=>body.max_completion_tokens===(budget?16384:32768)));
  }
});

test('a metered one-request budget admits its final response and does not admit another billable request',async t=>{
  const f=await fixture(t,'scripted',{id:'metered',max_model_requests:1});
  assert.equal((await f.conversations.run(f.source)).message,'A source-bound response');
  const source=await f.next();
  await assert.rejects(f.conversations.run(source),{code:'role_budget_exhausted'});assert.equal(f.requests.length,1);
});
test('a legacy monetary cap is ignored even when conversation pricing is unknown',async t=>{
  const f=await fixture(t,'scripted',{id:'metered',max_cost:{currency:'USD',amount:1}});
  await f.conversations.run(f.source);assert.equal(f.requests.length,1);
});
test('cumulative wall budget survives a new conversational turn',async t=>{
  const f=await fixture(t,'scripted',{id:'metered',max_wall_seconds:60});await f.conversations.run(f.source);
  await seed(f.store, 'UPDATE role_conversation_turns SET created_at=updated_at-61000');
  await assert.rejects(f.conversations.run(await f.next()),{code:'role_budget_exhausted'});assert.equal(f.requests.length,1);
});
test('main-instance budgets exclude independent task runs while conversation invoices include both',async t=>{
  const f=await fixture(t,'scripted',{id:'metered',max_model_requests:2});await f.conversations.run(f.source);
  await seed(f.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('independent','101','task.request','paused','Independent task','{}')");
  const id=await beginModelRequest(f.store,{id:'independent',repository_id:'101',conversation_id:f.source.id,active_role:'reviewer',source_message:'child-source'},'child-inference',{id:'m',model:'fixture',pricing:null});await finishModelRequest(f.store,id,{prompt_tokens:1,completion_tokens:1},200);
  assert.equal((await f.conversations.run(await f.next())).message,'A source-bound response');
  const role=copyGet(f.store, 'SELECT id FROM role_instances WHERE conversation_id=?',f.source.id);assert.equal((await instanceUsage(f.store,role.id)).model_requests,2);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM model_requests WHERE conversation_id=?',f.source.id).n,3);
});
test('reply replay remains bound to the original principal even if an adapter reuses its content fence',async t=>{
  const f=await fixture(t,'scripted');await f.conversations.run(f.source);
  const actor=await knowledgeActor(f.store,'another-reader','101',['tasks.read','knowledge.read']),caller=(await roleTaskCaller(f.store,'101','reviewer',{actor,conversation_id:f.source.id,source_message:f.source.source_message,guard(){}}));
  await assert.rejects(f.conversations.run({...f.source,caller}),{code:'conversation_source_mismatch'});assert.equal(f.requests.length,1);
});
test('external receipts reconcile unknown Codex turns across recovery and never bill cumulative provider updates twice',async t=>{
  const f=await fixture(t,'scripted'),task={id:'receipt-fixture',kind:'role.conversation',repository_id:'101',conversation_id:f.source.id,active_role:'reviewer',source_message:'source-1'},
    first=externalModelRecorder(f.store,task,'first-run','codex','persistent-instance'),turn={threadId:'thread_with_underscore',turnId:'remote-turn'};
  await first.event({type:'turn',phase:'started',...turn});const pending=copyGet(f.store, 'SELECT * FROM model_requests');assert.equal(pending.input_tokens,null);
  const usage={type:'usage',source:'codex_app_server',...turn,delta:{input_tokens:100,output_tokens:10},thread_total:{input:100,output:10,total:110}};
  await first.event(usage);assert.equal(copyGet(f.store, 'SELECT id FROM model_requests').id,pending.id);
  const recovered=externalModelRecorder(f.store,task,'recovered-run','codex','persistent-instance');await recovered.event(usage);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM model_requests').n,1);
  await recovered.event({...usage,thread_total:{input:200,output:20,total:220}});assert.equal(copyGet(f.store, 'SELECT count(*) n FROM model_requests').n,2);
  const request={key:'provider-receipt',source:'provider_requests',model:'fixture-external',input_tokens:null,output_tokens:null};
  await recovered.request(request);await recovered.request({...request,input_tokens:9,output_tokens:0});await recovered.request({...request,input_tokens:9,output_tokens:3,finished:true});
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM model_requests').n,3);assert.equal(copyGet(f.store, 'SELECT sum(input_tokens) n FROM model_requests').n,209);
  assert.ok(copyAll(f.store, 'SELECT cost FROM model_requests').every(r=>r.cost===null));
});
test('wall budget aborts a blocked model before its first byte',{timeout:40000},async t=>{
  const f=await fixture(t,'scripted',{id:'metered',max_wall_seconds:60},true);
  // Only advance the budget heartbeat; HTTP, cancellation and the database still use their real paths. The real timers
  // come back before the store closes: a LISTEN connection of PostgreSQL holds a real interval that only the real
  // clearInterval ends.
  t.mock.timers.enable({apis:['setInterval']});
  try {
    const work=f.conversations.run(f.source);let settled=false;
    work.finally(()=>{settled=true;}).catch(()=>{});
    await f.started;await seed(f.store, 'UPDATE role_conversation_turns SET created_at=? WHERE state=?',Date.now()-61000,'running');
    t.mock.timers.tick(14999);await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false);
    t.mock.timers.tick(1);
    await assert.rejects(work,{code:'role_budget_exhausted'});assert.equal(f.requests.length,1);
  } finally { t.mock.timers.reset(); }
});

test('running container CLI conversation turns protect their activeCliVersions against prune until finished or interrupted',async t=>{
  const f=await fixture(t,'claude_code',undefined,true);
  const running=f.conversations.run(f.source);
  running.catch(()=>{});
  await f.started;
  assert.deepEqual(await activeCliVersions(f.store,'claude_code'),['2.1.319']);
  assert.deepEqual(await activeCliVersions(f.store,'codex'),[]);

  await interruptRuns(f.store);
  assert.equal(copyGet(f.store, 'SELECT state FROM role_conversation_turns').state,'running','another process may still hold the live lease');
  await f.store.pg.sql`UPDATE role_conversations SET lease_until=0 WHERE id=${f.source.id}`;
  // Let the live owner observe its expired lease and unwind before startup recovery runs; its lease-fenced cleanup
  // leaves the turn running, and waiting avoids its FOR UPDATE OF c lock causing SKIP LOCKED to skip this row.
  f.releaseStall();
  await running.catch(()=>{});
  assert.equal(copyGet(f.store, 'SELECT state FROM role_conversation_turns').state,'running');
  await interruptRuns(f.store);
  const turn=copyGet(f.store, 'SELECT * FROM role_conversation_turns');
  const conv=copyGet(f.store, 'SELECT * FROM role_conversations WHERE id=?',f.source.id);
  assert.equal(turn.state,'interrupted');
  assert.equal(conv.lease,null);
  assert.equal(conv.lease_until,0);
  assert.deepEqual(await activeCliVersions(f.store,'claude_code'),[]);
});

// web_read follows the project computer's internet egress (LocalManager computers have it); a conversation without a
// computer has none, so it never gets the tool, whatever the deployment's reader.
for(const [harness,offered] of [['scripted',false],['pi',true]])test(`a ${harness} conversation ${offered?'offers':'does not offer'} web_read by its computer's egress`,async t=>{
  const prior=process.env.BOT_CRAWL4AI_URL;process.env.BOT_CRAWL4AI_URL='http://127.0.0.1:9';
  t.after(()=>{if(prior===undefined)delete process.env.BOT_CRAWL4AI_URL;else process.env.BOT_CRAWL4AI_URL=prior;});
  const f=await fixture(t,harness);await f.conversations.run(f.source);
  const names=f.requests.at(-1).tools.map(tool=>tool.function.name);
  assert.equal(names.includes('web_read'),offered,names.join(','));
  assert.ok(names.includes('finish'));
});
