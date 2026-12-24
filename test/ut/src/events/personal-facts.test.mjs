import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractGitHubMentions,
  extractGitHubTeamSlug,
  extractGitHubTeamSlugs,
  extractGitHubUserId,
  extractGitHubUserRef,
  extractGitHubUserRefs,
  validatePersonalEventFilters,
} from '../../../../dist/events/index.js';

test('extractGitHubMentions extracts lowercase @login and @org/team mentions accurately across English/Chinese punctuation', () => {
  const res = extractGitHubMentions([
    '请@Alice看看，还有（@Bob-123）和 @a、@alice/@carol。',
    'Ping @Acme/Core-Reviewers and @Org-1/platform.team. Thanks @Alice!',
    '[@dave](https://github.com/dave) please review.',
  ]);
  assert.deepEqual(res.mentions, ['alice', 'bob-123', 'a', 'carol', 'dave']);
  assert.deepEqual(res.team_mentions, ['acme/core-reviewers', 'org-1/platform.team']);
});

test('extractGitHubMentions excludes fenced code blocks, blockquoted fences, inline code, HTML code/pre, emails, and URLs', () => {
  const body = [
    '```ts',
    '// @code-alice and @acme/code-team',
    'const email = "@inside-fence";',
    '```',
    '~~~sh',
    'echo @tilde-bob',
    '~~~',
    '> ```',
    '> @quoted-fence-carol',
    '> ```',
    'Inline `@inline-dave` and ``@double-inline`` and ```@triple-inline``` should be ignored.',
    '<pre>@pre-eve</pre> and <code>@code-frank</code> should be ignored.',
    'Emails: alice@example.com, first.last+tag@sub.domain.org, foo_bar@baz.io, foo-bar@baz.io',
    'URLs: https://medium.com/@ghost/post and [link](https://github.com/@hidden-in-url) and mailto:user@test.dev',
    'Invalid handles: @@double, @-leading, @trailing-, @double--hyphen, @snake_case, @example.com, @org/team/subpath',
    'Real mention: @real-user and @real-org/sec-team.',
  ].join('\n');

  const res = extractGitHubMentions([body]);
  assert.deepEqual(res.mentions, ['real-user']);
  assert.deepEqual(res.team_mentions, ['real-org/sec-team']);
});

test('extractGitHubMentions does not split @org/team into a user mention and handles unclosed backticks safely', () => {
  const res = extractGitHubMentions([
    [
      'Unclosed `backtick before @alice and @acme/backend',
      '```',
      '@never-closed-fence',
    ].join('\n'),
  ]);
  assert.deepEqual(res.mentions, ['alice']);
  assert.deepEqual(res.team_mentions, ['acme/backend']);
});

test('extractGitHubMentions preserves mentions immediately following a standalone URL and punctuation', () => {
  const res = extractGitHubMentions([
    '请看 https://example.com/pr/1，@alice 帮忙确认',
    'see https://example.com/x,@bob; https://example.com/y;@carol',
    'https://medium.com/@ghost/post，@dave 和 @acme/sec-team！',
  ]);
  assert.deepEqual(res.mentions, ['alice', 'bob', 'carol', 'dave']);
  assert.deepEqual(res.team_mentions, ['acme/sec-team']);
});

test('extractGitHubUserRefs and extractGitHubTeamSlugs normalize IDs, deduplicate, and upgrade null IDs', () => {
  assert.equal(extractGitHubUserId(1001), '1001');
  assert.equal(extractGitHubUserId(' 2002 '), '2002');
  assert.equal(extractGitHubUserId(0), null);
  assert.equal(extractGitHubUserId(-5), null);
  assert.equal(extractGitHubUserId('abc'), null);

  assert.deepEqual(extractGitHubUserRef({ id: 1001, login: 'Alice' }), { id: '1001', login: 'Alice' });
  assert.deepEqual(extractGitHubUserRef('Bob'), { id: null, login: 'Bob' });
  assert.equal(extractGitHubUserRef({ id: 1001 }), null);

  const refs = extractGitHubUserRefs(
    [{ login: 'alice' }, { id: 1002, login: 'bob' }],
    { id: 1001, login: 'Alice' },
  );
  assert.deepEqual(refs, [
    { id: '1001', login: 'alice' },
    { id: '1002', login: 'bob' },
  ]);

  assert.equal(extractGitHubTeamSlug({ slug: 'Core-Team' }), 'core-team');
  assert.equal(extractGitHubTeamSlug('@Acme/Sec-Team'), 'acme/sec-team');
  assert.deepEqual(
    extractGitHubTeamSlugs([{ slug: 'Core' }, { name: 'Infra' }], { slug: 'core' }),
    ['core', 'infra'],
  );
});

test('validatePersonalEventFilters enforces boolean fields and rejects unknown keys', () => {
  assert.deepEqual(validatePersonalEventFilters(undefined), {});
  assert.deepEqual(
    validatePersonalEventFilters({
      mentions_me: true,
      assigned_to_me: false,
      codeowner_me: true,
      exclude_self: false,
    }),
    {
      mentions_me: true,
      codeowner_me: true,
      exclude_self: false,
    },
  );
  assert.throws(
    () => validatePersonalEventFilters({ unknown_flag: true }),
    err => err && err.status === 400,
  );
  assert.throws(
    () => validatePersonalEventFilters({ mentions_me: 'yes' }),
    err => err && err.status === 400,
  );
});
