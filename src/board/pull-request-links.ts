import type { Store } from '../storage/database.js';
import { extractLinkedIssueNumbers } from '../review/pr-overlap.js';
import { oldRows } from '../tasks/repo/shape.js';
import { checkSummaries, type CheckSummary } from './projection-reads.js';

// Every pull request GitHub links to an Issue by a closing keyword (#61): the projection the project Overview's Issue
// detail shows as "关联 PR". The pull_request webhook writes one PR's rows on each event; the read never asks GitHub, so
// the console answers from what the project has seen and says "unknown" where a fact is missing. A pull request counts
// as linked only when its body uses a closing keyword GitHub itself honours — nothing is inferred from a branch name, a
// title or a mention.

/** The facts of one pull request a card shows, as the webhook reported them. */
export interface PullRequestLinkFacts {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  author: string | null;
  additions: number;
  deletions: number;
  changed_files: number;
  head_sha: string | null;
  base_ref: string | null;
  head_ref: string | null;
  mergeable: boolean | null;
  mergeable_state: string | null;
  url: string;
  created_at: string | null;
  updated_at: string | null;
}

/** A linked pull request as the Issue detail reads it, with the CI summary of its head commit. */
export interface LinkedPullRequestCard extends Omit<PullRequestLinkFacts, 'created_at' | 'updated_at' | 'additions' | 'deletions' | 'changed_files'> {
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  linked_by: 'closing_keyword' | 'bot_source_issue';
  is_bot_pr?: boolean;
  merged_at?: string | null;
  updated_at: string;
  checks: CheckSummary | null;
}

export interface LinkedIssueCard {
  number: number;
  title: string | null;
  url: string | null;
  linked_by: 'closing_keyword' | 'bot_source_issue';
}

/** How many linked pull requests one Issue detail lists; older ones stay counted, not shown. */
export const linkedPullRequestLimit = 50;

const sha40 = /^[0-9a-f]{40}$/i;

function clip(value: unknown, limit: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function time(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function httpUrl(value: unknown): string {
  return typeof value === 'string' && /^https?:\/\/\S+$/.test(value) ? value : '';
}

/**
 * The facts a `pull_request` webhook carries about the pull request itself. A payload without a usable number has none:
 * a delivery the projection cannot key is skipped rather than written under a guess.
 */
export function pullRequestLinkFacts(payload: any): PullRequestLinkFacts | null {
  const pr = payload?.pull_request;
  if (!pr || typeof pr !== 'object') return null;
  const number = Number(pr.number);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const merged = pr.merged === true || time(pr.merged_at) !== null;
  const closed = String(pr.state ?? '').toLowerCase() === 'closed';
  return {
    number,
    title: clip(pr.title, 300),
    state: merged ? 'merged' : closed ? 'closed' : 'open',
    draft: pr.draft === true,
    author: pr.user?.login ? clip(pr.user.login, 100) : null,
    additions: count(pr.additions),
    deletions: count(pr.deletions),
    changed_files: count(pr.changed_files),
    head_sha: typeof pr.head?.sha === 'string' && sha40.test(pr.head.sha) ? pr.head.sha : null,
    base_ref: typeof pr.base?.ref === 'string' ? clip(pr.base.ref, 200) : null,
    head_ref: typeof pr.head?.ref === 'string' ? clip(pr.head.ref, 200) : null,
    mergeable: pr.mergeable === true ? true : pr.mergeable === false ? false : null,
    mergeable_state: typeof pr.mergeable_state === 'string' ? clip(pr.mergeable_state, 40) : null,
    url: httpUrl(pr.html_url),
    created_at: time(pr.created_at),
    updated_at: time(pr.updated_at),
  };
}

/**
 * The Issues a pull request's body closes, per the same rules GitHub applies (`Closes #12`, `Fixes owner/repo#12`,
 * `Resolves https://github.com/owner/repo/issues/12`). Cross-repository references, code blocks and the PR's own number
 * are ignored; without the repository's full name only bare `#N` references count, since those are same-repository.
 */
export function pullRequestLinkedIssues(payload: any): number[] {
  const pr = payload?.pull_request;
  const body = typeof pr?.body === 'string' ? pr.body : '';
  const fullName = typeof payload?.repository?.full_name === 'string' ? payload.repository.full_name : null;
  const self = Number(pr?.number);
  return extractLinkedIssueNumbers(body, fullName, Number.isSafeInteger(self) && self > 0 ? self : null);
}

/**
 * Rewrites one pull request's links after a webhook. The set is recomputed from the event's body, so an edit that drops
 * a closing keyword removes the link, and a `closed`/`merged` event keeps the rows with the state they ended in. Runs in
 * its own transaction: a delivery whose later work fails may be retried, and the rewrite is idempotent.
 */
export async function recordPullRequestLinks(store: Store, repositoryId: string, payload: any, nowMs = Date.now()): Promise<number[]> {
  if (!repositoryId || !payload || typeof payload !== 'object') return [];
  const facts = pullRequestLinkFacts(payload);
  if (!facts) return [];
  const issues = pullRequestLinkedIssues(payload);
  const now = new Date(nowMs).toISOString();
  await store.pg.transaction(async sql => {
    for (const issue of issues) {
      await sql`INSERT INTO pull_request_links (repository_id, issue_number, pr_number, title, state, draft, author_login,
          additions, deletions, changed_files, head_sha, base_ref, head_ref, mergeable, mergeable_state, url,
          pr_created_at, pr_updated_at, first_seen_at, last_seen_at)
        VALUES (${repositoryId}, ${issue}, ${facts.number}, ${facts.title}, ${facts.state}, ${facts.draft ? 1 : 0}, ${facts.author},
          ${facts.additions}, ${facts.deletions}, ${facts.changed_files}, ${facts.head_sha}, ${facts.base_ref}, ${facts.head_ref},
          ${facts.mergeable === null ? null : facts.mergeable ? 1 : 0}, ${facts.mergeable_state}, ${facts.url},
          ${facts.created_at}, ${facts.updated_at}, ${now}, ${now})
        ON CONFLICT (repository_id, issue_number, pr_number) DO UPDATE SET
          title=excluded.title, state=excluded.state, draft=excluded.draft, author_login=excluded.author_login,
          additions=excluded.additions, deletions=excluded.deletions, changed_files=excluded.changed_files,
          head_sha=excluded.head_sha, base_ref=excluded.base_ref, head_ref=excluded.head_ref,
          mergeable=excluded.mergeable, mergeable_state=excluded.mergeable_state, url=excluded.url,
          pr_created_at=coalesce(excluded.pr_created_at, pull_request_links.pr_created_at),
          pr_updated_at=coalesce(excluded.pr_updated_at, pull_request_links.pr_updated_at),
          last_seen_at=excluded.last_seen_at`;
    }
    // A body edit that no longer closes an Issue removes the link; other rows of this PR are untouched.
    await sql`DELETE FROM pull_request_links
      WHERE repository_id=${repositoryId} AND pr_number=${facts.number} AND NOT (issue_number = ANY(${issues}::bigint[]))`;
  }, { retries: 2 });
  return issues;
}

/**
 * The pull requests linked to one Issue: closing-keyword links (`pull_request_links`) plus bot PRs opened by this
 * Issue's development tasks (`bot_pull_requests`), strictly without inferring from branch names or titles (#61, #608).
 * Open first, then merged, then closed, newest activity first.
 */
export async function issuePullRequests(store: Store, repositoryId: string, issueNumber: number): Promise<{ pull_requests: LinkedPullRequestCard[]; total: number; truncated: boolean }> {
  const sql = store.pg.sql;
  const [[counted], closingRows, botOnlyRows] = await Promise.all([
    sql`SELECT count(*)::integer AS n FROM pull_request_links
      WHERE repository_id=${repositoryId} AND issue_number=${issueNumber}`,
    sql`SELECT l.pr_number, l.title, l.state, l.draft, l.author_login, l.additions, l.deletions, l.changed_files, l.head_sha,
        l.base_ref, l.head_ref, l.mergeable, l.mergeable_state, l.url, l.pr_updated_at, l.last_seen_at,
        m.state AS metric_state, m.merged_at, (bp.number IS NOT NULL) AS is_bot_pr
      FROM pull_request_links l
      LEFT JOIN pr_lifecycle_metrics m ON m.repository_id=l.repository_id AND m.pr_number=l.pr_number
      LEFT JOIN bot_pull_requests bp ON bp.repository_id=l.repository_id AND bp.number=l.pr_number
      WHERE l.repository_id=${repositoryId} AND l.issue_number=${issueNumber}
      ORDER BY CASE l.state WHEN 'open' THEN 0 WHEN 'merged' THEN 1 ELSE 2 END, l.last_seen_at DESC, l.pr_number DESC
      LIMIT ${linkedPullRequestLimit}`,
    sql`SELECT DISTINCT ON (p.number) p.number AS pr_number, p.branch, p.sha,
        ps.head_sha AS state_head_sha, ps.updated_at AS state_updated_at,
        o.title AS board_title, o.github_state AS board_state, o.draft AS board_draft, o.last_seen AS board_last_seen,
        m.title AS metric_title, m.state AS metric_state, m.is_draft AS metric_draft, m.author_login AS metric_author,
        m.additions, m.deletions, m.changed_files, m.head_sha AS metric_head_sha, m.base_ref, m.head_ref,
        m.mergeable_state, m.updated_at AS metric_updated_at, m.merged_at, m.closed_at,
        r.full_name, t.updated_at AS task_updated_at
      FROM board_issue_tasks t
      JOIN bot_pull_requests p ON p.source_task_id=t.task_id AND p.repository_id=t.repository_id
      JOIN repositories r ON r.id=p.repository_id
      LEFT JOIN bot_pr_states ps ON ps.repository_id=p.repository_id AND ps.number=p.number
      LEFT JOIN board_objects o ON o.repository_id=p.repository_id AND o.object_type='pr' AND o.object_number=p.number
      LEFT JOIN pr_lifecycle_metrics m ON m.repository_id=p.repository_id AND m.pr_number=p.number
      WHERE t.repository_id=${repositoryId} AND t.object_number=${issueNumber} AND t.role_kind='development'
        AND NOT EXISTS (
          SELECT 1 FROM pull_request_links l
          WHERE l.repository_id=p.repository_id AND l.issue_number=${issueNumber} AND l.pr_number=p.number
        )
      ORDER BY p.number DESC, t.updated_at DESC
      LIMIT ${linkedPullRequestLimit}`,
  ]);

  const closingTotal = Number(counted?.n ?? 0);
  const oldClosing = oldRows(closingRows);
  const oldBotOnly = oldRows(botOnlyRows);
  const total = closingTotal + oldBotOnly.length;
  if (!total) return { pull_requests: [], total: 0, truncated: false };

  const rawCards: Omit<LinkedPullRequestCard, 'checks'>[] = oldClosing.map(row => {
    const mergedAt = row.merged_at ? String(row.merged_at) : null;
    const state: 'open' | 'merged' | 'closed' =
      row.state === 'merged' || row.metric_state === 'merged' || mergedAt ? 'merged'
        : row.state === 'closed' || row.metric_state === 'closed' ? 'closed' : 'open';
    return {
      number: Number(row.pr_number),
      title: String(row.title || ''),
      state,
      draft: Number(row.draft) === 1,
      author: row.author_login ? String(row.author_login) : null,
      additions: Number(row.additions ?? 0),
      deletions: Number(row.deletions ?? 0),
      changed_files: Number(row.changed_files ?? 0),
      head_sha: row.head_sha ? String(row.head_sha) : null,
      base_ref: row.base_ref ? String(row.base_ref) : null,
      head_ref: row.head_ref ? String(row.head_ref) : null,
      mergeable: row.mergeable === null || row.mergeable === undefined ? null : Number(row.mergeable) === 1,
      mergeable_state: row.mergeable_state ? String(row.mergeable_state) : null,
      url: String(row.url || ''),
      linked_by: 'closing_keyword' as const,
      ...(row.is_bot_pr ? { is_bot_pr: true } : {}),
      ...(mergedAt ? { merged_at: mergedAt } : {}),
      updated_at: String(row.pr_updated_at || row.last_seen_at),
    };
  });

  const seenNumbers = new Set(rawCards.map(c => c.number));
  for (const row of oldBotOnly) {
    const num = Number(row.pr_number);
    if (seenNumbers.has(num)) continue;
    seenNumbers.add(num);
    const mergedAt = row.merged_at ? String(row.merged_at) : null;
    const state: 'open' | 'merged' | 'closed' =
      row.metric_state === 'merged' || mergedAt ? 'merged'
        : row.metric_state === 'closed' || row.board_state === 'closed' ? 'closed' : 'open';
    const fullName = String(row.full_name || '');
    const stateHeadSha = typeof row.state_head_sha === 'string' && sha40.test(row.state_head_sha) ? row.state_head_sha : null;
    const metricHeadSha = typeof row.metric_head_sha === 'string' && sha40.test(row.metric_head_sha) ? row.metric_head_sha : null;
    const botSha = typeof row.sha === 'string' && sha40.test(row.sha) ? row.sha : null;
    const headSha = stateHeadSha && metricHeadSha
      ? (String(row.metric_updated_at || '') > String(row.state_updated_at || '') ? metricHeadSha : stateHeadSha)
      : (stateHeadSha || metricHeadSha || botSha);
    const mergeableState = row.mergeable_state ? String(row.mergeable_state) : null;
    const mergeable = mergeableState === 'clean' || mergeableState === 'unstable' || mergeableState === 'has_hooks'
      ? true
      : mergeableState === 'dirty' ? false : null;
    rawCards.push({
      number: num,
      title: String(row.metric_title || row.board_title || ''),
      state,
      draft: row.metric_draft !== null && row.metric_draft !== undefined ? Number(row.metric_draft) === 1 : Number(row.board_draft) === 1,
      author: row.metric_author ? String(row.metric_author) : null,
      additions: row.additions === null || row.additions === undefined ? null : Number(row.additions),
      deletions: row.deletions === null || row.deletions === undefined ? null : Number(row.deletions),
      changed_files: row.changed_files === null || row.changed_files === undefined ? null : Number(row.changed_files),
      head_sha: headSha,
      base_ref: row.base_ref ? String(row.base_ref) : null,
      head_ref: row.head_ref ? String(row.head_ref) : (row.branch ? String(row.branch) : null),
      mergeable,
      mergeable_state: mergeableState,
      url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${num}` : '',
      linked_by: 'bot_source_issue',
      is_bot_pr: true,
      ...(mergedAt ? { merged_at: mergedAt } : {}),
      updated_at: String(row.metric_updated_at || row.board_last_seen || row.task_updated_at || ''),
    });
  }

  const stateOrder = (s: 'open' | 'merged' | 'closed') => (s === 'open' ? 0 : s === 'merged' ? 1 : 2);
  rawCards.sort((a, b) => stateOrder(a.state) - stateOrder(b.state)
    || String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    || b.number - a.number);
  const limited = rawCards.slice(0, linkedPullRequestLimit);

  const shas: { repoId: string; sha: string }[] = [];
  for (const card of limited) if (typeof card.head_sha === 'string' && sha40.test(card.head_sha)) shas.push({ repoId: repositoryId, sha: card.head_sha });
  const checks = await checkSummaries(sql, shas);
  const pull_requests: LinkedPullRequestCard[] = limited.map(card => ({
    ...card,
    checks: card.head_sha ? (checks.get(`${repositoryId}:${card.head_sha}`) ?? null) : null,
  }));
  return { pull_requests, total, truncated: total > pull_requests.length };
}

/** Issues linked to one PR via closing keywords (`pull_request_links`) and/or a bot PR's recorded source Issue. */
export async function pullRequestLinkedIssuesForDetail(
  store: Store,
  repositoryId: string,
  prNumber: number,
  fullName: string,
  sourceIssueNumber: number | null,
): Promise<LinkedIssueCard[]> {
  const sql = store.pg.sql;
  const rows = oldRows(await sql`SELECT l.issue_number, o.title
    FROM pull_request_links l
    LEFT JOIN board_objects o ON o.repository_id=l.repository_id AND o.object_type='issue' AND o.object_number=l.issue_number
    WHERE l.repository_id=${repositoryId} AND l.pr_number=${prNumber}
    ORDER BY l.issue_number ASC`);
  const validRepo = /^[\w.-]+\/[\w.-]+$/.test(fullName);
  const byNumber = new Map<number, LinkedIssueCard>();
  for (const r of rows) {
    const num = Number(r.issue_number);
    byNumber.set(num, {
      number: num,
      title: r.title ? String(r.title) : null,
      url: validRepo ? `https://github.com/${fullName}/issues/${num}` : null,
      linked_by: 'closing_keyword',
    });
  }
  if (sourceIssueNumber && Number.isSafeInteger(sourceIssueNumber) && sourceIssueNumber > 0 && !byNumber.has(sourceIssueNumber)) {
    const [obj] = oldRows(await sql`SELECT title FROM board_objects
      WHERE repository_id=${repositoryId} AND object_type='issue' AND object_number=${sourceIssueNumber}`);
    byNumber.set(sourceIssueNumber, {
      number: sourceIssueNumber,
      title: obj?.title ? String(obj.title) : null,
      url: validRepo ? `https://github.com/${fullName}/issues/${sourceIssueNumber}` : null,
      linked_by: 'bot_source_issue',
    });
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}
