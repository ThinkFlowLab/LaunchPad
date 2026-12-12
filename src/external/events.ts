import { type Store, type Row } from '../storage/database.js';
import { deliveryBody, DeliveryBodyError, transientBodyError } from '../storage/webhook-bodies.js';
import { digest, fail, type Json } from '../core/security.js';
import { oldShape } from '../db/old-sql.js';

export class EventPoller {
  private pending=new Map<string,Promise<void>>();
  constructor(readonly store:Store){}
  private async grant(authorization:string){
    const token=/^Bearer ([^\s]{1,16384})$/i.exec(authorization)?.[1];
    if(!token)return fail(401,'external_unauthorized');
    const grants=await this.store.pg.sql`SELECT g.client_id,g.expires_at,c.repository_id FROM external_grants g
      JOIN external_clients c ON c.id=g.client_id JOIN policies p ON p.repository_id=c.repository_id
      WHERE g.token_hash=${digest(token)} AND g.state='issued' AND c.enabled=1 AND p.enabled=1`;
    const grant=grants.find(row=>row.expires_at instanceof Date&&row.expires_at.getTime()>Date.now());
    if(!grant||grants.some(row=>row.client_id!==grant.client_id))return fail(401,'external_unauthorized');
    return { client_id:String(grant.client_id), repository_id:String(grant.repository_id) };
  }
  async poll(authorization:string,write:(value:Json)=>Promise<void>):Promise<void>{
    const client=(await this.grant(authorization)).client_id,previous=this.pending.get(client);
    let release!:()=>void;const done=new Promise<void>(resolve=>{release=resolve;});this.pending.set(client,done);
    try{
      // Serialize requests across all tokens of this client until the response finishes.
      await previous;
      const sql=this.store.pg.sql,grant=await this.grant(authorization),cutoff=new Date(Date.now()-86400000);
      await sql`DELETE FROM external_events WHERE received_at<=${cutoff}`;
      const [saved]=await sql`SELECT last_sequence FROM external_event_cursors WHERE client_id=${client}`,cursor=Number(saved?.last_sequence||0);
      const rows=oldShape(await sql`SELECT e.sequence,d.* FROM external_events e JOIN deliveries d ON d.id=e.source_id
        WHERE e.repository_id=${grant.repository_id} AND e.sequence>${cursor} AND e.received_at>${cutoff} ORDER BY e.sequence LIMIT 100`) as Row[];
      const events=rows.map(row=>{
        // A body whose file is gone or damaged is reported on its own event (payload null, payload_unavailable) instead of
        // failing the whole poll; action and number then come from the row's summary. A read that failed for want of
        // descriptors fails the poll, so the cursor stays and the next poll returns the event whole.
        let payload:Json|null=null,unavailable:string|null=null;
        try{payload=JSON.parse(deliveryBody(this.store,row).toString('utf8')) as Json;}
        catch(error){if(!(error instanceof DeliveryBodyError)||transientBodyError(error))throw error;unavailable=error.code;}
        const fields=(payload??JSON.parse(row.payload_summary||'{}')) as Json,object=fields[row.event==='issues'?'issue':'pull_request'] as Json|undefined;
        return {id:row.id,event:row.event,delivery_id:row.delivery_id,action:fields.action||'',repository_id:row.repository_id,
          object_number:object?.number??fields.number??null,received_at:row.received_at,payload,...(unavailable?{payload_unavailable:unavailable}:{})};
      });
      // The HTTP writer resolves only on finish; a close/error must leave the cursor untouched.
      await write({events});
      const last=rows.at(-1)?.sequence;
      if(last!==undefined)await sql`INSERT INTO external_event_cursors (client_id,last_sequence) VALUES (${client},${Number(last)})
        ON CONFLICT (client_id) DO UPDATE SET last_sequence=greatest(external_event_cursors.last_sequence,excluded.last_sequence)`;
    }finally{release();if(this.pending.get(client)===done)this.pending.delete(client);}
  }
}
