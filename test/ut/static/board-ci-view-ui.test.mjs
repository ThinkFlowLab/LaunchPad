import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

function loadCiView() {
  const code = readFileSync(resolve('public-board/single-repo/static/ci-view.js'), 'utf8');
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    CSS: { escape: (s) => s },
    console,
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.runInNewContext(code, sandbox, { filename: 'ci-view.js' });
  return windowObj.GSBCiView;
}

function makeSampleCiData() {
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 10, 18 + i));
    return { date: d.toISOString().slice(0, 10), collected: true };
  });
  const emptyCal = () => Array.from({ length: 14 }, () => []);
  const nightlyCal = emptyCal();
  nightlyCal[12] = [{ id: 841, attempt: 1, status: 'completed', conclusion: 'failure', duration_s: 2160, event: 'schedule', branch: 'main', sha: '84f0d1b', time: '02:00:00', url: 'https://github.com/octo/hello/actions/runs/841', failed_jobs: ['e2e-real-scenarios'] }];
  nightlyCal[13] = [
    { id: 842, attempt: 1, status: 'completed', conclusion: 'failure', duration_s: 2352, event: 'schedule', branch: 'main', sha: 'a91c4e2', time: '02:00:00', url: 'https://github.com/octo/hello/actions/runs/842', failed_jobs: ['e2e-real-scenarios'] },
    { id: 843, attempt: 1, status: 'completed', conclusion: 'success', duration_s: 2100, event: 'workflow_dispatch', branch: 'release/2.0', sha: 'c3d4e5f', time: '09:00:00', url: 'https://github.com/octo/hello/actions/runs/843' },
  ];
  const publishCal = emptyCal();
  publishCal[13] = [{ id: 901, attempt: 1, status: 'completed', conclusion: 'success', duration_s: 60, event: 'workflow_run', branch: 'main', sha: 'a91c4e2', time: '02:45:00', url: 'https://github.com/octo/hello/actions/runs/901' }];

  return {
    default_branch: 'main',
    calendar_zone: 'Asia/Shanghai',
    calendar_days: days,
    summary: {
      total_workflows: 4,
      active_workflows: 2,
      reusable_workflows: 1,
      disabled_workflows: 1,
      yaml_count: 4,
      yaml_parse_errors: 0,
      runs_30d: 40,
      alert_count: 2,
      scheduled_count: 2,
      gate_count: 0,
    },
    alerts: [
      { type: 'branch_streak', severity: 'critical', workflow_key: '40', workflow_id: 40, workflow_name: 'Nightly E2E', branch: 'main', streak: 2, failing_jobs: ['e2e-real-scenarios'] },
      { type: 'disabled_inactivity', severity: 'warn', workflow_key: '50', workflow_id: 50, workflow_name: 'Stale <img src=x onerror=alert(1)>', reason: '60 天无触发暂停' },
    ],
    workflow_shards: {
      '40': './data/ci/wf-40.json',
      '41': './data/ci/wf-41.json',
      'yaml-abc1234567': './data/ci/wf-yaml-abc1234567.json',
      '50': './data/ci/wf-50.json',
    },
    catalog: [
      {
        key: '40', id: 40, name: 'Nightly E2E', path: '.github/workflows/nightly.yml', filename: 'nightly.yml',
        html_url: 'https://github.com/octo/hello/actions/workflows/nightly.yml',
        yaml_url: 'https://github.com/octo/hello/blob/main/.github/workflows/nightly.yml',
        state: 'active', reusable_only: false, is_reusable: false, required_gate: false, required_checks: [],
        primary_group: 'schedule_chain', parse_error: null,
        triggers: [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', interval_hours: 24, max_gap_hours: 24 }] }, { event: 'workflow_dispatch' }],
        declared_branches: ['main'], declared_tags: [], declared_paths: [],
        calls: [{ job_id: 'unit', path: '.github/workflows/_reusable-unit.yml', target_key: 'yaml-abc1234567', target_name: '_reusable-unit.yml' }],
        called_by: [],
        triggers_downstream: [{ key: '41', name: 'Publish Report', path: '.github/workflows/publish.yml' }],
        triggered_by: [],
        jobs_defined: [{ id: 'e2e-real-scenarios', name: 'e2e-real-scenarios', needs: [] }],
        stats_30d: { total: 37, success: 29, failure: 8, cancelled: 0, in_progress: 0, success_rate: 78.4, median_duration_s: 2538, p90_duration_s: 3370, failures_7d: 2, by_event: { schedule: 30, workflow_dispatch: 7 } },
        default_branch_streak: { branch: 'main', failure_streak: 2, latest_conclusion: 'failure', failing_jobs: ['e2e-real-scenarios'] },
        schedule_status: { is_scheduled: true, overdue: false, expected_max_gap_hours: 24, hours_since_last_run: 9, cst_summary: '每日 02:00' },
        health: 'bad', has_alert: true, has_metrics: true,
        active_branches: [
          { branch: 'main', total: 32, success: 24, failure: 8, cancelled: 0, failure_streak: 2, latest_conclusion: 'failure' },
          { branch: 'release/2.0', total: 5, success: 5, failure: 0, cancelled: 0, failure_streak: 0, latest_conclusion: 'success' },
        ],
        calendar_30d: nightlyCal,
        calendar_overflow: {},
        event_branch_summary: [
          { event: 'schedule', branch: 'main', total: 30, failure_streak: 2, failing_jobs: ['e2e-real-scenarios'], recent_fail_dates: ['11/30', '12/01'] },
          { event: 'workflow_dispatch', branch: 'release/2.0', total: 5, failure_streak: 0, failing_jobs: [], recent_fail_dates: [] },
        ],
      },
      {
        key: '41', id: 41, name: 'Publish Report', path: '.github/workflows/publish.yml', filename: 'publish.yml',
        html_url: 'https://github.com/octo/hello/actions/workflows/publish.yml',
        yaml_url: 'https://github.com/octo/hello/blob/main/.github/workflows/publish.yml',
        state: 'active', reusable_only: false, is_reusable: false, required_gate: false, required_checks: [],
        primary_group: 'downstream', parse_error: null,
        triggers: [{ event: 'workflow_run', workflows: ['Nightly E2E'] }],
        declared_branches: [], declared_tags: [], declared_paths: [],
        calls: [], called_by: [], triggers_downstream: [],
        triggered_by: [{ key: '40', name: 'Nightly E2E', path: '.github/workflows/nightly.yml' }],
        jobs_defined: [],
        stats_30d: { total: 3, success: 3, failure: 0, cancelled: 0, in_progress: 0, success_rate: 100, median_duration_s: 60, p90_duration_s: 65, failures_7d: 0, by_event: { workflow_run: 3 } },
        default_branch_streak: { branch: 'main', failure_streak: 0, latest_conclusion: 'success', failing_jobs: [] },
        schedule_status: { is_scheduled: false, overdue: false },
        health: 'good', has_alert: false, has_metrics: false,
        active_branches: [{ branch: 'main', total: 3, success: 3, failure: 0, cancelled: 0, failure_streak: 0, latest_conclusion: 'success' }],
        calendar_30d: publishCal,
        calendar_overflow: {},
        event_branch_summary: [{ event: 'workflow_run', branch: 'main', total: 3, failure_streak: 0, failing_jobs: [], recent_fail_dates: [] }],
      },
      {
        key: 'yaml-abc1234567', id: null, name: '_reusable-unit.yml', path: '.github/workflows/_reusable-unit.yml', filename: '_reusable-unit.yml',
        state: 'active', reusable_only: true, is_reusable: true, required_gate: false, required_checks: [],
        primary_group: 'reusable_disabled', parse_error: null,
        triggers: [{ event: 'workflow_call' }], declared_branches: [], declared_tags: [], declared_paths: [],
        calls: [], called_by: [{ key: '40', name: 'Nightly E2E', path: '.github/workflows/nightly.yml' }],
        triggers_downstream: [], triggered_by: [], jobs_defined: [],
        stats_30d: { total: 0, success: 0, failure: 0, cancelled: 0, in_progress: 0, success_rate: null, median_duration_s: null, failures_7d: 0, by_event: {} },
        default_branch_streak: { branch: 'main', failure_streak: 0, failing_jobs: [] },
        schedule_status: { is_scheduled: false, overdue: false },
        health: 'reusable', has_alert: false, has_metrics: false,
        active_branches: [], calendar_30d: emptyCal(), calendar_overflow: {}, event_branch_summary: [],
      },
      {
        key: '50', id: 50, name: 'Stale <img src=x onerror=alert(1)>', path: '.github/workflows/stale.yml', filename: 'stale.yml',
        state: 'disabled_inactivity', reusable_only: false, is_reusable: false, required_gate: false, required_checks: [],
        primary_group: 'reusable_disabled', parse_error: null,
        triggers: [{ event: 'schedule', schedules: [{ cron: '0 0 * * *', cst_label: '每日 08:00' }] }],
        declared_branches: [], declared_tags: [], declared_paths: [],
        calls: [], called_by: [], triggers_downstream: [], triggered_by: [], jobs_defined: [],
        stats_30d: { total: 0, success: 0, failure: 0, cancelled: 0, in_progress: 0, success_rate: null, median_duration_s: null, failures_7d: 0, by_event: {} },
        default_branch_streak: { branch: 'main', failure_streak: 0, failing_jobs: [] },
        schedule_status: { is_scheduled: true, overdue: false, cst_summary: '每日 08:00' },
        health: 'disabled', has_alert: true, has_metrics: false,
        active_branches: [], calendar_30d: emptyCal(), calendar_overflow: {}, event_branch_summary: [],
      },
    ],
    topology: {
      trigger_groups: [{ id: 'trg:schedule_chain', key: 'schedule_chain', label: 'Schedule 定时 & 手动', tone: 'schedule', sub: '02:00 Nightly E2E', workflow_keys: ['40'] }],
      workflow_nodes: [{ id: 'wf:40', key: '40', name: 'Nightly E2E', health: 'bad', required_gate: false, failure_streak: 2, success_rate: 78.4, median_duration_s: 2538, runs_30d: 37, subtitle: 'main', primary_group: 'schedule_chain', is_scheduled: true }],
      reusable_nodes: [{ id: 'wf:yaml-abc1234567', key: 'yaml-abc1234567', name: '_reusable-unit.yml', callers: [{ key: '40', name: 'Nightly E2E' }] }],
      downstream_nodes: [{ id: 'wf:41', key: '41', name: 'Publish Report', upstreams: [{ key: '40', name: 'Nightly E2E' }], success_rate: 100, runs_30d: 3, health: 'good' }],
      disabled_summary: [{ key: '50', name: 'Stale <img src=x onerror=alert(1)>', state: 'disabled_inactivity' }],
      edges: [
        { from: 'trg:schedule_chain', to: 'wf:40', kind: 'trigger', tone: 'schedule', label: '02:00' },
        { from: 'wf:40', to: 'wf:yaml-abc1234567', kind: 'workflow_call', tone: 'call', label: 'workflow_call' },
        { from: 'wf:40', to: 'wf:41', kind: 'workflow_run', tone: 'run', label: 'workflow_run' },
      ],
    },
  };
}

test('GSBCiView safeShardUrl strictly bounds shard fetches to ./data/ci/wf-*.json', () => {
  const V = loadCiView();
  assert.equal(V.safeShardUrl('./data/ci/wf-40.json'), './data/ci/wf-40.json');
  assert.equal(V.safeShardUrl('./data/ci/release-1-2/wf-yaml-abc1234567.json'), './data/ci/release-1-2/wf-yaml-abc1234567.json');
  assert.equal(V.safeShardUrl('../secret.json'), null);
  assert.equal(V.safeShardUrl('https://evil.example/wf-40.json'), null);
  assert.equal(V.safeShardUrl('./data/ci/../../etc/passwd'), null);
  assert.equal(V.safeShardUrl('javascript:alert(1)'), null);
});

test('GSBCiView renders unified panorama with sidebar, alert strip, SVG topology, auto-expanded alerts, aligned downstream and escapes untrusted names', () => {
  const V = loadCiView();
  const ciData = makeSampleCiData();
  const html = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-11T12:00:00Z' }, { fetchShard: false });

  assert.match(html, /data-ci-mode="panorama"/);
  assert.match(html, /CI 全景图（All）/);
  assert.match(html, /可复用 \/ 已停用/);
  assert.match(html, /_reusable-unit\.yml/);
  assert.match(html, /60天自动停用/);
  // Calendar renders BEFORE topology so first screen reaches run history immediately.
  assert.ok(html.indexOf('ci-cal-card') > 0 && html.indexOf('ci-topo-card') > 0);
  assert.ok(html.indexOf('ci-cal-card') < html.indexOf('ci-topo-card'), 'calendar must render above topology');
  // Alert strip tiers (active-only: disabled_inactivity Stale is excluded from top alerts, still escaped in sidebar/disabled summary)
  assert.match(html, /CI 异常 \(1\)/);
  assert.match(html, /核心定时回归 \(1\)/);
  assert.doesNotMatch(html, /其他任务 \(1\)/);
  assert.match(html, /Nightly E2E/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // Topology SVG with 3 columns & workflow_call/workflow_run edges
  assert.match(html, /class="ci-topo-svg"/);
  assert.match(html, /① 触发事件与分支声明/);
  assert.match(html, /③ 复用 \/ 下游联动/);
  assert.match(html, /workflow_call/);
  assert.match(html, /workflow_run/);
  // Abnormal workflow Nightly E2E is auto-expanded with event x branch sub-rows AND inline aligned downstream Publish Report!
  assert.match(html, /class="ci-sub-row" data-parent-wf="40"/);
  assert.match(html, /release\/2\.0/);
  assert.match(html, /class="ci-sub-row ci-sub-downstream" data-parent-wf="40"/);
  assert.match(html, /下游 workflow_run/);

  // Branch grouping mode renders real branch headers (`main` and `release/2.0`).
  V.state.groupMode = 'branch';
  const branchHtml = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-11T12:00:00Z' }, { fetchShard: false });
  assert.match(branchHtml, /按实际运行分支分组/);
  assert.match(branchHtml, /<code>main<\/code>（默认分支）/);
  assert.match(branchHtml, /<code>release\/2\.0<\/code>/);
  V.state.groupMode = 'trigger';
});

test('GSBCiView single-workflow view recomputes KPIs, dynamic calendar, exclusive job health and metric options under branch/event filters', () => {
  const V = loadCiView();
  const ciData = makeSampleCiData();
  const shard = {
    schema_version: 6,
    generated_at: '2026-12-11T12:00:00Z',
    line: 'main',
    default_branch: 'main',
    calendar_zone: 'Asia/Shanghai',
    calendar_days: ciData.calendar_days,
    workflow: ciData.catalog[0],
    branches: ciData.catalog[0].active_branches,
    events: ['schedule', 'workflow_dispatch'],
    metrics: [{ name: 'pass_rate', unit: '%' }],
    runs: [
      {
        id: 842, attempt: 1, title: 'Nightly E2E #842', event: 'schedule', branch: 'main', sha: 'a91c4e2', actor: 'github-actions',
        status: 'completed', conclusion: 'failure', created_at: '2026-12-01T02:00:00Z', duration_s: 2352,
        url: 'https://github.com/octo/hello/actions/runs/842', date_local: '2026-12-01', time_local: '02:00:00',
        jobs: [{ name: 'e2e-real-scenarios', conclusion: 'failure', duration_s: 1500, url: 'https://github.com/octo/hello/jobs/1', failed_steps: ['Run scenario suite'] }],
        results: { source: 'artifact', metrics: { pass_rate: 79.2 } },
      },
      {
        id: 843, attempt: 1, title: 'Nightly E2E #843', event: 'workflow_dispatch', branch: 'release/2.0', sha: 'c3d4e5f', actor: 'maintainer',
        status: 'completed', conclusion: 'success', created_at: '2026-12-01T09:00:00Z', duration_s: 2100,
        url: 'https://github.com/octo/hello/actions/runs/843', date_local: '2026-12-01', time_local: '09:00:00',
        jobs: [{ name: 'e2e-real-scenarios', conclusion: 'success', duration_s: 1200, url: 'https://github.com/octo/hello/jobs/2', failed_steps: [] }],
        results: { source: 'artifact', metrics: { pass_rate: 98.4 } },
      },
    ],
  };

  V.state.shards.set('main:40', { status: 'ok', key: '40', generatedAt: '2026-12-11T12:00:00Z', data: shard });
  const singleHtml = V.render(
    { status: 'ok', data: ciData },
    { key: 'main', ref: 'main', default: true },
    { generated_at: '2026-12-11T12:00:00Z' },
    { hashSection: '40', fetchShard: false },
  );
  assert.match(singleHtml, /data-ci-mode="single"/);
  assert.match(singleHtml, /Nightly E2E 专属 Job 健康/);
  assert.match(singleHtml, /Run scenario suite ×1/);
  assert.match(singleHtml, /data-wf-metric="40"/);
  assert.match(singleHtml, /pass_rate \(%\)/);
  assert.match(singleHtml, /ci-run-detail-row/, 'first failed run auto-expands job breakdown');

  // Filtering to release/2.0 dynamically updates KPIs to 100% and streak 0!
  V.state.detailBranch = 'release/2.0';
  const filtered = V.computeFilteredWorkflowView(shard, ciData.catalog[0]);
  assert.equal(filtered.stats.success_rate, 100);
  assert.equal(filtered.streak, 0);
  assert.equal(filtered.calRows.length, 1);
  assert.equal(filtered.calRows[0].branch, 'release/2.0');
  assert.equal(filtered.jobHealth[0].success_rate, 100);
});

test('app.js preserves Schema <= 5 fallback when ci.catalog is absent and suppresses duplicate delivery-ci card when catalog is populated', () => {
  const appSrc = readFileSync(resolve('public-board/single-repo/static/app.js'), 'utf8');
  const ciSrc = readFileSync(resolve('public-board/single-repo/static/ci-view.js'), 'utf8');
  assert.match(appSrc, /if \(Array\.isArray\(ciSec\?\.data\?\.catalog\) && window\.GSBCiView\)/);
  assert.match(appSrc, /suppressLegacyDeliveryCi = Array\.isArray\(ciSec\?\.data\?\.catalog\) && ciSec\.data\.catalog\.length > 0/);
  assert.match(appSrc, /renderCI\(ciSec, line\) \+ renderScheduled\(lineSection\(snap, 'scheduled'\)\)/);
  assert.doesNotMatch(appSrc, /cache:\s*['"]no-store['"]/);
  assert.doesNotMatch(appSrc, /\?ts=/);
  assert.doesNotMatch(ciSrc, /cache:\s*['"]no-store['"]/);
  assert.doesNotMatch(ciSrc, /\?ts=/);
});

test('GSBCiView large-repo defaults collapse calendar & topology, filter empty window sub-rows, dedupe reusable calls, and fold removed workflows', () => {
  const V = loadCiView();
  const days = Array.from({ length: 30 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 10, 19 + i));
    return { date: d.toISOString().slice(0, 10), collected: true };
  });
  const emptyCal = () => Array.from({ length: 30 }, () => []);

  // Build 15 active workflows (>10 expand threshold and >12 topology threshold) + 2 removed probe workflows.
  const catalog = [];
  const wfNodes = [];
  for (let i = 1; i <= 15; i += 1) {
    const cal = emptyCal();
    if (i === 1) {
      // Recent PR runs in last 12 days + old workflow_dispatch run 20 days ago (outside 12d window, inside 30d window).
      cal[29] = [
        { id: 1001, attempt: 1, status: 'completed', conclusion: 'success', duration_s: 90, event: 'pull_request', branch: 'feat/pr-a', sha: 'aaaaaaa', time: '10:00:00', url: 'https://github.com/octo/large/actions/runs/1001' },
        { id: 1002, attempt: 1, status: 'completed', conclusion: 'failure', duration_s: 110, event: 'pull_request', branch: 'feat/pr-b', sha: 'bbbbbbb', time: '11:00:00', url: 'https://github.com/octo/large/actions/runs/1002' },
      ];
      cal[5] = [
        { id: 1003, attempt: 1, status: 'completed', conclusion: 'success', duration_s: 80, event: 'workflow_dispatch', branch: 'old-branch', sha: 'ccccccc', time: '09:00:00', url: 'https://github.com/octo/large/actions/runs/1003' },
      ];
    }
    const isGate = i === 1;
    const isSched = i === 2;
    const isCleanup = i === 3;
    catalog.push({
      key: String(i),
      id: i,
      name: isGate ? 'Main Gate' : isSched ? 'Nightly Regression' : isCleanup ? 'Cleanup SWR images' : `Workflow ${i}`,
      path: `.github/workflows/wf-${i}.yml`,
      filename: `wf-${i}.yml`,
      state: 'active',
      reusable_only: false,
      is_reusable: false,
      required_gate: isGate,
      required_checks: isGate ? ['unit'] : [],
      primary_group: isGate ? 'pr_mq' : (isSched || isCleanup) ? 'schedule_chain' : 'manual_other',
      triggers: isGate
        ? [{ event: 'pull_request' }]
        : (isSched || isCleanup)
          ? [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', max_gap_hours: 24 }] }]
          : [{ event: 'workflow_dispatch' }],
      declared_branches: ['main'],
      declared_tags: [],
      declared_paths: [],
      calls: i === 1 ? [
        { job_id: 'server-ut', path: '.github/workflows/server.yml', target_key: '99', target_name: 'Isolated Server Checks' },
        { job_id: 'linux-st', path: '.github/workflows/server.yml', target_key: '99', target_name: 'Isolated Server Checks' },
      ] : [],
      called_by: [],
      triggers_downstream: [],
      triggered_by: [],
      jobs_defined: [],
      stats_30d: { total: i === 1 ? 3 : 1, success: 1, failure: i <= 3 ? 1 : 0, cancelled: 0, in_progress: 0, success_rate: 50, median_duration_s: 90, by_event: {} },
      default_branch_streak: { branch: 'main', failure_streak: i === 1 ? 1 : i === 2 ? 4 : i === 3 ? 32 : 0, latest_conclusion: i <= 3 ? 'failure' : 'success', failing_jobs: [] },
      schedule_status: { is_scheduled: isSched || isCleanup, overdue: false, cst_summary: (isSched || isCleanup) ? '每日 02:00' : null },
      health: i <= 3 ? 'bad' : 'good',
      has_alert: i <= 3,
      has_metrics: false,
      active_branches: [],
      calendar_30d: cal,
      calendar_overflow: {},
      event_branch_summary: i === 1 ? [
        { event: 'pull_request', branch: '→ main', aggregated: true, target_branch: 'main', branch_count: 2, total: 2, failure_streak: 3, failing_jobs: ['other-pr-job'], recent_fail_dates: ['12/17'] },
        { event: 'workflow_dispatch', branch: 'old-branch', aggregated: false, total: 1, failure_streak: 0, failing_jobs: [], recent_fail_dates: [] },
      ] : [],
    });
    wfNodes.push({
      id: `wf:${i}`,
      key: String(i),
      name: catalog[i - 1].name,
      health: catalog[i - 1].health,
      required_gate: isGate,
      failure_streak: catalog[i - 1].default_branch_streak.failure_streak,
      success_rate: 50,
      median_duration_s: 90,
      runs_30d: 3,
      subtitle: 'main',
      primary_group: catalog[i - 1].primary_group,
      is_scheduled: isSched || isCleanup,
    });
  }
  // Add 2 removed historical probe workflows and 1 manually disabled workflow.
  catalog.push(
    { key: '901', id: 901, name: 'Old Probe A', path: '', filename: '', state: 'removed', reusable_only: false, required_gate: false, primary_group: 'reusable_disabled', triggers: [], calls: [], called_by: [], triggers_downstream: [], triggered_by: [], stats_30d: { total: 0, by_event: {} }, default_branch_streak: { branch: 'main', failure_streak: 0, failing_jobs: [] }, schedule_status: { is_scheduled: false, overdue: false }, health: 'disabled', has_alert: false, active_branches: [], calendar_30d: emptyCal(), calendar_overflow: {}, event_branch_summary: [] },
    { key: '902', id: 902, name: 'Old Probe B', path: '', filename: '', state: 'removed', reusable_only: false, required_gate: false, primary_group: 'reusable_disabled', triggers: [], calls: [], called_by: [], triggers_downstream: [], triggered_by: [], stats_30d: { total: 0, by_event: {} }, default_branch_streak: { branch: 'main', failure_streak: 0, failing_jobs: [] }, schedule_status: { is_scheduled: false, overdue: false }, health: 'disabled', has_alert: false, active_branches: [], calendar_30d: emptyCal(), calendar_overflow: {}, event_branch_summary: [] },
    { key: '903', id: 903, name: 'Manually Disabled Nightly', path: '.github/workflows/dis.yml', filename: 'dis.yml', state: 'disabled_manually', reusable_only: false, required_gate: false, primary_group: 'reusable_disabled', triggers: [{ event: 'schedule' }], calls: [], called_by: [], triggers_downstream: [], triggered_by: [], stats_30d: { total: 0, by_event: {} }, default_branch_streak: { branch: 'main', failure_streak: 10, failing_jobs: [] }, schedule_status: { is_scheduled: true, overdue: false }, health: 'disabled', has_alert: false, active_branches: [], calendar_30d: emptyCal(), calendar_overflow: {}, event_branch_summary: [] },
  );

  const ciData = {
    default_branch: 'main',
    calendar_zone: 'Asia/Shanghai',
    calendar_days: days,
    summary: { total_workflows: 18, active_workflows: 15, reusable_workflows: 0, disabled_workflows: 3, removed_workflows: 2, yaml_count: 16, yaml_parse_errors: 0, runs_30d: 20, alert_count: 3, scheduled_count: 2, gate_count: 1 },
    alerts: [
      { type: 'branch_streak', severity: 'critical', tier: 'other', workflow_key: '3', workflow_name: 'Cleanup SWR images', branch: 'main', streak: 32, failing_jobs: [] },
      { type: 'branch_streak', severity: 'critical', tier: 'scheduled', workflow_key: '2', workflow_name: 'Nightly Regression', branch: 'main', streak: 4, failing_jobs: [] },
      { type: 'branch_streak', severity: 'critical', tier: 'gate', workflow_key: '1', workflow_name: 'Main Gate', branch: 'main', streak: 1, failing_jobs: [] },
      // Stale alert for disabled_manually workflow must be filtered out defensively!
      { type: 'branch_streak', severity: 'critical', tier: 'scheduled', workflow_key: '903', workflow_name: 'Manually Disabled Nightly', branch: 'main', streak: 10, failing_jobs: [] },
    ],
    workflow_shards: {},
    catalog,
    topology: {
      trigger_groups: [{ id: 'trg:pr_mq', key: 'pr_mq', label: 'PR & Merge Queue', tone: 'pr', sub: 'main', workflow_keys: ['1'] }],
      workflow_nodes: wfNodes,
      reusable_nodes: [],
      downstream_nodes: [],
      disabled_summary: [],
      edges: [{ from: 'trg:pr_mq', to: 'wf:1', kind: 'trigger', tone: 'pr', label: 'main' }],
    },
  };

  const html = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-18T12:00:00Z' }, { fetchShard: false });

  // Large repo defaults: collapsed calendar sub-rows; the topology has no fold and starts with every workflow node.
  assert.equal(V.state.expandMode, 'collapsed');
  assert.equal(V.state.topoFilter, 'all');
  assert.doesNotMatch(html, /class="ci-sub-row"/, 'large repo starts with all calendar sub-rows collapsed');
  assert.match(html, /class="ci-topo-svg"/, 'large repo shows the topology unfolded');
  assert.equal((html.match(/class="topo-node topo-wf /g) || []).length, wfNodes.length, 'every workflow node is drawn by default');
  assert.doesNotMatch(html, /data-ci-topo-toggle|展开拓扑|收起拓扑/, 'the topology card offers no fold toggle');
  assert.match(html, /data-ci-topo-filter="focus"/, 'the 门禁与定时 filter stays available on request');

  // Tiered alerts: gate before scheduled before other; disabled_manually excluded.
  assert.match(html, /CI 异常 \(3\)/);
  assert.ok(html.indexOf('主干门禁 (1)') < html.indexOf('核心定时回归 (1)'));
  assert.ok(html.indexOf('核心定时回归 (1)') < html.indexOf('其他任务 (1)'));
  assert.doesNotMatch(html, /Manually Disabled Nightly.*连败/);

  // Deduplicated reusable workflow badge with job names in tooltip.
  assert.match(html, /↳ 复用 Isolated Server Checks ×2/);
  assert.match(html, /server-ut、linux-st/);
  assert.equal(V.dedupeWorkflowCalls(catalog[0].calls).length, 1);

  // Sidebar folds removed workflows under 已删除历史 (2) and excludes them from active/total counts.
  assert.match(html, /活跃 15 \/ 共 16/);
  assert.match(html, /全部 16/);
  assert.match(html, /已删除历史 \(2\)/);
  assert.doesNotMatch(html, /Old Probe A/, 'removed workflows stay collapsed by default');

  // Expanding workflow #1 in 12d window renders ONLY the non-empty aggregated PR sub-row (drops old-branch 0-run empty sub-row!).
  V.state.expandedKeys.add('1');
  V.state.expandMode = 'custom';
  const expanded12d = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-18T12:00:00Z' }, { fetchShard: false });
  assert.match(expanded12d, /→ main/);
  assert.match(expanded12d, /聚合 2 个分支 · 近 12 天 2 次/);
  assert.doesNotMatch(expanded12d, /old-branch/, '0-run sub-row in 12d window must be filtered out');

  // Switching to 30d window brings old-branch sub-row back cleanly because it ran 20 days ago!
  V.state.dayWindow = 30;
  const expanded30d = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-18T12:00:00Z' }, { fetchShard: false });
  assert.match(expanded30d, /old-branch/, 'sub-row with runs in 30d window appears when viewing 30d');

  // F4 + F6: Switching to branch grouping mode does NOT mislabel a single-branch sub-row as
  // "聚合 N 个分支" AND does NOT leak repo-wide aggregated PR failure_streak / failing_jobs onto that branch.
  catalog[0].active_branches = [{ branch: 'feat/pr-a', total: 1, success: 1, failure: 0, cancelled: 0, failure_streak: 0, latest_conclusion: 'success' }];
  V.state.groupMode = 'branch';
  V.state.dayWindow = 12;
  const branchModeHtml = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-18T12:00:00Z' }, { fetchShard: false });
  const subRowMatches = branchModeHtml.match(/<tr class="ci-sub-row"[\s\S]*?<\/tr>/g) || [];
  assert.equal(subRowMatches.length, 1, 'branch grouping renders the single feat/pr-a PR sub-row');
  assert.match(subRowMatches[0], /feat\/pr-a/);
  assert.match(subRowMatches[0], /近 12 天 1 次/);
  assert.doesNotMatch(subRowMatches[0], /聚合 \d+ 个分支/, 'single-branch sub-row in branch grouping mode must not display aggregated branch count (F4)');
  assert.doesNotMatch(subRowMatches[0], /连败|other-pr-job|12\/17|ci-mini-tag bad/, 'single-branch sub-row must not leak repo-wide aggregated PR failure streak or failing jobs (F6)');
  V.state.groupMode = 'trigger';

  // F2 + F5: Chinese cleanup workflow demotes to 其他任务 even without ASCII separators, and overdue required-gate reflects in top pill!
  const V2 = loadCiView();
  const edgeCiData = {
    default_branch: 'main',
    calendar_zone: 'Asia/Shanghai',
    calendar_days: days.slice(-12),
    summary: { total_workflows: 2, active_workflows: 2, reusable_workflows: 0, disabled_workflows: 0, removed_workflows: 0, yaml_count: 2, yaml_parse_errors: 0, runs_30d: 4, alert_count: 2, scheduled_count: 2, gate_count: 1 },
    alerts: [
      { type: 'schedule_overdue', severity: 'warn', workflow_key: '10', workflow_name: 'Scheduled Gate', hours_since_last_run: 48, expected_max_gap_hours: 24 },
      { type: 'branch_streak', severity: 'critical', workflow_key: '11', workflow_name: '每日清理旧镜像', branch: 'main', streak: 5, failing_jobs: [] },
    ],
    workflow_shards: {},
    catalog: [
      {
        key: '10', id: 10, name: 'Scheduled Gate', path: '.github/workflows/sg.yml', filename: 'sg.yml',
        state: 'active', reusable_only: false, required_gate: true, required_checks: ['gate-job'],
        primary_group: 'schedule_chain',
        triggers: [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', max_gap_hours: 24 }] }],
        calls: [], called_by: [], triggers_downstream: [], triggered_by: [],
        stats_30d: { total: 2, success: 2, failure: 0, cancelled: 0, success_rate: 100, median_duration_s: 60, by_event: {} },
        default_branch_streak: { branch: 'main', failure_streak: 0, latest_conclusion: 'success', failing_jobs: [] },
        schedule_status: { is_scheduled: true, overdue: true, cst_summary: '每日 02:00' },
        health: 'warn', has_alert: true, active_branches: [], calendar_30d: Array.from({ length: 12 }, () => []), calendar_overflow: {}, event_branch_summary: [],
      },
      {
        key: '11', id: 11, name: '每日清理旧镜像', path: '.github/workflows/daily-housekeep.yml', filename: 'daily-housekeep.yml',
        state: 'active', reusable_only: false, required_gate: false, required_checks: [],
        primary_group: 'schedule_chain',
        triggers: [{ event: 'schedule', schedules: [{ cron: '0 3 * * *', cst_label: '每日 11:00', max_gap_hours: 24 }] }],
        calls: [], called_by: [], triggers_downstream: [], triggered_by: [],
        stats_30d: { total: 2, success: 0, failure: 2, cancelled: 0, success_rate: 0, median_duration_s: 30, by_event: {} },
        default_branch_streak: { branch: 'main', failure_streak: 5, latest_conclusion: 'failure', failing_jobs: [] },
        schedule_status: { is_scheduled: true, overdue: false, cst_summary: '每日 11:00' },
        health: 'bad', has_alert: true, active_branches: [], calendar_30d: Array.from({ length: 12 }, () => []), calendar_overflow: {}, event_branch_summary: [],
      },
    ],
    topology: { trigger_groups: [], workflow_nodes: [], reusable_nodes: [], downstream_nodes: [], disabled_summary: [], edges: [] },
  };
  const edgeHtml = V2.render({ status: 'ok', data: edgeCiData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-18T12:00:00Z' }, { fetchShard: false });
  assert.match(edgeHtml, /主干门禁 1\/1 异常/, 'overdue required-gate must reflect in top gate health pill (F5)');
  assert.match(edgeHtml, /主干门禁 \(1\)/);
  assert.match(edgeHtml, /其他任务 \(1\)/, 'Chinese cleanup workflow must demote to 其他任务 (F2)');
  assert.doesNotMatch(edgeHtml, /核心定时回归 \(1\)/);
});

function withHealthModel(ciData) {
  // Collector output with the fixed health rules (#238): overview, problems and per-CI plain-language fields.
  const daily = (total, extra = {}) => ({ total, ...extra });
  const nightly = ciData.catalog[0];
  Object.assign(nightly, {
    scenario: 'schedule', tier: 'scheduled', problem_count: 1,
    trigger_text: { main: ['每日 02:00'], extra: ['可手动'], conditions: [] },
    job_summary: 'e2e-real-scenarios；调用 _reusable-unit.yml',
    daily_30d: [...Array.from({ length: 12 }, () => daily(0)), daily(1, { failure: 1 }), daily(4, { success: 1, failure: 1, cancelled: 1, skipped: 1, p50_s: 2100 })],
    last_run: { id: 842, status: 'completed', conclusion: 'failure', created_at: '2026-12-01T02:00:00Z', url: 'https://github.com/octo/hello/actions/runs/842' },
  });
  Object.assign(ciData.catalog[1], {
    scenario: 'downstream', tier: 'other', problem_count: 0,
    trigger_text: { main: ['Nightly E2E 完成后'], extra: [], conditions: [] },
    job_summary: 'publish',
    daily_30d: [...Array.from({ length: 13 }, () => daily(0)), daily(1, { success: 1, p50_s: 60 })],
  });
  Object.assign(ciData.catalog[2], { scenario: 'reusable', tier: 'other', problem_count: 0, trigger_text: { main: ['可被调用'], extra: [], conditions: [] }, daily_30d: [] });
  Object.assign(ciData.catalog[3], { scenario: 'disabled', tier: 'other', problem_count: 0, trigger_text: { main: ['每日 08:00'], extra: [], conditions: [] }, daily_30d: [] });
  ciData.problems = [{
    type: 'failure_streak', severity: 'critical', tier: 'scheduled', workflow_key: '40', workflow_id: 40, workflow_name: 'Nightly E2E',
    context: '每日 02:00', text: 'main 上连续失败 2 次，30 天成功率 78.4%，失败 Job：e2e-real-scenarios <b>',
    url: 'https://github.com/octo/hello/actions/runs/842', evidence: { streak: 2 },
  }];
  const window = (total, rate) => ({
    total, success: 30, failure: 8, cancelled: 1, skipped: 1, waiting: 0, success_rate: rate, median_duration_s: 2538, p90_duration_s: 3370,
    no_result_pct: 5, workflows_ran: 2, duration_s: 90000, pr_wait_p50_s: null, pr_wait_p90_s: null, pr_wait_samples: 0, complete: true,
  });
  ciData.overview = {
    active_workflows: 2,
    problems: { critical: 1, warn: 0, info: 0, total: 1 },
    windows: {
      '7d': { days: 7, current: window(12, 70), previous: window(10, 80), summary_text: '2 个启用中的 CI 近 7 天共运行 12 次，成功率 70%（不含取消/跳过）；1 项严重问题、0 项需要关注。' },
      '30d': { days: 30, current: window(40, 78.9), previous: { ...window(30, 90), complete: false }, summary_text: '2 个启用中的 CI 近 30 天共运行 40 次，成功率 78.9%（不含取消/跳过）；1 项严重问题、0 项需要关注。' },
    },
  };
  return ciData;
}

test('GSBCiView health overview: summary, six tiles, problem list, scenario-grouped CI list with folded groups, filters and escaping', () => {
  const V = loadCiView();
  const ciData = withHealthModel(makeSampleCiData());
  const line = { key: 'main', ref: 'main', default: true };
  const render = () => V.render({ status: 'ok', data: ciData }, line, { generated_at: '2026-12-11T12:00:00Z' }, { fetchShard: false });
  const html = render();

  // No sidebar on the overview; overview -> problems -> CI list -> topology (always unfolded).
  assert.match(html, /data-ci-mode="overview"/);
  assert.doesNotMatch(html, /ci-sidebar/);
  const order = ['ci-health-overview', 'ci-problem-list', 'ci-list', 'ci-topo-card'].map((m) => html.indexOf(m));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `section order ${order}`);
  assert.match(html, /<section class="card ci-topo-card" [^>]*>[\s\S]*class="ci-topo-svg"/, 'topology renders unfolded under the list');
  assert.doesNotMatch(html, /data-ci-topo-toggle/);

  // 30-day window by default; the previous period is incomplete, so no change is shown.
  assert.match(html, /近 30 天共运行 40 次/);
  assert.match(html, /前 30 天的记录不完整，不显示变化/);
  assert.equal((html.match(/class="ci-delta/g) || []).length, 0);
  for (const label of ['运行次数', '成功率', '取消 / 跳过', '单次耗时 P50 / P90', 'PR 等 CI 时长 P50 / P90', '需要处理的问题']) {
    assert.ok(html.includes(`<div class="label">${label}</div>`), label);
  }
  V.state.overviewWindow = '7d';
  const weekHtml = render();
  assert.match(weekHtml, /近 7 天共运行 12 次/);
  assert.match(weekHtml, /ci-delta bad">↓ −10\.0 点/, 'success rate drop is shown against the previous 7 days');
  assert.match(weekHtml, /运行次数<\/div><div class="value num">12<span class="ci-delta flat">↑ \+20%<\/span>/, 'run count change is neutral');
  V.state.overviewWindow = '30d';

  // YAML files that fail to parse have no CI row, so the overview names them.
  assert.doesNotMatch(html, /ci-health-note/);
  ciData.summary = { ...ciData.summary, yaml_parse_errors: 1, yaml_error_files: [{ path: '.github/workflows/broken<x>.yml', error: 'bad indent' }] };
  assert.match(render(), /1 个 YAML 解析异常<\/span> \.github\/workflows\/broken&lt;x&gt;\.yml/);

  // Problem rows: severity, type, CI, trigger background and an escaped sentence.
  assert.match(html, /需要关注（1）/);
  assert.match(html, /data-problem-type="failure_streak"/);
  assert.match(html, /<span class="ci-problem-type">连续失败<\/span>/);
  assert.match(html, /e2e-real-scenarios &lt;b&gt;/);
  assert.doesNotMatch(html, /e2e-real-scenarios <b>/);

  // Scenario groups with counts and problem status; folded groups stay closed until asked for.
  assert.match(html, /data-scenario="schedule"[\s\S]*?定时运行（含被定时流程派发的）[\s\S]*?1 个有问题/);
  assert.match(html, /data-scenario="downstream"[\s\S]*?全部正常/);
  assert.doesNotMatch(html, /data-scenario="reusable"/);
  assert.match(html, /data-ci-folded-toggle aria-expanded="false">展开[^<]*（2）/);
  assert.match(html, /<span class="ci-trg-extra">可手动<\/span>/);
  // Day cells: 1 failure of 1 -> f4, 1 failure of 2 decided -> f4 as well, success only -> f1, nothing -> none.
  const row = (key) => html.match(new RegExp(`<tr class="ci-list-row[^"]*" data-wf-key="${key}">[\\s\\S]*?</tr>`))[0];
  assert.equal((row('40').match(/class="ci-day f4"/g) || []).length, 2);
  assert.equal((row('41').match(/class="ci-day f1"/g) || []).length, 1);
  assert.equal((row('41').match(/class="ci-day none"/g) || []).length, 13);

  V.state.listFoldedOpen = true;
  const foldedHtml = render();
  assert.match(foldedHtml, /data-scenario="reusable"/);
  assert.match(foldedHtml, /data-scenario="disabled"/);
  assert.match(foldedHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(foldedHtml, /<img src=x/);

  // "只看有问题" and search narrow the rows.
  V.state.listProblemsOnly = true;
  const onlyHtml = render();
  assert.match(onlyHtml, /data-wf-key="40"/);
  assert.doesNotMatch(onlyHtml, /class="ci-list-row[^"]*" data-wf-key="41"/);
  V.state.listProblemsOnly = false;
  V.state.listQuery = 'publish.yml';
  const searchHtml = render();
  assert.match(searchHtml, /class="ci-list-row" data-wf-key="41"/);
  assert.doesNotMatch(searchHtml, /class="ci-list-row[^"]*" data-wf-key="40"/);
  V.state.listQuery = '';

  // The calendar view stays available as a switch. A skipped run reads 跳过 rather than 取消, and the
  // day's exact counts from the collector sit in the "+N" tip next to the sampled pills (#237).
  const nightly = ciData.catalog[0];
  nightly.calendar_30d[13] = [
    { id: 840, attempt: 1, status: 'completed', conclusion: 'skipped', duration_s: 0, event: 'schedule', branch: 'main', sha: '0a1b2c3', time: '01:00:00', url: 'https://github.com/octo/hello/actions/runs/840' },
    ...nightly.calendar_30d[13],
  ];
  V.state.listView = 'calendar';
  const calHtml = render();
  assert.match(calHtml, /ci-cal-card/);
  assert.match(calHtml, /返回 CI 清单/);
  assert.match(calHtml, /class="ci-pill skipped"[^>]*>跳过</);
  assert.match(calHtml, /当天共 4 次：成功 1 · 失败 1 · 取消 1 · 跳过 1/);
  V.state.listView = 'list';
});

test('GSBCiView detail page explains when and what, charts daily results and durations, and lists failure hotspots', () => {
  const V = loadCiView();
  const ciData = withHealthModel(makeSampleCiData());
  const nightly = ciData.catalog[0];
  const shard = {
    schema_version: 6, line: 'main', default_branch: 'main', calendar_zone: 'Asia/Shanghai', calendar_days: ciData.calendar_days,
    workflow: {
      ...nightly,
      triggers: [{ event: 'pull_request', paths: ['src/**', 'docs/**'] }, ...nightly.triggers],
      jobs_detail: [{
        id: 'e2e-real-scenarios', runs_on: 'self-hosted · Linux · X64', timeout_minutes: 90, matrix: { size: 2, keys: ['suite'], max_parallel: 1 },
        conditions: [{ text: '仓库变量 ENABLE_E2E 打开', raw: "vars.ENABLE_E2E == 'true'" }, { text: null, raw: 'matrix.flag <x>' }],
      }],
      concurrency: { group: 'nightly-${{ github.ref }}', cancel_in_progress: false },
      remote_calls: [{ job_id: 'x', repo: 'org/shared', path: '.github/workflows/build.yml', ref: 'v1' }],
      dispatches: [{ key: '41', name: 'Publish Report', path: '.github/workflows/publish.yml' }],
      dispatched_by: [],
    },
    branches: nightly.active_branches, events: ['schedule'], metrics: [], runs: [],
    stats_30d: nightly.stats_30d,
    daily_30d: nightly.daily_30d,
    job_health: [{ name: 'e2e-real-scenarios', success_median_duration_s: 1200 }],
    failure_hotspots: [{ job: 'e2e-real-scenarios', step: 'Run scenario suite', count: 2, last_at: '2026-12-01T02:00:00Z', last_url: 'https://github.com/octo/hello/actions/runs/842' }],
    failed_runs_inspected: 2,
    queue_p50_s: 3,
  };
  V.state.shards.set('main:40', { status: 'ok', key: '40', generatedAt: '2026-12-11T12:00:00Z', data: shard });
  const html = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-11T12:00:00Z' }, { hashSection: '40', fetchShard: false });

  assert.match(html, /data-ci-mode="single"/);
  assert.match(html, /ci-sidebar/, 'the detail page keeps the sidebar to move between CI');
  // When: plain-language triggers replace the raw trigger pills; paths, if: conditions and concurrency are spelled out.
  assert.doesNotMatch(html, /触发规则：/);
  assert.match(html, /<li>每日 02:00<\/li>/);
  assert.match(html, /pull_request 仅在改动以下路径时触发（2）/);
  assert.match(html, /仓库变量 ENABLE_E2E 打开；<code[^>]*>matrix\.flag &lt;x&gt;<\/code>/);
  assert.match(html, /整个流程：同一并发组同时只跑 1 次，正在跑的不取消/);
  // What: runner, timeout, matrix, success duration, cross-repo call and dispatch.
  assert.match(html, /<code>self-hosted · Linux · X64<\/code>/);
  assert.match(html, /90 分钟/);
  assert.match(html, /矩阵 2 组（串行）/);
  assert.match(html, /调用 org\/shared 的 build\.yml@v1/);
  assert.match(html, /派发 <button type="button" class="ci-inline-link" data-ci-select="41">Publish Report<\/button>/);
  assert.match(html, /排队等 runner 的中位时间：3s/);
  // How it runs: six tiles with skipped apart from cancelled, and the two daily charts.
  assert.match(html, /<span>取消 \/ 跳过<\/span>/);
  assert.match(html, /<span>耗时 P50 \/ P90<\/span>/);
  // The shard keeps no runs here, so the counts must come from the collector's per-day statistics.
  const total30 = nightly.daily_30d.reduce((sum, d) => sum + (d.total || 0), 0);
  assert.ok(total30 > 0);
  assert.match(html, new RegExp(`近 30 天运行</span></div><div class="value num">${total30}</div>`));
  assert.doesNotMatch(html, /ci-sample-note/);
  V.state.detailEvent = 'schedule';
  const filtered = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-11T12:00:00Z' }, { hashSection: '40', fetchShard: false });
  assert.match(filtered, /按分支或事件筛选时，指标只能用分片里最近 0 次运行计算/);
  V.state.detailEvent = '';
  assert.match(html, /近 30 天每日结果与耗时/);
  assert.match(html, /class="bar-ok"/);
  assert.match(html, /class="bar-skip"/);
  assert.match(html, /trend-line p50|trend-dot p50/);
  // Where failures concentrate.
  assert.match(html, /失败集中在哪/);
  assert.match(html, /最近 2 次失败运行/);
  assert.match(html, /Run scenario suite/);
  // Old shards without the new fields keep the previous detail page.
  V.state.shards.set('main:40', { status: 'ok', key: '40', generatedAt: '2026-12-11T12:00:00Z', data: { ...shard, daily_30d: undefined, failure_hotspots: undefined } });
  const legacy = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-11T12:00:00Z' }, { hashSection: '40', fetchShard: false });
  assert.doesNotMatch(legacy, /每日结果与耗时|失败集中在哪/);
});

test('GSBLocalBoard supports both legacy inline board/details and on-demand versioned sidecar loading', async () => {
  const code = readFileSync(resolve('public-board/single-repo/static/board-local.js'), 'utf8');
  const fetchCalls = [];
  const storage = new Map();
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    JSON,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, cache: opts?.cache });
      if (url.startsWith('./data/board.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            repo: 'octo/hello',
            snapshot_generated_at: '2026-12-16T00:00:00Z',
            fields: {
              status: { options: [{ name: '待处理', color: 's1', limit: null, description: '' }] },
              priority: { options: [{ name: 'P0', label: 'P0', color: 'critical' }] },
              iterations: [],
            },
            rules: { default_status: '待处理', doing_status: '待处理', review_status: '待处理', done_status: '待处理', include_prs: true, closed_window_days: 30 },
            items: [
              { id: 'issue:1', kind: 'issue', number: 1, title: 'Demo', url: 'https://github.com/octo/hello/issues/1', state: 'open', author: 'alice', labels: [], assignees: [], milestone: null, comments: 0, created_at: '2026-12-15T00:00:00Z', updated_at: '2026-12-15T00:00:00Z', closed_at: null, linked: [] },
            ],
          }),
        };
      }
      if (url.startsWith('./data/details.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            'issue:1': { body: 'On-demand markdown body', cross_references: [] },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'board-local.js' });
  const localBoard = windowObj.GSBLocalBoard;

  // 1. Split v2 snapshot: setSnapshot makes ZERO fetches; board.json & details.json load lazily on demand with ?v=.
  localBoard.setSnapshot(
    { repo: 'octo/hello', generated_at: '2026-12-16T00:00:00Z', sections: {} },
    { board_etag: 'BOARD_DIGEST_12345678901234', details_etag: 'DETAIL_DIGEST_1234567890123' },
  );
  assert.equal(fetchCalls.length, 0, 'setSnapshot must not eagerly fetch board.json or details.json');

  const boardPayload = await localBoard.request('/api/board');
  assert.equal(boardPayload.items.length, 1);
  assert.deepEqual(fetchCalls, [{ url: './data/board.json?v=BOARD_DIGEST_12345678901234', cache: 'default' }]);

  // Subsequent board read reuses in-memory cache without re-fetching.
  await localBoard.request('/api/board');
  assert.equal(fetchCalls.length, 1);

  const detail = await localBoard.request('/api/board/item/issue/1');
  assert.equal(detail.body, 'On-demand markdown body');
  assert.equal(fetchCalls.length, 2);
  assert.deepEqual(fetchCalls[1], { url: './data/details.json?v=DETAIL_DIGEST_1234567890123', cache: 'default' });

  // 2. Legacy inline snapshot: uses inline board & details with zero extra fetches.
  const callsBeforeLegacy = fetchCalls.length;
  localBoard.setSnapshot({
    repo: 'octo/legacy',
    generated_at: '2026-12-01T00:00:00Z',
    board: {
      repo: 'octo/legacy',
      fields: { status: { options: [{ name: '待处理', color: 's1', limit: null, description: '' }] }, priority: { options: [] }, iterations: [] },
      rules: { default_status: '待处理', include_prs: true, closed_window_days: 30 },
      items: [],
    },
    details: { 'issue:9': { body: 'Inline legacy body', cross_references: [] } },
  });
  await localBoard.request('/api/board');
  const legacyDetail = await localBoard.request('/api/board/item/issue/9');
  assert.equal(legacyDetail.body, 'Inline legacy body');
  assert.equal(fetchCalls.length, callsBeforeLegacy, 'legacy inline snapshots must never fetch split sidecars');
});

test('GSBCiView shard loader uses versioned ?v=<digest> with default cache and falls back to no-cache without ?ts=', async () => {
  const code = readFileSync(resolve('public-board/single-repo/static/ci-view.js'), 'utf8');
  const fetchCalls = [];
  const windowObj = {
    GSB: {
      manifest: () => ({
        assets: { 'ci/wf-40.json': 'SHARD_DIGEST_12345678901234' },
      }),
    },
  };
  const sandbox = {
    window: windowObj,
    CSS: { escape: (s) => s },
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    encodeURIComponent,
    decodeURIComponent,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, cache: opts?.cache });
      return {
        ok: true,
        status: 200,
        json: async () => ({ schema_version: 6, workflow: { key: '40', name: 'Nightly E2E' }, runs: [], branches: [], events: [], metrics: [] }),
      };
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'ci-view.js' });
  const V = windowObj.GSBCiView;
  const ciData = makeSampleCiData();

  V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-16T00:00:00Z' }, { hashSection: '40' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fetchCalls, [{ url: './data/ci/wf-40.json?v=SHARD_DIGEST_12345678901234', cache: 'default' }]);

  // Without manifest digest (legacy manifest): falls back cleanly to unversioned URL with cache: 'no-cache'.
  windowObj.GSB.manifest = () => null;
  V.state.shards.clear();
  V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-16T00:00:00Z' }, { hashSection: '40' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fetchCalls[1], { url: './data/ci/wf-40.json', cache: 'no-cache' });
});

test('app.js probes manifest.json, skips snapshot on extension tabs, pauses polling when hidden, debounces visibility return, and backs off on errors', async () => {
  const code = readFileSync(resolve('public-board/single-repo/static/app.js'), 'utf8');
  let nowMs = 1_700_000_000_000;
  let nextTimerId = 1;
  const scheduledTimers = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const fetchCalls = [];
  let fetchMode = 'ok-ext';

  const makeEl = (id = '') => {
    const classes = new Set();
    const attrs = {};
    return {
      id,
      dataset: {},
      textContent: '',
      innerHTML: '',
      title: '',
      href: '',
      dateTime: '',
      disabled: false,
      hidden: false,
      className: '',
      style: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => { if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (force) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      getAttribute: (k) => attrs[k] ?? null,
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild: () => {},
      remove: () => {},
    };
  };

  const els = {
    '#refresh-btn': makeEl('refresh-btn'),
    '#global-banner': makeEl('global-banner'),
    '#repo-link': makeEl('repo-link'),
    '.brand-title': makeEl('brand-title'),
    '#meta': makeEl('meta'),
    '#tabs': makeEl('tabs'),
    '#main': makeEl('main'),
    '#tooltip': makeEl('tooltip'),
    '#tab-overview': makeEl('tab-overview'),
    '#tab-issues': makeEl('tab-issues'),
    '#tab-prs': makeEl('tab-prs'),
    '#tab-ci': makeEl('tab-ci'),
    '#tab-e2e': makeEl('tab-e2e'),
  };

  const doc = {
    title: '',
    hidden: false,
    visibilityState: 'visible',
    querySelector: (sel) => els[sel] || null,
    querySelectorAll: () => [],
    createElement: () => makeEl(),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
  };
  const loc = { hash: '#e2e', pathname: '/boards/octo/hello/', search: '', origin: 'https://boards.example.com' };
  const windowObj = {
    location: loc,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    GSBStaticTab: {
      renderStaticTab: () => '<div>ext-tab</div>',
      sanitizeSubHash: () => '',
      clampFrameHeight: (h) => h,
    },
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() { return nowMs; }
  }
  const sandbox = {
    window: windowObj,
    document: doc,
    location: loc,
    history: { state: null, replaceState: () => {}, pushState: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    CSS: { escape: (s) => s },
    AbortController,
    Date: FakeDate,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    JSON,
    console,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => { scheduledTimers.delete(id); },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, cache: opts?.cache });
      if (fetchMode === 'fail') {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      if (url === './data/manifest.json') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schema: 'launchpad.board-manifest/v1',
            repository: 'octo/hello',
            title_label: '测试看板',
            generated_at: '2026-12-16T00:00:00Z',
            snapshot_etag: 'SNAP_ETAG_12345678901234567',
            independent_origin: true,
            builtin_tabs: [
              { id: 'overview', enabled: true },
              { id: 'issues', enabled: true },
              { id: 'prs', enabled: true },
              { id: 'ci', enabled: true },
            ],
            extensions: [
              { slug: 'e2e', title: 'E2E', sort_order: 10, published: true, app_path: './apps/e2e/', revision: 1 },
            ],
          }),
        };
      }
      if (url.startsWith('./data/snapshot.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schema_version: 6,
            generated_at: '2026-12-16T00:00:00Z',
            repo: 'octo/hello',
            repo_url: 'https://github.com/octo/hello',
            sections: {
              issues: { status: 'ok', data: { items: [], counts: {}, labels: [], unused_labels: [], assignee_load: [], milestones: [] } },
              prs: { status: 'ok', data: { items: [], ci_states: {}, review_decisions: {}, reviewer_load: [], authors: [], recent_merged: [] } },
              ci: { status: 'ok', data: { workflows: [], runs_sampled: 0 } },
              ops: { status: 'ok', data: {} },
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };

  vm.runInNewContext(code, sandbox, { filename: 'app.js' });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  await flush();

  // 1. Landing on extension tab #e2e fetches ONLY manifest.json (no snapshot.json or delivery-health.json) and populates topbar from manifest.
  assert.deepEqual(fetchCalls, [{ url: './data/manifest.json', cache: 'no-cache' }]);
  assert.equal(els['#repo-link'].textContent, 'octo/hello');
  assert.equal(els['.brand-title'].textContent, '测试看板 · GitHub 状态看板');
  assert.equal([...scheduledTimers.values()].at(-1)?.delay, 60000);

  // 2. Hiding the page clears the 60s poll timer; returning within 15s debounce does not re-fetch immediately.
  doc.hidden = true;
  doc.visibilityState = 'hidden';
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(scheduledTimers.size, 0, 'background tab must clear active poll timer');

  nowMs += 5000;
  doc.hidden = false;
  doc.visibilityState = 'visible';
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  await flush();
  assert.equal(fetchCalls.length, 1, 'visibility return within 15s debounce must not trigger duplicate fetch');
  assert.equal(scheduledTimers.size, 1, 'normal 60s poll timer is re-armed on visibility return');

  // 3. Returning after >= 15s triggers manifest probe; switching to overview lazily fetches versioned snapshot.json?v=.
  nowMs += 20000;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  await flush();
  await flush();
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].url, './data/manifest.json');

  loc.hash = '#overview';
  for (const fn of winListeners.get('hashchange') || []) fn();
  await flush();
  await flush();
  assert.ok(fetchCalls.some(c => c.url === './data/snapshot.json?v=SNAP_ETAG_12345678901234567' && c.cache === 'default'));

  // 4. Subsequent 60s poll sees unchanged snapshot_etag -> skips snapshot.json!
  const snapCountBeforePoll = fetchCalls.filter(c => c.url.startsWith('./data/snapshot.json')).length;
  const pollTimer = [...scheduledTimers.values()].at(-1);
  scheduledTimers.clear();
  nowMs += 60000;
  pollTimer.fn();
  await flush();
  await flush();
  const snapCountAfterPoll = fetchCalls.filter(c => c.url.startsWith('./data/snapshot.json')).length;
  assert.equal(snapCountAfterPoll, snapCountBeforePoll, 'unchanged manifest snapshot_etag must skip snapshot.json fetch');

  // 5. Repeated failures back off exponentially: 5s -> 15s -> 30s -> 60s -> 60s.
  fetchMode = 'fail';
  const observedBackoffs = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const nextTimer = [...scheduledTimers.values()].at(-1);
    scheduledTimers.clear();
    nowMs += nextTimer.delay;
    nextTimer.fn();
    await flush();
    await flush();
    observedBackoffs.push([...scheduledTimers.values()].at(-1)?.delay);
  }
  assert.deepEqual(observedBackoffs, [5000, 15000, 30000, 60000, 60000]);
});

function makeCapacityPayload() {
  const emptyHm = () => Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => null));
  const armHm = emptyHm();
  armHm[1][15] = [400, 14, 16, 18];
  const gpuHm = emptyHm();
  gpuHm[0][2] = [558, 4, 4, 6];
  const makeWin = (days, stepS, jobsTotal, p90All, p90Arm) => ({
    days,
    step_s: stepS,
    axis_start: '2026-12-24T16:00:00Z',
    bucket_count: 4,
    complete: true,
    prev_complete: true,
    all: {
      summary: {
        jobs_total: jobsTotal,
        queue_samples: jobsTotal,
        prev_queue_samples: jobsTotal,
        current_running: 14,
        current_queued: 5,
        current_max_wait_s: 258,
        queue_p50_s: 24,
        queue_p90_s: p90All,
        prev_queue_p50_s: 18,
        prev_queue_p90_s: 180,
        long_queue_count: 243,
        long_queue_pct: 16.4,
        prev_long_queue_pct: 11.2,
        peak_concurrency: 28,
        p95_concurrency: 19,
        peak_queued: 16,
        runner_hours: 276.9,
        logical_wait_total: 31,
        concurrency_cancelled: 27,
        concurrency_pending: 0,
        approval_waiting: 4,
      },
      timeline: [[12, 2, 40], [28, 16, 430], [18, 4, 90], [14, 5, 210]],
      heatmap: armHm,
      peak_summary: '工作日 15–17 时、每日 02–03 时',
    },
    by_pool: {
      'self-hosted, arm64': {
        summary: {
          jobs_total: 385,
          queue_samples: 385,
          prev_queue_samples: 340,
          current_running: 8,
          current_queued: 3,
          current_max_wait_s: 258,
          queue_p50_s: 72,
          queue_p90_s: p90Arm,
          prev_queue_p50_s: 40,
          prev_queue_p90_s: 163,
          long_queue_count: 120,
          long_queue_pct: 31.2,
          prev_long_queue_pct: 15.0,
          peak_concurrency: 16,
          p95_concurrency: 13,
          peak_queued: 14,
          runner_hours: 142.5,
          logical_wait_total: 12,
          concurrency_cancelled: 12,
          concurrency_pending: 0,
          approval_waiting: 0,
        },
        timeline: [[6, 1, 30], [16, 14, 400], [10, 2, 85], [8, 3, 180]],
        heatmap: armHm,
        peak_summary: '周二 15–16 时',
      },
      'self-hosted, gpu': {
        summary: {
          jobs_total: 80,
          queue_samples: 80,
          prev_queue_samples: 75,
          current_running: 2,
          current_queued: 2,
          current_max_wait_s: 232,
          queue_p50_s: 125,
          queue_p90_s: 558,
          prev_queue_p50_s: 110,
          prev_queue_p90_s: 500,
          long_queue_count: 35,
          long_queue_pct: 44.0,
          prev_long_queue_pct: 40.0,
          peak_concurrency: 4,
          p95_concurrency: 4,
          peak_queued: 4,
          runner_hours: 58.2,
          logical_wait_total: 2,
          concurrency_cancelled: 0,
          concurrency_pending: 0,
          approval_waiting: 2,
        },
        timeline: [[2, 0, 10], [4, 4, 558], [3, 1, 120], [2, 2, 232]],
        heatmap: gpuHm,
        peak_summary: '周一 02–03 时',
      },
    },
    pool_rows: [
      { pool: 'self-hosted, arm64', label: 'self-hosted, arm64', is_other: false, current_running: 8, current_queued: 3, peak_concurrency: 16, peak_queued: 14, queue_p50_s: 72, queue_p90_s: p90Arm, prev_queue_p90_s: 163, long_queue_pct: 31.2, long_queue_count: 120, jobs_total: 385, runner_hours: 142.5 },
      { pool: 'self-hosted, gpu', label: 'self-hosted, gpu', is_other: false, current_running: 2, current_queued: 2, peak_concurrency: 4, peak_queued: 4, queue_p50_s: 125, queue_p90_s: 558, prev_queue_p90_s: 500, long_queue_pct: 44.0, long_queue_count: 35, jobs_total: 80, runner_hours: 58.2 },
    ],
    top_by_queue: [
      { workflow_key: '40', workflow_name: 'Nightly E2E', job_name: 'cuda-bench', pool: 'self-hosted, gpu', pool_label: 'self-hosted, gpu', queue_p50_s: 125, queue_p90_s: 558, runner_hours: 34.6, jobs_total: 42 },
      { workflow_key: '41', workflow_name: 'Publish Report', job_name: 'e2e-shard <script>', pool: 'self-hosted, arm64', pool_label: 'self-hosted, arm64', queue_p50_s: 80, queue_p90_s: 425, runner_hours: 61.2, jobs_total: 120 },
    ],
    top_by_hours: [
      { workflow_key: '41', workflow_name: 'Publish Report', job_name: 'e2e-shard <script>', pool: 'self-hosted, arm64', pool_label: 'self-hosted, arm64', queue_p50_s: 80, queue_p90_s: 425, runner_hours: 61.2, jobs_total: 120 },
      { workflow_key: '40', workflow_name: 'Nightly E2E', job_name: 'cuda-bench', pool: 'self-hosted, gpu', pool_label: 'self-hosted, gpu', queue_p50_s: 125, queue_p90_s: 558, runner_hours: 34.6, jobs_total: 42 },
    ],
  });

  return {
    version: 1,
    zone: 'Asia/Shanghai',
    generated_at: '2026-12-31T11:04:00Z',
    has_job_timestamps: true,
    backfilling_runs_7d: 0,
    backfilling_runs_30d: 0,
    long_queue_threshold_s: 120,
    pools: [
      { key: 'self-hosted, arm64', label: 'self-hosted, arm64', labels: ['self-hosted', 'arm64'], is_other: false, current_running: 8, current_queued: 3, current_max_wait_s: 258 },
      { key: 'self-hosted, gpu', label: 'self-hosted, gpu', labels: ['self-hosted', 'gpu'], is_other: false, current_running: 2, current_queued: 2, current_max_wait_s: 232 },
    ],
    queued_now_total: 5,
    queued_now: [
      { workflow_key: '40', workflow_name: 'Nightly E2E', job_name: 'unit-shard-4', pool: 'self-hosted, arm64', pool_label: 'self-hosted, arm64', wait_s: 258, created_at: '2026-12-31T10:59:42Z', run_id: 1, url: 'https://github.com/octo/hello/actions/runs/1/job/1' },
      { workflow_key: '40', workflow_name: 'Nightly E2E', job_name: 'cuda-bench', pool: 'self-hosted, gpu', pool_label: 'self-hosted, gpu', wait_s: 232, created_at: '2026-12-31T11:00:08Z', run_id: 2, url: 'https://github.com/octo/hello/actions/runs/2/job/2' },
      { workflow_key: '41', workflow_name: 'Publish Report', job_name: 'e2e-shard-2', pool: 'self-hosted, arm64', pool_label: 'self-hosted, arm64', wait_s: 125, created_at: '2026-12-31T11:01:55Z', run_id: 3, url: 'https://github.com/octo/hello/actions/runs/3/job/3' },
      { workflow_key: '41', workflow_name: 'Publish Report', job_name: 'e2e-shard-3', pool: 'self-hosted, arm64', pool_label: 'self-hosted, arm64', wait_s: 95, created_at: '2026-12-31T11:02:25Z', run_id: 4, url: 'https://github.com/octo/hello/actions/runs/4/job/4' },
    ],
    windows: {
      '7d': makeWin(7, 3600, 1482, 252, 400),
      '30d': makeWin(30, 21600, 5210, 220, 350),
    },
  };
}

test('GSBCiView renders concurrency & queue monitor, runner pool filter linkage, queued-now expand, top sort, queue_degraded problem locate, and backfilling fallback', () => {
  const V = loadCiView();
  const ciData = withHealthModel(makeSampleCiData());
  ciData.capacity = makeCapacityPayload();
  ciData.problems.push({
    type: 'queue_degraded',
    severity: 'warn',
    tier: 'capacity',
    workflow_key: null,
    workflow_id: null,
    workflow_name: 'Runner 池 self-hosted, arm64',
    runner_pool: 'self-hosted, arm64',
    runner_pool_label: 'self-hosted, arm64',
    context: 'Runner 池 · self-hosted, arm64',
    text: '近 7 天排队 P90 升至 6m 40s（前 7 天 2m 43s，+145%），高峰同时积压达 14 个 Job',
    url: null,
    evidence: { runner_pool: 'self-hosted, arm64', queue_p90_7d_s: 400 },
  });
  ciData.overview.problems = { critical: 1, warn: 1, info: 0, total: 2 };

  const line = { key: 'main', ref: 'main', default: true };
  const render = () => V.render({ status: 'ok', data: ciData }, line, { generated_at: '2026-12-31T11:04:00Z' }, { fetchShard: false });

  // Section order: overview -> problems -> capacity monitor -> CI list -> topology.
  const html30 = render();
  const order = ['ci-health-overview', 'ci-problem-list', 'ci-capacity-monitor', 'ci-list', 'ci-topo-card'].map((m) => html30.indexOf(m));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `unexpected section order: ${order}`);
  assert.match(html30, /含 1 项排队恶化/);
  assert.match(html30, /data-problem-type="queue_degraded"/);
  assert.match(html30, /data-ci-locate-pool="self-hosted, arm64">定位资源池 ↓</);
  assert.match(html30, /按 6 小时扫描线/);
  assert.match(html30, /展开全部 5 项 ▾/);
  assert.doesNotMatch(html30, /class="ci-qnow-table"/, 'queued-now detail table starts collapsed');
  assert.ok(!html30.toLowerCase().includes('<script>'), 'untrusted job names must be HTML-escaped');
  assert.match(html30, /e2e-shard &lt;script&gt;/);
  assert.doesNotMatch(html30, /class="sched-hit"[^>]*tabindex="0"/, 'chart hit rects must not add hundreds of tab stops');
  assert.doesNotMatch(html30, /class="ci-hm-cell[^"]*"[^>]*tabindex="0"/, 'heatmap cells must not add hundreds of tab stops');

  // Switching top overview window to 7d updates capacity monitor to 7d hourly sweep-line.
  V.state.overviewWindow = '7d';
  const html7 = render();
  assert.match(html7, /近 7 天 · 覆盖 1,482 个 Job/);
  assert.match(html7, /按小时扫描线/);
  assert.match(html7, /concurrency 抢占取消 27 · 审批等待 4/);

  // Selecting a runner pool filters KPIs, trend chart, heatmap, queued-now strip, and highlights pool row.
  V.state.capacityPool = 'self-hosted, arm64';
  const poolHtml = render();
  assert.match(poolHtml, /近 7 天 · 覆盖 385 个 Job/);
  assert.match(poolHtml, /data-ci-cap-pool-row="self-hosted, arm64"[^>]*aria-pressed="true"/);
  assert.match(poolHtml, /周二 15–16 时/);
  const queuedNowBlock = poolHtml.slice(
    poolHtml.indexOf('data-testid="ci-capacity-queued-now"'),
    poolHtml.indexOf('class="ci-cap-charts"'),
  );
  assert.ok(queuedNowBlock.includes('unit-shard-4'));
  assert.ok(!queuedNowBlock.includes('cuda-bench'), 'gpu queued job filtered out when arm64 pool is active');
  V.state.capacityPool = 'all';

  // Expanding queued-now list shows full detail table; toggling top sort switches order.
  V.state.capacityQueuedOpen = true;
  V.state.capacityTopSort = 'hours';
  const expandedHtml = render();
  assert.match(expandedHtml, /class="ci-qnow-table"/);
  assert.match(expandedHtml, /e2e-shard-3/);
  const topSection = expandedHtml.slice(expandedHtml.indexOf('data-testid="ci-capacity-top-table"'));
  assert.ok(topSection.indexOf('Publish Report') < topSection.indexOf('Nightly E2E'), 'hours sort puts 61.2 h above 34.6 h');
  assert.match(topSection, /data-label="总机时"><span class="ci-top-metric"><span class="ci-top-bar">/, 'hours sort places bar in runner-hours column');

  // Mixed-state backfill (some timestamps exist while older runs are still backfilling) shows partial notice banner.
  ciData.capacity = {
    ...makeCapacityPayload(),
    has_job_timestamps: true,
    backfilling_runs_7d: 12,
    backfilling_runs_30d: 45,
  };
  const partialHtml = render();
  assert.match(partialHtml, /data-testid="ci-capacity-backfilling-partial"/);
  assert.match(partialHtml, /阶段性统计/);

  // Legacy data without job timestamps shows honest backfilling message instead of fake zeros.
  ciData.capacity = {
    ...makeCapacityPayload(),
    has_job_timestamps: false,
    backfilling_runs_7d: 18,
    backfilling_runs_30d: 94,
    queued_now_total: 0,
    queued_now: [],
  };
  const backfillHtml = render();
  assert.match(backfillHtml, /data-testid="ci-capacity-backfilling"/);
  assert.match(backfillHtml, /尚有 18 次历史运行待回填/);
});

test('GSBCiView single-workflow detail upgrades queue_p50_s to job-level queue & runner pool table and falls back cleanly on legacy shards', () => {
  const V = loadCiView();
  const ciData = withHealthModel(makeSampleCiData());
  const nightly = ciData.catalog[0];
  const upgradedShard = {
    schema_version: 6, line: 'main', default_branch: 'main', calendar_zone: 'Asia/Shanghai', calendar_days: ciData.calendar_days,
    workflow: { ...nightly, jobs_detail: [] },
    branches: nightly.active_branches, events: ['schedule'], metrics: [], runs: [],
    stats_30d: nightly.stats_30d,
    daily_30d: nightly.daily_30d,
    peak_concurrency: 12,
    job_queue_p50_s: 48,
    job_queue_p90_s: 372,
    queue_p50_s: 3,
    job_health: [
      { name: 'e2e-shard', runs: 20, success: 19, failure: 1, success_rate: 95.0, median_duration_s: 290, success_median_duration_s: 290, runner_pool: 'self-hosted, arm64', queue_p50_s: 85, queue_p90_s: 425, queue_share_pct: 34.2, top_failed_steps: [] },
      { name: 'lint-and-typecheck', runs: 20, success: 20, failure: 0, success_rate: 100.0, median_duration_s: 78, success_median_duration_s: 78, runner_pool: 'ubuntu-latest', queue_p50_s: 7, queue_p90_s: 21, queue_share_pct: 9.0, top_failed_steps: [] },
    ],
    failure_hotspots: [],
    failed_runs_inspected: 0,
  };
  V.state.shards.set('main:40', { status: 'ok', key: '40', generatedAt: '2026-12-31T11:04:00Z', data: upgradedShard });
  const html = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-31T11:04:00Z' }, { hashSection: '40', fetchShard: false });
  assert.match(html, /data-testid="ci-wf-queue-details"/);
  assert.match(html, /本 Workflow 并发峰值 12 Job/);
  assert.match(html, /Job 排队 P50 48s \/ P90 6m 12s/);
  assert.match(html, /self-hosted, arm64/);
  assert.match(html, /34%/);
  assert.doesNotMatch(html, /成功运行排队等 runner 的中位时间/, 'upgraded detail card replaces legacy single-line queue note');

  // Legacy shard without job-level queue fields preserves legacy single-line fallback cleanly.
  const legacyShard = {
    ...upgradedShard,
    peak_concurrency: undefined,
    job_queue_p50_s: undefined,
    job_queue_p90_s: undefined,
    job_health: [{ name: 'e2e-shard', runs: 20, success: 19, failure: 1, success_rate: 95.0, median_duration_s: 290, top_failed_steps: [] }],
  };
  V.state.shards.set('main:40', { status: 'ok', key: '40', generatedAt: '2026-12-31T11:04:00Z', data: legacyShard });
  const legacyHtml = V.render({ status: 'ok', data: ciData }, { key: 'main', ref: 'main', default: true }, { generated_at: '2026-12-31T11:04:00Z' }, { hashSection: '40', fetchShard: false });
  assert.doesNotMatch(legacyHtml, /data-testid="ci-wf-queue-details"/);
  assert.match(legacyHtml, /成功运行排队等 runner 的中位时间：3s/);
});
