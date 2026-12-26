import { taskWorktree } from '../projects/worktrees.js';
import { latestDevCompletion, latestRoleCandidate } from './schedule.js';
import { roundHistoryFloor } from './nomination.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {Workspace} from '../agent/workspace.js';
import {randomId} from '../core/security.js';
import {traceEvent} from '../tasks/trace.js';
import { roleHarness, runsInTaskCheckout } from './harness.js';
import {stop} from '../agent/common.js';
import type {Row} from '../storage/database.js';
import type {PiConversation} from '../agent/pi.js';
import type {RoleRunOptions} from './run.js';
import { updateTaskRoleInstance } from './repo/runtime.js';
import { steeringConversation } from '../tasks/steering.js';

async function observerSnapshot(workspace:Workspace) {
 const pinned=await latestRoleCandidate(workspace.store,workspace.task.id);
 if(pinned?.kind==='code')return {local_sha:pinned.commit_sha,tree_sha:pinned.tree_hash};
 const floor=await roundHistoryFloor(workspace.store,workspace.task);
 const snapshot=(await latestDevCompletion(workspace.store,String(workspace.task.id),floor))?.source_snapshot;if(snapshot)return {local_sha:snapshot.commit_sha,tree_sha:snapshot.tree_hash};
 return workspace.artifact('role-source:'+randomId());
}
/**
 * On-demand read-only git worktree checkout of a commit when multiple readers need independent working trees from the
 * project computer's shared git store (`repo.git`). Never copies or clones a task directory.
 */
export async function candidateCheckout(source:Pick<Workspace,'store'|'manager'|'task'|'redactor'|'guard'|'log'>,sha:string,tree:string,_key?:string){
 const space=new Workspace(source.store,source.manager,{...source.task,workspace_id:randomId()},source.redactor,source.guard,source.log);
 const worktree=await space.observe(source.task,sha,tree);
 if(!worktree){await space.release(false);return null;}
 return {space,worktree_id:worktree.id,release:async()=>{await space.release(false);await space.releaseWorktree('reader_finished');}};
}
/**
 * Roles within the same task share `workspace` directly in place so dependencies (`node_modules`), build caches and test
 * artifacts produced by `dev` remain available to `test`, `reviewer`, `ux` and `qa` without re-cloning.
 */
export function roleWorkspaces(workspace:Workspace,conversation?:PiConversation|(()=>PiConversation|undefined)){
 const context=new AsyncLocalStorage<{space:Workspace;role:string;run_id?:string;observer?:{local_sha:string;tree_sha:string}}>();
 let fallback=workspace;
 const setActive=(space:Workspace)=>{const current=context.getStore();if(current)current.space=space;else fallback=space;};
 const activeWorktree=async()=>(await taskWorktree(workspace.store,workspace.task))?.worktree_id??null;
 return {
  get runId(){return context.getStore()?.run_id??workspace.task.trace_run_id;},
  bindRun:(id:string)=>{const current=context.getStore();if(current)current.run_id=id;},
  get current(){return context.getStore()?.space??fallback;},
  get role(){return context.getStore()?.role??workspace.task.active_role;},
  withObservers:async<R>(work:()=>Promise<R>)=>{const observer=await observerSnapshot(workspace);return context.run({space:workspace,role:'manager',observer},work);},
  withRole:<R>(role:string,work:()=>Promise<R>)=>context.run({space:workspace,role,observer:context.getStore()?.observer},work),
  snapshot:async()=>workspace.artifact('role-output:'+randomId()),
  async prepare(role:string){
   setActive(workspace);
   const snapshot=role==='dev'?await workspace.artifact('role-source:'+randomId()):(context.getStore()?.observer??await observerSnapshot(workspace));
   const worktreeId=await activeWorktree();
   await traceEvent(workspace.store,workspace.task.id,'role_candidate',{role,version:snapshot.tree_sha,sha:snapshot.local_sha,workspace_id:workspace.task.workspace_id,...(worktreeId?{worktree_id:worktreeId}:{})},workspace.task.trace_run_id);
   return undefined;
  },
  controller:roleBackendWorkspace(workspace,conversation),
  worker:roleBackendWorkspace(()=>context.getStore()?.space??fallback,conversation),
 };
}

/** The runner's view of a Pi session in one workspace; null when that workspace or session no longer exists. */
async function piState(space:Workspace){try{const state=typeof (space as any).deliver==='function'?await space.deliver({type:'workspace_agent_poll',offset:0}):await space.call(`roles:probe:${randomId()}`,{type:'workspace_agent_poll',offset:0});return state.error?null:state;}catch{return null;}}
// The runtime report is a synchronous callback: its write is returned for a caller that waits on it, and marked handled
// so that one that does not never sees an unhandled rejection.
const report=(space:Workspace,instance:Row,expected:string,recovery:string)=>(runtime:any)=>{
 const recorded=traceEvent(space.store,space.task.id,'harness_started',{harness:'pi',package:runtime.package,version:runtime.version,expected_version:expected,node:runtime.node,instance_id:instance.id,role:instance.role,workspace_id:space.task.workspace_id,recovery},space.task.trace_run_id);
 recorded.catch(()=>{});return recorded;};
const computerEgress=(environment:any)=>typeof environment?.computer?.egress==='boolean'?environment.computer.egress:environment?.computer?.network_policy==='internet egress';
/**
 * A Pi session lives in a separate empty workspace. Backends with native task tools start in the active checkout.
 */
export function roleBackendWorkspace(workspaceOrGetter:Workspace|(()=>Workspace),conversation?:PiConversation|(()=>PiConversation|undefined),options?:{ephemeral?:boolean}):NonNullable<RoleRunOptions['prepare']>{
 return async(instance,resolved)=>{
  const workspace=typeof workspaceOrGetter==='function'?workspaceOrGetter():workspaceOrGetter;
  const ephemeral=options?.ephemeral===true;
  if(runsInTaskCheckout(roleHarness(resolved.snapshot.harness.id))){
   // The CLI works in the checkout with its own file tools, so the task's worktree is bound before it starts (#769).
   const ready=await workspace.ensure?.()??{};if(ready.error)stop('workspace_unavailable','waiting_environment',ready.message);
   let egress=false;
   try{const env=await workspace.manager.call('GET','/v1/projects/'+workspace.task.repository_id);egress=computerEgress(env);}catch{}
   return {roleWorkspace:workspace,containerOptions:{manager:workspace.manager,egress}};
  }
  if(resolved.snapshot.harness.id!=='pi')return;
  const {store,task}=workspace,runtime=instance.runtime?JSON.parse(instance.runtime):null;
  const [last]=ephemeral?[]:await store.pg.sql`SELECT status FROM task_runs WHERE role_instance_id=${String(instance.id)} ORDER BY seq DESC LIMIT 1`;
  let space:Workspace|undefined,resume=false;
  if(!ephemeral&&runtime?.guidance_retired&&runtime.workspace_id){
   // Retiring a protocol also retires its live runner, which may otherwise wait forever on an obsolete mailbox.
   const previous=new Workspace(store,workspace.manager,{...task,workspace_id:runtime.workspace_id},workspace.redactor,workspace.guard,workspace.log);
   await previous.release(false);
  }
  // Only a run interrupted by a control-plane crash can leave a session to reattach. A cancelled or failed run released its
  // workspace; its next run is rebuilt from task records, never reported as native resume. Ephemeral control-decision
  // sub-sessions never reattach to or overwrite the main instance workspace.
  if(!ephemeral&&!runtime?.guidance_retired&&String(instance.role)!=='qa'&&runtime?.workspace_id&&runtime.generation===task.generation&&last?.status==='interrupted'){
   const previous=new Workspace(store,workspace.manager,{...task,workspace_id:runtime.workspace_id},workspace.redactor,workspace.guard,workspace.log);
   // Only a session still running is reattached. One that already ended is rebuilt from task records: its submission
   // may be stale by now, and the delegations it made are reused from their durable results.
   const state=await piState(previous);if(state?.state==='running'){space=previous;resume=true;}
  }
  if(!space){
   space=new Workspace(store,workspace.manager,{...task,workspace_id:randomId()},workspace.redactor,workspace.guard,workspace.log);
   const ready=await space.call('backend:init:'+space.task.workspace_id,{type:'workspace_init'});if(ready.error)stop('controller_workspace_unavailable','waiting_environment','无法在项目电脑上准备 Agent 后端会话工作区。');
   if(!ephemeral)await updateTaskRoleInstance(store,task,instance.id,
    {runtime:JSON.stringify({workspace_id:space.task.workspace_id,generation:task.generation,created_at:new Date().toISOString()})},instance.sequence);
  }
  const live=space;
  const inheritedConversation=typeof conversation==='function'?conversation():conversation;
  const liveConversation=ephemeral?inheritedConversation:steeringConversation(store,task,String(instance.role),inheritedConversation);
  let egress=false;try{egress=computerEgress(await workspace.manager.call('GET','/v1/projects/'+task.repository_id));}catch{}
  return {roleWorkspace:workspace,containerOptions:{manager:workspace.manager,egress},pi:{workspace:live,...(liveConversation?{conversation:liveConversation}:{}),resume,key:'pi:'+live.task.workspace_id,runtime:{version:resolved.snapshot.harness.version,report:report(live,instance,resolved.snapshot.harness.version,resume?'native_resume':'new_session')}},release:()=>live.release(false)};
 };
}
/** Compatibility name: controllers use the same backend preparation as every other role. */
export const controllerWorkspace = roleBackendWorkspace;
