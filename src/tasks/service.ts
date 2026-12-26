import {traceClean} from './trace.js';
import { candidateWithBodies, historyData, resolvedTaskCandidate, storedInput, storedTaskCandidate, taskInput, unreadable } from '../storage/payloads.js';
import { dispatchUpdateDataPg } from '../storage/dispatch-payloads.js';
import { appendHistory } from './repo/history.js';
import { insertTask, updateTask } from './repo/tasks.js';
import { oldRow, oldRows } from './repo/shape.js';
import {childTaskContext} from './children.js';
import {captureTaskConfiguration} from './configuration.js';
import {followupDecision,followupTarget,followupRefusal,recordFollowupRelation,completedFollowupTarget} from './followups.js';
import {setTaskPriority,taskRelations} from './priority.js';
import {coordinationContext} from './coordination.js';
import {recordScopeDifference,scopeDifferences} from './scope.js';
import type { MemoryAccess } from '../memory/access.js';
import { stop } from '../agent/common.js';
import type { Store } from '../storage/database.js';
import { randomId } from '../core/security.js';
import {retryContext} from './retries.js';
import { TASK_STEP_HISTORY_TYPES, taskStepFacts } from './step-history.js';
import { summarizeTaskTitle } from './summary.js';
import { createHash } from 'node:crypto';

export interface Contract { goal: string; scope: string[]; constraints?: string[]; criteria: string[]; endpoint: string | null; source: unknown; completeness?: string }
export interface Artifact { kind: string; reference: string; version: string; content?: unknown }
export interface Evidence { source: string; version: string; verified: boolean; result: unknown }
export interface Candidate { id: string; revision: number; artifacts: Artifact[]; evidence: Evidence[]; claims: unknown; created_at: string; coordination_version?: string }
export type Outcome = 'pass' | 'pass_with_issues' | 'return' | 'insufficient_evidence' | 'needs_human';
export interface Residual { key: string; description: string; evidence: string; impact: string; nonblocking_reason: string; goal: string; criteria: string[]; conditions?:string; workaround?:string; delivery_impact?:string }
export interface Verdict { pass?: boolean; issues?: string[]; outcome: Outcome; reason: string; gaps: string[]; residuals: Residual[]; core_complete: boolean; required_evidence_complete: boolean; acceptable_risk: boolean }
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const outcomes = new Set(['pass','pass_with_issues','return','insufficient_evidence','needs_human']);
export function validateVerdict(value: any): Verdict {
  if (value && typeof value === 'object' && typeof value.pass === 'boolean' && value.outcome === undefined) {
    if (!Array.isArray(value.issues) || value.issues.some((x: unknown) => typeof x !== 'string' || !x.trim())) throw new Error('invalid_acceptance_result');
    if (value.pass && value.issues.length) throw new Error('acceptance_core_incomplete');
    if (!value.pass && !value.issues.length) throw new Error('invalid_acceptance_result');
    return {
      pass: value.pass,
      issues: value.issues,
      outcome: value.pass ? 'pass' : 'return',
      reason: typeof value.reason === 'string' && value.reason.trim() ? value.reason : (value.pass ? 'Lightweight gatekeeper QA passed.' : value.issues.join('; ')),
      gaps: value.pass ? [] : value.issues,
      residuals: [],
      core_complete: value.pass,
      required_evidence_complete: value.pass,
      acceptable_risk: true,
    };
  }
  if (!value || !outcomes.has(value.outcome) || typeof value.reason !== 'string' || !value.reason.trim() || !Array.isArray(value.gaps) || value.gaps.some((x: unknown)=>typeof x!=='string')) throw new Error('invalid_acceptance_result');
  const residuals = value.residuals === undefined ? [] : value.residuals;
  if (!Array.isArray(residuals)) throw new Error('invalid_acceptance_result');
  const passing = ['pass','pass_with_issues'].includes(value.outcome);
  const coreComplete = value.core_complete ?? passing, evidenceComplete = value.required_evidence_complete ?? passing, acceptableRisk = value.acceptable_risk ?? true;
  if ([coreComplete, evidenceComplete, acceptableRisk].some(v => typeof v !== 'boolean')) throw new Error('invalid_acceptance_result');
  if (passing && (!coreComplete || !evidenceComplete || !acceptableRisk || value.gaps.length)) throw new Error('acceptance_core_incomplete');
  if (!passing && !value.gaps.length) throw new Error('acceptance_gap_required');
  if (value.outcome === 'pass_with_issues' ? !residuals.length : residuals.length) throw new Error('acceptance_residual_mismatch');
  const keys = new Set();
  for (const r of residuals) {
    if (!r || ['key','description','evidence','impact','nonblocking_reason','goal'].some(k=>typeof r[k]!=='string'||!r[k].trim()) || !Array.isArray(r.criteria) || !r.criteria.length || r.criteria.some((c: unknown)=>typeof c!=='string'||!c.trim()) || ['conditions','workaround','delivery_impact'].some(k=>r[k]!==undefined&&(typeof r[k]!=='string'||!r[k].trim())) || keys.has(r.key)) throw new Error('invalid_acceptance_residual');
    keys.add(r.key);
  }
  return {
    pass: passing,
    issues: value.gaps,
    outcome: value.outcome,
    reason: value.reason,
    gaps: value.gaps,
    residuals,
    core_complete: coreComplete,
    required_evidence_complete: evidenceComplete,
    acceptable_risk: acceptableRisk,
  };
}
export class TaskRecords {
  constructor(readonly store: Store) {}
  /** Runs `fn` in a PostgreSQL transaction (a savepoint inside the caller's). */
  atomic<T>(fn:()=>Promise<T>):Promise<T> { return this.store.pg.transaction(()=>fn()); }
  private get sql() { return this.store.pg.sql; }
  /** Refuses a write of an execution whose claim was revoked; keeps the claim stable.
   * NO KEY UPDATE still allows the foreign-key check of a returning child's task_child_events insert. */
  async assertClaim(id: string, token?: string) {
    if(!token)return;
    const [task]=await this.sql`SELECT claim_token,status FROM tasks WHERE id=${id} FOR NO KEY UPDATE`,[claim]=await this.sql`SELECT token FROM task_claims WHERE task_id=${id}`;
    if(task?.claim_token!==token||claim?.token!==token||['cancelled','superseded'].includes(task?.status))stop('task_claim_revoked','cancelled','任务执行权已变化，拒绝提交旧执行的状态。');
  }
  async history(id: string, type: string, data: unknown,runId?:string|null) {
    const value=data as any;
    const [evaluated]=(type==='acceptance'||type==='acceptance_staged')&&typeof value?.candidate_id==='string'&&Number.isSafeInteger(value?.revision)
      ?await this.sql`SELECT h.id,h.run_id FROM task_history h JOIN task_runs r ON r.id=h.run_id WHERE h.task_id=${id} AND h.type='acceptance_evaluated'
        AND task_history_field(h.data,'candidate_id')=${value.candidate_id} AND r.revision=${value.revision} ORDER BY h.id DESC LIMIT 1`:[];
    await appendHistory(this.store,id,type,JSON.stringify(data),{runId:runId??evaluated?.run_id??null,causedBy:evaluated?['task_history:'+evaluated.id]:[]});
  }
  async get(id: string) {
    const [r]=oldRows(await this.sql`SELECT * FROM task_records WHERE task_id=${id}`),[t]=oldRows(await this.sql`SELECT * FROM tasks WHERE id=${id}`);
    if (!r||!t) throw new Error('task_not_found');
    const relations=await taskRelations(this.store,id),children=await childTaskContext(this.store,id);
    const submissions=await this.sql`SELECT id,data FROM task_history WHERE task_id=${id} AND type='submission_retry_report' ORDER BY id DESC LIMIT 3`;
    const followups=oldRows(await this.sql`SELECT candidate_id,issue_key,task_id FROM task_followups WHERE parent_id=${id}`);
    return {children,contract:JSON.parse(String(r.contract)) as Contract, revision:Number(r.revision), priority:{level:t.priority,sequence:t.queue_seq},relations:relations.items.map(link=>({...link,reason:String(link.reason).slice(0,1000),evidence:{excerpt:String(link.evidence).slice(0,1000),truncated:String(link.evidence).length>1000}})),relation_page:{total:relations.total,next_offset:relations.next_offset,url:'/api/tasks/'+id+'/relations'},progress:{status:t.status as string,phase:t.phase,attempt:t.attempt,completed:JSON.parse(String(r.completed)),next_action:r.next_action,waiting_reason:/^(waiting_|retry_wait$|paused$|needs_replan$|needs_help$|failed$)/.test(String(t.status))?t.error_code:null,blocked_children:children.blocked},
      selections:JSON.parse(String(r.selections)),candidate:r.candidate?candidateWithBodies(this.store,JSON.parse(String(r.candidate))) as Candidate:null,acceptance:r.acceptance?JSON.parse(String(r.acceptance)):null,pending:r.pending?JSON.parse(String(r.pending)):null,rounds:Number(r.rounds),
      coordination:await coordinationContext(this.store,id),retry_reports:await retryContext(this.store,id),submission_reports:submissions.map(row=>({ref:'task_history:'+row.id,...JSON.parse(row.data)})),scope_differences:await scopeDifferences(this.store,id),project:{repository_id:t.repository_id,context:await this.project(String(t.repository_id))},followups};
  }
  /** The record as an agent's task context. The candidate keeps its artifacts and evidence as references only: evidence
   * holds the full log of every command and file read of the submitting attempt, which grows with the attempt (hundreds
   * of KB after a long review) and would sit in every model request of the next attempt. Tools read the bodies on demand. */
  async context(id: string) {
    const record=await this.get(id),candidate=record.candidate;
    return {...record,facts:await this.facts(id),candidate:candidate?{id:candidate.id,revision:candidate.revision,created_at:candidate.created_at,claims:candidate.claims,
      artifacts:candidate.artifacts.map(({kind,reference,version})=>({kind,reference,version})),
      evidence:candidate.evidence.map(({source,version,verified})=>({source,version,verified}))}:null};
  }
  /** Bounded factual navigation, with original evidence retained in existing records. No diagnosis or next-step gate. */
  async facts(id:string){
    const sql=this.sql;
    const [task]=oldRows(await sql`SELECT kind,status,phase,attempt,result FROM tasks WHERE id=${id}`),record=await this.get(id),candidate=record.candidate;
    const recent=async(types:string[],limit:number)=>oldRows(await sql`SELECT id,type,data,created_at FROM task_history WHERE task_id=${id} AND type=ANY(${types}) ORDER BY id DESC LIMIT ${limit}`);
    const [checkpoint]=oldRows(await sql`SELECT id,data,created_at FROM task_history WHERE task_id=${id} AND type='artifact_checkpoint' ORDER BY id DESC LIMIT 1`);
    const [merge]=oldRows(await sql`SELECT state,expected_sha,revision,error FROM task_merge_requests WHERE task_id=${id}`);
    const kind=String(task!.kind);
    const [owned]=await sql`SELECT number,sha,branch FROM bot_pull_requests WHERE source_task_id=${id} ORDER BY number DESC LIMIT 1`;
    const updates=kind.startsWith('development.')||kind==='task.request'
      ?await Promise.all((await sql`SELECT id,data FROM review_updates WHERE task_id=${id} ORDER BY id DESC LIMIT 10`).reverse().map(row=>dispatchUpdateDataPg(this.store,row.data)))
      :null;
    return {publication_discovery:{tool:'read_publication_context',arguments:{}},contract_ref:'contract:revision:'+record.revision,revision:record.revision,attempt:task!.attempt,
      candidate:candidate?{id:candidate.id,revision:candidate.revision,artifacts:candidate.artifacts.slice(0,8).map(({kind,reference,version})=>({kind,reference,version})),evidence:candidate.evidence.slice(-8).map(({source,version,verified})=>({source,version,verified})),artifact_count:candidate.artifacts.length,evidence_count:candidate.evidence.length}:null,
      acceptance:record.acceptance?{candidate_id:record.acceptance.candidate_id,revision:record.acceptance.revision,outcome:record.acceptance.outcome,matches_current_candidate:record.acceptance.candidate_id===candidate?.id&&record.acceptance.revision===record.revision}:null,
      workspace_checkpoint:(()=>{if(!checkpoint)return null;const d=JSON.parse(String(checkpoint.data));return {ref:'task_history:'+checkpoint.id,tree_sha:d.tree_sha,base_sha:d.base_sha,revision:d.revision,created_at:checkpoint.created_at};})(),
      ...await taskStepFacts(this.store,id,String(record.project.repository_id)),
      publication:(()=>{return owned?{pr_number:owned.number,head_sha:owned.sha,branch:owned.branch,source:'recorded_publication',local_availability:'unknown'}:null;})(),
      merge_request:merge??null,
      recovery_events:(await recent(['manager_recovery_queued'],1)).map(r=>{const d=JSON.parse(String(r.data));return {ref:'task_history:'+r.id,created_at:r.created_at,code:d.code,previous_status:d.previous_status};}),
      recent_failures:(await recent(['retry_failure','role_assignment_fault','acceptance_fault'],3)).map(r=>{const d=JSON.parse(String(r.data));return {ref:'task_history:'+r.id,type:r.type,created_at:r.created_at,code:d.code,group:d.group,count:d.count,attempt:d.attempt,phase:d.phase,source_ref:d.source_ref};}),
      recent_verifications:(await recent(['acceptance_evaluated','merge_checks','stage_result'],5)).map(r=>{const d=JSON.parse(String(r.data));return {ref:'task_history:'+r.id,type:r.type,created_at:r.created_at,candidate_id:d.candidate_id??d.candidate_ref?.id,revision:d.revision,version:d.sha??d.source_version,outcome:d.verdict?.outcome,failed:d.failed,pending:d.pending};}),
      human_decision_responses:(await recent(['human_decision_response'],3)).map(r=>{const d=JSON.parse(String(r.data));return {ref:'task_history:'+r.id,created_at:r.created_at,option_id:d.option_id??null,option_title:d.option_title??null,instruction:typeof d.instruction==='string'?d.instruction.slice(0,1000):null};}),
      // What a development took on while it ran (#815, #1167): edits of its Issue and the events (comments, check failures, conflicts)
      // the Manager continued it with.
      ...(updates?{updates:updates.map(d=>{
        const clip=(value:unknown,limit:number)=>value==null?null:String(value).slice(0,limit);
        return {reason:d.reason??null,actor:d.actor??null,changed:d.changed??null,url:d.url??null,title:clip(d.object?.title,300),
          ...(d.reason==='issue_edited'?{body_excerpt:clip(d.object?.body,1500)}:{}),...(d.comment?.body?{comment:clip(d.comment.body,1500)}:{}),
          ...(d.check?{check:{name:d.check.name??null,run_or_suite_id:d.check.run_or_suite_id??null,attempt:d.check.attempt??null,conclusion:d.check.conclusion??null,summary:clip(d.check.summary,600)}}:{}),
          ...(d.conflict?{conflict:{base_ref:d.conflict.base_ref??null,base_sha:d.conflict.base_sha??null,summary:clip(d.conflict.summary,600)}}:{}),
          at:d.at??null};})}:{}),
      history:{tool:'read_task_history',arguments:{offset:0,limit:10},instruction:'Page older attempts with next_offset; read originals by offered reference. Historical observations are bound to their recorded versions, not an approval of the current workspace.'}};
  }
  async project(id: string) { const [row]=oldRows(await this.sql`SELECT * FROM project_context WHERE repository_id=${id}`);return row?{revision:Number(row.revision),facts:JSON.parse(String(row.facts)),updated_at:row.updated_at}:null; }
  /** Replaces the project facts when `expectedRevision` is still current; the row lock orders concurrent saves. */
  async setProject(id: string, facts: {source:string;fact:string}[], expectedRevision: number) {
    if (!Array.isArray(facts)||facts.some(f=>!f||typeof f.source!=='string'||!f.source.trim()||typeof f.fact!=='string'||!f.fact.trim())) throw new Error('project_fact_source_required');
    await this.atomic(async()=>{
      const [row]=await this.sql`SELECT revision,facts FROM project_context WHERE repository_id=${id} FOR UPDATE`;
      if(Number(row?.revision||0)!==expectedRevision)throw new Error('project_revision_changed');
      if(row&&row.facts===JSON.stringify(facts))return;
      const write=await this.sql`INSERT INTO project_context(repository_id,revision,facts,updated_at) VALUES(${id},${expectedRevision+1},${JSON.stringify(facts)},now())
        ON CONFLICT(repository_id) DO UPDATE SET revision=excluded.revision,facts=excluded.facts,updated_at=excluded.updated_at
        WHERE project_context.revision=${expectedRevision}`;
      if(!write.count)throw new Error('project_revision_changed');
    });
  }
  async contract(id: string, value: Contract, expectedRevision?: number) {
    if(value?.constraints!==undefined&&(!Array.isArray(value.constraints)||value.constraints.some(c=>typeof c!=='string'||!c.trim())))throw new Error('invalid_task_constraints');
    if (!value || typeof value.goal!=='string'||!value.goal.trim()||!Array.isArray(value.scope)||!Array.isArray(value.criteria)||[...value.scope,...value.criteria].some(x=>typeof x!=='string'||!x.trim())||!(value.endpoint===null||typeof value.endpoint==='string')) throw new Error('invalid_task_contract');
    await this.atomic(async()=>{
    await this.sql`SELECT 1 FROM task_records WHERE task_id=${id} FOR UPDATE`;
    const current=await this.get(id);if(expectedRevision!==undefined&&expectedRevision!==current.revision)throw new Error('task_revision_changed');
    if (JSON.stringify(current.contract)===JSON.stringify(value))return;
    if(['completed','succeeded','pr_opened'].includes(current.progress.status))throw new Error('task_already_delivered');
    await this.sql`UPDATE task_records SET contract=${JSON.stringify(value)}::text::jsonb,revision=revision+1,candidate=NULL,acceptance=NULL,pending=NULL,rounds=0,completed='[]',next_action=NULL WHERE task_id=${id}`;
    await this.history(id,'contract',{previous_revision:current.revision,revision:current.revision+1,contract:value,previous_progress:current.progress});
    });
  }

  async progress(id: string, completed: string[], next: string) {
    if(!Array.isArray(completed)||completed.some(x=>typeof x!=='string')||typeof next!=='string')throw new Error('invalid_task_progress');
    await this.atomic(async()=>{
    await this.sql`UPDATE task_records SET completed=${JSON.stringify(completed)}::text::jsonb,next_action=${next} WHERE task_id=${id}`;
    await this.history(id,'checkpoint',{completed,next_action:next});
    });
  }

  async tool(id: string, name: string, args: any, access?:MemoryAccess) {
    if(name==='record_scope_difference')return await recordScopeDifference(this.store,id,args);
    if(name==='read_task_history'){
      const offset=args?.offset??0,limit=args?.limit??10;
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>20)return {error:'invalid_history_page',received:{offset,limit},range:{offset_min:0,limit_min:1,limit_max:20},discovery:{tool:'read_task_history',arguments:{offset:0,limit:10}}};
      const clip=(value:any):any=>typeof value==='string'&&value.length>12000?value.slice(0,12000)+' [truncated; original retained in task_history]':Array.isArray(value)?value.map(clip):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clip(v)])):value;
      const types=[...pagedHistoryTypes,...TASK_STEP_HISTORY_TYPES];
      const total=Number((await this.sql`SELECT count(*)::int AS n FROM task_history WHERE task_id=${id} AND type=ANY(${types})`)[0]!.n);
      const rows=oldRows(await this.sql`SELECT id,type,data,run_id,created_at FROM task_history WHERE task_id=${id} AND type=ANY(${types}) ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`).reverse();
      const readRow=async(row:Record<string,any>)=>{try{return JSON.parse(await historyData(this.store,row));}catch(error){return unreadable(error);}};
      void access;
      const observations=[];for(const row of rows)observations.push({...row,data:clip(traceClean(await readRow(row)))});
      return {total,offset,next_offset:offset+rows.length<total?offset+rows.length:null,observations};
    }
    if(name==='record_progress'){if(!Array.isArray(args?.completed)||args.completed.some((x:unknown)=>typeof x!=='string')||typeof args?.next_action!=='string')return {error:'invalid_task_progress'};await this.progress(id,args.completed,args.next_action);return {ok:true};}
    return {error:'tool_not_allowed'};
  }
  async submit(id: string, artifacts: Artifact[], evidence: Evidence[], claims: unknown, token?: string): Promise<Candidate> {
    return this.atomic(async()=>{
    await this.assertClaim(id,token);
    await this.sql`SELECT 1 FROM task_records WHERE task_id=${id} FOR UPDATE`;
    const current=await this.get(id);
    if(!Array.isArray(artifacts)||!artifacts.length||artifacts.some(a=>!a||!a.kind||!a.reference||!a.version)||!Array.isArray(evidence)||evidence.some(e=>!e||!e.source||!e.version||typeof e.verified!=='boolean'))throw new Error('invalid_task_candidate');
    const [task]=oldRows(await this.sql`SELECT repository_id,input FROM tasks WHERE id=${id}`);
    const executionRevision=(await this.sql`SELECT revision FROM task_execution_configs WHERE task_id=${id}`)[0]?.revision??taskInput(this.store, task!.input).configuration_revision??1;
    const key=hash({revision:current.revision,execution_revision:executionRevision,artifacts,evidence,claims});
    if(current.candidate?.id===key)return resolvedTaskCandidate(this.store,current.candidate);
    if(['completed','succeeded','pr_opened'].includes(current.progress.status))throw new Error('task_already_delivered');
    const candidate={id:key,revision:current.revision,artifacts,evidence,claims,created_at:new Date().toISOString()};
    // The row and its history copy keep every value over 2 KiB as a blob (#1403); the id above hashes the full
    // candidate, and the caller gets the candidate it submitted.
    const stored=await storedTaskCandidate(this.store,candidate,String(task!.repository_id));
    await this.sql`UPDATE task_records SET candidate=${JSON.stringify(stored)},acceptance=NULL,pending=NULL WHERE task_id=${id}`;
    await this.history(id,'candidate',stored);return candidate;
    });
  }

  async stage(id: string, candidateId: string, revision: number, verdict: Verdict, token?: string, binding?: {policy_hash:string}) {
    return this.atomic(async()=>{
    await this.assertClaim(id,token);validateVerdict(verdict);
    await this.sql`SELECT 1 FROM task_records WHERE task_id=${id} FOR UPDATE`;
    const current=await this.get(id);
    if(current.candidate?.id!==candidateId||current.revision!==revision)throw new Error('stale_acceptance');
    await this.sql`UPDATE task_records SET pending=${JSON.stringify({...verdict,...binding,candidate_id:candidateId,revision})} WHERE task_id=${id}`;
    await this.history(id,'acceptance_staged',{...verdict,candidate_id:candidateId,revision});
    });
  }

  /** Persist the verdict and completion together. Nonblocking observations do not authorize more work. */
  async decide(id: string, candidateId: string, revision: number, verdict: Verdict, successStatus='completed', finalize=true, token?: string) {
    validateVerdict(verdict);
    return this.atomic(async()=>{
      await this.assertClaim(id,token);
      const sql=this.sql;
      const [locked]=await sql`SELECT * FROM tasks WHERE id=${id} FOR NO KEY UPDATE`;
      await sql`SELECT 1 FROM task_records WHERE task_id=${id} FOR UPDATE`;
      const current=await this.get(id),task=oldRow(locked!);
      if(!current.candidate||current.candidate.id!==candidateId||current.revision!==revision)throw new Error('stale_acceptance');
      if(['cancelled','superseded'].includes(String(task.status)))throw new Error('task_cancelled');
      const [evaluated]=await sql`SELECT id FROM task_history WHERE task_id=${id} AND type='acceptance_evaluated' AND task_history_field(data,'candidate_id')=${candidateId} ORDER BY id DESC LIMIT 1`;
      const evaluationRef=evaluated?'task_history:'+evaluated.id:null;
      if(!evaluationRef&&current.acceptance?.candidate_id===candidateId){
        const {candidate_id:_,revision:_revision,followups:_followups,created_at:_time,exhausted:_exhausted,evaluation_ref:_evaluation,...previous}=current.acceptance;
        if(hash(previous)===hash(verdict))return current.acceptance;
      }
      if(evaluationRef&&current.acceptance?.evaluation_ref===evaluationRef)return current.acceptance;
      if(current.acceptance?.candidate_id===candidateId&&['pass','pass_with_issues'].includes(current.acceptance.outcome)&&(!evaluationRef||current.acceptance.evaluation_ref===evaluationRef))return current.acceptance;
      if(['completed','succeeded','pr_opened'].includes(String(task.status)))throw new Error('task_already_delivered');
      // QA observations alone never create work. Only an explicit Manager/default-rule plan
      // bound to this candidate can create or supplement follow-up tasks.
      const followups:string[]=[];
      const [followupPlan]=await sql`SELECT manager_ref FROM task_followup_plans WHERE task_id=${id} AND candidate_id=${candidateId} AND revision=${revision}`;
      for(const residual of followupPlan?verdict.residuals:[]){
        const decision=await followupDecision(this.store,task,current.candidate!,residual);
        // A residual the Manager kept as a suggestion, or one the control plane refuses, stays in the acceptance record only.
        if(decision.action==='none')continue;
        const target=await followupTarget(this.store,task,current.candidate!,residual,decision),supplement=target&&decision.action==='supplement'&&!completedFollowupTarget(target);
        const refused=await followupRefusal(this.store,task,decision,supplement?target:undefined);
        if(refused.length){await this.history(id,'followup_refused',{candidate_id:candidateId,residual_key:residual.key,decision,reasons:refused,actor:'framework'});continue;}
        let child:string;
        if(supplement){
          child=target.id;
          if(target.status!=='running')await setTaskPriority(this.store,child,decision.priority,decision.reason,'role:manager');
        }else{
          child=randomId();const now=new Date().toISOString();
          const input={request:residual.goal,contract:{goal:residual.goal,scope:current.contract.scope,criteria:residual.criteria,endpoint:'artifact',completeness:'inherited',source:{parent_task:id,parent_revision:current.revision,candidate_id:candidateId,residual:residual.key}},
            parent_task:id,residual,followup_plan:{...decision,...(target&&completedFollowupTarget(target)?{action:'recurrence'}:{})},authorization:'inherited; no additional publication or merge rights'};
          await insertTask(this.store,{id:child,repository_id:String(task.repository_id),kind:'task.request',status:'queued',summary:summarizeTaskTitle(residual.goal,160),unique_key:`residual:${id}:${candidateId}:${residual.key}`,
            input:await storedInput(this.store,input,String(task.repository_id)),source_task_id:id,created_at:now,updated_at:now,priority:decision.priority},{contract:input.contract});
          await captureTaskConfiguration(this.store,child);
          const assessed=!String(followupPlan?.manager_ref).startsWith('framework:');
          await this.history(child,assessed?'priority_assessed':'priority_defaulted',{priority:decision.priority,reason:decision.reason,evidence_refs:decision.evidence_refs,actor:assessed?'manager':'framework'});
          if(target){await recordFollowupRelation(this.store,{...task,id:child},current.candidate!,residual,{...decision,action:completedFollowupTarget(target)?'recurrence':'related'},target.id);}
        }
        await recordFollowupRelation(this.store,task,current.candidate!,residual,decision,child);
        await sql`INSERT INTO task_followups (parent_id,candidate_id,issue_key,task_id) VALUES (${id},${candidateId},${residual.key},${child})`;followups.push(child);
      }
      const rounds=current.rounds+1,passing=['pass','pass_with_issues'].includes(verdict.outcome);
      const exhausted=false;
      const acceptance={...verdict,candidate_id:candidateId,revision,followups,created_at:new Date().toISOString(),exhausted,evaluation_ref:evaluationRef};
      await sql`UPDATE task_records SET acceptance=${JSON.stringify(acceptance)},rounds=${rounds},pending=NULL,next_action=${passing?null:verdict.gaps.join('; ')} WHERE task_id=${id}`;
      const status=passing?successStatus:'queued',updatedAt=new Date().toISOString();
      if(passing&&['succeeded','completed','pr_opened'].includes(status)){
        await updateTask(this.store,id,{status,phase:finalize?'done':task.phase,error_code:null,retry_cycle_started_at:null,retry_error_code:null,retry_count:0,next_run_at:0,updated_at:updatedAt});
      }else{
        await updateTask(this.store,id,{status,phase:passing?(finalize?'done':task.phase):'prepare',error_code:passing?null:exhausted?'acceptance_no_progress':`acceptance_${verdict.outcome}`,next_run_at:0,updated_at:updatedAt});
      }
      await this.history(id,'acceptance',acceptance);
      if(!passing){
        const failures=Number((await sql`SELECT count(*)::int AS n FROM task_history WHERE task_id=${id} AND type='acceptance' AND task_history_field(data,'outcome') NOT IN ('pass','pass_with_issues')`)[0]!.n);
        if(failures%3===0){const ref='task_history:'+(await sql`SELECT id FROM task_history WHERE task_id=${id} AND type='acceptance' ORDER BY id DESC LIMIT 1`)[0]!.id;
          await this.history(id,'retry_report',{group:'qa_rejections',count:failures,failure_ref:ref,instruction:'QA has not passed this many times across the task. Manager may intervene or leave the existing repair flow running. This is not a pause or human approval request.'});}
      }
      return acceptance;
    });
  }
}
/** What read_task_history pages through, besides the step rows of step-history.ts. */
const pagedHistoryTypes=['tool_observation','long_execution_report','long_execution_decision','long_execution_notification_fault','child_task_created','parent_task_linked','children_waiting','children_resumed','submission_rejected','submission_retry_report','retry_failure','retry_report','retry_decision','retry_resolved','retry_evidence','retry_notification_fault','priority_changed','priority_assessed','priority_defaulted','queue_entered','queue_claimed','followup_plan','followup_plan_deferred','followup_refused','followup_linked','followup_coordination','task_related','coordination_manager_report','coordination_fault','coordination_decision','coordination_objection','coordination_withdrawn','coordination_resumed','coordination_requested','coordination_notice','coordination_acknowledged','coordination_result','scope_difference','checkpoint','artifact_checkpoint','checkpoint_restored','checkpoint_not_restored','checkpoint_restore_failed','execution_evidence','acceptance','acceptance_fault','inherited_artifact','inherited_artifact_not_restored','inherited_artifact_restore_failed','memory_search','memory_read','memory_fault','role_handoff','role_result','role_candidate','role_record_read','delivery_nominated','manager_direct_delivery','flat_role_direct_delivery','role_assignment_fault','role_result_normalized','stage_plan','stage_result','acceptance_evaluated','repository_evolved','publication','publication_state','publication_decision','merge_requested','merge_version_context','merge_queue','version_reference','integration_result','integration_requested','integration_decision','supplemental_instruction','live_steering','steering_delivered','steering_absorbed','steering_unacknowledged','human_decision_response','manager_recovery_queued'];
