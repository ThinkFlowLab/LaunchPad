import { interruptRoleAssignments } from '../roles/repo/runtime.js';
import { serviceHarnessBinding, withServiceHarnessTurn } from '../service-roles/repo.js';
import { configuredRedactor } from '../core/redaction.js';
import {dispatchScope,runScope} from '../storage/trajectories.js';
import {childTaskContext} from './children.js';
import { taskControllerReads, memoryAuthorize, type MemoryAccess } from '../memory/access.js';
import {executionBaseline} from '../agent/common.js';
import type { Store, Row } from '../storage/database.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { randomId, fail } from '../core/security.js';
import { historyData, historyRefBytes, logContent, modelSnapshot, resolvedTaskCandidate, runSnapshot, storedRunSnapshot, taskInput, unreadable } from '../storage/payloads.js';
import { historyBodyField, historyBodySize } from '../storage/history-bodies.js';
import { resolvedWakeEvents } from '../storage/dispatch-payloads.js';
import { appendHistory } from './repo/history.js';
import { oldRow, oldRows } from './repo/shape.js';
import { changedModelRequests } from '../models/repo.js';
import { scrubProfileData } from '../identity/profile/isolation.js';

const botVersion=(()=>{try{return process.env.BOT_VERSION||execFileSync('git',['rev-parse','HEAD'],{cwd:fileURLToPath(new URL('../../',import.meta.url)),encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{return 'unknown';}})();
const now=()=>new Date().toISOString();
const runTraceContext=new AsyncLocalStorage<{taskId:string;runId:string|null;role:string|null}>();
export function withRunTraceScope<T>(taskId:string,runId:string|null,role:string|null,fn:()=>T):T{
  return runTraceContext.run({taskId,runId,role},fn);
}
export function currentRunTrace(task:Row):{runId:string|null;role:string|null}{
  const active=runTraceContext.getStore();
  if(active&&active.taskId===String(task.id??''))return {runId:active.runId,role:active.role};
  return {runId:typeof task.trace_run_id==='string'?task.trace_run_id:null,role:typeof task.active_role==='string'?task.active_role:null};
}
export function traceClean(value:any,literal=false):any {
  if(typeof value==='string'){if(!literal&&/^[\[{]/.test(value)){try{const parsed=JSON.parse(value),clean=traceClean(parsed);if(clean===parsed)return value;return JSON.stringify(clean)===JSON.stringify(parsed)?value:JSON.stringify(clean);}catch{}}return value;}
  if(Array.isArray(value)){
    let next:any[]|undefined;
    for(let i=0;i<value.length;i++){
      const item=value[i],mapped=traceClean(item,literal);
      if(mapped!==item){if(!next)next=value.slice();next[i]=mapped;}
    }
    return next??value;
  }
  if(value&&typeof value==='object'){
    const keys=Object.keys(value);
    let out:Record<string,any>|undefined;
    for(let i=0;i<keys.length;i++){
      const k=keys[i]!;
      const drop=/^(claim_token|reasoning.*|thinking.*|base64)$/i.test(k)||(k.toLowerCase()==='analysis'&&value.role==='assistant');
      if(drop){
        if(!out){out={};for(let j=0;j<i;j++){const pk=keys[j]!;out[pk]=value[pk];}}
        continue;
      }
      const v=value[k],mapped=traceClean(v,literal||(k==='content'&&value.encoding==='utf8'));
      if(mapped!==v){
        if(!out){out={};for(let j=0;j<i;j++){const pk=keys[j]!;out[pk]=value[pk];}}
        out[k]=mapped;
      }else if(out){
        out[k]=mapped;
      }
    }
    return out??value;
  }
  return value;
}
export function retainedTextArtifact(path:string,version:string,data:Buffer,expectedBytes:number,redact:(text:string)=>string){
  const original=data.toString('utf8'),content=traceClean({encoding:'utf8',content:redact(original)}).content;
  const read_complete=data.length===expectedBytes,binary=!Buffer.from(original).equals(data),sanitized=content!==original;
  // codeql[js/weak-cryptographic-algorithm] Git object id must be SHA-1; not used for passwords, signatures or tokens.
  const blob=(bytes:Buffer)=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const captured=Buffer.from(content),matches=blob(data)===version,complete=read_complete&&!binary&&!sanitized&&matches;
  return {path,version,encoding:'utf8',content,read_complete,complete,binary,sanitized,captured_blob_sha:blob(captured),content_sha256:createHash('sha256').update(captured).digest('hex'),missing_reason:!read_complete?'blob_unavailable':binary?'binary_utf8_conversion':sanitized?'sanitized_representation':!matches?'blob_hash_mismatch':null};
}
export function traceSnapshot(value:any){
  const clean=traceClean(scrubProfileData(value)),text=JSON.stringify(clean??null),bytes=Buffer.byteLength(text),digest=createHash('sha256').update(text).digest('hex');
  // Text limits refer to raw UTF-8 content, not its JSON escaping. Valid JSON can expand sixfold.
  const artifact=clean?.encoding==='utf8'&&typeof clean.content==='string'&&typeof clean.content_sha256==='string';
  if(artifact){const contentBytes=Buffer.byteLength(clean.content),within=contentBytes<=2*1024*1024&&bytes<=16*1024*1024;
    if(within)return JSON.stringify({schema_version:1,sha256:digest,original_bytes:bytes,content_bytes:contentBytes,complete:true,data:clean});
    const {content,...metadata}=clean;
    return JSON.stringify({schema_version:1,sha256:digest,original_bytes:bytes,content_bytes:contentBytes,complete:false,missing_reason:'capture_limit_exceeded',data:{...metadata,complete:false,body_omitted:true,content_preview:content.slice(0,32000),missing_reason:'capture_limit_exceeded'}});
  }
  return JSON.stringify({schema_version:1,sha256:digest,original_bytes:bytes,complete:bytes<=2*1024*1024,
    ...(bytes<=2*1024*1024?{data:clean}:{preview:text.slice(0,64000),missing_reason:'capture_limit_exceeded'})});
}

/** Read-only poll and liveness calls of a runner never become timeline rows (#1266). */
const unrecordedOperations=new Set(['workspace_agent_poll','workspace_harness_poll','workspace_agent_live','workspace_agent_runtime']);
/**
 * The timeline row of a runner call's state change: it names the call, its state and whether it had a result then
 * (#1459); historyData() reads the rest from task_tools. `request` is the call's stored request text.
 */
export async function traceOperation(store:Store,taskId:string,call:{id:string;state:string;request:string;result:boolean}){
  let type='';try{const request=JSON.parse(call.request);type=String(request?.request?.type??request?.type??'');}catch{}
  if(unrecordedOperations.has(type))return;
  await appendHistory(store,taskId,'operation',JSON.stringify({$operation:call.id,state:call.state,result:call.result}),{sourceRef:'task_tools:'+call.id});
}
/** The timeline row of a GitHub write's state change, with the write's request and response as they were then. */
export async function tracePublication(store:Store,effect:{id:string;task_id:string;kind:string;state:string;request:string;response:string|null}){
  const data=traceSnapshot(configuredRedactor(store).clean({operation_id:effect.id,kind:effect.kind,state:effect.state,request:effect.request,response:effect.response}));
  await appendHistory(store,effect.task_id,'publication',data,{sourceRef:'github_effects:'+effect.id});
}
/** The timeline row of a finished model request of a task. */
export async function traceModelRequest(store:Store,request:{id:string;task_id:string;run_id?:string|null;state:string;http_status:number|null;finished_at:string}){
  await appendHistory(store,request.task_id,'model_request',JSON.stringify({request_id:request.id,state:request.state,http_status:request.http_status,
    request_source:'model_requests:'+request.id+':request',response_source:'model_requests:'+request.id+':response'}),
    {runId:request.run_id??null,sourceRef:'model_requests:'+request.id,createdAt:request.finished_at});
}
/** Records an administrator's action on a task (the audit) with its `intervention` row on the task's timeline. */
export async function auditTask(store:Store,user:string,action:string,taskId:string,repositoryId:string|null){
  store.audit(user,action,taskId,repositoryId);
  await appendHistory(store,taskId,'intervention',JSON.stringify({action,resource_id:taskId}),{actor:'user:'+user,repositoryId});
}

/**
 * Appends an event to a task's timeline, or to the record of what else runs like a task: a dispatch event's
 * trajectory, a service harness session, a role conversation turn. Returns the event's reference. `at` is when the
 * event happened, for a caller that records it later (a queued write); a task's timeline row is dated by it.
 */
export async function traceEvent(
  store: Store,
  taskId: string,
  type: string,
  data: any,
  runId?: string | null,
  actor = 'framework',
  causedBy: string[] = [],
  at?: Date,
  options?: { repositoryId?: string | null; reuseTransaction?: boolean },
): Promise<string> {
  data = scrubProfileData(data);
  if (typeof taskId === 'string' && taskId.startsWith('dispatch:')) {
    data = configuredRedactor(store).clean(data);
    const [eventId, attempt] = taskId.slice(9).split(':');
    const [event] = await store.pg.sql`SELECT id,repository_id,attempts FROM dispatch_events WHERE id=${eventId!}`;
    if (event) { const ref = store.trajectories.append(dispatchScope(String(event.repository_id), String(event.id), Number(attempt ?? event.attempts)), 'event', randomId(), { type, data: traceClean(data), actor, caused_by: causedBy }); await store.trajectories.indexed(ref); return ref; }
  }
  if (typeof taskId === 'string' && taskId.startsWith('consolidation:')) {
    return 'consolidation_event:' + taskId.slice(14);
  }
  if (options?.repositoryId !== undefined && options.repositoryId !== null) {
    const repository = String(options.repositoryId);
    data = configuredRedactor(store, repository).clean(data);
    return 'task_history:' + await appendHistory(store, taskId, type, JSON.stringify(traceClean(data)), {
      runId: runId ?? null,
      actor,
      causedBy,
      repositoryId: repository,
      reuseTransaction: options.reuseTransaction,
      ...(at ? { createdAt: at.toISOString() } : {}),
    });
  }
  // In the caller's transaction, which may have just created the task.
  const [task] = await store.pg.sql`SELECT repository_id FROM tasks WHERE id=${String(taskId)}`;
  const repository = task ? String(task.repository_id) : undefined;
  data = configuredRedactor(store, repository).clean(data);
  if (!task) {
    const binding = serviceHarnessBinding(String(taskId)), created = at?.getTime() ?? Date.now();
    if (binding) return await withServiceHarnessTurn(store, binding, String(taskId), async () => {
      const payload = store.secrets.seal({ data: traceClean(data), actor, caused_by: causedBy }, 'service-harness:' + binding);
      const [event] = await store.pg.sql`INSERT INTO service_harness_events(session_id,type,payload,created_at)
        VALUES(${binding},${type},${payload},${created}) RETURNING id`;
      return 'service_harness_event:' + event!.id;
    });
    const [turn] = await store.pg.sql`SELECT state FROM role_conversation_turns WHERE id=${String(taskId)}`;
    if (turn) {
      if (turn.state !== 'running') return 'conversation_event:unavailable';
      return await withConversationTurn(store, String(taskId), undefined, async () => {
        const payload = store.secrets.seal({ data: traceClean(data), actor, caused_by: causedBy }, 'conversation-event:' + taskId + ':' + type);
        const [event] = await store.pg.sql`INSERT INTO role_conversation_events(turn_id,type,payload,created_at)
          VALUES(${String(taskId)},${type},${payload},${created}) RETURNING id`;
        return 'conversation_event:' + event!.id;
      });
    }
  }
  return 'task_history:' + await appendHistory(store, taskId, type, JSON.stringify(traceClean(data)), {
    runId: runId ?? null,
    actor,
    causedBy,
    repositoryId: repository,
    reuseTransaction: options?.reuseTransaction,
    ...(at ? { createdAt: at.toISOString() } : {}),
  });
}
export async function beginRun(store:Store,task:Row,kind:string,config:any){
  if(!task.id)return null;
  const run=await store.pg.transaction(async sql=>{
    const [found]=await sql`SELECT * FROM tasks WHERE id=${String(task.id)}`;if(!found)return null;
    const t=oldRow(found),r=oldRow((await sql`SELECT * FROM task_records WHERE task_id=${String(task.id)}`)[0]!);
    const candidate=JSON.parse(String(r.candidate||'null')),[project]=oldRows(await sql`SELECT * FROM project_context WHERE repository_id=${String(t.repository_id)}`);
    const [previous]=await sql`SELECT id, CASE WHEN octet_length(context_snapshot)<=1024 THEN context_snapshot END AS context FROM task_runs
      WHERE task_id=${String(task.id)} ORDER BY seq DESC LIMIT 1`;
    const [previousOfKind]=await sql`SELECT id FROM task_runs WHERE task_id=${String(task.id)} AND kind=${kind} ORDER BY seq DESC LIMIT 1`;
    const [execution]=await sql`SELECT revision FROM task_execution_configs WHERE task_id=${String(task.id)}`;
    const run={id:randomId(),task_id:task.id,kind,attempt:t.attempt,revision:r.revision,candidate_id:candidate?.id??null};
    const input=JSON.parse(String(t.input||'{}'));
    const contextSnapshot=traceSnapshot({context_files:task.trace_context??{},input_candidate:candidate,contract:JSON.parse(String(r.contract)),input,project:project?{...project,facts:JSON.parse(String(project.facts))}:null,source_sha:executionBaseline(t),object_head_sha:t.head_sha,workspace_id:t.workspace_id,recovery:input?.recovery??null});
    const configSnapshot=traceSnapshot({...configuredRedactor(store,t.repository_id as string).clean(config),execution_revision:execution?.revision??null,bot_version:botVersion,node_version:process.version,platform:process.platform,environment:oldRows(await sql`SELECT generation,state,revision FROM project_environments WHERE repository_id=${String(t.repository_id)}`)[0]??null});
    // The snapshots go to the run's trajectory file (#1403). A context unchanged since the task's latest run shares that
    // run's record; octet_length reads only the record header, so a latest run still holding its whole snapshot costs nothing.
    const scope=t.repository_id?runScope(String(t.repository_id),String(task.id),run.id):null;
    const context=await storedRunSnapshot(store,scope,'task_runs:'+run.id+':context',contextSnapshot,previous?.context),configured=await storedRunSnapshot(store,scope,'task_runs:'+run.id+':config',configSnapshot);
    await sql`INSERT INTO task_runs (id, task_id, kind, attempt, revision, candidate_id, parent_run_id, previous_run_id, started_at, status, context_snapshot, config_snapshot)
      VALUES (${run.id}, ${String(task.id)}, ${kind}, ${Number(t.attempt)}, ${Number(r.revision)}, ${candidate?.id??null}, ${(task.trace_run_id as string)??null},
        ${previousOfKind?.id??null}, now(), 'running', ${context}, ${configured})`;
    await traceEvent(store,String(task.id),'run_started',{...run,parent_run_id:task.trace_run_id??null,previous_run_id:previousOfKind?.id??null},run.id);
    return run;
  });
  return run;
}
export async function endRun(store:Store,run:Row|null,status:string,reason?:string){if(!run)return;
  await store.pg.transaction(async sql=>{
    const ended=await sql`UPDATE task_runs SET ended_at=now(),status=${status},stop_reason=${reason??null} WHERE id=${String(run.id)} AND status='running' RETURNING id`;
    if(!ended.length)return;
    await traceEvent(store,String(run.task_id),'run_ended',{run_id:run.id,status,reason:reason??null},String(run.id));
  });
  // The run's trajectory file gets its record count, size and last hash once the run's end committed.
  await store.pg.afterCommit(()=>store.trajectories.close('run:'+run.id));
}
/**
 * Ends the runs a process that is gone left running: at the start (no `taskIds`) every running run of a task that no
 * live engine instance holds a claim on, later the runs of the tasks whose claims were just recovered.
 */
export async function interruptRuns(store:Store,taskIds?:string[]){
  const sql=store.pg.sql;
  const runs=taskIds?await sql`SELECT id, task_id FROM task_runs WHERE status='running' AND task_id=ANY(${taskIds})`
    :await sql`SELECT id, task_id FROM task_runs r WHERE status='running' AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=r.task_id)`;
  for(const r of oldRows(runs)){
    await endRun(store,r,'interrupted','engine_restart');
    const open=await sql`UPDATE model_requests SET finished_at=${new Date()},state='interrupted' WHERE run_id=${String(r.id)} AND finished_at IS NULL RETURNING id`;
    await changedModelRequests(store,open.map(row=>row.id));
  }
  const recovering=taskIds??(await sql`SELECT DISTINCT a.task_id FROM role_assignments a WHERE a.status='running'
    AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=a.task_id)`).map(row=>String(row.task_id));
  await interruptRoleAssignments(store,recovering,taskIds===undefined);
  // A restart can reclaim an expired conversation lease, while another process may still be renewing its own.
  if(taskIds)return;
  await store.pg.transaction(async tx=>{
    const now=Date.now();
    const expired=(await tx`SELECT id FROM role_conversations c WHERE lease_until<=${now}
      AND (lease IS NOT NULL OR EXISTS(SELECT 1 FROM role_conversation_turns t WHERE t.conversation_id=c.id AND t.state='running'))
      ORDER BY id FOR UPDATE SKIP LOCKED`).map(row=>String(row.id));
    if(!expired.length)return;
    await tx`UPDATE role_conversation_turns SET state='interrupted',error='engine_restart',updated_at=${now}
      WHERE conversation_id=ANY(${expired}) AND state='running'`;
    await tx`UPDATE role_conversations SET lease=NULL,lease_until=0 WHERE id=ANY(${expired})`;
  });
}
async function tracePermissions(store:Store,taskId:string,access?:MemoryAccess){
  const repo=(await store.pg.sql`SELECT repository_id FROM tasks WHERE id=${taskId}`)[0]?.repository_id;
  const manager=await taskControllerReads(store,taskId,access);
  const permitRun=(runId:string|undefined)=>{if(manager||!access||!runId)return;if(!access.role)memoryAuthorize(access,repo,true);};
  return {repo,permitRun};
}
const capturedSource=(value:any)=>value?.schema_version===1&&typeof value.sha256==='string'?traceClean(value):JSON.parse(traceSnapshot(value));
async function readRunSnapshot(store:Store,stored:string,kind:string){
  let snapshot:string;try{snapshot=await runSnapshot(store,stored);}catch(error){return unreadable(error);}
  // The context keeps the candidate as stored, file lists as blob references (#1403); a reader gets them back whole.
  const value=JSON.parse(snapshot);if(kind==='context'&&value?.data?.input_candidate)try{value.data.input_candidate=resolvedTaskCandidate(store,value.data.input_candidate);}catch(error){return unreadable(error);}
  // The input keeps its values over 2 KiB as blobs (#1403); a reader gets them back like the task's own readers do.
  if(kind==='context'&&value?.data)try{
    if(value.data.input&&typeof value.data.input==='object')value.data.input=await resolvedWakeEvents(store,taskInput(store,value.data.input));
    if(Object.hasOwn(value.data,'recovery'))value.data.recovery=taskInput(store,{recovery:value.data.recovery}).recovery;
  }catch(error){return unreadable(error);}
  return traceClean(value);
}
export async function traceSource(store:Store,taskId:string,source:string,access?:MemoryAccess):Promise<any>{
  const sql=store.pg.sql;
  const {repo,permitRun}=await tracePermissions(store,taskId,access);
  const safe=(value:any)=>traceClean(value);
  if(source==='task:'+taskId){
    const [task]=oldRows(await sql`SELECT id,repository_id,kind,status,phase,attempt,priority,queue_seq,head_sha,source_task_id,updated_at FROM tasks WHERE id=${taskId}`);
    const [record]=oldRows(await sql`SELECT contract,revision,candidate,acceptance FROM task_records WHERE task_id=${taskId}`);
    if(task&&record)return JSON.parse(traceSnapshot({mutable:true,task,revision:record.revision,contract:JSON.parse(String(record.contract)),candidate_id:JSON.parse(String(record.candidate||'null'))?.id??null,acceptance:JSON.parse(String(record.acceptance||'null'))}));
  }
  const contract=/^contract:revision:(\d+)$/.exec(source);if(contract){
    if(Number(contract[1])>2147483647)fail(404,'trace_source_not_found');
    const [event]=await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='contract' AND task_history_field(data,'revision')=${String(Number(contract[1]))} ORDER BY id DESC LIMIT 1`;
    if(event)return JSON.parse(traceSnapshot(JSON.parse(event.data)));
    const [current]=oldRows(await sql`SELECT contract,revision FROM task_records WHERE task_id=${taskId} AND revision=${Number(contract[1])}`);
    if(current)return JSON.parse(traceSnapshot({revision:current.revision,contract:JSON.parse(String(current.contract))}));fail(404,'trace_source_not_found');}

  const memory=/^project_memories:([^:]+):(\d+)$/.exec(source);
  if(memory){
    if(!access?.actor || Number(memory[2])>2147483647)fail(404,'trace_source_not_found');
    memoryAuthorize(access,repo);
    const [row]=await sql`SELECT m.id,m.repository_id,m.fact_key,m.revision AS current_revision,v.revision,v.data
      FROM project_memory_versions v JOIN project_memories m ON m.id=v.memory_id
      WHERE m.repository_id=${String(repo)} AND m.id=${memory[1]!} AND v.revision=${Number(memory[2])}`;
    if(row){
      let parsed:any={};try{parsed=JSON.parse(row.data);}catch{}
      return JSON.parse(traceSnapshot({id:row.id,repository_id:row.repository_id,key:row.fact_key,revision:row.revision,current_revision:row.current_revision,historical:row.revision!==row.current_revision,...parsed}));
    }
    fail(404,'trace_source_not_found');
  }
  const model=/^model_requests:([^:]+):(request|response)$/.exec(source);
  if(model){const [row]=await sql`SELECT run_id,${sql(model[2]+'_snapshot')},${sql(model[2]+'_ref')} FROM model_requests WHERE id=${model[1]!} AND task_id=${taskId}`;permitRun(row?.run_id);
    let snapshot:string|null;try{snapshot=row?await modelSnapshot(store,row,model[2] as 'request'|'response'):null;}catch(error){return unreadable(error);}
    return snapshot?safe(JSON.parse(snapshot)):{complete:false,missing_reason:'not_captured_or_unavailable'};}
  const h=/^task_history:(\d+)$/.exec(source);if(h && Number.isSafeInteger(Number(h[1]))){const [row]=oldRows(await sql`SELECT data,run_id,type FROM task_history WHERE id=${h[1]!} AND task_id=${taskId}`);if(row){if(!runFreeHistory.has(String(row.type)))permitRun(row.run_id as string);
    try{return capturedSource(JSON.parse(await historyData(store,row)));}catch(error){return unreadable(error);}}}
  // A role run snapshot of this task's project: what a run was configured with, by its content hash.
  const role=/^role_snapshots:([a-f0-9]{64})$/.exec(source);if(role){const [row]=await sql`SELECT s.snapshot FROM role_snapshots s JOIN tasks t ON t.repository_id=s.repository_id WHERE t.id=${taskId} AND s.id=${role[1]!}`;if(row)return safe(JSON.parse(row.snapshot));}
  const run=/^task_runs:([^:]+):(context|config)$/.exec(source);if(run){permitRun(run[1]);
    const [row]=await sql`SELECT ${sql(run[2]+'_snapshot')} AS snapshot FROM task_runs WHERE id=${run[1]!} AND task_id=${taskId}`;
    if(row)return await readRunSnapshot(store,row.snapshot,run[2]!);}
  const entity=/^(task_tools|task_logs|github_effects):/.test(source);if(entity){
    const [row]=oldRows(await sql`SELECT id,data,run_id,type FROM task_history WHERE task_id=${taskId} AND source_ref=${source} ORDER BY id DESC LIMIT 1`);
    if(row){permitRun(row.run_id as string);
    let data:string;try{data=await historyData(store,row);}catch(error){return {...unreadable(error),source_event_id:'task_history:'+row.id};}
    return {...capturedSource(JSON.parse(data)),source_event_id:'task_history:'+row.id};}
    // New task_logs rows are no longer duplicated into task_history (#1266); resolve task_logs:<id> directly.
    if(source.startsWith('task_logs:')){const [logRow]=oldRows(await sql`SELECT id,content,content_ref,run_id FROM task_logs WHERE id=${source.slice('task_logs:'.length)} AND task_id=${taskId}`);if(logRow){permitRun((logRow.run_id as string)??undefined);
      let raw:string;try{raw=await logContent(store,logRow);}catch(error){return unreadable(error);}
      let parsed:unknown;try{parsed=JSON.parse(raw);}catch{parsed=raw;}
      return capturedSource(parsed);}}}
  fail(404,'trace_source_not_found');
}
/** Timeline types any reader of the task may open; the others belong to their run's role. */
const runFreeHistory=new Set(['long_execution_report','long_execution_decision','long_execution_notification_fault','merge_checks','retry_failure','retry_report','retry_decision','retry_resolved','retry_evidence','role_result','role_candidate','role_handoff','execution_evidence','acceptance_evidence','memory_read','memory_search','repository_evolved','publication','publication_decision','merge_requested','merge_version_context','merge_queue','version_reference','version_comparison','integration_result','integration_requested','integration_decision','acceptance_evaluated','branch_pushed','pr_written','event_subscribed','event_woken','event_subscription_woken','event_subscription_timed_out','event_subscription_cancelled','pr_settlement_skipped','delivery','task_continued']);
export async function taskTrace(store:Store,taskId:string,url:URL,section:string,access?:MemoryAccess){
  const sql=store.pg.sql;
  // Reuse rows from the task-scoped page. Checking each reference again would re-query the task and row for every event.
  let permissions: Awaited<ReturnType<typeof tracePermissions>> | undefined;
  const sourceView=async(runId:string|undefined,read:()=>Promise<any>)=>{try{
    permissions??=await tracePermissions(store,taskId,access);
    permissions.permitRun(runId);
    return await read();}catch(error){if(['trace_role_private','capability_forbidden'].includes((error as any).code))return {complete:false,missing_reason:'role_private'};throw error;}};
  if(section==='runs'){
    const after=Number(url.searchParams.get('after')??0),limit=Number(url.searchParams.get('limit')??20);if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100)fail(400,'invalid_pagination');
    const rows=oldRows(await sql`SELECT seq AS sequence,* FROM task_runs WHERE task_id=${taskId} AND seq>${after} ORDER BY seq LIMIT ${limit+1}`),more=rows.length>limit;rows.splice(limit);
    const runs=[];
    for(const r of rows){const {context_snapshot,config_snapshot,seq,...metadata}=r;
      runs.push({...metadata,context_source:'task_runs:'+r.id+':context',config_source:'task_runs:'+r.id+':config',...(url.searchParams.get('include_snapshots')==='1'?{context_snapshot:await sourceView(String(r.id),()=>readRunSnapshot(store,String(context_snapshot),'context')),config_snapshot:await sourceView(String(r.id),()=>readRunSnapshot(store,String(config_snapshot),'config'))}:{})});}
    return {runs,next_after:more?rows.at(-1)!.sequence:null,coverage:{legacy_runs_not_reconstructed:true}};
  }
  if(section==='source')return {source:await traceSource(store,taskId,url.searchParams.get('ref')||'',access)};
  if(section==='lineage'){
    const links=async(column:'task_id'|'parent_id')=>oldRows(await sql`SELECT f.*,
      (SELECT h.id FROM task_history h WHERE h.task_id=f.parent_id AND h.type='acceptance'
        AND task_history_field(h.data,'candidate_id')=f.candidate_id
        AND coalesce(task_history_json(h.data)->'followups','[]'::jsonb) ? f.task_id ORDER BY h.id LIMIT 1) AS acceptance_event_id
      FROM task_followups f WHERE ${sql(column)}=${taskId}`);
    return {decomposition:await childTaskContext(store,taskId),parents:await links('task_id'),children:await links('parent_id'),
      acceptances:(await sql`SELECT id,data FROM task_history WHERE task_id=${taskId} AND type='acceptance' ORDER BY id`).map(r=>({source:'task_history:'+r.id,data:JSON.parse(r.data)}))};
  }
  const limit=Number(url.searchParams.get('limit')??50),after=Number(url.searchParams.get('after')??0);
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(after)||after<0)fail(400,'invalid_pagination');
  const filters=[sql`task_id=${taskId} AND id>${after}`];
  for(const column of ['run_id','type'] as const){const v=url.searchParams.get(column);if(v)filters.push(sql`${sql(column)}=${v}`);}
  for(const field of ['revision','candidate_id'] as const){const value=url.searchParams.get(field);if(value){
    if(field==='revision'&&(!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>2147483647))fail(400,'invalid_task_revision');
    const text=field==='revision'?String(Number(value)):value;
    filters.push(field==='revision'
      ?sql`(task_history_field(data,'revision')=${text} OR run_id IN (SELECT id FROM task_runs WHERE revision=${Number(text)} AND task_id=${taskId}))`
      :sql`(task_history_field(data,'candidate_id')=${text} OR run_id IN (SELECT id FROM task_runs WHERE candidate_id=${text} AND task_id=${taskId}) OR (type='candidate' AND task_history_field(data,'id')=${text}))`);}}
  const where=filters.reduce((all,filter)=>sql`${all} AND ${filter}`);
  const rows=oldRows(await sql`SELECT id,task_id,type,created_at,run_id,actor,source_ref,caused_by,schema_version,length(data) AS body_chars,
    CASE WHEN length(data)<=8192 OR type='candidate' AND length(data)<=65536 THEN data END AS data FROM task_history WHERE ${where} ORDER BY id LIMIT ${limit+1}`),more=rows.length>limit;rows.splice(limit);
  // Count the original body for referenced history. Larger bodies are left to the source view. For candidates, the
  // header carries the original length and, when applicable, the nested blob estimate used for the 64 KiB read limit.
  for(const r of rows){
    if(!r.data)continue;
    const size=historyBodySize(String(r.data));
    if(size){
      r.body_chars=size.characters;
      if(size.candidateRefSize===undefined){
        if((size.utf16??size.characters)>8192)r.data=null;
        continue;
      }
    }
    const bytes=size?.candidateRefSize??await historyRefBytes(store,r);
    if(bytes===null){if(String(r.data).length>8192)r.data=null;continue;}
    if(bytes>65536){r.body_chars=bytes;r.data=null;continue;}
    try{const expanded=await historyData(store,r);r.body_chars=expanded.length;if(expanded.length>8192)r.data=null;}catch{r.data=null;}}
  const events=[];
  const readEvent=async(r:typeof rows[number])=>sourceView(runFreeHistory.has(String(r.type))?undefined:r.run_id as string,async()=>{
    try{return capturedSource(JSON.parse(await historyData(store,r)));}catch(error){return unreadable(error);}
  });
  for(const r of rows)events.push({...r,event_id:'task_history:'+r.id,data:r.data&&url.searchParams.get('include_data')==='1'?(await readEvent(r)).data??{body_omitted:true,missing_reason:'role_private'}:{body_omitted:true,source:'task_history:'+r.id,characters:r.body_chars},caused_by:JSON.parse(String(r.caused_by))});
  return {events,next_after:more?rows.at(-1)!.id:null,coverage:{legacy_run_links_may_be_missing:true}};
}
import { withConversationTurn } from '../roles/repo/conversations.js';
