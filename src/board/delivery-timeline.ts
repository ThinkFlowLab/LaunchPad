import type { GateChecksSummary } from './projection-reads.js';
import type { PrMergeQueueStateRow } from './merge-queue-state.js';
import type { DeliveryDeclaration } from '../review/delivery-state.js';
import type { Json } from '../core/security.js';
import { isBotUser } from '../pr-metrics/definitions.js';
import { failureCause } from '../agent/failures.js';

/**
 * Single authoritative backend state derivation for the unified delivery mainline
 * (`Issue → PR → 门禁 → 检视 → 合入`, #608).
 *
 * Pure module: zero database or network calls. Every UI entrypoint (unified delivery progress list,
 * dedicated mainline detail page, legacy `/api/board/issues*` & `/api/board/prs*`, and Step 3 workbench/inbox/cards)
 * consumes the exact same `DeliveryMainline` projection derived here.
 */

export type DeliveryBucket = 'needs_human' | 'bot_working' | 'waiting_ci_or_queue' | 'done';
export type DeliveryStageKey = 'issue' | 'pr' | 'gate' | 'review' | 'merge';
export type DeliveryStageState = 'done' | 'active' | 'blocked' | 'waiting' | 'failed' | 'skipped' | 'not_started' | 'unknown';
export type DeliveryWaitingActor = 'human' | 'bot' | 'ci' | 'github' | 'none';
export type DeliveryPrOrigin = 'bot' | 'human' | 'mixed' | 'none';

export interface DeliveryStage {
  key: DeliveryStageKey;
  title: string;
  state: DeliveryStageState;
  label: string;
  detail: string | null;
  stale: boolean;
  updated_at: string | null;
}

export interface DeliveryPrimaryAction {
  label: string;
  href: string;
  kind: 'github' | 'console' | 'task' | 'settings';
}

export interface DeliveryHeadline {
  now: string;
  blocked_on: string | null;
  waiting_on: {
    actor: DeliveryWaitingActor;
    label: string;
    since: string | null;
  };
  primary_action: DeliveryPrimaryAction;
}

export interface DeliveryReviewAiSummary {
  state: DeliveryStageState;
  label: string;
  detail: string | null;
  stale: boolean;
  stale_reason: string | null;
  conclusion: string | null;
  recommendation: string | null;
  human_action: string | null;
  head_sha: string | null;
  current_head_sha: string | null;
  findings_count: number;
  actionable_findings_count: number;
  task_id: string | null;
  updated_at: string | null;
}

export interface DeliveryReviewHumanSummary {
  state: DeliveryStageState;
  label: string;
  detail: string | null;
  approval_policy_mode: 'enforced' | 'shadow' | 'none';
  policy_enforced: boolean;
  evaluation_outcome: 'satisfied' | 'pending' | 'evaluation_failed' | null;
  required_approvals: number | null;
  qualifying_approvals: number | null;
  missing_approvals: number | null;
  formal_non_author_approved: boolean;
  human_approvals_count: number;
  changes_requested: boolean;
  sync_known: boolean;
  updated_at: string | null;
}

export interface ApprovalEvaluationSnapshot {
  mode: 'shadow' | 'enforced' | null;
  outcome: 'satisfied' | 'pending' | 'evaluation_failed';
  required_approvals: number;
  qualifying_approvals: number;
  missing_approvals: number;
  evaluated_at: string;
}

export interface HumanReviewSnapshot {
  formal_non_author_approved: boolean;
  human_approvals_count: number;
  changes_requested: boolean;
  changes_requested_at?: string | null;
  approved_at?: string | null;
  sync_known: boolean;
  updated_at: string | null;
}

/** The task a mainline's state comes from: the working or stopped one, otherwise the newest. */
export interface DeliveryTaskRef {
  id: string;
  status: string;
  /** This stopped task is why the thing waits for a person. */
  blocking: boolean;
}

export interface DeliveryPrMainline {
  number: number;
  title: string | null;
  url: string | null;
  detail_url: string;
  github_state: 'open' | 'closed';
  merged: boolean;
  merged_at: string | null;
  closed_at: string | null;
  draft: boolean;
  is_bot_pr: boolean;
  is_external_bot: boolean;
  author_login: string | null;
  linked_by: 'closing_keyword' | 'bot_source_issue' | null;
  shared_with_issues: number[];
  base_branch: string;
  head_sha: string | null;
  diff_files_count: number | null;
  workflows_touched: boolean;
  is_high_risk: boolean;
  high_risk_stale: boolean;
  high_risk_sla_hours: number | null;
  high_risk_reasons: string[];
  age_hours: number | null;
  mergeable_state: string;
  has_conflict: boolean;
  reverted_by_pr_number: number | null;
  legacy_status: string;
  bucket: DeliveryBucket;
  stages: DeliveryStage[];
  headline: DeliveryHeadline;
  gate: GateChecksSummary;
  review: {
    ai: DeliveryReviewAiSummary;
    human: DeliveryReviewHumanSummary;
  };
  merge_queue: PrMergeQueueStateRow | null;
  active_task_id: string | null;
  task: DeliveryTaskRef | null;
  last_activity: string;
}

export interface DeliveryMainline {
  object_type: 'issue' | 'pr';
  repository_id: string;
  full_name: string;
  number: number;
  title: string | null;
  url: string | null;
  detail_url: string;
  bucket: DeliveryBucket;
  stages: DeliveryStage[];
  headline: DeliveryHeadline;
  count_key: string;
  waiting_since: string | null;
  last_activity: string;
  pull_requests: DeliveryPrMainline[];
  linked_issues: Array<{ number: number; title: string | null; url: string | null; linked_by: 'closing_keyword' | 'bot_source_issue' }>;
  delivery: {
    status: 'complete' | 'partial';
    declared: boolean;
    remaining_items: string[];
    blocked_by: string[];
    closing_keyword: boolean | null;
  } | null;
  is_bot_pr: boolean;
  is_external_bot: boolean;
  pr_origin: DeliveryPrOrigin;
  governing_pr_number: number | null;
  is_high_risk: boolean;
  high_risk_stale: boolean;
  has_conflict: boolean;
  workflows_touched: boolean;
  merged: boolean;
  merged_at: string | null;
  closed_at: string | null;
  github_state: string;
  task: DeliveryTaskRef | null;
  /** Further Issues the same PR delivers; the list shows them on this row instead of repeating the PR. */
  shared_issues: Array<{ number: number; title: string | null; url: string | null; detail_url: string }>;
}

export interface PrMainlineInput {
  repositoryId: string;
  fullName: string;
  prRow: Record<string, any>;
  gate: GateChecksSummary;
  mergeQueue: PrMergeQueueStateRow | null;
  activePolicyMode: 'enforced' | 'shadow' | 'none';
  approvalEvaluation: ApprovalEvaluationSnapshot | null;
  humanReview: HumanReviewSnapshot;
  linkedIssues?: Array<{ number: number; title: string | null; url: string | null; linked_by: 'closing_keyword' | 'bot_source_issue' }>;
  linkedBy?: 'closing_keyword' | 'bot_source_issue' | null;
  sharedWithIssues?: number[];
  baseBranch?: string | null;
}

export interface CompletingReviewOverride {
  taskId: string;
  reviewedSha?: string | null;
  conclusion?: string | null;
  recommendation?: string | null;
  humanAction?: string | null;
  findingsCount: number;
  actionableFindingsCount: number;
}

/** Canonical Chinese captions for blocked/paused task states, shared by Issue and PR board derivations. */
export const BLOCKED_STATUS_LABELS: Record<string, string> = {
  needs_help: '等待人工介入',
  needs_replan: '需要人工重新规划',
  paused: '任务已暂停',
  failed: '任务执行失败',
  waiting_configuration: '缺少项目配置',
  waiting_environment: '等待项目电脑就绪',
  waiting_permission: '等待权限确认',
  waiting_publication: '等待发布确认',
  retry_wait: '等待重试',
};


export function blockedStatusCaption(status: string): string {
  return BLOCKED_STATUS_LABELS[status] || '';
}

export interface IssueMainlineInput {
  repositoryId: string;
  fullName: string;
  issueRow: Record<string, any>;
  linkedPrs: DeliveryPrMainline[];
  deliveryDeclaration?: DeliveryDeclaration | null;
  closingKeywordOk?: boolean | null;
}

export const DELIVERY_BUCKET_PRIORITY: Record<DeliveryBucket, number> = {
  needs_human: 0,
  bot_working: 1,
  waiting_ci_or_queue: 2,
  done: 3,
};

const ACTIVE_TASK_STATUSES = new Set([
  'queued', 'running', 'preparing', 'implementing', 'validating', 'publishing',
  'retry_wait', 'waiting_pr_head', 'result_ready', 'waiting_coordination', 'waiting_event',
]);
const BLOCKED_TASK_STATUSES = new Set([
  'failed', 'paused', 'waiting_configuration', 'waiting_environment', 'waiting_permission',
  'waiting_publication', 'needs_replan', 'needs_help',
]);
/** Someone paused or cancelled this task: it waits for a decision, and nothing about it is broken. */
export const stoppedByPerson = (task: Json | null): boolean => !!task?.error_code && failureCause(String(task.error_code), String(task.status)) === 'person';
/** What a stopped task waits for: a question it asked, a decision to go on, or somebody who looks at why it stopped. */
const stoppedLabel = (task: Json | null): string => stoppedByPerson(task) ? '等你决定是否继续'
  : ['needs_help', 'needs_replan'].includes(String(task?.status)) ? '等你决定' : '等你处理任务故障';
const DONE_TASK_STATUSES = new Set(['succeeded', 'completed', 'pr_opened', 'reviewed']);
const AUTO_STOP_ERROR_CODES = new Set([
  'object_closed_or_draft', 'obsolete_closed', 'obsolete_superseded', 'obsolete_expired',
  'user_cancel', 'manager_cancel', 'bot_pr_closed',
]);

function isMergeQueueEntryStale(mq: PrMergeQueueStateRow | null | undefined, currentHeadSha: string | null | undefined): boolean {
  if (!mq || !currentHeadSha || !mq.locked_head_sha) return false;
  if (mq.state !== 'removed' && mq.state !== 'cancelled') return false;
  return mq.locked_head_sha.toLowerCase() !== currentHeadSha.toLowerCase();
}

function taskRef(dev: Record<string, any> | null, rev: Record<string, any> | null, chosen: Record<string, any> | null, blocking: boolean): DeliveryTaskRef | null {
  const row = chosen ?? (dev && rev ? (String(rev.updated_at || '') > String(dev.updated_at || '') ? rev : dev) : dev ?? rev);
  return row?.task_id ? { id: String(row.task_id), status: String(row.status || ''), blocking } : null;
}

function clip(value: unknown, limit = 180): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function shortSha(sha: string | null | undefined): string {
  return sha ? String(sha).slice(0, 7) : '';
}

function formatQueueReason(reason: string | null | undefined): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (up.includes('CONFLICT') || up === 'DIRTY') return '存在合并冲突';
  if (up.includes('CHECK') || up.includes('CI_FAILURE') || up.includes('STATUS')) return '队列必需检查未通过';
  if (up.includes('TIMEOUT') || up.includes('TIMED_OUT')) return '队列验证超时';
  if (up === 'INVALID_MERGE_COMMIT') return '变基结果与三方合并存在差异';
  if (up === 'HEAD_UPDATED') return 'PR 推送了新提交，需重新入队';
  if (up === 'MANUAL') return '人工移出队列';
  return clip(raw, 120);
}

function queueSourceLabel(source: 'github_native' | 'launchpad'): string {
  return source === 'launchpad' ? '平台合并队列' : 'GitHub 合并队列';
}

function deriveGateStage(gate: GateChecksSummary, merged: boolean, closed: boolean, isDraft = false): DeliveryStage {
  const latestUpdate = [...gate.required.items, ...gate.other.items]
    .map(i => i.updated_at)
    .filter((v): v is string => !!v)
    .sort()
    .at(-1) || null;

  if (merged) {
    const detail = gate.configured
      ? `必需检查 ${gate.required.passed}/${gate.required.total} 通过${gate.required.skipped ? `（${gate.required.skipped} 跳过）` : ''}`
      : gate.all_non_skipped_total > 0
        ? `共 ${gate.all_passed}/${gate.all_non_skipped_total} 项非跳过检查通过${gate.all_skipped ? `（${gate.all_skipped} 跳过）` : ''}`
        : null;
    return { key: 'gate', title: '门禁', state: 'done', label: '已合入', detail, stale: false, updated_at: latestUpdate };
  }
  if (closed) {
    return { key: 'gate', title: '门禁', state: 'skipped', label: '已关闭', detail: null, stale: false, updated_at: latestUpdate };
  }
  if (isDraft && gate.all_failed === 0 && gate.all_running === 0 && gate.all_passed === 0 && gate.all_skipped === 0) {
    return {
      key: 'gate',
      title: '门禁',
      state: 'not_started',
      label: '草稿待触发',
      detail: '草稿 PR 尚未触发检查，推送或转为 Ready 后运行',
      stale: false,
      updated_at: null,
    };
  }

  if (gate.configured) {
    const r = gate.required;
    const skippedSuffix = r.skipped > 0 ? ` · ${r.skipped} 跳过` : '';
    const failedList = r.items.filter(i => i.outcome === 'failed').map(i => i.name).slice(0, 3).join('、');
    if (r.failed > 0) {
      return {
        key: 'gate',
        title: '门禁',
        state: 'failed',
        label: `必需检查 ${r.failed} 项失败`,
        detail: failedList ? `失败：${failedList}${r.failed > 3 ? ' 等' : ''}（${r.passed}/${r.total} 通过${skippedSuffix}）` : `${r.passed}/${r.total} 必需检查通过${skippedSuffix}`,
        stale: false,
        updated_at: latestUpdate,
      };
    }
    if (r.running > 0) {
      return {
        key: 'gate',
        title: '门禁',
        state: 'active',
        label: `必需检查运行中（${r.passed}/${r.total}）`,
        detail: `运行中 ${r.running} 项${r.missing ? ` · 待上报 ${r.missing} 项` : ''}${skippedSuffix}`,
        stale: false,
        updated_at: latestUpdate,
      };
    }
    if (r.missing > 0) {
      const missingList = r.items.filter(i => i.outcome === 'missing').map(i => i.name).slice(0, 3).join('、');
      return {
        key: 'gate',
        title: '门禁',
        state: 'waiting',
        label: `等待必需检查（缺 ${r.missing} 项）`,
        detail: missingList ? `未上报：${missingList}${r.missing > 3 ? ' 等' : ''}` : `已通过 ${r.passed}/${r.total}${skippedSuffix}`,
        stale: false,
        updated_at: latestUpdate,
      };
    }
    // Every required check is completed and passed/skipped (with skipped separated from passed).
    return {
      key: 'gate',
      title: '门禁',
      state: 'done',
      label: r.skipped > 0 ? `必需检查已完结（${r.passed} 通过 · ${r.skipped} 跳过）` : `必需检查通过（${r.passed}/${r.total}）`,
      detail: gate.other.failed > 0
        ? `另 ${gate.other.failed} 项非必需检查失败（不阻断必需门禁）`
        : gate.other.total > 0
          ? `其他检查：${gate.other.passed} 通过${gate.other.running ? ` · ${gate.other.running} 运行中` : ''}${gate.other.skipped ? ` · ${gate.other.skipped} 跳过` : ''}`
          : null,
      stale: false,
      updated_at: latestUpdate,
    };
  }

  // Unconfigured required checks (e.g. Free private repo before manual config): NEVER fabricate "required checks passed".
  if (gate.all_failed > 0) {
    const failedPreview = gate.failed_names.slice(0, 3).join('、');
    return {
      key: 'gate',
      title: '门禁',
      state: 'failed',
      label: `${gate.all_failed} 项检查失败`,
      detail: `未配置必需检查 · 失败：${failedPreview || `${gate.all_failed} 项`}${gate.all_skipped ? `（另 ${gate.all_skipped} 跳过）` : ''}`,
      stale: false,
      updated_at: latestUpdate,
    };
  }
  if (gate.all_running > 0) {
    return {
      key: 'gate',
      title: '门禁',
      state: 'active',
      label: `检查运行中（${gate.all_running} 项）`,
      detail: `未配置必需检查 · 已通过 ${gate.all_passed}${gate.all_skipped ? ` · ${gate.all_skipped} 跳过` : ''}`,
      stale: false,
      updated_at: latestUpdate,
    };
  }
  if (gate.all_non_skipped_total > 0 || gate.all_skipped > 0) {
    return {
      key: 'gate',
      title: '门禁',
      state: 'unknown',
      label: '未配置必需检查',
      detail: `当前全部检查：${gate.all_passed} 通过${gate.all_skipped ? ` · ${gate.all_skipped} 跳过` : ''}（请在项目设置指定必需检查）`,
      stale: false,
      updated_at: latestUpdate,
    };
  }
  return {
    key: 'gate',
    title: '门禁',
    state: 'unknown',
    label: '未配置必需检查',
    detail: '当前提交尚无检查记录',
    stale: false,
    updated_at: null,
  };
}

function derivePrReviewDetails(input: PrMainlineInput, merged: boolean, closed: boolean): {
  stage: DeliveryStage;
  ai: DeliveryReviewAiSummary;
  human: DeliveryReviewHumanSummary;
} {
  const pr = input.prRow;
  const dev = pr.development || null;
  const devStatus = dev ? String(dev.status || '') : '';
  const rev = pr.review || null;
  const revStatus = rev ? String(rev.status || '') : '';
  const devTime = dev ? String(dev.updated_at || '') : '';
  const revTime = rev ? String(rev.updated_at || '') : '';
  const devActive = Boolean(dev && ACTIVE_TASK_STATUSES.has(devStatus));
  const devDoneNewerThanReview = Boolean(dev && DONE_TASK_STATUSES.has(devStatus) && (!rev || devTime > revTime));
  const revStale = Boolean(rev?.stale);
  const revStaleReason = rev?.stale_reason ? String(rev.stale_reason) : null;
  const revSha = rev?.head_sha ? String(rev.head_sha) : null;
  const curSha = pr.head_sha ? String(pr.head_sha) : null;
  const commitMismatch = Boolean(revSha && curSha && revSha.toLowerCase() !== curSha.toLowerCase());
  const isDraft = pr.draft === true;

  // 1. AI review column
  let aiState: DeliveryStageState = 'waiting';
  let aiLabel = isDraft ? '草稿默认不自动检视' : '等待 AI 检视';
  let aiDetail: string | null = null;
  if (rev) {
    if (ACTIVE_TASK_STATUSES.has(revStatus)) {
      aiState = 'active';
      aiLabel = 'AI 检视中';
      aiDetail = '正在分析代码改动与验证证据';
    } else if (BLOCKED_TASK_STATUSES.has(revStatus)) {
      if (devDoneNewerThanReview || devActive) {
        aiState = 'waiting';
        aiLabel = '等待重新检视';
        aiDetail = '已有新修订，等待对最新提交重新检视';
      } else {
        aiState = 'blocked';
        aiLabel = 'AI 检视受阻';
        aiDetail = pr.reason ? clip(pr.reason, 160) : '检视任务未完成，请查看任务详情';
      }
    } else if (DONE_TASK_STATUSES.has(revStatus)) {
      const needsHuman = ['needs_information', 'human_decision_required'].includes(String(rev.conclusion || ''))
        || (Boolean(rev.human_action) && !['ready_for_development', 'no_code_change'].includes(String(rev.conclusion || '')));
      if (merged) {
        aiState = 'done';
        aiLabel = commitMismatch ? '旧版本结论' : '合入前结论';
        aiDetail = rev.recommendation ? clip(rev.recommendation, 160) : (revSha ? `对应提交 ${shortSha(revSha)}` : null);
      } else if (closed) {
        aiState = 'skipped';
        aiLabel = commitMismatch ? '旧版本结论' : '关闭前结论';
        aiDetail = rev.recommendation ? clip(rev.recommendation, 160) : null;
      } else if (revStale) {
        aiState = 'waiting';
        aiLabel = '旧版本结论 · 待重检';
        aiDetail = revSha
          ? `对应旧提交 ${shortSha(revSha)}${curSha ? `（当前 ${shortSha(curSha)}）` : ''}`
          : '后续已有新修改，等待重新检视';
      } else if (needsHuman) {
        aiState = 'blocked';
        aiLabel = 'AI 指出需人工决定';
        aiDetail = clip(rev.human_action || rev.recommendation || '请查看检视意见并确认方向', 160);
      } else {
        aiState = 'done';
        const actionable = Number(rev.actionable_findings_count ?? 0);
        aiLabel = actionable > 0 ? `AI 已检视（${actionable} 条建议）` : 'AI 检视已通过';
        aiDetail = rev.recommendation ? clip(rev.recommendation, 160) : null;
      }
    }
  } else if (merged) {
    aiState = 'done';
    aiLabel = '已合入（无 AI 检视记录）';
  } else if (closed) {
    aiState = 'skipped';
    aiLabel = '已关闭';
  }

  const ai: DeliveryReviewAiSummary = {
    state: aiState,
    label: aiLabel,
    detail: aiDetail,
    stale: revStale,
    stale_reason: revStaleReason,
    conclusion: rev?.conclusion ? String(rev.conclusion) : null,
    recommendation: rev?.recommendation ? clip(rev.recommendation, 220) : null,
    human_action: rev?.human_action ? clip(rev.human_action, 220) : null,
    head_sha: revSha,
    current_head_sha: curSha,
    findings_count: Number(rev?.findings_count ?? 0),
    actionable_findings_count: Number(rev?.actionable_findings_count ?? 0),
    task_id: rev?.task_id ? String(rev.task_id) : null,
    updated_at: rev?.updated_at ? String(rev.updated_at) : null,
  };

  // 2. Human approval column (strictly separates human approvals from bot approvals, and respects shadow vs enforced policy!)
  const policyMode = input.activePolicyMode;
  const policyEnforced = policyMode === 'enforced';
  const ev = input.approvalEvaluation;
  const hr = input.humanReview;
  const humanCount = Math.max(0, Number(hr.human_approvals_count ?? 0));
  let humanState: DeliveryStageState = 'unknown';
  let humanLabel = '未知 / 未同步';
  let humanDetail: string | null = null;

  if (merged) {
    humanState = 'done';
    humanLabel = humanCount > 0
      ? `已批准并合入（${humanCount} 人）`
      : '已合入';
    humanDetail = null;
  } else if (closed) {
    humanState = 'skipped';
    humanLabel = 'PR 已关闭';
  } else if (hr.changes_requested) {
    humanState = 'blocked';
    humanLabel = '维护者要求修改';
    humanDetail = '存在未解决的 Changes Requested 评审意见';
  } else if (policyEnforced) {
    if (ev) {
      if (ev.outcome === 'satisfied') {
        humanState = 'done';
        humanLabel = ev.required_approvals > 0
          ? `审批门禁通过（${ev.qualifying_approvals}/${ev.required_approvals}）`
          : '审批门禁通过';
        humanDetail = humanCount > 0 ? `GitHub 已有 ${humanCount} 位非作者人工批准` : null;
      } else if (ev.outcome === 'evaluation_failed') {
        humanState = 'blocked';
        humanLabel = '审批门禁评估失败';
        humanDetail = '审批策略已启用强制模式，当前评估失败阻断合入';
      } else {
        humanState = 'waiting';
        humanLabel = ev.missing_approvals > 0
          ? `待人工批准（缺 ${ev.missing_approvals} 人）`
          : '待人工批准';
        humanDetail = `已获 ${ev.qualifying_approvals}/${ev.required_approvals} 位有效人工批准`;
      }
    } else {
      humanState = 'waiting';
      humanLabel = '等待审批门禁评估';
      humanDetail = '已启用强制审批策略，等待当前提交的审批评估完成';
    }
  } else {
    // Shadow mode or no saved approval policy: NEVER treat approval_gate_evaluations as a hard blocker,
    // and NEVER display bot-only `formal_non_author_approved` as a human approval!
    const shadowNote = policyMode === 'shadow' && ev
      ? `审批策略影子模式仅供参考（参考需 ${ev.required_approvals} 人，当前 ${ev.qualifying_approvals} 人）`
      : policyMode === 'shadow'
        ? '审批策略为影子模式（仅供参考，不阻断合入）'
        : null;
    if (humanCount > 0) {
      humanState = 'done';
      humanLabel = `已获人工批准（${humanCount} 人）`;
      humanDetail = shadowNote;
    } else if (!hr.sync_known) {
      humanState = 'unknown';
      humanLabel = '未知 / 未同步';
      humanDetail = shadowNote || '尚未同步该 PR 的 GitHub Review 批准状态';
    } else {
      humanState = 'waiting';
      humanLabel = '待人工检视与批准';
      const noHumanReason = hr.formal_non_author_approved
        ? '当前仅有机器人批准，尚无人工批准'
        : '尚未收到非作者人工批准';
      humanDetail = [shadowNote, noHumanReason].filter(Boolean).join(' · ');
    }
  }

  const human: DeliveryReviewHumanSummary = {
    state: humanState,
    label: humanLabel,
    detail: humanDetail,
    approval_policy_mode: policyMode,
    policy_enforced: policyEnforced,
    evaluation_outcome: ev?.outcome ?? null,
    required_approvals: ev ? ev.required_approvals : null,
    qualifying_approvals: ev ? ev.qualifying_approvals : null,
    missing_approvals: ev ? ev.missing_approvals : null,
    formal_non_author_approved: hr.formal_non_author_approved,
    human_approvals_count: humanCount,
    changes_requested: hr.changes_requested,
    sync_known: hr.sync_known,
    updated_at: hr.updated_at || ev?.evaluated_at || null,
  };

  // 3. Combined Review stage on the 5-stage track
  const reviewUpdated = [ai.updated_at, human.updated_at].filter((v): v is string => !!v).sort().at(-1) || null;
  let stage: DeliveryStage;
  if (merged) {
    stage = {
      key: 'review',
      title: '检视',
      state: 'done',
      label: '已合入',
      detail: ai.label,
      stale: commitMismatch,
      updated_at: reviewUpdated,
    };
  } else if (closed) {
    stage = {
      key: 'review',
      title: '检视',
      state: 'skipped',
      label: '已关闭',
      detail: ai.label,
      stale: commitMismatch,
      updated_at: reviewUpdated,
    };
  } else if (ai.state === 'active') {
    stage = { key: 'review', title: '检视', state: 'active', label: 'AI 检视中', detail: ai.detail, stale: false, updated_at: reviewUpdated };
  } else if (human.state === 'blocked') {
    stage = { key: 'review', title: '检视', state: 'blocked', label: human.label, detail: human.detail, stale: false, updated_at: reviewUpdated };
  } else if (ai.state === 'blocked') {
    stage = { key: 'review', title: '检视', state: 'blocked', label: ai.label, detail: ai.detail, stale: false, updated_at: reviewUpdated };
  } else if (human.state === 'done') {
    stage = {
      key: 'review',
      title: '检视',
      state: 'done',
      label: human.label,
      detail: ai.state === 'done' ? ai.label : ai.stale ? 'AI 检视为旧提交结论' : ai.detail,
      stale: ai.stale,
      updated_at: reviewUpdated,
    };
  } else if (isDraft) {
    stage = { key: 'review', title: '检视', state: 'not_started', label: '草稿待转正', detail: '草稿 PR 默认不自动触发检视', stale: ai.stale, updated_at: reviewUpdated };
  } else if (policyEnforced && human.state === 'waiting') {
    stage = { key: 'review', title: '检视', state: 'waiting', label: human.label, detail: human.detail, stale: ai.stale, updated_at: reviewUpdated };
  } else if (ai.state === 'done' || pr.status === 'ready_for_human_review' || pr.status === 'reviewed') {
    stage = {
      key: 'review',
      title: '检视',
      state: 'waiting',
      label: human.state === 'unknown' ? '待人工检视（批准未同步）' : '待人工检视与批准',
      detail: [ai.label, human.detail].filter(Boolean).join(' · ') || null,
      stale: ai.stale,
      updated_at: reviewUpdated,
    };
  } else if (ai.stale) {
    stage = { key: 'review', title: '检视', state: 'waiting', label: '等待重新检视', detail: ai.detail, stale: true, updated_at: reviewUpdated };
  } else {
    stage = { key: 'review', title: '检视', state: 'waiting', label: ai.label, detail: human.detail, stale: false, updated_at: reviewUpdated };
  }

  return { stage, ai, human };
}

function deriveMergeStage(
  pr: Record<string, any>,
  mq: PrMergeQueueStateRow | null,
  queueEntryStale: boolean,
  gateStage: DeliveryStage,
  reviewStage: DeliveryStage,
  hasConflict: boolean,
  workflowsTouched: boolean,
): DeliveryStage {
  const merged = pr.status === 'merged' || pr.merged === true;
  const closed = pr.status === 'closed_unmerged' || (!merged && pr.github_state === 'closed');
  if (merged) {
    return {
      key: 'merge',
      title: '合入',
      state: 'done',
      label: '已合入',
      detail: '已合入目标分支',
      stale: false,
      updated_at: pr.merged_at ? String(pr.merged_at) : String(pr.last_activity || ''),
    };
  }
  if (closed) {
    return {
      key: 'merge',
      title: '合入',
      state: 'skipped',
      label: '已关闭，未合入',
      detail: 'PR 已关闭未合入',
      stale: false,
      updated_at: pr.closed_at ? String(pr.closed_at) : String(pr.last_activity || ''),
    };
  }

  if (mq && !queueEntryStale) {
    const src = queueSourceLabel(mq.source);
    if (mq.state === 'queued') {
      const posText = mq.position ? `第 ${mq.position} 位` : '中';
      return {
        key: 'merge',
        title: '合入',
        state: 'waiting',
        label: `排队${posText}`,
        detail: `${src}排队${posText}${mq.base_branch ? ` → ${mq.base_branch}` : ''}`,
        stale: false,
        updated_at: mq.updated_at || null,
      };
    }
    if (mq.state === 'preparing' || mq.state === 'verifying' || mq.state === 'merging') {
      const phaseLabel = mq.state === 'merging' ? '合入执行中' : mq.state === 'preparing' ? '队列准备中' : '队列验证中';
      return {
        key: 'merge',
        title: '合入',
        state: 'active',
        label: phaseLabel,
        detail: `${src}：${phaseLabel}${mq.base_branch ? ` → ${mq.base_branch}` : ''}`,
        stale: false,
        updated_at: mq.updated_at || null,
      };
    }
    if (mq.state === 'removed') {
      const rText = formatQueueReason(mq.reason);
      return {
        key: 'merge',
        title: '合入',
        state: 'blocked',
        label: '已移出合并队列',
        detail: rText ? `${src}移出：${rText}` : `${src}移出，请处理后重新入队`,
        stale: false,
        updated_at: mq.updated_at || null,
      };
    }
    if (mq.state === 'paused') {
      const rText = formatQueueReason(mq.reason);
      return {
        key: 'merge',
        title: '合入',
        state: 'blocked',
        label: '合并队列已暂停',
        detail: rText ? `${src}暂停：${rText}` : `${src}已暂停，需人工恢复`,
        stale: false,
        updated_at: mq.updated_at || null,
      };
    }
  }

  const staleQueueNote = queueEntryStale && mq?.locked_head_sha
    ? `上个提交（${shortSha(mq.locked_head_sha)}）曾移出队列，当前提交将重新计算`
    : null;

  if (workflowsTouched) {
    return {
      key: 'merge',
      title: '合入',
      state: 'waiting',
      label: '含工作流改动 · 须人工合入',
      detail: '修改了 .github/workflows/，平台不会自动合入，请维护者在 GitHub 合入',
      stale: false,
      updated_at: pr.last_activity ? String(pr.last_activity) : null,
    };
  }
  if (hasConflict) {
    return {
      key: 'merge',
      title: '合入',
      state: 'blocked',
      label: '存在合并冲突',
      detail: '需先解决分支冲突后才能合入',
      stale: false,
      updated_at: pr.last_activity ? String(pr.last_activity) : null,
    };
  }
  if (pr.draft === true) {
    return {
      key: 'merge',
      title: '合入',
      state: 'not_started',
      label: '草稿待转正',
      detail: staleQueueNote || '转为 Ready for review 并通过门禁检视后合入',
      stale: false,
      updated_at: null,
    };
  }
  if (gateStage.state === 'failed' || gateStage.state === 'active' || reviewStage.state === 'blocked' || reviewStage.state === 'active') {
    return {
      key: 'merge',
      title: '合入',
      state: 'not_started',
      label: '待前置完成',
      detail: staleQueueNote,
      stale: false,
      updated_at: null,
    };
  }
  if (gateStage.state === 'waiting' || reviewStage.state === 'waiting') {
    return {
      key: 'merge',
      title: '合入',
      state: 'not_started',
      label: '待门禁检视',
      detail: staleQueueNote,
      stale: false,
      updated_at: null,
    };
  }
  return {
    key: 'merge',
    title: '合入',
    state: 'waiting',
    label: '待合入',
    detail: staleQueueNote,
    stale: false,
    updated_at: null,
  };
}

/** Derives the unified 5-stage mainline, 3-question headline, and 4-bucket classification for a single PR. */
export function derivePrMainline(input: PrMainlineInput): DeliveryPrMainline {
  const pr = input.prRow;
  const num = Number(pr.number);
  const repoId = input.repositoryId;
  const detailUrl = `#/projects/${repoId}/delivery/pr/${num}`;
  const prUrl = pr.url ? String(pr.url) : null;
  const merged = pr.status === 'merged' || pr.merged === true;
  const closed = pr.status === 'closed_unmerged' || (!merged && pr.github_state === 'closed');
  const isDraft = pr.draft === true;
  const isBotPr = pr.is_bot_pr === true;
  const authorLogin = typeof pr.author_login === 'string' && pr.author_login.trim() ? pr.author_login.trim() : null;
  const isExternalBot = !isBotPr && (pr.metric_is_bot_pr === true || (authorLogin !== null && isBotUser({ login: authorLogin })));
  const hasConflict = pr.has_conflict === true || (!merged && !closed && !isDraft && String(pr.mergeable_state || '') === 'dirty');
  const workflowsTouched = pr.workflows_touched === true;
  const linkedIssues = input.linkedIssues ?? [];

  const dev = pr.development || null;
  const rev = pr.review || null;
  const devStatus = dev ? String(dev.status || '') : '';
  const revStatus = rev ? String(rev.status || '') : '';
  const devTime = dev ? String(dev.updated_at || '') : '';
  const revTime = rev ? String(rev.updated_at || '') : '';
  const reviewNewerThanDev = Boolean(rev && (!dev || revTime > devTime));
  const devDoneNewerThanReview = Boolean(dev && DONE_TASK_STATUSES.has(devStatus) && (!rev || devTime > revTime));
  const devErrorCode = dev?.error_code ? String(dev.error_code) : '';
  const devActive = Boolean(dev && ACTIVE_TASK_STATUSES.has(devStatus));
  const revActive = Boolean(rev && ACTIVE_TASK_STATUSES.has(revStatus));
  // Match `derivePrRow` freshness rules: a superseded failure is never reported as the current blocker.
  const devBlocked = Boolean(
    dev
    && !reviewNewerThanDev
    && (BLOCKED_TASK_STATUSES.has(devStatus) || (devStatus === 'cancelled' && !AUTO_STOP_ERROR_CODES.has(devErrorCode))),
  );
  const revBlocked = Boolean(rev && BLOCKED_TASK_STATUSES.has(revStatus) && !devDoneNewerThanReview && !devActive);
  const activeTaskId = devActive ? String(dev.task_id) : revActive ? String(rev.task_id) : devBlocked ? String(dev.task_id) : revBlocked ? String(rev.task_id) : null;
  const currentHeadSha = pr.head_sha ? String(pr.head_sha) : null;
  const queueEntryStale = isMergeQueueEntryStale(input.mergeQueue, currentHeadSha);

  // Stage 1: Issue
  const issueStage: DeliveryStage = linkedIssues.length > 0
    ? {
        key: 'issue',
        title: 'Issue',
        state: 'done',
        label: linkedIssues.length === 1 ? `关联 #${linkedIssues[0]!.number}` : `关联 ${linkedIssues.length} 个 Issue`,
        detail: linkedIssues.map(i => `#${i.number}${i.title ? ' ' + clip(i.title, 48) : ''}`).slice(0, 3).join('；'),
        stale: false,
        updated_at: null,
      }
    : {
        key: 'issue',
        title: 'Issue',
        state: 'skipped',
        label: '无关联 Issue',
        detail: '独立 PR（未通过关单关键词或 Bot 来源关联 Issue）',
        stale: false,
        updated_at: null,
      };

  // Stage 2: PR
  let prStage: DeliveryStage;
  if (merged) {
    prStage = { key: 'pr', title: 'PR', state: 'done', label: `PR #${num} 已合入`, detail: pr.diff_files_count != null ? `改动 ${pr.diff_files_count} 个文件` : null, stale: false, updated_at: pr.merged_at || pr.last_activity || null };
  } else if (closed) {
    prStage = { key: 'pr', title: 'PR', state: 'skipped', label: `PR #${num} 已关闭`, detail: '关闭未合入', stale: false, updated_at: pr.closed_at || pr.last_activity || null };
  } else if (devActive) {
    prStage = { key: 'pr', title: 'PR', state: 'active', label: '跟进修改中', detail: pr.reason ? clip(pr.reason, 160) : null, stale: false, updated_at: dev?.updated_at || pr.last_activity || null };
  } else if (devBlocked) {
    prStage = { key: 'pr', title: 'PR', ...(stoppedByPerson(dev) ? { state: 'waiting', label: '跟进修改已暂停' } : { state: 'blocked', label: '跟进修改受阻' }), detail: pr.reason ? clip(pr.reason, 160) : null, stale: false, updated_at: dev?.updated_at || pr.last_activity || null };
  } else if (hasConflict) {
    prStage = { key: 'pr', title: 'PR', state: 'blocked', label: '存在合并冲突', detail: '当前分支与目标分支冲突', stale: false, updated_at: pr.last_activity || null };
  } else if (isDraft) {
    prStage = { key: 'pr', title: 'PR', state: 'waiting', label: '草稿 PR', detail: '等待转为 Ready for review', stale: false, updated_at: pr.last_activity || null };
  } else {
    const bits: string[] = [];
    if (isBotPr) bits.push('Bot 交付');
    if (pr.diff_files_count != null) bits.push(`改 ${pr.diff_files_count} 文件`);
    if (workflowsTouched) bits.push('含 CI 工作流改动');
    prStage = { key: 'pr', title: 'PR', state: 'done', label: `PR #${num} 已提交`, detail: bits.join(' · ') || null, stale: false, updated_at: pr.delivered_at || pr.last_activity || null };
  }

  // Stage 3: Gate
  const gateStage = deriveGateStage(input.gate, merged, closed, isDraft);

  // Stage 4: Review (AI + Human)
  const reviewDerived = derivePrReviewDetails(input, merged, closed);
  const reviewStage = reviewDerived.stage;

  // Stage 5: Merge
  const mergeStage = deriveMergeStage(pr, input.mergeQueue, queueEntryStale, gateStage, reviewStage, hasConflict, workflowsTouched);

  const stages: DeliveryStage[] = [issueStage, prStage, gateStage, reviewStage, mergeStage];

  // Bucket + 3-question headline
  let bucket: DeliveryBucket;
  let nowText: string;
  let blockedOn: string | null = null;
  let waitingActor: DeliveryWaitingActor = 'none';
  let waitingLabel = '无需等待';
  let waitingSince: string | null = null;
  let primaryAction: DeliveryPrimaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };

  const activeInQueue = Boolean(!merged && !closed && input.mergeQueue && ['queued', 'preparing', 'verifying', 'merging'].includes(input.mergeQueue.state));
  const removedOrPausedQueue = Boolean(!merged && !closed && input.mergeQueue && !queueEntryStale && ['removed', 'paused'].includes(input.mergeQueue.state));

  if (merged) {
    bucket = 'done';
    nowText = isBotPr ? '已由 bot 交付并合入' : 'PR 已合入';
    waitingActor = 'none';
    waitingLabel = '已完成';
    primaryAction = prUrl ? { label: '在 GitHub 查看', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (closed) {
    bucket = 'done';
    nowText = 'PR 已关闭，未合入';
    waitingActor = 'none';
    waitingLabel = '已结束';
    primaryAction = prUrl ? { label: '在 GitHub 查看', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (devActive || revActive) {
    bucket = 'bot_working';
    nowText = devActive ? (pr.reason ? clip(pr.reason, 140) : 'bot 正在跟进修改 PR') : 'bot 正在检视 PR';
    waitingActor = 'bot';
    waitingLabel = devActive ? '正在修改' : '正在检视';
    waitingSince = (devActive ? dev?.updated_at : rev?.updated_at) || pr.last_activity || null;
    primaryAction = activeTaskId
      ? { label: '查看执行过程', href: `#/tasks/${activeTaskId}`, kind: 'task' }
      : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (devBlocked || revBlocked) {
    bucket = 'needs_human';
    const paused = stoppedByPerson(devBlocked ? dev : rev), work = devBlocked ? '跟进修改任务' : 'PR 检视任务';
    nowText = paused ? `${work}已由人工暂停` : `${work}受阻`;
    blockedOn = paused ? null : pr.reason ? clip(pr.reason, 160) : nowText;
    waitingActor = 'human';
    waitingLabel = stoppedLabel(devBlocked ? dev : rev);
    waitingSince = (devBlocked ? dev?.updated_at : rev?.updated_at) || pr.last_activity || null;
    primaryAction = activeTaskId
      ? { label: paused ? '打开已暂停的任务' : '打开受阻任务', href: `#/tasks/${activeTaskId}`, kind: 'task' }
      : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (removedOrPausedQueue) {
    bucket = 'needs_human';
    nowText = mergeStage.label;
    blockedOn = mergeStage.detail || mergeStage.label;
    waitingActor = 'human';
    waitingLabel = '等你处理合并队列卡点';
    waitingSince = input.mergeQueue?.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '前往 GitHub 处理', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (hasConflict) {
    bucket = 'needs_human';
    nowText = 'PR 存在合并冲突';
    blockedOn = '与目标分支存在合并冲突，暂无法合入';
    waitingActor = 'human';
    waitingLabel = '等你或作者解决冲突';
    waitingSince = pr.last_activity || null;
    primaryAction = prUrl ? { label: '前往 GitHub 解决冲突', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (gateStage.state === 'failed') {
    bucket = 'needs_human';
    nowText = gateStage.label;
    blockedOn = gateStage.detail || gateStage.label;
    waitingActor = 'human';
    waitingLabel = '等你查看失败检查或修复';
    waitingSince = gateStage.updated_at || pr.last_activity || null;
    const firstFailedUrl = [...input.gate.required.items, ...input.gate.other.items].find(i => i.outcome === 'failed' && i.details_url)?.details_url;
    primaryAction = firstFailedUrl
      ? { label: '查看失败检查', href: firstFailedUrl, kind: 'github' }
      : prUrl
        ? { label: '在 GitHub 查看检查', href: prUrl, kind: 'github' }
        : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (reviewDerived.human.state === 'blocked' || reviewDerived.ai.state === 'blocked') {
    bucket = 'needs_human';
    const isHumanBlock = reviewDerived.human.state === 'blocked';
    nowText = isHumanBlock ? reviewDerived.human.label : reviewDerived.ai.label;
    blockedOn = (isHumanBlock ? reviewDerived.human.detail : reviewDerived.ai.detail) || nowText;
    waitingActor = 'human';
    waitingLabel = isHumanBlock ? '等你修改并回应评审' : '等你决定';
    waitingSince = reviewStage.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '去 GitHub 处理', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (activeInQueue) {
    bucket = 'waiting_ci_or_queue';
    nowText = mergeStage.detail || mergeStage.label;
    waitingActor = 'github';
    waitingLabel = mergeStage.label;
    waitingSince = input.mergeQueue?.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '查看队列进展', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (gateStage.state === 'active' || (input.gate.configured && gateStage.state === 'waiting')) {
    bucket = 'waiting_ci_or_queue';
    nowText = gateStage.label;
    waitingActor = 'ci';
    waitingLabel = gateStage.state === 'active' ? '等 CI 运行完成' : '等必需检查上报';
    waitingSince = gateStage.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '查看检查状态', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (isDraft) {
    bucket = 'waiting_ci_or_queue';
    nowText = '草稿 PR，等待转为 Ready for review';
    waitingActor = 'human';
    waitingLabel = '草稿中（等作者转正）';
    waitingSince = pr.last_activity || null;
    primaryAction = prUrl ? { label: '在 GitHub 查看草稿', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (workflowsTouched) {
    bucket = 'needs_human';
    nowText = '含工作流改动，须维护者人工检视并合入';
    blockedOn = '修改了 .github/workflows/，须人工在 GitHub 合入';
    waitingActor = 'human';
    waitingLabel = '等你检视并人工合入';
    waitingSince = pr.delivered_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '去 GitHub 检视并合入', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (reviewDerived.human.policy_enforced && reviewDerived.human.evaluation_outcome === 'pending') {
    bucket = 'needs_human';
    nowText = reviewDerived.human.label;
    blockedOn = reviewDerived.human.detail || reviewDerived.human.label;
    waitingActor = 'human';
    waitingLabel = reviewDerived.human.label;
    waitingSince = reviewDerived.human.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '去 GitHub 审批', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (reviewDerived.human.policy_enforced && reviewDerived.human.evaluation_outcome === null) {
    bucket = 'waiting_ci_or_queue';
    nowText = '等待审批门禁评估当前提交';
    waitingActor = 'ci';
    waitingLabel = '等审批门禁评估';
    waitingSince = pr.last_activity || null;
    primaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (reviewDerived.human.state === 'done') {
    bucket = 'needs_human';
    nowText = '已获批准，待合入或入队';
    waitingActor = 'human';
    waitingLabel = '等你合入';
    waitingSince = reviewDerived.human.updated_at || pr.delivered_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '去 GitHub 合入', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (isBotPr || reviewDerived.ai.state === 'done' || reviewDerived.human.state === 'waiting') {
    bucket = 'needs_human';
    nowText = isBotPr
      ? 'Bot 已交付，待人工检视与合入'
      : reviewDerived.ai.state === 'done'
        ? 'AI 已检视，待人工复核与批准'
        : '待人工检视与批准';
    waitingActor = 'human';
    waitingLabel = '等你检视与批准';
    waitingSince = pr.delivered_at || rev?.updated_at || pr.last_activity || null;
    primaryAction = prUrl ? { label: '去 GitHub 检视', href: prUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else {
    bucket = 'waiting_ci_or_queue';
    nowText = pr.reason ? clip(pr.reason, 140) : '等待 AI 检视或后续事件';
    waitingActor = 'bot';
    waitingLabel = '等待触发检视';
    waitingSince = pr.last_activity || null;
    primaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
  }

  return {
    number: num,
    title: pr.title ? String(pr.title) : null,
    url: prUrl,
    detail_url: detailUrl,
    github_state: merged || closed ? 'closed' : 'open',
    merged,
    merged_at: pr.merged_at ? String(pr.merged_at) : null,
    closed_at: pr.closed_at ? String(pr.closed_at) : null,
    draft: isDraft,
    is_bot_pr: isBotPr,
    is_external_bot: isExternalBot,
    author_login: authorLogin,
    linked_by: input.linkedBy ?? null,
    shared_with_issues: input.sharedWithIssues ?? [],
    base_branch: input.baseBranch || input.gate.base_branch || 'main',
    head_sha: pr.head_sha ? String(pr.head_sha) : null,
    diff_files_count: pr.diff_files_count ?? null,
    workflows_touched: workflowsTouched,
    is_high_risk: pr.is_high_risk === true,
    high_risk_stale: pr.high_risk_stale === true,
    high_risk_sla_hours: pr.high_risk_sla_hours ?? null,
    high_risk_reasons: Array.isArray(pr.high_risk_reasons) ? pr.high_risk_reasons : [],
    age_hours: pr.age_hours ?? null,
    mergeable_state: String(pr.mergeable_state || 'unknown'),
    has_conflict: hasConflict,
    reverted_by_pr_number: pr.reverted_by_pr_number ?? null,
    legacy_status: String(pr.status || 'pending'),
    bucket,
    stages,
    headline: {
      now: nowText,
      blocked_on: blockedOn,
      waiting_on: {
        actor: waitingActor,
        label: waitingLabel,
        since: waitingSince,
      },
      primary_action: primaryAction,
    },
    gate: input.gate,
    review: { ai: reviewDerived.ai, human: reviewDerived.human },
    merge_queue: input.mergeQueue,
    active_task_id: activeTaskId,
    task: taskRef(dev, rev, devActive ? dev : revActive ? rev : devBlocked ? dev : revBlocked ? rev : null, !merged && !closed && !devActive && !revActive && (devBlocked || revBlocked)),
    last_activity: String(pr.last_activity || ''),
  };
}

export function pickGoverningPr(prs: readonly DeliveryPrMainline[]): DeliveryPrMainline | null {
  if (!prs.length) return null;
  const openPrs = prs.filter(p => !p.merged && p.github_state !== 'closed');
  const pool = openPrs.length ? openPrs : prs;
  return [...pool].sort((a, b) => {
    const pa = DELIVERY_BUCKET_PRIORITY[a.bucket];
    const pb = DELIVERY_BUCKET_PRIORITY[b.bucket];
    if (pa !== pb) return pa - pb;
    return String(b.last_activity || '').localeCompare(String(a.last_activity || '')) || b.number - a.number;
  })[0]!;
}

/**
 * Derives the unified 5-stage mainline for an Issue (aggregating all its linked PRs so one thing is one row).
 * Partial deliveries and Issues with open linked PRs are NEVER classified as `done`.
 */
export function deriveIssueMainline(input: IssueMainlineInput): DeliveryMainline {
  const issue = input.issueRow;
  const repoId = input.repositoryId;
  const fullName = input.fullName;
  const num = Number(issue.number);
  const detailUrl = `#/projects/${repoId}/delivery/issue/${num}`;
  const issueUrl = issue.url ? String(issue.url) : null;
  const issueClosed = String(issue.github_state || 'open') === 'closed';
  const legacyStatus = String(issue.status || 'pending');
  const dev = issue.development || null;
  const rev = issue.review || null;
  const devStatus = dev ? String(dev.status || '') : '';
  const revStatus = rev ? String(rev.status || '') : '';
  const devTime = dev ? String(dev.updated_at || '') : '';
  const revTime = rev ? String(rev.updated_at || '') : '';
  const reviewNewerThanDev = Boolean(rev && (!dev || revTime > devTime));
  const devNewerThanReview = Boolean(dev && (!rev || devTime > revTime));
  const devActive = Boolean(dev && ACTIVE_TASK_STATUSES.has(devStatus));
  const revActive = Boolean(rev && ACTIVE_TASK_STATUSES.has(revStatus));
  const revDone = Boolean(rev && DONE_TASK_STATUSES.has(revStatus));
  const revConclusion = rev?.conclusion ? String(rev.conclusion) : '';

  const linkedPrs = input.linkedPrs;
  const openPrs = linkedPrs.filter(p => !p.merged && p.github_state !== 'closed');
  const mergedPrs = linkedPrs.filter(p => p.merged);
  const governingPr = pickGoverningPr(linkedPrs);

  // Match `deriveIssueRow` freshness & auto-stop rules so superseded task failures never block an Issue,
  // while non-auto-stop cancellations (e.g. `repository_policy_disabled`, `task_claim_revoked`) stay blocked.
  const devErrorCode = dev?.error_code ? String(dev.error_code) : '';
  const devCancelledAutoStop = Boolean(dev && devStatus === 'cancelled' && !reviewNewerThanDev && AUTO_STOP_ERROR_CODES.has(devErrorCode));
  const devCancelledNonAutoStop = Boolean(dev && devStatus === 'cancelled' && !reviewNewerThanDev && !AUTO_STOP_ERROR_CODES.has(devErrorCode));
  const devBlocked = Boolean(
    dev
    && !reviewNewerThanDev
    && (
      (BLOCKED_TASK_STATUSES.has(devStatus) && (legacyStatus === 'blocked' || linkedPrs.length === 0))
      || (devCancelledNonAutoStop && linkedPrs.length === 0)
    ),
  );
  const revBlocked = Boolean(rev && BLOCKED_TASK_STATUSES.has(revStatus) && !devNewerThanReview && linkedPrs.length === 0);

  // Separate genuine terminal "no code change / auto-stop cancelled without closed PR / ignored" from open
  // "ready for development" Issues and from open Issues whose linked bot PR was closed unmerged!
  const isNoCodeChange = revDone && revConclusion === 'no_code_change';
  const isCancelledDev = devCancelledAutoStop && linkedPrs.length === 0;
  const isExplicitIntakeIgnore = Boolean(!rev && !dev && issue.dispatch?.decision === 'ignore');
  const isGenuineSkipped = isNoCodeChange || isCancelledDev || isExplicitIntakeIgnore;
  const isReadyForDev = Boolean(
    !issueClosed
    && linkedPrs.length === 0
    && !devActive
    && !devBlocked
    && !isGenuineSkipped
    && revDone
    && (revConclusion === 'ready_for_development' || (legacyStatus === 'skipped' && revConclusion !== 'needs_information' && revConclusion !== 'human_decision_required')),
  );

  const rawDelivery = input.deliveryDeclaration ?? (issue.delivery
    ? {
        status: issue.delivery.status === 'complete' ? 'complete' : 'partial',
        declared: issue.delivery.declared === true,
        remaining_items: Array.isArray(issue.delivery.remaining_items) ? issue.delivery.remaining_items : [],
        blocked_by: Array.isArray(issue.delivery.blocked_by) ? issue.delivery.blocked_by : [],
      }
    : null);
  const closingKeyword = input.closingKeywordOk !== undefined
    ? input.closingKeywordOk
    : (issue.delivery?.closing_keyword ?? null);
  const isPartialDelivery = Boolean(
    linkedPrs.length > 0 && rawDelivery && rawDelivery.status === 'partial',
  );
  const isUndeclaredDelivery = Boolean(
    linkedPrs.length > 0 && rawDelivery && !rawDelivery.declared && rawDelivery.status === 'partial',
  );
  const missingClosingKeyword = Boolean(
    linkedPrs.length > 0 && rawDelivery && rawDelivery.status === 'complete' && closingKeyword === false,
  );

  // Stage 1: Issue
  let issueStage: DeliveryStage;
  if (issueClosed) {
    issueStage = {
      key: 'issue',
      title: 'Issue',
      state: 'done',
      label: 'Issue 已关闭',
      detail: mergedPrs.length ? `已合入 ${mergedPrs.length} 个关联 PR` : null,
      stale: false,
      updated_at: issue.last_activity || null,
    };
  } else if (linkedPrs.length > 0 || devActive) {
    const partialNote = isPartialDelivery && rawDelivery?.declared
      ? `部分交付${rawDelivery.remaining_items.length ? ` · 剩余 ${rawDelivery.remaining_items.length} 项` : ''}${rawDelivery.blocked_by.length ? ` · 阻塞于 ${rawDelivery.blocked_by.join('、')}` : ''}`
      : isUndeclaredDelivery
        ? '已开出 PR，待确认是否完整覆盖验收项'
        : null;
    issueStage = {
      key: 'issue',
      title: 'Issue',
      state: 'done',
      label: (isPartialDelivery || (devActive && mergedPrs.length > 0)) ? '分步交付中' : '已进入开发交付',
      detail: partialNote,
      stale: false,
      updated_at: dev?.updated_at || rev?.updated_at || issue.last_activity || null,
    };
  } else if (revActive) {
    issueStage = { key: 'issue', title: 'Issue', state: 'active', label: 'AI 评估中', detail: '正在分析需求与代码范围', stale: false, updated_at: rev?.updated_at || issue.last_activity || null };
  } else if (legacyStatus === 'needs_information' || legacyStatus === 'human_decision_required') {
    issueStage = {
      key: 'issue',
      title: 'Issue',
      state: 'blocked',
      label: legacyStatus === 'needs_information' ? '需补充信息' : '需人工决定',
      detail: issue.reason ? clip(issue.reason, 160) : null,
      stale: false,
      updated_at: rev?.updated_at || issue.last_activity || null,
    };
  } else if (revBlocked) {
    issueStage = { key: 'issue', title: 'Issue', state: 'blocked', label: 'Issue 评估受阻', detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: rev?.updated_at || issue.last_activity || null };
  } else if (isReadyForDev) {
    issueStage = {
      key: 'issue',
      title: 'Issue',
      state: 'done',
      label: '可开发',
      detail: issue.reason ? clip(issue.reason, 160) : '已完成评估，可进入开发',
      stale: false,
      updated_at: rev?.updated_at || issue.last_activity || null,
    };
  } else if (isGenuineSkipped) {
    issueStage = { key: 'issue', title: 'Issue', state: 'skipped', label: '无需 / 暂不开发', detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: issue.last_activity || null };
  } else if (devBlocked) {
    issueStage = { key: 'issue', title: 'Issue', state: 'done', label: '已启动开发', detail: null, stale: false, updated_at: rev?.updated_at || issue.last_activity || null };
  } else {
    issueStage = { key: 'issue', title: 'Issue', state: 'waiting', label: '待评估', detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: issue.last_activity || null };
  }

  // Stages 2–5: when linked PRs exist, project from governing PR (+ multi-PR summary); otherwise derive from Issue dev state.
  let prStage: DeliveryStage;
  let gateStage: DeliveryStage;
  let reviewStage: DeliveryStage;
  let mergeStage: DeliveryStage;

  if (governingPr) {
    const govPrStage = governingPr.stages[1]!;
    const hasPartialMergedGap = !issueClosed && openPrs.length === 0 && mergedPrs.length > 0 && (devActive || isPartialDelivery);
    const isRedevelopingAfterClose = !issueClosed && openPrs.length === 0 && mergedPrs.length === 0 && devActive;
    if (hasPartialMergedGap || isRedevelopingAfterClose) {
      if (devActive) {
        prStage = {
          key: 'pr',
          title: 'PR',
          state: 'active',
          label: mergedPrs.length > 0 ? '正在开发下一阶段 PR' : '正在重新开发 PR',
          detail: issue.reason
            ? clip(issue.reason, 160)
            : mergedPrs.length > 0
              ? `已合入 ${mergedPrs.length} 个阶段 PR，继续开发中`
              : `原关联 PR #${governingPr.number} 已关闭未合入，正在重新开发`,
          stale: false,
          updated_at: dev?.updated_at || issue.last_activity || null,
        };
      } else if (devBlocked) {
        prStage = { key: 'pr', title: 'PR', ...(stoppedByPerson(dev) ? { state: 'waiting', label: '下一阶段开发已暂停' } : { state: 'blocked', label: '下一阶段开发受阻' }), detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: dev?.updated_at || issue.last_activity || null };
      } else {
        prStage = { key: 'pr', title: 'PR', state: 'waiting', label: '待开下一阶段 PR', detail: `已合入 ${mergedPrs.length} 个阶段 PR，仍有剩余项待续接`, stale: false, updated_at: mergedPrs[0]!.merged_at || issue.last_activity || null };
      }
      const prevPrNote = mergedPrs.length > 0
        ? `上一阶段 PR #${mergedPrs[0]!.number} 已合入，新一阶段 PR 尚未开出`
        : `原关联 PR #${governingPr.number} 已关闭未合入，新 PR 尚未开出`;
      gateStage = { key: 'gate', title: '门禁', state: 'not_started', label: '待新 PR 触发', detail: prevPrNote, stale: false, updated_at: null };
      reviewStage = { key: 'review', title: '检视', state: 'not_started', label: '待新 PR 触发', detail: prevPrNote, stale: false, updated_at: null };
      if (mergedPrs.length > 0) {
        mergeStage = {
          key: 'merge',
          title: '合入',
          state: 'waiting',
          label: '部分 PR 已合入',
          detail: rawDelivery?.remaining_items?.length
            ? `待收口 · 剩余 ${rawDelivery.remaining_items.length} 项：${clip(rawDelivery.remaining_items.join('；'), 120)}`
            : '仍需继续开发收口 PR 以关闭本 Issue',
          stale: false,
          updated_at: governingPr.merged_at || issue.last_activity || null,
        };
      } else {
        mergeStage = {
          key: 'merge',
          title: '合入',
          state: 'not_started',
          label: '待新 PR 触发',
          detail: '待新 PR 开出并完成门禁与检视后合入',
          stale: false,
          updated_at: null,
        };
      }
    } else {
      if (linkedPrs.length > 1) {
        const countsText = [
          openPrs.length ? `${openPrs.length} 个进行中` : '',
          mergedPrs.length ? `${mergedPrs.length} 个已合入` : '',
        ].filter(Boolean).join(' · ');
        prStage = {
          ...govPrStage,
          label: openPrs.length ? `PR #${governingPr.number}（共 ${linkedPrs.length} 个 PR）` : `已合入 ${mergedPrs.length}/${linkedPrs.length} 个 PR`,
          detail: [countsText, govPrStage.detail].filter(Boolean).join(' · ') || null,
        };
      } else {
        prStage = { ...govPrStage };
      }
      gateStage = { ...governingPr.stages[2]! };
      reviewStage = { ...governingPr.stages[3]! };
      mergeStage = { ...governingPr.stages[4]! };
      if (missingClosingKeyword && !issueClosed && openPrs.length === 0 && mergedPrs.length > 0) {
        mergeStage = {
          key: 'merge',
          title: '合入',
          state: 'blocked',
          label: 'PR 已合入 · Issue 未关',
          detail: `PR #${mergedPrs[0]!.number} 已合入但正文缺少 Closes #${num}，Issue 仍开放`,
          stale: false,
          updated_at: mergedPrs[0]!.merged_at || issue.last_activity || null,
        };
      } else if (missingClosingKeyword && !governingPr.merged && governingPr.github_state === 'open') {
        mergeStage = {
          ...mergeStage,
          detail: [mergeStage.detail, `PR #${governingPr.number} 正文缺少 Closes #${num}`].filter(Boolean).join(' · '),
        };
      }
    }
  } else {
    const skippedAll = issueClosed || isGenuineSkipped;
    if (devActive) {
      prStage = { key: 'pr', title: 'PR', state: 'active', label: '开发中', detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: dev?.updated_at || issue.last_activity || null };
    } else if (devBlocked || legacyStatus === 'blocked') {
      prStage = { key: 'pr', title: 'PR', ...(stoppedByPerson(dev) ? { state: 'waiting', label: '开发已暂停' } : { state: 'blocked', label: '开发受阻' }), detail: issue.reason ? clip(issue.reason, 160) : null, stale: false, updated_at: dev?.updated_at || issue.last_activity || null };
    } else if (isReadyForDev) {
      prStage = { key: 'pr', title: 'PR', state: 'waiting', label: '待启动开发', detail: issue.next_step ? clip(issue.next_step, 160) : null, stale: false, updated_at: null };
    } else if (skippedAll) {
      prStage = { key: 'pr', title: 'PR', state: 'skipped', label: issueClosed ? '已关闭' : '无需开发', detail: null, stale: false, updated_at: null };
    } else {
      prStage = { key: 'pr', title: 'PR', state: 'not_started', label: '尚未开 PR', detail: '等待评估确认或进入开发后再开 PR', stale: false, updated_at: null };
    }
    const restState: DeliveryStageState = skippedAll ? 'skipped' : 'not_started';
    gateStage = { key: 'gate', title: '门禁', state: restState, label: skippedAll ? '—' : '待开 PR', detail: skippedAll ? null : 'Issue 尚未关联 PR，开出 PR 后运行门禁检查', stale: false, updated_at: null };
    reviewStage = { key: 'review', title: '检视', state: restState, label: skippedAll ? '—' : '待开 PR', detail: skippedAll ? null : 'Issue 尚未关联 PR，开出 PR 后进行检视与人工批准', stale: false, updated_at: null };
    mergeStage = { key: 'merge', title: '合入', state: issueClosed ? 'done' : restState, label: issueClosed ? '已关闭' : skippedAll ? '无需合入' : '待开 PR', detail: skippedAll ? null : '待开出 PR 并完成门禁与检视后合入', stale: false, updated_at: null };
  }

  const stages: DeliveryStage[] = [issueStage, prStage, gateStage, reviewStage, mergeStage];

  // Determine bucket + 3-question headline (strictly respecting partial delivery, open PRs, and closing keyword!)
  let bucket: DeliveryBucket;
  let nowText: string;
  let blockedOn: string | null = null;
  let waitingActor: DeliveryWaitingActor = 'none';
  let waitingLabel = '无需等待';
  let waitingSince: string | null = null;
  let primaryAction: DeliveryPrimaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
  let countKey = `issue:${repoId}:${num}`;
  let task = taskRef(dev, rev, devActive ? dev : revActive ? rev : null, false);

  const allPrsClosedAndMerged = linkedPrs.length > 0 && openPrs.length === 0 && mergedPrs.length > 0;
  const completeClosedIssue = issueClosed && openPrs.length === 0;
  const completeMergedWithoutPartial = allPrsClosedAndMerged
    && !devActive
    && !revActive
    && !devBlocked
    && !isPartialDelivery
    && !missingClosingKeyword;

  if (completeClosedIssue) {
    bucket = 'done';
    nowText = mergedPrs.length ? `已合入 ${mergedPrs.length} 个 PR 并关闭 Issue` : 'Issue 已关闭';
    waitingLabel = '已完成';
    primaryAction = issueUrl ? { label: '在 GitHub 查看', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (completeMergedWithoutPartial) {
    bucket = 'done';
    nowText = `PR #${mergedPrs[0]!.number} 已合入，交付完成`;
    waitingLabel = '已完成';
    primaryAction = mergedPrs[0]!.url ? { label: '在 GitHub 查看 PR', href: mergedPrs[0]!.url, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (devActive || revActive) {
    bucket = 'bot_working';
    nowText = devActive ? (issue.reason ? clip(issue.reason, 140) : 'bot 正在开发 Issue') : 'bot 正在评估 Issue';
    waitingActor = 'bot';
    waitingLabel = devActive ? '正在开发' : '正在评估';
    waitingSince = (devActive ? dev?.updated_at : rev?.updated_at) || issue.last_activity || null;
    const taskId = devActive ? dev?.task_id : rev?.task_id;
    primaryAction = taskId
      ? { label: '查看执行过程', href: `#/tasks/${taskId}`, kind: 'task' }
      : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (governingPr && openPrs.length > 0) {
    // Open linked PR governs the current delivery mainline; keep all 3 headline answers mutually consistent!
    bucket = governingPr.bucket;
    nowText = governingPr.headline.now;
    blockedOn = governingPr.headline.blocked_on;
    waitingActor = governingPr.headline.waiting_on.actor;
    waitingLabel = governingPr.headline.waiting_on.label;
    waitingSince = governingPr.headline.waiting_on.since;
    primaryAction = governingPr.headline.primary_action;
    task = governingPr.task ?? task;
    if (missingClosingKeyword) {
      // Never override an active blocker (conflict / failed CI / queue removal / bot working / waiting CI/queue)
      // with a contradictory waiting_on label; only promote missing closing keyword to headline when it is the sole blocker.
      const hasPrimaryBlockerOrWait = Boolean(blockedOn) || bucket === 'bot_working' || bucket === 'waiting_ci_or_queue';
      if (!hasPrimaryBlockerOrWait && governingPr.review.human.state === 'done') {
        bucket = 'needs_human';
        nowText = `PR #${governingPr.number} 缺少关单关键词`;
        blockedOn = `PR #${governingPr.number} 正文缺少 Closes #${num}，合入后不会自动关闭 Issue`;
        waitingActor = 'human';
        waitingLabel = '等你补充关单关键词';
        primaryAction = governingPr.url
          ? { label: '去 GitHub 补充关键词', href: governingPr.url, kind: 'github' }
          : { label: '查看主线', href: detailUrl, kind: 'console' };
      } else if (!hasPrimaryBlockerOrWait) {
        blockedOn = `PR #${governingPr.number} 正文缺少 Closes #${num}（合入前需补充）`;
      }
    } else if (isPartialDelivery && rawDelivery?.declared && bucket === 'done') {
      bucket = 'needs_human';
    }
  } else if (allPrsClosedAndMerged && missingClosingKeyword && !isPartialDelivery) {
    // Complete PR merged without closing keyword while Issue is still open -> needs human to close Issue.
    bucket = 'needs_human';
    nowText = `PR #${mergedPrs[0]!.number} 已合入，但 Issue 尚未关闭`;
    blockedOn = `PR #${mergedPrs[0]!.number} 正文缺少 Closes #${num}，合入未自动关闭本 Issue`;
    waitingActor = 'human';
    waitingLabel = '等你确认并关闭 Issue';
    waitingSince = mergedPrs[0]!.merged_at || issue.last_activity || null;
    primaryAction = issueUrl ? { label: '去 GitHub 关闭 Issue', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (isPartialDelivery && allPrsClosedAndMerged) {
    // Partial PR merged, remaining items still open -> NEVER done!
    bucket = 'needs_human';
    nowText = `已合入部分 PR #${mergedPrs[0]!.number}，仍有剩余项待继续开发`;
    blockedOn = rawDelivery?.blocked_by?.length
      ? `等待前置依赖 ${rawDelivery.blocked_by.join('、')}`
      : rawDelivery?.remaining_items?.length
        ? `剩余 ${rawDelivery.remaining_items.length} 项：${clip(rawDelivery.remaining_items.join('；'), 120)}`
        : '部分交付尚未收口，请确认后续开发安排';
    waitingActor = 'human';
    waitingLabel = '待继续后续阶段开发';
    waitingSince = mergedPrs[0]!.merged_at || issue.last_activity || null;
    primaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (legacyStatus === 'needs_information' || legacyStatus === 'human_decision_required') {
    bucket = 'needs_human';
    nowText = legacyStatus === 'needs_information' ? '需要补充信息后才能开发' : '需要人工决定方案';
    blockedOn = issue.reason ? clip(issue.reason, 160) : nowText;
    waitingActor = 'human';
    waitingLabel = legacyStatus === 'needs_information' ? '等你补充信息' : '等你决定';
    waitingSince = rev?.updated_at || issue.last_activity || null;
    primaryAction = issueUrl ? { label: '去 GitHub 回复', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (devBlocked || revBlocked || legacyStatus === 'blocked') {
    bucket = 'needs_human';
    const stopped = devBlocked ? dev : revBlocked ? rev : dev ?? rev, paused = stoppedByPerson(stopped);
    nowText = paused ? `${devBlocked ? '开发' : '评估'}已由人工暂停` : '开发或评估受阻';
    blockedOn = paused ? null : issue.reason ? clip(issue.reason, 160) : '任务受阻，请查看原因';
    waitingActor = 'human';
    waitingLabel = stoppedLabel(stopped);
    waitingSince = stopped?.updated_at || issue.last_activity || null;
    task = taskRef(dev, rev, stopped, true);
    primaryAction = stopped?.task_id
      ? { label: paused ? '打开已暂停的任务' : '打开受阻任务', href: `#/tasks/${stopped.task_id}`, kind: 'task' }
      : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (isReadyForDev) {
    if (legacyStatus === 'pending') {
      bucket = 'waiting_ci_or_queue';
      nowText = '已完成评估，等待分派启动开发';
      waitingActor = 'bot';
      waitingLabel = '等待启动开发';
      waitingSince = rev?.updated_at || issue.last_activity || null;
      primaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
    } else {
      bucket = 'needs_human';
      nowText = '已完成评估，待启动开发';
      blockedOn = issue.reason ? clip(issue.reason, 160) : '尚未启动自动开发，可由维护者加开发标签或手动开始';
      waitingActor = 'human';
      waitingLabel = '等你启动开发';
      waitingSince = rev?.updated_at || issue.last_activity || null;
      primaryAction = issueUrl ? { label: '去 GitHub 处理', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
    }
  } else if (linkedPrs.length > 0 && openPrs.length === 0 && mergedPrs.length === 0) {
    // Only closed-unmerged PR(s) exist on an open Issue (must precede terminal skip even if dev was cancelled with `bot_pr_closed`!)
    bucket = 'needs_human';
    nowText = `关联 PR #${linkedPrs[0]!.number} 已关闭未合入，Issue 仍开放`;
    blockedOn = '原有 PR 已关闭未合入，需决定重新开发或关闭 Issue';
    waitingActor = 'human';
    waitingLabel = '等你确认后续处理';
    waitingSince = linkedPrs[0]!.closed_at || issue.last_activity || null;
    primaryAction = issueUrl ? { label: '去 GitHub 确认', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else if (isGenuineSkipped && openPrs.length === 0) {
    bucket = 'done';
    nowText = issue.reason ? clip(issue.reason, 140) : '无需或暂不开发';
    waitingLabel = '已归档';
    primaryAction = issueUrl ? { label: '在 GitHub 查看', href: issueUrl, kind: 'github' } : { label: '查看主线', href: detailUrl, kind: 'console' };
  } else {
    bucket = 'waiting_ci_or_queue';
    nowText = issue.reason ? clip(issue.reason, 140) : '等待评估或事件分派';
    waitingActor = 'bot';
    waitingLabel = '等待启动评估';
    waitingSince = issue.last_activity || null;
    primaryAction = { label: '查看主线', href: detailUrl, kind: 'console' };
  }

  // Deduplicate top bucket counts across ALL states (open, merged, partial-merged) whenever multiple Issues share one governing PR.
  if (governingPr && governingPr.shared_with_issues.length > 0) {
    countKey = `pr:${repoId}:${governingPr.number}:${bucket}`;
  }

  const lastActivity = [
    issue.last_activity,
    ...linkedPrs.map(p => p.last_activity),
  ].filter((v): v is string => typeof v === 'string' && !!v).sort().at(-1) || String(issue.last_activity || '');

  const hasPlatformBotPr = linkedPrs.some(p => p.is_bot_pr);
  const hasExternalBotPr = linkedPrs.some(p => p.is_external_bot);
  const hasAnyBotPr = hasPlatformBotPr || hasExternalBotPr;
  const hasHumanPr = linkedPrs.some(p => !p.is_bot_pr && !p.is_external_bot);
  const prOrigin: DeliveryPrOrigin = !linkedPrs.length ? 'none' : (hasAnyBotPr && hasHumanPr) ? 'mixed' : hasAnyBotPr ? 'bot' : 'human';

  return {
    object_type: 'issue',
    repository_id: repoId,
    full_name: fullName,
    number: num,
    title: issue.title ? String(issue.title) : null,
    url: issueUrl,
    detail_url: detailUrl,
    bucket,
    stages,
    headline: {
      now: nowText,
      blocked_on: blockedOn,
      waiting_on: {
        actor: waitingActor,
        label: waitingLabel,
        since: waitingSince,
      },
      primary_action: primaryAction,
    },
    count_key: countKey,
    waiting_since: waitingSince,
    last_activity: lastActivity,
    pull_requests: linkedPrs,
    linked_issues: [],
    delivery: rawDelivery
      ? {
          status: rawDelivery.status,
          declared: rawDelivery.declared,
          remaining_items: rawDelivery.remaining_items,
          blocked_by: rawDelivery.blocked_by,
          closing_keyword: closingKeyword,
        }
      : null,
    is_bot_pr: hasPlatformBotPr,
    is_external_bot: !hasPlatformBotPr && hasExternalBotPr,
    pr_origin: prOrigin,
    governing_pr_number: governingPr?.number ?? null,
    is_high_risk: linkedPrs.some(p => p.is_high_risk),
    high_risk_stale: linkedPrs.some(p => p.high_risk_stale),
    has_conflict: linkedPrs.some(p => p.has_conflict),
    workflows_touched: linkedPrs.some(p => p.workflows_touched),
    merged: completeMergedWithoutPartial,
    merged_at: mergedPrs[0]?.merged_at ?? null,
    closed_at: issueClosed ? lastActivity : null,
    github_state: issueClosed ? 'closed' : 'open',
    task,
    shared_issues: [],
  };
}

/** Wraps a standalone PR (one not folded under an Issue row) into the exact `DeliveryMainline` list item shape. */
export function standalonePrAsMainline(
  repositoryId: string,
  fullName: string,
  pr: DeliveryPrMainline,
  linkedIssues: Array<{ number: number; title: string | null; url: string | null; linked_by: 'closing_keyword' | 'bot_source_issue' }>,
): DeliveryMainline {
  return {
    object_type: 'pr',
    repository_id: repositoryId,
    full_name: fullName,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    detail_url: pr.detail_url,
    bucket: pr.bucket,
    stages: pr.stages,
    headline: pr.headline,
    count_key: `pr:${repositoryId}:${pr.number}`,
    waiting_since: pr.headline.waiting_on.since,
    last_activity: pr.last_activity,
    pull_requests: [pr],
    linked_issues: linkedIssues,
    delivery: null,
    is_bot_pr: pr.is_bot_pr,
    is_external_bot: pr.is_external_bot,
    pr_origin: (pr.is_bot_pr || pr.is_external_bot) ? 'bot' : 'human',
    governing_pr_number: pr.number,
    is_high_risk: pr.is_high_risk,
    high_risk_stale: pr.high_risk_stale,
    has_conflict: pr.has_conflict,
    workflows_touched: pr.workflows_touched,
    merged: pr.merged,
    merged_at: pr.merged_at,
    closed_at: pr.closed_at,
    github_state: pr.github_state,
    task: pr.task,
    shared_issues: [],
  };
}

export interface StageHistoryGroup {
  key: DeliveryStageKey;
  title: string;
  tasks: Json[];
  dispatch_events: Json[];
  total: number;
}

export interface TaskDeliveryStageInput {
  kind?: string | null;
  role_kind?: string | null;
  endpoint?: string | null;
  target_type?: string | null;
  object_number?: number | null;
}

/**
 * Single canonical classifier mapping a task into one of the 5 delivery mainline stages.
 * Shared by `groupHistoryByStage` (fixed mainline detail folds) and `GET /api/tasks/:id` (Task Detail framing note).
 */
export function classifyTaskDeliveryStage(task: TaskDeliveryStageInput): DeliveryStageKey {
  const kind = String(task.kind || '');
  const roleKind = String(task.role_kind || '');
  const endpoint = String(task.endpoint || '');
  const targetType = String(task.target_type || '').toLowerCase();

  if (kind === 'review.issue') return 'issue';
  if (kind === 'review.pr') return 'review';
  if (kind.startsWith('actions.') || kind.includes('ci')) return 'gate';
  if (kind.startsWith('development.')) return 'pr';

  if (endpoint === 'review' || roleKind === 'review') {
    return targetType === 'issue' ? 'issue' : 'review';
  }
  if (endpoint === 'reviewable_pull_request' || roleKind === 'development') {
    return 'pr';
  }
  if (kind === 'task.request') {
    if (targetType === 'issue' && (endpoint === 'report' || !endpoint)) return 'issue';
    if (targetType === 'pr') return 'pr';
    if (task.object_number && !roleKind) return 'issue';
  }
  return 'pr';
}

/** Groups process rounds (tasks and dispatch events) by the 5 mainline stages for collapsed detail rendering. */
export function groupHistoryByStage(
  tasks: readonly Record<string, any>[],
  dispatchEvents: readonly Record<string, any>[],
): StageHistoryGroup[] {
  const groups: Record<DeliveryStageKey, StageHistoryGroup> = {
    issue: { key: 'issue', title: 'Issue 分诊与讨论', tasks: [], dispatch_events: [], total: 0 },
    pr: { key: 'pr', title: 'PR 开发与修订', tasks: [], dispatch_events: [], total: 0 },
    gate: { key: 'gate', title: '门禁与 CI 检查', tasks: [], dispatch_events: [], total: 0 },
    review: { key: 'review', title: 'AI 检视与人工评审', tasks: [], dispatch_events: [], total: 0 },
    merge: { key: 'merge', title: '合入与队列', tasks: [], dispatch_events: [], total: 0 },
  };

  for (const t of tasks) {
    const stage = classifyTaskDeliveryStage({
      kind: t.kind,
      role_kind: t.role_kind,
      endpoint: t.endpoint,
      target_type: t.target_type,
      object_number: t.object_number,
    });
    groups[stage].tasks.push(t as unknown as Json);
    groups[stage].total++;
  }

  for (const ev of dispatchEvents) {
    const type = String(ev.type || '');
    let stage: DeliveryStageKey = 'issue';
    if (type.startsWith('issue.')) stage = 'issue';
    else if (type.includes('merge_group') || type.includes('enqueued') || type.includes('dequeued') || type === 'pull_request.closed') stage = 'merge';
    else if (type.includes('check') || type.includes('workflow') || type.includes('status')) stage = 'gate';
    else if (type.includes('review')) stage = 'review';
    else if (type.startsWith('pull_request.')) stage = 'pr';
    groups[stage].dispatch_events.push(ev as unknown as Json);
    groups[stage].total++;
  }

  return [groups.issue, groups.pr, groups.gate, groups.review, groups.merge];
}
