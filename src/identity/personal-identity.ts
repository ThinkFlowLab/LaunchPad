import type { Store } from '../storage/database.js';
import { numericId } from '../installations/archive.js';
import type { CollaboratorRole } from './github-permissions.js';
import {
  matchCodeownersForPaths,
  parseCodeowners,
  readGitHubTeamMembers,
  type CodeownersPathMatch,
  type CodeownerTarget,
} from './codeowners.js';

/** Native GitHub repository role passed through verbatim (never translated to custom LaunchPad tiers). */
export type GitHubNativeRole = CollaboratorRole | 'none';

export interface PersonalFeishuLink {
  identity_id: string;
  connector: string;
  external_tenant: string;
  open_id: string;
  display_name: string;
  status: string;
}

export interface PersonalGitHubLink {
  identity_id: string;
  github_user_id: string;
  login: string;
  status: string;
  has_credentials: boolean;
}

export interface PersonalIdentityProfile {
  principal_id: string;
  username: string | null;
  active: boolean;
  github: PersonalGitHubLink | null;
  feishu: PersonalFeishuLink[];
}

export interface GitHubNativeRepoAccess {
  repository_id: string;
  full_name: string;
  account_id: string;
  owner_id: string;
  /** Exact GitHub native repository role: admin | maintain | write | triage | read | none. */
  github_role: GitHubNativeRole;
  is_org_owner: boolean;
  source: 'collaborators' | 'org_owner' | 'none';
}

export interface ResolvedCodeownerPerson {
  github_user_id: string | null;
  github_login: string;
  matched_via: string[];
  github_role: GitHubNativeRole;
  is_org_owner: boolean;
  principal_id: string | null;
  feishu_open_ids: string[];
  delegation_active: boolean;
}

export interface ResolvedPrCodeowners {
  repository_id: string;
  by_path: CodeownersPathMatch[];
  raw_owners: CodeownerTarget[];
  people: ResolvedCodeownerPerson[];
  unresolved_teams: string[];
}

const ROLE_ORDER: Record<GitHubNativeRole, number> = {
  none: 0,
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

function higherGitHubRole(a: GitHubNativeRole, b: GitHubNativeRole): GitHubNativeRole {
  return ROLE_ORDER[b] > ROLE_ORDER[a] ? b : a;
}

function normalizeNativeRole(raw: unknown): GitHubNativeRole {
  const s = String(raw || '').toLowerCase();
  if (s === 'admin' || s === 'maintain' || s === 'write' || s === 'triage' || s === 'read') return s;
  return 'none';
}

/** Resolves a LaunchPad principal's unified identity profile (GitHub login + bound Feishu links). */
export function resolvePersonalIdentityByPrincipal(store: Store, principalId: string): PersonalIdentityProfile | null {
  if (!principalId) return null;
  const user = store.directory.userOfPrincipal(principalId);
  const identities = store.directory.identities(principalId);
  if (!user && !identities.length) return null;

  const gh = identities
    .filter(i => i.provider === 'github' && i.host === 'github.com' && i.status !== 'revoked')
    .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.verified_at - a.verified_at)[0];

  const feishu = identities
    .filter(i => i.provider === 'feishu' && i.status === 'active' && (i.expires_at === null || i.expires_at > Date.now()))
    .map(i => ({
      identity_id: i.id,
      connector: i.connector,
      external_tenant: i.external_tenant,
      open_id: i.external_actor,
      display_name: i.display_name,
      status: i.status,
    }));

  return {
    principal_id: principalId,
    username: user ? String(user.username) : null,
    active: user ? Boolean(user.active) : true,
    github: gh ? {
      identity_id: gh.id,
      github_user_id: String(gh.external_actor),
      login: String(gh.display_name || ''),
      status: gh.status,
      has_credentials: Boolean(gh.has_credentials),
    } : null,
    feishu,
  };
}

/** Reverse-looks up a LaunchPad personal identity by immutable GitHub user ID (preferred) or case-insensitive login. */
export function resolvePersonalIdentityByGitHub(
  store: Store,
  query: { githubUserId?: string | null; login?: string | null },
): PersonalIdentityProfile | null {
  const uid = query.githubUserId ? numericId(query.githubUserId) : null;
  const login = typeof query.login === 'string' && query.login.trim() ? query.login.trim().toLowerCase() : null;
  if (!uid && !login) return null;

  const matches = store.directory.allIdentities().filter(i => {
    if (i.provider !== 'github' || i.host !== 'github.com' || i.status === 'revoked') return false;
    if (uid && String(i.external_actor) === uid) return true;
    if (!uid && login && String(i.display_name || '').toLowerCase() === login) return true;
    return false;
  });
  if (!matches.length) return null;
  matches.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.verified_at - a.verified_at);
  return resolvePersonalIdentityByPrincipal(store, matches[0]!.principal_id);
}

/** Reverse-looks up a LaunchPad personal identity by Feishu `open_id` (optionally scoped by `connector` / `appId`). */
export function resolvePersonalIdentityByFeishu(
  store: Store,
  query: { openId: string; connector?: string | null; appId?: string | null },
): PersonalIdentityProfile | null {
  const openId = String(query.openId || '').trim();
  if (!openId) return null;
  const now = Date.now();
  const matches = store.directory.allIdentities().filter(i => {
    if (i.provider !== 'feishu' || i.status !== 'active') return false;
    if (i.expires_at !== null && i.expires_at <= now) return false;
    if (String(i.external_actor) !== openId) return false;
    if (query.connector && i.connector !== query.connector) return false;
    if (query.appId && !i.connector.endsWith(':' + query.appId)) return false;
    return true;
  });
  if (!matches.length) return null;
  matches.sort((a, b) => b.verified_at - a.verified_at);
  return resolvePersonalIdentityByPrincipal(store, matches[0]!.principal_id);
}

/**
 * Reads a GitHub user's verbatim native GitHub role (`admin | maintain | write | triage | read | none`) and
 * `is_org_owner` on an enabled registered repository directly from LaunchPad's synced GitHub member caches.
 * Requires the repository to be present in an active installation; for repositories bound to a `github_app`,
 * only installations belonging to the repository's current bound `account_id` are trusted.
 * Never invents or converts into custom LaunchPad role tiers.
 */
export async function resolveGitHubNativeRepoRole(
  store: Store,
  repositoryId: string,
  githubUserId: string,
): Promise<GitHubNativeRepoAccess | null> {
  const uid = numericId(githubUserId);
  if (!repositoryId || !uid) return null;
  const [repo] = await store.pg.sql`
    SELECT r.id, r.full_name, r.owner_id, r.account_id, a.type AS account_type
    FROM repositories r
    JOIN accounts a ON a.id = r.account_id
    LEFT JOIN policies p ON p.repository_id = r.id
    WHERE r.id = ${repositoryId}
      AND COALESCE(p.enabled, 1) <> 0
  `;
  if (!repo) return null;

  const accountId = String(repo.account_id);
  const matchAccount = String(repo.account_type) === 'github_app'
    ? store.pg.sql`AND g.account_id = ${accountId}`
    : store.pg.sql``;

  const [collabRows, ownerRows] = await Promise.all([
    store.pg.sql`
      SELECT c.role
      FROM github_repository_collaborators c
      JOIN github_installations g ON g.ref = c.installation_ref AND g.status = 'active'
      JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.repository_id = c.repository_id AND ir.present
      WHERE c.repository_id = ${repositoryId}
        AND c.github_user_id = ${uid}
        ${matchAccount}
    `,
    store.pg.sql`
      SELECT 1 AS ok
      FROM github_installation_owners o
      JOIN github_installations g ON g.ref = o.installation_ref AND g.status = 'active'
      JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.repository_id = ${repositoryId} AND ir.present
      WHERE o.github_user_id = ${uid}
        ${matchAccount}
      LIMIT 1
    `,
  ]);

  const isOrgOwner = ownerRows.length > 0;
  let collabRole: GitHubNativeRole = 'none';
  for (const row of collabRows) {
    collabRole = higherGitHubRole(collabRole, normalizeNativeRole(row.role));
  }
  const role: GitHubNativeRole = collabRole !== 'none' ? collabRole : isOrgOwner ? 'admin' : 'none';
  return {
    repository_id: String(repo.id),
    full_name: String(repo.full_name),
    account_id: accountId,
    owner_id: String(repo.owner_id),
    github_role: role,
    is_org_owner: isOrgOwner,
    source: collabRole !== 'none' ? 'collaborators' : isOrgOwner ? 'org_owner' : 'none',
  };
}

/**
 * Lists all enabled registered repositories covered by an active installation where the given GitHub user holds
 * at least a non-`none` native GitHub role (or org owner status), returning verbatim GitHub native roles without
 * custom translation. For repositories bound to a `github_app`, only active installations of that repository's
 * current bound `account_id` are trusted.
 */
export async function listGitHubNativeRepoAccesses(
  store: Store,
  githubUserId: string,
): Promise<GitHubNativeRepoAccess[]> {
  const uid = numericId(githubUserId);
  if (!uid) return [];
  const [repos, collabs, owners] = await Promise.all([
    store.pg.sql`
      SELECT r.id, r.full_name, r.owner_id, r.account_id
      FROM repositories r
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN policies p ON p.repository_id = r.id
      WHERE COALESCE(p.enabled, 1) <> 0
      ORDER BY r.full_name
    `,
    store.pg.sql`
      SELECT c.repository_id, c.role
      FROM github_repository_collaborators c
      JOIN repositories r ON r.id = c.repository_id
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN policies p ON p.repository_id = r.id
      JOIN github_installations g ON g.ref = c.installation_ref AND g.status = 'active'
      JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.repository_id = c.repository_id AND ir.present
      WHERE c.github_user_id = ${uid}
        AND COALESCE(p.enabled, 1) <> 0
        AND (a.type <> 'github_app' OR g.account_id = r.account_id)
    `,
    store.pg.sql`
      SELECT DISTINCT ir.repository_id
      FROM github_installation_owners o
      JOIN github_installations g ON g.ref = o.installation_ref AND g.status = 'active'
      JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.present
      JOIN repositories r ON r.id = ir.repository_id
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN policies p ON p.repository_id = r.id
      WHERE o.github_user_id = ${uid}
        AND COALESCE(p.enabled, 1) <> 0
        AND (a.type <> 'github_app' OR g.account_id = r.account_id)
    `,
  ]);

  const roleByRepo = new Map<string, GitHubNativeRole>();
  for (const row of collabs) {
    const repoId = String(row.repository_id);
    const next = normalizeNativeRole(row.role);
    if (next === 'none') continue;
    roleByRepo.set(repoId, higherGitHubRole(roleByRepo.get(repoId) ?? 'none', next));
  }
  const ownerRepos = new Set(owners.map(r => String(r.repository_id)));

  const out: GitHubNativeRepoAccess[] = [];
  for (const repo of repos) {
    const repoId = String(repo.id);
    const isOrgOwner = ownerRepos.has(repoId);
    const collabRole = roleByRepo.get(repoId) ?? 'none';
    const role: GitHubNativeRole = collabRole !== 'none' ? collabRole : isOrgOwner ? 'admin' : 'none';
    if (role === 'none' && !isOrgOwner) continue;
    out.push({
      repository_id: repoId,
      full_name: String(repo.full_name),
      account_id: String(repo.account_id),
      owner_id: String(repo.owner_id),
      github_role: role,
      is_org_owner: isOrgOwner,
      source: collabRole !== 'none' ? 'collaborators' : 'org_owner',
    });
  }
  return out;
}

/**
 * Resolves changed PR paths against a trusted base-branch CODEOWNERS document, expands `@org/team` entries via
 * `github_team_members`, enriches each matched person with their verbatim GitHub native role, LaunchPad principal,
 * bound Feishu open_ids, and working-App delegation readiness.
 */
export async function resolveCodeownersForPullRequest(
  store: Store,
  repositoryId: string,
  codeownersText: string,
  changedPaths: readonly string[],
): Promise<ResolvedPrCodeowners> {
  const rules = parseCodeowners(codeownersText);
  const { by_path, owners } = matchCodeownersForPaths(rules, changedPaths);

  const [repo] = await store.pg.sql`
    SELECT r.id, r.owner_id, r.account_id, a.type AS account_type
    FROM repositories r
    LEFT JOIN accounts a ON a.id = r.account_id
    WHERE r.id = ${repositoryId}
  `;
  const orgId = repo ? String(repo.owner_id) : '';
  const accountId = repo ? String(repo.account_id) : '';
  const matchAccount = repo && String(repo.account_type) === 'github_app'
    ? store.pg.sql`AND g.account_id = ${accountId}`
    : store.pg.sql``;

  const teamSlugs = owners
    .filter((o): o is Extract<CodeownerTarget, { kind: 'team' }> => o.kind === 'team')
    .map(o => o.team_slug);
  const teamMembersBySlug = orgId && teamSlugs.length
    ? await readGitHubTeamMembers(store, orgId, teamSlugs)
    : new Map();

  // Map login (lowercase) -> collaborator info in this repository.
  const collabRows = await store.pg.sql`
    SELECT c.github_user_id, c.login, c.role
    FROM github_repository_collaborators c
    JOIN github_installations g ON g.ref = c.installation_ref AND g.status = 'active'
    JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.repository_id = c.repository_id AND ir.present
    WHERE c.repository_id = ${repositoryId}
      ${matchAccount}
  `;
  const ownerRows = await store.pg.sql`
    SELECT DISTINCT o.github_user_id, o.login
    FROM github_installation_owners o
    JOIN github_installations g ON g.ref = o.installation_ref AND g.status = 'active'
    JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.repository_id = ${repositoryId} AND ir.present
    WHERE 1 = 1
      ${matchAccount}
  `;
  const collabByUid = new Map<string, { login: string; role: GitHubNativeRole }>();
  const uidByLogin = new Map<string, string>();
  for (const r of collabRows) {
    const uid = String(r.github_user_id);
    const login = String(r.login || '');
    const role = normalizeNativeRole(r.role);
    const prev = collabByUid.get(uid);
    collabByUid.set(uid, { login: login || prev?.login || '', role: higherGitHubRole(prev?.role ?? 'none', role) });
    if (login) uidByLogin.set(login.toLowerCase(), uid);
  }
  const orgOwnerUids = new Set<string>();
  for (const r of ownerRows) {
    const uid = String(r.github_user_id);
    orgOwnerUids.add(uid);
    if (r.login) uidByLogin.set(String(r.login).toLowerCase(), uid);
  }

  const activeDelegations = accountId
    ? await store.pg.sql`
        SELECT principal_id, github_user_id FROM personal_github_delegations
        WHERE account_id = ${accountId} AND status = 'active'
      `
    : [];
  const delegatedPrincipals = new Set(activeDelegations.map(r => String(r.principal_id)));

  // Collect deduplicated candidate users keyed by `uid:<id>` or `login:<lower>`.
  const peopleMap = new Map<string, { uid: string | null; login: string; via: Set<string> }>();
  const addPerson = (uid: string | null, login: string, via: string) => {
    const resolvedUid = uid ?? uidByLogin.get(login.toLowerCase()) ?? null;
    const key = resolvedUid ? `uid:${resolvedUid}` : `login:${login.toLowerCase()}`;
    const existing = peopleMap.get(key);
    if (existing) {
      existing.via.add(via);
      if (!existing.uid && resolvedUid) existing.uid = resolvedUid;
    } else {
      peopleMap.set(key, { uid: resolvedUid, login, via: new Set([via]) });
    }
  };

  const unresolvedTeams: string[] = [];
  for (const owner of owners) {
    if (owner.kind === 'user') {
      addPerson(null, owner.login, owner.handle);
    } else if (owner.kind === 'team') {
      const members = teamMembersBySlug.get(owner.team_slug);
      if (!members || !members.length) {
        unresolvedTeams.push(owner.handle);
        continue;
      }
      for (const m of members) {
        addPerson(m.github_user_id, m.github_login, owner.handle);
      }
    }
  }

  const people: ResolvedCodeownerPerson[] = [];
  for (const entry of peopleMap.values()) {
    const profile = resolvePersonalIdentityByGitHub(store, {
      githubUserId: entry.uid,
      login: entry.login,
    });
    const finalUid = entry.uid ?? profile?.github?.github_user_id ?? null;
    const isOrgOwner = finalUid ? orgOwnerUids.has(finalUid) : false;
    let role = finalUid ? (collabByUid.get(finalUid)?.role ?? 'none') : 'none';
    if (isOrgOwner && role === 'none') role = 'admin';
    people.push({
      github_user_id: finalUid,
      github_login: profile?.github?.login || (finalUid ? collabByUid.get(finalUid)?.login : '') || entry.login,
      matched_via: [...entry.via].sort(),
      github_role: role,
      is_org_owner: isOrgOwner,
      principal_id: profile?.principal_id ?? null,
      feishu_open_ids: profile ? profile.feishu.map(f => f.open_id) : [],
      delegation_active: profile ? delegatedPrincipals.has(profile.principal_id) : false,
    });
  }

  people.sort((a, b) => a.github_login.localeCompare(b.github_login));
  return {
    repository_id: repositoryId,
    by_path,
    raw_owners: owners,
    people,
    unresolved_teams: unresolvedTeams,
  };
}
