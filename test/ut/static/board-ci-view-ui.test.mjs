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
  // Alert strip & XSS escaping
  assert.match(html, /CI 异常 \(2\)/);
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

test('app.js preserves Schema <= 5 fallback when ci.catalog is absent', () => {
  const appSrc = readFileSync(resolve('public-board/single-repo/static/app.js'), 'utf8');
  assert.match(appSrc, /if \(Array\.isArray\(ciSec\?\.data\?\.catalog\) && window\.GSBCiView\)/);
  assert.match(appSrc, /renderCI\(ciSec, line\) \+ renderScheduled\(lineSection\(snap, 'scheduled'\)\)/);
});
