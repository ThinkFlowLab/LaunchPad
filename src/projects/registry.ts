import type { Row, Store } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { fail } from '../core/security.js';
import { ownerTenant, registerTenants } from '../identity/records.js';
import { orphanedOwners } from '../tasks/repo/claims.js';

// The registered projects: a GitHub repository started on this system, and the account that acts on it (design/
// postgresql, W1 §4.2). PostgreSQL holds them; readers read the identity directory (`registeredProject`) or PostgreSQL.
// Every write names `repositories` to the mirror, whose observer refreshes the directory; the SQLite copy went once no
// SQLite table referenced it any more (W12c, `retireUnreadCopies`).
//
// A project belongs to the tenant of its owner (`tenant_id`, design W1 §4.2), registered in the same transaction; an
// owner that is not a numeric GitHub id leaves it without one, quarantined. The copy `identity_projects` is computed.

export interface RepositoryRecord { id: string; full_name: string; owner_id: string; account_id: string }

/**
 * The registered projects among `ids` (id and full name) from the identity directory, by name as the retired SQLite copy
 * sorted it (ASCII case folded), then id.
 */
export function registeredNames(store: Store, ids: readonly string[]): { id: string; full_name: string }[] {
  const fold = (name: string) => name.replace(/[A-Z]/g, c => c.toLowerCase());
  return [...new Set(ids)].flatMap(id => { const p = store.directory.project(id); return p ? [{ id: p.id, full_name: p.full_name }] : []; })
    .sort((a, b) => fold(a.full_name) < fold(b.full_name) ? -1 : fold(a.full_name) > fold(b.full_name) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A registered project in the shape its SQLite copy had (id, full name, owner, account), from the identity directory. */
export function registeredProject(store: Store, id: string): Row | undefined {
  const project = store.directory.project(id);
  return project && { id: project.id, full_name: project.full_name, owner_id: project.owner_id, account_id: project.account_id };
}

/**
 * Registers a project. Two starts of the same repository race on the primary key and the case-insensitive name: the
 * later one gets 409 `repository_exists`; an account deleted meanwhile gives 404 `account_not_found`.
 */
export async function registerRepository(store: Store, repository: RepositoryRecord): Promise<void> {
  try {
    await store.pg.transaction(async sql => {
      await registerTenants(store, sql, [{ id: repository.owner_id, name: ownerLogin(repository.full_name) }]);
      await sql`INSERT INTO repositories (id, full_name, owner_id, account_id, tenant_id)
        VALUES (${repository.id}, ${repository.full_name}, ${repository.owner_id}, ${repository.account_id}, ${ownerTenant(repository.owner_id)})`;
      await store.changes.changed('repositories', 'identity_projects');
    });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '23505') fail(409, 'repository_exists');
    if (code === '23503') fail(404, 'account_not_found');
    throw error;
  }
}

const ownerLogin = (fullName: string) => fullName.split('/')[0] || fullName;

// The removal fence (docs/design/architecture.md). A project being removed names the engine instance removing it in
// `repositories.removing_by`; every process sees it in PostgreSQL and, synchronously, in the identity directory.
// Whatever starts work for a project (a task claim, an environment operation, a node binding or volume row) asks
// `removalMark` in the transaction that starts it: that read locks the row FOR SHARE, which the marking UPDATE
// waits for. Work that locked first has committed before the removal looks for work to stop; work after sees the mark.

/**
 * Marks the project as removed by `owner`; fails while any removal of it runs, in this process or another (an abandoned
 * mark is cleared by the next reconcile, `clearAbandonedRemovals`). A project not registered is left.
 */
export async function markRemoving(store: Store, id: string, owner: string): Promise<void> {
  await store.pg.transaction(async sql => {
    const [row] = await sql`SELECT removing_by FROM repositories WHERE id = ${id} FOR NO KEY UPDATE`;
    if (!row) return;
    if (row.removing_by) fail(409, 'repository_deleting');
    await sql`UPDATE repositories SET removing_by = ${owner} WHERE id = ${id}`;
    await store.changes.changed('repositories');
  });
}
/** Ends a removal that did not finish: the project's work may start again (its policy stays disabled). */
export async function unmarkRemoving(store: Store, id: string, owner: string): Promise<void> {
  await store.pg.transaction(async sql => {
    if ((await sql`UPDATE repositories SET removing_by = NULL WHERE id = ${id} AND removing_by = ${owner} RETURNING id`).length)
      await store.changes.changed('repositories');
  });
}
/**
 * The instance removing the project (null when none, undefined for a project not registered), read in the caller's
 * transaction with the row locked FOR SHARE until it ends: a caller that goes on to start work for the project holds
 * off the mark until that work has committed.
 */
export async function removalMark(sql: Queryable, id: string): Promise<string | null | undefined> {
  const [row] = await sql`SELECT removing_by FROM repositories WHERE id = ${id} FOR SHARE`;
  return row ? (row.removing_by ?? null) : undefined;
}
/** Clears the marks of removals whose instance is gone (it stopped or crashed mid-removal); their policy stays disabled. */
export async function clearAbandonedRemovals(store: Store): Promise<void> {
  const marked = await store.pg.sql`SELECT id, removing_by FROM repositories WHERE removing_by IS NOT NULL ORDER BY id`;
  if (!marked.length) return;
  const gone = new Set(await orphanedOwners(store, marked.map(row => String(row.removing_by))));
  for (const row of marked) if (gone.has(String(row.removing_by))) await unmarkRemoving(store, String(row.id), String(row.removing_by));
}

/** Removes a project's registration, once the rows referencing it are gone. */
export async function unregisterRepository(store: Store, id: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM repositories WHERE id = ${id}`;
    await store.changes.changed('repositories', 'identity_projects');
  });
}

/**
 * Follows renames and transfers that an authoritative installation listing of `accountId` reports. Repository ids are
 * stable; a name another project still holds is left for a later listing, after that project's rename. One read finds
 * what changed, so a listing that changed nothing writes nothing.
 */
export async function renameRepositories(store: Store, accountId: string, repositories: Omit<RepositoryRecord, 'account_id'>[]): Promise<void> {
  if (!repositories.length) return;
  const changed = await store.pg.sql<Omit<RepositoryRecord, 'account_id'>[]>`SELECT listed.id, listed.full_name, listed.owner_id
    FROM unnest(${repositories.map(row => row.id)}::text[], ${repositories.map(row => row.full_name)}::text[], ${repositories.map(row => row.owner_id)}::text[])
      AS listed (id, full_name, owner_id)
    JOIN repositories registered ON registered.id = listed.id AND registered.account_id = ${accountId}
    WHERE registered.full_name <> listed.full_name OR registered.owner_id <> listed.owner_id`;
  if (!changed.length) return;
  await store.pg.transaction(async sql => {
    await registerTenants(store, sql, changed.map(repository => ({ id: repository.owner_id, name: ownerLogin(repository.full_name) })));
    for (const repository of changed) {
      // A transfer moves the project to its new owner's tenant.
      await sql`UPDATE repositories SET full_name = ${repository.full_name}, owner_id = ${repository.owner_id}, tenant_id = ${ownerTenant(repository.owner_id)}
        WHERE id = ${repository.id} AND account_id = ${accountId}
          AND NOT EXISTS (SELECT 1 FROM repositories other WHERE lower(other.full_name) = lower(${repository.full_name}) AND other.id <> ${repository.id})`;
    }
    await store.changes.changed('repositories', 'identity_projects');
  });
}

/** Locks registered projects for the caller's transaction: by id, or every project of an account (by name). */
export async function lockRepositories(sql: TransactionSql, where: { ids: string[] } | { accountId: string }): Promise<RepositoryRecord[]> {
  return 'ids' in where
    ? [...await sql<RepositoryRecord[]>`SELECT id, full_name, owner_id, account_id FROM repositories WHERE id = ANY(${where.ids}) ORDER BY id FOR UPDATE`]
    : [...await sql<RepositoryRecord[]>`SELECT id, full_name, owner_id, account_id FROM repositories WHERE account_id = ${where.accountId} ORDER BY full_name, id FOR UPDATE`];
}

/** Moves projects to another account, in the caller's transaction (after `lockRepositories`). */
export async function setRepositoryAccount(store: Store, sql: TransactionSql, ids: string[], accountId: string): Promise<void> {
  if (!ids.length) return;
  await sql`UPDATE repositories SET account_id = ${accountId} WHERE id = ANY(${ids})`;
  await store.changes.changed('repositories');
}
