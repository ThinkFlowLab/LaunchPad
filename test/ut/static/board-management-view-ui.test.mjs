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
