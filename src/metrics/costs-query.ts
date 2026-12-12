import type { Database } from '../db/database.js';
import type { Row } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { legacyKindName, legacyTaskCategories } from '../projects/legacy-kinds.js';
import { oldRows } from '../tasks/repo/shape.js';

export interface CostsQueryInput {
  start: string;
  end: string;
  since: string;
  until: string;
  currency: string;
  timezone: string;
  repo: string | null;
  /** The projects the reader may see; null for every project. */
  repositories: string[] | null;
  nowMs: number;
  /** When collecting run time and usage began (a platform setting the start records); null before. */
  collectionStartedAt: string | null;
}

/**
 * The aggregation for `/api/costs`, in PostgreSQL: four reads in one read-only snapshot. A day is the reader's calendar
 * day (`AT TIME ZONE`, historical offsets included); the timestamp bounds `since`/`until` keep the indexed range
 * (model_request_date, tasks_repo_created) and the local date predicate removes the padding on either side.
 */
export async function queryCosts(db: Database, input: CostsQueryInput): Promise<Json> {
  return db.transaction(async sql => {
    const day = (column: string) => sql`to_char(${sql.unsafe(column)} AT TIME ZONE ${input.timezone}, 'YYYY-MM-DD')`;
    const visible = (column: string) => input.repositories === null ? sql`true` : sql`${sql.unsafe(column)} = ANY(${input.repositories}::text[])`;
    const project = (column: string) => input.repo ? sql`AND ${sql.unsafe(column)} = ${input.repo}` : sql``;
    const scoped = sql`${visible('q.repository_id')} AND q.requested_at >= ${input.since}::timestamptz AND q.requested_at < ${input.until}::timestamptz
      AND ${day('q.requested_at')} BETWEEN ${input.start} AND ${input.end} ${project('q.repository_id')}`;
    const priced = sql`${scoped} AND (q.currency = ${input.currency} OR q.currency IS NULL)`;
    const [rows, prices, others, taskRows] = await Promise.all([
      sql`SELECT ${day('q.requested_at')} AS date,q.repository_id,r.full_name,sum(q.cost) AS cost,count(*)::int AS requests,
        count(*) FILTER (WHERE q.cost IS NULL)::int AS unpriced_requests,
        count(*) FILTER (WHERE q.input_tokens IS NULL OR q.output_tokens IS NULL)::int AS usage_missing_requests,
        sum(q.input_tokens)::float8 AS input_tokens,sum(q.output_tokens)::float8 AS output_tokens,sum(q.cached_input_tokens)::float8 AS cached_input_tokens
        FROM model_requests q JOIN repositories r ON r.id=q.repository_id WHERE ${priced}
        GROUP BY 1,q.repository_id,r.full_name ORDER BY 1,q.repository_id LIMIT 5001`,
      sql`SELECT DISTINCT q.model_name,q.currency,q.input_per_million,q.output_per_million,q.cache_per_million
        FROM model_requests q WHERE ${priced} AND q.currency IS NOT NULL
        AND q.input_per_million IS NOT NULL AND q.output_per_million IS NOT NULL AND q.cache_per_million IS NOT NULL
        ORDER BY q.model_name,q.currency,q.input_per_million,q.output_per_million,q.cache_per_million`,
      sql`SELECT q.currency,count(*)::int AS requests FROM model_requests q JOIN repositories r ON r.id=q.repository_id
        WHERE ${scoped} AND q.currency IS NOT NULL AND q.currency<>${input.currency} GROUP BY q.currency ORDER BY q.currency`,
      // Run time accumulates closed intervals in runtime_ms; a running task adds the open one since active_since.
      sql`SELECT ${day('t.created_at')} AS date,t.repository_id,r.full_name,t.kind,
        CASE WHEN t.kind IN ('workflow.issue','workflow.pr') THEN 'reply' ELSE t.kind END AS workflow,count(*)::int AS count,
        sum(CASE WHEN NOT t.runtime_complete AND t.runtime_ms=0 AND t.active_since IS NULL THEN NULL
          ELSE t.runtime_ms+CASE WHEN t.active_since IS NOT NULL THEN greatest(0,${input.nowMs}::float8-extract(epoch FROM t.active_since)*1000)::bigint ELSE 0 END END)::float8 AS runtime_ms,
        count(*) FILTER (WHERE NOT t.runtime_complete)::int AS incomplete_tasks,
        count(*) FILTER (WHERE t.active_since IS NOT NULL)::int AS running_tasks
        FROM tasks t JOIN repositories r ON r.id=t.repository_id
        WHERE ${visible('t.repository_id')} AND t.created_at >= ${input.since}::timestamptz AND t.created_at < ${input.until}::timestamptz
          AND ${day('t.created_at')} BETWEEN ${input.start} AND ${input.end} ${project('t.repository_id')}
        GROUP BY 1,t.repository_id,r.full_name,t.kind ORDER BY 1,t.repository_id,t.kind,5`,
    ]).catch(error => {
      // A zone the JavaScript calendar knows but PostgreSQL does not (22023: time zone not recognized).
      if ((error as { code?: string })?.code === '22023') fail(400, 'invalid_statistics_timezone');
      throw error;
    });
    if (rows.length > 5000) fail(400, 'cost_range_too_large');
    return { rows: oldRows(rows) as Row[], prices: oldRows(prices) as Row[], others: oldRows(others) as Row[], taskRows: oldRows(taskRows) as Row[] };
  }, { isolation: 'repeatable read', readOnly: true }).then(({ rows, prices, others, taskRows }) => {
    const otherCurrencies = others.map(row => ({ currency: String(row.currency), requests: Number(row.requests) }));
    const workflowName = (row: Row) => legacyKindName(String(row.workflow)) ?? String(row.kind);
    for (const row of taskRows) row.name = workflowName(row);
    const taskDays = taskRows.filter(r => r.date !== null);
    const undated = taskRows.filter(r => r.date === null);
    const taskSummary = new Map<string, Row>();
    for (const row of taskDays) {
      const total = taskSummary.get(row.workflow) || {
        kind: row.kind,
        workflow: row.workflow,
        name: row.name,
        count: 0,
        runtime_ms: null,
        incomplete_tasks: 0,
        running_tasks: 0,
      };
      for (const key of ['count', 'incomplete_tasks', 'running_tasks']) total[key] += row[key];
      if (row.runtime_ms !== null) total.runtime_ms = (total.runtime_ms ?? 0) + row.runtime_ms;
      taskSummary.set(row.workflow, total);
    }
    const order = (row: Row) => {
      const at = legacyTaskCategories.findIndex(w => w.id === row.workflow);
      return at < 0 ? legacyTaskCategories.length : at;
    };
    const summaryRows = [...taskSummary.values()].sort((a, b) => order(a) - order(b) || String(a.name).localeCompare(String(b.name)));
    const collectionStartedAt = input.collectionStartedAt;

    return {
      from: input.start,
      to: input.end,
      currency: input.currency,
      timezone: input.timezone,
      days: rows,
      tasks: { days: taskDays, summary: summaryRows, undated },
      prices,
      other_currencies: otherCurrencies,
      collection_started_at: collectionStartedAt,
      summary: {
        cost: rows.reduce((n, r) => n + Number(r.cost || 0), 0),
        requests: rows.reduce((n, r) => n + r.requests, 0),
        unpriced_requests: rows.reduce((n, r) => n + r.unpriced_requests, 0),
        usage_missing_requests: rows.reduce((n, r) => n + r.usage_missing_requests, 0),
        ...Object.fromEntries(
          ['input_tokens', 'output_tokens', 'cached_input_tokens'].map(key => [
            key,
            rows.some(r => r[key] !== null) ? rows.reduce((n, r) => n + Number(r[key] || 0), 0) : null,
          ]),
        ),
      },
    };
  });
}
