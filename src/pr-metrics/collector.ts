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
  type RepositoryDeliveryHealthRow,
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
import { isNoiseBot } from './definitions.js';
import { projectLabels } from '../rules/service.js';
import { normalizeRuleId } from '../review/rule-catalog.js';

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
    'SELECT author_github_id, author_login, created_at, ready_for_review_at, first_push_at, deployed_at FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
    repositoryId,
    prNumber,
  );
  if (!prRow) return;

  const authorId = prRow.author_github_id ? String(prRow.author_github_id) : null;
  const authorLogin = prRow.author_login ? String(prRow.author_login).toLowerCase() : null;
  const readyAtForFeedback = prRow.ready_for_review_at
    ? String(prRow.ready_for_review_at)
    : (prRow.created_at ? String(prRow.created_at) : null);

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
  let firstEffectiveFeedbackAt: string | null = null;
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
    const actorLogin = typeof meta.actor_login === 'string' ? meta.actor_login : null;

    if (!firstEffectiveFeedbackAt && (!readyAtForFeedback || occurredAt >= readyAtForFeedback)) {
      const humanEffective = !actorBot && !isAuthor(actorId, meta) && !isNoiseBot(actorLogin)
        && (type === 'human_review_commented' || type === 'human_changes_requested' || type === 'human_approved');
      // LaunchPad's own AI review completion is effective feedback; other bots (noise) are not.
      const aiEffective = type === 'ai_review_completed';
      if (humanEffective || aiEffective) firstEffectiveFeedbackAt = occurredAt;
    }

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
         first_push_at=?, first_ai_review_at=?, first_human_review_at=?, first_effective_feedback_at=?,
         first_approved_at=?, deployed_at=?,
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
    firstEffectiveFeedbackAt,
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
            changed_files, additions, deletions, ever_conflicted, conflict_count, last_conflict_at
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

  // Conflict history is sticky: every transition into `dirty` counts once, and merging/closing keeps the flag.
  const previousMergeable = existing?.mergeable_state ? String(existing.mergeable_state) : null;
  const becameConflicted = mergeableState === 'dirty' && previousMergeable !== 'dirty';
  const everConflicted = becameConflicted || Number(existing?.ever_conflicted || 0) === 1 ? 1 : 0;
  const conflictCount = Number(existing?.conflict_count || 0) + (becameConflicted ? 1 : 0);
  const lastConflictAt = becameConflicted
    ? input.updatedAt
    : (existing?.last_conflict_at ? String(existing.last_conflict_at) : null);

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
       changed_files, additions, deletions, source, updated_at,
       ever_conflicted, conflict_count, last_conflict_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
       ever_conflicted=MAX(pr_lifecycle_metrics.ever_conflicted, excluded.ever_conflicted),
       conflict_count=MAX(pr_lifecycle_metrics.conflict_count, excluded.conflict_count),
       last_conflict_at=COALESCE(excluded.last_conflict_at, pr_lifecycle_metrics.last_conflict_at),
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
    everConflicted,
    conflictCount,
    lastConflictAt,
  );

  if (input.files !== undefined) {
    const uniquePaths = [...new Set(input.files.map(f => String(f || '').trim()).filter(Boolean))];
    await metrics.run(store, 'DELETE FROM pr_lifecycle_files WHERE repository_id=? AND pr_number=?', input.repositoryId, input.prNumber);
    for (const path of uniquePaths) {
      await metrics.run(store,
        'INSERT OR IGNORE INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES(?, ?, ?)',
        input.repositoryId,
        input.prNumber,
        path,
      );
    }
  }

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

export interface AiReviewFindingInput {
  /** Stable reference for the finding (defaults to comment id or model finding id). */
  ref?: string | null;
  id?: string | null;
  comment_id?: number | null;
  format?: string | null;
  actionable?: boolean;
  severity?: string | null;
  rule_id?: string | null;
  path?: string | null;
  title?: string | null;
  body?: string | null;
}

/**
 * Records an internal LaunchPad AI PR review completion event on `pr_lifecycle_metrics`.
 * Also persists individual findings so resolution / dismissal rates can be computed across review rounds (#42).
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
    findings?: AiReviewFindingInput[];
    resolved_comment_ids?: number[];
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

    if (input.findings !== undefined) {
      const currentRefs = new Set<string>();
      for (const finding of input.findings) {
        const commentId = finding.comment_id != null && Number.isSafeInteger(Number(finding.comment_id)) && Number(finding.comment_id) > 0
          ? Number(finding.comment_id)
          : null;
        const modelId = finding.id != null && String(finding.id).trim() ? String(finding.id).trim() : null;
        const ref = finding.ref && String(finding.ref).trim()
          ? String(finding.ref).trim()
          : commentId != null
            ? `comment:${commentId}`
            : `finding:${modelId ?? randomUUID().replace(/-/g, '').slice(0, 16)}`;
        currentRefs.add(ref);
        const format = finding.format === 'inline' ? 'inline' : 'discussion';
        const title = String(finding.title || '').trim().slice(0, 300);
        const bodyExcerpt = String(finding.body || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        const ruleId = normalizeRuleId(finding.rule_id);
        const findingPath = finding.path != null && String(finding.path).trim() ? String(finding.path).trim().slice(0, 500) : null;
        const id = `pairf_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await metrics.run(store,
          `INSERT INTO pr_ai_review_findings(
             id, repository_id, pr_number, task_id, head_sha, comment_id, finding_ref, format,
             actionable, severity, rule_id, path, title, body_excerpt, created_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repository_id, pr_number, finding_ref) DO UPDATE SET
             task_id=excluded.task_id,
             head_sha=COALESCE(excluded.head_sha, pr_ai_review_findings.head_sha),
             comment_id=COALESCE(excluded.comment_id, pr_ai_review_findings.comment_id),
             format=excluded.format,
             actionable=excluded.actionable,
             severity=COALESCE(excluded.severity, pr_ai_review_findings.severity),
             rule_id=COALESCE(excluded.rule_id, pr_ai_review_findings.rule_id),
             path=COALESCE(excluded.path, pr_ai_review_findings.path),
             title=CASE WHEN excluded.title != '' THEN excluded.title ELSE pr_ai_review_findings.title END,
             body_excerpt=CASE WHEN excluded.body_excerpt != '' THEN excluded.body_excerpt ELSE pr_ai_review_findings.body_excerpt END`,
          id,
          input.repositoryId,
          input.prNumber,
          input.taskId,
          input.headSha ?? null,
          commentId,
          ref,
          format,
          finding.actionable === true ? 1 : 0,
          finding.severity != null && String(finding.severity).trim() ? String(finding.severity).trim().slice(0, 40) : null,
          ruleId,
          findingPath,
          title,
          bodyExcerpt,
          nowIso,
        );
      }

      for (const rawId of input.resolved_comment_ids ?? []) {
        const commentId = Number(rawId);
        if (!Number.isSafeInteger(commentId) || commentId < 1) continue;
        await metrics.run(store,
          `UPDATE pr_ai_review_findings
           SET resolved_at=COALESCE(resolved_at, ?), resolved_head_sha=COALESCE(?, resolved_head_sha)
           WHERE repository_id=? AND pr_number=? AND (comment_id=? OR finding_ref=?)`,
          nowIso,
          input.headSha ?? null,
          input.repositoryId,
          input.prNumber,
          commentId,
          `comment:${commentId}`,
        );
      }

      // Findings that were pending before this round but are no longer reported and not explicitly resolved stay dismissed.
      const pendingRows = await metrics.all(store,
        `SELECT id, finding_ref FROM pr_ai_review_findings
         WHERE repository_id=? AND pr_number=? AND resolved_at IS NULL AND dismissed_at IS NULL`,
        input.repositoryId,
        input.prNumber,
      );
      for (const row of pendingRows) {
        if (currentRefs.has(String(row.finding_ref))) continue;
        await metrics.run(store,
          'UPDATE pr_ai_review_findings SET dismissed_at=? WHERE id=?',
          nowIso,
          String(row.id),
        );
      }
    }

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
 * Tracks sticky ever/conflict counters whenever a snapshot transitions a PR into `dirty`.
 */
export async function syncOpenPrMergeableState(
  store: Store,
  repositoryId: string,
  prNumber: number,
  snapshot: { mergeable?: unknown; isDraft?: boolean; state?: string; headSha?: string | null },
  nowIso = new Date().toISOString(),
): Promise<void> {
  const existing = await metrics.get(store,
    'SELECT state, mergeable_state, ever_conflicted, conflict_count, last_conflict_at FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
    repositoryId,
    prNumber,
  );
  if (!existing) return;
  const mergeableState = normalizeMergeableState(snapshot.mergeable);
  const nextState = snapshot.state
    ? (snapshot.state.toLowerCase() === 'merged' ? 'merged' : snapshot.state.toLowerCase() === 'closed' ? 'closed' : 'open')
    : String(existing.state);
  const previousMergeable = existing.mergeable_state ? String(existing.mergeable_state) : null;
  const becameConflicted = mergeableState === 'dirty' && previousMergeable !== 'dirty';
  const everConflicted = becameConflicted || Number(existing.ever_conflicted || 0) === 1 ? 1 : 0;
  const conflictCount = Number(existing.conflict_count || 0) + (becameConflicted ? 1 : 0);
  const lastConflictAt = becameConflicted
    ? nowIso
    : (existing.last_conflict_at ? String(existing.last_conflict_at) : null);
  await metrics.run(store,
    `UPDATE pr_lifecycle_metrics
     SET mergeable_state=CASE WHEN ? != 'unknown' THEN ? ELSE mergeable_state END,
         is_draft=COALESCE(?, is_draft),
         state=?,
         head_sha=COALESCE(?, head_sha),
         ever_conflicted=?,
         conflict_count=?,
         last_conflict_at=?,
         updated_at=?
     WHERE repository_id=? AND pr_number=?`,
    mergeableState,
    mergeableState,
    snapshot.isDraft !== undefined ? (snapshot.isDraft ? 1 : 0) : null,
    nextState,
    snapshot.headSha ?? null,
    everConflicted,
    conflictCount,
    lastConflictAt,
    nowIso,
    repositoryId,
    prNumber,
  );
  await recordDailyDeliverySnapshot(store, repositoryId, nowIso);
}

/** Writes/updates today's open-PR conflict snapshot (one row per repo and UTC date). */
export async function recordDailyDeliverySnapshot(
  store: Store,
  repositoryId: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  const snapshotDate = nowIso.slice(0, 10);
  const rows = await metrics.all(store,
    `SELECT state, is_draft, mergeable_state
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND state='open' AND target_is_default_branch=1`,
    repositoryId,
  );
  let openNonDraft = 0;
  let conflicted = 0;
  let draft = 0;
  for (const row of rows) {
    if (Number(row.is_draft) === 1) {
      draft++;
      continue;
    }
    openNonDraft++;
    if (String(row.mergeable_state || '') === 'dirty') conflicted++;
  }
  await metrics.run(store,
    `INSERT INTO repository_delivery_daily_snapshots(
       repository_id, snapshot_date, open_non_draft, conflicted, draft_count, updated_at
     ) VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id, snapshot_date) DO UPDATE SET
       open_non_draft=excluded.open_non_draft,
       conflicted=excluded.conflicted,
       draft_count=excluded.draft_count,
       updated_at=excluded.updated_at`,
    repositoryId,
    snapshotDate,
    openNonDraft,
    conflicted,
    draft,
    nowIso,
  );
}

export interface IssueLifecycleEventInput {
  repositoryId: string;
  issueNumber: number;
  eventType: 'opened' | 'comment' | 'closed' | 'reopened' | 'waiting_human' | 'left_waiting_human';
  actorGithubId?: string | null;
  actorIsBot?: boolean;
  externalRef: string;
  meta?: Record<string, unknown>;
  occurredAt: string;
}

export async function recordIssueLifecycleEvent(store: Store, input: IssueLifecycleEventInput): Promise<boolean> {
  const id = `ile_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const res = await metrics.run(store,
    `INSERT OR IGNORE INTO issue_lifecycle_events(
       id, repository_id, issue_number, event_type, actor_github_id, actor_is_bot, external_ref, meta, occurred_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.repositoryId,
    input.issueNumber,
    input.eventType,
    input.actorGithubId ?? null,
    input.actorIsBot ? 1 : 0,
    input.externalRef,
    JSON.stringify(input.meta ?? {}),
    input.occurredAt,
  );
  return Number(res.changes || 0) > 0;
}

/** Recomputes issue first-effective-response, reopen count and waiting-human duration from `issue_lifecycle_events`. */
export async function recomputeIssueLifecycleFromEvents(
  store: Store,
  repositoryId: string,
  issueNumber: number,
  nowIso = new Date().toISOString(),
): Promise<void> {
  const row = await metrics.get(store,
    'SELECT author_github_id, author_login, created_at, first_effective_response_at, first_response_kind, reopened_count, waiting_human_since, waiting_human_ms FROM issue_lifecycle_metrics WHERE repository_id=? AND issue_number=?',
    repositoryId,
    issueNumber,
  );
  if (!row) return;

  const events = await metrics.all(store,
    `SELECT event_type, actor_github_id, actor_is_bot, meta, occurred_at
     FROM issue_lifecycle_events WHERE repository_id=? AND issue_number=?
     ORDER BY occurred_at ASC, seq ASC`,
    repositoryId,
    issueNumber,
  );
  const authorId = row.author_github_id ? String(row.author_github_id) : null;
  const authorLogin = row.author_login ? String(row.author_login).toLowerCase() : null;
  const createdAt = String(row.created_at || '');

  let firstResponseAt: string | null = row.first_effective_response_at ? String(row.first_effective_response_at) : null;
  let firstResponseKind: string | null = row.first_response_kind ? String(row.first_response_kind) : null;
  let reopenedCount = events.length ? 0 : Number(row.reopened_count || 0);
  let waitingEventsSeen = false;
  let waitingSince: string | null = null;
  let waitingAccumulatedMs = 0;

  for (const ev of events) {
    const type = String(ev.event_type);
    const occurredAt = String(ev.occurred_at || '');
    let meta: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(ev.meta || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const actorId = ev.actor_github_id ? String(ev.actor_github_id) : null;
    const actorBot = Number(ev.actor_is_bot) === 1;
    const actorLogin = typeof meta.actor_login === 'string' ? meta.actor_login : null;
    const isAuthor = (authorId && actorId === authorId)
      || (authorLogin && actorLogin && actorLogin.toLowerCase() === authorLogin);

    if (type === 'comment' && !firstResponseAt) {
      if (!isAuthor && !isNoiseBot(actorLogin) && occurredAt >= createdAt) {
        firstResponseAt = occurredAt;
        firstResponseKind = actorBot ? 'ai' : 'human';
      }
    } else if (type === 'reopened') {
      reopenedCount++;
    } else if (type === 'waiting_human') {
      waitingEventsSeen = true;
      if (!waitingSince) waitingSince = occurredAt;
    } else if (type === 'left_waiting_human') {
      waitingEventsSeen = true;
      if (waitingSince) {
        waitingAccumulatedMs += Math.max(0, Date.parse(occurredAt) - Date.parse(waitingSince));
        waitingSince = null;
      }
    }
  }

  let nextWaitingSince: string | null = row.waiting_human_since ? String(row.waiting_human_since) : null;
  let nextWaitingMs = Number(row.waiting_human_ms || 0);
  if (waitingEventsSeen) {
    nextWaitingSince = waitingSince;
    nextWaitingMs = waitingAccumulatedMs;
  }

  await metrics.run(store,
    `UPDATE issue_lifecycle_metrics
     SET first_effective_response_at=?, first_response_kind=?, reopened_count=?,
         waiting_human_since=?, waiting_human_ms=?, updated_at=?
     WHERE repository_id=? AND issue_number=?`,
    firstResponseAt,
    firstResponseKind,
    reopenedCount,
    nextWaitingSince,
    nextWaitingMs,
    nowIso,
    repositoryId,
    issueNumber,
  );
}

export interface UpsertIssueMetricInput {
  repositoryId: string;
  issueNumber: number;
  title: string;
  state: 'open' | 'closed';
  isBotIssue: boolean;
  authorGithubId?: string | null;
  authorLogin?: string | null;
  createdAt: string;
  closedAt?: string | null;
  labels: string[];
  needsHumanLabel?: string | null;
  /** Earliest known time the issue entered the waiting-human state (backfill approximation). */
  waitingSince?: string | null;
  updatedAt: string;
  nowIso?: string;
}

/** Upserts an issue lifecycle row and records waiting-human label transitions as lifecycle events. */
export async function upsertIssueLifecycleMetric(store: Store, input: UpsertIssueMetricInput): Promise<void> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const existing = await metrics.get(store,
    `SELECT state, closed_at, waiting_human_since, waiting_human_ms, reopened_count
     FROM issue_lifecycle_metrics WHERE repository_id=? AND issue_number=?`,
    input.repositoryId,
    input.issueNumber,
  );
  const needsHumanLabel = input.needsHumanLabel && input.needsHumanLabel.trim()
    ? input.needsHumanLabel.trim().toLowerCase()
    : null;
  const hasNeedsHuman = needsHumanLabel != null
    && input.labels.some(label => String(label).trim().toLowerCase() === needsHumanLabel);
  const closedAt = input.state === 'closed'
    ? (input.closedAt ?? (existing?.closed_at ? String(existing.closed_at) : input.updatedAt))
    : null;
  const wasWaiting = existing?.waiting_human_since != null;

  if (input.state === 'closed') {
    if (wasWaiting) {
      await recordIssueLifecycleEvent(store, {
        repositoryId: input.repositoryId,
        issueNumber: input.issueNumber,
        eventType: 'left_waiting_human',
        actorGithubId: null,
        actorIsBot: true,
        externalRef: `closed:${closedAt ?? nowIso}`,
        meta: { reason: 'closed' },
        occurredAt: closedAt ?? nowIso,
      });
    }
  } else if (hasNeedsHuman && !wasWaiting) {
    const waitingStartedAt = input.waitingSince && Number.isFinite(Date.parse(input.waitingSince))
      ? input.waitingSince
      : nowIso;
    await recordIssueLifecycleEvent(store, {
      repositoryId: input.repositoryId,
      issueNumber: input.issueNumber,
      eventType: 'waiting_human',
      actorGithubId: null,
      actorIsBot: true,
      externalRef: `label:${needsHumanLabel}:${waitingStartedAt}`,
      meta: { label: needsHumanLabel },
      occurredAt: waitingStartedAt,
    });
  } else if (!hasNeedsHuman && wasWaiting) {
    await recordIssueLifecycleEvent(store, {
      repositoryId: input.repositoryId,
      issueNumber: input.issueNumber,
      eventType: 'left_waiting_human',
      actorGithubId: null,
      actorIsBot: true,
      externalRef: `label:${needsHumanLabel ?? 'removed'}:${nowIso}`,
      meta: { label: needsHumanLabel },
      occurredAt: nowIso,
    });
  }

  const normalizedLabels = Array.from(
    new Set(
      (Array.isArray(input.labels) ? input.labels : [])
        .map(label => String(label || '').trim())
        .filter(Boolean),
    ),
  ).slice(0, 50);

  await metrics.run(store,
    `INSERT INTO issue_lifecycle_metrics(
       repository_id, issue_number, title, state, is_bot_issue, author_github_id, author_login,
       created_at, closed_at, labels, updated_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?)
     ON CONFLICT(repository_id, issue_number) DO UPDATE SET
       title=excluded.title,
       state=excluded.state,
       is_bot_issue=excluded.is_bot_issue,
       author_github_id=COALESCE(excluded.author_github_id, issue_lifecycle_metrics.author_github_id),
       author_login=COALESCE(excluded.author_login, issue_lifecycle_metrics.author_login),
       created_at=excluded.created_at,
       closed_at=excluded.closed_at,
       labels=excluded.labels,
       updated_at=excluded.updated_at`,
    input.repositoryId,
    input.issueNumber,
    input.title,
    input.state,
    input.isBotIssue ? 1 : 0,
    input.authorGithubId ?? null,
    input.authorLogin ?? null,
    input.createdAt,
    closedAt,
    JSON.stringify(normalizedLabels),
    input.updatedAt,
  );

  await recomputeIssueLifecycleFromEvents(store, input.repositoryId, input.issueNumber, nowIso);
}

export interface PrGateCiRunInput {
  repositoryId: string;
  runId: number;
  headSha?: string | null;
  headBranch: string;
  prNumber: number;
  workflowKey: string;
  workflowName: string;
  event: string;
  runAttempt: number;
  conclusion: string;
  startedAt: string | null;
  concludedAt: string;
  durationMs: number | null;
}

export async function recordPrGateCiRun(store: Store, input: PrGateCiRunInput): Promise<void> {
  await metrics.run(store,
    `INSERT INTO pr_gate_ci_runs(
       repository_id, run_id, head_sha, head_branch, pr_number, workflow_key, workflow_name,
       event, run_attempt, conclusion, started_at, concluded_at, duration_ms
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id, run_id) DO UPDATE SET
       head_sha=COALESCE(excluded.head_sha, pr_gate_ci_runs.head_sha),
       head_branch=excluded.head_branch,
       pr_number=COALESCE(excluded.pr_number, pr_gate_ci_runs.pr_number),
       workflow_key=excluded.workflow_key,
       workflow_name=excluded.workflow_name,
       event=excluded.event,
       run_attempt=excluded.run_attempt,
       conclusion=excluded.conclusion,
       started_at=COALESCE(excluded.started_at, pr_gate_ci_runs.started_at),
       concluded_at=excluded.concluded_at,
       duration_ms=COALESCE(excluded.duration_ms, pr_gate_ci_runs.duration_ms)`,
    input.repositoryId,
    input.runId,
    input.headSha ?? null,
    input.headBranch,
    input.prNumber,
    input.workflowKey,
    input.workflowName,
    input.event,
    input.runAttempt,
    input.conclusion,
    input.startedAt,
    input.concludedAt,
    input.durationMs,
  );
}

export async function resolvePrNumberForHead(
  store: Store,
  repositoryId: string,
  headSha: string | null,
  headBranch: string,
): Promise<number | null> {
  if (headSha) {
    const row = await metrics.get(store,
      `SELECT pr_number FROM pr_lifecycle_metrics
       WHERE repository_id=? AND head_sha=?
       ORDER BY updated_at DESC, pr_number DESC LIMIT 1`,
      repositoryId,
      headSha,
    );
    if (row) return Number(row.pr_number);
  }
  if (headBranch) {
    const row = await metrics.get(store,
      `SELECT pr_number FROM pr_lifecycle_metrics
       WHERE repository_id=? AND head_ref=?
       ORDER BY updated_at DESC, pr_number DESC LIMIT 1`,
      repositoryId,
      headBranch,
    );
    if (row) return Number(row.pr_number);
  }
  return null;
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
  const action = typeof payload?.action === 'string' ? payload.action : '';
  const handled =
    event === 'pull_request'
    || (event === 'pull_request_review' && (action === 'submitted' || action === 'dismissed'))
    || (event === 'workflow_run' && action === 'completed')
    || (event === 'check_suite' && action === 'completed')
    || (event === 'release' && (action === 'published' || action === 'released'))
    || (event === 'issues' && ['opened', 'edited', 'closed', 'reopened', 'labeled', 'unlabeled'].includes(action))
    || (event === 'issue_comment' && action === 'created')
    || (event === 'deployment_status' && String((payload.deployment_status as Record<string, unknown> | undefined)?.state || '').toLowerCase() === 'success');
  if (!handled) return;
  // Short-circuit no-op CI payloads BEFORE acquiring the repo-wide `pr-metrics:<repositoryId>` advisory lock.
  if (event === 'check_suite') {
    const suite = payload.check_suite as Record<string, unknown> | undefined;
    if (!suite) return;
    const app = suite.app as Record<string, unknown> | undefined;
    const slug = String(app?.slug || app?.name || '');
    // GitHub Actions suites are tracked at exact workflow granularity via `workflow_run`.
    if (slug.toLowerCase() === 'github-actions') return;
  } else if (event === 'workflow_run') {
    if (!payload.workflow_run || typeof payload.workflow_run !== 'object') return;
  }
  try {
    await writeMetrics(store, repositoryId, async () => {
      const nowIso = new Date(nowMs).toISOString();
      const repoObj = payload.repository as Record<string, unknown> | undefined;
      const defaultBranch = typeof repoObj?.default_branch === 'string' && repoObj.default_branch.trim()
        ? repoObj.default_branch.trim()
        : undefined;
      const health = defaultBranch
        ? await ensureDeliveryHealthRow(store, repositoryId, defaultBranch, nowIso)
        : undefined;

      switch (event) {
        case 'pull_request':
          await handlePullRequestWebhook(store, repositoryId, payload, deliveryId, defaultBranch, nowIso);
          break;
        case 'pull_request_review':
          await handlePullRequestReviewWebhook(store, repositoryId, payload, deliveryId, defaultBranch, nowIso);
          break;
        case 'workflow_run':
          await handleWorkflowRunWebhook(store, repositoryId, payload, defaultBranch, nowMs, health);
          break;
        case 'check_suite':
          await handleCheckSuiteWebhook(store, repositoryId, payload, defaultBranch, nowMs, health);
          break;
        case 'release':
          await handleReleaseWebhook(store, repositoryId, payload, nowMs);
          break;
        case 'issues':
          await handleIssuesWebhook(store, repositoryId, payload, deliveryId, nowIso);
          break;
        case 'issue_comment':
          await handleIssueCommentWebhook(store, repositoryId, payload, deliveryId, nowIso);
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
  await recordDailyDeliverySnapshot(store, repositoryId, nowIso);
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
  preloadedHealth?: RepositoryDeliveryHealthRow,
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
  const health = preloadedHealth ?? await ensureDeliveryHealthRow(store, repositoryId, defaultBranch, new Date(nowMs).toISOString());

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
      { health },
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
    { health },
  );

  // #42 PR gate CI: every completed workflow run associated with a PR (never default-branch pushes).
  const isDefaultBranch = Boolean(defaultBranch && headBranch && headBranch === defaultBranch);
  if (workflowPath || workflowName) {
    if (Number.isSafeInteger(runId) && runId >= 1 && !isDefaultBranch) {
      let prNumber: number | null = null;
      const prs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
      for (const entry of prs) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = Number((entry as Record<string, unknown>).number);
        if (Number.isSafeInteger(candidate) && candidate >= 1) {
          prNumber = candidate;
          break;
        }
      }
      if (prNumber == null) prNumber = await resolvePrNumberForHead(store, repositoryId, headSha, headBranch);
      if (prNumber != null) {
        const startedRaw = typeof run.run_started_at === 'string'
          ? run.run_started_at
          : (typeof run.created_at === 'string' ? run.created_at : null);
        const startedMs = startedRaw ? Date.parse(startedRaw) : NaN;
        const concludedMs = Date.parse(concludedAt);
        const durationMs = Number.isFinite(startedMs) && Number.isFinite(concludedMs) && concludedMs >= startedMs
          ? concludedMs - startedMs
          : null;
        await recordPrGateCiRun(store, {
          repositoryId,
          runId,
          headSha,
          headBranch,
          prNumber,
          workflowKey: workflowPath || workflowName,
          workflowName: workflowName || workflowPath,
          event,
          runAttempt: Number.isSafeInteger(Number(run.run_attempt)) && Number(run.run_attempt) >= 1 ? Number(run.run_attempt) : 1,
          conclusion,
          startedAt: startedRaw && Number.isFinite(Date.parse(startedRaw)) ? startedRaw : null,
          concludedAt,
          durationMs,
        });
      }
    }
  }
}

async function handleCheckSuiteWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  defaultBranch: string | undefined,
  nowMs: number,
  preloadedHealth?: RepositoryDeliveryHealthRow,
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
    { health: preloadedHealth },
  );

  const isDefaultBranch = Boolean(defaultBranch && headBranch && headBranch === defaultBranch);
  const suiteId = Number(suite.id);
  if (isDefaultBranch || !Number.isSafeInteger(suiteId) || suiteId < 1) return;
  let prNumber: number | null = null;
  const prs = Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
  for (const entry of prs) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = Number((entry as Record<string, unknown>).number);
    if (Number.isSafeInteger(candidate) && candidate >= 1) {
      prNumber = candidate;
      break;
    }
  }
  if (prNumber == null) prNumber = await resolvePrNumberForHead(store, repositoryId, headSha, headBranch);
  if (prNumber == null) return;
  const createdAtRaw = typeof suite.created_at === 'string' && Number.isFinite(Date.parse(suite.created_at))
    ? suite.created_at
    : null;
  const concludedMs = Date.parse(concludedAt);
  const startedMs = createdAtRaw ? Date.parse(createdAtRaw) : NaN;
  const durationMs = Number.isFinite(startedMs) && Number.isFinite(concludedMs) && concludedMs >= startedMs
    ? concludedMs - startedMs
    : null;
  // Negative run ids keep check_suite keys distinct from workflow_run ids in the shared PR-gate table.
  await recordPrGateCiRun(store, {
    repositoryId,
    runId: -suiteId,
    headSha,
    headBranch,
    prNumber,
    workflowKey: suiteKey,
    workflowName: String(app?.name || slug || 'Check Suite'),
    event: 'check_suite',
    runAttempt: 1,
    conclusion,
    startedAt: createdAtRaw,
    concludedAt,
    durationMs,
  });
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

function issueLabelsOf(issue: Record<string, unknown>): string[] {
  return Array.isArray(issue.labels)
    ? issue.labels
        .map(l => (l && typeof l === 'object' ? String((l as Record<string, unknown>).name || '') : typeof l === 'string' ? l : ''))
        .filter(Boolean)
    : [];
}

async function upsertIssueFromWebhookPayload(
  store: Store,
  repositoryId: string,
  issue: Record<string, unknown>,
  nowIso: string,
): Promise<number | null> {
  const issueNumber = Number(issue.number);
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return null;
  const user = issue.user as Record<string, unknown> | undefined;
  const rawCreated = typeof issue.created_at === 'string' && Number.isFinite(Date.parse(issue.created_at))
    ? issue.created_at
    : nowIso;
  const rawUpdated = typeof issue.updated_at === 'string' && Number.isFinite(Date.parse(issue.updated_at))
    ? issue.updated_at
    : nowIso;
  const rawClosed = typeof issue.closed_at === 'string' && Number.isFinite(Date.parse(issue.closed_at))
    ? issue.closed_at
    : null;
  const state = String(issue.state || '').toLowerCase() === 'closed' ? 'closed' as const : 'open' as const;
  const labelsCfg = await projectLabels(store, repositoryId);
  await upsertIssueLifecycleMetric(store, {
    repositoryId,
    issueNumber,
    title: typeof issue.title === 'string' ? issue.title : '',
    state,
    isBotIssue: isBotUser(user),
    authorGithubId: actorGithubId(user),
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    createdAt: rawCreated,
    closedAt: rawClosed,
    labels: issueLabelsOf(issue),
    needsHumanLabel: labelsCfg.needs_human_label ?? null,
    updatedAt: rawUpdated,
    nowIso,
  });
  return issueNumber;
}

async function handleIssuesWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  deliveryId: string,
  nowIso: string,
): Promise<void> {
  const action = String(payload.action || '');
  if (!['opened', 'edited', 'closed', 'reopened', 'labeled', 'unlabeled'].includes(action)) return;
  const issue = payload.issue as Record<string, unknown> | undefined;
  if (!issue || issue.pull_request) return;
  const issueNumber = Number(issue.number);
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return;
  const labels = issueLabelsOf(issue);

  if (['opened', 'edited', 'labeled'].includes(action)) {
    await attributeIncidentIssue(store, {
      repositoryId,
      issueNumber,
      title: typeof issue.title === 'string' ? issue.title : '',
      body: typeof issue.body === 'string' ? issue.body : '',
      labels,
      occurredAt: typeof issue.updated_at === 'string' ? issue.updated_at : nowIso,
    });
  }

  const updatedAt = typeof issue.updated_at === 'string' && Number.isFinite(Date.parse(issue.updated_at))
    ? issue.updated_at
    : nowIso;
  await upsertIssueFromWebhookPayload(store, repositoryId, issue, nowIso);

  const sender = payload.sender as Record<string, unknown> | undefined;
  const actor = sender ?? (issue.user as Record<string, unknown> | undefined);
  const actorLogin = typeof actor?.login === 'string' ? actor.login : undefined;
  let eventType: 'opened' | 'closed' | 'reopened' | null = null;
  let externalRef = '';
  let occurredAt = updatedAt;
  if (action === 'opened') {
    eventType = 'opened';
    externalRef = `issue:${issue.id ?? issueNumber}:opened`;
    occurredAt = typeof issue.created_at === 'string' ? issue.created_at : updatedAt;
  } else if (action === 'closed') {
    eventType = 'closed';
    const closedAt = typeof issue.closed_at === 'string' ? issue.closed_at : updatedAt;
    externalRef = `issue:${issueNumber}:closed:${closedAt}:${deliveryId}`;
    occurredAt = closedAt;
  } else if (action === 'reopened') {
    eventType = 'reopened';
    externalRef = `issue:${issueNumber}:reopened:${updatedAt}:${deliveryId}`;
    occurredAt = updatedAt;
  }
  if (eventType) {
    await recordIssueLifecycleEvent(store, {
      repositoryId,
      issueNumber,
      eventType,
      actorGithubId: actorGithubId(actor),
      actorIsBot: isBotUser(actor),
      externalRef,
      meta: { action, actor_login: actorLogin },
      occurredAt,
    });
    await recomputeIssueLifecycleFromEvents(store, repositoryId, issueNumber, nowIso);
  }
}

async function handleIssueCommentWebhook(
  store: Store,
  repositoryId: string,
  payload: Json,
  deliveryId: string,
  nowIso: string,
): Promise<void> {
  if (String(payload.action || '') !== 'created') return;
  const issue = payload.issue as Record<string, unknown> | undefined;
  const comment = payload.comment as Record<string, unknown> | undefined;
  if (!issue || !comment || issue.pull_request) return;
  const issueNumber = await upsertIssueFromWebhookPayload(store, repositoryId, issue, nowIso);
  if (issueNumber == null) return;
  const user = comment.user as Record<string, unknown> | undefined;
  const occurredAt = typeof comment.created_at === 'string' && Number.isFinite(Date.parse(comment.created_at))
    ? comment.created_at
    : nowIso;
  const externalRef = comment.id != null ? `comment:${comment.id}` : `comment:${deliveryId}`;
  await recordIssueLifecycleEvent(store, {
    repositoryId,
    issueNumber,
    eventType: 'comment',
    actorGithubId: actorGithubId(user),
    actorIsBot: isBotUser(user),
    externalRef,
    meta: { actor_login: typeof user?.login === 'string' ? user.login : undefined },
    occurredAt,
  });
  await recomputeIssueLifecycleFromEvents(store, repositoryId, issueNumber, nowIso);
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
