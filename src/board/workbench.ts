import { createHash } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { activeStatusList as ACTIVE_STATUSES } from '../app/project-activity.js';
import { type Actor, repository, scope } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { explainFailure, failureCause } from '../agent/failures.js';
import { currentOperation } from '../agent/workspace.js';
import { repositoryConcurrency } from '../app/settings.js';
import { liveRoleConfiguration, type RoleConfiguration } from '../roles/definition.js';
import { attributeCapacityWaitingRole, attributeControllerQueuedRole } from '../roles/flow.js';
import { taskOriginsForDisplay } from '../tasks/origin-display.js';
import { deriveIssueWithMaps, loadContextMaps } from './issues.js';
import { derivePrRow, loadPrContextMaps } from './prs.js';
import { attachMainlineToIssueRows, attachMainlineToPrRows, loadDeliveryMainlineForObject } from './delivery-progress.js';
import type { DeliveryMainline } from './delivery-timeline.js';
import type { GateChecksSummary } from './projection-reads.js';
import { clipDecisionText, synthesizeHumanDecision, type HumanDecisionCard } from './decision.js';
import { getRepositoryDeliveryGuardrails } from '../pr-metrics/snapshot.js';
import { boardStatus } from '../public-board/state.js';
import { oldRows } from '../tasks/repo/shape.js';
import { attachTaskStops } from '../tasks/stops.js';

const QUEUED_WAITING = ['queued', 'retry_wait', 'waiting_coordination', 'waiting_event', 'waiting_pr_head'] as const;
const WORK_BLOCKED = ['paused', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'waiting_publication'] as const;
// The partial open-task indexes require literal states, including for generic plans.
const statusList = (states: readonly string[]) => "('" + states.join("','") + "')";
const ACTIVE_SQL = statusList(ACTIVE_STATUSES);
const QUEUED_WAITING_SQL = statusList(QUEUED_WAITING);
const DECISION_TASK_SQL = "('needs_help','needs_replan')";
const BLOCKER_TASK_SQL = statusList(['failed', ...WORK_BLOCKED]);
const WORK_STATUSES = [...ACTIVE_STATUSES, ...QUEUED_WAITING, ...WORK_BLOCKED];
const WORK_SQL = statusList(WORK_STATUSES);
const OPEN_SQL = statusList([...WORK_STATUSES, 'failed', 'needs_help', 'needs_replan']);
const DONE_TASK_SQL = "('succeeded','completed','pr_opened')";
const NON_TERMINAL_PREDICATE = "status NOT IN ('succeeded','completed','pr_opened','cancelled')";

const ACTIVITY_FILTERS = new Set(['all', 'pr', 'review', 'fix', 'human', 'skipped']);
const GLOBAL_SECTIONS = new Set(['all', 'decisions', 'human_reviews', 'blockers']);
const PRIORITY_ORDER: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const HARNESS_LABELS: Record<string, string> = {
  pi: 'Pi',
  codex: 'Codex',
  claude_code: 'Claude Code',
};

export interface ProgressStep {
  key: 'prepare' | 'work' | 'validate' | 'qa' | 'publish';
  label: string;
  state: 'done' | 'active' | 'pending' | 'skipped';
}

export interface LiveOperationView {
  text: string;
  kind: 'prepare' | 'command' | 'read' | 'write' | 'github' | 'model' | 'qa' | 'publish';
}

function parseJsonSafe(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function redactInlineCommand(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\b(Bearer|token|ghp_|ghs_|gho_|sk-)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Z0-9_]*)=([^\s'"]+|'[^']*'|"[^"]*")/gi, '$1=***')
    .trim();
}

function clipPath(raw: unknown): string {
  const clean = String(raw ?? '').trim().replace(/^\/+/, '');
  if (!clean) return '工作区文件';
  if (clean.length <= 64) return clean;
  return '…/' + clean.slice(-60);
}

/** Maps an in-memory `currentOperation(taskId)` + task state into a concise, human-readable real-time action phrase. */
export function describeLiveOperation(
  op: { id: string; request: any } | null,
  task: { status: string; phase?: string | null; active_role?: string | null; active_harness?: string | null; model_turns?: number },
): LiveOperationView {
  const req = op?.request;
  const reqType = typeof req?.type === 'string' ? req.type : '';
  if (reqType === 'workspace_command' || reqType === 'command') {
    const cmd = clipDecisionText(redactInlineCommand(String(req.command ?? '')), 88);
    return {
      text: cmd ? `正在执行命令：${cmd}` : '正在执行工作区命令',
      kind: 'command',
    };
  }
  if (reqType === 'workspace_read') {
    return { text: `正在读取文件：${clipPath(req.path)}`, kind: 'read' };
  }
  if (reqType === 'workspace_write') {
    return { text: `正在修改文件：${clipPath(req.path)}`, kind: 'write' };
  }
  if (
    reqType === 'workspace_checkout'
    || reqType === 'workspace_worktree_create'
    || reqType === 'workspace_worktree_bind'
    || reqType === 'workspace_init'
    || reqType === 'git_import'
    || reqType === 'workspace_restore'
  ) {
    return { text: '正在准备工作区与代码检出', kind: 'prepare' };
  }
  if (
    reqType === 'workspace_snapshot'
    || reqType === 'workspace_finalize'
    || reqType === 'workspace_verify_merge'
    || reqType === 'workspace_git_export_pack'
  ) {
    return { text: '正在校验候选改动与准备交付物', kind: 'publish' };
  }
  if (reqType.startsWith('workspace_agent_') || reqType.startsWith('workspace_harness_')) {
    const harnessLabel = HARNESS_LABELS[String(task.active_harness ?? '')] || 'AI';
    return { text: `正在运行 ${harnessLabel} 代理会话`, kind: 'model' };
  }
  if (reqType.startsWith('github_')) {
    return { text: '正在读取 GitHub 上下文', kind: 'github' };
  }

  const phase = String(task.phase ?? '');
  const status = String(task.status ?? '');
  const role = String(task.active_role ?? '');
  if (phase === 'publish' || status === 'publishing' || status === 'result_ready') {
    return { text: '正在推送分支 / 发布 PR 或检视', kind: 'publish' };
  }
  if (phase === 'acceptance' || role === 'qa') {
    return { text: '正在执行独立 QA 验收', kind: 'qa' };
  }
  if (status === 'validating') {
    return { text: '正在运行验证与测试', kind: 'command' };
  }
  if (phase === 'prepare' || status === 'preparing') {
    return { text: '正在准备工作区与任务上下文', kind: 'prepare' };
  }
  const turns = Number(task.model_turns ?? 0);
  if (turns > 0) {
    return { text: `正在思考与生成方案（第 ${turns} 轮）`, kind: 'model' };
  }
  if (role === 'reviewer') return { text: '正在检视代码改动与需求完整性', kind: 'model' };
  if (role === 'test') return { text: '正在设计并执行针对性验证', kind: 'command' };
  return { text: '正在分析上下文并推进任务', kind: 'model' };
}

/** Builds the lightweight 5-segment progress bar (`准备 → 分析/开发 → 验证 → 独立 QA → 发布`). */
export function buildTaskProgressSteps(
  task: {
    kind: string;
    status: string;
    phase?: string | null;
    active_role?: string | null;
    completed_roles?: string[];
    requires_qa?: boolean;
  },
  liveOpKind?: LiveOperationView['kind'],
): ProgressStep[] {
  const kind = String(task.kind ?? '');
  const isReview = kind === 'review.issue' || kind === 'review.pr' || task.active_role === 'reviewer';
  const workLabel = isReview ? '检视' : '分析/开发';
  const needsQa = task.requires_qa ?? (
    kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development'
    || (kind === 'task.request' && !isReview)
  );
  const status = String(task.status ?? '');
  const phase = String(task.phase ?? '');
  const activeRole = String(task.active_role ?? '');
  const completed = new Set(task.completed_roles ?? []);

  let activeIdx = 1; // 0:prepare, 1:work, 2:validate, 3:qa, 4:publish
  if (phase === 'publish' || status === 'publishing' || status === 'result_ready' || liveOpKind === 'publish') {
    activeIdx = 4;
  } else if (phase === 'acceptance' || activeRole === 'qa' || liveOpKind === 'qa') {
    activeIdx = 3;
  } else if (status === 'validating' || activeRole === 'test' || (liveOpKind === 'command' && completed.has('dev'))) {
    activeIdx = 2;
  } else if (phase === 'prepare' || status === 'preparing' || liveOpKind === 'prepare') {
    activeIdx = 0;
  } else {
    activeIdx = 1;
  }

  const keys: Array<{ key: ProgressStep['key']; label: string }> = [
    { key: 'prepare', label: '准备' },
    { key: 'work', label: workLabel },
    { key: 'validate', label: '验证' },
    { key: 'qa', label: '独立 QA' },
    { key: 'publish', label: '发布' },
  ];

  return keys.map((step, idx) => {
    if (step.key === 'qa' && !needsQa) {
      return { ...step, state: 'skipped' };
    }
    if (idx < activeIdx) return { ...step, state: 'done' };
    if (idx === activeIdx) return { ...step, state: 'active' };
    return { ...step, state: 'pending' };
  });
}

function formatClockHHMM(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

async function classifyWaitReason(
  store: Store,
  task: Row,
  runningCount: number,
  slots: number,
  nowMs: number,
  roleConfig: RoleConfiguration | null,
): Promise<{ code: string; label: string }> {
  const status = String(task.status ?? '');
  const errorCode = String(task.error_code ?? '');
  const nextRunAt = Date.parse(String(task.next_run_at));
  const futureTime = nextRunAt > nowMs + 10_000 ? formatClockHHMM(nextRunAt) : null;

  if (status === 'retry_wait' && errorCode === 'role_capacity') {
    const waitingRole = roleConfig ? await attributeCapacityWaitingRole(store, String(task.id), roleConfig) : null;
    const roleName = waitingRole ? (roleConfig?.roles.find(r => r.role_id === waitingRole)?.name || waitingRole) : null;
    return {
      code: 'role_capacity',
      label: roleName ? `等 ${roleName} 角色并发名额` : '等角色并发名额',
    };
  }
  if (status === 'waiting_coordination') {
    return { code: 'upstream_task', label: '等待上游/子任务完成' };
  }
  if (status === 'waiting_event') {
    return { code: 'github_event', label: '等待 GitHub / 外部事件' };
  }
  if (status === 'waiting_pr_head') {
    return { code: 'pr_head', label: '等待 PR 新提交同步' };
  }
  if (status === 'retry_wait') {
    if (task.rate_limit_bucket || /rate_limit|429/i.test(errorCode)) {
      return { code: 'rate_limit', label: futureTime ? `限流退避至 ${futureTime}` : '限流退避等待' };
    }
    if (errorCode === 'manager_deferred') {
      return { code: 'deferred', label: futureTime ? `暂缓至 ${futureTime} 继续` : '等待下一轮协调' };
    }
    return { code: 'retry_wait', label: futureTime ? `自动重试等待至 ${futureTime}` : '等待自动重试' };
  }
  if (futureTime) {
    return { code: 'scheduled_wait', label: `防抖/定时等待至 ${futureTime}` };
  }
  if (runningCount >= slots) {
    return { code: 'project_slots', label: '等项目并发名额' };
  }
  return { code: 'queued', label: '等待调度器拉起' };
}

function blockerFixTarget(repoId: string, status: string, errorCode: string | null): { route: string | null; label: string | null } {
  const code = String(errorCode ?? '');
  const cause = code ? failureCause(code, status) : null;
  if (status === 'waiting_configuration' || cause === 'model' || /model_not_configured|model_key_missing|model_authentication/.test(code)) {
    return { route: `#/projects/${repoId}/model`, label: '去配模型' };
  }
  if (cause === 'role_configuration' || /role_disabled|unknown_role|harness/.test(code)) {
    return { route: `#/projects/${repoId}/roles`, label: '去检查角色配置' };
  }
  if (status === 'waiting_environment' || cause === 'environment' || code === 'disk_full') {
    return { route: `#/projects/${repoId}/machine`, label: '去检查项目电脑' };
  }
  if (status === 'waiting_permission' || cause === 'github_access' || /capability_ceiling|granted_write_lowered|permission/.test(code)) {
    return { route: `#/projects/${repoId}/basic`, label: '去检查权限上限' };
  }
  return { route: null, label: null };
}

function decisionBadgeLabel(card: HumanDecisionCard): string {
  if (card.kind === 'missing_info') return '待补信息';
  if (card.kind === 'confirmation') return '待确认';
  if (card.kind === 'escalation') return '需协助';
  return '待拍板';
}

function prReviewTierFromGate(
  gate: GateChecksSummary | null | undefined,
  fallbackChecks: { total: number; passed: number; failed: number; running: number } | null,
): {
  tier: 'ci_passed' | 'ci_running' | 'ci_failed' | 'ci_unknown';
  rank: number;
} {
  if (gate) {
    if (gate.configured) {
      if (gate.required.failed > 0) return { tier: 'ci_failed', rank: 3 };
      if (gate.required.running > 0 || gate.required.missing > 0) return { tier: 'ci_running', rank: 2 };
      if (gate.required.skipped > 0) return { tier: 'ci_unknown', rank: 1 };
      if (gate.required.total > 0 && gate.required.passed === gate.required.total) return { tier: 'ci_passed', rank: 0 };
      return { tier: 'ci_unknown', rank: 1 };
    }
    if (gate.all_failed > 0) return { tier: 'ci_failed', rank: 3 };
    if (gate.all_running > 0) return { tier: 'ci_running', rank: 2 };
    if (gate.all_passed > 0) return { tier: 'ci_passed', rank: 0 };
    return { tier: 'ci_unknown', rank: 1 };
  }
  if (!fallbackChecks || fallbackChecks.total === 0) return { tier: 'ci_unknown', rank: 1 };
  if (fallbackChecks.failed > 0) return { tier: 'ci_failed', rank: 3 };
  if (fallbackChecks.running > 0) return { tier: 'ci_running', rank: 2 };
  return { tier: 'ci_passed', rank: 0 };
}

function deliveryDetailUrl(repoId: string, objectType: 'issue' | 'pr' | null, objectNumber: number | null): string | null {
  if (!repoId || !objectType || !Number.isSafeInteger(objectNumber) || (objectNumber ?? 0) < 1) return null;
  return `#/projects/${encodeURIComponent(repoId)}/delivery/${objectType}/${objectNumber}`;
}

async function loadDecisionTaskEnrichment(store: Store, taskIds: string[]) {
  const dispositionByTask = new Map<string, any>();
  const acceptanceByTask = new Map<string, any>();
  const boardRefByTask = new Map<string, { object_type: 'issue' | 'pr'; object_number: number }>();
  if (!taskIds.length) return { dispositionByTask, acceptanceByTask, boardRefByTask };

  // Batch in chunks of 500 so unbounded decision task lists never exceed query parameter limits.
  for (let start = 0; start < taskIds.length; start += 500) {
    const batch = taskIds.slice(start, start + 500);
    const marks = batch.map(() => '?').join(',');
    const dispRows = await oldSql(store.pg).all(
      `SELECT task_id, data FROM (
         SELECT task_id, data, row_number() OVER (PARTITION BY task_id ORDER BY id DESC) AS rn
         FROM task_history
         WHERE task_id IN (${marks}) AND type='manager_disposition' AND length(data)<=32768
       ) ranked WHERE rn=1`,
      ...batch,
    );
    for (const row of dispRows) {
      const parsed = parseJsonSafe(row.data);
      if (parsed && typeof parsed === 'object') dispositionByTask.set(String(row.task_id), parsed);
    }
    for (const row of await oldSql(store.pg).all(`SELECT task_id, acceptance FROM task_records WHERE task_id IN (${marks}) AND acceptance IS NOT NULL`, ...batch)) {
      const parsed = parseJsonSafe(row.acceptance);
      if (parsed && typeof parsed === 'object') acceptanceByTask.set(String(row.task_id), parsed);
    }
    for (const row of await oldSql(store.pg).all(`SELECT task_id, object_number FROM board_issue_tasks WHERE task_id IN (${marks})`, ...batch)) {
      boardRefByTask.set(String(row.task_id), { object_type: 'issue', object_number: Number(row.object_number) });
    }
    for (const row of await oldSql(store.pg).all(`SELECT task_id, object_number FROM board_pr_tasks WHERE task_id IN (${marks})`, ...batch)) {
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
    source_type: 'task',
    object_number: t.object_number ? Number(t.object_number) : null,
    title: String(t.summary || `任务 ${taskId.slice(0, 8)}`),
    url: null,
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

async function collectDecisionsAndReviews(
  store: Store,
  accessSql: string,
  accessArgs: (string | number)[],
  repoId: string | null,
) {
  const objClauses = [accessSql, "coalesce(o.github_state,'open')<>'closed'"];
  const objArgs: (string | number)[] = [...accessArgs];
  if (repoId) {
    objClauses.push('o.repository_id=?');
    objArgs.push(repoId);
  }
  const openObjects = await oldSql(store.pg).all(
    `SELECT o.repository_id, o.object_type, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
     FROM board_objects o
     JOIN repositories r ON r.id=o.repository_id
     WHERE ${objClauses.join(' AND ')}
     ORDER BY o.last_seen DESC, o.repository_id, o.object_number DESC`,
    ...objArgs,
  );
  const issueObjects = openObjects.filter(o => o.object_type === 'issue');
  const prObjects = openObjects.filter(o => o.object_type === 'pr');

  const issueMaps = await loadContextMaps(store, issueObjects);
  const prMaps = await loadPrContextMaps(store, prObjects);

  // Load needs_help / needs_replan tasks across the same scope via partial open-task index.
  const taskClauses = [
    repoId ? 't.repository_id=?' : accessSql.replace(/\bo\.repository_id\b/g, 't.repository_id'),
    `t.${NON_TERMINAL_PREDICATE}`,
    `t.status IN ${DECISION_TASK_SQL}`,
  ];
  const taskArgs: (string | number)[] = repoId ? [repoId] : [...accessArgs];
  const decisionTaskRows = await oldSql(store.pg).all(
    `SELECT t.id, t.repository_id, t.kind, t.status, t.summary, t.priority, t.object_number, t.error_code, t.created_at, t.updated_at, r.full_name
     FROM tasks t
     JOIN repositories r ON r.id=t.repository_id
     WHERE ${taskClauses.join(' AND ')}
     ORDER BY t.updated_at ASC, t.id ASC`,
    ...taskArgs,
  );
  const decisionTaskById = new Map(decisionTaskRows.map(r => [String(r.id), r]));
  const { dispositionByTask, acceptanceByTask, boardRefByTask } = await loadDecisionTaskEnrichment(
    store,
    decisionTaskRows.map(r => String(r.id)),
  );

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

  const decisions: Record<string, any>[] = [];
  const consumedTaskIds = new Set<string>();
  const issueSourceRowByDecisionId = new Map<string, Record<string, any>>();
  const prSourceRowByKey = new Map<string, Record<string, any>>();

  // 1. Issue-based decisions
  for (const obj of issueObjects) {
    const key = `${obj.repository_id}:${obj.object_number}`;
    const dev = issueMaps.latestDev.get(key);
    const rev = issueMaps.latestReview.get(key);
    const progress = dev ? (issueMaps.progressByTask.get(String(dev.task_id)) ?? null) : null;
    const derived = deriveIssueWithMaps(obj, issueMaps) as Record<string, any>;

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
    const decisionId = `issue:${obj.repository_id}:${obj.object_number}`;
    issueSourceRowByDecisionId.set(decisionId, derived);
    decisions.push({
      id: decisionId,
      repository_id: String(obj.repository_id),
      full_name: String(obj.full_name || ''),
      source_type: 'issue',
      object_number: Number(obj.object_number),
      title: derived.title || `Issue #${obj.object_number}`,
      url: derived.url,
      detail_url: deliveryDetailUrl(String(obj.repository_id), 'issue', Number(obj.object_number)),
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

  // 2. PR-based decisions & Human Reviews (Sub-group A Bot PRs, Sub-group B Human PRs)
  const botPrReviews: Record<string, any>[] = [];
  const humanPrReviews: Record<string, any>[] = [];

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
      prMaps.lifecycleByPr.get(key) ?? null,
    ) as Record<string, any>;
    if (derived.status === 'merged' || derived.status === 'closed_unmerged') continue;

    const objKey = `${obj.repository_id}:pr:${obj.object_number}`;
    const linkedHelpTask = (dev && decisionTaskById.get(String(dev.task_id)))
      || (rev && decisionTaskById.get(String(rev.task_id)))
      || decisionTaskByObjectKey.get(objKey)
      || null;
    const isDraft = derived.draft === true;

    const hasReviewDecision = !isDraft && derived.status === 'needs_attention' && !!derived.human_decision && !linkedHelpTask;
    if (linkedHelpTask || hasReviewDecision) {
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
      if (card) {
        const waitingSince = String(linkedHelpTask?.updated_at || rev?.updated_at || dev?.updated_at || derived.last_activity || obj.last_seen);
        prSourceRowByKey.set(key, derived);
        decisions.push({
          id: `pr:${obj.repository_id}:${obj.object_number}`,
          repository_id: String(obj.repository_id),
          full_name: String(obj.full_name || ''),
          source_type: 'pr',
          object_number: Number(obj.object_number),
          title: derived.title || `PR #${obj.object_number}`,
          url: derived.url,
          detail_url: deliveryDetailUrl(String(obj.repository_id), 'pr', Number(obj.object_number)),
          task_id: linkedHelpTask ? String(linkedHelpTask.id) : (rev?.task_id ? String(rev.task_id) : dev?.task_id ? String(dev.task_id) : null),
          task_status: linkedHelpTask ? String(linkedHelpTask.status) : (rev?.status ? String(rev.status) : null),
          can_respond_directly: Boolean(linkedHelpTask && ['needs_help', 'needs_replan'].includes(String(linkedHelpTask.status))),
          badge_label: decisionBadgeLabel(card),
          priority: linkedHelpTask?.priority ? String(linkedHelpTask.priority) : 'P2',
          waiting_since: waitingSince,
          updated_at: waitingSince,
          decision: card,
        });
        continue;
      }
    }

    if (isDraft) continue;

    // Human Review Sub-group A: Bot PR delivered (ready_for_human_review, OR Bot PR with failed CI and no active auto-fix/blocker)
    const devBlockedBySystem = !!dev && ['failed', 'paused', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'waiting_publication'].includes(String(dev.status));
    const isBotPrCiFailedNoAutoFix = derived.is_bot_pr === true
      && derived.status === 'needs_attention'
      && !devBlockedBySystem
      && !derived.human_decision
      && checks !== null
      && checks.failed > 0;
    if (derived.is_bot_pr === true && (derived.status === 'ready_for_human_review' || isBotPrCiFailedNoAutoFix)) {
      const { tier, rank } = prReviewTierFromGate(null, checks);
      const waitingSince = String(derived.delivered_at || derived.last_activity || obj.last_seen);
      prSourceRowByKey.set(key, derived);
      botPrReviews.push({
        id: `pr:${obj.repository_id}:${obj.object_number}`,
        repository_id: String(obj.repository_id),
        full_name: String(obj.full_name || ''),
        number: Number(obj.object_number),
        title: derived.title || `PR #${obj.object_number}`,
        url: derived.url,
        detail_url: deliveryDetailUrl(String(obj.repository_id), 'pr', Number(obj.object_number)),
        is_bot_pr: true,
        status: derived.status,
        review_tier: tier,
        tier_rank: rank,
        workflows_touched: Boolean(derived.workflows_touched),
        diff_files_count: derived.diff_files_count ?? null,
        revisions: derived.bot_pr?.revisions ?? 0,
        source_issue_number: derived.bot_pr?.source_issue_number ?? null,
        source_issue_url: derived.bot_pr?.source_issue_url ?? null,
        summary: derived.development?.summary || derived.reason || null,
        reason: derived.reason || null,
        checks,
        task_id: derived.development?.task_id || derived.review?.task_id || null,
        delivered_at: waitingSince,
        waiting_since: waitingSince,
      });
      continue;
    }

    // Human Review Sub-group B: Non-bot (human) PR where AI finished review cleanly
    if (derived.is_bot_pr === false && derived.status === 'reviewed') {
      const waitingSince = String(derived.review?.updated_at || derived.last_activity || obj.last_seen);
      prSourceRowByKey.set(key, derived);
      humanPrReviews.push({
        id: `pr:${obj.repository_id}:${obj.object_number}`,
        repository_id: String(obj.repository_id),
        full_name: String(obj.full_name || ''),
        number: Number(obj.object_number),
        title: derived.title || `PR #${obj.object_number}`,
        url: derived.url,
        detail_url: deliveryDetailUrl(String(obj.repository_id), 'pr', Number(obj.object_number)),
        is_bot_pr: false,
        status: derived.status,
        review_tier: 'human_reviewed',
        tier_rank: 10,
        workflows_touched: Boolean(derived.workflows_touched),
        diff_files_count: derived.diff_files_count ?? null,
        conclusion: derived.review?.conclusion ?? null,
        recommendation: derived.review?.recommendation ?? null,
        findings_count: Number(derived.review?.findings_count ?? 0),
        actionable_findings_count: Number(derived.review?.actionable_findings_count ?? 0),
        reason: derived.reason || null,
        checks,
        task_id: derived.review?.task_id ?? null,
        reviewed_at: waitingSince,
        waiting_since: waitingSince,
      });
    }
  }

  // 3. Standalone tasks in needs_help / needs_replan not already represented via an open Issue/PR above
  for (const t of decisionTaskRows) {
    const taskId = String(t.id);
    if (consumedTaskIds.has(taskId)) continue;
    const entry = standaloneDecision(t, dispositionByTask.get(taskId), acceptanceByTask.get(taskId));
    if (entry) decisions.push(entry);
  }

  // Batch-attach canonical 5-stage DeliveryMainline projections (single backend source of truth shared with Delivery Progress).
  const issueSourceRows = [...issueSourceRowByDecisionId.values()];
  const prSourceRows = [...prSourceRowByKey.values()];
  await Promise.all([
    issueSourceRows.length ? attachMainlineToIssueRows(store, issueSourceRows) : Promise.resolve(),
    prSourceRows.length ? attachMainlineToPrRows(store, prSourceRows) : Promise.resolve(),
  ]);

  for (const d of decisions) {
    if (d.source_type === 'issue') {
      const src = issueSourceRowByDecisionId.get(String(d.id));
      const ml = src?.mainline as DeliveryMainline | undefined;
      if (ml) {
        d.mainline = ml;
        d.detail_url = ml.detail_url;
      }
    } else if (d.source_type === 'pr' && d.object_number) {
      const src = prSourceRowByKey.get(`${d.repository_id}:${d.object_number}`);
      const ml = src?.mainline as DeliveryMainline | undefined;
      if (ml) {
        d.mainline = ml;
        d.detail_url = ml.detail_url;
      }
    }
  }

  // Attach plain-language task origin metadata (#699) to task-backed decisions.
  const decisionOriginTaskIds = [...new Set(decisions.map(d => d.task_id).filter((tid): tid is string => Boolean(tid)))];
  if (decisionOriginTaskIds.length) {
    const decisionOrigins = await taskOriginsForDisplay(store, decisionOriginTaskIds, true);
    for (const d of decisions) {
      if (d.task_id) d.origin = decisionOrigins.get(String(d.task_id)) ?? null;
    }
  }

  // Sort decisions: priority first (P0 > P1 > P2 > P3), then oldest waiting first.
  decisions.sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority] ?? 2;
    const pb = PRIORITY_ORDER[b.priority] ?? 2;
    if (pa !== pb) return pa - pb;
    return String(a.waiting_since || '').localeCompare(String(b.waiting_since || ''));
  });

  // Hydrate pending human-review PR cards directly from canonical DeliveryPrMainline (zero duplicated metrics queries).
  for (const card of [...botPrReviews, ...humanPrReviews]) {
    const src = prSourceRowByKey.get(`${card.repository_id}:${card.number}`);
    const ml = src?.mainline as DeliveryMainline | undefined;
    const prMl = ml?.pull_requests?.[0] ?? null;
    if (ml && prMl) {
      card.mainline = ml;
      card.detail_url = ml.detail_url;
      card.gate = prMl.gate;
      card.merge_queue = prMl.merge_queue;
      card.review_summary = prMl.review;
      card.is_high_risk = prMl.is_high_risk;
      card.high_risk_stale = prMl.high_risk_stale;
      if (prMl.high_risk_sla_hours != null) card.high_risk_sla_hours = prMl.high_risk_sla_hours;
      card.high_risk_reasons = prMl.high_risk_reasons;
      card.mergeable_state = prMl.mergeable_state;
      card.has_conflict = prMl.has_conflict;
      card.age_hours = prMl.age_hours;
      if (card.is_bot_pr) {
        const { tier, rank } = prReviewTierFromGate(prMl.gate, card.checks);
        card.review_tier = tier;
        card.tier_rank = rank;
      }
    } else {
      card.is_high_risk = false;
      card.high_risk_stale = false;
      card.high_risk_reasons = [];
      card.mergeable_state = 'unknown';
      card.has_conflict = false;
      card.age_hours = null;
    }
  }

  // Sort Bot PRs: high-risk stale first, then conflicted, then CI passed (tier 0) -> CI unknown -> CI running -> CI failed;
  // within tier 0/1, workflows_touched first, then oldest waiting first.
  botPrReviews.sort((a, b) => {
    const ha = a.high_risk_stale ? 0 : 1;
    const hb = b.high_risk_stale ? 0 : 1;
    if (ha !== hb) return ha - hb;
    const ca = a.has_conflict ? 0 : 1;
    const cb = b.has_conflict ? 0 : 1;
    if (ca !== cb) return ca - cb;
    if (a.tier_rank !== b.tier_rank) return a.tier_rank - b.tier_rank;
    if (a.tier_rank <= 1 && a.workflows_touched !== b.workflows_touched) return a.workflows_touched ? -1 : 1;
    return String(a.waiting_since || '').localeCompare(String(b.waiting_since || ''));
  });

  // Sort Human PRs: high-risk stale first, then conflicted, then actionable findings first, then oldest waiting first.
  humanPrReviews.sort((a, b) => {
    const ha = a.high_risk_stale ? 0 : 1;
    const hb = b.high_risk_stale ? 0 : 1;
    if (ha !== hb) return ha - hb;
    const ca = a.has_conflict ? 0 : 1;
    const cb = b.has_conflict ? 0 : 1;
    if (ca !== cb) return ca - cb;
    const aa = a.actionable_findings_count > 0 ? 0 : 1;
    const ab = b.actionable_findings_count > 0 ? 0 : 1;
    if (aa !== ab) return aa - ab;
    return String(a.waiting_since || '').localeCompare(String(b.waiting_since || ''));
  });

  return { decisions, botPrReviews, humanPrReviews };
}

async function queryBlockers(
  store: Store,
  whereSql: string,
  whereArgs: (string | number)[],
  limit: number,
  offset: number,
) {
  const total = Number(
    (await oldSql(store.pg).get(`SELECT count(*) AS n FROM tasks t WHERE ${whereSql} AND t.${NON_TERMINAL_PREDICATE} AND t.status IN ${BLOCKER_TASK_SQL}`, ...whereArgs))?.n ?? 0,
  );
  const rows = await oldSql(store.pg).all(
    `SELECT t.id, t.repository_id, t.kind, t.status, t.summary, t.priority, t.object_number, t.error_code, t.created_at, t.updated_at, r.full_name
     FROM tasks t
     JOIN repositories r ON r.id=t.repository_id
     WHERE ${whereSql} AND t.${NON_TERMINAL_PREDICATE} AND t.status IN ${BLOCKER_TASK_SQL}
     ORDER BY t.updated_at ASC, t.id ASC
     LIMIT ? OFFSET ?`,
    ...whereArgs,
    limit,
    offset,
  );
  const origins = rows.length ? await taskOriginsForDisplay(store, rows.map(r => String(r.id)), true) : new Map();
  const items = rows.map(row => {
    const repoId = String(row.repository_id);
    const status = String(row.status);
    const errorCode = row.error_code ? String(row.error_code) : null;
    const cause = explainFailure(errorCode, status);
    const fix = blockerFixTarget(repoId, status, errorCode);
    return {
      id: String(row.id),
      task_id: String(row.id),
      repository_id: repoId,
      full_name: String(row.full_name || ''),
      kind: String(row.kind),
      status,
      priority: row.priority ? String(row.priority) : 'P2',
      summary: String(row.summary || row.id),
      object_number: row.object_number ? Number(row.object_number) : null,
      error_code: errorCode,
      error_cause: cause,
      origin: origins.get(String(row.id)) ?? null,
      fix_route: fix.route,
      fix_label: fix.label,
      waiting_since: String(row.updated_at || row.created_at),
      updated_at: String(row.updated_at || row.created_at),
    };
  });
  return { items, total, has_more: offset + items.length < total };
}

async function buildRecentActivity(
  store: Store,
  repoId: string,
  fullName: string,
  filter: string,
  limit: number,
  offset: number,
  nowMs: number,
) {
  const cutoffIso = new Date(nowMs - 7 * 86400_000).toISOString();
  const validRepoName = /^[\w.-]+\/[\w.-]+$/.test(fullName);
  const githubUrl = (type: 'issue' | 'pr' | null, num: number | null) => {
    if (!validRepoName || !type || !num) return null;
    return `https://github.com/${fullName}/${type === 'pr' ? 'pull' : 'issues'}/${num}`;
  };

  const completedRows = await oldSql(store.pg).all(
    `SELECT t.id, t.kind, t.status, t.summary, t.object_number, t.created_at, t.updated_at
            , bit.role_kind AS issue_role_kind, bit.conclusion AS issue_conclusion, bit.recommendation AS issue_recommendation, bit.human_action AS issue_human_action, bit.pr_number AS issue_pr_number, bit.pr_url AS issue_pr_url, bit.diff_files_count AS issue_diff_files_count, bit.workflows_touched AS issue_workflows_touched
            , bpt.role_kind AS pr_role_kind, bpt.conclusion AS pr_conclusion, bpt.recommendation AS pr_recommendation, bpt.human_action AS pr_human_action, bpt.diff_files_count AS pr_diff_files_count, bpt.workflows_touched AS pr_workflows_touched, bpt.findings_count AS pr_findings_count, bpt.actionable_findings_count AS pr_actionable_findings_count
     FROM tasks t
     LEFT JOIN board_issue_tasks bit ON bit.task_id=t.id
     LEFT JOIN board_pr_tasks bpt ON bpt.task_id=t.id
     WHERE t.repository_id=? AND t.status IN ${DONE_TASK_SQL} AND t.updated_at >= ?
     ORDER BY t.updated_at DESC, t.id DESC
     LIMIT 200`,
    repoId,
    cutoffIso,
  );

  const items: Record<string, any>[] = [];
  for (const row of completedRows) {
    const kind = String(row.kind ?? '');
    const objNum = row.object_number ? Number(row.object_number) : null;
    const prNumber = row.issue_pr_number ? Number(row.issue_pr_number) : (kind === 'development.pr' || row.pr_role_kind === 'development' ? objNum : null);
    const prUrl = row.issue_pr_url ? String(row.issue_pr_url) : githubUrl('pr', prNumber);
    const conclusion = row.issue_conclusion || row.pr_conclusion ? String(row.issue_conclusion || row.pr_conclusion) : null;
    const recommendation = row.issue_recommendation || row.pr_recommendation ? String(row.issue_recommendation || row.pr_recommendation) : null;
    const humanAction = row.issue_human_action || row.pr_human_action ? String(row.issue_human_action || row.pr_human_action) : null;
    const diffFiles = row.issue_diff_files_count ?? row.pr_diff_files_count ?? null;
    const workflowsTouched = Number(row.issue_workflows_touched ?? 0) === 1 || Number(row.pr_workflows_touched ?? 0) === 1;
    const findingsCount = Number(row.pr_findings_count ?? 0);
    const actionableCount = Number(row.pr_actionable_findings_count ?? 0);
    const startMs = Date.parse(String(row.created_at || ''));
    const endMs = Date.parse(String(row.updated_at || row.created_at || ''));
    const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null;

    let category: 'pr' | 'review' | 'fix' | 'human' | 'report' = 'report';
    let headline = clipDecisionText(row.summary || kind, 120);
    let detail = '';
    let objectType: 'issue' | 'pr' | null = null;
    let objectNumber: number | null = objNum;

    if (kind === 'development.pr' || row.pr_role_kind === 'development') {
      category = 'fix';
      objectType = 'pr';
      headline = objNum ? `跟进修复并更新 PR #${objNum}` : clipDecisionText(row.summary || '跟进修复 PR', 120);
      const parts: string[] = [];
      if (diffFiles !== null) parts.push(`改 ${diffFiles} 文件`);
      if (workflowsTouched) parts.push('含 CI 改动');
      if (row.summary && objNum) parts.push(clipDecisionText(row.summary, 100));
      detail = parts.join(' · ');
    } else if (row.status === 'pr_opened' || prNumber || kind === 'development.issue' || row.issue_role_kind === 'development') {
      category = 'pr';
      objectType = objNum ? 'issue' : (prNumber ? 'pr' : null);
      headline = prNumber
        ? (objNum && objectType === 'issue' ? `开出 PR #${prNumber}（解决 Issue #${objNum}）` : `开出 PR #${prNumber}`)
        : clipDecisionText(row.summary || '完成开发交付', 120);
      const parts: string[] = [];
      if (diffFiles !== null) parts.push(`改 ${diffFiles} 文件`);
      if (workflowsTouched) parts.push('含 CI 改动');
      if (row.summary) parts.push(clipDecisionText(row.summary, 100));
      detail = parts.join(' · ');
    } else if (
      conclusion === 'human_decision_required'
      || conclusion === 'needs_information'
      || Boolean(humanAction)
    ) {
      category = 'human';
      const isPrReview = kind === 'review.pr' || row.pr_role_kind === 'review';
      objectType = objNum ? (isPrReview ? 'pr' : 'issue') : null;
      const refLabel = objNum ? `${isPrReview ? 'PR' : 'Issue'} #${objNum}` : '对象';
      headline = conclusion === 'needs_information'
        ? `评估 ${refLabel} 后请求补充信息`
        : `评估 ${refLabel} 后请求人工拍板`;
      detail = clipDecisionText(humanAction || recommendation || row.summary, 160);
    } else if (kind === 'review.issue' || kind === 'review.pr' || row.issue_role_kind === 'review' || row.pr_role_kind === 'review') {
      category = 'review';
      const isPrReview = kind === 'review.pr' || row.pr_role_kind === 'review';
      objectType = objNum ? (isPrReview ? 'pr' : 'issue') : null;
      headline = objNum ? `检视 ${isPrReview ? 'PR' : 'Issue'} #${objNum}` : clipDecisionText(row.summary || '发表检视', 120);
      const parts: string[] = [];
      if (isPrReview && findingsCount > 0) {
        parts.push(actionableCount > 0 ? `${actionableCount} 项待处理（共 ${findingsCount} 条意见）` : `${findingsCount} 条非阻塞建议`);
      } else if (conclusion === 'ready_for_development') {
        parts.push('结论：可开发');
      } else if (conclusion === 'no_code_change') {
        parts.push('结论：无需改代码');
      }
      if (recommendation) parts.push(clipDecisionText(recommendation, 120));
      detail = parts.join(' · ');
    } else if (kind === 'actions.failures') {
      category = 'fix';
      headline = clipDecisionText(row.summary || '完成 Actions 失败排查', 120);
      detail = 'CI 失败分析与排查';
    } else {
      category = 'report';
      headline = clipDecisionText(row.summary || kind, 120);
      detail = kind === 'release.notes' ? '发版说明生成' : kind === 'release.observe' ? '发版观测' : '任务已完成';
    }

    items.push({
      id: `task:${row.id}`,
      category,
      source: 'task',
      task_id: String(row.id),
      event_id: null,
      headline,
      detail: detail || null,
      object_type: objectType,
      object_number: objectNumber,
      object_url: githubUrl(objectType, objectNumber),
      detail_url: deliveryDetailUrl(repoId, objectType, objectNumber),
      pr_number: prNumber,
      pr_url: prUrl,
      diff_files_count: diffFiles !== null ? Number(diffFiles) : null,
      workflows_touched: workflowsTouched,
      duration_ms: durationMs,
      occurred_at: String(row.updated_at || row.created_at),
    });
  }

  {
    const skippedRows = await oldSql(store.pg).all(
      `SELECT id, type, source, object_type, object_number, state, decision, reason, summary, created_at, decided_at
       FROM dispatch_events
       WHERE repository_id=? AND decision='ignore' AND created_at >= ?
       ORDER BY created_at DESC, seq DESC
       LIMIT 100`,
      repoId,
      cutoffIso,
    );
    for (const ev of skippedRows) {
      const reason = clipDecisionText(ev.reason, 220);
      if (!reason) continue;
      const oType = ev.object_type === 'pr' ? 'pr' : ev.object_type === 'issue' ? 'issue' : null;
      const oNum = ev.object_number ? Number(ev.object_number) : null;
      const targetText = oType && oNum ? `${oType === 'pr' ? 'PR' : 'Issue'} #${oNum}` : clipDecisionText(ev.summary || ev.type, 80);
      items.push({
        id: `dispatch:${ev.id}`,
        category: 'skipped',
        source: 'dispatch',
        task_id: null,
        event_id: String(ev.id),
        headline: `跳过 ${targetText}`,
        detail: reason,
        object_type: oType,
        object_number: oNum,
        object_url: githubUrl(oType, oNum),
        detail_url: deliveryDetailUrl(repoId, oType, oNum),
        pr_number: null,
        pr_url: null,
        diff_files_count: null,
        workflows_touched: false,
        duration_ms: null,
        occurred_at: String(ev.decided_at || ev.created_at),
      });
    }
  }

  items.sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)) || String(b.id).localeCompare(String(a.id)));

  const counts = { all: items.length, pr: 0, review: 0, fix: 0, human: 0, skipped: 0 };
  for (const item of items) {
    if (item.category in counts) (counts as any)[item.category]++;
  }
  const filtered = filter === 'all' ? items : items.filter(item => item.category === filter);
  const page = filtered.slice(offset, offset + limit);
  return {
    filter,
    items: page,
    counts,
    total: filtered.length,
    has_more: offset + page.length < filtered.length,
    limit,
    offset,
  };
}

async function computeRepoStatusData(store: Store, repoId: string) {
  const statusRows = await oldSql(store.pg).all(
    `SELECT status, count(*) AS n, max(updated_at) AS latest
     FROM tasks
     WHERE repository_id=? AND status IN ${OPEN_SQL}
     GROUP BY status`,
    repoId,
  );
  let running = 0;
  let queued = 0;
  let blockers = 0;
  let decisionTasks = 0;
  const activeStatusesSet = new Set<string>(ACTIVE_STATUSES);
  const queuedSet = new Set<string>(QUEUED_WAITING);
  const blockerSet = new Set(['failed', ...WORK_BLOCKED]);
  const sigParts: string[] = [];

  for (const row of statusRows) {
    const st = String(row.status);
    const n = Number(row.n ?? 0);
    if (activeStatusesSet.has(st)) running += n;
    else if (queuedSet.has(st)) queued += n;
    else if (blockerSet.has(st)) blockers += n;
    else if (st === 'needs_help' || st === 'needs_replan') decisionTasks += n;
    sigParts.push(`${st}:${n}:${row.latest ?? ''}`);
  }
  sigParts.sort();

  const latestDone = (await oldSql(store.pg).get(
    `SELECT max(updated_at) AS latest FROM tasks WHERE repository_id=? AND status IN ${DONE_TASK_SQL}`,
    repoId,
  ))?.latest ?? '';
  const latestObj = ((await oldSql(store.pg).get('SELECT max(last_seen) AS latest FROM board_objects WHERE repository_id=?', repoId))?.latest ?? '');
  const latestIgnore = ((await oldSql(store.pg).get("SELECT max(created_at) AS latest FROM dispatch_events WHERE repository_id=? AND decision='ignore'", repoId))?.latest ?? '');
  const latestCheck = ((await oldSql(store.pg).get('SELECT max(updated_at) AS latest FROM commit_checks WHERE repository_id=?', repoId))?.latest ?? '');
  const latestQueue = ((await oldSql(store.pg).get('SELECT max(updated_at) AS latest FROM pr_merge_queue_states WHERE repository_id=?', repoId))?.latest ?? '');
  const latestReq = ((await oldSql(store.pg).get('SELECT max(updated_at) AS latest FROM repository_required_checks WHERE repository_id=?', repoId))?.latest ?? '');
  const latestMetrics = ((await oldSql(store.pg).get('SELECT max(updated_at) AS latest FROM pr_lifecycle_metrics WHERE repository_id=?', repoId))?.latest ?? '');
  const latestApproval = ((await oldSql(store.pg).get('SELECT max(evaluated_at) AS latest FROM approval_gate_evaluations WHERE repository_id=?', repoId))?.latest ?? '');
  const runningIds = running > 0
    ? (await oldSql(store.pg).all(`SELECT id FROM tasks WHERE repository_id=? AND ${NON_TERMINAL_PREDICATE} AND status IN ${ACTIVE_SQL} ORDER BY id ASC LIMIT 50`, repoId)).map(r => String(r.id))
    : [];
  const slots = await repositoryConcurrency(store, repoId);
  const deliveryGuardrails = await getRepositoryDeliveryGuardrails(store, repoId);
  const guardSig = `dg:${deliveryGuardrails.main_ci.status}:${deliveryGuardrails.main_ci.breached ? 1 : 0}:${deliveryGuardrails.main_ci.broken_since ?? ''}:${deliveryGuardrails.high_risk_stale.count}:${deliveryGuardrails.open_conflicts.conflicted_count}/${deliveryGuardrails.open_conflicts.open_non_draft_count}`;

  return {
    running,
    queued,
    slots,
    blockers,
    decision_tasks: decisionTasks,
    running_ids: runningIds,
    delivery_guardrails: deliveryGuardrails,
    sig_parts: [
      ...sigParts,
      `done:${latestDone}`,
      `obj:${latestObj}`,
      `ign:${latestIgnore}`,
      `chk:${latestCheck}`,
      `mq:${latestQueue}`,
      `req:${latestReq}`,
      `lm:${latestMetrics}`,
      `ag:${latestApproval}`,
      `slots:${slots}`,
      guardSig,
    ],
  };
}

const workGroups = ['all', 'running', 'queued', 'blocked'] as const;
type WorkGroup = typeof workGroups[number];
type WorkPage = { group: WorkGroup; limit: number; offset: number; query: string };

// Use the same literal search for counts and all three slices, before pagination.
function workSearch(query = '') {
  if (!query) return { clause: '', args: [] };
  return {
    clause: ' AND (strpos(lower(t.summary), lower(?)) > 0 OR strpos(lower(t.id), lower(?)) > 0 OR t.object_number::text = ?)',
    args: [query, query, query.replace(/^#/, '')],
  };
}

// Personal decisions currently cover tasks initiated by this principal. Visibility alone
// does not assign a decision, and an origin never grants permission to respond.
async function projectAiSummary(store: Store, user: Actor, repoId: string, includeCards: boolean): Promise<Json> {
  return store.pg.transaction(async () => {
    const canWrite = canWriteTasksFor(user, repoId);
    const counts = await workCounts(store, repoId);
    const total = counts.running + counts.queued + counts.blocked;
    if (!canWrite) return { personal: 0, total, decisions: [] };
    const sql = store.pg.sql;
    const mineFilter = sql`FROM tasks t
      LEFT JOIN task_origins o ON o.task_id=t.id AND o.project_id=t.repository_id
      LEFT JOIN task_authorizations a ON a.task_id=t.id AND a.project_id=t.repository_id
      WHERE t.repository_id=${repoId} AND t.status IN ('needs_help','needs_replan')
        AND coalesce(o.principal_id, a.principal_id)=${user.id}`;
    if (!includeCards) {
      const [row] = await sql`SELECT count(*)::int AS personal ${mineFilter}`;
      return { personal: Number(row?.personal), total, decisions: [] };
    }
    const mine = oldRows(await sql`
      SELECT t.id, t.repository_id, t.kind, t.status, t.summary, t.priority, t.object_number, t.created_at, t.updated_at,
        (SELECT full_name FROM repositories WHERE id=t.repository_id) AS full_name
      ${mineFilter} ORDER BY t.updated_at, t.id`);
    if (!mine.length) return { personal: 0, total, decisions: [] };
    const { dispositionByTask, acceptanceByTask, boardRefByTask } = await loadDecisionTaskEnrichment(store, mine.map(t => String(t.id)));
    const decisions = (await Promise.all(mine.map(async t => {
      const entry = standaloneDecision(t, dispositionByTask.get(String(t.id)), acceptanceByTask.get(String(t.id))) as Record<string, any> | null;
      if (!entry) return null;
      const mapped = boardRefByTask.get(String(t.id));
      const oType: 'issue' | 'pr' | null = mapped?.object_type
        ?? (t.object_number ? (String(t.kind || '').endsWith('.pr') ? 'pr' : 'issue') : null);
      const oNum = mapped?.object_number ?? (t.object_number ? Number(t.object_number) : null);
      if (oType && oNum) {
        const ml = await loadDeliveryMainlineForObject(store, repoId, oType, oNum).catch(() => null);
        if (ml) {
          entry.mainline = ml;
          entry.detail_url = ml.detail_url;
        } else {
          entry.detail_url = deliveryDetailUrl(repoId, oType, oNum);
        }
      }
      return entry;
    }))).filter(Boolean);
    return { personal: decisions.length, total, decisions };
  }, { isolation: 'repeatable read', readOnly: true });
}

async function workCounts(store: Store, id: string, filter = workSearch()) {
  const row = await oldSql(store.pg).get(`SELECT
    count(*) FILTER (WHERE status IN ${ACTIVE_SQL}) AS running,
    count(*) FILTER (WHERE status IN ${QUEUED_WAITING_SQL}) AS queued,
    count(*) FILTER (WHERE status IN ${statusList(WORK_BLOCKED)}) AS blocked
    FROM tasks t WHERE repository_id=? AND status IN ${WORK_SQL}${filter.clause}`, id, ...filter.args);
  return { running: Number(row?.running), queued: Number(row?.queued), blocked: Number(row?.blocked) };
}

export interface RepoWorkbenchQuery {
  work?: WorkPage;
  repoId: string;
  canWriteTasks: boolean;
  activityFilter: string;
  activityLimit: number;
  activityOffset: number;
  nowMs: number;
}

export interface RepoWorkbenchStatusQuery {
  repoId: string;
}

export interface GlobalWorkbenchQuery {
  accessSql: string;
  accessArgs: (string | number)[];
  repoId: string | null;
  section: string;
  limit: number;
  offset: number;
  includeStartRequests: boolean;
  writableRepoIds: string[] | null; // null => super_admin (all writable)
}

/** A read-only PostgreSQL snapshot for `GET /api/repositories/:id/workbench`. */
export async function queryRepoWorkbench(store: Store, input: RepoWorkbenchQuery): Promise<Json> {
  return store.pg.transaction(async () => {
    const repo = (await oldSql(store.pg).get('SELECT r.id, r.full_name, coalesce(p.enabled, 1) AS enabled FROM repositories r LEFT JOIN policies p ON p.repository_id=r.id WHERE r.id=?', input.repoId));
    if (!repo) return fail(404, 'repository_not_found');
    const fullName = String(repo.full_name || '');
    const validRepoName = /^[\w.-]+\/[\w.-]+$/.test(fullName);
    const roleConfig = await liveRoleConfiguration(store, input.repoId);
    const roleDefs = new Map(roleConfig.roles.map(r => [r.role_id, r]));
    const slots = await repositoryConcurrency(store, input.repoId);

    const work = input.work;
    const filter = workSearch(work?.query);
    const counts = work ? await workCounts(store, input.repoId, filter) : null;
    // Concatenate the three ordered queues, reading only the slice intersecting this page.
    let skip = work?.offset ?? 0, remaining = work?.limit ?? 0;
    function slice(group: Exclude<WorkGroup, 'all'>, defaultSize: number) {
      if (!work || !counts) return { offset: 0, limit: defaultSize };
      if (work.group !== 'all' && work.group !== group) return { offset: 0, limit: 0 };
      const offset = Math.min(counts[group], skip);
      const limit = Math.min(counts[group] - offset, remaining);
      skip -= offset;
      remaining -= limit;
      return { offset, limit };
    }
    const activePage = slice('running', 50), queuePage = slice('queued', 30), blockedPage = slice('blocked', 50);

    // Running tasks (index-backed via partial board_tasks_open_repo_status)
    const runningRows = await oldSql(store.pg).all(
      `SELECT id, repository_id, kind, status, phase, summary, priority, object_number, error_code, created_at, updated_at
       FROM tasks t
       WHERE repository_id=? AND ${NON_TERMINAL_PREDICATE} AND status IN ${ACTIVE_SQL}${filter.clause}
       ORDER BY created_at ASC, id ASC
       LIMIT ? OFFSET ?`,
      input.repoId, ...filter.args, activePage.limit, activePage.offset,
    );
    const runningIds = runningRows.map(r => String(r.id));
    const runsByTask = new Map<string, Row[]>();
    const modelTurnsByTask = new Map<string, number>();
    if (runningIds.length) {
      const marks = runningIds.map(() => '?').join(',');
      {
        for (const r of await oldSql(store.pg).all(
          `SELECT id, task_id, role, harness, status, started_at, ended_at
           FROM task_runs WHERE task_id IN (${marks}) AND role IS NOT NULL ORDER BY seq ASC`,
          ...runningIds,
        )) {
          const list = runsByTask.get(String(r.task_id)) ?? [];
          list.push(r);
          runsByTask.set(String(r.task_id), list);
        }
      }
      {
        for (const r of await oldSql(store.pg).all(
          `SELECT task_id, count(*) AS turns FROM model_requests WHERE task_id IN (${marks}) GROUP BY task_id`,
          ...runningIds,
        )) {
          modelTurnsByTask.set(String(r.task_id), Number(r.turns ?? 0));
        }
      }
    }

    const running = runningRows.map(t => {
      const id = String(t.id);
      const runs = runsByTask.get(id) ?? [];
      const activeRuns = runs.filter(r => r.status === 'running');
      const activeWorker = activeRuns.find(r => String(r.role) !== roleConfig.controller.role) ?? activeRuns.at(-1) ?? runs.at(-1) ?? null;
      const activeRole = activeWorker?.role ? String(activeWorker.role) : null;
      const roleDef = activeRole ? roleDefs.get(activeRole) : null;
      const harnessId = activeWorker?.harness ? String(activeWorker.harness) : (roleDef?.harness_ref?.id ?? null);
      const completedRoles = [...new Set(runs.filter(r => r.status === 'succeeded' && r.role).map(r => String(r.role)))];
      const objNum = t.object_number ? Number(t.object_number) : null;
      const isPr = String(t.kind).endsWith('.pr');
      const objectType = objNum ? (isPr ? 'pr' : 'issue') : null;
      const objectUrl = validRepoName && objNum ? `https://github.com/${fullName}/${isPr ? 'pull' : 'issues'}/${objNum}` : null;
      return {
        task_id: id,
        repository_id: input.repoId,
        kind: String(t.kind),
        status: String(t.status),
        phase: t.phase ? String(t.phase) : null,
        priority: t.priority ? String(t.priority) : 'P2',
        summary: String(t.summary || id),
        object_type: objectType,
        object_number: objNum,
        object_url: objectUrl,
        detail_url: deliveryDetailUrl(input.repoId, objectType, objNum),
        active_role: activeRole,
        active_role_name: roleDef?.name || activeRole || 'AI',
        active_harness: harnessId,
        active_harness_label: harnessId ? (HARNESS_LABELS[harnessId] || harnessId) : null,
        completed_roles: completedRoles,
        model_turns: modelTurnsByTask.get(id) ?? 0,
        started_at: String(activeWorker?.started_at || t.created_at),
        created_at: String(t.created_at),
      };
    });

    // Queued & waiting tasks
    const queuedTotal = counts?.queued ?? Number(
      (await oldSql(store.pg).get(`SELECT count(*) AS n FROM tasks WHERE repository_id=? AND ${NON_TERMINAL_PREDICATE} AND status IN ${QUEUED_WAITING_SQL}`, input.repoId))?.n ?? 0,
    );
    const queuedRows = await oldSql(store.pg).all(
      `SELECT id, kind, status, phase, summary, priority, queue_seq, object_number, error_code, rate_limit_bucket, next_run_at, created_at, updated_at
       FROM tasks t
       WHERE repository_id=? AND ${NON_TERMINAL_PREDICATE} AND status IN ${QUEUED_WAITING_SQL}${filter.clause}
       ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC, queue_seq ASC, created_at ASC, id ASC
       LIMIT ? OFFSET ?`,
      input.repoId, ...filter.args, queuePage.limit, queuePage.offset,
    );
    // Queue capacity is project-wide even when a search omits an active task.
    const occupied = work?.query && queuedRows.length ? (await workCounts(store, input.repoId)).running : counts?.running ?? running.length;
    const queued = await Promise.all(queuedRows.map(async (t, index) => {
      const wait = await classifyWaitReason(store, t, occupied, slots, input.nowMs, roleConfig);
      const objNum = t.object_number ? Number(t.object_number) : null;
      const isPr = String(t.kind).endsWith('.pr');
      return {
        position: queuePage.offset + index + 1,
        task_id: String(t.id),
        kind: String(t.kind),
        status: String(t.status),
        priority: t.priority ? String(t.priority) : 'P2',
        summary: String(t.summary || t.id),
        object_type: objNum ? (isPr ? 'pr' : 'issue') : null,
        object_number: objNum,
        detail_url: deliveryDetailUrl(input.repoId, objNum ? (isPr ? 'pr' : 'issue') : null, objNum),
        wait_reason_code: wait.code,
        wait_reason: wait.label,
        queued_at: String(t.created_at),
      };
    }));

    if (work && counts) {
      const blockers = blockedPage.limit
        ? (await queryBlockers(store, "t.repository_id=? AND t.status <> 'failed'" + filter.clause, [input.repoId, ...filter.args], blockedPage.limit, blockedPage.offset)).items
        : [];
      const waiting = [...queued, ...blockers];
      if (waiting.length) {
        const rows = await store.pg.sql`SELECT t.id, t.kind, t.status, t.phase, t.input, o.executor_role, coalesce(
          (SELECT role FROM task_runs WHERE task_id=t.id AND role IS NOT NULL ORDER BY seq DESC LIMIT 1),
          o.executor_role) AS role FROM tasks t LEFT JOIN task_origins o ON o.task_id=t.id
          WHERE t.repository_id=${input.repoId} AND t.id=ANY(${waiting.map(t => t.task_id)}::text[])`;
        const byId = new Map(oldRows(rows).map(row => [row.id, row]));
        for (const item of waiting) {
          const row = byId.get(item.task_id);
          if (!row) continue;
          const next = row.status === 'queued' && roleConfig.enabled ? attributeControllerQueuedRole(row, roleConfig, row) : null;
          const last = row.role ? String(row.role) : null;
          Object.assign(item, {
            queued_role: next, queued_role_name: next ? roleDefs.get(next)?.name || next : null,
            last_role: last, last_role_name: last ? roleDefs.get(last)?.name || last : null,
          });
        }
      }
      return { running, queued, blockers, counts };
    }

    const { decisions, botPrReviews, humanPrReviews } = await collectDecisionsAndReviews(
      store, 'o.repository_id=?', [input.repoId], input.repoId,
    );
    const recentActivity = await buildRecentActivity(
      store,
      input.repoId,
      fullName,
      input.activityFilter,
      input.activityLimit,
      input.activityOffset,
      input.nowMs,
    );

    const blockersData = await queryBlockers(store, 't.repository_id=?', [input.repoId], 50, 0);
    const statusData = await computeRepoStatusData(store, input.repoId);

    return {
      repository: {
        id: input.repoId,
        full_name: fullName,
        enabled: Number(repo.enabled) === 1,
      },
      can_write_tasks: input.canWriteTasks,
      status_sig_parts: statusData.sig_parts,
      sampled_at: new Date(input.nowMs).toISOString(),
      counts: {
        decisions: decisions.length,
        human_reviews: botPrReviews.length + humanPrReviews.length,
        bot_prs_ready: botPrReviews.length,
        human_prs_reviewed: humanPrReviews.length,
        running: running.length,
        queued: queuedTotal,
        slots,
        blockers: blockersData.total,
      },
      decisions,
      human_reviews: {
        bot_prs: botPrReviews,
        human_prs: humanPrReviews,
      },
      running,
      queued,
      queued_total: queuedTotal,
      recent_activity: recentActivity,
      blockers: blockersData.items,
      blockers_total: blockersData.total,
      delivery_guardrails: statusData.delivery_guardrails,
    };
  }, { isolation: 'repeatable read', readOnly: true });
}

/** A read-only PostgreSQL snapshot for `GET /api/repositories/:id/workbench/status`. */
export async function queryRepoWorkbenchStatus(store: Store, input: RepoWorkbenchStatusQuery): Promise<Json> {
  return store.pg.transaction(async () => {
    const exists = (await oldSql(store.pg).get('SELECT 1 FROM repositories WHERE id=?', input.repoId));
    if (!exists) return fail(404, 'repository_not_found');
    const data = await computeRepoStatusData(store, input.repoId);
    return {
      repository_id: input.repoId,
      running: data.running,
      queued: data.queued,
      slots: data.slots,
      blockers: data.blockers,
      running_ids: data.running_ids,
      delivery_guardrails: data.delivery_guardrails,
      sig_parts: data.sig_parts,
      sampled_at: new Date().toISOString(),
    };
  }, { isolation: 'repeatable read', readOnly: true });
}

/** A read-only PostgreSQL snapshot for global `GET /api/workbench`. */
export async function queryGlobalWorkbench(store: Store, input: GlobalWorkbenchQuery): Promise<Json> {
  return store.pg.transaction(async () => {
    const writableSet = input.writableRepoIds ? new Set(input.writableRepoIds) : null;
    const { decisions, botPrReviews, humanPrReviews } = await collectDecisionsAndReviews(
      store,
      input.accessSql,
      input.accessArgs,
      input.repoId,
    );
    const decoratedDecisions: Json[] = decisions.map((d): Json => ({
      ...d,
      can_write_tasks: writableSet === null || writableSet.has(String(d.repository_id)),
    }));
    const humanReviews = [...botPrReviews, ...humanPrReviews];

    const blockerWhere = input.repoId
      ? 't.repository_id=?'
      : input.accessSql.replace(/\bo\.repository_id\b/g, 't.repository_id');
    const blockerArgs = input.repoId ? [input.repoId] : [...input.accessArgs];
    const blockersData = await queryBlockers(store, blockerWhere, blockerArgs, input.limit, input.offset);

    // Aggregate per-repository counts for the project filter bar on global #/inbox.
    const repoMap = new Map<string, { id: string; full_name: string; decisions: number; human_reviews: number; blockers: number; total: number }>();
    const touchRepo = (id: string, fullName: string) => {
      let entry = repoMap.get(id);
      if (!entry) {
        entry = { id, full_name: fullName || id, decisions: 0, human_reviews: 0, blockers: 0, total: 0 };
        repoMap.set(id, entry);
      }
      return entry;
    };
    for (const d of decoratedDecisions) {
      const r = touchRepo(String(d.repository_id), String(d.full_name));
      r.decisions++;
      r.total++;
    }
    for (const pr of humanReviews) {
      const r = touchRepo(String(pr.repository_id), String(pr.full_name));
      r.human_reviews++;
      r.total++;
    }
    const blockerCountsByRepo = await oldSql(store.pg).all(
      `SELECT t.repository_id, r.full_name, count(*) AS n
       FROM tasks t
       JOIN repositories r ON r.id=t.repository_id
       WHERE ${blockerWhere} AND t.${NON_TERMINAL_PREDICATE} AND t.status IN ${BLOCKER_TASK_SQL}
       GROUP BY t.repository_id, r.full_name`,
      ...blockerArgs,
    );
    for (const row of blockerCountsByRepo) {
      const r = touchRepo(String(row.repository_id), String(row.full_name));
      const n = Number(row.n ?? 0);
      r.blockers += n;
      r.total += n;
    }

    const startRequests = input.includeStartRequests && !input.repoId
      ? Number((await oldSql(store.pg).get("SELECT count(*) AS n FROM onboarding_requests WHERE state='pending'"))?.n ?? 0)
      : 0;

    const repositories = [...repoMap.values()].sort((a, b) => b.total - a.total || a.full_name.localeCompare(b.full_name));

    return {
      counts: {
        total: decoratedDecisions.length + humanReviews.length + blockersData.total + startRequests,
        decisions: decoratedDecisions.length,
        human_reviews: humanReviews.length,
        blockers: blockersData.total,
        start_requests: startRequests,
      },
      repositories,
      decisions: input.section === 'all' || input.section === 'decisions' ? decoratedDecisions : [],
      human_reviews: input.section === 'all' || input.section === 'human_reviews' ? humanReviews : [],
      blockers: input.section === 'all' || input.section === 'blockers' ? blockersData.items : [],
      blockers_total: blockersData.total,
      blockers_has_more: blockersData.has_more,
      limit: input.limit,
      offset: input.offset,
      sampled_at: new Date().toISOString(),
    };
  }, { isolation: 'repeatable read', readOnly: true });
}

function finalizeRepoWorkbench(raw: any): Json {
  const sigParts: string[] = Array.isArray(raw.status_sig_parts) ? [...raw.status_sig_parts] : [];
  const running = (Array.isArray(raw.running) ? raw.running : []).map((item: any) => {
    const op = currentOperation(String(item.task_id));
    if (op?.id) sigParts.push(`op:${item.task_id}:${op.id}`);
    const live = describeLiveOperation(op, item);
    const steps = buildTaskProgressSteps(item, live.kind);
    return {
      ...item,
      live_operation: live.text,
      live_operation_kind: live.kind,
      steps,
    };
  });
  const revision = createHash('sha256').update(sigParts.join('|')).digest('hex').slice(0, 16);
  const { status_sig_parts: _discard, ...rest } = raw;
  return {
    ...rest,
    revision,
    running,
  };
}

function finalizeRepoStatus(raw: any): Json {
  const sigParts: string[] = Array.isArray(raw.sig_parts) ? [...raw.sig_parts] : [];
  for (const id of Array.isArray(raw.running_ids) ? raw.running_ids : []) {
    const op = currentOperation(String(id));
    if (op?.id) sigParts.push(`op:${id}:${op.id}`);
  }
  const revision = createHash('sha256').update(sigParts.join('|')).digest('hex').slice(0, 16);
  return {
    repository_id: raw.repository_id,
    revision,
    running: raw.running,
    queued: raw.queued,
    slots: raw.slots,
    blockers: raw.blockers,
    delivery_guardrails: raw.delivery_guardrails ?? null,
    sampled_at: raw.sampled_at,
  };
}

function canWriteTasksFor(user: Actor, repoId: string): boolean {
  try {
    if (user.context) authorize(user.context, 'tasks.write', { project_id: repoId });
    return true;
  } catch {
    return false;
  }
}

export async function workbenchApi(store: Store, user: Actor, method: string, url: URL): Promise<Json | undefined> {
  if (method !== 'GET') return undefined;
  const path = url.pathname;

  const statusMatch = /^\/api\/repositories\/([^/]+)\/workbench\/status$/.exec(path);
  if (statusMatch) {
    const repoId = statusMatch[1]!;
    repository(store, user, repoId);
    const input: RepoWorkbenchStatusQuery = { repoId };
    const raw = await queryRepoWorkbenchStatus(store, input);
    return finalizeRepoStatus(raw);
  }

  const repoMatch = /^\/api\/repositories\/([^/]+)\/workbench$/.exec(path);
  if (repoMatch) {
    const repoId = repoMatch[1]!;
    repository(store, user, repoId);
    const view = url.searchParams.get('work');
    if (view === 'counts' || view === 'decisions') return projectAiSummary(store, user, repoId, view === 'decisions');
    const group = workGroups.find(g => g === view);
    if (view !== null && !group) return fail(400, 'invalid_work_group');
    const offset = Number(url.searchParams.get('offset') || 0);
    if (group && (!Number.isSafeInteger(offset) || offset < 0)) return fail(400, 'invalid_pagination');
    const activityFilter = url.searchParams.get('activity_filter')?.trim() || 'all';
    if (!ACTIVITY_FILTERS.has(activityFilter)) fail(400, 'invalid_activity_filter');
    const activityLimit = Number(url.searchParams.get('activity_limit') || 20);
    const activityOffset = Number(url.searchParams.get('activity_offset') || 0);
    if (!Number.isSafeInteger(activityLimit) || activityLimit < 1 || activityLimit > 50 || !Number.isSafeInteger(activityOffset) || activityOffset < 0 || activityOffset > 100000) {
      fail(400, 'invalid_pagination');
    }
    const input: RepoWorkbenchQuery = {
      repoId,
      ...(group ? { work: { group, limit: 20, offset, query: url.searchParams.get('q')?.trim().slice(0, 200) ?? '' } } : {}),
      canWriteTasks: canWriteTasksFor(user, repoId),
      activityFilter,
      activityLimit,
      activityOffset,
      nowMs: Date.now(),
    };
    const raw = await queryRepoWorkbench(store, input);
    await attachTaskStops(store, user, raw.blockers as Record<string, any>[]);
    const result = finalizeRepoWorkbench(raw);
    if (!group) {
      const board = await boardStatus(store, repoId);
      result.public_board_url = board.state === 'published' && board.url ? board.url : null;
    }
    return result;
  }

  if (path === '/api/workbench') {
    const repoId = url.searchParams.get('repository_id')?.trim() || null;
    if (repoId) repository(store, user, repoId);
    const section = url.searchParams.get('section')?.trim() || 'all';
    if (!GLOBAL_SECTIONS.has(section)) fail(400, 'invalid_workbench_section');
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
      fail(400, 'invalid_pagination');
    }
    const access = scope(user, 'o.repository_id');
    const writableRepoIds = user.role === 'super_admin' && !user.context?.tenant_id
      ? null
      : (user.repositories ?? []).filter(id => canWriteTasksFor(user, id));
    const input: GlobalWorkbenchQuery = {
      accessSql: access.sql,
      accessArgs: access.args,
      repoId,
      section,
      limit,
      offset,
      includeStartRequests: user.role === 'super_admin' && !user.context?.tenant_id,
      writableRepoIds,
    };
    const result = await queryGlobalWorkbench(store, input);
    await attachTaskStops(store, user, result.blockers as Record<string, any>[]);
    return result;
  }

  return undefined;
}
