import type { Store, Row } from '../storage/database.js';
import { pct, round1, round2, windowToDays } from './math.js';
import { fastAll, normalizedApproverArraySql } from './repo.js';
import type { DeliveryTimeseriesPoint, DeliveryWindow } from './types.js';

function weekStartIso(ms: number): string {
  const d = new Date(ms);
  const utcDay = d.getUTCDay();
  const offsetDays = (utcDay + 6) % 7; // Monday = 0
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offsetDays);
  return new Date(monday).toISOString().slice(0, 10);
}

/**
 * Weekly delivery trend timeseries for default-branch merged PRs plus the #42 observability series.
 * Absent samples are returned as null (never 0) so the console can show "无数据".
 */
export async function getRepositoryDeliveryTimeseries(
  store: Store,
  repositoryId: string,
  options: { window?: DeliveryWindow; nowMs?: number } = {},
): Promise<DeliveryTimeseriesPoint[]> {
  const window = options.window ?? '180d';
  const nowMs = options.nowMs ?? Date.now();
  const days = windowToDays(window);
  const startMs = nowMs - days * 86_400_000;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(nowMs).toISOString();
  const startDate = startIso.slice(0, 10);
  const endDate = endIso.slice(0, 10);

  interface Bucket {
    mergedCount: number;
    mergeP50: number | null;
    mergeP90: number | null;
    formal: number;
    human: number;
    ai: number;
    reviewed: number;
    everConflicted: number;
    opened: number;
    closedUnmerged: number;
    reverts: number;
    fixForwards: number;
    ttfrCount: number;
    ttfrP50: number | null;
    ttfrP90: number | null;
    ttfrWithin30: number;
    ttfrWithin1: number;
    findingsTotal: number;
    findingsResolved: number;
    findingsDismissed: number;
    issueCreated: number;
    issueClosed: number;
    issueCloseP50: number | null;
    ciGroups: number;
    ciFirstGreen: number;
    ciRerun: number;
    ciP50: number | null;
    dailyOpen: number;
    dailyConflicted: number;
    dailyRows: number;
  }
  const emptyBucket = (): Bucket => ({
    mergedCount: 0, mergeP50: null, mergeP90: null, formal: 0, human: 0, ai: 0, reviewed: 0, everConflicted: 0,
    opened: 0, closedUnmerged: 0, reverts: 0, fixForwards: 0,
    ttfrCount: 0, ttfrP50: null, ttfrP90: null, ttfrWithin30: 0, ttfrWithin1: 0,
    findingsTotal: 0, findingsResolved: 0, findingsDismissed: 0,
    issueCreated: 0, issueClosed: 0, issueCloseP50: null,
    ciGroups: 0, ciFirstGreen: 0, ciRerun: 0, ciP50: null,
    dailyOpen: 0, dailyConflicted: 0, dailyRows: 0,
  });
  const bucketMap = new Map<string, Bucket>();
  const firstMondayMs = Date.parse(weekStartIso(startMs) + 'T00:00:00.000Z');
  const lastMondayMs = Date.parse(weekStartIso(nowMs) + 'T00:00:00.000Z');
  for (let cur = firstMondayMs; cur <= lastMondayMs; cur += 7 * 86_400_000) {
    bucketMap.set(new Date(cur).toISOString().slice(0, 10), emptyBucket());
  }
  const bucketForKey = (key: string | null | undefined): Bucket | undefined => {
    if (!key) return undefined;
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = emptyBucket();
      bucketMap.set(key, bucket);
    }
    return bucket;
  };
  const weekKeyByDate = new Map<string, string | null>();
  const weekKeyOfIso = (iso: string | null | undefined): string | null => {
    if (!iso) return null;
    const date = iso.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    let key = weekKeyByDate.get(date);
    if (key === undefined) {
      const ms = Date.parse(date + 'T00:00:00.000Z');
      key = Number.isFinite(ms) ? weekStartIso(ms) : null;
      weekKeyByDate.set(date, key);
    }
    return key;
  };
  const bucketOf = (iso: string | null | undefined): Bucket | undefined => bucketForKey(weekKeyOfIso(iso));
  const pct2 = (value: unknown): number | null => (
    typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(2)) : null
  );
  const weekExpr = (column: string) => `date_trunc('week', ${column} AT TIME ZONE 'UTC')`;
  const windowPredicate = (alias: string) => `(
    (${alias}.created_at >= p.s AND ${alias}.created_at <= p.e) OR
    (${alias}.ready_for_review_at >= p.s AND ${alias}.ready_for_review_at <= p.e) OR
    (${alias}.merged_at >= p.s AND ${alias}.merged_at <= p.e) OR
    (${alias}.closed_at >= p.s AND ${alias}.closed_at <= p.e))`;
  const issueWhere = `WHERE repository_id=? AND (
      (created_at >= ? AND created_at <= ?) OR (closed_at >= ? AND closed_at <= ?)
    )`;

  const mergedPromise = fastAll(store,
    `WITH p AS (SELECT ?::timestamptz AS s, ?::timestamptz AS e),
     m AS (
       SELECT ${weekExpr('merged_at')} AS wk_ts,
              merged_at, created_at, ready_for_review_at, first_effective_feedback_at,
              first_ai_review_at, first_human_review_at, ever_conflicted, formal_non_author_approved,
              ${normalizedApproverArraySql('human_approver_ids')} AS human_ids,
              ${normalizedApproverArraySql('bot_approver_ids')} AS bot_ids
       FROM pr_lifecycle_metrics, p
       WHERE repository_id=? AND state='merged' AND target_is_default_branch=1 AND merged_at IS NOT NULL
         AND ${windowPredicate('pr_lifecycle_metrics')}
     ),
     f AS (
       SELECT *,
              (jsonb_array_length(human_ids) > 0 AND human_ids::text ~ '"') AS human_approved,
              (jsonb_array_length(bot_ids) > 0 AND bot_ids::text ~ '"') AS ai_approved
       FROM m
     )
     SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk,
            count(*) AS merged_count,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM (merged_at - COALESCE(ready_for_review_at, created_at))) / 3600)) AS p50,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM (merged_at - COALESCE(ready_for_review_at, created_at))) / 3600)) AS p90,
            count(*) FILTER (WHERE formal_non_author_approved = 1 OR human_approved OR ai_approved) AS formal,
            count(*) FILTER (WHERE human_approved) AS human,
            count(*) FILTER (WHERE ai_approved) AS ai,
            count(*) FILTER (WHERE first_effective_feedback_at IS NOT NULL OR first_ai_review_at IS NOT NULL OR first_human_review_at IS NOT NULL) AS reviewed,
            count(*) FILTER (WHERE ever_conflicted = 1) AS ever_conflicted
     FROM f GROUP BY wk_ts`,
    startIso, endIso, repositoryId,
  );
  const openedPromise = fastAll(store,
    `WITH p AS (SELECT ?::timestamptz AS s, ?::timestamptz AS e)
     SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk, count(*) AS n
     FROM (SELECT ${weekExpr('created_at')} AS wk_ts
           FROM pr_lifecycle_metrics, p
           WHERE repository_id=? AND created_at IS NOT NULL AND ${windowPredicate('pr_lifecycle_metrics')}) s
     GROUP BY wk_ts`,
    startIso, endIso, repositoryId,
  );
  const closedPromise = fastAll(store,
    `WITH p AS (SELECT ?::timestamptz AS s, ?::timestamptz AS e)
     SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk, count(*) AS n
     FROM (SELECT ${weekExpr('closed_at')} AS wk_ts
           FROM pr_lifecycle_metrics, p
           WHERE repository_id=? AND state='closed' AND closed_at IS NOT NULL AND ${windowPredicate('pr_lifecycle_metrics')}) s
     GROUP BY wk_ts`,
    startIso, endIso, repositoryId,
  );
  const ttfrPromise = fastAll(store,
    `WITH p AS (SELECT ?::timestamptz AS s, ?::timestamptz AS e),
     base AS (
       SELECT repository_id, pr_number, created_at, ready_for_review_at, first_effective_feedback_at
       FROM pr_lifecycle_metrics, p
       WHERE repository_id=? AND ${windowPredicate('pr_lifecycle_metrics')}
     ),
     samples AS (
       SELECT first_effective_feedback_at AS feedback_at,
              GREATEST(0, EXTRACT(EPOCH FROM (first_effective_feedback_at - COALESCE(ready_for_review_at, created_at))) / 3600) AS hours
       FROM base WHERE first_effective_feedback_at IS NOT NULL
       UNION ALL
       SELECT fb.feedback_at,
              GREATEST(0, EXTRACT(EPOCH FROM (fb.feedback_at - fb.ready_at)) / 3600) AS hours
       FROM (
         SELECT (SELECT min(ev.occurred_at) FROM pr_lifecycle_events ev, p
                 WHERE ev.repository_id = b.repository_id AND ev.pr_number = b.pr_number
                   AND ev.occurred_at >= p.s AND ev.occurred_at <= p.e
                   AND ev.occurred_at >= COALESCE(b.ready_for_review_at, b.created_at)
                   AND (ev.event_type = 'ai_review_completed'
                        OR (ev.event_type IN ('human_review_commented','human_changes_requested','human_approved') AND ev.actor_is_bot <> 1))
                ) AS feedback_at,
                COALESCE(b.ready_for_review_at, b.created_at) AS ready_at
         FROM base b WHERE b.first_effective_feedback_at IS NULL
       ) fb WHERE fb.feedback_at IS NOT NULL
     )
     SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk,
            count(*) AS n,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY hours) AS p50,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY hours) AS p90,
            count(*) FILTER (WHERE hours <= 0.5) AS within30,
            count(*) FILTER (WHERE hours <= 1) AS within1
     FROM (SELECT ${weekExpr('feedback_at')} AS wk_ts, hours FROM samples) s
     GROUP BY wk_ts`,
    startIso, endIso, repositoryId,
  );
  const attrsPromise = fastAll(store,
    `SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk,
            count(DISTINCT target_pr_number) FILTER (WHERE outcome_kind='revert') AS reverts,
            count(*) FILTER (WHERE outcome_kind='fix_forward') AS fix_forwards
     FROM (
       SELECT ${weekExpr('a.detected_at')} AS wk_ts, a.target_pr_number, a.outcome_kind
       FROM pr_outcome_attributions a
       INNER JOIN pr_lifecycle_metrics m
         ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
       WHERE a.repository_id=? AND a.confidence != 'manual_dismissed'
         AND m.state='merged' AND m.target_is_default_branch=1
         AND a.detected_at >= ? AND a.detected_at <= ?
     ) s
     GROUP BY wk_ts`,
    repositoryId, startIso, endIso,
  );
  const findingsPromise = fastAll(store,
    `SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk,
            count(*) AS total,
            count(*) FILTER (WHERE resolved_at IS NOT NULL) AS resolved,
            count(*) FILTER (WHERE dismissed_at IS NOT NULL) AS dismissed
     FROM (SELECT ${weekExpr('created_at')} AS wk_ts, resolved_at, dismissed_at
           FROM pr_ai_review_findings
           WHERE repository_id=? AND created_at >= ? AND created_at <= ?) s
     GROUP BY wk_ts`,
    repositoryId, startIso, endIso,
  );
  const issueCreatedPromise = fastAll(store,
    `SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk, count(*) AS n
     FROM (SELECT ${weekExpr('created_at')} AS wk_ts
           FROM issue_lifecycle_metrics ${issueWhere} AND created_at IS NOT NULL) s
     GROUP BY wk_ts`,
    repositoryId, startIso, endIso, startIso, endIso,
  );
  const issueClosedPromise = fastAll(store,
    `SELECT to_char(wk_ts, 'YYYY-MM-DD') AS wk, count(*) AS n,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM (closed_at - created_at)) / 3600)) AS p50
     FROM (SELECT ${weekExpr('closed_at')} AS wk_ts, closed_at, created_at
           FROM issue_lifecycle_metrics ${issueWhere}
             AND closed_at IS NOT NULL AND closed_at >= ? AND closed_at <= ?) s
     GROUP BY wk_ts`,
    repositoryId, startIso, endIso, startIso, endIso, startIso, endIso,
  );
  const ciPromise = fastAll(store,
    `WITH p AS (SELECT ?::timestamptz AS s, ?::timestamptz AS e),
     ci AS (
       SELECT pr_number,
              COALESCE(head_sha, '') AS head_sha,
              CASE WHEN pr_number IS NOT NULL THEN 'pr:' || pr_number ELSE 'sha:' || COALESCE(head_sha, '') END AS grp_key,
              run_attempt,
              COALESCE(NULLIF(workflow_key, ''), NULLIF(workflow_name, ''), '') AS wf,
              lower(COALESCE(conclusion, '')) AS conclusion,
              concluded_at,
              ${weekExpr('concluded_at')} AS wk_ts,
              CASE WHEN duration_ms IS NOT NULL AND duration_ms > 0 THEN duration_ms / 3600000.0
                   WHEN started_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (concluded_at - started_at)) / 3600)
                   ELSE NULL END AS hours,
              ctid AS tid
       FROM pr_gate_ci_runs, p
       WHERE repository_id=? AND concluded_at >= p.s AND concluded_at <= p.e
     ),
     scoped AS (
       SELECT ci.*,
              first_value(head_sha) OVER (PARTITION BY wk_ts, grp_key ORDER BY concluded_at DESC, tid ASC) AS latest_sha
       FROM ci
     ),
     wf_first AS (
       SELECT DISTINCT ON (wk_ts, grp_key, wf)
              wk_ts, grp_key,
              (conclusion IN ('success', 'neutral', 'skipped')) AS first_ok,
              (count(*) OVER (PARTITION BY wk_ts, grp_key, wf) > 1
               OR bool_or(run_attempt > 1) OVER (PARTITION BY wk_ts, grp_key, wf)) AS wf_rerun
       FROM scoped
       WHERE head_sha = latest_sha
       ORDER BY wk_ts, grp_key, wf,
                CASE WHEN run_attempt IS NULL OR run_attempt IN (0, 1) THEN 0 ELSE 1 END,
                concluded_at ASC, tid ASC
     ),
     pr_flags AS (
       SELECT wk_ts, grp_key, bool_and(first_ok) AS ok, bool_or(wf_rerun) AS has_rerun
       FROM wf_first GROUP BY wk_ts, grp_key
     ),
     week_ci AS (
       SELECT wk_ts,
              count(*) AS groups,
              count(*) FILTER (WHERE ok) AS first_green,
              count(*) FILTER (WHERE has_rerun) AS rerun
       FROM pr_flags GROUP BY wk_ts
     ),
     week_dur AS (
       SELECT wk_ts, percentile_cont(0.5) WITHIN GROUP (ORDER BY hours) AS ci_p50
       FROM ci WHERE hours IS NOT NULL GROUP BY wk_ts
     )
     SELECT to_char(w.wk_ts, 'YYYY-MM-DD') AS wk, w.groups, w.first_green, w.rerun, d.ci_p50
     FROM week_ci w LEFT JOIN week_dur d ON d.wk_ts = w.wk_ts`,
    startIso, endIso, repositoryId,
  );
  const dailyPromise = fastAll(store,
    `SELECT snapshot_date, open_non_draft, conflicted
     FROM repository_delivery_daily_snapshots
     WHERE repository_id=? AND snapshot_date >= ? AND snapshot_date <= ?`,
    repositoryId, startDate, endDate,
  );
  const results = await Promise.allSettled([
    mergedPromise, openedPromise, closedPromise, ttfrPromise, attrsPromise, findingsPromise,
    issueCreatedPromise, issueClosedPromise, ciPromise, dailyPromise,
  ]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  const [
    mergedRows, openedRows, closedRows, ttfrRows, attrsRows, findingsRows,
    issueCreatedRows, issueClosedRows, ciRows, dailyRows,
  ] = results.map(result => (result as PromiseFulfilledResult<Row[]>).value) as [
    Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[],
  ];

  for (const row of mergedRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.mergedCount = Number(row.merged_count || 0);
    b.mergeP50 = pct2(row.p50);
    b.mergeP90 = pct2(row.p90);
    b.formal = Number(row.formal || 0);
    b.human = Number(row.human || 0);
    b.ai = Number(row.ai || 0);
    b.reviewed = Number(row.reviewed || 0);
    b.everConflicted = Number(row.ever_conflicted || 0);
  }
  for (const row of openedRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (b) b.opened = Number(row.n || 0);
  }
  for (const row of closedRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (b) b.closedUnmerged = Number(row.n || 0);
  }
  for (const row of ttfrRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.ttfrCount = Number(row.n || 0);
    b.ttfrP50 = pct2(row.p50);
    b.ttfrP90 = pct2(row.p90);
    b.ttfrWithin30 = Number(row.within30 || 0);
    b.ttfrWithin1 = Number(row.within1 || 0);
  }
  for (const row of attrsRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.reverts = Number(row.reverts || 0);
    b.fixForwards = Number(row.fix_forwards || 0);
  }
  for (const row of findingsRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.findingsTotal = Number(row.total || 0);
    b.findingsResolved = Number(row.resolved || 0);
    b.findingsDismissed = Number(row.dismissed || 0);
  }
  for (const row of issueCreatedRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (b) b.issueCreated = Number(row.n || 0);
  }
  for (const row of issueClosedRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.issueClosed = Number(row.n || 0);
    b.issueCloseP50 = pct2(row.p50);
  }
  for (const row of ciRows) {
    const b = bucketForKey(typeof row.wk === 'string' ? row.wk : null);
    if (!b) continue;
    b.ciGroups = Number(row.groups || 0);
    b.ciFirstGreen = Number(row.first_green || 0);
    b.ciRerun = Number(row.rerun || 0);
    b.ciP50 = pct2(row.ci_p50);
  }
  for (const row of dailyRows) {
    const date = typeof row.snapshot_date === 'string' ? row.snapshot_date.slice(0, 10) : '';
    if (!date) continue;
    const weekKey = weekKeyOfIso(date);
    if (!weekKey) continue;
    const b = bucketMap.get(weekKey);
    if (!b) continue;
    b.dailyRows++;
    b.dailyOpen += Number(row.open_non_draft || 0);
    b.dailyConflicted += Number(row.conflicted || 0);
  }

  const keys = [...bucketMap.keys()].sort();
  return keys.map(weekStart => {
    const b = bucketMap.get(weekStart)!;
    const mergedCount = b.mergedCount;
    const revertsCount = b.reverts;
    const conflictRatio = b.dailyRows > 0 && b.dailyOpen > 0
      ? round1((b.dailyConflicted / b.dailyOpen) * 100)
      : null;
    // CI gate signals for the week.
    const ciFirstPass = pct(b.ciFirstGreen, b.ciGroups);
    const ciRerun = pct(b.ciRerun, b.ciGroups);
    const ciP50 = b.ciP50;
    return {
      week_start: weekStart,
      merged_count: mergedCount,
      merge_p50_hours: b.mergeP50,
      merge_p90_hours: b.mergeP90,
      reverts_count: revertsCount,
      revert_rate_per_1k: mergedCount > 0 ? round2((revertsCount / mergedCount) * 1000) : 0,
      fix_forward_count: b.fixForwards,
      formal_approved_rate_pct: mergedCount > 0 ? round1((b.formal / mergedCount) * 100) : null,
      human_approved_rate_pct: mergedCount > 0 ? round1((b.human / mergedCount) * 100) : null,
      ai_approved_rate_pct: mergedCount > 0 ? round1((b.ai / mergedCount) * 100) : null,
      opened_count: b.opened > 0 ? b.opened : null,
      closed_unmerged_count: b.closedUnmerged > 0 ? b.closedUnmerged : null,
      ttfr_p50_hours: b.ttfrP50,
      ttfr_p90_hours: b.ttfrP90,
      feedback_within_30m_pct: pct(b.ttfrWithin30, b.ttfrCount),
      feedback_within_1h_pct: pct(b.ttfrWithin1, b.ttfrCount),
      conflict_ratio_pct: conflictRatio,
      ever_conflicted_rate_pct: pct(b.everConflicted, mergedCount),
      review_coverage_rate_pct: pct(b.reviewed, mergedCount),
      bare_merge_rate_pct: pct(mergedCount - b.reviewed, mergedCount),
      ai_resolution_rate_pct: pct(b.findingsResolved, b.findingsTotal),
      ai_dismissed_rate_pct: pct(b.findingsDismissed, b.findingsTotal),
      issue_created_count: b.issueCreated > 0 ? b.issueCreated : null,
      issue_closed_count: b.issueClosed > 0 ? b.issueClosed : null,
      issue_close_p50_hours: b.issueCloseP50,
      ci_first_pass_rate_pct: ciFirstPass,
      ci_rerun_rate_pct: ciRerun,
      ci_duration_p50_hours: ciP50,
    };
  });
}
