import { readPolicy } from '../projects/repo/configuration.js';
import { botBranchOwner, ownedBotPr } from '../review/repo.js';
import type { Store, Row } from '../storage/database.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import { TaskError, type Redactor } from '../agent/common.js';
import type { Workspace } from '../agent/workspace.js';
import { GitHub } from '../github/client.js';
import { hostedMediaUrl } from '../github/hosted-pr-media.js';
import { collectPullRequestMedia, planMarkdownMedia, publishHostedMedia } from '../github/pull-request-media.js';
import { githubWrite, type WriteCheck } from '../github/write.js';
import { taskActingRole, taskWriteTier } from './management.js';
import { effectiveWrites, grantedWrites, heldWriteRefusal, waitForPermission, waitsForPermission } from './grants.js';
import { assertRequestPullRequest, pullRequestRefusal, softwareRequest } from './pull-request.js';
import { scheduledIssueOperationAllowed } from './schedule-write.js';
import { Publisher, publicationScope } from '../github/publisher.js';
import { inlineLocation } from '../review/findings.js';
import { recordAiReviewMetric } from '../pr-metrics/collector.js';
import { classificationLabels, hasLabelName, needsHumanIssueLabel, repositoryLabels, reviewNeedsHuman } from '../review/labels.js';
import { behaviorPath, projectLabels } from '../rules/service.js';
import { reviewLanguage } from '../github/text.js';
import { covers, projectCeiling, ceilingMessage, type WriteTier } from '../projects/ceiling.js';
import { updateTask } from './repo/tasks.js';
import type { PublicBoards } from '../public-board/service.js';
import { executeTaskBoardDataWrite } from '../public-board/task-data.js';
import { emitBoardDataUploadedChannelEvent, emitReviewPublishedChannelEvent } from '../channels/event-ingest.js';
import { executeTaskActionsRerun } from './actions-rerun.js';
import { executeTaskWorkflowDispatch } from './workflow-dispatch.js';
import { evaluateBoardDataUploadedTriggers } from '../triggers/engine.js';
import { postReviewTool, validateReviewDelivery, type NormalizedReviewDelivery } from '../review/post-review-input.js';
import { readRepository } from './repo/reads.js';
import { postCodeReviewCheckRun } from '../review/check-run.js';
import { reviewEnrichmentProblem, walkthroughProblem } from '../review/walkthrough.js';
import { readTaskDeliverySummary } from './delivery-summary.js';

export { postReviewTool, validateReviewDelivery, type NormalizedReviewDelivery };
export { rerunFailedRunTool } from './actions-rerun.js';

/** A task's github_write route (#1540): the task's live tier covers it, unless a scheduled check's Issue flag decides it. */
export async function taskWriteAllowed(store: Store, task: Row, check: WriteCheck): Promise<boolean> {
  const scheduled = scheduledIssueOperationAllowed(task, check.resource, check.operation);
  if (scheduled !== null) return scheduled;
  return covers(await taskWriteTier(store, task), check.needed);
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
        tier: () => taskWriteTier(store, task),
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

/**
 * Publishes a validated review delivery through `Publisher.review` (diff anchor verification, `review_summaries` in-place
 * summary update, `resolveFixed` thread resolution, and `review_label` + `classificationLabels`).
 */
export async function publishReviewDelivery(
  store: Store,
  task: Row,
  normalized: NormalizedReviewDelivery,
  redactor: Redactor,
  guard: () => Promise<void>,
  log: (value: any) => void = () => {},
  apiUrl?: string,
  options?: { validate?: (fetched?: any) => Promise<void>; onFirstWrite?: () => void | Promise<void>; files?: any[] },
): Promise<Record<string, any>> {
  const repo = (await readRepository(store, String(task.repository_id)))!;
  const github = new GitHub(store, repo, redactor, guard, apiUrl);
  github.purpose = 'review';
  try {
    await github.connect(true, undefined, { issues: 'write', pull_requests: 'write', checks: 'write' });
    const targetObj = await github.object(normalized.target.type === 'pr' ? 'review.pr' : 'review.issue', normalized.target.number);
    await options?.validate?.(targetObj);
    const files = normalized.target.type === 'pr'
      ? (Array.isArray(options?.files) && (!task.head_sha || targetObj.head?.sha === task.head_sha)
          ? options!.files
          : await github.pages(github.path(`/pulls/${normalized.target.number}/files`)))
      : [];

    // Verify inline diff positions and explicit skipped paths against live PR files before sending ANY GitHub write.
    if (normalized.target.type === 'pr') {
      if (normalized.walkthrough) {
        const changedPaths = new Set(files.flatMap((file: any) => [file?.filename, file?.previous_filename].filter(Boolean).map(String)));
        const problem = walkthroughProblem(normalized.walkthrough, changedPaths);
        if (problem) return { error: 'invalid_arguments', message: `${problem}. Nothing was written to GitHub.` };
      }
      if (normalized.skipped_files?.length) {
        const changedPaths = new Set(files.flatMap((file: any) => [file?.filename, file?.previous_filename].filter(Boolean).map(String)));
        for (const skipped of normalized.skipped_files) {
          if (!changedPaths.has(skipped.path)) {
            return {
              error: 'invalid_arguments',
              path: skipped.path,
              message: `skipped_files path ${skipped.path} is not a changed file of pull request #${normalized.target.number}. Nothing was written to GitHub.`,
            };
          }
        }
      }
      for (const f of normalized.findings) {
        if (f.format === 'inline' && f.comment_id === undefined && !inlineLocation(f, files)) {
          return {
            error: 'inline_line_not_in_diff',
            path: f.path,
            line: f.line,
            side: f.side ?? 'RIGHT',
            message: `Inline comment at ${f.path}:${f.line} (${f.side ?? 'RIGHT'}) is outside the Pull Request diff hunks. Nothing was written to GitHub.`,
          };
        }
      }
    }

    if (task.object_number == null) {
      await updateTask(store, String(task.id), { object_number: normalized.target.number });
      task.object_number = normalized.target.number;
    }

    const taskInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
    const enrichmentProblem = reviewEnrichmentProblem(
      normalized.target.type,
      { hasWalkthrough: normalized.walkthrough !== undefined, hasCompliance: normalized.compliance !== undefined },
      normalized.target.type === 'pr' ? files : undefined,
      taskInput.linked_issues,
    );
    if (enrichmentProblem) return { error: enrichmentProblem.code, message: enrichmentProblem.detail };
    const reviewedSha = normalized.target.type === 'pr' ? String(targetObj.head?.sha || task.head_sha || 'HEAD') : String(task.head_sha || 'HEAD');
    const setting = (await readPolicy(store, String(task.repository_id)))?.review_language;
    const language = reviewLanguage(setting, `${targetObj?.title ?? ''}\n${targetObj?.body ?? ''}\n${normalized.summary}`);
    const scope = normalized.key ? `${publicationScope(task)}:review:${normalized.key}` : publicationScope(task);
    const publisher = new Publisher(store, github, task, guard, undefined, log, options?.onFirstWrite, scope);

    const behaviorChanges =
      normalized.target.type === 'pr'
        ? [
            ...new Set([
              ...(Array.isArray(taskInput.behavior_changes) ? taskInput.behavior_changes.map(String) : []),
              ...files
                .filter((f: any) => behaviorPath(String(f.filename ?? '')) || (f.previous_filename && behaviorPath(String(f.previous_filename))))
                .map((f: any) => String(f.filename)),
            ]),
          ]
        : [];
    let renderedSummary = normalized.summary;
    let renderedFindings = normalized.findings;
    if (normalized.media?.length) {
      let hosted;
      try { hosted = await publishHostedMedia(github, normalized.media); }
      catch (error) {
        if (error instanceof TaskError) return { error: error.code, detail: error.detail };
        throw error;
      }
      const plan = planMarkdownMedia([normalized.summary, ...normalized.findings.map(f => String(f.body || ''))], normalized.media.map(file => file.source));
      const bySource = new Map(normalized.media.map(file => [file.source, file.path]));
      let missingUrl = false;
      const rendered = plan.renderAll(source => {
        const url = hostedMediaUrl(hosted, bySource.get(source) ?? '');
        if (!url) { missingUrl = true; return ''; }
        return url;
      });
      if (missingUrl) return { error: 'pull_request_media_unconfirmed', detail: 'The hosted media has no confirmed URL.' };
      renderedSummary = rendered[0]!;
      renderedFindings = normalized.findings.map((f, index) => ({ ...f, body: rendered[index + 1]! }));
    }
    const reviewedHeads = Array.isArray(taskInput.heads) && taskInput.heads.length
      ? taskInput.heads
      : Array.isArray(taskInput.reviewed_heads)
        ? taskInput.reviewed_heads
        : [];
    // Task-only trust fields appended to the existing summary comment (#49 S5); derived read-only from task records and
    // never allowed to block the review publication.
    const deliverySummary = (await readTaskDeliverySummary(store, String(task.id)).catch(() => null))?.delivery_summary ?? null;
    const reviewPayload = {
      summary: renderedSummary,
      findings: renderedFindings,
      resolved_comments: normalized.resolved_comments,
      reviewed_sha: reviewedSha,
      reviewed_heads: reviewedHeads,
      coverage: normalized.target.type === 'pr'
        ? [`PR #${normalized.target.number}`, `${files.length} changed file(s)`]
        : [`Issue #${normalized.target.number}`],
      ...(behaviorChanges.length ? { behavior_changes: behaviorChanges } : {}),
      ...(normalized.recommendation ? { recommendation: normalized.recommendation } : {}),
      ...(normalized.conclusion ? { conclusion: normalized.conclusion } : {}),
      ...(normalized.human_decision ? { human_decision: normalized.human_decision } : {}),
      ...(normalized.skipped_files?.length ? { skipped_files: normalized.skipped_files } : {}),
      ...(normalized.walkthrough ? { walkthrough: normalized.walkthrough } : {}),
      ...(normalized.compliance?.length ? { compliance: normalized.compliance } : {}),
      ...(deliverySummary ? { delivery_summary: deliverySummary } : {}),
    };

    const outputs = await publisher.review(reviewPayload, files, { language, target: normalized.target });

    if (normalized.target.type === 'pr') {
      try {
        const actionableCount = renderedFindings.filter((f: any) => f?.actionable === true).length;
        const verdict = actionableCount > 0 ? 'must_fix' : renderedFindings.length > 0 ? 'suggestions_only' : 'clean';
        const changedPaths = files.map((f: any) => String(f?.filename || '')).filter(Boolean);
        const inlineByFinding = new Map<string, number>();
        for (const output of outputs as any[]) {
          for (const comment of output?.inline_comments ?? []) {
            if (comment?.finding_id && Number.isSafeInteger(Number(comment.id))) {
              inlineByFinding.set(String(comment.finding_id), Number(comment.id));
            }
          }
        }
        const summaryOut = outputs.at(-1) as any;
        const reviewFindings = renderedFindings.map((f: any) => {
          const explicitComment = Number.isSafeInteger(Number(f?.comment_id)) && Number(f?.comment_id) > 0
            ? Number(f.comment_id)
            : null;
          const commentId = explicitComment ?? (f?.id != null ? inlineByFinding.get(String(f.id)) ?? null : null);
          return {
            ref: commentId != null ? `comment:${commentId}` : (f?.id != null ? `finding:${String(f.id)}` : null),
            id: f?.id != null ? String(f.id) : null,
            comment_id: commentId,
            format: f?.format === 'inline' ? 'inline' : 'discussion',
            actionable: f?.actionable === true,
            severity: typeof f?.severity === 'string' ? f.severity : null,
            rule_id: typeof f?.rule_id === 'string' ? f.rule_id : null,
            path: typeof f?.path === 'string' ? f.path : null,
            title: typeof f?.title === 'string' ? f.title : '',
            body: typeof f?.body === 'string' ? f.body : '',
          };
        });
        const resolvedCommentIds = Array.isArray(summaryOut?.resolved_comments)
          ? summaryOut.resolved_comments.map(Number).filter((n: number) => Number.isSafeInteger(n) && n > 0)
          : [];
        await recordAiReviewMetric(store, {
          repositoryId: String(task.repository_id),
          prNumber: normalized.target.number,
          taskId: String(task.id),
          headSha: reviewedSha === 'HEAD' ? null : reviewedSha,
          verdict,
          files: changedPaths,
          findings: reviewFindings,
          resolved_comment_ids: resolvedCommentIds,
        });
      } catch {}
    }

    const labelsCfg = await projectLabels(store, String(task.repository_id));
    const rLabel = labelsCfg.review_label;
    const currentLabels = targetObj?.labels ?? [];
    const hasReviewLabel = !!rLabel && hasLabelName(currentLabels, rLabel);
    const nhLabelDef = normalized.target.type === 'issue' ? needsHumanIssueLabel(labelsCfg.needs_human_label) : null;
    const wantNeedsHuman = !!nhLabelDef && reviewNeedsHuman(reviewPayload);
    const hasNeedsHuman = !!nhLabelDef && hasLabelName(currentLabels, nhLabelDef.name);
    let appliedLabels: string[] = [];
    if ((rLabel && !hasReviewLabel) || normalized.labels.length || (wantNeedsHuman && !hasNeedsHuman)) {
      const available = normalized.labels.length ? repositoryLabels(await github.pages(github.path('/labels'))) : [];
      const chosen = classificationLabels(
        normalized.labels,
        available,
        currentLabels,
        [labelsCfg.review_label, labelsCfg.development_label, labelsCfg.developing_label, labelsCfg.needs_human_label],
      );
      if (wantNeedsHuman && !hasNeedsHuman && nhLabelDef) await publisher.ensureLabel(nhLabelDef);
      appliedLabels = [
        ...(rLabel && !hasReviewLabel ? [rLabel] : []),
        ...(wantNeedsHuman && !hasNeedsHuman && nhLabelDef ? [nhLabelDef.name] : []),
        ...chosen,
      ];
      if (appliedLabels.length) await publisher.labels(appliedLabels, normalized.target.number);
    }
    if (nhLabelDef && !wantNeedsHuman && hasNeedsHuman) {
      await publisher.removeLabel(nhLabelDef.name, normalized.target.number);
    }

    const summaryCommentOut = outputs.at(-1);
    if (normalized.target.type === 'pr' && /^[a-f0-9]{40}$/i.test(reviewedSha)) {
      try {
        const actionableCount = renderedFindings.filter((f: any) => f?.actionable === true).length;
        const checkRun = await postCodeReviewCheckRun(github, {
          headSha: reviewedSha,
          source: 'review',
          actionableFindings: actionableCount,
          totalFindings: renderedFindings.length,
          scan: taskInput.review_scan ?? null,
        });
        log({ type: 'review_check_run', source: 'review', head_sha: reviewedSha, id: checkRun.id, updated: checkRun.updated, conclusion: checkRun.conclusion });
      } catch (error) {
        log({
          type: 'review_check_run_failed',
          source: 'review',
          head_sha: reviewedSha,
          code: error instanceof TaskError ? error.code : 'review_check_run_failed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const actionableFindingsCount = renderedFindings.filter((f: any) => f?.actionable === true).length;
    const reviewVerdict = normalized.target.type === 'pr'
      ? (actionableFindingsCount > 0 ? 'must_fix' : renderedFindings.length > 0 ? 'suggestions_only' : 'clean')
      : null;
    await emitReviewPublishedChannelEvent(store, {
      repositoryId: String(task.repository_id),
      taskId: String(task.id),
      targetType: normalized.target.type,
      targetNumber: normalized.target.number,
      title: typeof targetObj?.title === 'string' ? targetObj.title : null,
      conclusion: normalized.conclusion ?? reviewVerdict,
      verdict: reviewVerdict,
      findingsCount: renderedFindings.length,
      actionableFindingsCount,
      requiresHumanDecision: Boolean(normalized.human_decision) || reviewNeedsHuman(reviewPayload),
      summary: renderedSummary,
      labels: [
        ...new Set([
          ...((Array.isArray(currentLabels) ? currentLabels : []).map((l: any) => (typeof l === 'string' ? l : String(l?.name ?? ''))).filter(Boolean)),
          ...appliedLabels,
        ]),
      ],
      changedFiles: normalized.target.type === 'pr' ? files.map((f: any) => String(f?.filename ?? '')).filter(Boolean) : undefined,
      baseBranch: normalized.target.type === 'pr' && typeof targetObj?.base?.ref === 'string' ? targetObj.base.ref : null,
      headBranch: normalized.target.type === 'pr' && typeof targetObj?.head?.ref === 'string' ? targetObj.head.ref : null,
      author: typeof targetObj?.user?.login === 'string' ? targetObj.user.login : null,
      htmlUrl: summaryCommentOut?.html_url ?? (typeof targetObj?.html_url === 'string' ? targetObj.html_url : null),
      summaryCommentId: summaryCommentOut?.id ?? null,
      reviewedSha,
    });
    return {
      ok: true,
      target: normalized.target,
      reviewed_sha: reviewedSha,
      reviewed_heads: reviewedHeads,
      review_id: outputs.length > 1 ? outputs[0]?.id ?? null : null,
      summary_comment_id: summaryCommentOut?.id ?? null,
      summary_url: summaryCommentOut?.html_url ?? null,
      resolved_threads: summaryCommentOut?.resolved_threads ?? [],
      labels_applied: appliedLabels,
      ...(normalized.human_decision ? { human_decision: normalized.human_decision } : {}),
      ...(normalized.overlapping_work?.length ? { overlapping_work: normalized.overlapping_work } : {}),
      outputs,
    };
  } finally {
    await github.revokeTokens('review');
  }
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
  const adoptedBranch = typeof taskInput?.bot_pr?.head?.ref === 'string' ? taskInput.bot_pr.head.ref.trim() : null;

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
          // Update managed board AI step status and refresh published managed board if configured.
          await options?.boards?.onBoardDataUpdated(notice.repository_id, notice.paths, {
            source: 'task',
            taskId: notice.task_id,
            nowMs: notice.created_at_ms,
          }).catch(error => console.error('[board] managed board refresh after task write failed:', error));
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
          }).catch(error => console.error('[board] data trigger evaluation failed:', error));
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
      const tier = await taskWriteTier(store, task), roleHasGithubWrite = covers(tier, 'comment');
      if (!roleHasGithubWrite && !(hasScopedPrWrite && scopedCheck.allowed && !await pullRequestRefusal(store, task))) {
        return { error: 'write_not_allowed', tool: 'github_write', detail: 'The active role does not have GitHub write permission for this route.' };
      }
      const context = {
        store,
        repository,
        redactor,
        guard,
        apiUrl,
        scope,
        actor: { kind: 'task' as const, role: await taskActingRole(store, task), task_id: String(task.id) },
        tier: () => taskWriteTier(store, task),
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
