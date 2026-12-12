import { operationResult, runSnapshot, storedInput, taskInput } from '../storage/payloads.js';
import { TrajectoryError } from '../storage/trajectories.js';
import type {Store,Row} from '../storage/database.js';
import {TaskRecords} from '../tasks/service.js';
import {readTask,updateTask} from '../tasks/repo/tasks.js';
import {oldRow} from '../tasks/repo/shape.js';
/** Upgrade recovery for a role run stopped before its first explicit checkpoint.
 * Only reconcile a snapshot already acknowledged by this task's own runner. */
export async function recoverRoleCheckpoint(s:Store,task:Row,base:string){
 const sql=s.pg.sql,taskId=String(task.id);
 const current=await readTask(s,taskId);if(!current||taskInput(s,current.input).recovery)return;
 const [run]=await sql`SELECT context_snapshot,revision FROM task_runs WHERE task_id=${taskId} AND role='dev' ORDER BY seq DESC LIMIT 1`;if(!run)return;
 // A snapshot whose trajectory record cannot be read proves nothing about the run's baseline: no reconciliation.
 let context:any;try{context=JSON.parse(await runSnapshot(s,run.context_snapshot));}catch(error){if(error instanceof TrajectoryError)return;throw error;}
 const records=new TaskRecords(s);
 if(!context.complete||context.data?.source_sha!==base||run.revision!==(await records.get(taskId)).revision)return;
 const [stopped]=await sql`SELECT content FROM task_logs WHERE task_id=${taskId}
  AND CASE WHEN pg_input_is_valid(content,'jsonb') THEN content::jsonb->>'type' END='restart_attempt' ORDER BY seq DESC LIMIT 1`;if(!stopped)return;
 const workspace=JSON.parse(stopped.content).preserved_workspace;if(!workspace||workspace===task.workspace_id)return;
 // task_tools keeps no insertion order: the newest receipt is the one whose timeline entry came last.
 const [found]=await sql`SELECT t.id,t.result,t.result_ref FROM task_tools t WHERE t.task_id=${taskId} AND t.state='completed'
  AND CASE WHEN pg_input_is_valid(t.request,'jsonb') THEN t.request::jsonb#>>'{request,type}' END='workspace_finalize'
  AND CASE WHEN pg_input_is_valid(t.request,'jsonb') THEN t.request::jsonb#>>'{request,workspace_id}' END=${String(workspace)}
  ORDER BY (SELECT max(h.id) FROM task_history h WHERE h.task_id=t.task_id AND h.type='operation' AND h.source_ref='task_tools:'||t.id) DESC NULLS LAST LIMIT 1`;
 if(!found)return;const receipt=oldRow(found);
 let snapshot:any;try{snapshot=await operationResult(s,'task_tools',receipt);}catch{return;}if(!/^[a-f0-9]{40}$/.test(snapshot.local_sha||'')||!/^[a-f0-9]{40}$/.test(snapshot.tree_sha||''))return;
 const recovery={source_workspace_id:workspace,base_sha:base,revision:run.revision,sha:snapshot.local_sha,tree_sha:snapshot.tree_sha,created_at:new Date().toISOString(),reconciled_from:'task_tools:'+receipt.id};
 // The input is read again under the task's row lock and written with the recovery added; a recovery recorded meanwhile stands.
 await records.atomic(async()=>{
  const locked=await readTask(s,taskId,true),input=locked?taskInput(s,locked.input):null;if(!input||input.recovery)return;
  await updateTask(s,taskId,{input:await storedInput(s,{...input,recovery},String(task.repository_id))});
  await records.history(taskId,'artifact_checkpoint',recovery);
 });
}
