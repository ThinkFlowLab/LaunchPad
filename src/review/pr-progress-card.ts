import type { Store } from '../storage/database.js';
import type { TaskProgress } from '../tasks/progress.js';
import { configuredRedactor, publicText } from '../core/redaction.js';
import type { Redactor } from '../../runner/credential-redaction.mjs';
import { consoleOriginCandidates } from '../public-board/state.js';
import { readTaskProgress } from '../tasks/progress.js';
import { deliveryDeclaration } from './delivery-state.js';

/**
 * The single throttled in-place development progress card (#49 S2). The card is rendered from structured, already-recorded
 * task facts only (milestones, S1 progress fields: stage, files, local verification and timing) plus a console link. It
 * never reads model messages, raw tool output or logs, and every dynamic string passes the configured redactor.
 */

export const PROGRESS_CARD_MIN_INTERVAL_MS = 60_000;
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
const words = {
  zh: { title: '开发进度卡', status: '状态', working: '开发中', opened: (n: number) => `已开出 PR #${n}`, updated: (n: number) => `已更新 PR #${n}`,
    partialOpened: (n: number) => `已开出部分 PR #${n}`, partialUpdated: (n: number) => `已更新部分 PR #${n}`,
    openedMissing: (n: number, i: number) => `已开出 PR #${n}（待补齐 Closes #${i}）`, updatedMissing: (n: number, i: number) => `已更新 PR #${n}（待补齐 Closes #${i}）`,
    stopped: '已停止', paused: '已暂停', ended: '已结束', done: '完成', stage: '阶段', elapsed: '已耗时', plan: '方案要点', conclusion: '结论',
    decisions: '自动做的决定', changes: '主要改动', acceptance: '验收', scope: '已改范围', changed: '已改', proposed: '拟改', none: '暂无',
    verification: '验证态', passed: '通过', failed: '失败', running: '运行中', tests: '测试', stoppedReason: '停止原因', action: '需要人做的',
    pr: 'PR', delivery: '交付状态', deliveryComplete: '完整交付（合入关单）', deliveryCompleteMissing: '完整交付（待补齐关单关键词）', deliveryPartial: '部分交付（分步开发中）', deliveryUndeclared: '未声明交付完整度（按不完整处理）', remaining: '剩余项', blockedBy: '阻塞依赖', nextStep: '下一步',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `缺少 Closes #${i}`,
    nextComplete: (i: number) => `PR 合入后自动关闭 Issue #${i}`, nextPartial: (i: number) => `继续开发剩余验收项，直至带 Closes #${i} 的收口 PR`, nextBlocked: '等待前置依赖合入后再继续剩余开发', nextFixKeyword: (i: number) => `请在 PR 正文补充 Closes #${i}（已提醒）`, nextUndeclared: (i: number) => `请确认该 PR 是否完整解决 Issue #${i}（完整交付需在 PR 正文写 Closes #${i}，部分交付请说明剩余事项）`,
    console: '控制台过程', openConsole: '查看任务过程', footer: 'bot 只在这一条卡片里节流更新这次开发的进展。', frozen: (n: number) => `本卡已冻结并交接至 [PR #${n} 进度卡]` },
  en: { title: 'Development progress card', status: 'Status', working: 'In development', opened: (n: number) => `Pull request #${n} opened`, updated: (n: number) => `Pull request #${n} updated`,
    partialOpened: (n: number) => `Partial pull request #${n} opened`, partialUpdated: (n: number) => `Partial pull request #${n} updated`,
    openedMissing: (n: number, i: number) => `Pull request #${n} opened (missing Closes #${i})`, updatedMissing: (n: number, i: number) => `Pull request #${n} updated (missing Closes #${i})`,
    stopped: 'Stopped', paused: 'Paused', ended: 'Ended', done: 'Completed', stage: 'Stage', elapsed: 'Elapsed', plan: 'Plan', conclusion: 'Conclusion',
    decisions: 'Decisions made on its own', changes: 'Main changes', acceptance: 'Acceptance', scope: 'Changed scope', changed: 'changed', proposed: 'planned', none: 'None yet',
    verification: 'Verification', passed: 'passed', failed: 'failed', running: 'running', tests: 'Tests', stoppedReason: 'Reason', action: 'What a person needs to do',
    pr: 'Pull request', delivery: 'Delivery', deliveryComplete: 'Complete delivery (closes the Issue on merge)', deliveryCompleteMissing: 'Complete delivery (closing keyword missing)', deliveryPartial: 'Partial delivery (in progress)', deliveryUndeclared: 'Delivery declaration missing (treated as incomplete)', remaining: 'Remaining', blockedBy: 'Blocked by', nextStep: 'Next step',
    closes: (i: number) => `Closes #${i}`, refs: (i: number) => `Refs #${i}`, missingClosing: (i: number) => `Missing Closes #${i}`,
    nextComplete: (i: number) => `Merging this pull request closes Issue #${i}`, nextPartial: (i: number) => `Continue the remaining acceptance items until a closing pull request with Closes #${i}`, nextBlocked: 'Wait for the blocking dependency to merge, then continue the remaining work', nextFixKeyword: (i: number) => `Add Closes #${i} to the pull request body (reminder posted)`, nextUndeclared: (i: number) => `Confirm whether this pull request completes Issue #${i} (include Closes #${i} in the PR body for complete delivery, or list the remaining items for a partial delivery)`,
    console: 'Console', openConsole: 'Open task progress', footer: 'The bot updates this development only in this single throttled card.', frozen: (n: number) => `This card is frozen and handed off to the [pull request #${n} progress card]` },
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
  prNumber?: number | null;
  issueNumber?: number | null;
  closingKeywordOk?: boolean | null;
  pr?: { number: number; updated?: boolean } | null;
  frozen?: { prNumber: number; url: string } | null;
  redactor?: PublicationValues;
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
    const nextStep = delivery.status === 'complete'
      ? (input.closingKeywordOk === false ? w.nextFixKeyword(issue) : w.nextComplete(issue))
      : (!delivery.declared ? w.nextUndeclared(issue) : (delivery.blocked_by.length ? w.nextBlocked : w.nextPartial(issue)));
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
  if (verification && (verification.total || verification.passed || verification.failed || verification.running)) {
    verifyParts.push(`${w.passed} ${verification.passed} / ${w.failed} ${verification.failed} / ${w.running} ${verification.running}`);
  }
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
  if (origin) parts.push(`**${w.console}**${colon}[${w.openConsole}](${origin}/#/tasks/${encodeURIComponent(input.taskId)})`);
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
export async function readProgressCardSection(store: Store, taskId: string, options: { now?: number; prNumber?: number | null } = {}): Promise<string | null> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT milestones,language,handoff_pr,closing_keyword_pr,closing_keyword_ok FROM issue_development_progress WHERE task_id=${taskId}`;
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
  return renderProgressCard({ language, taskId, task, milestones, progress, origin: consoleTaskOrigin(store), prNumber,
    issueNumber: task.object_number == null ? null : Number(task.object_number), closingKeywordOk, pr, redactor });
}

/**
 * Renders the handed-off progress card sections for a PR's single summary comment (from the source development task's
 * progress row). Review publications include them in the body and semanticSha so they never drop or fight the card.
 */
export async function readPrProgressCards(store: Store, repositoryId: string, prNumber: number, options: { now?: number } = {}): Promise<string[]> {
  const sources = await store.pg.sql`SELECT task_id FROM issue_development_progress
    WHERE repository_id=${repositoryId} AND handoff_pr=${prNumber}
    ORDER BY handoff_at NULLS LAST, task_id LIMIT 5`;
  const cards: string[] = [];
  for (const source of sources) {
    const taskId = String(source.task_id);
    const section = await readProgressCardSection(store, taskId, { now: options.now, prNumber });
    if (section) cards.push(markedProgressCard(taskId, section));
  }
  return cards;
}

/** Compact stage/scope/verification/console block appended to the Issue milestone card (same whitelisted facts). */
export function renderProgressSnapshot(input: { language: CardLanguage; taskId: string; progress: TaskProgress | null; origin?: string | null; redactor?: PublicationValues }): string[] {
  const language: CardLanguage = input.language === 'zh' ? 'zh' : 'en', w = words[language], colon = language === 'zh' ? '：' : ': ';
  const redactor = input.redactor ?? { publicationPattern: undefined }, progress = input.progress, parts: string[] = [];
  if (progress) {
    const stage = progress.stage ? (stages[progress.stage.key]?.[language] ?? '') : '';
    parts.push(`**${w.stage}**${colon}${stage}`);
    const changed = progress.files.changed.slice(0, MAX_FILES).map(path => `\`${clip(path, 240, redactor).replace(/`/g, "'")}\``);
    const proposed = progress.files.proposed.filter(path => !progress.files.changed.includes(path)).slice(0, MAX_FILES).map(path => `\`${clip(path, 240, redactor).replace(/`/g, "'")}\``);
    parts.push(`**${w.scope}**${colon}${[...changed, ...proposed].length ? [...changed, ...proposed].join(', ') : w.none}`);
    const v = progress.verification;
    const latest = v.latest.slice(-MAX_COMMANDS).map(item => `${clip(item.command, 120, redactor).replace(/`/g, "'")} (${item.state === 'passed' ? w.passed : item.state === 'failed' ? w.failed : w.running})`);
    parts.push(`**${w.verification}**${colon}${[`${w.passed} ${v.passed} / ${w.failed} ${v.failed} / ${w.running} ${v.running}`, ...latest].join(language === 'zh' ? '；' : '; ')}`);
  }
  const origin = typeof input.origin === 'string' ? input.origin.replace(/\/+$/, '') : '';
  if (origin) parts.push(`**${w.console}**${colon}[${w.openConsole}](${origin}/#/tasks/${encodeURIComponent(input.taskId)})`);
  return parts;
}
