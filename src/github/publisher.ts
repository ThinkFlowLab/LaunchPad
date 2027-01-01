import { publicContent, registeredRedactor } from '../core/redaction.js';
import { type Store, type Row } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { GitHub } from './client.js';
import { isBotPullRequest } from './identity.js';
import { operationId, sha, stop, TaskError } from '../agent/common.js';
import { blockingReviewDismissMessage, reviewFooter, reviewText, summaryComment, humanItems, markHuman, markNonBlocking, type HumanItem, type Place, type Prompted } from './text.js';
import { inlineLocation } from '../review/findings.js';
import { findingMarkerId, inlineCommentBody, pendingCommentMeta, resolvedCommentDetails, suggestionBlock } from './inline-comment.js';
import { indexedReviewSummary, recordBotPrHead, saveReviewSummary } from '../review/repo.js';
import { assertTaskExternalEffect } from '../tasks/management.js';
import { objectReviewPublishHistory, recordReviewPublishState, reviewPacingConfig } from '../review/pacing.js';
import { tracePublication } from '../tasks/trace.js';
import type { DeliverySummary } from '../tasks/delivery-summary.js';
import { readPrProgressCardEntries } from '../review/pr-progress-card.js';
import { recordEmbeddedPrProgressCards } from '../review/progress-refresh.js';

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

const normalizeIssueText = (text:unknown) => String(text||'').replace(/[`*_#]/g,'').replace(/\s+/g,' ').trim().toLowerCase();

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
  constructor(readonly store:Store,readonly github:GitHub,readonly task:Row,readonly validate:()=>Promise<void>, readonly headDelays = [0, 250, 750, 1500, 2500],readonly log:(value:any)=>void=()=>{},readonly beforeWrite?:()=>void|Promise<void>,scopeOverride?:string){this.scope=scopeOverride??publicationScope(task);}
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
  private published<T>(value:T):T {
    const redactor = registeredRedactor(this.store);
    for (const secret of this.github.redactor?.values ?? []) redactor.add(secret);
    return publicContent(value, redactor);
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
    for(const finding of text.findings){const location=locations.get(finding.id);if(location)inline.push({body:inlineCommentBody(finding,'reply'),...location});}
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
  async review(result:any,files:any[],options:{language:'zh'|'en',trigger?:{actor?:string|null,url?:string|null,what?:Prompted},target?:{type:'issue'|'pr';number:number},prAuthorId?:string|number|null,reviewEvent?:'COMMENT'|'REQUEST_CHANGES',dismissPriorBlockingReviews?:boolean}={language:'en'}){
    const target=this.resolveTarget(options.target),objectNumber=target.number,pr=target.type==='pr';
    let reviewEvent:'COMMENT'|'REQUEST_CHANGES'=pr&&options.reviewEvent==='REQUEST_CHANGES'?'REQUEST_CHANGES':'COMMENT';
    if(reviewEvent==='REQUEST_CHANGES'&&await isBotPullRequest(this.store,String(this.task.repository_id),objectNumber,{prAuthorId:options.prAuthorId,botActorId:this.github.actorId})){
      reviewEvent='COMMENT';
    }
    const inline:any[]=[], locations = new Map<string, any>(), language=options.language;
    // The bot's earlier top-level inline comments, when the review refers to them: a finding that is one of them still
    // applying (comment_id) is not posted again, and the ones it says are fixed (resolved_comments) get their threads resolved.
    const refers=pr&&((result.resolved_comments||[]).length||result.findings.some((f:any)=>f.comment_id!==undefined));
    const earlier=new Map<number,any>(refers?(await this.github.pages(this.github.path(`/pulls/${objectNumber}/comments`)))
      .filter(c=>String(c.user?.id)===this.github.actorId&&!c.in_reply_to_id).map(c=>[Number(c.id),c]):[]);
    const kept=new Map<string,any>();for(const f of result.findings){const c=earlier.get(Number(f.comment_id));if(c)kept.set(f.id,c);}
    for (const finding of result.findings) { const location = pr && finding.format==='inline' && !kept.has(finding.id) ? inlineLocation(finding,files) : null; if(location)locations.set(finding.id,location); }
    // An inline finding that cannot anchor a review comment (fork or permission cases) degrades into the summary
    // comment; its suggested replacement rides along as a fenced block instead of being lost (#133).
    const degraded=(finding:any)=>{
      const body=markNonBlocking(language,{...finding,body:markHuman(language,finding)});
      const block=pr&&finding.format==='inline'&&!locations.has(finding.id)&&!kept.has(finding.id)?suggestionBlock(finding.suggested_replacement):null;
      return block?{...finding,body:body+`\n\n${block}`}:{...finding,body};
    };
    const text = reviewText(result.summary, result.findings.map(degraded), new Set([...locations.keys(),...kept.keys()]));
    for(const finding of text.findings){
      const location=locations.get(finding.id);
      if(location)inline.push({body:inlineCommentBody(finding,'review'),...location});
    }
    // A review that moved to new commits while it ran (#770) also names the heads it read before, kept in one compact localized line.
    const earlierHeads=(result.reviewed_heads||[]).filter((head:string)=>head!==result.reviewed_sha);
    const coverage=reviewFooter({
      language,
      reviewedSha: result.reviewed_sha,
      earlierHeads,
      coverage: Array.isArray(result.coverage) ? result.coverage : [],
    });
    const outputs:any[]=[];
    const reviewsPath=this.github.path(`/pulls/${objectNumber}/reviews`);
    const isActiveBotBlockingReview=(r:any)=>
      Number.isSafeInteger(Number(r?.id))
      && Number(r.id)>=1
      && String(r?.user?.id)===this.github.actorId
      && String(r?.state).toUpperCase()==='CHANGES_REQUESTED';
    const listActiveBotBlockingReviews=async(excludeMarker?:string)=>
      (await this.github.pages(reviewsPath)).filter((r:any)=>
        isActiveBotBlockingReview(r)
        && (!excludeMarker||!String(r?.body??'').includes(excludeMarker)));
    const pickLatestReview=(list:any[])=>
      list.reduce((latest:any,cur:any)=>Number(cur.id)>Number(latest.id)?cur:latest);
    const dismissBotBlockingReviews=async(keepId?:number,message=blockingReviewDismissMessage(language,'cleared'),candidates?:any[])=>{
      try{
        const list=candidates??await this.github.pages(reviewsPath);
        const prior=list.filter((r:any)=>
          isActiveBotBlockingReview(r)
          && (keepId===undefined||Number(r.id)!==keepId));
        const dismissed:number[]=[];
        for(const stale of prior){
          const id=Number(stale.id);
          if(!Number.isSafeInteger(id)||id<1)continue;
          const res=await this.github.request('PUT',`${reviewsPath}/${id}/dismissals`,{message},true).catch(()=>null);
          if(res!==null)dismissed.push(id);
        }
        return dismissed;
      }catch(error){
        this.log({type:'review_dismiss_failed',object_number:objectNumber,detail:error instanceof Error?error.message:String(error)});
        return [];
      }
    };
    if(inline.length){
      const marker=this.marker('inline');
      const activeBlocking=pr&&reviewEvent==='REQUEST_CHANGES'
        ? await listActiveBotBlockingReviews(marker)
        : [];
      const reusedBlocking=activeBlocking.length>0?pickLatestReview(activeBlocking):null;
      const inlineEvent:'COMMENT'|'REQUEST_CHANGES'=reusedBlocking?'COMMENT':reviewEvent;
      const payload=this.published({commit_id:result.reviewed_sha,event:inlineEvent,body:coverage+'\n\n'+marker,comments:inline});
      const review=await this.effect('inline','review',payload,()=>this.github.request('POST',reviewsPath,payload),async()=>
        (await this.github.pages(reviewsPath)).find(r=>String(r.user?.id)===this.github.actorId&&r.commit_id===result.reviewed_sha&&String(r.body).includes(marker)));
      const comments=await this.github.pages(reviewsPath+'/'+review.id+'/comments');
      const output={...review,inline_comments:comments.map(c=>{
        const markerId=findingMarkerId(c.body);
        return {id:c.id,html_url:c.html_url,path:c.path,line:c.line,commit_id:c.commit_id,
          finding_id:markerId&&result.findings.some((f:any)=>String(f.id)===markerId)?markerId:null};
      })};
      await changeEffect(this.store,operationId(this.scope+':inline'),null,JSON.stringify(output));outputs.push(output);
      if(reusedBlocking&&Number(reusedBlocking.id)!==Number(review?.id)){
        const keptId=Number(reusedBlocking.id);
        const dismissed=activeBlocking.length>1
          ? await dismissBotBlockingReviews(keptId,blockingReviewDismissMessage(language,'deduplicated'),activeBlocking)
          : [];
        this.log({
          type:'blocking_review_reused',
          object_number:objectNumber,
          review_id:keptId,
          ...(Number.isSafeInteger(Number(review?.id))?{inline_review_id:Number(review.id)}:{}),
          ...(dismissed.length?{dismissed_duplicates:dismissed}:{}),
        });
      }
    }else if(pr&&reviewEvent==='REQUEST_CHANGES'){
      const marker=this.marker('blocking-review');
      const activeBlocking=await listActiveBotBlockingReviews(marker);
      if(activeBlocking.length>0){
        const kept=pickLatestReview(activeBlocking);
        const keptId=Number(kept.id);
        const dismissed=activeBlocking.length>1
          ? await dismissBotBlockingReviews(keptId,blockingReviewDismissMessage(language,'deduplicated'),activeBlocking)
          : [];
        this.log({type:'blocking_review_reused',object_number:objectNumber,review_id:keptId,...(dismissed.length?{dismissed_duplicates:dismissed}:{})});
        outputs.push({...kept,reused:true});
      }else{
        const payload=this.published({commit_id:result.reviewed_sha,event:'REQUEST_CHANGES',body:coverage+'\n\n'+marker});
        const review=await this.effect('blocking-review','review',payload,()=>this.github.request('POST',reviewsPath,payload),async()=>
          (await this.github.pages(reviewsPath)).find(r=>String(r.user?.id)===this.github.actorId&&r.commit_id===result.reviewed_sha&&String(r.body).includes(marker)));
        outputs.push(review);
      }
    }
    if(pr&&options.dismissPriorBlockingReviews&&reviewEvent==='COMMENT'){
      await dismissBotBlockingReviews(undefined,blockingReviewDismissMessage(language,'cleared'));
    }
    const inlineOutput:any=inline.length?outputs[0]:undefined;
    const newInline=new Map<string,any>((inlineOutput?.inline_comments||[]).filter((c:any)=>c.finding_id).map((c:any)=>[String(c.finding_id),c]));
    const urls=new Map<string,string>([...(inlineOutput?.inline_comments||[]).filter((c:any)=>c.finding_id).map((c:any)=>[c.finding_id,c.html_url]),
      ...[...kept].map(([id,c]):[string,string]=>[id,String(c.html_url||'')])]);
    const shown=new Set(text.findings.map((f:any)=>f.id)),human:HumanItem[]=humanItems(language,{...result,findings:result.findings.filter((f:any)=>shown.has(f.id))},urls);
    const still=new Set([...kept.values()].map(c=>Number(c.id)));
    const resolvedRaw=await this.resolveFixed((result.resolved_comments||[]).map(Number).filter((id:number)=>!still.has(id)).map((id:number)=>earlier.get(id)).filter(Boolean),result.reviewed_sha,objectNumber);
    const resolved=resolvedRaw.map(r=>({...r,...resolvedCommentDetails(earlier.get(Number(r.id))?.body)}));
    // Pending issues are assembled only from reliable sources (#81): carried inline comments named by comment_id, inline
    // comments created in this round, and non-inline findings. Missing comparison evidence never guesses new or resolved.
    const pending:any[]=[],seenPendingIds=new Set<string>(),seenPendingBodies=new Set<string>(),seenPendingComments=new Set<string>();
    for(const finding of text.findings){
      const keptComment=kept.get(finding.id),newComment=newInline.get(finding.id);
      if(finding.format!=='inline'&&!keptComment&&!newComment&&text.embedded?.has(String(finding.id??'')))continue;
      let status:string|undefined,url:string|null=null,path:string|null=finding.path??null,line:number|null=finding.line??null;
      if(keptComment){status='carried';url=keptComment.html_url||null;path=keptComment.path||path;line=keptComment.line??keptComment.original_line??line;}
      else if(newComment){status='new';url=newComment.html_url||null;path=newComment.path||path;line=newComment.line??newComment.original_line??line;}
      const commentId=keptComment?String(keptComment.id??''):newComment?String(newComment.id??''):'';
      const {title,severity}=pendingCommentMeta(finding,keptComment?.body);
      const id=String(finding.id??''),bodyKey=normalizeIssueText(finding.body||title||'');
      if(commentId&&seenPendingComments.has(commentId))continue;
      if(id&&seenPendingIds.has(id))continue;
      if(bodyKey&&seenPendingBodies.has(bodyKey))continue;
      if(commentId)seenPendingComments.add(commentId);
      if(id)seenPendingIds.add(id);
      if(bodyKey)seenPendingBodies.add(bodyKey);
      pending.push({id:finding.id,title,severity,body:finding.body,actionable:finding.actionable===undefined?undefined:finding.actionable===true,
        requires_human_decision:finding.requires_human_decision===true,human_action:typeof finding.human_action==='string'?finding.human_action:undefined,
        status,url,path,line});
    }
    const changedPaths=pr?new Set((files||[]).flatMap((file:any)=>[file?.filename,file?.previous_filename].filter(Boolean).map(String))):new Set<string>();
    const skipped:any[]=pr&&Array.isArray(result.skipped_files)?(()=>{
      const list:any[]=[],seen=new Set<string>();
      for(const item of result.skipped_files){
        const path=typeof item?.path==='string'?item.path.trim():'',reason=typeof item?.reason==='string'?item.reason.trim():'';
        if(!path||!reason||seen.has(path)||!changedPaths.has(path))continue;
        seen.add(path);list.push({path,reason});
      }
      return list;
    })():[];
    const humanDecision=result.human_decision&&typeof result.human_decision==='object'?result.human_decision:null;
    const recommendation=!pr&&typeof result.recommendation==='string'&&result.recommendation.trim()?result.recommendation.trim():null;
    const walkthrough=pr&&result.walkthrough&&typeof result.walkthrough==='object'?result.walkthrough:null;
    const compliance=pr&&Array.isArray(result.compliance)?result.compliance:[];
    const deliverySummary=result.delivery_summary&&typeof result.delivery_summary==='object'&&!Array.isArray(result.delivery_summary)?result.delivery_summary as DeliverySummary:null;
    // Every review publishes one summary discussion comment, even when all findings are inline; later reviews of the same
    // Issue or PR edit it. Skip a no-op PATCH when nothing semantically changed (same commit, same summary/findings, no
    // new inline comments, no newly resolved threads, and no explicit person trigger to acknowledge).
    const count=await this.earlierReviews(objectNumber),conclusion=!pr&&typeof result.conclusion==='string'?result.conclusion:null;
    // A card already posted in the summary comment must not disappear on a transient read failure: fail the publication to retry instead.
    // Pass this completing review's structured result so the embedded card never claims this very review is still running.
    const completingReview = pr ? {
      taskId: String(this.task.id),
      reviewedSha: result.reviewed_sha ?? null,
      conclusion,
      recommendation,
      humanAction: human.length ? (human[0]?.text || null) : null,
      findingsCount: pending.length,
      actionableFindingsCount: pending.filter((f: any) => f.actionable === true).length,
    } : null;
    const progressCardEntries = pr
      ? await readPrProgressCardEntries(this.store, String(this.task.repository_id), objectNumber, { completingReview })
      : [];
    const progressCards = progressCardEntries.map(entry => entry.marked);
    const semanticSha=sha(JSON.stringify({layout:2,language,kind:pr?'pr':'issue',conclusion,recommendation,humanDecision,overview:text.overview,discussion:text.discussion,coverage,human,resolved,pending,skipped,walkthrough,compliance,deliverySummary,progressCards,sha:result.reviewed_sha}));
    const skipUnchanged=!inline.length&&!resolved.length&&!options.trigger?.actor;
    const body=summaryComment({language,kind:pr?'pr':'issue',conclusion,
      overview:text.overview,discussion:text.discussion,coverage,human,resolved,pending,skipped,humanDecision,recommendation,
      ...(walkthrough?{walkthrough}:{}), ...(compliance.length?{compliance}:{}), ...(deliverySummary?{deliverySummary}:{}),
      ...(progressCards.length?{progressCards}:{}),
      review:{count:count+1,at:new Date().toISOString().replace('T',' ').slice(0,16)+' UTC',sha:result.reviewed_sha,actor:options.trigger?.actor,url:options.trigger?.url,what:options.trigger?.what}});
    outputs.push({...await this.summary(body,objectNumber,{semanticSha,skipUnchanged}),...(resolved.length?{resolved_threads:resolved.map(r=>r.id),resolved_comments:resolved.map(r=>Number(r.id))}:{})});
    if (pr && progressCardEntries.length) {
      await recordEmbeddedPrProgressCards(
        this.store,
        String(this.task.repository_id),
        objectNumber,
        progressCardEntries.map(e => ({ taskId: e.taskId, digest: e.digest })),
      ).catch(() => {});
    }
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
  // The bot's earlier top-level inline comments confirmed closed by the review (fixed in code, verified as false
  // positives/already mitigated against code facts, or explicitly settled by a trusted maintainer/Code Owner—even on
  // the same commit without a new push) get their threads resolved. Only this bot's own top-level inline comments
  // qualify. GitHub lets an App resolve a thread only with contents: write, which review tokens do not have: a token
  // with it is made for these writes alone. An installation that does not grant it leaves the threads open and the
  // review is published anyway; the log says why.
  async resolveFixed(comments:any[],_reviewedSha:string,objectNumber=this.resolveTarget().number):Promise<(Place&{id:number})[]>{
    const fixed=comments.filter(c=>c&&Number.isSafeInteger(Number(c.id))&&Number(c.id)>=1&&String(c.user?.id??'')===this.github.actorId&&!c.in_reply_to_id);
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
      const response=await this.github.request('DELETE',path,undefined,true);
      return response===null?{removed:name,not_found:true}:{removed:name};
    },async()=>{
      const labels=await this.github.pages(this.github.path(`/issues/${objectNumber}/labels`));
      return labels.some(l=>String(l.name).toLowerCase()===name.toLowerCase())?null:{removed:name};
    },true);
  }
  async assignees(logins:string[],objectNumber=this.resolveTarget().number,options:{skipIfAssigned?:boolean}={skipIfAssigned:true}){
    const path=this.github.path(`/issues/${objectNumber}/assignees`),payload={assignees:logins},wanted=logins.map(login=>login.toLowerCase());
    const extract=(obj:any):string[]=>[...(Array.isArray(obj?.assignees)?obj.assignees:[]),...(obj?.assignee&&!obj.assignees?.length?[obj.assignee]:[])]
      .map((a:any)=>String(a?.login||'')).filter(Boolean);
    return this.effect('assignees','assignees',payload,async()=>{
      if(options.skipIfAssigned!==false){
        const live=await this.github.request('GET',this.github.path(`/issues/${objectNumber}`));
        const existing=extract(live);
        if(existing.length>0)return {requested:logins,assignees:[],skipped_existing_assignees:existing};
      }
      const updated=await this.github.request('POST',path,payload);
      return {requested:logins,assignees:extract(updated)};
    },async()=>{
      const issue=await this.github.request('GET',this.github.path(`/issues/${objectNumber}`),undefined,true);
      const current=extract(issue),have=new Set(current.map(login=>login.toLowerCase()));
      return wanted.some(login=>have.has(login))?{requested:logins,assignees:current}:null;
    },false);
  }
}

export function assertOwnedPR(owned:Row|undefined,pr:any,actorId:string,repositoryId:string): asserts owned is Row {
  if(!owned)throw new TaskError('bot_pr_identity_changed','waiting_permission',`PR #${pr.number} 没有对应的机器人归属记录。`);
  if(String(pr.id)!==owned.pr_id)stop('bot_pr_identity_changed','waiting_permission',`PR #${pr.number} 的标识与已登记的 PR ${owned.pr_id} 不一致。`);
  if(String(pr.user?.id)!==owned.author_id||owned.author_id!==actorId)stop('bot_pr_author_changed','waiting_permission',`PR #${pr.number} 的作者与登记作者或当前机器人账号不一致。`);
  if(String(pr.head?.repo?.id)!==owned.head_repository_id||owned.head_repository_id!==repositoryId)stop('bot_pr_head_repository_changed','waiting_permission',`PR #${pr.number} 的来源仓库与登记仓库 ${owned.head_repository_id} 或目标仓库 ${repositoryId} 不一致。`);
  if(pr.head?.ref!==owned.branch)stop('bot_pr_branch_changed','waiting_permission',`PR #${pr.number} 的来源分支已变化：预期 ${owned.branch}，当前 ${pr.head?.ref}。`);
}
