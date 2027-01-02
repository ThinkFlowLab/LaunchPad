import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';

const day = 86400_000, created = new Date(Date.now() - 42 * day).toISOString();

test('the task header shows how long the task worked, not the time since the task was created', () => {
  const page = loadConsoleShell();
  const task = (status, metrics) => ({ id: 't1', repository_id: '101', kind: 'task.request', summary: 'S', status, created_at: created, updated_at: created, metrics });
  const chip = value => { page.run(`renderTaskHeader(${JSON.stringify(value)}, {})`); return page.$('task-badges').querySelector('.task-elapsed-chip')?.textContent ?? null; };
  // 7 min 12 s of work in a task that is 42 days old, in every state that has one clock reading.
  for (const [status, running] of [['running', true], ['paused', false], ['waiting_environment', false], ['queued', false], ['succeeded', false], ['failed', false]])
    assert.equal(chip(task(status, { runtime_ms: 432_000, complete: true, running })), '已耗时 7m 12s', status);
  // Part of the clock was lost (an older task, a crash): a lower bound says so, and nothing recorded shows nothing.
  assert.equal(chip(task('failed', { runtime_ms: 432_000, complete: false, running: false })), '已耗时 至少 7m 12s');
  assert.equal(chip(task('failed', { runtime_ms: 0, complete: false, running: false })), null);
  assert.equal(chip(task('failed', { runtime_ms: null, complete: false, running: false })), null);
  assert.equal(chip(task('failed', undefined)), null);
});
