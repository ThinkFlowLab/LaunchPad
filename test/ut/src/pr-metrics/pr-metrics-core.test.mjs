import { oldSql } from '../../../../dist/db/old-sql.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  classifyHighRiskHeuristic,
  parseFixForwardSignals,
  parseIncidentIssueSignals,
  parseRevertSignals,
  upsertOutcomeAttribution,
} from '../../../../dist/pr-metrics/attribution.js';
import {
  computeReleaseOverdueDays,
  parseScheduledWorkflowFromYaml,
  recordMainBranchCiResult,
  recordNightlyWorkflowRun,
  recordReleasePublished,
} from '../../../../dist/pr-metrics/nightly-release.js';
import {
  collectPrMetricsWebhook,
  recordAiReviewMetric,
  upsertPrLifecycleMetric,
} from '../../../../dist/pr-metrics/collector.js';
import {
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  inferBackfillPauseReason,
  percentile,
  sanitizeDeliverySnapshotForPublicBoard,
} from '../../../../dist/pr-metrics/snapshot.js';
import { updateDeliveryMetricsSettings } from '../../../../dist/pr-metrics/storage.js';

async function createTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-metrics-ut-'));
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

test('pure parsers: revert, nested re-revert, fix-forward, incident issue, high-risk heuristic, scheduled YAML, percentile', () => {
  // Deterministic revert signals
  const rev1 = parseRevertSignals('Revert "feat: add oauth login (#42)"', 'This reverts commit abcdef1234567890.');
  assert.equal(rev1.isRevert, true);
  assert.deepEqual(rev1.revertedPrNumbers, [42]);
  assert.deepEqual(rev1.revertedCommitShas, ['abcdef1234567890']);

  // Double revert (re-apply) must NOT be miscounted as a revert
  const reApply = parseRevertSignals('Revert "Revert "feat: add oauth login (#42)""', '');
  assert.equal(reApply.isRevert, false);

  const revUrl = parseRevertSignals('Rollback broken change', 'Reverts https://github.com/acme/app/pull/77');
  assert.equal(revUrl.isRevert, true);
  assert.deepEqual(revUrl.revertedPrNumbers, [77]);

  // Fix-forward signals
  assert.deepEqual(parseFixForwardSignals('fix: regression from #55', ''), [55]);
  assert.deepEqual(parseFixForwardSignals('hotfix: follow-up fix for PR #88', '', ['regression']), [88]);
  assert.deepEqual(parseFixForwardSignals('chore: tidy comments', 'no refs'), []);

  // Incident issue signals
  assert.deepEqual(parseIncidentIssueSignals('Outage in prod', 'Caused by #91', ['incident']), [91]);

  // High-risk heuristic
  const hrWf = classifyHighRiskHeuristic({ files: ['.github/workflows/ci.yml', 'src/index.ts'] });
  assert.equal(hrWf.isHighRisk, true);
  assert.ok(hrWf.reasons.some(r => r.includes('CI/工作流配置')));

  const hrAuth = classifyHighRiskHeuristic({ files: ['src/auth/oauth.ts'] });
  assert.equal(hrAuth.isHighRisk, true);

  const hrCustom = classifyHighRiskHeuristic({ files: ['src/billing/charge.ts'], customPatterns: ['^src/billing/'] });
  assert.equal(hrCustom.isHighRisk, true);

  const hrNormal = classifyHighRiskHeuristic({ files: ['src/ui/button.ts', 'README.md'] });
  assert.equal(hrNormal.isHighRisk, false);

  // Scheduled workflow YAML parsing
  const parsedYaml = parseScheduledWorkflowFromYaml(
    '.github/workflows/nightly.yml',
    'name: Nightly E2E\non:\n  schedule:\n    - cron: "0 16 * * *"\n  workflow_dispatch:\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
  );
  assert.ok(parsedYaml);
  assert.equal(parsedYaml.workflow_name, 'Nightly E2E');
  assert.deepEqual(parsedYaml.crons, ['0 16 * * *']);
  assert.equal(parseScheduledWorkflowFromYaml('.github/workflows/pr.yml', 'name: PR\non: [pull_request]\n'), null);

  // Percentile math
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 90), 10);
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 90), 46);
});

test('default-branch filter, non-author formal approval rules (exclude self/COMMENTED/DISMISSED), review rounds, and velocity P50/P90', async (t) => {
  const store = await createTempStore(t);
  const baseNow = Date.parse('2026-12-12T12:00:00.000Z');
  const h = (offsetHours) => new Date(baseNow - offsetHours * 3_600_000).toISOString();

  // PR #1: merged to default branch (main), 10h merge duration, author self-approve ignored, COMMENTED ignored, human APPROVED counted, 2 review rounds
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'opened',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 1, title: 'feat: core feature', state: 'open', draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1a' },
      created_at: h(20), updated_at: h(20), changed_files: 3, additions: 120, deletions: 20,
    },
  }, 'del-1-open', Date.parse(h(20)));

  // Author self-approval (MUST be excluded)
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    repository: { default_branch: 'main' },
    pull_request: { number: 1, base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1a' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5001, state: 'approved', submitted_at: h(19), user: { id: 1001, login: 'alice', type: 'User' }, body: 'self' },
  }, 'del-1-self-appr', Date.parse(h(19)));

  // Non-author COMMENTED (MUST NOT count as formal approval; triggers round 1 when followed by synchronize)
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    repository: { default_branch: 'main' },
    pull_request: { number: 1, base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1a' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5002, state: 'commented', submitted_at: h(18), user: { id: 1002, login: 'bob', type: 'User' }, body: 'please rename var' },
  }, 'del-1-comment', Date.parse(h(18)));

  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'synchronize',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 1, title: 'feat: core feature', state: 'open', draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1b' },
      created_at: h(20), updated_at: h(17),
    },
  }, 'del-1-sync1', Date.parse(h(17)));

  // AI review must_fix -> synchronize = round 2
  await recordAiReviewMetric(store, { repositoryId: '101', prNumber: 1, taskId: 'task-rev-1', headSha: 'sha1b', verdict: 'must_fix', occurredAt: h(16) });
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'synchronize',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 1, title: 'feat: core feature', state: 'open', draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1c' },
      created_at: h(20), updated_at: h(15),
    },
  }, 'del-1-sync2', Date.parse(h(15)));

  // Non-author human APPROVED (wait for approval = 6h: h(20) -> h(14))
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    repository: { default_branch: 'main' },
    pull_request: { number: 1, base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1c' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5003, state: 'approved', submitted_at: h(14), user: { id: 1002, login: 'bob', type: 'User' }, body: 'LGTM' },
  }, 'del-1-appr', Date.parse(h(14)));

  // Merged at h(10) -> merge duration = 10h
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'closed',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 1, title: 'feat: core feature', state: 'closed', merged: true, draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/core', sha: 'sha1c' }, merge_commit_sha: 'merge1111111',
      created_at: h(20), updated_at: h(10), merged_at: h(10), closed_at: h(10),
    },
  }, 'del-1-merge', Date.parse(h(10)));

  // PR #2: merged to default branch, ONLY bot formal APPROVED, 80h duration (pushes P90 > 72h!)
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'opened',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 2, title: 'chore: refactor parser', state: 'open', draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'chore/parser', sha: 'sha2a' },
      created_at: h(90), updated_at: h(90), changed_files: 6, additions: 250, deletions: 50,
    },
  }, 'del-2-open', Date.parse(h(90)));
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    repository: { default_branch: 'main' },
    pull_request: { number: 2, base: { ref: 'main' }, head: { ref: 'chore/parser', sha: 'sha2a' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5010, state: 'approved', submitted_at: h(80), user: { id: 9001, login: 'launchpad[bot]', type: 'Bot' }, body: 'Approved' },
  }, 'del-2-bot-appr', Date.parse(h(80)));
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'closed',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 2, title: 'chore: refactor parser', state: 'closed', merged: true, draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'chore/parser', sha: 'sha2a' }, merge_commit_sha: 'merge2222222',
      created_at: h(90), updated_at: h(10), merged_at: h(10), closed_at: h(10),
    },
  }, 'del-2-merge', Date.parse(h(10)));

  // PR #3: merged to default branch, APPROVED then DISMISSED (MUST NOT count as formal approved!)
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'opened',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 3, title: 'docs: update readme', state: 'open', draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'docs/readme', sha: 'sha3a' },
      created_at: h(30), updated_at: h(30), changed_files: 1, additions: 10, deletions: 2,
    },
  }, 'del-3-open', Date.parse(h(30)));
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    repository: { default_branch: 'main' },
    pull_request: { number: 3, base: { ref: 'main' }, head: { ref: 'docs/readme', sha: 'sha3a' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5020, state: 'approved', submitted_at: h(28), user: { id: 1003, login: 'carol', type: 'User' }, body: 'ok' },
  }, 'del-3-appr', Date.parse(h(28)));
  await collectPrMetricsWebhook(store, '101', 'pull_request_review', {
    action: 'dismissed',
    repository: { default_branch: 'main' },
    pull_request: { number: 3, base: { ref: 'main' }, head: { ref: 'docs/readme', sha: 'sha3a' }, user: { id: 1001, login: 'alice', type: 'User' } },
    review: { id: 5020, state: 'dismissed', submitted_at: h(28), user: { id: 1003, login: 'carol', type: 'User' }, body: 'stale' },
  }, 'del-3-dismiss', Date.parse(h(26)));
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'closed',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 3, title: 'docs: update readme', state: 'closed', merged: true, draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'docs/readme', sha: 'sha3a' }, merge_commit_sha: 'merge3333333',
      created_at: h(30), updated_at: h(20), merged_at: h(20), closed_at: h(20),
    },
  }, 'del-3-merge', Date.parse(h(20)));

  // PR #4: merged to a NON-default feature/handoff branch (MUST be excluded from default-branch velocity & approval stats!)
  await collectPrMetricsWebhook(store, '101', 'pull_request', {
    action: 'closed',
    repository: { default_branch: 'main' },
    pull_request: {
      number: 4, title: 'wip: handoff slice', state: 'closed', merged: true, draft: false,
      user: { id: 1001, login: 'alice', type: 'User' },
      base: { ref: 'handoff/sprint-1' }, head: { ref: 'feat/part1', sha: 'sha4a' },
      created_at: h(200), updated_at: h(5), merged_at: h(5), closed_at: h(5),
    },
  }, 'del-4-handoff', Date.parse(h(5)));

  const snap = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs: baseNow });
  // Only PRs #1, #2, #3 targeted main; PR #4 targeting handoff/sprint-1 excluded!
  assert.equal(snap.velocity.merged_7d_count, 3);
  assert.equal(snap.velocity.merge_time_p50_hours, 10); // sorted [10, 10, 80] -> median 10
  assert.equal(snap.velocity.merge_time_p90_hours, 66); // linear interp 0.9*(3-1)=1.8 -> 10 + 0.8*70 = 66
  assert.equal(snap.velocity.breached, false);

  // Lower target P90 to 48h -> triggers breach!
  await updateDeliveryMetricsSettings(store, '101', { merge_p90_target_hours: 48 });
  const snapTight = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs: baseNow });
  assert.equal(snapTight.velocity.breached, true);
  assert.ok(snapTight.breaches.some(b => b.code === 'merge_p90_exceeded'));

  // Review rounds: PR #1 had 2 rounds, PR #2 had 0, PR #3 had 0 -> P95 = 1.8
  assert.equal(snap.velocity.review_rounds_p95, 1.8);
  // Wait for approval P50: PR #1 waited 6h, PR #2 waited 10h -> median 8h
  assert.equal(snap.velocity.wait_for_approval_p50_hours, 8);

  // Non-author formal approval breakdown: PR #1 (human), PR #2 (AI), PR #3 (dismissed -> NOT approved!)
  assert.equal(snap.formal_approval.report_only, true);
  assert.equal(snap.formal_approval.merged_7d_count, 3);
  assert.equal(snap.formal_approval.formal_approved_7d_count, 2);
  assert.equal(snap.formal_approval.human_approved_7d_count, 1);
  assert.equal(snap.formal_approval.ai_approved_7d_count, 1);
  assert.equal(snap.formal_approval.formal_approved_7d_rate_pct, 66.7);
});

test('multi-nightly workflows (7d pass rate / streak>=2 / >36h gap / <6d under-run), release overdue >2d, main CI red >2h, guardrails & sanitization', async (t) => {
  const store = await createTempStore(t);
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');
  const dayAgo = (days, extraHours = 0) => new Date(nowMs - (days * 24 + extraHours) * 3_600_000).toISOString();

  // Configure release cadence 7d, last release 10 days ago => 3d overdue (>2d breached!)
  await updateDeliveryMetricsSettings(store, '101', {
    default_branch: 'main',
    release_cadence_days: 7,
    high_risk_sla_hours: 24,
    conflict_ratio_target_pct: 20,
    main_ci_red_sla_hours: 2,
  });
  await recordReleasePublished(store, '101', { tagName: 'v1.2.0', publishedAt: dayAgo(10) }, nowMs);
  assert.equal(computeReleaseOverdueDays({ release_cadence_days: 7, next_planned_release_at: null, last_release_at: dayAgo(10) }, nowMs), 3);

  // Nightly 1 (primary): ran 6 days in last 7d, last 2 consecutive failures => consecutive_failures >= 2 breached!
  for (let d = 5; d >= 2; d--) {
    await recordNightlyWorkflowRun(store, '101', {
      workflowPath: '.github/workflows/nightly.yml',
      workflowName: 'Nightly Core',
      runId: 100 + d,
      event: 'schedule',
      headBranch: 'main',
      headSha: `sha-ok-${d}`,
      conclusion: 'success',
      occurredAt: dayAgo(d, 2),
    }, nowMs);
  }
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/nightly.yml',
    workflowName: 'Nightly Core',
    runId: 201,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-fail-1',
    conclusion: 'failure',
    occurredAt: dayAgo(1, 2),
  }, nowMs);
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/nightly.yml',
    workflowName: 'Nightly Core',
    runId: 202,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-fail-2',
    conclusion: 'failure',
    occurredAt: dayAgo(0, 4),
  }, nowMs);

  // Nightly 2 (secondary): last run 40h ago and only 2 distinct days in 7d => stale_gap (>36h) AND under_run (<6d) breached!
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/nightly-e2e.yml',
    workflowName: 'Nightly E2E',
    runId: 301,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-e2e-1',
    conclusion: 'success',
    occurredAt: dayAgo(4),
  }, nowMs);
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/nightly-e2e.yml',
    workflowName: 'Nightly E2E',
    runId: 302,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-e2e-2',
    conclusion: 'success',
    occurredAt: dayAgo(0, 40),
  }, nowMs);

  // Main CI red for 3.5 hours (> 2h breached!)
  await recordMainBranchCiResult(store, '101', {
    workflowKey: '.github/workflows/checks.yml',
    workflowName: 'Checks',
    event: 'push',
    headBranch: 'main',
    headSha: 'badsha1',
    conclusion: 'failure',
    concludedAt: dayAgo(0, 3.5),
    defaultBranch: 'main',
  }, nowMs);
  // Schedule event must NOT affect main CI clock
  await recordMainBranchCiResult(store, '101', {
    workflowKey: '.github/workflows/checks.yml',
    workflowName: 'Checks',
    event: 'schedule',
    headBranch: 'main',
    headSha: 'oksha',
    conclusion: 'success',
    concludedAt: dayAgo(0, 1),
    defaultBranch: 'main',
  }, nowMs);

  // Open non-draft PRs: 1 high-risk stale (30h) + conflicted, 1 normal clean => 50% conflict (>20% breached!)
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 50, title: 'ci: rotate workflow', state: 'open', isDraft: false,
    authorLogin: 'secret-internal-dev', baseRef: 'main', defaultBranch: 'main', headRef: 'ci/rot',
    mergeableState: 'dirty', createdAt: dayAgo(0, 30), readyForReviewAt: dayAgo(0, 30),
    files: ['.github/workflows/release.yml'], source: 'webhook', updatedAt: dayAgo(0, 1),
  });
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 51, title: 'docs: typo', state: 'open', isDraft: false,
    authorLogin: 'dev2', baseRef: 'main', defaultBranch: 'main', headRef: 'docs/t',
    mergeableState: 'clean', createdAt: dayAgo(0, 5), readyForReviewAt: dayAgo(0, 5),
    files: ['README.md'], source: 'webhook', updatedAt: dayAgo(0, 1),
  });
  // Draft PR must be excluded from open guardrails
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 52, title: 'wip: auth draft', state: 'open', isDraft: true,
    baseRef: 'main', defaultBranch: 'main', headRef: 'wip/auth',
    mergeableState: 'dirty', createdAt: dayAgo(3), files: ['src/auth/token.ts'], source: 'webhook', updatedAt: dayAgo(0, 1),
  });

  // Historical baseline + 7d revert & fix-forward + dismiss flow
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 10, title: 'feat: base pr', state: 'merged', isDraft: false,
    baseRef: 'main', defaultBranch: 'main', headRef: 'feat/base', mergeCommitSha: 'aaaa1111bbbb2222',
    createdAt: dayAgo(3, 5), mergedAt: dayAgo(3), source: 'webhook', updatedAt: dayAgo(3),
  });
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 11, title: 'Revert "feat: base pr (#10)"', body: 'This reverts commit aaaa1111bbbb2222',
    state: 'merged', isDraft: false, baseRef: 'main', defaultBranch: 'main', headRef: 'revert-10',
    createdAt: dayAgo(2, 2), mergedAt: dayAgo(2), source: 'webhook', updatedAt: dayAgo(2),
  });
  await upsertPrLifecycleMetric(store, {
    repositoryId: '101', prNumber: 12, title: 'fix: regression from #10', state: 'merged', isDraft: false,
    baseRef: 'main', defaultBranch: 'main', headRef: 'fix-10',
    createdAt: dayAgo(1, 2), mergedAt: dayAgo(1), source: 'webhook', updatedAt: dayAgo(1),
  });

  const snap = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs });
  assert.equal(snap.health_status, 'breached');
  assert.equal(snap.quality.reverts_7d_count, 1);
  assert.equal(snap.quality.fix_forward_30d_count, 1);
  assert.equal(snap.quality.attention, true);

  // Nightly assertions
  assert.equal(snap.nightly.workflows.length, 2);
  const nCore = snap.nightly.workflows.find(w => w.workflow_path === '.github/workflows/nightly.yml');
  const nE2e = snap.nightly.workflows.find(w => w.workflow_path === '.github/workflows/nightly-e2e.yml');
  assert.equal(nCore.is_primary, true);
  assert.equal(nCore.runs_7d_total, 6);
  assert.equal(nCore.runs_7d_passed, 4);
  assert.equal(nCore.consecutive_failures, 2);
  assert.equal(nCore.consecutive_failures_breached, true);
  assert.equal(nCore.stale_gap_breached, false);
  assert.equal(nCore.under_run_7d_breached, false);

  assert.equal(nE2e.stale_gap_breached, true);
  assert.equal(nE2e.under_run_7d_breached, true);
  assert.equal(nE2e.distinct_days_7d, 2);

  // Release & guardrails assertions
  assert.equal(snap.release.breached, true);
  assert.equal(snap.release.overdue_days, 3);
  assert.equal(snap.guardrails.high_risk_stale.count, 1);
  assert.deepEqual(snap.guardrails.high_risk_stale.pr_numbers, [50]);
  assert.equal(snap.guardrails.open_conflicts.open_non_draft_count, 2);
  assert.equal(snap.guardrails.open_conflicts.conflicted_count, 1);
  assert.equal(snap.guardrails.open_conflicts.conflict_ratio_pct, 50);
  assert.equal(snap.guardrails.open_conflicts.breached, true);
  assert.equal(snap.guardrails.main_ci.status, 'broken');
  assert.equal(snap.guardrails.main_ci.red_duration_hours, 3.5);
  assert.equal(snap.guardrails.main_ci.breached, true);

  // Dismissed fix_forward attribution is excluded from fix_forward_30d_count immediately
  const ffRow = await oldSql(store.pg).get("SELECT target_pr_number, evidence_type, evidence_ref, detected_at FROM pr_outcome_attributions WHERE repository_id='101' AND outcome_kind='fix_forward'");
  assert.ok(ffRow);
  await upsertOutcomeAttribution(store, {
    repositoryId: '101',
    targetPrNumber: Number(ffRow.target_pr_number),
    outcomeKind: 'fix_forward',
    evidenceType: String(ffRow.evidence_type),
    evidenceRef: String(ffRow.evidence_ref),
    confidence: 'manual_dismissed',
    reason: 'false positive',
    detectedAt: String(ffRow.detected_at),
    reviewedBy: 'admin',
    reviewedAt: String(ffRow.detected_at),
  });
  const afterDismiss = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs });
  assert.equal(afterDismiss.quality.fix_forward_30d_count, 0);

  // Recovery of Main CI resets red duration to 0
  await recordMainBranchCiResult(store, '101', {
    workflowKey: '.github/workflows/checks.yml',
    workflowName: 'Checks',
    event: 'push',
    headBranch: 'main',
    headSha: 'goodsha2',
    conclusion: 'success',
    concludedAt: dayAgo(0, 0.5),
    defaultBranch: 'main',
  }, nowMs);
  const afterGreen = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs });
  assert.equal(afterGreen.guardrails.main_ci.status, 'healthy');
  assert.equal(afterGreen.guardrails.main_ci.red_duration_hours, 0);
  assert.equal(afterGreen.guardrails.main_ci.breached, false);

  // Public-board sanitization strips private author logins and internal details
  const trend = await getRepositoryDeliveryTimeseries(store, '101', { window: '30d', nowMs });
  const pub = sanitizeDeliverySnapshotForPublicBoard(snap, trend);
  const serialized = JSON.stringify(pub);
  assert.ok(!serialized.includes('secret-internal-dev'), 'public payload must not leak author logins');
  assert.equal(pub.guardrails.high_risk_stale.count, 1);
  assert.equal(pub.nightly.workflows.length, 2);
});

test('inferBackfillPauseReason classifies yielding, rate_limited, permission, and retry_wait accurately', () => {
  assert.equal(inferBackfillPauseReason(null), null);
  assert.equal(inferBackfillPauseReason({ status: 'completed', last_error: null }), null);
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: null }), 'yielding');
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: '' }), 'yielding');
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: 'github_rate_limited: GitHub 流控' }), 'rate_limited');
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: 'github_permission_graphql' }), 'permission');
  assert.equal(
    inferBackfillPauseReason({ status: 'paused', last_error: 'github_permission_graphql: Resource not accessible by integration' }),
    'permission',
  );
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: 'github_permissions_insufficient: missing contents' }), 'permission');
  assert.equal(inferBackfillPauseReason({ status: 'paused', last_error: 'github_unavailable: ETIMEDOUT' }), 'retry_wait');
});

test('nightly workflow health ignores cancelled schedule duplicates for last_run_at and counts workflow_dispatch fallback runs', async (t) => {
  const store = await createTempStore(t);
  const nowMs = Date.parse('2026-12-13T08:00:00.000Z');
  const hoursAgo = (h) => new Date(nowMs - h * 3_600_000).toISOString();

  // Case 1: workflow only saw cancelled schedule runs -> no scored run yet, stale_gap & under_run must breach
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/nightly-cancelled-only.yml',
    workflowName: 'Cancelled Only',
    runId: 5001,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-c1',
    conclusion: 'cancelled',
    occurredAt: hoursAgo(2),
  }, nowMs);

  // Case 2: registered workflow ran via workflow_dispatch (actions_schedule_guard fallback) and late schedule run was cancelled
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/ci-gates.yml',
    workflowName: 'CI gates',
    runId: 6001,
    event: 'schedule',
    headBranch: 'main',
    headSha: 'sha-g1',
    conclusion: 'cancelled',
    occurredAt: hoursAgo(2),
  }, nowMs);
  await recordNightlyWorkflowRun(store, '101', {
    workflowPath: '.github/workflows/ci-gates.yml',
    workflowName: 'CI gates',
    runId: 6000,
    event: 'workflow_dispatch',
    headBranch: 'main',
    headSha: 'sha-g1',
    conclusion: 'success',
    occurredAt: hoursAgo(16),
  }, nowMs);

  const snap = await getRepositoryDeliverySnapshot(store, '101', { window: '7d', nowMs });
  const cancelledOnly = snap.nightly.workflows.find(w => w.workflow_path === '.github/workflows/nightly-cancelled-only.yml');
  assert.ok(cancelledOnly);
  assert.equal(cancelledOnly.last_run_at, null);
  assert.equal(cancelledOnly.last_run_conclusion, null);
  assert.equal(cancelledOnly.hours_since_last_run, null);
  assert.equal(cancelledOnly.stale_gap_breached, true);
  assert.equal(cancelledOnly.under_run_7d_breached, true);

  const gates = snap.nightly.workflows.find(w => w.workflow_path === '.github/workflows/ci-gates.yml');
  assert.ok(gates);
  assert.equal(gates.last_run_id, 6000);
  assert.equal(gates.last_run_conclusion, 'success');
  assert.equal(gates.hours_since_last_run, 16);
  assert.equal(gates.stale_gap_breached, false);
  assert.equal(gates.runs_7d_total, 1);
  assert.equal(gates.runs_7d_passed, 1);
  assert.equal(gates.distinct_days_7d, 1);
});
