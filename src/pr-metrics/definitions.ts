/**
 * Central, versioned metric definitions for the delivery observability system (#42).
 *
 * Every dashboard, API trend/compare, management query and public-board snapshot reads the same
 * definitions and aggregation code. Work-hours classification, noise-bot filtering and age buckets are
 * defined once here so 控制台 / 公开看板 口径一致。
 */
export const PR_METRICS_DEFINITIONS_VERSION = '2026-12-observability-v1';

/** Monday-Friday 09:00-18:00 at UTC+8 is the platform default working time for TTFR / non-working share. */
export const WORKING_HOURS_TZ_OFFSET_MINUTES = 8 * 60;
export const WORKING_HOURS_START_MINUTE = 9 * 60;
export const WORKING_HOURS_END_MINUTE = 18 * 60;

/** Non-review bots whose comments / reviews must not count as "有效反馈" for TTFR. */
export const NOISE_BOT_LOGINS: readonly string[] = [
  'dependabot',
  'dependabot[bot]',
  'renovate',
  'renovate[bot]',
  'github-actions',
  'github-actions[bot]',
  'codecov',
  'codecov[bot]',
  'sonarcloud',
  'sonarcloud[bot]',
  'snyk-bot',
  'mergify',
  'mergify[bot]',
  'pre-commit-ci',
  'pre-commit-ci[bot]',
  'formatting-bot',
  'lint-bot',
  'stale',
  'stale[bot]',
];

/** Review-relevant AI actors from LaunchPad itself; they count as effective feedback. */
export const AI_REVIEWER_IDS: readonly string[] = ['launchpad-ai'];

export function isNoiseBot(login: string | null | undefined): boolean {
  if (!login) return false;
  return NOISE_BOT_LOGINS.includes(login.trim().toLowerCase());
}

/** Shared pure classifier for GitHub bot accounts (App bots, `type: Bot`, and known automation logins). */
export function isBotUser(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false;
  const u = user as Record<string, unknown>;
  const type = String(u.type || u.__typename || '').toLowerCase();
  if (type === 'bot') return true;
  const login = String(u.login || '').trim().toLowerCase();
  return login.endsWith('[bot]') || isNoiseBot(login);
}

export function isEffectiveAiReviewer(actorGitHubId: string | null | undefined): boolean {
  if (!actorGitHubId) return false;
  return AI_REVIEWER_IDS.includes(actorGitHubId.trim().toLowerCase());
}

export function minutesOfLocalDay(iso: string, tzOffsetMinutes = WORKING_HOURS_TZ_OFFSET_MINUTES): { weekday: number; minute: number } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const local = new Date(ms + tzOffsetMinutes * 60_000);
  const weekday = local.getUTCDay(); // 0 Sunday .. 6 Saturday
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  return { weekday, minute };
}

export function isWorkingHours(iso: string): boolean {
  const local = minutesOfLocalDay(iso);
  if (!local) return false;
  if (local.weekday === 0 || local.weekday === 6) return false;
  return local.minute >= WORKING_HOURS_START_MINUTE && local.minute < WORKING_HOURS_END_MINUTE;
}

export function isNonWorkingHours(iso: string): boolean {
  return !isWorkingHours(iso);
}

import type { AgingBucketKey } from './types.js';

export function agingBucket(ageHours: number): AgingBucketKey {
  if (ageHours < 24) return 'lt_24h';
  if (ageHours < 72) return 'd1_3';
  if (ageHours < 168) return 'd3_7';
  return 'gt_7d';
}

/**
 * Canonical Issue label matchers for splitting Issue time statistics into Total / Feature / Bug.
 * Kept aligned with `public-board/single-repo/gsb/collectors.py` and `management-view.js`.
 */
export const ISSUE_FEATURE_LABEL_RE = /^(?:(?:type|kind|category)\s*[:/]\s*)?(?:feat(?:ure)?(?:[- ]request)?|new[- ]feature|enhancement|需求|新功能|功能)$/i;
export const ISSUE_BUG_LABEL_RE = /^(?:(?:type|kind|category)\s*[:/]\s*)?(?:bug(?:fix|-fix|[- ]report)?|defect|缺陷|故障)$/i;

export function classifyIssueLabels(labels: readonly string[]): { isFeature: boolean; isBug: boolean } {
  let isFeature = false;
  let isBug = false;
  for (const raw of labels) {
    const name = String(raw || '').trim();
    if (!name) continue;
    if (!isFeature && ISSUE_FEATURE_LABEL_RE.test(name)) isFeature = true;
    if (!isBug && ISSUE_BUG_LABEL_RE.test(name)) isBug = true;
    if (isFeature && isBug) break;
  }
  return { isFeature, isBug };
}

export interface MetricDefinition {
  id: string;
  label: string;
  category: 'funnel' | 'dwell' | 'conflict' | 'quality' | 'review' | 'ai_review' | 'issue' | 'ci_gate' | 'ai_roi';
  unit: 'count' | 'pct' | 'hours' | 'rounds' | 'per_1k' | 'currency';
  trend: boolean;
  compare: boolean;
  historical_backfillable: boolean;
  formula: string;
}

export const PR_METRICS_DEFINITIONS: readonly MetricDefinition[] = [
  { id: 'pr_opened', label: 'PR 新建数', category: 'funnel', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: '窗口内新建 PR 数（按 created_at）' },
  { id: 'pr_merged', label: 'PR 合入数', category: 'funnel', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: '窗口内合并 PR 数，区分默认分支与非默认分支' },
  { id: 'effective_merges_30d', label: '有效合入（满 30 天）', category: 'funnel', unit: 'count', trend: false, compare: true, historical_backfillable: true, formula: '窗口内满 30 天的默认分支合入 PR 中，前 720 小时内无未驳回的回滚归因的数量' },
  { id: 'cohort_revert_rate_30d', label: '同批 30 天回滚率', category: 'quality', unit: 'per_1k', trend: false, compare: true, historical_backfillable: true, formula: '同批满 30 天的默认分支合入 PR 中，前 720 小时内有未驳回回滚归因的 PR 数 / 同批 PR 数 × 1000' },
  { id: 'closed_unmerged_rate', label: '未合入关闭率（弃单率）', category: 'funnel', unit: 'pct', trend: true, compare: true, historical_backfillable: true, formula: '窗口内关闭且未合入 PR / 已终结 PR（合并+关闭未合并）' },
  { id: 'net_backlog_change', label: '净积压变化', category: 'funnel', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: 'Opened - Merged - ClosedUnmerged（窗口内）' },
  { id: 'bot_pr_adoption_rate', label: 'Bot PR 采纳合入率', category: 'funnel', unit: 'pct', trend: true, compare: true, historical_backfillable: true, formula: '窗口内已终结 Bot PR 中合入的比例；多轮修订后合入率仅统计 review_rounds>0 的 Bot PR' },
  { id: 'wip_open', label: '开放 PR WIP', category: 'funnel', unit: 'count', trend: false, compare: false, historical_backfillable: true, formula: '当前开放 PR，按草稿/非草稿、等待审阅/等待作者/等待 CI/冲突分组' },
  { id: 'draft_to_ready', label: 'Draft → Ready 耗时', category: 'dwell', unit: 'hours', trend: false, compare: true, historical_backfillable: true, formula: 'ready_for_review_at - created_at（Draft PR），P50/P90' },
  { id: 'ttfr', label: '首次有效反馈等待（TTFR）', category: 'dwell', unit: 'hours', trend: true, compare: true, historical_backfillable: true, formula: 'Ready → 首次有效人类/AI 审阅或评审评论；剔除工具/格式化等非评审 Bot；拆分工作时段 vs 非工作时段（工作日 09:00-18:00 UTC+8）' },
  { id: 'review_to_approval', label: '首次有效反馈 → 首次正式批准', category: 'dwell', unit: 'hours', trend: false, compare: true, historical_backfillable: true, formula: 'first_approved_at - first_effective_feedback_at，P50/P90' },
  { id: 'approval_to_merge', label: '获批 → 合入耗时', category: 'dwell', unit: 'hours', trend: false, compare: true, historical_backfillable: true, formula: 'merged_at - first_approved_at，P50/P90' },
  { id: 'changes_requested_rate', label: '变更请求比例', category: 'dwell', unit: 'pct', trend: false, compare: true, historical_backfillable: true, formula: '窗口内合入默认分支 PR 中生命周期内出现过 CHANGES_REQUESTED 的比例' },
  { id: 'aging_le_24h', label: '开放非草稿 PR 停留 <24h', category: 'dwell', unit: 'count', trend: false, compare: false, historical_backfillable: true, formula: '当前开放非草稿 PR 按停留时长分桶 <24h / 1~3 天 / 3~7 天 / >7 天' },
  { id: 'open_conflict_rate', label: '开放 PR 冲突率', category: 'conflict', unit: 'pct', trend: true, compare: true, historical_backfillable: false, formula: '当前开放非草稿 PR 中 mergeable_state=dirty 占比；历史趋势来自每日快照，启用采集前无数据' },
  { id: 'ever_conflicted_rate', label: '合入前曾经冲突率', category: 'conflict', unit: 'pct', trend: false, compare: true, historical_backfillable: false, formula: '窗口内合入默认分支 PR 中生命周期内至少记录过一次 dirty 的比例' },
  { id: 'conflict_resolutions', label: '单 PR 解冲次数', category: 'conflict', unit: 'rounds', trend: false, compare: true, historical_backfillable: false, formula: 'PR 生命周期进入 dirty 的次数（冲突 episode 数），P50/P90' },
  { id: 'conflict_hotspot_files', label: '冲突热点文件 Top N', category: 'conflict', unit: 'count', trend: false, compare: false, historical_backfillable: false, formula: '窗口内被多个开放 PR 同时修改或被曾冲突 PR 修改次数最多的文件路径，导出取榜内文件数（最多 10，无文件采集时为空）' },
  { id: 'revert_rate', label: '回退率（Revert）', category: 'quality', unit: 'per_1k', trend: true, compare: true, historical_backfillable: true, formula: '每千次默认分支合入中非驳回的回滚归因数；拆分人类/Bot PR' },
  { id: 'fix_forward_count', label: '回归修复（Fix-forward）', category: 'quality', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: '按检测时间统计窗口内指向默认分支已合入 PR 的未驳回回归修复归因数' },
  { id: 'short_term_rework_files', label: '短期高频返工文件', category: 'quality', unit: 'count', trend: false, compare: false, historical_backfillable: false, formula: '合入后 14 天内被回归修复/回退 PR 再次修改的文件排行，导出取榜内文件数（最多 10）' },
  { id: 'review_coverage_rate', label: '有效审阅覆盖率', category: 'review', unit: 'pct', trend: true, compare: true, historical_backfillable: true, formula: '窗口内合入默认分支 PR 中获得有效人类/AI 审阅（非噪音 Bot）的比例' },
  { id: 'bare_merge_rate', label: '零审阅裸合率', category: 'review', unit: 'pct', trend: true, compare: true, historical_backfillable: true, formula: '窗口内合入默认分支 PR 中无任何有效审阅的比例' },
  { id: 'ai_finding_resolution_rate', label: 'AI 检视意见修复率', category: 'ai_review', unit: 'pct', trend: true, compare: true, historical_backfillable: false, formula: 'AI 检视发现中在 PR 合入前被真实修复并关闭的比例；拆列 must-fix 修复率与总修复率' },
  { id: 'ai_finding_dismissed_rate', label: 'AI 检视驳回率', category: 'ai_review', unit: 'pct', trend: true, compare: true, historical_backfillable: false, formula: '作者显式驳回/异议的 AI 检视发现占比' },
  { id: 'issue_opened', label: 'Issue 新建数', category: 'issue', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: '窗口内新建 Issue 数' },
  { id: 'issue_closed', label: 'Issue 关闭数', category: 'issue', unit: 'count', trend: true, compare: true, historical_backfillable: true, formula: '窗口内关闭 Issue 数' },
  { id: 'issue_ttfr', label: 'Issue 首次有效响应等待', category: 'issue', unit: 'hours', trend: false, compare: true, historical_backfillable: true, formula: 'Issue Created → 首个非作者人类/AI 有效响应；含 1 小时内响应率与工作时段分拆' },
  { id: 'issue_close_cycle', label: 'Issue 关闭周期', category: 'issue', unit: 'hours', trend: true, compare: true, historical_backfillable: true, formula: 'Issue Created → Closed，P50/P90' },
  { id: 'issue_lead_time', label: '需求到 PR 前置时间', category: 'issue', unit: 'hours', trend: false, compare: true, historical_backfillable: true, formula: 'Issue Created → 首个关联 PR Opened（closing keyword）' },
  { id: 'issue_waiting_human', label: '需人工决策滞留时长', category: 'issue', unit: 'hours', trend: false, compare: false, historical_backfillable: false, formula: 'Issue 处于待人工拍板标签状态的累计时长，平均与 P90，导出取所有有等待记录的 Issue 的当前均值' },
  { id: 'ci_first_pass_rate', label: 'PR 门禁 CI 首次通过率', category: 'ci_gate', unit: 'pct', trend: true, compare: true, historical_backfillable: false, formula: 'PR 最新提交首次 CI 运行即全绿的比例（按 head_sha + run_attempt=1）' },
  { id: 'ci_rerun_waste_rate', label: 'CI 重跑浪费率', category: 'ci_gate', unit: 'pct', trend: true, compare: true, historical_backfillable: false, formula: 'PR 门禁 CI 因失败后重跑的占比（同一 head_sha 多次 workflow_run）' },
  { id: 'ci_duration', label: 'PR 门禁 CI 耗时', category: 'ci_gate', unit: 'hours', trend: true, compare: true, historical_backfillable: false, formula: 'PR 门禁必需检查运行时长 P50/P90' },
  { id: 'ai_non_working_share', label: '非工作时段产出占比', category: 'ai_roi', unit: 'pct', trend: false, compare: true, historical_backfillable: true, formula: 'AI 检视、Bot PR 创建/合入、Issue 响应发生在非工作时段的占比' },
  { id: 'ai_task_cost', label: '单类任务执行耗时与模型成本', category: 'ai_roi', unit: 'currency', trend: false, compare: true, historical_backfillable: true, formula: '按 Issue 检视 / PR 检视 / 自主开发 PR 统计任务数、执行耗时、端到端耗时、Prompt Cache 命中率与单件成本（按币种分列，不跨币种求和，CSV 与时段对比单值留空，明细见 JSON）' },
];
