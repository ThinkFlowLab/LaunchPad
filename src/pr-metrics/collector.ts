import { metrics, writeMetrics } from './repo.js';
import { randomUUID } from 'node:crypto';
import type { Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import {
  type AiReviewVerdict,
  type HumanParticipantsTier,
  type MergeableState,
  type PrLifecycleEventType,
  type PrLifecycleState,
  type PrMetricsSource,
} from './types.js';
import { ensureDeliveryHealthRow, readDeliveryHealthRow } from './storage.js';
import {
  attributeIncidentIssue,
  attributeMergedPullRequest,
  classifyHighRiskHeuristic,
} from './attribution.js';
import {
  recordMainBranchCiResult,
  recordNightlyWorkflowRun,
  recordReleasePublished,
} from './nightly-release.js';

export function normalizeMergeableState(raw: unknown, mergeableBool?: unknown): MergeableState {
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'dirty' || v === 'conflicting') return 'dirty';
    if (v === 'clean' || v === 'mergeable' || v === 'has_hooks' || v === 'unstable') return 'clean';
    if (v === 'blocked' || v === 'behind' || v === 'draft') return 'blocked';
  }
  if (mergeableBool === false) return 'dirty';
  if (mergeableBool === true) return 'clean';
  return 'unknown';
}

export function isBotUser(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false;
  const u = user as Record<string, unknown>;
  const type = String(u.type || u.__typename || '').toLowerCase();
  if (type === 'bot') return true;
  const login = String(u.login || '').toLowerCase();
  return login.endsWith('[bot]') || login === 'dependabot' || login === 'renovate';
}

export function actorGithubId(user: unknown): string | null {
  if (!user || typeof user !== 'object') return null;
  const u = user as Record<string, unknown>;
  const raw = u.databaseId ?? u.id ?? u.node_id ?? u.login;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return String(raw).trim();
}

export async function recordPrLifecycleEvent(
  store: Store,
  input: {
    repositoryId: string;
    prNumber: number;
    eventType: PrLifecycleEventType;
    actorGithubId?: string | null;
    actorIsBot?: boolean;
    headSha?: string | null;
    externalRef: string;
    meta?: Record<string, unknown>;
    occurredAt: string;
  },
): Promise<boolean> {
  const id = `ple_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const res = await metrics.run(store,
    `INSERT OR IGNORE INTO pr_lifecycle_events(
       id, repository_id, pr_number, event_type, actor_github_id, actor_is_bot,
       head_sha, external_ref, meta, occurred_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.repositoryId,
    input.prNumber,
    input.eventType,
    input.actorGithubId ?? null,
    input.actorIsBot ? 1 : 0,
    input.headSha ?? null,
    input.externalRef,
    JSON.stringify(input.meta ?? {}),
    input.occurredAt,
  );
  return Number(res.changes || 0) > 0;
}

/**
 * Deterministically recomputes process metrics and formal non-author approval state on `pr_lifecycle_metrics`
 * by scanning `pr_lifecycle_events` in chronological order.
 *
 * Rules:
 * 1. `review_rounds`: incremented on each `synchronize` that follows an unresolved `ai_review_completed(must_fix)`,
 *    `human_changes_requested`, or non-empty non-author `human_review_commented`.
 * 2. Formal non-author approvals: strictly excludes author self-reviews, strictly excludes `COMMENTED`,
 *    strictly excludes reviews invalidated by `review_dismissed` or superseded by `human_changes_requested`.
 *    Splits active formal `APPROVED` into `human_approver_ids` and `bot_approver_ids`.
 */
export async function recomputePrLifecycleFromEvents(
  store: Store,
  repositoryId: string,
  prNumber: number,
  nowIso = new Date().toISOString(),
): Promise<void> {
  const prRow = await metrics.get(store,
    'SELECT author_github_id, author_login, ready_for_review_at, first_push_at, deployed_at FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
    repositoryId,
    prNumber,
  );
  if (!prRow) return;

  const authorId = prRow.author_github_id ? String(prRow.author_github_id) : null;
  const authorLogin = prRow.author_login ? String(prRow.author_login).toLowerCase() : null;

  const events = await metrics.all(store,
    `SELECT seq, event_type, actor_github_id, actor_is_bot, meta, occurred_at
     FROM pr_lifecycle_events
     WHERE repository_id=? AND pr_number=?
     ORDER BY occurred_at ASC, seq ASC`,
    repositoryId,
    prNumber,
  );

  let pushCount = 0;
  let reviewRounds = 0;
  let aiReviewRounds = 0;
  let awaitingRevision = false;
  let firstPushAt: string | null = prRow.first_push_at ? String(prRow.first_push_at) : null;
  let firstAiReviewAt: string | null = null;
  let firstHumanReviewAt: string | null = null;
  let firstApprovedAt: string | null = null;
  let deployedAt: string | null = prRow.deployed_at ? String(prRow.deployed_at) : null;
  let latestAiVerdict: AiReviewVerdict | null = null;

  // Map reviewer key -> active formal approval entry
  const activeApprovals = new Map<string, { kind: 'human' | 'bot'; reviewId: string | null; at: string }>();

  const isAuthor = (evActorId: string | null, meta: Record<string, unknown>): boolean => {
    if (authorId && evActorId && evActorId === authorId) return true;
    const evLogin = typeof meta.actor_login === 'string' ? meta.actor_login.toLowerCase() : null;
    if (authorLogin && evLogin && evLogin === authorLogin) return true;
    return false;
  };

  for (const ev of events) {
    const type = String(ev.event_type) as PrLifecycleEventType;
    const actorId = ev.actor_github_id ? String(ev.actor_github_id) : null;
    const actorBot = Number(ev.actor_is_bot) === 1;
    const occurredAt = String(ev.occurred_at);
    let meta: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(ev.meta || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const reviewerKey = actorId || (typeof meta.actor_login === 'string' && meta.actor_login ? `login:${meta.actor_login.toLowerCase()}` : null);
    const reviewId = meta.review_id != null ? String(meta.review_id) : null;

    switch (type) {
      case 'synchronize': {
        pushCount++;
        if (!firstPushAt) firstPushAt = occurredAt;
        if (awaitingRevision) {
          reviewRounds++;
          awaitingRevision = false;
        }
        break;
      }
      case 'ai_review_completed': {
        aiReviewRounds++;
        if (!firstAiReviewAt) firstAiReviewAt = occurredAt;
        const verdict = String(meta.verdict || 'unknown');
        if (verdict === 'clean' || verdict === 'suggestions_only' || verdict === 'must_fix' || verdict === 'unknown') {
          latestAiVerdict = verdict;
        }
        if (verdict === 'must_fix') awaitingRevision = true;
        break;
      }
      case 'human_review_commented': {
        if (!actorBot && !isAuthor(actorId, meta)) {
          if (!firstHumanReviewAt) firstHumanReviewAt = occurredAt;
          if (meta.has_comments !== false) awaitingRevision = true;
        }
        // NOTE: COMMENTED NEVER grants or clears formal approval.
        break;
      }
      case 'human_changes_requested': {
        if (!actorBot && !isAuthor(actorId, meta)) {
          if (!firstHumanReviewAt) firstHumanReviewAt = occurredAt;
          awaitingRevision = true;
        }
        if (reviewerKey) activeApprovals.delete(reviewerKey);
        break;
      }
      case 'human_approved': {
        if (!isAuthor(actorId, meta) && reviewerKey) {
          if (!firstHumanReviewAt) firstHumanReviewAt = occurredAt;
          activeApprovals.set(reviewerKey, { kind: 'human', reviewId, at: occurredAt });
        }
        break;
      }
      case 'bot_approved': {
        if (!isAuthor(actorId, meta) && reviewerKey) {
          activeApprovals.set(reviewerKey, { kind: 'bot', reviewId, at: occurredAt });
        }
        break;
      }
      case 'review_dismissed': {
        // Remove matching review by review_id first, or by dismissed reviewer key
        let removed = false;
        if (reviewId) {
          for (const [k, entry] of activeApprovals.entries()) {
            if (entry.reviewId === reviewId) {
              activeApprovals.delete(k);
              removed = true;
            }
          }
        }
        if (!removed && reviewerKey) {
          activeApprovals.delete(reviewerKey);
        }
        break;
      }
      case 'deployed': {
        if (!deployedAt) deployedAt = occurredAt;
        break;
      }
      default:
        break;
    }
  }

  const humanApprovers: string[] = [];
  const botApprovers: string[] = [];
  for (const [key, entry] of activeApprovals.entries()) {
    if (entry.kind === 'human') humanApprovers.push(key);
    else botApprovers.push(key);
    if (!firstApprovedAt || entry.at < firstApprovedAt) firstApprovedAt = entry.at;
  }

  const humanCount = humanApprovers.length;
  const formalApproved = (humanApprovers.length + botApprovers.length) > 0 ? 1 : 0;
  const tier: HumanParticipantsTier = humanCount === 0 ? 'zero' : humanCount === 1 ? 'one' : 'two_plus';

  await metrics.run(store,
    `UPDATE pr_lifecycle_metrics
     SET push_count=?, review_rounds=?, ai_review_rounds=?,
         first_push_at=?, first_ai_review_at=?, first_human_review_at=?, first_approved_at=?, deployed_at=?,
         human_approver_ids=?, bot_approver_ids=?, formal_non_author_approved=?,
         human_approvals_count=?, human_participants_tier=?,
         latest_ai_review_verdict=COALESCE(?, latest_ai_review_verdict),
         updated_at=?
     WHERE repository_id=? AND pr_number=?`,
    pushCount,
    reviewRounds,
    aiReviewRounds,
    firstPushAt,
    firstAiReviewAt,
    firstHumanReviewAt,
    firstApprovedAt,
    deployedAt,
    JSON.stringify(humanApprovers),
    JSON.stringify(botApprovers),
    formalApproved,
    humanCount,
    tier,
    latestAiVerdict,
    nowIso,
    repositoryId,
    prNumber,
  );
}

export interface UpsertPrMetricInput {
  repositoryId: string;
  prNumber: number;
  prNodeId?: string | null;
  title?: string;
  body?: string;
  state: PrLifecycleState;
  isDraft: boolean;
  isBotPr?: boolean;
  authorGithubId?: string | null;
  authorLogin?: string | null;
  baseRef: string;
  defaultBranch: string;
  headRef: string;
  headSha?: string | null;
  mergeCommitSha?: string | null;
  mergeableState?: MergeableState;
  createdAt: string;
  readyForReviewAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
  changedFiles?: number | null;
  additions?: number | null;
  deletions?: number | null;
  files?: string[];
  labels?: string[];
  commitMessages?: string[];
  source: PrMetricsSource;
  updatedAt: string;
}

export async function upsertPrLifecycleMetric(store: Store, input: UpsertPrMetricInput): Promise<{ attributed: number }> {
  const health = await ensureDeliveryHealthRow(store, input.repositoryId, input.defaultBranch, input.updatedAt);
  const effectiveDefault = input.defaultBranch || health.default_branch;
  const targetIsDefault = input.baseRef === effectiveDefault ? 1 : 0;

  const existing = await metrics.get(store,
    `SELECT ready_for_review_at, mergeable_state, high_risk_source, is_high_risk, high_risk_reasons, is_bot_pr,
            changed_files, additions, deletions
     FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?`,
    input.repositoryId,
    input.prNumber,
  );

  let readyAt: string | null = existing?.ready_for_review_at ? String(existing.ready_for_review_at) : null;
  if (input.readyForReviewAt) {
    readyAt = input.readyForReviewAt;
  } else if (!readyAt && !input.isDraft) {
    readyAt = input.createdAt;
  }

  let mergeableState: MergeableState = input.mergeableState ?? 'unknown';
  if (mergeableState === 'unknown' && existing?.mergeable_state && input.state === 'open') {
    mergeableState = String(existing.mergeable_state) as MergeableState;
  }

  // Evaluate high-risk heuristic if files/labels provided and not overridden by AI/hard_floor
  let isHighRisk = existing ? Number(existing.is_high_risk || 0) : 0;
  let highRiskSource: string | null = existing?.high_risk_source ? String(existing.high_risk_source) : null;
  let highRiskReasons = existing?.high_risk_reasons ? String(existing.high_risk_reasons) : '[]';

  if (highRiskSource !== 'ai_classifier' && highRiskSource !== 'hard_floor' && (input.files !== undefined || input.labels !== undefined)) {
    const evalResult = classifyHighRiskHeuristic({
      files: input.files,
      labels: input.labels,
      title: input.title,
      customPatterns: health.high_risk_patterns,
    });
    if (evalResult.isHighRisk) {
      isHighRisk = 1;
      highRiskSource = 'heuristic';
      highRiskReasons = JSON.stringify(evalResult.reasons);
    } else if (input.files !== undefined) {
      // Only clear heuristic high-risk when we actually inspected the file list (not when only labels updated without files).
      isHighRisk = 0;
      highRiskSource = null;
      highRiskReasons = '[]';
    }
  }

  const isBotPr = input.isBotPr !== undefined
    ? (input.isBotPr ? 1 : 0)
    : existing
      ? Number(existing.is_bot_pr || 0)
      : (!!await metrics.get(store,
          'SELECT 1 FROM bot_pull_requests WHERE repository_id=? AND number=?',
          input.repositoryId,
          input.prNumber,
        ) ? 1 : 0);

  await metrics.run(store,
    `INSERT INTO pr_lifecycle_metrics(
       repository_id, pr_number, pr_node_id, title, state, is_draft, is_bot_pr,
       author_github_id, author_login, base_ref, target_is_default_branch,
       head_ref, head_sha, merge_commit_sha, mergeable_state,
       created_at, ready_for_review_at, merged_at, closed_at,
       is_high_risk, high_risk_source, high_risk_reasons,
       changed_files, additions, deletions, source, updated_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id, pr_number) DO UPDATE SET
       pr_node_id=COALESCE(excluded.pr_node_id, pr_lifecycle_metrics.pr_node_id),
       title=CASE WHEN excluded.title != '' THEN excluded.title ELSE pr_lifecycle_metrics.title END,
       state=excluded.state,
       is_draft=excluded.is_draft,
       is_bot_pr=MAX(pr_lifecycle_metrics.is_bot_pr, excluded.is_bot_pr),
       author_github_id=COALESCE(excluded.author_github_id, pr_lifecycle_metrics.author_github_id),
       author_login=COALESCE(excluded.author_login, pr_lifecycle_metrics.author_login),
       base_ref=CASE WHEN excluded.base_ref != '' THEN excluded.base_ref ELSE pr_lifecycle_metrics.base_ref END,
       target_is_default_branch=excluded.target_is_default_branch,
       head_ref=CASE WHEN excluded.head_ref != '' THEN excluded.head_ref ELSE pr_lifecycle_metrics.head_ref END,
       head_sha=COALESCE(excluded.head_sha, pr_lifecycle_metrics.head_sha),
       merge_commit_sha=COALESCE(excluded.merge_commit_sha, pr_lifecycle_metrics.merge_commit_sha),
       mergeable_state=CASE WHEN excluded.mergeable_state != 'unknown' THEN excluded.mergeable_state ELSE pr_lifecycle_metrics.mergeable_state END,
       ready_for_review_at=COALESCE(excluded.ready_for_review_at, pr_lifecycle_metrics.ready_for_review_at),
       merged_at=COALESCE(excluded.merged_at, pr_lifecycle_metrics.merged_at),
       closed_at=COALESCE(excluded.closed_at, pr_lifecycle_metrics.closed_at),
       is_high_risk=excluded.is_high_risk,
       high_risk_source=excluded.high_risk_source,
       high_risk_reasons=excluded.high_risk_reasons,
       changed_files=COALESCE(excluded.changed_files, pr_lifecycle_metrics.changed_files),
       additions=COALESCE(excluded.additions, pr_lifecycle_metrics.additions),
       deletions=COALESCE(excluded.deletions, pr_lifecycle_metrics.deletions),
       source=CASE WHEN pr_lifecycle_metrics.source='webhook' THEN 'webhook' ELSE excluded.source END,
       updated_at=excluded.updated_at`,
    input.repositoryId,
    input.prNumber,
    input.prNodeId ?? null,
    input.title ?? '',
    input.state,
    input.isDraft ? 1 : 0,
    isBotPr,
    input.authorGithubId ?? null,
    input.authorLogin ?? null,
    input.baseRef,
    targetIsDefault,
    input.headRef,
    input.headSha ?? null,
    input.mergeCommitSha ?? null,
    mergeableState,
    input.createdAt,
    readyAt,
    input.mergedAt ?? null,
    input.closedAt ?? null,
    isHighRisk,
    highRiskSource,
    highRiskReasons,
    input.changedFiles ?? null,
    input.additions ?? null,
    input.deletions ?? null,
    input.source,
    input.updatedAt,
  );

  let attributed = 0;
  if (input.state === 'merged' && input.mergedAt) {
    const attrRes = await attributeMergedPullRequest(store, {
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      title: input.title ?? '',
      body: input.body ?? '',
      labels: input.labels,
      commitMessages: input.commitMessages,
      mergedAt: input.mergedAt,
      targetIsDefaultBranch: targetIsDefault === 1,
    });
    attributed = attrRes.created;
  }

  return { attributed };
}

/**
 * Records an internal LaunchPad AI PR review completion event on `pr_lifecycle_metrics`.
 */
export async function recordAiReviewMetric(
  store: Store,
  input: {
    repositoryId: string;
    prNumber: number;
    taskId: string;
    headSha?: string | null;
    verdict: AiReviewVerdict;
    files?: string[];
    occurredAt?: string;
  },
): Promise<void> {
  await writeMetrics(store, input.repositoryId, async () => {
    const nowIso = input.occurredAt ?? new Date().toISOString();
    const exists = await metrics.get(store,
      'SELECT pr_number, high_risk_source FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
      input.repositoryId,
      input.prNumber,
    );
    if (!exists) return;

    await recordPrLifecycleEvent(store, {
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      eventType: 'ai_review_completed',
      actorGithubId: 'launchpad-ai',
      actorIsBot: true,
      headSha: input.headSha ?? null,
      externalRef: `task:${input.taskId}`,
      meta: { verdict: input.verdict },
      occurredAt: nowIso,
    });

    if (input.files?.length && exists.high_risk_source !== 'ai_classifier' && exists.high_risk_source !== 'hard_floor') {
      const health = await readDeliveryHealthRow(store, input.repositoryId);
      const hr = classifyHighRiskHeuristic({ files: input.files, customPatterns: health.high_risk_patterns });
      if (hr.isHighRisk) {
        await metrics.run(store,
          `UPDATE pr_lifecycle_metrics
           SET is_high_risk=1, high_risk_source='heuristic', high_risk_reasons=?, updated_at=?
           WHERE repository_id=? AND pr_number=?`,
          JSON.stringify(hr.reasons),
          nowIso,
          input.repositoryId,
          input.prNumber,
        );
      }
    }

    await recomputePrLifecycleFromEvents(store, input.repositoryId, input.prNumber, nowIso);
  });
}

/**
 * Syncs open PR mergeable/draft state from GraphQL batch snapshots (e.g. BotPrWakeScanner).
 */
export async function syncOpenPrMergeableState(
  store: Store,
  repositoryId: string,
  prNumber: number,
  snapshot: { mergeable?: unknown; isDraft?: boolean; state?: string; headSha?: string | null },
  nowIso = new Date().toISOString(),
): Promise<void> {
  const existing = await metrics.get(store,
    'SELECT state FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
    repositoryId,
    prNumber,
  );
  if (!existing) return;
  const mergeableState = normalizeMergeableState(snapshot.mergeable);
  const nextState = snapshot.state
    ? (snapshot.state.toLowerCase() === 'merged' ? 'merged' : snapshot.state.toLowerCase() === 'closed' ? 'closed' : 'open')
    : String(existing.state);
  await metrics.run(store,
    `UPDATE pr_lifecycle_metrics
     SET mergeable_state=CASE WHEN ? != 'unknown' THEN ? ELSE mergeable_state END,
         is_draft=COALESCE(?, is_draft),
         state=?,
         head_sha=COALESCE(?, head_sha),
         updated_at=?
     WHERE repository_id=? AND pr_number=?`,
    mergeableState,
    mergeableState,
    snapshot.isDraft !== undefined ? (snapshot.isDraft ? 1 : 0) : null,
    nextState,
    snapshot.headSha ?? null,
    nowIso,
    repositoryId,
    prNumber,
  );
}

/**
 * Zero-blocking Phase B webhook telemetry collector.
 * Called by `processWebhookDelivery` before the delivery completion transaction; fail-soft on unexpected payload shapes.
 */
export async function collectPrMetricsWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string,
  nowMs = Date.now(),
): Promise<void> {
  try {
    await writeMetrics(store, repositoryId, async () => {
      const nowIso = new Date(nowMs).toISOString();
      const repoObj = payload.repository as Record<string, unknown> | undefined;
      const defaultBranch = typeof repoObj?.default_branch === 'string' && repoObj.default_branch.trim()
        ? repoObj.default_branch.trim()
        : undefined;
      if (defaultBranch) await ensureDeliveryHealthRow(store, repositoryId, defaultBranch, nowIso);

      switch (event) {
        case 'pull_request':
          await handlePullRequestWebhook(store, repositoryId, payload, deliveryId, defaultBranch, nowIso);
          break;
        case 'pull_request_review':
          await handlePullRequestReviewWebhook(store, repositoryId, payload, deliveryId, defaultBranch, nowIso);
          break;
        case 'workflow_run':
          await handleWorkflowRunWebhook(store, repositoryId, payload, defaultBranch, nowMs);
          break;
        case 'check_suite':
          await handleCheckSuiteWebhook(store, repositoryId, payload, defaultBranch, nowMs);
          break;
        case 'release':
          await handleReleaseWebhook(store, repositoryId, payload, nowMs);
          break;
        case 'issues':
          await handleIssuesWebhook(store, repositoryId, payload, nowIso);
          break;
        case 'deployment_status':
          await handleDeploymentStatusWebhook(store, repositoryId, payload, deliveryId, nowIso);
          break;
        default:
          break;
      }
    });
  } catch {
    // Fail-soft: telemetry must never block or fail core webhook delivery processing.
  }
}

async function handlePullRequestWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  deliveryId: string,
  defaultBranch: string | undefined,
  nowIso: string,
): Promise<void> {
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  if (!pr) return;
  const prNumber = Number(pr.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;

  const action = String(payload.action || '');
  const merged = pr.merged === true || (typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
  const rawState = String(pr.state || 'open').toLowerCase();
  const state: PrLifecycleState = merged ? 'merged' : rawState === 'closed' ? 'closed' : 'open';
  const isDraft = pr.draft === true;
  const base = pr.base as Record<string, unknown> | undefined;
  const head = pr.head as Record<string, unknown> | undefined;
  const user = pr.user as Record<string, unknown> | undefined;
  const labels = Array.isArray(pr.labels)
    ? pr.labels.map(l => (l && typeof l === 'object' ? String((l as Record<string, unknown>).name || '') : '')).filter(Boolean)
    : undefined;
  const createdAt = typeof pr.created_at === 'string' && Number.isFinite(Date.parse(pr.created_at)) ? pr.created_at : nowIso;
  const updatedAt = typeof pr.updated_at === 'string' && Number.isFinite(Date.parse(pr.updated_at)) ? pr.updated_at : nowIso;
  const mergedAt = typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)) ? pr.merged_at : (merged ? updatedAt : null);
  const closedAt = typeof pr.closed_at === 'string' && Number.isFinite(Date.parse(pr.closed_at)) ? pr.closed_at : (state !== 'open' ? updatedAt : null);

  const health = await ensureDeliveryHealthRow(store, repositoryId, defaultBranch, nowIso);
  const readyForReviewAt = action === 'ready_for_review'
    ? updatedAt
    : (action === 'opened' && !isDraft)
      ? createdAt
      : undefined;

  await upsertPrLifecycleMetric(store, {
    repositoryId,
    prNumber,
    prNodeId: typeof pr.node_id === 'string' ? pr.node_id : null,
    title: typeof pr.title === 'string' ? pr.title : '',
    body: typeof pr.body === 'string' ? pr.body : '',
    state,
    isDraft,
    isBotPr: isBotUser(user) ? true : undefined,
    authorGithubId: actorGithubId(user),
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    baseRef: typeof base?.ref === 'string' ? base.ref : '',
    defaultBranch: defaultBranch || health.default_branch,
    headRef: typeof head?.ref === 'string' ? head.ref : '',
    headSha: typeof head?.sha === 'string' ? head.sha : null,
    mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
    mergeableState: normalizeMergeableState(pr.mergeable_state, pr.mergeable),
    createdAt,
    readyForReviewAt,
    mergedAt,
    closedAt,
    changedFiles: typeof pr.changed_files === 'number' ? pr.changed_files : null,
    additions: typeof pr.additions === 'number' ? pr.additions : null,
    deletions: typeof pr.deletions === 'number' ? pr.deletions : null,
    labels,
    source: 'webhook',
    updatedAt: nowIso,
  });

  const sender = payload.sender as Record<string, unknown> | undefined;
  const headSha = typeof head?.sha === 'string' ? head.sha : null;
  const eventMap: Record<string, PrLifecycleEventType> = {
    opened: 'opened',
    ready_for_review: 'ready_for_review',
    converted_to_draft: 'converted_to_draft',
    synchronize: 'synchronize',
    reopened: 'reopened',
  };
  let mapped: PrLifecycleEventType | undefined = eventMap[action];
  if (action === 'closed') mapped = merged ? 'merged' : 'closed';

  if (mapped) {
    await recordPrLifecycleEvent(store, {
      repositoryId,
      prNumber,
      eventType: mapped,
      actorGithubId: actorGithubId(sender ?? user),
      actorIsBot: isBotUser(sender ?? user),
      headSha,
      externalRef: `delivery:${deliveryId}`,
      meta: { action, actor_login: typeof (sender ?? user)?.login === 'string' ? (sender ?? user)?.login : undefined },
      occurredAt: mapped === 'merged' && mergedAt ? mergedAt : updatedAt,
    });
    await recomputePrLifecycleFromEvents(store, repositoryId, prNumber, nowIso);
  }
}

async function handlePullRequestReviewWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  deliveryId: string,
  defaultBranch: string | undefined,
  nowIso: string,
): Promise<void> {
  const action = String(payload.action || '');
  if (action !== 'submitted' && action !== 'dismissed') return;
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  const review = payload.review as Record<string, unknown> | undefined;
  if (!pr || !review) return;
  const prNumber = Number(pr.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;

  const base = pr.base as Record<string, unknown> | undefined;
  const head = pr.head as Record<string, unknown> | undefined;
  const prAuthor = pr.user as Record<string, unknown> | undefined;
  const health = await ensureDeliveryHealthRow(store, repositoryId, defaultBranch, nowIso);

  // Ensure parent PR row exists even if PR was opened before LaunchPad was installed
  const exists = await metrics.get(store, 'SELECT 1 FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?', repositoryId, prNumber);
  if (!exists) {
    const merged = pr.merged === true || (typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
    const state: PrLifecycleState = merged ? 'merged' : String(pr.state || 'open').toLowerCase() === 'closed' ? 'closed' : 'open';
    await upsertPrLifecycleMetric(store, {
      repositoryId,
      prNumber,
      prNodeId: typeof pr.node_id === 'string' ? pr.node_id : null,
      title: typeof pr.title === 'string' ? pr.title : '',
      body: typeof pr.body === 'string' ? pr.body : '',
      state,
      isDraft: pr.draft === true,
      authorGithubId: actorGithubId(prAuthor),
      authorLogin: typeof prAuthor?.login === 'string' ? prAuthor.login : null,
      baseRef: typeof base?.ref === 'string' ? base.ref : '',
      defaultBranch: defaultBranch || health.default_branch,
      headRef: typeof head?.ref === 'string' ? head.ref : '',
      headSha: typeof head?.sha === 'string' ? head.sha : null,
      mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
      mergeableState: normalizeMergeableState(pr.mergeable_state, pr.mergeable),
      createdAt: typeof pr.created_at === 'string' ? pr.created_at : nowIso,
      mergedAt: typeof pr.merged_at === 'string' ? pr.merged_at : null,
      closedAt: typeof pr.closed_at === 'string' ? pr.closed_at : null,
      source: 'webhook',
      updatedAt: nowIso,
    });
  }

  const reviewer = review.user as Record<string, unknown> | undefined;
  const reviewerId = actorGithubId(reviewer);
  const reviewerLogin = typeof reviewer?.login === 'string' ? reviewer.login : undefined;
  const bot = isBotUser(reviewer);
  const reviewId = review.id != null ? String(review.id) : deliveryId;
  const submittedAt = typeof review.submitted_at === 'string' && Number.isFinite(Date.parse(review.submitted_at))
    ? review.submitted_at
    : nowIso;
  const reviewState = String(review.state || '').toLowerCase();

  let eventType: PrLifecycleEventType | null = null;
  let occurredAt = submittedAt;
  if (action === 'dismissed' || reviewState === 'dismissed') {
    eventType = 'review_dismissed';
    occurredAt = nowIso;
  } else if (reviewState === 'approved') {
    eventType = bot ? 'bot_approved' : 'human_approved';
  } else if (reviewState === 'changes_requested') {
    eventType = 'human_changes_requested';
  } else if (reviewState === 'commented') {
    eventType = 'human_review_commented';
  }

  if (!eventType) return;
  const hasBody = typeof review.body === 'string' && review.body.trim().length > 0;
  await recordPrLifecycleEvent(store, {
    repositoryId,
    prNumber,
    eventType,
    actorGithubId: reviewerId,
    actorIsBot: bot,
    headSha: typeof review.commit_id === 'string' ? review.commit_id : (typeof head?.sha === 'string' ? head.sha : null),
    externalRef: action === 'dismissed' ? `review_dismissed:${reviewId}:${deliveryId}` : `review:${reviewId}`,
    meta: {
      review_id: reviewId,
      review_state: reviewState,
      actor_login: reviewerLogin,
      has_comments: hasBody || reviewState === 'changes_requested',
    },
    occurredAt,
  });
  await recomputePrLifecycleFromEvents(store, repositoryId, prNumber, nowIso);
}

async function handleWorkflowRunWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  defaultBranch: string | undefined,
  nowMs: number,
): Promise<void> {
  if (String(payload.action || '') !== 'completed') return;
  const run = payload.workflow_run as Record<string, unknown> | undefined;
  if (!run) return;
  const runId = Number(run.id);
  const workflowObj = payload.workflow as Record<string, unknown> | undefined;
  const workflowPath = String(run.path || workflowObj?.path || run.name || workflowObj?.name || '').trim();
  const workflowName = String(run.name || workflowObj?.name || workflowPath).trim();
  const event = String(run.event || '').trim();
  const headBranch = String(run.head_branch || '').trim();
  const headSha = typeof run.head_sha === 'string' ? run.head_sha : null;
  const conclusion = String(run.conclusion || '').toLowerCase();
  const concludedAt = typeof run.updated_at === 'string' && Number.isFinite(Date.parse(run.updated_at))
    ? run.updated_at
    : new Date(nowMs).toISOString();

  if (workflowPath && Number.isSafeInteger(runId) && runId >= 1) {
    await recordNightlyWorkflowRun(
      store,
      repositoryId,
      {
        workflowPath,
        workflowName,
        runId,
        event,
        headBranch,
        headSha,
        conclusion,
        occurredAt: concludedAt,
      },
      nowMs,
    );
  }

  await recordMainBranchCiResult(
    store,
    repositoryId,
    {
      workflowKey: workflowPath || workflowName || 'workflow',
      workflowName: workflowName || workflowPath || 'workflow',
      event,
      headBranch,
      headSha,
      conclusion,
      concludedAt,
      defaultBranch,
    },
    nowMs,
  );
}

async function handleCheckSuiteWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  defaultBranch: string | undefined,
  nowMs: number,
): Promise<void> {
  if (String(payload.action || '') !== 'completed') return;
  const suite = payload.check_suite as Record<string, unknown> | undefined;
  if (!suite) return;
  const app = suite.app as Record<string, unknown> | undefined;
  const slug = String(app?.slug || app?.name || '');
  // Avoid double-counting GitHub Actions (already tracked with exact workflow granularity via workflow_run)
  if (slug.toLowerCase() === 'github-actions') return;
  const headBranch = String(suite.head_branch || '').trim();
  const headSha = typeof suite.head_sha === 'string' ? suite.head_sha : null;
  const conclusion = String(suite.conclusion || '').toLowerCase();
  const concludedAt = typeof suite.updated_at === 'string' && Number.isFinite(Date.parse(suite.updated_at))
    ? suite.updated_at
    : new Date(nowMs).toISOString();
  const suiteKey = `check_suite:${slug || suite.id || 'default'}`;

  await recordMainBranchCiResult(
    store,
    repositoryId,
    {
      workflowKey: suiteKey,
      workflowName: String(app?.name || slug || 'Check Suite'),
      event: 'push',
      headBranch,
      headSha,
      conclusion,
      concludedAt,
      defaultBranch,
    },
    nowMs,
  );
}

async function handleReleaseWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  nowMs: number,
): Promise<void> {
  const action = String(payload.action || '');
  if (action !== 'published' && action !== 'released') return;
  const release = payload.release as Record<string, unknown> | undefined;
  if (!release) return;
  const tagName = String(release.tag_name || '').trim();
  const publishedAt = typeof release.published_at === 'string' && Number.isFinite(Date.parse(release.published_at))
    ? release.published_at
    : new Date(nowMs).toISOString();
  await recordReleasePublished(
    store,
    repositoryId,
    {
      tagName,
      publishedAt,
      draft: release.draft === true,
      prerelease: release.prerelease === true,
    },
    nowMs,
  );
}

async function handleIssuesWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  nowIso: string,
): Promise<void> {
  const action = String(payload.action || '');
  if (!['opened', 'edited', 'labeled'].includes(action)) return;
  const issue = payload.issue as Record<string, unknown> | undefined;
  if (!issue || issue.pull_request) return;
  const issueNumber = Number(issue.number);
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return;
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map(l => (l && typeof l === 'object' ? String((l as Record<string, unknown>).name || '') : '')).filter(Boolean)
    : [];
  await attributeIncidentIssue(store, {
    repositoryId,
    issueNumber,
    title: typeof issue.title === 'string' ? issue.title : '',
    body: typeof issue.body === 'string' ? issue.body : '',
    labels,
    occurredAt: typeof issue.updated_at === 'string' ? issue.updated_at : nowIso,
  });
}

async function handleDeploymentStatusWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  deliveryId: string,
  nowIso: string,
): Promise<void> {
  const status = payload.deployment_status as Record<string, unknown> | undefined;
  const deployment = payload.deployment as Record<string, unknown> | undefined;
  if (!status || !deployment) return;
  if (String(status.state || '').toLowerCase() !== 'success') return;
  const sha = typeof deployment.sha === 'string' ? deployment.sha.trim() : '';
  if (!sha) return;
  const pr = await metrics.get(store,
    `SELECT pr_number FROM pr_lifecycle_metrics
     WHERE repository_id=? AND merge_commit_sha=?
     ORDER BY merged_at DESC LIMIT 1`,
    repositoryId,
    sha,
  );
  if (!pr) return;
  const prNumber = Number(pr.pr_number);
  const occurredAt = typeof status.updated_at === 'string' ? status.updated_at : nowIso;
  await recordPrLifecycleEvent(store, {
    repositoryId,
    prNumber,
    eventType: 'deployed',
    actorGithubId: null,
    actorIsBot: true,
    headSha: sha,
    externalRef: `deployment_status:${status.id ?? deliveryId}`,
    meta: { environment: deployment.environment ?? null },
    occurredAt,
  });
  await recomputePrLifecycleFromEvents(store, repositoryId, prNumber, nowIso);
}
