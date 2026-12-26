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

export interface DirectTemplatePayload {
  events: DirectTemplateEventEntry[];
  text: string;
  card: Json;
}

const DIRECT_CARD_MAX_DOUBLE_BYTES = 26_000;
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const REVIEW_STATE_LABELS: Readonly<Record<string, string>> = {
  approved: '已批准',
  changes_requested: '要求修改',
  commented: '已评论',
  dismissed: '已撤回',
};

const CONCLUSION_LABELS: Readonly<Record<string, string>> = {
  failure: '失败',
  success: '成功',
  timed_out: '超时',
  cancelled: '已取消',
  action_required: '需人工确认',
  startup_failure: '启动失败',
  neutral: '中性',
  skipped: '已跳过',
  stale: '已过期',
  completed: '已完成',
  succeeded: '已完成',
  pr_opened: '已创建 PR',
  failed: '失败',
  needs_human: '需人工处理',
  needs_help: '需人工处理',
  human_decision: '需人工决策',
  human_decision_required: '需人工决策',
  needs_information: '需补充信息',
  waiting_permission: '等待权限',
  waiting_configuration: '等待配置',
  waiting_environment: '等待环境',
  waiting_publication: '等待发布',
  needs_replan: '需重新规划',
  issue_filed: '已提报 Issue',
  must_fix: '必须修复',
  suggestions_only: '仅有建议',
  clean: '无阻断问题',
  ready_for_development: '可进入开发',
  no_code_change: '无需改代码',
  zero_adoption: '零采纳',
  high_noise: '高噪声',
  tightened: '已收紧',
  manual_merge: '切为人工合入',
};

const MATCH_REASON_TAG_COLORS: Readonly<Record<PersonalMatchReason, string>> = {
  mentions_me: 'turquoise',
  review_requested_for_me: 'orange',
  assigned_to_me: 'indigo',
  codeowner_me: 'violet',
  authored_by_me: 'wathet',
};

const ACTIONS_EVENT_TYPES: ReadonlySet<string> = new Set([
  'ci.failed',
  'ci.recovered',
  'workflow_run.completed',
  'workflow_job.completed',
  'check_run.completed',
]);

const PLATFORM_GOVERNANCE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'approval.tightened',
  'review.pruning.suggested',
  'review.hotspot.concurrency',
]);

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : '';
}

function posInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function nonNegInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function safeHttpUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000 || trimmed.startsWith('//')) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    /* Non-http(s) or malformed URLs are ignored so Feishu never receives unsafe or broken open_url buttons. */
  }
  return '';
}

/**
 * Sanitizes untrusted GitHub/platform text (titles, PR/Issue bodies, comments, review excerpts) for
 * Feishu Card 2.0 `plain_text` elements and console `<pre>` delivery history:
 * - removes control characters and Unicode bidi/invisible spoofing marks;
 * - strips Markdown code-fence markers and collapses newlines/whitespace into a single line so untrusted
 *   content cannot spoof card metadata lines or expose raw Markdown backslash escapes.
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

function collectUniqueMatchReasons(events: readonly DirectTemplateEventEntry[]): PersonalMatchReason[] {
  const out: PersonalMatchReason[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (!ev.match_reasons?.length) continue;
    for (const r of ev.match_reasons) {
      if (r && !seen.has(r)) {
        seen.add(r);
        out.push(r);
      }
    }
  }
  return out;
}

export function directTemplateManageUrl(projectId: string, origin: string, chatId?: string | null): string {
  const base = safeHttpUrl(origin).replace(/\/+$/, '');
  if (!base) return '';
  const cleanChatId = cleanStr(chatId, 128);
  if (cleanChatId) {
    return `${base}/#/conversations/${encodeURIComponent(cleanChatId)}?section=subscriptions`;
  }
  const cleanProjectId = cleanStr(projectId, 128);
  if (cleanProjectId) {
    return `${base}/#/projects/${encodeURIComponent(cleanProjectId)}/schedules`;
  }
  return '';
}

export function directTemplateEventUrl(
  repo: string,
  projectId: string,
  origin: string,
  evidence: Json,
  eventType?: string,
): string {
  const base = safeHttpUrl(origin).replace(/\/+$/, '');
  const htmlUrl = safeHttpUrl(evidence.html_url);
  if (htmlUrl) return htmlUrl;
  const prUrl = safeHttpUrl(evidence.pr_url);
  if (prUrl) return prUrl;
  const issueUrl = safeHttpUrl(evidence.issue_url);
  if (issueUrl) return issueUrl;
  const consoleUrl = safeHttpUrl(evidence.console_url);
  if (consoleUrl) return consoleUrl;

  const cleanProjectId = cleanStr(projectId, 128);
  if (eventType === 'board_data.uploaded') {
    if (base && cleanProjectId) {
      return `${base}/#/projects/${encodeURIComponent(cleanProjectId)}/integrations?tab=board`;
    }
    return '';
  }
  if (eventType && PLATFORM_GOVERNANCE_EVENT_TYPES.has(eventType)) {
    if (base && cleanProjectId) {
      return `${base}/#/projects/${encodeURIComponent(cleanProjectId)}/overview`;
    }
    return '';
  }

  if (base && evidence.task_id) {
    return `${base}/#/tasks/${encodeURIComponent(String(evidence.task_id))}`;
  }
  if (base && evidence.command_id) {
    return `${base}/api/management/commands/${encodeURIComponent(String(evidence.command_id))}`;
  }

  const validRepo = REPO_SLUG_RE.test(repo) ? repo : '';
  if (validRepo) {
    const prNum = posInt(evidence.pr_number);
    if (prNum) return `https://github.com/${validRepo}/pull/${prNum}`;
    const issueNum = posInt(evidence.issue_number);
    if (issueNum) {
      return evidence.is_pull_request === true
        ? `https://github.com/${validRepo}/pull/${issueNum}`
        : `https://github.com/${validRepo}/issues/${issueNum}`;
    }
    const runId = posInt(evidence.run_id);
    if (runId) return `https://github.com/${validRepo}/actions/runs/${runId}`;
    if (eventType === 'release.published') {
      const tag = cleanStr(evidence.tag_name, 120);
      if (tag) return `https://github.com/${validRepo}/releases/tag/${encodeURIComponent(tag)}`;
    }
    if (eventType && ACTIONS_EVENT_TYPES.has(eventType)) {
      return `https://github.com/${validRepo}/actions`;
    }
  }
  return '';
}

function isPrOrIssueEvent(eventType: string): boolean {
  return eventType.startsWith('pull_request.')
    || eventType.startsWith('pull_request_review_comment.')
    || eventType.startsWith('issue.')
    || eventType === 'review.published';
}

/**
 * Resolves the target URL for the card's object title line:
 * - For PR/Issue events (including comments and reviews), prefers the canonical PR/Issue page URL so clicking the
 *   object title opens the PR/Issue itself while the primary action button jumps to the exact comment/review anchor.
 * - For non-PR/Issue events (Actions, Release, Task, Board, Governance), reuses the resolved event URL.
 * - Returns empty string when no safe http(s) URL is available so the caller degrades to non-clickable plain text.
 */
export function directTemplateObjectUrl(
  repo: string,
  eventType: string,
  evidence: Json,
  eventUrl: string,
): string {
  const safeEventUrl = safeHttpUrl(eventUrl);
  if (!isPrOrIssueEvent(eventType)) {
    return safeEventUrl;
  }

  const prNum = posInt(evidence.pr_number);
  const issueNum = posInt(evidence.issue_number);
  const isPr = Boolean(prNum) || (Boolean(issueNum) && evidence.is_pull_request === true);

  if (isPr) {
    const prUrl = safeHttpUrl(evidence.pr_url);
    if (prUrl) return prUrl;
  }
  const issueUrl = safeHttpUrl(evidence.issue_url);
  if (issueUrl) return issueUrl;
  if (!isPr) {
    const prUrl = safeHttpUrl(evidence.pr_url);
    if (prUrl) return prUrl;
  }

  const validRepo = REPO_SLUG_RE.test(repo) ? repo : '';
  const targetNum = prNum ?? issueNum;
  const htmlUrl = safeHttpUrl(evidence.html_url);
  if (htmlUrl && targetNum) {
    try {
      const parsed = new URL(htmlUrl);
      const kindSeg = isPr ? 'pull' : 'issues';
      const normalizedPath = parsed.pathname.replace(/\/+$/, '');
      const expectedPath = validRepo ? `/${validRepo}/${kindSeg}/${targetNum}` : null;
      if (
        (expectedPath && normalizedPath.toLowerCase() === expectedPath.toLowerCase())
        || (!expectedPath && new RegExp(`/${kindSeg}/${targetNum}$`, 'i').test(normalizedPath))
      ) {
        parsed.hash = '';
        return parsed.href;
      }
    } catch {
      /* Fall through to canonical GitHub URL or safeEventUrl. */
    }
  }

  if (validRepo) {
    if (prNum) return `https://github.com/${validRepo}/pull/${prNum}`;
    if (issueNum) {
      return evidence.is_pull_request === true
        ? `https://github.com/${validRepo}/pull/${issueNum}`
        : `https://github.com/${validRepo}/issues/${issueNum}`;
    }
  }

  return safeEventUrl;
}

function resolveObjectHoverTip(eventType: string, evidence: Json, buttonLabel: string): string {
  if (isPrOrIssueEvent(eventType)) {
    const prNum = posInt(evidence.pr_number);
    if (prNum) return `打开 PR #${prNum}`;
    const issueNum = posInt(evidence.issue_number);
    if (issueNum) return evidence.is_pull_request === true ? `打开 PR #${issueNum}` : `打开 Issue #${issueNum}`;
  }
  return buttonLabel || '查看详情';
}

function resolveSecondaryTaskUrl(origin: string, evidence: Json, eventType: string, primaryUrl: string): string {
  if (!eventType.startsWith('task.')) return '';
  const explicit = safeHttpUrl(evidence.console_url);
  if (explicit && explicit !== primaryUrl) return explicit;
  const base = safeHttpUrl(origin).replace(/\/+$/, '');
  if (base && evidence.task_id) {
    const taskUrl = `${base}/#/tasks/${encodeURIComponent(String(evidence.task_id))}`;
    if (taskUrl !== primaryUrl) return taskUrl;
  }
  return '';
}

function resolveEventTitle(eventType: string, evidence: Json): string {
  if (eventType === 'issue.commented') {
    if (evidence.is_pull_request === true || posInt(evidence.pr_number)) return 'PR 评论';
    if (posInt(evidence.issue_number)) return 'Issue 评论';
    return 'Issue/PR 评论';
  }
  if (eventType === 'pull_request.review_submitted') {
    const state = cleanStr(evidence.review_state, 40).toLowerCase();
    if (state === 'approved') return 'PR 检视已批准';
    if (state === 'changes_requested') return 'PR 检视要求修改';
    if (state === 'dismissed') return 'PR 检视已撤回';
    return 'PR 检视提交';
  }
  const meta = CHANNEL_EVENT_METADATA[eventType as ChannelEventType];
  return meta?.label ?? (sanitizeUntrustedDirectText(eventType, 80) || '事件通知');
}

type HeaderTemplate = 'red' | 'orange' | 'green' | 'blue' | 'wathet' | 'grey';

function resolveHeaderTemplate(eventType: string, evidence: Json): HeaderTemplate {
  if (eventType === 'ci.failed' || eventType === 'task.failed' || eventType === 'approval.tightened') return 'red';
  if (eventType === 'ci.recovered' || eventType === 'pull_request.merged' || eventType === 'release.published') return 'green';
  if (eventType === 'task.needs_human' || eventType === 'review.pruning.suggested' || eventType === 'review.hotspot.concurrency') {
    return 'orange';
  }
  if (eventType === 'issue.closed' || eventType === 'pull_request.closed') return 'grey';

  if (eventType === 'pull_request.review_submitted') {
    const state = cleanStr(evidence.review_state, 40).toLowerCase();
    if (state === 'approved') return 'green';
    if (state === 'changes_requested') return 'orange';
    if (state === 'dismissed') return 'grey';
    return 'blue';
  }

  if (eventType === 'workflow_run.completed' || eventType === 'workflow_job.completed' || eventType === 'check_run.completed') {
    const conclusion = cleanStr(evidence.conclusion, 40).toLowerCase();
    if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(conclusion)) return 'red';
    if (conclusion === 'success') return 'green';
    if (conclusion === 'cancelled' || conclusion === 'stale') return 'orange';
    return 'wathet';
  }

  if (eventType === 'task.completed') {
    const outcome = cleanStr(evidence.task_outcome ?? evidence.task_status, 40).toLowerCase();
    if (outcome === 'failed') return 'red';
    if (outcome === 'cancelled') return 'grey';
    if (['completed', 'succeeded', 'pr_opened'].includes(outcome)) return 'green';
    return 'blue';
  }

  if (eventType === 'review.published') {
    const conclusion = cleanStr(evidence.review_conclusion ?? evidence.verdict, 40).toLowerCase();
    if (evidence.requires_human_decision === true || ['must_fix', 'changes_requested', 'human_decision_required', 'needs_information'].includes(conclusion)) {
      return 'orange';
    }
    if (['approved', 'clean', 'ready_for_development'].includes(conclusion)) return 'green';
    return 'blue';
  }

  if ([
    'pull_request.synchronize',
    'pull_request.labeled',
    'issue.labeled',
    'pull_request.edited',
    'issue.edited',
    'pull_request.reopened',
    'issue.reopened',
    'board_data.uploaded',
  ].includes(eventType)) {
    return 'wathet';
  }

  return 'blue';
}

function resolveStatusTag(eventType: string, evidence: Json): { text: string; color: string } | null {
  if (eventType === 'workflow_run.completed' || eventType === 'workflow_job.completed' || eventType === 'check_run.completed') {
    const conclusion = cleanStr(evidence.conclusion, 40).toLowerCase();
    if (conclusion === 'failure' || conclusion === 'startup_failure') return { text: '失败', color: 'red' };
    if (conclusion === 'timed_out') return { text: '超时', color: 'red' };
    if (conclusion === 'action_required') return { text: '需确认', color: 'orange' };
    if (conclusion === 'cancelled') return { text: '已取消', color: 'orange' };
    if (conclusion === 'success') return { text: '成功', color: 'green' };
    return null;
  }
  if (eventType === 'task.needs_human') {
    const outcome = cleanStr(evidence.task_outcome, 40).toLowerCase();
    if (outcome && outcome !== 'needs_human' && CONCLUSION_LABELS[outcome]) {
      return { text: CONCLUSION_LABELS[outcome]!, color: 'orange' };
    }
    return { text: '待处理', color: 'orange' };
  }
  if (eventType === 'approval.tightened') {
    const mode = cleanStr(evidence.mode, 40).toLowerCase();
    if (mode === 'shadow') return { text: '影子模式', color: 'neutral' };
    if (mode === 'enforced') return { text: '强制生效', color: 'red' };
    return null;
  }
  if (eventType === 'review.published') {
    const conclusion = cleanStr(evidence.review_conclusion ?? evidence.verdict, 40).toLowerCase();
    if (conclusion && CONCLUSION_LABELS[conclusion]) {
      const color = ['must_fix', 'changes_requested', 'human_decision_required', 'needs_information'].includes(conclusion)
        ? 'orange'
        : ['approved', 'clean', 'ready_for_development'].includes(conclusion)
          ? 'green'
          : 'blue';
      return { text: CONCLUSION_LABELS[conclusion]!, color };
    }
    return null;
  }
  if (eventType === 'ci.recovered') return { text: '已恢复', color: 'green' };
  return null;
}

function resolveEventButtonLabel(eventType: string, evidence: Json, url: string): string {
  if (eventType === 'issue.commented') return '查看评论';
  if (eventType === 'pull_request_review_comment.created') return '查看评审评论';
  if (eventType === 'pull_request.review_submitted') return '查看评审';
  if (eventType.startsWith('pull_request.')) return '查看 PR';
  if (eventType.startsWith('issue.')) return '查看 Issue';
  if (ACTIONS_EVENT_TYPES.has(eventType)) return '查看运行';
  if (eventType === 'release.published') return '查看发布';
  if (eventType === 'review.published') return '查看检视';
  if (eventType === 'board_data.uploaded') return '查看看板';
  if (PLATFORM_GOVERNANCE_EVENT_TYPES.has(eventType)) return '查看项目';
  if (eventType.startsWith('task.')) {
    if (url.includes('/pull/')) return '查看 PR';
    if (url.includes('/issues/')) return '查看 Issue';
    if (url.includes('/actions/runs/')) return '查看运行';
    return '查看任务';
  }
  if (posInt(evidence.pr_number)) return '查看 PR';
  if (posInt(evidence.issue_number)) return '查看 Issue';
  return '查看详情';
}

function resolveShortObjectButtonLabel(eventType: string, evidence: Json, url: string): string {
  const prNum = posInt(evidence.pr_number);
  if (prNum) return `查看 PR #${prNum}`;
  const issueNum = posInt(evidence.issue_number);
  if (issueNum) return evidence.is_pull_request === true ? `查看 PR #${issueNum}` : `查看 Issue #${issueNum}`;
  return resolveEventButtonLabel(eventType, evidence, url);
}

interface ExtractedEventDetail {
  objectTitle: string;
  objectUrl: string;
  objectHoverTip: string;
  metaItems: string[];
  excerpt: { label: string; text: string } | null;
  scriptNotice: string | null;
  url: string;
  buttonLabel: string;
  shortButtonLabel: string;
  secondaryTaskUrl: string;
}

function formatConclusionLabel(raw: string): string {
  const lower = raw.toLowerCase();
  return REVIEW_STATE_LABELS[lower] ?? CONCLUSION_LABELS[lower] ?? sanitizeUntrustedDirectText(raw, 40);
}

function extractEventDetail(
  entry: DirectTemplateEventEntry,
  repo: string,
  projectId: string,
  origin: string,
  excerptMaxLen: number,
): ExtractedEventDetail {
  const p = entry.evidence ?? {};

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
    || (cleanStr(p.tag_name, 80) ? `Release ${sanitizeUntrustedDirectText(p.tag_name, 80)}` : '')
    || sanitizeUntrustedDirectText(p.rule_name, 100)
    || (cleanStr(p.directory, 120) ? `目录 ${sanitizeUntrustedDirectText(p.directory, 120)}` : '')
    || (cleanStr(p.rule_id, 80) ? `规则 ${sanitizeUntrustedDirectText(p.rule_id, 80)}` : '')
    || (cleanStr(p.risk_type_id, 80) ? `风险类型 ${sanitizeUntrustedDirectText(p.risk_type_id, 80)}` : '')
    || (cleanStr(p.task_id, 80) ? `任务 ${sanitizeUntrustedDirectText(p.task_id, 80)}` : '');

  const objectTitle = objectTag && headline
    ? `${objectTag} ${headline}`
    : objectTag || headline;

  const metaItems: string[] = [];

  const actor = sanitizeUntrustedDirectText(p.actor, 60) || sanitizeUntrustedDirectText(p.author, 60);
  if (actor) metaItems.push(`触发人：${actor}`);

  if (entry.type === 'pull_request_review_comment.created') {
    const filePath = sanitizeUntrustedDirectText(p.path, 120);
    const lineNum = posInt(p.line) ?? posInt(p.original_line);
    if (filePath) metaItems.push(`位置：${filePath}${lineNum ? `:${lineNum}` : ''}`);
  } else if (entry.type === 'pull_request.review_requested') {
    const reviewer = extractLogin(p.requested_reviewer);
    const team = sanitizeUntrustedDirectText(p.requested_team, 80);
    if (reviewer) metaItems.push(`请求检视：@${reviewer}`);
    else if (team) metaItems.push(`请求团队检视：@${team}`);
  } else if (entry.type === 'pull_request.assigned' || entry.type === 'issue.assigned') {
    const assignee = extractLogin(p.assigned_user);
    if (assignee) metaItems.push(`指派对象：@${assignee}`);
  } else if (entry.type === 'pull_request.labeled' || entry.type === 'issue.labeled') {
    const addedLabel = sanitizeUntrustedDirectText(p.added_label, 80);
    if (addedLabel) metaItems.push(`新增标签：${addedLabel}`);
  } else if (entry.type === 'pull_request.edited' || entry.type === 'issue.edited') {
    if (Array.isArray(p.changed_fields) && p.changed_fields.length) {
      const changed = p.changed_fields
        .map(f => sanitizeUntrustedDirectText(f, 40))
        .filter(Boolean)
        .slice(0, 5);
      if (changed.length) metaItems.push(`修改字段：${changed.join('、')}`);
    }
  } else if (entry.type === 'pull_request.synchronize') {
    const headSha = cleanStr(p.head_sha, 40);
    if (headSha) metaItems.push(`新提交：${headSha.slice(0, 8)}`);
  } else if (entry.type === 'review.published') {
    const findings = nonNegInt(p.findings_count);
    const actionable = nonNegInt(p.actionable_findings_count);
    if (findings !== null && findings > 0) {
      metaItems.push(actionable !== null && actionable > 0 ? `发现 ${findings} 项（待处理 ${actionable} 项）` : `发现 ${findings} 项`);
    }
  } else if (entry.type === 'review.hotspot.concurrency') {
    const concurrent = posInt(p.concurrent_open_prs);
    if (concurrent) metaItems.push(`并发开放 PR：${concurrent} 个`);
    if (Array.isArray(p.open_pr_numbers) && p.open_pr_numbers.length) {
      const nums = p.open_pr_numbers.map(posInt).filter((n): n is number => n !== null).slice(0, 5);
      if (nums.length) metaItems.push(`涉及 ${nums.map(n => `#${n}`).join('、')}`);
    }
  } else if (entry.type === 'review.pruning.suggested') {
    const exposures = nonNegInt(p.exposures);
    const adopted = nonNegInt(p.adopted);
    const dismissed = nonNegInt(p.dismissed);
    if (exposures !== null) {
      const statBits = [`曝光 ${exposures}`];
      if (adopted !== null) statBits.push(`采纳 ${adopted}`);
      if (dismissed !== null) statBits.push(`忽略 ${dismissed}`);
      metaItems.push(statBits.join(' / '));
    }
  } else if (entry.type === 'board_data.uploaded') {
    const source = cleanStr(p.source, 30).toLowerCase();
    if (source === 'oidc') metaItems.push('来源：OIDC');
    else if (source === 'task') metaItems.push('来源：AI 任务');
    if (Array.isArray(p.paths) && p.paths.length) metaItems.push(`文件：${p.paths.length} 个`);
  } else if (entry.type === 'approval.tightened') {
    const mode = cleanStr(p.mode, 30).toLowerCase();
    if (mode === 'shadow') metaItems.push('模式：影子模式');
    else if (mode === 'enforced') metaItems.push('模式：强制生效');
  }

  const rawReviewState = cleanStr(p.review_state, 40).toLowerCase();
  const rawConclusion = cleanStr(p.conclusion, 40)
    || cleanStr(p.review_conclusion, 40)
    || cleanStr(p.task_outcome, 40)
    || cleanStr(p.suggestion, 40)
    || cleanStr(p.action, 40);
  const rawError = sanitizeUntrustedDirectText(p.error, 80) || sanitizeUntrustedDirectText(p.error_code, 80);

  // Avoid repeating status when the header title already expresses the exact same state (e.g. "CI 失败" + "状态：失败").
  const redundantStatus = (entry.type === 'ci.failed' && rawConclusion.toLowerCase() === 'failure')
    || (entry.type === 'ci.recovered' && rawConclusion.toLowerCase() === 'success')
    || (entry.type === 'pull_request.review_submitted' && ['approved', 'changes_requested', 'dismissed'].includes(rawReviewState));

  if (!redundantStatus) {
    if (rawReviewState) {
      metaItems.push(`状态：${formatConclusionLabel(rawReviewState)}`);
    } else if (rawConclusion) {
      metaItems.push(`状态：${formatConclusionLabel(rawConclusion)}`);
    }
  }
  if (rawError) {
    metaItems.push(`原因：${rawError}`);
  }

  const headBranch = sanitizeUntrustedDirectText(p.head_branch, 80);
  const baseBranch = sanitizeUntrustedDirectText(p.base_branch, 80);
  const branch = sanitizeUntrustedDirectText(p.branch, 80);
  if (headBranch && baseBranch && headBranch !== baseBranch) {
    metaItems.push(`分支：${headBranch} -> ${baseBranch}`);
  } else if (branch || headBranch || baseBranch) {
    metaItems.push(`分支：${branch || headBranch || baseBranch}`);
  }

  const commentExcerpt = sanitizeUntrustedDirectText(p.comment_body_excerpt, excerptMaxLen);
  const reviewExcerpt = sanitizeUntrustedDirectText(p.review_body_excerpt, excerptMaxLen);
  const platformSummary = sanitizeUntrustedDirectText(p.root_cause_summary, excerptMaxLen)
    || sanitizeUntrustedDirectText(p.summary_excerpt, excerptMaxLen);
  const bodyExcerpt = sanitizeUntrustedDirectText(p.body_excerpt, excerptMaxLen);

  let excerpt: { label: string; text: string } | null = null;
  if (commentExcerpt) excerpt = { label: '评论', text: commentExcerpt };
  else if (reviewExcerpt) excerpt = { label: '检视意见', text: reviewExcerpt };
  else if (platformSummary) excerpt = { label: '摘要', text: platformSummary };
  else if (bodyExcerpt) excerpt = { label: '内容', text: bodyExcerpt };

  let scriptNotice: string | null = null;
  if (entry.script_decision === 'unknown') {
    const reason = sanitizeUntrustedDirectText(entry.script_reason, 120);
    scriptNotice = reason ? `筛选脚本判定未知（已直发兜底）：${reason}` : '筛选脚本判定未知（已直发兜底）';
  } else if (entry.script_decision === 'error') {
    const lineHint = entry.script_error_line != null ? `第 ${entry.script_error_line} 行` : '';
    const codeHint = entry.script_error_code ? sanitizeUntrustedDirectText(entry.script_error_code, 60) : '';
    const detail = [lineHint, codeHint].filter(Boolean).join(' / ') || 'runtime_error';
    scriptNotice = `筛选脚本异常（${detail}，已直发兜底）`;
  }
  const scriptSelfHeal = p.script_self_heal && typeof p.script_self_heal === 'object' ? (p.script_self_heal as Json) : null;
  if (scriptSelfHeal) {
    const healSummary = sanitizeUntrustedDirectText(scriptSelfHeal.summary_zh, 260);
    if (healSummary) {
      scriptNotice = scriptNotice ? `${scriptNotice}；${healSummary}` : healSummary;
    }
    const permSummary = sanitizeUntrustedDirectText((scriptSelfHeal.permission_display as Json | undefined)?.summary_zh, 140);
    if (permSummary) {
      metaItems.push(`规则权限（未变更）：${permSummary}`);
    }
  }

  const url = directTemplateEventUrl(repo, projectId, origin, p, entry.type);
  const objectUrl = directTemplateObjectUrl(repo, entry.type, p, url);
  const buttonLabel = resolveEventButtonLabel(entry.type, p, url);
  const objectHoverTip = resolveObjectHoverTip(entry.type, p, buttonLabel);
  const shortButtonLabel = resolveShortObjectButtonLabel(entry.type, p, url);
  const secondaryTaskUrl = resolveSecondaryTaskUrl(origin, p, entry.type, url);

  return {
    objectTitle,
    objectUrl,
    objectHoverTip,
    metaItems,
    excerpt,
    scriptNotice,
    url,
    buttonLabel,
    shortButtonLabel,
    secondaryTaskUrl,
  };
}

interface CardButtonSpec {
  label: string;
  url: string;
  primary: boolean;
}

function buildActionButtons(
  details: readonly ExtractedEventDetail[],
  manageUrl: string,
): CardButtonSpec[] {
  const buttons: CardButtonSpec[] = [];
  const seenUrls = new Set<string>();

  const pushButton = (label: string, url: string, primary: boolean) => {
    const safe = safeHttpUrl(url);
    if (!safe || seenUrls.has(safe)) return;
    seenUrls.add(safe);
    buttons.push({ label: sanitizeUntrustedDirectText(label, 24) || '查看详情', url: safe, primary });
  };

  if (details.length === 1) {
    const d = details[0]!;
    if (d.url) pushButton(d.buttonLabel, d.url, true);
    if (d.secondaryTaskUrl) pushButton('查看任务', d.secondaryTaskUrl, buttons.length === 0);
  } else if (details.length > 1) {
    // Collect unique recent event URLs (newest first), keeping the action bar concise (<= 3 buttons including 管理订阅).
    const maxEventButtons = manageUrl ? 2 : 3;
    const distinctEvents: ExtractedEventDetail[] = [];
    const seenEventUrls = new Set<string>();
    for (let i = details.length - 1; i >= 0; i--) {
      const d = details[i]!;
      const safe = safeHttpUrl(d.url);
      if (!safe || seenEventUrls.has(safe)) continue;
      seenEventUrls.add(safe);
      distinctEvents.push(d);
      if (distinctEvents.length >= maxEventButtons) break;
    }

    const usedLabels = new Set<string>();
    distinctEvents.forEach((d, idx) => {
      let label = distinctEvents.length > 1 ? d.shortButtonLabel : d.buttonLabel;
      if (usedLabels.has(label)) {
        label = idx === 0 ? `${d.buttonLabel}（最新）` : `${d.buttonLabel} #${idx + 1}`;
      }
      usedLabels.add(label);
      pushButton(label, d.url, idx === 0);
    });
  }

  if (manageUrl && buttons.length < 3) {
    pushButton('管理订阅', manageUrl, false);
  }
  return buttons;
}

function plainTextDiv(
  content: string,
  size: 'heading-4' | 'normal' | 'notation',
  color: 'default' | 'grey' | 'blue' = 'default',
): Json {
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content,
      text_size: size,
      text_color: color,
    },
  };
}

function clickableTitleElement(
  content: string,
  url: string,
  hoverTip?: string,
  includeHoverTips = true,
): Json {
  const safeUrl = safeHttpUrl(url);
  if (!safeUrl) {
    return plainTextDiv(content, 'heading-4', 'default');
  }
  return {
    tag: 'interactive_container',
    width: 'fill',
    background_style: 'default',
    has_border: false,
    padding: '0px',
    behaviors: [{ type: 'open_url', default_url: safeUrl }],
    ...(includeHoverTips && hoverTip ? { hover_tips: { tag: 'plain_text', content: hoverTip } } : {}),
    elements: [plainTextDiv(content, 'heading-4', 'blue')],
  };
}

function clickableAggregateItemCard(input: {
  primaryText: string;
  secondaryText: string;
  url: string;
  hoverTip?: string;
  includeHoverTips: boolean;
}): Json {
  const safeUrl = safeHttpUrl(input.url);
  if (!safeUrl) {
    const elements: Json[] = [plainTextDiv(input.primaryText, 'normal', 'default')];
    if (input.secondaryText) {
      elements.push(plainTextDiv(input.secondaryText, 'notation', 'grey'));
    }
    return quoteBox(elements);
  }
  const elements: Json[] = [plainTextDiv(input.primaryText, 'normal', 'blue')];
  if (input.secondaryText) {
    elements.push(plainTextDiv(input.secondaryText, 'notation', 'grey'));
  }
  return {
    tag: 'interactive_container',
    width: 'fill',
    background_style: 'grey-100',
    has_border: false,
    corner_radius: '6px',
    padding: '8px 12px',
    ...(elements.length > 1 ? { direction: 'vertical', vertical_spacing: 'small' } : {}),
    behaviors: [{ type: 'open_url', default_url: safeUrl }],
    ...(input.includeHoverTips && input.hoverTip ? { hover_tips: { tag: 'plain_text', content: input.hoverTip } } : {}),
    elements,
  };
}

function quoteBox(elements: Json[]): Json {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: 'default',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      background_style: 'grey-100',
      padding: '8px 12px',
      ...(elements.length > 1 ? { vertical_spacing: 'small' } : {}),
      elements,
    }],
  };
}

function cardDoubleSerializedBytes(card: Json): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(card)));
}

function buildCardV2(input: {
  repo: string;
  subscriptionName: string;
  eventType: string;
  events: readonly DirectTemplateEventEntry[];
  details: readonly ExtractedEventDetail[];
  buttons: readonly CardButtonSpec[];
  compactClickableItems?: boolean;
}): Json {
  const latestEvidence = input.events.at(-1)?.evidence ?? {};
  const title = resolveEventTitle(input.eventType, latestEvidence);
  const template = resolveHeaderTemplate(input.eventType, latestEvidence);
  const cleanRepo = sanitizeUntrustedDirectText(input.repo, 120);
  const cleanSubName = sanitizeUntrustedDirectText(input.subscriptionName, 100) || '事件订阅';

  const headerTags: Json[] = [];
  const reasons = collectUniqueMatchReasons(input.events);
  for (const r of reasons) {
    if (headerTags.length >= 3) break;
    const tagText = PERSONAL_MATCH_REASON_LABELS[r] ?? String(r);
    if (!tagText) continue;
    headerTags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: tagText.slice(0, 40) },
      color: MATCH_REASON_TAG_COLORS[r] ?? 'blue',
    });
  }

  if (headerTags.length === 0) {
    const statusTag = resolveStatusTag(input.eventType, latestEvidence);
    if (statusTag) {
      headerTags.push({
        tag: 'text_tag',
        text: { tag: 'plain_text', content: statusTag.text.slice(0, 40) },
        color: statusTag.color,
      });
    }
  }

  let hasAggregateTag = false;
  if (input.events.length > 1 && headerTags.length < 3) {
    headerTags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: `聚合 ${input.events.length} 条` },
      color: 'neutral',
    });
    hasAggregateTag = true;
  }

  const header: Json = {
    title: { tag: 'plain_text', content: title.slice(0, 120) },
    ...(cleanRepo ? { subtitle: { tag: 'plain_text', content: cleanRepo } } : {}),
    template,
    ...(headerTags.length ? { text_tag_list: headerTags } : {}),
  };

  const bodyElements: Json[] = [];
  const includeHoverTips = !input.compactClickableItems;

  if (input.details.length === 1) {
    const d = input.details[0]!;
    if (d.objectTitle) {
      bodyElements.push(clickableTitleElement(d.objectTitle, d.objectUrl, d.objectHoverTip, includeHoverTips));
    }
    if (d.metaItems.length) {
      bodyElements.push(plainTextDiv(d.metaItems.join(' · '), 'notation', 'grey'));
    }
    if (d.excerpt) {
      bodyElements.push(quoteBox([plainTextDiv(d.excerpt.text, 'normal', 'default')]));
    }
    if (d.scriptNotice) {
      bodyElements.push(plainTextDiv(`⚠️ ${d.scriptNotice}`, 'notation', 'grey'));
    }
  } else if (input.details.length > 1) {
    const firstTitle = input.details[0]?.objectTitle ?? '';
    const distinctObjectUrls = new Set(input.details.map(d => d.objectUrl).filter(Boolean));
    const sameObject = Boolean(firstTitle)
      && input.details.every(d => d.objectTitle === firstTitle)
      && distinctObjectUrls.size <= 1;

    if (sameObject) {
      const sharedUrl = [...distinctObjectUrls][0] ?? '';
      const sharedTip = input.details.find(d => d.objectUrl === sharedUrl)?.objectHoverTip;
      bodyElements.push(clickableTitleElement(firstTitle, sharedUrl, sharedTip, includeHoverTips));
      const itemDivs: Json[] = input.details.map((d, idx) => {
        const parts: string[] = [];
        if (d.metaItems.length) parts.push(d.metaItems.join(' · '));
        if (d.excerpt) parts.push(d.excerpt.text);
        const line = parts.join(' · ') || d.objectTitle || title;
        return plainTextDiv(`${idx + 1}. ${line}`, 'normal', 'default');
      });
      if (itemDivs.length) {
        bodyElements.push(quoteBox(itemDivs));
      }
    } else if (!input.compactClickableItems && input.details.some(d => Boolean(d.objectUrl))) {
      for (const d of input.details) {
        const secondaryParts: string[] = [];
        if (d.metaItems.length) secondaryParts.push(d.metaItems.join(' · '));
        if (d.excerpt) secondaryParts.push(d.excerpt.text);
        const primaryText = d.objectTitle || secondaryParts.shift() || title;
        bodyElements.push(clickableAggregateItemCard({
          primaryText,
          secondaryText: secondaryParts.join(' · '),
          url: d.objectUrl,
          hoverTip: d.objectHoverTip,
          includeHoverTips,
        }));
      }
    } else {
      const itemDivs: Json[] = input.details.map(d => {
        const parts: string[] = [];
        if (d.objectTitle) parts.push(d.objectTitle);
        if (d.metaItems.length) parts.push(d.metaItems.join(' · '));
        if (d.excerpt) parts.push(d.excerpt.text);
        const line = parts.join(' · ') || d.objectTitle || title;
        return plainTextDiv(`• ${line}`, 'normal', 'default');
      });
      if (itemDivs.length) {
        bodyElements.push(quoteBox(itemDivs));
      }
    }

    const notices = [...new Set(input.details.map(d => d.scriptNotice).filter((n): n is string => Boolean(n)))];
    for (const notice of notices) {
      bodyElements.push(plainTextDiv(`⚠️ ${notice}`, 'notation', 'grey'));
    }
  }

  if (input.buttons.length) {
    bodyElements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: 'small',
      background_style: 'default',
      columns: input.buttons.map(btn => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          type: btn.primary ? 'primary' : 'default',
          size: 'small',
          text: { tag: 'plain_text', content: btn.label },
          behaviors: [{ type: 'open_url', default_url: btn.url }],
        }],
      })),
    });
  }

  const footerParts = [`订阅：${cleanSubName}`];
  if (input.events.length > input.details.length) {
    footerParts.push(`仅展示最近 ${input.details.length} 条（共聚合 ${input.events.length} 条）`);
  } else if (input.events.length > 1 && !hasAggregateTag) {
    footerParts.push(`已聚合 ${input.events.length} 条`);
  }

  if (bodyElements.length) {
    bodyElements.push({ tag: 'hr' });
  }
  bodyElements.push(plainTextDiv(footerParts.join(' · '), 'notation', 'grey'));

  return {
    schema: '2.0',
    config: {
      width_mode: 'default',
      update_multi: true,
      enable_forward: true,
    },
    header,
    body: {
      elements: bodyElements,
    },
  };
}

function buildFallbackPlainText(input: {
  repo: string;
  subscriptionName: string;
  eventType: string;
  events: readonly DirectTemplateEventEntry[];
  details: readonly ExtractedEventDetail[];
  buttons: readonly CardButtonSpec[];
}): string {
  const latestEvidence = input.events.at(-1)?.evidence ?? {};
  const title = resolveEventTitle(input.eventType, latestEvidence);
  const cleanRepo = sanitizeUntrustedDirectText(input.repo, 120);
  const cleanSubName = sanitizeUntrustedDirectText(input.subscriptionName, 100) || '事件订阅';
  const reasons = collectUniqueMatchReasons(input.events).map(r => PERSONAL_MATCH_REASON_LABELS[r] ?? String(r));

  const lines: string[] = [
    cleanRepo ? `${title} · ${cleanRepo}` : title,
  ];
  if (reasons.length) {
    lines.push(`命中：${reasons.join(' / ')}`);
  }

  if (input.details.length === 1) {
    const d = input.details[0]!;
    if (d.objectTitle) lines.push(d.objectTitle);
    if (d.metaItems.length) lines.push(d.metaItems.join(' · '));
    if (d.excerpt) lines.push(`${d.excerpt.label}：${d.excerpt.text}`);
    if (d.scriptNotice) lines.push(d.scriptNotice);
  } else if (input.details.length > 1) {
    for (const d of input.details) {
      const parts = [d.objectTitle, ...d.metaItems, d.excerpt ? `${d.excerpt.label}：${d.excerpt.text}` : ''].filter(Boolean);
      if (parts.length) lines.push(`• ${parts.join(' · ')}`);
    }
    const notices = [...new Set(input.details.map(d => d.scriptNotice).filter((n): n is string => Boolean(n)))];
    for (const notice of notices) lines.push(notice);
  }

  for (const btn of input.buttons) {
    lines.push(`${btn.label}：${btn.url}`);
  }

  const footer = input.events.length > 1
    ? `订阅：${cleanSubName} · 已聚合 ${input.events.length} 条`
    : `订阅：${cleanSubName}`;
  lines.push(footer);
  return lines.join('\n');
}

/**
 * Deterministic zero-LLM Simplified Chinese notification payload builder for all 33 unified Feishu subscription events.
 * Emits a clean Feishu Card JSON 2.0 (`card`) with semantic header, hit-tag pills, quote-boxed excerpt, and optional
 * clickable `open_url` buttons alongside a matching concise plain-text fallback (`text`) for console history and degradation.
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
}): DirectTemplatePayload {
  const recentEvents = input.events.slice(-3);
  const manageUrl = directTemplateManageUrl(input.projectId, input.origin, input.chatId);

  const excerptCaps = recentEvents.length > 1 ? [140, 80, 40] : [280, 140, 60];
  let details = recentEvents.map(e => extractEventDetail(e, input.repo, input.projectId, input.origin, excerptCaps[0]!));
  let buttons = buildActionButtons(details, manageUrl);
  let card = buildCardV2({
    repo: input.repo,
    subscriptionName: input.subscriptionName,
    eventType: input.eventType,
    events: input.events,
    details,
    buttons,
  });

  // Defensive Feishu 30 KB double-serialized payload cap guard.
  for (let i = 1; i < excerptCaps.length && cardDoubleSerializedBytes(card) > DIRECT_CARD_MAX_DOUBLE_BYTES; i++) {
    details = recentEvents.map(e => extractEventDetail(e, input.repo, input.projectId, input.origin, excerptCaps[i]!));
    buttons = buildActionButtons(details, manageUrl);
    card = buildCardV2({
      repo: input.repo,
      subscriptionName: input.subscriptionName,
      eventType: input.eventType,
      events: input.events,
      details,
      buttons,
    });
  }
  if (cardDoubleSerializedBytes(card) > DIRECT_CARD_MAX_DOUBLE_BYTES) {
    card = buildCardV2({
      repo: input.repo,
      subscriptionName: input.subscriptionName,
      eventType: input.eventType,
      events: input.events,
      details,
      buttons,
      compactClickableItems: true,
    });
  }

  const text = buildFallbackPlainText({
    repo: input.repo,
    subscriptionName: input.subscriptionName,
    eventType: input.eventType,
    events: input.events,
    details,
    buttons,
  });

  return {
    events: input.events,
    text,
    card,
  };
}

/**
 * Resolves the Feishu interactive card payload sent by `ScheduleWorker.sendChannel`:
 * - Uses stored Card 2.0 (`payload.card`) when present and gracefully appends a recovery note if `parentRemoteMessageId`
 *   links this notification to an earlier incident alert;
 * - Falls back seamlessly to a legacy `plain_text` card for pre-upgrade outbox rows that only contain `payload.text`.
 */
export function buildDirectNotificationCardContent(
  payload: Json,
  options: { parentRemoteMessageId?: string | null } = {},
): { content: Json; fallbackText: string; isCardV2: boolean } {
  const hasParent = Boolean(options.parentRemoteMessageId && String(options.parentRemoteMessageId).trim());
  const baseText = String(payload.text ?? '').slice(0, 11_900);
  const fallbackText = hasParent
    ? `${baseText}${baseText ? '\n' : ''}已关联原故障通知`
    : baseText;

  const rawCard = payload.card;
  if (
    rawCard
    && typeof rawCard === 'object'
    && !Array.isArray(rawCard)
    && (rawCard as Json).schema === '2.0'
    && (rawCard as Json).body
    && typeof (rawCard as Json).body === 'object'
    && Array.isArray(((rawCard as Json).body as Json).elements)
  ) {
    const card = JSON.parse(JSON.stringify(rawCard)) as Json;
    if (hasParent) {
      const elements = (card.body as Json).elements as Json[];
      const last = elements.at(-1);
      if (
        last
        && typeof last === 'object'
        && last.tag === 'div'
        && last.text
        && typeof last.text === 'object'
        && (last.text as Json).tag === 'plain_text'
        && typeof (last.text as Json).content === 'string'
      ) {
        (last.text as Json).content = `${String((last.text as Json).content)} · 已关联原故障通知`;
      } else {
        elements.push(plainTextDiv('已关联原故障通知', 'notation', 'grey'));
      }
    }
    return { content: card, fallbackText, isCardV2: true };
  }

  return {
    content: {
      elements: [{
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: fallbackText.slice(0, 12_000),
        },
      }],
    },
    fallbackText,
    isCardV2: false,
  };
}
