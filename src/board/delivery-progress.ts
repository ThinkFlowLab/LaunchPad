import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';
import { pgScope, repository, type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { oldRows } from '../tasks/repo/shape.js';
import { DEFAULT_HIGH_RISK_SLA_HOURS } from '../pr-metrics/types.js';
import { safeJsonArray } from '../pr-metrics/storage.js';
import {
  boardDetailHistory,
  boardObject,
  boardObjects,
  classifyCommitChecks,
  detailedCommitChecks,
  objectKeys,
  type GateChecksSummary,
  type RawCommitCheck,
} from './projection-reads.js';
import { deriveIssueWithMaps, getIssueDeliveryContext, loadContextMaps } from './issues.js';
import { derivePrRow, loadPrContextMaps } from './prs.js';
import { loadMergeQueueStates, type PrMergeQueueStateRow } from './merge-queue-state.js';
import { loadRequiredChecksByRepo, resolveRequiredChecksForBranch, type RequiredCheckEntry } from './required-checks.js';
import {
  DELIVERY_BUCKET_PRIORITY,
  deriveIssueMainline,
  derivePrMainline,
  groupHistoryByStage,
  standalonePrAsMainline,
  type ApprovalEvaluationSnapshot,
  type CompletingReviewOverride,
  type DeliveryBucket,
  type DeliveryMainline,
  type DeliveryPrMainline,
  type HumanReviewSnapshot,
} from './delivery-timeline.js';
import { readDispatchThread } from '../dispatch/threads.js';

const VALID_BUCKETS = new Set(['all', 'needs_human', 'bot_working', 'waiting_ci_or_queue', 'done']);

interface PrEnrichmentContext {
  requiredByRepo: Map<string, Map<string, RequiredCheckEntry[]>>;
  defaultBranchByRepo: Map<string, string>;
  checksByRepoSha: Map<string, RawCommitCheck[]>;
  mergeQueueByPr: Map<string, PrMergeQueueStateRow>;
  policyModeByRepo: Map<string, 'enforced' | 'shadow' | 'none'>;
  approvalEvalByPrSha: Map<string, ApprovalEvaluationSnapshot>;
  metricByPr: Map<string, Row>;
  humanReviewByPr: Map<string, HumanReviewSnapshot>;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

function parseBoolParam(url: URL, name: string, errorCode: string): boolean {
  const raw = url.searchParams.get(name)?.trim() || '';
  if (!raw) return false;
  if (!['0', '1', 'true', 'false'].includes(raw)) fail(400, errorCode);
  return raw === '1' || raw === 'true';
}

async function loadApprovalPolicyModes(sql: Queryable, repoIds: string[]): Promise<Map<string, 'enforced' | 'shadow' | 'none'>> {
  const out = new Map<string, 'enforced' | 'shadow' | 'none'>();
  const unique = [...new Set(repoIds.filter(Boolean))];
  if (!unique.length) return out;
  const rows = await sql`SELECT h.repository_id, r.document->>'mode' AS mode
    FROM approval_policy_heads h
    JOIN approval_policy_revisions r ON r.repository_id=h.repository_id AND r.revision=h.active_revision
    WHERE h.repository_id = ANY(${unique}::text[])`;
  for (const r of rows) {
    const mode = String(r.mode || '').toLowerCase();
    out.set(String(r.repository_id), mode === 'enforced' ? 'enforced' : 'shadow');
  }
  return out;
}

async function loadDefaultBranches(sql: Queryable, repoIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(repoIds.filter(Boolean))];
  if (!unique.length) return out;
  const [policyRows, healthRows] = await Promise.all([
    sql`SELECT repository_id, base_branch FROM policies WHERE repository_id = ANY(${unique}::text[])`,
    sql`SELECT repository_id, default_branch FROM repository_delivery_health WHERE repository_id = ANY(${unique}::text[])`,
  ]);
  for (const r of healthRows) {
    const b = typeof r.default_branch === 'string' ? r.default_branch.trim() : '';
    if (b) out.set(String(r.repository_id), b);
  }
  for (const r of policyRows) {
    const b = typeof r.base_branch === 'string' ? r.base_branch.trim() : '';
    if (b) out.set(String(r.repository_id), b);
  }
  return out;
}

async function loadApprovalEvaluations(
  sql: Queryable,
  pairs: Array<{ repoId: string; prNumber: number; sha: string }>,
): Promise<Map<string, ApprovalEvaluationSnapshot>> {
  const out = new Map<string, ApprovalEvaluationSnapshot>();
  const dedup = new Map<string, { repoId: string; prNumber: number; sha: string }>();
  for (const p of pairs) {
    const sha = String(p.sha || '').trim().toLowerCase();
    if (!p.repoId || !sha || !Number.isSafeInteger(p.prNumber) || p.prNumber < 1) continue;
    dedup.set(`${p.repoId}:${p.prNumber}:${sha}`, { repoId: p.repoId, prNumber: p.prNumber, sha });
  }
  if (!dedup.size) return out;
  const list = [...dedup.values()];
  const rows = await sql`SELECT e.repository_id, e.pr_number, e.head_sha, e.mode, e.outcome,
      e.required_approvals, e.qualifying_approvals, e.missing_approvals, e.evaluated_at
    FROM approval_gate_evaluations e
    JOIN unnest(${list.map(p => p.repoId)}::text[], ${list.map(p => p.prNumber)}::integer[], ${list.map(p => p.sha)}::text[]) AS k(r, n, s)
      ON e.repository_id=k.r AND e.pr_number=k.n AND lower(e.head_sha)=k.s`;
  for (const r of rows) {
    const key = `${r.repository_id}:${r.pr_number}:${String(r.head_sha).toLowerCase()}`;
    const outcome = r.outcome === 'satisfied' ? 'satisfied' : r.outcome === 'evaluation_failed' ? 'evaluation_failed' : 'pending';
    const mode = r.mode === 'enforced' ? 'enforced' : r.mode === 'shadow' ? 'shadow' : null;
    out.set(key, {
      mode,
      outcome,
      required_approvals: Number(r.required_approvals ?? 0),
      qualifying_approvals: Number(r.qualifying_approvals ?? 0),
      missing_approvals: Number(r.missing_approvals ?? 0),
      evaluated_at: iso(r.evaluated_at) || '',
    });
  }
  return out;
}

async function loadHumanReviewSnapshots(
  sql: Queryable,
  keys: { repos: string[]; numbers: number[] },
  metricByPr: Map<string, Row>,
): Promise<Map<string, HumanReviewSnapshot>> {
  const out = new Map<string, HumanReviewSnapshot>();
  if (!keys.repos.length) return out;
  const rows = await sql`SELECT e.repository_id, e.pr_number, e.event_type, e.actor_github_id, e.actor_is_bot, e.meta, e.occurred_at
    FROM pr_lifecycle_events e
    JOIN unnest(${keys.repos}::text[], ${keys.numbers}::integer[]) AS k(r, n)
      ON e.repository_id=k.r AND e.pr_number=k.n
    WHERE e.event_type IN ('human_changes_requested', 'human_approved', 'review_dismissed')
    ORDER BY e.repository_id, e.pr_number, e.occurred_at ASC, e.seq ASC`;

  // Track latest CHANGES_REQUESTED state per reviewer (matching `recomputePrLifecycleFromEvents` in `collector.ts`),
  // so an approval from a different reviewer or dismissal of an unrelated review never clears an active blocker.
  const activeChangesByPr = new Map<string, Map<string, { reviewId: string | null; at: string }>>();
  const latestReviewEventAtByPr = new Map<string, string>();
  const hasReviewEventByPr = new Set<string>();

  for (const r of rows) {
    const key = `${r.repository_id}:${r.pr_number}`;
    const type = String(r.event_type);
    const occurredAt = iso(r.occurred_at) || '';
    const actorId = r.actor_github_id ? String(r.actor_github_id) : null;
    const actorBot = Number(r.actor_is_bot ?? 0) === 1;
    let meta: Record<string, unknown> = {};
    if (typeof r.meta === 'string' && r.meta) {
      try {
        const parsed = JSON.parse(r.meta);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
      } catch {
        meta = {};
      }
    } else if (r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta)) {
      meta = r.meta as Record<string, unknown>;
    }
    const reviewerKey = actorId || (typeof meta.actor_login === 'string' && meta.actor_login ? `login:${meta.actor_login.toLowerCase()}` : null);
    const reviewId = meta.review_id != null ? String(meta.review_id) : null;

    hasReviewEventByPr.add(key);
    if (occurredAt) latestReviewEventAtByPr.set(key, occurredAt);

    let activeMap = activeChangesByPr.get(key);
    if (!activeMap) activeChangesByPr.set(key, activeMap = new Map());

    if (type === 'human_changes_requested') {
      if (!actorBot) {
        const mapKey = reviewerKey || (reviewId ? `review:${reviewId}` : `anon:${occurredAt}`);
        activeMap.set(mapKey, { reviewId, at: occurredAt });
      }
    } else if (type === 'human_approved') {
      if (reviewerKey) activeMap.delete(reviewerKey);
    } else if (type === 'review_dismissed') {
      let removed = false;
      if (reviewId) {
        for (const [k, entry] of activeMap.entries()) {
          if (entry.reviewId === reviewId) {
            activeMap.delete(k);
            removed = true;
          }
        }
      }
      if (!removed && reviewerKey) activeMap.delete(reviewerKey);
    }
  }

  for (let i = 0; i < keys.repos.length; i++) {
    const key = `${keys.repos[i]}:${keys.numbers[i]}`;
    const metric = metricByPr.get(key);
    const activeMap = activeChangesByPr.get(key);
    const changesRequested = Boolean(activeMap && activeMap.size > 0);
    const changesRequestedAt = activeMap && activeMap.size > 0
      ? [...activeMap.values()].map(v => v.at).filter(Boolean).sort().at(-1) ?? null
      : null;
    const formalApproved = Number(metric?.formal_non_author_approved ?? 0) === 1;
    const approvalsCount = Number(metric?.human_approvals_count ?? 0);
    const syncKnown = Boolean(metric || hasReviewEventByPr.has(key));
    const latestEventAt = latestReviewEventAtByPr.get(key) ?? null;
    out.set(key, {
      formal_non_author_approved: formalApproved,
      human_approvals_count: approvalsCount,
      changes_requested: changesRequested,
      changes_requested_at: changesRequestedAt,
      approved_at: iso(metric?.first_approved_at),
      sync_known: syncKnown,
      updated_at: latestEventAt ?? iso(metric?.first_approved_at) ?? iso(metric?.updated_at),
    });
  }
  return out;
}

/** Batch-loads every projection required to derive PR mainlines cleanly without N+1 queries or GitHub calls. */
export async function loadPrMainlineContext(
  store: Store,
  prObjects: Row[],
  derivedPrByKey: Map<string, Record<string, any>>,
  existingMetricByPr?: Map<string, Row>,
): Promise<PrEnrichmentContext> {
  const sql = store.pg.sql;
  const keys = objectKeys(prObjects);
  const repoIds = [...new Set(keys.repos)];
  const metricByPr = existingMetricByPr ? new Map(existingMetricByPr) : new Map<string, Row>();

  // Load any missing pr_lifecycle_metrics rows for the PRs in scope.
  const missingRepos: string[] = [];
  const missingNums: number[] = [];
  for (let i = 0; i < keys.repos.length; i++) {
    const key = `${keys.repos[i]}:${keys.numbers[i]}`;
    if (!metricByPr.has(key)) {
      missingRepos.push(keys.repos[i]!);
      missingNums.push(keys.numbers[i]!);
    }
  }
  const shaPairs: Array<{ repoId: string; sha: string }> = [];
  const evalPairs: Array<{ repoId: string; prNumber: number; sha: string }> = [];
  for (const [key, derived] of derivedPrByKey.entries()) {
    const repoId = String(derived.repository_id || key.slice(0, key.lastIndexOf(':')));
    const num = Number(derived.number);
    const sha = derived.head_sha ? String(derived.head_sha) : '';
    if (repoId && sha) {
      shaPairs.push({ repoId, sha });
      if (Number.isSafeInteger(num) && num >= 1) evalPairs.push({ repoId, prNumber: num, sha });
    }
  }

  const [missingMetrics, requiredByRepo, defaultBranchByRepo, checksByRepoSha, mergeQueueByPr, policyModeByRepo, approvalEvalByPrSha] = await Promise.all([
    missingRepos.length ? sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.is_bot_pr AS metric_is_bot_pr, m.author_login, m.base_ref, m.updated_at,
        m.created_at, m.ready_for_review_at, m.merged_at, m.closed_at, m.is_high_risk, m.high_risk_reasons, m.mergeable_state,
        m.target_is_default_branch, m.formal_non_author_approved, m.human_approvals_count, m.first_approved_at,
        m.reverted_by_pr_number, h.high_risk_sla_hours, r.full_name
      FROM pr_lifecycle_metrics m
      JOIN repositories r ON r.id=m.repository_id
      LEFT JOIN repository_delivery_health h ON h.repository_id=m.repository_id
      JOIN unnest(${missingRepos}::text[], ${missingNums}::integer[]) AS k(r, n)
        ON m.repository_id=k.r AND m.pr_number=k.n` : Promise.resolve([]),
    loadRequiredChecksByRepo(sql, repoIds),
    loadDefaultBranches(sql, repoIds),
    detailedCommitChecks(sql, shaPairs),
    loadMergeQueueStates(sql, keys),
    loadApprovalPolicyModes(sql, repoIds),
    loadApprovalEvaluations(sql, evalPairs),
  ]);

  for (const r of oldRows(missingMetrics)) {
    metricByPr.set(`${r.repository_id}:${r.pr_number}`, r as Row);
  }
  const humanReviewByPr = await loadHumanReviewSnapshots(sql, keys, metricByPr);

  return {
    requiredByRepo,
    defaultBranchByRepo,
    checksByRepoSha,
    mergeQueueByPr,
    policyModeByRepo,
    approvalEvalByPrSha,
    metricByPr,
    humanReviewByPr,
  };
}

function enrichPrRowWithMetrics(derived: Record<string, any>, metric: Row | undefined, nowMs: number): Record<string, any> {
  if (!metric) {
    return {
      author_login: null,
      metric_is_bot_pr: false,
      is_high_risk: false,
      high_risk_stale: false,
      high_risk_sla_hours: null,
      high_risk_reasons: [],
      age_hours: null,
      mergeable_state: 'unknown',
      has_conflict: false,
      target_is_default_branch: true,
      formal_non_author_approved: false,
      reverted_by_pr_number: null,
      ...derived,
    };
  }
  const slaHours = Number(metric.high_risk_sla_hours ?? DEFAULT_HIGH_RISK_SLA_HOURS);
  const readyIso = (typeof metric.ready_for_review_at === 'string' && metric.ready_for_review_at)
    ? metric.ready_for_review_at
    : String(metric.created_at || '');
  const readyMs = Date.parse(readyIso);
  const endMs = String(metric.state) === 'open'
    ? nowMs
    : Date.parse(String(metric.merged_at || metric.closed_at || metric.updated_at || readyIso));
  const ageHours = Number.isFinite(readyMs) && Number.isFinite(endMs)
    ? Number(Math.max(0, (endMs - readyMs) / 3_600_000).toFixed(1))
    : 0;
  const isHighRisk = Number(metric.is_high_risk) === 1;
  const isOpenNonDraft = String(metric.state) === 'open' && Number(metric.is_draft) === 0;
  const mergeableState = String(metric.mergeable_state || 'unknown');
  const hasConflict = isOpenNonDraft && mergeableState === 'dirty';
  const highRiskStale = isOpenNonDraft && isHighRisk && ageHours > slaHours;
  const authorLogin = typeof metric.author_login === 'string' && metric.author_login.trim() ? metric.author_login.trim() : null;
  const metricIsBotPr = Number(metric.metric_is_bot_pr ?? metric.is_bot_pr) === 1;
  return {
    ...derived,
    author_login: authorLogin,
    metric_is_bot_pr: metricIsBotPr,
    is_high_risk: isHighRisk,
    high_risk_stale: highRiskStale,
    high_risk_sla_hours: slaHours,
    high_risk_reasons: safeJsonArray(metric.high_risk_reasons),
    age_hours: ageHours,
    mergeable_state: mergeableState,
    has_conflict: hasConflict,
    target_is_default_branch: Number(metric.target_is_default_branch) === 1,
    formal_non_author_approved: Number(metric.formal_non_author_approved) === 1,
    reverted_by_pr_number: metric.reverted_by_pr_number == null ? null : Number(metric.reverted_by_pr_number),
  };
}

/** Builds a `DeliveryPrMainline` for one PR using batch-loaded context maps. */
export function buildPrMainlineFromContext(
  repoId: string,
  fullName: string,
  prRow: Record<string, any>,
  ctx: PrEnrichmentContext,
  extras: {
    linkedIssues?: Array<{ number: number; title: string | null; url: string | null; linked_by: 'closing_keyword' | 'bot_source_issue' }>;
    linkedBy?: 'closing_keyword' | 'bot_source_issue' | null;
    sharedWithIssues?: number[];
  } = {},
): DeliveryPrMainline {
  const num = Number(prRow.number);
  const key = `${repoId}:${num}`;
  const metric = ctx.metricByPr.get(key);
  const defaultBranch = ctx.defaultBranchByRepo.get(repoId) || 'main';
  const baseBranch = (typeof metric?.base_ref === 'string' && metric.base_ref.trim()) ? metric.base_ref.trim() : defaultBranch;
  const requiredConfig = resolveRequiredChecksForBranch(ctx.requiredByRepo.get(repoId), baseBranch, defaultBranch);
  const headSha = prRow.head_sha ? String(prRow.head_sha).toLowerCase() : '';
  const rawChecks = headSha ? (ctx.checksByRepoSha.get(`${repoId}:${headSha}`) ?? []) : [];
  const gate: GateChecksSummary = classifyCommitChecks(rawChecks, requiredConfig);
  const mergeQueue = ctx.mergeQueueByPr.get(key) ?? null;
  const activePolicyMode = ctx.policyModeByRepo.get(repoId) ?? 'none';
  const approvalEvaluation = headSha ? (ctx.approvalEvalByPrSha.get(`${repoId}:${num}:${headSha}`) ?? null) : null;
  const humanReview: HumanReviewSnapshot = ctx.humanReviewByPr.get(key) ?? {
    formal_non_author_approved: false,
    human_approvals_count: 0,
    changes_requested: false,
    sync_known: false,
    updated_at: null,
  };

  return derivePrMainline({
    repositoryId: repoId,
    fullName,
    prRow,
    gate,
    mergeQueue,
    activePolicyMode,
    approvalEvaluation,
    humanReview,
    linkedIssues: extras.linkedIssues,
    linkedBy: extras.linkedBy ?? null,
    sharedWithIssues: extras.sharedWithIssues ?? [],
    baseBranch,
  });
}

interface IssuePrEdge {
  repoId: string;
  issueNumber: number;
  prNumber: number;
  linkedBy: 'closing_keyword' | 'bot_source_issue';
}

/**
 * Loads all Issue ↔ PR links for the visible repositories strictly following #61:
 * `pull_request_links` (closing keywords) + `bot_pull_requests` (source Issue via `board_issue_tasks`).
 * Never infers from branch names or titles.
 */
async function loadIssuePrEdges(
  sql: Queryable,
  repoIds: string[],
  filter?: { issueNumber?: number; prNumber?: number },
): Promise<IssuePrEdge[]> {
  const unique = [...new Set(repoIds.filter(Boolean))];
  if (!unique.length) return [];

  const seen = new Map<string, IssuePrEdge>();
  const addEdges = (rows: any[], linkedBy: 'closing_keyword' | 'bot_source_issue') => {
    for (const r of rows) {
      const repoId = String(r.repository_id);
      const issueNumber = Number(r.issue_number);
      const prNumber = Number(r.pr_number);
      if (!Number.isSafeInteger(issueNumber) || issueNumber < 1 || !Number.isSafeInteger(prNumber) || prNumber < 1) continue;
      const k = `${repoId}:${issueNumber}:${prNumber}`;
      if (linkedBy === 'closing_keyword' || !seen.has(k)) {
        seen.set(k, { repoId, issueNumber, prNumber, linkedBy });
      }
    }
  };

  if (filter?.prNumber != null && Number.isSafeInteger(filter.prNumber) && filter.prNumber >= 1) {
    const prNum = filter.prNumber;
    const [closingRows, botRows] = await Promise.all([
      sql`SELECT repository_id, issue_number, pr_number FROM pull_request_links
        WHERE repository_id = ANY(${unique}::text[]) AND pr_number = ${prNum}`,
      sql`SELECT DISTINCT p.repository_id, t.object_number AS issue_number, p.number AS pr_number
        FROM bot_pull_requests p
        JOIN board_issue_tasks t ON t.task_id=p.source_task_id AND t.repository_id=p.repository_id AND t.role_kind='development'
        WHERE p.repository_id = ANY(${unique}::text[]) AND p.number = ${prNum}`,
    ]);
    addEdges(closingRows, 'closing_keyword');
    addEdges(botRows, 'bot_source_issue');
    return [...seen.values()];
  }

  if (filter?.issueNumber != null && Number.isSafeInteger(filter.issueNumber) && filter.issueNumber >= 1) {
    const issueNum = filter.issueNumber;
    const [closingDirect, botDirect] = await Promise.all([
      sql`SELECT repository_id, issue_number, pr_number FROM pull_request_links
        WHERE repository_id = ANY(${unique}::text[]) AND issue_number = ${issueNum}`,
      sql`SELECT DISTINCT p.repository_id, t.object_number AS issue_number, p.number AS pr_number
        FROM bot_pull_requests p
        JOIN board_issue_tasks t ON t.task_id=p.source_task_id AND t.repository_id=p.repository_id AND t.role_kind='development'
        WHERE p.repository_id = ANY(${unique}::text[]) AND t.object_number = ${issueNum}`,
    ]);
    addEdges(closingDirect, 'closing_keyword');
    addEdges(botDirect, 'bot_source_issue');
    const linkedPrNums = [...new Set([...seen.values()].map(e => e.prNumber))];
    if (linkedPrNums.length) {
      const [siblingClosing, siblingBot] = await Promise.all([
        sql`SELECT repository_id, issue_number, pr_number FROM pull_request_links
          WHERE repository_id = ANY(${unique}::text[]) AND pr_number = ANY(${linkedPrNums}::bigint[])`,
        sql`SELECT DISTINCT p.repository_id, t.object_number AS issue_number, p.number AS pr_number
          FROM bot_pull_requests p
          JOIN board_issue_tasks t ON t.task_id=p.source_task_id AND t.repository_id=p.repository_id AND t.role_kind='development'
          WHERE p.repository_id = ANY(${unique}::text[]) AND p.number = ANY(${linkedPrNums}::bigint[])`,
      ]);
      addEdges(siblingClosing, 'closing_keyword');
      addEdges(siblingBot, 'bot_source_issue');
    }
    return [...seen.values()];
  }

  const [closingRows, botRows] = await Promise.all([
    sql`SELECT repository_id, issue_number, pr_number FROM pull_request_links WHERE repository_id = ANY(${unique}::text[])`,
    sql`SELECT DISTINCT p.repository_id, t.object_number AS issue_number, p.number AS pr_number
      FROM bot_pull_requests p
      JOIN board_issue_tasks t ON t.task_id=p.source_task_id AND t.repository_id=p.repository_id AND t.role_kind='development'
      WHERE p.repository_id = ANY(${unique}::text[])`,
  ]);
  addEdges(closingRows, 'closing_keyword');
  addEdges(botRows, 'bot_source_issue');
  return [...seen.values()];
}

const VALID_OBJECT_TYPES = new Set(['all', 'issue', 'pr']);
const VALID_ORIGINS = new Set(['all', 'bot', 'human', 'no_pr']);
const VALID_SORTS = new Set(['priority', 'updated', 'waiting', 'number']);
const ACTIVE_QUEUE_STATES = new Set(['queued', 'preparing', 'verifying', 'merging']);

function hasFailedGate(item: DeliveryMainline): boolean {
  if (item.stages[2]?.state === 'failed') return true;
  return item.pull_requests.some(p => !p.merged && p.github_state !== 'closed' && p.stages[2]?.state === 'failed');
}

function isInMergeQueue(item: DeliveryMainline): boolean {
  return item.pull_requests.some(
    p => !p.merged && p.github_state !== 'closed' && p.merge_queue && ACTIVE_QUEUE_STATES.has(p.merge_queue.state),
  );
}

function matchesOrigin(item: DeliveryMainline, origin: string): boolean {
  if (origin === 'all') return true;
  if (origin === 'bot') return item.pr_origin === 'bot' || item.pr_origin === 'mixed';
  if (origin === 'human') return item.pr_origin === 'human' || item.pr_origin === 'mixed';
  if (origin === 'no_pr') return item.pr_origin === 'none';
  return true;
}

function matchesSearchQuery(item: DeliveryMainline, q: string): boolean {
  if (!q) return true;
  const numMatch = /^#?([1-9]\d*)$/.exec(q);
  const lower = q.toLowerCase();
  const handle = lower.startsWith('@') ? lower.slice(1) : lower;
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (item.number === n) return true;
    if (item.pull_requests.some(p => p.number === n)) return true;
    if (item.linked_issues.some(i => i.number === n)) return true;
  }
  if (item.title && item.title.toLowerCase().includes(lower)) return true;
  if (item.pull_requests.some(p => p.title && p.title.toLowerCase().includes(lower))) return true;
  if (handle && item.pull_requests.some(p => p.author_login && p.author_login.toLowerCase().includes(handle))) return true;
  if (item.linked_issues.some(i => i.title && i.title.toLowerCase().includes(lower))) return true;
  return false;
}

/**
 * Unified Delivery Progress list endpoint: `GET /api/board/delivery-progress`.
 *
 * One thing per row: Issues fold all their linked PRs; unlinked PRs stand alone.
 * Bucket counts deduplicate shared multi-Issue PRs; pagination uses a stable deterministic sort order.
 */
export async function listDeliveryProgress(store: Store, user: Actor, url: URL): Promise<Json> {
  const repoId = url.searchParams.get('repository_id')?.trim() || '';
  if (repoId) repository(store, user, repoId);

  const bucketFilter = url.searchParams.get('bucket')?.trim() || 'all';
  if (!VALID_BUCKETS.has(bucketFilter)) fail(400, 'invalid_delivery_bucket');

  const objectTypeFilter = url.searchParams.get('object_type')?.trim() || 'all';
  if (!VALID_OBJECT_TYPES.has(objectTypeFilter)) fail(400, 'invalid_object_type');

  const includeDoneParam = parseBoolParam(url, 'include_done', 'invalid_include_done');
  const includeDone = includeDoneParam || bucketFilter === 'done';
  const onlyBot = parseBoolParam(url, 'only_bot', 'invalid_only_bot');
  const rawOrigin = url.searchParams.get('origin')?.trim() || '';
  const originFilter = rawOrigin || (onlyBot ? 'bot' : 'all');
  if (!VALID_ORIGINS.has(originFilter)) fail(400, 'invalid_origin');
  const highRiskOnly = parseBoolParam(url, 'high_risk', 'invalid_high_risk');
  const conflictedOnly = parseBoolParam(url, 'conflicted', 'invalid_conflicted');
  const gateFailedOnly = parseBoolParam(url, 'gate_failed', 'invalid_gate_failed');
  const inQueueOnly = parseBoolParam(url, 'in_queue', 'invalid_in_queue');
  const sortMode = url.searchParams.get('sort')?.trim() || 'priority';
  if (!VALID_SORTS.has(sortMode)) fail(400, 'invalid_sort');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);

  const limit = Number(url.searchParams.get('limit') || 20);
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    fail(400, 'invalid_pagination');
  }

  const sql = store.pg.sql;
  const nowMs = Date.now();

  // Load both Issues and PRs (including closed/merged so `counts.done` is accurate and closed-Issue PRs always fold cleanly)
  // without filtering by `q` at SQL level so searching a PR number still finds the owning Issue row and vice versa.
  const [issueObjects, prObjectsRaw, metricRows] = await Promise.all([
    boardObjects(store, user, 'issue', { repoId, includeClosed: true, q: '' }),
    boardObjects(store, user, 'pr', { repoId, includeClosed: true, q: '' }),
    sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.is_bot_pr AS metric_is_bot_pr, m.author_login, m.base_ref, m.updated_at,
        m.created_at, m.ready_for_review_at, m.merged_at, m.closed_at, m.is_high_risk, m.high_risk_reasons, m.mergeable_state,
        m.target_is_default_branch, m.formal_non_author_approved, m.human_approvals_count, m.first_approved_at,
        m.reverted_by_pr_number, h.high_risk_sla_hours, r.full_name
      FROM pr_lifecycle_metrics m
      JOIN repositories r ON r.id=m.repository_id
      LEFT JOIN repository_delivery_health h ON h.repository_id=m.repository_id
      WHERE ${pgScope(sql, user, 'm.repository_id')} AND ${repoId ? sql`m.repository_id=${repoId}` : sql`true`}`,
  ]);

  const metricByPr = new Map<string, Row>();
  const prObjects: Row[] = [...prObjectsRaw];
  const seenPrKeys = new Set(prObjects.map(o => `${o.repository_id}:${o.object_number}`));
  for (const m of oldRows(metricRows)) {
    const key = `${m.repository_id}:${m.pr_number}`;
    metricByPr.set(key, m as Row);
    if (!seenPrKeys.has(key)) {
      seenPrKeys.add(key);
      prObjects.push({
        repository_id: m.repository_id,
        object_number: m.pr_number,
        title: m.title,
        github_state: m.state === 'open' ? 'open' : 'closed',
        draft: m.is_draft,
        last_seen: m.updated_at || m.created_at,
        full_name: m.full_name,
      });
    }
  }

  const allRepoIds = [
    ...new Set([
      ...(repoId ? [repoId] : []),
      ...issueObjects.map(o => String(o.repository_id)),
      ...prObjects.map(o => String(o.repository_id)),
    ]),
  ];

  // Load edges first so any PR linked to a loaded Issue (even if PR is closed/merged) has its object included.
  const edges = await loadIssuePrEdges(sql, allRepoIds);
  const prsByIssueKey = new Map<string, Array<{ prNumber: number; linkedBy: 'closing_keyword' | 'bot_source_issue' }>>();
  const issuesByPrKey = new Map<string, Array<{ issueNumber: number; linkedBy: 'closing_keyword' | 'bot_source_issue' }>>();
  for (const e of edges) {
    const ik = `${e.repoId}:${e.issueNumber}`;
    const pk = `${e.repoId}:${e.prNumber}`;
    let pList = prsByIssueKey.get(ik);
    if (!pList) prsByIssueKey.set(ik, pList = []);
    pList.push({ prNumber: e.prNumber, linkedBy: e.linkedBy });
    let iList = issuesByPrKey.get(pk);
    if (!iList) issuesByPrKey.set(pk, iList = []);
    iList.push({ issueNumber: e.issueNumber, linkedBy: e.linkedBy });
  }

  // Ensure any Issue referenced by an open PR (even if closed) is also checked cleanly: if an Issue is not in issueObjects,
  // the PR stays standalone unless the Issue exists in issueObjects.
  const issueKeySet = new Set(issueObjects.map(o => `${o.repository_id}:${o.object_number}`));
  const issueObjByKey = new Map(issueObjects.map(o => [`${o.repository_id}:${o.object_number}`, o]));

  // Synthesize lightweight PR objects for PRs linked to loaded Issues via pull_request_links / bot_pull_requests
  // that have not yet appeared in board_objects or pr_lifecycle_metrics (e.g. right after bot opens a PR).
  for (const e of edges) {
    const ik = `${e.repoId}:${e.issueNumber}`;
    const pk = `${e.repoId}:${e.prNumber}`;
    const iObj = issueObjByKey.get(ik);
    if (!iObj || seenPrKeys.has(pk)) continue;
    seenPrKeys.add(pk);
    prObjects.push({
      repository_id: e.repoId,
      object_number: e.prNumber,
      title: null,
      github_state: 'open',
      draft: 0,
      last_seen: String(iObj.last_seen || ''),
      full_name: String(iObj.full_name || ''),
    });
  }

  // Derive PR rows and Issue rows using the existing projection loaders (1 statement per table!).
  const [issueMaps, prMaps] = await Promise.all([
    loadContextMaps(store, issueObjects),
    loadPrContextMaps(store, prObjects),
  ]);

  const derivedPrByKey = new Map<string, Record<string, any>>();
  for (const obj of prObjects) {
    const key = `${obj.repository_id}:${obj.object_number}`;
    const raw = derivePrRow(
      obj,
      prMaps.latestReview.get(key),
      prMaps.latestDev.get(key),
      prMaps.botPrMap.get(key) ?? null,
      prMaps.checksByPr.get(key) ?? null,
      prMaps.latestReviewDispatch.get(key),
      prMaps.latestIntakeDispatch.get(key),
      prMaps.lifecycleByPr.get(key) ?? null,
    ) as Record<string, any>;
    derivedPrByKey.set(key, enrichPrRowWithMetrics(raw, metricByPr.get(key), nowMs));
  }

  const prMainlineCtx = await loadPrMainlineContext(store, prObjects, derivedPrByKey, metricByPr);

  const prMainlineByKey = new Map<string, DeliveryPrMainline>();
  for (const obj of prObjects) {
    const rId = String(obj.repository_id);
    const fullName = String(obj.full_name || '');
    const key = `${rId}:${obj.object_number}`;
    const prRow = derivedPrByKey.get(key)!;
    const edgeIssues = issuesByPrKey.get(key) ?? [];
    const linkedIssues = edgeIssues.map(e => {
      const iObj = issueObjByKey.get(`${rId}:${e.issueNumber}`);
      return {
        number: e.issueNumber,
        title: iObj?.title ? String(iObj.title) : null,
        url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${e.issueNumber}` : null,
        linked_by: e.linkedBy,
      };
    });
    prMainlineByKey.set(key, buildPrMainlineFromContext(rId, fullName, prRow, prMainlineCtx, { linkedIssues }));
  }

  // Assemble one-thing-per-row unified items:
  // 1) Each Issue in issueObjects absorbs all its linked PRs (sharing one row).
  // 2) Each PR not absorbed by any Issue in issueObjects stands alone.
  const absorbedPrKeys = new Set<string>();
  const allItems: DeliveryMainline[] = [];

  for (const obj of issueObjects) {
    const rId = String(obj.repository_id);
    const fullName = String(obj.full_name || '');
    const num = Number(obj.object_number);
    const key = `${rId}:${num}`;
    const issueRow = deriveIssueWithMaps(obj, issueMaps) as Record<string, any>;

    const edgePrs = prsByIssueKey.get(key) ?? [];
    const linkedPrs: DeliveryPrMainline[] = [];
    for (const edge of edgePrs) {
      const pk = `${rId}:${edge.prNumber}`;
      const basePr = prMainlineByKey.get(pk);
      if (!basePr) continue;
      absorbedPrKeys.add(pk);
      const otherIssues = (issuesByPrKey.get(pk) ?? [])
        .map(x => x.issueNumber)
        .filter(n => n !== num && issueKeySet.has(`${rId}:${n}`));
      linkedPrs.push({
        ...basePr,
        linked_by: edge.linkedBy,
        shared_with_issues: otherIssues,
      });
    }
    linkedPrs.sort((a, b) => {
      const aOpen = !a.merged && a.github_state !== 'closed' ? 0 : 1;
      const bOpen = !b.merged && b.github_state !== 'closed' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.number - a.number;
    });

    allItems.push(deriveIssueMainline({
      repositoryId: rId,
      fullName,
      issueRow,
      linkedPrs,
      ...getIssueDeliveryContext(issueRow),
    }));
  }

  for (const obj of prObjects) {
    const rId = String(obj.repository_id);
    const fullName = String(obj.full_name || '');
    const key = `${rId}:${obj.object_number}`;
    if (absorbedPrKeys.has(key)) continue;
    const pr = prMainlineByKey.get(key)!;
    const linkedIssues = (issuesByPrKey.get(key) ?? []).map(e => ({
      number: e.issueNumber,
      title: null,
      url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${e.issueNumber}` : null,
      linked_by: e.linkedBy,
    }));
    allItems.push(standalonePrAsMainline(rId, fullName, pr, linkedIssues));
  }

  // Apply search + secondary filters, and compute cross-facet deduplicated counts so every quick-filter badge is accurate.
  const searched = q ? allItems.filter(item => matchesSearchQuery(item, q)) : allItems;
  const matchesFocus = (item: DeliveryMainline) => {
    if (highRiskOnly && !item.high_risk_stale) return false;
    if (conflictedOnly && !item.has_conflict) return false;
    if (gateFailedOnly && !hasFailedGate(item)) return false;
    if (inQueueOnly && !isInMergeQueue(item)) return false;
    return true;
  };
  const matchesBucketVisibility = (item: DeliveryMainline) => (
    bucketFilter === 'all' ? (includeDone || item.bucket !== 'done') : item.bucket === bucketFilter
  );
  const matchesType = (item: DeliveryMainline) => objectTypeFilter === 'all' || item.object_type === objectTypeFilter;
  const matchesOriginWithLegacy = (item: DeliveryMainline) => (
    matchesOrigin(item, originFilter) && (!onlyBot || matchesOrigin(item, 'bot'))
  );

  const scoped = searched.filter(item => matchesType(item) && matchesOriginWithLegacy(item) && matchesFocus(item));

  // Deduplicated counts by canonical `count_key` so one PR linked to multiple Issues is never double-counted in top pills.
  const dedupCount = (items: DeliveryMainline[], predicate: (item: DeliveryMainline) => boolean = () => true) => {
    const keys = new Set<string>();
    for (const item of items) {
      if (predicate(item)) keys.add(item.count_key);
    }
    return keys.size;
  };

  const seenKeysByBucket: Record<DeliveryBucket, Set<string>> = {
    needs_human: new Set(),
    bot_working: new Set(),
    waiting_ci_or_queue: new Set(),
    done: new Set(),
  };
  const activeDedupKeys = new Set<string>();
  const allDedupKeys = new Set<string>();
  for (const item of scoped) {
    seenKeysByBucket[item.bucket].add(item.count_key);
    allDedupKeys.add(item.count_key);
    if (item.bucket !== 'done') activeDedupKeys.add(item.count_key);
  }

  const visibleInBucket = searched.filter(matchesBucketVisibility);
  const forTypeFacet = visibleInBucket.filter(item => matchesOriginWithLegacy(item) && matchesFocus(item));
  const forOriginFacet = visibleInBucket.filter(item => matchesType(item) && matchesFocus(item));
  const forFocusFacet = visibleInBucket.filter(item => matchesType(item) && matchesOriginWithLegacy(item));

  const originBotCount = dedupCount(forOriginFacet, item => matchesOrigin(item, 'bot'));
  const counts = {
    all: includeDone ? allDedupKeys.size : activeDedupKeys.size,
    needs_human: seenKeysByBucket.needs_human.size,
    bot_working: seenKeysByBucket.bot_working.size,
    waiting_ci_or_queue: seenKeysByBucket.waiting_ci_or_queue.size,
    done: seenKeysByBucket.done.size,
    high_risk_stale: dedupCount(forFocusFacet, item => item.high_risk_stale),
    conflicted: dedupCount(forFocusFacet, item => item.has_conflict),
    gate_failed: dedupCount(forFocusFacet, hasFailedGate),
    in_queue: dedupCount(forFocusFacet, isInMergeQueue),
    only_bot: originBotCount,
    type_all: dedupCount(forTypeFacet),
    type_issue: dedupCount(forTypeFacet, item => item.object_type === 'issue'),
    type_pr: dedupCount(forTypeFacet, item => item.object_type === 'pr'),
    origin_all: dedupCount(forOriginFacet),
    origin_bot: originBotCount,
    origin_human: dedupCount(forOriginFacet, item => matchesOrigin(item, 'human')),
    origin_no_pr: dedupCount(forOriginFacet, item => matchesOrigin(item, 'no_pr')),
  };

  const filtered = scoped.filter(matchesBucketVisibility);

  // Deterministic non-overlapping pagination sort across all supported sort modes.
  filtered.sort((a, b) => {
    if (sortMode === 'updated') {
      const lc = String(b.last_activity || '').localeCompare(String(a.last_activity || ''));
      if (lc !== 0) return lc;
    } else if (sortMode === 'waiting') {
      const wa = a.waiting_since;
      const wb = b.waiting_since;
      if (wa && wb && wa !== wb) return wa.localeCompare(wb);
      if (wa && !wb) return -1;
      if (!wa && wb) return 1;
      const pa = DELIVERY_BUCKET_PRIORITY[a.bucket];
      const pb = DELIVERY_BUCKET_PRIORITY[b.bucket];
      if (pa !== pb) return pa - pb;
    } else if (sortMode === 'number') {
      if (a.number !== b.number) return b.number - a.number;
    } else {
      const pa = DELIVERY_BUCKET_PRIORITY[a.bucket];
      const pb = DELIVERY_BUCKET_PRIORITY[b.bucket];
      if (pa !== pb) return pa - pb;
      if (a.bucket === 'done' && b.bucket === 'done') {
        const lc = String(b.last_activity || '').localeCompare(String(a.last_activity || ''));
        if (lc !== 0) return lc;
      } else {
        const wa = a.waiting_since;
        const wb = b.waiting_since;
        if (wa && wb && wa !== wb) return wa.localeCompare(wb);
        if (wa && !wb) return -1;
        if (!wa && wb) return 1;
      }
    }
    const rc = a.repository_id.localeCompare(b.repository_id);
    if (rc !== 0) return rc;
    if (a.object_type !== b.object_type) return a.object_type.localeCompare(b.object_type);
    return b.number - a.number;
  });

  const page = filtered.slice(offset, offset + limit);

  // Include repository required-checks status hint when scoped to a single repository.
  let requiredChecksConfigured: boolean | null = null;
  let requiredChecksSource: string | null = null;
  if (repoId) {
    const [reqMap, branchMap] = await Promise.all([
      loadRequiredChecksByRepo(sql, [repoId]),
      loadDefaultBranches(sql, [repoId]),
    ]);
    const defBranch = branchMap.get(repoId) || 'main';
    const resolved = resolveRequiredChecksForBranch(reqMap.get(repoId), defBranch, defBranch);
    requiredChecksConfigured = resolved.configured;
    requiredChecksSource = resolved.source;
  }

  return {
    items: page as unknown as Json[],
    counts,
    total: filtered.length,
    has_more: offset + page.length < filtered.length,
    limit,
    offset,
    sort: sortMode,
    required_checks_configured: requiredChecksConfigured,
    required_checks_source: requiredChecksSource,
    sampled_at: new Date().toISOString(),
  };
}

async function loadSingleDeliveryObject(
  store: Store,
  repoId: string,
  type: 'issue' | 'pr',
  objectNumber: number,
  options: { completingReview?: CompletingReviewOverride | null } = {},
): Promise<{ item: DeliveryMainline; linkedPrs: DeliveryPrMainline[]; botPr: any } | null> {
  if (!repoId || !Number.isSafeInteger(objectNumber) || objectNumber < 1) return null;
  const sql = store.pg.sql;
  const nowMs = Date.now();
  let obj = await boardObject(store, type, repoId, objectNumber);

  // Backfilled PRs or newly opened bot PRs may exist in pr_lifecycle_metrics / bot_pull_requests without a board_objects row.
  if (!obj && type === 'pr') {
    const [m] = oldRows(await sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.updated_at, m.created_at, r.full_name
      FROM pr_lifecycle_metrics m JOIN repositories r ON r.id=m.repository_id
      WHERE m.repository_id=${repoId} AND m.pr_number=${objectNumber}`);
    if (m) {
      obj = {
        repository_id: m.repository_id,
        object_number: m.pr_number,
        title: m.title,
        github_state: m.state === 'open' ? 'open' : 'closed',
        draft: m.is_draft,
        last_seen: m.updated_at || m.created_at,
        full_name: m.full_name,
      };
    } else {
      const [bp] = oldRows(await sql`SELECT p.repository_id, p.number, r.full_name, t.updated_at
        FROM bot_pull_requests p
        JOIN repositories r ON r.id=p.repository_id
        LEFT JOIN tasks t ON t.id=p.source_task_id
        WHERE p.repository_id=${repoId} AND p.number=${objectNumber} LIMIT 1`);
      if (bp) {
        obj = {
          repository_id: bp.repository_id,
          object_number: bp.number,
          title: null,
          github_state: 'open',
          draft: 0,
          last_seen: bp.updated_at || new Date().toISOString(),
          full_name: bp.full_name,
        };
      }
    }
  }
  if (!obj) return null;

  const fullName = String(obj.full_name || '');
  const edges = await loadIssuePrEdges(
    sql,
    [repoId],
    type === 'pr' ? { prNumber: objectNumber } : { issueNumber: objectNumber },
  );

  if (type === 'pr') {
    const prMaps = await loadPrContextMaps(store, [obj]);
    const key = `${repoId}:${objectNumber}`;
    const rawPr = derivePrRow(
      obj,
      prMaps.latestReview.get(key),
      prMaps.latestDev.get(key),
      prMaps.botPrMap.get(key) ?? null,
      prMaps.checksByPr.get(key) ?? null,
      prMaps.latestReviewDispatch.get(key),
      prMaps.latestIntakeDispatch.get(key),
      prMaps.lifecycleByPr.get(key) ?? null,
    ) as Record<string, any>;
    const derivedMap = new Map<string, Record<string, any>>([[key, rawPr]]);
    const ctx = await loadPrMainlineContext(store, [obj], derivedMap);
    const enrichedBase = enrichPrRowWithMetrics(rawPr, ctx.metricByPr.get(key), nowMs);
    const completing = options.completingReview;
    const enriched = completing && (!enrichedBase.review || String(enrichedBase.review.task_id) === completing.taskId)
      ? (() => {
          const headSha = enrichedBase.head_sha ? String(enrichedBase.head_sha) : null;
          const reviewedSha = completing.reviewedSha ?? headSha ?? enrichedBase.review?.head_sha ?? null;
          const stale = Boolean(reviewedSha && headSha && reviewedSha !== headSha);
          return {
            ...enrichedBase,
            status: enrichedBase.status === 'reviewing'
              ? (completing.humanAction ? 'needs_attention' : 'reviewed')
              : enrichedBase.status,
            review: {
              ...(enrichedBase.review ?? {}),
              task_id: completing.taskId,
              status: 'succeeded',
              head_sha: reviewedSha,
              current_head_sha: headSha,
              stale,
              stale_reason: stale ? 'head_moved' : null,
              conclusion: completing.conclusion ?? enrichedBase.review?.conclusion ?? null,
              recommendation: completing.recommendation ?? enrichedBase.review?.recommendation ?? null,
              human_action: completing.humanAction ?? enrichedBase.review?.human_action ?? null,
              findings_count: completing.findingsCount,
              actionable_findings_count: completing.actionableFindingsCount,
              updated_at: new Date(nowMs).toISOString(),
            },
          };
        })()
      : enrichedBase;
    derivedMap.set(key, enriched);

    const linkedIssueNums = edges.filter(e => e.prNumber === objectNumber);
    const issueTitles = linkedIssueNums.length
      ? new Map((await sql`SELECT object_number, title FROM board_objects WHERE repository_id=${repoId} AND object_type='issue' AND object_number=ANY(${linkedIssueNums.map(e => e.issueNumber)}::bigint[])`).map(r => [Number(r.object_number), r.title ? String(r.title) : null]))
      : new Map<number, string | null>();
    const linkedIssues = linkedIssueNums.map(e => ({
      number: e.issueNumber,
      title: issueTitles.get(e.issueNumber) ?? null,
      url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${e.issueNumber}` : null,
      linked_by: e.linkedBy,
    }));

    const prMainline = buildPrMainlineFromContext(repoId, fullName, enriched, ctx, { linkedIssues });
    const item = standalonePrAsMainline(repoId, fullName, prMainline, linkedIssues);
    return { item, linkedPrs: [prMainline], botPr: prMaps.botPrMap.get(key) ?? null };
  }

  // Issue detail: load Issue context + all linked PR objects & their full mainlines
  const issueMaps = await loadContextMaps(store, [obj]);
  const issueRow = deriveIssueWithMaps(obj, issueMaps) as Record<string, any>;

  const issueEdges = edges.filter(e => e.issueNumber === objectNumber);
  const prNums = [...new Set(issueEdges.map(e => e.prNumber))];
  const linkedPrObjects: Row[] = [];
  if (prNums.length) {
    const [boPrs, metricPrs] = await Promise.all([
      sql`SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
        FROM board_objects o JOIN repositories r ON r.id=o.repository_id
        WHERE o.repository_id=${repoId} AND o.object_type='pr' AND o.object_number=ANY(${prNums}::bigint[])`,
      sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.updated_at, m.created_at, r.full_name
        FROM pr_lifecycle_metrics m JOIN repositories r ON r.id=m.repository_id
        WHERE m.repository_id=${repoId} AND m.pr_number=ANY(${prNums}::integer[])`,
    ]);
    const seen = new Set<number>();
    for (const r of oldRows(boPrs)) { seen.add(Number(r.object_number)); linkedPrObjects.push(r as Row); }
    for (const m of oldRows(metricPrs)) {
      const n = Number(m.pr_number);
      if (seen.has(n)) continue;
      seen.add(n);
      linkedPrObjects.push({
        repository_id: m.repository_id,
        object_number: n,
        title: m.title,
        github_state: m.state === 'open' ? 'open' : 'closed',
        draft: m.is_draft,
        last_seen: m.updated_at || m.created_at,
        full_name: m.full_name,
      });
    }
    // Fall back to pull_request_links / bot_pull_requests stub if neither board_objects nor pr_lifecycle_metrics has the PR yet.
    for (const n of prNums) {
      if (seen.has(n)) continue;
      linkedPrObjects.push({
        repository_id: repoId,
        object_number: n,
        title: null,
        github_state: 'open',
        draft: 0,
        last_seen: String(obj.last_seen || ''),
        full_name: fullName,
      });
    }
  }

  let linkedPrs: DeliveryPrMainline[] = [];
  if (linkedPrObjects.length) {
    const prMaps = await loadPrContextMaps(store, linkedPrObjects);
    const derivedMap = new Map<string, Record<string, any>>();
    for (const pObj of linkedPrObjects) {
      const pk = `${repoId}:${pObj.object_number}`;
      derivedMap.set(pk, derivePrRow(
        pObj,
        prMaps.latestReview.get(pk),
        prMaps.latestDev.get(pk),
        prMaps.botPrMap.get(pk) ?? null,
        prMaps.checksByPr.get(pk) ?? null,
        prMaps.latestReviewDispatch.get(pk),
        prMaps.latestIntakeDispatch.get(pk),
        prMaps.lifecycleByPr.get(pk) ?? null,
      ) as Record<string, any>);
    }
    const ctx = await loadPrMainlineContext(store, linkedPrObjects, derivedMap);
    linkedPrs = linkedPrObjects.map(pObj => {
      const pNum = Number(pObj.object_number);
      const pk = `${repoId}:${pNum}`;
      const enriched = enrichPrRowWithMetrics(derivedMap.get(pk)!, ctx.metricByPr.get(pk), nowMs);
      const edge = issueEdges.find(e => e.prNumber === pNum);
      const sharedWith = edges.filter(e => e.prNumber === pNum && e.issueNumber !== objectNumber).map(e => e.issueNumber);
      const linkedIssuesForPr = [
        {
          number: objectNumber,
          title: issueRow.title ? String(issueRow.title) : null,
          url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${objectNumber}` : null,
          linked_by: edge?.linkedBy ?? ('closing_keyword' as const),
        },
        ...sharedWith.map(n => ({
          number: n,
          title: null,
          url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${n}` : null,
          linked_by: edges.find(e => e.prNumber === pNum && e.issueNumber === n)?.linkedBy ?? ('closing_keyword' as const),
        })),
      ];
      return buildPrMainlineFromContext(repoId, fullName, enriched, ctx, {
        linkedIssues: linkedIssuesForPr,
        linkedBy: edge?.linkedBy ?? null,
        sharedWithIssues: sharedWith,
      });
    });
    linkedPrs.sort((a, b) => {
      const aOpen = !a.merged && a.github_state !== 'closed' ? 0 : 1;
      const bOpen = !b.merged && b.github_state !== 'closed' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.number - a.number;
    });
  }

  const item = deriveIssueMainline({
    repositoryId: repoId,
    fullName,
    issueRow,
    linkedPrs,
    ...getIssueDeliveryContext(issueRow),
  });

  return { item, linkedPrs, botPr: null };
}

/**
 * Loads the canonical `DeliveryMainline` for a single Issue or PR without loading task/dispatch history.
 * Shared by Task Detail (`GET /api/tasks/:id`), Personal AI Decisions (`work=decisions`), and GitHub progress
 * cards so every surface renders the exact same 5-stage state as Delivery Progress without duplicating logic.
 */
export async function loadDeliveryMainlineForObject(
  store: Store,
  repoId: string,
  type: 'issue' | 'pr',
  objectNumber: number,
  options: { completingReview?: CompletingReviewOverride | null } = {},
): Promise<DeliveryMainline | null> {
  const loaded = await loadSingleDeliveryObject(store, repoId, type, objectNumber, options);
  return loaded?.item ?? null;
}

/**
 * Fixed mainline detail endpoint: `GET /api/board/delivery-progress/:repo/:type/:number`.
 * Returns the full `DeliveryMainline` plus process rounds grouped by the 5 stages.
 */
export async function deliveryProgressDetail(
  store: Store,
  user: Actor,
  repoId: string,
  type: 'issue' | 'pr',
  objectNumber: number,
): Promise<Json> {
  if (!Number.isSafeInteger(objectNumber) || objectNumber < 1) fail(400, 'invalid_object_number');
  repository(store, user, repoId);

  const sql = store.pg.sql;
  const loaded = await loadSingleDeliveryObject(store, repoId, type, objectNumber);
  if (!loaded) return fail(404, type === 'issue' ? 'board_issue_not_found' : 'board_pr_not_found');

  const { item, linkedPrs, botPr } = loaded;

  if (type === 'pr') {
    const history = await boardDetailHistory(store, 'pr', repoId, objectNumber) as Record<string, any>;

    // Include bot PR's source task and fallback root Issue thread summary (matching boardPrDetail).
    if (botPr?.source_task_id) {
      const [srcTask] = oldRows(await sql`SELECT id, repository_id, kind, status, summary, head_sha, error_code, object_number, created_at, updated_at
        FROM tasks WHERE id=${botPr.source_task_id}`);
      if (srcTask && String(srcTask.repository_id) === repoId && !history.tasks.some((t: any) => t.id === String(srcTask.id))) {
        history.tasks.push({
          id: String(srcTask.id),
          kind: String(srcTask.kind),
          role_kind: 'development',
          status: String(srcTask.status),
          summary: srcTask.summary ? String(srcTask.summary) : null,
          head_sha: srcTask.head_sha ? String(srcTask.head_sha) : null,
          object_number: srcTask.object_number == null ? null : Number(srcTask.object_number),
          error_code: srcTask.error_code ? String(srcTask.error_code) : null,
          created_at: String(srcTask.created_at),
          updated_at: String(srcTask.updated_at || srcTask.created_at),
        });
        history.tasks.sort((a: any, b: any) => String(b.updated_at).localeCompare(String(a.updated_at)));
        history.tasks_total = Number(history.tasks_total || 0) + 1;
      }
    }
    if (!history.thread_summary && botPr?.source_issue_number) {
      history.thread_summary = (await readDispatchThread(store, `${repoId}:issue:${botPr.source_issue_number}`, repoId)).summary;
    }

    return {
      item: item as unknown as Json,
      stage_history: groupHistoryByStage(history.tasks || [], history.dispatch_events || []) as unknown as Json[],
      ...history,
    };
  }

  // Merge Issue history + linked PR tasks/events so process rounds by stage cover the full Issue -> PR -> Review chain.
  const [issueHistory, ...prHistories] = await Promise.all([
    boardDetailHistory(store, 'issue', repoId, objectNumber) as Promise<Record<string, any>>,
    ...linkedPrs.slice(0, 5).map(p => boardDetailHistory(store, 'pr', repoId, p.number) as Promise<Record<string, any>>),
  ]);
  const mergedTasks = [...(issueHistory.tasks || [])];
  const seenTaskIds = new Set(mergedTasks.map((t: any) => String(t.id)));
  const mergedEvents = [...(issueHistory.dispatch_events || [])];
  const seenEventIds = new Set(mergedEvents.map((e: any) => String(e.id)));
  for (const ph of prHistories) {
    for (const t of ph.tasks || []) {
      if (!seenTaskIds.has(String(t.id))) { seenTaskIds.add(String(t.id)); mergedTasks.push(t); }
    }
    for (const e of ph.dispatch_events || []) {
      if (!seenEventIds.has(String(e.id))) { seenEventIds.add(String(e.id)); mergedEvents.push(e); }
    }
  }
  mergedTasks.sort((a: any, b: any) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  mergedEvents.sort((a: any, b: any) => String(b.decided_at || b.created_at).localeCompare(String(a.decided_at || a.created_at)));

  return {
    item: item as unknown as Json,
    stage_history: groupHistoryByStage(mergedTasks, mergedEvents) as unknown as Json[],
    tasks: mergedTasks.slice(0, 40),
    tasks_total: Math.max(mergedTasks.length, Number(issueHistory.tasks_total || 0)),
    tasks_truncated: mergedTasks.length > 40 || Boolean(issueHistory.tasks_truncated),
    dispatch_events: mergedEvents.slice(0, 40),
    dispatch_events_total: Math.max(mergedEvents.length, Number(issueHistory.dispatch_events_total || 0)),
    dispatch_events_truncated: mergedEvents.length > 40 || Boolean(issueHistory.dispatch_events_truncated),
    thread_summary: issueHistory.thread_summary ?? null,
  };
}

/**
 * Pure additive helper for `/api/board/prs` and `/api/board/prs/:repo/:number`:
 * attaches the canonical `mainline` projection to every derived PR row while keeping all legacy fields unchanged.
 */
export async function attachMainlineToPrRows(
  store: Store,
  prRows: Record<string, any>[],
  existingMetricByPr?: Map<string, Row>,
): Promise<void> {
  if (!prRows.length) return;
  const sql = store.pg.sql;
  const nowMs = Date.now();
  const prObjects: Row[] = prRows.map(r => ({ repository_id: r.repository_id, object_number: r.number }));
  const byKey = new Map<string, Record<string, any>>();
  for (const row of prRows) byKey.set(`${row.repository_id}:${row.number}`, row);
  const repoIds = [...new Set(prRows.map(r => String(r.repository_id)))];
  const [ctx, edges] = await Promise.all([
    loadPrMainlineContext(store, prObjects, byKey, existingMetricByPr),
    loadIssuePrEdges(sql, repoIds),
  ]);
  const prKeySet = new Set(byKey.keys());
  const issuesByPr = new Map<string, IssuePrEdge[]>();
  const issuePairs = new Map<string, { repoId: string; issueNumber: number }>();
  for (const e of edges) {
    const pk = `${e.repoId}:${e.prNumber}`;
    if (!prKeySet.has(pk)) continue;
    let list = issuesByPr.get(pk);
    if (!list) issuesByPr.set(pk, list = []);
    list.push(e);
    issuePairs.set(`${e.repoId}:${e.issueNumber}`, { repoId: e.repoId, issueNumber: e.issueNumber });
  }
  const issueTitleByKey = new Map<string, string | null>();
  if (issuePairs.size) {
    const pairs = [...issuePairs.values()];
    const titleRows = await sql`SELECT o.repository_id, o.object_number, o.title
      FROM board_objects o
      JOIN unnest(${pairs.map(p => p.repoId)}::text[], ${pairs.map(p => p.issueNumber)}::bigint[]) AS k(r, n)
        ON o.repository_id=k.r AND o.object_number=k.n
      WHERE o.object_type='issue'`;
    for (const r of titleRows) {
      issueTitleByKey.set(`${r.repository_id}:${r.object_number}`, r.title ? String(r.title) : null);
    }
  }
  for (const row of prRows) {
    const repoId = String(row.repository_id);
    const fullName = String(row.full_name || '');
    const key = `${repoId}:${row.number}`;
    const enrichedRow = row.mergeable_state === undefined
      ? enrichPrRowWithMetrics(row, ctx.metricByPr.get(key), nowMs)
      : row;
    const linkedIssues = (issuesByPr.get(key) ?? []).map(e => ({
      number: e.issueNumber,
      title: issueTitleByKey.get(`${repoId}:${e.issueNumber}`) ?? null,
      url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${e.issueNumber}` : null,
      linked_by: e.linkedBy,
    }));
    const prMainline = buildPrMainlineFromContext(repoId, fullName, enrichedRow, ctx, { linkedIssues });
    row.mainline = standalonePrAsMainline(repoId, fullName, prMainline, linkedIssues) as unknown as Json;
  }
}

/**
 * Pure additive helper for `/api/board/issues` and `/api/board/issues/:repo/:number`:
 * attaches the canonical `mainline` projection to every derived Issue row while keeping all legacy fields unchanged.
 */
export async function attachMainlineToIssueRows(
  store: Store,
  issueRows: Record<string, any>[],
): Promise<void> {
  if (!issueRows.length) return;
  const sql = store.pg.sql;
  const repoIds = [...new Set(issueRows.map(r => String(r.repository_id)))];
  const edges = await loadIssuePrEdges(sql, repoIds);
  const issueKeySet = new Set(issueRows.map(r => `${r.repository_id}:${r.number}`));
  const prTargets = new Map<string, { repoId: string; prNumber: number }>();
  const prsByIssue = new Map<string, Array<{ prNumber: number; linkedBy: 'closing_keyword' | 'bot_source_issue' }>>();
  for (const e of edges) {
    const ik = `${e.repoId}:${e.issueNumber}`;
    if (!issueKeySet.has(ik)) continue;
    let list = prsByIssue.get(ik);
    if (!list) prsByIssue.set(ik, list = []);
    list.push({ prNumber: e.prNumber, linkedBy: e.linkedBy });
    prTargets.set(`${e.repoId}:${e.prNumber}`, { repoId: e.repoId, prNumber: e.prNumber });
  }

  const prMainlineByKey = new Map<string, DeliveryPrMainline>();
  if (prTargets.size) {
    const list = [...prTargets.values()];
    const [boPrs, metricPrs] = await Promise.all([
      sql`SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
        FROM board_objects o JOIN repositories r ON r.id=o.repository_id
        JOIN unnest(${list.map(p => p.repoId)}::text[], ${list.map(p => p.prNumber)}::bigint[]) AS k(r, n)
          ON o.repository_id=k.r AND o.object_number=k.n
        WHERE o.object_type='pr'`,
      sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.is_bot_pr AS metric_is_bot_pr, m.author_login, m.base_ref, m.updated_at,
          m.created_at, m.ready_for_review_at, m.merged_at, m.closed_at, m.is_high_risk, m.high_risk_reasons, m.mergeable_state,
          m.target_is_default_branch, m.formal_non_author_approved, m.human_approvals_count, m.first_approved_at,
          m.reverted_by_pr_number, h.high_risk_sla_hours, r.full_name
        FROM pr_lifecycle_metrics m JOIN repositories r ON r.id=m.repository_id
        LEFT JOIN repository_delivery_health h ON h.repository_id=m.repository_id
        JOIN unnest(${list.map(p => p.repoId)}::text[], ${list.map(p => p.prNumber)}::integer[]) AS k(r, n)
          ON m.repository_id=k.r AND m.pr_number=k.n`,
    ]);
    const prObjs: Row[] = [];
    const seen = new Set<string>();
    const metricByPr = new Map<string, Row>();
    for (const r of oldRows(boPrs)) {
      const k = `${r.repository_id}:${r.object_number}`;
      seen.add(k);
      prObjs.push(r as Row);
    }
    for (const m of oldRows(metricPrs)) {
      const k = `${m.repository_id}:${m.pr_number}`;
      metricByPr.set(k, m as Row);
      if (seen.has(k)) continue;
      seen.add(k);
      prObjs.push({
        repository_id: m.repository_id,
        object_number: m.pr_number,
        title: m.title,
        github_state: m.state === 'open' ? 'open' : 'closed',
        draft: m.is_draft,
        last_seen: m.updated_at || m.created_at,
        full_name: m.full_name,
      });
    }
    const fullNameByRepo = new Map(issueRows.map(r => [String(r.repository_id), String(r.full_name || '')]));
    for (const target of list) {
      const k = `${target.repoId}:${target.prNumber}`;
      if (seen.has(k)) continue;
      seen.add(k);
      prObjs.push({
        repository_id: target.repoId,
        object_number: target.prNumber,
        title: null,
        github_state: 'open',
        draft: 0,
        last_seen: '',
        full_name: fullNameByRepo.get(target.repoId) || '',
      });
    }
    if (prObjs.length) {
      const nowMs = Date.now();
      const prMaps = await loadPrContextMaps(store, prObjs);
      const derivedMap = new Map<string, Record<string, any>>();
      for (const pObj of prObjs) {
        const pk = `${pObj.repository_id}:${pObj.object_number}`;
        const raw = derivePrRow(
          pObj,
          prMaps.latestReview.get(pk),
          prMaps.latestDev.get(pk),
          prMaps.botPrMap.get(pk) ?? null,
          prMaps.checksByPr.get(pk) ?? null,
          prMaps.latestReviewDispatch.get(pk),
          prMaps.latestIntakeDispatch.get(pk),
          prMaps.lifecycleByPr.get(pk) ?? null,
        ) as Record<string, any>;
        derivedMap.set(pk, enrichPrRowWithMetrics(raw, metricByPr.get(pk), nowMs));
      }
      const ctx = await loadPrMainlineContext(store, prObjs, derivedMap, metricByPr);
      const issueTitleByKey = new Map(issueRows.map(r => [`${r.repository_id}:${r.number}`, r.title ? String(r.title) : null]));
      const issuesByPrKey = new Map<string, Array<{ issueNumber: number; linkedBy: 'closing_keyword' | 'bot_source_issue' }>>();
      for (const e of edges) {
        const pk = `${e.repoId}:${e.prNumber}`;
        let list = issuesByPrKey.get(pk);
        if (!list) issuesByPrKey.set(pk, list = []);
        list.push({ issueNumber: e.issueNumber, linkedBy: e.linkedBy });
      }
      for (const pObj of prObjs) {
        const rId = String(pObj.repository_id);
        const fn = String(pObj.full_name || '');
        const pk = `${rId}:${pObj.object_number}`;
        const linkedIssues = (issuesByPrKey.get(pk) ?? []).map(e => ({
          number: e.issueNumber,
          title: issueTitleByKey.get(`${rId}:${e.issueNumber}`) ?? null,
          url: /^[\w.-]+\/[\w.-]+$/.test(fn) ? `https://github.com/${fn}/issues/${e.issueNumber}` : null,
          linked_by: e.linkedBy,
        }));
        prMainlineByKey.set(pk, buildPrMainlineFromContext(rId, fn, derivedMap.get(pk)!, ctx, { linkedIssues }));
      }
    }
  }

  for (const row of issueRows) {
    const repoId = String(row.repository_id);
    const fullName = String(row.full_name || '');
    const key = `${repoId}:${row.number}`;
    const linkedPrs: DeliveryPrMainline[] = [];
    for (const e of prsByIssue.get(key) ?? []) {
      const base = prMainlineByKey.get(`${repoId}:${e.prNumber}`);
      if (base) linkedPrs.push({ ...base, linked_by: e.linkedBy });
    }
    linkedPrs.sort((a, b) => {
      const aOpen = !a.merged && a.github_state !== 'closed' ? 0 : 1;
      const bOpen = !b.merged && b.github_state !== 'closed' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.number - a.number;
    });
    row.mainline = deriveIssueMainline({
      repositoryId: repoId,
      fullName,
      issueRow: row,
      linkedPrs,
      ...getIssueDeliveryContext(row),
    }) as unknown as Json;
  }
}
