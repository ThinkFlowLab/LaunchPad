import { publicContent, registeredRedactor } from '../core/redaction.js';
import { publicationFact } from '../tasks/publication.js';
import { type Store, type Row } from '../storage/database.js';
import { saveDevelopmentCandidate, taskInput } from '../storage/payloads.js';
import { GitHub } from './client.js';
import { blobSha, operationId, sha, stop, TaskError, treeSha } from '../agent/common.js';
import { implementationText, reviewLanguage, reviewText, summaryComment, humanItems, markHuman, type HumanItem, type Place, type Prompted } from './text.js';
import { inlineLocation } from '../review/findings.js';
import { botBranchOwner, indexedReviewSummary, ownedBotPr, recordBotPrHead, registerBotPr, saveReviewSummary } from '../review/repo.js';
import { applyPullRequestLabels } from './pull-request-labels.js';
import { assertTaskExternalEffect } from '../tasks/management.js';
import { planPullRequestMedia, preparePullRequestMedia, type CandidateMedia } from './pull-request-media.js';
import { hostedMediaUrl } from './hosted-pr-media.js';
import { assertWorkflowChangesAuthorized, workflowsPermissionMissingDetail } from './workflow-changes.js';
import { syncBotPullRequestState } from '../review/bot-pr-wake.js';
import type { GitCache } from '../agent/git-cache.js';
import { pushCandidateCommitViaGit } from './git-push.js';
import { objectReviewPublishHistory, recordReviewPublishState, reviewPacingConfig } from '../review/pacing.js';
import { tracePublication } from '../tasks/trace.js';

/**
 * A bot pull request now at `sha`. Only a confirmed head and its refreshed description count, once across retries. `revisions`
 * counts the revisions not asked for by a request; it is informational since the revision budget was retired (#1104).
 */
export async function recordRevision(store:Store,task:Row,number:number,sha:string){
  const requested=taskInput(store, task.input).revision?.source==='request';
  await recordBotPrHead(store,String(task.repository_id),number,sha,requested);
}
/** The key space of a task's GitHub writes: each later round of a review (#770) publishes anew, round 1 keeps the task's own. */
export const publicationScope=(task:Row)=>{let round=1;try{round=Number(JSON.parse(task.input||'{}').round)||1;}catch{round=1;}return round>1?`${task.id}:round:${round}`:String(task.id);};
type Effect={id:string;task_id:string;kind:string;request:string;state:string;response:string|null;marker:string};
/**
 * Changes a GitHub write's receipt (its state, its response or both) together with its row on the task's timeline. With
 * `from`, only while the receipt is still in that state; false when it was not.
 */
const changeEffect=(store:Store,id:string,state:string|null,response?:string,from?:string)=>store.pg.transaction(async sql=>{
  const [row]=await sql<Effect[]>`UPDATE github_effects SET state=coalesce(${state}::text,state),response=${response===undefined?sql`response`:sql`${response}::text`}
    WHERE id=${id} ${from===undefined?sql``:sql`AND state=${from}`} RETURNING *`;
  if(row)await tracePublication(store,row);
  return !!row;
});
export class Publisher {
  private readonly scope:string;
  constructor(readonly store:Store,readonly github:GitHub,readonly task:Row,readonly validate:()=>Promise<void>, readonly headDelays = [0, 250, 750, 1500, 2500],readonly log:(value:any)=>void=()=>{},readonly beforeWrite?:()=>void|Promise<void>,scopeOverride?:string,readonly gitCache?:GitCache){this.scope=scopeOverride??publicationScope(task);}
  private resolveTarget(override?: { type: 'issue' | 'pr'; number: number }): { type: 'issue' | 'pr'; number: number } {
    if (override && Number.isSafeInteger(override.number) && override.number > 0) return override;
    try {
      const input = taskInput(this.store, this.task.input);
      if ((input.target?.type === 'issue' || input.target?.type === 'pr') && Number.isSafeInteger(input.target.number) && input.target.number > 0) {
        return { type: input.target.type, number: Number(input.target.number) };
      }
    } catch { /* ignore */ }
    const pr = String(this.task.kind).endsWith('.pr');
    return { type: pr ? 'pr' : 'issue', number: Number(this.task.object_number) };
  }
  // replayable effects (such as adding a label) are idempotent on GitHub, so an unknown response may be sent again.
  async effect(key:string,kind:string,request:any,send:()=>Promise<any>,find:()=>Promise<any>,replayable=false){
    await assertTaskExternalEffect(this.store,this.task,kind);
    const id=operationId(this.scope+':'+key),marker=`<!-- dept-bot:${id} -->`;
    const row=await this.store.pg.transaction(async sql=>{
      const [created]=await sql<Effect[]>`INSERT INTO github_effects (id,task_id,kind,request,state,response,marker)
        VALUES (${id},${String(this.task.id)},${kind},${JSON.stringify(request)},'pending',NULL,${marker}) ON CONFLICT (id) DO NOTHING RETURNING *`;
      if(created){await tracePublication(this.store,created);return created;}
      return (await sql<Effect[]>`SELECT * FROM github_effects WHERE id=${id}`)[0];
    });
    if(kind==='branch' && row!.request!==JSON.stringify(request))stop('publication_receipt_mismatch','needs_replan','Publication request differs from its retained receipt. Query read_publication_context before deciding how to continue.');
    if(row!.state==='sent')return JSON.parse(row!.response!);
    // pending means never sent, or refused for certain: only an inflight or unknown request can have landed, so only then
    // is GitHub searched for it. recheck is an unconfirmed write a person released with 重试: it is searched for once
    // more (it may have appeared since the pause) and sent only if still missing. The task is validated right before
    // sending either way.
    const existing=row!.state==='pending'?null:await find();
    if(existing){await changeEffect(this.store,id,'sent',JSON.stringify(existing));return existing;}
    const unknown=(state:string)=>stop('github_publication_unknown','waiting_publication',`GitHub 发布操作 ${key}（${kind}）上次请求没有得到确定结果（状态=${state}），在 GitHub 上也没找到这次写入，已暂停以免重复发布。`);
    if(!replayable&&['unknown','inflight'].includes(row!.state))return unknown(row!.state);
    // The claim is a compare-and-set on the state read above: of two calls for one write at once only one sends, and the
    // other finds it inflight, as a call after it would.
    if(!await changeEffect(this.store,id,'inflight',undefined,row!.state)){
      const [now]=await this.store.pg.sql<Effect[]>`SELECT * FROM github_effects WHERE id=${id}`;
      if(now?.state==='sent')return JSON.parse(now.response!);
      if(!replayable)return unknown(String(now?.state));
      await changeEffect(this.store,id,'inflight');
    }
    const previous=this.github.beforeWrite;
    try {
      await this.validate();
      await assertTaskExternalEffect(this.store,this.task,kind);
      this.github.beforeWrite = async () => {
        await assertTaskExternalEffect(this.store,this.task,kind);
        await previous?.();
        await this.beforeWrite?.();
        if (['comment','review','pull_request'].includes(kind)) Object.assign(request, this.published(request));
      };
      const result = await send();
      await changeEffect(this.store,id,'sent',JSON.stringify(result));
      return result;
    }
    catch(error){await changeEffect(this.store,id,error instanceof TaskError&&error.code==='github_response_unknown'?'unknown':'pending');throw error;}
    finally{this.github.beforeWrite=previous;}
  }
  marker(key:string){return `<!-- dept-bot:${operationId(this.scope+':'+key)} -->`;}
  // The marker of the first pull request write of a task (the one that opened its PR). The receipts have no insertion
  // order of their own: their first rows on the task's timeline give it.
  private async originMarker(taskId:string):Promise<string|null>{
    const [row]=await this.store.pg.sql`SELECT e.marker FROM github_effects e WHERE e.task_id=${taskId} AND e.kind='pull_request'
      ORDER BY (SELECT min(h.id) FROM task_history h WHERE h.task_id=e.task_id AND h.type='publication' AND h.source_ref='github_effects:'||e.id) NULLS LAST,e.id LIMIT 1`;
    return row?String(row.marker):null;
  }
  // The platform's words in a development PR follow the repository's review language, else the summary's (#1106).
  private published<T>(value:T):T {
    const redactor = registeredRedactor(this.store);
    for (const secret of this.github.redactor?.values ?? []) redactor.add(secret);
    return publicContent(value, redactor);
  }
  private async pullRequestText(candidate:any,issue:number|null){
    const setting=(await this.store.pg.sql`SELECT review_language FROM policies WHERE repository_id=${String(this.task.repository_id)}`)[0]?.review_language;
    const prepared: CandidateMedia = candidate;
    const media = prepared.media;
    const summary = media?.length ? planPullRequestMedia(prepared.summary, media.map(file => file.source)).render(source => {
      const file = media.find(file => file.source === source)!;
      return hostedMediaUrl(prepared.hosted_media, file.path)!;
    }) : candidate.summary;
    return this.published(implementationText({ ...candidate, summary },issue,reviewLanguage(setting,String(candidate.summary??''))));
  }
  async discussion(key:string,body:string,targetOverride?:{type:'issue'|'pr';number:number}){
    const target=this.resolveTarget(targetOverride);
    const path=this.github.path(`/issues/${target.number}/comments`),marker=this.marker(key),payload={body:this.published(body)+'\n\n'+marker};
    return this.effect(key,'comment',payload,()=>this.github.request('POST',path,payload),async()=>
      (await this.github.pages(path)).find(c=>String(c.user?.id)===this.github.actorId&&String(c.body).includes(marker)));
  }
  // A custom workflow's reply: a comment of its own, plus one COMMENT review for findings with a real position on a pull
  // request. It never edits the review summary comment, labels anything or resolves threads; those belong to reviews.
  async reply(result:any,files:any[],targetOverride?:{type:'issue'|'pr';number:number}){
    const target=this.resolveTarget(targetOverride);
    const inline:any[]=[],locations=new Map<string,any>(),pr=target.type==='pr';
    for(const finding of result.findings){const location=pr&&finding.format==='inline'?inlineLocation(finding,files):null;if(location)locations.set(finding.id,location);}
    const text=reviewText(result.summary,result.findings,new Set(locations.keys()));
    for(const finding of text.findings){const location=locations.get(finding.id);if(location)inline.push({body:finding.body+`\n\n<!-- dept-bot-finding:${finding.id} -->`,...location});}
    const coverage=`Reviewed commit: ${result.reviewed_sha}\nCoverage: ${result.coverage.join('; ')}`,outputs:any[]=[];
    if(inline.length){
      const path=this.github.path(`/pulls/${target.number}/reviews`),marker=this.marker('inline');
      const payload=this.published({commit_id:result.reviewed_sha,event:'COMMENT',body:coverage+'\n\n'+marker,comments:inline});
      outputs.push(await this.effect('inline','review',payload,()=>this.github.request('POST',path,payload),async()=>
        (await this.github.pages(path)).find(r=>String(r.user?.id)===this.github.actorId&&r.commit_id===result.reviewed_sha&&String(r.body).includes(marker))));
    }
    outputs.push(await this.discussion('discussion',[text.overview,text.discussion.join('\n\n---\n\n'),coverage].filter(Boolean).join('\n\n'),target));
    await this.validate();return outputs;
  }
  // language: the words of the summary comment; trigger: the person's comment this review answers, if any.
  async review(result:any,files:any[],options:{language:'zh'|'en',trigger?:{actor?:string|null,url?:string|null,what?:Prompted},target?:{type:'issue'|'pr';number:number}}={language:'en'}){
    const target=this.resolveTarget(options.target),objectNumber=target.number,pr=target.type==='pr';
    const inline:any[]=[], locations = new Map<string, any>(), language=options.language;
    // The bot's earlier top-level inline comments, when the review refers to them: a finding that is one of them still
    // applying (comment_id) is not posted again, and the ones it says are fixed (resolved_comments) get their threads resolved.
    const refers=pr&&((result.resolved_comments||[]).length||result.findings.some((f:any)=>f.comment_id!==undefined));
    const earlier=new Map<number,any>(refers?(await this.github.pages(this.github.path(`/pulls/${objectNumber}/comments`)))
      .filter(c=>String(c.user?.id)===this.github.actorId&&!c.in_reply_to_id).map(c=>[Number(c.id),c]):[]);
    const kept=new Map<string,any>();for(const f of result.findings){const c=earlier.get(Number(f.comment_id));if(c)kept.set(f.id,c);}
    for (const finding of result.findings) { const location = pr && finding.format==='inline' && !kept.has(finding.id) ? inlineLocation(finding,files) : null; if(location)locations.set(finding.id,location); }
    const text = reviewText(result.summary, result.findings.map((finding:any)=>({...finding,body:markHuman(language,finding)})), new Set([...locations.keys(),...kept.keys()]));
    for(const finding of text.findings){
      const location=locations.get(finding.id);
      if(location)inline.push({body:finding.body+`\n\n<!-- dept-bot-finding:${finding.id} -->`,...location});
    }
    // A review that moved to new commits while it ran (#770) also names the heads it read before.
    const earlierHeads=(result.reviewed_heads||[]).filter((head:string)=>head!==result.reviewed_sha);
    const coverage=`Reviewed commit: ${result.reviewed_sha}${earlierHeads.length?`\nEarlier heads this review also read: ${earlierHeads.join(', ')}`:''}\nCoverage: ${result.coverage.join('; ')}`;
    const outputs:any[]=[];
    if(inline.length){
      const path=this.github.path(`/pulls/${objectNumber}/reviews`),marker=this.marker('inline');
      const payload=this.published({commit_id:result.reviewed_sha,event:'COMMENT',body:coverage+'\n\n'+marker,comments:inline});
      const review=await this.effect('inline','review',payload,()=>this.github.request('POST',path,payload),async()=>
        (await this.github.pages(path)).find(r=>String(r.user?.id)===this.github.actorId&&r.commit_id===result.reviewed_sha&&String(r.body).includes(marker)));
      const comments=await this.github.pages(path+'/'+review.id+'/comments');
      const output={...review,inline_comments:comments.map(c=>({id:c.id,html_url:c.html_url,path:c.path,line:c.line,commit_id:c.commit_id,
        finding_id:result.findings.find((f:any)=>String(c.body).includes('dept-bot-finding:'+f.id))?.id||null}))};
      await changeEffect(this.store,operationId(this.scope+':inline'),null,JSON.stringify(output));outputs.push(output);
    }
    const urls=new Map<string,string>([...(outputs[0]?.inline_comments||[]).filter((c:any)=>c.finding_id).map((c:any)=>[c.finding_id,c.html_url]),
      ...[...kept].map(([id,c]):[string,string]=>[id,String(c.html_url||'')])]);
    const shown=new Set(text.findings.map((f:any)=>f.id)),human:HumanItem[]=humanItems(language,{...result,findings:result.findings.filter((f:any)=>shown.has(f.id))},urls);
    const still=new Set([...kept.values()].map(c=>Number(c.id))),place=(c:any):Place=>({path:String(c.path||''),line:c.line??c.original_line??null,html_url:String(c.html_url||'')});
    const resolved=await this.resolveFixed((result.resolved_comments||[]).map(Number).filter((id:number)=>!still.has(id)).map((id:number)=>earlier.get(id)).filter(Boolean),result.reviewed_sha,objectNumber);
    // Every review publishes one summary discussion comment, even when all findings are inline; later reviews of the same
    // Issue or PR edit it. Skip a no-op PATCH when nothing semantically changed (same commit, same summary/findings, no
    // new inline comments, no newly resolved threads, and no explicit person trigger to acknowledge).
    const count=await this.earlierReviews(objectNumber),conclusion=!pr&&typeof result.conclusion==='string'?result.conclusion:null;
    const openPlaces=[...kept.values()].map(place);
    const semanticSha=sha(JSON.stringify({language,conclusion,overview:text.overview,discussion:text.discussion,coverage,human,resolved,open:openPlaces,sha:result.reviewed_sha}));
    const skipUnchanged=!inline.length&&!resolved.length&&!options.trigger?.actor;
    const body=summaryComment({language,conclusion,
      overview:text.overview,discussion:text.discussion,coverage,human,resolved,open:openPlaces,
      review:{count:count+1,at:new Date().toISOString().replace('T',' ').slice(0,16)+' UTC',sha:result.reviewed_sha,actor:options.trigger?.actor,url:options.trigger?.url,what:options.trigger?.what}});
    outputs.push({...await this.summary(body,objectNumber,{semanticSha,skipUnchanged}),...(resolved.length?{resolved_threads:resolved.map(r=>r.id)}:{})});
    await this.validate();return outputs;
  }
  // How many other reviews of this Issue or PR published a summary comment: other tasks, and this task's earlier rounds.
  async earlierReviews(objectNumber=this.resolveTarget().number):Promise<number>{
    const [row]=await this.store.pg.sql`SELECT count(*)::int AS n FROM github_effects e JOIN tasks t ON t.id=e.task_id WHERE t.repository_id=${String(this.task.repository_id)} AND t.object_number=${objectNumber}
      AND t.kind IN ('review.issue','review.pr','task.request') AND e.kind='comment' AND e.state='sent' AND e.id<>${operationId(this.scope+':discussion')}`;
    return Number(row?.n ?? 0);
  }
  // The summary comment later reviews edit: the one recorded for the object, or for objects reviewed before that was
  // recorded, the earliest summary comment a review of it published.
  async summaryAnchor(objectNumber=this.resolveTarget().number):Promise<string|null>{
    const indexed=await indexedReviewSummary(this.store,String(this.task.repository_id),objectNumber);
    return indexed??this.previousSummary(objectNumber);
  }
  private async previousSummary(objectNumber:number):Promise<string|null>{
    const [first]=await this.store.pg.sql`SELECT e.response FROM github_effects e JOIN tasks t ON t.id=e.task_id WHERE t.repository_id=${String(this.task.repository_id)} AND t.object_number=${objectNumber}
      AND t.kind IN ('review.issue','review.pr','task.request') AND e.kind='comment' AND e.state='sent' AND e.id<>${operationId(this.scope+':discussion')} ORDER BY t.created_at,t.id LIMIT 1`;
    const id=first?.response?JSON.parse(first.response)?.id:null;return /^[1-9]\d*$/.test(String(id??''))?String(id):null;
  }
  // The first review posts the summary comment; later ones replace its body (an edit, so it is safe to repeat). A comment
  // that is gone — or was written by a different GitHub App so PATCH returns non-rate-limit 403 — is posted again and
  // becomes the one later reviews edit. If POST also returns 403, the real permission shortage propagates untouched.
  async summary(body:string,objectNumber=this.resolveTarget().number,options:{semanticSha?:string;skipUnchanged?:boolean}={}){
    const issues=this.github.path(`/issues/${objectNumber}/comments`),marker=this.marker('discussion'),payload={body:this.published(body)+'\n\n'+marker};
    const repository=String(this.task.repository_id);
    const indexed=await indexedReviewSummary(this.store,repository,objectNumber);
    const [receipt]=await this.store.pg.sql`SELECT state FROM github_effects WHERE id=${operationId(this.scope+':discussion')}`;
    const anchor=indexed??await this.previousSummary(objectNumber),comment=(id:string)=>this.github.path('/issues/comments/'+id);
    if(anchor&&options.skipUnchanged&&options.semanticSha){
      const nowMs=(reviewPacingConfig().now??Date.now)();
      const prev=await objectReviewPublishHistory(this.store,repository,objectNumber,nowMs);
      if(prev.contentSha&&prev.contentSha===options.semanticSha){
        // The newest sent comment of the object; PostgreSQL has no insertion order, so the newest task's wins.
        const [prevRow]=await this.store.pg.sql`SELECT e.response FROM github_effects e JOIN tasks t ON t.id=e.task_id WHERE t.repository_id=${repository} AND t.object_number=${objectNumber}
          AND e.kind='comment' AND e.state='sent' ORDER BY t.created_at DESC,t.id DESC LIMIT 1`;
        const prevUrl=(()=>{try{const u=JSON.parse(String(prevRow?.response||'null'))?.html_url;return typeof u==='string'?u:undefined;}catch{return undefined;}})();
        const skipped={id:Number(anchor),...(prevUrl?{html_url:prevUrl}:{}),unchanged:true};
        const [created]=await this.store.pg.sql<Effect[]>`INSERT INTO github_effects (id,task_id,kind,request,state,response,marker)
          VALUES (${operationId(this.scope+':discussion')},${String(this.task.id)},'comment',${JSON.stringify({skipped:true,comment_id:anchor})},'sent',${JSON.stringify(skipped)},${marker})
          ON CONFLICT (id) DO NOTHING RETURNING *`;
        if(created)await tracePublication(this.store,created);
        this.log({type:'summary_comment_unchanged',comment_id:anchor,reason:'semantic_content_identical'});
        return skipped;
      }
    }
    const result=await this.effect('discussion','comment',payload,async()=>{
      if(anchor){
        try{
          const updated=await this.github.request('PATCH',comment(anchor),payload,true);
          if(updated)return updated;
        }catch(error){
          if(!(error instanceof TaskError&&error.code==='github_permission_403'))throw error;
          this.log({type:'summary_comment_edit_fallback',comment_id:anchor,reason:error.code});
        }
      }
      return this.github.request('POST',issues,payload);
    },async()=>{
      if(anchor){const current=await this.github.request('GET',comment(anchor),undefined,true);if(current&&String(current.body).includes(marker))return current;}
      return (await this.github.pages(issues)).find(c=>String(c.user?.id)===this.github.actorId&&String(c.body).includes(marker));
    },!!anchor);
    if(/^[1-9]\d*$/.test(String(result?.id??''))){
      const nowMs=(reviewPacingConfig().now??Date.now)();
      // A replayed receipt keeps the recorded summary unless none is recorded yet.
      if(receipt?.state!=='sent' || indexed===null) await saveReviewSummary(this.store,repository,objectNumber,String(result.id),indexed,new Date(nowMs).toISOString());
      await recordReviewPublishState(this.store,repository,objectNumber,options.semanticSha??null,nowMs);
    }
    return result;
  }
  // The bot's earlier inline comments that the reviewed head fixes, as the review judged, get their threads resolved. Only
  // comments made on an earlier commit qualify (the author changed the code after them). GitHub lets an App resolve a
  // thread only with contents: write, which review tokens do not have: a token with it is made for these writes alone.
  // An installation that does not grant it leaves the threads open and the review is published anyway; the log says why.
  async resolveFixed(comments:any[],reviewedSha:string,objectNumber=this.resolveTarget().number):Promise<(Place&{id:number})[]>{
    const fixed=comments.filter(c=>c.original_commit_id&&c.original_commit_id!==reviewedSha);
    if(!fixed.length)return [];
    try{
      const threads=await this.reviewThreads(objectNumber),open=fixed.filter(c=>threads.get(Number(c.id))?.isResolved===false);
      if(!open.length)return [];
      const resolved=await this.github.withPermissions({contents:'write',pull_requests:'write'},async token=>{
        const done:any[]=[];
        for(const c of open){
          const thread=threads.get(Number(c.id))!;
          await this.effect('resolve:'+c.id,'resolve',{thread_id:thread.id},()=>this.github.graphql('mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}',{id:thread.id},token),
            async()=>(await this.reviewThreads(objectNumber)).get(Number(c.id))?.isResolved?{thread_id:thread.id}:null,true);
          done.push(c);
        }
        return done;
      });
      this.log({type:'review_threads_resolved',comments:resolved.map(c=>c.id)});
      return resolved.map(c=>({id:c.id,path:String(c.path||''),line:c.line??c.original_line??null,html_url:String(c.html_url||'')}));
    }catch(error){
      if(!(error instanceof TaskError)||!(error.code.startsWith('github_permission_')||['github_graphql_failed','github_http_422'].includes(error.code)))throw error;
      this.log({type:'review_threads_unresolved',code:error.code,detail:error.detail||null});return [];
    }
  }
  // The pull request's review threads, keyed by the database id of each thread's first comment.
  async reviewThreads(objectNumber=this.resolveTarget().number){
    const [owner,name]=this.github.fullName.split('/'),threads=new Map<number,{id:string,isResolved:boolean}>();let after:string|null=null;
    for(let page=0;page<20;page++){
      const data=await this.github.graphql(`query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
        reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}`,{owner,name,number:Number(objectNumber),after});
      const list=data?.repository?.pullRequest?.reviewThreads;
      for(const node of list?.nodes||[]){const first=node?.comments?.nodes?.[0]?.databaseId;if(Number.isSafeInteger(first))threads.set(first,{id:String(node.id),isResolved:node.isResolved===true});}
      if(!list?.pageInfo?.hasNextPage)break;after=list.pageInfo.endCursor;
    }
    return threads;
  }
  async label(name:string,objectNumber?:number){return this.labels([name],objectNumber);}
  // Issues and pull requests share the issue labels endpoint; GitHub creates a missing repository label on first use,
  // which only the policy's review label can reach: classification labels are checked against the repository first.
  async labels(names:string[],objectNumber=this.resolveTarget().number){
    const path=this.github.path(`/issues/${objectNumber}/labels`),payload={labels:names},wanted=names.map(name=>name.toLowerCase());
    return this.effect('label','label',payload,()=>this.github.request('POST',path,payload),async()=>{
      const labels=await this.github.pages(path),have=new Set(labels.map(l=>String(l.name).toLowerCase()));return wanted.every(name=>have.has(name))?labels:null;
    },true);
  }
  async ensureLabel(label:{name:string;color:string;description:string}){
    if(!await this.github.request('GET',this.github.path('/labels/'+encodeURIComponent(label.name)),undefined,true)){
      await this.github.request('POST',this.github.path('/labels'),label).catch(error=>{
        if(!(error instanceof TaskError&&error.code==='github_http_422'))throw error;
      });
    }
  }
  async removeLabel(name:string,objectNumber=this.resolveTarget().number){
    const path=this.github.path(`/issues/${objectNumber}/labels/${encodeURIComponent(name)}`);
    return this.effect('remove-label:'+name.toLowerCase(),'label',{remove:name},async()=>{
      await this.github.request('DELETE',path,undefined,true);
      return {removed:name};
    },async()=>{
      const labels=await this.github.pages(this.github.path(`/issues/${objectNumber}/labels`));
      return labels.some(l=>String(l.name).toLowerCase()===name.toLowerCase())?null:{removed:name};
    },true);
  }
  async branch(candidate:any){
    const branchOwner=await botBranchOwner(this.store,String(this.task.repository_id),String(candidate.branch));
    const direct=candidate.branch==='bot/task-'+candidate.owner_task_id&&(await this.store.pg.sql`SELECT 1 FROM tasks WHERE id=${String(candidate.owner_task_id)} AND repository_id=${String(this.task.repository_id)} AND kind IN ('task.request','task.development')`).length>0;
    if(!branchOwner||branchOwner!==candidate.owner_task_id||candidate.branch===this.github.defaultBranch||!candidate.branch.startsWith('bot/issue-')&&!direct)stop('branch_not_owned','waiting_permission',`分支 ${candidate.branch} 不属于已登记的任务分支，禁止发布。`);
    await this.validate();
    const workflowFiles=assertWorkflowChangesAuthorized(this.github,candidate);
    const save=()=>saveDevelopmentCandidate(this.store,this.task.id,candidate,String(this.task.repository_id),this.task);
    if(candidate.media?.length&&!candidate.hosted_media){
      // Check the external grant before saving the media tokens and the candidate together.
      await assertTaskExternalEffect(this.store,this.task,'pull_request');
      await this.github.beforeWrite?.(); await this.beforeWrite?.();
      const publish=await preparePullRequestMedia(this.github,candidate.media!);
      await this.store.pg.transaction(async()=>{
        candidate.hosted_media=await publish();
        await save();
      });
    }
    // Operation identity belongs to this exact candidate, not a task attempt or a previous QA revision.
    const expected=(candidate.skipped_files||[]).length?treeSha([...candidate.files,...candidate.skipped_files]):candidate.tree_sha;
    const rebase=Boolean(candidate.rebase&&candidate.expected_sha&&candidate.base_sha&&candidate.base_sha!==candidate.expected_sha);
    const identity=sha(JSON.stringify({branch:candidate.branch,tree:expected,base:candidate.base_sha,previous:candidate.expected_sha??null,...(rebase?{rebase:true}:{}),title:implementationText(candidate,this.task.object_number).title,date:candidate.date}));
    const key='branch:v2:'+identity;
    const observe=async()=>{const ref=await this.github.ref(candidate.branch);await publicationFact(this.store,this.task,'branch_observed',{operation_key:key,branch:candidate.branch,expected_sha:candidate.expected_sha??null,target_sha:candidate.created_commit_sha??null,observed_sha:ref?.object?.sha??null});return ref;};
    // Legacy remote_sha can mean only "commit created". It is not evidence of a confirmed branch update.
    if(candidate.publication_identity!==identity){candidate.publication_identity=identity;delete candidate.created_commit_sha;delete candidate.remote_sha;delete candidate.branch_confirmed;delete candidate.published_tree_sha;await save();}
    if(candidate.created_commit_sha){
      const current=await observe(),actual=current?.object?.sha;
      if(actual===candidate.created_commit_sha){candidate.remote_sha=actual;candidate.published_tree_sha=expected;candidate.branch_confirmed={sha:actual,observed_at:new Date().toISOString()};await save();await changeEffect(this.store,operationId(this.scope+':'+key),'sent',JSON.stringify(current));await publicationFact(this.store,this.task,'branch_confirmed',{operation_key:key,branch:candidate.branch,commit_sha:actual,tree_sha:expected});return actual;}
      if(candidate.branch_confirmed || actual && actual!==candidate.expected_sha || !actual && candidate.expected_sha)stop('branch_head_changed','needs_replan','Publication branch differs from the expected head. Query read_publication_context; choose investigation, coordination, integration or help.');
    }
    const pushBranch=async(writeToken?:string)=>{
      const writeRequest=(method:string,reqPath:string,body?:unknown)=>writeToken
        ? this.github.request(method,reqPath,body,false,writeToken)
        : this.github.request(method,reqPath,body);
      const translateWorkflow403=<T>(work:()=>Promise<T>):Promise<T>=>work().catch(error=>{
        if(workflowFiles.length&&error instanceof TaskError&&error.code==='github_permission_403')
          stop('github_workflows_permission_missing','waiting_permission',workflowsPermissionMissingDetail(workflowFiles,this.github.installationPermissions!=null));
        throw error;
      });
      if(this.gitCache&&this.github.cloneUrl&&!candidate.created_commit_sha){
        await this.validate();
        const current=await observe();
        const parents=rebase?[candidate.base_sha]:[candidate.base_sha,...(candidate.expected_sha&&candidate.expected_sha!==candidate.base_sha?[candidate.expected_sha]:[])];
        const pushedCommit=await pushCandidateCommitViaGit({
          gitCache:this.gitCache,
          github:this.github,
          repositoryId:String(this.task.repository_id),
          branch:candidate.branch,
          expectedTreeSha:expected,
          sourceTreeSha:candidate.source_tree,
          files:candidate.files,
          snapshotFiles:candidate.snapshot_files||[],
          parents,
          expectedRemoteSha:candidate.expected_sha??null,
          currentRemoteSha:current?.object?.sha??null,
          message:this.published(implementationText(candidate,this.task.object_number).title),
          authorName:'Department Bot',
          authorEmail:this.github.authorEmail(),
          authorDate:candidate.date,
          writeToken,
          workflowFiles,
          redactor:this.github.redactor,
          beforePush:async()=>{await assertTaskExternalEffect(this.store,this.task,'branch');await this.github.beforeWrite?.();await this.beforeWrite?.();},
        });
        if(pushedCommit){
          candidate.created_tree_sha=expected;candidate.created_commit_sha=pushedCommit;await save();
          await publicationFact(this.store,this.task,'commit_created',{operation_key:key,branch:candidate.branch,commit_sha:pushedCommit,tree_sha:expected,expected_sha:candidate.expected_sha??null});
          const request=candidate.expected_sha?{sha:pushedCommit,force:rebase}:{ref:'refs/heads/'+candidate.branch,sha:pushedCommit};
          const find=async()=>{const state=await this.github.ref(candidate.branch);return state?.object?.sha===pushedCommit?state:null;};
          await publicationFact(this.store,this.task,'branch_update_requested',{operation_key:key,branch:candidate.branch,target_sha:pushedCommit,expected_sha:candidate.expected_sha??null});
          await this.effect(key,'branch',request,async()=>({ref:'refs/heads/'+candidate.branch,object:{sha:pushedCommit}}),find,true);
          const confirmed=await observe();
          if(confirmed?.object?.sha!==pushedCommit)stop('branch_not_confirmed',undefined,'Branch update receipt exists, but the current remote head is not confirmed. Query read_publication_context.');
          candidate.remote_sha=pushedCommit;candidate.published_tree_sha=expected;candidate.branch_confirmed={sha:pushedCommit,observed_at:new Date().toISOString()};await save();
          await publicationFact(this.store,this.task,'branch_confirmed',{operation_key:key,branch:candidate.branch,commit_sha:pushedCommit,tree_sha:expected});
          return pushedCommit;
        }
      }
      for(const file of candidate.files){
        if(file.base64===undefined)continue; // Verified object already belongs to the source snapshot.
        const data=Buffer.from(file.base64,'base64');if(blobSha(data)!==file.sha)stop('candidate_blob_mismatch',undefined,`发布前校验候选文件 ${file.path} 失败，内容与预期 SHA ${file.sha} 不一致。`);
        const blob=await translateWorkflow403(()=>writeRequest('POST',this.github.path('/git/blobs'),{content:file.base64,encoding:'base64'}));
        if(blob.sha!==file.sha)stop('github_blob_mismatch',undefined,`GitHub 写入文件 ${file.path} 后返回的 SHA 不一致：预期 ${file.sha}，实际 ${blob.sha}。`);
      }
      // Skipped upstream entries (submodules, blobs GitHub will not let us download) stay as they are in the source tree.
      // Hashing the merged manifest also rejects a candidate that overwrites an excluded path.
      const skipped=candidate.skipped_files||[];
      const entry=(f:any,sha=f.sha)=>({path:f.path,mode:f.mode,type:'blob',sha});
      const snapshot=candidate.snapshot_files||[],upstream=new Map<string,any>(snapshot.map((f:any)=>[f.path,f])),paths=new Set(candidate.files.map((f:any)=>f.path));
      const deletions=snapshot.filter((f:any)=>!paths.has(f.path)).map((f:any)=>entry(f,null));
      const changes=candidate.files.filter((f:any)=>upstream.get(f.path)?.sha!==f.sha||upstream.get(f.path)?.mode!==f.mode).map((f:any)=>entry(f));
      // Rebuilding a large repository's tree from every path can take GitHub longer than its 10-second request limit,
      // which answers 502/504 on every retry, so only the changes go on top of the source tree. A path that turns from a
      // file into a directory or back is not an update GitHub applies the same way; it, and any tree GitHub builds
      // differently, falls back to the complete listing.
      const before=[...upstream.keys(),...skipped.map((f:any)=>f.path)],files=new Set(before),directories=new Set(before.flatMap(parents));
      const reshaped=changes.some((f:any)=>directories.has(f.path)||parents(f.path).some(path=>files.has(path)));
      const create=(body:any)=>translateWorkflow403(()=>writeRequest('POST',this.github.path('/git/trees'),body));
      let tree=candidate.source_tree&&changes.length+deletions.length&&!reshaped?await create({base_tree:candidate.source_tree,tree:[...changes,...deletions]}):null;
      if(tree?.sha!==expected)tree=await create(skipped.length?{base_tree:candidate.source_tree,tree:[...candidate.files.map((f:any)=>entry(f)),...deletions]}:{tree:candidate.files.map((f:any)=>entry(f))});
      if(tree.sha!==expected)stop('github_tree_mismatch',undefined,`GitHub 创建的文件树不一致：预期 ${expected}，实际 ${tree.sha}。`);
      candidate.created_tree_sha=expected;
      const author={name:'Department Bot',email:this.github.authorEmail(),date:candidate.date};
      const commit=candidate.created_commit_sha?{sha:candidate.created_commit_sha,tree:{sha:expected}}:await translateWorkflow403(()=>writeRequest('POST',this.github.path('/git/commits'),{message:this.published(implementationText(candidate,this.task.object_number).title),
        tree:expected,parents:rebase?[candidate.base_sha]:[candidate.base_sha,...(candidate.expected_sha&&candidate.expected_sha!==candidate.base_sha?[candidate.expected_sha]:[])],author,committer:author}));
      if(commit.tree?.sha!==expected)stop('github_commit_tree_mismatch',undefined,`GitHub 提交 ${commit.sha} 的文件树不一致：预期 ${expected}，实际 ${commit.tree?.sha}。`);
      candidate.created_commit_sha=commit.sha;await save();
      await publicationFact(this.store,this.task,'commit_created',{operation_key:key,branch:candidate.branch,commit_sha:commit.sha,tree_sha:expected,expected_sha:candidate.expected_sha??null});
      await this.validate();
      const current=await observe();
      if(current&&current.object.sha!==commit.sha&&current.object.sha!==candidate.expected_sha)stop('branch_head_changed','needs_replan',`发布分支 ${candidate.branch} 前发现 head 已变化，当前提交=${current.object.sha}。`);
      if(!current&&candidate.expected_sha)stop('branch_disappeared','needs_replan',`待更新的分支 ${candidate.branch} 已不存在。`);
      const path=this.github.path('/git/refs'+(candidate.expected_sha?'/heads/'+encodeURIComponent(candidate.branch):''));
      const request=candidate.expected_sha?{sha:commit.sha,force:rebase}:{ref:'refs/heads/'+candidate.branch,sha:commit.sha};
      const find=async()=>{const state=await this.github.ref(candidate.branch);return state?.object?.sha===commit.sha?state:null;};
      // Pointing the bot's own branch at one commit is idempotent and GitHub reports the result exactly: a create that
      // already landed answers 422 with the ref in place, a fast-forward to the same commit is a no-op. So an unknown answer
      // (a 5xx or a dropped connection) is checked and sent again, instead of waiting for a person to release it.
      const send=async()=>{
        try{return await writeRequest(candidate.expected_sha?'PATCH':'POST',path,request);}
        catch(error){
          if(error instanceof TaskError&&error.code==='github_http_422'){const state=await find();if(state)return state;}
          if(workflowFiles.length&&error instanceof TaskError&&error.code==='github_permission_403')
            stop('github_workflows_permission_missing','waiting_permission',workflowsPermissionMissingDetail(workflowFiles,this.github.installationPermissions!=null));
          throw error;
        }
      };
      await publicationFact(this.store,this.task,'branch_update_requested',{operation_key:key,branch:candidate.branch,target_sha:commit.sha,expected_sha:candidate.expected_sha??null});
      const ref=await this.effect(key,'branch',request,send,find,true);
      if(ref.object?.sha!==commit.sha)stop('branch_not_confirmed',undefined,`分支 ${candidate.branch} 发布未确认：预期提交 ${commit.sha}，返回 ${ref.object?.sha||'无提交'}。`);
      const confirmed=await observe();
      if(confirmed?.object?.sha!==commit.sha)stop('branch_not_confirmed',undefined,'Branch update receipt exists, but the current remote head is not confirmed. Query read_publication_context.');
      candidate.remote_sha=commit.sha;candidate.published_tree_sha=expected;candidate.branch_confirmed={sha:commit.sha,observed_at:new Date().toISOString()};await save();
      await publicationFact(this.store,this.task,'branch_confirmed',{operation_key:key,branch:candidate.branch,commit_sha:commit.sha,tree_sha:expected});
      return commit.sha;
    };
    const needWorkflowToken=workflowFiles.length>0&&this.github.permissions?.workflows!=='write'&&this.github.isAppInstallation&&typeof this.github.withPermissions==='function';
    if(!needWorkflowToken)return pushBranch();
    let mintedOk=false;
    try{
      return await this.github.withPermissions({contents:'write',workflows:'write'},async(token,granted)=>{
        if(granted&&Object.keys(granted).length>0&&granted.workflows!=='write')
          stop('github_workflows_permission_missing','waiting_permission',workflowsPermissionMissingDetail(workflowFiles,true));
        mintedOk=true;
        return pushBranch(token);
      });
    }catch(error){
      if(!mintedOk&&error instanceof TaskError&&['github_permission_403','github_http_422'].includes(error.code))
        stop('github_workflows_permission_missing','waiting_permission',workflowsPermissionMissingDetail(workflowFiles,true));
      throw error;
    }
  }
  async pullRequest(candidate:any,sha:string){
    if(candidate.media?.some((file: { path: string })=>!hostedMediaUrl(candidate.hosted_media,file.path)))
      stop('pull_request_media_unconfirmed','retry_wait','The pull request media has no confirmed hosted URL.');
    if(candidate.pr_number){
      const owned=await ownedBotPr(this.store,String(this.task.repository_id),Number(candidate.pr_number));
      let pr:any;
      for(const delay of this.headDelays){
        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
        await this.validate(); pr=await this.github.object('review.pr',candidate.pr_number);
        assertOwnedPR(owned,pr,this.github.actorId,this.task.repository_id);
        if(pr.head.sha===sha)break;
        this.log({type:'pr_head_wait',expected_sha:sha,observed_sha:pr.head.sha,pr_number:candidate.pr_number});
      }
      if(pr?.head.sha!==sha)stop('pr_head_pending','waiting_pr_head',`PR #${candidate.pr_number} 尚未更新到提交 ${sha}，当前 head=${pr?.head.sha||'未知'}。`);
      const [source]=await this.store.pg.sql`SELECT object_number FROM tasks WHERE id=${String(owned!.source_task_id)}`;
      const content=await this.pullRequestText(candidate,Number(source?.object_number||this.task.object_number));
      const updateKey='pr-update:'+sha+':'+operationId(JSON.stringify(content)) ,marker=this.marker(updateKey),originMarker=(await this.originMarker(String(owned!.source_task_id)))||'',payload={...content,body:content.body+'\n\n'+originMarker+'\n\n'+marker};
      await this.effect(updateKey,'pull_request',payload,()=>this.github.request('PATCH',this.github.path('/pulls/'+pr.number),payload),async()=>{
        const current=await this.github.object('review.pr',pr.number);assertOwnedPR(owned,current,this.github.actorId,this.task.repository_id);
        return current.head.sha===sha&&current.title===payload.title&&current.body===payload.body?current:null;
      },true);
      await recordRevision(this.store,this.task,candidate.pr_number,sha);
      await syncBotPullRequestState(this.store,this.task.repository_id,{...pr,...payload,head:{...pr.head,sha}});
      await applyPullRequestLabels(this.github, pr.number, candidate.labels, value => this.log(value));
      await publicationFact(this.store,this.task,'pr_confirmed',{pr_number:pr.number,commit_sha:sha});
      return {...pr,...payload};
    }
    const marker=this.marker('pr'),path=this.github.path('/pulls'),content=await this.pullRequestText(candidate,this.task.object_number);
    const request={head:candidate.branch,base:candidate.base_branch,...content,body:content.body+'\n\n'+marker};
    const pr=await this.effect('pr','pull_request',request,()=>this.github.request('POST',path,request),async()=>
      (await this.github.pages(path+'?state=all&head='+encodeURIComponent(this.github.fullName.split('/')[0]+':'+candidate.branch))).find(p=>p.head?.ref===candidate.branch&&String(p.head?.repo?.id)===this.task.repository_id&&String(p.body).includes(marker)));
    if(String(pr.user?.id)!==this.github.actorId||String(pr.head?.repo?.id)!==this.task.repository_id||pr.head?.ref!==candidate.branch||pr.head.sha!==sha)stop('bot_pr_ownership_unconfirmed','waiting_permission',`新建 PR #${pr.number} 的作者、来源仓库、分支或提交与候选分支 ${candidate.branch} 不一致。`);
    await registerBotPr(this.store,{repository_id:String(this.task.repository_id),number:Number(pr.number),pr_id:String(pr.id),
      author_id:String(pr.user.id),head_repository_id:String(pr.head.repo.id),branch:candidate.branch,sha,source_task_id:String(this.task.id)});
    await syncBotPullRequestState(this.store,this.task.repository_id,pr);
    await applyPullRequestLabels(this.github, pr.number, candidate.labels, value => this.log(value));
    await publicationFact(this.store,this.task,'pr_confirmed',{pr_number:pr.number,commit_sha:sha});
    return pr;
  }
}

// a/b/c.txt -> ['a','a/b']
function parents(path:string):string[]{const parts=path.split('/');return parts.slice(1).map((_,index)=>parts.slice(0,index+1).join('/'));}

export function assertOwnedPR(owned:Row|undefined,pr:any,actorId:string,repositoryId:string): asserts owned is Row {
  if(!owned)throw new TaskError('bot_pr_identity_changed','waiting_permission',`PR #${pr.number} 没有对应的机器人归属记录。`);
  if(String(pr.id)!==owned.pr_id)stop('bot_pr_identity_changed','waiting_permission',`PR #${pr.number} 的标识与已登记的 PR ${owned.pr_id} 不一致。`);
  if(String(pr.user?.id)!==owned.author_id||owned.author_id!==actorId)stop('bot_pr_author_changed','waiting_permission',`PR #${pr.number} 的作者与登记作者或当前机器人账号不一致。`);
  if(String(pr.head?.repo?.id)!==owned.head_repository_id||owned.head_repository_id!==repositoryId)stop('bot_pr_head_repository_changed','waiting_permission',`PR #${pr.number} 的来源仓库与登记仓库 ${owned.head_repository_id} 或目标仓库 ${repositoryId} 不一致。`);
  if(pr.head?.ref!==owned.branch)stop('bot_pr_branch_changed','waiting_permission',`PR #${pr.number} 的来源分支已变化：预期 ${owned.branch}，当前 ${pr.head?.ref}。`);
}
