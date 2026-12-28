import { readPolicy } from '../projects/repo/configuration.js';
import { botBranchOwner, ownedBotPr } from '../review/repo.js';
import type { Store, Row } from '../storage/database.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import { TaskError, type Redactor } from '../agent/common.js';
import type { Workspace } from '../agent/workspace.js';
import { collectPullRequestMedia } from '../github/pull-request-media.js';
import { githubWrite, type WriteCheck } from '../github/write.js';
import { taskActingRole } from './management.js';
import { effectiveTaskGithubWriteTier, effectiveWrites, grantedWrites, heldWriteRefusal, waitForPermission, waitsForPermission } from './grants.js';
import { assertRequestPullRequest, pullRequestRefusal, softwareRequest } from './pull-request.js';
import { scheduledIssueOperationAllowed, scheduledIssueWrite } from './schedule-write.js';
import { publicationScope } from '../github/publisher.js';
import { covers, projectCeiling, ceilingMessage, type WriteTier } from '../projects/ceiling.js';
import type { PublicBoards } from '../public-board/service.js';
import { executeTaskBoardDataWrite } from '../public-board/task-data.js';
import { emitBoardDataUploadedChannelEvent } from '../channels/event-ingest.js';
import { executeTaskActionsRerun } from './actions-rerun.js';
import { executeTaskWorkflowDispatch } from './workflow-dispatch.js';
import { evaluateBoardDataUploadedTriggers } from '../triggers/engine.js';
import { postReviewTool, validateReviewDelivery, type NormalizedReviewDelivery } from '../review/post-review-input.js';
import { publishReviewDelivery } from '../review/publish-delivery.js';
import { readRepository } from './repo/reads.js';

export { postReviewTool, validateReviewDelivery, publishReviewDelivery, type NormalizedReviewDelivery };
export { rerunFailedRunTool } from './actions-rerun.js';

/** A task's github_write route (#1540, #423): the task's effective tier covers it, unless a scheduled check's Issue flag decides it. */
export async function taskWriteAllowed(store: Store, task: Row, check: WriteCheck): Promise<boolean> {
  const scheduled = scheduledIssueOperationAllowed(task, check.resource, check.operation);
  if (scheduled !== null) return scheduled;
  return covers(await effectiveTaskGithubWriteTier(store, task), check.needed);
}

export function taskGithubWrite(store: Store, task: Row, redactor: Redactor, guard: () => Promise<void>, apiUrl?: string, getWorkspace?: () => Workspace | undefined) {
  const scope = 'task:' + publicationScope(task);
  return async (args: unknown) => {
    const repository = (await readRepository(store, String(task.repository_id)))!;
    const workspace = getWorkspace?.();
    const role = await taskActingRole(store, task);
    const scopedCheck = softwareRequest(task)
      ? await checkScopedPullRequestWrite(store, task, repository, args)
      : ({ allowed: false, detail: '' } as const);
    return githubWrite(
      {
        store,
        repository,
        redactor,
        guard,
        apiUrl,
        scope,
        actor: { kind: 'task', role, task_id: String(task.id) },
        tier: () => effectiveTaskGithubWriteTier(store, task),
        allowed: async check => {
          if (await taskWriteAllowed(store, task, check)) return true;
          if (check.resource === 'pull_requests' && scopedCheck.allowed) {
            return assertRequestPullRequest(store, task).then(() => true, () => false);
          }
          return false;
        },
        ...(workspace ? { collectMedia: (paths: string[]) => collectPullRequestMedia(workspace, paths) } : {}),
      },
      args,
    );
  };
}

/** Whether pull request #prNumber is this task's own bot pull request: adopted by it, opened by it or on a branch it pushed. */
async function ownsBotPullRequest(store: Store, task: Row, prNumber: number): Promise<boolean> {
  const repoId = String(task.repository_id), taskId = String(task.id);
  const taskInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
  const adoptedPrNumber = Number.isSafeInteger(Number(taskInput?.bot_pr?.number)) ? Number(taskInput.bot_pr.number) : null;
  if (prNumber === adoptedPrNumber) return true;
  const pr = await ownedBotPr(store, repoId, prNumber);
  return !!pr && (String(pr.source_task_id) === taskId || await botBranchOwner(store, repoId, String(pr.branch)) === taskId);
}

/** The Issue or pull request a task works on, or null when it is bound to neither (a branch, a commit, nothing). */
function taskObjectNumber(task: Row): number | null {
  // Only the target is read: it stays readable in the row (#1403).
  const taskInput = (() => { try { return JSON.parse(String(task.input || '{}')); } catch { return {}; } })();
  if ((taskInput.target?.type === 'issue' || taskInput.target?.type === 'pr') && Number.isSafeInteger(taskInput.target.number) && taskInput.target.number >= 1)
    return Number(taskInput.target.number);
  const number = Number(task.object_number);
  return Number.isSafeInteger(number) && number >= 1 ? number : null;
}

/**
 * Assignees of the task's own Issue or pull request (and, with the pull_request write, of its own bot pull request) may
 * be set under the review or pull_request write without full github write. Whether to assign is decided by the request or
 * rule the agent cites (a person's request, a role or Manager prompt, project instructions, a skill or repository docs),
 * not by which kind of task holds it; the role's Issues or Pull requests write and the ceiling still apply at the call.
 */
async function checkScopedAssigneeWrite(store: Store, task: Row, args: any, pullRequest: boolean): Promise<{ allowed: true } | { allowed: false; detail: string }> {
  const method = String(args?.method ?? '').toUpperCase();
  const path = typeof args?.path === 'string' ? args.path.trim() : '';
  const own = taskObjectNumber(task);
  const scope = `Under the review or pull_request write (without full github write), github_write may change only the assignees of this task's own Issue or pull request${own ? ` (POST or DELETE /issues/${own}/assignees)` : ''}${pullRequest ? ' and of its own bot pull request' : ''}`;
  const match = (method === 'POST' || method === 'DELETE') ? /^\/issues\/([1-9]\d{0,9})\/assignees$/.exec(path) : null;
  if (!match) return { allowed: false, detail: `${scope}; other routes need their own grant.` };
  const number = Number(match[1]);
  if (number === own || (pullRequest && await ownsBotPullRequest(store, task, number))) return { allowed: true };
  return { allowed: false, detail: `${scope}; #${number} is not this task's Issue or pull request.` };
}

/**
 * Checks whether a `github_write` call targets strictly this task's own bot PR lifecycle (allowed under a `pull_request`
 * grant even when the task does not hold full `github` write):
 * - `POST /pulls` whose `body.head` is a `bot/*` branch owned by this task in `bot_branches`
 * - `PATCH /pulls/:n`, `POST /issues/:n/comments`, `POST|DELETE /issues/:n/labels[/:label]` on a bot PR owned by this task.
 * Never permits merge (`PUT /pulls/:n/merge`), Issues creation/edits, human PR edits, `/contents/*`, `/git/*`, or Actions.
 */
async function checkScopedPullRequestWrite(
  store: Store,
  task: Row,
  repository: Row,
  args: any,
): Promise<{ allowed: true } | { allowed: false; detail: string }> {
  const method = String(args?.method ?? '').toUpperCase();
  const path = typeof args?.path === 'string' ? args.path.trim() : '';
  const repoId = String(task.repository_id);
  const taskId = String(task.id);
  const taskInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
  const adoptedBranch =
    (typeof taskInput?.bot_pr?.head?.ref === 'string' && taskInput.bot_pr.head.ref.trim() ? taskInput.bot_pr.head.ref.trim() : null) ??
    (typeof taskInput?.bot_branch === 'string' && taskInput.bot_branch.trim() ? taskInput.bot_branch.trim() : null);

  if (method === 'POST' && path === '/pulls') {
    const rawHead = typeof args?.body?.head === 'string' ? args.body.head.trim() : '';
    if (!rawHead) {
      return { allowed: false, detail: 'Under the pull_request grant (without full github write), POST /pulls requires body.head naming a bot/* branch pushed by this task via push_bot_branch.' };
    }
    const repoOwner = String(repository.full_name || '').split('/')[0] || '';
    let headBranch = rawHead.replace(/^refs\/heads\//, '');
    if (headBranch.includes(':')) {
      const [prefix, rest] = headBranch.split(':', 2);
      if (!repoOwner || prefix!.toLowerCase() !== repoOwner.toLowerCase() || !rest) {
        return { allowed: false, detail: 'Cross-repository head references are not allowed under the pull_request grant; push to this repository\'s bot/* branch first.' };
      }
      headBranch = rest.replace(/^refs\/heads\//, '');
    }
    const ownedBranch = headBranch.startsWith('bot/') && Boolean(
      (adoptedBranch && headBranch === adoptedBranch)
      || (await botBranchOwner(store, repoId, headBranch) === taskId),
    );
    if (!ownedBranch) {
      return {
        allowed: false,
        detail: `Under the pull_request grant (without full github write), POST /pulls may only open a pull request from a bot/* branch pushed by this task via push_bot_branch ("${headBranch}" is not registered to this task).`,
      };
    }
    return { allowed: true };
  }

  const prMatch =
    (method === 'PATCH' && /^\/pulls\/([1-9]\d{0,9})$/.exec(path))
    || (method === 'POST' && /^\/issues\/([1-9]\d{0,9})\/comments$/.exec(path))
    || ((method === 'POST' || method === 'DELETE') && /^\/issues\/([1-9]\d{0,9})\/labels(?:\/[^/]+)?$/.exec(path));
  if (prMatch) {
    const prNumber = Number(prMatch[1]);
    if (await ownsBotPullRequest(store, task, prNumber)) return { allowed: true };
    return {
      allowed: false,
      detail: `Under the pull_request grant (without full github write), github_write is restricted to this task's own bot pull request (#${prNumber} is not owned by this task).`,
    };
  }

  return {
    allowed: false,
    detail: 'Under the pull_request grant (without full github write), github_write is restricted to opening/updating this task\'s own bot pull request (POST /pulls from its pushed bot/* branch, PATCH /pulls/{n}, and comments/labels on that bot PR); merging, Issues, contents, refs, and other PRs require their own grant/policy.',
  };
}

export function grantedTaskWrite(
  store: Store,
  task: Row,
  redactor: Redactor,
  guard: () => Promise<void>,
  apiUrl?: string,
  getWorkspace?: () => Workspace | undefined,
  options?: {
    boards?: PublicBoards;
    onPullRequestWritten?: (event: { method: string; path: string; result: any }) => void;
  },
) {
  const scope = 'task:' + publicationScope(task);
  return async (name: string, args: any) => {
    const effective = await effectiveWrites(store, task);
    const write = name === 'post_review'
      ? 'review'
      : name === 'rerun_failed_run'
        ? 'actions_rerun'
        : name === 'dispatch_workflow'
          ? 'workflow_dispatch'
          : name === 'write_board_data'
            ? 'board_data'
            : 'github';
    // Why the write is not held: not granted, above the ceiling or above a source's tier, one rule for every tool (#1540).
    // A delivery the task was granted (a rerun, a bot PR) waits for its permission instead of ending as a report.
    const refused = async (missingWrite = write) => {
      // Under the pull_request grant github_write is how the bot PR is opened or updated, so it waits for that write.
      const delivery = name === 'github_write' && ((await grantedWrites(store, String(task.id))) ?? []).includes('pull_request') ? 'pull_request' : missingWrite;
      const why = await heldWriteRefusal(store, task, delivery) ?? await heldWriteRefusal(store, task, missingWrite)
        ?? { code: 'delivery_not_granted', cause: 'not_granted', missing: 'grant:' + missingWrite, message: `This task does not hold the ${missingWrite} write now.` };
      if (waitsForPermission(why.cause) && (name !== 'github_write' || delivery === 'pull_request')) await waitForPermission(store, task, delivery, why);
      return { error: why.code, cause: why.cause, tool: name, missing: why.missing, message: why.message + ' Nothing was sent.' };
    };

    const hasFullGithub = name === 'github_write' && effective.includes('github');
    const hasScopedPrWrite = name === 'github_write' && effective.includes('pull_request');
    const hasScopedAssignees = name === 'github_write' && (hasScopedPrWrite || effective.includes('review'));
    if (name === 'github_write') {
      if (!hasFullGithub && !hasScopedPrWrite && !hasScopedAssignees) return refused('github');
    } else if (!effective.includes(write)) {
      return refused();
    }

    // write_board_data writes strictly to Launchpad's own $BOARD_DATA_DIR under admin-configured Task Board Data Rules
    // and never touches GitHub, so it is governed by its own grant/rule boundary rather than the GitHub comment ceiling.
    if (name === 'write_board_data') {
      return executeTaskBoardDataWrite({
        store,
        task,
        boardDirectory: options?.boards?.directory,
        args,
        pokeExtensions: () => options?.boards?.pokeExtensions(),
        onUploaded: async notice => {
          // Runs after the write is stored and before the tool answers, as before the triggers' reads moved to
          // PostgreSQL; a failed trigger evaluation is logged and never fails the write.
          await evaluateBoardDataUploadedTriggers(store, {
            repository_id: notice.repository_id,
            upload_id: notice.upload_id,
            source: 'task',
            rule_id: notice.rule_id,
            rule_name: notice.rule_name,
            paths: notice.paths,
            total_bytes: notice.bytes,
            sha256: notice.sha256,
            task_id: notice.task_id,
            source_trigger_id: notice.source_trigger_id,
            created_at_ms: notice.created_at_ms,
          }, { githubUrl: apiUrl, boards: options?.boards }).catch(error => console.error('[board] data trigger evaluation failed:', error));
          await emitBoardDataUploadedChannelEvent(store, {
            repository_id: notice.repository_id,
            upload_id: notice.upload_id,
            source: 'task',
            rule_id: notice.rule_id,
            rule_name: notice.rule_name,
            paths: notice.paths,
            total_bytes: notice.bytes,
            sha256: notice.sha256,
            task_id: notice.task_id,
            created_at_ms: notice.created_at_ms,
          });
        },
      });
    }

    const ceiling = projectCeiling(store, String(task.repository_id), await readPolicy(store, String(task.repository_id)) ?? {});
    if (!covers(ceiling, 'comment')) {
      return { error: 'capability_ceiling', needed: 'comment', ceiling, detail: ceilingMessage('comment', ceiling) };
    }

    const repository = (await readRepository(store, String(task.repository_id)))!;
    if (name === 'dispatch_workflow') {
      return executeTaskWorkflowDispatch({
        store,
        task,
        repository,
        redactor,
        guard,
        apiUrl,
        args,
      });
    }
    const workspace = getWorkspace?.();
    if (name === 'github_write') {
      // Without full github write, an assignee change on the task's own object is checked first: it needs no pull request
      // conditions, only the role's write on the object, which the allowed() callback below checks live.
      const assigneeCheck = !hasFullGithub && hasScopedAssignees ? await checkScopedAssigneeWrite(store, task, args, hasScopedPrWrite) : null;
      const scopedCheck = hasScopedPrWrite && !assigneeCheck?.allowed ? await checkScopedPullRequestWrite(store, task, repository, args) : { allowed: false as const, detail: '' };
      if (!hasFullGithub && !assigneeCheck?.allowed) {
        if (!hasScopedPrWrite) return { error: 'github_write_scope_forbidden', tool: 'github_write', detail: assigneeCheck?.detail ?? '' };
        const prRefusal = await pullRequestRefusal(store, task);
        if (prRefusal) {
          if (waitsForPermission(prRefusal.code)) await waitForPermission(store, task, 'pull_request', { cause: prRefusal.code, missing: prRefusal.missing, message: prRefusal.message });
          return { error: prRefusal.code, tool: 'github_write', missing: prRefusal.missing, message: prRefusal.message };
        }
        if (!scopedCheck.allowed) {
          return { error: 'github_write_scope_forbidden', tool: 'github_write', detail: assigneeCheck && /\/assignees$/.test(String(args?.path ?? '').trim()) ? assigneeCheck.detail : scopedCheck.detail };
        }
      }
      const scheduledIssueAllow = hasFullGithub && scheduledIssueWrite(task) === 'allow';
      const tier = await effectiveTaskGithubWriteTier(store, task), roleHasGithubWrite = covers(tier, 'comment');
      if (!roleHasGithubWrite && !scheduledIssueAllow && !(hasScopedPrWrite && scopedCheck.allowed && !await pullRequestRefusal(store, task))) {
        return { error: 'write_not_allowed', tool: 'github_write', detail: 'The active role or task permission grant does not allow GitHub writes for this route.' };
      }
      const context = {
        store,
        repository,
        redactor,
        guard,
        apiUrl,
        scope,
        actor: { kind: 'task' as const, role: await taskActingRole(store, task), task_id: String(task.id) },
        tier: () => effectiveTaskGithubWriteTier(store, task),
        allowed: async (check: WriteCheck) => {
          const liveEffective = await effectiveWrites(store, task);
          if (liveEffective.includes('github') && await taskWriteAllowed(store, task, check)) {
            return true;
          }
          // The task's own bot pull request: its pull_request grant already needs develop from the project and every source.
          if (liveEffective.includes('pull_request') && check.resource === 'pull_requests' && !await pullRequestRefusal(store, task) && scopedCheck.allowed) {
            return true;
          }
          if (assigneeCheck?.allowed && (liveEffective.includes('review') || liveEffective.includes('pull_request')) && await taskWriteAllowed(store, task, check)) {
            return true;
          }
          return false;
        },
        ...(workspace ? { collectMedia: (paths: string[]) => collectPullRequestMedia(workspace, paths) } : {}),
      };
      const result = await githubWrite(context, args);
      if (result && !result.error && options?.onPullRequestWritten) {
        const m = String(args?.method ?? '').toUpperCase();
        const p = typeof args?.path === 'string' ? args.path.trim() : '';
        if ((m === 'POST' && p === '/pulls') || (m === 'PATCH' && /^\/pulls\/\d+$/.test(p))) {
          options.onPullRequestWritten({ method: m, path: p, result });
        }
      }
      return result;
    }

    if (name === 'rerun_failed_run') {
      return executeTaskActionsRerun({ store, task, repository, redactor, guard, apiUrl, scope, args });
    }

    // post_review: validate arguments before opening any GitHub connection!
    const checked = validateReviewDelivery(task, args);
    if (!checked.ok) return checked.error;
    let delivery = checked.value;
    if (delivery.media_paths?.length) {
      if (!workspace) return { error: 'github_write_media_unavailable', detail: 'This post_review caller has no task workspace to read workspace media files.' };
      try {
        const media = await collectPullRequestMedia(workspace, delivery.media_paths);
        delivery = { ...delivery, ...(media ? { media } : {}) };
      } catch (error) {
        if (error instanceof TaskError) return { error: error.code, detail: error.detail };
        throw error;
      }
    }
    return publishReviewDelivery(store, task, delivery, redactor, guard, () => {}, apiUrl);
  };
}
