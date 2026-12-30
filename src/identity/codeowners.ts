import { Redactor } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import type { Row, Store } from '../storage/database.js';
import { numericId } from '../installations/archive.js';
import { readAccount } from '../tasks/repo/reads.js';

export const CODEOWNERS_CANDIDATE_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;

export type CodeownerTarget =
  | { kind: 'user'; handle: string; login: string }
  | { kind: 'team'; handle: string; org: string; team_slug: string }
  | { kind: 'email'; handle: string; email: string };

export interface CodeownersRule {
  line: number;
  pattern: string;
  owners: CodeownerTarget[];
}

export interface CodeownersPathMatch {
  path: string;
  matched_line: number | null;
  matched_pattern: string | null;
  owners: CodeownerTarget[];
}

const USER_HANDLE_RE = /^@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))$/;
const TEAM_HANDLE_RE = /^@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseOwnerToken(raw: string): CodeownerTarget | null {
  const token = raw.trim();
  if (!token) return null;
  const team = TEAM_HANDLE_RE.exec(token);
  if (team) {
    return {
      kind: 'team',
      handle: token,
      org: team[1]!.toLowerCase(),
      team_slug: team[2]!.toLowerCase(),
    };
  }
  const user = USER_HANDLE_RE.exec(token);
  if (user) {
    return {
      kind: 'user',
      handle: token,
      login: user[1]!.toLowerCase(),
    };
  }
  if (EMAIL_RE.test(token)) {
    return {
      kind: 'email',
      handle: token,
      email: token.toLowerCase(),
    };
  }
  return null;
}

/**
 * Splits a CODEOWNERS rule line into `[pattern, ...ownerTokens]`, honoring escaped spaces (`\ `) inside patterns
 * and stripping trailing inline `#` comments.
 */
function splitRuleLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '#') {
      if (current) tokens.push(current);
      current = '';
      break;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaped) current += '\\';
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Parses a trusted base-branch CODEOWNERS file into ordered rules (last matching rule wins, matching GitHub semantics).
 * Rules with zero owners (GitHub's explicit "unowned" override) are preserved with `owners: []`.
 */
export function parseCodeowners(content: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!.trim();
    if (!rawLine || rawLine.startsWith('#')) continue;
    const tokens = splitRuleLine(rawLine);
    if (!tokens.length) continue;
    const pattern = tokens[0]!;
    // CODEOWNERS does not support negated patterns (`!`) or bracket character ranges per GitHub docs; skip `!`.
    if (!pattern || pattern.startsWith('!')) continue;
    const owners: CodeownerTarget[] = [];
    const seen = new Set<string>();
    for (const token of tokens.slice(1)) {
      const parsed = parseOwnerToken(token);
      if (!parsed) continue;
      const key = `${parsed.kind}:${parsed.handle.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      owners.push(parsed);
    }
    rules.push({ line: idx + 1, pattern, owners });
  }
  return rules;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globSegmentToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // Consume consecutive `*`
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

/**
 * Matches a normalized repo-relative file path (e.g. `src/review/check-run.ts`) against one GitHub CODEOWNERS pattern.
 */
export function matchesCodeownersPattern(rawPattern: string, rawPath: string): boolean {
  const path = String(rawPath || '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!path) return false;
  let pattern = String(rawPattern || '').trim();
  if (!pattern) return false;
  if (pattern === '*') return true;

  const dirOnly = pattern.endsWith('/');
  if (dirOnly) pattern = pattern.replace(/\/+$/, '');
  if (!pattern) return false;

  const anchored = pattern.startsWith('/') || pattern.includes('/');
  const cleanPattern = pattern.replace(/^\/+/, '');
  const body = globSegmentToRegex(cleanPattern);

  if (dirOnly) {
    // Matches any file directly or nested inside the matched directory.
    const prefix = anchored ? '^' : '(?:^|/)';
    return new RegExp(`${prefix}${body}/.+$`).test(path);
  }
  if (anchored) {
    // Anchored pattern matches either the exact file or a directory prefix (GitHub treats `docs/api` as matching `docs/api/...`).
    return new RegExp(`^${body}(?:/.*)?$`).test(path);
  }
  // Unanchored single-segment pattern (e.g. `*.ts`, `Dockerfile`, `docs`) matches at any depth (file or directory).
  return new RegExp(`(?:^|/)${body}(?:/.*)?$`).test(path);
}

/** Evaluates ordered CODEOWNERS rules for a single repository-relative path (last matching rule wins). */
export function matchCodeownersForPath(rules: readonly CodeownersRule[], path: string): CodeownersPathMatch {
  const normalized = String(path || '').replace(/^\/+/, '');
  let matched: CodeownersRule | null = null;
  for (const rule of rules) {
    if (matchesCodeownersPattern(rule.pattern, normalized)) {
      matched = rule;
    }
  }
  return {
    path: normalized,
    matched_line: matched?.line ?? null,
    matched_pattern: matched?.pattern ?? null,
    owners: matched ? [...matched.owners] : [],
  };
}

/** Evaluates CODEOWNERS rules across a list of changed PR paths, returning per-path matches and deduplicated owners. */
export function matchCodeownersForPaths(
  rules: readonly CodeownersRule[],
  paths: readonly string[],
): { by_path: CodeownersPathMatch[]; owners: CodeownerTarget[] } {
  const byPath: CodeownersPathMatch[] = [];
  const owners: CodeownerTarget[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    const clean = String(rawPath || '').replace(/^\/+/, '').trim();
    if (!clean) continue;
    const matched = matchCodeownersForPath(rules, clean);
    byPath.push(matched);
    for (const owner of matched.owners) {
      const key = `${owner.kind}:${owner.handle.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      owners.push(owner);
    }
  }
  return { by_path: byPath, owners };
}

export interface CachedTeamMember {
  installation_ref: string;
  org_id: string;
  team_slug: string;
  github_user_id: string;
  github_login: string;
  synced_at: string;
}

/** Replaces cached members of one `(installation_ref, org_id, team_slug)` atomically. */
export async function upsertGitHubTeamMembers(
  store: Store,
  installationRef: string,
  orgId: string,
  teamSlug: string,
  members: readonly { github_user_id: string; github_login: string }[],
): Promise<number> {
  const cleanOrg = numericId(orgId);
  const cleanTeam = String(teamSlug || '').trim().toLowerCase();
  if (!cleanOrg || !cleanTeam) return 0;
  const dedup = new Map<string, string>();
  for (const m of members) {
    const uid = numericId(m.github_user_id);
    const login = String(m.github_login || '').trim();
    if (uid && login) dedup.set(uid, login);
  }
  await store.pg.transaction(async sql => {
    await sql`
      DELETE FROM github_team_members
      WHERE installation_ref = ${installationRef} AND org_id = ${cleanOrg} AND team_slug = ${cleanTeam}
    `;
    const now = new Date();
    for (const [uid, login] of dedup) {
      await sql`
        INSERT INTO github_team_members (installation_ref, org_id, team_slug, github_user_id, github_login, synced_at)
        VALUES (${installationRef}, ${cleanOrg}, ${cleanTeam}, ${uid}, ${login}, ${now})
        ON CONFLICT (installation_ref, org_id, team_slug, github_user_id)
        DO UPDATE SET github_login = excluded.github_login, synced_at = excluded.synced_at
      `;
    }
  });
  return dedup.size;
}

/** Reads cached members for one or more team slugs under an organization. */
export async function readGitHubTeamMembers(
  store: Store,
  orgId: string,
  teamSlugs: readonly string[],
): Promise<Map<string, CachedTeamMember[]>> {
  const out = new Map<string, CachedTeamMember[]>();
  const cleanOrg = numericId(orgId);
  const slugs = [...new Set(teamSlugs.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  if (!cleanOrg || !slugs.length) return out;
  const rows = await store.pg.sql`
    SELECT installation_ref, org_id, team_slug, github_user_id, github_login, synced_at
    FROM github_team_members
    WHERE org_id = ${cleanOrg} AND team_slug = ANY(${slugs}::text[])
    ORDER BY team_slug, github_user_id
  `;
  const seenPerTeam = new Map<string, Set<string>>();
  for (const row of rows) {
    const slug = String(row.team_slug);
    const uid = String(row.github_user_id);
    let seen = seenPerTeam.get(slug);
    if (!seen) {
      seen = new Set<string>();
      seenPerTeam.set(slug, seen);
    }
    if (seen.has(uid)) continue;
    seen.add(uid);
    const list = out.get(slug) ?? [];
    list.push({
      installation_ref: String(row.installation_ref),
      org_id: String(row.org_id),
      team_slug: slug,
      github_user_id: uid,
      github_login: String(row.github_login),
      synced_at: row.synced_at instanceof Date ? row.synced_at.toISOString() : String(row.synced_at),
    });
    out.set(slug, list);
  }
  return out;
}

/** Clears stale team member cache rows upon GitHub `team` or `membership` webhook events. */
export async function invalidateGitHubTeamMembers(
  store: Store,
  orgId: string,
  teamSlug?: string | null,
): Promise<void> {
  const cleanOrg = numericId(orgId);
  if (!cleanOrg) return;
  const slug = typeof teamSlug === 'string' && teamSlug.trim() ? teamSlug.trim().toLowerCase() : null;
  clearTeamSyncBackoff(store, cleanOrg, slug);
  if (slug) {
    await store.pg.sql`DELETE FROM github_team_members WHERE org_id = ${cleanOrg} AND team_slug = ${slug}`;
  } else {
    await store.pg.sql`DELETE FROM github_team_members WHERE org_id = ${cleanOrg}`;
  }
}

const TEAM_SYNC_BACKOFF_MS = 5 * 60_000;
const MAX_TEAM_MEMBER_PAGES = 3;
const MAX_TEAM_SYNC_BACKOFF_ENTRIES = 2048;
const teamSyncBackoffByStore = new WeakMap<Store, Map<string, number>>();

function getStoreTeamBackoff(store: Store): Map<string, number> {
  let map = teamSyncBackoffByStore.get(store);
  if (!map) {
    map = new Map<string, number>();
    teamSyncBackoffByStore.set(store, map);
  }
  return map;
}

function setTeamSyncBackoff(map: Map<string, number>, key: string, untilMs: number, nowMs: number): void {
  for (const [k, exp] of map) {
    if (exp <= nowMs) map.delete(k);
  }
  map.delete(key);
  map.set(key, untilMs);
  while (map.size > MAX_TEAM_SYNC_BACKOFF_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clearTeamSyncBackoff(store: Store, orgId: string, teamSlug: string | null): void {
  const map = teamSyncBackoffByStore.get(store);
  if (!map) return;
  if (teamSlug) {
    map.delete(`${orgId}:${teamSlug}`);
    return;
  }
  const prefix = `${orgId}:`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

function parseJsonPermissions(raw: unknown): Record<string, string> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, string>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Lazily populates `github_team_members` for uncached team slugs under a repository's organization.
 * - Zero API calls when all requested slugs are already cached or in short per-store negative backoff.
 * - For GitHub Apps, checks whether the active installation grants `members` permission before minting a short-lived
 *   read-only token (never requests elevated permissions and revokes the token immediately on exit).
 * - Persists non-empty results into `github_team_members` so subsequent reads stay purely local until invalidated.
 */
export async function syncGitHubTeamMembersOnDemand(
  store: Store,
  repository: Row,
  teamSlugs: readonly string[],
  options: { githubUrl?: string; nowMs?: number } = {},
): Promise<Map<string, CachedTeamMember[]>> {
  const orgId = numericId(repository.owner_id);
  const fullName = typeof repository.full_name === 'string' ? repository.full_name.trim() : '';
  const orgLogin = fullName.includes('/') ? fullName.split('/')[0]!.trim() : '';
  const cleanSlugs = [...new Set(teamSlugs.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  if (!orgId || !orgLogin || !cleanSlugs.length) {
    return new Map();
  }

  const nowMs = options.nowMs ?? Date.now();
  const backoff = getStoreTeamBackoff(store);
  const existing = await readGitHubTeamMembers(store, orgId, cleanSlugs);
  const missing = cleanSlugs.filter(slug => {
    if ((existing.get(slug)?.length ?? 0) > 0) return false;
    const until = backoff.get(`${orgId}:${slug}`) ?? 0;
    return nowMs >= until;
  });
  if (!missing.length) return existing;

  const account = await readAccount(store, String(repository.account_id));
  if (!account) return existing;
  const isApp = account.type === 'github_app';

  let installationRef = `account:${String(account.id)}`;
  if (isApp) {
    const instRows = await store.pg.sql`
      SELECT g.ref, g.permissions
      FROM github_installations g
      JOIN installation_repositories ir ON ir.installation_ref = g.ref AND ir.present
      WHERE ir.repository_id = ${String(repository.id)} AND g.status = 'active'
      LIMIT 1
    `;
    if (instRows.length > 0) {
      installationRef = String(instRows[0]!.ref);
      const granted = parseJsonPermissions(instRows[0]!.permissions);
      // Fail-closed with zero GitHub API calls when cached installation permissions explicitly omit `members`.
      if (granted && !granted.members) {
        for (const slug of missing) setTeamSyncBackoff(backoff, `${orgId}:${slug}`, nowMs + TEAM_SYNC_BACKOFF_MS, nowMs);
        return existing;
      }
    }
  }

  const github = new GitHub(store, repository, new Redactor(), async () => {}, options.githubUrl);
  github.purpose = 'github_team_members_sync';
  try {
    await github.connect(
      false,
      isApp ? { members: 'read' } : undefined,
      undefined,
      false,
    );

    for (const slug of missing) {
      const members: Array<{ github_user_id: string; github_login: string }> = [];
      let failed = false;
      for (let page = 1; page <= MAX_TEAM_MEMBER_PAGES; page++) {
        const res = await github
          .request(
            'GET',
            `/orgs/${encodeURIComponent(orgLogin)}/teams/${encodeURIComponent(slug)}/members?per_page=100&page=${page}`,
          )
          .catch(() => null);
        if (!Array.isArray(res)) {
          failed = true;
          break;
        }
        for (const item of res) {
          const uid = numericId(item?.id);
          const login = typeof item?.login === 'string' ? item.login.trim() : '';
          if (uid && login) members.push({ github_user_id: uid, github_login: login });
        }
        if (res.length < 100) break;
      }

      if (!failed && members.length > 0) {
        await upsertGitHubTeamMembers(store, installationRef, orgId, slug, members);
        backoff.delete(`${orgId}:${slug}`);
      } else {
        setTeamSyncBackoff(backoff, `${orgId}:${slug}`, nowMs + TEAM_SYNC_BACKOFF_MS, nowMs);
      }
    }
  } catch {
    for (const slug of missing) {
      setTeamSyncBackoff(backoff, `${orgId}:${slug}`, nowMs + TEAM_SYNC_BACKOFF_MS, nowMs);
    }
    return existing;
  } finally {
    if (github.token && isApp) {
      await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }

  return readGitHubTeamMembers(store, orgId, cleanSlugs);
}
