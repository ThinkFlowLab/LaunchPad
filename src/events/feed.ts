import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';

export const PLATFORM_EVENT_FEED_LOCK_KEY = 'channel_event_feed';
export const CHANNEL_SUBSCRIPTIONS_CONSUMER_ID = 'channel_event_subscriptions';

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
 * under the shared feed advisory lock so consumers taking an exclusive horizon never advance past
 * an uncommitted sequence. Idempotent on `event_key`.
 */
export async function appendPlatformEvent(
  sql: Queryable,
  input: AppendPlatformEventInput,
): Promise<number | null> {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${PLATFORM_EVENT_FEED_LOCK_KEY}, 0))`;
  const rows = await sql`
    INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES (${input.event_key}, ${input.project_id}, ${input.event_type}, ${input.dedup_key}, ${input.incident ?? null}, ${input.payload}, ${input.created_at})
    ON CONFLICT (event_key) DO NOTHING
    RETURNING id`;
  return rows.length ? Number(rows[0]!.id) : null;
}

/**
 * Acquires the exclusive feed advisory lock in a short transaction to read the settled high-water `id`.
 * Because every writer holds the shared lock until commit, no uncommitted event with `id <= horizon` can appear later.
 */
export async function acquirePlatformEventFeedHorizon(store: Store): Promise<number> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${PLATFORM_EVENT_FEED_LOCK_KEY}, 0))`;
    const [row] = await sql`SELECT coalesce(max(id), 0) AS max_id FROM channel_event_feed`;
    return Number(row?.max_id ?? 0);
  });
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
