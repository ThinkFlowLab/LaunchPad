import type {GitHub} from '../github/client.js';
import {publicationContext,publicationDecision} from '../tasks/publication.js';
import {versionTools} from '../tasks/versions.js';
import type {Store,Row} from '../storage/database.js';
import {storedInput,taskInput} from '../storage/payloads.js';
import {Redactor,stop} from '../agent/common.js';
import {TaskRecords} from '../tasks/service.js';
import {traceEvent,traceSource} from '../tasks/trace.js';
import {updateTask} from '../tasks/repo/tasks.js';
import {taskTraceAccess} from '../memory/access.js';
import {runRole,roleConfig,roleExecutionModel,type RoleRunOptions} from './run.js';

const recoveryInstructions=
 'Task Manager recovery gate (pre-execution decision only). You own how work continues after a saved interruption. '
 +'This is NOT the normal team coordination turn: delegation, nomination, and delivery tools (`nominate_delivery`, `delegate_role`, `read_child_tasks`, `submit_report`, `post_review`, `push_bot_branch`) are intentionally not offered in this gate. '
 +'Read the saved interruption (`feedback`), retained task records (`task`, `read_task_record`, `read_task_history`, `read_managed_task`, `read_publication_context`), and current source (`read_recovery_source`) as needed, then end this gate by calling `finish_coordination`. '
 +'Transient failures, exhausted attempts, QA feedback, and accepted child tasks or worker results ready to be nominated do NOT by themselves need a human: call `finish_coordination({ action: "resume", reason: "..." })` to clear the interruption and IMMEDIATELY enter the normal Task Manager team coordination turn (where `nominate_delivery`, `delegate_role`, `read_child_tasks`, and authorized delivery tools ARE available). '
 +'Choose `action: "continue"` or `action: "wait"` (with `resume_condition`) only when work must be deferred and stay in this recovery gate on the next retry; choose `action: "needs_help"` only with a concrete person/action (`help_from`), background, and recovery condition (`resume_condition`) (when more than one viable option exists, include candidate options with one recommended option and each option\'s pros and cons; do not invent alternatives for single-path blockers). '
 +'You cannot override QA, authorization, cancellation, or merge policy. Never request a checkout merely because local and published commit SHAs differ.';

/** A saved interruption returns to the existing controller, without requiring a working project computer. */
export async function recoverWithManager(s:Store,task:Row,guard:()=>Promise<void>,redactor:Redactor,source?:()=>Promise<any>,prepare?:RoleRunOptions['prepare'],remote?:()=>Promise<GitHub>){
 const input=taskInput(s,(await s.pg.sql`SELECT input FROM tasks WHERE id=${String(task.id)}`)[0]?.input);if(!input.manager_feedback)return;
 const controller=(await roleConfig(s,task)).controller.role,records=new TaskRecords(s);
 const tool=(name:string,description:string,properties:any,required:string[]=[])=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
 const tools=[...versionTools.filter(t=>t.function.name==='read_publication_context'),tool('read_task_record','Read this task durable evidence by ref.',{ref:{type:'string'}},['ref']),tool('read_task_history','Page retained history.',{offset:{type:'integer'},limit:{type:'integer'}}),tool('read_recovery_source','Read the current Issue/PR; this does not authorize any write.',{}),tool('finish_coordination','End this recovery gate with resume, continue, wait, or needs_help. Choose action="resume" to clear the saved interruption and immediately enter normal Task Manager team coordination (where nominate_delivery, delegate_role, read_child_tasks, and delivery tools are offered — use resume whenever accepted child tasks or worker results are ready to nominate or execution can proceed). Resume may also update the task goal/criteria after reading changed requirements. Choose continue/wait to defer recovery without entering team coordination, or needs_help when human action is required. No publication or acceptance happens in this gate.',{action:{type:'string',enum:['resume','continue','wait','needs_help']},reason:{type:'string',description:'Why recovery takes this action. When action is needs_help, always explain the background and blocker; when more than one viable option exists, present concrete candidate options with one recommended option and each option\'s pros and cons, and for a single-path blocker state the required action directly without inventing alternatives.'},help_from:{type:'string',description:'For needs_help: who needs to decide or act (for example repository maintainer or project administrator).'},resume_condition:{type:'string',description:'For wait or needs_help: the concrete decision, change, or external condition needed to resume.'},delay_seconds:{type:'integer'},goal:{type:'string'},criteria:{type:'array',items:{type:'string'}}},['action','reason'])];
 const readSource=async()=>{try{return source?await source():{unavailable:true};}catch(error){await guard();return {unavailable:true,error:String((error as any).code??'source_unavailable'),instruction:'This read was unavailable; it does not authorize broader access. Use retained records or choose a wait/help condition.'};}};
 const result=await runRole({store:s,task,redactor,guard,system:recoveryInstructions,prompt:JSON.stringify({instructions:recoveryInstructions,feedback:input.manager_feedback,task:await records.context(task.id)}),tools,model:await roleExecutionModel(s,task,controller),maxTurns:24,
 execute:async(name,args)=>name==='read_publication_context'?publicationContext(s,task,args,remote):name==='read_task_record'?traceSource(s,task.id,args.ref,await taskTraceAccess(s,task)):name==='read_task_history'?records.tool(task.id,name,args,await taskTraceAccess(s,task)):name==='read_recovery_source'?readSource():{error:'tool_not_allowed'},
 finish:{name:'finish_coordination',finalizationMessage:'Recovery turn budget reached. Call finish_coordination now (choose action="resume" to enter normal team coordination where nominate_delivery is offered, or continue/wait/needs_help).',validate:v=>{if(!['resume','continue','wait','needs_help'].includes(v?.action)||!v.reason?.trim()||['wait','needs_help'].includes(v.action)&&!v.resume_condition?.trim()||v.action==='needs_help'&&!v.help_from?.trim())return stop('role_result_invalid','retry_wait','Provide action ("resume", "continue", "wait", or "needs_help") and a non-empty reason; wait/needs_help require resume_condition; needs_help also requires help_from.');return v;}},
 finalizationTools:['finish_coordination'],
 repairInvalid:error=>error instanceof SyntaxError||/^role_(?:result|delivery|nomination)_/.test(String((error as any)?.code))?'Call finish_coordination with action ("resume", "continue", "wait", or "needs_help") and a non-empty reason (wait/needs_help also require resume_condition; needs_help also requires help_from). Use action="resume" to enter normal team coordination where nominate_delivery is offered. '+String((error as any)?.detail??''):undefined},controller,undefined,undefined,{rebuildContext:true,controlSession:true,prepare});
 const decision=result.result,disposition=await traceEvent(s,task.id,'manager_disposition',decision,task.trace_run_id,'role:manager',[result.reference]);
 if(String(task.kind).startsWith('review.')&&['continue','wait'].includes(decision.action))await publicationDecision(s,task,'defer',{reason:decision.reason,manager_action:decision.action,caused_by:[disposition]});
 if(decision.action==='needs_help')return stop('manager_needs_help','needs_help',JSON.stringify(decision));
 if(decision.action!=='resume')return stop('manager_deferred','retry_wait',JSON.stringify(decision),Math.max(5,Math.min(86400,Number(decision.delay_seconds)||30))*1000);
 if(decision.goal){const old=(await records.get(task.id)).contract;await records.contract(task.id,{...old,goal:decision.goal,criteria:decision.criteria??old.criteria});}
 const phase=['validate','acceptance'].includes(task.phase)?'prepare':task.phase;
 // The input is read locked, so a write of it between the read and the update is not lost.
 await s.pg.transaction(async sql=>{
  const latest=taskInput(s,(await sql`SELECT input FROM tasks WHERE id=${String(task.id)} FOR UPDATE`)[0]!.input);delete latest.manager_feedback;
  if(input.manager_feedback.code==='issue_needs_replan'){delete latest.object_hash;delete latest.review;}
  await updateTask(s,String(task.id),{input:task.input=await storedInput(s,latest,String(task.repository_id)),phase});
 });
 task.phase=phase;
}
