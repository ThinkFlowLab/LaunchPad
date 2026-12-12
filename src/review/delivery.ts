import type { Row, Store } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';

/**
 * What the console shows of deliveries: the tasks each created and the Manager's events, read for a whole page in two
 * statements (by source_delivery_id and delivery_id, both indexed) rather than two per row.
 */
export async function deliveryViews(store:Store,rows:any[]):Promise<Map<string,ReturnType<typeof deliveryResult>&ReturnType<typeof deliveryDiagnosis>>>{
  const ids=rows.map(row=>String(row.id)),sql=store.pg.sql,tasks=new Map<string,Row[]>(),events=new Map<string,Row[]>();
  for(const task of oldRows(await sql`SELECT id,kind,object_number,status,source_delivery_id FROM tasks WHERE source_delivery_id=ANY(${ids}::text[]) ORDER BY created_at,id`)){
    const {source_delivery_id:delivery,...rest}=task;let list=tasks.get(String(delivery));if(!list)tasks.set(String(delivery),list=[]);list.push(rest as Row);
  }
  for(const event of await sql`SELECT id,type,source,state,decision,reason,summary,created_at,decided_at,delivery_id FROM dispatch_events
    WHERE delivery_id=ANY(${ids}::text[]) ORDER BY created_at,seq`){let list=events.get(String(event.delivery_id));if(!list)events.set(String(event.delivery_id),list=[]);list.push(event as Row);}
  const views=new Map();
  for(const row of rows){
    let result=deliveryResult(row,tasks.get(String(row.id))??[]);
    // A delivery that created nothing may have been a duplicate of one that did: the tasks of the key it would have used,
    // and the tasks the Manager created from its event (by the event's key, not a LIKE over task keys no index serves).
    if(result.legacy)result=deliveryResult(row,[],oldRows(await sql`SELECT id,kind,object_number,status FROM (
        SELECT t.id,t.kind,t.object_number,t.status,t.created_at FROM tasks t WHERE t.unique_key=${result.legacy.key}
        UNION SELECT t.id,t.kind,t.object_number,t.status,t.created_at FROM dispatch_events e JOIN task_events l ON l.event_id=e.id AND l.relation='created'
          JOIN tasks t ON t.id=l.task_id WHERE e.event_key=${result.legacy.event} AND e.repository_id=${String(row.repository_id)}) found
      ORDER BY created_at,id`) as Row[]);
    const {legacy:_,...shown}=result;
    views.set(String(row.id),{...shown,...deliveryDiagnosis(row,events.get(String(row.id))??[])});
  }
  return views;
}
// Derive presentation from the archive and durable task identity, never expose raw payloads in lists.
function deliveryResult(row:any,created:Row[],duplicates?:Row[]){
  let tasks=created,reason='not_trigger',fullName=row.full_name||null,legacy:{key:string;event:string}|null=null;
  // A body kept in its own file left its list fields in payload_summary (#1403), in the body's own shape.
  let payload:any={};try{payload=JSON.parse(row.payload_summary??Buffer.from(row.payload).toString('utf8'));}catch{}
  if(!fullName&&/^[\w.-]+\/[\w.-]+$/.test(payload.repository?.full_name||''))fullName=payload.repository.full_name;
  if(!tasks.length&&row.repository_id){
    const issue=row.event==='issues'&&payload.action==='opened'&&payload.issue&&!payload.issue.pull_request;
    const pr=row.event==='pull_request'&&['opened','ready_for_review','synchronize'].includes(payload.action)&&payload.pull_request?.draft!==true;
    const object=issue?payload.issue:pr?payload.pull_request:null;
    if(object){const number=object.number||payload.number,head=object.head?.sha;
      const legacyKey=`${row.repository_id}:review.${issue?'issue':'pr'}:${number}:${issue?'opened':head}`;
      // The event the delivery would have written; a task the Manager created from it is keyed `<repo>:dispatch:<event key>:…`.
      const eventKey=issue
        ?`${row.repository_id}:issue.opened:${number}`
        :`${row.repository_id}:pull_request.${payload.action==='synchronize'?'synchronize':'opened'}:${number}:${head}`;
      if(!duplicates)legacy={key:legacyKey,event:eventKey};
      else{tasks=duplicates;if(tasks.length)reason='duplicate';}}
  }else if(tasks.length)reason='tasks_created';
  if(row.duplicate)reason='duplicate';
  else if(row.status!=='accepted')reason=row.status;
  else if(!tasks.length&&row.event==='pull_request'&&payload.pull_request?.draft===true)reason='draft';
  else if(!tasks.length&&row.repository_id){
    try{
      const parsed=JSON.parse(row.response);
      reason=parsed.review_outcome||(parsed.queued===true?'queued':reason);
    }catch{}
  }
  else if(!row.repository_id)reason='unregistered_repository';
  return {full_name:fullName,processing_result:reason,tasks,legacy};
}
// A delivery is three facts for the console, all already in the archive: whether the request was accepted, whether its
// signature was checked, and what the Manager decided. They are projected here so a row never derives one from another;
// a bad signature is refused before processing, and an archived event keeps its own reason.
function deliveryDiagnosis(row:any,events:Row[]){
  const status=String(row.status||'');
  // The signature is read only after the body is complete and the endpoint exists. A missing event name or delivery ID
  // is refused after verification, so those rows still carry a verified signature.
  const signature=status==='invalid_signature'?{state:'invalid',reason:'invalid_signature'}
    :status==='payload_too_large'||status==='unknown_endpoint'?{state:'unchecked',reason:status}
    :{state:'verified',reason:null};
  const dispatch=events.map((event:any)=>({event_id:event.id,type:event.type,source:event.source,
    state:event.state,decision:event.decision,reason:event.reason,summary:event.summary,created_at:event.created_at,decided_at:event.decided_at}));
  return {reception:{accepted:status==='accepted',code:status,http_status:row.http_status,body_complete:!!row.body_complete,received_at:row.received_at},
    signature,dispatch,source:{reference:'deliveries:'+row.id,record_id:row.id,delivery_id:row.delivery_id,event:row.event,route:row.route,
      account_id:row.account_id,endpoint_id:row.endpoint_id,repository_id:row.repository_id}};
}
