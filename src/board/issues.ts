import type { Store, Row } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { explainFailure } from '../agent/failures.js';
import { ceilingTitles, covers, projectCeiling, type Ceiling } from '../projects/ceiling.js';
import { policyColumns } from '../projects/repo/configuration.js';
import { oldRow } from '../tasks/repo/shape.js';
import { boardDetailHistory, boardObject, boardObjects, checkSummaries, latestBoardTasks, latestDispatch, objectKeys } from './projection-reads.js';
import { synthesizeHumanDecision } from './decision.js';
import { issuePullRequests } from './pull-request-links.js';
import { deliveryDeclaration, type DeliveryDeclaration } from '../review/delivery-state.js';
import { partialDeliveryBudgetStates, type IssueDeliveryPr } from '../review/delivery-history.js';
import { blockedStatusCaption } from './delivery-timeline.js';

export type IssueDevStatus =
  | 'pr_opened'
  | 'developing'
  | 'needs_information'
  | 'human_decision_required'
  | 'blocked'
  | 'skipped'
  | 'pending';

export const issueDevStatuses: { id: IssueDevStatus; name: string; tone: string }[] = [
  { id: 'pr_opened', name: '已开 PR', tone: 'success' },
  { id: 'developing', name: '开发中', tone: 'info' },
  { id: 'needs_information', name: '需补充信息', tone: 'warning' },
  { id: 'human_decision_required', name: '需人工决定', tone: 'warning' },
  { id: 'blocked', name: '开发受阻', tone: 'danger' },
  { id: 'skipped', name: '无需 / 暂不开发', tone: 'neutral' },
  { id: 'pending', name: '待检视', tone: 'neutral' },
];

const validFilters = new Set(['all', 'needs_human', ...issueDevStatuses.map(s => s.id)]);

/** Non-enumerable symbol preserving delivery declaration & closing-keyword context across active continuation dev. */
const ISSUE_DELIVERY_CONTEXT = Symbol('issueDeliveryContext');

export interface IssueDeliveryMainlineContext {
  deliveryDeclaration?: DeliveryDeclaration | null;
  closingKeywordOk?: boolean | null;
}

export function getIssueDeliveryContext(row: Record<string, any> | null | undefined): IssueDeliveryMainlineContext {
  const ctx = row && typeof row === 'object' ? (row as any)[ISSUE_DELIVERY_CONTEXT] : null;
  return ctx && typeof ctx === 'object' ? ctx as IssueDeliveryMainlineContext : {};
}

const needsHumanSet = new Set<IssueDevStatus>(['needs_information', 'human_decision_required', 'blocked']);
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
  validating: '运行验证', publishing: '准备发布 PR', retry_wait: '等待自动重试',
  waiting_pr_head: '等待 PR 更新', result_ready: '等待发布', waiting_coordination: '等待协作', waiting_event: '等待事件',
};

function clip(value: unknown, limit = 240): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function parseJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export interface PrInfo {
  number: number;
  url: string | null;
  github_state: string | null;
  merged?: boolean;
  merged_at?: string | null;
  draft: boolean;
  sha: string | null;
  checks: { total: number; passed: number; failed: number; running: number } | null;
}

export function deriveIssueRow(
  obj: Row,
  review: Row | undefined,
  dev: Row | undefined,
  pr: PrInfo | null,
  reviewDispatch: Row | undefined,
  intakeDispatch: Row | undefined,
  progress: { plan?: any; stopped?: any; delivery?: DeliveryDeclaration; closingKeyword?: boolean | null; deliveries?: IssueDeliveryPr[]; budget?: { count: number; budget: number; exceeded: boolean } | null; budgetEscalated?: boolean } | null,
  ceiling: Ceiling,
): Json {
  const repoId = String(obj.repository_id);
  const fullName = String(obj.full_name || '');
  const number = Number(obj.object_number);
  const issueUrl = /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/issues/${number}` : null;

  const devPrNumber = dev?.pr_number ? Number(dev.pr_number) : null;
  const effectivePr: PrInfo | null = pr ?? (devPrNumber
    ? {
        number: devPrNumber,
        url: dev?.pr_url ? String(dev.pr_url) : (/^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${devPrNumber}` : null),
        github_state: null,
        draft: false,
        sha: null,
        checks: null,
      }
    : null);

  let status: IssueDevStatus = 'pending';
  let reason = '尚未开始检视';
  let nextStep: string | null = null;
  const deliveryDeclarationValue = progress?.delivery ?? { status: 'partial' as const, declared: false, remaining_items: [], blocked_by: [] };
  const completeDelivery = deliveryDeclarationValue.status === 'complete';
  const closingKeyword = completeDelivery ? (progress?.closingKeyword ?? null) : null;
  const deliveryPrs = Array.isArray(progress?.deliveries) ? progress!.deliveries! : [];
  const budgetEscalated = progress?.budgetEscalated === true;

  const devStatus = dev ? String(dev.status) : '';
  const activeDevelopment = !!dev && activeDevStates.has(devStatus);
  const reviewStatus = review ? String(review.status) : '';
  const reviewTime = review ? String(review.updated_at || review.created_at || '') : '';
  const devTime = dev ? String(dev.updated_at || dev.created_at || '') : '';
  const reviewNewerThanDev = !!review && !!dev && reviewTime > devTime && doneStates.has(reviewStatus) && !!review.conclusion && review.conclusion !== 'ready_for_development';

  const devBlocked = !!dev && !reviewNewerThanDev && (
    attentionStates.has(devStatus)
    || (devStatus === 'completed' && Number(dev.no_changes) === 1 && !effectivePr)
    || (devStatus === 'cancelled' && !autoStopCodes.has(String(dev.error_code ?? '')) && !effectivePr)
  );

  const reviewCreatedAt = review ? String(review.created_at || '') : '';
  const activeReviewDispatch = reviewDispatch && (!reviewCreatedAt || String(reviewDispatch.decided_at || reviewDispatch.created_at || '') >= reviewCreatedAt)
    ? reviewDispatch
    : undefined;
  const governingDispatch = review ? activeReviewDispatch : intakeDispatch;

  if (activeDevelopment) {
    status = 'developing';
    const stageText = devStateNames[devStatus] || devStatus;
    reason = progress?.plan?.conclusion
      ? `正在开发（${stageText}）：${clip(progress.plan.conclusion, 180)}`
      : `正在开发（${stageText}）`;
  } else if (budgetEscalated && effectivePr && !devBlocked) {
    status = 'blocked';
    const partialNumbers = deliveryPrs.filter(pr => pr.delivery_status === 'partial').map(pr => `#${pr.number}`);
    const budget = progress?.budget;
    reason = `连续部分交付 PR 已达到上限（${budget?.count ?? partialNumbers.length}/${budget?.budget ?? 3}）${partialNumbers.length ? `：${partialNumbers.join('、')}` : ''}，已转 bot-needs-human`;
    nextStep = '等待人工决定如何拆分或继续剩余验收项；确认后可重新开始开发';
  } else if (effectivePr && !devBlocked) {
    const stateLabel = effectivePr.merged ? '已合入' : effectivePr.github_state === 'closed' ? '已关闭，未合入' : effectivePr.draft ? '草稿' : '开放中';
    const checkLabel = effectivePr.checks && effectivePr.checks.total > 0
      ? (effectivePr.checks.failed > 0 ? ` · 检查 ${effectivePr.checks.failed} 项失败` : effectivePr.checks.running > 0 ? ' · 检查运行中' : ` · 检查 ${effectivePr.checks.passed}/${effectivePr.checks.total} 通过`)
      : '';
    if (completeDelivery) {
      status = 'pr_opened';
      if (closingKeyword === false) {
        reason = `已完整开出 PR #${effectivePr.number}，但 PR 正文缺少 Closes #${number}（${stateLabel}${checkLabel}）`;
        nextStep = `在 PR 正文补充 Closes #${number}（或 Fixes/Resolves #${number}）后完成结算`;
      } else {
        reason = `已完整开出 PR #${effectivePr.number}（合入关单 · ${stateLabel}${checkLabel}）`;
        nextStep = 'PR 合入后自动关闭本 Issue';
      }
    } else if (!deliveryDeclarationValue.declared) {
      // Legacy/undeclared PRs fail safe as incomplete and are not implied to be intentional partial deliveries.
      status = 'developing';
      reason = `已开出 PR #${effectivePr.number}（未声明交付完整度，按不完整处理 · ${stateLabel}${checkLabel}）`;
      nextStep = `请确认该 PR 是否完整解决本 Issue（完整交付需在 PR 正文写 Closes #${number}，部分交付请说明剩余事项）`;
    } else {
      // A partial delivery is still in progress: it is not the green terminal "PR opened" state.
      status = 'developing';
      const details = [stateLabel + checkLabel];
      if (deliveryDeclarationValue.remaining_items.length) details.unshift(`剩余 ${deliveryDeclarationValue.remaining_items.length} 项`);
      if (deliveryDeclarationValue.blocked_by.length) details.unshift(`阻塞于 ${deliveryDeclarationValue.blocked_by.join('、')}`);
      reason = `已开出部分 PR #${effectivePr.number}（分步开发中 · ${details.join(' · ')}）`;
      nextStep = deliveryDeclarationValue.blocked_by.length
        ? `等待前置 ${deliveryDeclarationValue.blocked_by.join('、')} 合入后继续剩余开发`
        : `继续开发剩余验收项，直至带 Closes #${number} 的收口 PR`;
    }
  } else if (devBlocked && dev) {
    status = 'blocked';
    const stoppedReason = progress?.stopped?.reason ? clip(progress.stopped.reason, 220) : '';
    const stoppedAction = progress?.stopped?.human_action ? clip(progress.stopped.human_action, 200) : '';
    if (stoppedReason) {
      reason = stoppedReason;
      nextStep = stoppedAction || null;
    } else if (devStatus === 'completed' && Number(dev.no_changes) === 1) {
      reason = '开发执行结束但未产生代码改动，未开出 PR';
      nextStep = '查看开发任务结论，确认是否需要补充需求或手动处理';
    } else {
      const cause = explainFailure(dev.error_code, devStatus);
      const stLabel = blockedStatusCaption(devStatus);
      reason = cause?.label || (stLabel ? `开发受阻（${stLabel}）` : '开发受阻');
      nextStep = cause?.action || '打开开发任务查看原因并决定是否重试';
    }
  } else if (dev && !reviewNewerThanDev && devStatus === 'cancelled' && autoStopCodes.has(String(dev.error_code ?? ''))) {
    status = 'skipped';
    reason = String(dev.error_code ?? '') === 'user_cancel'
      ? '开发已由人工取消'
      : String(dev.error_code ?? '') === 'manager_cancel'
        ? '开发已由项目 Manager 取消'
        : String(dev.error_code ?? '') === 'bot_pr_closed'
          ? '关联 bot PR 已关闭，开发已自动取消'
          : '开发已自动停止（Issue 已关闭或被新任务替代）';
  } else if (review && doneStates.has(reviewStatus)) {
    const conclusion = review.conclusion ? String(review.conclusion) : '';
    const humanAction = review.human_action ? clip(review.human_action, 220) : '';
    const rec = review.recommendation ? clip(review.recommendation, 220) : '';
    if (conclusion === 'needs_information') {
      status = 'needs_information';
      reason = humanAction || rec || '检视指出缺少必要信息，暂无法自动开发';
      nextStep = '在 Issue 补充缺失信息后，bot 会重新评估';
    } else if (conclusion === 'human_decision_required' || (humanAction && conclusion !== 'ready_for_development' && conclusion !== 'no_code_change')) {
      status = 'human_decision_required';
      reason = humanAction || rec || '检视指出需要人工决定，暂不自动开发';
      nextStep = '维护者确认方案后，可评论或加上开发标签启动开发';
    } else if (conclusion === 'no_code_change') {
      status = 'skipped';
      reason = rec || '检视结论为无需修改代码';
    } else if (!covers(ceiling, 'develop')) {
      status = 'skipped';
      reason = `项目权限上限为「${ceilingTitles[ceiling]}」，未开启自动开发`;
      nextStep = '如需自动开发，请在项目「监听与触发」将权限上限调至「可开 PR」或更高';
    } else if (activeReviewDispatch && String(activeReviewDispatch.decision) === 'ignore') {
      status = 'skipped';
      reason = clip(activeReviewDispatch.reason, 220) || '事件分派决定暂不开发';
    } else if (activeReviewDispatch && ['pending', 'dispatching'].includes(String(activeReviewDispatch.state))) {
      status = 'pending';
      reason = '检视结论为可开发，正在等待事件分派';
    } else {
      status = 'skipped';
      reason = rec || '已完成检视，暂未启动自动开发';
    }
  } else if (review && attentionStates.has(reviewStatus)) {
    status = 'blocked';
    const cause = explainFailure(review.error_code, reviewStatus);
    const stLabel = blockedStatusCaption(reviewStatus);
    reason = cause?.label || (stLabel ? `Issue 检视受阻（${stLabel}）` : 'Issue 检视受阻');
    nextStep = cause?.action || '打开检视任务查看原因并处理';
  } else if (review && activeReviewStates.has(reviewStatus)) {
    status = 'pending';
    reason = '正在检视 Issue';
  } else if (intakeDispatch && String(intakeDispatch.state) === 'filtered') {
    status = 'pending';
    reason = clip(intakeDispatch.reason, 220) || '事件被项目过滤，未启动检视';
  } else if (intakeDispatch && String(intakeDispatch.decision) === 'ignore') {
    status = 'skipped';
    reason = clip(intakeDispatch.reason, 220) || '事件分派已忽略，未启动处理';
  }

  const lastActivity = [obj.last_seen, reviewTime, devTime, governingDispatch?.decided_at || governingDispatch?.created_at]
    .filter((v): v is string => typeof v === 'string' && !!v)
    .sort()
    .at(-1) || String(obj.last_seen || '');

  const humanDecision = (status === 'human_decision_required' || status === 'needs_information') && review
    ? synthesizeHumanDecision({
        humanDecisionJson: review.human_decision_json,
        conclusion: review.conclusion,
        humanAction: review.human_action,
        recommendation: review.recommendation,
        sourceUrl: issueUrl,
      })
    : status === 'blocked' && dev && (
        ['needs_help', 'needs_replan'].includes(devStatus)
        || (devStatus === 'completed' && Number(dev.no_changes) === 1 && !effectivePr)
        || !!(progress?.stopped?.human_action || progress?.stopped?.options?.length)
      )
      ? synthesizeHumanDecision({
          humanDecisionJson: dev.human_decision_json,
          humanAction: dev.human_action,
          recommendation: dev.recommendation,
          stopped: progress?.stopped ?? null,
          taskStatus: devStatus,
          taskSummary: dev.summary,
          noChanges: devStatus === 'completed' && Number(dev.no_changes) === 1 && !effectivePr,
          sourceUrl: issueUrl,
        })
      : null;

  const issueClosed = String(obj.github_state || 'open') === 'closed';
  const reviewStaleReason: 'issue_closed' | 'developing' | 'pr_opened' | 'newer_development' | null = !review ? null
    : issueClosed ? 'issue_closed'
      : activeDevelopment ? 'developing'
        : (effectivePr && !reviewNewerThanDev) ? 'pr_opened'
          : (dev && devTime > reviewTime && !reviewNewerThanDev) ? 'newer_development'
            : null;
  const reviewStale = reviewStaleReason !== null;

  const latestPriorPartial = deliveryPrs.find(p => p.delivery_status === 'partial') ?? null;
  const mainlineDeliveryDeclaration: DeliveryDeclaration | null = activeDevelopment
    ? (latestPriorPartial
        ? {
            status: 'partial',
            declared: latestPriorPartial.declared === true,
            remaining_items: Array.isArray(latestPriorPartial.remaining_items) ? latestPriorPartial.remaining_items : [],
            blocked_by: Array.isArray(latestPriorPartial.blocked_by) ? latestPriorPartial.blocked_by : [],
          }
        : (progress?.delivery ?? null))
    : (effectivePr ? deliveryDeclarationValue : (progress?.delivery ?? null));

  const row: Json = {
    repository_id: repoId,
    full_name: fullName,
    number,
    title: obj.title ? String(obj.title) : null,
    url: issueUrl,
    github_state: obj.github_state ? String(obj.github_state) : 'open',
    status,
    reason,
    next_step: nextStep,
    last_activity: lastActivity,
    human_decision: humanDecision as unknown as Json,
    pr: effectivePr,
    delivery: effectivePr && !activeDevelopment
      ? {
          status: completeDelivery ? 'complete' : 'partial',
          declared: deliveryDeclarationValue.declared,
          remaining_items: deliveryDeclarationValue.remaining_items,
          blocked_by: deliveryDeclarationValue.blocked_by,
          pr_number: effectivePr.number,
          pr_url: effectivePr.url,
          closing_keyword: closingKeyword,
          prs: deliveryPrs.map(pr => ({
            number: pr.number, url: pr.url, state: pr.state, merged: pr.merged,
            status: pr.delivery_status, declared: pr.declared,
            remaining_items: pr.remaining_items, blocked_by: pr.blocked_by,
            closing_keyword: pr.closing_keyword, task_id: pr.task_id, stage: pr.stage,
          })),
          partial_count: progress?.budget?.count ?? deliveryPrs.filter(pr => pr.delivery_status === 'partial').length,
          max_partial_prs: progress?.budget?.budget ?? null,
          budget_escalated: budgetEscalated,
        }
      : null,
    review: review
      ? {
          task_id: String(review.task_id),
          status: reviewStatus,
          conclusion: review.conclusion ? String(review.conclusion) : null,
          recommendation: review.recommendation ? String(review.recommendation) : null,
          human_action: review.human_action ? String(review.human_action) : null,
          stale: reviewStale,
          stale_reason: reviewStaleReason,
          updated_at: String(review.updated_at || review.created_at),
        }
      : null,
    development: dev
      ? {
          task_id: String(dev.task_id),
          status: devStatus,
          error_code: dev.error_code ? String(dev.error_code) : null,
          no_changes: Number(dev.no_changes) === 1,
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
  Object.defineProperty(row, ISSUE_DELIVERY_CONTEXT, {
    value: {
      deliveryDeclaration: mainlineDeliveryDeclaration,
      closingKeywordOk: closingKeyword,
    } satisfies IssueDeliveryMainlineContext,
    enumerable: false,
    configurable: true,
  });
  return row;
}

export async function loadContextMaps(store: Store, objects: Row[]) {
  const sql = store.pg.sql, keys = objectKeys(objects);
  const ceilings = new Map<string, Ceiling>();
  const latestPr = new Map<string, PrInfo>();
  const progressByTask = new Map<string, { plan?: any; stopped?: any; delivery?: DeliveryDeclaration; closingKeywordPr?: number | null; closingKeywordOk?: boolean; budgetEscalated?: boolean }>();
  const deliveriesByIssue = new Map<string, IssueDeliveryPr[]>();
  const budgetByIssue = new Map<string, { count: number; budget: number; exceeded: boolean }>();
  const repos = [...new Set(keys.repos)];
  const [{ review: latestReview, development: latestDev }, dispatch, prRows, policies] = await Promise.all([
    latestBoardTasks(sql, 'board_issue_tasks', keys),
    latestDispatch(sql, 'issue', keys, ['issue.opened', 'issue.reopened', 'issue.labeled']),
    // The bot PRs each Issue's development tasks opened, newest first, with what the PR board knows of each.
    keys.repos.length ? sql`SELECT p.repository_id, t.object_number AS issue_number, p.number AS pr_number, p.sha, r.full_name, o.github_state, o.draft, m.state AS metric_state, m.merged_at
      FROM board_issue_tasks t
      JOIN unnest(${keys.repos}::text[], ${keys.numbers}::bigint[]) AS k(r, n) ON t.repository_id=k.r AND t.object_number=k.n
      JOIN bot_pull_requests p ON p.source_task_id=t.task_id AND p.repository_id=t.repository_id
      JOIN repositories r ON r.id=t.repository_id
      LEFT JOIN board_objects o ON o.repository_id=p.repository_id AND o.object_type='pr' AND o.object_number=p.number
      LEFT JOIN pr_lifecycle_metrics m ON m.repository_id=p.repository_id AND m.pr_number=p.number
      WHERE t.role_kind='development'
      ORDER BY p.number DESC` : Promise.resolve([]),
    // Each project's ceiling, from its policy as the console's other reads of it.
    repos.length ? sql`SELECT ${sql([...policyColumns])} FROM policies WHERE repository_id = ANY(${repos}::text[])` : Promise.resolve([]),
  ]);
  const policyOf = new Map(policies.map(row => [String(row.repository_id), oldRow(row) as Row]));
  for (const id of repos) ceilings.set(id, projectCeiling(store, id, policyOf.get(id)));
  const shas = new Map<string, { repoId: string; sha: string }>();
  for (const r of prRows) if (typeof r.sha === 'string' && r.sha) shas.set(`${r.repository_id}:${r.sha}`, { repoId: String(r.repository_id), sha: r.sha });
  const checksBySha = await checkSummaries(sql, [...shas.values()]);
  for (const row of prRows) {
    const key = `${row.repository_id}:${row.issue_number}`;
    if (latestPr.has(key)) continue;
    const fullName = String(row.full_name || '');
    const sha = row.sha ? String(row.sha) : null;
    const mergedAt = row.merged_at ? (row.merged_at instanceof Date ? row.merged_at.toISOString() : String(row.merged_at)) : null;
    const merged = row.metric_state === 'merged' || Boolean(mergedAt);
    latestPr.set(key, {
      number: Number(row.pr_number),
      url: /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${row.pr_number}` : null,
      github_state: merged || row.metric_state === 'closed' ? 'closed' : (row.github_state ? String(row.github_state) : null),
      merged,
      merged_at: mergedAt,
      draft: Number(row.draft) === 1,
      sha,
      checks: sha ? (checksBySha.get(`${row.repository_id}:${sha}`) ?? null) : null,
    });
  }
  const devTaskIds = [...new Set([...latestDev.values()].map(r => String(r.task_id)))];
  if (devTaskIds.length) {
    for (const row of await sql`SELECT task_id, milestones, closing_keyword_pr, closing_keyword_ok, budget_escalated FROM issue_development_progress WHERE task_id=ANY(${devTaskIds}::text[])`) {
      const parsed = parseJson(row.milestones);
      if (parsed && typeof parsed === 'object') progressByTask.set(String(row.task_id), {
        plan: parsed.plan,
        stopped: parsed.stopped,
        delivery: deliveryDeclaration(parsed),
        closingKeywordPr: row.closing_keyword_pr == null ? null : Number(row.closing_keyword_pr),
        closingKeywordOk: Number(row.closing_keyword_ok) === 1,
        budgetEscalated: Number(row.budget_escalated ?? 0) === 1,
      });
    }
  }
  const issueKeys = keys.repos.map((repoId, index) => ({ repositoryId: repoId, issueNumber: keys.numbers[index]! }));
  for (const [key, state] of await partialDeliveryBudgetStates(store, issueKeys, policyOf).catch(() => new Map())) {
    if (state.deliveries.length) deliveriesByIssue.set(key, state.deliveries);
    budgetByIssue.set(key, { count: state.count, budget: state.budget, exceeded: state.exceeded });
  }
  return { ceilings, latestReview, latestDev, latestPr, latestReviewDispatch: dispatch.review, latestIntakeDispatch: dispatch.intake, progressByTask, deliveriesByIssue, budgetByIssue };
}

export function deriveIssueWithMaps(obj: Row, maps: Awaited<ReturnType<typeof loadContextMaps>>): Json {
  const key = `${obj.repository_id}:${obj.object_number}`;
  const dev = maps.latestDev.get(key);
  const pr = maps.latestPr.get(key) ?? null;
  const progress = dev ? (maps.progressByTask.get(String(dev.task_id)) ?? null) : null;
  const deliveries = maps.deliveriesByIssue.get(key) ?? [];
  const budget = maps.budgetByIssue.get(key) ?? null;
  const withKeyword = {
    ...(progress ?? {}),
    ...(progress ? { closingKeyword: progress.closingKeywordPr != null && pr?.number === progress.closingKeywordPr ? !!progress.closingKeywordOk : null } : {}),
    deliveries,
    budget,
    budgetEscalated: Boolean(progress?.budgetEscalated),
  };
  return deriveIssueRow(
    obj,
    maps.latestReview.get(key),
    dev,
    pr,
    maps.latestReviewDispatch.get(key),
    maps.latestIntakeDispatch.get(key),
    withKeyword,
    maps.ceilings.get(String(obj.repository_id)) ?? 'issue',
  );
}

/**
 * The Issue board: every matching Issue is derived (its status comes from its tasks, so filtering and counting need all
 * of them), then a page of the filtered list is returned. The objects are a project's Issues the bot has seen, read in
 * one statement, and their context in one statement per kind.
 */
export async function listBoardIssues(store: Store, user: Actor, url: URL): Promise<Json> {
  const repoId = url.searchParams.get('repository_id')?.trim() || '';
  if (repoId) repository(store, user, repoId);

  const statusFilter = url.searchParams.get('status')?.trim() || 'all';
  if (!validFilters.has(statusFilter)) fail(400, 'invalid_issue_status');

  const rawClosed = url.searchParams.get('include_closed')?.trim() || '';
  if (rawClosed && !['0', '1', 'true', 'false'].includes(rawClosed)) fail(400, 'invalid_include_closed');
  const includeClosed = rawClosed === '1' || rawClosed === 'true';

  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  const limit = Number(url.searchParams.get('limit') || 20);
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    fail(400, 'invalid_pagination');
  }

  const objects = await boardObjects(store, user, 'issue', { repoId, includeClosed, q });
  const maps = await loadContextMaps(store, objects);
  const counts: Record<string, number> = {
    all: 0,
    pr_opened: 0,
    partial_pr: 0,
    developing: 0,
    needs_human: 0,
    needs_information: 0,
    human_decision_required: 0,
    blocked: 0,
    skipped: 0,
    pending: 0,
  };
  const derived = objects.map(obj => {
    const item = deriveIssueWithMaps(obj, maps);
    const st = String(item.status) as IssueDevStatus;
    counts.all = (counts.all ?? 0) + 1;
    counts[st] = (counts[st] ?? 0) + 1;
    if (needsHumanSet.has(st)) counts.needs_human = (counts.needs_human ?? 0) + 1;
    if (st === 'developing' && (item.delivery as any)?.declared === true && (item.delivery as any)?.status === 'partial' && (item.delivery as any)?.pr_number != null) counts.partial_pr = (counts.partial_pr ?? 0) + 1;
    return item;
  });

  derived.sort((a, b) => String(b.last_activity || '').localeCompare(String(a.last_activity || '')) || Number(b.number) - Number(a.number));

  const filtered = statusFilter === 'all'
    ? derived
    : statusFilter === 'needs_human'
      ? derived.filter(item => needsHumanSet.has(item.status as IssueDevStatus))
      : derived.filter(item => item.status === statusFilter);

  const page = filtered.slice(offset, offset + limit);
  return {
    issues: page,
    counts,
    total: filtered.length,
    has_more: offset + page.length < filtered.length,
    limit,
    offset,
    sampled_at: new Date().toISOString(),
  };
}

export async function boardIssueDetail(store: Store, user: Actor, repoId: string, issueNumber: number): Promise<Json> {
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) fail(400, 'invalid_object_number');
  repository(store, user, repoId);
  const obj = await boardObject(store, 'issue', repoId, issueNumber);
  if (!obj) return fail(404, 'board_issue_not_found');
  const issue = deriveIssueWithMaps(obj, await loadContextMaps(store, [obj]));
  // Every pull request whose body closes this Issue, human or bot: the projection the pull_request webhook keeps (#61).
  const linked = await issuePullRequests(store, repoId, issueNumber);
  return {
    issue,
    linked_pull_requests: linked.pull_requests as unknown as Json[],
    linked_pull_requests_total: linked.total,
    linked_pull_requests_truncated: linked.truncated,
    ...await boardDetailHistory(store, 'issue', repoId, issueNumber) as Record<string, Json>,
  };
}
