import test from 'node:test';
import { seed } from '../../../fixtures/store.mjs';
import assert from 'node:assert/strict';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { PR_METRICS_DEFINITIONS } from '../../../../dist/pr-metrics/definitions.js';
import { getRepositoryDeliverySnapshot, sanitizeDeliverySnapshotForPublicBoard } from '../../../../dist/pr-metrics/snapshot.js';

test('observability APIs: definitions/RBAC/cross-project isolation, compare/trends/drilldown, retired export/efficiency-review return 404', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');

  const pAdminPassword = testPassword();
  const pAdminRes = await admin('/api/users', 'POST', {
    username: 'obs101admin', password: pAdminPassword, repository_ids: ['101'],
  });
  assert.equal(pAdminRes.status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'obs101admin', password: pAdminPassword })).status, 200);

  const now = Date.now();
  const ago = (hours) => new Date(now - hours * 3_600_000).toISOString();
  const sql = oldSql(h.store.pg);

  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, ready_for_review_at, first_effective_feedback_at,
       first_approved_at, merged_at, review_rounds, formal_non_author_approved, ever_conflicted, conflict_count,
       additions, deletions, updated_at)
     VALUES('101', 10, 'TOP-SECRET-PR-TITLE-101', 'merged', 0, 0, 'secret-author-101', 'main', 'feat/secure', 'clean',
       ?, ?, ?, ?, ?, 1, 1, 1, 1, 10, 5, ?)`,
    ago(72), ago(66), ago(60), ago(48), ago(36), ago(36),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, head_sha, mergeable_state, created_at, updated_at)
     VALUES('101', 20, 'TOP-SECRET-WIP-TITLE-101', 'open', 0, 0, 'secret-wip-101', 'main', 'feat/wip', 'sha20', 'dirty', ?, ?)`,
    ago(30), ago(1),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, merged_at, updated_at)
     VALUES('102', 30, 'TOP-SECRET-PR-TITLE-102', 'merged', 0, 0, 'secret-author-102', 'main', 'feat/other', 'clean', ?, ?, ?)`,
    ago(80), ago(60), ago(60),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, updated_at)
     VALUES('102', 31, 'TOP-SECRET-PR-TITLE-102B', 'open', 0, 0, 'secret-wip-102', 'main', 'feat/other2', 'clean', ?, ?)`,
    ago(20), ago(1),
  );

  for (const [repo, pr, file] of [
    ['101', 10, 'secret/path/hot-101.ts'],
    ['101', 20, 'secret/path/hot-101.ts'],
    ['102', 30, 'secret/path/other-102.ts'],
  ]) {
    await sql.run('INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES(?, ?, ?)', repo, pr, file);
  }

  await sql.run(
    `INSERT INTO pr_ai_review_findings(id, repository_id, pr_number, task_id, finding_ref, actionable, title,
       body_excerpt, created_at, resolved_at)
     VALUES('f1', '101', 10, 'TOP-SECRET-TASK-ID', 'ref-1', 1, 'TOP-SECRET-FINDING-TITLE', 'TOP-SECRET-FINDING-BODY', ?, ?)`,
    ago(54), ago(40),
  );
  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at,
       first_effective_response_at, first_response_kind, closed_at, updated_at)
     VALUES('101', 1, 'TOP-SECRET-ISSUE-TITLE', 'closed', 'secret-issue-author', ?, ?, 'human', ?, ?)`,
    ago(90), ago(89), ago(40), ago(40),
  );
  await sql.run(
    `INSERT INTO pr_gate_ci_runs(repository_id, run_id, head_sha, head_branch, pr_number, workflow_key, workflow_name,
       event, run_attempt, conclusion, started_at, concluded_at, duration_ms)
     VALUES('101', 5001, 'sha20', 'feat/wip', 20, 'ci', 'CI', 'pull_request', 1, 'success', ?, ?, 3600000)`,
    ago(20), ago(19),
  );

  await sql.run("UPDATE issue_lifecycle_metrics SET waiting_human_ms=5400000 WHERE repository_id='101' AND issue_number=1");
  await sql.run(
    `INSERT INTO pr_outcome_attributions(id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref, confidence, detected_at)
     VALUES ('ff1', '101', 10, 'fix_forward', 'pr', '11', 'deterministic', ?),
            ('ff2', '101', 10, 'fix_forward', 'pr', '12', 'manual_dismissed', ?),
            ('ff3', '102', 30, 'fix_forward', 'pr', '31', 'deterministic', ?),
            ('ff4', '101', 10, 'fix_forward', 'pr', '13', 'manual_confirmed', ?)`,
    ago(30), ago(29), ago(28), ago(2),
  );

  // Versioned definitions are readable by an authenticated user but not anonymous callers.
  const defRes = await pAdmin('/api/pr-metrics/definitions');
  assert.equal(defRes.status, 200);
  assert.ok(defRes.value.definitions_version);
  assert.equal(defRes.value.metrics.length, PR_METRICS_DEFINITIONS.length);
  assert.equal((await h.client()('/api/pr-metrics/definitions')).status, 401);

  const ov = await pAdmin('/api/repositories/101/pr-metrics/overview?window=30d&include_timeseries=1');
  assert.equal(ov.status, 200);
  const obs = ov.value.observability;
  assert.equal(obs.funnel.opened, 2);
  assert.equal(obs.funnel.merged_default, 1);
  assert.equal(obs.conflicts.open_non_draft, 1);
  assert.equal(obs.conflicts.conflicted, 1);
  assert.equal(obs.conflicts.hotspots.length, 1);
  assert.equal(obs.conflicts.hotspots[0].path, 'secret/path/hot-101.ts');
  assert.equal(obs.quality_review.review_coverage_rate_pct, 100);
  assert.equal(obs.quality_review.fix_forward_count, 2);
  assert.equal(obs.ai_review.available, true);
  assert.equal(obs.ai_review.resolution_rate_pct, 100);
  assert.equal(obs.issues.available, true);
  assert.equal(obs.issues.opened, 1);
  assert.equal(obs.ci_gate.available, true);
  assert.equal(obs.ci_gate.runs, 1);
  assert.ok(!JSON.stringify(ov.value).includes('TOP-SECRET-PR-TITLE-102'));

  // Cross-project isolation: the project admin of 101 cannot read any 102 endpoint.
  for (const tail of [
    'overview?window=7d',
    'trends?window=30d&metric=pr_merged',
    'timeseries?window=30d',
    'compare',
    'drilldown?kind=aging',
  ]) {
    const res = await pAdmin(`/api/repositories/102/pr-metrics/${tail}`);
    assert.equal(res.status, 403, `expected 403 for ${tail}`);
  }
  // Retired export and efficiency-review routes return 404.
  for (const tail of [
    'export?format=csv&window=30d',
    'export?format=json&window=30d',
    'efficiency-review?base_from=2026-12-01T00:00:00Z&base_to=2026-12-15T00:00:00Z&target=pr_opened:increase:absolute:1&initiative=x&owner=y',
  ]) {
    assert.equal((await pAdmin(`/api/repositories/101/pr-metrics/${tail}`)).status, 404, `expected 404 for ${tail}`);
  }
  // Super admin sees 102's own data only.
  const otherOv = await admin('/api/repositories/102/pr-metrics/overview?window=30d');
  assert.equal(otherOv.status, 200);
  assert.equal(otherOv.value.observability.funnel.opened, 2);
  assert.equal(otherOv.value.observability.conflicts.hotspots[0].path, 'secret/path/other-102.ts');

  const trends = await pAdmin('/api/repositories/101/pr-metrics/trends?window=30d&metric=pr_merged');
  assert.equal(trends.status, 200);
  assert.equal(trends.value.bucket, 'week');
  assert.equal(trends.value.metric, 'pr_merged');
  assert.equal(trends.value.definitions_version, defRes.value.definitions_version);
  assert.ok(Array.isArray(trends.value.points));
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/trends?window=30d&metric=nope')).status, 400);
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/trends?bucket=day')).status, 400);

  const compareTo = new Date(now - 1 * 86_400_000).toISOString();
  const compareFrom = new Date(now - 10 * 86_400_000).toISOString();
  const baseTo = compareFrom;
  const baseFrom = new Date(now - 20 * 86_400_000).toISOString();
  const cmp = await pAdmin(`/api/repositories/101/pr-metrics/compare?base_from=${encodeURIComponent(baseFrom)}&base_to=${encodeURIComponent(baseTo)}&compare_from=${encodeURIComponent(compareFrom)}&compare_to=${encodeURIComponent(compareTo)}`);
  assert.equal(cmp.status, 200);
  assert.equal(cmp.value.definitions_version, defRes.value.definitions_version);
  const openedRow = cmp.value.rows.find(r => r.id === 'pr_opened');
  const fixes = cmp.value.rows.find(r => r.id === 'fix_forward_count');
  assert.deepEqual([fixes.base, fixes.compare, fixes.absolute_delta], [0, 1, 1]);
  assert.equal(openedRow.base, 0);
  assert.equal(openedRow.compare, 2);
  for (const id of ['effective_merges_30d', 'cohort_revert_rate_30d']) {
    const row = cmp.value.rows.find(r => r.id === id);
    assert.equal(row.compare, null);
    assert.equal(row.compare_samples, 0);
  }
  assert.equal(openedRow.relative_delta_pct, null);
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/compare?base_from=2026-12-10T00:00:00Z&base_to=2026-12-01T00:00:00Z')).status, 400);
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/compare?base_from=2020-01-01T00:00:00Z&base_to=2026-12-01T00:00:00Z')).status, 400);

  const drillAging = await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=aging&window=30d');
  assert.equal(drillAging.status, 200);
  assert.ok(drillAging.value.items.some(item => item.pr_number === 20 && item.title === 'TOP-SECRET-WIP-TITLE-101'));
  assert.ok(!JSON.stringify(drillAging.value).includes('TOP-SECRET-WIP-TITLE-102'));
  const drillHot = await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=conflict_hotspots');
  assert.equal(drillHot.status, 200);
  assert.equal(drillHot.value.items[0].path, 'secret/path/hot-101.ts');
  const drillFindings = await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=ai_findings');
  assert.equal(drillFindings.status, 200);
  assert.equal(drillFindings.value.available, true);
  assert.equal(drillFindings.value.items.length, 1);
  const drillIssues = await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=issues');
  assert.equal(drillIssues.status, 200);
  assert.equal(drillIssues.value.items[0].title, 'TOP-SECRET-ISSUE-TITLE');
  const drillCi = await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=ci_runs');
  assert.equal(drillCi.status, 200);
  assert.equal(drillCi.value.items.length, 1);
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/drilldown?kind=bad')).status, 400);

  // Public-board projection carries counts only: no titles, logins, paths, finding bodies or task ids.
  const snapshot = await getRepositoryDeliverySnapshot(h.store, '101', { window: '30d', nowMs: now });
  assert.ok(JSON.stringify(snapshot.observability.conflicts.hotspots).includes('secret/path/hot-101.ts'));
  assert.ok(snapshot.observability.wip.oldest.some(item => item.title === 'TOP-SECRET-WIP-TITLE-101'));
  const safe = sanitizeDeliverySnapshotForPublicBoard(snapshot, []);
  assert.ok(safe.observability);
  assert.equal(safe.observability.funnel.opened, 2);
  assert.equal(safe.observability.funnel.throughput_30d.samples, 0);
  assert.equal(snapshot.observability.funnel.throughput_30d.effective, null);
  assert.ok(PR_METRICS_DEFINITIONS.some(d => d.id === 'effective_merges_30d'));
  assert.ok(PR_METRICS_DEFINITIONS.some(d => d.id === 'cohort_revert_rate_30d'));
  assert.equal(safe.observability.conflicts.hotspots_count, 1);
  assert.equal(safe.observability.conflicts.hotspots_available, true);
  assert.equal('hotspots' in safe.observability.conflicts, false);
  assert.equal('oldest' in safe.observability.wip, false);
  assert.equal('fix_forward_count' in safe.observability.quality_review, false);
  assert.equal('short_term_rework_files' in safe.observability.quality_review, false);
  assert.equal(typeof safe.observability.quality_review.short_term_rework_files_count, 'number');
  assert.equal('tasks' in safe.observability.ai_roi, false);
  assert.equal(safe.observability.ai_review.available, true);
  assert.ok(Array.isArray(safe.weekly_trend));
  // The public observability projection is counts/rates only: no nested detail keys may survive.
  const publicKeys = new Set();
  const collectKeys = (value) => {
    if (Array.isArray(value)) { value.forEach(collectKeys); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      publicKeys.add(key);
      collectKeys(child);
    }
  };
  collectKeys(safe.observability);
  for (const forbidden of [
    'title', 'author_login', 'authorLogin', 'path', 'paths', 'hotspots', 'oldest',
    'short_term_rework_files', 'tasks', 'body', 'pr_number', 'issue_number',
  ]) {
    assert.ok(!publicKeys.has(forbidden), `public observability leaked detail key ${forbidden}`);
  }
  const publicText = JSON.stringify(safe);
  for (const secret of [
    'TOP-SECRET-PR-TITLE-101', 'TOP-SECRET-WIP-TITLE-101', 'TOP-SECRET-PR-TITLE-102',
    'secret-author-101', 'secret-wip-101', 'secret/path/hot-101.ts',
    'TOP-SECRET-TASK-ID', 'TOP-SECRET-FINDING-TITLE', 'TOP-SECRET-FINDING-BODY', 'TOP-SECRET-ISSUE-TITLE',
  ]) {
    assert.ok(!publicText.includes(secret), `public board leaked ${secret}`);
  }
});

test('my contributions are scoped to this principal, this repository and confirmed identity evidence', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');
  const login = { username: 'contributor', password: testPassword() };
  const created = await admin('/api/users', 'POST', { ...login, repository_ids: ['101'] });
  const principal = created.value.user.id;
  const me = h.client();
  assert.equal((await me('/api/auth/login', 'POST', login)).status, 200);
  const url = '/api/repositories/101/pr-metrics/my-contributions';
  assert.equal((await me(url.replace('101', '102'))).status, 403);
  const sql = h.store.pg.sql;
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at)
    VALUES('source','101','task.request','completed','PRIVATE',now(),now())`;
  await sql`INSERT INTO task_origins(task_id,project_id,principal_id,source_kind,owner_key,config_revision)
    VALUES('source','101',${principal},'console','owner',1)`;
  await sql`INSERT INTO audit(id,user_id,repository_id,action,resource_id,created_at)
    VALUES('steer',${principal},'101','task.steering','source',now())`;
  await sql`INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id)
    SELECT '101',n,n::text,'55','101','branch','sha',CASE WHEN n < 4 THEN 'source' ELSE 'other' END FROM generate_series(1,5) n`;
  await sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,state,created_at,updated_at,merged_at)
    SELECT '101',n,'merged',now()-interval '65 days',now(),now()-n*interval '15 days' FROM generate_series(1,5) n`;
  await sql`INSERT INTO pr_outcome_attributions(id,repository_id,target_pr_number,outcome_kind,evidence_type,evidence_ref,confidence,detected_at)
    VALUES('r2','101',2,'revert','pr','PRIVATE','manual_confirmed',now()-interval '20 days'),
          ('r3','101',3,'revert','pr','PRIVATE','manual_dismissed',now()-interval '25 days')`;
  await sql`INSERT INTO pr_lifecycle_events(id,repository_id,pr_number,event_type,actor_github_id,external_ref,occurred_at)
    VALUES('ev','101',4,'human_changes_requested','314','PRIVATE',now())`;
  await sql`INSERT INTO review_learnings(id,repository_id,source_pr_number,source_actor_id,status,summary)
    VALUES('lr','101',4,'314','active','PRIVATE'),('other','101',5,'315','active','PRIVATE')`;
  const first = await me(url);
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.deepEqual(first.value.items.map(r => [r.pr_number, r.outcome]), [[3, 'no_revert'], [2, 'reverted'], [1, 'observing']]);
  assert.ok(first.value.items.every(r => r.initiated && r.steered && !r.reviewed && !r.learned));
  await seed(h.store, `INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,
    external_actor,display_name,status,verified_at) VALUES('gh',?,'github','github.com','','','314','person','active',?)`, principal, Date.now());
  const linked = await me(url);
  assert.equal(linked.value.items.length, 4);
  assert.deepEqual(linked.value.items[0], { pr_number: 4, initiated: false, steered: false, reviewed: true, learned: true, outcome: 'no_revert' });
  assert.doesNotMatch(JSON.stringify(linked.value), /PRIVATE|314|source/);
  assert.deepEqual((await admin(url + '?principal_id=' + principal)).value.items, []);
  await seed(h.store, "UPDATE external_identities SET status='revoked' WHERE id='gh'");
  assert.equal((await me(url)).value.items.length, 3);
});
