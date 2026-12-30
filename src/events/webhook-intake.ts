import { findScheduleGuardFallbackByRunId, type ScheduleGuardFallbackMatch } from '../actions/schedule-guard-storage.js';
import { configuredRedactor, publicContent } from '../core/redaction.js';
import type { Json } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { matchBotDispatchedWebhook, type BotDispatchMatch } from '../tasks/workflow-dispatch.js';
import { resolveWorkflowJobMetadata, type ResolvedWorkflowJobMetadata } from '../triggers/storage.js';
import { buildCanonicalEventEnvelope } from './envelope.js';
import { appendPlatformEvent } from './feed.js';
import {
  extractGitHubMentions,
  extractGitHubTeamSlug,
  extractGitHubTeamSlugs,
  extractGitHubUserId,
  extractGitHubUserRef,
  extractGitHubUserRefs,
} from './personal-facts.js';
import type { CanonicalEventEnvelope, PlatformEventType } from './types.js';

const CI_ALERT_SOURCE_EVENTS = new Set(['workflow_run', 'check_run', 'check_suite']);
const CI_ALERT_CONCLUSIONS = new Set(['success', 'failure', 'timed_out', 'action_required']);
const MAX_CHANGED_FILES = 300;
const MAX_CI_PAYLOAD_BYTES = 16 * 1024;

export interface CiAlertFact {
  readonly source_event: 'workflow_run' | 'check_run' | 'check_suite';
  readonly event_type: 'ci.failed' | 'ci.recovered';
  readonly run_id: number;
  readonly conclusion: 'success' | 'failure' | 'timed_out' | 'action_required';
  readonly incident: string;
  readonly event_key: string;
  readonly workflow_name: string | null;
  readonly workflow_path: string | null;
  readonly check_name: string | null;
  readonly branch: string | null;
  readonly head_sha: string | null;
  readonly actor: string | null;
  readonly html_url: string | null;
}

export interface NormalizedWebhookContext {
  readonly repositoryId: string;
  readonly repositoryFullName: string;
  /** Raw X-GitHub-Event header value (trimmed, lowercased). */
  readonly event: string;
  /** Event family normalized for task subscriptions (`issue` -> `issues`, `pr` -> `pull_request`). */
  readonly normalizedEvent: string;
  readonly action: string | null;
  readonly route: string;
  readonly deliveryId: string | null;
  readonly deliveryRecordId: string | null;
  readonly nowMs: number;
  readonly payload: Json;

  // Single-pass extracted universal facts
  readonly run_id: number | null;
  readonly job_id: number | null;
  readonly job_name: string | null;
  readonly check_run_id: number | null;
  readonly check_name: string | null;
  readonly status_id: number | null;
  readonly status_context: string | null;
  readonly status_state: string | null;
  readonly status_branches: readonly string[];
  readonly workflow_name: string | null;
  readonly workflow_path: string | null;
  readonly display_title: string | null;
  readonly run_name: string | null;
  readonly workflow_candidates: readonly string[];
  readonly trigger_event: string | null;
  readonly created_at_ms: number | null;
  readonly object_numbers: readonly number[];
  readonly head_sha: string | null;
  readonly branch: string | null;
  readonly base_branch: string | null;
  readonly conclusion: string | null;
  readonly merged: boolean | null;
  readonly actor: string | null;
  readonly actor_user_id: string | null;
  readonly changed_files: readonly string[];

  // Single-pass DB enrichments (resolved at most once per webhook delivery)
  readonly enriched: boolean;
  readonly resolvedJobMeta: ResolvedWorkflowJobMetadata | null;
  readonly scheduleGuardFallback: ScheduleGuardFallbackMatch | null;
  readonly botDispatch: BotDispatchMatch | null;
  readonly botDispatchResolved: boolean;

  // Derived CI alert fact (workflow_run / check_run / check_suite completed runs)
  readonly ciAlert: CiAlertFact | null;

  // Canonical event type & lazy memoized Draft 2020-12 envelope builder
  readonly canonicalEventType: PlatformEventType | null;
  readonly canonicalDedupKey: string | null;
  readonly canonicalEventKey: string | null;
  toCanonicalEnvelope(options?: {
    store?: Store | null;
    overrideData?: Record<string, unknown>;
    includeRaw?: boolean;
  }): CanonicalEventEnvelope | null;
}

export interface BuildNormalizedWebhookContextInput {
  repositoryId: string;
  repositoryFullName?: string | null;
  event: string;
  payload: Json;
  deliveryId?: string | null;
  deliveryRecordId?: string | null;
  nowMs?: number;
  /** Whether to perform DB enrichments (`resolveWorkflowJobMetadata`, `findScheduleGuardFallbackByRunId`, `matchBotDispatchedWebhook`). Defaults to `true` in `buildNormalizedWebhookContext`. */
  enrich?: boolean;
}

function str(value: unknown, maxLen = 300): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function posInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function basenameOf(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return null;
  const parts = path.trim().split('/');
  return parts.at(-1) || null;
}

function normalizeWebhookEventName(raw: string): string {
  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed === '*') return '*';
  const base = trimmed.split('.')[0]!;
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(base)) return trimmed;
  return base === 'issue' ? 'issues' : base === 'pr' ? 'pull_request' : base;
}

function labelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? item.trim() : typeof item?.name === 'string' ? item.name.trim() : '';
    if (name) out.push(name.slice(0, 120));
    if (out.length >= 30) break;
  }
  return out;
}

function loginNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const login = typeof item === 'string' ? item.trim() : typeof item?.login === 'string' ? item.login.trim() : '';
    if (login) out.push(login.slice(0, 120));
    if (out.length >= 30) break;
  }
  return out;
}

function changedFieldNames(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>)
    .map(k => k.trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 20);
}

function resolveActorAndUserId(event: string, p: any): { actor: string | null; actor_user_id: string | null } {
  const candidates: unknown[] = [
    event === 'workflow_run' ? p?.workflow_run?.triggering_actor : null,
    event === 'workflow_run' ? p?.workflow_run?.actor : null,
    p?.sender,
    event === 'issue_comment' || event === 'pull_request_review_comment' ? p?.comment?.user : null,
    event === 'pull_request_review' ? p?.review?.user : null,
    event === 'pull_request' ? p?.pull_request?.user : null,
    event === 'issues' ? p?.issue?.user : null,
    event === 'release' ? p?.release?.author : null,
    event === 'deployment_status' ? p?.deployment_status?.creator : null,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const login = str((candidate as any).login, 120);
    if (login) {
      return {
        actor: login,
        actor_user_id: extractGitHubUserId((candidate as any).id),
      };
    }
  }
  return { actor: null, actor_user_id: null };
}

function extractInlineChangedFiles(event: string, p: any): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const name = typeof raw === 'string' ? raw.trim().slice(0, 260) : '';
    if (!name || seen.has(name) || out.length >= MAX_CHANGED_FILES) return;
    seen.add(name);
    out.push(name);
  };

  if (event === 'push' && Array.isArray(p?.commits)) {
    for (const c of p.commits) {
      if (!c || typeof c !== 'object') continue;
      for (const key of ['added', 'modified', 'removed']) {
        if (!Array.isArray(c[key])) continue;
        for (const file of c[key]) push(file);
      }
      if (out.length >= MAX_CHANGED_FILES) break;
    }
    return out;
  }

  if (Array.isArray(p?.pull_request?.files)) {
    for (const f of p.pull_request.files) {
      if (typeof f === 'string') {
        push(f);
      } else if (f && typeof f === 'object') {
        push(f.filename);
        push(f.previous_filename);
      }
      if (out.length >= MAX_CHANGED_FILES) break;
    }
  }
  return out;
}

function extractPrRefs(raw: unknown): Array<{ number: number; head_sha?: string; base_ref?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ number: number; head_sha?: string; base_ref?: string }> = [];
  for (const pr of raw) {
    const num = posInt(pr?.number);
    if (!num) continue;
    out.push({
      number: num,
      ...(typeof pr.head?.sha === 'string' && pr.head.sha.trim() ? { head_sha: pr.head.sha.trim() } : {}),
      ...(typeof pr.base?.ref === 'string' && pr.base.ref.trim() ? { base_ref: pr.base.ref.trim() } : {}),
    });
    if (out.length >= 10) break;
  }
  return out;
}

function extractCiAlertFact(
  event: string,
  p: any,
  deliveryRecordId: string | null,
  facts: {
    workflow_name: string | null;
    workflow_path: string | null;
    branch: string | null;
    head_sha: string | null;
    actor: string | null;
  },
): CiAlertFact | null {
  if (!CI_ALERT_SOURCE_EVENTS.has(event)) return null;
  const run = p?.[event];
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  if (run.status !== 'completed') return null;
  const runId = posInt(run.id);
  if (!runId) return null;
  const ciConclusion = typeof run.conclusion === 'string' ? run.conclusion.trim().toLowerCase() : '';
  if (!CI_ALERT_CONCLUSIONS.has(ciConclusion)) return null;
  const sourceEvent = event as 'workflow_run' | 'check_run' | 'check_suite';
  const eventType = ciConclusion === 'success' ? 'ci.recovered' : 'ci.failed';
  const incident = `ci:${sourceEvent}:${runId}`;
  const eventKey = deliveryRecordId ? `ci:${deliveryRecordId}` : `ci:${sourceEvent}:${runId}:${ciConclusion}`;
  return Object.freeze({
    source_event: sourceEvent,
    event_type: eventType,
    run_id: runId,
    conclusion: ciConclusion as 'success' | 'failure' | 'timed_out' | 'action_required',
    incident,
    event_key: eventKey,
    workflow_name: facts.workflow_name,
    workflow_path: facts.workflow_path,
    check_name: sourceEvent === 'check_run' ? str(run.name, 200) : null,
    branch: facts.branch,
    head_sha: facts.head_sha,
    actor: facts.actor,
    html_url: str(run.html_url, 500),
  });
}

function resolveCanonicalWebhookMeta(input: {
  repositoryId: string;
  repositoryFullName: string;
  event: string;
  action: string | null;
  deliveryId: string | null;
  nowMs: number;
  p: any;
  actor: string | null;
  actor_user_id: string | null;
  merged: boolean | null;
  run_id: number | null;
  job_id: number | null;
  job_name: string | null;
  workflow_name: string | null;
  workflow_path: string | null;
  display_title: string | null;
  run_name: string | null;
  branch: string | null;
  base_branch: string | null;
  head_sha: string | null;
  conclusion: string | null;
  trigger_event: string | null;
  object_numbers: readonly number[];
  changed_files: readonly string[];
  scheduleGuardFallback: ScheduleGuardFallbackMatch | null;
  botDispatch: BotDispatchMatch | null;
}): {
  eventType: PlatformEventType | null;
  dedupKey: string | null;
  eventKey: string | null;
  buildData: () => Json | null;
} {
  const { repositoryId, repositoryFullName, event, action, deliveryId, nowMs, p } = input;

  if (event === 'issues' && action && ['opened', 'labeled', 'closed', 'assigned', 'edited', 'reopened'].includes(action)) {
    const issue = p?.issue;
    const num = posInt(issue?.number);
    if (!num) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const eventType = `issue.${action}` as PlatformEventType;
    const addedLabel = action === 'labeled' ? str(p?.label?.name, 120) : null;
    const assignedUser = action === 'assigned' ? extractGitHubUserRef(p?.assignee) : null;
    const assigneesDetail = extractGitHubUserRefs(issue?.assignees, action === 'assigned' ? p?.assignee : undefined);
    const assignees = assigneesDetail.map(u => u.login);
    const changedFields = action === 'edited' ? changedFieldNames(p?.changes) : [];
    const suffix = action === 'opened'
      ? 'opened'
      : action === 'labeled'
        ? `labeled:${(addedLabel ?? '').toLowerCase()}:${deliveryId || String(issue?.updated_at || nowMs)}`
        : action === 'assigned'
          ? `assigned:${(assignedUser?.id ?? assignedUser?.login.toLowerCase() ?? 'any')}:${deliveryId || String(issue?.updated_at || nowMs)}`
          : `${action}:${deliveryId || String(issue?.updated_at || nowMs)}`;
    const dedupKey = `issue:${num}:${suffix}`;
    return {
      eventType,
      dedupKey,
      eventKey: `gh:${eventType}:${repositoryId}:${dedupKey}`,
      buildData: () => {
        const extracted = extractGitHubMentions([issue?.title, issue?.body]);
        const issueAuthor = str(issue?.user?.login, 120);
        const issueAuthorUserId = extractGitHubUserId(issue?.user?.id);
        return {
          repository: repositoryFullName,
          event_type: eventType,
          issue_number: num,
          title: str(issue?.title, 300),
          body_excerpt: str(issue?.body, 1200),
          state: str(issue?.state, 32),
          ...(action === 'closed' ? { state_reason: str(issue?.state_reason, 64) } : {}),
          labels: labelNames(issue?.labels),
          ...(addedLabel ? { added_label: addedLabel } : {}),
          ...(changedFields.length ? { changed_fields: changedFields } : {}),
          author: issueAuthor,
          author_user_id: issueAuthorUserId,
          issue_author: issueAuthor,
          issue_author_user_id: issueAuthorUserId,
          assignees,
          assignees_detail: assigneesDetail,
          ...(action === 'assigned' ? { assigned_user: assignedUser } : {}),
          mentions: extracted.mentions,
          team_mentions: extracted.team_mentions,
          actor: input.actor ?? issueAuthor,
          actor_user_id: input.actor_user_id ?? (input.actor ? null : issueAuthorUserId),
          html_url: str(issue?.html_url, 500),
          created_at: str(issue?.created_at, 64),
        };
      },
    };
  }

  if (event === 'issue_comment' && action === 'created') {
    const issue = p?.issue;
    const comment = p?.comment;
    const num = posInt(issue?.number);
    const commentId = posInt(comment?.id);
    if (!num || !commentId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const dedupKey = `issue_comment:${commentId}`;
    return {
      eventType: 'issue.commented',
      dedupKey,
      eventKey: `gh:issue.commented:${repositoryId}:${commentId}`,
      buildData: () => {
        const extracted = extractGitHubMentions([comment?.body]);
        const isPr = Boolean(issue?.pull_request);
        const commentAuthor = str(comment?.user?.login, 120);
        const commentAuthorUserId = extractGitHubUserId(comment?.user?.id);
        const issueAuthor = str(issue?.user?.login, 120);
        const issueAuthorUserId = extractGitHubUserId(issue?.user?.id);
        const assigneesDetail = extractGitHubUserRefs(issue?.assignees);
        return {
          repository: repositoryFullName,
          event_type: 'issue.commented',
          issue_number: num,
          ...(isPr ? { pr_number: num } : {}),
          is_pull_request: isPr,
          title: str(issue?.title, 300),
          comment_id: commentId,
          comment_body_excerpt: str(comment?.body, 1200),
          labels: labelNames(issue?.labels),
          author: commentAuthor,
          author_user_id: commentAuthorUserId,
          issue_author: issueAuthor,
          issue_author_user_id: issueAuthorUserId,
          ...(isPr ? { pr_author: issueAuthor, pr_author_user_id: issueAuthorUserId } : {}),
          assignees: loginNames(issue?.assignees),
          assignees_detail: assigneesDetail,
          mentions: extracted.mentions,
          team_mentions: extracted.team_mentions,
          actor: input.actor ?? commentAuthor,
          actor_user_id: input.actor_user_id ?? (input.actor ? null : commentAuthorUserId),
          html_url: str(comment?.html_url ?? issue?.html_url, 500),
          issue_url: str(issue?.html_url, 500),
          created_at: str(comment?.created_at, 64),
        };
      },
    };
  }

  if (event === 'pull_request' && action && ['opened', 'ready_for_review', 'closed', 'review_requested', 'labeled', 'assigned', 'edited', 'synchronize', 'reopened'].includes(action)) {
    const pr = p?.pull_request;
    const num = posInt(pr?.number);
    if (!num) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const isMerged = action === 'closed' && input.merged === true;
    const eventType: PlatformEventType = action === 'closed'
      ? (isMerged ? 'pull_request.merged' : 'pull_request.closed')
      : (`pull_request.${action}` as PlatformEventType);
    const headSha = str(pr?.head?.sha, 64);
    const addedLabel = action === 'labeled' ? str(p?.label?.name, 120) : null;
    const assignedUser = action === 'assigned' ? extractGitHubUserRef(p?.assignee) : null;
    const assigneesDetail = extractGitHubUserRefs(pr?.assignees, action === 'assigned' ? p?.assignee : undefined);
    const assignees = assigneesDetail.map(u => u.login);
    const requestedReviewer = action === 'review_requested' ? extractGitHubUserRef(p?.requested_reviewer) : null;
    const requestedTeam = action === 'review_requested' ? extractGitHubTeamSlug(p?.requested_team) : null;
    const requestedReviewers = extractGitHubUserRefs(
      pr?.requested_reviewers,
      action === 'review_requested' ? p?.requested_reviewer : undefined,
    );
    const requestedTeams = extractGitHubTeamSlugs(
      pr?.requested_teams,
      action === 'review_requested' ? p?.requested_team : undefined,
    );
    const changedFields = action === 'edited' ? changedFieldNames(p?.changes) : [];
    const dedupKey = eventType === 'pull_request.opened'
      ? `pr:${num}:opened`
      : eventType === 'pull_request.merged'
        ? `pr:${num}:merged`
        : eventType === 'pull_request.ready_for_review'
          ? `pr:${num}:ready_for_review:${headSha || deliveryId || nowMs}`
          : eventType === 'pull_request.synchronize'
            ? `pr:${num}:synchronize:${headSha || deliveryId || nowMs}`
            : eventType === 'pull_request.review_requested'
              ? `pr:${num}:review_requested:${requestedReviewer ? `user:${requestedReviewer.id ?? requestedReviewer.login.toLowerCase()}` : requestedTeam ? `team:${requestedTeam}` : (headSha || 'any')}:${deliveryId || String(pr?.updated_at || nowMs)}`
              : eventType === 'pull_request.labeled'
                ? `pr:${num}:labeled:${(addedLabel ?? '').toLowerCase()}:${deliveryId || String(pr?.updated_at || nowMs)}`
                : eventType === 'pull_request.assigned'
                  ? `pr:${num}:assigned:${(assignedUser?.id ?? assignedUser?.login.toLowerCase() ?? 'any')}:${deliveryId || String(pr?.updated_at || nowMs)}`
                  : `pr:${num}:${action}:${deliveryId || String(pr?.updated_at || nowMs)}`;
    return {
      eventType,
      dedupKey,
      eventKey: `gh:${eventType}:${repositoryId}:${dedupKey}`,
      buildData: () => {
        const extracted = extractGitHubMentions([pr?.title, pr?.body]);
        const prAuthor = str(pr?.user?.login, 120);
        const prAuthorUserId = extractGitHubUserId(pr?.user?.id);
        return {
          repository: repositoryFullName,
          event_type: eventType,
          pr_number: num,
          title: str(pr?.title, 300),
          body_excerpt: str(pr?.body, 1200),
          draft: Boolean(pr?.draft),
          state: str(pr?.state, 32),
          merged: isMerged,
          ...(isMerged ? { merged_by: str(pr?.merged_by?.login, 120), merge_commit_sha: str(pr?.merge_commit_sha, 64) } : {}),
          labels: labelNames(pr?.labels),
          ...(addedLabel ? { added_label: addedLabel } : {}),
          ...(changedFields.length ? { changed_fields: changedFields } : {}),
          author: prAuthor,
          author_user_id: prAuthorUserId,
          pr_author: prAuthor,
          pr_author_user_id: prAuthorUserId,
          assignees,
          assignees_detail: assigneesDetail,
          ...(action === 'assigned' ? { assigned_user: assignedUser } : {}),
          requested_reviewers: requestedReviewers,
          requested_teams: requestedTeams,
          ...(requestedReviewer ? { requested_reviewer: requestedReviewer } : {}),
          ...(requestedTeam ? { requested_team: requestedTeam } : {}),
          mentions: extracted.mentions,
          team_mentions: extracted.team_mentions,
          base_branch: str(pr?.base?.ref, 160),
          head_branch: str(pr?.head?.ref, 160),
          branch: str(pr?.head?.ref, 160),
          head_sha: headSha,
          ...(input.changed_files.length ? { changed_files: [...input.changed_files] } : {}),
          actor: input.actor ?? prAuthor,
          actor_user_id: input.actor_user_id ?? (input.actor ? null : prAuthorUserId),
          html_url: str(pr?.html_url, 500),
          created_at: str(pr?.created_at, 64),
        };
      },
    };
  }

  if (event === 'pull_request_review' && action === 'submitted') {
    const pr = p?.pull_request;
    const review = p?.review;
    const num = posInt(pr?.number);
    const reviewId = posInt(review?.id);
    if (!num || !reviewId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const reviewState = str(review?.state, 40)?.toLowerCase() ?? null;
    const dedupKey = `pr_review:${reviewId}`;
    return {
      eventType: 'pull_request.review_submitted',
      dedupKey,
      eventKey: `gh:pull_request.review_submitted:${repositoryId}:${reviewId}`,
      buildData: () => {
        const extracted = extractGitHubMentions([review?.body]);
        const reviewAuthor = str(review?.user?.login, 120);
        const reviewAuthorUserId = extractGitHubUserId(review?.user?.id);
        const prAuthor = str(pr?.user?.login, 120);
        const prAuthorUserId = extractGitHubUserId(pr?.user?.id);
        return {
          repository: repositoryFullName,
          event_type: 'pull_request.review_submitted',
          pr_number: num,
          title: str(pr?.title, 300),
          review_id: reviewId,
          review_state: reviewState,
          review_conclusion: reviewState,
          review_body_excerpt: str(review?.body, 1200),
          labels: labelNames(pr?.labels),
          author: reviewAuthor,
          author_user_id: reviewAuthorUserId,
          pr_author: prAuthor,
          pr_author_user_id: prAuthorUserId,
          assignees: loginNames(pr?.assignees),
          assignees_detail: extractGitHubUserRefs(pr?.assignees),
          requested_reviewers: extractGitHubUserRefs(pr?.requested_reviewers),
          requested_teams: extractGitHubTeamSlugs(pr?.requested_teams),
          mentions: extracted.mentions,
          team_mentions: extracted.team_mentions,
          base_branch: str(pr?.base?.ref, 160),
          head_branch: str(pr?.head?.ref, 160),
          branch: str(pr?.head?.ref, 160),
          ...(input.changed_files.length ? { changed_files: [...input.changed_files] } : {}),
          actor: input.actor ?? reviewAuthor,
          actor_user_id: input.actor_user_id ?? (input.actor ? null : reviewAuthorUserId),
          html_url: str(review?.html_url ?? pr?.html_url, 500),
          pr_url: str(pr?.html_url, 500),
          submitted_at: str(review?.submitted_at, 64),
        };
      },
    };
  }

  if (event === 'pull_request_review_comment' && action === 'created') {
    const pr = p?.pull_request;
    const comment = p?.comment;
    const num = posInt(pr?.number);
    const commentId = posInt(comment?.id);
    if (!num || !commentId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const dedupKey = `pr_review_comment:${commentId}`;
    return {
      eventType: 'pull_request_review_comment.created',
      dedupKey,
      eventKey: `gh:pull_request_review_comment.created:${repositoryId}:${commentId}`,
      buildData: () => {
        const extracted = extractGitHubMentions([comment?.body]);
        const commentAuthor = str(comment?.user?.login, 120);
        const commentAuthorUserId = extractGitHubUserId(comment?.user?.id);
        const prAuthor = str(pr?.user?.login, 120);
        const prAuthorUserId = extractGitHubUserId(pr?.user?.id);
        return {
          repository: repositoryFullName,
          event_type: 'pull_request_review_comment.created',
          pr_number: num,
          title: str(pr?.title, 300),
          comment_id: commentId,
          path: str(comment?.path, 260),
          line: posInt(comment?.line),
          original_line: posInt(comment?.original_line),
          side: str(comment?.side, 16),
          commit_id: str(comment?.commit_id, 64),
          in_reply_to_id: posInt(comment?.in_reply_to_id),
          comment_body_excerpt: str(comment?.body, 1200),
          labels: labelNames(pr?.labels),
          author: commentAuthor,
          author_user_id: commentAuthorUserId,
          pr_author: prAuthor,
          pr_author_user_id: prAuthorUserId,
          assignees: loginNames(pr?.assignees),
          assignees_detail: extractGitHubUserRefs(pr?.assignees),
          requested_reviewers: extractGitHubUserRefs(pr?.requested_reviewers),
          requested_teams: extractGitHubTeamSlugs(pr?.requested_teams),
          mentions: extracted.mentions,
          team_mentions: extracted.team_mentions,
          base_branch: str(pr?.base?.ref, 160),
          head_branch: str(pr?.head?.ref, 160),
          branch: str(pr?.head?.ref, 160),
          head_sha: str(pr?.head?.sha ?? comment?.commit_id, 64),
          ...(input.changed_files.length ? { changed_files: [...input.changed_files] } : {}),
          actor: input.actor ?? commentAuthor,
          actor_user_id: input.actor_user_id ?? (input.actor ? null : commentAuthorUserId),
          html_url: str(comment?.html_url ?? pr?.html_url, 500),
          pr_url: str(pr?.html_url, 500),
          created_at: str(comment?.created_at, 64),
        };
      },
    };
  }

  if (event === 'workflow_run' && action === 'completed') {
    const run = p?.workflow_run;
    const runId = input.run_id;
    if (!run || !runId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const attempt = posInt(run?.run_attempt) ?? 1;
    const prs = extractPrRefs(run?.pull_requests);
    const dedupKey = `workflow_run:${runId}:${attempt}`;
    return {
      eventType: 'workflow_run.completed',
      dedupKey,
      eventKey: `gh:workflow_run.completed:${repositoryId}:${runId}:${attempt}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'workflow_run.completed',
        workflow_id: posInt(run?.workflow_id ?? p?.workflow?.id),
        workflow_name: input.workflow_name,
        workflow_path: input.workflow_path,
        run_name: input.run_name,
        workflow_run_name: input.display_title ?? input.run_name,
        display_title: input.display_title,
        run_id: runId,
        run_number: posInt(run?.run_number),
        run_attempt: attempt,
        branch: str(run?.head_branch, 160),
        head_sha: str(run?.head_sha, 64),
        pr_number: prs[0]?.number ?? null,
        pull_requests: prs,
        conclusion: input.conclusion,
        trigger_event: input.trigger_event,
        schedule_guard_fallback: Boolean(input.scheduleGuardFallback),
        ...(input.scheduleGuardFallback
          ? {
              schedule_guard_cycle_key: input.scheduleGuardFallback.cycle_key,
              schedule_guard_dispatch_id: input.scheduleGuardFallback.dispatch_id,
            }
          : {}),
        bot_dispatched: Boolean(input.botDispatch),
        ...(input.botDispatch
          ? {
              bot_dispatch_source: input.botDispatch.matched_by,
              bot_dispatch_task_id: input.botDispatch.task_id,
            }
          : {}),
        actor: input.actor,
        actor_user_id: input.actor_user_id,
        html_url: str(run?.html_url, 500),
        created_at: str(run?.created_at, 64),
        updated_at: str(run?.updated_at, 64),
      }),
    };
  }

  if (event === 'workflow_job' && action === 'completed') {
    const job = p?.workflow_job;
    const jobId = input.job_id;
    if (!job || !jobId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const dedupKey = `workflow_job:${jobId}`;
    return {
      eventType: 'workflow_job.completed',
      dedupKey,
      eventKey: `gh:workflow_job.completed:${repositoryId}:${jobId}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'workflow_job.completed',
        job_id: jobId,
        job_name: str(job?.name, 200),
        run_id: input.run_id,
        workflow_name: input.workflow_name,
        workflow_path: input.workflow_path,
        run_name: input.display_title ?? input.workflow_name,
        workflow_run_name: input.display_title ?? input.workflow_name,
        display_title: input.display_title,
        branch: str(job?.head_branch, 160),
        head_sha: str(job?.head_sha, 64),
        pr_number: input.object_numbers[0] ?? null,
        conclusion: input.conclusion,
        trigger_event: input.trigger_event,
        schedule_guard_fallback: Boolean(input.scheduleGuardFallback),
        ...(input.scheduleGuardFallback
          ? {
              schedule_guard_cycle_key: input.scheduleGuardFallback.cycle_key,
              schedule_guard_dispatch_id: input.scheduleGuardFallback.dispatch_id,
            }
          : {}),
        bot_dispatched: Boolean(input.botDispatch),
        ...(input.botDispatch
          ? {
              bot_dispatch_source: input.botDispatch.matched_by,
              bot_dispatch_task_id: input.botDispatch.task_id,
            }
          : {}),
        runner_name: str(job?.runner_name, 120),
        actor: input.actor,
        actor_user_id: input.actor_user_id,
        html_url: str(job?.html_url, 500),
        started_at: str(job?.started_at, 64),
        completed_at: str(job?.completed_at, 64),
      }),
    };
  }

  if (event === 'release' && action === 'published') {
    const release = p?.release;
    const releaseId = posInt(release?.id);
    const tagName = str(release?.tag_name, 160);
    if (!releaseId && !tagName) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const dedupKey = releaseId ? `release:${releaseId}` : `release:${tagName}`;
    return {
      eventType: 'release.published',
      dedupKey,
      eventKey: `gh:release.published:${repositoryId}:${dedupKey}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'release.published',
        release_id: releaseId,
        tag_name: tagName,
        title: str(release?.name, 300) ?? tagName,
        body_excerpt: str(release?.body, 1200),
        prerelease: Boolean(release?.prerelease),
        draft: Boolean(release?.draft),
        target_commitish: str(release?.target_commitish, 160),
        branch: str(release?.target_commitish, 160),
        author: str(release?.author?.login, 120),
        author_user_id: extractGitHubUserId(release?.author?.id),
        actor: input.actor ?? str(release?.author?.login, 120),
        actor_user_id: input.actor_user_id ?? (input.actor ? null : extractGitHubUserId(release?.author?.id)),
        html_url: str(release?.html_url, 500),
        published_at: str(release?.published_at, 64),
      }),
    };
  }

  if (event === 'push') {
    const ref = str(p?.ref, 260);
    const after = str(p?.after, 64);
    const before = str(p?.before, 64);
    const branch = ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
    const dedupKey = `push:${branch ?? ref ?? 'unknown'}:${after ? after.slice(0, 12) : (deliveryId || nowMs)}`;
    const commitsCount = Array.isArray(p?.commits) ? p.commits.length : 0;
    const compareUrl = str(p?.compare, 500);
    return {
      eventType: 'push',
      dedupKey,
      eventKey: `gh:push:${repositoryId}:${dedupKey}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'push',
        ref,
        branch,
        before,
        after,
        head_sha: input.head_sha,
        created: Boolean(p?.created),
        deleted: Boolean(p?.deleted),
        forced: Boolean(p?.forced),
        commits_count: commitsCount,
        changed_files: [...input.changed_files],
        pusher: str(p?.pusher?.name ?? p?.pusher?.login, 120),
        actor: input.actor ?? str(p?.pusher?.name, 120),
        actor_user_id: input.actor_user_id,
        compare_url: compareUrl,
        html_url: compareUrl,
      }),
    };
  }

  if (event === 'check_run' && action === 'completed') {
    const checkRun = p?.check_run;
    const checkRunId = posInt(checkRun?.id);
    if (!checkRun || !checkRunId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const prs = extractPrRefs(checkRun.pull_requests ?? checkRun.check_suite?.pull_requests);
    const dedupKey = `check_run:${checkRunId}`;
    return {
      eventType: 'check_run.completed',
      dedupKey,
      eventKey: `gh:check_run.completed:${repositoryId}:${checkRunId}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'check_run.completed',
        check_run_id: checkRunId,
        run_id: checkRunId,
        check_name: str(checkRun.name, 200),
        check_conclusion: input.conclusion,
        status: str(checkRun.status, 40)?.toLowerCase() ?? null,
        conclusion: input.conclusion,
        pr_number: prs[0]?.number ?? null,
        pull_requests: prs,
        branch: str(checkRun.check_suite?.head_branch, 160),
        head_sha: str(checkRun.head_sha, 64),
        actor: input.actor,
        actor_user_id: input.actor_user_id,
        html_url: str(checkRun.html_url, 500),
        started_at: str(checkRun.started_at, 64),
        completed_at: str(checkRun.completed_at, 64),
      }),
    };
  }

  if (event === 'check_suite' && action === 'completed') {
    const suite = p?.check_suite;
    const suiteId = posInt(suite?.id);
    if (!suite || !suiteId) return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    const prs = extractPrRefs(suite.pull_requests);
    const dedupKey = `check_suite:${suiteId}`;
    return {
      eventType: 'check_suite.completed',
      dedupKey,
      eventKey: `gh:check_suite.completed:${repositoryId}:${suiteId}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'check_suite.completed',
        check_suite_id: suiteId,
        run_id: suiteId,
        status: str(suite.status, 40)?.toLowerCase() ?? null,
        conclusion: input.conclusion,
        branch: str(suite.head_branch, 160),
        head_branch: str(suite.head_branch, 160),
        head_sha: str(suite.head_sha, 64),
        app_slug: str(suite.app?.slug, 120),
        app_name: str(suite.app?.name, 160),
        pr_number: prs[0]?.number ?? null,
        pull_requests: prs,
        actor: input.actor,
        actor_user_id: input.actor_user_id,
        html_url: str(suite.html_url, 500),
        created_at: str(suite.created_at, 64),
        updated_at: str(suite.updated_at, 64),
      }),
    };
  }

  if (event === 'status') {
    const state = str(p?.state, 32)?.toLowerCase();
    if (!state || !['pending', 'success', 'failure', 'error'].includes(state)) {
      return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    }
    const statusId = posInt(p?.id);
    const branches = Array.isArray(p?.branches)
      ? p.branches
          .map((b: any) => str(b?.name, 160))
          .filter((v: string | null): v is string => Boolean(v))
          .slice(0, 20)
      : [];
    const dedupKey = statusId ? `status:${statusId}` : `status:${input.head_sha || 'na'}:${str(p?.context, 80) || 'default'}:${state}`;
    return {
      eventType: 'status',
      dedupKey,
      eventKey: `gh:status:${repositoryId}:${dedupKey}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'status',
        status_id: statusId,
        context: str(p?.context, 200),
        state,
        conclusion: state,
        description: str(p?.description, 300),
        head_sha: input.head_sha,
        sha: str(p?.sha, 64),
        branch: branches[0] ?? null,
        branches,
        target_url: str(p?.target_url, 500),
        html_url: str(p?.target_url, 500),
        actor: input.actor,
        actor_user_id: input.actor_user_id,
        created_at: str(p?.created_at, 64),
        updated_at: str(p?.updated_at, 64),
      }),
    };
  }

  if (event === 'deployment_status') {
    const ds = p?.deployment_status;
    const dep = p?.deployment;
    const state = str(ds?.state, 32)?.toLowerCase();
    if (!state || !['error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success'].includes(state)) {
      return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
    }
    const depId = posInt(dep?.id);
    const dsId = posInt(ds?.id);
    const ref = str(dep?.ref, 160);
    const branch = ref ? ref.replace(/^refs\/heads\//, '') : null;
    const dedupKey = dsId ? `deployment_status:${dsId}` : `deployment_status:${depId || 'na'}:${state}:${deliveryId || nowMs}`;
    return {
      eventType: 'deployment_status',
      dedupKey,
      eventKey: `gh:deployment_status:${repositoryId}:${dedupKey}`,
      buildData: () => ({
        repository: repositoryFullName,
        event_type: 'deployment_status',
        deployment_id: depId,
        deployment_status_id: dsId,
        environment: str(ds?.environment ?? dep?.environment, 160),
        state,
        conclusion: state,
        description: str(ds?.description, 300),
        ref,
        branch,
        head_sha: input.head_sha,
        sha: str(dep?.sha, 64),
        target_url: str(ds?.target_url, 500),
        environment_url: str(ds?.environment_url, 500),
        html_url: str(ds?.target_url ?? ds?.environment_url, 500),
        actor: input.actor ?? str(ds?.creator?.login, 120),
        actor_user_id: input.actor_user_id ?? (input.actor ? null : extractGitHubUserId(ds?.creator?.id)),
        created_at: str(ds?.created_at, 64),
        updated_at: str(ds?.updated_at, 64),
      }),
    };
  }

  return { eventType: null, dedupKey: null, eventKey: null, buildData: () => null };
}

function buildContextCore(
  input: BuildNormalizedWebhookContextInput,
  enrichment: {
    enriched: boolean;
    resolvedJobMeta: ResolvedWorkflowJobMetadata | null;
    scheduleGuardFallback: ScheduleGuardFallbackMatch | null;
    botDispatch: BotDispatchMatch | null;
    botDispatchResolved: boolean;
  },
): NormalizedWebhookContext {
  const p = (input.payload && typeof input.payload === 'object' ? input.payload : {}) as any;
  const event = String(input.event || '').trim().toLowerCase();
  const normalizedEvent = normalizeWebhookEventName(event);
  const action = typeof p?.action === 'string' && p.action.trim() ? p.action.trim().toLowerCase() : null;
  const route = normalizedEvent + (action ? `.${action}` : '');
  const nowMs = input.nowMs ?? Date.now();
  const repositoryFullName = String(
    input.repositoryFullName
    ?? p?.repository?.full_name
    ?? input.repositoryId,
  );
  const deliveryId = input.deliveryId ?? null;
  const deliveryRecordId = input.deliveryRecordId ?? null;

  const { resolvedJobMeta, scheduleGuardFallback, botDispatch } = enrichment;
  const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;

  const run_id = posInt(p?.workflow_run?.id ?? p?.workflow_job?.run_id ?? p?.check_run?.id ?? p?.check_suite?.id);
  const job_id = event === 'workflow_job' ? posInt(p?.workflow_job?.id) : null;
  const job_name = str(p?.workflow_job?.name, 200);
  const check_run_id = event === 'check_run' ? posInt(p?.check_run?.id) : null;
  const check_name = event === 'check_run' ? str(p?.check_run?.name, 200) : null;
  const status_id = event === 'status' ? posInt(p?.id) : null;
  const status_context = event === 'status' ? str(p?.context, 200) : null;
  const statusStateRaw = event === 'status' ? str(p?.state, 32)?.toLowerCase() ?? null : null;
  const status_state = statusStateRaw && ['pending', 'success', 'failure', 'error'].includes(statusStateRaw) ? statusStateRaw : null;
  const status_branches = Object.freeze(
    event === 'status' && Array.isArray(p?.branches)
      ? p.branches
          .map((b: any) => str(b?.name, 160))
          .filter((v: string | null): v is string => Boolean(v))
          .slice(0, 20)
      : [],
  );

  const workflow_path = event === 'workflow_job'
    ? (str(wf?.path, 260) ?? resolvedJobMeta?.workflow_path ?? null)
    : str(wf?.path ?? p?.workflow_run?.path, 260);
  const workflow_name = event === 'workflow_job'
    ? (str(p?.workflow_job?.workflow_name ?? wf?.name, 200) ?? resolvedJobMeta?.workflow_name ?? null)
    : str(wf?.name ?? p?.workflow_run?.name, 200);
  const run_name = event === 'workflow_run'
    ? str(p?.workflow_run?.name ?? wf?.name, 260)
    : event === 'workflow_job'
      ? str(resolvedJobMeta?.display_title ?? workflow_name, 260)
      : null;
  const display_title = event === 'workflow_run'
    ? str(p?.workflow_run?.display_title ?? p?.workflow_run?.name ?? wf?.name, 260)
    : event === 'workflow_job'
      ? str(resolvedJobMeta?.display_title ?? workflow_name, 260)
      : null;

  const workflowCandidatesRaw = [
    p?.workflow_run?.name,
    p?.workflow_run?.path,
    basenameOf(p?.workflow_run?.path),
    p?.workflow_run?.workflow_id != null ? String(p.workflow_run.workflow_id) : null,
    wf?.name,
    wf?.path,
    basenameOf(wf?.path),
    wf?.id != null ? String(wf.id) : null,
    event === 'workflow_job' ? workflow_path : null,
    event === 'workflow_job' ? basenameOf(workflow_path) : null,
    event === 'workflow_job' ? resolvedJobMeta?.workflow_name : null,
    p?.workflow_job?.workflow_name,
    p?.workflow_job?.name,
    p?.check_run?.name,
    p?.check_suite?.app?.slug,
    p?.check_suite?.app?.name,
  ];
  const workflow_candidates = Object.freeze([
    ...new Set(
      workflowCandidatesRaw
        .filter((v): v is string => typeof v === 'string' && !!v.trim())
        .map(v => v.trim().toLowerCase()),
    ),
  ]);

  const shaRaw =
    p?.workflow_run?.head_sha ??
    p?.workflow_job?.head_sha ??
    p?.check_suite?.head_sha ??
    p?.check_run?.head_sha ??
    p?.pull_request?.head?.sha ??
    p?.comment?.commit_id ??
    p?.deployment?.sha ??
    p?.sha ??
    (typeof p?.after === 'string' && !/^0+$/.test(p.after) ? p.after : null);
  const head_sha = typeof shaRaw === 'string' && /^[a-f0-9]{7,40}$/i.test(shaRaw.trim())
    ? shaRaw.trim().toLowerCase()
    : null;

  const branchRaw =
    p?.workflow_run?.head_branch ??
    p?.workflow_job?.head_branch ??
    p?.check_suite?.head_branch ??
    p?.check_run?.check_suite?.head_branch ??
    p?.pull_request?.head?.ref ??
    p?.release?.target_commitish ??
    (typeof p?.ref === 'string' && p.ref.startsWith('refs/heads/') ? p.ref.slice('refs/heads/'.length) : null) ??
    (typeof p?.deployment?.ref === 'string' ? p.deployment.ref.replace(/^refs\/heads\//, '') : null) ??
    (Array.isArray(p?.branches) && typeof p.branches[0]?.name === 'string' ? p.branches[0].name : null);
  const branch = str(branchRaw, 160);
  const base_branch = str(p?.pull_request?.base?.ref, 160);

  const nums = new Set<number>();
  for (const candidate of [
    p?.issue?.number,
    p?.pull_request?.number,
    ...(event === 'workflow_job' && resolvedJobMeta?.pr_number ? [resolvedJobMeta.pr_number] : []),
    ...(Array.isArray(p?.workflow_run?.pull_requests) ? p.workflow_run.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_suite?.pull_requests) ? p.check_suite.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_run?.pull_requests) ? p.check_run.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_run?.check_suite?.pull_requests) ? p.check_run.check_suite.pull_requests.map((pr: any) => pr?.number) : []),
  ]) {
    const n = posInt(candidate);
    if (n !== null) nums.add(n);
  }
  const object_numbers = Object.freeze([...nums]);

  const conclusionRaw =
    p?.workflow_run?.conclusion ??
    p?.workflow_job?.conclusion ??
    p?.check_suite?.conclusion ??
    p?.check_run?.conclusion ??
    p?.deployment_status?.state ??
    p?.state ??
    null;
  const conclusion = typeof conclusionRaw === 'string' && conclusionRaw.trim()
    ? conclusionRaw.trim().toLowerCase()
    : null;

  const merged = p?.pull_request
    ? (
        p.pull_request.merged === true
        || (typeof p.pull_request.merged_at === 'string' && Number.isFinite(Date.parse(p.pull_request.merged_at)))
        ? true
        : typeof p.pull_request.merged === 'boolean'
          ? p.pull_request.merged
          : null
      )
    : null;

  const triggerEventRaw = p?.workflow_run?.event ?? (event === 'workflow_job' ? resolvedJobMeta?.trigger_event : null) ?? null;
  const trigger_event = typeof triggerEventRaw === 'string' && triggerEventRaw.trim()
    ? triggerEventRaw.trim().toLowerCase()
    : null;

  const createdRaw = p?.workflow_run?.created_at ?? p?.workflow_job?.created_at ?? p?.workflow_job?.started_at ?? null;
  const parsedCreatedMs = typeof createdRaw === 'string' ? Date.parse(createdRaw) : NaN;
  const created_at_ms = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : null;

  const { actor, actor_user_id } = resolveActorAndUserId(event, p);

  const changed_files = Object.freeze(extractInlineChangedFiles(event, p));

  const ciAlert = extractCiAlertFact(event, p, deliveryRecordId, {
    workflow_name,
    workflow_path,
    branch,
    head_sha,
    actor,
  });

  const canonical = resolveCanonicalWebhookMeta({
    repositoryId: input.repositoryId,
    repositoryFullName,
    event,
    action,
    deliveryId,
    nowMs,
    p,
    actor,
    actor_user_id,
    merged,
    run_id,
    job_id,
    job_name,
    workflow_name,
    workflow_path,
    display_title,
    run_name,
    branch,
    base_branch,
    head_sha,
    conclusion,
    trigger_event,
    object_numbers,
    changed_files,
    scheduleGuardFallback,
    botDispatch,
  });

  let cachedDefaultEnvelope: CanonicalEventEnvelope | null | undefined;

  const ctx: NormalizedWebhookContext = {
    repositoryId: input.repositoryId,
    repositoryFullName,
    event,
    normalizedEvent,
    action,
    route,
    deliveryId,
    deliveryRecordId,
    nowMs,
    payload: input.payload,
    run_id,
    job_id,
    job_name,
    check_run_id,
    check_name,
    status_id,
    status_context,
    status_state,
    status_branches,
    workflow_name,
    workflow_path,
    display_title,
    run_name,
    workflow_candidates,
    trigger_event,
    created_at_ms,
    object_numbers,
    head_sha,
    branch,
    base_branch,
    conclusion,
    merged,
    actor,
    actor_user_id,
    changed_files,
    enriched: enrichment.enriched,
    resolvedJobMeta,
    scheduleGuardFallback,
    botDispatch,
    botDispatchResolved: enrichment.botDispatchResolved,
    ciAlert,
    canonicalEventType: canonical.eventType,
    canonicalDedupKey: canonical.dedupKey,
    canonicalEventKey: canonical.eventKey,
    toCanonicalEnvelope(options = {}) {
      if (!canonical.eventType || !canonical.dedupKey) return null;
      const hasCustom = Boolean(options.overrideData || options.includeRaw || options.store);
      if (!hasCustom && cachedDefaultEnvelope !== undefined) return cachedDefaultEnvelope;
      const baseData = canonical.buildData();
      if (!baseData) {
        if (!hasCustom) cachedDefaultEnvelope = null;
        return null;
      }
      const data: Json = options.overrideData ? { ...baseData, ...options.overrideData } : baseData;
      const envelope = buildCanonicalEventEnvelope({
        event_type: canonical.eventType,
        occurred_at: nowMs,
        project_id: input.repositoryId,
        repository: repositoryFullName,
        actor,
        dedup_key: canonical.dedupKey,
        data,
        raw: options.includeRaw ? input.payload : undefined,
        store: options.store ?? null,
      });
      if (!hasCustom) cachedDefaultEnvelope = envelope;
      return envelope;
    },
  };

  return Object.freeze(ctx);
}

/** Pure synchronous webhook normalization with zero DB queries (used for non-workflow events or standalone callers). */
export function createNormalizedWebhookContextFromPayload(
  input: Omit<BuildNormalizedWebhookContextInput, 'enrich'> & {
    resolvedJobMeta?: ResolvedWorkflowJobMetadata | null;
    scheduleGuardFallback?: ScheduleGuardFallbackMatch | null;
    botDispatch?: BotDispatchMatch | null;
    botDispatchResolved?: boolean;
  },
): NormalizedWebhookContext {
  return buildContextCore(input, {
    enriched: false,
    resolvedJobMeta: input.resolvedJobMeta ?? null,
    scheduleGuardFallback: input.scheduleGuardFallback ?? null,
    botDispatch: input.botDispatch ?? null,
    botDispatchResolved: input.botDispatchResolved ?? false,
  });
}

/**
 * Single-pass webhook normalization and metadata enrichment performed ONCE before downstream fan-out in
 * `processWebhookDelivery`:
 * - Runs `resolveWorkflowJobMetadata` at most once (only for `workflow_job`).
 * - Runs `findScheduleGuardFallbackByRunId` and `matchBotDispatchedWebhook` at most once (only for completed
 *   `workflow_run` / `workflow_job` when `enrich !== false`).
 * - Extracts universal webhook facts once and exposes a lazily built Draft 2020-12 `CanonicalEventEnvelope`.
 */
export async function buildNormalizedWebhookContext(
  store: Store,
  input: BuildNormalizedWebhookContextInput,
): Promise<NormalizedWebhookContext> {
  const shouldEnrich = input.enrich !== false && Boolean(input.repositoryId);
  const event = String(input.event || '').trim().toLowerCase();
  const p = (input.payload && typeof input.payload === 'object' ? input.payload : {}) as any;
  const action = typeof p?.action === 'string' && p.action.trim() ? p.action.trim().toLowerCase() : null;
  const nowMs = input.nowMs ?? Date.now();

  let resolvedJobMeta: ResolvedWorkflowJobMetadata | null = null;
  let scheduleGuardFallback: ScheduleGuardFallbackMatch | null = null;
  let botDispatch: BotDispatchMatch | null = null;
  let botDispatchResolved = false;

  if (shouldEnrich) {
    const isCompletedWorkflowEvent = (event === 'workflow_run' || event === 'workflow_job') && action === 'completed';
    if (event === 'workflow_job' && isCompletedWorkflowEvent) {
      const runId = posInt(p?.workflow_job?.run_id);
      const [jobMetaRes, guardRes] = await Promise.allSettled([
        resolveWorkflowJobMetadata(store, input.repositoryId, input.payload),
        findScheduleGuardFallbackByRunId(store, input.repositoryId, runId),
      ]);
      if (jobMetaRes.status === 'rejected') throw jobMetaRes.reason;
      if (guardRes.status === 'rejected') throw guardRes.reason;
      resolvedJobMeta = jobMetaRes.value;
      scheduleGuardFallback = guardRes.value;
      botDispatch = scheduleGuardFallback
        ? null
        : await matchBotDispatchedWebhook(store, input.repositoryId, event, input.payload, nowMs, {
            resolvedJobMeta,
            scheduleGuardFallbackChecked: true,
          });
      botDispatchResolved = true;
    } else if (event === 'workflow_job') {
      resolvedJobMeta = await resolveWorkflowJobMetadata(store, input.repositoryId, input.payload);
    } else if (isCompletedWorkflowEvent) {
      const runId = posInt(p?.workflow_run?.id);
      scheduleGuardFallback = await findScheduleGuardFallbackByRunId(store, input.repositoryId, runId);
      botDispatch = scheduleGuardFallback
        ? null
        : await matchBotDispatchedWebhook(store, input.repositoryId, event, input.payload, nowMs, {
            resolvedJobMeta,
            scheduleGuardFallbackChecked: true,
          });
      botDispatchResolved = true;
    }
  }

  return buildContextCore(
    { ...input, nowMs },
    {
      enriched: shouldEnrich,
      resolvedJobMeta,
      scheduleGuardFallback,
      botDispatch,
      botDispatchResolved,
    },
  );
}

/**
 * Application-layer replacement for the legacy `schedule_ci_event` PL/pgSQL trigger on `deliveries`.
 * Runs inside the delivery completion transaction, reusing the already-parsed `NormalizedWebhookContext`
 * (`ctx.ciAlert`) and the partial index `channel_event_feed_incident (project_id, event_type, incident)`
 * so `ci.recovered` only emits when a prior `ci.failed` incident exists for the same run.
 */
export async function recordCiFeedEventFromWebhook(
  sql: Queryable,
  store: Store,
  ctx: NormalizedWebhookContext,
): Promise<number | null> {
  const alert = ctx.ciAlert;
  if (!alert || !ctx.repositoryId) return null;

  if (alert.event_type === 'ci.recovered') {
    const prior = await sql`
      SELECT 1 AS hit FROM channel_event_feed
      WHERE project_id = ${ctx.repositoryId}
        AND event_type = 'ci.failed'
        AND incident = ${alert.incident}
      LIMIT 1`;
    if (!prior.length) return null;
  }

  const rawPayload: Json = {
    repository: ctx.repositoryFullName,
    event_type: alert.event_type,
    source_event: alert.source_event,
    run_id: alert.run_id,
    conclusion: alert.conclusion,
    delivery_id: ctx.deliveryRecordId,
    incident: alert.incident,
    ...(alert.workflow_name ? { workflow_name: alert.workflow_name } : {}),
    ...(alert.workflow_path ? { workflow_path: alert.workflow_path } : {}),
    ...(alert.check_name ? { check_name: alert.check_name } : {}),
    ...(alert.branch ? { branch: alert.branch } : {}),
    ...(alert.head_sha ? { head_sha: alert.head_sha } : {}),
    ...(alert.actor ? { actor: alert.actor } : {}),
    ...(alert.html_url ? { html_url: alert.html_url } : {}),
  };
  const cleanPayload = publicContent(rawPayload, configuredRedactor(store, ctx.repositoryId)) as Json;
  let encoded = JSON.stringify(cleanPayload);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CI_PAYLOAD_BYTES) {
    encoded = JSON.stringify({
      repository: ctx.repositoryFullName,
      event_type: alert.event_type,
      source_event: alert.source_event,
      run_id: alert.run_id,
      conclusion: alert.conclusion,
      delivery_id: ctx.deliveryRecordId,
      incident: alert.incident,
    });
  }

  return appendPlatformEvent(sql, {
    event_key: alert.event_key,
    project_id: ctx.repositoryId,
    event_type: alert.event_type,
    dedup_key: alert.event_key,
    incident: alert.incident,
    payload: encoded,
    created_at: ctx.nowMs,
  });
}
