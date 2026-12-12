import type { Row, Store } from '../storage/database.js';
import { currentRoleConfiguration } from '../roles/definition.js';
import { oldRows } from './repo/shape.js';

// A board or inbox page may mix projects. Resolve names from each visible task's effective project
// configuration once per project, without sending the configuration itself to the browser.
export async function taskOriginsForDisplay(store: Store, taskIds: string[], includeParent = false) {
  const origins = new Map<string, Row>();
  if (!taskIds.length) return origins;
  const sql = store.pg.sql;
  const rows = oldRows(await sql`SELECT o.task_id, t.repository_id, o.source_kind, o.source_role, o.executor_role,
    o.conversation_id, o.source_message${includeParent ? sql`, o.source_task_id` : sql``}
    FROM task_origins o JOIN tasks t ON t.id=o.task_id WHERE o.task_id = ANY(${taskIds}::text[])`);
  const projects = [...new Set(rows.filter(row => row.source_role || row.executor_role).map(row => String(row.repository_id)))];
  const projectNames = new Map(await Promise.all(projects.map(async id =>
    [id, new Map((await currentRoleConfiguration(store, id)).roles.map(role => [role.role_id, role.name || role.role_id]))] as const)));
  for (const { task_id, repository_id, ...origin } of rows) {
    const names = projectNames.get(String(repository_id));
    origins.set(String(task_id), { ...origin, source_role_name: names?.get(String(origin.source_role)) ?? origin.source_role,
      executor_role_name: names?.get(String(origin.executor_role)) ?? origin.executor_role });
  }
  return origins;
}
