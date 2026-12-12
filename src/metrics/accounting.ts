import { catalogPricing, modelCatalog, normalizeModelName } from '../models/catalog.js';
import type { Store, Row } from '../storage/database.js';
import { fail, fields, object, randomId, digest, type Json } from '../core/security.js';
import { traceModelRequest } from '../tasks/trace.js';
import type { Queryable } from '../db/database.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { changedModelRequests, changedModels, readModelRequest } from '../models/repo.js';
import { channelGet } from '../channels/repo.js';

/** The first row of a ledger query in its old SQLite shape. */
const one = async (rows: Promise<readonly Record<string, unknown>[]>): Promise<Row | undefined> => { const [row] = await rows; return row ? oldRow(row) as Row : undefined; };

/** A Codex run's event-derived rows give way to the gateway rows that already priced the same requests. */
export async function deleteCodexEventRequests(store: Store, runId: string): Promise<void> {
  const removed = await store.pg.sql`DELETE FROM model_requests WHERE run_id=${runId} AND accounting_source='codex_events' RETURNING id`;
  await changedModelRequests(store, removed.map(row => row.id));
}

export interface Pricing { currency: 'USD' | 'CNY'; input_per_million: number; output_per_million: number; cache_per_million: number; }
export type PriceOverride=Partial<Pricing>&Pick<Pricing,'currency'>;
export function validatePricing(value: unknown): PriceOverride | null {
  if (value === null) return null;
  const row=object(value);fields(row,['currency','input_per_million','output_per_million','cache_per_million']);
  if (typeof row.currency!=='string'||!['USD','CNY'].includes(row.currency)) fail(400,'invalid_pricing_currency');
  for (const name of ['input_per_million','output_per_million','cache_per_million'])
    if (row[name]!==undefined&&(typeof row[name]!=='number'||!Number.isFinite(row[name])||row[name]<0||row[name]>1000000)) fail(400,'invalid_token_price');
  return row as unknown as PriceOverride;
}
/** A model's price: its manual one, else its catalog one with a partial manual override. Reads the catalog view only. */
export function pricingFor(store: Store, modelId: string): Pricing | null {
  const view=modelCatalog(store),row=view.manualPrice(modelId);
  if(row){const {model_id:_,...price}=row;return price as unknown as Pricing;}
  const model=view.identity(modelId);if(!model)return null;
  const catalog=catalogPricing(store,{id:modelId,...model}),saved=view.override(modelId);
  const override=saved?.pricing?JSON.parse(saved.pricing):{};
  const base=override.currency&&override.currency!==catalog?.currency?null:catalog;
  const merged={...base,...override};
  return ['input_per_million','output_per_million','cache_per_million'].every(k=>typeof merged[k]==='number')&&['USD','CNY'].includes(merged.currency)?merged as Pricing:null;
}
/** Saves a model's manual price in PostgreSQL, in the caller's transaction when there is one. */
export async function savePricing(store: Store, modelId: string, pricing: PriceOverride | null): Promise<void> {
  await writePricing(store.pg.sql, modelId, pricing);
  await changedModels(store, 'model_pricing', 'model_catalog_overrides');
}
async function writePricing(sql: Queryable, modelId: string, pricing: PriceOverride | null): Promise<void> {
  if (!pricing) {
    await sql`DELETE FROM model_pricing WHERE model_id=${modelId}`;
    await sql`UPDATE model_catalog_overrides SET pricing=NULL WHERE model_id=${modelId}`;
    return;
  }
  if(['input_per_million','output_per_million','cache_per_million'].some(k=>(pricing as any)[k]===undefined)){
    await sql`DELETE FROM model_pricing WHERE model_id=${modelId}`;
    await sql`INSERT INTO model_catalog_overrides(model_id,pricing) VALUES(${modelId},${JSON.stringify(pricing)})
      ON CONFLICT(model_id) DO UPDATE SET pricing=excluded.pricing`;
    return;
  }
  await sql`UPDATE model_catalog_overrides SET pricing=NULL WHERE model_id=${modelId}`;
  await sql`INSERT INTO model_pricing VALUES(${modelId},${pricing.currency},${pricing.input_per_million!},${pricing.output_per_million!},${pricing.cache_per_million!})
    ON CONFLICT(model_id) DO UPDATE SET currency=excluded.currency,input_per_million=excluded.input_per_million,
    output_per_million=excluded.output_per_million,cache_per_million=excluded.cache_per_million`;
}
const count=(value: unknown): number | null => typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
export function normalizeUsage(value: any) {
  const input=count(value?.prompt_tokens??value?.input_tokens),output=count(value?.completion_tokens??value?.output_tokens);
  const cached=count(value?.prompt_tokens_details?.cached_tokens??value?.input_tokens_details?.cached_tokens??value?.prompt_cache_hit_tokens);
  return {input_tokens:input,output_tokens:output,cached_input_tokens:cached!==null&&input!==null&&cached<=input?cached:null};
}
/** One ledger row per provider request. A project run bills its repository; a service role run (task.service_role_id,
 * no repository) bills the role, so its usage never lands on a project. */
export async function beginModelRequest(store: Store, task: Row, requestId: string, model: {id:string;model:string;pricing:Pricing|null}, time=new Date().toISOString(), sql: Queryable=store.pg.sql): Promise<string> {
  const id=randomId(),price=model.pricing;
  if(!task.repository_id&&!task.service_role_id)return fail(500,'model_request_owner_missing');
  // The task's origin fills what the task row does not carry, in the same statement (no extra round trip per request).
  const taskId=task.id?String(task.id):null;
  await sql`INSERT INTO model_requests(id,task_id,repository_id,service_role_id,request_id,model_id,model_name,requested_at,
    currency,input_per_million,output_per_million,cache_per_million,conversation_id,role_id,source_message)
    VALUES(${id},${taskId},${task.repository_id??null},${task.service_role_id??null},${requestId},${model.id},${model.model},${new Date(time)},
    ${price?.currency??null},${price?.input_per_million??null},${price?.output_per_million??null},${price?.cache_per_million??null},
    coalesce(${task.conversation_id??null}::text,(SELECT conversation_id FROM task_origins WHERE task_id=${taskId})),${task.active_role??task.role_id??null},
    coalesce(${task.source_message??null}::text,(SELECT source_message FROM task_origins WHERE task_id=${taskId})))`;
  await changedModelRequests(store,[id]);
  return id;
}
/** `served: false` marks a request that failed before the provider returned any output (an error status, or no response
 * at all): providers do not charge for it, so a priced model records cost 0. Otherwise a request without usage keeps an
 * unknown cost, reported separately from known charges. Missing usage is never recorded as a known zero. A task's
 * finished request also gets its row on the task's timeline. */
export async function finishModelRequest(store: Store, id: string, usage: unknown, httpStatus: number | null, state='received', served=true): Promise<void> {
  const row=await readModelRequest(store.pg.sql,id);if(!row||row.finished_at)return;
  const tokens=normalizeUsage(usage),input=tokens.input_tokens,output=tokens.output_tokens,cached=tokens.cached_input_tokens;
  // Cached input is a subset of input tokens. Missing cache data cannot be assumed to be a cache miss.
  const canPrice=row.currency&&input!==null&&output!==null&&(cached!==null||row.input_per_million===row.cache_per_million);
  const cost=canPrice?((input!-(cached??0))*row.input_per_million+(cached??0)*row.cache_per_million+output!*row.output_per_million)/1000000
    :!served&&row.currency&&input===null&&output===null?0:null;
  const finishedAt=new Date();
  const finished=(await store.pg.sql`UPDATE model_requests SET finished_at=${finishedAt},http_status=${httpStatus},state=${state},input_tokens=${input},
    output_tokens=${output},cached_input_tokens=${cached},cost=${cost} WHERE id=${id} AND finished_at IS NULL`).count;
  if(finished)await changedModelRequests(store,[id]);
  if(finished&&row.task_id)await traceModelRequest(store,{id,task_id:String(row.task_id),run_id:row.run_id??null,state,http_status:httpStatus,finished_at:finishedAt.toISOString()});
}
export interface ExternalModelRequest {
  key:string; source:'provider_requests'|'codex_events'|'acp_prompt';model:string;started_at?:string;
  input_tokens:number|null;output_tokens:number|null;cached_input_tokens?:number|null;finished?:boolean;http_status?:number|null;
  reconciles_key?:string;
}
/** One external receipt updates one original ledger row. Cumulative usage callbacks are never separate requests. The
 * receipt that finishes a task's request adds its timeline row once the ledger committed. */
export async function recordExternalModelRequest(store:Store,task:Row,runId:string,value:ExternalModelRequest):Promise<string>{
  const {id,finished}=await store.pg.transaction(async sql=>{
    let row=await one(sql`SELECT * FROM model_requests WHERE external_key=${value.key} FOR UPDATE`);
    if(row&&row.repository_id!==(task.repository_id??null))return fail(409,'model_request_scope_mismatch');
    if(!row&&value.reconciles_key){
      const unresolved=await one(sql`SELECT * FROM model_requests WHERE external_key=${value.reconciles_key} AND accounting_source=${value.source}
        AND input_tokens IS NULL AND output_tokens IS NULL FOR UPDATE`);
      if(unresolved){if(unresolved.repository_id!==(task.repository_id??null))return fail(409,'model_request_scope_mismatch');
        await sql`UPDATE model_requests SET external_key=${value.key} WHERE id=${unresolved.id}`;row=unresolved;}
    }
    if(!row){const taskExists=task.id?(await sql`SELECT 1 FROM tasks WHERE id=${String(task.id)}`).length>0:false;
      const id=await beginModelRequest(store,{...task,id:taskExists?task.id:null},value.key,
        {id:'external:'+value.source,model:value.model,pricing:await externalModelPricing(store,task,value.model)},value.started_at,sql);
      await sql`UPDATE model_requests SET external_key=${value.key},accounting_source=${value.source},run_id=${runId} WHERE id=${id}`;
      row=(await one(sql`SELECT * FROM model_requests WHERE id=${id}`))!;}
    const tokens=normalizeUsage({input_tokens:value.input_tokens,output_tokens:value.output_tokens,input_tokens_details:{cached_tokens:value.cached_input_tokens}}),
      input=tokens.input_tokens,output=tokens.output_tokens,cached=tokens.cached_input_tokens;
    await sql`UPDATE model_requests SET input_tokens=CASE WHEN ${input}::bigint IS NULL THEN input_tokens ELSE greatest(coalesce(input_tokens,0),${input}::bigint) END,
      output_tokens=CASE WHEN ${output}::bigint IS NULL THEN output_tokens ELSE greatest(coalesce(output_tokens,0),${output}::bigint) END,
      cached_input_tokens=CASE WHEN ${cached}::bigint IS NULL THEN cached_input_tokens ELSE greatest(coalesce(cached_input_tokens,0),${cached}::bigint) END,
      finished_at=CASE WHEN ${!!value.finished} THEN coalesce(finished_at,${new Date()}) ELSE finished_at END,http_status=coalesce(${value.http_status??null}::integer,http_status),
      state=CASE WHEN ${input??row.input_tokens??null}::bigint IS NOT NULL AND ${output??row.output_tokens??null}::bigint IS NOT NULL THEN 'external_received' ELSE 'external_usage_unknown' END
      WHERE id=${row.id}`;
    if(row.currency===null){const price=await externalModelPricing(store,task,value.model);if(price)await sql`UPDATE model_requests SET currency=${price.currency},
      input_per_million=${price.input_per_million},output_per_million=${price.output_per_million},cache_per_million=${price.cache_per_million},model_name=${value.model} WHERE id=${row.id}`;}
    // External receipts may be cumulative. Price the monotonic ledger totals, never charge each callback again.
    await sql`UPDATE model_requests SET cost=CASE WHEN currency IS NOT NULL AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND (cached_input_tokens IS NOT NULL OR input_per_million=cache_per_million)
      THEN ((input_tokens-coalesce(cached_input_tokens,0))*input_per_million+coalesce(cached_input_tokens,0)*cache_per_million+output_tokens*output_per_million)/1000000 ELSE NULL END WHERE id=${row.id}`;
    const after=(await one(sql`SELECT task_id,run_id,state,http_status,finished_at FROM model_requests WHERE id=${row.id}`))!;
    await changedModelRequests(store,[row.id]);
    return {id:String(row.id),finished:!row.finished_at&&after.finished_at&&after.task_id?after:null};
  });
  if(finished)await traceModelRequest(store,{id,task_id:String(finished.task_id),run_id:finished.run_id??null,state:String(finished.state),http_status:finished.http_status??null,finished_at:String(finished.finished_at)});
  return id;
}
/** Task and conversation entries consume the same stable receipts; public cumulative snapshots are not invoices. */
export function externalModelRecorder(store:Store,task:Row,runId:string,initialModel:string,instanceId=runId){
  let model=initialModel;const turns=new Map<string,{known:number;keys:Set<string>}>();
  const request=(value:ExternalModelRequest)=>recordExternalModelRequest(store,task,runId,{...value,key:runId+':'+value.key,model:value.model==='external'?model:value.model});
  const event=async(value:{type:string;[key:string]:unknown})=>{
    if(value.type==='session_bound'&&typeof value.configuredModel==='string')model=value.configuredModel;
    if(!['turn','usage'].includes(value.type)||value.type==='usage'&&value.source!=='codex_app_server')return;
    // ACP publishes prompt attempts separately. Only the app-server has per-turn provider usage deltas.
    if(initialModel!=='codex')return;
    // When the container model relay already recorded authoritative gateway rows for this run, do not duplicate them.
    if((await store.pg.sql`SELECT 1 FROM model_requests WHERE run_id=${runId} AND accounting_source NOT IN ('provider_requests','codex_events') LIMIT 1`).length){
      await deleteCodexEventRequests(store,runId);
      return;
    }
    const key='codex:'+instanceId+':'+String(value.threadId??'unbound')+':'+String(value.turnId??'unconfirmed:'+runId),pending=key+':pending',
      turn=turns.get(key)??{known:0,keys:new Set<string>()};turns.set(key,turn);
    if(value.type==='usage'){
      const hash=JSON.stringify(value.thread_total);if(turn.keys.has(hash))return;turn.keys.add(hash);
      turn.known++;const delta=value.delta as any;
      await recordExternalModelRequest(store,task,runId,{key:key+':usage:'+digest(hash),reconciles_key:pending,source:'codex_events',model,input_tokens:delta?.input_tokens??null,output_tokens:delta?.output_tokens??null,cached_input_tokens:delta?.cached_input_tokens??null,finished:true});
    }else if(!turn.known&&['started','start_unconfirmed','ended'].includes(String(value.phase))&&!(await store.pg.sql`SELECT 1 FROM model_requests WHERE accounting_source='codex_events' AND external_key>=${key+':usage:'} AND external_key<${key+':usage:\uffff'} LIMIT 1`).length)
      await recordExternalModelRequest(store,task,runId,{key:pending,source:'codex_events',model,input_tokens:null,output_tokens:null,finished:value.phase!=='started'});
  };
  return {request,event};
}
/**
 * The run time, token usage and costs of a page of tasks, in one read of PostgreSQL: the clock is on `tasks`, the usage
 * and costs are the page's ledger rows (model_request_task).
 */
export async function withTaskMetrics<T extends Row>(store: Store, tasks: T[], now=Date.now()): Promise<(T & {metrics: Json})[]> {
  if (!tasks.length) return [];
  const ids=tasks.map(t=>String(t.id));
  const rows=oldRows(await store.pg.sql`SELECT t.id AS task_id, t.runtime_ms, t.active_since, t.runtime_complete AS complete, u.*,
      (SELECT coalesce(json_agg(json_build_object('currency',c.currency,'amount',c.amount) ORDER BY c.currency), '[]')
         FROM (SELECT currency, sum(cost)::float8 AS amount FROM model_requests WHERE task_id=t.id AND cost IS NOT NULL GROUP BY currency) c) AS costs
    FROM tasks t LEFT JOIN LATERAL (SELECT count(*)::int AS requests, sum(input_tokens)::float8 AS input_tokens, sum(output_tokens)::float8 AS output_tokens,
        sum(cached_input_tokens)::float8 AS cached_input_tokens,
        count(*) FILTER (WHERE input_tokens IS NULL OR output_tokens IS NULL)::int AS usage_missing_requests,
        count(*) FILTER (WHERE cached_input_tokens IS NULL)::int AS cache_missing_requests,
        count(*) FILTER (WHERE cost IS NULL)::int AS unpriced_requests
      FROM model_requests WHERE task_id=t.id) u ON u.requests>0
    WHERE t.id=ANY(${ids}::text[])`) as Row[];
  const clocks=new Map(rows.map(r=>[String(r.task_id),r]));
  const totals=new Map(rows.filter(r=>r.requests!=null).map(r=>[String(r.task_id),r]));
  const costs=new Map(rows.map(r=>[String(r.task_id),JSON.parse(String(r.costs)) as Row[]]));
  return tasks.map(task=>{
    const clock=clocks.get(String(task.id)),total=totals.get(String(task.id)),empty=clock?.complete?0:null;
    const runtime=clock?Number(clock.runtime_ms)+(clock.active_since!==null?Math.max(0,now-clock.active_since):0):null;
    return {...task,metrics:{runtime_ms:runtime,complete:!!clock?.complete,running:clock?.active_since!=null,
      input_tokens:total?total.input_tokens:empty,output_tokens:total?total.output_tokens:empty,cached_input_tokens:total?total.cached_input_tokens:empty,
      cache_hit_rate:total&&!total.usage_missing_requests&&!total.cache_missing_requests&&total.input_tokens>0?total.cached_input_tokens/total.input_tokens:null,
      requests:total?.requests||0,usage_missing_requests:total?.usage_missing_requests||0,cache_missing_requests:total?.cache_missing_requests||0,
      unpriced_requests:total?.unpriced_requests||0,costs:costs.get(String(task.id))||[]}};
  });
}

/** Only visible configured models contribute manual prices; otherwise use an unambiguous official catalog match. */
export async function externalModelPricing(store:Store,task:Row,model:string):Promise<Pricing|null> {
  // A group's model is the one its binding names.
  const bound=!task.repository_id&&task.conversation_id?(await channelGet(store,'SELECT model_id FROM channel_service_bindings WHERE chat_id=? AND model_id IS NOT NULL',task.conversation_id))?.model_id:undefined;
  const sql=store.pg.sql,project=task.repository_id?String(task.repository_id):null;
  const models=project?await sql`SELECT m.id,m.model_name FROM models m WHERE m.repository_id=${project}
      OR m.repository_id IS NULL AND (NOT m.restricted OR EXISTS(SELECT 1 FROM model_projects p WHERE p.model_id=m.id AND p.repository_id=${project}))`
    :await sql`SELECT m.id,m.model_name FROM models m WHERE m.id IN (SELECT r.model_id FROM service_roles r WHERE r.id=${String(task.service_role_id??'')})
      OR m.id=${bound?String(bound):null}`;
  const matching=models.filter(row=>normalizeModelName(row.model_name)===normalizeModelName(model));
  if(!matching.length)return catalogPricing(store,{api_url:'',model_name:model});
  const prices=matching.map(row=>pricingFor(store,row.id)).filter((price):price is Pricing=>!!price);
  return new Set(prices.map(price=>JSON.stringify(price))).size===1?prices[0]!:null;
}
