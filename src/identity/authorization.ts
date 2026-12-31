import type { Store, Row } from '../storage/database.js';
import { digest, fail, randomId } from '../core/security.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { projectCapabilities, retiredCapabilities } from './storage.js';
import { raiseRevisions } from './records.js';
import { loadIdentityView, type DirectoryGrant, type IdentityView } from './directory.js';

// Authorization reads the identity directory (src/identity/directory.ts), an in-memory snapshot, so every check stays
// synchronous and sends no query. The rules are functions of an IdentityView: the directory's snapshot, or a view a
// write loads inside its transaction to decide, before it commits, whether a principal lost authority.

export interface ActorContext {
  principal_id: string; tenant_id: string | null; project_id?: string; channel: 'web' | 'api' | 'im' | 'service';
  capabilities: string[]; authorization_revision: number; request_id: string;
}
// Why a grant is not usable yet, for the three conditions a client can act on differently. Additive: a
// grant that is `pending_verification` for any other reason (an expired grant, or no active GitHub proof)
// carries no `reason`, and a client falls back to its combined wording exactly as before.
export type ScopeReason = 'installation_pending' | 'permission_pending' | 'tenant_missing' | 'grantor_authority';
export interface EffectiveScope {
  grant_id: string; tenant_id: string | null; project_id: string | null; scope: string; role: string;
  capabilities: string[]; source: string; verified_at: number; expires_at: number | null; state: string;
  reason?: ScopeReason;
}
// Object identity is the trust boundary. Deserializing an ActorContext never creates an authenticated actor.
// `confined` names the only tenants (sorted, non-empty) whose grants count (see confineActor); every actor derived from a confined one inherits it.
interface Trust {
  store: Store; session?: string; guard?: () => void; parent?: ActorContext; allowedCapabilities?: string[]; confined?: readonly string[];
  /** Present on console actors: one resolved from a browser session, and actors narrowed or confined from it. */
  reliance?: Reliance;
}
/**
 * A console request is judged by the authority it holds now, not by the authorization revision it started with (#521).
 * Each successful check is remembered; once the principal's revision moves (it lost some authority), the next guard
 * replays them, so the request stops only if something it relied on is gone. Background actors keep the revision fence.
 */
interface Reliance { directoryRevision: number; revision: number; platform: boolean; checks: Map<string, () => void> }
const issued = new WeakMap<ActorContext, Trust>();
// A derived console actor records its own checks; its parent's are replayed through `parent`.
const derivedReliance = (trust: Trust): Pick<Trust, 'reliance'> => trust.reliance ? { reliance: { directoryRevision: trust.reliance.directoryRevision, revision: trust.reliance.revision, platform: false, checks: new Map() } } : {};
/** Trusted background work can attenuate authority; this never creates or expands a grant. */
export function narrowActor(actor: ActorContext, capabilities: string[]): ActorContext {
  assertCurrent(actor);
  const trust = issued.get(actor)!;
  const allowed = capabilities.filter(c => !trust.allowedCapabilities || trust.allowedCapabilities.includes(c));
  const narrowed = Object.freeze({ ...actor, capabilities: Object.freeze([...allowed]) as unknown as string[] });
  issued.set(narrowed, { store: trust.store, parent: actor, allowedCapabilities: allowed, ...(trust.confined ? { confined: trust.confined } : {}), ...derivedReliance(trust) }); return narrowed;
}
/**
 * Authority that arrives through an organization-scoped or multi-organization Feishu app (#424, #293) stays inside those
 * organizations: only the principal's grants in the allowlisted tenants count, never a platform grant and never another
 * tenant. The app's Feishu administrators can take over its member accounts, so nothing outside the allowlist may be
 * reachable through that app.
 */
export function confineActor(actor: ActorContext, tenants: string | readonly string[]): ActorContext {
  assertCurrent(actor);
  const trust = issued.get(actor)!;
  const requested = [...new Set((typeof tenants === 'string' ? [tenants] : tenants).map(t => t.trim()).filter(Boolean))].sort();
  if (!requested.length) return fail(403, 'tenant_forbidden');
  if (actor.tenant_id && !requested.includes(actor.tenant_id)) return fail(403, 'tenant_forbidden');
  if (trust.confined && requested.some(t => !trust.confined!.includes(t))) return fail(403, 'tenant_forbidden');
  if (actor.project_id) {
    const projectTenant = trust.store.directory.project(actor.project_id)?.tenant_id;
    if (!projectTenant || !requested.includes(projectTenant)) return fail(403, 'tenant_forbidden');
  }
  const effective = Object.freeze(actor.tenant_id ? [actor.tenant_id] : requested);
  const capabilities = confinedScopes(listEffectiveScopes(trust.store, actor.principal_id), effective).filter(g => g.state === 'active').flatMap(g => g.capabilities)
    .filter(c => !trust.allowedCapabilities || trust.allowedCapabilities.includes(c));
  const confined = Object.freeze({ ...actor, tenant_id: effective.length === 1 ? effective[0]! : null, capabilities: Object.freeze([...new Set(capabilities)]) as unknown as string[] });
  issued.set(confined, { store: trust.store, parent: actor, allowedCapabilities: trust.allowedCapabilities, confined: effective, ...derivedReliance(trust) }); return confined;
}
/** The sorted non-empty tenant list an actor is confined to, or null when its principal's whole authority applies. */
export function confinedTenants(actor: ActorContext): readonly string[] | null { return issued.get(actor)?.confined ?? null; }
/** The single tenant an actor is confined to, or null when unconfined or confined to multiple tenants. */
export function confinedTenant(actor: ActorContext): string | null {
  const tenants = issued.get(actor)?.confined;
  return tenants && tenants.length === 1 ? tenants[0]! : null;
}
/** Canonical management conversation scope key for a multi-tenant confined actor. */
export function multiTenantScope(tenants: readonly string[]): string {
  return 'tenants:' + digest(JSON.stringify([...new Set(tenants.map(t => t.trim()).filter(Boolean))].sort()));
}
const confinedScopes = (scopes: EffectiveScope[], confined?: readonly string[]) =>
  confined ? scopes.filter(g => g.scope !== 'platform' && g.tenant_id !== null && confined.includes(g.tenant_id)) : scopes;
// Trusted adapters attach a live credential/connector fence; narrowing scope preserves it.
export function restrictActor(actor: ActorContext, guard: () => void): ActorContext {
  const trust = issued.get(actor); if (!trust) return fail(403, 'untrusted_actor');
  const previous = trust.guard; trust.guard = () => { previous?.(); guard(); }; return actor;
}
export function revision(store: Store, principal: string): number { return revisionIn(store.directory, principal); }
// 0 for an inactive principal, or a person's whose account is disabled or gone.
function revisionIn(view: IdentityView, principal: string): number {
  const p = view.principal(principal);
  if (!p?.active || p.kind !== 'service' && !(p.user_id && view.user(p.user_id)?.active)) return 0;
  return p.authorization_revision;
}
/**
 * Raises the principal's authorization revision. The revision counts only lost authority: it fences background content
 * (management history, queued channel messages, timers) and makes in-flight console requests recheck what they relied on.
 * Call it only for a change that removes authority; for a change that may also keep or add some, use `changeAuthority`.
 * Inside a PostgreSQL transaction it is part of it.
 */
export async function invalidate(store: Store, principal: string): Promise<void> {
  await raiseRevisions(store.pg.sql, [principal]);
  await store.changes.changed('principals');
}
/** The scopes a principal can use now; revoked, expired and unverified grants never count. */
export function activeScopes(store: Store, principal: string): EffectiveScope[] {
  return scopesIn(store.directory, principal).filter(g => g.state === 'active');
}
// Whether some capability of `held` is not covered by any scope the principal can use in `view`. Coverage, not grant IDs:
// a renewed or replaced grant, or a platform role that already covers a project, loses nothing.
function lostAuthority(view: IdentityView, principal: string, held: EffectiveScope[]): boolean {
  if (!held.length) return false;
  const now = scopesIn(view, principal).filter(g => g.state === 'active');
  return held.some(g => g.capabilities.some(capability => !retiredCapabilities.includes(capability) && !now.some(scope => grantMatches(view, scope, capability,
    g.scope === 'platform' ? null : g.tenant_id, g.scope === 'project' ? g.project_id ?? undefined : undefined))));
}
/** What the principals can use now, as the caller's transaction sees it: the `held` of a later raiseIfLost. */
export async function authorityHeld(sql: Queryable, principals: readonly string[]): Promise<Map<string, EffectiveScope[]>> {
  const ids = [...new Set(principals)];
  if (!ids.length) return new Map();
  const view = await loadIdentityView(sql, ids);
  return new Map(ids.map(principal => [principal, scopesIn(view, principal).filter(g => g.state === 'active')]));
}
/** Raises, in the caller's transaction, the revision of each principal of `held` that lost some of that authority. */
export async function raiseIfLost(store: Store, sql: Queryable, held: Map<string, EffectiveScope[]>): Promise<void> {
  const principals = [...held].filter(([, scopes]) => scopes.length).map(([principal]) => principal);
  if (!principals.length) return;
  const after = await loadIdentityView(sql, principals);
  const lost = principals.filter(principal => lostAuthority(after, principal, held.get(principal)!));
  if (!lost.length) return;
  await raiseRevisions(sql, lost);
  await store.changes.changed('principals');
}
/**
 * Changes principals' grants in a PostgreSQL transaction (a savepoint of the caller's) and, before it commits, raises the
 * revision of those that lost authority: what they could use is read in the transaction before and after `fn`
 * (design/postgresql W1 §2.4, W1d-1).
 */
export async function changeAuthority<T>(store: Store, principals: string[], fn: (sql: TransactionSql) => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    const held = await authorityHeld(sql, principals);
    const result = await fn(sql);
    await raiseIfLost(store, sql, held);
    return result;
  });
}
/**
 * An installation's revision moved in the caller's transaction: derived grants proved against an older revision stop
 * counting (listEffectiveScopes). Raises the revision of the principals for which one that was still usable was a loss;
 * one already expired was lost before.
 */
export async function invalidateStaleGrants(store: Store, sql: Queryable, ref: string, revision: number): Promise<void> {
  const stale = new Map<string, EffectiveScope[]>();
  for (const g of await sql`SELECT * FROM scoped_grants WHERE installation_ref = ${ref} AND source = 'github_derived' AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > now()) AND installation_revision < ${revision}`)
    stale.set(String(g.principal_id), [...stale.get(String(g.principal_id)) ?? [], { grant_id: String(g.id), tenant_id: g.tenant_id, project_id: g.project_id,
      scope: String(g.scope), role: String(g.role), capabilities: g.capabilities as string[], source: String(g.source),
      verified_at: g.verified_at instanceof Date ? g.verified_at.getTime() : 0, expires_at: g.expires_at instanceof Date ? g.expires_at.getTime() : null, state: 'active' }]);
  await raiseIfLost(store, sql, stale);
}
/** Every grant of the principal with its state now, as the identity directory has it. */
export function listEffectiveScopes(store: Store, principal: string): EffectiveScope[] { return scopesIn(store.directory, principal); }
/** `chain` lists the principals whose project delegations led here (see grantorHolds). */
function scopesIn(view: IdentityView, principal: string, chain: ReadonlySet<string> = new Set()): EffectiveScope[] {
  if (!revisionIn(view, principal)) return [];
  const p = view.principal(principal)!, user = p.user_id ? view.user(p.user_id) : undefined;
  const visited = new Set([...chain, principal]), now = Date.now();
  const result: EffectiveScope[] = user?.role === 'super_admin' ? [{ grant_id: 'platform', tenant_id: null, project_id: null, scope: 'platform', role: 'super_admin',
    capabilities: ['*'], source: 'explicit_delegation', verified_at: 0, expires_at: null, state: 'active' }] : [];
  for (const g of view.grants(principal)) {
    let state = g.revoked_at !== null ? 'revoked' : g.expires_at !== null && g.expires_at <= now ? 'pending_verification' : 'active';
    let reason: ScopeReason | undefined;
    if (g.source === 'github_derived' && state === 'active') {
      const installation = g.installation_ref ? view.installation(g.installation_ref) : undefined;
      const identity = view.identities(principal).some(i => i.provider === 'github' && i.status === 'active');
      if (!identity || !installation || installation.status !== 'active' || installation.scope_pending || installation.revision !== g.installation_revision) state = 'pending_verification';
      // Reauthentication comes first when GitHub proof is missing, even if the installation also changed.
      if (state === 'pending_verification' && identity)
        reason = !installation || installation.revision !== g.installation_revision ? 'installation_pending'
          : installation.status !== 'active' || installation.scope_pending ? 'permission_pending' : undefined;
    }
    if (state === 'active' && g.policy === 'project_delegation' && !grantorHolds(view, g, visited)) { state = 'suspended'; reason = 'grantor_authority'; }
    if (!g.tenant_id || !view.tenant(g.tenant_id)) { state = 'quarantined'; reason = 'tenant_missing'; }
    result.push({ grant_id: g.id, tenant_id: g.tenant_id, project_id: g.project_id, scope: g.scope, role: g.role,
      capabilities: [...g.capabilities], source: g.source, verified_at: g.verified_at, expires_at: g.expires_at, state,
      ...(reason ? { reason } : {}) });
  }
  return result;
}
/**
 * A project administrator's delegation (#847) counts only while its grantor still holds every delegated capability in that
 * project. The grantor's authority is read without delegations that lead back to someone already on the chain, so two
 * administrators who delegated to each other cannot keep each other's authority once GitHub took theirs away.
 */
function grantorHolds(view: IdentityView, grant: DirectoryGrant, chain: ReadonlySet<string>): boolean {
  if (!grant.grantor_id || chain.has(grant.grantor_id)) return false;
  const scopes = scopesIn(view, grant.grantor_id, chain);
  return grant.capabilities.every(capability => scopes.some(scope => grantMatches(view, scope, capability, grant.tenant_id, grant.project_id ?? undefined)));
}
export function resolveActor(store: Store, sessionRef: string, options: { channel?: ActorContext['channel']; project_id?: string } = {}): ActorContext {
  const directory = store.directory, s = directory.session(digest(sessionRef));
  const principal = s && s.expires_at > Date.now() && directory.user(s.user_id)?.active ? directory.principalOfUser(s.user_id) : undefined;
  if (!s || !principal?.active) return fail(401, 'login_required');
  let tenant = s.tenant_id;
  if (options.project_id) {
    const p = directory.project(options.project_id);
    if (!p?.tenant_id || tenant && tenant !== p.tenant_id) return fail(403, 'tenant_forbidden');
    tenant = p.tenant_id;
  }
  const scopes = listEffectiveScopes(store, principal.id).filter(g => g.state === 'active' && (!tenant || !g.tenant_id || g.tenant_id === tenant));
  const actor: ActorContext = { principal_id: principal.id, tenant_id: tenant, ...(options.project_id ? { project_id: options.project_id } : {}),
    channel: options.channel || 'web', capabilities: [...new Set(scopes.flatMap(g => g.capabilities))], authorization_revision: revision(store, principal.id), request_id: randomId() };
  issued.set(actor, { store, session: digest(sessionRef),
    reliance: { directoryRevision: directory.revision, revision: actor.authorization_revision, platform: scopes.some(g => g.scope === 'platform'), checks: new Map() } });
  return Object.freeze(actor);
}
export function assertCurrent(actor: ActorContext): void {
  const trusted = issued.get(actor); if (!trusted) return fail(403, 'untrusted_actor');
  const { store, reliance } = trusted;
  if (trusted.parent) assertCurrent(trusted.parent);
  trusted.guard?.();
  // Installation projections are also checked below; a worker need not have consumed an event yet.
  const current = revision(store, actor.principal_id);
  // A disabled account or principal reads as revision 0, which ends a console request as it would a new one.
  if (reliance) { if (!current) fail(401, 'login_required'); }
  else if (current !== actor.authorization_revision) fail(409, 'authorization_changed');
  const principal = store.directory.principal(actor.principal_id);
  // A project service principal stays inside its project. A group binding's principal spans several projects
  // (project_id NULL); each of its scoped grants is still checked against its own project or organization.
  if (principal?.kind === 'service' && (!principal.maintenance || principal.project_id !== null && !inProject(store, principal.project_id, principal.tenant_id))) fail(403, 'service_paused');
  const session = trusted.session ? store.directory.session(trusted.session) : undefined;
  if (trusted.session && !(session && session.expires_at > Date.now())) fail(401, 'login_required');
  if (reliance && (reliance.revision !== current || reliance.directoryRevision !== store.directory.revision)) {
    // Legacy console code branches on the role read when the request began, so losing the platform role ends the request.
    if (reliance.platform && !activeScopes(store, actor.principal_id).some(g => g.scope === 'platform')) fail(403, 'capability_forbidden');
    for (const check of reliance.checks.values()) check();
    reliance.revision = current;
    reliance.directoryRevision = store.directory.revision;
  }
}
// Whether the project still belongs to the tenant (a project without a tenant belongs to none).
const inProject = (store: Store, project: string, tenant: string | null) => !!tenant && store.directory.project(project)?.tenant_id === tenant;
export function authorize(actor: ActorContext, capability: string, resource: { tenant_id?: string | null; project_id?: string } = {}): void {
  assertCurrent(actor);
  permit(actor, capability, resource);
  const { reliance } = issued.get(actor)!;
  if (reliance) {
    const target = { tenant_id: resource.tenant_id, project_id: resource.project_id };
    reliance.checks.set(JSON.stringify([capability, target.tenant_id ?? null, target.project_id ?? null]), () => permit(actor, capability, target));
  }
}
// The grant check behind `authorize`, without the freshness check and without recording a console request's reliance.
function permit(actor: ActorContext, capability: string, resource: { tenant_id?: string | null; project_id?: string }): void {
  const { store, confined } = issued.get(actor)!;
  const permitted = issued.get(actor)!.allowedCapabilities;
  if (permitted && !permitted.includes(capability)) fail(403, 'capability_forbidden');
  let tenant = resource.tenant_id || actor.tenant_id;
  const project = resource.project_id || actor.project_id;
  if (project) {
    const row = store.directory.project(project);
    if (!row?.tenant_id || tenant && tenant !== row.tenant_id) return fail(403, 'tenant_forbidden');
    tenant = row.tenant_id;
  }
  if (actor.tenant_id && tenant !== actor.tenant_id) fail(403, 'tenant_forbidden');
  if (confined && tenant && !confined.includes(tenant)) fail(403, 'tenant_forbidden');
  if (!matchingGrants(store.directory, confinedScopes(listEffectiveScopes(store, actor.principal_id), confined), capability, tenant ?? null, project).length) fail(403, 'capability_forbidden');
}
/** Whether the actor holds a capability over a whole tenant or over at least one of its projects, reading its grants once. */
export function holdsInTenant(actor: ActorContext, capability: string, tenant: string): boolean {
  assertCurrent(actor);
  const held = holds(actor, capability, tenant), { reliance } = issued.get(actor)!;
  if (held && reliance) reliance.checks.set(JSON.stringify(['tenant', capability, tenant]), () => { if (!holds(actor, capability, tenant)) fail(403, 'capability_forbidden'); });
  return held;
}
function holds(actor: ActorContext, capability: string, tenant: string): boolean {
  const { store, confined, allowedCapabilities } = issued.get(actor)!;
  if (allowedCapabilities && !allowedCapabilities.includes(capability) || actor.tenant_id && actor.tenant_id !== tenant || confined && !confined.includes(tenant)) return false;
  const scopes = confinedScopes(listEffectiveScopes(store, actor.principal_id), confined);
  if (matchingGrants(store.directory, scopes, capability, tenant).length) return true;
  return store.directory.projects().some(p => p.tenant_id === tenant && (!actor.project_id || actor.project_id === p.id) &&
    matchingGrants(store.directory, scopes, capability, tenant, p.id).length > 0);
}
// Permission summaries and request authorization share the same scope and installation checks.
function matchingGrants(view: IdentityView, scopes: EffectiveScope[], capability: string, tenant: string | null, project?: string): EffectiveScope[] {
  return scopes.filter(g => grantMatches(view, g, capability, tenant, project));
}
function grantMatches(view: IdentityView, g: EffectiveScope, capability: string, tenant: string | null, project?: string): boolean {
  return g.state === 'active' &&
    (g.scope === 'platform' || !!tenant && g.tenant_id === tenant && (g.scope === 'tenant' || !!project && g.project_id === project)) &&
    // Existing project administrators retain their effective task authority without
    // rewriting old grants; the narrower capability never implies project-wide write.
    (g.capabilities.includes('*') || g.capabilities.includes(capability) || capability === 'tasks.manage_own' && g.capabilities.includes('tasks.write')) &&
    // An owner-wide derived grant is bounded by the current installation, including projects synchronized later.
    (g.source !== 'github_derived' || !project || installedFor(view, g.grant_id, project));
}
function installedFor(view: IdentityView, grantId: string, project: string): boolean {
  const ref = view.grant(grantId)?.installation_ref;
  return !!ref && view.present(ref, project);
}
export type EffectiveProjectRole =
  | 'super_admin'
  | 'org_admin'
  | 'project_admin'
  | 'project_member'
  | 'project_reader'
  | 'delegated';

export interface EffectiveProjectRoleSummary {
  role: EffectiveProjectRole;
  sources: string[];
  can_configure: boolean;
  can_write: boolean;
}

export type ProjectRoleFilter = 'admin' | 'member' | 'reader';

export function isProjectRoleFilter(value: string): value is ProjectRoleFilter {
  return value === 'admin' || value === 'member' || value === 'reader';
}

export function matchesProjectRoleFilter(
  summary: EffectiveProjectRoleSummary | undefined | null,
  filter: ProjectRoleFilter,
): boolean {
  if (!summary) return false;
  if (filter === 'admin') {
    return summary.can_configure || ['super_admin', 'org_admin', 'project_admin'].includes(summary.role);
  }
  if (filter === 'member') {
    return !summary.can_configure && (summary.can_write || summary.role === 'delegated');
  }
  return !summary.can_configure && !summary.can_write && summary.role !== 'delegated';
}

function effectiveGrantSource(view: IdentityView, grant: EffectiveScope): string {
  if (grant.scope === 'platform' || grant.role === 'super_admin') return 'platform';
  if (grant.source === 'github_derived') return 'github_derived';
  if (grant.source === 'explicit_delegation') {
    const raw = view.grant(grant.grant_id);
    // Manual admin assignments (policy='legacy') and super-admin member grants (policy='independent')
    // are administrator manual grants; only policy='project_delegation' is a project administrator's delegation.
    return raw?.policy === 'project_delegation' ? 'explicit_delegation' : 'manual';
  }
  return grant.source;
}

function classifyProjectRole(
  readGrants: EffectiveScope[],
  writeGrants: EffectiveScope[],
  configGrants: EffectiveScope[],
): EffectiveProjectRole {
  if (configGrants.some(g => g.scope === 'platform' || g.role === 'super_admin')) return 'super_admin';
  if (configGrants.some(g => g.scope === 'tenant' || g.role === 'org_admin')) return 'org_admin';
  if (configGrants.some(g => g.role === 'project_admin')) return 'project_admin';
  if (configGrants.length > 0) return 'delegated';
  if (writeGrants.some(g => g.role === 'project_member')) return 'project_member';
  if (writeGrants.some(g => g.role === 'delegated')) return 'delegated';
  if (writeGrants.length > 0) return 'project_member';
  if (readGrants.some(g => g.role === 'project_reader')) return 'project_reader';
  if (readGrants.some(g => g.role === 'delegated')) return 'delegated';
  return 'project_reader';
}

function summarizeProjectRoleFromScopes(
  view: IdentityView,
  scopes: EffectiveScope[],
  tenantId: string | null,
  projectId: string,
  options: { rawSources?: boolean } = {},
): EffectiveProjectRoleSummary | null {
  if (!tenantId) return null;
  const readGrants = matchingGrants(view, scopes, 'tasks.read', tenantId, projectId);
  // Visibility strictly requires tasks.read (matching effectiveRepositories and /api/repositories).
  if (!readGrants.length) return null;
  const writeGrants = matchingGrants(view, scopes, 'tasks.write', tenantId, projectId);
  const configGrants = matchingGrants(view, scopes, 'config.write', tenantId, projectId);
  const role = classifyProjectRole(readGrants, writeGrants, configGrants);
  const allMatched = [...readGrants, ...writeGrants, ...configGrants];
  const sources = options.rawSources
    ? [...new Set(allMatched.map(g => g.source))]
    : (role === 'super_admin'
      ? ['platform']
      : [...new Set(allMatched.map(g => effectiveGrantSource(view, g)))]);
  return {
    role,
    sources,
    can_configure: configGrants.length > 0,
    can_write: writeGrants.length > 0,
  };
}

export function listEffectiveProjectAccess(store: Store, principal: string): { id: string; full_name: string; role: EffectiveProjectRole; sources: string[]; can_configure: boolean; can_write: boolean }[] {
  const scopes = listEffectiveScopes(store, principal), view = store.directory;
  return view.projects().filter(project => project.tenant_id).flatMap(project => {
    const summary = summarizeProjectRoleFromScopes(view, scopes, project.tenant_id, project.id, { rawSources: true });
    // can_write: may ask and create tasks there (a GitHub Write collaborator, say, #847), whether or not they configure it.
    return summary ? [{ id: project.id, full_name: project.full_name, ...summary }] : [];
  });
}

/** Resolves effective per-project roles for an authenticated actor in one O(projects) in-memory pass. */
export function listActorProjectRoles(
  store: Store,
  principal: string,
  options: { actor?: ActorContext | null; accountRole?: string } = {},
): Map<string, EffectiveProjectRoleSummary> {
  const view = store.directory;
  const confined = options.actor ? confinedTenants(options.actor) : null;
  const isUnconfinedSuper = options.accountRole === 'super_admin' && !confined && !options.actor?.tenant_id;
  if (isUnconfinedSuper) {
    return new Map(
      view.projects().filter(p => p.tenant_id).map(p => [
        p.id,
        { role: 'super_admin', sources: ['platform'], can_configure: true, can_write: true },
      ]),
    );
  }
  const scopes = confinedScopes(listEffectiveScopes(store, principal), confined ?? undefined);
  const out = new Map<string, EffectiveProjectRoleSummary>();
  for (const project of view.projects()) {
    if (!project.tenant_id) continue;
    if (options.actor?.tenant_id && options.actor.tenant_id !== project.tenant_id) continue;
    if (options.actor?.project_id && options.actor.project_id !== project.id) continue;
    const summary = summarizeProjectRoleFromScopes(view, scopes, project.tenant_id, project.id);
    if (summary) out.set(project.id, summary);
  }
  return out;
}

/** Resolves the effective role summary for a single project from the in-memory identity directory. */
export function resolveActorProjectRole(
  store: Store,
  principal: string,
  projectId: string,
  options: { actor?: ActorContext | null; accountRole?: string } = {},
): EffectiveProjectRoleSummary | null {
  const confined = options.actor ? confinedTenants(options.actor) : null;
  if (options.accountRole === 'super_admin' && !confined && !options.actor?.tenant_id) {
    return { role: 'super_admin', sources: ['platform'], can_configure: true, can_write: true };
  }
  const project = store.directory.project(projectId);
  if (!project?.tenant_id) return null;
  if (options.actor?.tenant_id && options.actor.tenant_id !== project.tenant_id) return null;
  if (options.actor?.project_id && options.actor.project_id !== project.id) return null;
  const scopes = confinedScopes(listEffectiveScopes(store, principal), confined ?? undefined);
  return summarizeProjectRoleFromScopes(store.directory, scopes, project.tenant_id, project.id);
}
export function effectiveRepositories(store: Store, actor: ActorContext): string[] {
  // A visibility list, not something a request relies on: losing one of these projects must not end an unrelated write.
  try { assertCurrent(actor); } catch { return []; }
  return store.directory.projects().filter(project => project.tenant_id).map(project => project.id).sort().flatMap(project => {
    try { permit(actor, 'tasks.read', { project_id: project }); return [project]; } catch { return []; }
  });
}
/**
 * A project's service identity, which project schedules (Manager checks) run as. Super administrators (grants.manage) create
 * it with every project capability, standing on its own. Since #851 the project's administrators (config.write) create it too,
 * within that project: it gets only the project capabilities they hold, and like their other delegations (#847) it lasts only
 * while they still hold them.
 */
export async function createProjectServicePrincipal(store: Store, actor: ActorContext, project: string, maintenance: string): Promise<string> {
  const rows = projectServiceRows(store, actor, project, maintenance);
  store.checkAuthorization();
  await store.pg.transaction(async sql => {
    await sql`INSERT INTO principals (id, kind, project_id, tenant_id, maintenance) VALUES (${rows.id}, 'service', ${project}, ${rows.tenant}, ${maintenance})`;
    await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, grantor_id, policy, evidence, verified_at)
      VALUES (${rows.grant}, ${rows.id}, ${rows.tenant}, ${project}, 'project', 'service', ${sql.json(rows.capabilities)}, 'explicit_delegation', ${actor.principal_id},
        ${rows.policy}, 'project automation', now())`;
    await store.changes.changed('principals', 'scoped_grants');
  });
  store.audit(actor.principal_id, 'service_principal.created', rows.id, project);
  return rows.id;
}
/**
 * The project's own automation principal, which a project plan's actor_id "auto" and the onboarding schedule stand for: an
 * active, maintained service principal of the project that is not a Feishu employee's or group binding's. Principals carry
 * no creation time, so of several the smallest id is taken.
 */
export function projectServicePrincipal(store: Store, project: string): string | undefined {
  return store.directory.principals().filter(p => p.kind === 'service' && p.active && p.project_id === project && !!p.maintenance &&
    !/^channel(?:-binding)?:/.test(p.maintenance)).map(p => p.id).sort()[0];
}
/**
 * What `createProjectServicePrincipal` would create, added to the identity directory only: for a preview that runs within
 * `IdentityDirectory.rehearsing()`, so its checks see the identity and nothing is left behind (#1362).
 */
export function rehearseProjectServicePrincipal(store: Store, actor: ActorContext, project: string, maintenance: string): string {
  const rows = projectServiceRows(store, actor, project, maintenance);
  // Authorization reads the directory: the preview's checks see the rows there, within IdentityDirectory.rehearsing().
  store.directory.rehearse({
    principals: [{ id: rows.id, kind: 'service', user_id: null, authorization_revision: 1, active: true, project_id: project, tenant_id: rows.tenant, maintenance }],
    grants: [{ id: rows.grant, principal_id: rows.id, tenant_id: rows.tenant, project_id: project, scope: 'project', role: 'service', capabilities: [...rows.capabilities],
      source: 'explicit_delegation', grantor_id: actor.principal_id, policy: rows.policy, evidence: 'project automation', verified_at: Date.now(),
      expires_at: null, revoked_at: null, installation_ref: null, installation_revision: null }],
  });
  return rows.id;
}
// A new project service principal's rows: the actor's delegation of what it may do in the project, all of it for one
// who manages the project's grants.
function projectServiceRows(store: Store, actor: ActorContext, project: string, maintenance: string) {
  let manager = true;
  try { authorize(actor, 'grants.manage', { project_id: project }); } catch { authorize(actor, 'config.write', { project_id: project }); manager = false; }
  if (!maintenance.trim()) return fail(400, 'maintenance_required');
  const capabilities = manager ? projectCapabilities : projectCapabilities.filter(capability => {
    try { authorize(actor, capability, { project_id: project }); return true; } catch { return false; }
  });
  const tenant = store.directory.project(project)?.tenant_id ?? null;
  return { id: randomId(), grant: randomId(), tenant, capabilities, policy: manager ? 'tenant_maintained' : 'project_delegation' };
}
// Trusted in-process workers hold the service principal ID, never a creator's OAuth credential.
export function resolveServiceActor(store: Store, principal: string): ActorContext {
  const row = store.directory.principal(principal);
  if (!row || row.kind !== 'service' || !row.active || !row.maintenance || !row.project_id || !inProject(store, row.project_id, row.tenant_id)) return fail(403, 'service_paused');
  const actor: ActorContext = { principal_id: principal, tenant_id: row.tenant_id, project_id: row.project_id, channel: 'service', capabilities: [],
    authorization_revision: row.authorization_revision, request_id: randomId() };
  issued.set(actor, { store });
  const candidates = [...new Set(listEffectiveScopes(store, principal).filter(g => g.state === 'active').flatMap(g => g.capabilities))];
  actor.capabilities = candidates.filter(capability => {
    try { authorize(actor, capability); return true; }
    catch (error) { if ((error as any).code === 'capability_forbidden') return false; throw error; }
  });
  return Object.freeze(actor);
}
// For trusted asynchronous workers/adapters. This function is never exposed as an HTTP/model tool.
export function resolvePrincipalActor(store: Store, principal: string, tenant: string | null, project?: string, channel: ActorContext['channel'] = 'api', parent?: ActorContext): ActorContext {
  if (parent) { assertCurrent(parent); if (parent.principal_id !== principal) fail(403, 'principal_mismatch'); }
  if (!revision(store, principal)) return fail(403, 'principal_inactive');
  // A scope chosen under a confined parent can only narrow inside its allowlisted tenants.
  const confined = parent ? issued.get(parent)?.confined : undefined;
  if (confined) {
    if (tenant && !confined.includes(tenant)) return fail(403, 'tenant_forbidden');
    if (!tenant && confined.length === 1) tenant = confined[0]!;
  }
  if (project) {
    const target = store.directory.project(project);
    if (!target?.tenant_id || tenant && tenant !== target.tenant_id || confined && !confined.includes(target.tenant_id)) return fail(403, 'tenant_forbidden');
    tenant = target.tenant_id;
  }
  const nextConfined = confined ? (tenant ? Object.freeze([tenant]) : confined) : undefined;
  const scopes = confinedScopes(listEffectiveScopes(store, principal), nextConfined).filter(g => g.state === 'active' && (!tenant || !g.tenant_id || g.tenant_id === tenant));
  const actor: ActorContext = { principal_id: principal, tenant_id: tenant, ...(project ? { project_id: project } : {}), channel,
    capabilities: [...new Set(scopes.flatMap(s => s.capabilities))], authorization_revision: revision(store, principal), request_id: randomId() };
  issued.set(actor, { store, parent, ...(nextConfined ? { confined: nextConfined } : {}) }); return Object.freeze(actor);
}
