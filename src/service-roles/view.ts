import { oldShape } from '../db/old-sql.js';
import { MemoryView, type Wanted } from '../db/memory-view.js';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';

// The service roles and the stop requests of own tasks, in memory (design/postgresql W11e3). The management assistant
// checks its role's permissions in synchronous steps of every tool call, and an own task's SSH and secret grants ask
// on every request and reconcile whether the task was paused or cancelled. Service roles are a handful of rows and are
// read back whole or by id; an own task's stop request (`control`) is kept only while it is set. Writers name the rows
// they wrote (`serviceRolesChanged`, `ownTasksChanged`); the other processes hear of them through the
// `service_role_copy` notification of migration 0014 (`{"table":…,"id":…}`), after which live grants are checked again.

type Part = 'roles' | 'controls';

export class ServiceRoleView extends MemoryView<Part> {
  private roles = new Map<string, Row>();
  private controls = new Map<string, string>();

  constructor(store: Store) { super(store.pg, 'service_role_copy', ['roles', 'controls'], 'service roles'); }

  protected async read(sql: Queryable, part: Part, wanted: Wanted): Promise<() => void> {
    const keys = wanted === 'all' ? null : [...wanted];
    if (part === 'roles') {
      const rows = oldShape(await (keys ? sql`SELECT * FROM service_roles WHERE id = ANY(${keys}::text[])` : sql`SELECT * FROM service_roles`)) as Row[];
      return () => {
        if (!keys) this.roles.clear(); else for (const id of keys) this.roles.delete(id);
        for (const row of rows) this.roles.set(String(row.id), row);
      };
    }
    // Only the tasks with a stop request: every other task is live as far as its grants are concerned.
    const rows = await (keys ? sql`SELECT id, control FROM service_role_own_tasks WHERE id = ANY(${keys}::text[]) AND control IS NOT NULL`
      : sql`SELECT id, control FROM service_role_own_tasks WHERE control IS NOT NULL`);
    return () => {
      if (!keys) this.controls.clear(); else for (const id of keys) this.controls.delete(id);
      for (const row of rows) this.controls.set(String(row.id), String(row.control));
    };
  }
  protected parse(payload: string): [Part, string] | null {
    try {
      const { table, id } = JSON.parse(payload);
      if (typeof id !== 'string') return null;
      return table === 'service_roles' ? ['roles', id] : table === 'service_role_own_tasks' ? ['controls', id] : null;
    } catch { return null; }
  }
  /** Another process changed a role or stopped an own task: live grants are checked again. */
  protected notified(): void {
    // Imported late: the access controllers read the store, which builds this view.
    void Promise.all([import('../projects/ssh-access.js'), import('../projects/secret-access.js')]).then(([{ sshAccess }, { secretAccess }]) => {
      sshAccess.reconcile();
      secretAccess.reconcile();
    }).catch(error => console.error('[service roles] grant reconcile failed:', error));
  }

  /** A service role's row in the shape its SQLite copy had. */
  role(id: string): Row | undefined { this.ready(); return this.roles.get(id); }
  /** An own task's stop request (`paused`, `cancelled`), or null while it may run. */
  control(ownTask: string): string | null { this.ready(); return this.controls.get(ownTask) ?? null; }
}

const views = new WeakMap<Store, ServiceRoleView>();
export function serviceRoleDirectory(store: Store): ServiceRoleView {
  let view = views.get(store);
  if (!view) views.set(store, view = new ServiceRoleView(store));
  return view;
}
/** Service roles `ids` were written: read back once the caller's transaction commits. */
export const serviceRolesChanged = (store: Store, ids: readonly unknown[]) => serviceRoleDirectory(store).changed('roles', ids.map(String));
/** Own tasks `ids` were written: their stop requests are read back once the caller's transaction commits. */
export const ownTasksChanged = (store: Store, ids: readonly unknown[]) => serviceRoleDirectory(store).changed('controls', ids.map(String));
/** Whether an own task was paused or cancelled; its grants then stop (`live`). */
export const ownTaskStopped = (store: Store, id: string): boolean => serviceRoleDirectory(store).control(id) !== null;
