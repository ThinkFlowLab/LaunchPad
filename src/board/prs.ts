import type { Store, Row } from '../storage/database.js';
import type { ReadStore } from '../storage/sql-telemetry.js';
import { type Actor, repository, scope } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { explainFailure } from '../agent/failures.js';
import { readDispatchThread } from '../dispatch/threads.js';
import { synthesizeHumanDecision } from './decision.js';
import { readDeliveryHealthRow, safeJsonArray } from '../pr-metrics/storage.js';

export type PrProgressStatus =
  | 'needs_attention'
  | 'ready_for_human_review'
  | 'revising'
  | 'reviewing'
  | 'reviewed'
  | 'draft'
  | 'pending';

export const prProgressStatuses: { id: PrProgressStatus; name: string; tone: string }[] = [
  { id: 'needs_attention', name: '需人工处理', tone: 'danger' },
  { id: 'ready_for_human_review', name: '待人工检视', tone: 'warning' },
  { id: 'revising', name: '跟进修改中', tone: 'info' },
  { id: 'reviewing', name: '检视中', tone: 'info' },
  { id: 'reviewed', name: '已检视', tone: 'success' },
  { id: 'draft', name: '草稿', tone: 'neutral' },
  { id: 'pending', name: '待检视', tone: 'neutral' },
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

export interface CheckSummary {
  total: number;
  passed: number;
  failed: number;
  running: number;
  failed_names: string[];
}

export interface BotPrInfo {
  branch: string | null;
  sha: string | null;
  revisions: number;
  source_task_id: string | null;
  source_issue_number: number | null;
  head_updated_at?: string | null;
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
): Json {
  const repoId = String(obj.repository_id);
  const fullName = String(obj.full_name || '');
  const number = Number(obj.object_number);
  const prUrl = /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${number}` : null;
  const sourceIssueUrl = botPr?.source_issue_number && /^[\w.-]+\/[\w.-]+$/.test(fullName)
    ? `https://github.com/${fullName}/issues/${botPr.source_issue_number}`
    : null;
  const isDraft = Number(obj.draft) === 1;
  const isClosed = String(obj.github_state || 'open') === 'closed';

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

  if (dev && activeDevStates.has(devStatus)) {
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
    reason = cause?.label || `PR 跟进修改受阻（${devStatus}）`;
    nextStep = cause?.action || '打开跟进任务查看原因并决定是否重试';
  } else if (reviewBlocked && review && !(dev && doneStates.has(devStatus) && devNewerThanReview)) {
    status = 'needs_attention';
    const cause = explainFailure(review.error_code, reviewStatus);
    reason = cause?.label || `PR 检视受阻（${reviewStatus}）`;
    nextStep = cause?.action || '打开检视任务查看原因并处理';
  } else if (!isClosed && !isDraft && checks && checks.failed > 0) {
    status = 'needs_attention';
    const preview = failedChecksPreview(checks);
    reason = preview
      ? `必需检查存在 ${checks.failed} 项失败（共 ${checks.total} 项）：${preview}`
      : `必需检查存在 ${checks.failed} 项失败（共 ${checks.total} 项）`;
    nextStep = botPr ? '查看失败日志，可由维护者处理或指示 bot 继续修复' : '查看 GitHub Actions 失败检查并推送修复提交';
  } else if (reviewNeedsHuman && review && !devCompletedNewerThanReview) {
    status = 'needs_attention';
    const humanAction = review.human_action ? clip(review.human_action, 220) : '';
    const rec = review.recommendation ? clip(review.recommendation, 220) : '';
    reason = humanAction || rec || 'PR 检视指出需要人工决定或补充说明';
    nextStep = '在 PR 中确认方案或处理检视意见';
  } else if (isDraft) {
    status = 'draft';
    if (devCompletedNewerThanReview) {
      reason = '草稿 PR，已完成跟进修改，转为 Ready for review 后将重新检视';
    } else if (review && doneStates.has(reviewStatus)) {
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
    if (review && doneStates.has(reviewStatus) && review.recommendation) {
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

  const humanDecision = reviewNeedsHuman && review && !devCompletedNewerThanReview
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

  const lastActivity = [obj.last_seen, reviewTime, devTime, governingDispatch?.decided_at || governingDispatch?.created_at]
    .filter((v): v is string => typeof v === 'string' && !!v)
    .sort()
    .at(-1) || String(obj.last_seen || '');

  return {
    repository_id: repoId,
    full_name: fullName,
    number,
    title: obj.title ? String(obj.title) : null,
    url: prUrl,
    github_state: obj.github_state ? String(obj.github_state) : 'open',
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

const sqlInChunkSize = 500;
function chunkArray<T>(items: T[], size = sqlInChunkSize): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function groupObjectNumbersByRepo(objects: Row[]): Map<string, number[]> {
  const byRepo = new Map<string, number[]>();
  const seen = new Map<string, Set<number>>();
  for (const obj of objects) {
    const repoId = String(obj.repository_id ?? '');
    const num = Number(obj.object_number);
    if (!repoId || !Number.isSafeInteger(num) || num < 1) continue;
    let nums = seen.get(repoId);
    if (!nums) seen.set(repoId, nums = new Set());
    if (nums.has(num)) continue;
    nums.add(num);
    let list = byRepo.get(repoId);
    if (!list) byRepo.set(repoId, list = []);
    list.push(num);
  }
  return byRepo;
}

export function loadPrContextMaps(store: ReadStore, objects: Row[]) {
  const numbersByRepo = groupObjectNumbersByRepo(objects);
  const latestReview = new Map<string, Row>();
  const latestDev = new Map<string, Row>();
  const botPrMap = new Map<string, BotPrInfo>();
  const checksByPr = new Map<string, CheckSummary>();
  const latestReviewDispatch = new Map<string, Row>();
  const latestIntakeDispatch = new Map<string, Row>();
  if (!numbersByRepo.size) return { latestReview, latestDev, botPrMap, checksByPr, latestReviewDispatch, latestIntakeDispatch };

  if (store.hasTable('board_pr_tasks')) {
    for (const [repoId, nums] of numbersByRepo.entries()) {
      for (const batch of chunkArray(nums)) {
        const numMarks = batch.map(() => '?').join(',');
        const taskRows = store.all(
          `SELECT * FROM (
             SELECT t.*, row_number() OVER (
               PARTITION BY t.repository_id, t.object_number, t.role_kind
               ORDER BY t.updated_at DESC, t.created_at DESC, t.rowid DESC
             ) AS rn
             FROM board_pr_tasks t
             WHERE t.repository_id=? AND t.object_number IN (${numMarks})
           ) WHERE rn=1`,
          repoId,
          ...batch,
        );
        for (const row of taskRows) {
          const key = `${row.repository_id}:${row.object_number}`;
          if (row.role_kind === 'review') latestReview.set(key, row);
          else if (row.role_kind === 'development') latestDev.set(key, row);
        }
      }
    }
  }

  const shaByPr = new Map<string, { repoId: string; sha: string }>();
  const missingSourcePrsByTaskId = new Map<string, Array<{ key: string; repoId: string }>>();
  if (store.hasTable('bot_pull_requests')) {
    const hasIssueTasks = store.hasTable('board_issue_tasks');
    const hasPrStates = store.hasTable('bot_pr_states');
    for (const [repoId, nums] of numbersByRepo.entries()) {
      for (const batch of chunkArray(nums)) {
        const numMarks = batch.map(() => '?').join(',');
        const botRows = store.all(
          hasIssueTasks
            ? `SELECT p.repository_id, p.number, p.branch, p.sha, p.revisions, p.source_task_id,
                      ${hasPrStates ? 'ps.head_updated_at' : 'NULL'} AS head_updated_at,
                      it.object_number AS source_issue_number,
                      it.task_id AS source_it_task_id, it.status AS source_it_status,
                      it.error_code AS source_it_error_code, it.no_changes AS source_it_no_changes,
                      it.diff_files_count AS source_it_diff_files_count,
                      it.workflows_touched AS source_it_workflows_touched,
                      it.delivered_at AS source_it_delivered_at,
                      it.human_action AS source_it_human_action,
                      it.human_decision_json AS source_it_human_decision_json,
                      it.summary AS source_it_summary, it.created_at AS source_it_created_at,
                      it.updated_at AS source_it_updated_at
               FROM bot_pull_requests p
               ${hasPrStates ? 'LEFT JOIN bot_pr_states ps ON ps.repository_id=p.repository_id AND ps.number=p.number' : ''}
               LEFT JOIN board_issue_tasks it ON it.task_id=p.source_task_id AND it.role_kind='development'
               WHERE p.repository_id=? AND p.number IN (${numMarks})`
            : `SELECT p.repository_id, p.number, p.branch, p.sha, p.revisions, p.source_task_id,
                      ${hasPrStates ? 'ps.head_updated_at' : 'NULL'} AS head_updated_at,
                      NULL AS source_issue_number,
                      NULL AS source_it_task_id, NULL AS source_it_status,
                      NULL AS source_it_error_code, NULL AS source_it_no_changes,
                      NULL AS source_it_diff_files_count,
                      0 AS source_it_workflows_touched,
                      NULL AS source_it_delivered_at,
                      NULL AS source_it_human_action,
                      NULL AS source_it_human_decision_json,
                      NULL AS source_it_summary, NULL AS source_it_created_at,
                      NULL AS source_it_updated_at
               FROM bot_pull_requests p
               ${hasPrStates ? 'LEFT JOIN bot_pr_states ps ON ps.repository_id=p.repository_id AND ps.number=p.number' : ''}
               WHERE p.repository_id=? AND p.number IN (${numMarks})`,
          repoId,
          ...batch,
        );
        for (const r of botRows) {
          const key = `${r.repository_id}:${r.number}`;
          const sha = r.sha ? String(r.sha) : null;
          const sourceTaskId = r.source_task_id ? String(r.source_task_id) : null;
          botPrMap.set(key, {
            branch: r.branch ? String(r.branch) : null,
            sha,
            revisions: Number(r.revisions ?? 0),
            source_task_id: sourceTaskId,
            source_issue_number: r.source_issue_number ? Number(r.source_issue_number) : null,
            head_updated_at: r.head_updated_at ? String(r.head_updated_at) : null,
          });
          if (sha) shaByPr.set(key, { repoId: String(r.repository_id), sha });
          if (r.source_it_task_id) {
            const srcRow: Row = {
              task_id: String(r.source_it_task_id),
              repository_id: String(r.repository_id),
              status: String(r.source_it_status),
              error_code: r.source_it_error_code ?? null,
              no_changes: Number(r.source_it_no_changes ?? 0),
              diff_files_count: r.source_it_diff_files_count ?? null,
              workflows_touched: Number(r.source_it_workflows_touched ?? 0),
              delivered_at: r.source_it_delivered_at ?? null,
              human_action: r.source_it_human_action ?? null,
              human_decision_json: r.source_it_human_decision_json ?? null,
              summary: r.source_it_summary ?? null,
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
      }
    }
  }

  // Fallback PK lookup for Bot PR source tasks that are not projected into board_issue_tasks (e.g. scheduled/manual requests).
  if (missingSourcePrsByTaskId.size) {
    for (const batch of chunkArray([...missingSourcePrsByTaskId.keys()])) {
      const idMarks = batch.map(() => '?').join(',');
      const srcRows = store.all(
        `SELECT id AS task_id, repository_id, status, error_code, head_sha, summary,
                0 AS no_changes,
                CASE WHEN json_valid(result) THEN coalesce(
                  CASE WHEN typeof(json_extract(result,'$.diff_files_count'))='integer' THEN json_extract(result,'$.diff_files_count') END,
                  CASE WHEN typeof(json_extract(result,'$.changed_files_count'))='integer' THEN json_extract(result,'$.changed_files_count') END
                ) END AS diff_files_count,
                CASE WHEN json_valid(result) AND (
                  json_extract(result,'$.workflows_touched')=1
                  OR json_extract(result,'$.workflows_touched')='true'
                  OR (json_type(result,'$.workflow_files')='array' AND json_array_length(result,'$.workflow_files')>0)
                ) THEN 1 ELSE 0 END AS workflows_touched,
                CASE WHEN status IN ('succeeded','completed','pr_opened') THEN coalesce(nullif(updated_at,''), created_at) END AS delivered_at,
                created_at, coalesce(nullif(updated_at,''), created_at) AS updated_at
         FROM tasks
         WHERE id IN (${idMarks})`,
        ...batch,
      );
      for (const row of srcRows) {
        const refs = missingSourcePrsByTaskId.get(String(row.task_id));
        if (!refs) continue;
        for (const { key, repoId } of refs) {
          if (String(row.repository_id) !== repoId) continue;
          const existing = latestDev.get(key);
          if (!existing || preferSourceDevTask(row, existing)) latestDev.set(key, row);
        }
      }
    }
  }

  // Fallback head SHA from the newest PR review/dev task (by updated_at, review wins ties) when not a bot PR
  const taskKeys = new Set([...latestDev.keys(), ...latestReview.keys()]);
  for (const key of taskKeys) {
    if (shaByPr.has(key)) continue;
    const rev = latestReview.get(key);
    const dev = latestDev.get(key);
    const revSha = rev && typeof rev.head_sha === 'string' && rev.head_sha ? rev.head_sha : null;
    const devSha = dev && typeof dev.head_sha === 'string' && dev.head_sha ? dev.head_sha : null;
    if (!revSha && !devSha) continue;
    const revTime = rev ? String(rev.updated_at || rev.created_at || '') : '';
    const devTime = dev ? String(dev.updated_at || dev.created_at || '') : '';
    const chosen = revSha && devSha ? (revTime >= devTime ? rev : dev) : (revSha ? rev : dev);
    if (chosen && typeof chosen.head_sha === 'string' && chosen.head_sha) {
      shaByPr.set(key, { repoId: String(chosen.repository_id), sha: chosen.head_sha });
    }
  }

  if (shaByPr.size && store.hasTable('commit_checks')) {
    const shasByRepo = new Map<string, Set<string>>();
    for (const { repoId, sha } of shaByPr.values()) {
      let set = shasByRepo.get(repoId);
      if (!set) shasByRepo.set(repoId, set = new Set());
      set.add(sha);
    }
    const checksBySha = new Map<string, CheckSummary>();
    for (const [repoId, shaSet] of shasByRepo.entries()) {
      for (const batch of chunkArray([...shaSet])) {
        const shaMarks = batch.map(() => '?').join(',');
        for (const c of store.all(
          `SELECT repository_id, head_sha, name, status, conclusion FROM commit_checks WHERE repository_id=? AND head_sha IN (${shaMarks})`,
          repoId,
          ...batch,
        )) {
          const ck = `${c.repository_id}:${c.head_sha}`;
          const acc = checksBySha.get(ck) ?? { total: 0, passed: 0, failed: 0, running: 0, failed_names: [] };
          acc.total++;
          const st = String(c.status || '').toLowerCase(), conc = String(c.conclusion || '').toLowerCase();
          if (st !== 'completed') acc.running++;
          else if (['success', 'neutral', 'skipped'].includes(conc)) acc.passed++;
          else {
            acc.failed++;
            const name = clip(c.name, 80);
            if (name && acc.failed_names.length < 20 && !acc.failed_names.includes(name)) acc.failed_names.push(name);
          }
          checksBySha.set(ck, acc);
        }
      }
    }
    for (const acc of checksBySha.values()) acc.failed_names.sort((a, b) => a.localeCompare(b));
    for (const [key, { repoId, sha }] of shaByPr.entries()) {
      const found = checksBySha.get(`${repoId}:${sha}`);
      if (found) checksByPr.set(key, found);
    }
  }

  if (store.hasTable('dispatch_events')) {
    for (const [repoId, nums] of numbersByRepo.entries()) {
      for (const batch of chunkArray(nums)) {
        const numMarks = batch.map(() => '?').join(',');
        const dispatchRows = store.all(
          `SELECT id, repository_id, object_number, type, state, decision, reason, summary, created_at, decided_at, bucket
           FROM (
             SELECT id, repository_id, object_number, type, state, decision, reason, summary, created_at, decided_at,
               CASE WHEN type='review.published' THEN 'review' ELSE 'intake' END AS bucket,
               row_number() OVER (
                 PARTITION BY repository_id, object_number, CASE WHEN type='review.published' THEN 'review' ELSE 'intake' END
                 ORDER BY coalesce(nullif(decided_at,''), created_at) DESC, created_at DESC, rowid DESC
               ) AS rn
             FROM dispatch_events
             WHERE repository_id=? AND object_type='pr' AND object_number IN (${numMarks})
               AND type IN ('review.published','pull_request.opened','pull_request.reopened','pull_request.ready_for_review','pull_request.synchronize')
           ) WHERE rn=1`,
          repoId,
          ...batch,
        );
        for (const row of dispatchRows) {
          const key = `${row.repository_id}:${row.object_number}`;
          if (row.bucket === 'review') latestReviewDispatch.set(key, row);
          else latestIntakeDispatch.set(key, row);
        }
      }
    }
  }

  return { latestReview, latestDev, botPrMap, checksByPr, latestReviewDispatch, latestIntakeDispatch };
}

export interface BoardPrsListQuery {
  accessSql: string;
  accessArgs: (string | number)[];
  repoId: string;
  statusFilter: string;
  includeClosed: boolean;
  botOnly: boolean;
  highRiskStaleOnly?: boolean;
  conflictedOnly?: boolean;
  q: string;
  limit: number;
  offset: number;
}

export interface BoardPrDetailQuery {
  repoId: string;
  prNumber: number;
}

function parseBoardPrsList(store: Store, user: Actor, url: URL): BoardPrsListQuery {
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
  const access = scope(user, 'o.repository_id');
  return { accessSql: access.sql, accessArgs: access.args, repoId, statusFilter, includeClosed, botOnly, highRiskStaleOnly, conflictedOnly, q, limit, offset };
}

export function queryBoardPrsList(store: ReadStore, input: BoardPrsListQuery): Json {
  return store.readTransaction(() => {
    const clauses: string[] = [input.accessSql, "o.object_type='pr'"];
    const args: (string | number)[] = [...input.accessArgs];
    if (input.repoId) { clauses.push('o.repository_id=?'); args.push(input.repoId); }
    if (!input.includeClosed) clauses.push("coalesce(o.github_state,'open')<>'closed'");
    if (input.q) {
      const numMatch = /^#?([1-9]\d*)$/.exec(input.q);
      const pattern = '%' + input.q.replace(/[\\%_]/g, '\\$&') + '%';
      if (numMatch && Number.isSafeInteger(Number(numMatch[1]))) {
        clauses.push("(o.object_number=? OR o.title LIKE ? ESCAPE '\\')");
        args.push(Number(numMatch[1]), pattern);
      } else {
        clauses.push("o.title LIKE ? ESCAPE '\\'");
        args.push(pattern);
      }
    }

    const objects = store.all(
      `SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
       FROM board_objects o
       JOIN repositories r ON r.id=o.repository_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY o.last_seen DESC, o.repository_id, o.object_number DESC`,
      ...args,
    );

    // Supplement open PRs discovered via backfill in pr_lifecycle_metrics when not yet in board_objects
    const metricByKey = new Map<string, Row>();
    const slaByRepo = new Map<string, number>();
    const nowMs = Date.now();
    if (store.hasTable('pr_lifecycle_metrics')) {
      const mAccessSql = input.accessSql.replace(/\bo\.repository_id\b/g, 'm.repository_id');
      const mClauses: string[] = [mAccessSql];
      const mArgs: (string | number)[] = [...input.accessArgs];
      if (input.repoId) { mClauses.push('m.repository_id=?'); mArgs.push(input.repoId); }
      if (!input.includeClosed) mClauses.push("m.state='open'");
      if (input.q) {
        const numMatch = /^#?([1-9]\d*)$/.exec(input.q);
        const pattern = '%' + input.q.replace(/[\\%_]/g, '\\$&') + '%';
        if (numMatch && Number.isSafeInteger(Number(numMatch[1]))) {
          mClauses.push("(m.pr_number=? OR m.title LIKE ? ESCAPE '\\')");
          mArgs.push(Number(numMatch[1]), pattern);
        } else {
          mClauses.push("m.title LIKE ? ESCAPE '\\'");
          mArgs.push(pattern);
        }
      }
      const metricRows = store.all(
        `SELECT m.*, r.full_name
         FROM pr_lifecycle_metrics m
         JOIN repositories r ON r.id = m.repository_id
         WHERE ${mClauses.join(' AND ')}`,
        ...mArgs,
      );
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
    }

    const maps = loadPrContextMaps(store, objects);
    const allDerived = objects.map((obj): Json => {
      const key = `${obj.repository_id}:${obj.object_number}`;
      const derived = derivePrRow(
        obj,
        maps.latestReview.get(key),
        maps.latestDev.get(key),
        maps.botPrMap.get(key) ?? null,
        maps.checksByPr.get(key) ?? null,
        maps.latestReviewDispatch.get(key),
        maps.latestIntakeDispatch.get(key),
      );
      const metric = metricByKey.get(key);
      if (metric) {
        const repoIdStr = String(obj.repository_id);
        let slaHours = slaByRepo.get(repoIdStr);
        if (slaHours === undefined) {
          slaHours = readDeliveryHealthRow(store, repoIdStr).high_risk_sla_hours;
          slaByRepo.set(repoIdStr, slaHours);
        }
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

    const botScoped = input.botOnly ? allDerived.filter(item => item.is_bot_pr === true) : allDerived;
    const counts: Record<string, number> = {
      all: 0,
      needs_attention: 0,
      ready_for_human_review: 0,
      revising: 0,
      reviewing: 0,
      reviewed: 0,
      draft: 0,
      pending: 0,
      bot_pr: allDerived.filter(item => item.is_bot_pr === true).length,
      high_risk_stale: botScoped.filter(item => item.high_risk_stale === true).length,
      conflicted: botScoped.filter(item => item.has_conflict === true).length,
    };
    for (const item of botScoped) {
      const st = String(item.status) as PrProgressStatus;
      counts.all = (counts.all ?? 0) + 1;
      counts[st] = (counts[st] ?? 0) + 1;
    }

    botScoped.sort((a, b) => String(b.last_activity || '').localeCompare(String(a.last_activity || '')) || Number(b.number) - Number(a.number));
    let filtered = input.statusFilter === 'all' ? botScoped : botScoped.filter(item => item.status === input.statusFilter);
    if (input.highRiskStaleOnly) filtered = filtered.filter(item => item.high_risk_stale === true);
    if (input.conflictedOnly) filtered = filtered.filter(item => item.has_conflict === true);
    const page = filtered.slice(input.offset, input.offset + input.limit);

    return {
      prs: page,
      counts,
      total: filtered.length,
      has_more: input.offset + page.length < filtered.length,
      limit: input.limit,
      offset: input.offset,
      sampled_at: new Date().toISOString(),
    };
  });
}

export function listBoardPrs(store: Store, user: Actor, url: URL): Json {
  return queryBoardPrsList(store, parseBoardPrsList(store, user, url));
}

export async function listBoardPrsAsync(store: Store, user: Actor, url: URL): Promise<Json> {
  const input = parseBoardPrsList(store, user, url);
  if (store.canUseReadPool()) return store.readPool!.run('board.prs.list', input, { priority: 'interactive' });
  return queryBoardPrsList(store, input);
}

export function queryBoardPrDetail(store: ReadStore, { repoId, prNumber }: BoardPrDetailQuery): Json {
  return store.readTransaction(() => {
    const obj = store.get(
      `SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
       FROM board_objects o
       JOIN repositories r ON r.id=o.repository_id
       WHERE o.repository_id=? AND o.object_type='pr' AND o.object_number=?`,
      repoId, prNumber,
    );
    if (!obj) return fail(404, 'board_pr_not_found');

    const maps = loadPrContextMaps(store, [obj]);
    const key = `${repoId}:${prNumber}`;
    const botPr = maps.botPrMap.get(key) ?? null;
    const pr = derivePrRow(
      obj,
      maps.latestReview.get(key),
      maps.latestDev.get(key),
      botPr,
      maps.checksByPr.get(key) ?? null,
      maps.latestReviewDispatch.get(key),
      maps.latestIntakeDispatch.get(key),
    );

    const roleByTask = new Map<string, string>();
    if (store.hasTable('board_pr_tasks')) {
      for (const r of store.all('SELECT task_id, role_kind FROM board_pr_tasks WHERE repository_id=? AND object_number=?', repoId, prNumber)) {
        roleByTask.set(String(r.task_id), String(r.role_kind));
      }
    }

    const formatTask = (t: Row, fallbackRole: string | null = null) => ({
      id: String(t.id),
      kind: String(t.kind),
      role_kind: roleByTask.get(String(t.id)) ?? fallbackRole ?? (String(t.kind).startsWith('development.') ? 'development' : String(t.kind).startsWith('review.') ? 'review' : null),
      status: String(t.status),
      summary: t.summary ? String(t.summary) : null,
      error_code: t.error_code ? String(t.error_code) : null,
      error_cause: explainFailure(t.error_code, t.status),
      created_at: String(t.created_at),
      updated_at: String(t.updated_at || t.created_at),
    });

    const taskWhere = `repository_id=? AND object_number=?
      AND (kind IN ('review.pr','development.pr','workflow.pr')
        OR (kind='task.request' AND json_valid(input) AND json_extract(input,'$.target.type')='pr'))`;
    let tasksTotal = Number(store.get(`SELECT count(*) AS n FROM tasks WHERE ${taskWhere}`, repoId, prNumber)?.n ?? 0);
    // `+created_at`: keep SQLite on board_task_object(repository_id,object_number) instead of scanning tasks_repo_created (#1457).
    const tasks = store.all(
      `SELECT id, kind, status, summary, error_code, created_at, updated_at
       FROM tasks
       WHERE ${taskWhere}
       ORDER BY +created_at DESC, rowid DESC
       LIMIT 20`,
      repoId, prNumber,
    ).map(t => formatTask(t));

    // Include Bot PR's source task (often an Issue task kept alive for PR follow-up rounds) via PK lookup without disturbing board_task_object.
    if (botPr?.source_task_id) {
      const srcTask = store.get(
        `SELECT id, repository_id, kind, status, summary, error_code, object_number,
                CASE WHEN json_valid(input) THEN json_extract(input,'$.target.type') END AS target_type,
                created_at, updated_at
         FROM tasks
         WHERE id=?`,
        botPr.source_task_id,
      );
      if (srcTask && String(srcTask.repository_id) === repoId) {
        const srcKind = String(srcTask.kind || '');
        const matchedPrWhere = Number(srcTask.object_number) === prNumber && (
          srcKind === 'review.pr'
          || srcKind === 'development.pr'
          || srcKind === 'workflow.pr'
          || (srcKind === 'task.request' && String(srcTask.target_type || '') === 'pr')
        );
        if (!matchedPrWhere) {
          tasksTotal += 1;
          if (!tasks.some(t => t.id === String(srcTask.id))) {
            tasks.push(formatTask(srcTask, 'development'));
            tasks.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at));
            if (tasks.length > 20) tasks.length = 20;
          }
        }
      }
    }

    const tKey = `${repoId}:pr:${prNumber}`;
    const dispatchEventsTotal = store.hasTable('dispatch_events')
      ? Number(store.get(
          `SELECT count(*) AS n FROM dispatch_events WHERE repository_id=? AND (thread_key=? OR (object_type='pr' AND object_number=?))`,
          repoId, tKey, prNumber,
        )?.n ?? 0)
      : 0;
    const dispatchEvents = store.hasTable('dispatch_events')
      ? store.all(
          `SELECT id, type, source, state, decision, reason, summary, created_at, decided_at
           FROM dispatch_events
           WHERE repository_id=? AND (thread_key=? OR (object_type='pr' AND object_number=?))
           ORDER BY created_at DESC, rowid DESC
           LIMIT 20`,
          repoId, tKey, prNumber,
        ).map(e => ({
          id: String(e.id),
          type: String(e.type),
          source: String(e.source),
          state: String(e.state),
          decision: e.decision ? String(e.decision) : null,
          reason: e.reason ? String(e.reason) : null,
          summary: String(e.summary || ''),
          created_at: String(e.created_at),
          decided_at: e.decided_at ? String(e.decided_at) : null,
        }))
      : [];

    let thread = readDispatchThread(store, tKey, repoId);
    if (!thread.summary && botPr?.source_issue_number) {
      thread = readDispatchThread(store, `${repoId}:issue:${botPr.source_issue_number}`, repoId);
    }

    return {
      pr,
      tasks,
      tasks_total: tasksTotal,
      tasks_truncated: tasksTotal > tasks.length,
      dispatch_events: dispatchEvents,
      dispatch_events_total: dispatchEventsTotal,
      dispatch_events_truncated: dispatchEventsTotal > dispatchEvents.length,
      thread_summary: thread.summary,
    };
  });
}

export function boardPrDetail(store: Store, user: Actor, repoId: string, prNumber: number): Json {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) fail(400, 'invalid_object_number');
  repository(store, user, repoId);
  return queryBoardPrDetail(store, { repoId, prNumber });
}

export async function boardPrDetailAsync(store: Store, user: Actor, repoId: string, prNumber: number): Promise<Json> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) fail(400, 'invalid_object_number');
  repository(store, user, repoId);
  if (store.canUseReadPool()) return store.readPool!.run('board.prs.detail', { repoId, prNumber }, { priority: 'interactive' });
  return queryBoardPrDetail(store, { repoId, prNumber });
}
