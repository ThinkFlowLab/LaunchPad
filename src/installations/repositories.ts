import type { Store } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';

// Writes to one repository's rows of `installed_repositories` (PostgreSQL, design/postgresql W1 §4.3) that come from
// outside a listing: a reported visibility, and a project's removal.

/**
 * Records the visibility GitHub reported for a repository on every account that sees it.
 * Reads lock-free first and only takes `FOR UPDATE` and writes when at least one row actually differs from `isPrivate`.
 * When `txSql` is provided (or the caller is already inside a transaction), reuses that transaction without opening a
 * nested savepoint. Returns each account's row as it was, so a caller can tell a repository that just changed.
 */
export async function setRepositoryPrivacy(
  store: Store,
  repositoryId: string,
  isPrivate: boolean,
  txSql?: TransactionSql,
): Promise<{ account_id: string; private: boolean }[]> {
  const activeTx = txSql ?? (store.pg.inTransaction ? store.pg.sql as TransactionSql : undefined);
  const reader: Queryable = activeTx ?? store.pg.sql;
  const current = (await reader`SELECT account_id, private FROM installed_repositories
    WHERE repository_id = ${repositoryId} ORDER BY account_id`)
    .map(row => ({ account_id: String(row.account_id), private: Boolean(row.private) }));
  if (!current.some(row => row.private !== isPrivate)) return current;

  const apply = async (sql: TransactionSql): Promise<{ account_id: string; private: boolean }[]> => {
    const before = (await sql`SELECT account_id, private FROM installed_repositories
      WHERE repository_id = ${repositoryId} ORDER BY account_id FOR UPDATE`)
      .map(row => ({ account_id: String(row.account_id), private: Boolean(row.private) }));
    if (before.some(row => row.private !== isPrivate)) {
      await sql`UPDATE installed_repositories SET private = ${isPrivate} WHERE repository_id = ${repositoryId} AND private <> ${isPrivate}`;
      await store.changes.changed('installed_repositories');
    }
    return before;
  };

  return activeTx ? apply(activeTx) : store.pg.transaction(apply);
}

/** Forgets a removed project's repository: what each account saw of it, and whether it was hidden. */
export async function forgetInstalledRepository(store: Store, repositoryId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM installed_repositories WHERE repository_id = ${repositoryId}`;
    await sql`DELETE FROM repository_visibility WHERE repository_id = ${repositoryId}`;
    await store.changes.changed('installed_repositories');
  });
}
