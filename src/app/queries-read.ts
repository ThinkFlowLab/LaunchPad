import type { PendingQuery, Row as PgRow } from 'postgres';
type Fragment = PendingQuery<PgRow[]>;
import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import type { Json } from '../core/security.js';
import { taskOriginsForDisplay } from '../tasks/origin-display.js';
import { withTaskMetrics } from '../metrics/accounting.js';
import { explainFailure } from '../agent/failures.js';
import { historyStatuses } from './task-states.js';
import { statusIn, taskGroups } from './project-activity.js';
import { attachExternalLinks, externalLinkFacts, parseTaskTargetMeta } from '../tasks/external-links.js';
import { attachTaskRoleFlows } from '../roles/flow.js';
import { attachTaskStops } from '../tasks/stops.js';
import type { Actor } from './auth.js';

export const completedStatuses = ['succeeded', 'pr_opened', 'completed'] as const;
export const taskListGroups: Record<string, readonly string[]> = { ...taskGroups, completed: completedStatuses, history: historyStatuses };

const safeResult = (raw: unknown) => {
  if (!raw || typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export const publicTask = (row: Record<string, any>) => ({
  id: row.id,
  repository_id: row.repository_id,
  full_name: row.full_name,
  kind: row.kind,
  status: row.status,
  summary: row.summary,
  priority: row.priority,
  queue_seq: row.queue_seq,
  object_number: row.object_number,
  target: parseTaskTargetMeta(row.target_meta),
  head_sha: row.head_sha,
  source_task_id: row.source_task_id,
  generation: row.generation,
  phase: row.phase,
  error_code: row.error_code,
  error_cause: explainFailure(row.error_code, row.status, row.error_detail, row.retry_cycle_started_at),
  retry_count: row.retry_count,
  retry_cycle_started_at: row.retry_cycle_started_at,
  next_run_at: row.next_run_at,
  pushed_sha: row.pushed_sha || null,
  attempt: row.attempt,
  result: safeResult(row.result),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

/**
 * The columns of a task row the console shows, with its project's name, the pushed commit and the target, in the old
 * SQLite shape once `oldRows` reads them. `t` is the task and `r` its repository (LEFT JOINed).
 */
export const publicTaskSelect = (sql: Queryable, all = false) => sql`${all ? sql`t.*` : sql`t.id,t.repository_id,t.kind,t.status,t.summary,t.priority,
  t.queue_seq,t.object_number,t.head_sha,t.source_task_id,t.generation,t.phase,t.error_code,t.retry_count,t.retry_cycle_started_at,t.next_run_at,
  t.attempt,t.result,t.created_at,t.updated_at`},r.full_name,
  COALESCE(
    CASE WHEN jsonb_typeof(t.result) = 'object' THEN NULLIF(t.result->>'sha', '') END,
    (SELECT CASE WHEN c.data IS JSON OBJECT THEN NULLIF(c.data::json->>'remote_sha', '') END FROM development_candidates c WHERE c.task_id=t.id)
  ) AS pushed_sha,
  jsonb_build_array(t.input#>'{target,type}',t.input#>'{target,number}',t.input#>'{target,ref}')::text AS target_meta`;

/**
 * The detail of each task's newest fault log of the code it reports, by task id. Logs live in PostgreSQL, so the task
 * list and detail reads leave `error_detail` out and the caller adds it with this.
 */
export async function faultDetails(store: Store, tasks: readonly Record<string, any>[]): Promise<Map<string, string>> {
  const faulted = tasks.filter(task => task.error_code);
  if (!faulted.length) return new Map();
  const rows = await store.pg.sql`SELECT w.task_id, f.detail FROM unnest(${faulted.map(task => String(task.id))}::text[], ${faulted.map(task => String(task.error_code))}::text[]) AS w(task_id, code)
    CROSS JOIN LATERAL (SELECT task_history_json(l.content) ->> 'detail' AS detail FROM task_logs l WHERE l.task_id = w.task_id
      AND task_history_json(l.content) ->> 'type' = 'fault' AND task_history_json(l.content) ->> 'code' = w.code ORDER BY l.seq DESC LIMIT 1) f`;
  return new Map(rows.filter(row => row.detail !== null).map(row => [String(row.task_id), String(row.detail)]));
}

/**
 * Completes a task list read by `readTasksList` (here or on the read pool) with what lives in PostgreSQL: the model
 * faults explained with their logs' detail, who paused or cancelled a task and, when asked for, the external links and role flows.
 */
export async function completeTasksList(store: Store, viewer: Actor, list: Json, flowRequested: boolean): Promise<Json> {
  const tasks = (list.tasks ?? []) as Record<string, any>[];
  await attachTaskStops(store, viewer, tasks);
  const details = await faultDetails(store, tasks.filter(task => task.error_code === 'model_unavailable'));
  for (const task of tasks) {
    const detail = details.get(String(task.id));
    if (detail !== undefined) task.error_cause = explainFailure(task.error_code, task.status, detail, task.retry_cycle_started_at);
  }
  if (!flowRequested) return list;
  const facts = await externalLinkFacts(store, tasks.map(task => String(task.id)));
  return { ...list, tasks: await attachTaskRoleFlows(store, await attachExternalLinks(store, tasks, facts)) };
}

export interface TasksListQueryInput {
  /** The projects in scope (the actor's, narrowed by the project, account and owner filters); null: every project. */
  repositories: string[] | null;
  repo: string | null;
  priority: string | null;
  /** `review.` or `development.`: a kind prefix. */
  kindPrefix: string | null;
  /** A workflow's kinds, or a prefix for the reply workflow. */
  workflow: { kinds: string[] } | { prefix: string } | null;
  trigger: string | null;
  rawSearch: string;
  /** The search as an Issue or PR number (`12` or `#12`), when it is one. */
  searchNumber: number | null;
  selected: string | null;
  history?: { role: string; status: string; from: string; until: string };
  summaryRequested: boolean;
  scheduledCountRequested: boolean;
  flowRequested: boolean;
  limit: number;
  offset: number;
  nowMs: number;
}

const and = (sql: Queryable, parts: readonly (Fragment | null)[]) =>
  parts.filter((part): part is Fragment => !!part).reduce((all, part) => sql`${all} AND ${part}`, sql`true`);

/**
 * `GET /api/tasks` from PostgreSQL: one page with the counts asked for, read in one snapshot when there are several reads
 * (pipelined on its connection); `completeTasksList` adds the fault details, links and flows.
 */
export async function readTasksList(store: Store, input: TasksListQueryInput): Promise<Json> {
  const execute = async (sql: Queryable) => {
    // One project (its own page) is an equality, so tasks_repo_created gives the page in order without a sort.
    const scope = (column: string) => !input.repositories ? null : input.repositories.length === 1
      ? sql`${sql(column)} = ${input.repositories[0]!}` : sql`${sql(column)} = ANY(${input.repositories}::text[])`;
    const escaped = input.rawSearch.replace(/[\\%_]/g, ch => '\\' + ch), pattern = `%${escaped}%`, number = input.searchNumber;
    const history = input.history;
    const filters = and(sql, [
      history ? sql`${statusIn(sql, 't.status', historyStatuses)}` : null,
      history?.status ? sql`t.status = ${history.status}` : null,
      history?.from ? sql`t.created_at >= ${history.from}::timestamptz` : null,
      history?.until ? sql`t.created_at < ${history.until}::timestamptz` : null,
      // A role may run several times on a single task. Keep one task per page entry and count.
      history?.role ? sql`EXISTS (SELECT 1 FROM task_runs run WHERE run.task_id=t.id AND run.role=${history.role})` : null,
      scope('t.repository_id'),
      input.priority ? sql`t.priority = ${input.priority}` : null,
      input.kindPrefix ? sql`t.kind LIKE ${input.kindPrefix + '%'}` : null,
      input.workflow ? 'kinds' in input.workflow ? sql`t.kind = ANY(${input.workflow.kinds}::text[])` : sql`t.kind LIKE ${input.workflow.prefix + '%'}` : null,
      // SQLite's LIKE ignored ASCII case, so the search does too.
      input.rawSearch ? sql`(t.summary ILIKE ${pattern} OR t.id ILIKE ${pattern}${number === null ? sql``
        : sql` OR t.object_number = ${number} OR t.result->'pr_number' = to_jsonb(${number}::numeric)`})` : null,
    ]);
    const group = !history && input.selected && input.selected !== 'all' ? taskListGroups[input.selected] : undefined;
    const selected = group ? sql`${filters} AND ${statusIn(sql, 't.status', group)}` : filters;
    // Both timers and run-now emit schedule.due; the tasks a timer's occurrence created, by the events in scope.
    const scheduled = sql`(SELECT DISTINCT link.task_id, event.repository_id AS trigger_repository_id FROM dispatch_events event
      JOIN schedule_occurrences occurrence ON occurrence.id = CASE WHEN event.facts IS JSON OBJECT THEN event.facts::jsonb->>'occurrence_id' END
        AND occurrence.project_id = event.repository_id AND occurrence.source = 'timer'
      JOIN task_events link ON link.event_id = event.id AND link.relation = 'created'
      WHERE event.type = 'schedule.due' AND event.source = 'schedule' AND ${and(sql, [scope('event.repository_id')])}) scheduled
      JOIN tasks t ON t.id = scheduled.task_id AND t.repository_id = scheduled.trigger_repository_id`;
    const rows = input.trigger === 'scheduled' ? scheduled : sql`tasks t`;
    // The inbox (attention) shows the oldest change first, every other list the newest task first.
    const [key, direction] = input.selected === 'attention' ? ['updated_at', sql`ASC`] : ['created_at', sql`DESC`];
    const count = (from: Fragment, where: Fragment) => sql`SELECT count(*)::int AS n FROM ${from} WHERE ${where}`.then(([row]) => Number(row!.n));
    const [summary, projectTotal, completedCount, scheduledCount, page] = await Promise.all([
      input.summaryRequested ? sql`SELECT count(*)::int AS "all",
          count(*) FILTER (WHERE t.status = ANY(${taskGroups.active}::text[]))::int AS active,
          count(*) FILTER (WHERE t.status = ANY(${taskGroups.queued}::text[]))::int AS queued,
          count(*) FILTER (WHERE t.status = ANY(${taskGroups.attention}::text[]))::int AS attention
        FROM ${rows} WHERE ${filters}`.then(([row]) => ({ ...row, sampled_at: new Date().toISOString() })) : undefined,
      input.summaryRequested && input.repo && (input.trigger || input.rawSearch) ? count(sql`tasks t`, and(sql, [scope('t.repository_id')])) : undefined,
      input.flowRequested ? count(rows, sql`${filters} AND t.status = ANY(${completedStatuses}::text[])`) : undefined,
      input.scheduledCountRequested ? count(scheduled, selected) : undefined,
      // The page's ids first, then the shown columns of those rows only: the pushed commit and the target are computed
      // for the page, never for every task the filter matches (200k rows: 0.5 s instead of 1 ms).
      // The outer order is the page's own, so the join keeps it without sorting again.
      sql`SELECT ${publicTaskSelect(sql)} ${history ? sql`, (SELECT run.role FROM task_runs run
          WHERE run.task_id=t.id AND run.role IS NOT NULL ORDER BY run.seq DESC LIMIT 1) AS last_role` : sql``}
        FROM (SELECT t.id, ${sql('t.' + key)} AS sort_key FROM ${rows} WHERE ${selected}
          ORDER BY ${sql('t.' + key)} ${direction}, t.id ${direction} LIMIT ${input.limit} OFFSET ${input.offset}) page
        JOIN tasks t ON t.id = page.id LEFT JOIN repositories r ON r.id = t.repository_id ORDER BY page.sort_key ${direction}, page.id ${direction}`.then(oldRows),
    ]);
    return { summary, projectTotal, completedCount, scheduledCount, page };
  };
  // Counts and the page from one snapshot, as the SQLite read transaction gave them.
  const read = input.summaryRequested || input.flowRequested
    ? await store.pg.transaction(sql => execute(sql), { isolation: 'repeatable read', readOnly: true })
    : await execute(store.pg.sql);
  const ids = read.page.map(row => String(row.id));
  const origins = await taskOriginsForDisplay(store, ids, true);
  const tasks = await withTaskMetrics(store, read.page.map(row => ({ ...publicTask(row), ...(input.history ? { last_role: row.last_role } : {}), origin: origins.get(String(row.id)) ?? null })), input.nowMs);
  return {
    tasks,
    execution_available: true,
    ...(read.summary ? { summary: read.summary } : {}),
    ...(read.completedCount !== undefined ? { completed_count: read.completedCount } : {}),
    ...(read.scheduledCount !== undefined ? { scheduled_count: read.scheduledCount } : {}),
    ...(read.projectTotal !== undefined ? { project_total: read.projectTotal } : {}),
  } as Json;
}
