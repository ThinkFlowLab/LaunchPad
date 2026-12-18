import { createHash } from 'node:crypto';
import type { Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { oldSql } from '../db/old-sql.js';
import { deriveIssueRow, loadContextMaps } from '../board/issues.js';
import { derivePrRow, loadPrContextMaps } from '../board/prs.js';
import { synthesizeHumanDecision, type HumanDecisionCard } from '../board/decision.js';

// The decision sources of the projects in scope (#55, slice 2): every Issue, pull request or standalone task that is
// waiting for a person to decide, with the stable id the durable projection keys on and the fingerprint that tells a new
// question from a refreshed card. The workbench and the projection read the same function, so a card a reader sees and an
// item the projection stores can never disagree about what is being asked.
//
// Nothing here calls GitHub and nothing writes: it reads the projections the platform already keeps.
//
// Every project asked for is read in ONE pass — one open-objects query, one context map per kind, one decision-task
// query — so a console page that spans thirty projects pays for one read and not thirty. The result is grouped by
// project, in the order the projects were asked for.

// The states of a task that asks a person to decide, and the predicate of a task that has not ended.
const DECISION_TASK_SQL = "('needs_help','needs_replan')";
const NON_TERMINAL_PREDICATE = "status NOT IN ('succeeded','completed','pr_opened','cancelled')";

/** The PostgreSQL handle the board's projections read through: the pool, or the transaction of a caller. */
export interface DecisionSourceSql { readonly sql: Queryable }

export interface DecisionSource {
  /** `issue:<repository_id>:<number>`, `pr:<repository_id>:<number>` or `task:<task_id>`: what an item is keyed on. */
  id: string;
  repository_id: string;
  full_name: string;
  source_type: 'issue' | 'pr' | 'task';
  object_number: number | null;
  title: string;
  url: string | null;
  task_id: string | null;
  task_status: string | null;
  can_respond_directly: boolean;
  badge_label: string;
  priority: string;
  waiting_since: string;
  updated_at: string;
  decision: HumanDecisionCard;
  /** The linked task's record revision (decimal string), or null when no task carries the decision. */
  task_revision: string | null;
  /** What a new generation is made of: see `decisionFingerprint`. */
  fingerprint: string;
}

/** The short label of a card, in the console's wording. */
export function decisionBadgeLabel(card: HumanDecisionCard): string {
  if (card.kind === 'missing_info') return '待补信息';
  if (card.kind === 'confirmation') return '待确认';
  if (card.kind === 'escalation') return '需协助';
  return '待拍板';
}

const normalized = (value: unknown) => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();

/**
 * What makes a decision a new one: the question, the options it offers, the information it says is missing, the task
 * that carries it and that task's record revision. Everything else on a card (its context, resume hint, source link,
 * waiting status, times, counts and wording) is metadata: refreshing it is not a new question and must not restart the
 * deadline. The value is the SHA-256 of the normalized JSON, so it is stable across processes and restarts.
 */
export function decisionFingerprint(input: { decision: HumanDecisionCard; task_id: string | null; decision_revision: string | null }): string {
  const card = input.decision;
  const payload = {
    question: normalized(card.question),
    options: (card.options ?? []).map(option => ({
      id: normalized(option.id), title: normalized(option.title), recommended: option.recommended === true,
    })).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    missing_items: [...new Set((card.missing_items ?? []).map(normalized).filter(Boolean))].sort(),
    task_id: input.task_id ?? null,
    decision_revision: input.decision_revision ?? null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function parseJsonSafe(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** The ids of one statement: PostgreSQL takes at most 65535 parameters, and a scope of many projects has no limit. */
const STATEMENT_IDS = 500;
function idChunks(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += STATEMENT_IDS) chunks.push(ids.slice(index, index + STATEMENT_IDS));
  return chunks;
}

/** The newest manager disposition, the acceptance reason and the board reference of each decision task. */
async function loadDecisionTaskEnrichment(sql: DecisionSourceSql, taskIds: string[]) {
  const dispositionByTask = new Map<string, any>();
  const acceptanceByTask = new Map<string, any>();
  const boardRefByTask = new Map<string, { object_type: 'issue' | 'pr'; object_number: number }>();
  if (!taskIds.length) return { dispositionByTask, acceptanceByTask, boardRefByTask };
  for (const chunk of idChunks(taskIds)) {
    const marks = chunk.map(() => '?').join(',');
    for (const row of await oldSql(sql).all(
      `SELECT task_id, data FROM (
         SELECT task_id, data, row_number() OVER (PARTITION BY task_id ORDER BY id DESC) AS rn
         FROM task_history
         WHERE task_id IN (${marks}) AND type='manager_disposition' AND length(data)<=32768
       ) ranked WHERE rn=1`,
      ...chunk,
    )) {
      const parsed = parseJsonSafe(row.data);
      if (parsed && typeof parsed === 'object') dispositionByTask.set(String(row.task_id), parsed);
    }
    for (const row of await oldSql(sql).all(`SELECT task_id, acceptance FROM task_records WHERE task_id IN (${marks}) AND acceptance IS NOT NULL`, ...chunk)) {
      const parsed = parseJsonSafe(row.acceptance);
      if (parsed && typeof parsed === 'object') acceptanceByTask.set(String(row.task_id), parsed);
    }
    for (const row of await oldSql(sql).all(`SELECT task_id, object_number FROM board_issue_tasks WHERE task_id IN (${marks})`, ...chunk)) {
      boardRefByTask.set(String(row.task_id), { object_type: 'issue', object_number: Number(row.object_number) });
    }
    for (const row of await oldSql(sql).all(`SELECT task_id, object_number FROM board_pr_tasks WHERE task_id IN (${marks})`, ...chunk)) {
      boardRefByTask.set(String(row.task_id), { object_type: 'pr', object_number: Number(row.object_number) });
    }
  }
  return { dispositionByTask, acceptanceByTask, boardRefByTask };
}

function standaloneDecision(t: Row, disp: any, acc: any) {
  const taskId = String(t.id);
  const card = synthesizeHumanDecision({
    disposition: disp,
    taskStatus: t.status,
    taskSummary: t.summary,
    acceptanceReason: acc?.reason,
    sourceUrl: null,
  });
  if (!card) return null;
  const waitingSince = String(t.updated_at || t.created_at);
  return {
    id: `task:${taskId}`,
    repository_id: String(t.repository_id),
    full_name: String(t.full_name || ''),
    source_type: 'task' as const,
    object_number: t.object_number ? Number(t.object_number) : null,
    title: String(t.summary || `任务 ${taskId.slice(0, 8)}`),
    url: null as string | null,
    task_id: taskId,
    task_status: String(t.status),
    can_respond_directly: true,
    badge_label: decisionBadgeLabel(card),
    priority: t.priority ? String(t.priority) : 'P2',
    waiting_since: waitingSince,
    updated_at: waitingSince,
    decision: card,
  };
}

/**
 * Every decision source of the projects in scope, unpaginated: the open objects that ask for a decision, and the tasks
 * waiting for one that no open object carries. An object card wins over the standalone card of the task behind it, as it
 * always did; the projection migrates the item of such a task instead of asking a second question.
 *
 * `repositoryIds` is read in one pass: the object and task queries take every project at once, the context maps are
 * keyed by repository and object number already, and the ids of the enrichment and revision reads travel in statements
 * of 500. The sync worker passes the one project it is snapshotting.
 */
export async function collectDecisionSources(repositoryIds: readonly string[], sql: DecisionSourceSql): Promise<DecisionSource[]> {
  const ids = [...new Set(repositoryIds.map(id => String(id)).filter(Boolean))];
  if (!ids.length) return [];
  const store = { pg: { sql: sql.sql } } as any;
  const marks = ids.map(() => '?').join(',');
  const openObjects = await oldSql(sql).all(
    `SELECT o.repository_id, o.object_type, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
     FROM board_objects o
     JOIN repositories r ON r.id=o.repository_id
     WHERE o.repository_id IN (${marks}) AND coalesce(o.github_state,'open')<>'closed'
     ORDER BY o.repository_id, o.last_seen DESC, o.object_number DESC`,
    ...ids,
  ) as unknown as Row[];
  const issueObjects = openObjects.filter(o => o.object_type === 'issue');
  const prObjects = openObjects.filter(o => o.object_type === 'pr');

  // The context of every open object of every project in scope, one statement per kind.
  const issueMaps = await loadContextMaps(store, issueObjects);
  const prMaps = await loadPrContextMaps(store, prObjects);

  // Every task waiting for a decision in these projects: no limit, so a project with more than a page of them still
  // materializes all of them and a count is never a page length.
  const decisionTaskRows = await oldSql(sql).all(
    `SELECT t.id, t.repository_id, t.kind, t.status, t.summary, t.priority, t.object_number, t.error_code, t.created_at, t.updated_at, r.full_name
     FROM tasks t
     JOIN repositories r ON r.id=t.repository_id
     WHERE t.repository_id IN (${marks}) AND t.${NON_TERMINAL_PREDICATE} AND t.status IN ${DECISION_TASK_SQL}
     ORDER BY t.repository_id, t.updated_at ASC, t.id ASC`,
    ...ids,
  ) as unknown as Row[];
  const decisionTaskById = new Map(decisionTaskRows.map(r => [String(r.id), r]));
  const { dispositionByTask, acceptanceByTask, boardRefByTask } = await loadDecisionTaskEnrichment(sql, decisionTaskRows.map(r => String(r.id)));

  // Index decision tasks by object key for deduplication with board_objects derivations.
  const decisionTaskByObjectKey = new Map<string, Row>();
  for (const t of decisionTaskRows) {
    const mapped = boardRefByTask.get(String(t.id));
    if (mapped) {
      decisionTaskByObjectKey.set(`${t.repository_id}:${mapped.object_type}:${mapped.object_number}`, t);
    } else if (Number.isSafeInteger(Number(t.object_number)) && Number(t.object_number) >= 1) {
      const oType = String(t.kind).endsWith('.pr') ? 'pr' : 'issue';
      const objKey = `${t.repository_id}:${oType}:${t.object_number}`;
      if (!decisionTaskByObjectKey.has(objKey)) decisionTaskByObjectKey.set(objKey, t);
    }
  }

  // What each project asked for, in the order the projects were asked for. Inside a project the cards stand as a read
  // of that project alone has always returned them: object cards first, then the tasks no open object carries.
  type Card = Omit<DecisionSource, 'task_revision' | 'fingerprint'>;
  const byProject = new Map<string, Card[]>(ids.map(id => [id, [] as Card[]]));
  const cardsOf = (row: Row) => {
    const project = String(row.repository_id);
    let list = byProject.get(project);
    if (!list) byProject.set(project, list = []);
    return list;
  };
  const consumedTaskIds = new Set<string>();

  // 1. Issue-based decisions
  for (const obj of issueObjects) {
    const key = `${obj.repository_id}:${obj.object_number}`;
    const dev = issueMaps.latestDev.get(key);
    const rev = issueMaps.latestReview.get(key);
    const progress = dev ? (issueMaps.progressByTask.get(String(dev.task_id)) ?? null) : null;
    const derived = deriveIssueRow(
      obj,
      rev,
      dev,
      issueMaps.latestPr.get(key) ?? null,
      issueMaps.latestReviewDispatch.get(key),
      issueMaps.latestIntakeDispatch.get(key),
      progress,
      issueMaps.ceilings.get(String(obj.repository_id)) ?? 'issue',
    ) as Record<string, any>;

    const objKey = `${obj.repository_id}:issue:${obj.object_number}`;
    const linkedHelpTask = (dev && decisionTaskById.get(String(dev.task_id)))
      || (rev && decisionTaskById.get(String(rev.task_id)))
      || decisionTaskByObjectKey.get(objKey)
      || null;

    const devStatus = dev ? String(dev.status) : '';
    const isDecisionStatus = derived.status === 'human_decision_required' || derived.status === 'needs_information';
    const isNoChangesConfirm = derived.status === 'blocked' && dev && devStatus === 'completed' && Number(dev.no_changes) === 1 && !derived.pr;
    const isStoppedWithDecision = derived.status === 'blocked' && !!(progress?.stopped?.human_action || progress?.stopped?.options?.length);
    if (!isDecisionStatus && !linkedHelpTask && !isNoChangesConfirm && !isStoppedWithDecision) continue;

    const helpTaskId = linkedHelpTask ? String(linkedHelpTask.id) : (dev ? String(dev.task_id) : rev ? String(rev.task_id) : null);
    if (linkedHelpTask) consumedTaskIds.add(String(linkedHelpTask.id));
    const disp = linkedHelpTask ? dispositionByTask.get(String(linkedHelpTask.id)) : null;
    const acc = linkedHelpTask ? acceptanceByTask.get(String(linkedHelpTask.id)) : null;
    const card = synthesizeHumanDecision({
      humanDecisionJson: linkedHelpTask ? (dev?.human_decision_json ?? rev?.human_decision_json) : (derived.human_decision ?? rev?.human_decision_json ?? dev?.human_decision_json),
      conclusion: rev?.conclusion,
      humanAction: rev?.human_action ?? dev?.human_action,
      recommendation: rev?.recommendation ?? dev?.recommendation,
      stopped: progress?.stopped ?? null,
      disposition: disp,
      taskStatus: linkedHelpTask?.status ?? devStatus,
      taskSummary: linkedHelpTask?.summary ?? dev?.summary ?? rev?.summary,
      acceptanceReason: acc?.reason,
      noChanges: Boolean(isNoChangesConfirm),
      sourceUrl: derived.url,
    });
    if (!card) continue;

    const waitingSince = String(
      linkedHelpTask?.updated_at
        || (isDecisionStatus ? rev?.updated_at : dev?.updated_at)
        || derived.last_activity
        || obj.last_seen,
    );
    cardsOf(obj).push({
      id: `issue:${obj.repository_id}:${obj.object_number}`,
      repository_id: String(obj.repository_id),
      full_name: String(obj.full_name || ''),
      source_type: 'issue',
      object_number: Number(obj.object_number),
      title: derived.title || `Issue #${obj.object_number}`,
      url: derived.url ?? null,
      task_id: helpTaskId,
      task_status: linkedHelpTask ? String(linkedHelpTask.status) : (isDecisionStatus ? (rev?.status ? String(rev.status) : null) : (devStatus || null)),
      can_respond_directly: Boolean(linkedHelpTask && ['needs_help', 'needs_replan'].includes(String(linkedHelpTask.status))),
      badge_label: decisionBadgeLabel(card),
      priority: linkedHelpTask?.priority ? String(linkedHelpTask.priority) : 'P2',
      waiting_since: waitingSince,
      updated_at: waitingSince,
      decision: card,
    });
  }

  // 2. Pull-request decisions (what a reader must decide; reviews of a delivered PR are not decisions)
  for (const obj of prObjects) {
    const key = `${obj.repository_id}:${obj.object_number}`;
    const rev = prMaps.latestReview.get(key);
    const dev = prMaps.latestDev.get(key);
    const botPr = prMaps.botPrMap.get(key) ?? null;
    const checks = prMaps.checksByPr.get(key) ?? null;
    const derived = derivePrRow(
      obj,
      rev,
      dev,
      botPr,
      checks,
      prMaps.latestReviewDispatch.get(key),
      prMaps.latestIntakeDispatch.get(key),
    ) as Record<string, any>;

    const objKey = `${obj.repository_id}:pr:${obj.object_number}`;
    const linkedHelpTask = (dev && decisionTaskById.get(String(dev.task_id)))
      || (rev && decisionTaskById.get(String(rev.task_id)))
      || decisionTaskByObjectKey.get(objKey)
      || null;
    const isDraft = derived.draft === true;

    const hasReviewDecision = !isDraft && derived.status === 'needs_attention' && !!derived.human_decision && !linkedHelpTask;
    if (!linkedHelpTask && !hasReviewDecision) continue;
    if (linkedHelpTask) consumedTaskIds.add(String(linkedHelpTask.id));
    const disp = linkedHelpTask ? dispositionByTask.get(String(linkedHelpTask.id)) : null;
    const acc = linkedHelpTask ? acceptanceByTask.get(String(linkedHelpTask.id)) : null;
    const card = synthesizeHumanDecision({
      humanDecisionJson: linkedHelpTask ? (dev?.human_decision_json ?? rev?.human_decision_json) : (derived.human_decision ?? rev?.human_decision_json),
      conclusion: rev?.conclusion,
      humanAction: rev?.human_action ?? dev?.human_action,
      recommendation: rev?.recommendation ?? dev?.recommendation,
      disposition: disp,
      taskStatus: linkedHelpTask?.status ?? dev?.status,
      taskSummary: linkedHelpTask?.summary ?? dev?.summary ?? rev?.summary,
      acceptanceReason: acc?.reason,
      sourceUrl: derived.url,
    });
    if (!card) continue;

    const waitingSince = String(linkedHelpTask?.updated_at || rev?.updated_at || dev?.updated_at || derived.last_activity || obj.last_seen);
    cardsOf(obj).push({
      id: `pr:${obj.repository_id}:${obj.object_number}`,
      repository_id: String(obj.repository_id),
      full_name: String(obj.full_name || ''),
      source_type: 'pr',
      object_number: Number(obj.object_number),
      title: derived.title || `PR #${obj.object_number}`,
      url: derived.url ?? null,
      task_id: linkedHelpTask ? String(linkedHelpTask.id) : (rev?.task_id ? String(rev.task_id) : dev?.task_id ? String(dev.task_id) : null),
      task_status: linkedHelpTask ? String(linkedHelpTask.status) : (rev?.status ? String(rev.status) : null),
      can_respond_directly: Boolean(linkedHelpTask && ['needs_help', 'needs_replan'].includes(String(linkedHelpTask.status))),
      badge_label: decisionBadgeLabel(card),
      priority: linkedHelpTask?.priority ? String(linkedHelpTask.priority) : 'P2',
      waiting_since: waitingSince,
      updated_at: waitingSince,
      decision: card,
    });
  }

  // 3. Standalone tasks in needs_help / needs_replan that no open object above represents
  for (const t of decisionTaskRows) {
    const taskId = String(t.id);
    if (consumedTaskIds.has(taskId)) continue;
    const entry = standaloneDecision(t, dispositionByTask.get(taskId), acceptanceByTask.get(taskId));
    if (entry) cardsOf(t).push(entry);
  }

  // Project after project, in the order they were asked for.
  const decisions = [...byProject.values()].flat();

  // The task record revision of every linked task: part of what makes a decision a new one.
  const taskIds = [...new Set(decisions.map(d => d.task_id).filter((id): id is string => Boolean(id)))];
  const revisions = new Map<string, string>();
  for (const chunk of idChunks(taskIds)) {
    for (const row of await oldSql(sql).all(`SELECT task_id, revision::text AS revision FROM task_records WHERE task_id IN (${chunk.map(() => '?').join(',')})`, ...chunk)) {
      revisions.set(String(row.task_id), String(row.revision));
    }
  }
  return decisions.map(source => {
    const taskRevision = source.task_id ? revisions.get(source.task_id) ?? null : null;
    return {
      ...source,
      task_revision: taskRevision,
      fingerprint: decisionFingerprint({ decision: source.decision, task_id: source.task_id, decision_revision: taskRevision }),
    };
  });
}
