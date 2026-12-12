import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Store } from '../storage/database.js';
import type { Json } from '../core/security.js';

// A webhook that is refused (unknown endpoint, bad signature, oversized body) is still worth an audit row, but never at
// the sender's chosen size: one row is a digest, the refused archive keeps at most 500 rows within 7 days, and every
// bound here is readable from the delivery list so hitting a limit is visible instead of silent.
export const rejectedAudit = Object.freeze({ summaryBytes: 256, headerBytes: 1024, maxRows: 500, maxAgeMs: 7 * 24 * 60 * 60 * 1000 });
// Every outcome a refusal can have; a closed set so each query reaches delivery_status_time by its first column instead
// of scanning deliveries for NOT accepted.
export const rejectedStatuses = ['unknown_endpoint', 'invalid_signature', 'payload_too_large', 'invalid_payload', 'missing_event_or_delivery'] as const;
// The running count of pruned rows, a platform setting added to in the prune's transaction.
const PRUNED_TOTAL = 'deliveries.rejected_pruned_total' as const;

/** What is kept for a refused request: the outcome, the received length and a digest, never the body. */
export function rejectionSummary(outcome: string, bytes: Buffer, truncated: boolean): Buffer {
  return Buffer.from(JSON.stringify({ rejected: outcome, bytes: bytes.length, truncated,
    sha256: createHash('sha256').update(bytes).digest('hex') }));
}

/** Only the headers that identify the delivery; a sender cannot inflate a refused row with other header values. */
export function rejectionHeaders(headers: IncomingHttpHeaders): Json {
  const pick = (name: string, max: number) => String(headers[name] ?? '').slice(0, max);
  return { 'x-github-event': pick('x-github-event', 100), 'x-github-delivery': pick('x-github-delivery', 200),
    'content-type': pick('content-type', 80), 'user-agent': pick('user-agent', 120) };
}

/** Drops refused rows past the age window and makes room for one new refused row inside the row cap, in the caller's transaction. */
export async function pruneRejectedArchive(store: Store, now: number): Promise<void> {
  const sql = store.pg.sql, statuses = [...rejectedStatuses];
  const aged = await sql`DELETE FROM deliveries WHERE status = ANY(${statuses}::text[]) AND received_at < ${new Date(now - rejectedAudit.maxAgeMs)} RETURNING id`;
  const [count] = await sql`SELECT count(*)::int AS n FROM deliveries WHERE status = ANY(${statuses}::text[])`;
  const rows = Number(count?.n ?? 0);
  // The refused rows are few (the cap), so they are read by status and sorted; ordered by time alone, the planner would
  // walk every accepted delivery through delivery_time to find them.
  const capped = rows >= rejectedAudit.maxRows ? await sql`WITH refused AS MATERIALIZED (
      SELECT id, received_at FROM deliveries WHERE status = ANY(${statuses}::text[]))
    DELETE FROM deliveries WHERE id IN (SELECT id FROM refused ORDER BY received_at, id LIMIT ${rows - rejectedAudit.maxRows + 1}) RETURNING id` : [];
  const removed = [...aged, ...capped].map(row => row.id);
  if (!removed.length) return;
  await store.settings.add(PRUNED_TOTAL, removed.length);
}

/** The refused archive as it stands, with the bounds it enforces, for the delivery list. */
export async function rejectedArchiveState(store: Store): Promise<Json> {
  const [row] = await store.pg.sql`SELECT count(*)::int AS rows, COALESCE(sum(length(payload)), 0)::bigint AS bytes FROM deliveries
    WHERE status = ANY(${[...rejectedStatuses]}::text[])`;
  return { rows: Number(row?.rows ?? 0), bytes: Number(row?.bytes ?? 0),
    pruned_total: Number(store.settings.get(PRUNED_TOTAL) ?? 0),
    max_rows: rejectedAudit.maxRows, max_age_ms: rejectedAudit.maxAgeMs,
    summary_bytes: rejectedAudit.summaryBytes, header_bytes: rejectedAudit.headerBytes };
}
