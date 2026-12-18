import { TaskError } from '../agent/common.js';
import { commentMediaSchema, planMarkdownMedia, type StoredMedia } from '../github/pull-request-media.js';
import { inlineLocation, reviewConclusions, findingTitleProblem, findingSeverityProblem, skippedFilesProblem, type SkippedFile } from './findings.js';
import { humanDecisionSchema, validateHumanDecision, type HumanDecisionCard } from '../board/decision.js';
import type { Row } from '../storage/database.js';
import type { ReviewOverlapReport } from './pr-overlap.js';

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
