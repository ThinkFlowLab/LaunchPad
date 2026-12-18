import { interruptRoleAssignments, resetTaskRoleSessions } from '../roles/repo/runtime.js';
import { deleteDevelopmentCandidate } from '../storage/task-payload-blobs.js';
import {requestIntegration} from './integration.js';
import {traceSource} from './trace.js';
import {taskPermissions} from './configuration.js';
import {attachChild} from './children.js';
import {liveRoleConfiguration} from '../roles/definition.js';
import {relateTasks} from './followups.js';
import {setTaskPriority} from './priority.js';
import type { Store, Row } from '../storage/database.js';
import { randomId, fields, fail, digest, object, text, HttpError, type Json } from '../core/security.js';
import { type Actor, pgScope, repository } from '../app/auth.js';
import { ownedBotPr } from '../review/repo.js';
import { TaskRecords } from './service.js';
import { auditTask, traceEvent, tracePublication } from './trace.js';
import { captureTaskConfiguration } from './configuration.js';
import { submitSteering, validateSteeringInstruction } from './steering.js';
import { expr, insertTask, readTask, updateTask } from './repo/tasks.js';
import { oldRows } from './repo/shape.js';
import { assertManagedTask, assertManagedExecution, assertTaskCaller, checkTaskCaller, createManagedTask, operatorTaskCaller, sourceTiers, taskCallerActor, type TaskCaller } from './management.js';
import { TaskError } from '../agent/common.js';
import { readEvidence } from './evidence.js';
import { obsoleteOrigin } from './obsolete.js';
import { taskTraceAccess,taskControllerReads } from '../memory/access.js';
import { assertRequestPullRequest, genericTask, isRequestedTask, pullRequestRefusal, softwareRequest } from './pull-request.js';
import { assertGrantable, currentProjectRefusal, grantedWrites, grantTaskWrites, requestedWrites, setGrant } from './grants.js';
import { assertCeiling } from '../projects/ceiling.js';
import { recordBasis, requestBasis } from '../dispatch/basis.js';
import { cancelTaskEventSubscription } from './event-subscriptions.js';
import { cancelTaskWakeup, scheduleTaskWakeup } from './wakeups.js';
import { resolvedTaskCandidate, storedInput, taskInput } from '../storage/payloads.js';
import { summarizeTaskTitle } from './summary.js';
import { developmentTaskEndpoint, taskEndpointDescription, taskEndpoints } from './endpoints.js';
import { validateWorkflowDispatchPolicy, type TaskWorkflowDispatchPolicy } from './workflow-dispatch.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import { assertHumanBoardAdminActor } from '../public-board/management.js';
import { planFirstCommand } from './plan-first.js';
import { resolveDecisionItemsForTask } from '../decisions/projection.js';

export interface NormalizedTaskTarget {
  type: 'issue' | 'pr' | 'branch' | 'commit';
  number?: number;
  ref?: string;
}

/** A refusal names every accepted value and the development mapping, so the next call corrects one field instead of guessing. */
function invalidTaskEndpoint(): never {
  return fail(400, 'invalid_task_endpoint', 'contract.endpoint', { accepted: [...taskEndpoints], development: developmentTaskEndpoint, message: taskEndpointDescription });
}

export function normalizeTaskTarget(raw: unknown): NormalizedTaskTarget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return fail(400, 'invalid_task_target');
  fields(raw as Json, ['type', 'number', 'ref']);
  const entry = raw as Record<string, unknown>;
  const rawType = entry.type === 'pull_request' ? 'pr' : entry.type;
  if (typeof rawType !== 'string' || !['issue', 'pr', 'branch', 'commit'].includes(rawType)) return fail(400, 'invalid_task_target');
  const type = rawType as NormalizedTaskTarget['type'];
  if (type === 'issue' || type === 'pr') {
    if (!Number.isSafeInteger(entry.number) || Number(entry.number) < 1) return fail(400, 'invalid_task_target');
    if (entry.ref !== undefined && (typeof entry.ref !== 'string' || !entry.ref.trim() || entry.ref.length > 256 || /[\0\s]/.test(entry.ref.trim()))) return fail(400, 'invalid_task_target');
    return { type, number: Number(entry.number), ...(entry.ref ? { ref: entry.ref.trim() } : {}) };
  }
  if (typeof entry.ref !== 'string' || !entry.ref.trim() || entry.ref.length > 256 || /[\0\s]/.test(entry.ref.trim())) return fail(400, 'invalid_task_target');
  if (entry.number !== undefined && (!Number.isSafeInteger(entry.number) || Number(entry.number) < 1)) return fail(400, 'invalid_task_target');
  return { type, ref: entry.ref.trim(), ...(entry.number !== undefined ? { number: Number(entry.number) } : {}) };
}

const terminal=['succeeded','pr_opened','completed','cancelled','superseded'];
const replies=(kind:string)=>kind.startsWith('review.')||kind.startsWith('workflow.');
/** Whether a task's writes include changing code and delivering it as a pull request. */
const holdsDevelopment=async(store:Store,task:Row)=>{const writes=(await taskPermissions(store,task)).writes;return ['code','pull_request'].every(write=>writes.includes(write));};

// What an answer to a decision may name about the durable item it answers (#55, slice 2): the item, the revision the
// reader saw and the question they saw. Each is optional — an older client answers without them — and each is refused
// outright when it is not exactly what the server writes.
function optionalDecisionField(value: unknown, field: string, pattern: RegExp): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && pattern.test(value)) return value;
  return fail(400, 'decision_invalid', field);
}
const DECISION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DECISION_REVISION = /^\d{1,19}$/;
const DECISION_FINGERPRINT = /^[a-f0-9]{64}$/;
/** Shared task mutation boundary for the console, management tools and future message adapters. */
export class TaskCommands {
  // `tick` runs the engine's next tick; awaited where a command has committed, so the claim it allows starts before the
  // command answers.
  constructor(readonly store:Store, readonly hooks:{active?:(id:string)=>boolean;tick?:()=>void|Promise<void>}={}){}
  private async sourceVisible(task:Row):Promise<boolean>{
    try{await assertManagedExecution(this.store,task);return true;}
    catch(error){if(error instanceof HttpError||error instanceof TaskError)return false;throw error;}
  }
  /**
   * The task if `user` may see it. A status that decides a write is read again, locked, in the write's transaction.
   */
  private async scopedTask(user:Actor,id:string):Promise<Row|undefined>{
    const sql=this.store.pg.sql;
    if(!(await sql`SELECT 1 FROM tasks WHERE id=${id} AND ${pgScope(sql,user,'repository_id')}`).length)return undefined;
    return await readTask(this.store,id) as Row|undefined;
  }
  /** The role caller is an issued object supplied only by trusted runtime/transport code, never an HTTP field. */
  async api(user:Actor,method:string,url:URL,input:Json,caller?:TaskCaller):Promise<Json|undefined> {
    const target = /^\/api\/tasks\/([^/]+)\//.exec(url.pathname);
    if (caller) {
      await assertTaskCaller(this.store,caller,true); await checkTaskCaller(this.store,caller);
      if (url.pathname === '/api/tasks' && method === 'POST') {
        if (input.repository_id !== caller.project_id) fail(403,'task_project_mismatch');
      } else if (target) await assertManagedTask(this.store,caller,target[1]!,true);
      else return fail(403,'task_operation_forbidden');
    } else if (target && method !== 'GET') {
      const project=(await this.store.pg.sql`SELECT repository_id FROM tasks WHERE id=${target[1]!}`)[0]?.repository_id;
      if(project) await operatorTaskCaller(this.store,user,project);
    }
    const sql=this.store.pg.sql;
    const integrate=/^\/api\/tasks\/([^/]+)\/integrate$/.exec(url.pathname);
    if(integrate&&method==='POST'){
      fields(input,['base_ref','reason']);const task=await this.scopedTask(user,integrate[1]!);if(!task)fail(404,'task_not_found');
      if(typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>2000||typeof input.base_ref!=='string')fail(400,'invalid_integration_request');
      const ref=/^task_history:(\d+)$/.exec(input.base_ref as string),[row]=ref?await sql`SELECT h.data FROM task_history h JOIN tasks t ON t.id=h.task_id WHERE h.id=${Number(ref[1])} AND h.type='version_reference' AND t.repository_id=${task!.repository_id}`:[];
      const version=row?JSON.parse(row.data):null;
      if(version?.purpose!=='current_main'||!/^([a-f0-9]{40})$/.test(version?.commit_sha??''))return {error:'integration_base_reference_required',discovery:{tool:'read_version_context',arguments:{}}};
      if(!await holdsDevelopment(this.store,task!))fail(403,'task_external_write_forbidden');
      const result=JSON.parse(task!.result||'null'),saved=taskInput(this.store, task!.input);
      const owned=!saved.bot_pr&&result?.pr_number?await ownedBotPr(this.store,String(task!.repository_id),Number(result.pr_number)):undefined;
      await requestIntegration(this.store,task!,version.commit_sha,'agent_requested:'+String(input.reason),saved.bot_pr??(result?.pr_number?(()=>{if(!owned)fail(409,'integration_pr_unavailable');return {id:owned!.pr_id,number:result.pr_number,state:'open',draft:false,user:{id:owned!.author_id},head:{sha:result.sha,ref:owned!.branch,repo:{id:owned!.head_repository_id}},base:{ref:saved.base_branch}};})():undefined));
      await traceEvent(this.store,task!.id,'integration_decision',{base_ref:input.base_ref,reason:input.reason,actor:caller?.role??user.id},null,caller?'role:'+caller.role:'user:'+user.id);await this.hooks.tick?.();return {status:'integrating',task_id:task!.id};
    }
    const relation=/^\/api\/tasks\/([^/]+)\/relate$/.exec(url.pathname);
    if(relation&&method==='POST'){
      fields(input,['task_id','key','relationship','reason','evidence']);const task=await this.scopedTask(user,relation[1]!);if(!task)fail(404,'task_not_found');
      try{return await relateTasks(this.store,task!,input,'user:'+user.id);}catch(e){return fail(400,(e as Error).message);}
    }
    const priority=/^\/api\/tasks\/([^/]+)\/priority$/.exec(url.pathname);
    if(priority&&method==='POST'){
      fields(input,['priority','reason']);
      const task=await this.scopedTask(user,priority[1]!);if(!task)fail(404,'task_not_found');
      const result=await setTaskPriority(this.store,task!.id,input.priority,input.reason,'user:'+user.id);await auditTask(this.store,user.id,'task.priority',task!.id,task!.repository_id);await this.hooks.tick?.();return result;
    }
    const grant=/^\/api\/tasks\/([^/]+)\/writes$/.exec(url.pathname);
    if(grant&&method==='POST'){
      // grant_writes (#814): the Manager, or a person who may manage the project's tasks, sets a generic task's writes.
      fields(input,['writes','reason']);
      const task=await this.scopedTask(user,grant[1]!);if(!task)fail(404,'task_not_found');
      const config=caller?await liveRoleConfiguration(this.store,caller.project_id):null;
      if(caller&&caller.role!==config!.controller.role)fail(403,'grant_writes_manager_only');
      // A Manager never lends a write it does not hold itself: its permissions as issued to this run and as configured now.
      const live=config?.roles.find(r=>r.role_id===caller!.role)?.permissions,granter=[...(caller?.permissions?[caller.permissions]:[]),...(live?[live]:[])];
      const requestedList = Array.isArray(input.writes) ? input.writes : [];
      const currentGranted = await grantedWrites(this.store, String(task!.id)) ?? [];
      if (!caller) {
        if (requestedList.includes('board_data') && !currentGranted.includes('board_data') && user.context) {
          await assertHumanBoardAdminActor(this.store, user.context);
        }
        if (requestedList.includes('workflow_dispatch') && !currentGranted.includes('workflow_dispatch')) {
          const parsedInput = taskInput(this.store, task!.input);
          if (!parsedInput?.workflow_dispatch_policy) {
            fail(400, 'workflow_dispatch_policy_required', 'workflow_dispatch_policy');
          }
          validateWorkflowDispatchPolicy(parsedInput.workflow_dispatch_policy, 'workflow_dispatch_policy');
        }
      }
      const result=await grantTaskWrites(this.store,task!,input,caller?'role:'+caller.role:'user:'+user.id,granter);await this.hooks.tick?.();return result as unknown as Json;
    }
    const cancelSubscription = /^\/api\/tasks\/([^/]+)\/subscriptions\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelSubscription && method === 'POST') {
      fields(input, ['reason']);
      const task = await this.scopedTask(user, cancelSubscription[1]!);
      if (!task) return fail(404, 'task_not_found');
      const reason = input.reason !== undefined ? text(input.reason, 500) : undefined;
      const actor = caller ? 'role:' + caller.role : 'user:' + user.id;
      const result = await cancelTaskEventSubscription(this.store, String(task.id), cancelSubscription[2]!, actor, reason);
      if (result.error === 'subscription_not_found') return fail(404, 'subscription_not_found');
      this.store.audit(user.id, 'task.subscription.cancel', cancelSubscription[2]!, task.repository_id);
      await this.hooks.tick?.();
      return result as unknown as Json;
    }
    const scheduleWakeup = /^\/api\/tasks\/([^/]+)\/wakeup$/.exec(url.pathname);
    if (scheduleWakeup && method === 'POST') {
      // A person (or the Manager) arranges one resume of a parked task; the timer reuses the event-subscription wake (#39).
      fields(input, ['at', 'in_seconds', 'note']);
      const task = await this.scopedTask(user, scheduleWakeup[1]!);
      if (!task) return fail(404, 'task_not_found');
      const actor = caller ? 'role:' + caller.role : 'user:' + user.id;
      const result = await scheduleTaskWakeup(this.store, task!, input, actor);
      this.store.audit(user.id, 'task.wakeup.schedule', String(task!.id), task!.repository_id);
      await this.hooks.tick?.();
      return result as unknown as Json;
    }
    const cancelWakeup = /^\/api\/tasks\/([^/]+)\/wakeup\/cancel$/.exec(url.pathname);
    if (cancelWakeup && method === 'POST') {
      fields(input, ['reason']);
      const task = await this.scopedTask(user, cancelWakeup[1]!);
      if (!task) return fail(404, 'task_not_found');
      const reason = input.reason !== undefined ? text(input.reason, 500) : undefined;
      const actor = caller ? 'role:' + caller.role : 'user:' + user.id;
      const result = await cancelTaskWakeup(this.store, String(task!.id), actor, reason);
      this.store.audit(user.id, 'task.wakeup.cancel', String(task!.id), task!.repository_id);
      await this.hooks.tick?.();
      return result as unknown as Json;
    }
    const steering=/^\/api\/tasks\/([^/]+)\/steering$/.exec(url.pathname);
    if(steering&&method==='POST'){
      fields(input,['instruction']);
      if(!await this.scopedTask(user,steering[1]!))fail(404,'task_not_found');
      const instruction=validateSteeringInstruction(input.instruction),actor=caller?'role:'+caller.role:String(user.id),source=caller?'role:'+caller.role:'console';
      let result:Json|undefined;
      await this.store.pg.transaction(async()=>{
        const task=await readTask(this.store,steering[1]!,true) as Row|undefined;
        if(!task)return fail(404,'task_not_found');
        if(terminal.includes(task.status))return fail(409,'task_already_delivered');
        result=await submitSteering(this.store,task,{instruction,actor,source}) as unknown as Json;
      });
      await this.hooks.tick?.();
      return result!;
    }
    const intervention=/^\/api\/tasks\/([^/]+)\/(pause|cancel|instructions|adopt-config)$/.exec(url.pathname);
    if(intervention&&method==='POST'){
      if(!await this.scopedTask(user,intervention[1]!))return fail(404,'task_not_found');
      const action=intervention[2]!,records=new TaskRecords(this.store);
      fields(input,action==='instructions'?['instruction']:[]);
      const id=await this.store.pg.transaction(async sql=>{
        const task=await readTask(this.store,intervention[1]!,true) as Row|undefined;if(!task)return fail(404,'task_not_found');
        if(terminal.includes(task.status))fail(409,'task_already_delivered');
        if(action==='adopt-config'&&(this.hooks.active?.(task.id)||task.status==='running'))fail(409,'pause_and_wait_for_checkpoint');
        if(action==='adopt-config'&&(await sql`SELECT 1 FROM github_effects WHERE task_id=${task.id} AND state<>'pending'`).length)fail(409,'task_config_after_publication');
        if(action==='instructions'){
          if(typeof input.instruction!=='string'||!input.instruction.trim()||input.instruction.length>16000)fail(400,'invalid_task_instruction');
          await records.history(task.id,'supplemental_instruction',{instruction:input.instruction,actor:user.id});
        }else if(action==='adopt-config'){
          const previous=Number((await sql`SELECT revision FROM task_execution_configs WHERE task_id=${task.id}`)[0]?.revision??0);
          await sql`DELETE FROM task_execution_configs WHERE task_id=${task.id}`;
          // RoleDefinitionV2 rebinds the same instances on the next run, preserving their snapshot lineage.
          await resetTaskRoleSessions(this.store,task);
          await sql`UPDATE task_records SET candidate=NULL,acceptance=NULL,pending=NULL,rounds=0 WHERE task_id=${task.id}`;
          const saved=taskInput(this.store, task.input);
          await updateTask(this.store,task.id,{input:await storedInput(this.store,{...saved,configuration_revision:previous+1},String(task.repository_id)),status:'queued',phase:'prepare',workspace_id:null,generation:null,
            result:null,model_started:0,publication_started:0,error_code:null,next_run_at:0,attempt:expr(sql=>sql`attempt+1`)});
          await records.history(task.id,'configuration_adopted',{previous_revision:previous,revision:previous+1,actor:user.id,previous_run:(await sql`SELECT id FROM task_runs WHERE task_id=${task.id} ORDER BY seq DESC LIMIT 1`)[0]?.id??null});
        }else{
          // Revoke the execution claim first. A late model/tool result cannot overwrite the intervention.
          await sql`DELETE FROM task_claims WHERE task_id=${task.id}`;
          await updateTask(this.store,task.id,{status:action==='pause'?'paused':'cancelled',claim_token:null,error_code:'user_'+action,updated_at:new Date().toISOString()});
          await sql`UPDATE task_runs SET status='interrupted',ended_at=now(),stop_reason=${'user_'+action} WHERE task_id=${task.id} AND status='running'`;
          await interruptRoleAssignments(this.store,[String(task.id)]);
        }
        await traceEvent(this.store,task.id,'intervention',{action,...input},null,'user:'+user.id);
        await auditTask(this.store,user.id,'task.'+action,task.id,task.repository_id);
        return String(task.id);
      });
      if(action==='adopt-config')await this.hooks.tick?.();
      return {task:withResolvedCandidate(this.store,await records.get(id))};
    }
    const contractMatch=/^\/api\/tasks\/([^/]+)\/contract$/.exec(url.pathname);
    if(contractMatch&&method==='PATCH'){
      fields(input,['contract','expected_revision']);
      if(!await this.scopedTask(user,contractMatch[1]!))fail(404,'task_not_found');
      const records=new TaskRecords(this.store),contract={...(input.contract as any),source:{type:'human_revision',actor:user.id},completeness:'explicit'};
      const id=await records.atomic(async()=>{
        const task=await readTask(this.store,contractMatch[1]!,true) as Row|undefined;if(!task)return fail(404,'task_not_found');
        if(this.hooks.active?.(task.id)||task.status==='running')fail(409,'task_already_running');
        if(terminal.includes(task.status)||(await this.store.pg.sql`SELECT 1 FROM github_effects WHERE task_id=${task.id} AND state<>'pending'`).length)fail(409,'task_contract_after_publication');
        if(!Number.isSafeInteger(input.expected_revision))fail(400,'invalid_task_revision');
        try{await records.contract(task.id,contract,Number(input.expected_revision));}catch(error){fail((error as Error).message==='task_revision_changed'?409:400,(error as Error).message);}
        const saved=taskInput(this.store, task.input);
        // A generic task (#814) chooses its delivery again under the revised contract.
        await updateTask(this.store,task.id,{input:await storedInput(this.store,{...saved,contract,request:isRequestedTask(task)?contract.goal:saved.request,...(genericTask(task)?{delivery:null}:{})},String(task.repository_id)),
          status:'queued',phase:'prepare',workspace_id:null,generation:null,result:null,model_started:0,publication_started:0,error_code:null,next_run_at:0,attempt:expr(sql=>sql`attempt+1`)});
        await this.store.pg.sql`DELETE FROM github_effects WHERE task_id=${task.id} AND state='pending'`;
        await deleteDevelopmentCandidate(this.store, String(task.id));
        await traceEvent(this.store,task.id,'intervention',{action:'contract_revision',before:(await records.get(task.id)).revision-1,after:contract,reason:'explicit user contract revision'},null,'user:'+user.id);
        const revised=(await readTask(this.store,task.id))! as Row;
        // A contract revision never grants a write: a generic task asks for a PR in its contract only while it holds the grant.
        const pullRequest=genericTask(revised)?contract.endpoint==='reviewable_pull_request':softwareRequest(revised);
        if(pullRequest)await assertCeiling(this.store,String(revised.repository_id),'develop');
        // A generic task is only checked here (no permission wait is recorded by an API call), so the refusal keeps its own code.
        if(pullRequest&&genericTask(revised)){const refusal=await pullRequestRefusal(this.store,revised);if(refusal)fail(403,refusal.code);}
        else if(pullRequest)try{await assertRequestPullRequest(this.store,revised);}catch(error){if(error instanceof TaskError)fail(403,error.code);throw error;}
        await auditTask(this.store,user.id,'task.contract',task.id,task.repository_id);
        return String(task.id);
      });await this.hooks.tick?.();return {task:withResolvedCandidate(this.store,await records.get(id))};
    }
    const contextMatch=/^\/api\/repositories\/([^/]+)\/context$/.exec(url.pathname);
    if(contextMatch&&(method==='GET'||method==='PATCH')){
      repository(this.store,user,contextMatch[1]!);const records=new TaskRecords(this.store);
      if(method==='GET')return {context:await records.project(contextMatch[1]!)};
      fields(input,['facts','expected_revision']);
      if(!Number.isSafeInteger(input.expected_revision)||Number(input.expected_revision)<0)fail(400,'invalid_project_revision');
      try{await records.setProject(contextMatch[1]!,input.facts as any,Number(input.expected_revision));}
      catch(error){fail((error as Error).message==='project_revision_changed'?409:400,(error as Error).message);}
      this.store.audit(user.id,'project.context',contextMatch[1]!,contextMatch[1]!);return {context:await records.project(contextMatch[1]!)};
    }
    if(url.pathname==='/api/tasks'&&method==='POST') {
      fields(input,['repository_id','request','contract','intent','writes','target','executor_role','workflow_dispatch_policy','board_data_rule_ids',...(caller?['execute','as_child']:['workflow_changes'])]);
      if(typeof input.repository_id!=='string'||typeof input.request!=='string'||!input.request.trim()||input.request.length>60000)fail(400,'invalid_task_request');
      repository(this.store,user,input.repository_id as string);
      const taskTarget = normalizeTaskTarget(input.target);
      const id=randomId(),now=new Date().toISOString();
      const contract=input.contract as any;
      if(!contract||!Array.isArray(contract.criteria)||!contract.criteria.length||typeof contract.endpoint!=='string'||!contract.endpoint.trim())fail(400,'invalid_task_contract');
      if(input.intent!==undefined&&!['report','development','review','test'].includes(String(input.intent)))fail(400,'invalid_task_intent');
      const development=input.intent==='development'||input.intent===undefined&&contract.endpoint==='reviewable_pull_request';
      if(development&&contract.endpoint!=='reviewable_pull_request'||input.intent==='report'&&contract.endpoint!=='report'||(input.intent==='review'||input.intent==='test')&&contract.endpoint==='reviewable_pull_request')invalidTaskEndpoint();
      // One generic task kind (#814, #1122): intent and endpoint still decide the writes it starts with, never a separate pipeline.
      const writes=requestedWrites({writes:input.writes,intent:input.intent,endpoint:contract.endpoint}),kind='task.request';
      // Deprecated compatibility field (#1269): workflow changes no longer require task-level confirmation; accept boolean and ignore it.
      if(input.workflow_changes!==undefined&&typeof input.workflow_changes!=='boolean')fail(400,'invalid_workflow_changes');
      if (input.executor_role !== undefined && (typeof input.executor_role !== 'string' || !input.executor_role.trim()) || caller && input.execute !== undefined && typeof input.execute !== 'boolean') fail(400,'invalid_task_executor');
      const roleConfig = await liveRoleConfiguration(this.store, String(input.repository_id));
      const controller = roleConfig.controller.role;
      const explicitRole = typeof input.executor_role === 'string' ? input.executor_role.trim() : undefined;
      const defaultHint = explicitRole ?? (input.intent === 'review' ? 'reviewer' : input.intent === 'test' ? 'test' : undefined);
      const suggestedRole = defaultHint && defaultHint !== controller ? defaultHint : undefined;
      // Validate explicit executor_role if supplied (rejecting evaluator or unknown roles), then unify every regular
      // project task onto the Task Manager team (`executor_role = null`). Only a non-delegating self-executing role
      // caller (`source_kind === 'role'` with `delegation !== 'allow'`) keeps its own executor role.
      const callerNonDelegatingSelf = Boolean(
        caller &&
        caller.kind === 'role' &&
        caller.role !== controller &&
        caller.permissions?.delegation !== 'allow',
      );
      if (explicitRole) {
        const targetRole = roleConfig.roles.find(r => r.role_id === explicitRole && r.enabled);
        if (!targetRole || targetRole.kind === 'evaluator') fail(403, 'task_executor_unavailable');
      }
      const team = !callerNonDelegatingSelf && (!caller || caller.kind === 'operator' || caller.role === controller || caller.permissions?.delegation === 'allow');
      const requestedExecutor: string | null | undefined = team ? null : explicitRole;
      if(caller && caller.role === controller){const definition=roleConfig.roles.find(r=>r.role_id===caller.role);
        if(caller.permissions?.delegation!=='allow'||definition?.permissions.delegation!=='allow')fail(403,'task_delegation_forbidden');}
      if(writes.includes('pull_request')){
        // A PR is the project's ordinary development authority. Parent linkage adds no authority.
        await assertCeiling(this.store,String(input.repository_id),'develop');
        const project=await currentProjectRefusal(this.store,String(input.repository_id),'pull_request');if(project)fail(403,project.code);
        if(caller?.source_task_id){const source=await this.projectTask(caller.source_task_id,caller.project_id);
          if(!source||!await holdsDevelopment(this.store,source))fail(403,'task_external_write_forbidden');}
      }
      // The other writes need the project's ceiling now; the source's ceiling is checked once the task's origin exists.
      for(const write of writes.filter((write:string)=>write!=='pull_request')){const project=await currentProjectRefusal(this.store,String(input.repository_id),write);if(project)fail(403,project.code,'writes',{write,...project});}
      let workflowDispatchPolicy: TaskWorkflowDispatchPolicy | undefined;
      if (writes.includes('workflow_dispatch') || input.workflow_dispatch_policy !== undefined) {
        if (caller?.kind === 'role') fail(403, 'task_external_write_forbidden', 'writes');
        if (input.workflow_dispatch_policy === undefined || input.workflow_dispatch_policy === null) {
          fail(400, 'workflow_dispatch_policy_required', 'workflow_dispatch_policy');
        }
        workflowDispatchPolicy = validateWorkflowDispatchPolicy(input.workflow_dispatch_policy, 'workflow_dispatch_policy');
      }
      let boardDataRuleIds: string[] | undefined;
      if (writes.includes('board_data') || input.board_data_rule_ids !== undefined) {
        if (caller?.kind === 'role') fail(403, 'task_external_write_forbidden', 'writes');
        if (user.context) await assertHumanBoardAdminActor(this.store, user.context);
        const rawRuleIds = input.board_data_rule_ids;
        if (rawRuleIds !== undefined && rawRuleIds !== null) {
          if (!Array.isArray(rawRuleIds) || rawRuleIds.length === 0 || rawRuleIds.length > 20) {
            return fail(400, 'invalid_board_data_rule_ids', 'board_data_rule_ids');
          }
          const seen = new Set<string>();
          boardDataRuleIds = [];
          for (const rawRuleId of rawRuleIds) {
            const rid = typeof rawRuleId === 'string' ? rawRuleId.trim() : '';
            if (!rid) fail(400, 'invalid_board_data_rule_ids', 'board_data_rule_ids');
            if (!await getBoardTaskDataRule(this.store, String(input.repository_id), rid)) fail(404, 'board_task_data_rule_not_found', 'board_data_rule_ids');
            if (!seen.has(rid)) { seen.add(rid); boardDataRuleIds.push(rid); }
          }
        }
      }
      // Validate before insertion; rollback also removes trigger-created records on failure.
      if(input.as_child!==undefined&&typeof input.as_child!=='boolean')fail(400,'invalid_child_task');
      if(input.as_child&&(!caller?.source_task_id||caller.role!==(await liveRoleConfiguration(this.store,caller.project_id)).controller.role))fail(403,'child_task_manager_required');
      if(input.as_child){
        const controller=(await liveRoleConfiguration(this.store,caller!.project_id)).roles.find(r=>r.role_id===caller!.role);
        if(caller!.permissions?.delegation!=='allow'||controller?.permissions.delegation!=='allow')fail(403,'task_delegation_forbidden');
        const parent=await this.projectTask(caller!.source_task_id!,caller!.project_id);
        if(!parent)fail(403,'task_project_mismatch');
        if(writes.includes('pull_request')&&!await holdsDevelopment(this.store,parent!))fail(403,'task_external_write_forbidden');
      }
      // Replays of a call that only passed intent/endpoint keep their earlier keys; explicit writes and target are part of the key.
      const sourceRevision=caller?.source_task_id?(await sql`SELECT revision FROM task_records WHERE task_id=${caller.source_task_id}`)[0]?.revision:null;
      const key=caller?'managed:'+digest(JSON.stringify([caller.owner_key,caller.source_message,caller.source_task_id,
        sourceRevision,input.request,contract,explicitRole??caller.role,...(input.as_child?['child']:[]),...(development?['development']:[]),...(input.writes!==undefined?[{writes}]:[]),...(taskTarget?[{target:taskTarget}]:[])])):null;
      const legacyKey=development&&caller&&!taskTarget?'managed:'+digest(JSON.stringify([caller.owner_key,caller.source_message,caller.source_task_id,
        sourceRevision,input.request,contract,explicitRole??caller.role,...(input.as_child?['child']:[])])):null;
      let [previous]=key?await sql`SELECT id FROM tasks WHERE unique_key=${key}`:[];
      if(!previous&&legacyKey)[previous]=await sql`SELECT id FROM tasks WHERE unique_key=${legacyKey} AND kind='task.request'`;
      if(previous){await assertManagedTask(this.store,caller!,previous.id,true);return {id:previous.id,replayed:true};}
      const objectNumber = taskTarget && (taskTarget.type === 'issue' || taskTarget.type === 'pr') ? taskTarget.number ?? null : null;
      const repositoryId=String(input.repository_id);
      await this.store.pg.transaction(async()=>{await createManagedTask(this.store,caller??await operatorTaskCaller(this.store,user,repositoryId),requestedExecutor,async executor=>{
        // A unified team task stores no executor_role (optional suggested_role is advisory only).
        const saved={generic:true,delivery:null,...(input.intent?{intent:input.intent}:{}),...(taskTarget?{target:taskTarget}:{}),...(workflowDispatchPolicy?{workflow_dispatch_policy:workflowDispatchPolicy}:{}),...(boardDataRuleIds?{board_data_rule_ids:boardDataRuleIds}:{}),...(suggestedRole&&team?{suggested_role:suggestedRole}:{}),...(executor&&!team?{executor_role:executor}:{})};
        await insertTask(this.store,{id,repository_id:repositoryId,kind,status:input.execute===false?'paused':'queued',summary:summarizeTaskTitle(input.request,160),object_number:objectNumber,
          input:await storedInput(this.store,{request:input.request,contract,...saved},repositoryId),unique_key:key,created_at:now,updated_at:now});
        try {await new TaskRecords(this.store).contract(id,{...contract,source:{type:'request',actor:user.id},completeness:'explicit'});}catch{fail(400,'invalid_task_contract');}
        // Persist the authoritative validated contract for executor recovery.
        await updateTask(this.store,id,{input:await storedInput(this.store,{request:input.request,contract:(await new TaskRecords(this.store).get(id)).contract,...saved},repositoryId)});
        await setGrant(this.store,{id,repository_id:input.repository_id},writes,caller?.role?'role:'+caller.role:'user:'+user.id,null);
        // A PR asked for by a person or a Feishu group keeps its basis (#815): the group's grant, or the person's own authority.
        if(writes.includes('pull_request')&&!caller){const basis=await requestBasis(this.store,user.context?.principal_id);if(basis)await recordBasis(this.store,id,basis);}
        await captureTaskConfiguration(this.store,id);
        if(input.as_child)await attachChild(this.store,caller!.source_task_id!,id);
        if (user.context) {
          // The boundary's transaction (store.pg.sql follows it): the task row it inserted is not committed yet.
          await this.store.pg.sql`INSERT INTO task_authorizations (task_id,principal_id,tenant_id,project_id,capability) VALUES (${id},${user.context.principal_id},
            ${this.store.directory.project(repositoryId)!.tenant_id},${repositoryId},${caller?'tasks.manage_own':'tasks.write'})`;
        }
        return id;
      });
      const created=(await readTask(this.store,id))! as Row;
      // The source's ceiling, now that the origin exists: a PR also needs an executor that can change code.
      if(writes.includes('pull_request')){const refusal=await pullRequestRefusal(this.store,created);if(refusal)fail(403,refusal.code,'writes',{write:'pull_request',...refusal});}
      await assertGrantable(this.store,repositoryId,writes.filter(write=>write!=='pull_request'),await sourceTiers(this.store,created));
      // Audited last: the audit is an SQLite row, written at once, and the checks above may still roll the task back.
      await auditTask(this.store,user.id,'task.create',id,repositoryId);
      });await this.hooks.tick?.();return {id};
    }
    const planFirst = /^\/api\/tasks\/([^/]+)\/plan-first$/.exec(url.pathname);
    if (planFirst && method === 'POST') {
      if (!await this.scopedTask(user, planFirst[1]!)) return fail(404, 'task_not_found');
      return await planFirstCommand(this.store, user, planFirst[1]!, input as Record<string, unknown>, this.hooks.tick);
    }
    const respondDecision = /^\/api\/tasks\/([^/]+)\/respond-decision$/.exec(url.pathname);
    if (respondDecision && method === 'POST') {
      fields(input, ['option_id', 'option_title', 'instruction', 'decision_item_id', 'decision_revision', 'source_fingerprint']);
      if (!await this.scopedTask(user, respondDecision[1]!)) return fail(404, 'task_not_found');
      const decisionItemId = optionalDecisionField(input.decision_item_id, 'decision_item_id', DECISION_ID);
      const decisionRevision = optionalDecisionField(input.decision_revision, 'decision_revision', DECISION_REVISION);
      const sourceFingerprint = optionalDecisionField(input.source_fingerprint, 'source_fingerprint', DECISION_FINGERPRINT);
      const optionId = input.option_id !== undefined && input.option_id !== null
        ? (typeof input.option_id === 'string' ? input.option_id.trim() : '')
        : '';
      const optionTitle = input.option_title !== undefined && input.option_title !== null
        ? (typeof input.option_title === 'string' ? input.option_title.trim().slice(0, 120) : '')
        : '';
      const instruction = input.instruction !== undefined && input.instruction !== null
        ? (typeof input.instruction === 'string' ? input.instruction.trim() : '')
        : '';
      if ((input.option_id !== undefined && input.option_id !== null && (typeof input.option_id !== 'string' || optionId.length > 64))
        || (input.option_title !== undefined && input.option_title !== null && typeof input.option_title !== 'string')
        || (input.instruction !== undefined && input.instruction !== null && (typeof input.instruction !== 'string' || instruction.length > 16000))) {
        fail(400, 'invalid_decision_response');
      }
      if (!optionId && !instruction) fail(400, 'decision_response_required');
      const result = await this.store.pg.transaction(async sql => {
        const task = await readTask(this.store, respondDecision[1]!, true) as Row | undefined;
        if (!task) return fail(404, 'task_not_found');
        if (this.hooks.active?.(task.id) || ['queued', 'running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'].includes(task.status)) {
          fail(409, 'task_already_running');
        }
        if (!['needs_help', 'needs_replan'].includes(task.status)) {
          fail(409, 'task_not_awaiting_decision');
        }
        // The durable item this answer is for, when the console names it (#55, slice 2): it must be an item of this
        // task's own project that is still waiting, and the one the reader saw — same revision, same question.
        if (decisionItemId) {
          const [item] = await sql`SELECT id, status, revision::text AS revision, source_fingerprint FROM decision_items
            WHERE id = ${decisionItemId} AND repository_id = ${String(task.repository_id)} FOR UPDATE`;
          if (!item) fail(400, 'decision_invalid', 'decision_item_id');
          if (!['active', 'overdue'].includes(String(item!.status))) fail(409, 'decision_settled');
          if (decisionRevision !== null && String(item!.revision) !== decisionRevision) fail(409, 'decision_revision_conflict');
          if (sourceFingerprint !== null && String(item!.source_fingerprint) !== sourceFingerprint) fail(409, 'decision_revision_conflict');
        }
        const composed = optionId && instruction
          ? `人工决策已选定方案 ${optionId}${optionTitle ? `（${optionTitle}）` : ''}：${instruction}`
          : optionId
            ? `人工决策已选定方案 ${optionId}${optionTitle ? `（${optionTitle}）` : ''}，请按该方案继续执行。`
            : `人工决策补充指示：${instruction}`;
        const records = new TaskRecords(this.store);
        const now = new Date().toISOString();
        await records.history(task.id, 'human_decision_response', {
          option_id: optionId || null,
          option_title: optionTitle || null,
          instruction: instruction || null,
          actor: user.id,
        });
        await records.history(task.id, 'supplemental_instruction', {
          instruction: composed,
          ...(optionId ? { option_id: optionId } : {}),
          actor: user.id,
        });
        const wrote = (await sql`SELECT 1 FROM github_effects WHERE task_id=${task.id} AND state<>'pending'`).length > 0;
        if (task.status === 'needs_replan' && !wrote) {
          await updateTask(this.store, task.id, { phase: 'prepare', workspace_id: null, generation: null, result: null,
            model_started: 0, publication_started: 0, attempt: expr(sql => sql`attempt+1`) });
          await deleteDevelopmentCandidate(this.store, String(task.id));
        }
        await updateTask(this.store, task.id, { status: 'queued', error_code: null, next_run_at: 0, retry_count: 0,
          wait_count: 0, retry_error_code: null, retry_cycle_started_at: null, updated_at: now });
        await traceEvent(this.store, task.id, 'intervention', {
          action: 'respond_decision',
          ...(optionId ? { option_id: optionId } : {}),
          ...(optionTitle ? { option_title: optionTitle } : {}),
          ...(instruction ? { instruction } : {}),
        }, null, 'user:' + user.id);
        this.store.audit(user.id, 'task.respond_decision', task.id, task.repository_id);
        // The answer ends what was waiting for it, in this same transaction: the item of the task and the item of the
        // object it answers for, with every live assignment of each.
        const resolved = await resolveDecisionItemsForTask(sql, { repositoryId: String(task.repository_id), taskId: String(task.id), actorId: user.id });
        return { ok: true, task_id: task.id, status: 'queued', decisions_resolved: resolved };
      });
      await this.hooks.tick?.();
      return result;
    }
    const match=/^\/api\/tasks\/([^/]+)\/retry$/.exec(url.pathname);if(!match||method!=='POST')return undefined;
    fields(input,[]);if(!await this.scopedTask(user,match[1]!))return fail(404,'task_not_found');
    await this.store.pg.transaction(async sql=>{
      const current=await readTask(this.store,match[1]!,true) as Row|undefined;if(!current)return fail(404,'task_not_found');
      // #713: a task moved out of 待处理 as obsolete is retried as the state it left, with what that state needs.
      const left=await obsoleteOrigin(this.store,current),task=left?{...current,status:left.status}:current;
      if(this.hooks.active?.(task.id)||['queued','running','preparing','implementing','validating','publishing','result_ready'].includes(task.status))fail(409,'task_already_running');
      if(!['paused','waiting_coordination','waiting_event','failed','waiting_configuration','waiting_environment','waiting_permission','waiting_publication','waiting_pr_head','retry_wait','needs_replan','needs_help'].includes(task.status))fail(409,'task_not_retryable');
      // A publish-phase task restarts only when re-planning it cannot strand a branch or PR it already wrote.
      const wrote=(await sql`SELECT 1 FROM github_effects WHERE task_id=${task.id} AND state<>'pending'`).length>0;
      const isReviewTask=replies(task.kind)||(isRequestedTask(task)&&((await grantedWrites(this.store,String(task.id)))??[]).includes('review'));
      const resetRequested=isRequestedTask(task)&&(task.status==='needs_replan'&&!wrote||isReviewTask&&!wrote&&['failed','waiting_environment'].includes(task.status));
      if(resetRequested||!isRequestedTask(task)&&(replies(task.kind)&&!wrote || (task.phase!=='publish'||task.status==='needs_replan'&&!wrote)&&['failed','waiting_environment','needs_replan'].includes(task.status))){
        // A review's update cursor stays (#1100): what an earlier attempt's result covered is not pending again.
        await updateTask(this.store,task.id,{phase:'prepare',workspace_id:null,generation:null,result:null,model_started:0,publication_started:0,attempt:expr(sql=>sql`attempt+1`)});
        if(isReviewTask)await sql`DELETE FROM github_effects WHERE task_id=${task.id} AND state='pending'`;
        await deleteDevelopmentCandidate(this.store, String(task.id));
      }
      // Pressing 重试 on 发布待确认 is the confirmation the pause waits for: the write is looked up once more and,
      // only if GitHub still has no trace of it, sent again.
      if(task.status==='waiting_publication'){
        for(const effect of await sql`UPDATE github_effects SET state='recheck' WHERE task_id=${task.id} AND state IN ('unknown','inflight') RETURNING id,task_id,kind,state,request,response`)
          await tracePublication(this.store,effect as any);
      }
      await updateTask(this.store,task.id,{status:'queued',error_code:null,next_run_at:0,retry_count:0,wait_count:0,retry_error_code:null,retry_cycle_started_at:null});
      await traceEvent(this.store,task.id,'intervention',{action:'retry'},null,'user:'+user.id);
      await auditTask(this.store,user.id,'task.retry',task.id,task.repository_id);
    });await this.hooks.tick?.();return {ok:true};
  }
  /** A task of the project, as PostgreSQL has it. */
  private async projectTask(id:string,repositoryId:string):Promise<Row|undefined>{
    const [row]=oldRows(await this.store.pg.sql`SELECT * FROM tasks WHERE id=${id} AND repository_id=${repositoryId}`);
    return row as Row|undefined;
  }
  /** Model tools, conversations and role runs all call the same API mutations and ownership checks. */
  async tool(caller:TaskCaller,name:string,args:any):Promise<Json> {
    args=object(args);
    await assertTaskCaller(this.store,caller,!['list_managed_tasks','read_managed_task'].includes(name),name==='list_managed_tasks'?'list_managed_tasks':undefined);
    await checkTaskCaller(this.store,caller);
    const actor=await taskCallerActor(this.store,caller),user:Actor={id:caller.principal_id??'role:'+caller.role,username:caller.role??'operator',role:'project_admin',csrf:'',repositories:[caller.project_id],context:actor};
    const sql=this.store.pg.sql;
    if(name==='list_managed_tasks'){
      fields(args,['offset','limit']);const offset=args.offset??0,limit=args.limit??20;
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)fail(400,'invalid_pagination');
      const rows=oldRows(await sql`SELECT t.id,t.repository_id,t.kind,t.status,t.summary,t.updated_at,o.executor_role,o.conversation_id FROM tasks t JOIN task_origins o ON o.task_id=t.id
        WHERE o.project_id=${caller.project_id} AND o.owner_key=${caller.owner_key} ORDER BY t.created_at DESC,t.id LIMIT ${limit+1} OFFSET ${offset}`);
      const tasks=[];
      for(const row of rows.slice(0,limit))tasks.push(await this.sourceVisible((await readTask(this.store,String(row.id)))! as Row)?row:{...row,summary:'[原来源已变化，旧任务内容不提供给模型]',source_unavailable:true});
      return {tasks,has_more:rows.length>limit,next_offset:rows.length>limit?offset+limit:null};
    }
    if(name==='read_managed_task'){
      fields(args,['task_id','source','offset','length']);const id=String(args.task_id);await assertManagedTask(this.store,caller,id);const task=(await readTask(this.store,id))! as Row;
      if(!await this.sourceVisible(task))return {task:{id,repository_id:task.repository_id,status:task.status,source_unavailable:true}};
      const records=new TaskRecords(this.store);
      if(args.source!==undefined){
        if(typeof args.source!=='string')fail(400,'invalid_evidence_source');
        const candidate=(await records.get(id)).candidate;
        const access={...(await taskTraceAccess(this.store,{...task,active_role:caller.role})),task_id:caller.source_task_id??undefined};
        const evidence=candidate?await readEvidence(this.store,id,candidate,args,access):{error:'evidence_not_offered'};
        if('error' in evidence&&await taskControllerReads(this.store,id,access)){
          const offset=args.offset??0,length=args.length??12000;if(!Number.isSafeInteger(offset)||Number(offset)<0||!Number.isSafeInteger(length)||Number(length)<1||Number(length)>32000)fail(400,'invalid_evidence_range');
          try{const raw=JSON.stringify(await traceSource(this.store,id,args.source as string,access));return {task_id:id,record:{source:args.source,offset,total:raw.length,chunk:raw.slice(Number(offset),Number(offset)+Number(length))}};}
          catch(error){if((error as any).code!=='trace_source_not_found')throw error;return {task_id:id,error:'task_record_not_found',source:args.source};}
        }
        if('error' in evidence&&evidence.error==='evidence_not_offered'){
          const match=/^task_history:(\d+)$/.exec(args.source as string),[row]=match?await sql`SELECT type FROM task_history WHERE task_id=${id} AND id=${Number(match[1])}`:[];
          if(row&&['manager_recovery_queued','repository_evolved','publication','publication_state','publication_decision','merge_requested','merge_version_context','merge_queue','version_reference','version_comparison','integration_result','integration_requested','integration_decision','branch_pushed','pr_written','event_subscribed','event_woken','event_subscription_woken','event_subscription_timed_out','event_subscription_cancelled','pr_settlement_skipped','delivery','task_continued'].includes(row.type)){
            const offset=args.offset??0,length=args.length??12000;if(!Number.isSafeInteger(offset)||Number(offset)<0||!Number.isSafeInteger(length)||Number(length)<1||Number(length)>32000)fail(400,'invalid_evidence_range');
            const raw=JSON.stringify(await traceSource(this.store,id,args.source as string,access));return {record:{source:args.source,type:row.type,offset,total:raw.length,chunk:raw.slice(Number(offset),Number(offset)+Number(length))}};
          }
        }
        return {evidence};
      }
      if(args.offset!==undefined||args.length!==undefined)fail(400,'evidence_source_required');
      return {task_id:id,task_ref:'task:'+id,task:await records.context(id),origin:oldRows(await sql`SELECT source_kind,source_role,executor_role,conversation_id FROM task_origins WHERE task_id=${id}`)[0]??null};
    }
    if(name==='create_task'){
      try{
        fields(args,['request','criteria','executor_role','execute','endpoint','as_child','intent','writes','target']);
        if(args.intent!==undefined&&!['report','development','review','test'].includes(String(args.intent)))fail(400,'invalid_task_intent');
        if(args.endpoint!==undefined&&!taskEndpoints.some(endpoint=>endpoint===args.endpoint))invalidTaskEndpoint();
        const intent=args.intent??(args.endpoint==='reviewable_pull_request'?'development':args.endpoint==='review'?'review':undefined);
        return (await this.api(user,'POST',new URL('http://local/api/tasks'),{repository_id:caller.project_id,request:args.request,
          contract:{goal:args.request,criteria:args.criteria,scope:[String(args.request).slice(0,2000)],endpoint:args.endpoint??(intent==='development'?'reviewable_pull_request':intent==='review'?'review':'report')},
          ...(intent!==undefined?{intent}:{}),...(args.writes!==undefined?{writes:args.writes}:{}),...(args.target!==undefined?{target:args.target}:{}),...(args.executor_role!==undefined?{executor_role:args.executor_role}:{}),...(args.execute!==undefined?{execute:args.execute}:{}),...(args.as_child!==undefined?{as_child:args.as_child}:{})},caller))!;
      }catch(error){
        const expected=['invalid_task_writes','invalid_task_target','delivery_not_granted','invalid_task_intent','invalid_task_endpoint','invalid_task_request','invalid_task_contract','invalid_task_executor','invalid_child_task','child_task_manager_required','task_executor_unavailable','task_delegation_forbidden','task_external_write_forbidden','task_pull_request_forbidden','task_software_disabled','capability_ceiling'];
        if(!(error instanceof HttpError||error instanceof TaskError)||!expected.includes(error.code))throw error;
        return {error:error.code,stage:'task_creation',created:false,project_id:caller.project_id,source_ref:caller.source_task_id?'task:'+caller.source_task_id:null,requested_endpoint:args.endpoint??(args.intent==='development'?'reviewable_pull_request':args.intent==='review'?'review':'report'),...(error.code==='capability_ceiling'&&error instanceof HttpError?{needed:(error.detail as any)?.needed,ceiling:(error.detail as any)?.ceiling}:{}),
          ...(error instanceof HttpError&&(error.detail as any)?.write?{write:(error.detail as any).write}:{}),
          ...(error instanceof HttpError&&(error.detail as any)?.accepted?{accepted:(error.detail as any).accepted}:{}),
          instruction:error.code==='invalid_task_writes'?'writes lists the writes the task is granted: pull_request (push_bot_branch + scoped bot-PR github_write), review (post_review), github (github_write) and actions_rerun (rerun_failed_run). Omit it for a report.':error.code==='invalid_task_target'?'target must be {type:"issue"|"pr",number} or {type:"branch"|"commit",ref}.':error.code==='capability_ceiling'?'The project\'s capability ceiling is below the required level, so no task was created. Keep the goal: report what you found instead, or ask a project administrator to raise the ceiling.':error.code==='task_external_write_forbidden'?'The source (this role, its group or the source task) does not hold this write, so it cannot be granted. Keep the original goal and coordinate or request the missing authority.':error.code==='task_software_disabled'?'Project development is disabled. Ask the project administrator to enable it; no task was created.':error.code==='task_pull_request_forbidden'?'The selected executor cannot edit code and deliver a PR. A Task Manager can delegate to the normal project team within existing development authority.':error.code==='invalid_task_contract'?'Provide a goal, scope, nonempty observable criteria and a supported delivery endpoint.':error.code==='task_delegation_forbidden'?'This caller cannot delegate to the selected executor or project team. Continue within current authority or request the missing delegation grant.':error.code==='invalid_task_endpoint'?'contract.endpoint is report (a written report), review (a formal GitHub review) or reviewable_pull_request (working code delivered as a pull request); a development task must use reviewable_pull_request, and intent and endpoint must agree.':error.message};
      }
    }
    if(name==='grant_writes'){
      fields(args,['task_id','writes','reason']);
      try{return (await this.api(user,'POST',new URL('http://local/api/tasks/'+String(args.task_id)+'/writes'),{writes:args.writes,reason:args.reason},caller))!;}
      catch(error){
        if(!(error instanceof HttpError||error instanceof TaskError)||!['invalid_task_writes','invalid_grant_reason','task_writes_not_grantable','task_already_delivered','capability_ceiling','task_software_disabled','task_external_write_forbidden','task_pull_request_forbidden','grant_writes_manager_only'].includes(error.code))throw error;
        const detail=error instanceof HttpError?error.detail as any:null;
        return {error:error.code,granted:false,task_ref:'task:'+String(args.task_id),...(detail?.write?{write:detail.write}:{}),...(detail?.message?{message:detail.message}:{}),
          instruction:'Nothing was changed. A write is granted only within the project\'s capability ceiling and switches and within what the task\'s source and you hold yourself; ask a project administrator for the missing condition, or keep the task within its current writes.'};
      }
    }
    if(name==='manage_task'){
      fields(args,['task_id','action','instruction','base_ref','reason']);if(!['instructions','retry','pause','cancel','integrate'].includes(String(args.action)))fail(400,'task_operation_forbidden');
      if(args.action!=='integrate'&&args.base_ref!==undefined)fail(400,'unknown_field');
      if(args.action!=='instructions'&&args.instruction!==undefined)fail(400,'unknown_field');
      const reason=args.action!=='integrate'&&args.reason!==undefined?text(args.reason,2000):undefined;
      try{const result=(await this.api(user,'POST',new URL('http://local/api/tasks/'+String(args.task_id)+'/'+args.action),args.action==='instructions'?{instruction:args.instruction}:args.action==='integrate'?{base_ref:args.base_ref,reason:args.reason}:{},caller))!;if(reason)await new TaskRecords(this.store).history(String(args.task_id),'management_reason',{action:args.action,reason,actor:user.id});return result;}
      catch(error){if(args.action!=='integrate'||!(error instanceof HttpError)||!['invalid_integration_request','integration_task_running','integration_snapshot_unavailable','integration_pr_unavailable'].includes(error.code))throw error;
        return {error:error.code,task_ref:'task:'+String(args.task_id),discovery:{tool:'read_managed_task',arguments:{task_id:args.task_id}},instruction:'Integration is optional and needs a recorded code candidate, an offered current_main base_ref and a reason. Inspect current facts and decide how to continue.'};} 
    }
    return fail(403,'task_tool_not_allowed');
  }
}

/** A record handed to an API caller: the candidate's file lists, kept as blobs in the row (#1403), are read back. */
function withResolvedCandidate<T extends { candidate: unknown }>(store: Store, record: T): T {
  return { ...record, candidate: resolvedTaskCandidate(store, record.candidate) };
}
