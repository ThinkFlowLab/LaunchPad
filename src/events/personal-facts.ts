import type { Json } from '../core/security.js';

export interface GitHubUserRef {
  id: string | null;
  login: string;
}

export interface ExtractedGitHubMentions {
  mentions: string[];
  team_mentions: string[];
}

const MAX_MENTIONS = 50;
const MAX_TEAM_MENTIONS = 30;
const MAX_USER_REFS = 30;
const MAX_TEAM_SLUGS = 30;
const MAX_MENTION_INPUT_CHARS = 256 * 1024;

/** Normalizes a positive GitHub numeric user ID to a canonical decimal string (returns null if invalid). */
export function extractGitHubUserId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[1-9][0-9]{0,18}$/.test(trimmed)) return trimmed;
  }
  return null;
}

/** Extracts `{ id, login }` from a GitHub user object (or plain login string). */
export function extractGitHubUserRef(raw: unknown): GitHubUserRef | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const login = raw.trim().slice(0, 120);
    return login ? { id: null, login } : null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const login = typeof obj.login === 'string' ? obj.login.trim().slice(0, 120) : '';
    if (!login) return null;
    return {
      id: extractGitHubUserId(obj.id),
      login,
    };
  }
  return null;
}

/**
 * Extracts deduplicated `{ id, login }` entries from a GitHub user array plus an optional single extra user
 * (e.g. `payload.assignee` or `payload.requested_reviewer`). Preserves order and upgrades null IDs on merge.
 */
export function extractGitHubUserRefs(
  listRaw: unknown,
  extraRaw?: unknown,
  limit = MAX_USER_REFS,
): GitHubUserRef[] {
  const out: GitHubUserRef[] = [];
  const byId = new Map<string, number>();
  const byLogin = new Map<string, number>();

  const add = (candidate: unknown) => {
    const ref = extractGitHubUserRef(candidate);
    if (!ref) return;
    const loginKey = ref.login.toLowerCase();
    const existingIdx = (ref.id ? byId.get(ref.id) : undefined) ?? byLogin.get(loginKey);
    if (existingIdx !== undefined) {
      const existing = out[existingIdx]!;
      if (!existing.id && ref.id) {
        existing.id = ref.id;
        byId.set(ref.id, existingIdx);
      }
      return;
    }
    if (out.length >= limit) return;
    const idx = out.length;
    out.push({ id: ref.id, login: ref.login });
    if (ref.id) byId.set(ref.id, idx);
    byLogin.set(loginKey, idx);
  };

  if (Array.isArray(listRaw)) {
    for (const item of listRaw) add(item);
  }
  if (extraRaw !== undefined && extraRaw !== null) {
    add(extraRaw);
  }
  return out;
}

/** Extracts a normalized lowercase GitHub team slug (or `org/team` when provided as such). */
export function extractGitHubTeamSlug(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const clean = raw.trim().replace(/^@/, '').toLowerCase().slice(0, 140);
    return clean || null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const slug = typeof obj.slug === 'string' && obj.slug.trim()
      ? obj.slug.trim()
      : typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : '';
    return slug ? slug.toLowerCase().slice(0, 140) : null;
  }
  return null;
}

/** Extracts deduplicated normalized lowercase GitHub team slugs from a team array plus an optional single extra team. */
export function extractGitHubTeamSlugs(
  listRaw: unknown,
  extraRaw?: unknown,
  limit = MAX_TEAM_SLUGS,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: unknown) => {
    const slug = extractGitHubTeamSlug(candidate);
    if (!slug || seen.has(slug) || out.length >= limit) return;
    seen.add(slug);
    out.push(slug);
  };
  if (Array.isArray(listRaw)) {
    for (const item of listRaw) add(item);
  }
  if (extraRaw !== undefined && extraRaw !== null) {
    add(extraRaw);
  }
  return out;
}

/** Strips GFM fenced code blocks (backtick & tilde, including inside `>` blockquotes) in O(N) time. */
function stripFencedCodeBlocks(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Allow optional blockquote prefixes (`> `) and up to 3 leading spaces per CommonMark/GFM.
    const trimmedPrefix = line.replace(/^(?:\s{0,3}>\s?)+/, '');
    const indentMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmedPrefix);

    if (fenceChar === null) {
      if (indentMatch) {
        const marker = indentMatch[1]!;
        const rest = indentMatch[2] ?? '';
        const ch = marker[0] as '`' | '~';
        // CommonMark: backtick info strings cannot contain backticks (otherwise it's an inline code span on one line).
        if (ch === '`' && rest.includes('`')) continue;
        fenceChar = ch;
        fenceLen = marker.length;
        lines[i] = '';
      }
    } else {
      lines[i] = '';
      const closeRe = fenceChar === '`' ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
      const closeMatch = closeRe.exec(trimmedPrefix);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return lines.join('\n');
}

/** Strips CommonMark/GFM inline code spans (matching exact backtick run lengths) in strict O(N) time. */
function stripInlineCodeSpans(text: string): string {
  if (!text.includes('`')) return text;

  const runs: Array<{ start: number; end: number; len: number }> = [];
  const byLen = new Map<number, number[]>();

  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && text[i] === '`') i++;
    const len = i - start;
    const idx = runs.length;
    runs.push({ start, end: i, len });
    let list = byLen.get(len);
    if (!list) {
      list = [];
      byLen.set(len, list);
    }
    list.push(idx);
  }

  if (runs.length < 2) return text;

  const listCursors = new Map<number, number>();
  const out: string[] = [];
  let pos = 0;
  let runIdx = 0;

  while (runIdx < runs.length) {
    const open = runs[runIdx]!;
    const indices = byLen.get(open.len)!;
    let cur = listCursors.get(open.len) ?? 0;
    while (cur < indices.length && indices[cur]! <= runIdx) cur++;
    listCursors.set(open.len, cur);

    if (cur < indices.length) {
      const closeIdx = indices[cur]!;
      const close = runs[closeIdx]!;
      if (open.start > pos) out.push(text.slice(pos, open.start));
      out.push(' ');
      pos = close.end;
      runIdx = closeIdx + 1;
      listCursors.set(open.len, cur + 1);
    } else {
      runIdx++;
    }
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out.join('');
}

/** Strips fenced code blocks, HTML `<pre>`/`<code>` blocks, inline code spans, and URLs while preserving Markdown link labels. */
export function stripMarkdownCodeAndUrls(raw: string): string {
  if (!raw) return '';
  const bounded = raw.length > MAX_MENTION_INPUT_CHARS ? raw.slice(0, MAX_MENTION_INPUT_CHARS) : raw;
  let text = stripFencedCodeBlocks(bounded);
  // Strip HTML <pre> and <code> blocks before inline code spans.
  text = text
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, ' ');
  text = stripInlineCodeSpans(text);
  // Remove Markdown link destination URLs (`[label](https://...)` -> `[label] `), keeping visible label text intact.
  text = text.replace(/\]\(\s*(?:https?:\/\/|mailto:)[^)\s]+(?:\s+"[^"]*")?\s*\)/gi, '] ');
  // Remove standalone URLs and mailto links (`https://medium.com/@user`, `mailto:a@b.com`) without swallowing
  // trailing sentence punctuation and adjacent mentions such as `https://example.com/pr/1，@alice` or `https://example.com/x,@alice`.
  text = text.replace(/(?:https?:\/\/|mailto:)[^\s<>()[\]"'，。；：！？、（）【】《》“”‘’,;!]+/gi, ' ');
  return text;
}

function isValidGitHubHandle(handle: string): boolean {
  if (!handle || handle.length > 39) return false;
  if (handle.startsWith('-') || handle.endsWith('-') || handle.includes('--')) return false;
  return /^[a-zA-Z0-9-]+$/.test(handle);
}

function isValidTeamSlug(slug: string): boolean {
  if (!slug || slug.length > 100) return false;
  if (!/^[a-zA-Z0-9]/.test(slug) || !/[a-zA-Z0-9]$/.test(slug)) return false;
  return /^[a-zA-Z0-9._-]+$/.test(slug);
}

const MENTION_SCAN_RE = /@([a-zA-Z0-9][a-zA-Z0-9-]{0,38})(?:\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,99}))?/g;

/**
 * Extracts normalized lowercase `@login` mentions and `@org/team` team mentions from one or more GitHub texts
 * (issue/PR title, body, comment body, review body, inline review comment body).
 * Excludes fenced code blocks, inline code spans, `<pre>`/`<code>` HTML blocks, URLs, and email addresses.
 */
export function extractGitHubMentions(texts: readonly (string | null | undefined)[]): ExtractedGitHubMentions {
  const mentions: string[] = [];
  const teamMentions: string[] = [];
  const seenUsers = new Set<string>();
  const seenTeams = new Set<string>();

  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.includes('@')) continue;
    const cleaned = stripMarkdownCodeAndUrls(raw);
    if (!cleaned.includes('@')) continue;

    MENTION_SCAN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MENTION_SCAN_RE.exec(cleaned)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const prev = start > 0 ? cleaned[start - 1]! : '';
      // Reject email addresses (`a@b.com`, `a.b+1@c.com`, `a_b@c.com`, `a-b@c.com`) and double-at (`@@user`).
      if (prev && /[a-zA-Z0-9._%+\-@]/.test(prev)) continue;

      const first = m[1]!;
      const rawTeamSlug = m[2];
      const next = end < cleaned.length ? cleaned[end]! : '';
      const afterNext = end + 1 < cleaned.length ? cleaned[end + 1]! : '';

      if (rawTeamSlug !== undefined) {
        // Trim trailing punctuation (e.g. `@org/team.`) so sentence-ending dots do not invalidate the team slug.
        let teamSlug = rawTeamSlug;
        let effectiveEnd = end;
        while (teamSlug.length > 0 && /[._-]$/.test(teamSlug)) {
          teamSlug = teamSlug.slice(0, -1);
          effectiveEnd--;
        }
        const effectiveNext = effectiveEnd < cleaned.length ? cleaned[effectiveEnd]! : '';
        const effectiveAfterNext = effectiveEnd + 1 < cleaned.length ? cleaned[effectiveEnd + 1]! : '';

        // Reject path-like tokens (`@org/team/subpath`) or overlong team slugs cut mid-identifier.
        if (effectiveNext && /[a-zA-Z0-9_/\-@]/.test(effectiveNext)) continue;
        if (effectiveNext === '.' && effectiveAfterNext && /[a-zA-Z0-9]/.test(effectiveAfterNext)) continue;
        if (!isValidGitHubHandle(first) || !isValidTeamSlug(teamSlug)) continue;

        const normalizedTeam = `${first.toLowerCase()}/${teamSlug.toLowerCase()}`;
        if (!seenTeams.has(normalizedTeam) && teamMentions.length < MAX_TEAM_MENTIONS) {
          seenTeams.add(normalizedTeam);
          teamMentions.push(normalizedTeam);
        }
        continue;
      }

      // Reject truncated overlong usernames, identifiers with underscores/trailing hyphens, `@user/invalid`, or `@domain.tld`.
      if (next && /[a-zA-Z0-9_\-@]/.test(next)) continue;
      if (next === '/' && afterNext && /[a-zA-Z0-9]/.test(afterNext)) continue;
      if (next === '.' && afterNext && /[a-zA-Z0-9]/.test(afterNext)) continue;
      if (!isValidGitHubHandle(first)) continue;

      const normalizedUser = first.toLowerCase();
      if (!seenUsers.has(normalizedUser) && mentions.length < MAX_MENTIONS) {
        seenUsers.add(normalizedUser);
        mentions.push(normalizedUser);
      }
    }
  }

  return { mentions, team_mentions: teamMentions };
}

/**
 * Fallback extraction for legacy `channel_event_feed` rows recorded before pre-extracted `mentions`/`team_mentions`
 * fields existed. Uses only event-appropriate text fields so comment/review events never re-trigger old PR/Issue mentions.
 */
export function extractMentionsFromEventData(eventType: string, data: Json): ExtractedGitHubMentions {
  if (
    eventType === 'issue.commented'
    || eventType === 'issue_comment.created'
    || eventType === 'pull_request_review_comment.created'
  ) {
    return extractGitHubMentions([typeof data.comment_body_excerpt === 'string' ? data.comment_body_excerpt : null]);
  }
  if (eventType === 'pull_request.review_submitted' || eventType === 'pull_request_review.submitted') {
    return extractGitHubMentions([typeof data.review_body_excerpt === 'string' ? data.review_body_excerpt : null]);
  }
  return extractGitHubMentions([
    typeof data.title === 'string' ? data.title : null,
    typeof data.body_excerpt === 'string' ? data.body_excerpt : null,
  ]);
}
