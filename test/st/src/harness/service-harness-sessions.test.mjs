import { copyGet } from '../../../fixtures/identity-copies.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {Workspace} from '../../../../dist/agent/workspace.js';
import {LocalManager} from '../../../../dist/projects/local-manager.js';
import {Redactor} from '../../../../dist/agent/common.js';
import {runAgent} from '../../../../dist/agent/runtime.js';
import {serviceHarnessTurn} from '../../../../dist/harness/service-session.js';
import {EPHEMERAL_SERVICE_HARNESS_STATE,pruneEphemeralServiceHarnessSessions,startServiceHarnessTurn} from '../../../../dist/service-roles/repo.js';
import {serviceRolesApi} from '../../../../dist/service-roles/api.js';
import {serviceRole,serviceRoleModel,managementAssistant,updateServiceRole} from '../../../../dist/service-roles/roles.js';
import {replyChatCompletion} from '../../../fixtures/openai-sse.mjs';

// A service assistant runs only on Pi (#1337).
test('a non-project service assistant uses pi through the shared session driver',{timeout:60000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'bot-service-session-')),s=await openStore(':memory:',randomBytes(32)),manager=new LocalManager('101',root),redactor=new Redactor();
 const model=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);replyChatCompletion(res,{role:'assistant',content:'Service native session completed'},{stream:Boolean(body.stream),usage:{prompt_tokens:20,completion_tokens:20}});});model.listen(0,'127.0.0.1');await once(model,'listening');
 t.after(async()=>{await manager.recover();model.closeAllConnections();await new Promise(r=>model.close(r));s.close();rmSync(root,{recursive:true,force:true});});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m',NULL,?,'fixture',?,'now')",'http://127.0.0.1:'+model.address().port+'/v1',s.secrets.seal({value:'fixture-key'},'model:m'));
 const before=serviceRole(s,managementAssistant);const saved=await updateServiceRole(s,'admin',managementAssistant,{expected_revision:before.revision,harness:'pi',model_id:'m'});assert.equal(saved.harness,'pi');
 const role=serviceRole(s,managementAssistant);await manager.call('PUT','/v1/projects/101');
 const computer={async sessionWorkspace(task,workspaceId,redactor,log){const workspace=new Workspace(s,manager,{...task,repository_id:'101',workspace_id:workspaceId,generation:1},redactor,async()=>{},log,'service_role_operations');await workspace.call('init',{type:'workspace_init'});return workspace;}};
 const spec={store:s,task:{id:randomBytes(24).toString('hex'),kind:'management.agent',repository_id:null,service_role_id:role.id,conversation_id:'service-owner',source_message:'one'},redactor,guard:async()=>{},system:'Answer the service conversation.',prompt:JSON.stringify({fixture_mode:'conversation',request:'Respond with a brief factual answer.'}),model:await serviceRoleModel(s,role.id),tools:[],execute:async()=>({error:'tool_not_allowed'})};
 const answer=await runAgent({...spec,adapter:services=>serviceHarnessTurn(spec,services,role,computer,'owner:one')});
 assert.equal(typeof answer,'string');assert.ok(answer.length>0);
 assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,0,'no fake business project or task was created');
 const firstSession=JSON.parse(copyGet(s, 'SELECT state FROM service_harness_sessions').state).sessionId;assert.ok(firstSession);
 const resumed=await runAgent({...spec,adapter:services=>serviceHarnessTurn(spec,services,role,computer,'owner:one')});
 assert.equal(typeof resumed,'string');assert.ok(resumed.length>0);
 const binding=copyGet(s, 'SELECT id,state FROM service_harness_sessions');assert.equal(JSON.parse(binding.state).sessionId,firstSession);
 const principal={id:'admin',role:'super_admin',repositories:[]};
 const records=await serviceRolesApi(s,principal,'GET',`/api/service-roles/${role.id}/sessions/${binding.id}/events`,{});assert.ok(records.events.length>0);
 await assert.rejects(serviceRolesApi(s,{...principal,role:'member'},'GET',`/api/service-roles/${role.id}/sessions/${binding.id}/events`,{}));
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions').n,1);assert.ok(copyGet(s, 'SELECT count(*) n FROM service_harness_events').n>0);
 const sessionEvent=records.events.find(e=>e.type==='harness_session');
 assert.equal(sessionEvent.data.access.network,true,'assistant computer egress defaults to enabled in service harness sessions');
});

test('serviceHarnessTurn propagates assistant computer egress=false into harnessAccess.network', { timeout: 60000 }, async t => {
 const root=mkdtempSync(join(tmpdir(),'bot-service-session-egress-')),s=await openStore(':memory:',randomBytes(32)),manager=new LocalManager('101',root),redactor=new Redactor();
 const model=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);replyChatCompletion(res,{role:'assistant',content:'Offline answer'},{stream:Boolean(body.stream),usage:{prompt_tokens:10,completion_tokens:10}});});model.listen(0,'127.0.0.1');await once(model,'listening');
 t.after(async()=>{await manager.recover();model.closeAllConnections();await new Promise(r=>model.close(r));s.close();rmSync(root,{recursive:true,force:true});});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m',NULL,?,'fixture',?,'now')",'http://127.0.0.1:'+model.address().port+'/v1',s.secrets.seal({value:'fixture-key'},'model:m'));
 const before=serviceRole(s,managementAssistant);await updateServiceRole(s,'admin',managementAssistant,{expected_revision:before.revision,harness:'pi',model_id:'m'});
 const role=serviceRole(s,managementAssistant);await manager.call('PUT','/v1/projects/101');
 const computer={egress:false,async sessionWorkspace(task,workspaceId,redactor,log){const workspace=new Workspace(s,manager,{...task,repository_id:'101',workspace_id:workspaceId,generation:1},redactor,async()=>{},log,'service_role_operations');await workspace.call('init',{type:'workspace_init'});return workspace;}};
 const spec={store:s,task:{id:randomBytes(24).toString('hex'),kind:'management.agent',repository_id:null,service_role_id:role.id,conversation_id:'service-owner-offline',source_message:'one'},redactor,guard:async()=>{},system:'Answer the service conversation.',prompt:JSON.stringify({fixture_mode:'conversation',request:'Respond offline.'}),model:await serviceRoleModel(s,role.id),tools:[],execute:async()=>({error:'tool_not_allowed'})};
 const answer=await runAgent({...spec,adapter:services=>serviceHarnessTurn(spec,services,role,computer,'owner:offline')});
 assert.equal(typeof answer,'string');assert.ok(answer.length>0);
 const binding=copyGet(s, 'SELECT id FROM service_harness_sessions');
 const principal={id:'admin',role:'super_admin',repositories:[]};
 const records=await serviceRolesApi(s,principal,'GET',`/api/service-roles/${role.id}/sessions/${binding.id}/events`,{});
 const sessionEvent=records.events.find(e=>e.type==='harness_session');
 assert.equal(sessionEvent.data.access.network,false,'disabling assistant computer egress disables harnessAccess.network');
});

test('serviceHarnessTurn ephemeral mode isolates session state and leaves zero DB rows or workspace directories after success and failure (#537)', { timeout: 60000 }, async t => {
 const root=mkdtempSync(join(tmpdir(),'bot-service-session-ephemeral-')),s=await openStore(':memory:',randomBytes(32)),manager=new LocalManager('101',root),redactor=new Redactor();
 let failNext=false;
 const model=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);
  if(failNext){res.writeHead(422,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'ephemeral boom'}}));return;}
  replyChatCompletion(res,{role:'assistant',content:'Ephemeral session completed'},{stream:Boolean(body.stream),usage:{prompt_tokens:15,completion_tokens:10}});
 });
 model.listen(0,'127.0.0.1');await once(model,'listening');
 t.after(async()=>{await manager.recover();model.closeAllConnections();await new Promise(r=>model.close(r));s.close();rmSync(root,{recursive:true,force:true});});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m',NULL,?,'fixture',?,'now')",'http://127.0.0.1:'+model.address().port+'/v1',s.secrets.seal({value:'fixture-key'},'model:m'));
 const before=serviceRole(s,managementAssistant);await updateServiceRole(s,'admin',managementAssistant,{expected_revision:before.revision,harness:'pi',model_id:'m'});
 const role=serviceRole(s,managementAssistant);await manager.call('PUT','/v1/projects/101');
 const createdWorkspaces=[];
 const computer={async sessionWorkspace(task,workspaceId,redactor,log){
  createdWorkspaces.push(workspaceId);
  const workspace=new Workspace(s,manager,{...task,repository_id:'101',workspace_id:workspaceId,generation:1},redactor,async()=>{},log,'service_role_operations');
  await workspace.call('init',{type:'workspace_init'});return workspace;
 }};
 const runtimeModel=await serviceRoleModel(s,role.id);
 const makeSpec=()=>({store:s,task:{id:randomBytes(24).toString('hex'),kind:'management.agent',repository_id:null,service_role_id:role.id,conversation_id:'service-owner-ephemeral',source_message:'msg-'+randomBytes(4).toString('hex')},redactor,guard:async()=>{},system:'Answer briefly.',prompt:'Respond briefly.',model:runtimeModel,tools:[],execute:async()=>({error:'tool_not_allowed'})});

 // 1. Persistent session creates 1 binding row + workspace.
 const persistentSpec=makeSpec();
 const persistentAnswer=await runAgent({...persistentSpec,adapter:services=>serviceHarnessTurn(persistentSpec,services,role,computer,'owner:shared')});
 assert.equal(persistentAnswer,'Ephemeral session completed');
 const persistentRow=copyGet(s, 'SELECT id,state,updated_at FROM service_harness_sessions');
 const persistentStateBefore=JSON.parse(persistentRow.state);
 assert.ok(persistentStateBefore.sessionId);
 const eventsBefore=copyGet(s, 'SELECT count(*) n FROM service_harness_events').n;
 const opsBefore=copyGet(s, 'SELECT count(*) n FROM service_role_operations').n;
 const persistentWsId=createdWorkspaces[0];

 // 2. Ephemeral turn on the SAME scope leaves persistent session untouched and cleans up its DB rows & task dir.
 const ephSpec=makeSpec();
 const ephAnswer=await runAgent({...ephSpec,adapter:services=>serviceHarnessTurn(ephSpec,services,role,computer,'owner:shared',undefined,{ephemeral:true})});
 assert.equal(ephAnswer,'Ephemeral session completed');
 const ephWsId=createdWorkspaces[1];
 assert.notEqual(ephWsId,persistentWsId,'ephemeral turn must use its own isolated workspace id');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions').n,1,'ephemeral session row must be cleaned up');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_events').n,eventsBefore,'ephemeral harness events must be cleaned up');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_role_operations').n,opsBefore,'ephemeral service role operations must be cleaned up');
 const persistentRowAfter=copyGet(s, 'SELECT id,state FROM service_harness_sessions');
 assert.equal(persistentRowAfter.id,persistentRow.id);
 assert.equal(JSON.parse(persistentRowAfter.state).sessionId,persistentStateBefore.sessionId);
 const tasksDir=join(root,'tasks');
 assert.equal(existsSync(join(tasksDir,ephWsId)),false,'ephemeral task directory must be removed after turn');
 assert.equal(existsSync(join(tasksDir,persistentWsId)),true,'persistent task directory must stay intact');

 // 3. Failing ephemeral turn also cleans up DB rows and task directory cleanly.
 failNext=true;
 const failSpec=makeSpec();
 await assert.rejects(runAgent({...failSpec,adapter:services=>serviceHarnessTurn(failSpec,services,role,computer,'owner:shared',undefined,{ephemeral:true})}));
 const failWsId=createdWorkspaces[2];
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions').n,1,'failing ephemeral turn must not leak DB session row');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_events').n,eventsBefore,'failing ephemeral turn must not leak harness events');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_role_operations').n,opsBefore,'failing ephemeral turn must not leak operations');
 assert.equal(existsSync(join(tasksDir,failWsId)),false,'failing ephemeral turn must remove its task directory');
 assert.deepEqual(readdirSync(tasksDir),[persistentWsId]);

 // 4. Crash-orphaned ephemeral rows (state='{"ephemeral":true}') are swept cleanly without touching persistent or recent sessions.
 const staleBinding='a'.repeat(64), recentBinding='b'.repeat(64);
 const staleTurn=`crash-turn:${staleBinding}`, recentTurn=`recent-turn:${recentBinding}`;
 await startServiceHarnessTurn(s,staleBinding,role.id,staleTurn,{ephemeral:true});
 await startServiceHarnessTurn(s,recentBinding,role.id,recentTurn,{ephemeral:true});
 await s.pg.sql`UPDATE service_harness_sessions SET updated_at=${Date.now()-3*3600_000} WHERE id=${staleBinding}`;
 await s.pg.sql`INSERT INTO service_harness_events(session_id,type,payload,created_at) VALUES(${staleBinding},'runtime','{}',${Date.now()})`;
 await s.pg.sql`INSERT INTO service_role_operations(id,turn_id,request,state) VALUES('op-stale',${staleTurn},'{}','done')`;
 await s.pg.sql`INSERT INTO service_harness_events(session_id,type,payload,created_at) VALUES(${recentBinding},'runtime','{}',${Date.now()})`;

 const prunedOld=await pruneEphemeralServiceHarnessSessions(s,{maxAgeMs:2*3600_000});
 assert.equal(prunedOld,1,'age-gated sweep removes only stale ephemeral sessions');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions WHERE id=?',staleBinding).n,0);
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_events WHERE session_id=?',staleBinding).n,0);
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_role_operations WHERE turn_id=?',staleTurn).n,0);
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions WHERE id=?',recentBinding).n,1,'recent ephemeral session stays intact during age-gated sweep');
 assert.equal(copyGet(s, 'SELECT state FROM service_harness_sessions WHERE id=?',recentBinding).state,EPHEMERAL_SERVICE_HARNESS_STATE);

 const prunedStartup=await pruneEphemeralServiceHarnessSessions(s,{maxAgeMs:0});
 assert.equal(prunedStartup,1,'startup sweep removes all leftover ephemeral sessions');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM service_harness_sessions').n,1,'persistent session row stays intact after sweep');
 assert.equal(copyGet(s, 'SELECT id FROM service_harness_sessions').id,persistentRow.id);
});
