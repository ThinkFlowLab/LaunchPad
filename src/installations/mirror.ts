import { oldShape } from '../db/old-sql.js';
import type { Queryable } from '../db/database.js';
import type { Row } from '../storage/database.js';

// The installation archive and the repositories each account sees live in PostgreSQL (design/postgresql, W1 §4.3); their
// SQLite copies went with W12d. The sync outcomes are read here in the shape the console shows.

/** Each account's last sync outcome (as the console shows it: time, error, repository count), of one account or all. */
export async function installationSyncs(sql: Queryable, accountId?: string): Promise<Row[]> {
  return oldShape(await sql`SELECT s.account_id, s.synced_at, s.sync_error AS error, s.repositories, a.name AS account_name
    FROM account_syncs s JOIN accounts a ON a.id = s.account_id
    WHERE (s.synced_at IS NOT NULL OR s.sync_error IS NOT NULL) ${accountId === undefined ? sql`` : sql`AND s.account_id = ${accountId}`}
    ORDER BY s.account_id`) as Row[];
}
