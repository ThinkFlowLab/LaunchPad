import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryDeclaration, hasClosingKeywordForIssue } from '../../../../dist/review/delivery-state.js';
import { renderProgress } from '../../../../dist/review/progress.js';

test('deliveryDeclaration treats missing, invalid and partial declarations as incomplete fail-safe', () => {
  assert.deepEqual(deliveryDeclaration({}), { status: 'partial', declared: false, remaining_items: [], blocked_by: [] });
  assert.deepEqual(deliveryDeclaration({ completed: { delivery_status: 'weird', remaining_items: ['x'] } }),
    { status: 'partial', declared: false, remaining_items: ['x'], blocked_by: [] });
  assert.deepEqual(deliveryDeclaration({ completed: { delivery_status: 'partial', remaining_items: ['Stage 2'], blocked_by: ['#77'] } }),
    { status: 'partial', declared: true, remaining_items: ['Stage 2'], blocked_by: ['#77'] });
  assert.deepEqual(deliveryDeclaration(JSON.stringify({ completed: { delivery_status: 'complete', changes: ['x'] } })),
    { status: 'complete', declared: true, remaining_items: [], blocked_by: [] });
});

test('hasClosingKeywordForIssue reuses parser rules: code blocks and cross-repo refs do not count, same-repo forms do', () => {
  assert.equal(hasClosingKeywordForIssue('Closes #5', 'acme/widgets', 5, 12), true);
  assert.equal(hasClosingKeywordForIssue('Fixes acme/widgets#5', 'acme/widgets', 5, 12), true);
  assert.equal(hasClosingKeywordForIssue('Resolves https://github.com/acme/widgets/issues/5', 'acme/widgets', 5, 12), true);
  assert.equal(hasClosingKeywordForIssue('Refs #5', 'acme/widgets', 5, 12), false);
  assert.equal(hasClosingKeywordForIssue('Closes other/repo#5', 'acme/widgets', 5, 12), false);
  assert.equal(hasClosingKeywordForIssue('```\nCloses #5\n```', 'acme/widgets', 5, 12), false);
  assert.equal(hasClosingKeywordForIssue('Closes #12', 'acme/widgets', 12, 12), false);
});

test('renderProgress renders partial PR state with Refs, remaining items, blocked_by and next step', () => {
  const row = { task_id: 't1', number: 5, language: 'en', milestones: JSON.stringify({
    start: { basis: { kind: 'project_rule' } },
    completed: { delivery_status: 'partial', changes: ['Stage 1'], tests: ['npm test'], remaining_items: ['Stage 2 mount'], blocked_by: ['#77'] },
  }) };
  const task = { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'Stage 1' }), input: '{}' };
  const body = renderProgress(row, task);
  assert.match(body, /\*\*Status\*\*: Partial pull request #12 opened/);
  assert.match(body, /\[#12\]\(https:\/\/github\.invalid\/pull\/12\) · Refs #5/);
  assert.match(body, /\*\*Delivery\*\*: Partial delivery \(in progress\)/);
  assert.match(body, /- Stage 2 mount/);
  assert.match(body, /\*\*Blocked by\*\*: #77/);
  assert.match(body, /\*\*Next step\*\*: Wait for the blocking dependency to merge/);
  const zhBody = renderProgress({ ...row, language: 'zh' }, task);
  assert.match(zhBody, /\*\*下一步\*\*：等待前置依赖合入后再继续剩余开发/);
  assert.doesNotMatch(zhBody, /自动继续/);
});
