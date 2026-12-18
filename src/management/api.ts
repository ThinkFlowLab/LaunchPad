import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ActorContext } from '../identity/authorization.js';
import { assertCurrent } from '../identity/authorization.js';
import { fail, fields, HttpError, randomId, type Json } from '../core/security.js';
import { ManagementService } from './service.js';
import { ManagementAgent } from './agent.js';
import { createResource, deleteResource, readResourceBytes } from './resources.js';
import { retiredApi } from '../app/retired.js';
import { readManagerPrompt } from '../dispatch/settings.js';
import { managerView } from '../dispatch/api.js';

export class ManagementApi {
  readonly agent:ManagementAgent;
  constructor(readonly service:ManagementService){this.agent=new ManagementAgent(service.store,service);}
  async api(actor:ActorContext,method:string,url:URL,input:Json):Promise<Json|undefined>{
    const path=url.pathname;if(!path.startsWith('/api/management/'))return;
    if(path==='/api/management/query'&&method==='POST')return this.service.query(actor,input);
    if(path==='/api/management/commands'&&method==='POST'){
      const receipt=await this.service.submit(actor,input),result=receipt.result as {error?: string; field?: string; detail?: Json}|null;
      if(receipt.state==='failed'&&result?.error==='management_revision_conflict')fail(409,result.error,result.field,result.detail);
      return receipt;
    }
    const command=/^\/api\/management\/commands\/([a-f0-9]+)(?:\/(resume))?$/.exec(path);
    if(command){
      if(method==='GET'&&!command[2])return this.service.read(actor,command[1]!);
      if(method==='POST'&&command[2]==='resume'){fields(input,[]);return this.service.resume(actor,command[1]!);}
    }
    if(path==='/api/management/conversations'){
      if(method==='GET')return await this.agent.list(actor);
      if(method==='POST')return await this.agent.create(actor,input);
    }
    const conversation=/^\/api\/management\/conversations\/([a-f0-9]+)(?:\/(messages|events)(?:\/([a-f0-9]+)\/(stop))?)?$/.exec(path);
    if(conversation){
      const id=conversation[1]!;
      if(method==='GET'){
        const afterRaw=url.searchParams.get('after');
        const beforeRaw=url.searchParams.get('before');
        const beforeRowidRaw=url.searchParams.get('before_rowid');
        const limitRaw=url.searchParams.get('limit');
        if(beforeRaw!==null&&beforeRowidRaw!==null)fail(400,'invalid_pagination');
        const cursorBeforeRaw=beforeRaw??beforeRowidRaw;
        const parseNonNegInt=(raw:string|null):number|undefined=>{
          if(raw===null)return undefined;
          if(!/^\d+$/.test(raw))fail(400,'invalid_pagination');
          const value=Number(raw);
          if(!Number.isSafeInteger(value))fail(400,'invalid_pagination');
          return value;
        };
        if(cursorBeforeRaw!==null||limitRaw!==null){
          if(afterRaw!==null)fail(400,'invalid_pagination');
          return await this.agent.historyPage(actor,id,{before:parseNonNegInt(cursorBeforeRaw),limit:parseNonNegInt(limitRaw)});
        }
        return await this.agent.history(actor,id,parseNonNegInt(afterRaw)??0);
      }
      if(method==='DELETE'&&!conversation[2])return await this.agent.remove(actor,id);
      if(method==='POST'&&conversation[2]==='messages'){
        if(conversation[4]==='stop'){fields(input,[]);return await this.agent.stop(actor,id,conversation[3]!);}
        return await this.agent.send(actor,id,input,{origin:'web'});
      }
    }
    // Start requests (#933, #1133), for super administrators to decide.
    if(path==='/api/management/onboarding-requests'&&method==='GET')return this.agent.onboarding.apply.requests.list(actor,url.searchParams.get('state'));
    const request=/^\/api\/management\/onboarding-requests\/([a-f0-9]+)(?:\/(approve|reject))?$/.exec(path);
    if(request){
      if(method==='GET'&&!request[2])return this.agent.onboarding.apply.requests.read(actor,request[1]!);
      if(method==='POST'&&request[2]==='approve')return this.agent.onboarding.apply.requests.approve(actor,request[1]!,input);
      if(method==='POST'&&request[2]==='reject')return this.agent.onboarding.apply.requests.reject(actor,request[1]!,input);
    }
    retiredApi(url);
    return fail(404,'management_endpoint_not_found');
  }
  /**
   * The console's image attachments (#56). Their routes carry the image itself (an upload) or answer with it, so
   * src/server.ts answers them before the generic JSON body read; the session, Origin and CSRF checks still decide who
   * may ask, and each one reads only what its own principal uploaded.
   */
  async uploadResource(actor: ActorContext, conversation: string, filename: string, req: IncomingMessage): Promise<Json> {
    assertCurrent(actor);
    return createResource(this.service.store, actor.principal_id, conversation, { req, filename });
  }
  async resourceBytes(actor: ActorContext, id: string): Promise<{ data: Buffer; mime: string; name: string; inline: boolean }> {
    assertCurrent(actor);
    return readResourceBytes(this.service.store, actor.principal_id, id);
  }
  async removeResource(actor: ActorContext, id: string): Promise<void> {
    assertCurrent(actor);
    return deleteResource(this.service.store, actor.principal_id, id);
  }
  async stream(actor:ActorContext,url:URL,res:ServerResponse):Promise<void>{
    const match=/^\/api\/management\/conversations\/([a-f0-9]+)\/events$/.exec(url.pathname);if(!match)fail(404,'not_found');
    if(url.searchParams.has('before')||url.searchParams.has('before_rowid')||url.searchParams.has('limit'))fail(400,'invalid_pagination');
    const afterRaw=url.searchParams.get('after');
    if(afterRaw!==null&&(!/^\d+$/.test(afterRaw)||!Number.isSafeInteger(Number(afterRaw))))fail(400,'invalid_pagination');
    const id=match![1]!;let after=afterRaw===null?0:Number(afterRaw);
    let page=await this.agent.streamPoll(actor,id,after);
    res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','X-Accel-Buffering':'no'});
    const until=Date.now()+25000;
    while(!res.destroyed){
      for(const event of page.events){res.write(JSON.stringify(event)+'\n');after=Number(event.sequence);}
      if(!page.has_more&&!page.title_pending&&!page.has_active)break;
      if(Date.now()>=until)break;
      if(!page.has_more)await new Promise(resolve=>setTimeout(resolve,200));
      if(res.destroyed)break;
      assertCurrent(actor);
      // A message kept by a safe shutdown (#1463) is still unfinished: streamPoll keeps has_active true for paused/queued too.
      page=await this.agent.streamPoll(actor,id,after);
    }res.end();
  }
  /** The Manager editor on the roles page uses exactly the same command handler and audit as the conversation. */
  async manager(actor:ActorContext,method:string,url:URL,input:Json):Promise<Json|undefined>{
    const match=/^\/api\/repositories\/([^/]+)\/manager$/.exec(url.pathname);
    if(!match||method!=='PUT')return;
    const project=match[1]!;
    await this.service.scope(actor,project,'config.write');
    if(!Number.isSafeInteger(input.expected_revision))fail(400,'expected_revision_required','expected_revision');
    if(Number(input.expected_revision)!==(await readManagerPrompt(this.service.store,project)).revision)fail(409,'manager_revision_conflict','expected_revision');
    const receipt=await this.service.submit(actor,{operation:'manager.update',target:{project_id:project},arguments:input,
      expected_revision:await this.service.revision({project_id:project}),idempotency_key:'console:'+randomId(),source_conversation:'console:manager',source_message:actor.request_id});
    if(receipt.state!=='succeeded')fail(Number((receipt.result as Json)?.http_status??409),String((receipt.result as Json)?.error??'management_command_failed'),(receipt.result as {field?:string})?.field,(receipt.result as {detail?:Json})?.detail);
    return {manager:await managerView(this.service.store,this.service.rules,project),management:receipt};
  }
  async task(actor:ActorContext,method:string,url:URL,input:Json):Promise<Json|undefined>{
    const create=url.pathname==='/api/tasks'&&method==='POST';
    const match=/^\/api\/tasks\/([^/]+)\/(retry|pause|cancel|instructions|adopt-config|contract)$/.exec(url.pathname);
    const role=/^\/api\/repositories\/([^/]+)\/roles$/.exec(url.pathname);
    const policy=/^\/api\/repositories\/([^/]+)\/policy$/.exec(url.pathname);
    if(!create&&!(match&&method===(match[2]==='contract'?'PATCH':'POST'))&&!(role&&method==='PUT')&&!(policy&&method==='PATCH'))return;
    const [task]=match?await this.service.store.pg.sql`SELECT repository_id FROM tasks WHERE id=${match[1]!}`:[];
    const project=create?String(input.repository_id??''):role?role[1]!:policy?policy[1]!:String(task?.repository_id??'');
    await this.service.scope(actor,project,role?'roles.edit':policy?'config.write':'tasks.write');
    const operation=role?'roles.update':policy?'project.update':create?'task.create':'task.'+match![2];
    let args={...input};delete args.repository_id;
    if(match?.[2]==='contract'){
      const [current]=await this.service.store.pg.sql`SELECT revision FROM task_records WHERE task_id=${match[1]!}`;
      if(input.expected_revision!==current?.revision)fail(409,'task_revision_changed');delete args.expected_revision;
    }
    const target={project_id:project,...(match?{task_id:match[1]!}:{})};
    // The console acts on its target as it is now: the revision is read right before submit, and a target that moved before
    // submit checked it (a running task writes its row as it works, another console write commits) is read again rather than
    // refused; submit records nothing when it refuses. The roles' own expected revision still guards a roles save.
    const submit=(expected:string)=>this.service.submit(actor,{operation,target,arguments:args,expected_revision:expected,idempotency_key:'console:'+randomId(),source_conversation:'console:'+operation,source_message:actor.request_id},policy!==null);
    let receipt;
    for(let attempt=1;;attempt++){
      try{receipt=await submit(await this.service.revisionOf(target));break;}
      catch(error){if(attempt>=3||!(error instanceof HttpError&&error.code==='management_revision_conflict'))throw error;}
    }
    if(receipt.state!=='succeeded')fail(Number((receipt.result as Json)?.http_status??409),String((receipt.result as Json)?.error??'management_command_failed'),(receipt.result as {field?:string})?.field,(receipt.result as {detail?:Json})?.detail);
    return {...receipt.result as Json,management:receipt};
  }
}
