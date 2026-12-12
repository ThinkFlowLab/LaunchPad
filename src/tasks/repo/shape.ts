import { oldValue, type OldRow } from '../../db/old-sql.js';

// The task tables live in PostgreSQL (design/postgresql W2). Code written against the SQLite tables reads rows in their
// old shape: ISO text for times, 0/1 for booleans, JSON text, and milliseconds for the few times SQLite kept as numbers.
// Their SQLite copies are gone (W12c, `retireUnreadCopies`); readers that still expect that shape go through `oldRow`.

/** Times SQLite kept as epoch milliseconds; every other time was ISO text. */
const millisecondColumns = new Set(['next_run_at', 'retry_cycle_started_at', 'active_since', 'issued_at', 'expires_at', 'revoked_at']);

/** One PostgreSQL row as the SQLite table held it. */
export function oldRow(row: Record<string, unknown>): OldRow {
  const out: OldRow = {};
  for (const [column, value] of Object.entries(row)) {
    out[column] = value instanceof Date && millisecondColumns.has(column) ? value.getTime() : oldValue(value);
  }
  return out;
}
export const oldRows = (rows: readonly Record<string, unknown>[]): OldRow[] => rows.map(oldRow);
/** A time in milliseconds (as the old columns held it) for a timestamptz parameter; 0 is the epoch, "due at once". */
export const at = (ms: number | null | undefined): Date | null => ms === null || ms === undefined ? null : new Date(Number(ms));
