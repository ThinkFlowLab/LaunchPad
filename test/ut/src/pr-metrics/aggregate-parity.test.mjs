import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../../fixtures/store.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { getRepositoryDeliverySnapshot, getRepositoryDeliveryTimeseries } from '../../../../dist/pr-metrics/snapshot.js';
import { computeDeliveryObservability } from '../../../../dist/pr-metrics/observability.js';
import { percentile } from '../../../../dist/pr-metrics/math.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const ISO = ms => new Date(ms).toISOString();
const FROM_30D = ISO(NOW - 30 * 86_400_000);

function weekStart(iso) {
  const d = new Date(iso);
  const offset = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset)).toISOString().slice(0, 10);
}

// The row-level CI aggregation the weekly timeseries used before the SQL pushdown. Kept as the parity oracle.
function referenceCiByWeek(rows) {
  const passing = new Set(['success', 'neutral', 'skipped']);
  const byWeek = new Map();
  for (const r of rows) {
    const wk = weekStart(r.concluded_at);
    const list = byWeek.get(wk) ?? [];
    list.push(r);
    byWeek.set(wk, list);
  }
  const out = new Map();
  for (const [wk, weekRows] of byWeek) {
    const groups = new Map();
    for (const r of weekRows) {
      const key = r.pr_number != null ? `pr:${r.pr_number}` : `sha:${r.head_sha || ''}`;
      const arr = groups.get(key) ?? [];
      arr.push(r);
      groups.set(key, arr);
    }
    let firstGreen = 0;
    let rerun = 0;
    for (const list of groups.values()) {
      let latestRow = list[0];
      for (let i = 1; i < list.length; i++) {
        if (String(list[i].concluded_at).localeCompare(String(latestRow.concluded_at)) > 0) latestRow = list[i];
      }
      const latest = latestRow.head_sha;
      const byWf = new Map();
      for (const r of list) {
        if (String(r.head_sha || '') !== String(latest || '')) continue;
        const wf = String(r.workflow_key || r.workflow_name || '');
        const arr = byWf.get(wf) ?? [];
        arr.push(r);
        byWf.set(wf, arr);
      }
      let ok = true;
      let hasRerun = false;
      for (const arr of byWf.values()) {
        const firstAttempt = arr.find(r => Number(r.run_attempt || 1) === 1) ?? arr[0];
        if (!passing.has(String(firstAttempt.conclusion || '').toLowerCase())) ok = false;
        if (arr.length > 1 || arr.some(r => Number(r.run_attempt || 1) > 1)) hasRerun = true;
      }
      if (byWf.size && ok) firstGreen++;
      if (hasRerun) rerun++;
    }
    const hours = [];
    for (const r of weekRows) {
      const ms = Number(r.duration_ms);
      if (Number.isFinite(ms) && ms > 0) hours.push(ms / 3_600_000);
      else if (r.started_at && r.concluded_at) hours.push(Math.max(0, (Date.parse(r.concluded_at) - Date.parse(r.started_at)) / 3_600_000));
    }
    out.set(wk, {
      total: groups.size,
      firstPass: groups.size > 0 ? Number(((firstGreen / groups.size) * 100).toFixed(1)) : null,
      rerun: groups.size > 0 ? Number(((rerun / groups.size) * 100).toFixed(1)) : null,
      p50: percentile(hours, 50),
    });
  }
  return out;
}

const PR_COLUMNS = [
  'repository_id', 'pr_number', 'title', 'state', 'is_draft', 'is_bot_pr', 'author_github_id', 'author_login',
  'base_ref', 'target_is_default_branch', 'head_ref', 'head_sha', 'mergeable_state', 'created_at',
  'ready_for_review_at', 'first_effective_feedback_at', 'first_ai_review_at', 'first_human_review_at',
  'first_approved_at', 'merged_at', 'closed_at', 'review_rounds', 'human_approver_ids', 'bot_approver_ids',
  'formal_non_author_approved', 'is_high_risk', 'high_risk_source', 'high_risk_reasons', 'is_revert',
  'reverts_pr_number', 'reverted_by_pr_number', 'reverted_at', 'fix_forward_of_pr_number', 'changed_files',
  'additions', 'deletions', 'ever_conflicted', 'conflict_count', 'source', 'updated_at',
];

async function insertPr(db, row) {
  const base = {
    repository_id: '101', title: `PR ${row.pr_number}`, state: 'merged', is_draft: 0, is_bot_pr: 0,
    author_github_id: 'author1', author_login: 'author', base_ref: 'main', target_is_default_branch: 1,
    head_ref: 'feat', head_sha: `sha${row.pr_number}`, mergeable_state: 'clean', created_at: '2026-12-01T00:00:00.000Z',
    ready_for_review_at: null, first_effective_feedback_at: null, first_ai_review_at: null,
    first_human_review_at: null, first_approved_at: null, merged_at: null, closed_at: null, review_rounds: 0,
    human_approver_ids: '[]', bot_approver_ids: '[]', formal_non_author_approved: 0, is_high_risk: 0,
    high_risk_source: null, high_risk_reasons: '[]', is_revert: 0, reverts_pr_number: null,
    reverted_by_pr_number: null, reverted_at: null, fix_forward_of_pr_number: null, changed_files: null,
    additions: null, deletions: null, ever_conflicted: 0, conflict_count: 0, source: 'webhook',
    updated_at: row.created_at,
  };
  const full = { ...base, ...row };
  await db.run(
    `INSERT INTO pr_lifecycle_metrics(${PR_COLUMNS.join(', ')}) VALUES (${PR_COLUMNS.map(() => '?').join(', ')})`,
    ...PR_COLUMNS.map(column => full[column]),
  );
}

async function seedFixture(store) {
  const db = oldSql(store.pg);
  await db.run(`INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','2026-01-01T00:00:00.000Z')`);
  await db.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/project-101','o','a')`);
  await db.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('102','fixture/project-102','o','a')`);
  await db.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('103','fixture/project-103','o','a')`);

  // PR1: double-encoded human approver JSON, AI approver, conflict and duration 48h.
  await insertPr(db, {
    pr_number: 1, created_at: '2026-11-16T10:00:00.000Z', ready_for_review_at: '2026-11-21T10:00:00.000Z',
    first_effective_feedback_at: '2026-11-21T12:00:00.000Z', first_ai_review_at: '2026-11-21T12:00:00.000Z',
    first_approved_at: '2026-11-22T10:00:00.000Z', merged_at: '2026-11-23T10:00:00.000Z', review_rounds: 2,
    human_approver_ids: JSON.stringify(['u1']), bot_approver_ids: JSON.stringify(['bot1']),
    ever_conflicted: 1, conflict_count: 2, changed_files: 3, additions: 100, deletions: 20,
  });
  // PR2: feedback 1h after ready, no approval, merged 24h after ready.
  await insertPr(db, {
    pr_number: 2, created_at: '2026-11-25T10:00:00.000Z', ready_for_review_at: '2026-11-25T12:00:00.000Z',
    first_effective_feedback_at: '2026-11-25T13:00:00.000Z', merged_at: '2026-11-26T12:00:00.000Z',
    review_rounds: 1, changed_files: 1, additions: 10, deletions: 5,
  });
  // PR3: no direct feedback; TTFR falls back to a human review event (21h after ready).
  await insertPr(db, {
    pr_number: 3, created_at: '2026-12-01T08:00:00.000Z', ready_for_review_at: '2026-12-01T09:00:00.000Z',
    first_approved_at: '2026-12-03T12:00:00.000Z', merged_at: '2026-12-04T12:00:00.000Z',
  });
  // PR4: closed unmerged in the window.
  await insertPr(db, {
    pr_number: 4, state: 'closed', created_at: '2026-12-08T08:00:00.000Z', closed_at: '2026-12-09T08:00:00.000Z',
  });
  // PR5: open, non-draft, conflicted and high-risk stale.
  await insertPr(db, {
    pr_number: 5, state: 'open', created_at: '2026-12-10T08:00:00.000Z', ready_for_review_at: '2026-12-11T08:00:00.000Z',
    mergeable_state: 'dirty', is_high_risk: 1, high_risk_source: 'manual', high_risk_reasons: JSON.stringify(['sensitive']),
  });
  // PR6: open draft (excluded from guardrails, included in observability open PRs).
  await insertPr(db, { pr_number: 6, state: 'open', is_draft: 1, created_at: '2026-12-12T08:00:00.000Z' });
  // PR7: merged into a non-default branch (excluded from default-branch metrics).
  await insertPr(db, {
    pr_number: 7, target_is_default_branch: 0, created_at: '2026-12-02T08:00:00.000Z', merged_at: '2026-12-03T08:00:00.000Z',
  });
  // PR8: merged exactly at the right window boundary, AI-only approval.
  await insertPr(db, {
    pr_number: 8, created_at: '2026-12-14T08:00:00.000Z', ready_for_review_at: '2026-12-14T09:00:00.000Z',
    merged_at: ISO(NOW),
  });
  // A native JSON array (not a JSON string wrapping an array) exercises the other normalized approver branch.
  await db.run(`UPDATE pr_lifecycle_metrics SET bot_approver_ids='["bot8"]'::jsonb WHERE repository_id='101' AND pr_number=8`);
  // PR9: just outside the right boundary (1 ms after NOW).
  await insertPr(db, {
    pr_number: 9, created_at: '2026-12-19T08:00:00.000Z', merged_at: ISO(NOW + 1),
  });
  // PR10: merged before the 30d window but inside the 180d snapshot baseline.
  await insertPr(db, {
    pr_number: 10, created_at: '2026-09-30T08:00:00.000Z', ready_for_review_at: '2026-09-30T10:00:00.000Z',
    merged_at: '2026-10-01T10:00:00.000Z', additions: 30, deletions: 5, changed_files: 1,
  });
  // PR11/PR12/PR13: rework attribution targets (PR3 is >14 days after merge and must be excluded).
  await insertPr(db, {
    pr_number: 11, created_at: '2026-11-22T08:00:00.000Z', ready_for_review_at: '2026-11-22T12:00:00.000Z',
    merged_at: '2026-11-24T08:00:00.000Z', fix_forward_of_pr_number: 1,
  });
  await insertPr(db, {
    pr_number: 12, created_at: '2026-12-08T08:00:00.000Z', ready_for_review_at: '2026-12-08T09:00:00.000Z',
    merged_at: '2026-12-09T08:00:00.000Z', reverted_by_pr_number: 2,
  });
  await insertPr(db, {
    pr_number: 13, created_at: '2026-12-17T09:00:00.000Z', ready_for_review_at: '2026-12-17T10:00:00.000Z',
    merged_at: '2026-12-18T10:00:00.000Z', fix_forward_of_pr_number: 3,
  });
  // Another repository's row must never leak into repository 101 reads.
  await insertPr(db, { repository_id: '102', pr_number: 1, created_at: ISO(NOW - 86_400_000), merged_at: ISO(NOW - 3_600_000) });

  await db.run(
    `INSERT INTO pr_lifecycle_events(id, repository_id, pr_number, event_type, actor_github_id, actor_is_bot, external_ref, meta, occurred_at)
     VALUES('ev1', '101', 3, 'human_review_commented', 'rev1', 0, 'ref1', '{}', '2026-12-02T06:00:00.000Z')`,
  );
  for (const [pr, path] of [
    [1, 'src/p1.ts'], [2, 'src/p2.ts'], [3, 'src/p3.ts'], [5, 'src/p5.ts'], [6, 'src/p6.ts'], [8, 'src/p8.ts'],
    [11, 'src/a.ts'], [11, 'src/b.ts'], [12, 'src/a.ts'], [13, 'src/too-late.ts'],
  ]) await db.run('INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES(?, ?, ?)', '101', pr, path);

  for (const [id, target, kind, confidence, ref, detected] of [
    ['r1', 1, 'revert', 'deterministic', 'ev-r1', '2026-11-24T10:00:00.000Z'],
    ['ff1', 1, 'fix_forward', 'deterministic', 'ev-ff1', '2026-11-24T11:00:00.000Z'],
    ['ff2', 2, 'fix_forward', 'deterministic', 'ev-ff2', '2026-12-10T12:00:00.000Z'],
    ['ff3', 3, 'fix_forward', 'deterministic', 'ev-ff3', '2026-12-18T12:00:01.000Z'],
    ['dismissed', 2, 'revert', 'manual_dismissed', 'ev-x', '2026-11-27T00:00:00.000Z'],
    ['other', 7, 'revert', 'deterministic', 'ev-o', '2026-12-04T00:00:00.000Z'],
  ]) {
    await db.run(
      `INSERT INTO pr_outcome_attributions(id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref, confidence, detected_at)
       VALUES(?, '101', ?, ?, 'pr', ?, ?, ?)`,
      id, target, kind, ref, confidence, detected,
    );
  }

  for (const [id, pr, created, resolved, dismissed, actionable] of [
    ['f1', 1, '2026-11-24T09:00:00.000Z', '2026-11-25T09:00:00.000Z', null, 1],
    ['f2', 2, '2026-11-24T10:00:00.000Z', null, null, 0],
    ['f3', 3, '2026-12-02T09:00:00.000Z', null, '2026-12-03T09:00:00.000Z', 0],
  ]) {
    await db.run(
      `INSERT INTO pr_ai_review_findings(id, repository_id, pr_number, task_id, finding_ref, actionable, created_at, resolved_at, dismissed_at)
       VALUES(?, '101', ?, 'task-1', ?, ?, ?, ?, ?)`,
      id, pr, id, actionable, created, resolved, dismissed,
    );
  }

  for (const [num, state, created, closed, firstResponse] of [
    [100, 'closed', '2026-11-24T08:00:00.000Z', '2026-11-26T08:00:00.000Z', '2026-11-24T10:00:00.000Z'],
    [101, 'open', '2026-12-02T08:00:00.000Z', null, null],
    [102, 'open', '2026-10-01T08:00:00.000Z', null, null],
    [103, 'closed', '2026-10-01T08:00:00.000Z', '2026-11-25T08:00:00.000Z', null],
  ]) {
    await db.run(
      `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, created_at, first_effective_response_at, closed_at, updated_at)
       VALUES('101', ?, ?, ?, ?, ?, ?, '2026-12-20T00:00:00.000Z')`,
      num, `Issue ${num}`, state, created, firstResponse, closed,
    );
  }
  await db.run(
    `INSERT INTO pull_request_links(repository_id, issue_number, pr_number, title, state, pr_created_at, first_seen_at, last_seen_at)
     VALUES('101', 100, 2, 'PR 2', 'merged', '2026-11-25T10:00:00.000Z', '2026-11-25T10:00:00.000Z', '2026-11-25T10:00:00.000Z')`,
  );
  await db.run(
    `INSERT INTO pull_request_links(repository_id, issue_number, pr_number, title, state, pr_created_at, first_seen_at, last_seen_at)
     VALUES('101', 101, 12, 'PR 12', 'merged', '2026-12-08T08:00:00.000Z', '2026-12-08T08:00:00.000Z', '2026-12-08T08:00:00.000Z')`,
  );

  for (const [date, open, conflicted] of [['2026-12-14', 4, 1], ['2026-12-15', 4, 1]]) {
    await db.run(
      `INSERT INTO repository_delivery_daily_snapshots(repository_id, snapshot_date, open_non_draft, conflicted, updated_at)
       VALUES('101', ?, ?, ?, '2026-12-20T00:00:00.000Z')`,
      date, open, conflicted,
    );
  }

  const ciRuns = [
    [1, 'sha1', 'ci', 'CI', 1, 'success', '2026-11-24T10:00:00.000Z', '2026-11-24T09:00:00.000Z', 3_600_000],
    [2, 'sha1', 'ci', 'CI', 2, 'failure', '2026-11-24T11:00:00.000Z', '2026-11-24T10:30:00.000Z', 1_800_000],
    [3, 'sha1', 'lint', 'Lint', 1, 'neutral', '2026-11-24T11:30:00.000Z', '2026-11-24T11:15:00.000Z', 900_000],
    [4, 'sha2', 'ci', 'CI', 1, 'failure', '2026-11-25T10:00:00.000Z', '2026-11-25T09:00:00.000Z', 3_600_000],
    [5, 'sha2', 'ci', 'CI', 2, 'success', '2026-11-25T11:00:00.000Z', '2026-11-25T10:00:00.000Z', 3_600_000],
    [6, 'sha3', '', 'Lint', 1, 'SUCCESS', '2026-12-01T09:00:00.000Z', '2026-12-01T08:00:00.000Z', null],
    [7, 'sha4a', 'ci', 'CI', 1, 'success', '2026-12-08T09:00:00.000Z', '2026-12-08T08:00:00.000Z', 3_600_000],
    [8, 'sha4b', 'ci', 'CI', 1, 'failure', '2026-12-08T10:00:00.000Z', '2026-12-08T09:00:00.000Z', 3_600_000],
    [9, 'sha5', 'ci', 'CI', 1, 'success', '2026-12-15T10:00:00.000Z', '2026-12-15T08:00:00.000Z', 0],
    [10, 'sha6', 'ci', 'CI', 1, 'skipped', '2026-12-15T11:00:00.000Z', '2026-12-15T10:00:00.000Z', 3_600_000],
    [11, 'sha7', 'ci', 'CI', 2, 'success', '2026-12-15T12:00:00.000Z', '2026-12-15T11:30:00.000Z', 1_800_000],
    [12, 'sha8', 'ci', 'CI', 1, 'success', ISO(NOW), '2026-12-20T11:00:00.000Z', 3_600_000],
    [13, 'sha9', 'ci', 'CI', 1, 'success', ISO(NOW + 1), '2026-12-20T11:00:00.000Z', 3_600_000],
    [14, 'sha10', 'ci', 'CI', 1, 'success', ISO(Date.parse(FROM_30D) - 1), '2026-11-20T11:00:00.000Z', 3_600_000],
  ];
  let runId = 1000;
  for (const [pr, sha, wfKey, wfName, attempt, conclusion, concluded, started, duration] of ciRuns) {
    await db.run(
      `INSERT INTO pr_gate_ci_runs(repository_id, run_id, pr_number, head_sha, workflow_key, workflow_name, run_attempt, conclusion, started_at, concluded_at, duration_ms)
       VALUES('101', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      runId++, pr, sha, wfKey, wfName, attempt, conclusion, started, concluded, duration,
    );
  }
  // A run keyed only by head_sha (no PR number).
  await db.run(
    `INSERT INTO pr_gate_ci_runs(repository_id, run_id, pr_number, head_sha, workflow_key, workflow_name, run_attempt, conclusion, started_at, concluded_at, duration_ms)
     VALUES('101', ?, NULL, 'shaX', 'ci', 'CI', 1, 'success', '2026-12-08T09:00:00.000Z', '2026-12-08T10:00:00.000Z', 7_200_000)`,
    runId++,
  );
}

test('weekly timeseries SQL aggregates match the original row-level reads and CI grouping', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seedFixture(store);
  const db = oldSql(store.pg);
  const points = await getRepositoryDeliveryTimeseries(store, '101', { window: '30d', nowMs: NOW });
  const byWeek = new Map(points.map(p => [p.week_start, p]));

  // CI parity against the original row query + JS grouping.
  const ciRows = await db.all(
    `SELECT pr_number, head_sha, run_attempt, workflow_key, workflow_name, conclusion, concluded_at, started_at, duration_ms
     FROM pr_gate_ci_runs WHERE repository_id=? AND concluded_at >= ? AND concluded_at <= ?`,
    '101', FROM_30D, ISO(NOW),
  );
  const expectedCi = referenceCiByWeek(ciRows);
  for (const point of points) {
    const expected = expectedCi.get(point.week_start) ?? { firstPass: null, rerun: null, p50: null };
    assert.equal(point.ci_first_pass_rate_pct, expected.firstPass, `ci first pass ${point.week_start}`);
    assert.equal(point.ci_rerun_rate_pct, expected.rerun, `ci rerun ${point.week_start}`);
    assert.equal(point.ci_duration_p50_hours, expected.p50, `ci p50 ${point.week_start}`);
  }

  // Merged weekly SQL aggregation: duration percentiles, approver JSON normalization, review coverage, conflicts.
  const nov23 = byWeek.get('2026-11-23');
  assert.equal(nov23.merged_count, 3);
  assert.equal(nov23.merge_p50_hours, 44);
  assert.equal(nov23.merge_p90_hours, 47.2);
  assert.equal(nov23.formal_approved_rate_pct, 33.3);
  assert.equal(nov23.human_approved_rate_pct, 33.3);
  assert.equal(nov23.ai_approved_rate_pct, 33.3);
  assert.equal(nov23.review_coverage_rate_pct, 66.7);
  assert.equal(nov23.ever_conflicted_rate_pct, 33.3);

  // PR9 was created inside the window even though it merged 1 ms after it; the original window predicate
  // keeps it and buckets it by merged_at, so the pushed-down query must do the same.
  const dec14 = byWeek.get('2026-12-14');
  assert.equal(dec14.merged_count, 3);
  assert.equal(dec14.merge_p50_hours, 28);
  assert.equal(dec14.merge_p90_hours, 123.2);
  assert.equal(dec14.formal_approved_rate_pct, 33.3);
  assert.equal(dec14.human_approved_rate_pct, 0);
  assert.equal(dec14.ai_approved_rate_pct, 33.3);

  // Opened/closed weekly pushdown preserves the original window predicate semantics.
  // PR11 was created Sunday 2026-11-22 (week of Nov16); PR5/PR6/PR12 fall in the week of Dec7.
  assert.equal(byWeek.get('2026-11-16').opened_count, 2);
  assert.equal(byWeek.get('2026-11-23').opened_count, 1);
  assert.equal(byWeek.get('2026-12-07').opened_count, 4);
  assert.equal(byWeek.get('2026-12-07').closed_unmerged_count, 1);

  // TTFR pushdown, both direct feedback and the human-review event fallback.
  const nov16 = byWeek.get('2026-11-16');
  assert.equal(nov16.ttfr_p50_hours, 2);
  assert.equal(nov16.feedback_within_30m_pct, 0);
  assert.equal(nov16.feedback_within_1h_pct, 0);
  const nov23ttfr = byWeek.get('2026-11-23');
  assert.equal(nov23ttfr.ttfr_p50_hours, 1);
  assert.equal(nov23ttfr.feedback_within_1h_pct, 100);
  const nov30 = byWeek.get('2026-11-30');
  assert.equal(nov30.ttfr_p50_hours, 21);

  // Attribution, findings and issue weekly aggregates.
  assert.equal(nov23.reverts_count, 1);
  assert.equal(nov23.fix_forward_count, 1);
  assert.equal(byWeek.get('2026-12-07').fix_forward_count, 1);
  assert.equal(byWeek.get('2026-12-14').fix_forward_count, 1);
  assert.equal(nov23.ai_resolution_rate_pct, 50);
  assert.equal(nov23.ai_dismissed_rate_pct, 0);
  assert.equal(nov30.ai_dismissed_rate_pct, 100);
  assert.equal(byWeek.get('2026-11-23').issue_created_count, 1);
  assert.equal(byWeek.get('2026-11-30').issue_created_count, 1);
  assert.equal(byWeek.get('2026-11-23').issue_closed_count, 2);
  assert.equal(byWeek.get('2026-11-23').issue_close_p50_hours, 684);
  assert.equal(byWeek.get('2026-09-28').issue_created_count, 1);

  // Repository isolation: 102 has its own PR, 101 stays unchanged, and 103 is truly empty.
  const other = await getRepositoryDeliveryTimeseries(store, '102', { window: '30d', nowMs: NOW });
  assert.equal(other.find(p => p.week_start === '2026-12-14').merged_count, 1);
  const empty = await getRepositoryDeliveryTimeseries(store, '103', { window: '30d', nowMs: NOW });
  assert.equal(empty.length, 5);
  for (const point of empty) {
    assert.equal(point.merged_count, 0);
    assert.equal(point.merge_p50_hours, null);
    assert.equal(point.ci_first_pass_rate_pct, null);
    assert.equal(point.ttfr_p50_hours, null);
    assert.equal(point.opened_count, null);
    assert.equal(point.conflict_ratio_pct, null);
  }
  const emptyWindow = await getRepositoryDeliveryTimeseries(store, '101', { window: '7d', nowMs: NOW });
  assert.ok(emptyWindow.length >= 1);
  assert.equal(emptyWindow[0].issue_created_count, null);

  // The first days of January still belong to December's last UTC Monday.
  await db.run(
    `INSERT INTO repository_delivery_daily_snapshots(repository_id, snapshot_date, open_non_draft, conflicted, updated_at)
     VALUES ('103', '2026-12-28', 2, 1, '2026-12-28T12:00:00Z'),
            ('103', '2027-01-03', 6, 1, '2027-01-03T23:59:59Z'),
            ('103', '2027-01-04', 3, 0, '2027-01-04T00:00:00Z')`,
  );
  const rollover = await getRepositoryDeliveryTimeseries(store, '103', {
    window: '7d', nowMs: Date.parse('2027-01-04T00:00:00Z'),
  });
  assert.deepEqual(rollover.map(p => [p.week_start, p.conflict_ratio_pct]), [['2026-12-28', 25], ['2027-01-04', 0]]);
});

test('snapshot aggregates and observability rework queries match raw-row reads at boundaries', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 8));
  t.after(() => store.close());
  await seedFixture(store);
  const db = oldSql(store.pg);

  const snapshot = await getRepositoryDeliverySnapshot(store, '101', { window: '30d', nowMs: NOW });
  assert.equal(snapshot.quality.merged_30d_default, 7);
  assert.equal(snapshot.quality.merged_7d_default, 2);
  assert.equal(snapshot.velocity.merge_time_p50_hours, 85.5);
  assert.equal(snapshot.velocity.merge_time_p90_hours, 134.7);
  assert.equal(snapshot.velocity.merge_time_window_p50_hours, 44);
  assert.equal(snapshot.velocity.merge_time_window_p90_hours, 103.8);
  assert.equal(snapshot.formal_approval.merged_window_count, 7);
  assert.equal(snapshot.formal_approval.formal_approved_window_count, 2);
  assert.equal(snapshot.formal_approval.human_approved_window_count, 1);
  assert.equal(snapshot.formal_approval.ai_approved_window_count, 2);
  assert.equal(snapshot.formal_approval.ai_only_window_count, 1);
  assert.equal(snapshot.formal_approval.both_window_count, 1);
  assert.equal(snapshot.guardrails.open_conflicts.open_non_draft_count, 1);
  assert.equal(snapshot.guardrails.open_conflicts.conflicted_count, 1);
  assert.equal(snapshot.guardrails.high_risk_stale.count, 1);

  // Parity oracle for the rework query: original two-step read with 0..14 day attribution window.
  const rawAttrs = await db.all(
    `SELECT a.target_pr_number, a.detected_at, m.merged_at
     FROM pr_outcome_attributions a
     INNER JOIN pr_lifecycle_metrics m ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
     WHERE a.repository_id=? AND a.confidence != 'manual_dismissed'
       AND a.outcome_kind IN ('revert','fix_forward')
       AND m.state='merged' AND m.target_is_default_branch=1
       AND a.detected_at >= ? AND a.detected_at <= ?`,
    '101', FROM_30D, ISO(NOW),
  );
  const targets = [];
  for (const a of rawAttrs) {
    const diffDays = (Date.parse(a.detected_at) - Date.parse(a.merged_at || '')) / 86_400_000;
    if (diffDays >= 0 && diffDays <= 14) targets.push(Number(a.target_pr_number));
  }
  const rawFiles = await db.all(
    `SELECT f.path, count(*) AS n FROM pr_lifecycle_files f
     WHERE f.repository_id=?
       AND f.pr_number IN (SELECT pr_number FROM pr_lifecycle_metrics
                           WHERE repository_id=? AND (fix_forward_of_pr_number IN (${targets.map(() => '?').join(',')})
                             OR reverted_by_pr_number IN (${targets.map(() => '?').join(',')})))
     GROUP BY f.path ORDER BY n DESC, f.path ASC LIMIT 10`,
    '101', '101', ...targets, ...targets,
  );
  const expectedRework = rawFiles.map(row => ({ path: String(row.path), count: Number(row.n) }));

  const obs = await computeDeliveryObservability(store, '101', {
    fromIso: FROM_30D, toIso: ISO(NOW), nowMs: NOW,
  });
  assert.deepEqual(obs.quality_review.short_term_rework_files, expectedRework);
  assert.deepEqual(obs.quality_review.short_term_rework_files, [
    { path: 'src/a.ts', count: 2 },
    { path: 'src/b.ts', count: 1 },
  ]);
  assert.equal(obs.funnel.opened, 11);
  assert.equal(obs.funnel.merged_default, 7);
  assert.equal(obs.funnel.closed_unmerged, 1);
  assert.equal(obs.issues.opened, 2);
  assert.equal(obs.issues.closed, 2);
  assert.equal(obs.issues.open_backlog, 2);
  assert.equal(obs.issues.lead_time.p50_hours, 85);
  const aFile = obs.conflicts.hotspots.find(h => h.path === 'src/a.ts');
  assert.deepEqual(aFile, { path: 'src/a.ts', pr_count: 2, concurrent_pr_count: 1, conflicted_pr_count: 0 });
  assert.ok(obs.conflicts.hotspots.some(h => h.path === 'src/too-late.ts'));

  // Empty repository state remains safe for both snapshot and observability.
  const emptySnapshot = await getRepositoryDeliverySnapshot(store, '103', { window: '30d', nowMs: NOW });
  assert.equal(emptySnapshot.quality.merged_30d_default, 0);
  assert.equal(emptySnapshot.formal_approval.merged_window_count, 0);
  assert.equal(emptySnapshot.guardrails.open_conflicts.open_non_draft_count, 0);
  const emptyObs = await computeDeliveryObservability(store, '103', { fromIso: FROM_30D, toIso: ISO(NOW), nowMs: NOW });
  assert.equal(emptyObs.funnel.opened, 0);
  assert.deepEqual(emptyObs.quality_review.short_term_rework_files, []);
  assert.deepEqual(emptyObs.conflicts.hotspots, []);
  assert.equal(emptyObs.ai_review.available, false);
});
