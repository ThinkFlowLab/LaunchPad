import test from 'node:test';
import assert from 'node:assert/strict';
import { sha, TaskError } from '../../../../dist/agent/common.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { emptyRepositoryFixture } from '../../../fixtures/empty-repository-helpers.mjs';
import { loadConsoleShell } from '../../../fixtures/console-shell.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const cycleMs = 8 * 60 * 60 * 1000;
const review = { summary: 'Reviewed.', findings: [], requires_code_change: false, issue_requests_code: false, clarification_required: false, implementation_goal: '', request_quote: '' };
const issue = { number: 1, state: 'open', title: 'First issue', body: 'Please review this project.', labels: [{ name: 'bot-develop' }], assignees: [] };
const pull = { ...issue, id: 123, draft: false, user: { id: 999 }, head: { sha: 'a'.repeat(40), ref: 'bot/fix', repo: { id: 101 } }, base: { ref: 'main' } };

const conditions = [
  ['closed', 'review', 'issue', 'cancelled', 'object_closed_or_draft'],
  ['closed', 'development', 'issue', 'cancelled', 'object_closed_or_draft'],
  ['draft', 'review', 'pr', 'cancelled', 'object_closed_or_draft'],
  ['draft', 'development', 'pr', 'cancelled', 'object_closed_or_draft'],
  // A new head no longer supersedes (#770): the review prepares it afresh (this fixture has no Git cache to move the worktree
  // in place) and the development stops to prepare it with its work saved.
  ['head', 'review', 'pr', 'queued', 'pull_request_head_changed'],
  ['head', 'development', 'pr', 'retry_wait', 'pull_request_head_changed'],
  ['policy', 'review', 'issue', 'cancelled', 'repository_policy_disabled'],
  ['policy', 'development', 'issue', 'cancelled', 'repository_policy_disabled'],
  // An edit of the Issue no longer stops its development (#815): see 'an Issue edited during its development' in retry-recovery.test.mjs.
  // Who is assigned is the Manager's judgement when it starts development, not a recheck (except for Actions reports).
  ['label', 'development', 'issue', 'waiting_permission', 'development_not_approved'],
  ['owner', 'development', 'pr', 'waiting_permission', 'bot_pr_author_changed'],
  ['bot_pr_closed', 'development', 'issue', 'cancelled', 'object_closed_or_draft'],
];
for (const phase of ['model', 'publish']) for (const [condition, mode, targetType, status, code] of conditions) {
  test(`eight-hour ${mode}.${targetType} retry in ${phase} rechecks ${condition} before any model or publication`, async t => {
    const object = structuredClone(targetType === 'pr' ? pull : issue), botPR = structuredClone(pull);
    if (condition === 'closed') object.state = 'closed';
    if (condition === 'draft') object.draft = true;
    if (condition === 'head') object.head.sha = 'f'.repeat(40);
    if (condition === 'label') object.labels = [];
    if (condition === 'owner') object.user.id = 42;
    if (condition === 'bot_pr_closed') botPR.state = 'closed';
    let writes = 0;
    const h = await emptyRepositoryFixture(t, { github(path, send, res) {
      if (res.req.method !== 'GET') writes++;
      if (path.endsWith('/issues/1') || path.endsWith('/pulls/1')) { send(condition === 'bot_pr_closed' && path.endsWith('/pulls/1') ? botPR : object); return true; }
      if (/\/pulls\/1\/(files|reviews|comments)$/.test(path)) { send([]); return true; }
    } }); h.setBranch('ready');
    await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1,enabled=? WHERE repository_id='101'", condition === 'policy' ? 0 : 1);
    const input = { generic: true, delivery: phase === 'publish' ? (mode === 'development' ? 'pull_request' : 'review') : null, target: { type: targetType, number: 1, ...(targetType === 'pr' ? { ref: pull.head.sha } : {}) }, request: `${mode} #1`, object: targetType === 'pr' ? pull : issue, object_hash: sha(JSON.stringify([issue.title, issue.body])), context: { mode }, files: [], ...(condition === 'bot_pr_closed' ? { bot_pr: pull } : {}) };
    const entered = Date.now() - cycleMs;
    await seed(h.store, "UPDATE tasks SET kind='task.request',status='retry_wait',phase=?,input=?,head_sha=?,workspace_id='old',generation=1,retry_count=5,retry_error_code='model_unavailable',retry_cycle_started_at=?,next_run_at=? WHERE id=?",
      phase, JSON.stringify(input), pull.head.sha, entered, Date.now() - 1, h.taskId);
    await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', h.taskId), [mode === 'development' ? 'pull_request' : 'review'], 'role:manager', 'Fixture grant');
    if (condition === 'label') await seed(h.store, 'INSERT INTO task_development_basis VALUES(?,?,?,?)', h.taskId, 'label', JSON.stringify({ kind: 'label', label: 'bot-develop', labeled_by: 'maintainer' }), new Date().toISOString());
    if ((mode === 'development' && targetType === 'pr') || condition === 'bot_pr_closed') await seed(h.store, "INSERT INTO bot_pull_requests VALUES('101',1,'123','999','101','bot/fix',?,?,0)", pull.head.sha, h.taskId);
    if (phase === 'publish') {
      const records = new TaskRecords(h.store);
      const stagedResult = mode === 'development'
        ? { summary: 'Done.', change_title: 'Done', artifacts: [], delivery: 'pull_request' }
        : { summary: review.summary, artifacts: [], delivery: 'review', review_delivery: { target: { type: targetType, number: 1 }, summary: review.summary, findings: [], recommendation: 'comment', labels: [], resolved_comments: [] } };
      await seed(h.store, 'UPDATE tasks SET result=? WHERE id=?', JSON.stringify(stagedResult), h.taskId);
      const { requestPolicyHash } = await import('../../../../dist/tasks/pull-request.js');
      const cand = await records.submit(h.taskId, [{ kind: 'report', reference: `task:${h.taskId}:report`, version: 'v1', content: stagedResult }], [], stagedResult);
      await records.stage(h.taskId, cand.id, cand.revision, { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true }, undefined, mode === 'development' ? { policy_hash: await requestPolicyHash(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', h.taskId)) } : undefined);
      if (mode === 'development') await seed(h.store, 'INSERT INTO development_candidates VALUES(?,?)', h.taskId, JSON.stringify({ base_branch: 'main', base_sha: pull.head.sha, files: [], branch: 'bot/fix', owner_task_id: h.taskId }));
    }
    const task = await h.run();
    assert.deepEqual([task.status, task.error_code], [status, code]);
    assert.equal(task.retry_cycle_started_at, null); assert.equal(writes, 0);
    assert.equal(h.operations.includes('workspace_agent_start'), false); assert.equal(copyGet(h.store, 'SELECT count(*) n FROM model_requests').n, 0);
    // The task starts its next attempt on the new head, told why; a development's work is saved first.
    if (condition === 'head') {
      assert.equal(task.phase, 'prepare');
      if (mode === 'development' && targetType === 'pr') {
        assert.equal(JSON.parse(task.input).manager_feedback.code, code); assert.deepEqual([task.retry_count, task.retry_error_code], [0, null]);
        if (phase === 'model') assert.ok(copyGet(h.store, "SELECT 1 FROM task_history WHERE task_id=? AND type IN ('artifact_checkpoint','checkpoint_fault')", h.taskId));
      }
    }
    // Cancelled, superseded and replan/permission tasks never become eligible just because another slot passed.
    const attempt = task.attempt; await h.due(); await h.run(); assert.equal(copyGet(h.store, 'SELECT attempt FROM tasks WHERE id=?', h.taskId).attempt, attempt);
    // A review prepares the new head at once; a development first has the Manager decide how it continues (manager_feedback).
    if (condition === 'head' && mode === 'review' && targetType === 'pr') assert.equal(copyGet(h.store, 'SELECT head_sha FROM tasks WHERE id=?', h.taskId).head_sha, object.head.sha);
  });
}

const waits = [
  ['environment_not_ready', 'waiting_environment', 5000, 300000],
  ['environment_generation_changed', 'waiting_environment', 5000, 300000],
  ['repository_has_no_commit', 'waiting_configuration', 30000, 1800000],
  ['pr_head_pending', 'waiting_pr_head', 5000, 300000],
  ['task_runtime_failure', 'waiting_environment', 5000, 300000],
  ['model_authentication_failed', 'waiting_configuration', 30000, 1800000],
];
let cachedStatusPage;
const statusPage = () => cachedStatusPage ??= loadConsoleShell(() => [404, {}]);
for (const [code, state, base, cap] of waits) for (const inCycle of [false, true]) {
  test(`${code} keeps capped condition polling after five waits, with ${inCycle ? 'an existing' : 'no'} eight-hour cycle`, async t => {
    const h = await emptyRepositoryFixture(t); if (code !== 'repository_has_no_commit') h.setBranch('ready');
    const call = h.engine.manager.call.bind(h.engine.manager);
    h.engine.manager.call = async (method, path, body) => {
      if (method === 'GET' && path === '/v1/projects/101') {
        if (code === 'environment_not_ready') return { ...await call(method, path, body), state: 'failed' };
        if (code === 'task_runtime_failure') throw new Error('manager temporarily unavailable');
        if (!['repository_has_no_commit', 'environment_generation_changed'].includes(code)) throw new TaskError(code, state, 'Condition is not ready.');
      }
      return call(method, path, body);
    };
    if (code === 'task_runtime_failure') t.mock.method(console, 'error', () => {});
    const entered = inCycle ? Date.now() - 60000 : null;
    await seed(h.store, "UPDATE tasks SET retry_count=4,retry_error_code='model_unavailable',retry_cycle_started_at=?,generation=? WHERE id=?", entered, code === 'environment_generation_changed' ? 99 : null, h.taskId);
    for (let i = 0; i < 10; i++) {
      await h.due(); const before = Date.now(), task = await h.run(), after = Date.now(), delay = Math.min(base * 2 ** i, cap);
      assert.deepEqual([task.status, task.error_code, task.retry_count, task.retry_error_code, task.retry_cycle_started_at], [state, code, 4, 'model_unavailable', entered]);
      assert.ok(task.next_run_at >= before + delay && task.next_run_at <= after + delay, `${code} wait ${i + 1}: ${task.next_run_at - before} ms`);
    }
    const detail = (await h.admin('/api/tasks/' + h.taskId)).value.task;
    assert.equal(detail.retry_cycle_started_at, entered); assert.ok(!detail.error_cause.retry_cycle); assert.doesNotMatch(detail.error_cause.action, /8 小时/);
    const shown = JSON.parse(statusPage().run(`JSON.stringify((({ title, lines }) => [title, ...lines])(taskNow({ task: ${JSON.stringify(detail)} })))`));
    assert.doesNotMatch(shown.join('\n'), /8 小时|已重试|下次重试/); assert.equal(detail.error_cause.attempt_retry, false);
    if (code === 'repository_has_no_commit') assert.deepEqual(shown, ['仓库还没有提交，推送第一个提交后自动继续']);
    if (code === 'pr_head_pending') assert.deepEqual(shown, ['等 GitHub 更新 PR', '提交 — 已推送，PR 指向它后自动继续。']);
    const logs = (await h.admin('/api/tasks/' + h.taskId + '/logs')).value.logs.filter(log => log.cause);
    assert.equal(logs.length, 1, 'unchanged conditions are logged once even while a cycle is retained');
    assert.doesNotMatch(logs[0].cause.action, /8 小时/);
  });
}
