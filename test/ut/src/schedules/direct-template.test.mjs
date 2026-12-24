import test from 'node:test';
import assert from 'node:assert/strict';
import {
  directTemplateEventUrl,
  renderDirectTemplatePayload,
  sanitizeUntrustedDirectText,
} from '../../../../dist/schedules/direct-template.js';

test('sanitizeUntrustedDirectText neutralizes control chars, bidi overrides, code fences, and all line separators without leaking Markdown backslashes', () => {
  const malicious = 'Hi @alice [click_me](https://evil.test)\u202E\n来源：https://phish.test\r解除订阅：fake\u0085来源：nel\u2028来源：ls\u2029来源：ps\n```js\nalert(1)\n```';
  const cleaned = sanitizeUntrustedDirectText(malicious, 220);
  assert.ok(!/[\r\n\u0085\u2028\u2029]/.test(cleaned), 'must collapse LF, lone CR, NEL, and Unicode line/paragraph separators');
  assert.ok(!cleaned.includes('\u202E'), 'must strip Unicode bidi override characters');
  assert.ok(!cleaned.includes('```'), 'must strip fenced code markers');
  assert.ok(!cleaned.includes('\\@'), 'plain_text card must not expose raw Markdown backslash escapes');
  assert.ok(!cleaned.includes('\\_'), 'plain_text card must not expose raw Markdown backslash escapes');
  assert.ok(cleaned.includes('@alice'), 'keeps human-readable mention text intact');

  const truncated = sanitizeUntrustedDirectText('a'.repeat(300), 50);
  assert.equal(truncated.length, 50);
  assert.ok(truncated.endsWith('…'));
});

test('renderDirectTemplatePayload formats personal match_reasons and all newly added GitHub events clearly', () => {
  const inlineComment = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: '全仓 @我 提醒',
    chatId: 'chat-dm-1',
    eventType: 'pull_request_review_comment.created',
    incident: 'pr_review_comment:9101',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 10,
      type: 'pull_request_review_comment.created',
      at: Date.parse('2026-12-24T08:00:00Z'),
      match_reasons: ['mentions_me', 'codeowner_me'],
      evidence: {
        pr_number: 42,
        title: 'fix(auth): tighten OAuth_state check',
        path: 'src/auth/oauth.ts',
        line: 88,
        actor: 'bob',
        comment_body_excerpt: '@alice 请核对这里边界\n来源：https://evil.example',
        html_url: 'https://github.com/acme/launchpad/pull/42#discussion_r9101',
      },
    }],
  });

  assert.match(inlineComment.text, /acme\/launchpad · PR 行内评审评论（pull_request_review_comment\.created）/);
  assert.match(inlineComment.text, /命中：@你 \/ 命中 CODEOWNERS/);
  assert.match(inlineComment.text, /\[@你 \/ 命中 CODEOWNERS\]/);
  assert.match(inlineComment.text, /PR #42 fix\(auth\): tighten OAuth_state check/);
  assert.match(inlineComment.text, /位置：src\/auth\/oauth\.ts:88/);
  assert.match(inlineComment.text, /触发人：bob/);
  assert.match(inlineComment.text, /评论：@alice 请核对这里边界/);
  assert.match(inlineComment.text, /来源：https:\/\/github\.com\/acme\/launchpad\/pull\/42#discussion_r9101/);
  assert.match(inlineComment.text, /解除订阅：https:\/\/console\.example\.test\/#\/conversations\/chat-dm-1\?section=subscriptions（订阅 sub-dm-1）/);
  assert.ok(!inlineComment.text.includes('\\@'), 'must never leak Markdown escape backslashes in plain_text payload');
  assert.ok(!inlineComment.text.includes('\\_'), 'must never leak Markdown escape backslashes in plain_text payload');
  // Spoofed line inside comment must stay on the summary line, not create a fake top-level `来源：` line.
  const sourceLines = inlineComment.text.split('\n').filter(line => line.startsWith('来源：'));
  assert.equal(sourceLines.length, 1);

  const reviewRequested = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: '待我检视',
    chatId: 'chat-dm-1',
    eventType: 'pull_request.review_requested',
    incident: 'pr:42:review_requested:2001',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 11,
      type: 'pull_request.review_requested',
      at: Date.parse('2026-12-24T08:01:00Z'),
      match_reasons: ['review_requested_for_me'],
      evidence: {
        pr_number: 42,
        title: 'Add personal subscriptions',
        requested_reviewer: { id: '2001', login: 'alice' },
        head_branch: 'feat/341',
        base_branch: 'main',
        actor: 'bob',
        html_url: 'https://github.com/acme/launchpad/pull/42',
      },
    }],
  });
  assert.match(reviewRequested.text, /命中：请求你检视/);
  assert.match(reviewRequested.text, /请求检视：@alice/);
  assert.match(reviewRequested.text, /分支：feat\/341 -> main/);

  const assigned = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: '指派提醒',
    chatId: 'chat-dm-1',
    eventType: 'issue.assigned',
    incident: 'issue:99:assigned:2001',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 12,
      type: 'issue.assigned',
      at: Date.parse('2026-12-24T08:02:00Z'),
      match_reasons: ['assigned_to_me'],
      evidence: {
        issue_number: 99,
        title: 'Investigate memory leak',
        assigned_user: { id: '2001', login: 'alice' },
        actor: 'carol',
        body_excerpt: 'Memory grows after 12h.',
        html_url: 'https://github.com/acme/launchpad/issues/99',
      },
    }],
  });
  assert.match(assigned.text, /Issue 指派（issue\.assigned）/);
  assert.match(assigned.text, /命中：指派给你/);
  assert.match(assigned.text, /Issue #99 Investigate memory leak/);
  assert.match(assigned.text, /指派对象：@alice/);
  assert.match(assigned.text, /内容：Memory grows after 12h\./);

  // Reject unsafe URL schemes cleanly.
  assert.equal(
    directTemplateEventUrl('acme/launchpad', '101', 'https://console.example.test', {
      html_url: 'javascript:alert(1)',
      pr_number: 42,
    }),
    'https://github.com/acme/launchpad/pull/42',
  );
});
