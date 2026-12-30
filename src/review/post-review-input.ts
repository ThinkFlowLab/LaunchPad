import { TaskError } from '../agent/common.js';
import { commentMediaSchema, planMarkdownMedia, type StoredMedia } from '../github/pull-request-media.js';
import { findingSuggestionLimit, findingSuggestionProblem, inlineLocation, reviewConclusions, findingTitleProblem, findingSeverityProblem, findingRuleIdProblem, skippedFilesProblem, type SkippedFile } from './findings.js';
import { normalizeRuleId } from './rule-catalog.js';
import { humanDecisionSchema, validateHumanDecision, type HumanDecisionCard } from '../board/decision.js';
import type { Row } from '../storage/database.js';
import type { ReviewOverlapReport } from './pr-overlap.js';
import { REVIEW_CHECK_NAME_PATTERN } from './check-names.js';
import type { ReviewVerdictSignal } from './check-run.js';
import {
  complianceProblem,
  linkedIssueNumberList,
  normalizeCompliance,
  normalizeWalkthrough,
  reviewEnrichmentProblem,
  walkthroughProblem,
  type IssueCompliance,
  type ReviewWalkthrough,
} from './walkthrough.js';

const fn = (name: string, description: string, properties: any, required: string[]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

/**
 * Unified formal review delivery tool (#814, #1122): works for both Pull Requests and Issues, validates diff line anchors
 * before any GitHub request, updates the single summary comment (`review_summaries`) in-place across rounds, resolves
 * fixed bot inline threads (`resolved_comments`), applies `review_label` + valid `labels`, and on Issues supports
 * control-plane-guarded `remove_labels` and non-overwriting `assignees` for one-shot review + triage.
 */
export const postReviewTool = fn(
  'post_review',
  'Publish a formal review on a Pull Request or Issue of this repository via Publisher.review: never approves a PR; publishes COMMENT by default or REQUEST_CHANGES when blocking and enabled by project policy; validates inline diff line anchors before sending, edits the existing bot summary comment in-place on follow-up reviews, updates the PR check run (red/green), and resolves closed bot inline threads (fixed in code, disproved by code facts, or settled by a trusted maintainer/Code Owner—even on the same commit). Pass pull_number or issue_number (or omit to use the task target), summary (or body), optional inline comments or structured findings, optional verdict ("pass" | "veto") / review_event ("COMMENT" | "REQUEST_CHANGES") / check_name ("launchpad/...") for PR reviews, optional remove_labels / assignees for Issue reviews only (guarded by capability_ceiling >= issue and never overwriting existing assignees), optional resolved_comments / labels / conclusion / recommendation, and an optional idempotency key.',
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
          title: { type: 'string', maxLength: 160, description: 'Short one-line plain-text title of the finding for the grouped summary (recommended on every finding). Never put a long description or multiple lines here.' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Reliable severity badge for the grouped summary (high/medium for blocking defects; low/medium for non-blocking suggestions); never invent a severity.' },
          rule_id: { type: 'string', description: 'Stable rule identifier for review telemetry (recommended on every finding): a built-in review rule (e.g. review.logic, review.concurrency, review.resource-leak, review.security, review.api-compat, review.error-handling, review.performance, review.goal, review.fit, review.simpler, review.proof, review.general), skill:<name>, or check:<key>.' },
          body: { type: 'string' },
          format: { type: 'string', enum: ['inline', 'discussion'] },
          path: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          start_line: { type: 'integer', minimum: 1 },
          side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          start_side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
          actionable: {
            type: 'boolean',
            description: 'Whether this finding blocks merge. Set true for must-fix defects, broken contracts, missing core proof, or blocking human decisions (blocks Check Run and triggers REQUEST_CHANGES when enabled). Set false for optional non-blocking suggestions (minor doc/wording polish, rare edge-case notes, local readability tips) that stay informational without blocking merge.',
          },
          within_goal: { type: 'boolean' },
          requires_human_decision: {
            type: 'boolean',
            description: 'True when a person must decide or act. When true, explain the background in body; when more than one viable option exists, present concrete candidate options with one recommended option and each option\'s pros and cons (for a single-path action, state it directly without inventing alternatives).',
          },
          human_action: {
            type: 'string',
            description: 'When requires_human_decision is true: one concise sentence stating what a person must decide or do (and, when comparing options, your recommended option).',
          },
          comment_id: {
            type: 'integer',
            minimum: 1,
            description: 'On follow-up or same-head reviews, when this finding refers to one of this bot\'s earlier open top-level inline comments that still applies: pass its numeric id from bot_inline_comments / review_comments.json so the control plane keeps the existing thread untouched instead of reposting a duplicate comment, and links to it in the summary.',
          },
          selection_reason: { type: 'string' },
          suggested_replacement: {
            type: 'string', maxLength: findingSuggestionLimit,
            description: 'For a local, deterministic, directly replaceable fix on this inline finding: the exact replacement content for the anchored range (the single line, or the whole start_line..line range), rendered by the control plane as a one-click GitHub suggestion the author can commit. Only with format inline, side RIGHT, and no comment_id; never for new files, design choices, multi-site changes, or anything a commit of this range could not fix alone.',
          },
        },
      },
    },
    resolved_comments: {
      type: 'array',
      items: { type: 'integer', minimum: 1 },
      description: 'IDs (from review_comments.json) of this bot\'s earlier top-level inline comments that are now closed—fixed in code, verified as false positives/already mitigated against code facts, or explicitly settled by a trusted maintainer or matching Code Owner. Works even on the same commit without a new push; the control plane resolves only this bot\'s own top-level review threads.',
    },
    skipped_files: {
      type: 'array', maxItems: 100,
      description: 'Optional explicit list of pull request files this review did not inspect, each with the reason. Only list files the review actually skipped; never infer skipped files from the absence of inline comments.',
      items: { type: 'object', additionalProperties: false, required: ['path', 'reason'], properties: { path: { type: 'string' }, reason: { type: 'string' } } },
    },
    walkthrough: {
      type: 'object',
      additionalProperties: false,
      required: ['layers', 'impact'],
      description: 'Required on pull requests with at least 10 changed files or 300 changed lines: a concise review walkthrough grouped by business/module logic (in logical order, not alphabetical file order), plus the impact of the change. The control plane renders it as a collapsed section in the summary comment.',
      properties: {
        layers: {
          type: 'array', minItems: 1, maxItems: 8,
          items: {
            type: 'object', additionalProperties: false, required: ['title', 'summary'],
            properties: {
              title: { type: 'string', maxLength: 160, description: 'Short single-line plain-text layer title.' },
              summary: { type: 'string', maxLength: 1000 },
              files: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', maxLength: 500 } },
            },
          },
        },
        impact: { type: 'string', maxLength: 1000 },
      },
    },
    compliance: {
      type: 'array',
      maxItems: 5,
      description: 'Required when the pull request links one or more Issues with closing keywords (Fixes/Closes/Resolves #N): one entry per linked Issue, checking each core requirement from its linked_issues context against the changed code as covered or missing (with evidence when covered). The control plane renders this in the summary comment (expanded when any requirement is missing, collapsed when all are covered).',
      items: {
        type: 'object', additionalProperties: false, required: ['issue_number', 'requirements'],
        properties: {
          issue_number: { type: 'integer', minimum: 1 },
          requirements: {
            type: 'array', minItems: 1, maxItems: 30,
            items: {
              type: 'object', additionalProperties: false, required: ['requirement', 'status'],
              properties: {
                requirement: { type: 'string', maxLength: 500 },
                status: { type: 'string', enum: ['covered', 'missing'] },
                evidence: { type: 'string', maxLength: 500 },
              },
            },
          },
        },
      },
    },
    labels: { type: 'array', items: { type: 'string' } },
    remove_labels: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', maxLength: 100 },
      description: 'Optional (Issue reviews only): existing conflicting or obsolete label names to remove (for example cleaning up an outdated priority label). Rejected on Pull Request targets. Control plane requires capability_ceiling >= issue, never removes platform-managed/protected labels or labels also in labels, and ignores missing labels (404).',
    },
    assignees: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', maxLength: 39 },
      description: 'Optional (Issue reviews only): GitHub logins (without "@") to assign based on trusted repository triage/ownership rules or an explicit request. Rejected on Pull Request targets. Control plane requires capability_ceiling >= issue and never overwrites existing assignees (skips if the Issue already has any assignee).',
    },
    verdict: {
      type: 'string',
      enum: ['pass', 'veto'],
      description: 'Optional (Pull Request reviews only): explicit pass/veto signal for the PR Check Run when project instructions or skills define veto criteria (including holding the merge gate for a verified unblocked high-severity peer-raised defect without duplicating inline comments). Passing "pass" never overrides actionable findings or deterministic security pre-scan hits. Put any scoring, peer attribution, or workflow guidance directly in summary.',
    },
    review_event: {
      type: 'string',
      enum: ['COMMENT', 'REQUEST_CHANGES'],
      description: 'Optional (Pull Request reviews only): never approves; REQUEST_CHANGES takes effect only when the review is blocking and the project enables review_request_changes_on_veto.',
    },
    check_name: {
      type: 'string',
      maxLength: 74,
      description: 'Optional (Pull Request reviews only): namespaced Check Run name matching ^launchpad/[a-z0-9][a-z0-9._-]{0,63}$ (defaults to "launchpad/code-review").',
    },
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

export const MAX_REVIEW_ASSIGNEES = 10;
export const MAX_REVIEW_REMOVE_LABELS = 20;
const GITHUB_LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;

export interface NormalizedReviewDelivery {
  target: { type: 'issue' | 'pr'; number: number };
  key: string | null;
  summary: string;
  findings: any[];
  resolved_comments: number[];
  labels: string[];
  remove_labels?: string[];
  assignees?: string[];
  verdict?: ReviewVerdictSignal;
  review_event?: 'COMMENT' | 'REQUEST_CHANGES';
  check_name?: string;
  media_paths?: string[];
  media?: StoredMedia[];
  recommendation?: string;
  conclusion?: string;
  human_decision?: HumanDecisionCard;
  overlapping_work?: ReviewOverlapReport[];
  skipped_files?: SkippedFile[];
  walkthrough?: ReviewWalkthrough;
  compliance?: IssueCompliance[];
}

export const allowedReviewKeys = new Set([
  'target',
  'pull_number',
  'issue_number',
  'body',
  'summary',
  'comments',
  'findings',
  'resolved_comments',
  'labels',
  'remove_labels',
  'assignees',
  'verdict',
  'review_event',
  'check_name',
  'media',
  'recommendation',
  'conclusion',
  'human_decision',
  'overlapping_work',
  'skipped_files',
  'walkthrough',
  'compliance',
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
  const taskInputForReview = (() => { try { return JSON.parse(String(task.input || '{}')); } catch { return {}; } })();
  const linkedIssues = taskInputForReview.linked_issues;
  const reviewChangedPaths = target.type === 'pr' && Array.isArray(files)
    ? new Set(files.flatMap((file: any) => [file?.filename, file?.previous_filename].filter(Boolean).map(String)))
    : undefined;
  if (target.type === 'issue' && (args.walkthrough !== undefined || args.compliance !== undefined)) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'walkthrough and compliance apply only to Pull Request reviews. Nothing was sent.' } };
  }
  if (target.type === 'issue' && (args.verdict !== undefined || args.review_event !== undefined || args.check_name !== undefined)) {
    return { ok: false, error: { error: 'invalid_arguments', detail: 'verdict, review_event, and check_name apply only to Pull Request reviews. Nothing was sent.' } };
  }
  let verdict: ReviewVerdictSignal | undefined;
  if (args.verdict !== undefined) {
    if (args.verdict !== 'pass' && args.verdict !== 'veto') {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'verdict must be "pass" or "veto". Nothing was sent.' } };
    }
    verdict = args.verdict;
  }
  let reviewEvent: 'COMMENT' | 'REQUEST_CHANGES' | undefined;
  if (args.review_event !== undefined) {
    if (args.review_event !== 'COMMENT' && args.review_event !== 'REQUEST_CHANGES') {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'review_event must be "COMMENT" or "REQUEST_CHANGES" (post_review never approves). Nothing was sent.' } };
    }
    reviewEvent = args.review_event;
  }
  let checkName: string | undefined;
  if (args.check_name !== undefined) {
    if (typeof args.check_name !== 'string' || !REVIEW_CHECK_NAME_PATTERN.test(args.check_name.trim())) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'check_name must match ^launchpad/[a-z0-9][a-z0-9._-]{0,63}$. Nothing was sent.' } };
    }
    checkName = args.check_name.trim();
  }
  if (args.walkthrough !== undefined) {
    const problem = walkthroughProblem(args.walkthrough, reviewChangedPaths);
    if (problem) return { ok: false, error: { error: 'invalid_arguments', detail: `${problem}. Nothing was sent.` } };
  }
  if (args.compliance !== undefined) {
    const problem = complianceProblem(args.compliance, linkedIssueNumberList(linkedIssues));
    if (problem) return { ok: false, error: { error: 'invalid_arguments', detail: `${problem}. Nothing was sent.` } };
  }
  const enrichmentProblem = reviewEnrichmentProblem(
    target.type,
    { hasWalkthrough: args.walkthrough !== undefined, hasCompliance: args.compliance !== undefined },
    target.type === 'pr' ? files : undefined,
    linkedIssues,
  );
  if (enrichmentProblem) {
    return { ok: false, error: { error: enrichmentProblem.code, detail: enrichmentProblem.detail } };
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
    const ruleProblem = findingRuleIdProblem(f.rule_id);
    if (ruleProblem) return { ok: false, error: { error: 'invalid_arguments', detail: `${ruleProblem}. Nothing was sent.` } };
    const suggestionProblem = findingSuggestionProblem(f);
    if (suggestionProblem) return { ok: false, error: { error: 'invalid_arguments', detail: `${suggestionProblem}. Nothing was sent.` } };
    const ruleId = f.rule_id !== undefined ? normalizeRuleId(f.rule_id) : null;
    rawFindings.push({
      id: typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `F${seq++}`,
      body: String(f.body).trim(),
      format: f.format,
      ...(typeof f.title === 'string' && f.title.trim() ? { title: f.title.trim() } : {}),
      ...(typeof f.severity === 'string' ? { severity: f.severity } : {}),
      ...(ruleId ? { rule_id: ruleId } : {}),
      ...(f.path !== undefined ? { path: String(f.path) } : {}),
      ...(f.line !== undefined ? { line: Number(f.line) } : {}),
      ...(f.side !== undefined ? { side: f.side } : f.format === 'inline' ? { side: 'RIGHT' } : {}),
      ...(f.start_line !== undefined ? { start_line: Number(f.start_line), start_side: f.start_side ?? f.side ?? 'RIGHT' } : {}),
      ...(f.suggested_replacement !== undefined ? { suggested_replacement: f.suggested_replacement } : {}),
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
      // A suggestion that cannot anchor degrades into the summary comment at publish time instead of rejecting the
      // delivery (#133); every other unanchored inline comment is still a hard error.
      if (f.format === 'inline' && f.comment_id === undefined && f.suggested_replacement === undefined) {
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
  const labels: string[] = [];
  const seenLabels = new Set<string>();
  for (const raw of Array.isArray(args.labels) ? args.labels : []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    labels.push(trimmed);
  }

  let assignees: string[] = [];
  if (args.assignees !== undefined) {
    if (!Array.isArray(args.assignees)) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'assignees must be an array of GitHub login strings. Nothing was sent.' } };
    }
    if (args.assignees.length > MAX_REVIEW_ASSIGNEES) {
      return { ok: false, error: { error: 'invalid_arguments', detail: `assignees supports at most ${MAX_REVIEW_ASSIGNEES} GitHub logins. Nothing was sent.` } };
    }
    const seenAssignees = new Set<string>();
    for (const raw of args.assignees) {
      if (typeof raw !== 'string') {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'assignees must contain only non-empty GitHub login strings. Nothing was sent.' } };
      }
      const trimmed = raw.trim();
      if (!trimmed || !GITHUB_LOGIN_PATTERN.test(trimmed)) {
        return { ok: false, error: { error: 'invalid_arguments', detail: `Invalid GitHub login in assignees ("${trimmed.slice(0, 60)}"). Pass plain GitHub usernames without "@". Nothing was sent.` } };
      }
      const key = trimmed.toLowerCase();
      if (!seenAssignees.has(key)) {
        seenAssignees.add(key);
        assignees.push(trimmed);
      }
    }
    if (target.type === 'pr' && assignees.length > 0) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'assignees applies only to Issue reviews (not Pull Request reviews). Nothing was sent.' } };
    }
  }

  let removeLabels: string[] = [];
  if (args.remove_labels !== undefined) {
    if (!Array.isArray(args.remove_labels)) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'remove_labels must be an array of label name strings. Nothing was sent.' } };
    }
    if (args.remove_labels.length > MAX_REVIEW_REMOVE_LABELS) {
      return { ok: false, error: { error: 'invalid_arguments', detail: `remove_labels supports at most ${MAX_REVIEW_REMOVE_LABELS} label names. Nothing was sent.` } };
    }
    const seenRemove = new Set<string>();
    const rawRemove: string[] = [];
    for (const raw of args.remove_labels) {
      if (typeof raw !== 'string') {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'remove_labels must contain only non-empty label name strings. Nothing was sent.' } };
      }
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 100 || /[\u0000-\u001f]/.test(trimmed)) {
        return { ok: false, error: { error: 'invalid_arguments', detail: 'remove_labels entries must be non-empty strings (<= 100 chars, no control characters). Nothing was sent.' } };
      }
      const key = trimmed.toLowerCase();
      if (!seenRemove.has(key)) {
        seenRemove.add(key);
        rawRemove.push(trimmed);
      }
    }
    if (target.type === 'pr' && rawRemove.length > 0) {
      return { ok: false, error: { error: 'invalid_arguments', detail: 'remove_labels applies only to Issue reviews (not Pull Request reviews). Nothing was sent.' } };
    }
    removeLabels = rawRemove.filter(name => !seenLabels.has(name.toLowerCase()));
  }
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

  const walkthrough = args.walkthrough !== undefined ? normalizeWalkthrough(args.walkthrough) : undefined;
  const compliance = args.compliance !== undefined ? normalizeCompliance(args.compliance) : undefined;

  return {
    ok: true,
    value: {
      target,
      key: typeof args.key === 'string' && args.key.trim() ? args.key.trim() : null,
      summary: summaryRaw.trim(),
      findings: rawFindings,
      resolved_comments: resolved,
      labels,
      ...(removeLabels.length ? { remove_labels: removeLabels } : {}),
      ...(assignees.length ? { assignees } : {}),
      ...(verdict ? { verdict } : {}),
      ...(reviewEvent ? { review_event: reviewEvent } : {}),
      ...(checkName ? { check_name: checkName } : {}),
      ...(mediaPaths.length ? { media_paths: mediaPaths } : {}),
      ...(typeof args.recommendation === 'string' && args.recommendation.trim() ? { recommendation: args.recommendation.trim() } : {}),
      ...(typeof args.conclusion === 'string' && args.conclusion.trim() ? { conclusion: args.conclusion.trim() } : {}),
      ...(humanDecision ? { human_decision: humanDecision } : {}),
      ...(overlappingWork.length ? { overlapping_work: overlappingWork } : {}),
      ...(skippedFiles.length ? { skipped_files: skippedFiles } : {}),
      ...(walkthrough ? { walkthrough } : {}),
      ...(compliance ? { compliance } : {}),
    },
  };
}
