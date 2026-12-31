import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  csvCell, hoursBetween, pct, pct2, percentile, round1, round2,
} from '../../../../dist/pr-metrics/math.js';
import {
  PR_METRICS_DEFINITIONS, PR_METRICS_DEFINITIONS_VERSION, agingBucket, classifyIssueLabels, isEffectiveAiReviewer,
  isNoiseBot, isNonWorkingHours, isWorkingHours, minutesOfLocalDay,
} from '../../../../dist/pr-metrics/definitions.js';
import {
  computeDeliveryObservability, observabilityDefinitions, observabilityMetricValue,
} from '../../../../dist/pr-metrics/observability.js';
import {
  recomputeIssueLifecycleFromEvents, recordIssueLifecycleEvent, upsertIssueLifecycleMetric,
} from '../../../../dist/pr-metrics/collector.js';
import { PrMetricsBackfillWorker } from '../../../../dist/pr-metrics/backfill.js';
import { readFileSync } from 'node:fs';

test('math helpers: rounding, percentile edges, ratios, hour deltas and CSV injection escaping', () => {
  assert.equal(round1(1.25), 1.3);
  assert.equal(round2(1.005), 1);
  assert.equal(round2(1.234), 1.23);

  assert.equal(percentile([], 50), null);
  assert.equal(percentile([Number.NaN, Number.POSITIVE_INFINITY], 90), null);
  assert.equal(percentile([7], 90), 7);
  assert.equal(percentile([1, 2, 3, 4, 100], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 100], 90), 61.6);
  assert.equal(percentile([10, 20], 0), 10);
  assert.equal(percentile([10, 20], 100), 20);

  assert.equal(pct(0, 0), null);
  assert.equal(pct(1, 3), 33.3);
  assert.equal(pct2(2, 3), 66.67);
  assert.equal(pct(1, Number.NaN), null);
  assert.equal(pct2(-1, 3), -33.33);

  assert.equal(hoursBetween(null, '2026-01-01T00:00:00Z'), null);
  assert.equal(hoursBetween('2026-01-01T00:00:00Z', undefined), null);
  assert.equal(hoursBetween('bad', '2026-01-01T00:00:00Z'), null);
  assert.equal(hoursBetween('2026-01-01T02:00:00Z', '2026-01-01T00:00:00Z'), 0);
  assert.equal(hoursBetween('2026-01-01T00:00:00Z', '2026-01-01T01:30:00Z'), 1.5);

  // RFC 4180 quoting and spreadsheet formula neutralization (only strings are prefixed).
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(undefined), '');
  assert.equal(csvCell(42), '42');
  assert.equal(csvCell(-1.5), '-1.5');
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('a\r\nb'), '"a\r\nb"');
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('+cmd'), "'+cmd");
  assert.equal(csvCell('-cmd'), "'-cmd");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('\tfoo'), "'\tfoo");
  assert.equal(csvCell('=HYPERLINK("http://x","y")'), '"\'=HYPERLINK(""http://x"",""y"")"');
});

test('working hours, UTC+8 timezone boundaries, noise bots, AI reviewers, aging buckets and definition catalogue', () => {
  // 2026-12-21 is a Monday; local time is UTC+8.
  assert.equal(isWorkingHours('2026-12-21T00:59:00Z'), false); // Mon 08:59
  assert.equal(isWorkingHours('2026-12-21T01:00:00Z'), true);  // Mon 09:00
  assert.equal(isWorkingHours('2026-12-21T09:59:00Z'), true);  // Mon 17:59
  assert.equal(isWorkingHours('2026-12-21T10:00:00Z'), false); // Mon 18:00
  assert.equal(isWorkingHours('2026-12-20T16:00:00Z'), false); // Mon 00:00
  assert.equal(isWorkingHours('2026-12-19T02:00:00Z'), false); // Sat 10:00
  assert.equal(isWorkingHours('2026-12-20T02:00:00Z'), false); // Sun 10:00
  assert.equal(isNonWorkingHours('2026-12-21T09:59:00Z'), false);
  assert.equal(isNonWorkingHours('2026-12-21T10:00:00Z'), true);
  assert.equal(isWorkingHours('not-a-date'), false);
  assert.equal(isNonWorkingHours('not-a-date'), true);
  assert.deepEqual(minutesOfLocalDay('2026-12-21T01:00:00Z'), { weekday: 1, minute: 540 });
  assert.equal(minutesOfLocalDay('bad'), null);

  assert.equal(isNoiseBot('dependabot[bot]'), true);
  assert.equal(isNoiseBot(' Renovate[BOT] '), true);
  assert.equal(isNoiseBot('alice'), false);
  assert.equal(isNoiseBot(null), false);
  assert.equal(isEffectiveAiReviewer('launchpad-ai'), true);
  assert.equal(isEffectiveAiReviewer('human-reviewer'), false);

  assert.equal(agingBucket(0), 'lt_24h');
  assert.equal(agingBucket(23.99), 'lt_24h');
  assert.equal(agingBucket(24), 'd1_3');
  assert.equal(agingBucket(72), 'd3_7');
  assert.equal(agingBucket(168), 'gt_7d');

  const defs = observabilityDefinitions();
  assert.equal(defs.definitions_version, PR_METRICS_DEFINITIONS_VERSION);
  assert.equal(defs.metrics.length, PR_METRICS_DEFINITIONS.length);
  assert.ok(defs.metrics.length >= 30);
  assert.equal(new Set(defs.metrics.map(m => m.id)).size, defs.metrics.length);
  for (const m of defs.metrics) {
    assert.ok(m.id && m.label && m.formula, `incomplete definition ${m.id}`);
    assert.ok(['count', 'pct', 'hours', 'rounds', 'per_1k', 'currency'].includes(m.unit));
    assert.ok(['funnel', 'dwell', 'conflict', 'quality', 'review', 'ai_review', 'issue', 'ci_gate', 'ai_roi'].includes(m.category));
  }
});

async function createTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-metrics-obs-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());
  await seed(store,
    "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','Test','bot_account','{}','2026-01-01T00:00:00Z')",
  );
  await seed(store,
    "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/app','owner1','acc1')",
  );
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  return store;
}

test('observability with empty data and missing timestamps reports zero/null without NaN', async (t) => {
  const store = await createTempStore(t);
  const fromIso = '2026-11-01T00:00:00.000Z';
  const toIso = '2026-12-01T00:00:00.000Z';
  const nowMs = Date.parse(toIso);

  const empty = await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs });
  assert.equal(empty.definitions_version, PR_METRICS_DEFINITIONS_VERSION);
  assert.equal(empty.funnel.opened, 0);
  assert.equal(empty.funnel.merged_default, 0);
  assert.equal(empty.funnel.throughput_30d.effective, null);
  assert.equal(empty.funnel.throughput_30d.revert_rate_per_1k, null);
  assert.equal(empty.funnel.closed_unmerged_rate_pct, null);
  assert.equal(empty.wip.open_total, 0);
  assert.equal(empty.dwell.ttfr.samples, 0);
  assert.equal(empty.dwell.ttfr.p50_hours, null);
  assert.equal(empty.conflicts.open_conflict_ratio_pct, null);
  assert.equal(empty.quality_review.review_coverage_rate_pct, null);
  assert.equal(empty.ai_review.available, false);
  assert.equal(empty.ai_review.resolution_rate_pct, null);
  assert.equal(empty.issues.available, false);
  assert.equal(empty.issues.opened, null);
  assert.equal(empty.ci_gate.available, false);
  assert.equal(empty.ci_gate.first_pass_rate_pct, null);
  assert.equal(empty.ai_roi.non_working_share_pct, null);
  assert.ok(empty.notes.length > 0);
  assert.ok(!JSON.stringify(empty).includes('NaN'));

  // Open PR with missing ready/feedback/merged timestamps must not create bogus dwell samples.
  await oldSql(store.pg).run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, target_is_default_branch, is_draft, is_bot_pr,
       author_login, created_at, updated_at, first_effective_feedback_at, ever_conflicted, conflict_count)
     VALUES('101', 900, 'missing optional timestamps', 'open', 1, 0, 0, 'alice', ?, ?, NULL, 0, 0)`,
    fromIso, fromIso,
  );
  const partial = await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs });
  assert.equal(partial.wip.open_total, 1);
  assert.equal(partial.wip.non_draft, 1);
  assert.equal(partial.dwell.ttfr.samples, 0);
  assert.equal(partial.dwell.ttfr.p50_hours, null);
  assert.ok(partial.wip.oldest[0].age_hours >= 0);
  assert.ok(!JSON.stringify(partial).includes('NaN'));
  assert.equal(observabilityMetricValue(empty, 'pr_opened').value, 0);
  assert.equal(observabilityMetricValue(empty, 'ttfr').value, null);
  assert.equal(observabilityMetricValue(empty, 'conflict_hotspot_files').value, null);
  assert.equal(observabilityMetricValue(empty, 'issue_waiting_human').value, null);
  assert.equal(observabilityMetricValue(empty, 'fix_forward_count').value, 0);
  assert.equal(observabilityMetricValue(empty, 'unknown_metric').value, null);
});

test('issue lifecycle recomputation counts reopen, ignores author/noise-bot comments and missing timestamps', async (t) => {
  const store = await createTempStore(t);
  const createdAt = '2026-12-01T01:00:00.000Z';
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 7,
    title: 'Bug',
    state: 'open',
    isBotIssue: false,
    authorGithubId: 'u1',
    authorLogin: 'alice',
    createdAt,
    labels: [],
    updatedAt: createdAt,
  });
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 7, eventType: 'opened', externalRef: 'open', occurredAt: createdAt,
  });
  // Author self-comment and noise bot are not effective responses.
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 7, eventType: 'comment', externalRef: 'self',
    actorGithubId: 'u1', meta: { actor_login: 'alice' }, occurredAt: '2026-12-01T02:00:00.000Z',
  });
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 7, eventType: 'comment', externalRef: 'bot',
    actorGithubId: 'b1', actorIsBot: true, meta: { actor_login: 'dependabot[bot]' }, occurredAt: '2026-12-01T03:00:00.000Z',
  });
  // Human response arrives after reopen; missing timestamps on another event do not crash recomputation.
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 7, eventType: 'reopened', externalRef: 'reopen-1', occurredAt: '2026-12-01T04:00:00.000Z',
  });
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 7, eventType: 'comment', externalRef: 'human',
    actorGithubId: 'u2', meta: { actor_login: 'bob' }, occurredAt: '2026-12-01T05:00:00.000Z',
  });
  await recomputeIssueLifecycleFromEvents(store, '101', 7, '2026-12-02T00:00:00.000Z');

  const row = await oldSql(store.pg).get(
    'SELECT first_effective_response_at, first_response_kind, reopened_count FROM issue_lifecycle_metrics WHERE repository_id=? AND issue_number=?',
    '101', 7,
  );
  assert.equal(row.first_effective_response_at, '2026-12-01T05:00:00.000Z');
  assert.equal(row.first_response_kind, 'human');
  assert.equal(Number(row.reopened_count), 1);

  const obs = await computeDeliveryObservability(store, '101', {
    fromIso: '2026-12-01T00:00:00.000Z',
    toIso: '2026-12-02T00:00:00.000Z',
    nowMs: Date.parse('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(obs.issues.available, true);
  assert.equal(obs.issues.opened, 1);
  assert.equal(obs.issues.ttfr.samples, 1);
  assert.equal(obs.issues.ttfr.p50_hours, 4);
  assert.equal(obs.issues.ttfr.within_30m_pct, 0);
});

test('only count matured default branch merges and deduplicate non-dismissed reverts within 720h', async t => {
  const store = await createTempStore(t);
  const sql = oldSql(store.pg);
  const nowMs = Date.parse('2026-12-01T12:00Z');
  const ago = hours => new Date(nowMs - hours * 3600000).toISOString();
  // First three qualify. The others are immature, at the preceding period boundary or off main.
  for (const [pr, age] of [[1, 720], [2, 721], [3, 722], [4, 719], [5, 888], [6, 750]]) {
    await sql.run(`INSERT INTO pr_lifecycle_metrics
      (repository_id,pr_number,state,target_is_default_branch,created_at,merged_at,updated_at)
      VALUES('101',?,'merged',?,?,?,?)`, pr, pr === 6 ? 0 : 1, ago(age + 1), ago(age), ago(age));
  }
  for (const [ref, pr, age] of [['exact', 1, 0], ['duplicate', 1, 24], ['late', 2, 0], ['dismissed', 3, 1], ['early', 3, 730]]) {
    await sql.run(`INSERT INTO pr_outcome_attributions
      (id,repository_id,target_pr_number,outcome_kind,evidence_type,evidence_ref,confidence,detected_at)
      VALUES(?,'101',?,'revert','pr',?,?,?)`,
      ref, pr, ref, ref === 'dismissed' ? 'manual_dismissed' : 'deterministic', ago(age));
  }
  const obs = await computeDeliveryObservability(store, '101', { fromIso: ago(168), toIso: ago(0), nowMs });
  assert.deepEqual(obs.funnel.throughput_30d, {
    merge_from: ago(888), merge_to: ago(720), samples: 3, effective: 2, reverted: 1, revert_rate_per_1k: 333.33,
  });
  assert.deepEqual(observabilityMetricValue(obs, 'effective_merges_30d'), { value: 2, samples: 3 });
  assert.deepEqual(observabilityMetricValue(obs, 'cohort_revert_rate_30d'), { value: 333.33, samples: 3 });
  const future = await computeDeliveryObservability(store, '101', { fromIso: ago(1), toIso: ago(-1), nowMs });
  assert.equal(future.funnel.throughput_30d.samples, 1);
  assert.equal(future.funnel.throughput_30d.effective, 0);
  assert.equal(future.funnel.throughput_30d.revert_rate_per_1k, 1000);
});

test('issue lifecycle persists labels and splits observability timing into Total / Feature / Bug', async (t) => {
  assert.deepEqual(classifyIssueLabels(['type/feature']), { isFeature: true, isBug: false });
  assert.deepEqual(classifyIssueLabels(['enhancement']), { isFeature: true, isBug: false });
  assert.deepEqual(classifyIssueLabels(['bug']), { isFeature: false, isBug: true });
  assert.deepEqual(classifyIssueLabels(['type/bug', 'priority/high']), { isFeature: false, isBug: true });
  assert.deepEqual(classifyIssueLabels(['documentation']), { isFeature: false, isBug: false });

  const store = await createTempStore(t);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');

  // Issue #1: Feature (closed in 48h, TTFR 4h)
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 1,
    title: 'Add export API',
    state: 'closed',
    isBotIssue: false,
    authorGithubId: 'u1',
    authorLogin: 'alice',
    createdAt: '2026-12-06T00:00:00.000Z',
    closedAt: '2026-12-08T00:00:00.000Z',
    labels: ['type/feature', 'priority/medium'],
    updatedAt: '2026-12-08T00:00:00.000Z',
  });
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 1, eventType: 'comment', externalRef: 'c1',
    actorGithubId: 'u2', meta: { actor_login: 'bob' }, occurredAt: '2026-12-06T04:00:00.000Z',
  });
  await recomputeIssueLifecycleFromEvents(store, '101', 1, '2026-12-08T00:00:00.000Z');

  // Issue #2: Bug (closed in 12h, TTFR 1h)
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 2,
    title: 'Crash on empty input',
    state: 'closed',
    isBotIssue: false,
    authorGithubId: 'u1',
    authorLogin: 'alice',
    createdAt: '2026-12-07T00:00:00.000Z',
    closedAt: '2026-12-07T12:00:00.000Z',
    labels: ['bug'],
    updatedAt: '2026-12-07T12:00:00.000Z',
  });
  await recordIssueLifecycleEvent(store, {
    repositoryId: '101', issueNumber: 2, eventType: 'comment', externalRef: 'c2',
    actorGithubId: 'u2', meta: { actor_login: 'bob' }, occurredAt: '2026-12-07T01:00:00.000Z',
  });
  await recomputeIssueLifecycleFromEvents(store, '101', 2, '2026-12-07T12:00:00.000Z');

  // Issue #3: Open unlabeled/other issue (counted in Total only)
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 3,
    title: 'Question about config',
    state: 'open',
    isBotIssue: false,
    authorGithubId: 'u1',
    authorLogin: 'alice',
    createdAt: '2026-12-09T00:00:00.000Z',
    labels: ['type/question'],
    updatedAt: '2026-12-09T00:00:00.000Z',
  });

  const obs = await computeDeliveryObservability(store, '101', {
    fromIso: '2026-12-03T12:00:00.000Z',
    toIso: '2026-12-10T12:00:00.000Z',
    nowMs,
  });
  assert.equal(obs.issues.available, true);
  assert.equal(obs.issues.opened, 3);
  assert.equal(obs.issues.closed, 2);
  assert.equal(obs.issues.open_backlog, 1);
  assert.equal(obs.issues.close_cycle.p50_hours, 30);
  assert.equal(obs.issues.ttfr.p50_hours, 2.5);

  assert.equal(obs.issues.by_type?.feature.opened, 1);
  assert.equal(obs.issues.by_type?.feature.closed, 1);
  assert.equal(obs.issues.by_type?.feature.close_cycle.p50_hours, 48);
  assert.equal(obs.issues.by_type?.feature.ttfr.p50_hours, 4);

  assert.equal(obs.issues.by_type?.bug.opened, 1);
  assert.equal(obs.issues.by_type?.bug.closed, 1);
  assert.equal(obs.issues.by_type?.bug.close_cycle.p50_hours, 12);
  assert.equal(obs.issues.by_type?.bug.ttfr.p50_hours, 1);

  // Label updates replace persisted labels cleanly (e.g. removing bug label).
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 2,
    title: 'Crash on empty input',
    state: 'closed',
    isBotIssue: false,
    authorGithubId: 'u1',
    authorLogin: 'alice',
    createdAt: '2026-12-07T00:00:00.000Z',
    closedAt: '2026-12-07T12:00:00.000Z',
    labels: ['enhancement'],
    updatedAt: '2026-12-08T01:00:00.000Z',
  });
  const obsAfter = await computeDeliveryObservability(store, '101', {
    fromIso: '2026-12-03T12:00:00.000Z',
    toIso: '2026-12-10T12:00:00.000Z',
    nowMs,
  });
  assert.equal(obsAfter.issues.by_type?.available, true);
  assert.equal(obsAfter.issues.by_type?.label_coverage_pct, 100);
  assert.equal(obsAfter.issues.by_type?.uncollected_count, 0);
  assert.equal(obsAfter.issues.by_type?.bug.opened, 0);
  assert.equal(obsAfter.issues.by_type?.feature.opened, 2);
});

test('pre-upgrade NULL issue labels report unknown (not 0), partial coverage is disclosed, and migration 0121 requeues completed backfill to populate labels', async (t) => {
  const store = await createTempStore(t);
  const sql = oldSql(store.pg);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const fromIso = '2026-12-03T12:00:00.000Z';
  const toIso = '2026-12-10T12:00:00.000Z';

  // Simulate pre-upgrade rows created before 0121 (labels IS NULL) and a previously completed backfill job.
  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, created_at, first_effective_response_at, closed_at, updated_at)
     VALUES ('101', 10, 'Legacy bug issue', 'closed', '2026-12-06T00:00:00.000Z', '2026-12-06T02:00:00.000Z', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
            ('101', 11, 'Legacy feature issue', 'open', '2026-12-08T00:00:00.000Z', '2026-12-08T04:00:00.000Z', NULL, '2026-12-08T04:00:00.000Z')`,
  );
  await sql.run(
    `INSERT INTO pr_metrics_backfill_jobs(repository_id, status, lookback_days, cursor, scanned_prs, attributed_outcomes, next_run_at, started_at, finished_at, updated_at)
     VALUES ('101', 'completed', 180, NULL, 12, 0, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z')`,
    nowMs,
  );

  // 1. Before backfill: Total has real numbers, while by_type is explicitly unavailable with null counts (never 0).
  const beforeObs = await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs });
  assert.equal(beforeObs.issues.available, true);
  assert.equal(beforeObs.issues.opened, 2);
  assert.equal(beforeObs.issues.closed, 1);
  assert.equal(beforeObs.issues.open_backlog, 1);
  assert.equal(beforeObs.issues.by_type?.available, false);
  assert.equal(beforeObs.issues.by_type?.label_coverage_pct, 0);
  assert.equal(beforeObs.issues.by_type?.uncollected_count, 2);
  assert.equal(beforeObs.issues.by_type?.feature.opened, null);
  assert.equal(beforeObs.issues.by_type?.feature.closed, null);
  assert.equal(beforeObs.issues.by_type?.feature.open_backlog, null);
  assert.equal(beforeObs.issues.by_type?.bug.opened, null);
  assert.equal(beforeObs.issues.by_type?.bug.closed, null);
  assert.equal(beforeObs.issues.by_type?.bug.open_backlog, null);

  // 2. Partial coverage: once one issue gets collected labels (even empty []), by_type reports partial coverage cleanly.
  await upsertIssueLifecycleMetric(store, {
    repositoryId: '101',
    issueNumber: 12,
    title: 'Explicitly unlabeled issue',
    state: 'open',
    isBotIssue: false,
    createdAt: '2026-12-09T00:00:00.000Z',
    labels: [],
    updatedAt: '2026-12-09T00:00:00.000Z',
  });
  const partialObs = await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs });
  assert.equal(partialObs.issues.by_type?.available, true);
  assert.equal(partialObs.issues.by_type?.uncollected_count, 2);
  assert.equal(partialObs.issues.by_type?.label_coverage_pct, 33.3);

  // 3. Apply migration 0121's UPDATE statement against the completed backfill job and run PrMetricsBackfillWorker.tick().
  const migrationSql = readFileSync(
    new URL('../../../../db/migrations/control/0121_issue_lifecycle_labels.sql', import.meta.url),
    'utf8',
  );
  const updateIdx = migrationSql.indexOf('UPDATE pr_metrics_backfill_jobs');
  assert.ok(updateIdx >= 0, '0121 migration must include completed backfill requeue UPDATE');
  await store.pg.sql.unsafe(migrationSql.slice(updateIdx));

  const requeued = await sql.get('SELECT status, scanned_prs, attributed_outcomes, started_at, finished_at FROM pr_metrics_backfill_jobs WHERE repository_id=?', '101');
  assert.equal(requeued.status, 'pending');
  assert.equal(requeued.scanned_prs, 0);
  assert.equal(requeued.attributed_outcomes, 0);
  assert.equal(requeued.started_at, null);
  assert.equal(requeued.finished_at, null);

  const worker = new PrMetricsBackfillWorker(store, {
    now: () => nowMs + 60_000,
    githubFactory: (_store, repo) => ({
      defaultBranch: 'main',
      fullName: String(repo.full_name || 'octo/hello'),
      async connect() {},
      async revokeTokens() {},
      async request() { return []; },
      path(suffix = '') { return `/repos/octo/hello${suffix}`; },
      async graphql(query) {
        if (query.includes('BackfillPrMetrics')) {
          return { repository: { defaultBranchRef: { name: 'main' }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
        }
        if (query.includes('BackfillIssueMetrics')) {
          return {
            repository: {
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    number: 10, title: 'Legacy bug issue', state: 'CLOSED',
                    createdAt: '2026-12-06T00:00:00.000Z', closedAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z',
                    author: { __typename: 'User', login: 'alice', databaseId: 1 },
                    labels: { nodes: [{ name: 'type/bug' }] },
                    comments: { nodes: [] },
                    timelineItems: { nodes: [] },
                  },
                  {
                    number: 11, title: 'Legacy feature issue', state: 'OPEN',
                    createdAt: '2026-12-08T00:00:00.000Z', closedAt: null, updatedAt: '2026-12-08T04:00:00.000Z',
                    author: { __typename: 'User', login: 'alice', databaseId: 1 },
                    labels: { nodes: [{ name: 'enhancement' }] },
                    comments: { nodes: [] },
                    timelineItems: { nodes: [] },
                  },
                ],
              },
            },
          };
        }
        return {};
      },
    }),
  });
  const ran = await worker.tick();
  assert.equal(ran, true);
  const doneJob = await sql.get('SELECT status FROM pr_metrics_backfill_jobs WHERE repository_id=?', '101');
  assert.equal(doneJob.status, 'completed');

  // 4. After backfill completes: full 100% label coverage and exact Feature/Bug breakdowns (with unlabeled #12 only in Total).
  const afterObs = await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs });
  assert.equal(afterObs.issues.by_type?.available, true);
  assert.equal(afterObs.issues.by_type?.label_coverage_pct, 100);
  assert.equal(afterObs.issues.by_type?.uncollected_count, 0);
  assert.equal(afterObs.issues.by_type?.bug.opened, 1);
  assert.equal(afterObs.issues.by_type?.bug.closed, 1);
  assert.equal(afterObs.issues.by_type?.bug.close_cycle.p50_hours, 24);
  assert.equal(afterObs.issues.by_type?.feature.opened, 1);
  assert.equal(afterObs.issues.by_type?.feature.open_backlog, 1);
});
