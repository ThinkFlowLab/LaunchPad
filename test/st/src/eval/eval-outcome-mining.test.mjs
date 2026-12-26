import { oldSql } from '../../../../dist/db/old-sql.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { testDatabase } from '../../../fixtures/postgres.mjs';
import { loadMigrations, migrate, migrationsDir } from '../../../../dist/db/migrate.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { evalApi } from '../../../../dist/eval/api.js';
import { scoreEvalTask } from '../../../../dist/eval/scoring.js';
import { HttpError } from '../../../../dist/core/security.js';
import { upsertPrLifecycleMetric } from '../../../../dist/pr-metrics/collector.js';
import { upsertOutcomeAttribution } from '../../../../dist/pr-metrics/attribution.js';

const superAdmin = { id: 'admin-1', role: 'super_admin', repositories: [] };
const projectAdmin = { id: 'padmin-1', role: 'project_admin', repositories: ['repo-1'] };
const SUMMARY_KEYS = ['context', 'created_at', 'created_by', 'id', 'prompt', 'repository_id', 'set_id', 'source', 'source_ref', 'split', 'status', 'tags', 'title'];

function assertNoExpectedKey(value, path = '$') {
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoExpectedKey(item, `${path}[${index}]`));
    return;
  }
  for (const key of Object.keys(value)) {
    assert.notEqual(key, 'expected', `private expected field leaked at ${path}.${key}`);
    assertNoExpectedKey(value[key], `${path}.${key}`);
  }
}

test('PostgreSQL upgrades the 3-source eval_tasks check without losing rows', async t => {
  const { url, drop } = await testDatabase(undefined, { empty: true });
  const sql = postgres(url, { onnotice() {} });
  t.after(async () => { await sql.end(); await drop(); });
  const migrations = loadMigrations(migrationsDir('control'));
  await migrate(sql, migrations.filter(m => m.version < 46));
  await sql`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','a','bot_account','{}','2026-01-01T00:00:00Z')`;
  await sql`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/r','o','acc')`;
  await sql`INSERT INTO eval_sets(id,repository_id,name,description,created_at) VALUES('set-legacy','repo-1','Legacy','', '2026-01-01T00:00:00Z')`;
  await sql`INSERT INTO eval_tasks(id,set_id,repository_id,split,task_key,title,prompt,context,expected,source,created_at)
    VALUES('legacy-task-1','set-legacy','repo-1','train','prompt:abc','Old task','Old prompt','{}','{"keep":true}','manual','2026-01-01T00:00:00Z')`;
  await assert.rejects(sql`UPDATE eval_tasks SET source='outcome'`, { code: '23514' });
  await migrate(sql, migrations);
  const [kept] = await sql`SELECT id, title, expected, source FROM eval_tasks WHERE id='legacy-task-1'`;
  assert.equal(kept.title, 'Old task');
  assert.deepEqual(kept.expected, { keep: true });
  assert.equal(kept.source, 'manual');
  await assert.rejects(sql`UPDATE eval_tasks SET source='other'`, { code: '23514' });
  const migrated = oldSql({ sql });
  await migrated.run(
    `INSERT INTO eval_tasks(id,set_id,repository_id,split,task_key,title,prompt,source,created_at)
     VALUES('new-out-1','set-legacy','repo-1','test','prompt:def','Mined','Prompt 2','outcome','2026-02-01T00:00:00Z')`,
  );
  await migrated.run(
    `INSERT INTO eval_tasks(id,set_id,repository_id,split,task_key,title,prompt,source,created_at)
     VALUES('new-esc-1','set-legacy','repo-1','test','prompt:ghi','Escaped','Prompt 3','outcome_escape','2026-02-02T00:00:00Z')`,
  );
  assert.equal(Number((await migrated.get('SELECT count(*) AS n FROM eval_tasks')).n), 3);
});

test('POST /api/eval/outcome-mining/import mines faults + >=30d safe controls with strict temporal 3-split, expected isolation, and zero model_requests writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-outcome-st-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','a','bot_account','{}','2026-01-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/core','o','acc')");

  const nowIso = '2026-12-12T12:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const daysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();

  // Seed 4 confirmed fault PRs spread across 120d -> 10d ago
  const faultDays = [120, 90, 50, 15];
  for (const [idx, d] of faultDays.entries()) {
    const prNum = 100 + idx;
    await upsertPrLifecycleMetric(store, {
      repositoryId: 'repo-1', prNumber: prNum, title: `feat: fault change ${prNum}`, state: 'merged', isDraft: false,
      baseRef: 'main', defaultBranch: 'main', headRef: `feat/f${prNum}`, headSha: `sha${prNum}`, mergeCommitSha: `m${prNum}`,
      createdAt: daysAgo(d + 1), mergedAt: daysAgo(d), changedFiles: 3, additions: 80, deletions: 10,
      source: 'backfill', updatedAt: daysAgo(d),
    });
    await upsertOutcomeAttribution(store, {
      repositoryId: 'repo-1',
      targetPrNumber: prNum,
      outcomeKind: idx % 2 === 0 ? 'revert' : 'nightly_regression',
      evidenceType: 'manual',
      evidenceRef: `ev:${prNum}`,
      confidence: 'manual_confirmed',
      reason: 'confirmed post-merge fault',
      detectedAt: daysAgo(d - 1),
      reviewedBy: 'admin',
      reviewedAt: daysAgo(d - 1),
    });
  }

  // Seed 1 PR with DISMISSED attribution -> MUST NOT be mined as fault (and since >=30d ago, qualifies as safe)
  await upsertPrLifecycleMetric(store, {
    repositoryId: 'repo-1', prNumber: 150, title: 'feat: dismissed false alarm', state: 'merged', isDraft: false,
    baseRef: 'main', defaultBranch: 'main', headRef: 'feat/150', createdAt: daysAgo(81), mergedAt: daysAgo(80),
    source: 'backfill', updatedAt: daysAgo(80),
  });
  await upsertOutcomeAttribution(store, {
    repositoryId: 'repo-1', targetPrNumber: 150, outcomeKind: 'fix_forward', evidenceType: 'manual', evidenceRef: 'ev:150',
    confidence: 'manual_dismissed', reason: 'not caused by 150', detectedAt: daysAgo(79), reviewedBy: 'admin', reviewedAt: daysAgo(79),
  });

  // Seed 8 safe PRs merged >= 30d ago (eligible safe controls) + 2 recent PRs merged 5d ago (MUST be excluded from safe controls!)
  for (let i = 0; i < 8; i++) {
    const d = 115 - i * 10; // 115d..45d ago
    await upsertPrLifecycleMetric(store, {
      repositoryId: 'repo-1', prNumber: 200 + i, title: `feat: clean change ${i}`, state: 'merged', isDraft: false,
      baseRef: 'main', defaultBranch: 'main', headRef: `feat/s${i}`, createdAt: daysAgo(d + 1), mergedAt: daysAgo(d),
      source: 'backfill', updatedAt: daysAgo(d),
    });
  }
  await upsertPrLifecycleMetric(store, {
    repositoryId: 'repo-1', prNumber: 299, title: 'feat: too recent to be proven safe', state: 'merged', isDraft: false,
    baseRef: 'main', defaultBranch: 'main', headRef: 'feat/recent', createdAt: daysAgo(6), mergedAt: daysAgo(5),
    source: 'backfill', updatedAt: daysAgo(5),
  });

  const callApi = (user, method, path, body = {}) =>
    evalApi(store, user, method, new URL('http://control-plane.test' + path), body);

  // Non-super-admin rejected with 403
  await assert.rejects(
    () => callApi(projectAdmin, 'POST', '/api/eval/outcome-mining/import', { repository_id: 'repo-1', now_iso: nowIso }),
    (err) => err instanceof HttpError && err.status === 403,
  );

  // Super-admin runs outcome mining import (4 faults + 2:1 = 8 safe controls = 12 tasks total)
  const imported = await callApi(superAdmin, 'POST', '/api/eval/outcome-mining/import', {
    repository_id: 'repo-1',
    set_name: 'Outcome Benchmark',
    safe_ratio: 2,
    min_safe_age_days: 30,
    now_iso: nowIso,
  });

  assert.equal(imported.imported, 12);
  assert.equal(imported.skipped_existing, 0);
  assert.equal(imported.counts.fault, 4);
  assert.equal(imported.counts.safe, 8);
  assert.equal(imported.counts.train, 6);
  assert.equal(imported.counts.validation, 3);
  assert.equal(imported.counts.test, 3);

  // Strict chronological temporal boundaries: train_max < val_min <= val_max < test_min
  assert.ok(imported.temporal_boundaries.train_max_merged_at < imported.temporal_boundaries.validation_min_merged_at);
  assert.ok(imported.temporal_boundaries.validation_max_merged_at < imported.temporal_boundaries.test_min_merged_at);

  // Recent PR #299 (<30d old) must NOT be imported as a safe control
  assert.equal(imported.tasks.some(task => task.context.pr_number === 299), false);

  // Private `expected` isolation redline across import echo AND all list endpoints
  assertNoExpectedKey(imported, 'import_response');
  for (const task of imported.tasks) {
    assert.deepEqual(Object.keys(task).sort(), SUMMARY_KEYS);
    assert.equal(task.source, 'outcome');
    // Prompt & context must never leak ground truth
    assert.ok(!JSON.stringify(task.context).includes('ground_truth'));
    assert.ok(!JSON.stringify(task.context).includes('attributions'));
  }

  const listAll = await callApi(superAdmin, 'GET', `/api/eval/sets/${imported.set_id}/tasks`);
  assert.equal(listAll.total, 12);
  assertNoExpectedKey(listAll, 'list_tasks');

  // Detail endpoint carries private `expected` with valid deterministic checks compatible with scoreEvalTask
  const faultTaskSummary = imported.tasks.find(x => x.tags.includes('fault'));
  const safeTaskSummary = imported.tasks.find(x => x.tags.includes('safe'));
  const faultDetail = await callApi(superAdmin, 'GET', `/api/eval/tasks/${faultTaskSummary.id}`);
  const safeDetail = await callApi(superAdmin, 'GET', `/api/eval/tasks/${safeTaskSummary.id}`);
  assert.equal(faultDetail.expected.ground_truth, 'fault');
  assert.equal(safeDetail.expected.ground_truth, 'safe');
  assert.equal(scoreEvalTask(faultDetail.expected, { verdict: 'must_fix' }).passed, true);
  assert.equal(scoreEvalTask(faultDetail.expected, { verdict: 'clean' }).passed, false);
  assert.equal(scoreEvalTask(safeDetail.expected, { verdict: 'clean' }).passed, true);
  assert.equal(scoreEvalTask(safeDetail.expected, { verdict: 'must_fix' }).passed, false);

  // Re-running import into same set is 100% idempotent (0 new, 12 skipped, zero split drift)
  const rerun = await callApi(superAdmin, 'POST', '/api/eval/outcome-mining/import', {
    repository_id: 'repo-1',
    set_id: imported.set_id,
    safe_ratio: 2,
    min_safe_age_days: 30,
    now_iso: nowIso,
  });
  assert.equal(rerun.imported, 0);
  assert.equal(rerun.skipped_existing, 12);

  // Production model_requests zero-write redline
  assert.equal(Number((await oldSql(store.pg).get('SELECT count(*) AS n FROM model_requests')).n), 0);
  assert.equal(Number((await oldSql(store.pg).get('SELECT count(*) AS n FROM eval_run_usage')).n), 0);
});
