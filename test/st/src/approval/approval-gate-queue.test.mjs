import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { saveApprovalPolicy } from '../../../../dist/approval/index.js';
import { approvalGateInflightCount, approvalGateWebhook } from '../../../../dist/approval/gate/trigger.js';

// #46: a check suite that ran on the merge queue's temporary commit asks for an evaluation of the pull request behind
// it. The check is published on that commit and recorded in approval_gate_actions, the only record of such a check.
const HEAD = 'c'.repeat(40);
const QUEUE = 'e'.repeat(40);
const QUEUE_BRANCH = `gh-readonly-queue/main/pr-7-${HEAD.slice(0, 7)}`;

const settle = async () => {
  for (let i = 0; i < 200 && approvalGateInflightCount() > 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(approvalGateInflightCount(), 0, 'evaluations still running');
};

const policy = mode => ({
  definitions_version: '2026-12-approval-policy-v1',
  mode,
  background: 'A billing service.',
  risk_types: [{ id: 'routine', name: 'Routine change', description: 'Small change with tests.', required_approvals: 1, required_signals: ['unit_green'], auto_enqueue_when_green: true }],
  invariants: [],
  human_decision_triggers: [],
});

/** One pull request as GitHub answers the gate, inside and outside the merge queue; every check run write is recorded. */
function fakeGithub() {
  const state = { calls: [], graphqlCalls: [], gateRuns: [], nextId: 500, reviews: [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED' }] };
  const client = {
    state,
    fullName: 'acme/widget',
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
    async graphql(query) {
      state.graphqlCalls.push(query);
      if (query.includes('mergeQueueEntry{id state position}')) return { repository: { pullRequest: { id: 'PR_7', mergeQueueEntry: { id: 'MQE_7', state: 'LOCKED', position: 1 } } } };
      throw new Error(`unexpected graphql ${query.slice(0, 60)}`);
    },
  };
  return client;
}

const queueSuite = { action: 'completed', check_suite: { id: 9, status: 'completed', conclusion: 'success', head_sha: QUEUE, head_branch: QUEUE_BRANCH, pull_requests: [], app: { slug: 'github-actions' } } };

test('approval gate: the merge queue\'s check suite is evaluated on the queue commit, recorded once per outcome, and follows a withdrawn approval', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '201');
  await repository(admin, acc.id, '202');
  await saveApprovalPolicy(h.store, '201', policy('enforced'), 'admin');
  await saveApprovalPolicy(h.store, '202', policy('shadow'), 'admin');
  // The reviewer is a maintainer through the platform's own collaborator cache, the rule the merge queue uses too.
  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('11', '201', '111', 'maint', 'write'), ('11', '202', '111', 'maint', 'write')`;

  const github = fakeGithub();
  const options = { github, classifierFactory: async () => async () => '{"matched_risk_type_ids":["routine"]}', log: () => {} };
  const evaluations = async (id) => h.store.pg.sql`SELECT head_sha, outcome, conclusion FROM approval_gate_evaluations WHERE repository_id=${id}`;
  const actions = async (id) => h.store.pg.sql`SELECT pr_number, head_sha, target_sha, action, outcome, initiator, check_run_id, occurrence_count, detail FROM approval_gate_actions WHERE repository_id=${id} ORDER BY action, outcome`;

  // The head is evaluated and allowed first; the queue's suite arrives later, for the same pull request.
  await approvalGateWebhook(h.store, '201', 'pull_request', { action: 'opened', pull_request: { number: 7, head: { sha: HEAD } } }, options);
  await settle();
  assert.equal(github.state.gateRuns.length, 1);
  assert.equal(github.state.gateRuns[0].head_sha, HEAD);
  assert.equal(github.state.gateRuns[0].conclusion, 'success');

  await approvalGateWebhook(h.store, '201', 'check_suite', queueSuite, options);
  await settle();
  // Published on the queue's commit, not on the head, and no evaluation row exists for a commit that is not a head.
  assert.equal(github.state.gateRuns.length, 2);
  const queueRun = github.state.gateRuns[1];
  assert.equal(queueRun.head_sha, QUEUE);
  assert.equal(queueRun.external_id, `launchpad/approval-gate:${QUEUE}`);
  assert.equal(queueRun.conclusion, 'success');
  assert.match(queueRun.output.summary, /合并队列的临时提交/);
  assert.deepEqual((await evaluations('201')).map(row => ({ ...row })), [{ head_sha: HEAD, outcome: 'satisfied', conclusion: 'success' }]);
  const pick = row => Object.fromEntries(['pr_number', 'head_sha', 'target_sha', 'action', 'outcome', 'initiator', 'check_run_id', 'occurrence_count'].map(name => [name, row[name]]));
  let rows = await actions('201');
  // GitHub already lists the pull request in the queue, as after the repository's own bot enqueued it: the gate's own
  // attempt after the head's evaluation stops there, is audited, and sends no mutation.
  assert.deepEqual(rows.map(row => [row.action, row.outcome]), [['enqueue', 'refused'], ['queue_check_published', 'success']]);
  assert.deepEqual(pick(rows[0]), { pr_number: 7, head_sha: HEAD, target_sha: HEAD, action: 'enqueue', outcome: 'refused', initiator: 'approval_check', check_run_id: null, occurrence_count: 1 });
  assert.deepEqual(rows[0].detail, { reason: 'already_queued' });
  // The queue's row names the pull request head the decision was made on and the queue commit the check was published on.
  assert.deepEqual(pick(rows[1]),
    { pr_number: 7, head_sha: HEAD, target_sha: QUEUE, action: 'queue_check_published', outcome: 'success', initiator: 'approval_check', check_run_id: queueRun.id, occurrence_count: 1 });
  assert.deepEqual(rows[1].detail, { outcome: 'satisfied', missing_approvals: 0, policy_revision: 1 });

  // The same suite reported again is the same fact: one more occurrence on the row, no second row and no new run.
  await approvalGateWebhook(h.store, '201', 'check_suite', queueSuite, options);
  await settle();
  assert.equal(github.state.gateRuns.length, 2);
  rows = await actions('201');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].occurrence_count, 2);

  // The approval is withdrawn while the pull request waits in the queue: the next suite fails the check there.
  github.state.reviews = [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'CHANGES_REQUESTED' }];
  await approvalGateWebhook(h.store, '201', 'check_suite', queueSuite, options);
  await settle();
  assert.equal(github.state.gateRuns.length, 2);
  assert.equal(queueRun.conclusion, 'failure');
  assert.equal(queueRun.output.title, '审批检查：还差 1 项人工审批 · 策略 r1 · enforced');
  rows = await actions('201');
  assert.deepEqual(rows.map(row => [row.action, row.outcome, row.occurrence_count]), [['enqueue', 'refused', 1], ['queue_check_published', 'failure', 1], ['queue_check_published', 'success', 2]]);
  assert.equal(github.state.graphqlCalls.every(query => !/enqueuePullRequest/.test(query)), true, 'nothing is enqueued from inside the queue');

  // A shadow repository whose head was never evaluated reports neutral on the queue's commit, so a required check passes.
  const shadow = fakeGithub();
  await approvalGateWebhook(h.store, '202', 'check_suite', queueSuite, { ...options, github: shadow });
  await settle();
  assert.equal(shadow.state.gateRuns[0].head_sha, QUEUE);
  assert.equal(shadow.state.gateRuns[0].conclusion, 'neutral');
  assert.equal(shadow.state.gateRuns[0].output.title, '评估失败：尚无评估记录');
  assert.deepEqual((await actions('202')).map(row => [row.action, row.outcome, row.head_sha, row.target_sha]), [['queue_check_published', 'neutral', HEAD, QUEUE]]);
  assert.equal((await evaluations('202')).length, 0);
});
