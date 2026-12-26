import { Redactor, TaskError } from '../agent/common.js';
import { publicText, registeredRedactor } from '../core/redaction.js';
import { randomId, type Json } from '../core/security.js';
import { GitHub } from '../github/client.js';
import { HEX40 } from '../github/git-push.js';
import { resolveBotIdentity, type BotIdentity } from '../github/identity.js';
import { resolvedCommentDetails } from '../github/inline-comment.js';
import { blockingReviewDismissMessage, reviewLanguage } from '../github/text.js';
import { readPolicy } from '../projects/repo/configuration.js';
import type { Store } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { readRepository } from '../tasks/repo/reads.js';
import { CODE_REVIEW_CHECK_NAME, normalizeReviewCheckName, overrideCodeReviewCheckRun } from './check-run.js';

const MAX_WAIVED_FINDINGS = 30;
const MAX_REASON_CHARS = 1000;
const MAX_REVIEW_THREAD_PAGES = 20;

export interface WaivedFindingSummary {
  finding_ref: string;
  comment_id: number | null;
  severity: string | null;
  rule_id: string | null;
  path: string | null;
  title: string;
  body_excerpt: string;
}

export interface PrReviewHumanWaiver {
  id: string;
  repository_id: string;
  pr_number: number;
  head_sha: string;
  review_id: number;
  delivery_id: string;
  actor_login: string;
  actor_github_id: string;
  dismissed_by_author: boolean;
  reason: string;
  waived_findings: WaivedFindingSummary[];
  check_run_id: number | null;
  check_run_name: string;
  dismissed_review_ids: number[];
  resolved_comment_ids: number[];
  created_at: string;
}

export interface HumanReviewDismissalResult {
  handled: boolean;
  skipped?: string;
  waiver_id?: string;
  check_run_id?: number;
  check_run_skipped?: string;
  dismissed_by_author?: boolean;
  dismissed_review_ids?: number[];
  resolved_comment_ids?: number[];
  waived_findings_count?: number;
}

function parseJsonArray<T = unknown>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
  } catch {
    return null;
  }
}

function isRepoBotUser(user: any, bot: BotIdentity): boolean {
  if (!user || typeof user !== 'object') return false;
  const userId = user.id != null ? String(user.id).trim() : '';
  const login = typeof user.login === 'string' ? user.login.trim().toLowerCase() : '';
  if (bot.bot_actor_id && /^[1-9]\d*$/.test(userId)) {
    return userId === bot.bot_actor_id;
  }
  if (bot.bot_login && login) {
    return login === bot.bot_login.toLowerCase();
  }
  return false;
}

function isHumanSender(sender: any, bot: BotIdentity): { ok: true; id: string; login: string } | { ok: false; reason: string } {
  if (!sender || typeof sender !== 'object') return { ok: false, reason: 'missing_sender' };
  if (sender.type !== 'User') return { ok: false, reason: 'sender_not_user' };
  const id = String(sender.id ?? '').trim();
  const login = typeof sender.login === 'string' ? sender.login.trim() : '';
  if (!/^[1-9]\d*$/.test(id) || !login) return { ok: false, reason: 'invalid_sender' };
  if (/\[bot\]$/i.test(login)) return { ok: false, reason: 'sender_is_bot' };
  if (bot.bot_actor_id && id === bot.bot_actor_id) return { ok: false, reason: 'sender_is_repo_bot' };
  if (bot.bot_login && login.toLowerCase() === bot.bot_login.toLowerCase()) return { ok: false, reason: 'sender_is_repo_bot' };
  return { ok: true, id, login };
}

type PriorStateCheck = 'changes_requested' | 'other' | 'unknown';

function classifyPriorState(raw: unknown): PriorStateCheck {
  const state = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!state || state === 'dismissed') return 'unknown';
  if (state === 'changes_requested' || state === 'request_changes') return 'changes_requested';
  return 'other';
}

function extractPayloadDismissalReason(payload: any): string {
  for (const candidate of [
    payload?.dismissal_message,
    payload?.dismissed_review?.dismissal_message,
    payload?.review?.dismissal_message,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

async function lookupLocalReviewPriorState(
  store: Store,
  repositoryId: string,
  prNumber: number,
  reviewId: number,
): Promise<PriorStateCheck> {
  try {
    const effects = await store.pg.sql`
      SELECT e.request, e.response
      FROM github_effects e
      JOIN tasks t ON t.id = e.task_id
      WHERE t.repository_id = ${repositoryId}
        AND t.object_number = ${prNumber}
        AND e.kind = 'review'
        AND e.state = 'sent'
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT 50
    `;
    for (const row of effects) {
      const response = parseJsonObject(row.response);
      if (!response || Number(response.id) !== reviewId) continue;
      const request = parseJsonObject(row.request);
      const fromRequest = classifyPriorState(request?.event);
      if (fromRequest !== 'unknown') return fromRequest;
      const fromResponse = classifyPriorState(response.state);
      if (fromResponse !== 'unknown') return fromResponse;
    }
  } catch { /* ignore local lookup failure */ }

  try {
    const events = await store.pg.sql`
      SELECT event_type, meta
      FROM pr_lifecycle_events
      WHERE repository_id = ${repositoryId}
        AND pr_number = ${prNumber}
        AND event_type IN ('human_changes_requested', 'human_approved', 'bot_approved', 'human_review_commented')
      ORDER BY occurred_at DESC, seq DESC
      LIMIT 100
    `;
    for (const row of events) {
      const meta = parseJsonObject(row.meta);
      if (!meta || Number(meta.review_id) !== reviewId) continue;
      const fromMeta = classifyPriorState(meta.review_state);
      if (fromMeta !== 'unknown') return fromMeta;
      const eventType = String(row.event_type || '');
      if (eventType === 'human_changes_requested') return 'changes_requested';
      if (eventType === 'human_approved' || eventType === 'bot_approved' || eventType === 'human_review_commented') return 'other';
    }
  } catch { /* ignore if metrics table unavailable */ }

  return 'unknown';
}

async function lookupLiveDismissalDetails(
  github: GitHub,
  prNumber: number,
  reviewId: number,
): Promise<{ priorState: PriorStateCheck; reason: string }> {
  const [owner, name] = github.fullName.split('/');
  if (owner && name) {
    try {
      const data = await github.graphql(
        `query($owner:String!,$name:String!,$number:Int!){
          repository(owner:$owner,name:$name){
            pullRequest(number:$number){
              timelineItems(last:20,itemTypes:[REVIEW_DISMISSED_EVENT]){
                nodes{
                  ... on ReviewDismissedEvent{
                    dismissalMessage
                    previousReviewState
                    review{ databaseId }
                  }
                }
              }
            }
          }
        }`,
        { owner, name, number: prNumber },
      );
      const nodes = Array.isArray(data?.repository?.pullRequest?.timelineItems?.nodes)
        ? data.repository.pullRequest.timelineItems.nodes
        : [];
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        if (!node || Number(node.review?.databaseId) !== reviewId) continue;
        return {
          priorState: classifyPriorState(node.previousReviewState),
          reason: typeof node.dismissalMessage === 'string' ? node.dismissalMessage.trim() : '',
        };
      }
    } catch { /* best-effort; fall back to REST timeline */ }
  }

  try {
    const timeline = await github.request(
      'GET',
      github.path(`/issues/${prNumber}/timeline?per_page=100`),
      undefined,
      true,
    );
    if (Array.isArray(timeline)) {
      for (let i = timeline.length - 1; i >= 0; i--) {
        const ev = timeline[i];
        if (!ev || ev.event !== 'review_dismissed') continue;
        if (Number(ev.dismissed_review?.review_id) !== reviewId) continue;
        return {
          priorState: classifyPriorState(ev.dismissed_review?.state),
          reason: typeof ev.dismissed_review?.dismissal_message === 'string'
            ? ev.dismissed_review.dismissal_message.trim()
            : '',
        };
      }
    }
  } catch { /* best-effort */ }

  return { priorState: 'unknown', reason: '' };
}

async function findExistingCheckRunHint(
  store: Store,
  repositoryId: string,
  prNumber: number,
  headSha: string,
): Promise<{ checkName: string; existingCheckRunId: number | null }> {
  try {
    const rows = await store.pg.sql`
      SELECT input
      FROM tasks
      WHERE repository_id = ${repositoryId}
        AND object_number = ${prNumber}
        AND head_sha = ${headSha}
        AND kind IN ('review.pr', 'task.request')
      ORDER BY created_at DESC, id DESC
      LIMIT 5
    `;
    for (const row of rows) {
      const parsed = (() => { try { return taskInput(store, row.input); } catch { return null; } })();
      const run = parsed?.review_check_run;
      if (!run || typeof run !== 'object') continue;
      if (String(run.head_sha || '').toLowerCase() !== headSha) continue;
      const checkName = (() => {
        try { return normalizeReviewCheckName(run.check_name); } catch { return CODE_REVIEW_CHECK_NAME; }
      })();
      const id = Number.isSafeInteger(Number(run.id)) && Number(run.id) > 0 ? Number(run.id) : null;
      return { checkName, existingCheckRunId: id };
    }
  } catch { /* fall back to default check name */ }
  return { checkName: CODE_REVIEW_CHECK_NAME, existingCheckRunId: null };
}

async function listOpenReviewThreads(
  github: GitHub,
  prNumber: number,
): Promise<Map<number, { id: string; isResolved: boolean }>> {
  const [owner, name] = github.fullName.split('/');
  const threads = new Map<number, { id: string; isResolved: boolean }>();
  if (!owner || !name) return threads;
  let after: string | null = null;
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page++) {
    const data = await github.graphql(
      `query($owner:String!,$name:String!,$number:Int!,$after:String){
        repository(owner:$owner,name:$name){
          pullRequest(number:$number){
            reviewThreads(first:100,after:$after){
              pageInfo{ hasNextPage endCursor }
              nodes{ id isResolved comments(first:1){ nodes{ databaseId } } }
            }
          }
        }
      }`,
      { owner, name, number: prNumber, after },
    );
    const list = data?.repository?.pullRequest?.reviewThreads;
    for (const node of list?.nodes || []) {
      const first = node?.comments?.nodes?.[0]?.databaseId;
      if (Number.isSafeInteger(first)) {
        threads.set(Number(first), { id: String(node.id), isResolved: node.isResolved === true });
      }
    }
    if (!list?.pageInfo?.hasNextPage) break;
    after = list.pageInfo.endCursor;
  }
  return threads;
}

function isTransientGitHubError(error: unknown): boolean {
  if (!(error instanceof TaskError)) return false;
  return error.state === 'retry_wait' || [
    'github_rate_limited',
    'github_http_408',
    'github_http_429',
    'github_unavailable',
    'github_response_unknown',
  ].includes(error.code);
}

/**
 * Handles GitHub's native `pull_request_review` (`action === "dismissed"`) webhook on the high-priority
 * `:interactive` lane without invoking an LLM:
 * - Follows GitHub's native Dismiss review permission (no conflicting control-plane gate and never re-posts a review).
 * - Strictly requires the dismissed review to belong to this repo's bot account, originally have state
 *   `CHANGES_REQUESTED`, and be dismissed by a human user (`sender.type === "User"`, excluding the bot itself
 *   and any other bot).
 * - Immediately updates `launchpad/code-review` on the current PR `head_sha` to `conclusion: "success"`,
 *   transparently naming the actor (distinguishing PR-author self-dismissal from reviewer dismissal), dismissal
 *   reason, and waived blocking findings.
 * - Best-effort dismisses any remaining active bot `CHANGES_REQUESTED` reviews on the PR and resolves open
 *   bot top-level blocking inline threads.
 * - Persists the waiver in `pr_review_human_waivers`, updates `pr_ai_review_findings.dismissed_at`, and records
 *   an audit trail entry. Scope is strictly limited to the dismissed `head_sha` and existing blockers.
 */
export async function handleHumanReviewDismissal(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryRecordId: string,
  options: { githubUrl?: string; nowMs?: number } = {},
): Promise<HumanReviewDismissalResult> {
  if (event !== 'pull_request_review' || String(payload?.action || '') !== 'dismissed') {
    return { handled: false, skipped: 'not_review_dismissed' };
  }
  const p = payload as any;
  const pr = p.pull_request;
  const review = p.review;
  const prNumber = Number(pr?.number);
  const reviewId = Number(review?.id);
  const headSha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim().toLowerCase() : '';
  if (!pr || !review || !Number.isSafeInteger(prNumber) || prNumber < 1 || !Number.isSafeInteger(reviewId) || reviewId < 1) {
    return { handled: false, skipped: 'invalid_payload' };
  }
  if (String(pr.state || '').toLowerCase() !== 'open') {
    return { handled: false, skipped: 'pr_not_open' };
  }
  if (!HEX40.test(headSha)) {
    return { handled: false, skipped: 'invalid_head_sha' };
  }
  if (pr.base?.repo?.id != null && String(pr.base.repo.id) !== String(repositoryId)) {
    return { handled: false, skipped: 'repository_mismatch' };
  }

  // Fast pre-check for non-human senders (Bot accounts / invalid sender) before opening a GitHub client.
  // Repo-bot identity comparison is deferred until after live `github.connect(true, ...)` so stale or
  // empty `github_actors` cache (for example after PAT rotation) can never misclassify a PAT bot as a
  // human or prematurely reject a legitimate human dismissal as `not_bot_review`.
  const preSenderCheck = isHumanSender(p.sender, { bot_actor_id: null, bot_login: null });
  if (!preSenderCheck.ok) {
    return { handled: false, skipped: preSenderCheck.reason };
  }

  // Fast reject when payload explicitly names a non-CHANGES_REQUESTED prior state (e.g. APPROVED/COMMENTED).
  const payloadReviewState = classifyPriorState(review.state);
  const payloadFromState = classifyPriorState(p.changes?.state?.from ?? p.dismissed_review?.state);
  if (payloadReviewState === 'other' || payloadFromState === 'other') {
    return { handled: false, skipped: 'not_changes_requested' };
  }
  let priorState: PriorStateCheck =
    payloadReviewState === 'changes_requested' || payloadFromState === 'changes_requested'
      ? 'changes_requested'
      : 'unknown';

  if (priorState === 'unknown') {
    const localState = await lookupLocalReviewPriorState(store, repositoryId, prNumber, reviewId);
    if (localState === 'other') {
      return { handled: false, skipped: 'not_changes_requested' };
    }
    priorState = localState;
  }

  let reason = extractPayloadDismissalReason(p);
  const repo = await readRepository(store, repositoryId);
  if (!repo) return { handled: false, skipped: 'repository_not_found' };

  const redactor = registeredRedactor(store);
  const github = new GitHub(store, repo, redactor, async () => {}, options.githubUrl);
  github.purpose = 'review_human_override';
  try {
    await github.connect(true, undefined, { pull_requests: 'write', checks: 'write' });
    const bot = await resolveBotIdentity(store, repositoryId, { login: github.actorLogin, actorId: github.actorId });
    // Authoritative check with live actor identity (especially for PAT bot_account with sender.type === 'User').
    const liveSenderCheck = isHumanSender(p.sender, bot);
    if (!liveSenderCheck.ok) {
      return { handled: false, skipped: liveSenderCheck.reason };
    }
    if (!isRepoBotUser(review.user, bot)) {
      return { handled: false, skipped: 'not_bot_review' };
    }

    if (priorState === 'unknown' || !reason) {
      const liveDetails = await lookupLiveDismissalDetails(github, prNumber, reviewId);
      if (priorState === 'unknown') {
        priorState = liveDetails.priorState;
      }
      if (!reason && liveDetails.reason) {
        reason = liveDetails.reason;
      }
    }

    if (priorState !== 'changes_requested') {
      return { handled: false, skipped: 'not_changes_requested' };
    }

    const actorLogin = liveSenderCheck.login;
    const actorGithubId = liveSenderCheck.id;
    const prAuthorId = pr.user?.id != null ? String(pr.user.id).trim() : '';
    const prAuthorLogin = typeof pr.user?.login === 'string' ? pr.user.login.trim().toLowerCase() : '';
    const dismissedByAuthor = Boolean(
      (prAuthorId && prAuthorId === actorGithubId)
      || (prAuthorLogin && prAuthorLogin === actorLogin.toLowerCase()),
    );
    const safeReason = reason ? publicText(reason, redactor).trim().slice(0, MAX_REASON_CHARS) : '';

    // Read all PR findings so Check Run summary, waiver persistence, and blocking-thread allowlisting stay accurate
    // even when non-blocking comments were already dismissed in metrics or came from separate COMMENT reviews.
    let pendingFindings: any[] = [];
    let pendingBlockingCommentIds = new Set<number>();
    let knownNonBlockingCommentIds = new Set<number>();
    try {
      const allPrFindings = await store.pg.sql`
        SELECT id, finding_ref, comment_id, actionable, severity, rule_id, path, title, body_excerpt, resolved_at, dismissed_at
        FROM pr_ai_review_findings
        WHERE repository_id = ${repositoryId}
          AND pr_number = ${prNumber}
        ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, created_at ASC, id ASC
      `;
      pendingFindings = allPrFindings.filter(row => row.resolved_at == null && row.dismissed_at == null);
      const anyBlockingCommentIds = new Set(
        allPrFindings
          .filter(row => Number(row.actionable) === 1 && Number.isSafeInteger(Number(row.comment_id)) && Number(row.comment_id) > 0)
          .map(row => Number(row.comment_id)),
      );
      pendingBlockingCommentIds = new Set(
        pendingFindings
          .filter(row => Number(row.actionable) === 1 && Number.isSafeInteger(Number(row.comment_id)) && Number(row.comment_id) > 0)
          .map(row => Number(row.comment_id)),
      );
      knownNonBlockingCommentIds = new Set(
        allPrFindings
          .filter(
            row =>
              Number(row.actionable) === 0
              && Number.isSafeInteger(Number(row.comment_id))
              && Number(row.comment_id) > 0
              && !anyBlockingCommentIds.has(Number(row.comment_id)),
          )
          .map(row => Number(row.comment_id)),
      );
    } catch { /* pr_ai_review_findings absent in minimal fixtures */ }

    const waivedFindings: WaivedFindingSummary[] = pendingFindings
      .filter(row => Number(row.actionable) === 1)
      .slice(0, MAX_WAIVED_FINDINGS)
      .map(row => ({
        finding_ref: String(row.finding_ref ?? ''),
        comment_id: row.comment_id != null && Number.isSafeInteger(Number(row.comment_id)) ? Number(row.comment_id) : null,
        severity: typeof row.severity === 'string' && row.severity.trim() ? row.severity.trim() : null,
        rule_id: typeof row.rule_id === 'string' && row.rule_id.trim() ? row.rule_id.trim() : null,
        path: typeof row.path === 'string' && row.path.trim() ? row.path.trim() : null,
        title: publicText(String(row.title ?? ''), redactor).trim().slice(0, 200),
        body_excerpt: publicText(String(row.body_excerpt ?? ''), redactor).trim().slice(0, 300),
      }));

    // Best-effort read of PR reviews & bot top-level inline comments for fallback summary and residual cleanup.
    let allReviews: any[] = [];
    let botTopLevelComments: any[] = [];
    try {
      allReviews = await github.pages(github.path(`/pulls/${prNumber}/reviews`));
    } catch { /* best-effort */ }
    try {
      const allComments = await github.pages(github.path(`/pulls/${prNumber}/comments`));
      botTopLevelComments = allComments.filter(
        (c: any) => c && !c.in_reply_to_id && isRepoBotUser(c.user, bot) && Number.isSafeInteger(Number(c.id)) && Number(c.id) > 0,
      );
    } catch { /* best-effort */ }

    const residualBlocking = allReviews.filter(
      (r: any) =>
        r
        && Number(r.id) !== reviewId
        && Number.isSafeInteger(Number(r.id))
        && Number(r.id) > 0
        && isRepoBotUser(r.user, bot)
        && String(r.state || '').toUpperCase() === 'CHANGES_REQUESTED',
    );
    const blockingReviewIds = new Set<number>([
      reviewId,
      ...residualBlocking.map((r: any) => Number(r.id)),
    ]);
    // Strict allowlist: resolve only bot top-level comments explicitly tracked as open blocking findings,
    // or posted directly on the dismissed/residual blocking reviews and not classified as non-blocking.
    // Unrelated COMMENT-review suggestions and previously dismissed non-blocking comments are never touched.
    const isBlockingInlineComment = (c: any): boolean => {
      const cid = Number(c?.id);
      if (!Number.isSafeInteger(cid) || cid < 1) return false;
      if (pendingBlockingCommentIds.has(cid)) return true;
      const commentReviewId = Number(c?.pull_request_review_id);
      return Number.isSafeInteger(commentReviewId)
        && blockingReviewIds.has(commentReviewId)
        && !knownNonBlockingCommentIds.has(cid);
    };

    if (waivedFindings.length === 0 && botTopLevelComments.length > 0) {
      for (const c of botTopLevelComments.filter(isBlockingInlineComment).slice(0, MAX_WAIVED_FINDINGS)) {
        const cid = Number(c.id);
        const details = resolvedCommentDetails(c.body);
        waivedFindings.push({
          finding_ref: `comment:${cid}`,
          comment_id: cid,
          severity: details.severity ?? null,
          rule_id: null,
          path: typeof c.path === 'string' && c.path.trim() ? c.path.trim() : null,
          title: publicText(String(details.title ?? ''), redactor).trim().slice(0, 200),
          body_excerpt: publicText(String(c.body ?? '').replace(/\s+/g, ' '), redactor).trim().slice(0, 300),
        });
      }
    }

    // 1. Primary deterministic action: mark current head's `launchpad/code-review` Check Run green (no LLM).
    const hint = await findExistingCheckRunHint(store, repositoryId, prNumber, headSha);
    let checkRun: { id: number; checkName: string; skipped?: string };
    try {
      checkRun = await overrideCodeReviewCheckRun(github, {
        headSha,
        reviewId,
        actorLogin,
        dismissedByAuthor,
        reason: safeReason,
        waivedFindings,
        checkName: hint.checkName,
        existingCheckRunId: hint.existingCheckRunId,
        redactor,
      });
    } catch (error) {
      if (isTransientGitHubError(error)) throw error;
      checkRun = { id: 0, checkName: hint.checkName, skipped: error instanceof TaskError ? error.code : 'check_run_failed' };
    }

    // 2. Best-effort cleanup: dismiss any other residual active bot CHANGES_REQUESTED reviews on this PR.
    const dismissedReviewIds: number[] = [];
    if (residualBlocking.length > 0) {
      const policy = await readPolicy(store, repositoryId).catch(() => null);
      const dismissLanguage = reviewLanguage(policy?.review_language, `${pr.title ?? ''}\n${pr.body ?? ''}\n${safeReason}`);
      const dismissMessage = blockingReviewDismissMessage(dismissLanguage, 'human_override');
      for (const stale of residualBlocking) {
        const staleId = Number(stale.id);
        try {
          const res = await github.request(
            'PUT',
            github.path(`/pulls/${prNumber}/reviews/${staleId}/dismissals`),
            { message: dismissMessage },
            true,
          );
          if (res !== null) dismissedReviewIds.push(staleId);
        } catch { /* best-effort: never block main flow */ }
      }
    }

    // 3. Best-effort cleanup: resolve open bot top-level blocking inline threads on this PR.
    const resolvedCommentIds: number[] = [];
    const candidateComments = botTopLevelComments.filter(isBlockingInlineComment);
    if (candidateComments.length > 0) {
      try {
        const threads = await listOpenReviewThreads(github, prNumber);
        const openCandidates = candidateComments.filter(c => threads.get(Number(c.id))?.isResolved === false);
        if (openCandidates.length > 0) {
          await github.withPermissions({ contents: 'write', pull_requests: 'write' }, async token => {
            for (const c of openCandidates) {
              const cid = Number(c.id);
              const thread = threads.get(cid);
              if (!thread) continue;
              try {
                await github.graphql(
                  'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}',
                  { id: thread.id },
                  token,
                );
                resolvedCommentIds.push(cid);
              } catch { /* best-effort per thread */ }
            }
          });
        }
      } catch { /* best-effort: missing contents:write or GraphQL refusal never blocks override */ }
    }

    // 4. Persist waiver record, mark open findings dismissed_at for noise/Learnings telemetry, and write audit log.
    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    const waiverId = randomId();
    const [saved] = await store.pg.sql`
      INSERT INTO pr_review_human_waivers (
        id, repository_id, pr_number, head_sha, review_id, delivery_id,
        actor_login, actor_github_id, dismissed_by_author, reason, waived_findings,
        check_run_id, check_run_name, dismissed_review_ids, resolved_comment_ids, created_at
      ) VALUES (
        ${waiverId}, ${repositoryId}, ${prNumber}, ${headSha}, ${reviewId}, ${deliveryRecordId},
        ${actorLogin}, ${actorGithubId}, ${dismissedByAuthor}, ${safeReason}, ${JSON.stringify(waivedFindings)}::text::jsonb,
        ${checkRun.id > 0 ? checkRun.id : null}, ${checkRun.checkName},
        ${JSON.stringify(dismissedReviewIds)}::text::jsonb, ${JSON.stringify(resolvedCommentIds)}::text::jsonb, ${nowIso}
      )
      ON CONFLICT (repository_id, pr_number, review_id) DO UPDATE SET
        head_sha = excluded.head_sha,
        delivery_id = excluded.delivery_id,
        actor_login = excluded.actor_login,
        actor_github_id = excluded.actor_github_id,
        dismissed_by_author = excluded.dismissed_by_author,
        reason = CASE WHEN excluded.reason <> '' THEN excluded.reason ELSE pr_review_human_waivers.reason END,
        waived_findings = CASE
          WHEN jsonb_typeof(excluded.waived_findings) = 'array' AND jsonb_array_length(excluded.waived_findings) > 0
            THEN excluded.waived_findings
          ELSE pr_review_human_waivers.waived_findings
        END,
        check_run_id = COALESCE(excluded.check_run_id, pr_review_human_waivers.check_run_id),
        check_run_name = excluded.check_run_name,
        dismissed_review_ids = excluded.dismissed_review_ids,
        resolved_comment_ids = excluded.resolved_comment_ids
      RETURNING id
    `;

    try {
      await store.pg.sql`
        UPDATE pr_ai_review_findings
        SET dismissed_at = COALESCE(dismissed_at, ${nowIso})
        WHERE repository_id = ${repositoryId}
          AND pr_number = ${prNumber}
          AND actionable = 1
          AND resolved_at IS NULL
          AND dismissed_at IS NULL
      `;
    } catch { /* ignore if table absent */ }

    const effectiveWaiverId = String(saved?.id ?? waiverId);
    store.audit(
      `github:${actorLogin}`,
      'review.human_dismiss_override',
      `pr #${prNumber} head=${headSha.slice(0, 7)} review=${reviewId} by_author=${dismissedByAuthor} waived=${waivedFindings.length} dismissed_extra=${dismissedReviewIds.length} resolved_threads=${resolvedCommentIds.length} check_run=${checkRun.id}${checkRun.skipped ? ` skipped=${checkRun.skipped}` : ''}`,
      repositoryId,
    );

    return {
      handled: true,
      waiver_id: effectiveWaiverId,
      check_run_id: checkRun.id,
      ...(checkRun.skipped ? { check_run_skipped: checkRun.skipped } : {}),
      dismissed_by_author: dismissedByAuthor,
      dismissed_review_ids: dismissedReviewIds,
      resolved_comment_ids: resolvedCommentIds,
      waived_findings_count: waivedFindings.length,
    };
  } finally {
    await github.revokeTokens('review_human_override').catch(() => {});
  }
}

/** Reads persisted human review dismissal waivers for one PR (most recent first). */
export async function readPrHumanWaivers(
  store: Store,
  repositoryId: string,
  prNumber: number,
  limit = 20,
): Promise<PrReviewHumanWaiver[]> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return [];
  const cap = Math.max(1, Math.min(50, Math.trunc(limit)));
  let rows: any[];
  try {
    rows = await store.pg.sql`
      SELECT id, repository_id, pr_number, head_sha, review_id, delivery_id,
             actor_login, actor_github_id, dismissed_by_author, reason, waived_findings,
             check_run_id, check_run_name, dismissed_review_ids, resolved_comment_ids, created_at
      FROM pr_review_human_waivers
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber}
      ORDER BY created_at DESC, id DESC
      LIMIT ${cap}
    `;
  } catch (error) {
    if ((error as any)?.code === '42P01') return [];
    throw error;
  }
  return rows.map(row => ({
    id: String(row.id),
    repository_id: String(row.repository_id),
    pr_number: Number(row.pr_number),
    head_sha: String(row.head_sha),
    review_id: Number(row.review_id),
    delivery_id: String(row.delivery_id ?? ''),
    actor_login: String(row.actor_login),
    actor_github_id: String(row.actor_github_id),
    dismissed_by_author: Boolean(row.dismissed_by_author),
    reason: String(row.reason ?? ''),
    waived_findings: parseJsonArray<WaivedFindingSummary>(row.waived_findings),
    check_run_id: row.check_run_id != null ? Number(row.check_run_id) : null,
    check_run_name: String(row.check_run_name ?? CODE_REVIEW_CHECK_NAME),
    dismissed_review_ids: parseJsonArray<number>(row.dismissed_review_ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0),
    resolved_comment_ids: parseJsonArray<number>(row.resolved_comment_ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
  }));
}
