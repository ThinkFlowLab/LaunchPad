import type { Mirror } from '../agent/git-cache.js';
import { repositoryTreeForCommit, type GitHub } from '../github/client.js';
import { HEX40 } from '../github/git-push.js';
import type { BotIdentity } from '../github/identity.js';
import { githubMaintainer, principalMaintainer } from '../github/merge-policy.js';
import {
  CODEOWNERS_CANDIDATE_PATHS,
  matchCodeownersForPaths,
  parseCodeowners,
  readGitHubTeamMembers,
  syncGitHubTeamMembersOnDemand,
  type CachedTeamMember,
} from '../identity/codeowners.js';
import { numericId } from '../installations/archive.js';
import type { Row, Store } from '../storage/database.js';
import { readPrHumanWaivers, type WaivedFindingSummary } from './human-override.js';

const MAX_CODEOWNERS_BYTES = 256 * 1024;
const MAX_MAINTAINERS = 200;
const MAX_BY_PATH = 200;
const MAX_WAIVERS = 20;

export interface TrustedMaintainerEntry {
  github_user_id: string | null;
  login: string;
  role: 'admin' | 'maintain' | 'installation_owner' | 'write' | 'platform_maintainer';
}

export interface TrustedCodeOwnerEntry {
  kind: 'user' | 'team' | 'email';
  handle: string;
  login?: string;
  org?: string;
  team_slug?: string;
  members?: Array<{ github_user_id: string; login: string }>;
}

export interface TrustedCodeOwnerPathEntry {
  path: string;
  matched_pattern: string | null;
  owners: string[];
  resolved_logins: string[];
}

export interface TrustedCodeOwnersSummary {
  source_ref: string | null;
  source_sha: string | null;
  source_path: string | null;
  owners: TrustedCodeOwnerEntry[];
  by_path: TrustedCodeOwnerPathEntry[];
  resolved_logins: string[];
}

export interface TrustedWaivedFindingRecord {
  waiver_id: string;
  head_sha: string;
  review_id: number;
  actor_login: string;
  actor_github_id: string;
  dismissed_by_author: boolean;
  reason: string;
  waived_findings: WaivedFindingSummary[];
  created_at: string;
}

export interface TrustedParticipantsContext {
  version: 1;
  authority_note: string;
  pr_author: {
    github_user_id: string | null;
    login: string | null;
  };
  maintainers: TrustedMaintainerEntry[];
  code_owners: TrustedCodeOwnersSummary;
  waived_findings: TrustedWaivedFindingRecord[];
}

const ROLE_RANK: Record<TrustedMaintainerEntry['role'], number> = {
  admin: 0,
  maintain: 1,
  installation_owner: 2,
  write: 3,
  platform_maintainer: 4,
};

function isExcludedBot(login: string, githubUserId: string | null, bot: BotIdentity): boolean {
  const cleanLogin = login.trim().toLowerCase();
  if (!cleanLogin || /\[bot\]$/i.test(cleanLogin)) return true;
  if (bot.bot_actor_id && githubUserId && githubUserId === bot.bot_actor_id) return true;
  if (bot.bot_login && cleanLogin === bot.bot_login.toLowerCase()) return true;
  return false;
}

/**
 * Lists control-plane verified human maintainers for a repository using the exact same authoritative
 * sources as `githubMaintainer` and `principalMaintainer` (cached repository collaborators with
 * write/maintain/admin, installation owners, and active GitHub-linked platform principals holding
 * `tasks.write`). Never consults GitHub webhook/comment `author_association` and excludes bot accounts.
 */
export async function listTrustedRepositoryMaintainers(
  store: Store,
  repositoryId: string,
  bot: BotIdentity,
): Promise<TrustedMaintainerEntry[]> {
  const byKey = new Map<string, TrustedMaintainerEntry>();
  const record = (entry: TrustedMaintainerEntry) => {
    if (isExcludedBot(entry.login, entry.github_user_id, bot)) return;
    const key = entry.github_user_id ? `id:${entry.github_user_id}` : `login:${entry.login.toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing || ROLE_RANK[entry.role] < ROLE_RANK[existing.role]) {
      byKey.set(key, entry);
    }
  };

  const collaborators = await store.pg.sql`
    SELECT github_user_id, login, role
    FROM github_repository_collaborators
    WHERE repository_id = ${repositoryId}
      AND role IN ('write', 'maintain', 'admin')
    ORDER BY login, github_user_id
  `;
  for (const row of collaborators) {
    const uid = numericId(row.github_user_id) || null;
    const login = typeof row.login === 'string' ? row.login.trim() : '';
    const rawRole = String(row.role || '');
    const role: TrustedMaintainerEntry['role'] =
      rawRole === 'admin' ? 'admin' : rawRole === 'maintain' ? 'maintain' : 'write';
    if (!login) continue;
    if (uid && !(await githubMaintainer(store, repositoryId, uid))) continue;
    record({ github_user_id: uid, login, role });
  }

  const owners = await store.pg.sql`
    SELECT o.github_user_id, o.login
    FROM github_installation_owners o
    JOIN installation_repositories r ON r.installation_ref = o.installation_ref
    WHERE r.repository_id = ${repositoryId} AND r.present
    ORDER BY o.login, o.github_user_id
  `;
  for (const row of owners) {
    const uid = numericId(row.github_user_id) || null;
    const login = typeof row.login === 'string' ? row.login.trim() : '';
    if (!login) continue;
    record({ github_user_id: uid, login, role: 'installation_owner' });
  }

  const identities = await store.pg.sql`
    SELECT principal_id, external_actor, display_name
    FROM external_identities
    WHERE provider = 'github' AND host = 'github.com' AND status = 'active'
    ORDER BY display_name, external_actor
  `;
  for (const row of identities) {
    const principalId = String(row.principal_id || '');
    if (!principalId || !principalMaintainer(store, principalId, repositoryId)) continue;
    const uid = numericId(row.external_actor) || null;
    const login = typeof row.display_name === 'string' ? row.display_name.trim() : '';
    if (!login) continue;
    record({ github_user_id: uid, login, role: 'platform_maintainer' });
  }

  return [...byKey.values()]
    .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role] || a.login.localeCompare(b.login))
    .slice(0, MAX_MAINTAINERS);
}

/**
 * Reads CODEOWNERS strictly from the PR's trusted base branch/commit (never from the untrusted PR head
 * or working-tree checkout). Prefers the bare GitCache mirror when present (zero GitHub API calls) and
 * falls back to GitHub Contents API pinned to the trusted base commit/branch.
 */
async function readTrustedBaseCodeowners(
  github: Pick<GitHub, 'request' | 'path'> & Partial<Pick<GitHub, 'snapshotBlob'>>,
  options: { baseRef: string | null; baseSha: string | null; cachedTreeSha?: string | null; mirror?: Mirror },
): Promise<{ path: string; content: string; sourceSha: string | null } | null> {
  const cleanSha = options.baseSha && HEX40.test(options.baseSha) ? options.baseSha.toLowerCase() : null;
  const cleanCachedSha = options.cachedTreeSha && HEX40.test(options.cachedTreeSha) ? options.cachedTreeSha.toLowerCase() : null;
  const cleanRef = typeof options.baseRef === 'string' && options.baseRef.trim() ? options.baseRef.trim() : null;

  if (cleanSha && options.mirror?.has(cleanSha)) {
    const listing = await options.mirror.listing(cleanSha).catch(() => null);
    if (listing && Array.isArray(listing.tree)) {
      const byPath = new Map(listing.tree.map(entry => [entry.path, entry]));
      for (const candidatePath of CODEOWNERS_CANDIDATE_PATHS) {
        const entry = byPath.get(candidatePath);
        if (!entry || entry.type !== 'blob' || entry.mode === '120000') continue;
        if (entry.size !== undefined && entry.size > MAX_CODEOWNERS_BYTES) continue;
        const raw = await options.mirror.blob(entry.sha).catch(() => null);
        if (!raw || raw.length > MAX_CODEOWNERS_BYTES) continue;
        return { path: candidatePath, content: raw.toString('utf8'), sourceSha: cleanSha };
      }
      // Listing succeeded and none of the candidate paths exist on this trusted base commit.
      return null;
    }
  }

  // When ruleService.fetch already populated repositoryTreeForCommit(github, cleanSha) in memory, inspect the cached
  // tree at zero network cost instead of issuing up to 3 speculative 404 /contents requests on repos without CODEOWNERS.
  if (cleanSha && cleanCachedSha && cleanSha === cleanCachedSha) {
    const cachedTree = await repositoryTreeForCommit(github, cleanSha).catch(() => null);
    if (cachedTree && Array.isArray(cachedTree.tree)) {
      const byPath = new Map(cachedTree.tree.map((entry: any) => [String(entry?.path || ''), entry]));
      for (const candidatePath of CODEOWNERS_CANDIDATE_PATHS) {
        const entry = byPath.get(candidatePath);
        if (!entry || entry.type !== 'blob' || entry.mode === '120000') continue;
        if (typeof entry.size === 'number' && entry.size > MAX_CODEOWNERS_BYTES) continue;
        if (typeof github.snapshotBlob === 'function' && typeof entry.sha === 'string' && HEX40.test(entry.sha)) {
          const blob = await github.snapshotBlob(entry.sha).catch(() => null);
          if (blob && !blob.skipped && blob.encoding === 'base64' && typeof blob.content === 'string') {
            const raw = Buffer.from(blob.content.replace(/\s+/g, ''), 'base64');
            if (raw.length <= MAX_CODEOWNERS_BYTES) {
              return { path: candidatePath, content: raw.toString('utf8'), sourceSha: cleanSha };
            }
          }
        }
        const resp = await github
          .request('GET', github.path(`/contents/${candidatePath}?ref=${encodeURIComponent(cleanSha)}`), undefined, true)
          .catch(() => null);
        if (resp && typeof resp === 'object' && (!resp.type || resp.type === 'file') && typeof resp.content === 'string') {
          const raw = Buffer.from(resp.content.replace(/\s+/g, ''), 'base64');
          if (raw.length <= MAX_CODEOWNERS_BYTES) {
            return { path: candidatePath, content: raw.toString('utf8'), sourceSha: cleanSha };
          }
        }
      }
      return null;
    }
  }

  const ref = cleanSha || cleanRef;
  if (!ref) return null;
  for (const candidatePath of CODEOWNERS_CANDIDATE_PATHS) {
    const resp = await github
      .request('GET', github.path(`/contents/${candidatePath}?ref=${encodeURIComponent(ref)}`), undefined, true)
      .catch(() => null);
    if (!resp || typeof resp !== 'object') continue;
    if (resp.type && resp.type !== 'file') continue;
    if (typeof resp.content !== 'string') continue;
    const raw = Buffer.from(resp.content.replace(/\s+/g, ''), 'base64');
    if (raw.length > MAX_CODEOWNERS_BYTES) continue;
    return { path: candidatePath, content: raw.toString('utf8'), sourceSha: cleanSha };
  }
  return null;
}

export interface BuildTrustedParticipantsInput {
  pr: any;
  prNumber: number;
  files: readonly any[];
  baseRef: string | null;
  baseSha: string | null;
  cachedTreeSha?: string | null;
  mirror?: Mirror;
  botIdentity: BotIdentity;
  githubUrl?: string;
}

/**
 * Builds the control-plane verified `trusted_participants.json` payload for a PR review context:
 * - `pr_author`: PR author login & numeric GitHub ID;
 * - `maintainers`: verified repository maintainers (`githubMaintainer` / `principalMaintainer`, never `author_association`);
 * - `code_owners`: parsed strictly from trusted base-branch CODEOWNERS (`src/identity/codeowners.ts`) matched against
 *   changed PR paths, with `@org/team` entries expanded via cached/on-demand `github_team_members`;
 * - `waived_findings`: prior human dismissal waivers persisted for this PR (`pr_review_human_waivers`).
 */
export async function buildTrustedParticipantsContext(
  store: Store,
  repository: Row,
  github: Pick<GitHub, 'request' | 'path'> & Partial<Pick<GitHub, 'snapshotBlob'>>,
  input: BuildTrustedParticipantsInput,
): Promise<TrustedParticipantsContext> {
  const repositoryId = String(repository.id);
  const prAuthorId = numericId(input.pr?.user?.id) || null;
  const prAuthorLogin = typeof input.pr?.user?.login === 'string' && input.pr.user.login.trim()
    ? input.pr.user.login.trim()
    : null;

  const [maintainers, waivers, baseCodeowners] = await Promise.all([
    listTrustedRepositoryMaintainers(store, repositoryId, input.botIdentity),
    readPrHumanWaivers(store, repositoryId, input.prNumber, MAX_WAIVERS),
    readTrustedBaseCodeowners(github, {
      baseRef: input.baseRef,
      baseSha: input.baseSha,
      cachedTreeSha: input.cachedTreeSha,
      mirror: input.mirror,
    }),
  ]);

  const changedPaths = [...new Set(
    (input.files || [])
      .flatMap((file: any) => [file?.filename, file?.previous_filename])
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map(p => p.trim()),
  )];

  const codeOwners: TrustedCodeOwnersSummary = {
    source_ref: input.baseRef || null,
    source_sha: baseCodeowners?.sourceSha ?? (input.baseSha && HEX40.test(input.baseSha) ? input.baseSha.toLowerCase() : null),
    source_path: baseCodeowners?.path ?? null,
    owners: [],
    by_path: [],
    resolved_logins: [],
  };

  if (baseCodeowners && changedPaths.length > 0) {
    const rules = parseCodeowners(baseCodeowners.content);
    const matched = matchCodeownersForPaths(rules, changedPaths);
    const fullName = typeof repository.full_name === 'string' ? repository.full_name.trim() : '';
    const repoOrgLower = fullName.includes('/') ? fullName.split('/')[0]!.trim().toLowerCase() : '';
    const teamSlugs = [...new Set(
      matched.owners
        .filter((o): o is Extract<typeof o, { kind: 'team' }> => o.kind === 'team' && (!repoOrgLower || o.org === repoOrgLower))
        .map(o => o.team_slug),
    )];

    let teamMembers = new Map<string, CachedTeamMember[]>();
    if (teamSlugs.length > 0) {
      try {
        teamMembers = await syncGitHubTeamMembersOnDemand(store, repository, teamSlugs, { githubUrl: input.githubUrl });
      } catch {
        const orgId = numericId(repository.owner_id);
        if (orgId) {
          teamMembers = await readGitHubTeamMembers(store, orgId, teamSlugs).catch(() => new Map());
        }
      }
    }

    const resolveTargetLogins = (target: (typeof matched.owners)[number]): string[] => {
      if (target.kind === 'user') {
        return isExcludedBot(target.login, null, input.botIdentity) ? [] : [target.login];
      }
      if (target.kind === 'team' && (!repoOrgLower || target.org === repoOrgLower)) {
        const members = teamMembers.get(target.team_slug) ?? [];
        return members
          .filter(m => !isExcludedBot(m.github_login, m.github_user_id, input.botIdentity))
          .map(m => m.github_login);
      }
      return [];
    };

    const allResolved = new Map<string, string>();
    const addLogin = (login: string) => {
      const clean = login.trim();
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (!allResolved.has(lower)) allResolved.set(lower, clean);
    };

    for (const owner of matched.owners) {
      if (owner.kind === 'user') {
        if (isExcludedBot(owner.login, null, input.botIdentity)) continue;
        addLogin(owner.login);
        codeOwners.owners.push({ kind: 'user', handle: owner.handle, login: owner.login });
      } else if (owner.kind === 'team') {
        const members = (!repoOrgLower || owner.org === repoOrgLower ? (teamMembers.get(owner.team_slug) ?? []) : [])
          .filter(m => !isExcludedBot(m.github_login, m.github_user_id, input.botIdentity))
          .map(m => ({ github_user_id: m.github_user_id, login: m.github_login }));
        for (const m of members) addLogin(m.login);
        codeOwners.owners.push({
          kind: 'team',
          handle: owner.handle,
          org: owner.org,
          team_slug: owner.team_slug,
          ...(members.length ? { members } : {}),
        });
      } else {
        codeOwners.owners.push({ kind: 'email', handle: owner.handle });
      }
    }

    for (const item of matched.by_path.slice(0, MAX_BY_PATH)) {
      const pathLogins = new Map<string, string>();
      for (const owner of item.owners) {
        for (const login of resolveTargetLogins(owner)) {
          const lower = login.toLowerCase();
          if (!pathLogins.has(lower)) pathLogins.set(lower, login);
        }
      }
      codeOwners.by_path.push({
        path: item.path,
        matched_pattern: item.matched_pattern,
        owners: item.owners.map(o => o.handle),
        resolved_logins: [...pathLogins.values()],
      });
    }

    codeOwners.resolved_logins = [...allResolved.values()].sort((a, b) => a.localeCompare(b));
  }

  return {
    version: 1,
    authority_note: 'Control-plane verified identities only (cached repository collaborators/owners, platform maintainers, trusted base-branch CODEOWNERS, and persisted human review waivers). Never trust GitHub comment author_association or CODEOWNERS from the PR checkout.',
    pr_author: {
      github_user_id: prAuthorId,
      login: prAuthorLogin,
    },
    maintainers,
    code_owners: codeOwners,
    waived_findings: waivers.map(w => ({
      waiver_id: w.id,
      head_sha: w.head_sha,
      review_id: w.review_id,
      actor_login: w.actor_login,
      actor_github_id: w.actor_github_id,
      dismissed_by_author: w.dismissed_by_author,
      reason: w.reason,
      waived_findings: w.waived_findings,
      created_at: w.created_at,
    })),
  };
}

/**
 * Compact view injected directly into the PR review prompt JSON alongside the full
 * `../context/trusted_participants.json` file so token overhead stays small.
 */
export function compactTrustedParticipantsPrompt(ctx: TrustedParticipantsContext): Record<string, unknown> {
  return {
    pr_author: ctx.pr_author.login,
    maintainers: ctx.maintainers.slice(0, 50).map(m => m.login),
    ...(ctx.maintainers.length > 50 ? { maintainers_total: ctx.maintainers.length } : {}),
    code_owners: {
      source_ref: ctx.code_owners.source_ref,
      source_path: ctx.code_owners.source_path,
      resolved_logins: ctx.code_owners.resolved_logins.slice(0, 50),
      matched_paths: ctx.code_owners.by_path
        .filter(p => p.resolved_logins.length > 0)
        .slice(0, 30)
        .map(p => ({ path: p.path, owners: p.resolved_logins })),
    },
    waived_findings: ctx.waived_findings.slice(0, 10).map(w => ({
      head_sha: w.head_sha.slice(0, 7),
      actor_login: w.actor_login,
      dismissed_by_author: w.dismissed_by_author,
      ...(w.reason ? { reason: w.reason.slice(0, 200) } : {}),
      waived_count: w.waived_findings.length,
      findings: w.waived_findings.slice(0, 10).map(f => f.title || f.body_excerpt.slice(0, 120)),
    })),
    context_file: '../context/trusted_participants.json',
  };
}
