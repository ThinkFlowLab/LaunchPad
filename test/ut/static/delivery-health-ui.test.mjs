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
