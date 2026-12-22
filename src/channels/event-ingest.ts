import { findScheduleGuardFallbackByRunId } from '../actions/schedule-guard-storage.js';
import { Redactor } from '../agent/common.js';
import { configuredRedactor, publicContent, publicText } from '../core/redaction.js';
import { digest, type Json } from '../core/security.js';
import { pruneScriptErrorBuckets } from '../events/escalation.js';
import { detectScriptDataDependencies } from '../events/schemas.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import type { Row, Store } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { oldRow } from '../tasks/repo/shape.js';
import { readTask } from '../tasks/repo/tasks.js';
import { formatTaskTitle } from '../tasks/summary.js';
import { matchBotDispatchedWebhook } from '../tasks/workflow-dispatch.js';
import { resolveWorkflowJobMetadata } from '../triggers/storage.js';
import { CHANNEL_EVENT_LIMITS, type ChannelEventType, type ChannelNormalizedEvent } from './event-catalog.js';
import { notifyChannelWork } from './repo.js';
import { extractTaskDeliveryLinks, extractTaskSummaryText } from './task-results.js';

const MAX_PAYLOAD_BYTES = 16 * 1024;
const NEEDS_HUMAN_STATUSES = new Set([
  'needs_help',
  'waiting_permission',
  'waiting_configuration',
  'waiting_environment',
  'waiting_publication',
  'needs_replan',
]);
const TERMINAL_TASK_STATUSES = new Set(['completed', 'succeeded', 'pr_opened', 'failed', 'cancelled']);
const HUMAN_DECISION_REVIEW_CONCLUSIONS = new Set(['needs_information', 'human_decision_required']);

function str(value: unknown, max = 300): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function posInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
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

const MAX_PR_CHANGED_FILES = 300;
const MAX_PR_FILE_PAGES = 3;

function extractPayloadChangedFiles(pr: any): string[] {
  if (!Array.isArray(pr?.files)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const name = typeof raw === 'string' ? raw.trim().slice(0, 260) : '';
    if (!name || seen.has(name) || out.length >= MAX_PR_CHANGED_FILES) return;
    seen.add(name);
    out.push(name);
  };
  for (const f of pr.files) {
    if (typeof f === 'string') {
      push(f);
    } else if (f && typeof f === 'object') {
      push(f.filename);
      push(f.previous_filename);
    }
    if (out.length >= MAX_PR_CHANGED_FILES) break;
  }
  return out;
}

function compactPayload(store: Store, payload: Json): string {
  const redactor = configuredRedactor(store);
  const clean = publicContent(payload, redactor) as Json;
  let encoded = JSON.stringify(clean);
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_PAYLOAD_BYTES) return encoded;
  // Shrink long excerpt fields proportionally if payload exceeds the 16 KiB cap.
  const trimmed: Json = { ...clean };
  for (const field of ['body_excerpt', 'comment_body_excerpt', 'review_body_excerpt', 'root_cause_summary', 'summary_excerpt']) {
    if (typeof trimmed[field] === 'string' && String(trimmed[field]).length > 400) {
      trimmed[field] = String(trimmed[field]).slice(0, 400) + '…';
    }
  }
  if (Array.isArray(trimmed.changed_files) && trimmed.changed_files.length > 40) {
    trimmed.changed_files = trimmed.changed_files.slice(0, 40);
  }
  if (Array.isArray(trimmed.paths) && trimmed.paths.length > 40) {
    trimmed.paths = trimmed.paths.slice(0, 40);
  }
  encoded = JSON.stringify(trimmed);
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_PAYLOAD_BYTES) return encoded;
  return JSON.stringify({
    repository: trimmed.repository ?? null,
    event_type: trimmed.event_type ?? null,
    title: typeof trimmed.title === 'string' ? trimmed.title.slice(0, 240) : null,
    html_url: trimmed.html_url ?? null,
    truncated: true,
  });
}

/**
 * Atomically records a normalized channel event into `channel_event_feed` under the shared advisory lock so the
 * fan-out cursor never skips an uncommitted row. Idempotent on `event_key`.
 */
export async function recordChannelEvent(store: Store, event: ChannelNormalizedEvent): Promise<number | null> {
  const encoded = compactPayload(store, event.payload);
  const inserted = await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('channel_event_feed', 0))`;
    const rows = await sql`INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
      VALUES (${event.event_key}, ${event.project_id}, ${event.event_type}, ${event.dedup_key}, ${encoded}, ${event.created_at})
      ON CONFLICT (event_key) DO NOTHING
      RETURNING id`;
    return rows.length ? Number(rows[0]!.id) : null;
  });
  if (inserted !== null) {
    await notifyChannelWork(store);
  }
  return inserted;
}

async function needsPrPathFetch(store: Store, projectId: string, eventType: ChannelEventType): Promise<boolean> {
  const rows = await store.pg.sql`SELECT filters, filter_script, projects, events FROM channel_event_subscriptions WHERE state='active'`;
  for (const row of rows) {
    try {
      const projects = JSON.parse(String(row.projects)) as string[];
      if (!Array.isArray(projects) || !projects.includes(projectId)) continue;
      const events = JSON.parse(String(row.events)) as string[];
      if (!Array.isArray(events) || !events.includes(eventType)) continue;
      const filters = JSON.parse(String(row.filters)) as Record<string, unknown>;
      if (Array.isArray(filters?.path_patterns) && filters.path_patterns.length > 0) return true;
      if (typeof row.filter_script === 'string' && detectScriptDataDependencies(row.filter_script).includes('pr.changed_files')) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

async function fetchPrChangedFilesIfNeeded(
  store: Store,
  repositoryId: string,
  eventType: ChannelEventType,
  prNumber: number,
  githubUrl?: string,
): Promise<string[]> {
  if (!await needsPrPathFetch(store, repositoryId, eventType)) return [];
  const repo = await readRepository(store, repositoryId);
  if (!repo) return [];
  const github = new GitHub(store, repo, new Redactor(), async () => {}, githubUrl);
  try {
    await github.connect(false, { pull_requests: 'read' }, undefined, false);
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (raw: unknown) => {
      const name = typeof raw === 'string' ? raw.trim().slice(0, 260) : '';
      if (!name || seen.has(name) || out.length >= MAX_PR_CHANGED_FILES) return;
      seen.add(name);
      out.push(name);
    };
    for (let page = 1; page <= MAX_PR_FILE_PAGES && out.length < MAX_PR_CHANGED_FILES; page++) {
      const res = await github.request('GET', github.path(`/pulls/${prNumber}/files?per_page=100&page=${page}`));
      const files = Array.isArray(res) ? res : [];
      for (const f of files) {
        push(f?.filename);
        push(f?.previous_filename);
      }
      if (files.length < 100) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    if (github.token && (await readAccount(store, String(repo.account_id)))?.type === 'github_app') {
      await revokeInstallationToken(githubUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }
}

/**
 * Normalizes and records accepted GitHub webhook events into `channel_event_feed`.
 * Never throws to callers so webhook delivery is never blocked by subscription ingestion.
 */
export async function ingestWebhookChannelEvent(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: { now?: number; githubUrl?: string } = {},
): Promise<number | null> {
  try {
    const nowMs = options.now ?? Date.now();
    const repo = store.directory.project(repositoryId) ?? (await readRepository(store, repositoryId));
    const repoFullName = String(repo?.full_name ?? (payload.repository as Json | undefined)?.full_name ?? repositoryId);
    const p = payload as any;
    const action = typeof p?.action === 'string' ? p.action.toLowerCase() : '';
    const senderLogin = str(p?.sender?.login, 120);

    if (event === 'issues' && ['opened', 'labeled', 'closed'].includes(action)) {
      const issue = p?.issue;
      const num = posInt(issue?.number);
      if (!num) return null;
      const eventType = `issue.${action}` as ChannelEventType;
      const addedLabel = action === 'labeled' ? str(p?.label?.name, 120) : null;
      const suffix = action === 'opened'
        ? 'opened'
        : action === 'labeled'
          ? `labeled:${(addedLabel ?? '').toLowerCase()}:${deliveryId || String(issue?.updated_at || nowMs)}`
          : `closed:${deliveryId || String(issue?.updated_at || nowMs)}`;
      const dedupKey = `issue:${num}:${suffix}`;
      return await recordChannelEvent(store, {
        event_key: `gh:${eventType}:${repositoryId}:${dedupKey}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: eventType,
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: eventType,
          issue_number: num,
          title: str(issue?.title, 300),
          body_excerpt: str(issue?.body, 1200),
          state: str(issue?.state, 32),
          ...(action === 'closed' ? { state_reason: str(issue?.state_reason, 64) } : {}),
          labels: labelNames(issue?.labels),
          ...(addedLabel ? { added_label: addedLabel } : {}),
          author: str(issue?.user?.login, 120),
          assignees: loginNames(issue?.assignees),
          actor: senderLogin ?? str(issue?.user?.login, 120),
          html_url: str(issue?.html_url, 500),
          created_at: str(issue?.created_at, 64),
        },
      });
    }

    if (event === 'issue_comment' && action === 'created') {
      const issue = p?.issue;
      const comment = p?.comment;
      const num = posInt(issue?.number);
      const commentId = posInt(comment?.id);
      if (!num || !commentId) return null;
      const dedupKey = `issue_comment:${commentId}`;
      return await recordChannelEvent(store, {
        event_key: `gh:issue.commented:${repositoryId}:${commentId}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: 'issue.commented',
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: 'issue.commented',
          issue_number: num,
          is_pull_request: Boolean(issue?.pull_request),
          title: str(issue?.title, 300),
          comment_id: commentId,
          comment_body_excerpt: str(comment?.body, 1200),
          labels: labelNames(issue?.labels),
          author: str(comment?.user?.login, 120),
          issue_author: str(issue?.user?.login, 120),
          assignees: loginNames(issue?.assignees),
          actor: senderLogin ?? str(comment?.user?.login, 120),
          html_url: str(comment?.html_url ?? issue?.html_url, 500),
          issue_url: str(issue?.html_url, 500),
          created_at: str(comment?.created_at, 64),
        },
      });
    }

    if (event === 'pull_request' && ['opened', 'ready_for_review', 'closed'].includes(action)) {
      const pr = p?.pull_request;
      const num = posInt(pr?.number);
      if (!num) return null;
      const isMerged = action === 'closed' && (
        pr?.merged === true
        || (typeof pr?.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)))
      );
      const eventType: ChannelEventType = action === 'opened'
        ? 'pull_request.opened'
        : action === 'ready_for_review'
          ? 'pull_request.ready_for_review'
          : isMerged
            ? 'pull_request.merged'
            : 'pull_request.closed';
      const headSha = str(pr?.head?.sha, 64);
      const dedupKey = eventType === 'pull_request.opened'
        ? `pr:${num}:opened`
        : eventType === 'pull_request.merged'
          ? `pr:${num}:merged`
          : eventType === 'pull_request.ready_for_review'
            ? `pr:${num}:ready_for_review:${headSha || deliveryId || nowMs}`
            : `pr:${num}:closed:${deliveryId || String(pr?.updated_at || nowMs)}`;
      let changedFiles = extractPayloadChangedFiles(pr);
      if (!changedFiles.length) {
        changedFiles = await fetchPrChangedFilesIfNeeded(store, repositoryId, eventType, num, options.githubUrl);
      }
      return await recordChannelEvent(store, {
        event_key: `gh:${eventType}:${repositoryId}:${dedupKey}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: eventType,
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: eventType,
          pr_number: num,
          title: str(pr?.title, 300),
          body_excerpt: str(pr?.body, 1200),
          draft: Boolean(pr?.draft),
          state: str(pr?.state, 32),
          merged: isMerged,
          ...(isMerged ? { merged_by: str(pr?.merged_by?.login, 120), merge_commit_sha: str(pr?.merge_commit_sha, 64) } : {}),
          labels: labelNames(pr?.labels),
          author: str(pr?.user?.login, 120),
          assignees: loginNames(pr?.assignees),
          base_branch: str(pr?.base?.ref, 160),
          head_branch: str(pr?.head?.ref, 160),
          branch: str(pr?.head?.ref, 160),
          head_sha: headSha,
          ...(changedFiles.length ? { changed_files: changedFiles } : {}),
          actor: senderLogin ?? str(pr?.user?.login, 120),
          html_url: str(pr?.html_url, 500),
          created_at: str(pr?.created_at, 64),
        },
      });
    }

    if (event === 'pull_request_review' && action === 'submitted') {
      const pr = p?.pull_request;
      const review = p?.review;
      const num = posInt(pr?.number);
      const reviewId = posInt(review?.id);
      if (!num || !reviewId) return null;
      const reviewState = str(review?.state, 40)?.toLowerCase() ?? null;
      const dedupKey = `pr_review:${reviewId}`;
      let changedFiles = extractPayloadChangedFiles(pr);
      if (!changedFiles.length) {
        changedFiles = await fetchPrChangedFilesIfNeeded(store, repositoryId, 'pull_request.review_submitted', num, options.githubUrl);
      }
      return await recordChannelEvent(store, {
        event_key: `gh:pull_request.review_submitted:${repositoryId}:${reviewId}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: 'pull_request.review_submitted',
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: 'pull_request.review_submitted',
          pr_number: num,
          title: str(pr?.title, 300),
          review_id: reviewId,
          review_state: reviewState,
          review_conclusion: reviewState,
          review_body_excerpt: str(review?.body, 1200),
          labels: labelNames(pr?.labels),
          author: str(review?.user?.login, 120),
          pr_author: str(pr?.user?.login, 120),
          assignees: loginNames(pr?.assignees),
          base_branch: str(pr?.base?.ref, 160),
          head_branch: str(pr?.head?.ref, 160),
          branch: str(pr?.head?.ref, 160),
          ...(changedFiles.length ? { changed_files: changedFiles } : {}),
          actor: senderLogin ?? str(review?.user?.login, 120),
          html_url: str(review?.html_url ?? pr?.html_url, 500),
          pr_url: str(pr?.html_url, 500),
          submitted_at: str(review?.submitted_at, 64),
        },
      });
    }

    if (event === 'workflow_run' && action === 'completed') {
      const run = p?.workflow_run;
      const runId = posInt(run?.id);
      if (!runId) return null;
      const attempt = posInt(run?.run_attempt) ?? 1;
      const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;
      const workflowName = str(wf?.name ?? run?.name, 200);
      const workflowPath = str(wf?.path ?? run?.path, 260);
      const runName = str(run?.name ?? wf?.name, 260);
      const displayTitle = str(run?.display_title ?? run?.name ?? wf?.name, 260);
      const conclusion = str(run?.conclusion, 40)?.toLowerCase() ?? null;
      const triggerEvent = str(run?.event, 80)?.toLowerCase() ?? null;
      const fallback = await findScheduleGuardFallbackByRunId(store, repositoryId, runId);
      const botDispatch = fallback ? null : await matchBotDispatchedWebhook(store, repositoryId, 'workflow_run', payload, nowMs);
      const dedupKey = `workflow_run:${runId}:${attempt}`;
      return await recordChannelEvent(store, {
        event_key: `gh:workflow_run.completed:${repositoryId}:${runId}:${attempt}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: 'workflow_run.completed',
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: 'workflow_run.completed',
          workflow_name: workflowName,
          workflow_path: workflowPath,
          run_name: runName,
          workflow_run_name: displayTitle ?? runName,
          display_title: displayTitle,
          run_id: runId,
          run_number: posInt(run?.run_number),
          run_attempt: attempt,
          branch: str(run?.head_branch, 160),
          head_sha: str(run?.head_sha, 64),
          conclusion,
          trigger_event: triggerEvent,
          schedule_guard_fallback: Boolean(fallback),
          ...(fallback ? { schedule_guard_cycle_key: fallback.cycle_key, schedule_guard_dispatch_id: fallback.dispatch_id } : {}),
          bot_dispatched: Boolean(botDispatch),
          ...(botDispatch ? { bot_dispatch_source: botDispatch.matched_by, bot_dispatch_task_id: botDispatch.task_id } : {}),
          actor: str(run?.triggering_actor?.login ?? run?.actor?.login, 120) ?? senderLogin,
          html_url: str(run?.html_url, 500),
          created_at: str(run?.created_at, 64),
          updated_at: str(run?.updated_at, 64),
        },
      });
    }

    if (event === 'workflow_job' && action === 'completed') {
      const job = p?.workflow_job;
      const jobId = posInt(job?.id);
      if (!jobId) return null;
      const runId = posInt(job?.run_id);
      const resolved = await resolveWorkflowJobMetadata(store, repositoryId, payload);
      const fallback = await findScheduleGuardFallbackByRunId(store, repositoryId, runId);
      const botDispatch = fallback ? null : await matchBotDispatchedWebhook(store, repositoryId, 'workflow_job', payload, nowMs);
      const workflowName = str(job?.workflow_name ?? p?.workflow?.name ?? resolved.workflow_name, 200);
      const workflowPath = str(p?.workflow?.path ?? resolved.workflow_path, 260);
      const displayTitle = str(resolved.display_title ?? workflowName, 260);
      const dedupKey = `workflow_job:${jobId}`;
      return await recordChannelEvent(store, {
        event_key: `gh:workflow_job.completed:${repositoryId}:${jobId}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: 'workflow_job.completed',
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
          event_type: 'workflow_job.completed',
          job_id: jobId,
          job_name: str(job?.name, 200),
          run_id: runId,
          workflow_name: workflowName,
          workflow_path: workflowPath,
          run_name: displayTitle ?? workflowName,
          workflow_run_name: displayTitle ?? workflowName,
          display_title: displayTitle,
          branch: str(job?.head_branch, 160),
          head_sha: str(job?.head_sha, 64),
          conclusion: str(job?.conclusion, 40)?.toLowerCase() ?? null,
          trigger_event: resolved.trigger_event,
          schedule_guard_fallback: Boolean(fallback),
          ...(fallback ? { schedule_guard_cycle_key: fallback.cycle_key, schedule_guard_dispatch_id: fallback.dispatch_id } : {}),
          bot_dispatched: Boolean(botDispatch),
          ...(botDispatch ? { bot_dispatch_source: botDispatch.matched_by, bot_dispatch_task_id: botDispatch.task_id } : {}),
          runner_name: str(job?.runner_name, 120),
          actor: senderLogin,
          html_url: str(job?.html_url, 500),
          started_at: str(job?.started_at, 64),
          completed_at: str(job?.completed_at, 64),
        },
      });
    }

    if (event === 'release' && action === 'published') {
      const release = p?.release;
      const releaseId = posInt(release?.id);
      const tagName = str(release?.tag_name, 160);
      if (!releaseId && !tagName) return null;
      const dedupKey = releaseId ? `release:${releaseId}` : `release:${tagName}`;
      return await recordChannelEvent(store, {
        event_key: `gh:release.published:${repositoryId}:${dedupKey}`,
        project_id: repositoryId,
        repository: repoFullName,
        event_type: 'release.published',
        dedup_key: dedupKey,
        created_at: nowMs,
        payload: {
          repository: repoFullName,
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
          actor: senderLogin ?? str(release?.author?.login, 120),
          html_url: str(release?.html_url, 500),
          published_at: str(release?.published_at, 64),
        },
      });
    }

    return null;
  } catch (error) {
    console.error('[channel-events] webhook ingest failed:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

export interface ReviewPublishedChannelEventInput {
  repositoryId: string;
  taskId: string;
  targetType: 'pr' | 'issue';
  targetNumber: number;
  title?: string | null;
  conclusion?: string | null;
  verdict?: string | null;
  findingsCount: number;
  actionableFindingsCount: number;
  requiresHumanDecision: boolean;
  summary: string;
  labels?: string[];
  changedFiles?: string[];
  baseBranch?: string | null;
  headBranch?: string | null;
  author?: string | null;
  htmlUrl?: string | null;
  summaryCommentId?: number | string | null;
  reviewedSha?: string | null;
  nowMs?: number;
}

/** Emits a `review.published` platform event after `publishReviewDelivery` succeeds. */
export async function emitReviewPublishedChannelEvent(
  store: Store,
  input: ReviewPublishedChannelEventInput,
): Promise<number | null> {
  try {
    const nowMs = input.nowMs ?? Date.now();
    const repo = store.directory.project(input.repositoryId) ?? (await readRepository(store, input.repositoryId));
    const repoFullName = String(repo?.full_name ?? input.repositoryId);
    const conclusion = str(input.conclusion ?? input.verdict, 64)?.toLowerCase() ?? null;
    const keyPart = input.summaryCommentId ? String(input.summaryCommentId) : (input.reviewedSha || String(nowMs));
    const dedupKey = `review:${input.taskId}:${input.targetType}:${input.targetNumber}:${keyPart}`;
    return await recordChannelEvent(store, {
      event_key: `platform:review.published:${input.repositoryId}:${dedupKey}`,
      project_id: input.repositoryId,
      repository: repoFullName,
      event_type: 'review.published',
      dedup_key: dedupKey,
      created_at: nowMs,
      payload: {
        repository: repoFullName,
        event_type: 'review.published',
        task_id: input.taskId,
        target_type: input.targetType,
        target_number: input.targetNumber,
        ...(input.targetType === 'pr' ? { pr_number: input.targetNumber } : { issue_number: input.targetNumber }),
        title: str(input.title, 300),
        review_conclusion: conclusion,
        ...(input.verdict ? { verdict: input.verdict } : {}),
        findings_count: input.findingsCount,
        actionable_findings_count: input.actionableFindingsCount,
        requires_human_decision: input.requiresHumanDecision,
        summary_excerpt: str(input.summary, 1200),
        labels: (input.labels ?? []).slice(0, 30),
        ...(input.changedFiles?.length ? { changed_files: input.changedFiles.slice(0, 100) } : {}),
        ...(input.baseBranch ? { base_branch: input.baseBranch } : {}),
        ...(input.headBranch ? { head_branch: input.headBranch, branch: input.headBranch } : {}),
        ...(input.author ? { author: input.author } : {}),
        html_url: str(input.htmlUrl, 500),
      },
    });
  } catch (error) {
    console.error('[channel-events] review.published emit failed:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

export interface BoardDataUploadedChannelEventInput {
  repository_id: string;
  upload_id: string;
  source: 'oidc' | 'task';
  rule_id: string;
  rule_name: string;
  paths: string[];
  total_bytes: number;
  sha256: string;
  task_id?: string | null;
  workflow_ref?: string | null;
  git_ref?: string | null;
  commit_sha?: string | null;
  event_name?: string | null;
  run_id?: string | number | null;
  actor?: string | null;
  created_at_ms?: number;
}

/** Emits a `board_data.uploaded` platform event after OIDC or task board data ingestion succeeds. */
export async function emitBoardDataUploadedChannelEvent(
  store: Store,
  notice: BoardDataUploadedChannelEventInput,
): Promise<number | null> {
  try {
    const nowMs = notice.created_at_ms ?? Date.now();
    const repo = store.directory.project(notice.repository_id) ?? (await readRepository(store, notice.repository_id));
    const repoFullName = String(repo?.full_name ?? notice.repository_id);
    const branch = typeof notice.git_ref === 'string' && notice.git_ref.startsWith('refs/heads/')
      ? notice.git_ref.slice('refs/heads/'.length)
      : str(notice.git_ref, 160);
    const dedupKey = `board_data:${notice.upload_id}`;
    return await recordChannelEvent(store, {
      event_key: `platform:board_data.uploaded:${notice.repository_id}:${notice.upload_id}`,
      project_id: notice.repository_id,
      repository: repoFullName,
      event_type: 'board_data.uploaded',
      dedup_key: dedupKey,
      created_at: nowMs,
      payload: {
        repository: repoFullName,
        event_type: 'board_data.uploaded',
        upload_id: notice.upload_id,
        source: notice.source,
        rule_id: notice.rule_id,
        rule_name: str(notice.rule_name, 160),
        paths: notice.paths.slice(0, 100),
        total_bytes: notice.total_bytes,
        sha256: notice.sha256,
        ...(notice.task_id ? { source_task_id: notice.task_id } : {}),
        ...(notice.workflow_ref ? { workflow_ref: str(notice.workflow_ref, 260) } : {}),
        ...(branch ? { branch } : {}),
        ...(notice.commit_sha ? { head_sha: str(notice.commit_sha, 64) } : {}),
        ...(notice.event_name ? { trigger_event: notice.event_name.toLowerCase() } : {}),
        ...(notice.run_id ? { run_id: posInt(notice.run_id) ?? notice.run_id } : {}),
        ...(notice.actor ? { actor: str(notice.actor, 120) } : {}),
      },
    });
  } catch (error) {
    console.error('[channel-events] board_data.uploaded emit failed:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

async function resolveTaskEnrichment(store: Store, task: Row, origin?: string): Promise<{
  needsHuman: boolean;
  isTerminal: boolean;
  needsHumanPayload: Json;
  completedPayload: Json;
  fingerprint: string;
  repoFullName: string;
}> {
  const redactor = configuredRedactor(store);
  const repoId = String(task.repository_id);
  const repo = store.directory.project(repoId) ?? (await readRepository(store, repoId));
  const repoFullName = String(repo?.full_name ?? repoId);
  const status = String(task.status ?? '');
  const kind = String(task.kind ?? '');
  const parsedInput = (() => {
    try { return taskInput(store, task.input) ?? {}; } catch { return {}; }
  })() as Record<string, any>;
  const parsedResult = parseJsonObject(task.result) ?? {};
  const reviewDelivery = parseJsonObject(parsedResult.review_delivery);
  const contract = parseJsonObject(parsedInput.contract);
  const contractSource = parseJsonObject(contract?.source);
  const managerInfo = parseJsonObject(parsedInput.manager);
  const triggerInfo = parseJsonObject(parsedInput.trigger);
  const actionsFailure = parseJsonObject(parsedInput.actions_failure);
  const targetInfo = parseJsonObject(parsedInput.target);

  // Inspect dispatch event if this task originated from Manager dispatch (gives authoritative event.type & facts.run).
  let dispatchEventType = '';
  let dispatchRun: Record<string, unknown> | null = null;
  const dispatchEventId = str(managerInfo?.event_id ?? contractSource?.event_id, 120);
  if (dispatchEventId) {
    try {
      const [ev] = await store.pg.sql`SELECT type, facts FROM dispatch_events WHERE id=${dispatchEventId}`;
      if (ev) {
        dispatchEventType = String(ev.type ?? '').toLowerCase();
        const factsObj = parseJsonObject(ev.facts);
        dispatchRun = parseJsonObject(factsObj?.run);
      }
    } catch { /* ignore partial fixtures */ }
  }

  // Also parse context_files['run.json'] if present (legacy actions.run_failed tasks).
  let runJson: Record<string, unknown> | null = null;
  const ctxFiles = parseJsonObject(parsedInput.context_files);
  if (typeof ctxFiles?.['run.json'] === 'string') {
    const parsedRunFile = parseJsonObject(ctxFiles['run.json']);
    runJson = parseJsonObject(parsedRunFile?.run);
  }

  // Infer normalized task_source.
  let taskSource: string = 'manual';
  if (actionsFailure || dispatchEventType === 'actions.run_failed' || kind === 'actions.failures') {
    taskSource = 'actions.run_failed';
  } else if (parsedInput.event_trigger_id || triggerInfo?.kind === 'event_trigger' || contractSource?.type === 'event_trigger') {
    taskSource = 'event_trigger';
  } else if (contractSource?.type === 'schedule' || dispatchEventType === 'schedule.due') {
    taskSource = 'schedule';
  } else if (kind.startsWith('review.') || parsedInput.intent === 'review' || contract?.endpoint === 'review') {
    taskSource = 'review';
  } else if (
    kind === 'development.issue'
    || ((parsedInput.intent === 'development' || contract?.endpoint === 'reviewable_pull_request') && targetInfo?.type === 'issue')
  ) {
    taskSource = 'issue_dev';
  } else if (
    kind === 'development.pr'
    || ((parsedInput.intent === 'development' || contract?.endpoint === 'reviewable_pull_request') && targetInfo?.type === 'pr')
  ) {
    taskSource = 'pr_dev';
  } else if (contractSource?.type === 'dispatch' || dispatchEventId) {
    taskSource = 'dispatch';
  }

  // Resolve associated workflow run metadata (name, path, dynamic display_title, branch).
  const runId = posInt(parsedInput.run_id ?? triggerInfo?.run_id ?? dispatchRun?.id ?? runJson?.id);
  let wfName = str(actionsFailure?.workflow ?? triggerInfo?.workflow ?? dispatchRun?.workflow ?? runJson?.workflow, 200);
  let wfPath = str(actionsFailure?.workflow_path ?? triggerInfo?.workflow_path ?? dispatchRun?.workflow_path ?? runJson?.workflow_path, 260);
  let displayTitle = str(
    actionsFailure?.display_title ?? triggerInfo?.display_title ?? triggerInfo?.run_name ?? dispatchRun?.display_title ?? runJson?.display_title,
    260,
  );
  let branch = str(actionsFailure?.branch ?? triggerInfo?.branch ?? dispatchRun?.branch ?? runJson?.branch, 160);
  if (runId) {
    try {
      const [meta] = await store.pg.sql`SELECT workflow_path, workflow_name, display_title, head_branch
        FROM workflow_run_metadata WHERE repository_id=${repoId} AND run_id=${runId}`;
      if (meta) {
        if (!wfPath) wfPath = str(meta.workflow_path, 260);
        if (!wfName) wfName = str(meta.workflow_name, 200);
        if (!displayTitle) displayTitle = str(meta.display_title, 260);
        if (!branch) branch = str(meta.head_branch, 160);
      }
    } catch { /* ignore */ }
  }
  const workflowRunName = displayTitle ?? wfName;

  // Delivery links (PRs and Issues opened/linked by this task).
  const links = await extractTaskDeliveryLinks(store, task, repoFullName);
  const humanDecisionRaw = parseJsonObject(parsedResult.human_decision) ?? parseJsonObject(reviewDelivery?.human_decision);
  const humanDecision = humanDecisionRaw
    ? {
        question: str(humanDecisionRaw.question, 400),
        recommendation: str(humanDecisionRaw.recommendation, 400),
        options_count: Array.isArray(humanDecisionRaw.options) ? humanDecisionRaw.options.length : 0,
      }
    : null;
  const reviewConclusion = str(parsedResult.conclusion ?? reviewDelivery?.conclusion, 64)?.toLowerCase() ?? null;
  const rawSummary = extractTaskSummaryText(task);
  const summaryParts = [
    humanDecision?.question ? `需要决策：${humanDecision.question}` : '',
    rawSummary,
    task.error_code ? `错误码：${String(task.error_code)}` : '',
  ].filter(Boolean);
  const rootCauseSummary = publicText(summaryParts.join('\n'), redactor).slice(0, 1500);
  const title = publicText(formatTaskTitle(task.summary, 160), redactor);
  const consoleUrl = origin ? `${origin.replace(/\/+$/, '')}/#/tasks/${encodeURIComponent(String(task.id))}` : null;

  const isTerminal = TERMINAL_TASK_STATUSES.has(status);
  const isParkedNeedsHuman = NEEDS_HUMAN_STATUSES.has(status);
  const isInvestigationNeedsHuman = isTerminal
    && (taskSource === 'actions.run_failed' || taskSource === 'event_trigger')
    && links.pull_requests.length === 0
    && (links.issues.length > 0 || status === 'failed');
  const hasHumanDecision = Boolean(humanDecision || (reviewConclusion && HUMAN_DECISION_REVIEW_CONCLUSIONS.has(reviewConclusion)));
  const needsHuman = isParkedNeedsHuman || hasHumanDecision || isInvestigationNeedsHuman;

  const needsHumanOutcome = isParkedNeedsHuman
    ? (status === 'needs_help' ? 'needs_human' : status)
    : hasHumanDecision
      ? 'human_decision'
      : links.issues.length > 0
        ? 'issue_filed'
        : 'failed';
  const completedOutcome = status === 'succeeded' ? 'completed' : status;

  const shared: Json = {
    repository: repoFullName,
    task_id: String(task.id),
    task_kind: kind,
    task_status: status,
    task_source: taskSource,
    title,
    root_cause_summary: rootCauseSummary || null,
    error_code: task.error_code ? String(task.error_code) : null,
    human_decision: humanDecision,
    ...(reviewConclusion ? { review_conclusion: reviewConclusion } : {}),
    ...(wfName ? { workflow_name: wfName } : {}),
    ...(wfPath ? { workflow_path: wfPath } : {}),
    ...(workflowRunName ? { workflow_run_name: workflowRunName, run_name: workflowRunName } : {}),
    ...(displayTitle ? { display_title: displayTitle } : {}),
    ...(runId ? { run_id: runId } : {}),
    ...(branch ? { branch } : {}),
    ...(targetInfo?.type ? { object_type: String(targetInfo.type) } : {}),
    ...(task.object_number != null ? { object_number: Number(task.object_number) } : {}),
    issues: links.issues.map(({ number, url, title: issueTitle, state }) => ({
      number,
      url,
      ...(issueTitle ? { title: publicText(issueTitle, redactor) } : {}),
      ...(state ? { state } : {}),
    })),
    pull_requests: links.pull_requests.map(({ number, url, title: prTitle, state }) => ({
      number,
      url,
      ...(prTitle ? { title: publicText(prTitle, redactor) } : {}),
      ...(state ? { state } : {}),
    })),
    console_url: consoleUrl,
    html_url: links.primary_issue?.url ?? links.primary_pr?.url ?? consoleUrl,
  };

  const fingerprint = digest(JSON.stringify([
    status,
    task.error_code ?? '',
    rootCauseSummary.slice(0, 200),
    links.issues.map(i => i.url),
    links.pull_requests.map(p => p.url),
    humanDecision?.question ?? '',
  ])).slice(0, 12);

  return {
    needsHuman,
    isTerminal,
    needsHumanPayload: { ...shared, event_type: 'task.needs_human', task_outcome: needsHumanOutcome },
    completedPayload: { ...shared, event_type: 'task.completed', task_outcome: completedOutcome },
    fingerprint,
    repoFullName,
  };
}

/** Emits normalized `task.needs_human` and/or `task.completed` events for one task row. */
export async function emitTaskChannelEvents(
  store: Store,
  taskId: string,
  options: { origin?: string; nowMs?: number } = {},
): Promise<number> {
  const task = await readTask(store, taskId);
  if (!task) return 0;
  const nowMs = options.nowMs ?? Date.now();
  const enriched = await resolveTaskEnrichment(store, task, options.origin);
  let emitted = 0;
  if (enriched.needsHuman) {
    const dedupKey = `task:${taskId}:needs_human:${String(task.status)}:${enriched.fingerprint}`;
    const id = await recordChannelEvent(store, {
      event_key: `platform:task.needs_human:${String(task.repository_id)}:${dedupKey}`,
      project_id: String(task.repository_id),
      repository: enriched.repoFullName,
      event_type: 'task.needs_human',
      dedup_key: dedupKey,
      created_at: nowMs,
      payload: enriched.needsHumanPayload,
    });
    if (id !== null) emitted++;
  }
  if (enriched.isTerminal) {
    const dedupKey = `task:${taskId}:completed:${String(task.status)}:${enriched.fingerprint}`;
    const id = await recordChannelEvent(store, {
      event_key: `platform:task.completed:${String(task.repository_id)}:${dedupKey}`,
      project_id: String(task.repository_id),
      repository: enriched.repoFullName,
      event_type: 'task.completed',
      dedup_key: dedupKey,
      created_at: nowMs,
      payload: enriched.completedPayload,
    });
    if (id !== null) emitted++;
  }
  return emitted;
}

const MAX_TASK_EVENT_QUEUE_ATTEMPTS = 5;

/** Resets in-flight `processing` rows left behind by a previous process crash back to `pending`. */
export async function recoverPendingTaskChannelEvents(store: Store): Promise<void> {
  await store.pg.sql`UPDATE channel_event_task_queue SET state='pending', next_attempt=0 WHERE state='processing'`;
}

/** Drains pending rows enqueued by the `channel_event_tasks_on_change` PostgreSQL trigger with at-least-once retry. */
export async function processPendingTaskChannelEvents(
  store: Store,
  options: {
    origin?: string;
    nowMs?: number;
    limit?: number;
    emitTask?: typeof emitTaskChannelEvents;
  } = {},
): Promise<number> {
  const limit = options.limit ?? 50;
  const nowMs = options.nowMs ?? Date.now();
  const emitTask = options.emitTask ?? emitTaskChannelEvents;
  const claimed = await store.pg.transaction(async sql => {
    const rows = await sql`SELECT id, task_id, attempts, created_at FROM channel_event_task_queue
      WHERE state='pending' AND next_attempt <= ${nowMs} ORDER BY id ASC LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
    if (!rows.length) return [] as Array<{ id: number; task_id: string; attempts: number; created_at: number }>;
    const ids = rows.map(r => Number(r.id));
    await sql`UPDATE channel_event_task_queue SET state='processing', attempts=attempts+1 WHERE id=ANY(${ids}::bigint[])`;
    return rows.map(r => ({
      id: Number(r.id),
      task_id: String(r.task_id),
      attempts: Number(r.attempts ?? 0) + 1,
      created_at: Number(r.created_at),
    }));
  });
  if (!claimed.length) return 0;

  // Deduplicate repeated updates of the same task within the same batch while tracking exact row IDs for completion/retry.
  const byTask = new Map<string, { ids: number[]; maxAttempts: number; latestCreatedAt: number }>();
  for (const row of claimed) {
    const entry = byTask.get(row.task_id) ?? { ids: [], maxAttempts: 0, latestCreatedAt: 0 };
    entry.ids.push(row.id);
    entry.maxAttempts = Math.max(entry.maxAttempts, row.attempts);
    entry.latestCreatedAt = Math.max(entry.latestCreatedAt, row.created_at);
    byTask.set(row.task_id, entry);
  }

  let emitted = 0;
  for (const [taskId, group] of byTask) {
    try {
      emitted += await emitTask(store, taskId, {
        origin: options.origin,
        nowMs: options.nowMs ?? group.latestCreatedAt,
      });
      await store.pg.sql`UPDATE channel_event_task_queue SET state='processed' WHERE id=ANY(${group.ids}::bigint[]) AND state='processing'`;
    } catch (error) {
      console.error('[channel-events] task event enrich failed:', taskId, error instanceof Error ? error.message : String(error));
      if (group.maxAttempts >= MAX_TASK_EVENT_QUEUE_ATTEMPTS) {
        await store.pg.sql`UPDATE channel_event_task_queue SET state='failed' WHERE id=ANY(${group.ids}::bigint[]) AND state='processing'`;
      } else {
        const retryAt = nowMs + Math.min(60_000, 1000 * 2 ** Math.min(group.maxAttempts, 5));
        await store.pg.sql`UPDATE channel_event_task_queue SET state='pending', next_attempt=${retryAt} WHERE id=ANY(${group.ids}::bigint[]) AND state='processing'`;
      }
    }
  }
  return emitted;
}

/** Bounded housekeeping: prunes expired feed events, processed task queue rows, aged error buckets/proposals, and aged delivery records. */
export async function pruneChannelEventHistory(store: Store, nowMs = Date.now()): Promise<void> {
  const feedCutoff = nowMs - CHANNEL_EVENT_LIMITS.feed_retention_ms;
  const queueCutoff = nowMs - 7 * 86_400_000;
  const deliveryCutoff = nowMs - CHANNEL_EVENT_LIMITS.delivery_retention_ms;
  await store.pg.sql`DELETE FROM channel_event_feed WHERE created_at < ${feedCutoff}`;
  await store.pg.sql`DELETE FROM channel_event_task_queue WHERE state <> 'pending' AND created_at < ${queueCutoff}`;
  await pruneScriptErrorBuckets(store, nowMs, CHANNEL_EVENT_LIMITS.delivery_retention_ms);
  await store.pg.sql`UPDATE channel_event_script_proposals SET status='expired' WHERE status='pending' AND expires_at <= ${nowMs}`;
  await store.pg.sql`DELETE FROM channel_event_script_proposals WHERE created_at < ${deliveryCutoff}`;
  await store.pg.sql`DELETE FROM channel_event_deliveries d
    WHERE d.created_at < ${deliveryCutoff}
      AND d.state NOT IN ('pending', 'running')
      AND d.id NOT IN (
        SELECT keep.id FROM channel_event_deliveries keep
        WHERE keep.subscription_id = d.subscription_id
        ORDER BY keep.created_at DESC, keep.seq DESC
        LIMIT ${CHANNEL_EVENT_LIMITS.min_deliveries_retained_per_sub}
      )`;
}

export function readEventFeedRow(row: Record<string, unknown>): {
  id: number;
  project_id: string;
  event_type: ChannelEventType;
  dedup_key: string;
  payload: Json;
  created_at: number;
} {
  const shape = oldRow(row);
  let payload: Json = {};
  try { payload = JSON.parse(String(shape.payload || '{}')) as Json; } catch {}
  return {
    id: Number(shape.id),
    project_id: String(shape.project_id),
    event_type: String(shape.event_type) as ChannelEventType,
    dedup_key: String(shape.dedup_key),
    payload,
    created_at: Number(shape.created_at),
  };
}
