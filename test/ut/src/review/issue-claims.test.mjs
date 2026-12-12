import test from 'node:test';
import assert from 'node:assert/strict';
import { issueClaims } from '../../../../dist/review/claims.js';
import { TaskError } from '../../../../dist/agent/common.js';

// #1047: the facts a review and the Manager judge a claim from. The control plane gathers them from GitHub's own links and
// passes comments as written; it never decides from their text whether they are a claim.
const pr = (number, author, extra = {}) => ({ number, title: `PR ${number}`, url: `https://github.example/fixture/project-101/pull/${number}`, state: 'OPEN', isDraft: false,
  author: { login: author }, repository: { nameWithOwner: 'fixture/project-101' }, ...extra });
function client({ graphql, comments = [] } = {}) {
  const calls = [];
  return { calls, fullName: 'fixture/project-101', actorLogin: 'fixture-app[bot]', repository: { id: '101' }, path: suffix => '/repos/fixture/project-101' + suffix,
    graphql: async (query, variables) => { calls.push(['graphql', variables]); return graphql(query, variables); },
    pages: async path => { calls.push(['pages', path]); return comments; } };
}
// The bot's own pull requests are rows of bot_pull_requests.
const store = { pg: { sql: async () => [{ number: 7 }] } };

test('claim facts list assignees and other people\'s open linked pull requests, marking those that close the Issue', async () => {
  const github = client({ graphql: () => ({ repository: { issue: {
    closedByPullRequestsReferences: { nodes: [pr(11, 'carol'), pr(7, 'fixture-app')] },
    timelineItems: { nodes: [
      { willCloseTarget: false, source: pr(12, 'dave', { isDraft: true }) },
      { willCloseTarget: false, source: pr(11, 'carol') },
      { willCloseTarget: false, source: pr(13, 'erin', { state: 'CLOSED' }) },
      { willCloseTarget: true, source: pr(4, 'frank', { url: 'https://github.example/other/repo/pull/4', repository: { nameWithOwner: 'other/repo' } }) },
      // The bot's own: a row of bot_pull_requests, or written by the bot's account.
      { willCloseTarget: true, source: pr(7, 'someone-else') }, { willCloseTarget: false, source: pr(20, 'fixture-app') },
      // A cross-reference from an Issue has no pull request fields.
      { willCloseTarget: false, source: {} }] } } } }) });
  const facts = await issueClaims(github, store, { number: 5, assignees: [{ login: 'alice' }] });
  assert.deepEqual(github.calls, [['graphql', { owner: 'fixture', name: 'project-101', number: 5 }]], 'comments are read only when asked for');
  assert.deepEqual(facts, { assignees: [{ login: 'alice', assigned_by: null, by_bot: false }], pull_requests: [
    { number: 11, title: 'PR 11', author: 'carol', draft: false, url: 'https://github.example/fixture/project-101/pull/11', closes: true },
    { number: 12, title: 'PR 12', author: 'dave', draft: true, url: 'https://github.example/fixture/project-101/pull/12', closes: false },
    { number: 4, repository: 'other/repo', title: 'PR 4', author: 'frank', draft: false, url: 'https://github.example/other/repo/pull/4', closes: true }] });
});

test('claim facts say who made each assignment: one the bot made is no claim, a person\'s or an unknown one is (#1446)', async () => {
  const assign = (assignee, actor) => ({ actor: { login: actor }, assignee: { login: assignee } });
  const github = client({ graphql: () => ({ repository: { issue: { closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [] }, assigned: { nodes: [
    // GraphQL names an App by its slug, without the [bot] of the REST login the client knows.
    assign('alice', 'fixture-app'),
    // Bob was assigned by the bot, then assigned himself again: the latest assignment is his own.
    assign('bob', 'fixture-app'), assign('bob', 'bob'),
    // A maintainer assigned Carol; Dave was assigned by the bot but is no longer assigned.
    assign('Carol', 'maintainer'), assign('dave', 'fixture-app')] } } } }) });
  const facts = await issueClaims(github, store, { number: 5, assignees: ['alice', 'bob', 'carol', 'erin'].map(login => ({ login })) });
  assert.deepEqual(facts.assignees, [
    { login: 'alice', assigned_by: 'fixture-app', by_bot: true },
    { login: 'bob', assigned_by: 'bob', by_bot: false },
    { login: 'carol', assigned_by: 'maintainer', by_bot: false },
    // No assignment of Erin in the timeline read: who made it is unknown, so it counts as a person's.
    { login: 'erin', assigned_by: null, by_bot: false }]);
  assert.equal(facts.unavailable, undefined);
});

test('the claim query selects no field that needs read:org, or GitHub rejects the whole query (#1446)', async () => {
  // Organization.login needs the read:org scope: a repository-scoped bot_account token or an App installation without
  // members permission would then lose every claim fact, the linked pull requests included.
  let sent = '';
  const github = client({ graphql: query => { sent = query; return {}; } });
  await issueClaims(github, store, { number: 5, assignees: [{ login: 'alice' }] });
  assert.doesNotMatch(sent, /on Organization\b/);
  assert.match(sent, /assigned:timelineItems\(last:100,itemTypes:\[ASSIGNED_EVENT\]\)/);
});

test('the Manager\'s claim facts add the latest comments as written, without the bot\'s own', async () => {
  const comment = (id, login, body) => ({ id, user: { login }, author_association: 'NONE', created_at: `2026-11-18T00:00:${String(id).padStart(2, '0')}Z`, body, html_url: 'https://github.example/c/' + id });
  const comments = [comment(1, 'fixture-app[bot]', 'Review summary'), comment(2, 'bob', 'Old remark'),
    ...Array.from({ length: 10 }, (_, i) => comment(10 + i, 'carol', i === 9 ? 'x'.repeat(2000) : `Comment ${i}`)),
    // A comment the bot wrote through another account still carries the bot's marker.
    comment(30, 'mirror', 'Mirrored\n<!-- dept-bot:abc -->')];
  const github = client({ graphql: () => ({ repository: { issue: { closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [] } } } }), comments });
  const facts = await issueClaims(github, store, { number: 5, assignees: [] }, { comments: true });
  assert.deepEqual(github.calls.map(call => call[0]), ['graphql', 'pages']);
  assert.equal(facts.comments.length, 10); assert.equal(facts.comments[0].id, '10');
  assert.deepEqual(facts.comments[0], { id: '10', author: 'carol', association: 'NONE', created_at: '2026-11-18T00:00:10Z', body: 'Comment 0', url: 'https://github.example/c/10' });
  assert.equal(facts.comments.at(-1).body.length, 1501, 'a long comment is clipped');
  assert.ok(!facts.comments.some(c => ['fixture-app[bot]', 'mirror'].includes(c.author)));
  // Comments already read are used as they are.
  const read = client({ graphql: () => ({}) }), given = await issueClaims(read, store, { number: 5 }, { comments: [comment(40, 'dave', 'I am on it')] });
  assert.deepEqual(read.calls.map(call => call[0]), ['graphql']); assert.deepEqual(given.comments.map(c => c.body), ['I am on it']);
});

test('a failed read is named, so an empty list never reads as "nobody" and an assignment counts as a person\'s', async () => {
  const github = client({ graphql: () => { throw new TaskError('github_permission_404', 'waiting_permission', 'Not Found'); } });
  github.pages = async () => { throw new Error('socket hang up'); };
  const facts = await issueClaims(github, store, { number: 5, assignees: [{ login: 'alice' }] }, { comments: true });
  assert.deepEqual(facts, { assignees: [{ login: 'alice', assigned_by: null, by_bot: false }], pull_requests: [],
    unavailable: 'pull_requests: github_permission_404; assigned_by: github_permission_404; comments: read_failed' });
  // Without assignees there is no assignment to attribute.
  assert.equal((await issueClaims(github, store, { number: 5, assignees: [] })).unavailable, 'pull_requests: github_permission_404');
});
