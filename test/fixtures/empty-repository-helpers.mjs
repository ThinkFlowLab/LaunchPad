import { acceptanceFixture } from './acceptance-fixture.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {rmSync} from 'node:fs';
import {harness,setup,account,repository,pinLegacyTaskConfiguration} from './helpers.mjs';
import {TaskEngine} from '../../dist/agent/engine.js';
import {piRuntime} from '../../dist/agent/pi.js';
import {treeSha} from '../../dist/agent/common.js';
import {captureTaskConfiguration} from '../../dist/tasks/configuration.js';

import { seed } from './store.mjs';
import { copyGet } from './identity-copies.mjs';
export async function emptyRepositoryFixture(t,options={}){
  let branch='empty',generation=1,engine;const comments=[],operations=[],repoLabels=new Map(),commit='a'.repeat(40),tree=options.files?treeSha(options.files):'b'.repeat(40);
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{},path=new URL(req.url,'http://fixture').pathname;
    const send=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    if(await options.github?.(path,send,res,body))return;
    if(path==='/v1/chat/completions'&&body.tools?.some(t=>t.function.name==='submit_retry_decision'))return send({choices:[{message:{role:'assistant',tool_calls:[{id:'retry',type:'function',function:{name:'submit_retry_decision',arguments:JSON.stringify({action:'continue_retry',reason:'Fixture keeps the existing retry scenario running'})}}]}}]});
    if(path==='/user')return send({id:999,login:'fixture-bot'});
    if(path==='/repositories/101')return send({id:101,owner:{id:10},full_name:'fixture/project-101',default_branch:'main'});
    if(path.endsWith('/issues/1'))return send({id:1,number:1,state:'open',title:'First issue',body:'Please review this project.'});
    if(path.endsWith('/git/ref/heads/main'))return branch==='ready'?send({object:{sha:commit}}):send({message:branch==='empty'?'Git Repository is empty.':'Reference conflict'},409);
    if(path.endsWith('/git/refs/heads/main'))return send({message:'Git Repository is empty.'},409);
    if(path.endsWith('/git/commits/'+commit))return send({sha:commit,tree:{sha:tree}});
    if(path.endsWith('/git/trees/'+tree))return send(options.truncated&&req.url.includes('recursive=1')?{sha:tree,tree:[],truncated:true}:{sha:tree,tree:options.files||[],truncated:false});
    if(path.includes('/git/blobs/'))return send(options.blob||{encoding:'base64',content:Buffer.from('unexpected content').toString('base64')});
    if(path.endsWith('/issues/1/comments')){
      if(req.method==='POST'){const value={id:comments.length+1,body:body.body,user:{id:999},html_url:'https://github.invalid/comment/1'};comments.push(value);return send(value,201);}
      return send(comments);
    }
    if(path.endsWith('/issues/1/labels'))return send((body.labels||[]).map(name=>({name})));
    if(path.includes('/issues/1/labels/')&&req.method==='DELETE')return send({},404);
    if(path.endsWith('/labels')){
      if(req.method==='POST'){const name=String(body.name||'');repoLabels.set(name.toLowerCase(),body);return send(body,201);}
      return send([...repoLabels.values()]);
    }
    const labelMatch=/\/labels\/([^/]+)$/.exec(path);
    if(labelMatch&&req.method==='GET'){
      const found=repoLabels.get(decodeURIComponent(labelMatch[1]).toLowerCase());
      return found?send(found,200):send({},404);
    }
    return send({},404);
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  // A failure after this point (for example when no database is available) must not leave this server listening:
  // a listening server keeps the test process alive, so the set waits for its set timeout instead of failing.
  // The engine and the harness are released too when they already exist, and the server is closed in a finally
  // block so it is released even if releasing them throws.
  const closeServer=()=>new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
  let h,ready=false;
  if(t)t.after(async()=>{if(ready)return;try{if(engine)await engine.close().catch(()=>{});if(h)await h.stop().catch(()=>{});}finally{await closeServer();if(h)rmSync(h.directory,{recursive:true,force:true});}});
  const githubUrl='http://127.0.0.1:'+server.address().port;
  const configChunks=new Map(),configs=new Map();
  const isRetryWs=ws=>Boolean(configs.get(ws)?.tools?.some(t=>t.function.name==='submit_retry_decision'));
  const normalizePollResult=(ws,res)=>{
    const r=res?.result;
    if(!r||r.state!=='completed'||!r.result||r.result.submitted!==undefined||typeof r.result.summary!=='string')return res;
    const tools=(configs.get(ws)?.tools??[]).map(t=>t.function.name);
    if(tools.includes('post_review')){
      const raw=r.result;
      return {...res,result:{...r,result:{submitted:true,submission_name:'post_review',submission:{
        summary:raw.summary,
        findings:Array.isArray(raw.findings)?raw.findings:[],
        recommendation:raw.recommendation??(raw.requires_code_change?'request_changes':'comment'),
        ...(raw.conclusion?{conclusion:raw.conclusion}:{}),
        ...(Array.isArray(raw.labels)?{labels:raw.labels}:{}),
        ...(Array.isArray(raw.resolved_comments)?{resolved_comments:raw.resolved_comments}:{}),
        ...(Array.isArray(raw.overlapping_work)?{overlapping_work:raw.overlapping_work}:{}),
      }}}};
    }
    if(tools.includes('submit_report')){
      return {...res,result:{...r,result:{submitted:true,submission_name:'submit_report',submission:{summary:r.result.summary,artifacts:Array.isArray(r.result.artifacts)?r.result.artifacts:[]}}}};
    }
    return res;
  };
  const manager={call:async(method,path,body)=>{
    if(path.endsWith('/execute')){
      const req=body.request,ws=req.workspace_id;
      if(req.type==='workspace_agent_config'){
        const list=configChunks.get(ws)??[];
        if(req.offset===0)list.length=0;
        list.push(Buffer.from(req.base64,'base64'));
        configChunks.set(ws,list);
        if(req.final){try{configs.set(ws,JSON.parse(Buffer.concat(list).toString('utf8')));}catch{}}
      }
      if(isRetryWs(ws)&&['workspace_agent_start','workspace_agent_poll'].includes(req.type)){
        return {ok:true,result:req.type==='workspace_agent_start'?{started:true}:{state:'completed',result:{submitted:true,submission_name:'submit_retry_decision',submission:{action:'continue_retry',reason:'Fixture keeps the existing retry scenario running'}}}};
      }
      operations.push(req.type);
      if(options.execute){const result=await options.execute(req);if(result)return req.type==='workspace_agent_poll'?normalizePollResult(ws,result):result;}
      if(req.type==='workspace_agent_runtime')return {ok:true,result:{...piRuntime}};
      const result=req.type==='workspace_snapshot'?{tree_sha:req.tree_sha}
        :req.type==='workspace_finalize'?{tree_sha:tree,local_sha:commit,files:options.files||[]}
        :req.type==='workspace_agent_start'?{started:true}
        :['workspace_agent_gateway','workspace_agent_config','workspace_context'].includes(req.type)?{written:true}
        :req.type==='workspace_agent_poll'?{state:'completed',result:{summary:'Reviewed the initial commit.',findings:[],requires_code_change:false,issue_requests_code:false,clarification_required:false,implementation_goal:'',request_quote:''}}:{};
      const out={ok:true,result};
      return req.type==='workspace_agent_poll'?normalizePollResult(ws,out):out;
    }
    return {repository_id:'101',state:'ready',generation,desired:'ready',revision:1};
  }};
  h=await harness(undefined,manager,store=>({engine:engine=new TaskEngine(store,manager,githubUrl, undefined, options.evaluate??acceptanceFixture)}));
  const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
  const model=(await admin('/api/models','POST',{repository_id:'101',api_url:options.modelUrl??githubUrl+'/v1',api_key:'fixture-key',model_name:'fixture-model'})).value.model;
  await admin('/api/repositories/101/policy','PATCH',{review_enabled:true,model_id:options.modelConfigured===false?null:model.id});
  await h.hook(a.path,a.secret,'first-issue',{repository:{id:101},action:'opened',issue:{number:1,title:'First issue',body:'Please review this project.'}});
  const taskId=copyGet(h.store, 'SELECT id FROM tasks').id;
  if(options.taskKind){
    // Set up the requested task family before execution, rather than revising an already fixed review configuration.
    await seed(h.store, 'UPDATE tasks SET kind=? WHERE id=?',options.taskKind,taskId);
    if(options.taskKind.startsWith('development.')||options.taskKind==='task.development')await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='101'");
    await seed(h.store, 'DELETE FROM task_execution_configs WHERE task_id=?',taskId);await captureTaskConfiguration(h.store,taskId);
  }
  await pinLegacyTaskConfiguration(h.store, taskId);
  const result={...h,adminBase:h.admin,admin,password,engine,taskId,githubUrl,comments,operations,commit,
    setBranch(value){branch=value;},
    setGeneration(value){generation=value;},
    async run(){await pinLegacyTaskConfiguration(h.store);await engine.tick();await Promise.all(engine.active.values());return copyGet(h.store, 'SELECT * FROM tasks WHERE id=?',taskId);},
    async due(){await seed(h.store, 'UPDATE tasks SET next_run_at=0 WHERE id=?',taskId);},
    async close(){await engine.close();await h.stop();await closeServer();rmSync(h.directory,{recursive:true,force:true});}};
  ready=true;if(t)t.after(()=>result.close());return result;
}
