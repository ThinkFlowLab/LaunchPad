// Each scenario owns a store, Git repository, runner and loopback transports.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import { openStore, seed, seedRoleHead } from './store.mjs';
import {LocalManager} from '../../dist/projects/local-manager.js';
import {GitCache} from '../../dist/agent/git-cache.js';
import {TaskEngine} from '../../dist/agent/engine.js';
import {Workspace} from '../../dist/agent/workspace.js';
import {GitHub} from '../../dist/github/client.js';
import {Redactor} from '../../dist/agent/common.js';
import {TaskRecords} from '../../dist/tasks/service.js';
import {roleInstance} from '../../dist/roles/run.js';
import {authorizeMerge} from '../../dist/tasks/integration.js';
import {setGrant} from '../../dist/tasks/grants.js';
import {traceEvent} from '../../dist/tasks/trace.js';
import {acceptanceFixture} from './acceptance-fixture.mjs';
import {scriptedHarnesses} from './scripted-roles.mjs';
import {randomWorkspaceId} from './helpers.mjs';
import {gitServer} from './git-server.mjs';
import {replyChatCompletion} from './openai-sse.mjs';
import { copyGet } from './identity-copies.mjs';

export const toolCall=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:randomBytes(8).toString('hex'),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const currentTurnMessages=messages=>{for(let i=messages.length-1;i>=0;i--)if(messages[i].role==='user')return messages.slice(i+1);return messages;};
const conversationCalls=messages=>currentTurnMessages(messages).filter(m=>m.role==='assistant').flatMap(m=>m.tool_calls??[]).map(c=>c.function.name);
const conversationResults=messages=>currentTurnMessages(messages).filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}});
export async function fixture(t,mode='clean',options={}){
 const root=mkdtempSync(join(tmpdir(),'bot-integration-engine-')),gitRoot=join(root,'git-root'),gitDir=join(gitRoot,'fixture','project.git'),computer=join(root,'computer'),key=randomBytes(32);
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(gitRoot,'fixture'),{recursive:true});
 const git=(args,input,env={})=>execFileSync('git',['--git-dir='+gitDir,...args],{input,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid',...env},stdio:['pipe','pipe','pipe']}).trim();
 execFileSync('git',['init','--bare',gitDir],{stdio:'ignore'});
 git(['config','http.receivepack','true']);
 const makeTree=(files,base=null)=>{const index=join(root,'index-'+randomBytes(8).toString('hex')),env={GIT_INDEX_FILE:index};if(base)git(['read-tree',base],undefined,env);for(const [path,value] of Object.entries(files)){if(value===null)git(['update-index','--force-remove','--',path],undefined,env);else{const blob=git(['hash-object','-w','--stdin'],value);git(['update-index','--add','--cacheinfo','100644',blob,path],undefined,env);}}return git(['write-tree'],undefined,env);};
 const files={'a.txt':'1','b.txt':'1','calc.cjs':"const fs=require('fs');module.exports=Number(fs.readFileSync('a.txt'))*Number(fs.readFileSync('b.txt'));",'check.cjs':"if(require('./calc.cjs')>2)process.exit(1);"};
 const treeA=makeTree(files),base=git(['commit-tree',treeA], 'base\n');git(['update-ref','refs/heads/main',base]);
 const gitSrv=await gitServer(t,gitRoot,'fixture-token-for-GitHub');
 const gitCache=new GitCache(join(root,'git-cache'));
 let main=base,pr=null,puts=0,restBranchWrites=0,modelCalls=0,qaCalls=0,factsWait=null,factsEntered=false,staleBase=false,failedChecks=options.failedChecks??0;
 const reviewCheckRuns=[];let nextCheckRunId=9000;
 const server=createServer(async(req,res)=>{try{
  let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{},url=new URL(req.url,'http://fixture'),p=url.pathname;
  const send=(v,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(v));};
  if(p==='/v1/chat/completions'){
   modelCalls++;let message;
   const called=conversationCalls(body.messages),results=conversationResults(body.messages);
   const customMessage=options.respond?await options.respond(body,{pr,called,results}):undefined;
   if(customMessage!==undefined)message=customMessage;
   else if(body.tools.some(t=>t.function.name==='submit_retry_decision'))message=toolCall('submit_retry_decision',{action:options.retryDecision??'continue_retry',reason:'Read the repeated CI failures; choose the next action'});
   else if(body.tools.some(t=>t.function.name==='delegate_role')){
    if(mode==='qa-return'&&qaCalls>=2)assert.match(JSON.stringify(body.messages),/QA_REPAIR_REQUIRED/,'Manager receives the returned QA finding');
    const latest=results.findLast(r=>r?.result_ref);
    if(!latest)message=toolCall('delegate_role',{role:'dev',purpose:pr?'Repair the retained integrated candidate using current failure/conflict evidence; preserve both features.':'Implement the requested fixture feature, push with push_bot_branch, and open the PR.',refs:['task:t']});
    else message=toolCall('nominate_delivery',{result_ref:latest.result_ref});
   }else if(body.tools.some(t=>['submit_report','submit_delivery'].includes(t.function.name))){
    const submitName=body.tools.some(t=>t.function.name==='submit_report')?'submit_report':'submit_delivery';
    const cmdTool=body.tools.some(t=>t.function.name==='bash')?'bash':'run_command';
    if(mode==='unchanged'){
     message=toolCall(submitName,{summary:'The recovered tree already satisfies the goal',artifacts:[],evidence:[],unknowns:[]});
    }else if(!called.includes(cmdTool)){
     let cmd;
     if(!pr){
      cmd=mode==='qa-return'
       ?"node -e \"const fs=require('fs');fs.writeFileSync('a.txt','2');fs.writeFileSync('regression.cjs','// QA_REPAIR_REQUIRED\\\\nmodule.exports=0;\\\\n');\" && git add -A && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m 'feature a'"
       :"node -e \"require('fs').writeFileSync('a.txt','2');\" && git add -A && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m 'feature a'";
     }else if(mode==='qa-return'){
      cmd="node -e \"require('fs').writeFileSync('regression.cjs','module.exports=1;');\" && git add -A && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m 'fix regression'";
     }else if(mode==='conflict'){
      cmd="node -e \"require('fs').writeFileSync('a.txt','2');\" && git add -A && git -c user.name=Fixture -c user.email=fixture@example.invalid commit --no-verify -m 'resolve conflict'";
     }else if(mode==='semantic'){
      cmd="node -e \"require('fs').writeFileSync('calc.cjs',\\\"const fs=require('fs');module.exports=Math.min(2,Number(fs.readFileSync('a.txt'))*Number(fs.readFileSync('b.txt')));\\\");\" && git add -A && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m 'clamp calc'";
     }else{
      cmd="if [ -f .git/MERGE_HEAD ] || ! git diff --cached --quiet; then git -c user.name=Fixture -c user.email=fixture@example.invalid commit --no-verify -m 'integrate latest base'; else git -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -m 'investigate retry'; fi";
     }
     message=toolCall(cmdTool,{command:cmd});
    }else if(!called.includes('push_bot_branch')){
     message=toolCall('push_bot_branch',{force_with_lease:Boolean(pr),summary:pr?'Reconciled combined behavior':'feature a',test_command:'node check.cjs'});
    }else if(!pr&&!called.includes('github_write')){
     const pushed=results.findLast(r=>r?.branch&&r?.remote_sha);
     if(!pushed)throw Error('push_bot_branch failed: '+JSON.stringify(results));
     message=toolCall('github_write',{method:'POST',path:'/pulls',key:'open-pr-fixture',body:{title:'Implement fixture feature',head:pushed.branch,base:pushed.base_branch,body:`feature a (\`${pushed.remote_sha}\`).`}});
    }else{
     message=toolCall(submitName,{summary:pr?'Reconciled combined behavior':'feature a',artifacts:[],evidence:[],unknowns:[]});
    }
   }else throw Error('Unexpected model execution: '+body.tools.map(t=>t.function.name).join(','));
   return replyChatCompletion(res,message,{stream:Boolean(body.stream)});
  }
  if(p==='/user')return send({id:999,login:'fixture-bot'});
  if(p==='/repositories/101')return send({id:101,owner:{id:10},full_name:'fixture/project',default_branch:'main',clone_url:gitSrv.url+'/fixture/project.git'});
  if(p.endsWith('/rules/branches/main')){if(factsWait){factsEntered=true;await factsWait;}return send([]);}
  if(p.endsWith('/branches/main'))return send({protected:false});
  if(p.endsWith('/issues/7'))return send({number:7,state:'open',title:'Implement fixture feature',body:'Keep bounded totals and preserve all features.',labels:[{name:'bot-develop'}],assignees:[]});
  if(p.endsWith('/labels'))return send(req.method==='POST'?(body.labels||[]).map(name=>({name})):[]);
  if(p.endsWith('/comments'))return send(req.method==='POST'?{id:1,html_url:'https://github.invalid/comment',body:body.body,user:{id:999}}:[]);
  if(p.includes('/git/ref/heads/')){const name=decodeURIComponent(p.split('/git/ref/heads/')[1]);try{return send({object:{sha:git(['rev-parse','refs/heads/'+name])}});}catch{return send({},404);}}
  if(p.endsWith('/git/refs')||p.includes('/git/refs/heads/')){
   const ref=body.ref||'refs/heads/'+decodeURIComponent(p.split('/git/refs/heads/')[1]);
   if(req.method==='PATCH'&&body.force===false){try{git(['merge-base','--is-ancestor',git(['rev-parse',ref]),body.sha]);}catch{return send({message:'non fast forward'},422);}}
   git(['update-ref',ref,body.sha]);restBranchWrites++;return send({ref,object:{sha:body.sha}});
  }
  if(p.includes('/git/blobs/'))return send({encoding:'base64',content:Buffer.from(git(['cat-file','blob',p.split('/').at(-1)])).toString('base64')});
  if(p.includes('/git/trees/')){const tree=p.split('/').at(-1);const entries=git(['ls-tree','-rl',tree]).split('\n').filter(Boolean).map(line=>{const [metadata,path]=line.split('\t'),[mode,type,sha,size]=metadata.split(/\s+/);return {path,mode,type,sha,size:Number(size)};});return send({sha:tree,tree:entries,truncated:false});}
  if(p.includes('/git/commits/')){const commit=p.split('/').at(-1);return send({sha:commit,tree:{sha:git(['rev-parse',commit+'^{tree}'])}});}
  const currentPR=()=>({...pr,mergeable:options.mergeable,head:{sha:git(['rev-parse','refs/heads/'+pr.head.ref]),ref:pr.head.ref,repo:{id:101}},base:{ref:'main',sha:staleBase?base:main}});
  if(p.endsWith('/pulls')&&req.method==='POST'){pr={id:1,node_id:'PR_fixture',number:1,state:'open',draft:false,user:{id:999},head:{ref:body.head},title:body.title,body:body.body,html_url:'https://github.invalid/pull/1'};return send(currentPR());}
  if(p.endsWith('/pulls')&&req.method==='GET')return send(pr?[currentPR()]:[]);
  if(p.endsWith('/pulls/1/files')&&req.method==='GET')return send([{filename:'a.txt',status:'modified'}]);
  if(p.endsWith('/pulls/1')){if(req.method==='PATCH')Object.assign(pr,body);return send(currentPR());}
  if(p.endsWith('/check-runs')&&req.method==='POST'){
   if(body.external_id&&reviewCheckRuns.some(run=>run.external_id===body.external_id))return send({message:'already_exists'},422);
   const run={id:nextCheckRunId++,name:body.name,head_sha:body.head_sha,external_id:body.external_id,status:body.status,conclusion:body.conclusion,output:body.output};
   reviewCheckRuns.push(run);return send(run,201);
  }
  const checkRunPatch=/\/check-runs\/(\d+)$/.exec(p);
  if(checkRunPatch&&req.method==='PATCH'){
   const run=reviewCheckRuns.find(item=>item.id===Number(checkRunPatch[1]));if(!run)return send({message:'not_found'},404);
   Object.assign(run,{status:body.status??run.status,conclusion:body.conclusion??run.conclusion,output:body.output??run.output});return send(run);
  }
  if(p.endsWith('/check-runs')&&req.method==='GET'&&url.searchParams.has('check_name'))
   return send({total_count:reviewCheckRuns.length,check_runs:reviewCheckRuns.filter(run=>run.name===url.searchParams.get('check_name'))});
  if(p.endsWith('/check-runs'))return send({check_runs:failedChecks-->0?[{id:99,name:'Install packages',status:'completed',conclusion:'failure'}]:[]});
  if(p.endsWith('/status'))return send({state:'pending',statuses:[]});
  if(p.endsWith('/pulls/1/merge')&&req.method==='PUT'){
   assert.equal(body.sha,currentPR().head.sha);const mergeDir=join(root,'merge-'+randomBytes(6).toString('hex'));git(['worktree','add','--detach',mergeDir,main]);let tree;try{const mergeGit=args=>execFileSync('git',['-C',mergeDir,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();mergeGit(['merge','--no-commit','--no-ff',body.sha]);tree=mergeGit(['write-tree']);}finally{git(['worktree','remove','--force',mergeDir]);}
   main=git(['commit-tree',tree,'-p',main,'-p',body.sha],'merge\n');git(['update-ref','refs/heads/main',main]);pr.merged=true;pr.state='closed';pr.merge_commit_sha=main;puts++;return send({merged:true,sha:main});
  }
  return send({},404);
 }catch(e){res.writeHead(500);res.end(JSON.stringify({message:e.message}));}});server.listen(0,'127.0.0.1');await once(server,'listening');const endpoint='http://127.0.0.1:'+server.address().port;
 // Register the cleanup before the store is opened: when a later step fails (for example when no database is available)
 // this server must not stay listening, or the set waits for its set timeout instead of failing.
 let s;t.after(()=>{if(s)s.close();server.closeAllConnections();server.close();});s=await openStore(join(root,'control.sqlite'),key);
 await seed(s, 'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)','account','fixture','bot_account',null,s.secrets.seal({token:'fixture-token-for-GitHub'},'account:account'),'');await seed(s, "INSERT INTO repositories VALUES('101','fixture/project','10','account')");
 await seed(s, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)','m','101',endpoint+'/v1','fixture',s.secrets.seal({value:'fixture-model-key'},'model:m'),'');
 await seed(s, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
 await seedRoleHead(s, '101', {enabled:true,harnesses:options.harnesses??scriptedHarnesses(),roles:[]});
 const workspaceId=randomWorkspaceId(),input={object_hash:null,base_branch:'main',snapshot_sha:base,snapshot_tree:treeA,source_tree:treeA,request:'Keep bounded totals and preserve all features.',context:{implementation_goal:'Keep bounded totals and preserve all features.'}};
 await seed(s, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,workspace_id,generation,head_sha,created_at) VALUES('t','101','task.request',7,'queued','model','fixture',?,?,1,?,?)",JSON.stringify(input),workspaceId,base,new Date().toISOString());
 const records=new TaskRecords(s);await records.contract('t',{goal:'Keep bounded totals and preserve all features.',scope:['fixture'],criteria:['No feature lost; bounded total'],endpoint:'reviewable_pull_request'});
 await seed(s, "UPDATE tasks SET input=? WHERE id='t'",JSON.stringify({...input,contract:(await records.get('t')).contract}));
 await setGrant(s,copyGet(s, "SELECT * FROM tasks WHERE id='t'"),['pull_request'],'user:operator','Allow PR delivery');
 const manager=new LocalManager('101',computer);await manager.call('PUT','/v1/projects/101');
 const task=copyGet(s, "SELECT * FROM tasks WHERE id='t'"),space=new Workspace(s,manager,task,new Redactor(),async()=>{},()=>{}),gh=new GitHub(s,copyGet(s, "SELECT * FROM repositories WHERE id='101'"),new Redactor(),async()=>{},endpoint);await gh.connect(true);
 const mirror=await gitCache.open('101',{url:gitSrv.url+'/fixture/project.git',token:'fixture-token-for-GitHub',commits:[base],refs:['refs/heads/main']});
 await space.bind(gh,base,mirror,[],'write');
 const instance=await roleInstance(s,task,'dev');
 // Another PR advances main before this task publishes. The old fence rejected even this PR creation.
 const changes=['clean','qa-return'].includes(mode)?{'other.txt':'independent feature'}:mode==='conflict'?{'a.txt':'3'}:{'b.txt':'2'};
 const treeB=makeTree(changes,treeA);main=git(['commit-tree',treeB,'-p',base],'other feature\n');git(['update-ref','refs/heads/main',main]);
 const engine=new TaskEngine(s,manager,endpoint,gitCache,async(...args)=>{qaCalls++;if(options.evaluate)return options.evaluate(qaCalls,...args);if(mode==='qa-return'&&qaCalls===2){const raw=await args[2].call('fixture-conflict-read',{type:'workspace_read',path:'regression.cjs'});assert.match(raw.content,/QA_REPAIR_REQUIRED/);return {outcome:'return',reason:'QA_REPAIR_REQUIRED: regression.cjs contains placeholder defect',gaps:['Fix regression.cjs and validate the existing PR'],residuals:[],core_complete:false,required_evidence_complete:true,acceptable_risk:false};}if(mode==='semantic'&&qaCalls===2){const check=await args[2].call('fixture-semantic-check',{type:'workspace_command',command:'node check.cjs'});if(check.exit_code!==0)return {outcome:'return',reason:'QA detected semantic regression after three-way integration',gaps:['node check.cjs failed on integrated tree'],residuals:[],core_complete:false,required_evidence_complete:true,acceptable_risk:false};}return acceptanceFixture(...args);});t.after(()=>engine.close());
 const branchWrites=()=>restBranchWrites+gitSrv.requests.filter(r=>r.method==='POST'&&r.path.includes('git-receive-pack')).length;
 return {root,s,engine,key,manager,gitCache,cloneUrl:gitSrv.url+'/fixture/project.git',endpoint,space,pauseFacts(){let release;factsWait=new Promise(r=>release=r);return ()=>{factsWait=null;release();};},get factsEntered(){return factsEntered;},set stalePRBase(value){staleBase=value;},dev:instance.id,get main(){return main;},git,counts:()=>({puts,branchWrites:branchWrites(),modelCalls,qaCalls})};
}

// Explicitly requested revalidation remains available; a main advance alone no longer requests it.
export async function revalidate(h,actor,head,method='merge'){
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");await authorizeMerge(h.s,task,actor,head,method);
 const ref=await traceEvent(h.s,'t','version_reference',{purpose:'current_main',commit_sha:h.main,repository_id:'101'});
 const result=await h.engine.api(actor,'POST',new URL('http://local/api/tasks/t/integrate'),{base_ref:ref,reason:'Explicitly verify combined behavior before delivery'});
 return {...result,merged:false};
}
