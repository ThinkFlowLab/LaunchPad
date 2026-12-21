import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeListOpenPullRequests } from '../../../../dist/github/open-prs.js';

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
