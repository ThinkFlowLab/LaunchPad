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

test('review suggestions render a commit-suggestion block after the body; fences grow past fenced content', () => {
  const finding = { id: 'F2', body: 'Guard is inverted.' };
  // The block sits between the body and the finding marker, so the marker stays the last marker on the wire.
  const plain = inlineCommentBody({ ...finding, suggested_replacement: 'if (total < 0) {\n  throw new Error("negative");\n}\n' }, 'review');
  assert.ok(plain.startsWith('Guard is inverted.\n\n```suggestion\nif (total < 0) {\n  throw new Error("negative");\n}\n```\n\n<!-- dept-bot-finding:F2 -->'), JSON.stringify(plain));
  // A replacement whose lines start with fences gets a longer opening fence, so it cannot close the block.
  const fenced = inlineCommentBody({ ...finding, suggested_replacement: '```\ncode\n```' }, 'review');
  assert.ok(fenced.includes('\n````suggestion\n```\ncode\n```\n````\n'), JSON.stringify(fenced));
  // CRLF normalizes to LF; the replacement's own leading blank line is kept as exact content, and the finding
  // marker still wins over a quoted one.
  const crlf = inlineCommentBody({ ...finding, suggested_replacement: '\r\nconst a = 1;\r\nconst b = 2;\r\n' }, 'review');
  assert.ok(crlf.includes('```suggestion\n\nconst a = 1;\nconst b = 2;\n```'), JSON.stringify(crlf));
  assert.ok(crlf.endsWith('<!-- dept-bot-finding:F2 -->'));
  assert.equal(findingMarkerId(crlf), 'F2');
  // Reply comments never render a suggestion; a blank or missing suggestion leaves the body unchanged.
  assert.equal(inlineCommentBody({ ...finding, suggested_replacement: 'const a = 1;' }, 'reply'), inlineCommentBody(finding, 'reply'));
  assert.equal(inlineCommentBody({ ...finding, suggested_replacement: ' \n ' }, 'review'), inlineCommentBody(finding, 'review'));
  assert.equal(inlineCommentBody(finding, 'review'), inlineCommentBody({ ...finding, suggested_replacement: undefined }, 'review'));
});

test('suggestion fences outgrow indented closing fences and keep the replacement exactly', () => {
  const finding = { id: 'F4', body: 'Docs block.' };
  // A closing fence may carry up to three leading spaces (CommonMark), so an indented fence inside the replacement
  // must grow the suggestion fence too, or GitHub would close the block early and commit a truncated patch.
  const indented = inlineCommentBody({ ...finding, suggested_replacement: 'text\n\n   ```js\nnested\n   ```\ntail' }, 'review');
  assert.ok(indented.includes('\n````suggestion\ntext\n\n   ```js\nnested\n   ```\ntail\n````\n'), JSON.stringify(indented));
  // The replacement is exact: leading and trailing blank lines are content, and one trailing newline is only the
  // final line's terminator, never an extra blank line.
  const exact = inlineCommentBody({ ...finding, suggested_replacement: '\nconst x = 1;\n\n' }, 'review');
  assert.ok(exact.includes('```suggestion\n\nconst x = 1;\n\n```'), JSON.stringify(exact));
  const trailing = inlineCommentBody({ ...finding, suggested_replacement: 'const x = 1;\n' }, 'review');
  assert.ok(trailing.includes('```suggestion\nconst x = 1;\n```'), JSON.stringify(trailing));
});
