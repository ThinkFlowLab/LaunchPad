import type { Json } from '../core/security.js';
import { CHANNEL_EVENT_METADATA, type ChannelEventType } from '../channels/event-catalog.js';
import {
  PERSONAL_MATCH_REASON_LABELS,
  type PersonalMatchReason,
} from '../events/personal-filters.js';
import type { EventFilterDecision } from '../events/types.js';

export interface DirectTemplateEventEntry {
  sequence: number;
  type: string;
  evidence: Json;
  at: number;
  match_reasons?: PersonalMatchReason[];
  script_decision?: EventFilterDecision | null;
  script_reason?: string | null;
  script_tags?: string[];
  script_error_code?: string | null;
  script_error_line?: number | null;
}

const REVIEW_STATE_LABELS: Readonly<Record<string, string>> = {
  approved: '已批准（APPROVED）',
  changes_requested: '要求修改（CHANGES_REQUESTED）',
  commented: '评论（COMMENTED）',
  dismissed: '已撤回（DISMISSED）',
};

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : '';
}

function posInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Sanitizes untrusted GitHub/platform text (titles, PR/Issue bodies, comments, review excerpts) for
 * plain-text Feishu Card 2.0 `plain_text` elements and console `<pre>` delivery history:
 * - removes control characters and Unicode bidi/invisible spoofing marks;
 * - strips Markdown code-fence markers and collapses newlines/whitespace into a single line so untrusted
 *   content cannot spoof card metadata lines (e.g. `来源：` / `解除订阅：`) or expose raw backslash escapes.
 */
export function sanitizeUntrustedDirectText(value: unknown, maxLen = 220): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/```+|~~~+/g, ' ')
    .replace(/[\r\n\u0085\u2028\u2029]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function extractLogin(value: unknown): string {
  if (typeof value === 'string') return sanitizeUntrustedDirectText(value, 60);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const login = (value as Record<string, unknown>).login;
    if (typeof login === 'string') return sanitizeUntrustedDirectText(login, 60);
  }
  return '';
}

function formatMatchReasonTags(reasons?: readonly PersonalMatchReason[]): string[] {
  if (!reasons || !reasons.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of reasons) {
    const label = PERSONAL_MATCH_REASON_LABELS[r] ?? String(r);
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

export function directTemplateEventUrl(repo: string, projectId: string, origin: string, evidence: Json): string {
  const base = origin ? origin.replace(/\/+$/, '') : '';
  const htmlUrl = cleanStr(evidence.html_url, 500);
  if (htmlUrl && /^https?:\/\//i.test(htmlUrl)) return htmlUrl;
  const prUrl = cleanStr(evidence.pr_url, 500);
  if (prUrl && /^https?:\/\//i.test(prUrl)) return prUrl;
  const issueUrl = cleanStr(evidence.issue_url, 500);
  if (issueUrl && /^https?:\/\//i.test(issueUrl)) return issueUrl;
  const consoleUrl = cleanStr(evidence.console_url, 500);
  if (consoleUrl && /^https?:\/\//i.test(consoleUrl)) return consoleUrl;
  if (evidence.task_id) return base + '/#/projects/' + projectId + '/activity?task=' + encodeURIComponent(String(evidence.task_id));
  if (evidence.command_id) return base + '/api/management/commands/' + encodeURIComponent(String(evidence.command_id));
  if (evidence.pr_number) return `https://github.com/${repo}/pull/${Number(evidence.pr_number)}`;
  if (evidence.issue_number) return `https://github.com/${repo}/issues/${Number(evidence.issue_number)}`;
  if (evidence.run_id) return `https://github.com/${repo}/actions/runs/${Number(evidence.run_id)}`;
  return `https://github.com/${repo}/actions`;
}

function summarizeEventLine(entry: DirectTemplateEventEntry): string {
  const p = entry.evidence ?? {};
  const parts: string[] = [];

  const reasonTags = formatMatchReasonTags(entry.match_reasons);
  if (reasonTags.length) {
    parts.push(`[${reasonTags.join(' / ')}]`);
  }

  const prNum = posInt(p.pr_number);
  const issueNum = posInt(p.issue_number);
  const objectTag = prNum
    ? `PR #${prNum}`
    : issueNum
      ? (p.is_pull_request === true ? `PR #${issueNum}` : `Issue #${issueNum}`)
      : '';

  const headline = sanitizeUntrustedDirectText(p.title, 140)
    || sanitizeUntrustedDirectText(p.check_name, 120)
    || sanitizeUntrustedDirectText(p.display_title, 140)
    || sanitizeUntrustedDirectText(p.workflow_run_name, 140)
    || sanitizeUntrustedDirectText(p.workflow_name, 140)
    || sanitizeUntrustedDirectText(p.job_name, 140)
    || sanitizeUntrustedDirectText(p.tag_name, 80)
    || sanitizeUntrustedDirectText(p.rule_name, 100)
    || sanitizeUntrustedDirectText(p.directory, 120)
    || sanitizeUntrustedDirectText(p.rule_id, 80)
    || sanitizeUntrustedDirectText(p.risk_type_id, 80);
  if (objectTag && headline) parts.push(`${objectTag} ${headline}`);
  else if (objectTag) parts.push(objectTag);
  else if (headline) parts.push(headline);

  if (entry.type === 'pull_request_review_comment.created') {
    const filePath = sanitizeUntrustedDirectText(p.path, 120);
    const lineNum = posInt(p.line) ?? posInt(p.original_line);
    if (filePath) parts.push(`位置：${filePath}${lineNum ? `:${lineNum}` : ''}`);
  } else if (entry.type === 'pull_request.review_requested') {
    const reviewer = extractLogin(p.requested_reviewer);
    const team = sanitizeUntrustedDirectText(p.requested_team, 80);
    if (reviewer) parts.push(`请求检视：@${reviewer}`);
    else if (team) parts.push(`请求团队检视：@${team}`);
  } else if (entry.type === 'pull_request.assigned' || entry.type === 'issue.assigned') {
    const assignee = extractLogin(p.assigned_user);
    if (assignee) parts.push(`指派对象：@${assignee}`);
  } else if (entry.type === 'pull_request.labeled' || entry.type === 'issue.labeled') {
    const addedLabel = sanitizeUntrustedDirectText(p.added_label, 80);
    if (addedLabel) parts.push(`新增标签：${addedLabel}`);
  } else if (entry.type === 'pull_request.edited' || entry.type === 'issue.edited') {
    if (Array.isArray(p.changed_fields) && p.changed_fields.length) {
      const changed = p.changed_fields
        .map(f => sanitizeUntrustedDirectText(f, 40))
        .filter(Boolean)
        .slice(0, 5);
      if (changed.length) parts.push(`修改字段：${changed.join('、')}`);
    }
  } else if (entry.type === 'pull_request.synchronize') {
    const headSha = cleanStr(p.head_sha, 40);
    if (headSha) parts.push(`新提交：${headSha.slice(0, 8)}`);
  }

  const rawReviewState = cleanStr(p.review_state, 40).toLowerCase();
  const reviewStateLabel = rawReviewState ? (REVIEW_STATE_LABELS[rawReviewState] ?? rawReviewState) : '';
  const conclusion = reviewStateLabel
    || sanitizeUntrustedDirectText(p.conclusion, 40)
    || sanitizeUntrustedDirectText(p.review_conclusion, 40)
    || sanitizeUntrustedDirectText(p.task_outcome, 40)
    || sanitizeUntrustedDirectText(p.suggestion, 40)
    || sanitizeUntrustedDirectText(p.action, 40)
    || sanitizeUntrustedDirectText(p.error, 80)
    || sanitizeUntrustedDirectText(p.error_code, 80);
  if (conclusion) parts.push(`状态：${conclusion}`);

  const headBranch = sanitizeUntrustedDirectText(p.head_branch, 80);
  const baseBranch = sanitizeUntrustedDirectText(p.base_branch, 80);
  const branch = sanitizeUntrustedDirectText(p.branch, 80);
  if (headBranch && baseBranch && headBranch !== baseBranch) {
    parts.push(`分支：${headBranch} -> ${baseBranch}`);
  } else if (branch || headBranch || baseBranch) {
    parts.push(`分支：${branch || headBranch || baseBranch}`);
  }

  const actor = sanitizeUntrustedDirectText(p.actor, 60) || sanitizeUntrustedDirectText(p.author, 60);
  if (actor) parts.push(`触发人：${actor}`);

  const commentExcerpt = sanitizeUntrustedDirectText(p.comment_body_excerpt, 200);
  const reviewExcerpt = sanitizeUntrustedDirectText(p.review_body_excerpt, 200);
  const bodyExcerpt = sanitizeUntrustedDirectText(p.body_excerpt, 200);
  const platformSummary = sanitizeUntrustedDirectText(p.root_cause_summary, 240)
    || sanitizeUntrustedDirectText(p.summary_excerpt, 240);

  if (commentExcerpt) {
    parts.push(`评论：${commentExcerpt}`);
  } else if (reviewExcerpt) {
    parts.push(`检视意见：${reviewExcerpt}`);
  } else if (platformSummary) {
    parts.push(platformSummary);
  } else if (bodyExcerpt) {
    parts.push(`内容：${bodyExcerpt}`);
  }

  if (entry.script_decision === 'unknown' && entry.script_reason) {
    parts.push(`脚本判定未知（已直发兜底）：${sanitizeUntrustedDirectText(entry.script_reason, 120)}`);
  } else if (entry.script_decision === 'error') {
    const lineHint = entry.script_error_line != null ? `第 ${entry.script_error_line} 行` : '';
    const codeHint = entry.script_error_code ? ` ${entry.script_error_code}` : '';
    parts.push(`筛选脚本异常（${[lineHint, codeHint.trim()].filter(Boolean).join(' / ') || 'runtime_error'}，已直发兜底）`);
  }
  return parts.join(' · ');
}

/**
 * Deterministic zero-LLM Simplified Chinese notification payload builder for all 33 unified Feishu subscription events.
 * Emits plain-text lines rendered inside Feishu `plain_text` cards and console `<pre>` history views, keeping untrusted
 * GitHub text sanitized and truncated without leaking raw Markdown backslash escapes.
 */
export function renderDirectTemplatePayload(input: {
  repo: string;
  projectId: string;
  subscriptionId: string;
  subscriptionName: string;
  chatId?: string | null;
  eventType: string;
  incident: string;
  timezone: string;
  origin: string;
  events: DirectTemplateEventEntry[];
}): { events: DirectTemplateEventEntry[]; text: string } {
  const meta = CHANNEL_EVENT_METADATA[input.eventType as ChannelEventType];
  const label = meta?.label ? `${meta.label}（${input.eventType}）` : input.eventType;
  const base = input.origin ? input.origin.replace(/\/+$/, '') : '';
  const manageUrl = input.chatId
    ? `${base}/#/conversations/${encodeURIComponent(input.chatId)}?section=subscriptions`
    : `${base}/#/projects/${encodeURIComponent(input.projectId)}/schedules`;
  const urls = [...new Set(input.events.map(e => directTemplateEventUrl(input.repo, input.projectId, base, e.evidence)))];
  const batchReasons = formatMatchReasonTags(input.events.flatMap(e => e.match_reasons ?? []));
  const details = input.events
    .slice(-3)
    .map(summarizeEventLine)
    .filter(Boolean);
  const lines = [
    `${input.repo} · ${label}`,
    ...(batchReasons.length ? [`命中：${batchReasons.join(' / ')}`] : []),
    `订阅：${input.subscriptionName}（直发通知 · 0 AI 成本）`,
    `关联：${input.incident}`,
    ...(details.length ? [`摘要：${details.join('\n')}`] : []),
    `聚合观测 ${input.events.length} 条；${input.timezone}`,
    `来源：${urls.join('\n')}`,
    `解除订阅：${manageUrl}（订阅 ${input.subscriptionId}）`,
  ];
  return {
    events: input.events,
    text: lines.join('\n'),
  };
}
