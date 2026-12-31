import { ReadBatch, fastAll, fastGet } from './repo.js';
import type { Store, Row } from '../storage/database.js';
import {
  NOISE_BOT_LOGINS,
  PR_METRICS_DEFINITIONS,
  PR_METRICS_DEFINITIONS_VERSION,
  agingBucket,
  classifyIssueLabels,
  isNoiseBot,
  isWorkingHours,
} from './definitions.js';
import { hoursBetween, pct, pct2, percentile, round1, round2 } from './math.js';
import { safeJsonArray } from './storage.js';
import type {
  AgingBucketKey,
  AgingPrItem,
  AiReviewFindingItem,
  AiTaskRoiRow,
  AuthorKindSummary,
  CiGateRunSummary,
  ConflictHotspotItem,
  DeliveryComparisonResponse,
  DeliveryMetricComparisonRow,
  DeliveryObservability,
  DeliveryWindowRange,
  DwellMetricSummary,
  IssueLifecycleBreakdown,
  IssueLifecycleItem,
  TtfrSummary,
} from './types.js';

const PASSING_CI = new Set(['success', 'neutral', 'skipped']);

function dwell(values: number[]): DwellMetricSummary {
  const valid = values.filter(v => Number.isFinite(v));
  return {
    samples: valid.length,
    p50_hours: percentile(valid, 50),
    p90_hours: percentile(valid, 90),
  };
}

function emptyTtfr(): TtfrSummary {
  return {
    samples: 0,
    p50_hours: null,
    p90_hours: null,
    within_30m_pct: null,
    within_1h_pct: null,
    working_hours: { samples: 0, p50_hours: null, p90_hours: null },
    non_working_hours: { samples: 0, p50_hours: null, p90_hours: null },
  };
}

function summarizeTtfr(
  samples: Array<{ hours: number; feedbackAt: string }>,
): TtfrSummary {
  if (!samples.length) return emptyTtfr();
  const hours = samples.map(s => s.hours);
  const working = samples.filter(s => isWorkingHours(s.feedbackAt)).map(s => s.hours);
  const nonWorking = samples.filter(s => !isWorkingHours(s.feedbackAt)).map(s => s.hours);
  const within30 = samples.filter(s => s.hours <= 0.5).length;
  const within60 = samples.filter(s => s.hours <= 1).length;
  return {
    samples: samples.length,
    p50_hours: percentile(hours, 50),
    p90_hours: percentile(hours, 90),
    within_30m_pct: pct(within30, samples.length),
    within_1h_pct: pct(within60, samples.length),
    working_hours: dwell(working),
    non_working_hours: dwell(nonWorking),
  };
}

function parseMeta(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim() || raw === '{}') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function isAuthorEvent(row: Row, actorId: string | null, meta: Record<string, unknown>): boolean {
  const authorId = typeof row.author_github_id === 'string' ? row.author_github_id : null;
  if (authorId && actorId && authorId === actorId) return true;
  const authorLogin = typeof row.author_login === 'string' ? row.author_login.toLowerCase() : null;
  const actorLogin = typeof meta.actor_login === 'string' ? meta.actor_login.toLowerCase() : null;
  return Boolean(authorLogin && actorLogin && authorLogin === actorLogin);
}

function median(values: number[]): number | null {
  return percentile(values, 50);
}

function emptyAuthorKind(): AuthorKindSummary {
  return {
    prs: 0,
    share_pct: null,
    merged: 0,
    closed_unmerged: 0,
    adoption_rate_pct: null,
    multi_round_prs: 0,
    multi_round_adoption_rate_pct: null,
    median_changed_lines: null,
    reverts: 0,
    revert_rate_per_1k: null,
  };
}

function indexEventsByPr(rows: Row[]): Map<number, Row[]> {
  const byPr = new Map<number, Row[]>();
  for (const ev of rows) {
    const prNumber = Number(ev.pr_number);
    const list = byPr.get(prNumber);
    if (list) list.push(ev);
    else byPr.set(prNumber, [ev]);
  }
  return byPr;
}

function effectiveFeedbackFromEvents(
  eventsByPr: Map<number, Row[]>,
  prNumber: number,
  prRow: Row,
  readyAt: string | null,
): string | null {
  const events = eventsByPr.get(prNumber);
  if (!events) return null;
  const authorId = typeof prRow.author_github_id === 'string' ? prRow.author_github_id : null;
  const authorLogin = typeof prRow.author_login === 'string' ? prRow.author_login.toLowerCase() : null;
  let first: string | null = null;
  for (const ev of events) {
    const type = String(ev.event_type || '');
    const occurredAt = String(ev.occurred_at || '');
    if (!occurredAt) continue;
    if (readyAt && occurredAt < readyAt) continue;
    if (first && occurredAt >= first) continue;
    const actorId = ev.actor_github_id ? String(ev.actor_github_id) : null;
    const actorBot = Number(ev.actor_is_bot) === 1;
    const meta = parseMeta(ev.meta);
    const actorLogin = meta.actor_login ? String(meta.actor_login).toLowerCase() : null;
    if (type === 'ai_review_completed') {
      first = occurredAt;
      continue;
    }
    const isReviewType = type === 'human_review_commented' || type === 'human_changes_requested' || type === 'human_approved';
    if (!isReviewType) continue;
    if (actorBot) continue;
    if (authorId && actorId && authorId === actorId) continue;
    if (authorLogin && actorLogin && authorLogin === actorLogin) continue;
    if (isNoiseBot(actorLogin)) continue;
    first = occurredAt;
  }
  return first;
}

/**
 * Computes the seven-dimension delivery observability payload (#42) for an arbitrary time window.
 * All API surface (overview, trends, before/after compare, export, management and public board) uses this
 * single implementation.
 */
export async function computeDeliveryObservability(
  store: Store,
  repositoryId: string,
  options: { fromIso: string; toIso: string; nowMs?: number; defaultBranch?: string; openRows?: Promise<Row[]> },
): Promise<DeliveryObservability> {
  const fromIso = options.fromIso;
  const toIso = options.toIso;
  const nowMs = options.nowMs ?? Date.now();
  const sampledAt = new Date(nowMs).toISOString();
  void options.defaultBranch;
  const days = Math.max(0.01, Number(((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000).toFixed(2)));
  const notes: string[] = [];
  const reads = new ReadBatch();

  // Bucket by completion of the 30-day observation, so even a 7-day report has a fully observed cohort.
  // Keep the bound on merged_at indexable, with no overlap between adjacent reporting periods.
  const horizon = 30 * 86_400_000;
  const mergeFrom = new Date(Date.parse(fromIso) - horizon).toISOString();
  const mergeTo = new Date(Math.min(Date.parse(toIso), nowMs) - horizon).toISOString();
  const maturePromise = reads.start(fastGet(store,
    `SELECT count(*) AS samples,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM pr_outcome_attributions a
              WHERE a.repository_id=m.repository_id AND a.target_pr_number=m.pr_number
                AND a.outcome_kind='revert' AND a.confidence <> 'manual_dismissed'
                AND a.detected_at >= m.merged_at AND a.detected_at <= m.merged_at + interval '720 hours'
            )) AS reverted
     FROM pr_lifecycle_metrics m
     WHERE repository_id=? AND state='merged' AND target_is_default_branch=1
       AND merged_at > ? AND merged_at <= ?`,
    repositoryId, mergeFrom, mergeTo,
  ));
  const createdPromise = reads.start(fastAll(store,
    `SELECT pr_number, target_is_default_branch, is_bot_pr, created_at, ready_for_review_at,
            first_effective_feedback_at, author_github_id, author_login
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND created_at >= ? AND created_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const mergedPromise = reads.start(fastAll(store,
    `SELECT pr_number, state, target_is_default_branch, is_bot_pr, created_at, ready_for_review_at,
            first_effective_feedback_at, author_github_id, author_login, first_approved_at, merged_at,
            review_rounds, additions, deletions, reverted_by_pr_number, first_ai_review_at, first_human_review_at,
            ever_conflicted, conflict_count, human_approver_ids, bot_approver_ids, formal_non_author_approved
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND state='merged' AND merged_at >= ? AND merged_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const closedPromise = reads.start(fastAll(store,
    `SELECT pr_number, state, target_is_default_branch, is_bot_pr, created_at, ready_for_review_at,
            first_effective_feedback_at, author_github_id, author_login, review_rounds, additions, deletions
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND state='closed' AND closed_at >= ? AND closed_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const changesRequestedPromise = reads.start(fastAll(store,
    `SELECT DISTINCT e.pr_number
     FROM pr_lifecycle_events e
     INNER JOIN pr_lifecycle_metrics m
       ON m.repository_id = e.repository_id AND m.pr_number = e.pr_number
     WHERE e.repository_id=? AND e.event_type='human_changes_requested'
       AND m.state='merged' AND m.target_is_default_branch=1
       AND m.merged_at >= ? AND m.merged_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const openPromise = reads.start(options.openRows ?? fastAll(store,
    `SELECT pr_number, title, is_draft, is_bot_pr, author_login, head_ref, head_sha, mergeable_state,
            created_at, ready_for_review_at, review_rounds, latest_ai_review_verdict, author_github_id
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND state='open'
     ORDER BY COALESCE(ready_for_review_at, created_at) ASC`,
    repositoryId,
  ));
  const openEventsPromise = reads.start(fastAll(store,
    `SELECT e.pr_number, e.event_type, e.actor_github_id, e.actor_is_bot, e.meta, e.occurred_at
     FROM pr_lifecycle_events e
     INNER JOIN pr_lifecycle_metrics m
       ON m.repository_id = e.repository_id AND m.pr_number = e.pr_number
     WHERE e.repository_id=? AND m.state='open'
     ORDER BY e.occurred_at ASC, e.seq ASC`,
    repositoryId,
  ));
  const checkRowsPromise = reads.start(fastAll(store,
    `SELECT DISTINCT c.head_sha, c.status, c.conclusion
     FROM commit_checks c
     INNER JOIN pr_lifecycle_metrics m
       ON m.repository_id = c.repository_id AND m.head_sha = c.head_sha
     WHERE c.repository_id=? AND m.state='open' AND m.is_draft=0
       AND m.head_sha IS NOT NULL AND m.head_sha <> ''`,
    repositoryId,
  ));
  const linkRowsPromise = reads.start(fastAll(store,
    `SELECT l.issue_number, min(l.pr_created_at) AS first_pr_at
     FROM pull_request_links l
     INNER JOIN issue_lifecycle_metrics i
       ON i.repository_id = l.repository_id AND i.issue_number = l.issue_number
     WHERE l.repository_id=? AND l.pr_created_at IS NOT NULL
       AND i.created_at >= ? AND i.created_at <= ?
     GROUP BY l.issue_number`,
    repositoryId, fromIso, toIso,
  ));
  const hotspotsPromise = reads.start(fastAll(store,
    `SELECT f.path, f.pr_number, m.created_at, m.merged_at, m.closed_at, m.state, m.ever_conflicted
     FROM pr_lifecycle_files f
     INNER JOIN pr_lifecycle_metrics m
       ON m.repository_id = f.repository_id AND m.pr_number = f.pr_number
     WHERE f.repository_id=? AND m.created_at <= ?
       AND (m.state='open' OR m.merged_at >= ? OR m.closed_at >= ?)`,
    repositoryId, toIso, fromIso, fromIso,
  ));
  // Match weekly attribution counts. Detection can be much later than the merge,
  // so neither the 14-day rework limit nor the fixed 30-day quality card applies.
  const fixForwardPromise = reads.start(fastGet(store,
    `SELECT count(*) AS n
     FROM pr_outcome_attributions a
     INNER JOIN pr_lifecycle_metrics m
       ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
     WHERE a.repository_id=? AND a.outcome_kind='fix_forward' AND a.confidence != 'manual_dismissed'
       AND m.state='merged' AND m.target_is_default_branch=1
       AND a.detected_at >= ? AND a.detected_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const reworkFilesPromise = reads.start(fastAll(store,
    `WITH targets AS (
       SELECT DISTINCT a.target_pr_number
       FROM pr_outcome_attributions a
       INNER JOIN pr_lifecycle_metrics m
         ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
       WHERE a.repository_id=? AND a.confidence != 'manual_dismissed'
         AND a.outcome_kind IN ('revert','fix_forward')
         AND m.state='merged' AND m.target_is_default_branch=1
         AND a.detected_at >= ? AND a.detected_at <= ?
         AND m.merged_at IS NOT NULL
         AND EXTRACT(EPOCH FROM (a.detected_at - m.merged_at)) BETWEEN 0 AND 1209600
     )
     SELECT f.path, count(*) AS n
     FROM pr_lifecycle_files f
     INNER JOIN pr_lifecycle_metrics t
       ON t.repository_id = f.repository_id AND t.pr_number = f.pr_number
     WHERE f.repository_id=? AND t.repository_id=?
       AND (t.fix_forward_of_pr_number IN (SELECT target_pr_number FROM targets)
         OR t.reverted_by_pr_number IN (SELECT target_pr_number FROM targets))
     GROUP BY f.path ORDER BY n DESC, f.path ASC LIMIT 10`,
    repositoryId, fromIso, toIso, repositoryId, repositoryId,
  ));
  const findingsPromise = reads.start(fastAll(store,
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE actionable = 1) AS must_fix,
            count(*) FILTER (WHERE resolved_at IS NOT NULL) AS resolved,
            count(*) FILTER (WHERE actionable = 1 AND resolved_at IS NOT NULL) AS must_fix_resolved,
            count(*) FILTER (WHERE dismissed_at IS NOT NULL) AS dismissed,
            count(DISTINCT pr_number) AS prs
     FROM pr_ai_review_findings
     WHERE repository_id=? AND created_at >= ? AND created_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const issuePromise = reads.start(fastAll(store,
    `SELECT issue_number, state, created_at, closed_at, first_effective_response_at,
            waiting_human_ms, waiting_human_since, labels
     FROM issue_lifecycle_metrics WHERE repository_id=?`,
    repositoryId,
  ));
  const ciPromise = reads.start(fastAll(store,
    `SELECT pr_number, head_sha, workflow_key, workflow_name, run_attempt, conclusion,
            duration_ms, started_at, concluded_at
     FROM pr_gate_ci_runs
     WHERE repository_id=? AND concluded_at >= ? AND concluded_at <= ?
     ORDER BY concluded_at ASC`,
    repositoryId, fromIso, toIso,
  ));
  const aiEventPromise = reads.start(fastAll(store,
    `SELECT occurred_at FROM pr_lifecycle_events
     WHERE repository_id=? AND event_type='ai_review_completed' AND occurred_at >= ? AND occurred_at <= ?`,
    repositoryId, fromIso, toIso,
  ));
  const roiPromise = reads.start(computeAiTaskRoi(store, repositoryId, fromIso, toIso, nowMs));

  const createdRows = await reads.settle(createdPromise);
  const mergedRowsAll = await reads.settle(mergedPromise);
  const mergedDefault = mergedRowsAll.filter(r => Number(r.target_is_default_branch) === 1);
  const mergedOther = mergedRowsAll.filter(r => Number(r.target_is_default_branch) !== 1);
  const closedUnmergedRows = await reads.settle(closedPromise);
  const terminatedRows = [...mergedRowsAll, ...closedUnmergedRows];
  const changesRequestedRows = await reads.settle(changesRequestedPromise);
  const changesRequestedPrs = new Set(changesRequestedRows.map(r => Number(r.pr_number)));

  // ---- 1. Funnel & human/bot split ----
  const mature = await reads.settle(maturePromise);
  const samples = Number(mature?.samples ?? 0);
  const reverted = Number(mature?.reverted ?? 0);
  const opened = createdRows.length;
  const openedDefault = createdRows.filter(r => Number(r.target_is_default_branch) === 1).length;
  const mergedDefaultCount = mergedDefault.length;
  const mergedOtherCount = mergedOther.length;
  const closedUnmerged = closedUnmergedRows.length;
  const terminated = mergedRowsAll.length + closedUnmerged;
  const closedUnmergedRate = pct(closedUnmerged, terminated);
  const netBacklogChange = opened - mergedRowsAll.length - closedUnmerged;

  const kindSummary = (rows: Row[], bot: boolean): AuthorKindSummary => {
    const selected = rows.filter(r => (Number(r.is_bot_pr) === 1) === bot);
    const merged = selected.filter(r => String(r.state) === 'merged');
    const closed = selected.filter(r => String(r.state) === 'closed');
    const ended = merged.length + closed.length;
    const multi = [...merged, ...closed].filter(r => Number(r.review_rounds || 0) > 0);
    const multiMerged = multi.filter(r => String(r.state) === 'merged');
    const lines = selected
      .filter(r => typeof r.additions === 'number' && typeof r.deletions === 'number')
      .map(r => Number(r.additions) + Number(r.deletions));
    const reverts = merged.filter(r => r.reverted_by_pr_number != null).length;
    const mergeBase = merged.length;
    return {
      prs: selected.length,
      share_pct: pct(selected.length, rows.length),
      merged: merged.length,
      closed_unmerged: closed.length,
      adoption_rate_pct: pct(merged.length, ended),
      multi_round_prs: multi.length,
      multi_round_adoption_rate_pct: pct(multiMerged.length, multi.length),
      median_changed_lines: median(lines),
      reverts,
      revert_rate_per_1k: mergeBase > 0 ? round2((reverts / mergeBase) * 1000) : null,
    };
  };
  const humanSummary = kindSummary(terminatedRows, false);
  const botSummary = kindSummary(terminatedRows, true);

  // ---- 2. WIP & aging ----
  const openRows = await reads.settle(openPromise);
  const openNonDraft = openRows.filter(r => Number(r.is_draft) === 0);
  const openEvents = await reads.settle(openEventsPromise);
  const latestAwaitsAuthor = new Set<number>();
  const awaitingState = new Map<number, boolean>();
  for (const ev of openEvents) {
    const prNum = Number(ev.pr_number);
    const type = String(ev.event_type);
    if (type === 'human_changes_requested') awaitingState.set(prNum, true);
    else if (type === 'synchronize' || type === 'human_approved') awaitingState.set(prNum, false);
    else if (type === 'ai_review_completed') {
      const meta = parseMeta(ev.meta);
      if (meta.verdict === 'must_fix') awaitingState.set(prNum, true);
    }
  }
  for (const [prNum, awaiting] of awaitingState.entries()) if (awaiting) latestAwaitsAuthor.add(prNum);

  const checkStateBySha = new Map<string, { pending: boolean; failed: boolean }>();
  {
    const checkRows = await reads.settle(checkRowsPromise);
    for (const check of checkRows) {
      const sha = String(check.head_sha);
      const state = checkStateBySha.get(sha) ?? { pending: false, failed: false };
      if (String(check.status) !== 'completed') state.pending = true;
      else if (check.conclusion && !PASSING_CI.has(String(check.conclusion))) state.failed = true;
      checkStateBySha.set(sha, state);
    }
  }

  let waitingReview = 0;
  let waitingAuthor = 0;
  let waitingCi = 0;
  let conflictedOpen = 0;
  const agingBuckets: Record<AgingBucketKey, number> = { lt_24h: 0, d1_3: 0, d3_7: 0, gt_7d: 0 };
  const agingItems: AgingPrItem[] = [];
  for (const row of openNonDraft) {
    const prNumber = Number(row.pr_number);
    const readyIso = typeof row.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : String(row.created_at || sampledAt);
    const ageHours = hoursBetween(readyIso, sampledAt) ?? 0;
    const mergeable = String(row.mergeable_state || 'unknown');
    const sha = typeof row.head_sha === 'string' ? row.head_sha : '';
    const checkState = shas(checkStateBySha, sha);
    let waitingOn: AgingPrItem['waiting_on'] = 'review';
    if (mergeable === 'dirty') {
      waitingOn = 'conflict';
      conflictedOpen++;
    } else if (latestAwaitsAuthor.has(prNumber)) {
      waitingOn = 'author';
      waitingAuthor++;
    } else if (checkState.pending || checkState.failed) {
      waitingOn = 'ci';
      waitingCi++;
    } else {
      waitingReview++;
    }
    agingBuckets[agingBucket(ageHours)]++;
    agingItems.push({
      pr_number: prNumber,
      title: String(row.title || ''),
      age_hours: round1(ageHours),
      is_draft: Number(row.is_draft) === 1,
      is_bot_pr: Number(row.is_bot_pr) === 1,
      author_login: typeof row.author_login === 'string' ? row.author_login : null,
      mergeable_state: mergeable as AgingPrItem['mergeable_state'],
      waiting_on: waitingOn,
      review_rounds: Number(row.review_rounds || 0),
      latest_ai_review_verdict: typeof row.latest_ai_review_verdict === 'string' ? row.latest_ai_review_verdict : null,
    });
  }
  agingItems.sort((a, b) => b.age_hours - a.age_hours);
  const openConflictRatio = pct(conflictedOpen, openNonDraft.length);

  // ---- 3. Dwell times ----
  const draftToReady: number[] = [];
  for (const row of createdRows) {
    const readyAt = typeof row.ready_for_review_at === 'string' ? row.ready_for_review_at : null;
    if (!readyAt) continue;
    const createdMs = Date.parse(String(row.created_at));
    const readyMs = Date.parse(readyAt);
    if (!Number.isFinite(createdMs) || !Number.isFinite(readyMs)) continue;
    if (readyMs > createdMs) draftToReady.push((readyMs - createdMs) / 3_600_000);
  }

  const ttfrSamples: Array<{ hours: number; feedbackAt: string }> = [];
  const ttfrSeen = new Set<number>();
  const addTtfr = (row: Row, fallbackEvents: Map<number, Row[]>) => {
    const prNumber = Number(row.pr_number);
    if (ttfrSeen.has(prNumber)) return;
    const readyAt = typeof row.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : (typeof row.created_at === 'string' ? row.created_at : null);
    if (!readyAt) return;
    let feedbackAt = typeof row.first_effective_feedback_at === 'string' && row.first_effective_feedback_at
      ? row.first_effective_feedback_at
      : null;
    if (!feedbackAt) feedbackAt = effectiveFeedbackFromEvents(fallbackEvents, prNumber, row, readyAt);
    if (!feedbackAt || feedbackAt < fromIso || feedbackAt > toIso) return;
    const hours = hoursBetween(readyAt, feedbackAt);
    if (hours === null) return;
    ttfrSeen.add(prNumber);
    ttfrSamples.push({ hours, feedbackAt });
  };
  let eventsByPr = new Map<number, Row[]>();
  const needsFeedbackEvents = createdRows.some(r => !r.first_effective_feedback_at)
    || mergedRowsAll.some(r => !r.first_effective_feedback_at)
    || closedUnmergedRows.some(r => !r.first_effective_feedback_at)
    || openNonDraft.some(r => !r.first_effective_feedback_at);
  if (needsFeedbackEvents) {
    const eventRows = await fastAll(store,
      `SELECT pr_number, event_type, actor_github_id, actor_is_bot, meta, occurred_at
       FROM pr_lifecycle_events
       WHERE repository_id=? AND occurred_at >= ? AND occurred_at <= ?
       ORDER BY occurred_at ASC, seq ASC`,
      repositoryId, fromIso, toIso,
    );
    eventsByPr = indexEventsByPr(eventRows);
    for (const [prNumber, openList] of indexEventsByPr(openEvents)) {
      const base = eventsByPr.get(prNumber);
      eventsByPr.set(prNumber, base ? [...base, ...openList] : openList);
    }
  }
  for (const row of createdRows) addTtfr(row, eventsByPr);
  for (const row of mergedRowsAll) addTtfr(row, eventsByPr);
  for (const row of closedUnmergedRows) addTtfr(row, eventsByPr);
  for (const row of openNonDraft) addTtfr(row, eventsByPr);
  const ttfr = summarizeTtfr(ttfrSamples);

  const feedbackAtOf = (row: Row): string | null => {
    if (typeof row.first_effective_feedback_at === 'string' && row.first_effective_feedback_at) return row.first_effective_feedback_at;
    const readyAt = typeof row.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : (typeof row.created_at === 'string' ? row.created_at : null);
    return effectiveFeedbackFromEvents(eventsByPr, Number(row.pr_number), row, readyAt);
  };

  const reviewToApproval: number[] = [];
  const approvalToMerge: number[] = [];
  const readyToMerge: number[] = [];
  for (const row of mergedDefault) {
    const readyAt = typeof row.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : (typeof row.created_at === 'string' ? row.created_at : null);
    const readyMerge = hoursBetween(readyAt, typeof row.merged_at === 'string' ? row.merged_at : null);
    if (readyMerge !== null) readyToMerge.push(readyMerge);
    const feedbackAt = feedbackAtOf(row);
    const approvedAt = typeof row.first_approved_at === 'string' && row.first_approved_at ? row.first_approved_at : null;
    if (feedbackAt && approvedAt) {
      const h = hoursBetween(feedbackAt, approvedAt);
      if (h !== null) reviewToApproval.push(h);
    }
    if (approvedAt) {
      const h = hoursBetween(approvedAt, typeof row.merged_at === 'string' ? row.merged_at : null);
      if (h !== null) approvalToMerge.push(h);
    }
  }
  const reviewRounds = mergedDefault.map(r => Number(r.review_rounds || 0));
  const changesRequestedSamples = mergedDefault.length;
  const changesRequestedRate = pct(
    mergedDefault.filter(r => changesRequestedPrs.has(Number(r.pr_number))).length,
    changesRequestedSamples,
  );

  // ---- 4. Conflicts & hotspots ----
  const everConflictedMerged = mergedDefault.filter(r => Number(r.ever_conflicted) === 1).length;
  const conflictResolutionCounts = mergedDefault.map(r => Number(r.conflict_count || 0));
  let hotspots: ConflictHotspotItem[] = [];
  let hotspotsAvailable = false;
  {
    const fileRows = await reads.settle(hotspotsPromise);
    hotspotsAvailable = fileRows.length > 0;
    const byPath = new Map<string, {
      prs: Set<number>;
      conflicted: Set<number>;
      intervals: Array<{ start: number; end: number; pr: number }>;
    }>();
    for (const row of fileRows) {
      const path = String(row.path);
      const prNumber = Number(row.pr_number);
      const entry = byPath.get(path) ?? { prs: new Set(), conflicted: new Set(), intervals: [] };
      entry.prs.add(prNumber);
      if (Number(row.ever_conflicted) === 1) entry.conflicted.add(prNumber);
      const start = Date.parse(String(row.created_at || fromIso));
      const endIso = row.state === 'open' ? sampledAt : (typeof row.merged_at === 'string' && row.merged_at ? row.merged_at : row.closed_at);
      const end = Date.parse(String(endIso || sampledAt));
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        entry.intervals.push({ start, end, pr: prNumber });
      }
      byPath.set(path, entry);
    }
    for (const [path, entry] of byPath.entries()) {
      const events: Array<{ at: number; delta: number }> = [];
      for (const interval of entry.intervals) {
        events.push({ at: interval.start, delta: 1 }, { at: interval.end, delta: -1 });
      }
      events.sort((a, b) => a.at - b.at || a.delta - b.delta);
      let cur = 0;
      let max = 0;
      for (const ev of events) {
        cur += ev.delta;
        if (cur > max) max = cur;
      }
      hotspots.push({
        path,
        pr_count: entry.prs.size,
        concurrent_pr_count: max,
        conflicted_pr_count: entry.conflicted.size,
      });
    }
    hotspots = hotspots.filter(h => h.path).sort((a, b) =>
      b.concurrent_pr_count - a.concurrent_pr_count
      || b.conflicted_pr_count - a.conflicted_pr_count
      || b.pr_count - a.pr_count
      || a.path.localeCompare(b.path),
    ).slice(0, 10);
  }

  // ---- 5. Review depth & post-merge quality ----
  const effectiveReviewed = mergedDefault.filter(r => {
    if (typeof r.first_effective_feedback_at === 'string' && r.first_effective_feedback_at) return true;
    if (typeof r.first_ai_review_at === 'string' && r.first_ai_review_at) return true;
    if (typeof r.first_human_review_at === 'string' && r.first_human_review_at) return true;
    const readyAt = typeof r.ready_for_review_at === 'string' && r.ready_for_review_at ? r.ready_for_review_at : String(r.created_at || '');
    return effectiveFeedbackFromEvents(eventsByPr, Number(r.pr_number), r, readyAt) !== null;
  }).length;
  const bareMergeCount = mergedDefault.length - effectiveReviewed;

  let formalApproved = 0;
  let humanApproved = 0;
  let aiApproved = 0;
  for (const r of mergedDefault) {
    const humanIds = safeJsonArray(r.human_approver_ids);
    const botIds = safeJsonArray(r.bot_approver_ids);
    if (Number(r.formal_non_author_approved) === 1 || humanIds.length || botIds.length) formalApproved++;
    if (humanIds.length) humanApproved++;
    if (botIds.length) aiApproved++;
  }

  const reworkFiles: Array<{ path: string; count: number }> = [];
  {
    const rows = await reads.settle(reworkFilesPromise);
    for (const row of rows) reworkFiles.push({ path: String(row.path), count: Number(row.n || 0) });
  }

  // ---- 6. AI review findings resolution ----
  const [findingStats] = await reads.settle(findingsPromise);
  const aiEventRows = await reads.settle(aiEventPromise);
  const findingsTotal = Number(findingStats?.total || 0);
  const mustFixTotal = Number(findingStats?.must_fix || 0);
  const findingsResolvedTotal = Number(findingStats?.resolved || 0);
  const mustFixResolvedTotal = Number(findingStats?.must_fix_resolved || 0);
  const findingsDismissedTotal = Number(findingStats?.dismissed || 0);
  const aiFindingsPrsCount = Number(findingStats?.prs || 0);
  const hasAiReviewData = findingsTotal > 0 || aiEventRows.length > 0;
  const avgBlockingPerPr = aiFindingsPrsCount > 0 ? round2(mustFixTotal / aiFindingsPrsCount) : null;

  // ---- 7. Issue lifecycle ----
  const issueRows = await reads.settle(issuePromise);
  const issuesAvailable = issueRows.length > 0;
  const linkRows = await reads.settle(linkRowsPromise);

  const emptyIssueBreakdown = (): IssueLifecycleBreakdown => ({
    opened: null,
    closed: null,
    open_backlog: null,
    net_change: null,
    response_coverage_pct: null,
    ttfr: emptyTtfr(),
    close_cycle: dwell([]),
    lead_time: dwell([]),
    waiting_human_avg_hours: null,
    waiting_human_p90_hours: null,
  });

  const summarizeIssueGroup = (rows: Row[], groupAvailable = issuesAvailable): IssueLifecycleBreakdown => {
    if (!groupAvailable) return emptyIssueBreakdown();
    const openedGroup = rows.filter(r => String(r.created_at) >= fromIso && String(r.created_at) <= toIso);
    const closedGroup = rows.filter(r => typeof r.closed_at === 'string' && r.closed_at >= fromIso && r.closed_at <= toIso);
    const openBacklog = rows.filter(r => String(r.state) === 'open').length;
    const ttfrSamplesGroup: Array<{ hours: number; feedbackAt: string }> = [];
    for (const r of openedGroup) {
      const at = typeof r.first_effective_response_at === 'string' ? r.first_effective_response_at : null;
      if (!at) continue;
      if (at < fromIso || at > toIso) continue;
      const hours = hoursBetween(String(r.created_at), at);
      if (hours !== null) ttfrSamplesGroup.push({ hours, feedbackAt: at });
    }
    const closeHoursGroup: number[] = [];
    for (const r of closedGroup) {
      const h = hoursBetween(String(r.created_at), typeof r.closed_at === 'string' ? r.closed_at : null);
      if (h !== null) closeHoursGroup.push(h);
    }
    const leadHoursGroup: number[] = [];
    if (openedGroup.length) {
      const createdByIssue = new Map(openedGroup.map(r => [Number(r.issue_number), String(r.created_at)]));
      for (const row of linkRows) {
        const created = createdByIssue.get(Number(row.issue_number));
        const h = hoursBetween(created, typeof row.first_pr_at === 'string' ? row.first_pr_at : null);
        if (h !== null) leadHoursGroup.push(h);
      }
    }
    const waitingHoursGroup: number[] = [];
    for (const r of rows) {
      let ms = Number(r.waiting_human_ms || 0);
      if (r.waiting_human_since) {
        const sinceMs = Date.parse(String(r.waiting_human_since));
        if (Number.isFinite(sinceMs) && sinceMs < nowMs) ms += Math.max(0, nowMs - sinceMs);
      }
      if (ms > 0) waitingHoursGroup.push(ms / 3_600_000);
    }
    return {
      opened: openedGroup.length,
      closed: closedGroup.length,
      open_backlog: openBacklog,
      net_change: openedGroup.length - closedGroup.length,
      response_coverage_pct: pct(
        openedGroup.filter(r => typeof r.first_effective_response_at === 'string' && r.first_effective_response_at).length,
        openedGroup.length,
      ),
      ttfr: summarizeTtfr(ttfrSamplesGroup),
      close_cycle: dwell(closeHoursGroup),
      lead_time: dwell(leadHoursGroup),
      waiting_human_avg_hours: waitingHoursGroup.length
        ? round2(waitingHoursGroup.reduce((a, b) => a + b, 0) / waitingHoursGroup.length)
        : null,
      waiting_human_p90_hours: percentile(waitingHoursGroup, 90),
    };
  };

  // Distinguish uncollected labels (SQL NULL on pre-upgrade rows) from explicitly empty labels ('[]').
  const hasCollectedLabels = (r: Row): boolean => r.labels !== null && r.labels !== undefined;
  const inScopeIssueRows = issueRows.filter(r =>
    (String(r.created_at) >= fromIso && String(r.created_at) <= toIso)
    || (typeof r.closed_at === 'string' && r.closed_at >= fromIso && r.closed_at <= toIso)
    || String(r.state) === 'open'
    || Number(r.waiting_human_ms || 0) > 0
    || Boolean(r.waiting_human_since),
  );
  const coveragePool = inScopeIssueRows.length > 0 ? inScopeIssueRows : issueRows;
  const labeledInPool = coveragePool.filter(hasCollectedLabels).length;
  const uncollectedCount = coveragePool.length - labeledInPool;
  const byTypeAvailable = issuesAvailable && (coveragePool.length === 0 || labeledInPool > 0);
  const labelCoveragePct = issuesAvailable ? pct(labeledInPool, coveragePool.length) : null;

  const featureIssueRows: Row[] = [];
  const bugIssueRows: Row[] = [];
  if (byTypeAvailable) {
    for (const r of issueRows) {
      if (!hasCollectedLabels(r)) continue;
      const { isFeature, isBug } = classifyIssueLabels(safeJsonArray(r.labels));
      if (isFeature) featureIssueRows.push(r);
      if (isBug) bugIssueRows.push(r);
    }
  }
  const issueTotalSummary = summarizeIssueGroup(issueRows, issuesAvailable);
  const issueByType = {
    available: byTypeAvailable,
    label_coverage_pct: labelCoveragePct,
    uncollected_count: uncollectedCount,
    feature: summarizeIssueGroup(featureIssueRows, byTypeAvailable),
    bug: summarizeIssueGroup(bugIssueRows, byTypeAvailable),
  };

  // ---- 8. PR gate CI ----
  const ciRows = await reads.settle(ciPromise);
  const ciAvailable = ciRows.length > 0;
  const ciDurationHours: number[] = [];
  for (const r of ciRows) {
    const ms = Number(r.duration_ms);
    if (Number.isFinite(ms) && ms > 0) ciDurationHours.push(ms / 3_600_000);
    else {
      const h = hoursBetween(typeof r.started_at === 'string' ? r.started_at : null, typeof r.concluded_at === 'string' ? r.concluded_at : null);
      if (h !== null) ciDurationHours.push(h);
    }
  }
  const ciGroups = new Map<string, Row[]>();
  for (const r of ciRows) {
    const prNumber = r.pr_number != null ? String(r.pr_number) : '';
    const sha = typeof r.head_sha === 'string' ? r.head_sha : '';
    const key = prNumber ? `pr:${prNumber}` : `sha:${sha}`;
    const list = ciGroups.get(key) ?? [];
    list.push(r);
    ciGroups.set(key, list);
  }
  let ciFirstPassPrs = 0;
  let ciRerunPrs = 0;
  for (const list of ciGroups.values()) {
    // Latest commit of the PR/group.
    const latestSha = [...list].sort((a, b) =>
      String(b.concluded_at).localeCompare(String(a.concluded_at)),
    )[0]?.head_sha;
    const latestRows = list.filter(r => String(r.head_sha || '') === String(latestSha || ''));
    const byWorkflow = new Map<string, Row[]>();
    for (const r of latestRows) {
      const wf = String(r.workflow_key || r.workflow_name || '');
      const arr = byWorkflow.get(wf) ?? [];
      arr.push(r);
      byWorkflow.set(wf, arr);
    }
    let allFirstGreen = true;
    let rerun = false;
    for (const arr of byWorkflow.values()) {
      const firstAttempt = arr.find(r => Number(r.run_attempt || 1) === 1) ?? arr[0]!;
      if (!PASSING_CI.has(String(firstAttempt.conclusion || '').toLowerCase())) allFirstGreen = false;
      if (arr.length > 1 || arr.some(r => Number(r.run_attempt || 1) > 1)) rerun = true;
    }
    if (byWorkflow.size && allFirstGreen) ciFirstPassPrs++;
    if (rerun) ciRerunPrs++;
  }
  const ciGroupsCount = ciGroups.size;

  // ---- 9. AI collaboration ROI ----
  const aiTimestamps: string[] = [];
  for (const r of createdRows) {
    if (Number(r.is_bot_pr) === 1 && typeof r.created_at === 'string') aiTimestamps.push(r.created_at);
  }
  for (const r of mergedRowsAll) {
    if (Number(r.is_bot_pr) === 1 && typeof r.merged_at === 'string') aiTimestamps.push(r.merged_at);
  }
  for (const e of aiEventRows) {
    if (typeof e.occurred_at === 'string') aiTimestamps.push(e.occurred_at);
  }
  const nonWorkingSamples = aiTimestamps.length;
  const nonWorking = aiTimestamps.filter(ts => !isWorkingHours(ts)).length;
  const nonWorkingShare = pct(nonWorking, nonWorkingSamples);

  const taskRoiRows = await reads.settle(roiPromise);

  const queueExitAvailable = false;
  notes.push('开放 PR 冲突率历史趋势自本版本启用每日快照后开始积累；此前日期标为无数据。');
  notes.push('合入前“曾经冲突率”与解冲次数仅覆盖已观测到的 dirty 状态（Webhook / 同步 / 回填时快照），不代表 GitHub 全部历史冲突。');
  notes.push('PR 门禁 CI 首次通过率 / 重跑率 / 耗时仅覆盖观察窗口内采集到的 workflow_run；更早历史标为无数据。');
  notes.push('合并队列出队率需 Merge Queue 事件采集，本版本标为无数据。');
  notes.push('“单 PR 解冲次数”当前口径为进入 dirty 的次数；落后主干触发的变基/合并主干需额外观测，暂不含。');
  notes.push('AI 检视修复率仅在模型/作者通过后续检视关闭或标记 resolved 时记为已修复，未再检视的发现保持未解决。');

  return {
    definitions_version: PR_METRICS_DEFINITIONS_VERSION,
    window: { from: fromIso, to: toIso, days },
    funnel: {
      opened,
      opened_default: openedDefault,
      merged_default: mergedDefaultCount,
      throughput_30d: {
        merge_from: mergeFrom,
        merge_to: mergeTo,
        samples,
        effective: samples ? samples - reverted : null,
        reverted,
        revert_rate_per_1k: samples ? round2(reverted * 1000 / samples) : null,
      },
      merged_other: mergedOtherCount,
      closed_unmerged: closedUnmerged,
      closed_unmerged_rate_pct: closedUnmergedRate,
      net_backlog_change: netBacklogChange,
      human: humanSummary,
      bot: botSummary,
    },
    wip: {
      open_total: openRows.length,
      draft: openRows.length - openNonDraft.length,
      non_draft: openNonDraft.length,
      waiting_review: waitingReview,
      waiting_author: waitingAuthor,
      waiting_ci: waitingCi,
      conflicted: conflictedOpen,
      aging_buckets: agingBuckets,
      oldest: agingItems.slice(0, 10),
    },
    dwell: {
      draft_to_ready: dwell(draftToReady),
      ready_to_merge: dwell(readyToMerge),
      ttfr,
      review_to_approval: dwell(reviewToApproval),
      approval_to_merge: dwell(approvalToMerge),
      review_rounds: {
        samples: reviewRounds.length,
        p50: percentile(reviewRounds, 50),
        p95: percentile(reviewRounds, 95),
      },
      changes_requested_rate_pct: changesRequestedRate,
      changes_requested_samples: changesRequestedSamples,
    },
    conflicts: {
      open_non_draft: openNonDraft.length,
      conflicted: conflictedOpen,
      open_conflict_ratio_pct: openConflictRatio,
      ever_conflicted_merged_samples: mergedDefault.length,
      ever_conflicted_rate_pct: pct(everConflictedMerged, mergedDefault.length),
      resolution_count: {
        samples: conflictResolutionCounts.length,
        p50: percentile(conflictResolutionCounts, 50),
        p90: percentile(conflictResolutionCounts, 90),
      },
      hotspots,
      hotspots_available: hotspotsAvailable,
    },
    quality_review: {
      merged_default_samples: mergedDefault.length,
      review_coverage_rate_pct: pct(effectiveReviewed, mergedDefault.length),
      bare_merge_rate_pct: pct(bareMergeCount, mergedDefault.length),
      bare_merge_count: bareMergeCount,
      formal_approved_rate_pct: pct(formalApproved, mergedDefault.length),
      human_approved_rate_pct: pct(humanApproved, mergedDefault.length),
      ai_approved_rate_pct: pct(aiApproved, mergedDefault.length),
      fix_forward_count: Number((await reads.settle(fixForwardPromise))?.n ?? 0),
      short_term_rework_files: reworkFiles,
    },
    ai_review: {
      available: hasAiReviewData,
      findings_total: findingsTotal,
      must_fix_total: mustFixTotal,
      resolved_total: findingsResolvedTotal,
      must_fix_resolved_total: mustFixResolvedTotal,
      dismissed_total: findingsDismissedTotal,
      resolution_rate_pct: pct(findingsResolvedTotal, findingsTotal),
      must_fix_resolution_rate_pct: pct(mustFixResolvedTotal, mustFixTotal),
      dismissed_rate_pct: pct(findingsDismissedTotal, findingsTotal),
      avg_blocking_per_pr: avgBlockingPerPr,
      merged_context_prs: aiFindingsPrsCount,
    },
    issues: {
      available: issuesAvailable,
      ...issueTotalSummary,
      by_type: issueByType,
    },
    ci_gate: {
      available: ciAvailable,
      first_pass_rate_pct: ciAvailable ? pct(ciFirstPassPrs, ciGroupsCount) : null,
      rerun_waste_rate_pct: ciAvailable ? pct(ciRerunPrs, ciGroupsCount) : null,
      duration: dwell(ciDurationHours),
      runs: ciRows.length,
      queue_exit_rate_pct: null,
      queue_exit_available: queueExitAvailable,
    },
    ai_roi: {
      non_working_share_pct: nonWorkingShare,
      non_working_samples: nonWorkingSamples,
      tasks: taskRoiRows,
    },
    notes,
  };
}

function shas(map: Map<string, { pending: boolean; failed: boolean }>, sha: string): { pending: boolean; failed: boolean } {
  return map.get(sha) ?? { pending: false, failed: false };
}

async function computeAiTaskRoi(
  store: Store,
  repositoryId: string,
  fromIso: string,
  toIso: string,
  nowMs: number,
): Promise<AiTaskRoiRow[]> {
  const taskRows = await fastAll(store,
    `SELECT t.id, t.kind, t.created_at, t.updated_at, t.runtime_ms, t.runtime_complete, t.active_since
     FROM tasks t
     WHERE t.repository_id=? AND t.created_at >= ? AND t.created_at <= ?`,
    repositoryId, fromIso, toIso,
  );
  if (!taskRows.length) return [];
  // Join `tasks` directly in SQL instead of interpolating a dynamic `task_id IN (?, ?, ...)` list so the plan stays
  // cacheable and PostgreSQL can pair `tasks_repo_created` with the covering `model_request_repo_task_date` index.
  const usageRows = await fastAll(store,
    `SELECT m.task_id,
            count(*) AS requests,
            sum(coalesce(m.input_tokens, 0)) AS input_tokens,
            sum(coalesce(m.cached_input_tokens, 0)) AS cached_input_tokens,
            m.currency,
            sum(m.cost) AS cost
     FROM model_requests m
     INNER JOIN tasks t
       ON t.id = m.task_id
      AND t.repository_id = m.repository_id
     WHERE m.repository_id=?
       AND m.task_id IS NOT NULL
       AND m.requested_at >= ?
       AND m.requested_at <= ?
       AND t.repository_id=?
       AND t.created_at >= ?
       AND t.created_at <= ?
     GROUP BY m.task_id, m.currency`,
    repositoryId, fromIso, toIso, repositoryId, fromIso, toIso,
  );
  const usageByTask = new Map<string, Array<{ currency: string | null; requests: number; input: number; cached: number; cost: number | null }>>();
  for (const row of usageRows) {
    const id = String(row.task_id);
    const arr = usageByTask.get(id) ?? [];
    arr.push({
      currency: typeof row.currency === 'string' ? row.currency : null,
      requests: Number(row.requests || 0),
      input: Number(row.input_tokens || 0),
      cached: Number(row.cached_input_tokens || 0),
      cost: row.cost == null ? null : Number(row.cost),
    });
    usageByTask.set(id, arr);
  }
  const categoryOf = (kind: string): AiTaskRoiRow['category'] => {
    if (kind === 'review.issue' || kind === 'workflow.issue') return 'issue_review';
    if (kind === 'review.pr' || kind === 'workflow.pr') return 'pr_review';
    if (kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development') return 'dev_pr';
    return 'other';
  };
  const groups = new Map<AiTaskRoiRow['category'], Row[]>();
  for (const task of taskRows) {
    const category = categoryOf(String(task.kind || ''));
    const arr = groups.get(category) ?? [];
    arr.push(task);
    groups.set(category, arr);
  }
  const order: AiTaskRoiRow['category'][] = ['issue_review', 'pr_review', 'dev_pr', 'other'];
  const out: AiTaskRoiRow[] = [];
  for (const category of order) {
    const tasks = groups.get(category);
    if (!tasks?.length) continue;
    const e2eHours: number[] = [];
    const execHours: number[] = [];
    let requests = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    const costByCurrency = new Map<string, number>();
    const taskCountsByCurrency = new Map<string, number>();
    for (const task of tasks) {
      const created = typeof task.created_at === 'string' ? task.created_at : null;
      const updated = typeof task.updated_at === 'string' ? task.updated_at : null;
      const e2e = hoursBetween(created, updated);
      if (e2e !== null) e2eHours.push(e2e);
      let runtimeMs = Number(task.runtime_ms || 0);
      if (Number(task.runtime_complete) === 0 && task.active_since) {
        const sinceMs = Date.parse(String(task.active_since));
        if (Number.isFinite(sinceMs)) runtimeMs += Math.max(0, nowMs - sinceMs);
      }
      if (runtimeMs > 0) execHours.push(runtimeMs / 3_600_000);
      for (const usage of usageByTask.get(String(task.id)) ?? []) {
        requests += usage.requests;
        inputTokens += usage.input;
        cachedTokens += usage.cached;
        if (usage.currency && usage.cost != null) {
          costByCurrency.set(usage.currency, (costByCurrency.get(usage.currency) ?? 0) + usage.cost);
          taskCountsByCurrency.set(usage.currency, (taskCountsByCurrency.get(usage.currency) ?? 0) + 1);
        }
      }
    }
    out.push({
      category,
      tasks: tasks.length,
      avg_e2e_hours: e2eHours.length ? round2(e2eHours.reduce((a, b) => a + b, 0) / e2eHours.length) : null,
      p50_execution_hours: percentile(execHours, 50),
      model_requests: requests,
      cache_hit_rate_pct: inputTokens > 0 ? pct2(cachedTokens, inputTokens) : null,
      cost_by_currency: [...costByCurrency.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amount]) => ({ currency, amount: round2(amount) })),
      avg_cost_by_currency: [...costByCurrency.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amount]) => ({ currency, amount: round2(amount / Math.max(1, taskCountsByCurrency.get(currency) || 1)) })),
    });
  }
  return out;
}

export function observabilityMetricValue(obs: DeliveryObservability, metricId: string): { value: number | null; samples: number | null } {
  switch (metricId) {
    case 'pr_opened': return { value: obs.funnel.opened, samples: null };
    case 'effective_merges_30d':
    case 'cohort_revert_rate_30d': {
      const cohort = obs.funnel.throughput_30d;
      return { value: metricId === 'effective_merges_30d' ? cohort.effective : cohort.revert_rate_per_1k, samples: cohort.samples };
    }
    case 'pr_merged': return { value: obs.funnel.merged_default, samples: null };
    case 'closed_unmerged_rate': return { value: obs.funnel.closed_unmerged_rate_pct, samples: obs.funnel.opened };
    case 'net_backlog_change': return { value: obs.funnel.net_backlog_change, samples: null };
    case 'bot_pr_adoption_rate': return { value: obs.funnel.bot.adoption_rate_pct, samples: obs.funnel.bot.prs };
    case 'wip_open': return { value: obs.wip.open_total, samples: null };
    case 'draft_to_ready': return { value: obs.dwell.draft_to_ready.p50_hours, samples: obs.dwell.draft_to_ready.samples };
    case 'ttfr': return { value: obs.dwell.ttfr.p50_hours, samples: obs.dwell.ttfr.samples };
    case 'review_to_approval': return { value: obs.dwell.review_to_approval.p50_hours, samples: obs.dwell.review_to_approval.samples };
    case 'approval_to_merge': return { value: obs.dwell.approval_to_merge.p50_hours, samples: obs.dwell.approval_to_merge.samples };
    case 'changes_requested_rate': return { value: obs.dwell.changes_requested_rate_pct, samples: obs.dwell.changes_requested_samples };
    case 'aging_le_24h': return { value: obs.wip.aging_buckets.lt_24h, samples: obs.wip.non_draft };
    case 'open_conflict_rate': return { value: obs.conflicts.open_conflict_ratio_pct, samples: obs.conflicts.open_non_draft };
    case 'ever_conflicted_rate': return { value: obs.conflicts.ever_conflicted_rate_pct, samples: obs.conflicts.ever_conflicted_merged_samples };
    case 'conflict_resolutions': return { value: obs.conflicts.resolution_count.p50, samples: obs.conflicts.resolution_count.samples };
    case 'conflict_hotspot_files': return { value: obs.conflicts.hotspots_available ? obs.conflicts.hotspots.length : null, samples: null };
    case 'revert_rate': return { value: obs.funnel.human.revert_rate_per_1k, samples: obs.funnel.human.merged };
    case 'fix_forward_count': return { value: obs.quality_review.fix_forward_count, samples: null };
    case 'short_term_rework_files': return { value: obs.quality_review.short_term_rework_files.length, samples: null };
    case 'review_coverage_rate': return { value: obs.quality_review.review_coverage_rate_pct, samples: obs.quality_review.merged_default_samples };
    case 'bare_merge_rate': return { value: obs.quality_review.bare_merge_rate_pct, samples: obs.quality_review.merged_default_samples };
    case 'ai_finding_resolution_rate': return { value: obs.ai_review.resolution_rate_pct, samples: obs.ai_review.findings_total };
    case 'ai_finding_dismissed_rate': return { value: obs.ai_review.dismissed_rate_pct, samples: obs.ai_review.findings_total };
    case 'issue_opened': return { value: obs.issues.opened, samples: obs.issues.opened };
    case 'issue_closed': return { value: obs.issues.closed, samples: obs.issues.closed };
    case 'issue_ttfr': return { value: obs.issues.ttfr.p50_hours, samples: obs.issues.ttfr.samples };
    case 'issue_close_cycle': return { value: obs.issues.close_cycle.p50_hours, samples: obs.issues.close_cycle.samples };
    case 'issue_lead_time': return { value: obs.issues.lead_time.p50_hours, samples: obs.issues.lead_time.samples };
    case 'issue_waiting_human': return { value: obs.issues.waiting_human_avg_hours, samples: null };
    case 'ci_first_pass_rate': return { value: obs.ci_gate.first_pass_rate_pct, samples: obs.ci_gate.runs };
    case 'ci_rerun_waste_rate': return { value: obs.ci_gate.rerun_waste_rate_pct, samples: obs.ci_gate.runs };
    case 'ci_duration': return { value: obs.ci_gate.duration.p50_hours, samples: obs.ci_gate.duration.samples };
    case 'ai_non_working_share': return { value: obs.ai_roi.non_working_share_pct, samples: obs.ai_roi.non_working_samples };
    // No currency column in the scalar format. Keep each category and currency in JSON.
    case 'ai_task_cost':
    default: return { value: null, samples: null };
  }
}

export async function computeDeliveryComparison(
  store: Store,
  repositoryId: string,
  base: DeliveryWindowRange,
  compare: DeliveryWindowRange,
  nowMs = Date.now(),
): Promise<DeliveryComparisonResponse> {
  const [baseObs, compareObs] = await Promise.all([
    computeDeliveryObservability(store, repositoryId, { fromIso: base.from, toIso: base.to, nowMs }),
    computeDeliveryObservability(store, repositoryId, { fromIso: compare.from, toIso: compare.to, nowMs }),
  ]);
  const rows: DeliveryMetricComparisonRow[] = [];
  for (const def of PR_METRICS_DEFINITIONS) {
    if (!def.compare) continue;
    const a = observabilityMetricValue(baseObs, def.id);
    const b = observabilityMetricValue(compareObs, def.id);
    const absolute = a.value != null && b.value != null ? round2(b.value - a.value) : null;
    const relative = a.value != null && b.value != null && a.value !== 0
      ? round1(((b.value - a.value) / Math.abs(a.value)) * 100)
      : null;
    rows.push({
      id: def.id,
      label: def.label,
      category: def.category,
      unit: def.unit,
      base: a.value,
      compare: b.value,
      absolute_delta: absolute,
      relative_delta_pct: relative,
      base_samples: a.samples,
      compare_samples: b.samples,
    });
  }
  return {
    definitions_version: PR_METRICS_DEFINITIONS_VERSION,
    base,
    compare,
    rows,
  };
}

export async function listAiReviewFindings(
  store: Store,
  repositoryId: string,
  options: { limit?: number; fromIso?: string; toIso?: string } = {},
): Promise<AiReviewFindingItem[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const clauses = ['repository_id=?'];
  const args: Array<string | number> = [repositoryId];
  if (options.fromIso) { clauses.push('created_at >= ?'); args.push(options.fromIso); }
  if (options.toIso) { clauses.push('created_at <= ?'); args.push(options.toIso); }
  const rows = await fastAll(store,
    `SELECT id, pr_number, comment_id, format, actionable, severity, title, resolved_at, dismissed_at, created_at
     FROM pr_ai_review_findings WHERE ${clauses.join(' AND ')}
     ORDER BY created_at DESC LIMIT ?`,
    ...args, limit,
  );
  return rows.map(r => ({
    id: String(r.id),
    pr_number: Number(r.pr_number),
    comment_id: r.comment_id == null ? null : Number(r.comment_id),
    format: String(r.format || 'discussion'),
    actionable: Number(r.actionable) === 1,
    severity: typeof r.severity === 'string' ? r.severity : null,
    title: String(r.title || ''),
    resolved: r.resolved_at != null,
    resolved_at: typeof r.resolved_at === 'string' ? r.resolved_at : null,
    dismissed: r.dismissed_at != null,
    created_at: String(r.created_at || ''),
  }));
}

export async function listIssueLifecycle(
  store: Store,
  repositoryId: string,
  options: { limit?: number; state?: 'open' | 'closed' } = {},
): Promise<IssueLifecycleItem[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const clauses = ['repository_id=?'];
  const args: Array<string | number> = [repositoryId];
  if (options.state) { clauses.push('state=?'); args.push(options.state); }
  const rows = await fastAll(store,
    `SELECT * FROM issue_lifecycle_metrics WHERE ${clauses.join(' AND ')}
     ORDER BY COALESCE(closed_at, created_at) DESC LIMIT ?`,
    ...args, limit,
  );
  return rows.map(r => ({
    issue_number: Number(r.issue_number),
    title: String(r.title || ''),
    state: String(r.state) === 'closed' ? 'closed' : 'open',
    is_bot_issue: Number(r.is_bot_issue) === 1,
    created_at: String(r.created_at || ''),
    closed_at: typeof r.closed_at === 'string' ? r.closed_at : null,
    first_effective_response_at: typeof r.first_effective_response_at === 'string' ? r.first_effective_response_at : null,
    ttfr_hours: hoursBetween(String(r.created_at || ''), typeof r.first_effective_response_at === 'string' ? r.first_effective_response_at : null),
    close_cycle_hours: hoursBetween(String(r.created_at || ''), typeof r.closed_at === 'string' ? r.closed_at : null),
    reopened_count: Number(r.reopened_count || 0),
    waiting_human: Boolean(r.waiting_human_since),
  }));
}

export async function listCiGateRuns(
  store: Store,
  repositoryId: string,
  options: { limit?: number } = {},
): Promise<CiGateRunSummary[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const rows = await fastAll(store,
    `SELECT pr_number, head_sha, workflow_name, run_attempt, conclusion, duration_ms, started_at, concluded_at
     FROM pr_gate_ci_runs WHERE repository_id=?
     ORDER BY concluded_at DESC LIMIT ?`,
    repositoryId, limit,
  );
  return rows.map(r => {
    const duration = Number(r.duration_ms);
    const hours = Number.isFinite(duration) && duration > 0
      ? round2(duration / 3_600_000)
      : hoursBetween(typeof r.started_at === 'string' ? r.started_at : null, typeof r.concluded_at === 'string' ? r.concluded_at : null);
    return {
      pr_number: r.pr_number == null ? null : Number(r.pr_number),
      head_sha: typeof r.head_sha === 'string' ? r.head_sha : null,
      workflow_name: String(r.workflow_name || ''),
      run_attempt: Number(r.run_attempt || 1),
      conclusion: String(r.conclusion || ''),
      duration_hours: hours,
      concluded_at: String(r.concluded_at || ''),
    };
  });
}

export function observabilityDefinitions() {
  return {
    definitions_version: PR_METRICS_DEFINITIONS_VERSION,
    working_hours: {
      timezone_offset_minutes: 8 * 60,
      start: '09:00',
      end: '18:00',
      weekdays: 'Mon-Fri (UTC+8)',
    },
    noise_bots: [...NOISE_BOT_LOGINS],
    metrics: PR_METRICS_DEFINITIONS.map(d => ({ ...d })),
  };
}
