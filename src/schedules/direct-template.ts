import type { Json } from '../core/security.js';
import { CHANNEL_EVENT_METADATA, type ChannelEventType } from '../channels/event-catalog.js';
import type { EventFilterDecision } from '../events/types.js';

export interface DirectTemplateEventEntry {
  sequence: number;
  type: string;
  evidence: Json;
  at: number;
  script_decision?: EventFilterDecision | null;
  script_reason?: string | null;
  script_tags?: string[];
  script_error_code?: string | null;
  script_error_line?: number | null;
}

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : '';
}

export function directTemplateEventUrl(repo: string, projectId: string, origin: string, evidence: Json): string {
  const base = origin ? origin.replace(/\/+$/, '') : '';
  const htmlUrl = cleanStr(evidence.html_url, 500);
  if (htmlUrl && /^https?:\/\//i.test(htmlUrl)) return htmlUrl;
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
  const headline = cleanStr(p.title, 140)
    || cleanStr(p.display_title, 140)
    || cleanStr(p.workflow_run_name, 140)
    || cleanStr(p.workflow_name, 140)
    || cleanStr(p.job_name, 140)
    || cleanStr(p.tag_name, 80)
    || cleanStr(p.rule_name, 100)
    || cleanStr(p.directory, 120)
    || cleanStr(p.rule_id, 80)
    || cleanStr(p.risk_type_id, 80);
  if (headline) parts.push(headline);
  const conclusion = cleanStr(p.conclusion, 40)
    || cleanStr(p.review_conclusion, 40)
    || cleanStr(p.task_outcome, 40)
    || cleanStr(p.suggestion, 40)
    || cleanStr(p.action, 40)
    || cleanStr(p.error, 80)
    || cleanStr(p.error_code, 80);
  if (conclusion) parts.push(`状态：${conclusion}`);
  const branch = cleanStr(p.branch, 80) || cleanStr(p.head_branch, 80) || cleanStr(p.base_branch, 80);
  if (branch) parts.push(`分支：${branch}`);
  const actor = cleanStr(p.actor, 60) || cleanStr(p.author, 60);
  if (actor) parts.push(`触发人：${actor}`);
  const summary = cleanStr(p.root_cause_summary, 240) || cleanStr(p.summary_excerpt, 240);
  if (summary) parts.push(summary);
  if (entry.script_decision === 'unknown' && entry.script_reason) {
    parts.push(`脚本判定未知（已直发兜底）：${entry.script_reason.slice(0, 120)}`);
  } else if (entry.script_decision === 'error') {
    const lineHint = entry.script_error_line != null ? `第 ${entry.script_error_line} 行` : '';
    const codeHint = entry.script_error_code ? ` ${entry.script_error_code}` : '';
    parts.push(`筛选脚本异常（${[lineHint, codeHint.trim()].filter(Boolean).join(' / ') || 'runtime_error'}，已直发兜底）`);
  }
  return parts.join(' · ');
}

/**
 * Deterministic zero-LLM Simplified Chinese notification payload builder for all 22 unified Feishu subscription events.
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
  const details = input.events
    .slice(-3)
    .map(summarizeEventLine)
    .filter(Boolean);
  const lines = [
    `${input.repo} · ${label}`,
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
