// Unit tests for #49 S5: read-only trust-delivery summary (task-only delivery_summary fields + #44 walkthrough/compliance
// reuse), sensitive-field exclusion, validation/bounds and bilingual markdown rendering for the existing summary comments.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveTaskDeliverySummary, renderDeliverySummaryMarkdown } from '../../../../dist/tasks/delivery-summary.js';

const now = Date.parse('2026-12-19T07:00:00Z');
const redactor = { text: value => String(value).replaceAll('SECRET_S5_VALUE', '[REDACTED]') };
const reviewDelivery = () => ({
  target: { type: 'pr', number: 42 },
  walkthrough: {
    layers: [
      { title: '控制面接口', summary: '新增只读接口', files: ['src/app/queries.ts', 'src/tasks/delivery-summary.ts'] },
      { title: '控制台', summary: '渲染摘要', files: ['static/views/task-cards.js'] },
    ],
    impact: '只增读取路径，不改写入。',
  },
  compliance: [
    { issue_number: 49, requirements: [
      { requirement: '只读摘要接口', status: 'covered', evidence: 'GET /api/tasks/:id/delivery-summary' },
      { requirement: '控制台渲染', status: 'missing' },
    ] },
  ],
});

test('derives task-only delivery_summary with #44 walkthrough/compliance and bounds text', () => {
  const summary = deriveTaskDeliverySummary({
    task: {
      id: 't-49-s5', summary: '实现交付信任摘要', result: { unknowns: ['未在移动端截图验证'], review_delivery: reviewDelivery() },
    },
    contract: { goal: '提供结构化交付信任摘要', criteria: ['控制台展示', '总结评论追加'], constraints: ['不新增迁移'] },
    milestones: {
      start: { goal: '实现交付信任摘要' },
      plan: { at: '2026-12-19T06:40:00Z', conclusion: '方案结论', changes: ['src/tasks/delivery-summary.ts', 'static/views/task-cards.js'], acceptance: ['npm test'] },
      completed: { at: '2026-12-19T06:55:00Z', changes: ['完成摘要模块'], tests: ['npm run check', 'node --test delivery-summary'] },
    },
    milestonesCreatedAt: '2026-12-19T06:35:00Z',
    instructions: [
      { at: '2026-12-19T06:45:00Z', instruction: '把摘要追加到既有总结评论，不要替换 PR 描述', actor: 'u-1' },
    ],
    reviewDelivery: reviewDelivery(),
    verification: { total: 2, passed: 1, failed: 1, running: 0, latest: [
      { command: 'npm run check', state: 'passed', exit_code: 0, at: '2026-12-19T06:50:00Z' },
      { command: 'npm test -- --token SECRET_S5_VALUE', state: 'failed', exit_code: 1, at: '2026-12-19T06:51:00Z' },
    ] },
    now,
  }, redactor);

  assert.equal(summary.task_id, 't-49-s5');
  assert.equal(summary.generated_at, '2026-12-19T07:00:00.000Z');
  assert.deepEqual(summary.target, { type: 'pr', number: 42, url: null });
  assert.deepEqual(summary.delivery_summary.intent, { goal: '提供结构化交付信任摘要', criteria: ['控制台展示', '总结评论追加'] });
  assert.deepEqual(summary.walkthrough, reviewDelivery().walkthrough);
  assert.deepEqual(summary.compliance, reviewDelivery().compliance);
  assert.deepEqual(summary.delivery_summary.milestones.map(item => item.key), ['start', 'plan', 'steering', 'completed']);
  assert.equal(summary.delivery_summary.milestones[1].summary, '方案结论');
  assert.deepEqual(summary.delivery_summary.milestones[2].actor, 'u-1');
  assert.deepEqual(summary.delivery_summary.verification.commands.map(item => item.state), ['passed', 'failed']);
  assert.match(summary.delivery_summary.verification.commands[1].command, /\[REDACTED\]/);
  assert.deepEqual(summary.delivery_summary.verification.reported_tests, ['npm run check', 'node --test delivery-summary']);
  assert.deepEqual(summary.delivery_summary.risks_and_assumptions, ['未在移动端截图验证', '不新增迁移']);
  assert.equal(Object.keys(summary.delivery_summary).sort().join(','), 'intent,milestones,risks_and_assumptions,verification');
  const text = JSON.stringify(summary);
  assert.ok(!text.includes('SECRET_S5_VALUE'));
});

test('rejects malformed walkthrough/compliance and keeps non-PR results without review fields', () => {
  const malformed = deriveTaskDeliverySummary({
    task: { id: 't-bad', target_type: 'pr', object_number: 7, result: { summary: '结果' } },
    reviewDelivery: {
      target: { type: 'pr', number: 7 },
      walkthrough: { layers: [{ title: '', summary: 'x' }], impact: '' },
      compliance: [{ issue_number: 7, requirements: [{ requirement: 'x', status: 'unknown' }] }],
    },
    now,
  });
  assert.equal(malformed.walkthrough, null);
  assert.deepEqual(malformed.compliance, []);
  assert.deepEqual(malformed.target, { type: 'pr', number: 7, url: null });

  const nonPr = deriveTaskDeliverySummary({
    task: { id: 't-report', target_type: 'issue', object_number: 49, summary: '回答问题', result: { summary: '答案', unknowns: ['样本有限'] } },
    contract: { goal: '回答问题', criteria: ['给出结论'] },
    now,
  });
  assert.deepEqual(nonPr.target, { type: 'issue', number: 49, url: null });
  assert.equal(nonPr.walkthrough, null);
  assert.deepEqual(nonPr.compliance, []);
  assert.deepEqual(nonPr.delivery_summary.intent, { goal: '回答问题', criteria: ['给出结论'] });
  assert.deepEqual(nonPr.delivery_summary.risks_and_assumptions, ['样本有限']);
  assert.deepEqual(nonPr.delivery_summary.milestones, []);
  assert.deepEqual(nonPr.delivery_summary.verification, { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: [] });
});

test('renders the same delivery summary sections in Chinese and English and omits empty summaries', () => {
  const summary = deriveTaskDeliverySummary({
    task: { id: 't-render', result: { summary: 'ok', unknowns: ['需要人工确认'] } },
    contract: { goal: '实现功能', criteria: ['通过测试'], constraints: ['只读'] },
    milestones: { plan: { at: '2026-12-19T06:40:00Z', conclusion: '先写模块', changes: ['src/a.ts'] }, completed: { at: '2026-12-19T06:55:00Z', changes: ['改完'], tests: ['npm test'] } },
    verification: { total: 1, passed: 1, failed: 0, running: 0, latest: [{ command: 'npm test', state: 'passed', exit_code: 0, at: null }] },
    now,
  });
  const zh = renderDeliverySummaryMarkdown(summary.delivery_summary, 'zh').join('\n');
  assert.match(zh, /\*\*交付摘要\*\*/);
  assert.match(zh, /\*\*改动意图\*\*：实现功能/);
  assert.match(zh, /\*\*过程里程碑\*\*：/);
  assert.match(zh, /\*\*方案\*\*.*先写模块/);
  assert.match(zh, /\*\*验证证据\*\*：通过 1 \/ 失败 0 \/ 运行中 0/);
  assert.match(zh, /\*\*已知风险与假设\*\*：需要人工确认；只读/);
  const en = renderDeliverySummaryMarkdown(summary.delivery_summary, 'en').join('\n');
  assert.match(en, /\*\*Delivery summary\*\*/);
  assert.match(en, /\*\*Change intent\*\*: 实现功能/);
  assert.match(en, /\*\*Process milestones\*\*:/);
  assert.match(en, /\*\*Verification evidence\*\*: passed 1 \/ failed 0 \/ running 0/);
  assert.match(en, /\*\*Known risks and assumptions\*\*: 需要人工确认; 只读/);
  // No check on record is said in words, also when the task reported tests of its own; it is never a count of zero passed.
  const unchecked = { ...summary.delivery_summary, verification: { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: ['npm test'] } };
  assert.match(renderDeliverySummaryMarkdown(unchecked, 'zh').join('\n'), /\*\*验证证据\*\*：没有测试、类型检查、lint 或构建命令的运行记录；已汇报测试：npm test/);
  assert.match(renderDeliverySummaryMarkdown(unchecked, 'en').join('\n'), /\*\*Verification evidence\*\*: no test, type check, lint or build command on record; Reported tests: npm test/);
  // A task with no recorded facts appends nothing.
  const empty = deriveTaskDeliverySummary({ task: { id: 't-empty' }, now });
  assert.deepEqual(renderDeliverySummaryMarkdown(empty.delivery_summary, 'zh'), []);
  assert.deepEqual(renderDeliverySummaryMarkdown(null, 'en'), []);
});

test('existing review summary and Issue progress comments append the same delivery summary in their own language', async () => {
  const { summaryComment } = await import('../../../../dist/github/text.js');
  const { renderProgress } = await import('../../../../dist/review/progress.js');
  const summary = deriveTaskDeliverySummary({
    task: { id: 't-comment', target_type: 'issue', object_number: 49, status: 'completed', summary: '交付摘要', input: '{}', result: { summary: '完成', unknowns: ['需要人工确认'] } },
    contract: { goal: '实现交付摘要', criteria: ['通过测试'], constraints: ['只读'] },
    milestones: { plan: { at: '2026-12-19T06:40:00Z', conclusion: '先写模块', changes: ['src/a.ts'] } },
    verification: { total: 1, passed: 1, failed: 0, running: 0, latest: [{ command: 'npm test', state: 'passed', exit_code: 0, at: null }] },
    now,
  });
  const base = { language: 'zh', kind: 'pr', overview: '原有概览', discussion: [], coverage: '覆盖说明', resolved: [], human: [] };
  const plain = summaryComment(base);
  const zh = summaryComment({ ...base, deliverySummary: summary.delivery_summary });
  assert.ok(zh.includes(plain.split('\n\n')[0]));
  assert.match(zh, /\*\*交付摘要\*\*/);
  assert.match(zh, /\*\*改动意图\*\*：实现交付摘要/);
  assert.ok(zh.indexOf('原有概览') < zh.indexOf('**交付摘要**'));
  const en = summaryComment({ ...base, language: 'en', overview: 'Original overview', deliverySummary: summary.delivery_summary });
  assert.match(en, /\*\*Delivery summary\*\*/);
  assert.match(en, /\*\*Change intent\*\*: 实现交付摘要/);
  assert.ok(en.indexOf('Original overview') < en.indexOf('**Delivery summary**'));

  const row = { task_id: 't-comment', repository_id: '101', number: 49, language: 'zh', milestones: '{}', body_sha: null, comment_id: null, posting: 0, final: 0, pending: 0, failures: 0, next_at: 0, created_at: '2026-12-19T06:30:00Z', updated_at: '2026-12-19T06:30:00Z', label: null, label_on: 0, needs_human_label: null, needs_human_on: 0, settled_status: null, error: null, seq: 1 };
  const task = { id: 't-comment', status: 'completed', result: JSON.stringify({ summary: '完成', pr_number: 42, pr_url: 'https://github.com/o/r/pull/42' }), input: '{}' };
  const zhProgress = renderProgress(row, task, undefined, undefined, summary);
  assert.match(zhProgress, /^### bot 开发进展/);
  assert.match(zhProgress, /\*\*交付摘要\*\*/);
  assert.match(zhProgress, /\*\*验证证据\*\*：通过 1/);
  assert.match(zhProgress, /<!-- dept-bot:development-status:t-comment -->/);
  const enProgress = renderProgress({ ...row, language: 'en' }, task, undefined, undefined, summary);
  assert.match(enProgress, /^### Bot development progress/);
  assert.match(enProgress, /\*\*Delivery summary\*\*/);
});
