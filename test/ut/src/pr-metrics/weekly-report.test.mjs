import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearWeeklyReportTimezoneCacheForTest,
  DELIVERY_WEEKLY_REPORT_DEFAULTS,
  getWeeklyReportTimezoneCacheSizeForTest,
  isValidWeeklyReportTimezone,
  normalizeWeeklyReportSchedule,
  renderWeeklyReport,
  setWeeklyReportTimezoneCacheLimitForTest,
  truncateWeeklyReport,
  weeklyReportAuditResource,
  weeklyReportOutboxKey,
  weeklyReportPeriod,
  weeklyReportProtection,
} from '../../../../dist/pr-metrics/weekly-report.js';

const authorKind = (prs, share_pct, merged, closed_unmerged) => ({
  prs, share_pct, merged, closed_unmerged, multi_round_prs: 1, reverts: 0,
});
const dwell = (samples, p50_hours, p90_hours) => ({ samples, p50_hours, p90_hours });
const ttfr = (samples, p50_hours, p90_hours) => ({ samples, p50_hours, p90_hours, within_30m_pct: 50, within_1h_pct: 75 });
const trendPoint = (week_start) => ({
  week_start, merged_count: 5, merge_p50_hours: 12.5, merge_p90_hours: 30, reverts_count: 1, revert_rate_per_1k: 2,
  fix_forward_count: 0, formal_approved_rate_pct: 80, human_approved_rate_pct: 60, ai_approved_rate_pct: 20,
  opened_count: 8, closed_unmerged_count: 2, ttfr_p50_hours: 1, ttfr_p90_hours: 3, feedback_within_30m_pct: 50,
  feedback_within_1h_pct: 75, conflict_ratio_pct: 10, ever_conflicted_rate_pct: 20, review_coverage_rate_pct: 80,
  bare_merge_rate_pct: 10, ai_resolution_rate_pct: 80, ai_dismissed_rate_pct: 5, issue_created_count: 1,
  issue_closed_count: 1, issue_close_p50_hours: 5, ci_first_pass_rate_pct: 75, ci_rerun_rate_pct: 5,
  ci_duration_p50_hours: 0.5,
});

function fixtureHealth(overrides = {}) {
  const observability = {
    definitions_version: '2026-12-observability-v1',
    window: { from: '2026-12-14', to: '2026-12-20', days: 7 },
    funnel: {
      opened: 12, opened_default: 8, merged_default: 5, merged_other: 1, closed_unmerged: 2,
      closed_unmerged_rate_pct: 16.67, net_backlog_change: 2,
      human: authorKind(7, 58.33, 4, 2), bot: authorKind(5, 41.67, 2, 0),
    },
    wip: {
      open_total: 6, draft: 1, non_draft: 5, waiting_review: 2, waiting_author: 1, waiting_ci: 1, conflicted: 1,
      aging_buckets: { lt_24h: 2, d1_3: 1, d3_7: 1, gt_7d: 2 }, oldest: [],
    },
    dwell: {
      draft_to_ready: dwell(3, 2, 5), ready_to_merge: dwell(5, 10, 20), ttfr: ttfr(12, 1.5, 4),
      review_to_approval: dwell(5, 3, 8), approval_to_merge: dwell(5, 1, 2),
      review_rounds: { samples: 5, p50: 1.2, p95: 2.4 }, changes_requested_rate_pct: 20, changes_requested_samples: 5,
    },
    conflicts: {
      open_non_draft: 5, conflicted: 1, open_conflict_ratio_pct: 20, ever_conflicted_merged_samples: 4,
      ever_conflicted_rate_pct: 25, resolution_count: dwell(2, 1, 3), hotspots: [], hotspots_available: true,
    },
    quality_review: {
      merged_default_samples: 5, review_coverage_rate_pct: 80, bare_merge_rate_pct: 20, bare_merge_count: 1,
      formal_approved_rate_pct: 80, human_approved_rate_pct: 60, ai_approved_rate_pct: 20,
      short_term_rework_files: [{ path: 'SECRET-PATH/rework.ts', count: 2 }],
    },
    ai_review: {
      available: true, findings_total: 10, must_fix_total: 4, resolved_total: 8, must_fix_resolved_total: 3,
      dismissed_total: 1, resolution_rate_pct: 80, must_fix_resolution_rate_pct: 75, dismissed_rate_pct: 10,
      avg_blocking_per_pr: 1.5, merged_context_prs: 5,
    },
    issues: {
      available: true, opened: 4, closed: 3, open_backlog: 7, net_change: 1, response_coverage_pct: 75,
      ttfr: ttfr(4, 2, 6), close_cycle: dwell(3, 12, 30), lead_time: dwell(3, 20, 40),
      waiting_human_avg_hours: 5, waiting_human_p90_hours: 9,
    },
    ci_gate: {
      available: true, first_pass_rate_pct: 75, rerun_waste_rate_pct: 12.5, duration: dwell(8, 0.5, 1.2),
      runs: 8, queue_exit_rate_pct: 10, queue_exit_available: true,
    },
    ai_roi: {
      non_working_share_pct: 30, non_working_samples: 5,
      tasks: [{ category: 'dev_pr', tasks: 2, avg_e2e_hours: 1, p50_execution_hours: 0.5, model_requests: 10,
        cache_hit_rate_pct: 50, currency_cost: [{ currency: 'USD', amount: 1.25 }] }],
    },
    notes: ['SECRET-NOTE'],
  };
  return {
    schema_version: 1, sampled_at: '2026-12-20T00:00:00.000Z', default_branch: 'main', health_status: 'healthy',
    breaches: [], quality: {}, velocity: {},
    nightly: { workflows: [], primary: null, breached_count: 0, breached: false },
    release: {}, guardrails: {}, formal_approval: {}, change_size_reference: {},
    observability,
    weekly_trend: Array.from({ length: 14 }, (_, i) => trendPoint(`week-${String(i + 1).padStart(2, '0')}`)),
    ...overrides,
  };
}

test('weekly report period key honors the configured timezone, weekday, cross-year and DST boundaries', () => {
  const shanghai = { weekday: 1, send_time: '09:00', timezone: 'Asia/Shanghai' };
  // Sunday 16:00Z is already Monday 00:00 in Shanghai: the week starts then, before the Monday 09:00 occurrence.
  const earlyMonday = weeklyReportPeriod(Date.parse('2026-12-20T16:00:00Z'), shanghai);
  assert.equal(earlyMonday.period_key, '2026-12-21');
  assert.equal(earlyMonday.due, false);
  assert.equal(new Date(earlyMonday.occurrence_at).toISOString(), '2026-12-21T01:00:00.000Z');
  assert.equal(weeklyReportPeriod(Date.parse('2026-12-21T00:59:59Z'), shanghai).due, false);
  assert.equal(weeklyReportPeriod(Date.parse('2026-12-21T01:00:00Z'), shanghai).due, true);
  // Friday 00:30 in Shanghai after the UTC year already turned is still the week of Monday 2026-12-28,
  // whose Monday 09:00 occurrence already passed, so it remains due for catch-up until the next Monday.
  const crossYear = weeklyReportPeriod(Date.parse('2026-12-31T16:30:00Z'), shanghai);
  assert.equal(crossYear.period_key, '2026-12-28');
  assert.equal(crossYear.due, true);
  assert.equal(new Date(crossYear.occurrence_at).toISOString(), '2026-12-28T01:00:00.000Z');
  assert.equal(new Date(crossYear.next_occurrence_at).toISOString(), '2027-01-04T01:00:00.000Z');
  // Sunday report in New York: after spring-forward (2026-03-08) 09:00 local is 13:00Z, the previous week it was 14:00Z.
  const ny = { weekday: 7, send_time: '09:00', timezone: 'America/New_York' };
  const beforeDst = weeklyReportPeriod(Date.parse('2026-03-04T12:00:00Z'), ny);
  assert.equal(beforeDst.period_key, '2026-03-02');
  assert.equal(new Date(beforeDst.occurrence_at).toISOString(), '2026-03-08T13:00:00.000Z');
  const nextWeek = weeklyReportPeriod(Date.parse('2026-03-09T12:00:00Z'), ny);
  assert.equal(nextWeek.period_key, '2026-03-09');
  assert.equal(new Date(nextWeek.occurrence_at).toISOString(), '2026-03-15T13:00:00.000Z');
  // A nonexistent local wall-clock minute during the spring-forward gap is rejected instead of silently guessed.
  assert.throws(
    () => weeklyReportPeriod(Date.parse('2026-03-08T05:00:00Z'), { weekday: 7, send_time: '02:30', timezone: 'America/New_York' }),
    /invalid_delivery_weekly_report_settings/,
  );
});

test('weekly report schedule validation, deterministic whitelist template, empty state and length cap', () => {
  assert.deepEqual(normalizeWeeklyReportSchedule({}), {
    weekday: DELIVERY_WEEKLY_REPORT_DEFAULTS.weekday,
    send_time: DELIVERY_WEEKLY_REPORT_DEFAULTS.send_time,
    timezone: DELIVERY_WEEKLY_REPORT_DEFAULTS.timezone,
  });
  assert.throws(() => normalizeWeeklyReportSchedule({ weekday: 0 }), /invalid_delivery_weekly_report_settings/);
  assert.throws(() => normalizeWeeklyReportSchedule({ send_time: '9:00' }), /invalid_delivery_weekly_report_settings/);
  assert.throws(() => normalizeWeeklyReportSchedule({ timezone: 'Not/AZone' }), /invalid_delivery_weekly_report_settings/);

  const health = fixtureHealth();
  const input = { full_name: 'fixture/project-101', generated_at: '2026-12-21T01:00:00.000Z', health };
  const first = renderWeeklyReport(input);
  const second = renderWeeklyReport(input);
  assert.equal(first.empty, false);
  assert.equal(first.text, second.text);
  assert.ok(first.text.includes('交付效能周报 · fixture/project-101'));
  assert.ok(first.text.includes('2026-12-observability-v1'));
  assert.ok(first.text.includes('近 7 天（2026-12-14 ~ 2026-12-20）'));
  assert.ok(first.text.includes('新建 PR：12（默认分支打开 8，默认分支合并 5，其他分支合并 1，关闭未合并 2，关闭未合并率 16.67%）'));
  assert.ok(first.text.includes('审阅覆盖 80%；裸合并率 20%'));
  // Only the last 12 trend points are rendered, oldest two omitted.
  assert.ok(first.text.includes('week-03'));
  assert.ok(first.text.includes('week-14'));
  assert.ok(!first.text.includes('week-01：'));
  assert.ok(!first.text.includes('week-02：'));
  // Forbidden raw/private fields never leak even if present on the input projection fixture.
  for (const forbidden of ['SECRET-NOTE', 'SECRET-PATH', 'rework.ts', 'http://', 'https://', '#/', '.json', 'TOP-SECRET']) {
    assert.ok(!first.text.includes(forbidden), `unexpected forbidden text: ${forbidden}`);
  }

  const empty = renderWeeklyReport({ ...input, health: { ...health, observability: undefined } });
  assert.equal(empty.empty, true);
  assert.equal(empty.text, [
    '交付效能周报 · fixture/project-101',
    '生成时间：2026-12-21T01:00:00.000Z',
    '本周暂无交付效能观测数据',
  ].join('\n'));
  assert.ok(!/0 个|0%/.test(empty.text));

  const capped = truncateWeeklyReport('x'.repeat(100), 40);
  assert.ok(capped.length <= 40);
  assert.ok(capped.endsWith('…（内容过长，已截断）'));
  const longHealth = fixtureHealth({
    weekly_trend: Array.from({ length: 12 }, (_, i) => trendPoint(`very-long-week-label-${String(i).padStart(2, '0')}`)),
  });
  const rendered = renderWeeklyReport({ ...input, health: longHealth });
  assert.ok(rendered.text.length <= DELIVERY_WEEKLY_REPORT_DEFAULTS.max_message_chars);
});

test('weekly report outbox key, audit resource and protection carry only the project/period/config contract', () => {
  assert.equal(weeklyReportOutboxKey('101', '2026-12-21'), 'delivery-weekly:101:2026-12-21');
  assert.equal(weeklyReportAuditResource('101', '2026-12-21', 'outbox-1'), '101:2026-12-21:outbox-1');
  assert.equal(weeklyReportAuditResource('101', '2026-12-21', null), '101:2026-12-21:no-outbox');
  assert.deepEqual(weeklyReportProtection({
    repository_id: '101', chat_id: 'oc_group', binding_id: 'binding-1', period_key: '2026-12-21', config_revision: 3,
  }), {
    kind: 'delivery_weekly_report',
    project_id: '101',
    chat_id: 'oc_group',
    binding_id: 'binding-1',
    repository_id: '101',
    period_key: '2026-12-21',
    config_revision: 3,
  });
});

test('weekly report timezone validation cache ignores invalid timezones and enforces bounded LRU capacity', t => {
  clearWeeklyReportTimezoneCacheForTest();
  setWeeklyReportTimezoneCacheLimitForTest(3);
  t.after(() => {
    setWeeklyReportTimezoneCacheLimitForTest(null);
    clearWeeklyReportTimezoneCacheForTest();
  });

  // Invalid timezones never pollute or grow the cache.
  for (let i = 0; i < 50; i++) {
    assert.equal(isValidWeeklyReportTimezone(`Invalid/Zone_${i}`), false);
  }
  assert.equal(getWeeklyReportTimezoneCacheSizeForTest(), 0);

  // Valid timezones are bounded by the configured LRU ceiling.
  for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Europe/London', 'Asia/Tokyo']) {
    assert.equal(isValidWeeklyReportTimezone(tz), true);
  }
  assert.equal(getWeeklyReportTimezoneCacheSizeForTest(), 3);
});
