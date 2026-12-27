import { findingMarkerId, resolvedCommentDetails } from '../github/inline-comment.js';

export interface OpenBotInlineCommentSummary {
  comment_id: number;
  path: string;
  line: number | null;
  commit_id?: string;
  finding_id?: string;
  title?: string;
  severity?: 'low' | 'medium' | 'high';
  body_excerpt: string;
  replies_count: number;
  latest_reply?: {
    author: string;
    excerpt: string;
  };
}

export interface BotInlineIdentity {
  bot_actor_id?: string | null;
  bot_login?: string | null;
}

const MAX_OPEN_BOT_INLINE_COMMENTS = 30;
const MAX_BODY_EXCERPT_CHARS = 240;
const MAX_REPLY_EXCERPT_CHARS = 200;

const clip = (value: string, limit: number): string => {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > limit ? compact.slice(0, limit - 1).trimEnd() + '…' : compact;
};

const isOwnedBotComment = (comment: any, bot: BotInlineIdentity): boolean => {
  const actorId = bot.bot_actor_id != null ? String(bot.bot_actor_id).trim() : '';
  if (actorId && comment?.user?.id != null) {
    return String(comment.user.id) === actorId;
  }
  const login = bot.bot_login != null ? String(bot.bot_login).trim().toLowerCase() : '';
  if (login && typeof comment?.user?.login === 'string') {
    return comment.user.login.trim().toLowerCase() === login;
  }
  return false;
};

/**
 * Extracts a compact, reviewer-ready summary of this bot's open top-level PR inline review comments so
 * follow-up and same-head re-reviews can directly see each `comment_id`, file/line anchor, title, and
 * latest human reply—passing `comment_id` to keep open threads intact or `resolved_comments` to close them.
 */
export function extractOpenBotInlineComments(
  reviewComments: readonly any[],
  bot: BotInlineIdentity,
  options?: {
    threadStates?: ReadonlyMap<number, boolean> | null;
    redact?: (text: string) => string;
    limit?: number;
  },
): OpenBotInlineCommentSummary[] {
  if (!Array.isArray(reviewComments) || reviewComments.length === 0) return [];
  const redact = options?.redact ?? ((text: string) => text);
  const threadStates = options?.threadStates ?? null;
  const limit = Math.max(1, Math.min(options?.limit ?? MAX_OPEN_BOT_INLINE_COMMENTS, 50));

  const repliesByRoot = new Map<number, any[]>();
  const topLevelBot: any[] = [];
  for (const comment of reviewComments) {
    if (!comment || typeof comment !== 'object') continue;
    const id = Number(comment.id);
    if (!Number.isSafeInteger(id) || id < 1) continue;
    const parentId = comment.in_reply_to_id != null ? Number(comment.in_reply_to_id) : null;
    if (parentId != null && Number.isSafeInteger(parentId) && parentId >= 1) {
      let list = repliesByRoot.get(parentId);
      if (!list) repliesByRoot.set(parentId, (list = []));
      list.push(comment);
      continue;
    }
    if (!isOwnedBotComment(comment, bot)) continue;
    if (threadStates && threadStates.get(id) === true) continue;
    topLevelBot.push(comment);
  }

  if (topLevelBot.length === 0) return [];
  topLevelBot.sort((a, b) => Number(a.id) - Number(b.id));

  const summaries: OpenBotInlineCommentSummary[] = [];
  for (const comment of topLevelBot.slice(0, limit)) {
    const commentId = Number(comment.id);
    const details = resolvedCommentDetails(comment.body);
    const findingId = findingMarkerId(comment.body);
    const rawLine = comment.line ?? comment.original_line ?? null;
    const line = rawLine != null && Number.isSafeInteger(Number(rawLine)) && Number(rawLine) >= 1 ? Number(rawLine) : null;
    const path = redact(String(comment.path ?? '').replace(/[\r\n]+/g, ' ').trim());
    const rawSha = String(comment.commit_id ?? comment.original_commit_id ?? '').trim().toLowerCase();
    const commitId = /^[a-f0-9]{7,40}$/.test(rawSha) ? rawSha.slice(0, 7) : undefined;
    const title = details.title ? clip(redact(details.title), 160) : undefined;
    const bodyExcerpt = clip(redact(details.body ?? ''), MAX_BODY_EXCERPT_CHARS);

    const replies = (repliesByRoot.get(commentId) ?? []).slice().sort((a, b) => Number(a.id) - Number(b.id));
    const latest = replies.at(-1);
    const latestReply = latest
      ? {
          author: redact(String(latest.user?.login ?? 'unknown').trim() || 'unknown'),
          excerpt: clip(redact(String(latest.body ?? '')), MAX_REPLY_EXCERPT_CHARS),
        }
      : undefined;

    summaries.push({
      comment_id: commentId,
      path,
      line,
      ...(commitId ? { commit_id: commitId } : {}),
      ...(findingId ? { finding_id: findingId } : {}),
      ...(title ? { title } : {}),
      ...(details.severity ? { severity: details.severity } : {}),
      body_excerpt: bodyExcerpt,
      replies_count: replies.length,
      ...(latestReply ? { latest_reply: latestReply } : {}),
    });
  }
  return summaries;
}

/**
 * Best-effort lookup of PR review thread resolution states (`databaseId -> isResolved`) via GitHub GraphQL.
 * Only called when top-level bot inline comments exist; degrades gracefully to `null` if GraphQL is unavailable.
 */
export async function readPrReviewThreadStates(
  github: { fullName?: string; graphql: (query: string, variables: Record<string, unknown>) => Promise<any> },
  prNumber: number,
  maxPages = 5,
): Promise<Map<number, boolean> | null> {
  const fullName = String(github.fullName ?? '');
  const slash = fullName.indexOf('/');
  if (slash <= 0 || slash >= fullName.length - 1 || !Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  const owner = fullName.slice(0, slash);
  const name = fullName.slice(slash + 1);
  const states = new Map<number, boolean>();
  let after: string | null = null;
  try {
    for (let page = 0; page < maxPages; page++) {
      const data = await github.graphql(
        `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
          reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{isResolved comments(first:1){nodes{databaseId}}}}}}}`,
        { owner, name, number: Number(prNumber), after },
      );
      const list = data?.repository?.pullRequest?.reviewThreads;
      if (!list || !Array.isArray(list.nodes)) return states.size > 0 ? states : null;
      for (const node of list.nodes) {
        const first = node?.comments?.nodes?.[0]?.databaseId;
        if (Number.isSafeInteger(first)) states.set(Number(first), node?.isResolved === true);
      }
      if (!list.pageInfo?.hasNextPage || !list.pageInfo?.endCursor) break;
      after = String(list.pageInfo.endCursor);
    }
    return states;
  } catch (error: any) {
    const code = String(error?.code ?? '');
    if (['task_claim_revoked', 'maintenance_paused', 'preempted_by_priority', 'github_rate_limited'].includes(code)) {
      throw error;
    }
    return null;
  }
}
