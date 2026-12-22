import { stop } from '../agent/common.js';
import { normalizeRuleId } from './rule-catalog.js';
export const retiredReviewFields = ['requires_code_change', 'issue_requests_code', 'clarification_required', 'implementation_goal', 'request_quote'];
/** The conclusions of an Issue review (#1026), defined in docs/prompts/issue-review.md. */
export const reviewConclusions = ['ready_for_development', 'needs_information', 'human_decision_required', 'no_code_change'] as const;
export const reviewSeverities = ['low', 'medium', 'high'] as const;
export const findingTitleLimit = 160;
export const skippedFilesLimit = 100;
export interface SkippedFile { path: string; reason: string }
/** A short single-line plain-text title for a finding (#81). */
export function findingTitleProblem(title: unknown): string | null {
  if (title === undefined) return null;
  if (typeof title !== 'string') return 'finding.title must be a string';
  const value = title.trim();
  if (!value) return 'finding.title must be a non-empty string';
  if (/[\r\n]/.test(value)) return 'finding.title must be a single line';
  if (value.length > findingTitleLimit) return `finding.title must be at most ${findingTitleLimit} characters`;
  return null;
}
export function findingSeverityProblem(severity: unknown): string | null {
  if (severity === undefined) return null;
  if (typeof severity !== 'string' || !(reviewSeverities as readonly string[]).includes(severity)) return 'finding.severity must be one of low, medium, high';
  return null;
}
export function findingRuleIdProblem(ruleId: unknown): string | null {
  if (ruleId === undefined) return null;
  if (normalizeRuleId(ruleId) === null) return 'finding.rule_id must be a built-in review rule (review.logic, ...), skill:<name>, or check:<key>';
  return null;
}
export function skippedFileProblem(item: any): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'each skipped_files entry must be an object with path and reason';
  if (Object.keys(item).some(key => !['path', 'reason'].includes(key))) return 'skipped_files entries may only include path and reason';
  if (typeof item.path !== 'string' || !item.path.trim() || /[\r\n]/.test(item.path) || item.path.trim().length > 500) return 'skipped_files.path must be a non-empty single-line string (<= 500 chars)';
  if (typeof item.reason !== 'string' || !item.reason.trim() || item.reason.trim().length > 1000) return 'skipped_files.reason must be a non-empty string (<= 1000 chars)';
  return null;
}
export function skippedFilesProblem(list: unknown): string | null {
  if (list === undefined) return null;
  if (!Array.isArray(list) || list.length > skippedFilesLimit) return `skipped_files must be an array of at most ${skippedFilesLimit} entries`;
  for (const item of list) { const problem = skippedFileProblem(item); if (problem) return problem; }
  return null;
}
/** The commit-suggestion patch (#133): the exact replacement content an inline finding's anchored range can take. */
export const findingSuggestionLimit = 4000;
/**
 * A `suggested_replacement` is only valid on a fresh inline finding anchored on the new side of the diff: GitHub's
 * one-click suggestion commits the lines the review comment anchors, so a discussion finding, a carried earlier
 * comment (`comment_id`, not posted again) or a LEFT-side anchor cannot carry one.
 */
export function findingSuggestionProblem(finding: any): string | null {
  const suggestion = finding?.suggested_replacement;
  if (suggestion === undefined) return null;
  if (finding?.format !== 'inline') return 'suggested_replacement is only allowed on an inline finding; a discussion finding explains its fix in the body';
  if (finding?.comment_id !== undefined) return 'suggested_replacement cannot be combined with comment_id: an earlier comment that still applies is not posted again';
  if (typeof suggestion !== 'string' || !suggestion.trim()) return 'suggested_replacement must be a non-empty string';
  if (suggestion.length > findingSuggestionLimit) return `suggested_replacement must be at most ${findingSuggestionLimit} characters`;
  if (finding.side !== undefined && finding.side !== 'RIGHT') return 'suggested_replacement requires side RIGHT, the new side of the diff a suggestion commits';
  if (finding.start_line !== undefined && finding.start_side !== undefined && finding.start_side !== 'RIGHT') return 'suggested_replacement requires start_side RIGHT, the new side of the diff a suggestion commits';
  return null;
}
export function validateReview(value: any) {
  if (value?.product_defect !== undefined && typeof value.product_defect !== 'boolean') stop('model_review_invalid');
  if (!value || typeof value.summary !== 'string' || value.summary.length > 16000 || !Array.isArray(value.findings) || value.findings.length > 100
    || value.recommendation !== undefined && (typeof value.recommendation !== 'string' || value.recommendation.length > 2000) || value.event !== undefined
    || value.conclusion !== undefined && !(reviewConclusions as readonly unknown[]).includes(value.conclusion)
    || value.labels !== undefined && (!Array.isArray(value.labels) || value.labels.length > 20 || value.labels.some((l: unknown) => typeof l !== 'string' || l.length > 50))) stop('model_review_invalid', undefined, '检视结果的必填字段、类型或长度无效，请检查 finish_review 输出格式。');
  const skippedProblem = skippedFilesProblem(value.skipped_files);
  if (skippedProblem) stop('model_review_invalid', undefined, `检视结果的 skipped_files 无效：${skippedProblem}。请检查 finish_review 输出格式。`);
  for (const finding of value.findings) if (!finding || typeof finding.body !== 'string' || finding.body.length > 16000 || !['discussion','inline'].includes(finding.format)
    || typeof finding.selection_reason !== 'string' || finding.selection_reason.length > 2000 || finding.event !== undefined) stop('model_finding_invalid', undefined, '检视意见的正文、位置类型或选择原因格式无效，或包含不允许的 event 字段。');
  for(const finding of value.findings)if(['actionable','within_goal','requires_human_decision'].some(key=>finding[key]!==undefined&&typeof finding[key]!=='boolean'))stop('model_finding_invalid', undefined, '检视意见中的 actionable、within_goal 和 requires_human_decision 必须为布尔值。');
  for(const finding of value.findings)if(finding.comment_id!==undefined&&(!Number.isSafeInteger(finding.comment_id)||finding.comment_id<1))stop('model_finding_invalid', undefined, '检视意见的 comment_id 必须是行内评论 ID（正整数）。');
  for(const finding of value.findings)if(finding.human_action!==undefined&&(typeof finding.human_action!=='string'||finding.human_action.length>2000))stop('model_finding_invalid', undefined, '检视意见的 human_action 必须是不超过 2000 字符的字符串。');
  for(const finding of value.findings){const suggestionProblem=findingSuggestionProblem(finding);if(suggestionProblem)stop('model_finding_invalid', undefined, `检视意见的 ${suggestionProblem}。`);}
  for (const finding of value.findings) {
    const titleProblem = findingTitleProblem(finding.title);
    if (titleProblem) stop('model_finding_invalid', undefined, `${titleProblem}。`);
    const severityProblem = findingSeverityProblem(finding.severity);
    if (severityProblem) stop('model_finding_invalid', undefined, `${severityProblem}。`);
    if (finding.rule_id !== undefined) {
      const normalized = normalizeRuleId(finding.rule_id);
      if (normalized === null) stop('model_finding_invalid', undefined, '检视意见的 rule_id 必须是内置 review 规则、skill:<name> 或 check:<key>。');
      finding.rule_id = normalized;
    }
  }
  // The authorization fields a review returned before #815 are dropped, so nothing reads them: whether to develop is the
  // Manager's decision, with a basis the control plane checks.
  for (const key of retiredReviewFields) delete value[key];
  if(value.resolved_comments!==undefined&&(!Array.isArray(value.resolved_comments)||value.resolved_comments.length>200||value.resolved_comments.some((id:unknown)=>!Number.isSafeInteger(id)||Number(id)<1)))stop('model_review_invalid', undefined, '检视结果的 resolved_comments 必须是行内评论 ID（正整数）列表。');
  return value;
}
// A custom workflow's reply: a summary and findings, checked the same way as review findings.
export function validateReply(value: any) {
  if (!value || typeof value.summary !== 'string' || value.summary.length > 16000 || !Array.isArray(value.findings) || value.findings.length > 100 || value.event !== undefined
    || value.labels !== undefined && (!Array.isArray(value.labels) || value.labels.length > 20 || value.labels.some((l: unknown) => typeof l !== 'string' || l.length > 50)))
    stop('model_review_invalid', undefined, '工作流结果的 summary、findings 或 labels 无效，请检查 finish_review 输出格式。');
  const skippedProblem = skippedFilesProblem(value.skipped_files);
  if (skippedProblem) stop('model_review_invalid', undefined, `工作流结果的 skipped_files 无效：${skippedProblem}。`);
  for (const finding of value.findings) {
    if (!finding || typeof finding.body !== 'string' || finding.body.length > 16000 || !['discussion','inline'].includes(finding.format)
      || typeof finding.selection_reason !== 'string' || finding.selection_reason.length > 2000 || finding.event !== undefined) stop('model_finding_invalid', undefined, '工作流结果的意见正文、位置类型或选择原因格式无效，或包含不允许的 event 字段。');
    const titleProblem = findingTitleProblem(finding.title);
    if (titleProblem) stop('model_finding_invalid', undefined, `${titleProblem}。`);
    const severityProblem = findingSeverityProblem(finding.severity);
    if (severityProblem) stop('model_finding_invalid', undefined, `${severityProblem}。`);
    if (finding.rule_id !== undefined) {
      const normalized = normalizeRuleId(finding.rule_id);
      if (normalized === null) stop('model_finding_invalid', undefined, '工作流结果的 rule_id 必须是内置 review 规则、skill:<name> 或 check:<key>。');
      finding.rule_id = normalized;
    }
  }
  return { summary: value.summary, findings: value.findings, ...(value.labels ? { labels: value.labels } : {}), ...(value.skipped_files ? { skipped_files: value.skipped_files } : {}) };
}
function positions(patch: string): Set<string> {
  const result = new Set<string>(); let left=0,right=0,active=false;
  for (const line of patch.split('\n')) {
    const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { left=Number(hunk[1]);right=Number(hunk[2]);active=true;continue; }
    if (!active || line.startsWith('\\')) continue;
    if (line.startsWith('+')) result.add('RIGHT:'+right++);
    else if (line.startsWith('-')) result.add('LEFT:'+left++);
    else if (line.startsWith(' ')) {result.add('LEFT:'+left++);result.add('RIGHT:'+right++);}
    else active=false;
  }
  return result;
}
export function inlineLocation(finding: any, files: any[]): Record<string,unknown> | null {
  const file = files.find(f=>f.filename===finding.path);
  if (!file?.patch || !['LEFT','RIGHT'].includes(finding.side) || !Number.isSafeInteger(finding.line) || finding.line<1) return null;
  const valid=positions(file.patch); if (!valid.has(finding.side+':'+finding.line)) return null;
  const result: Record<string,unknown> = {path:finding.path,line:finding.line,side:finding.side};
  if (finding.start_line !== undefined) {
    if (!Number.isSafeInteger(finding.start_line) || finding.start_line<1 || finding.start_line>finding.line || finding.start_side!==finding.side) return null;
    for(let line=finding.start_line;line<=finding.line;line++) if(!valid.has(finding.side+':'+line)) return null;
    result.start_line=finding.start_line;result.start_side=finding.start_side;
  }
  return result;
}
