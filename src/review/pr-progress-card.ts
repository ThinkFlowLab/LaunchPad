import type { Store } from '../storage/database.js';
import type { TaskProgress } from '../tasks/progress.js';
import { configuredRedactor, publicText } from '../core/redaction.js';
import type { Redactor } from '../../runner/credential-redaction.mjs';
import { consoleOriginCandidates } from '../public-board/state.js';
import { readTaskProgress } from '../tasks/progress.js';
import { deliveryDeclaration } from './delivery-state.js';
import { listIssueDeliveries, partialDeliveryBudgetState, type IssueDeliveryPr } from './delivery-history.js';
import { loadDeliveryMainlineForObject } from '../board/delivery-progress.js';
import { pickGoverningPr, type CompletingReviewOverride, type DeliveryMainline, type DeliveryStage } from '../board/delivery-timeline.js';
import { sha } from '../agent/common.js';
import { PROGRESS_CARD_MIN_INTERVAL_MS } from './progress-refresh.js';
export { PROGRESS_CARD_MIN_INTERVAL_MS } from './progress-refresh.js';

/**
 * The single throttled in-place development progress card (#49 S2). The card is rendered from structured, already-recorded
 * task facts only (milestones, S1 progress fields: stage, files, local verification and timing) plus a console link. It
 * never reads model messages, raw tool output or logs, and every dynamic string passes the configured redactor.
 */

const MAX_FILES = 12, MAX_COMMANDS = 5, MAX_ITEMS = 8;
type PublicationValues = Pick<Redactor, 'publicationPattern'>;
export type CardLanguage = 'zh' | 'en';
const stages: Record<string, { zh: string; en: string }> = {
  understand: { zh: '理解与方案', en: 'Understanding and plan' },
  code: { zh: '代码修改', en: 'Code changes' },
  verify: { zh: '本地验证', en: 'Local verification' },
  qa: { zh: '独立 QA', en: 'Independent QA' },
  publish: { zh: '发布', en: 'Publish' },
};
const mainlineStageIcons: Record<string, string> = {
  done: '✓',
  active: '●',
  blocked: '!',
  failed: '✕',
  waiting: '◷',
  skipped: '–',
  not_started: '○',
  unknown: '?',
};
const mainlineStageTitles: Record<string, { zh: string; en: string }> = {
  issue: { zh: 'Issue', en: 'Issue' },
  pr: { zh: 'PR', en: 'PR' },
  gate: { zh: '门禁', en: 'Gate' },
  review: { zh: '检视', en: 'Review' },
  merge: { zh: '合入', en: 'Merge' },
};
const words = {
  zh: { title: '开发进度卡', status: '状态', working: '开发中', opened: (n: number) => `已开出 PR #${n}`, updated: (n: number) => `已更新 PR #${n}`,
    partialOpened: (n: number) => `已开出部分 PR #${n}`, partialUpdated: (n: number) => `已更新部分 PR #${n}`,
    openedMissing: (n: number, i: number) => `已开出 PR #${n}（待补齐 Closes #${i}）`, updatedMissing: (n: number, i: number) => `已更新 PR #${n}（待补齐 Closes #${i}）`,
    stopped: '已停止', paused: '已暂停', ended: '已结束', done: '完成', stage: '阶段', elapsed: '已耗时', plan: '方案要点', conclusion: '结论',
    decisions: '自动做的决定', changes: '主要改动', acceptance: '验收', scope: '已改范围', changed: '已改', proposed: '拟改', none: '暂无',
    verification: '验证态', unverified: '没有测试、类型检查、lint 或构建命令的运行记录', passed: '通过', failed: '失败', running: '运行中', tests: '测试', stoppedReason: '停止原因', action: '需要人做的',
    pr: 'PR', delivery: '交付状态', deliveryComplete: '完整交付（合入关单）', deliveryCompleteMissing: '完整交付（待补齐关单关键词）', deliveryPartial: '部分交付（分步开发中）', deliveryUndeclared: '未声明交付完整度（按不完整处理）', remaining: '剩余项', blockedBy: '阻塞依赖', nextStep: '下一步',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `缺少 Closes #${i}`,
    chain: '已开出 / 已合入 PR 链', chainState: { open: '开放中', merged: '已合入', closed: '已关闭' }, chainPartial: '部分交付', chainComplete: '完整交付', chainUndeclared: '未声明交付完整度',
    escalation: '需要人工继续', escalationReason: (c: number, b: number) => `已连续开出 ${c} 个部分交付 PR，达到上限 ${b}；自动续接已停止并转 bot-needs-human。`, escalationAction: '请人工决定如何拆分或继续剩余验收项；确认后可重新开始开发。', nextBudget: (c: number, b: number) => `已达到连续部分交付上限（${c}/${b}），转 bot-needs-human 等待人工决定`,
    nextComplete: (i: number) => `PR 合入后自动关闭 Issue #${i}`, nextPartial: (i: number) => `继续开发剩余验收项，直至带 Closes #${i} 的收口 PR`, nextBlocked: '等待前置依赖合入后再继续剩余开发', nextFixKeyword: (i: number) => `请在 PR 正文补充 Closes #${i}（已提醒）`, nextUndeclared: (i: number) => `请确认该 PR 是否完整解决 Issue #${i}（完整交付需在 PR 正文写 Closes #${i}，部分交付请说明剩余事项）`,
    mainline: '交付主线', mainlineStatus: '主线状态', mainlineBlocker: '卡点', mainlineWaiting: '轮候',
    console: '控制台过程', openConsole: '查看任务过程', openMainline: '查看交付主线', footer: 'bot 只在这一条卡片里节流更新这次开发的进展。', frozen: (n: number) => `本卡已冻结并交接至 [PR #${n} 进度卡]` },
  en: { title: 'Development progress card', status: 'Status', working: 'In development', opened: (n: number) => `Pull request #${n} opened`, updated: (n: number) => `Pull request #${n} updated`,
    partialOpened: (n: number) => `Partial pull request #${n} opened`, partialUpdated: (n: number) => `Partial pull request #${n} updated`,
    openedMissing: (n: number, i: number) => `Pull request #${n} opened (missing Closes #${i})`, updatedMissing: (n: number, i: number) => `Pull request #${n} updated (missing Closes #${i})`,
    stopped: 'Stopped', paused: 'Paused', ended: 'Ended', done: 'Completed', stage: 'Stage', elapsed: 'Elapsed', plan: 'Plan', conclusion: 'Conclusion',
    decisions: 'Decisions made on its own', changes: 'Main changes', acceptance: 'Acceptance', scope: 'Changed scope', changed: 'changed', proposed: 'planned', none: 'None yet',
    verification: 'Verification', unverified: 'no test, type check, lint or build command on record', passed: 'passed', failed: 'failed', running: 'running', tests: 'Tests', stoppedReason: 'Reason', action: 'What a person needs to do',
    pr: 'Pull request', delivery: 'Delivery', deliveryComplete: 'Complete delivery (closes the Issue on merge)', deliveryCompleteMissing: 'Complete delivery (closing keyword missing)', deliveryPartial: 'Partial delivery (in progress)', deliveryUndeclared: 'Delivery declaration missing (treated as incomplete)', remaining: 'Remaining', blockedBy: 'Blocked by', nextStep: 'Next step',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `Missing Closes #${i}`,
    chain: 'Opened / merged pull requests', chainState: { open: 'open', merged: 'merged', closed: 'closed' }, chainPartial: 'partial', chainComplete: 'complete', chainUndeclared: 'undeclared',
    escalation: 'Needs a person to continue', escalationReason: (c: number, b: number) => `${c} consecutive partial delivery pull requests reached the limit of ${b}; automatic continuation stopped and handed off to bot-needs-human.`, escalationAction: 'A person must decide how to split or continue the remaining acceptance items; development can restart after that.', nextBudget: (c: number, b: number) => `Consecutive partial delivery limit reached (${c}/${b}); waiting for a person (bot-needs-human)`,
    nextComplete: (i: number) => `Merging this pull request closes Issue #${i}`, nextPartial: (i: number) => `Continue the remaining acceptance items until a closing pull request with Closes #${i}`, nextBlocked: 'Wait for the blocking dependency to merge, then continue the remaining work', nextFixKeyword: (i: number) => `Add Closes #${i} to the pull request body (reminder posted)`, nextUndeclared: (i: number) => `Confirm whether this pull request completes Issue #${i} (include Closes #${i} in the PR body for complete delivery, or list the remaining items for a partial delivery)`,
    mainline: 'Delivery mainline', mainlineStatus: 'Mainline status', mainlineBlocker: 'Blocker', mainlineWaiting: 'Waiting on',
    console: 'Console', openConsole: 'Open task progress', openMainline: 'Delivery mainline', footer: 'The bot updates this development only in this single throttled card.', frozen: (n: number) => `This card is frozen and handed off to the [pull request #${n} progress card]` },
} as const;

const oneLine = (value: unknown, limit: number, redactor: PublicationValues): string => {
  let text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text) { try { text = publicText(text, redactor); } catch { /* keep bounded text */ } }
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};
const clip = (value: unknown, limit: number, redactor: PublicationValues) => oneLine(value, limit, redactor).replace(/<!--/g, '&lt;!--');
const strings = (value: unknown, limit = MAX_ITEMS): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).slice(0, limit) : [];
const parseObject = (value: unknown): Record<string, any> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value !== 'string' || !value) return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
};

/** The card's marker bounds make a section replaceable inside the shared PR summary comment without touching other blocks. */
export const progressCardBounds = (taskId: string) => ({
  start: `<!-- dept-bot:progress-card:${taskId}:start -->`,
  end: `<!-- dept-bot:progress-card:${taskId}:end -->`,
});

/** Replaces this task's card section in a comment body, or inserts it at the top without touching existing blocks. */
export function upsertProgressCardSection(body: string, taskId: string, section: string): string {
  const { start, end } = progressCardBounds(taskId);
  const block = `${start}\n${section.trim()}\n${end}`;
  const begin = body.indexOf(start), finish = begin >= 0 ? body.indexOf(end, begin) : -1;
  if (begin >= 0 && finish > begin) return body.slice(0, begin) + block + body.slice(finish + end.length);
  return body.trim() ? `${block}\n\n${body}` : block;
}

/** Reads this task's card section back from a comment body (null when absent). */
export function extractProgressCardSection(body: string, taskId: string): string | null {
  const { start, end } = progressCardBounds(taskId);
  const begin = body.indexOf(start), finish = begin >= 0 ? body.indexOf(end, begin) : -1;
  return begin >= 0 && finish > begin ? body.slice(begin + start.length, finish).trim() : null;
}

function cardStatus(language: CardLanguage, task: Record<string, any>, milestones: Record<string, any>, pr?: { number: number; updated?: boolean } | null, closingKeywordOk?: boolean | null, issueNumber?: number | null): string {
  const w = words[language], status = String(task.status ?? ''), result = parseObject(task.result);
  const delivery = deliveryDeclaration(milestones);
  const withState = (number: number, updated: boolean) => delivery.status === 'complete'
    ? (closingKeywordOk === false ? (updated ? w.updatedMissing(number, Number(issueNumber ?? 0)) : w.openedMissing(number, Number(issueNumber ?? 0))) : (updated ? w.updated(number) : w.opened(number)))
    : (updated ? w.partialUpdated(number) : w.partialOpened(number));
  if (pr && Number.isSafeInteger(pr.number) && pr.number > 0) return withState(pr.number, !!pr.updated);
  if (['pr_opened', 'completed'].includes(status) && result.pr_url) {
    const number = Number(result.pr_number);
    if (Number.isSafeInteger(number) && number > 0) return withState(number, status === 'completed');
  }
  if (status === 'completed' || status === 'succeeded') return w.ended;
  if (status === 'paused') return w.paused;
  if (['failed', 'cancelled', 'superseded', 'waiting_permission', 'waiting_configuration', 'waiting_environment', 'waiting_publication', 'needs_replan', 'needs_help'].includes(status) || milestones.stopped) return w.stopped;
  return w.working;
}

export interface ProgressCardInput {
  language: CardLanguage;
  taskId: string;
  task: Record<string, any>;
  milestones: Record<string, any>;
  progress: TaskProgress | null;
  origin?: string | null;
  repositoryId?: string | null;
  prNumber?: number | null;
  issueNumber?: number | null;
  closingKeywordOk?: boolean | null;
  pr?: { number: number; updated?: boolean } | null;
  frozen?: { prNumber: number; url: string } | null;
  deliveries?: IssueDeliveryPr[];
  budgetEscalated?: boolean;
  budgetCount?: number;
  budgetMax?: number;
  mainline?: DeliveryMainline | null;
  redactor?: PublicationValues;
}

function englishStageLabel(mainline: DeliveryMainline, st: DeliveryStage): string {
  const primaryPr = pickGoverningPr(mainline.pull_requests ?? []);
  if (st.key === 'issue') {
    if (st.state === 'done') {
      if (mainline.object_type === 'pr') {
        const linked = mainline.linked_issues ?? [];
        if (linked.length === 1) return `linked #${linked[0]!.number}`;
        if (linked.length > 1) return `linked ${linked.length} issues`;
        return 'linked';
      }
      if (mainline.github_state === 'closed') return 'closed';
      if (mainline.delivery?.status === 'partial') return 'partial delivery';
      return mainline.pull_requests?.length ? 'in delivery' : 'ready';
    }
    if (st.state === 'active') return 'triaging';
    if (st.state === 'blocked') return 'needs input';
    if (st.state === 'waiting') return 'pending triage';
    if (st.state === 'skipped') return mainline.object_type === 'pr' ? 'unlinked' : 'skipped';
    return 'unknown';
  }
  if (st.key === 'pr') {
    if (mainline.object_type === 'pr') {
      if (st.state === 'done') return mainline.merged ? `PR #${mainline.number} merged` : `PR #${mainline.number} opened`;
      if (st.state === 'active') return `updating PR #${mainline.number}`;
      if (st.state === 'blocked') return mainline.has_conflict ? 'merge conflict' : 'follow-up blocked';
      if (st.state === 'waiting') return 'draft';
      if (st.state === 'skipped') return 'closed unmerged';
      return `PR #${mainline.number}`;
    }
    if (st.state === 'active') return mainline.pull_requests?.length ? 'developing next PR' : 'developing';
    if (st.state === 'blocked') return mainline.has_conflict ? 'merge conflict' : 'blocked';
    if (st.state === 'skipped') return mainline.github_state === 'closed' ? 'closed' : 'not required';
    if (st.state === 'waiting' || st.state === 'not_started') return 'not opened';
    if ((mainline.pull_requests?.length ?? 0) > 1) return `${mainline.pull_requests.length} PRs`;
    if (primaryPr) return `PR #${primaryPr.number}`;
    return 'opened';
  }
  if (st.key === 'gate') {
    if (st.state === 'skipped') return '—';
    if (st.state === 'not_started') return 'not started';
    const gate = primaryPr?.gate ?? null;
    if (gate) {
      if (gate.configured) {
        if (gate.required.failed > 0) return `${gate.required.failed} required failed`;
        if (gate.required.missing > 0) return `${gate.required.missing} required missing`;
        if (gate.required.running > 0) return `${gate.required.passed}/${gate.required.total} running`;
        if (gate.required.total > 0 && gate.required.passed === gate.required.total) return `${gate.required.passed}/${gate.required.total} passed`;
        return `${gate.required.passed}/${gate.required.total}`;
      }
      if (gate.other.failed > 0) return `${gate.other.failed} check${gate.other.failed === 1 ? '' : 's'} failed`;
      if (gate.other.running > 0) return 'checks running';
      if (st.state === 'unknown') return 'no required checks configured';
      if (st.state === 'done') return 'checks passed';
    }
    if (st.state === 'done') return 'passed';
    if (st.state === 'active') return 'running';
    if (st.state === 'failed') return 'failed';
    if (st.state === 'blocked') return 'blocked';
    if (st.state === 'unknown') return 'unconfigured';
    return 'pending';
  }
  if (st.key === 'review') {
    if (st.state === 'skipped') return mainline.github_state === 'closed' ? 'closed' : '—';
    if (st.state === 'not_started') return 'not started';
    const rev = primaryPr?.review ?? null;
    if (st.state === 'done') {
      if (mainline.merged) return 'merged';
      if (rev?.human?.state === 'done') {
        return rev.human.human_approvals_count > 0 ? `approved (${rev.human.human_approvals_count})` : 'approved';
      }
      return 'passed';
    }
    if (st.state === 'active') return 'AI reviewing';
    if (st.state === 'blocked') {
      if (rev?.human?.state === 'blocked') return 'changes requested';
      if (rev?.ai?.state === 'blocked') return 'needs human decision';
      return 'blocked';
    }
    if (st.state === 'waiting') {
      if (rev?.human?.policy_enforced && rev.human.evaluation_outcome === 'pending') {
        return rev.human.missing_approvals ? `approval required (${rev.human.missing_approvals} missing)` : 'approval required';
      }
      if (rev?.ai?.stale) return 'awaiting re-review';
      if (rev?.ai?.state === 'done') return 'awaiting human review';
      return 'pending review';
    }
    return 'unknown';
  }
  // merge
  if (st.state === 'done') return mainline.merged ? 'merged' : 'closed';
  if (st.state === 'skipped') return mainline.object_type === 'pr' ? 'closed unmerged' : 'not required';
  if (st.state === 'not_started') return 'not started';
  const mq = primaryPr?.merge_queue ?? null;
  const mqStale = Boolean(mq?.locked_head_sha && primaryPr?.head_sha && mq.locked_head_sha.toLowerCase() !== primaryPr.head_sha.toLowerCase());
  if (mq && !mqStale) {
    if (mq.state === 'queued') return mq.position ? `queued #${mq.position}` : 'queued';
    if (mq.state === 'preparing' || mq.state === 'verifying') return 'queue verifying';
    if (mq.state === 'merging') return 'merging';
    if (mq.state === 'removed') return 'removed from queue';
    if (mq.state === 'paused') return 'queue paused';
  }
  if (st.state === 'blocked') {
    if (mainline.workflows_touched) return 'manual merge required';
    if (mainline.has_conflict) return 'merge conflict';
    return 'blocked';
  }
  if (mainline.delivery?.status === 'partial' && mainline.object_type === 'issue' && mainline.pull_requests?.some(p => p.merged)) {
    return 'partial PR merged';
  }
  return 'pending merge';
}

function englishHeadlineMeta(mainline: DeliveryMainline): { status: string; waiting: string | null } {
  const primaryPr = pickGoverningPr(mainline.pull_requests ?? []);
  const mq = primaryPr?.merge_queue ?? null;
  const mqStale = Boolean(mq?.locked_head_sha && primaryPr?.head_sha && mq.locked_head_sha.toLowerCase() !== primaryPr.head_sha.toLowerCase());
  const rev = primaryPr?.review ?? null;
  const issueStage = mainline.stages.find(s => s.key === 'issue');
  const prStage = mainline.stages.find(s => s.key === 'pr');
  const gateStage = mainline.stages.find(s => s.key === 'gate');
  const reviewStage = mainline.stages.find(s => s.key === 'review');

  const actorMap: Record<string, string> = {
    human: 'Human / maintainer',
    bot: 'Bot',
    ci: 'CI',
    github: 'GitHub merge queue',
  };
  const actor = mainline.headline?.waiting_on?.actor ?? 'none';
  const waiting = actor !== 'none' ? (actorMap[actor] ?? null) : null;

  if (mainline.bucket === 'done') {
    if (mainline.merged) return { status: mainline.object_type === 'pr' ? `PR #${mainline.number} merged` : 'Merged and completed', waiting: null };
    if (mainline.object_type === 'pr' && mainline.github_state === 'closed') return { status: 'Closed unmerged', waiting: null };
    if (mainline.object_type === 'issue' && mainline.github_state === 'closed') return { status: 'Issue closed', waiting: null };
    return { status: 'Completed', waiting: null };
  }
  if (mainline.bucket === 'bot_working') {
    // Keep blocker-free active bot status stable across transient queued/retry_wait sub-states for throttling idempotency.
    const status = reviewStage?.state === 'active'
      ? 'Bot reviewing'
      : issueStage?.state === 'active'
        ? 'Bot triaging'
        : 'Bot working';
    return { status, waiting: null };
  }
  if (mainline.bucket === 'waiting_ci_or_queue') {
    if (mq && !mqStale && ['queued', 'preparing', 'verifying', 'merging'].includes(mq.state)) {
      return { status: mq.position ? `In merge queue (#${mq.position})` : 'In merge queue', waiting };
    }
    if (gateStage?.state === 'active' || gateStage?.state === 'waiting') {
      return { status: 'Waiting on required checks', waiting };
    }
    if (primaryPr?.draft) return { status: 'Draft pull request', waiting };
    return { status: 'Waiting on CI or merge queue', waiting };
  }
  // needs_human
  if (mq && !mqStale && (mq.state === 'removed' || mq.state === 'paused')) {
    return { status: mq.state === 'removed' ? 'Removed from merge queue' : 'Merge queue paused', waiting };
  }
  if (mainline.has_conflict) return { status: 'Merge conflict', waiting };
  if (gateStage?.state === 'failed') return { status: 'Required checks failed', waiting };
  if (rev?.human?.state === 'blocked') return { status: 'Changes requested', waiting };
  if (rev?.ai?.state === 'blocked') return { status: 'AI review needs human decision', waiting };
  if (mainline.workflows_touched) return { status: 'Workflow changes require maintainer merge', waiting };
  if (rev?.human?.policy_enforced && rev.human.evaluation_outcome === 'pending') {
    return { status: 'Human approval required', waiting };
  }
  if (mainline.delivery?.status === 'complete' && mainline.delivery.closing_keyword === false) {
    return { status: `Missing Closes #${mainline.number} in PR body`, waiting };
  }
  if (mainline.delivery?.status === 'partial' && mainline.object_type === 'issue' && mainline.pull_requests?.some(p => p.merged)) {
    return { status: 'Partial delivery in progress (remaining items)', waiting };
  }
  if (prStage?.state === 'blocked') return { status: 'Development blocked', waiting };
  if (issueStage?.state === 'blocked') return { status: 'Needs human input or decision', waiting };
  return { status: 'Needs human review or action', waiting };
}

/** Renders the canonical 5-stage Delivery Mainline track and headline for GitHub progress cards (#608). */
export function renderMainlineSummaryLines(
  mainline: DeliveryMainline | null | undefined,
  language: CardLanguage,
  redactor: PublicationValues = { publicationPattern: undefined },
): string[] {
  if (!mainline || !Array.isArray(mainline.stages) || !mainline.stages.length) return [];
  const w = words[language];
  const colon = language === 'zh' ? '：' : ': ';
  const openParen = language === 'zh' ? '（' : ' (';
  const closeParen = language === 'zh' ? '）' : ')';
  const track = mainline.stages.map(st => {
    const icon = mainlineStageIcons[st.state] ?? '◷';
    const title = mainlineStageTitles[st.key]?.[language] ?? st.title;
    const rawLabel = language === 'en' ? englishStageLabel(mainline, st) : st.label;
    const label = clip(rawLabel, 80, redactor);
    return `${icon} ${title}${label ? `${openParen}${label}${closeParen}` : ''}`;
  }).join(' → ');
  const lines = [`**${w.mainline}**${colon}${track}`];
  if (language === 'en') {
    const enMeta = englishHeadlineMeta(mainline);
    const metaParts: string[] = [];
    if (enMeta.status) metaParts.push(`**${w.mainlineStatus}**${colon}${clip(enMeta.status, 200, redactor)}`);
    if (enMeta.waiting) metaParts.push(`**${w.mainlineWaiting}**${colon}${clip(enMeta.waiting, 120, redactor)}`);
    if (metaParts.length) lines.push(metaParts.join(' · '));
    return lines;
  }
  const headline = mainline.headline;
  if (headline) {
    const metaParts: string[] = [];
    // During active bot work without a blocker, prefer the stable waiting label (`bot 开发中` / `bot 评估中`)
    // over transient internal sub-states (`queued` / `retry_wait`) so GitHub comments stay throttled and idempotent.
    if (mainline.bucket === 'bot_working' && !headline.blocked_on) {
      const stableLabel = headline.waiting_on?.label || headline.now;
      if (stableLabel) metaParts.push(`**${w.mainlineStatus}**${colon}${clip(stableLabel, 200, redactor)}`);
    } else {
      if (headline.now) metaParts.push(`**${w.mainlineStatus}**${colon}${clip(headline.now, 200, redactor)}`);
      if (headline.blocked_on && headline.blocked_on !== headline.now) {
        metaParts.push(`**${w.mainlineBlocker}**${colon}${clip(headline.blocked_on, 200, redactor)}`);
      }
      if (headline.waiting_on && headline.waiting_on.actor !== 'none' && headline.waiting_on.label) {
        metaParts.push(`**${w.mainlineWaiting}**${colon}${clip(headline.waiting_on.label, 120, redactor)}`);
      }
    }
    if (metaParts.length) lines.push(metaParts.join(' · '));
  }
  return lines;
}

/** Builds the fixed console delivery mainline URL (`#/projects/:repoId/delivery/:type/:number`) when object identity is known. */
export function consoleMainlineUrl(
  origin: string | null | undefined,
  repositoryId: string | null | undefined,
  issueNumber?: number | null,
  prNumber?: number | null,
): string | null {
  const cleanOrigin = typeof origin === 'string' ? origin.replace(/\/+$/, '') : '';
  const cleanRepo = typeof repositoryId === 'string' ? repositoryId.trim() : '';
  if (!cleanOrigin || !cleanRepo) return null;
  if (Number.isSafeInteger(Number(issueNumber)) && Number(issueNumber) > 0) {
    return `${cleanOrigin}/#/projects/${encodeURIComponent(cleanRepo)}/delivery/issue/${Number(issueNumber)}`;
  }
  if (Number.isSafeInteger(Number(prNumber)) && Number(prNumber) > 0) {
    return `${cleanOrigin}/#/projects/${encodeURIComponent(cleanRepo)}/delivery/pr/${Number(prNumber)}`;
  }
  return null;
}

/** Renders only structured milestones, stage, plan points, changed scope, verification state and the console task link. */
export function renderProgressCard(input: ProgressCardInput): string {
  const language: CardLanguage = input.language === 'zh' ? 'zh' : 'en', w = words[language];
  const redactor = input.redactor ?? { publicationPattern: undefined };
  const parts: string[] = [`### ${w.title}`];
  const delivery = deliveryDeclaration(input.milestones);
  const status = cardStatus(language, input.task, input.milestones, input.pr, input.closingKeywordOk, input.issueNumber);
  const progress = input.progress;
  const stageLine: string[] = [];
  if (progress?.stage) stageLine.push(stages[progress.stage.key]?.[language] ?? w.working);
  const head = [`**${w.status}**：${status}`];
  if (language === 'en') head[0] = `**${w.status}**: ${status}`;
  const colon = language === 'zh' ? '：' : ': ';
  if (stageLine.length) head.push(`**${w.stage}**${colon}${stageLine.join(' · ')}`);
  for (const mlLine of renderMainlineSummaryLines(input.mainline, language, redactor)) head.push(mlLine);
  parts.push(head.join('\n'));

  if (input.frozen) parts.push(`> ${w.frozen(input.frozen.prNumber)}(${input.frozen.url})`);

  const plan = parseObject(input.milestones.plan), planLines: string[] = [];
  if (plan.conclusion) planLines.push(`**${w.conclusion}**${colon}${clip(plan.conclusion, 600, redactor)}`);
  const decisions = Array.isArray(plan.decisions) ? plan.decisions.filter((item: any) => typeof item?.decision === 'string' && item.decision.trim()).slice(0, MAX_ITEMS)
    .map((item: any) => item.reason ? `${clip(item.decision, 240, redactor)}${colon}${clip(item.reason, 240, redactor)}` : clip(item.decision, 240, redactor)) : [];
  if (decisions.length) planLines.push(`**${w.decisions}**${colon}${decisions.join(language === 'zh' ? '；' : '; ')}`);
  if (strings(plan.changes).length) planLines.push(`**${w.changes}**\n${strings(plan.changes).map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`);
  if (strings(plan.acceptance).length) planLines.push(`**${w.acceptance}**\n${strings(plan.acceptance).map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`);
  if (planLines.length) parts.push([`#### ${w.plan}`, ...planLines].join('\n\n'));

  const completed = parseObject(input.milestones.completed), completedChanges = strings(completed.changes);
  const taskResult = parseObject(input.task?.result);
  const hasPr = Number(input.prNumber ?? 0) > 0 || Number(input.pr?.number ?? 0) > 0
    || (['pr_opened', 'completed'].includes(String(input.task?.status ?? '')) && !!taskResult.pr_url);
  if (completedChanges.length) parts.push([`#### ${w.done}`, `**${w.changes}**\n${completedChanges.map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`].join('\n\n'));
  if (hasPr || (completed && Object.keys(completed).length > 0 && (completed.delivery_status !== undefined || delivery.remaining_items.length || delivery.blocked_by.length))) {
    const issue = Number(input.issueNumber ?? input.prNumber ?? 0);
    const budgetEscalated = input.budgetEscalated === true;
    const budgetCount = Number.isFinite(Number(input.budgetCount)) ? Number(input.budgetCount) : (input.deliveries ?? []).filter(pr => pr.delivery_status === 'partial').length;
    const budgetMax = Number.isFinite(Number(input.budgetMax)) ? Number(input.budgetMax) : 3;
    const nextStep = delivery.status === 'complete'
      ? (input.closingKeywordOk === false ? w.nextFixKeyword(issue) : w.nextComplete(issue))
      : (!delivery.declared ? w.nextUndeclared(issue) : (budgetEscalated ? w.nextBudget(budgetCount, budgetMax) : (delivery.blocked_by.length ? w.nextBlocked : w.nextPartial(issue))));
    const linkState = Number(input.prNumber ?? 0) > 0
      ? `#${input.prNumber}${issue > 0 && delivery.status === 'complete'
        ? ` · ${input.closingKeywordOk === false ? w.missingClosing(issue) : w.closes(issue)}`
        : issue > 0 && delivery.declared ? ` · ${w.refs(issue)}` : ''}`
      : null;
    const deliveryLines: string[] = [
      `**${w.delivery}**${colon}${!delivery.declared ? w.deliveryUndeclared : (delivery.status === 'complete' ? (input.closingKeywordOk === false ? w.deliveryCompleteMissing : w.deliveryComplete) : w.deliveryPartial)}`,
      ...(linkState ? [`**${w.pr}**${colon}${linkState}`] : []),
      ...(delivery.remaining_items.length ? [`**${w.remaining}**\n${delivery.remaining_items.map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`] : []),
      ...(delivery.blocked_by.length ? [`**${w.blockedBy}**${colon}${delivery.blocked_by.map(item => clip(item, 120, redactor)).join(', ')}`] : []),
      `**${w.nextStep}**${colon}${nextStep}`,
    ];
    parts.push([`#### ${w.delivery}`, ...deliveryLines].join('\n\n'));
  }

  const deliveries = Array.isArray(input.deliveries) ? input.deliveries : [];
  const budgetEscalated = input.budgetEscalated === true;
  if (deliveries.length > 1 || budgetEscalated) {
    const budgetCount = Number.isFinite(Number(input.budgetCount)) ? Number(input.budgetCount) : deliveries.filter(pr => pr.delivery_status === 'partial').length;
    const budgetMax = Number.isFinite(Number(input.budgetMax)) ? Number(input.budgetMax) : 3;
    const chainItems = deliveries.map(pr => {
      const state = w.chainState[pr.state] ?? pr.state;
      const status = pr.delivery_status === 'complete' ? w.chainComplete : (pr.declared ? w.chainPartial : w.chainUndeclared);
      const issue = Number(input.issueNumber ?? input.prNumber ?? 0);
      const link = pr.closing_keyword === 'closes' && issue > 0 ? w.closes(issue)
        : pr.closing_keyword === 'missing' && issue > 0 ? w.missingClosing(issue)
          : pr.closing_keyword === 'refs' && issue > 0 ? w.refs(issue) : '';
      const suffix = [status, state, link].filter(Boolean).join(' · ');
      return `- [#${pr.number}](${pr.url ?? '#'}) · ${suffix}${pr.changes.length ? `${colon}${clip(pr.changes.slice(-2).join('; '), 240, redactor)}` : ''}`;
    });
    parts.push([`#### ${w.chain}`, chainItems.join('\n')].join('\n\n'));
    if (budgetEscalated) {
      const partialDeliveries = deliveries.filter(pr => pr.delivery_status === 'partial');
      const remaining = [...new Set([...partialDeliveries.flatMap(pr => pr.remaining_items), ...delivery.remaining_items])].filter(Boolean).slice(0, 12);
      const blockers = [...new Set([...partialDeliveries.flatMap(pr => pr.blocked_by), ...delivery.blocked_by])].filter(Boolean).slice(0, 12);
      parts.push([`#### ${w.escalation}`,
        `**${w.stoppedReason}**${colon}${w.escalationReason(budgetCount, budgetMax)}`,
        ...(remaining.length ? [`**${w.remaining}**\n${remaining.map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`] : []),
        ...(blockers.length ? [`**${w.blockedBy}**${colon}${blockers.map(item => clip(item, 120, redactor)).join(', ')}`] : []),
        `**${w.action}**${colon}${w.escalationAction}`].join('\n\n'));
    }
  }

  const changed = Array.isArray(progress?.files.changed) ? progress!.files.changed.slice(0, MAX_FILES).map(path => clip(path, 240, redactor)) : [];
  const proposed = Array.isArray(progress?.files.proposed) ? progress!.files.proposed.filter(path => !progress!.files.changed.includes(path)).slice(0, MAX_FILES).map(path => clip(path, 240, redactor)) : [];
  const scopeLines: string[] = [];
  if (changed.length) scopeLines.push(`**${w.changed}**（${changed.length}）\n${changed.map(path => `- \`${path.replace(/`/g, "'")}\``).join('\n')}`);
  if (proposed.length) scopeLines.push(`**${w.proposed}**（${proposed.length}）\n${proposed.map(path => `- \`${path.replace(/`/g, "'")}\``).join('\n')}`);
  if (language === 'en') {
    if (changed.length) scopeLines[0] = `**${w.changed}** (${changed.length})\n${changed.map(path => `- \`${path.replace(/`/g, "'")}\``).join('\n')}`;
    if (proposed.length) scopeLines[scopeLines.length - 1] = `**${w.proposed}** (${proposed.length})\n${proposed.map(path => `- \`${path.replace(/`/g, "'")}\``).join('\n')}`;
  }
  parts.push(`#### ${w.scope}\n\n${scopeLines.length ? scopeLines.join('\n\n') : w.none}`);

  const verification = progress?.verification;
  const verifyParts: string[] = [];
  if (verification) verifyParts.push(verification.total ? `${w.passed} ${verification.passed} / ${w.failed} ${verification.failed} / ${w.running} ${verification.running}` : w.unverified);
  const latest = Array.isArray(verification?.latest) ? verification!.latest.slice(-MAX_COMMANDS) : [];
  for (const item of latest) {
    const command = clip(item.command, 160, redactor).replace(/`/g, "'");
    const state = item.state === 'passed' ? w.passed : item.state === 'failed' ? w.failed : w.running;
    verifyParts.push(`- \`${command}\` (${state}${item.exit_code !== null && item.exit_code !== undefined ? `, exit ${item.exit_code}` : ''})`);
  }
  const tests = strings(parseObject(input.milestones.completed).tests);
  if (tests.length) verifyParts.push(`**${w.tests}**\n${tests.map(item => `- ${clip(item, 240, redactor)}`).join('\n')}`);
  parts.push(`#### ${w.verification}\n\n${verifyParts.length ? verifyParts.join('\n') : w.none}`);

  const stopped = parseObject(input.milestones.stopped);
  if (stopped.reason || stopped.human_action) {
    const stopLines: string[] = [];
    if (stopped.reason) stopLines.push(`**${w.stoppedReason}**${colon}${clip(stopped.reason, 800, redactor)}`);
    if (stopped.human_action) stopLines.push(`**${w.action}**${colon}${clip(stopped.human_action, 800, redactor)}`);
    parts.push(stopLines.join('\n'));
  }

  const origin = typeof input.origin === 'string' ? input.origin.replace(/\/+$/, '') : '';
  if (origin) {
    const repoId = input.repositoryId ?? (typeof input.task?.repository_id === 'string' ? input.task.repository_id : null);
    const prTarget = input.prNumber ?? input.pr?.number;
    const mainlineLink = input.mainline?.detail_url
      ? `${origin}/${input.mainline.detail_url.replace(/^\/+/, '')}`
      : prTarget
        ? consoleMainlineUrl(origin, repoId, null, prTarget) ?? consoleMainlineUrl(origin, repoId, input.issueNumber, null)
        : consoleMainlineUrl(origin, repoId, input.issueNumber, null);
    const taskLink = `[${w.openConsole}](${origin}/#/tasks/${encodeURIComponent(input.taskId)})`;
    parts.push(`**${w.console}**${colon}${mainlineLink ? `${taskLink} · [${w.openMainline}](${mainlineLink})` : taskLink}`);
  }
  parts.push(`<sub>${w.footer}</sub>`);
  return parts.join('\n\n');
}

/** Wraps the card in its replaceable markers for the shared PR summary comment. */
export const markedProgressCard = (taskId: string, section: string): string => {
  const { start, end } = progressCardBounds(taskId);
  return `${start}\n${section.trim()}\n${end}`;
};

/** The origin used in GitHub comments for links back to the console task page. */
export const consoleTaskOrigin = (store: Store): string | null => consoleOriginCandidates(store).find(origin => /^https?:\/\//.test(origin)) ?? null;

/** Reads the card section for a task from stored rows. Never writes; returns null when the task has no progress card. */
export async function readProgressCardSection(
  store: Store,
  taskId: string,
  options: { now?: number; prNumber?: number | null; completingReview?: CompletingReviewOverride | null } = {},
): Promise<string | null> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT milestones,language,handoff_pr,closing_keyword_pr,closing_keyword_ok,budget_escalated FROM issue_development_progress WHERE task_id=${taskId}`;
  const [task] = await sql`SELECT id,repository_id,object_number,status,result FROM tasks WHERE id=${taskId}`;
  if (!row || !task) return null;
  const milestones = parseObject(row.milestones);
  const progress = await readTaskProgress(store, taskId, { now: options.now }).catch(() => null);
  const language: CardLanguage = row.language === 'zh' ? 'zh' : 'en';
  const redactor = configuredRedactor(store, String(task.repository_id));
  const prNumber = options.prNumber ?? (row.handoff_pr == null ? null : Number(row.handoff_pr));
  const status = String(task.status ?? '');
  // Mirror state(): only a task that reached its pull request renders the PR status; a stopped/failed task keeps showing why it stopped.
  const pr = prNumber && Number.isSafeInteger(prNumber) && prNumber > 0 && ['pr_opened', 'completed', 'succeeded'].includes(status)
    ? { number: prNumber, updated: status === 'completed' } : null;
  const closingKeywordOk = prNumber && Number(row.closing_keyword_pr ?? 0) === prNumber ? Number(row.closing_keyword_ok) === 1 : null;
  const issueNumber = task.object_number == null ? null : Number(task.object_number);
  const budgetEscalated = Number((row as any).budget_escalated ?? 0) === 1;
  const deliveries = issueNumber && (prNumber || budgetEscalated)
    ? await listIssueDeliveries(store, String(task.repository_id), issueNumber).catch(() => [])
    : [];
  const budgetState = deliveries.length || budgetEscalated
    ? await partialDeliveryBudgetState(store, String(task.repository_id), issueNumber!).catch(() => null)
    : null;
  // A card rendered on a PR must reflect that PR's own mainline (never a sibling PR governing the parent Issue).
  const mainline = await (async () => {
    if (prNumber && Number.isSafeInteger(prNumber) && prNumber > 0) {
      const m = await loadDeliveryMainlineForObject(store, String(task.repository_id), 'pr', prNumber, {
        completingReview: options.completingReview ?? null,
      }).catch(() => null);
      if (m) return m;
    }
    if (issueNumber && Number.isSafeInteger(issueNumber) && issueNumber > 0) {
      return await loadDeliveryMainlineForObject(store, String(task.repository_id), 'issue', issueNumber).catch(() => null);
    }
    return null;
  })();
  return renderProgressCard({ language, taskId, task, milestones, progress, origin: consoleTaskOrigin(store), repositoryId: String(task.repository_id), prNumber,
    issueNumber, closingKeywordOk, pr, redactor, deliveries, budgetEscalated, mainline,
    budgetCount: budgetState?.count ?? deliveries.filter(item => item.delivery_status === 'partial').length,
    budgetMax: budgetState?.budget ?? 3 });
}

/**
 * Renders the handed-off progress card sections for a PR's single summary comment (from the source development task's
 * progress row), returning both the marked markdown blocks and each task's raw section digest for SHA synchronization.
 */
export async function readPrProgressCardEntries(
  store: Store,
  repositoryId: string,
  prNumber: number,
  options: { now?: number; completingReview?: CompletingReviewOverride | null } = {},
): Promise<Array<{ taskId: string; marked: string; digest: string }>> {
  const sources = await store.pg.sql`SELECT task_id FROM issue_development_progress
    WHERE repository_id=${repositoryId} AND handoff_pr=${prNumber}
    ORDER BY handoff_at NULLS LAST, task_id LIMIT 5`;
  const entries: Array<{ taskId: string; marked: string; digest: string }> = [];
  for (const source of sources) {
    const taskId = String(source.task_id);
    const section = await readProgressCardSection(store, taskId, {
      now: options.now,
      prNumber,
      completingReview: options.completingReview ?? null,
    });
    if (section) entries.push({ taskId, marked: markedProgressCard(taskId, section), digest: sha(section) });
  }
  return entries;
}

/**
 * Renders the handed-off progress card sections for a PR's single summary comment (from the source development task's
 * progress row). Review publications include them in the body and semanticSha so they never drop or fight the card.
 */
export async function readPrProgressCards(
  store: Store,
  repositoryId: string,
  prNumber: number,
  options: { now?: number; completingReview?: CompletingReviewOverride | null } = {},
): Promise<string[]> {
  return (await readPrProgressCardEntries(store, repositoryId, prNumber, options)).map(entry => entry.marked);
}

/** Compact stage/scope/verification/console block appended to the Issue milestone card (same whitelisted facts). */
export function renderProgressSnapshot(input: { language: CardLanguage; taskId: string; progress: TaskProgress | null; origin?: string | null; repositoryId?: string | null; issueNumber?: number | null; prNumber?: number | null; mainline?: DeliveryMainline | null; redactor?: PublicationValues }): string[] {
  const language: CardLanguage = input.language === 'zh' ? 'zh' : 'en', w = words[language], colon = language === 'zh' ? '：' : ': ';
  const redactor = input.redactor ?? { publicationPattern: undefined }, progress = input.progress, parts: string[] = [];
  const mlLines = renderMainlineSummaryLines(input.mainline, language, redactor);
  if (mlLines.length) parts.push(mlLines.join('\n'));
  if (progress) {
    const stage = progress.stage ? (stages[progress.stage.key]?.[language] ?? '') : '';
    parts.push(`**${w.stage}**${colon}${stage}`);
    const changed = progress.files.changed.slice(0, MAX_FILES).map(path => `\`${clip(path, 240, redactor).replace(/`/g, "'")}\``);
    const proposed = progress.files.proposed.filter(path => !progress.files.changed.includes(path)).slice(0, MAX_FILES).map(path => `\`${clip(path, 240, redactor).replace(/`/g, "'")}\``);
    parts.push(`**${w.scope}**${colon}${[...changed, ...proposed].length ? [...changed, ...proposed].join(', ') : w.none}`);
    const v = progress.verification;
    const latest = v.latest.slice(-MAX_COMMANDS).map(item => `${clip(item.command, 120, redactor).replace(/`/g, "'")} (${item.state === 'passed' ? w.passed : item.state === 'failed' ? w.failed : w.running})`);
    parts.push(`**${w.verification}**${colon}${v.total ? [`${w.passed} ${v.passed} / ${w.failed} ${v.failed} / ${w.running} ${v.running}`, ...latest].join(language === 'zh' ? '；' : '; ') : w.unverified}`);
  }
  const origin = typeof input.origin === 'string' ? input.origin.replace(/\/+$/, '') : '';
  if (origin) {
    const mainlineLink = input.mainline?.detail_url
      ? `${origin}/${input.mainline.detail_url.replace(/^\/+/, '')}`
      : consoleMainlineUrl(origin, input.repositoryId, input.issueNumber, input.prNumber);
    const taskLink = `[${w.openConsole}](${origin}/#/tasks/${encodeURIComponent(input.taskId)})`;
    parts.push(`**${w.console}**${colon}${mainlineLink ? `${taskLink} · [${w.openMainline}](${mainlineLink})` : taskLink}`);
  }
  return parts;
}
