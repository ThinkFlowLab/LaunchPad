import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { saveApprovalPolicy } from '../../../../dist/approval/index.js';
import {
  approvalGateInflightCount,
  approvalGateQueueStats,
  approvalGateWebhook,
  configureApprovalGateConcurrencyForTest,
  scheduleApprovalGateEvaluation,
} from '../../../../dist/approval/gate/trigger.js';

const HEAD = 'c'.repeat(40);
const NEXT_HEAD = 'd'.repeat(40);

const settle = async () => {
  for (let i = 0; i < 200 && approvalGateInflightCount() > 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(approvalGateInflightCount(), 0, 'evaluations still running');
};

/** One pull request head as GitHub would answer the gate's reads; every check run write is recorded. */
function fakeGithub() {
  const state = { calls: [], gateRuns: [], nextId: 500, reviews: [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED' }] };
  const client = {
    state,
    permissions: { checks: 'write' },
    installationPermissions: { checks: 'write' },
    path: suffix => `/repos/acme/widget${suffix}`,
    async request(method, path, body) {
      state.calls.push(`${method} ${path}`);
      if (path === '/repos/acme/widget/pulls/7') return { number: 7, state: 'open', merged: false, draft: false, title: 'Add a report', user: { login: 'author' }, head: { sha: HEAD }, base: { ref: 'main' } };
      // The REST shape: a listed file names its blob, a review the commit it was given on and when.
      if (path.startsWith('/repos/acme/widget/pulls/7/files?')) return [{ filename: 'src/report.ts', status: 'modified', additions: 1, deletions: 0, sha: 'a'.repeat(40) }];
      if (path.startsWith('/repos/acme/widget/pulls/7/reviews?')) return state.reviews.map(review => ({ commit_id: HEAD, submitted_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), body: '', ...review }));
      const checkRuns = path.match(/^\/repos\/acme\/widget\/commits\/([0-9a-f]{40})\/check-runs\?(.*)$/);
      if (checkRuns) {
        if (checkRuns[2].includes('check_name=')) return { check_runs: state.gateRuns.filter(run => run.head_sha === checkRuns[1]) };
        return { check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success', id: 1, started_at: '2026-12-25T00:00:00Z' }] };
      }
      if (method === 'POST' && path === '/repos/acme/widget/check-runs') {
        const run = { id: state.nextId++, ...body };
        state.gateRuns.push(run);
        return run;
      }
      if (method === 'PATCH') {
        const run = state.gateRuns.find(item => path === `/repos/acme/widget/check-runs/${item.id}`);
        Object.assign(run, { conclusion: body.conclusion, output: body.output });
        return run;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  };
  return client;
}

test('approval gate: a webhook trigger evaluates a pull request only for a repository with a saved policy and keeps one row per head', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '201');
  await repository(admin, acc.id, '202');
  await saveApprovalPolicy(h.store, '201', {
    definitions_version: '2026-12-approval-policy-v1',
    mode: 'shadow',
    background: 'A billing service.',
    risk_types: [{ id: 'routine', name: 'Routine change', description: 'Small change with tests.', required_approvals: 1, required_signals: ['unit_green'], auto_enqueue_when_green: true }],
    invariants: [],
    human_decision_triggers: [],
  }, 'admin');
  // The reviewer is a maintainer through the platform's own collaborator cache, the rule the merge queue uses too.
  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('11', '201', '111', 'maint', 'write')`;

  const github = fakeGithub();
  const classifierCalls = [];
  const options = { github, classifierFactory: async () => async messages => { classifierCalls.push(messages); return '{"matched_risk_type_ids":["routine"]}'; }, log: () => {} };
  const rows = async (id) => h.store.pg.sql`SELECT * FROM approval_gate_evaluations WHERE repository_id=${id}`;

  // A check suite raised by a direct branch push names no pull request: nothing is evaluated.
  await approvalGateWebhook(h.store, '201', 'check_suite', { action: 'completed', check_suite: { head_sha: HEAD, pull_requests: [] } }, options);
  await settle();
  assert.deepEqual(github.state.calls, []);

  // A new pull request starts an evaluation of its head in the background.
  await approvalGateWebhook(h.store, '201', 'pull_request', { action: 'opened', pull_request: { number: 7, head: { sha: HEAD } } }, options);
  await settle();
  assert.equal(github.state.gateRuns.length, 1);
  assert.equal(github.state.gateRuns[0].name, 'launchpad/approval-gate');
  assert.equal(github.state.gateRuns[0].head_sha, HEAD);
  assert.equal(github.state.gateRuns[0].conclusion, 'success');
  assert.equal(classifierCalls.length, 1);
  let [row] = await rows('201');
  assert.equal(row.head_sha, HEAD);
  assert.equal(row.pr_number, 7);
  assert.equal(row.policy_revision, 1);
  assert.equal(row.policy_definitions_version, '2026-12-approval-policy-v1');
  assert.equal(row.mode, 'shadow');
  assert.equal(row.trigger_source, 'pr_opened');
  assert.equal(row.outcome, 'satisfied');
  assert.equal(row.conclusion, 'success');
  assert.equal(row.required_approvals, 1);
  assert.equal(row.qualifying_approvals, 1);
  assert.equal(row.missing_approvals, 0);
  assert.equal(row.would_auto_enqueue, 1);
  assert.equal(row.platform_floor_triggered, 0);
  assert.deepEqual(row.platform_floor_hits, []);
  assert.deepEqual(row.matched_risk_types, [{ id: 'routine', source: 'policy' }]);
  assert.deepEqual(row.missing_signals, []);
  assert.equal(row.classifier_error_category, null);
  assert.equal(row.error_category, null);
  assert.equal(row.check_run_id, github.state.gateRuns[0].id);
  assert.equal(row.evaluation_count, 1);
  assert.equal(row.signals.find(signal => signal.signal === 'unit_green').state, 'satisfied');
  assert.deepEqual(row.signals.find(signal => signal.signal === 'security_clean'), { signal: 'security_clean', check_name: 'CodeQL', state: 'absent' });

  // The same head evaluated again updates that row instead of adding one, and records the latest trigger.
  const firstRunId = github.state.gateRuns[0].id;
  github.state.reviews = [];
  await approvalGateWebhook(h.store, '201', 'pull_request_review', { action: 'dismissed', pull_request: { number: 7, head: { sha: HEAD } } }, options);
  await settle();
  assert.equal(github.state.gateRuns.length, 1);
  // A shadow repository never blocks: an evaluation that ran to the end publishes `success`, while the stored row
  // keeps the suggested conclusion (`neutral`) for display.
  assert.equal(github.state.gateRuns[0].conclusion, 'success');
  assert.equal((await rows('201')).length, 1);
  [row] = await rows('201');
  assert.equal(row.outcome, 'pending');
  assert.equal(row.conclusion, 'neutral');
  assert.equal(row.trigger_source, 'review_changed');
  assert.equal(row.qualifying_approvals, 0);
  assert.equal(row.missing_approvals, 1);
  assert.equal(row.check_run_id, firstRunId);
  assert.equal(row.evaluation_count, 2);

  // An event about a head the pull request has left is ignored: no check run, no second row.
  const callsBefore = github.state.calls.length;
  await approvalGateWebhook(h.store, '201', 'check_suite', { action: 'completed', check_suite: { head_sha: NEXT_HEAD, pull_requests: [{ number: 7, head: { sha: NEXT_HEAD } }] } }, options);
  await settle();
  assert.equal(github.state.calls.length, callsBefore + 1, 'only the pull request itself is read');
  assert.equal((await rows('201')).length, 1);
  assert.equal(github.state.gateRuns.length, 1);

  // A repository without a saved policy is never evaluated, even when its events look the same.
  const other = fakeGithub();
  await approvalGateWebhook(h.store, '202', 'pull_request', { action: 'opened', pull_request: { number: 7, head: { sha: HEAD } } }, { ...options, github: other });
  await settle();
  assert.deepEqual(other.state.calls, []);
  assert.equal((await rows('202')).length, 0);
});

test('approval gate webhook enforces global concurrency cap, bounded waiting queue, and same-key coalescing', async t => {
  configureApprovalGateConcurrencyForTest({ maxConcurrency: 2, maxQueue: 2, resetDropped: true });
  t.after(async () => {
    await settle();
    configureApprovalGateConcurrencyForTest(null);
  });

  let active = 0;
  let peakActive = 0;
  const started = [];
  const gates = [];
  const dummyStore = {};

  const evaluate = async opts => {
    active++;
    peakActive = Math.max(peakActive, active);
    started.push(`${opts.repositoryId}:${opts.prNumber}:${opts.trigger}`);
    const gate = Promise.withResolvers();
    gates.push(gate);
    try {
      await gate.promise;
    } finally {
      active--;
    }
    return { status: 'evaluated' };
  };

  // Start 2 concurrent runs (fills global concurrency cap=2).
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r1', { prNumber: 1, headSha: HEAD, trigger: 'pr_opened' }, { evaluate }), true);
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r2', { prNumber: 2, headSha: HEAD, trigger: 'pr_opened' }, { evaluate }), true);
  // Queue 2 more distinct PRs (fills queue cap=2).
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r3', { prNumber: 3, headSha: HEAD, trigger: 'pr_opened' }, { evaluate }), true);
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r4', { prNumber: 4, headSha: HEAD, trigger: 'pr_opened' }, { evaluate }), true);
  // Coalesce onto an already-running key (does not consume queue or count as dropped).
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r1', { prNumber: 1, headSha: HEAD, trigger: 'checks_completed' }, { evaluate }), false);
  // Coalesce onto a queued key (updates trigger in place without consuming queue space).
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r3', { prNumber: 3, headSha: HEAD, trigger: 'review_changed' }, { evaluate }), false);

  // Additional distinct keys beyond maxQueue=2 are rejected cleanly.
  const logs = [];
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r5', { prNumber: 5, headSha: HEAD, trigger: 'pr_opened' }, { evaluate, log: entry => logs.push(entry) }), false);
  assert.equal(scheduleApprovalGateEvaluation(dummyStore, 'r6', { prNumber: 6, headSha: HEAD, trigger: 'pr_opened' }, { evaluate, log: entry => logs.push(entry) }), false);

  const midStats = approvalGateQueueStats();
  assert.equal(midStats.running, 2);
  assert.equal(midStats.queued, 2);
  assert.equal(midStats.dropped, 2);
  assert.equal(approvalGateInflightCount(), 4);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].event, 'approval_gate_queue_full');

  // Drain all running & queued gates one batch at a time.
  while (approvalGateInflightCount() > 0) {
    while (gates.length > 0) gates.shift().resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(peakActive, 2, 'global concurrency never exceeded maxConcurrency=2');
  assert.ok(started.includes('r1:1:pr_opened'));
  assert.ok(started.includes('r1:1:checks_completed'), 'coalesced rerun on running key executed once');
  assert.ok(started.includes('r2:2:pr_opened'));
  assert.ok(started.includes('r3:3:review_changed'), 'coalesced queued key used latest trigger');
  assert.ok(started.includes('r4:4:pr_opened'));
  assert.ok(!started.some(s => s.startsWith('r5:') || s.startsWith('r6:')), 'overflow keys were dropped');
  assert.equal(approvalGateInflightCount(), 0);
});
