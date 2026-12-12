import { type Store, type Row } from '../storage/database.js';
import { type Actor, pgScope, repository, superAdmin } from '../app/auth.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { TokenBroker } from './broker.js';
import { Forwarder } from './forward.js';
import { targetUrl } from './target.js';
import { trustConfig, publicKey, fingerprint, tokenAudience, audienceSource, audienceUrl } from './identity.js';
import { type JWTVerifyGetKey } from 'jose';
import { EventPoller } from './events.js';
import { authorize } from '../identity/authorization.js';
import { oldShape } from '../db/old-sql.js';
import { assertPermissionCeiling, ceilingBlocks, clientPermissions, defaultExternalPermissions, externalPermissions, installationGrants, installationMissing } from './permissions.js';
import { projectCeilings } from '../projects/ceiling.js';

// permissions lists the resources the client's token gets (absent ones are none). installation_missing says which of them the
// App installation lacked when last read (null: not read yet), ceiling_blocked that Contents write waits for the develop ceiling.
async function clientViews(store:Store,rows:Row[]){const ids=rows.map(row=>String(row.repository_id)),[grants,ceilings]=await Promise.all([installationGrants(store,ids),projectCeilings(store,ids)]);
  return rows.map(row=>{const permissions=clientPermissions(row);
    return {id:row.id,repository_id:row.repository_id,name:row.name,auth_type:row.auth_type,trust:JSON.parse(row.trust),enabled:!!row.enabled,version:row.version,created_at:row.created_at,
      public_key:row.public_key||null,key_configured:!!row.public_key,key_fingerprint:fingerprint(row.public_key),permissions,
      installation_missing:installationMissing(grants.get(String(row.repository_id)),permissions),ceiling_blocked:ceilingBlocks(ceilings.get(String(row.repository_id))!,permissions)};});}
const clientView=async(store:Store,row:Row)=>(await clientViews(store,[row]))[0]!;
function subView(row:Row){return {id:row.id,client_id:row.client_id,repository_id:row.repository_id,name:row.name,url:row.url,filters:JSON.parse(row.filters),enabled:!!row.enabled,version:row.version,created_at:row.created_at,secret_configured:true};}
function filters(value:unknown):Json{
  if(!value||typeof value!=='object'||Array.isArray(value))return fail(400,'invalid_event_filters');const v=value as Json;fields(v,['events','actions','exclude_drafts']);
  for(const key of ['events','actions'])if(!Array.isArray(v[key])||(v[key] as unknown[]).length>30||(v[key] as unknown[]).some(x=>typeof x!=='string'||!/^[a-z_]{1,64}$/.test(x)))fail(400,'invalid_event_filters');
  if(!(v.events as unknown[]).length||typeof v.exclude_drafts!=='boolean')fail(400,'invalid_event_filters');return v;
}
export interface ExternalOptions{githubUrl?:string;privateHosts?:string[];oidcKeys?:JWTVerifyGetKey;}
export class ExternalService{
  readonly broker:TokenBroker;readonly forwarder:Forwarder;readonly events:EventPoller;
  constructor(readonly store:Store,readonly options:ExternalOptions={}){this.broker=new TokenBroker(store,options.githubUrl,options.oidcKeys);this.forwarder=new Forwarder(store,options.privateHosts);this.events=new EventPoller(store);}
  async row(user:Actor,table:'external_clients'|'external_subscriptions',id:string,repo?:string|null):Promise<Row>{
    const sql=this.store.pg.sql,[row]=oldShape(await sql`SELECT * FROM ${sql(table)} WHERE id=${id} AND ${pgScope(sql,user,'repository_id')}`) as Row[];
    if(!row||repo&&row.repository_id!==repo)return fail(404,'external_resource_not_found');return row;
  }
  configure(user:Actor,repositoryId:string):void{
    repository(this.store,user,repositoryId);
    // Legacy resource URLs do not carry a project for the HTTP write guard. Check the stored resource's project
    // here as well: visibility through tasks.read never grants permission to alter a client's authentication.
    if(user.context)authorize(user.context,'config.write',{project_id:repositoryId});
  }
  async publicApi(path:string,body:Json,authorization:string):Promise<Json>{
    if(path==='/external/token')return this.broker.issue(body,authorization);
    if(path==='/external/revoke')return this.broker.revoke(body);
    return fail(404,'not_found');
  }
  async api(user:Actor,method:string,url:URL,body:Json):Promise<Json|undefined>{
    const project=/^\/api\/repositories\/([1-9]\d*)\/external(\/.*)$/.exec(url.pathname);
    const path=project?'/api/external'+project[2]:url.pathname;if(!path.startsWith('/api/external/'))return undefined;
    const repo=project?.[1]||url.searchParams.get('repository_id');if(repo)repository(this.store,user,repo);
    if(project&&url.searchParams.has('repository_id')&&url.searchParams.get('repository_id')!==repo)fail(400,'external_repository_mismatch');
    if(path==='/api/external/settings'){
      if(project)fail(404,'not_found');
      if(method==='GET')return {settings:{token_audience:tokenAudience(this.store)||null,token_audience_source:audienceSource(this.store)}};
      if(method==='PUT'){
        superAdmin(user);fields(body,['token_audience']);const value=audienceUrl(body.token_audience);
        await this.store.pg.transaction(async()=>{await this.store.settings.set('external_token_audience',value,user.id);
          this.store.audit(user.id,'external.audience.updated','external_token_audience');});
        return {settings:{token_audience:value,token_audience_source:'setting'}};
      }
      return fail(405,'method_not_allowed');
    }
    // The tables are PostgreSQL's (design/postgresql W5); each change is audited once it committed.
    const sql=this.store.pg.sql,visible=(column:string)=>sql`${pgScope(sql,user,column)} ${repo?sql`AND ${sql(column)}=${repo}`:sql``}`;
    const rows=async(query:Promise<readonly Record<string,unknown>[]>)=>oldShape(await query) as Row[];
    if(method==='GET'){
      if(path==='/api/external/clients')return {clients:await clientViews(this.store,await rows(sql`SELECT * FROM external_clients WHERE ${visible('repository_id')} ORDER BY created_at,id`))};
      if(path==='/api/external/subscriptions')return {subscriptions:(await rows(sql`SELECT * FROM external_subscriptions WHERE ${visible('repository_id')} ORDER BY created_at,id`)).map(subView)};
      if(path==='/api/external/deliveries')return {deliveries:await rows(sql`SELECT id,subscription_id,repository_id,source_id,state,attempts,http_status,error,created_at FROM external_deliveries
        WHERE ${visible('repository_id')} ORDER BY created_at DESC,id DESC LIMIT 100`)};
      if(path==='/api/external/grants')return {grants:await rows(sql`SELECT g.id,g.client_id,c.repository_id,g.state,g.created_at,g.expires_at FROM external_grants g
        JOIN external_clients c ON c.id=g.client_id WHERE ${visible('c.repository_id')} ORDER BY g.created_at DESC,g.id DESC LIMIT 100`)};
    }
    if(path==='/api/external/clients'&&method==='POST'){
      fields(body,['name','repository_id','auth_type','trust','public_key','permissions']);
      if(repo&&body.repository_id!==undefined&&body.repository_id!==repo)fail(400,'external_repository_mismatch');
      const target=repo||text(body.repository_id);this.configure(user,target);
      if(!(await sql`SELECT 1 FROM repositories r JOIN accounts a ON a.id=r.account_id WHERE r.id=${target} AND a.type='github_app'`).length)fail(409,'github_app_required');
      const type=text(body.auth_type);if(!['private_key_jwt','github_actions_oidc'].includes(type))fail(400,'invalid_auth_type');
      if(type==='github_actions_oidc'&&body.public_key!==undefined||type==='private_key_jwt'&&body.trust!==undefined)fail(400,'invalid_client_config');
      const trust=type==='github_actions_oidc'?trustConfig(body.trust):{},id=randomId(),key=type==='private_key_jwt'?publicKey(body.public_key):null;
      const permissions=body.permissions===undefined?defaultExternalPermissions:externalPermissions(body.permissions);await assertPermissionCeiling(this.store,target,permissions);
      await sql`INSERT INTO external_clients (id,repository_id,name,auth_type,trust,created_at,public_key,permissions)
        VALUES (${id},${target},${text(body.name)},${type},${JSON.stringify(trust)},now(),${key},${JSON.stringify(permissions)})`;
      this.store.auditCommitted(user.id,'external.client.created',id,target);
      return {client:await clientView(this.store,await this.row(user,'external_clients',id))};
    }
    const client=/^\/api\/external\/clients\/([a-f0-9]{48})$/.exec(path);
    if(client){const row=await this.row(user,'external_clients',client[1]!,repo);if(method==='GET')return {client:await clientView(this.store,row)};
      if(method==='PATCH'){
        this.configure(user,row.repository_id);
        fields(body,['enabled','public_key','permissions']);if(body.enabled!==undefined&&typeof body.enabled!=='boolean')fail(400,'invalid_client_update');
        if(body.public_key!==undefined&&row.auth_type!=='private_key_jwt')fail(400,'client_uses_oidc');const key=body.public_key===undefined?row.public_key:publicKey(body.public_key);
        // New permissions replace the old ones whole. The version bump makes an exchange in flight fail its guard; tokens
        // issued before keep their permissions until revoked or expired.
        const permissions=body.permissions===undefined?row.permissions:JSON.stringify(externalPermissions(body.permissions));
        if(body.permissions!==undefined)await assertPermissionCeiling(this.store,row.repository_id,JSON.parse(permissions));
        await this.store.pg.transaction(async sql=>{
          await sql`UPDATE external_clients SET enabled=${body.enabled===undefined?Number(row.enabled):Number(body.enabled)},public_key=${key??null},permissions=${permissions},
            secret_hash=NULL,version=version+1 WHERE id=${row.id}`;
          // Forwards do not use the token, so only a change to the client's state or key cancels the pending ones.
          if(body.enabled!==undefined||body.public_key!==undefined)await sql`UPDATE external_deliveries SET state='cancelled',error='client_changed'
            WHERE state IN ('pending','retry') AND subscription_id IN (SELECT id FROM external_subscriptions WHERE client_id=${row.id})`;
        });
        this.store.auditCommitted(user.id,'external.client.updated',row.id,row.repository_id);return {client:await clientView(this.store,await this.row(user,'external_clients',row.id))};
      }
      // Deleting a client takes its grants, subscriptions, event cursor and forwards with it (their foreign keys cascade);
      // the project stays. Delivery rows reference their subscription, so the forwarding history of its subscriptions goes too.
      if(method==='DELETE'){
        this.configure(user,row.repository_id);
        fields(body,['confirm']);if(body.confirm!==true)fail(400,'confirmation_required');
        await sql`DELETE FROM external_clients WHERE id=${row.id}`;
        this.store.auditCommitted(user.id,'external.client.deleted',row.id,row.repository_id);return {deleted:true,id:row.id};
      }
    }
    if(path==='/api/external/subscriptions'&&method==='POST'){
      fields(body,['client_id','name','url','filters']);const client=await this.row(user,'external_clients',text(body.client_id),repo);this.configure(user,client.repository_id);
      const url=targetUrl(body.url,this.options.privateHosts||[]).href,filter=filters(body.filters),id=randomId(),secret=randomId();
      await sql`INSERT INTO external_subscriptions (id,client_id,repository_id,name,url,secret,filters,created_at)
        VALUES (${id},${client.id},${client.repository_id},${text(body.name)},${url},${this.store.secrets.seal({value:secret},'external-subscription:'+id)},${JSON.stringify(filter)},now())`;
      this.store.auditCommitted(user.id,'external.subscription.created',id,client.repository_id);
      return {subscription:subView(await this.row(user,'external_subscriptions',id)),signing_secret:secret};
    }
    const subscription=/^\/api\/external\/subscriptions\/([a-f0-9]{48})$/.exec(path);
    if(subscription){const row=await this.row(user,'external_subscriptions',subscription[1]!,repo);if(method==='GET')return {subscription:subView(row)};
      if(method==='PATCH'){
        this.configure(user,row.repository_id);
        fields(body,['name','enabled','url','filters','rotate_secret']);if(body.enabled!==undefined&&typeof body.enabled!=='boolean'||body.rotate_secret!==undefined&&body.rotate_secret!==true)fail(400,'invalid_subscription_update');
        const url=body.url===undefined?row.url:targetUrl(body.url,this.options.privateHosts||[]).href,filter=body.filters===undefined?row.filters:JSON.stringify(filters(body.filters)),secret=body.rotate_secret?randomId():null;
        await this.store.pg.transaction(async sql=>{
          await sql`UPDATE external_subscriptions SET name=${body.name===undefined?row.name:text(body.name)},url=${url},filters=${filter},
            enabled=${body.enabled===undefined?Number(row.enabled):Number(body.enabled)},secret=${secret?this.store.secrets.seal({value:secret},'external-subscription:'+row.id):row.secret},
            version=version+1 WHERE id=${row.id}`;
          await sql`UPDATE external_deliveries SET state='cancelled',error='subscription_changed' WHERE subscription_id=${row.id} AND state IN ('pending','retry')`;
        });
        this.store.auditCommitted(user.id,'external.subscription.updated',row.id,row.repository_id);
        return {subscription:subView(await this.row(user,'external_subscriptions',row.id)),...(secret?{signing_secret:secret}:{})};
      }
    }
    const retry=/^\/api\/external\/deliveries\/([a-f0-9]{48})\/retry$/.exec(path);
    if(retry&&method==='POST'){
      fields(body,[]);const [row]=await rows(sql`SELECT * FROM external_deliveries WHERE id=${retry[1]!} AND ${visible('repository_id')}`);if(!row)fail(404,'external_resource_not_found');
      this.configure(user,row!.repository_id);
      if(row!.state!=='failed')fail(409,'forward_not_retryable');
      await sql`UPDATE external_deliveries SET state='retry',attempts=0,next_at=0,error=NULL WHERE id=${row!.id}`;
      this.store.auditCommitted(user.id,'external.delivery.retry',row!.id,row!.repository_id);return {ok:true};
    }
    return fail(404,'not_found');
  }
}
