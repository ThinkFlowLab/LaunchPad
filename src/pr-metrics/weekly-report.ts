import { fail, type Json } from '../core/security.js';
import { localParts } from '../schedules/time.js';
import type { PublicBoardDeliveryHealth } from './types.js';

export const DELIVERY_WEEKLY_REPORT_DEFAULTS = {
  enabled: false,
  weekday: 1,
  send_time: '09:00',
  timezone: 'Asia/Shanghai',
  max_attempts: 3,
  retry_base_ms: 60_000,
  max_message_chars: 6000,
} as const;

export const DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERIES = ['get_delivery_weekly_report'] as const;
export const DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMANDS = [
  'delivery_weekly_report.update',
  'delivery_weekly_report.send_now',
] as const;
export const DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERY_SET = new Set<string>(DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERIES);
export const DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMAND_SET = new Set<string>(DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMANDS);

export type WeeklyReportRunState = 'queued' | 'sent' | 'failed' | 'blocked' | 'empty_data';

export interface DeliveryWeeklyReportSettings {
  repository_id: string;
  enabled: boolean;
  chat_id: string;
  binding_id: string;
  weekday: number;
  send_time: string;
  timezone: string;
  revision: number;
  updated_by: string | null;
  updated_at: number | null;
}

export interface DeliveryWeeklyReportScheduleInput {
  weekday: number;
  send_time: string;
  timezone: string;
}

export interface DeliveryWeeklyReportPeriod {
  period_key: string;
  occurrence_at: number;
  due: boolean;
  next_occurrence_at: number;
}

const sendTimePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEFAULT_MAX_TIMEZONE_CHECK_CACHE = 512;
let maxTimezoneCheckCache = DEFAULT_MAX_TIMEZONE_CHECK_CACHE;
const timezoneCheck = new Map<string, true>();

export function isValidWeeklyReportTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 64) return false;
  if (timezoneCheck.has(timezone)) {
    timezoneCheck.delete(timezone);
    timezoneCheck.set(timezone, true);
    return true;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    return false;
  }
  timezoneCheck.set(timezone, true);
  while (timezoneCheck.size > maxTimezoneCheckCache) {
    const oldest = timezoneCheck.keys().next().value;
    if (oldest === undefined) break;
    timezoneCheck.delete(oldest);
  }
  return true;
}

/** Diagnostic and test helpers for the bounded weekly-report timezone validation cache. */
export function getWeeklyReportTimezoneCacheSizeForTest(): number {
  return timezoneCheck.size;
}

export function setWeeklyReportTimezoneCacheLimitForTest(limit: number | null): void {
  maxTimezoneCheckCache = limit === null ? DEFAULT_MAX_TIMEZONE_CHECK_CACHE : Math.max(1, Math.floor(limit));
  while (timezoneCheck.size > maxTimezoneCheckCache) {
    const oldest = timezoneCheck.keys().next().value;
    if (oldest === undefined) break;
    timezoneCheck.delete(oldest);
  }
}

export function clearWeeklyReportTimezoneCacheForTest(): void {
  timezoneCheck.clear();
}

/** Validates and normalizes the MVP schedule fields (ISO weekday 1=Monday..7=Sunday, HH:MM, IANA zone). */
export function normalizeWeeklyReportSchedule(input: Partial<DeliveryWeeklyReportScheduleInput>): DeliveryWeeklyReportScheduleInput {
  const weekday = input.weekday ?? DELIVERY_WEEKLY_REPORT_DEFAULTS.weekday;
  if (!Number.isSafeInteger(weekday) || weekday < 1 || weekday > 7) {
    return fail(400, 'invalid_delivery_weekly_report_settings', 'weekday');
  }
  const sendTime = String(input.send_time ?? DELIVERY_WEEKLY_REPORT_DEFAULTS.send_time).trim();
  if (!sendTimePattern.test(sendTime)) {
    return fail(400, 'invalid_delivery_weekly_report_settings', 'send_time');
  }
  const timezone = String(input.timezone ?? DELIVERY_WEEKLY_REPORT_DEFAULTS.timezone).trim();
  if (!isValidWeeklyReportTimezone(timezone)) {
    return fail(400, 'invalid_delivery_weekly_report_settings', 'timezone');
  }
  return { weekday, send_time: sendTime, timezone };
}

const wall = (p: number[]) => Date.UTC(p[0]!, p[1]! - 1, p[2]!, p[3]!, p[4]!);

/** Resolves a local wall-clock minute in `timezone` to UTC ms, choosing the earliest fold and rejecting gaps. */
function localMinuteToUtc(year: number, month: number, day: number, hour: number, minute: number, timezone: string): number {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const delta of [-36, -12, 0, 12, 36]) {
    const probe = local + delta * 3600000;
    offsets.add(wall(localParts(probe, timezone)) - probe);
  }
  const candidates = [...offsets].map(offset => local - offset).filter(at => wall(localParts(at, timezone)) === local);
  if (!candidates.length) return fail(400, 'invalid_delivery_weekly_report_settings', 'send_time');
  return Math.min(...candidates);
}

function addDays(dateIso: string, days: number): { year: number; month: number; day: number } {
  const [y, m, d] = dateIso.split('-').map(Number);
  const at = new Date(Date.UTC(y!, m! - 1, d! + days));
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}
const pad = (value: number) => String(value).padStart(2, '0');
const isoDate = (date: { year: number; month: number; day: number }) => `${date.year}-${pad(date.month)}-${pad(date.day)}`;

/**
 * Computes the current report period in the configured timezone. `period_key` is the local Monday date
 * (YYYY-MM-DD) of the week containing `nowMs`; the scheduled occurrence is the configured ISO weekday at
 * HH:MM in that week. A tick at/after that occurrence is due once per period. No historical backfill is
 * enumerated: the stable period key and the runs/outbox unique keys make repeated ticks idempotent.
 */
export function weeklyReportPeriod(nowMs: number, input: DeliveryWeeklyReportScheduleInput): DeliveryWeeklyReportPeriod {
  const schedule = normalizeWeeklyReportSchedule(input);
  const [year, month, day, hour, minute] = localParts(nowMs, schedule.timezone) as [number, number, number, number, number];
  const localMidnight = Date.UTC(year, month - 1, day);
  const jsDay = new Date(localMidnight).getUTCDay(); // 0=Sunday
  const isoWeekday = jsDay === 0 ? 7 : jsDay;
  const monday = { year, month, day };
  const mondayDate = new Date(localMidnight - (isoWeekday - 1) * 86400000);
  const periodKey = isoDate({ year: mondayDate.getUTCFullYear(), month: mondayDate.getUTCMonth() + 1, day: mondayDate.getUTCDate() });
  void monday;
  const [sendHour, sendMinute] = schedule.send_time.split(':').map(Number) as [number, number];
  const occurrenceDate = addDays(periodKey, schedule.weekday - 1);
  const occurrenceAt = localMinuteToUtc(occurrenceDate.year, occurrenceDate.month, occurrenceDate.day, sendHour, sendMinute, schedule.timezone);
  const nextWeekMonday = addDays(periodKey, 7);
  const nextOccurrenceDate = addDays(isoDate(nextWeekMonday), schedule.weekday - 1);
  const nextOccurrenceAt = localMinuteToUtc(nextOccurrenceDate.year, nextOccurrenceDate.month, nextOccurrenceDate.day, sendHour, sendMinute, schedule.timezone);
  return {
    period_key: periodKey,
    occurrence_at: occurrenceAt,
    due: nowMs >= occurrenceAt,
    next_occurrence_at: occurrenceAt > nowMs ? occurrenceAt : nextOccurrenceAt,
  };
}

const num1 = (value: number | null | undefined): string => typeof value === 'number' && Number.isFinite(value)
  ? String(Number(value.toFixed(1))) : '无数据';
const pct = (value: number | null | undefined): string => typeof value === 'number' && Number.isFinite(value)
  ? `${Number(value.toFixed(2))}%` : '无数据';
const hours = (value: number | null | undefined): string => typeof value === 'number' && Number.isFinite(value)
  ? `${Number(value.toFixed(2))}h` : '无数据';
const count = (value: number | null | undefined): string => typeof value === 'number' && Number.isFinite(value) ? String(value) : '无数据';

export function truncateWeeklyReport(text: string, maxChars = DELIVERY_WEEKLY_REPORT_DEFAULTS.max_message_chars): string {
  if (text.length <= maxChars) return text;
  const suffix = '\n…（内容过长，已截断）';
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

/**
 * Deterministic Chinese plain-text template over the already-sanitized public-board projection only:
 * `deliveryHealth.observability` aggregate counts/ratios plus the last 12 weekly_trend points. It never
 * reads notes, PR/Issue titles or numbers, logins, paths, task ids, URLs or cost rows; the project
 * full_name and fixed Chinese labels are the only text fields. Missing observability renders one fixed
 * empty-state sentence and nothing else (no guessed zeros).
 */
export function renderWeeklyReport(input: { full_name: string; generated_at: string; health: PublicBoardDeliveryHealth }): { text: string; empty: boolean } {
  const { full_name, generated_at, health } = input;
  const obs = health.observability;
  const header = [
    `交付效能周报 · ${full_name}`,
    `生成时间：${generated_at}`,
  ];
  if (!obs) {
    return {
      text: [
        ...header,
        '本周暂无交付效能观测数据',
      ].join('\n'),
      empty: true,
    };
  }
  const lines: string[] = [
    ...header,
    `统计窗口：近 ${count(obs.window.days)} 天（${obs.window.from} ~ ${obs.window.to}）`,
    `口径版本：${obs.definitions_version}`,
    '',
    '【交付漏斗】',
    `新建 PR：${count(obs.funnel.opened)}（默认分支打开 ${count(obs.funnel.opened_default)}，默认分支合并 ${count(obs.funnel.merged_default)}，其他分支合并 ${count(obs.funnel.merged_other)}，关闭未合并 ${count(obs.funnel.closed_unmerged)}，关闭未合并率 ${pct(obs.funnel.closed_unmerged_rate_pct)}）`,
    `净积压变化：${count(obs.funnel.net_backlog_change)}`,
    `人类 PR：${count(obs.funnel.human.prs)} 个（占比 ${pct(obs.funnel.human.share_pct)}，合并 ${count(obs.funnel.human.merged)}，关闭未合并 ${count(obs.funnel.human.closed_unmerged)}，多轮 ${count(obs.funnel.human.multi_round_prs)}，回滚 ${count(obs.funnel.human.reverts)}）`,
    `Bot PR：${count(obs.funnel.bot.prs)} 个（占比 ${pct(obs.funnel.bot.share_pct)}，合并 ${count(obs.funnel.bot.merged)}，关闭未合并 ${count(obs.funnel.bot.closed_unmerged)}，多轮 ${count(obs.funnel.bot.multi_round_prs)}，回滚 ${count(obs.funnel.bot.reverts)}）`,
    '',
    '【进行中 WIP】',
    `开放 PR：${count(obs.wip.open_total)}（草稿 ${count(obs.wip.draft)}，非草稿 ${count(obs.wip.non_draft)}）`,
    `等待评审 ${count(obs.wip.waiting_review)} · 等待作者 ${count(obs.wip.waiting_author)} · 等待 CI ${count(obs.wip.waiting_ci)} · 冲突 ${count(obs.wip.conflicted)}`,
    `老化分桶：24 小时内 ${count(obs.wip.aging_buckets.lt_24h)} · 1–3 天 ${count(obs.wip.aging_buckets.d1_3)} · 3–7 天 ${count(obs.wip.aging_buckets.d3_7)} · 超过 7 天 ${count(obs.wip.aging_buckets.gt_7d)}`,
    '',
    '【停留与审阅】',
    `草稿转就绪 P50 ${hours(obs.dwell.draft_to_ready.p50_hours)} / P90 ${hours(obs.dwell.draft_to_ready.p90_hours)}（样本 ${count(obs.dwell.draft_to_ready.samples)}）`,
    `就绪到合并 P50 ${hours(obs.dwell.ready_to_merge.p50_hours)} / P90 ${hours(obs.dwell.ready_to_merge.p90_hours)}（样本 ${count(obs.dwell.ready_to_merge.samples)}）`,
    `首次响应 TTFR P50 ${hours(obs.dwell.ttfr.p50_hours)} / P90 ${hours(obs.dwell.ttfr.p90_hours)}（30 分钟内 ${pct(obs.dwell.ttfr.within_30m_pct)}，1 小时内 ${pct(obs.dwell.ttfr.within_1h_pct)}）`,
    `评审到批准 P50 ${hours(obs.dwell.review_to_approval.p50_hours)} / P90 ${hours(obs.dwell.review_to_approval.p90_hours)}；批准到合并 P50 ${hours(obs.dwell.approval_to_merge.p50_hours)} / P90 ${hours(obs.dwell.approval_to_merge.p90_hours)}`,
    `评审轮次 P50 ${num1(obs.dwell.review_rounds.p50)} / P95 ${num1(obs.dwell.review_rounds.p95)}（样本 ${count(obs.dwell.review_rounds.samples)}）；要求修改率 ${pct(obs.dwell.changes_requested_rate_pct)}`,
    `审阅覆盖 ${pct(obs.quality_review.review_coverage_rate_pct)}；裸合并率 ${pct(obs.quality_review.bare_merge_rate_pct)}（${count(obs.quality_review.bare_merge_count)} 个）；正式批准 ${pct(obs.quality_review.formal_approved_rate_pct)}；人类批准 ${pct(obs.quality_review.human_approved_rate_pct)}；AI 批准 ${pct(obs.quality_review.ai_approved_rate_pct)}`,
    `短期返工文件数：${count(obs.quality_review.short_term_rework_files_count)}（合并样本 ${count(obs.quality_review.merged_default_samples)}）`,
    '',
    '【冲突与 AI 检视】',
    `开放非草稿 ${count(obs.conflicts.open_non_draft)}，其中冲突 ${count(obs.conflicts.conflicted)}（冲突率 ${pct(obs.conflicts.open_conflict_ratio_pct)}）`,
    `曾冲突合并样本 ${count(obs.conflicts.ever_conflicted_merged_samples)}（冲突率 ${pct(obs.conflicts.ever_conflicted_rate_pct)}）；冲突解决 P50 ${hours(obs.conflicts.resolution_count.p50)} / P90 ${hours(obs.conflicts.resolution_count.p90)}（样本 ${count(obs.conflicts.resolution_count.samples)}）`,
    `AI 检视：可用 ${obs.ai_review.available ? '是' : '否'}；发现 ${count(obs.ai_review.findings_total)}（必改 ${count(obs.ai_review.must_fix_total)}），已解决 ${count(obs.ai_review.resolved_total)}（必改已解决 ${count(obs.ai_review.must_fix_resolved_total)}），驳回 ${count(obs.ai_review.dismissed_total)}`,
    `解决率 ${pct(obs.ai_review.resolution_rate_pct)}；必改解决率 ${pct(obs.ai_review.must_fix_resolution_rate_pct)}；驳回率 ${pct(obs.ai_review.dismissed_rate_pct)}；每 PR 平均阻塞 ${num1(obs.ai_review.avg_blocking_per_pr)}（合并上下文 ${count(obs.ai_review.merged_context_prs)}）`,
    '',
    '【Issue 与 CI 门禁】',
    `Issue：可用 ${obs.issues.available ? '是' : '否'}；新建 ${count(obs.issues.opened)}，关闭 ${count(obs.issues.closed)}，开放积压 ${count(obs.issues.open_backlog)}，净变化 ${count(obs.issues.net_change)}`,
    `首响应覆盖 ${pct(obs.issues.response_coverage_pct)}；TTFR P50 ${hours(obs.issues.ttfr.p50_hours)} / P90 ${hours(obs.issues.ttfr.p90_hours)}；关闭周期 P50 ${hours(obs.issues.close_cycle.p50_hours)} / P90 ${hours(obs.issues.close_cycle.p90_hours)}；交付前置时间 P50 ${hours(obs.issues.lead_time.p50_hours)} / P90 ${hours(obs.issues.lead_time.p90_hours)}`,
    `等待人类平均 ${hours(obs.issues.waiting_human_avg_hours)} / P90 ${hours(obs.issues.waiting_human_p90_hours)}`,
    `CI 门禁：可用 ${obs.ci_gate.available ? '是' : '否'}；首次通过率 ${pct(obs.ci_gate.first_pass_rate_pct)}；重跑浪费率 ${pct(obs.ci_gate.rerun_waste_rate_pct)}；时长 P50 ${hours(obs.ci_gate.duration.p50_hours)} / P90 ${hours(obs.ci_gate.duration.p90_hours)}；运行 ${count(obs.ci_gate.runs)}；排队退出率 ${pct(obs.ci_gate.queue_exit_rate_pct)}`,
    `AI 投入产出：非工作占比 ${pct(obs.ai_roi.non_working_share_pct)}（样本 ${count(obs.ai_roi.non_working_samples)}）`,
  ];
  const trend = Array.isArray(health.weekly_trend) ? health.weekly_trend.slice(-12) : [];
  lines.push('', '【近 12 周趋势】');
  if (!trend.length) {
    lines.push('暂无趋势数据');
  } else {
    for (const week of trend) {
      lines.push(`${week.week_start}：合并 ${count(week.merged_count)}，合并 P50 ${hours(week.merge_p50_hours)}，回滚 ${count(week.reverts_count)}，冲突率 ${pct(week.conflict_ratio_pct)}，审阅覆盖 ${pct(week.review_coverage_rate_pct)}，CI 首次通过 ${pct(week.ci_first_pass_rate_pct)}，AI 解决率 ${pct(week.ai_resolution_rate_pct)}`);
    }
  }
  return { text: truncateWeeklyReport(lines.join('\n')), empty: false };
}

export function weeklyReportOutboxKey(repositoryId: string, periodKey: string): string {
  return `delivery-weekly:${repositoryId}:${periodKey}`;
}

/** Stable audit resource: project, period and outbox id. */
export function weeklyReportAuditResource(repositoryId: string, periodKey: string, outboxId: string | null): string {
  return `${repositoryId}:${periodKey}:${outboxId ?? 'no-outbox'}`;
}

export function weeklyReportProtection(input: {
  repository_id: string;
  chat_id: string;
  binding_id: string;
  period_key: string;
  config_revision: number;
}): Json {
  return {
    kind: 'delivery_weekly_report',
    project_id: input.repository_id,
    chat_id: input.chat_id,
    binding_id: input.binding_id,
    repository_id: input.repository_id,
    period_key: input.period_key,
    config_revision: input.config_revision,
  };
}
