import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';

async function* chunks(value){const bytes=Buffer.from(value);for(let offset=0;offset<bytes.length;offset+=10001)yield bytes.subarray(offset,offset+10001);}

test('immutable result files page UTF-8 without re-running their source and isolate owners',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const files=store.trajectories.results,scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'}),text=('中😀abc\n').repeat(25000);
  const ref=await files.save('role-a',scope,'operation',chunks(text),()=>{});
  assert.equal(ref.bytes,Buffer.byteLength(text));assert.ok(!ref.file.includes('/'));
  let position=0,restored='';
  do{const page=await files.read('role-a',ref.file,position,32767);assert.equal(page.error,undefined);assert.ok(!page.content.includes('\ufffd'));restored+=page.content;position=page.next_position;if(page.eof)break;}while(position<ref.bytes);
  assert.equal(restored,text);assert.equal(position,ref.bytes);
  assert.deepEqual(await files.read('role-b',ref.file),{error:'tool_result_not_found'});
  assert.equal((await files.read('role-a',ref.file,-1)).error,'tool_result_range_invalid');assert.equal((await files.read('role-a',ref.file,1)).error,'tool_result_range_invalid');
  assert.equal((await files.read('role-a',ref.file,0,1)).error,'tool_result_range_invalid');assert.equal((await files.read('role-a',ref.file,ref.bytes)).eof,true);
  assert.equal((await files.save('role-a',scope,'operation',(async function*(){assert.fail('replay must not fetch the source again');})(),()=>{})).file,ref.file);
  await store.trajectories.remove({conversation_id:'chat'});assert.equal((await files.read('role-a',ref.file)).error,'tool_result_not_found');
});

test('a failing removal deletes the rows first, so a leftover file is unreferenced and no row loses its content',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const files=store.trajectories.results,scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'});
  const kept=await files.save('role-a',store.trajectories.scopeOf({id:'turn-2',repository_id:'101',conversation_id:'other'}),'kept',chunks('kept'),()=>{});
  const ref=await files.save('role-a',scope,'removed',chunks('removed'),()=>{});
  const target=files.path(ref.file.slice(7),'role-a');
  // The rows go before the files: making the file step fail leaves no row whose content is missing.
  rmSync(target);mkdirSync(target);writeFileSync(join(target,'leftover'),'x');
  await assert.rejects(files.remove('conversation_id','chat'),/EISDIR/);
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM tool_result_files WHERE conversation_id='chat'`)[0].n,0,'the row is already gone');
  assert.equal(existsSync(target),true,'the leftover file remains for a later sweep');
  assert.equal((await files.read('role-a',ref.file)).error,'tool_result_not_found','no row refers to the removed result');
  for(const row of await store.pg.sql`SELECT file FROM tool_result_files`)assert.equal(existsSync(files.path(row.file,'role-a')),true,'every remaining row still has its content');
  assert.equal((await files.read('role-a',kept.file)).content,'kept');
});

test('revocation while a result streams leaves no readable file or metadata',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  let current=true;const files=store.trajectories.results,scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'});
  await assert.rejects(files.save('role-a',scope,'operation',(async function*(){yield 'first';current=false;yield 'later';})(),()=>{if(!current)throw new Error('revoked');}),/revoked/);
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM tool_result_files`)[0].n,0);
});

import { ResultSession, commandResult, resultOwner } from '../../../../dist/agent/tool-results.js';
import { boundedResult, serviceToolResultInlineBytes } from '../../../../dist/agent/tool-context.js';
import { GROUP_TOOL_RESULT_PASSTHROUGH_TOOLS } from '../../../../dist/channels/service-session.js';
import { isPlatformCallMetadataCall } from '../../../../dist/service-roles/platform-call.js';

for (const running of [false,true]) test(`${running?'background startup snapshots':'command files'} survive context folding, replay without source reads, and retain a bounded head and tail`,async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'});
  let authorized=true,owner='role-a',reads=0;
  const secrets=['sensitive-split-secret'];
  const session=new ResultSession(store,scope,()=>owner,()=>{if(!authorized)throw new Error('revoked');},secrets);
  const text='HEAD\n'+('中😀data\n'.repeat(70000))+'sensitive-split-secret\nERROR_AT_END\n';
  const data=Buffer.from(text),preview={exit_code:running?null:1,running,timed_out:false,truncated:true,output_file:'/private/runner/output',...(running?{log_path:'/runner/live-output'}:{}),head:text.slice(0,300000),tail:text.slice(-300000),output:text};
  const page=async offset=>{reads++;let end=Math.min(offset+65536,data.length);while(end<data.length&&(data[end]&0xc0)===0x80)end--;return {data:data.subarray(offset,end).toString('utf8'),offset:end,size:data.length};};
  const result=await session.execute('run_command',{},()=>commandResult(preview,'op',page));
  assert.equal(result.error,undefined);assert.equal(result.output_file,undefined);assert.equal(result.exit_code,running?null:1);
  if(running){assert.match(result.notice,/startup snapshot/);assert.equal(result.log_path,preview.log_path);}
  const count=reads;
  assert.equal((await session.execute('run_command',{},()=>commandResult(preview,'op',()=>assert.fail('must replay')))).file,result.file);
  const small=await boundedResult(result,8192);assert.equal(small.file,result.file);assert.match(small.tail,/ERROR_AT_END/);assert.match(small.head,/HEAD/);assert.ok(Buffer.byteLength(JSON.stringify(small))<=8192);
  assert.match(small.notice,/read_tool_result/);if(running)assert.match(small.notice,/startup snapshot/);
  let position=0,restored='';
  for(;;){const part=await session.execute('read_tool_result',{file:result.file,position,length:65536},()=>assert.fail('must not execute'));restored+=part.content;if(part.eof)break;position=part.next_position;}
  assert.equal(restored,text.replaceAll(secrets[0],'[REDACTED]'));assert.equal(reads,count);
  owner='role-b';assert.equal((await session.read({file:result.file})).error,'tool_result_not_found');owner='role-a';
  authorized=false;await assert.rejects(session.read({file:result.file}),/revoked/);
});

test('nested own tasks and roles keep their own result owners',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const scope=store.trajectories.scopeOf({id:'turn',conversation_id:'chat'}),host=new ResultSession(store,scope,()=>resultOwner('host'),()=>{}),child=new ResultSession(store,scope,()=>resultOwner('child'),()=>{});
  const value={truncated:true,output_file:'/private',head:'head',tail:'tail'};
  const reference=await host.run(async()=>child.run(async()=>host.run(async()=>
    commandResult(value,'operation',async()=>({data:'complete',offset:8,size:8}))),true));
  assert.equal((await host.read({file:reference.file})).error,'tool_result_not_found');assert.equal((await child.read({file:reference.file})).content,'complete');
});

test('editing and recalling source messages preserves results while authorization is still checked',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  await seed(store, "INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,created_at,last_received_at) VALUES('chat','feishu','app','tenant','chat','group','connector',1,1)");
  await seed(store, "INSERT INTO channel_messages VALUES('chat','old','user','tenant','user','text',1,1,1,'event','','','',0,0,'original')");
  const scope=store.trajectories.scopeOf({id:'turn',conversation_id:'chat'}),session=new ResultSession(store,scope,()=> 'same-conversation',()=>{},[]);
  const save=key=>session.execute('run_command',{},()=>commandResult({truncated:true,output_file:'/runner',head:'h',tail:'t'},key,async()=>({data:'complete',offset:8,size:8})));
  const original=await save('old');
  await seed(store, "INSERT INTO channel_messages VALUES('chat','new','user','tenant','user','text',2,2,2,'event','','','',0,0,'later')");await seed(store, "UPDATE channel_messages SET deleted=1 WHERE message_id='new'");
  assert.equal((await session.read({file:original.file})).content,'complete','a later message was never an input of this result');
  await seed(store, "UPDATE channel_messages SET deleted=1,updated_at=3 WHERE message_id='old'");
  assert.equal((await session.read({file:original.file})).content,'complete');
  const current=await save('new');assert.equal((await session.read({file:current.file})).content,'complete');
});

test('non-command JSON keeps its tail and can be restored after it is cut to a preview',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'});
  const session=new ResultSession(store,scope,()=> 'project-a',()=>{},['secret-with-"quotes']);
  const value={issues:Array.from({length:10000},(_,i)=>({number:i,body:'中😀 secret-with-"quotes'})),last_error:'ERROR_AT_END'};
  assert.deepEqual(await boundedResult({ok:true},20000,session.preserve),{ok:true});
  const large=await boundedResult(value,20000,session.preserve);assert.match(large.tail,/ERROR_AT_END/);assert.equal(large.encoding,'utf-8');assert.ok(large.expires_at);
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM tool_result_files`)[0].n,1);
  let content='',position=0;
  for(;;){const page=await session.read({file:large.file,position,length:32767});content+=page.content;if(page.eof)break;position=page.next_position;}
  assert.deepEqual(JSON.parse(content),JSON.parse(JSON.stringify(value).replaceAll('secret-with-\\"quotes','[REDACTED]')));
});

test('result expiry removes bytes, returns expired and preserves computer ownership across scopes',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const files=store.trajectories.results,scope=store.trajectories.scopeOf({id:'turn',conversation_id:'chat'});
  const ref=await files.saveText('computer-a',scope,'github_read:operation','中😀');
  const otherTurn=new ResultSession(store,store.trajectories.scopeOf({id:'turn-2',conversation_id:'other'}),()=> 'computer-a',()=>{});
  assert.equal((await otherTurn.read({file:ref.file})).content,'中😀');
  assert.equal((await files.read('computer-b',ref.file)).error,'tool_result_not_found');
  await store.pg.sql`UPDATE tool_result_files SET expires_at=${new Date(Date.now()-1)} WHERE file=${ref.file.slice(7)}`;await files.sweep();
  assert.equal(existsSync(files.path(ref.file.slice(7),'computer-a')),false);
  assert.equal((await files.read('computer-a',ref.file)).error,'tool_result_expired');
  assert.equal((await files.read('computer-b',ref.file)).error,'tool_result_not_found');
});

test('a storage failure returns no usable handle',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const session=new ResultSession(store,store.trajectories.scopeOf({id:'turn',conversation_id:'chat'}),()=> 'computer',()=>{});
  store.trajectories.results.saveText=async()=>{throw new Error('disk full');};
  const result=await session.execute('github_read',{},async()=>({body:'x'.repeat(300000)}));
  assert.equal(result.error,'tool_result_storage_failed');assert.equal(result.file,undefined);
});

test('service ResultSession enforces the 8 KiB inline cap while preserving short results, read_tool_result chunks, and self-paginating/skill passthrough tools (#576)', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 1));
  t.after(() => store.close());
  const scope = store.trajectories.scopeOf({ id: 'group-turn', conversation_id: 'chat' });
  const session = new ResultSession(
    store,
    scope,
    () => 'group-computer',
    () => {},
    [],
    () => false,
    {
      inlineBytes: serviceToolResultInlineBytes,
      passthroughTools: GROUP_TOOL_RESULT_PASSTHROUGH_TOOLS,
      shouldPassthrough: isPlatformCallMetadataCall,
    },
  );

  // 1. Ordinary short tool result stays completely whole.
  const shortVal = { repository: 'acme/app', count: 3, items: ['a', 'b', 'c'] };
  const shortOut = await session.execute('github_read', {}, async () => shortVal);
  assert.deepEqual(shortOut, shortVal);

  // 2. Oversized (~33 KiB) tool result automatically spills to tool_result_files and returns a <= 8 KiB preview.
  const bigPayload = {
    repository: 'acme/app',
    items: Array.from({ length: 120 }, (_, i) => ({ number: i + 1, title: `Issue #${i + 1}: ` + 'detail-'.repeat(35) })),
    marker_end: 'TAIL_MARKER_576',
  };
  assert.ok(Buffer.byteLength(JSON.stringify(bigPayload)) > 30 * 1024);
  const spilled = await session.execute('github_read', {}, async () => bigPayload);
  assert.equal(spilled.truncated, true);
  assert.equal(spilled.repository, 'acme/app');
  assert.match(String(spilled.file), /^result:/);
  assert.match(String(spilled.tail), /TAIL_MARKER_576/);
  assert.match(String(spilled.notice), /read_tool_result/);
  assert.ok(Buffer.byteLength(JSON.stringify(spilled)) <= serviceToolResultInlineBytes);

  // 3. read_tool_result reads large chunks (up to 64 KiB) cleanly without re-spilling (both interceptRead=true and false).
  const chunk = await session.execute('read_tool_result', { file: spilled.file, position: 0, length: 65536 }, () => assert.fail('must intercept'), true);
  assert.equal(chunk.truncated, undefined);
  assert.equal(chunk.eof, true);
  assert.deepEqual(JSON.parse(chunk.content), bigPayload);

  const manualChunk = await session.execute('read_tool_result', { file: spilled.file, position: 0, length: 65536 }, () => session.read({ file: spilled.file, position: 0, length: 65536 }), false);
  assert.equal(manualChunk.truncated, undefined);
  assert.deepEqual(JSON.parse(manualChunk.content), bigPayload);

  // 4. Configured passthrough tools (curated skill reads + all bounded self-paginating Chinese/web readers) stay completely whole
  // so next_offset / next_start pagination never silently skips omitted middle text.
  const skillBody = { path: 'automation-rules/SKILL.md', content: '# Skill\n' + 'rule line\n'.repeat(1200) };
  assert.ok(Buffer.byteLength(JSON.stringify(skillBody)) > serviceToolResultInlineBytes);
  assert.deepEqual(await session.execute('read_skill', { path: 'automation-rules/SKILL.md' }, async () => skillBody, false), skillBody);

  const zh4k = '中文段落测试内容'.repeat(500); // 4,000 Chinese chars = 12,000 UTF-8 bytes (> 8 KiB)
  assert.equal(zh4k.length, 4000);
  const zh8k = zh4k + zh4k; // 8,000 Chinese chars = 24,000 UTF-8 bytes
  const pagedCases = [
    ['read_conversation_message', { message_id: 'om_1', content: zh4k, next_offset: 4000, total_characters: 9000 }],
    ['read_message_text', { message_id: 'om_1', text: zh4k, next_offset: 4000, total_characters: 9000 }],
    ['read_message_resource', { resource_id: 'res_1', name: 'log.txt', mime: 'text/plain', text: zh8k, next_offset: 8000, total_characters: 12000 }],
    ['web_read', { title: 'Docs', final_url: 'https://example.com/docs', status: 200, content: 'line of docs text\n'.repeat(850), total_chars: 30000, truncated: true, next_start: 15000 }],
  ];
  for (const [toolName, payload] of pagedCases) {
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) > serviceToolResultInlineBytes, `${toolName} fixture must exceed 8 KiB`);
    const out = await session.execute(toolName, {}, async () => payload, false);
    assert.deepEqual(out, payload, `${toolName} must pass through intact without spilling under the 8 KiB group cap`);
  }

  // 5. platform_call metadata discovery (`list`/`describe`) passes through intact above 8 KiB, while `call` data payloads still spill.
  const largeCatalog = {
    domains: ['query', 'management'],
    endpoints: Array.from({ length: 120 }, (_, i) => ({ endpoint: `query/op_${i}`, domain: 'query', summary: 'x'.repeat(80) })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largeCatalog)) > serviceToolResultInlineBytes);
  assert.deepEqual(await session.execute('platform_call', { action: 'list' }, async () => largeCatalog, false), largeCatalog);
  const largeSchema = { endpoint: 'feishu/subscriptions', arguments_schema: { description: 'schema '.repeat(1600) } };
  assert.ok(Buffer.byteLength(JSON.stringify(largeSchema)) > serviceToolResultInlineBytes);
  assert.deepEqual(await session.execute('platform_call', { action: 'describe', endpoint: 'feishu/subscriptions' }, async () => largeSchema, false), largeSchema);
  const spilledCall = await session.execute('platform_call', { action: 'call', endpoint: 'query/get_effective_config', arguments: {} }, async () => bigPayload, false);
  assert.equal(spilledCall.truncated, true, 'platform_call action=call data payload > 8 KiB must still spill to tool_result_files');
  assert.match(String(spilledCall.file), /^result:/);
});


import { projectResultOwner, assistantResultOwner } from '../../../../dist/agent/tool-results.js';
import { ownerId } from '../../../../dist/service-roles/assistant-computers.js';
test('recent results are bounded, expire and are shared by the same assistant computer across conversations',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const owner=assistantResultOwner(ownerId({kind:'person',tenant:'organization',subject:'user'}));
  const first=new ResultSession(store,store.trajectories.scopeOf({id:'turn-1',conversation_id:'private-chat'}),()=>owner,()=>{});
  for(let i=0;i<15;i++)await first.preserve({content:'result-'+i},'github_read');
  const next=new ResultSession(store,store.trajectories.scopeOf({id:'turn-2',conversation_id:'console-chat'}),()=>owner,()=>{});
  const recent=await next.recent();assert.equal(recent.length,10);assert.ok(Buffer.byteLength(JSON.stringify(recent))<=2048);assert.ok(recent.every(row=>row.tool==='github_read'));
  assert.match((await next.read({file:recent[0].file})).content,/result-/);
  assert.equal((await new ResultSession(store,first.scope,()=>assistantResultOwner(ownerId({kind:'group',tenant:'organization',subject:'group'})),()=>{}).recent()).length,0);
  await store.pg.sql`UPDATE tool_result_files SET expires_at=${new Date(Date.now()-1)}`;assert.deepEqual(await next.recent(),[]);
});

test('result files preserve unregistered token examples and ordinary code across arbitrary chunk boundaries',async t=>{
  const store=await openStore(':memory:',Buffer.alloc(32,1));t.after(()=>store.close());
  const files=store.trajectories.results,scope=store.trajectories.scopeOf({id:'turn',repository_id:'101',conversation_id:'chat'});
  const jwt=['{"alg":"RS256","typ":"JWT"}','{"iss":"fixture-app"}'].map(part=>Buffer.from(part).toString('base64url')).join('.');
  const printed=`ghs_424242_${jwt}.fixture_${'*'.repeat(36)}`,code='const token = callOptions.token;\n';
  const output=('中😀 build line\n').repeat(3000)+'  - Token: '+printed+'\n'+code+('tail 中\n').repeat(3000);
  const expected=output;
  for(const [source,size] of [['tiny',3],['odd',10001]]){
    const pieces=async function*(){const bytes=Buffer.from(output);for(let offset=0;offset<bytes.length;offset+=size)yield bytes.subarray(offset,offset+size);};
    const ref=await files.save('role-a',scope,source,pieces(),()=>{});
    let restored='',position=0;
    do{const page=await files.read('role-a',ref.file,position,65536);restored+=page.content;position=page.next_position;if(page.eof)break;}while(position<ref.bytes);
    assert.equal(restored,expected,source);assert.equal(ref.bytes,Buffer.byteLength(expected));
  }
  const text=JSON.stringify({output:'  - Token: '+printed,content:code}),saved=await files.saveText('role-a',scope,'whole',text);
  assert.deepEqual(JSON.parse((await files.read('role-a',saved.file)).content),{output:'  - Token: '+printed,content:code});
});
