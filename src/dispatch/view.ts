import {dispatchRecovery} from './store.js';
import type { Store, Row } from '../storage/database.js';
import { fail } from '../core/security.js';

const columns = 'id,type,source,object_type,object_number,summary,state,decision,reason,brief,result,model,attempts,answer_round,error,refusals,rule,created_at,decided_at,next_run_at';
const parsed = (value: unknown) => { try { return JSON.parse(String(value)); } catch { return null; } };
const project = (row: Row) => ({ ...row, brief: parsed(row.brief), result: parsed(row.result), error: parsed(row.error), refusals: parsed(row.refusals) ?? [], rule: parsed(row.rule) });

/** Cursor paging keeps a newer event from pushing an already-read event into the next page. */
export async function dispatchList(store: Store, repositoryId: string, params: URLSearchParams) {
  const integer = (name: string, fallback: number, max: number) => {
    const value = params.get(name); if (value === null) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) fail(400, 'invalid_dispatch_filter');
    return Number(value);
  };
  const limit = Math.min(100, Math.max(1, integer('limit', 50, Number.MAX_SAFE_INTEGER))), offset = integer('offset', 0, Number.MAX_SAFE_INTEGER);
  const filters: Record<string, string> = {};
  for (const [name, options] of [['state', ['pending', 'dispatching', 'decided', 'failed', 'filtered']], ['decision', ['create', 'continue', 'ignore']]] as const) {
    const value = params.get(name); if (!value) continue;
    if (!(options as readonly string[]).includes(value)) fail(400, 'invalid_dispatch_filter');
    filters[name] = value;
  }
  const type = params.get('type');
  if (type) { if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(type)) fail(400, 'invalid_dispatch_filter'); filters.type = type; }
  for (const name of ['from', 'until']) {
    const value = params.get(name); if (!value) continue;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) fail(400, 'invalid_dispatch_filter');
    const normalized = new Date(value).toISOString();
    if (normalized !== value && normalized.replace('.000Z', 'Z') !== value) fail(400, 'invalid_dispatch_filter');
    filters[name] = normalized;
  }
  if (filters.from && filters.until && filters.from >= filters.until) fail(400, 'invalid_dispatch_filter');
  const sql = store.pg.sql, scope = JSON.stringify([repositoryId, filters]);
  const where = Object.entries(filters).map(([name, value]) => name === 'from' ? sql`AND created_at>=${value}`
    : name === 'until' ? sql`AND created_at<${value}` : sql`AND ${sql(name)}=${value}`);
  const cursor = params.get('cursor');
  if (cursor) {
    if (cursor.length > 1500) return fail(400, 'invalid_dispatch_cursor');
    let value: unknown;
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { fail(400, 'invalid_dispatch_cursor'); }
    if (offset || !Array.isArray(value) || value.length !== 3 || typeof value[0] !== 'string' || !Number.isFinite(Date.parse(value[0])) || !Number.isSafeInteger(value[1]) || value[1] < 1 || value[2] !== scope) return fail(400, 'invalid_dispatch_cursor');
    where.push(sql`AND (created_at,seq)<(${value[0]},${value[1]})`);
  }
  const [rows, [queueSummaryRow]] = await Promise.all([
    sql`SELECT ${sql.unsafe(columns)},seq AS cursor_row FROM dispatch_events WHERE repository_id=${repositoryId} ${where.length ? where : sql``}
      ORDER BY created_at DESC,seq DESC LIMIT ${limit + 1} OFFSET ${offset}`,
    sql<{
      pending_count: number;
      dispatching_count: number;
      oldest_pending_at: string | null;
    }[]>`SELECT
        count(*) FILTER (WHERE state = 'pending')::int AS pending_count,
        count(*) FILTER (WHERE state = 'dispatching')::int AS dispatching_count,
        min(created_at) FILTER (WHERE state = 'pending') AS oldest_pending_at
      FROM dispatch_events
      WHERE repository_id = ${repositoryId} AND state IN ('pending', 'dispatching')`,
  ]);
  const page = rows.slice(0, limit), last = page.at(-1), hasMore = rows.length > limit;
  const queue_summary = {
    pending_count: Number(queueSummaryRow?.pending_count ?? 0),
    dispatching_count: Number(queueSummaryRow?.dispatching_count ?? 0),
    oldest_pending_at: queueSummaryRow?.oldest_pending_at ? String(queueSummaryRow.oldest_pending_at) : null,
  };
  return { events: page.map(({ cursor_row, ...row }) => project(row)), has_more: hasMore, offset, limit,
    next_cursor: hasMore && last ? Buffer.from(JSON.stringify([last.created_at, last.cursor_row, scope])).toString('base64url') : null,
    queue_summary };
}

/** Deliberately excludes raw facts, candidate task inputs, credentials and the dispatch lease. */
export async function dispatchDetail(store: Store, repositoryId: string, id: string, params=new URLSearchParams()) {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT ${sql.unsafe(columns)},delivery_id FROM dispatch_events WHERE id=${id} AND repository_id=${repositoryId}`;
  if (!row) return fail(404, 'dispatch_event_not_found');
  const cursor=params.get('failure_before');if(cursor!==null&&(!/^[1-9]\d*$/.test(cursor)||!Number.isSafeInteger(Number(cursor))))fail(400,'invalid_dispatch_failure_cursor');
  return { event: project(row), recovery:await dispatchRecovery(store,repositoryId,id,cursor===null?undefined:Number(cursor)), tasks: await sql`SELECT t.id,t.kind,t.status,e.relation FROM task_events e JOIN tasks t ON t.id=e.task_id
      WHERE e.event_id=${id} AND t.repository_id=${repositoryId} ORDER BY e.created_at,t.id`,
    retries: (await sql`SELECT requested_at,previous_attempts,previous_error FROM dispatch_retries WHERE event_id=${id} ORDER BY seq DESC LIMIT 50`)
      .map(row => ({ ...row, previous_error: parsed(row.previous_error) })) };
}
