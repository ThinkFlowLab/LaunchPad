import type { Queryable } from '../db/database.js';
import { actionStatusList, actionStatuses } from './task-states.js';
// These are task states, not RoleRun counts or claims about environment/CI health.
export const activeStatusList = ['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'] as const;
/**
 * `column IN (...)` over constant task states, written out rather than bound: a partial index on those states
 * (tasks_activity in 0027) then serves every plan, a generic one included.
 */
export function statusIn(sql: Queryable, column: string, statuses: readonly string[]) {
  if (!statuses.length || statuses.some(status => !/^[a-z_]+$/.test(status))) throw new Error('statusIn: constant task states only');
  return sql.unsafe(`${column} IN (${statuses.map(status => `'${status}'`).join(',')})`);
}
/** The groups as status lists, for PostgreSQL. */
export const taskGroups: Record<'active' | 'queued' | 'attention', readonly string[]> = {
  active: activeStatusList, queued: ['queued'], attention: actionStatusList,
};
export const taskGroupSQL = {
  active: `status IN (${activeStatusList.map(status => `'${status}'`).join(',')})`,
  queued: "status='queued'",
  attention: `status IN ${actionStatuses}`,
};
/**
 * Each project's running and queued task counts, for the given projects or all of them: the whole queue, not the
 * paginated task list (waiting and configuration faults are not executing tasks). Projects without such tasks are
 * absent (count 0). One query; tasks_activity (0027) holds just these tasks.
 */
export async function projectActivity(sql: Queryable, ids?: readonly string[]): Promise<Map<string, { running_tasks: number; queued_tasks: number }>> {
  if (ids && !ids.length) return new Map();
  const rows = await sql`SELECT repository_id, count(*) FILTER (WHERE status <> 'queued')::int AS running_tasks,
    count(*) FILTER (WHERE status = 'queued')::int AS queued_tasks
    FROM tasks WHERE ${statusIn(sql, 'status', [...activeStatusList, 'queued'])} ${ids ? sql`AND repository_id = ANY(${ids}::text[])` : sql``}
    GROUP BY repository_id`;
  return new Map(rows.map(row => [String(row.repository_id), { running_tasks: Number(row.running_tasks), queued_tasks: Number(row.queued_tasks) }]));
}
export const activityOf = (activity: Map<string, { running_tasks: number; queued_tasks: number }>, id: string) =>
  activity.get(id) ?? { running_tasks: 0, queued_tasks: 0 };
