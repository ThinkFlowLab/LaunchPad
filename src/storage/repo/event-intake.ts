import type { Queryable } from '../../db/database.js';
import { oldRow } from '../../tasks/repo/shape.js';
import type { Row, Store } from '../database.js';

// Event intake lives in PostgreSQL (design/postgresql W5): received deliveries and their receipts, the inbox that
// processes them, the tasks' event subscriptions and the external executors' tables. `deliveries` kept a keyed SQLite
// copy until its last reader moved (W12c, retireUnreadCopies); every other table left SQLite at the cutover.

const deliveryColumns = `id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at,
  http_status, request_headers, payload, body_complete, response, payload_sha256, payload_bytes, payload_removed_at, payload_ref,
  payload_summary, dispatch_payload_sha256`;

/** One delivery in its old SQLite shape (ISO times, 0/1 flags, the body's bytes as a Buffer). */
export async function readDelivery(sql: Queryable, id: string): Promise<Row | undefined> {
  const [row] = await sql`SELECT ${sql.unsafe(deliveryColumns)} FROM deliveries WHERE id = ${id}`;
  return row ? oldRow(row) as Row : undefined;
}
