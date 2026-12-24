import { operationResult } from '../storage/payloads.js';
import type {Store,Row} from '../storage/database.js';
import type {Queryable} from '../db/database.js';
import {traceEvent} from './trace.js';
import {oldRows} from './repo/shape.js';
import {savedDevelopmentCandidate} from './repo/reads.js';

async function recordedRetryFailure(sql:Queryable,taskId:string,group:string,occurrence:string){
 const [duplicate]=await sql`SELECT id FROM task_history WHERE task_id=${taskId} AND id>(
   SELECT coalesce(max(id),0) FROM task_history WHERE task_id=${taskId} AND type='retry_resolved' AND task_history_field(data,'group')=${group}
 ) AND type='retry_failure' AND task_history_field(data,'group')=${group} AND task_history_field(data,'occurrence')=${String(occurrence)} LIMIT 1`;
 return duplicate?.id;
}
/** Whether this failure occurrence is already recorded in the group's current unresolved run. */
export async function retryFailureRecorded(s:Store,taskId:string,group:string,occurrence:string){
 return Boolean(await recordedRetryFailure(s.pg.sql,taskId,group,occurrence));
}

/**
 * Retry facts live in the task journal; a session or new commit does not start another counter. finalize is the
 * workspace_finalize operation whose error stopped the attempt (FinalizeFailed), when that is what stopped it.
 */
export async function recordRetryFailure(s:Store,task:Row,failure:{group:string;occurrence:string;code:string;detail?:string;source_ref?:string},finalize?:string){
 return s.pg.transaction(async sql=>{
  // The task's timeline lock: the duplicate check and the count below see every failure recorded before this one.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+task.id},0))`;
  const resolved=(await sql`SELECT id FROM task_history WHERE task_id=${task.id} AND type='retry_resolved' AND task_history_field(data,'group')=${failure.group} ORDER BY id DESC LIMIT 1`)[0]?.id??0;
  const duplicate=await recordedRetryFailure(sql,task.id,failure.group,failure.occurrence);
  if(duplicate)return 'task_history:'+duplicate;
  const [previous]=await sql`SELECT data FROM task_history WHERE task_id=${task.id} AND id>${resolved} AND type='retry_failure' AND task_history_field(data,'group')=${failure.group} ORDER BY id DESC LIMIT 1`;
  // This follows the engine's retry_count convention: the first failed attempt is count 1.
  const count=previous?JSON.parse(previous.data).count+1:1;
  const [dev]=await sql`SELECT id,data FROM task_history WHERE task_id=${task.id} AND type='role_result' AND task_history_field(data,'role')='dev' ORDER BY id DESC LIMIT 1`;
  const candidate=(await sql`SELECT candidate FROM task_records WHERE task_id=${task.id}`)[0]?.candidate;
  const lastSaved=await savedDevelopmentCandidate(s,String(task.id));
  // Read by its id (#1401): looking for the task's latest failed finalize would read all of its calls.
  const [operation]=finalize?await sql`SELECT id,request,result,result_ref FROM task_tools WHERE id=${finalize} AND task_id=${task.id} AND state='completed' AND task_history_json(result)->>'error' IS NOT NULL`:[];
  // The row keeps the error's small fields; the whole result (a long detail) is in the run's file when it has one.
  let rawError=operation?JSON.parse(operation.result):null;
  if(operation?.result_ref)try{rawError=await operationResult(s,'task_tools',operation);}catch{}
  const value={...failure,detail:failure.detail?.slice(0,8000),count,attempt:task.attempt,phase:task.phase,
   ...(operation?{source_ref:'task_tools:'+operation.id,operation:{type:'workspace_finalize',workspace_id:JSON.parse(operation.request).request.workspace_id,error:rawError.error,detail:rawError.detail}}:{}),
   artifacts:{dev_result_ref:dev?'task_history:'+dev.id:null,dev_input_version:dev?JSON.parse(dev.data).candidate_version:null,
    candidate_id:candidate?JSON.parse(candidate).id:null,last_saved_candidate:lastSaved?{commit:lastSaved.local_sha,tree:lastSaved.tree_sha}:null,
    collection_failed:failure.code==='candidate_unavailable',instruction:'A completed Dev report does not prove a newly collected candidate; inspect the failure and version bindings.'}};
  const ref=await traceEvent(s,task.id,'retry_failure',value,null,'framework');
  if(count%3===0)await traceEvent(s,task.id,'retry_report',{group:failure.group,count,failure_ref:ref,
   instruction:'Repeated attempts need your attention. You may continue automatic retries or investigate and arrange repair. This report does not require a human approval or pause other tasks.'},null,'framework',[ref]);
  return ref;
 });
}
export async function resolveRetry(s:Store,taskId:string,group:string){
 const [last]=await s.pg.sql`SELECT type FROM task_history WHERE task_id=${taskId} AND type IN ('retry_failure','retry_resolved') AND task_history_field(data,'group')=${group} ORDER BY id DESC LIMIT 1`;
 if(last?.type==='retry_failure')await traceEvent(s,taskId,'retry_resolved',{group},null,'framework');
}
export async function resolveExecutionRetries(s:Store,taskId:string){
 for(const row of await s.pg.sql`SELECT DISTINCT task_history_field(data,'group') AS value FROM task_history WHERE task_id=${taskId} AND type='retry_failure' AND task_history_field(data,'group') LIKE 'execution:%'`)await resolveRetry(s,taskId,row.value);
}
export async function retryContext(s:Store,taskId:string){
 const sql=s.pg.sql,reports=[];
 for(const row of oldRows(await sql`SELECT id,data,created_at FROM task_history WHERE task_id=${taskId} AND type='retry_report' ORDER BY id DESC LIMIT 3`)){
  const report=JSON.parse(String(row.data)),ref='task_history:'+row.id;
  const [decision]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND id>${Number(row.id)} AND type='retry_decision' AND (task_history_field(data,'report_ref')=${ref}
   OR (task_history_field(data,'group')=${report.group??null} AND (task_history_json(data)->>'count')::numeric>=${report.count??null}::numeric)) ORDER BY id DESC LIMIT 1`;
  reports.push({ref,...report,created_at:row.created_at,decision:decision?JSON.parse(decision.data):null});
 }
 return reports;
}
export async function pendingRetryReport(s:Store,taskId:string){
 for(const report of await retryContext(s,taskId)){
  if(report.decision)continue;
  const [resolved]=await s.pg.sql`SELECT id FROM task_history WHERE task_id=${taskId} AND type='retry_resolved' AND id>${Number(report.ref.split(':')[1])} AND task_history_field(data,'group')=${report.group??null}`;
  if(!resolved)return report;
 }
 return undefined;
}
export async function retryNeedsInvestigation(s:Store,taskId:string){
 return (await s.pg.sql`SELECT d.id FROM task_history d WHERE d.task_id=${taskId} AND d.type='retry_decision' AND task_history_field(d.data,'action')='investigate'
  AND NOT EXISTS(SELECT 1 FROM task_history n WHERE n.task_id=d.task_id AND n.id>d.id AND n.type IN ('retry_decision','retry_resolved') AND task_history_field(n.data,'group')=task_history_field(d.data,'group')) LIMIT 1`).length>0;
}
