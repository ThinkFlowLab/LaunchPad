import type { Row, Store } from '../storage/database.js';
import type { Actor } from './auth.js';
import { fail, HttpError, type Json } from '../core/security.js';
import {
  assertCurrent,
  confinedTenant,
  holdsInTenant,
  listEffectiveScopes,
  type ActorContext,
} from '../identity/authorization.js';
import { tenantId } from '../identity/storage.js';
import { trustedOrganization } from './trusted-organizations.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { cleanupDisabledGithubLoginAccountRef, isAccountUsedForGithubLogin } from '../identity/github-login.js';
import { deleteAccount } from './accounts.js';

/** Maximum number of organization-scoped GitHub Apps allowed per trusted organization. */
export const MAX_ORG_GITHUB_APPS = 5;

export interface ManageableTrustedOrg extends Json {
  owner_id: string;
  owner_login: string;
  owner_type: 'Organization' | 'User';
  app_count: number;
  app_limit: number;
}

/** Whether an account's scope allows accessing or binding to `ownerId`. NULL scope_owner_id is platform-shared. */
export function accountMatchesOwner(account: { scope_owner_id?: unknown } | null | undefined, ownerId: string): boolean {
  if (!account) return false;
  const scope = account.scope_owner_id;
  if (scope === null || scope === undefined || scope === '') return true;
  return String(scope) === String(ownerId);
}

export interface OwnerName { login: string; type: 'Organization' | 'User' }
/**
 * The best-known GitHub login and type of each numeric owner id, in one read: the login from trusted organizations,
 * installations, installed repositories or tenants (the first that has one), else the id; the type from the newest
 * installation on the owner, else Organization.
 */
export async function ownerNames(store: Store, ownerIds: readonly (string | null | undefined)[]): Promise<Map<string, OwnerName>> {
  const ids = [...new Set(ownerIds.filter((id): id is string => id !== null && id !== undefined && id !== '').map(String))];
  if (!ids.length) return new Map();
  const rows = await store.pg.sql`SELECT o.id,
      (SELECT owner_login FROM trusted_organizations WHERE owner_id = o.id) AS trusted,
      (SELECT target_login FROM github_installations WHERE target_id = o.id AND target_login IS NOT NULL AND target_login <> ''
        ORDER BY updated_at DESC LIMIT 1) AS installation,
      (SELECT owner_login FROM installed_repositories WHERE owner_id = o.id AND owner_login <> '' ORDER BY synced_at DESC LIMIT 1) AS repository,
      (SELECT target_type FROM github_installations WHERE target_id = o.id AND target_type IN ('Organization', 'User')
        ORDER BY updated_at DESC LIMIT 1) AS type
    FROM unnest(${ids}::text[]) AS o(id)`;
  const tenants = store.directory.tenants(), names = new Map<string, OwnerName>();
  for (const row of rows) {
    const id = String(row.id), tenant = tenants.find(t => t.github_host === 'github.com' && t.github_account_id === id)?.display_name;
    const login = [row.trusted, row.installation, row.repository].map(value => typeof value === 'string' ? value.trim() : '').find(Boolean)
      || (typeof tenant === 'string' && tenant.trim() ? tenant.trim().split('/')[0]! : id);
    names.set(id, { login, type: row.type === 'User' ? 'User' : 'Organization' });
  }
  return names;
}
/** Best-known GitHub login for a numeric owner_id (ownerNames). */
export async function resolveScopeOwnerLogin(store: Store, ownerId: string | null | undefined): Promise<string | null> {
  if (ownerId === null || ownerId === undefined || ownerId === '') return null;
  return (await ownerNames(store, [ownerId])).get(String(ownerId))!.login;
}
/** Best-known GitHub owner type ('Organization' or 'User') for a numeric owner_id (ownerNames). */
export async function resolveScopeOwnerType(store: Store, ownerId: string): Promise<'Organization' | 'User'> {
  return (await ownerNames(store, [ownerId])).get(String(ownerId))?.type ?? 'Organization';
}

/** Display name of a user/principal for audit/metadata summaries without leaking opaque placeholders. */
export function resolvePrincipalDisplayName(store: Store, principalId: string | null | undefined): string | null {
  if (!principalId) return null;
  const id = String(principalId);
  const ext = store.directory.identities(id).filter(i => i.provider === 'github' && i.status !== 'revoked')
    .sort((a, b) => b.verified_at - a.verified_at)[0];
  if (typeof ext?.display_name === 'string' && ext.display_name.trim()) return ext.display_name.trim();
  const user = store.directory.user(id);
  if (typeof user?.username === 'string' && user.username.trim()) {
    const placeholder = user.username.match(/^github:(\d+):/);
    return placeholder ? `账号 #${placeholder[1]}` : user.username;
  }
  return null;
}

/** Whether `principalId` currently holds an active derived GitHub admin grant covering an installed repo in `ownerId`. */
async function holdsDerivedOrgAdmin(store: Store, principalId: string, ownerId: string): Promise<boolean> {
  const tenant = tenantId(ownerId);
  const active = listEffectiveScopes(store, principalId).filter(
    g => g.source === 'github_derived'
      && g.state === 'active'
      && g.tenant_id === tenant
      && (g.role === 'org_admin' || g.role === 'project_admin')
      && (g.capabilities.includes('*') || g.capabilities.includes('config.write')),
  );
  if (!active.length) return false;
  if (active.some(grant => grant.scope === 'tenant')) return true;
  // The installations of the other grants, with the project each one is limited to: one read for all of them.
  const covered = active.map(grant => store.directory.grant(grant.grant_id)).filter(row => !!row?.installation_ref);
  if (!covered.length) return false;
  return (await store.pg.sql`SELECT 1 FROM installation_repositories r
    JOIN unnest(${covered.map(row => row!.installation_ref!)}::text[], ${covered.map(row => row!.project_id ?? '')}::text[]) AS g(ref, project)
      ON r.installation_ref = g.ref AND (g.project = '' OR r.repository_id = g.project)
    WHERE r.owner_id = ${ownerId} AND r.present LIMIT 1`).length > 0;
}

/**
 * Checks whether `principalId` holds effective administrative authority (`config.write` at tenant level,
 * over at least one started project in `ownerId`, or via an active GitHub-derived admin grant on an installed repo in `ownerId`).
 * Used both for interactive HTTP actors (with tenant confinement) and offline manifest callback re-verification. Inside a
 * transaction the installation read is the transaction's.
 */
export async function principalHasOrgAdminAuthority(
  store: Store,
  principalId: string,
  ownerId: string,
  context?: ActorContext,
): Promise<boolean> {
  const tenant = tenantId(ownerId);
  if (context) {
    try { assertCurrent(context); } catch { return false; }
    const confined = confinedTenant(context);
    if (confined && confined !== tenant) return false;
    if (context.tenant_id && context.tenant_id !== tenant) return false;
    try {
      if (holdsInTenant(context, 'config.write', tenant)) return true;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 403)) throw error;
    }
    return holdsDerivedOrgAdmin(store, principalId, ownerId);
  }
  // Background / callback re-verification without an HTTP session ActorContext.
  const user = store.directory.user(principalId);
  if (!user?.active) return false;
  if (user.role === 'super_admin') return true;
  const scopes = listEffectiveScopes(store, principalId).filter(g => g.state === 'active');
  if (scopes.some(g => g.scope === 'platform')) return true;
  if (scopes.some(g => g.tenant_id === tenant && g.scope === 'tenant' && (g.capabilities.includes('*') || g.capabilities.includes('config.write')))) {
    return true;
  }
  const hasProjectAdmin = store.directory.projects().filter(p => p.tenant_id === tenant).some(p =>
    scopes.some(
      g => g.tenant_id === tenant
        && g.scope === 'project'
        && g.project_id === p.id
        && (g.capabilities.includes('*') || g.capabilities.includes('config.write')),
    ),
  );
  if (hasProjectAdmin) return true;
  return holdsDerivedOrgAdmin(store, principalId, ownerId);
}

/**
 * Verifies that `user` may manage organization-scoped GitHub Apps for `ownerId`.
 * Non-super-admins require:
 * 1) `ownerId` is currently in `trusted_organizations` (when `requireTrusted !== false`);
 * 2) `user.context` is active and not confined/pinned to a different tenant;
 * 3) `user` holds effective admin authority (`config.write`) in `ownerId`.
 */
export async function requireTrustedOrgAppAccess(
  store: Store,
  user: Actor,
  ownerId: string,
  options: { requireTrusted?: boolean } = {},
): Promise<void> {
  const requireTrusted = options.requireTrusted !== false;
  if (!/^[1-9]\d*$/.test(ownerId)) fail(400, 'invalid_organization');
  const tenant = tenantId(ownerId);
  if (user.context) {
    assertCurrent(user.context);
    const confined = confinedTenant(user.context);
    if (confined && confined !== tenant) fail(403, 'tenant_forbidden');
    if (user.context.tenant_id && user.context.tenant_id !== tenant) fail(403, 'tenant_forbidden');
  }
  const isTrusted = !!await trustedOrganization(store, ownerId);
  if (user.role === 'super_admin') {
    if (requireTrusted && !isTrusted) fail(403, 'organization_not_trusted');
    return;
  }
  if (!isTrusted) fail(403, 'organization_not_trusted');
  if (!user.context || !await principalHasOrgAdminAuthority(store, user.context.principal_id, ownerId, user.context)) {
    fail(403, 'org_github_app_forbidden');
  }
}

/** The trusted organizations `user` may manage Apps of, in login order; `first` stops at the first one. */
async function manageableOwners(store: Store, user: Actor, first = false): Promise<Row[]> {
  const rows = await store.pg.sql`SELECT owner_id, owner_login FROM trusted_organizations ORDER BY lower(owner_login) COLLATE "C", owner_id COLLATE "C"`;
  const result: Row[] = [];
  for (const row of rows) {
    const ownerId = String(row.owner_id);
    if (user.role !== 'super_admin') {
      if (!user.context || !await principalHasOrgAdminAuthority(store, user.context.principal_id, ownerId, user.context)) continue;
    } else if (user.context?.tenant_id && user.context.tenant_id !== tenantId(ownerId)) {
      continue;
    }
    result.push(row as Row);
    if (first) break;
  }
  return result;
}

/** Trusted organizations in which `user` is currently authorized to create and manage org-scoped GitHub Apps. */
export async function manageableTrustedOrganizations(store: Store, user: Actor): Promise<ManageableTrustedOrg[]> {
  const rows = await manageableOwners(store, user), ids = rows.map(row => String(row.owner_id));
  if (!ids.length) return [];
  const [counts, names] = await Promise.all([
    store.pg.sql`SELECT scope_owner_id, count(*)::int AS n FROM accounts WHERE scope_owner_id = ANY(${ids}::text[]) GROUP BY scope_owner_id`
      .then(found => new Map(found.map(row => [String(row.scope_owner_id), Number(row.n)]))),
    ownerNames(store, ids),
  ]);
  return rows.map(row => {
    const ownerId = String(row.owner_id), name = names.get(ownerId);
    return { owner_id: ownerId, owner_login: String(row.owner_login || name?.login || ownerId), owner_type: name?.type ?? 'Organization',
      app_count: counts.get(ownerId) ?? 0, app_limit: MAX_ORG_GITHUB_APPS };
  });
}

/** Fast check for whether the signed-in actor may access the Organization GitHub App console: stops at the first one. */
export async function canManageAnyOrgGithubApp(store: Store, user: Actor): Promise<boolean> {
  if (user.role === 'super_admin') {
    // A super administrator acting in one organization's context (an org-confined Feishu app) manages only its Apps.
    if (user.context?.tenant_id) return (await manageableOwners(store, user, true)).length > 0;
    return (await store.pg.sql`SELECT 1 FROM trusted_organizations LIMIT 1`).length > 0;
  }
  // Without an actor context nothing is manageable, so a session of one reads nothing.
  if (!user.context) return false;
  return (await manageableOwners(store, user, true)).length > 0;
}

/** Shared transactional account deletion used by both global super-admin settings and org-scoped self-service removal. */
export async function deleteAccountRecord(store: Store, userId: string, id: string, auditAction = 'account.deleted'): Promise<Json> {
  // Its webhook entries, actor, listing and sync state go with the account in PostgreSQL, and with them the cached status
  // of repositories no other account lists.
  const deleted = await store.pg.transaction(async sql => {
    const removed = await deleteAccount(store, id, () => {
      // The account the GitHub login signs in with stays until the login is switched to another App.
      if (isAccountUsedForGithubLogin(store, id)) fail(409, 'account_used_for_github_login');
    });
    if (!removed) return false;
    await dropUninstalledIntegrations(sql);
    await sql`DELETE FROM app_manifest_states WHERE account_id=${id}`;
    // The onboarding wizard must not keep offering an App that is gone.
    await store.settings.remove('onboarding.app', value => !!value && typeof value === 'object' && !Array.isArray(value) && value.account_id === id);
    await store.settings.remove(`github_app.settings:${id}`);
    await cleanupDisabledGithubLoginAccountRef(store, id);
    return true;
  });
  if (!deleted) return fail(404, 'account_not_found');
  store.audit(userId, auditAction, id);
  return { deleted: true, id };
}

/** Returns count of org-scoped accounts for `ownerId`. */
export async function orgGithubAppCount(store: Store, ownerId: string): Promise<number> {
  return Number((await store.pg.sql`SELECT count(*)::int AS n FROM accounts WHERE scope_owner_id = ${ownerId}`)[0]?.n ?? 0);
}

/** Formats scope metadata shared across account views and candidate listings; `names` from ownerNames. */
export function accountScopeSummary(store: Store, row: Row, names: Map<string, OwnerName>): {
  scope_owner_id: string | null;
  scope_owner_login: string | null;
  created_by: string | null;
  created_by_name: string | null;
} {
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  const createdBy = row.created_by ? String(row.created_by) : null;
  return {
    scope_owner_id: scopeOwnerId,
    scope_owner_login: scopeOwnerId === null ? null : names.get(scopeOwnerId)?.login ?? scopeOwnerId,
    created_by: createdBy,
    created_by_name: resolvePrincipalDisplayName(store, createdBy),
  };
}
