import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channelFixture, inGroup, envelope, post, until, shareAssistantModel, scriptedModel, finished, managementOutcome } from '../../../fixtures/channel-fixture.mjs';
import { scriptedGroup } from '../../../fixtures/scripted-roles.mjs';
import { roleApi } from '../../../../dist/roles/api.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { HttpError } from '../../../../dist/core/security.js';
import { roleInstance } from '../../../../dist/roles/run.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';

import { seed, pgFault } from '../../../fixtures/store.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelAll, channelGet, channelRun } from '../../../../dist/channels/repo.js';
// A group is served by the service role bound to it (#312); a private chat is the personal management assistant.
const answer=(res,message)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:12,completion_tokens:4}}));};
const respond=(res,name,args)=>answer(res,{role:'assistant',content:null,tool_calls:[{id:'fixture-call',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const say=(res,content)=>answer(res,{role:'assistant',content});
async function fixture(t,participation='mentions'){
  const f=await channelFixture(t),{h}=f;
  await shareAssistantModel(f);
  await roleApi(h.store,{id:f.principal,role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:false,
    roles:[{role_id:'reviewer',permissions:{task_management:'write',delegation:'deny',commands:'deny',conversation_history:'read'}}]});
  const discovery=inGroup('Discover this group','ou_alice');discovery.event.message.mentions=[];await post(h,f.id,discovery);
  const chat=(await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'"));
  const bound=await f.admin('/api/channels/chats/'+chat.id+'/service-binding','PUT',{model_id:f.assistantModel.id,scope:{kind:'repositories',repositories:['101']},participation,enabled:true,expected_revision:0});
  assert.equal(bound.status,200,JSON.stringify(bound.value));
  // The scripted test driver, as the in-process fixture model needs (#1256).
  await scriptedGroup(h.store,chat.id);
  f.modelState.respond=async(body,res)=>say(res,'Recorded local answer');
  return {...f,chat};
}
const complete=(f,receipt)=>until(async ()=>(await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?',receipt.value.operation_id)),r=>r&&['completed','failed'].includes(r.state));
/** A task created by a legacy group employee before the upgrade; such tasks keep notifying their group. */
async function legacyTask(f,request){
  const source=inGroup(request,'ou_bob');source.event.message.mentions=[];const receipt=await post(f.h,f.id,source);
  await f.service.employees.configure(resolvePrincipalActor(f.h.store,f.principal,null,'101'),f.chat.id,{project_id:'101',role_id:'reviewer',capabilities:['tasks.read','tasks.manage_own','knowledge.read'],enabled:true,expected_revision:0});
  const caller=(await f.service.employees.caller(f.chat.id,'101',receipt.value.operation_id));
  return {receipt,source,task:await new TaskCommands(f.h.store).tool(caller,'create_task',{request,criteria:['Return the verified report'],execute:false})};
}

test('a mention-only follow-up reaches the model with the bot group name, verified target and preceding discussion', async t => {
  const f = await fixture(t), question = inGroup(''); question.event.message.mentions = [];
  question.event.message.content = JSON.stringify({ text: '你可以创建 issue 吗？' });
  await complete(f, await post(f.h, f.id, question)); assert.equal(f.requests.length, 0);
  let expectedName = 'LaunchPad-Test';
  f.modelState.respond = async (body, res) => {
    const prompt = JSON.parse(body.messages[1].content), context = prompt.context;
    assert.equal(prompt.request, '@' + expectedName);
    assert.deepEqual(context.bot_identity, { open_id: 'ou_bot', name: expectedName });
    assert.equal(context.current_message.is_direct_mention, true);
    assert.equal(context.current_message.mentions[0].is_self, true);
    assert.ok(context.recent_messages.some(m => m.content === '你可以创建 issue 吗？'));
    assert.match(body.messages[0].content, /a call to you, not an empty message/);
    return say(res, '我看到了你在 @' + expectedName + '，刚才的问题是创建 Issue 的能力。');
  };
  for (const name of ['LaunchPad-Test', '群内新名字']) {
    expectedName = name;
    const call = inGroup(''); call.event.message.content = JSON.stringify({ text: '@_user_1' }); call.event.message.mentions[0].name = name;
    assert.equal((await complete(f, await post(f.h, f.id, call))).state, 'completed');
    const local = (await f.service.ledger.query(f.chat.id, { message_id: call.event.message.message_id })).messages[0];
    assert.equal(local.content, '@' + name); assert.equal(local.mentions[0].is_self, true);
  }
  const peer = inGroup(''); peer.event.message.mentions[0] = { key: '@_user_1', id: { open_id: 'ou_peer' }, name: '群内新名字' };
  await complete(f, await post(f.h, f.id, peer)); assert.equal(f.requests.length, 2);
});

test('ambient participation is set on the binding and can remain quiet without replaying bot or stale messages',async t=>{
  const f=await fixture(t,'questions');
  const quiet=inGroup('Ordinary ambient discussion','ou_bob');quiet.event.message.mentions=[];
  assert.equal((await complete(f,await post(f.h,f.id,quiet))).state,'completed');assert.equal(f.requests.length,0);
  f.modelState.respond=async(body,res)=>say(res,'');
  const question=inGroup('Does anyone need a response?','ou_bob');question.event.message.mentions=[];
  const receipt=await post(f.h,f.id,question);assert.equal((await complete(f,receipt)).state,'completed');assert.equal(f.requests.length,1);
  assert.match(f.requests[0].messages[0].content,/did not mention you/);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_service_turns')).state,'completed');
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_outbox WHERE source_event=?',receipt.value.operation_id)).n,0);
  const bot=inGroup('Would this app create a reply loop?','ou_bob');bot.event.sender.sender_type='app';bot.event.message.mentions=[];
  await complete(f,await post(f.h,f.id,bot));
  const stale=inGroup('An old request?', 'ou_alice');stale.event.message.mentions=[];stale.event.message.create_time=String(Date.now()-3600000);
  await complete(f,await post(f.h,f.id,stale));await post(f.h,f.id,question);assert.equal(f.requests.length,1);
});

test('large local originals remain readable in chunks while prompts, search and compaction retain bounded excerpts',async t=>{
  const f=await fixture(t),now=Date.now(),original='A'.repeat(10000)+'precise-tail-evidence';let fetched=false;
  await f.service.ledger.merge(f.chat,{message_id:'long-evidence',sender_id:'ou_alice',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',content:original,raw_content:JSON.stringify({text:original}),created_at:now-10000,updated_at:now-10000,parent_id:'',root_id:'',thread_id:'',deleted:false},'history');
  f.modelState.respond=async(body,res)=>{
    if(!body.messages.some(m=>m.role==='tool')){
      const input=JSON.parse(body.messages[1].content),local=input.context.recent_messages.find(m=>m.message_id==='long-evidence');
      assert.equal(local.content.length,3000);assert.equal(local.truncated,true);assert.equal(local.resources,undefined);
      return respond(res,'read_conversation_message',{message_id:'long-evidence',offset:8000,limit:8000});
    }
    const chunk=JSON.parse(body.messages.find(m=>m.role==='tool').content);assert.equal(chunk.text,original.slice(8000));assert.equal(chunk.next_offset,null);fetched=true;
    return say(res,'The original tail is available locally.');
  };
  assert.equal((await complete(f,await post(f.h,f.id,inGroup('Read the original tail','ou_bob')))).state,'completed');assert.ok(fetched);
});

test('a recall arriving before the first private message cannot establish a group audience',async t=>{
  const f=await fixture(t),message=envelope('A private fact after the early recall');
  const recall={header:{...message.header,event_id:'first-private-recall',event_type:'im.message.recalled_v1'},event:{chat_id:message.event.message.chat_id,message_id:'recalled-private-first',recall_time:String(Date.now())}};
  await post(f.h,f.id,recall);const receipt=await post(f.h,f.id,message);assert.equal((await complete(f,receipt)).state,'completed');
  const chat=(await channelGet(f.h.store, 'SELECT * FROM channel_chats WHERE chat_id=?',message.event.message.chat_id));assert.equal(chat.chat_type,'p2p');assert.equal(chat.type_verified,1);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_personal_owners WHERE chat_id=?',chat.id)).n,1);
});

test('unbound participants and threads share one logical conversation; quiet messages are available locally and Q&A creates no business task',async t=>{
  const f=await fixture(t),baseline=copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n;
  for(const [person,thread,text] of [['ou_alice','thread-a','Decision: use local green'],['ou_bob','thread-b','Agreed with the first decision']]){
    const msg=inGroup(text,person);msg.event.message.mentions=[];msg.event.message.thread_id=thread;await post(f.h,f.id,msg);
  }
  assert.equal(f.requests.length,0);
  const first=await post(f.h,f.id,inGroup('What did the group decide?','ou_bob'));const state=await complete(f,first);assert.equal(state.state,'completed',state.error);
  await until(async () =>f.wire.sent.find(s=>s.content.zh_cn?.content?.[0]?.[0]?.text==='Recorded local answer'));
  const request=JSON.parse(f.requests.at(-1).messages[1].content);
  assert.equal(request.conversation_id,f.chat.id);assert.ok(JSON.stringify(request.context).includes('use local green'));assert.ok(JSON.stringify(request.context).includes('Agreed with the first decision'));
  const next=inGroup('Continue with that conclusion','ou_alice');next.event.message.thread_id='another-thread';
  assert.equal((await complete(f,await post(f.h,f.id,next))).conversation_id,f.chat.id);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns WHERE chat_id=?',f.chat.id)).n,2);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n,baseline);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_bob'").n,0);
  // A group scoped to one repository bills the role and that project (#849); it never becomes a task.
  assert.ok(copyAll(f.h.store, 'SELECT * FROM model_requests WHERE conversation_id=?',f.chat.id).every(r=>r.task_id===null&&r.repository_id==='101'&&r.service_role_id==='group-assistant'&&r.source_message));
});

test('other bots are recorded without replies and their messages reach the next human mention',async t=>{
  const f=await fixture(t,'all'),baseline=copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n;
  for(const [type,id,content] of [['bot','ou_monitor_bot','Monitor: service latency is 80 ms'],['app','cli_release_bot','Release: deployment is complete']]){
    const event=inGroup(content);
    event.event.sender={sender_type:type,sender_id:type==='app'?{app_id:id}:{open_id:id}};
    const receipt=await post(f.h,f.id,event);assert.equal((await complete(f,receipt)).state,'completed');
    const message=(await f.service.ledger.query(f.chat.id,{message_id:event.event.message.message_id})).messages[0];
    assert.equal(message.sender_type,type);assert.equal(message.sender_id,id);assert.ok(message.content.includes(content));
  }
  // Even an addressed bot message in participation=all is history only: it must not start a bot-to-bot loop.
  assert.equal(f.requests.length,0);assert.equal(f.wire.sent.length,0);
  const receipt=await post(f.h,f.id,inGroup('结合监控和发布机器人消息说明当前情况','ou_bob'));
  assert.equal((await complete(f,receipt)).state,'completed');
  const recent=JSON.parse(f.requests.at(-1).messages[1].content).context.recent_messages;
  assert.ok(recent.some(m=>m.sender_type==='bot'&&m.content.includes('latency is 80 ms')));
  assert.ok(recent.some(m=>m.sender_type==='app'&&m.content.includes('deployment is complete')));
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n,baseline);
});

test('more than 100 local messages retain old source retrieval, expanded cold-start window and zero synchronous :summary blocking; misses never fetch Feishu (#1508)',async t=>{
  const f=await fixture(t),now=Date.now();
  // Seed history as a batch: hundreds of autocommits can starve the fixture's HTTP keep-alive timers.
  await f.h.store.pg.transaction(async()=>{
    for(let i=0;i<145;i++)await f.service.ledger.merge(f.chat,{message_id:'old-'+String(i).padStart(3,'0'),sender_id:i%2?'ou_alice':'ou_bob',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',content:i===0?'Old source: amber deployment':'Local discussion '+i,raw_content:'{}',created_at:now-86400000+i,updated_at:now-86400000+i,parent_id:'',root_id:'',thread_id:'thread-'+i%3,deleted:false},'history');
  });
  let searched=false;
  f.modelState.respond=async(body,res)=>{
    assert.ok(!body.messages[0].content.startsWith('Summarize only'),'group replies must never block on synchronous :summary folding');
    const tools=body.messages.filter(m=>m.role==='tool');
    if(!tools.length)return respond(res,'search_conversation_history',{keyword:'amber deployment',limit:50});
    const source=JSON.parse(tools.at(-1).content);assert.equal(source.messages[0].message_id,'old-000');searched=true;
    return say(res,'Old source old-000 says amber; this is a local record.');
  };
  const receipt=await post(f.h,f.id,inGroup('Find the old deployment discussion','ou_bob'));
  assert.equal((await complete(f,receipt)).state,'completed');assert.ok(searched);
  const firstPrompt=JSON.parse(f.requests[0].messages[1].content);
  assert.equal(firstPrompt.session_mode,'cold_start');
  assert.equal(firstPrompt.context.recent_messages.length,120);
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_chat_summaries')).n,0);
  // The background history worker may fetch concurrently; count only a fetch started by this local query.
  const localSearch = new AsyncLocalStorage();
  let searchFetches = 0;
  f.wire.state.history = () => {
    if (localSearch.getStore()) searchFetches++;
    return Response.json({ code: 0, data: { items: [], has_more: false } });
  };
  const result = await localSearch.run(true, () => f.service.ledger.query(f.chat.id, { keyword: 'definitely-missing' }));
  assert.equal(result.messages.length, 0);
  assert.equal(searchFetches, 0);
});

test('group read_conversation_summary queries structured topic summaries with filters and withholds recalled-dirty shards (#1508)',async t=>{
  const f=await fixture(t),now=Date.now(),fence=(await f.service.serviceBindings.fence(f.chat.id));
  const t1=now-7200_000,t2=now-3600_000;
  await f.service.ledger.merge(f.chat,{message_id:'m-alpha',sender_id:'ou_alice',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',content:'Alpha canary plan',raw_content:'{}',created_at:t1,updated_at:t1,parent_id:'',root_id:'',thread_id:'',deleted:false},'history');
  await f.service.ledger.merge(f.chat,{message_id:'m-beta',sender_id:'ou_bob',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',content:'Beta rollback runbook',raw_content:'{}',created_at:t2,updated_at:t2,parent_id:'',root_id:'',thread_id:'',deleted:false},'history');
  const seal=(id,payload)=>f.h.store.secrets.seal(payload,'channel-topic-summary:'+f.chat.id+':'+id);
  await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('ts-a',?,'w-a',?,'2026-06-01',?,?,'m-alpha','m-alpha',?,?,'m-alpha','m-alpha',1,0,?,?,?),
          ('ts-b',?,'w-b',?,'2026-06-01',?,?,'m-beta','m-beta',?,?,'m-beta','m-beta',1,0,?,?,?)`,
    f.chat.id,fence,t1,t1,t1,t1,now,now,seal('ts-a',{title:'Alpha Canary',summary:'Alice proposed alpha canary rollout.',key_points:['Start at 5%'],decisions:[],open_questions:[],participants:[{id:'ou_alice',tenant:'actor-tenant',name:'Alice'}],message_ids:['m-alpha']}),
    f.chat.id,fence,t2,t2,t2,t2,now,now,seal('ts-b',{title:'Beta Rollback',summary:'Bob documented beta rollback steps.',key_points:['Check alerts'],decisions:['Keep standby'],open_questions:[],participants:[{id:'ou_bob',tenant:'actor-tenant',name:'Bob'}],message_ids:['m-beta']}));
  let queried;
  f.modelState.respond=async(body,res)=>{
    const tools=body.messages.filter(m=>m.role==='tool');
    if(!tools.length)return respond(res,'read_conversation_summary',{keyword:'rollback',participant:'Bob'});
    queried=JSON.parse(tools.at(-1).content);
    return say(res,'已检索到 Beta Rollback 纪要。');
  };
  const receipt=await post(f.h,f.id,inGroup('查一下 Bob 关于 rollback 的讨论纪要','ou_bob'));
  assert.equal((await complete(f,receipt)).state,'completed');
  const cold=JSON.parse(f.requests[0].messages[1].content);
  assert.equal(cold.context.topic_summaries_index.length,2);
  assert.equal(queried.state,'available');
  assert.equal(queried.topics.length,1);
  assert.equal(queried.topics[0].title,'Beta Rollback');
  // Recalling m-alpha marks only w-a dirty ('recalled'), withholding its stale text while keeping w-b intact.
  await f.service.ledger.merge(f.chat,{message_id:'m-alpha',sender_id:'ou_alice',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',content:'',raw_content:'',created_at:t1,updated_at:now+1,parent_id:'',root_id:'',thread_id:'',deleted:true},'live');
  assert.deepEqual({...(await channelGet(f.h.store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='ts-a'"))},{needs_refresh:1,refresh_reason:'recalled'});
  assert.equal((await channelGet(f.h.store, "SELECT needs_refresh FROM channel_topic_summaries WHERE id='ts-b'")).needs_refresh,0);
});

test('disabling the binding while a model is blocked rejects its late reply and no protected output is sent',async t=>{
  const f=await fixture(t);let release,started;const gate=new Promise(r=>{release=r;}),seen=new Promise(r=>{started=r;});
  f.modelState.respond=async(body,res)=>{started();await gate;say(res,'This late reply must be withheld');};
  const receipt=await post(f.h,f.id,inGroup('Start a slow answer','ou_bob'));await seen;
  assert.equal((await f.admin('/api/channels/chats/'+f.chat.id+'/service-binding','PUT',{enabled:false,expected_revision:1})).status,200);
  release();const result=await complete(f,receipt);assert.equal(result.state,'failed');
  assert.ok(!JSON.stringify(f.wire.sent).includes('This late reply must be withheld'));
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_service_turns')).state,'failed');
});

test('one bound private chat stays continuous across projects, threads and dates and does not inherit a group conversation',async t=>{
  const f=await fixture(t);
  const model=(await f.admin('/api/models','POST',{repository_id:'102',model_name:'Private second project',api_url:copyGet(f.h.store, 'SELECT api_url FROM models WHERE id=?',f.model.id).api_url,api_key:'fixture-second-model-key'})).value.model;
  await f.admin('/api/repositories/102/policy','PATCH',{model_id:model.id});
  await roleApi(f.h.store,{id:f.principal,role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/102/roles'),{expected_revision:0,enabled:false,roles:[{role_id:'reviewer'}]});
  const first=await post(f.h,f.id,envelope('/chat /project 101 private-first-fact'));const a=await complete(f,first);assert.equal(a.state,'completed',a.error);
  const second=envelope('/chat /project 102 compare with the previous private fact');second.event.message.thread_id='private-another-thread';
  const b=await complete(f,await post(f.h,f.id,second));assert.equal(b.state,'completed',b.error);assert.equal(a.conversation_id,b.conversation_id);assert.notEqual(a.conversation_id,f.chat.id);
  const prompt=JSON.parse(f.requests.at(-1).messages[1].content);assert.ok(JSON.stringify(prompt.history).includes('private-first-fact'));
  assert.ok(!JSON.stringify(prompt.history).includes('Discover this group'));
  const owner=(await channelGet(f.h.store, 'SELECT * FROM channel_personal_owners'));assert.equal(owner.principal_id,f.principal);
  await seed(f.h.store, "UPDATE external_identities SET status='revoked' WHERE principal_id=? AND provider='feishu'",f.principal);
  const before=f.requests.length,c=await complete(f,await post(f.h,f.id,envelope('Continue privately')));assert.equal(c.state,'failed');assert.equal(f.requests.length,before);
});

test('a legacy group task result is an atomic durable notification, not another execution queue',async t=>{
  const f=await fixture(t),{source,task}=await legacyTask(f,'A report to return here');
  // Notification fixture supplies a terminal result; real engine/QA is covered separately.
  const full=await pgFault(f.h.store,'notification_disk_full','INSERT ON channel_outbox','fixture full',"NEW.idempotency_key LIKE 'task-result:%'");
  await seed(f.h.store, "UPDATE tasks SET status='completed',result=? WHERE id=?",JSON.stringify({summary:'A confirmed report result'}),task.id);
  await f.service.tick();assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,0);
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,0);
  await full();
  await until(async () =>f.wire.sent.find(s=>JSON.stringify(s.content).includes('A confirmed report result')));
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,1);
  await f.h.stop();await f.h.start();await post(f.h,f.id,source);
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,1);
});

test('clearing the originating message prevents a later legacy task result from repopulating cleaned chat history',async t=>{
  const f=await fixture(t),{task}=await legacyTask(f,'A later report');
  const current=(await channelGet(f.h.store, 'SELECT * FROM channel_chats WHERE id=?',f.chat.id));
  await f.service.ledger.cleanup(f.chat.id,Date.now(),current.revision);
  await seed(f.h.store, "UPDATE tasks SET status='completed',result=? WHERE id=?",JSON.stringify({summary:'Erased historical source should not reappear'}),task.id);
  await f.service.tick();await f.service.tick();assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,0);
  assert.ok(!JSON.stringify(f.wire.sent).includes('Erased historical source should not reappear'));
  f.modelState.respond=async(body,res)=>{assert.ok(!JSON.stringify(body.messages).includes('A later report'));say(res,'Only current sources are available.');};
  assert.equal((await complete(f,await post(f.h,f.id,inGroup('Read the old discussion after cleanup','ou_alice')))).state,'completed');
});

test('history sync preserves a sent reply in the timeline and assistant history until the reply is recalled', async t => {
  const f = await fixture(t), reply = 'Reply quoting A mutable source';
  scriptedModel(f, [reply]);
  const input = inGroup('A mutable source', 'ou_bob'), sourceId = input.event.message.message_id;
  assert.equal((await complete(f, await post(f.h, f.id, input))).state, 'completed');
  // The reply and its scope commit together; their copies follow one table after the other.
  const delivered = await until(async () => (await channelGet(f.h.store, `SELECT m.message_id FROM channel_messages m JOIN channel_message_scopes s ON s.chat_id=m.chat_id
    AND s.message_id=m.message_id WHERE m.chat_id=? AND m.sender_type='app'`, f.chat.id)));
  const replyId = delivered.message_id;
  assert.match((await channelGet(f.h.store, 'SELECT project_id FROM channel_message_scopes WHERE message_id=?', replyId)).project_id, /^binding:/);

  const source = (await channelGet(f.h.store, 'SELECT * FROM channel_messages WHERE chat_id=? AND message_id=?', f.chat.id, sourceId));
  const original = f.h.store.secrets.open(source.payload, 'channel-message:' + f.chat.id + ':' + sourceId);
  f.wire.state.history = () => Response.json({ code: 0, data: { has_more: false, items: [{
    message_id: sourceId, msg_type: 'text', create_time: String(source.created_at), update_time: String(source.updated_at + 1),
    body: { content: JSON.stringify({ text: 'Corrected source' }) },
    sender: { id: source.sender_id, tenant_key: source.sender_tenant, sender_type: 'user' },
  }] } });
  const api = '/api/channels/chats/' + f.chat.id;
  assert.ok((await f.admin(api + '/sync', 'POST', { full: true })).status < 300);
  await f.service.historySync.tick();
  await until(async () => (await channelGet(f.h.store, "SELECT 1 FROM channel_messages WHERE chat_id=? AND message_id=? AND source='history'", f.chat.id, sourceId)));

  const hiddenId = 'protected-other-project';
  await f.service.ledger.merge(f.chat, { ...original, message_id: hiddenId, sender_type: 'app', content: 'Unauthorized project secret' }, 'live');
  await seed(f.h.store, 'INSERT INTO channel_message_scopes VALUES(?,?,?,NULL)', f.chat.id, hiddenId, '201');

  const timeline = async () => {
    const result = await f.admin(api + '/timeline');
    assert.equal(result.status, 200);
    return result.value.messages;
  };
  let messages = await timeline();
  assert.equal(messages.find(message => message.message_id === sourceId).content, 'Corrected source');
  assert.equal(messages.find(message => message.message_id === replyId).content, reply);
  assert.equal((await f.admin(api + '/messages?keyword=' + encodeURIComponent(reply))).value.messages[0].message_id, replyId);

  scriptedModel(f, [
    (_results, prompt) => {
      const recent = prompt.context.recent_messages;
      assert.equal(recent.find(message => message.message_id === replyId).content, reply);
      assert.equal(recent.find(message => message.message_id === sourceId).content, 'Corrected source');
      assert.ok(!recent.some(message => message.message_id === hiddenId));
      assert.deepEqual(prompt.source_updates.messages.map(message => [message.message_id, message.change, message.content]),
        [[sourceId, 'edited', 'Corrected source']]);
      return ['search_conversation_history', { keyword: 'A mutable source' }];
    },
    ([search]) => {
      assert.deepEqual(search.messages.map(message => message.message_id), [replyId]);
      return ['read_conversation_message', { message_id: replyId }];
    },
    ([, read]) => {
      assert.equal(read.text, reply);
      return ['read_conversation_message', { message_id: hiddenId }];
    },
    ([, , readHidden]) => {
      assert.equal(readHidden.state, 'not_found_locally');
      return 'The current source and sent reply are both available.';
    },
  ]);
  assert.equal((await complete(f, await post(f.h, f.id, inGroup('Read the conversation again')))).state, 'completed');

  const recalled = await post(f.h, f.id, {
    header: { ...input.header, event_id: 'recall-' + replyId, event_type: 'im.message.recalled_v1' },
    event: { chat_id: f.chat.chat_id, message_id: replyId, recall_time: String(Date.now()) },
  });
  assert.equal(recalled.status, 200);
  messages = await timeline();
  const tombstone = messages.find(message => message.message_id === replyId);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.content, '[消息已撤回]');

  scriptedModel(f, [
    (_results, prompt) => {
      assert.equal(prompt.context.recent_messages.find(message => message.message_id === replyId).content, '[消息已撤回]');
      return ['read_conversation_message', { message_id: replyId }];
    },
    ([read]) => {
      assert.equal(read.deleted, true);
      assert.equal(read.text, '[消息已撤回]');
      return 'The previous reply was recalled.';
    },
  ]);
  assert.equal((await complete(f, await post(f.h, f.id, inGroup('Check the recalled reply')))).state, 'completed');
});

test('cleanup during an in-flight model erases derived content and cannot restore its response snapshots',async t=>{
  const f=await fixture(t);let release,started;const gate=new Promise(r=>{release=r;}),seen=new Promise(r=>{started=r;});
  f.modelState.respond=async(body,res)=>{started();await gate;say(res,'Old erased response');};
  const receipt=await post(f.h,f.id,inGroup('Content that will be erased','ou_bob'));await seen;
  const row=(await channelGet(f.h.store, 'SELECT revision FROM channel_chats WHERE id=?',f.chat.id));await f.service.ledger.cleanup(f.chat.id,Date.now(),row.revision);
  release();assert.equal((await complete(f,receipt)).state,'failed');
  const request=copyGet(f.h.store, 'SELECT * FROM model_requests WHERE conversation_id=?',f.chat.id);
  assert.equal(request.request_snapshot,null);assert.ok(!String(request.response_snapshot).includes('Old erased response'));assert.equal(request.input_tokens,12);
  assert.equal((await channelGet(f.h.store, 'SELECT reply FROM channel_service_turns')).reply,null);
  assert.ok(!JSON.stringify(f.wire.sent).includes('Old erased response'));
});


for (const serviceTask of [false, true]) {
  const drive = async f => { await f.service.tick(); await f.service.drain(); };
  async function resultsFixture(t) {
    const f=await fixture(t),first=await legacyTask(f,'First result');
    const caller=(await f.service.employees.caller(f.chat.id,'101',first.receipt.value.operation_id));
    const second=await new TaskCommands(f.h.store).tool(caller,'create_task',{request:'Second result',criteria:['Return the verified report'],execute:false});
    // Drive delivery ticks explicitly so the retry clock and cursor assertions do not race the service timer.
    clearInterval(f.service.timer);clearInterval(f.service.syncTimer);await until(async () =>!f.service.busy);
    if(serviceTask){
      const binding=(await f.service.serviceBindings.get(f.chat.id));
      for(const task of [first.task,second])await seed(f.h.store, 'INSERT INTO channel_service_tasks VALUES(?,?,?,?,?,?)',task.id,binding.id,f.chat.id,first.receipt.value.operation_id,'fixture-command',Date.now());
      f.modelState.respond=async(body,res)=>{
        const req=String(JSON.parse(body.messages[1].content).request??'');
        const marker=req.includes('FIRST_RESULT_CONTENT')?'FIRST_RESULT_CONTENT':req.includes('SECOND_RESULT_CONTENT')?'SECOND_RESULT_CONTENT':'UNKNOWN';
        return say(res,`任务已完成：${marker}`);
      };
    }
    for(const [task,summary] of [[first.task,'FIRST_RESULT_CONTENT'],[second,'SECOND_RESULT_CONTENT']])
      await seed(f.h.store, "UPDATE tasks SET status='completed',result=? WHERE id=?",JSON.stringify({summary}),task.id);
    return {...f,first:first.task,second};
  }
  test(`result queue retries a transient failure without blocking later results (service=${serviceTask})`,async t=>{
    const f=await resultsFixture(t),authority=f.service.resultAuthority.bind(f.service);let blocked=true;
    f.service.resultAuthority=task=>{if(blocked&&task.id===f.first.id)throw new HttpError(503,'fixture_authority_temporarily_unavailable');return authority(task);};
    await drive(f);
    assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,0);
    assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_task_results WHERE task_id=?',f.first.id)).state,'pending');
    await drive(f);assert.ok(JSON.stringify(f.wire.sent).includes('SECOND_RESULT_CONTENT'));assert.ok(!JSON.stringify(f.wire.sent).includes('FIRST_RESULT_CONTENT'));
    const trace=copyGet(f.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='channel_result_delivery'",f.first.id);
    assert.equal(JSON.parse(trace.data).error_code,'fixture_authority_temporarily_unavailable');assert.equal(JSON.parse(trace.data).channel,f.chat.id);
    blocked=false;(await channelRun(f.h.store, 'UPDATE channel_task_results SET next_attempt=0'));
    await drive(f);await drive(f);
    assert.equal(f.wire.sent.filter(s=>JSON.stringify(s.content).includes('FIRST_RESULT_CONTENT')).length,1);
    assert.equal(f.wire.sent.filter(s=>JSON.stringify(s.content).includes('SECOND_RESULT_CONTENT')).length,1);
    assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,(await channelGet(f.h.store, 'SELECT max(id) n FROM channel_task_results')).n);
  });
  test(`result delivery keeps retrying HTTP failures and preserves the cursor until confirmed (service=${serviceTask})`,async t=>{
    const f=await resultsFixture(t);let failure='rate';
    f.wire.state.sendHandler=(_url,_init,request)=>{
      if(!failure||!request.content.includes('FIRST_RESULT_CONTENT'))return;
      if(failure==='network')throw new TypeError('fixture connection reset before sending');
      return Response.json({code:999,msg:'retry later'},{status:failure==='rate'?429:503});
    };
    await drive(f);await drive(f);if(serviceTask)await drive(f);
    const pending=(await channelGet(f.h.store, "SELECT * FROM channel_outbox WHERE idempotency_key LIKE ? AND state='retry'",serviceTask?'service-task-result:%':'task-result:%'));assert.ok(pending);
    assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,0);
    assert.ok(JSON.stringify(f.wire.sent).includes('SECOND_RESULT_CONTENT'));
    await seed(f.h.store, 'UPDATE channel_outbox SET attempts=9,next_attempt=0 WHERE id=?',pending.id);
    for(const problem of ['server','network']){
      failure=problem;await seed(f.h.store, 'UPDATE channel_outbox SET next_attempt=0 WHERE id=?',pending.id);
      await drive(f);assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_outbox WHERE id=?',pending.id)).state,'retry','result retries survive the ordinary outbox retry cap: '+problem);
    }
    failure='';await seed(f.h.store, 'UPDATE channel_outbox SET next_attempt=0 WHERE id=?',pending.id);
    await drive(f);await drive(f);
    assert.equal(f.wire.sent.filter(s=>JSON.stringify(s.content).includes('FIRST_RESULT_CONTENT')).length,1);
    assert.equal(f.wire.sent.filter(s=>JSON.stringify(s.content).includes('SECOND_RESULT_CONTENT')).length,1);
    assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,(await channelGet(f.h.store, 'SELECT max(id) n FROM channel_task_results')).n);
    const traces=copyAll(f.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='channel_result_delivery'",f.first.id).map(r=>JSON.parse(r.data));
    assert.ok(traces.some(r=>r.phase==='delivery'&&r.state==='retry'&&r.error_code));
  });
  test(`real authority withdrawal records why the result was withheld and advances the cursor (service=${serviceTask})`,async t=>{
    const f=await resultsFixture(t),task=copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?',f.first.id),instance=await roleInstance(f.h.store,task,'reviewer');
    await seed(f.h.store, 'UPDATE role_instances SET source_fence=? WHERE id=?','withdrawn-fixture-fence',instance.id);
    await drive(f);await drive(f);
    assert.ok(!JSON.stringify(f.wire.sent).includes('FIRST_RESULT_CONTENT'));assert.ok(JSON.stringify(f.wire.sent).includes('SECOND_RESULT_CONTENT'));
    assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_task_results WHERE task_id=?',f.first.id)).state,'suppressed');
    const trace=copyAll(f.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='channel_result_delivery'",f.first.id).map(r=>JSON.parse(r.data));
    assert.ok(trace.some(r=>r.error_code==='task_result_authority_changed'&&r.message==='结果未投递：权限已变化'));
    assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,(await channelGet(f.h.store, 'SELECT max(id) n FROM channel_task_results')).n);
  });
}


test('an unavailable result-retry store leaves the event pending and never acknowledges an unsaved card',async t=>{
  const f=await fixture(t),{task}=await legacyTask(f,'A result whose retry record cannot be saved');
  clearInterval(f.service.timer);clearInterval(f.service.syncTimer);await until(async () =>!f.service.busy);
  await seed(f.h.store, "UPDATE tasks SET status='completed',result=? WHERE id=?",JSON.stringify({summary:'UNSAVED_RESULT_CONTENT'}),task.id);
  await f.h.store.pg.sql.unsafe(`CREATE FUNCTION retry_store_full() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture full'; END$$;
    CREATE TRIGGER retry_store_full BEFORE UPDATE ON channel_task_results FOR EACH ROW EXECUTE FUNCTION retry_store_full()`);
  const failures=[];const original=console.error;console.error=(...values)=>failures.push(values);t.after(()=>{console.error=original;});
  await f.service.tick();console.error=original;
  assert.equal((await channelGet(f.h.store, 'SELECT sequence FROM channel_result_cursor')).sequence,0);
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_task_results WHERE task_id=?',task.id)).state,'pending');
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,0);
  assert.equal(failures[0][0],'channel_result_failure_record_failed');assert.equal(failures[0][1].task_id,task.id);
  await f.h.store.pg.sql.unsafe('DROP TRIGGER retry_store_full ON channel_task_results; DROP FUNCTION retry_store_full()');await f.service.tick();await f.service.tick();
  assert.equal(f.wire.sent.filter(s=>JSON.stringify(s.content).includes('UNSAVED_RESULT_CONTENT')).length,1);
});

// Safe shutdown (#1463): a private chat's management turn stops at its next model request; its message waits as submitted,
// and once the pause is lifted the channel continues it under the same restricted actor and replies once.
test('a private-chat turn paused for an update continues and replies once', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await channelFixture(t);
  let begun = false;
  scriptedModel(f, [() => { if (!begun) { begun = true; safeShutdown.begin({ waitMs: 60_000, by: 'test' }); } return ['management_query', { operation: 'get_task', target: { project_id: '101', task_id: 'blocked' }, arguments: {} }]; },
    '任务 blocked 正在等待项目电脑。']);
  const receipt = await post(f.h, f.id, envelope('查询 blocked 任务的进展')), inbox = receipt.value.operation_id;
  await until(async () => managementOutcome(f.h, inbox), outcome => outcome?.message === 'paused');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await managementOutcome(f.h, inbox)).state, 'submitted', 'the message waits while paused');
  assert.ok(!f.wire.sent.some(s => JSON.stringify(s.content).includes('等待项目电脑')), 'nothing is answered while paused');

  safeShutdown.cancel('test');
  const row = await finished(f.h, inbox);
  assert.equal(row.state, 'completed', row.error);
  assert.equal((await managementOutcome(f.h, inbox)).message, 'completed');
  await until(async () => f.wire.sent.find(s => JSON.stringify(s.content).includes('等待项目电脑')));
  assert.equal(f.wire.sent.filter(s => JSON.stringify(s.content).includes('等待项目电脑')).length, 1, 'replied once');
});

// A timer's turn cannot pause and nothing would resume a kept timer message, so a timer sent during a pause still runs (#1463).
test('a timer message sent while paused is not kept: its turn starts and runs to its end', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await channelFixture(t), management = f.service.management;
  scriptedModel(f, ['昨天合入了 3 个 PR。']);
  const actor = resolvePrincipalActor(f.h.store, f.principal, null, undefined, 'api');
  const conversation = String((await management.create(actor, { scope: 'platform' })).conversation.id);
  safeShutdown.begin({ waitMs: 60_000, by: 'test' });
  const sent = await management.send(actor, conversation, { content: '汇总昨天的 PR', source_message: 'schedule:fixture-run' }, { timer: true });
  assert.equal(sent.state, 'pending', 'a timer message is not queued');
  await management.active.get(String(sent.id))?.work;
  assert.equal(copyGet(f.h.store, 'SELECT state FROM management_messages WHERE id=?', sent.id).state, 'completed');
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM management_messages WHERE state IN ('paused','queued')").n, 0);
});

test('stopping a paused private-chat turn releases merged turn inputs instead of stranding them', async t => {
  const { safeShutdown } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await channelFixture(t);
  let releaseTool;
  const toolGate = new Promise(resolve => { releaseTool = resolve; });
  let step = 0;
  f.modelState.respond = async (_body, res) => {
    step++;
    if (step === 1) {
      safeShutdown.begin({ waitMs: 60_000, by: 'test' });
      await toolGate;
      return respond(res, 'management_query', { operation: 'get_task', target: { project_id: '101', task_id: 'blocked' }, arguments: {} });
    }
    return say(res, '已处理释放后的后续私聊消息。');
  };

  const first = await post(f.h, f.id, envelope('先查一下 blocked 任务'));
  const firstInbox = first.value.operation_id;
  await until(async () => step === 1 && (await managementOutcome(f.h, firstInbox))?.message === 'running');

  // A follow-up arrives while the first turn is running and merges into its channel_turn_inputs.
  const follow = await post(f.h, f.id, envelope('顺便再查一下状态'));
  const followInbox = follow.value.operation_id;
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', followInbox))?.state, s => s === 'merged');

  // Let the first turn pause at its next model request (keeping the merged input while paused).
  releaseTool();
  await until(async () => managementOutcome(f.h, firstInbox), outcome => outcome?.message === 'paused');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', followInbox)).state, 'merged');

  // Stopping the paused turn transitions it to stopped and releases the merged follow-up back to queued.
  const inboxRow = await channelGet(f.h.store, 'SELECT conversation_id, message_id FROM channel_inbox WHERE id=?', firstInbox);
  const actor = resolvePrincipalActor(f.h.store, f.principal, null, undefined, 'web');
  const stopped = await f.service.management.stop(actor, String(inboxRow.conversation_id), String(inboxRow.message_id));
  assert.equal(stopped.state, 'stopped');
  assert.equal((await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', followInbox)).state, 'queued');

  // Lifting safe shutdown lets the released follow-up run and complete on its own.
  safeShutdown.cancel('test');
  const followDone = await finished(f.h, followInbox);
  assert.equal(followDone.state, 'completed', followDone.error);
});
