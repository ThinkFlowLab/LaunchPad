import { installationSyncs } from '../installations/mirror.js';
import { type Store, type Row } from '../storage/database.js';
import { type Json } from '../core/security.js';
import { accountViews } from './management.js';
import { oldShape } from '../db/old-sql.js';
import { PERMISSIONS_FRESH_MS } from '../installations/sync.js';
import { accessGaps } from './access.js';
import { installationContractVersion } from '../installations/archive.js';

interface RegisteredRepoInfo {
  id: string;
  full_name: string;
  owner_id: string;
  account_id: string;
  enabled: boolean;
}

interface ConnectionRepoBuilder {
  repository_id: string;
  full_name: string;
  owner_id: string | null;
  owner_login: string | null;
  private: boolean;
  present: boolean;
  hidden: boolean;
  last_success_at: string | null;
}

interface ConnectionOrgBuilder {
  key: string;
  kind: 'installation' | 'owner';
  has_archive: boolean;
  installation_id: string | null;
  installation_ref: string | null;
  github_host: string;
  app_id: string | null;
  target_id: string | null;
  target_login: string | null;
  target_type: string | null;
  status: string;
  completeness: string | null;
  repository_selection: string | null;
  execution_blocked: boolean;
  last_success_at: string | null;
  error: string | null;
  permissions: Record<string, string>;
  events: string[];
  projection_version: number | null;
  scope_version: number | null;
  permissions_version: number | null;
  evidence: Json | null;
  raw_permissions: string | null;
  raw_events: string | null;
  permissions_at: string | null;
  repos: Map<string, ConnectionRepoBuilder>;
}

function safeJsonObject(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function safeJsonStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function safeJsonValue(value: unknown): Json | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return JSON.parse(value) as Json;
  } catch {
    return null;
  }
}

function ownerFromFullName(fullName: string): string {
  const slash = fullName.indexOf('/');
  return slash > 0 ? fullName.slice(0, slash) : '';
}

function orgStatusOrder(status: string): number {
  if (status === 'active' || status === 'token_access') return 0;
  if (status === 'pending_sync') return 1;
  if (status === 'suspended') return 2;
  return 3;
}

function finalizeOrg(
  org: ConnectionOrgBuilder,
  accountId: string | null,
  accountType: string,
  now: number,
  trustedOwners: Set<string>,
  registeredById: Map<string, RegisteredRepoInfo>,
  accountNameById: Map<string, string>,
): Json {
  const repos = [...org.repos.values()].map(repo => {
    const reg = registeredById.get(repo.repository_id) ?? null;
    const boundAccountId = reg ? reg.account_id : null;
    const boundHere = Boolean(reg && accountId && boundAccountId === accountId);
    return {
      repository_id: repo.repository_id,
      full_name: reg?.full_name || repo.full_name,
      owner_id: repo.owner_id || reg?.owner_id || null,
      owner_login: repo.owner_login || ownerFromFullName(reg?.full_name || repo.full_name) || null,
      private: repo.private,
      present: repo.present,
      hidden: repo.hidden,
      last_success_at: repo.last_success_at,
      registered: Boolean(reg),
      enabled: Boolean(reg?.enabled),
      bound_account_id: boundAccountId,
      bound_account_name: boundAccountId ? (accountNameById.get(boundAccountId) ?? null) : null,
      bound_here: boundHere,
    };
  }).sort((a, b) =>
    Number(b.present) - Number(a.present)
    || Number(b.enabled) - Number(a.enabled)
    || Number(b.registered) - Number(a.registered)
    || a.full_name.localeCompare(b.full_name),
  );

  // Use installed_repositories' recorded permission snapshot when present, falling back to the archive snapshot
  // (including zero-repository installations whose permissions were read during authoritative sync).
  const hasArchivePermissions = Object.keys(org.permissions).length > 0;
  const effectiveRawPermissions = org.raw_permissions ?? (hasArchivePermissions ? JSON.stringify(org.permissions) : null);
  const effectiveRawEvents = org.raw_events ?? ((hasArchivePermissions || org.events.length > 0) ? JSON.stringify(org.events) : null);
  const effectivePermissionsAt = org.permissions_at ?? (hasArchivePermissions ? org.last_success_at : null);

  const gaps = accountType === 'github_app'
    ? accessGaps('github_app', effectiveRawPermissions, effectiveRawEvents)
    : accessGaps('bot_account', effectiveRawPermissions, null);

  let parsedEvents: unknown = null;
  if (effectiveRawEvents) {
    try { parsedEvents = JSON.parse(effectiveRawEvents); } catch { parsedEvents = null; }
  }
  const permissionsStale = accountType === 'github_app'
    ? (!effectivePermissionsAt || parsedEvents === null || now - Date.parse(effectivePermissionsAt) > PERMISSIONS_FRESH_MS)
    : (!effectivePermissionsAt || now - Date.parse(effectivePermissionsAt) > PERMISSIONS_FRESH_MS);

  const repositoryCount = repos.filter(r => r.present).length;
  const registeredProjectCount = repos.filter(r => r.bound_here).length;
  const enabledProjectCount = repos.filter(r => r.bound_here && r.enabled).length;
  const coveredRegisteredCount = repos.filter(r => r.present && r.registered).length;

  return {
    key: org.key,
    kind: org.kind,
    has_archive: org.has_archive,
    installation_id: org.installation_id,
    installation_ref: org.installation_ref,
    github_host: org.github_host,
    app_id: org.app_id,
    target_id: org.target_id,
    target_login: org.target_login,
    target_type: org.target_type,
    trusted: Boolean(org.target_id && trustedOwners.has(org.target_id)),
    status: org.status,
    completeness: org.completeness,
    repository_selection: org.repository_selection,
    execution_blocked: org.execution_blocked,
    last_success_at: org.last_success_at,
    error: org.error,
    permissions: org.permissions,
    events: org.events,
    projection_version: org.projection_version,
    scope_version: org.scope_version,
    permissions_version: org.permissions_version,
    evidence: org.evidence,
    access_gaps: gaps,
    permissions_checked_at: effectivePermissionsAt,
    permissions_stale: permissionsStale,
    repository_count: repositoryCount,
    total_repository_count: repos.length,
    registered_project_count: registeredProjectCount,
    enabled_project_count: enabledProjectCount,
    covered_registered_count: coveredRegisteredCount,
    repositories: repos,
  };
}

function buildArchiveOrg(
  row: Row,
  createdEvent: Row | undefined,
  archiveRepos: Row[],
  scopeOwnerId: string | null,
): ConnectionOrgBuilder {
  const permissions = safeJsonObject(row.permissions);
  const events = safeJsonStringArray(row.events);
  const repos = new Map<string, ConnectionRepoBuilder>();
  for (const repo of archiveRepos) {
    const ownerId = repo.owner_id ? String(repo.owner_id) : null;
    if (scopeOwnerId && ownerId && ownerId !== scopeOwnerId) continue;
    const repoId = String(repo.repository_id);
    repos.set(repoId, {
      repository_id: repoId,
      full_name: String(repo.full_name || ''),
      owner_id: ownerId,
      owner_login: repo.owner_login ? String(repo.owner_login) : null,
      private: Boolean(Number(repo.private)),
      present: Boolean(Number(repo.present)) && String(row.status) === 'active',
      hidden: false,
      last_success_at: repo.last_success_at ? String(repo.last_success_at) : null,
    });
  }
  return {
    key: String(row.ref),
    kind: 'installation',
    has_archive: true,
    installation_id: String(row.installation_id),
    installation_ref: String(row.ref),
    github_host: String(row.github_host || 'github.com'),
    app_id: String(row.app_id),
    target_id: row.target_id ? String(row.target_id) : null,
    target_login: row.target_login ? String(row.target_login) : null,
    target_type: row.target_type ? String(row.target_type) : null,
    status: String(row.status || 'pending_sync'),
    completeness: row.completeness ? String(row.completeness) : null,
    repository_selection: row.repository_selection ? String(row.repository_selection) : null,
    execution_blocked: String(row.status) !== 'active' || Boolean(Number(row.scope_pending)),
    last_success_at: row.last_success_at ? String(row.last_success_at) : null,
    error: row.last_error ? String(row.last_error) : null,
    permissions,
    events,
    projection_version: row.revision != null ? Number(row.revision) : null,
    scope_version: row.scope_version != null ? Number(row.scope_version) : null,
    permissions_version: row.permissions_version != null ? Number(row.permissions_version) : null,
    evidence: {
      history_missing: Boolean(Number(row.history_missing)),
      creation_event_id: createdEvent?.id ? String(createdEvent.id) : null,
      sender: createdEvent ? safeJsonValue(createdEvent.sender) : null,
      requester: createdEvent ? safeJsonValue(createdEvent.requester) : null,
      approval: { status: 'unknown', label: '批准者未知' },
    },
    raw_permissions: null,
    raw_events: null,
    permissions_at: null,
    repos,
  };
}

/**
 * Super-admin unified GitHub connections topology (Bot/App -> Organization/Installation -> Repository).
 * Combines registered accounts, authoritative installation archives, synced installation rows, and bound projects
 * in a single consistent read with zero secret disclosure.
 */
export async function githubConnectionsView(store: Store): Promise<Json> {
  const now = Date.now();
  // One snapshot of PostgreSQL, its reads pipelined on the transaction's connection, in the copies' old shape and order.
  const read = await store.pg.transaction(sql => Promise.all([
    sql`SELECT id, name, type, app_id, credentials, created_at, scope_owner_id, created_by FROM accounts ORDER BY created_at, id COLLATE "C"`.then(oldShape),
    installationSyncs(sql),
    sql`SELECT owner_id FROM trusted_organizations`,
    sql`SELECT r.id,r.full_name,r.owner_id,r.account_id,COALESCE(p.enabled,0) AS enabled FROM repositories r LEFT JOIN policies p ON p.repository_id=r.id`,
    sql`SELECT i.account_id, i.repository_id, i.installation_id, i.full_name, i.owner_id, i.owner_login, i.private, i.installed, i.synced_at, i.permissions,
        i.events, i.permissions_at, (v.repository_id IS NOT NULL) AS hidden
      FROM installed_repositories i LEFT JOIN repository_visibility v ON v.repository_id = i.repository_id
      ORDER BY i.full_name COLLATE "C", i.account_id COLLATE "C", i.repository_id COLLATE "C"`.then(oldShape),
    sql`SELECT ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, repository_selection, permissions, events, status,
        completeness, revision, scope_version, permissions_version, scope_pending, last_success_at, last_error, history_missing, updated_at
      FROM github_installations ORDER BY ref COLLATE "C"`.then(oldShape),
    sql`SELECT installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at FROM installation_repositories
      ORDER BY full_name COLLATE "C", installation_ref COLLATE "C", repository_id COLLATE "C"`.then(oldShape),
    // Who created each installation: its first `installation.created` event.
    sql`SELECT DISTINCT ON (installation_ref) installation_ref, id, sender::text AS sender, requester::text AS requester
      FROM installation_events WHERE event = 'installation' AND action = 'created' ORDER BY installation_ref, received_at, id`,
  ]), { isolation: 'repeatable read', readOnly: true });
  const [accountRows, syncs, trusted, registered, installed, archiveRows, archiveRepos, created] = read as [Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[]];
  const accountById = new Map<string, Row>();
  const accountNameById = new Map<string, string>();
  const appsByAppId = new Map<string, Row[]>();
  for (const row of accountRows) {
    const id = String(row.id);
    accountById.set(id, row);
    accountNameById.set(id, String(row.name || ''));
    if (String(row.type) === 'github_app' && row.app_id) {
      const appId = String(row.app_id);
      const list = appsByAppId.get(appId) ?? [];
      list.push(row);
      appsByAppId.set(appId, list);
    }
  }

  const syncByAccountId = new Map<string, Row>();
  for (const row of syncs) {
    syncByAccountId.set(String(row.account_id), row);
  }

  const trustedOwners = new Set<string>(trusted.map(row => String(row.owner_id)));

  const registeredById = new Map<string, RegisteredRepoInfo>();
  const registeredByAccountId = new Map<string, RegisteredRepoInfo[]>();
  for (const row of registered) {
    const info: RegisteredRepoInfo = {
      id: String(row.id),
      full_name: String(row.full_name),
      owner_id: String(row.owner_id),
      account_id: String(row.account_id),
      enabled: Boolean(Number(row.enabled)),
    };
    registeredById.set(info.id, info);
    const list = registeredByAccountId.get(info.account_id) ?? [];
    list.push(info);
    registeredByAccountId.set(info.account_id, list);
  }

  const installedByAccountId = new Map<string, Row[]>();
  for (const row of installed) {
    const accountId = String(row.account_id);
    const list = installedByAccountId.get(accountId) ?? [];
    list.push(row);
    installedByAccountId.set(accountId, list);
  }

  const archiveReposByRef = new Map<string, Row[]>();
  for (const row of archiveRepos) {
    const ref = String(row.installation_ref);
    const list = archiveReposByRef.get(ref) ?? [];
    list.push(row);
    archiveReposByRef.set(ref, list);
  }
  const createdEventByRef = new Map<string, Row>();
  for (const row of created) {
    createdEventByRef.set(String(row.installation_ref), row);
  }
  const accountBases = await accountViews(store, accountRows);

  // Match each archive installation to its owning registered github_app account; unmatched records stay visible as orphans.
  const archivesByAccountId = new Map<string, Row[]>();
  const orphanArchives: Row[] = [];
  for (const arch of archiveRows) {
    const targetId = arch.target_id ? String(arch.target_id) : null;
    const directId = arch.account_id ? String(arch.account_id) : null;
    const directAccount = directId ? accountById.get(directId) : undefined;
    let ownerAccount: Row | undefined;
    if (
      directAccount
      && String(directAccount.type) === 'github_app'
      && (!directAccount.scope_owner_id || !targetId || String(directAccount.scope_owner_id) === targetId)
    ) {
      ownerAccount = directAccount;
    } else {
      const candidates = appsByAppId.get(String(arch.app_id)) ?? [];
      ownerAccount = candidates.find(acct => acct.scope_owner_id && targetId && String(acct.scope_owner_id) === targetId)
        ?? candidates.find(acct => !acct.scope_owner_id);
    }
    if (ownerAccount) {
      const id = String(ownerAccount.id);
      const list = archivesByAccountId.get(id) ?? [];
      list.push(arch);
      archivesByAccountId.set(id, list);
    } else {
      orphanArchives.push(arch);
    }
  }

  const uniqueActiveOrgKeys = new Set<string>();
  const uniqueActiveRepoIds = new Set<string>();
  let mountedOrganizations = 0;
  let mountedRepositories = 0;

  const accounts: Json[] = accountRows.map((row, index) => {
    const base = accountBases[index]!;
    const id = String(row.id);
    const type = String(row.type);
    const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
    const credentialsConfigured = Boolean(base.credentials_configured);
    const syncRow = syncByAccountId.get(id);
    const sync = {
      synced_at: syncRow?.synced_at ? String(syncRow.synced_at) : null,
      error: syncRow?.error ? String(syncRow.error) : null,
      repositories: syncRow?.repositories != null ? Number(syncRow.repositories) : null,
    };

    const orgMap = new Map<string, ConnectionOrgBuilder>();
    const orgByOwnerId = new Map<string, ConnectionOrgBuilder>();

    if (type === 'github_app') {
      // 1) Authoritative installation archive records (including zero-repo, suspended, and deleted history).
      for (const arch of archivesByAccountId.get(id) ?? []) {
        const ref = String(arch.ref);
        const builder = buildArchiveOrg(arch, createdEventByRef.get(ref), archiveReposByRef.get(ref) ?? [], scopeOwnerId);
        const instKey = String(arch.installation_id);
        orgMap.set(instKey, builder);
        if (builder.target_id && (!orgByOwnerId.has(builder.target_id) || builder.status === 'active')) {
          orgByOwnerId.set(builder.target_id, builder);
        }
      }

      // 2) Merge installed_repositories rows (covers accounts synced or seeded without github_installations rows, plus hidden/permissions_at).
      for (const seen of installedByAccountId.get(id) ?? []) {
        const ownerId = String(seen.owner_id || '');
        if (scopeOwnerId && ownerId !== scopeOwnerId) continue;
        const instId = seen.installation_id ? String(seen.installation_id) : null;
        const key = instId ?? `owner:${ownerId}`;
        let org = orgMap.get(key);
        if (!org) {
          const isInstalled = Boolean(Number(seen.installed));
          org = {
            key: instId ? `inst:${id}:${instId}` : `owner:${id}:${ownerId}`,
            kind: instId ? 'installation' : 'owner',
            has_archive: false,
            installation_id: instId,
            installation_ref: null,
            github_host: 'github.com',
            app_id: row.app_id ? String(row.app_id) : null,
            target_id: ownerId || null,
            target_login: seen.owner_login ? String(seen.owner_login) : ownerFromFullName(String(seen.full_name || '')) || null,
            target_type: null,
            status: isInstalled ? 'active' : 'deleted',
            completeness: null,
            repository_selection: null,
            execution_blocked: !isInstalled,
            last_success_at: seen.synced_at ? String(seen.synced_at) : null,
            error: null,
            permissions: safeJsonObject(seen.permissions),
            events: safeJsonStringArray(seen.events),
            projection_version: null,
            scope_version: null,
            permissions_version: null,
            evidence: null,
            raw_permissions: seen.permissions ? String(seen.permissions) : null,
            raw_events: seen.events ? String(seen.events) : null,
            permissions_at: seen.permissions_at ? String(seen.permissions_at) : null,
            repos: new Map(),
          };
          orgMap.set(key, org);
          if (ownerId && (!orgByOwnerId.has(ownerId) || isInstalled)) orgByOwnerId.set(ownerId, org);
        } else {
          if (!org.target_id && ownerId) org.target_id = ownerId;
          if (!org.target_login && seen.owner_login) org.target_login = String(seen.owner_login);
          if (!org.has_archive && Number(seen.installed)) {
            org.status = 'active';
            org.execution_blocked = false;
          }
          if (seen.synced_at && (!org.last_success_at || String(seen.synced_at) > org.last_success_at)) {
            org.last_success_at = String(seen.synced_at);
          }
          if (!org.raw_permissions && seen.permissions) org.raw_permissions = String(seen.permissions);
          if (!org.raw_events && seen.events) org.raw_events = String(seen.events);
          if (!org.permissions_at && seen.permissions_at) org.permissions_at = String(seen.permissions_at);
          if (!Object.keys(org.permissions).length && seen.permissions) org.permissions = safeJsonObject(seen.permissions);
          if (!org.events.length && seen.events) org.events = safeJsonStringArray(seen.events);
        }

        const repoId = String(seen.repository_id);
        const existing = org.repos.get(repoId);
        const rowInstalled = Boolean(Number(seen.installed));
        if (existing) {
          existing.hidden = Boolean(Number(seen.hidden));
          if (!existing.owner_login && seen.owner_login) existing.owner_login = String(seen.owner_login);
          if (seen.synced_at && (!existing.last_success_at || String(seen.synced_at) > existing.last_success_at)) {
            existing.last_success_at = String(seen.synced_at);
          }
          if (!org.has_archive && rowInstalled) existing.present = true;
        } else {
          org.repos.set(repoId, {
            repository_id: repoId,
            full_name: String(seen.full_name || ''),
            owner_id: ownerId || null,
            owner_login: seen.owner_login ? String(seen.owner_login) : ownerFromFullName(String(seen.full_name || '')) || null,
            private: Boolean(Number(seen.private)),
            present: org.has_archive ? (org.status === 'active' && rowInstalled) : rowInstalled,
            hidden: Boolean(Number(seen.hidden)),
            last_success_at: seen.synced_at ? String(seen.synced_at) : null,
          });
        }
      }
    } else {
      // Token (bot_account): group installed_repositories by GitHub owner_id.
      for (const seen of installedByAccountId.get(id) ?? []) {
        const ownerId = String(seen.owner_id || '');
        if (scopeOwnerId && ownerId !== scopeOwnerId) continue;
        const key = `owner:${ownerId}`;
        let org = orgMap.get(key);
        const rowInstalled = Boolean(Number(seen.installed));
        if (!org) {
          org = {
            key: `owner:${id}:${ownerId}`,
            kind: 'owner',
            has_archive: false,
            installation_id: null,
            installation_ref: null,
            github_host: 'github.com',
            app_id: null,
            target_id: ownerId || null,
            target_login: seen.owner_login ? String(seen.owner_login) : ownerFromFullName(String(seen.full_name || '')) || null,
            target_type: null,
            status: rowInstalled ? 'token_access' : 'deleted',
            completeness: null,
            repository_selection: null,
            execution_blocked: !credentialsConfigured || !rowInstalled,
            last_success_at: seen.synced_at ? String(seen.synced_at) : null,
            error: null,
            permissions: {},
            events: [],
            projection_version: null,
            scope_version: null,
            permissions_version: null,
            evidence: null,
            raw_permissions: seen.permissions ? String(seen.permissions) : null,
            raw_events: null,
            permissions_at: seen.permissions_at ? String(seen.permissions_at) : null,
            repos: new Map(),
          };
          orgMap.set(key, org);
          if (ownerId) orgByOwnerId.set(ownerId, org);
        } else {
          if (rowInstalled) {
            org.status = 'token_access';
            org.execution_blocked = !credentialsConfigured;
          }
          if (!org.target_login && seen.owner_login) org.target_login = String(seen.owner_login);
          if (seen.synced_at && (!org.last_success_at || String(seen.synced_at) > org.last_success_at)) {
            org.last_success_at = String(seen.synced_at);
          }
          if (!org.raw_permissions && seen.permissions) org.raw_permissions = String(seen.permissions);
          if (!org.permissions_at && seen.permissions_at) org.permissions_at = String(seen.permissions_at);
        }
        const repoId = String(seen.repository_id);
        org.repos.set(repoId, {
          repository_id: repoId,
          full_name: String(seen.full_name || ''),
          owner_id: ownerId || null,
          owner_login: seen.owner_login ? String(seen.owner_login) : ownerFromFullName(String(seen.full_name || '')) || null,
          private: Boolean(Number(seen.private)),
          present: rowInstalled,
          hidden: Boolean(Number(seen.hidden)),
          last_success_at: seen.synced_at ? String(seen.synced_at) : null,
        });
      }
    }

    // 3) Ensure every registered project bound to this account is always visible even before installation sync.
    for (const reg of registeredByAccountId.get(id) ?? []) {
      const alreadyPresent = [...orgMap.values()].some(org => org.repos.has(reg.id));
      if (alreadyPresent) continue;
      let org = orgByOwnerId.get(reg.owner_id);
      if (!org) {
        const key = `owner:${reg.owner_id}`;
        org = orgMap.get(key);
        if (!org) {
          org = {
            key: `owner:${id}:${reg.owner_id}`,
            kind: 'owner',
            has_archive: false,
            installation_id: null,
            installation_ref: null,
            github_host: 'github.com',
            app_id: type === 'github_app' && row.app_id ? String(row.app_id) : null,
            target_id: reg.owner_id,
            target_login: ownerFromFullName(reg.full_name) || null,
            target_type: null,
            status: type === 'github_app' ? 'pending_sync' : 'token_access',
            completeness: null,
            repository_selection: null,
            execution_blocked: !credentialsConfigured,
            last_success_at: null,
            error: null,
            permissions: {},
            events: [],
            projection_version: null,
            scope_version: null,
            permissions_version: null,
            evidence: null,
            raw_permissions: null,
            raw_events: null,
            permissions_at: null,
            repos: new Map(),
          };
          orgMap.set(key, org);
          orgByOwnerId.set(reg.owner_id, org);
        }
      }
      org.repos.set(reg.id, {
        repository_id: reg.id,
        full_name: reg.full_name,
        owner_id: reg.owner_id,
        owner_login: ownerFromFullName(reg.full_name) || org.target_login,
        private: false,
        present: false,
        hidden: false,
        last_success_at: null,
      });
    }

    const organizations = [...orgMap.values()]
      .map(org => finalizeOrg(org, id, type, now, trustedOwners, registeredById, accountNameById))
      .sort((a, b) =>
        orgStatusOrder(String(a.status)) - orgStatusOrder(String(b.status))
        || String(a.target_login || '').localeCompare(String(b.target_login || ''))
        || String(a.installation_id || '').localeCompare(String(b.installation_id || '')),
      );

    const activeOrgs = organizations.filter(org => org.status !== 'deleted');
    const suspendedOrgs = organizations.filter(org => org.status === 'suspended');
    const deletedOrgs = organizations.filter(org => org.status === 'deleted');
    const repoCount = organizations.reduce((sum, org) => sum + Number(org.repository_count || 0), 0);
    const boundProjects = registeredByAccountId.get(id) ?? [];
    const enabledProjects = boundProjects.filter(p => p.enabled).length;
    const coveredRegisteredIds = new Set<string>();
    for (const org of organizations) {
      if (org.status !== 'deleted') {
        const orgIdentity = org.target_id ? `id:${org.target_id}` : `ref:${org.key}`;
        uniqueActiveOrgKeys.add(orgIdentity);
      }
      for (const repo of (org.repositories as Json[])) {
        if (repo.present) {
          uniqueActiveRepoIds.add(String(repo.repository_id));
          if (repo.registered) coveredRegisteredIds.add(String(repo.repository_id));
        }
      }
    }
    mountedOrganizations += activeOrgs.length;
    mountedRepositories += repoCount;

    const attentionCount = (credentialsConfigured ? 0 : 1)
      + (sync.error ? 1 : 0)
      + organizations.filter(org =>
        org.status === 'suspended'
        || Boolean(org.execution_blocked) && org.status !== 'deleted'
        || org.completeness === 'error'
        || Boolean(org.error)
        || (Array.isArray(org.access_gaps) && org.access_gaps.length > 0),
      ).length;

    return {
      ...base,
      sync,
      organization_count: activeOrgs.length,
      total_organization_count: organizations.length,
      suspended_organization_count: suspendedOrgs.length,
      deleted_organization_count: deletedOrgs.length,
      repository_count: repoCount,
      registered_project_count: boundProjects.length,
      enabled_project_count: enabledProjects,
      covered_registered_count: coveredRegisteredIds.size,
      attention_count: attentionCount,
      organizations,
    };
  });

  const unmatchedInstallations = orphanArchives
    .map(arch => {
      const ref = String(arch.ref);
      const builder = buildArchiveOrg(arch, createdEventByRef.get(ref), archiveReposByRef.get(ref) ?? [], null);
      return finalizeOrg(builder, null, 'github_app', now, trustedOwners, registeredById, accountNameById);
    })
    .sort((a, b) =>
      String(a.app_id || '').localeCompare(String(b.app_id || ''))
      || orgStatusOrder(String(a.status)) - orgStatusOrder(String(b.status))
      || String(a.target_login || '').localeCompare(String(b.target_login || '')),
    );

  const allRegistered = [...registeredById.values()];
  return {
    contract_version: installationContractVersion,
    summary: {
      accounts: accounts.length,
      github_apps: accountRows.filter(a => String(a.type) === 'github_app').length,
      bot_accounts: accountRows.filter(a => String(a.type) === 'bot_account').length,
      organizations: uniqueActiveOrgKeys.size,
      mounted_organizations: mountedOrganizations,
      repositories: uniqueActiveRepoIds.size,
      mounted_repositories: mountedRepositories,
      registered_projects: allRegistered.length,
      enabled_projects: allRegistered.filter(r => r.enabled).length,
      unmatched_installations: unmatchedInstallations.length,
    },
    accounts,
    unmatched_installations: unmatchedInstallations,
  };
}
