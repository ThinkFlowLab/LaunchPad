import type { Store } from '../storage/database.js';
import { type Actor, pgScope } from './auth.js';
import { fail, type Json } from '../core/security.js';
import { taskTrace } from '../tasks/trace.js';
import type { Queryable } from '../db/database.js';

// The project-level run read model (#75). `task_runs` already records every execution with its role, harness, status
// and timing; the task-scoped pages (`/api/tasks/:id/runs`) answer one task at a time. This module is the read-only
// cross-task view: the runs of every project the caller can see, newest first, each with the task summary it belongs
// to, the role name its snapshot carries and the model usage `model_requests` billed to that run. It adds no table and
// no write path — stopping, retrying and steering a run stay on the task's own management endpoints, because a run
// ending is not the task being done.

// `beginRun` writes 'running'; endRun's callers pass one of the other four.
const RUN_STATUSES = ['running', 'succeeded', 'stopped', 'fault', 'interrupted'] as const;

interface RunRow {
  id: string; seq: number; task_id: string; kind: string; attempt: number; revision: number; candidate_id: string | null;
  parent_run_id: string | null; previous_run_id: string | null; started_at: Date; ended_at: Date | null; status: string;
  stop_reason: string | null; role: string | null; role_version: string | null; harness: string | null; harness_version: string | null;
  cli_version: string | null; role_instance_id: string | null; role_snapshot: string | null;
  t_id: string; t_repository_id: string; t_kind: string; t_status: string; t_phase: string | null; t_summary: string | null;
  t_object_number: number | null; t_error_code: string | null; full_name: string | null;
}

const iso = (value: Date | string | null) => value === null ? null : typeof value === 'string' ? value : value.toISOString();

/** The run's shape the list and the detail share: the run's own fields, its task summary, its role name and usage. */
async function runViews(store: Store, rows: readonly RunRow[]): Promise<Json[]> {
  const sql = store.pg.sql;
  // The role's name and responsibility as the run's snapshot pinned them, from the same repository only. A run
  // without a snapshot (or with one from another project) keeps its bare role id and no responsibility.
  const snapshotIds = [...new Set(rows.map(row => row.role_snapshot).filter((id): id is string => !!id))];
  const names = new Map<string, string>(), responsibilities = new Map<string, string>();
  const truncated = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    const points = Array.from(text);
    return points.length > max ? points.slice(0, max).join('') : text;
  };
  if (snapshotIds.length) {
    for (const row of await sql`SELECT id, repository_id, snapshot FROM role_snapshots WHERE id = ANY(${snapshotIds}::text[])`) {
      try {
        const snapshot = JSON.parse(String(row.snapshot));
        if (!snapshot || typeof snapshot !== 'object') continue;
        const key = String(row.repository_id) + '\0' + String(row.id);
        const name = truncated(snapshot.name, 80), responsibility = truncated(snapshot.responsibility, 200);
        if (name) names.set(key, name);
        if (responsibility) responsibilities.set(key, responsibility);
      } catch { /* an unreadable snapshot leaves the run its role id */ }
    }
  }
  // One line per run and currency: a run billed in two currencies answers two costs, never a sum across currencies. A
  // currency group whose requests are all unpriced has a NULL sum and is omitted, never reported as a zero cost; those
  // requests are counted in unpriced_requests instead.
  const ids = rows.map(row => row.id);
  const usage = new Map<string, { requests: number; input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; unpriced_requests: number; costs: { currency: string; cost: number }[] }>();
  if (ids.length) {
    for (const row of await sql`SELECT run_id, count(*) AS requests, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
        sum(cached_input_tokens) AS cached_input_tokens, count(*) FILTER (WHERE cost IS NULL OR currency IS NULL OR currency = '') AS unpriced_requests, currency, sum(cost) AS cost
      FROM model_requests WHERE run_id = ANY(${ids}::text[]) GROUP BY run_id, currency ORDER BY currency`) {
      const view = usage.get(String(row.run_id)) ?? { requests: 0, input_tokens: null, output_tokens: null, cached_input_tokens: null, unpriced_requests: 0, costs: [] };
      view.requests += Number(row.requests);
      view.unpriced_requests += Number(row.unpriced_requests);
      for (const key of ['input_tokens', 'output_tokens', 'cached_input_tokens'] as const) {
        const value = row[key] === null ? null : Number(row[key]);
        view[key] = view[key] === null ? value : value === null ? view[key] : view[key]! + value;
      }
      if (row.currency !== null && row.cost !== null) view.costs.push({ currency: String(row.currency), cost: Number(row.cost) });
      usage.set(String(row.run_id), view);
    }
  }
  return rows.map(row => {
    const snapshotKey = row.role_snapshot ? String(row.t_repository_id) + '\0' + String(row.role_snapshot) : null;
    return {
      id: row.id, seq: row.seq, task_id: row.task_id, kind: row.kind, attempt: row.attempt, revision: row.revision,
      candidate_id: row.candidate_id, parent_run_id: row.parent_run_id, previous_run_id: row.previous_run_id,
      started_at: iso(row.started_at), ended_at: iso(row.ended_at), status: row.status, stop_reason: row.stop_reason,
      role: row.role, role_name: snapshotKey ? names.get(snapshotKey) ?? null : null,
      role_responsibility: snapshotKey ? responsibilities.get(snapshotKey) ?? null : null, role_version: row.role_version,
      harness: row.harness, harness_version: row.harness_version, cli_version: row.cli_version, role_instance_id: row.role_instance_id,
      duration_ms: row.ended_at && row.started_at ? Math.max(0, row.ended_at.getTime() - row.started_at.getTime()) : null,
      task: {
        id: row.t_id, repository_id: row.t_repository_id, full_name: row.full_name, kind: row.t_kind, status: row.t_status,
        phase: row.t_phase, summary: row.t_summary, object_number: row.t_object_number, error_code: row.t_error_code,
      },
      usage: usage.get(row.id) ?? null,
    };
  });
}

const runSelect = (sql: Queryable) => sql`SELECT r.id, r.seq, r.task_id, r.kind, r.attempt, r.revision, r.candidate_id,
  r.parent_run_id, r.previous_run_id, r.started_at, r.ended_at, r.status, r.stop_reason, r.role, r.role_version,
  r.harness, r.harness_version, r.cli_version, r.role_instance_id, r.role_snapshot,
  t.id AS t_id, t.repository_id AS t_repository_id, t.kind AS t_kind, t.status AS t_status, t.phase AS t_phase,
  t.summary AS t_summary, t.object_number AS t_object_number, t.error_code AS t_error_code, rep.full_name
  FROM task_runs r JOIN tasks t ON t.id = r.task_id LEFT JOIN repositories rep ON rep.id = t.repository_id`;

/** `GET /api/runs`: the caller's projects' runs, newest (highest `seq`) first, `before` paging on `seq`. */
export async function runsList(store: Store, user: Actor, url: URL): Promise<Json> {
  const sql = store.pg.sql, visible = (column: string) => pgScope(sql, user, column);
  const limit = Number(url.searchParams.get('limit') ?? 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400, 'invalid_pagination');
  const beforeRaw = url.searchParams.get('before'), before = beforeRaw === null ? null : Number(beforeRaw);
  if (before !== null && (!Number.isSafeInteger(before) || before < 0)) fail(400, 'invalid_pagination');
  const statuses = url.searchParams.get('status')?.split(',').map(value => value.trim()).filter(Boolean) ?? null;
  if (statuses && (statuses.some(value => !(RUN_STATUSES as readonly string[]).includes(value)))) fail(400, 'invalid_run_status');

  const filters = [visible('t.repository_id')];
  const repositoryId = url.searchParams.get('repository_id');
  if (repositoryId) filters.push(sql`t.repository_id = ${repositoryId}`);
  for (const [key, column] of [['task_id', 'r.task_id'], ['role', 'r.role'], ['harness', 'r.harness']] as const) {
    const value = url.searchParams.get(key);
    if (value) filters.push(sql`${sql(column)} = ${value}`);
  }
  if (statuses) filters.push(sql`r.status = ANY(${statuses}::text[])`);
  if (before !== null) filters.push(sql`r.seq < ${before}`);
  const where = filters.reduce((all, filter) => sql`${all} AND ${filter}`);

  const rows = (await sql`${runSelect(sql)} WHERE ${where} ORDER BY r.seq DESC LIMIT ${limit + 1}`) as unknown as RunRow[];
  const more = rows.length > limit, page = rows.slice(0, limit);
  return { runs: await runViews(store, page), next_before: more ? page.at(-1)!.seq : null };
}

/** One run the caller can see, or 404 `run_not_found` — the same answer for a run that does not exist and one that does. */
async function visibleRun(store: Store, user: Actor, id: string): Promise<RunRow> {
  const sql = store.pg.sql, visible = pgScope(sql, user, 't.repository_id');
  const [row] = (await sql`${runSelect(sql)} WHERE r.id = ${id} AND ${visible}`) as unknown as RunRow[];
  if (!row) return fail(404, 'run_not_found');
  return row;
}

/** `GET /api/runs/:id`: the run with the sources of its context and configuration snapshots. */
export async function runDetail(store: Store, user: Actor, id: string): Promise<Json> {
  const row = await visibleRun(store, user, id);
  const [view] = await runViews(store, [row]);
  return { run: { ...view, context_source: 'task_runs:' + row.id + ':context', config_source: 'task_runs:' + row.id + ':config' } };
}

/** `GET /api/runs/:id/events`: the task's event read with `run_id` fixed to this run, under the task's own permission filtering. */
export async function runEvents(store: Store, user: Actor, id: string, url: URL): Promise<Json> {
  const row = await visibleRun(store, user, id);
  const events = new URL('http://local/api/tasks/' + row.task_id + '/events');
  // Only the event read's own parameters pass through; the run is fixed, and no other task's filter can be smuggled in.
  for (const key of ['limit', 'after', 'type', 'include_data'] as const) {
    const value = url.searchParams.get(key);
    if (value !== null) events.searchParams.set(key, value);
  }
  events.searchParams.set('run_id', row.id);
  return await taskTrace(store, row.task_id, events, 'events', user.context ? { actor: user.context } : undefined) as Json;
}

/** The `/api/runs` family inside the console's GET query dispatch: undefined when the path is another route's. */
export async function runsApi(store: Store, user: Actor, url: URL): Promise<Json | undefined> {
  if (url.pathname === '/api/runs') return runsList(store, user, url);
  const decode = (raw: string): string => {
    try { return decodeURIComponent(raw); } catch { return fail(404, 'run_not_found'); }
  };
  const events = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
  if (events) return runEvents(store, user, decode(events[1]!), url);
  const detail = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
  if (detail) return runDetail(store, user, decode(detail[1]!));
  return undefined;
}
