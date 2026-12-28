import { createHmac } from 'node:crypto';
import { type Store, type Row } from '../storage/database.js';
import { deliveryBody, DeliveryBodyError, transientBodyError } from '../storage/webhook-bodies.js';
import { randomId, HttpError, type Json } from '../core/security.js';
import { redactEgress } from '../core/redaction.js';
import { oldShape } from '../db/old-sql.js';
import { readDelivery } from '../storage/repo/event-intake.js';
import { sendWebhook } from './target.js';

// Forwards of accepted deliveries to external subscribers, in PostgreSQL (design/postgresql W5). One delivery per
// subscription is in flight at a time, oldest first; a row is claimed ('sending') before its request goes out.

/** Pure filter predicate shared between Phase A webhook admission and Phase B external forwarding. */
export function matchesExternalSubscriptionFilter(rawFilters: unknown, event: string, payload: Json): boolean {
  let filter: { events?: unknown; actions?: unknown; exclude_drafts?: unknown } | null = null;
  if (rawFilters && typeof rawFilters === 'object' && !Array.isArray(rawFilters)) {
    filter = rawFilters as { events?: unknown; actions?: unknown; exclude_drafts?: unknown };
  } else if (typeof rawFilters === 'string' && rawFilters.trim()) {
    try {
      const parsed = JSON.parse(rawFilters);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) filter = parsed;
    } catch {
      return false;
    }
  }
  if (!filter || !Array.isArray(filter.events) || !filter.events.includes(event)) return false;
  const actions = Array.isArray(filter.actions) ? filter.actions : [];
  if (actions.length && !actions.includes(String(payload.action || ''))) return false;
  const pull = payload.pull_request as Json | undefined;
  if (filter.exclude_drafts && event === 'pull_request' && pull?.draft === true) return false;
  return true;
}

/** Queues a delivery for every enabled subscription of the repository whose filters it passes, in the caller's transaction. */
export async function enqueueForwards(store:Store,repositoryId:string,event:string,payload:Json,sourceId:string):Promise<number>{
  const sql=store.pg.sql;
  if(!(await sql`SELECT 1 FROM policies WHERE repository_id=${repositoryId} AND enabled=1`).length)return 0;
  let count=0;
  for(const sub of await sql`SELECT s.* FROM external_subscriptions s JOIN external_clients c ON c.id=s.client_id
    WHERE s.repository_id=${repositoryId} AND s.enabled=1 AND c.enabled=1 ORDER BY s.created_at,s.id`){
    if(!matchesExternalSubscriptionFilter(sub.filters,event,payload))continue;
    count+=(await sql`INSERT INTO external_deliveries (id,subscription_id,repository_id,source_id,version,created_at)
      VALUES (${randomId()},${sub.id},${repositoryId},${sourceId},${sub.version},now()) ON CONFLICT DO NOTHING`).count;
  }
  if(count>0)await store.notifications.notify('external_forward');
  return count;
}
export class Forwarder{
  private timer?:ReturnType<typeof setInterval>;private retryTimer?:ReturnType<typeof setTimeout>;private unlisten?:()=>Promise<void>;
  private active=new Map<string,Promise<void>>();private closing=false;
  private recovered:Promise<unknown>=Promise.resolve();private ticking:Promise<void>|null=null;
  constructor(readonly store:Store,readonly privateHosts:string[]=[],readonly sender=sendWebhook){}
  start(){
    // A forward left 'sending' by a stopped process is sent again.
    this.recovered=this.store.pg.sql`UPDATE external_deliveries SET state='retry',next_at=0 WHERE state='sending'`
      .catch(error=>console.error('[forward] recovery failed:',error));
    void this.store.notifications.listen('external_forward',()=>void this.tick(),()=>void this.tick())
      .then(unlisten=>{if(this.closing)void unlisten().catch(()=>{});else this.unlisten=unlisten;})
      .catch(()=>{});
    this.timer=setInterval(()=>void this.tick(),5000);this.timer.unref?.();void this.tick();
  }
  /** Starts the oldest due forward of each subscription that has none in flight; one tick at a time. */
  tick():Promise<void>{
    if(this.closing)return Promise.resolve();
    return this.store.pg.outside(()=>(this.ticking??=(async()=>{
      await this.recovered;
      const rows=oldShape(await this.store.pg.sql`SELECT * FROM (SELECT DISTINCT ON (subscription_id) * FROM external_deliveries
        WHERE state IN ('pending','retry') AND next_at<=${Date.now()} ORDER BY subscription_id,created_at,id) d ORDER BY created_at,id LIMIT 100`) as Row[];
      for(const row of rows){
        if(this.closing||this.active.has(row.subscription_id))continue;
        // A delivery the forwarder itself could not handle fails with a fixed code; the cause goes to the control plane's log.
        const work=this.deliver(row).catch(async error=>{console.error(`[forward] delivery ${row.id} of subscription ${row.subscription_id} failed internally:`,error);
          await this.store.pg.sql`UPDATE external_deliveries SET state='failed',error='forward_internal_failure' WHERE id=${row.id}`.catch(()=>{});})
          .finally(()=>this.active.delete(row.subscription_id));
        this.active.set(row.subscription_id,work);
      }
    })().catch(error=>console.error('[forward] tick failed:',error)).finally(()=>{this.ticking=null;})));
  }
  async close(){this.closing=true;if(this.timer)clearInterval(this.timer);if(this.retryTimer)clearTimeout(this.retryTimer);const unlisten=this.unlisten;this.unlisten=undefined;if(unlisten)void unlisten().catch(()=>{});await this.ticking;await Promise.allSettled(this.active.values());}
  async deliver(row:Row){
    const sql=this.store.pg.sql;
    const [sub]=await sql`SELECT s.* FROM external_subscriptions s JOIN external_clients c ON c.id=s.client_id JOIN policies p ON p.repository_id=s.repository_id
      WHERE s.id=${row.subscription_id} AND s.enabled=1 AND c.enabled=1 AND p.enabled=1`;
    if(!sub||sub.version!==Number(row.version)){await sql`UPDATE external_deliveries SET state='cancelled',error='subscription_changed' WHERE id=${row.id} AND state IN ('pending','retry')`;return;}
    const found=await readDelivery(sql,String(row.source_id)),source=found&&found.status==='accepted'&&!Number(found.duplicate)?found:undefined;
    // The body is read before the delivery is claimed: one whose file is gone or damaged is as unavailable as a missing
    // row; one that could not be read for want of descriptors stays unclaimed and is tried again on a later tick.
    let received:Buffer|null=null;if(source){try{received=deliveryBody(this.store,source);}catch(error){if(transientBodyError(error))return;if(!(error instanceof DeliveryBodyError))throw error;}}
    if(!source||!received){await sql`UPDATE external_deliveries SET state='failed',error='source_unavailable' WHERE id=${row.id} AND state IN ('pending','retry')`;return;}
    const claimed=await sql`UPDATE external_deliveries SET state='sending',attempts=attempts+1 WHERE id=${row.id} AND state IN ('pending','retry')`;if(!claimed.count)return;
    // The subscriber receives the accepted body, which is the same body the console shows: a credential-named field is
    // replaced before it leaves the server, exactly as the console exit does, and no other field is touched (#238, #357).
    const payload={version:1,id:row.id,subscription_id:sub.id,client_id:sub.client_id,repository_id:row.repository_id,event:source.event,
      delivery_id:source.delivery_id,received_at:source.received_at,payload:redactEgress(JSON.parse(received.toString('utf8')))};
    const body=Buffer.from(JSON.stringify(payload)),secret=String(this.store.secrets.open(String(sub.secret),'external-subscription:'+sub.id).value),signature='sha256='+createHmac('sha256',secret).update(body).digest('hex');
    let status=0,error:string|null=null,blocked=false;
    try{status=await this.sender(String(sub.url),body,{'Content-Type':'application/json','X-Bot-Delivery':String(row.id),'X-Bot-Event':String(source.event),'X-Bot-Signature-256':signature},this.privateHosts);}catch(cause){blocked=cause instanceof HttpError;error=blocked?(cause as HttpError).code:'forward_unavailable';}
    const attempts=Number(row.attempts)+1,success=status>=200&&status<300,retry=!success&&!blocked&&attempts<5&&(status===0||status===408||status===429||status>=500);
    const retryDelay=Math.min(300000,1000*2**attempts);
    await sql`UPDATE external_deliveries SET state=${success?'succeeded':retry?'retry':'failed'},next_at=${Date.now()+retryDelay},
      http_status=${status||null},error=${success?null:error||'receiver_http_'+status} WHERE id=${row.id}`;
    if(retry&&!this.closing&&this.timer&&retryDelay<5000){
      if(this.retryTimer)clearTimeout(this.retryTimer);
      this.retryTimer=setTimeout(()=>{this.retryTimer=undefined;void this.tick();},retryDelay);
      this.retryTimer.unref?.();
    }
  }
}
