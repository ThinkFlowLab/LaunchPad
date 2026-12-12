import type {Store,Row} from '../storage/database.js';
import {SubmissionError} from './submission-error.js';
import {oldRow} from '../tasks/repo/shape.js';

/** History id boundary for the current round of a continuous multi-round task (0 in round 1). */
export async function roundHistoryFloor(s: Store, task: Row | string): Promise<number> {
  const [row] = await s.pg.sql`SELECT input FROM tasks WHERE id=${String(typeof task === 'string' ? task : task.id)}`;
  const inputRaw = row?.input ?? (typeof task === 'string' ? undefined : task.input);
  try {
    const input = typeof inputRaw === 'string' || inputRaw == null ? JSON.parse(String(inputRaw || '{}')) : inputRaw;
    const floor = Number(input?.round_started_history_id ?? 0);
    return Number.isSafeInteger(floor) && floor > 0 ? floor : 0;
  } catch {
    return 0;
  }
}

/** Read only this task and its same-project descendants; an arbitrary reference never grants access. */
export async function nominationSource(s:Store,task:Row,ref:unknown,controller='manager') {
 const sql=s.pg.sql,floor=await roundHistoryFloor(s,task);
 const latestRows=await sql`SELECT max(id) AS id, task_history_field(data,'role') AS role
   FROM task_history
   WHERE task_id=${String(task.id)} AND id>${floor} AND type='role_result'
     AND task_history_field(data,'role') IS NOT NULL
     AND task_history_field(data,'role') NOT IN (${controller},'qa')
   GROUP BY task_history_field(data,'role')
   ORDER BY max(id) DESC`;
 const latestByRole=new Map<string,number>(latestRows.map(r=>[String(r.role),Number(r.id)]));
 const availableRefs=latestRows.map(r=>'task_history:'+r.id);
 const childRefs=async()=>(await sql`SELECT c.child_id FROM task_children c JOIN tasks t ON t.id=c.child_id JOIN task_records r ON r.task_id=t.id WHERE c.parent_id=${String(task.id)} AND t.repository_id=${String(task.repository_id)} AND t.status IN ('pr_opened','completed','succeeded') AND r.acceptance::jsonb->>'outcome' IN ('pass','pass_with_issues') LIMIT 20`).map(r=>'task:'+r.child_id);
 const reject=async(reason:string,observed:Record<string,unknown>={},code='role_nomination_invalid'):Promise<never>=>{throw new SubmissionError(code,{reason,submitted_ref:typeof ref==='string'?ref.slice(0,200):null,current_task:'task:'+task.id,expected:'Latest delegated worker role_result of this task in the current round (e.g. dev, reviewer, test, ux), or an accepted descendant task result. Child results are evidence for the CURRENT parent workspace, not an automatic checkout or parent acceptance.',observed,available_result_refs:availableRefs,available_child_result_refs:await childRefs(),discovery:{tool:'read_child_tasks',arguments:{}},hint:'Read the source and actual workspace/version context, decide whether to integrate or verify further, then nominate — or complete a simple task directly with an offered delivery tool.'});};
 if(typeof ref!=='string'||ref.length>200)return reject('invalid_reference_format');
 const history=/^task_history:(\d+)$/.exec(ref),child=/^task:([^:]+)(?::result)?$/.exec(ref);
 if(!history&&!child)return reject('invalid_reference_format');
 const row=history?(await sql`SELECT task_id,type,data FROM task_history WHERE id=${Number(history[1])}`)[0]:null;
 const sourceId=history?row?.task_id:child![1];
 if(!sourceId)return reject('reference_not_found_or_inaccessible');
 const accessible=sourceId===task.id||!!(await sql`WITH RECURSIVE descendants(id) AS (SELECT child_id FROM task_children WHERE parent_id=${String(task.id)} UNION SELECT c.child_id FROM task_children c JOIN descendants d ON c.parent_id=d.id) SELECT 1 FROM descendants d JOIN tasks t ON t.id=d.id WHERE d.id=${String(sourceId)} AND t.repository_id=${String(task.repository_id)}`).length;
 if(!accessible)return reject('reference_not_found_or_inaccessible');
 const data=row?JSON.parse(row.data):null;
 if(row&&row.type!=='role_result')return reject('record_type_mismatch',{task_ref:'task:'+sourceId,record_type:row.type});
 if(row&&(!data?.role||data.role===controller||data.role==='qa'))return reject('role_mismatch',{task_ref:'task:'+sourceId,record_type:row.type,role:data?.role??null});
 if(sourceId===task.id){
  if(!row)return reject('own_task_reference_requires_role_result');
  if(floor>0&&Number(history![1])<=floor)return reject('previous_round_result',{record_id:Number(history![1]),round_started_history_id:floor},'role_nomination_stale');
  const revision=(await sql`SELECT revision FROM task_records WHERE task_id=${String(task.id)}`)[0]!.revision;
  if(data.contract_revision!==revision)return reject('contract_revision_mismatch',{record_revision:data.contract_revision,current_revision:revision},'role_nomination_stale');
  const latestForRole=latestByRole.get(String(data.role));
  if(ref!=='task_history:'+latestForRole)return reject(data.role==='dev'?'newer_dev_result_available':'newer_role_result_available',{role:data.role,latest_result_ref:latestForRole?'task_history:'+latestForRole:null},'role_nomination_stale');
  return {source_task_id:sourceId,source_ref:ref,role:String(data.role),result:data.result,own:true,provenance:{role:String(data.role),contract_revision:data.contract_revision,record_ref:ref}};
 }
 if(row){const [newest]=await sql`SELECT id FROM task_history WHERE task_id=${String(sourceId)} AND type='role_result' AND task_history_field(data,'role')=${String(data.role)} ORDER BY id DESC LIMIT 1`;if(ref!=='task_history:'+newest?.id)return reject(data.role==='dev'?'newer_child_dev_result_available':'newer_child_role_result_available',{task_ref:'task:'+sourceId,role:data.role,latest_result_ref:newest?'task_history:'+newest.id:null},'role_nomination_stale');}
 const source=oldRow((await sql`SELECT t.status,t.result,r.revision,r.candidate,r.acceptance FROM tasks t JOIN task_records r ON r.task_id=t.id WHERE t.id=${String(sourceId)}`)[0]!) as Row;
 const acceptance=JSON.parse(source.acceptance||'null'),candidate=JSON.parse(source.candidate||'null');
 if(!['pr_opened','completed','succeeded'].includes(source.status)||!['pass','pass_with_issues'].includes(acceptance?.outcome))return reject('child_result_not_accepted',{task_ref:'task:'+sourceId,status:source.status,acceptance:acceptance?.outcome??null});
 if(candidate?.revision!==source.revision||acceptance.revision!==source.revision||acceptance.candidate_id!==candidate?.id||row&&data.contract_revision!==source.revision)return reject('child_contract_revision_mismatch',{task_ref:'task:'+sourceId,current_revision:source.revision,candidate_revision:candidate?.revision??null},'role_nomination_stale');
 const result=JSON.parse(source.result||'null');
 if(!result||typeof result.summary!=='string')return reject('child_result_unavailable',{task_ref:'task:'+sourceId});
 return {source_task_id:sourceId,source_ref:ref,role:row?String(data.role):null,result:{...result,artifacts:result.artifacts??[]},own:false,provenance:{contract_revision:source.revision,candidate_id:candidate.id,acceptance:{outcome:acceptance.outcome,candidate_id:acceptance.candidate_id,revision:acceptance.revision},artifacts:candidate.artifacts.map(({kind,reference,version}:any)=>({kind,reference,version}))}};
}

/** A reused child is evidence; it must still satisfy the receiving entry's result schema. */
export async function validateNominationResult(spec:import('../agent/runtime.js').AgentSpec<any>,result:any,finishName?:string){
 const toolName=finishName??spec.finish?.name;
 try{return spec.finish?await spec.finish.validate(result,toolName):spec.validate?await spec.validate(JSON.stringify(result)):result;}
 catch(error){throw new SubmissionError('role_nomination_invalid',{reason:'parent_result_contract_mismatch',expected:`A result matching the CURRENT parent entry contract${toolName?` (${toolName})`:''}`,...(toolName?{target_tool:toolName}:{}),observed_fields:result&&typeof result==='object'?Object.keys(result).slice(0,30):[],validation_code:String((error as any)?.code??(error as any)?.message??'invalid_result').slice(0,500),...(typeof (error as any)?.detail==='string'?{validation_detail:(error as any).detail.slice(0,500)}:{}),hint:'Reuse compatible child evidence, supply the missing parent-specific result through an appropriate role or direct delivery tool, or choose another coordination action. Child acceptance does not change the parent result schema and child files are not auto-imported into the parent workspace.'});}
}
