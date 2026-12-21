import { readPolicy } from '../projects/repo/configuration.js';
import type { Store, Row } from '../storage/database.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import { TaskError, type Redactor } from '../agent/common.js';
import { GitHub } from '../github/client.js';
import { hostedMediaUrl } from '../github/hosted-pr-media.js';
import { planMarkdownMedia, publishHostedMedia } from '../github/pull-request-media.js';
import { Publisher, publicationScope } from '../github/publisher.js';
import { inlineLocation } from './findings.js';
import { recordAiReviewMetric } from '../pr-metrics/collector.js';
import { classificationLabels, hasLabelName, needsHumanIssueLabel, repositoryLabels, reviewNeedsHuman } from './labels.js';
import { behaviorPath, projectLabels } from '../rules/service.js';
import { reviewLanguage } from '../github/text.js';
import { updateTask } from '../tasks/repo/tasks.js';
import { emitReviewPublishedChannelEvent } from '../channels/event-ingest.js';
import type { NormalizedReviewDelivery } from './post-review-input.js';
import { readRepository } from '../tasks/repo/reads.js';
import { buildCodeReviewAnnotations, normalizeReviewCheckName, postCodeReviewCheckRun } from './check-run.js';
import { reviewCheckGates } from '../tasks/grants.js';
import { reviewEnrichmentProblem, walkthroughProblem } from './walkthrough.js';
import { readTaskDeliverySummary } from '../tasks/delivery-summary.js';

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
    const policy = await readPolicy(store, String(task.repository_id));
    const reviewGates = reviewCheckGates(policy);
    const setting = policy?.review_language;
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

    const actionableFindingsCount = renderedFindings.filter((f: any) => f?.actionable === true).length;
    const scan = taskInput.review_scan ?? null;
    const scanIssues = Boolean(scan && (scan.status === 'issues' || (Array.isArray(scan.findings) && scan.findings.length > 0)));
    const isBlocking = normalized.target.type === 'pr'
      && (normalized.verdict === 'veto' || actionableFindingsCount > 0 || scanIssues);
    const effectiveReviewEvent: 'COMMENT' | 'REQUEST_CHANGES' =
      normalized.target.type === 'pr'
      && reviewGates.request_changes_on_veto
      && isBlocking
      && normalized.review_event !== 'COMMENT'
        ? 'REQUEST_CHANGES'
        : 'COMMENT';
    const dismissPriorBlockingReviews =
      normalized.target.type === 'pr'
      && reviewGates.request_changes_on_veto
      && !isBlocking;

    const outputs = await publisher.review(reviewPayload, files, {
      language,
      target: normalized.target,
      reviewEvent: effectiveReviewEvent,
      dismissPriorBlockingReviews,
    });

    if (normalized.target.type === 'pr') {
      try {
        const verdict = isBlocking ? 'must_fix' : renderedFindings.length > 0 ? 'suggestions_only' : 'clean';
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
        const checkName = normalizeReviewCheckName(normalized.check_name);
        const startedCheck = taskInput.review_check_run;
        const existingCheckRunId = startedCheck
          && typeof startedCheck === 'object'
          && String(startedCheck.head_sha || '').toLowerCase() === reviewedSha.toLowerCase()
          && String(startedCheck.check_name || '') === checkName
          && Number.isSafeInteger(Number(startedCheck.id))
          && Number(startedCheck.id) > 0
            ? Number(startedCheck.id)
            : null;
        const annotations = buildCodeReviewAnnotations(renderedFindings, redactor);
        const checkRun = await postCodeReviewCheckRun(github, {
          headSha: reviewedSha,
          source: 'review',
          checkName,
          actionableFindings: actionableFindingsCount,
          totalFindings: renderedFindings.length,
          scan,
          verdict: normalized.verdict ?? null,
          blockingConclusion: reviewGates.blocking_conclusion,
          reviewSummary: renderedSummary,
          annotations,
          existingCheckRunId,
          redactor,
        });
        log({ type: 'review_check_run', source: 'review', check_name: checkRun.checkName, head_sha: reviewedSha, id: checkRun.id, updated: checkRun.updated, conclusion: checkRun.conclusion });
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
    const reviewVerdict = normalized.target.type === 'pr'
      ? (isBlocking ? 'must_fix' : renderedFindings.length > 0 ? 'suggestions_only' : 'clean')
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
