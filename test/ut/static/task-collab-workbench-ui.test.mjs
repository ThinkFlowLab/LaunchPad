import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');

const runningTask = {
  id: 't9', repository_id: '101', kind: 'task.request', status: 'running', phase: 'model',
  summary: '验证任务协作视图', attempt: 1, queue_seq: 1,
  created_at: '2026-12-19T06:30:00Z', updated_at: '2026-12-19T06:55:00Z',
};
const progress = {
  task_id: 't9', elapsed_ms: 125000, running: true,
  stage: { key: 'code', label: '代码修改' },
  stages: [
    { key: 'understand', label: '理解与方案', state: 'done' },
    { key: 'code', label: '代码修改', state: 'active' },
    { key: 'verify', label: '本地验证', state: 'pending' },
    { key: 'qa', label: '独立 QA', state: 'pending' },
    { key: 'publish', label: '发布', state: 'pending' },
  ],
  current_action: { kind: 'editing', text: '正在修改文件 static/views/task-cards.js', at: '2026-12-19T07:00:00Z' },
  files: { proposed: ['static/views/task-cards.js'], changed: ['static/views/task-cards.js'] },
  verification: { total: 1, passed: 1, failed: 0, running: 0, latest: [{ command: 'npm run check', state: 'passed', exit_code: 0, at: '2026-12-19T07:01:00Z' }] },
};
const summary = {
  task_id: 't9', generated_at: '2026-12-19T07:01:00Z', target: { type: 'pr', number: 18, url: null },
  delivery_summary: {
    intent: { goal: '把任务协作页改成日常工作视图', criteria: ['过程时间线可读'] },
    milestones: [
      { key: 'start', at: '2026-12-19T06:30:00Z', summary: '开始实现任务协作页' },
      { key: 'plan', at: '2026-12-19T06:35:00Z', summary: '方案：先搭结构再补测试', items: ['拆分时间线与指导面板'] },
      { key: 'steering', at: '2026-12-19T06:50:00Z', summary: '先补静态单测', actor: 'u-1' },
    ],
    verification: { total: 1, passed: 1, failed: 0, running: 0, commands: [{ command: 'npm run check', state: 'passed', exit_code: 0, at: '2026-12-19T07:01:00Z' }], reported_tests: ['npm run check'] },
    risks_and_assumptions: ['E2E 需要打开诊断抽屉'],
  },
  walkthrough: { layers: [{ title: '控制台视图', summary: '扩展任务详情页布局', files: ['static/views/widgets.js'] }], impact: '只影响任务详情页' },
  compliance: [],
};
const logs = [
  { id: 'l1', task_id: 't9', created_at: '2026-12-19T06:50:00Z', content: JSON.stringify({ type: 'steering', phase: 'submitted', instruction: '先补静态单测', actor: 'u-1', source: 'console', detail: '操作者提交运行中指导' }) },
  { id: 'l2', task_id: 't9', created_at: '2026-12-19T06:52:00Z', content: JSON.stringify({ type: 'steering', phase: 'absorbed', instruction: '先补静态单测', summary: '调整摘要：先补静态单测再继续', actor: 'role:dev', source: 'executing_role_reply' }) },
];

function taskPage(detail, { progressValue = progress, summaryValue = summary, logRows = logs } = {}) {
  const requests = [], bodies = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path, body) => {
    requests.push(`${method} ${path}`);
    if (body !== undefined) bodies.push({ method, path, body });
    if (path === '/api/tasks/t9/steering' && method === 'POST') return [201, { guidance_id: 'g1', status: 'pending', task_id: 't9' }];
    if (path === '/api/tasks/t9/logs') return [200, { logs: logRows, log_page: { has_older: false, has_newer: false } }];
    if (path === '/api/tasks/t9/progress') return [200, progressValue];
    if (path === '/api/tasks/t9/delivery-summary') return [200, summaryValue];
    if (path.includes('/roles?')) return [200, { instances: [], assignments: [], runs: [], snapshots: {} }];
    if (path.includes('/events?type=role_handoff')) return [200, { events: [] }];
    if (path.startsWith('/api/environments/')) return [404, {}];
    if (path === '/api/tasks/t9') return [200, detail];
    return [404, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  return { page, requests, bodies };
}

test('collaboration view shows timeline, evidence and a working guidance composer, with raw trace in diagnostics', async t => {
  const { page, requests, bodies } = taskPage({ task: runningTask, can_manage: true });
  t.after(() => page.run('taskView.close(); clearTimeout(taskTimer);'));
  await page.run("openTask('t9')");
  page.run('clearTimeout(taskTimer)');

  const collab = page.$('task-collab');
  assert.ok(collab, 'collaboration section exists');
  const timeline = page.$('task-collab-timeline');
  for (const expected of ['开始', '方案', '人工指导', '先搭结构再补测试', '先补静态单测']) assert.ok(text(timeline).includes(expected), expected);
  assert.ok(text(page.$('task-delivery-summary')).includes('交付信任摘要'), 'evidence summary stays visible');
  assert.ok(text(page.$('task-collab')).includes('控制台视图'), 'walkthrough change scope is shown');
  const progressHost = page.$('task-progress');
  assert.doesNotMatch(text(progressHost), /task-progress-file-row/, 'CSS class name must not leak as text in task progress file rows');
  const fileRowClasses = page.run("Array.from(document.querySelectorAll('#task-progress .task-progress-files > .task-progress-file-row')).length");
  assert.equal(fileRowClasses, 2, 'proposed and changed file rows keep the task-progress-file-row class');
  assert.equal(page.run("document.querySelectorAll('#task-plan-first').length"), 0, 'retired plan-first panel is not mounted');

  const diagnostics = page.$('task-diagnostics');
  assert.ok(diagnostics, 'diagnostics drawer exists');
  assert.equal(diagnostics.open, false, 'diagnostics drawer is collapsed by default');
  assert.match(text(page.$('task-diagnostics-summary')), /诊断详情/);
  assert.ok(diagnostics.contains(page.$('timeline')), 'raw tool trace lives inside diagnostics');
  assert.ok(diagnostics.contains(page.$('role-runs-list')));
  assert.ok(diagnostics.contains(page.$('task-log-controls')));

  const form = page.$('task-guidance-form');
  assert.equal(form.hidden, false);
  assert.equal(page.$('task-guidance-input').disabled, false);
  const guidanceText = text(page.$('task-guidance-list'));
  for (const expected of ['已提交', '已吸收', '先补静态单测', '调整摘要：先补静态单测再继续', '操作者：u-1', '来源：控制台']) assert.ok(guidanceText.includes(expected), expected);

  page.$('task-guidance-input').value = '先补静态单测，再改布局';
  await page.run("$('task-guidance-form').listeners.submit[0]({ preventDefault() {} })");
  const posted = bodies.find(entry => entry.method === 'POST' && entry.path === '/api/tasks/t9/steering');
  assert.deepEqual(posted?.body, { instruction: '先补静态单测，再改布局' });
  assert.ok(requests.includes('POST /api/tasks/t9/steering'));
  assert.equal(page.$('task-guidance-input').value, '', 'input clears after a successful send');
  assert.match(text(page.$('task-guidance-status')), /指导已提交/);
});

test('a read-only viewer or terminal task gets no guidance composer', async t => {
  const reader = taskPage({ task: runningTask, can_manage: false });
  t.after(() => reader.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await reader.page.run("openTask('t9')");
  reader.page.run('clearTimeout(taskTimer)');
  assert.equal(reader.page.$('task-guidance-form').hidden, true);
  assert.equal(reader.page.$('task-guidance-readonly').hidden, false);
  assert.match(text(reader.page.$('task-guidance-readonly')), /仅可查看/);
  await reader.page.run("$('task-guidance-form').listeners.submit[0]({ preventDefault() {} })");
  assert.equal(reader.bodies.some(entry => entry.path === '/api/tasks/t9/steering'), false);

  const done = taskPage({ task: { ...runningTask, status: 'completed', phase: 'done' }, can_manage: true });
  t.after(() => done.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await done.page.run("openTask('t9')");
  done.page.run('clearTimeout(taskTimer)');
  assert.equal(done.page.$('task-guidance-form').hidden, true);
  assert.match(text(done.page.$('task-guidance-readonly')), /任务已结束/);
  assert.equal(done.page.$('task-diagnostics').open, false);
});
