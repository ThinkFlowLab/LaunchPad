import type { Store } from '../storage/database.js';
import { appendHistory } from './repo/history.js';
import { oldRows } from './repo/shape.js';
/** Planning scope is advisory; explicit user constraints and platform capabilities remain authoritative. */
export const scopeInstructions = `Task scope is the initial planning expectation, including model-generated file lists, not a file allowlist or a request for new permissions. Within the original goal and existing capabilities, make necessary scope adjustments without asking a human merely because more/different files are needed. Record material scope differences with source_version, changed paths, necessity, relation to the goal, impact/risk and verification references. Use the persistent task record; do not require a separate explanation document or incidental diff-count/provenance rewrites unless needed to assess the requested outcome or a concrete risk. Reviewer must check the explanation against the actual diff and evidence; independent QA judges its reasonableness and completion. Unexplained material scope changes or unrelated expansion are execution gaps: return for repair. Cosmetic wording or stale incidental counts in a supplementary note do not block a result whose scope, behavior and necessary evidence remain verified. A material product defect is also return, not needs_human solely because its fix exceeds the planned files. Explicit user prohibitions, conflicting authoritative requirements, real capability limits, or changing the goal/acceptance criteria still require the relevant human decision. Explanations never grant permissions, lower criteria or approve a candidate. Old explanations remain historical unless applicable to the exact version being inspected.`;
export async function scopeDifferences(s:Store,id:string){return oldRows(await s.pg.sql`SELECT id,data,created_at FROM task_history WHERE task_id=${id} AND type='scope_difference' ORDER BY id`).map(r=>({ref:'task_history:'+r.id,...JSON.parse(String(r.data)),created_at:r.created_at}));}
export async function recordScopeDifference(s:Store,id:string,a:any){
 return s.pg.transaction(async sql=>{
 const revision=(await sql`SELECT revision FROM task_records WHERE task_id=${id}`)[0]?.revision;
 if(!revision||!a||Object.keys(a).some(k=>!['source_version','paths','necessity','goal_relation','impact','verification_refs'].includes(k))||['source_version','necessity','goal_relation','impact'].some(k=>typeof a[k]!=='string'||!a[k].trim()||a[k].length>8000)||!Array.isArray(a.paths)||!a.paths.length||a.paths.length>100||a.paths.some((p:unknown)=>typeof p!=='string'||!p.trim()||p.length>1000)||!Array.isArray(a.verification_refs)||a.verification_refs.length>100||a.verification_refs.some((r:unknown)=>typeof r!=='string'||!r.trim()||r.length>1000))return {error:'invalid_scope_difference'};
 const data=JSON.stringify({revision,...a});
 // The task's timeline lock: a concurrent identical record finds this one instead of adding a second.
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:'+id},0))`;
 const [old]=await sql`SELECT id FROM task_history WHERE task_id=${id} AND type='scope_difference' AND data=${data}`;
 if(old)return {ref:'task_history:'+old.id};
 return {ref:'task_history:'+await appendHistory(s,id,'scope_difference',data)};
 });
}
