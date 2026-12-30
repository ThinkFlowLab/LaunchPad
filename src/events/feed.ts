import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';

export const PLATFORM_EVENT_FEED_LOCK_KEY = 'channel_event_feed';
export const CHANNEL_SUBSCRIPTIONS_CONSUMER_ID = 'channel_event_subscriptions';
export const AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID = 'agent_event_subscriptions';

export function notificationSubscriptionConsumerId(subscriptionId: string): string {
  return `notification_subscriptions:${subscriptionId}`;
}

export interface AppendPlatformEventInput {
  event_key: string;
  project_id: string;
  event_type: string;
  dedup_key: string;
  incident?: string | null;
  payload: string;
  created_at: number;
}

/**
 * Atomically appends one normalized platform or GitHub event to the unified `channel_event_feed`
 * in a single statement: acquiring the shared feed advisory lock in a `MATERIALIZED` CTE before
 * `INSERT` guarantees sequence allocation (`id`) cannot race ahead of a consumer's exclusive horizon
 * while avoiding explicit transaction/lock round-trip overhead on autocommit callers. Idempotent on `event_key`.
 */
export async function appendPlatformEvent(
  sql: Queryable,
  input: AppendPlatformEventInput,
): Promise<number | null> {
  const rows = await sql`
    WITH locked AS MATERIALIZED (
      SELECT pg_advisory_xact_lock_shared(hashtextextended(${PLATFORM_EVENT_FEED_LOCK_KEY}, 0))
    )
    INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    SELECT ${input.event_key}, ${input.project_id}, ${input.event_type}, ${input.dedup_key}, ${input.incident ?? null}, ${input.payload}, ${input.created_at}
    FROM locked
    ON CONFLICT (event_key) DO NOTHING
    RETURNING id`;
  return rows.length ? Number(rows[0]!.id) : null;
}

export interface AcquireFeedHorizonOptions {
  /**
   * When false (default for background polling ticks), returns `null` immediately if any writer
   * currently holds the shared feed lock instead of queuing an exclusive lock waiter.
   * When true (explicit `fanout()` / `fanOut()`), retries `pg_try_advisory_xact_lock` in short
   * non-blocking slices until writers commit, preventing PostgreSQL FIFO lock-queue inversion
   * where a waiting exclusive lock would otherwise block subsequent concurrent writers.
   */
  waitForWriters?: boolean;
  /** Optional predicate to abort waiting cleanly during shutdown. */
  isStopped?: () => boolean;
  /** Maximum time to wait when `waitForWriters` is true (default 30s). */
  maxWaitMs?: number;
  /** Retry interval between non-blocking lock probes (default 15ms). */
  retryIntervalMs?: number;
}

/**
 * Probes the exclusive feed advisory lock without entering PostgreSQL's blocking lock queue and reads
 * the settled high-water `id`. Because writers hold the shared lock until commit, when the try-lock
 * succeeds no uncommitted event with `id <= horizon` can appear later, and when writers are active
 * returning immediately avoids queueing subsequent shared-lock writers behind an exclusive waiter.
 */
export async function tryAcquirePlatformEventFeedHorizon(store: Store): Promise<number | null> {
  return store.pg.transaction(async sql => {
    const [lock] = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${PLATFORM_EVENT_FEED_LOCK_KEY}, 0)) AS locked`;
    if (!lock?.locked) return null;
    const [row] = await sql`SELECT coalesce(max(id), 0) AS max_id FROM channel_event_feed`;
    return Number(row?.max_id ?? 0);
  });
}

/**
 * Atomically probes the exclusive feed advisory lock (non-blocking) and reads both a consumer's
 * current cursor and the settled high-water `id` in one short transaction.
 */
export async function tryAcquirePlatformEventFeedWindow(
  store: Store,
  consumerId: string,
): Promise<{ cursor: number; horizon: number } | null> {
  return store.pg.transaction(async sql => {
    const [lock] = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${PLATFORM_EVENT_FEED_LOCK_KEY}, 0)) AS locked`;
    if (!lock?.locked) return null;
    const cursorRow = await readEventFeedCursor(sql, consumerId, { forUpdate: true });
    const [maxRow] = await sql`SELECT coalesce(max(id), 0) AS max_id FROM channel_event_feed`;
    return {
      cursor: cursorRow.sequence,
      horizon: Number(maxRow?.max_id ?? 0),
    };
  });
}

/**
 * Acquires a settled high-water `id` on `channel_event_feed` using non-blocking `pg_try_advisory_xact_lock`
 * probes so consumers never cause PostgreSQL FIFO lock-queue inversion against concurrent writers.
 */
export async function acquirePlatformEventFeedHorizon(
  store: Store,
  options: AcquireFeedHorizonOptions = {},
): Promise<number | null> {
  const wait = options.waitForWriters ?? true;
  const retryMs = Math.max(5, options.retryIntervalMs ?? 15);
  const deadline = Date.now() + Math.max(retryMs, options.maxWaitMs ?? 30_000);
  for (;;) {
    if (options.isStopped?.()) return null;
    const horizon = await tryAcquirePlatformEventFeedHorizon(store);
    if (horizon !== null) return horizon;
    if (!wait || Date.now() >= deadline) return null;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, retryMs);
      timer.unref();
    });
  }
}

/**
 * Acquires `{ cursor, horizon }` for a single consumer using non-blocking `pg_try_advisory_xact_lock`
 * probes so background polling never stalls concurrent feed writers.
 */
export async function acquirePlatformEventFeedWindow(
  store: Store,
  consumerId: string,
  options: AcquireFeedHorizonOptions = {},
): Promise<{ cursor: number; horizon: number } | null> {
  const wait = options.waitForWriters ?? true;
  const retryMs = Math.max(5, options.retryIntervalMs ?? 15);
  const deadline = Date.now() + Math.max(retryMs, options.maxWaitMs ?? 30_000);
  for (;;) {
    if (options.isStopped?.()) return null;
    const win = await tryAcquirePlatformEventFeedWindow(store, consumerId);
    if (win !== null) return win;
    if (!wait || Date.now() >= deadline) return null;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, retryMs);
      timer.unref();
    });
  }
}

/** Reads a consumer's cursor from `event_feed_cursors`, optionally locking the row with `FOR UPDATE`. */
export async function readEventFeedCursor(
  sql: Queryable,
  consumerId: string,
  options: { forUpdate?: boolean } = {},
): Promise<{ found: boolean; sequence: number }> {
  const rows = options.forUpdate
    ? await sql`SELECT sequence FROM event_feed_cursors WHERE consumer_id=${consumerId} FOR UPDATE`
    : await sql`SELECT sequence FROM event_feed_cursors WHERE consumer_id=${consumerId}`;
  if (!rows.length) return { found: false, sequence: 0 };
  return { found: true, sequence: Number(rows[0]!.sequence ?? 0) };
}

/** Monotonically advances (or initializes) a consumer's cursor in `event_feed_cursors`. */
export async function advanceEventFeedCursor(
  sql: Queryable,
  consumerId: string,
  sequence: number,
  nowMs = Date.now(),
): Promise<void> {
  const seq = Math.max(0, Math.trunc(sequence));
  await sql`
    INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
    VALUES (${consumerId}, ${seq}, ${nowMs})
    ON CONFLICT (consumer_id) DO UPDATE SET
      sequence = GREATEST(event_feed_cursors.sequence, EXCLUDED.sequence),
      updated_at = EXCLUDED.updated_at`;
}

/** Removes a retired consumer's cursor row from `event_feed_cursors`. */
export async function deleteEventFeedCursor(sql: Queryable, consumerId: string): Promise<void> {
  await sql`DELETE FROM event_feed_cursors WHERE consumer_id=${consumerId}`;
}
