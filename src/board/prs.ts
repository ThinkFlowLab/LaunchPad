import type { Store, Row } from '../storage/database.js';
import { type Actor, pgScope, repository } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { explainFailure } from '../agent/failures.js';
import { boardDetailHistory, boardObject, boardObjects, checkSummaries, latestBoardTasks, latestDispatch, objectKeys, type CheckSummary } from './projection-reads.js';
import { readDispatchThread } from '../dispatch/threads.js';
import { synthesizeHumanDecision } from './decision.js';
import { pullRequestLinkedIssuesForDetail } from './pull-request-links.js';
import { DEFAULT_HIGH_RISK_SLA_HOURS } from '../pr-metrics/types.js';
import { safeJsonArray } from '../pr-metrics/storage.js';
import { oldRows } from '../tasks/repo/shape.js';

export type PrProgressStatus =
  | 'needs_attention'
  | 'ready_for_human_review'
  | 'revising'
  | 'reviewing'
  | 'reviewed'
  | 'draft'
  | 'pending'
  | 'merged'
  | 'closed_unmerged';

export const prProgressStatuses: { id: PrProgressStatus; name: string; tone: string }[] = [
  { id: 'needs_attention', name: '需人工处理', tone: 'danger' },
  { id: 'ready_for_human_review', name: '待人工检视', tone: 'warning' },
  { id: 'revising', name: '跟进修改中', tone: 'info' },
  { id: 'reviewing', name: '检视中', tone: 'info' },
  { id: 'reviewed', name: '已检视', tone: 'success' },
  { id: 'draft', name: '草稿', tone: 'neutral' },
  { id: 'pending', name: '待检视', tone: 'neutral' },
  { id: 'merged', name: '已合入', tone: 'success' },
  { id: 'closed_unmerged', name: '已关闭，未合入', tone: 'neutral' },
];

const validFilters = new Set(['all', ...prProgressStatuses.map(s => s.id)]);
const activeDevStates = new Set([
  'queued', 'running', 'preparing', 'implementing', 'validating', 'publishing',
  'retry_wait', 'waiting_pr_head', 'result_ready', 'waiting_coordination', 'waiting_event',
]);
const activeReviewStates = new Set([
  'queued', 'running', 'preparing', 'implementing', 'validating', 'publishing', 'retry_wait', 'result_ready',
]);
const attentionStates = new Set([
  'failed', 'paused', 'waiting_configuration', 'waiting_environment', 'waiting_permission',
  'waiting_publication', 'needs_replan', 'needs_help',
]);
const BLOCKED_STATUS_LABELS: Record<string, string> = {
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

function blockedStatusCaption(status: string): string {
  return BLOCKED_STATUS_LABELS[status] || '';
}

const doneStates = new Set(['succeeded', 'completed', 'pr_opened']);
const autoStopCodes = new Set(['object_closed_or_draft', 'obsolete_closed', 'obsolete_superseded', 'obsolete_expired', 'user_cancel', 'manager_cancel', 'bot_pr_closed']);
const devStateNames: Record<string, string> = {
  queued: '排队中', running: '执行中', preparing: '准备环境', implementing: '修改代码',
  validating: '运行验证', publishing: '准备推送更新', retry_wait: '等待自动重试',
  waiting_pr_head: '等待 PR 更新', result_ready: '等待发布', waiting_coordination: '等待协作', waiting_event: '等待事件',
};

function clip(value: unknown, limit = 240): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

export interface BotPrInfo {
  branch: string | null;
  sha: string | null;
  state_head_sha?: string | null;
  state_updated_at?: string | null;
  revisions: number;
  source_task_id: string | null;
  source_issue_number: number | null;
  head_updated_at?: string | null;
}

export interface PrLifecycleInfo {
  state: 'open' | 'closed' | 'merged' | null;
  merged: boolean;
  merged_at: string | null;
  closed_at: string | null;
  head_sha: string | null;
  updated_at?: string | null;
}

function resolveObservedPrHeadSha(
  botPr: BotPrInfo | null,
  lifecycle: PrLifecycleInfo | null,
  review: Row | undefined,
  dev: Row | undefined,
): string | null {
  const stateSha = botPr?.state_head_sha || null;
  const lifecycleSha = lifecycle?.head_sha || null;
  if (stateSha && lifecycleSha) {
    if (stateSha.toLowerCase() === lifecycleSha.toLowerCase()) return stateSha;
    const stateAt = botPr?.state_updated_at || botPr?.head_updated_at || '';
    const lifecycleAt = lifecycle?.updated_at || '';
    if (lifecycleAt && stateAt && lifecycleAt > stateAt) return lifecycleSha;
    return stateSha;
  }
  if (stateSha) return stateSha;
  if (lifecycleSha) return lifecycleSha;
  if (botPr?.sha) return botPr.sha;
  const reviewHeadSha = review && typeof review.head_sha === 'string' && review.head_sha ? review.head_sha : null;
  const devHeadSha = dev && typeof dev.head_sha === 'string' && dev.head_sha ? dev.head_sha : null;
  if (reviewHeadSha && devHeadSha) {
    const reviewTime = review ? String(review.updated_at || review.created_at || '') : '';
    const devTime = dev ? String(dev.updated_at || dev.created_at || '') : '';
    return reviewTime >= devTime ? reviewHeadSha : devHeadSha;
  }
  return reviewHeadSha || devHeadSha || null;
}

function checkSummaryLabel(checks: CheckSummary | null): string {
  if (!checks || checks.total === 0) return '';
  if (checks.failed > 0) return `CI ${checks.failed} 项失败`;
  if (checks.running > 0) return 'CI 运行中';
  return `CI ${checks.passed}/${checks.total} 通过`;
}

function failedChecksPreview(checks: CheckSummary | null, max = 3): string {
  const names = checks?.failed_names ?? [];
  if (!names.length) return '';
  const shown = names.slice(0, max).join('、');
  return names.length > max ? `${shown} 等` : shown;
}

function preferSourceDevTask(src: Row, existing: Row): boolean {
  if (String(existing.task_id) === String(src.task_id)) return false;
  const srcActive = activeDevStates.has(String(src.status));
  const curActive = activeDevStates.has(String(existing.status));
  if (srcActive !== curActive) return srcActive;
  const srcUpdated = String(src.updated_at || src.created_at || '');
  const curUpdated = String(existing.updated_at || existing.created_at || '');
  if (srcUpdated !== curUpdated) return srcUpdated > curUpdated;
  return String(src.created_at || '') > String(existing.created_at || '');
}

export function derivePrRow(
  obj: Row,
  review: Row | undefined,
  dev: Row | undefined,
  botPr: BotPrInfo | null,
  checks: CheckSummary | null,
  reviewDispatch: Row | undefined,
  intakeDispatch: Row | undefined,
  lifecycle: PrLifecycleInfo | null = null,
): Json {
  const repoId = String(obj.repository_id);
  const fullName = String(obj.full_name || '');
  const number = Number(obj.object_number);
  const prUrl = /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${number}` : null;
  const sourceIssueUrl = botPr?.source_issue_number && /^[\w.-]+\/[\w.-]+$/.test(fullName)
    ? `https://github.com/${fullName}/issues/${botPr.source_issue_number}`
    : null;
  const isDraft = Number(obj.draft) === 1;
  const mergedAt = lifecycle?.merged_at ? String(lifecycle.merged_at) : null;
  const rawClosedAt = lifecycle?.closed_at ? String(lifecycle.closed_at) : null;
  const isMerged = Boolean(lifecycle?.merged || lifecycle?.state === 'merged' || mergedAt);
  const isClosed = isMerged || String(obj.github_state || 'open') === 'closed' || lifecycle?.state === 'closed';
  const closedAt = isClosed ? rawClosedAt : null;

  const devStatus = dev ? String(dev.status) : '';
  const reviewStatus = review ? String(review.status) : '';
  const reviewTime = review ? String(review.updated_at || review.created_at || '') : '';
  const devTime = dev ? String(dev.updated_at || dev.created_at || '') : '';
  const devNewerThanReview = !!dev && (!review || devTime > reviewTime);
  const reviewNewerThanDev = !!review && (!dev || reviewTime > devTime);
  const reviewCreatedAt = review ? String(review.created_at || '') : '';
  const activeReviewDispatch = reviewDispatch && (!reviewCreatedAt || String(reviewDispatch.decided_at || reviewDispatch.created_at || '') >= reviewCreatedAt)
    ? reviewDispatch
    : undefined;
  const governingDispatch = review ? activeReviewDispatch : intakeDispatch;

  const reviewHeadSha = review && typeof review.head_sha === 'string' && review.head_sha ? review.head_sha : null;
  const currentHeadSha = resolveObservedPrHeadSha(botPr, lifecycle, review, dev);

  const devBlocked = !!dev && (
    attentionStates.has(devStatus)
    || (devStatus === 'cancelled' && !autoStopCodes.has(String(dev.error_code ?? '')))
  );
  const reviewBlocked = !!review && attentionStates.has(reviewStatus);
  const reviewNeedsHuman = !!review && doneStates.has(reviewStatus) && (
    ['needs_information', 'human_decision_required'].includes(String(review.conclusion ?? ''))
    || (!!review.human_action && !['ready_for_development', 'no_code_change'].includes(String(review.conclusion ?? '')))
  );
  const devCompletedNewerThanReview = !!dev && doneStates.has(devStatus) && devNewerThanReview;
  const reviewCommitMismatch = Boolean(reviewHeadSha && currentHeadSha && reviewHeadSha.toLowerCase() !== currentHeadSha.toLowerCase());
  const reviewStaleReason: 'pr_closed' | 'newer_commit' | 'newer_revision' | 'revising' | null = !review ? null
    : (isMerged || isClosed) ? 'pr_closed'
      : reviewCommitMismatch ? 'newer_commit'
        : devCompletedNewerThanReview ? 'newer_revision'
          : (dev && activeDevStates.has(devStatus) && devTime >= reviewTime) ? 'revising'
            : null;
  const reviewStale = reviewStaleReason !== null;

  const rawDiffCount = dev?.diff_files_count ?? review?.diff_files_count ?? null;
  const diffFilesCount = rawDiffCount !== null && rawDiffCount !== undefined && Number.isSafeInteger(Number(rawDiffCount))
    ? Number(rawDiffCount)
    : null;
  const workflowsTouched = Number(dev?.workflows_touched ?? 0) === 1 || Number(review?.workflows_touched ?? 0) === 1;
  const deliveredAt = (dev?.delivered_at ? String(dev.delivered_at) : null)
    || (dev && doneStates.has(devStatus) ? devTime : null)
    || (botPr?.head_updated_at ? String(botPr.head_updated_at) : null)
    || (obj.last_seen ? String(obj.last_seen) : null);

  let status: PrProgressStatus = isDraft ? 'draft' : 'pending';
  let reason = isDraft ? '草稿 PR，bot 默认不触发自动检视' : '等待 AI 检视';
  let nextStep: string | null = null;

  if (isMerged) {
    status = 'merged';
    reason = botPr ? '已由 bot 交付并合入' : 'PR 已合入';
    nextStep = null;
  } else if (isClosed) {
    status = 'closed_unmerged';
    reason = 'PR 已关闭，未合入';
    nextStep = null;
  } else if (dev && activeDevStates.has(devStatus)) {
    status = 'revising';
    const stageText = devStateNames[devStatus] || devStatus;
    const ciLabel = checks && checks.failed > 0 ? checkSummaryLabel(checks) : '';
    reason = ciLabel ? `正在跟进修改 PR（${stageText}，${ciLabel}）` : `正在跟进修改 PR（${stageText}）`;
  } else if (review && activeReviewStates.has(reviewStatus)) {
    status = 'reviewing';
    reason = '正在检视 PR 改动与测试证据';
  } else if (devBlocked && dev && !reviewNewerThanDev) {
    status = 'needs_attention';
    const cause = explainFailure(dev.error_code, devStatus);
    const stLabel = blockedStatusCaption(devStatus);
    reason = cause?.label || (stLabel ? `PR 跟进修改受阻（${stLabel}）` : 'PR 跟进修改受阻');
    nextStep = cause?.action || '打开跟进任务查看原因并决定是否重试';
  } else if (reviewBlocked && review && !(dev && doneStates.has(devStatus) && devNewerThanReview)) {
    status = 'needs_attention';
    const cause = explainFailure(review.error_code, reviewStatus);
    const stLabel = blockedStatusCaption(reviewStatus);
    reason = cause?.label || (stLabel ? `PR 检视受阻（${stLabel}）` : 'PR 检视受阻');
    nextStep = cause?.action || '打开检视任务查看原因并处理';
  } else if (!isClosed && !isDraft && checks && checks.failed > 0) {
    status = 'needs_attention';
    const preview = failedChecksPreview(checks);
    reason = preview
      ? `必需检查存在 ${checks.failed} 项失败（共 ${checks.total} 项）：${preview}`
      : `必需检查存在 ${checks.failed} 项失败（共 ${checks.total} 项）`;
    nextStep = botPr ? '查看失败日志，可由维护者处理或指示 bot 继续修复' : '查看 GitHub Actions 失败检查并推送修复提交';
  } else if (reviewNeedsHuman && review && !reviewStale) {
    status = 'needs_attention';
    const humanAction = review.human_action ? clip(review.human_action, 220) : '';
    const rec = review.recommendation ? clip(review.recommendation, 220) : '';
    reason = humanAction || rec || 'PR 检视指出需要人工决定或补充说明';
    nextStep = '在 PR 中确认方案或处理检视意见';
  } else if (isDraft) {
    status = 'draft';
    if (devCompletedNewerThanReview) {
      reason = '草稿 PR，已完成跟进修改，转为 Ready for review 后将重新检视';
    } else if (review && doneStates.has(reviewStatus) && !reviewStale) {
      const rec = review.recommendation ? clip(review.recommendation, 200) : '';
      const ciLabel = checkSummaryLabel(checks);
      reason = rec
        ? (ciLabel ? `${rec}（${ciLabel}）` : rec)
        : (ciLabel ? `已完成检视（${ciLabel}）` : '已完成检视');
      nextStep = '草稿 PR 转为 Ready for review 后将按最新提交继续检视';
    } else {
      reason = '草稿 PR，bot 默认不触发自动检视';
    }
  } else if (!isClosed && !!botPr) {
    // Open, non-draft Bot PR with no active task, no failure/blocker, no failed CI, and no pending human decision
    // is explicitly ready for human review & merge (instead of falling into "pending" AI review).
    status = 'ready_for_human_review';
    const ciLabel = checkSummaryLabel(checks);
    const notes: string[] = [];
    if (workflowsTouched) notes.push('含 CI 改动 · 须人工合入');
    if (ciLabel) notes.push(ciLabel);
    if (review && doneStates.has(reviewStatus) && !reviewStale && review.recommendation) {
      const rec = clip(review.recommendation, 180);
      reason = notes.length ? `${rec}（${notes.join('，')}）` : rec;
    } else if (intakeDispatch && (String(intakeDispatch.state) === 'filtered' || String(intakeDispatch.decision) === 'ignore') && intakeDispatch.reason) {
      const noteText = [clip(intakeDispatch.reason, 120), ...notes].join('，');
      reason = `已由 bot 交付，待人工检视（${noteText}）`;
    } else if (dev && devStatus === 'cancelled' && autoStopCodes.has(String(dev.error_code ?? ''))) {
      const cancelNote = String(dev.error_code ?? '') === 'user_cancel'
        ? '跟进任务已由人工取消'
        : String(dev.error_code ?? '') === 'manager_cancel'
          ? '跟进任务已由项目 Manager 取消'
          : '跟进任务已自动停止';
      reason = notes.length ? `${cancelNote}，待人工检视（${notes.join('，')}）` : `${cancelNote}，待人工检视`;
    } else {
      reason = notes.length ? `已由 bot 交付，待人工检视与合入（${notes.join('，')}）` : '已由 bot 交付，待人工检视与合入';
    }
    nextStep = workflowsTouched
      ? '该 PR 修改了 .github/workflows/，请人工检视并在 GitHub 合入'
      : '前往 GitHub 检视改动并决定是否合入';
  } else if (devCompletedNewerThanReview) {
    status = 'pending';
    const ciLabel = checkSummaryLabel(checks);
    reason = ciLabel ? `已完成跟进修改，等待重新检视（${ciLabel}）` : '已完成跟进修改，等待重新检视';
  } else if (review && doneStates.has(reviewStatus) && reviewCommitMismatch) {
    status = 'pending';
    const ciLabel = checkSummaryLabel(checks);
    const shortSha = currentHeadSha!.slice(0, 7);
    reason = ciLabel ? `已推送新提交（${shortSha}），等待重新检视（${ciLabel}）` : `已推送新提交（${shortSha}），等待重新检视`;
  } else if (review && doneStates.has(reviewStatus)) {
    status = 'reviewed';
    const rec = review.recommendation ? clip(review.recommendation, 200) : '';
    const ciLabel = checkSummaryLabel(checks);
    reason = rec
      ? (ciLabel ? `${rec}（${ciLabel}）` : rec)
      : (ciLabel ? `已完成检视（${ciLabel}）` : '已完成检视');
  } else if (dev && devStatus === 'cancelled' && autoStopCodes.has(String(dev.error_code ?? ''))) {
    status = 'pending';
    reason = String(dev.error_code ?? '') === 'user_cancel'
      ? '跟进任务已由人工取消'
      : String(dev.error_code ?? '') === 'manager_cancel'
        ? '跟进任务已由项目 Manager 取消'
        : String(dev.error_code ?? '') === 'bot_pr_closed'
          ? 'bot PR 已关闭，跟进任务已自动取消'
          : '跟进任务已自动停止';
  } else if (intakeDispatch && String(intakeDispatch.state) === 'filtered') {
    status = 'pending';
    reason = clip(intakeDispatch.reason, 220) || '事件被项目过滤，未启动检视';
  } else if (intakeDispatch && String(intakeDispatch.decision) === 'ignore') {
    status = 'pending';
    reason = clip(intakeDispatch.reason, 220) || 'Manager 暂未启动检视';
  }

  const humanDecision = (isMerged || isClosed)
    ? null
    : reviewNeedsHuman && review && !reviewStale
      ? synthesizeHumanDecision({
          humanDecisionJson: review.human_decision_json,
          conclusion: review.conclusion,
          humanAction: review.human_action,
          recommendation: review.recommendation,
          sourceUrl: prUrl,
        })
      : devBlocked && dev && ['needs_help', 'needs_replan'].includes(devStatus)
        ? synthesizeHumanDecision({
            humanDecisionJson: dev.human_decision_json,
            humanAction: dev.human_action,
            recommendation: dev.recommendation,
            taskStatus: devStatus,
            taskSummary: dev.summary,
            sourceUrl: prUrl,
          })
        : null;

  const lastActivity = [obj.last_seen, mergedAt, closedAt, reviewTime, devTime, governingDispatch?.decided_at || governingDispatch?.created_at]
    .filter((v): v is string => typeof v === 'string' && !!v)
    .sort()
    .at(-1) || String(obj.last_seen || '');

  return {
    repository_id: repoId,
    full_name: fullName,
    number,
    title: obj.title ? String(obj.title) : null,
    url: prUrl,
    github_state: isClosed ? 'closed' : (obj.github_state ? String(obj.github_state) : 'open'),
    merged: isMerged,
    merged_at: mergedAt,
    closed_at: closedAt,
    head_sha: currentHeadSha,
    draft: isDraft,
    status,
    reason,
    next_step: nextStep,
    last_activity: lastActivity,
    is_bot_pr: !!botPr,
    diff_files_count: diffFilesCount,
    workflows_touched: workflowsTouched,
    delivered_at: deliveredAt,
    human_decision: humanDecision as unknown as Json,
    bot_pr: botPr
      ? {
          branch: botPr.branch,
          sha: botPr.sha,
          revisions: botPr.revisions,
          source_issue_number: botPr.source_issue_number,
          source_issue_url: sourceIssueUrl,
        }
      : null,
    checks,
    review: review
      ? {
          task_id: String(review.task_id),
          status: reviewStatus,
          conclusion: review.conclusion ? String(review.conclusion) : null,
          recommendation: review.recommendation ? String(review.recommendation) : null,
          human_action: review.human_action ? String(review.human_action) : null,
          head_sha: reviewHeadSha,
          stale: reviewStale,
          stale_reason: reviewStaleReason,
          current_head_sha: currentHeadSha,
          findings_count: Number(review.findings_count ?? 0),
          actionable_findings_count: Number(review.actionable_findings_count ?? 0),
          updated_at: String(review.updated_at || review.created_at),
        }
      : null,
    development: dev
      ? {
          task_id: String(dev.task_id),
          status: devStatus,
          error_code: dev.error_code ? String(dev.error_code) : null,
          no_changes: Number(dev.no_changes) === 1,
          summary: dev.summary ? String(dev.summary) : null,
          diff_files_count: dev.diff_files_count !== undefined && dev.diff_files_count !== null ? Number(dev.diff_files_count) : null,
          workflows_touched: Number(dev.workflows_touched ?? 0) === 1,
          delivered_at: dev.delivered_at ? String(dev.delivered_at) : null,
          updated_at: String(dev.updated_at || dev.created_at),
        }
      : null,
    dispatch: governingDispatch
      ? {
          event_id: String(governingDispatch.id),
          type: String(governingDispatch.type),
          state: String(governingDispatch.state),
          decision: governingDispatch.decision ? String(governingDispatch.decision) : null,
          reason: governingDispatch.reason ? String(governingDispatch.reason) : null,
          decided_at: governingDispatch.decided_at ? String(governingDispatch.decided_at) : String(governingDispatch.created_at),
        }
      : null,
  };
}

export async function loadPrContextMaps(store: Store, objects: Row[]) {
  const sql = store.pg.sql, keys = objectKeys(objects);
  const botPrMap = new Map<string, BotPrInfo>();
  const checksByPr = new Map<string, CheckSummary>();
  const lifecycleByPr = new Map<string, PrLifecycleInfo>();
  const [{ review: latestReview, development: latestDev }, dispatch, botRows, lifecycleRows, linkRows] = await Promise.all([
    latestBoardTasks(sql, 'board_pr_tasks', keys),
    latestDispatch(sql, 'pr', keys, ['pull_request.opened', 'pull_request.reopened', 'pull_request.ready_for_review', 'pull_request.synchronize']),
    // The bot's own PRs among the objects, with the Issue the development that opened each worked on and that task's state.
    keys.repos.length ? sql`SELECT p.repository_id, p.number, p.branch, p.sha, p.revisions, p.source_task_id, it.object_number AS source_issue_number,
        it.task_id AS source_it_task_id, it.status AS source_it_status, it.error_code AS source_it_error_code,
        it.no_changes AS source_it_no_changes, it.summary AS source_it_summary, it.created_at AS source_it_created_at,
        ps.head_sha AS state_head_sha, ps.updated_at AS state_updated_at, ps.head_updated_at,
        it.diff_files_count AS source_it_diff_files_count,
        it.workflows_touched AS source_it_workflows_touched,
        it.delivered_at AS source_it_delivered_at,
        it.human_action AS source_it_human_action,
        it.human_decision_json AS source_it_human_decision_json,
        it.updated_at AS source_it_updated_at
      FROM bot_pull_requests p
      JOIN unnest(${keys.repos}::text[], ${keys.numbers}::bigint[]) AS k(r, n) ON p.repository_id=k.r AND p.number=k.n
      LEFT JOIN bot_pr_states ps ON ps.repository_id=p.repository_id AND ps.number=p.number
      LEFT JOIN board_issue_tasks it ON it.task_id=p.source_task_id AND it.role_kind='development'` : Promise.resolve([]),
    keys.repos.length ? sql`SELECT m.repository_id, m.pr_number, m.state, m.merged_at, m.closed_at, m.head_sha, m.updated_at
      FROM pr_lifecycle_metrics m
      JOIN unnest(${keys.repos}::text[], ${keys.numbers}::integer[]) AS k(r, n) ON m.repository_id=k.r AND m.pr_number=k.n` : Promise.resolve([]),
    keys.repos.length ? sql`SELECT DISTINCT ON (l.repository_id, l.pr_number) l.repository_id, l.pr_number, l.state, l.head_sha, l.last_seen_at
      FROM pull_request_links l
      JOIN unnest(${keys.repos}::text[], ${keys.numbers}::bigint[]) AS k(r, n) ON l.repository_id=k.r AND l.pr_number=k.n
      ORDER BY l.repository_id, l.pr_number, CASE l.state WHEN 'merged' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END, l.last_seen_at DESC` : Promise.resolve([]),
  ]);

  for (const r of oldRows(lifecycleRows)) {
    const key = `${r.repository_id}:${r.pr_number}`;
    const state = r.state === 'merged' ? 'merged' : r.state === 'closed' ? 'closed' : r.state === 'open' ? 'open' : null;
    const mergedAt = r.merged_at ? String(r.merged_at) : null;
    const closedAt = r.closed_at ? String(r.closed_at) : null;
    lifecycleByPr.set(key, {
      state,
      merged: state === 'merged' || Boolean(mergedAt),
      merged_at: mergedAt,
      closed_at: closedAt,
      head_sha: r.head_sha ? String(r.head_sha) : null,
      updated_at: r.updated_at ? String(r.updated_at) : null,
    });
  }
  for (const r of oldRows(linkRows)) {
    const key = `${r.repository_id}:${r.pr_number}`;
    const existing = lifecycleByPr.get(key);
    const linkState = r.state === 'merged' ? 'merged' : r.state === 'closed' ? 'closed' : r.state === 'open' ? 'open' : null;
    const linkSha = r.head_sha ? String(r.head_sha) : null;
    const linkSeenAt = r.last_seen_at ? String(r.last_seen_at) : null;
    if (!existing) {
      lifecycleByPr.set(key, {
        state: linkState,
        merged: linkState === 'merged',
        merged_at: null,
        closed_at: null,
        head_sha: linkSha,
        updated_at: linkSeenAt,
      });
    } else {
      if (!existing.merged && linkState === 'merged') {
        existing.merged = true;
        existing.state = 'merged';
      }
      if (!existing.head_sha && linkSha) {
        existing.head_sha = linkSha;
        if (!existing.updated_at && linkSeenAt) existing.updated_at = linkSeenAt;
      }
    }
  }

  // Source tasks of bot PRs that the Issue projection does not hold (scheduled or manual requests): read by id below.
  const missingSourcePrsByTaskId = new Map<string, Array<{ key: string; repoId: string }>>();
  for (const r of oldRows(botRows)) {
    const key = `${r.repository_id}:${r.number}`;
    const sha = r.sha ? String(r.sha) : null;
    const sourceTaskId = r.source_task_id ? String(r.source_task_id) : null;
    botPrMap.set(key, {
      branch: r.branch ? String(r.branch) : null,
      sha,
      state_head_sha: r.state_head_sha ? String(r.state_head_sha) : null,
      state_updated_at: r.state_updated_at ? String(r.state_updated_at) : null,
      revisions: Number(r.revisions ?? 0),
      source_task_id: sourceTaskId,
      head_updated_at: r.head_updated_at ? String(r.head_updated_at) : null,
      source_issue_number: r.source_issue_number ? Number(r.source_issue_number) : null,
    });
    // The development task that opened the PR governs its status until the PR's own tasks are newer (or active).
    if (r.source_it_task_id) {
      const srcRow: Row = {
        task_id: String(r.source_it_task_id),
        repository_id: String(r.repository_id),
        status: String(r.source_it_status),
        error_code: r.source_it_error_code ?? null,
        no_changes: Number(r.source_it_no_changes ?? 0),
        summary: r.source_it_summary ?? null,
        diff_files_count: r.source_it_diff_files_count ?? null,
        workflows_touched: r.source_it_workflows_touched ?? null,
        delivered_at: r.source_it_delivered_at ?? null,
        human_action: r.source_it_human_action ?? null,
        human_decision_json: r.source_it_human_decision_json ?? null,
        created_at: String(r.source_it_created_at || ''),
        updated_at: String(r.source_it_updated_at || r.source_it_created_at || ''),
      };
      const existing = latestDev.get(key);
      if (!existing || preferSourceDevTask(srcRow, existing)) latestDev.set(key, srcRow);
    } else if (sourceTaskId) {
      const existing = latestDev.get(key);
      if (!existing || String(existing.task_id) !== sourceTaskId) {
        let list = missingSourcePrsByTaskId.get(sourceTaskId);
        if (!list) missingSourcePrsByTaskId.set(sourceTaskId, list = []);
        list.push({ key, repoId: String(r.repository_id) });
      }
    }
  }

  // One primary-key read for all of them.
  if (missingSourcePrsByTaskId.size) {
    const srcRows = oldRows(await sql`SELECT id AS task_id, repository_id, status, error_code, head_sha, summary,
        0 AS no_changes, created_at, updated_at, board_diff_count(result) AS diff_files_count,
        board_touches_workflows(result, input) AS workflows_touched,
        CASE WHEN status IN ('succeeded','completed','pr_opened') THEN updated_at END AS delivered_at
      FROM tasks WHERE id = ANY(${[...missingSourcePrsByTaskId.keys()]}::text[])`);
    for (const row of srcRows) {
      const refs = missingSourcePrsByTaskId.get(String(row.task_id));
      if (!refs) continue;
      for (const { key, repoId } of refs) {
        if (String(row.repository_id) !== repoId) continue;
        const existing = latestDev.get(key);
        if (!existing || preferSourceDevTask(row as Row, existing)) latestDev.set(key, row as Row);
      }
    }
  }

  // Use the same observed head SHA precedence for CI checks as derivePrRow uses for review freshness.
  const shaByPr = new Map<string, { repoId: string; sha: string }>();
  for (const obj of objects) {
    const repoId = String(obj.repository_id ?? '');
    const number = Number(obj.object_number);
    if (!repoId || !Number.isSafeInteger(number) || number < 1) continue;
    const key = `${repoId}:${number}`;
    if (shaByPr.has(key)) continue;
    const sha = resolveObservedPrHeadSha(
      botPrMap.get(key) ?? null,
      lifecycleByPr.get(key) ?? null,
      latestReview.get(key),
      latestDev.get(key),
    );
    if (sha) shaByPr.set(key, { repoId, sha });
  }

  const checksBySha = await checkSummaries(sql, [...new Map([...shaByPr.values()].map(p => [`${p.repoId}:${p.sha}`, p])).values()], { failedNames: true });
  for (const [key, { repoId, sha }] of shaByPr.entries()) {
    const found = checksBySha.get(`${repoId}:${sha}`);
    if (found) checksByPr.set(key, found);
  }

  return { latestReview, latestDev, botPrMap, checksByPr, lifecycleByPr, latestReviewDispatch: dispatch.review, latestIntakeDispatch: dispatch.intake };
}

function deriveWithMaps(obj: Row, maps: Awaited<ReturnType<typeof loadPrContextMaps>>): Json {
  const key = `${obj.repository_id}:${obj.object_number}`;
  return derivePrRow(
    obj,
    maps.latestReview.get(key),
    maps.latestDev.get(key),
    maps.botPrMap.get(key) ?? null,
    maps.checksByPr.get(key) ?? null,
    maps.latestReviewDispatch.get(key),
    maps.latestIntakeDispatch.get(key),
    maps.lifecycleByPr.get(key) ?? null,
  );
}

/** The PR board: every matching PR is derived (its status comes from its tasks), then a page of the filtered list. */
export async function listBoardPrs(store: Store, user: Actor, url: URL): Promise<Json> {
  const repoId = url.searchParams.get('repository_id')?.trim() || '';
  if (repoId) repository(store, user, repoId);

  const statusFilter = url.searchParams.get('status')?.trim() || 'all';
  if (!validFilters.has(statusFilter)) fail(400, 'invalid_pr_status');

  const rawClosed = url.searchParams.get('include_closed')?.trim() || '';
  if (rawClosed && !['0', '1', 'true', 'false'].includes(rawClosed)) fail(400, 'invalid_include_closed');
  const includeClosed = rawClosed === '1' || rawClosed === 'true';

  const rawBotOnly = url.searchParams.get('bot_only')?.trim() || '';
  if (rawBotOnly && !['0', '1', 'true', 'false'].includes(rawBotOnly)) fail(400, 'invalid_bot_only');
  const botOnly = rawBotOnly === '1' || rawBotOnly === 'true';

  const rawHighRiskStale = url.searchParams.get('high_risk_stale')?.trim() || '';
  if (rawHighRiskStale && !['0', '1', 'true', 'false'].includes(rawHighRiskStale)) fail(400, 'invalid_high_risk_stale');
  const highRiskStaleOnly = rawHighRiskStale === '1' || rawHighRiskStale === 'true';

  const rawConflicted = url.searchParams.get('conflicted')?.trim() || '';
  if (rawConflicted && !['0', '1', 'true', 'false'].includes(rawConflicted)) fail(400, 'invalid_conflicted');
  const conflictedOnly = rawConflicted === '1' || rawConflicted === 'true';

  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  const limit = Number(url.searchParams.get('limit') || 20);
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    fail(400, 'invalid_pagination');
  }

  const objects = await boardObjects(store, user, 'pr', { repoId, includeClosed, q });
  // Backfilled PRs may predate the board projections. Apply the same visibility and search constraints to both.
  const sql = store.pg.sql;
  const numMatch = /^#?([1-9]\d*)$/.exec(q);
  const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  const search = !q ? sql`true`
    : numMatch && Number.isSafeInteger(Number(numMatch[1])) ? sql`(m.pr_number=${Number(numMatch[1])} OR m.title ILIKE ${pattern})`
      : sql`m.title ILIKE ${pattern}`;
  const metricRows = oldRows(await sql`SELECT m.repository_id, m.pr_number, m.title, m.state, m.is_draft, m.updated_at,
    m.created_at, m.ready_for_review_at, m.merged_at, m.closed_at, m.is_high_risk, m.high_risk_reasons, m.mergeable_state,
    m.target_is_default_branch, m.formal_non_author_approved, m.reverted_by_pr_number, h.high_risk_sla_hours, r.full_name
    FROM pr_lifecycle_metrics m JOIN repositories r ON r.id=m.repository_id
    LEFT JOIN repository_delivery_health h ON h.repository_id=m.repository_id
    WHERE ${pgScope(sql, user, 'm.repository_id')} AND ${repoId ? sql`m.repository_id=${repoId}` : sql`true`}
      AND ${includeClosed ? sql`true` : sql`m.state='open'`} AND ${search}`) as Row[];
  const metricByKey = new Map<string, Row>();
  const seenKeys = new Set(objects.map(o => `${o.repository_id}:${o.object_number}`));
  for (const m of metricRows) {
    const key = `${m.repository_id}:${m.pr_number}`;
    metricByKey.set(key, m);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      objects.push({
        repository_id: m.repository_id,
        object_number: m.pr_number,
        title: m.title,
        github_state: m.state === 'open' ? 'open' : 'closed',
        draft: m.is_draft,
        last_seen: m.updated_at || m.created_at,
        full_name: m.full_name,
      });
    }
  }

  const nowMs = Date.now();
  const maps = await loadPrContextMaps(store, objects);
  const allDerived = objects.map((obj): Json => {
    const derived = deriveWithMaps(obj, maps);
    const metric = metricByKey.get(`${obj.repository_id}:${obj.object_number}`);
    if (metric) {
      const slaHours = Number(metric.high_risk_sla_hours ?? DEFAULT_HIGH_RISK_SLA_HOURS);
      const readyIso = (typeof metric.ready_for_review_at === 'string' && metric.ready_for_review_at)
        ? metric.ready_for_review_at
        : String(metric.created_at || '');
      const readyMs = Date.parse(readyIso);
      const endMs = String(metric.state) === 'open'
        ? nowMs
        : Date.parse(String(metric.merged_at || metric.closed_at || metric.updated_at || readyIso));
      const ageHours = Number.isFinite(readyMs) && Number.isFinite(endMs)
        ? Number(Math.max(0, (endMs - readyMs) / 3_600_000).toFixed(1))
        : 0;
      const isHighRisk = Number(metric.is_high_risk) === 1;
      const isOpenNonDraft = String(metric.state) === 'open' && Number(metric.is_draft) === 0;
      const mergeableState = String(metric.mergeable_state || 'unknown');
      const hasConflict = isOpenNonDraft && mergeableState === 'dirty';
      const highRiskStale = isOpenNonDraft && isHighRisk && ageHours > slaHours;
      return {
        ...derived,
        is_high_risk: isHighRisk,
        high_risk_stale: highRiskStale,
        high_risk_sla_hours: slaHours,
        high_risk_reasons: safeJsonArray(metric.high_risk_reasons),
        age_hours: ageHours,
        mergeable_state: mergeableState,
        has_conflict: hasConflict,
        target_is_default_branch: Number(metric.target_is_default_branch) === 1,
        formal_non_author_approved: Number(metric.formal_non_author_approved) === 1,
        reverted_by_pr_number: metric.reverted_by_pr_number == null ? null : Number(metric.reverted_by_pr_number),
      };
    }
    return {
      ...derived,
      is_high_risk: false,
      high_risk_stale: false,
      high_risk_sla_hours: null,
      high_risk_reasons: [],
      age_hours: null,
      mergeable_state: 'unknown',
      has_conflict: false,
      target_is_default_branch: true,
      formal_non_author_approved: false,
      reverted_by_pr_number: null,
    };
  });

  const visibleDerived = includeClosed
    ? allDerived
    : allDerived.filter(item => item.status !== 'merged' && item.status !== 'closed_unmerged');
  const botScoped = botOnly ? visibleDerived.filter(item => item.is_bot_pr === true) : visibleDerived;
  const counts: Record<string, number> = {
    all: 0,
    needs_attention: 0,
    revising: 0,
    reviewing: 0,
    ready_for_human_review: 0,
    reviewed: 0,
    draft: 0,
    pending: 0,
    merged: 0,
    closed_unmerged: 0,
    high_risk_stale: botScoped.filter(item => item.high_risk_stale === true).length,
    conflicted: botScoped.filter(item => item.has_conflict === true).length,
    bot_pr: visibleDerived.filter(item => item.is_bot_pr === true).length,
  };
  for (const item of botScoped) {
    const st = String(item.status) as PrProgressStatus;
    counts.all = (counts.all ?? 0) + 1;
    counts[st] = (counts[st] ?? 0) + 1;
  }

  botScoped.sort((a, b) => String(b.last_activity || '').localeCompare(String(a.last_activity || '')) || Number(b.number) - Number(a.number));
  let filtered = statusFilter === 'all' ? botScoped : botScoped.filter(item => item.status === statusFilter);
  if (highRiskStaleOnly) filtered = filtered.filter(item => item.high_risk_stale === true);
  if (conflictedOnly) filtered = filtered.filter(item => item.has_conflict === true);
  const page = filtered.slice(offset, offset + limit);

  return {
    prs: page,
    counts,
    total: filtered.length,
    has_more: offset + page.length < filtered.length,
    limit,
    offset,
    sampled_at: new Date().toISOString(),
  };
}

export async function boardPrDetail(store: Store, user: Actor, repoId: string, prNumber: number): Promise<Json> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) fail(400, 'invalid_object_number');
  repository(store, user, repoId);
  const obj = await boardObject(store, 'pr', repoId, prNumber);
  if (!obj) return fail(404, 'board_pr_not_found');
  const maps = await loadPrContextMaps(store, [obj]);
  const botPr = maps.botPrMap.get(`${repoId}:${prNumber}`) ?? null;
  const pr = deriveWithMaps(obj, maps);
  type Task = { id: string; created_at: string; updated_at: string } & Record<string, unknown>;
  const [history, linkedIssues] = await Promise.all([
    boardDetailHistory(store, 'pr', repoId, prNumber) as Promise<Json & { tasks: Task[]; tasks_total: number }>,
    pullRequestLinkedIssuesForDetail(store, repoId, prNumber, String(obj.full_name || ''), botPr?.source_issue_number ?? null),
  ]);
  // A bot PR's source task (often an Issue task kept alive for the PR's follow-up rounds) is part of its chain, though
  // it is not one of the PR's own tasks.
  if (botPr?.source_task_id) {
    const srcTask = oldRows(await store.pg.sql`SELECT id, repository_id, kind, status, summary, head_sha, error_code, object_number, target_type, created_at, updated_at
      FROM tasks WHERE id=${botPr.source_task_id}`)[0];
    if (srcTask && String(srcTask.repository_id) === repoId) {
      const srcKind = String(srcTask.kind || '');
      const ownTask = Number(srcTask.object_number) === prNumber && (['review.pr', 'development.pr', 'workflow.pr'].includes(srcKind)
        || (srcKind === 'task.request' && String(srcTask.target_type || '') === 'pr'));
      if (!ownTask) {
        const tasks = history.tasks;
        const tasksTotal = Number(history.tasks_total) + 1;
        if (!tasks.some(t => t.id === String(srcTask.id))) {
          tasks.push({
            id: String(srcTask.id),
            kind: srcKind,
            role_kind: 'development',
            status: String(srcTask.status),
            summary: srcTask.summary ? String(srcTask.summary) : null,
            head_sha: srcTask.head_sha ? String(srcTask.head_sha) : null,
            object_number: srcTask.object_number == null ? null : Number(srcTask.object_number),
            error_code: srcTask.error_code ? String(srcTask.error_code) : null,
            error_cause: explainFailure(srcTask.error_code as string | null, String(srcTask.status)),
            created_at: String(srcTask.created_at),
            updated_at: String(srcTask.updated_at || srcTask.created_at),
          });
          tasks.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at));
          if (tasks.length > 20) tasks.length = 20;
        }
        history.tasks_total = tasksTotal;
        history.tasks_truncated = tasksTotal > tasks.length;
      }
    }
  }
  // The PR's own thread may have no summary yet while the Issue that opened it has one.
  if (!history.thread_summary && botPr?.source_issue_number)
    history.thread_summary = (await readDispatchThread(store, `${repoId}:issue:${botPr.source_issue_number}`, repoId)).summary;
  return { pr, linked_issues: linkedIssues as unknown as Json[], ...history };
}
