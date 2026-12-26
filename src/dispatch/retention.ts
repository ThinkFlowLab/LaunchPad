import type { Store } from '../storage/database.js';

export const DISPATCH_FILTERED_RETENTION_DAYS = 7;
export const DISPATCH_SUBSCRIPTION_CHECK_RETENTION_DAYS = 7;
export const DISPATCH_DECIDED_RETENTION_DAYS = 30;
export const DISPATCH_THREADS_FALLBACK_DAYS = 30;
export const DISPATCH_FAILURES_FALLBACK_DAYS = 30;
export const filteredRetentionMs = DISPATCH_FILTERED_RETENTION_DAYS * 86_400_000;

const endedTaskStatuses = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];
const activeThreadTaskStates = [
  'queued', 'retry_wait', 'waiting_coordination', 'waiting_event', 'waiting_configuration',
  'waiting_environment', 'waiting_permission', 'waiting_publication', 'waiting_pr_head',
  'running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready',
];

/**
 * Deletes expired `filtered` rows from `dispatch_events` in bounded batches using the `dispatch_events_filtered`
 * partial index (or `dispatch_events_repository` when scoped to a single repository with a shorter window).
 */
export async function pruneFiltered(
  store: Store,
  now = Date.now(),
  limit = 500,
  options?: { repositoryId?: string; retentionMs?: number },
): Promise<number> {
  const before = new Date(now - (options?.retentionMs ?? filteredRetentionMs)).toISOString();
  if (options?.repositoryId) {
    return (await store.pg.sql`DELETE FROM dispatch_events WHERE id IN (
      SELECT id FROM dispatch_events
      WHERE repository_id=${options.repositoryId} AND state='filtered' AND created_at<${before}
      ORDER BY created_at, seq LIMIT ${limit}
    )`).count;
  }
  return (await store.pg.sql`DELETE FROM dispatch_events WHERE id IN (
    SELECT id FROM dispatch_events
    WHERE state='filtered' AND created_at<${before}
    ORDER BY created_at LIMIT ${limit}
  )`).count;
}

/**
 * Deletes terminal `decided` rows from `dispatch_events` older than `before` in bounded batches using the disjoint
 * `dispatch_events_decided_sub_check` / `dispatch_events_decided_other` partial indexes.
 * Never touches `pending`, `dispatching`, or `failed` rows, and preserves events still referenced by active tasks or
 * dormant open-PR development tasks whose `$dispatchMerge` wake/update refs may still be read.
 */
export async function pruneDecidedDispatchEvents(
  store: Store,
  repositoryId: string,
  before: string,
  options: { subscriptionCheck: boolean; limit?: number },
): Promise<number> {
  const limit = options.limit ?? 500;
  if (options.subscriptionCheck) {
    return (await store.pg.sql`DELETE FROM dispatch_events WHERE id IN (
      SELECT e.id FROM dispatch_events e
      WHERE e.repository_id=${repositoryId}
        AND e.state='decided'
        AND e.type='subscription.check'
        AND COALESCE(e.decided_at, e.created_at)<${before}
        AND NOT EXISTS (
          SELECT 1 FROM task_events te JOIN tasks t ON t.id=te.task_id
          WHERE te.event_id=e.id AND t.status<>ALL(${endedTaskStatuses}::text[])
        )
      ORDER BY COALESCE(e.decided_at, e.created_at), e.seq
      LIMIT ${limit}
    )`).count;
  }
  return (await store.pg.sql`DELETE FROM dispatch_events WHERE id IN (
    SELECT e.id FROM dispatch_events e
    WHERE e.repository_id=${repositoryId}
      AND e.state='decided'
      AND e.type<>'subscription.check'
      AND COALESCE(e.decided_at, e.created_at)<${before}
      AND NOT EXISTS (
        SELECT 1 FROM task_events te JOIN tasks t ON t.id=te.task_id
        WHERE te.event_id=e.id
          AND (
            t.status<>ALL(${endedTaskStatuses}::text[])
            OR (
              t.status IN ('pr_opened', 'completed')
              AND EXISTS (
                SELECT 1 FROM bot_pull_requests bp
                LEFT JOIN bot_pr_states s ON s.repository_id=bp.repository_id AND s.number=bp.number
                LEFT JOIN review_objects o ON o.repository_id=bp.repository_id AND o.kind='review.pr' AND o.object_number=bp.number
                WHERE bp.source_task_id=t.id
                  AND (s.state IS NULL OR lower(s.state)='open')
                  AND o.closed_at IS NULL
              )
            )
          )
      )
    ORDER BY COALESCE(e.decided_at, e.created_at), e.seq
    LIMIT ${limit}
  )`).count;
}

export async function pruneDispatchFailures(store: Store, repositoryId: string, before: string, limit = 500): Promise<number> {
  const rows = await store.pg.sql`DELETE FROM dispatch_failures f USING (
    SELECT f.event_id,f.attempt FROM dispatch_failures f JOIN dispatch_events e ON e.id=f.event_id
    WHERE e.repository_id=${repositoryId} AND f.created_at<${before}
      AND NOT (e.state IN ('pending','dispatching') AND f.attempt >= e.attempts AND e.attempts > 0)
    ORDER BY f.created_at LIMIT ${limit}
  ) old WHERE f.event_id=old.event_id AND f.attempt=old.attempt RETURNING f.event_id,f.attempt`;
  return rows.length;
}

export async function pruneDispatchThreads(store: Store, repositoryId: string, before: string, limit = 500): Promise<number> {
  const rows = await store.pg.sql`DELETE FROM dispatch_threads WHERE updated_at<${before} AND thread_key IN (
    SELECT dt.thread_key FROM dispatch_threads dt WHERE dt.repository_id=${repositoryId} AND dt.updated_at<${before}
      AND NOT EXISTS (
        SELECT 1 FROM dispatch_events e
        WHERE e.thread_key=dt.thread_key AND e.state IN ('pending','dispatching','failed')
      )
      AND NOT EXISTS (
        SELECT 1 FROM dispatch_events e
        WHERE e.thread_key=dt.thread_key AND e.state IN ('decided','filtered') AND e.created_at>=${before}
      )
      AND (dt.active_task_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.id=dt.active_task_id AND (
          t.status=ANY(${activeThreadTaskStates}::text[])
          OR (
            t.status IN ('pr_opened', 'completed')
            AND EXISTS (
              SELECT 1 FROM bot_pull_requests bp
              LEFT JOIN bot_pr_states s ON s.repository_id=bp.repository_id AND s.number=bp.number
              LEFT JOIN review_objects o ON o.repository_id=bp.repository_id AND o.kind='review.pr' AND o.object_number=bp.number
              WHERE bp.source_task_id=t.id
                AND (s.state IS NULL OR lower(s.state)='open')
                AND o.closed_at IS NULL
            )
          )
        )
      ))
      AND (dt.object_number IS NULL OR NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.repository_id=dt.repository_id AND t.object_number=dt.object_number AND (
          t.status=ANY(${activeThreadTaskStates}::text[])
          OR (
            t.status IN ('pr_opened', 'completed')
            AND EXISTS (
              SELECT 1 FROM bot_pull_requests bp
              LEFT JOIN bot_pr_states s ON s.repository_id=bp.repository_id AND s.number=bp.number
              LEFT JOIN review_objects o ON o.repository_id=bp.repository_id AND o.kind='review.pr' AND o.object_number=bp.number
              WHERE bp.source_task_id=t.id
                AND (s.state IS NULL OR lower(s.state)='open')
                AND o.closed_at IS NULL
            )
          )
        )
      ))
    ORDER BY dt.updated_at LIMIT ${limit}
  ) RETURNING thread_key`;
  return rows.length;
}

/**
 * Removes legacy one-shot `%:event:subscription.check:%` shell threads once they have no pending/dispatching events
 * or active tasks, using the `dispatch_threads_sub_check` partial index.
 */
export async function pruneLegacySubscriptionCheckThreads(store: Store, repositoryId: string, limit = 500): Promise<number> {
  const rows = await store.pg.sql`DELETE FROM dispatch_threads WHERE thread_key IN (
    SELECT dt.thread_key FROM dispatch_threads dt
    WHERE dt.repository_id=${repositoryId}
      AND dt.thread_key LIKE '%:event:subscription.check:%'
      AND NOT EXISTS (SELECT 1 FROM dispatch_events e WHERE e.thread_key=dt.thread_key AND e.state IN ('pending','dispatching'))
      AND (dt.active_task_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=dt.active_task_id AND t.status=ANY(${activeThreadTaskStates}::text[])))
    ORDER BY dt.updated_at, dt.thread_key
    LIMIT ${limit}
  ) RETURNING thread_key`;
  return rows.length;
}
