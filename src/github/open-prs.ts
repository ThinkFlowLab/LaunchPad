import type { GitHub } from './client.js';
import type { Json } from '../core/security.js';

export const LIST_OPEN_PULL_REQUESTS_TOOL_NAME = 'list_open_pull_requests';

export const listOpenPullRequestsToolParameters = {
  type: 'object',
  properties: {
    labels_all: {
      type: 'array',
      items: { type: 'string', maxLength: 50 },
      maxItems: 20,
      description: 'Optional list of label names that every returned pull request must carry (case-insensitive).',
    },
    labels_none: {
      type: 'array',
      items: { type: 'string', maxLength: 50 },
      maxItems: 20,
      description: 'Optional list of label names that must NOT be present on returned pull requests (case-insensitive).',
    },
    include_draft: {
      type: 'boolean',
      description: 'Whether to include draft pull requests. Defaults to false.',
    },
    base_branch: {
      type: 'string',
      maxLength: 200,
      description: 'Optional base branch name filter (for example "main").',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: 'Maximum number of matching open pull requests to return (default 20, max 50).',
    },
  },
  required: [] as string[],
  additionalProperties: false,
};

export const listOpenPullRequestsToolDescription =
  'Fetch open pull requests of a repository in a single GitHub GraphQL query with structured mergeability, ' +
  'review decision, approvers, requested reviewers, labels, and latest commit check runs/status contexts. ' +
  'Prefer this over calling github_read repeatedly on every open pull request when preparing merge digests or triage summaries.';

const OPEN_PRS_GRAPHQL_QUERY = `
query LaunchpadListOpenPullRequests($owner: String!, $name: String!, $first: Int!, $baseRefName: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: [OPEN]
      first: $first
      baseRefName: $baseRefName
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      nodes {
        number
        title
        url
        isDraft
        createdAt
        updatedAt
        baseRefName
        headRefOid
        mergeable
        mergeStateStatus
        reviewDecision
        author {
          login
        }
        labels(first: 25) {
          nodes {
            name
          }
        }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Team { combinedSlug slug }
            }
          }
        }
        latestOpinionatedReviews(first: 20) {
          nodes {
            state
            submittedAt
            author { login }
            viaApp: authorAssociation
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 50) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                    }
                    ... on StatusContext {
                      context
                      state
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

export interface OpenPullRequestCheckContext {
  name: string;
  kind: 'check_run' | 'status_context';
  state: string;
  conclusion: string | null;
}

export interface OpenPullRequestDigestItem {
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  base_branch: string;
  head_sha: string;
  created_at: string;
  updated_at: string;
  labels: string[];
  mergeable: string;
  merge_state_status: string;
  review_decision: string | null;
  approvers: Array<{ login: string; submitted_at: string | null }>;
  changes_requested_by: string[];
  requested_reviewers: string[];
  checks: {
    rollup_state: string;
    contexts: OpenPullRequestCheckContext[];
  };
}

export interface ListOpenPullRequestsResult {
  repository: string;
  total_scanned: number;
  returned: number;
  pull_requests: OpenPullRequestDigestItem[];
}

function normalizeLabelArray(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20) {
    throw new Error(`invalid_${field}`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`invalid_${field}`);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 50) throw new Error(`invalid_${field}`);
    out.push(trimmed);
  }
  return out;
}

export async function executeListOpenPullRequests(
  github: GitHub,
  fullName: string,
  args: Json,
): Promise<ListOpenPullRequestsResult | { error: string; detail?: string }> {
  const parts = String(fullName || '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { error: 'invalid_repository' };
  }
  const [owner, name] = parts;

  let labelsAll: string[];
  let labelsNone: string[];
  try {
    labelsAll = normalizeLabelArray(args.labels_all, 'labels_all');
    labelsNone = normalizeLabelArray(args.labels_none, 'labels_none');
  } catch (err) {
    return { error: 'invalid_arguments', detail: err instanceof Error ? err.message : 'invalid label filter' };
  }

  if (args.include_draft !== undefined && typeof args.include_draft !== 'boolean') {
    return { error: 'invalid_arguments', detail: 'include_draft must be a boolean.' };
  }
  const includeDraft = args.include_draft === true;

  let baseBranch: string | null = null;
  if (args.base_branch !== undefined && args.base_branch !== null && args.base_branch !== '') {
    if (typeof args.base_branch !== 'string' || args.base_branch.trim().length > 200) {
      return { error: 'invalid_arguments', detail: 'base_branch must be a string <= 200 chars.' };
    }
    baseBranch = args.base_branch.trim();
  }

  let limit = 20;
  if (args.limit !== undefined && args.limit !== null) {
    const n = Number(args.limit);
    if (!Number.isSafeInteger(n) || n < 1 || n > 50) {
      return { error: 'invalid_arguments', detail: 'limit must be an integer between 1 and 50.' };
    }
    limit = n;
  }

  // Fetch up to 50 open PRs in a single GraphQL round-trip so local filtering returns up to `limit` matches.
  const fetchCount = labelsAll.length || labelsNone.length || !includeDraft ? 50 : limit;
  const data = await github.graphql(OPEN_PRS_GRAPHQL_QUERY, {
    owner,
    name,
    first: fetchCount,
    baseRefName: baseBranch,
  });

  const nodes = Array.isArray(data?.repository?.pullRequests?.nodes)
    ? data.repository.pullRequests.nodes
    : [];

  const labelsAllLower = labelsAll.map(l => l.toLowerCase());
  const labelsNoneLower = labelsNone.map(l => l.toLowerCase());
  const pullRequests: OpenPullRequestDigestItem[] = [];

  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const isDraft = Boolean(node.isDraft);
    if (!includeDraft && isDraft) continue;

    const prLabels: string[] = Array.isArray(node.labels?.nodes)
      ? node.labels.nodes.map((l: any) => String(l?.name ?? '')).filter(Boolean)
      : [];
    const prLabelsLower = new Set(prLabels.map(l => l.toLowerCase()));

    if (labelsAllLower.some(req => !prLabelsLower.has(req))) continue;
    if (labelsNoneLower.some(excl => prLabelsLower.has(excl))) continue;

    const reviews = Array.isArray(node.latestOpinionatedReviews?.nodes)
      ? node.latestOpinionatedReviews.nodes
      : [];
    const approvers: Array<{ login: string; submitted_at: string | null }> = [];
    const changesRequestedBy: string[] = [];
    for (const r of reviews) {
      const login = typeof r?.author?.login === 'string' ? r.author.login : '';
      if (!login) continue;
      const state = String(r?.state ?? '').toUpperCase();
      if (state === 'APPROVED') {
        approvers.push({ login, submitted_at: typeof r?.submittedAt === 'string' ? r.submittedAt : null });
      } else if (state === 'CHANGES_REQUESTED') {
        changesRequestedBy.push(login);
      }
    }

    const requestedReviewers: string[] = [];
    const reqNodes = Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : [];
    for (const req of reqNodes) {
      const target = req?.requestedReviewer;
      if (!target) continue;
      if (target.__typename === 'User' && target.login) {
        requestedReviewers.push(String(target.login));
      } else if (target.__typename === 'Team' && (target.combinedSlug || target.slug)) {
        requestedReviewers.push('@' + String(target.combinedSlug || target.slug));
      }
    }

    const lastCommit = Array.isArray(node.commits?.nodes) ? node.commits.nodes[0]?.commit : null;
    const rollup = lastCommit?.statusCheckRollup ?? null;
    const contextNodes = Array.isArray(rollup?.contexts?.nodes) ? rollup.contexts.nodes : [];
    const contexts: OpenPullRequestCheckContext[] = [];
    for (const ctx of contextNodes) {
      if (!ctx) continue;
      if (ctx.__typename === 'CheckRun' && ctx.name) {
        contexts.push({
          name: String(ctx.name),
          kind: 'check_run',
          state: String(ctx.status ?? 'UNKNOWN').toUpperCase(),
          conclusion: ctx.conclusion ? String(ctx.conclusion).toUpperCase() : null,
        });
      } else if (ctx.__typename === 'StatusContext' && ctx.context) {
        const st = String(ctx.state ?? 'PENDING').toUpperCase();
        contexts.push({
          name: String(ctx.context),
          kind: 'status_context',
          state: st,
          conclusion: st === 'SUCCESS' ? 'SUCCESS' : st === 'FAILURE' || st === 'ERROR' ? 'FAILURE' : null,
        });
      }
    }

    pullRequests.push({
      number: Number(node.number),
      title: String(node.title ?? ''),
      url: String(node.url ?? ''),
      author: String(node.author?.login ?? ''),
      draft: isDraft,
      base_branch: String(node.baseRefName ?? ''),
      head_sha: String(node.headRefOid ?? lastCommit?.oid ?? ''),
      created_at: String(node.createdAt ?? ''),
      updated_at: String(node.updatedAt ?? ''),
      labels: prLabels,
      mergeable: String(node.mergeable ?? 'UNKNOWN'),
      merge_state_status: String(node.mergeStateStatus ?? 'UNKNOWN'),
      review_decision: node.reviewDecision ? String(node.reviewDecision) : null,
      approvers,
      changes_requested_by: changesRequestedBy,
      requested_reviewers: requestedReviewers,
      checks: {
        rollup_state: rollup?.state ? String(rollup.state).toUpperCase() : 'UNKNOWN',
        contexts,
      },
    });

    if (pullRequests.length >= limit) break;
  }

  return {
    repository: fullName,
    total_scanned: nodes.length,
    returned: pullRequests.length,
    pull_requests: pullRequests,
  };
}

const FIND_OPEN_PRS_BY_COMMIT_QUERY = `
query LaunchpadFindOpenPrsByCommit($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: [OPEN]
      first: $first
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
      }
      nodes {
        number
        state
        isDraft
        headRefOid
        baseRepository {
          databaseId
        }
        headRepository {
          databaseId
        }
      }
    }
  }
}
`;

export interface FindOpenPullRequestsByCommitOptions {
  /**
   * Require the PR's current head commit SHA to equal `headSha` on the REST `/commits/:sha/pulls` fast path
   * (default `true`). GraphQL and `/search/issues` fallbacks always verify `head.sha === headSha` to avoid
   * attributing a commit to unrelated open PRs that merely mention the SHA in body/comments.
   */
  requireHeadShaMatch?: boolean;
  /** Include draft pull requests (default `false`). */
  includeDraft?: boolean;
  /** Optional expected base repository numeric/string ID. */
  baseRepositoryId?: string | null;
  /** Optional expected head repository numeric/string ID (for example a fork repository ID). */
  headRepositoryId?: string | null;
  /** Maximum open PRs inspected via GraphQL before falling back to Search API (default `100`). */
  graphqlLimit?: number;
}

export interface DiscoveredOpenPullRequest {
  number: number;
  /** Full REST pull request object when already retrieved from REST endpoints. */
  pullRequest?: any;
}

/**
 * Resolves open pull requests associated with a commit SHA in the connected repository, covering both
 * same-repository PRs and personal Fork PRs.
 *
 * GitHub REST `GET /repos/{owner}/{repo}/commits/{sha}/pulls` returns `[]` for unmerged personal Fork PRs,
 * so when it yields no matching open PRs we fall back to:
 * 1. Read-only GraphQL `repository.pullRequests(states: [OPEN])` (strongly consistent, zero search-index lag, covers forks);
 * 2. Repository-scoped Search API `GET /search/issues?q=repo:<owner>/<repo>+is:pr+is:open+<sha>` verified via `GET /pulls/<N>`
 *    when the repository has more open PRs than the GraphQL window or GraphQL is unavailable.
 */
export async function findOpenPullRequestsByCommit(
  github: Pick<GitHub, 'request' | 'graphql' | 'path' | 'fullName'>,
  headSha: string,
  options: FindOpenPullRequestsByCommitOptions = {},
): Promise<DiscoveredOpenPullRequest[]> {
  const sha = String(headSha || '').trim().toLowerCase();
  if (!/^[a-f0-9]{7,40}$/.test(sha)) return [];

  const requireHeadShaMatch = options.requireHeadShaMatch !== false;
  const includeDraft = options.includeDraft === true;
  const baseRepoId = options.baseRepositoryId != null && String(options.baseRepositoryId).trim()
    ? String(options.baseRepositoryId).trim()
    : null;
  const headRepoId = options.headRepositoryId != null && String(options.headRepositoryId).trim()
    ? String(options.headRepositoryId).trim()
    : null;
  const graphqlLimit = Math.max(1, Math.min(100, Math.floor(options.graphqlLimit ?? 100)));

  const matchesRestPr = (pr: any, enforceHeadSha: boolean): boolean => {
    if (!pr || typeof pr !== 'object') return false;
    const n = Number(pr.number);
    if (!Number.isSafeInteger(n) || n < 1) return false;
    if (String(pr.state ?? '').toLowerCase() !== 'open') return false;
    if (!includeDraft && pr.draft === true) return false;
    if (baseRepoId && pr.base?.repo?.id != null && String(pr.base.repo.id) !== baseRepoId) return false;
    if (enforceHeadSha && String(pr.head?.sha ?? '').trim().toLowerCase() !== sha) return false;
    if (headRepoId && (pr.head?.repo?.id == null || String(pr.head.repo.id) !== headRepoId)) return false;
    return true;
  };

  // 1. Fast path: REST `/commits/:sha/pulls` (handles same-repo PRs in 1 call with full REST payload).
  const commitPulls = await github
    .request('GET', github.path(`/commits/${encodeURIComponent(sha)}/pulls?per_page=10`), undefined, true)
    .catch(() => null);
  if (Array.isArray(commitPulls)) {
    const seen = new Set<number>();
    const matched: DiscoveredOpenPullRequest[] = [];
    for (const pr of commitPulls) {
      if (!matchesRestPr(pr, requireHeadShaMatch)) continue;
      const n = Number(pr.number);
      if (seen.has(n)) continue;
      seen.add(n);
      matched.push({ number: n, pullRequest: pr });
    }
    if (matched.length > 0) return matched;
  }

  // 2. Strongly consistent GraphQL open PR lookup (discovers unmerged personal Fork PRs with zero search lag).
  const fullName = String(github.fullName || '').trim();
  const parts = fullName.split('/');
  const hasOwnerRepo = parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
  let graphqlExhaustive = false;

  if (hasOwnerRepo) {
    const [owner, name] = parts;
    const gqlData = await github
      .graphql(FIND_OPEN_PRS_BY_COMMIT_QUERY, { owner, name, first: graphqlLimit })
      .catch(() => null);
    const prConn = gqlData?.repository?.pullRequests;
    if (Array.isArray(prConn?.nodes)) {
      const seen = new Set<number>();
      const matched: DiscoveredOpenPullRequest[] = [];
      for (const node of prConn.nodes) {
        if (!node || typeof node !== 'object') continue;
        const n = Number(node.number);
        if (!Number.isSafeInteger(n) || n < 1 || seen.has(n)) continue;
        if (String(node.state ?? '').toUpperCase() !== 'OPEN') continue;
        if (!includeDraft && node.isDraft === true) continue;
        if (baseRepoId && node.baseRepository?.databaseId != null && String(node.baseRepository.databaseId) !== baseRepoId) continue;
        if (String(node.headRefOid ?? '').trim().toLowerCase() !== sha) continue;
        if (headRepoId && (node.headRepository?.databaseId == null || String(node.headRepository.databaseId) !== headRepoId)) continue;
        seen.add(n);
        matched.push({ number: n });
      }
      if (matched.length > 0) return matched;
      if (prConn.pageInfo?.hasNextPage === false) {
        graphqlExhaustive = true;
      }
    }
  }

  if (graphqlExhaustive || !hasOwnerRepo) return [];

  // 3. Repository-scoped Search API fallback (covers repositories with >100 open PRs or GraphQL unavailable).
  // Always enforce `head.sha === sha` here because GitHub issue search matches commit SHAs quoted in PR body/comments.
  const query = `repo:${fullName} is:pr is:open ${sha}`;
  const searchRes = await github
    .request('GET', `/search/issues?q=${encodeURIComponent(query)}&per_page=10`, undefined, true)
    .catch(() => null);
  const items = Array.isArray(searchRes?.items) ? searchRes.items : [];
  if (!items.length) return [];

  const expectedRepoSuffix = `/repos/${fullName.toLowerCase()}`;
  const seen = new Set<number>();
  const matched: DiscoveredOpenPullRequest[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.repository_url === 'string' && item.repository_url.trim()) {
      const normalizedUrl = item.repository_url.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalizedUrl.endsWith(expectedRepoSuffix)) continue;
    }
    const n = Number(item.number);
    if (!Number.isSafeInteger(n) || n < 1 || seen.has(n)) continue;
    seen.add(n);
    const pr = await github.request('GET', github.path(`/pulls/${n}`), undefined, true).catch(() => null);
    if (!matchesRestPr(pr, true)) continue;
    matched.push({ number: n, pullRequest: pr });
  }
  return matched;
}
