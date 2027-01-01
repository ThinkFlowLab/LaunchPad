import { resolveFlatSingleRoleRoute } from './flat-routing.js';
import {nominationSource,roundHistoryFloor,validateNominationResult} from './nomination.js';
import { lockTaskRoleInstance } from './repo/runtime.js';
import { readTask } from '../tasks/repo/tasks.js';
import {SubmissionError} from './submission-error.js';
import {candidateParticipation} from './participation.js';
import {childTaskContext,waitForChildren} from '../tasks/children.js';
import {eventSubscriptionToolNames,eventSubscriptionTools,executeTaskSubscriptionTool,taskEventSubscriptionContext} from '../tasks/event-subscriptions.js';
import {versionTools} from '../tasks/versions.js';
import {reviewUpdateFacts} from '../review/sessions.js';
import {setTaskPriority,priorityInstructions} from '../tasks/priority.js';
import {relateTasks} from '../tasks/followups.js';
import { latestRoleCandidate, candidateKey } from './schedule.js';
import {coordinationTools,readProjectTask,waitForCoordinatedTasks} from '../tasks/coordination.js';
import { taskTraceAccess } from '../memory/access.js';
import type { AgentSpec } from '../agent/runtime.js';
import { randomId } from '../core/security.js';
import { sha,stop,TaskError } from '../agent/common.js';
import { traceEvent,traceSource } from '../tasks/trace.js';
import { effectiveWrites,grantView } from '../tasks/grants.js';
import { softwareRequest } from '../tasks/pull-request.js';
import { TaskRecords } from '../tasks/service.js';
import { taskTools,taskRecordInstructions } from '../tasks/record-tools.js';
import { publicationDecision } from '../tasks/publication.js';
import { buildDeliveryContext,summarizeFileChanges,type ChangeSummary } from '../tasks/delivery-context.js';
import { loadRoundPushSession } from '../tasks/step-history.js';
import { resolveBotIdentity } from '../github/identity.js';
import { blobValue, resolvedTaskCandidate, taskInput } from '../storage/payloads.js';
import { runRole,roleConfig,roleInstance,type RoleRunOptions } from './run.js';
import { findingsSchema,nominationSchema } from './catalog.js';
import { UnsupportedCapabilityError, callbackWrites } from './role-run.js';
import { isPaused } from '../maintenance/safe-shutdown.js';
import type { Workspace } from '../agent/workspace.js';
import { controllerWorkspaceInstructions,workspaceContext,workspaceInstructions,workspaceTool,workspaceToolNames,workspaceTools } from '../agent/workspace-tools.js';
import { humanDecisionSchema, validateHumanDecision } from '../board/decision.js';
import { allowedReviewKeys } from '../review/post-review-input.js';
const tool=(name:string,description:string,properties:any,required:string[]=[])=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
const readRecord=tool('read_task_record','Read a durable record from THIS task by offered reference; use offset to page its JSON.',{ref:{type:'string'},offset:{type:'integer'}},['ref']);
// Append supplemental team tools only when absent from `base`, keeping `base` intact so upstream duplicate tools are never masked.
const appendMissingTools=<T extends {function:{name:string}}>(base:readonly T[],extras:readonly T[]):T[]=>{
 const existing=new Set(base.map(t=>t.function.name));
 const appended:T[]=[];
 for(const extra of extras){
  const name=extra.function.name;
  if(existing.has(name))continue;
  existing.add(name);
  appended.push(extra);
 }
 return [...base,...appended];
};
export function toReviewDeliveryPayload(nominated:any):Record<string,any>{
 const out:Record<string,any>={};
 for(const key of allowedReviewKeys)if(nominated&&nominated[key]!==undefined)out[key]=nominated[key];
 if(Array.isArray(out.findings)){
  out.findings=out.findings.map((f:any)=>{
   if(f&&typeof f==='object'&&typeof f.body==='string'&&typeof f.format==='string')return f;
   const desc=typeof f?.description==='string'?f.description.trim():typeof f?.body==='string'?f.body.trim():'';
   const ev=Array.isArray(f?.evidence)&&f.evidence.length?`\nEvidence: ${f.evidence.map(String).join('; ')}`:'';
   const sev=typeof f?.severity==='string'&&['high','medium','low'].includes(f.severity.toLowerCase())?f.severity.toLowerCase():undefined;
   return {body:(desc+ev).trim()||JSON.stringify(f),format:'discussion',actionable:true,...(sev?{severity:sev}:{}),requires_human_decision:false};
  });
 }
 return out;
}
export interface TeamEnvironment {
 /** Entry-specific observer tool descriptions and defaults; execution still uses the entry callback. */
 observerTools?:AgentSpec<any>['tools'];
 withRole?:<R>(role:string,work:()=>Promise<R>)=>Promise<R>;
 withObservers?:<R>(work:()=>Promise<R>)=>Promise<R>;
 bindRun?:(runId:string)=>void;
 snapshot?:RoleRunOptions['snapshot'];
 prepare:(role:string)=>Promise<(()=>Promise<void>)|void>;
 /** Candidate finalization belongs only to a writer, never the controller or an inspection checkout. */
 writerSnapshot?:AgentSpec<any>['candidateSnapshot'];
 /** The restricted workspace of the controller's Pi session (a fresh one per run, or the live one to resume). */
 controller?:RoleRunOptions['prepare'];
 /** Backend session preparation; product tools retain the workspace selected by prepare(role). */
 worker?:RoleRunOptions['prepare'];
 /** The roles this entry can delegate to; by default every enabled worker role. */
 workers?:string[];
 /** The entry's own executor runs the dev assignment once per call, keeping the entry's harness and tools. round
  * identifies the call: a review that continues after new discussion runs its executor again instead of reusing a result. */
 executor?:{harness?:string;round:string;prepare:RoleRunOptions['prepare']};
 /** The entry point recorded with this coordination (development, request, review, actions). */
 entry?:string;
 /** The task's workspace (#769). While it holds no worktree, the controller chooses one for the task, or none. */
 workspace?:Workspace;
 /** Entry-specific checks for a nominated or directly finished delivery after the controller applies overrides. */
 validateOwnNomination?:(result:any,context?:{explicitDelivery?:'pull_request'|'review'|'report';nominatedRole?:string;isChildTask?:boolean;direct?:boolean})=>Promise<void>;
}
/** The Task Manager coordinates the project team and may also complete simple tasks directly within effective permissions and QA gates. */
export async function runTeam<T>(spec:AgentSpec<T>,environment:TeamEnvironment):Promise<T>{
 const records=new TaskRecords(spec.store),s=spec.store,sql=s.pg.sql,task=spec.task,taskId=String(task.id),config=await roleConfig(s,task),controller=config.controller.role;
 const pool=config.roles.filter(r=>r.enabled),workers=environment.workers??pool.filter(r=>r.kind==='writer'||r.kind==='observer').map(r=>r.role_id),devDefinition=pool.find(r=>r.role_id==='dev');
 // One record per distinct refused call: the model output is screened, and the call is checked again when executed.
 // Refusals found by the synchronous screen are written in order (writes); the Manager's guard and its end wait for them.
 const writes=callbackWrites(s);
 const recorded=new Set<string>(),denied=(reason:string,detail:any,args:any)=>{const key=sha(reason+JSON.stringify(args??null));if(recorded.has(key))return;recorded.add(key);const runId=task.trace_run_id;writes.write(()=>traceEvent(s,task.id,'capability_denied',{role:controller,tool:'delegate_role',reason,...detail},runId,'framework'));};
 // Delegation cannot carry authority: only an offered worker role, a purpose and task record references.
 const delegationProblem=(args:any):[string,any]|null=>!args||typeof args!=='object'||Object.keys(args).some(k=>!['role','purpose','refs'].includes(k))?['delegation_scope_invalid',{fields:args&&typeof args==='object'?Object.keys(args):null}]
  :!workers.includes(args.role)?['delegation_not_allowed',{requested_role:typeof args.role==='string'?args.role.slice(0,64):null}]:null;
 let executed:string|undefined;
 const parseTaskInput=async()=>{try{return taskInput(s,(await readTask(s,String(task.id)))?.input??task.input);}catch{return {};}};
 const deliveryContext=await (async()=>{try{const parsed=JSON.parse(spec.prompt);if(parsed?.delivery_context)return parsed.delivery_context;}catch{}return buildDeliveryContext(s,task);})();
 let latestCandidateChanges:ChangeSummary|undefined;
 const baselineSnapshotFiles=async()=>{const inp=await parseTaskInput();const files=blobValue(s,inp?.snapshot_files);return Array.isArray(files)?files:null;};
 const refreshCandidateChanges=async():Promise<ChangeSummary|undefined>=>{
  const baseline=await baselineSnapshotFiles();
  if(!baseline)return undefined;
  if(environment.workspace){
   try{
    const snap=await environment.workspace.artifact('team:changes:'+randomId());
    if(Array.isArray(snap?.files)){latestCandidateChanges=summarizeFileChanges(snap.files,baseline);return latestCandidateChanges;}
   }catch{/* workspace may not be bound or mock may omit files */}
  }
  const cand=resolvedTaskCandidate(s,(await records.get(task.id)).candidate);
  const filesArtifact=cand?.artifacts.find(a=>a.kind==='code'||a.kind==='files')?.content as any;
  if(Array.isArray(filesArtifact?.files)){latestCandidateChanges=summarizeFileChanges(filesArtifact.files,baseline);return latestCandidateChanges;}
  return latestCandidateChanges;
 };
 const persistedChangedFilesCount=async():Promise<number|undefined>=>{
  if(latestCandidateChanges)return latestCandidateChanges.total;
  const baseline=await baselineSnapshotFiles();
  if(!baseline)return undefined;
  const cand=resolvedTaskCandidate(s,(await records.get(task.id)).candidate);
  const filesArtifact=cand?.artifacts.find(a=>a.kind==='code'||a.kind==='files')?.content as any;
  if(Array.isArray(filesArtifact?.files))return summarizeFileChanges(filesArtifact.files,baseline).total;
  return undefined;
 };
 const historyFloor=()=>roundHistoryFloor(s,task);
 const parsedSpecPrompt=(()=>{try{return JSON.parse(spec.prompt);}catch{return {};}})();
 const botIdentity=parsedSpecPrompt.bot_identity??await resolveBotIdentity(s,String(task.repository_id),{login:deliveryContext?.bot_login,actorId:deliveryContext?.bot_actor_id});
 // What a Dev result would publish (#1106). The Manager sees the developer's text where it decides on nomination, in its
 // input and in delegate_role's answer, so it can keep it unchanged instead of writing its own. Scoped to the current
 // round so a round 2+ PR revision never confuses an earlier round's Dev submission for the current round's candidate.
 const devText=async(ref?:string|null)=>{
  const floor=await historyFloor();
  const id=ref?/^task_history:(\d+)$/.exec(ref)?.[1]:undefined;
  const [row]=ref?id?await sql`SELECT id,data FROM task_history WHERE id=${id}::bigint AND task_id=${taskId} AND type='role_result'`:[]
   :await sql`SELECT id,data FROM task_history WHERE task_id=${taskId} AND id>${floor} AND type='role_result' AND task_history_field(data,'role')='dev' ORDER BY id DESC LIMIT 1`;
  const result=row?JSON.parse(row.data).result:null;
  const changedCount=typeof result?.changed_files_count==='number'?result.changed_files_count:await persistedChangedFilesCount();
  return typeof result?.summary==='string'?{ref:'task_history:'+row!.id,summary:result.summary,...(typeof result.change_title==='string'?{change_title:result.change_title}:{}),...(typeof result.delivery==='string'?{delivery:result.delivery}:{}),...(changedCount!==undefined?{changed_files_count:changedCount}:{})}:undefined;
 };
 const devReturn=async(ref:string|null|undefined)=>{
  const {ref:_ref,...text}=await devText(ref)??{ref:null};
  const roundPush=await loadRoundPushSession(s,taskId,await historyFloor()).catch(()=>({lastPush:null,writtenPrs:[]}));
  const latestPr=roundPush.writtenPrs.at(-1)??null;
  return {
   ...text,
   ...(roundPush.lastPush?{pushed_branch:roundPush.lastPush.branch,pushed_sha:roundPush.lastPush.remote_sha}:{}),
   ...(latestPr?{written_pr_number:latestPr.number,written_pr_url:latestPr.html_url}:{}),
  };
 };
 const generic=(await s.pg.sql`SELECT 1 FROM task_write_grants WHERE task_id=${String(task.id)}`).length>0;
 const effectiveAtEntry=generic?await effectiveWrites(s,task):[];
 const entryRecord=await records.get(task.id);
 const hasExistingChildren=(await sql`SELECT 1 FROM task_children WHERE parent_id=${taskId} LIMIT 1`).length>0;
 const parsedEntryInput=await parseTaskInput();
 const routeDecision=resolveFlatSingleRoleRoute({
  task,
  input:parsedEntryInput,
  contract:entryRecord.contract,
  config,
  effectiveWrites:effectiveAtEntry,
  entry:environment.entry,
  hasChildren:hasExistingChildren,
 });
 // Which entry point ran under which configuration revision: the task keeps its id, contract, candidate and history.
 await traceEvent(s,task.id,'controller_entry',{entry:environment.entry??(task.kind==='task.request'?'request':'development'),controller,config_revision:config.revision,legacy:!!config.legacy,workers,execution_mode:routeDecision.flat?'flat_single_role':'team_coordination',...(routeDecision.flat?{flat_role:routeDecision.role,flat_category:routeDecision.category,flat_reason:routeDecision.reason}:{route_reason:routeDecision.reason}),executor:environment.executor?{role:'dev',harness:environment.executor.harness??(devDefinition?.entry_harness_source==='role'?devDefinition.harness_ref.id:'pi')}:null,attempt:task.attempt},task.trace_run_id,'framework');
 const resolveHandoff=async(ref:string)=>{
  // Cross-task task: refs are authorized by the existing managed-task boundary in runRole.
  const other=/^task:([^:]+)$/.exec(ref),target=other&&other[1]!==task.id?(await s.pg.sql`SELECT id FROM tasks WHERE id=${other[1]!} AND repository_id=${String(task.repository_id)}`)[0]:null;
  return traceSource(s,target?.id??task.id,ref,await taskTraceAccess(s,task));
 };
 const read=async(args:any)=>{if(!Number.isSafeInteger(args.offset??0)||(args.offset??0)<0)return {error:'invalid_offset'};let source;try{source=await traceSource(s,task.id,String(args.ref),await taskTraceAccess(s,task));}catch(error){return {error:(error as any).code==='trace_role_private'?'task_record_forbidden':'task_record_not_found',ref:args.ref,task_ref:'task:'+task.id,instruction:'Record refs belong to this task. Use its offered refs, or read_managed_task(task_id, source) for another authorized task. Parent/child task: refs can be handed off directly.'};}const text=JSON.stringify(source),offset=args.offset??0;await traceEvent(s,task.id,'role_record_read',{role:task.active_role,ref:args.ref,offset},task.trace_run_id,'role:'+task.active_role,[args.ref]);return {ref:args.ref,content:text.slice(offset,offset+16000),next_offset:offset+16000<text.length?offset+16000:null};};
 const commonExecute=async(name:string,args:any)=>{if(name==='read_child_tasks')return childTaskContext(s,task.id);if(name==='wait_for_children'){const result=await waitForChildren(s,task,args);if('waiting' in result&&result.waiting)stop('task_children_pending','waiting_coordination','Waiting for any child result; no execution slot held.');return result;}if(name==='wait_for_tasks'){const result=await waitForCoordinatedTasks(s,task,args);if('waiting' in result&&result.waiting)stop('task_coordination_requested','waiting_coordination','Waiting for declared task dependencies; no execution slot held.');return result;}if(eventSubscriptionToolNames.includes(name))return executeTaskSubscriptionTool(s,{...task,active_role:task.active_role??controller},name,spec.redactor.clean(args));if(name==='list_project_tasks')return [...await s.pg.sql`SELECT t.id,t.summary,t.status,r.revision FROM tasks t JOIN task_records r ON r.task_id=t.id WHERE t.repository_id=${String(task.repository_id)} ORDER BY t.created_at DESC,t.id LIMIT 100`];if(name==='read_project_task')return readProjectTask(s,task.repository_id,args);if(name==='read_task_record')return read(args);return spec.execute?.(name,args);};
 // The entry role (flat single role or Task Manager) chooses the task's worktree while the task holds none (#769);
 // without a choice the system's applies lazily when the task first needs its files.
 const worktreePlan=await environment.workspace?.plannedWorktree?.();
 const choosing=!!worktreePlan&&worktreePlan.state!=='bound';
 const workspaceTouchingTools=new Set(['read_file','write_file','run_command','download_artifact','fetch_github_media','push_bot_branch']);
 // Whitelisted single-responsibility flat routing (#421 Option A): run the target role directly inside `runTeam`
 // while keeping identical write grants (`spec.grants`), workspace choice (#769), delivery validation (`validateOwnNomination`), and QA gates.
 if(routeDecision.flat){
  const flatRole=routeDecision.role;
  let flatWorkspaceTouched=false;
  const flatChoose=async(name:string,args:any)=>name!=='list_workspaces'&&flatWorkspaceTouched
   ? {error:'workspace_choice_final',message:'A workspace operation already ran in this attempt, so the workspace choice holds for the rest of it.'}
   : spec.redactor.clean(await workspaceTool(environment.workspace!,name,spec.redactor.clean(args),flatRole));
  const flatPrompt=parsedSpecPrompt&&typeof parsedSpecPrompt==='object'&&Object.keys(parsedSpecPrompt).length>0
   ? JSON.stringify({
      ...(choosing?{workspace:{...workspaceContext(worktreePlan!),instruction:workspaceInstructions}}:{}),
      ...parsedSpecPrompt,
      bot_identity:botIdentity,
      delivery_context:deliveryContext,
      current_state:await records.context(task.id),
      flat_routing:{role:flatRole,category:routeDecision.category,reason:routeDecision.reason},
     })
   : spec.prompt;
  const flatRun=async():Promise<T>=>{
   try{
    const flatTools=appendMissingTools(spec.tools??[],[readRecord,...(choosing?workspaceTools:[])]);
    const flatSpec:AgentSpec<T>={
     ...spec,
     prompt:flatPrompt,
     guard:async()=>{await writes.flush();await spec.guard();},
     onRun:async id=>{environment.bindRun?.(id);await spec.onRun?.(id);},
     candidateSnapshot:flatRole==='dev'?(environment.writerSnapshot??environment.snapshot??spec.candidateSnapshot):undefined,
     adapter:undefined,
     session:undefined,
     pi:undefined,
     tools:flatTools,
     execute:async(name,args)=>{
      if(choosing&&workspaceToolNames.includes(name))return flatChoose(name,args);
      if(workspaceTouchingTools.has(name))flatWorkspaceTouched=true;
      if(name==='read_task_record')return read(args);
      if(eventSubscriptionToolNames.includes(name))return executeTaskSubscriptionTool(s,{...task,active_role:flatRole},name,spec.redactor.clean(args));
      return commonExecute(name,args);
     },
     finish:spec.finish?{
      ...spec.finish,
      validate:async(args,name)=>{
       const directResult=await spec.finish!.validate(args,name);
       await environment.validateOwnNomination?.(directResult,{direct:true,nominatedRole:flatRole});
       const directSummary=typeof (directResult as any)?.summary==='string'&&(directResult as any).summary.trim()?spec.redactor.text((directResult as any).summary.trim()).slice(0,2000):undefined;
       const directTitle=typeof (directResult as any)?.change_title==='string'&&(directResult as any).change_title.trim()?spec.redactor.text((directResult as any).change_title.trim()).slice(0,300):undefined;
       await traceEvent(s,task.id,'flat_role_direct_delivery',{
        role:flatRole,
        category:routeDecision.category,
        tool:name??spec.finish!.name,
        ...(typeof (directResult as any)?.delivery==='string'?{delivery:(directResult as any).delivery}:{}),
        ...(directTitle?{change_title:directTitle}:{}),
        ...(directSummary?{summary:directSummary}:{}),
        candidate_participation:(await candidateParticipation(s,task.id))??null,
       },task.trace_run_id,'role:'+flatRole);
       return directResult as T;
      },
     }:undefined,
    };
    const out=await runRole(flatSpec,flatRole,undefined,undefined,{
     prepare:environment.controller,
     flatEntry:true,
     ...(flatRole==='dev'?{snapshot:environment.snapshot}:{}),
    });
    await writes.flush();
    return out.result;
   }finally{
    await writes.settle();
   }
  };
  return environment.withRole?environment.withRole(flatRole,flatRun):flatRun();
 }
 const children=[tool('read_child_tasks','Read children, durable return events and result/evidence refs. Read originals through read_managed_task. Return cursor is passed to wait_for_children.',{}),tool('wait_for_children','Acknowledge handled child events and wait for ANY new result, successful or not. Releases this task slot; does not stop other children. Read and handle events before passing their after_event_id.',{after_event_id:{type:'integer'},reason:{type:'string'}},['after_event_id','reason'])];
 const findings={type:'function',function:{name:'submit_role_result',description:'Persist findings for the fixed inspected candidate. This cannot approve or finish the task.',parameters:findingsSchema}};
 const validateFindings=async(v:any)=>{if(Array.isArray(v?.findings)&&v.findings.some((f:any)=>typeof f?.evidence==='string')){v={...v,findings:v.findings.map((f:any)=>typeof f?.evidence==='string'?{...f,evidence:[f.evidence]}:f)};await traceEvent(s,task.id,'role_result_normalized',{role:task.active_role,field:'findings.evidence',from:'string',to:'string_array'},task.trace_run_id,'framework');}const validVerdict=v?.verdict===undefined||v.verdict==='pass'||v.verdict==='veto';if(!v||typeof v.summary!=='string'||!v.summary.trim()||!Array.isArray(v.findings)||v.findings.some((f:any)=>!f||typeof f.description!=='string'||!f.description.trim()||!Array.isArray(f.evidence)||f.evidence.some((e:any)=>typeof e!=='string'))||!Array.isArray(v.inspected_scope)||v.inspected_scope.some((x:any)=>typeof x!=='string')||!Array.isArray(v.unknowns)||v.unknowns.some((x:any)=>typeof x!=='string')||!validVerdict)return stop('role_result_invalid','retry_wait','Expected summary, findings with string-array evidence, inspected_scope string[], unknowns string[], and optional verdict ("pass" | "veto").');return spec.redactor.clean(v);};
 const delegate=tool('delegate_role','Ask dev/test/reviewer/ux to work. Handoff uses persistent references, not copied conversations. Reuse dev for fixes. Success returns a result reference to read. A missing admission capability returns started:false, missing/available capabilities and evidence; decide how to continue in this session.',{role:{type:'string',enum:workers},purpose:{type:'string',description:'Short purpose, at most 2000 characters. The worker already receives the contract; use refs for detailed requirements/evidence instead of copying them.'},refs:{type:'array',description:'At most 20 persistent references, each at most 200 characters.',items:{type:'string'}}},['role','purpose','refs']);
 const nominate={type:'function',function:{name:'nominate_delivery',description:'Nominate the latest delegated worker role result (e.g. dev, reviewer, test, ux) OR an accepted child task:<id> result, with optional supporting_refs. Child references reuse evidence only: they do not import files. For code PR delivery, ensure the bot branch has been pushed with push_bot_branch and the PR opened/updated with github_write before nominating; when delivering for one or more Issues (from target, contract, or request), verify the PR body explicitly includes Closes #<N> / Fixes #<N> for every resolved Issue (or Refs #<N> for partial work that should not auto-close; the control plane does not auto-append it) and preserves all Issue links on any PATCH /pulls/{n}. For simple tasks you may instead finish directly with an offered delivery tool (such as submit_report or post_review, or push_bot_branch + github_write + submit_report) without delegating. Independent QA still evaluates the delivery when required. This does not approve, publish or merge.',parameters:nominationSchema}};
 const parallel=tool('delegate_roles','Run independent read-only observer roles on the same fixed candidate concurrently. Never include a writer. Returns one result reference per assignment.',{assignments:{type:'array',items:delegate.function.parameters}},['assignments']);
 const priority=tool('set_task_priority','Task Manager ranks same-project tasks from evidence using P0-P3. Changed priority joins its new level tail. A strictly higher level may preempt a running lower one, which returns to its own queue ticket without spending an attempt.',{task_id:{type:'string'},priority:{type:'string',enum:['P0','P1','P2','P3']},reason:{type:'string'}},['priority','reason']);
 const relation=tool('relate_task','Record your judgment: same_problem, related, or recurrence. Cite evidence. Records the link without pausing tasks.',{task_id:{type:'string'},key:{type:'string'},relationship:{type:'string',enum:['same_problem','related','recurrence']},reason:{type:'string'},evidence:{type:'string'}},['task_id','key','relationship','reason','evidence']);
 // A generic task (#814): the Task Manager sees its writes and may change them with grant_writes (a task-management tool
 // runRole offers the controller); the worker it delegates next gets the matching delivery tools.
 const disposition=tool('finish_coordination','Finish this coordination turn without delivery: continue later, wait for an external condition, or explicitly request human help. Never nominates, publishes or completes the task.',{action:{type:'string',enum:['continue','wait','needs_help']},reason:{type:'string',description:'Why coordination ends here. When action is needs_help, always state the background and blocker; when more than one viable option exists, present concrete candidate options with one recommended option and each option\'s pros and cons, and for a single-path blocker state the required action directly without inventing alternatives.'},delay_seconds:{type:'integer',minimum:5,maximum:86400},help_from:{type:'string',description:'For needs_help: who needs to decide or act (for example repository maintainer or project administrator).'},resume_condition:{type:'string',description:'For wait or needs_help: the concrete decision, change, or external condition needed to resume.'},human_decision:humanDecisionSchema},['action','reason']);
 // Once a delegated role has run in this attempt, the choice holds for the attempt: the entry executor is the one session of
 // the task workspace, and running it again in the same attempt returns that session's result. A new attempt prepares the
 // task again, and the controller chooses before it delegates.
 let managerWorkspaceTouched=false;
 const roleRan=async()=>managerWorkspaceTouched||(await sql`SELECT 1 FROM task_runs WHERE task_id=${taskId} AND attempt=${Number(task.attempt)} AND role IS NOT NULL AND role<>${controller} LIMIT 1`).length>0;
 const choose=async(name:string,args:any)=>name!=='list_workspaces'&&await roleRan()?{error:'workspace_choice_final',
   message:'A delegated role or direct workspace operation already ran in this attempt, so the workspace choice holds for the rest of it. For a run with a different workspace, end this turn with finish_coordination (action continue): the next attempt prepares the task again and you choose before working or delegating.'}
  :spec.redactor.clean(await workspaceTool(environment.workspace!,name,spec.redactor.clean(args),controller));
 // A review's Manager reads at every run which updates the result it would nominate does not cover, and that the platform
 // publishes regardless (#1100); a Dev run it delegates reports the same facts again for the result it made.
 const reviewUpdates=environment.entry==='review'?()=>reviewUpdateFacts(s,task):undefined;
 const subscriptionCtx=await taskEventSubscriptionContext(s,String(task.id));
 // Every Manager disposition (a turn ending without a nomination, or finish_coordination) defers a review's
 // publication; the defer decision records the disposition it came from once, after runRole returns.
 let dispositionTrace:string[]=[];
 const coordTools=[...children,disposition,priority,relation,delegate,...(environment.withRole?[parallel]:[]),nominate,readRecord,...taskTools.filter(t=>!coordinationTools.some(c=>c.function.name===t.function.name)),...coordinationTools,...(choosing?workspaceTools:[])];
 const coordToolNames=new Set(coordTools.map(t=>t.function.name));
 const inheritedEntryTools=(spec.tools??[]).filter(t=>!coordToolNames.has(t.function.name));
 const managerTools=[...coordTools,...inheritedEntryTools];
 const entryFinishNames=spec.finish?(spec.finish.names??[spec.finish.name]):[];
 const managerFinishNames=[...new Set(['nominate_delivery','finish_coordination',...entryFinishNames])];
 const latestRoleResults=async()=>{
  const floor=await historyFloor();
  return (await sql`SELECT max(id) AS id, task_history_field(data,'role') AS role
    FROM task_history
    WHERE task_id=${taskId} AND id>${floor} AND type='role_result'
      AND task_history_field(data,'role') IS NOT NULL
      AND task_history_field(data,'role') NOT IN (${controller},'qa')
    GROUP BY task_history_field(data,'role')
    ORDER BY max(id) DESC`).map(r=>({role:String(r.role),ref:'task_history:'+r.id}));
 };
 // The Manager's input, read before its run starts.
 const record=entryRecord;
 const managerFacts={review_updates:reviewUpdates?await reviewUpdates():undefined,writes:generic?await grantView(s,task,[config.roles.find(r=>r.role_id===controller)?.permissions].filter(Boolean) as any[]):undefined,
  current_state:await records.context(task.id),
  recent_results:(await sql`SELECT id,type FROM task_history WHERE task_id=${taskId} AND id>${await historyFloor()} AND type IN ('role_result','acceptance') ORDER BY id DESC LIMIT 12`).map(r=>({ref:'task_history:'+r.id,type:r.type})),
  latest_dev_result:await devText(),latest_role_results:await latestRoleResults(),candidate_participation:await candidateParticipation(s,task.id)};
 const managerSpec:AgentSpec<T>={...spec,guard:async()=>{await writes.flush();await spec.guard();},onRun:async id=>{environment.bindRun?.(id);await spec.onRun?.(id);},candidateSnapshot:undefined,adapter:undefined,session:undefined,pi:undefined,onTurnEnd:async turn=>{dispositionTrace=[await traceEvent(s,task.id,'manager_observation',turn,task.trace_run_id,'role:'+controller)];return {manager_disposition:{action:'continue',reason:turn.text||'Harness turn ended without a delivery nomination or direct finish; retained for the next coordination turn.',delay_seconds:30}} as T;},system:'Task Manager. '+priorityInstructions+' '+taskRecordInstructions,prompt:JSON.stringify({...(choosing?{workspace:{...workspaceContext(worktreePlan!),instruction:controllerWorkspaceInstructions}}:{}),...(subscriptionCtx?{event_subscriptions:subscriptionCtx}:{}),bot_identity:botIdentity,delivery_context:deliveryContext,version_context:parsedSpecPrompt.version_context,integration:parsedSpecPrompt.integration,late_scheduled_runs:parsedSpecPrompt.late_scheduled_runs,...(parsedSpecPrompt.event_work?{event_work:parsedSpecPrompt.event_work}:{}),...(parsedSpecPrompt.project_instructions?{project_instructions:parsedSpecPrompt.project_instructions}:{}),...(parsedSpecPrompt.request!==undefined?{request:parsedSpecPrompt.request}:{}),...(parsedSpecPrompt.delivery_continuation?{delivery_continuation:parsedSpecPrompt.delivery_continuation}:{}),...(parsedSpecPrompt.suggested_role?{suggested_role:parsedSpecPrompt.suggested_role}:{}),...(parsedSpecPrompt.ci_changes?{ci_changes:parsedSpecPrompt.ci_changes}:{}),...(parsedSpecPrompt.target?{target:parsedSpecPrompt.target}:{}),...(parsedSpecPrompt.repository_active_work?{repository_active_work:parsedSpecPrompt.repository_active_work}:{}),...(parsedSpecPrompt.behavior_changes?{behavior_changes:parsedSpecPrompt.behavior_changes}:{}),...(parsedSpecPrompt.skills?{skills:parsedSpecPrompt.skills}:{}),...(parsedSpecPrompt.manager?{manager:parsedSpecPrompt.manager}:{}),...(parsedSpecPrompt.actions_failure_guidance?{actions_failure_guidance:parsedSpecPrompt.actions_failure_guidance}:{}),...(parsedSpecPrompt.source_sha?{source_sha:parsedSpecPrompt.source_sha}:{}),...(parsedSpecPrompt.context_files?{context_files:parsedSpecPrompt.context_files}:{}),...(parsedSpecPrompt.trusted_participants?{trusted_participants:parsedSpecPrompt.trusted_participants}:{}),...(parsedSpecPrompt.bot_inline_comments?.length?{bot_inline_comments:parsedSpecPrompt.bot_inline_comments}:{}),...(parsedSpecPrompt.review_round_guidance?{review_round_guidance:parsedSpecPrompt.review_round_guidance}:{}),...(parsedSpecPrompt.continuation?{continuation:parsedSpecPrompt.continuation}:{}),...(parsedSpecPrompt.trigger?{trigger:parsedSpecPrompt.trigger}:{}),...(parsedSpecPrompt.trigger_comment?{trigger_comment:parsedSpecPrompt.trigger_comment}:{}),...(parsedSpecPrompt.merged_updates?{merged_updates:parsedSpecPrompt.merged_updates}:{}),...(parsedSpecPrompt.wake_event?{wake_event:parsedSpecPrompt.wake_event}:{}),...(parsedSpecPrompt.wake_events?{wake_events:parsedSpecPrompt.wake_events}:{}),...(parsedSpecPrompt.revision_requests?{revision_requests:parsedSpecPrompt.revision_requests}:{}),...(parsedSpecPrompt.implementation_goal?{implementation_goal:parsedSpecPrompt.implementation_goal}:{}),...(parsedSpecPrompt.actionable_findings!==undefined?{actionable_findings:parsedSpecPrompt.actionable_findings}:{}),...(parsedSpecPrompt.claims?{claims:parsedSpecPrompt.claims}:{}),...(parsedSpecPrompt.conflict_resolution?{conflict_resolution:parsedSpecPrompt.conflict_resolution}:{}),...(parsedSpecPrompt.pending_updates?{pending_updates:parsedSpecPrompt.pending_updates}:{}),...(reviewUpdates?{review_updates:managerFacts.review_updates}:{}),task_id:task.id,task_ref:'task:'+task.id,contract_ref:'contract:revision:'+record.revision,contract:record.contract,...(generic?{writes:managerFacts.writes}:{}),current_state:managerFacts.current_state,roles:pool.filter(r=>workers.includes(r.role_id)||r.kind==='evaluator').map(r=>({id:r.role_id,name:r.name,responsibility:r.responsibility,kind:r.kind,revision:r.revision,harness:r.harness_ref.id,delegable:workers.includes(r.role_id)})),recent_results:managerFacts.recent_results,latest_dev_result:managerFacts.latest_dev_result,latest_role_results:managerFacts.latest_role_results,candidate_participation:managerFacts.candidate_participation}),tools:managerTools,maxTurns:spec.harnessTurnLimit!==undefined?spec.harnessTurnLimit:spec.maxTurns!==undefined?32:undefined,finish:{name:'nominate_delivery',names:managerFinishNames,validate:async(args,name)=>{
  if(name==='finish_coordination'){if(!['continue','wait','needs_help'].includes(args?.action)||typeof args.reason!=='string'||!args.reason.trim()||args.action==='needs_help'&&(!args.help_from?.trim()||!args.resume_condition?.trim())||args.action==='wait'&&!args.resume_condition?.trim())return stop('role_result_invalid','retry_wait','Provide action/reason; wait needs resume_condition, needs_help also needs help_from.');let parsedDecision;if(args.human_decision!==undefined){const checked=validateHumanDecision(args.human_decision);if(!checked.ok)return stop('role_result_invalid','retry_wait',checked.detail);parsedDecision=spec.redactor.clean(checked.value);}const value={action:args.action,reason:args.reason,help_from:args.help_from,resume_condition:args.resume_condition,...(parsedDecision?{human_decision:parsedDecision}:{}),delay_seconds:Math.max(5,Math.min(86400,Number(args.delay_seconds)||30))};dispositionTrace=[await traceEvent(s,task.id,'manager_disposition',value,task.trace_run_id,'role:manager')];return {manager_disposition:value} as T;}
  if(name&&name!=='nominate_delivery'&&name!=='finish_coordination'){
   if(!spec.finish)return stop('role_submission_forbidden','retry_wait',`Direct finish tool "${name}" is not supported on this task.`);
   const directResult=await spec.finish.validate(args,name);
   await environment.validateOwnNomination?.(directResult,{direct:true});
   const directSummary=typeof (directResult as any)?.summary==='string'&&(directResult as any).summary.trim()?spec.redactor.text((directResult as any).summary.trim()).slice(0,2000):undefined;
   const directTitle=typeof (directResult as any)?.change_title==='string'&&(directResult as any).change_title.trim()?spec.redactor.text((directResult as any).change_title.trim()).slice(0,300):undefined;
   await traceEvent(s,task.id,'manager_direct_delivery',{tool:name,...(typeof (directResult as any)?.delivery==='string'?{delivery:(directResult as any).delivery}:{}),...(directTitle?{change_title:directTitle}:{}),...(directSummary?{summary:directSummary}:{}),candidate_participation:(await candidateParticipation(s,task.id))??null},task.trace_run_id,'role:'+controller);
   return directResult as T;
  }

  const source=await nominationSource(s,task,args?.result_ref,controller);
  if(args.supporting_refs!==undefined&&(!Array.isArray(args.supporting_refs)||args.supporting_refs.length>20))throw new SubmissionError('role_nomination_invalid',{reason:'invalid_supporting_refs',expected:'An array of at most 20 references',submitted_ref:args.result_ref});
  const supporting:any[]=[];for(const ref of args?.supporting_refs??[])supporting.push(await nominationSource(s,task,ref,controller));
  if(taskInput(s, task.input).integration&&source.own){const resultId=/^task_history:(\d+)$/.exec(String(args.result_ref))?.[1];const [run]=resultId?await sql`SELECT r.attempt FROM task_history h JOIN task_runs r ON r.id=h.run_id WHERE h.task_id=${taskId} AND h.id=${resultId}::bigint`:[];if(run?.attempt!==task.attempt)throw new SubmissionError('role_nomination_stale',{reason:'integration_attempt_mismatch',submitted_ref:args.result_ref,expected_attempt:task.attempt,observed_attempt:run?.attempt??null,discovery:{tool:'read_version_context',arguments:{}}});}
  const requestedDelivery=args?.delivery;
  const effective=generic?await effectiveWrites(s,task):[];
  const taskContract=(await records.get(task.id)).contract;
  const requireReview=generic&&taskContract?.endpoint==='review'&&effective.includes('review')&&!effective.includes('pull_request');
  if(requestedDelivery!==undefined){
   if(!generic)throw new SubmissionError('role_nomination_invalid',{reason:'delivery_not_applicable',submitted_ref:args.result_ref,hint:'The delivery parameter is only supported on generic tasks.'});
   if(!['pull_request','review','report'].includes(requestedDelivery))throw new SubmissionError('role_nomination_invalid',{reason:'invalid_delivery_mode',submitted_ref:args.result_ref,expected:['pull_request','review','report']});
   if(requestedDelivery==='pull_request'&&!effective.includes('pull_request'))throw new SubmissionError('role_nomination_invalid',{reason:'delivery_not_granted',requested_delivery:'pull_request',effective_writes:effective,submitted_ref:args.result_ref,hint:'Parent task does not hold the pull_request write grant. Nominate with delivery:"report" or grant pull_request first.'});
   if(requestedDelivery==='review'&&!effective.includes('review'))throw new SubmissionError('role_nomination_invalid',{reason:'delivery_not_granted',requested_delivery:'review',effective_writes:effective,submitted_ref:args.result_ref,hint:'Parent task does not hold the review write grant.'});
   if(requireReview&&requestedDelivery!=='review')throw new SubmissionError('role_nomination_invalid',{reason:'contract_endpoint_mismatch',expected_delivery:'review',requested_delivery:requestedDelivery,submitted_ref:args.result_ref,hint:'This task has contract endpoint "review" and holds the review write grant. Nominate with delivery:"review" (or omit delivery) or publish directly via post_review.'});
  }
  const deliveryTool=(d:'pull_request'|'review'|'report')=>d==='review'?'post_review':'submit_report';
  let nominated:any={...source.result,...(args.summary?{summary:args.summary}:{}),...(args.change_title?{change_title:args.change_title}:{})};
  let result:any;
  if(source.own){
   if(source.role!=='dev'){
    const targetDelivery:'pull_request'|'review'|'report'=requestedDelivery??(requireReview?'review':'report');
    const payload=targetDelivery==='review'?toReviewDeliveryPayload(nominated):{...nominated,artifacts:Array.isArray(nominated.artifacts)?nominated.artifacts:[]};
    const targetTool=generic?deliveryTool(targetDelivery):undefined;
    const validated=await validateNominationResult(spec,payload,targetTool);
    result=generic&&targetDelivery==='pull_request'?{...validated,delivery:'pull_request'}:validated;
    if(generic&&targetDelivery==='pull_request')await environment.validateOwnNomination?.(result,{explicitDelivery:requestedDelivery,nominatedRole:source.role??undefined});
   }else if(generic&&(requestedDelivery?requestedDelivery!==source.result?.delivery:(requireReview&&source.result?.delivery!=='review'))){
    const targetDelivery:'pull_request'|'review'|'report'=requestedDelivery??'review';
    const payload=targetDelivery==='review'?toReviewDeliveryPayload(nominated):nominated;
    const validated=await validateNominationResult(spec,payload,deliveryTool(targetDelivery));
    result=targetDelivery==='pull_request'?{...validated,delivery:'pull_request'}:validated;
    await environment.validateOwnNomination?.(result,{explicitDelivery:requestedDelivery,nominatedRole:source.role});
   }else{
    await environment.validateOwnNomination?.(nominated,{explicitDelivery:requestedDelivery,nominatedRole:source.role});
    result=nominated;
   }
  }else{
   let targetTool:string|undefined;
   let childTargetDelivery:'pull_request'|'review'|'report'|undefined;
   if(generic){
    const childPrUrl=typeof source.result?.pr_url==='string'&&source.result.pr_url.trim()?source.result.pr_url.trim():null;
    const childPrNumber=Number.isSafeInteger(Number(source.result?.pr_number))&&Number(source.result.pr_number)>0?Number(source.result.pr_number):null;
    let targetDelivery:'pull_request'|'review'|'report';
    if(requestedDelivery){
     targetDelivery=requestedDelivery;
    }else if(requireReview){
     targetDelivery='review';
    }else if(childPrUrl){
     targetDelivery='report';
    }else if(taskContract?.endpoint==='reviewable_pull_request'){
     throw new SubmissionError('role_nomination_invalid',{reason:'child_nomination_requires_explicit_delivery',submitted_ref:args.result_ref,parent_endpoint:'reviewable_pull_request',child_task_id:source.source_task_id,child_has_pr:false,hint:'Child results do not auto-import code files into the parent workspace. Implement or integrate code in this parent workspace via dev, push with push_bot_branch, open the PR with github_write, and nominate that Dev result, or pass delivery:"pull_request" if the parent workspace already pushed the branch and opened the PR, or pass delivery:"report" explicitly to conclude without opening a pull request.'});
    }else if(taskContract?.endpoint==='review'){
     targetDelivery='review';
    }else{
     targetDelivery='report';
    }
    if(childPrUrl&&targetDelivery==='report'){
     const childEntry={task_id:source.source_task_id,pr_number:childPrNumber,pr_url:childPrUrl,...(typeof source.result?.branch==='string'?{branch:source.result.branch}:{})};
     const prevList=Array.isArray(nominated.child_pull_requests)?nominated.child_pull_requests:[];
     nominated={...nominated,child_pull_requests:prevList.some((p:any)=>p?.pr_url===childPrUrl)?prevList:[...prevList,childEntry]};
    }
    childTargetDelivery=targetDelivery;
    targetTool=deliveryTool(targetDelivery);
   }
   // Another task's result never saw this review's updates: without the stamp the entry's validation adds, it covers what
   // the round started with (src/review/sessions.ts).
   const validated=await validateNominationResult(spec,childTargetDelivery==='review'?toReviewDeliveryPayload(nominated):nominated,targetTool);
   const withDelivery=generic&&childTargetDelivery==='pull_request'?{...validated,delivery:'pull_request'}:validated;
   if(generic&&childTargetDelivery==='pull_request')await environment.validateOwnNomination?.(withDelivery,{explicitDelivery:requestedDelivery,isChildTask:true});
   result=reviewUpdates?{...withDelivery,updates_through:undefined}:withDelivery;
  }
  // What the Manager nominated with (#1250): who produced results for the candidate, and its own note on the checks.
  const checksNote=typeof args.checks_note==='string'&&args.checks_note.trim()?spec.redactor.text(args.checks_note.trim()).slice(0,2000):undefined;
  const nomSummary=typeof result?.summary==='string'&&result.summary.trim()?spec.redactor.text(result.summary.trim()).slice(0,2000):undefined;
  const nomTitle=typeof result?.change_title==='string'&&result.change_title.trim()?spec.redactor.text(result.change_title.trim()).slice(0,300):undefined;
  await traceEvent(s,task.id,'delivery_nominated',{result_ref:args.result_ref,is_child_task:!source.own,...(source.role?{nominated_role:source.role}:{}),...(typeof result?.delivery==='string'?{delivery:result.delivery}:{}),...(nomTitle?{change_title:nomTitle}:{}),...(nomSummary?{summary:nomSummary}:{}),sources:[source,...supporting].map(({source_task_id,source_ref,provenance})=>({task_id:source_task_id,ref:source_ref,...provenance})),candidate_scope:'current_parent_workspace',qa_required:true,candidate_participation:(await candidateParticipation(s,source.source_task_id))??null,...(checksNote?{checks_note:checksNote}:{})},task.trace_run_id,'role:manager',[source.source_ref,...supporting.map((r:any)=>r.source_ref)]);return result as T;
 }},finalizationTools:managerFinishNames,validate:()=>stop('role_nomination_required','retry_wait'),
  screen:(name,args)=>{const problem=name==='delegate_role'?delegationProblem(args):null;if(problem)denied(problem[0],problem[1],args);},
  execute:async(name,args)=>{
  if(choosing&&workspaceToolNames.includes(name))return choose(name,args);
  if(['read_child_tasks','wait_for_children',...eventSubscriptionToolNames].includes(name))return commonExecute(name,args);
  if(name==='delegate_roles'){if(!environment.withRole||!Array.isArray(args?.assignments)||args.assignments.length<1||args.assignments.length>8||new Set(args.assignments.map((a:any)=>a?.role)).size!==args.assignments.length||args.assignments.some((a:any)=>delegationProblem(a)||pool.find(r=>r.role_id===a.role)?.kind!=='observer'))return {error:'parallel_observers_required'};const run=()=>Promise.allSettled(args.assignments.map((a:any)=>environment.withRole!(a.role,()=>managerSpec.execute!('delegate_role',a))));const settled=await (environment.withObservers?environment.withObservers(run):run());const stopped=settled.find(r=>r.status==='rejected'&&r.reason instanceof TaskError&&r.reason.state!=='retry_wait');if(stopped?.status==='rejected')throw stopped.reason;return {results:settled.map(r=>r.status==='fulfilled'?r.value:{error:(r.reason as any)?.code??String(r.reason)})};}
  if(name==='delegate_role'&&environment.withRole&&!args?.__role_scope){const scoped={...args};Object.defineProperty(scoped,'__role_scope',{value:true});return environment.withRole(args?.role,()=>managerSpec.execute!(name,scoped));}
  if(name==='set_task_priority'){const id=args?.task_id??task.id;if(typeof id!=='string'||!(await s.pg.sql`SELECT 1 FROM tasks WHERE id=${id} AND repository_id=${String(task.repository_id)}`).length)return {error:'followup_task_out_of_scope'};return setTaskPriority(s,id,args.priority,args.reason,'role:manager');}
  if(name==='relate_task')return relateTasks(s,task,args);
  if(coordinationTools.some(t=>t.function.name===name))return commonExecute(name,spec.redactor.clean(args));
  if(versionTools.some(t=>t.function.name===name))return commonExecute(name,args);
  if(name==='read_task_record')return read(args);
  if(taskTools.some(t=>t.function.name===name))return records.tool(task.id,name,spec.redactor.clean(args),await taskTraceAccess(s,task));
  if(name!=='delegate_role'){
   if(inheritedEntryTools.some(t=>t.function.name===name)){
    if(workspaceTouchingTools.has(name))managerWorkspaceTouched=true;
    return commonExecute(name,args);
   }
   return {error:'tool_not_allowed'};
  }
  const problem=delegationProblem(args);
  if(problem){denied(problem[0],problem[1],args);return problem[0]==='delegation_scope_invalid'?{error:'delegation_not_allowed',instruction:'Delegation carries only role, purpose and refs; tools, models, harnesses and permissions come from the role configuration.'}
   :{error:'delegation_not_allowed',roles:workers,instruction:'Only the offered worker roles can be delegated to. Independent QA runs after nomination; it is never delegated.'};}
  if(typeof args.purpose!=='string'||!args.purpose.trim()||args.purpose.length>2000||!Array.isArray(args.refs)||args.refs.length>20||args.refs.some((ref:any)=>typeof ref!=='string'||ref.length>200))return {error:'invalid_role_assignment',limits:{purpose_max_chars:2000,refs_max_items:20,ref_max_chars:200},received:{purpose_chars:typeof args?.purpose==='string'?args.purpose.length:null,refs_count:Array.isArray(args?.refs)?args.refs.length:null},task_ref:'task:'+task.id,contract_ref:'contract:revision:'+(await records.get(task.id)).revision,instruction:'The worker receives the contract. Use a short purpose and persistent refs for details, or choose another arrangement.'};
  if(environment.executor&&args.role==='dev'&&executed)return {result_ref:executed,reused:true,...await devReturn(executed),candidate_participation:await candidateParticipation(s,task.id),instruction:'This entry runs its executor once per call. Read this result and nominate it.',...(reviewUpdates?{review_updates:await reviewUpdates()}:{})};
  for(const ref of args.refs){try{await resolveHandoff(String(ref));}catch{return {error:'invalid_task_reference',ref,task_ref:'task:'+task.id,instruction:'Use record refs owned by this task, or an authorized parent/child task: ref. For another task original, use read_managed_task(task_id, source).'};}}
  const revision=(await records.get(task.id)).revision,context=await environment.prepare(args.role);
  try{
   const [candidateRow]=await sql`SELECT task_history_field(data,'version') AS version FROM task_history WHERE task_id=${taskId} AND id>${await historyFloor()} AND type='role_candidate' AND task_history_field(data,'role')=${String(args.role)} ORDER BY id DESC LIMIT 1`;
   const sourceVersion=candidateRow?.version??null;
   const inputKey=sha(JSON.stringify({role:args.role,purpose:args.purpose,refs:args.refs,revision,attempt:task.attempt,candidate_key:args.role==='dev'?undefined:candidateKey(await latestRoleCandidate(s,task.id)),...(args.role==='dev'?environment.executor?{round:environment.executor.round}:{}:{candidate_version:sourceVersion})}));
   const role=args.role,dev=role==='dev',executor=dev?environment.executor:undefined;
   const instance=await roleInstance(s,task,role,executor?.harness,!!executor);
   const {assignment,handoff,replay,version}=await s.pg.transaction(async tx=>{
    await lockTaskRoleInstance(s,task,instance.id);
    const [existing]=await tx`SELECT * FROM role_assignments WHERE instance_id=${String(instance.id)} AND input_ref=${inputKey} FOR UPDATE`;
    const assignment=existing?.id??randomId(),version=existing?.candidate_version??sourceVersion;
    if(existing?.status==='completed')return {assignment,handoff:null,replay:String(existing.result_ref),version};
    // Running with a run still going is this delegation at work. Running without one is the interruption rule's case
    // (interruptRoleAssignments): its holder lost the task's claim to a preemption and could not record the end, so the
    // same delegation continues it here instead of being refused on every resume.
    if(existing?.status==='running'&&(await tx`SELECT 1 FROM task_runs WHERE task_id=${taskId} AND assignment_id=${String(existing.id)} AND status='running' LIMIT 1`).length)
     stop('role_run_already_active','retry_wait');
    if(existing)await tx`UPDATE role_assignments SET status='running' WHERE id=${assignment}`;
    else await tx`INSERT INTO role_assignments(id,task_id,instance_id,revision,candidate_version,status,input_ref)
      VALUES(${assignment},${taskId},${String(instance.id)},${revision},${version},'running',${inputKey})`;
    const handoff=existing?null:await traceEvent(s,task.id,'role_handoff',{assignment_id:assignment,role,purpose:args.purpose,refs:args.refs,revision},task.trace_run_id,'role:manager',args.refs);
    return {assignment,handoff,replay:null,version};
   });
   if(replay){if(executor)executed=replay;return {result_ref:replay,reused:true,...(dev?await devReturn(replay):{}),candidate_participation:await candidateParticipation(s,task.id),...(dev&&reviewUpdates?{review_updates:await reviewUpdates()}:{})};}
   const finishAssignment=async(status:'paused'|'failed')=>{
    try{
     await s.pg.transaction(async tx=>{
      await lockTaskRoleInstance(s,task,instance.id);
      await tx`UPDATE role_assignments SET status=${status} WHERE id=${assignment} AND status='running'`;
     });
    }catch(error){
     // The claim was taken (preemption, a pause): the next claim continues the assignment, and the error that ended
     // this holder is the one to report, not the refused write.
     if((error as any)?.code!=='task_claim_revoked')throw error;
    }
   };
   try{
   const observerChanges=!dev?await refreshCandidateChanges():undefined;
   // Worker roles share the entry's inspection, GitHub read, memory and command tools; only executor delivery/finishing tools stay exclusive to dev.
   // runRole filters offered tools again against the role's own permissionSnapshot (#381, #1121).
   const devExclusive=new Set(['submit_delivery','submit_report','push_bot_branch','post_review','create_pull_request','report_development_milestone','rerun_failed_run','dispatch_workflow','write_board_data','automation_script_assist','subscribe_event','cancel_event_subscription',...(generic||softwareRequest(task)?['github_write']:[])]);
   const narrow=dev?spec.tools??[]:(environment.observerTools??spec.tools??[]).filter(t=>!devExclusive.has(t.function.name)&&!t.function.name.startsWith('finish_'));
   const current=await records.get(task.id),taskFacts=await records.facts(task.id);
   const roleTools=appendMissingTools(narrow,[readRecord,...(dev?[]:[findings])]);
   const roleSpec:AgentSpec<any>={...spec,candidateSnapshot:dev?(environment.writerSnapshot??environment.snapshot??spec.candidateSnapshot):undefined,onRun:async id=>{environment.bindRun?.(id);await spec.onRun?.(id);},adapter:undefined,pi:undefined,tools:roleTools,system:dev?spec.system:'Inspect the candidate in the shared task workspace (reusing existing dependencies, build caches and test artifacts when present). Do not modify tracked source files or claim unexecuted checks.',prompt:JSON.stringify({task_id:task.id,contract:current.contract,bot_identity:botIdentity,delivery_context:deliveryContext,task_facts:taskFacts,...(parsedSpecPrompt.event_work?{event_work:parsedSpecPrompt.event_work}:{}),...(parsedSpecPrompt.trusted_participants?{trusted_participants:parsedSpecPrompt.trusted_participants}:{}),...(observerChanges?{candidate_changes:observerChanges}:{}),purpose:args.purpose,refs:args.refs,handoff_ref:handoff,previous_acceptance:current.acceptance,source_context:dev?spec.prompt:undefined}),execute:commonExecute,finish:dev?spec.finish:{name:'submit_role_result',validate:validateFindings},finalizationTools:dev?spec.finalizationTools:['submit_role_result'],validate:dev?spec.validate:content=>validateFindings(JSON.parse(content))};
   const result=await runRole({...roleSpec,task:dev?task:{...task},prompt:JSON.stringify({...JSON.parse(roleSpec.prompt),candidate_version:version})},role,assignment,executor?.harness,{entryExecutor:!!executor,prepare:executor?.prepare??environment.worker,...(dev?{snapshot:environment.snapshot}:{})});
   if(executor)executed=result.reference;
   if(dev)await refreshCandidateChanges();
   return {result_ref:result.reference,instance_id:result.instance_id,...(dev?await devReturn(result.reference):{}),candidate_participation:await candidateParticipation(s,task.id),...(dev&&reviewUpdates?{review_updates:await reviewUpdates()}:{})};}catch(error){
    // A worker paused for maintenance (#1463) keeps its assignment: the Manager's delegation is sent again after the update
    // with the same input key, and the same assignment continues the worker's native session.
    if(isPaused(error)){await finishAssignment('paused');await traceEvent(s,task.id,'role_assignment_paused',{assignment_id:assignment,role},task.trace_run_id,'framework');throw error;}
    // A run whose lease was taken over no longer owns the assignment: the current run decides its status.
    if((error as any)?.code!=='lease_epoch_stale'&&(error as any)?.code!=='task_claim_revoked')await finishAssignment('failed');const admission=error instanceof UnsupportedCapabilityError?error.observation:undefined;
    await traceEvent(s,task.id,'role_assignment_fault',{assignment_id:assignment,role,code:(error as any).code??'runtime_fault',...(admission?{started:false,admission_ref:admission.admission_ref}:{})},task.trace_run_id,'framework');
    if(error instanceof UnsupportedCapabilityError)return {error:'unsupported_capability',...error.observation,assignment_id:assignment,detail:error.detail,instruction:'Use these actual role/environment capabilities to decide whether to choose another eligible role or environment, wait, or request help. This assignment did not start; its requirements are unchanged.'};
    throw error;}
  }finally{await context?.();}
 }};
 let result:T;
 try{result=(await runRole(managerSpec,controller,undefined,undefined,{prepare:environment.controller})).result;await writes.flush();}
 finally{await writes.settle();}
 const dispositionResult=(result as any)?.manager_disposition;
 // A review's Manager decider either nominates (publish/next round) or defers; both finish_coordination and a Harness turn
 // ending without a nomination arrive here, so the defer decision is recorded exactly once for either path.
 if(dispositionResult&&(String(task.kind).startsWith('review.')||environment.entry==='review')&&['continue','wait'].includes(dispositionResult.action))
  await publicationDecision(s,task,'defer',{reason:dispositionResult.reason,manager_action:dispositionResult.action,caused_by:dispositionTrace.filter(Boolean)});
 if(dispositionResult)return stop(dispositionResult.action==='needs_help'?'manager_needs_help':'manager_deferred',dispositionResult.action==='needs_help'?'needs_help':'retry_wait',JSON.stringify(dispositionResult),dispositionResult.delay_seconds*1000);
 return result;
}
