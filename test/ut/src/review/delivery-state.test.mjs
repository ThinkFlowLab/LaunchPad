import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryDeclaration, hasClosingKeywordForIssue, parseSameRepoDependencyRefs } from '../../../../dist/review/delivery-state.js';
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


test('parseSameRepoDependencyRefs accepts same-repo forms and ignores cross-repo, URLs and malformed entries', () => {
  assert.deepEqual(parseSameRepoDependencyRefs(['#12', '34', 'PR #56', 'pull request #78', '#12', 'other/repo#99', 'https://github.com/o/r/issues/7', 'PR#x', '0', '#-1']), [12, 34, 56, 78]);
  assert.deepEqual(parseSameRepoDependencyRefs(['owner/repo#5', ' #7 ']), [7]);
});

test('renderProgress renders the multi-PR delivery chain and partial-budget escalation summary', () => {
  const deliveries = [
    { number: 10, url: 'https://github.invalid/pull/10', state: 'merged', merged: true, draft: false, delivery_status: 'partial', declared: true,
      remaining_items: ['Stage 2'], blocked_by: [], changes: ['Stage 1 shipped'], task_id: 't1', stage: 1, closing_keyword: 'refs', created_at: '', updated_at: '' },
    { number: 11, url: 'https://github.invalid/pull/11', state: 'open', merged: false, draft: false, delivery_status: 'partial', declared: true,
      remaining_items: ['Stage 3'], blocked_by: ['#9'], changes: ['Stage 2 wired'], task_id: 't2', stage: 2, closing_keyword: 'refs', created_at: '', updated_at: '' },
  ];
  const row = { task_id: 't2', number: 5, language: 'en', budget_escalated: 1, milestones: JSON.stringify({
    start: { basis: { kind: 'project_rule' } },
    completed: { delivery_status: 'partial', changes: ['Stage 2 wired'], tests: ['npm test'], remaining_items: ['Stage 3'], blocked_by: ['#9'] },
  }) };
  const task = { status: 'pr_opened', result: JSON.stringify({ pr_number: 11, pr_url: 'https://github.invalid/pull/11' }), input: '{}' };
  const body = renderProgress(row, task, undefined, undefined, null, { deliveries, budgetEscalated: true, budgetCount: 2, budgetMax: 2 });
  assert.match(body, /#### Opened \/ merged pull requests/);
  assert.match(body, /\[#10\]\(https:\/\/github\.invalid\/pull\/10\).*partial.*merged.*Refs #5/);
  assert.match(body, /\[#11\]\(https:\/\/github\.invalid\/pull\/11\).*partial.*open.*Refs #5/);
  assert.match(body, /#### Needs a person to continue/);
  assert.match(body, /2 consecutive partial delivery pull requests reached the limit of 2/);
  assert.match(body, /- Stage 3/);
  assert.match(body, /\*\*Blocked by\*\*: #9/);
  assert.match(body, /\*\*Next step\*\*: Consecutive partial delivery limit reached \(2\/2\)/);
});
