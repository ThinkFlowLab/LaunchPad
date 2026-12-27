import assert from 'node:assert/strict';
import test from 'node:test';
import { continuationMatchesRequiredWrites, findRuleContinuation } from '../../../../dist/dispatch/continuation-matching.js';

test('explicit writes take precedence over legacy task kinds and must cover every required write', () => {
  const review = { kind: 'review.pr' };
  assert.equal(continuationMatchesRequiredWrites(review, ['review']), true);
  assert.equal(continuationMatchesRequiredWrites({ ...review, writes: [] }, ['review']), false);
  assert.equal(continuationMatchesRequiredWrites({ kind: 'task.development' }, ['pull_request']), true);
  assert.equal(continuationMatchesRequiredWrites({ kind: 'report' }, undefined), true);
  const report = { kind: 'report', writes: ['review'] };
  assert.equal(continuationMatchesRequiredWrites(report, ['review', 'pull_request']), false);
  assert.equal(continuationMatchesRequiredWrites(report, ['review', '']), true);
});

test('rules take the first eligible object task in dispatch order', () => {
  const active = { match: 'object', status: 'waiting_event', kind: 'review.issue' };
  const other = { ...active, match: 'subscription' };
  const report = { ...active, kind: 'report', writes: [] };
  const tasks = [other, report, active, { ...active, status: 'running' }];
  assert.equal(findRuleContinuation(tasks, [], true), report);
  assert.equal(findRuleContinuation(tasks, ['review'], true), active);
  assert.equal(findRuleContinuation(tasks, ['pull_request'], false), undefined);
});

test('continue_active skips finished and PR-opened candidates that continue can reuse', () => {
  const running = { match: 'object', status: 'running', kind: 'review.pr' };
  for (const status of ['succeeded', 'completed', 'pr_opened']) {
    const prior = { ...running, status };
    assert.equal(findRuleContinuation([prior, running], ['review'], true), running);
    assert.equal(findRuleContinuation([prior, running], ['review'], false), prior);
  }
});
