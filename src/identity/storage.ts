import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';

// roles.publish was listed here without ever being checked; it was removed (#850). Grants saved with it keep it, and losing it
// is not a loss of authority (see retiredCapabilities).
export const projectCapabilities = ['tasks.read', 'tasks.manage_own', 'tasks.write', 'roles.edit', 'knowledge.read', 'knowledge.write', 'schedules.manage', 'config.write', 'release.manage'];
// What GitHub collaborators get by default (#847): Write and Maintain ask, create tasks and manage their own; Triage and Read ask.
/** Capabilities no check ever reads any more; a grant that drops one loses nothing. */
export const retiredCapabilities = ['roles.publish', 'knowledge.review'];
export const memberCapabilities = ['tasks.read', 'tasks.write', 'tasks.manage_own'];
export const readerCapabilities = ['tasks.read'];
// A grant manager may explicitly delegate these; default/derived project grants never include them.
export const explicitDelegationCapabilities: string[] = [];
export const tenantId = (owner: string): string => `github.com:${owner}`;

/**
 * What stays quarantined: projects whose owner is not a numeric GitHub id (no tenant), and manual delegations that have
 * no grant because their repository's or organization's owner has none. Names, sender and requester are never identity
 * evidence.
 */
export async function identityQuarantine(sql: Queryable): Promise<{ kind: string; resource_id: string; reason: string }[]> {
  return [...await sql`SELECT 'project' AS kind, id AS resource_id, 'unknown_github_owner' AS reason FROM repositories WHERE tenant_id IS NULL ORDER BY id`,
    ...await sql`SELECT 'grant' AS kind, a.user_id || ':' || a.repository_id AS resource_id, 'unknown_repository_tenant' AS reason FROM project_admin_assignments a
      WHERE NOT EXISTS (SELECT 1 FROM scoped_grants g WHERE g.id = 'legacy:repo:' || a.user_id || ':' || a.repository_id) ORDER BY resource_id`,
    ...await sql`SELECT 'organization_grant' AS kind, a.user_id || ':' || a.owner_id AS resource_id, 'unknown_organization_tenant' AS reason
      FROM project_admin_organizations a WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.github_account_id = a.owner_id AND t.github_host = 'github.com')
      ORDER BY resource_id`].map(row => ({ kind: String(row.kind), resource_id: String(row.resource_id), reason: String(row.reason) }));
}
/** The GitHub member caches (W1 §4.6), kept in PostgreSQL. */
export const memberCacheTables = ['github_installation_owners', 'github_installation_member_cache', 'github_repository_collaborators',
  'github_repository_assignees', 'github_repository_member_cache'];

/** Marks an installation's cached owners (and optionally all its cached repositories) dirty for incremental refresh (#1158). */
export async function markInstallationMemberCacheDirty(store: Store, installationRef: string, includeRepositories = false): Promise<void> {
  await store.pg.transaction(async sql => {
    const owners = await sql`UPDATE github_installation_member_cache SET dirty = dirty + 1, next_retry_at = NULL WHERE installation_ref = ${installationRef}`;
    const repositories = includeRepositories
      ? await sql`UPDATE github_repository_member_cache SET dirty = dirty + 1, next_retry_at = NULL WHERE installation_ref = ${installationRef}` : { count: 0 };
  });
}

/** Marks a repository's collaborator cache dirty and returns the installation refs covering it (#1158). */
export async function markRepositoryMemberCacheDirty(store: Store, repositoryId: string, installationRef?: string): Promise<string[]> {
  return store.pg.transaction(async sql => {
    const marked = installationRef
      ? await sql`UPDATE github_repository_member_cache SET dirty = dirty + 1, next_retry_at = NULL WHERE installation_ref = ${installationRef} AND repository_id = ${repositoryId}`
      : await sql`UPDATE github_repository_member_cache SET dirty = dirty + 1, next_retry_at = NULL WHERE repository_id = ${repositoryId}`;
    if (installationRef) return [installationRef];
    return (await sql`SELECT DISTINCT installation_ref FROM installation_repositories WHERE repository_id = ${repositoryId} AND present
      ORDER BY installation_ref`).map(row => String(row.installation_ref));
  });
}

/** A deleted project's member caches. */
export async function forgetRepositoryMemberCache(store: Store, repositoryId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM github_repository_collaborators WHERE repository_id = ${repositoryId}`;
    await sql`DELETE FROM github_repository_assignees WHERE repository_id = ${repositoryId}`;
    await sql`DELETE FROM github_repository_member_cache WHERE repository_id = ${repositoryId}`;
  });
}
