import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');
const byTestId = (node, id) => node.dataset?.testid === id ? node : node.children.map(child => byTestId(child, id)).find(Boolean) || null;

function fixture(t, summary) {
  const task = { id: 'task', repository_id: '101', kind: 'task.request', object_number: 49, status: 'completed', phase: 'done', summary: '交付摘要', attempt: 1, queue_seq: 1, created_at: '2026-12-19T06:30:00Z', updated_at: '2026-12-19T06:55:00Z', result: { summary: '完成', unknowns: ['需要人工确认'] } };
  const page = loadConsoleShell((_method, path) => {
    if (path === '/api/tasks/task') return [200, { task, publications: [] }];
    if (path === '/api/tasks/task/logs') return [200, { logs: [] }];
    if (path === '/api/tasks/task/delivery-summary') return summary ? [200, summary] : [404, { error: 'task_not_found' }];
    return [404, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  t.after(() => page.run('taskView.close(); clearTimeout(taskTimer);'));
  return { page, open: async () => { await page.run("openTask('task')"); page.run('clearTimeout(taskTimer)'); } };
}

const summary = {
  task_id: 'task', generated_at: '2026-12-19T07:00:00Z', target: { type: 'issue', number: 49, url: null },
  delivery_summary: {
    intent: { goal: '实现交付信任摘要', criteria: ['通过测试'] },
    milestones: [
      { key: 'plan', at: '2026-12-19T06:40:00Z', summary: '先写模块', items: ['src/a.ts'] },
      { key: 'steering', at: '2026-12-19T06:45:00Z', summary: '关注只读边界', actor: 'user:u-1' },
    ],
    verification: { total: 1, passed: 1, failed: 0, running: 0, commands: [{ command: 'npm test', state: 'passed', exit_code: 0, at: '2026-12-19T06:50:00Z' }], reported_tests: ['npm test'] },
    risks_and_assumptions: ['需要人工确认'],
  },
  walkthrough: { layers: [{ title: '摘要模块', summary: '新增只读聚合', files: ['src/a.ts'] }], impact: '只读' },
  compliance: [{ issue_number: 49, requirements: [{ requirement: '控制台摘要', status: 'covered', evidence: 'server-test' }] }],
};

test('the changes pane says how a delivery was checked, once, and leaves its goal and milestones to the other panes', async t => {
  const f = fixture(t, summary); await f.open();
  const host = f.page.$('task-delivery-summary'), sections = host.children.map(node => node.dataset.testid), body = text(host);
  assert.deepEqual(sections, ['delivery-summary-verification', 'delivery-summary-walkthrough', 'delivery-summary-compliance', 'delivery-summary-risks']);
  for (const label of ['验证', 'npm test', '改动导读', '摘要模块', 'src/a.ts', '影响：只读', '和 Issue 的要求对照', 'Issue #49', '控制台摘要', '满足', '风险与假设', '需要人工确认']) assert.ok(body.includes(label), label);
  for (const elsewhere of ['实现交付信任摘要', '先写模块', '关注只读边界']) assert.ok(!body.includes(elsewhere), elsewhere);
  assert.match(text(f.page.$('role-runs-list')), /方案已定[\s\S]*先写模块/);
  assert.match(text(f.page.$('task-result')), /完成/);
  assert.equal(byTestId(f.page.$('task-side'), 'delivery-summary-verification'), null, 'the records do not repeat it');
});

test('a delivery without a check on record shows only what the role reported, and never counts none as passed', async t => {
  const verification = { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: ['手工核对'] };
  const f = fixture(t, { ...summary, delivery_summary: { ...summary.delivery_summary, verification } }); await f.open();
  const section = text(byTestId(f.page.$('task-delivery-summary'), 'delivery-summary-verification'));
  assert.ok(section.includes('角色报告的测试：手工核对'), section);
  assert.ok(!section.includes('通过'), section);
});

test('without a delivery summary the pane keeps the result and nothing else', async t => {
  const f = fixture(t, null); await f.open();
  assert.equal(f.page.$('task-delivery-summary').hidden, true);
  assert.equal(f.page.$('task-result').hidden, false);
});
