import type { Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { maskCommandCredentials } from '../harness/service-progress.js';
import {
  WALKTHROUGH_LAYER_LIMIT,
  complianceProblem,
  walkthroughProblem,
  type IssueCompliance,
  type ReviewWalkthrough,
  type WalkthroughLayer,
} from '../review/walkthrough.js';
import { readTaskProgress, type TaskProgress } from './progress.js';

/**
 * Read-only trust-delivery summary for a task (#49 S5): the structured facts a reviewer needs to trust a delivery,
 * reusing the #44 review vocabulary (`walkthrough` and `compliance`, same names and shapes) plus task-only
 * `delivery_summary` fields (intent, milestones, verification, risks_and_assumptions). Every value comes from records
 * that already exist: the task contract, development milestones, supplemental instructions, completed tool commands,
 * the task result and the latest review delivery of the same pull request. This module never writes and never returns
 * model reasoning, raw tool output or secrets; every text field is bounded, single-line and redacted.
 */

export interface DeliverySummaryIntent { goal: string; criteria: string[] }
export interface DeliverySummaryMilestone {
  key: 'start' | 'plan' | 'completed' | 'stopped' | 'steering';
  at: string | null;
  summary?: string;
  items?: string[];
  acceptance?: string[];
  tests?: string[];
  human_action?: string;
  actor?: string | null;
}
export interface DeliverySummaryVerification {
  total: number;
  passed: number;
  failed: number;
  running: number;
  commands: Array<{ command: string; state: 'passed' | 'failed' | 'running'; exit_code: number | null; at: string | null }>;
  reported_tests: string[];
}
export interface DeliverySummary {
  intent: DeliverySummaryIntent | null;
  milestones: DeliverySummaryMilestone[];
  verification: DeliverySummaryVerification;
  risks_and_assumptions: string[];
}
export interface DeliverySummaryTarget { type: 'pr' | 'issue' | null; number: number | null; url: string | null }
export interface TaskDeliverySummary {
  task_id: string;
  generated_at: string;
  target: DeliverySummaryTarget | null;
  delivery_summary: DeliverySummary;
  walkthrough: ReviewWalkthrough | null;
  compliance: IssueCompliance[];
}

export interface DeliverySummaryInstruction { at?: string | null; instruction?: unknown; actor?: unknown }
export interface DeliverySummaryInput {
  task: Record<string, any>;
  contract?: Record<string, any> | null;
  milestones?: Record<string, any> | null;
  milestonesCreatedAt?: string | null;
  instructions?: DeliverySummaryInstruction[];
  reviewDelivery?: Record<string, any> | null;
  verification?: TaskProgress['verification'] | null;
  now?: number;
}

type Redactor = { text: (value: string) => string; publicationPattern?: unknown };
type Clean = (value: unknown, limit: number) => string;
const oneLine = (value: unknown, limit: number) => {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};
const cleaner = (redactor?: Redactor): Clean => (value, limit) => {
  let text = oneLine(value, Math.max(limit * 3, 200));
  if (redactor) {
    try { text = maskCommandCredentials(redactor.text(text)); } catch { /* keep the bounded text */ }
  }
  return oneLine(text, limit);
};
const iso = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'number') return Number.isFinite(value) ? new Date(value).toISOString() : null;
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};
const plainObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const parseObject = (value: unknown): Record<string, any> | null => {
  if (plainObject(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try { const parsed = JSON.parse(value); return plainObject(parsed) ? parsed : null; } catch { return null; }
  }
  return null;
};
const cleanList = (clean: Clean, value: unknown, limit: number, itemLimit: number): string[] => {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const text = clean(entry, itemLimit);
    if (text && !items.includes(text)) items.push(text);
    if (items.length >= limit) break;
  }
  return items;
};

const MAX_LAYER_TITLE = 160;
const MAX_LAYER_SUMMARY = 1000;
const MAX_WALKTHROUGH_FILES = 50;
const MAX_FILE_PATH = 500;
const MAX_REQUIREMENT = 500;
const MAX_EVIDENCE = 500;
const MAX_GOAL = 1000;
const MAX_MILESTONE_TEXT = 1000;
const MAX_RISK_ITEMS = 12;
const MAX_MILESTONES = 20;
const MAX_STEERING = 10;

/** Keeps only the #44 walkthrough shape after validating it; returns null for anything malformed. */
function sanitizeWalkthrough(value: unknown, clean: Clean): ReviewWalkthrough | null {
  if (!plainObject(value) || walkthroughProblem(value)) return null;
  const layers: WalkthroughLayer[] = [];
  for (const layer of value.layers.slice(0, WALKTHROUGH_LAYER_LIMIT)) {
    if (!plainObject(layer)) continue;
    const title = clean(layer.title, MAX_LAYER_TITLE), summary = clean(layer.summary, MAX_LAYER_SUMMARY);
    if (!title || !summary) return null;
    const files = Array.isArray(layer.files)
      ? layer.files.slice(0, MAX_WALKTHROUGH_FILES).map((file: unknown) => clean(file, MAX_FILE_PATH)).filter(Boolean)
      : undefined;
    layers.push({ title, summary, ...(files?.length ? { files } : {}) });
  }
  const impact = clean(value.impact, MAX_LAYER_SUMMARY);
  return layers.length && impact ? { layers, impact } : null;
}

/** Keeps only the #44 compliance shape after validating it; returns [] for anything malformed. */
function sanitizeCompliance(value: unknown, clean: Clean): IssueCompliance[] {
  if (!Array.isArray(value) || !value.length || complianceProblem(value)) return [];
  const entries: IssueCompliance[] = [];
  for (const entry of value) {
    if (!plainObject(entry)) continue;
    const issueNumber = Number(entry.issue_number);
    if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) continue;
    const requirements = (entry.requirements || []).map((row: any) => ({
      requirement: clean(row.requirement, MAX_REQUIREMENT),
      status: row.status === 'missing' ? 'missing' as const : 'covered' as const,
      ...(typeof row.evidence === 'string' && row.evidence.trim() ? { evidence: clean(row.evidence, MAX_EVIDENCE) } : {}),
    })).filter((row: any) => row.requirement);
    if (requirements.length) entries.push({ issue_number: issueNumber, requirements });
  }
  return entries;
}

const validState = (value: unknown): 'passed' | 'failed' | 'running' =>
  value === 'failed' ? 'failed' : value === 'running' ? 'running' : 'passed';

/**
 * Derives the read-only trust-delivery summary from already-loaded task facts. Pure and deterministic: `now` only
 * stamps `generated_at`. The returned `delivery_summary` contains no timestamp so it can be hashed into the existing
 * summary-comment idempotency keys (semanticSha / body_sha) without changing on every poll.
 */
export function deriveTaskDeliverySummary(input: DeliverySummaryInput, redactor?: Redactor): TaskDeliverySummary {
  const clean = cleaner(redactor);
  const task = input.task ?? {};
  const contract = parseObject(input.contract);
  const milestones = parseObject(input.milestones) ?? {};
  const result = parseObject(task.result) ?? {};
  const reviewDelivery = parseObject(input.reviewDelivery);
  const start = plainObject(milestones.start) ? milestones.start : null;
  const plan = plainObject(milestones.plan) ? milestones.plan : null;
  const completed = plainObject(milestones.completed) ? milestones.completed : null;
  const stopped = plainObject(milestones.stopped) ? milestones.stopped : null;

  const goal = clean(contract?.goal || start?.goal || task.summary || '', MAX_GOAL);
  const criteria = cleanList(clean, contract?.criteria ?? start?.criteria, 20, MAX_GOAL);
  const intent: DeliverySummaryIntent | null = goal || criteria.length ? { goal, criteria } : null;

  const reviewTarget = parseObject(reviewDelivery?.target);
  const resultPrUrl = typeof result.pr_url === 'string' && result.pr_url ? clean(result.pr_url, 500) : null;
  let target: DeliverySummaryTarget | null = null;
  if (reviewTarget && (reviewTarget.type === 'pr' || reviewTarget.type === 'issue') && Number.isSafeInteger(Number(reviewTarget.number))) {
    const reviewNumber = Number(reviewTarget.number);
    target = { type: reviewTarget.type, number: reviewNumber, url: reviewTarget.type === 'pr' && Number(result.pr_number) === reviewNumber ? resultPrUrl : null };
  } else if (Number.isSafeInteger(Number(result.pr_number)) && Number(result.pr_number) > 0) {
    target = { type: 'pr', number: Number(result.pr_number), url: resultPrUrl };
  } else if (Number.isSafeInteger(Number(task.object_number)) && Number(task.object_number) > 0 && (task.target_type === 'pr' || task.target_type === 'issue')) {
    target = { type: task.target_type, number: Number(task.object_number), url: resultPrUrl };
  }

  const walkthrough = reviewDelivery && target?.type === 'pr' ? sanitizeWalkthrough(reviewDelivery.walkthrough, clean) : null;
  const compliance = reviewDelivery && target?.type === 'pr' ? sanitizeCompliance(reviewDelivery.compliance, clean) : [];

  const collected: Array<{ order: number; atMs: number; milestone: DeliverySummaryMilestone }> = [];
  let order = 0;
  const add = (milestone: DeliverySummaryMilestone) => {
    const atMs = milestone.at ? Date.parse(milestone.at) : 0;
    collected.push({ order: order++, atMs: Number.isNaN(atMs) ? 0 : atMs, milestone });
  };
  if (start) {
    const summary = clean(start.reason || start.goal || '', MAX_GOAL);
    if (summary) add({ key: 'start', at: iso(input.milestonesCreatedAt), summary });
  }
  if (plan) {
    const summary = clean(plan.conclusion || '', MAX_MILESTONE_TEXT);
    const items = cleanList(clean, plan.changes, 12, MAX_REQUIREMENT);
    const acceptance = cleanList(clean, plan.acceptance, 12, MAX_REQUIREMENT);
    if (summary || items.length || acceptance.length) add({ key: 'plan', at: iso(plan.at), ...(summary ? { summary } : {}), ...(items.length ? { items } : {}), ...(acceptance.length ? { acceptance } : {}) });
  }
  if (completed) {
    const items = cleanList(clean, completed.changes, 12, MAX_REQUIREMENT);
    const tests = cleanList(clean, completed.tests, 12, MAX_REQUIREMENT);
    add({ key: 'completed', at: iso(completed.at), ...(items.length ? { items } : {}), ...(tests.length ? { tests } : {}) });
  }
  if (stopped) {
    const summary = clean(stopped.reason || '', MAX_MILESTONE_TEXT);
    const humanAction = clean(stopped.human_action || '', MAX_MILESTONE_TEXT);
    if (summary || humanAction) add({ key: 'stopped', at: iso(stopped.at), ...(summary ? { summary } : {}), ...(humanAction ? { human_action: humanAction } : {}) });
  }
  const instructions = (input.instructions ?? []).slice(-MAX_STEERING);
  for (const entry of instructions) {
    if (!entry || typeof entry.instruction !== 'string') continue;
    const summary = clean(entry.instruction, MAX_MILESTONE_TEXT);
    if (!summary) continue;
    const actor = clean(entry.actor || '', 120);
    add({ key: 'steering', at: iso(entry.at), summary, ...(actor ? { actor } : {}) });
  }
  collected.sort((left, right) => (left.atMs || Number.MAX_SAFE_INTEGER) - (right.atMs || Number.MAX_SAFE_INTEGER) || left.order - right.order);
  const summaryMilestones = collected.slice(-MAX_MILESTONES).map(entry => entry.milestone);

  const progressVerification = input.verification;
  const commands = Array.isArray(progressVerification?.latest)
    ? progressVerification!.latest.slice(0, 5).map(item => ({
        command: clean(item.command, 240) || '—',
        state: validState(item.state),
        exit_code: typeof item.exit_code === 'number' && Number.isFinite(item.exit_code) ? Math.trunc(item.exit_code) : null,
        at: iso(item.at),
      }))
    : [];
  const reportedTests = cleanList(clean, completed?.tests, 12, MAX_REQUIREMENT);
  const verification: DeliverySummaryVerification = {
    total: Math.max(0, Math.trunc(Number(progressVerification?.total) || 0)),
    passed: Math.max(0, Math.trunc(Number(progressVerification?.passed) || 0)),
    failed: Math.max(0, Math.trunc(Number(progressVerification?.failed) || 0)),
    running: Math.max(0, Math.trunc(Number(progressVerification?.running) || 0)),
    commands,
    reported_tests: reportedTests,
  };

  const risks: string[] = [];
  const pushRisk = (value: unknown, limit = MAX_REQUIREMENT) => {
    const text = clean(value, limit);
    if (text && !risks.includes(text) && risks.length < MAX_RISK_ITEMS) risks.push(text);
  };
  for (const item of cleanList(clean, result.unknowns, MAX_RISK_ITEMS, MAX_REQUIREMENT)) if (!risks.includes(item) && risks.length < MAX_RISK_ITEMS) risks.push(item);
  for (const constraint of cleanList(clean, contract?.constraints, MAX_RISK_ITEMS, MAX_REQUIREMENT)) if (!risks.includes(constraint) && risks.length < MAX_RISK_ITEMS) risks.push(constraint);

  return {
    task_id: String(task.id ?? ''),
    generated_at: new Date(Number.isFinite(input.now) ? Number(input.now) : Date.now()).toISOString(),
    target,
    delivery_summary: { intent, milestones: summaryMilestones, verification, risks_and_assumptions: risks },
    walkthrough,
    compliance,
  };
}

const deliveryWords = {
  zh: {
    heading: '交付摘要', intent: '改动意图', criteria: '验收标准', milestones: '过程里程碑', verification: '验证证据',
    risks: '已知风险与假设', passed: '通过', failed: '失败', running: '运行中', commands: '最近验证命令',
    reportedTests: '已汇报测试', unverified: '没有测试、类型检查、lint 或构建命令的运行记录', colon: '：', join: '；', step: '、',
    keys: { start: '开始', plan: '方案', completed: '完成', stopped: '停止', steering: '人工指导' },
  },
  en: {
    heading: 'Delivery summary', intent: 'Change intent', criteria: 'Acceptance criteria', milestones: 'Process milestones',
    verification: 'Verification evidence', risks: 'Known risks and assumptions', passed: 'passed', failed: 'failed', running: 'running',
    commands: 'Recent verification commands', reportedTests: 'Reported tests', unverified: 'no test, type check, lint or build command on record', colon: ': ', join: '; ', step: ', ',
    keys: { start: 'Started', plan: 'Plan', completed: 'Completed', stopped: 'Stopped', steering: 'Steering' },
  },
};
const clip = (value: string, limit: number) => value.length > limit ? value.slice(0, limit - 1) + '…' : value;

/**
 * Renders the task-only delivery summary as markdown paragraphs for the existing summary comments (review summary and
 * Issue development progress). The caller picks the same language its comment already uses. Empty groups are omitted,
 * so a task with no recorded facts appends nothing.
 */
export function renderDeliverySummaryMarkdown(summary: DeliverySummary | null | undefined, language: 'zh' | 'en'): string[] {
  if (!summary) return [];
  const w = deliveryWords[language], colon = w.colon, lines: string[] = [];
  if (summary.intent?.goal) lines.push(`- **${w.intent}**${colon}${clip(summary.intent.goal, 600)}`);
  if (summary.intent?.criteria?.length) lines.push(`- **${w.criteria}**${colon}${clip(summary.intent.criteria.join(w.join), 600)}`);
  const milestoneLines: string[] = [];
  for (const milestone of summary.milestones.slice(0, 8)) {
    const label = w.keys[milestone.key] || milestone.key;
    const when = milestone.at ? ` (${milestone.at.slice(0, 16).replace('T', ' ')} UTC)` : '';
    const details: string[] = [];
    if (milestone.summary) details.push(clip(milestone.summary, 400));
    if (milestone.items?.length) details.push(clip(milestone.items.join(w.step), 300));
    if (milestone.acceptance?.length) details.push(clip(milestone.acceptance.join(w.step), 300));
    if (milestone.tests?.length) details.push(clip(milestone.tests.join(w.step), 300));
    if (milestone.human_action) details.push(clip(milestone.human_action, 300));
    if (milestone.actor) details.push(milestone.actor);
    if (!details.length) continue;
    milestoneLines.push(`  - **${label}**${when}${colon}${details.join(w.join)}`);
  }
  if (milestoneLines.length) lines.push(`- **${w.milestones}**${colon}`, ...milestoneLines);
  const v = summary.verification;
  const verifyBits: string[] = [];
  if (v.total || v.passed || v.failed || v.running) verifyBits.push(`${w.passed} ${v.passed} / ${w.failed} ${v.failed} / ${w.running} ${v.running}`);
  if (v.commands.length) verifyBits.push(`${w.commands}${colon}${v.commands.map(item => `\`${clip(item.command, 120).replace(/`/g, "'")}\` (${w[item.state]})`).join(w.step)}`);
  if (v.reported_tests.length) verifyBits.push(`${w.reportedTests}${colon}${clip(v.reported_tests.join(w.step), 400)}`);
  // Said only beside something else the task recorded, so an empty summary stays empty.
  if (!v.total && (lines.length || verifyBits.length)) verifyBits.unshift(w.unverified);
  if (verifyBits.length) lines.push(`- **${w.verification}**${colon}${verifyBits.join(w.join)}`);
  if (summary.risks_and_assumptions.length) lines.push(`- **${w.risks}**${colon}${clip(summary.risks_and_assumptions.join(w.join), 600)}`);
  return lines.length ? [`**${w.heading}**`, ...lines] : [];
}

/**
 * Reads the facts `deriveTaskDeliverySummary` needs. Only whitelisted structured columns are selected; no model logs,
 * raw outputs or secrets are read. Never writes.
 */
export async function readTaskDeliverySummary(store: Store, taskId: string, options: { now?: number } = {}): Promise<TaskDeliverySummary | null> {
  const sql = store.pg.sql;
  const [task] = await sql`SELECT id,repository_id,kind,status,summary,object_number,target_type,result FROM tasks WHERE id=${taskId}`;
  if (!task) return null;
  const redactor = configuredRedactor(store, String(task.repository_id));
  const [record] = await sql`SELECT contract FROM task_records WHERE task_id=${taskId}`;
  const contract = parseObject(record?.contract);
  const [progressRow] = await sql`SELECT milestones,created_at FROM issue_development_progress WHERE task_id=${taskId}`;
  const milestones = parseObject(progressRow?.milestones);
  const instructionRows = await sql`SELECT created_at, task_history_json(data)->>'instruction' AS instruction, task_history_json(data)->>'actor' AS actor
    FROM task_history WHERE task_id=${taskId} AND type='supplemental_instruction' ORDER BY id DESC LIMIT ${MAX_STEERING}`;
  const instructions: DeliverySummaryInstruction[] = [...instructionRows].reverse()
    .map(row => ({ at: iso(row.created_at), instruction: row.instruction, actor: row.actor }));

  const result = parseObject(task.result);
  let reviewDelivery = parseObject(result?.review_delivery);
  if (!reviewDelivery) {
    let prNumber = Number.isSafeInteger(Number(result?.pr_number)) && Number(result?.pr_number) > 0 ? Number(result?.pr_number) : NaN;
    if (!Number.isSafeInteger(prNumber) && Number.isSafeInteger(Number(task.object_number)) && task.target_type === 'pr' && Number(task.object_number) > 0) prNumber = Number(task.object_number);
    if (!Number.isSafeInteger(prNumber)) {
      const [owned] = await sql`SELECT number FROM bot_pull_requests WHERE repository_id=${String(task.repository_id)} AND source_task_id=${taskId} ORDER BY number DESC LIMIT 1`;
      if (owned?.number != null) prNumber = Number(owned.number);
    }
    if (Number.isSafeInteger(prNumber) && prNumber > 0) {
      const reviews = await sql`SELECT result FROM tasks WHERE repository_id=${String(task.repository_id)} AND object_number=${prNumber}
        AND jsonb_typeof(result)='object' AND result->'review_delivery' IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 5`;
      for (const row of reviews) {
        const candidate = parseObject(parseObject(row.result)?.review_delivery);
        if (candidate && (candidate.walkthrough || candidate.compliance)) { reviewDelivery = candidate; break; }
      }
    }
  }
  const progress = await readTaskProgress(store, taskId, { now: options.now ?? Date.now() });
  return deriveTaskDeliverySummary({
    task: { ...task, result },
    contract,
    milestones,
    milestonesCreatedAt: iso(progressRow?.created_at),
    instructions,
    reviewDelivery,
    verification: progress?.verification ?? null,
    now: options.now,
  }, redactor);
}
