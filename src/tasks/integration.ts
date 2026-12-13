import { readDevelopmentCandidate } from '../storage/task-payload-blobs.js';
import type {Workspace} from '../agent/workspace.js';
import { storedInput, taskInput } from '../storage/payloads.js';
import {stop,sha} from '../agent/common.js';
import type {Store,Row} from '../storage/database.js';
import type {Actor} from '../app/auth.js';
import {randomId,fail} from '../core/security.js';
import {traceEvent} from './trace.js';
import {TaskRecords} from './service.js';
import {expr,readTask,updateTask} from './repo/tasks.js';

// Merge requests (`task_merge_requests`) are coordination metadata only, in PostgreSQL; tasks/candidates/QA remain
// delivery authorities.
export async function authorizeMerge(s:Store,task:Row,actor:Actor,head:string,method:string){
 await s.pg.transaction(async sql=>{
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task.id},0))`;
  const revision=(await new TaskRecords(s).get(task.id)).revision,[old]=await sql`SELECT * FROM task_merge_requests WHERE task_id=${task.id} FOR UPDATE`;
  if(old&&old.expected_sha===head&&old.revision===revision&&['waiting','integrating','queued','merged'].includes(old.state))return;
  await sql`INSERT INTO task_merge_requests (task_id,expected_sha,method,actor,revision,state,next_run_at,error,updated_at)
   VALUES (${task.id},${head},${method},${JSON.stringify({...actor,csrf:undefined})},${revision},'waiting',${new Date(Date.now()+15000)},NULL,${new Date()})
   ON CONFLICT (task_id) DO UPDATE SET expected_sha=excluded.expected_sha,method=excluded.method,actor=excluded.actor,revision=excluded.revision,state='waiting',next_run_at=excluded.next_run_at,error=NULL,updated_at=excluded.updated_at`;
  await traceEvent(s,task.id,'merge_requested',{head_sha:head,method,revision,actor:actor.id},null,'user:'+actor.id);
 });
}
/** Preserve the snapshot and continuing role instances; never restart a task from bare main. */
export async function requestIntegration(s:Store,task:Row,base:string,reason:string,pr?:any){
 const records=new TaskRecords(s);
 await records.atomic(async()=>{
  await s.pg.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task.id},0))`;
  const latest=await readTask(s,task.id,true);
  if(!latest)return fail(404,'task_not_found');
  const candidate=await readDevelopmentCandidate(s,String(task.id));
  const source=candidate?.source_workspace_id??latest.workspace_id;
  if(!candidate?.local_sha||!candidate.tree_sha||!candidate.source_tree||!source)fail(409,'integration_snapshot_unavailable');
  const input=taskInput(s, latest.input);
  if(['cancelled','superseded'].includes(String(latest.status)))fail(409,'integration_task_cancelled');
  if(input.integration?.state==='pending'&&input.integration.target_base===base)return;
  if(!['pr_opened','completed','needs_replan'].includes(String(latest.status)))fail(409,'integration_task_running');
  const record=await records.get(task.id);
  const integration={id:randomId(),state:'pending',reason,target_base:base,source_workspace_id:source,sha:candidate.local_sha,tree_sha:candidate.tree_sha,base_tree:candidate.source_tree,previous_base:candidate.base_sha,previous_candidate:record.candidate?.id,previous_head:pr?.head?.sha??null,revision:record.revision,requested_at:new Date().toISOString()};
  await updateTask(s,task.id,{input:await storedInput(s,{...input,integration,recovery:undefined,...(pr?{bot_pr:pr}:{})},String(task.repository_id)),status:'queued',phase:'prepare',workspace_id:null,generation:null,
   result:null,model_started:0,publication_started:0,error_code:null,next_run_at:Date.now()+1000,attempt:expr(sql=>sql`attempt+1`),claim_token:null});
  await s.pg.sql`UPDATE task_merge_requests SET state='integrating',next_run_at=${new Date(Date.now()+5000)},updated_at=now() WHERE task_id=${task.id} AND state IN ('waiting','queued','integrating')`;
  await traceEvent(s,task.id,'integration_requested',integration,null,'framework');
 });
}
/** Carry explicit merge intent only through the framework's same-contract integration chain. */
export async function integratedPublication(s:Store,task:Row,head:string){
 await s.pg.transaction(async sql=>{
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task.id},0))`;
  const input=taskInput(s, task.input),[request]=await sql`SELECT * FROM task_merge_requests WHERE task_id=${task.id} FOR UPDATE`;
  if(!request||request.state!=='integrating')return;
  if(request.revision!==(await new TaskRecords(s).get(task.id)).revision||request.expected_sha!==input.integration?.previous_head)fail(409,'merge_authorization_changed');
  await sql`UPDATE task_merge_requests SET expected_sha=${head},state='waiting',next_run_at='epoch',error=NULL,updated_at=now() WHERE task_id=${task.id}`;
  await traceEvent(s,task.id,'merge_candidate_revalidated',{previous_head:request.expected_sha,head_sha:head,integration_id:input.integration.id,revision:request.revision},task.trace_run_id,'framework');
 });
}

/** Shared checkout integration for Issue-driven and directly created development tasks. */
export async function applyIntegration(s:Store,task:Row,workspace:Workspace,base:string,integration:any){
 // A failure checkpoint may point at this still-live integrated checkout; retain its edits and conflicts.
 if(integration.source_workspace_id===task.workspace_id&&integration.result_ref)return {...integration,state:'applied'};
 const request={type:'workspace_integrate',source_workspace_id:integration.source_workspace_id,sha:integration.sha,tree_sha:integration.tree_sha,base_tree:integration.base_tree};
 // A checkpoint can replace the retained source within the same attempt. Replay only the same input.
 const merged=await workspace.call('integrate:'+integration.id+':'+base+':'+sha(JSON.stringify([task.workspace_id,request])),request);
 if(merged.error)stop('integration_unavailable','waiting_environment',merged.detail||merged.error);
 const ref=await traceEvent(s,task.id,'integration_result',{...integration,target_base:base,...merged,workspace_id:task.workspace_id},task.trace_run_id,'framework');
 return {...integration,state:'applied',target_base:base,result_ref:ref,conflicts:merged.conflicts};
}
