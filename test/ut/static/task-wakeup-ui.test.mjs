import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app/states.js',
  'static/app/state.js',
  'static/app/boot.js',
  'static/app/api.js',
  'static/app/addresses.js',
  'static/views.js',
  'static/workspace.js',
];

function collectText(node) {
  if (!node) return '';
  const parts = [];
  if (node.textContent) parts.push(node.textContent);
  for (const child of node.children || []) parts.push(collectText(child));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

const wakeAt = Date.UTC(2026, 11, 15, 1, 0, 0);
const timerSub = {
  id: 'wake-1',
  task_id: 't1',
  events: [],
  hints: { scheduled: true, previous_status: 'paused', previous_error_code: 'user_pause' },
  note: '早上核对 CI',
  state: 'active',
  timeout_at: wakeAt,
  wake_reason: null,
};
const pausedTask = { id: 't1', repository_id: '101', kind: 'task.request', status: 'paused', error_code: 'user_pause', summary: '修复同步失败', target: { type: 'issue', number: 1237 } };

test('an arranged wakeup reads as a timer, not as a webhook wait, and can be cancelled from the bar', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const detail = { can_manage: true, event_subscriptions: [timerSub] };
  page.run(`renderTaskHeader(${JSON.stringify(pausedTask)}, ${JSON.stringify(detail)}); renderTaskSummaryBody(${JSON.stringify(pausedTask)}, ${JSON.stringify(detail)})`);

  const bar = page.$('task-external-bar').querySelector('.task-ext-subscriptions');
  const text = collectText(bar);
  assert.match(text, /定时唤醒/);
  assert.match(text, /将于/);
  assert.match(text, /早上核对 CI/);
  assert.doesNotMatch(text, /超时唤醒/, 'a timer is the reason the task waits, not a fallback');
  assert.doesNotMatch(text, /仓库事件/);

  const cancel = bar.querySelector('.task-ext-sublink');
  assert.equal(cancel.textContent, '取消定时');
  assert.equal(cancel.dataset.testid, 'bar-cancel-wakeup-wake-1');
});

test('a parked task offers one wakeup at a time, and only to someone who may manage it', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  page.run(`renderTaskHeader(${JSON.stringify(pausedTask)}, ${JSON.stringify({ can_manage: true, event_subscriptions: [] })})`);
  const actions = collectText(page.$('task-actions'));
  assert.match(actions, /定时唤醒/);

  const reader = loadConsole(scripts, async () => [200, {}]);
  reader.run(`renderTaskHeader(${JSON.stringify(pausedTask)}, ${JSON.stringify({ can_manage: false, event_subscriptions: [] })})`);
  assert.doesNotMatch(collectText(reader.$('task-actions')), /定时唤醒/);

  const arranged = loadConsole(scripts, async () => [200, {}]);
  arranged.run(`renderTaskHeader(${JSON.stringify(pausedTask)}, ${JSON.stringify({ can_manage: true, event_subscriptions: [timerSub] })})`);
  assert.doesNotMatch(collectText(arranged.$('task-actions')), /定时唤醒/, 'one timer is enough; the bar owns the cancel');

  const running = loadConsole(scripts, async () => [200, {}]);
  running.run(`renderTaskHeader(${JSON.stringify({ ...pausedTask, status: 'running' })}, ${JSON.stringify({ can_manage: true, event_subscriptions: [] })})`);
  assert.doesNotMatch(collectText(running.$('task-actions')), /定时唤醒/, 'a running task has nothing to resume');
});

test('the subscriptions card names the timer, its wake time and its own cancel action', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const card = page.run(`taskSubscriptionsCard(${JSON.stringify(pausedTask)}, ${JSON.stringify([timerSub])}, true)`);
  const text = collectText(card);
  assert.match(text, /定时唤醒/);
  assert.match(text, /唤醒时间/);
  assert.match(text, /取消定时唤醒/);
  assert.match(text, /早上核对 CI/);
  assert.doesNotMatch(text, /匹配线索.*scheduled/, 'internal hints stay out of the person-facing card');
});

test('the subscriptions card renders QuickJS filter_script, webhook_script_matched, and sanitized last_filter_error (#309)', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const scriptMatchedSub = {
    id: 'sub-script-1',
    task_id: 't1',
    events: ['workflow_run'],
    hints: { workflow: 'e2e.yml' },
    filter_script: 'function filter(event) { return { decision: "match", reason: "ok" }; }',
    last_filter_error: null,
    note: '等待 E2E 命中',
    state: 'matched',
    timeout_at: wakeAt,
    wake_reason: 'webhook_script_matched',
    matched_event: 'workflow_run.completed',
    matched_summary: 'workflow_run.completed Nightly E2E',
  };
  const scriptErrorSub = {
    id: 'sub-script-2',
    task_id: 't1',
    events: ['workflow_run'],
    hints: {},
    filter_script: 'function filter(event) { throw new Error("boom"); }',
    last_filter_error: JSON.stringify({
      decision: 'error',
      error_code: 'runtime_error',
      line: 1,
      fingerprint: 'abcdef1234567890',
      reason: 'Error: boom',
      event_type: 'workflow_run.completed',
      occurrences: 3,
      updated_at: '2026-12-23T09:00:00.000Z',
    }),
    note: '带脚本错误诊断',
    state: 'active',
    timeout_at: wakeAt,
    wake_reason: null,
  };
  const card = page.run(`taskSubscriptionsCard(${JSON.stringify(pausedTask)}, ${JSON.stringify([scriptMatchedSub, scriptErrorSub])}, true)`);
  const text = collectText(card);
  assert.match(text, /筛选脚本确定性命中/);
  assert.match(text, /QuickJS 沙箱/);
  assert.match(text, /最近脚本诊断/);
  assert.match(text, /脚本错误 · runtime_error · 第 1 行：Error: boom（累计 3 次）/);
});
