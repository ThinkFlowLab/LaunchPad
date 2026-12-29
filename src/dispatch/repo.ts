import { randomId } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';
import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';

export const dispatchLeaseMs = 5 * 60_000;

/** Copies nothing reads any more (W11f; development_candidates W11e2), dropped with their mirror versions; before the
 * copies sync, since they reference the tasks copy. */
const unreadCopies = ['review_updates', 'dispatch_threads', 'development_candidates'];
export async function readDispatchEvent(store: Store, id: string, lock = false): Promise<Row | undefined> {
  const sql = store.pg.sql;
  return (await sql<Row[]>`SELECT *,lease_until>(extract(epoch FROM clock_timestamp())*1000)::bigint AS lease_live FROM dispatch_events WHERE id=${id} ${lock ? sql`FOR UPDATE` : sql``}`)[0];
}

export async function lockDispatchKeys(sql: Queryable, event: Row, skipLocked = false): Promise<boolean> {
  const keys = [`dispatch:thread:${event.thread_key}`];
  if (event.object_number != null) keys.push(`dispatch:object:${event.repository_id}:${event.object_type}:${event.object_number}`);
  for (const key of keys.sort()) {
    if (skipLocked) {
      const [row] = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
      if (!row?.locked) return false;
    } else await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
  return true;
}

const isHead = (sql: Queryable) => sql`
  NOT EXISTS (SELECT 1 FROM dispatch_events p WHERE p.thread_key=e.thread_key
    AND p.state IN ('pending','dispatching') AND p.seq<e.seq)
  AND (e.object_number IS NULL OR e.object_type IS NULL OR NOT EXISTS (SELECT 1 FROM dispatch_events p
    WHERE p.repository_id=e.repository_id AND p.object_type=e.object_type AND p.object_number=e.object_number
    AND p.state IN ('pending','dispatching') AND p.seq<e.seq))`;

const due = (sql: Queryable, pendingNowMs?: number) => {
  const pgNow = sql`(extract(epoch FROM statement_timestamp())*1000)::bigint`;
  const pendingNow = pendingNowMs !== undefined ? sql`${pendingNowMs}` : pgNow;
  return sql`
    ((e.state='pending' AND e.next_run_at<=${pendingNow}) OR (e.state='dispatching' AND e.lease_until<=${pgNow}))`;
};

export interface DispatchHeadCandidate {
  id: string;
  thread_key: string;
  repository_id: string;
  object_type: string | null;
  object_number: number | null;
}

async function claimCandidateRow(
  store: Store,
  candidate: DispatchHeadCandidate,
  instanceId: string,
  pendingNowMs?: number,
): Promise<Row | undefined> {
  return store.pg.transaction(async tx => {
    if (!await lockDispatchKeys(tx, candidate, true)) return;
    const [head] = await tx`SELECT id FROM dispatch_events e WHERE id=${candidate.id} AND ${due(tx, pendingNowMs)} AND ${isHead(tx)} FOR UPDATE SKIP LOCKED`;
    if (!head) return;
    const [row] = await tx<Row[]>`UPDATE dispatch_events SET state='dispatching', lease=${randomId()}, lease_owner=${instanceId},
      lease_until=(extract(epoch FROM clock_timestamp())*1000)::bigint+${dispatchLeaseMs}, attempts=attempts+1
      WHERE id=${candidate.id} RETURNING *`;
    return row;
  });
}

export async function listDueDispatchHeads(
  store: Store,
  excluded: string[] = [],
  pendingNowMs?: number,
  limit = 50,
): Promise<Row[]> {
  const sql = store.pg.sql;
  const pgNow = sql`(extract(epoch FROM statement_timestamp())*1000)::bigint`;
  const pendingNow = pendingNowMs !== undefined ? sql`${pendingNowMs}` : pgNow;
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return sql<Row[]>`
    WITH active AS MATERIALIZED (
      SELECT id, seq, state, thread_key, repository_id, object_type, object_number, next_run_at, lease_until
      FROM dispatch_events
      WHERE state IN ('pending', 'dispatching')
    ),
    ranked AS (
      SELECT id, seq, state, thread_key, repository_id, object_type, object_number, next_run_at, lease_until,
        min(seq) OVER (PARTITION BY thread_key) AS thread_head_seq,
        CASE WHEN object_number IS NULL OR object_type IS NULL THEN seq
             ELSE min(seq) OVER (PARTITION BY repository_id, object_type, object_number) END AS object_head_seq
      FROM active
    ),
    due_heads AS (
      SELECT id, seq
      FROM ranked
      WHERE seq = thread_head_seq
        AND seq = object_head_seq
        AND ((state = 'pending' AND next_run_at <= ${pendingNow}) OR (state = 'dispatching' AND lease_until <= ${pgNow}))
        AND NOT (id = ANY(${excluded}::text[]))
      ORDER BY seq
      LIMIT ${safeLimit}
    )
    SELECT e.*
    FROM due_heads h
    JOIN dispatch_events e ON e.id = h.id
    ORDER BY h.seq`;
}

export async function claimDispatchEventById(
  store: Store,
  candidate: DispatchHeadCandidate,
  pendingNowMs?: number,
): Promise<Row | undefined> {
  const instance = engineInstance(store);
  await instance.start(store.pg);
  return claimCandidateRow(store, candidate, instance.id, pendingNowMs);
}

export async function claimDispatchEvent(store: Store, excluded: string[] = [], pendingNowMs?: number): Promise<Row | undefined> {
  const instance = engineInstance(store);
  await instance.start(store.pg);
  const sql = store.pg.sql;
  const pgNow = sql`(extract(epoch FROM statement_timestamp())*1000)::bigint`;
  const pendingNow = pendingNowMs !== undefined ? sql`${pendingNowMs}` : pgNow;
  // Scan active events (`pending` / `dispatching`) once via the `dispatch_events_thread_head` partial index inside a
  // MATERIALIZED CTE, compute per-thread and per-object head sequences via window functions in O(N log N) regardless
  // of ANALYZE freshness, then filter to due/non-excluded heads in arrival order in a single query.
  const candidates = await sql<Row[]>`
    WITH active AS MATERIALIZED (
      SELECT id, seq, state, thread_key, repository_id, object_type, object_number, next_run_at, lease_until
      FROM dispatch_events
      WHERE state IN ('pending', 'dispatching')
    ),
    ranked AS (
      SELECT id, seq, state, thread_key, repository_id, object_type, object_number, next_run_at, lease_until,
        min(seq) OVER (PARTITION BY thread_key) AS thread_head_seq,
        CASE WHEN object_number IS NULL OR object_type IS NULL THEN seq
             ELSE min(seq) OVER (PARTITION BY repository_id, object_type, object_number) END AS object_head_seq
      FROM active
    )
    SELECT id, thread_key, repository_id, object_type, object_number
    FROM ranked
    WHERE seq = thread_head_seq
      AND seq = object_head_seq
      AND ((state = 'pending' AND next_run_at <= ${pendingNow}) OR (state = 'dispatching' AND lease_until <= ${pgNow}))
      AND NOT (id = ANY(${excluded}::text[]))
    ORDER BY seq
    LIMIT 200`;
  for (const candidate of candidates) {
    const claimed = await claimCandidateRow(store, candidate as unknown as DispatchHeadCandidate, instance.id, pendingNowMs);
    if (claimed) return claimed;
  }
}

export async function recoverDispatchClaims(store: Store): Promise<void> {
  await engineInstance(store).start(store.pg);
  const sql = store.pg.sql;
  const owners = (await sql`SELECT DISTINCT lease_owner FROM dispatch_events WHERE state='dispatching' AND lease_owner IS NOT NULL`)
    .map(row => String(row.lease_owner));
  const dead = await orphanedOwners(store, owners);
  await sql`UPDATE dispatch_events SET state='pending',lease=NULL,lease_owner=NULL,lease_until=NULL,attempts=greatest(0,attempts-1)
    WHERE state='dispatching' AND (lease_owner IS NULL OR lease_owner=ANY(${dead}::text[]))`;
}

export function validDispatchLease(row: Row, token: string): boolean {
  return row.state === 'dispatching' && row.lease === token && row.lease_live === true;
}

export async function returnDispatchClaim(store: Store, id: string, token: string): Promise<void> {
  const sql = store.pg.sql;
  await sql`UPDATE dispatch_events SET state='pending',lease=NULL,lease_owner=NULL,lease_until=NULL,next_run_at=0,
    attempts=greatest(0,attempts-1) WHERE id=${id} AND lease=${token} AND state='dispatching'
      AND lease_until>extract(epoch from clock_timestamp())*1000`;
}

export async function closeObjectDispatches(store: Store, repo: string, type: string, number: number, reason: string, except?: string): Promise<void> {
  const sql = store.pg.sql;
  await sql`UPDATE dispatch_events SET state='decided',decision='ignore',reason=${reason},
    lease=NULL,lease_owner=NULL,lease_until=NULL,decided_at=${new Date().toISOString()}
    WHERE repository_id=${repo} AND object_type=${type} AND object_number=${number} AND state IN ('pending','failed')
    ${except ? sql`AND id<>${except}` : sql``}`;
}
