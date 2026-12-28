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
import {effectiveReviewReservedSlots,platformConcurrency} from '../app/settings.js';
import {isReviewTaskRow} from './classification.js';
import {liveRoleConfiguration,type RoleConfiguration} from '../roles/definition.js';
import {attributeAdmissionRole,attributeQueuedEntryRole,roleConcurrency} from '../roles/admission-role.js';

export { priorityInstructions } from './guidance.js';

export const priorities=['P0','P1','P2','P3'] as const;
export const preemptedCode='preempted_by_priority';
/** Non-enumerable marker attached to a claimed task returned by `claimQueuedTask` when it replaced a preempted victim. */
export const PREEMPTED_CLAIM=Symbol('preempted_claim');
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

export interface FairRepoCandidate {
 repositoryId: string;
 running: number;
 minPriority: string;
 lastServedSeq: number;
 minQueueSeq: number;
}

function priorityRank(priority: string): number {
 const index = priorities.indexOf(priority as (typeof priorities)[number]);
 return index === -1 ? priorities.length : index;
}

/**
 * Selects the next repository for fair-share multi-repo claiming (#493):
 * 1. Fewest running tasks first (prevents a busy repo from starving idle/low-frequency repos).
 * 2. Highest urgent priority when running counts are tied (P0 < P1 < P2 < P3).
 * 3. Least-recently-served round-robin sequence when running counts and priority are tied.
 * 4. Earliest queue ticket, then repository id for determinism.
 */
export function selectFairRepository(candidates: readonly FairRepoCandidate[]): FairRepoCandidate | undefined {
 if (!candidates.length) return undefined;
 let best = candidates[0]!;
 for (let i = 1; i < candidates.length; i++) {
  const cur = candidates[i]!;
  if (cur.running !== best.running) {
   if (cur.running < best.running) best = cur;
   continue;
  }
  const curP = priorityRank(cur.minPriority), bestP = priorityRank(best.minPriority);
  if (curP !== bestP) {
   if (curP < bestP) best = cur;
   continue;
  }
  if (cur.lastServedSeq !== best.lastServedSeq) {
   if (cur.lastServedSeq < best.lastServedSeq) best = cur;
   continue;
  }
  if (cur.minQueueSeq !== best.minQueueSeq) {
   if (cur.minQueueSeq < best.minQueueSeq) best = cur;
   continue;
  }
  if (cur.repositoryId < best.repositoryId) best = cur;
 }
 return best;
}

function safePlatformConcurrency(s: Store): number | null {
 try { return platformConcurrency(s); } catch { return null; }
}

function hasConfiguredRoleConcurrency(raw: unknown): boolean {
 if (typeof raw !== 'string' || !raw.trim() || raw.trim() === '{}') return false;
 try {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return Object.values(parsed as Record<string, unknown>).some(v => typeof v === 'number' && Number.isSafeInteger(v));
 } catch {
  return false;
 }
}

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
 * Claims the first eligible task of a project for this engine instance.
 *
 * Admission checks enforced atomically inside this transaction (#493):
 * 1. Platform-wide concurrency guardrail (`tasks.platform_concurrency`), serialized via the global advisory lock
 *    acquired strictly before `project:<repo>` (deadlock-free lock order; zero global lock when unset).
 * 2. Work-conserving reserved review slots (`policies.review_reserved_slots`): non-review tasks cap at `limit - R`,
 *    review tasks may use all `limit` slots when idle, and non-review head-of-line tasks are skipped to admit eligible
 *    review tasks behind them.
 * 3. Pre-admission `role_concurrency` filtering: candidates whose target/waiting role is already at its per-role cap
 *    are skipped before claiming, avoiding `claim -> stopped run -> retry_wait` churn while keeping `roles/run.ts`'s
 *    `pg_advisory_xact_lock` atomic recount as the final safety gate.
 */
export async function claimQueuedTask(
 s:Store,
 repo:string,
 kinds:readonly string[],
 limit:number,
 now=Date.now(),
 excluded:string[]=[],
 preempt=false,
 platformLimit?:number|null,
):Promise<Row|undefined>{
 if(limit<=0)return;
 const effectivePlatformLimit=platformLimit===undefined?safePlatformConcurrency(s):platformLimit;
 return s.pg.transaction(async sql=>{
 // Strict lock hierarchy: global platform claim lock (only when guardrail is enabled) -> per-project lock.
 if(effectivePlatformLimit!==null){
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'platform:task_claims'},0))`;
 }
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'project:'+repo},0))`;
 // A project being removed starts no task: the removal's mark waits for this claim to commit, or the claim sees it.
 if(await removalMark(sql,repo))return;
 // A refresh of the project computer registers under the same lock (projects/service.ts), so it and a claim never both pass.
 if((await sql`SELECT 1 FROM environment_operations WHERE repository_id=${repo} AND state='pending' LIMIT 1`).length)return;
 if((await sql`SELECT 1 FROM project_environments WHERE repository_id=${repo} AND toolchain_pending=1`).length)return;
 if(!await isRepositoryNodeClaimable(s,repo))return;

 const [policyRow]=await sql`SELECT review_reserved_slots,role_concurrency FROM policies WHERE repository_id=${repo}`;
 const reservedReview=effectiveReviewReservedSlots(policyRow?.review_reserved_slots,limit);
 const nonReviewCap=Math.max(0,limit-reservedReview);

 const runningRows=oldRows(await sql`SELECT t.id,t.kind,t.phase,t.attempt,t.input,
   g.writes AS grant_writes,
   rec.contract->>'endpoint' AS contract_endpoint,
   o.executor_role AS origin_executor_role,
   EXISTS(SELECT 1 FROM task_runs r WHERE r.task_id=t.id AND r.attempt=t.attempt AND (r.status='running' OR r.status='succeeded')) AS has_progressed_run
  FROM task_claims c
  JOIN tasks t ON t.id=c.task_id
  LEFT JOIN task_write_grants g ON g.task_id=t.id
  LEFT JOIN task_records rec ON rec.task_id=t.id
  LEFT JOIN task_origins o ON o.task_id=t.id
  WHERE c.repository_id=${repo} AND t.status='running'`);
 const claimed=runningRows.length;
 if(claimed>=limit&&!preempt)return;

 let runningNonReview=0;
 const runningReviewIds:string[]=[];
 for(const row of runningRows){
  if(isReviewTaskRow({
   kind:row.kind,
   input:row.input,
   writes:row.grant_writes,
   contractEndpoint:row.contract_endpoint,
   originExecutorRole:row.origin_executor_role,
  }))runningReviewIds.push(String(row.id));
  else runningNonReview++;
 }

 let platformAtLimit=false;
 if(effectivePlatformLimit!==null){
  const platformClaimed=Number((await sql`SELECT count(*)::int AS n FROM task_claims c JOIN tasks t ON t.id=c.task_id WHERE t.status='running'`)[0]!.n);
  if(platformClaimed>effectivePlatformLimit)return;
  platformAtLimit=platformClaimed>=effectivePlatformLimit;
  const canPreemptLocally=preempt&&claimed>0&&(claimed>=limit||(reservedReview>0&&runningNonReview>=nonReviewCap));
  if(platformAtLimit&&!canPreemptLocally)return;
 }

 // Load role configuration & live role counts only when the project configures at least one per-role limit.
 let roleConfig:RoleConfiguration|null=null;
 const enforceableRoleLimits=new Map<string,number>();
 const runningByRole=new Map<string,number>();
 if(hasConfiguredRoleConcurrency(policyRow?.role_concurrency)){
  roleConfig=await liveRoleConfiguration(s,repo);
  const limitsMap=roleConcurrency(s,repo,policyRow,roleConfig);
  for(const def of roleConfig.roles){
   if(!def.enabled||def.kind==='observer')continue;
   const roleLim=limitsMap[def.role_id];
   if(typeof roleLim==='number')enforceableRoleLimits.set(def.role_id,roleLim);
  }
  if(enforceableRoleLimits.size>0){
   const activeRuns=await sql`SELECT r.role,count(*)::int AS n
    FROM task_runs r JOIN tasks t ON t.id=r.task_id
    WHERE r.status='running' AND r.role IS NOT NULL AND t.repository_id=${repo}
    GROUP BY r.role`;
   for(const r of activeRuns)runningByRole.set(String(r.role),Number(r.n));
   for(const row of runningRows){
    if(row.has_progressed_run)continue;
    const entering=attributeQueuedEntryRole(row,roleConfig,{
     origin:row.origin_executor_role?{executor_role:row.origin_executor_role}:null,
     writes:row.grant_writes,
     contractEndpoint:row.contract_endpoint?String(row.contract_endpoint):null,
    });
    if(entering&&enforceableRoleLimits.has(entering)){
     runningByRole.set(entering,(runningByRole.get(entering)??0)+1);
    }
   }
  }
 }

 const batchSize=100;
 const maxScan=1000;
 let scanned=0;
 let cursor:{priority:string;queue_seq:number;id:string}|null=null;
 let failedPreemptAll:string|null=null;
 let failedPreemptNonReviewOnly:string|null=null;

 while(scanned<maxScan){
  const candidates=oldRows(await sql`SELECT t.id,t.kind,t.status,t.error_code,t.phase,t.priority,t.queue_seq,t.input,
    g.writes AS grant_writes,
    rec.contract->>'endpoint' AS contract_endpoint,
    o.executor_role AS origin_executor_role,
    EXISTS(SELECT 1 FROM task_children ch WHERE ch.parent_id=t.id) AS has_children
   FROM tasks t
   LEFT JOIN task_write_grants g ON g.task_id=t.id
   LEFT JOIN task_records rec ON rec.task_id=t.id
   LEFT JOIN task_origins o ON o.task_id=t.id
   WHERE t.repository_id=${repo} AND t.kind=ANY(${kinds as string[]}) AND ${queueEligible(sql,now)} AND t.id<>ALL(${excluded})
    AND NOT EXISTS (SELECT 1 FROM dispatch_handoffs h WHERE h.done_at IS NULL AND h.kind IN ('created','review_round','development_round')
      AND h.data->>'taskId'=t.id AND (h.attempts<${dispatchHandoffMaxAttempts} OR (h.lease IS NOT NULL AND h.next_run_at>${now})))
    ${cursor?sql`AND (t.priority,t.queue_seq,t.id)>(${cursor.priority},${cursor.queue_seq},${cursor.id})`:sql``}
   ORDER BY t.priority,t.queue_seq,t.id LIMIT ${batchSize}`);
  if(!candidates.length)return;
  scanned+=candidates.length;
  const last=candidates[candidates.length-1]!;
  cursor={priority:String(last.priority),queue_seq:Number(last.queue_seq),id:String(last.id)};

  for(const cand of candidates){
   const isReview=isReviewTaskRow({
    kind:cand.kind,
    input:cand.input,
    writes:cand.grant_writes,
    contractEndpoint:cand.contract_endpoint,
    originExecutorRole:cand.origin_executor_role,
   });
   const needsNonReviewBucketPreemption=!isReview&&reservedReview>0&&runningNonReview>=nonReviewCap;
   const needsPreemption=claimed>=limit||needsNonReviewBucketPreemption;
   const candPriority=String(cand.priority);

   // When the platform guardrail is already full, only zero-net-growth same-project preemption is allowed.
   if(!needsPreemption&&platformAtLimit)continue;

   // Work-conserving review reservation: when preemption is disabled, skip non-review head-of-line tasks once
   // only reserved review slots remain so trailing review tasks can still claim them immediately.
   if(needsPreemption&&!preempt){
    if(claimed>=limit)return;
    continue;
   }

   // Avoid repeated preemption queries once a higher/equal priority has already failed to find any victim.
   const restrictNonReviewVictim=needsNonReviewBucketPreemption;
   if(needsPreemption){
    if(!restrictNonReviewVictim&&failedPreemptAll!==null&&priorityRank(candPriority)>=priorityRank(failedPreemptAll)){
     if(claimed>=limit)return;
     continue;
    }
    if(restrictNonReviewVictim&&failedPreemptNonReviewOnly!==null&&priorityRank(candPriority)>=priorityRank(failedPreemptNonReviewOnly))continue;
   }

   // Pre-admission role_concurrency check: skip candidates whose target/waiting role is at capacity.
   if(roleConfig&&enforceableRoleLimits.size>0){
    const targetRole=await attributeAdmissionRole(s,cand,roleConfig,{
     origin:cand.origin_executor_role?{executor_role:cand.origin_executor_role}:null,
     writes:cand.grant_writes,
     contractEndpoint:cand.contract_endpoint?String(cand.contract_endpoint):null,
     hasChildren:Boolean(cand.has_children),
    });
    if(targetRole){
     const roleLim=enforceableRoleLimits.get(targetRole);
     if(roleLim!==undefined&&(runningByRole.get(targetRole)??0)>=roleLim)continue;
    }
   }

   // Lock only the chosen candidate row (SKIP LOCKED: another transaction modifying it skips to the next candidate).
   const [locked]=await sql`SELECT * FROM tasks t WHERE t.id=${String(cand.id)} AND ${queueEligible(sql,now)} FOR UPDATE OF t SKIP LOCKED`;
   if(!locked)continue;
   const task=oldRow(locked);

   let didPreempt=false;
   if(needsPreemption){
    if(!preempt){
     if(claimed>=limit)return;
     continue;
    }
    const excludeVictimIds=restrictNonReviewVictim?runningReviewIds:[];
    const victim=await preemptionVictim(sql,repo,String(task.priority),now,excludeVictimIds);
    if(!victim){
     if(restrictNonReviewVictim)failedPreemptNonReviewOnly=candPriority;
     else failedPreemptAll=candPriority;
     continue;
    }
    if(!await preemptVictim(s,victim,task,now))continue;
    didPreempt=true;
   }

   const token=randomId();
   await sql`INSERT INTO task_claims (task_id,repository_id,token,owner,claimed_at) VALUES (${String(task.id)},${repo},${token},${engineInstance(s).id},${new Date(now)})
    ON CONFLICT (task_id) DO UPDATE SET repository_id=excluded.repository_id,token=excluded.token,owner=excluded.owner,claimed_at=excluded.claimed_at`;
   // The preemption and maintenance-pause codes belong to the waiting state they explain: claiming the task again clears
   // them, so a running task no longer reports the fault row and error cause of a task that gave up its slot (#476, #1463).
   await updateTask(s,String(task.id),{claim_token:token,status:'running',updated_at:new Date(now).toISOString(),
    error_code:expr(sql=>sql`CASE WHEN error_code IN (${preemptedCode},'maintenance_paused') THEN NULL ELSE error_code END`)});
   await traceEvent(s,String(task.id),'queue_claimed',{priority:task.priority,sequence:task.queue_seq},null,'scheduler');
   const claimedTask:Row={...task,claim_token:token,status:'running'};
   Object.defineProperty(claimedTask,PREEMPTED_CLAIM,{value:didPreempt,enumerable:false});
   return claimedTask;
  }

  if(candidates.length<batchSize)return;
 }
 });
}
/** The running task a waiting one may take the slot of, or undefined when none may be interrupted (#476). */
async function preemptionVictim(sql:Queryable,repo:string,waiting:string,now:number,excludeIds:readonly string[]=[]):Promise<Row|undefined>{
 // Only a strictly lower priority gives way (`t.priority>?` over P0..P3), the lowest first and, within a level, the one
 // that started last; a run inside its protected slice, in publish, or on a backend that cannot stop gracefully is skipped.
 const [victim]=await sql`SELECT t.id,t.priority,t.queue_seq,c.token FROM tasks t
  JOIN task_claims c ON c.task_id=t.id AND c.repository_id=t.repository_id
  JOIN LATERAL (SELECT harness,started_at FROM task_runs WHERE task_id=t.id AND status='running' AND role IS NOT NULL ORDER BY started_at DESC,seq DESC LIMIT 1) r ON true
  WHERE t.repository_id=${repo} AND t.status='running' AND t.priority>${waiting}
  ${excludeIds.length?sql`AND t.id<>ALL(${excludeIds as string[]})`:sql``}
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
