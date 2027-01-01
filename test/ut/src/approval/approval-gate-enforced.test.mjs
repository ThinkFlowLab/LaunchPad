import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { parseApprovalPolicy } from '../../../../dist/approval/index.js';
import { evaluateApprovalGate } from '../../../../dist/approval/gate/service.js';
import { approvalGateTriggersFromWebhook } from '../../../../dist/approval/gate/trigger.js';
import { approvalGateMergeDecision, autoEnqueueAfterEvaluation, autoEnqueueClientPermitted } from '../../../../dist/approval/gate/enqueue.js';
import { gateApprovalActors } from '../../../../dist/approval/gate/collect.js';
import {
  GATE_ACTION_INITIATORS,
  GATE_ACTION_NAMES,
  GATE_ACTION_OUTCOMES,
  GATE_ERROR_CATEGORIES,
  gatePublishedConclusion,
} from '../../../../dist/approval/gate/types.js';

/**
 * The approval gate in `enforced` mode: the check fails until the policy allows the merge, every merge path of the
 * platform asks the gate before it sends anything, the gate enqueues by itself when policy and project allow it, and
 * the merge queue's own check suites are evaluated on the queue's commit.
 */

const HEAD = 'a'.repeat(40);
const QUEUE = 'c'.repeat(40);

const policyDocument = (overrides = {}) => parseApprovalPolicy({
  definitions_version: '2026-12-approval-policy-v1',
  mode: 'enforced',
  background: 'A billing service.',
  risk_types: [{
    id: 'routine',
    name: 'Routine change',
    description: 'Small low-risk change with tests.',
    positive_examples: ['Typo fix'],
    negative_examples: ['Schema migration'],
    required_approvals: 1,
    required_signals: ['unit_green'],
    auto_enqueue_when_green: true,
  }],
  invariants: [],
  human_decision_triggers: [],
  ...overrides,
});

const check = (name, status, conclusion, started_at = '2026-12-25T00:00:00Z', id = 1) => ({ name, status, conclusion, started_at, id });

/** The stored evaluation of a head the policy allows, as `approvalGateMergeDecision` reads it. */
const EVALUATED = { [HEAD]: [{ mode: 'enforced', outcome: 'satisfied', would_auto_enqueue: 1, policy_revision: 3, missing_approvals: 0 }] };

const EVALUATION_COLUMNS = ['repository_id', 'head_sha', 'pr_number', 'policy_revision', 'policy_definitions_version', 'mode', 'trigger_source', 'outcome', 'conclusion',
  'required_approvals', 'qualifying_approvals', 'missing_approvals', 'would_auto_enqueue', 'platform_floor_triggered', 'platform_floor_hits',
  'matched_risk_types', 'signals', 'missing_signals', 'classifier_error_category', 'error_category', 'check_run_id', 'evaluated_at'];

/** The control-plane reads and writes of one evaluation, answered from fixed rows; both audit tables' writes are captured. */
function fakeStore(options = {}) {
  const writes = [];
  const actionWrites = [];
  const stickyWrites = [];
  const policy = 'policy' in options ? options.policy : policyDocument(options.policyOverrides);
  const evaluationRow = values => Object.fromEntries(EVALUATION_COLUMNS.map((column, index) => [column, values[index]]));
  const sql = async (strings, ...values) => {
    // postgres.js' helper form, `sql([...columns])`, builds a fragment; the statement around it sees one value.
    if (Array.isArray(strings) && !strings.raw) return strings.join(',');
    const text = strings.join('?');
    if (/^(INSERT INTO approval_(head_snapshots|sticky_decisions)|DELETE FROM approval_(head_snapshots|sticky_decisions)|UPDATE approval_sticky_decisions)/.test(text.trimStart())) {
      stickyWrites.push({ text: text.trimStart().slice(0, 40), values });
      return [];
    }
    if (text.includes('FROM approval_head_snapshots')) return options.snapshots ?? [];
    if (text.includes('FROM approval_sticky_decisions')) return options.decisions ?? [];
    // What the bound commits of carried approvals required, as the stickiness rules read it.
    if (text.includes('FROM approval_gate_evaluations') && text.includes('ANY(')) return options.boundEvaluations ?? [];
    if (text.includes('INSERT INTO approval_gate_evaluations')) {
      writes.push(values);
      return [];
    }
    if (text.includes('INSERT INTO approval_gate_actions')) {
      actionWrites.push(values);
      return [];
    }
    if (text.includes('FROM repositories')) {
      if (options.failRepositoryRead) throw new Error('connection reset');
      return options.repositoryMissing ? [] : [{ id: '201', full_name: 'o/r', owner_id: '9', account_id: 'acc' }];
    }
    if (text.includes('approval_policy_heads')) {
      if (options.failPolicyRead) throw new Error('connection reset');
      return policy ? [{ active_revision: 3, document: JSON.stringify(policy) }] : [];
    }
    // What the gate wrote is what the merge decision and the queue evaluation read back.
    if (text.includes('FROM approval_gate_evaluations')) {
      // The merge decision and the queue evaluation name the pull request's number in front of the head.
      const head = String(/pr_number\s*=\s*\?/.test(text) ? values[2] : values[1]);
      return options.evaluations?.[head] ?? writes.filter(values => values[1] === head).slice(-1).map(evaluationRow);
    }
    if (text.includes('FROM policies')) return [{ enabled: true, auto_merge_policy: options.autoMergePolicy ?? 'allow_all' }];
    // The collaborator cache: who is listed at all, and who is listed with write access or higher.
    if (text.includes('github_repository_collaborators')) {
      const ids = values.map(String).filter(value => /^\d+$/.test(value));
      const listed = text.includes('role IN') ? (options.writeCollaborators ?? ['111']) : (options.knownCollaborators ?? ['111']);
      return ids.some(id => listed.includes(id)) ? [{ '?column?': 1 }] : [];
    }
    if (text.includes('bot_pull_requests')) return [];
    // Platform merge queue tables (#609): disabled by default in approval-gate unit tests unless explicitly configured.
    if (text.includes('merge_queue_configs') || text.includes('merge_queue_entries') || text.includes('pr_merge_queue_states')) return [];
    // Break-glass windows: none of these tests opens one, so both tables read back empty.
    if (text.includes('approval_break_glass_')) return [];
    throw new Error(`unexpected query ${text.slice(0, 60)}`);
  };
  const transaction = async fn => fn(sql);
  return { pg: { sql, transaction }, writes, actionWrites, stickyWrites };
}

const ACTION_COLUMNS = ['repository_id', 'pr_number', 'head_sha', 'target_sha', 'action', 'outcome', 'initiator', 'check_run_id', 'detail'];
const actionValue = (values, name) => values[ACTION_COLUMNS.indexOf(name)];

function fakeGithub(options = {}) {
  const state = {
    calls: [],
    graphqlCalls: [],
    gateRuns: [],
    nextId: 100,
    pullRequest: {
      number: 7,
      state: options.prState ?? 'open',
      merged: false,
      draft: options.draft ?? false,
      title: 'Add a billing report',
      user: { login: 'author' },
      head: { sha: options.headSha ?? HEAD },
      base: { ref: 'main' },
      node_id: 'PR_node',
      changed_files: (options.files ?? ['src/report.ts']).length,
    },
    files: options.files ?? ['src/report.ts'],
    reviews: options.reviews ?? [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED' }],
    headChecks: options.headChecks ?? [check('unit', 'completed', 'success')],
  };
  const client = {
    state,
    fullName: 'o/r',
    actorId: '',
    token: '',
    permissions: { checks: 'write', pull_requests: 'write' },
    path: suffix => `/repos/o/r${suffix}`,
    async pages(path) {
      const rows = [];
      for (let page = 1; page <= 100; page++) {
        const result = await this.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        if (!Array.isArray(result)) throw new Error('github_invalid_page');
        rows.push(...result);
        if (result.length < 100) return rows;
      }
      throw new Error('github_pagination_limit');
    },
    async request(method, path, body, allow404) {
      state.calls.push({ method, path });
      if (options.failPullRequestRead && path === '/repos/o/r/pulls/7') throw new Error('503 upstream unavailable');
      if (path === '/repos/o/r/pulls/7') return state.pullRequest;
      const filesPage = path.match(/[?&]page=(\d+)/);
      if (path.startsWith('/repos/o/r/pulls/7/files?')) {
        const page = Number(filesPage[1]);
        return state.files.slice((page - 1) * 100, page * 100).map(entry => {
          // A fixture names a file by path, or by its REST entry; the blob SHA is derived from the path.
          const filename = typeof entry === 'string' ? entry : entry.filename;
          return { filename, status: 'modified', additions: 1, deletions: 0, sha: createHash('sha256').update(filename).digest('hex'), ...(typeof entry === 'object' ? entry : {}) };
        });
      }
      // The REST shape always names the commit a review was given on and when; a fixture may still pass null.
      if (path.startsWith('/repos/o/r/pulls/7/reviews?')) return state.reviews.map(review => ({ commit_id: state.pullRequest.head.sha, submitted_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), body: '', ...review }));
      const checkRuns = path.match(/^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/check-runs\?(.*)$/);
      if (checkRuns) {
        if (checkRuns[2].includes('check_name=')) return { check_runs: state.gateRuns.filter(run => run.head_sha === checkRuns[1]) };
        return { check_runs: state.headChecks.map(run => ({ ...run, head_sha: checkRuns[1] })) };
      }
      const permission = path.match(/^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/);
      if (permission) {
        if (options.failPermissionLookup) throw new Error('403 forbidden');
        return { permission: options.collaboratorPermissions?.[permission[1]] ?? 'read' };
      }
      if (path === '/repos/o/r/rules/branches/main') return [];
      if (path === '/repos/o/r/branches/main') return { protected: true };
      if (method === 'POST' && path === '/repos/o/r/check-runs') {
        const run = { id: state.nextId++, ...body, external_id: body.external_id };
        state.gateRuns.push(run);
        return run;
      }
      if (method === 'PATCH') {
        const run = state.gateRuns.find(item => path === `/repos/o/r/check-runs/${item.id}`);
        if (!run) return allow404 ? null : undefined;
        Object.assign(run, { conclusion: body.conclusion, output: body.output });
        return run;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async graphql(query, variables) {
      state.graphqlCalls.push({ query, variables });
      if (query.includes('mergeQueueEntry{id state position}}}}') && !query.includes('enqueuePullRequest')) {
        return { repository: { pullRequest: { id: 'PR_node', mergeQueueEntry: options.inQueue ? { id: 'entry', state: 'WAITING', position: 1 } : null } } };
      }
      if (query.includes('mergeQueue(branch')) return { repository: { mergeQueue: options.mergeQueue === false ? null : { id: 'queue' } } };
      if (query.includes('enqueuePullRequest')) {
        if (options.failEnqueue) throw new Error('502 bad gateway');
        return { enqueuePullRequest: { mergeQueueEntry: { id: 'entry', position: options.queuePosition ?? 2, state: 'WAITING' } } };
      }
      throw new Error(`unexpected graphql ${query.slice(0, 60)}`);
    },
  };
  return client;
}

const evaluate = (store, github, overrides = {}) => evaluateApprovalGate({
  store, repositoryId: '201', prNumber: 7, trigger: 'checks_completed', eventHeadSha: HEAD, github,
  classifierFactory: async () => async () => '{"matched_risk_type_ids":["routine"]}',
  log: () => {},
  ...overrides,
});

test('approval gate conclusion: one rule decides what is published, and an unknown mode never passes', () => {
  const failed = mode => gatePublishedConclusion({ mode, outcome: 'evaluation_failed', block_merge: null });
  assert.equal(failed('shadow'), 'neutral');
  assert.equal(failed('enforced'), 'failure');
  // GitHub counts `neutral` as passing a required check.
  assert.equal(failed(null), 'failure');
  assert.equal(gatePublishedConclusion({ mode: 'enforced', outcome: 'satisfied', block_merge: true }), 'failure');
  assert.equal(gatePublishedConclusion({ mode: 'enforced', outcome: 'satisfied', block_merge: false }), 'success');
  assert.equal(gatePublishedConclusion({ mode: 'shadow', outcome: 'satisfied', block_merge: false }), 'success');
  assert.ok(GATE_ERROR_CATEGORIES.includes('not_evaluated'));
});

test('approval gate audit enums: the audit table accepts exactly the actions, outcomes and initiators the code writes', () => {
  const migration = readFileSync(new URL('../../../../db/migrations/control/0098_approval_gate_actions.sql', import.meta.url), 'utf8');
  const checkValues = column => migration.match(new RegExp(`${column} TEXT NOT NULL CHECK \\(${column} IN \\(([^)]*)\\)\\)`))[1].split(',').map(value => value.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(checkValues('action'), [...GATE_ACTION_NAMES]);
  assert.deepEqual(checkValues('outcome'), [...GATE_ACTION_OUTCOMES]);
  assert.deepEqual(checkValues('initiator'), [...GATE_ACTION_INITIATORS]);
  assert.match(migration, /PRIMARY KEY \(repository_id, pr_number, head_sha, action, outcome, initiator\)/);
  assert.match(migration, /first_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(migration, /last_at timestamptz NOT NULL DEFAULT now\(\)/);
});

test('approval gate trigger: a check suite on the merge queue\'s temporary branch names its pull request and the queue commit', () => {
  const suite = (headBranch, extra = {}) => ({ action: 'completed', check_suite: { id: 1, status: 'completed', conclusion: 'success', head_sha: QUEUE, head_branch: headBranch, pull_requests: [], app: { slug: 'github-actions' }, ...extra } });
  assert.deepEqual(
    approvalGateTriggersFromWebhook('check_suite', suite('gh-readonly-queue/main/pr-405-236a582a415406d664f12e77d790c73687a81839')),
    [{ prNumber: 405, headSha: QUEUE, trigger: 'checks_completed', mergeGroup: true }],
  );
  // A slashed base ref and an upper-case prefix parse the same way; a branch that is not a queue branch names nothing.
  assert.equal(approvalGateTriggersFromWebhook('check_suite', suite('gh-readonly-queue/release/1.x/pr-9-abcdef1'))[0]?.prNumber, 9);
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', suite('main')), []);
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', suite('gh-readonly-queue/main/pr-405-abc', { action: 'requested' })), []);
  // A suite that lists its pull requests keeps evaluating their heads.
  const listed = approvalGateTriggersFromWebhook('check_suite', suite('feat/x', { pull_requests: [{ number: 12, head: { sha: HEAD } }] }));
  assert.deepEqual(listed, [{ prNumber: 12, headSha: HEAD, trigger: 'checks_completed' }]);
});

test('approval gate evaluation: enforced fails the check until the policy allows the merge, keeps the advisory conclusion in the row, and audits the failure', async () => {
  const store = fakeStore();
  const github = fakeGithub({ reviews: [] });
  const result = await evaluate(store, github);
  assert.equal(result.ok, true);
  assert.equal(result.evaluation.mode, 'enforced');
  assert.equal(result.evaluation.block_merge, true);
  const [run] = github.state.gateRuns;
  assert.equal(run.head_sha, HEAD);
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.output.title, '审批检查：还差 1 项人工审批 · 策略 r3 · enforced');
  assert.match(run.output.summary, /- 合入结论：还差 1 项人工审批，本检查未通过，合入被阻断/);
  // The row keeps the advisory conclusion; the published one follows from the mode and the outcome.
  assert.equal(store.writes.length, 1);
  assert.equal(store.writes[0][EVALUATION_COLUMNS.indexOf('conclusion')], 'neutral');
  assert.equal(store.writes[0][EVALUATION_COLUMNS.indexOf('outcome')], 'pending');
  assert.equal(store.writes[0][EVALUATION_COLUMNS.indexOf('mode')], 'enforced');
  // A failing enforced check is audited; nothing is enqueued by an unsatisfied evaluation.
  assert.equal(store.actionWrites.length, 1);
  assert.equal(actionValue(store.actionWrites[0], 'action'), 'enforced_failure_published');
  assert.equal(actionValue(store.actionWrites[0], 'outcome'), 'failure');
  assert.equal(actionValue(store.actionWrites[0], 'head_sha'), HEAD);
  assert.equal(actionValue(store.actionWrites[0], 'target_sha'), HEAD);
  assert.equal(actionValue(store.actionWrites[0], 'initiator'), 'approval_check');
  assert.equal(github.state.graphqlCalls.length, 0);
});

test('approval gate evaluation: shadow keeps its advisory check and writes no audit row for it', async () => {
  const store = fakeStore({ policyOverrides: { mode: 'shadow' } });
  const github = fakeGithub({ reviews: [] });
  const result = await evaluate(store, github);
  assert.equal(result.ok, true);
  assert.equal(github.state.gateRuns[0].conclusion, 'success');
  assert.equal(github.state.gateRuns[0].output.title, '审批建议：还差 1 项人工审批 · 策略 r3 · shadow');
  assert.equal(store.actionWrites.length, 0);
});

test('approval gate evaluation: a failed evaluation of an enforced repository fails the check and is audited', async () => {
  const store = fakeStore();
  const github = fakeGithub({ failPullRequestRead: true });
  const result = await evaluate(store, github);
  assert.equal(result.ok, false);
  assert.equal(result.error_category, 'github_api');
  const [run] = github.state.gateRuns;
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.output.title, '评估失败：读取 GitHub 数据失败');
  assert.equal(actionValue(store.actionWrites[0], 'action'), 'enforced_failure_published');
  assert.equal(JSON.parse(actionValue(store.actionWrites[0], 'detail')).reason, 'github_api');
});

test('approval gate auto enqueue: an enforced evaluation that allows the merge enqueues the pull request itself and audits it', async () => {
  const store = fakeStore();
  const github = fakeGithub({ queuePosition: 3 });
  const result = await evaluate(store, github);
  assert.equal(result.ok, true);
  assert.equal(result.evaluation.auto_enqueue_allowed, true);
  assert.deepEqual(result.auto_enqueued, { enqueued: true, position: 3 });
  const [mutation] = github.state.graphqlCalls.filter(call => call.query.includes('enqueuePullRequest'));
  assert.deepEqual(mutation.variables, { id: 'PR_node', head: HEAD });
  // The check on the head still says the merge is allowed.
  assert.equal(github.state.gateRuns[0].conclusion, 'success');
  assert.equal(github.state.gateRuns[0].output.title, '审批检查：人工审批已满足 · 策略 r3 · enforced');
  const audit = store.actionWrites.map(values => [actionValue(values, 'action'), actionValue(values, 'outcome'), actionValue(values, 'initiator')]);
  assert.deepEqual(audit, [['enqueue', 'enqueued', 'approval_check']]);
});

test('approval gate auto enqueue: shadow never enqueues, and a missing signal only withholds the enqueue, never the merge', async () => {
  const shadow = fakeStore({ policyOverrides: { mode: 'shadow' } });
  const shadowGithub = fakeGithub();
  const shadowResult = await evaluate(shadow, shadowGithub);
  assert.equal(shadowResult.auto_enqueued, undefined);
  assert.equal(shadowGithub.state.graphqlCalls.length, 0);
  assert.equal(shadowGithub.state.gateRuns[0].conclusion, 'success');

  // The unit check has not finished: the policy allows a human's merge, so the check passes, but the gate does not
  // enqueue on its own until every required signal is green.
  const pending = fakeStore();
  const pendingGithub = fakeGithub({ headChecks: [check('unit', 'in_progress', null)] });
  const pendingResult = await evaluate(pending, pendingGithub);
  assert.equal(pendingResult.evaluation.would_allow_merge, true);
  assert.equal(pendingResult.evaluation.auto_enqueue_allowed, false);
  assert.equal(pendingResult.auto_enqueued, undefined);
  assert.equal(pendingGithub.state.gateRuns[0].conclusion, 'success');
  assert.equal(pendingGithub.state.graphqlCalls.length, 0);
});

test('approval gate auto enqueue: the project\'s auto-merge policy, a workflow change, a moved head or a missing merge queue withholds the enqueue', async () => {
  const attempt = async (storeOptions, githubOptions) => {
    const store = fakeStore({ evaluations: EVALUATED, ...storeOptions });
    const github = fakeGithub(githubOptions);
    const result = await autoEnqueueAfterEvaluation({
      store, repository: { id: '201', full_name: 'o/r' }, repositoryId: '201', prNumber: 7, headSha: HEAD, github, log: () => {},
    });
    assert.equal(github.state.graphqlCalls.some(call => call.query.includes('enqueuePullRequest')), false);
    assert.equal(store.actionWrites.length, 1);
    assert.equal(actionValue(store.actionWrites[0], 'action'), 'enqueue');
    assert.equal(actionValue(store.actionWrites[0], 'outcome'), 'refused');
    assert.equal(actionValue(store.actionWrites[0], 'initiator'), 'approval_check');
    return result;
  };
  assert.deepEqual(await attempt({ autoMergePolicy: 'disallow' }, {}), { enqueued: false, reason: 'auto_merge_policy' });
  assert.deepEqual(await attempt({}, { files: ['.github/workflows/ci.yml', 'src/report.ts'] }), { enqueued: false, reason: 'workflow_files' });
  // The pull request moved on after the evaluation: the evaluation says nothing about the new head.
  assert.deepEqual(await attempt({}, { headSha: 'd'.repeat(40) }), { enqueued: false, reason: 'pull_request_changed' });
  assert.deepEqual(await attempt({}, { mergeQueue: false }), { enqueued: false, reason: 'no_merge_queue' });
  // A merge queue entry that already exists, or the repository's own bot having enqueued, is left alone.
  assert.deepEqual(await attempt({}, { inQueue: true }), { enqueued: false, reason: 'already_queued' });
  assert.deepEqual(await attempt({}, { draft: true }), { enqueued: false, reason: 'draft' });
});

test('approval gate auto enqueue: an installation token needs pull request write; a bot account token is judged by GitHub alone', () => {
  assert.equal(autoEnqueueClientPermitted({ isAppInstallation: true, permissions: { pull_requests: 'write' } }), true);
  assert.equal(autoEnqueueClientPermitted({ isAppInstallation: true, permissions: { pull_requests: 'read' } }), false);
  // A bot account's token declares no permissions; asking for them would refuse every automatic enqueue of the repository.
  assert.equal(autoEnqueueClientPermitted({ isAppInstallation: false, permissions: {} }), true);
});

test('approval gate auto enqueue: a refused or failed enqueue is audited and never throws', async () => {
  const store = fakeStore();
  const github = fakeGithub({ failEnqueue: true });
  const result = await evaluate(store, github);
  assert.deepEqual(result.auto_enqueued, { enqueued: false, reason: 'internal' });
  const [row] = store.actionWrites.filter(values => actionValue(values, 'action') === 'enqueue');
  assert.equal(actionValue(row, 'outcome'), 'failed');
  assert.equal(JSON.parse(actionValue(row, 'detail')).reason, 'internal');
});

test('approval gate merge queue: the queue\'s check suite is evaluated again and published on the queue\'s commit, with an audit row and no evaluation row', async () => {
  const store = fakeStore({ evaluations: EVALUATED });
  const github = fakeGithub({ inQueue: true });
  const result = await evaluate(store, github, { mergeGroup: true, eventHeadSha: QUEUE });
  assert.equal(result.ok, true);
  assert.equal(result.auto_enqueued, undefined);
  const [run] = github.state.gateRuns;
  assert.equal(run.head_sha, QUEUE);
  assert.equal(run.conclusion, 'success');
  assert.match(run.output.summary, /- 评估位置：合并队列的临时提交 `cccccccccccc`，只判断人工审批，不等待队列里的其他检查/);
  // Nothing is written for a commit that is not a pull request head, and nothing is enqueued from inside the queue.
  assert.equal(store.writes.length, 0);
  assert.equal(github.state.graphqlCalls.some(call => call.query.includes('enqueuePullRequest')), false);
  assert.equal(store.actionWrites.length, 1);
  const [row] = store.actionWrites;
  assert.equal(actionValue(row, 'action'), 'queue_check_published');
  assert.equal(actionValue(row, 'outcome'), 'success');
  assert.equal(actionValue(row, 'head_sha'), HEAD);
  assert.equal(actionValue(row, 'target_sha'), QUEUE);
});

test('approval gate merge queue: approvals withdrawn after the enqueue fail the queue\'s check; a pull request that left the queue is skipped', async () => {
  const withdrawn = fakeStore({ evaluations: EVALUATED });
  const withdrawnGithub = fakeGithub({ inQueue: true, reviews: [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'CHANGES_REQUESTED' }] });
  const result = await evaluate(withdrawn, withdrawnGithub, { mergeGroup: true, eventHeadSha: QUEUE });
  assert.equal(result.ok, true);
  assert.equal(withdrawnGithub.state.gateRuns[0].head_sha, QUEUE);
  assert.equal(withdrawnGithub.state.gateRuns[0].conclusion, 'failure');
  assert.equal(actionValue(withdrawn.actionWrites[0], 'outcome'), 'failure');

  const left = fakeStore();
  const leftGithub = fakeGithub({ inQueue: false });
  assert.deepEqual(await evaluate(left, leftGithub, { mergeGroup: true, eventHeadSha: QUEUE }), { ok: true, skipped: 'not_in_queue' });
  assert.equal(leftGithub.state.gateRuns.length, 0);
  assert.equal(left.actionWrites.length, 0);
});

test('approval gate merge queue: a head that was never evaluated fails in enforced, passes as neutral in shadow, and records no evaluation row', async () => {
  const enforced = fakeStore({ evaluations: {} });
  const enforcedGithub = fakeGithub({ inQueue: true });
  const result = await evaluate(enforced, enforcedGithub, { mergeGroup: true, eventHeadSha: QUEUE });
  assert.equal(result.ok, false);
  assert.equal(result.error_category, 'not_evaluated');
  assert.equal(enforcedGithub.state.gateRuns[0].conclusion, 'failure');
  assert.equal(enforcedGithub.state.gateRuns[0].output.title, '评估失败：尚无评估记录');
  assert.equal(actionValue(enforced.actionWrites[0], 'action'), 'queue_check_published');
  assert.equal(actionValue(enforced.actionWrites[0], 'head_sha'), HEAD);
  assert.equal(enforced.writes.length, 0);

  const shadow = fakeStore({ policyOverrides: { mode: 'shadow' }, evaluations: {} });
  const shadowGithub = fakeGithub({ inQueue: true });
  const shadowResult = await evaluate(shadow, shadowGithub, { mergeGroup: true, eventHeadSha: QUEUE });
  assert.equal(shadowResult.ok, false);
  assert.equal(shadowGithub.state.gateRuns[0].conclusion, 'neutral');
  assert.equal(actionValue(shadow.actionWrites[0], 'outcome'), 'neutral');
});

test('approval gate unreadable policy: a head gets no check, the merge queue gets a failing one, and nothing passes on an unknown mode', async () => {
  const head = fakeStore({ failPolicyRead: true });
  const headGithub = fakeGithub();
  const headResult = await evaluate(head, headGithub);
  assert.equal(headResult.ok, false);
  assert.equal(headResult.error_category, 'policy_unreadable');
  assert.equal(headGithub.state.gateRuns.length, 0);
  assert.equal(head.writes.length, 1);
  assert.equal(head.writes[0][EVALUATION_COLUMNS.indexOf('error_category')], 'policy_unreadable');

  const queue = fakeStore({ failPolicyRead: true });
  const queueGithub = fakeGithub({ inQueue: true });
  const queueResult = await evaluate(queue, queueGithub, { mergeGroup: true, eventHeadSha: QUEUE });
  assert.equal(queueResult.ok, false);
  assert.equal(queueResult.error_category, 'policy_unreadable');
  assert.equal(queueGithub.state.gateRuns[0].head_sha, QUEUE);
  assert.equal(queueGithub.state.gateRuns[0].conclusion, 'failure');
  assert.equal(queueGithub.state.gateRuns[0].output.title, '评估失败：策略不可读');
  assert.equal(actionValue(queue.actionWrites[0], 'action'), 'queue_check_published');
  assert.equal(queue.writes.length, 0);

});

test('approval gate merge decision: shadow and repositories without a policy are never held back; enforced refuses a head the policy has not allowed', async () => {
  const decide = (storeOptions, decisionOptions = {}) => approvalGateMergeDecision({
    store: fakeStore(storeOptions), repositoryId: '201', prNumber: 7, headSha: HEAD, initiator: 'github_write', via: 'enqueue', ...decisionOptions,
  });
  assert.deepEqual(await decide({ policy: null }, { headSha: '' }), { allowed: true });
  assert.deepEqual(await decide({ policyOverrides: { mode: 'shadow' } }), { allowed: true });
  assert.deepEqual(await decide({ evaluations: EVALUATED }), { allowed: true });

  // No evaluation yet: the policy has not had its say.
  const unevaluated = fakeStore({ evaluations: {} });
  const refused = await approvalGateMergeDecision({ store: unevaluated, repositoryId: '201', prNumber: 7, headSha: HEAD, initiator: 'console', via: 'merge' });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, 'not_evaluated');
  assert.match(refused.detail, /has not been evaluated yet/);
  assert.equal(actionValue(unevaluated.actionWrites[0], 'action'), 'merge');
  assert.equal(actionValue(unevaluated.actionWrites[0], 'outcome'), 'refused');
  assert.equal(actionValue(unevaluated.actionWrites[0], 'initiator'), 'console');
  assert.equal(JSON.parse(actionValue(unevaluated.actionWrites[0], 'detail')).reason, 'not_evaluated');

  assert.equal((await decide({ evaluations: { [HEAD]: [{ ...EVALUATED[HEAD][0], outcome: 'pending', missing_approvals: 2 }] } })).reason, 'blocked');
  assert.equal((await decide({ evaluations: { [HEAD]: [{ ...EVALUATED[HEAD][0], outcome: 'evaluation_failed' }] } })).reason, 'evaluation_failed');
  // Only the gate's own path needs the evaluation to allow an automatic enqueue.
  assert.equal((await decide({ evaluations: { [HEAD]: [{ ...EVALUATED[HEAD][0], would_auto_enqueue: 0 }] } })).allowed, true);
  assert.equal((await decide({ evaluations: { [HEAD]: [{ ...EVALUATED[HEAD][0], would_auto_enqueue: 0 }] } }, { initiator: 'approval_check', automatic: true })).reason, 'auto_enqueue_not_allowed');
  // Nothing is let through on an unreadable policy or evaluation, whatever the mode would have been.
  assert.equal((await decide({ failPolicyRead: true })).reason, 'policy_unreadable');
  assert.equal((await decide({ policyOverrides: { mode: 'shadow' }, failPolicyRead: true })).reason, 'policy_unreadable');
});

test('approval gate maintainers: a reviewer the collaborator cache does not list is asked of GitHub; one it lists is not', async () => {
  const review = (login, id) => ({ login, user_id: String(id), user_type: 'User', state: 'APPROVED' });
  const permitted = fakeGithub({ collaboratorPermissions: { newcomer: 'write' } });
  const [newcomer] = await gateApprovalActors(fakeStore(), '201', [review('newcomer', 222)], 'author', permitted);
  assert.equal(newcomer.is_maintainer, true);
  assert.ok(permitted.state.calls.some(call => call.path === '/repos/o/r/collaborators/newcomer/permission'));

  const reader = fakeGithub({ collaboratorPermissions: { newcomer: 'read' } });
  assert.equal((await gateApprovalActors(fakeStore(), '201', [review('newcomer', 222)], 'author', reader))[0].is_maintainer, false);

  // An error from GitHub leaves the reviewer uncounted instead of failing the evaluation.
  const failing = fakeGithub({ failPermissionLookup: true });
  assert.equal((await gateApprovalActors(fakeStore(), '201', [review('newcomer', 222)], 'author', failing))[0].is_maintainer, false);

  // A reviewer the cache knows, with any role, and a bot are not asked about.
  const cached = fakeGithub();
  const actors = await gateApprovalActors(fakeStore({ knownCollaborators: ['111', '333'], writeCollaborators: ['111'] }), '201', [review('maint', 111), review('reader', 333), { login: 'bot', user_id: '444', user_type: 'Bot', state: 'APPROVED' }], 'author', cached);
  assert.deepEqual(actors.map(actor => actor.is_maintainer), [true, false, false]);
  assert.equal(cached.state.calls.length, 0);
});
