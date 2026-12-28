import { publicText, type Redactor } from '../../runner/credential-redaction.mjs';
import type { ReviewCheckBlockingConclusion } from '../tasks/grants.js';
import type { ReviewScanResult } from './pre-scan.js';

const MAX_SUMMARY_CHARS = 4000;
const MAX_REVIEW_EXCERPT_CHARS = 1800;
const MAX_SCAN_ITEMS = 10;
const MAX_ANNOTATIONS = 50;
const MAX_ANNOTATION_TITLE = 160;
const MAX_ANNOTATION_MESSAGE = 1000;

export type ReviewScanSummary = Pick<ReviewScanResult, 'status' | 'findings' | 'truncated' | 'reason'> &
  Partial<Pick<ReviewScanResult, 'changed_files' | 'scanned_files'>>;

export type ReviewVerdictSignal = 'pass' | 'veto';

export interface CodeReviewCheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'failure' | 'warning' | 'notice';
  message: string;
  title?: string;
}

export interface CodeReviewCheckInput {
  headSha: string;
  source: 'review' | 'bot';
  checkName?: string;
  scan?: ReviewScanSummary | null;
  actionableFindings?: number;
  totalFindings?: number;
  qaOutcome?: string | null;
  verdict?: ReviewVerdictSignal | null;
  blockingConclusion?: ReviewCheckBlockingConclusion;
  reviewSummary?: string | null;
  annotations?: CodeReviewCheckAnnotation[];
  existingCheckRunId?: number | null;
  prNumber?: number | null;
  minCompletedAt?: string | null;
  redactor?: Pick<Redactor, 'publicationPattern'> | null;
}

export interface CodeReviewCheckOutput {
  conclusion: 'success' | ReviewCheckBlockingConclusion;
  title: string;
  summary: string;
  annotations: CodeReviewCheckAnnotation[];
}

export interface HumanDismissOverrideFinding {
  title?: string | null;
  body_excerpt?: string | null;
  severity?: string | null;
  path?: string | null;
}

export interface HumanDismissOverrideCheckInput {
  headSha: string;
  reviewId: number;
  actorLogin: string;
  dismissedByAuthor: boolean;
  reason?: string | null;
  waivedFindings?: readonly HumanDismissOverrideFinding[];
  checkName?: string;
  existingCheckRunId?: number | null;
  prNumber?: number | null;
  minCompletedAt?: string | null;
  redactor?: Pick<Redactor, 'publicationPattern'> | null;
}

export interface HumanDismissOverrideCheckOutput {
  conclusion: 'success';
  title: string;
  summary: string;
}

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text;
};

export const clipCheckTitle = (title: string): string => clip(title, 160);
export const clipCheckSummary = (summary: string): string => clip(summary, MAX_SUMMARY_CHARS);

const safeText = (value: unknown, redactor?: Pick<Redactor, 'publicationPattern'> | null): string => {
  const raw = String(value ?? '');
  if (!raw) return '';
  return redactor ? publicText(raw, redactor) : raw;
};

/**
 * Converts blocking inline PR findings into GitHub Check Run annotations (max 50 per request).
 * Non-inline or non-actionable findings stay in the review summary without cluttering diff failure markers.
 */
export function buildCodeReviewAnnotations(
  findings: readonly any[],
  redactor?: Pick<Redactor, 'publicationPattern'> | null,
): CodeReviewCheckAnnotation[] {
  const annotations: CodeReviewCheckAnnotation[] = [];
  for (const finding of findings) {
    if (annotations.length >= MAX_ANNOTATIONS) break;
    if (!finding || finding.format !== 'inline' || finding.actionable !== true) continue;
    const path = typeof finding.path === 'string' ? finding.path.trim() : '';
    const line = Number(finding.line);
    if (!path || !Number.isSafeInteger(line) || line < 1) continue;
    const rawStart = finding.start_line !== undefined ? Number(finding.start_line) : line;
    const startLine = Number.isSafeInteger(rawStart) && rawStart >= 1 && rawStart <= line ? rawStart : line;
    const titleRaw = typeof finding.title === 'string' && finding.title.trim()
      ? finding.title.trim()
      : (typeof finding.id === 'string' && finding.id.trim() ? `${finding.id.trim()} 待修复问题` : '待修复问题');
    const messageRaw = safeText(finding.body ?? titleRaw, redactor).trim();
    if (!messageRaw) continue;
    annotations.push({
      path,
      start_line: startLine,
      end_line: line,
      annotation_level: 'failure',
      title: clip(safeText(titleRaw, redactor).replace(/[\r\n]+/g, ' '), MAX_ANNOTATION_TITLE),
      message: clip(messageRaw, MAX_ANNOTATION_MESSAGE),
    });
  }
  return annotations;
}

/**
 * A deterministic verdict for the `launchpad/code-review` Check Run. Blocking sources are explicit prompt/skill veto
 * (`verdict === 'veto'`), must-fix review findings (`actionable > 0`), high-severity deterministic pre-scan findings
 * (reused from `review_scan`), and — for a Bot PR — internal QA that did not pass. `verdict: 'pass'` can never
 * override actionable findings or deterministic pre-scan hits. An unavailable pre-scan never blocks a review by itself.
 */
export function codeReviewCheckOutput(input: CodeReviewCheckInput): CodeReviewCheckOutput {
  const scan = input.scan ?? null;
  const scanFindings = Array.isArray(scan?.findings) ? scan!.findings : [];
  const scanIssues = scan?.status === 'issues' || scanFindings.length > 0;
  const actionable = Number.isFinite(Number(input.actionableFindings)) ? Math.max(0, Math.trunc(Number(input.actionableFindings))) : 0;
  const total = Number.isFinite(Number(input.totalFindings)) ? Math.max(0, Math.trunc(Number(input.totalFindings))) : 0;
  const qaOutcome = String(input.qaOutcome ?? '');
  const qaPassed = qaOutcome === 'pass' || qaOutcome === 'pass_with_issues';
  const vetoed = input.verdict === 'veto';
  const blocking = vetoed || actionable > 0 || scanIssues || (input.source === 'bot' && !qaPassed);
  const blockingConclusion: ReviewCheckBlockingConclusion = input.blockingConclusion === 'failure' ? 'failure' : 'action_required';
  const head = String(input.headSha || '').toLowerCase();
  const lines: string[] = [`提交：\`${head || 'unknown'}\``];

  if (input.source === 'bot') {
    lines.push(`内部独立检视与 QA 验收：${qaPassed ? '通过' : '未通过'}${qaOutcome ? `（${qaOutcome}）` : ''}`);
    lines.push('确定性安全扫描（推送门禁）：通过');
  } else {
    const verdictNote = vetoed ? '（已否决）' : '';
    lines.push(`语义检视：${actionable} 条待修复问题，共 ${total} 条发现${verdictNote}`);
    if (scan) {
      const counts = [
        typeof scan.changed_files === 'number' ? `变更 ${scan.changed_files} 个文件` : '',
        typeof scan.scanned_files === 'number' ? `扫描 ${scan.scanned_files} 个文件` : '',
      ].filter(Boolean).join('，');
      lines.push(`确定性前置扫描（review_scan）：${String(scan.status || 'unknown')}（${scanFindings.length} 项命中${counts ? `，${counts}` : ''}${scan.reason ? `；原因：${clip(scan.reason, 160)}` : ''}）`);
    } else {
      lines.push('确定性前置扫描（review_scan）：未运行');
    }
  }

  if (scanFindings.length) {
    lines.push('', '扫描命中：');
    for (const finding of scanFindings.slice(0, MAX_SCAN_ITEMS)) {
      lines.push(`- ${clip(`${String(finding.rule || '')} ${String(finding.path || '')}`.trim(), 220)}`);
    }
    if (scanFindings.length > MAX_SCAN_ITEMS || scan?.truncated) {
      lines.push(`- …（其余 ${Math.max(0, scanFindings.length - MAX_SCAN_ITEMS)} 项已省略）`);
    }
  }
  if (vetoed && actionable === 0 && !scanIssues) {
    lines.push('', '检视结论为否决：请根据检视摘要修改并推送新提交后重新检视。');
  } else if (actionable > 0) {
    lines.push('', '存在待修复问题：修复并重新检视后会自动更新本检查。');
  }
  if (input.source === 'bot' && !qaPassed) lines.push('', '内部独立检视与 QA 未通过，本检查不会落绿。');

  const reviewExcerpt = safeText(input.reviewSummary ?? '', input.redactor).trim();
  if (reviewExcerpt) {
    lines.push('', '---', '', clip(reviewExcerpt, MAX_REVIEW_EXCERPT_CHARS));
  }

  const title = blocking
    ? (input.source === 'bot'
      ? '内部检视或 QA 未通过'
      : vetoed && actionable === 0 && !scanIssues
        ? '检视未通过：已否决'
        : '发现问题')
    : (input.source === 'bot' ? '内部检视与 QA 已通过' : '检视通过：未发现问题');

  const annotations = Array.isArray(input.annotations) ? input.annotations.slice(0, MAX_ANNOTATIONS) : [];
  return {
    conclusion: blocking ? blockingConclusion : 'success',
    title,
    summary: clipCheckSummary(lines.join('\n')),
    annotations,
  };
}

/**
 * Formats the deterministic green Check Run output when a human dismisses the bot's blocking
 * `CHANGES_REQUESTED` review via GitHub's native Dismiss review action. Transparently records the
 * actor, whether the PR author self-dismissed, the dismissal reason (when available), and a summary
 * of the original blocking findings waived for this commit.
 */
export function humanDismissOverrideCheckOutput(input: HumanDismissOverrideCheckInput): HumanDismissOverrideCheckOutput {
  const head = String(input.headSha || '').toLowerCase();
  const safeActor = safeText(input.actorLogin, input.redactor).replace(/[\r\n`]+/g, ' ').trim() || 'unknown';
  const safeReason = safeText(input.reason ?? '', input.redactor).replace(/\r\n/g, '\n').trim();
  const findings = Array.isArray(input.waivedFindings) ? input.waivedFindings : [];
  const title = clipCheckTitle(
    input.dismissedByAuthor
      ? `由 PR 作者 @${safeActor} 自行撤销阻断并放行`
      : `由 @${safeActor} 撤销阻断并放行`,
  );
  const lines: string[] = [
    `提交：\`${head || 'unknown'}\``,
    `操作人：\`@${safeActor}\`（${input.dismissedByAuthor ? 'PR 作者自行撤销' : '审阅人撤销'}，Review #${Number(input.reviewId) || 0}）`,
    `撤销理由：${safeReason ? clip(safeReason, 600) : '未填写'}`,
    `作用范围：已跟随 GitHub 原生 Dismiss review 权限放行当前提交 \`${head ? head.slice(0, 7) : 'unknown'}\` 及当时存在的阻塞项；后续推送新提交仍会正常检视。`,
  ];
  if (findings.length > 0) {
    lines.push('', `原阻塞项摘要（${findings.length} 项）：`);
    for (const item of findings.slice(0, MAX_SCAN_ITEMS)) {
      const sev = typeof item?.severity === 'string' && item.severity.trim() ? `[${item.severity.trim()}] ` : '';
      const rawLabel = (typeof item?.title === 'string' && item.title.trim())
        || (typeof item?.body_excerpt === 'string' && item.body_excerpt.trim())
        || '待修复问题';
      const label = clip(safeText(rawLabel, input.redactor).replace(/[\r\n]+/g, ' ').trim(), 200);
      const path = typeof item?.path === 'string' && item.path.trim()
        ? `（\`${clip(safeText(item.path.trim(), input.redactor).replace(/[\r\n`]+/g, ''), 160)}\`）`
        : '';
      lines.push(`- ${sev}${label}${path}`);
    }
    if (findings.length > MAX_SCAN_ITEMS) {
      lines.push(`- …（其余 ${findings.length - MAX_SCAN_ITEMS} 项已省略）`);
    }
  }
  return {
    conclusion: 'success',
    title,
    summary: clipCheckSummary(lines.join('\n')),
  };
}
