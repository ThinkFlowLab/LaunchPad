import type {Store,Row} from '../storage/database.js';
import {runAgent,type AgentSpec} from '../agent/runtime.js';
import {toolArguments} from '../agent/tool-context.js';
import {TaskRecords} from '../tasks/service.js';
import {traceEvent,traceSource,traceClean} from '../tasks/trace.js';
import {taskTraceAccess} from '../memory/access.js';
import {taskConfiguration} from '../tasks/configuration.js';
import {roleExecutionSystem,roleExecutionModel} from './run.js';
import {currentRoleConfiguration,roleConfiguration} from './definition.js';
import {assertTaskRole} from '../tasks/management.js';
import {historyData} from '../storage/payloads.js';
import {appendRunEvent,leaseCurrent,updateRun} from './role-run.js';
import {randomId} from '../core/security.js';
import {lockRuntimeTask} from './repo/runtime.js';
import {oldRow,oldRows} from '../tasks/repo/shape.js';

export const firstReportMs=60*60_000,reportIntervalMs=20*60_000;
/** A threshold is about this continuous execution, never thread age or last activity. */
export function longExecutionThreshold(elapsed:number){return elapsed<firstReportMs?null:firstReportMs+Math.floor((elapsed-firstReportMs)/reportIntervalMs)*reportIntervalMs;}
export async function observeLongExecution(s:Store,task:Row,runId:string,now=Date.now()){
 const taskId=String(task.id);
 // A running role is observed every second, and almost every tick has nothing to do: no threshold is due yet, or each
 // due threshold already has its report and none awaits a decision. Those ticks are told apart by unlocked reads, so
 // they take no row lock and commit nothing; the locked transaction below re-checks everything it acts on.
 const [peek]=oldRows(await s.pg.sql`SELECT started_at FROM task_runs WHERE id=${runId} AND task_id=${taskId} AND status='running'`);
 const due=peek?longExecutionThreshold(now-Date.parse(String(peek.started_at))):null;
 if(due===null)return;
 const [counted]=await s.pg.sql`SELECT count(*)::int AS reported FROM long_execution_reports WHERE run_id=${runId} AND threshold_ms<=${due}`;
 if(Number(counted?.reported)>=(due-firstReportMs)/reportIntervalMs+1&&!(await s.pg.sql`SELECT 1 FROM long_execution_reports WHERE run_id=${runId}
   AND next_run_at<=${now} AND (state='pending' OR (state='running' AND lease_until<=${now})) LIMIT 1`).length)return;
 return s.pg.transaction(async sql=>{
 await lockRuntimeTask(s,task);
 const [found]=await sql`SELECT * FROM task_runs WHERE id=${runId} AND task_id=${taskId} AND status='running' FOR UPDATE`,run=found?oldRow(found):undefined;if(!run||(run.lease_epoch!=null&&!await leaseCurrent(s,runId,Number(run.lease_epoch),true)))return;
 const elapsed=now-Date.parse(String(run.started_at)),threshold=longExecutionThreshold(elapsed);if(threshold===null)return;
 // A delayed tick catches up each threshold. The task lock serializes reporting, and the trace and row commit together.
 for(let due=firstReportMs;due<=threshold;due+=reportIntervalMs){
  if((await sql`SELECT 1 FROM long_execution_reports WHERE run_id=${runId} AND threshold_ms=${due}`).length)continue;
  const [latest]=oldRows(await sql`SELECT id,type,created_at FROM task_history WHERE task_id=${taskId} AND run_id=${runId} AND type IN ('tool_started','tool_observation','execution_evidence','harness_event','model_request') ORDER BY id DESC LIMIT 1`);
  const tools=oldRows(await sql`SELECT id,type,created_at,task_history_field(data,'name') AS name,task_history_field(data,'call_id') AS call_id FROM task_history WHERE task_id=${taskId} AND run_id=${runId} AND type IN ('tool_started','tool_observation') ORDER BY id DESC LIMIT 12`);
  const [checkpoint]=await sql`SELECT id,type FROM task_history WHERE task_id=${taskId} AND type IN ('artifact_checkpoint','checkpoint','role_run_checkpoint') ORDER BY id DESC LIMIT 1`;
  const [handoff]=run.assignment_id?await sql`SELECT id FROM task_history WHERE task_id=${taskId} AND type='role_handoff' AND task_history_field(data,'assignment_id')=${String(run.assignment_id)} ORDER BY id DESC LIMIT 1`:[];
  const ref=await traceEvent(s,task.id,'long_execution_report',{run_id:runId,role:run.role,harness:run.harness,assignment_id:run.assignment_id,assignment_ref:handoff?'task_history:'+handoff.id:null,input_ref:handoff?'task_history:'+handoff.id:'task:'+task.id,elapsed_ms:elapsed,threshold_ms:due,
   recent_activity:latest?{ref:'task_history:'+latest.id,type:latest.type,at:latest.created_at}:null,recent_tool_refs:tools.map(r=>({ref:'task_history:'+r.id,type:r.type,at:r.created_at,name:r.name,call_id:r.call_id??null})),
   checkpoint_ref:checkpoint?'task_history:'+checkpoint.id:null,instruction:'Still running. Tool starts without matching receipts may be in flight or unknown, not cancelled. Check source refs and versions; elapsed time alone does not prove a hang.'},runId,'framework');
  await sql`INSERT INTO long_execution_reports(run_id,threshold_ms,report_ref) VALUES(${runId},${due},${ref})`;
 }
 return oldRows(await sql`SELECT * FROM long_execution_reports WHERE run_id=${runId} AND next_run_at<=${now}
   AND (state='pending' OR (state='running' AND lease_until<=${now})) ORDER BY threshold_ms LIMIT 1`)[0];
 });
}
const reportLeaseMs=15*60_000;
// Each piece of evidence offered to the decision is cut at this many characters of its JSON. The report itself names
// records by ref only (at most 12 tool records), so the evidence adds at most 15 such pieces to the task context.
const evidenceChars=6000;
const decisionName='submit_long_execution_decision';
/** A narrow control decision of the Task Manager while its normal turn awaits the worker. It does not bind/take over the
 * Manager role instance, session or lease. Its inputs/results remain in that task's durable history. No new role.
 *
 * Continue or stop is one judgement, so it is one structured model request, not an agent loop (#1256): the evidence the
 * report names is read here under the Manager's knowledge ACL and offered in the prompt, and the request's only tool is
 * the decision, which it must call. No other tool exists, so the turn cannot accept, publish, merge or change criteria. */
export async function decideLongExecution(spec:AgentSpec<any>,report:Row,isCurrent:()=>boolean|Promise<boolean>,stopRun:(reason:string)=>void|Promise<void>){
 const s=spec.store,sql=s.pg.sql,task=spec.task,taskId=String(task.id),runId=String(report.run_id),threshold=Number(report.threshold_ms);
 if(!await isCurrent())return;
 const token=randomId(),claimedAt=Date.now();
 const claimed=await s.pg.transaction(async tx=>{
  await lockRuntimeTask(s,task);
  const [run]=await tx`SELECT id,lease_epoch FROM task_runs WHERE id=${runId} AND task_id=${taskId} AND status='running' FOR UPDATE`;
  if(!run||(run.lease_epoch!=null&&!await leaseCurrent(s,runId,Number(run.lease_epoch),true)))return false;
  const [active]=await tx`SELECT 1 FROM long_execution_reports report JOIN task_runs r ON r.id=report.run_id
    WHERE r.task_id=${taskId} AND report.state='running' AND report.lease_until>${claimedAt}`;
  if(active)return false;
  return (await tx`UPDATE long_execution_reports SET state='running',lease=${token},lease_until=${claimedAt+reportLeaseMs}
    WHERE run_id=${runId} AND threshold_ms=${threshold} AND next_run_at<=${claimedAt}
      AND (state='pending' OR (state='running' AND lease_until<=${claimedAt}))`).count===1;
 });
 if(!claimed)return;
 // A task without its own role snapshot runs the project's current configuration.
 const stored=(await taskConfiguration(s,task,['roles']))?.roles;
 const controller=(stored?roleConfiguration(s,task.repository_id,stored):await currentRoleConfiguration(s,task.repository_id)).controller.role;
 const guard=async()=>{await spec.guard();await assertTaskRole(s,task,controller);if(!await isCurrent()||!(await sql`SELECT 1 FROM long_execution_reports
   WHERE run_id=${runId} AND threshold_ms=${threshold} AND lease=${token} AND lease_until>${Date.now()} AND state='running'`).length)
   throw new Error('long_execution_already_ended');};
 // Manager may read the explicitly offered computer observations, not another role's transcript, model context
 // or private memory tools. Keep the canonical observation in place and apply the Manager's knowledge ACL.
 const reportId=/^task_history:(\d+)$/.exec(String(report.report_ref))?.[1];
 const reportData=JSON.parse((reportId?(await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND id=${reportId}::bigint`)[0]?.data:undefined)||'{}');
 const readControlEvidence=async(source:string)=>{
  const match=/^task_history:(\d+)$/.exec(source);
  if(match&&reportData.recent_tool_refs?.some((r:any)=>r.ref===source)){
   const [row]=await sql`SELECT type,data FROM task_history WHERE task_id=${taskId} AND id=${match[1]!}::bigint`;
   const data=row&&JSON.parse(await historyData(s,row));
   if(row&&['tool_started','tool_observation'].includes(row.type)&&['run_command','read_file','write_file','bash','manage_background','read','edit','write','grep','find','ls'].includes(data?.name))return traceClean(data);
  }
  return traceSource(s,task.id,source,await taskTraceAccess(s,{...task,active_role:controller}));
 };
 // One piece of evidence as the request offers it: cut to a bounded size, or the reason it cannot be read.
 const offer=async(ref:unknown)=>{
  if(typeof ref!=='string'||!ref)return null;
  let raw:string;try{raw=JSON.stringify(await readControlEvidence(ref));}catch(error){return {ref,error:String((error as any).code??'evidence_unavailable')};}
  return raw.length>evidenceChars?{ref,content:raw.slice(0,evidenceChars),truncated:true,chars:raw.length}:{ref,content:raw};
 };
 const decision={type:'function',function:{name:decisionName,description:'Continue or explicitly stop this exact execution. Not a task completion decision.',
  parameters:{type:'object',properties:{action:{type:'string',enum:['continue','stop']},reason:{type:'string'},instructions:{type:'string'}},required:['action','reason'],additionalProperties:false}}};
 const valid=(value:any):value is {action:'continue'|'stop';reason:string;instructions?:string}=>['continue','stop'].includes(value?.action)&&typeof value.reason==='string'&&!!value.reason.trim()&&(value.instructions===undefined||typeof value.instructions==='string');
 try{
  const system=(await roleExecutionSystem(s,task,controller))+'\nLong execution control decision. The normal Manager coordination is waiting for this running role. Inspect the progress evidence in the request and call '+decisionName+' with continue or stop for this exact run. Time is a reporting threshold, not a failure. An evidence piece may be cut (truncated: true) or unreadable (error). You cannot accept, publish, merge or change task criteria. If the work needs adjustment, give concrete instructions for the normal Manager to apply at its next checkpoint.';
  const recentTools=[];for(const r of reportData.recent_tool_refs??[])recentTools.push(await offer(r?.ref));
  const prompt=JSON.stringify({report_ref:report.report_ref,report:await readControlEvidence(report.report_ref),task:await new TaskRecords(s).context(task.id),
   evidence:{worker_configuration:await offer('task_runs:'+report.run_id+':config'),assignment:await offer(reportData.assignment_ref),checkpoint:await offer(reportData.checkpoint_ref),recent_tools:recentTools},
   previous_decisions:oldRows(await sql`SELECT threshold_ms,state,decision_ref FROM long_execution_reports WHERE run_id=${runId} ORDER BY threshold_ms`)});
  const result=await runAgent({store:s,task:{...task,active_role:controller},onRun:async id=>{await updateRun(s,id,{kind:'manager_control'});},redactor:spec.redactor,guard,system,prompt,
   model:await roleExecutionModel(s,task,controller),requestPrefix:'manager:long-execution:'+report.run_id+':'+report.threshold_ms,modelAttempts:1,tools:[decision],
   adapter:async services=>{
    const {value}=await services.request({messages:[{role:'system',content:system},{role:'user',content:prompt}],tools:[decision],tool_choice:{type:'function',function:{name:decisionName}}},'decision');
    const call=value?.choices?.[0]?.message?.tool_calls?.[0],args=call?.function?.name===decisionName?toolArguments(call):null;
    if(!valid(args))throw new Error('invalid_long_execution_decision');
    return args;
   }});
  const current=await isCurrent();
  const applicable=await s.pg.transaction(async tx=>{
   await lockRuntimeTask(s,task);
   const [run]=await tx`SELECT status,lease_epoch FROM task_runs WHERE id=${runId} AND task_id=${taskId} FOR UPDATE`;
   const [holder]=await tx`SELECT 1 FROM long_execution_reports WHERE run_id=${runId} AND threshold_ms=${threshold}
     AND lease=${token} AND lease_until>${Date.now()} AND state='running' FOR UPDATE`;
   if(!holder)return false;
   const apply=current&&run?.status==='running'&&(run.lease_epoch==null||await leaseCurrent(s,runId,Number(run.lease_epoch),true));
   const ref=await traceEvent(s,task.id,'long_execution_decision',{run_id:runId,report_ref:report.report_ref,...result,applied:apply},task.trace_run_id,'role:'+controller,[report.report_ref]);
   await tx`UPDATE long_execution_reports SET state=${apply?'decided':'ended'},decision_ref=${ref},error=NULL,lease=NULL,lease_until=0
     WHERE run_id=${runId} AND threshold_ms=${threshold}`;
   if(apply&&result.action==='stop'&&run.lease_epoch!=null){
    const stopped=await appendRunEvent(s,{run_id:runId,lease_epoch:Number(run.lease_epoch),type:'cancel_requested',category:'cancelled',
     operation_id:'long-execution-stop:'+threshold,data:{reason:result.reason,actor:'manager',report_ref:report.report_ref,decision_ref:ref}});
    if(!stopped.accepted)throw new Error('long_execution_already_ended');
   }
   if(apply&&result.instructions)await traceEvent(s,task.id,'supplemental_instruction',{instruction:result.instructions,actor:'role:'+controller,source_ref:ref},task.trace_run_id,'role:'+controller,[ref]);
   return apply;
  });
  if(applicable&&result.action==='stop')await stopRun(result.reason);
 }catch(error){
  const ended=!await isCurrent(),code=String((error as any).code??(error as Error).message),now=Date.now();
  await s.pg.transaction(async tx=>{
   const result=await tx`UPDATE long_execution_reports SET state=${ended?'ended':'pending'},error=${code},next_run_at=${now+60_000},lease=NULL,lease_until=0
     WHERE run_id=${runId} AND threshold_ms=${threshold} AND lease=${token} AND lease_until>${now} AND state='running'`;
   if(result.count)await traceEvent(s,task.id,'long_execution_notification_fault',{run_id:runId,report_ref:report.report_ref,code,execution_continues:!ended},task.trace_run_id,'framework');
  });
 }
}
