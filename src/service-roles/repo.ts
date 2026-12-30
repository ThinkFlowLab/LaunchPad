import { fail } from '../core/security.js';
import { ownTasksChanged, serviceRolesChanged } from './view.js';
import type { Row, Store } from '../storage/database.js';

export const EPHEMERAL_SERVICE_HARNESS_STATE = '{"ephemeral":true}';

/** The service binding retains its state, but only the turn it names may write it. */
export async function startServiceHarnessTurn(
  store: Store,
  binding: string,
  role: string,
  turnId: string,
  options?: { ephemeral?: boolean },
): Promise<Row> {
  const initialState = options?.ephemeral ? EPHEMERAL_SERVICE_HARNESS_STATE : '{}';
  const [row] = await store.pg.sql`INSERT INTO service_harness_sessions(id,service_role_id,turn_id,state,updated_at)
    VALUES(${binding},${role},${turnId},${initialState},${Date.now()})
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

/** Removes an ephemeral service harness session and its temporary events/operations once its turn settles. */
export async function deleteServiceHarnessSession(store: Store, binding: string, turnId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    const [current] = await sql`SELECT turn_id FROM service_harness_sessions WHERE id=${binding} FOR UPDATE`;
    if (!current || current.turn_id !== turnId) return;
    await sql`DELETE FROM service_harness_events WHERE session_id=${binding}`;
    await sql`DELETE FROM service_harness_sessions WHERE id=${binding}`;
    await sql`DELETE FROM service_role_operations WHERE turn_id=${turnId}`;
  });
}

/** Sweeps orphaned ephemeral service harness sessions left behind by an unclean process exit or failed cleanup. */
export async function pruneEphemeralServiceHarnessSessions(
  store: Store,
  { maxAgeMs = 0, now = Date.now(), limit = 500 }: { maxAgeMs?: number; now?: number; limit?: number } = {},
): Promise<number> {
  const cutoff = maxAgeMs > 0 ? now - maxAgeMs : Number.MAX_SAFE_INTEGER;
  return await store.pg.transaction(async sql => {
    const stale = await sql`SELECT id, turn_id FROM service_harness_sessions
      WHERE state=${EPHEMERAL_SERVICE_HARNESS_STATE} AND updated_at <= ${cutoff}
      ORDER BY updated_at ASC LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
    if (!stale.length) return 0;
    const ids = stale.map(row => String(row.id));
    const turnIds = stale.map(row => String(row.turn_id));
    await sql`DELETE FROM service_harness_events WHERE session_id=ANY(${ids}::text[])`;
    await sql`DELETE FROM service_harness_sessions WHERE id=ANY(${ids}::text[])`;
    await sql`DELETE FROM service_role_operations WHERE turn_id=ANY(${turnIds}::text[])`;
    return stale.length;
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
