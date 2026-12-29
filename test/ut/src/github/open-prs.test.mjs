import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeListOpenPullRequests, findOpenPullRequestsByCommit } from '../../../../dist/github/open-prs.js';

test('executeListOpenPullRequests fetches open PRs in a single GraphQL query and filters cleanly', async () => {
  const graphqlCalls = [];
  const fakeGitHub = {
    async graphql(query, variables) {
      graphqlCalls.push({ query, variables });
      return {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 101,
                title: 'Ready feature PR',
                url: 'https://github.com/acme/repo/pull/101',
                isDraft: false,
                createdAt: '2026-12-20T01:00:00Z',
                updatedAt: '2026-12-21T02:00:00Z',
                baseRefName: 'main',
                headRefOid: 'a'.repeat(40),
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: 'APPROVED',
                author: { login: 'dev1' },
                labels: { nodes: [{ name: 'Ready-L2' }, { name: 'backend' }] },
                reviewRequests: {
                  nodes: [
                    { requestedReviewer: { __typename: 'User', login: 'alice' } },
                    { requestedReviewer: { __typename: 'Team', combinedSlug: 'acme/core' } },
                  ],
                },
                latestOpinionatedReviews: {
                  nodes: [
                    { state: 'APPROVED', submittedAt: '2026-12-21T01:30:00Z', author: { login: 'owner1' } },
                  ],
                },
                commits: {
                  nodes: [{
                    commit: {
                      oid: 'a'.repeat(40),
                      statusCheckRollup: {
                        state: 'SUCCESS',
                        contexts: {
                          nodes: [
                            { __typename: 'CheckRun', name: 'launchpad/code-review', status: 'COMPLETED', conclusion: 'SUCCESS' },
                            { __typename: 'StatusContext', context: 'ci/l2', state: 'SUCCESS' },
                          ],
                        },
                      },
                    },
                  }],
                },
              },
              {
                number: 102,
                title: 'Draft PR',
                url: 'https://github.com/acme/repo/pull/102',
                isDraft: true,
                createdAt: '2026-12-20T02:00:00Z',
                updatedAt: '2026-12-21T01:00:00Z',
                baseRefName: 'main',
                headRefOid: 'b'.repeat(40),
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'DRAFT',
                reviewDecision: null,
                author: { login: 'dev2' },
                labels: { nodes: [{ name: 'Ready-L2' }] },
                reviewRequests: { nodes: [] },
                latestOpinionatedReviews: { nodes: [] },
                commits: { nodes: [] },
              },
              {
                number: 103,
                title: 'Held PR',
                url: 'https://github.com/acme/repo/pull/103',
                isDraft: false,
                createdAt: '2026-12-20T03:00:00Z',
                updatedAt: '2026-12-21T00:00:00Z',
                baseRefName: 'main',
                headRefOid: 'c'.repeat(40),
                mergeable: 'CONFLICTING',
                mergeStateStatus: 'DIRTY',
                reviewDecision: 'CHANGES_REQUESTED',
                author: { login: 'dev3' },
                labels: { nodes: [{ name: 'Ready-L2' }, { name: 'do-not-merge' }] },
                reviewRequests: { nodes: [] },
                latestOpinionatedReviews: {
                  nodes: [{ state: 'CHANGES_REQUESTED', submittedAt: '2026-12-21T00:10:00Z', author: { login: 'bob' } }],
                },
                commits: { nodes: [] },
              },
            ],
          },
        },
      };
    },
  };

  const res = await executeListOpenPullRequests(fakeGitHub, 'acme/repo', {
    labels_all: ['ready-l2'],
    labels_none: ['DO-NOT-MERGE'],
    base_branch: 'main',
    limit: 10,
  });

  assert.equal(graphqlCalls.length, 1, 'must execute a single GraphQL round-trip');
  assert.equal(graphqlCalls[0].variables.owner, 'acme');
  assert.equal(graphqlCalls[0].variables.name, 'repo');
  assert.equal(graphqlCalls[0].variables.baseRefName, 'main');

  assert.equal(res.total_scanned, 3);
  assert.equal(res.returned, 1);
  assert.equal(res.pull_requests.length, 1);
  const pr = res.pull_requests[0];
  assert.equal(pr.number, 101);
  assert.equal(pr.head_sha, 'a'.repeat(40));
  assert.equal(pr.mergeable, 'MERGEABLE');
  assert.equal(pr.review_decision, 'APPROVED');
  assert.deepEqual(pr.approvers, [{ login: 'owner1', submitted_at: '2026-12-21T01:30:00Z' }]);
  assert.deepEqual(pr.requested_reviewers, ['alice', '@acme/core']);
  assert.equal(pr.checks.rollup_state, 'SUCCESS');
  assert.deepEqual(pr.checks.contexts, [
    { name: 'launchpad/code-review', kind: 'check_run', state: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'ci/l2', kind: 'status_context', state: 'SUCCESS', conclusion: 'SUCCESS' },
  ]);

  // Include drafts when requested.
  const withDrafts = await executeListOpenPullRequests(fakeGitHub, 'acme/repo', { include_draft: true });
  assert.equal(withDrafts.returned, 3);

  // Validation errors return structured error without calling GraphQL.
  const callsBefore = graphqlCalls.length;
  const badLimit = await executeListOpenPullRequests(fakeGitHub, 'acme/repo', { limit: 99 });
  assert.equal(badLimit.error, 'invalid_arguments');
  assert.equal(graphqlCalls.length, callsBefore);
});

test('findOpenPullRequestsByCommit resolves same-repo PRs via REST and personal Fork PRs via GraphQL / Search fallbacks', async () => {
  const forkSha = 'f'.repeat(40);
  const sameRepoSha = '1'.repeat(40);
  const deepSha = '2'.repeat(40);
  const directPushSha = '3'.repeat(40);

  // 1. Same-repo PR fast path via /commits/:sha/pulls.
  let gqlCalls = 0;
  let searchCalls = 0;
  const sameRepoRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.includes(`/commits/${sameRepoSha}/pulls`)) {
          return [{ number: 12, state: 'open', draft: false, head: { sha: sameRepoSha, repo: { id: 101 } }, base: { repo: { id: 101 } } }];
        }
        return [];
      },
      async graphql() { gqlCalls++; return {}; },
    },
    sameRepoSha,
    { baseRepositoryId: '101' },
  );
  assert.equal(sameRepoRes.length, 1);
  assert.equal(sameRepoRes[0].number, 12);
  assert.ok(sameRepoRes[0].pullRequest);
  assert.equal(gqlCalls, 0, 'fast path must skip GraphQL');

  // 2. Personal Fork PR: /commits/:sha/pulls returns [], GraphQL discovers open non-draft fork PR cleanly.
  const forkRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.startsWith('/search/')) searchCalls++;
        return [];
      },
      async graphql() {
        gqlCalls++;
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false },
              nodes: [
                { number: 40, state: 'OPEN', isDraft: true, headRefOid: forkSha, baseRepository: { databaseId: 101 }, headRepository: { databaseId: 999 } },
                { number: 41, state: 'OPEN', isDraft: false, headRefOid: forkSha, baseRepository: { databaseId: 101 }, headRepository: { databaseId: 999 } },
              ],
            },
          },
        };
      },
    },
    forkSha,
    { baseRepositoryId: '101', headRepositoryId: '999' },
  );
  assert.deepEqual(forkRes.map(r => r.number), [41]);
  assert.equal(gqlCalls, 1);
  assert.equal(searchCalls, 0);

  // 3. Repository with >100 open PRs (`hasNextPage: true`) falls back to scoped /search/issues + /pulls/<N> verification, skipping cross-repo items.
  const deepRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.includes(`/commits/${deepSha}/pulls`)) return [];
        if (path.startsWith('/search/issues?')) {
          searchCalls++;
          assert.ok(decodeURIComponent(path).includes('repo:acme/repo'));
          return {
            items: [
              { number: 88, repository_url: 'https://api.github.com/repos/other/repo' },
              { number: 77, repository_url: 'https://api.github.com/repos/acme/repo' },
            ],
          };
        }
        if (path === '/repos/acme/repo/pulls/77') {
          return { number: 77, state: 'open', draft: false, head: { sha: deepSha, repo: { id: 888 } }, base: { repo: { id: 101 } } };
        }
        return null;
      },
      async graphql() {
        return { repository: { pullRequests: { pageInfo: { hasNextPage: true }, nodes: [] } } };
      },
    },
    deepSha,
    { baseRepositoryId: '101', headRepositoryId: '888' },
  );
  assert.deepEqual(deepRes.map(r => r.number), [77]);
  assert.equal(searchCalls, 1);

  // 4. Direct push to main (`hasNextPage: false`, no matching open PR) skips Search API.
  const searchBefore = searchCalls;
  const directRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.startsWith('/search/')) searchCalls++;
        return [];
      },
      async graphql() {
        return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      },
    },
    directPushSha,
    { baseRepositoryId: '101' },
  );
  assert.deepEqual(directRes, []);
  assert.equal(searchCalls, searchBefore, 'exhaustive GraphQL miss must not call /search/issues');
});

test('findOpenPullRequestsByCommit with requireHeadShaMatch=false keeps looser REST matching while preventing false Search attribution and unnecessary Search calls', async () => {
  const commitSha = 'a'.repeat(40);
  const movedHeadSha = 'b'.repeat(40);
  const mainPushSha = 'c'.repeat(40);
  const forkSha = 'd'.repeat(40);
  const matcherOpts = { requireHeadShaMatch: false, includeDraft: true, baseRepositoryId: '101' };

  // 1. REST `/commits/:sha/pulls` fast path still accepts an open PR whose head moved past `commitSha`.
  let gqlCalls = 0;
  let searchCalls = 0;
  const movedPrRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.includes(`/commits/${commitSha}/pulls`)) {
          return [{ number: 55, state: 'open', draft: true, head: { sha: movedHeadSha }, base: { repo: { id: 101 } } }];
        }
        return [];
      },
      async graphql() { gqlCalls++; return {}; },
    },
    commitSha,
    matcherOpts,
  );
  assert.deepEqual(movedPrRes.map(r => r.number), [55]);
  assert.equal(gqlCalls, 0);

  // 2. Exhaustive GraphQL miss (`hasNextPage: false`) returns [] and skips `/search/issues` even when requireHeadShaMatch=false.
  const mainRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.startsWith('/search/')) searchCalls++;
        return [];
      },
      async graphql() {
        gqlCalls++;
        return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      },
    },
    mainPushSha,
    matcherOpts,
  );
  assert.deepEqual(mainRes, []);
  assert.equal(gqlCalls, 1);
  assert.equal(searchCalls, 0, 'exhaustive GraphQL miss must not invoke Search API even with requireHeadShaMatch=false');

  // 3. When GraphQL is non-exhaustive (`hasNextPage: true`), Search fallback MUST reject unrelated open PRs that merely mention the SHA in body/comments,
  //    while still returning a genuine Fork PR whose `head.sha` equals `forkSha`.
  const searchRes = await findOpenPullRequestsByCommit(
    {
      fullName: 'acme/repo',
      path: (s = '') => `/repos/acme/repo${s}`,
      async request(method, path) {
        if (path.includes(`/commits/${forkSha}/pulls`)) return [];
        if (path.startsWith('/search/issues?')) {
          searchCalls++;
          return {
            items: [
              { number: 91, repository_url: 'https://api.github.com/repos/acme/repo' },
              { number: 92, repository_url: 'https://api.github.com/repos/acme/repo' },
            ],
          };
        }
        if (path === '/repos/acme/repo/pulls/91') {
          // Unrelated PR quoting `forkSha` in its description, with a completely different head SHA!
          return { number: 91, state: 'open', draft: false, head: { sha: movedHeadSha }, base: { repo: { id: 101 } } };
        }
        if (path === '/repos/acme/repo/pulls/92') {
          // Actual open personal Fork PR whose head matches `forkSha`.
          return { number: 92, state: 'open', draft: true, head: { sha: forkSha, repo: { id: 999 } }, base: { repo: { id: 101 } } };
        }
        return null;
      },
      async graphql() {
        return { repository: { pullRequests: { pageInfo: { hasNextPage: true }, nodes: [] } } };
      },
    },
    forkSha,
    matcherOpts,
  );
  assert.equal(searchCalls, 1);
  assert.deepEqual(searchRes.map(r => r.number), [92], 'Search fallback must reject PR #91 with mismatched head.sha and accept Fork PR #92');
});
