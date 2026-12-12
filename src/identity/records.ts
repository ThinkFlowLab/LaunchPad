import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { projectCapabilities } from './storage.js';

// PostgreSQL writes of the identity tables that other writers share (design/postgresql W1 §4.2, §4.5). Tenants and the
// manual delegations' grants used to be projected on every request; they are now written in the transactions that
// change what they derive from.

export interface TenantOwner { id: string; name: string }
const numericOwner = (id: string) => /^[1-9]\d*$/.test(id);

/**
 * Registers the tenants of GitHub owners with a numeric id (an owner known only by name stays without one, and so do its
 * projects), then grants the manual delegations that were waiting for a tenant or an installed repository.
 */
export async function registerTenants(store: Store, sql: Queryable, owners: TenantOwner[]): Promise<void> {
  const valid = owners.filter(owner => numericOwner(owner.id));
  const added = valid.length ? (await sql`INSERT INTO tenants (id, github_host, github_account_id, display_name)
    SELECT 'github.com:' || o.id, 'github.com', o.id, o.name FROM unnest(${valid.map(o => o.id)}::text[], ${valid.map(o => o.name)}::text[]) AS o(id, name)
    ON CONFLICT DO NOTHING`).count : 0;
  if (added + await grantDelegations(sql)) await store.changes.changed('tenants', 'scoped_grants');
}

/** The tenant id of an owner, or null for one that is not a numeric GitHub id. */
export const ownerTenant = (owner: string): string | null => numericOwner(owner) ? `github.com:${owner}` : null;

/**
 * The grants of manual delegations (`policy = 'legacy'`): one per repository assignment whose repository's owner has a
 * tenant, one per organization assignment whose organization is a tenant. Ones that exist are kept as they are.
 */
export async function grantDelegations(sql: Queryable): Promise<number> {
  const capabilities = sql.json(projectCapabilities);
  const repositories = await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, policy, evidence, verified_at)
    SELECT 'legacy:repo:' || a.user_id || ':' || a.repository_id, a.user_id, t.id, a.repository_id, 'project', 'project_admin', ${capabilities},
      'explicit_delegation', 'legacy', 'legacy manual repository grant', NULL
    FROM project_admin_assignments a
    JOIN tenants t ON t.github_host = 'github.com' AND t.github_account_id = COALESCE(
      (SELECT owner_id FROM repositories WHERE id = a.repository_id),
      (SELECT owner_id FROM installed_repositories WHERE repository_id = a.repository_id ORDER BY account_id LIMIT 1))
    ON CONFLICT (id) DO NOTHING`;
  const organizations = await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, scope, role, capabilities, source, policy, evidence, verified_at)
    SELECT 'legacy:org:' || a.user_id || ':' || a.owner_id, a.user_id, t.id, 'tenant', 'project_admin', ${capabilities},
      'explicit_delegation', 'legacy', 'legacy manual organization grant', NULL
    FROM project_admin_organizations a JOIN tenants t ON t.github_host = 'github.com' AND t.github_account_id = a.owner_id
    ON CONFLICT (id) DO NOTHING`;
  return repositories.count + organizations.count;
}

/**
 * Removes manual delegations and their grants. Losing one is losing authority, so each user's authorization revision is
 * raised once (#521).
 */
export async function removeDelegations(sql: Queryable, rows: { repositories?: [string, string][]; organizations?: [string, string][] }): Promise<void> {
  const repositories = rows.repositories ?? [], organizations = rows.organizations ?? [];
  const removed = new Set<string>();
  if (repositories.length) for (const row of await sql`DELETE FROM project_admin_assignments a USING unnest(${repositories.map(r => r[0])}::text[],
      ${repositories.map(r => r[1])}::text[]) AS d(user_id, repository_id) WHERE a.user_id = d.user_id AND a.repository_id = d.repository_id
      RETURNING a.user_id, a.repository_id`) {
    removed.add(String(row.user_id));
    await sql`DELETE FROM scoped_grants WHERE id = ${`legacy:repo:${row.user_id}:${row.repository_id}`}`;
  }
  if (organizations.length) for (const row of await sql`DELETE FROM project_admin_organizations a USING unnest(${organizations.map(r => r[0])}::text[],
      ${organizations.map(r => r[1])}::text[]) AS d(user_id, owner_id) WHERE a.user_id = d.user_id AND a.owner_id = d.owner_id
      RETURNING a.user_id, a.owner_id`) {
    removed.add(String(row.user_id));
    await sql`DELETE FROM scoped_grants WHERE id = ${`legacy:org:${row.user_id}:${row.owner_id}`}`;
  }
  if (removed.size) await raiseRevisions(sql, [...removed]);
}

/** A removed repository takes its manual delegations with it, as a project's grants go with the project. */
export async function forgetRepositoryDelegations(store: Store, repositoryId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    const users = await sql`SELECT user_id FROM project_admin_assignments WHERE repository_id = ${repositoryId} ORDER BY user_id`;
    await removeDelegations(sql, { repositories: users.map(row => [String(row.user_id), repositoryId]) });
    await identityChanged(store);
  });
}

/**
 * A principal's authorization revision in the caller's transaction, 0 when it or its user is inactive (see `revision`).
 * FOR SHARE holds off a concurrent change of it until the transaction ends.
 */
export async function currentRevision(sql: Queryable, principal: string): Promise<number> {
  const [row] = await sql`SELECT p.authorization_revision FROM principals p LEFT JOIN users u ON u.id = p.user_id
    WHERE p.id = ${principal} AND p.active AND (p.kind = 'service' OR u.active) FOR SHARE OF p`;
  return Number(row?.authorization_revision ?? 0);
}

/** Raises principals' authorization revisions: they lost authority. */
export async function raiseRevisions(sql: Queryable, principals: string[]): Promise<void> {
  if (principals.length) await sql`UPDATE principals SET authorization_revision = authorization_revision + 1 WHERE id = ANY(${principals}::text[])`;
}

/** Brings the copies of the tables these writers touch up to date after the commit. */
export const identityChanged = (store: Store) => store.changes.changed('tenants', 'identity_projects', 'principals', 'scoped_grants',
  'project_admin_assignments', 'project_admin_organizations');
