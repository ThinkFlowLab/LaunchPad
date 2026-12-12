import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {ModelCatalog,parseCatalog,modelCatalog,modelCapabilities,catalogPricing,modelProtocol,saveModelMetadata} from '../../../../dist/models/catalog.js';

const card=(id,extra={})=>({id,name:id,attachment:true,reasoning:true,limit:{context:1048576,output:393216},modalities:{input:['text','image'],output:['text']},cost:{input:0.15,output:0.6,cache_read:0.003},...extra});
const data=()=>({deepseek:{name:'DeepSeek',api:'https://api.deepseek.com',doc:'https://api-docs.deepseek.com/quick_start',models:{'deepseek-flash':card('deepseek-flash',{canonical_model_id:'deepseek/deepseek-flash'})}},
  anthropic:{name:'Anthropic',doc:'https://docs.anthropic.com/models',models:{'claude-sonnet-4-5':card('claude-sonnet-4-5',{canonical_model_id:'anthropic/claude-sonnet-4-5'})}},
  proxy:{api:'https://proxy.example/v1',models:{'deepseek/deepseek-flash':card('deepseek/deepseek-flash',{canonical_model_id:'deepseek/deepseek-flash',cost:{input:1,output:2}})}}});
const storeFor=async t=>{const store=await openStore(':memory:',Buffer.alloc(32,3));t.after(()=>store.close());await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES('m',NULL,'https://relay.example/v1','deepseek-flash',NULL,1,'now')");return store;};
const install=async(store,payload=data())=>{const catalog=new ModelCatalog(store,async()=>new Response(JSON.stringify(payload)));await catalog.refresh();return catalog;};

test('catalog validation drops malformed entries independently, retains zero prices and skips non-chat models',()=>{
  const input=data();input.deepseek.models.free=card('free',{cost:{input:0,output:0}});
  input.deepseek.models.embedding=card('embedding',{type:'embedding'});
  for(const [i,bad] of [{limit:{context:-1,output:2}},{limit:{context:Infinity,output:2}},{limit:{context:1e15,output:2}},{reasoning:'yes'},{cost:{input:-1,output:1}},{cost:{input:1,output:'1'}},{modalities:{input:'text',output:['text']}},{limit:{context:1}}].entries())input.deepseek.models['bad'+i]=card('bad'+i,bad);
  const parsed=parseCatalog(input);assert.equal(parsed.rejected,8);assert.equal(parsed.skipped,1);assert.equal(parsed.entries.length,4);
  assert.deepEqual(parsed.entries.find(e=>e.model==='free').cost,{input:0,output:0});assert.throws(()=>parseCatalog({}),/catalog_empty/);
});

test('known provider hosts use their prices; unknown relays match official names including prefixes and dot aliases',async t=>{
  const store=await storeFor(t),catalog=await install(store);
  const relay=catalog.match({api_url:'https://relay.example/v1',model_name:'DeepSeek-Flash'});assert.equal(relay.entry.ref,'deepseek/deepseek-flash');
  assert.equal(catalog.match({api_url:'https://proxy.example/v1',model_name:'deepseek-flash'}).entry.cost.input,1);
  assert.equal(catalog.match({api_url:'https://api.anthropic.com/v1',model_name:'claude-sonnet-4.5'}).entry.provider,'anthropic');
  assert.equal(catalog.match({api_url:'https://relay.example/v1',model_name:'anthropic/CLAUDE-SONNET-4.5'}).entry.ref,'anthropic/claude-sonnet-4-5');
  assert.equal(catalog.match({api_url:'https://api.deepseek.com.attacker.example/v1',model_name:'unlisted'}).state,'unmatched');
});

test('failed refresh preserves the prior snapshot, records its error and survives a new catalog instance',async t=>{
  const store=await storeFor(t),catalog=await install(store),previous=catalog.status();
  const offline=new ModelCatalog(store,async()=>{throw new Error('private upstream body must never be persisted');});
  const failed=await offline.refresh();assert.equal(failed.fetched_at,previous.fetched_at);assert.equal(failed.revision,previous.revision);assert.equal(failed.last_error,'catalog_refresh_failed');assert.ok(failed.last_attempt_at);
  assert.equal(new ModelCatalog(store).match({api_url:'https://relay.example/v1',model_name:'deepseek-flash'}).entry.cost.output,0.6);
  const invalid=new ModelCatalog(store,async()=>new Response('{}'));await invalid.refresh();assert.equal(invalid.status().last_error,'catalog_empty');assert.equal(invalid.status().entries,3);
});

test('manual selection, disabling and partial capability overrides keep model identity and can fall back to the catalog',async t=>{
  const store=await storeFor(t);await install(store);
  const model=copyGet(store, "SELECT * FROM models WHERE id='m'");assert.equal(modelCapabilities(store,model).max_output_tokens,393216);assert.equal(catalogPricing(store,model).input_per_million,0.15);
  await saveModelMetadata(store,'m',{capabilities:{reasoning:false,max_output_tokens:12000}});assert.equal(modelCapabilities(store,model).context_window,1048576);assert.equal(modelCapabilities(store,model).reasoning,false);
  await saveModelMetadata(store,'m',{catalog:{mode:'manual',ref:'proxy/deepseek/deepseek-flash'}});assert.equal(catalogPricing(store,model).input_per_million,1);
  await saveModelMetadata(store,'m',{catalog:{mode:'disabled'},capabilities:{}});assert.equal(modelCapabilities(store,model).max_output_tokens,32768);assert.equal(catalogPricing(store,model),null);
  await saveModelMetadata(store,'m',{catalog:{mode:'auto'}});assert.equal(modelCapabilities(store,model).reasoning,true);assert.equal(copyGet(store, "SELECT version FROM models WHERE id='m'").version,1);
  await assert.rejects(() => saveModelMetadata(store,'m',{capabilities:{context_window:1000,max_output_tokens:2000}}),{code:'invalid_model_capabilities'});
  await assert.rejects(() => saveModelMetadata(store,'m',{capabilities:{context_window:-1}}),{code:'invalid_model_capabilities'});
  await assert.rejects(() => saveModelMetadata(store,'m',{catalog:{mode:'manual',ref:'unknown'}}),{code:'model_catalog_entry_not_found'});
});

test('simultaneous refresh requests share one fetch and close waits for cancellation before SQLite closes',async t=>{
  const store=await storeFor(t);let fetches=0,started;
  const begun=new Promise(resolve=>{started=resolve;});
  const catalog=new ModelCatalog(store,async(_url,{signal})=>{fetches++;started();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));});
  const a=catalog.refresh(),b=catalog.refresh();assert.equal(a,b);await begun;await catalog.close();await a;assert.equal(fetches,1);assert.equal(catalog.status().entries,0);
  assert.equal(modelCatalog(store),modelCatalog(store));
});

import {pricingFor,savePricing,validatePricing,beginModelRequest,finishModelRequest} from '../../../../dist/metrics/accounting.js';
test('manual price fields override catalog fields independently, currencies never mix and clearing overrides restores catalog billing',async t=>{
  const store=await storeFor(t);await install(store);
  assert.deepEqual(pricingFor(store,'m'),{currency:'USD',input_per_million:0.15,output_per_million:0.6,cache_per_million:0.003});
  await savePricing(store,'m',validatePricing({currency:'USD',input_per_million:2}));assert.deepEqual(pricingFor(store,'m'),{currency:'USD',input_per_million:2,output_per_million:0.6,cache_per_million:0.003});
  await savePricing(store,'m',validatePricing({currency:'CNY',input_per_million:1}));assert.equal(pricingFor(store,'m'),null);
  await savePricing(store,'m',validatePricing({currency:'CNY',input_per_million:1,output_per_million:2,cache_per_million:0.1}));assert.equal(pricingFor(store,'m').currency,'CNY');
  await savePricing(store,'m',null);assert.equal(pricingFor(store,'m').input_per_million,0.15);
  const request=await beginModelRequest(store,{id:null,service_role_id:'catalog-test'},'request',{id:'m',model:'deepseek-flash',pricing:pricingFor(store,'m')});
  await finishModelRequest(store,request,{prompt_tokens:1000,completion_tokens:500,prompt_tokens_details:{cached_tokens:100}},200);
  const row=copyGet(store, 'SELECT currency,cost FROM model_requests WHERE id=?',request);assert.equal(row.currency,'USD');assert.ok(Math.abs(row.cost-0.0004353)<1e-12);
});

import {harness,setup,account,repository,testPassword} from '../../../fixtures/helpers.mjs';
test('catalog API exposes snapshot health, authorizes refresh and keeps metadata independent of model identity',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const catalog=modelCatalog(h.store);catalog.fetcher=async()=>new Response(JSON.stringify(data()));
  let response=await admin('/api/models/catalog/refresh','POST',{});assert.equal(response.status,201);assert.equal(response.value.catalog.entries,3);
  const shared=(await admin('/api/models','POST',{api_url:'https://relay.example/v1',api_key:testPassword(),model_name:'deepseek-flash'})).value.model;
  assert.equal(shared.capabilities.catalog.entry.ref,'deepseek/deepseek-flash');assert.equal(shared.pricing_source,'catalog');assert.equal(shared.pricing.currency,'USD');
  response=await admin('/api/models/'+shared.id,'PATCH',{version:1,capabilities:{max_output_tokens:12000},pricing:{currency:'USD',input_per_million:2}});
  assert.equal(response.status,200);assert.equal(response.value.model.version,1);assert.equal(response.value.model.capabilities.max_output_tokens,12000);assert.equal(response.value.model.pricing.output_per_million,0.6);
  assert.equal((await admin('/api/models/catalog?q=claude&limit=1')).value.total,1);
  const password=testPassword();await admin('/api/users','POST',{username:'catalog-member',password,repository_ids:['101']});const member=h.client();await member('/api/auth/login','POST',{username:'catalog-member',password});
  assert.equal((await member('/api/models/catalog')).status,200);assert.equal((await member('/api/models/catalog/refresh','POST',{})).status,403);
  // A shared model serves every project (#850): the project administrator sees it but cannot edit it.
  assert.equal((await member('/api/models/'+shared.id,'PATCH',{version:1,capabilities:{reasoning:false}})).status,403);
  const own=(await member('/api/models','POST',{repository_id:'101',api_url:'https://relay.example/v1',api_key:testPassword(),model_name:'anthropic/claude-sonnet-4.5'})).value.model;
  assert.equal((await member('/api/models/'+own.id,'PATCH',{version:1,catalog:{mode:'manual',ref:'deepseek/deepseek-flash'},capabilities:{reasoning:false}})).status,200);
  catalog.fetcher=async()=>{throw new Error('offline');};response=await admin('/api/models/catalog/refresh','POST',{});
  assert.equal(response.value.catalog.last_error,'catalog_refresh_failed');assert.equal(response.value.catalog.entries,3);
  response=await admin('/api/models/'+shared.id,'PATCH',{version:1,pricing:null,capabilities:{}});assert.equal(response.value.model.capabilities.max_output_tokens,393216);assert.equal(response.value.model.pricing.input_per_million,0.15);
});

import {externalModelPricing,recordExternalModelRequest} from '../../../../dist/metrics/accounting.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
test('external harness receipts use official catalog prices without a configured model, then prefer visible manual prices without double counting',async t=>{
  const store=await storeFor(t);await install(store);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");await seed(store, "INSERT INTO repositories VALUES('101','fixture/catalog','o','a')");
  const task={id:null,repository_id:'101'};assert.equal((await externalModelPricing(store,task,'DeepSeek-Flash')).input_per_million,0.15);
  const receipt={key:'receipt',source:'codex_events',model:'deepseek-flash',started_at:new Date().toISOString(),input_tokens:1000,output_tokens:500,cached_input_tokens:100,finished:true};
  const id=await recordExternalModelRequest(store,task,'catalog-run',receipt);await recordExternalModelRequest(store,task,'catalog-run',receipt);
  assert.equal(copyGet(store, 'SELECT count(*) n FROM model_requests').n,1);assert.ok(Math.abs(copyGet(store, 'SELECT cost FROM model_requests WHERE id=?',id).cost-0.0004353)<1e-12);
  await seed(store, "INSERT INTO model_projects VALUES('m','101')");await savePricing(store,'m',{currency:'CNY',input_per_million:1,output_per_million:2,cache_per_million:0.1});
  assert.equal((await externalModelPricing(store,task,'deepseek/deepseek-flash')).currency,'CNY');assert.equal(copyGet(store, 'SELECT currency FROM model_requests WHERE id=?',id).currency,'USD');
  await savePricing(store,'m',null);await saveModelMetadata(store,'m',{catalog:{mode:'disabled'}});assert.equal((await externalModelPricing(store,task,'deepseek-flash')),null);
});

test('an ambiguous relay identity remains unpriced until the administrator chooses a catalog entry',async t=>{
  const store=await storeFor(t),input=data();input.alternate={api:'https://alternate.example',models:{'deepseek-flash':card('deepseek-flash',{canonical_model_id:'alternate/deepseek-flash',cost:{input:1,output:3}})}};
  const catalog=await install(store,input),model=copyGet(store, "SELECT * FROM models WHERE id='m'");
  const match=catalog.match(model);assert.equal(match.state,'ambiguous');assert.deepEqual(match.candidates,['deepseek/deepseek-flash','alternate/deepseek-flash']);assert.equal(catalogPricing(store,model),null);
  await saveModelMetadata(store,'m',{catalog:{mode:'manual',ref:'alternate/deepseek-flash'}});assert.equal(catalogPricing(store,model).input_per_million,1);
});

test('image_input derives from modalities.input rather than attachment, defaults to true when unmatched, handles legacy snapshots and round-trips overrides',async t=>{
  const store=await storeFor(t);
  const payload=data();
  payload.deepseek.models['text-only']=card('text-only',{attachment:true,modalities:{input:['text'],output:['text']}});
  payload.deepseek.models['vision-only']=card('vision-only',{attachment:false,modalities:{input:['text','image'],output:['text']}});
  await install(store,payload);
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES('m-text',NULL,'https://relay.example/v1','text-only',NULL,1,'now')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES('m-vision',NULL,'https://relay.example/v1','vision-only',NULL,1,'now')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES('m-unknown',NULL,'https://relay.example/v1','custom-unlisted',NULL,1,'now')");
  const textModel=copyGet(store, "SELECT * FROM models WHERE id='m-text'");
  const visionModel=copyGet(store, "SELECT * FROM models WHERE id='m-vision'");
  const unknownModel=copyGet(store, "SELECT * FROM models WHERE id='m-unknown'");
  assert.equal(modelCapabilities(store,textModel).image_input,false,'attachment:true without image modality must stay image_input:false');
  assert.equal(modelCapabilities(store,visionModel).image_input,true,'image modality enables image_input even when attachment is false');
  assert.equal(modelCapabilities(store,unknownModel).image_input,true,'unmatched models default to allowing image input');

  // Legacy catalog snapshots stored before image_input existed still derive image_input from modalities.input.
  // The snapshot lives only in PostgreSQL; the catalog view reads it again as after its own refresh.
  const [snapRow]=await store.pg.sql`SELECT data FROM model_catalog_snapshot WHERE id=1`;
  const legacyEntries=JSON.parse(snapRow.data).map(e=>{const {image_input,...restCaps}=e.capabilities;return {...e,capabilities:restCaps};});
  await store.pg.sql`UPDATE model_catalog_snapshot SET revision=revision+1,data=${JSON.stringify(legacyEntries)} WHERE id=1`;
  await modelCatalog(store).reload();
  assert.equal(modelCapabilities(store,textModel).image_input,false);
  assert.equal(modelCapabilities(store,visionModel).image_input,true);

  // Manual override round-trip and untouched field preservation.
  await saveModelMetadata(store,'m-text',{capabilities:{image_input:true}});
  assert.equal(modelCapabilities(store,textModel).image_input,true);
  await saveModelMetadata(store,'m-text',{capabilities:{max_output_tokens:16000}});
  assert.equal(modelCapabilities(store,textModel).image_input,false,'clearing image_input override restores catalog value');
  await saveModelMetadata(store,'m-unknown',{capabilities:{image_input:false}});
  assert.equal(modelCapabilities(store,unknownModel).image_input,false);
  await saveModelMetadata(store,'m-unknown',{capabilities:{}});
  assert.equal(modelCapabilities(store,unknownModel).image_input,true,'clearing override on unmatched model restores default true');
  await assert.rejects(() => saveModelMetadata(store,'m-text',{capabilities:{image_input:'yes'}}),{code:'invalid_model_capabilities'});
});

test('modelProtocol resolves interface_type and auth_header from manual overrides, URL suffixes and catalog providers',async t=>{
  const store=await storeFor(t);await install(store);
  const model=copyGet(store, "SELECT * FROM models WHERE id='m'");
  assert.deepEqual(modelProtocol(store,model),{interface_type:'openai-chat-completions',auth_header:'bearer',source:'catalog',override:{interface_type:null,auth_header:null}});
  assert.equal(modelProtocol(store,{api_url:'https://relay.example/v1',model_name:'claude-sonnet-4-5'}).interface_type,'anthropic-messages');
  assert.equal(modelProtocol(store,{api_url:'https://relay.example/v1/responses',model_name:'custom-model'}).interface_type,'openai-responses');
  assert.equal(modelProtocol(store,{api_url:'https://api.openai.com/v1',model_name:'gpt-5-codex'}).interface_type,'openai-responses');
  await saveModelMetadata(store,'m',{interface_type:'anthropic-messages',auth_header:'bearer'});
  assert.deepEqual(modelProtocol(store,model),{interface_type:'anthropic-messages',auth_header:'bearer',source:'manual',override:{interface_type:'anthropic-messages',auth_header:'bearer'}});
  // A manual interface decides the automatic header: the catalog's Bearer belongs to its Chat Completions entry (#1332).
  await saveModelMetadata(store,'m',{interface_type:'anthropic-messages',auth_header:null});
  assert.deepEqual([modelProtocol(store,model).auth_header,modelProtocol(store,model,{interface_type:null}).auth_header],['x-api-key','bearer']);
  await saveModelMetadata(store,'m',{interface_type:'openai-responses'});assert.equal(modelProtocol(store,model).auth_header,'bearer');
  await saveModelMetadata(store,'m',{interface_type:'auto',auth_header:null});
  assert.equal(modelProtocol(store,model).source,'catalog');
  await assert.rejects(() => saveModelMetadata(store,'m',{interface_type:'unknown-wire'}),{code:'invalid_model_interface'});
  await assert.rejects(() => saveModelMetadata(store,'m',{auth_header:'cookie'}),{code:'invalid_model_auth_header'});
});

test('unmatched models default to 32768 output tokens, infer known reasoning families without faking pricing, and honor overrides and disabled mode', async t => {
  const store = await storeFor(t); await install(store);
  const insert = async (id, name) => {
    await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,NULL,'https://relay.example/v1',?,NULL,1,'now')", id, name);
    return copyGet(store, 'SELECT * FROM models WHERE id=?', id);
  };
  const dsVariant = await insert('m-ds-v4', 'DeepSeek-V4.1-Flash-1017');
  const dsChat = await insert('m-ds-chat', 'deepseek-chat');
  const o3 = await insert('m-o3', 'o3-mini-2025-01-31');
  const qwq = await insert('m-qwq', 'qwq-32b');
  const customThink = await insert('m-think', 'acme/custom-thinking-v2');
  const plain = await insert('m-plain', 'acme/custom-plain-v2');

  const dsCaps = modelCapabilities(store, dsVariant);
  assert.equal(dsCaps.max_output_tokens, 32768);
  assert.equal(dsCaps.reasoning, true);
  assert.equal(dsCaps.catalog.state, 'unmatched');
  assert.equal(catalogPricing(store, dsVariant), null, 'heuristic capability inference must not invent pricing');

  assert.equal(modelCapabilities(store, dsChat).reasoning, false);
  assert.equal(modelCapabilities(store, dsChat).max_output_tokens, 32768);
  assert.equal(modelCapabilities(store, o3).reasoning, true);
  assert.equal(modelCapabilities(store, qwq).reasoning, true);
  assert.equal(modelCapabilities(store, customThink).reasoning, true);
  assert.equal(modelCapabilities(store, plain).reasoning, false);
  assert.equal(modelCapabilities(store, plain).max_output_tokens, 32768);

  // Manual overrides strictly win over default and heuristic inference.
  await saveModelMetadata(store, 'm-ds-v4', { capabilities: { reasoning: false, max_output_tokens: 4096 } });
  assert.equal(modelCapabilities(store, dsVariant).reasoning, false);
  assert.equal(modelCapabilities(store, dsVariant).max_output_tokens, 4096);

  // Disabled catalog mode skips heuristic reasoning inference as well.
  await saveModelMetadata(store, 'm-ds-v4', { catalog: { mode: 'disabled' }, capabilities: {} });
  assert.equal(modelCapabilities(store, dsVariant).reasoning, false);
  assert.equal(modelCapabilities(store, dsVariant).max_output_tokens, 32768);

  // Manually configuring a small context_window without max_output_tokens clamps the default safely.
  await saveModelMetadata(store, 'm-plain', { capabilities: { context_window: 16384 } });
  assert.equal(modelCapabilities(store, plain).context_window, 16384);
  assert.equal(modelCapabilities(store, plain).max_output_tokens, 8192);
  // Explicit max_output_tokens exceeding context_window is still rejected.
  await assert.rejects(() => saveModelMetadata(store, 'm-plain', { capabilities: { context_window: 16384, max_output_tokens: 20000 } }), { code: 'invalid_model_capabilities' });
});
