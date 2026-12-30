// #458: Reviewer context exposes open bot inline comments with numeric comment_id, path, line, title, and latest replies,
// and continuation previousResult preserves comment_id/title/severity/rule_id across rounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOpenBotInlineComments, readPrReviewThreadStates } from '../../../../dist/review/inline-context.js';
import { previousResult } from '../../../../dist/review/continuation.js';
import { inlineCommentBody } from '../../../../dist/github/inline-comment.js';

const bot = { bot_actor_id: '999', bot_login: 'launchpad[bot]' };

test('extractOpenBotInlineComments returns only this bot\'s open top-level inline comments with comment_id, title, metadata, and latest reply', () => {
  const openBody = inlineCommentBody({
    id: 'F1',
    title: 'Missing null guard on config lookup',
    severity: 'high',
    body: 'Config can be undefined when repository has no policy row; guard before dereferencing.',
  }, 'review');
  const resolvedBody = inlineCommentBody({
    id: 'F2',
    title: 'Already resolved typo',
    severity: 'low',
    body: 'Fixed in commit 2.',
  }, 'review');
  const reviewComments = [
    {
      id: 201,
      path: 'src/config.ts',
      line: 42,
      commit_id: 'abcdef1234567890abcdef1234567890abcdef12',
      user: { id: 999, login: 'launchpad[bot]' },
      in_reply_to_id: null,
      body: openBody,
    },
    {
      id: 202,
      path: 'src/config.ts',
      line: 42,
      user: { id: 5, login: 'alice' },
      in_reply_to_id: 201,
      body: 'Added the null check and a test for secret=ghp_secret123.',
    },
    {
      id: 203,
      path: 'src/config.ts',
      line: 42,
      user: { id: 6, login: 'bob' },
      in_reply_to_id: 201,
      body: 'Looks good to me after alice\'s reply.',
    },
    {
      id: 204,
      path: 'src/other.ts',
      original_line: 18,
      commit_id: '1234567890abcdef1234567890abcdef12345678',
      user: { id: 999, login: 'launchpad[bot]' },
      in_reply_to_id: null,
      body: resolvedBody,
    },
    {
      id: 205,
      path: 'src/human.ts',
      line: 9,
      user: { id: 5, login: 'alice' },
      in_reply_to_id: null,
      body: 'Human comment that must not be listed as bot thread.',
    },
  ];

  const threadStates = new Map([[201, false], [204, true]]);
  const open = extractOpenBotInlineComments(reviewComments, bot, {
    threadStates,
    redact: text => text.replace(/ghp_secret123/g, '[REDACTED]'),
  });
  assert.deepEqual(open, [{
    comment_id: 201,
    path: 'src/config.ts',
    line: 42,
    commit_id: 'abcdef1',
    finding_id: 'F1',
    title: 'Missing null guard on config lookup',
    severity: 'high',
    body_excerpt: 'Config can be undefined when repository has no policy row; guard before dereferencing.',
    replies_count: 2,
    latest_reply: {
      author: 'bob',
      excerpt: 'Looks good to me after alice\'s reply.',
    },
  }]);

  // Without threadStates (GraphQL unavailable), both top-level bot comments stay visible and human comments remain excluded.
  const withoutStates = extractOpenBotInlineComments(reviewComments, bot);
  assert.deepEqual(withoutStates.map(item => [item.comment_id, item.line]), [[201, 42], [204, 18]]);

  // Falls back cleanly to case-insensitive bot_login matching when bot_actor_id is absent.
  const byLogin = extractOpenBotInlineComments(reviewComments, { bot_login: 'LAUNCHPAD[BOT]' }, { threadStates });
  assert.deepEqual(byLogin.map(item => item.comment_id), [201]);
});

test('readPrReviewThreadStates maps review thread resolution states across pages and degrades cleanly on non-fatal GraphQL errors', async () => {
  let calls = 0;
  const states = await readPrReviewThreadStates({
    fullName: 'fixture/repo',
    graphql: async (_query, vars) => {
      calls++;
      if (!vars.after) {
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
                nodes: [
                  { isResolved: false, comments: { nodes: [{ databaseId: 101 }] } },
                  { isResolved: true, comments: { nodes: [{ databaseId: 102 }] } },
                ],
              },
            },
          },
        };
      }
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: false, comments: { nodes: [{ databaseId: 103 }] } }],
            },
          },
        },
      };
    },
  }, 7);
  assert.equal(calls, 2);
  assert.deepEqual([...states.entries()], [[101, false], [102, true], [103, false]]);

  // Non-fatal GraphQL error degrades to null so PR review still runs.
  const degraded = await readPrReviewThreadStates({
    fullName: 'fixture/repo',
    graphql: async () => { throw Object.assign(new Error('404'), { code: 'github_http_404' }); },
  }, 7);
  assert.equal(degraded, null);

  // Fatal/cancellation errors propagate.
  await assert.rejects(
    readPrReviewThreadStates({
      fullName: 'fixture/repo',
      graphql: async () => { throw Object.assign(new Error('limited'), { code: 'github_rate_limited' }); },
    }, 7),
    err => err.code === 'github_rate_limited',
  );
});

test('previousResult preserves finding id, title, severity, rule_id, and resolved inline comment_id across rounds (#458)', () => {
  const head = 'a'.repeat(40);
  const task = {
    head_sha: head,
    updated_at: '2026-12-27T01:00:00Z',
    result: JSON.stringify({
      summary: 'One blocking inline bug and one non-blocking suggestion.',
      reviewed_sha: head,
      findings: [
        {
          id: 'F1',
          title: 'Missing null guard',
          severity: 'high',
          rule_id: 'review.logic',
          body: 'Dereferences null config.',
          format: 'inline',
          path: 'src/config.ts',
          line: 42,
          actionable: true,
        },
        {
          id: 'F2',
          title: 'Prefer clearer variable name',
          severity: 'low',
          rule_id: 'review.simpler',
          body: 'Rename tmp to normalizedConfig.',
          format: 'inline',
          path: 'src/config.ts',
          line: 50,
          actionable: false,
          comment_id: 300,
        },
      ],
      outputs: [
        {
          html_url: 'https://github.invalid/pull/7#pullrequestreview-10',
          inline_comments: [{ id: 201, finding_id: 'F1', path: 'src/config.ts', line: 42 }],
        },
        { html_url: 'https://github.invalid/pull/7#issuecomment-11' },
      ],
    }),
  };

  const prev = previousResult(task, 1);
  assert.deepEqual(prev.findings, [
    {
      id: 'F1',
      title: 'Missing null guard',
      severity: 'high',
      rule_id: 'review.logic',
      body: 'Dereferences null config.',
      format: 'inline',
      path: 'src/config.ts',
      line: 42,
      actionable: true,
      comment_id: 201,
    },
    {
      id: 'F2',
      title: 'Prefer clearer variable name',
      severity: 'low',
      rule_id: 'review.simpler',
      body: 'Rename tmp to normalizedConfig.',
      format: 'inline',
      path: 'src/config.ts',
      line: 50,
      actionable: false,
      comment_id: 300,
    },
  ]);
});

test('previousResult preserves verdict and blocking state for veto-only reviews with empty findings (#546)', () => {
  const head = 'b'.repeat(40);
  const fromReviewDelivery = previousResult({
    head_sha: head,
    updated_at: '2026-12-30T01:00:00Z',
    result: JSON.stringify({
      summary: 'Holding gate for verified high-severity defect raised by @peer.',
      reviewed_sha: head,
      blocking: true,
      review_delivery: { verdict: 'veto', findings: [] },
      findings: [],
      outputs: [{ html_url: 'https://github.invalid/pull/7#issuecomment-20' }],
    }),
  }, 1);
  assert.equal(fromReviewDelivery.verdict, 'veto');
  assert.equal(fromReviewDelivery.blocking, true);
  assert.deepEqual(fromReviewDelivery.findings, []);

  // Legacy results without verdict/blocking omit both keys cleanly.
  const legacy = previousResult({
    head_sha: head,
    updated_at: '2026-12-30T01:00:00Z',
    result: JSON.stringify({ summary: 'Clean.', reviewed_sha: head, findings: [], outputs: [] }),
  }, 1);
  assert.equal('verdict' in legacy, false);
  assert.equal('blocking' in legacy, false);
});
