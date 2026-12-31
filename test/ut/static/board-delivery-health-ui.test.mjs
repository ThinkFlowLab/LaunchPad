import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadDeliveryView() {
  const src = readFileSync(new URL('../../../public-board/single-repo/static/delivery-view.js', import.meta.url), 'utf8');
  const win = {};
  vm.runInNewContext(src, { window: win, Date, Number, Math, String, Array, Set, Object, console }, { filename: 'delivery-view.js' });
  return { src, api: win.GSBDeliveryView };
}

function sampleDeliveryHealth(overrides = {}) {
  return {
    schema_version: 1,
    sampled_at: '2026-12-23T02:00:00Z',
    default_branch: 'main',
    health_status: 'breached',
    breaches: [
      { code: 'merge_p90_exceeded', severity: 'breach', label: '合入耗时 P90 越线', detail: '近 7 天 P90 为 80h，超过目标 72h' },
      { code: 'main_ci_red_exceeded', severity: 'breach', label: '默认分支 CI 持续红灯', detail: 'main 已红灯 3.5h' },
    ],
    quality: {
      merged_7d_default: 12,
      merged_30d_default: 40,
      reverts_7d_count: 1,
      reverts_7d_rate_per_1k: 83.3,
      reverts_30d_count: 2,
      reverts_30d_rate_per_1k: 50,
      baseline_revert_rate_per_1k: 12.5,
      fix_forward_30d_count: 3,
      incident_30d_count: 1,
      attention: true,
      breached: true,
    },
    velocity: {
      merged_7d_count: 12,
      merged_30d_count: 40,
      merged_window_count: 40,
      merge_time_p50_hours: 6.5,
      merge_time_p90_hours: 80.2,
      merge_time_window_p50_hours: 5.4,
      merge_time_window_p90_hours: 52.0,
      review_rounds_p95: 3,
      wait_for_approval_p50_hours: 2.1,
      merge_p90_target_hours: 72,
      breached: true,
    },
    nightly: {
      workflows: [{
        workflow_name: 'Nightly Core',
        is_primary: true,
        enabled: true,
        runs_7d_total: 7,
        runs_7d_passed: 5,
        pass_rate_7d: 71.4,
        distinct_days_7d: 7,
        consecutive_failures: 2,
        hours_since_last_run: 3.2,
        consecutive_failures_breached: true,
        stale_gap_breached: false,
        under_run_7d_breached: false,
        breached: true,
        regression_candidates_count: 2,
      }],
      primary: null,
      breached_count: 1,
      breached: true,
    },
    release: {
      cadence_days: 14,
      next_planned_release_at: '2026-12-20T00:00:00Z',
      last_release_tag: 'v1.4.0',
      last_release_at: '2026-12-01T00:00:00Z',
      overdue_days: 3,
      overdue_threshold_days: 2,
      breached: true,
    },
    guardrails: {
      high_risk_stale: { count: 2, sla_hours: 24, breached: true, pr_numbers: [42, 43] },
      open_conflicts: { open_non_draft_count: 5, conflicted_count: 2, conflict_ratio_pct: 40, target_pct: 20, breached: true, pr_numbers: [42, 44] },
      main_ci: { status: 'broken', broken_since: '2026-12-22T22:30:00Z', failing_workflows: ['Checks'], last_green_at: '2026-12-22T20:00:00Z', red_duration_hours: 3.5, sla_hours: 2, breached: true },
    },
    formal_approval: {
      report_only: true,
      merged_7d_count: 12,
      formal_approved_7d_count: 10,
      formal_approved_7d_rate_pct: 83.3,
      human_approved_7d_count: 8,
      human_approved_7d_rate_pct: 66.7,
      ai_approved_7d_count: 6,
      ai_approved_7d_rate_pct: 50,
      merged_window_count: 40,
      formal_approved_window_count: 35,
      formal_approved_window_rate_pct: 87.5,
      human_approved_window_count: 30,
      human_approved_window_rate_pct: 75,
      ai_approved_window_count: 20,
      ai_approved_window_rate_pct: 50,
      ai_only_window_count: 5,
      both_window_count: 15,
    },
    change_size_reference: {
      reference_only: true,
      sample_count: 40,
      median_changed_lines: 128,
      over_200_lines_pct: 27.5,
      median_changed_files: 4,
    },
    observability: {
      definitions_version: '2026-12-observability-v1',
      window: { from: '2026-11-23T02:00:00Z', to: '2026-12-23T02:00:00Z', days: 30 },
      funnel: {
        throughput_30d: { merge_from: '2026-10-24T00:00:00Z', merge_to: '2026-11-23T00:00:00Z', samples: 20, effective: 19, reverted: 1, revert_rate_per_1k: 50 },
        opened: 45,
        opened_default: 42,
        merged_default: 40,
        merged_other: 2,
        closed_unmerged: 3,
        closed_unmerged_rate_pct: 6.7,
        net_backlog_change: 2,
        human: { prs: 30, share_pct: 66.7, merged: 28, closed_unmerged: 2, adoption_rate_pct: 93.3, multi_round_prs: 10, multi_round_adoption_rate_pct: 90, median_changed_lines: 140, reverts: 1, revert_rate_per_1k: 35.7 },
        bot: { prs: 15, share_pct: 33.3, merged: 12, closed_unmerged: 1, adoption_rate_pct: 92.3, multi_round_prs: 4, multi_round_adoption_rate_pct: 75, median_changed_lines: 85, reverts: 0, revert_rate_per_1k: 0 },
      },
      wip: {
        open_total: 7,
        draft: 2,
        non_draft: 5,
        waiting_review: 2,
        waiting_author: 1,
        waiting_ci: 1,
        conflicted: 2,
        aging_buckets: { lt_24h: 2, d1_3: 3, d3_7: 1, gt_7d: 1 },
      },
      dwell: {
        draft_to_ready: { samples: 12, p50_hours: 1.5, p90_hours: 6.0 },
        ready_to_merge: { samples: 40, p50_hours: 5.4, p90_hours: 52.0 },
        ttfr: {
          samples: 38,
          p50_hours: 0.4,
          p90_hours: 4.2,
          within_30m_pct: 65.8,
          within_1h_pct: 78.9,
          working_hours: { samples: 26, p50_hours: 0.3, p90_hours: 2.5 },
          non_working_hours: { samples: 12, p50_hours: 0.8, p90_hours: 6.1 },
        },
        review_to_approval: { samples: 35, p50_hours: 2.3, p90_hours: 14.0 },
        approval_to_merge: { samples: 35, p50_hours: 0.9, p90_hours: 5.5 },
        review_rounds: { samples: 40, p50: 1, p95: 3 },
        changes_requested_rate_pct: 15.0,
        changes_requested_samples: 40,
      },
      conflicts: {
        open_non_draft: 5,
        conflicted: 2,
        open_conflict_ratio_pct: 40.0,
        ever_conflicted_merged_samples: 40,
        ever_conflicted_rate_pct: 22.5,
        resolution_count: { samples: 40, p50: 1, p90: 2 },
        hotspots_available: true,
        hotspots_count: 3,
      },
      quality_review: {
        merged_default_samples: 40,
        review_coverage_rate_pct: 95.0,
        bare_merge_rate_pct: 5.0,
        bare_merge_count: 2,
        formal_approved_rate_pct: 87.5,
        human_approved_rate_pct: 75.0,
        ai_approved_rate_pct: 50.0,
        short_term_rework_files_count: 4,
      },
      ai_review: {
        available: true,
        findings_total: 24,
        must_fix_total: 10,
        resolved_total: 20,
        must_fix_resolved_total: 9,
        dismissed_total: 2,
        resolution_rate_pct: 83.3,
        must_fix_resolution_rate_pct: 90.0,
        dismissed_rate_pct: 8.3,
        avg_blocking_per_pr: 0.6,
        merged_context_prs: 18,
      },
      issues: {
        available: true,
        opened: 14,
        closed: 12,
        open_backlog: 22,
        net_change: 2,
        response_coverage_pct: 92.9,
        ttfr: {
          samples: 13,
          p50_hours: 1.2,
          p90_hours: 8.0,
          within_30m_pct: 38.5,
          within_1h_pct: 53.8,
          working_hours: { samples: 9, p50_hours: 0.9, p90_hours: 4.5 },
          non_working_hours: { samples: 4, p50_hours: 2.1, p90_hours: 10.0 },
        },
        close_cycle: { samples: 12, p50_hours: 36.0, p90_hours: 144.0 },
        lead_time: { samples: 10, p50_hours: 42.0, p90_hours: 168.0 },
        waiting_human_avg_hours: 5.5,
        waiting_human_p90_hours: 18.0,
        by_type: {
          available: true,
          label_coverage_pct: 100,
          uncollected_count: 0,
          feature: {
            opened: 6,
            closed: 5,
            open_backlog: 10,
            net_change: 1,
            response_coverage_pct: 83.3,
            ttfr: { samples: 5, p50_hours: 2.0, p90_hours: 10.0, within_30m_pct: 20, within_1h_pct: 40, working_hours: { samples: 3, p50_hours: 1.5, p90_hours: 6.0 }, non_working_hours: { samples: 2, p50_hours: 3.0, p90_hours: 10.0 } },
            close_cycle: { samples: 5, p50_hours: 48.0, p90_hours: 144.0 },
            lead_time: { samples: 4, p50_hours: 54.0, p90_hours: 168.0 },
            waiting_human_avg_hours: 6.0,
            waiting_human_p90_hours: 18.0,
          },
          bug: {
            opened: 5,
            closed: 5,
            open_backlog: 7,
            net_change: 0,
            response_coverage_pct: 100.0,
            ttfr: { samples: 5, p50_hours: 0.8, p90_hours: 3.5, within_30m_pct: 60, within_1h_pct: 80, working_hours: { samples: 4, p50_hours: 0.6, p90_hours: 2.5 }, non_working_hours: { samples: 1, p50_hours: 1.4, p90_hours: 3.5 } },
            close_cycle: { samples: 5, p50_hours: 18.0, p90_hours: 48.0 },
            lead_time: { samples: 4, p50_hours: 22.0, p90_hours: 60.0 },
            waiting_human_avg_hours: 3.5,
            waiting_human_p90_hours: 8.0,
          },
        },
      },
      ci_gate: {
        available: true,
        first_pass_rate_pct: 84.0,
        rerun_waste_rate_pct: 12.0,
        duration: { samples: 50, p50_hours: 0.25, p90_hours: 0.6 },
        runs: 50,
        queue_exit_rate_pct: null,
        queue_exit_available: false,
      },
      ai_roi: {
        non_working_share_pct: 41.2,
        non_working_samples: 17,
      },
      notes: ['口径说明示例：仅统计已采集到的聚合计数与比率。'],
    },
    weekly_trend: [
      {
        week_start: '2026-12-07',
        merged_count: 10,
        opened_count: 12,
        merge_p50_hours: 4.5,
        merge_p90_hours: 18.0,
        ttfr_p50_hours: 0.5,
        ttfr_p90_hours: 2.4,
        reverts_count: 0,
        revert_rate_per_1k: 0,
        fix_forward_count: 1,
        conflict_ratio_pct: 10.0,
        ever_conflicted_rate_pct: 20.0,
        review_coverage_rate_pct: 90.0,
        formal_approved_rate_pct: 85.0,
        bare_merge_rate_pct: 0,
        ai_resolution_rate_pct: 82.0,
        ai_dismissed_rate_pct: 6.0,
        ci_first_pass_rate_pct: 88.0,
        ci_rerun_rate_pct: 12.0,
        ci_duration_p50_hours: 0.22,
        issue_created_count: 4,
        issue_closed_count: 3,
        issue_close_p50_hours: 24.0,
      },
      {
        week_start: '2026-12-14',
        merged_count: 12,
        opened_count: 14,
        merge_p50_hours: null,
        merge_p90_hours: null,
        ttfr_p50_hours: 0.4,
        ttfr_p90_hours: 3.1,
        reverts_count: 1,
        revert_rate_per_1k: 83.3,
        fix_forward_count: 2,
        conflict_ratio_pct: 25.0,
        ever_conflicted_rate_pct: 33.3,
        review_coverage_rate_pct: 91.7,
        formal_approved_rate_pct: 83.3,
        bare_merge_rate_pct: 8.3,
        ai_resolution_rate_pct: 85.0,
        ai_dismissed_rate_pct: 5.0,
        ci_first_pass_rate_pct: 80.0,
        ci_rerun_rate_pct: 20.0,
        ci_duration_p50_hours: 0.28,
        issue_created_count: 5,
        issue_closed_count: 6,
        issue_close_p50_hours: 30.0,
      },
    ],
    ...overrides,
  };
}

test('single-repo public board keeps 4 built-in tabs and delegates per-tab delivery rendering to delivery-view.js', () => {
  const appSrc = readFileSync(new URL('../../../public-board/single-repo/static/app.js', import.meta.url), 'utf8');
  const htmlSrc = readFileSync(new URL('../../../public-board/single-repo/static/index.html', import.meta.url), 'utf8');
  assert.ok(appSrc.includes('./data/delivery-health.json'));
  assert.ok(appSrc.includes('GSBDeliveryView?.renderOverview'));
  assert.ok(appSrc.includes('GSBDeliveryView?.renderIssues'));
  assert.ok(appSrc.includes('GSBDeliveryView?.renderPrs'));
  assert.ok(appSrc.includes('GSBDeliveryView?.renderCi'));
  assert.ok(appSrc.includes('GSBDeliveryView?.bindCharts'));
  assert.ok(appSrc.includes('public-board-delivery-ci'));
  assert.ok(
    appSrc.includes("if (STATE.deliveryWindow === activeWin && STATE.deliveryError) {\n              STATE.deliveryError = null;\n              shouldRenderTabs = true;\n            }"),
    'background poll clears stale deliveryError and re-renders on recovery',
  );
  assert.ok(
    appSrc.includes("if (STATE.deliveryWindow === '7d' && STATE.deliveryError) {\n              STATE.deliveryError = null;\n              shouldRenderTabs = true;\n            }"),
    'background 7d poll clears stale deliveryError and re-renders on recovery',
  );
  assert.ok(!appSrc.includes('function renderDeliveryObservability'), 'legacy overview dump replaced by per-tab delivery-view.js');
  assert.ok(!htmlSrc.includes('data-tab="delivery"'), 'keeps existing 4 built-in tabs without a 5th tab');
  assert.ok(!htmlSrc.includes('id="tab-delivery"'), 'keeps existing 4 built-in tab panels');
  assert.ok(htmlSrc.includes('./delivery-view.js'));
  assert.doesNotThrow(() => new vm.Script(appSrc));
});

test('GSBDeliveryView renders integrated views across all 4 tabs, interactive SVG charts, proportional funnel, and strict redaction', () => {
  const { src, api } = loadDeliveryView();
  assert.doesNotThrow(() => new vm.Script(src));
  assert.deepEqual(Array.from(api.WINDOWS, (w) => w.key), ['7d', '30d', '90d', '180d']);
  assert.equal(api.PR_TREND_METRICS.length, 6);
  assert.equal(api.CI_TREND_METRICS.length, 2);

  // Nice axis scale produces clean rounded ticks.
  assert.deepEqual({ ...api.niceScale(35, 'hours', 4) }, { max: 48, step: 12 });
  assert.deepEqual({ ...api.niceScale(88, 'pct', 4) }, { max: 100, step: 25 });

  // Strict redaction boundary check on source code: never reads sensitive fields or drill-down/export APIs.
  for (const [label, pattern] of [
    ['author_login', /\bauthor_login\b/],
    ['authorLogin', /\bauthorLogin\b/],
    ['task_id', /\btask_id\b/],
    ['.title', /\.title\b/],
    ['.body', /\.body\b/],
    ['.path', /\.path\b/],
    ['cost_by_currency', /\bcost_by_currency\b/],
    ['pr_numbers', /\bpr_numbers\b/],
    ['.hotspots', /\.hotspots(?![_A-Za-z0-9])/],
    ['short_term_rework_files', /\.short_term_rework_files(?![_A-Za-z0-9])/],
    ['.oldest', /\.oldest\b/],
    ['regression_candidates', /\.regression_candidates(?![_A-Za-z0-9])/],
  ]) {
    assert.ok(!pattern.test(src), `delivery-view.js must not reference ${label}`);
  }

  const dh = sampleDeliveryHealth();
  const baseOpts = {
    window: '30d',
    loadedWindow: '30d',
    enabledTabs: new Set(['overview', 'issues', 'prs', 'ci']),
  };

  // 1. Overview (#overview) — quality tile aligns with selected window (7d / 30d / 90d / 180d).
  const ovHtml = api.renderOverview(dh, baseOpts);
  for (const marker of [
    'public-board-overview-delivery',
    'public-board-delivery-window-7d',
    'public-board-delivery-window-30d',
    'public-board-delivery-window-90d',
    'public-board-delivery-window-180d',
    'public-board-delivery-headline',
    'public-board-headline-ready_to_merge',
    'public-board-headline-review_round_trip',
    'public-board-headline-ai_review_dismissal',
    'public-board-headline-ci_first_pass',
    'public-board-delivery-overview',
    'public-board-overview-quality',
    '近 30 天合入后质量稳定',
    'public-board-overview-delivery-trend',
    'public-board-overview-trend-svg',
    'public-board-observability-notes',
    'data-dv-hit-x',
    'trend-cross',
    '满 30 天有效',
  ]) {
    assert.ok(ovHtml.includes(marker), `overview html should include ${marker}`);
  }
  assert.ok(!ovHtml.includes('public-board-observability-funnel'), 'overview must not dump full PR funnel table');
  assert.ok(!ovHtml.includes('public-board-observability-dwell'), 'overview must not dump full PR dwell funnel');
  assert.ok(!ovHtml.includes('#42'), 'overview must not render raw PR numbers');

  // Verify overview quality tile tracks 7d / 30d / 90d rates and tones consistently.
  const dhWindowDiff = sampleDeliveryHealth({
    quality: {
      merged_7d_default: 10,
      merged_30d_default: 40,
      reverts_7d_count: 0,
      reverts_7d_rate_per_1k: 0,
      reverts_30d_count: 1,
      reverts_30d_rate_per_1k: 25.0,
      baseline_revert_rate_per_1k: 10.0,
      fix_forward_30d_count: 2,
      incident_30d_count: 0,
      attention: true,
      breached: false,
    },
  });
  const ov7 = api.renderOverview(dhWindowDiff, { ...baseOpts, window: '7d', loadedWindow: '7d' });
  assert.ok(ov7.includes('近 7 天合入后质量稳定'));
  assert.match(ov7, /class="tile warn" data-testid="public-board-overview-quality"[\s\S]*?0\.0‰/);
  const ov30 = api.renderOverview(dhWindowDiff, { ...baseOpts, window: '30d', loadedWindow: '30d' });
  assert.ok(ov30.includes('近 30 天合入后质量稳定'));
  assert.match(ov30, /class="tile bad" data-testid="public-board-overview-quality"[\s\S]*?25\.0‰/);
  const ov90 = api.renderOverview(dhWindowDiff, { ...baseOpts, window: '90d', loadedWindow: '90d' });
  assert.ok(ov90.includes('近 90 天合入后质量稳定'));
  assert.match(ov90, /class="tile bad" data-testid="public-board-overview-quality"[\s\S]*?25\.0‰/);
  // Legacy snapshot without observability on 90d falls back explicitly to 7d label instead of mislabeling.
  const dhLegacy90 = sampleDeliveryHealth({ quality: dhWindowDiff.quality });
  delete dhLegacy90.observability;
  const ovLegacy90 = api.renderOverview(dhLegacy90, { ...baseOpts, window: '90d', loadedWindow: '90d' });
  assert.ok(ovLegacy90.includes('近 7 天合入后质量稳定'));

  // 2. Issue (#issues)
  const issHtml = api.renderIssues(dh, baseOpts);
  for (const marker of [
    'public-board-delivery-issues',
    'public-board-observability-issues',
    'public-board-observability-issues-by-type',
    '总计',
    'Feature',
    'Bug',
    'public-board-issues-delivery-trend',
    'public-board-issues-trend-svg',
    '首次响应覆盖率',
    'Issue 首次响应（TTFR）',
    'Issue 关闭周期',
    'Issue Lead Time',
    '等待人工决策',
  ]) {
    assert.ok(issHtml.includes(marker), `issues html should include ${marker}`);
  }
  const dhNoByType = sampleDeliveryHealth();
  delete dhNoByType.observability.issues.by_type;
  assert.ok(!api.renderIssues(dhNoByType, baseOpts).includes('public-board-observability-issues-by-type'));

  // Pre-upgrade uncollected labels (by_type.available === false) must render '—' (never '0') and explain pending backfill.
  const dhUncollected = sampleDeliveryHealth();
  dhUncollected.observability.issues.by_type = {
    available: false,
    label_coverage_pct: 0,
    uncollected_count: 22,
    feature: { opened: null, closed: null, open_backlog: null, net_change: null, response_coverage_pct: null, ttfr: { samples: 0, p50_hours: null, p90_hours: null }, close_cycle: { samples: 0, p50_hours: null, p90_hours: null }, lead_time: { samples: 0, p50_hours: null, p90_hours: null }, waiting_human_avg_hours: null, waiting_human_p90_hours: null },
    bug: { opened: null, closed: null, open_backlog: null, net_change: null, response_coverage_pct: null, ttfr: { samples: 0, p50_hours: null, p90_hours: null }, close_cycle: { samples: 0, p50_hours: null, p90_hours: null }, lead_time: { samples: 0, p50_hours: null, p90_hours: null }, waiting_human_avg_hours: null, waiting_human_p90_hours: null },
  };
  const uncollectedHtml = api.renderIssues(dhUncollected, baseOpts);
  assert.ok(uncollectedHtml.includes('public-board-observability-issues-by-type-note'));
  assert.ok(uncollectedHtml.includes('类型标签尚未完成回填采集（待回填 22 项）'));
  assert.match(uncollectedHtml, /<td>Feature<\/td>\s*<td class="num">—<\/td>\s*<td class="num">—<\/td>\s*<td class="num">—<\/td>/);
  assert.match(uncollectedHtml, /<td>Bug<\/td>\s*<td class="num">—<\/td>\s*<td class="num">—<\/td>\s*<td class="num">—<\/td>/);

  // Partial label coverage explicitly discloses coverage percentage and remaining uncollected count.
  const dhPartial = sampleDeliveryHealth();
  dhPartial.observability.issues.by_type.label_coverage_pct = 75.0;
  dhPartial.observability.issues.by_type.uncollected_count = 3;
  const partialHtml = api.renderIssues(dhPartial, baseOpts);
  assert.ok(partialHtml.includes('类型标签已覆盖 75.0%（另有 3 项历史 Issue 标签待回填'));

  // 3. PR (#prs)
  const prsHtml = api.renderPrs(dh, { ...baseOpts, prTrendMetric: 'merge_time' });
  for (const marker of [
    'public-board-delivery-prs',
    'public-board-observability-funnel',
    'public-board-observability-funnel-table',
    'public-board-observability-dwell',
    'public-board-dwell-bar',
    'public-board-dwell-funnel',
    'public-board-dwell-stage-draft_to_ready',
    'public-board-dwell-stage-ttfr',
    'public-board-dwell-stage-review_to_approval',
    'public-board-dwell-stage-approval_to_merge',
    'public-board-observability-aging',
    'public-board-observability-conflicts',
    'public-board-observability-quality',
    'public-board-observability-ai',
    'public-board-prs-delivery-trend',
    'public-board-prs-trend-svg',
    '非作者正式批准占比（只报数）',
    '满 30 天有效合入',
  ]) {
    assert.ok(prsHtml.includes(marker), `prs html should include ${marker}`);
  }
  assert.ok(!prsHtml.includes('#42') && !prsHtml.includes('#44'), 'PR guardrails must stay count-only without PR numbers');

  // All 6 PR trend metrics render clean SVGs.
  for (const m of api.PR_TREND_METRICS) {
    const html = api.renderPrs(dh, { ...baseOpts, prTrendMetric: m.key });
    assert.ok(html.includes(`data-metric="${m.key}"`), `PR metric ${m.key} active`);
    assert.ok(html.includes('public-board-prs-trend-svg'), `PR metric ${m.key} renders SVG`);
  }

  // Interactive series hiding via hiddenSeries keeps SVG valid and updates aria-pressed.
  const hiddenSet = new Set(['merge_p90_hours']);
  const toggledPrHtml = api.renderPrs(dh, {
    ...baseOpts,
    prTrendMetric: 'merge_time',
    hiddenSeries: { 'prs-weekly-merge_time': hiddenSet },
  });
  assert.ok(toggledPrHtml.includes('data-dv-series-key="merge_p90_hours" aria-pressed="false"'));
  assert.ok(toggledPrHtml.includes('data-dv-series-key="merge_p50_hours" aria-pressed="true"'));

  // 4. CI (#ci)
  const ciHtml = api.renderCi(dh, { ...baseOpts, ciTrendMetric: 'pass_rate' });
  for (const marker of [
    'public-board-delivery-ci-gate',
    'public-board-observability-ci-gate',
    'public-board-ci-delivery-trend',
    'public-board-ci-trend-svg',
    '首次通过率',
    '重跑浪费率',
    '门禁耗时',
    '合并队列出队率',
  ]) {
    assert.ok(ciHtml.includes(marker), `ci html should include ${marker}`);
  }
  const ciDurHtml = api.renderCi(dh, { ...baseOpts, ciTrendMetric: 'duration' });
  assert.ok(ciDurHtml.includes('data-metric="duration"'));

  // 5. Legacy snapshot without observability stays explicitly unknown across all 4 tabs (never zero-filled).
  const legacy = sampleDeliveryHealth();
  delete legacy.observability;
  delete legacy.weekly_trend;
  const legacyOv = api.renderOverview(legacy, { window: '7d', loadedWindow: '7d' });
  assert.ok(legacyOv.includes('data-observability="missing"'));
  assert.ok(legacyOv.includes('public-board-observability-empty'));
  assert.ok(legacyOv.includes('不做 0 值填充'));
  assert.ok(legacyOv.includes('public-board-delivery-overview'), 'overview preserves core health summary tiles');
  assert.ok(!legacyOv.includes('public-board-delivery-headline'));
  assert.ok(api.renderIssues(legacy, { window: '7d', loadedWindow: '7d' }).includes('public-board-observability-empty'));
  assert.ok(api.renderPrs(legacy, { window: '7d', loadedWindow: '7d' }).includes('public-board-observability-empty'));
  assert.ok(api.renderCi(legacy, { window: '7d', loadedWindow: '7d' }).includes('public-board-observability-empty'));
});
