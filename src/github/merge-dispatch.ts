import type { Store } from '../storage/database.js';
import type { GitHub } from './client.js';
import {
  baseMergeQueueState,
  enqueuePullRequest,
  pullRequestChangedFiles,
  touchedWorkflowFiles,
  type MergeQueueEntrySummary,
} from './merge-enqueue.js';
import { formatWorkflowPaths } from './workflow-changes.js';
import type { MergeQueueState } from './merge-queue.js';
import {
  enqueuePlatformQueueEntry,
  readMergeQueueConfig,
  upsertPrMergeQueueState,
} from '../merge-queue/storage.js';
import {
  isForkPullRequest,
  verifyForkPrMaintainerApproval,
} from '../merge-queue/validation.js';
import { getPlatformMergeQueue } from '../merge-queue/worker.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import type { MergeQueueConfigRow, MergeQueueEnqueueSource, MergeQueueEntryRow } from '../merge-queue/types.js';

/**
 * Unified merge dispatch and preflight gate shared across all four platform merge entry points (#609):
 * 1. `src/github/write.ts` (agent / assistant `PUT /pulls/{n}/merge`)
 * 2. `src/roles/merge.ts` (console task merge `POST /api/tasks/:id/merge`)
 * 3. `src/personal-delegates/github-client.ts` (interactive personal GitHub merge)
 * 4. `src/approval/gate/enqueue.ts` (approval-gate automatic enqueue)
 *
 * Shared hard invariants enforced across callers:
 * - Bot / automated paths (`src/github/write.ts`, `src/approval/gate/enqueue.ts`, bot-repair auto-reenqueue)
 *   ALWAYS enforce `verifyPullRequestNoWorkflowChanges`: PRs touching `.github/workflows/` (or whose file list
 *   cannot be verified / exceeds 3000 files) are never merged or enqueued automatically by bots.
 * - Verified human maintainer explicit merge/enqueue paths are NOT blocked by `.github/workflows/` or the
 *   3000-file check: unified cross-repo merge entries (`src/roles/merge.ts` console task merge and
 *   `src/personal-delegates/github-client.ts` interactive Feishu merge) forward directly to GitHub native
 *   `enqueuePullRequest` on native-queue branches or into the platform queue on platform-queue branches;
 *   platform-queue-only entries (GitHub `/enqueue` comments and console `POST /merge-queue/entries`) target
 *   platform-queue branches (directing native-queue branches to GitHub's native Merge when ready) and run CI
 *   to auto-merge on pass.
 * - Base branch native merge queue state `unknown` ALWAYS fails closed (`merge_queue_unknown`) across every path
 *   — never silently falling back to a direct merge.
 * - Routing order:
 *     (a) GitHub native Merge Queue `enabled` -> `github_native_queue`
 *     (b) Native queue `disabled` + LaunchPad platform merge queue enabled on `(repo, base)` -> `platform_queue`
 *     (c) Otherwise -> `direct_merge`
 * - Fork PRs entering `platform_queue` require either an explicit verified human maintainer request/action or an
 *   active human maintainer `APPROVED` review pinned to the exact `head_sha`.
 */

export type MergeDispatchRoute = 'github_native_queue' | 'platform_queue' | 'direct_merge';

export type WorkflowPreflightResult =
  | { ok: true; files: any[] }
  | { ok: false; code: 'github_workflow_merge_check_unavailable' | 'github_workflow_write_forbidden'; detail: string; files?: string[] };

/** Fail-closed check ensuring the pull request does not modify `.github/workflows/`. */
export async function verifyPullRequestNoWorkflowChanges(
  reader: Pick<GitHub, 'pages' | 'path'>,
  prNumber: number,
): Promise<WorkflowPreflightResult> {
  const files = await pullRequestChangedFiles(reader as GitHub, prNumber);
  if (!files || files.length >= 3000) {
    return {
      ok: false,
      code: 'github_workflow_merge_check_unavailable',
      detail: `Could not verify whether pull request #${prNumber} modifies .github/workflows/ (${!files ? 'failed to list PR files' : 'PR exceeds 3000-file API limit'}). Nothing was sent; a human maintainer must review and merge it on GitHub.`,
    };
  }
  const touched = touchedWorkflowFiles(files);
  if (touched.length) {
    return {
      ok: false,
      code: 'github_workflow_write_forbidden',
      detail: `Pull request #${prNumber} modifies .github/workflows/ (${formatWorkflowPaths(touched)}). Workflow changes are never merged through github_write or enqueued automatically; a human maintainer must review and merge this pull request on GitHub.`,
      files: touched,
    };
  }
  return { ok: true, files };
}

export type MergeRouteResolution =
  | {
      ok: true;
      route: MergeDispatchRoute;
      nativeQueueState: MergeQueueState;
      nativeEvidence: string;
      platformConfig: MergeQueueConfigRow | null;
    }
  | {
      ok: false;
      code: 'merge_queue_unknown';
      detail: string;
      base: string;
      nativeEvidence: string;
    };

/**
 * Resolves the authoritative merge destination for `(repositoryId, baseBranch)`.
 * Fails closed on `unknown` native queue state across every entry point.
 */
export async function resolveMergeRoute(
  store: Pick<Store, 'pg'>,
  reader: Pick<GitHub, 'request' | 'graphql' | 'fullName'>,
  repositoryId: string,
  baseBranch: string,
  options: { allowPlatformQueue?: boolean } = {},
): Promise<MergeRouteResolution> {
  const queue = await baseMergeQueueState(reader as GitHub, baseBranch);
  if (queue.state === 'unknown') {
    return {
      ok: false,
      code: 'merge_queue_unknown',
      base: baseBranch,
      nativeEvidence: queue.evidence,
      detail: `Could not read whether ${baseBranch} requires a merge queue (${queue.evidence}). Nothing was sent; a person can merge it, or try again once the repository's rules can be read.`,
    };
  }
  if (queue.state === 'enabled') {
    return {
      ok: true,
      route: 'github_native_queue',
      nativeQueueState: 'enabled',
      nativeEvidence: queue.evidence,
      platformConfig: null,
    };
  }
  const platformConfig = options.allowPlatformQueue !== false
    ? await readMergeQueueConfig(store, repositoryId, baseBranch)
    : null;
  if (platformConfig?.enabled) {
    return {
      ok: true,
      route: 'platform_queue',
      nativeQueueState: 'disabled',
      nativeEvidence: queue.evidence,
      platformConfig,
    };
  }
  return {
    ok: true,
    route: 'direct_merge',
    nativeQueueState: 'disabled',
    nativeEvidence: queue.evidence,
    platformConfig,
  };
}

/** Enqueues via GitHub native Merge Queue and records the unified `pr_merge_queue_states` projection for #608. */
export async function enqueueNativeMergeQueue(
  store: Pick<Store, 'pg'>,
  github: GitHub,
  params: {
    repositoryId: string;
    prNumber: number;
    prNodeId: string;
    headSha: string;
    baseBranch: string;
  },
): Promise<MergeQueueEntrySummary> {
  const summary = await enqueuePullRequest(github, params.prNodeId, params.headSha);
  await upsertPrMergeQueueState(store.pg.sql, {
    repositoryId: params.repositoryId,
    prNumber: params.prNumber,
    source: 'github_native',
    state: 'queued',
    baseBranch: params.baseBranch,
    position: summary.position,
    lockedHeadSha: params.headSha.toLowerCase(),
    tempBranch: null,
    reason: null,
  }).catch(() => {});
  return summary;
}

export interface PlatformEnqueueDispatchInput {
  store: Store;
  reader: Pick<GitHub, 'pages' | 'path'>;
  repositoryId: string;
  pr: any;
  headSha: string;
  baseBranch: string;
  enqueuedBy: string;
  enqueuedSource: MergeQueueEnqueueSource;
  mergeRequestRef?: string | null;
  /** Non-null when a verified human maintainer explicitly asked to enqueue/merge this exact head. */
  explicitMaintainerApprover?: string | null;
}

export type PlatformEnqueueDispatchResult =
  | { ok: true; entry: MergeQueueEntryRow; alreadyQueued: boolean; queueRank: number }
  | { ok: false; code: string; detail: string };

/**
 * Enforces PR eligibility (open, non-draft, non-conflicting, Fork maintainer approval) and enqueues into
 * the LaunchPad PostgreSQL platform merge queue, then wakes the background worker immediately.
 */
export async function enqueuePlatformMergeQueue(
  input: PlatformEnqueueDispatchInput,
): Promise<PlatformEnqueueDispatchResult> {
  const pr = input.pr;
  const prNumber = Number(pr?.number);
  const headSha = input.headSha.toLowerCase();
  if (!pr || pr.state !== 'open' || pr.merged === true) {
    return { ok: false, code: 'pr_not_open', detail: `Pull request #${prNumber} is not open and cannot be enqueued.` };
  }
  if (pr.draft === true) {
    return { ok: false, code: 'pr_is_draft', detail: `Pull request #${prNumber} is still a draft and cannot enter the merge queue.` };
  }
  if (pr.mergeable === false) {
    return { ok: false, code: 'pr_has_conflicts', detail: `Pull request #${prNumber} has merge conflicts with ${input.baseBranch}; resolve conflicts before enqueueing.` };
  }
  const liveHead = typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
  if (liveHead && liveHead !== headSha) {
    return { ok: false, code: 'head_sha_mismatch', detail: `Pull request #${prNumber} head changed to ${liveHead.slice(0, 12)} (expected ${headSha.slice(0, 12)}).` };
  }
  const policy = await readPolicy(input.store, input.repositoryId);
  if (!policy?.enabled || !covers(projectCeiling(input.store, input.repositoryId, policy), 'merge')) {
    return {
      ok: false,
      code: 'capability_ceiling_insufficient',
      detail: `Project capability ceiling must cover 'merge' (and project must be enabled) before enqueueing pull request #${prNumber} into the LaunchPad merge queue.`,
    };
  }

  const isFork = isForkPullRequest(pr);
  let forkApprovedBy: string | null = null;
  if (isFork) {
    const forkCheck = await verifyForkPrMaintainerApproval(
      input.store,
      input.reader,
      input.repositoryId,
      prNumber,
      headSha,
      { explicitApprover: input.explicitMaintainerApprover ?? null },
    );
    if (!forkCheck.allowed) {
      return {
        ok: false,
        code: 'fork_pr_maintainer_approval_required',
        detail: forkCheck.reason || `Fork PR #${prNumber} requires a human maintainer's APPROVED review on ${headSha.slice(0, 12)} or explicit maintainer enqueue.`,
      };
    }
    forkApprovedBy = forkCheck.approvedBy;
  }

  const enqueued = await enqueuePlatformQueueEntry(input.store, {
    repositoryId: input.repositoryId,
    baseBranch: input.baseBranch,
    prNumber,
    prNodeId: typeof pr.node_id === 'string' ? pr.node_id : null,
    prTitle: typeof pr.title === 'string' ? pr.title.slice(0, 300) : null,
    prUrl: typeof pr.html_url === 'string' ? pr.html_url : null,
    isFork,
    forkApprovedBy,
    lockedHeadSha: headSha,
    enqueuedBy: input.enqueuedBy,
    enqueuedSource: input.enqueuedSource,
    mergeRequestRef: input.mergeRequestRef ?? null,
  });
  if (!enqueued.ok) {
    return enqueued;
  }

  input.store.audit(
    input.enqueuedBy,
    'merge_queue.enqueued',
    `${input.repositoryId}#${prNumber}@${headSha.slice(0, 12)}:${input.enqueuedSource}`,
    input.repositoryId,
  );

  // Immediately wake the platform queue worker if registered in this process.
  getPlatformMergeQueue(input.store)?.wake(input.repositoryId, input.baseBranch);

  return enqueued;
}
