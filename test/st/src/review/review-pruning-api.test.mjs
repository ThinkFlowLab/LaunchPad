import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { recordAiReviewMetric } from '../../../../dist/pr-metrics/collector.js';
import { ReviewPruningWorker } from '../../../../dist/review/pruning/worker.js';

const DAY = 86_400_000;

test('review rule pruning S3: telemetry, 90d suggestions, 180d retention/clusters, hotspots, settings, isolation and audits', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await repository(admin, acc.id, '302');
  const db = oldSql(h.store.pg);
  const nowMs = Date.now();
  const daysAgo = (d) => new Date(nowMs - d * DAY).toISOString();

  const projectAdminPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'prune301admin', password: projectAdminPassword, role: 'project_admin', repository_ids: ['301'],
  })).status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'prune301admin', password: projectAdminPassword })).status, 200);
  const outsiderPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'prune302admin', password: outsiderPassword, role: 'project_admin', repository_ids: ['302'],
  })).status, 201);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'prune302admin', password: outsiderPassword })).status, 200);

  // Anonymous and cross-project access are rejected; writes require project config permission.
  assert.equal((await h.client()('/api/repositories/301/review-pruning')).status, 401);
  assert.equal((await outsider('/api/repositories/301/review-pruning')).status, 403);
  assert.equal((await outsider('/api/repositories/301/review-pruning/inspect', 'POST', {})).status, 403);
  assert.equal((await outsider('/api/repositories/301/review-pruning/settings', 'PUT', { hotspot_min_hits: 2 })).status, 403);

  let seq = 0;
  const addFinding = async ({ rule = 'review.logic', path = 'src/a.ts', daysAgo: ago = 5, resolved = false, dismissed = false, repo = '301', pr = 1 }) => {
    seq++;
    await db.run(
      `INSERT INTO pr_ai_review_findings(
         id, repository_id, pr_number, task_id, finding_ref, format, actionable, severity, rule_id, path,
         title, body_excerpt, created_at, resolved_at, dismissed_at)
       VALUES(?, ?, ?, 'task', ?, 'discussion', 1, 'high', ?, ?, 'title', 'body', ?, ?, ?)`,
      `pairf_test_${seq}`, repo, pr, `ref-${seq}`, rule, path, daysAgo(ago),
      resolved ? daysAgo(Math.max(0, ago - 1)) : null, dismissed ? daysAgo(Math.max(0, ago - 1)) : null,
    );
  };
  const addPr = async (prNumber, { state = 'open', ago = 2, highRisk = 0, conflicted = 0, files = [] }) => {
    await db.run(
      `INSERT INTO pr_lifecycle_metrics(
         repository_id, pr_number, title, state, is_high_risk, ever_conflicted, created_at, updated_at)
       VALUES('301', ?, ?, ?, ?, ?, ?, ?)`,
      prNumber, `pr ${prNumber}`, state, highRisk, conflicted, daysAgo(ago), daysAgo(0),
    );
    for (const path of files) {
      await db.run(`INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES('301', ?, ?)`, prNumber, path);
    }
  };

  // 90d rule signals: zero adoption (20), high noise (1/20 adopted, 15/20 dismissed), insufficient (19), healthy (15/20).
  for (let i = 0; i < 20; i++) await addFinding({ rule: 'review.logic', path: `src/rules/logic/f${i}.ts` });
  for (let i = 0; i < 20; i++) await addFinding({ rule: 'review.security', path: `src/rules/security/f${i}.ts`, resolved: i === 0, dismissed: i >= 1 && i <= 15 });
  for (let i = 0; i < 19; i++) await addFinding({ rule: 'review.resource-leak', path: `src/rules/leak/f${i}.ts` });
  for (let i = 0; i < 20; i++) await addFinding({ rule: 'review.performance', path: `src/rules/perf/f${i}.ts`, resolved: i < 15 });
  // Legacy findings without rule_id never contribute to per-rule pruning statistics.
  for (let i = 0; i < 20; i++) await addFinding({ rule: null });
  // Findings older than 180d are archived before raw deletion.
  await addFinding({ rule: 'review.logic', daysAgo: 200, resolved: true });
  await addFinding({ rule: 'review.logic', daysAgo: 200, dismissed: true });
  // Two normalized paths form one 180d defect cluster; a single occurrence does not become a cluster.
  await addFinding({ rule: 'review.concurrency', path: 'src\\a.ts', daysAgo: 10 });
  await addFinding({ rule: 'review.concurrency', path: './SRC/A.ts', daysAgo: 8 });
  await addFinding({ rule: 'review.api-compat', path: 'src/b.ts', daysAgo: 9 });
  await addFinding({ rule: 'review.api-compat', path: 'src/b.ts', daysAgo: 7 });
  await addFinding({ rule: 'review.error-handling', path: 'src/c.ts', daysAgo: 6 });

  // 30d hotspots: three open risk PRs touch src/hot (>=3 hits), four open PRs in total touch it (>=3 concurrency).
  await addPr(101, { highRisk: 1, conflicted: 1, files: ['src/hot/a.ts'] });
  await addPr(102, { highRisk: 1, conflicted: 0, files: ['src/hot/b.ts'] });
  await addPr(103, { highRisk: 0, conflicted: 1, files: ['src/hot/c.ts'] });
  await addPr(104, { files: ['src/hot/z.ts'] });
  await addPr(105, { highRisk: 1, files: ['src/cool/a.ts'] });
  await addPr(106, { conflicted: 1, files: ['src/cool/b.ts'] });

  // Publication telemetry writes rule_id and path into the existing findings table.
  await recordAiReviewMetric(h.store, {
    repositoryId: '301', prNumber: 101, taskId: 'tel-task', verdict: 'must_fix',
    files: ['src/perf.ts'],
    findings: [{ ref: 'finding:F1', id: 'F1', format: 'discussion', actionable: true, severity: 'high', rule_id: 'review.performance', path: 'src/perf.ts', title: 'slow', body: 'slow path' }],
  });
  const telemetry = await db.get(`SELECT rule_id, path FROM pr_ai_review_findings WHERE repository_id='301' AND finding_ref='finding:F1'`);
  assert.deepEqual(telemetry, { rule_id: 'review.performance', path: 'src/perf.ts' });

  const modelRequestsBefore = Number((await db.get('SELECT count(*) AS n FROM model_requests')).n);
  const before = await pAdmin('/api/repositories/301/review-pruning');
  assert.equal(before.status, 200);
  assert.equal(before.value.settings.hotspot_window_days, 30);
  assert.equal(before.value.min_exposures, 20);
  assert.equal(before.value.legacy_untagged_findings, 20);
  assert.deepEqual(before.value.suggestions.map(item => item.rule_id).sort(), ['review.logic', 'review.security']);
  assert.equal(before.value.clusters.length, 0);
  assert.equal(before.value.hotspots.length, 1);
  assert.equal(Number((await db.get("SELECT count(*) AS n FROM channel_event_feed WHERE project_id=? AND event_type IN ('review.pruning.suggested','review.hotspot.concurrency')", '301')).n), 0);

  const inspected = await pAdmin('/api/repositories/301/review-pruning/inspect', 'POST', {});
  assert.equal(inspected.status, 201);
  assert.deepEqual(inspected.value.suggestions.map(item => [item.rule_id, item.suggestion]).sort(), [
    ['review.logic', 'zero_adoption'],
    ['review.security', 'high_noise'],
  ]);
  const insufficient = inspected.value.rules.find(item => item.rule_id === 'review.resource-leak');
  assert.equal(insufficient.status, 'insufficient_data');
  assert.equal(insufficient.exposures, 19);
  assert.equal(inspected.value.rules.find(item => item.rule_id === 'review.performance').suggestion, null);
  assert.equal(inspected.value.rules.some(item => item.rule_id === 'review.none'), false);
  assert.equal(inspected.value.legacy_untagged_findings, 20);
  assert.equal(inspected.value.archived.findings, 2);
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM pr_ai_review_findings WHERE repository_id=? AND created_at < ?', '301', daysAgo(181))).n), 0);
  const rollup = await db.get(`SELECT exposures, adopted, dismissed FROM review_rule_rollups WHERE repository_id='301' AND rule_id='review.logic'`);
  assert.deepEqual(rollup, { exposures: 2, adopted: 1, dismissed: 1 });

  assert.equal(inspected.value.clusters.length, 2);
  const concurrencyCluster = inspected.value.clusters.find(item => item.rule_id === 'review.concurrency');
  assert.equal(concurrencyCluster.occurrences, 2);
  assert.equal(concurrencyCluster.normalized_path, 'src/a.ts');
  assert.equal(concurrencyCluster.category, 'concurrency');
  assert.equal(concurrencyCluster.status, 'pending');
  assert.equal(inspected.value.clusters.some(item => item.rule_id === 'review.error-handling'), false);

  assert.equal(inspected.value.hotspots.length, 1);
  assert.equal(inspected.value.hotspots[0].directory, 'src/hot');
  assert.equal(inspected.value.hotspots[0].hits, 3);
  assert.equal(inspected.value.hotspots[0].concurrent_open_prs, 4);
  assert.equal(inspected.value.hotspots[0].alert, true);
  assert.equal(inspected.value.alerts_emitted, 3);
  const events = await h.store.pg.sql`SELECT event_type AS type, payload FROM channel_event_feed WHERE project_id='301' AND event_type IN ('review.pruning.suggested','review.hotspot.concurrency') ORDER BY event_type`;
  assert.deepEqual(events.map(row => String(row.type)), ['review.hotspot.concurrency', 'review.pruning.suggested', 'review.pruning.suggested']);
  assert.match(JSON.parse(String(events[0].payload)).directory, /^src\/hot$/);
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM model_requests')).n), modelRequestsBefore);

  // The same signature in a second repository gets its own cluster id and does not collide on the global primary key.
  await addFinding({ rule: 'review.concurrency', path: 'src/a.ts', daysAgo: 4, repo: '302' });
  await addFinding({ rule: 'review.concurrency', path: 'SRC\\A.ts', daysAgo: 3, repo: '302' });
  const inspected302 = await outsider('/api/repositories/302/review-pruning/inspect', 'POST', {});
  assert.equal(inspected302.status, 201);
  assert.equal(inspected302.value.clusters.length, 1);
  assert.equal(inspected302.value.clusters[0].rule_id, 'review.concurrency');
  assert.equal(inspected302.value.clusters[0].normalized_path, 'src/a.ts');
  assert.notEqual(inspected302.value.clusters[0].id, concurrencyCluster.id);
  const persistAgain302 = await outsider('/api/repositories/302/review-pruning/inspect', 'POST', {});
  assert.equal(persistAgain302.status, 201);
  assert.equal(persistAgain302.value.clusters[0].id, inspected302.value.clusters[0].id);

  // Malformed percent-encoding in a cluster id is rejected as invalid input rather than a 500.
  const malformed = await pAdmin('/api/repositories/301/review-pruning/clusters/%zz/confirm', 'POST', { reason: 'bad id' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.value.error, 'review_pruning_invalid_input');

  // A repeated same-day inspection emits no duplicate notifications.
  const repeat = await pAdmin('/api/repositories/301/review-pruning/inspect', 'POST', {});
  assert.equal(repeat.status, 201);
  assert.equal(repeat.value.alerts_emitted, 0);
  assert.equal(Number((await db.get("SELECT count(*) AS n FROM channel_event_feed WHERE project_id=? AND event_type IN ('review.pruning.suggested','review.hotspot.concurrency')", '301')).n), 3);

  // Cluster confirm/dismiss require a reason and audit; resolutions cannot be changed twice.
  const apiCompatCluster = inspected.value.clusters.find(item => item.rule_id === 'review.api-compat');
  const missingReason = await pAdmin(`/api/repositories/301/review-pruning/clusters/${concurrencyCluster.id}/confirm`, 'POST', {});
  assert.equal(missingReason.status, 400);
  const confirmed = await pAdmin(`/api/repositories/301/review-pruning/clusters/${concurrencyCluster.id}/confirm`, 'POST', { reason: 'Add a lock-order regression check' });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.value.cluster.status, 'confirmed');
  assert.ok(confirmed.value.cluster.resolved_by);
  assert.equal(confirmed.value.cluster.reason, 'Add a lock-order regression check');
  const twice = await pAdmin(`/api/repositories/301/review-pruning/clusters/${concurrencyCluster.id}/dismiss`, 'POST', { reason: 'later' });
  assert.equal(twice.status, 409);
  assert.equal(twice.value.error, 'review_pruning_cluster_already_resolved');
  const dismissed = await pAdmin(`/api/repositories/301/review-pruning/clusters/${apiCompatCluster.id}/dismiss`, 'POST', { reason: 'Already covered by an existing check' });
  assert.equal(dismissed.status, 201);
  assert.equal(dismissed.value.cluster.status, 'dismissed');
  const unknownCluster = await pAdmin('/api/repositories/301/review-pruning/clusters/rdc_missing/dismiss', 'POST', { reason: 'nope' });
  assert.equal(unknownCluster.status, 404);

  // Settings validation and repository-scoped updates, written with audit.
  assert.equal((await pAdmin('/api/repositories/301/review-pruning/settings', 'PUT', { hotspot_min_hits: 0 })).status, 400);
  assert.equal((await pAdmin('/api/repositories/301/review-pruning/settings', 'PUT', { nope: 1 })).status, 400);
  const saved = await pAdmin('/api/repositories/301/review-pruning/settings', 'PUT', { hotspot_min_hits: 4, hotspot_top_n: 2 });
  assert.equal(saved.status, 200);
  assert.equal(saved.value.settings.hotspot_min_hits, 4);
  assert.equal(saved.value.settings.hotspot_top_n, 2);
  const afterSettings = await pAdmin('/api/repositories/301/review-pruning/inspect', 'POST', {});
  assert.equal(afterSettings.value.hotspots.length, 0);
  assert.equal(afterSettings.value.alerts_emitted, 0);

  await h.store.auditWritten();
  const actions = (await h.store.pg.sql`SELECT action FROM audit WHERE repository_id='301'`).map(row => String(row.action));
  for (const action of ['review.pruning.inspected', 'review.pruning.settings_updated', 'review.pruning.cluster_confirmed', 'review.pruning.cluster_dismissed']) {
    assert.ok(actions.includes(action), `missing audit ${action}`);
  }

  // The daily worker runs the same idempotent inspection for every repository.
  const worker = new ReviewPruningWorker(h.store, { now: () => new Date(nowMs) });
  await worker.tick();
  assert.equal(Number((await db.get("SELECT count(*) AS n FROM channel_event_feed WHERE project_id=? AND event_type IN ('review.pruning.suggested','review.hotspot.concurrency')", '301')).n), 3);
});
