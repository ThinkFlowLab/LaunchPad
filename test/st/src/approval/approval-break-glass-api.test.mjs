import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { saveApprovalPolicy } from '../../../../dist/approval/index.js';
import { approvalBreakGlassApi } from '../../../../dist/approval/break-glass/api.js';
import { evaluateApprovalGate } from '../../../../dist/approval/gate/service.js';
import { approvalGateHeadEvaluated, approvalGateMergeDecision } from '../../../../dist/approval/gate/enqueue.js';
import { runApprovalStickinessSweep } from '../../../../dist/approval/gate/sweep.js';
import { stickySweepCandidates } from '../../../../dist/approval/gate/sticky-storage.js';

/**
 * Break-glass windows against the platform's storage (#46): what the console API writes and refuses, the evaluation
 * under a window, the merge decision while the window is open and once it is over, the daily sweep that brings the head
 * back, the approvals given under a window, and the sweep candidates of two pull requests with one head.
 */

const HEAD = 'c'.repeat(40);
const NEXT = 'd'.repeat(40);
const NOW = Date.parse('2026-12-27T06:00:00Z');
const MINUTE = 60_000;
const sha = char => char.repeat(40);

const policy = (overrides = {}) => ({
  definitions_version: '2026-12-approval-policy-v1',
  mode: 'enforced',
  background: 'A billing service.',
  risk_types: [{ id: 'routine', name: 'Routine change', description: 'Small change with tests.', required_approvals: 1, required_signals: [], auto_enqueue_when_green: false, ...overrides }],
  invariants: [],
  human_decision_triggers: [],
});

const file = (blob) => ({ filename: 'src/report.ts', previous_filename: null, status: 'modified', additions: 1, deletions: 0, sha: sha(blob), patch: '@@ -1 +1 @@\n-base\n+first' });
const workflowFile = { filename: '.github/workflows/ci.yml', previous_filename: null, status: 'modified', additions: 1, deletions: 0, sha: sha('w'), patch: '@@ -1 +1 @@\n-base\n+first' };

/** The pull request as GitHub answers the gate's reads; every check run and comment write is recorded. */
function fakeGithub(prNumber) {
  const state = { head: HEAD, files: [file('a')], comments: [], gateRuns: [], nextId: 500, reviews: [], closed: false };
  const root = `/repos/acme/widget/pulls/${prNumber}`;
  return {
    state,
    permissions: { checks: 'write', pull_requests: 'write', issues: 'write' },
    path: suffix => `/repos/acme/widget${suffix}`,
    async request(method, path, body) {
      if (path === root) {
        return { number: prNumber, state: state.closed ? 'closed' : 'open', merged: false, draft: false, title: 'Add a report', user: { login: 'author' }, head: { sha: state.head }, base: { ref: 'main' }, changed_files: state.files.length };
      }
      if (path.startsWith(`${root}/files?`)) return state.files;
      if (path.startsWith(`${root}/reviews?`)) return state.reviews;
      if (path.startsWith('/repos/acme/widget/commits/') && path.includes('check-runs?')) return { check_runs: [] };
      if (method === 'POST' && path === '/repos/acme/widget/check-runs') {
        const run = { id: state.nextId++, ...body };
        state.gateRuns.push(run);
        return run;
      }
      if (method === 'POST' && path === `/repos/acme/widget/issues/${prNumber}/comments`) {
        state.comments.push(body);
        return { id: state.comments.length, ...body };
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  };
}

/** A classifier that matches the routine type, and keeps an approval across a change when it is asked. */
const classifier = (matched = ['routine']) => async () => async messages =>
  JSON.stringify(messages.user.includes('change_since_approval') ? { keep: true } : { matched_risk_type_ids: matched });

/** A console account. `login` is the GitHub login the account is linked to. */
const consoleUser = (overrides = {}) => ({ id: 'console-user', username: 'opener', role: 'super_admin', csrf: '', repositories: ['201', '202', '203'], github: undefined, ...overrides });

const lastRun = github => github.state.gateRuns.at(-1);

/** Audit rows are written in the background, so they are awaited. */
async function audits(store, action) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const rows = await store.pg.sql`SELECT action, resource_id, repository_id FROM audit WHERE action = ${action}`;
    if (rows.length) return rows;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return [];
}

async function project(t) {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  for (const id of ['201', '202', '203']) {
    await repository(admin, acc.id, id);
    await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
      VALUES ('11', ${id}, '111', 'maint', 'write')`;
  }
  let clock = NOW;
  const evaluate = options => evaluateApprovalGate({ classifierFactory: classifier(options.matched), log: () => {}, ...options, now: () => clock });
  const api = (store, github, method, path, input, user = consoleUser()) =>
    approvalBreakGlassApi(store, user, method, new URL(`http://console${path}`), input ?? {}, { now: () => clock, github, githubUrl: 'https://api.github.test', evaluate });
  return { h, clock: () => clock, advance: minutes => { clock += minutes * MINUTE; }, evaluate, api };
}

test("break-glass: a window lets a head through without the project's approvals, ends by time, and the sweep brings the head back", async (t) => {
  const { h, clock, advance, evaluate, api } = await project(t);
  const gh = fakeGithub(7);
  const open = (input, user) => api(h.store, gh, 'POST', '/api/repositories/201/break-glass', input, user);
  const decision = (overrides = {}) => approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber: 7, headSha: gh.state.head, initiator: 'console', via: 'merge', now: clock, ...overrides });
  const windows = async () => (await h.store.pg.sql`SELECT window_number, pr_number, ended_at, end_reason, end_note, review_resolution FROM approval_break_glass_windows WHERE repository_id = '201' ORDER BY window_number`).map(row => ({ ...row }));
  const heads = async () => (await h.store.pg.sql`SELECT window_number, head_sha, purpose, initiator, strict_required_approvals FROM approval_break_glass_heads WHERE repository_id = '201' ORDER BY purpose, head_sha`)
    .map(row => ({ ...row, head_sha: row.head_sha.slice(0, 1) }));

  // A repository without a saved, enforced policy has nothing a window could lift.
  await assert.rejects(open({ pr_number: 7, reason: 'payment outage' }), (error) => error.status === 409 && error.code === 'break_glass_policy_not_enforced');
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  assert.equal((await evaluate({ store: h.store, repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD, github: gh })).record.outcome, 'pending');
  assert.equal(lastRun(gh).conclusion, 'failure');

  // The request is checked before anything is written.
  for (const input of [{ pr_number: 7, reason: 'rollback', duration_minutes: 5 }, { pr_number: 7, reason: '  ' }, { pr_number: 0, reason: 'rollback' }, { pr_number: 7, reason: 'rollback', extend: true }]) {
    await assert.rejects(open(input), (error) => error.status === 400);
  }
  // An account that may not save the policy may not open a window.
  await assert.rejects(open({ pr_number: 7, reason: 'rollback' }, consoleUser({ role: 'project_admin' })), (error) => error.status === 403);

  const REASON = 'payment outage: roll back the fee change';
  const opened = await open({ pr_number: 7, reason: REASON, duration_minutes: 30 });
  assert.equal(opened.window_number, 1);
  assert.equal(opened.status, 'open');
  assert.equal(opened.opener_is_pr_author, false);
  assert.equal(opened.reason, REASON);
  assert.equal(opened.expires_at, new Date(NOW + 30 * MINUTE).toISOString());
  assert.equal(opened.review.closed, false);
  // The head is evaluated at once, and the check says so by the window's number and end time alone.
  assert.equal(opened.evaluation.outcome, 'satisfied');
  assert.equal(opened.evaluation.allows_merge, true);
  assert.equal(opened.evaluation.required_approvals, 0);
  assert.equal(lastRun(gh).conclusion, 'success');
  assert.ok(lastRun(gh).output.summary.includes(`- 紧急通道：第 1 号，结束于 ${new Date(NOW + 30 * MINUTE).toISOString().slice(0, 16).replace('T', ' ')} UTC；`));
  assert.equal(lastRun(gh).output.summary.includes(REASON), false);
  assert.deepEqual(await windows(), [{ window_number: 1, pr_number: 7, ended_at: null, end_reason: null, end_note: null, review_resolution: null }]);
  // The evaluation rests on the window, and keeps what the head needed without it.
  assert.deepEqual(await heads(), [{ window_number: 1, head_sha: 'c', purpose: 'evaluation', initiator: 'approval_check', strict_required_approvals: 1 }]);

  // A person's merge goes through and is recorded with the window; the gate's own enqueue does not.
  assert.deepEqual(await decision(), { allowed: true });
  assert.deepEqual(await decision({ initiator: 'approval_check', via: 'enqueue', automatic: true }), {
    allowed: false,
    reason: 'auto_enqueue_not_allowed',
    detail: 'its latest evaluation (policy r1) allows the merge but not an automatic enqueue.',
  });
  assert.deepEqual(await heads(), [
    { window_number: 1, head_sha: 'c', purpose: 'evaluation', initiator: 'approval_check', strict_required_approvals: 1 },
    { window_number: 1, head_sha: 'c', purpose: 'merge', initiator: 'console', strict_required_approvals: null },
  ]);
  const refused = await h.store.pg.sql`SELECT detail FROM approval_gate_actions WHERE repository_id = '201' AND pr_number = 7 AND outcome = 'refused' AND action = 'enqueue'`;
  assert.equal(refused.length, 1);
  assert.equal(refused[0].detail.break_glass_window, 1);

  // One window at a time, and no review of a window that is still open.
  await assert.rejects(open({ pr_number: 7, reason: 'once more' }), (error) => error.status === 409 && error.code === 'break_glass_window_open');
  await assert.rejects(api(h.store, gh, 'POST', '/api/repositories/201/break-glass/9/end', { note: 'typo' }), (error) => error.status === 404 && error.code === 'break_glass_window_not_found');
  await assert.rejects(api(h.store, gh, 'POST', '/api/repositories/201/break-glass/1/review', { resolution: 'too early' }), (error) => error.status === 409 && error.code === 'break_glass_window_still_open');

  // Once the window ran out of time the evaluation no longer speaks for the head.
  advance(31);
  assert.equal((await api(h.store, gh, 'GET', '/api/repositories/201/break-glass')).windows[0].status, 'expired');
  const stale = await decision();
  assert.equal(stale.allowed, false);
  assert.equal(stale.reason, 'evaluation_stale');
  assert.equal(stale.detail_code, 'break_glass_ended');
  assert.ok(stale.detail.includes('break-glass window #1'));
  const staleRow = await h.store.pg.sql`SELECT detail FROM approval_gate_actions WHERE repository_id = '201' AND pr_number = 7 AND action = 'merge' AND outcome = 'refused'`;
  assert.equal(staleRow[0].detail.stale_detail, 'break_glass_ended');
  assert.equal(staleRow[0].detail.break_glass_window, 1);

  // The daily sweep finds the head, evaluates it again without the window, and tells the pull request by the label alone.
  const candidates = await stickySweepCandidates(h.store.pg.sql, new Date(NOW + 31 * MINUTE).toISOString());
  assert.deepEqual(candidates.map(candidate => candidate.pr_number), [7]);
  const swept = await runApprovalStickinessSweep({ store: h.store, now: () => NOW + 31 * MINUTE, log: () => {}, evaluate: options => evaluate({ ...options, github: gh }) });
  assert.equal(swept.evaluated, 1);
  assert.equal(lastRun(gh).conclusion, 'failure');
  assert.equal(gh.state.comments.length, 1);
  assert.ok(gh.state.comments[0].body.includes('<!-- launchpad: approval-stickiness -->'));
  assert.ok(gh.state.comments[0].body.includes('- 不再计入的批准：紧急通道已结束'));
  assert.equal(gh.state.comments[0].body.includes(REASON), false);
  assert.deepEqual(await heads(), [{ window_number: 1, head_sha: 'c', purpose: 'merge', initiator: 'console', strict_required_approvals: null }]);
  const blocked = await decision();
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'blocked');
  // The window left the audit, and its review is open until a conclusion is written.
  assert.deepEqual((await audits(h.store, 'repository.break_glass.opened')).map(row => [row.resource_id, row.repository_id]), [['201#7/1', '201']]);
  await api(h.store, gh, 'POST', '/api/repositories/201/break-glass/1/review', { resolution: 'A bad fee configuration; the rollback was right and complete.' });
  assert.equal((await api(h.store, gh, 'GET', '/api/repositories/201/break-glass/1')).review.closed, true);

  // The next window counts from two, and marks the first one as expired.
  advance(5);
  const second = await open({ pr_number: 7, reason: 'the fix needs a follow-up' });
  assert.equal(second.window_number, 2);
  assert.equal(second.evaluation.outcome, 'satisfied');
  const listed = await windows();
  assert.equal(listed[0].end_reason, 'expired');
  assert.notEqual(listed[0].ended_at, null);
  assert.equal(listed[1].ended_at, null);
  // An open window sorts after none: a window whose review is not closed comes first.
  const all = await api(h.store, gh, 'GET', '/api/repositories/201/break-glass');
  assert.deepEqual(all.windows.map(window => [window.window_number, window.status, window.review.closed]), [[2, 'open', false], [1, 'expired', true]]);
});

test('break-glass: the opener may be the author, and the platform floor, the audit and the review then stand', async (t) => {
  const { h, clock, evaluate, api } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const gh = fakeGithub(7);
  gh.state.files = [workflowFile];
  const open = (input, user) => api(h.store, gh, 'POST', '/api/repositories/201/break-glass', input, user);

  const opened = await open({ pr_number: 7, reason: 'hotfix by the author' }, consoleUser({ github: { login: 'Author', avatar_url: '' } }));
  assert.equal(opened.opener_is_pr_author, true);
  // With the author as the opener the platform floor is the only approval left, and it holds.
  assert.equal(opened.evaluation.outcome, 'pending');
  assert.equal(opened.evaluation.required_approvals, 1);
  assert.equal(opened.evaluation.allows_merge, false);
  assert.equal(lastRun(gh).conclusion, 'failure');
  const merge = await approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber: 7, headSha: HEAD, initiator: 'console', via: 'merge', now: clock });
  assert.equal(merge.allowed, false);
  assert.equal(merge.reason, 'blocked');
  const row = await h.store.pg.sql`SELECT opener_is_pr_author, author_login, opener_login, opened_by FROM approval_break_glass_windows WHERE repository_id = '201'`;
  assert.deepEqual({ ...row[0] }, { opener_is_pr_author: 1, author_login: 'author', opener_login: 'Author', opened_by: 'console-user' });
  // The window is on record with its flag, its audit is written, and its review waits: none of it can be skipped.
  const listed = await api(h.store, gh, 'GET', '/api/repositories/201/break-glass?pr_number=7');
  assert.equal(listed.windows.length, 1);
  assert.equal(listed.windows[0].opener_is_pr_author, true);
  assert.equal(listed.windows[0].review.closed, false);
  assert.equal((await audits(h.store, 'repository.break_glass.opened')).length, 1);
});

test('break-glass: a pull request that matched none of the project\'s risk types keeps the platform\'s fallback approval', async (t) => {
  const { h, api, evaluate: base } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const gh = fakeGithub(7);
  // Product: the fallback is not relaxed (issue #46, comment 8113338994).
  const evaluate = options => base({ ...options, matched: [] });
  const opened = await approvalBreakGlassApi(h.store, consoleUser(), 'POST', new URL('http://console/api/repositories/201/break-glass'), { pr_number: 7, reason: 'no type matched' }, { now: () => NOW, github: gh, evaluate });
  assert.equal(opened.status, 'open');
  assert.equal(opened.evaluation.outcome, 'pending');
  assert.equal(opened.evaluation.required_approvals, 1);
  assert.equal(opened.evaluation.allows_merge, false);
  const heads = await h.store.pg.sql`SELECT purpose FROM approval_break_glass_heads WHERE repository_id = '201'`;
  assert.deepEqual(heads.map(row => row.purpose), []);
});

test('break-glass: a window ended early evaluates the head again at once', async (t) => {
  const { h, clock, evaluate, api } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const gh = fakeGithub(7);
  await api(h.store, gh, 'POST', '/api/repositories/201/break-glass', { pr_number: 7, reason: 'wrong pull request' });
  const ended = await api(h.store, gh, 'POST', '/api/repositories/201/break-glass/1/end', { note: 'opened for the wrong pull request' });
  assert.equal(ended.status, 'ended_early');
  assert.equal(ended.end_reason, 'ended_early');
  assert.equal(ended.end_note, 'opened for the wrong pull request');
  assert.equal(ended.evaluation.outcome, 'pending');
  assert.equal(lastRun(gh).conclusion, 'failure');
  assert.equal(gh.state.comments.length, 1);
  assert.ok(gh.state.comments[0].body.includes('- 不再计入的批准：紧急通道已结束'));
  // A window that is over cannot be ended again.
  await assert.rejects(api(h.store, gh, 'POST', '/api/repositories/201/break-glass/1/end', { note: 'again' }), (error) => error.status === 409 && error.code === 'break_glass_window_not_open');
  assert.equal((await audits(h.store, 'repository.break_glass.ended')).length, 1);
  const merge = await approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber: 7, headSha: HEAD, initiator: 'console', via: 'merge', now: clock });
  assert.equal(merge.reason, 'blocked');
});

test('break-glass: an approval given under a window is judged by the ordinary rule once the window is over', async (t) => {
  const { h, clock, advance, evaluate, api } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const gh = fakeGithub(7);
  await api(h.store, gh, 'POST', '/api/repositories/201/break-glass', { pr_number: 7, reason: 'incident' });
  // A maintainer approves the head while the window is open; the head is not evaluated again before the window ends.
  gh.state.reviews.push({ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: new Date(NOW + MINUTE).toISOString(), body: 'Looks good' });
  advance(61);
  gh.state.head = NEXT;
  gh.state.files = [file('b')];
  const carried = await evaluate({ store: h.store, repositoryId: '201', prNumber: 7, trigger: 'pr_synchronize', eventHeadSha: NEXT, github: gh });
  assert.equal(carried.ok, true);
  assert.equal(carried.record.outcome, 'satisfied');
  assert.equal(carried.record.required_approvals, 1);
  const decisions = await h.store.pg.sql`SELECT outcome, reason, bound_sha FROM approval_sticky_decisions WHERE repository_id = '201' AND pr_number = 7`;
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].outcome, 'kept_incremental');
  assert.equal(gh.state.comments.length, 0);
  assert.deepEqual(await approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber: 7, headSha: NEXT, initiator: 'console', via: 'merge', now: clock }), { allowed: true });

  // A pull request that never had a window reads the requirement its evaluation recorded, as before.
  await saveApprovalPolicy(h.store, '202', policy({ required_approvals: 0 }), 'admin');
  const other = fakeGithub(9);
  other.state.reviews.push({ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: new Date(NOW).toISOString(), body: 'Looks good' });
  assert.equal((await evaluate({ store: h.store, repositoryId: '202', prNumber: 9, trigger: 'pr_opened', eventHeadSha: HEAD, github: other })).record.required_approvals, 0);
  await saveApprovalPolicy(h.store, '202', policy(), 'admin');
  other.state.head = NEXT;
  other.state.files = [file('b')];
  const raised = await evaluate({ store: h.store, repositoryId: '202', prNumber: 9, trigger: 'pr_synchronize', eventHeadSha: NEXT, github: other });
  assert.equal(raised.record.outcome, 'pending');
  const original = await h.store.pg.sql`SELECT outcome, reason FROM approval_sticky_decisions WHERE repository_id = '202' AND pr_number = 9`;
  assert.equal(original[0].outcome, 'invalidated');
  assert.equal(original[0].reason, 'requirement_raised');
});

test('break-glass: the gate does not enqueue by itself under a window', async (t) => {
  const { h, evaluate } = await project(t);
  await saveApprovalPolicy(h.store, '203', policy({ auto_enqueue_when_green: true }), 'admin');
  const gh = fakeGithub(5);
  const under = await evaluate({ store: h.store, repositoryId: '203', prNumber: 5, trigger: 'pr_opened', eventHeadSha: HEAD, github: gh });
  assert.equal(under.record.outcome, 'pending');
  await h.store.pg.sql`INSERT INTO approval_break_glass_windows(repository_id, window_number, pr_number, head_sha, opened_by, opener_is_pr_author, reason, started_at, expires_at)
    VALUES ('203', 1, 5, ${HEAD}, 'console-user', 0, 'enqueue must wait', ${new Date(NOW).toISOString()}, ${new Date(NOW + 60 * MINUTE).toISOString()})`;
  const relaxed = await evaluate({ store: h.store, repositoryId: '203', prNumber: 5, trigger: 'review_changed', github: gh });
  assert.equal(relaxed.record.outcome, 'satisfied');
  assert.equal(relaxed.record.would_auto_enqueue, false);
  assert.equal('auto_enqueued' in relaxed, false);
});

test('sweep candidates: two pull requests with one head are told apart (Security observation 1)', async (t) => {
  const { h, evaluate } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const approved = fakeGithub(7);
  approved.state.reviews.push({ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: new Date(NOW).toISOString(), body: 'Looks good' });
  await evaluate({ store: h.store, repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD, github: approved });
  const bare = fakeGithub(8);
  assert.equal((await evaluate({ store: h.store, repositoryId: '201', prNumber: 8, trigger: 'pr_opened', eventHeadSha: HEAD, github: bare })).record.outcome, 'pending');
  // Both heads are the same commit. The second head is given what an evaluation made before approvals' expiry times
  // were kept with the evaluation left behind: no listing and no decision.
  await h.store.pg.sql`DELETE FROM approval_head_snapshots WHERE repository_id = '201' AND pr_number = 8`;
  const candidates = await stickySweepCandidates(h.store.pg.sql, new Date(NOW).toISOString());
  // The first pull request's decision for the same commit does not count for the second one.
  assert.ok(candidates.some(candidate => candidate.pr_number === 8 && candidate.head_sha === HEAD));
  assert.equal(candidates.some(candidate => candidate.pr_number === 7), false);
});

test('merge decision: a pull request does not adopt another pull request\'s evaluation under a window for the same head (review finding F1)', async (t) => {
  const { h, clock, evaluate, api } = await project(t);
  await saveApprovalPolicy(h.store, '201', policy(), 'admin');
  const under = fakeGithub(7);
  const bare = fakeGithub(8);
  // Both pull requests point at the same commit, and neither has the approval the policy asks for.
  assert.equal((await evaluate({ store: h.store, repositoryId: '201', prNumber: 8, trigger: 'pr_opened', eventHeadSha: HEAD, github: bare })).record.outcome, 'pending');
  // A window is opened for the first pull request alone; its head is then found satisfied because of the window.
  const opened = await api(h.store, under, 'POST', '/api/repositories/201/break-glass', { pr_number: 7, reason: 'payment outage', duration_minutes: 30 });
  assert.equal(opened.evaluation.outcome, 'satisfied');
  const decision = prNumber => approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber, headSha: HEAD, initiator: 'console', via: 'merge', now: clock });
  // The first pull request's own decision is allowed under its window.
  assert.deepEqual(await decision(7), { allowed: true });
  // The second pull request has no window and no approval. The evaluation stored for the same commit is the first
  // pull request's, so it is not adopted: the decision waits for the second pull request's own evaluation.
  const other = await decision(8);
  assert.equal(other.allowed, false);
  assert.equal(other.reason, 'not_evaluated');
  // The check the merge queue's path makes of a head is told apart in the same way.
  assert.equal(await approvalGateHeadEvaluated(h.store, '201', 7, HEAD), true);
  assert.equal(await approvalGateHeadEvaluated(h.store, '201', 8, HEAD), false);
});
