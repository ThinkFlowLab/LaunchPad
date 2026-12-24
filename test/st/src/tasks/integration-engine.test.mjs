// Real Git + runner + SQLite + engine/publication; GitHub and the repair model are controlled transports.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {LocalManager} from '../../../../dist/projects/local-manager.js';
import {GitCache} from '../../../../dist/agent/git-cache.js';
import {TaskEngine} from '../../../../dist/agent/engine.js';
import {Workspace} from '../../../../dist/agent/workspace.js';
import {GitHub} from '../../../../dist/github/client.js';
import {Redactor} from '../../../../dist/agent/common.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {savedDevelopmentCandidate} from '../../../../dist/tasks/repo/reads.js';
import {roleInstance} from '../../../../dist/roles/run.js';
import {authorizeMerge} from '../../../../dist/tasks/integration.js';
import {setGrant} from '../../../../dist/tasks/grants.js';
import {traceEvent} from '../../../../dist/tasks/trace.js';
import {checkpoint} from '../../../../dist/tasks/checkpoint.js';
import {candidateKey,deliveryCandidate,latestRoleCandidate} from '../../../../dist/roles/schedule.js';
import {acceptanceFixture} from '../../../fixtures/acceptance-fixture.mjs';
import {scriptedHarnesses} from '../../../fixtures/scripted-roles.mjs';
import {randomWorkspaceId} from '../../../fixtures/helpers.mjs';
import {gitServer} from '../../../fixtures/git-server.mjs';
import {replyChatCompletion} from '../../../fixtures/openai-sse.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const toolCall=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:randomBytes(8).toString('hex'),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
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
    if(mode==='unchanged'){
     message=toolCall(submitName,{summary:'The recovered tree already satisfies the goal',artifacts:[],evidence:[],unknowns:[]});
    }else if(!called.includes('run_command')){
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
     message=toolCall('run_command',{command:cmd});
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
 await seedRoleHead(s, '101', {enabled:true,harnesses:scriptedHarnesses(),roles:[]});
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

test('a model-phase restart with a pending integration uses one no_changes source identity',async t=>{
 const h=await fixture(t,'unchanged'),task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),snapshot=await h.space.artifact('before-crash');
 const input={...JSON.parse(task.input),snapshot_sha:h.main,snapshot_tree:snapshot.tree_sha,source_tree:snapshot.tree_sha,integration:{id:'fixture',state:'applied',target_base:h.main}};
 await seed(h.s, "UPDATE tasks SET phase='model',input=? WHERE id='t'",JSON.stringify(input));
 // A checkpoint changes the persisted integration to pending. A process restart retains phase=model.
 await checkpoint(h.s,{...task,input:JSON.stringify(input)},h.space);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input).integration.state,'pending');
 assert.notEqual(task.head_sha,h.main);await h.engine.tick();await Promise.all(h.engine.active.values());
 const result=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(result.status,'completed',JSON.stringify(result));
 const role=await latestRoleCandidate(h.s,'t'),delivery=deliveryCandidate((await new TaskRecords(h.s).get('t')).candidate);
 assert.equal(role.kind,'no_changes');assert.equal(role.source_ref,'commit:'+task.head_sha);
 assert.equal(delivery.source_ref,role.source_ref);assert.equal(candidateKey(delivery),candidateKey(role));
 assert.equal(h.counts().branchWrites,0);assert.equal(h.counts().qaCalls,1);
});
// Explicitly requested revalidation remains available; a main advance alone no longer requests it.
async function revalidate(h,actor,head,method='merge'){
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");await authorizeMerge(h.s,task,actor,head,method);
 const ref=await traceEvent(h.s,'t','version_reference',{purpose:'current_main',commit_sha:h.main,repository_id:'101'});
 const result=await h.engine.api(actor,'POST',new URL('http://local/api/tasks/t/integrate'),{base_ref:ref,reason:'Explicitly verify combined behavior before delivery'});
 return {...result,merged:false};
}

for(const mode of ['clean','conflict','semantic'])test(`full engine ${mode}: stale-base publication, integration, fresh QA and authorized merge`,async t=>{
 const h=await fixture(t,mode);await h.engine.tick();await Promise.all(h.engine.active.values());
 let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(task.status,'pr_opened',JSON.stringify({status:task.status,error_code:task.error_code}));assert.equal(h.counts().puts,0);
 h.stalePRBase=true; // GitHub PR metadata deliberately lags the live default-branch ref.
 const before=h.counts().modelCalls,result=await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},JSON.parse(task.result).sha,'squash');
 assert.equal(result.status,'integrating');assert.equal(result.merged,false);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 if(mode==='semantic'&&task.status==='queued'){await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");}
 assert.ok(['completed','pr_opened'].includes(task.status),JSON.stringify({status:task.status,error_code:task.error_code}));
 if(process.env.DEBUG_INTEGRATION)console.error(mode,h.counts(),copyAll(h.s, "SELECT data FROM task_history WHERE type IN ('integration_result','integration_validation')").map(r=>JSON.parse(r.data)),copyAll(h.s, 'SELECT id,role,sequence FROM role_instances'));
 if(mode==='clean')assert.equal(h.counts().modelCalls,before,'clean integration should not ask the developer to reimplement');
 else{assert.equal(copyGet(h.s, 'SELECT sequence FROM role_instances WHERE id=?',h.dev).sequence,2);assert.ok(h.counts().modelCalls>before);}
 assert.equal(h.counts().qaCalls,mode==='semantic'?3:2,'new integrated candidate needs fresh QA');
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging?.values()||[]);
 assert.equal(h.counts().puts,1);assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='repository_evolved'").n,1);
 if(process.env.DEBUG_INTEGRATION)console.error(mode,h.counts(),copyAll(h.s, "SELECT data FROM task_history WHERE type IN ('integration_result','integration_validation')").map(r=>JSON.parse(r.data)),copyAll(h.s, 'SELECT id,role,sequence FROM role_instances'));
 if(mode==='clean')assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 if(mode==='semantic')assert.equal(h.git(['show',h.main+':b.txt']),'2');
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'merged');
});

test('QA return after an existing PR resumes Manager/Dev and updates that PR before merging',async t=>{
 const h=await fixture(t,'qa-return');await h.engine.tick();await Promise.all(h.engine.active.values());
 const original=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),first=JSON.parse(original.result);
 await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},first.sha);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 const returned=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(returned.status,'queued');assert.notEqual(returned.error_code,'acceptance_publication_changed');assert.equal(h.counts().puts,0);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 const repaired=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.ok(['completed','pr_opened'].includes(repaired.status),JSON.stringify({status:repaired.status,error_code:repaired.error_code}));
 assert.equal(JSON.parse(repaired.result).pr_number,first.pr_number);assert.notEqual(JSON.parse(repaired.result).sha,first.sha);
 assert.equal(h.counts().qaCalls,3);assert.ok(h.counts().modelCalls>0);assert.equal(copyGet(h.s, 'SELECT count(*) n FROM bot_pull_requests').n,1);
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());
 assert.equal(h.counts().puts,1);assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 assert.equal(h.git(['show',h.main+':regression.cjs']),'module.exports=1;');
});

for(const decision of ['continue_retry','investigate'])test(`three failed CI integrations notify Manager, which can ${decision}`,async t=>{
 const h=await fixture(t,'clean',{failedChecks:3,retryDecision:decision});await h.engine.tick();await Promise.all(h.engine.active.values());
 // Three actual failed CI attempts; a main advance adds no extra execution.
 for(let attempt=0;attempt<3;attempt++){
  const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
  const result=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:JSON.parse(task.result).sha,merge_method:'merge'});
  assert.equal(result.status,'integrating');await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 }
 const reports=copyAll(h.s, "SELECT data FROM task_history WHERE type='retry_report'").map(r=>JSON.parse(r.data));assert.deepEqual(reports.map(r=>r.count),[3]);
 const decided=copyGet(h.s, "SELECT data FROM task_history WHERE type='retry_decision'");assert.equal(JSON.parse(decided.data).action,decision);
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.ok(['completed','pr_opened'].includes(task.status),JSON.stringify({status:task.status,error_code:task.error_code}));
 assert.equal(copyGet(h.s, "SELECT sequence FROM role_instances WHERE id=?",h.dev).sequence,decision==='investigate'?2:1);
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());assert.equal(h.counts().puts,1);
});


 test('an overlapping background merge poll cannot replace or block an integration already requested',async t=>{
 const h=await fixture(t,'clean',{failedChecks:1});await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),resume=h.pauseFacts();
 t.after(()=>resume());
 const initial=h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:JSON.parse(task.result).sha,merge_method:'squash'});
 for(let n=0;n<100&&!h.factsEntered;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(h.factsEntered,true);await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();
 assert.equal(h.engine.merging.size,1);resume();assert.equal((await initial).status,'integrating');await Promise.all(h.engine.merging.values());
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,1);
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'integrating');
 assert.equal(copyGet(h.s, "SELECT attempt FROM tasks WHERE id='t'").attempt,2);
});

for(const revoked of [false,true])test(`persisted scoped merge intent refreshes current task-write grants (revoked=${revoked})`,async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 await seed(h.s, "INSERT INTO users VALUES('member','member','fixture-password-hash','project_admin',1)");
 await seed(h.s, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('grant','member','github.com:10','101','project','project_admin',?,'explicit','manual','fixture',?)",JSON.stringify(['tasks.read','tasks.write']),Date.now());
 const operator={id:'member',role:'project_admin',repositories:['101'],context:(await import('../../../../dist/identity/authorization.js')).resolvePrincipalActor(h.s,'member','github.com:10','101')},task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 await revalidate(h,operator,JSON.parse(task.result).sha,'squash');
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());
 if(revoked)await seed(h.s, "UPDATE scoped_grants SET revoked_at=? WHERE id='grant'",Date.now());
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());
 assert.equal(h.counts().puts,revoked?0:1);
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,revoked?'blocked':'merged');
});

for(const kind of ['task.request','task.development'])test(`${kind} preserves the integrated tree and carries merge intent through fresh QA and PR update`,async t=>{
 const verdict={outcome:'pass',reason:'Verified retained candidate and combined policy check',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
 const h=await fixture(t,'clean',{
  evaluate:(qaCalls,...args)=>qaCalls===2?{outcome:'return',reason:'Verify Manager entry after clean integration',gaps:['Re-verify retained integrated tree via Manager'],residuals:[],core_complete:false,required_evidence_complete:true,acceptable_risk:false}:acceptanceFixture(...args),
  respond:async(body,{pr,called,results})=>{
   if(body.tools.some(x=>x.function.name==='submit_acceptance'))return toolCall('submit_acceptance',verdict);
   if(!pr)return undefined;
   if(body.tools.some(x=>x.function.name==='delegate_role')){
    const result=results.findLast(x=>x?.result_ref);
    return result?toolCall('nominate_delivery',{result_ref:result.result_ref}):toolCall('delegate_role',{role:'dev',purpose:'Verify the retained integrated tree, preserving both features, and push with push_bot_branch.',refs:['task:t']});
   }
   if(body.tools.some(x=>['submit_report','submit_delivery'].includes(x.function.name))){
    const submitName=body.tools.some(x=>x.function.name==='submit_report')?'submit_report':'submit_delivery';
    if(!called.includes('push_bot_branch'))return toolCall('push_bot_branch',{force_with_lease:true,summary:'Verified the integrated candidate while preserving main changes',test_command:'node check.cjs'});
    return toolCall(submitName,{summary:'Verified the integrated candidate while preserving main changes',artifacts:[],evidence:[],unknowns:[]});
   }
   return undefined;
  },
 });
 if(kind==='task.development'){const {roleApi}=await import('../../../../dist/roles/api.js'),{liveRoleConfiguration}=await import('../../../../dist/roles/definition.js');await roleApi(h.s,{id:'operator',role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:(await liveRoleConfiguration(h.s, '101')).revision,enabled:true,controller:{role:'manager',entries:{development:true,request:false,review:true,actions:true}}});}
 const {setGrant}=await import('../../../../dist/tasks/grants.js');const records=new TaskRecords(h.s),row=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 await seed(h.s, "UPDATE tasks SET kind=?,object_number=NULL,input=? WHERE id='t'",kind,JSON.stringify({...JSON.parse(row.input),request:'Preserve both features',contract:(await records.get('t')).contract}));
 if(kind==='task.development')await seed(h.s, "DELETE FROM task_write_grants WHERE task_id='t'");
 if(kind==='task.request')await setGrant(h.s,copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),['pull_request'],'user:operator','Allow PR delivery');
 await h.engine.tick();await Promise.all(h.engine.active.values());let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");assert.equal(task.status,'pr_opened',JSON.stringify({status:task.status,error_code:task.error_code}));const oldHead=JSON.parse(task.result).sha;
 const request=await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},oldHead);assert.equal(request.status,'integrating');
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 if(task.status==='queued'){await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");}
 assert.equal(task.status,'pr_opened',JSON.stringify(copyAll(h.s, "SELECT type,data FROM task_history WHERE type IN ('retry_failure','checkpoint_fault')")));
 const result=JSON.parse(task.result);assert.notEqual(result.sha,oldHead);assert.equal(h.git(['show',result.sha+':other.txt']),'independent feature');assert.equal(h.git(['show',result.sha+':a.txt']),'2');assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'waiting');assert.ok(copyGet(h.s, "SELECT id FROM task_history WHERE type='integration_result'"));assert.ok(copyGet(h.s, "SELECT id FROM task_history WHERE type='merge_candidate_revalidated'"));assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='controller_entry' ORDER BY id DESC LIMIT 1").data).entry,kind==='task.development'?'development':'request');
 await seed(h.s, 'UPDATE task_merge_requests SET next_run_at=0');await h.engine.tick();await Promise.all(h.engine.merging.values());assert.equal(h.counts().puts,1);assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'merged');
});


test('integration replays identical operations but accepts a changed checkpoint within the same attempt',async t=>{
 const {applyIntegration}=await import('../../../../dist/tasks/integration.js');
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),code=await savedDevelopmentCandidate(h.s,'t');
 const integration={id:'checkpoint-retry',state:'pending',source_workspace_id:task.workspace_id,sha:code.local_sha,tree_sha:code.tree_sha,base_tree:code.source_tree};
 const target={...task,claim_token:null,attempt:task.attempt+1,workspace_id:randomWorkspaceId()};await seed(h.s, "UPDATE tasks SET workspace_id=?,attempt=? WHERE id='t'",target.workspace_id,target.attempt);
 const space=new Workspace(h.s,h.manager,target,new Redactor(),async()=>{},()=>{}),gh=new GitHub(h.s,copyGet(h.s, "SELECT * FROM repositories WHERE id='101'"),new Redactor(),async()=>{},h.endpoint);await gh.connect(true);await space.bind(gh,task.head_sha,await h.gitCache.open('101',{url:h.cloneUrl,token:'fixture-token-for-GitHub',commits:[task.head_sha],refs:['refs/heads/main']}),[],'write');
 const first=await applyIntegration(h.s,target,space,task.head_sha,integration);
 assert.equal((await applyIntegration(h.s,target,space,task.head_sha,integration)).result_ref!==undefined,true);
 await seed(h.s, "UPDATE tasks SET input=? WHERE id='t'",JSON.stringify({...JSON.parse(task.input),integration:first}));
 await space.write('repair-checkpoint','repair.txt',Buffer.from('retained progress'));
 await checkpoint(h.s,target,space);
 const next=JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input).integration;
 assert.equal(next.state,'pending');assert.notEqual(next.tree_sha,integration.tree_sha);
 await applyIntegration(h.s,target,space,task.head_sha,next);
 const file=await space.call('read-retained-repair',{type:'workspace_read',path:'repair.txt'});assert.equal(file.content,'retained progress');
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_tools WHERE json_extract(request,'$.request.type')='workspace_integrate'").n,1);
});


test('independent PR merges its accepted head after main advances, retaining both changes without reexecution',async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const before=h.counts(),task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),head=JSON.parse(task.result).sha;h.stalePRBase=true;
 const merged=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:head,merge_method:'merge'});
 assert.equal(merged.merged,true);assert.equal(h.counts().modelCalls,before.modelCalls);assert.equal(h.counts().qaCalls,before.qaCalls);
 assert.equal(h.git(['show',h.main+':a.txt']),'2');assert.equal(h.git(['show',h.main+':other.txt']),'independent feature');
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,0);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='repository_evolved'").data).head_sha,head);
});


test('a reported Git conflict still requests repair while an ordinary main advance does not',async t=>{
 const h=await fixture(t,'conflict',{mergeable:false});await h.engine.tick();await Promise.all(h.engine.active.values());
 const task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),head=JSON.parse(task.result).sha;
 const result=await h.engine.api({id:'operator',role:'super_admin',repositories:[]},'POST',new URL('http://local/api/tasks/t/merge'),{expected_sha:head,merge_method:'merge'});
 assert.equal(result.status,'integrating');assert.equal(h.counts().puts,0);
 assert.equal(JSON.parse(copyGet(h.s, "SELECT data FROM task_history WHERE type='integration_requested'").data).reason,'pull_request_conflict');
 assert.equal(copyGet(h.s, "SELECT state FROM task_merge_requests WHERE task_id='t'").state,'integrating');
});


test('a legacy SHA fence resumes Manager with retained facts instead of forcing an integration',async t=>{
 const h=await fixture(t,'clean');await h.engine.tick();await Promise.all(h.engine.active.values());
 const saved=await savedDevelopmentCandidate(h.s,'t'),started=[];
 await seed(h.s, "UPDATE tasks SET status='needs_replan',error_code='base_branch_changed' WHERE id='t'");h.engine.run=async id=>{started.push(id);};
 await h.engine.tick();await Promise.all(h.engine.active.values());
 assert.deepEqual(started,['t']);assert.deepEqual(await savedDevelopmentCandidate(h.s,'t'),saved);
 const input=JSON.parse(copyGet(h.s, "SELECT input FROM tasks WHERE id='t'").input);assert.equal(input.manager_feedback.code,'base_branch_changed');assert.equal(input.integration,undefined);
 const facts=(await new TaskRecords(h.s).context('t')).facts;assert.equal(facts.recovery_events[0].code,'base_branch_changed');assert.ok(facts.recovery_events[0].ref.startsWith('task_history:'));assert.equal((await new TaskRecords(h.s).tool('t','read_task_history',{})).observations.some(x=>x.type==='manager_recovery_queued'),true);
 assert.equal(copyGet(h.s, "SELECT count(*) n FROM task_history WHERE type='integration_requested'").n,0);
});

test('publication head divergence preserves candidate and wakes normal Manager to query facts and decide',async t=>{
 let observed=false;
 const h=await fixture(t,'clean',{respond:body=>{
  if(!body.tools.some(x=>x.function.name==='finish_coordination')||body.tools.some(x=>x.function.name==='delegate_role'))return undefined;
  assert.ok(body.tools.some(x=>x.function.name==='finish_coordination'),'normal coordination tools are offered');
  const response=body.messages.filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}}).find(x=>x.remote?.observed_sha);
  if(!response)return toolCall('read_publication_context',{});
  observed=true;assert.equal(response.remote.observed_sha,h.main);assert.ok(response.remote.ref);assert.ok(response.candidate.created_commit);
  return toolCall('finish_coordination',{action:'continue',reason:'Read the publication mismatch; investigate before deciding whether to update this branch.'});
 }});
 await h.engine.tick();await Promise.all(h.engine.active.values());
 const opened=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'"),openedRes=JSON.parse(opened.result),firstHead=openedRes.sha,writesBefore=h.counts().branchWrites;
 await revalidate(h,{id:'operator',role:'super_admin',repositories:[]},firstHead);
 h.git(['update-ref','refs/heads/'+openedRes.branch,h.main]);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());let task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(task.status,'retry_wait');assert.equal(task.phase,'prepare');assert.equal(task.error_code,'branch_head_changed');
 const input=JSON.parse(task.input);assert.ok(input.recovery.tree_sha);assert.equal(input.manager_feedback.discovery.tool,'read_publication_context');assert.equal(h.counts().branchWrites,writesBefore);
 await seed(h.s, "UPDATE tasks SET next_run_at=0 WHERE id='t'");await h.engine.tick();await Promise.all(h.engine.active.values());task=copyGet(h.s, "SELECT * FROM tasks WHERE id='t'");
 assert.equal(observed,true,JSON.stringify({status:task.status,phase:task.phase,error:task.error_code,history:copyAll(h.s, "SELECT type,data FROM task_history WHERE type IN ('runtime_log','role_assignment_fault','tool_observation') ORDER BY id DESC LIMIT 6")}));assert.equal(task.error_code,'manager_deferred');assert.equal(task.status,'retry_wait');assert.equal(h.counts().branchWrites,writesBefore);
});
