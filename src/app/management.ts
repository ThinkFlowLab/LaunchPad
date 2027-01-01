import { liveRoleConfiguration } from '../roles/definition.js';
import { removalMark } from '../projects/registry.js';
import { grantPolicyModel, lockProjectConfiguration, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import { holdModel } from '../models/repo.js';
import type { TransactionSql } from '../db/database.js';
import { grantDelegations, identityChanged, removeDelegations } from '../identity/records.js';
import { assertNotLastSuperAdmin, createUser, deleteUser, setUserActive, usersChanged } from '../identity/users.js';
import { syncEventFilters } from '../dispatch/settings.js';
import { syncPolicySwitchesToBuiltinRules } from '../triggers/builtin-rules.js';
import { resolveEventTriggerActorTier } from '../triggers/service.js';
import { activityOf, projectActivity } from './project-activity.js';
import { oldShape } from '../db/old-sql.js';
import { oldRows } from '../tasks/repo/shape.js';
import { projectListPage } from './project-list.js';
import { PERMISSIONS_FRESH_MS, permissionGap } from '../installations/sync.js';
import { missingEvents } from '../github/client.js';
import { accessGaps } from './access.js';
import { createPrivateKey } from 'node:crypto';
import { Store, type Row } from '../storage/database.js';
import { type Actor, pgScope, repository, superAdmin } from './auth.js';
import { fail, fields, hashPassword, password, randomId, text, type Json } from '../core/security.js';
import { accountRow, accountRows, createAccount, createEndpoint, updateAccount, updateEndpointSecret, type AccountType } from './accounts.js';
import { concurrencyValue, defaultConcurrency, platformConcurrency, reviewReservedSlotsValue } from './settings.js';
import { setDeliveryGates } from '../tasks/grants.js';
import { policyView, roleBoard, roleConcurrency, roleConcurrencyValue } from '../roles/board.js';
import { activateActions, actionsScanView } from '../actions/storage.js';
import { requestScheduleGuardScan } from '../actions/schedule-guard-storage.js';
import { authorize, isProjectRoleFilter, listActorProjectRoles, listEffectiveProjectAccess, listEffectiveScopes, matchesProjectRoleFilter, resolveActorProjectRole } from '../identity/authorization.js';
import { isCeiling, legacySwitchCeiling, projectCeiling, setCeiling, type Ceiling } from '../projects/ceiling.js';
import { autoMergePolicy, directBranchWrites, isAutoMergePolicy } from '../github/merge-policy.js';
import { checkedLabels, saveLabels, type Labels } from '../rules/service.js';
import { sshAccess } from '../projects/ssh-access.js';
import { secretAccess } from '../projects/secret-access.js';
import { accountActorSummaries } from '../github/mentions.js';
import { accountMigrationTargets, accountRegisteredProjects, projectAccountSummary, repositoryAccountCandidates } from './account-switch.js';
import { accountScopeSummary, deleteAccountRecord, ownerNames } from './account-scope.js';
import { accountAppPermissionsUrl } from './github-links.js';
import { isAccountUsedForGithubLogin, revokeGithubLoginForAccount } from '../identity/github-login.js';
import { clearProfileOnDisable, profileMetaBatch } from '../identity/profile/service.js';
import { maxPartialPrsValue } from '../review/delivery-history.js';

export const publicUser = (row: Row) => ({ id: row.id, username: row.username, role: row.role, active: !!row.active });
// A user created by signing in with GitHub has no local password: the column is NOT NULL, so it carries this sentinel
// (src/identity/github.ts). Its username is opaque on purpose and is never a local account.
const EXTERNAL_ONLY_PASSWORD = '!external-only';
function userAccessView(store: Store, row: Row): Json {
  // One GitHub identity per host and actor; a pending one outranks a revoked one so a re-bind in flight stays visible.
  const rank = (status: string) => status === 'active' ? 0 : status === 'pending_verification' ? 1 : 2;
  const identity = store.directory.identities(String(row.id)).filter(i => i.provider === 'github' && i.host === 'github.com')
    .sort((a, b) => rank(a.status) - rank(b.status) || b.verified_at - a.verified_at)[0];
  const scopes = listEffectiveScopes(store, row.id), status = identity ? String(identity.status) : null;
  // #547: an unbound account is told exactly that. The login it used before is not kept on the page: once the binding is
  // revoked the name is no longer a way in, and showing it would read as if the account could still use it.
  const revoked = status === 'revoked';
  const github = !identity ? null : revoked ? { status } : { login: identity.display_name, status };
  const binding = !identity ? 'none' : status === 'active' ? 'bound' : String(status);
  const local = String(row.password_hash ?? EXTERNAL_ONLY_PASSWORD) !== EXTERNAL_ONLY_PASSWORD;
  // With neither way in left (a revoked GitHub binding and no local password) the username is the OAuth placeholder
  // `github:<id>:<random>`; it is named after the GitHub id it carries instead, never printed as a person's name.
  const placeholder = String(row.username).match(/^github:(\d+):/);
  const neutral = `账号 #${placeholder ? placeholder[1] : String(row.id).slice(0, 8)}`;
  // github_login stays for the callers that already read it (session header, older console helpers); the new fields carry
  // the state it could not express.
  return { ...publicUser(row), ...(github?.login ? { github_login: github.login } : {}),
    local_login: local, local_account: local ? row.username : null, github, github_binding: binding,
    // Both ways in, as the server reads them: the password sentinel for local sign-in and a live GitHub identity for OAuth.
    login_methods: [...(local ? ['local'] : []), ...(github && !revoked ? ['github'] : [])],
    // What an administrator reads, and what the list sorts on: the GitHub login, else the local name, else the neutral
    // name. It takes part in the same ordering, so a GitHub-only account no longer sorts under "g" as its placeholder.
    display_name: github?.login ? String(github.login) : local ? String(row.username) : neutral,
    access: { projects: listEffectiveProjectAccess(store, row.id), github_pending: status === 'pending_verification' ||
      scopes.some(g => g.source === 'github_derived' && g.state === 'pending_verification') } };
}
interface Grants { repositories?: string[]; organizations?: string[] }
function grantIds(value: unknown, code: string): string[] {
  if (!Array.isArray(value) || value.length > 1000) return fail(400, code);
  return [...new Set(value.map(v => text(v)))];
}
// A project administrator holds single repositories and whole organizations (owner_id); the two are independent and add up.
// A repository may still be installed but not enabled: enabling keeps its id, so the grant applies then. An organization
// must own a repository that is installed now, or already be granted to the user being edited: one whose repositories all
// left the installation is kept until an administrator deselects it. A list left out stays as it is.
async function grants(store: Store, body: Json, userId: string | null = null): Promise<Grants> {
  const repositories = body.repository_ids === undefined ? undefined : grantIds(body.repository_ids, 'invalid_repository_ids');
  const organizations = body.organization_ids === undefined ? undefined : grantIds(body.organization_ids, 'invalid_organization_ids');
  const sql = store.pg.sql;
  if (repositories?.length) {
    const known = new Set((await sql`SELECT repository_id AS id FROM installed_repositories WHERE repository_id = ANY(${repositories}::text[]) AND installed
      UNION SELECT id FROM repositories WHERE id = ANY(${repositories}::text[])`).map(row => String(row.id)));
    if (repositories.some(id => !known.has(id))) fail(400, 'repository_not_found');
  }
  if (organizations?.length) {
    const known = new Set((await sql`SELECT owner_id AS id FROM installed_repositories WHERE owner_id = ANY(${organizations}::text[]) AND installed
      UNION SELECT owner_id FROM project_admin_organizations WHERE owner_id = ANY(${organizations}::text[]) AND user_id = ${userId}`).map(row => String(row.id)));
    if (organizations.some(id => !known.has(id))) fail(400, 'organization_not_found');
  }
  return { repositories, organizations };
}
async function saveGrants(sql: TransactionSql, userId: string, { repositories, organizations }: Grants, grantor: string): Promise<void> {
  // Only rows that change are written: removing one raises the authorization revision, keeping or adding one does not,
  // so saving an unchanged list leaves background content in place (#521).
  const removed: Parameters<typeof removeDelegations>[1] = {};
  if (repositories) {
    removed.repositories = (await sql`SELECT repository_id FROM project_admin_assignments WHERE user_id = ${userId}
      AND NOT (repository_id = ANY(${repositories}::text[]))`).map(row => [userId, String(row.repository_id)]);
    await sql`INSERT INTO project_admin_assignments (user_id, repository_id) SELECT ${userId}, unnest(${repositories}::text[]) ON CONFLICT DO NOTHING`;
  }
  if (organizations) {
    removed.organizations = (await sql`SELECT owner_id FROM project_admin_organizations WHERE user_id = ${userId}
      AND NOT (owner_id = ANY(${organizations}::text[]))`).map(row => [userId, String(row.owner_id)]);
    await sql`INSERT INTO project_admin_organizations (user_id, owner_id) SELECT ${userId}, unnest(${organizations}::text[]) ON CONFLICT DO NOTHING`;
  }
  await removeDelegations(sql, removed);
  await grantDelegations(sql);
  await sql`UPDATE scoped_grants SET grantor_id = ${grantor}, verified_at = now(), evidence = 'console manual authorization'
    WHERE principal_id = ${userId} AND policy = 'legacy'`;
}
// What grants can be chosen from: installed repositories, one group per owner_id named by the newest login GitHub reported.
async function installedOrganizations(store: Store): Promise<Json[]> {
  const groups = new Map<string, { owner_id: string; owner_login: string; repositories: Json[] }>();
  const directory = store.directory;
  for (const row of await store.pg.sql`SELECT repository_id,full_name,owner_id,owner_login FROM installed_repositories WHERE installed ORDER BY synced_at DESC`) {
    const owner = String(row.owner_id), group = groups.get(owner) ?? { owner_id: owner, owner_login: '', repositories: [] };
    groups.set(owner, group); group.owner_login ||= row.owner_login;
    // The same repository may be listed by more than one account.
    if (!group.repositories.some(repo => repo.id === row.repository_id)) group.repositories.push({ id: row.repository_id, full_name: row.full_name, registered: !!directory.project(String(row.repository_id)) });
  }
  const name = (value: Json) => String(value.full_name);
  return [...groups.values()].map(group => ({ ...group, owner_login: group.owner_login || name(group.repositories[0]!).split('/')[0]!,
    repositories: group.repositories.sort((a, b) => name(a).localeCompare(name(b))) })).sort((a, b) => a.owner_login.localeCompare(b.owner_login));
}
/** The listing rows of each account's installations (accountInstallations reads them), for the given accounts in one read. */
export async function installationListings(store: Store, accountIds: readonly string[]): Promise<Map<string, Row[]>> {
  const listings = new Map<string, Row[]>();
  if (!accountIds.length) return listings;
  for (const seen of oldShape(await store.pg.sql`SELECT account_id,installation_id,owner_login,installed,permissions,events,permissions_at
    FROM installed_repositories WHERE account_id = ANY(${accountIds}::text[]) AND installation_id IS NOT NULL
    ORDER BY installation_id COLLATE "C", account_id COLLATE "C", repository_id COLLATE "C"`)) {
    const list = listings.get(String(seen.account_id)) ?? [];
    list.push(seen as Row); listings.set(String(seen.account_id), list);
  }
  return listings;
}
// What the account detail page needs about one installation, from the last listing GitHub returned (`listing`, from
// installationListings): the repositories it still covers and what the grant is short of. An unread grant stays null, and
// an installation GitHub removed is kept as history (`installed: false`) instead of disappearing from the account.
export function accountInstallations(row: Row, listing: readonly Row[], now: number): Json[] {
  const groups = new Map<string, { installation_id: string; owner_login: string; installed: boolean; repositories: number;
    permissions: string | null; events: string | null; permissions_at: string | null }>();
  for (const seen of listing) {
    const id = String(seen.installation_id), group = groups.get(id) ?? { installation_id: id, owner_login: '', installed: false,
      repositories: 0, permissions: null, events: null, permissions_at: null };
    groups.set(id, group);
    group.owner_login ||= String(seen.owner_login || '');
    group.repositories += Number(seen.installed) ? 1 : 0;
    group.installed ||= !!Number(seen.installed);
    // A listing without permissions keeps the grant read before, so the first one present is the newest reading here.
    group.permissions ??= seen.permissions as string | null;
    group.events ??= seen.events as string | null;
    group.permissions_at ??= seen.permissions_at as string | null;
  }
  return [...groups.values()].sort((a, b) => a.installation_id.localeCompare(b.installation_id)).map(installation => {
    let events: unknown = null; try { events = installation.events ? JSON.parse(installation.events) : null; } catch { events = null; }
    return { installation_id: installation.installation_id, owner_login: installation.owner_login,
      installed: installation.installed, repositories: installation.repositories,
      missing_permissions: permissionGap(String(row.type), installation.permissions),
      missing_events: events === null ? null : missingEvents(events),
      // The same gaps as the repository rows, with the features each one stops: an unread grant stays null.
      access_gaps: accessGaps(String(row.type), installation.permissions, installation.events),
      permissions_checked_at: installation.permissions_at,
      permissions_stale: !installation.permissions_at || events === null || now - Date.parse(installation.permissions_at) > PERMISSIONS_FRESH_MS };
  });
}
/**
 * The console's view of each account: its entries, installations, owner name and project count. Four reads for any
 * number of accounts (entries, listings, owner names and actors, pipelined); the project counts come from the identity directory.
 */
export async function accountViews(store: Store, rows: readonly Row[]): Promise<Json[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => String(row.id)), now = Date.now();
  const [endpoints, listings, names, actors] = await Promise.all([
    store.pg.sql`SELECT id, account_id, secret FROM endpoints WHERE account_id = ANY(${ids}::text[]) ORDER BY created_at, id`,
    installationListings(store, ids),
    ownerNames(store, rows.map(row => row.scope_owner_id)),
    accountActorSummaries(store, rows),
  ]);
  const projects = new Map<string, number>();
  for (const project of store.directory.projects()) projects.set(project.account_id, (projects.get(project.account_id) ?? 0) + 1);
  // The settings page links reuse the actors read above; each account's cached App settings are in the settings snapshot.
  const permissionUrls = await Promise.all(rows.map(row => accountAppPermissionsUrl(store, row, actors.get(String(row.id)))));
  return rows.map((row, index) => {
    const secret = store.secrets.open(row.credentials, `account:${row.id}`);
    const actor = actors.get(String(row.id))!;
    return { id: row.id, name: row.name, type: row.type, app_id: row.app_id,
      actor_login: actor.actor_login, app_slug: actor.app_slug,
      app_permissions_url: permissionUrls[index] || null,
      used_for_github_login: isAccountUsedForGithubLogin(store, String(row.id)),
      ...accountScopeSummary(store, row, names),
      credentials_configured: !!(secret.private_key || secret.token), created_at: row.created_at,
      endpoints: endpoints.filter(e => e.account_id === row.id).map(e => ({
        id: e.id, webhook_path: `/hooks/github/${row.id}/${e.id}`,
        secret_configured: !!store.secrets.open(e.secret, `endpoint:${e.id}`).value })),
      // The account's own installations, always a list so an empty one is stated rather than left out.
      installations: accountInstallations(row, listings.get(String(row.id)) ?? [], now),
      // Projects (the console's registered repositories) that were started on this account.
      project_count: projects.get(String(row.id)) ?? 0 };
  });
}
export const accountView = async (store: Store, row: Row): Promise<Json> => (await accountViews(store, [row]))[0]!;
export function credential(type: string, value: unknown): string {
  const result = text(value, 32768).replaceAll('\\n', '\n');
  if (type === 'github_app') {
    try { if (createPrivateKey(result).asymmetricKeyType !== 'rsa') throw new Error(); }
    catch { return fail(400, 'invalid_rsa_private_key'); }
  }
  return result;
}

export async function management(store: Store, user: Actor, method: string, url: URL, body: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (path === '/api/users') {
    superAdmin(user);
    if (method === 'GET') {
      // Ordered by what the table shows (#547): the placeholder username of a GitHub-only account sorts under "g" and
      // would put @zoe before every local name starting later in the alphabet.
      const rows = await store.pg.sql`SELECT id, username, role, active, password_hash FROM users`;
      const meta = await profileMetaBatch(store, rows.map(row => String(row.id)));
      const users: Array<Record<string, Json>> = rows.map(row =>
        Object.assign({}, userAccessView(store, row) as Record<string, Json>,
          { profile_meta: meta.get(String(row.id)) ?? { has_profile: false, updated_at: null } }));
      users.sort((left, right) => String(left.display_name).localeCompare(String(right.display_name), 'zh-CN')
        || String(left.username).localeCompare(String(right.username)));
      return { users };
    }
    if (method === 'POST') {
      fields(body, ['username', 'password', 'role', 'repository_ids', 'organization_ids']);
      const username = text(body.username, 100), encoded = await hashPassword(password(body.password));
      const role = body.role ?? 'project_admin';
      if (!['super_admin', 'project_admin'].includes(String(role))) fail(400, 'invalid_role');
      const id = randomId();
      // A super administrator sees every project, so grants sent with one are ignored.
      const granted = role === 'project_admin' ? await grants(store, { repository_ids: body.repository_ids ?? [], organization_ids: body.organization_ids ?? [] }) : {};
      store.checkAuthorization();
      await store.pg.transaction(async sql => {
        await createUser(sql, { id, username, passwordHash: encoded, role: String(role) });
        await saveGrants(sql, id, granted, user.id);
        await usersChanged(store); await identityChanged(store);
      });
      store.audit(user.id, 'user.created', id);
      return { user: publicUser({ ...store.directory.user(id)! }) };
    }
  }
  if (path.startsWith('/api/users/')) {
    superAdmin(user);
    const id = path.split('/')[3]!;
    if (method === 'GET' && /^\/api\/users\/[^/]+\/profile-meta$/.test(path)) {
      let target = id;
      try { target = decodeURIComponent(id); } catch { fail(404, 'user_not_found'); }
      const [row] = await store.pg.sql`SELECT u.id, up.profile_sealed, up.updated_at FROM users u
        LEFT JOIN user_profiles up ON up.user_id = u.id WHERE u.id = ${target}`;
      if (!row) return fail(404, 'user_not_found');
      return { has_profile: row.profile_sealed !== null && row.profile_sealed !== undefined,
        updated_at: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : null };
    }
    if (method === 'PATCH' && path === `/api/users/${id}`) {
      fields(body, ['active']);
      if (typeof body.active !== 'boolean') fail(400, 'invalid_active');
      store.checkAuthorization();
      await store.pg.transaction(async sql => {
        if (!body.active) await assertNotLastSuperAdmin(sql, id);
        await setUserActive(sql, id, body.active as boolean);
        if (!body.active) await clearProfileOnDisable(store, sql, id, user.id);
        await usersChanged(store);
      });
      store.auditCommitted(user.id, 'user.updated', id);
      if (!body.active) { sshAccess.reconcile(); secretAccess.reconcile(); }
      return { user: publicUser({ ...store.directory.user(id)! }) };
    }
    // Deleting a user ends its sessions, drops its repository and organization grants and personal board, and frees the login name.
    // The audit keeps its records; deleting yourself needs another active super administrator, as disabling does.
    if (method === 'DELETE' && path === `/api/users/${id}`) {
      fields(body, ['confirm']); if (body.confirm !== true) fail(400, 'confirmation_required');
      store.checkAuthorization();
      await store.pg.transaction(async sql => {
        const [row] = await sql`SELECT * FROM users WHERE id = ${id} FOR UPDATE`;
        if (!row) return fail(404, 'user_not_found');
        await assertNotLastSuperAdmin(sql, id);
        await deleteUser(sql, id);
        await sql`DELETE FROM app_manifest_states WHERE user_id = ${id}`;
        await usersChanged(store); await identityChanged(store); await store.changes.changed('external_identities');
        // The retired Kanban's fields (their options and values cascade), values and views of the user.
        await sql`DELETE FROM board_values WHERE user_id = ${id}`;
        await sql`DELETE FROM board_fields WHERE user_id = ${id}`;
        await sql`DELETE FROM board_views WHERE user_id = ${id}`;
      });
      // The user's personal agent tokens went with it (their foreign key cascades).
      store.auditCommitted(user.id, 'user.deleted', id);
      const result = { deleted: true, id, self: id === user.id };
      sshAccess.reconcile();
      secretAccess.reconcile();
      return result;
    }
  }
  if (path === '/api/project-admin-assignments') {
    superAdmin(user);
    if (method === 'GET') return { assignments: [...await store.pg.sql`SELECT user_id, repository_id FROM project_admin_assignments ORDER BY user_id, repository_id`],
      organization_assignments: [...await store.pg.sql`SELECT user_id, owner_id FROM project_admin_organizations ORDER BY user_id, owner_id`], organizations: await installedOrganizations(store) };
    if (method === 'PUT') {
      fields(body, ['user_id', 'repository_ids', 'organization_ids']);
      const id = text(body.user_id);
      if (body.repository_ids === undefined && body.organization_ids === undefined) fail(400, 'invalid_repository_ids');
      if (store.directory.user(id)?.role !== 'project_admin') fail(400, 'project_admin_not_found');
      const granted = await grants(store, body, id);
      store.checkAuthorization();
      await store.pg.transaction(async sql => { await saveGrants(sql, id, granted, user.id); await identityChanged(store); });
      store.audit(user.id, 'assignments.updated', id);
      const result = { ok: true };
      sshAccess.reconcile();
      secretAccess.reconcile();
      return result;
    }
  }
  if (path === '/api/accounts' || path.startsWith('/api/accounts/')) {
    superAdmin(user);
    if (path === '/api/accounts' && method === 'GET') return { accounts: await accountViews(store, await accountRows(store)) };
    if (path === '/api/accounts' && method === 'POST') {
      fields(body, ['name', 'type', 'app_id', 'private_key', 'token', 'webhook_secret']);
      const type = text(body.type), name = text(body.name);
      if (!['github_app', 'bot_account'].includes(type)) fail(400, 'invalid_account_type');
      const appId = type === 'github_app' ? text(body.app_id) : null;
      if (appId && !/^\d+$/.test(appId)) fail(400, 'invalid_app_id');
      if (type === 'github_app' && body.token !== undefined || type === 'bot_account' && (body.private_key !== undefined || body.app_id !== undefined)) fail(400, 'conflicting_credentials');
      const key = type === 'github_app' ? 'private_key' : 'token';
      const value = credential(type, body[key]), webhookSecret = text(body.webhook_secret, 32768), id = randomId(), endpoint = randomId();
      await createAccount(store, { id, name, type: type as AccountType, app_id: appId, credentials: store.secrets.seal({ [key]: value }, `account:${id}`),
        created_by: user.id },
        [{ id: endpoint, secret: store.secrets.seal({ value: webhookSecret }, `endpoint:${endpoint}`) }]);
      store.audit(user.id, 'account.created', id);
      return { account: await accountView(store, (await accountRow(store, id))!) };
    }
    const id = path.split('/')[3] || '', row = await accountRow(store, id);
    if (!row) return fail(404, 'account_not_found');
    if (path === `/api/accounts/${id}` && method === 'GET') return {
      account: await accountView(store, row),
      projects: await accountRegisteredProjects(store, id),
      migration_targets: await accountMigrationTargets(store, id),
    };
    if (path === `/api/accounts/${id}` && method === 'PATCH') {
      fields(body, ['name', 'private_key', 'token']);
      const key = row.type === 'github_app' ? 'private_key' : 'token', wrong = key === 'token' ? 'private_key' : 'token';
      if (body[wrong] !== undefined) fail(400, 'conflicting_credentials');
      const name = body.name === undefined ? undefined : text(body.name);
      const replaced = body[key] !== undefined && !(typeof body[key] === 'string' && !body[key].trim()) ? credential(row.type, body[key]) : undefined;
      // The other sealed fields (an OAuth client the wizard added) are merged from the value as it is when the row is locked.
      const updated = await updateAccount(store, id, current => ({ name,
        credentials: replaced === undefined ? undefined : store.secrets.seal({ ...store.secrets.open(current.credentials, `account:${id}`), [key]: replaced }, `account:${id}`) }));
      if (!updated) return fail(404, 'account_not_found');
      store.audit(user.id, 'account.updated', id);
      return { account: await accountView(store, (await accountRow(store, id))!) };
    }
    // Removes the account from this system only: GitHub keeps the App installed and every repository as it is.
    // Projects on the account must be deleted first; its webhook endpoints, installation listing and sealed credentials go with it.
    if (path === `/api/accounts/${id}` && method === 'DELETE') {
      fields(body, ['confirm']); if (body.confirm !== true) fail(400, 'confirmation_required');
      return deleteAccountRecord(store, user.id, id, 'account.deleted');
    }
    // Revoking only reports the outcome: the sealed account is empty now, and the console re-reads the account when it
    // needs the rest. No credential value, installation listing or webhook path rides along with the revocation.
    if (path === `/api/accounts/${id}/credentials/revoke` && method === 'POST') {
      fields(body, []);
      // The revoked credentials and a GitHub login that used this App end together.
      return store.pg.transaction(async () => {
        if (!await updateAccount(store, id, () => ({ credentials: store.secrets.seal({}, `account:${id}`) }))) return fail(404, 'account_not_found');
        await revokeGithubLoginForAccount(store, user.id, id);
        store.audit(user.id, 'account.credentials_revoked', id);
        return { revoked: true };
      });
    }
    if (path === `/api/accounts/${id}/endpoints` && method === 'POST') {
      fields(body, ['webhook_secret']);
      const endpoint = randomId(), secret = text(body.webhook_secret, 32768);
      await createEndpoint(store, id, { id: endpoint, secret: store.secrets.seal({ value: secret }, `endpoint:${endpoint}`) });
      store.audit(user.id, 'endpoint.created', endpoint);
      return { id: endpoint, webhook_path: `/hooks/github/${id}/${endpoint}` };
    }
    const endpoint = path.split('/')[5];
    if (endpoint && path === `/api/accounts/${id}/endpoints/${endpoint}` && method === 'PATCH') {
      fields(body, ['webhook_secret', 'revoke']);
      if (!(await store.pg.sql`SELECT 1 FROM endpoints WHERE id = ${endpoint} AND account_id = ${id}`).length) fail(404, 'endpoint_not_found');
      if (body.revoke !== undefined && body.revoke !== true) fail(400, 'invalid_revoke');
      if (body.revoke === true && body.webhook_secret) fail(400, 'conflicting_credentials');
      const value = body.revoke === true ? '' : typeof body.webhook_secret === 'string' && !body.webhook_secret.trim() ? null : text(body.webhook_secret, 32768);
      if (value !== null && !await updateEndpointSecret(store, id, endpoint, store.secrets.seal({ value }, `endpoint:${endpoint}`))) fail(404, 'endpoint_not_found');
      store.audit(user.id, 'endpoint.updated', endpoint);
      return { ok: true };
    }
  }
  if (path === '/api/repositories') {
    if (method === 'GET') {
      const roleFilterRaw = url.searchParams.get('role')?.trim() || '';
      const roleFilter = !roleFilterRaw
        ? null
        : (isProjectRoleFilter(roleFilterRaw) ? roleFilterRaw : fail(400, 'invalid_role_filter', 'role'));
      // The projects with their policy and their running and queued task counts: two reads, pipelined.
      const sql = store.pg.sql, everyone = user.role === 'super_admin' && !user.context?.tenant_id;
      const [rows, activity] = await Promise.all([
        sql`SELECT r.id,r.full_name,r.owner_id,r.account_id,p.model_id,p.review_enabled,p.development_enabled,p.capability_ceiling,p.enabled
          FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE ${pgScope(sql, user, 'r.id')} ORDER BY lower(r.full_name COLLATE "C"), r.id`.then(oldRows),
        projectActivity(sql, everyone ? undefined : user.repositories),
      ]);
      const roleMap = listActorProjectRoles(store, user.context?.principal_id ?? user.id, { actor: user.context, accountRole: user.role });
      const enriched = rows
        .filter(row => !roleFilter || matchesProjectRoleFilter(roleMap.get(String(row.id)), roleFilter))
        .map(row => {
          const roleInfo = roleMap.get(String(row.id));
          return {
            ...row,
            ...activityOf(activity, String(row.id)),
            ...(roleInfo ? {
              my_role: roleInfo.role,
              my_role_sources: roleInfo.sources,
              can_configure: roleInfo.can_configure,
              can_write_tasks: roleInfo.can_write,
            } : {}),
          };
        });
      return {
        repositories: projectListPage(enriched, url),
      };
    }
  }
  const roleBoardMatch = /^\/api\/repositories\/([^/]+)\/role-board$/.exec(path);
  if (roleBoardMatch) {
    // Read-only projection: the same project grant as every other /api/repositories/:id read, and no audit entry.
    const repoId = roleBoardMatch[1]!;
    repository(store, user, repoId);
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const canWriteTasks = (() => { try { if (user.context) authorize(user.context, 'tasks.write', { project_id: repoId }); return true; } catch { return false; } })();
    const canEdit = (() => { try { if (user.context) authorize(user.context, 'roles.edit', { project_id: repoId }); return true; } catch { return false; } })();
    return { ...((await roleBoard(store, repoId, url)) as Record<string, Json>), can_write_tasks: canWriteTasks, can_edit: canEdit };
  }
  const repoMatch = /^\/api\/repositories\/([^/]+)(\/policy)?$/.exec(path);
  if (repoMatch) {
    const id = repoMatch[1]!; repository(store, user, id);
    // The project's own concurrency is task_concurrency (null follows the default); the default and platform guardrail
    // come with it so a project administrator sees what an empty field means without reading global settings.
    const concurrency = () => ({ task_concurrency_default: defaultConcurrency(store), platform_task_concurrency: platformConcurrency(store) });
    const canConfigure = () => { try { if (user.context) authorize(user.context, 'config.write', { project_id: id }); return true; } catch { return false; } };
    if (method === 'GET') {
      const { tenant_id: _, ...repoRow } = store.directory.project(id)!;
      const configurable = canConfigure();
      const canManageSchedules = (() => { try { if (user.context) authorize(user.context, 'schedules.manage', { project_id: id }); return true; } catch { return false; } })();
      const actorWriteTier = user.context
        ? await resolveEventTriggerActorTier(store, user.context, id).catch(() => 'read' as const)
        : (user.role === 'super_admin' ? 'merge' as const : 'read' as const);
      const canRelease = (() => { try { if (user.context) authorize(user.context, 'release.manage', { project_id: id }); return true; } catch { return false; } })();
      const roleInfo = resolveActorProjectRole(store, user.context?.principal_id ?? user.id, id, { actor: user.context, accountRole: user.role });
      return { repository: repoRow, can_release: canRelease, can_configure: configurable, can_manage_schedules: canManageSchedules, actor_write_tier: actorWriteTier,
        ...(roleInfo ? { my_role: roleInfo.role, my_role_sources: roleInfo.sources, can_write_tasks: roleInfo.can_write } : {}),
        policy: (await policyView(store, await readPolicy(store, id), id))!,
        actions_failures: await actionsScanView(store, id),
        ...(user.role === 'super_admin' || configurable ? {
          account: await projectAccountSummary(store, String(repoRow.account_id)),
          available_accounts: await repositoryAccountCandidates(store, id, String(repoRow.account_id), String(repoRow.owner_id)),
        } : {}),
        // Role limits have no default on purpose: an empty map means "no per-role limit", not a number we picked.
        role_concurrency_default: null, ...concurrency() };
    }
    if (method === 'PATCH' && repoMatch[2]) {
      return updatePolicy(store,user,id,body);
    }
  }
  return undefined;
}

/** Shared policy mutation used by console and management commands. */
export async function updatePolicy(store:Store,user:Actor,id:string,body:Json):Promise<Json> {
  repository(store,user,id);
      fields(body, ['model_id', 'capability_ceiling', 'review_enabled', 'development_enabled', 'actions_failures_enabled', 'steward_enabled', 'enabled', 'base_branch',
        'review_issues','review_pull_requests','review_pr_updates','review_issue_updates','review_pr_discussion','review_language','review_learning_mode','task_concurrency','review_reserved_slots','role_concurrency','command_timeout_seconds','delivery_gates',
        'review_label','development_label','developing_label','needs_human_label','auto_merge_policy','direct_branch_writes','max_partial_prs']);
      const labels = Object.fromEntries(['review_label', 'development_label', 'developing_label', 'needs_human_label']
        .filter(key => body[key] !== undefined).map(key => [key, body[key]])) as Partial<Labels>;
      if (body.auto_merge_policy !== undefined && !isAutoMergePolicy(body.auto_merge_policy)) fail(400, 'invalid_auto_merge_policy', 'auto_merge_policy');
      if (body.direct_branch_writes !== undefined && typeof body.direct_branch_writes !== 'boolean') fail(400, 'invalid_direct_branch_writes', 'direct_branch_writes');
      if (body.max_partial_prs !== undefined && maxPartialPrsValue(body.max_partial_prs) === null) fail(400, 'invalid_max_partial_prs', 'max_partial_prs');
      const taskConcurrency = body.task_concurrency === undefined || body.task_concurrency === null ? body.task_concurrency : concurrencyValue(body.task_concurrency);
      const commandTimeout = body.command_timeout_seconds === undefined || body.command_timeout_seconds === null ? body.command_timeout_seconds
        : (Number.isSafeInteger(body.command_timeout_seconds) && (body.command_timeout_seconds as number) >= 10 && (body.command_timeout_seconds as number) <= 7200 ? body.command_timeout_seconds as number : fail(400, 'invalid_command_timeout', 'command_timeout_seconds'));
      for (const key of ['review_issues', 'review_pull_requests', 'review_pr_updates', 'review_issue_updates', 'review_pr_discussion']) if (body[key] !== undefined && typeof body[key] !== 'boolean') fail(400, 'invalid_policy');
      if (body.review_language !== undefined && (typeof body.review_language !== 'string' || !['auto', 'zh', 'en'].includes(body.review_language))) fail(400, 'invalid_review_language');
      if (body.review_learning_mode !== undefined && (typeof body.review_learning_mode !== 'string' || !['confirm', 'direct'].includes(body.review_learning_mode))) fail(400, 'invalid_review_learning_mode');
      for (const key of ['review_enabled', 'development_enabled', 'actions_failures_enabled', 'steward_enabled', 'enabled']) if (body[key] !== undefined && typeof body[key] !== 'boolean') fail(400, 'invalid_policy');
      let clampedReviewReserved: { previous: number; current: number; effective_task_concurrency: number } | undefined;
      const policy = await store.pg.transaction(async sql => {
      await lockProjectConfiguration(sql, id);
      if (await removalMark(sql, id)) return fail(409, 'repository_deleting');
      const previous = await readPolicy(store, id);
      if (!previous) return fail(404, 'repository_not_found');
      const nextTaskConcurrency = taskConcurrency === undefined ? previous.task_concurrency : taskConcurrency;
      const effectiveLimit = nextTaskConcurrency == null ? defaultConcurrency(store) : Number(nextTaskConcurrency);
      let nextReviewReserved: number | null | undefined;
      if (body.review_reserved_slots !== undefined) {
        nextReviewReserved = reviewReservedSlotsValue(body.review_reserved_slots, effectiveLimit);
      } else if (taskConcurrency !== undefined && previous.review_reserved_slots != null) {
        const prevReserved = Number(previous.review_reserved_slots);
        const maxAllowed = Math.max(0, effectiveLimit - 1);
        if (prevReserved > maxAllowed) {
          nextReviewReserved = maxAllowed;
          clampedReviewReserved = { previous: prevReserved, current: maxAllowed, effective_task_concurrency: effectiveLimit };
        }
      }
      if (Object.keys(labels).length) await checkedLabels(store, id, labels);
      const roleConfig = body.role_concurrency === undefined ? undefined : await liveRoleConfiguration(store, id);
      const roleConcurrencyLimits = roleConfig ? roleConcurrencyValue(store, id, body.role_concurrency, roleConfig) : undefined;
      // The capability ceiling (#850) is the one setting of what the bot may write; the former review and development switches
      // are still accepted and move it (see legacySwitchCeiling), never both in one request.
      if (body.capability_ceiling !== undefined && (!isCeiling(body.capability_ceiling) || body.review_enabled !== undefined || body.development_enabled !== undefined)) fail(400, 'invalid_capability_ceiling', 'capability_ceiling');
      const ceiling = body.capability_ceiling !== undefined ? body.capability_ceiling as Ceiling : legacySwitchCeiling(projectCeiling(store, id, previous), body.review_enabled, body.development_enabled);
      if(body.base_branch!==undefined&&(typeof body.base_branch!=='string'||body.base_branch.length>256||body.base_branch.includes('\0')))fail(400,'invalid_base_branch');
      const model = body.model_id === undefined ? previous.model_id : body.model_id === null ? null : text(body.model_id);
      // A super administrator choosing a deployment-shared model also makes it available to this repository.
      // The model is held until this commits: a deletion either came first (no model) or clears the saved reference after.
      const held = model ? await holdModel(sql, model) : undefined;
      const grant = !!held && user.role === 'super_admin' && held.repository_id === null;
      if (model && !grant && !(held && (held.repository_id === id || held.repository_id === null && (!Number(held.restricted)
        || (await sql`SELECT 1 FROM model_projects WHERE model_id=${model} AND repository_id=${id}`).length)))) fail(400, 'model_not_available');
        const keep = (key: string, value: string | number) => body[key] === undefined ? previous[key] : value;
        await writePolicy(store, sql, id, {
          ...(body.actions_failures_enabled === undefined ? {} : { actions_failures_enabled: Number(body.actions_failures_enabled) }),
          ...(body.steward_enabled === undefined ? {} : { steward_enabled: Number(body.steward_enabled) }),
          model_id: model, enabled: keep('enabled', Number(body.enabled)),
          review_issues: keep('review_issues', Number(body.review_issues)),
          review_pull_requests: keep('review_pull_requests', Number(body.review_pull_requests)),
          review_pr_updates: keep('review_pr_updates', Number(body.review_pr_updates)),
          review_issue_updates: keep('review_issue_updates', Number(body.review_issue_updates)),
          review_pr_discussion: keep('review_pr_discussion', Number(body.review_pr_discussion)),
          review_language: keep('review_language', String(body.review_language)),
          review_learning_mode: keep('review_learning_mode', String(body.review_learning_mode)),
          base_branch: keep('base_branch', String(body.base_branch)),
          ...(body.auto_merge_policy !== undefined ? { auto_merge_policy: String(body.auto_merge_policy) } : {}),
          ...(body.direct_branch_writes !== undefined ? { direct_branch_writes: Number(body.direct_branch_writes) } : {}),
          ...(body.max_partial_prs !== undefined ? { max_partial_prs: Number(body.max_partial_prs) } : {}),
          ...(taskConcurrency === undefined ? {} : { task_concurrency: taskConcurrency as number | null }),
          ...(nextReviewReserved === undefined ? {} : { review_reserved_slots: nextReviewReserved }),
          ...(commandTimeout === undefined ? {} : { command_timeout_seconds: commandTimeout }),
          ...(roleConcurrencyLimits === undefined ? {} : { role_concurrency: JSON.stringify({ ...roleConcurrency(store, id, previous, roleConfig!), ...roleConcurrencyLimits }) }),
        });
        if (body.actions_failures_enabled && !previous.actions_failures_enabled) await activateActions(store, id);
        // Enabling a project rescans its scheduled workflows from now on; the guard's state commits with the policy.
        if (body.enabled === true && !previous.enabled) await requestScheduleGuardScan(store, id, Date.now(), true);
        await setCeiling(store, id, ceiling, user.id);
        if (body.delivery_gates !== undefined) await setDeliveryGates(store, id, body.delivery_gates, user.id);
        await syncEventFilters(store, id, body);
        const refreshedPolicy = await readPolicy(store, id);
        if (refreshedPolicy) {
          await syncPolicySwitchesToBuiltinRules(store, sql, id, refreshedPolicy, Date.now(), Object.keys(body));
        }
        if (grant) await grantPolicyModel(store, id, String(model));
        // The labels live in PostgreSQL (project_labels) and commit with the policy.
        if (Object.keys(labels).length) await saveLabels(store, id, labels);
        await store.pg.afterCommit(() => {
          if (body.auto_merge_policy !== undefined && body.auto_merge_policy !== autoMergePolicy(store, id, previous))
            store.audit(user.id, 'policy.auto_merge', `${autoMergePolicy(store, id, previous)} -> ${body.auto_merge_policy}`, id);
          if (body.direct_branch_writes !== undefined && body.direct_branch_writes !== directBranchWrites(store, id, previous))
            store.audit(user.id, 'policy.direct_branch_writes', `${directBranchWrites(store, id, previous)} -> ${body.direct_branch_writes}`, id);
          if (body.max_partial_prs !== undefined && Number(body.max_partial_prs) !== Number(previous.max_partial_prs ?? 3))
            store.audit(user.id, 'policy.max_partial_prs', `${previous.max_partial_prs ?? 3} -> ${body.max_partial_prs}`, id);
          if (body.review_learning_mode !== undefined && body.review_learning_mode !== (previous.review_learning_mode || 'confirm'))
            store.audit(user.id, 'policy.review_learning_mode', `${previous.review_learning_mode || 'confirm'} -> ${body.review_learning_mode}`, id);
          if (clampedReviewReserved)
            store.audit(user.id, 'policy.review_reserved_slots', `${clampedReviewReserved.previous} -> ${clampedReviewReserved.current} (clamped)`, id);
          else if (nextReviewReserved !== undefined && nextReviewReserved !== (previous.review_reserved_slots == null ? null : Number(previous.review_reserved_slots)))
            store.audit(user.id, 'policy.review_reserved_slots', `${previous.review_reserved_slots ?? 'null'} -> ${nextReviewReserved ?? 'null'}`, id);
          store.audit(user.id, 'policy.updated', id, id);
        });
        return await readPolicy(store, id);
      });
      return {
        policy: (await policyView(store, policy, id))!,
        execution_available: true,
        role_concurrency_default: null,
        task_concurrency_default: defaultConcurrency(store),
        platform_task_concurrency: platformConcurrency(store),
        ...(clampedReviewReserved ? { review_reserved_slots_clamped: clampedReviewReserved } : {}),
      };
}
