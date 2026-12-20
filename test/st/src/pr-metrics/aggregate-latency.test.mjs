// test-set-exclusive: Other sets competing for CPU and PostgreSQL distort the 200 ms wall-clock P95.
import test from 'node:test';
import assert from 'node:assert/strict';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { pgStatements } from '../../../fixtures/store.mjs';

// Regression benchmark for #42 slice A1: the single-repository delivery overview with 180d timeseries on a
// 2 x 5000 PR dataset. The recorded baseline was P50 242.6 / P95 271.8 ms before the aggregate pushdowns and
// row-decoding work, and the acceptance target is P95 <= 200 ms under one warmup plus 20 measured requests.
test('delivery overview with timeseries stays within the 200 ms P95 latency budget', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');
  const pw = testPassword();
  const userRes = await admin('/api/users', 'POST', { username: 'bench101', password: pw, repository_ids: ['101'] });
  assert.equal(userRes.status, 201);
  const cli = h.client();
  assert.equal((await cli('/api/auth/login', 'POST', { username: 'bench101', password: pw })).status, 200);

  const sql = oldSql(h.store.pg);
  for (const repo of ['101', '102']) {
    await sql.run(`INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login, base_ref, head_ref, mergeable_state,
      created_at, ready_for_review_at, first_effective_feedback_at, first_approved_at, merged_at, closed_at, review_rounds, formal_non_author_approved,
      ever_conflicted, conflict_count, additions, deletions, target_is_default_branch, updated_at)
      SELECT ?, g, 'PR ' || g,
        CASE WHEN g % 10 = 0 THEN 'open' WHEN g % 10 = 1 THEN 'closed' ELSE 'merged' END,
        0, g % 2, 'bench-user', 'main', 'feat/' || g, 'clean',
        now() - (g % 180) * interval '1 day' - interval '2 hours',
        now() - (g % 180) * interval '1 day' - interval '1 hour',
        now() - (g % 180) * interval '1 day' + interval '3 hours',
        now() - (g % 180) * interval '1 day' + interval '6 hours',
        CASE WHEN g % 10 NOT IN (0,1) THEN now() - (g % 180) * interval '1 day' + interval '8 hours' ELSE NULL END,
        CASE WHEN g % 10 = 1 THEN now() - (g % 180) * interval '1 day' + interval '4 hours' ELSE NULL END,
        g % 4, CASE WHEN g % 3 = 0 THEN 1 ELSE 0 END,
        CASE WHEN g % 7 = 0 THEN 1 ELSE 0 END, 0, g % 300, g % 700, 1,
        now() - (g % 180) * interval '1 day'
      FROM generate_series(1, 5000) g`, repo);
    await sql.run(`INSERT INTO pr_lifecycle_events(repository_id, id, pr_number, event_type, actor_github_id, actor_is_bot, external_ref, meta, occurred_at)
      SELECT ?, ? || ':ev:' || g, g, CASE WHEN g % 4 = 0 THEN 'human_review_commented' ELSE 'ai_review_completed' END, 'u' || (g % 20), CASE WHEN g % 4 = 0 THEN 0 ELSE 1 END,
        'ev:' || g, '{}', now() - (g % 180) * interval '1 day' - interval '30 minutes'
      FROM generate_series(1, 3000) g`, repo, repo + ':ev');
  }
  await sql.run(`INSERT INTO pr_lifecycle_files(repository_id, pr_number, path)
    SELECT '101', 1 + (g % 3000), 'src/path-' || (g % 400) || '.ts' FROM generate_series(1, 12000) g ON CONFLICT DO NOTHING`);
  await sql.run(`INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at, first_effective_response_at, first_response_kind, closed_at, updated_at)
    SELECT '101', g, 'Issue ' || g, CASE WHEN g % 4 = 0 THEN 'open' ELSE 'closed' END, 'bench', now() - (g % 180) * interval '1 day', now() - (g % 180) * interval '1 day' + interval '2 hours', 'human',
      CASE WHEN g % 4 <> 0 THEN now() - (g % 180) * interval '1 day' + interval '1 day' ELSE NULL END, now() - (g % 180) * interval '1 day'
    FROM generate_series(1, 1000) g`);
  await sql.run(`INSERT INTO pr_ai_review_findings(id, repository_id, pr_number, task_id, finding_ref, actionable, title, body_excerpt, created_at)
    SELECT 'f' || g, '101', 1 + (g % 5000), 'task-' || g, 'ref-' || g, g % 2, 'Finding ' || g, 'body', now() - (g % 180) * interval '1 day'
    FROM generate_series(1, 2000) g`);
  await sql.run(`INSERT INTO pr_gate_ci_runs(repository_id, run_id, head_sha, head_branch, pr_number, workflow_key, workflow_name, event, run_attempt, conclusion, started_at, concluded_at, duration_ms)
    SELECT '101', g, 'sha-' || g, 'feat', 1 + (g % 5000), 'ci', 'CI', 'pull_request', 1, CASE WHEN g % 5 = 0 THEN 'failure' ELSE 'success' END,
      now() - (g % 180) * interval '1 day' - interval '1 hour', now() - (g % 180) * interval '1 day', 3600000
    FROM generate_series(1, 2000) g`);
  await sql.run(`INSERT INTO pr_outcome_attributions(id, repository_id, outcome_kind, target_pr_number, evidence_type, evidence_ref, confidence, detected_at)
    SELECT 'attr-' || g, '101', CASE WHEN g % 3 = 0 THEN 'revert' ELSE 'fix_forward' END, 2 + (g % 4000), 'pr', 'ev-' || g, 'deterministic', now() - (g % 180) * interval '1 day'
    FROM generate_series(1, 300) g`);
  await sql.run(`ANALYZE pr_lifecycle_metrics, pr_lifecycle_events, pr_lifecycle_files, issue_lifecycle_metrics, pr_ai_review_findings, pr_gate_ci_runs, pr_outcome_attributions`);

  const path = '/api/repositories/101/pr-metrics/overview?window=30d&include_timeseries=1';
  const warmup = await cli(path);
  assert.equal(warmup.status, 200);
  const times = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await cli(path);
    times.push(performance.now() - t0);
    assert.equal(res.status, 200);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const max = sorted.at(-1);
  console.log('BENCH', JSON.stringify({ p50: +p50.toFixed(1), p95: +p95.toFixed(1), max: +max.toFixed(1), n: times.length }));
  assert.ok(p95 <= 200, `overview P95 ${p95.toFixed(1)} ms exceeds the 200 ms budget (p50 ${p50.toFixed(1)}, max ${max.toFixed(1)})`);
});
