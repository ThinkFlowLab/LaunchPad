import type { Store } from '../storage/database.js';
import { oldSqlTables, oldValue, pgText, type OldRow } from '../db/old-sql.js';

export const metrics = oldSqlTables('pr-metrics', [
  'pr_lifecycle_metrics',
  'pr_lifecycle_events',
  'pr_outcome_attributions',
  'repository_delivery_health',
  'repository_nightly_health',
  'repository_nightly_runs',
  'pr_metrics_backfill_jobs',
  'pr_lifecycle_files',
  'issue_lifecycle_metrics',
  'issue_lifecycle_events',
  'pr_ai_review_findings',
  'pr_gate_ci_runs',
  'repository_delivery_daily_snapshots',
]);

/**
 * Normalizes an approval JSON column the way `safeJsonArray(oldValue(column))` reads it: the collector stores a
 * JSON string holding a JSON array (double-encoded), while imports may hold a JSON array; everything else is [].
 */
export function normalizedApproverArraySql(column: 'human_approver_ids' | 'bot_approver_ids'): string {
  const text = `(${column} #>> '{}')`;
  return `CASE
    WHEN jsonb_typeof(${column}) = 'array' THEN ${column}
    WHEN jsonb_typeof(${column}) = 'string' AND pg_input_is_valid(${text}, 'jsonb')
      THEN CASE WHEN jsonb_typeof(${text}::jsonb) = 'array' THEN ${text}::jsonb ELSE '[]'::jsonb END
    ELSE '[]'::jsonb END`;
}

/**
 * Reads rows of pr-metrics aggregate queries in the legacy old-shape (ISO text timestamps, 0/1 booleans, JSON
 * text) without going through the shared `oldShape` mapper. Unlike `metrics.all`, callers must project
 * explicit columns so only the values an aggregate actually reads are decoded and converted. The statement
 * dialect and parameter handling are identical to `oldSqlTables.all` (`?` becomes `$n`, values stay bound).
 */
export async function fastAll(store: Store, text: string, ...params: unknown[]): Promise<OldRow[]> {
  const values = params.map(value => value === undefined ? null : typeof value === 'bigint' ? value.toString() : value);
  const rows = await store.pg.sql.unsafe(pgText(text), values as never[]);
  const out = new Array<OldRow>(rows.length);
  if (!rows.length) return out;
  const columns = Object.keys(rows[0] as unknown as Record<string, unknown>);
  const columnCount = columns.length;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as unknown as Record<string, unknown>;
    for (let c = 0; c < columnCount; c++) {
      const column = columns[c]!;
      const value = row[column];
      if (value === null || value === undefined) row[column] = null;
      else if (typeof value === 'string' || typeof value === 'number') continue;
      else if (typeof value === 'boolean') row[column] = value ? 1 : 0;
      else if (value instanceof Date) row[column] = value.toISOString();
      else if (typeof value === 'bigint' || value instanceof Uint8Array) continue;
      else row[column] = oldValue(value);
    }
    out[i] = row as unknown as OldRow;
  }
  return out;
}

export async function fastGet(store: Store, text: string, ...params: unknown[]): Promise<OldRow | undefined> {
  return (await fastAll(store, text, ...params))[0];
}

/**
 * Converges eagerly started reads. Each read gets a rejection observer at launch so a failure while another read
 * is still in flight can never become an unhandled rejection; awaiting through `settle` waits for every tracked
 * read to finish and then rethrows the original error, so a failed operation never degrades to success.
 */
export class ReadBatch {
  private readonly pending = new Set<Promise<unknown>>();

  start<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const done = () => { this.pending.delete(promise); };
    promise.then(done, done);
    return promise;
  }

  async settle<T>(promise: Promise<T>): Promise<T> {
    try {
      return await promise;
    } catch (error) {
      await Promise.allSettled([...this.pending]);
      throw error;
    }
  }
}

/** A delivery can update events, counters and outcomes together. Serialize only that repository's writers. */
export function writeMetrics<T>(store: Store, repositoryId: string, update: () => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pr-metrics:' + repositoryId}, 0))`;
    return update();
  });
}
