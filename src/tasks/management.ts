import type { Store, Row } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { assertCurrent, authorize, narrowActor, resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import { projectCapabilities, explicitDelegationCapabilities } from '../identity/storage.js';
import { fail, digest } from '../core/security.js';
import { currentRoleConfiguration, liveRoleConfiguration, type RoleConfiguration } from '../roles/definition.js';
import { githubReadScopes, githubWriteTier, resourceAllowed, narrowPermissions, permitsTool, type RolePermissions, type TierHolder } from '../roles/permissions.js';
import { lowestTier, type WriteTier } from '../projects/ceiling.js';
import { taskConfiguration, taskPermissions } from './configuration.js';
import { taskEndpointDescription, taskEndpoints } from './endpoints.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { oldRow, oldRows } from './repo/shape.js';
import { guardStates } from './guard-state.js';

const executingPolicy=new AsyncLocalStorage<{store:Store;task:string;role:string;policies:RolePermissions[]}>();
/** Run-local authority survives async tool calls without sharing the mutable task's active_role between parallel readers. */
export function withTaskPermissions<T>(store:Store,task:Row,role:string,policies:RolePermissions[],run:()=>T):T {
  return executingPolicy.run({store,task:String(task.id),role,policies:policies.map(p=>({...p}))},run);
}

export interface TaskCaller {
  readonly kind: 'operator' | 'event' | 'role'; readonly project_id: string; readonly role: string | null;
  readonly principal_id: string | null; readonly conversation_id: string | null; readonly source_message: string | null;
  readonly source_task_id: string | null; readonly source_run_id: string | null; readonly owner_key: string;
  readonly permissions: RolePermissions | null; readonly config_revision: number; readonly authorization_revision: number | null;
  readonly principal_capabilities: readonly string[] | null;
}
// `guard` runs synchronously wherever the caller is checked; `check`, when given, is the part that reads PostgreSQL (a chat
// grant's audience, for example), run by the task commands before they act (checkTaskCaller).
interface Trust { store: Store; guard: () => void; check?: () => Promise<void>; actor?: ActorContext; user?: Actor; }
// Model arguments and deserialized snapshots cannot manufacture this in-process authority.
const issued = new WeakMap<TaskCaller, Trust>();
const sourceGuards = new WeakMap<Store, (origin: Row) => void | Promise<void>>();
export function taskSourceGuard(store: Store, guard: (origin: Row) => void | Promise<void>): void { sourceGuards.set(store, guard); }
const enabledRole = (config: RoleConfiguration, role: string) => config.roles.find(r => r.role_id === role && r.enabled);
const roleOf = async (s: Store, project: string, role: string) => enabledRole(await currentRoleConfiguration(s, project), role);
function issue(store: Store, data: Omit<TaskCaller, 'owner_key' | 'principal_capabilities'>, trust: Omit<Trust, 'store'>): TaskCaller {
  const owner_key = JSON.stringify([data.kind, data.project_id, data.principal_id, data.conversation_id, data.role]);
  const principal_capabilities = trust.actor ? [...projectCapabilities, ...explicitDelegationCapabilities].filter(cap => {
    try { authorize(trust.actor!, cap, { project_id: data.project_id }); return true; } catch (error) { if ((error as any).code !== 'capability_forbidden') throw error; return false; }
  }) : null;
  const caller = Object.freeze({ ...data, permissions: data.permissions ? Object.freeze({ ...data.permissions }) : null,
    principal_capabilities: principal_capabilities ? Object.freeze(principal_capabilities) : null, owner_key });
  issued.set(caller, { store, ...trust }); return caller;
}
/** Trusted adapters supply the role, principal and source. None of these fields are accepted by task tools. */
export async function roleTaskCaller(store: Store, project: string, role: string, source: {
  actor?: ActorContext; conversation_id?: string; source_message?: string; source_task_id?: string; source_run_id?: string; allowed_tools?: readonly string[]; allowed_capabilities?: readonly string[]; guard: () => void; check?: () => Promise<void>;
}): Promise<TaskCaller> {
  const config = await currentRoleConfiguration(store, project);
  source.guard(); const actor = source.actor && source.allowed_capabilities ? narrowActor(source.actor, [...source.allowed_capabilities]) : source.actor;
  if (actor) { assertCurrent(actor); authorize(actor, 'tasks.read', { project_id: project }); }
  const definition = config.roles.find(r => r.role_id === role && r.enabled);
  if (!definition) return fail(403, 'task_role_unavailable');
  return issue(store, { kind: 'role', project_id: project, role, principal_id: source.actor?.principal_id ?? null,
    conversation_id: source.conversation_id ?? null, source_message: source.source_message ?? null,
    source_task_id: source.source_task_id ?? null, source_run_id: source.source_run_id ?? null,
    permissions: source.allowed_tools ? narrowPermissions(definition.permissions,source.allowed_tools) : definition.permissions, config_revision: config.revision, authorization_revision: source.actor?.authorization_revision ?? null },
    { guard: source.guard, check: source.check, actor });
}
/** The human console keeps its existing project-management grant; it is not an impersonated employee role. */
export async function operatorTaskCaller(store: Store, user: Actor, project: string): Promise<TaskCaller> {
  const config = await currentRoleConfiguration(store, project);
  const guard = () => {
    if (user.context) authorize(user.context, 'tasks.write', { project_id: project });
    else if (user.role !== 'super_admin' && !user.repositories.includes(project)) fail(403, 'repository_forbidden');
  };
  guard(); return issue(store, { kind: 'operator', project_id: project, role: null, principal_id: user.context?.principal_id ?? null,
    conversation_id: null, source_message: null, source_task_id: null, source_run_id: null, permissions: null,
    config_revision: config.revision, authorization_revision: user.context?.authorization_revision ?? null }, { guard, actor: user.context, user });
}
/** Event eligibility/object/head/development approval stays in its adapter; final role checks are shared. */
export async function eventTaskCaller(store: Store, project: string, event: string, guard: () => void = () => {}): Promise<TaskCaller> {
  const config = await currentRoleConfiguration(store, project), role = config.roles.find(r => r.role_id === 'manager' && r.enabled);
  if (!role) return fail(403, 'task_role_unavailable');
  return issue(store, { kind: 'event', project_id: project, role: role.role_id, principal_id: null, conversation_id: null,
    source_message: event, source_task_id: null, source_run_id: null, permissions: role.permissions, config_revision: config.revision, authorization_revision: null }, { guard });
}
/** The asynchronous part of a caller's live source check (see Trust); a caller without one passes. */
export async function checkTaskCaller(store: Store, caller: TaskCaller): Promise<void> {
  const trust = issued.get(caller); if (trust?.store === store) await trust.check?.();
}
/**
 * The synchronous part of assertTaskSource, against the project's role configuration as the caller last read it
 * (currentRoleConfiguration): for a synchronous check between reads, such as a run token's.
 */
export function checkTaskSource(store: Store, caller: TaskCaller, config: RoleConfiguration): void {
  const trust = issued.get(caller); if (!trust || trust.store !== store) return fail(403, 'task_caller_untrusted');
  trust.guard();
  if (trust.actor) { assertCurrent(trust.actor); authorize(trust.actor, 'tasks.read', { project_id: caller.project_id }); }
  if (caller.role && !enabledRole(config, caller.role)) fail(403, 'task_role_unavailable');
}
/** A conversation may answer without task-management authority; it still needs a trusted live source. */
export async function assertTaskSource(store: Store, caller: TaskCaller): Promise<void> {
  const trust = issued.get(caller); if (!trust || trust.store !== store) return fail(403, 'task_caller_untrusted');
  checkTaskSource(store, caller, await currentRoleConfiguration(store, caller.project_id));
}
export async function assertTaskCaller(store: Store, caller: TaskCaller, write = false, tool = write ? 'manage_task' : 'read_managed_task'): Promise<void> {
  await assertTaskSource(store, caller); const trust = issued.get(caller)!;
  if (trust.actor) {
    assertCurrent(trust.actor);
    if (caller.kind === 'operator') authorize(trust.actor, write ? 'tasks.write' : 'tasks.read', { project_id: caller.project_id });
    else if (write) {
      try { authorize(trust.actor, 'tasks.manage_own', { project_id: caller.project_id }); }
      catch (error) { if ((error as any).code !== 'capability_forbidden') throw error; authorize(trust.actor, 'tasks.write', { project_id: caller.project_id }); }
    }
  }
  if (caller.role) {
    const current = await roleOf(store, caller.project_id, caller.role);
    // The retired employee-conversation adapter keeps its owner-scoped compatibility entry. Task role runs
    // always carry source_task_id, so they cannot use this entry to escape the management/delegation grant.
    const required = caller.kind === 'event' || !caller.source_task_id && caller.conversation_id ? 'read_managed_task' : tool;
    if (!current || !caller.permissions || !permitsTool(caller.permissions, required) || !permitsTool(current.permissions, required)) fail(403, 'task_management_forbidden');
  }
}
export function taskCallerActor(store: Store, caller: TaskCaller): ActorContext | undefined {
  const trust = issued.get(caller); if (!trust || trust.store !== store) return fail(403, 'task_caller_untrusted');
  return trust.actor;
}
export async function taskExecutor(store: Store, caller: TaskCaller, requested?: string | null): Promise<string | null> {
  await assertTaskCaller(store, caller, true);
  // Explicit null requests Task Manager team mode (`executor_role = null`), which delegates across project roles.
  if (requested === null) {
    if (caller.role && caller.kind !== 'operator') {
      const source = await roleOf(store, caller.project_id, caller.role);
      if (caller.permissions?.delegation !== 'allow' || source?.permissions.delegation !== 'allow') fail(403, 'task_delegation_forbidden');
    }
    return null;
  }
  const executor = requested ?? caller.role;
  // A human API call has no calling role and retains the existing project-team entry.
  if (!executor) return null;
  const target = await roleOf(store, caller.project_id, executor);
  if (!target || target.kind === 'evaluator') return fail(403, 'task_executor_unavailable');
  if (executor !== caller.role && caller.kind !== 'operator') {
    const source = await roleOf(store, caller.project_id, caller.role!);
    if (caller.permissions?.delegation !== 'allow' || source?.permissions.delegation !== 'allow') fail(403, 'task_delegation_forbidden');
  }
  return executor;
}
export async function assertManagedTask(store: Store, caller: TaskCaller, id: string, write = false): Promise<Row> {
  await assertTaskCaller(store, caller, write);
  const sql = store.pg.sql;
  const [task] = oldRows(await sql`SELECT * FROM tasks WHERE id=${id} AND repository_id=${caller.project_id}`);
  if (!task) return fail(404, 'task_not_found');
  if (caller.kind === 'operator' || caller.kind === 'event') return task;
  const [origin] = await sql`SELECT owner_key FROM task_origins WHERE task_id=${id}`;
  // A worker's live assignment grants evidence access, never authority to change its enclosing task.
  const controller = (await roleOf(store, caller.project_id, caller.role!))?.kind === 'controller';
  const assigned = (!write || controller) && caller.source_task_id === id && caller.source_run_id && (await sql`
    SELECT 1 FROM task_runs WHERE id=${caller.source_run_id} AND task_id=${id} AND role=${caller.role!} AND status='running'`).length > 0;
  const familyRead=!write&&caller.source_task_id&&caller.source_run_id&&(await sql`
    SELECT 1 FROM task_runs r WHERE r.task_id=${caller.source_task_id} AND r.id=${caller.source_run_id} AND r.role=${caller.role!} AND r.status='running' AND (
      EXISTS(SELECT 1 FROM task_children c WHERE (c.parent_id=${id} AND c.child_id=r.task_id) OR (c.child_id=${id} AND c.parent_id=r.task_id)) OR
      EXISTS(SELECT 1 FROM task_children a JOIN task_children b ON a.parent_id=b.parent_id WHERE a.child_id=r.task_id AND b.child_id=${id}))`).length > 0;
  if (origin?.owner_key !== caller.owner_key && !assigned&&!familyRead) return fail(403, 'task_not_owned');
  return task;
}
/**
 * Every entry creates/attaches through this boundary; its callback retains the work type's original validation and records.
 * The callback runs in the boundary's PostgreSQL transaction, so the task and its origin commit together.
 */
export async function createManagedTask(store: Store, caller: TaskCaller, requested: string | null | undefined, create: (executor: string | null) => string | null | Promise<string | null>): Promise<string | null> {
  return store.pg.transaction(async sql => {
    const executor = await taskExecutor(store, caller, requested), id = await create(executor);
    if (!id) return null;
    const [task] = await sql`SELECT repository_id FROM tasks WHERE id=${id}`;
    if (task?.repository_id !== caller.project_id) return fail(403, 'task_project_mismatch');
    await sql`INSERT INTO task_origins (task_id, source_kind, project_id, source_role, principal_id, conversation_id, source_message, source_task_id, source_run_id,
        owner_key, executor_role, permissions, config_revision, authorization_revision, created_at, principal_capabilities)
      VALUES (${id}, ${caller.kind}, ${caller.project_id}, ${caller.role}, ${caller.principal_id}, ${caller.conversation_id}, ${caller.source_message}, ${caller.source_task_id},
        ${caller.source_run_id}, ${caller.owner_key}, ${executor}, ${caller.permissions ? JSON.stringify(caller.permissions) : null}, ${caller.config_revision},
        ${caller.authorization_revision}, now(), ${caller.principal_capabilities ? JSON.stringify(caller.principal_capabilities) : null})
      ON CONFLICT (task_id) DO NOTHING`;
    return id;
  });
}
export async function managedTaskOrigin(store: Store, id: string): Promise<Row | undefined> {
  const [origin] = await store.pg.sql`SELECT * FROM task_origins WHERE task_id=${id}`;
  return origin ? oldRow(origin) : undefined;
}
/** The origins of `task`, its source's and so on; a task this process runs reads them once (src/tasks/guard-state.ts). */
export function taskOriginChain(store: Store, task: Row): Promise<Row[]> {
  return guardStates(store).chain(String(task.id), () => readOriginChain(store, task));
}
async function readOriginChain(store: Store, task: Row): Promise<Row[]> {
  const result: Row[] = [], seen = new Set<string>(); let current = task;
  for (;;) {
    if (seen.has(current.id) || seen.size >= 64) return fail(403, 'task_source_lineage_invalid');
    seen.add(current.id); const origin = await managedTaskOrigin(store, current.id); if (!origin) break;
    if (origin.project_id !== task.repository_id) return fail(403, 'task_project_mismatch');
    result.push(origin); if (!origin.source_task_id) break;
    const [parent] = await store.pg.sql`SELECT id FROM tasks WHERE id=${String(origin.source_task_id)} AND repository_id=${String(task.repository_id)}`;
    if (!parent) return fail(403, 'task_source_lineage_invalid'); current = parent;
  }
  return result;
}
async function checkManagedExecution(store: Store, task: Row, configuration?: RoleConfiguration): Promise<{ chain: Row[]; config: RoleConfiguration | null }> {
  const chain = await taskOriginChain(store, task);
  const config = chain.some(origin => origin.source_role) ? configuration ?? await liveRoleConfiguration(store, task.repository_id) : null;
  for (let index = 0; index < chain.length; index++) {
  const origin = chain[index]!;
  const child = chain[index - 1];
  if (child && origin.principal_id && child.principal_id !== origin.principal_id) fail(403, 'task_source_lineage_invalid');
  await sourceGuards.get(store)?.(origin);
  if (origin.principal_id) {
    const resolved = resolvePrincipalActor(store, origin.principal_id, null, task.repository_id);
    const actor = origin.principal_capabilities ? narrowActor(resolved, JSON.parse(origin.principal_capabilities)) : resolved;
    authorize(actor, 'tasks.read', { project_id: task.repository_id });
    if (origin.source_kind === 'operator') authorize(actor, 'tasks.write', { project_id: task.repository_id });
    else {
      try { authorize(actor, 'tasks.manage_own', { project_id: task.repository_id }); }
      catch (error) { if ((error as any).code !== 'capability_forbidden') throw error; authorize(actor, 'tasks.write', { project_id: task.repository_id }); }
    }
  }
  if (origin.source_role) {
    const live = enabledRole(config!, origin.source_role), fixed = JSON.parse(origin.permissions) as RolePermissions;
    // Retained origins describe already authorized work, including legacy own-role tasks. Do not turn the
    // removal of default management tools into a new execution grant requirement for those tasks.
    if (!live || !permitsTool(fixed, 'read_managed_task') || !permitsTool(live.permissions, 'read_managed_task')) return fail(403, 'task_management_forbidden');
    if (origin.executor_role !== origin.source_role && (fixed.delegation !== 'allow' || live.permissions.delegation !== 'allow')) fail(403, 'task_delegation_forbidden');
    if (origin.executor_role && !enabledRole(config!, origin.executor_role)) fail(403, 'task_executor_unavailable');
    if (child && origin.source_kind === 'role' && child.source_role !== origin.source_role && (fixed.delegation !== 'allow' || live.permissions.delegation !== 'allow')) fail(403, 'task_delegation_forbidden');
  }
  }
  return { chain, config };
}
/** Recovered work checks current grants and source facts, without trusting serialized ActorContext values. */
export async function assertManagedExecution(store: Store, task: Row, configuration?: RoleConfiguration): Promise<Row | undefined> {
  return (await checkManagedExecution(store, task, configuration)).chain[0];
}
interface OriginCeiling {
  fixed: RolePermissions;
  current: RolePermissions | undefined;
  teamChild: boolean;
}
function originCeilings(origins: readonly Row[], config: RoleConfiguration): OriginCeiling[] {
  return origins.map(origin => {
    const fixed = JSON.parse(origin.permissions) as RolePermissions;
    const current = enabledRole(config, origin.source_role)?.permissions;
    return {
      fixed,
      current,
      teamChild: Boolean(current && origin.source_role === config.controller.role && fixed.delegation === 'allow' && current.delegation === 'allow'),
    };
  });
}
function toolPermittedByCeilings(ceilings: readonly OriginCeiling[], role: string, name: string): boolean {
  if (role === 'qa' && name === 'submit_acceptance') return true;
  if (!ceilings.length) return true;
  for (const { fixed, current, teamChild } of ceilings) {
    if (!current) return false;
    // A Task Manager delegates execution through the same project team, with or without parent linkage. The controller's lack of a personal
    // computer does not remove the configured worker's computer; every upstream non-controller ceiling still applies.
    // Never relax GitHub writes, delegation, project policy or principal authorization.
    if (teamChild && permitsTool({ computer: 'allow' }, name) && ['read_file', 'write_file', 'run_command', 'read_version_file', 'compare_versions'].includes(name)) continue;
    if (!permitsTool(fixed, name) || !permitsTool(current, name)) return false;
  }
  return true;
}
/** A role may narrow a delegated run, never lend an external write it did not receive. QA submission is a framework gate. */
export async function taskToolAllowed(store: Store, task: Row, role: string, name: string, configuration?: RoleConfiguration): Promise<boolean> {
  const { chain, config } = await checkManagedExecution(store, task, configuration);
  if (role === 'qa' && name === 'submit_acceptance') return true;
  const origins = chain.filter(o => o.source_kind === 'role');
  if (!origins.length) return true;
  const roleConfig = config ?? await liveRoleConfiguration(store, task.repository_id);
  return toolPermittedByCeilings(originCeilings(origins, roleConfig), role, name);
}
/** Evaluates `taskToolAllowed` across a batch of tool names against one managed-execution check and role configuration read. */
export async function allowedTaskTools(store: Store, task: Row, role: string, names: readonly string[], configuration?: RoleConfiguration): Promise<Set<string>> {
  if (!names.length) return new Set();
  const { chain, config } = await checkManagedExecution(store, task, configuration);
  const origins = chain.filter(o => o.source_kind === 'role');
  const ceilings = origins.length ? originCeilings(origins, config ?? await liveRoleConfiguration(store, task.repository_id)) : [];
  const allowed = new Set<string>();
  for (const name of names) if (toolPermittedByCeilings(ceilings, role, name)) allowed.add(name);
  return allowed;
}
export async function assertTaskRole(store: Store, task: Row, role: string, configuration?: RoleConfiguration): Promise<void> {
  const { chain, config } = await checkManagedExecution(store, task, configuration); if (role === 'qa') return;
  const origins = chain.filter(o => o.source_kind === 'role' && o.source_role !== role);
  if (!origins.length) return;
  const roleConfig = config ?? await liveRoleConfiguration(store, task.repository_id);
  for (const origin of origins) {
  const fixed = JSON.parse(origin.permissions) as RolePermissions, current = enabledRole(roleConfig, origin.source_role)?.permissions;
  if (fixed.delegation !== 'allow' || current?.delegation !== 'allow') fail(403, 'task_delegation_forbidden');
  }
}
/**
 * A framework delivery (#381): review conclusions, a PR from the tested candidate, labels, merges. It keeps its own flow and is
 * governed by the project work type's writes, which decide whether the task offers it at all; the executing role needs no
 * direct GitHub write. The task lineage must still be valid, and a task a role created must have been given the write it
 * publishes explicitly (a role cannot lend a PR to a task the project did not allow one).
 */
export async function assertTaskExternalEffect(store: Store, task: Row, kind: string): Promise<void> {
  const origin=await assertManagedExecution(store,task);
  if(!origin||origin.source_kind!=='role'||!['issue','branch','pull_request'].includes(kind))return;
  if(!(await taskPermissions(store,task)).writes.includes(kind==='issue'?'issue':'pull_request'))fail(403,'task_external_write_forbidden');
}

const defaultTaskRole = async (store: Store, task: Row, origin?: Row): Promise<string> =>
  task.kind === 'task.request' || origin?.executor_role === null
    ? (await currentRoleConfiguration(store, String(task.repository_id))).controller.role
    : 'dev';

/** Permission items with whose they are: a project role's, or a group binding's (see githubWriteTier). */
interface Authority { permissions: RolePermissions; holder: TierHolder }
const tiersOf = (authorities: Authority[]): WriteTier[] => authorities.map(entry => githubWriteTier(entry.permissions, entry.holder));
async function taskRoleAuthorities(store:Store,task:Row):Promise<Authority[]>{
  const context=executingPolicy.getStore(),active=context?.store===store&&context.task===String(task.id)?context:null;
  const origins=await taskOriginChain(store,task),result:RolePermissions[]=[...(active?.policies??[])];
  const role=active?.role??String(task.active_role??origins[0]?.executor_role??await defaultTaskRole(store,task,origins[0]));
  const config = await liveRoleConfiguration(store, task.repository_id);
  const executor=enabledRole(config,role);result.push(executor?.permissions??{});
  // Publication happens after the model context ends; keep that executor's last successful resource ceiling too.
  let completed=false;
  if(!active){
    // The latest succeeded run of the role whose snapshot is still there.
    const [run]=await store.pg.sql`SELECT s.snapshot FROM task_runs r JOIN role_snapshots s ON s.id=r.role_snapshot
      WHERE r.task_id=${String(task.id)} AND r.role=${role} AND r.status='succeeded' ORDER BY r.seq DESC LIMIT 1`;
    const pinned=run&&JSON.parse(run.snapshot).capability?.permissions;if(pinned){result.push(pinned);completed=true;}}
  if(!active&&!completed){
    const saved=(await taskConfiguration(store,task,['roles']))?.roles?.roles?.find((item:any)=>item.role_id===role);
    if(saved?.permissions)result.push(saved.permissions);
  }
  return [...result.map(permissions=>({permissions,holder:'role' as const})),...await sourceAuthorities(store,config,origins,['role'])];
}
/** Live source and executor policies also constrain framework effects, not just model-facing tools. */
export async function taskRolePolicies(store:Store,task:Row):Promise<RolePermissions[]>{
  return (await taskRoleAuthorities(store,task)).map(entry=>entry.permissions);
}
/**
 * The GitHub write tier a task's github_write holds now (#1540): the lowest of its executing role (as running, pinned or
 * configured), the roles that created or delegated it and the group that created it.
 */
export async function taskWriteTier(store:Store,task:Row):Promise<WriteTier>{
  return lowestTier(tiersOf(await taskRoleAuthorities(store,task)));
}
async function sourceAuthorities(store:Store,config:RoleConfiguration,origins:Row[],kinds:string[]):Promise<Authority[]>{
  const result:Authority[]=[];
  // A task a group created is capped by that group's binding (#849), read live like the other sources: one read for all.
  const principals=[...new Set(origins.map(origin=>origin.principal_id).filter(Boolean).map(String))];
  const bindings=new Map(principals.length?oldRows(await store.pg.sql`SELECT principal_id,permissions FROM channel_service_bindings
    WHERE principal_id=ANY(${principals}::text[])`).map(row=>[String(row.principal_id),row]):[]);
  for(const origin of origins){
    if(kinds.includes(origin.source_kind)&&origin.source_role){result.push({permissions:JSON.parse(origin.permissions),holder:'role'});const source=enabledRole(config,origin.source_role);if(source)result.push({permissions:source.permissions,holder:'role'});}
    const service=origin.principal_id?bindings.get(String(origin.principal_id)):undefined;
    if(service)result.push({permissions:JSON.parse(String(service.permissions??'{}')),holder:'assistant'});
  }
  return result;
}
/**
 * The source's ceiling of a task: the roles that created or delegated it (as fixed then and live now) and the level of a
 * group binding that created it. Writes granted to the task (#814) never exceed it; the executing role is not part of it.
 * The Manager that dispatched an event is a source too; role-run policies (above) count only role sources, as before.
 */
export async function sourcePolicies(store:Store,task:Row,origins?:Row[],kinds=['role','event']):Promise<RolePermissions[]>{
  return (await sourceAuthorities(store,await liveRoleConfiguration(store, task.repository_id),origins??await taskOriginChain(store,task),kinds)).map(entry=>entry.permissions);
}
/** The GitHub write tiers of the same sources (#1540): a group's tier also caps what the tasks it dispatched may write. */
export async function sourceTiers(store:Store,task:Row,origins?:Row[],kinds=['role','event']):Promise<WriteTier[]>{
  return tiersOf(await sourceAuthorities(store,await liveRoleConfiguration(store, task.repository_id),origins??await taskOriginChain(store,task),kinds));
}
/** The role acting for a task right now: the running role run, otherwise the task's active or executor role. */
export async function taskActingRole(store:Store,task:Row):Promise<string>{
  const context=executingPolicy.getStore();
  if(context?.store===store&&context.task===String(task.id))return context.role;
  const origin=await managedTaskOrigin(store,String(task.id));
  return String(task.active_role??origin?.executor_role??await defaultTaskRole(store,task,origin));
}
export async function taskReadScopes(store:Store,task:Row):Promise<string[]>{
  const policies=await taskRolePolicies(store,task);
  return ['contents','issues','pull_requests','actions','checks','statuses','metadata'].filter(scope=>scope==='metadata'||policies.every(p=>githubReadScopes(p).includes(scope)));
}
/** A physical transcript is rebuilt when authority changes; the logical task and role instance keep their IDs. */
export async function taskAuthorizationFence(store:Store,task:Row,role:string):Promise<string> {
  const config = await liveRoleConfiguration(store, task.repository_id);
  return digest(JSON.stringify({role:enabledRole(config,role)?.permissions??null,sources:(await taskOriginChain(store,task)).map(origin=>({source_role:origin.source_role,
    source_permissions:origin.source_role?enabledRole(config,origin.source_role)?.permissions:null,
    principal_revision:origin.principal_id?store.directory.principal(String(origin.principal_id))?.authorization_revision:null}))}));
}

const tool = (name: string, description: string, properties: any, required: string[] = []) => ({ type: 'function', function: { name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false } } });
export const taskManagementTools = [
  tool('list_managed_tasks', 'List tasks owned by this trusted caller. This never reads another conversation or project.', { offset: { type: 'integer' }, limit: { type: 'integer' } }),
  tool('read_managed_task', 'Read an owned, assigned, or explicit parent/child/sibling task as artifact/evidence references; family reads require a live assigned role run. To read an original observation or shared publication/version fact, pass an offered source and a bounded offset/length. The Task Manager can also read all retained records of its own task, including worker run/model records; other tasks retain their existing reference scope.', { task_id: { type: 'string' }, source: { type: 'string' }, offset: { type: 'integer' }, length: { type: 'integer',maximum:32000 } }, ['task_id']),
  tool('create_task', 'Create a task in the current project. Every task is one generic task (`task.request`) coordinated in unified Task Manager team mode: a goal, criteria, an optional repository target to check out (PR, Issue, branch or commit) and the writes you grant it. The Task Manager completes simple tasks directly without forced delegation and delegates complex work or substantial code changes to dev, reviewer, test or ux. Delivery happens through the granted tools: submit_report always; push_bot_branch + scoped bot-PR github_write (tested commits, security scan and independent QA unless the project turned that gate off, real git push to bot/* branch, then PR create/update), post_review (a formal GitHub review with inline comments, summary upsert and fixed-thread resolution), github_write (comments, labels, Issues) and rerun_failed_run (single controlled rerun of a failed Actions run) only while their write is granted. Grant only what the goal needs; you can widen it later with grant_writes. intent=development or endpoint=reviewable_pull_request grants pull_request; intent=review grants review. Omit executor_role (every project task enters the Task Manager team; an optional role hint is advisory only unless the caller lacks delegation). Set execute=false to record it without running. Writes stay within the project\'s capability ceiling and within what you (and a source task) hold; a refused creation returns its reason and creates nothing.', {
    writes: { type: 'array', items: { type: 'string', enum: ['pull_request', 'review', 'github', 'actions_rerun'] }, description: 'Writes granted to the task: pull_request (push_bot_branch + scoped bot-PR github_write), review (post_review), github (github_write), actions_rerun (rerun_failed_run). Omit for a report.' },
    target: { type: 'object', properties: { type: { type: 'string', enum: ['issue', 'pr', 'branch', 'commit'] }, number: { type: 'integer', minimum: 1 }, ref: { type: 'string', maxLength: 256, description: 'Branch name, tag, or commit SHA. For type:"issue" with pull_request write, must be an existing remote branch name (used as checkout baseline and PR base branch); bare commit SHAs/tags are accepted only for read-only/diagnostic tasks.' } }, required: ['type'], additionalProperties: false, description: 'Optional repository target to check out and load context for. For type:"issue", pass ref:"<branch>" to check out and target a non-default branch (unless an open bot PR already exists for the Issue).' },
    intent: {type:'string',enum:['report','development','review','test'],description:'Task intent shorthand: development grants pull_request; review grants review; test checks out and runs tests; report grants nothing. Parent association does not grant permissions.'}, request: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } }, endpoint: { type: 'string', enum: [...taskEndpoints], description: taskEndpointDescription }, executor_role: { type: 'string' }, execute: { type: 'boolean' }, as_child: { type: 'boolean', description: 'Task Manager only: associate the new ordinary task with the current parent; execution and permissions are unchanged. Parent may wait for any child result. Use execute=false for work not ready to start.' } }, ['request', 'criteria']),
  tool('grant_writes', 'Manager only: set the writes of an unfinished task you manage (your own coordinated task included), with a reason (audited). Use it when the work turns out to need a delivery the task was not granted, for example a report that found a needed code change: grant pull_request and delegate the executor again, and the same task opens the PR (still behind its tests and the project\'s QA gate). Widening stays within the project\'s capability ceiling, the task\'s source and your own authority; narrowing applies at the next call. The executor gets the matching delivery tools from its next run.', {
    task_id: { type: 'string' }, writes: { type: 'array', items: { type: 'string', enum: ['pull_request', 'review', 'github', 'actions_rerun'] }, description: 'The complete list of writes the task should hold.' }, reason: { type: 'string' } }, ['task_id', 'writes', 'reason']),
  tool('manage_task', 'Append an instruction, continue, pause, or cancel an owned task, or the controller\'s current task. A worker assignment grants read access only. For a published code delivery, optionally request integration onto an offered current_main version ref with a reason; this neither approves QA nor authorizes merge.', {
    task_id: { type: 'string' }, action: { type: 'string', enum: ['instructions', 'retry', 'pause', 'cancel', 'integrate'] }, instruction: { type: 'string' }, base_ref:{type:'string'},reason:{type:'string'} }, ['task_id', 'action'])
];
