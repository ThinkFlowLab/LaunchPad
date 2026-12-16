import type { Store } from '../storage/database.js';
import { appendHistory } from './repo/history.js';
import { oldRows } from './repo/shape.js';

export { scopeInstructions } from './guidance.js';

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
