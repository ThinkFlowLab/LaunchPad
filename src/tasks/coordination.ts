import type {Store,Row} from '../storage/database.js';
import { storedInput, taskInput } from '../storage/payloads.js';
import { historyBody } from '../storage/history-bodies.js';
import {fail,type Json} from '../core/security.js';
import {pgScope,type Actor} from '../app/auth.js';
import {traceEvent} from './trace.js';
import {TaskRecords} from './service.js';
import {expr,readTask,updateTask} from './repo/tasks.js';
import {oldRows} from './repo/shape.js';

/**
 * The advisory Task Coordinator flow is retired (#1218); its historical tables are dropped with the task tables' move to
 * PostgreSQL. Active cross-task primitives retained for Manager: `list_project_tasks`, `read_project_task`, and `wait_for_tasks`.
 */

const text=(v:any,max=8000)=>typeof v==='string'&&!!v.trim()&&v.length<=max;

/** The stored input of a task, as PostgreSQL has it (in the caller's transaction, if any). */
const inputOf=async(s:Store,id:string)=>taskInput(s,(await readTask(s,id))?.input);

/** Only declared task dependencies are checked; no project inactivity polling. */
export async function coordinationDependencies(s:Store,id:string){
 const sql=s.pg.sql,dependencies=[];
 for(const d of (await inputOf(s,id)).coordination_wait_for??[]){
  const [t]=await sql`SELECT t.status,
    EXISTS(SELECT 1 FROM task_records r WHERE r.task_id=t.id AND r.acceptance::jsonb->>'outcome' IN ('pass','pass_with_issues')
      AND r.acceptance::jsonb->>'candidate_id'=r.candidate::jsonb->>'id' AND r.acceptance::jsonb->'revision'=to_jsonb(r.revision)) AS accepted,
    EXISTS(SELECT 1 FROM task_merge_requests m WHERE m.task_id=t.id AND m.state='merged') OR EXISTS(SELECT 1 FROM task_history h WHERE h.task_id=t.id AND h.type='repository_evolved') AS merged
   FROM tasks t WHERE t.id=${String(d.task_id)}`;
  dependencies.push({...d,status:t?.status??'missing',ready:d.condition==='merged'?!!t?.merged:!!t?.accepted&&['completed','succeeded','pr_opened'].includes(t.status),blocked:!t||['failed','cancelled','superseded','needs_replan','needs_help'].includes(t.status)});
 }
 return dependencies;
}

export async function waitForCoordinatedTasks(s:Store,task:Row,a:any){
 if(!a||!Array.isArray(a.task_ids)||!a.task_ids.length||a.task_ids.length>20||!['delivered','merged'].includes(a.condition)||!text(a.reason))return {error:'invalid_coordination_dependency'};
 return s.pg.transaction(async sql=>{
  // Serialize the graph, not just the source row. Under READ COMMITTED each walk sees the previous writer.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'coordination:'+task.repository_id},0))`;
  const current=await readTask(s,task.id,true);
  if(!current||current.repository_id!==task.repository_id)return {error:'coordination_task_out_of_scope'};
  for(const id of a.task_ids)if(typeof id!=='string'||id===task.id||!(await s.pg.sql`SELECT id FROM tasks WHERE id=${id} AND repository_id=${task.repository_id}`).length)return {error:'coordination_task_out_of_scope'};
  const seen=new Set<string>(),walk=async(id:string):Promise<boolean>=>{if(id===task.id)return true;if(seen.has(id))return false;seen.add(id);
   for(const d of (await inputOf(s,id)).coordination_wait_for??[])if(await walk(d.task_id))return true;return false;};
  for(const id of a.task_ids)if(await walk(id))return {error:'coordination_dependency_cycle'};
  const input=taskInput(s,current.input);
  await updateTask(s,task.id,{input:await storedInput(s,{...input,coordination_wait_for:[...new Set(a.task_ids)].map(task_id=>({task_id,condition:a.condition}))},String(task.repository_id))});
  await traceEvent(s,task.id,'coordination_dependency',{task_ids:a.task_ids,condition:a.condition,reason:a.reason},task.trace_run_id,'role:manager');
  return {waiting:(await coordinationDependencies(s,task.id)).some((d:any)=>!d.ready)};
 });
}

/** Read-only view of declared task dependencies. */
export async function coordinationContext(s:Store,id:string){
 return {waiting_dependencies:await coordinationDependencies(s,id)};
}

const tool=(name:string,description:string,properties:any,required:string[])=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});

export const coordinationTools=[
 tool('wait_for_tasks','Persist a concrete dependency wait and release this execution slot. Other tasks keep running. Only same-project tasks; cycles rejected.',{task_ids:{type:'array',items:{type:'string'}},condition:{type:'string',enum:['delivered','merged']},reason:{type:'string'}},['task_ids','condition','reason']),
 tool('list_project_tasks','List same-project task IDs, summaries, statuses and revisions; read-only.',{},[]),
 tool('read_project_task','Inspect same-project tasks read-only. Omit task_id to page same-project tasks (10/page). Pass task_id to read a compact task summary and paginated event index, or pass ref (contract:revision:<n> or task_history:<id>) to read exact records in 8000-character pages.',{task_id:{type:'string'},offset:{type:'integer'},ref:{type:'string'},type:{type:'string'}},[])
];

/** Small authoritative index; large evidence is disclosed only by scoped, bounded reads. */
export async function coordinationTaskSummary(s:Store,id:string){
 const r=await new TaskRecords(s).get(id),t=(await s.pg.sql`SELECT status,phase,summary FROM tasks WHERE id=${id}`)[0]!;
 const short=(v:any,n=1200)=>typeof v==='string'&&v.length>n?{excerpt:v.slice(0,n),truncated:true}:v;
 return {
  id,status:t.status,phase:t.phase,summary:short(t.summary,300),revision:r.revision,contract_ref:'contract:revision:'+r.revision,
  goal:short(r.contract?.goal),criteria:r.contract?.criteria?.slice(0,6).map((v:any)=>short(v,300)),criteria_count:r.contract?.criteria?.length,
  constraints:r.contract?.constraints?.slice(0,5).map((v:any)=>short(v,300)),scope:r.contract?.scope?.slice(0,10),
  instruction:'Index excerpts only; read contract_ref for complete criteria, constraints and scope before deciding.',
  candidate:r.candidate?{id:r.candidate.id,revision:r.candidate.revision,artifacts:r.candidate.artifacts.slice(0,5).map(a=>({kind:a.kind,reference:short(a.reference,300),version:a.version}))}:null,
  acceptance:r.acceptance?{outcome:r.acceptance.outcome,reason:short(r.acceptance.reason)}:null,
  recent_events:oldRows(await s.pg.sql`SELECT id,type,created_at FROM task_history WHERE task_id=${id} ORDER BY id DESC LIMIT 6`).map(r=>({...r,ref:'task_history:'+r.id})),
 };
}

export async function readCoordinationEvidence(s:Store,ids:string[],a:any){
 if(!ids.includes(a?.task_id))return {error:'coordination_task_out_of_scope'};
 const offset=Number.isSafeInteger(a.offset)&&a.offset>=0?a.offset:0;
 if(a.ref){
  const contract=/^contract:revision:(\d+)$/.exec(a.ref);
  if(contract){
   const r=await new TaskRecords(s).get(a.task_id);
   if(r.revision!==Number(contract[1]))return {error:'coordination_contract_revision_changed',current_revision:r.revision};
   const data=JSON.stringify(r.contract);
   return {ref:a.ref,content:data.slice(offset,offset+8000),offset,next_offset:offset+8000<data.length?offset+8000:null,total_chars:data.length};
  }
  const match=/^task_history:(\d+)$/.exec(a.ref);
  const [row]=match && Number.isSafeInteger(Number(match[1])) ? await s.pg.sql`SELECT id,type,data FROM task_history WHERE id=${Number(match[1])} AND task_id=${a.task_id}`:[];
  if(!row)return {error:'coordination_evidence_not_found'};
  const data=historyBody(s,row.data);
  return {ref:a.ref,type:row.type,content:data.slice(offset,offset+8000),offset,next_offset:offset+8000<data.length?offset+8000:null,total_chars:data.length};
 }
 const sql=s.pg.sql;
 const rows=oldRows(await sql`SELECT id,type,created_at FROM task_history WHERE task_id=${a.task_id} ${a.type!=null?sql`AND type=${String(a.type)}`:sql``} ORDER BY id DESC LIMIT 11 OFFSET ${offset}`);
 return {task:await coordinationTaskSummary(s,a.task_id),events:rows.slice(0,10).map(r=>({...r,ref:'task_history:'+r.id})),next_offset:rows.length>10?offset+10:null};
}

/** Same-project read-only task query exposed to Manager as `read_project_task`. */
export async function readProjectTask(s:Store,repositoryId:string,a:any){
 const sql=s.pg.sql;
 if(!a?.task_id){
  const offset=Number.isSafeInteger(a?.offset)&&a.offset>=0?a.offset:0;
  const rows=oldRows(await sql`SELECT t.id,t.summary,t.status,t.object_number,substr(r.contract->>'goal',1,500) AS goal FROM tasks t LEFT JOIN task_records r ON r.task_id=t.id WHERE t.repository_id=${repositoryId} ORDER BY t.created_at DESC,t.id LIMIT 11 OFFSET ${offset}`);
  return {tasks:rows.slice(0,10),next_offset:rows.length>10?offset+10:null};
 }
 if(typeof a.task_id!=='string'||!(await sql`SELECT id FROM tasks WHERE id=${a.task_id} AND repository_id=${repositoryId}`).length)return {error:'coordination_task_out_of_scope'};
 return readCoordinationEvidence(s,[a.task_id],a);
}

/** Wakes tasks waiting on declared `wait_for_tasks` dependencies once ready or blocked, and unblocks any pre-#1218 advisory waits. */
export async function resumeCoordinatedTasks(s:Store,active:(id:string)=>boolean){
 for(const {id,repository_id} of await s.pg.sql`SELECT id,repository_id FROM tasks WHERE status='waiting_coordination'`){
  if(active(id))continue;
  await s.pg.transaction(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'coordination:'+repository_id},0))`;
   const t=await readTask(s,id,true);
   if(!t||t.status!=='waiting_coordination'||t.error_code==='task_children_pending'||active(id))return;
   const dependencies=await coordinationDependencies(s,id);
   if(dependencies.some(d=>!d.ready)&&!dependencies.some(d=>d.blocked))return;
   const input=taskInput(s,t.input);
   const changed=dependencies.length>0||'coordination_update' in input;
   if(dependencies.length){
    input.coordination_wait_for=[];
    input.coordination_dependency_result=dependencies;
   }else delete input.coordination_update;
   const resumed=await updateTask(s,id,{...(changed?{input:await storedInput(s,input,String(repository_id))}:{}),status:'queued',phase:'model',error_code:null,next_run_at:0,
    attempt:expr(sql=>sql`attempt+1`),updated_at:new Date().toISOString()});
   const reason=dependencies.length?'Declared task dependencies resolved; resuming task under Manager':'Task Coordinator retired; resuming task under Manager';
   if(resumed)await traceEvent(s,id,'coordination_resumed',{reason},null,'framework');
  });
 }
}

export async function coordinationApi(s:Store,user:Actor,method:string,url:URL,_input:Json):Promise<Json|undefined>{
 const match=/^\/api\/tasks\/([^/]+)\/coordination(?:\/([^/]+)\/retry)?$/.exec(url.pathname);if(!match)return;
 const sql=s.pg.sql,[t]=await sql`SELECT id FROM tasks WHERE id=${match[1]!} AND ${pgScope(sql,user,'repository_id')}`;if(!t)fail(404,'task_not_found');
 if(method==='GET'&&!match[2])return await coordinationContext(s,t!.id);
 if(method==='POST'&&match[2])fail(410,'coordination_retired');
 return;
}
