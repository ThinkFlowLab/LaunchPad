import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

function runPython(script, input) {
  const out = execFileSync(
    'python3',
    [
      '-c',
      `import sys, json\nsys.path.insert(0, ${JSON.stringify(resolve('public-board/single-repo'))})\n${script}`,
    ],
    {
      input: JSON.stringify(input),
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    },
  );
  return JSON.parse(out.toString('utf8'));
}

test('ci_catalog isolates per-workflow streaks and job health, detects cron overdue accurately, and retains idle/reusable/disabled/removed workflows', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.history import History
from gsb.ci_catalog import build_ci_panorama_and_shards

payload = json.load(sys.stdin)
now = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)

with tempfile.TemporaryDirectory() as tmp:
    history = History(Path(tmp))
    for run in payload["runs"]:
        history.put("runs", run)
    index = {}
    for _, row in history.rows("runs"):
        prev = index.get(row["id"])
        if not prev or row["attempt"] > prev["attempt"]:
            index[row["id"]] = row

    panorama, shards = build_ci_panorama_and_shards(
        repo="octo/hello",
        repo_url="https://github.com/octo/hello",
        line_key="main",
        line_ref="main",
        is_default_line=True,
        default_branch="main",
        history=history,
        line_index=index,
        workflow_catalog_doc=payload["workflow_catalog"],
        workflow_defs_doc=payload["workflow_defs"],
        required_checks=payload["required_checks"],
        now=now,
        collected_since="2026-11-01T00:00:00Z",
        backfill_runs_complete=True,
        generated_at="2026-12-11T12:00:00Z",
    )
    print(json.dumps({"panorama": panorama, "shards": shards}))
`;

  const makeRun = (id, wfId, name, event, branch, conclusion, createdAt, durSec, jobs, results = null) => ({
    id,
    attempt: 1,
    workflow_id: wfId,
    name,
    title: `${name} #${id}`,
    channel: event === 'schedule' ? 'daily' : 'ci',
    event,
    branch,
    sha: `${id}${'a'.repeat(40)}`.slice(0, 40),
    status: 'completed',
    conclusion,
    created_at: createdAt,
    started_at: createdAt,
    updated_at: createdAt,
    duration_s: durSec,
    url: `https://github.com/octo/hello/actions/runs/${id}`,
    pull_requests: [],
    jobs,
    jobs_status: 'available',
    ...(results ? { results } : {}),
  });

  const input = {
    required_checks: ['unit'],
    workflow_catalog: {
      schema: 1,
      repository: 'octo/hello',
      fetched: true,
      workflows: [
        { id: 10, name: 'CI Checks', path: '.github/workflows/checks.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/checks.yml' },
        { id: 20, name: 'Nightly E2E', path: '.github/workflows/nightly.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/nightly.yml' },
        { id: 30, name: 'Publish Report', path: '.github/workflows/publish.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/publish.yml' },
        { id: 40, name: 'Docs Preview', path: '.github/workflows/docs.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/docs.yml' },
        { id: 50, name: 'Stale Check', path: '.github/workflows/stale.yml', state: 'disabled_inactivity', html_url: 'https://github.com/octo/hello/actions/workflows/stale.yml' },
        { id: 60, name: 'Weekly Audit', path: '.github/workflows/weekly.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/weekly.yml' },
        { id: 70, name: 'Overdue Cron', path: '.github/workflows/overdue.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/overdue.yml' },
      ],
    },
    workflow_defs: {
      schema: 1,
      default_branch: 'main',
      required_checks: ['unit'],
      files: {
        '.github/workflows/checks.yml': { path: '.github/workflows/checks.yml', sha: 'sha-checks' },
        '.github/workflows/nightly.yml': { path: '.github/workflows/nightly.yml', sha: 'sha-nightly' },
        '.github/workflows/publish.yml': { path: '.github/workflows/publish.yml', sha: 'sha-publish' },
        '.github/workflows/docs.yml': { path: '.github/workflows/docs.yml', sha: 'sha-docs' },
        '.github/workflows/_reusable.yml': { path: '.github/workflows/_reusable.yml', sha: 'sha-reusable' },
        '.github/workflows/weekly.yml': { path: '.github/workflows/weekly.yml', sha: 'sha-weekly' },
        '.github/workflows/overdue.yml': { path: '.github/workflows/overdue.yml', sha: 'sha-overdue' },
      },
      blobs: {
        'sha-checks': {
          name: 'CI Checks',
          triggers: [{ event: 'pull_request', branches: ['main'] }, { event: 'push', branches: ['main'] }],
          declared_branches: ['main'],
          calls: [{ job_id: 'unit', path: '.github/workflows/_reusable.yml' }],
          jobs: [{ id: 'unit', name: 'unit', needs: [], uses: './.github/workflows/_reusable.yml' }],
        },
        'sha-nightly': {
          name: 'Nightly E2E',
          triggers: [
            { event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', interval_hours: 24, max_gap_hours: 24 }] },
            { event: 'workflow_dispatch' },
          ],
          declared_branches: [],
          calls: [{ job_id: 'unit', path: '.github/workflows/_reusable.yml' }],
          jobs: [{ id: 'unit', name: 'unit', needs: [], uses: './.github/workflows/_reusable.yml' }],
        },
        'sha-publish': {
          name: 'Publish Report',
          triggers: [{ event: 'workflow_run', workflows: ['Nightly E2E'], types: ['completed'] }],
          workflow_run_sources: ['Nightly E2E'],
          jobs: [{ id: 'pub', name: 'publish', needs: [] }],
        },
        'sha-docs': {
          name: 'Docs Preview',
          triggers: [{ event: 'pull_request', paths: ['docs/**'] }],
          declared_paths: ['docs/**'],
          jobs: [{ id: 'docs', name: 'docs', needs: [] }],
        },
        'sha-reusable': {
          name: '_reusable.yml',
          triggers: [{ event: 'workflow_call' }],
          is_reusable: true,
          reusable_only: true,
          jobs: [{ id: 'test', name: 'test', needs: [] }],
        },
        'sha-weekly': {
          name: 'Weekly Audit',
          triggers: [{ event: 'schedule', schedules: [{ cron: '0 0 * * 1', cst_label: '每周一 08:00', interval_hours: 168, max_gap_hours: 168 }] }],
          jobs: [],
        },
        'sha-overdue': {
          name: 'Overdue Cron',
          triggers: [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', interval_hours: 24, max_gap_hours: 24 }] }],
          jobs: [],
        },
      },
    },
    runs: [
      // CI Checks: green on main MOST RECENTLY (11:00) — must NOT wash out Nightly E2E's 2-run failure streak!
      // Also has a job named 'unit' that is 100% green while Nightly's 'unit' fails — must NOT collide!
      makeRun(1001, 10, 'CI Checks', 'push', 'main', 'success', '2026-12-11T11:00:00Z', 300, [
        { name: 'unit', status: 'completed', conclusion: 'success', duration_s: 280, url: 'https://github.com/octo/hello/jobs/1', failed_steps: [] },
      ]),
      // Nightly E2E: 1 pass then 2 consecutive failures on main + 1 pass on release/2.0
      makeRun(2001, 20, 'Nightly E2E', 'schedule', 'main', 'success', '2026-12-09T02:00:00Z', 2400, [
        { name: 'unit', status: 'completed', conclusion: 'success', duration_s: 1200, url: 'https://github.com/octo/hello/jobs/2', failed_steps: [] },
      ], { version: 2, source: 'artifact', metrics: [{ name: 'pass_rate', value: 96.0, unit: '%' }] }),
      makeRun(2002, 20, 'Nightly E2E', 'schedule', 'main', 'failure', '2026-12-10T02:00:00Z', 2200, [
        { name: 'unit', status: 'completed', conclusion: 'failure', duration_s: 1500, url: 'https://github.com/octo/hello/jobs/3', failed_steps: ['Run e2e'] },
      ], { version: 2, source: 'artifact', metrics: [{ name: 'pass_rate', value: 80.5, unit: '%' }] }),
      makeRun(2003, 20, 'Nightly E2E', 'schedule', 'main', 'failure', '2026-12-11T02:00:00Z', 2300, [
        { name: 'unit', status: 'completed', conclusion: 'failure', duration_s: 1600, url: 'https://github.com/octo/hello/jobs/4', failed_steps: ['Run e2e'] },
      ], { version: 2, source: 'artifact', metrics: [{ name: 'pass_rate', value: 78.0, unit: '%' }] }),
      makeRun(2004, 20, 'Nightly E2E', 'workflow_dispatch', 'release/2.0', 'success', '2026-12-10T08:00:00Z', 2000, [
        { name: 'unit', status: 'completed', conclusion: 'success', duration_s: 1100, url: 'https://github.com/octo/hello/jobs/5', failed_steps: [] },
      ]),
      // Publish Report: downstream workflow_run
      makeRun(3001, 30, 'Publish Report', 'workflow_run', 'main', 'success', '2026-12-11T02:45:00Z', 60, [
        { name: 'publish', status: 'completed', conclusion: 'success', duration_s: 55, url: 'https://github.com/octo/hello/jobs/6', failed_steps: [] },
      ]),
      // Weekly Audit ran 100h ago -> MUST NOT be overdue because weekly max_gap_hours is 168h!
      makeRun(6001, 60, 'Weekly Audit', 'schedule', 'main', 'success', '2026-12-07T08:00:00Z', 120, []),
      // Overdue Cron ran 60h ago -> MUST be overdue because daily max_gap_hours is 24h (threshold 36h)!
      makeRun(7001, 70, 'Overdue Cron', 'schedule', 'main', 'success', '2026-12-09T00:00:00Z', 120, []),
      // Historical run from a deleted workflow (id 999 absent from live API catalog) -> state === 'removed'
      makeRun(9901, 999, 'Old Deleted CI', 'push', 'main', 'success', '2026-12-05T00:00:00Z', 90, []),
    ],
  };

  const { panorama, shards } = runPython(script, input);
  const byKey = Object.fromEntries(panorama.catalog.map((w) => [w.key, w]));

  // Independent failure streak: Nightly E2E has streak 2 on main despite CI Checks succeeding more recently!
  assert.equal(byKey['20'].default_branch_streak.failure_streak, 2);
  assert.deepEqual(byKey['20'].default_branch_streak.failing_jobs, ['unit']);
  assert.equal(byKey['10'].default_branch_streak.failure_streak, 0);
  assert.equal(byKey['10'].required_gate, true);

  // Exclusive job_health in per-workflow shards: same job name 'unit' NEVER collides across workflows!
  const checksShard = shards['data/ci/wf-10.json'];
  const nightlyShard = shards['data/ci/wf-20.json'];
  assert.equal(checksShard.job_health.find((j) => j.name === 'unit').success_rate, 100);
  assert.equal(nightlyShard.job_health.find((j) => j.name === 'unit').success_rate, 50);
  assert.deepEqual(nightlyShard.job_health.find((j) => j.name === 'unit').top_failed_steps, [{ step: 'Run e2e', count: 2 }]);
  assert.deepEqual(nightlyShard.metrics, [{ name: 'pass_rate', unit: '%' }]);

  // Schedule overdue precision: weekly 100h ago is NOT overdue; daily 60h ago IS overdue.
  assert.equal(byKey['60'].schedule_status.overdue, false);
  assert.equal(byKey['70'].schedule_status.overdue, true);

  // Active-only alerts: branch_streak and schedule_overdue present; inactive disabled_inactivity is excluded from top alerts.
  assert.ok(panorama.alerts.some((a) => a.type === 'branch_streak' && a.workflow_key === '20' && a.streak === 2));
  assert.ok(!panorama.alerts.some((a) => a.type === 'disabled_inactivity' || a.workflow_key === '50'), 'non-active disabled_inactivity must not pollute active-only alerts');
  assert.ok(panorama.alerts.some((a) => a.type === 'schedule_overdue' && a.workflow_key === '70'));
  assert.ok(!panorama.alerts.some((a) => a.workflow_key === '60'), 'weekly cron must not false-alert overdue');

  // Idle, reusable-only, disabled_inactivity and removed workflows are all preserved.
  assert.equal(byKey['40'].stats_30d.total, 0);
  assert.equal(byKey['40'].health, 'idle');
  assert.equal(byKey['50'].state, 'disabled_inactivity');
  assert.equal(byKey['999'].state, 'removed');
  const reusable = panorama.catalog.find((w) => w.path === '.github/workflows/_reusable.yml');
  assert.ok(reusable);
  assert.equal(reusable.reusable_only, true);
  assert.deepEqual(reusable.called_by.map((c) => c.key).sort(), ['10', '20']);

  // Downstream workflow_run chain resolved in both catalog and topology edges.
  assert.deepEqual(byKey['20'].triggers_downstream.map((d) => d.key), ['30']);
  assert.deepEqual(byKey['30'].triggered_by.map((u) => u.key), ['20']);
  assert.ok(panorama.topology.edges.some((e) => e.from === 'wf:20' && e.to === 'wf:30' && e.kind === 'workflow_run'));
  assert.ok(panorama.topology.edges.some((e) => e.from === 'wf:10' && e.to === `wf:${reusable.key}` && e.kind === 'workflow_call'));
  assert.ok(panorama.topology.disabled_summary.some((d) => d.key === '50'));
  assert.equal(panorama.workflow_shards['20'], './data/ci/wf-20.json');
});

test('ci_catalog aggregates PR/MQ event_branch_summary, caps non-PR branches, and preserves shard branches for detail filtering', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.history import History
from gsb.ci_catalog import (
    MAX_ACTIVE_BRANCHES,
    MAX_EVENT_BRANCH_SUMMARY,
    MAX_SHARD_BRANCHES,
    build_ci_panorama_and_shards,
)

payload = json.load(sys.stdin)
now = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)

with tempfile.TemporaryDirectory() as tmp:
    history = History(Path(tmp))
    for run in payload["runs"]:
        history.put("runs", run)
    index = {row["id"]: row for _, row in history.rows("runs")}
    panorama, shards = build_ci_panorama_and_shards(
        repo="octo/hello",
        repo_url="https://github.com/octo/hello",
        line_key="main",
        line_ref="main",
        is_default_line=True,
        default_branch="main",
        history=history,
        line_index=index,
        workflow_catalog_doc=payload["workflow_catalog"],
        workflow_defs_doc={},
        required_checks=[],
        now=now,
        collected_since="2026-11-01T00:00:00Z",
        backfill_runs_complete=True,
        generated_at="2026-12-11T12:00:00Z",
    )
    print(json.dumps({
        "limits": {
            "active": MAX_ACTIVE_BRANCHES,
            "event_branch": MAX_EVENT_BRANCH_SUMMARY,
            "shard": MAX_SHARD_BRANCHES,
        },
        "item": panorama["catalog"][0],
        "shard_branches": shards["data/ci/wf-10.json"]["branches"],
    }))
`;

  const runs = [];
  let nextId = 1;
  const addRun = (event, branch, conclusion, hour = 10) => {
    const id = nextId++;
    const ts = `2026-12-10T${String(hour % 24).padStart(2, '0')}:00:00Z`;
    runs.push({
      id,
      attempt: 1,
      workflow_id: 10,
      name: 'CI',
      title: `CI #${id}`,
      channel: 'ci',
      event,
      branch,
      sha: `${id}${'a'.repeat(40)}`.slice(0, 40),
      status: 'completed',
      conclusion,
      created_at: ts,
      started_at: ts,
      updated_at: ts,
      duration_s: 60,
      url: `https://github.com/octo/hello/actions/runs/${id}`,
      pull_requests: [],
      jobs: [],
      jobs_status: 'available',
    });
  };

  // Default branch + long-lived release branch + develop + 51 ephemeral PR branches + 3 merge_group branches.
  addRun('push', 'main', 'success', 12);
  addRun('push', 'release/2.0', 'failure', 11);
  addRun('workflow_dispatch', 'develop', 'success', 9);
  addRun('pull_request', 'pr/failing-hotfix', 'failure', 8);
  for (let i = 0; i < 50; i++) {
    const count = i === 0 ? 5 : 1;
    for (let c = 0; c < count; c++) {
      addRun('pull_request', `pr/temp-${String(i).padStart(2, '0')}`, 'success', (i + c) % 24);
    }
  }
  for (let i = 0; i < 3; i++) {
    addRun('merge_group', `gh-readonly-queue/main/pr-${i}`, 'success', i % 24);
  }

  const out = runPython(script, {
    workflow_catalog: {
      schema: 1,
      fetched: true,
      workflows: [{ id: 10, name: 'CI', path: '.github/workflows/ci.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/ci.yml' }],
    },
    runs,
  });

  assert.equal(out.item.active_branches.length, out.limits.active);
  assert.equal(out.shard_branches.length, out.limits.shard);

  const activeNames = out.item.active_branches.map(b => b.branch);
  assert.equal(activeNames[0], 'main', 'default branch must stay first');
  assert.ok(activeNames.includes('release/2.0'), 'long-lived failing non-PR branch must be preserved');
  assert.ok(activeNames.includes('develop'), 'long-lived non-PR branch must be preserved');
  assert.ok(activeNames.includes('pr/failing-hotfix'), 'alerting branch must stay available in active_branches');
  assert.ok(activeNames.includes('pr/temp-00'), 'most active PR branch must stay available for detail filtering');

  // PR/MQ events are aggregated into single event_branch_summary entries instead of exploding into 50+ PR sub-rows.
  assert.equal(out.item.event_branch_summary.length, 5);
  const evBrKeys = out.item.event_branch_summary.map(x => `${x.event}:${x.branch}`);
  assert.ok(evBrKeys.includes('push:main'));
  assert.ok(evBrKeys.includes('push:release/2.0'));
  assert.ok(evBrKeys.includes('workflow_dispatch:develop'));
  const prSummary = out.item.event_branch_summary.find(x => x.event === 'pull_request');
  assert.ok(prSummary);
  assert.equal(prSummary.branch, '→ main');
  assert.equal(prSummary.aggregated, true);
  assert.equal(prSummary.branch_count, 51);
  assert.equal(prSummary.total, 55);
  const mqSummary = out.item.event_branch_summary.find(x => x.event === 'merge_group');
  assert.ok(mqSummary);
  assert.equal(mqSummary.branch, '→ main');
  assert.equal(mqSummary.aggregated, true);
  assert.equal(mqSummary.branch_count, 3);
  assert.equal(mqSummary.total, 3);

  // Non-PR branches still split per real branch and respect MAX_EVENT_BRANCH_SUMMARY cap.
  const manyNonPrRuns = [];
  for (let i = 0; i < 20; i++) {
    const id = 500 + i;
    const ts = `2026-12-10T${String(i % 24).padStart(2, '0')}:00:00Z`;
    manyNonPrRuns.push({
      id, attempt: 1, workflow_id: 10, name: 'CI', title: `CI #${id}`, channel: 'ci',
      event: 'push', branch: i === 0 ? 'main' : `release/${i}`, sha: `${id}${'b'.repeat(40)}`.slice(0, 40),
      status: 'completed', conclusion: i === 2 ? 'failure' : 'success',
      created_at: ts, started_at: ts, updated_at: ts, duration_s: 60,
      url: `https://github.com/octo/hello/actions/runs/${id}`, pull_requests: [], jobs: [], jobs_status: 'available',
    });
  }
  const cappedOut = runPython(script, {
    workflow_catalog: {
      schema: 1,
      fetched: true,
      workflows: [{ id: 10, name: 'CI', path: '.github/workflows/ci.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/ci.yml' }],
    },
    runs: manyNonPrRuns,
  });
  assert.equal(cappedOut.item.event_branch_summary.length, cappedOut.limits.event_branch);
  assert.ok(cappedOut.item.event_branch_summary.some(x => x.event === 'push' && x.branch === 'release/2' && x.aggregated === false));
});

test('ci_catalog fixes schedule_overdue false positives, prioritizes YAML on: for trigger grouping, and tiers alerts gate -> scheduled -> other', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.history import History
from gsb.ci_catalog import build_ci_panorama_and_shards

payload = json.load(sys.stdin)
now = datetime(2026, 12, 18, 12, 0, 0, tzinfo=timezone.utc)

with tempfile.TemporaryDirectory() as tmp:
    history = History(Path(tmp))
    for run in payload["runs"]:
        history.put("runs", run)
    index = {row["id"]: row for _, row in history.rows("runs")}
    panorama, _ = build_ci_panorama_and_shards(
        repo="octo/large",
        repo_url="https://github.com/octo/large",
        line_key="main",
        line_ref="main",
        is_default_line=True,
        default_branch="main",
        history=history,
        line_index=index,
        workflow_catalog_doc=payload["workflow_catalog"],
        workflow_defs_doc=payload["workflow_defs"],
        required_checks=payload["required_checks"],
        now=now,
        collected_since="2026-11-01T00:00:00Z",
        backfill_runs_complete=True,
        generated_at="2026-12-18T12:00:00Z",
    )
    print(json.dumps(panorama))
`;

  const mkRun = (id, wfId, name, event, branch, conclusion, createdAt) => ({
    id, attempt: 1, workflow_id: wfId, name, title: `${name} #${id}`, channel: event === 'schedule' ? 'daily' : 'ci',
    event, branch, sha: `${id}${'c'.repeat(40)}`.slice(0, 40),
    status: 'completed', conclusion, created_at: createdAt, started_at: createdAt, updated_at: createdAt,
    duration_s: 120, url: `https://github.com/octo/large/actions/runs/${id}`, pull_requests: [], jobs: [], jobs_status: 'available',
  });

  const input = {
    required_checks: ['unit'],
    workflow_catalog: {
      schema: 1,
      fetched: true,
      workflows: [
        { id: 1, name: 'Main Gate', path: '.github/workflows/gate.yml', state: 'active' },
        { id: 2, name: 'Nightly Core', path: '.github/workflows/nightly.yml', state: 'active' },
        { id: 3, name: 'Cleanup SWR images', path: '.github/workflows/cleanup-swr-images.yml', state: 'active' },
        { id: 4, name: 'Bench', path: '.github/workflows/bench.yml', state: 'active' },
        { id: 5, name: 'Layer 1 Review Signal', path: '.github/workflows/layer1.yml', state: 'active' },
        { id: 6, name: 'Manual Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
        { id: 7, name: 'Disabled Nightly', path: '.github/workflows/disabled-nightly.yml', state: 'disabled_manually' },
        { id: 8, name: '每日清理旧镜像', path: '.github/workflows/daily-housekeep.yml', state: 'active' },
        { id: 9, name: 'Stale Inactive', path: '.github/workflows/stale-inactive.yml', state: 'disabled_inactivity' },
      ],
    },
    workflow_defs: {
      schema: 1,
      default_branch: 'main',
      files: {
        '.github/workflows/gate.yml': { path: '.github/workflows/gate.yml', sha: 's1' },
        '.github/workflows/nightly.yml': { path: '.github/workflows/nightly.yml', sha: 's2' },
        '.github/workflows/cleanup-swr-images.yml': { path: '.github/workflows/cleanup-swr-images.yml', sha: 's3' },
        '.github/workflows/bench.yml': { path: '.github/workflows/bench.yml', sha: 's4' },
        '.github/workflows/layer1.yml': { path: '.github/workflows/layer1.yml', sha: 's5' },
        '.github/workflows/deploy.yml': { path: '.github/workflows/deploy.yml', sha: 's6' },
        '.github/workflows/disabled-nightly.yml': { path: '.github/workflows/disabled-nightly.yml', sha: 's7' },
        '.github/workflows/daily-housekeep.yml': { path: '.github/workflows/daily-housekeep.yml', sha: 's8' },
        '.github/workflows/stale-inactive.yml': { path: '.github/workflows/stale-inactive.yml', sha: 's9' },
      },
      blobs: {
        s1: { name: 'Main Gate', triggers: [{ event: 'pull_request' }, { event: 'push' }], jobs: [{ id: 'unit', name: 'unit' }] },
        s2: { name: 'Nightly Core', triggers: [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', max_gap_hours: 24 }] }], jobs: [] },
        s3: { name: 'Cleanup SWR images', triggers: [{ event: 'schedule', schedules: [{ cron: '0 3 * * *', cst_label: '每日 11:00', max_gap_hours: 24 }] }], jobs: [] },
        // Bench removed on.schedule (now only workflow_dispatch) — historical schedule runs must NOT trigger schedule_overdue!
        s4: { name: 'Bench', triggers: [{ event: 'workflow_dispatch' }, { event: 'workflow_call' }], jobs: [] },
        // Layer 1 Review Signal declares only pull_request_review — historical push runs must NOT put it in push_release!
        s5: { name: 'Layer 1 Review Signal', triggers: [{ event: 'pull_request_review' }], jobs: [] },
        // Manual Deploy declares only workflow_dispatch — historical push runs must NOT put it in push_release!
        s6: { name: 'Manual Deploy', triggers: [{ event: 'workflow_dispatch' }], jobs: [] },
        // Manually disabled scheduled workflow must NOT trigger schedule_overdue or branch_streak!
        s7: { name: 'Disabled Nightly', triggers: [{ event: 'schedule', schedules: [{ cron: '0 18 * * *', cst_label: '每日 02:00', max_gap_hours: 24 }] }], jobs: [] },
        // Chinese maintenance workflow name without ASCII boundaries must still demote to tier 'other' (F2).
        s8: { name: '每日清理旧镜像', triggers: [{ event: 'schedule', schedules: [{ cron: '0 3 * * *', cst_label: '每日 11:00', max_gap_hours: 24 }] }], jobs: [] },
        s9: { name: 'Stale Inactive', triggers: [{ event: 'schedule', schedules: [{ cron: '0 3 * * *', cst_label: '每日 11:00', max_gap_hours: 24 }] }], jobs: [] },
      },
    },
    runs: [
      mkRun(101, 1, 'Main Gate', 'push', 'main', 'failure', '2026-12-18T10:00:00Z'),
      mkRun(201, 2, 'Nightly Core', 'schedule', 'main', 'failure', '2026-12-17T18:00:00Z'),
      mkRun(202, 2, 'Nightly Core', 'schedule', 'main', 'failure', '2026-12-18T02:00:00Z'),
      // Cleanup SWR images has huge 5-run streak, yet must rank AFTER gate and core scheduled!
      mkRun(301, 3, 'Cleanup SWR images', 'schedule', 'main', 'failure', '2026-12-14T03:00:00Z'),
      mkRun(302, 3, 'Cleanup SWR images', 'schedule', 'main', 'failure', '2026-12-15T03:00:00Z'),
      mkRun(303, 3, 'Cleanup SWR images', 'schedule', 'main', 'failure', '2026-12-16T03:00:00Z'),
      mkRun(304, 3, 'Cleanup SWR images', 'schedule', 'main', 'failure', '2026-12-17T03:00:00Z'),
      mkRun(305, 3, 'Cleanup SWR images', 'schedule', 'main', 'failure', '2026-12-18T03:00:00Z'),
      // Old historical schedule run for Bench (10 days ago) -> must NOT mark Bench as overdue or scheduled!
      mkRun(401, 4, 'Bench', 'schedule', 'main', 'success', '2026-12-08T06:00:00Z'),
      // Historical push runs for Layer 1 Review Signal and Manual Deploy -> YAML on: must win!
      mkRun(501, 5, 'Layer 1 Review Signal', 'push', 'main', 'success', '2026-12-10T06:00:00Z'),
      mkRun(601, 6, 'Manual Deploy', 'push', 'main', 'success', '2026-12-10T06:00:00Z'),
      // Disabled Nightly failed 5 days ago -> must NOT alert!
      mkRun(701, 7, 'Disabled Nightly', 'schedule', 'main', 'failure', '2026-12-13T02:00:00Z'),
      // Chinese cleanup scheduled workflow failing 3 times -> must demote to 'other' (F2)!
      mkRun(801, 8, '每日清理旧镜像', 'schedule', 'main', 'failure', '2026-12-16T03:00:00Z'),
      mkRun(802, 8, '每日清理旧镜像', 'schedule', 'main', 'failure', '2026-12-17T03:00:00Z'),
      mkRun(803, 8, '每日清理旧镜像', 'schedule', 'main', 'failure', '2026-12-18T03:00:00Z'),
    ],
  };

  const panorama = runPython(script, input);
  const byKey = Object.fromEntries(panorama.catalog.map(w => [w.key, w]));

  // P1-1 & F1: Bench removed on.schedule -> is_scheduled false, overdue false; Disabled & disabled_inactivity -> no alerts!
  assert.equal(byKey['4'].schedule_status.is_scheduled, false);
  assert.equal(byKey['4'].schedule_status.overdue, false);
  assert.equal(byKey['7'].schedule_status.overdue, false);
  assert.equal(byKey['9'].has_alert, false);
  assert.ok(!panorama.alerts.some(a => a.workflow_key === '4' || a.workflow_key === '7' || a.workflow_key === '9'));

  // P1-2: YAML on: takes precedence over historical observed events.
  assert.equal(byKey['4'].primary_group, 'manual_other');
  assert.equal(byKey['5'].primary_group, 'pr_mq');
  assert.equal(byKey['6'].primary_group, 'manual_other');

  // P0-1 & F2: Alerts strictly tiered & ordered gate -> scheduled -> other (English & Chinese cleanup both demoted to other).
  assert.deepEqual(
    panorama.alerts.map(a => [a.tier, a.workflow_key]),
    [
      ['gate', '1'],
      ['scheduled', '2'],
      ['other', '3'],
      ['other', '8'],
    ],
  );
  assert.equal(panorama.summary.gate_count, 1);
  assert.equal(panorama.summary.gate_alert_count, 1);
  assert.equal(panorama.summary.scheduled_alert_count, 1);
  assert.equal(panorama.summary.other_alert_count, 2);
});

test('collectors._ops_branches and incremental_project extract and merge GitHub Rulesets required_status_checks with graceful degradation', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
import tempfile
from gsb.collectors import Context, _ops_branches
from gsb.config import Config
from gsb.github import GitHubError
from gsb.history import History
from gsb.incremental_project import build_snapshot_bundle

class FakeGH:
    def __init__(self, mode):
        self.mode = mode
    def paginate(self, path, params=None, **kw):
        if path.endswith("/branches"):
            return [{"name": "main", "protected": True, "commit": {"sha": "abc1234567"}}]
        return []
    def get(self, path, params=None):
        if path == "/repos/octo/rules/branches/main/protection":
            if self.mode == "ruleset_only":
                raise GitHubError("Branch not protected", kind="not_found", status=404)
            return {
                "required_status_checks": {"contexts": ["classic-check"], "checks": [{"context": "unit"}]},
                "enforce_admins": {"enabled": False},
            }
        if path == "/repos/octo/rules/rules/branches/main":
            if self.mode == "forbidden":
                raise GitHubError("Forbidden", kind="forbidden", status=403)
            return [
                {"type": "merge_queue", "parameters": {}},
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "unit", "integration_id": 15368},
                            {"context": "e2e", "integration_id": 15368},
                        ]
                    },
                },
            ]
        if path == "/repos/octo/rules/rulesets":
            return [{"name": "Default branch", "enforcement": "active", "target": "branch"}]
        raise GitHubError("Not found", kind="not_found", status=404)

now = datetime(2026, 12, 18, 12, 0, 0, tzinfo=timezone.utc)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    cfg = Config(repo="octo/rules", data_dir=root / ".data", cache_dir=root / ".cache")
    meta = {"default_branch": "main", "html_url": "https://github.com/octo/rules", "created_at": "2026-01-01T00:00:00Z"}

    # 1. Rulesets only (classic protection returns 404) -> extracts unit + e2e and marks protection enabled.
    notes1 = []
    res_ruleset_only = _ops_branches(Context(FakeGH("ruleset_only"), cfg, now, meta), notes1)

    # 2. Both classic protection and Rulesets -> merges & deduplicates classic-check + unit + e2e.
    notes2 = []
    res_merged = _ops_branches(Context(FakeGH("both"), cfg, now, meta), notes2)

    # 3. Rulesets endpoint returns 403 -> smoothly degrades to classic checks without error.
    notes3 = []
    res_forbidden = _ops_branches(Context(FakeGH("forbidden"), cfg, now, meta), notes3)

    # 4. incremental_project passes ops ruleset_required_checks into ci_catalog required_gate matching.
    history = History(root)
    (root / ".sync").mkdir(parents=True, exist_ok=True)
    (root / ".sync/supplements.json").write_text(json.dumps({
        "day": "2026-12-18",
        "ops": {"status": "ok", "data": {"branches": res_ruleset_only}, "notes": [], "error": None},
    }), encoding="utf-8")
    sync = SimpleNamespace(
        repo="octo/rules",
        history=history,
        state={},
        settings={},
        cfg=cfg,
        now=now,
        meta=meta,
        workflow_catalog={
            "fetched": True,
            "workflows": [
                {"id": 10, "name": "CI", "path": ".github/workflows/ci.yml", "state": "active"},
            ],
        },
        workflow_defs={
            "default_branch": "main",
            "required_checks": [],
            "files": {".github/workflows/ci.yml": {"path": ".github/workflows/ci.yml", "sha": "s1"}},
            "blobs": {"s1": {"name": "CI", "triggers": [{"event": "pull_request"}], "jobs": [{"id": "e2e", "name": "e2e"}]}},
        },
        workflows_changed=True,
        progress=lambda: {"backfill": {"issues": {"complete": True}, "prs": {"complete": True}, "runs": {"complete": True}}},
        gh=SimpleNamespace(gh=None),
    )
    snap, _ = build_snapshot_bundle(sync)
    print(json.dumps({
        "ruleset_only": res_ruleset_only,
        "merged": res_merged,
        "forbidden": res_forbidden,
        "notes_forbidden": notes3,
        "snap_required": snap["quality"]["required_checks"],
        "snap_ci_gate": snap["sections"]["ci"]["data"]["catalog"][0]["required_gate"],
        "snap_ci_gate_checks": snap["sections"]["ci"]["data"]["catalog"][0]["required_checks"],
    }))
`;

  const out = runPython(script, {});
  assert.deepEqual(out.ruleset_only.ruleset_required_checks, ['unit', 'e2e']);
  assert.deepEqual(out.ruleset_only.protection.required_checks, ['e2e', 'unit']);
  assert.equal(out.ruleset_only.protection.enabled, true);

  assert.deepEqual(out.merged.protection.required_checks, ['classic-check', 'e2e', 'unit']);

  assert.deepEqual(out.forbidden.ruleset_required_checks, []);
  assert.deepEqual(out.forbidden.protection.required_checks, ['classic-check', 'unit']);
  assert.equal(out.notes_forbidden.length, 0);

  assert.deepEqual(out.snap_required, ['e2e', 'unit']);
  assert.equal(out.snap_ci_gate, true);
  assert.deepEqual(out.snap_ci_gate_checks, ['e2e']);
});

test('incremental_project layout v2 strips dead/duplicate fields and bodies from snapshot.json and splits board.json and details.json', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
import tempfile
from gsb.config import Config
from gsb.history import History
from gsb.incremental_project import SCHEMA_VERSION, SNAPSHOT_LAYOUT_VERSION, build_snapshot_bundle

now = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    history = History(root)
    history.put("issues", {
        "number": 7, "title": "Huge issue", "url": "https://github.com/octo/hello/issues/7",
        "state": "open", "author": "alice", "labels": [{"name": "bug", "color": "d73a4a"}],
        "assignees": ["bob"], "milestone": None, "comments": 1,
        "created_at": "2026-10-01T00:00:00Z", "updated_at": "2026-10-02T00:00:00Z",
        "closed_at": None, "body": "LONG_ISSUE_MARKDOWN_BODY_" + ("x" * 2000), "reactions": 0,
    })
    history.put("prs", {
        "number": 12, "title": "Fix #7", "url": "https://github.com/octo/hello/pull/12",
        "state": "open", "draft": False, "author": "carol", "labels": [], "assignees": [],
        "requested_reviewers": [], "base": "main", "head": "fix-7", "head_repo": "octo/hello",
        "head_sha": "a" * 40, "created_at": "2026-12-10T00:00:00Z", "updated_at": "2026-12-10T01:00:00Z",
        "merged_at": None, "closed_at": None, "comments": 0, "review_decision": "NONE",
        "mergeable": "MERGEABLE", "reviews": [], "ci": {"state": "success", "checks": []},
        "linked_issues": [7], "body": "LONG_PR_MARKDOWN_BODY_" + ("y" * 2000),
    })
    history.put("runs", {
        "id": 500, "attempt": 1, "workflow_id": 10, "name": "Nightly", "title": "Nightly #500",
        "channel": "daily", "event": "schedule", "branch": "main", "sha": "a" * 40,
        "status": "completed", "conclusion": "success",
        "created_at": "2026-12-11T02:00:00Z", "started_at": "2026-12-11T02:00:00Z",
        "updated_at": "2026-12-11T02:05:00Z", "duration_s": 300,
        "url": "https://github.com/octo/hello/actions/runs/500",
        "pull_requests": [], "jobs": [], "jobs_status": "available",
    })
    (root / ".sync").mkdir(parents=True, exist_ok=True)
    (root / ".sync/supplements.json").write_text(json.dumps({
        "day": "2026-12-11",
        "ops": {"status": "ok", "data": {}, "notes": [], "error": None},
    }), encoding="utf-8")
    cfg = Config(repo="octo/hello", data_dir=root / ".data", cache_dir=root / ".cache")
    sync = SimpleNamespace(
        repo="octo/hello",
        history=history,
        state={},
        settings={},
        cfg=cfg,
        now=now,
        meta={
            "description": "demo", "default_branch": "main", "language": "Python",
            "pushed_at": "2026-12-11T00:00:00Z", "stargazers_count": 1, "forks_count": 0,
            "license": {"spdx_id": "MIT"}, "html_url": "https://github.com/octo/hello",
            "created_at": "2026-01-01T00:00:00Z",
        },
        workflow_catalog={"fetched": True, "workflows": []},
        workflow_defs={},
        workflows_changed=False,
        progress=lambda: {"backfill": {"issues": {"complete": True}, "prs": {"complete": True}, "runs": {"complete": True}}},
        gh=SimpleNamespace(gh=None),
    )
    snap, sidecars = build_snapshot_bundle(sync)
    print(json.dumps({
        "schema_version": SCHEMA_VERSION,
        "layout_version": SNAPSHOT_LAYOUT_VERSION,
        "snapshot": snap,
        "sidecar_keys": sorted(sidecars.keys()),
        "board": sidecars["data/board.json"],
        "details": sidecars["data/details.json"],
    }))
`;

  const out = runPython(script, {});
  const snap = out.snapshot;
  assert.equal(snap.schema_version, 6);
  assert.equal(snap.layout_version, 2);
  // Dead & duplicate top-level / section fields removed.
  assert.equal('issues' in snap, false);
  assert.equal('prs' in snap, false);
  assert.equal('board' in snap, false);
  assert.equal('details' in snap, false);
  assert.equal('workflows' in snap.quality, false);
  assert.equal('scheduled' in snap.sections, false);
  assert.equal('lanes' in snap.sections.ci.data, false);
  // Bodies stripped from every issue/PR list in snapshot.json.
  for (const field of ['items', 'closed_recent', 'stale', 'recent', 'oldest']) {
    for (const item of snap.sections.issues.data[field]) {
      assert.equal('body' in item, false, `issues.${field} must not retain body`);
    }
  }
  for (const field of ['items', 'recent_merged', 'recent_closed_unmerged']) {
    for (const item of snap.sections.prs.data[field]) {
      assert.equal('body' in item, false, `prs.${field} must not retain body`);
    }
  }
  // Split sidecar files carry full board items and markdown bodies.
  assert.ok(out.sidecar_keys.includes('data/board.json'));
  assert.ok(out.sidecar_keys.includes('data/details.json'));
  assert.equal(out.board.counts.issues, 1);
  assert.equal(out.board.counts.prs, 1);
  assert.match(out.details['issue:7'].body, /^LONG_ISSUE_MARKDOWN_BODY_/);
  assert.match(out.details['pr:12'].body, /^LONG_PR_MARKDOWN_BODY_/);
});

test('gsb parses target completion date, derives priority from labels, backfills historical issues before body strip, and exports repo label catalog', () => {
  const script = `
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
import tempfile
from gsb.board import BoardStore, priority_from_labels
from gsb.collectors import parse_target_completion_date, _slim_issue
from gsb.config import Config
from gsb.history import History
from gsb.incremental_project import build_snapshot_bundle

now = datetime(2026, 12, 18, 10, 0, 0, tzinfo=timezone.utc)
parse_cases = {
    "en_zh": parse_target_completion_date("Intro\\n\\n### Target Completion Date (完成时间)\\n\\n2026-12-25\\n"),
    "zh_only": parse_target_completion_date("## 完成时间\\r\\n2027-01-05\\r\\n"),
    "en_only": parse_target_completion_date("#### Target Completion Date\\n2026-12-31"),
    "invalid_cal": parse_target_completion_date("### 完成时间\\n\\n2026-02-30"),
    "no_resp": parse_target_completion_date("### Target Completion Date (完成时间)\\n\\n_No response_"),
    "empty": parse_target_completion_date(""),
}
priority_cases = {
    "direct": priority_from_labels([{"name": "priority:P2"}]),
    "highest": priority_from_labels([{"name": "priority:P3"}, {"name": "priority:p0"}]),
    "legacy_major": priority_from_labels([{"name": "priority/major"}]),
    "legacy_bug": priority_from_labels(["bug/p2", "bug"]),
    "none": priority_from_labels([{"name": "bug"}, {"name": "docs"}]),
}
slim = _slim_issue({
    "number": 99,
    "title": "Slimmed",
    "html_url": "https://github.com/octo/hello/issues/99",
    "state": "closed",
    "state_reason": "not_planned",
    "body": "Body\\n\\n### Target Completion Date (完成时间)\\n\\n2026-12-29",
    "labels": [{"name": "priority:P1", "color": "b60205"}],
    "assignees": [{"login": "alice"}],
    "created_at": "2026-12-10T00:00:00Z",
    "updated_at": "2026-12-11T00:00:00Z",
}, now)

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    history = History(root)
    # Historical issue record WITHOUT target_completion_date field (pre-upgrade record)
    history.put("issues", {
        "number": 7, "title": "Historical issue", "url": "https://github.com/octo/hello/issues/7",
        "state": "open", "author": "alice",
        "labels": [{"name": "bug", "color": "d73a4a"}, {"name": "priority:P1", "color": "e11d21"}],
        "assignees": ["bob"], "milestone": "v1.0", "comments": 1,
        "created_at": "2026-10-01T00:00:00Z", "updated_at": "2026-10-02T00:00:00Z",
        "closed_at": None,
        "body": "Summary\\n\\n### Target Completion Date (完成时间)\\n\\n2026-12-24\\n",
        "reactions": 0,
    })
    history.put("prs", {
        "number": 12, "title": "PR with date heading", "url": "https://github.com/octo/hello/pull/12",
        "state": "open", "draft": False, "author": "carol", "labels": [{"name": "bug/p2", "color": "fbca04"}], "assignees": [],
        "requested_reviewers": [], "base": "main", "head": "fix-7", "head_repo": "octo/hello",
        "head_sha": "a" * 40, "created_at": "2026-12-10T00:00:00Z", "updated_at": "2026-12-10T01:00:00Z",
        "merged_at": None, "closed_at": None, "comments": 0, "review_decision": "NONE",
        "mergeable": "MERGEABLE", "reviews": [], "ci": {"state": "success", "checks": []},
        "linked_issues": [7], "body": "### 完成时间\\n\\n2026-12-30",
    })
    for idx in range(25):
        history.put("prs", {
            "number": 200 + idx, "title": f"Merged PR #{200 + idx}", "url": f"https://github.com/octo/hello/pull/{200 + idx}",
            "state": "closed", "draft": False, "author": "carol", "labels": [{"name": "bug", "color": "d73a4a"}], "assignees": [],
            "requested_reviewers": [], "base": "main", "head": f"fix-{200 + idx}", "head_repo": "octo/hello",
            "head_sha": "b" * 40, "created_at": "2026-12-10T00:00:00Z", "updated_at": "2026-12-12T01:00:00Z",
            "merged_at": "2026-12-12T01:00:00Z", "closed_at": "2026-12-12T01:00:00Z", "comments": 0, "review_decision": "APPROVED",
            "mergeable": "UNKNOWN", "reviews": [], "ci": {"state": "success", "checks": []},
            "linked_issues": [], "body": "",
        })
    (root / ".sync").mkdir(parents=True, exist_ok=True)
    (root / ".sync/supplements.json").write_text(json.dumps({
        "day": "2026-12-18",
        "ops": {"status": "ok", "data": {}, "notes": [], "error": None},
    }), encoding="utf-8")
    cfg = Config(repo="octo/hello", data_dir=root / ".data", cache_dir=root / ".cache")

    class FakeGh:
        def __init__(self, fail=False):
            self.fail = fail
            self.gh = None
        def paginate(self, path, max_pages=2):
            if self.fail:
                raise RuntimeError("boom")
            assert path == "/repos/octo/hello/labels"
            return [
                {"name": "bug", "color": "d73a4a"},
                {"name": "unused-repo-label", "color": "0e8a16"},
                {"name": "priority:P0", "color": "b60205"},
            ]

    def make_sync(fail=False):
        return SimpleNamespace(
            repo="octo/hello",
            history=history,
            state={},
            settings={},
            cfg=cfg,
            now=now,
            meta={
                "description": "demo", "default_branch": "main", "language": "Python",
                "pushed_at": "2026-12-18T00:00:00Z", "stargazers_count": 1, "forks_count": 0,
                "license": {"spdx_id": "MIT"}, "html_url": "https://github.com/octo/hello",
                "created_at": "2026-01-01T00:00:00Z",
            },
            workflow_catalog={"fetched": True, "workflows": []},
            workflow_defs={},
            workflows_changed=False,
            progress=lambda: {"backfill": {"issues": {"complete": True}, "prs": {"complete": True}, "runs": {"complete": True}}},
            gh=FakeGh(fail=fail),
        )

    snap, sidecars = build_snapshot_bundle(make_sync(fail=False))
    snap_fallback, sidecars_fallback = build_snapshot_bundle(make_sync(fail=True))

    # Pre-upgrade Layout 2 snapshot missing label_catalog must rebuild once instead of hitting same-day cache,
    # while an upgraded snapshot with label_catalog still hits cache when history is unchanged.
    history.changed.clear()
    old_pre_upgrade = json.loads(json.dumps(snap))
    del old_pre_upgrade["sections"]["issues"]["data"]["label_catalog"]
    rebuilt_snap, rebuilt_sidecars = build_snapshot_bundle(make_sync(fail=False), old_snapshot=old_pre_upgrade)
    cached_snap, cached_sidecars = build_snapshot_bundle(make_sync(fail=False), old_snapshot=snap)

    # Manual priority override takes precedence over label-derived priority.
    store = BoardStore(cfg, persist=False)
    store.update_item("issue:7", {"priority": "P3"})
    manual_board = store.payload(snap)

    print(json.dumps({
        "parse_cases": parse_cases,
        "priority_cases": priority_cases,
        "slim_due": slim["target_completion_date"],
        "slim_state_reason": slim["state_reason"],
        "snap_issue": snap["sections"]["issues"]["data"]["items"][0],
        "label_catalog": snap["sections"]["issues"]["data"]["label_catalog"],
        "label_colors": snap["sections"]["issues"]["data"]["label_colors"],
        "recent_merged_len": len(snap["sections"]["prs"]["data"]["recent_merged"]),
        "recent_merged_total": snap["sections"]["prs"]["data"]["recent_merged_total"],
        "closed_recent_total": snap["sections"]["issues"]["data"]["closed_recent_total"],
        "board_items": sidecars["data/board.json"]["items"],
        "board_repo_labels": sidecars["data/board.json"]["facets"]["repo_labels"],
        "fallback_catalog": snap_fallback["sections"]["issues"]["data"]["label_catalog"],
        "fallback_repo_labels": sidecars_fallback["data/board.json"]["facets"]["repo_labels"],
        "manual_issue_priority": [i for i in manual_board["items"] if i["id"] == "issue:7"][0]["priority"],
        "rebuilt_pre_upgrade": rebuilt_sidecars is not None and isinstance(rebuilt_snap["sections"]["issues"]["data"].get("label_catalog"), list),
        "cached_after_upgrade": cached_sidecars is None and cached_snap is snap,
    }))
`;

  const out = runPython(script, {});
  assert.deepEqual(out.parse_cases, {
    en_zh: '2026-12-25',
    zh_only: '2027-01-05',
    en_only: '2026-12-31',
    invalid_cal: null,
    no_resp: null,
    empty: null,
  });
  assert.deepEqual(out.priority_cases, {
    direct: 'P2',
    highest: 'P0',
    legacy_major: 'P1',
    legacy_bug: 'P2',
    none: null,
  });
  assert.equal(out.slim_due, '2026-12-29');
  assert.equal(out.slim_state_reason, 'not_planned');
  assert.equal(out.rebuilt_pre_upgrade, true, 'pre-upgrade Layout 2 snapshot missing label_catalog must rebuild once');
  assert.equal(out.cached_after_upgrade, true, 'upgraded snapshot with label_catalog hits same-day cache when unchanged');
  // Historical issue kept target_completion_date while body was stripped from snapshot.json.
  assert.equal('body' in out.snap_issue, false);
  assert.equal(out.snap_issue.target_completion_date, '2026-12-24');
  assert.deepEqual(out.label_catalog, ['bug', 'priority:P0', 'priority:P1', 'unused-repo-label']);
  assert.equal(out.label_colors['unused-repo-label'], '0e8a16');
  assert.equal(out.recent_merged_len, 25);
  assert.equal(out.recent_merged_total, 25);
  assert.equal(out.closed_recent_total, 0);
  assert.deepEqual(out.board_repo_labels, ['bug', 'priority:P0', 'priority:P1', 'unused-repo-label']);
  const issueCard = out.board_items.find(i => i.id === 'issue:7');
  const prCard = out.board_items.find(i => i.id === 'pr:12');
  assert.equal(issueCard.target_completion_date, '2026-12-24');
  assert.equal(issueCard.priority, 'P1');
  assert.equal(prCard.target_completion_date, null);
  assert.equal(prCard.priority, 'P2');
  // Failed /labels fetch smoothly falls back to open issue labels.
  assert.deepEqual(out.fallback_catalog, ['bug', 'priority:P1']);
  assert.deepEqual(out.fallback_repo_labels, ['bug', 'priority:P1']);
  // Manual priority override wins over label-derived priority.
  assert.equal(out.manual_issue_priority, 'P3');
});

const BUILD_SCRIPT = `
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.history import History
from gsb.ci_catalog import build_ci_panorama_and_shards
from gsb.collectors import parse_ts

payload = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as tmp:
    history = History(Path(tmp))
    for run in payload["runs"]:
        history.put("runs", run)
    index = {}
    for _, row in history.rows("runs"):
        prev = index.get(row["id"])
        if not prev or row["attempt"] > prev["attempt"]:
            index[row["id"]] = row
    panorama, shards = build_ci_panorama_and_shards(
        repo="octo/hello", repo_url="https://github.com/octo/hello", line_key="main", line_ref="main",
        is_default_line=True, default_branch="main", history=history, line_index=index,
        workflow_catalog_doc=payload["workflow_catalog"], workflow_defs_doc=payload["workflow_defs"],
        required_checks=payload["required_checks"], now=parse_ts(payload["now"]),
        collected_since=payload["collected_since"], backfill_runs_complete=True, generated_at=payload["now"],
    )
    print(json.dumps({"panorama": panorama, "shards": shards}))
`;

function ciRun(id, wfId, event, branch, conclusion, createdAt, durSec, extra = {}) {
  const created = new Date(createdAt);
  const done = conclusion !== null;
  return {
    id,
    attempt: 1,
    workflow_id: wfId,
    name: `wf-${wfId}`,
    title: `run ${id}`,
    channel: 'ci',
    event,
    branch,
    sha: `${id}`.padEnd(40, 'f'),
    status: done ? 'completed' : 'queued',
    conclusion,
    created_at: createdAt,
    started_at: createdAt,
    updated_at: done ? new Date(created.getTime() + (durSec || 0) * 1000).toISOString().replace('.000Z', 'Z') : createdAt,
    duration_s: done ? durSec : null,
    url: `https://github.com/octo/hello/actions/runs/${id}`,
    pull_requests: [],
    jobs: [],
    jobs_status: 'available',
    ...extra,
  };
}

const daily = { cron: '0 18 * * *', cst_label: '每日 02:00', interval_hours: 24, max_gap_hours: 24 };
const at = (day, hour = 10, minute = 0) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;

test('ci_catalog health rules: problems with evidence, #236 created_at grace, #237 exact day counts, skip/cancel split, dispatch and cross-repo calls', () => {
  const wf = (id, name, file, extra = {}) => ({
    id, name, path: `.github/workflows/${file}`, state: 'active', created_at: '2025-01-01T00:00:00Z',
    html_url: `https://github.com/octo/hello/actions/workflows/${file}`, ...extra,
  });
  const workflows = [
    wf(100, 'Gate CI', 'gate.yml'),
    wf(200, 'Nightly', 'nightly.yml'),
    wf(300, 'Downstream', 'downstream.yml'),
    wf(400, 'New Cron', 'new-cron.yml', { created_at: '2026-12-21T05:00:00Z' }),
    wf(500, 'Old Cron', 'old-cron.yml'),
    wf(600, 'Half-year Report', 'half-year.yml'),
    wf(700, 'Flaky PR', 'flaky.yml'),
    wf(800, 'Stuck Job', 'stuck.yml'),
    wf(900, 'Busy', 'busy.yml'),
    wf(1000, 'Manual Tool', 'manual.yml'),
  ];
  const blobs = {
    gate: { name: 'Gate CI', triggers: [{ event: 'pull_request', branches: ['main'] }, { event: 'push', branches: ['main'] }], jobs: [{ id: 'gate-unit', name: 'gate-unit', needs: [] }] },
    nightly: { name: 'Nightly', triggers: [{ event: 'schedule', schedules: [daily] }], jobs: [{ id: 'kick', name: 'kick', needs: [] }], dispatches: [{ job_id: 'kick', target: 'downstream.yml', via: 'gh' }] },
    downstream: {
      name: 'Downstream', triggers: [{ event: 'workflow_dispatch' }],
      jobs: [{ id: 'build', name: 'build', needs: [], uses: 'org/shared/.github/workflows/build.yml@v1' }],
      remote_calls: [{ job_id: 'build', repo: 'org/shared', path: '.github/workflows/build.yml', ref: 'v1' }],
    },
    'new-cron': { name: 'New Cron', triggers: [{ event: 'schedule', schedules: [daily] }], jobs: [] },
    'old-cron': { name: 'Old Cron', triggers: [{ event: 'schedule', schedules: [daily] }], jobs: [] },
    'half-year': { name: 'Half-year Report', triggers: [{ event: 'schedule', schedules: [{ cron: '0 0 1 1,7 *', cst_label: '1/7 月 1 日 08:00', max_gap_hours: null }] }], jobs: [] },
    flaky: { name: 'Flaky PR', triggers: [{ event: 'pull_request', paths: ['src/**'] }], jobs: [] },
    stuck: { name: 'Stuck Job', triggers: [{ event: 'push', branches: ['main'] }], jobs: [] },
    busy: { name: 'Busy', triggers: [{ event: 'push' }], jobs: [] },
    manual: { name: 'Manual Tool', triggers: [{ event: 'workflow_dispatch' }], jobs: [{ id: 'linux', name: 'build', needs: [] }, { id: 'windows', name: 'build', needs: [] }] },
  };
  const files = Object.fromEntries(Object.keys(blobs).map((b) => [`.github/workflows/${b}.yml`, { path: `.github/workflows/${b}.yml`, sha: `sha-${b}` }]));

  const runs = [
    // Gate CI: two failures in a row on main, plus one cancelled and one skipped PR run (#238 split).
    ciRun(1001, 100, 'push', 'main', 'success', at(19), 300),
    ciRun(1002, 100, 'push', 'main', 'failure', at(20), 300),
    ciRun(1003, 100, 'push', 'main', 'failure', at(21, 8), 300),
    ciRun(1004, 100, 'pull_request', 'feat/a', 'cancelled', at(20, 3), 30),
    ciRun(1005, 100, 'pull_request', 'feat/b', 'skipped', at(20, 4), 0),
    // A run GitHub no longer has: never counted, never a streak (#235).
    ciRun(1006, 100, 'push', 'main', 'failure', at(21, 11), 300, { deleted: true }),
  ];
  // Nightly: daily scheduled runs, 600 s in the week before and 900 s in the last week -> slow.
  for (let d = 8; d <= 20; d++) runs.push(ciRun(2000 + d, 200, 'schedule', 'main', 'success', at(d, 18), d >= 15 ? 900 : 600));
  runs.push(ciRun(3001, 300, 'workflow_dispatch', 'main', 'success', at(20, 18, 5), 120));
  // Flaky PR: 3 failures on three PR branches, 2 successes, nothing on main -> low success, no streak.
  ['x', 'y', 'z'].forEach((b, i) => runs.push(ciRun(7001 + i, 700, 'pull_request', `feat/${b}`, 'failure', at(17 + i), 200)));
  runs.push(ciRun(7011, 700, 'pull_request', 'feat/x', 'success', at(20), 200));
  runs.push(ciRun(7012, 700, 'pull_request', 'feat/y', 'success', at(20, 12), 200));
  // Stuck Job: 300 s P90, one run queued for 36 h.
  runs.push(ciRun(8001, 800, 'push', 'main', 'success', at(18), 300));
  runs.push(ciRun(8002, 800, 'push', 'main', null, at(20, 0), null));
  // Busy: two early failures and 30 later successes on one day; the cell keeps 24 runs, the day counts 32.
  runs.push(ciRun(9001, 900, 'push', 'main', 'failure', '2026-12-19T01:00:00Z', 60));
  runs.push(ciRun(9002, 900, 'push', 'main', 'failure', '2026-12-19T01:05:00Z', 60));
  for (let i = 0; i < 30; i++) runs.push(ciRun(9100 + i, 900, 'push', 'main', 'success', `2026-12-19T02:${String(i).padStart(2, '0')}:00Z`, 60));

  const { panorama, shards } = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T12:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: ['gate-unit'],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows },
    workflow_defs: { schema: 1, default_branch: 'main', files, blobs: Object.fromEntries(Object.entries(blobs).map(([k, v]) => [`sha-${k}`, v])) },
    runs,
  });
  const byKey = Object.fromEntries(panorama.catalog.map((w) => [w.key, w]));
  const problemsOf = (key) => panorama.problems.filter((p) => p.workflow_key === key).map((p) => p.type);

  // Gate CI: deleted run ignored, cancelled and skipped counted apart and outside the success rate.
  const gate = byKey['100'];
  assert.equal(gate.stats_30d.total, 5);
  assert.equal(gate.stats_7d.cancelled, 1);
  assert.equal(gate.stats_7d.skipped, 1);
  assert.equal(gate.stats_7d.success_rate, 33.3);
  assert.equal(gate.default_branch_streak.failure_streak, 2);
  // 2026-12-20 in Asia/Shanghai: zero counts and missing durations are left out.
  assert.deepEqual(gate.daily_30d[28], { total: 3, failure: 1, cancelled: 1, skipped: 1, duration_s: 330 });
  assert.equal(gate.tier, 'gate');
  assert.equal(gate.scenario, 'pr_all');
  const streak = panorama.problems.find((p) => p.workflow_key === '100' && p.type === 'failure_streak');
  assert.equal(streak.severity, 'critical');
  assert.equal(streak.evidence.streak, 2);
  assert.match(streak.text, /main 上连续失败 2 次/);
  assert.equal(panorama.problems[0], streak, 'gate problems come first');

  // Nightly: P50 900 s vs 600 s with 7 samples each -> slow, as a warning on a scheduled CI.
  assert.deepEqual(problemsOf('200'), ['slow']);
  const slow = panorama.problems.find((p) => p.workflow_key === '200');
  assert.equal(slow.severity, 'warn');
  assert.equal(slow.evidence.slower_pct, 50);
  assert.equal(slow.context, '每日 02:00');

  // Downstream: dispatched by the scheduled Nightly -> schedule scenario, core-regression tier, readable trigger.
  const down = byKey['300'];
  assert.deepEqual(down.dispatched_by.map((d) => d.key), ['200']);
  assert.deepEqual(byKey['200'].dispatches.map((d) => d.key), ['300']);
  assert.equal(down.scenario, 'schedule');
  assert.equal(down.tier, 'scheduled');
  assert.equal(down.trigger_text.main[0], '由 Nightly 每日 02:00 派发');
  assert.deepEqual(down.trigger_text.extra, ['可手动']);
  assert.equal(down.job_summary, '调用 org/shared 的 build.yml');
  assert.equal(shards['data/ci/wf-300.json'].workflow.scenario, 'schedule');
  // Manual-only: the manual trigger is the main condition; jobs sharing a display name are listed once.
  assert.deepEqual(byKey['1000'].trigger_text.main, ['手动触发']);
  assert.deepEqual(byKey['1000'].trigger_text.extra, []);
  assert.equal(byKey['1000'].job_summary, 'build 等 2 个 Job');

  // #236: a daily cron created 7 h ago is not overdue; the same cron that existed all along is.
  assert.equal(byKey['400'].schedule_status.overdue, false);
  assert.equal(byKey['500'].schedule_status.overdue, true);
  assert.deepEqual(problemsOf('400'), []);
  assert.deepEqual(problemsOf('500'), ['schedule_missed']);
  // Crons limited to some months have no fixed gap and are never judged overdue.
  assert.equal(byKey['600'].schedule_status.expected_max_gap_hours, null);
  assert.equal(byKey['600'].schedule_status.overdue, false);
  assert.equal(byKey['600'].scenario, 'idle');

  // Flaky PR: 40% over the week with failures on three branches -> low success, path-limited PR scenario.
  assert.deepEqual(problemsOf('700'), ['low_success']);
  assert.match(panorama.problems.find((p) => p.workflow_key === '700').text, /失败分散在 3 个分支/);
  assert.equal(byKey['700'].scenario, 'pr_path');

  // Stuck Job: queued 36 h, beyond max(6 h, 3 x P90).
  const stuck = panorama.problems.find((p) => p.workflow_key === '800');
  assert.equal(stuck.type, 'stuck');
  assert.equal(stuck.evidence.runs, 1);
  assert.equal(stuck.evidence.threshold_hours, 6);
  assert.equal(byKey['800'].health, 'warn');

  // #237: the trimmed cell is not biased toward failures; the day aggregate counts every run.
  const busy = byKey['900'];
  const col = 27; // 2026-12-19 in Asia/Shanghai
  assert.equal(busy.calendar_30d[col].length, 24);
  assert.equal(busy.calendar_overflow[String(col)], 8);
  assert.ok(busy.calendar_30d[col].every((c) => c.conclusion === 'success'));
  assert.equal(busy.daily_30d[col].total, 32);
  assert.equal(busy.daily_30d[col].failure, 2);
  assert.equal(busy.daily_30d[col].success, 30);
  assert.deepEqual(problemsOf('900'), []);

  // Overview: plain sums over active CI, problem counts by severity, history completeness per window.
  const { overview } = panorama;
  assert.equal(overview.active_workflows, 10);
  assert.deepEqual(overview.problems, { critical: 1, warn: 4, info: 0, total: 5 });
  assert.equal(overview.windows['7d'].current.cancelled, 1);
  assert.equal(overview.windows['7d'].current.skipped, 1);
  assert.equal(overview.windows['7d'].current.waiting, 1);
  assert.equal(overview.windows['7d'].current.complete, true);
  assert.equal(overview.windows['7d'].previous.total, 6);
  assert.equal(overview.windows['30d'].current.complete, true);
  assert.equal(overview.windows['30d'].previous.complete, false);
  assert.match(overview.windows['7d'].summary_text, /10 个启用中的 CI 近 7 天共运行 \d+ 次/);
  assert.equal(panorama.summary.problem_count, 5);
});

test('ci_catalog groups a CI without YAML by the events it ran for, unless it only ran on other branches', () => {
  const wf = (id, name, file) => ({ id, name, path: `.github/workflows/${file}`, state: 'active', created_at: '2025-01-01T00:00:00Z',
    html_url: `https://github.com/octo/hello/actions/workflows/${file}` });
  // No YAML was read at all: Nightly runs on main, Preview only on the branch of an unmerged PR.
  const { panorama } = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T12:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: [],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows: [wf(10, 'Nightly', 'nightly.yml'), wf(20, 'Preview', 'preview.yml')] },
    workflow_defs: { schema: 1, default_branch: 'main', files: {}, blobs: {} },
    runs: [
      ciRun(11, 10, 'schedule', 'main', 'success', at(19, 18), 600),
      ciRun(12, 10, 'workflow_dispatch', 'main', 'success', at(20, 18), 600),
      ciRun(21, 20, 'pull_request', 'feat/new-ci', 'success', at(20), 60),
    ],
  });
  const byKey = Object.fromEntries(panorama.catalog.map((w) => [w.key, w]));
  assert.equal(byKey['10'].scenario, 'schedule');
  assert.match(byKey['10'].trigger_text.main[0], /^没有读到 main 上的 YAML，按运行记录归类/);
  assert.equal(byKey['20'].scenario, 'branch_only');
  assert.match(byKey['20'].trigger_text.main[0], /^main 上没有此 YAML，只在分支上运行过/);
});

test('ci_catalog PR wait counts the first wave of runs per head commit and skips unfinished heads', () => {
  const out = runPython(`
from gsb.ci_catalog import _pr_wait
from gsb.collectors import parse_ts
p = json.load(sys.stdin)
print(json.dumps(_pr_wait(p["runs"], parse_ts(p["since"]), parse_ts(p["until"]))))
`, {
    since: '2026-12-14T16:00:00Z',
    until: '2026-12-21T16:00:00Z',
    runs: [
      // Head A: two runs of the push wave end 900 s after the first started; a label run 3 h later is ignored.
      ciRun(1, 1, 'pull_request', 'feat/a', 'success', at(20, 10), 600, { sha: 'a'.repeat(40) }),
      ciRun(2, 2, 'pull_request', 'feat/a', 'failure', at(20, 10, 1), 840, { sha: 'a'.repeat(40) }),
      ciRun(3, 3, 'pull_request', 'feat/a', 'success', at(20, 13), 5000, { sha: 'a'.repeat(40) }),
      ciRun(4, 4, 'pull_request', 'feat/a', 'skipped', at(20, 10, 2), 9999, { sha: 'a'.repeat(40) }),
      // Head B: 300 s.
      ciRun(5, 1, 'pull_request', 'feat/b', 'success', at(19, 10), 300, { sha: 'b'.repeat(40) }),
      // Head C: still running, not counted yet. Head D: before the window. Push runs never count.
      ciRun(6, 1, 'pull_request', 'feat/c', null, at(21, 10), null, { sha: 'c'.repeat(40) }),
      ciRun(7, 1, 'pull_request', 'feat/d', 'success', at(10, 10), 100, { sha: 'd'.repeat(40) }),
      ciRun(8, 1, 'push', 'main', 'success', at(20, 10), 7000, { sha: 'e'.repeat(40) }),
    ],
  });
  assert.deepEqual(out, { pr_wait_p50_s: 600, pr_wait_p90_s: 840, pr_wait_samples: 2 });
});

test('run_details retains job timestamps, normalized labels & redacted runner_assigned while stripping runner_name/runner_id, and sync backfills DETAILS_VERSION=7 smoothly', () => {
  const out = runPython(`
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.config import Config
from gsb.project import run_details, normalize_runner_labels
from gsb.sync import Sync, DETAILS_VERSION, DETAILS_BACKFILL_LIMIT

class FakeGH:
    token = "fake"
    def __init__(self, jobs_by_run):
        self.jobs_by_run = jobs_by_run
        self.calls = []
    def get(self, path, params=None):
        self.calls.append(path)
        if path.endswith("/jobs"):
            run_id = int(path.split("/runs/")[1].split("/")[0])
            return {"jobs": self.jobs_by_run.get(run_id, [])}
        raise AssertionError(f"unexpected GET {path}")
    def paginate(self, path, params=None, *, key=None, max_pages=None):
        data = self.get(path, params)
        return data[key] if key else data

sensitive_jobs = [
    {
        "name": "e2e-shard-1",
        "status": "completed",
        "conclusion": "success",
        "html_url": "https://github.com/octo/hello/actions/runs/5001/job/1",
        "created_at": "2026-12-20T07:00:00Z",
        "started_at": "2026-12-20T07:03:00Z",
        "completed_at": "2026-12-20T07:10:00Z",
        "labels": ["ARM64", "Self-Hosted", "Linux", "arm64", "  "],
        "runner_name": "internal-prod-host-10-9-8-7",
        "runner_id": 998877,
        "runner_group_name": "corp-private-runners",
        "runner_group_id": 42,
        "steps": [{"name": "Run e2e", "conclusion": "success"}],
    },
    {
        "name": "queued-cancelled-shard",
        "status": "completed",
        "conclusion": "cancelled",
        "html_url": "https://github.com/octo/hello/actions/runs/5001/job/2",
        "created_at": "2026-12-20T08:16:31Z",
        "started_at": "2026-12-20T08:16:31Z",
        "completed_at": "2026-12-20T09:21:46Z",
        "labels": ["self-hosted", "arm64"],
        "runner_name": "",
        "runner_id": 0,
        "steps": [],
    },
]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    cfg = Config(repo="octo/hello", data_dir=root / ".data", cache_dir=root / ".cache")
    gh = FakeGH({5001: sensitive_jobs, 5002: sensitive_jobs})
    run = {"id": 5001, "attempt": 1}
    run_details(gh, cfg, run)

    now = datetime(2026, 12, 21, 12, 0, 0, tzinfo=timezone.utc)
    sync = Sync(gh, root, "octo/hello", now=now)
    # Seed 1 recent legacy completed run (metrics_version=5), 1 old run (>31d), 1 deleted run, and 1 already upgraded run.
    sync.history.put("runs", {
        "id": 5002, "attempt": 1, "workflow_id": 10, "name": "CI", "title": "CI #5002", "channel": "ci",
        "event": "push", "branch": "main", "sha": "a" * 40, "status": "completed", "conclusion": "success",
        "created_at": "2026-12-20T10:00:00Z", "started_at": "2026-12-20T10:00:00Z", "updated_at": "2026-12-20T10:05:00Z",
        "duration_s": 300, "url": "https://github.com/octo/hello/actions/runs/5002", "pull_requests": [],
        "jobs": [{"name": "old", "status": "completed", "conclusion": "success", "duration_s": 200}],
        "jobs_status": "available", "metrics_version": 5,
    })
    sync.history.put("runs", {
        "id": 5003, "attempt": 1, "workflow_id": 10, "name": "CI", "title": "CI #5003", "channel": "ci",
        "event": "push", "branch": "main", "sha": "b" * 40, "status": "completed", "conclusion": "success",
        "created_at": "2026-10-01T10:00:00Z", "started_at": "2026-10-01T10:00:00Z", "updated_at": "2026-10-01T10:05:00Z",
        "duration_s": 300, "url": "https://github.com/octo/hello/actions/runs/5003", "pull_requests": [],
        "jobs": [], "jobs_status": "available", "metrics_version": 5,
    })
    sync.history.put("runs", {
        "id": 5004, "attempt": 1, "workflow_id": 10, "name": "CI", "title": "CI #5004", "channel": "ci",
        "event": "push", "branch": "main", "sha": "c" * 40, "status": "completed", "conclusion": "success",
        "created_at": "2026-12-20T11:00:00Z", "started_at": "2026-12-20T11:00:00Z", "updated_at": "2026-12-20T11:05:00Z",
        "duration_s": 300, "url": "https://github.com/octo/hello/actions/runs/5004", "pull_requests": [],
        "jobs": [], "jobs_status": "available", "metrics_version": 5, "deleted": True,
    })
    sync.history.put("runs", {
        "id": 5005, "attempt": 1, "workflow_id": 10, "name": "CI", "title": "CI #5005", "channel": "ci",
        "event": "push", "branch": "main", "sha": "d" * 40, "status": "completed", "conclusion": "success",
        "created_at": "2026-12-20T11:30:00Z", "started_at": "2026-12-20T11:30:00Z", "updated_at": "2026-12-20T11:35:00Z",
        "duration_s": 300, "url": "https://github.com/octo/hello/actions/runs/5005", "pull_requests": [],
        "jobs": [], "jobs_status": "available", "metrics_version": DETAILS_VERSION,
    })
    sync.queue_details_backfill()
    queued_keys = sorted(sync.state["pending"].keys())
    sync.pending(count=10)
    refreshed = sync.history.get("runs", "5002-1")

    # Active run transitioning queued -> in_progress accelerates pending due immediately.
    sync.save_run({
        "id": 6001, "name": "CI", "workflow_id": 10, "event": "pull_request", "status": "queued", "conclusion": None,
        "head_branch": "feat/x", "head_sha": "e" * 40, "run_attempt": 1, "created_at": "2026-12-21T11:55:00Z",
        "run_started_at": None, "updated_at": "2026-12-21T11:55:00Z", "html_url": "https://github.com/octo/hello/actions/runs/6001",
        "pull_requests": [],
    })
    sync.state["pending"]["run:6001-1"]["due"] = "2026-12-21T12:10:00Z"
    sync.save_run({
        "id": 6001, "name": "CI", "workflow_id": 10, "event": "pull_request", "status": "in_progress", "conclusion": None,
        "head_branch": "feat/x", "head_sha": "e" * 40, "run_attempt": 1, "created_at": "2026-12-21T11:55:00Z",
        "run_started_at": "2026-12-21T11:58:00Z", "updated_at": "2026-12-21T11:59:00Z", "html_url": "https://github.com/octo/hello/actions/runs/6001",
        "pull_requests": [],
    })
    accelerated_due = sync.state["pending"]["run:6001-1"]["due"]

    print(json.dumps({
        "details_version": DETAILS_VERSION,
        "backfill_limit": DETAILS_BACKFILL_LIMIT,
        "norm_labels": normalize_runner_labels(["ARM64", "Self-Hosted", "Linux"]),
        "run_jobs": run["jobs"],
        "queued_keys": queued_keys,
        "refreshed": refreshed,
        "accelerated_due": accelerated_due,
    }))
`, {});

  assert.equal(out.details_version, 7);
  assert.ok(out.backfill_limit > 0 && out.backfill_limit <= 50);
  assert.deepEqual(out.norm_labels, ['self-hosted', 'arm64', 'linux']);
  assert.equal(out.run_jobs[0].created_at, '2026-12-20T07:00:00Z');
  assert.equal(out.run_jobs[0].started_at, '2026-12-20T07:03:00Z');
  assert.equal(out.run_jobs[0].completed_at, '2026-12-20T07:10:00Z');
  assert.deepEqual(out.run_jobs[0].labels, ['self-hosted', 'arm64', 'linux']);
  assert.equal(out.run_jobs[0].runner_assigned, true);
  assert.equal(out.run_jobs[0].duration_s, 420);
  assert.equal(out.run_jobs[1].runner_assigned, false, 'cancelled-while-queued job must record runner_assigned=false');
  assert.equal(out.run_jobs[1].duration_s, null, 'cancelled-while-queued job must not record fake running duration');
  const serialized = JSON.stringify(out);
  for (const forbidden of ['runner_name', 'runner_id', 'runner_group_name', 'runner_group_id', 'internal-prod-host-10-9-8-7', 'corp-private-runners', '998877']) {
    assert.ok(!serialized.includes(forbidden), `must never store or expose ${forbidden}`);
  }
  assert.deepEqual(out.queued_keys, ['run:5002-1'], 'only recent non-deleted legacy completed run enters backfill queue');
  assert.equal(out.refreshed.metrics_version, 7);
  assert.equal(out.refreshed.jobs[0].created_at, '2026-12-20T07:00:00Z');
  assert.equal(out.accelerated_due, '2026-12-21T12:00:00Z');
});

test('ci_capacity sweep-line computes exact peaks, active-weighted P95, 7x24 heatmap, pool caps, logical wait separation, queue_degraded problems, and workflow shard details', () => {
  const wf = (id, name, file) => ({
    id, name, path: `.github/workflows/${file}`, state: 'active', created_at: '2025-01-01T00:00:00Z',
    html_url: `https://github.com/octo/hello/actions/workflows/${file}`,
  });

  // 1. Direct sweep_line unit assertions: half-open boundary [0,10)+[10,20) -> peak 1; multi-bucket span; overlap -> peak 2.
  const sweepOut = runPython(`
from gsb.ci_capacity import sweep_line, _summarize_heatmap_peaks
p1, p95_1, b1 = sweep_line([(0, 3600), (3600, 7200)], 0, 7200, 3600, 2)
p2, p95_2, b2 = sweep_line([(0, 10800), (3600, 4200)], 0, 10800, 3600, 3)
hm = [[None] * 24 for _ in range(7)]
for wd in range(6):
    hm[wd][2] = [360, 6, 4, 10]   # hot daily 02-03
    hm[wd][10] = [130, 2, 2, 5]   # mild daily 10-11
    hm[wd][15] = [540, 12, 8, 20] # hottest daily 15-16
    hm[wd][16] = [480, 10, 8, 18] # hottest daily 16-17
peak_str = _summarize_heatmap_peaks(hm)
print(json.dumps({"adj": [p1, p95_1, b1], "span": [p2, p95_2, b2], "peak_str": peak_str}))
`, {});
  assert.deepEqual(sweepOut.adj, [1, 1, [1, 1]]);
  assert.deepEqual(sweepOut.span, [2, 2, [1, 2, 1]]);
  assert.equal(sweepOut.peak_str, '每日 15–17 时、02–03 时');

  // 2. Full panorama + shard capacity scenario:
  // now = 2026-12-21T10:00:00Z (18:00 Asia/Shanghai Monday).
  const runs = [];
  const makeJob = (name, created, started, completed, labels, extra = {}) => ({
    name,
    status: completed ? 'completed' : (started ? 'in_progress' : 'queued'),
    conclusion: completed ? 'success' : null,
    url: `https://github.com/octo/hello/actions/jobs/${name}`,
    created_at: created,
    started_at: started,
    completed_at: completed,
    labels,
    duration_s: started && completed ? Math.max(0, Math.round((Date.parse(completed) - Date.parse(started)) / 1000)) : null,
    failed_steps: [],
    ...extra,
  });

  // Previous 7d (Dec 08-14): 6 fast-queue runs on self-hosted, arm64 (queue = 80s).
  for (let i = 0; i < 6; i += 1) {
    const day = 9 + i;
    const c = `2026-12-${String(day).padStart(2, '0')}T07:00:00Z`;
    const s = `2026-12-${String(day).padStart(2, '0')}T07:01:20Z`; // 80s queue
    const e = `2026-12-${String(day).padStart(2, '0')}T07:06:20Z`; // 300s exec
    runs.push(ciRun(100 + i, 10, 'pull_request', 'feat/old', 'success', c, 380, {
      started_at: s, updated_at: e,
      jobs: [makeJob('e2e-shard', c, s, e, ['self-hosted', 'arm64'])],
    }));
  }

  // Current 7d (Dec 15-21): 6 slow-queue runs on self-hosted, arm64 at 15:00 Asia/Shanghai (07:00 UTC) -> queue = 360s (+350% -> triggers queue_degraded!).
  // Add 2 overlapping jobs in one run to verify peak concurrency >= 2 and peak queued >= 2.
  for (let i = 0; i < 6; i += 1) {
    const day = 15 + i;
    const c = `2026-12-${String(day).padStart(2, '0')}T07:00:00Z`; // 15:00 Asia/Shanghai
    const s = `2026-12-${String(day).padStart(2, '0')}T07:06:00Z`; // 360s queue
    const e = `2026-12-${String(day).padStart(2, '0')}T07:16:00Z`; // 600s exec
    runs.push(ciRun(200 + i, 10, 'pull_request', 'feat/new', 'success', c, 960, {
      started_at: s, updated_at: e,
      jobs: [
        makeJob('e2e-shard', c, s, e, ['self-hosted', 'arm64']),
        makeJob('unit-shard', c, s, e, ['self-hosted', 'arm64']),
        // Skipped job must be excluded from queue/concurrency stats!
        makeJob('optional-skip', c, null, null, ['self-hosted', 'arm64'], { status: 'completed', conclusion: 'skipped' }),
      ],
    }));
  }

  // Clock skew job (started_at < created_at -> queue_s clamped to 0, no crash) on ubuntu-latest.
  runs.push(ciRun(301, 10, 'push', 'main', 'success', '2026-12-20T09:00:05Z', 60, {
    started_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:01:00Z',
    jobs: [makeJob('lint', '2026-12-20T09:00:05Z', '2026-12-20T09:00:00Z', '2026-12-20T09:01:00Z', ['ubuntu-latest'])],
  }));

  // Logical waits: 1 concurrency cancelled run (superseded by run 205 on feat/new at 07:00),
  // 1 lone manual cancelled run (must NOT count as concurrency preemption), 1 pending run, 1 waiting (approval) run.
  runs.push(ciRun(401, 10, 'pull_request', 'feat/new', 'cancelled', '2026-12-20T06:55:00Z', 0, {
    jobs: [makeJob('e2e-shard', '2026-12-20T06:55:00Z', '2026-12-20T06:55:00Z', '2026-12-20T06:55:00Z', ['self-hosted', 'arm64'], { status: 'completed', conclusion: 'cancelled', runner_assigned: false, duration_s: null })],
  }));
  runs.push(ciRun(404, 10, 'pull_request', 'feat/manual-cancel', 'cancelled', '2026-12-20T12:00:00Z', 0, {
    jobs: [makeJob('e2e-shard', '2026-12-20T12:00:00Z', '2026-12-20T12:00:00Z', '2026-12-20T12:00:00Z', ['self-hosted', 'arm64'], { status: 'completed', conclusion: 'cancelled', runner_assigned: false, duration_s: null })],
  }));
  runs.push(ciRun(402, 10, 'pull_request', 'feat/wait', null, '2026-12-21T09:50:00Z', null, {
    status: 'pending', jobs: [],
  }));
  runs.push(ciRun(403, 20, 'workflow_dispatch', 'main', null, '2026-12-21T09:45:00Z', null, {
    status: 'waiting', jobs: [],
  }));

  // Live active run at now = 2026-12-21T10:00:00Z: 1 running job + 1 queued job (real GitHub API sets started_at == created_at while queued).
  runs.push(ciRun(501, 10, 'pull_request', 'feat/live', null, '2026-12-21T09:55:00Z', null, {
    status: 'in_progress',
    started_at: '2026-12-21T09:56:00Z',
    jobs: [
      makeJob('live-runner', '2026-12-21T09:55:00Z', '2026-12-21T09:56:00Z', null, ['self-hosted', 'arm64'], { runner_assigned: true }),
      makeJob('live-queued', '2026-12-21T09:56:00Z', '2026-12-21T09:56:00Z', null, ['self-hosted', 'arm64'], { status: 'queued', conclusion: null, runner_assigned: false, duration_s: null }),
    ],
  }));

  // Add 9 extra tiny runner pools to verify MAX_RUNNER_POOLS=8 caps long-tail pools into __other__.
  for (let p = 0; p < 9; p += 1) {
    const c = `2026-12-19T03:0${p}:00Z`;
    const s = `2026-12-19T03:0${p}:10Z`;
    const e = `2026-12-19T03:0${p}:40Z`;
    runs.push(ciRun(600 + p, 20, 'workflow_dispatch', 'main', 'success', c, 40, {
      started_at: s, updated_at: e,
      jobs: [makeJob(`extra-${p}`, c, s, e, [`custom-pool-${p}`])],
    }));
  }

  const { panorama, shards } = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T10:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: ['e2e-shard'],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows: [wf(10, 'CI', 'ci.yml'), wf(20, 'Deploy', 'deploy.yml')] },
    workflow_defs: {
      schema: 1,
      default_branch: 'main',
      files: { '.github/workflows/ci.yml': { path: '.github/workflows/ci.yml', sha: 's1' } },
      blobs: {
        s1: {
          name: 'CI',
          triggers: [{ event: 'pull_request' }],
          concurrency: { group: 'ci-${{ github.ref }}', cancel_in_progress: true },
          jobs: [{ id: 'e2e-shard', name: 'e2e-shard', runs_on: 'self-hosted, arm64' }],
        },
      },
    },
    runs,
  });

  const cap = panorama.capacity;
  assert.equal(cap.has_job_timestamps, true);
  assert.equal(cap.pools.length, 8, 'long-tail pools capped at 8 (7 primary + __other__)');
  const otherPool = cap.pools.find((p) => p.key === '__other__');
  assert.ok(otherPool && otherPool.is_other && otherPool.merged_pool_count === 4);

  // Live snapshot load includes active running and queued jobs.
  const s7 = cap.windows['7d'].all.summary;
  assert.equal(s7.current_running, 1);
  assert.equal(s7.current_queued, 1);
  assert.equal(s7.current_max_wait_s, 240);
  assert.equal(cap.queued_now_total, 1);
  assert.equal(cap.queued_now[0].job_name, 'live-queued');
  assert.equal(cap.queued_now[0].pool, 'self-hosted, arm64');

  // Logical waits separated cleanly from runner queuing.
  assert.equal(s7.concurrency_cancelled, 1);
  assert.equal(s7.concurrency_pending, 1);
  assert.equal(s7.approval_waiting, 1);
  assert.equal(s7.logical_wait_total, 3);

  // Arm64 pool stats & 7x24 heatmap check (07:00 UTC == 15:00 Asia/Shanghai).
  const arm7 = cap.windows['7d'].by_pool['self-hosted, arm64'];
  assert.equal(arm7.summary.peak_concurrency, 2);
  assert.equal(arm7.summary.peak_queued, 2);
  assert.equal(arm7.summary.queue_p90_s, 360);
  assert.equal(arm7.summary.prev_queue_p90_s, 80);
  // Check hour 15 in Asia/Shanghai has P90 == 360 on workdays (Dec 15 Tue .. Dec 18 Fri -> wd 1..4).
  assert.equal(arm7.heatmap[1][15][0], 360);
  assert.match(arm7.peak_summary, /15–16 时/);

  // queue_degraded problem emitted for degraded self-hosted, arm64 pool (and NOT for 0s ubuntu-latest).
  const qProb = panorama.problems.find((p) => p.type === 'queue_degraded' && p.runner_pool === 'self-hosted, arm64');
  assert.ok(qProb, 'expected queue_degraded problem for self-hosted, arm64');
  assert.equal(qProb.tier, 'capacity');
  assert.equal(qProb.evidence.queue_p90_7d_s, 360);
  assert.equal(qProb.evidence.queue_p90_prev_7d_s, 80);
  assert.equal(qProb.evidence.increase_pct, 350);
  assert.ok(!panorama.problems.some((p) => p.runner_pool === 'ubuntu-latest'));

  // Per-workflow shard wf-10.json carries workflow peak_concurrency & job-level queue breakdown.
  const ciShard = shards['data/ci/wf-10.json'];
  assert.equal(ciShard.peak_concurrency, 2);
  assert.ok(ciShard.job_queue_p50_s > 0 && ciShard.job_queue_p90_s === 360);
  const e2eJob = ciShard.job_health.find((j) => j.name === 'e2e-shard');
  assert.equal(e2eJob.runner_pool, 'self-hosted, arm64');
  assert.equal(e2eJob.queue_p90_s, 360);
  assert.ok(e2eJob.queue_share_pct > 25 && e2eJob.queue_share_pct < 50);
  const lintJob = ciShard.job_health.find((j) => j.name === 'lint');
  assert.equal(lintJob.runner_pool, 'ubuntu-latest');
  assert.equal(lintJob.queue_p50_s, 0, 'clock-skewed job clamps queue_s to 0');

  // 3. Legacy snapshot without any job timestamps degrades cleanly to backfilling state with zero false alerts.
  const legacyRes = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T10:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: [],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows: [wf(10, 'CI', 'ci.yml')] },
    workflow_defs: { schema: 1, default_branch: 'main', files: {}, blobs: {} },
    runs: [
      ciRun(901, 10, 'push', 'main', 'success', '2026-12-20T10:00:00Z', 120, {
        jobs: [{ name: 'unit', status: 'completed', conclusion: 'success', duration_s: 110, failed_steps: [] }],
      }),
    ],
  });
  assert.equal(legacyRes.panorama.capacity.has_job_timestamps, false);
  assert.equal(legacyRes.panorama.capacity.backfilling_runs_7d, 1);
  assert.equal(legacyRes.panorama.capacity.backfilling_runs_30d, 1);
  assert.ok(!legacyRes.panorama.problems.some((p) => p.type === 'queue_degraded'));
});

test('ci_capacity handles real GitHub API job timestamp shapes: queued with started_at==created_at, cancelled while queued, and rerun carried-over jobs', () => {
  const wf = (id, name, file) => ({
    id, name, path: `.github/workflows/${file}`, state: 'active', created_at: '2025-01-01T00:00:00Z',
    html_url: `https://github.com/octo/hello/actions/workflows/${file}`,
  });

  // Scenario A: 12 live queued jobs waiting 30 minutes with real GitHub API shape started_at == created_at.
  const queuedJobs = Array.from({ length: 12 }, (_, idx) => ({
    name: `shard-${idx + 1}`,
    status: 'queued',
    conclusion: null,
    url: `https://github.com/octo/hello/actions/runs/7001/job/${idx + 1}`,
    created_at: '2026-12-21T09:30:00Z',
    started_at: '2026-12-21T09:30:00Z',
    completed_at: null,
    labels: ['self-hosted', 'arm64'],
    runner_assigned: false,
    duration_s: null,
    failed_steps: [],
  }));
  const resA = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T10:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: [],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows: [wf(10, 'CI', 'ci.yml')] },
    workflow_defs: { schema: 1, default_branch: 'main', files: {}, blobs: {} },
    runs: [
      ciRun(7001, 10, 'pull_request', 'feat/backlog', null, '2026-12-21T09:30:00Z', null, {
        status: 'queued',
        started_at: '2026-12-21T09:30:00Z',
        jobs: queuedJobs,
      }),
    ],
  });
  const sA = resA.panorama.capacity.windows['7d'].all.summary;
  assert.equal(sA.current_queued, 12);
  assert.equal(sA.current_running, 0);
  assert.equal(sA.current_max_wait_s, 1800);
  assert.equal(sA.queue_p90_s, 1800);
  assert.equal(sA.peak_queued, 12);
  assert.equal(sA.peak_concurrency, 0);
  assert.equal(sA.runner_hours, 0);
  assert.equal(resA.panorama.capacity.queued_now_total, 12);
  assert.equal(resA.panorama.problems.filter((p) => p.type === 'queue_degraded').length, 1, 'backlog alert Rule B must trigger');
  const shardQueuedJob = resA.shards['data/ci/wf-10.json'].runs[0].jobs[0];
  assert.equal(shardQueuedJob.queue_s, undefined, 'queued job in shard must not emit fake 0s queue_s');

  // Scenario B: 6 shards cancelled after 65m15s while still queued (real run 52479983172 shape via run_details()).
  const cancelledRes = runPython(`
from datetime import datetime, timezone
from pathlib import Path
import tempfile
from gsb.config import Config
from gsb.history import History
from gsb.project import run_details
from gsb.ci_catalog import build_ci_panorama_and_shards

class FakeGH:
    token = "fake"
    def paginate(self, path, params=None, *, key=None, max_pages=None):
        return [
            {
                "name": f"e2e-shard-{i}",
                "status": "completed",
                "conclusion": "cancelled",
                "html_url": f"https://github.com/octo/hello/actions/runs/8001/job/{i}",
                "created_at": "2026-12-20T08:16:31Z",
                "started_at": "2026-12-20T08:16:31Z",
                "completed_at": "2026-12-20T09:21:46Z",
                "labels": ["self-hosted", "arm64"],
                "runner_id": 0,
                "runner_name": "",
                "steps": [],
            }
            for i in range(1, 7)
        ]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    cfg = Config(repo="octo/hello", data_dir=root / ".data", cache_dir=root / ".cache")
    run = {
        "id": 8001, "attempt": 1, "workflow_id": 10, "name": "CI", "title": "CI #8001", "channel": "ci",
        "event": "pull_request", "branch": "feat/stalled", "sha": "a" * 40, "status": "completed", "conclusion": "cancelled",
        "created_at": "2026-12-20T08:16:31Z", "started_at": "2026-12-20T08:16:31Z", "updated_at": "2026-12-20T09:21:46Z",
        "duration_s": 3915, "url": "https://github.com/octo/hello/actions/runs/8001", "pull_requests": [],
    }
    run_details(FakeGH(), cfg, run)
    hist = History(root / ".hist")
    hist.put("runs", run)
    panorama, shards = build_ci_panorama_and_shards(
        repo="octo/hello", repo_url="https://github.com/octo/hello", line_key="main", line_ref="main",
        is_default_line=True, default_branch="main", history=hist, line_index={8001: run},
        workflow_catalog_doc={"schema": 1, "repository": "octo/hello", "fetched": True, "workflows": [{"id": 10, "name": "CI", "path": ".github/workflows/ci.yml", "state": "active", "created_at": "2025-01-01T00:00:00Z", "html_url": "https://github.com/octo/hello/actions/workflows/ci.yml"}]},
        workflow_defs_doc={"schema": 1, "default_branch": "main", "files": {}, "blobs": {}},
        required_checks=[], now=datetime(2026, 12, 21, 10, 0, 0, tzinfo=timezone.utc),
        collected_since="2026-11-01T00:00:00Z", backfill_runs_complete=True, generated_at="2026-12-21T10:00:00Z",
    )
    print(json.dumps({
        "stored_job": run["jobs"][0],
        "s7": panorama["capacity"]["windows"]["7d"]["all"]["summary"],
        "shard_peak_c": shards["data/ci/wf-10.json"]["peak_concurrency"],
        "shard_q90": shards["data/ci/wf-10.json"]["job_queue_p90_s"],
        "shard_job_q": shards["data/ci/wf-10.json"]["runs"][0]["jobs"][0].get("queue_s"),
    }))
`, {});
  assert.equal(cancelledRes.stored_job.runner_assigned, false);
  assert.equal(cancelledRes.stored_job.duration_s, null);
  assert.equal(cancelledRes.s7.peak_concurrency, 0, 'cancelled-while-queued jobs must not inflate peak concurrency');
  assert.equal(cancelledRes.s7.runner_hours, 0, 'cancelled-while-queued jobs must not inflate runner hours');
  assert.equal(cancelledRes.s7.peak_queued, 6, 'all 6 queued shards must count in backlog depth');
  assert.equal(cancelledRes.s7.queue_p90_s, 3915, '65m15s queue wait before cancel must be preserved');
  assert.equal(cancelledRes.shard_peak_c, 0);
  assert.equal(cancelledRes.shard_q90, 3915);
  assert.equal(cancelledRes.shard_job_q, 3915);

  // Scenario C: Rerun attempt 3 (real run 52952330019 shape): 8 carried-over untouched jobs (created_at after original started_at)
  // + 2 actually re-run jobs (queue 10s and 12s) -> must NOT inject 8 fake 0s queue samples.
  const carriedOver = Array.from({ length: 8 }, (_, idx) => ({
    name: `untouched-${idx + 1}`,
    status: 'completed',
    conclusion: 'success',
    url: `https://github.com/octo/hello/actions/runs/9001/job/${idx + 1}`,
    created_at: '2026-12-20T09:30:00Z',   // attempt 3 timestamp
    started_at: '2026-12-20T09:05:00Z',   // original attempt 1 start (25m earlier!)
    completed_at: '2026-12-20T09:10:00Z',
    labels: ['self-hosted', 'arm64'],
    runner_assigned: true,
    duration_s: 300,
    failed_steps: [],
  }));
  const rerunJobs = [
    {
      name: 'rerun-a', status: 'completed', conclusion: 'success',
      url: 'https://github.com/octo/hello/actions/runs/9001/job/9',
      created_at: '2026-12-20T09:30:00Z', started_at: '2026-12-20T09:30:10Z', completed_at: '2026-12-20T09:35:10Z',
      labels: ['self-hosted', 'arm64'], runner_assigned: true, duration_s: 300, failed_steps: [],
    },
    {
      name: 'rerun-b', status: 'completed', conclusion: 'success',
      url: 'https://github.com/octo/hello/actions/runs/9001/job/10',
      created_at: '2026-12-20T09:30:00Z', started_at: '2026-12-20T09:30:12Z', completed_at: '2026-12-20T09:35:12Z',
      labels: ['self-hosted', 'arm64'], runner_assigned: true, duration_s: 300, failed_steps: [],
    },
  ];
  const resC = runPython(BUILD_SCRIPT, {
    now: '2026-12-21T10:00:00Z',
    collected_since: '2026-11-01T00:00:00Z',
    required_checks: [],
    workflow_catalog: { schema: 1, repository: 'octo/hello', fetched: true, workflows: [wf(10, 'CI', 'ci.yml')] },
    workflow_defs: { schema: 1, default_branch: 'main', files: {}, blobs: {} },
    runs: [
      ciRun(9001, 10, 'pull_request', 'feat/rerun', 'success', '2026-12-20T09:30:00Z', 312, {
        attempt: 3,
        started_at: '2026-12-20T09:30:10Z',
        updated_at: '2026-12-20T09:35:12Z',
        jobs: [...carriedOver, ...rerunJobs],
      }),
    ],
  });
  const sC = resC.panorama.capacity.windows['7d'].all.summary;
  assert.equal(sC.queue_samples, 2, 'only the 2 actually re-run jobs should supply queue samples');
  assert.equal(sC.queue_p50_s, 11, 'median of [10, 12] must not be dragged to 0 by carried-over jobs');
  assert.equal(sC.queue_p90_s, 11, 'P90 must reflect real rerun queue waits');
  assert.ok(sC.peak_concurrency >= 8, 'carried-over jobs still preserve their original run intervals');
  const shardCJobs = resC.shards['data/ci/wf-10.json'].runs[0].jobs;
  assert.equal(shardCJobs.find((j) => j.name === 'untouched-1').queue_s, undefined, 'carried-over shard job must omit fake 0s queue_s');
  assert.equal(shardCJobs.find((j) => j.name === 'rerun-a').queue_s, 10);
  assert.equal(shardCJobs.find((j) => j.name === 'rerun-b').queue_s, 12);
});

test('collect_ci gate aggregate strictly includes PR/merge_group/push runs and excludes schedule failures', () => {
  const out = runPython(`
from types import SimpleNamespace
from gsb.collectors import Context, collect_ci, parse_ts
p = json.load(sys.stdin)
class FakeGH:
    def get(self, path, params=None):
        if path.endswith("/actions/workflows"):
            return {"workflows": p["workflows"]}
        return {"jobs": []}
    def paginate(self, path, params=None, **kw):
        return p["runs"]
cfg = SimpleNamespace(repo="octo/hello", run_pages=1, job_history_runs=2)
ctx = Context(FakeGH(), cfg, parse_ts(p["now"]), {"default_branch": "main"})
print(json.dumps(collect_ci(ctx)))
`, {
    now: '2026-12-31T12:00:00Z',
    workflows: [
      { id: 1, name: 'Checks', path: '.github/workflows/checks.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/checks.yml' },
      { id: 2, name: 'Nightly', path: '.github/workflows/nightly.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/nightly.yml' },
    ],
    runs: [
      { id: 101, name: 'Nightly', workflow_id: 2, status: 'completed', conclusion: 'failure', head_branch: 'main', event: 'schedule', created_at: '2026-12-31T02:00:00Z', run_started_at: '2026-12-31T02:00:00Z', updated_at: '2026-12-31T02:10:00Z', head_sha: 'aaaaaaa' },
      { id: 102, name: 'Nightly', workflow_id: 2, status: 'completed', conclusion: 'failure', head_branch: 'main', event: 'schedule', created_at: '2026-12-30T02:00:00Z', run_started_at: '2026-12-30T02:00:00Z', updated_at: '2026-12-30T02:10:00Z', head_sha: 'bbbbbbb' },
      { id: 103, name: 'Checks', workflow_id: 1, status: 'completed', conclusion: 'success', head_branch: 'main', event: 'merge_group', created_at: '2026-12-31T01:00:00Z', run_started_at: '2026-12-31T01:00:00Z', updated_at: '2026-12-31T01:05:00Z', head_sha: 'ccccccc' },
      { id: 104, name: 'Checks', workflow_id: 1, status: 'completed', conclusion: 'success', head_branch: 'main', event: 'push', created_at: '2026-12-30T20:00:00Z', run_started_at: '2026-12-30T20:00:00Z', updated_at: '2026-12-30T20:04:00Z', head_sha: 'ddddddd' },
      { id: 105, name: 'Checks', workflow_id: 1, status: 'completed', conclusion: 'success', head_branch: 'feat/x', event: 'pull_request', created_at: '2026-12-31T00:30:00Z', run_started_at: '2026-12-31T00:30:00Z', updated_at: '2026-12-31T00:33:00Z', head_sha: 'eeeeeee' },
    ],
  });
  // Legacy main still saw the 2 schedule failures, whereas gate strictly excludes schedule & includes merge_group/push/PR
  assert.equal(out.red_streak_main, 2);
  assert.equal(out.gate.runs_sampled, 3);
  assert.equal(out.gate.all.total, 3);
  assert.equal(out.gate.all.success, 3);
  assert.equal(out.gate.all.success_rate, 100);
  assert.equal(out.gate.main.total, 2);
  assert.equal(out.gate.main.success_rate, 100);
  assert.equal(out.gate.pull_request.total, 2); // pull_request + merge_group
  assert.equal(out.gate.failures_7d, 0);
  assert.equal(out.gate.red_streak_main, 0);
  assert.equal(out.gate.latest_main.run.event, 'merge_group');
  assert.equal(out.gate.latest_main.run.conclusion, 'success');
});
