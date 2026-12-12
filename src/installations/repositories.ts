import type { Store } from '../storage/database.js';

// Writes to one repository's rows of `installed_repositories` (PostgreSQL, design/postgresql W1 §4.3) that come from
// outside a listing: a reported visibility, and a project's removal.

/**
 * Records the visibility GitHub reported for a repository on every account that sees it, before the caller's SQLite
 * transaction. Returns each account's row as it was, so the caller can tell a repository that just became public.
 */
export async function setRepositoryPrivacy(store: Store, repositoryId: string, isPrivate: boolean): Promise<{ account_id: string; private: boolean }[]> {
  return store.pg.transaction(async sql => {
    const before = await sql<{ account_id: string; private: boolean }[]>`SELECT account_id, private FROM installed_repositories
      WHERE repository_id = ${repositoryId} ORDER BY account_id FOR UPDATE`;
    if (before.some(row => row.private !== isPrivate)) {
      await sql`UPDATE installed_repositories SET private = ${isPrivate} WHERE repository_id = ${repositoryId} AND private <> ${isPrivate}`;
      await store.changes.changed('installed_repositories');
    }
    return [...before];
  });
}

/** Forgets a removed project's repository: what each account saw of it, and whether it was hidden. */
export async function forgetInstalledRepository(store: Store, repositoryId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM installed_repositories WHERE repository_id = ${repositoryId}`;
    await sql`DELETE FROM repository_visibility WHERE repository_id = ${repositoryId}`;
    await store.changes.changed('installed_repositories');
  });
}
