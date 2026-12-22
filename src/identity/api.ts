import type { Store } from '../storage/database.js';
import { repository, superAdmin, type Actor } from '../app/auth.js';
import { digest, fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { authorize, changeAuthority, createProjectServicePrincipal, listEffectiveScopes, type ActorContext } from './authorization.js';
import { projectCapabilities, explicitDelegationCapabilities, identityQuarantine } from './storage.js';
import { revokeIdentity } from './bindings.js';
import { githubConnection } from './github-status.js';
import { sshAccess } from '../projects/ssh-access.js';
import { secretAccess } from '../projects/secret-access.js';
import { canManageAnyOrgGithubApp } from '../app/account-scope.js';
import { applicationConsole } from '../channels/applications.js';

// A grant names two people: the holder and, when one was recorded, the person who granted it. Both resolve the same
// way — verified GitHub identity first, then local username, then the raw id — so the console never guesses at one.
function personName(store: Store, principalId: string | null | undefined): string | null {
  if (!principalId) return null;
  return githubName(store, principalId) || store.directory.user(principalId)?.username || principalId;
}
// The login of the principal's most recently verified live GitHub identity.
const githubName = (store: Store, principalId: string) => store.directory.identities(principalId)
  .filter(i => i.provider === 'github' && i.status !== 'revoked')
  .sort((a, b) => b.verified_at - a.verified_at)[0]?.display_name;
// Only an authorization refusal means "no"; anything else still propagates.
function permitted(check: () => void): boolean {
  try { check(); return true; } catch (error) { if (error instanceof HttpError && error.status === 403) return false; throw error; }
}
// The account that signed in with this GitHub login (#847), so a project administrator can name whom to delegate to
// without reading the platform's user list. The login is matched as GitHub last reported it.
function githubAccount(store: Store, login: string): string {
  const wanted = login.replace(/^@/, '').toLowerCase();
  const principals = [...new Set(store.directory.allIdentities().filter(i => i.provider === 'github' && i.status !== 'revoked' && i.display_name.toLowerCase() === wanted)
    .map(i => i.principal_id))];
  if (principals.length > 1) return fail(409, 'github_login_ambiguous', 'github_login');
  return principals[0] ?? fail(404, 'principal_not_found', 'github_login');
}
/**
 * Who may delegate inside a project (#847): super administrators (grants.manage) anywhere, and a project administrator
 * (config.write there) for that project only, never for a whole organization. Returns whether the actor is a super
 * administrator, whose grants stand on their own; a project administrator's last only while they still hold what they gave.
 */
function delegator(context: ActorContext, tenant: string, project: string | undefined): boolean {
  if (permitted(() => authorize(context, 'grants.manage', { tenant_id: tenant, project_id: project }))) return true;
  if (!project) return fail(403, 'organization_delegation_forbidden');
  authorize(context, 'config.write', { tenant_id: tenant, project_id: project });
  return false;
}

export async function identityApi(store: Store, user: Actor, token: string, method: string, url: URL, body: Json): Promise<Json | undefined> {
  const path = url.pathname, context = user.context!;
  const members = /^\/api\/repositories\/([^/]+)\/members$/.exec(path);
  if (members && method === 'GET') {
    const project = members[1]!;
    repository(store, user, project);
    authorize(context, 'config.write', { project_id: project });
    const tenant = store.directory.project(project)!.tenant_id;
    // A tenant-wide GitHub grant only covers repositories still present in that installation.
    // What this viewer may delegate here (#847): a super administrator anything, a project administrator what they hold.
    const manager = permitted(() => authorize(context, 'grants.manage', { tenant_id: tenant, project_id: project }));
    const delegable = projectCapabilities.filter(capability => manager || permitted(() => authorize(context, capability, { project_id: project })));
    const directory = store.directory;
    const grants = directory.allGrants().filter(g => g.tenant_id === tenant && (g.project_id === project || g.scope === 'tenant') &&
      (g.source !== 'github_derived' || !!g.installation_ref && directory.present(g.installation_ref, project)))
      .sort((a, b) => a.principal_id < b.principal_id ? -1 : a.principal_id > b.principal_id ? 1 : a.id < b.id ? -1 : 1)
      .map(g => {
        const scope = listEffectiveScopes(store, g.principal_id).find(s => s.grant_id === g.id);
        const revocable = g.source === 'explicit_delegation' && g.scope === 'project' && ['independent', 'project_delegation'].includes(g.policy) && scope?.state !== 'revoked'
          && (manager || g.capabilities.every(capability => delegable.includes(capability)));
        return { id: g.id, principal_id: g.principal_id, scope: g.scope, role: g.role, source: g.source, policy: g.policy, grantor_id: g.grantor_id,
          verified_at: g.verified_at, expires_at: g.expires_at,
          state: scope?.state || 'inactive', capabilities: scope?.capabilities || [], ...(scope?.reason ? { reason: scope.reason } : {}),
          principal_name: personName(store, g.principal_id), grantor_name: personName(store, g.grantor_id), can_revoke: revocable };
      });
    let canManageLegacy = false;
    try { superAdmin(user); canManageLegacy = true; } catch { /* Source-specific writes remain platform-only. */ }
    return { grants, tenant_id: tenant, can_manage_legacy: canManageLegacy, can_delegate: true, delegable_capabilities: delegable, read_at: Date.now() };
  }
  if (path === '/api/identity' && method === 'GET') {
    const scopes = listEffectiveScopes(store, context.principal_id), platform = scopes.some(s => s.scope === 'platform');
    const tenants = store.directory.tenants().filter(t => platform || scopes.some(s => s.tenant_id === t.id && s.state === 'active')).map(t => ({ ...t }));
    const [userRow] = await store.pg.sql`SELECT password_hash FROM users WHERE id = ${context.principal_id}`;
    const local_login = !!userRow && String(userRow.password_hash ?? '!external-only') !== '!external-only';
    return { actor: context, tenants, scopes, local_login,
      identities: store.directory.identities(context.principal_id)
        .filter(i => i.status !== 'revoked')
        .map(i => ({ id: i.id, provider: i.provider, host: i.host, display_name: i.display_name,
          status: i.status, verified_at: i.verified_at })),
      can_manage_org_github_apps: await canManageAnyOrgGithubApp(store, user),
      can_manage_feishu_apps: await applicationConsole(store, context),
      github_connection: await githubConnection(store, context.principal_id, { visible: user.repositories, tenant: context.tenant_id }) };
  }
  if (path === '/api/identity/tenant' && method === 'POST') {
    fields(body, ['tenant_id']); const tenant = body.tenant_id === null ? null : text(body.tenant_id);
    const scopes = listEffectiveScopes(store, context.principal_id);
    if (tenant !== null && !scopes.some(s => s.state === 'active' && (s.scope === 'platform' || s.tenant_id === tenant))) return fail(403, 'tenant_forbidden');
    if (tenant && !store.directory.tenant(tenant)) return fail(404, 'tenant_not_found');
    store.checkAuthorization();
    await store.pg.transaction(async sql => {
      if (tenant !== null && !listEffectiveScopes(store, context.principal_id).some(s => s.state === 'active' && (s.scope === 'platform' || s.tenant_id === tenant)))
        return fail(403, 'tenant_forbidden');
      if (!(await sql`UPDATE sessions SET tenant_id = ${tenant} WHERE token_hash = ${digest(token)} AND expires_at>clock_timestamp()`).count)
        return fail(401, 'login_required');
      await store.changes.changed('sessions');
    });
    store.audit(user.id, 'tenant.selected', tenant || 'platform'); return { ok: true };
  }
  const unlink = /^\/api\/identity\/bindings\/([^/]+)$/.exec(path);
  if (unlink && method === 'DELETE') {
    fields(body, []);
    await revokeIdentity(store, context.principal_id, unlink[1]!);
    return { ok: true };
  }
  if (path === '/api/identity/migration' && method === 'GET') {
    authorize(context, 'platform.manage'); return { quarantine: await identityQuarantine(store.pg.sql) };
  }
  if (path === '/api/identity/service-principals' && method === 'POST') {
    fields(body, ['project_id', 'maintenance']);
    return { principal_id: await createProjectServicePrincipal(store, context, text(body.project_id), text(body.maintenance)) };
  }
  if (path === '/api/identity/grants') {
    if (method === 'GET') {
      const tenant = text(url.searchParams.get('tenant_id'));
      authorize(context, 'config.write', { tenant_id: tenant });
      return { grants: store.directory.allGrants().filter(g => g.tenant_id === tenant)
        .map(({ policy: _policy, installation_ref: _ref, installation_revision: _revision, ...g }) => ({ ...g, capabilities: [...g.capabilities],
          principal_name: personName(store, g.principal_id), grantor_name: personName(store, g.grantor_id),
          state: listEffectiveScopes(store, g.principal_id).find(s => s.grant_id === g.id)?.state || 'revoked' })) };
    }
    if (method === 'POST') {
      fields(body, ['principal_id', 'github_login', 'tenant_id', 'project_id', 'capabilities']);
      const tenant = text(body.tenant_id), project = body.project_id === undefined ? undefined : text(body.project_id);
      const manager = delegator(context, tenant, project);
      if ((body.principal_id === undefined) === (body.github_login === undefined)) return fail(400, 'principal_required');
      const principal = body.github_login !== undefined ? githubAccount(store, text(body.github_login, 100)) : text(body.principal_id);
      if (principal === context.principal_id) return fail(403, 'self_delegation_forbidden');
      // A project administrator delegates to people; project automation stays with super administrators.
      const target = store.directory.principal(principal);
      if (!target?.active || !manager && target.kind !== 'human') return fail(404, 'principal_not_found');
      if (!store.directory.tenant(tenant)) return fail(404, 'tenant_not_found');
      const grantable = [...projectCapabilities, ...explicitDelegationCapabilities];
      if (!Array.isArray(body.capabilities) || !body.capabilities.length || body.capabilities.some(c => !grantable.includes(String(c)))) return fail(400, 'invalid_capabilities');
      // Grant managers can configure an opt-in capability without themselves holding that capability. Every other
      // capability, and for a project administrator every capability, requires the grantor's own effective permission.
      for (const capability of body.capabilities) if (!manager || !explicitDelegationCapabilities.includes(String(capability))) authorize(context, String(capability), { tenant_id: tenant, project_id: project });
      const id = randomId();
      store.checkAuthorization();
      await store.pg.transaction(async sql => {
        await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, grantor_id, policy, evidence, verified_at)
          VALUES (${id}, ${principal}, ${tenant}, ${project || null}, ${project ? 'project' : 'tenant'}, 'delegated', ${sql.json(body.capabilities as string[])},
            'explicit_delegation', ${context.principal_id}, ${manager ? 'independent' : 'project_delegation'}, 'console delegation', now())`;
        await store.changes.changed('scoped_grants');
      });
      // Added authority leaves the authorization revision alone (#521).
      store.audit(user.id, 'delegation.created', id, project || null);
      return { grant_id: id };
    }
  }
  const revoke = /^\/api\/identity\/grants\/([^/]+)$/.exec(path);
  if (revoke && method === 'DELETE') {
    fields(body, []); const grant = store.directory.grant(revoke[1]!);
    if (!grant) return fail(404, 'grant_not_found');
    const manager = delegator(context, String(grant.tenant_id), grant.project_id || undefined);
    if (grant.source !== 'explicit_delegation' || grant.policy === 'legacy') return fail(409, 'use_source_revocation');
    // A project administrator revokes people's delegations in their project, and only those within what they hold there (#847).
    if (!manager) {
      if (!['independent', 'project_delegation'].includes(grant.policy)) return fail(409, 'use_source_revocation');
      for (const capability of grant.capabilities) authorize(context, capability, { tenant_id: grant.tenant_id, project_id: grant.project_id ?? undefined });
    }
    store.checkAuthorization();
    await changeAuthority(store, [grant.principal_id], async sql => {
      await sql`UPDATE scoped_grants SET revoked_at = now() WHERE id = ${grant.id}`;
      await store.changes.changed('scoped_grants');
    });
    store.auditCommitted(user.id, 'delegation.revoked', grant.id, grant.project_id);
    sshAccess.reconcile();
    secretAccess.reconcile();
    return { ok: true };
  }
  return undefined;
}
