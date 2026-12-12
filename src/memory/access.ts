import { currentRoleConfiguration } from '../roles/definition.js';
import type { Store, Row } from '../storage/database.js';
import { authorize, narrowActor, resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import { fail } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';

/** Created by server adapters only; no role supplied by a tool or HTTP request is trusted. */
export interface MemoryAccess { actor: ActorContext; role?: string; task_id?: string; run_id?: string; }

// Trace readers can still inspect non-knowledge work products of legacy tasks. Knowledge remains closed without an actor.
export async function taskTraceAccess(store: Store, task: Row): Promise<MemoryAccess> {
  try { return await taskMemoryAccess(store, task); }
  catch (error) {
    if ((error as any).code !== 'memory_actor_unavailable') throw error;
    return { actor: undefined!, role: task.active_role || 'dev', task_id: task.id, run_id: task.trace_run_id ?? undefined };
  }
}

/** The configured Task Manager reads every retained record of its own task. This is not project-wide access. */
export async function taskControllerReads(store: Store, taskId: string, access?: MemoryAccess): Promise<boolean> {
  if (!access?.role || access.task_id !== taskId) return false;
  const [task] = await store.pg.sql`SELECT repository_id FROM tasks WHERE id=${taskId}`;
  return !!task && access.role === (await currentRoleConfiguration(store, task.repository_id)).controller.role;
}

export async function taskMemoryAccess(store: Store, task: Row): Promise<MemoryAccess> {
  // One round trip: the task's grant and its origin's narrowed capabilities.
  const grant = await oldSql(store.pg).get(`SELECT a.*, o.principal_capabilities FROM task_authorizations a
    LEFT JOIN task_origins o ON o.task_id=a.task_id WHERE a.task_id=? AND a.project_id=?`, task.id, task.repository_id);
  if (!grant) return fail(403, 'memory_actor_unavailable');
  const resolved = resolvePrincipalActor(store, String(grant.principal_id), String(grant.tenant_id), String(grant.project_id), 'service');
  const actor = grant.principal_capabilities ? narrowActor(resolved, JSON.parse(String(grant.principal_capabilities))) : resolved;
  authorize(actor, String(grant.capability) as any, { project_id: String(grant.project_id) });
  return { actor, role: task.active_role || (String(task.kind).startsWith('review.') ? 'reviewer' : 'dev'), task_id: task.id, run_id: task.trace_run_id ?? undefined };
}

export function memoryAuthorize(access: MemoryAccess | undefined, repo: string, write = false): MemoryAccess {
  if (!access?.actor) return fail(403, 'memory_actor_required');
  if (access.actor.project_id && access.actor.project_id !== repo) fail(403, 'project_scope_mismatch');
  authorize(access.actor, write ? 'knowledge.write' : 'knowledge.read', { project_id: repo });
  return access;
}
