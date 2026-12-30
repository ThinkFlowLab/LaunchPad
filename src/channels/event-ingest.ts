import { Redactor } from '../agent/common.js';
import { configuredRedactor, publicContent, publicText } from '../core/redaction.js';
import { digest, type Json } from '../core/security.js';
import { pruneScriptErrorBuckets } from '../events/escalation.js';
import { appendPlatformEvent } from '../events/feed.js';
import { detectScriptDataDependencies } from '../events/schemas.js';
import { GITHUB_FEED_EVENT_TYPE_SET, type PlatformEventType } from '../events/types.js';
import { buildNormalizedWebhookContext, type NormalizedWebhookContext } from '../events/webhook-intake.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { authorize, confineActor, resolvePrincipalActor } from '../identity/authorization.js';
import type { Row, Store } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { oldRow } from '../tasks/repo/shape.js';
import { readTask } from '../tasks/repo/tasks.js';
import { formatTaskTitle } from '../tasks/summary.js';
import { applicationTenants } from './applications.js';
import { CHANNEL_EVENT_LIMITS, type ChannelNormalizedEvent } from './event-catalog.js';
import { notifyChannelWork } from './repo.js';
import { extractTaskDeliveryLinks, extractTaskSummaryText } from './task-results.js';
import { readTaskScriptSelfHealNotification } from '../triggers/script-assist.js';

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

const MAX_PR_CHANGED_FILES = 300;
const MAX_PR_FILE_PAGES = 3;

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

const PR_FILES_EVENT_TYPES: ReadonlySet<string> = new Set([
  'pull_request.opened',
  'pull_request.ready_for_review',
  'pull_request.merged',
  'pull_request.closed',
  'pull_request.review_submitted',
  'pull_request_review_comment.created',
  'pull_request.synchronize',
  'pull_request.review_requested',
  'pull_request.labeled',
  'pull_request.assigned',
  'pull_request.edited',
  'pull_request.reopened',
]);

export type FeedNormalizedEvent = Omit<ChannelNormalizedEvent, 'event_type'> & {
  event_type: PlatformEventType;
  incident?: string | null;
};

/**
 * Atomically records a normalized platform/GitHub event into `channel_event_feed` under the shared advisory lock so the
 * fan-out cursor never skips an uncommitted row. Idempotent on `event_key`.
 */
export async function recordChannelEvent(store: Store, event: FeedNormalizedEvent): Promise<number | null> {
  const encoded = compactPayload(store, event.payload);
  // Single-statement autocommit CTE acquires the shared feed lock and inserts in one round-trip.
  const inserted = await appendPlatformEvent(store.pg.sql, {
    event_key: event.event_key,
    project_id: event.project_id,
    event_type: event.event_type,
    dedup_key: event.dedup_key,
    incident: event.incident ?? null,
    payload: encoded,
    created_at: event.created_at,
  });
  if (inserted !== null) {
    await notifyChannelWork(store);
  }
  return inserted;
}

async function needsPrPathFetch(store: Store, projectId: string, eventType: PlatformEventType): Promise<boolean> {
  const rows = await store.pg.sql`SELECT s.kind, s.owner_id, s.project_scope, s.filters, s.filter_script, s.projects, s.events,
      c.owner_tenant, c.owner_tenants
    FROM channel_event_subscriptions s
    LEFT JOIN channel_chats h ON h.id = s.chat_id
    LEFT JOIN channel_connectors c ON c.id = h.connector_id
    WHERE s.state='active'`;
  for (const row of rows) {
    try {
      const events = JSON.parse(String(row.events)) as string[];
      if (!Array.isArray(events) || !events.includes(eventType)) continue;
      const filters = JSON.parse(String(row.filters)) as Record<string, unknown>;
      const wantsFiles = (Array.isArray(filters?.path_patterns) && filters.path_patterns.length > 0)
        || (typeof row.filter_script === 'string' && detectScriptDataDependencies(row.filter_script).includes('pr.changed_files'));
      if (!wantsFiles) continue;
      if (row.project_scope === 'all_accessible') {
        if (row.kind !== 'personal' || !row.owner_id) continue;
        const proj = store.directory.project(projectId);
        if (!proj) continue;
        const tenants = applicationTenants({ owner_tenant: row.owner_tenant, owner_tenants: row.owner_tenants });
        if (tenants.length > 0 && !tenants.includes(String(proj.tenant_id))) continue;
        try {
          const base = resolvePrincipalActor(store, String(row.owner_id), null, undefined, 'service');
          const scoped = tenants.length ? confineActor(base, tenants) : base;
          authorize(scoped, 'tasks.read', { project_id: projectId });
          return true;
        } catch {
          continue;
        }
      }
      const projects = JSON.parse(String(row.projects)) as string[];
      if (!Array.isArray(projects) || !projects.includes(projectId)) continue;
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function fetchPrChangedFilesIfNeeded(
  store: Store,
  repositoryId: string,
  eventType: PlatformEventType,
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
 * Normalizes and records accepted GitHub webhook events into `channel_event_feed`, reusing the
 * single-pass `NormalizedWebhookContext` when provided by `processWebhookDelivery`.
 * Never throws to callers so webhook delivery is never blocked by subscription ingestion.
 */
export async function ingestWebhookChannelEvent(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: { now?: number; githubUrl?: string; normalized?: NormalizedWebhookContext | null } = {},
): Promise<number | null> {
  try {
    const nowMs = options.now ?? Date.now();
    let ctx = options.normalized ?? null;
    if (!ctx) {
      const repo = store.directory.project(repositoryId) ?? (await readRepository(store, repositoryId));
      const repoFullName = String(repo?.full_name ?? (payload.repository as Json | undefined)?.full_name ?? repositoryId);
      ctx = await buildNormalizedWebhookContext(store, {
        repositoryId,
        repositoryFullName: repoFullName,
        event,
        payload,
        deliveryId,
        nowMs,
        enrich: true,
      });
    }

    const eventType = ctx.canonicalEventType;
    if (!eventType || !GITHUB_FEED_EVENT_TYPE_SET.has(eventType) || !ctx.canonicalDedupKey || !ctx.canonicalEventKey) {
      return null;
    }

    let extraChangedFiles: string[] | undefined;
    if (PR_FILES_EVENT_TYPES.has(eventType) && !ctx.changed_files.length) {
      const prNumber = ctx.object_numbers[0];
      if (prNumber) {
        const fetched = await fetchPrChangedFilesIfNeeded(store, repositoryId, eventType, prNumber, options.githubUrl);
        if (fetched.length) extraChangedFiles = fetched;
      }
    }

    const envelope = ctx.toCanonicalEnvelope({
      store,
      overrideData: extraChangedFiles ? { changed_files: extraChangedFiles } : undefined,
    });
    if (!envelope) return null;

    return await recordChannelEvent(store, {
      event_key: ctx.canonicalEventKey,
      project_id: repositoryId,
      repository: ctx.repositoryFullName,
      event_type: eventType,
      dedup_key: ctx.canonicalDedupKey,
      created_at: ctx.nowMs,
      payload: envelope.data,
    });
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
  const hasScriptFallback = Boolean(parsedInput.source_rule_id || parsedInput.script_fallback_context);
  const scriptSelfHeal = hasScriptFallback
    ? await readTaskScriptSelfHealNotification(store, String(task.id), origin).catch(() => null)
    : null;
  const isInvestigationNeedsHuman = isTerminal
    && (taskSource === 'actions.run_failed' || taskSource === 'event_trigger')
    && links.pull_requests.length === 0
    && (links.issues.length > 0 || status === 'failed');
  const hasHumanDecision = Boolean(humanDecision || (reviewConclusion && HUMAN_DECISION_REVIEW_CONCLUSIONS.has(reviewConclusion)));
  const needsHuman = isParkedNeedsHuman || hasHumanDecision || isInvestigationNeedsHuman || scriptSelfHeal?.mode === 'propose_only';

  const needsHumanOutcome = isParkedNeedsHuman
    ? (status === 'needs_help' ? 'needs_human' : status)
    : hasHumanDecision || scriptSelfHeal?.mode === 'propose_only'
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
    ...(scriptSelfHeal ? { script_self_heal: scriptSelfHeal as unknown as Json } : {}),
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
  event_type: PlatformEventType;
  dedup_key: string;
  incident: string | null;
  payload: Json;
  created_at: number;
} {
  const shape = oldRow(row);
  let payload: Json = {};
  try { payload = JSON.parse(String(shape.payload || '{}')) as Json; } catch {}
  return {
    id: Number(shape.id),
    project_id: String(shape.project_id),
    event_type: String(shape.event_type) as PlatformEventType,
    dedup_key: String(shape.dedup_key),
    incident: shape.incident != null && String(shape.incident).trim() ? String(shape.incident) : null,
    payload,
    created_at: Number(shape.created_at),
  };
}
