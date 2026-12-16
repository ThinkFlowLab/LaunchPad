import { readPolicy } from '../projects/repo/configuration.js';
import { botBranchOwner, ownedBotPr } from '../review/repo.js';
import type { Store, Row } from '../storage/database.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import { stop, TaskError, type Redactor } from '../agent/common.js';
import type { Workspace } from '../agent/workspace.js';
import { GitHub } from '../github/client.js';
import { hostedMediaUrl } from '../github/hosted-pr-media.js';
import { collectPullRequestMedia, commentMediaSchema, planMarkdownMedia, publishHostedMedia, type StoredMedia } from '../github/pull-request-media.js';
import { githubWrite, type WriteCheck } from '../github/write.js';
import { taskActingRole, taskWriteTier } from './management.js';
import { effectiveWrites, grantedWrites, heldWriteRefusal, waitForPermission, waitsForPermission } from './grants.js';
import { assertRequestPullRequest, pullRequestRefusal, softwareRequest } from './pull-request.js';
import { scheduledIssueOperationAllowed } from './schedule-write.js';
import { Publisher, publicationScope } from '../github/publisher.js';
import { inlineLocation, reviewConclusions, findingTitleProblem, findingSeverityProblem, skippedFilesProblem, type SkippedFile } from '../review/findings.js';
import { recordAiReviewMetric } from '../pr-metrics/collector.js';
import { classificationLabels, hasLabelName, needsHumanIssueLabel, repositoryLabels, reviewNeedsHuman } from '../review/labels.js';
import { behaviorPath, projectLabels } from '../rules/service.js';
import { reviewLanguage } from '../github/text.js';
import { covers, projectCeiling, ceilingMessage, type WriteTier } from '../projects/ceiling.js';
import { updateTask } from './repo/tasks.js';
import type { ReviewOverlapReport } from '../review/pr-overlap.js';
import type { PublicBoards } from '../public-board/service.js';
import { executeTaskBoardDataWrite } from '../public-board/task-data.js';
import { executeTaskWorkflowDispatch } from './workflow-dispatch.js';
import { evaluateBoardDataUploadedTriggers } from '../triggers/engine.js';
import { humanDecisionSchema, validateHumanDecision, type HumanDecisionCard } from '../board/decision.js';
import { readRepository } from './repo/reads.js';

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

const fn = (name: string, description: string, properties: any, required: string[]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

/**
 * Unified formal review delivery tool (#814, #1122): works for both Pull Requests and Issues, validates diff line anchors
 * before any GitHub request, updates the single summary comment (`review_summaries`) in-place across rounds, resolves
 * fixed bot inline threads (`resolved_comments`), and applies `review_label` + valid `labels`.
 */
export const postReviewTool = fn(
  'post_review',
  'Publish a formal review on a Pull Request or Issue of this repository via Publisher.review: always a COMMENT review (never approves or requests changes), validates inline diff line anchors before sending, edits the existing bot summary comment in-place on follow-up reviews, and resolves fixed bot inline threads. Pass pull_number or issue_number (or omit to use the task target), summary (or body), optional inline comments or structured findings, optional resolved_comments / labels / conclusion / recommendation, and an optional idempotency key.',
  {
    target: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'number'],
      properties: {
        type: { type: 'string', enum: ['issue', 'pr'] },
        number: { type: 'integer', minimum: 1 },
      },
    },
    pull_number: { type: 'integer', minimum: 1 },
    issue_number: { type: 'integer', minimum: 1 },
    body: { type: 'string' },
    summary: { type: 'string' },
    comments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'line', 'body'],
        properties: {
          path: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          start_line: { type: 'integer', minimum: 1 },
          side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          start_side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          body: { type: 'string' },
        },
      },
    },
    findings: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['body', 'format'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string', maxLength: 160, description: 'Optional short one-line plain-text title of the issue, used in the grouped summary. Never put a long description or multiple lines here.' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional severity badge for the grouped summary, only when reliably known; never invent a severity.' },
          body: { type: 'string' },
          format: { type: 'string', enum: ['inline', 'discussion'] },
          path: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          start_line: { type: 'integer', minimum: 1 },
          side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          start_side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          actionable: { type: 'boolean' },
          within_goal: { type: 'boolean' },
          requires_human_decision: {
            type: 'boolean',
            description: 'True when a person must decide or act. When true, explain the background in body; when more than one viable option exists, present concrete candidate options with one recommended option and each option\'s pros and cons (for a single-path action, state it directly without inventing alternatives).',
          },
          human_action: {
            type: 'string',
            description: 'When requires_human_decision is true: one concise sentence stating what a person must decide or do (and, when comparing options, your recommended option).',
          },
          comment_id: { type: 'integer', minimum: 1 },
          selection_reason: { type: 'string' },
        },
      },
    },
    resolved_comments: { type: 'array', items: { type: 'integer', minimum: 1 } },
    skipped_files: {
      type: 'array', maxItems: 100,
      description: 'Optional explicit list of pull request files this review did not inspect, each with the reason. Only list files the review actually skipped; never infer skipped files from the absence of inline comments.',
      items: { type: 'object', additionalProperties: false, required: ['path', 'reason'], properties: { path: { type: 'string' }, reason: { type: 'string' } } },
    },
    labels: { type: 'array', items: { type: 'string' } },
    media: commentMediaSchema,
    recommendation: { type: 'string' },
    conclusion: { type: 'string', enum: [...reviewConclusions] },
    human_decision: humanDecisionSchema,
    overlapping_work: {
      type: 'array',
      maxItems: 10,
      description: 'Optional. Only on human PR reviews when repository_active_work is provided and this PR substantively overlaps an active bot development task or open bot PR in this repository: report each overlapping item so the control plane routes a convergence event to its Manager thread.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['reason'],
        properties: {
          issue_number: { type: 'integer', minimum: 1 },
          bot_pr_number: { type: 'integer', minimum: 1 },
          task_id: { type: 'string', maxLength: 120 },
          reason: { type: 'string', maxLength: 500 },
        },
      },
    },
    key: { type: 'string', maxLength: 120 },
  },
  [],
);

/** Controlled single rerun of a failed Actions run (#1122). */
export const rerunFailedRunTool = fn(
  'rerun_failed_run',
  'Request a controlled single rerun of failed jobs for a GitHub Actions workflow run when every failed job failed due to an external/transient cause. Enforces a single rerun budget per run and the issue tier from the project\'s capability ceiling and the task\'s sources.',
  {
    run_id: { type: 'integer', minimum: 1 },
    job_ids: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } },
    reason: { type: 'string' },
    evidence: { type: 'array', minItems: 1, items: { type: 'string' } },
    key: { type: 'string', maxLength: 120 },
  },
  ['job_ids', 'reason', 'evidence'],
);

const validInlineComment = (c: any) =>
  c &&
  typeof c === 'object' &&
  typeof c.path === 'string' &&
  !!c.path.trim() &&
  Number.isSafeInteger(c.line) &&
  c.line >= 1 &&
  typeof c.body === 'string' &&
  !!c.body.trim() &&
  (c.start_line === undefined || (Number.isSafeInteger(c.start_line) && c.start_line >= 1)) &&
  (c.side === undefined || ['LEFT', 'RIGHT'].includes(c.side)) &&
  (c.start_side === undefined || ['LEFT', 'RIGHT'].includes(c.start_side));

const validFinding = (f: any) =>
  f &&
  typeof f === 'object' &&
  typeof f.body === 'string' &&
  !!f.body.trim() &&
  ['inline', 'discussion'].includes(f.format) &&
  (f.format !== 'inline' ||
    f.comment_id !== undefined ||
    (typeof f.path === 'string' && !!f.path.trim() && Number.isSafeInteger(f.line) && f.line >= 1));

export interface NormalizedReviewDelivery {
  target: { type: 'issue' | 'pr'; number: number };
  key: string | null;
  summary: string;
  findings: any[];
  resolved_comments: number[];
  labels: string[];
  media_paths?: string[];
  media?: StoredMedia[];
  recommendation?: string;
  conclusion?: string;
  human_decision?: HumanDecisionCard;
  overlapping_work?: ReviewOverlapReport[];
  skipped_files?: SkippedFile[];
}

const allowedReviewKeys = new Set([
  'target',
  'pull_number',
  'issue_number',
  'body',
  'summary',
  'comments',
  'findings',
  'resolved_comments',
  'labels',
  'media',
  'recommendation',
  'conclusion',
  'human_decision',
  'overlapping_work',
  'skipped_files',
  'key',
]);

/**
 * Pure structural + diff-anchor check for `post_review`. Runs BEFORE any GitHub write is attempted; when `files` are
 * supplied for a PR target, rejects any inline comment/finding whose path/line is not in the diff hunks so GitHub never 422s.
 */
export function validateReviewDelivery(
  task: Row,
  args: any,
  files?: any[],
): { ok: true; value: NormalizedReviewDelivery } | { ok: false; error: Record<string, any> } {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !allowedReviewKeys.has(k))) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'post_review received unknown or malformed arguments. Nothing was sent.' } };
  }
  const summaryRaw = typeof args.summary === 'string' && args.summary.trim() ? args.summary : typeof args.body === 'string' ? args.body : '';
  if (!summaryRaw.trim()) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'post_review requires a non-empty summary (or body). Nothing was sent.' } };
  }
  if (args.pull_number !== undefined && args.issue_number !== undefined) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'Specify either pull_number or issue_number, not both.' } };
  }
  let target: { type: 'issue' | 'pr'; number: number } | null = null;
  if (args.target !== undefined) {
    if (
      !args.target ||
      typeof args.target !== 'object' ||
      (args.target.type !== 'issue' && args.target.type !== 'pr') ||
      !Number.isSafeInteger(args.target.number) ||
      args.target.number < 1
    ) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'target must be { type: "issue" | "pr", number: positive integer }.' } };
    }
    target = { type: args.target.type, number: Number(args.target.number) };
  } else if (args.pull_number !== undefined) {
    if (!Number.isSafeInteger(args.pull_number) || args.pull_number < 1) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'pull_number must be a positive integer.' } };
    }
    target = { type: 'pr', number: Number(args.pull_number) };
  } else if (args.issue_number !== undefined) {
    if (!Number.isSafeInteger(args.issue_number) || args.issue_number < 1) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'issue_number must be a positive integer.' } };
    }
    target = { type: 'issue', number: Number(args.issue_number) };
  } else {
    try {
      // Only the target is read: it stays readable in the row (#1403).
      const taskInput = JSON.parse(String(task.input || '{}'));
      if ((taskInput.target?.type === 'pr' || taskInput.target?.type === 'issue') && Number.isSafeInteger(taskInput.target.number) && taskInput.target.number >= 1) {
        target = { type: taskInput.target.type, number: Number(taskInput.target.number) };
      }
    } catch { /* ignore */ }
    if (!target && Number.isSafeInteger(task.object_number) && Number(task.object_number) >= 1) {
      target = { type: String(task.kind ?? '').endsWith('.pr') ? 'pr' : 'issue', number: Number(task.object_number) };
    }
  }
  if (!target) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'post_review requires pull_number, issue_number, or a task bound to a PR/Issue target.' } };
  }
  if (args.comments !== undefined && (!Array.isArray(args.comments) || !args.comments.every(validInlineComment))) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'comments must be an array of { path, line, body } with positive integer line numbers. Nothing was sent.' } };
  }
  if (args.findings !== undefined && (!Array.isArray(args.findings) || !args.findings.every(validFinding))) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'findings must be an array of { body, format } where inline findings include path and positive integer line.' } };
  }
  if (target.type === 'issue' && ((args.comments?.length ?? 0) > 0 || (args.findings ?? []).some((f: any) => f.format === 'inline'))) {
    return { ok: false, error: { error: 'inline_line_not_in_diff', detail: 'Issues have no diff; use discussion findings or summary only. Nothing was sent.' } };
  }

  const rawFindings: any[] = [];
  let seq = 1;
  for (const c of args.comments ?? []) {
    rawFindings.push({
      id: `F${seq++}`,
      body: String(c.body).trim(),
      format: 'inline',
      path: String(c.path),
      line: Number(c.line),
      side: c.side ?? 'RIGHT',
      ...(c.start_line !== undefined ? { start_line: Number(c.start_line), start_side: c.start_side ?? c.side ?? 'RIGHT' } : {}),
      actionable: true,
      requires_human_decision: false,
    });
  }
  for (const f of args.findings ?? []) {
    const titleProblem = findingTitleProblem(f.title);
    if (titleProblem) return { ok: false, error: { error: 'invalid_arguments', detail: `${titleProblem}. Nothing was sent.` } };
    const severityProblem = findingSeverityProblem(f.severity);
    if (severityProblem) return { ok: false, error: { error: 'invalid_arguments', detail: `${severityProblem}. Nothing was sent.` } };
    rawFindings.push({
      id: typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `F${seq++}`,
      body: String(f.body).trim(),
      format: f.format,
      ...(typeof f.title === 'string' && f.title.trim() ? { title: f.title.trim() } : {}),
      ...(typeof f.severity === 'string' ? { severity: f.severity } : {}),
      ...(typeof f.selection_reason === 'string' ? { selection_reason: f.selection_reason } : {}),
      ...(f.within_goal !== undefined ? { within_goal: Boolean(f.within_goal) } : {}),
      ...(f.path !== undefined ? { path: String(f.path) } : {}),
      ...(f.line !== undefined ? { line: Number(f.line) } : {}),
      ...(f.side !== undefined ? { side: f.side } : f.format === 'inline' ? { side: 'RIGHT' } : {}),
      ...(f.start_line !== undefined ? { start_line: Number(f.start_line), start_side: f.start_side ?? f.side ?? 'RIGHT' } : {}),
      ...(f.comment_id !== undefined ? { comment_id: Number(f.comment_id) } : {}),
      actionable: Boolean(f.actionable),
      requires_human_decision: Boolean(f.requires_human_decision),
      ...(typeof f.human_action === 'string' ? { human_action: f.human_action } : {}),
    });
  }

  let skippedFiles: SkippedFile[] = [];
  if (args.skipped_files !== undefined) {
    const skippedProblem = skippedFilesProblem(args.skipped_files);
    if (skippedProblem) return { ok: false, error: { error: 'invalid_arguments', detail: `${skippedProblem}. Nothing was sent.` } };
    skippedFiles = args.skipped_files.map((item: any) => ({ path: item.path.trim(), reason: item.reason.trim() }));
  }
  if (target.type === 'pr' && Array.isArray(files)) {
    const changedPaths = new Set(files.flatMap((file: any) => [file?.filename, file?.previous_filename].filter(Boolean).map(String)));
    for (const skipped of skippedFiles) {
      if (!changedPaths.has(skipped.path)) {
        return { ok: false, error: { error: 'invalid_arguments', path: skipped.path, detail: `skipped_files path ${skipped.path} is not a changed file of pull request #${target.number}. Nothing was sent.` } };
      }
    }
    for (const f of rawFindings) {
      if (f.format === 'inline' && f.comment_id === undefined) {
        const loc = inlineLocation(f, files);
        if (!loc) {
          return {
            ok: false,
            error: {
              error: 'inline_line_not_in_diff',
              path: f.path,
              line: f.line,
              side: f.side ?? 'RIGHT',
              message: `Inline comment at ${f.path}:${f.line} (${f.side ?? 'RIGHT'}) is outside the Pull Request diff hunks. Point to an added (+) or context line in the diff, or switch format to "discussion". Nothing was written to GitHub.`,
            },
          };
        }
      }
    }
  }

  const resolved = Array.isArray(args.resolved_comments)
    ? args.resolved_comments.filter((n: unknown) => Number.isSafeInteger(n) && Number(n) >= 1).map(Number)
    : [];
  const labels = Array.isArray(args.labels) ? args.labels.filter((l: unknown) => typeof l === 'string' && l.trim()).map((l: string) => l.trim()) : [];
  let mediaPaths: string[] = [];
  const reviewTexts = [summaryRaw.trim(), ...rawFindings.map(f => String(f.body || ''))];
  if (args.media !== undefined || reviewTexts.some(text => text.includes('workspace:'))) {
    try { mediaPaths = planMarkdownMedia(reviewTexts, args.media).paths; }
    catch (error) {
      if (error instanceof TaskError) return { ok: false, error: { error: error.code, detail: error.detail } };
      throw error;
    }
  }

  let overlappingWork: ReviewOverlapReport[] = [];
  if (args.overlapping_work !== undefined) {
    if (!Array.isArray(args.overlapping_work) || args.overlapping_work.length > 10) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'overlapping_work must be an array of at most 10 overlap entries. Nothing was sent.' } };
    }
    const allowedOverlapKeys = new Set(['issue_number', 'bot_pr_number', 'task_id', 'reason']);
    for (const rawItem of args.overlapping_work) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem) || Object.keys(rawItem).some(k => !allowedOverlapKeys.has(k))) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'Each overlapping_work entry may only include issue_number, bot_pr_number, task_id, and reason. Nothing was sent.' } };
      }
      const itemReason = typeof rawItem.reason === 'string' ? rawItem.reason.trim() : '';
      if (!itemReason || itemReason.length > 500) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'Each overlapping_work entry requires a non-empty reason (<= 500 chars). Nothing was sent.' } };
      }
      const issueNum = rawItem.issue_number !== undefined ? Number(rawItem.issue_number) : undefined;
      const botPrNum = rawItem.bot_pr_number !== undefined ? Number(rawItem.bot_pr_number) : undefined;
      const taskId = rawItem.task_id !== undefined ? (typeof rawItem.task_id === 'string' ? rawItem.task_id.trim() : '') : undefined;
      if (issueNum !== undefined && (!Number.isSafeInteger(issueNum) || issueNum < 1)) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'overlapping_work.issue_number must be a positive integer. Nothing was sent.' } };
      }
      if (botPrNum !== undefined && (!Number.isSafeInteger(botPrNum) || botPrNum < 1)) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'overlapping_work.bot_pr_number must be a positive integer. Nothing was sent.' } };
      }
      if (taskId !== undefined && (!taskId || taskId.length > 120)) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'overlapping_work.task_id must be a non-empty string (<= 120 chars). Nothing was sent.' } };
      }
      if (issueNum === undefined && botPrNum === undefined && taskId === undefined) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'Each overlapping_work entry must specify at least one of issue_number, bot_pr_number, or task_id. Nothing was sent.' } };
      }
      overlappingWork.push({
        ...(issueNum !== undefined ? { issue_number: issueNum } : {}),
        ...(botPrNum !== undefined ? { bot_pr_number: botPrNum } : {}),
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        reason: itemReason,
      });
    }
  }

  let humanDecision: HumanDecisionCard | undefined;
  if (args.human_decision !== undefined) {
    const checkedDecision = validateHumanDecision(args.human_decision);
    if (!checkedDecision.ok) {
      return { ok: false, error: { error: 'invalid_arguments', detail: `${checkedDecision.detail} Nothing was sent.` } };
    }
    humanDecision = checkedDecision.value;
  }

  return {
    ok: true,
    value: {
      target,
      key: typeof args.key === 'string' && args.key.trim() ? args.key.trim() : null,
      summary: summaryRaw.trim(),
      findings: rawFindings,
      resolved_comments: resolved,
      labels,
      ...(mediaPaths.length ? { media_paths: mediaPaths } : {}),
      ...(typeof args.recommendation === 'string' && args.recommendation.trim() ? { recommendation: args.recommendation.trim() } : {}),
      ...(typeof args.conclusion === 'string' && args.conclusion.trim() ? { conclusion: args.conclusion.trim() } : {}),
      ...(humanDecision ? { human_decision: humanDecision } : {}),
      ...(overlappingWork.length ? { overlapping_work: overlappingWork } : {}),
      ...(skippedFiles.length ? { skipped_files: skippedFiles } : {}),
    },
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
    await github.connect(true, undefined, { issues: 'write', pull_requests: 'write' });
    const targetObj = await github.object(normalized.target.type === 'pr' ? 'review.pr' : 'review.issue', normalized.target.number);
    await options?.validate?.(targetObj);
    const files = normalized.target.type === 'pr'
      ? (Array.isArray(options?.files) && (!task.head_sha || targetObj.head?.sha === task.head_sha)
          ? options!.files
          : await github.pages(github.path(`/pulls/${normalized.target.number}/files`)))
      : [];

    // Verify inline diff positions and explicit skipped paths against live PR files before sending ANY GitHub write.
    if (normalized.target.type === 'pr') {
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
    };

    const outputs = await publisher.review(reviewPayload, files, { language, target: normalized.target });

    if (normalized.target.type === 'pr') {
      try {
        const actionableCount = renderedFindings.filter((f: any) => f?.actionable === true).length;
        const verdict = actionableCount > 0 ? 'must_fix' : renderedFindings.length > 0 ? 'suggestions_only' : 'clean';
        const changedPaths = files.map((f: any) => String(f?.filename || '')).filter(Boolean);
        await recordAiReviewMetric(store, {
          repositoryId: String(task.repository_id),
          prNumber: normalized.target.number,
          taskId: String(task.id),
          headSha: reviewedSha === 'HEAD' ? null : reviewedSha,
          verdict,
          files: changedPaths,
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
      if (
        !args ||
        typeof args !== 'object' ||
        !Array.isArray(args.job_ids) ||
        !args.job_ids.length ||
        args.job_ids.some((id: unknown) => !Number.isSafeInteger(id) || Number(id) < 1) ||
        typeof args.reason !== 'string' ||
        !args.reason.trim() ||
        !Array.isArray(args.evidence) ||
        !args.evidence.length ||
        args.evidence.some((e: unknown) => typeof e !== 'string' || !e.trim())
      ) {
        return { error: 'invalid_arguments', detail: 'rerun_failed_run requires job_ids, reason, and evidence log lines.' };
      }
      const taskInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
      const runId = args.run_id !== undefined ? Number(args.run_id) : Number(taskInput.run_id ?? 0);
      if (!Number.isSafeInteger(runId) || runId < 1) {
        return { error: 'invalid_arguments', detail: 'rerun_failed_run requires a positive integer run_id.' };
      }
      const failure = taskInput.actions_failure;
      if (failure && runId !== taskInput.run_id) return { error: 'actions_run_identity_changed', detail: 'The requested run differs from the failure assigned to this task.' };
      const canRerun = async () => (await effectiveWrites(store, task)).includes('actions_rerun');
      // The project's rerun ledger (github_effects, in PostgreSQL) and legacy Actions scan receipts.
      const alreadyRerun = async () => (await store.pg.sql`SELECT 1 FROM github_effects e JOIN tasks t ON t.id=e.task_id
         WHERE t.repository_id=${String(task.repository_id)} AND e.kind='rerun' AND e.state IN ('inflight','unknown','recheck','sent')
           AND task_history_json(e.request)->>'run_id'=${String(runId)} LIMIT 1`).length > 0
        || (await store.pg.sql`SELECT 1 FROM actions_failure_runs WHERE repository_id=${String(task.repository_id)} AND run_id=${runId}
          AND retry_state IN ('sending','sent','unknown','denied') LIMIT 1`).length > 0;
      const spent = () => ({ error: 'rerun_budget_exhausted', run_id: runId, detail: `Run ${runId} already used its single rerun budget.` });
      if (await alreadyRerun()) return spent();
      const github = new GitHub(store, repository, redactor, guard, apiUrl);
      github.purpose = 'actions_rerun';
      try {
        await github.connect(true, undefined, { actions: 'write' });
        if (failure) {
          const live = await github.request('GET', github.path(`/actions/runs/${runId}`));
          if (live.id !== runId || live.run_attempt !== failure.attempt || live.head_sha !== failure.head_sha ||
              live.status !== 'completed' || live.conclusion !== 'failure') {
            return { error: 'actions_attempt_identity_changed', run_id: runId, detail: 'The assigned attempt is no longer the latest completed failure.' };
          }
        }
        if (await alreadyRerun()) return spent();
        const publisher = new Publisher(store, github, task, guard, undefined, () => {}, async () => {
          if (!await canRerun()) {
            const why = await heldWriteRefusal(store, task, 'actions_rerun');
            if (why && waitsForPermission(why.cause)) await waitForPermission(store, task, 'actions_rerun', why);
            stop('delivery_not_granted', 'waiting_permission');
          }
        }, scope);
        const path = github.path(`/actions/runs/${runId}/rerun-failed-jobs`);
        let sent = false;
        try {
          await publisher.effect(
            `rerun:${runId}`,
            'rerun',
            { run_id: runId, job_ids: args.job_ids, reason: args.reason.trim() },
            async () => {
              const response = await github.request('POST', path, {});
              sent = true;
              return response;
            },
            async () => null,
          );
        } catch (error) {
          // A call for the same run at once claimed the rerun first (an earlier unknown one was refused above): its budget is spent.
          if (error instanceof TaskError && error.code === 'github_publication_unknown' && await alreadyRerun()) return spent();
          throw error;
        }
        // A concurrent call can finish after our budget check. Reusing its receipt is not a second send.
        if (!sent) return spent();
        store.audit('role:' + await taskActingRole(store, task), 'actions.rerun', String(runId), String(task.repository_id));
        return { ok: true, run_id: runId, rerun_requested: true };
      } finally {
        await github.revokeTokens('actions_rerun');
      }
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
