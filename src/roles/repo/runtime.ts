import { stop } from '../../agent/common.js';
import type { Row, Store } from '../../storage/database.js';
import { oldRows } from '../../tasks/repo/shape.js';

/** Task runtime changes always lock the task before any of its role instances or assignments. */
export async function lockRuntimeTask(store: Store, task: Row): Promise<void> {
  const [row] = await store.pg.sql`SELECT claim_token,status FROM tasks WHERE id=${String(task.id)} FOR UPDATE`;
  if (!row) return stop('task_not_found', 'cancelled');
  if (typeof task.claim_token === 'string' && row.claim_token !== task.claim_token)
    stop('task_claim_revoked', 'cancelled');
  if (row.status === 'cancelled' || row.status === 'superseded') stop('task_claim_revoked', 'cancelled');
}

export async function readRoleInstance(store: Store, taskId: string, role: string): Promise<Row | undefined> {
  return oldRows(await store.pg.sql`SELECT * FROM role_instances WHERE task_id=${taskId} AND role=${role}`)[0];
}

export async function roleInstanceById(store: Store, id: string): Promise<Row | undefined> {
  return oldRows(await store.pg.sql`SELECT * FROM role_instances WHERE id=${id}`)[0];
}

export async function lockTaskRoleInstance(store: Store, task: Row, id: string, sequence?: number): Promise<Row> {
  await lockRuntimeTask(store, task);
  const [instance] = oldRows(await store.pg.sql`SELECT * FROM role_instances
    WHERE id=${id} AND task_id=${String(task.id)} FOR UPDATE`);
  if (!instance || (sequence !== undefined && instance.sequence !== sequence)) return stop('lease_epoch_stale', 'cancelled');
  return instance;
}

export async function reserveRoleSequence(store: Store, task: Row, id: string, snapshotId: string | null): Promise<number> {
  return store.pg.transaction(async sql => {
    const instance = await lockTaskRoleInstance(store, task, id);
    if ((instance.snapshot_id ?? null) !== snapshotId) stop('role_revision_checkpoint', 'retry_wait');
    const [active] = await sql`SELECT 1 FROM task_runs r JOIN role_run_leases l ON l.run_id=r.id
      WHERE r.role_instance_id=${id} AND r.status='running' AND (l.claim_token IS NULL OR l.claim_token=${task.claim_token ?? null})`;
    if (active) stop('role_run_already_active', 'retry_wait');
    const [reserved] = await sql`UPDATE role_instances SET sequence=sequence+1 WHERE id=${id} RETURNING sequence`;
    return Number(reserved!.sequence);
  });
}

export async function updateTaskRoleInstance(store: Store, task: Row, id: string, patch: Record<string, string | number | null>,
  sequence?: number, validate?: () => Promise<void>): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockTaskRoleInstance(store, task, id, sequence);
    await validate?.();
    await sql`UPDATE role_instances SET ${sql(patch)} WHERE id=${id}`;
  });
}

/** A stale instance sequence cannot publish a result or complete its assignment. */
export async function collectTaskRoleResult<T>(store: Store, task: Row, instanceId: string, sequence: number,
  assignment: string | undefined, finish: (assigned: Row | undefined) => Promise<T & {reference:string}>): Promise<T & {reference:string}> {
  return store.pg.transaction(async sql=>{
    await lockTaskRoleInstance(store,task,instanceId,sequence);
    const [assigned]=assignment ? oldRows(await sql`SELECT candidate_version,status,task_id,instance_id FROM role_assignments
      WHERE id=${assignment} FOR UPDATE`) : [];
    if(assigned&&(assigned.status!=='running'||assigned.task_id!==task.id||assigned.instance_id!==instanceId))return stop('role_assignment_inactive','cancelled');
    const result=await finish(assigned);
    if(assigned)await sql`UPDATE role_assignments SET status='completed',result_ref=${result.reference} WHERE id=${assignment!}`;
    return result;
  });
}

/** Close assignments after interrupting their runs. A new holder may have taken over before restart recovery. */
export async function interruptRoleAssignments(store: Store, taskIds: string[], unclaimedOnly = false): Promise<void> {
  if (!taskIds.length) return;
  await store.pg.transaction(async sql => {
    await sql`SELECT id FROM tasks WHERE id=ANY(${taskIds}) ORDER BY id FOR UPDATE`;
    await sql`SELECT i.id FROM role_instances i JOIN role_assignments a ON a.instance_id=i.id
      WHERE a.task_id=ANY(${taskIds}) AND a.status='running' ORDER BY i.id FOR UPDATE OF i`;
    await sql`UPDATE role_assignments a SET status='interrupted' WHERE a.task_id=ANY(${taskIds}) AND a.status='running'
      AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.assignment_id=a.id AND r.status='running')
      AND (NOT ${unclaimedOnly} OR NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=a.task_id))`;
  });
}

/** Workspace resets are made under the same task lock as producers of new role state. */
export async function resetTaskRoleSessions(store: Store, task: Row, keepPi = false): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockRuntimeTask(store, task);
    await sql`UPDATE role_instances SET session='[]',harness_state=
      CASE WHEN ${keepPi} AND task_history_field(harness_state,'harness')='pi' THEN harness_state ELSE '{}' END
      WHERE task_id=${String(task.id)}`;
  });
}
