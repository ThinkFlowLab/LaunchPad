import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app/states.js', 'static/app/state.js', 'static/app/boot.js', 'static/app/api.js', 'static/app/addresses.js', 'static/views.js'];
const day = 86400_000, created = new Date(Date.now() - 42 * day).toISOString();

test('the task header shows the runtime clock the progress panel shows, not the time since the task was created', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const task = (status, metrics) => ({ id: 't1', repository_id: '101', kind: 'task.request', summary: 'S', status, created_at: created, updated_at: created, metrics });
  const chip = value => { page.run(`renderTaskHeader(${JSON.stringify(value)}, {})`); return page.$('task-badges').querySelector('.task-elapsed-chip')?.textContent ?? null; };
  // 7 min 12 s of work in a task that is 42 days old, in every state that has one clock reading.
  for (const [status, running] of [['running', true], ['paused', false], ['waiting_environment', false], ['queued', false], ['succeeded', false], ['failed', false]]) {
    const shown = chip(task(status, { runtime_ms: 432_000, complete: true, running }));
    page.run(`renderTaskProgress({ stages: [], elapsed_ms: 432000, running: ${running} })`);
    const panel = page.$('task-progress').querySelector('.task-progress-meta').children.map(node => node.textContent).find(text => text.startsWith('已耗时'));
    assert.equal(shown, '已耗时 7m 12s', status);
    assert.equal(shown, panel, status);
  }
  // Part of the clock was lost (an older task, a crash): a lower bound says so, and nothing recorded shows nothing.
  assert.equal(chip(task('failed', { runtime_ms: 432_000, complete: false, running: false })), '已耗时 至少 7m 12s');
  assert.equal(chip(task('failed', { runtime_ms: 0, complete: false, running: false })), null);
  assert.equal(chip(task('failed', { runtime_ms: null, complete: false, running: false })), null);
  assert.equal(chip(task('failed', undefined)), null);
});
