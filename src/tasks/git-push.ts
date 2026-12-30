import { botBranchOwner, botPrState, ownedBotPr, recordBotPrHead, registerBotPr, removeBotBranchQaPass, saveBotBranch, saveBotBranchQaPass } from '../review/repo.js';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Store, Row } from '../storage/database.js';
import type { GitCache } from '../agent/git-cache.js';
import type { Workspace } from '../agent/workspace.js';
import { GitHub } from '../github/client.js';
import {
  HEX40,
  MAX_BLOB_SCAN_BYTES,
  MAX_TEXT_SCAN_BYTES,
  isDirtyPath,
  ZERO40,
  checkedGit,
  hasCommit,
  inspectBlobSizes,
  isAncestor,
  listTreeFiles,
  makeGitHttpEnv,
  parseRawDiffZ,
  resolveTaskBotBranch,
  resolveTaskOwnedBotBranch,
  runGit,
  scanBlobStreaming,
  validateBotBranchName,
  validateCloneUrl,
  type DiffRawEntry,
} from '../github/git-push.js';
import { Redactor, safePath, stop, TaskError } from '../agent/common.js';
import { registeredRedactor } from '../core/redaction.js';
import { randomId } from '../core/security.js';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../agent/command.js';
import { blobValue } from '../storage/payloads.js';
import { isWorkflowPath, workflowsPermissionMissingDetail } from '../github/workflow-changes.js';
import { evaluateDelivery, isTestFixturePath } from './acceptance.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { assertRequestPullRequest, genericTask, policyHashSatisfies, pullRequestRefusal, requestPolicyHash } from './pull-request.js';
import { pullRequestQaRequired, waitForPermission, waitsForPermission } from './grants.js';
import { resolveExpectedWorkspaceHead } from './delivery-context.js';
import { publicationFact } from './publication.js';
import { TaskRecords, type Verdict } from './service.js';
import { syncBotPullRequestState } from '../review/bot-pr-wake.js';
import { postCodeReviewCheckRun } from '../review/check-run.js';
import { reviewCheckGates } from './grants.js';
import { readRepository } from './repo/reads.js';
import { taskBasis } from '../dispatch/basis.js';
import { developmentReady } from '../review/queue.js';
import { developmentLabel } from '../rules/service.js';
import { actionsConfigurationError, actionsSourceIssue } from '../actions/safety.js';
import { recordActionsConfigurationError } from '../actions/storage.js';

const MAX_COMMITS_PER_PUSH = 500;

export interface PushGateQaReceipt {
  head_sha: string;
  tree_sha: string;
  policy_hash: string;
  verdict: Verdict;
  candidate_id: string;
}

export interface PushBranchParams {
  store: Store;
  task: Row;
  input: any;
  workspace: Workspace;
  redactor: Redactor;
  guard: () => Promise<void>;
  log: (value: any) => void;
  apiUrl?: string;
  gitCache?: GitCache;
  evaluate?: typeof evaluateDelivery;
  budgetRole: string;
  args: any;
  execution: string;
  previousQaPass?: PushGateQaReceipt | null;
  skipGates?: boolean;
}

export async function pushBranchFromWorkspace(params: PushBranchParams): Promise<Record<string, any>> {
  const { store, task, input, workspace, redactor, guard, log, apiUrl, gitCache, evaluate, args, previousQaPass, skipGates } = params;
  await guard();

  // 1. Validate arguments
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    return { error: 'invalid_arguments', detail: 'push_bot_branch expects an object argument.' };
  }
  const argObj = (args ?? {}) as Record<string, unknown>;
  const allowedKeys = new Set(['branch', 'head_ref', 'force_with_lease', 'expected_remote_sha', 'test_command', 'summary']);
  if (Object.keys(argObj).some(k => !allowedKeys.has(k))) {
    return { error: 'invalid_arguments', detail: 'push_bot_branch received unknown arguments.' };
  }
  const requestedBranch = argObj.branch === undefined ? undefined : String(argObj.branch);
  const headRef = argObj.head_ref === undefined ? undefined : String(argObj.head_ref).trim();
  const forceWithLease = argObj.force_with_lease === true;
  const expectedRemoteShaArg = argObj.expected_remote_sha === undefined ? undefined : String(argObj.expected_remote_sha).trim().toLowerCase();
  const agentTestCommand = typeof argObj.test_command === 'string' && argObj.test_command.trim() ? argObj.test_command.trim().slice(0, 500) : null;
  const pushSummary = typeof argObj.summary === 'string' && argObj.summary.trim() ? argObj.summary.trim().slice(0, 4000) : null;

  if (headRef !== undefined && (!headRef || headRef.length > 200 || headRef.startsWith('-') || /[\0\r\n\s]/.test(headRef))) {
    return { error: 'invalid_arguments', detail: 'head_ref must be a valid local Git ref or commit SHA.' };
  }
  if (expectedRemoteShaArg !== undefined && expectedRemoteShaArg !== '' && !HEX40.test(expectedRemoteShaArg)) {
    return { error: 'invalid_arguments', detail: 'expected_remote_sha must be a 40-hex commit SHA or "" (for a new branch).' };
  }

  // 2. Enforce task pull_request grant & capability ceiling
  if (genericTask(task)) {
    const refusal = await pullRequestRefusal(store, task);
    if (refusal) {
      // Granted but above the ceiling or a source's tier (#1540): the push waits for the permission like the PR it leads to.
      if (waitsForPermission(refusal.code)) await waitForPermission(store, task, 'pull_request', { cause: refusal.code, missing: refusal.missing, message: refusal.message });
      return {
        error: refusal.code,
        tool: 'push_bot_branch',
        missing: refusal.missing,
        detail: refusal.message,
      };
    }
  } else {
    await assertRequestPullRequest(store, task);
  }

  // 3. Inspect workspace commit & working tree cleanliness
  const inspect = await workspace.call(`push:inspect:${randomId()}`, {
    type: 'workspace_git_inspect',
    ...(headRef ? { ref: headRef } : {}),
  });
  if (inspect?.error) {
    return { error: 'workspace_git_inspect_failed', detail: String(inspect.detail || inspect.error) };
  }
  if (inspect.is_worktree === false) {
    return {
      error: 'git_history_unavailable',
      detail: 'This task checkout is a file-copy snapshot without upstream Git history, so real git push cannot run. Ensure the project computer checks out a Git worktree (GitCache mirror enabled) before retrying.',
    };
  }
  if (Array.isArray(inspect.unmerged_files) && inspect.unmerged_files.length) {
    return {
      error: 'unmerged_index',
      files: inspect.unmerged_files,
      detail: `Workspace has unresolved merge conflicts in index (${inspect.unmerged_files.slice(0, 10).join(', ')}). Resolve conflicts and commit before calling push_bot_branch.`,
    };
  }
  if (Array.isArray(inspect.tracked_dirty_files) && inspect.tracked_dirty_files.length) {
    return {
      error: 'uncommitted_tracked_changes',
      files: inspect.tracked_dirty_files,
      detail: `Workspace has uncommitted tracked/staged changes (${inspect.tracked_dirty_files.slice(0, 10).join(', ')}). Commit or discard them so the pushed Git commit matches your tested workspace.`,
    };
  }
  const headSha = String(inspect.head_sha || '').toLowerCase();
  const treeSha = String(inspect.tree_sha || '').toLowerCase();
  if (!HEX40.test(headSha) || !HEX40.test(treeSha)) {
    return { error: 'workspace_git_inspect_failed', detail: 'Workspace did not report valid commit/tree SHAs.' };
  }

  const repoId = String(task.repository_id);
  const repo = (await readRepository(store, repoId))!;
  const github = new GitHub(store, repo, redactor, guard, apiUrl);
  github.purpose = 'git_push';

  const stageBase = gitCache?.root || tmpdir();
  const stageDir = join(stageBase, `push-stage-${randomId()}.git`);
  const packFile = join(stageBase, `push-pack-${randomId()}.pack`);
  let stageCreated = false;

  try {
    // 4. Connect read-only GitHub client to inspect remote refs, base branch, and installation permissions
    await github.connect(false, undefined, { contents: 'read', issues: 'read', pull_requests: 'read' });
    const cloneUrl = validateCloneUrl(github.cloneUrl);
    if (!cloneUrl) {
      return {
        error: 'git_push_unavailable',
        detail: 'Repository clone_url is unavailable for direct git push.',
      };
    }

    // Verify live development basis / Actions configuration before running expensive scans or pushing.
    const checkLiveDevelopmentBasis = async () => {
      const basis = await taskBasis(store, String(task.id));
      if (basis?.kind === 'label' && input?.target?.type === 'issue' && Number.isSafeInteger(Number(input.target.number))) {
        const issueNumber = Number(input.target.number);
        const currentIssue = await github.object('review.issue', issueNumber);
        if (!developmentReady(currentIssue, await developmentLabel(store, repoId))) {
          stop('development_not_approved', 'waiting_permission', `Issue #${issueNumber} 不再满足开发条件：开发标签已被移除。`);
        }
      }
      const actionsIssue = await actionsSourceIssue(store, task as { repository_id: string; kind: string; object_number: number; input?: string });
      if (actionsIssue !== null) {
        const configuration = actionsConfigurationError(github);
        if (configuration) {
          await recordActionsConfigurationError(store, repoId, configuration);
          stop(configuration, 'waiting_configuration');
        }
      }
    };
    await checkLiveDevelopmentBasis();

    const policy = await readPolicy(store, repoId);
    const policyBase = typeof policy?.base_branch === 'string' && policy.base_branch.trim() ? policy.base_branch.trim() : null;
    const initialBaseBranch = String(input?.base_branch || github.defaultBranch).trim() || github.defaultBranch;
    const targetIssueNum = input?.target?.type === 'issue' && Number.isSafeInteger(Number(input.target.number)) && Number(input.target.number) > 0
      ? Number(input.target.number)
      : null;
    const issueLinkHint = targetIssueNum
      ? `include "Closes #${targetIssueNum}" (or "Fixes #${targetIssueNum}") in body when resolving Issue #${targetIssueNum}, or "Refs #${targetIssueNum}" for partial work; the control plane does not auto-append it; `
      : 'include "Closes #<N>" / "Fixes #<N>" in body for every resolved Issue named in the contract or request (one per Issue when resolving multiple related Issues), or "Refs #<N>" for partial work, and preserve all Issue links on PATCH /pulls/{n}; the control plane does not auto-append closing keywords; ';
    const resolvedBranch = await resolveTaskBotBranch(store, task, input, requestedBranch, github.defaultBranch, initialBaseBranch, policyBase);
    if (!resolvedBranch.ok) {
      return { error: resolvedBranch.error, detail: resolvedBranch.detail };
    }
    const { branch, existingPr } = resolvedBranch;
    let { ownerTaskId, baseBranch } = resolvedBranch;

    let candidatePrNumber = existingPr ? Number(existingPr.number) : (Number.isSafeInteger(Number(input?.bot_pr?.number)) ? Number(input.bot_pr.number) : null);
    let [remoteBranchRef, remoteBaseRef, liveExistingPr] = await Promise.all([
      github.ref(branch),
      github.ref(baseBranch),
      candidatePrNumber
        ? github.request('GET', github.path('/pulls/' + candidatePrNumber), undefined, true).catch(() => null)
        : Promise.resolve(null),
    ]);
    const remoteHeadSha = HEX40.test(String(remoteBranchRef?.object?.sha || '')) ? String(remoteBranchRef.object.sha).toLowerCase() : null;
    let discoveredLiveBotPr = false;
    if (remoteHeadSha && !candidatePrNumber) {
      const repoOwner = String(repo.full_name || '').split('/')[0] || '';
      if (!repoOwner) {
        return {
          error: 'branch_ownership_unverifiable',
          branch,
          detail: `Cannot verify open pull requests on existing remote branch "${branch}": repository owner is unavailable; refusing to push fail-closed.`,
        };
      }
      let listedPrs: unknown;
      try {
        listedPrs = await github.request(
          'GET',
          github.path('/pulls?state=open&head=' + encodeURIComponent(`${repoOwner}:${branch}`)),
          undefined,
          true,
        );
      } catch (error) {
        if (error instanceof TaskError && ['github_rate_limited', 'task_claim_revoked', 'maintenance_paused', 'preempted_by_priority'].includes(error.code)) {
          throw error;
        }
        const reason = error instanceof TaskError
          ? `${error.code}${error.detail ? ': ' + error.detail : ''}`
          : (error instanceof Error ? error.message : String(error));
        return {
          error: 'branch_ownership_unverifiable',
          branch,
          detail: `Unable to verify open pull requests on existing remote branch "${branch}" (${redactor.text(reason).slice(0, 400)}); refusing to push fail-closed.`,
        };
      }
      if (!Array.isArray(listedPrs)) {
        return {
          error: 'branch_ownership_unverifiable',
          branch,
          detail: `Unable to verify open pull requests on existing remote branch "${branch}" (unexpected non-list response); refusing to push fail-closed.`,
        };
      }
      const matchingOpenPr = listedPrs.find(
        (p: any) =>
          p &&
          String(p.state || '').toLowerCase() === 'open' &&
          String(p.head?.ref || '') === branch &&
          (p.head?.repo?.id == null || String(p.head.repo.id) === repoId),
      );
      if (matchingOpenPr && Number.isSafeInteger(Number(matchingOpenPr.number)) && Number(matchingOpenPr.number) > 0) {
        const prNum = Number(matchingOpenPr.number);
        const ownedRow = await ownedBotPr(store, repoId, prNum);
        const authoredByBot = Boolean(
          ownedRow ||
          (github.actorId && matchingOpenPr.user?.id != null && String(matchingOpenPr.user.id) === String(github.actorId)),
        );
        if (!authoredByBot) {
          return {
            error: 'branch_not_owned',
            detail: `Refusing to push to branch "${branch}": open pull request #${prNum} on this branch is authored by another account.`,
          };
        }
        const explicitlyTargeted = resolveTaskOwnedBotBranch(input, github.defaultBranch, policyBase) === branch;
        if (!explicitlyTargeted) {
          return {
            error: 'branch_not_owned',
            detail: `Branch "${branch}" already has open pull request #${prNum} not attached to this task.`,
          };
        }
        candidatePrNumber = prNum;
        liveExistingPr = matchingOpenPr;
        discoveredLiveBotPr = true;
        const existingBranchOwner = await botBranchOwner(store, repoId, branch);
        if (ownedRow?.source_task_id) ownerTaskId = String(ownedRow.source_task_id);
        else if (existingBranchOwner) ownerTaskId = String(existingBranchOwner);
        if (!ownedRow && matchingOpenPr.id != null && github.actorId && String(matchingOpenPr.user?.id) === String(github.actorId) && String(matchingOpenPr.head?.repo?.id ?? repoId) === repoId) {
          await registerBotPr(store, {
            repository_id: repoId,
            number: prNum,
            pr_id: String(matchingOpenPr.id),
            author_id: String(github.actorId),
            head_repository_id: repoId,
            branch,
            sha: String(matchingOpenPr.head?.sha || remoteHeadSha),
            source_task_id: existingBranchOwner ?? '',
          });
        }
      }
    }
    if (liveExistingPr && String(liveExistingPr.state || '').toLowerCase() === 'open' && typeof liveExistingPr.base?.ref === 'string' && liveExistingPr.base.ref.trim()) {
      const livePrBase = liveExistingPr.base.ref.trim();
      const liveBaseError = validateBotBranchName(branch, github.defaultBranch, livePrBase);
      if (liveBaseError) {
        return { error: 'branch_not_owned', detail: liveBaseError };
      }
      if (livePrBase !== baseBranch) {
        baseBranch = livePrBase;
        remoteBaseRef = await github.ref(baseBranch);
      }
    }
    const remoteBaseSha = HEX40.test(String(remoteBaseRef?.object?.sha || '')) ? String(remoteBaseRef.object.sha).toLowerCase() : null;

    if (expectedRemoteShaArg !== undefined) {
      if (expectedRemoteShaArg === '' && remoteHeadSha !== null) {
        return {
          error: 'branch_head_changed',
          branch,
          expected_remote_sha: '',
          actual_remote_sha: remoteHeadSha,
          detail: `Expected branch "${branch}" not to exist, but remote head is ${remoteHeadSha}.`,
        };
      }
      if (expectedRemoteShaArg !== '' && remoteHeadSha !== expectedRemoteShaArg) {
        return {
          error: 'branch_head_changed',
          branch,
          expected_remote_sha: expectedRemoteShaArg,
          actual_remote_sha: remoteHeadSha,
          detail: `Remote head of "${branch}" is ${remoteHeadSha ?? 'missing'}, expected ${expectedRemoteShaArg}.`,
        };
      }
    }

    let existingPrNumber = candidatePrNumber;
    let closedPrNumber: number | null = null;
    if (candidatePrNumber && liveExistingPr && Number(liveExistingPr.number) === candidatePrNumber) {
      if (await ownedBotPr(store, repoId, candidatePrNumber)) {
        await syncBotPullRequestState(store, repoId, liveExistingPr);
      }
      if (String(liveExistingPr.state || '').toLowerCase() !== 'open') {
        existingPrNumber = null;
        closedPrNumber = candidatePrNumber;
      }
    } else if (candidatePrNumber) {
      const localState = await botPrState(store, repoId, candidatePrNumber);
      if (localState && String(localState.state || '').toLowerCase() === 'closed') {
        existingPrNumber = null;
        closedPrNumber = candidatePrNumber;
      }
    }
    const existingPrUrl = !existingPrNumber
      ? null
      : (typeof liveExistingPr?.html_url === 'string' && liveExistingPr.html_url
          ? liveExistingPr.html_url
          : ((await botPrState(store, repoId, existingPrNumber))?.html_url ?? (typeof input?.bot_pr?.html_url === 'string' ? input.bot_pr.html_url : null)));

    const expectedHead = resolveExpectedWorkspaceHead(task, input);
    const activeConflictBaseSha = HEX40.test(String(input?.conflict_base_sha || ''))
      ? String(input.conflict_base_sha).toLowerCase()
      : (input?.bot_pr && (input.bot_pr.mergeable === false || String(input.bot_pr.mergeable_state || '').toLowerCase() === 'dirty') && HEX40.test(String(input?.base_ref_sha || input.bot_pr.base?.sha || ''))
        ? String(input.base_ref_sha || input.bot_pr.base?.sha).toLowerCase()
        : null);
    const validAncestors = [...new Set([
      expectedHead,
      remoteBaseSha,
      HEX40.test(String(input?.base_ref_sha || '')) ? String(input.base_ref_sha).toLowerCase() : null,
      HEX40.test(String(input?.bot_pr?.base?.sha || '')) ? String(input.bot_pr.base.sha).toLowerCase() : null,
      activeConflictBaseSha,
    ].filter((s): s is string => !!s && HEX40.test(s)))];

    if (remoteHeadSha && remoteHeadSha === headSha) {
      // Prove baseline ancestry & conflict integration against the control-plane mirror even on already_up_to_date
      // (for example when a resumed/retried execution re-calls push_bot_branch on a commit pushed by an earlier run).
      let upToDateAncestryVerified = false;
      let upToDateFiles: Array<{ path: string; mode: string; sha: string; size: number }> | null = null;
      if (gitCache) {
        const upToDateCommits = [...new Set([headSha, ...validAncestors])];
        const mirror = await gitCache.open(repoId, {
          url: cloneUrl.href,
          token: github.token,
          commits: upToDateCommits,
          refs: [
            `refs/heads/${baseBranch}`,
            `refs/heads/${branch}`,
            ...(existingPrNumber ? [`refs/pull/${existingPrNumber}/head`] : []),
          ],
        }).catch(() => null);
        if (mirror?.has(headSha)) {
          const mirrorDir = gitCache.path(repoId);
          const mirrorTreeSha = (await runGit(['rev-parse', '--verify', '--quiet', headSha + '^{tree}'], { cwd: mirrorDir })).stdout.toString('utf8').trim().toLowerCase();
          if (mirrorTreeSha === treeSha) {
            const presentAncestors: string[] = [];
            for (const candidateAnc of validAncestors) {
              if (await hasCommit(mirrorDir, candidateAnc)) presentAncestors.push(candidateAnc);
            }
            if (validAncestors.length) {
              const baselineLabel = (expectedHead || remoteBaseSha || validAncestors[0] || '').slice(0, 12) || 'unknown';
              if (!presentAncestors.length) {
                return {
                  error: 'baseline_ancestry_unverifiable',
                  expected_head_sha: expectedHead ?? remoteBaseSha ?? validAncestors[0] ?? null,
                  workspace_head_sha: headSha,
                  base_branch: baseBranch,
                  base_sha: remoteBaseSha,
                  detail: `Remote branch "${branch}" is already at ${headSha.slice(0, 12)}, but no baseline commit (${baselineLabel} on "${baseBranch}") could be resolved in the control-plane mirror to prove ancestry.`,
                };
              }
              let rootedOnBaseline = false;
              for (const anc of presentAncestors) {
                if (await isAncestor(mirrorDir, anc, headSha)) {
                  rootedOnBaseline = true;
                  break;
                }
              }
              if (!rootedOnBaseline) {
                return {
                  error: 'workspace_head_drifted',
                  expected_head_sha: expectedHead ?? remoteBaseSha ?? presentAncestors[0] ?? null,
                  workspace_head_sha: headSha,
                  base_branch: baseBranch,
                  detail: `Commit ${headSha.slice(0, 12)} on "${branch}" does not descend from the task baseline (${baselineLabel} on "${baseBranch}"). Restore the task baseline or rebase onto "${baseBranch}" before pushing.`,
                };
              }
              upToDateAncestryVerified = true;
            }
            if (activeConflictBaseSha && existingPrNumber) {
              const hasConflictBase = await hasCommit(mirrorDir, activeConflictBaseSha);
              if (!hasConflictBase || !await isAncestor(mirrorDir, activeConflictBaseSha, headSha)) {
                return {
                  error: 'conflict_not_integrated',
                  conflict_base_sha: activeConflictBaseSha,
                  base_branch: baseBranch,
                  head_sha: headSha,
                  detail: `Bot PR #${existingPrNumber} has a merge conflict against "${baseBranch}" (${activeConflictBaseSha.slice(0, 12)}), which is not an ancestor of ${headSha.slice(0, 12)}. Merge or rebase onto ${activeConflictBaseSha} first, resolve conflicts, verify tests, and retry push_bot_branch.`,
                };
              }
            }
            upToDateFiles = await listTreeFiles(mirrorDir, headSha).catch(() => null);
          }
        }
      }
      if (validAncestors.length && !upToDateAncestryVerified) {
        const baselineLabel = (expectedHead || remoteBaseSha || validAncestors[0] || '').slice(0, 12) || 'unknown';
        return {
          error: 'baseline_ancestry_unverifiable',
          expected_head_sha: expectedHead ?? remoteBaseSha ?? validAncestors[0] ?? null,
          workspace_head_sha: headSha,
          base_branch: baseBranch,
          base_sha: remoteBaseSha,
          detail: `Remote branch "${branch}" is already at ${headSha.slice(0, 12)}, but baseline ancestry against ${baselineLabel} on "${baseBranch}" could not be verified in the control-plane mirror.`,
        };
      }
      return {
        ok: true,
        already_up_to_date: true,
        branch,
        remote_sha: headSha,
        head_sha: headSha,
        tree_sha: treeSha,
        base_branch: baseBranch,
        base_sha: remoteBaseSha,
        commits_pushed: 0,
        forced: false,
        commit_ancestry_verified: upToDateAncestryVerified,
        workflow_files: [],
        existing_pr_number: existingPrNumber,
        existing_pr_url: existingPrUrl,
        ...(closedPrNumber ? { closed_pr_number: closedPrNumber } : {}),
        ...(upToDateFiles ? { _pushed_files: upToDateFiles } : {}),
        next_step: existingPrNumber
          ? `Remote branch "${branch}" is already at ${headSha}. If PR #${existingPrNumber} needs updated title/body or a reply, use github_write (preserving any existing Closes/Fixes/Refs Issue-linking line on PATCH /pulls/${existingPrNumber}), then call submit_report.`
          : `Remote branch "${branch}" is already at ${headSha}${closedPrNumber ? ` (previous PR #${closedPrNumber} is closed)` : ''}. Open a PR with github_write POST /pulls { head: "${branch}", base: "${baseBranch}", title, body } (${issueLinkHint}cite only confirmed remote SHA ${headSha}), then call submit_report.`,
      };
    }

    if (!remoteHeadSha && remoteBaseSha && headSha === remoteBaseSha) {
      return {
        error: 'no_commits_to_push',
        branch,
        head_sha: headSha,
        base_branch: baseBranch,
        base_sha: remoteBaseSha,
        detail: `Local HEAD (${headSha.slice(0, 12)}) equals base branch "${baseBranch}". Create at least one commit before calling push_bot_branch.`,
      };
    }

    // 5. Refresh control-plane mirror so thin pack transfer only moves newly created objects
    const mirrorCommits = [...new Set([remoteBaseSha, remoteHeadSha, expectedHead, activeConflictBaseSha].filter((s): s is string => !!s && HEX40.test(s)))];
    if (gitCache && mirrorCommits.length) {
      await gitCache.open(repoId, {
        url: cloneUrl.href,
        token: github.token,
        commits: mirrorCommits,
        refs: [
          `refs/heads/${baseBranch}`,
          ...(remoteHeadSha ? [`refs/heads/${branch}`] : []),
          ...(existingPrNumber ? [`refs/pull/${existingPrNumber}/head`] : []),
        ],
      }).catch(() => null);
    }

    const mirrorObjects = gitCache ? await gitCache.mirrorObjectsDir(repoId) : null;
    const haveCommits = gitCache ? await gitCache.haveCommits(repoId, 500) : [];

    // 6. Stream thin git pack from container workspace into control-plane temp pack file
    await mkdir(stageBase, { recursive: true, mode: 0o700 });
    const packId = randomId();
    const packOut = await open(packFile, 'w', 0o600);
    try {
      let offset = 0;
      for (;;) {
        const chunk = await workspace.deliver({
          type: 'workspace_git_export_pack',
          sha: headSha,
          pack_id: packId,
          offset,
          limit: RUNNER_TRANSFER_CHUNK_BYTES,
          ...(offset === 0 && haveCommits.length ? { have_commits: haveCommits } : {}),
        });
        if (chunk?.error) {
          return { error: 'git_pack_export_failed', detail: String(chunk.detail || chunk.error) };
        }
        const buf = Buffer.from(String(chunk.base64 || ''), 'base64');
        if (buf.length) {
          await packOut.write(buf);
          offset += buf.length;
        }
        if (chunk.done || buf.length === 0) break;
      }
    } finally {
      await packOut.close();
    }

    // 7. Unpack into isolated bare staging repo (with read-only mirror alternates) and verify object integrity
    await checkedGit(['init', '--bare', '--quiet', stageDir], stageBase);
    stageCreated = true;
    if (mirrorObjects) {
      await mkdir(join(stageDir, 'objects', 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(stageDir, 'objects', 'info', 'alternates'), mirrorObjects + '\n', { mode: 0o600 });
    }
    const packRead = await open(packFile, 'r');
    let indexed;
    try {
      indexed = await runGit(['index-pack', '--stdin', '--fix-thin', '--strict'], { cwd: stageDir, inputFd: packRead.fd });
    } finally {
      await packRead.close();
    }
    if (indexed.code !== 0) {
      return {
        error: 'git_pack_invalid',
        detail: `Control plane rejected Git pack from workspace: ${redactor.text(indexed.stderr.trim() || 'exit ' + indexed.code).slice(0, 1000)}`,
      };
    }

    if (!await hasCommit(stageDir, headSha)) {
      return { error: 'git_pack_invalid', detail: `Exported pack does not contain commit ${headSha}.` };
    }
    const stagedTreeSha = (await checkedGit(['rev-parse', '--verify', '--quiet', headSha + '^{tree}'], stageDir)).toString('utf8').trim().toLowerCase();
    if (stagedTreeSha !== treeSha) {
      return { error: 'git_pack_invalid', detail: `Staged commit tree mismatch: expected ${treeSha}, actual ${stagedTreeSha}.` };
    }

    // 8. Check fast-forward, force_with_lease, baseline ancestry (HEAD drift), and conflict base integration
    let forced = false;
    if (remoteHeadSha) {
      const ff = await isAncestor(stageDir, remoteHeadSha, headSha);
      if (!ff) {
        if (!forceWithLease) {
          return {
            error: 'non_fast_forward',
            branch,
            remote_sha: remoteHeadSha,
            head_sha: headSha,
            detail: `Commit ${headSha.slice(0, 12)} is not a fast-forward descendant of remote branch "${branch}" (${remoteHeadSha.slice(0, 12)}). Pass force_with_lease: true only if you intentionally rebased this bot branch, or integrate the remote commits first.`,
          };
        }
        forced = true;
      }
    }

    const presentAncestors: string[] = [];
    for (const candidateAnc of validAncestors) {
      if (await hasCommit(stageDir, candidateAnc)) presentAncestors.push(candidateAnc);
    }
    let commitAncestryVerified = false;
    if (validAncestors.length) {
      const baselineLabel = (expectedHead || remoteBaseSha || validAncestors[0] || '').slice(0, 12) || 'unknown';
      if (!presentAncestors.length) {
        return {
          error: 'baseline_ancestry_unverifiable',
          expected_head_sha: expectedHead ?? remoteBaseSha ?? validAncestors[0] ?? null,
          workspace_head_sha: headSha,
          base_branch: baseBranch,
          base_sha: remoteBaseSha,
          detail: `Could not resolve any baseline commit (${baselineLabel} on "${baseBranch}") in the staging repository, so baseline ancestry for ${headSha.slice(0, 12)} cannot be verified (unrelated/orphan history or missing baseline commit). Refuse push fail-closed; restore or rebase onto "${baseBranch}" and retry.`,
        };
      }
      let rootedOnBaseline = false;
      for (const anc of presentAncestors) {
        if (await isAncestor(stageDir, anc, headSha)) {
          rootedOnBaseline = true;
          break;
        }
      }
      if (!rootedOnBaseline) {
        return {
          error: 'workspace_head_drifted',
          expected_head_sha: expectedHead ?? remoteBaseSha ?? presentAncestors[0] ?? null,
          workspace_head_sha: headSha,
          base_branch: baseBranch,
          detail: `Commit ${headSha.slice(0, 12)} does not descend from the task baseline (${baselineLabel} on "${baseBranch}"). Restore the task baseline or rebase onto "${baseBranch}" before pushing.`,
        };
      }
      commitAncestryVerified = true;
    }

    if (activeConflictBaseSha && existingPrNumber) {
      const hasConflictBase = await hasCommit(stageDir, activeConflictBaseSha);
      if (!hasConflictBase || !await isAncestor(stageDir, activeConflictBaseSha, headSha)) {
        return {
          error: 'conflict_not_integrated',
          conflict_base_sha: activeConflictBaseSha,
          base_branch: baseBranch,
          head_sha: headSha,
          detail: `Bot PR #${existingPrNumber} has a merge conflict against "${baseBranch}" (${activeConflictBaseSha.slice(0, 12)}), which is not an ancestor of ${headSha.slice(0, 12)}. Merge or rebase onto ${activeConflictBaseSha} first, resolve conflicts, verify tests, and retry push_bot_branch.`,
        };
      }
    }

    // 9. Enumerate all commits in the push range and scan every touched path + introduced blob on the control plane
    const notCommits: string[] = [];
    for (const stopSha of [...new Set([remoteHeadSha, remoteBaseSha, expectedHead].filter((s): s is string => !!s && HEX40.test(s)))]) {
      if (await hasCommit(stageDir, stopSha)) notCommits.push(stopSha);
    }
    const revArgs = ['rev-list', '--topo-order', headSha, ...(notCommits.length ? ['--not', ...notCommits] : [])];
    const commitsToPush = (await checkedGit(revArgs, stageDir)).toString('utf8').split('\n').map(s => s.trim()).filter(s => HEX40.test(s));
    if (commitsToPush.length > MAX_COMMITS_PER_PUSH) {
      return {
        error: 'too_many_commits',
        count: commitsToPush.length,
        limit: MAX_COMMITS_PER_PUSH,
        detail: `Push range contains ${commitsToPush.length} commits (limit ${MAX_COMMITS_PER_PUSH}). Squash or check your branch base before pushing.`,
      };
    }

    const workflowSet = new Set<string>();
    const dirtySet = new Set<string>();
    const unsafePaths: string[] = [];
    const blobPaths = new Map<string, Set<string>>();

    const recordDiffEntries = (entries: DiffRawEntry[], collectBlobs: boolean) => {
      for (const entry of entries) {
        const pathsToCheck = [entry.path, ...(entry.oldPath ? [entry.oldPath] : [])];
        for (const p of pathsToCheck) {
          try {
            safePath(p);
          } catch {
            unsafePaths.push(p);
            continue;
          }
          if (isWorkflowPath(p)) workflowSet.add(p);
          if (entry.status !== 'D' && p === entry.path && isDirtyPath(p)) dirtySet.add(p);
        }
        if (collectBlobs && entry.status !== 'D' && entry.newSha && entry.newSha !== ZERO40 && entry.newMode !== '160000' && HEX40.test(entry.newSha)) {
          let set = blobPaths.get(entry.newSha);
          if (!set) blobPaths.set(entry.newSha, set = new Set());
          set.add(entry.path);
        }
      }
    };

    for (const cSha of commitsToPush) {
      const diffBuf = await checkedGit(['diff-tree', '-r', '--root', '--no-commit-id', '--raw', '--no-abbrev', '-z', '-m', '--first-parent', cSha], stageDir);
      recordDiffEntries(parseRawDiffZ(diffBuf), true);
    }

    const finalChangedBlobs = new Map<string, Set<string>>();
    const netBase = remoteBaseSha && await hasCommit(stageDir, remoteBaseSha)
      ? remoteBaseSha
      : (remoteHeadSha && await hasCommit(stageDir, remoteHeadSha) ? remoteHeadSha : null);
    if (netBase) {
      const mbRun = await runGit(['merge-base', netBase, headSha], { cwd: stageDir });
      const compareFrom = mbRun.code === 0 && HEX40.test(mbRun.stdout.toString('utf8').trim())
        ? mbRun.stdout.toString('utf8').trim()
        : netBase;
      const netBuf = await checkedGit(['diff', '--raw', '--no-abbrev', '-r', '-z', compareFrom, headSha], stageDir);
      const netEntries = parseRawDiffZ(netBuf);
      recordDiffEntries(netEntries, true);
      for (const entry of netEntries) {
        if (entry.status !== 'D' && entry.newSha && entry.newSha !== ZERO40 && entry.newMode !== '160000' && HEX40.test(entry.newSha)) {
          let set = finalChangedBlobs.get(entry.newSha);
          if (!set) finalChangedBlobs.set(entry.newSha, set = new Set());
          set.add(entry.path);
        }
      }
    } else {
      for (const [blob, paths] of blobPaths) finalChangedBlobs.set(blob, paths);
    }

    const fullRedactor = registeredRedactor(store);
    for (const secret of redactor.values) fullRedactor.add(secret);
    const scanNeedles = [...fullRedactor.values]
      .filter(value => typeof value === 'string' && value.trim().length >= 8)
      .map(value => Buffer.from(value));

    const issues: string[] = [];
    for (const p of unsafePaths.slice(0, 20)) issues.push(`Unsafe repository path in commit: ${p}`);
    for (const p of [...dirtySet].sort().slice(0, 20)) issues.push(`Forbidden or dirty file in commit history: ${p} (remove .env, private keys, .DS_Store, or node_modules).`);

    const blobSizes = await inspectBlobSizes(stageDir, [...blobPaths.keys()]);
    for (const [bSha, paths] of blobPaths) {
      const pathList = [...paths].sort();
      const size = blobSizes.get(bSha.toLowerCase());
      if (size === undefined) {
        issues.push(`Unable to verify blob size for ${pathList.join(', ')} (${bSha.slice(0, 12)}).`);
        continue;
      }
      if (size > MAX_BLOB_SCAN_BYTES) {
        issues.push(`Blob in ${pathList.join(', ')} (${bSha.slice(0, 12)}) exceeds the ${Math.round(MAX_BLOB_SCAN_BYTES / (1024 * 1024))} MiB single-file push limit (${size} bytes).`);
        continue;
      }
      const nonTest = pathList.filter(p => !isTestFixturePath(p));
      const scanned = await scanBlobStreaming(stageDir, bSha, size, {
        needles: scanNeedles,
        maxTextBytes: MAX_TEXT_SCAN_BYTES,
        checkPrivateKey: nonTest.length > 0,
        checkConflictMarkers: finalChangedBlobs.has(bSha),
      });
      if (scanned.secretHit) {
        issues.push(`Registered secret/credential leaked in ${pathList.join(', ')} (blob ${bSha.slice(0, 12)}).`);
        continue;
      }
      if (scanned.privateKeyHit) {
        issues.push(`Private key block found in ${nonTest.join(', ')}.`);
      }
      if (scanned.conflictMarkerHit) {
        issues.push(`Unresolved Git merge conflict markers found in ${pathList.join(', ')}.`);
      }
    }

    if (issues.length) {
      return {
        error: 'push_preflight_failed',
        issues: [...new Set(issues)],
        detail: `Control-plane security/hygiene scan refused the push (${issues.length} issue(s)). Fix the commits (remove leaked secrets/dirty files from history if needed) and retry push_bot_branch.`,
      };
    }

    const workflowFiles = [...workflowSet].sort();

    // 10. Check `.github/workflows/` installation authorization BEFORE running expensive gates or pushing
    if (workflowFiles.length) {
      const installationPermissions = github.installationPermissions;
      const tokenPermissions = github.permissions && typeof github.permissions === 'object' ? github.permissions : {};
      const hasTokenScope = Object.keys(tokenPermissions).length > 0;
      if (installationPermissions != null && installationPermissions.workflows !== 'write') {
        stop('github_workflows_permission_missing', 'waiting_permission', workflowsPermissionMissingDetail(workflowFiles, true));
      }
      if (!github.isAppInstallation && hasTokenScope && tokenPermissions.workflows !== 'write') {
        stop('github_workflows_permission_missing', 'waiting_permission', workflowsPermissionMissingDetail(workflowFiles, true));
      }
    }

    // 11. Run independent QA gate before pushing (unless disabled or already verified for this exact commit/tree/gate)
    const policyHash = await requestPolicyHash(store, task);
    const qaRequired = await pullRequestQaRequired(store, repoId);
    const validation: any = { command: agentTestCommand, source: 'agent', skipped: true };
    let qaVerdict: Verdict | null = null;
    let qaCandidateId: string | null = null;
    let effectiveQaPolicyHash = policyHash;

    const headFiles = await listTreeFiles(stageDir, headSha);

    if (!skipGates) {
      const reuseQa = Boolean(
        previousQaPass &&
        previousQaPass.head_sha === headSha &&
        previousQaPass.tree_sha === treeSha &&
        await policyHashSatisfies(store, task, previousQaPass.policy_hash) &&
        ['pass', 'pass_with_issues'].includes(previousQaPass.verdict.outcome),
      );
      if (reuseQa) {
        qaVerdict = previousQaPass!.verdict;
        qaCandidateId = previousQaPass!.candidate_id;
        effectiveQaPolicyHash = previousQaPass!.policy_hash;
      } else {
        const records = new TaskRecords(store);
        const snapshotFiles = blobValue(store, input?.snapshot_files) ?? [];
        const codeArtifactContent = {
          files: headFiles,
          snapshot_files: snapshotFiles,
          source_tree: input?.source_tree ?? input?.snapshot_tree ?? null,
          local_sha: headSha,
          head_sha: headSha,
          tree_sha: treeSha,
          branch,
          base_branch: baseBranch,
          base_sha: remoteBaseSha ?? task.head_sha,
          expected_head_sha: expectedHead,
          commit_ancestry_verified: commitAncestryVerified,
          ...(forced ? { rebase: true } : {}),
          ...(activeConflictBaseSha ? { conflict_resolved: true } : {}),
          ...(pushSummary ? { summary: pushSummary } : {}),
          ...(agentTestCommand ? { test_command: agentTestCommand } : {}),
          validation,
          no_changes: false,
        };
        const submitted = await records.submit(
          String(task.id),
          [
            {
              kind: 'code',
              reference: `task:${task.id}:push:${headSha.slice(0, 12)}`,
              version: treeSha,
              content: codeArtifactContent,
            },
          ],
          [],
          { summary: pushSummary || inspect.subject || `Push ${commitsToPush.length} commit(s) to ${branch}`, branch, head_sha: headSha },
          task.claim_token,
        );
        qaCandidateId = submitted.id;

        if (qaRequired) {
          const verdict = await (evaluate ?? evaluateDelivery)(store, task, workspace, redactor, guard);
          if (!['pass', 'pass_with_issues'].includes(verdict.outcome)) {
            await removeBotBranchQaPass(store, repoId, branch, headSha).catch(() => {});
            return {
              error: 'qa_rejected',
              outcome: verdict.outcome,
              issues: verdict.gaps,
              reason: verdict.reason,
              qa_verdict: verdict,
              qa_candidate_id: qaCandidateId,
              detail: `Independent QA did not pass commit ${headSha.slice(0, 12)} (${verdict.outcome}): ${verdict.gaps.join('; ') || verdict.reason}. Fix the issues, commit your changes, and call push_bot_branch again.`,
            };
          }
          qaVerdict = verdict;
        } else {
          const verdict: Verdict = {
            outcome: 'pass',
            reason: `项目已关闭 PR 前的独立 QA 门槛；提交 ${headSha.slice(0, 12)} 已通过受控安全扫描。`,
            gaps: [],
            residuals: [],
            core_complete: true,
            required_evidence_complete: true,
            acceptable_risk: true,
          };
          await records.history(String(task.id), 'acceptance_evaluated', {
            evaluation_id: 'push-gate:' + submitted.id,
            candidate_id: submitted.id,
            elapsed_ms: 0,
            verdict,
            method: 'pull_request_qa_gate_off',
          });
          qaVerdict = verdict;
        }
      }
    }

    // 12. Final live re-check before real `git push`
    await guard();
    if (!skipGates && !await policyHashSatisfies(store, task, effectiveQaPolicyHash)) {
      stop('acceptance_context_changed', 'retry_wait', '独立 QA 门禁已开启，候选将重新验收。');
    }
    if (genericTask(task)) {
      const refusal = await pullRequestRefusal(store, task);
      if (refusal) {
        if (waitsForPermission(refusal.code)) await waitForPermission(store, task, 'pull_request', { cause: refusal.code, missing: refusal.missing, message: refusal.message });
        return { error: refusal.code, tool: 'push_bot_branch', missing: refusal.missing, detail: refusal.message };
      }
    } else {
      await assertRequestPullRequest(store, task);
    }
    await checkLiveDevelopmentBasis();

    // Register bot branch ownership before pushing so concurrent checks & github_write recognize it.
    await saveBotBranch(store, repoId, branch, ownerTaskId, !existingPr && !discoveredLiveBotPr);

    await publicationFact(store, task, 'branch_update_requested', {
      operation_key: `git-push:${branch}:${headSha}`,
      branch,
      target_sha: headSha,
      expected_sha: remoteHeadSha,
      forced,
      workflow_files: workflowFiles,
    });

    // 13. Mint short-lived least-privilege token and run real `git push` from control plane
    const pushPerms: Record<string, string> = {
      contents: 'write',
      ...(workflowFiles.length ? { workflows: 'write' } : {}),
    };

    const runPushWithToken = async (token: string, granted: Record<string, string>) => {
      if (workflowFiles.length && granted && Object.keys(granted).length > 0 && granted.workflows !== 'write') {
        stop('github_workflows_permission_missing', 'waiting_permission', workflowsPermissionMissingDetail(workflowFiles, true));
      }
      const leaseSpec = `--force-with-lease=refs/heads/${branch}:${remoteHeadSha ?? ''}`;
      const pushArgs = ['push', '--porcelain', leaseSpec, '--', cloneUrl.href, `${headSha}:refs/heads/${branch}`];
      const pushed = await github.paceWrite(
        () => runGit(pushArgs, {
          cwd: stageDir,
          env: makeGitHttpEnv(cloneUrl, token),
          timeoutMs: 10 * 60_000,
        }),
        `git push ${branch}`,
      );
      if (pushed.code !== 0) {
        const combined = (pushed.stderr + '\n' + pushed.stdout.toString('utf8')).replaceAll(token, '[REDACTED]');
        const cleaned = fullRedactor.text(combined).trim().slice(0, 1500);
        if (workflowFiles.length && /workflow|refusing to allow a GitHub App to create or update workflow/i.test(cleaned)) {
          stop('github_workflows_permission_missing', 'waiting_permission', workflowsPermissionMissingDetail(workflowFiles, github.installationPermissions != null));
        }
        if (/stale info|rejected|non-fast-forward|fetch first|cannot lock ref|\[rejected\]/i.test(cleaned)) {
          return {
            error: 'branch_head_changed',
            branch,
            expected_remote_sha: remoteHeadSha ?? '',
            detail: `Remote branch "${branch}" changed while pushing: ${cleaned}`,
          };
        }
        return {
          error: 'git_push_failed',
          branch,
          detail: `git push to "${branch}" failed: ${cleaned || 'exit ' + pushed.code}`,
        };
      }
      return null;
    };

    let pushError: Record<string, any> | null = null;
    let mintedOk = false;
    try {
      pushError = await github.withPermissions(pushPerms, async (token, granted) => {
        mintedOk = true;
        return runPushWithToken(token, granted);
      });
    } catch (error) {
      if (workflowFiles.length && !mintedOk && error instanceof TaskError && ['github_permission_403', 'github_http_422'].includes(error.code)) {
        stop('github_workflows_permission_missing', 'waiting_permission', workflowsPermissionMissingDetail(workflowFiles, true));
      }
      throw error;
    }

    if (pushError) return pushError;

    // 14. Confirm live remote ref matches exact pushed commit SHA
    const confirmedRef = await github.ref(branch);
    const observedSha = HEX40.test(String(confirmedRef?.object?.sha || '')) ? String(confirmedRef.object.sha).toLowerCase() : null;
    if (observedSha !== headSha) {
      return {
        error: 'branch_not_confirmed',
        branch,
        expected_sha: headSha,
        observed_sha: observedSha,
        detail: `git push succeeded but remote branch "${branch}" reports ${observedSha ?? 'missing'} instead of ${headSha}.`,
      };
    }

    const qaPassed = Boolean(qaVerdict && (qaVerdict.outcome === 'pass' || qaVerdict.outcome === 'pass_with_issues'));
    const qaPassedOutcome = qaPassed ? (qaVerdict!.outcome as 'pass' | 'pass_with_issues') : null;
    if (qaPassedOutcome) {
      await saveBotBranchQaPass(store, {
        repository_id: repoId,
        branch,
        head_sha: headSha,
        task_id: String(task.id),
        qa_outcome: qaPassedOutcome,
      });
    }

    // 15. Pin pushed commit into control-plane GitCache mirror & sync bot_pull_requests/bot_pr_states from live GitHub
    if (gitCache) {
      await gitCache.pinFromStage(repoId, stageDir, headSha).catch(() => false);
    }
    let activePrNumber: number | null = existingPrNumber;
    let activePrUrl: string | null = existingPrUrl;
    let activePrDraft: boolean | null = null;
    let activePrCreatedAt: string | null = null;
    if (existingPrNumber) {
      const postPushLivePr = await github.request('GET', github.path('/pulls/' + existingPrNumber), undefined, true).catch(() => null);
      const requested = (() => {
        try { return JSON.parse(String(task.input || '{}')).revision?.source === 'request'; } catch { return false; }
      })();
      if (postPushLivePr && Number(postPushLivePr.number) === existingPrNumber) {
        const isOpen = String(postPushLivePr.state || '').toLowerCase() === 'open';
        if (isOpen) {
          activePrDraft = postPushLivePr.draft === true;
          activePrCreatedAt = typeof postPushLivePr.created_at === 'string' && Number.isFinite(Date.parse(postPushLivePr.created_at))
            ? postPushLivePr.created_at
            : null;
          await recordBotPrHead(store, repoId, existingPrNumber, headSha, requested);
          if (typeof postPushLivePr.html_url === 'string' && postPushLivePr.html_url) activePrUrl = postPushLivePr.html_url;
        } else {
          activePrNumber = null;
          activePrUrl = null;
          closedPrNumber = existingPrNumber;
        }
        await syncBotPullRequestState(store, repoId, {
          ...postPushLivePr,
          head: { ...(postPushLivePr.head ?? {}), ref: postPushLivePr.head?.ref || branch, sha: isOpen ? headSha : (postPushLivePr.head?.sha ?? headSha) },
        });
      } else {
        // Never overwrite live bot_pr_states.state/mergeable/title with a stale task snapshot when live GET fails:
        // respect existing closed state and narrow-update only head_sha when still open.
        const localState = await botPrState(store, repoId, existingPrNumber);
        if (localState && String(localState.state || '').toLowerCase() === 'closed') {
          activePrNumber = null;
          activePrUrl = null;
          closedPrNumber = existingPrNumber;
        } else {
          if (liveExistingPr && Number(liveExistingPr.number) === existingPrNumber && String(liveExistingPr.state || '').toLowerCase() === 'open') {
            activePrDraft = liveExistingPr.draft === true;
            activePrCreatedAt = typeof liveExistingPr.created_at === 'string' && Number.isFinite(Date.parse(liveExistingPr.created_at))
              ? liveExistingPr.created_at
              : null;
          } else if (localState) {
            activePrDraft = Boolean(localState.draft);
          } else if (input?.bot_pr && Number(input.bot_pr.number) === existingPrNumber) {
            activePrDraft = input.bot_pr.draft === true;
          }
          await recordBotPrHead(store, repoId, existingPrNumber, headSha, requested);
        }
      }
    }

    // Only publish the terminal green `launchpad/code-review` Check Run during `push_bot_branch` when an open,
    // non-draft Bot PR already exists on this branch (so `completed_at >= pr.created_at` and GitHub associates
    // `pull_requests` immediately). When no open PR exists yet or the PR is still a draft, defer publication until
    // `POST /pulls` opens a non-draft PR or `PATCH /pulls/{n}` / `ready_for_review` marks it ready.
    if (qaPassedOutcome) {
      if (activePrNumber !== null && activePrDraft === false) {
        try {
          const gates = reviewCheckGates(await readPolicy(store, repoId));
          const checkRun = await postCodeReviewCheckRun(github, {
            headSha,
            source: 'bot',
            qaOutcome: qaPassedOutcome,
            blockingConclusion: gates.blocking_conclusion,
            prNumber: activePrNumber,
            minCompletedAt: activePrCreatedAt,
          });
          log({
            type: 'review_check_run',
            source: 'bot',
            trigger: 'push_bot_branch',
            pr_number: activePrNumber,
            head_sha: headSha,
            id: checkRun.id,
            updated: checkRun.updated,
            conclusion: checkRun.conclusion,
            ...(checkRun.skipped ? { skipped: checkRun.skipped } : {}),
          });
        } catch (error) {
          log({
            type: 'review_check_run_failed',
            source: 'bot',
            trigger: 'push_bot_branch',
            pr_number: activePrNumber,
            head_sha: headSha,
            code: error instanceof TaskError ? error.code : 'review_check_run_failed',
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        log({
          type: 'review_check_run_deferred',
          source: 'bot',
          head_sha: headSha,
          branch,
          qa_outcome: qaPassedOutcome,
          reason: activePrNumber !== null && activePrDraft === true ? 'draft_pr' : 'pr_not_opened',
          ...(activePrNumber !== null ? { pr_number: activePrNumber } : {}),
          detail: activePrNumber !== null && activePrDraft === true
            ? `Bot PR #${activePrNumber} 当前为草稿状态，launchpad/code-review Check Run 延后至 PR 转为非草稿后发布。`
            : `分支 ${branch} 尚未存在开放非草稿 PR，launchpad/code-review Check Run 延后至 PR 创建后发布。`,
        });
      }
    }

    await publicationFact(store, task, 'branch_confirmed', {
      operation_key: `git-push:${branch}:${headSha}`,
      branch,
      commit_sha: headSha,
      tree_sha: treeSha,
      forced,
      commits_pushed: commitsToPush.length,
    });
    store.audit('role:dev', 'git.push', `${branch} -> ${headSha.slice(0, 12)}${forced ? ' (force-with-lease)' : ''}`, repoId);
    log({
      type: 'git_pushed',
      branch,
      sha: headSha,
      tree_sha: treeSha,
      commits_pushed: commitsToPush.length,
      forced,
      workflow_files: workflowFiles,
      detail: `已通过受控 git push 推送分支 ${branch} 到远端提交 ${headSha.slice(0, 12)}（共 ${commitsToPush.length} 个提交${forced ? '，force-with-lease' : ''}）。`,
    });

    return {
      ok: true,
      branch,
      remote_sha: headSha,
      head_sha: headSha,
      tree_sha: treeSha,
      base_branch: baseBranch,
      base_sha: remoteBaseSha,
      commits_pushed: commitsToPush.length,
      forced,
      commit_ancestry_verified: commitAncestryVerified,
      workflow_files: workflowFiles,
      existing_pr_number: activePrNumber,
      existing_pr_url: activePrUrl,
      ...(closedPrNumber ? { closed_pr_number: closedPrNumber } : {}),
      test_command: agentTestCommand,
      validation,
      next_step: activePrNumber
        ? `Branch "${branch}" is confirmed on remote at ${headSha}. Update bot PR #${activePrNumber} body/title via github_write PATCH /pulls/${activePrNumber} if progress changed the summary/verification/media (preserving any existing Closes/Fixes/Refs Issue-linking line), post any stage/reply comments, then finish with submit_report.`
        : `Branch "${branch}" is confirmed on remote at ${headSha}${closedPrNumber ? ` (previous PR #${closedPrNumber} is closed)` : ''}. Open the PR via github_write POST /pulls { head: "${branch}", base: "${baseBranch}", title, body } (${issueLinkHint}citing only confirmed remote SHA ${headSha}), then finish with submit_report.`,
      _qa_verdict: qaVerdict,
      _qa_candidate_id: qaCandidateId,
      _qa_policy_hash: effectiveQaPolicyHash,
      _pushed_files: headFiles,
    };
  } finally {
    await github.revokeTokens('git_push');
    await rm(packFile, { force: true }).catch(() => {});
    if (stageCreated) await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}
