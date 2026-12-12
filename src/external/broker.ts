import { type Store } from '../storage/database.js';
import { GitHub, missingPermissions } from '../github/client.js';
import { storeGithubGateway } from '../github/gateway.js';
import { Redactor } from '../agent/common.js';
import { digest, fail, fields, randomId, text, type Json } from '../core/security.js';
import { authenticate, tokenAudience } from './identity.js';
import { assertPermissionCeiling, clientPermissions, tokenPermissions } from './permissions.js';
import { type JWTVerifyGetKey } from 'jose';
import { oldShape } from '../db/old-sql.js';
import { readRepository } from '../tasks/repo/reads.js';
import type { Row } from '../storage/database.js';

// A client's row in its old SQLite shape (ISO times), as the identity and permission helpers read it.
const clientRow=async(store:Store,id:string)=>(oldShape(await store.pg.sql`SELECT * FROM external_clients WHERE id=${id}`) as Row[])[0];

export class TokenBroker {
  constructor(readonly store:Store,readonly githubUrl?:string,readonly oidcKeys?:JWTVerifyGetKey){}
  async issue(body:Json,authorization:string):Promise<Json>{
    fields(body,['client_id','request_id']);const id=text(body.client_id),request=text(body.request_id,128);
    if(!/^[a-zA-Z0-9_-]{16,128}$/.test(request))fail(400,'invalid_request_id');
    const client=await clientRow(this.store,id),audience=client?.auth_type==='private_key_jwt'?tokenAudience(this.store):undefined,
      identity=await authenticate(this.store,client,authorization,this.oidcKeys,request,audience);
    const repo=(await readRepository(this.store,String(client!.repository_id)))!;
    const [account]=await this.store.pg.sql`SELECT type FROM accounts WHERE id=${repo.account_id}`;
    if(account?.type!=='github_app')fail(409,'github_app_required');
    // Exactly the client's permissions; changing them bumps the version, so an exchange in flight fails the guard below.
    const permissions=tokenPermissions(clientPermissions(client!));
    const guard=async()=>{
      if(!(await this.store.pg.sql`SELECT 1 FROM external_clients c JOIN policies p ON p.repository_id=c.repository_id
        WHERE c.id=${id} AND c.enabled=1 AND c.version=${Number(client!.version)} AND p.enabled=1`).length)fail(403,'external_grant_disabled');
      await assertPermissionCeiling(this.store,repo.id,permissions);
      const [current]=await this.store.pg.sql`SELECT account_id FROM repositories WHERE id=${repo.id}`;
      if(current?.account_id!==repo.account_id)fail(403,'external_account_changed');
      if(audience!==undefined&&tokenAudience(this.store)!==audience)fail(403,'external_audience_changed');
    };
    await guard();const grant=randomId();
    try{
      await this.store.pg.transaction(async sql=>{
        // The client's row orders its exchanges, so two at once count each other against the hourly quota.
        await sql`SELECT 1 FROM external_clients WHERE id=${id} FOR UPDATE`;
        if((await sql`SELECT 1 FROM external_grants WHERE client_id=${id} AND request_id=${request}`).length
          ||identity&&(await sql`SELECT 1 FROM external_grants WHERE identity=${identity}`).length)fail(409,'identity_already_exchanged');
        const [quota]=await sql`SELECT count(*)::int AS n FROM external_grants WHERE client_id=${id} AND created_at>${Date.now()-3600000}`;
        if(Number(quota!.n)>=20)fail(429,'external_rate_limited');
        await sql`INSERT INTO external_grants (id,client_id,request_id,identity,created_at,state) VALUES (${grant},${id},${request},${identity??null},${Date.now()},'issuing')`;
      });
    }catch(error){
      // Another exchange of the same request or identity committed first.
      if((error as {code?:string})?.code==='23505')fail(409,'identity_already_exchanged');
      throw error;
    }
    const github=new GitHub(this.store,repo,new Redactor(),guard,this.githubUrl);
    try{
      if(!Number.isSafeInteger(Number(repo.id)))fail(400,'repository_id_out_of_range');
      await github.connect(false,permissions);await guard();
      const expires=Date.parse(github.expiresAt);
      if(!Number.isFinite(expires)||expires<=Date.now()||expires>Date.now()+65*60000)throw new Error('invalid_expiry');
      await this.store.pg.sql`UPDATE external_grants SET state='issued',token_hash=${digest(github.token)},expires_at=${new Date(expires)} WHERE id=${grant}`;
      // What GitHub actually granted, as the access token response lists it.
      return {grant_id:grant,token:github.token,token_type:'Bearer',expires_at:github.expiresAt,repository_id:repo.id,permissions:github.permissions};
    }catch{
      // The GitHub request may already have minted a token. Consume this identity even after an unknown result.
      if(github.token){try{await storeGithubGateway(this.store).revokeToken(this.githubUrl||'https://api.github.com',github.token,{by:'external_broker',bucket:github.bucket});}catch{}}
      await this.store.pg.sql`UPDATE external_grants SET state='failed' WHERE id=${grant}`;
      // connect refuses before minting when the installation lacks a requested permission: name them instead of a bare 502.
      const missing=github.installationPermissions&&!github.token?missingPermissions(github.installationPermissions,permissions):[];
      if(missing.length)fail(409,'external_permissions_insufficient','permissions',{missing});
      return fail(502,'external_token_unavailable');
    }
  }
  async revoke(body:Json):Promise<Json>{
    fields(body,['grant_id','token']);const id=text(body.grant_id),token=text(body.token,16384);
    const [row]=await this.store.pg.sql`SELECT g.state FROM external_grants g JOIN external_clients c ON c.id=g.client_id WHERE g.id=${id} AND g.token_hash=${digest(token)}`;
    if(!row)fail(401,'external_unauthorized');if(row!.state==='revoked')return {ok:true};
    let revoked:boolean;try{revoked=await storeGithubGateway(this.store).revokeToken(this.githubUrl||'https://api.github.com',token,{by:'external_broker'});}catch{return fail(502,'external_revoke_unavailable');}
    if(!revoked)fail(502,'external_revoke_unavailable');
    await this.store.pg.sql`UPDATE external_grants SET state='revoked' WHERE id=${id}`;return {ok:true};
  }
}
