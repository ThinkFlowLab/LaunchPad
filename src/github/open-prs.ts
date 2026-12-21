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
