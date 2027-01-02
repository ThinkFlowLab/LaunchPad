import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');
const byTestId = (node, id) => node.dataset?.testid === id ? node : node.children.map(child => byTestId(child, id)).find(Boolean) || null;

function fixture(t, summary) {
  const task = { id: 'task', repository_id: '101', kind: 'task.request', object_number: 49, status: 'completed', phase: 'done', summary: '交付摘要', attempt: 1, queue_seq: 1, created_at: '2026-12-19T06:30:00Z', updated_at: '2026-12-19T06:55:00Z', result: { summary: '完成', unknowns: ['需要人工确认'] } };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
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

test('task detail renders the read-only trust-delivery block and embeds it in a non-PR result', async t => {
  const f = fixture(t, summary); await f.open();
  const host = f.page.$('task-delivery-summary');
  assert.equal(host.hidden, false);
  const body = text(host);
  for (const label of ['交付信任摘要', 'Issue #49', '改动意图', '实现交付信任摘要', '分层改动导读', '摘要模块', '关联 Issue 验收对照', '控制台摘要', '过程里程碑', '人工指导', '关注只读边界', '验证证据', 'npm test', '已知风险与假设', '需要人工确认']) assert.ok(body.includes(label), label);
  const embedded = byTestId(f.page.$('task-side'), 'task-result-delivery-summary');
  assert.ok(embedded, 'non-PR result embeds the same summary');
  const embeddedText = text(embedded);
  assert.ok(embeddedText.includes('交付信任摘要'));
  assert.ok(embeddedText.includes('实现交付信任摘要'));
  assert.ok(embeddedText.includes('需要人工确认'));
});

test('a delivery without a check on record says so instead of counting none as passed', async t => {
  const verification = { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: ['手工核对'] };
  const f = fixture(t, { ...summary, delivery_summary: { ...summary.delivery_summary, verification } }); await f.open();
  const section = text(byTestId(f.page.$('task-delivery-summary'), 'delivery-summary-verification'));
  assert.ok(section.includes('没有测试、类型检查、lint 或构建命令的运行记录。') && section.includes('手工核对'), section);
  assert.ok(!section.includes('通过'), section);
});

test('task detail hides the trust-delivery block when the summary endpoint has nothing', async t => {
  const f = fixture(t, null); await f.open();
  assert.equal(f.page.$('task-delivery-summary').hidden, true);
  assert.equal(byTestId(f.page.$('task-side'), 'task-result-delivery-summary'), null);
});
