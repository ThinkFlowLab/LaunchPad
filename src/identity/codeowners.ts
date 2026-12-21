import type { Store } from '../storage/database.js';
import { numericId } from '../installations/archive.js';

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
  if (slug) {
    await store.pg.sql`DELETE FROM github_team_members WHERE org_id = ${cleanOrg} AND team_slug = ${slug}`;
  } else {
    await store.pg.sql`DELETE FROM github_team_members WHERE org_id = ${cleanOrg}`;
  }
}
