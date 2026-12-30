import {createHash} from 'node:crypto';
import type {AgentSpec,AgentServices} from '../agent/runtime.js';
import type {Row} from '../storage/database.js';
import {randomId,type Json} from '../core/security.js';
import {stop,TaskError} from '../agent/common.js';
import {roleHarness} from '../roles/harness.js';
import {SubmissionError} from '../roles/submission-error.js';
import {harnessAccess} from './access.js';
import type {AssistantComputer} from '../service-roles/assistant-computers.js';
import type {MediaTurn} from '../channels/media.js';
import type {IncomingBatch,TurnMessages} from '../channels/turn-messages.js';
import type {PiServiceTurn} from '../agent/pi.js';
import {chatContextBytes} from '../agent/tool-context.js';
import {staySilentName} from '../service-roles/stay-silent.js';
import {traceEvent} from '../tasks/trace.js';
import { callbackWrites } from '../roles/role-run.js';
import { deleteServiceHarnessSession, startServiceHarnessTurn, withServiceHarnessTurn } from '../service-roles/repo.js';
import {configuredRedactor} from '../core/redaction.js';
import {progressText,serviceProgressReader,type ServiceProgress} from './service-progress.js';
import {isPaused,maintenanceResumeMessage,safeShutdown} from '../maintenance/safe-shutdown.js';
import {scrubProfileData} from '../identity/profile/isolation.js';

/** Incremental session feeding hooks for persistent group Pi sessions (#1508):
 * warm turns feed only messages and edit/recall notices since the persisted cursor, while missing session files
 * fall back lazily to a full cold-start prompt at `boundary('start')`. */
export interface ServiceTurnIncremental {
 /** Build the turn prompt given persisted harness state (warm incremental when resuming, cold start otherwise). */
 prompt: (state:Record<string,any>)=>string|Promise<string>;
 /** Prepare cursor/revision state for a maintenance-paused native resume without consuming unseen edit/recall revisions. */
 resume?: (state:Record<string,any>)=>string|Promise<string>;
 /** Rebuild a full cold-start prompt when a persisted Pi session file is missing on disk (`recovery !== 'native_resume'`). */
 coldPrompt: (recovery?:string)=>string|Promise<string>;
 /** Incremental edit/recall notices observed since the prompt or previous steer (injected via Pi steer without wiping the session). */
 steerNotices: ()=>string[];
 /** The notices as of now, for a step that can wait for them (a tool boundary): the edits committed before it are read. */
 noticesNow?: ()=>Promise<string[]>;
 /** Updated cursor to persist onto `service_harness_sessions.state` when the turn completes cleanly. */
 cursor: (meta:{resumedNative:boolean})=>Record<string,any>;
}

/**
 * What a service assistant's turn does around its model requests, for a driver that declares `steered_turns` (Pi, #1253).
 * The other harnesses run their turn with a `finish` tool and ignore it.
 */
export interface ServiceTurnControl {
 /** The answer as the model writes it, for the console's provisional text. Writing it pauses merging. */
 text?: (delta:string)=>Promise<void>;
 /** Messages that arrive during the turn (#458): merged after the prompt and after each tool batch. */
 incoming?: TurnMessages;
 /** A merged batch, so the caller knows whether the turn must now answer. */
 merged?: (batch:IncomingBatch)=>void;
 /** The request's source. When its version changes (an edit), the session ends and the turn starts again from prompt().
  * `seen` is the version the turn's prompt was built from. */
 source?: {version:()=>unknown;prompt:()=>string|Promise<string>;seen:unknown};
 /** Incremental session feeding + non-destructive edit/recall steer notices for persistent group Pi sessions (#1508). */
 incremental?: ServiceTurnIncremental;
 /** Answers a stay_silent call (#489) when the turn offers that tool. A silent answer ends the turn without a reply. */
 silence?: (args:unknown)=>Json|Promise<Json>;
 /** The session's own work as it happens (#1296): native tool calls, model steps, compaction and restarts, bounded and
  * redacted. Called only while the session runs; the caller decides what it records. */
 progress?: (progress:ServiceProgress)=>void;
 /** This turn continues one paused for maintenance (#1463): its bound session reopens with a short continue message. */
 resume?: boolean;
 /** false for a timer's turn, which runs to its end during a safe shutdown instead of pausing: its run is not resumable. */
 pausable?: boolean;
 /** Run this turn in an isolated ephemeral session: unique binding scope, in-memory Pi transcript with no HOME session
  * files, and cleanup of the temporary `service_harness_sessions` / `service_harness_events` / `service_role_operations`
  * rows plus task workspace directory once the turn ends. */
 ephemeral?: boolean;
}
// Thrown within an attempt whose source changed; serviceHarnessTurn catches it and starts again, it never ends a turn.
const sourceEdited='service_turn_source_edited';

/** Non-project assistants connect to the same drivers, using the conversation owner's computer, never a random project. */
export async function serviceHarnessTurn(
 spec:AgentSpec<string>,services:AgentServices,role:Row,computer:AssistantComputer|undefined,scope:string,media?:Pick<MediaTurn,'takeToolImages'>,control?:ServiceTurnControl,
):Promise<string>{
 if(!computer)return stop('harness_environment_required','waiting_environment','所选 Harness 需要助手会话运行环境。');
 const driver=roleHarness(String(role.harness)),digest=(v:string)=>createHash('sha256').update(v).digest('hex');
 const ephemeral=Boolean(control?.ephemeral);
 const bindingScope=ephemeral?`${scope}:ephemeral:${spec.task.id}:${randomId()}`:scope;
 const binding=digest(bindingScope+':'+role.id+':'+role.revision);
 const turnId=spec.task.id+':'+binding;
 await spec.guard();
 const held=await startServiceHarnessTurn(spec.store,binding,String(role.id),turnId,{ephemeral}),writes=callbackWrites(spec.store);
 let state=JSON.parse(held.state);
 spec={...spec,task:{...spec.task,id:turnId,service_session_id:binding}};
 const workspaceId=digest('workspace:'+binding).slice(0,48);
 const save=(value:Record<string,any>)=>{
  if(ephemeral)return;
  state=scrubProfileData(spec.redactor.clean(value));
  const encoded=JSON.stringify(state);
  writes.write(()=>withServiceHarnessTurn(spec.store,binding,turnId,async()=>{
   await spec.store.pg.sql`UPDATE service_harness_sessions SET state=${encoded},updated_at=${Date.now()} WHERE id=${binding}`;
  }));
 };
 const guard=async()=>{
  await writes.flush();
  await spec.guard();
  await withServiceHarnessTurn(spec.store,binding,turnId,async()=>{});
 };
 // A turn on a steering driver (Pi): merged messages, streamed text, a restart after an edit and stay_silent as its ending.
 const steered=driver.steered_turns?control:undefined;
 const attempt=async(prompt:string,version:unknown):Promise<string>=>{
  // A session kept from earlier turns holds the source as it was then; after an edit or a recall it is not continued.
  if(steered?.source&&state.harness&&!Object.is(state.source_version??null,version??null))save({});
  // The workspace and runtime callbacks are synchronous: their events are recorded one after another, in the order they
  // came, and the turn waits for them before it ends.
  let recorded:Promise<unknown>=Promise.resolve();
  const record=(data:any)=>{const at=new Date();recorded=recorded.then(()=>traceEvent(spec.store,spec.task.id,'harness_event',data,undefined,'framework',[],at));recorded.catch(()=>{});};
  const workspace=await computer.sessionWorkspace(spec.task,workspaceId,spec.redactor,record);
  const egress=computer.egress??true;
  const token=randomId();spec.redactor.add(token);
  // Nothing done on the old source counts: no tool runs, no answer or silence is accepted (a response to an older projection
  // authorizes nothing). A silence already accepted stands: the turn ends right after it.
  let silenced=false;
  let initialIncoming:string[]=[];
  let usedColdFallback=false;
  const resumingNative=Boolean(!ephemeral&&steered?.resume&&state.harness===driver.id&&typeof state.sessionId==='string');
  const edited=()=>{if(steered?.source&&!Object.is(steered.source.version(),version))throw new TaskError(sourceEdited,'retry_wait');};
  const merge=():string[]=>{const added=steered?.incoming?.take(chatContextBytes);if(!added)return [];steered!.merged?.(added);return [JSON.stringify(added.content)];};
  const service:PiServiceTurn|undefined=steered&&{
   steer:()=>{edited();const incoming=merge();initialIncoming=incoming;const notices=steered.incremental?steered.incremental.steerNotices():[];return [...incoming,...notices];},
   boundary:async(stage?:string,recovery?:string)=>{
    edited();
    if(stage==='start'){
     if(steered.incremental){
      usedColdFallback=true;
      const cold=await steered.incremental.coldPrompt(recovery);
      const more=merge();
      const notices=await (steered.incremental.noticesNow?.()??steered.incremental.steerNotices());
      return {prompt:cold,messages:[...initialIncoming,...more,...notices]};
     }
     return {messages:[...initialIncoming,...merge()]};
    }
    steered.incoming?.resume();
    // A tool boundary can wait: messages queued while admission was closed join before the ones that arrived after.
    await steered.incoming?.ready?.();
    const incoming=merge();
    const notices=steered.incremental?await (steered.incremental.noticesNow?.()??steered.incremental.steerNotices()):[];
    return {messages:[...incoming,...notices]};
   },
   text:async delta=>{steered.incoming?.pause();await steered.text?.(delta);},
   // The answer closes merging, a response with tool calls opens it again for the next request.
   responded:toolCalls=>{if(toolCalls)steered.incoming?.resume();else steered.incoming?.pause();},
   retry:async retry=>{await spec.onModelRetry?.({retry:retry.retry,retries:retry.retries,code:'model_unavailable',...(retry.error?{detail:retry.error}:{}),delay_ms:retry.delay_ms,request_id:'pi'});},
  };
  // What the session does on the computer reaches the conversation as progress (#1296), cleaned as anything shown to a person.
  const read=steered?.progress&&serviceProgressReader(text=>progressText(text,[spec.redactor,configuredRedactor(spec.store)]));
  const onHarnessEvent=read?(event:{type:string;[key:string]:unknown})=>{
   spec.onHarnessEvent?.(event);
   // Progress is a view of the turn: a failure to read or record it never ends the turn.
   try{const progress=read(event);if(progress)steered!.progress!(progress);}catch{}
  }:spec.onHarnessEvent;
  // A steered turn answers in text, so the answer streams; it ends silently only through stay_silent.
  const silent=!!steered?.silence&&(spec.tools??[]).some(t=>t.function.name===staySilentName);
  const assistantSsh=spec.assistantSsh?{
   ...spec.assistantSsh,
   live:()=>!silenced&&(!steered?.source||Object.is(steered.source.version(),version))&&spec.assistantSsh!.live(),
  }:undefined;
  const assistantSecrets=spec.assistantSecrets?{
   ...spec.assistantSecrets,
   live:()=>!silenced&&(!steered?.source||Object.is(steered.source.version(),version))&&spec.assistantSecrets!.live(),
  }:undefined;
  const finishTool={type:'function',function:{name:'finish',description:'Finish this conversational turn. This does not accept or complete a business task.',parameters:{type:'object',properties:{message:{type:'string'}},required:['message'],additionalProperties:false}}};
  const current:AgentSpec<string>={...spec,adapter:undefined,prompt,guard,tools:[...(spec.tools??[]).filter(t=>t.function.name!=='finish'),...(steered?[]:[finishTool])],
   ...(assistantSsh?{assistantSsh}:{}),
   ...(assistantSecrets?{assistantSecrets}:{}),
   execute:async(name:string,args:any)=>{await guard();edited();return spec.execute?.(name,args);},
   ...(media?{takeToolImages:(name,observation)=>media.takeToolImages(name,observation)}:{}),
   finish:steered?(silent?{name:staySilentName,validate:async args=>{
    edited();const result=await steered.silence!(args);
    if(result.error)throw new SubmissionError(String(result.error),{detail:result.detail});
    silenced=true;return '';
   }}:undefined):{name:'finish',validate:args=>{if(typeof args?.message!=='string')throw new Error('invalid_reply');return args.message;}},onTurnEnd:turn=>turn.text,
   roleWorkspace:workspace,containerOptions:{...spec.containerOptions,manager:workspace.manager,egress,...(typeof computer.defaultCwd==='string'&&computer.defaultCwd?{nativeCwd:computer.defaultCwd}:{})},onHarnessEvent,
   harnessSessionKey:binding,
   harnessAccess:harnessAccess(JSON.parse(role.permissions??'{}'),egress,null,{read:!!spec.tools?.some(t=>t.function.name==='read_file'),write:!!spec.tools?.some(t=>t.function.name==='write_file'),commands:!!spec.tools?.some(t=>t.function.name==='run_command')}),
   harnessState:{value:state,save:value=>{
    if(steered?.source&&value.harness){save({...value,source_version:version??null});return;}
    if(steered?.incremental&&value.harness){
     const sameSession=Boolean(state.sessionId&&value.sessionId&&state.sessionId===value.sessionId);
     save(sameSession&&state.cursor?{...value,cursor:state.cursor}:value);
     return;
    }
    save(value);
   }},
   runAccess:{token,check:presented=>{if(presented!==token)stop('run_token_invalid','failed');},verify:async presented=>{
    if(presented!==token)stop('run_token_invalid','failed');
    await guard();edited();
   }},
   runContext:()=>({protocol:'bot.role-run/1',candidate_ref:null,task_id:null,conversation_id:binding,assignment_id:binding,run_id:String(spec.task.trace_run_id??spec.task.id),tenant_id:'service',project_id:'service',principal_ref:'service:'+role.id,source_ref:'conversation:'+binding,configuration_snapshot_ref:'service:'+role.revision,lease_epoch:1,contract_revision:0,policy_revision:'service:'+role.revision,role_revision:String(role.revision),harness_revision:driver.version,skill_revisions:spec.harnessSkillRevisions??[],...(spec.harnessSkillSet?{skill_set_hash:spec.harnessSkillSet.setHash}:{}),model_revision:String(spec.model?.version??1),budget:{policy_ref:'entry-default',accounting:'per_run',max_turns:null,max_output_tokens:null,max_total_tokens:null,max_model_requests:null,max_tool_calls:null,max_wall_ms:null,max_concurrency:1},execution_context:{role_instance_id:binding,role:String(role.id),kind:'controller',environment_profile:'assistant'}}),
   // Safe shutdown (#1463): a Pi turn pauses at its next model request; continued, it reopens its session with a short message.
   ...(steered&&steered.pausable!==false?{pause:{requested:()=>safeShutdown.pausing,onLimit:(cut:()=>void)=>safeShutdown.onLimit(cut),onPause:(listener:()=>void)=>safeShutdown.onPause(listener)}}:{}),
   ...(resumingNative?{resumeMessage:maintenanceResumeMessage}:{}),
   pi:{workspace,key:'service:'+binding+':'+randomId(),resume:false,...(ephemeral?{ephemeral:true}:{}),runtime:{version:driver.version,report:event=>record({type:'runtime',...event})},...(service?{service}:{})},
  };
  if(driver.prepare)await driver.prepare(current);
  await traceEvent(spec.store,spec.task.id,'harness_session',{binding,harness:driver.id,workspace_id:workspaceId,access:current.harnessAccess});
  const nativeServices:AgentServices={...services,guard,request:async(body,id,onToken,onFinish,options)=>{
   await guard();edited();
   return services.request(body,id,onToken,onFinish,{...options,harnessTools:true});
  }};
  try{
   // A model request made after an edit is refused, and the Pi runner ends the turn on that refusal
   // (model_response_invalid): the edit, not the failure it caused, decides that the turn starts again.
   const text=await driver.adapter(current)(nativeServices).catch(error=>{if(!silenced&&!isPaused(error))edited();throw error;});
   await recorded;await guard();
   if(!silenced)edited();
   if(!ephemeral&&steered?.incremental&&state.harness)save({...state,cursor:steered.incremental.cursor({resumedNative:resumingNative&&!usedColdFallback})});
   await writes.flush();
   return text;
  }finally{await recorded.catch(()=>{});await writes.settle();await workspace.release(false,{remove:ephemeral});}
 };
 try{
  const resumingIncremental=Boolean(!ephemeral&&steered?.resume&&state.harness===driver.id&&typeof state.sessionId==='string');
  let prompt=steered?.incremental
   ?(resumingIncremental&&steered.incremental.resume?await steered.incremental.resume(state):await steered.incremental.prompt(state))
   :spec.prompt,version=steered?.source?.seen;
  for(;;){
   try{return await attempt(prompt,version);}
   catch(error){
    if(!(error instanceof TaskError&&error.code===sourceEdited))throw error;
    // The request was edited: a new session answers the edited request, never the one built on the old request, and the
    // messages merged so far are offered to it again.
    await traceEvent(spec.store,spec.task.id,'harness_event',{type:'source_edited'});
    try{steered!.progress?.({kind:'notice',notice:'restarted'});}catch{}
    // The version is read first: an edit made while the context is rebuilt starts the turn once more.
    save({});version=steered!.source!.version();prompt=await steered!.source!.prompt();await steered!.incoming?.refresh?.();
   }
  }
 }finally{
  if(ephemeral){
   await writes.settle();
   await deleteServiceHarnessSession(spec.store,binding,turnId).catch(error=>{
    console.warn(`[service-session] failed to clean up ephemeral harness session ${binding}:`,error instanceof Error?error.message:String(error));
   });
  }
 }
}
