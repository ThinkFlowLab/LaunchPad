import type { MemoryAccess } from '../memory/access.js';
import { historyData, logContent, unreadable } from '../storage/payloads.js';
import type { Store } from '../storage/database.js';
import { blobSha, sha } from '../agent/common.js';
import type { Candidate, Evidence } from './service.js';
import { oldRows } from './repo/shape.js';

/** Native Pi command and file tools that record execution_evidence when replacing legacy run_command/read_file/write_file. */
export const NATIVE_EVIDENCE_TOOL_NAMES = new Set(['bash', 'manage_background', 'read', 'write', 'edit', 'grep', 'find', 'ls']);

function nativeResultDetails(rawResult: unknown): Record<string, any> | null {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null;
  const obj = rawResult as Record<string, any>;
  const candidate = obj.structuredContent ?? obj.details;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate as Record<string, any> : null;
}

function nativeResultText(rawResult: unknown): string {
  if (typeof rawResult === 'string') return rawResult;
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return '';
  const content = (rawResult as Record<string, any>).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((item: any) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item: any) => item.text)
      .join('\n');
  }
  return '';
}

/** Extracts normalized command metadata from a legacy `run_command` or native Pi `bash` completed task log entry. */
export function extractCommandToolLog(entry: Record<string, any>): Record<string, any> | null {
  if (entry?.type !== 'tool') return null;
  if (entry.name !== 'run_command' && entry.name !== 'bash') return null;
  if (entry.phase === 'started') return null;
  const args = entry.arguments && typeof entry.arguments === 'object' && !Array.isArray(entry.arguments) ? entry.arguments as Record<string, any> : null;
  const rawResult = entry.result && typeof entry.result === 'object' && !Array.isArray(entry.result) ? entry.result as Record<string, any> : null;
  const details = nativeResultDetails(rawResult);
  const fields = details ?? rawResult ?? {};
  const error = fields.error ?? (entry.isError === true && !fields.timed_out && (fields.exit_code === undefined || fields.exit_code === null || fields.exit_code === 0) ? (nativeResultText(rawResult).slice(0, 300) || 'command_failed') : null);
  return {
    command: args?.command,
    ...fields,
    exit_code: fields.exit_code ?? null,
    timed_out: !!fields.timed_out,
    error,
  };
}

/** Normalizes a completed native Pi tool event into the bounded `execution_evidence` payload consumed by QA and task records. */
export function normalizeNativeToolEvidence(
  event: Record<string, any>,
  fallbackVersion: string | null = null,
): { name: string; version: string | null; arguments: unknown; result: Record<string, any> } | null {
  if (event?.type !== 'tool' || event.phase !== 'completed') return null;
  const name = typeof event.name === 'string' ? event.name : '';
  if (!NATIVE_EVIDENCE_TOOL_NAMES.has(name)) return null;
  const args = event.arguments && typeof event.arguments === 'object' && !Array.isArray(event.arguments)
    ? event.arguments as Record<string, any>
    : event.arguments ?? {};
  const details = nativeResultDetails(event.result);
  const text = nativeResultText(event.result);
  const isError = event.isError === true;

  let result: Record<string, any>;
  let version: string | null = fallbackVersion;
  if (name === 'bash') {
    result = {
      ...(details ?? {}),
      ...(typeof details?.output === 'string' || details?.truncated ? {} : { output: text }),
      ...(isError && !details?.error && !details?.timed_out && (details?.exit_code === undefined || details?.exit_code === null || details?.exit_code === 0)
        ? { error: text.slice(0, 500) || 'command_failed' }
        : {}),
    };
  } else if (name === 'manage_background') {
    result = details
      ? { ...details }
      : { output: text, ...(isError ? { error: text.slice(0, 500) || 'manage_background_failed' } : {}) };
  } else if (name === 'read') {
    result = {
      content: text,
      ...(details ?? {}),
      ...(isError ? { error: text.slice(0, 500) || 'read_failed' } : {}),
    };
    if (!isError && text) version = blobSha(Buffer.from(text));
  } else if (name === 'write' || name === 'edit') {
    result = {
      ok: !isError,
      ...(text ? { output: text } : {}),
      ...(details ?? {}),
      ...(isError ? { error: text.slice(0, 500) || `${name}_failed` } : {}),
    };
    if (name === 'write' && typeof (args as any)?.content === 'string') {
      version = blobSha(Buffer.from((args as any).content));
    }
  } else {
    result = {
      output: text,
      ...(details ?? {}),
      ...(isError ? { error: text.slice(0, 500) || `${name}_failed` } : {}),
    };
  }
  return { name, version, arguments: args, result };
}

/** Keep prompts bounded while the original observation remains addressable and hash-bound. */
export function observation(source:string,version:string,raw:string):Evidence {
  const data=JSON.parse(raw),rawResult=data.result??data;
  const details=nativeResultDetails(rawResult);
  const result=details?{...(rawResult as Record<string, any>),...details}:rawResult;
  const preview=(value:any):any=>typeof value==='string'&&value.length>4000?value.slice(0,4000)+' [read_evidence for full observation]':Array.isArray(value)?value.map(preview):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,preview(v)])):value;
  const commandTool=data?.name==='run_command'||data?.name==='bash';
  const running=result?.running===true||result?.status==='running';
  const stopped=result?.status==='stopped';
  const signaled=typeof result?.signal==='string'&&result.signal.length>0;
  const exitOk=commandTool?result?.exit_code===0:(result?.exit_code===undefined||result.exit_code===0);
  const verified=!data?.isError&&!result?.error&&!result?.timed_out&&!running&&!stopped&&!signaled&&result?.ok!==false&&exitOk;
  return {source,version,verified,result:{...preview(data),digest:sha(raw)}};
}
/** A candidate as agent input where its bodies matter (acceptance, a follow-up's parent delivery). Both grow with an
 * attempt: a files artifact lists every file of the workspace (1.5 MB for a 9,500-file repository) and evidence has one
 * preview per command. A field of an artifact's content over 16 KB is replaced by its size; evidence previews are kept
 * newest first within 128 KB, older entries keep their source for read_evidence. */
export function boundedCandidate(candidate:Candidate|null){
  if(!candidate)return null;
  const size=(value:unknown)=>JSON.stringify(value)?.length??0;
  const content=(value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)&&size(value)>16384
    ?Object.fromEntries(Object.entries(value).map(([key,field])=>[key,size(field)>16384?{omitted:true,characters:size(field)}:field])):size(value)>16384?{omitted:true,characters:size(value)}:value;
  let budget=128*1024;
  const evidence=[...candidate.evidence].reverse().map(entry=>{
    const cost=size(entry.result);if(cost<=budget){budget-=cost;return entry;}
    budget=0;return {source:entry.source,version:entry.version,verified:entry.verified,result:{omitted:true,characters:cost,read:'read_evidence with this source'}};
  }).reverse();
  return {...candidate,artifacts:candidate.artifacts.map(artifact=>({...artifact,...(artifact.content===undefined?{}:{content:content(artifact.content)})})),evidence};
}
export async function readEvidence(store:Store,taskId:string,candidate:Candidate,args:any,access?:MemoryAccess){
  const error=(code:string)=>({error:code,requested_source:args?.source,candidate_id:candidate.id,revision:candidate.revision,offered_sources:candidate.evidence.slice(-20).map(({source,version,verified})=>({source,version,verified})),discovery:{tool:'read_evidence',task_ref:'task:'+taskId},instruction:'Only offered, authorized observations are readable here. Choose among offered_sources; task-reading tools, when available, expose shared publication/version facts. You decide whether to query another source or obtain new evidence.'});
  const evidence=candidate.evidence.find(e=>e.source===args?.source);
  const source=String(args?.source||''),[kind,id]=source.split(':');
  if(!id||id.length>128)return error('invalid_evidence_source');
  if(!evidence&&kind!=='task_history')return error('evidence_not_offered');
  const sql=store.pg.sql;
  // A timeline id is a bigint: any other text names no row.
  const row:any=kind==='task_history'?(/^\d{1,18}$/.test(id)?oldRows(await sql`SELECT data AS raw,data,type FROM task_history WHERE task_id=${taskId} AND id=${id}`)[0]:undefined)
    :kind==='task_log'?oldRows(await sql`SELECT content AS raw,content,content_ref FROM task_logs WHERE task_id=${taskId} AND id=${id}`)[0]:null;
  if(!row)return error('raw_evidence_unavailable');
  // A body in a trajectory file reads as the text it was recorded with, so digests taken before still match.
  try{row.raw=kind==='task_log'?await logContent(store,row):await historyData(store,row);}catch{return error('raw_evidence_unavailable');}
  let data:any;try{data=JSON.parse(row.raw);}catch{data={};}
  const verification=!evidence&&row.type==='acceptance_evidence'&&data&&typeof data.evaluation_id==='string'?(await sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='acceptance_started'
    AND task_history_field(data,'evaluation_id')=${data.evaluation_id} AND task_history_field(data,'candidate_id')=${candidate.id} AND task_history_field(data,'revision')=${String(candidate.revision)} LIMIT 1`)[0]:null;
  if(!evidence&&row.type!=='execution_evidence'&&!verification)return error('evidence_not_offered');
  if(evidence&&(evidence.result as any)?.digest!==sha(row.raw))return error('evidence_digest_changed');
  void access;
  const offset=args?.offset??0,length=args?.length??12000;
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>32000)return error('invalid_evidence_range');
  const binding=verification?JSON.parse(verification.data):null;
  return {source,version:evidence?.version||data?.version||data?.result?.version||binding?.source_tree||'unknown',historical:!evidence,
    ...(binding?{verification_candidate:binding.candidate_id,revision:binding.revision}:{}),digest:sha(row.raw),offset,total:row.raw.length,chunk:row.raw.slice(offset,offset+length)};
}

/** Compact facts from previous attempts at this exact candidate; never model messages or prior opinions. */
export async function previousVerificationEvidence(store:Store,taskId:string,candidate:Candidate){
  const rows=oldRows(await store.pg.sql`SELECT h.id,h.data,h.created_at,s.data binding FROM task_history h JOIN task_history s
    ON s.task_id=h.task_id AND s.type='acceptance_started' AND task_history_field(s.data,'evaluation_id')=task_history_field(h.data,'evaluation_id')
    WHERE h.task_id=${taskId} AND h.type='acceptance_evidence' AND task_history_field(h.data,'name') IN ('read_file','run_command','policy_validation','read_related_artifact')
      AND task_history_field(s.data,'candidate_id')=${candidate.id} AND task_history_field(s.data,'revision')=${String(candidate.revision)}
    ORDER BY h.id DESC LIMIT 60`).reverse();
  const out=[];
  for(const row of rows){
      const raw=await historyData(store,row),data=JSON.parse(raw),binding=JSON.parse(String(row.binding)),result=data.result||{};
      out.push({source:'task_history:'+row.id,digest:sha(raw),observed_at:row.created_at,name:data.name,
        candidate_id:binding.candidate_id,revision:binding.revision,version:result.version||binding.source_tree||'unknown',
        arguments:{path:data.arguments?.path,command:String(data.arguments?.command||data.command||'').slice(0,200)},
        exit_code:result.exit_code,error:result.error,timed_out:result.timed_out,truncated:result.truncated,
        preview:typeof result.output==='string'?result.output.slice(-1000):typeof result.content==='string'?result.content.slice(0,500):JSON.stringify(result).slice(0,500)});
  }
  return out;
}
