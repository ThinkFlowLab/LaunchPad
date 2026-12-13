import { installationSyncs } from '../installations/mirror.js';
import { grantPolicyModel, lockProjectConfiguration, patchPolicy, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import { holdModel } from '../models/repo.js';
import { InstallationArchive, type InstallationIdentity } from '../installations/archive.js';
import { PERMISSIONS_FRESH_MS, permissionGap, type InstallationSync } from '../installations/sync.js';
import { activityOf, projectActivity } from './project-activity.js';
import { oldShape } from '../db/old-sql.js';
import { oldRows } from '../tasks/repo/shape.js';
import { readRepository } from '../tasks/repo/reads.js';
import { projectListPage } from './project-list.js';
import { type Store, type Row } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { type Actor, superAdmin } from './auth.js';
import { boardStatuses, independentBoardOrigin, setRepositoryBoardVisibility } from '../public-board/state.js';
import { fail, fields, text, type Json } from '../core/security.js';
import { missingEvents } from '../github/client.js';
import { rateLimitView } from '../github/rate-limits.js';
import { accessGaps } from './access.js';
import { installationSnapshot, installationRef, executionDenials, installationRepositories, queueOwnerSync } from '../installations/archive.js';
import { pendingRepositories } from '../identity/github-status.js';
import { markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { requestedCeiling, trustCeiling, trustedOrganization, trustOrganization } from './trusted-organizations.js';
import { adoptOnboardingUsage, onboardingConversations } from '../management/storage.js';
import { covers, projectCeiling, setCeiling } from '../projects/ceiling.js';
import { activateActions } from '../actions/storage.js';
import { registerRepository, removalMark } from '../projects/registry.js';
import { accountHasCredentials, allRepositoryAccountCandidates } from './account-switch.js';
import { accountMatchesOwner } from './account-scope.js';
import { githubConnectionsView } from './github-connections.js';
import { accountAppPermissionsUrl } from './github-links.js';
import { accountActorSummaries } from '../github/mentions.js';

export { InstallationSync, PERMISSIONS_FRESH_MS, permissionGap, recordInstallationEvent, type Access, type PermissionGap } from '../installations/sync.js';

// Listing, starting and disabling need only the database; a full sync needs the configured GitHub client.
export async function installationApi(store: Store, sync: InstallationSync | undefined, user: Actor, method: string, url: URL, input: Json, identity?: InstallationIdentity): Promise<Json | undefined> {
  const path = url.pathname, check = /^\/api\/accounts\/([^/]+)\/permissions$/.exec(path);
  if (check && method === 'GET') { superAdmin(user); if (!sync) return fail(503, 'sync_not_configured'); return sync.permissions(check[1]!); }
  // Unified super-admin GitHub connections topology (Bot/App -> Organization/Installation -> Repository).
  if (path === '/api/github/connections' && method === 'GET') { superAdmin(user); return githubConnectionsView(store); }
  const accountSync = /^\/api\/accounts\/([^/]+)\/sync$/.exec(path);
  if (accountSync && method === 'POST') {
    superAdmin(user);
    fields(input, []);
    if (!sync) return fail(503, 'sync_not_configured');
    const accountId = accountSync[1]!;
    if (!(await store.pg.sql`SELECT 1 FROM accounts WHERE id=${accountId}`).length) return fail(404, 'account_not_found');
    try {
      const result = await sync.sync(accountId);
      return { result, ...await githubConnectionsView(store) };
    } catch (error) {
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'sync_failed');
    }
  }
  // GitHub's request windows per App, installation (organization) and bot account, as last reported; probe reads them now.
  if (path === '/api/github/rate-limits' && method === 'GET') { superAdmin(user); return rateLimitView(store); }
  const probe = /^\/api\/accounts\/([^/]+)\/rate-limits\/probe$/.exec(path);
  if (probe && method === 'POST') { superAdmin(user); fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); return sync.probe(probe[1]!); }
  if (!path.startsWith('/api/installations')) return undefined;
  const start = /^\/api\/installations\/([1-9]\d*)\/activate$/.exec(path);
  if (start && method === 'POST' && user.role !== 'super_admin') return selfStart(store, user, start[1]!, input);
  if (user.role !== 'super_admin' && identity && user.context) {
    const match = /^\/api\/installations\/archive\/([^/]+)\/([1-9]\d*)\/([1-9]\d*)(?:\/(repositories|sync))?$/.exec(path);
    if (!match) return fail(403, 'installation_forbidden');
    const archive = new InstallationArchive(store, identity), ref = { github_host: match[1]!, app_id: match[2]!, installation_id: match[3]! };
    // The server passes a session reference through a scoped adapter, never from request parameters.
    const sessionRef = user.context.request_id;
    if (method === 'GET') return match[4] === 'repositories' ? archive.listInstallationRepositories(sessionRef, ref) : { installation: await archive.getInstallationSnapshot(sessionRef, ref) };
    if (method === 'POST' && match[4] === 'sync') { fields(input, []); return archive.requestInstallationSync(sessionRef, ref); }
    return fail(404, 'not_found');
  }
  superAdmin(user);
  if (path === '/api/installations/archive' && method === 'GET') return { contract_version: 1,
    installations: await Promise.all((await store.pg.sql`SELECT ref FROM github_installations ORDER BY ref`).map(row => installationSnapshot(store, String(row.ref)))) };
  const archive = /^\/api\/installations\/archive\/([^/]+)\/([1-9]\d*)\/([1-9]\d*)(?:\/(repositories|events|sync))?$/.exec(path);
  if (archive) {
    const ref = installationRef({ github_host: archive[1]!, app_id: archive[2]!, installation_id: archive[3]! });
    const snapshot = await installationSnapshot(store, ref); if (!snapshot) return fail(404, 'installation_not_found');
    if (!archive[4] && method === 'GET') return { installation: snapshot };
    if (archive[4] === 'repositories' && method === 'GET') return { contract_version: 1, repositories: await installationRepositories(store, ref) };
    if (archive[4] === 'events' && method === 'GET') return { contract_version: 1,
      events: (await store.pg.sql`SELECT id, delivery_id, event, action, signature_verified, received_at, payload_hash, sender, requester, evidence_type, result, revision
        FROM installation_events WHERE installation_ref = ${ref} ORDER BY received_at DESC, id DESC LIMIT 100`)
        .map(row => ({ ...row, received_at: (row.received_at as Date).toISOString() })) };
    if (archive[4] === 'sync' && method === 'POST') { fields(input, []); return queueOwnerSync(store, { github_host: archive[1]!, app_id: archive[2]!, installation_id: archive[3]! }); }
    return fail(404, 'not_found');
  }
  if (path === '/api/installations' && method === 'GET') return { ...await list(store, url), syncs: await installationSyncs(store.pg.sql) };
  const board = /^\/api\/installations\/([1-9]\d*)\/board$/.exec(path);
  if (board && method === 'PATCH') {
    fields(input, ['enabled']);
    if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_board_enabled');
    return { board: await setRepositoryBoardVisibility(store, board[1]!, input.enabled, user.id) };
  }
  if (path === '/api/installations/hidden' && method === 'GET') return hiddenList(store, url);
  if (path === '/api/installations/sync' && method === 'POST') { fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); const results = await sync.syncAll(); return { results, ...await list(store), syncs: await installationSyncs(store.pg.sql) }; }
  // The list asks for this when it opens with stale grants and swaps only the permission badges with the answer.
  if (path === '/api/installations/permissions/check' && method === 'POST') {
    fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); const errors = await sync.refreshPermissions();
    // Whole rows: a swapped badge also needs the name, owner and feature switches it explains.
    return { errors, repositories: (await list(store)).repositories };
  }
  // Hiding only removes a row from the console list; it never touches GitHub, projects or policies. Restore is the only way back.
  const hide = /^\/api\/installations\/([1-9]\d*)$/.exec(path);
  if (hide && method === 'DELETE') return await setHidden(store, user, hide[1]!, input, true);
  const restore = /^\/api\/installations\/([1-9]\d*)\/restore$/.exec(path);
  if (restore && method === 'POST') return await setHidden(store, user, restore[1]!, input, false);
  const match = /^\/api\/installations\/([1-9]\d*)\/(activate|disable)$/.exec(path);
  if (!match || method !== 'POST') return fail(404, 'not_found');
  return match[2] === 'activate' ? await activate(store, user, match[1]!, input) : await disable(store, user, match[1]!, input);
}
// A damaged events column (an old migration, a hand edit, a truncated write) must not take the whole list down: that
// row's subscription reads as unknown and `events_unreadable` names it, while every other row keeps its own answer.
function readEvents(value: string | null): { missing: string[] | null; unreadable: boolean } {
  if (!value) return { missing: null, unreadable: false };
  // Parsing alone is not enough: a value that is not the array of subscribed events is as unknown as invalid JSON, so
  // this row and its `access_gaps` (which already treats it as unknown) cannot disagree about the same column.
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? { missing: missingEvents(parsed), unreadable: false } : { missing: null, unreadable: true }; } catch { return { missing: null, unreadable: true }; }
}
// One row per repository: what GitHub shows as installed, merged with registration, policy and environment. `only`
// limits it to one repository (the answer to a start or a stop). Read in one snapshot: the projects, accounts, listings
// and trusts, the task counts, the candidate accounts and the listings' execution denials, pipelined.
async function list(store: Store, url?: URL, only?: string): Promise<{ repositories: Json[] }> {
  const ids = only === undefined ? undefined : [only];
  const read = await store.pg.transaction(async sql => {
    const one = (column: string) => ids ? sql`AND ${sql(column)} = ANY(${ids}::text[])` : sql``;
    return Promise.all([
      sql`SELECT r.id,r.full_name,r.owner_id,r.account_id,p.enabled,p.review_enabled,p.development_enabled,p.capability_ceiling,p.actions_failures_enabled,p.model_id,
          e.state AS environment_state FROM repositories r JOIN policies p ON p.repository_id=r.id LEFT JOIN project_environments e ON e.repository_id=r.id
        WHERE true ${one('r.id')}`.then(oldRows),
      sql`SELECT id,name,type,app_id,credentials,scope_owner_id FROM accounts`,
      // The listings shown (not hidden), as the old copy ordered them: installed first.
      sql`SELECT i.account_id, i.repository_id, i.installation_id, i.full_name, i.owner_id, i.owner_login, i.private, i.installed, i.synced_at,
          i.permissions, i.events, i.permissions_at, a.name AS account_name, a.type AS account_type, a.scope_owner_id AS account_scope_owner_id
        FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
        WHERE NOT EXISTS (SELECT 1 FROM repository_visibility v WHERE v.repository_id=i.repository_id)
          AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id) ${one('i.repository_id')}
        ORDER BY i.installed DESC, i.account_id COLLATE "C", i.repository_id COLLATE "C"`.then(oldShape),
      sql`SELECT owner_id FROM trusted_organizations`,
      projectActivity(sql, ids),
      sql`SELECT account_id,installation_id,github_host,target_type,target_login FROM github_installations`,
    ]);
  }, { isolation: 'repeatable read', readOnly: true });
  const [registeredRows, accountList, listings, trustedRows, activity, targetRows] = read as [Row[], Row[], Row[], Row[], Awaited<ReturnType<typeof projectActivity>>, Row[]];
  const installationTargets = new Map<string, Row>(targetRows.map(row => [`${row.account_id}/${row.installation_id}`, row]));
  const registered = new Map(registeredRows.map(r => [String(r.id), r]));
  const accountsById = new Map(accountList.map(a => [String(a.id), a as Row]));
  const trusted = new Set(trustedRows.map(row => String(row.owner_id)));
  const registeredAccountByRepo = new Map([...registered.entries()].map(([id, row]) => [id, String(row.account_id)]));
  const [candidatesByRepo, denied] = await Promise.all([
    allRepositoryAccountCandidates(store, registeredAccountByRepo, ids),
    executionDenials(store, listings.filter(row => Number(row.installed)).map(row => ({ account_id: String(row.account_id), repository_id: String(row.repository_id) }))),
  ]);
  const ready = (row: Row, repoId: string) => Boolean(row.installed) && !denied.has(`${row.account_id}\n${repoId}`)
    && accountHasCredentials(store, accountsById.get(String(row.account_id)) ?? { id: row.account_id, type: row.account_type, credentials: '{}' });
  const scope = new Map<string, Row>();
  const ownerScope = new Map<string, Row>();
  for (const row of listings) {
    const repoId = String(row.repository_id), owner = registered.get(repoId)?.account_id;
    if (owner && String(row.account_id) === String(owner)) ownerScope.set(repoId, row);
    const current = scope.get(repoId);
    const rowReady = ready(row, repoId), currentReady = current ? ready(current, repoId) : false;
    if (!current || !current.installed && row.installed || row.account_id === owner && row.installed >= current.installed
      || !owner && row.installed === current.installed && rowReady && !currentReady) scope.set(repoId, row);
  }
  const listedIds = [...new Set([...scope.keys(), ...registered.keys()])], now = Date.now();
  const boardOrigin = Boolean(independentBoardOrigin(store));
  // The board states of the listed repositories, in one read.
  const publications = await boardStatuses(store, listedIds);
  // The bound accounts' App permission links, resolved once per account rather than once per repository row.
  const bound = [...new Set(listedIds.map(id => String(registered.get(id)?.account_id || scope.get(id)?.account_id || '')))]
    .map(id => accountsById.get(id)).filter((row): row is Row => !!row);
  const actors = await accountActorSummaries(store, bound);
  const permissionUrls = new Map(await Promise.all(bound.map(async row => [String(row.id), await accountAppPermissionsUrl(store, row, actors.get(String(row.id)))] as const)));
  const repositories = listedIds.map(id => {
    const reg = registered.get(id), fallbackSeen = scope.get(id);
    // Registered projects reflect their own bound account's installation row when present, while still exposing
    // every covering account in `available_accounts` for lossless switching.
    const seen = reg ? ownerScope.get(id) : fallbackSeen;
    const listed = !!seen?.installed, publication = publications.get(id)!;
    const accountId = String(reg?.account_id || seen?.account_id || fallbackSeen!.account_id);
    const boundAccount = accountsById.get(accountId);
    const installationTarget = seen?.installation_id ? installationTargets.get(`${accountId}/${seen.installation_id}`) : undefined;
    const appPermissionsUrl = permissionUrls.get(accountId) ?? '';
    // Only a repository the account still lists can be short of permissions; one that left the installation has its own badge.
    const events = listed && seen!.account_type === 'github_app' ? readEvents(seen!.events) : { missing: [] as string[], unreadable: false };
    const permissions = { permission_missing: listed ? permissionGap(seen!.account_type, seen!.permissions) : null, events_missing: listed ? events.missing : null,
      access_gaps: listed ? accessGaps(seen!.account_type, seen!.permissions, seen!.events) : null,
      permissions_checked_at: listed ? seen!.permissions_at || null : null,
      permissions_stale: listed && (!seen!.permissions_at || events.missing === null || now - Date.parse(seen!.permissions_at) > PERMISSIONS_FRESH_MS) };
    return { id, full_name: reg?.full_name || seen?.full_name || fallbackSeen!.full_name, owner_id: reg?.owner_id || seen?.owner_id || fallbackSeen!.owner_id,
      owner_login: seen?.owner_login || fallbackSeen?.owner_login || '', private: !!(seen ?? fallbackSeen)?.private,
      account_id: accountId, account_name: boundAccount?.name || seen?.account_name || null, installation_id: seen?.installation_id || null,
      app_permissions_url: appPermissionsUrl || null, github_host: String(installationTarget?.github_host || 'github.com'),
      installation_target_type: installationTarget?.target_type ? String(installationTarget.target_type) : null,
      installation_target_login: installationTarget?.target_login ? String(installationTarget.target_login) : null,
      installed: seen ? !!seen.installed : null, synced_at: seen?.synced_at || null, registered: !!reg, enabled: !!reg?.enabled,
      review_enabled: !!reg?.review_enabled, development_enabled: !!reg?.development_enabled, capability_ceiling: reg ? projectCeiling(store, String(reg.id), reg) : null, actions_failures_enabled: !!reg?.actions_failures_enabled, model_id: reg?.model_id || null, environment_state: reg?.environment_state || null,
      running_tasks: reg ? activityOf(activity, id).running_tasks : 0, queued_tasks: reg ? activityOf(activity, id).queued_tasks : 0, ...permissions,
      events_unreadable: events.unreadable,
      available_accounts: candidatesByRepo.get(id) ?? [],
      board_enabled: publication.enabled, board_state: publication.state, board_url: publication.url,
      board_origin_configured: boardOrigin,
      // Whether the owner is trusted (#848): its repository administrators start repositories like this one themselves.
      organization_trusted: trusted.has(String(reg?.owner_id || seen?.owner_id || fallbackSeen!.owner_id)) };
  }).sort((a, b) => Number(b.registered) - Number(a.registered) || a.full_name.localeCompare(b.full_name));
  const query = url?.searchParams.get('q')?.trim().toLowerCase();
  const matching = query ? repositories.filter(row => [row.owner_login, row.full_name].some(name => name.toLowerCase().includes(query))) : repositories;
  return { repositories: url ? projectListPage(matching, url) : matching };
}
// Rows removed from the list. They keep their installation row, so sync neither recreates nor unhides them.
async function hiddenList(store: Store, url: URL): Promise<Json> {
  const rows = oldShape(await store.pg.sql`SELECT i.repository_id, i.full_name, i.owner_id, i.owner_login, i.private, i.account_id, i.installation_id,
      i.installed, i.synced_at, a.name AS account_name
    FROM installed_repositories i JOIN accounts a ON a.id=i.account_id JOIN repository_visibility v ON v.repository_id=i.repository_id
    ORDER BY i.full_name COLLATE "C", i.account_id COLLATE "C"`);
  const directory = store.directory, seen = new Set<string>(), repositories = rows.filter(row => {
    if (seen.has(String(row.repository_id))) return false; seen.add(String(row.repository_id)); return true;
  }).map(row => ({ id: String(row.repository_id), full_name: String(row.full_name), owner_id: String(row.owner_id), owner_login: String(row.owner_login || ''),
    private: !!row.private, account_id: String(row.account_id), account_name: row.account_name || null, installation_id: row.installation_id || null,
    installed: !!row.installed, synced_at: row.synced_at || null, registered: !!directory.project(String(row.repository_id)), hidden: true }));
  return { repositories: projectListPage(repositories, url) };
}
// Hiding is a console-only flag on the repository; it never asks GitHub and touches nothing but its visibility.
async function setHidden(store: Store, user: Actor, id: string, input: Json, hidden: boolean): Promise<Json> {
  fields(input, []);
  await store.pg.transaction(async sql => {
    if (!(await sql`SELECT 1 FROM installed_repositories WHERE repository_id = ${id} LIMIT 1`).length) return fail(404, 'repository_not_installed');
    if (hidden) await sql`INSERT INTO repository_visibility (repository_id, hidden_by) VALUES (${id}, ${user.id}) ON CONFLICT (repository_id) DO NOTHING`;
    else await sql`DELETE FROM repository_visibility WHERE repository_id = ${id}`;
    await store.changes.changed('installed_repositories');
  });
  store.audit(user.id, hidden ? 'repository.hidden' : 'repository.restored', id, id);
  return { hidden };
}
/**
 * A project administrator starts a never-started repository themselves (#848): GitHub makes them its administrator (an
 * active derived grant), and a super administrator trusts its owner. They choose nothing: the organization's defaults pick
 * the model and the capability ceiling (#850), resources follow the global defaults, and machine configuration stays
 * with super administrators. Starting again a project that was disabled stays with super administrators.
 */
async function selfStart(store: Store, user: Actor, id: string, input: Json): Promise<Json> {
  fields(input, ['account_id']);
  if (!user.context || store.directory.project(id)) return fail(403, 'installation_forbidden');
  if (!(await pendingRepositories(store, user.context.principal_id, user.context.tenant_id, false)).some(repo => repo.id === id)) {
    return fail(403, 'repository_admin_required');
  }
  const sql = store.pg.sql;
  const owner = (await sql`SELECT i.owner_id FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
     WHERE i.repository_id=${id} AND i.installed AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id) LIMIT 1`)[0]?.owner_id as string | undefined;
  const trusted = owner ? await trustedOrganization(store, owner) : undefined;
  if (!owner || !trusted) return fail(403, 'organization_not_trusted');
  const chosenAccountId = input.account_id !== undefined ? text(input.account_id) : undefined;
  if (chosenAccountId) {
    const [targetAccount] = await sql`SELECT id,scope_owner_id FROM accounts WHERE id=${chosenAccountId}`;
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountMatchesOwner(targetAccount, String(owner))) return fail(403, 'account_scope_mismatch');
  }
  // A default model deleted or no longer shared since it was chosen is skipped; the project then waits for a model.
  const model = trusted.model_id && (await sql`SELECT 1 FROM models WHERE id=${String(trusted.model_id)} AND repository_id IS NULL`).length ? trusted.model_id : null;
  return activate(
    store,
    user,
    id,
    { ...(chosenAccountId ? { account_id: chosenAccountId } : {}), model_id: model, capability_ceiling: trustCeiling(trusted) },
    // In the start's transaction: the trust is held until it commits, so an untrust or a change of defaults waits for it.
    async tx => {
      const [now] = oldShape(await tx`SELECT updated_at FROM trusted_organizations WHERE owner_id=${owner} FOR SHARE`);
      if (now?.updated_at !== trusted.updated_at) fail(409, 'organization_trust_changed');
    },
  );
}
/**
 * `trust_organization` (super administrators, #848): trust the repository's owner as this start does, with the shared model
 * chosen here (if it is one) and this start's capability ceiling as the organization's defaults. `check` runs inside the
 * start's transaction, for a decision made before it.
 *
 * The ceiling (#850) is chosen at the start: `capability_ceiling`, or the former `development_enabled` (on: develop, off:
 * comment). Without a choice a first start reviews (comment), and starting a project again keeps its level, at least comment.
 */
async function activate(store: Store, user: Actor, id: string, input: Json, check: (sql: TransactionSql) => Promise<void> = async () => {}): Promise<Json> {
  fields(input, ['account_id', 'model_id', 'capability_ceiling', 'development_enabled', 'trust_organization']);
  const chosenCeiling = requestedCeiling(input);
  if (input.trust_organization !== undefined && typeof input.trust_organization !== 'boolean') fail(400, 'invalid_field', 'trust_organization');
  const sql = store.pg.sql;
  const registered = await readRepository(store, id);
  const candidates = oldShape(await sql`SELECT i.account_id, i.repository_id, i.installation_id, i.full_name, i.owner_id, i.owner_login, i.private,
      i.installed, i.synced_at FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
    WHERE i.repository_id=${id} AND i.installed AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id)
    ORDER BY i.account_id COLLATE "C"`) as Row[];
  // The candidates' accounts and which of them may run here, in two reads.
  const [accounts, denied] = await Promise.all([
    candidates.length ? sql`SELECT id,type,credentials,scope_owner_id FROM accounts WHERE id = ANY(${candidates.map(c => String(c.account_id))}::text[])` : [],
    executionDenials(store, candidates.map(c => ({ account_id: String(c.account_id), repository_id: id }))),
  ]);
  const accountOf = (accountId: unknown) => accounts.find(a => a.id === String(accountId)) as Row | undefined;
  if (!registered && input.account_id) {
    const requestedAccountId = text(input.account_id);
    const [requestedAccount] = await sql`SELECT id,type,credentials,scope_owner_id FROM accounts WHERE id=${requestedAccountId}`;
    const knownOwnerId = candidates[0]?.owner_id
      ?? (await sql`SELECT owner_id FROM installed_repositories WHERE repository_id=${id} LIMIT 1`)[0]?.owner_id;
    if (requestedAccount && knownOwnerId && !accountMatchesOwner(requestedAccount, String(knownOwnerId))) {
      return fail(403, 'account_scope_mismatch');
    }
  }
  const chosen = input.account_id
    ? candidates.find(c => c.account_id === text(input.account_id))
    : candidates.find(c => {
        const acct = accountOf(c.account_id);
        return acct && accountHasCredentials(store, acct) && !denied.has(`${c.account_id}\n${id}`);
      }) ?? candidates[0];
  const effectiveAccountId = registered ? String(registered.account_id) : chosen ? String(chosen.account_id) : null;
  const effectiveDenied = async () => !!effectiveAccountId && (await executionDenials(store, [{ account_id: effectiveAccountId, repository_id: id }])).size > 0;
  if (await effectiveDenied()) return fail(409, 'installation_not_ready');
  if (!registered && !chosen) return fail(404, 'repository_not_installed');
  if (!registered && input.account_id) {
    const chosenAccount = accountOf(chosen!.account_id);
    if (!chosenAccount || !accountHasCredentials(store, chosenAccount)) return fail(409, 'github_credentials_missing');
    if (!accountMatchesOwner(chosenAccount, String(chosen!.owner_id))) return fail(403, 'account_scope_mismatch');
  }
  const model = input.model_id === undefined || input.model_id === null || input.model_id === '' ? null : text(input.model_id);
  const [modelRow] = model ? await sql`SELECT id, repository_id FROM models WHERE id=${model} AND (repository_id IS NULL OR repository_id=${id})` : [];
  if (model && !modelRow) fail(400, 'model_not_available');
  let trust: { owner: string; model_id: string | null; capability_ceiling: string } | undefined;
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, id);
    const removing = await removalMark(sql, id);
    if (removing) return fail(409, 'repository_deleting');
    // A concurrent first activation can win before this lock or at the unique constraint. Report both alike.
    if (!registered && removing !== undefined) return fail(409, 'repository_exists');
    if (registered && removing === undefined) return fail(409, 'repository_changed');
    await check(sql);
    if (!registered) {
      await registerRepository(store, { id, full_name: String(chosen!.full_name), owner_id: String(chosen!.owner_id), account_id: String(chosen!.account_id) });
      await sql`INSERT INTO policies(repository_id) VALUES(${id})`;
    }
    const policy = await readPolicy(store, id);
    if (!policy) return fail(409, 'repository_not_registered');
    if (await effectiveDenied()) return fail(409, 'installation_not_ready');
    if (model && !await holdModel(sql, model)) return fail(400, 'model_not_available');
    await writePolicy(store, sql, id, { enabled: 1, model_id: model ?? policy.model_id });
    const level = projectCeiling(store, id, policy), ceiling = chosenCeiling ?? (covers(level, 'comment') ? level : 'issue');
    await setCeiling(store, id, ceiling, user.id);
    // New App projects with Issue rights begin with Actions failure handling enabled.
    if (!registered && covers(ceiling, 'issue') && (await sql`SELECT type FROM accounts WHERE id=${String(chosen!.account_id)}`)[0]?.type === 'github_app') {
      await writePolicy(store, sql, id, { actions_failures_enabled: 1 });
      await activateActions(store, id);
    }
    if (modelRow && modelRow.repository_id === null) await grantPolicyModel(store, id, String(model));
    // The onboarding usage so far is billed to the project in the same transaction (the ledger is in PostgreSQL too).
    if (!registered) await adoptOnboardingUsage(store, id, await onboardingConversations(store, id));
    await store.pg.afterCommit(() => {
      store.audit(user.id, registered ? 'repository.enabled' : 'repository.activated', id, id);
    });
    if (input.trust_organization === true) trust = { owner: String((chosen || registered)!.owner_id), model_id: modelRow?.repository_id === null ? model : null, capability_ceiling: ceiling };
  });
  if (!registered) await markRepositoryMemberCacheDirty(store, id);

  // The trust is kept in PostgreSQL and follows the start: should it fail, the project has started and trusting again is
  // all that is left to do.
  if (trust) await trustOrganization(store, user.id, trust.owner, trust);
  return { repository: (await list(store, undefined, id)).repositories.find(r => r.id === id)! };
}
async function disable(store: Store, user: Actor, id: string, input: Json): Promise<Json> {
  fields(input, []);
  if (!store.directory.project(id)) return fail(404, 'repository_not_registered');
  await patchPolicy(store, id, { enabled: 0 });
  store.audit(user.id, 'repository.disabled', id, id);
  return { repository: (await list(store, undefined, id)).repositories.find(r => r.id === id)! };
}
