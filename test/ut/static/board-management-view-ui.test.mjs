import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

function loadManagementView() {
  const code = readFileSync(resolve('public-board/single-repo/static/management-view.js'), 'utf8');
  const windowObj = {};
  vm.runInNewContext(code, { window: windowObj, URL, Date, console }, { filename: 'management-view.js' });
  return windowObj.GSBManagementView;
}

test('renderSafeMarkdown supports GFM tables, lists, bold, quotes, safe links and #123 refs while neutralizing raw HTML / XSS', () => {
  const M = loadManagementView();
  const repoUrl = 'https://github.com/ThinkFlowLab/ScienceDiscovery';

  // Raw HTML, inline event handlers, and javascript:/data: links are strictly neutralized.
  const xss = [
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(2)">',
    '[bad js](javascript:alert(3))',
    '[bad data](data:text/html,<script>alert(4)</script>)',
    '[good link](https://example.com/report?a=1&b=2)',
    '关联 **#399** 与 `v2.4.0-rc1`',
  ].join('\n\n');
  const safeHtml = M.renderSafeMarkdown(xss, repoUrl);
  assert.doesNotMatch(safeHtml, /<script\b/i);
  assert.doesNotMatch(safeHtml, /<img\b/i);
  assert.doesNotMatch(safeHtml, /javascript:/i);
  assert.doesNotMatch(safeHtml, /data:text\/html/i);
  assert.match(safeHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(safeHtml, /href="https:\/\/example\.com\/report\?a=1&amp;b=2"/);
  assert.match(safeHtml, /target="_blank" rel="noopener noreferrer"/);
  assert.match(safeHtml, /href="https:\/\/github\.com\/ThinkFlowLab\/ScienceDiscovery\/issues\/399"/);
  assert.match(safeHtml, /<code>v2\.4\.0-rc1<\/code>/);

  // Full-width GFM table & lists render inside .table-wrap without raw HTML.
  const md = [
    '| 客户 / 场景 | 当前阶段 | 本周进展 |',
    '| --- | :---: | ---: |',
    '| **试点客户 A** | 终验阶段 | 稳定运行 10 天（#412） |',
    '',
    '- **跨机房心跳超时**：预计下周二联调',
    '- GPU 边缘压测机器配额待审批',
    '',
    '> 关键协调提示',
  ].join('\n');
  const tableHtml = M.renderSafeMarkdown(md, repoUrl);
  assert.match(tableHtml, /<div class="table-wrap mgmt-md-table"><table>/);
  assert.match(tableHtml, /<strong>试点客户 A<\/strong>/);
  assert.match(tableHtml, /text-align:center/);
  assert.match(tableHtml, /text-align:right/);
  assert.match(tableHtml, /<ul class="mgmt-md-list">/);
  assert.match(tableHtml, /<blockquote class="mgmt-md-quote">关键协调提示<\/blockquote>/);
});

test('GSBManagementView.render outputs full one-page briefing with zero admin/custom labels on public board', () => {
  const M = loadManagementView();
  const snap = {
    repo: 'ThinkFlowLab/ScienceDiscovery',
    repo_url: 'https://github.com/ThinkFlowLab/ScienceDiscovery',
    repository: { default_branch: 'main' },
    releases: [{ tag: 'v2.4.0-rc1', url: 'https://github.com/ThinkFlowLab/ScienceDiscovery/releases/tag/v2.4.0-rc1', validation_run_ids: [99] }],
    quality: { runs: [{ id: 99, status: 'completed', conclusion: 'success' }] },
    sections: {
      prs: {
        data: {
          open_count: 6,
          merged_30d: 42,
          waiting_review_count: 2,
          ci_states: { failure: 1, success: 5 },
          median_time_to_merge_h: 4.2,
          trend: { merged: [2, 3, 2, 4, 3, 2, 2] },
          recent_merged: [{ number: 412, title: '多节点并行调度引擎重构', url: 'https://github.com/ThinkFlowLab/ScienceDiscovery/pull/412' }],
          items: [],
        },
      },
      issues: {
        data: {
          open_count: 42,
          counts: { opened_7d: 11, closed_7d: 15, opened_30d: 35, closed_30d: 40 },
          no_response_count: 3,
          stale_count: 5,
          stale_days_threshold: 30,
          items: [{ number: 399, title: '跨机房集群通信偶发超时', url: 'https://github.com/ThinkFlowLab/ScienceDiscovery/issues/399', labels: [{ name: 'priority:P0' }], updated_at: '2026-12-27T10:00:00Z' }],
        },
      },
      ci: {
        data: {
          main: { success_rate: 96.4, success: 27, failure: 1, total: 28 },
          red_streak_main: 0,
          problems: [{ severity: 'warn', workflow_name: 'Win', text: 'Windows 单测平均耗时升高 18%' }],
        },
      },
      ops: { data: { releases: { unreleased: { commits: 14 } } } },
    },
  };
  const delivery = {
    default_branch: 'main',
    summary: { merged_count: 18, merge_p50_hours: 4.2 },
    observability: { ci: { ci_first_pass_rate_pct: 96.4 } },
    guardrails: { main_ci: { status: 'healthy' } },
  };
  const reportData = {
    repository: 'ThinkFlowLab/ScienceDiscovery',
    roadmap: [
      { id: 'm1', title: 'M1 · 统一调度引擎重构', target_date: '2026-12', status: 'done', progress: 100, summary: '已合入主干' },
    ],
    periods: [
      { period_key: '2026-W52', period_label: '12/21 – 12/27', health_status: 'on_track', revision: 1, updated_at: '2026-12-27T14:20:00Z' },
    ],
    selected_period_key: '2026-W52',
    report: {
      period_key: '2026-W52',
      period_label: '12/21 – 12/27',
      health_status: 'on_track',
      executive_summary: '本周完成多节点调度重构与 v2.4.0-rc1 回归（#399）',
      highlights: { prs: [412], issues: [399] },
      weekly_plan: [
        { id: 'w1', title: '完成多节点调度重构并上线压测', status: 'done', progress: 100, note: 'P99 延迟下降 28%', refs: ['#412'] },
      ],
      next_week_plan: [
        { id: 'n1', title: '完成 v2.4.0 正式版发布', target: '0 阻塞回归', owner: '发版组' },
      ],
      custom_sections: [
        {
          id: 's1',
          title: '生态建设',
          subtitle: '',
          enabled: true,
          layout: 'items',
          badges: [{ text: '外部贡献者 +2', tone: 'neutral' }],
          items: [{ id: 'i1', title: '开源社区与文档体系', status_label: '进展良好', tone: 'good', detail: '新增 2 位贡献者', owner: '生态组', url: null }],
        },
        {
          id: 's2',
          title: '客户情况介绍',
          enabled: true,
          layout: 'markdown',
          badges: [{ text: '试点终验 1', tone: 'good' }],
          markdown: '| 客户 | 阶段 |\n| --- | --- |\n| 试点客户 A | 终验阶段 |',
        },
      ],
    },
    extension_summaries: [
      {
        slug: 'nightly',
        tab_title: 'Nightly',
        title: 'Nightly 回归',
        status: 'good',
        headline: { value: '98.2%', label: 'Nightly 通过 (164/167)' },
        badges: [{ text: '3 用例失败待查', tone: 'warn' }],
        notes: ['12/27 04:00 完成 · 3 项 GPU 边缘用例失败'],
        href: '#nightly',
      },
    ],
  };

  const html = M.render(snap, delivery, reportData, { window: '7d' });
  assert.match(html, /项目周报与进度汇报/);
  assert.match(html, /整体正常推进/);
  assert.match(html, /代码交付 · PR 状况/);
  assert.match(html, /98\.2%/);
  assert.match(html, /href="#nightly"/);
  assert.match(html, /Roadmap 与周度推进/);
  assert.match(html, /本周计划/);
  assert.match(html, /下周计划/);
  assert.match(html, /<h2>生态建设<\/h2>/);
  assert.match(html, /<h2>客户情况介绍<\/h2>/);
  assert.match(html, /data-mgmt-jump="mgmt-sec-block-0">生态建设/);
  assert.match(html, /data-mgmt-jump="mgmt-sec-block-1">客户情况介绍/);

  // Verify sequential vertical order: Roadmap与周度推进 -> 下周计划(历史兼容) -> 质量加固任务 -> 生态与客户进展 -> PR(含门禁) -> Issue -> 定时 CI 与测试 -> 通栏板块
  const idxRm = html.indexOf('id="mgmt-sec-roadmap-weekly"');
  const idxNext = html.indexOf('id="mgmt-sec-next-week"');
  const idxQual = html.indexOf('id="mgmt-sec-quality"');
  const idxEco = html.indexOf('id="mgmt-sec-ecosystem"');
  const idxPrs = html.indexOf('id="mgmt-sec-prs"');
  const idxIss = html.indexOf('id="mgmt-sec-issues"');
  const idxTests = html.indexOf('id="mgmt-sec-tests"');
  const idxBlock0 = html.indexOf('id="mgmt-sec-block-0"');
  assert.ok(idxRm > 0 && idxRm < idxNext && idxNext < idxQual && idxQual < idxEco && idxEco < idxPrs && idxPrs < idxIss && idxIss < idxTests && idxTests < idxBlock0);
  // Fixed sections render clean heading skeletons when empty (zero empty-card noise)
  assert.match(html, /id="mgmt-sec-quality"[^>]*data-empty="true"/);
  assert.match(html, /id="mgmt-sec-ecosystem"[^>]*data-empty="true"/);
  assert.match(html, /data-testid="mgmt-pr-gate-summary"/);
  assert.match(html, /v2\.4\.0-rc1 验证通过/);
  assert.match(html, /14 提交待发布/);

  // Hard rule: ZERO internal admin / "自定义" / "可编辑" / "自动采集" labels exposed on public board!
  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块', '固定板块']) {
    assert.equal(html.includes(forbidden), false, `public board HTML must not expose "${forbidden}"`);
  }
});

test('GSBManagementView degrades gracefully on zero-config empty report and falls back to scheduled tests when no summary.json exists', () => {
  const M = loadManagementView();
  const snap = {
    repo: 'acme/demo',
    repo_url: 'https://github.com/acme/demo',
    sections: {
      prs: { data: { open_count: 2, merged_30d: 5, waiting_review_count: 0, ci_states: { failure: 0 }, trend: { merged: [1, 0, 1] }, recent_merged: [], items: [] } },
      issues: { data: { open_count: 3, counts: { opened_7d: 1, closed_7d: 2, opened_30d: 4, closed_30d: 3 }, no_response_count: 0, stale_count: 0, items: [] } },
      ci: { data: { main: { success_rate: 100, success: 10, failure: 0, total: 10 }, red_streak_main: 0, problems: [] } },
      scheduled: { data: { workflows: [{ name: 'Nightly E2E', runs: [{ conclusion: 'success' }, { conclusion: 'success' }] }] } },
    },
  };
  const emptyReport = {
    repository: 'acme/demo',
    roadmap: [],
    periods: [],
    selected_period_key: null,
    report: null,
    extension_summaries: [],
  };
  const html = M.render(snap, null, emptyReport, { window: '7d' });
  assert.match(html, /暂无周报归档/);
  assert.match(html, /100\.0%/);
  assert.match(html, /Nightly E2E/);
  assert.match(html, /data-testid="mgmt-empty-state"/);
  assert.doesNotMatch(html, /自定义|可编辑|自动采集/);
});

test('GSBManagementView renders 4 detailed R&D and test statistical modules with real delivery-health observability, aging/workflow breakdowns, and multi-extension test cards', () => {
  const M = loadManagementView();
  const snap = {
    repo: 'agent-test-zone/bot-demo',
    repo_url: 'https://github.com/agent-test-zone/bot-demo',
    repository: { default_branch: 'main' },
    releases: [],
    sections: {
      prs: {
        data: {
          open_count: 10,
          draft_count: 1,
          merged_30d: 14,
          closed_unmerged_30d: 2,
          waiting_review_count: 9,
          review_sla_days: 3,
          ci_states: { success: 8, pending: 1, failure: 1 },
          median_time_to_merge_h: 5.5,
          p90_time_to_merge_h: 18.0,
          trend: { merged: [1, 0, 2, 1, 0, 1, 0], opened: [1, 1, 1, 2, 0, 1, 1] },
          recent_merged: [],
          items: [
            { number: 30, title: 'Add truncate helper', url: 'https://github.com/agent-test-zone/bot-demo/pull/30', waiting_review: true, ci: { state: 'success' } },
          ],
        },
      },
      issues: {
        data: {
          open_count: 15,
          unassigned_count: 12,
          no_response_count: 2,
          stale_count: 5,
          stale_days_threshold: 30,
          median_age_days: 24.5,
          oldest_age_days: 64.7,
          counts: { opened_7d: 4, closed_7d: 6, opened_30d: 18, closed_30d: 21, closed_total: 42 },
          aging: [
            { bucket: '<7d', count: 3 },
            { bucket: '7-30d', count: 7 },
            { bucket: '30-90d', count: 5 },
            { bucket: '>90d', count: 0 },
          ],
          labels: [
            { name: 'type/bug', color: 'd73a4a', count: 6 },
            { name: 'area/ci', color: '0075ca', count: 4 },
          ],
          items: [
            { number: 29, title: 'Fix truncation edge case', url: 'https://github.com/agent-test-zone/bot-demo/issues/29', age_days: 12, labels: [{ name: 'type/bug' }, { name: 'priority/high' }], updated_at: '2026-12-27T10:00:00Z' },
            { number: 31, title: 'Add batch export endpoint', url: 'https://github.com/agent-test-zone/bot-demo/issues/31', age_days: 5, labels: [{ name: 'type/feature' }], updated_at: '2026-12-27T11:00:00Z' },
            { number: 32, title: 'Support custom theme tokens', url: 'https://github.com/agent-test-zone/bot-demo/issues/32', age_days: 40, labels: [{ name: 'enhancement' }], updated_at: '2026-12-26T10:00:00Z' },
            { number: 33, title: 'Clarify CLI docs', url: 'https://github.com/agent-test-zone/bot-demo/issues/33', age_days: 2, labels: [{ name: 'documentation' }], updated_at: '2026-12-27T09:00:00Z' },
          ],
        },
      },
      ci: {
        data: {
          runs_sampled: 106,
          failures_7d: 1,
          red_streak_main: 0,
          summary: { active_workflows: 7, problem_count: 2 },
          main: { success: 63, failure: 6, cancelled: 16, total: 85, success_rate: 91.3, median_duration_s: 13, p90_duration_s: 20 },
          pull_request: { success: 21, failure: 0, total: 21, success_rate: 100.0 },
          workflows: [
            { name: 'CI gates', all: { total: 49, success: 49, failure: 0, success_rate: 100.0 } },
            { name: 'actions-probe', all: { total: 6, success: 3, failure: 3, success_rate: 50.0 } },
          ],
          problems: [{ severity: 'warn', workflow_name: 'actions-probe', text: 'main 上连续失败 3 次' }],
        },
      },
    },
  };
  const delivery = {
    default_branch: 'main',
    velocity: {
      merged_7d_count: 5,
      merged_30d_count: 14,
      merged_window_count: 5,
      merge_time_window_p50_hours: 4.5,
      merge_time_window_p90_hours: 16.0,
    },
    quality: { reverts_7d_count: 0, reverts_30d_count: 1 },
    guardrails: {
      open_conflicts: { conflicted_count: 1, conflict_ratio_pct: 10 },
      main_ci: { status: 'healthy' },
    },
    nightly: {
      workflows: [
        { workflow_name: 'CI gates', runs_7d_passed: 7, runs_7d_total: 7, pass_rate_7d: 100, breached: false },
      ],
    },
    observability: {
      wip: {
        open_total: 10,
        draft: 1,
        non_draft: 9,
        waiting_review: 7,
        waiting_author: 1,
        waiting_ci: 0,
        conflicted: 1,
        aging_buckets: { lt_24h: 2, d1_3: 2, d3_7: 1, gt_7d: 4 },
      },
      ci_gate: { first_pass_rate_pct: 94.5, rerun_waste_rate_pct: 5.5 },
      issues: {
        available: true,
        opened: 6,
        closed: 4,
        open_backlog: 15,
        net_change: 2,
        response_coverage_pct: 83.3,
        close_cycle: { samples: 4, p50_hours: 36, p90_hours: 84 },
        ttfr: { samples: 5, p50_hours: 2.5, p90_hours: 9.0 },
        by_type: {
          feature: {
            opened: 2,
            closed: 1,
            open_backlog: 2,
            net_change: 1,
            response_coverage_pct: 100,
            ttfr: { samples: 2, p50_hours: 4.0, p90_hours: 6.0 },
            close_cycle: { samples: 1, p50_hours: 48, p90_hours: 48 },
            lead_time: { samples: 1, p50_hours: 12, p90_hours: 12 },
            waiting_human_avg_hours: null,
            waiting_human_p90_hours: null,
          },
          bug: {
            opened: 3,
            closed: 2,
            open_backlog: 1,
            net_change: 1,
            response_coverage_pct: 66.7,
            ttfr: { samples: 2, p50_hours: 1.2, p90_hours: 2.0 },
            close_cycle: { samples: 2, p50_hours: 18, p90_hours: 28 },
            lead_time: { samples: 1, p50_hours: 6, p90_hours: 6 },
            waiting_human_avg_hours: null,
            waiting_human_p90_hours: null,
          },
        },
      },
    },
  };
  const reportData = {
    repository: 'agent-test-zone/bot-demo',
    roadmap: [],
    periods: [],
    selected_period_key: null,
    report: null,
    extension_summaries: [
      {
        slug: 'nightly',
        tab_title: 'Nightly',
        title: 'Nightly',
        status: 'good',
        headline: { value: '98.2%', label: 'Nightly 通过（164/167）' },
        badges: [{ text: '3 用例失败待查', tone: 'warn' }],
        notes: ['12/27 04:00 完成 · 3 项 GPU 边缘用例失败', '核心调度 68/68 · SDK 54/54'],
        updated_at: '2026-12-27T04:00:00Z',
        href: '#nightly',
      },
      {
        slug: 'perf',
        tab_title: 'Performance',
        title: 'Performance',
        status: 'good',
        headline: { value: '+12%', label: '32 节点吞吐提升' },
        badges: [{ text: '性能吞吐 +12%', tone: 'good' }],
        notes: ['32 节点压测基线无回退，显存占用 -9%'],
        updated_at: '2026-12-27T04:30:00Z',
        href: '#perf',
      },
    ],
  };

  const html7 = M.render(snap, delivery, reportData, { window: '7d' });
  assert.match(html7, /data-testid="mgmt-pulse-prs"/);
  assert.match(html7, /data-testid="mgmt-pr-gate-summary"/);
  assert.match(html7, /data-testid="mgmt-pulse-issues"/);
  assert.match(html7, /data-testid="mgmt-pulse-tests"/);
  assert.match(html7, /代码交付 · PR 状况与门禁/);
  assert.match(html7, /近 7 天合入/);
  assert.match(html7, /4\.5h/);
  assert.match(html7, /P90 16\.0h/);
  assert.match(html7, /开放 PR 等待与阻塞分布/);
  assert.match(html7, /data-testid="mgmt-pr-waiting-breakdown"/);
  assert.match(html7, /data-testid="mgmt-pr-aging-breakdown"/);
  assert.match(html7, /开放 PR 滞留时间分布/);
  // Waiting/blocking breakdown must NOT mix >7d aging into its block; aging lives solely in mgmt-pr-aging-breakdown.
  const waitingMatch = html7.match(/data-testid="mgmt-pr-waiting-breakdown"[\s\S]*?(?=data-testid="mgmt-pr-aging-breakdown")/);
  assert.ok(waitingMatch, 'waiting breakdown renders before aging breakdown');
  assert.match(waitingMatch[0], /共 10 个开放 PR/);
  assert.match(waitingMatch[0], /存在冲突/);
  assert.doesNotMatch(waitingMatch[0], /&gt;7 天|&lt; 24 小时/);
  const agingMatch = html7.match(/data-testid="mgmt-pr-aging-breakdown"[\s\S]*?(?=<div class="mgmt-highlight-wrap"|<\/article>)/);
  assert.ok(agingMatch, 'aging breakdown renders as a separate sub-block');
  assert.match(agingMatch[0], /&gt;7 天老化 4 个 · 非草稿 9 个/);
  assert.match(agingMatch[0], /&lt; 24 小时[\s\S]*?>2<\/b>/);
  assert.match(agingMatch[0], /1 ~ 3 天[\s\S]*?>2<\/b>/);
  assert.match(agingMatch[0], /3 ~ 7 天[\s\S]*?>1<\/b>/);
  assert.match(agingMatch[0], /&gt; 7 天[\s\S]*?>4<\/b>/);

  // Issue time statistics split cleanly into Total / Feature / Bug cards with aging + lifecycle metrics.
  assert.match(html7, /data-testid="mgmt-issue-time-breakdown"/);
  assert.match(html7, /Issue 时间统计（总计 \/ Feature \/ Bug）/);
  assert.match(html7, /data-testid="mgmt-issue-time-total"/);
  assert.match(html7, /data-testid="mgmt-issue-time-feature"/);
  assert.match(html7, /data-testid="mgmt-issue-time-bug"/);
  const totalCard = html7.match(/data-testid="mgmt-issue-time-total"[\s\S]*?(?=data-testid="mgmt-issue-time-feature")/)?.[0] || '';
  const featureCard = html7.match(/data-testid="mgmt-issue-time-feature"[\s\S]*?(?=data-testid="mgmt-issue-time-bug")/)?.[0] || '';
  const bugCard = html7.match(/data-testid="mgmt-issue-time-bug"[\s\S]*?(?=<div class="mgmt-label-row"|<\/div>\s*<\/div>)/)?.[0] || '';
  assert.match(totalCard, /开放 15 项/);
  assert.match(totalCard, /24\.5 天/);
  assert.match(totalCard, /2\.5h/);
  assert.match(totalCard, /36\.0h/);
  assert.match(featureCard, /开放 2 项/);
  assert.match(featureCard, /22\.5 天/);
  assert.match(featureCard, /4\.0h/);
  assert.match(featureCard, /2\.0d/);
  assert.match(bugCard, /开放 1 项/);
  assert.match(bugCard, /12\.0 天/);
  assert.match(bugCard, /1\.2h/);
  assert.match(bugCard, /18\.0h/);
  assert.match(html7, /type\/bug/);
  assert.match(html7, /闭环周期 P50/);
  assert.match(html7, /94\.5%/);
  assert.match(html7, /100\.0%/);
  assert.match(html7, /PR \/ 提交门禁总览/);
  assert.doesNotMatch(html7, /actions-probe/, 'minor PR/push sub-workflows must not be listed individually');
  assert.match(html7, /mgmt-ext-test-card/);
  assert.match(html7, /Nightly ↗/);
  assert.match(html7, /\+12%/);
  assert.match(html7, /定时 CI 工作流明细（全部 1 条）/);
  assert.match(html7, /data-testid="mgmt-pr-stage-timing"/);
  assert.match(html7, /data-trend-body="mgmt-prs"/);
  assert.match(html7, /data-trend-body="mgmt-issues"/);

  const html30 = M.render(snap, delivery, reportData, { window: '30d' });
  assert.match(html30, /近 30 天合入/);
  assert.match(html30, /\+18 \/ -21/);

  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(html7.includes(forbidden), false, `detailed pulse HTML must not expose "${forbidden}"`);
  }
});

test('GSBManagementView classifies Feature/Bug labels, resolves PR aging fallback without archive clock drift, and splits Issue time stats from precomputed or fallback items', () => {
  const M = loadManagementView();

  // Label classification covers standard GitHub, LaunchPad type/*, kind/*, and Chinese conventions.
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(M.classifyIssueType([{ name: 'bug' }])), { isFeature: false, isBug: true });
  assert.deepEqual(plain(M.classifyIssueType([{ name: 'type/bug' }])), { isFeature: false, isBug: true });
  assert.deepEqual(plain(M.classifyIssueType(['kind:defect'])), { isFeature: false, isBug: true });
  assert.deepEqual(plain(M.classifyIssueType(['缺陷'])), { isFeature: false, isBug: true });
  assert.deepEqual(plain(M.classifyIssueType([{ name: 'enhancement' }])), { isFeature: true, isBug: false });
  assert.deepEqual(plain(M.classifyIssueType([{ name: 'type/feature' }])), { isFeature: true, isBug: false });
  assert.deepEqual(plain(M.classifyIssueType([{ name: 'type/enhancement' }])), { isFeature: true, isBug: false });
  assert.deepEqual(plain(M.classifyIssueType(['feature-request'])), { isFeature: true, isBug: false });
  assert.deepEqual(plain(M.classifyIssueType(['需求'])), { isFeature: true, isBug: false });
  assert.deepEqual(plain(M.classifyIssueType(['type/bug', 'enhancement'])), { isFeature: true, isBug: true });
  assert.deepEqual(plain(M.classifyIssueType(['documentation', 'priority/high'])), { isFeature: false, isBug: false });

  // PR aging fallback from prs.items anchors to snap.generated_at so archived periods never drift with wall clock.
  const archivedSnap = {
    generated_at: '2026-12-10T12:00:00Z',
  };
  const fallbackPrs = {
    open_count: 5,
    items: [
      { number: 1, draft: false, created_at: '2026-12-10T06:00:00Z' }, // 6h -> lt_24h
      { number: 2, draft: false, created_at: '2026-12-08T12:00:00Z' }, // 2d -> d1_3
      { number: 3, draft: false, created_at: '2026-12-05T12:00:00Z' }, // 5d -> d3_7
      { number: 4, draft: false, created_at: '2026-11-30T12:00:00Z' }, // 10d -> gt_7d
      { number: 5, draft: true, created_at: '2026-11-01T12:00:00Z' }, // draft excluded when non-draft exists
    ],
  };
  assert.deepEqual(plain(M.resolveOpenPrAging(null, fallbackPrs, archivedSnap, { archived: true })), {
    lt_24h: 1,
    d1_3: 1,
    d3_7: 1,
    gt_7d: 1,
    total: 4,
    scopeLabel: '非草稿',
  });
  // Archived snapshot with neither age_days nor generated_at must not fabricate ages from Date.now().
  assert.equal(M.resolveOpenPrAging(null, fallbackPrs, {}, { archived: true }), null);

  // Issue time resolution prefers precomputed aging_by_type and computes closed_recent fallback when observability is absent.
  const precomputedIss = {
    open_count: 10,
    aging_by_type: {
      total: { count: 10, median_age_days: 18.0, oldest_age_days: 95.0, aging: [{ bucket: '<7d', count: 2 }, { bucket: '7-30d', count: 4 }, { bucket: '30-90d', count: 3 }, { bucket: '>90d', count: 1 }] },
      feature: { count: 4, median_age_days: 22.0, oldest_age_days: 60.0, aging: [{ bucket: '<7d', count: 1 }, { bucket: '7-30d', count: 2 }, { bucket: '30-90d', count: 1 }, { bucket: '>90d', count: 0 }] },
      bug: { count: 3, median_age_days: 8.5, oldest_age_days: 95.0, aging: [{ bucket: '<7d', count: 1 }, { bucket: '7-30d', count: 1 }, { bucket: '30-90d', count: 0 }, { bucket: '>90d', count: 1 }] },
    },
    closed_recent: [
      { number: 90, created_at: '2026-12-08T00:00:00Z', closed_at: '2026-12-09T00:00:00Z', labels: [{ name: 'type/bug' }] }, // 24h
      { number: 91, created_at: '2026-12-06T00:00:00Z', closed_at: '2026-12-09T00:00:00Z', labels: [{ name: 'type/feature' }] }, // 72h
    ],
  };
  const resolved = M.resolveIssueTimeByType(precomputedIss, null, archivedSnap, { window: '7d', archived: true });
  assert.equal(resolved.sampled, false);
  const byKey = Object.fromEntries(resolved.groups.map((g) => [g.key, g]));
  assert.equal(byKey.total.openCount, 10);
  assert.equal(byKey.total.closeCycle.p50_hours, 48);
  assert.equal(byKey.feature.openCount, 4);
  assert.equal(byKey.feature.closeCycle.p50_hours, 72);
  assert.equal(byKey.bug.openCount, 3);
  assert.equal(byKey.bug.closeCycle.p50_hours, 24);

  // Post-upgrade observability with by_type.available === false must NOT overwrite closed_recent fallback with fake zeros
  // and must flag byTypePending so the UI discloses pending label backfill.
  const pendingDhIss = {
    available: true,
    opened: 2,
    closed: 2,
    open_backlog: 10,
    close_cycle: { samples: 2, p50_hours: 48, p90_hours: 72 },
    ttfr: { samples: 2, p50_hours: 2.0, p90_hours: 4.0 },
    by_type: {
      available: false,
      label_coverage_pct: 0,
      uncollected_count: 12,
      feature: { opened: null, closed: null, open_backlog: null, ttfr: { samples: 0, p50_hours: null, p90_hours: null }, close_cycle: { samples: 0, p50_hours: null, p90_hours: null } },
      bug: { opened: null, closed: null, open_backlog: null, ttfr: { samples: 0, p50_hours: null, p90_hours: null }, close_cycle: { samples: 0, p50_hours: null, p90_hours: null } },
    },
  };
  const resolvedPending = M.resolveIssueTimeByType(precomputedIss, pendingDhIss, archivedSnap, { window: '7d', archived: true });
  assert.equal(resolvedPending.byTypePending, true);
  const byKeyPending = Object.fromEntries(resolvedPending.groups.map((g) => [g.key, g]));
  assert.equal(byKeyPending.total.closeCycle.p50_hours, 48);
  assert.equal(byKeyPending.feature.closeCycle.p50_hours, 72);
  assert.equal(byKeyPending.bug.closeCycle.p50_hours, 24);
  assert.equal(byKeyPending.bug.closedCount, 1);

  // Older archived delivery payload with total close_cycle but no by_type still falls back to closed_recent for Feature/Bug.
  const legacyArchiveDhIss = {
    available: true,
    opened: 2,
    closed: 2,
    close_cycle: { samples: 2, p50_hours: 48, p90_hours: 72 },
    ttfr: { samples: 2, p50_hours: 2.0, p90_hours: 4.0 },
  };
  const resolvedLegacy = M.resolveIssueTimeByType(precomputedIss, legacyArchiveDhIss, archivedSnap, { window: '7d', archived: true });
  const byKeyLegacy = Object.fromEntries(resolvedLegacy.groups.map((g) => [g.key, g]));
  assert.equal(byKeyLegacy.total.closeCycle.p50_hours, 48);
  assert.equal(byKeyLegacy.feature.closeCycle.p50_hours, 72);
  assert.equal(byKeyLegacy.bug.closeCycle.p50_hours, 24);

  // Rendered HTML discloses pending label backfill and partial coverage notes cleanly.
  const pendingHtml = M.renderIssueModule(
    { sections: { issues: { data: precomputedIss } }, generated_at: archivedSnap.generated_at },
    { observability: { issues: pendingDhIss } },
    { report: {} },
    { window: '7d' },
  );
  assert.match(pendingHtml, /生命周期标签待回填/);

  const partialHtml = M.renderIssueModule(
    { sections: { issues: { data: precomputedIss } }, generated_at: archivedSnap.generated_at },
    { observability: { issues: { ...pendingDhIss, by_type: { ...pendingDhIss.by_type, available: true, label_coverage_pct: 60.0, uncollected_count: 4 } } } },
    { report: {} },
    { window: '7d' },
  );
  assert.match(partialHtml, /生命周期标签已覆盖 60\.0%/);
});

test('GSBManagementView renders committed plan origin tags, append-only progress updates, change logs, and frozen next-week badge without forbidden words', () => {
  const M = loadManagementView();
  const snap = {
    repo: 'ThinkFlowLab/LaunchPad',
    repo_url: 'https://github.com/ThinkFlowLab/LaunchPad',
    sections: { prs: { data: {} }, issues: { data: {} }, ci: { data: {} } },
  };
  const reportData = {
    repository: 'ThinkFlowLab/LaunchPad',
    roadmap: [],
    periods: [
      { period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track', revision: 2, updated_at: '2026-12-28T08:00:00Z' },
    ],
    selected_period_key: '2026-W53',
    report: {
      period_key: '2026-W53',
      period_label: '12/28 – 1/3',
      health_status: 'on_track',
      executive_summary: '承接上周计划并透明留痕推进。',
      next_week_plan_locked: true,
      next_week_plan_lock_reason: 'period_elapsed',
      weekly_plan: [
        {
          id: 'wp_1',
          title: '完成 v2.5 正式版发版',
          status: 'adjusted',
          progress: 60,
          note: '正在灰度验证',
          refs: ['#475'],
          locked_plan: true,
          origin_period_key: '2026-W52',
          progress_updates: [{ id: 'pu_1', at: '2026-12-28T07:00:00Z', text: 'RC2 已全量通过（#475）' }],
          change_log: [{ id: 'cl_1', at: '2026-12-28T08:00:00Z', action: 'defer', reason: '配合下游窗口顺延两天', adjusted_title: '1/2 正式发版' }],
        },
        {
          id: 'wp_2',
          title: '专项手工回归演练',
          status: 'closed',
          progress: 0,
          note: '',
          refs: [],
          locked_plan: true,
          origin_period_key: '2026-W52',
          change_log: [{ id: 'cl_2', at: '2026-12-28T08:15:00Z', action: 'close', reason: '已并入自动 Nightly 流水线' }],
        },
      ],
      next_week_plan: [
        { id: 'nw_1', title: '完成跨区灾备演练', target: 'RTO < 5 分钟', owner: '基础架构组' },
      ],
      custom_sections: [],
    },
    extension_summaries: [],
  };

  const html = M.render(snap, null, reportData, { window: '7d' });
  assert.match(html, /已调整 1/);
  assert.match(html, /data-origin="carried">承接自 2026-W52<\/span>/);
  assert.doesNotMatch(html, /临时新增/);
  assert.match(html, /RC2 已全量通过/);
  assert.match(html, /順延处理|顺延处理/);
  assert.match(html, /调整后：1\/2 正式发版/);
  assert.match(html, /配合下游窗口顺延两天/);
  assert.match(html, /mgmt-weekly-item is-closed/);
  assert.match(html, /已并入自动 Nightly 流水线/);
  assert.match(html, /计划已定稿/);

  // Adding ad-hoc weekly items not planned last week clearly tags them as「临时新增」alongside carried items
  const withAdhoc = {
    ...reportData,
    report: {
      ...reportData.report,
      weekly_plan: [
        ...reportData.report.weekly_plan,
        {
          id: 'wp_adhoc_1',
          title: '临时新增：紧急修复网关超时',
          status: 'in_progress',
          progress: 45,
          note: '定位到重试退避窗口过短',
          refs: ['#501'],
        },
      ],
    },
  };
  const htmlWithAdhoc = M.render(snap, null, withAdhoc, { window: '7d' });
  assert.match(htmlWithAdhoc, /mgmt-pill is-teal">临时新增 1<\/span>/);
  assert.match(htmlWithAdhoc, /mgmt-origin-tag is-added" data-origin="added">临时新增<\/span>/);
  assert.match(htmlWithAdhoc, /data-origin="carried">承接自 2026-W52<\/span>/);

  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(html.includes(forbidden), false, `governed plan HTML must not expose "${forbidden}"`);
    assert.equal(htmlWithAdhoc.includes(forbidden), false, `governed plan HTML with ad-hoc item must not expose "${forbidden}"`);
  }
});

test('inline GFM table serializer/parser and management-view renderer round-trip backslashes, pipes, and trailing backslashes without column drift', () => {
  const M = loadManagementView();
  const code = readFileSync(resolve('public-board/single-repo/editor/management-inline-editor.js'), 'utf8');
  const windowObj = {
    __LP_MGMT_INLINE_CFG__: { consoleOrigin: 'https://console.example.test', nonce: 'n1' },
    addEventListener: () => {},
    location: { hash: '#management' },
    parent: null,
  };
  vm.runInNewContext(code, {
    window: windowObj,
    document: { addEventListener: () => {} },
    URL,
    Date,
    console,
  }, { filename: 'management-inline-editor.js' });
  const E = windowObj.GSBManagementInlineEditor;

  const headers = ['路径\\列', '规则 | 条件', '末尾反斜杠\\'];
  const rows = [
    ['C:\\bot\\data', 'a | b \\| c', 'tail\\'],
    ['plain', 'x\\\\y', 'done'],
  ];
  const serialized = E.serializeGfmTable(headers, rows);
  const parsed = JSON.parse(JSON.stringify(E.parsePureGfmTable(serialized)));
  assert.deepEqual(parsed, { headers, rows });

  const renderedHtml = M.renderSafeMarkdown(serialized);
  assert.match(renderedHtml, /<th>路径\\列<\/th>/);
  assert.match(renderedHtml, /<th>规则 \| 条件<\/th>/);
  assert.match(renderedHtml, /<th>末尾反斜杠\\<\/th>/);
  assert.match(renderedHtml, /<td>C:\\bot\\data<\/td>/);
  assert.match(renderedHtml, /<td>a \| b \\\| c<\/td>/);
  assert.match(renderedHtml, /<td>tail\\<\/td>/);
});

test('GSBManagementView renders legacy issues, quality hardening tasks, PR 4-stage timing, and multi-group AND/OR/NOT PR & Issue label filters in exact vertical order', () => {
  const M = loadManagementView();

  // Boolean label rule evaluator truth table (case-insensitive, arbitrary AND / OR / NOT nesting)
  const complexRule = {
    op: 'and',
    rules: [
      {
        op: 'or',
        rules: [
          { op: 'label', label: 'priority/p0' },
          { op: 'label', label: 'priority/p1' },
        ],
      },
      { op: 'label', label: 'type/bug' },
      { op: 'not', rule: { op: 'label', label: 'wontfix' } },
    ],
  };
  assert.equal(M.evaluateLabelRule(complexRule, [{ name: 'Priority/P0' }, { name: 'type/bug' }]), true);
  assert.equal(M.evaluateLabelRule(complexRule, [{ name: 'priority/p1' }, { name: 'type/bug' }, { name: 'wontfix' }]), false);
  assert.equal(M.evaluateLabelRule(complexRule, [{ name: 'priority/p0' }, { name: 'type/feature' }]), false);
  assert.equal(M.formatLabelRuleText(complexRule), '(priority/p0 或 priority/p1) 与 type/bug 与 非 wontfix');

  // Negated compound group: NOT (draft OR wip)
  const notGroup = {
    op: 'not',
    rule: { op: 'or', rules: [{ op: 'label', label: 'draft' }, { op: 'label', label: 'wip' }] },
  };
  assert.equal(M.evaluateLabelRule(notGroup, ['ready']), true);
  assert.equal(M.evaluateLabelRule(notGroup, ['WIP']), false);
  assert.equal(M.formatLabelRuleText(notGroup), '非 (draft 或 wip)');

  const snap = {
    repo: 'acme/platform',
    repo_url: 'https://github.com/acme/platform',
    sections: {
      prs: {
        data: {
          open_count: 2,
          items: [
            { number: 101, title: 'Fix scheduler race', url: 'https://github.com/acme/platform/pull/101', labels: [{ name: 'type/bug', color: 'd73a4a' }, { name: 'priority/p0', color: 'b60205' }], ci: { state: 'success' }, age_days: 2, updated_at: '2026-12-29T10:00:00Z' },
            { number: 102, title: 'Draft experiment', url: 'https://github.com/acme/platform/pull/102', labels: [{ name: 'type/bug', color: 'd73a4a' }, { name: 'priority/p0', color: 'b60205' }, { name: 'wontfix', color: 'cccccc' }], ci: { state: 'pending' }, age_days: 5, updated_at: '2026-12-29T09:00:00Z' },
          ],
          recent_merged: [
            { number: 99, title: 'Merge hotfix', url: 'https://github.com/acme/platform/pull/99', labels: [{ name: 'release/hotfix', color: '0075ca' }], merged_at: '2026-12-28T12:00:00Z', updated_at: '2026-12-28T12:00:00Z' },
          ],
        },
      },
      issues: {
        data: {
          open_count: 2,
          items: [
            { number: 501, title: 'Memory leak under burst', url: 'https://github.com/acme/platform/issues/501', labels: [{ name: 'type/bug', color: 'd73a4a' }, { name: 'priority/p0', color: 'b60205' }], assignees: ['alice'], age_days: 3, updated_at: '2026-12-29T08:00:00Z' },
            { number: 502, title: 'Docs typo', url: 'https://github.com/acme/platform/issues/502', labels: [{ name: 'docs', color: '0e8a16' }], assignees: [], age_days: 1, updated_at: '2026-12-29T07:00:00Z' },
          ],
          closed_recent: [],
        },
      },
      ci: { data: { main: { success_rate: 95, success: 19, failure: 1, total: 20 } } },
    },
  };
  const delivery = {
    default_branch: 'main',
    observability: {
      dwell: {
        draft_to_ready: { samples: 6, p50_hours: 1.5, p90_hours: 4.0 },
        ttfr: { samples: 8, p50_hours: 0.5, p90_hours: 2.0, within_30m_pct: 62.5, within_1h_pct: 87.5, working_hours: { samples: 6, p50_hours: 0.4, p90_hours: 1.2 }, non_working_hours: { samples: 2, p50_hours: 1.8, p90_hours: 2.4 } },
        review_to_approval: { samples: 7, p50_hours: 3.0, p90_hours: 9.0 },
        approval_to_merge: { samples: 7, p50_hours: 0.75, p90_hours: 2.5 },
        ready_to_merge: { samples: 7, p50_hours: 4.25, p90_hours: 13.5 },
        review_rounds: { samples: 7, p50: 1, p95: 2 },
        changes_requested_rate_pct: 14.3,
      },
    },
  };
  const reportData = {
    repository: 'acme/platform',
    roadmap: [{ id: 'rm_1', title: 'M1 核心稳定', target_date: '2027-01', status: 'on_track', progress: 60, summary: '推进中' }],
    filter_groups: {
      prs: [
        { id: 'prg_1', title: '高优缺陷 PR', scope: 'open', rule: complexRule, max_items: 20 },
        { id: 'prg_2', title: '近期热修复 PR', scope: 'recent_merged', rule: { op: 'label', label: 'release/hotfix' }, max_items: 20 },
      ],
      issues: [
        { id: 'isg_1', title: 'P0/P1 紧急缺陷', scope: 'open', rule: complexRule, max_items: 20 },
        { id: 'isg_2', title: '非文档开放事项', scope: 'open', rule: { op: 'not', rule: { op: 'label', label: 'docs' } }, max_items: 20 },
      ],
    },
    periods: [{ period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track', revision: 1, updated_at: '2026-12-29T10:00:00Z' }],
    selected_period_key: '2026-W53',
    report: {
      period_key: '2026-W53',
      period_label: '12/28 – 1/3',
      health_status: 'on_track',
      executive_summary: '全量纵向布局与标签组合筛选验证。',
      legacy_issues: [{ id: 'leg_1', title: '历史跨区心跳抖动未完全根除', status: 'at_risk', progress: 40, owner: '内核组', note: '持续抓包中', refs: ['#501'] }],
      weekly_plan: [{ id: 'wp_1', title: '完成核心稳定性修复', status: 'in_progress', progress: 70, note: '', refs: ['#101'] }],
      next_week_plan: [{ id: 'nw_1', title: '全量回归发版', target: '0 阻塞', owner: '发版组' }],
      quality_tasks: [{ id: 'qt_1', title: '补齐内存泄漏长压测门禁', status: 'in_progress', progress: 50, owner: '质量组', note: '覆盖 24h 稳定性压测', refs: ['#501'] }],
      custom_sections: [{ id: 'sec_1', title: '客户试点进展', enabled: true, layout: 'markdown', badges: [], items: [], markdown: '- 客户 A 验收通过' }],
    },
    extension_summaries: [],
  };

  const html = M.render(snap, delivery, reportData, { window: '7d' });

  // Verify exact top-to-bottom vertical section order
  const order = [
    'id="mgmt-sec-legacy"',
    'id="mgmt-sec-roadmap-weekly"',
    'id="mgmt-sec-next-week"',
    'id="mgmt-sec-quality"',
    'id="mgmt-sec-ecosystem"',
    'id="mgmt-sec-prs"',
    'id="mgmt-sec-issues"',
    'id="mgmt-sec-tests"',
    'id="mgmt-sec-block-0"',
  ];
  let prev = -1;
  for (const marker of order) {
    const pos = html.indexOf(marker);
    assert.ok(pos > prev, `Expected ${marker} after previous section (pos=${pos}, prev=${prev})`);
    prev = pos;
  }

  // PR 4-stage timing metrics
  assert.match(html, /PR 各阶段处理时间统计/);
  assert.match(html, /Draft → Ready/);
  assert.match(html, /首次有效反馈 \(TTFR\)/);
  assert.match(html, /检视 → 正式批准/);
  assert.match(html, /获批 → 合入/);
  assert.match(html, /1\.5h/);
  assert.match(html, /3\.0h/);
  assert.match(html, /45m/);

  // Multi-group label filter results (PR #101 matches, #102 excluded by NOT wontfix; #99 matches recent_merged)
  const prFilterHtml = M.renderFilterGroupsBlock(reportData.filter_groups.prs, snap, 'prs', 'https://github.com/acme/platform');
  assert.match(prFilterHtml, /高优缺陷 PR/);
  assert.match(prFilterHtml, /#101/);
  assert.doesNotMatch(prFilterHtml, /Draft experiment/);
  assert.match(prFilterHtml, /近期热修复 PR/);
  assert.match(prFilterHtml, /#99/);

  const issFilterHtml = M.renderFilterGroupsBlock(reportData.filter_groups.issues, snap, 'issues', 'https://github.com/acme/platform');
  assert.match(issFilterHtml, /P0\/P1 紧急缺陷/);
  assert.match(issFilterHtml, /#501/);
  assert.match(issFilterHtml, /非文档开放事项/);
  assert.doesNotMatch(issFilterHtml, /Docs typo/);

  assert.match(html, /高优缺陷 PR/);
  assert.match(html, /P0\/P1 紧急缺陷/);

  // Zero forbidden admin words on public board
  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(html.includes(forbidden), false, `public board HTML must not expose "${forbidden}"`);
  }
});

test('GSBManagementView filters catalog scheduled workflows by scheduled/dispatch events, ignores PR/push runs & cancelled conclusions, and renders alongside extension summary cards', () => {
  const M = loadManagementView();
  const prFailures = Array.from({ length: 9 }, (_, i) => ({
    id: 2000 + i,
    event: 'pull_request',
    conclusion: 'failure',
    status: 'completed',
  }));
  const snap = {
    repo: 'acme/platform',
    repo_url: 'https://github.com/acme/platform',
    sections: {
      prs: { data: {} },
      issues: { data: {} },
      ci: {
        data: {
          catalog: [
            {
              name: 'Nightly E2E',
              state: 'active',
              schedule_status: { is_scheduled: true, cst_summary: '每日 02:00' },
              triggers: [{ event: 'schedule' }, { event: 'pull_request' }],
              calendar_30d: [
                [{ id: 1001, event: 'schedule', conclusion: 'success', status: 'completed' }, ...prFailures],
                [{ id: 1002, event: 'schedule', conclusion: 'cancelled', status: 'completed' }],
              ],
              last_run: { id: 2008, event: 'pull_request', conclusion: 'failure', status: 'completed' },
            },
            {
              name: 'Weekly Soak',
              state: 'active',
              schedule_status: { is_scheduled: true, cst_summary: '每周日 03:00' },
              triggers: [{ event: 'schedule' }, { event: 'push' }],
              calendar_30d: [[{ id: 3001, event: 'push', conclusion: 'failure', status: 'completed' }]],
              last_run: { id: 3001, event: 'push', conclusion: 'failure', status: 'completed' },
            },
            {
              name: 'PR Checks',
              state: 'active',
              schedule_status: { is_scheduled: false },
              triggers: [{ event: 'pull_request' }],
              calendar_30d: [[{ id: 4001, event: 'pull_request', conclusion: 'success', status: 'completed' }]],
            },
          ],
        },
      },
    },
  };
  const reportData = {
    repository: 'acme/platform',
    roadmap: [],
    periods: [],
    selected_period_key: null,
    report: null,
    extension_summaries: [
      {
        slug: 'perf',
        tab_title: '性能压测',
        title: '72h 性能压测',
        status: 'good',
        headline: { value: '142 ms', label: 'P99 延迟' },
        badges: [{ text: '零泄漏', tone: 'good' }],
        notes: ['稳态 RSS 486 MB'],
        updated_at: '2026-12-30T03:00:00Z',
        href: '#perf',
      },
    ],
  };

  const html = M.render(snap, null, reportData, { window: '7d' });
  assert.match(html, /定时 CI 与专项测试执行情况/);
  assert.match(html, /1 条正常 · 1 条待运行/);
  assert.match(html, /Nightly E2E/);
  assert.match(html, /每日 02:00/);
  assert.match(html, /每周日 03:00/);
  assert.match(html, /100\.0%/);
  assert.match(html, /100\.0% \(1\/1 · 近10次\)/);
  assert.doesNotMatch(html, /10\.0%/);
  assert.match(html, /近期失败 \/ 连败<\/span>\s*<span class="mgmt-stat-val num is-good">0 次<\/span>/);
  assert.match(html, /无近期记录/);
  assert.match(html, /定时 CI 工作流明细（全部 2 条）/);
  assert.match(html, /class="mgmt-sched-name-cell"/);
  assert.match(html, /class="mgmt-sched-last-cell"/);
  assert.match(html, /专项测试报告摘要/);
  assert.match(html, /142 ms/);
  assert.doesNotMatch(html, /PR Checks/);
});

test('PR B: renderSafeMarkdown supports fenced code & safe bitmap images while blocking SVG/presigned/XSS, and executive_summary renders rich Markdown', () => {
  const M = loadManagementView();
  const sha = 'a'.repeat(64);
  const md = [
    '## 本期亮点',
    '',
    '```sh',
    'npm run check && echo "<script>bad</script>"',
    '```',
    '',
    `![压测截图](./data/report-assets/${sha}.png)`,
    '![外链位图](https://cdn.example.com/chart.webp)',
    '![被拦截SVG](https://cdn.example.com/evil.svg)',
    '![被拦截预签名](https://s3.example.com/a.png?X-Amz-Signature=deadbeef)',
    '![被拦截HTTP](http://insecure.example.com/a.png)',
    '![被拦截DATA](data:image/png;base64,AAAA)',
  ].join('\n');
  const html = M.renderSafeMarkdown(md, 'https://github.com/acme/demo');
  assert.match(html, /<pre class="mgmt-md-code" data-lang="sh"><code>/);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.match(html, new RegExp(`data-mgmt-lightbox-src="\\.\\/data\\/report-assets\\/${sha}\\.png"`));
  assert.match(html, /<figcaption>压测截图<\/figcaption>/);
  assert.match(html, /data-mgmt-lightbox-src="https:\/\/cdn\.example\.com\/chart\.webp"/);
  assert.doesNotMatch(html, /evil\.svg/);
  assert.doesNotMatch(html, /X-Amz-Signature/);
  assert.doesNotMatch(html, /insecure\.example\.com/);
  assert.doesNotMatch(html, /data:image\/png/);

  // Rich multi-line executive_summary uses renderSafeMarkdown with lightbox figure
  const pageHtml = M.render(
    { repo: 'acme/demo', sections: {} },
    null,
    {
      repository: 'acme/demo',
      roadmap: [],
      periods: [{ period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track' }],
      selected_period_key: '2026-W53',
      report: {
        period_key: '2026-W53',
        period_label: '12/28 – 1/3',
        health_status: 'on_track',
        executive_summary: `核心进展：\n\n- 完成架构升级\n\n![总评图表](./data/report-assets/${sha}.png)`,
        ecosystem_section: {
          layout: 'items',
          badges: [{ text: '2 家试点', tone: 'good' }],
          items: [{ id: 'e1', title: '客户 X 完成联调', status_label: '验收通过', tone: 'good', detail: '零阻塞', owner: '生态组', url: null }],
          markdown: '',
        },
      },
    },
    { window: '7d' },
  );
  assert.match(pageHtml, /data-testid="mgmt-exec-summary-rich"/);
  assert.match(pageHtml, /data-mgmt-lightbox-src="\.\/data\/report-assets\//);
  assert.match(pageHtml, /id="mgmt-sec-ecosystem"[^>]*data-testid="mgmt-sec-ecosystem"/);
  assert.match(pageHtml, /客户 X 完成联调/);
  assert.doesNotMatch(pageHtml, /id="mgmt-sec-ecosystem"[^>]*data-empty="true"/);
});

test('PR B: Scheduled CI renders ALL (>10) workflows without 6-item cap, shows explicit frequencies, enhanced summary.json metrics/calendar, and live/archived embedded widgets', () => {
  const staticTabCode = readFileSync(resolve('public-board/single-repo/static/static-tab.js'), 'utf8');
  const mgmtCode = readFileSync(resolve('public-board/single-repo/static/management-view.js'), 'utf8');
  const windowObj = {};
  vm.runInNewContext(staticTabCode, { window: windowObj, URL, Date, console }, { filename: 'static-tab.js' });
  vm.runInNewContext(mgmtCode, { window: windowObj, URL, Date, console }, { filename: 'management-view.js' });
  const M = windowObj.GSBManagementView;

  // 10 scheduled workflows (all must be rendered, zero 6-item cap)
  const catalog = Array.from({ length: 10 }, (_, idx) => ({
    name: `Scheduled Suite #${idx + 1}`,
    state: 'active',
    schedule_status: { is_scheduled: true, cst_summary: idx % 2 === 0 ? `每天 0${idx % 6}:00` : '每 6 小时' },
    triggers: [{ event: 'schedule' }],
    stats_7d: { total: 7, success: 7, failure: 0, success_rate: 100, median_duration_s: 120 },
    last_run: { event: 'schedule', conclusion: 'success', created_at: '2026-12-31T01:00:00Z' },
  }));
  const snap = { repo: 'acme/sci', sections: { ci: { data: { catalog, pull_request: { total: 30, success: 29, success_rate: 96.7 } } } } };

  const liveReport = {
    repository: 'acme/sci',
    roadmap: [],
    defaults: {
      embedded_widgets: [
        { id: 'ew_1', slug: 'ci-health', title: '每日构建矩阵', entry: 'widget.html?embed=1', placement: 'section', height: 520 },
      ],
    },
    available_widgets: [
      { slug: 'ci-health', title: 'CI 矩阵', routing_mode: 'static', published: true, has_widget_entry: true, revision: 2, last_collected_at: 1700000000000 },
    ],
    extension_summaries: [
      {
        slug: 'nightly-bench',
        tab_title: '基准测试',
        title: '基准回归',
        status: 'good',
        headline: { value: '99.4%', label: '近 14 天通过率' },
        metrics: [
          { label: 'P99 延迟', value: '128ms', delta: '-12%', delta_tone: 'good', sub: '较上周' },
          { label: '显存峰值', value: '14.2GB', delta: '+0.1GB', delta_tone: 'neutral' },
        ],
        calendar: [
          { date: '12-29', status: 'good', label: '通过', detail: '48/48' },
          { date: '12-30', status: 'warn', label: '抖动', detail: '47/48' },
          { date: '12-31', status: 'good', label: '通过', detail: '48/48' },
        ],
        badges: [],
        notes: [],
        href: '#nightly-bench',
      },
    ],
    periods: [{ period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track' }],
    selected_period_key: '2026-W53',
    report: { period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track' },
  };

  const liveHtml = M.render(snap, null, liveReport, { window: '7d', independentOrigin: true });
  assert.match(liveHtml, /定时 CI 工作流明细（全部 10 条）/);
  for (let i = 1; i <= 10; i++) {
    assert.match(liveHtml, new RegExp(`Scheduled Suite #${i}`), `Scheduled Suite #${i} must not be truncated`);
  }
  assert.match(liveHtml, /data-testid="mgmt-sched-freq">每天 00:00/);
  assert.match(liveHtml, /data-testid="mgmt-sched-freq">每 6 小时/);
  assert.match(liveHtml, /data-testid="mgmt-ext-metrics-nightly-bench"/);
  assert.match(liveHtml, /-12%/);
  assert.match(liveHtml, /data-testid="mgmt-ext-calendar-nightly-bench"/);
  assert.match(liveHtml, /src="\.\/apps\/ci-health\/widget\.html\?embed=1"/);

  // Archived mode plays back immutable archived widget URL when archived_widgets contains status='archived'
  const archivedReport = {
    ...liveReport,
    report: {
      period_key: '2026-W52',
      period_label: '12/21 – 12/27',
      health_status: 'on_track',
      period_locked: true,
      sealed_at: '2026-12-27T16:00:00Z',
      roadmap_snapshot: [],
      archive_snapshot: {
        captured_at: '2026-12-27T16:00:00Z',
        snapshot_generated_at: '2026-12-27T15:50:00Z',
        delivery_sampled_at: null,
        filter_groups: { prs: [], issues: [] },
        extension_summaries: [],
        archived_widgets: [
          {
            id: 'ew_1',
            slug: 'ci-health',
            tab_title: 'CI 矩阵',
            title: '历史 CI 健康矩阵',
            entry: 'widget.html',
            placement: 'replace_scheduled_ci',
            height: 500,
            routing_mode: 'static',
            archive_base_path: './report-archives/2026-W52/apps/ci-health/',
            file_count: 4,
            total_bytes: 12000,
            status: 'archived',
          },
        ],
        snapshot_slice: snap,
        delivery_7d: null,
        delivery_30d: null,
      },
    },
  };
  const archHtml = M.render(snap, null, archivedReport, { window: '7d', independentOrigin: true });
  assert.match(archHtml, /历史归档快照/);
  assert.match(archHtml, /src="\.\/report-archives\/2026-W52\/apps\/ci-health\/widget\.html"/);
  assert.doesNotMatch(archHtml, /定时 CI 工作流明细/, 'replace_scheduled_ci replaces default scheduled CI table');
});

test('GSBManagementView discloses snapshot pool truncation and resolves string-array label_catalog + label_colors in view and inline editor', () => {
  const M = loadManagementView();
  const recentMerged = Array.from({ length: 15 }, (_, i) => ({
    number: 300 + i,
    title: `Merged feature #${300 + i}`,
    url: `https://github.com/acme/platform/pull/${300 + i}`,
    state: 'closed',
    merged_at: '2026-12-28T10:00:00Z',
    labels: [{ name: 'bug', color: 'd73a4a' }],
  }));
  const snap = {
    repo: 'acme/platform',
    repo_url: 'https://github.com/acme/platform',
    sections: {
      prs: {
        data: {
          items: [],
          recent_merged: recentMerged,
          recent_merged_total: 40,
          merged_30d: 40,
        },
      },
      issues: {
        data: {
          items: [
            { number: 10, title: 'Open bug', state: 'open', labels: [{ name: 'bug', color: 'd73a4a' }] },
          ],
          closed_recent: [],
          label_catalog: ['bug', 'release-blocker', 'unused-tag'],
          label_colors: { bug: 'd73a4a', 'release-blocker': 'b60205', 'unused-tag': '0e8a16' },
          unused_labels: ['release-blocker', 'unused-tag'],
        },
      },
    },
  };

  // Truncation disclosure: 15 sampled out of 40 merged PRs must NOT present 15 as an unqualified total.
  const meta = M.collectSnapshotItemsWithMeta(snap, 'prs', 'recent_merged');
  assert.equal(meta.truncated, true);
  assert.equal(meta.poolCount, 15);
  assert.equal(meta.totalCount, 40);
  const blockHtml = M.renderFilterGroupsBlock(
    [{ id: 'prg_m', title: '近 30 天已合入缺陷 PR', scope: 'recent_merged', rule: { op: 'label', label: 'bug' }, max_items: 100 }],
    snap,
    'prs',
    'https://github.com/acme/platform',
  );
  assert.match(blockHtml, /≥ 15 条（快照抽样）/);
  assert.match(blockHtml, /快照当前保留最近 15 \/ 40 条近 30 天已合入PR/);

  // Color map resolves string-array label_catalog + label_colors even for unused labels.
  const colorMap = M.collectLabelColorMap(snap);
  assert.equal(colorMap.get('release-blocker'), '#b60205');
  assert.equal(colorMap.get('unused-tag'), '#0e8a16');

  // Inline editor autocomplete includes ALL string-array label_catalog entries (including unused labels).
  const editorCode = readFileSync(resolve('public-board/single-repo/editor/management-inline-editor.js'), 'utf8');
  const noop = () => {};
  const win = {
    __LP_MGMT_INLINE_CFG__: { consoleOrigin: 'https://console.example', nonce: 'n1' },
    parent: { postMessage: noop },
    addEventListener: noop,
    location: { hash: '#management', search: '' },
  };
  const doc = {
    addEventListener: noop,
    getElementById: () => null,
    createElement: () => ({ append: noop, replaceChildren: noop }),
    body: { append: noop },
  };
  vm.runInNewContext(editorCode, { window: win, document: doc, URL, Date, console, setTimeout }, { filename: 'management-inline-editor.js' });
  const suggested = [...win.GSBManagementInlineEditor.collectRepoLabelNames(snap)];
  assert.deepEqual(suggested, ['bug', 'release-blocker', 'unused-tag']);
});

test('management-view renders truthful per-part historical archive playback (complete / partial / none), never leaks live data into archived periods, and falls back to original_target when note is omitted', () => {
  const M = loadManagementView();
  const frozenSnap = { repo: 'acme/sci', repo_url: 'https://github.com/acme/sci', sections: { prs: { data: { open_count: 3 } }, issues: { data: { open_count: 4 } }, ci: { data: { main: { success_rate: 98, success: 49, total: 50 } } } } };
  const liveSnap = { repo: 'acme/sci', repo_url: 'https://github.com/acme/sci', sections: { prs: { data: { open_count: 999 } }, issues: { data: { open_count: 888 } }, ci: { data: { main: { success_rate: 12, success: 1, total: 8 } } } } };
  const frozenDelivery = { velocity: { merged_7d_count: 14, merge_time_p50_hours: 2.5 }, observability: { dwell: { draft_to_ready: { samples: 4, p50_hours: 1.0, p90_hours: 2.0 }, ttfr: { samples: 4, p50_hours: 0.5, p90_hours: 1.0 }, review_to_approval: { samples: 4, p50_hours: 1.0, p90_hours: 2.0 }, approval_to_merge: { samples: 4, p50_hours: 0.25, p90_hours: 0.5 }, ready_to_merge: { samples: 4, p50_hours: 1.75, p90_hours: 3.5 } } } };
  const liveDelivery = { velocity: { merged_7d_count: 777, merge_time_p50_hours: 99 } };

  // 1. Complete archive snapshot: renders frozen Roadmap + snapshot_slice + delivery_7d and ignores liveSnap/liveDelivery.
  const archivedWithSnap = M.render(liveSnap, liveDelivery, {
    repository: 'acme/sci',
    schedule: { timezone: 'Asia/Shanghai', weekday: 1, time: '00:00', auto_rollover: true },
    roadmap: [{ title: '当前路线图', status: 'on_track', progress: 90 }],
    defaults: { show_roadmap: true },
    periods: [
      { period_key: '2026-W53', period_label: '12/28 – 1/3', period_locked: false },
      { period_key: '2026-W52', period_label: '12/21 – 12/27', period_locked: true, has_archive_snapshot: true },
    ],
    selected_period_key: '2026-W52',
    report: {
      period_key: '2026-W52',
      period_label: '12/21 – 12/27',
      health_status: 'on_track',
      executive_summary: '历史周报已封存',
      period_locked: true,
      period_lock_reason: 'period_elapsed',
      sealed_at: '2026-12-27T16:00:00.000Z',
      roadmap_snapshot: [{ title: 'W52 冻结里程碑', target_date: '2026-12', status: 'done', progress: 100, summary: '历史快照' }],
      archive_snapshot: {
        captured_at: '2026-12-27T16:00:00.000Z',
        snapshot_slice: frozenSnap,
        delivery_7d: frozenDelivery,
        delivery_30d: frozenDelivery,
        filter_groups: { prs: [], issues: [] },
        extension_summaries: [],
      },
      weekly_plan: [{
        id: 'wp_compact',
        title: '承接的大文本目标项',
        status: 'in_progress',
        progress: 20,
        note: '',
        refs: [],
        locked_plan: true,
        origin_period_key: '2026-W51',
        original_title: '承接的大文本目标项',
        original_target: '原定目标兜底展示文案',
        original_owner: '平台组',
      }],
      next_week_plan: [],
      custom_sections: [],
    },
    extension_summaries: [],
  }, { window: '7d' });

  assert.match(archivedWithSnap, /已封存 · 历史归档/);
  assert.match(archivedWithSnap, /data-testid="mgmt-archive-banner" data-has-snapshot="true" data-archive-state="complete"/);
  assert.match(archivedWithSnap, /北京时间/);
  assert.match(archivedWithSnap, /W52 冻结里程碑/);
  assert.match(archivedWithSnap, /原定目标兜底展示文案/);
  assert.doesNotMatch(archivedWithSnap, /当前路线图/);
  assert.doesNotMatch(archivedWithSnap, /999/);
  assert.doesNotMatch(archivedWithSnap, /888/);
  assert.doesNotMatch(archivedWithSnap, /777/);
  assert.match(archivedWithSnap, /2026-W52（12\/21 – 12\/27 · 已封存）/);
  assert.match(archivedWithSnap, /2026-W53（12\/28 – 1\/3 · 当前）/);
  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(archivedWithSnap.includes(forbidden), false, `archived HTML must not contain "${forbidden}"`);
  }

  // 2. Partial archive (snapshot_slice missing, delivery_7d present): NEVER leaks liveSnap (999/888) and truthfully discloses missing parts!
  const archivedPartial = M.render(liveSnap, liveDelivery, {
    repository: 'acme/sci',
    schedule: { timezone: 'Asia/Shanghai', weekday: 1, time: '00:00', auto_rollover: true },
    roadmap: [{ title: '当前路线图不应泄露', status: 'on_track', progress: 90 }],
    defaults: { show_roadmap: true },
    periods: [{ period_key: '2026-W51', period_label: '12/14 – 12/20', period_locked: true, has_archive_snapshot: true }],
    selected_period_key: '2026-W51',
    report: {
      period_key: '2026-W51',
      period_label: '12/14 – 12/20',
      health_status: 'on_track',
      period_locked: true,
      sealed_at: '2026-12-20T16:00:00.000Z',
      roadmap_snapshot: [{ title: 'W51 里程碑', status: 'done', progress: 100 }],
      archive_snapshot: {
        captured_at: '2026-12-20T16:00:00.000Z',
        snapshot_slice: null,
        delivery_7d: frozenDelivery,
        delivery_30d: frozenDelivery,
        filter_groups: { prs: [], issues: [] },
        extension_summaries: [],
      },
      weekly_plan: [],
      next_week_plan: [],
      custom_sections: [],
    },
    extension_summaries: [],
  }, { window: '7d' });
  assert.match(archivedPartial, /data-testid="mgmt-archive-banner" data-has-snapshot="partial" data-archive-state="partial"/);
  assert.match(archivedPartial, /封存时未采集到 PR \/ Issue \/ CI 看板快照与每日趋势/);
  assert.match(archivedPartial, /看板快照未采集/);
  assert.doesNotMatch(archivedPartial, /999/);
  assert.doesNotMatch(archivedPartial, /888/);
  assert.doesNotMatch(archivedPartial, /当前路线图不应泄露/);

  // 3. No archive snapshot at all (e.g. overdue/pre-archival): renders truthful "未采集" modules and NEVER leaks live Roadmap, liveSnap, or liveDelivery!
  const archivedNone = M.render(liveSnap, liveDelivery, {
    repository: 'acme/sci',
    schedule: { timezone: 'Asia/Shanghai', weekday: 1, time: '00:00', auto_rollover: true },
    roadmap: [{ title: '当前路线图不应泄露', status: 'on_track', progress: 90 }],
    defaults: { show_roadmap: true },
    periods: [{ period_key: '2026-W40', period_label: '9/28 – 10/4', period_locked: true, has_archive_snapshot: false }],
    selected_period_key: '2026-W40',
    report: {
      period_key: '2026-W40',
      period_label: '9/28 – 10/4',
      health_status: 'on_track',
      period_locked: true,
      roadmap_snapshot: null,
      archive_snapshot: null,
      weekly_plan: [],
      next_week_plan: [],
      custom_sections: [],
    },
    extension_summaries: [],
  }, { window: '7d' });
  assert.match(archivedNone, /data-testid="mgmt-archive-banner" data-has-snapshot="false" data-archive-state="none"/);
  assert.match(archivedNone, /下方研发与测试统计显示为「未采集」，不混入当前实时数据/);
  assert.match(archivedNone, /data-archive-missing="true"/);
  assert.doesNotMatch(archivedNone, /当前路线图不应泄露/);
  assert.doesNotMatch(archivedNone, /999/);
  assert.doesNotMatch(archivedNone, /888/);
  assert.doesNotMatch(archivedNone, /777/);

  // 4. Empty frozen roadmap_snapshot ([]) must stay empty rather than leaking live roadmap into historical playback.
  const archivedEmptyRoadmap = M.render(liveSnap, liveDelivery, {
    repository: 'acme/sci',
    schedule: { timezone: 'Asia/Shanghai', weekday: 1, time: '00:00', auto_rollover: true },
    roadmap: [{ title: '后来新增的当前路线图', status: 'on_track', progress: 40 }],
    defaults: { show_roadmap: true },
    periods: [{ period_key: '2026-W50', period_label: '12/7 – 12/13', period_locked: true, has_archive_snapshot: true }],
    selected_period_key: '2026-W50',
    report: {
      period_key: '2026-W50',
      period_label: '12/7 – 12/13',
      health_status: 'on_track',
      period_locked: true,
      roadmap_snapshot: [],
      archive_snapshot: {
        captured_at: '2026-12-13T16:00:00.000Z',
        snapshot_slice: frozenSnap,
        delivery_7d: frozenDelivery,
        delivery_30d: frozenDelivery,
        filter_groups: { prs: [], issues: [] },
        extension_summaries: [],
      },
      weekly_plan: [],
      next_week_plan: [],
      custom_sections: [],
    },
    extension_summaries: [],
  }, { window: '7d' });
  assert.doesNotMatch(archivedEmptyRoadmap, /后来新增的当前路线图/);
});

test('PR B review regressions: renderSafeMarkdown never hangs on spaced/punctuated/4-backtick/unclosed fences, and PR Gate strictly excludes scheduled CI failures', () => {
  const M = loadManagementView();

  // 1. Fenced code edge cases (spaced info string, C#, 4-backtick fence, unclosed fence) must terminate cleanly
  const trickyMd = [
    '```js title="demo"',
    'console.log("ok");',
    '```',
    '',
    '```c#',
    'var x = 1;',
    '```',
    '',
    '````markdown',
    '```ts',
    'const nested = true;',
    '```',
    '````',
    '',
    '```python unclosed',
    'print(42)',
  ].join('\n');
  const mdHtml = M.renderSafeMarkdown(trickyMd, 'https://github.com/acme/demo');
  assert.match(mdHtml, /<pre class="mgmt-md-code" data-lang="js"><code>console\.log\(&quot;ok&quot;\);<\/code><\/pre>/);
  assert.match(mdHtml, /<pre class="mgmt-md-code" data-lang="c"><code>var x = 1;<\/code><\/pre>/);
  assert.match(mdHtml, /const nested = true;/);
  assert.match(mdHtml, /print\(42\)/);

  // 2. When ONLY scheduled runs fail (polluting legacy ci.main / red_streak_main / latest_main / failures_7d),
  //    PR / Commit Gate summary with ci.gate stays green and reports gate-only numbers (including merge_group/push).
  const snapWithGate = {
    repo: 'acme/demo',
    sections: {
      ci: {
        data: {
          main: { total: 13, success: 10, failure: 3, success_rate: 76.9 },
          pull_request: { total: 20, success: 19, failure: 1, success_rate: 95.0, median_duration_s: 210 },
          red_streak_main: 3,
          latest_main: { run: { event: 'schedule', conclusion: 'failure' } },
          failures_7d: 5,
          gate: {
            all: { total: 25, success: 25, failure: 0, success_rate: 100.0, median_duration_s: 180, p90_duration_s: 300 },
            main: { total: 5, success: 5, failure: 0, success_rate: 100.0, median_duration_s: 160 },
            pull_request: { total: 20, success: 20, failure: 0, success_rate: 100.0, median_duration_s: 185 },
            runs_sampled: 25,
            failures_7d: 0,
            red_streak_main: 0,
            latest_main: { run: { event: 'merge_group', conclusion: 'success' } },
          },
        },
      },
    },
  };
  const gateHtml = M.renderPrGateSummaryBlock(snapWithGate, { guardrails: { main_ci: { status: 'broken' } } });
  assert.match(gateHtml, /100\.0%/);
  assert.match(gateHtml, /通过 25\/25 次/);
  assert.match(gateHtml, /主干绿灯/);
  assert.match(gateHtml, /近 7 天门禁失败 0 次/);
  assert.doesNotMatch(gateHtml, /主干告警/);
  assert.doesNotMatch(gateHtml, /76\.9%/);

  // 3. Older snapshot WITHOUT ci.gate also NEVER misreports scheduled failures as 主干告警!
  const snapLegacyOnly = {
    repo: 'acme/demo',
    sections: {
      ci: {
        data: {
          main: { total: 13, success: 10, failure: 3, success_rate: 76.9 },
          pull_request: { total: 10, success: 10, failure: 0, success_rate: 100.0, median_duration_s: 200 },
          red_streak_main: 3,
          latest_main: { run: { event: 'schedule', conclusion: 'failure' } },
          failures_7d: 5,
        },
      },
    },
  };
  const legacyGateHtml = M.renderPrGateSummaryBlock(snapLegacyOnly, { guardrails: { main_ci: { status: 'broken' } } });
  assert.match(legacyGateHtml, /100\.0%/);
  assert.match(legacyGateHtml, /待新快照采集（不混入定时 CI）/);
  assert.doesNotMatch(legacyGateHtml, /主干告警/);
  assert.doesNotMatch(legacyGateHtml, /76\.9%/);

  // 4. Never-run scheduled workflows are NOT shown as green "正常运行"
  const unrunSnap = {
    repo: 'acme/demo',
    sections: {
      ci: {
        data: {
          catalog: [
            {
              name: 'Brand New Nightly',
              state: 'active',
              schedule_status: { is_scheduled: true, cst_summary: '每天 02:00' },
              triggers: [{ event: 'schedule' }],
              calendar_30d: [[]],
            },
          ],
        },
      },
    },
  };
  const unrunHtml = M.renderScheduledTestsModule(unrunSnap, null, { extension_summaries: [] });
  assert.match(unrunHtml, /1 条定时 CI 待运行/);
  assert.doesNotMatch(unrunHtml, /1 条定时 CI 正常运行/);
});

test('PR C: unified Roadmap 与周度推进 renders milestone decomposition & flat weekly toggle, side-by-side 上周进展 | 本周计划, unassigned daily group, collapsed done milestones, and zero admin labels', () => {
  const M = loadManagementView();
  const snap = { repo: 'acme/alpha', repo_url: 'https://github.com/acme/alpha', sections: {} };
  const reportData = {
    repository: 'acme/alpha',
    schedule: { timezone: 'Asia/Shanghai', weekday: 2, time: '00:00', auto_rollover: true },
    roadmap: [
      { id: 'rm_m1', title: 'M1 · 统一调度引擎上线', target_date: '2027-01', status: 'on_track', progress: 75, summary: '完成多节点高可用压测' },
      { id: 'rm_m0', title: 'M0 · 基础数据底座', target_date: '2026-11', status: 'done', progress: 100, summary: '全量合入主干' },
    ],
    defaults: { show_roadmap: true },
    periods: [
      { period_key: '2027-W01', period_label: '1/4 – 1/10', health_status: 'on_track', cycle_state: 'active', period_locked: false },
      { period_key: '2026-W53', period_label: '12/28 – 1/3', health_status: 'on_track', cycle_state: 'archived', period_locked: true },
    ],
    selected_period_key: '2027-W01',
    previous_cycle: {
      period_key: '2026-W53',
      period_label: '12/28 – 1/3',
      health_status: 'on_track',
      cycle_state: 'archived',
      sealed_at: '2027-01-04T02:00:00Z',
      weekly_plan: [
        { id: 'wp_p1', roadmap_id: 'rm_m1', title: '完成调度核心状态机单测', status: 'done', progress: 100, note: '覆盖 98%', refs: ['#410'] },
        { id: 'wp_p2', roadmap_id: null, title: '清理历史日志归档', status: 'done', progress: 100, note: '释放 18GB', refs: [] },
      ],
    },
    report: {
      period_key: '2027-W01',
      period_label: '1/4 – 1/10',
      health_status: 'on_track',
      cycle_state: 'active',
      started_at: '2027-01-04T02:00:00Z',
      executive_summary: '聚焦 M1 压测收口。',
      weekly_plan: [
        { id: 'wp_c1', roadmap_id: 'rm_m1', title: '32 节点集群 24h 压测验收', status: 'in_progress', progress: 40, note: '已跑 10h 无抖动', refs: ['#422'], locked_plan: true, origin_period_key: '2026-W53' },
        { id: 'wp_c2', roadmap_id: null, title: '修复网关健康检查超时', status: 'in_progress', progress: 60, note: '周中紧急插入', refs: ['#425'] },
      ],
      next_week_plan: [],
      custom_sections: [],
    },
    extension_summaries: [],
  };

  // Default milestone decomposition view
  const htmlMilestone = M.render(snap, null, reportData, { window: '7d', planView: 'milestone' });
  assert.match(htmlMilestone, /data-testid="mgmt-cycle-stepper"/);
  assert.match(htmlMilestone, /data-testid="mgmt-sec-roadmap-weekly"/);
  assert.match(htmlMilestone, /data-testid="mgmt-roadmap-strip"/);
  assert.match(htmlMilestone, /data-testid="mgmt-rm-card-0"/);
  assert.match(htmlMilestone, /M1 · 统一调度引擎上线/);
  assert.match(htmlMilestone, /data-testid="mgmt-col-previous"/);
  assert.match(htmlMilestone, /data-testid="mgmt-col-current"/);
  assert.match(htmlMilestone, /上周进展/);
  assert.match(htmlMilestone, /完成调度核心状态机单测/);
  assert.match(htmlMilestone, /32 节点集群 24h 压测验收/);
  assert.match(htmlMilestone, /data-testid="mgmt-rm-unassigned"/);
  assert.match(htmlMilestone, /其他日常推进（未归属里程碑）/);
  assert.match(htmlMilestone, /修复网关健康检查超时/);
  assert.match(htmlMilestone, /data-testid="mgmt-rm-done-collapse"/);
  assert.match(htmlMilestone, /已完成里程碑（1 项）/);
  assert.match(htmlMilestone, /M0 · 基础数据底座/);

  // Flat weekly checklist toggle
  const htmlWeekly = M.render(snap, null, reportData, { window: '7d', planView: 'weekly' });
  assert.match(htmlWeekly, /data-testid="mgmt-weekly-flat-card"/);
  assert.match(htmlWeekly, /完成调度核心状态机单测/);
  assert.match(htmlWeekly, /32 节点集群 24h 压测验收/);

  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块', '固定板块', '待确认']) {
    assert.equal(htmlMilestone.includes(forbidden), false, `milestone view must not contain "${forbidden}"`);
    assert.equal(htmlWeekly.includes(forbidden), false, `weekly view must not contain "${forbidden}"`);
  }
});
