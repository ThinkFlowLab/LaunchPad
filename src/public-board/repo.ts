import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';

// The public board's tables live in PostgreSQL (design/postgresql W8) and every reader reads them there (W11f): the
// collector's tick, the public pages and the console each read once per pass or request. Their SQLite copies are gone.

/** The board's tables an SQLite file may still have, children before parents. */
export const boardSourceTables = ['public_board_extension_runs', 'public_board_jobs', 'public_board_consents', 'public_board_extensions',
  'public_board_settings'];

/** Sets columns of one collection job (its active snapshot, its outcome). */
export async function updateBoardJob(store: Store, accountId: string, repositoryId: string, values: Record<string, string | number | null>, sql: Queryable = store.pg.sql): Promise<void> {
  await sql`UPDATE public_board_jobs SET ${sql(values)} WHERE account_id=${accountId} AND repository_id=${repositoryId}`;
}
