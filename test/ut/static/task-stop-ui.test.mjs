import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';
import { explainFailure } from '../../../dist/agent/failures.js';

const stoppedTask = (error_code, status, stopped) => ({ id: 't1', task_id: 't1', repository_id: '101', kind: 'task.request', summary: '修复同步失败', priority: 'P2', phase: 'model', attempt: 1,
  status, error_code, error_cause: explainFailure(error_code, status), stopped, created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-02T00:00:00Z', waiting_since: '2027-01-02T00:00:00Z' });
const text = node => node ? (node.textContent || '') + node.children.map(text).join('') : '';
const at = '2027-01-02T02:20:00.000Z';

test('a paused task names who paused it and when, without a fault, a code or a request for repair', () => {
  const page = loadConsoleShell();
  const when = page.run(`timestamp('${at}')`), rest = '已有进度和证据都保留；需要继续时点「重试」。';
  const sentence = task => page.run(`taskStopText(${JSON.stringify(task)})`);
  const mine = stoppedTask('user_pause', 'paused', { by: 'self', name: 'alice', at });
  assert.equal(sentence(mine), `你于 ${when} 暂停了这个任务。${rest}`);
  assert.equal(sentence(stoppedTask('user_pause', 'paused', { by: 'user', name: 'alice', at })), `alice 于 ${when} 暂停了这个任务。${rest}`);
  // A project administrator cannot read names, and older tasks have no record at all.
  assert.equal(sentence(stoppedTask('user_pause', 'paused', { by: 'user', name: null, at })), `有人于 ${when} 暂停了这个任务。${rest}`);
  assert.equal(sentence(stoppedTask('user_pause', 'paused')), `有人暂停了这个任务。${rest}`);
  assert.equal(sentence(stoppedTask('manager_pause', 'paused', { by: 'manager', name: null, at })), `项目 Manager 于 ${when} 暂停了这个任务。${rest}`);
  assert.equal(sentence(stoppedTask('user_cancel', 'cancelled', { by: 'self', name: null, at })), `你于 ${when} 取消了这个任务。`);
  // Only the stop itself: a retried task that still carries the code, or a pause for another reason, reads as before.
  assert.equal(sentence(stoppedTask('user_pause', 'queued')), null);
  assert.equal(sentence(stoppedTask('bot_pr_author_changed', 'paused')), null);

  page.run(`renderTaskSummaryBody(${JSON.stringify(mine)}, {})`);
  // The status line says it once; the fault box stays away.
  assert.equal(page.$('task-fault-box').hidden, true);
  assert.equal(page.run(`liveText(${JSON.stringify(mine)})`), sentence(mine));
  assert.equal(page.run(`taskNextStep(${JSON.stringify(mine)}, null, null)`), sentence(mine));
  // A real fault afterwards opens the fault box.
  page.run(`renderTaskSummaryBody(${JSON.stringify(stoppedTask('model_review_invalid', 'failed'))}, {})`);
  assert.equal(page.$('task-fault-box').hidden, false);
  assert.match(text(page.$('task-fault-box')), /^异常原因：/);
});

test('an open row, the list of runs and the card of a stopped task show the same state as the task page for a paused task', () => {
  const page = loadConsoleShell();
  const task = stoppedTask('user_pause', 'paused', { by: 'self', name: null, at });
  const sentence = page.run(`taskStopText(${JSON.stringify(task)})`);
  const item = { object_type: 'task', number: null, task, stages: [], headline: { now: '已暂停', blocked_on: null, waiting_on: { actor: 'human', label: '已暂停' } } };
  const detail = { attention: { decisions: [], blockers: [task], can_write_tasks: true } };
  for (const render of [`renderWorkDetail(${JSON.stringify(item)}, { detail: ${JSON.stringify(detail)} }, {})`, `[renderWorkbenchTaskRow(${JSON.stringify(task)})]`, `[renderWorkbenchBlockerRow(${JSON.stringify(task)})]`]) {
    const shown = page.run(render).map(text).join('');
    assert.ok(shown.includes(sentence), shown);
    assert.doesNotMatch(shown, /user_pause|维护者|已阻塞/);
  }
});

test('a stopped task with its name and priority right above does not say them twice', () => {
  const page = loadConsoleShell(), task = { ...stoppedTask('model_review_invalid', 'failed'), priority: 'P0' };
  const card = options => text(page.run(`renderWorkbenchBlockerRow(${JSON.stringify(task)}, ${JSON.stringify(options)})`)), title = page.run(`humanTaskTitle(${JSON.stringify(task)})`);
  assert.ok(title);
  const alone = card({}), named = card({ named: true });
  assert.ok(alone.includes(title) && alone.includes('P0'), alone);
  assert.ok(!named.includes(title) && !named.includes('P0'), named);
});
