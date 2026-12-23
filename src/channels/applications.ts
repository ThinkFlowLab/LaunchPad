import type { Store, Row } from '../storage/database.js';
import { authorize, holdsInTenant, listEffectiveScopes, type ActorContext } from '../identity/authorization.js';
import { HttpError } from '../core/security.js';
import { channelAll } from './repo.js';

// Who may add, see and manage a Feishu app (#424, #293). An app (one channel_connectors row) is platform-wide
// (`owner_tenants = '[]'`, `owner_tenant = ''`), belongs to one GitHub organization (`owner_tenants = '["<tenant>"]'`),
// or serves a multi-organization allowlist (`owner_tenants = '["<t1>","<t2>"]'`), recorded with its creator (`created_by`).
// - Add: platform administrators (platform-wide, single organization, or multi-organization allowlist); organization admins
//   and repository admins (config.write on the tenant or on one of its projects) for a single organization only.
// - Modify scope in-place: platform administrators only.
// - See and use: a platform-wide app everyone; a restricted app anyone with a platform grant or an active grant in at least
//   one allowlisted organization.
// - Manage: platform administrators; for a single-organization app also its organization admins and its creator while the
//   creator could still add apps there. Multi-organization and platform-wide apps are managed only by platform administrators.

/** Sentinel returned on malformed `owner_tenants` JSON when no legacy `owner_tenant` is present (fail-closed). */
const CORRUPT_TENANT_SENTINEL = '\0invalid_owner_tenants';

/** Deduplicates, trims and sorts tenant IDs into canonical order. */
export function normalizeOwnerTenants(tenants: readonly string[]): string[] {
  return [...new Set(tenants.map(t => t.trim()).filter(Boolean))].sort();
}

/**
 * Single source of truth for a connector's allowed GitHub organizations.
 * - Returns `[]` iff the app is platform-wide.
 * - Returns a sorted, deduplicated non-empty array for single-org or multi-org allowlist apps.
 * - Fails closed if `owner_tenants` contains malformed JSON or non-string entries (never degrades to platform-wide `[]`).
 * - Falls back to `[owner_tenant]` when `owner_tenants` is empty/default and legacy `owner_tenant` is set.
 */
export function applicationTenants(c: Row | null | undefined): string[] {
  if (!c) return [];
  const legacy = typeof c.owner_tenant === 'string' ? c.owner_tenant.trim() : '';
  const raw = c.owner_tenants;
  if (Array.isArray(raw)) {
    if (raw.some(v => typeof v !== 'string' || !v.trim())) return legacy ? [legacy] : [CORRUPT_TENANT_SENTINEL];
    const normalized = normalizeOwnerTenants(raw);
    if (normalized.length) return normalized;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.some(v => typeof v !== 'string' || !v.trim())) {
        return legacy ? [legacy] : [CORRUPT_TENANT_SENTINEL];
      }
      const normalized = normalizeOwnerTenants(parsed);
      if (normalized.length) return normalized;
    } catch {
      return legacy ? [legacy] : [CORRUPT_TENANT_SENTINEL];
    }
  }
  return legacy ? [legacy] : [];
}

/** Whether a connector allows access to `tenant` (platform-wide allows all; restricted requires allowlist membership). */
export function applicationAllowsTenant(c: Row | null | undefined, tenant: string | null | undefined): boolean {
  const tenants = applicationTenants(c);
  if (!tenants.length) return true;
  return !!tenant && tenants.includes(tenant);
}

/** Displayable `{ id, name }` entries for a connector's allowlisted organizations (empty for platform-wide). */
export function applicationOrganizationsView(store: Store, c: Row | null | undefined): { id: string; name: string }[] {
  return applicationTenants(c)
    .filter(id => id !== CORRUPT_TENANT_SENTINEL)
    .map(id => ({ id, name: tenantName(store, id) }));
}

/** Display label of a connector's allowlisted organizations joined by '、', or '' for platform-wide. */
export function applicationOrganizationLabel(store: Store, c: Row | null | undefined): string {
  return applicationOrganizationsView(store, c).map(o => o.name).join('、');
}

/** Only an authorization refusal means "not allowed"; a changed authorization or a server fault still propagates. */
function allowed(check: () => unknown): boolean {
  try { return check() !== false; } catch (error) { if (error instanceof HttpError && error.status === 403) return false; throw error; }
}
export const platformManager = (actor: ActorContext): boolean => allowed(() => authorize(actor, 'platform.manage'));
/** Organization admins hold config.write over the whole tenant. */
export const organizationAdmin = (actor: ActorContext, tenant: string): boolean => allowed(() => authorize(actor, 'config.write', { tenant_id: tenant }));
export const canAddApplication = (actor: ActorContext, tenant: string): boolean => allowed(() => holdsInTenant(actor, 'config.write', tenant));
/** The organizations the actor may add an app for. */
export function applicationOrganizations(store: Store, actor: ActorContext): { id: string; name: string }[] {
  return store.directory.tenants().filter(t => canAddApplication(actor, t.id)).map(t => ({ id: t.id, name: tenantName(store, t.id) }));
}
export function canManageApplication(actor: ActorContext, c: Row): boolean {
  if (platformManager(actor)) return true;
  const tenants = applicationTenants(c);
  // Platform-wide apps and multi-organization allowlist apps are managed only by platform administrators.
  if (tenants.length !== 1) return false;
  const owner = tenants[0]!;
  return organizationAdmin(actor, owner) || c.created_by === actor.principal_id && canAddApplication(actor, owner);
}
/** Platform-wide apps are public identifiers; restricted apps are shown only to people with platform or allowlisted-org grants. */
export function applicationVisible(store: Store, principal: string, c: Row): boolean {
  const tenants = applicationTenants(c);
  if (!tenants.length) return true;
  const allowedSet = new Set(tenants);
  return listEffectiveScopes(store, principal).some(g => g.state === 'active' && (g.scope === 'platform' || g.tenant_id !== null && allowedSet.has(g.tenant_id)));
}
/** Opens the app console for anyone who can add an app somewhere or manage an existing one. */
export async function applicationConsole(store: Store, actor: ActorContext): Promise<boolean> {
  return platformManager(actor) || applicationOrganizations(store, actor).length > 0 || (await channelAll(store, 'SELECT * FROM channel_connectors')).some(c => canManageApplication(actor, c));
}
/** The organization's login, as the console shows it in repository full names; a tenant's display name may be a full name. */
export function tenantName(store: Store, tenant: string): string {
  const name = store.directory.projects().find(p => p.tenant_id === tenant)?.full_name ?? store.directory.tenant(tenant)?.display_name ?? tenant;
  return String(name).split('/')[0]!;
}
