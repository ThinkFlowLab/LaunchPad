import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineCommentBody, findingMarkerId, pendingCommentMeta, resolvedCommentDetails } from '../../../../dist/github/inline-comment.js';

test('workflow replies use only the ID, reviews also save the trimmed title and severity', () => {
  const finding = { id: 'F10', body: 'Details.', title: '  检查 %  ', severity: 'medium' };
  const marked = 'Details.\n\n<!-- dept-bot-finding:F10 -->';
  const review = marked + '\n<!-- dept-bot-meta:%7B%22title%22%3A%22%E6%A3%80%E6%9F%A5%20%25%22%2C%22severity%22%3A%22medium%22%7D -->';
  assert.equal(inlineCommentBody(finding, 'reply'), marked);
  assert.equal(inlineCommentBody(finding, 'review'), review);
  assert.equal(inlineCommentBody({ ...finding, title: ' ', severity: 'unknown' }, 'review'), marked);
  assert.deepEqual(resolvedCommentDetails(review), { title: '检查 %', severity: 'medium', body: 'Details.' });
});

test('the last nonempty finding marker wins even if the body quotes another ID', () => {
  const body = '<!-- dept-bot-finding:F1 -->\n<!--dept-bot-finding: F10 -->\n<!-- dept-bot-finding: -->';
  assert.equal(findingMarkerId(body), 'F10');
  assert.equal(findingMarkerId('F1'), null);
});

test('pending findings inherit only missing fields from the first stored metadata', () => {
  for (const token of ['%E0%', 'not-json', 'null', '42']) {
    assert.deepEqual(pendingCommentMeta({}, '<!-- dept-bot-meta:' + token + ' -->'), {});
  }
  const marker = value => '<!-- dept-bot-meta:' + encodeURIComponent(JSON.stringify(value)) + ' -->';
  const prior = marker({ title: ' Earlier ', severity: 'high' }) + marker({ title: 'Later' });
  assert.deepEqual(pendingCommentMeta({ title: 'New', severity: 'unknown' }, prior), { title: 'New', severity: 'high' });
  assert.deepEqual(pendingCommentMeta({ title: ' ', severity: 'low' }, prior), { title: 'Earlier', severity: 'low' });
  assert.deepEqual(pendingCommentMeta({}, marker({ title: 42, severity: 'critical' })), {});
});

test('legacy comments only derive a display title when resolved and keep the visible Markdown', () => {
  const line = 'x'.repeat(161);
  const visible = '> **' + line + '**\nSecond line';
  const body = visible + '\n\n<!-- dept-bot-finding:F1 -->\n<!-- dept-bot-meta:% -->';
  assert.deepEqual(pendingCommentMeta({}, body), {});
  assert.deepEqual(resolvedCommentDetails(body), { title: 'x'.repeat(159) + '…', body: visible });
  assert.deepEqual(resolvedCommentDetails('<!-- dept-bot-finding:F1 -->'), {});
});
