import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFixture, boundGroup, repositoryAssistant, credentials, envelope, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { queryTopicSummaries } from '../../../../dist/channels/topic-summaries.js';

import { seed } from '../../../fixtures/store.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';
const say = (res, content) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({choices:[{message:{role:'assistant',content}}],usage:{prompt_tokens:12,completion_tokens:4}})); };
const callTool = (res, name, args = {}) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'call-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}],usage:{prompt_tokens:12,completion_tokens:4}})); };
const inbox = async (f,receipt) => (await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?',receipt.value.operation_id));
const done = (f,receipt) => until(()=>inbox(f,receipt),row=>['completed','failed'].includes(row?.state));
// Create gates before the fixture: t.after hooks run in the order they were added, so a release then runs before the
// fixture's teardown, which would otherwise wait forever for the work a held gate blocks after a failed assertion.
function gate(t) { let release; const wait=new Promise(resolve=>{release=resolve;});t.after(()=>release());return {wait,release}; }
async function fixture(t,personal) {
  const f=await channelFixture(t);
  if(!personal){await repositoryAssistant(f);f.chat=await boundGroup(f);}
  f.send=text=>post(f.h,f.id,personal?envelope(text):inGroup(text));
  return f;
}
async function recall(f,receipt) {
  const event=f.service.turnMessages.event((await inbox(f,receipt)));
  const result=await post(f.h,f.id,{header:{create_time:String(Date.now()*1000),event_id:'recall-'+event.event_id,event_type:'im.message.recalled_v1',token:credentials.verification_token,app_id:event.app_id,tenant_key:event.installation_tenant},
    event:{chat_id:event.chat_id,message_id:event.message_id,recall_time:String(Date.now())}});
  assert.equal(result.status,200,JSON.stringify(result.value));
}

for(const change of ['recall','edit']) {
  test(`private ${change} of history refreshes an active answer without replacing the session`,async t=>{
    const waiting=gate(t),release=gate(t),f=await fixture(t,true);let calls=0;
    const reply='引用 old-source-unique 的早期回答';
    let sourceId;
    f.modelState.respond=async(body,res)=>{
      calls++;
      if(calls===1)return say(res,reply);
      if(calls===2){waiting.release();await release.wait;return say(res,'依赖旧正文的迟到回答');}
      const text=JSON.stringify(body);
      assert.ok(!text.includes('old-source-unique'),text);
      // The context rebuilt for the new attempt still says where its message came from (#1360, #1385).
      const msgSource=JSON.parse(body.messages[1].content).message_source;
      assert.equal(msgSource.kind,'feishu_private_chat');
      assert.equal(msgSource.chat_name,null);
      assert.ok(typeof msgSource.message_id==='string'&&msgSource.message_id.startsWith('om_'));
      assert.ok(!text.includes('依赖旧正文的迟到回答'));
      assert.match(text,change==='recall'?/recalled/:/edited/);
      if(change==='edit')assert.match(text,/new-source-unique/);
      return say(res,'基于当前原文完成');
    };
    const first=await f.send('old-source-unique');assert.equal((await done(f,first)).state,'completed');
    const original=(await inbox(f,first)),event=f.service.turnMessages.event(original),chat=await f.service.ledger.chat(event);
    sourceId=event.message_id;
    await seed(f.h.store, 'INSERT INTO channel_chat_summaries VALUES(?,?,?,?,?,?,?)',chat.id,chat.context_revision,1,event.created_at,event.message_id,JSON.stringify({authorization_fence:null}),f.h.store.secrets.seal({summary:'old-source-unique derived summary'},'channel-summary:'+chat.id));
    const next=await f.send('现在继续');await waiting.wait;
    if(change==='recall')await recall(f,first);
    else await f.service.ledger.accept({...event,content:'new-source-unique',raw_content:JSON.stringify({text:'new-source-unique'}),updated_at:Date.now()+1});
    release.release();assert.equal((await done(f,next)).state,'completed');
    assert.equal(calls,3);
    assert.equal((await inbox(f,next)).conversation_id,original.conversation_id);
    assert.equal((await f.service.ledger.query(chat.id,{message_id:sourceId,keyword:'old-source-unique'})).messages.length,0);
    assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_chat_summaries WHERE chat_id=?',chat.id)).n,0);
    assert.ok(!JSON.stringify(f.wire.sent).includes('依赖旧正文的迟到回答'));
  });

  test(`group ${change} of earlier history steers incremental notice without restarting the turn or wiping unrelated topic shards (#1508)`,async t=>{
    const waiting=gate(t),release=gate(t),f=await fixture(t,false);let calls=0,steeredBody;
    const reply='引用 old-source-unique 的早期回答';
    let sourceId;
    f.modelState.respond=async(body,res)=>{
      calls++;
      if(calls===1)return say(res,reply);
      if(calls===2){waiting.release();await release.wait;return callTool(res,'list_projects',{});}
      steeredBody=body;
      return say(res,'已根据增量变更更新判断');
    };
    const first=await f.send('old-source-unique');assert.equal((await done(f,first)).state,'completed');
    const original=(await inbox(f,first)),event=f.service.turnMessages.event(original),chat=await f.service.ledger.chat(event),fence=(await f.service.serviceBindings.fence(chat.id));
    sourceId=event.message_id;
    await until(async ()=>(await channelGet(f.h.store, "SELECT 1 FROM channel_messages WHERE chat_id=? AND sender_type='app'",chat.id)));
    const seal=(id,title)=>f.h.store.secrets.seal({title,summary:title,key_points:[],decisions:[],open_questions:[],participants:[],message_ids:[sourceId]},'channel-topic-summary:'+chat.id+':'+id);
    await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
      VALUES('w1-shard',?,'w1',?,'2026-06-01',?,?,?,?,?,?,?, ?,1,0,?,?,?),
            ('w2-shard',?,'w2',?,'2026-06-01',1,5,'old-1','old-2',1,5,'old-1','old-2',2,0,?,?,?)`,
      chat.id,fence,event.created_at,event.created_at,sourceId,sourceId,event.created_at,event.created_at,sourceId,sourceId,Date.now(),Date.now(),seal('w1-shard','old-source-unique derived summary'),
      chat.id,fence,Date.now(),Date.now(),seal('w2-shard','unrelated earlier topic'));
    const next=await f.send('现在继续');await waiting.wait;
    if(change==='recall')await recall(f,first);
    else await f.service.ledger.accept({...event,content:'new-source-unique',raw_content:JSON.stringify({text:'new-source-unique'}),updated_at:Date.now()+1});
    release.release();assert.equal((await done(f,next)).state,'completed');
    // Turn did NOT restart: 1 (first turn) + 1 (tool call) + 1 (post-tool final reply with steered notice).
    assert.equal(calls,3);
    const steeredMsg=steeredBody.messages.filter(m=>m.role==='user').at(-1);
    const steered=JSON.parse(steeredMsg.content);
    assert.ok(steered.source_updates_during_turn,'incremental change notice injected at tool boundary');
    const updated=steered.source_updates_during_turn.messages.find(m=>m.message_id===sourceId);
    assert.ok(updated);
    assert.equal(updated.change,change==='recall'?'recalled':'edited');
    assert.equal(updated.content,change==='recall'?'[消息已撤回]':'new-source-unique');
    assert.equal((await f.service.serviceBindings.fence(chat.id)),fence);
    const timeline=await f.admin('/api/channels/chats/'+chat.id+'/timeline');
    assert.equal(timeline.status,200);
    assert.ok(timeline.value.messages.some(message=>message.content===reply));
    assert.equal(timeline.value.messages.find(message=>message.message_id===sourceId).content,change==='recall'?'[消息已撤回]':'new-source-unique');
    assert.equal((await f.service.ledger.query(chat.id,{message_id:sourceId,keyword:'old-source-unique'})).messages.length,0);
    // Only w1-shard is marked dirty; w2-shard stays intact and clean.
    assert.deepEqual({...(await channelGet(f.h.store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='w1-shard'"))},{needs_refresh:1,refresh_reason:change==='recall'?'recalled':'edited'});
    assert.deepEqual({...(await channelGet(f.h.store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='w2-shard'"))},{needs_refresh:0,refresh_reason:null});
    if(change==='recall'){
      const summaryView=(await queryTopicSummaries(f.h.store,chat.id,{},{fence}));
      assert.ok(!JSON.stringify(summaryView).includes('old-source-unique'),'recalled shard text must be withheld until refreshed');
      assert.equal((await queryTopicSummaries(f.h.store,chat.id,{keyword:'old-source-unique'},{fence})).topics.length,0);
    }
  });
}

for(const personal of [false,true]) {
  test(`${personal?'private':'group'} recalling the current question stops only that round`,async t=>{
    const waiting=gate(t),release=gate(t),f=await fixture(t,personal);let calls=0;
    f.modelState.respond=async(_body,res)=>{calls++;if(calls===1){waiting.release();await release.wait;}say(res,calls===1?'不可发送的回答':'后续问题正常回答');};
    const first=await f.send('撤回这一轮的问题');await waiting.wait;
    const original=(await inbox(f,first));await recall(f,first);release.release();
    assert.equal((await done(f,first)).state,'failed');
    const next=await f.send('后续新问题');assert.equal((await done(f,next)).state,'completed');
    if(personal)assert.equal((await inbox(f,next)).conversation_id,original.conversation_id);
    assert.ok(!JSON.stringify(f.wire.sent).includes('不可发送的回答'));
  });
}

for(const change of ['roster','backfill'])test(`an active group turn survives ${change} without changing its authorization fence`,async t=>{
  const waiting=gate(t),release=gate(t),f=await fixture(t,false);let calls=0;
  f.modelState.respond=async(_body,res)=>{calls++;waiting.release();await release.wait;say(res,'本轮正常完成');};
  const receipt=await f.send('正常问题');await waiting.wait;
  const chat=(await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'")),fence=(await f.service.serviceBindings.fence(chat.id));
  if(change==='roster'){
    const header={...envelope().header,event_type:'im.chat.member.user.added_v1'};
    const result=await post(f.h,f.id,{header,event:{chat_id:'oc_group'}});assert.equal(result.status,200);
  }else{
    await f.service.ledger.merge(chat,{message_id:'backfilled',sender_id:'ou_alice',sender_tenant:'actor-tenant',sender_type:'user',message_type:'text',created_at:1,updated_at:1,
      content:'旧历史补读',raw_content:'{}',parent_id:'',root_id:'',thread_id:'',deleted:false},'history');
  }
  release.release();assert.equal((await done(f,receipt)).state,'completed');
  assert.equal(calls,1);assert.equal((await f.service.serviceBindings.fence(chat.id)),fence);
});

test('private source refresh preserves message paging and applies the history budget after edits',async t=>{
  const f=await fixture(t,true),receipts=[];
  const long='私聊普通内容'.repeat(5000)+'UNPAGED_END';let calls=0,inspect=false;
  f.modelState.respond=async(body,res)=>{
    calls++;const context=JSON.parse(body.messages[1].content);
    if(calls===2) {
      assert.match(context.history[0].request.content,/read_message_text/);
      assert.ok(!context.history[0].request.content.includes('UNPAGED_END'));
    }
    if(inspect) {
      assert.ok(context.earlier_rounds_omitted>0);
      assert.ok(Buffer.byteLength(JSON.stringify(context.history))<=96*1024);
      for(const row of context.history) {
        assert.ok(row.request.content.length<14200);
        assert.match(row.request.content,/read_message_text/);
        assert.ok(!row.request.content.includes('UNPAGED_END'));
      }
      for(const message of context.source_updates.messages) {
        assert.equal(message.content.length,3000);assert.equal(message.truncated,true);
        assert.match(message.notice,/read_message_text/);
      }
    }
    say(res,'按需分页读取');
  };
  for(let i=0;i<6;i++){const receipt=await f.send(long);assert.equal((await done(f,receipt)).state,'completed');receipts.push(receipt);}
  for(const receipt of receipts) {
    const event=f.service.turnMessages.event((await inbox(f,receipt)));
    await f.service.ledger.accept({...event,content:'编辑后'+long,raw_content:JSON.stringify({text:'编辑后'+long}),updated_at:Date.now()+1});
  }
  inspect=true;assert.equal((await done(f,await f.send('继续核对编辑后的消息'))).state,'completed');
});
