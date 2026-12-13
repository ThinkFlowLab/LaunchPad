import type { Store } from '../storage/database.js';
import { oldSqlTables } from '../db/old-sql.js';

export const metrics = oldSqlTables('pr-metrics', [
  'pr_lifecycle_metrics',
  'pr_lifecycle_events',
  'pr_outcome_attributions',
  'repository_delivery_health',
  'repository_nightly_health',
  'repository_nightly_runs',
  'pr_metrics_backfill_jobs',
]);

/** A delivery can update events, counters and outcomes together. Serialize only that repository's writers. */
export function writeMetrics<T>(store: Store, repositoryId: string, update: () => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pr-metrics:' + repositoryId}, 0))`;
    return update();
  });
}
