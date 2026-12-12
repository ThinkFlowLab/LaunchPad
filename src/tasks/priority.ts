import type {Store,Row} from '../storage/database.js';
import type {Queryable} from '../db/database.js';
import {expr,updateTask} from './repo/tasks.js';
import {oldRow,oldRows} from './repo/shape.js';
import {engineInstance} from './repo/claims.js';
import {fail,randomId} from '../core/security.js';
import {traceEvent} from './trace.js';
import {isRepositoryNodeClaimable} from '../cluster/storage.js';
import {guardChanged} from './guard-state.js';
import {dispatchHandoffMaxAttempts} from '../dispatch/handoffs.js';
import {removalMark} from '../projects/registry.js';

export const priorities=['P0','P1','P2','P3'] as const;
export const preemptedCode='preempted_by_priority';
// A run is protected from preemption for its first minutes: preparing the workspace, the contract and the first model
// request are spent before any work exists, and without a floor a burst of P0 tasks would bounce a task that just
// resumed, over and over. The victim resumes from its kept workspace and ticket, so the floor only has to be long
// enough to make the interruption worth it (#476).
export const preemptionMinRuntimeMs=3*60*1000;
// Backends that stop a live run at a guard safe point, between steps, and keep their workspace: the Pi SDK loop (and its
// legacy `native` id) and the process backends this runner launches. External harnesses and ACP agents (`claude_code`,
// `codex`, `acp`) and any unknown backend are owned by another executor the runner cannot interrupt losslessly, so they
// are never preempted; they finish, and the waiting task takes the slot afterwards (#476).
export const preemptableHarnesses:string[]=['pi','native','process'];
export const priorityInstructions=`Task priority is decided by Task Manager, not QA. P0: observed or credibly imminent major damage requiring immediate containment (ongoing data loss, credential exposure/unauthorized access, widespread core-service outage without an alternative). P1: a core goal or critical delivery is blocked with no acceptable workaround. P2: ordinary planned work, final integration/acceptance, or bounded defects with an acceptable workaround. P3: non-core polish, wording, or verification beyond required acceptance. Cite occurrence conditions, affected scope, evidence, workaround and delivery impact; adjectives or your own task's importance are not evidence. Missing facts default to P2 with an explicit uncertainty; credible major risk may justify containment. Higher priority takes the next free slot, and a strictly higher priority task may take the slot of a running lower priority task: that task goes back to the queue at the position it already held, without spending an attempt or a retry, and continues when a slot frees. Same-priority tasks are FIFO and never preempt each other. Changed priority joins the new priority's tail; setting the same value does not move it. Retries receive a new queue ticket when scheduled, unless the user continues a task they paused: that one resumes at the queue position it already held. A retry is eligible only after its retry time/dependencies are ready.`;
// A queue ticket is a place in line, and protected state keeps it: a task the user paused (`user_pause`) resumes where
// it stood, and a task a higher priority task preempted (#476) or a safe shutdown paused (#1463) does too, while a task
// that fails and retries takes a new ticket like new work. A draft created paused never held a place, so starting it
// joins the tail; a new configuration is a replan (its attempt moves on) and does too. PostgreSQL's tasks_derive
// trigger hands out the tickets; updateTasks records each as `queue_entered`.
export async function setTaskPriority(s:Store,id:string,priority:unknown,reason:unknown,actor:string){
 if(!priorities.includes(priority as any)||typeof reason!=='string'||!reason.trim()||reason.length>8000)fail(400,'invalid_task_priority');
 return s.pg.transaction(async sql=>{
  const [old]=await sql`SELECT priority FROM tasks WHERE id=${id} FOR UPDATE`;if(!old)fail(404,'task_not_found');
  if(old!.priority!==priority){await updateTask(s,id,{priority:String(priority)});await traceEvent(s,id,'priority_changed',{previous:old!.priority,priority,reason},null,actor);}
  return oldRow((await sql`SELECT priority,queue_seq FROM tasks WHERE id=${id}`)[0]!);
 });
}
/** Statuses a task waits in for a slot. */
export const claimableStatuses=['queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head'];
const dependencyFinished=['succeeded','pr_opened','completed','cancelled','superseded','failed','needs_replan','needs_help'];
/** A task (`t`) not waiting for a review that has not finished (wait_for_task_id is its input's inline wait_for_review). */
export const reviewWaitSatisfied=(sql:Queryable)=>sql`(t.wait_for_task_id IS NULL OR EXISTS (SELECT 1 FROM tasks dependency WHERE dependency.id=t.wait_for_task_id AND dependency.status=ANY(${dependencyFinished})))`;
/** A task (`t`) that may take a slot at `now`: due, and not waiting for a review that has not finished. */
export const queueEligible=(sql:Queryable,now:number)=>sql`t.status=ANY(${claimableStatuses}) AND t.next_run_at<=${new Date(now)}
 AND ${reviewWaitSatisfied(sql)}`;
/**
 * Claims the first eligible task of a project for this engine instance. Claims of one project are serialized by a
 * transaction lock on the project, so counting its running claims and taking one more is one step; the task row is
 * locked (SKIP LOCKED: a task another transaction is changing waits for the next tick).
 */
export async function claimQueuedTask(s:Store,repo:string,kinds:readonly string[],limit:number,now=Date.now(),excluded:string[]=[],preempt=false):Promise<Row|undefined>{
 return s.pg.transaction(async sql=>{
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'project:'+repo},0))`;
 // A project being removed starts no task: the removal's mark waits for this claim to commit, or the claim sees it.
 if(await removalMark(sql,repo))return;
 // A refresh of the project computer registers under the same lock (projects/service.ts), so it and a claim never both pass.
 if((await sql`SELECT 1 FROM environment_operations WHERE repository_id=${repo} AND state='pending' LIMIT 1`).length)return;
 if((await sql`SELECT 1 FROM project_environments WHERE repository_id=${repo} AND toolchain_pending=1`).length)return;
 if(!await isRepositoryNodeClaimable(s,repo))return;
 const [found]=await sql`SELECT * FROM tasks t WHERE t.repository_id=${repo} AND t.kind=ANY(${kinds as string[]}) AND ${queueEligible(sql,now)} AND t.id<>ALL(${excluded})
  AND NOT EXISTS (SELECT 1 FROM dispatch_handoffs h WHERE h.done_at IS NULL AND h.kind IN ('created','review_round','development_round')
    AND h.data->>'taskId'=t.id AND (h.attempts<${dispatchHandoffMaxAttempts} OR (h.lease IS NOT NULL AND h.next_run_at>${now})))
  ORDER BY t.priority,t.queue_seq,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`;
 if(!found)return;
 const task=oldRow(found);
 const claimed=Number((await sql`SELECT count(*)::int AS n FROM task_claims c JOIN tasks t ON t.id=c.task_id WHERE c.repository_id=${repo} AND t.status='running'`)[0]!.n);
 if(claimed>=limit){
   if(!preempt)return;
   // The victim gives up its slot and its claim in this same transaction (#476), so the higher priority task below takes
   // the freed capacity at once and no other claim can slip in between.
   const victim=await preemptionVictim(sql,repo,String(task.priority),now);
   if(!victim||!await preemptVictim(s,victim,task,now))return;
 }
 const token=randomId();
 await sql`INSERT INTO task_claims (task_id,repository_id,token,owner,claimed_at) VALUES (${String(task.id)},${repo},${token},${engineInstance(s).id},${new Date(now)})
  ON CONFLICT (task_id) DO UPDATE SET repository_id=excluded.repository_id,token=excluded.token,owner=excluded.owner,claimed_at=excluded.claimed_at`;
 // The preemption and maintenance-pause codes belong to the waiting state they explain: claiming the task again clears
 // them, so a running task no longer reports the fault row and error cause of a task that gave up its slot (#476, #1463).
 await updateTask(s,String(task.id),{claim_token:token,status:'running',updated_at:new Date(now).toISOString(),
  error_code:expr(sql=>sql`CASE WHEN error_code IN (${preemptedCode},'maintenance_paused') THEN NULL ELSE error_code END`)});
 await traceEvent(s,String(task.id),'queue_claimed',{priority:task.priority,sequence:task.queue_seq},null,'scheduler');
 return {...task,claim_token:token,status:'running'};
 });
}
/** The running task a waiting one may take the slot of, or undefined when none may be interrupted (#476). */
async function preemptionVictim(sql:Queryable,repo:string,waiting:string,now:number):Promise<Row|undefined>{
 // Only a strictly lower priority gives way (`t.priority>?` over P0..P3), the lowest first and, within a level, the one
 // that started last; a run inside its protected slice, in publish, or on a backend that cannot stop gracefully is skipped.
 const [victim]=await sql`SELECT t.id,t.priority,t.queue_seq,c.token FROM tasks t
  JOIN task_claims c ON c.task_id=t.id AND c.repository_id=t.repository_id
  JOIN LATERAL (SELECT harness,started_at FROM task_runs WHERE task_id=t.id AND status='running' AND role IS NOT NULL ORDER BY started_at DESC,seq DESC LIMIT 1) r ON true
  WHERE t.repository_id=${repo} AND t.status='running' AND t.priority>${waiting}
  AND coalesce(t.phase,'')<>'publish' AND NOT t.publication_started
  AND NOT EXISTS (SELECT 1 FROM task_merge_requests m WHERE m.task_id=t.id AND m.state IN ('waiting','integrating','queued','merged','cancelling'))
  AND r.harness=ANY(${preemptableHarnesses}) AND r.started_at<=${new Date(now-preemptionMinRuntimeMs)}
  ORDER BY t.priority DESC,r.started_at DESC,t.id LIMIT 1`;
 return victim?oldRow(victim):undefined;
}
/** Send the victim back to the queue at its own ticket, keeping its attempt, workspace and configuration. */
async function preemptVictim(s:Store,victim:Row,by:Row,now:number):Promise<boolean>{
 const queued=await updateTask(s,String(victim.id),{status:'queued',claim_token:null,error_code:preemptedCode,next_run_at:now,updated_at:new Date(now).toISOString()},
  sql=>sql`status='running' AND claim_token=${String(victim.token)} AND priority=${String(victim.priority)} AND coalesce(phase,'')<>'publish'`);
 if(!queued)return false;
 await s.pg.sql`DELETE FROM task_claims WHERE task_id=${String(victim.id)} AND token=${String(victim.token)}`;
 await guardChanged(s,[String(victim.id)]);
 // No `queue_entered`: the ticket is the one it held. The history says why it gave up the slot and to whom.
 await traceEvent(s,String(victim.id),'queue_preempted',{priority:victim.priority,sequence:victim.queue_seq,by:by.id,by_priority:by.priority},null,'scheduler');
 return true;
}

export async function taskRelations(s:Store,id:string,offset=0){
 const sql=s.pg.sql;
 const total=Number((await sql`SELECT count(*)::int AS n FROM task_relations WHERE source_task_id=${id} OR target_task_id=${id}`)[0]!.n);
 const items=oldRows(await sql`SELECT * FROM task_relations WHERE source_task_id=${id} OR target_task_id=${id} ORDER BY created_at DESC,source_task_id,candidate_id,residual_key LIMIT 20 OFFSET ${offset}`);
 return {items,total,next_offset:offset+items.length<total?offset+items.length:null};
}
