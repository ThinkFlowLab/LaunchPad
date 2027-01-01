import type { Store, Row } from '../storage/database.js';
import { pgScope,type Actor } from '../app/auth.js';
import { fields,fail,type Json } from '../core/security.js';
import { GitHub } from '../github/client.js';
import { Publisher } from '../github/publisher.js';
import { Redactor } from '../agent/common.js';
import { TaskRecords } from '../tasks/service.js';
import { auditTask,traceEvent } from '../tasks/trace.js';
import { readTask } from '../tasks/repo/tasks.js';
import { oldRow } from '../tasks/repo/shape.js';
import { readRepository, savedDevelopmentCandidate } from '../tasks/repo/reads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { approvalGateMergeDecision } from '../approval/gate/enqueue.js';
import {authorizeMerge,requestIntegration} from '../tasks/integration.js';
import {
 enqueueNativeMergeQueue,
 enqueuePlatformMergeQueue,
 resolveMergeRoute,
 verifyPullRequestNoWorkflowChanges,
} from '../github/merge-dispatch.js';
import { githubMaintainer } from '../github/merge-policy.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { readActiveEntryForPr, readActiveEntryRank, readLatestFinishedEntryForPrHead, readQueueEntryById, removeActiveQueueEntry } from '../merge-queue/storage.js';
import { getPlatformMergeQueue } from '../merge-queue/worker.js';
import {recordRetryFailure,resolveRetry} from '../tasks/retries.js';
import {covers,projectCeiling} from '../projects/ceiling.js';
import {recordMergeChecks} from '../tasks/external-links.js';
import {syncBotPullRequestState} from '../review/bot-pr-wake.js';

async function checks(s:Store,github:GitHub,taskId:string,head:string){
 const runs:any[]=[];
 for(let page=1;page<=100;page++){
  const result=await github.request('GET',github.path('/commits/'+head+'/check-runs?filter=latest&per_page=100&page='+page));
  if(!Array.isArray(result.check_runs))fail(409,'merge_checks_unavailable');runs.push(...result.check_runs);
  if(result.check_runs.length<100)break;if(page===100)fail(409,'merge_checks_pagination_limit');
 }
 const statuses=await github.request('GET',github.path('/commits/'+head+'/status'));
 const sql=s.pg.sql,repoId=(await sql`SELECT repository_id FROM tasks WHERE id=${taskId}`)[0]?.repository_id;
 if(repoId)await recordMergeChecks(s,String(repoId),head,runs,statuses.statuses??[]);
 const failed=runs.some(c=>c.status==='completed'&&!['success','neutral','skipped'].includes(c.conclusion))||statuses.state==='failure';
 const pending=runs.some(c=>c.status!=='completed')||(statuses.statuses?.length&&statuses.state!=='success'&&!failed);
 const result={sha:head,failed,pending,check_runs:runs.map(c=>({id:c.id,name:c.name,status:c.status,conclusion:c.conclusion})),status_contexts:statuses.statuses?.map((v:any)=>({context:v.context,state:v.state}))??[],no_remote_checks:!runs.length&&!statuses.statuses?.length};
 // Polling an unchanged queue must not manufacture apparent task progress.
 const [last]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_checks' ORDER BY id DESC LIMIT 1`;
 if(last?.data!==JSON.stringify(result))await traceEvent(s,taskId,'merge_checks',result,null,'framework');
 if(!failed&&!pending)await resolveRetry(s,taskId,'merge_checks');
 return result;
}
async function retryFailedChecks(s:Store,task:Row,base:string,head:string,pr:any){
 await requestIntegration(s,task,base,'pull_request_checks_failed:'+head,pr);
 const [source]=await s.pg.sql`SELECT id,data FROM task_history WHERE task_id=${String(task.id)} AND type='merge_checks' ORDER BY id DESC LIMIT 1`;
 await recordRetryFailure(s,task,{group:'merge_checks',occurrence:head,code:'pull_request_checks_failed',source_ref:source?'task_history:'+source.id:undefined,
  detail:source?JSON.stringify(JSON.parse(source.data)):undefined});
}
const evolved=async(s:Store,task:any,head:string,merged:any,actor:Actor)=>{
 await s.pg.transaction(async sql=>{
  // Under the task's timeline lock (the one appendHistory takes), so two writers never both find no row and both add one.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task.id},0))`;
  if(!(await sql`SELECT id FROM task_history WHERE task_id=${String(task.id)} AND type='repository_evolved' AND task_history_field(data,'head_sha')=${head} AND task_history_field(data,'merge_sha')=${String(merged.sha)}`).length)await traceEvent(s,task.id,'repository_evolved',{pr:merged.pr_number,head_sha:head,merge_sha:merged.sha,authorized_by:actor.id},null,'framework');
  await sql`UPDATE task_merge_requests SET state='merged',error=NULL,updated_at=now() WHERE task_id=${String(task.id)}`;
 });
 // The bot pull request's state is in PostgreSQL; it follows once the merge is recorded.
 if(Number.isSafeInteger(Number(merged.pr_number))&&Number(merged.pr_number)>=1){
  await syncBotPullRequestState(s,String(task.repository_id),{number:Number(merged.pr_number),state:'closed',merged:true,head:{sha:head}});
 }
 return merged;
};
/** Explicit operator intent, not an agent tool. Intent persists through same-contract integration and fresh QA. */
/** The task, when it is in one of the user's projects. */
const scopedTask=async(s:Store,user:Actor,id:string)=>(await s.pg.sql`SELECT id,repository_id FROM tasks WHERE id=${id} AND ${pgScope(s.pg.sql,user,'repository_id')}`)[0];
async function mergeRequest(s:Store,user:Actor,method:string,url:URL,input:Json,githubUrl?:string):Promise<Json|undefined>{
 const match=/^\/api\/tasks\/([^/]+)\/merge$/.exec(url.pathname);if(!match||!['POST','GET','DELETE'].includes(method))return;
 if(method==='GET'){if(!await scopedTask(s,user,match[1]!))fail(404,'task_not_found');const [row]=await s.pg.sql`SELECT task_id,expected_sha,method,revision,state,next_run_at,error,updated_at FROM task_merge_requests WHERE task_id=${match[1]!}`;return {merge_request:row?oldRow(row):null};}
 if(method==='DELETE'){
  fields(input,[]);
  const task=await scopedTask(s,user,match[1]!)?(await readTask(s,match[1]!)) as Row|undefined:undefined;if(!task)fail(404,'task_not_found');
  // The request row stays locked from the check to the change, so a merge recorded in between is never marked cancelling.
  const request=await s.pg.transaction(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task!.id},0))`;
   const [row]=await sql`SELECT state,revision,expected_sha FROM task_merge_requests WHERE task_id=${String(task!.id)} FOR UPDATE`;
   if(row&&row.state!=='merged')await sql`UPDATE task_merge_requests SET state='cancelling',next_run_at='epoch' WHERE task_id=${String(task!.id)}`;
   return row;
  });
  if(!request)return {cancelled:true};
  if(request.state==='merged')return {cancelled:false,merged:true};
  const taskResult=JSON.parse(task!.result||'null');
  if(Number.isSafeInteger(Number(taskResult?.pr_number))&&Number(taskResult.pr_number)>=1){
   const activePlatform=await readActiveEntryForPr(s,String(task!.repository_id),Number(taskResult.pr_number));
   if(activePlatform){
    if(activePlatform.state==='merging'){
     await s.pg.sql`UPDATE task_merge_requests SET state='queued',updated_at=now() WHERE task_id=${String(task!.id)} AND state='cancelling'`;
     return fail(409,'merge_queue_entry_merging');
    }
    const mqSvc=getPlatformMergeQueue(s);
    const removed=mqSvc
     ? await mqSvc.evictEntry(activePlatform,'cancelled_by_user','由控制台用户取消合入请求。','cancelled')
     : await removeActiveQueueEntry(s,String(task!.repository_id),{entryId:activePlatform.id},'cancelled','cancelled_by_user','由控制台用户取消合入请求。');
    if(!removed){
     const latest=await readQueueEntryById(s,String(task!.repository_id),activePlatform.id);
     if(latest?.state==='merging'){
      await s.pg.sql`UPDATE task_merge_requests SET state='queued',updated_at=now() WHERE task_id=${String(task!.id)} AND state='cancelling'`;
      return fail(409,'merge_queue_entry_merging');
     }
     if(latest?.state==='merged'){
      return evolved(s,task!,latest.locked_head_sha,{merged:true,sha:latest.merge_commit_sha||latest.locked_head_sha,pr_number:latest.pr_number},user);
     }
    }
   }
  }
  if((await s.pg.sql`SELECT 1 FROM github_effects WHERE task_id=${String(task!.id)} AND kind='merge_queue' AND state<>'pending'`).length){
   const github=new GitHub(s,(await readRepository(s,task!.repository_id))!,new Redactor(),async()=>{},githubUrl);await github.connect(true,undefined,{pull_requests:'write'},false);
   const result=JSON.parse(task!.result||'null');if(!result?.pr_number)fail(409,'merge_context_changed');
   const pr=await github.object('review.pr',result.pr_number);if(pr.merged)return evolved(s,task!,pr.head.sha,{merged:true,sha:pr.merge_commit_sha,pr_number:pr.number},user);
   const [owner,name]=github.fullName.split('/');
   const remote=await github.graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id mergeQueueEntry{id}}}}',{owner,name,number:pr.number});
   if(remote?.repository?.pullRequest?.mergeQueueEntry){
    const generation=(await s.pg.sql`SELECT id FROM task_history WHERE task_id=${String(task!.id)} AND type='merge_requested' ORDER BY id DESC LIMIT 1`)[0]?.id;
    await new Publisher(s,github,task!,async()=>{}).effect('dequeue:'+generation,'dequeue',{pr:pr.number},()=>github.graphql('mutation($id:ID!){dequeuePullRequest(input:{pullRequestId:$id}){clientMutationId}}',{id:remote.repository.pullRequest.id}),async()=>null,true);
   }
  }
  return s.pg.transaction(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task!.id},0))`;
   const changed=await sql`UPDATE task_merge_requests SET state='cancelled',error=NULL,updated_at=now()
    WHERE task_id=${String(task!.id)} AND state='cancelling' AND revision=${request.revision} AND expected_sha=${request.expected_sha}`;
   if(!changed.count){
    const [current]=await sql`SELECT state FROM task_merge_requests WHERE task_id=${String(task!.id)}`;
    return {cancelled:!current||current.state==='cancelled',merged:current?.state==='merged'};
   }
   await traceEvent(s,String(task!.id),'merge_cancelled',{actor:user.id},null,'user:'+user.id);
   return {cancelled:true};
  });
 }
 fields(input,['expected_sha','merge_method']);if(typeof input.expected_sha!=='string'||!/^([a-f0-9]{40})$/.test(input.expected_sha)||!['merge','squash','rebase'].includes(String(input.merge_method)))fail(400,'invalid_merge_request');
 const head=String(input.expected_sha);
 const task=await scopedTask(s,user,match[1]!)?(await readTask(s,match[1]!)) as Row|undefined:undefined;if(!task)fail(404,'task_not_found');
 const record=await new TaskRecords(s).get(String(task!.id)),result=JSON.parse(task!.result||'null'),accepted=record.acceptance;
 if(!['pr_opened','completed'].includes(task!.status)||!accepted||!['pass','pass_with_issues'].includes(accepted.outcome)||accepted.candidate_id!==record.candidate?.id||accepted.revision!==record.revision||!result?.pr_number||result.sha!==head)fail(409,'merge_requires_accepted_delivery');
 const policy=await readPolicy(s,task!.repository_id);
 if(!policy?.enabled||!covers(projectCeiling(s,task!.repository_id,policy),'merge'))fail(409,'merge_policy_changed');
 const [owned]=Number.isSafeInteger(Number(result.pr_number))?await s.pg.sql`SELECT sha FROM bot_pull_requests WHERE repository_id=${task!.repository_id} AND number=${Number(result.pr_number)}`:[];if(!owned||owned.sha!==head)fail(409,'merge_requires_owned_head');
 const github=new GitHub(s,(await readRepository(s,task!.repository_id))!,new Redactor(),async()=>{},githubUrl);await github.connect(true,undefined,{contents:'write',pull_requests:'write',checks:'read',statuses:'read'},false);
 let pr:any;
 const validate=async()=>{
  const current=await new TaskRecords(s).get(String(task!.id));if(!['pr_opened','completed'].includes(current.progress.status)||current.revision!==record.revision||current.candidate?.id!==record.candidate?.id||current.acceptance?.candidate_id!==accepted.candidate_id)fail(409,'merge_context_changed');
  const currentPolicy=await readPolicy(s,task!.repository_id);if(!currentPolicy?.enabled||!covers(projectCeiling(s,task!.repository_id,currentPolicy),'merge'))fail(409,'merge_policy_changed');
  pr=await github.object('review.pr',result.pr_number);if(pr.head?.sha!==head||pr.base?.ref!==github.defaultBranch||pr.draft||pr.state!=='open'&&!pr.merged)fail(409,'merge_head_or_target_changed');
 };
 await validate();await authorizeMerge(s,task!,user,head,String(input.merge_method));
 if(pr.merged)return evolved(s,task!,head,{merged:true,sha:pr.merge_commit_sha,pr_number:pr.number},user);
 // Unified hard gate (#609): never enqueue or auto-merge workflow-modifying PRs.
 const wfCheck=await verifyPullRequestNoWorkflowChanges(github,pr.number);
 if(!wfCheck.ok)return fail(409,wfCheck.code,wfCheck.detail);
 const baseBranch=String(pr.base?.ref??github.defaultBranch);
 const routeResult=await resolveMergeRoute(s,github,String(task!.repository_id),baseBranch);
 // Fail closed when native merge queue state is unknown (never fall back to direct merge).
 if(!routeResult.ok)return fail(409,'merge_queue_unknown',routeResult.detail);
 const candidate=await savedDevelopmentCandidate(s,String(task!.id));
 // PullRequest.base.sha can lag behind the actual branch after another PR merges.
 const base=candidate?.base_sha?(await github.ref(baseBranch))?.object?.sha:pr.base?.sha;
 // Main advancing does not change the accepted candidate. Git/GitHub and configured checks decide mergeability.
 const versions={candidate_base:candidate?.base_sha??null,current_main:base??null,head_sha:head,mergeable:pr.mergeable??null,mergeable_state:pr.mergeable_state??null,queue:routeResult.nativeQueueState,route:routeResult.route};
 const sql=s.pg.sql,taskId=String(task!.id);
 const [lastVersions]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_version_context' ORDER BY id DESC LIMIT 1`;
 if(lastVersions?.data!==JSON.stringify(versions))await traceEvent(s,taskId,'merge_version_context',versions,null,'framework');
 if(pr.mergeable===false){await requestIntegration(s,task!,base??pr.base?.sha??'latest','pull_request_conflict',pr);return {merged:false,status:'integrating',task_id:task!.id,pr_number:pr.number};}
  const gate=async(via:'enqueue'|'merge')=>{const decision=await approvalGateMergeDecision({store:s,repositoryId:String(task!.repository_id),prNumber:Number(result.pr_number),headSha:head,initiator:'console',via});if(!decision.allowed)fail(409,'approval_gate_blocked',undefined,{reason:decision.reason,...(decision.detail_code?{detail:decision.detail_code}:{})});};
  // The approval gate (#46) holds back a head that the repository's enforced approval policy does not allow, as every
  // merge path of the platform does; it is read again right before each effect, with the rest of the context.
 if(routeResult.route==='github_native_queue'){
  const [owner,name]=github.fullName.split('/');
  const state=await github.graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id mergeQueueEntry{id position state baseCommit{oid} headCommit{oid}}}}}',{owner,name,number:pr.number});
  const remote=state?.repository?.pullRequest,entry=remote?.mergeQueueEntry;
  if(entry){
   const event={pr_number:pr.number,head_sha:head,entry_id:entry.id,position:entry.position,state:entry.state,base_sha:entry.baseCommit?.oid??null,combined_sha:entry.headCommit?.oid??null};
   const [last]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_queue' ORDER BY id DESC LIMIT 1`;
   if(last?.data!==JSON.stringify(event))await traceEvent(s,taskId,'merge_queue',event,null,'framework');
   await sql`UPDATE task_merge_requests SET state='queued' WHERE task_id=${taskId}`;
   return {merged:false,status:'queued',...event};
  }
  const generation=(await sql`SELECT id FROM task_history WHERE task_id=${taskId} AND type='merge_requested' ORDER BY id DESC LIMIT 1`)[0]?.id??0;
  const [previous]=(await sql`SELECT data,created_at FROM task_history WHERE task_id=${taskId} AND type='merge_queue' AND id>${generation} ORDER BY id DESC LIMIT 1`).map(oldRow);
  const group=previous?JSON.parse(String(previous.data)).combined_sha:null;
  if(group){
   const checked=await checks(s,github,taskId,group);
   if(checked.failed){await requestIntegration(s,task!,base,'merge_queue_combination_failed:'+group,pr);return {merged:false,status:'integrating',task_id:task!.id};}
   // A person may have removed this item. Do not silently put it back without failed-check evidence.
   fail(409,'merge_queue_removed');
  }
  if(previous&&!group){if(Date.now()-Date.parse(String(previous.created_at))>60000)fail(409,'merge_queue_removed');return {merged:false,status:'awaiting_queue_visibility',pr_number:pr.number};}
  const checked=await checks(s,github,taskId,head);if(checked.failed&&candidate?.local_sha&&task!.workspace_id){await retryFailedChecks(s,task!,base,head,pr);return {merged:false,status:'integrating',task_id:task!.id};}if(checked.failed||checked.pending)fail(409,'merge_checks_not_green');
  const publisher=new Publisher(s,github,task!,async()=>{await validate();await gate('enqueue');});
  const enqueued=await publisher.effect('enqueue:'+head+':'+generation,'merge_queue',{head:head},()=>enqueueNativeMergeQueue(s,github,{repositoryId:String(task!.repository_id),prNumber:pr.number,prNodeId:String(remote?.id??pr.node_id),headSha:head,baseBranch}),async()=>null,true);
  await traceEvent(s,taskId,'merge_queue',{pr_number:pr.number,head_sha:head,entry_id:enqueued?.id??null,position:enqueued?.position??null,state:'ENQUEUED',base_sha:null,combined_sha:null},null,'framework');
  await sql`UPDATE task_merge_requests SET state='queued' WHERE task_id=${taskId}`;
  return {merged:false,status:'queued',pr_number:pr.number};
 }
 if(routeResult.route==='platform_queue'){
  const activePlatform=await readActiveEntryForPr(s,String(task!.repository_id),pr.number);
  if(activePlatform&&activePlatform.locked_head_sha===head){
   const queueRank=await readActiveEntryRank(s,activePlatform);
   const event={pr_number:pr.number,head_sha:head,entry_id:activePlatform.id,position:queueRank,state:activePlatform.state,base_sha:activePlatform.candidate_base_sha,combined_sha:activePlatform.temp_commit_sha,source:'launchpad'};
   const [last]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_queue' ORDER BY id DESC LIMIT 1`;
   if(last?.data!==JSON.stringify(event))await traceEvent(s,taskId,'merge_queue',event,null,'framework');
   await sql`UPDATE task_merge_requests SET state='queued',error=NULL,updated_at=now() WHERE task_id=${taskId}`;
   return {merged:false,status:'queued',via:'platform_merge_queue',...event};
  }
  const generation=(await sql`SELECT id FROM task_history WHERE task_id=${taskId} AND type='merge_requested' ORDER BY id DESC LIMIT 1`)[0]?.id??0;
  const [previous]=(await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_queue' AND id>${generation} ORDER BY id DESC LIMIT 1`).map(oldRow);
  if(previous){
   const prevData=JSON.parse(String(previous.data));
   if(prevData?.source==='launchpad'&&prevData?.head_sha===head){
    const finished=await readLatestFinishedEntryForPrHead(s,String(task!.repository_id),pr.number,head);
    if(finished?.state==='merged')return evolved(s,task!,head,{merged:true,sha:finished.merge_commit_sha||head,pr_number:pr.number},user);
    if(finished?.state==='removed'&&(finished.failure_code==='required_checks_failed'||finished.failure_code==='merge_conflict')&&candidate?.local_sha&&task!.workspace_id){
     await requestIntegration(s,task!,base,'merge_queue_combination_failed:'+(finished.temp_commit_sha||head),pr);
     return {merged:false,status:'integrating',task_id:task!.id};
    }
    // Never silently re-enqueue an entry removed from the platform merge queue during the same merge_requested generation.
    return fail(409,'merge_queue_removed');
   }
  }
  await validate();await gate('enqueue');
  const actorId=user.context?.principal_id??user.id;
  const ghIdent=resolvePersonalIdentityByPrincipal(s,actorId)?.github;
  const isGhMaintainer=Boolean(ghIdent&&ghIdent.status==='active'&&await githubMaintainer(s,String(task!.repository_id),ghIdent.github_user_id));
  const enqueued=await enqueuePlatformMergeQueue({
   store:s,
   reader:github,
   repositoryId:String(task!.repository_id),
   pr,
   headSha:head,
   baseBranch,
   enqueuedBy:'user:'+user.id,
   enqueuedSource:'console',
   explicitMaintainerApprover:isGhMaintainer?`explicit:console:${ghIdent!.github_user_id}:${ghIdent!.login}`:null,
  });
  if(!enqueued.ok)return fail(409,enqueued.code,enqueued.detail);
  const event={pr_number:pr.number,head_sha:head,entry_id:enqueued.entry.id,position:enqueued.queueRank,state:enqueued.entry.state,base_sha:enqueued.entry.candidate_base_sha,combined_sha:enqueued.entry.temp_commit_sha,source:'launchpad'};
  const [last]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='merge_queue' ORDER BY id DESC LIMIT 1`;
  if(last?.data!==JSON.stringify(event))await traceEvent(s,taskId,'merge_queue',event,null,'framework');
  await sql`UPDATE task_merge_requests SET state='queued',error=NULL,updated_at=now() WHERE task_id=${taskId}`;
  return {merged:false,status:'queued',via:'platform_merge_queue',...event};
 }
 const checked=await checks(s,github,taskId,head);if(checked.failed&&candidate?.local_sha&&task!.workspace_id){await retryFailedChecks(s,task!,base,head,pr);return {merged:false,status:'integrating',task_id:task!.id};}if(checked.failed||checked.pending)fail(409,'merge_checks_not_green');
 await auditTask(s,user.id,'task.merge.authorized',taskId,String(task!.repository_id));
 const publisher=new Publisher(s,github,task!,async()=>{await validate();await gate('merge');});
 const merged=await publisher.effect('merge:'+head,'merge',{pr:result.pr_number,sha:head,method:input.merge_method,actor:user.id},()=>github.request('PUT',github.path('/pulls/'+result.pr_number+'/merge'),{sha:head,merge_method:input.merge_method}),async()=>{const current=await github.object('review.pr',result.pr_number);return current.merged&&current.head.sha===head?{merged:true,sha:current.merge_commit_sha,reconciled:true}:null;});
 if(merged.merged!==true)fail(409,'merge_not_confirmed');
 return evolved(s,task!,head,{merged:true,sha:merged.sha,pr_number:result.pr_number},user);
}

// Serialize only the short final publication/check decision for one repository. Development,
// integration and policy/QA executions retain their independent task slots.
const mergeLocks=new WeakMap<Store,Map<string,Promise<void>>>();
export async function mergeApi(s:Store,user:Actor,method:string,url:URL,input:Json,githubUrl?:string):Promise<Json|undefined>{
 const match=/^\/api\/tasks\/([^/]+)\/merge$/.exec(url.pathname);
 if(!match||!['POST','DELETE'].includes(method))return mergeRequest(s,user,method,url,input,githubUrl);
 const task=await scopedTask(s,user,match[1]!);
 if(!task)fail(404,'task_not_found');
 let locks=mergeLocks.get(s);if(!locks){locks=new Map();mergeLocks.set(s,locks);}
 const key=String(task!.repository_id),previous=locks.get(key);let release!:()=>void;
 const current=new Promise<void>(resolve=>{release=resolve;});locks.set(key,current);
 await previous;
 try{return await mergeRequest(s,user,method,url,input,githubUrl);}finally{release();if(locks.get(key)===current)locks.delete(key);}
}
