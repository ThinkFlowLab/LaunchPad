import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #47: the steward panel on the task detail page (#/tasks/<id>). It is shown for a steward task about one pull request
// alone, which the detail says with `steward`. The panel reads the pull request by itself, and says one neutral sentence
// when the service refuses the read; it is not a failed read.

const scripts = ['static/app.js', 'static/views.js', 'static/workspace.js'];
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');
const ADDRESS = 'GET /api/repositories/301/steward/pull-requests/7';
const stewardTask = { id: 'steward-1', kind: 'task.request', status: 'queued', repository_id: '301', object_number: 7, summary: 'steward' };
const stewardDetail = { steward: { capability: 'ci_failure_watch' } };
const status = {
  repository_id: '301', pr_number: 7, pause: null, can_resume: false,
  budgets: { pull_request_actions: { used: 0, limit: 6, exhausted: false }, consecutive_failures: { used: 0, limit: 3, exhausted: false } },
  actions: [],
};
const reads = page => page.requests.filter(request => request === ADDRESS).length;

test('the task detail page shows the steward panel of a steward task about one pull request, and reads it again when the task changes status', async () => {
  const page = loadConsole(scripts, (method, path) => path === '/api/repositories/301/steward/pull-requests/7' && method === 'GET' ? [200, status] : [404, {}]);
  const bar = page.run("document.getElementById('task-steward-bar')");
  page.run(`renderTaskSummaryBody(${JSON.stringify(stewardTask)}, ${JSON.stringify(stewardDetail)})`);
  await settle();
  assert.equal(bar.hidden, false);
  const panel = bar.querySelectorAll('.steward-panel');
  assert.equal(panel.length, 1);
  assert.equal(panel[0].dataset.repositoryId, '301');
  assert.equal(panel[0].dataset.prNumber, '7');
  assert.equal(panel[0].querySelectorAll('h4')[0].textContent, 'steward 面板');
  assert.ok(text(panel[0]).includes('未暂停'), 'the panel read the pull request');
  assert.equal(reads(page), 1);

  // Drawn again for the same task, it is not read again; a change of the task's status reads it again.
  page.run(`renderTaskSummaryBody(${JSON.stringify(stewardTask)}, ${JSON.stringify(stewardDetail)})`);
  await settle();
  assert.equal(reads(page), 1);
  page.run(`renderTaskSummaryBody(${JSON.stringify({ ...stewardTask, status: 'done' })}, ${JSON.stringify(stewardDetail)})`);
  await settle();
  assert.equal(reads(page), 2);
  assert.equal(bar.querySelectorAll('.steward-panel').length, 1, 'the earlier panel gives way to the new one');
});

test('a task that is not a steward task about one pull request has no steward panel and asks for nothing; a refused read is one sentence', async () => {
  const page = loadConsole(scripts, () => [403, { error: 'steward_pull_request_forbidden' }]);
  const bar = page.run("document.getElementById('task-steward-bar')");
  page.run(`renderTaskSummaryBody(${JSON.stringify({ ...stewardTask, id: 'plain-1' })}, { steward: null })`);
  assert.equal(bar.hidden, true, 'an ordinary task has no panel');
  assert.equal(bar.children.length, 0);
  page.run(`renderTaskSummaryBody(${JSON.stringify({ ...stewardTask, id: 'issue-1', object_number: undefined })}, ${JSON.stringify(stewardDetail)})`);
  assert.equal(bar.hidden, true, 'a steward task that is not about a pull request has no panel either');
  assert.deepEqual(page.requests, [], 'nothing was asked for');

  page.run(`renderTaskSummaryBody(${JSON.stringify(stewardTask)}, ${JSON.stringify(stewardDetail)})`);
  await settle();
  assert.equal(bar.hidden, false);
  assert.equal(bar.querySelectorAll('.console-state-error').length, 0, 'a refusal is not a failed read');
  assert.deepEqual(bar.querySelectorAll('.steward-panel-refused').map(text), ['只有这个 PR 的作者和项目管理员能查看 steward 状态。']);
});
