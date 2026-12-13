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

  // All 3 alert categories present and accurate.
  assert.ok(panorama.alerts.some((a) => a.type === 'branch_streak' && a.workflow_key === '20' && a.streak === 2));
  assert.ok(panorama.alerts.some((a) => a.type === 'disabled_inactivity' && a.workflow_key === '50'));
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
