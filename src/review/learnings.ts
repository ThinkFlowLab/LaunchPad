import type { Store } from '../storage/database.js';
import { fail, fields, randomId, type Json } from '../core/security.js';
import { repository, type Actor } from '../app/auth.js';
import { memoryAuthorize } from '../memory/access.js';
import { githubMaintainer, principalMaintainer } from '../github/merge-policy.js';
import { resolveBotIdentity } from '../github/identity.js';
import { GitHub } from '../github/client.js';
import { Redactor } from '../agent/common.js';
import { readRepository } from '../tasks/repo/reads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import {
  MAX_SCOPES, MAX_SUMMARY, cleanText, clip, extractReviewLearning, normalizeLearningScope, normalizeScopes,
  reviewLearningBodyCandidate, reviewLearningConfirmation, reviewLearningMode, reviewLearningRedline,
} from './learning-rules.js';

export {
  extractReviewLearning, normalizeLearningScope, reviewLearningBodyCandidate, reviewLearningBodyExplicit,
  reviewLearningMode, reviewLearningModes, reviewLearningRedline, type ReviewLearningMode,
} from './learning-rules.js';

const MAX_INJECTED = 4;
const MAX_INJECTION_CHARS = 1200;
const MAX_INJECTED_SUMMARY = 200;
const MAX_INJECTED_EXAMPLE = 140;
const MAX_INJECTED_SOURCE_URL = 300;
const MAX_INJECTED_SCOPE = 80;
const botMarker = /<!--\s*dept-bot[:-]/i;

// jsonb columns are read as text by the control-plane driver; accept either the JSON text or an already parsed array.
function scopeList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

// Trust is answered only from the platform's cached repository roles and mapped human project principals: never from
// author_association, which a fork author alone controls on their comments. Bots and unverified identities fail closed.
export async function trustedReviewLearningAuthor(store: Store, repositoryId: string, sender: any): Promise<boolean> {
  if (!sender || sender.type !== 'User') return false;
  const id = String(sender.id ?? '');
  if (!/^[1-9]\d*$/.test(id)) return false;
  const login = String(sender.login ?? '');
  if (/\[bot\]$/i.test(login)) return false;
  // The platform's own configured GitHub account (github_actors) is never a human maintainer, even when it has write access.
  const bot = await resolveBotIdentity(store, repositoryId);
  if (bot.bot_actor_id && id === bot.bot_actor_id) return false;
  if (bot.bot_login && login.toLowerCase() === bot.bot_login.toLowerCase()) return false;
  if (await githubMaintainer(store, repositoryId, id)) return true;
  const identities = await store.pg.sql`SELECT principal_id FROM external_identities
    WHERE provider='github' AND host='github.com' AND external_actor=${id} AND status='active'`;
  for (const identity of identities) {
    if (principalMaintainer(store, String(identity.principal_id), repositoryId)) return true;
  }
  return false;
}

/** Whether an issue_comment on a PR may carry a learning, so the webhook fetches the current PR to verify same-repo. */
export async function reviewLearningIssueCommentNeeded(store: Store, repositoryId: string, payload: Json): Promise<boolean> {
  const p = payload as any;
  if (p.action !== 'created' || !p.issue?.pull_request || p.action === 'edited') return false;
  if (p.issue?.state !== 'open' || p.issue?.draft === true) return false;
  if (p.sender?.type !== 'User') return false;
  if (typeof p.comment?.body !== 'string' || !reviewLearningBodyCandidate(p.comment.body)) return false;
  return trustedReviewLearningAuthor(store, repositoryId, p.sender);
}

function sameRepositoryPr(pr: any, repositoryId: string): boolean {
  if (!pr || !Number.isSafeInteger(Number(pr.number)) || Number(pr.number) < 1) return false;
  if (pr.state !== undefined && pr.state !== 'open') return false;
  const head = pr.head?.repo?.id, base = pr.base?.repo?.id;
  if (head === undefined || head === null || base === undefined || base === null) return false;
  return String(head) === String(repositoryId) && String(base) === String(repositoryId);
}

const rowView = (row: any): Json => ({
  id: String(row.id),
  summary: String(row.summary ?? ''),
  scope_paths: scopeList(row.scope_paths),
  positive_example: String(row.positive_example ?? ''),
  negative_example: String(row.negative_example ?? ''),
  source_pr_url: String(row.source_pr_url ?? ''),
  source_pr_number: row.source_pr_number === null || row.source_pr_number === undefined ? null : Number(row.source_pr_number),
  source_comment_url: String(row.source_comment_url ?? ''),
  source_actor: String(row.source_actor ?? ''),
  source_actor_id: String(row.source_actor_id ?? ''),
  source_mode: String(row.source_mode ?? 'confirm'),
  status: String(row.status ?? 'pending'),
  revision: Number(row.revision ?? 0),
  created_by: String(row.created_by ?? ''),
  updated_by: String(row.updated_by ?? ''),
  created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
  updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
  confirmed_at: row.confirmed_at ? (row.confirmed_at instanceof Date ? row.confirmed_at.toISOString() : String(row.confirmed_at)) : null,
  disabled_at: row.disabled_at ? (row.disabled_at instanceof Date ? row.disabled_at.toISOString() : String(row.disabled_at)) : null,
  deleted_at: row.deleted_at ? (row.deleted_at instanceof Date ? row.deleted_at.toISOString() : String(row.deleted_at)) : null,
  last_injected_at: row.last_injected_at ? (row.last_injected_at instanceof Date ? row.last_injected_at.toISOString() : String(row.last_injected_at)) : null,
  injection_count: Number(row.injection_count ?? 0),
});

export interface ReviewLearningEventResult { created: number; confirmed: number; id?: string; status?: string; summary?: string; notify?: { kind: 'direct_receipt'; prNumber: number; id: string; summary: string }; skipped?: string }

/**
 * Handles a trusted PR review reply/comment: activates pending candidates on a maintainer's confirmation, otherwise
 * extracts one candidate and stores it pending (or active for an explicit directive under the project's direct mode).
 * Returns without writing for external contributors, fork PRs, bots, non-matching text, denied topics and duplicates.
 */
export async function processReviewLearningEvent(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  currentPullRequest: Json | undefined,
  policy: Json | undefined,
): Promise<ReviewLearningEventResult> {
  const result: ReviewLearningEventResult = { created: 0, confirmed: 0 };
  if (!policy?.enabled) return { ...result, skipped: 'project_disabled' };
  const p = payload as any;
  let pr: any, body: string, rawBody: string, commentUrl: string, sourceEventKey: string, sourceId: string;
  if (event === 'pull_request_review_comment' && p.action === 'created') {
    pr = p.pull_request; rawBody = String(p.comment?.body ?? ''); body = cleanText(rawBody); commentUrl = String(p.comment?.html_url ?? '');
    sourceId = String(p.comment?.id ?? ''); sourceEventKey = `review_comment:${sourceId}`;
    if (!/^[1-9]\d*$/.test(sourceId)) return { ...result, skipped: 'invalid_source' };
  } else if (event === 'pull_request_review' && p.action === 'submitted') {
    pr = p.pull_request; rawBody = String(p.review?.body ?? ''); body = cleanText(rawBody); commentUrl = String(p.review?.html_url ?? '');
    sourceId = String(p.review?.id ?? ''); sourceEventKey = `review:${sourceId}`;
    if (!/^[1-9]\d*$/.test(sourceId)) return { ...result, skipped: 'invalid_source' };
  } else if (event === 'issue_comment' && p.action === 'created') {
    if (!p.issue?.pull_request) return { ...result, skipped: 'not_pr_comment' };
    pr = currentPullRequest; rawBody = String(p.comment?.body ?? ''); body = cleanText(rawBody); commentUrl = String(p.comment?.html_url ?? '');
    sourceId = String(p.comment?.id ?? ''); sourceEventKey = `issue_comment:${sourceId}`;
    if (!/^[1-9]\d*$/.test(sourceId)) return { ...result, skipped: 'invalid_source' };
    if (!pr) return { ...result, skipped: 'pr_not_loaded' };
  } else return { ...result, skipped: 'event_not_supported' };
  if (!sameRepositoryPr(pr, repositoryId)) return { ...result, skipped: 'fork_or_untrusted_pr' };
  // The marker is read from the raw body: cleanText strips HTML comments, so checking the cleaned body would never see it.
  if (p.sender?.type !== 'User' || botMarker.test(rawBody) || /\[bot\]$/i.test(String(p.sender?.login ?? ''))) return { ...result, skipped: 'not_human' };
  if (!await trustedReviewLearningAuthor(store, repositoryId, p.sender)) return { ...result, skipped: 'untrusted_author' };
  if (!body || !reviewLearningBodyCandidate(body)) return { ...result, skipped: 'no_candidate' };

  const senderLogin = String(p.sender.login ?? '');
  const senderId = String(p.sender.id);
  const prNumber = Number(pr.number);
  const prUrl = String(pr.html_url || p.issue?.html_url || '');
  // A plain confirmation from a maintainer activates the pending candidates from the same PR before considering a new one;
  // a negated/retracted phrase never confirms, and a reply naming explicit ids confirms only those candidates.
  const confirmation = reviewLearningConfirmation(body);
  if (confirmation === 'confirm') {
    const pending = await store.pg.sql`SELECT id FROM review_learnings WHERE repository_id=${repositoryId} AND source_pr_number=${prNumber}
      AND status='pending' AND deleted_at IS NULL ORDER BY created_at, id`;
    const explicitIds = [...body.matchAll(/(?:^|[^a-f0-9])([a-f0-9]{24,64})(?=$|[^a-f0-9])/gi)].map(match => match[1]!);
    if (pending.length) {
      const now = new Date().toISOString();
      let confirmed = 0;
      for (const row of pending) {
        if (explicitIds.length && !explicitIds.includes(String(row.id))) continue;
        const [updated] = await store.pg.sql`UPDATE review_learnings SET status='active', confirmed_at=${now}, disabled_at=NULL,
          updated_at=${now}, updated_by=${'github:' + senderLogin}, revision=revision+1
          WHERE id=${String(row.id)} AND status='pending' AND deleted_at IS NULL RETURNING id`;
        if (!updated) continue;
        confirmed++;
        store.audit('github:' + senderLogin, 'review_learning.confirmed', String(row.id), repositoryId);
      }
      if (confirmed) return { ...result, confirmed };
    }
  }
  // A negated confirmation is a refusal, not a new candidate: never fall through to extraction for it.
  if (confirmation === 'negated') return { ...result, skipped: 'confirm_negated' };

  const extracted = extractReviewLearning(body, p.comment?.path);
  if (!extracted) return { ...result, skipped: 'no_candidate_or_redline' };
  if (reviewLearningRedline(extracted.summary + '\n' + extracted.positive_example + '\n' + extracted.negative_example, extracted.scopes)) {
    return { ...result, skipped: 'redline' };
  }
  const mode = reviewLearningMode(policy.review_learning_mode);
  const status = extracted.directive && mode === 'direct' ? 'active' : 'pending';
  const id = randomId(), now = new Date().toISOString(), actor = 'github:' + senderLogin;
  const inserted = await store.pg.sql`INSERT INTO review_learnings
    (id, repository_id, summary, scope_paths, positive_example, negative_example, source_pr_url, source_pr_number, source_comment_url,
     source_actor, source_actor_id, source_mode, source_event_key, status, revision, created_by, updated_by, created_at, updated_at, confirmed_at)
    VALUES (${id}, ${repositoryId}, ${extracted.summary}, ${JSON.stringify(extracted.scopes)}::jsonb, ${extracted.positive_example},
      ${extracted.negative_example}, ${prUrl}, ${prNumber}, ${commentUrl}, ${senderLogin}, ${senderId}, ${mode}, ${sourceEventKey}, ${status},
      0, ${actor}, ${actor}, ${now}, ${now}, ${status === 'active' ? now : null})
    ON CONFLICT (repository_id, source_event_key) WHERE source_event_key <> '' DO NOTHING RETURNING id`;
  if (!inserted.length) return { ...result, skipped: 'duplicate' };
  store.audit(actor, status === 'active' ? 'review_learning.created' : 'review_learning.candidate_created', id, repositoryId);
  const notify = status === 'active' ? { kind: 'direct_receipt' as const, prNumber, id, summary: extracted.summary } : undefined;
  return { created: 1, confirmed: 0, id, status, summary: extracted.summary, ...(notify ? { notify } : {}) };
}

/** Posts a best-effort GitHub reply confirming a direct-written learning, so the maintainer sees it took effect. */
export async function postReviewLearningReceipt(
  store: Store,
  repositoryId: string,
  notify: { kind: 'direct_receipt'; prNumber: number; id: string; summary: string },
  githubUrl?: string,
): Promise<boolean> {
  if (!Number.isSafeInteger(notify.prNumber) || notify.prNumber < 1 || !/^[a-z0-9]{24,64}$/i.test(notify.id)) return false;
  const repository = await readRepository(store, repositoryId);
  if (!repository) return false;
  const github = new GitHub(store, repository, new Redactor(), async () => {}, githubUrl);
  try {
    await github.connect(false, undefined, { issues: 'write' }, false);
    const body = `已按维护者的显式指令将这条项目检视偏好直写为生效：「${clip(notify.summary, 300)}」\n\n可在项目知识页「检视偏好」中查看、编辑或停用。\n\n<!-- dept-bot-learning:${notify.id} -->`;
    await github.request('POST', github.path(`/issues/${notify.prNumber}/comments`), { body });
    store.audit('system', 'review_learning.receipt_posted', notify.id, repositoryId);
    return true;
  } catch {
    store.audit('system', 'review_learning.receipt_failed', notify.id, repositoryId);
    return false;
  } finally {
    if (github.token) await github.revokeTokens('review-learning-receipt').catch(() => {});
  }
}

const stopWords = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'these', 'those', 'you', 'your', 'are', 'was', 'were', 'not', 'but',
  'have', 'has', 'had', 'will', 'would', 'should', 'could', 'can', 'may', 'might', 'must', 'into', 'onto', 'when', 'where',
  'which', 'what', 'who', 'why', 'how', 'all', 'any', 'our', 'out', 'per', 'via', 'use', 'used', 'using', 'src', 'test', 'tests',
  'file', 'files', 'code', 'pr', 'issue', 'fix', 'fixes', 'add', 'adds', 'update', 'updates',
]);
function keywords(value: string): Set<string> {
  const tokens = new Set<string>();
  const text = value.toLowerCase();
  for (const match of text.matchAll(/[a-z0-9_]{3,}/g)) {
    if (!stopWords.has(match[0])) tokens.add(match[0]);
  }
  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    if (run.length <= 4) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}
function overlap(source: Set<string>, target: Set<string>): number {
  let count = 0;
  for (const token of source) if (target.has(token)) count++;
  return count;
}
function scopeMatches(scope: string, paths: string[]): boolean {
  if (scope.endsWith('/')) return paths.some(path => path === scope.slice(0, -1) || path.startsWith(scope));
  return paths.some(path => path === scope || path.startsWith(scope + '/'));
}

export interface ReviewLearningsForInjection {
  version: 1;
  learnings: Json[];
}
/**
 * Selects the active, relevant, non-denied learnings for one PR review: scoped rows need a matching changed path, global
 * rows need keyword overlap with the PR title/paths. The result is capped by count and serialized length so a review
 * prompt never receives a project-wide dump. Selected rows record their injection count and time.
 */
export async function reviewLearningsForInjection(
  store: Store,
  repositoryId: string,
  input: { paths?: unknown; text?: unknown },
): Promise<ReviewLearningsForInjection> {
  const paths = (Array.isArray(input.paths) ? input.paths : [])
    .map(value => normalizeLearningScope(String(value ?? '')))
    .filter((path): path is string => !!path && !path.endsWith('/'));
  const targetKeywords = keywords(String(input.text ?? '') + '\n' + paths.join('\n'));
  let rows: any[];
  try {
    rows = await store.pg.sql`SELECT * FROM review_learnings WHERE repository_id=${repositoryId}
      AND status='active' AND deleted_at IS NULL ORDER BY updated_at DESC, id`;
  } catch (error) {
    // The table arrives with migration 0055; a test fixture that opens an older snapshot simply has no learnings.
    if ((error as any)?.code === '42P01') return { version: 1, learnings: [] };
    throw error;
  }
  const candidates: { row: any; score: number; pathHits: number; keywordHits: number }[] = [];
  for (const row of rows) {
    const scopes = scopeList(row.scope_paths);
    const text = [row.summary, row.positive_example, row.negative_example].map(String).join('\n');
    if (reviewLearningRedline(text, scopes)) {
      const now = new Date().toISOString();
      await store.pg.sql`UPDATE review_learnings SET status='disabled', disabled_at=${now}, updated_at=${now},
        updated_by='system:redline', revision=revision+1 WHERE id=${String(row.id)} AND status='active' AND deleted_at IS NULL`;
      store.audit('system', 'review_learning.redline_blocked', String(row.id), repositoryId);
      continue;
    }
    const pathHits = scopes.length ? scopes.filter((scope: string) => { const normalized = normalizeLearningScope(scope); return normalized ? scopeMatches(normalized, paths) : false; }).length : 0;
    if (scopes.length && pathHits === 0) continue;
    const keywordHits = overlap(keywords(text), targetKeywords);
    if (!scopes.length && keywordHits === 0) continue;
    candidates.push({ row, pathHits, keywordHits, score: pathHits * 100 + keywordHits * 10 });
  }
  candidates.sort((a, b) => b.score - a.score || new Date(b.row.updated_at ?? 0).getTime() - new Date(a.row.updated_at ?? 0).getTime() || String(a.row.id).localeCompare(String(b.row.id)));
  const learnings: Json[] = [], ids: string[] = [];
  const fits = (item: Json) => JSON.stringify({ version: 1, learnings: [...learnings, item] }).length <= MAX_INJECTION_CHARS;
  for (const { row } of candidates) {
    if (learnings.length >= MAX_INJECTED) break;
    const base: Json = {
      id: String(row.id),
      summary: clip(row.summary, MAX_INJECTED_SUMMARY),
      scope_paths: scopeList(row.scope_paths).slice(0, MAX_SCOPES).map(scope => clip(scope, MAX_INJECTED_SCOPE)),
      source_pr_url: clip(row.source_pr_url, MAX_INJECTED_SOURCE_URL),
    };
    let item: Json = { ...base };
    if (row.positive_example) item.positive_example = clip(row.positive_example, MAX_INJECTED_EXAMPLE);
    if (row.negative_example) item.negative_example = clip(row.negative_example, MAX_INJECTED_EXAMPLE);
    if (!fits(item)) {
      item = { ...base };
      if (!fits(item)) item = { ...item, scope_paths: (item.scope_paths as string[]).slice(0, 2), source_pr_url: clip(item.source_pr_url, 120) };
      if (!fits(item)) item = { ...item, summary: clip(item.summary, 120), scope_paths: (item.scope_paths as string[]).slice(0, 1), source_pr_url: '' };
    }
    if (!fits(item)) continue;
    learnings.push(item); ids.push(String(row.id));
  }
  if (ids.length) {
    await store.pg.sql`UPDATE review_learnings SET injection_count=injection_count+1, last_injected_at=now()
      WHERE id=ANY(${ids}::text[])`;
  }
  return { version: 1, learnings };
}

const learningNotFound = () => fail(404, 'review_learning_not_found');
const revisionConflict = () => fail(409, 'review_learning_revision_conflict');

/** Console API for a project's review learnings: list, edit, confirm, disable, enable and soft-delete with revision checks. */
export async function reviewLearningsApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/review-learnings(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return;
  const repo = match[1]!, rawId = match[2];
  repository(store, user, repo);
  const access = { actor: user.context! };
  memoryAuthorize(access, repo, false);
  const canWrite = () => {
    try { memoryAuthorize(access, repo, true); return true; }
    catch (error) { if ((error as any).code === 'capability_forbidden') return false; throw error; }
  };
  const writable = canWrite();
  const mode = reviewLearningMode((await readPolicy(store, repo))?.review_learning_mode);
  if (!rawId) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const rows = await store.pg.sql`SELECT * FROM review_learnings WHERE repository_id=${repo} AND deleted_at IS NULL
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, created_at DESC, id DESC`;
    return { learnings: rows.map(rowView), mode, can_write: writable };
  }
  let id: string;
  try { id = decodeURIComponent(rawId); } catch { return fail(400, 'invalid_review_learning_id'); }
  if (!/^[a-f0-9]{24,64}$/.test(id)) return learningNotFound();
  if (method === 'DELETE') {
    memoryAuthorize(access, repo, true);
    fields(input, ['expected_revision']);
    if (!Number.isSafeInteger(input.expected_revision) || Number(input.expected_revision) < 0) fail(400, 'invalid_review_learning_revision');
    const result = await store.pg.transaction(async sql => {
      const [row] = await sql`SELECT * FROM review_learnings WHERE id=${id} AND repository_id=${repo} AND deleted_at IS NULL FOR UPDATE`;
      if (!row) return fail(404, 'review_learning_not_found');
      if (Number(row.revision) !== Number(input.expected_revision)) return revisionConflict();
      const now = new Date().toISOString();
      const [updated] = await sql`UPDATE review_learnings SET deleted_at=${now}, updated_at=${now}, updated_by=${user.id},
        revision=revision+1 WHERE id=${id} AND repository_id=${repo} RETURNING *`;
      return updated;
    });
    store.audit(user.id, 'review_learning.deleted', id, repo);
    return { learning: { ...rowView(result), deleted: true } };
  }
  if (method !== 'PATCH' && method !== 'PUT') return fail(405, 'method_not_allowed');
  memoryAuthorize(access, repo, true);
  fields(input, ['expected_revision', 'action', 'summary', 'scope_paths', 'positive_example', 'negative_example']);
  if (!Number.isSafeInteger(input.expected_revision) || Number(input.expected_revision) < 0) fail(400, 'invalid_review_learning_revision');
  const action = input.action === undefined ? 'edit' : String(input.action);
  if (!['edit', 'confirm', 'enable', 'disable'].includes(action)) fail(400, 'invalid_review_learning_action');
  if (action === 'edit') {
    if (input.summary === undefined && input.scope_paths === undefined && input.positive_example === undefined && input.negative_example === undefined) {
      fail(400, 'invalid_review_learning');
    }
    if (input.summary !== undefined && (typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > MAX_SUMMARY)) fail(400, 'invalid_review_learning_summary');
    if (input.positive_example !== undefined && (typeof input.positive_example !== 'string' || input.positive_example.length > 500)) fail(400, 'invalid_review_learning_example');
    if (input.negative_example !== undefined && (typeof input.negative_example !== 'string' || input.negative_example.length > 500)) fail(400, 'invalid_review_learning_example');
    if (input.scope_paths !== undefined) {
      const scopes = normalizeScopes(input.scope_paths);
      if (!scopes) fail(400, 'invalid_review_learning_scope');
    }
  }
  const result = await store.pg.transaction(async sql => {
    const [row] = await sql`SELECT * FROM review_learnings WHERE id=${id} AND repository_id=${repo} AND deleted_at IS NULL FOR UPDATE`;
    if (!row) return fail(404, 'review_learning_not_found');
    if (Number(row.revision) !== Number(input.expected_revision)) return revisionConflict();
    const now = new Date().toISOString();
    let summary = String(row.summary ?? ''), scopes = scopeList(row.scope_paths);
    let positive = String(row.positive_example ?? ''), negative = String(row.negative_example ?? '');
    let status = String(row.status ?? 'pending');
    let auditAction: 'review_learning.edited' | 'review_learning.confirmed' | 'review_learning.disabled' = 'review_learning.edited';
    if (action === 'edit') {
      if (input.summary !== undefined) summary = cleanText(input.summary);
      if (input.positive_example !== undefined) positive = cleanText(input.positive_example);
      if (input.negative_example !== undefined) negative = cleanText(input.negative_example);
      if (input.scope_paths !== undefined) {
        const normalized = normalizeScopes(input.scope_paths);
        if (!normalized) fail(400, 'invalid_review_learning_scope');
        scopes = normalized ?? [];
      }
      const redline = reviewLearningRedline([summary, positive, negative].join('\n'), scopes);
      if (redline) fail(400, 'review_learning_redline', redline);
    } else if (action === 'confirm' || action === 'enable') {
      if (['pending', 'disabled'].includes(status)) {
        status = 'active'; auditAction = 'review_learning.confirmed';
      } else { fail(409, 'review_learning_state_conflict'); }
    } else if (action === 'disable') {
      if (['pending', 'active'].includes(status)) {
        status = 'disabled'; auditAction = 'review_learning.disabled';
      } else { fail(409, 'review_learning_state_conflict'); }
    }
    const [updated] = await sql`UPDATE review_learnings SET summary=${summary}, scope_paths=${JSON.stringify(scopes)}::jsonb,
      positive_example=${positive}, negative_example=${negative}, status=${status},
      confirmed_at=${status === 'active' ? (action === 'edit' ? row.confirmed_at ?? now : now) : row.confirmed_at},
      disabled_at=${status === 'disabled' ? now : status === 'active' ? null : row.disabled_at},
      updated_at=${now}, updated_by=${user.id}, revision=revision+1 WHERE id=${id} AND repository_id=${repo} RETURNING *`;
    return { updated, auditAction };
  });
  if (!result) return fail(404, 'review_learning_not_found');
  const updated = result.updated as any;
  store.audit(user.id, result.auditAction, id, repo);
  return { learning: rowView(updated) };
}
