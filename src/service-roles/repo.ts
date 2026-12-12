import { fail } from '../core/security.js';
import { ownTasksChanged, serviceRolesChanged } from './view.js';
import type { Row, Store } from '../storage/database.js';

/** The service binding retains its state, but only the turn it names may write it. */
export async function startServiceHarnessTurn(store: Store, binding: string, role: string, turnId: string): Promise<Row> {
  const [row] = await store.pg.sql`INSERT INTO service_harness_sessions(id,service_role_id,turn_id,updated_at)
    VALUES(${binding},${role},${turnId},${Date.now()})
    ON CONFLICT(id) DO UPDATE SET turn_id=excluded.turn_id,updated_at=excluded.updated_at RETURNING *`;
  return row!;
}

export async function withServiceHarnessTurn<T>(store: Store, binding: string, turnId: string, write: () => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    const [current] = await sql`SELECT turn_id FROM service_harness_sessions WHERE id=${binding} FOR UPDATE`;
    if (current?.turn_id !== turnId) return fail(409, 'service_turn_inactive');
    return await write();
  });
}

export function serviceHarnessBinding(turnId: string): string | undefined {
  // serviceHarnessTurn appends this binding to the source turn id. The original ids remain usable for their ledgers.
  return /:([a-f0-9]{64})$/.exec(turnId)?.[1];
}

export async function clearServiceRoleModels(store: Store, modelIds: string[], userId = 'system'): Promise<void> {
  if (!modelIds.length) return;
  await store.pg.transaction(async sql => {
    const rows = await sql`UPDATE service_roles SET model_id=NULL,revision=revision+1,updated_at=${new Date()}
      WHERE model_id=ANY(${modelIds}) RETURNING id`;
    await serviceRolesChanged(store, rows.map(row => row.id));
    if (rows.length) await store.pg.afterCommit(() => {
      for (const row of rows) store.audit(userId, 'service_role.model_cleared', row.id);
    });
  });
}


/**
 * At the start of the control plane (one process), an own task still running was left by the process that stopped: it
 * cannot be resumed, so it fails as interrupted and its earlier rounds stay readable, as before the move.
 */
export async function failInterruptedOwnTasks(store: Store): Promise<void> {
  const failed = await store.pg.sql`UPDATE service_role_own_tasks SET state='failed',error='own_task_interrupted',
    updated_at=${Date.now()},lease=NULL,lease_until=0 WHERE state='running' RETURNING id`;
  await ownTasksChanged(store, failed.map(row => row.id));
}
