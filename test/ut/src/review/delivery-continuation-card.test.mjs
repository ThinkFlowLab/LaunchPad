import test from 'node:test';
import assert from 'node:assert/strict';
import { renderProgressCard } from '../../../../dist/review/pr-progress-card.js';

const deliveries = [
  { number: 10, url: 'https://github.invalid/pull/10', state: 'merged', merged: true, draft: false, delivery_status: 'partial', declared: true,
    remaining_items: ['Stage 2'], blocked_by: [], changes: ['Stage 1 shipped'], task_id: 't1', stage: 1, closing_keyword: 'refs', created_at: '', updated_at: '' },
  { number: 11, url: 'https://github.invalid/pull/11', state: 'open', merged: false, draft: false, delivery_status: 'complete', declared: true,
    remaining_items: [], blocked_by: [], changes: ['Stage 2 closes'], task_id: 't2', stage: 2, closing_keyword: 'closes', created_at: '', updated_at: '' },
  { number: 12, url: 'https://github.invalid/pull/12', state: 'open', merged: false, draft: false, delivery_status: 'partial', declared: true,
    remaining_items: ['Stage 4'], blocked_by: ['#9'], changes: ['Stage 3'], task_id: 't3', stage: 3, closing_keyword: 'refs', created_at: '', updated_at: '' },
];

test('progress card shows the whole PR chain and budget escalation in the card language', () => {
  const card = renderProgressCard({
    language: 'en', taskId: 't3', task: { status: 'pr_opened', result: { pr_number: 12 } },
    milestones: { completed: { delivery_status: 'partial', remaining_items: ['Stage 4'], blocked_by: ['#9'], changes: ['Stage 3'], tests: ['npm test'] } },
    progress: null, prNumber: 12, issueNumber: 5, closingKeywordOk: null, pr: { number: 12, updated: false },
    deliveries, budgetEscalated: true, budgetCount: 3, budgetMax: 3,
  });
  assert.match(card, /#### Opened \/ merged pull requests/);
  assert.match(card, /\[#10\][\s\S]*partial · merged · Refs #5/);
  assert.match(card, /\[#11\][\s\S]*complete · open · Closes #5/);
  assert.match(card, /#### Needs a person to continue/);
  assert.match(card, /3 consecutive partial delivery pull requests reached the limit of 3/);
  const zh = renderProgressCard({
    language: 'zh', taskId: 't3', task: { status: 'pr_opened', result: { pr_number: 12 } },
    milestones: { completed: { delivery_status: 'partial', remaining_items: ['阶段四'], changes: ['阶段三'], tests: ['npm test'] } },
    progress: null, prNumber: 12, issueNumber: 5, closingKeywordOk: null, pr: { number: 12, updated: false },
    deliveries, budgetEscalated: true, budgetCount: 3, budgetMax: 3,
  });
  assert.match(zh, /已开出 \/ 已合入 PR 链/);
  assert.match(zh, /需要人工继续/);
  assert.match(zh, /3 个部分交付 PR，达到上限 3/);
});
