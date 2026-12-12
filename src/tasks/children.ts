import type {Store,Row} from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import {explainFailure,type FailureCause} from '../agent/failures.js';
import {traceEvent} from './trace.js';
import {expr,updateTask} from './repo/tasks.js';
import {oldRows} from './repo/shape.js';

const returned=['completed','succeeded','pr_opened','failed','cancelled','superseded','needs_help','needs_replan','paused'];
// A child in one of these states has stopped before returning: its own retry/configuration wait is the reason the parent
// cannot make progress, not a result the parent may consume.
const blockedWaits=new Set(['waiting_environment','waiting_configuration']);
const recovery:Record<string,string>={'waiting_environment':'环境或外部条件恢复后子任务会自动继续。','waiting_configuration':'按子任务说明修正配置后子任务会自动继续。'};
// The aggregate names the settings page each child's own cause points at; a cause without one stays neutral so the callout
// only offers the child entries instead of guessing a page.
const destinations:Partial<Record<FailureCause,{section:string;caption:string}>>={
 environment:{section:'machine',caption:'检查项目电脑'},
 role_configuration:{section:'roles',caption:'打开角色配置'},
 model:{section:'model',caption:'打开项目模型配置'},
};
const labels:Partial<Record<FailureCause,string>>={
 environment:'子任务等待项目电脑或运行环境',
 role_configuration:'子任务等待配置',
 model:'子任务等待模型配置',
 repository:'子任务等待仓库内容或规则修正',
 bot:'子任务等待处理',
};
const actions:Partial<Record<FailureCause,string>>={
 environment:'检查项目电脑或运行环境，并打开子任务查看各自的阻塞原因；条件恢复后子任务会自动继续。',
 role_configuration:'按子任务说明修正项目、角色或集成配置；条件满足后子任务会自动继续。',
 model:'按子任务说明修正项目模型配置；条件满足后子任务会自动继续。',
 repository:'按子任务说明修正仓库内容或规则；条件满足后子任务会自动继续。',
};
const neutralLabel='子任务分别等待不同原因';
const neutralAction='请打开子任务查看各自的阻塞原因；条件恢复后子任务会自动继续。';
const recoveryByCause:Partial<Record<FailureCause,string>>={
 environment:'环境或外部条件恢复后子任务会自动继续。',
 role_configuration:'按子任务说明修正项目、角色或集成配置后子任务会自动继续。',
 model:'按子任务说明修正模型配置后子任务会自动继续。',
 repository:'按子任务说明修正仓库内容或规则后子任务会自动继续。',
 github_access:'按子任务说明修正 GitHub 权限或安装配置后子任务会自动继续。',
 bot:'这是 bot 自身的问题，与环境和配置无关；自动重试后子任务会继续，反复出现请反馈给 bot 维护者。',
};
function waitCause(status:string,code:string|null):{cause:FailureCause|null;recovery:string}{
 const explained=code?explainFailure(code,status):null;
 const cause=explained?.cause as FailureCause|null ?? null;
 return {cause,recovery:(cause&&recoveryByCause[cause])||recovery[status]||'等待外部条件恢复后子任务会自动继续。'};
}
/** The parent's own explanation when every unreturned child is waiting on an outside condition. */
export function childBlockSummary(children:any[]){
 const pending=children.filter(t=>!returned.includes(t.status));
 if(!pending.length||pending.some(t=>!blockedWaits.has(t.status)))return null;
 const statuses=[...new Set(pending.map(t=>t.status))];
 const error_codes=[...new Set(pending.map(t=>t.reason??t.error_code).filter((code:unknown):code is string=>typeof code==='string'&&!!code))];
 const rows=pending.map(t=>{
  const code=typeof t.reason==='string'?t.reason:typeof t.error_code==='string'?t.error_code:null;
  const {cause,recovery:childRecovery}=waitCause(t.status,code);
  return {id:t.id,status:t.status,error_code:code,summary:t.summary??null,next_action:t.progress?.next_action??null,cause,recovery:childRecovery,
   child:{id:t.id,status:t.status,error_code:code,summary:t.summary??null,next_action:t.progress?.next_action??null,recovery:childRecovery}};
 });
 const causes=[...new Set(rows.map(row=>row.cause))];
 // Every child points at the same setting; otherwise the aggregate stays neutral and only lists the children.
 const cause=causes.length===1?causes[0]:null;
 return {
  count:pending.length,statuses,error_codes,cause,destination:(cause&&destinations[cause])||null,
  mixed:causes.length>1,
  label:(cause&&labels[cause])||neutralLabel,
  action:(cause&&actions[cause])||neutralAction,
  children:rows.map(row=>row.child),
 };
}
// The links and return events live in PostgreSQL. A child's return event is written under its parent's timeline lock
// (repo/tasks.ts for a status change, attachChild here), so the parent's `id > after_event_id` cursor never skips one.
/** Called only inside the authorized create_task transaction, never with a model supplied parent id. */
export async function attachChild(s:Store,parent:string,child:string){
 await s.pg.transaction(async sql=>{
 if(parent===child||!(await sql`SELECT c.id FROM tasks c JOIN tasks p ON p.repository_id=c.repository_id WHERE c.id=${child} AND p.id=${parent}`).length)throw new Error('invalid_child_task');
 await sql`INSERT INTO task_children (parent_id,child_id) VALUES (${parent},${child}) ON CONFLICT DO NOTHING`;
 // The child's row first, then the parent's lock, in the order a status change of the child takes them: a change
 // committed before this read is seen here, one after it sees the link and writes its own event.
 const [t]=await sql`SELECT status,error_code FROM tasks WHERE id=${child} FOR UPDATE`;
 // A deliberately unstarted task is not a returned execution.
 if(returned.includes(t!.status)&&t!.status!=='paused'){
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+parent},0))`;
  await sql`INSERT INTO task_child_events (parent_id,child_id,status,reason) VALUES (${parent},${child},${t!.status},${t!.error_code})`;
 }
 await traceEvent(s,parent,'child_task_created',{child_id:child},null,'framework');
 await traceEvent(s,child,'parent_task_linked',{parent_id:parent},null,'framework');
 });
}
export async function childTaskContext(s:Store,parent:string,after?:number){
 const sql=s.pg.sql;
 const cursor=after??Number((await sql`SELECT after_event_id FROM task_child_waits WHERE parent_id=${parent}`)[0]?.after_event_id??0);
 const children=oldRows(await sql`SELECT t.id,t.summary,t.status,t.phase,t.error_code,t.input,t.result,r.revision,r.candidate,r.acceptance,r.completed,r.next_action
 FROM task_children c JOIN tasks t ON t.id=c.child_id JOIN task_records r ON r.task_id=t.id WHERE c.parent_id=${parent} ORDER BY c.created_at,c.child_id`).map((t:Row)=>{
  const candidate=JSON.parse(t.candidate||'null');
  const childInput=taskInput(s, t.input);
  const childResult=JSON.parse(t.result||'null');
  const target=childInput?.target_meta??childInput?.target??null;
  const baseBranch=typeof childInput?.base_branch==='string'&&childInput.base_branch.trim()?childInput.base_branch.trim():null;
  const prUrl=typeof childResult?.pr_url==='string'&&childResult.pr_url.trim()?childResult.pr_url.trim():null;
  const delivery=typeof childResult?.delivery==='string'?childResult.delivery:typeof childInput?.delivery==='string'?childInput.delivery:(prUrl?'pull_request':null);
  return {id:t.id,summary:t.summary,status:t.status,phase:t.phase,reason:t.error_code,revision:t.revision,
   target,base_branch:baseBranch,delivery,pr_url:prUrl,
   progress:{completed:JSON.parse(t.completed),next_action:t.next_action},result:childResult,acceptance:JSON.parse(t.acceptance||'null'),
   candidate:candidate?{id:candidate.id,artifacts:candidate.artifacts.map(({kind,reference,version}:any)=>({kind,reference,version}))}:null,
   record_ref:'task:'+t.id,query_tool:'read_managed_task'};
 });
 const events=oldRows(await sql`SELECT * FROM task_child_events WHERE parent_id=${parent} AND id>${cursor} ORDER BY id LIMIT 100`);
 const last=Number(events.at(-1)?.id??cursor);
 const [parentRow]=oldRows(await sql`SELECT t.id,r.contract,r.revision FROM task_children c JOIN tasks t ON t.id=c.parent_id JOIN task_records r ON r.task_id=t.id WHERE c.child_id=${parent}`);
 return {parent_id:parentRow?.id??null,parent:parentRow?{id:parentRow.id,revision:parentRow.revision,contract:JSON.parse(String(parentRow.contract)),query_tool:'read_managed_task'}:null,children,
  blocked:childBlockSummary(children),events,after_event_id:last,
  more:(await sql`SELECT id FROM task_child_events WHERE parent_id=${parent} AND id>${last} LIMIT 1`).length>0};
}
export async function waitForChildren(s:Store,task:Row,args:any){
 if(!Number.isSafeInteger(args?.after_event_id)||args.after_event_id<0||typeof args.reason!=='string'||!args.reason.trim())return {error:'invalid_child_wait'};
 return s.pg.transaction(async sql=>{
  const max=Number((await sql`SELECT coalesce(max(id),0) AS id FROM task_child_events WHERE parent_id=${task.id}`)[0]!.id);
  const previous=Number((await sql`SELECT after_event_id FROM task_child_waits WHERE parent_id=${task.id}`)[0]?.after_event_id??0);
  if(args.after_event_id>max||args.after_event_id<previous)return {error:'invalid_child_cursor'};
  const ctx=await childTaskContext(s,task.id,args.after_event_id);
  if(!ctx.children.length)return {error:'no_child_tasks'};
  await sql`INSERT INTO task_child_waits (parent_id,after_event_id) VALUES (${task.id},${args.after_event_id}) ON CONFLICT (parent_id) DO UPDATE SET after_event_id=excluded.after_event_id`;
  if(ctx.events.length)return {waiting:false,...ctx};
  const pending=ctx.children.some(t=>!returned.includes(t.status));
  if(!pending)return {waiting:false,...ctx,instruction:'No child is executing. Decide the next work or integration; do not wait on already returned results.'};
  await traceEvent(s,task.id,'children_waiting',{after_event_id:args.after_event_id,reason:args.reason},task.trace_run_id,'role:manager');
  return {waiting:true,...ctx};
 });
}
export async function resumeParentTasks(s:Store,active:(id:string)=>boolean){
 for(const t of await s.pg.sql`SELECT t.id FROM tasks t JOIN task_child_waits w ON w.parent_id=t.id WHERE t.status='waiting_coordination' AND t.error_code='task_children_pending' AND EXISTS(SELECT 1 FROM task_child_events e WHERE e.parent_id=t.id AND e.id>w.after_event_id)`){
  if(active(t.id))continue;
  await s.pg.transaction(async()=>{
   const changed=await updateTask(s,t.id,{status:'queued',phase:'model',error_code:null,next_run_at:0,attempt:expr(sql=>sql`attempt+1`),updated_at:new Date().toISOString()},
    sql=>sql`status='waiting_coordination' AND error_code='task_children_pending'`);
   if(changed)await traceEvent(s,t.id,'children_resumed',{events:(await childTaskContext(s,t.id)).events.map(e=>e.id)},null,'framework');
  });
 }
}
