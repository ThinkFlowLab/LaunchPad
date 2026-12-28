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
  assert.match(html, /研发与测试态势/);
  assert.match(html, /98\.2%/);
  assert.match(html, /href="#nightly"/);
  assert.match(html, /Roadmap 里程碑/);
  assert.match(html, /本周计划进展 &amp; 下周计划/);
  assert.match(html, /<h2>生态建设<\/h2>/);
  assert.match(html, /<h2>客户情况介绍<\/h2>/);
  assert.match(html, /data-mgmt-jump="mgmt-sec-block-0">生态建设/);
  assert.match(html, /data-mgmt-jump="mgmt-sec-block-1">客户情况介绍/);

  // Hard rule: ZERO internal admin / "自定义" / "可编辑" / "自动采集" labels exposed on public board!
  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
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
            { number: 29, title: 'Fix truncation edge case', url: 'https://github.com/agent-test-zone/bot-demo/issues/29', age_days: 12, labels: [{ name: 'priority/high' }], updated_at: '2026-12-27T10:00:00Z' },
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
      wip: { open_total: 10, draft: 1, waiting_review: 7, waiting_author: 1, waiting_ci: 0, conflicted: 1, aging_buckets: { gt_7d: 4 } },
      ci_gate: { first_pass_rate_pct: 94.5, rerun_waste_rate_pct: 5.5 },
      issues: { close_cycle: { p50_hours: 36 }, ttfr: { p50_hours: 2.5 } },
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
  assert.match(html7, /data-testid="mgmt-pulse-issues"/);
  assert.match(html7, /data-testid="mgmt-pulse-ci"/);
  assert.match(html7, /data-testid="mgmt-pulse-tests"/);
  assert.match(html7, /代码交付 · PR 状况/);
  assert.match(html7, /近 7 天合入/);
  assert.match(html7, /4\.5h/);
  assert.match(html7, /P90 16\.0h/);
  assert.match(html7, /开放 PR 等待与阻塞分布/);
  assert.match(html7, /&gt;7 天老化 4 个/);
  assert.match(html7, /存量年龄分布与高频标签/);
  assert.match(html7, /type\/bug/);
  assert.match(html7, /闭环周期 P50/);
  assert.match(html7, /94\.5%/);
  assert.match(html7, /100\.0%/);
  assert.match(html7, /核心工作流运行健康度/);
  assert.match(html7, /actions-probe/);
  assert.match(html7, /mgmt-ext-test-card/);
  assert.match(html7, /Nightly \/ Performance ↗/);
  assert.match(html7, /\+12%/);
  assert.match(html7, /定时回归基线/);

  const html30 = M.render(snap, delivery, reportData, { window: '30d' });
  assert.match(html30, /近 30 天合入/);
  assert.match(html30, /\+18 \/ -21/);

  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(html7.includes(forbidden), false, `detailed pulse HTML must not expose "${forbidden}"`);
  }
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
  assert.match(html, /已关闭 1/);
  assert.match(html, /承接自 2026-W52/);
  assert.match(html, /RC2 已全量通过/);
  assert.match(html, /順延处理|顺延处理/);
  assert.match(html, /调整后：1\/2 正式发版/);
  assert.match(html, /配合下游窗口顺延两天/);
  assert.match(html, /mgmt-weekly-item is-closed/);
  assert.match(html, /已并入自动 Nightly 流水线/);
  assert.match(html, /计划已定稿/);

  for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
    assert.equal(html.includes(forbidden), false, `governed plan HTML must not expose "${forbidden}"`);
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
