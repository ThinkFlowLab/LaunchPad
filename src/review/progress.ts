import type { Store, Row } from '../storage/database.js';
import { randomId } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import { oldRow } from '../tasks/repo/shape.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import type { GitHub } from '../github/client.js';
import { Redactor, sha, TaskError } from '../agent/common.js';
import { configuredRedactor, publicText, registeredRedactor } from '../core/redaction.js';
import { taskBasis } from '../dispatch/basis.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { developedLabel, developingIssueLabel, hasLabelName, needsHumanIssueLabel } from './labels.js';
import { developingLabel, needsHumanLabel } from '../rules/service.js';
import { reviewLanguage, testEvidence } from '../github/text.js';
import { readTaskDeliverySummary, renderDeliverySummaryMarkdown, type TaskDeliverySummary } from '../tasks/delivery-summary.js';
import { PROGRESS_CARD_MIN_INTERVAL_MS, consoleTaskOrigin, markedProgressCard, progressCardBounds, renderProgressCard, renderProgressSnapshot, upsertProgressCardSection, type CardLanguage } from './pr-progress-card.js';
import { loadDeliveryMainlineForObject } from '../board/delivery-progress.js';
import type { DeliveryMainline } from '../board/delivery-timeline.js';
import { indexedReviewSummary, saveReviewSummary } from './repo.js';
import { readTaskProgress } from '../tasks/progress.js';
import { deliveryDeclaration, hasClosingKeywordForIssue, type DeliveryDeclaration } from './delivery-state.js';
import { listIssueDeliveries, partialDeliveryBudgetState, type IssueDeliveryPr } from './delivery-history.js';
import { afterPartialDeliverySettled } from './delivery-continuation.js';
import { MAX_PROGRESS_FAILURES } from './progress-refresh.js';
export { deliveryDeclaration, hasClosingKeywordForIssue } from './delivery-state.js';
export {
  recordEmbeddedPrProgressCards,
  schedulePrProgressCardRefresh,
  schedulePrProgressCardRefreshForWebhook,
  schedulePrProgressCardRefreshSql,
} from './progress-refresh.js';

/**
 * What an Issue development shows on the Issue while it runs (#1047): the project's developing label (default
 * `bot-developing`) and one status comment. The label is on while the development works and comes off once its pull request
 * exists or it stops without one. An Issue keeps bot-developed only when the delivery is declared complete and its pull
 * request closes the Issue with a valid closing keyword; partial deliveries keep progress visible without that label. The
 * comment is only edited after creation.
 *
 * The comment holds milestones only: why the development started (the Manager's basis and brief), the analysis and plan and
 * the result, which the development agent submits with report_development_milestone, and how it ended (its pull request,
 * or why it stopped and what a person can do). The control plane renders it from this table and the task's state and writes
 * it to GitHub; a write that fails is retried from the table by the engine's sweep, which also settles developments that
 * ended outside a run (a person cancelled or paused one, the Issue was closed). Nothing here fails the development itself.
 */

/** The tool a development agent reports a milestone with; only an Issue development is offered it. */
export const milestoneToolName = 'report_development_milestone';
const text = { type: 'string' }, list = (description: string) => ({ type: 'array', maxItems: 12, items: text, description });
export const milestoneTool = { type: 'function', function: { name: milestoneToolName,
  description: 'Update the one status comment the control plane keeps on this Issue for your development; the people on the Issue read it to follow '
    + 'your work and correct it early. Report only these milestones, each when it happens: plan, once your analysis is done and before you change '
    + 'code; completed, right before pushing the branch and opening the pull request (the control plane adds the pull request link to this Issue status comment once the PR exists) with delivery_status complete or partial, remaining_items, and optional blocked_by; stopped, when you stop '
    + 'without a pull request. Reporting a milestone again replaces it. Never report routine status such as "developing" or "running tests". '
    + 'The comment is public: write for the people on the Issue, in the language its title and body are written in, whatever language your brief uses.',
  parameters: { type: 'object', additionalProperties: false, required: ['milestone'], properties: {
    milestone: { type: 'string', enum: ['plan', 'completed', 'stopped'] },
    conclusion: { type: 'string', description: 'plan: what your analysis found, in one to three sentences' },
    decisions: { type: 'array', maxItems: 8, description: 'plan: the design decisions you made on your own, each with its reason',
      items: { type: 'object', additionalProperties: false, required: ['decision', 'reason'], properties: { decision: text, reason: text } } },
    changes: list('plan: the main changes you will make; completed: the key points of the change you made'),
    acceptance: list('plan: how the change will be checked: the tests and criteria'),
    tests: list('completed: the tests you ran and what they showed'),
    delivery_status: { type: 'string', enum: ['complete', 'partial'], description: 'completed: whether this pull request fully resolves the target Issue (complete) or is one partial delivery step (partial); a missing declaration is treated as incomplete' },
    remaining_items: list('completed: acceptance items still unfinished for a partial delivery; required when delivery_status is partial'),
    blocked_by: list('completed: optional same-repo pull request or issue references blocking the remaining work (for example #123)'),
    reason: { type: 'string', description: 'stopped: background and concrete blocker explaining what was checked and why you stop' },
    options: { type: 'array', maxItems: 5, description: 'stopped: when multiple viable paths exist, list candidate options with one recommended option and pros and cons of each; omit for single-path blockers',
      items: { type: 'object', additionalProperties: false, required: ['option', 'pros', 'cons'], properties: {
        option: text, recommended: { type: 'boolean' }, pros: text, cons: text } } },
    human_action: { type: 'string', description: 'stopped: what a person must decide or do so that the work can go on' } } } } };

const maxText = 1500, maxStopText = 3000, maxItem = 500;
type PublicationValues = Pick<Redactor, 'publicationPattern'>;
const safe = (text: string, limit: number) => {
  text = text.trim();
  return (text.length > limit ? text.slice(0, limit) + '…' : text).replace(/<!--/g, '&lt;!--');
};
// Mask before truncating: an excerpt may cut a private key before its closing delimiter.
const excerpt = (value: unknown, limit: number, redactor: PublicationValues) => safe(publicText(String(value ?? ''), redactor), limit);

function taskInputRound(rawInput: unknown): number {
  try {
    const parsed = typeof rawInput === 'string' ? (rawInput ? JSON.parse(rawInput) : {}) : rawInput;
    const round = Number((parsed as { round?: unknown } | null)?.round ?? 1);
    return Number.isFinite(round) ? round : 1;
  } catch { return 1; }
}

const multiRoundTaskSql = (sql: Queryable) =>
  sql`(CASE WHEN coalesce(t.input->>'round','') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (t.input->>'round')::numeric > 1 ELSE false END)`;

const taskHasOpenPrSql = (sql: Queryable) =>
  sql`((t.status IN ('pr_opened','completed') AND coalesce(t.result->>'pr_url','')<>'')
    OR (t.status IN ('pr_opened','completed','succeeded')
      AND NOT (t.status='completed' AND coalesce(t.result->>'status','')='no_changes')
      AND EXISTS (SELECT 1 FROM bot_pull_requests b
        LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
        LEFT JOIN repositories r ON r.id=b.repository_id
        WHERE b.repository_id=t.repository_id AND b.source_task_id=t.id
          AND b.number>=1
          AND (coalesce(s.html_url,'')<>'' OR coalesce(r.full_name,'')<>'')
          AND coalesce(lower(s.state),'open')='open'
          AND NOT EXISTS (SELECT 1 FROM review_objects ro WHERE ro.repository_id=b.repository_id
            AND ro.kind='review.pr' AND ro.object_number=b.number AND ro.closed_at IS NOT NULL))))`;

const completeDeliverySql = (sql: Queryable) =>
  sql`(CASE WHEN pg_input_is_valid(p.milestones,'jsonb')
    THEN coalesce(
      jsonb_typeof(p.milestones::jsonb)='object'
      AND jsonb_typeof(p.milestones::jsonb->'completed')='object'
      AND jsonb_typeof(p.milestones::jsonb->'completed'->'delivery_status')='string'
      AND (p.milestones::jsonb->'completed'->>'delivery_status')='complete',
      false
    )
    ELSE false
  END)`;

const round2ImmediateFinalizeSql = (sql: Queryable) =>
  sql`(coalesce(p.settled_status,'')='pr_opened' AND NOT ${completeDeliverySql(sql)} AND p.developed_on=0)`;

/** Shared predicate for `issue_development_progress` rows that are currently due and unsettled. */
export function dueProgressWhereSql(sql: Queryable, now: number) {
  return sql`p.final=0 AND p.next_at<=${now}
    AND (
      p.pending=1
      OR (CASE WHEN ${multiRoundTaskSql(sql)}
        THEN (${round2ImmediateFinalizeSql(sql)} OR ${taskHasOpenPrSql(sql)})
        ELSE (p.settled_status IS NULL OR p.settled_status<>t.status)
      END)
    )`;
}

export interface ProgressSettleAttemptEvent {
  at: number;
  taskId: string;
  repositoryId: string;
  progressed: boolean;
}

export interface ProgressSettleWindowStats {
  attempts: number;
  no_progress_attempts: number;
  progressed: number;
}

const PROGRESS_SETTLE_HISTORY_MAX = 1024;
const PROGRESS_SETTLE_RETENTION_MS = 5 * 60_000;
const progressSettleHistory = new WeakMap<Store, ProgressSettleAttemptEvent[]>();

export function recordProgressSettleAttempt(store: Store, event: ProgressSettleAttemptEvent): void {
  let list = progressSettleHistory.get(store);
  if (!list) {
    list = [];
    progressSettleHistory.set(store, list);
  }
  list.push(event);
  const cutoff = event.at - PROGRESS_SETTLE_RETENTION_MS;
  while (list.length > 0 && (list.length > PROGRESS_SETTLE_HISTORY_MAX || list[0]!.at < cutoff)) {
    list.shift();
  }
}

export function progressSettleMetrics(store: Store, nowMs = Date.now(), windowMs = 60_000): ProgressSettleWindowStats {
  const list = progressSettleHistory.get(store);
  if (!list?.length) return { attempts: 0, no_progress_attempts: 0, progressed: 0 };
  const cutoff = nowMs - Math.max(1000, windowMs);
  let attempts = 0, noProgress = 0, progressed = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i]!;
    if (entry.at < cutoff) break;
    attempts++;
    if (entry.progressed) progressed++;
    else noProgress++;
  }
  return { attempts, no_progress_attempts: noProgress, progressed };
}

export function clearProgressSettleMetricsForTest(store: Store): void {
  progressSettleHistory.delete(store);
}

/**
 * Checks and keeps a milestone the agent reported. Returns what the agent is told: the recorded milestone, or what to correct.
 * The comment itself is written by settleProgress.
 */
export async function reportMilestone(store: Store, taskId: string, args: any): Promise<{ recorded: true; milestone: string } | { error: string; message: string }> {
  const redactor = configuredRedactor(store);
  const field = (value: unknown, limit: number) => excerpt(value, limit, redactor);
  const strings = (value: unknown) => Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim()).slice(0, 12).map(v => field(v, maxItem)) : [];
  const kind = String(args?.milestone ?? ''), invalid = (message: string) => ({ error: 'milestone_invalid', message });
  let value: any = null;
  if (kind === 'plan') {
    value = { conclusion: field(args.conclusion, maxText), changes: strings(args.changes), acceptance: strings(args.acceptance),
      decisions: (Array.isArray(args.decisions) ? args.decisions : []).filter((d: any) => typeof d?.decision === 'string' && d.decision.trim()).slice(0, 8)
        .map((d: any) => ({ decision: field(d.decision, maxItem), reason: field(d.reason, maxItem) })) };
    if (!value.conclusion || !value.changes.length) return invalid('A plan needs the conclusion of your analysis and the main changes (changes).');
  } else if (kind === 'completed') {
    const deliveryStatus = args?.delivery_status;
    if (deliveryStatus !== undefined && deliveryStatus !== 'complete' && deliveryStatus !== 'partial') {
      return invalid('delivery_status must be complete or partial.');
    }
  } else if (kind === 'stopped') {
    const options = (Array.isArray(args.options) ? args.options : [])
      .filter((o: any) => typeof o?.option === 'string' && o.option.trim())
      .slice(0, 5)
      .map((o: any) => ({
        option: field(o.option, maxItem),
        recommended: o.recommended === true,
        pros: field(o.pros, maxItem),
        cons: field(o.cons, maxItem),
      }));
    value = { reason: field(args.reason, maxStopText), human_action: field(args.human_action, maxStopText), ...(options.length ? { options } : {}) };
    if (!value.reason) return invalid('A stopped milestone needs the reason.');
  } else return invalid('milestone must be plan, completed or stopped.');
  // The comment has one language, the one its headings use (the Issue's, unless the project sets one): a milestone in the
  // other is sent back once, so the comment does not mix them. Chinese is told by its characters, as for review comments.
  return store.pg.transaction(async sql => {
    const [row] = await sql`SELECT milestones,language,final,settled_status FROM issue_development_progress WHERE task_id=${taskId} FOR UPDATE`;
    if (!row) return { error: 'milestone_unavailable', message: 'This development has no status comment yet; report the milestone again later.' };
    const [taskRow] = await sql`SELECT input FROM tasks WHERE id=${taskId}`;
    const round = taskInputRound(taskRow?.input);
    if (round > 1 && kind !== 'completed') {
      return { error: 'milestone_unavailable', message: 'Issue status milestones are only recorded during the initial development round; later rounds may only update the completed delivery declaration.' };
    }
    const milestones = JSON.parse(row.milestones);
    const roundUpdate = round > 1;
    if (kind === 'completed') {
      const existing = milestones.completed && typeof milestones.completed === 'object' && !Array.isArray(milestones.completed) ? milestones.completed : {};
      const requestedStatus = args?.delivery_status;
      const deliveryStatus = requestedStatus !== undefined ? requestedStatus : (roundUpdate ? existing.delivery_status : undefined);
      if (deliveryStatus !== undefined && deliveryStatus !== 'complete' && deliveryStatus !== 'partial') {
        return invalid('delivery_status must be complete or partial.');
      }
      const remaining = args?.remaining_items !== undefined ? strings(args.remaining_items)
        : (roundUpdate && deliveryStatus === 'partial' ? strings(existing.remaining_items) : []);
      const blockedBy = args?.blocked_by !== undefined ? strings(args.blocked_by)
        : (roundUpdate && deliveryStatus === 'partial' ? strings(existing.blocked_by) : []);
      if (deliveryStatus === 'partial' && !remaining.length) {
        return invalid('A partial delivery needs the unfinished acceptance items in remaining_items.');
      }
      const argChanges = strings(args?.changes), argTests = strings(args?.tests);
      const existingChanges = Array.isArray(existing.changes) ? existing.changes.slice(0, 12) : [];
      const existingTests = Array.isArray(existing.tests) ? existing.tests.slice(0, 12) : [];
      const changes = argChanges.length ? argChanges : (roundUpdate ? existingChanges : []);
      const tests = argTests.length ? argTests : (roundUpdate ? existingTests : []);
      if (!changes.length || !tests.length) return invalid('A completed milestone needs the key points of the change (changes) and the tests you ran (tests).');
      value = { changes, tests,
        ...(deliveryStatus ? { delivery_status: deliveryStatus } : {}),
        ...(deliveryStatus !== 'complete' && remaining.length ? { remaining_items: remaining } : {}),
        ...(deliveryStatus !== 'complete' && blockedBy.length ? { blocked_by: blockedBy } : {}) };
    }
    const chinese = /[㐀-鿿]/.test(JSON.stringify(value));
    if (row.language === 'en' && chinese) return { error: 'milestone_language', message: 'This Issue\'s status comment is in English: report the milestone again in English.' };
    if (row.language === 'zh' && !chinese) return { error: 'milestone_language', message: 'This Issue\'s status comment is in Simplified Chinese: report the milestone again in Simplified Chinese.' };
    milestones[kind] = { ...value, at: new Date().toISOString() };
    if (roundUpdate) {
      // A later round corrects only the completed delivery declaration without touching start/plan/stopped, and reopens
      // settlement so the Issue/PR cards and bot-developed label follow the corrected declaration.
      await sql`UPDATE issue_development_progress SET milestones=${JSON.stringify(milestones)},pending=1,final=0,refresh_seq=refresh_seq+1,settled_status=NULL,next_at=0,updated_at=${new Date().toISOString()} WHERE task_id=${taskId}`;
    } else {
      const nextPending = Number(row.final) === 1 ? 0 : 1;
      await sql`UPDATE issue_development_progress SET milestones=${JSON.stringify(milestones)},pending=${nextPending},refresh_seq=refresh_seq+1,next_at=0,updated_at=${new Date().toISOString()} WHERE task_id=${taskId}`;
    }
    return { recorded: true, milestone: kind };
  });
}

/**
 * The development of `task` starts or goes on: its row is created the first time, with why it started (the Manager's basis
 * and brief), the label it puts on and the language of the comment. A development that runs again (a person's retry, the
 * label added again) drops how it stopped, so the label goes back on and the comment says it is working again.
 */
export async function startProgress(store: Store, task: Row, issue: any, options?: { baseBranch?: string; defaultBranch?: string }) {
  if (taskInputRound(task.input) > 1) return;
  const now = new Date().toISOString(), id = String(task.id);
  const parsedInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
  const redactor = configuredRedactor(store);
  const resolvedBaseBranch = String(options?.baseBranch || parsedInput.base_branch || '').trim();
  const resolvedDefaultBranch = String(options?.defaultBranch || parsedInput.default_branch || '').trim();
  const nonDefaultBase = resolvedBaseBranch && resolvedDefaultBranch && resolvedBaseBranch !== resolvedDefaultBranch ? excerpt(resolvedBaseBranch, maxItem, redactor) : null;
  await store.pg.transaction(async sql => {
    const [live] = await sql`SELECT id,input FROM tasks WHERE id=${id} FOR UPDATE`;
    if (!live || taskInputRound(live.input) > 1) return;
    const [existing] = await sql`SELECT milestones,final,settled_status FROM issue_development_progress WHERE task_id=${id} FOR UPDATE`;
    if (existing) {
      if (Number(existing.final) === 1 && existing.settled_status === 'pr_opened') return;
      const milestones = JSON.parse(existing.milestones);
      delete milestones.stopped;
      if (nonDefaultBase) milestones.start = { ...(milestones.start ?? {}), base_branch: nonDefaultBase };
      else if (resolvedBaseBranch && resolvedDefaultBranch && resolvedBaseBranch === resolvedDefaultBranch && milestones.start?.base_branch) delete milestones.start.base_branch;
      await sql`UPDATE issue_development_progress SET milestones=${JSON.stringify(milestones)},final=0,pending=1,refresh_seq=refresh_seq+1,next_at=0,card_written_at=0,settled_status=NULL,closing_keyword_polls=0,updated_at=${now} WHERE task_id=${id}`;
      return;
    }
    const manager = parsedInput.manager;
    const brief = manager?.brief, basis = await taskBasis(store, id);
    const setting = (await readPolicy(store, String(task.repository_id)))?.review_language;
    const start = { ...(basis ? { basis } : {}), ...(manager?.reason ? { reason: excerpt(manager.reason, maxText, redactor) } : {}),
      ...(nonDefaultBase ? { base_branch: nonDefaultBase } : {}),
      ...(brief?.goal ? { goal: excerpt(brief.goal, maxText * 2, redactor) } : {}), ...(Array.isArray(brief?.criteria) ? { criteria: brief.criteria.slice(0, 12).map((c: unknown) => excerpt(c, maxItem, redactor)) } : {}) };
    const nhLabel = await needsHumanLabel(store, task.repository_id) || null, developing = await developingLabel(store, task.repository_id) || null;
    const [priorNeedsHuman] = nhLabel ? await sql`SELECT 1 FROM issue_development_progress
      WHERE repository_id=${String(task.repository_id)} AND number=${Number(task.object_number)} AND needs_human_on=1
        AND lower(coalesce(needs_human_label,''))=lower(${nhLabel}) LIMIT 1` : [];
    const nhOn = nhLabel && (hasLabelName(issue?.labels, nhLabel) || priorNeedsHuman) ? 1 : 0;
    await sql`INSERT INTO issue_development_progress
      (task_id,repository_id,number,language,label,needs_human_label,needs_human_on,milestones,created_at,updated_at)
      VALUES (${id},${String(task.repository_id)},${Number(task.object_number)},${reviewLanguage(setting, `${issue?.title ?? ''}\n${issue?.body ?? ''}`)},
        ${developing},${nhLabel},${nhOn},${JSON.stringify({ start })},${now},${now})
      ON CONFLICT (task_id) DO NOTHING`;
  });
}

// Stopped: the development is not working and waits for a person or has ended without a pull request. Ended: it is over.
const stoppedStates = new Set(['failed', 'cancelled', 'superseded', 'waiting_permission', 'waiting_configuration', 'waiting_environment', 'waiting_publication', 'needs_replan', 'needs_help', 'paused']);
const endedStates = new Set(['completed', 'succeeded', 'pr_opened', 'failed', 'cancelled', 'superseded']);
const silentStopCodes = new Set(['object_closed_or_draft', 'obsolete_closed', 'obsolete_superseded', 'obsolete_expired', 'user_cancel', 'manager_cancel', 'bot_pr_closed']);
function needsHumanWhenStopped(task: Row, now: ReturnType<typeof state>): boolean {
  if (!now.stopped) return false;
  if (now.status === 'superseded' || silentStopCodes.has(String(task.error_code ?? ''))) return false;
  return true;
}
/** Safety-net lookup: an open bot PR recorded in `bot_pull_requests` for this completed task. */
async function ownedOpenPrForTask(store: Store, task: Row): Promise<{ number: number; url: string } | null> {
  const [row] = await store.pg.sql`SELECT b.number,s.html_url,r.full_name
    FROM bot_pull_requests b
    LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
    LEFT JOIN repositories r ON r.id=b.repository_id
    WHERE b.repository_id=${String(task.repository_id)} AND b.source_task_id=${String(task.id)}
      AND coalesce(lower(s.state),'open')='open'
      AND NOT EXISTS (SELECT 1 FROM review_objects ro WHERE ro.repository_id=b.repository_id
        AND ro.kind='review.pr' AND ro.object_number=b.number AND ro.closed_at IS NOT NULL)
    ORDER BY b.number DESC LIMIT 1`;
  if (!row) return null;
  const prNum = Number(row.number);
  if (!Number.isSafeInteger(prNum) || prNum < 1) return null;
  const url = typeof row.html_url === 'string' && row.html_url
    ? row.html_url
    : (typeof row.full_name === 'string' && row.full_name ? `https://github.com/${row.full_name}/pull/${prNum}` : null);
  return url ? { number: prNum, url } : null;
}

/** Where the development is, from the task as the engine left it. */
function state(task: Row, owned: { number: number; url: string } | null = null) {
  const result = (() => { try { return JSON.parse(task.result || 'null'); } catch { return null; } })(), status = String(task.status);
  const unchanged = status === 'completed' && result?.status === 'no_changes';
  let pr = ['pr_opened', 'completed'].includes(status) && result?.pr_url
    ? { number: Number(result.pr_number), url: String(result.pr_url), updated: status === 'completed', result }
    : null;
  if (!pr && !unchanged && ['pr_opened', 'completed', 'succeeded'].includes(status)) {
    if (owned) pr = { number: owned.number, url: owned.url, updated: false, result: result ?? {} };
  }
  const endedWithoutPr = !pr && (status === 'completed' || status === 'succeeded');
  const stopped = !pr && (unchanged || stoppedStates.has(status) || endedStates.has(status));
  return { status, result, pr, unchanged, endedWithoutPr, stopped, ended: endedStates.has(status) };
}

type Language = 'zh' | 'en';
const words = {
  zh: { title: 'bot 开发进展', status: '状态', working: '开发中', opened: (n: number) => `已开出 PR #${n}`, updated: (n: number) => `已更新 PR #${n}`,
    partialOpened: (n: number) => `已开出部分 PR #${n}`, partialUpdated: (n: number) => `已更新部分 PR #${n}`,
    openedMissing: (n: number, i: number) => `已开出 PR #${n}（待补齐 Closes #${i}）`, updatedMissing: (n: number, i: number) => `已更新 PR #${n}（待补齐 Closes #${i}）`,
    stopped: '已停止', paused: '已暂停', endedNoPr: '已结束（未开出 PR）', ended: '已结束', endedNoPrReason: '任务已正常结束，未开出 PR。', baseBranch: '基线分支',
    basis: '开始依据', goal: '目标', criteria: '验收标准', plan: '分析与计划', conclusion: '结论', decisions: '自动做的决定', changes: '主要改动', acceptance: '验收',
    done: '完成', delivered: '已交付', pr: 'PR', highlights: '修改重点', tests: '测试', stop: '停止', reason: '原因', options: '备选方案', recommended: '推荐', pros: '优点', cons: '缺点', action: '需要人做的',
    delivery: '交付状态', deliveryComplete: '完整交付（合入关单）', deliveryCompleteMissing: '完整交付（待补齐关单关键词）', deliveryPartial: '部分交付（分步开发中）', deliveryUndeclared: '未声明交付完整度（按不完整处理）', remaining: '剩余项', blockedBy: '阻塞依赖', nextStep: '下一步',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `缺少 Closes #${i}`,
    chain: '已开出 / 已合入 PR 链', chainState: { open: '开放中', merged: '已合入', closed: '已关闭' }, chainPartial: '部分交付', chainComplete: '完整交付', chainUndeclared: '未声明交付完整度',
    escalation: '需要人工继续', escalationReason: (c: number, b: number) => `已连续开出 ${c} 个部分交付 PR，达到上限 ${b}；自动续接已停止并转 bot-needs-human。`,
    escalationAction: '请人工决定如何拆分或继续剩余验收项；确认后可重新开始开发。', nextBudget: (c: number, b: number) => `已达到连续部分交付上限（${c}/${b}），转 bot-needs-human 等待人工决定`,
    nextComplete: (i: number) => `PR 合入后自动关闭 Issue #${i}`, nextPartial: (i: number) => `继续开发剩余验收项，直至带 Closes #${i} 的收口 PR`,
    nextBlocked: '等待前置依赖合入后再继续剩余开发', nextFixKeyword: (i: number) => `请在 PR 正文补充 Closes #${i}（已提醒）`, nextUndeclared: (i: number) => `请确认该 PR 是否完整解决 Issue #${i}（完整交付需在 PR 正文写 Closes #${i}，部分交付请说明剩余事项）`,
    footer: 'bot 只在这一条评论里更新这次开发的进展。',
    label: (who: string, label: string) => `${who} 加了开发标签「${label}」`, request: (who: string, url: string | null) => `维护者 ${who} 在${url ? `[评论](${url})` : '评论'}里要求开发`,
    rule: '项目 Manager 提示词里的规则允许 bot 自行开发', own: 'bot 从 Actions 失败提报的 Issue' },
  en: { title: 'Bot development progress', status: 'Status', working: 'In development', opened: (n: number) => `Pull request #${n} opened`, updated: (n: number) => `Pull request #${n} updated`,
    partialOpened: (n: number) => `Partial pull request #${n} opened`, partialUpdated: (n: number) => `Partial pull request #${n} updated`,
    openedMissing: (n: number, i: number) => `Pull request #${n} opened (missing Closes #${i})`, updatedMissing: (n: number, i: number) => `Pull request #${n} updated (missing Closes #${i})`,
    stopped: 'Stopped', paused: 'Paused', endedNoPr: 'Ended (no pull request)', ended: 'Ended', endedNoPrReason: 'The task ended normally without opening a pull request.', baseBranch: 'Base branch',
    basis: 'Started on', goal: 'Goal', criteria: 'Acceptance criteria', plan: 'Analysis and plan', conclusion: 'Conclusion',
    decisions: 'Decisions made on its own', changes: 'Main changes', acceptance: 'Acceptance', done: 'Done', delivered: 'Delivered', pr: 'Pull request', highlights: 'Key changes', tests: 'Tests',
    stop: 'Stopped', reason: 'Reason', options: 'Candidate options', recommended: 'Recommended', pros: 'Pros', cons: 'Cons', action: 'What a person needs to do',
    delivery: 'Delivery', deliveryComplete: 'Complete delivery (closes the Issue on merge)', deliveryCompleteMissing: 'Complete delivery (closing keyword missing)', deliveryPartial: 'Partial delivery (in progress)', deliveryUndeclared: 'Delivery declaration missing (treated as incomplete)', remaining: 'Remaining', blockedBy: 'Blocked by', nextStep: 'Next step',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `Missing Closes #${i}`,
    chain: 'Opened / merged pull requests', chainState: { open: 'open', merged: 'merged', closed: 'closed' }, chainPartial: 'partial', chainComplete: 'complete', chainUndeclared: 'undeclared',
    escalation: 'Needs a person to continue', escalationReason: (c: number, b: number) => `${c} consecutive partial delivery pull requests reached the limit of ${b}; automatic continuation stopped and handed off to bot-needs-human.`,
    escalationAction: 'A person must decide how to split or continue the remaining acceptance items; development can restart after that.', nextBudget: (c: number, b: number) => `Consecutive partial delivery limit reached (${c}/${b}); waiting for a person (bot-needs-human)`,
    nextComplete: (i: number) => `Merging this pull request closes Issue #${i}`, nextPartial: (i: number) => `Continue the remaining acceptance items until a closing pull request with Closes #${i}`,
    nextBlocked: 'Wait for the blocking dependency to merge, then continue the remaining work', nextFixKeyword: (i: number) => `Add Closes #${i} to the pull request body (reminder posted)`, nextUndeclared: (i: number) => `Confirm whether this pull request completes Issue #${i} (include Closes #${i} in the PR body for complete delivery, or list the remaining items for a partial delivery)`,
    footer: 'The bot reports this development only in this comment.',
    label: (who: string, label: string) => `${who} added the development label "${label}"`, request: (who: string, url: string | null) => `maintainer ${who} asked for it in ${url ? `[a comment](${url})` : 'a comment'}`,
    rule: 'a rule of the project\'s Manager prompt lets the bot develop it on its own', own: 'the bot filed this Issue from an Actions failure' } };

// Why a development stopped when the control plane stopped it, and what a person can do, in the comment's language.
function controlStop(language: Language, status: string, code: string): { reason: string; action?: string } {
  const zh = language === 'zh';
  if (status === 'completed' || status === 'succeeded') return zh ? { reason: words.zh.endedNoPrReason } : { reason: words.en.endedNoPrReason };
  if (status === 'paused') {
    if (code === 'manager_pause') return zh ? { reason: '项目 Manager 暂停了这次开发。', action: '在控制台查看任务或点击「重试」继续。' } : { reason: 'The project Manager paused this development.', action: 'Inspect the task in the console or press Retry to continue.' };
    return zh ? { reason: '有人在控制台暂停了这次开发。', action: '在控制台的任务里点「重试」继续。' } : { reason: 'Someone paused this development in the console.', action: 'Press Retry on the task in the console to continue.' };
  }
  if (code === 'development_not_approved') return zh ? { reason: '开发标签被移除，开发停下。', action: '重新加上开发标签，开发会接着做。' } : { reason: 'The development label was removed, so the development stopped.', action: 'Add the development label again to continue it.' };
  if (code === 'object_closed_or_draft') return zh ? { reason: 'Issue 已关闭，开发取消。' } : { reason: 'The Issue was closed, so the development was cancelled.' };
  if (code === 'user_cancel') return zh ? { reason: '有人在控制台取消了这次开发。' } : { reason: 'Someone cancelled this development in the console.' };
  if (code === 'manager_cancel') return zh ? { reason: '项目 Manager 取消了这次开发（例如已有覆盖该问题的 PR 或不再需要继续）。' } : { reason: 'The project Manager cancelled this development (for example, a covering PR already exists or the work is no longer needed).' };
  if (code === 'bot_pr_closed') return zh ? { reason: '关联的 bot PR 已关闭，开发任务已自动取消。' } : { reason: 'The linked bot pull request was closed, so this development task was cancelled.' };
  if (status === 'superseded' || code === 'obsolete_superseded') return zh ? { reason: '同一 Issue 上更新的开发接手了这项工作。' } : { reason: 'A newer development of this Issue took the work over.' };
  if (status === 'needs_help') return zh ? { reason: `开发遇到需要人帮忙的问题（${code}）。`, action: '在控制台查看这个任务的说明并处理。' } : { reason: `The development needs a person's help (${code}).`, action: 'Read the task in the console and resolve what it names.' };
  if (status === 'waiting_permission') return zh ? { reason: `bot 缺少继续开发所需的权限（${code}）。`, action: '检查 GitHub App 的安装和权限，然后在控制台点「重试」。' } : { reason: `The bot lacks a permission it needs to go on (${code}).`, action: 'Check the GitHub App installation and its permissions, then press Retry in the console.' };
  if (status === 'cancelled') return zh ? { reason: `开发已取消（${code}）。` } : { reason: `The development was cancelled (${code}).` };
  return zh ? { reason: `开发失败（${code}）。`, action: '在控制台查看任务日志，处理后点「重试」。' } : { reason: `The development failed (${code}).`, action: 'Read the task log in the console, fix the cause and press Retry.' };
}

/** The status comment of a development, as it reads for the task's current state. */
export function renderProgress(row: Row, task: Row, redactor: PublicationValues = new Redactor(), now = state(task), deliverySummary?: TaskDeliverySummary | null, options: { progress?: import('../tasks/progress.js').TaskProgress | null; origin?: string | null; frozen?: { prNumber: number; url: string } | null; delivery?: DeliveryDeclaration; closingKeywordOk?: boolean | null; deliveries?: IssueDeliveryPr[]; budgetEscalated?: boolean; budgetCount?: number; budgetMax?: number; mainline?: DeliveryMainline | null } = {}): string {
  const language: Language = row.language === 'zh' ? 'zh' : 'en', w = words[language], m = JSON.parse(row.milestones || '{}');
  const delivery = options.delivery ?? deliveryDeclaration(m);
  const issueNumber = Number(row.number), closingKeywordOk = options.closingKeywordOk ?? null;
  const deliveries = Array.isArray(options.deliveries) ? options.deliveries : [];
  const budgetEscalated = options.budgetEscalated === true || Number((row as any).budget_escalated ?? 0) === 1;
  const budgetCount = Number.isFinite(Number(options.budgetCount)) ? Number(options.budgetCount) : deliveries.filter(item => item.delivery_status === 'partial').length;
  const budgetMax = Number.isFinite(Number(options.budgetMax)) ? Number(options.budgetMax) : 3;
  // Only the branch names are read: small values stay in the row (#1403).
  const taskInput = (() => { try { return JSON.parse(task.input || '{}'); } catch { return {}; } })();
  const colon = language === 'zh' ? '：' : ': ', field = (name: string, value: string) => `**${name}**${colon}${value}`;
  const bullets = (items: string[]) => items.map(item => `- ${item}`).join('\n');
  const parts: string[] = [`### ${w.title}`];
  const prStatus = now.pr
    ? (delivery.status === 'complete'
      ? (closingKeywordOk === false
        ? (now.pr.updated ? w.updatedMissing(now.pr.number, issueNumber) : w.openedMissing(now.pr.number, issueNumber))
        : (now.pr.updated ? w.updated(now.pr.number) : w.opened(now.pr.number)))
      : (now.pr.updated ? w.partialUpdated(now.pr.number) : w.partialOpened(now.pr.number)))
    : null;
  parts.push(field(w.status, prStatus ?? (now.endedWithoutPr ? w.endedNoPr : now.stopped ? (now.status === 'paused' ? w.paused : w.stopped) : w.working)));
  const start = m.start ?? {}, basis = start.basis, lines: string[] = [];
  const said = basis?.kind === 'label' ? w.label(`\`${basis.labeled_by}\``, basis.label) : basis?.kind === 'maintainer_request' ? w.request(`\`${basis.author}\``, basis.url)
    : basis?.kind === 'project_rule' ? w.rule : basis?.kind === 'own_issue' ? w.own : null;
  if (said) lines.push(field(w.basis, said + (language === 'zh' && start.reason ? `。${start.reason}` : '')));
  const displayBaseBranch = start.base_branch
    || (typeof taskInput.base_branch === 'string' && typeof taskInput.default_branch === 'string' && taskInput.base_branch.trim() && taskInput.default_branch.trim() && taskInput.base_branch.trim() !== taskInput.default_branch.trim()
      ? excerpt(taskInput.base_branch.trim(), maxItem, redactor)
      : null);
  if (displayBaseBranch) lines.push(field(w.baseBranch, `\`${displayBaseBranch}\``));
  if (start.goal) lines.push(field(w.goal, start.goal));
  if (start.criteria?.length) lines.push(`**${w.criteria}**\n${bullets(start.criteria)}`);
  if (lines.length) parts.push(lines.join('\n\n'));
  if (m.plan) parts.push([`#### ${w.plan}`, field(w.conclusion, m.plan.conclusion), ...(m.plan.decisions?.length ? [`**${w.decisions}**\n${bullets(m.plan.decisions.map((d: any) => d.reason ? `${d.decision}${colon}${d.reason}` : d.decision))}`] : []),
    `**${w.changes}**\n${bullets(m.plan.changes)}`, ...(m.plan.acceptance?.length ? [`**${w.acceptance}**\n${bullets(m.plan.acceptance)}`] : [])].join('\n\n'));
  if (options.frozen) parts.push(`> ${language === 'zh' ? `本卡已冻结并交接至 [PR #${options.frozen.prNumber} 进度卡]` : `This card is frozen and handed off to the [pull request #${options.frozen.prNumber} progress card]`}(${options.frozen.url})`);
  // A frozen Issue card hands live status over to the PR progress card; omit the live mainline block so it never
  // freezes stale gate/review/merge states on the Issue comment while keeping console/mainline links intact.
  if (options.progress || options.origin || (options.mainline && !options.frozen)) {
    const snap = renderProgressSnapshot({
      language: language as CardLanguage,
      taskId: String(row.task_id),
      progress: options.progress ?? null,
      origin: options.origin,
      repositoryId: String(row.repository_id),
      issueNumber,
      prNumber: now.pr?.number ?? null,
      mainline: options.frozen ? null : (options.mainline ?? null),
      redactor,
    });
    if (snap.length) parts.push(snap.join('\n\n'));
  }
  if (now.pr) {
    // The agent's own account of the change, or else what it said when it published (the pull request summary and tests).
    const highlights = m.completed?.changes ?? [safe(publicText(String(now.pr.result.summary ?? ''), redactor).split(/\n\s*\n/)[0]!, 600)].filter(Boolean);
    const tests = m.completed?.tests ?? (now.pr.result.validation ? publicText(testEvidence(now.pr.result), redactor).split('\n').filter(Boolean).map(line => safe(line, maxItem)) : []);
    const linkState = delivery.status === 'complete'
      ? (closingKeywordOk === false ? ` · ${w.missingClosing(issueNumber)}` : ` · ${w.closes(issueNumber)}`)
      : (delivery.declared ? ` · ${w.refs(issueNumber)}` : '');
    const nextStep = delivery.status === 'complete'
      ? (closingKeywordOk === false ? w.nextFixKeyword(issueNumber) : w.nextComplete(issueNumber))
      : (!delivery.declared ? w.nextUndeclared(issueNumber) : (budgetEscalated ? w.nextBudget(budgetCount, budgetMax) : (delivery.blocked_by.length ? w.nextBlocked : w.nextPartial(issueNumber))));
    parts.push([`#### ${delivery.status === 'complete' ? w.done : w.delivered}`,
      field(w.pr, `[#${now.pr.number}](${now.pr.url})${linkState}`),
      field(w.delivery, !delivery.declared ? w.deliveryUndeclared : (delivery.status === 'complete' ? (closingKeywordOk === false ? w.deliveryCompleteMissing : w.deliveryComplete) : w.deliveryPartial)),
      ...(highlights.length ? [`**${w.highlights}**\n${bullets(highlights)}`] : []),
      ...(tests.length ? [`**${w.tests}**\n${bullets(tests)}`] : []),
      ...(delivery.remaining_items.length ? [`**${w.remaining}**\n${bullets(delivery.remaining_items)}`] : []),
      ...(delivery.blocked_by.length ? [field(w.blockedBy, delivery.blocked_by.join(', '))] : []),
      field(w.nextStep, nextStep)].join('\n\n'));
  } else if (now.endedWithoutPr) {
    const summaryText = typeof now.result?.summary === 'string' && now.result.summary.trim() ? excerpt(now.result.summary, maxText, redactor) : null;
    const reason = (typeof m.stopped?.reason === 'string' && m.stopped.reason.trim() ? m.stopped.reason : null) ?? summaryText ?? w.endedNoPrReason;
    const humanAction = typeof m.stopped?.human_action === 'string' && m.stopped.human_action.trim() ? m.stopped.human_action : null;
    parts.push([`#### ${w.ended}`, field(w.reason, reason), ...(humanAction ? [field(w.action, humanAction)] : [])].join('\n\n'));
  } else if (now.stopped) {
    // The agent's reason when it stopped on its own (a milestone, or the summary of an unchanged tree), else the control plane's.
    const own = m.stopped ?? (now.unchanged && now.result?.summary ? { reason: excerpt(now.result.summary, maxStopText, redactor) } : null);
    const told = own ?? controlStop(language, now.status, String(task.error_code ?? now.status));
    const sep = language === 'zh' ? '；' : '; ';
    const formatOption = (o: any) => {
      const badge = o.recommended ? (language === 'zh' ? `（${w.recommended}）` : ` (${w.recommended})`) : '';
      const details = [o.pros ? `${w.pros}${colon}${o.pros}` : '', o.cons ? `${w.cons}${colon}${o.cons}` : ''].filter(Boolean).join(sep);
      return `**${o.option}**${badge}${details ? `${colon}${details}` : ''}`;
    };
    const optionBlock = Array.isArray((told as any).options) && (told as any).options.length
      ? [`**${w.options}**\n${bullets((told as any).options.map(formatOption))}`]
      : [];
    parts.push([`#### ${w.stop}`, field(w.reason, told.reason), ...optionBlock, ...(told.human_action || (told as any).action ? [field(w.action, told.human_action || (told as any).action)] : [])].join('\n\n'));
  }
  if (deliveries.length > 1 || budgetEscalated) {
    const chainItems = deliveries.map(pr => {
      const state = w.chainState[pr.state] ?? pr.state;
      const status = pr.delivery_status === 'complete' ? w.chainComplete : (pr.declared ? w.chainPartial : w.chainUndeclared);
      const link = pr.closing_keyword === 'closes' ? w.closes(issueNumber)
        : pr.closing_keyword === 'missing' ? w.missingClosing(issueNumber)
          : pr.closing_keyword === 'refs' ? w.refs(issueNumber) : '';
      const suffix = [status, state, link].filter(Boolean).join(' · ');
      return `[#${pr.number}](${pr.url ?? '#'}) · ${suffix}${pr.changes.length ? `${colon}${safe(pr.changes.slice(-2).join('; '), maxItem)}` : ''}`;
    });
    parts.push([`#### ${w.chain}`, bullets(chainItems)].join('\n\n'));
  }
  if (budgetEscalated) {
    const partialDeliveries = deliveries.filter(pr => pr.delivery_status === 'partial');
    const remaining = [...new Set([...partialDeliveries.flatMap(pr => pr.remaining_items), ...delivery.remaining_items])].filter(Boolean).slice(0, 12);
    const blockers = [...new Set([...partialDeliveries.flatMap(pr => pr.blocked_by), ...delivery.blocked_by])].filter(Boolean).slice(0, 12);
    const chainList = (partialDeliveries.length ? partialDeliveries : deliveries).map(pr => `[#${pr.number}](${pr.url ?? '#'})`).join(', ');
    parts.push([`#### ${w.escalation}`,
      field(w.reason, w.escalationReason(budgetCount, budgetMax)),
      ...(chainList ? [field(w.pr, chainList)] : []),
      ...(remaining.length ? [`**${w.remaining}**\n${bullets(remaining)}`] : []),
      ...(blockers.length ? [field(w.blockedBy, blockers.join(', '))] : []),
      field(w.action, w.escalationAction)].join('\n\n'));
  }
  if (deliverySummary?.delivery_summary) {
    // The completed milestone (and the tests it reported) waits for the pull request here, as the section above does.
    const embedded = !now.pr
      ? { ...deliverySummary.delivery_summary, milestones: deliverySummary.delivery_summary.milestones.filter(item => item.key !== 'completed'),
          verification: { ...deliverySummary.delivery_summary.verification, reported_tests: [] } }
      : deliverySummary.delivery_summary;
    parts.push(...renderDeliverySummaryMarkdown(embedded, language));
  }
  parts.push(`<sub>${w.footer}</sub>`, `<!-- dept-bot:development-status:${row.task_id} -->`);
  return publicText(parts.join('\n\n'), redactor);
}

async function addIssueLabel(github: GitHub, number: number, label: typeof developedLabel, write: GitHub['request']) {
  if (!await github.request('GET', github.path('/labels/' + encodeURIComponent(label.name)), undefined, true)) {
    await write('POST', github.path('/labels'), label).catch(error => {
      // A concurrent development may have created the label after our GET.
      if (!(error instanceof TaskError && error.code === 'github_http_422')) throw error;
    });
  }
  await write('POST', github.path(`/issues/${number}/labels`), { labels: [label.name] });
}
const maxFailures = MAX_PROGRESS_FAILURES;
const progressLeaseMs = 5 * 60_000;
/** Installation-token permissions every Issue progress settlement client needs (Issue labels/comments + PR body check and PR progress card/reminder comments). */
export const progressGithubPermissions = { issues: 'write', pull_requests: 'write', metadata: 'read' };
const closingKeywordHoldMs = 60_000, closingKeywordMaxHoldMs = 3_600_000;
/** Capped exponential wait between missing-closing-keyword rechecks: 60s, 120s, 240s, ... up to one hour. */
export function closingKeywordBackoffMs(polls: number): number {
  const count = Math.max(1, Math.trunc(Number(polls) || 0));
  return Math.min(closingKeywordHoldMs * 2 ** Math.min(count - 1, 10), closingKeywordMaxHoldMs);
}
function closingKeywordReminderBody(language: CardLanguage, taskId: string, issueNumber: number, prNumber: number): string {
  const marker = `<!-- dept-bot:closing-keyword:${taskId}:${prNumber} -->`;
  if (language === 'zh') return [
    '### bot 开发进展',
    `PR #${prNumber} 声明为完整交付 Issue #${issueNumber}，但 PR 正文缺少关闭该 Issue 的 closing keyword。请在 PR 正文中补充 \`Closes #${issueNumber}\`（或 \`Fixes #${issueNumber}\` / \`Resolves #${issueNumber}\`）；补齐后控制面会自动完成标签与进展结算。`,
    '<sub>bot 只在需要补齐 PR 正文时提醒一次。</sub>',
    marker,
  ].join('\n\n');
  return [
    '### Bot development progress',
    `Pull request #${prNumber} is declared as a complete delivery for Issue #${issueNumber}, but its body has no closing keyword for that Issue. Add \`Closes #${issueNumber}\` (or \`Fixes #${issueNumber}\` / \`Resolves #${issueNumber}\`) to the pull request body; settlement and the label complete automatically once it lands.`,
    '<sub>The bot posts this reminder once when the pull request body needs the closing keyword.</sub>',
    marker,
  ].join('\n\n');
}
const progressClock = (sql: Queryable) => sql`(extract(epoch FROM clock_timestamp())*1000)::bigint`;

interface ProgressClaim { repository: string; number: number; token: string }
function holdsProgressClaim(sql: Queryable, claim: ProgressClaim) {
  return sql`EXISTS (SELECT 1 FROM issue_progress_claims WHERE repository_id=${claim.repository} AND number=${claim.number}
    AND token=${claim.token} AND lease_until>${progressClock(sql)} FOR SHARE)`;
}

/** Settles the comment and labels while this worker owns the project/Issue pair. */
export async function settleProgress(store: Store, taskId: string, github: GitHub | (() => Promise<GitHub>), options: { now?: number; log?: (line: string) => void } = {}): Promise<boolean> {
  const sql = store.pg.sql, token = randomId(), now = progressClock(sql), attemptAt = options.now ?? Date.now();
  const [target] = await sql`SELECT repository_id,number FROM issue_development_progress WHERE task_id=${taskId}`;
  if (!target) return true;
  const repository = String(target.repository_id), number = Number(target.number);
  const [claim] = await sql`INSERT INTO issue_progress_claims (repository_id,number,token,lease_until)
    VALUES (${repository},${number},${token},${now}+${progressLeaseMs})
    ON CONFLICT (repository_id,number) DO UPDATE SET token=excluded.token,lease_until=excluded.lease_until
    WHERE issue_progress_claims.lease_until<=${now} RETURNING token`;
  if (!claim) {
    recordProgressSettleAttempt(store, { at: attemptAt, taskId, repositoryId: repository, progressed: false });
    return false;
  }
  const renew = async () => {
    const rows = await sql`UPDATE issue_progress_claims SET lease_until=${now}+${progressLeaseMs}
      WHERE repository_id=${repository} AND number=${number} AND token=${token} AND lease_until>${now} RETURNING token`;
    if (!rows.length) throw new Error('issue_progress_claim_lost');
  };
  let progressed = false;
  let githubApiUrl: string | undefined = typeof github === 'function' ? undefined : github.apiUrl;
  const resolveGithub = typeof github === 'function'
    ? async () => { const client = await github(); githubApiUrl = client.apiUrl; return client; }
    : github;
  try {
    const result = await settle(store, taskId, resolveGithub, { repository, number, token }, renew, options, () => { progressed = true; });
    recordProgressSettleAttempt(store, { at: attemptAt, taskId, repositoryId: repository, progressed: result && progressed });
    if (result) await afterPartialDeliverySettled(store, taskId, { githubUrl: githubApiUrl }).catch(error => {
      console.warn(`[delivery-continuation] partial delivery wake failed for ${taskId}: ${(error as Error)?.message}`);
      return { emitted: false, escalated: false, eventKey: null };
    });
    return result;
  } catch (error) {
    recordProgressSettleAttempt(store, { at: attemptAt, taskId, repositoryId: repository, progressed: false });
    // The final renewal while deferring a failed write can also lose the claim.
    if (error instanceof Error && error.message === 'issue_progress_claim_lost') return false;
    throw error;
  } finally {
    await sql`DELETE FROM issue_progress_claims WHERE repository_id=${repository} AND number=${number} AND token=${token}`;
  }
}
async function hasNewerIssueProgress(store: Store, row: Row): Promise<boolean> {
  const [newer] = await store.pg.sql`SELECT 1 FROM issue_development_progress
    WHERE repository_id=${String(row.repository_id)} AND number=${Number(row.number)}
      AND (created_at,seq)>(${String(row.created_at)},${Number(row.seq)}) LIMIT 1`;
  return !!newer;
}

async function settle(store: Store, taskId: string, client: GitHub | (() => Promise<GitHub>), claim: ProgressClaim, renew: () => Promise<void>, options: { now?: number; log?: (line: string) => void } = {}, markProgressed?: () => void): Promise<boolean> {
  const sql = store.pg.sql, nowMs = options.now ?? Date.now();
  const [row] = await sql<Row[]>`SELECT * FROM issue_development_progress WHERE task_id=${taskId}`;
  const [saved] = await sql`SELECT * FROM tasks WHERE id=${taskId}`;
  if (!row || !saved) return true;
  const seenRefreshSeq = String(row.refresh_seq ?? '0');
  const task = oldRow(saved);
  const update = async (fields: Record<string, unknown>) => {
    await renew();
    const patch = { ...fields, updated_at: new Date().toISOString() };
    const rows = await sql`UPDATE issue_development_progress SET ${sql(patch as never)}
      WHERE task_id=${taskId} AND ${holdsProgressClaim(sql, claim)} RETURNING task_id`;
    if (!rows.length) throw new Error('issue_progress_claim_lost');
  };
  const handedOff = row.handoff_pr != null, handoffPr = handedOff ? Number(row.handoff_pr) : null;
  const inputRound = taskInputRound(task.input), detailed = inputRound <= 1;
  let owned = ['pr_opened', 'completed', 'succeeded'].includes(String(task.status)) ? await ownedOpenPrForTask(store, task) : null;
  // Once a handed-off PR merges or closes, ownedOpenPrForTask returns null because the PR is no longer open;
  // preserve its number/URL from handoff_pr so live PR card refreshes never treat the task as ended-without-PR.
  if (!owned && handedOff && handoffPr && ['pr_opened', 'completed', 'succeeded'].includes(String(task.status))) {
    const [prMeta] = await sql`SELECT s.html_url, r.full_name
      FROM repositories r
      LEFT JOIN bot_pr_states s ON s.repository_id=r.id AND s.number=${handoffPr}
      WHERE r.id=${String(row.repository_id)} LIMIT 1`;
    const url = typeof prMeta?.html_url === 'string' && prMeta.html_url
      ? prMeta.html_url
      : (typeof prMeta?.full_name === 'string' && prMeta.full_name ? `https://github.com/${prMeta.full_name}/pull/${handoffPr}` : '');
    if (url) owned = { number: handoffPr, url };
  }
  const now = state(task, owned), number = Number(row.number);
  const milestones = (() => { try { const parsed = JSON.parse(String(row.milestones || '{}')); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; } })();
  const delivery = deliveryDeclaration(milestones), completeDelivery = delivery.status === 'complete';
  const isHandedOffRefreshRequest = Boolean(handedOff && handoffPr && Number(row.pending) === 1);
  // An already settled round 2+ PR with no complete declaration never needs GitHub again (keeps the startup/sweep
  // short-circuit free of task_logs/task_history scans) unless explicitly re-armed for a live handed-off PR card refresh.
  if (inputRound > 1 && row.settled_status === 'pr_opened' && !completeDelivery && Number(row.developed_on) === 0 && !isHandedOffRefreshRequest) {
    if (Number(row.pending) !== 0 || Number(row.final) !== 1 || Number(row.failures) !== 0 || Number(row.next_at) !== 0 || row.error != null) {
      await update({ pending: 0, final: 1, failures: 0, next_at: 0, error: null });
      markProgressed?.();
    }
    return true;
  }
  if (inputRound > 1 && !now.pr && !isHandedOffRefreshRequest) {
    if (Number(row.pending) !== 0 || Number(row.failures) !== 0 || Number(row.next_at) !== 0 || row.error != null) {
      await update({ pending: 0, failures: 0, next_at: 0, error: null });
      markProgressed?.();
    }
    return true;
  }
  // The task-only trust fields appended to the same status comment (#49 S5); a read failure leaves the existing body.
  const deliverySummary = detailed ? await readTaskDeliverySummary(store, taskId, { now: nowMs }).catch(() => null) : null;
  // Round 2+ PR settlements need the same S1 progress to preserve the card's stage/files/verification; the early
  // round>1 returns above short-circuit before any task_logs/task_history scan.
  const progress = detailed || now.pr ? await readTaskProgress(store, taskId, { now: nowMs }).catch(() => null) : null;
  const origin = consoleTaskOrigin(store);
  const language: CardLanguage = row.language === 'zh' ? 'zh' : 'en';
  const budgetEscalated = Number((row as any).budget_escalated ?? 0) === 1;
  const deliveries = now.pr || budgetEscalated ? await listIssueDeliveries(store, String(row.repository_id), number).catch(() => []) : [];
  const budgetState = deliveries.length || budgetEscalated
    ? await partialDeliveryBudgetState(store, String(row.repository_id), number).catch(() => null)
    : null;
  const budgetCount = budgetState?.count ?? deliveries.filter(item => item.delivery_status === 'partial').length;
  const budgetMax = budgetState?.budget ?? 3;
  const prCandidate = now.pr?.number ?? handoffPr;
  const [issueMainline, prMainlineRaw] = await Promise.all([
    Number.isSafeInteger(number) && number > 0
      ? loadDeliveryMainlineForObject(store, String(row.repository_id), 'issue', number).catch(() => null)
      : Promise.resolve(null),
    prCandidate && Number.isSafeInteger(prCandidate) && prCandidate > 0
      ? loadDeliveryMainlineForObject(store, String(row.repository_id), 'pr', prCandidate).catch(() => null)
      : Promise.resolve(null),
  ]);
  // Issue comments always show the Issue mainline; PR progress cards always show that PR's own mainline
  // (falling back to the Issue mainline only if the PR object is not yet indexed).
  const prMainline = prMainlineRaw ?? issueMainline;
  const makeIssueBody = (redactor: PublicationValues, frozen?: { prNumber: number; url: string } | null, closingKeywordOk: boolean | null = null) =>
    renderProgress(row, task, redactor, now, deliverySummary, { progress, origin, frozen, delivery, closingKeywordOk, deliveries, budgetEscalated, budgetCount, budgetMax, mainline: issueMainline });
  const makePrSection = (redactor: PublicationValues, prNumber: number, closingKeywordOk: boolean | null = null) =>
    renderProgressCard({ language, taskId, task: task as any, milestones, progress, origin, repositoryId: String(row.repository_id), prNumber, issueNumber: number,
      pr: now.pr ? { number: now.pr.number, updated: now.pr.updated } : (handedOff && handoffPr && ['pr_opened', 'completed', 'succeeded'].includes(now.status) ? { number: handoffPr, updated: now.status === 'completed' } : null),
      closingKeywordOk, redactor, mainline: prMainline,
      deliveries, budgetEscalated, budgetCount, budgetMax });
  const supersededByNewer = await hasNewerIssueProgress(store, row);
  const wanted = !now.pr && !now.stopped ? developingIssueLabel(String(row.label ?? '')) : null;
  // An older development settling after a newer one started on the same Issue must not remove the newer task's
  // developing label or re-add needs_human_label; the newer row owns the Issue's label state.
  const changeDeveloping = !supersededByNewer && (!!wanted !== !!row.label_on);
  const nhDef = needsHumanIssueLabel(String(row.needs_human_label ?? ''));
  const wantNeedsHuman = !!nhDef && (needsHumanWhenStopped(task, now) || budgetEscalated);
  const changeNeedsHuman = !supersededByNewer && !!nhDef && wantNeedsHuman !== !!row.needs_human_on;
  const settledFromRow = async () => {
    await renew();
    const rows = await sql`UPDATE issue_development_progress SET settled_status=${now.status},pending=0,final=${now.ended ? 1 : 0},
      failures=0,next_at=0,error=NULL,closing_keyword_polls=0,updated_at=${new Date().toISOString()}
      WHERE task_id=${taskId} AND milestones=${String(row.milestones)} AND refresh_seq=${seenRefreshSeq} AND ${holdsProgressClaim(sql, claim)}
        AND EXISTS (SELECT 1 FROM tasks WHERE id=${taskId} AND status=${now.status}) RETURNING task_id`;
    if (rows.length > 0) markProgressed?.();
  };
  const settledNoop = async () => {
    if (row.settled_status !== now.status || Number(row.pending) !== 0 || Number(row.final) !== (now.ended ? 1 : 0) || Number(row.failures) !== 0 || Number(row.next_at) !== 0 || row.error != null) await settledFromRow();
  };
  const alreadySettledHandoffRefresh = Boolean(
    handedOff
    && handoffPr
    && Number(row.pending) === 1
    && row.settled_status === now.status
    && !changeDeveloping
    && !changeNeedsHuman
    && !budgetEscalated
    && row.error !== 'pr_body_missing_closing_keyword'
    && (!completeDelivery
      ? Number(row.developed_on) === 0
      : (inputRound <= 1 && Number(row.developed_on) === 1 && Number(row.closing_keyword_pr ?? 0) === handoffPr && Number(row.closing_keyword_ok) === 1)),
  );
  let connectedGithub: GitHub | null = typeof client === 'function' ? null : client;
  try {
    if (alreadySettledHandoffRefresh && handoffPr) {
      const storedClosingOk = completeDelivery ? true : null;
      const baseRedactor = registeredRedactor(store);
      const preSection = makePrSection(baseRedactor, handoffPr, storedClosingOk);
      const preDigest = sha(preSection);
      if (preDigest === row.pr_card_sha) {
        await settledFromRow();
        return true;
      }
      const lastWrite = Number(row.card_written_at || 0);
      const prTerminal = Boolean(prMainline && (prMainline.merged || prMainline.github_state === 'closed'));
      if (!prTerminal && !!lastWrite && nowMs - lastWrite < PROGRESS_CARD_MIN_INTERVAL_MS) {
        await renew();
        const deferred = await sql`UPDATE issue_development_progress
          SET pending=1, next_at=${lastWrite + PROGRESS_CARD_MIN_INTERVAL_MS}, updated_at=${new Date().toISOString()}
          WHERE task_id=${taskId} AND refresh_seq=${seenRefreshSeq} AND ${holdsProgressClaim(sql, claim)}
          RETURNING task_id`;
        if (deferred.length > 0) markProgressed?.();
        return true;
      }
      const github = typeof client === 'function' ? (connectedGithub = await client()) : client;
      const write: GitHub['request'] = async (...args) => {
        await renew();
        return github.request(...args);
      };
      const redactor = registeredRedactor(store);
      for (const value of github.redactor?.values ?? []) redactor.add(value);
      const section = makePrSection(redactor, handoffPr, storedClosingOk);
      const digest = sha(section);
      if (digest !== row.pr_card_sha) {
        const indexedAnchor = await indexedReviewSummary(store, row.repository_id as string, handoffPr);
        let anchor = indexedAnchor, currentBody: string | null = null, stale: string | null = null;
        if (anchor) {
          const current = await write('GET', github.path('/issues/comments/' + anchor), undefined, true);
          if (current && typeof current.body === 'string') currentBody = current.body;
          else anchor = null;
        }
        const body = upsertProgressCardSection(currentBody ?? '', taskId, section);
        let id = anchor;
        if (anchor) {
          if (body !== currentBody) {
            try {
              await write('PATCH', github.path('/issues/comments/' + anchor), { body });
            } catch (error) {
              if (!(error instanceof TaskError && error.code === 'github_permission_403')) throw error;
              stale = anchor; anchor = null;
            }
          }
        }
        if (!anchor) {
          const startMarker = progressCardBounds(taskId).start;
          const made = (await github.pages(github.path(`/issues/${handoffPr}/comments`))).find(c => String(c.id) !== String(stale ?? '') && String(c.user?.id) === github.actorId && String(c.body ?? '').includes(startMarker));
          let created = made;
          if (made) {
            if (String(made.body) !== body) { const updated = await write('PATCH', github.path('/issues/comments/' + made.id), { body }); created = updated ?? made; }
          } else created = await write('POST', github.path(`/issues/${handoffPr}/comments`), { body });
          id = String(created.id);
          await saveReviewSummary(store, String(row.repository_id), handoffPr, id, indexedAnchor, new Date(nowMs).toISOString());
        }
        await update({ pr_card_sha: digest, card_written_at: nowMs });
      }
      await settledFromRow();
      return true;
    }
    if (typeof client === 'function' && !now.pr && !changeDeveloping && !changeNeedsHuman) {
      const redactor = registeredRedactor(store);
      if (sha(makeIssueBody(redactor)) === row.body_sha) { await settledNoop(); return true; }
    }
    if (typeof client === 'function' && now.pr && inputRound <= 1 && !changeDeveloping && !changeNeedsHuman) {
      const settledComplete = completeDelivery && row.settled_status === now.status && Number(row.final) === 1 && Number(row.pending) === 0
        && Number(row.developed_on) === 1 && Number(row.closing_keyword_pr ?? 0) === now.pr.number && Number(row.closing_keyword_ok) === 1 && !row.needs_human_on;
      const settledPartial = !completeDelivery && row.settled_status === now.status && Number(row.final) === 1 && Number(row.pending) === 0
        && Number(row.developed_on) === 0 && !row.needs_human_on;
      if (handedOff && (settledComplete || settledPartial)) {
        const redactor = registeredRedactor(store);
        if (sha(makePrSection(redactor, handoffPr!, settledComplete ? true : null)) === row.pr_card_sha) { await settledFromRow(); return true; }
      } else if (!handedOff && settledPartial) {
        const redactor = registeredRedactor(store);
        if (sha(makeIssueBody(redactor, null, null)) === row.body_sha) { await settledFromRow(); return true; }
      }
    }
    const github = typeof client === 'function' ? (connectedGithub = await client()) : client;
    const write: GitHub['request'] = async (...args) => {
      await renew();
      return github.request(...args);
    };
    let closingKeywordOk: boolean | null = null, holdForKeyword = false;
    if (now.pr && completeDelivery) {
      const pr = await write('GET', github.path('/pulls/' + now.pr.number), undefined, true);
      if (!pr || typeof pr !== 'object') throw new TaskError('github_pull_request_unreadable');
      const repoFullName = String(github.fullName || '').trim()
        || String((await sql`SELECT full_name FROM repositories WHERE id=${String(row.repository_id)}`)[0]?.full_name || '');
      closingKeywordOk = hasClosingKeywordForIssue(typeof pr.body === 'string' ? pr.body : '', repoFullName, number, now.pr.number);
      const prClosed = String((pr as any).state ?? '').toLowerCase() === 'closed' || (pr as any).merged === true;
      // A closed/merged pull request can no longer receive a closing keyword: finalize the row instead of polling forever.
      holdForKeyword = !closingKeywordOk && !prClosed;
    }
    const keywordFields = now.pr
      ? (completeDelivery
        ? { closing_keyword_pr: now.pr.number, closing_keyword_ok: closingKeywordOk ? 1 : 0, closing_keyword_checked_at: new Date(nowMs).toISOString() }
        : { closing_keyword_pr: null, closing_keyword_ok: 0, closing_keyword_checked_at: new Date(nowMs).toISOString() })
      : {};
    const qualified = !!now.pr && completeDelivery && !!closingKeywordOk;
    const markDeveloped = !supersededByNewer && qualified && (Number(row.developed_on) !== 1 || row.settled_status !== now.status || !!row.needs_human_on);
    const removeDeveloped = !supersededByNewer && !!now.pr && !qualified && (Number(row.developed_on) === 1 || row.settled_status !== now.status || !!row.needs_human_on);
    const handoffNeeded = !handedOff && !!now.pr && !holdForKeyword;
    const settled = async () => {
      await renew();
      const closingPr = now.pr ? (completeDelivery ? now.pr.number : null) : row.closing_keyword_pr;
      const closingOk = now.pr ? (completeDelivery && closingKeywordOk ? 1 : 0) : Number(row.closing_keyword_ok ?? 0);
      const checkedAt = now.pr ? new Date(nowMs).toISOString() : row.closing_keyword_checked_at;
      // A milestone or PR state refresh recorded while this worker was writing still needs a later pass.
      const rows = await sql`UPDATE issue_development_progress SET settled_status=${now.status},pending=0,final=${now.ended ? 1 : 0},
        failures=0,next_at=0,error=NULL,closing_keyword_polls=0,closing_keyword_pr=${closingPr ?? null},closing_keyword_ok=${closingOk},closing_keyword_checked_at=${checkedAt ?? null},updated_at=${new Date().toISOString()}
        WHERE task_id=${taskId} AND milestones=${String(row.milestones)} AND refresh_seq=${seenRefreshSeq} AND ${holdsProgressClaim(sql, claim)}
          AND EXISTS (SELECT 1 FROM tasks WHERE id=${taskId} AND status=${now.status})
        RETURNING task_id`;
      if (rows.length > 0) {
        markProgressed?.();
      } else {
        await sql`UPDATE issue_development_progress SET settled_status=${now.status},
          failures=0,error=NULL,closing_keyword_polls=0,closing_keyword_pr=${closingPr ?? null},closing_keyword_ok=${closingOk},closing_keyword_checked_at=${checkedAt ?? null},updated_at=${new Date().toISOString()}
          WHERE task_id=${taskId} AND milestones=${String(row.milestones)} AND ${holdsProgressClaim(sql, claim)}
            AND EXISTS (SELECT 1 FROM tasks WHERE id=${taskId} AND status=${now.status})`;
      }
    };
    const holdKeyword = async () => {
      await renew();
      const polls = Math.min(Number(row.closing_keyword_polls ?? 0) + 1, 1000);
      const rows = await sql`UPDATE issue_development_progress SET pending=1,next_at=${nowMs + closingKeywordBackoffMs(polls)},
        error='pr_body_missing_closing_keyword',final=0,closing_keyword_polls=${polls},closing_keyword_pr=${now.pr!.number},closing_keyword_ok=0,
        closing_keyword_checked_at=${new Date(nowMs).toISOString()},updated_at=${new Date().toISOString()}
        WHERE task_id=${taskId} AND milestones=${String(row.milestones)} AND ${holdsProgressClaim(sql, claim)}
          AND EXISTS (SELECT 1 FROM tasks WHERE id=${taskId} AND status=${now.status}) RETURNING task_id`;
      if (rows.length > 0) markProgressed?.();
    };
    if (typeof client === 'function' && !changeDeveloping && !changeNeedsHuman && !markDeveloped && !removeDeveloped && !holdForKeyword && !handoffNeeded) {
      const redactor = registeredRedactor(store);
      if (handedOff) {
        if (sha(makePrSection(redactor, handoffPr!, closingKeywordOk)) === row.pr_card_sha) { await settled(); return true; }
      } else if (sha(makeIssueBody(redactor, null, closingKeywordOk)) === row.body_sha) { await settled(); return true; }
    }
    if (changeDeveloping) {
      if (wanted) await addIssueLabel(github, number, wanted, write);
      else await write('DELETE', github.path(`/issues/${number}/labels/${encodeURIComponent(row.label)}`), undefined, true);
      await update({ label_on: wanted ? 1 : 0 });
    }
    if (changeNeedsHuman && nhDef) {
      if (wantNeedsHuman) await addIssueLabel(github, number, nhDef, write);
      else await write('DELETE', github.path(`/issues/${number}/labels/${encodeURIComponent(nhDef.name)}`), undefined, true);
      await update({ needs_human_on: wantNeedsHuman ? 1 : 0 });
      if (!wantNeedsHuman) {
        await renew();
        await sql`UPDATE issue_development_progress SET needs_human_on=0 WHERE repository_id=${String(row.repository_id)}
          AND number=${number} AND task_id<>${taskId} AND needs_human_on=1 AND ${holdsProgressClaim(sql, claim)} RETURNING task_id`;
      }
    }
    // The PR label and the linked comment can succeed independently. Keep the row pending until both are on GitHub.
    let labelError: unknown;
    if (markDeveloped) {
      try {
        await addIssueLabel(github, number, developedLabel, write);
        await update({ settled_status: now.status, pending: 1, developed_on: 1, ...keywordFields });
      } catch (error) { labelError = error; }
    } else if (removeDeveloped) {
      try {
        await write('DELETE', github.path(`/issues/${number}/labels/${encodeURIComponent(developedLabel.name)}`), undefined, true);
        await update({ settled_status: now.status, pending: 1, developed_on: 0, ...keywordFields });
      } catch (error) { labelError = error; }
    }
    if (holdForKeyword && now.pr && Number(row.closing_keyword_reminder_pr ?? 0) !== now.pr.number) {
      const marker = `<!-- dept-bot:closing-keyword:${taskId}:${now.pr.number} -->`;
      const existing = (await github.pages(github.path(`/issues/${now.pr.number}/comments`)))
        .find(c => String(c.user?.id) === github.actorId && String(c.body ?? '').includes(marker));
      if (!existing) await write('POST', github.path(`/issues/${now.pr.number}/comments`), { body: closingKeywordReminderBody(language, taskId, number, now.pr.number) });
      await update({ closing_keyword_reminder_pr: now.pr.number });
    }
    const redactor = registeredRedactor(store);
    for (const value of github.redactor?.values ?? []) redactor.add(value);
    const lastWrite = Number(row.card_written_at || 0);
    const throttled = !budgetEscalated && !now.ended && !now.stopped && !!lastWrite && nowMs - lastWrite < PROGRESS_CARD_MIN_INTERVAL_MS;
    const deferCard = async () => {
      await update({ pending: 1, next_at: lastWrite + PROGRESS_CARD_MIN_INTERVAL_MS });
      markProgressed?.();
    };
    const saveIssueComment = async (body: string, digest: string) => {
      const marker = `<!-- dept-bot:development-status:${taskId} -->`;
      let id: string | null = row.comment_id ? String(row.comment_id) : null;
      if (id) {
        try {
          if (!await write('PATCH', github.path('/issues/comments/' + id), { body }, true)) id = null;
          else await update({ body_sha: digest, card_written_at: nowMs });
        } catch (error) {
          // Editing a comment created by an earlier GitHub App returns non-rate-limit 403; fall back to posting a new
          // comment and updating comment_id. A subsequent 403 on POST still surfaces as github_permission_403.
          if (error instanceof TaskError && error.code === 'github_permission_403') id = null;
          else throw error;
        }
      }
      if (!id) {
        // A create whose answer was lost may still have made the comment: find it by its marker before creating another.
        const made = row.posting ? (await github.pages(github.path(`/issues/${number}/comments`))).find(c => String(c.user?.id) === github.actorId && String(c.body ?? '').includes(marker)) : null;
        if (made && String(made.body) !== body) await write('PATCH', github.path('/issues/comments/' + made.id), { body });
        await update({ posting: 1 });
        const created = made ?? await write('POST', github.path(`/issues/${number}/comments`), { body });
        await update({ comment_id: String(created.id), posting: 0, body_sha: digest, card_written_at: nowMs });
      }
    };
    // Writes this task's section into the single PR summary comment anchored by review_summaries, creating that comment
    // once when the PR has none yet. Returns the comment id and URL; never replaces other blocks or creates a second card.
    const writePrCard = async (prNumber: number, section: string, prUrl: string): Promise<{ id: string; url: string; digest: string }> => {
      const digest = sha(section), indexedAnchor = await indexedReviewSummary(store, row.repository_id as string, prNumber);
      let anchor = indexedAnchor, currentBody: string | null = null, url: string | null = null, stale: string | null = null;
      if (anchor) {
        const current = await write('GET', github.path('/issues/comments/' + anchor), undefined, true);
        if (current && typeof current.body === 'string') { currentBody = current.body; url = typeof current.html_url === 'string' ? current.html_url : null; }
        else anchor = null;
      }
      const body = upsertProgressCardSection(currentBody ?? '', taskId, section);
      let id = anchor;
      if (anchor) {
        if (body !== currentBody) {
          try {
            const updated = await write('PATCH', github.path('/issues/comments/' + anchor), { body });
            if (updated && typeof updated.html_url === 'string') url = updated.html_url;
          } catch (error) {
            // A review summary written by another GitHub App returns non-rate-limit 403: post its updated body as the new
            // single summary anchor and rebind review_summaries, as Publisher.summary does for its own edits.
            if (!(error instanceof TaskError && error.code === 'github_permission_403')) throw error;
            stale = anchor; anchor = null; url = null;
          }
        }
      }
      if (!anchor) {
        const startMarker = progressCardBounds(taskId).start;
        const made = (await github.pages(github.path(`/issues/${prNumber}/comments`))).find(c => String(c.id) !== String(stale ?? '') && String(c.user?.id) === github.actorId && String(c.body ?? '').includes(startMarker));
        let created = made;
        if (made) {
          if (String(made.body) !== body) { const updated = await write('PATCH', github.path('/issues/comments/' + made.id), { body }); created = updated ?? made; }
        } else created = await write('POST', github.path(`/issues/${prNumber}/comments`), { body });
        id = String(created.id);
        if (typeof created.html_url === 'string') url = created.html_url;
        await saveReviewSummary(store, String(row.repository_id), prNumber, id, indexedAnchor, new Date(nowMs).toISOString());
      }
      const finalId = String(id);
      if (!url) url = `${prUrl}#issuecomment-${finalId}`;
      await update({ pr_card_sha: digest, card_written_at: nowMs });
      return { id: finalId, url, digest };
    };
    if (handoffNeeded && now.pr) {
      // Hand off once: write the live PR summary card first, then freeze the Issue card with a link to it.
      const section = makePrSection(redactor, now.pr.number, closingKeywordOk);
      const card = await writePrCard(now.pr.number, section, now.pr.url);
      const frozenBody = makeIssueBody(redactor, { prNumber: now.pr.number, url: card.url }, closingKeywordOk), frozenDigest = sha(frozenBody);
      if (frozenDigest !== row.body_sha || !row.comment_id) await saveIssueComment(frozenBody, frozenDigest);
      await update({ handoff_pr: now.pr.number, handoff_at: new Date(nowMs).toISOString(), pr_card_sha: card.digest, card_written_at: nowMs });
      if (labelError) throw labelError;
      await settled();
      return true;
    }
    if (handedOff && handoffPr) {
      // Budget escalation after handoff refreshes the frozen Issue card too (idempotent via body_sha).
      if (budgetEscalated) {
        const fullName = String(github.fullName || '').trim();
        const frozenUrl = now.pr?.url ?? (/^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${handoffPr}` : '');
        const frozenBody = makeIssueBody(redactor, { prNumber: handoffPr, url: frozenUrl }, closingKeywordOk);
        const frozenDigest = sha(frozenBody);
        if (frozenDigest !== row.body_sha || !row.comment_id) await saveIssueComment(frozenBody, frozenDigest);
      }
      const section = makePrSection(redactor, handoffPr, closingKeywordOk), digest = sha(section);
      if (digest !== row.pr_card_sha) {
        if (throttled) { await deferCard(); return true; }
        await writePrCard(handoffPr, section, now.pr?.url ?? '');
      }
      if (labelError) throw labelError;
      if (holdForKeyword) { await holdKeyword(); return true; }
      await settled();
      return true;
    }
    const body = makeIssueBody(redactor, null, closingKeywordOk), digest = sha(body);
    if (digest !== row.body_sha) {
      if (throttled) { await deferCard(); return true; }
      await saveIssueComment(body, digest);
    }
    if (labelError) throw labelError;
    if (holdForKeyword) { await holdKeyword(); return true; }
    await settled();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'issue_progress_claim_lost') return false;
    await renew();
    await deferProgress(
      store,
      taskId,
      error instanceof TaskError ? error.code : 'progress_write_failed',
      claim,
      sanitizeProgressErrorDetail(store, error, connectedGithub),
      options.log,
    );
    return false;
  }
}

function sanitizeProgressErrorDetail(store: Store, error: unknown, github?: GitHub | null): string {
  const raw = error instanceof TaskError
    ? (error.detail || error.message)
    : error instanceof Error
      ? error.message
      : String(error ?? '');
  if (!raw) return '';
  let redactor: Redactor;
  try { redactor = registeredRedactor(store); } catch { redactor = new Redactor(); }
  for (const value of github?.redactor?.values ?? []) redactor.add(value);
  if (github?.token) redactor.add(github.token);
  const masked = publicText(raw, redactor)
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [REDACTED]')
    .replace(/\b(token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b((?:access_)?token=)\S+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return masked.length > 240 ? `${masked.slice(0, 239)}…` : masked;
}

/**
 * A write to the Issue failed, or no client could be made for it: try again later, waiting longer each time. A development
 * whose Issue cannot be written for hours is given up; the task itself is not affected.
 */
async function deferProgress(
  store: Store,
  taskId: string,
  code: string,
  claim: ProgressClaim,
  detail = '',
  log: (line: string) => void = line => console.warn(line),
) {
  const sql = store.pg.sql, now = Date.now();
  const [updated] = await sql<{ failures: number; next_at: string | number; final: number }[]>`UPDATE issue_development_progress SET failures=failures+1,error=${code},pending=1,
    next_at=${now}+least(30000 * power(2, least(failures, 12)), 3600000)::bigint,
    final=CASE WHEN failures+1>=${maxFailures} THEN 1 ELSE 0 END,updated_at=${new Date(now).toISOString()}
    WHERE task_id=${taskId} AND ${holdsProgressClaim(sql, claim)}
    RETURNING failures,next_at,final`;
  if (!updated) return;
  const failures = Number(updated.failures);
  const nextAt = Number(updated.next_at);
  const gaveUp = Number(updated.final) === 1 ? ' final=1' : '';
  const suffix = detail ? ` detail=${detail}` : '';
  log(`[issue-progress] deferred task_id=${taskId} repository_id=${claim.repository} error=${code} failures=${failures} next_at=${nextAt}${gaveUp}${suffix}`);
}

/**
 * Idempotent startup cleanup for pre-existing stuck multi-round (`round > 1`) progress rows:
 * - Rows already settled as `pr_opened` with `final = 0` that require no further delivery/label reconciliation
 *   (`!completeDelivery && developed_on = 0`) are finalized (`final = 1, pending = 0, failures = 0, next_at = 0,
 *   error = NULL`) while strictly preserving `settled_status = 'pr_opened'`.
 * - Any remaining `final = 0` rows whose round > 1 task currently has no open PR have their pending/retry fields
 *   cleared (`pending = 0, failures = 0, next_at = 0, error = NULL`) while keeping `settled_status` and `final = 0`
 *   intact so a later PR opening/update still settles normally without spinning.
 */
export async function settleStuckMultiRoundProgress(store: Store): Promise<number> {
  const sql = store.pg.sql;
  const now = new Date().toISOString();
  const finalized = await sql`UPDATE issue_development_progress p
    SET pending=0,final=1,failures=0,next_at=0,error=NULL,updated_at=${now}
    FROM tasks t
    WHERE t.id=p.task_id
      AND p.final=0
      AND p.handoff_pr IS NULL
      AND ${round2ImmediateFinalizeSql(sql)}
      AND coalesce(p.error,'')<>'pr_body_missing_closing_keyword'
      AND ${multiRoundTaskSql(sql)}
    RETURNING p.task_id`;
  const cleared = await sql`UPDATE issue_development_progress p
    SET pending=0,failures=0,next_at=0,error=NULL,updated_at=${now}
    FROM tasks t
    WHERE t.id=p.task_id
      AND p.final=0
      AND NOT ${round2ImmediateFinalizeSql(sql)}
      AND (p.pending=1 OR p.failures>0 OR p.next_at>0 OR p.error IS NOT NULL)
      AND ${multiRoundTaskSql(sql)}
      AND NOT ${taskHasOpenPrSql(sql)}
    RETURNING p.task_id`;
  return finalized.length + cleared.length;
}

/** The developments whose Issue is behind their state: a write to retry, or a state the sweep has not settled yet. */
export async function dueProgress(store: Store, now = Date.now()): Promise<{ task_id: string; repository_id: string }[]> {
  const sql = store.pg.sql;
  return sql<{ task_id: string; repository_id: string }[]>`SELECT p.task_id,p.repository_id
    FROM issue_development_progress p JOIN tasks t ON t.id=p.task_id
    WHERE ${dueProgressWhereSql(sql, now)}
    ORDER BY p.repository_id,p.updated_at LIMIT 50`;
}

export interface DueProgressBacklogSummary {
  due_count: number;
  pending_due_count: number;
  unsettled_due_count: number;
  multi_round_due_count: number;
  oldest_due_updated_at: string | null;
  top_repositories: { repository_id: string; repository_name: string; due_count: number }[];
}

/**
 * Inspects due/unsettled `issue_development_progress` rows using the exact same predicate as `dueProgress()`.
 * Used by runtime health monitoring to detect stuck progress settlement or multi-round spin loops.
 */
export async function inspectDueProgressBacklog(store: Store, now = Date.now()): Promise<DueProgressBacklogSummary> {
  const sql = store.pg.sql;
  const [summary] = await sql<{
    due_count: number;
    pending_due_count: number;
    unsettled_due_count: number;
    multi_round_due_count: number;
    oldest_due_updated_at: string | null;
  }[]>`SELECT
      count(*)::int AS due_count,
      count(*) FILTER (WHERE p.pending = 1)::int AS pending_due_count,
      count(*) FILTER (WHERE p.pending = 0)::int AS unsettled_due_count,
      count(*) FILTER (WHERE ${multiRoundTaskSql(sql)})::int AS multi_round_due_count,
      min(p.updated_at) AS oldest_due_updated_at
    FROM issue_development_progress p JOIN tasks t ON t.id=p.task_id
    WHERE ${dueProgressWhereSql(sql, now)}`;
  const dueCount = Number(summary?.due_count ?? 0);
  let topRepositories: { repository_id: string; repository_name: string; due_count: number }[] = [];
  if (dueCount > 0) {
    const rows = await sql<{ repository_id: string; due_count: number }[]>`SELECT
        p.repository_id, count(*)::int AS due_count
      FROM issue_development_progress p JOIN tasks t ON t.id=p.task_id
      WHERE ${dueProgressWhereSql(sql, now)}
      GROUP BY p.repository_id
      ORDER BY due_count DESC, p.repository_id ASC
      LIMIT 3`;
    topRepositories = rows.map(row => {
      const repoId = String(row.repository_id);
      return {
        repository_id: repoId,
        repository_name: store.directory.project(repoId)?.full_name ?? repoId,
        due_count: Number(row.due_count ?? 0),
      };
    });
  }
  return {
    due_count: dueCount,
    pending_due_count: Number(summary?.pending_due_count ?? 0),
    unsettled_due_count: Number(summary?.unsettled_due_count ?? 0),
    multi_round_due_count: Number(summary?.multi_round_due_count ?? 0),
    oldest_due_updated_at: summary?.oldest_due_updated_at ? String(summary.oldest_due_updated_at) : null,
    top_repositories: topRepositories,
  };
}
