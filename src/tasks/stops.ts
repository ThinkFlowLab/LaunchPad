import type { Actor } from '../app/auth.js';
import type { Store } from '../storage/database.js';

/** The stop codes of a task someone chose to pause or cancel, with the action its timeline records. */
export const taskStopCodes: Record<string, 'pause' | 'cancel'> = {
  user_pause: 'pause', user_cancel: 'cancel', manager_pause: 'pause', manager_cancel: 'cancel',
};

/** Who stopped a task and when. `name` is null unless the reader may see account names. */
export type TaskStop = { by: 'self' | 'user' | 'manager'; name: string | null; at: string };

/** Like `/api/users`, only a platform administrator reads another person's account name. */
export const accountNamesVisible = (viewer: Pick<Actor, 'role' | 'context'>) => viewer.role === 'super_admin' && !viewer.context?.tenant_id;

/**
 * Adds `stopped` to the tasks a person or the project Manager paused or cancelled, from the newest matching row of their
 * timeline.
 */
export async function attachTaskStops(store: Store, viewer: Pick<Actor, 'id' | 'role' | 'context'>, tasks: readonly Record<string, any>[]): Promise<void> {
  const stopped = tasks.filter(task => ['paused', 'cancelled'].includes(String(task.status)) && Object.hasOwn(taskStopCodes, String(task.error_code ?? '')));
  if (!stopped.length) return;
  const rows = await store.pg.sql`SELECT w.task_id, h.actor, h.created_at
    FROM unnest(${stopped.map(task => String(task.id))}::text[], ${stopped.map(task => taskStopCodes[String(task.error_code)]!)}::text[]) AS w(task_id, action)
    CROSS JOIN LATERAL (SELECT actor, created_at FROM task_history WHERE task_id = w.task_id AND type = 'intervention'
      AND task_history_json(data) ->> 'action' = w.action ORDER BY id DESC LIMIT 1) h`;
  const found = new Map(rows.map(row => [String(row.task_id), row]));
  const namesVisible = accountNamesVisible(viewer);
  for (const task of stopped) {
    const row = found.get(String(task.id));
    if (!row) continue;
    const actor = String(row.actor ?? ''), at = new Date(row.created_at as string | Date).toISOString();
    if (actor === 'role:manager') { task.stopped = { by: 'manager', name: null, at } satisfies TaskStop; continue; }
    const id = actor.replace(/^user:/, '');
    task.stopped = { by: id === viewer.id ? 'self' : 'user', name: namesVisible ? store.directory.user(id)?.username ?? null : null, at } satisfies TaskStop;
  }
}
