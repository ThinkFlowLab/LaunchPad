import { type Store, type Row } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { missingPermissions } from '../github/client.js';
import { assertCeiling, covers, type Ceiling } from '../projects/ceiling.js';

/**
 * The GitHub permissions an external client's installation token carries (#1450): per App resource none, read or write.
 * Stored and returned without the resources at none, in this order. Who may set them is unchanged (config.write).
 */
export const externalResources = ['contents', 'issues', 'pull_requests', 'actions', 'checks', 'statuses'] as const;
/** What every client had before the permissions were configurable: new clients start with it, existing rows migrate to it. */
export const defaultExternalPermissions: Record<string, string> = { contents: 'read', issues: 'write', pull_requests: 'write' };

export function externalPermissions(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid_client_permissions', 'permissions');
  const input = value as Json, permissions: Record<string, string> = {};
  for (const [key, level] of Object.entries(input))
    if (!(externalResources as readonly string[]).includes(key) || !['none', 'read', 'write'].includes(level as string)) fail(400, 'invalid_client_permissions', 'permissions.' + key);
  for (const key of externalResources) if (input[key] === 'read' || input[key] === 'write') permissions[key] = input[key] as string;
  return permissions;
}
export const clientPermissions = (row: Row): Record<string, string> => JSON.parse(row.permissions);
/**
 * What the exchange asks GitHub for. metadata: read comes with every installation token anyway; naming it keeps the request
 * from being empty for a client with every resource at none, since GitHub would read an empty map as all permissions.
 */
export const tokenPermissions = (permissions: Record<string, string>): Record<string, string> => ({ metadata: 'read', ...permissions });

/**
 * Contents write lets a client push code, so it needs the project's ceiling at develop, the level that allows code writes for
 * roles. Other writes do not depend on the ceiling, as before. Saving refuses it (403 capability_ceiling) and so does every
 * exchange while the ceiling is lower.
 */
export async function assertPermissionCeiling(store: Store, repositoryId: string, permissions: Record<string, string>): Promise<void> {
  if (permissions.contents === 'write') await assertCeiling(store, repositoryId, 'develop');
}
/** Whether a project at `ceiling` (projectCeilings) holds Contents write back. */
export const ceilingBlocks = (ceiling: Ceiling, permissions: Record<string, string>): boolean =>
  permissions.contents === 'write' && !covers(ceiling, 'develop');
/** The grant the installation sync last read for each of these projects, by project; projects without one are absent. */
export async function installationGrants(store: Store, repositoryIds: readonly string[]): Promise<Map<string, unknown>> {
  const ids = [...new Set(repositoryIds)];
  const rows = ids.length ? await store.pg.sql`SELECT r.id, i.permissions FROM repositories r
    JOIN installed_repositories i ON i.account_id = r.account_id AND i.repository_id = r.id WHERE r.id = ANY(${ids}::text[])` : [];
  return new Map(rows.map(row => [String(row.id), row.permissions]));
}
/**
 * Which of a client's permissions the App installation lacks, from the project's grant in installationGrants; null while it
 * has not been read. The exchange still checks the live installation and refuses what it lacks.
 */
export function installationMissing(granted: unknown, permissions: Record<string, string>) {
  return granted && typeof granted === 'object' && !Array.isArray(granted) ? missingPermissions(granted, permissions) : null;
}
