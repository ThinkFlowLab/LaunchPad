import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const walk = (node, visit) => {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
};
const textOf = (node) => {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
};
const findByTestId = (node, id) => {
  let hit = null;
  walk(node, cur => { if (!hit && cur.dataset?.testid === id) hit = cur; });
  return hit;
};

const sampleDeliverySnapshot = {
  repository_id: '101',
  full_name: 'acme/app',
  default_branch: 'main',
  window: '7d',
  sampled_at: '2026-12-12T12:00:00.000Z',
  health_status: 'breached',
  breaches: [
    { code: 'main_ci_red_exceeded', severity: 'breach', label: '默认分支 CI 持续红灯', detail: 'main 已持续红灯 3.5h（阈值 > 2h）' },
    { code: 'high_risk_pr_stale', severity: 'breach', label: '高风险 PR 滞留超时', detail: '1 条高风险敏感开放 PR 滞留超 24h' },
  ],
  settings: {
    merge_p90_target_hours: 72,
    conflict_ratio_target_pct: 20,
    high_risk_sla_hours: 24,
    main_ci_red_sla_hours: 2,
    release_cadence_days: 14,
    next_planned_release_at: null,
    high_risk_patterns: [],
  },
  quality: {
    merged_7d_default: 10,
    merged_30d_default: 40,
    reverts_7d_count: 1,
    reverts_7d_rate_per_1k: 100,
    reverts_30d_count: 2,
    reverts_30d_rate_per_1k: 50,
    baseline_revert_rate_per_1k: 20,
    fix_forward_30d_count: 3,
    incident_30d_count: 0,
    attention: true,
    breached: true,
  },
  velocity: {
    merged_7d_count: 10,
    merged_30d_count: 40,
    merged_window_count: 10,
    merge_time_p50_hours: 12.5,
    merge_time_p90_hours: 54.0,
    merge_time_window_p50_hours: 12.5,
    merge_time_window_p90_hours: 54.0,
    review_rounds_p95: 3,
    wait_for_approval_p50_hours: 4.5,
    merge_p90_target_hours: 72,
    breached: false,
  },
  nightly: {
    workflows: [
      {
        workflow_path: '.github/workflows/nightly.yml',
        workflow_name: 'Nightly Core',
        is_primary: true,
        enabled: true,
        runs_7d_total: 7,
        runs_7d_passed: 5,
        pass_rate_7d: 71.4,
        distinct_days_7d: 7,
        consecutive_failures: 2,
        last_run_id: 99,
        last_run_conclusion: 'failure',
        last_run_at: '2026-12-12T10:00:00.000Z',
        last_success_at: '2026-12-10T10:00:00.000Z',
        hours_since_last_run: 2,
        consecutive_failures_breached: true,
        stale_gap_breached: false,
        under_run_7d_breached: false,
        breached: true,
        regression_candidates: [],
      },
    ],
    primary: null,
    breached_count: 1,
    breached: true,
  },
  release: {
    cadence_days: 14,
    next_planned_release_at: null,
    last_release_tag: 'v1.4.0',
    last_release_at: '2026-11-20T00:00:00.000Z',
    overdue_days: 8,
    overdue_threshold_days: 2,
    breached: true,
  },
  guardrails: {
    high_risk_stale: {
      count: 1,
      sla_hours: 24,
      breached: true,
      pr_numbers: [42],
      items: [{ pr_number: 42, title: 'ci: release script', age_hours: 31.2, high_risk_reasons: ['CI/工作流配置: .github/workflows/release.yml'] }],
    },
    open_conflicts: {
      open_non_draft_count: 4,
      conflicted_count: 1,
      conflict_ratio_pct: 25,
      target_pct: 20,
      breached: true,
      pr_numbers: [42],
      items: [],
    },
    main_ci: {
      status: 'broken',
      broken_since: '2026-12-12T08:30:00.000Z',
      failing_workflows: ['Unit Checks'],
      last_green_at: '2026-12-12T06:00:00.000Z',
      red_duration_hours: 3.5,
      sla_hours: 2,
      breached: true,
    },
  },
  formal_approval: {
    report_only: true,
    merged_7d_count: 10,
    formal_approved_7d_count: 8,
    formal_approved_7d_rate_pct: 80,
    human_approved_7d_count: 6,
    human_approved_7d_rate_pct: 60,
    ai_approved_7d_count: 3,
    ai_approved_7d_rate_pct: 30,
  },
  change_size_reference: {
    reference_only: true,
    sample_count: 10,
    median_changed_lines: 185,
    over_200_lines_pct: 40,
    median_changed_files: 5,
  },
  backfill: {
    status: 'completed',
    lookback_days: 180,
    scanned_prs: 120,
    attributed_outcomes: 4,
    finished_at: '2026-12-12T01:00:00.000Z',
    last_error: null,
  },
  weekly_trend: [
    { week_start: '2026-11-30', merged_count: 8, merge_p50_hours: 10, merge_p90_hours: 40, reverts_count: 0, revert_rate_per_1k: 0, fix_forward_count: 1 },
    { week_start: '2026-12-07', merged_count: 10, merge_p50_hours: 12.5, merge_p90_hours: 54, reverts_count: 1, revert_rate_per_1k: 100, fix_forward_count: 2 },
  ],
};

test('console delivery health dashboard renders 3 goals, 3 guardrails, report-only formal approvals, and weekly trend SVG', async () => {
  const calls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path, body) => {
    calls.push({ method, path, body });
    if (path.includes('/pr-metrics/attributions')) return [200, { attributions: [], total: 0 }];
    if (path.includes('/pr-metrics/settings') && (method === 'PUT' || method === 'PATCH')) return [200, { ok: true, snapshot: sampleDeliverySnapshot }];
    return [200, {}];
  });
  const win = page.run('window');

  const ctrl = win.createDeliveryHealthDashboard({
    repositoryId: '101',
    initialData: sampleDeliverySnapshot,
    canConfigure: true,
  });

  const fullText = textOf(ctrl.section);
  assert.ok(fullText.includes('PR 交付效能与质量健康'));
  assert.ok(fullText.includes('100.0‰'));
  assert.ok(fullText.includes('Nightly Core'));
  assert.ok(fullText.includes('连红 2 次'));
  assert.ok(fullText.includes('仅客观观测 · 不设硬指标'));
  assert.ok(fullText.includes('人类正式批准 60.0%'));
  assert.ok(fullText.includes('AI 正式批准 30.0%'));
  assert.ok(fullText.includes('严') || fullText.includes('排除 COMMENTED 与 DISMISSED'));
  assert.ok(findByTestId(ctrl.section, 'delivery-health-trend'));
  assert.ok(findByTestId(ctrl.section, 'delivery-breach-banner'));

  // Clicking settings toggle reveals settings form
  const cfgToggle = findByTestId(ctrl.section, 'delivery-settings-toggle');
  assert.ok(cfgToggle);
  cfgToggle.click();
  await settle();
  assert.ok(findByTestId(ctrl.section, 'delivery-settings-form'));
});

test('delivery health dashboard distinguishes backfill pause reasons and allows retrying blocked backfill', async () => {
  const calls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path, body) => {
    calls.push({ method, path, body });
    if (path.includes('/pr-metrics/backfill') && method === 'POST') return [200, { job: { status: 'pending' } }];
    if (path.includes('/pr-metrics/overview')) {
      return [200, {
        ...sampleDeliverySnapshot,
        backfill: { status: 'running', pause_reason: null, lookback_days: 180, scanned_prs: 0, attributed_outcomes: 0, finished_at: null, last_error: null },
      }];
    }
    return [200, {}];
  });
  const win = page.run('window');

  // 1. Permission-blocked paused job must NOT say waiting for quota; must show permission label, error detail, and retry button
  const ctrl = win.createDeliveryHealthDashboard({
    repositoryId: '101',
    initialData: {
      ...sampleDeliverySnapshot,
      backfill: {
        status: 'paused',
        pause_reason: 'permission',
        lookback_days: 180,
        scanned_prs: 0,
        attributed_outcomes: 0,
        finished_at: null,
        last_error: 'github_permission_graphql: Resource not accessible by integration',
      },
    },
    canConfigure: true,
  });

  const badgeEl = findByTestId(ctrl.section, 'delivery-backfill-badge');
  assert.ok(badgeEl);
  assert.ok(textOf(badgeEl).includes('缺少 GitHub 读取权限'));
  assert.ok(!textOf(badgeEl).includes('等待配额恢复'));

  const noticeEl = findByTestId(ctrl.section, 'delivery-backfill-notice');
  assert.ok(noticeEl);
  assert.ok(textOf(noticeEl).includes('Resource not accessible by integration'));

  const retryBtn = findByTestId(ctrl.section, 'delivery-backfill-retry');
  assert.ok(retryBtn);
  retryBtn.click();
  await settle();
  assert.ok(calls.some(c => c.method === 'POST' && c.path.includes('/api/repositories/101/pr-metrics/backfill')));

  // 2. Yielding between pages shows batch progress badge and NO error notice
  ctrl.update({
    ...sampleDeliverySnapshot,
    backfill: { status: 'paused', pause_reason: 'yielding', lookback_days: 180, scanned_prs: 200, attributed_outcomes: 1, finished_at: null, last_error: null },
  });
  assert.ok(textOf(findByTestId(ctrl.section, 'delivery-backfill-badge')).includes('历史基线分批回填中 (200 PR)'));
  assert.equal(findByTestId(ctrl.section, 'delivery-backfill-notice'), null);

  // 3. Rate-limited pause accurately shows waiting for quota
  ctrl.update({
    ...sampleDeliverySnapshot,
    backfill: { status: 'paused', pause_reason: 'rate_limited', lookback_days: 180, scanned_prs: 50, attributed_outcomes: 0, finished_at: null, last_error: 'github_rate_limited: quota exhausted' },
  });
  assert.ok(textOf(findByTestId(ctrl.section, 'delivery-backfill-badge')).includes('等待配额恢复） (50 PR)'));
  assert.ok(findByTestId(ctrl.section, 'delivery-backfill-notice'));

  // 4. Legacy paused row without pause_reason field still classifies github_permission_graphql as permission
  ctrl.update({
    ...sampleDeliverySnapshot,
    backfill: { status: 'paused', lookback_days: 180, scanned_prs: 0, attributed_outcomes: 0, finished_at: null, last_error: 'github_permission_graphql' },
  });
  assert.ok(textOf(findByTestId(ctrl.section, 'delivery-backfill-badge')).includes('缺少 GitHub 读取权限'));
});

test('createDeliveryMetricsTabController loads standalone delivery metrics view with permissions and tab badge', async () => {
  const badges = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (_method, path) => {
    if (path.startsWith('/api/repositories/101/pr-metrics/overview')) {
      return [200, {
        ...sampleDeliverySnapshot,
        timeseries: sampleDeliverySnapshot.weekly_trend,
        permissions: { can_configure: true, can_write_tasks: true },
      }];
    }
    return [200, {}];
  });
  const win = page.run('window');
  const container = win.document.createElement('section');
  container.isConnected = true;

  const tabCtrl = win.createDeliveryMetricsTabController({
    repositoryId: '101',
    container,
    alive: () => true,
    onDeliveryBadge: st => badges.push(st),
  });
  await tabCtrl.loadFull();
  await settle();

  assert.deepEqual(badges, ['breached']);
  assert.ok(findByTestId(container, 'delivery-health-dashboard'));
  assert.ok(findByTestId(container, 'delivery-settings-toggle'));
  assert.ok(findByTestId(container, 'delivery-health-trend'));
  const txt = textOf(container);
  assert.ok(txt.includes('核心交付目标'));
  assert.ok(txt.includes('实时护栏'));
  assert.ok(txt.includes('客观观测与趋势'));
});

test('collaboration workbench renders top delivery guardrails strip and high-risk/conflict badges on review cards', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/workbench.js'], (method, path) => {
    if (path.startsWith('/api/repositories/101/workbench')) {
      return [200, {
        repository: { id: '101', full_name: 'acme/app', enabled: true },
        can_write_tasks: true,
        revision: 'rev1',
        counts: { decisions: 0, human_reviews: 1, bot_prs_ready: 1, human_prs_reviewed: 0, running: 0, queued: 0, slots: 2, blockers: 0 },
        decisions: [],
        human_reviews: {
          bot_prs: [
            {
              id: 'pr:101:42', repository_id: '101', full_name: 'acme/app', number: 42,
              title: 'ci: release script', url: 'https://github.com/acme/app/pull/42', is_bot_pr: true,
              status: 'ready_for_human_review', review_tier: 'ci_passed', workflows_touched: true,
              is_high_risk: true, high_risk_stale: true, high_risk_sla_hours: 24, age_hours: 31.2,
              high_risk_reasons: ['CI/工作流配置: .github/workflows/release.yml'],
              has_conflict: true, mergeable_state: 'dirty',
            },
          ],
          human_prs: [],
        },
        running: [],
        queued: [],
        queued_total: 0,
        recent_activity: { items: [], counts: {}, total: 0, has_more: false },
        blockers: [],
        blockers_total: 0,
        delivery_guardrails: sampleDeliverySnapshot.guardrails,
      }];
    }
    return [200, {}];
  });
  const win = page.run('window');

  const container = win.document.createElement('div');
  container.isConnected = true;
  const ctrl = win.createCollaborationWorkbenchController({
    repositoryId: '101',
    container,
    alive: () => true,
  });
  await ctrl.loadFull();
  await settle();

  const guardBar = findByTestId(container, 'workbench-delivery-guardrails');
  assert.ok(guardBar, 'top delivery guardrails strip should render on collaboration board');
  const guardText = textOf(guardBar);
  assert.ok(guardText.includes('红灯 3.5h'));
  assert.ok(guardText.includes('1 个滞留告警'));
  assert.ok(guardText.includes('25%'));

  const boardText = textOf(container);
  assert.ok(boardText.includes('高风险滞留 >24h'));
  assert.ok(boardText.includes('有合并冲突'));
});

const sampleObservability = {
  definitions_version: '2026-12-01',
  window: { from: '2026-12-05T00:00:00.000Z', to: '2026-12-12T12:00:00.000Z', days: 7 },
  funnel: {
    opened: 12, opened_default: 11, merged_default: 10, merged_other: 1, closed_unmerged: 2,
    closed_unmerged_rate_pct: 14.3, net_backlog_change: 0,
    human: { prs: 8, share_pct: 66.7, merged: 6, closed_unmerged: 2, adoption_rate_pct: 75, multi_round_prs: 3, multi_round_adoption_rate_pct: 66.7, median_changed_lines: 180, reverts: 1, revert_rate_per_1k: 166.7 },
    bot: { prs: 4, share_pct: 33.3, merged: 4, closed_unmerged: 0, adoption_rate_pct: 100, multi_round_prs: 1, multi_round_adoption_rate_pct: 100, median_changed_lines: 90, reverts: 0, revert_rate_per_1k: 0 },
  },
  wip: {
    open_total: 5, draft: 1, non_draft: 4, waiting_review: 2, waiting_author: 1, waiting_ci: 1, conflicted: 1,
    aging_buckets: { lt_24h: 1, d1_3: 2, d3_7: 1, gt_7d: 1 },
    oldest: [
      { pr_number: 42, title: 'ci: rotate release workflow', age_hours: 30, is_draft: false, is_bot_pr: false, author_login: 'dev-alice', mergeable_state: 'dirty', waiting_on: 'conflict', review_rounds: 2, latest_ai_review_verdict: 'must_fix' },
      { pr_number: 43, title: 'feat: add export', age_hours: 200, is_draft: false, is_bot_pr: true, author_login: 'bot', mergeable_state: 'clean', waiting_on: 'review', review_rounds: 1, latest_ai_review_verdict: null },
    ],
  },
  dwell: {
    draft_to_ready: { samples: 4, p50_hours: 2, p90_hours: 6 },
    ready_to_merge: { samples: 10, p50_hours: 12.5, p90_hours: 54 },
    ttfr: {
      samples: 8, p50_hours: 1.5, p90_hours: 4, within_30m_pct: 62.5, within_1h_pct: 87.5,
      working_hours: { samples: 5, p50_hours: 1.2, p90_hours: 3 },
      non_working_hours: { samples: 3, p50_hours: 2.2, p90_hours: 5 },
    },
    review_to_approval: { samples: 7, p50_hours: 8, p90_hours: 20 },
    approval_to_merge: { samples: 6, p50_hours: 1, p90_hours: 3 },
    review_rounds: { samples: 10, p50: 2, p95: 4 },
    changes_requested_rate_pct: 20,
    changes_requested_samples: 10,
  },
  conflicts: {
    open_non_draft: 4, conflicted: 1, open_conflict_ratio_pct: 25,
    ever_conflicted_merged_samples: 10, ever_conflicted_rate_pct: 20,
    resolution_count: { samples: 10, p50: 1, p90: 3 },
    hotspots: [
      { path: 'src/app.ts', pr_count: 3, concurrent_pr_count: 2, conflicted_pr_count: 2 },
      { path: 'src/index.ts', pr_count: 2, concurrent_pr_count: 1, conflicted_pr_count: 1 },
    ],
    hotspots_available: true,
  },
  quality_review: {
    merged_default_samples: 10, review_coverage_rate_pct: 80, bare_merge_rate_pct: 20, bare_merge_count: 2,
    formal_approved_rate_pct: 80, human_approved_rate_pct: 60, ai_approved_rate_pct: 30, short_term_rework_files: [],
  },
  ai_review: {
    available: true, findings_total: 10, must_fix_total: 4, resolved_total: 7, must_fix_resolved_total: 3,
    dismissed_total: 1, resolution_rate_pct: 70, must_fix_resolution_rate_pct: 75, dismissed_rate_pct: 10,
    avg_blocking_per_pr: 0.4, merged_context_prs: 10,
  },
  issues: {
    available: true, opened: 6, closed: 5, open_backlog: 3, net_change: 1, response_coverage_pct: 83.3,
    ttfr: { samples: 5, p50_hours: 2, p90_hours: 8, within_30m_pct: 40, within_1h_pct: 60, working_hours: { samples: 3, p50_hours: 1, p90_hours: 3 }, non_working_hours: { samples: 2, p50_hours: 3, p90_hours: 9 } },
    close_cycle: { samples: 5, p50_hours: 24, p90_hours: 72 },
    lead_time: { samples: 4, p50_hours: 6, p90_hours: 20 },
    waiting_human_avg_hours: 4, waiting_human_p90_hours: 9,
  },
  ci_gate: {
    available: true, first_pass_rate_pct: 80, rerun_waste_rate_pct: 10,
    duration: { samples: 12, p50_hours: 0.5, p90_hours: 1.5 }, runs: 12,
    queue_exit_rate_pct: 5, queue_exit_available: true,
  },
  ai_roi: { non_working_share_pct: 30, non_working_samples: 10, tasks: [
    { category: 'pr_review', tasks: 2, p50_execution_hours: 0.5,
      avg_cost_by_currency: [{ currency: 'CNY', amount: 1.2 }, { currency: 'USD', amount: 0.4 }] },
  ] },
  notes: [],
};

const sampleObservabilityTimeseries = [
  {
    week_start: '2026-11-02', merged_count: 6, merge_p50_hours: 8, merge_p90_hours: 30, reverts_count: 0,
    revert_rate_per_1k: 0, fix_forward_count: 0, formal_approved_rate_pct: null, human_approved_rate_pct: null,
    ai_approved_rate_pct: null, opened_count: 8, closed_unmerged_count: 1, ttfr_p50_hours: 1,
    ttfr_p90_hours: 3, feedback_within_30m_pct: 60, feedback_within_1h_pct: 80, conflict_ratio_pct: 10,
    ever_conflicted_rate_pct: 5, review_coverage_rate_pct: 80, bare_merge_rate_pct: 20,
    ai_resolution_rate_pct: 70, ai_dismissed_rate_pct: 10, issue_created_count: 4, issue_closed_count: 3,
    issue_close_p50_hours: 12, ci_first_pass_rate_pct: 80, ci_rerun_rate_pct: 10, ci_duration_p50_hours: 0.5,
  },
  {
    week_start: '2026-11-09', merged_count: 10, merge_p50_hours: 12.5, merge_p90_hours: 54, reverts_count: 1,
    revert_rate_per_1k: 100, fix_forward_count: 2, formal_approved_rate_pct: null, human_approved_rate_pct: null,
    ai_approved_rate_pct: null, opened_count: 12, closed_unmerged_count: 2, ttfr_p50_hours: 1.5,
    ttfr_p90_hours: 4, feedback_within_30m_pct: 62.5, feedback_within_1h_pct: 87.5, conflict_ratio_pct: 25,
    ever_conflicted_rate_pct: 20, review_coverage_rate_pct: 80, bare_merge_rate_pct: 20,
    ai_resolution_rate_pct: 70, ai_dismissed_rate_pct: 10, issue_created_count: 6, issue_closed_count: 5,
    issue_close_p50_hours: 24, ci_first_pass_rate_pct: 75, ci_rerun_rate_pct: 15, ci_duration_p50_hours: 0.75,
  },
];

function observabilitySnapshot() {
  const { weekly_trend: _legacyTrend, ...rest } = sampleDeliverySnapshot;
  return { ...rest, observability: sampleObservability, timeseries: sampleObservabilityTimeseries };
}

test('delivery observability UI renders metric trend switcher, four-stage funnel, aging buckets and conflict hotspots without extra requests', async () => {
  const calls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path) => {
    calls.push(`${method} ${path}`);
    return [200, {}];
  });
  const win = page.run('window');
  const ctrl = win.createDeliveryHealthDashboard({ repositoryId: '101', initialData: observabilitySnapshot(), canConfigure: true });
  const section = ctrl.section;

  assert.ok(findByTestId(section, 'delivery-observability-panel'));
  const funnel = findByTestId(section, 'delivery-dwell-funnel');
  assert.ok(funnel);
  const funnelText = textOf(funnel);
  for (const label of ['Draft → Ready', '首次有效反馈（TTFR）', '首次反馈 → 正式批准', '获批 → 合入', 'P50 2.0h', 'P90 6.0h', '样本 4', '30 分钟内 62.5%', '1 小时内 87.5%']) {
    assert.ok(funnelText.includes(label), `funnel shows ${label}`);
  }
  assert.ok(findByTestId(funnel, 'delivery-dwell-stage-draft_to_ready'));
  assert.ok(findByTestId(funnel, 'delivery-dwell-stage-approval_to_merge'));

  const aging = findByTestId(section, 'delivery-aging-buckets');
  assert.ok(aging);
  const agingText = textOf(aging);
  for (const label of ['<24 小时', '1~3 天', '3~7 天', '>7 天', 'PR #42', 'ci: rotate release workflow', '有合并冲突 · 等待解冲', '滞留 30.0h']) {
    assert.ok(agingText.includes(label), `aging shows ${label}`);
  }
  assert.ok(findByTestId(aging, 'delivery-aging-oldest'));

  const hotspots = findByTestId(section, 'delivery-conflict-hotspots');
  assert.ok(hotspots);
  const hotspotText = textOf(hotspots);
  for (const label of ['src/app.ts', 'src/index.ts', '开放冲突率 25.0%', '合入前曾经冲突率 20.0%', '并发 PR']) {
    assert.ok(hotspotText.includes(label), `hotspots show ${label}`);
  }
  assert.ok(findByTestId(hotspots, 'delivery-hotspot-table'));

  let trend = findByTestId(section, 'delivery-observability-trend');
  assert.ok(trend);
  assert.equal(trend.dataset.metric, 'throughput');
  assert.match(trend.getAttribute('aria-label'), /PR 吞吐/);
  assert.ok(calls.every(call => call.startsWith('GET /api/') === false), 'rendering the new sections issues no extra API request');

  findByTestId(section, 'delivery-trend-metric-merge_time').click();
  await settle();
  trend = findByTestId(section, 'delivery-observability-trend');
  assert.equal(trend.dataset.metric, 'merge_time');
  assert.match(trend.getAttribute('aria-label'), /合入耗时 P50\/P90/);
  assert.equal(findByTestId(section, 'delivery-trend-metric-merge_time').getAttribute('aria-pressed'), 'true');
  assert.equal(findByTestId(section, 'delivery-trend-metric-throughput').getAttribute('aria-pressed'), 'false');

  findByTestId(section, 'delivery-trend-metric-conflict').click();
  await settle();
  trend = findByTestId(section, 'delivery-observability-trend');
  assert.equal(trend.dataset.metric, 'conflict');
  assert.match(trend.getAttribute('aria-label'), /冲突率/);
  findByTestId(section, 'delivery-trend-metric-revert').click();
  await settle();
  trend = findByTestId(section, 'delivery-observability-trend');
  assert.equal(trend.dataset.metric, 'revert');
  assert.match(trend.getAttribute('aria-label'), /回退率（全部 PR）/);
  assert.match(textOf(findByTestId(section, 'delivery-observability-panel')), /全部合入 PR/);
  findByTestId(section, 'delivery-trend-metric-fix_forward').click();
  assert.equal(findByTestId(section, 'delivery-observability-trend').dataset.metric, 'fix_forward');
  assert.match(textOf(findByTestId(section, 'delivery-ai-review-observation')), /CNY 1.20 \/ USD 0.40/);
  assert.ok(calls.every(call => call.startsWith('GET /api/') === false), 'switching metrics stays client-side');
});

test('delivery observability Before/After comparison validates dates, fetches the compare API and renders deltas', async () => {
  const calls = [];
  const compareResponse = {
    definitions_version: '2026-12-01',
    base: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-07T23:59:59.999Z' },
    compare: { from: '2026-11-08T00:00:00.000Z', to: '2026-11-14T23:59:59.999Z' },
    rows: [
      { id: 'pr_merged', label: 'PR 合入数', category: 'funnel', unit: 'count', base: 2, compare: 4, absolute_delta: 2, relative_delta_pct: 100, base_samples: null, compare_samples: null },
      { id: 'ttfr', label: '首次有效反馈等待（TTFR）', category: 'dwell', unit: 'hours', base: 4.5, compare: 1.5, absolute_delta: -3, relative_delta_pct: -66.7, base_samples: 4, compare_samples: 5 },
      { id: 'bare_merge_rate', label: '零审阅裸合率', category: 'review', unit: 'pct', base: 20, compare: 10, absolute_delta: -10, relative_delta_pct: -50, base_samples: 4, compare_samples: 5 },
      { id: 'revert_rate', label: '回退率（Revert）', category: 'quality', unit: 'per_1k', base: 166.7, compare: 100, absolute_delta: -66.7, relative_delta_pct: -40, base_samples: 6, compare_samples: 5 },
      { id: 'open_conflict_rate', label: '开放 PR 冲突率', category: 'conflict', unit: 'pct', base: 25, compare: 25, absolute_delta: 0, relative_delta_pct: 0, base_samples: 4, compare_samples: 4 },
    ],
  };
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path) => {
    calls.push({ method, path });
    if (path.includes('/pr-metrics/compare?')) return [200, compareResponse];
    return [200, {}];
  });
  const win = page.run('window');
  const ctrl = win.createDeliveryHealthDashboard({ repositoryId: '101', initialData: observabilitySnapshot(), canConfigure: true });
  const section = ctrl.section;
  let form = findByTestId(section, 'delivery-compare-form');
  assert.ok(form);
  // Default ranges are two adjacent, equal-length 7-day inclusive windows ending on the snapshot day.
  assert.equal(form.querySelector('[data-testid=delivery-compare-base_from]').value, '2026-11-29');
  assert.equal(form.querySelector('[data-testid=delivery-compare-base_to]').value, '2026-12-05');
  assert.equal(form.querySelector('[data-testid=delivery-compare-compare_from]').value, '2026-12-06');
  assert.equal(form.querySelector('[data-testid=delivery-compare-compare_to]').value, '2026-12-12');

  // Invalid range stays client-side with an explicit error.
  form.querySelector('[data-testid=delivery-compare-base_from]').value = '2026-11-10';
  form.querySelector('[data-testid=delivery-compare-base_to]').value = '2026-11-01';
  await form.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.equal(calls.filter(c => c.path.includes('/pr-metrics/compare?')).length, 0);
  assert.match(textOf(findByTestId(section, 'delivery-compare-panel')), /基准开始日期不能晚于基准结束日期/);

  form = findByTestId(section, 'delivery-compare-form');
  form.querySelector('[data-testid=delivery-compare-base_from]').value = '2026-11-01';
  form.querySelector('[data-testid=delivery-compare-base_to]').value = '2026-11-07';
  form.querySelector('[data-testid=delivery-compare-compare_from]').value = '2026-11-08';
  form.querySelector('[data-testid=delivery-compare-compare_to]').value = '2026-11-14';
  await form.listeners.submit[0]({ preventDefault() {} });
  await settle();

  const compareCall = calls.find(c => c.path.includes('/pr-metrics/compare?'));
  assert.ok(compareCall, 'compare API is requested');
  const query = new URL(`http://localhost${compareCall.path}`).searchParams;
  assert.equal(query.get('base_from'), '2026-11-01T00:00:00.000Z');
  assert.equal(query.get('base_to'), '2026-11-07T23:59:59.999Z');
  assert.equal(query.get('compare_from'), '2026-11-08T00:00:00.000Z');
  assert.equal(query.get('compare_to'), '2026-11-14T23:59:59.999Z');

  // Submitted dates are echoed back into the form after the comparison completes.
  form = findByTestId(section, 'delivery-compare-form');
  assert.equal(form.querySelector('[data-testid=delivery-compare-base_from]').value, '2026-11-01');
  assert.equal(form.querySelector('[data-testid=delivery-compare-base_to]').value, '2026-11-07');
  assert.equal(form.querySelector('[data-testid=delivery-compare-compare_from]').value, '2026-11-08');
  assert.equal(form.querySelector('[data-testid=delivery-compare-compare_to]').value, '2026-11-14');

  const table = findByTestId(section, 'delivery-compare-table');
  assert.ok(table);
  const tableText = textOf(table);
  for (const label of ['PR 合入数', '首次有效反馈等待（TTFR）', '零审阅裸合率', '+2.0', '+100.0%', '-3.0h', '-66.7%', '-50.0%', '回退率（仅人类 PR）', '开放 PR 冲突率（当前快照）', '当前快照不可比']) {
    assert.ok(tableText.includes(label), `compare table shows ${label}`);
  }
  const panelText = textOf(findByTestId(section, 'delivery-compare-panel'));
  assert.ok(panelText.includes('2026-11-01'));
  assert.match(panelText, /不随所选历史时段变化/);
  assert.match(panelText, /仅统计人类 PR/);
});

test('delivery observability drill-down fetches aging PRs, issue lifecycle and hotspot files with concrete links', async () => {
  const calls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path) => {
    calls.push({ method, path });
    if (path.includes('/pr-metrics/drilldown?')) {
      const query = new URL(`http://localhost${path}`).searchParams;
      const kind = query.get('kind');
      if (kind === 'aging') {
        return [200, { kind, items: [{ pr_number: 42, title: 'ci: rotate release workflow', age_hours: 30, is_draft: false, is_bot_pr: false, author_login: 'dev-alice', mergeable_state: 'dirty', waiting_on: 'conflict', review_rounds: 2, latest_ai_review_verdict: null }] }];
      }
      if (kind === 'issues') {
        return [200, { kind, items: [{ issue_number: 7, title: 'Fix cold start', state: 'open', is_bot_issue: false, created_at: '2026-12-01T00:00:00.000Z', closed_at: null, first_effective_response_at: '2026-12-01T01:00:00.000Z', ttfr_hours: 1, close_cycle_hours: null, reopened_count: 0, waiting_human: true }] }];
      }
      if (kind === 'conflict_hotspots') {
        return [200, { kind, available: true, items: [{ path: 'src/app.ts', pr_count: 3, concurrent_pr_count: 2, conflicted_pr_count: 2 }] }];
      }
    }
    return [200, {}];
  });
  const win = page.run('window');
  const ctrl = win.createDeliveryHealthDashboard({ repositoryId: '101', initialData: observabilitySnapshot(), canConfigure: true });
  const section = ctrl.section;

  findByTestId(section, 'delivery-drill-aging').click();
  await settle();
  let drillCall = calls.find(c => c.path.includes('/pr-metrics/drilldown?'));
  assert.ok(drillCall);
  let query = new URL(`http://localhost${drillCall.path}`).searchParams;
  assert.equal(query.get('kind'), 'aging');
  assert.equal(query.get('window'), '7d');
  let panel = findByTestId(section, 'delivery-drill-panel');
  assert.ok(panel);
  assert.equal(panel.dataset.kind, 'aging');
  assert.match(textOf(panel), /PR #42/);
  assert.match(textOf(panel), /ci: rotate release workflow/);
  assert.match(textOf(panel), /有合并冲突 · 等待解冲/);
  let prLinks = [];
  walk(panel, node => { if (node.tagName === 'A' && String(node.textContent).includes('PR #42')) prLinks.push(node); });
  assert.equal(prLinks.length, 1);
  assert.equal(prLinks[0].href, 'https://github.com/acme/app/pull/42');
  assert.equal(prLinks[0].target, '_blank');

  findByTestId(section, 'delivery-drill-issues').click();
  await settle();
  drillCall = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  query = new URL(`http://localhost${drillCall.path}`).searchParams;
  assert.equal(query.get('kind'), 'issues');
  panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'issues');
  assert.match(textOf(panel), /Issue #7/);
  assert.match(textOf(panel), /Fix cold start/);
  assert.match(textOf(panel), /等待人工决策/);
  assert.match(textOf(panel), /首次响应 1.0h/);
  let issueLinks = [];
  walk(panel, node => { if (node.tagName === 'A' && String(node.textContent).includes('Issue #7')) issueLinks.push(node); });
  assert.equal(issueLinks.length, 1);
  assert.equal(issueLinks[0].href, 'https://github.com/acme/app/issues/7');

  findByTestId(section, 'delivery-drill-hotspots').click();
  await settle();
  drillCall = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  query = new URL(`http://localhost${drillCall.path}`).searchParams;
  assert.equal(query.get('kind'), 'conflict_hotspots');
  panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'conflict_hotspots');
  assert.match(textOf(panel), /src\/app\.ts/);
  assert.match(textOf(panel), /并发 PR 2/);
});

test('delivery observability exposes remaining drill-down kinds and bot vs human output comparison', async () => {
  const calls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path) => {
    calls.push({ method, path });
    if (path.includes('/pr-metrics/drilldown?')) {
      const query = new URL(`http://localhost${path}`).searchParams;
      const kind = query.get('kind');
      if (kind === 'ai_findings') {
        return [200, { kind, available: true, items: [{ id: 'f1', pr_number: 42, comment_id: 9001, format: 'review_comment', actionable: true, severity: 'must_fix', title: 'Secret finding title', resolved: false, dismissed: false, created_at: '2026-12-10T08:00:00.000Z' }] }];
      }
      if (kind === 'ci_runs') {
        return [200, { kind, available: true, items: [{ pr_number: 42, head_sha: 'abc123', workflow_name: 'Checks', run_attempt: 2, conclusion: 'failure', duration_hours: 0.5, concluded_at: '2026-12-10T08:00:00.000Z' }] }];
      }
      if (kind === 'reverts') {
        return [200, {
          kind,
          items: [{ pr_number: 10, title: 'Secret revert title', author_login: 'dev-secret', state: 'merged', merged_at: '2026-12-10T07:00:00.000Z', reverted_by_pr_number: 11, reverted_at: '2026-12-10T08:00:00.000Z', fixed_forward_by_count: 1, linked_incident_count: 0, body: 'secret body' }],
          fix_forward: [{ pr_number: 12, title: 'Secret fix title', author_login: 'dev-secret', state: 'merged', fixed_forward_by_count: 1, linked_incident_count: 1, body: 'secret body' }],
        }];
      }
      if (kind === 'bot_vs_human') {
        return [200, { kind, items: [], funnel: { human: sampleObservability.funnel.human, bot: sampleObservability.funnel.bot } }];
      }
    }
    return [200, {}];
  });
  const win = page.run('window');
  const ctrl = win.createDeliveryHealthDashboard({ repositoryId: '101', initialData: observabilitySnapshot(), canConfigure: true });
  const section = ctrl.section;

  const botPanel = findByTestId(section, 'delivery-bot-human-comparison');
  assert.ok(botPanel);
  assert.match(textOf(botPanel), /Bot vs 人类产出对照/);
  assert.match(textOf(botPanel), /人类/);
  assert.match(textOf(botPanel), /66\.7%/);
  assert.match(textOf(botPanel), /33\.3%/);
  assert.ok(findByTestId(section, 'delivery-ai-review-observation'));
  assert.ok(findByTestId(section, 'delivery-ci-gate-observation'));
  assert.ok(findByTestId(section, 'delivery-reverts-observation'));
  assert.match(textOf(findByTestId(section, 'delivery-ai-review-observation')), /解决率 70\.0%/);
  assert.match(textOf(findByTestId(section, 'delivery-ci-gate-observation')), /首次通过率 80\.0%/);
  assert.match(textOf(findByTestId(section, 'delivery-reverts-observation')), /近 7d 回退 1 次/);
  // New panels render from the existing observability payload without extra requests.
  assert.equal(calls.length, 0);

  findByTestId(section, 'delivery-drill-bot-vs-human').click();
  await settle();
  let call = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  assert.equal(new URL(`http://localhost${call.path}`).searchParams.get('kind'), 'bot_vs_human');
  let panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'bot_vs_human');
  assert.match(textOf(panel), /Bot vs 人类产出对照下钻/);
  assert.match(textOf(panel), /66\.7%/);
  assert.ok(findByTestId(panel, 'delivery-bot-human-table'));

  findByTestId(section, 'delivery-drill-ai-findings').click();
  await settle();
  call = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  assert.equal(new URL(`http://localhost${call.path}`).searchParams.get('kind'), 'ai_findings');
  panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'ai_findings');
  assert.match(textOf(panel), /AI 检视发现下钻/);
  assert.match(textOf(panel), /PR #42/);
  assert.match(textOf(panel), /需修复/);
  assert.match(textOf(panel), /待处理/);
  assert.ok(!textOf(panel).includes('Secret finding title'));
  const aiLinks = [];
  walk(panel, node => { if (node.tagName === 'A' && String(node.textContent).includes('PR #42')) aiLinks.push(node); });
  assert.equal(aiLinks.length, 1);
  assert.equal(aiLinks[0].href, 'https://github.com/acme/app/pull/42');

  findByTestId(section, 'delivery-drill-ci-runs').click();
  await settle();
  call = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  assert.equal(new URL(`http://localhost${call.path}`).searchParams.get('kind'), 'ci_runs');
  panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'ci_runs');
  assert.match(textOf(panel), /CI 门禁运行下钻/);
  assert.match(textOf(panel), /Checks/);
  assert.match(textOf(panel), /失败/);
  assert.match(textOf(panel), /#2/);

  findByTestId(section, 'delivery-drill-reverts').click();
  await settle();
  call = calls.filter(c => c.path.includes('/pr-metrics/drilldown?')).at(-1);
  assert.equal(new URL(`http://localhost${call.path}`).searchParams.get('kind'), 'reverts');
  panel = findByTestId(section, 'delivery-drill-panel');
  assert.equal(panel.dataset.kind, 'reverts');
  assert.match(textOf(panel), /回退与修复 PR 下钻/);
  assert.match(textOf(panel), /PR #10/);
  assert.match(textOf(panel), /PR #11/);
  assert.match(textOf(panel), /PR #12/);
  assert.ok(findByTestId(panel, 'delivery-reverts-table'));
  assert.ok(findByTestId(panel, 'delivery-fix-forward-table'));
  const revertsText = textOf(panel);
  assert.ok(!revertsText.includes('dev-secret'));
  assert.ok(!revertsText.includes('Secret revert title'));
  assert.ok(!revertsText.includes('secret body'));
});

test('delivery drill and compare discard stale responses after switching the time window', async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const oldDrill = deferred();
  const oldCompare = deferred();
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (method, path) => {
    if (path.includes('/pr-metrics/drilldown?') && path.includes('kind=aging')) return oldDrill.promise;
    if (path.includes('/pr-metrics/compare?')) return oldCompare.promise;
    if (path.includes('/pr-metrics/overview?')) return [200, observabilitySnapshot()];
    return [200, {}];
  });
  const win = page.run('window');
  const ctrl = win.createDeliveryHealthDashboard({ repositoryId: '101', initialData: observabilitySnapshot(), canConfigure: true });
  const section = ctrl.section;

  findByTestId(section, 'delivery-drill-aging').click();
  await settle();
  findByTestId(section, 'delivery-compare-form').querySelector('[data-testid=delivery-compare-base_from]').value = '2026-11-01';
  let form = findByTestId(section, 'delivery-compare-form');
  form.querySelector('[data-testid=delivery-compare-base_to]').value = '2026-11-07';
  form.querySelector('[data-testid=delivery-compare-compare_from]').value = '2026-11-08';
  form.querySelector('[data-testid=delivery-compare-compare_to]').value = '2026-11-14';
  await form.listeners.submit[0]({ preventDefault() {} });
  await settle();

  // Switch the window while both requests are still in flight.
  const win30 = section.querySelector('[data-delivery-window=30d]');
  assert.ok(win30);
  win30.click();
  await settle();
  assert.equal(findByTestId(section, 'delivery-drill-panel'), null);
  assert.equal(findByTestId(section, 'delivery-compare-table'), null);

  oldDrill.resolve([200, { kind: 'aging', items: [{ pr_number: 999, title: 'stale PR', age_hours: 30, mergeable_state: 'dirty', waiting_on: 'conflict' }] }]);
  oldCompare.resolve([200, {
    definitions_version: '2026-12-01',
    base: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-07T23:59:59.999Z' },
    compare: { from: '2026-11-08T00:00:00.000Z', to: '2026-11-14T23:59:59.999Z' },
    rows: [{ id: 'pr_merged', label: 'PR 合入数', unit: 'count', base: 2, compare: 4, absolute_delta: 2, relative_delta_pct: 100 }],
  }]);
  await settle();
  assert.equal(findByTestId(section, 'delivery-drill-panel'), null, 'stale drill response must not overwrite the new window');
  assert.equal(findByTestId(section, 'delivery-compare-table'), null, 'stale compare response must not overwrite the new window');
  assert.equal(findByTestId(section, 'delivery-compare-form').querySelector('[data-testid=delivery-compare-base_from]').value, '2026-11-29');
});

test('single-repo public board static script renders delivery health blocks across overview, prs, and ci tabs', () => {
  const appSrc = readFileSync(new URL('../../../public-board/single-repo/static/app.js', import.meta.url), 'utf8');
  assert.ok(appSrc.includes('./data/delivery-health.json'));
  assert.ok(appSrc.includes('public-board-delivery-overview'));
  assert.ok(appSrc.includes('public-board-delivery-prs'));
  assert.ok(appSrc.includes('public-board-delivery-ci'));
  assert.ok(appSrc.includes('非作者正式批准占比（只报数）'));
  assert.ok(appSrc.includes('默认分支 CI 红灯时长与定时回归（Nightly）健康'));
  // Syntax check in VM compile
  assert.doesNotThrow(() => new vm.Script(appSrc));
});

test('single-repo public board renders sanitized delivery observability with explicit missing fallback', () => {
  const appSrc = readFileSync(new URL('../../../public-board/single-repo/static/app.js', import.meta.url), 'utf8');
  const start = appSrc.indexOf('function renderDeliveryObservability(obs, trend)');
  const end = appSrc.indexOf('function renderOverview', start);
  assert.ok(start >= 0 && end > start, 'observability renderer must exist before renderOverview');
  assert.ok(appSrc.includes('renderDeliveryObservability(dh?.observability || null, dh?.weekly_trend || [])'));
  for (const marker of [
    'public-board-delivery-observability',
    'public-board-observability-empty',
    'public-board-observability-meta',
    'public-board-observability-funnel',
    'public-board-observability-funnel-table',
    'public-board-observability-dwell',
    'public-board-observability-aging',
    'public-board-observability-conflicts',
    'public-board-observability-quality',
    'public-board-observability-issues',
    'public-board-observability-ci-gate',
    'public-board-observability-trend',
  ]) {
    assert.ok(appSrc.includes(marker), `missing marker ${marker}`);
  }
  assert.ok(appSrc.includes('当前已发布快照未包含观测数据（observability），本区块保持未知、不做 0 值填充'));
  assert.ok(appSrc.includes('仅含脱敏汇总计数与比率'));
  // The single-repo block consumes only the public sanitized projection: no titles, logins,
  // bodies, file paths, task ids or internal notes are rendered.
  const renderer = appSrc.slice(start, end);
  for (const forbidden of ['author_login', 'task_id', '.title', '.body', '.notes', '.path', 'obs.notes']) {
    assert.ok(!renderer.includes(forbidden), `observability renderer must not reference ${forbidden}`);
  }
  assert.doesNotThrow(() => new vm.Script(appSrc));
});
