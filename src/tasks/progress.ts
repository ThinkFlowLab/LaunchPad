import type { Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { maskCommandCredentials } from '../harness/service-progress.js';
import { isVerificationCommand } from './verification-commands.js';

/**
 * Read-only progress for a task (#49 S1): the console reads what already exists (milestones, tool records, commands,
 * role runs and task timing) and renders a short engineer-readable summary. This module never writes, never returns a
 * model message or raw tool output, and never reads model logs: only whitelisted, already-public structured facts leave
 * the control plane. Every text field is redacted with the deployment's configured redactor.
 */

export const progressStages = [
  { key: 'understand', label: '理解与方案' },
  { key: 'code', label: '代码修改' },
  { key: 'verify', label: '本地验证' },
  { key: 'qa', label: '独立 QA' },
  { key: 'publish', label: '发布' },
] as const;
type StageKey = typeof progressStages[number]['key'];
type StageState = 'pending' | 'active' | 'done' | 'skipped';

const terminalStatuses = new Set(['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed']);
const waitingStatuses = new Set(['queued', 'retry_wait', 'paused', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'waiting_coordination', 'waiting_event', 'waiting_pr_head', 'needs_replan']);
const logTypes = new Set(['tool', 'command', 'phase', 'fault', 'prepared', 'published', 'publication_decision']);
const toolLabels: Record<string, string> = {
  read_file: '读取文件', read_version_file: '读取文件', write_file: '修改文件', compare_versions: '比较版本',
  run_command: '运行命令', finish_review: '提交检视结论', create_pull_request: '创建 PR', submit_role_result: '提交角色结论',
  nominate_delivery: '提名候选进入 QA 验收', finish_coordination: '结束本轮主控编排', delegate_role: '委派角色执行',
  delegate_roles: '并行委派多角色检视', plan_task: '规划阶段策略', read_stage_schedule: '读取阶段进度',
  read_task_record: '读取任务记录', read_task_history: '读取历史证据', set_task_priority: '调整任务优先级', relate_task: '关联相关任务',
  search_project_memory: '检索项目知识库', read_project_memory: '读取项目知识条目', download_artifact: '下载构建产物',
  subscribe_event: '注册事件订阅', list_event_subscriptions: '查询事件订阅', cancel_event_subscription: '取消事件订阅',
  acceptance: '提交独立验收结论', submit_acceptance: '提交独立验收结论', report_development_milestone: '汇报开发里程碑', push_bot_branch: '推送分支',
  submit_report: '提交任务报告', submit_delivery: '提交交付结果', post_review: '发表 GitHub 检视', github_write: '写入 GitHub',
  merge_pull_request: '合入 PR', rerun_failed_run: '重新运行失败的 CI', dispatch_workflow: '触发 GitHub Actions 工作流',
  read_evidence: '读取证据', read_related_artifact: '读取关联交付物', read_tool_result: '读取工具结果',
  submit_followup_plan: '提交后续跟进计划', submit_retry_decision: '提交重试决定', read_child_tasks: '读取子任务',
  wait_for_children: '等待子任务结果', finish: '提交结果', finish_analysis: '提交分析结论', finish_observation: '提交观察结论',
  finish_release_notes: '提交发布说明', finish_caretaking_evaluation: '提交维护评估', manage_task: '管理任务',
  create_task: '创建任务', grant_writes: '调整任务写入权限', list_project_tasks: '列出项目任务', read_project_task: '读取项目任务',
  read: '读取文件', edit: '修改文件', write: '修改文件', bash: '运行命令', manage_background: '管理后台命令', grep: '检索代码', find: '查找文件', ls: '查看目录',
};
const writeTools = new Set(['write_file', 'edit', 'write', 'apply_patch']);
const readTools = new Set(['read_file', 'read_version_file', 'read', 'grep', 'find', 'ls', 'compare_versions', 'read_skill']);
const commandTools = new Set(['run_command', 'bash']);
const publishTools = new Set(['create_pull_request', 'push_bot_branch']);

export interface ProgressLog { at?: string | null; value: any }
export interface ProgressHistory { at?: string | null; type: string; data: any }
export interface ProgressInput {
  task: Record<string, any>;
  milestones?: Record<string, any> | null;
  logs?: ProgressLog[];
  history?: ProgressHistory[];
  runs?: Array<{ role?: string | null; status?: string | null }>;
  now?: number;
}

export interface TaskProgress {
  task_id: string;
  generated_at: string;
  elapsed_ms: number;
  running: boolean;
  stage: { key: StageKey; label: string } | null;
  stages: Array<{ key: StageKey; label: string; state: StageState }>;
  current_action: { kind: string; text: string; at: string | null } | null;
  files: { proposed: string[]; changed: string[] };
  verification: { total: number; passed: number; failed: number; running: number; latest: Array<{ command: string; state: 'passed' | 'failed' | 'running'; exit_code: number | null; at: string | null }> };
}

type Redactor = { text: (value: string) => string; publicationPattern?: unknown };
const oneLine = (value: unknown, limit: number) => {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};
const cleaner = (redactor?: Redactor) => (value: unknown, limit: number) => {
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
const timeOf = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  const ms = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  return Number.isNaN(ms) ? 0 : ms;
};
const pathLike = /^(?!.*\s)[^/]+(?:\/[^/\s]+)+$|^(?!.*\s)[^/\s]+\.[A-Za-z0-9]{1,8}$/;
const cleanPath = (clean: (value: unknown, limit: number) => string, value: unknown): string | null => {
  let path = String(value ?? '').trim().replace(/^\.\//, '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!path || path.length > 300 || !pathLike.test(path)) return null;
  path = clean(path, 240);
  return path || null;
};
const observationInner = (observation: any) => observation && typeof observation === 'object' && observation.data && typeof observation.data === 'object' ? observation.data : observation;
const exitCodeOf = (observation: any): number | null => {
  const inner = observationInner(observation);
  for (const value of [inner?.exit_code, inner?.exitCode, observation?.exit_code, observation?.exitCode]) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  }
  return null;
};
const failedObservation = (event: ProgressHistory): boolean => {
  if (String(event.data?.observation_error).toLowerCase() === 'true') return true;
  const observation = event.data?.observation;
  const inner = observationInner(observation);
  if (observation && typeof observation === 'object' && (observation.error || observation.timed_out)) return true;
  if (inner && typeof inner === 'object' && (inner.error || inner.timed_out)) return true;
  return false;
};
const validLogType = (value: any) => value && typeof value === 'object' && typeof value.type === 'string' && logTypes.has(value.type);

/**
 * Derives the console's progress view from already-recorded facts. Pure and deterministic: the caller supplies the
 * task row, milestones, logs, tool history and role runs; `now` fixes elapsed time for tests.
 */
export function deriveTaskProgress(input: ProgressInput, redactor?: Redactor): TaskProgress {
  const { task, milestones, runs = [] } = input;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const clean = cleaner(redactor);
  const status = String(task.status ?? ''), phase = String(task.phase ?? '');
  const running = status === 'running';
  const finished = terminalStatuses.has(status);
  const failure = finished && ['failed', 'cancelled', 'superseded'].includes(status);
  const success = finished && !failure;

  const logs = (input.logs ?? []).filter(log => log && validLogType(log.value));
  const history = (input.history ?? []).filter(event => event && (event.type === 'tool_started' || event.type === 'tool_observation'));

  // Plan milestone: a development's public plan, reported before changing code. Only path-like change entries become
  // proposed files; no plan prose (conclusion/decisions) is forwarded, so nothing resembling reasoning leaves here.
  const plan = milestones?.plan && typeof milestones.plan === 'object' ? milestones.plan : null;
  const completedMilestone = milestones?.completed && typeof milestones.completed === 'object' ? milestones.completed : null;
  const planAt = iso(plan?.at), completedAt = iso(completedMilestone?.at);

  type Action = { kind: string; text: string; at: string | null; order: number; active?: boolean; severity?: number };
  const actions: Action[] = [];
  let order = 0;
  const addAction = (action: Omit<Action, 'order'>) => actions.push({ ...action, order: order++ });

  // Files: plan paths are proposals; a write tool's start is a proposal until its successful observation marks it changed.
  const proposed = new Map<string, number>(), changed = new Map<string, number>();
  let fileOrder = 0;
  const propose = (path: string | null) => { if (path && !proposed.has(path) && !changed.has(path)) proposed.set(path, fileOrder++); };
  const markChanged = (path: string | null) => { if (!path) return; if (proposed.has(path)) proposed.delete(path); if (!changed.has(path)) changed.set(path, fileOrder++); };

  if (plan && Array.isArray(plan.changes)) {
    for (const entry of plan.changes.slice(0, 40)) {
      const candidate = cleanPath(clean, entry);
      if (candidate) propose(candidate);
    }
  }

  // Mentioned files from write tool starts, keyed by call id so the matching observation can flip them to changed.
  const writeStarts = new Map<string, { path: string | null; at: string | null }>();
  const toolObservations = new Map<string, ProgressHistory>();
  for (const event of history) if (event.type === 'tool_observation' && event.data?.call_id) toolObservations.set(String(event.data.call_id), event);

  type Verify = { command: string; state: 'passed' | 'failed' | 'running'; exit_code: number | null; at: string | null; order: number };
  const verifications: Verify[] = [];
  let verifyOrder = 0;
  const addVerification = (command: string, state: Verify['state'], exitCode: number | null, at: string | null) => {
    verifications.push({ command, state, exit_code: exitCode, at, order: verifyOrder++ });
  };

  const actionKindForTool = (name: string) => {
    if (writeTools.has(name)) return 'editing';
    if (commandTools.has(name)) return 'command';
    if (readTools.has(name)) return 'reading';
    if (publishTools.has(name)) return 'publishing';
    return 'working';
  };
  const toolText = (name: string, target: string, active: boolean) => {
    const label = toolLabels[name] || `工具 ${name.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 40) || 'tool'}`;
    if (writeTools.has(name)) return `${active ? '正在修改文件' : '修改文件'}${target ? ' ' + target : ''}`;
    if (commandTools.has(name)) return `${active ? '正在运行命令：' : '运行命令：'}${target}`;
    if (readTools.has(name)) return ['grep', 'find'].includes(name) ? `${active ? '正在检索代码' : '检索代码'}${target ? ' ' + target : ''}` : `${active ? '正在读取文件' : '读取文件'}${target ? ' ' + target : ''}`;
    if (publishTools.has(name)) return `${active ? '正在发布到 GitHub' : '已发起 GitHub 发布'}${target ? '：' + target : ''}`;
    return `${active ? '正在' : '已'}${label}${target ? '：' + target : ''}`;
  };
  const commandTarget = (cleanFn: (value: unknown, limit: number) => string, value: unknown) => cleanFn(value, 140) || '（未记录命令）';

  // 1. Task logs: only whitelisted types; model logs are never read or shown.
  for (const log of logs) {
    const value = log.value, at = iso(log.at);
    if (value.type === 'tool') {
      const name = typeof value.name === 'string' ? value.name : '';
      if (!name) continue;
      const args = value.arguments && typeof value.arguments === 'object' ? value.arguments : {};
      const result = value.result && typeof value.result === 'object' ? value.result : {};
      const rawPath = args.path ?? args.file_path ?? args.filePath;
      const path = cleanPath(clean, rawPath);
      const error = !!(result.error || result.timed_out);
      const exit = exitCodeOf(result);
      if (writeTools.has(name)) {
        if (error) propose(path); else markChanged(path);
        addAction({ kind: 'editing', text: toolText(name, path || '', false), at, severity: error ? 1 : 0 });
      } else if (commandTools.has(name)) {
        const command = commandTarget(clean, args.command);
        const state: Verify['state'] = error || (exit !== null && exit !== 0) ? 'failed' : 'passed';
        if (isVerificationCommand(args.command)) addVerification(command, state, exit, at);
        addAction({ kind: 'command', text: toolText(name, command, false), at, severity: state === 'failed' ? 1 : 0 });
      } else if (readTools.has(name)) {
        addAction({ kind: 'reading', text: toolText(name, path || (name === 'grep' || name === 'find' ? clean(args.pattern ?? args.query, 80) : ''), false), at, severity: 0 });
      } else {
        const target = name === 'delegate_role' && typeof args.role === 'string' ? clean(args.role, 40) : '';
        addAction({ kind: actionKindForTool(name), text: toolText(name, target, false), at, severity: error ? 1 : 0 });
      }
    } else if (value.type === 'command') {
      const command = commandTarget(clean, value.command);
      const exit = exitCodeOf(value);
      const at = iso(log.at);
      const error = !!value.error || !!value.timed_out;
      if (commandTools.size) {
        const state: Verify['state'] = error || (exit !== null && exit !== 0) ? 'failed' : 'passed';
        if (isVerificationCommand(value.command)) addVerification(command, state, exit, at);
        addAction({ kind: 'command', text: `运行命令：${command}`, at, severity: state === 'failed' ? 1 : 0 });
      }
    } else if (value.type === 'phase') {
      const phaseKind = String(value.phase ?? '');
      const mapping: Record<string, { kind: string; text: string }> = {
        prepare: { kind: 'waiting', text: '正在准备工作区' },
        model: { kind: 'working', text: '正在请求模型或执行工具' },
        validate: { kind: 'verifying', text: '正在本地验证' },
        acceptance: { kind: 'qa', text: '正在独立 QA 验收' },
        publish: { kind: 'publishing', text: '正在发布到 GitHub' },
      };
      const mapped = mapping[phaseKind];
      if (mapped) addAction({ ...mapped, at: iso(log.at), severity: 0 });
    } else if (value.type === 'published') {
      addAction({ kind: 'publishing', text: '已发布结果至 GitHub', at: iso(log.at), severity: 0 });
    } else if (value.type === 'fault') {
      addAction({ kind: 'failed', text: '执行遇到故障，等待处理', at: iso(log.at), severity: 2 });
    }
  }

  // 2. Tool history: starts carry the tool's own whitelisted path/command; observations decide failure or success.
  for (const event of history) {
    if (event.type !== 'tool_started') continue;
    const data = event.data ?? {}, name = typeof data.name === 'string' ? data.name : '';
    if (!name) continue;
    const callId = data.call_id ? String(data.call_id) : '';
    const observation = callId ? toolObservations.get(callId) : undefined;
    const args = data.arguments && typeof data.arguments === 'object' ? data.arguments : {};
    const rawPath = args.path ?? args.file_path ?? args.filePath;
    const path = cleanPath(clean, rawPath);
    const at = iso(event.at);
    const observed = !!observation;
    const failed = observation ? failedObservation(observation) : false;
    const exit = observation ? exitCodeOf(observation.data?.observation) : null;
    const active = !observed && running;
    if (writeTools.has(name)) {
      writeStarts.set(callId, { path, at });
      if (failed) propose(path); else if (observed) markChanged(path); else propose(path);
      addAction({ kind: 'editing', text: toolText(name, path || '', active), at, severity: failed ? 1 : 0, active });
    } else if (commandTools.has(name)) {
      // Reading a file or listing a directory is an ordinary action: it neither passes nor starts the verify stage.
      const command = commandTarget(clean, args.command), verifies = isVerificationCommand(args.command);
      if (!observation) {
        if (running && verifies) addVerification(command, 'running', null, at);
        addAction({ kind: 'command', text: toolText(name, command, active), at, severity: 0, active });
      } else {
        const state: Verify['state'] = failed || (exit !== null && exit !== 0) ? 'failed' : 'passed';
        if (verifies) addVerification(command, state, exit, iso(observation.at) ?? at);
        addAction({ kind: state === 'passed' && verifies ? 'verifying' : 'command', text: `${state === 'failed' ? '运行命令失败' : verifies ? '运行命令通过' : '运行命令'}：${command}`, at, severity: state === 'failed' ? 1 : 0 });
      }
    } else if (readTools.has(name)) {
      const target = path || (name === 'grep' || name === 'find' ? clean(args.pattern ?? args.query, 80) : '');
      addAction({ kind: 'reading', text: toolText(name, target, active), at, severity: failed ? 1 : 0, active });
    } else if (publishTools.has(name)) {
      addAction({ kind: 'publishing', text: toolText(name, '', active), at, severity: failed ? 1 : 0, active });
    } else {
      const target = name === 'delegate_role' && typeof args.role === 'string' ? clean(args.role, 40) : '';
      addAction({ kind: actionKindForTool(name), text: toolText(name, target, active), at, severity: failed ? 1 : 0, active });
    }
  }

  // 4. Evidence flags for stages.
  const qaRuns = runs.filter(run => run && String(run.role ?? '') === 'qa');
  const qaSeen = qaRuns.length > 0 || phase === 'acceptance' || logs.some(log => log.value?.type === 'phase' && log.value?.phase === 'acceptance');
  const qaSucceeded = qaRuns.some(run => String(run.status ?? '') === 'succeeded');
  const codeTouched = changed.size > 0 || proposed.size > 0 || history.some(event => event.type === 'tool_started' && writeTools.has(String(event.data?.name ?? ''))) || logs.some(log => log.value?.type === 'tool' && writeTools.has(String(log.value?.name ?? '')));
  const commandSeen = verifications.length > 0 || logs.some(log => log.value?.type === 'phase' && log.value?.phase === 'validate');
  const planSeen = !!plan;
  const publishedLog = logs.some(log => log.value?.type === 'published');
  const publishTool = history.some(event => event.type === 'tool_started' && publishTools.has(String(event.data?.name ?? ''))) || logs.some(log => log.value?.type === 'tool' && publishTools.has(String(log.value?.name ?? '')));
  const hasResult = !!(task.result && typeof task.result === 'object' && (task.result.pr_number || task.result.pr_url || task.result.merged));
  const publishSeen = publishedLog || publishTool || status === 'publishing' || phase === 'publish' || hasResult || status === 'pr_opened';
  const publishDone = status === 'pr_opened' || (success && (hasResult || publishedLog || publishTool || status === 'succeeded' || status === 'completed'));
  const evidenceExists = planSeen || codeTouched || commandSeen || qaSeen || publishSeen || !!completedMilestone || logs.length > 0 || history.length > 0;
  const verifyAttempted = commandSeen || !!completedMilestone;
  const verifyDone = !!completedMilestone || qaSeen || publishSeen || success;

  const states: Record<StageKey, StageState> = {
    understand: 'pending', code: 'pending', verify: 'pending', qa: 'pending', publish: 'pending',
  };

  // publish: done once the task reached a delivered state; active while publishing or waiting on a pushed branch.
  if (publishDone) states.publish = 'done';
  else if (publishSeen) states.publish = 'active';

  // qa: reached once an independent QA run or acceptance phase exists; bypassed when publishing never had one.
  if (qaSeen) states.qa = (qaSucceeded || publishSeen || success) ? 'done' : 'active';
  else if (publishSeen || success) states.qa = 'skipped';

  // verify: local commands (or the completed milestone) are the stage's own evidence; bypassed when QA/publish had none.
  if (verifyAttempted) states.verify = verifyDone ? 'done' : 'active';
  else if (states.qa !== 'pending' || states.publish !== 'pending') states.verify = 'skipped';

  // code: writes (or a reported plan) start the stage; any later stage settles it.
  const laterReached = states.verify !== 'pending' || states.qa !== 'pending' || states.publish !== 'pending' || success;
  if (codeTouched) states.code = laterReached ? 'done' : 'active';
  else if (planSeen) states.code = laterReached ? 'skipped' : 'active';
  else if (laterReached) states.code = 'skipped';

  // understand: the first stage, settled by any plan, write, command, QA or publish evidence.
  if (planSeen || states.code !== 'pending' || states.verify !== 'pending' || states.qa !== 'pending' || states.publish !== 'pending' || success) states.understand = 'done';
  else if (running || (evidenceExists && !finished)) states.understand = 'active';

  // A task with no recorded process yet (queued, or waiting before any event) keeps every stage pending.
  if (!evidenceExists && !running) {
    for (const key of Object.keys(states) as StageKey[]) states[key] = 'pending';
  }

  // Current stage: the last active stage while running, otherwise the furthest reached stage.
  let stageKey: StageKey | null = null;
  const activeStage = [...progressStages].reverse().find(stage => states[stage.key] === 'active');
  const lastDone = [...progressStages].reverse().find(stage => states[stage.key] === 'done');
  if (running && activeStage) stageKey = activeStage.key;
  else if (!running && lastDone) stageKey = lastDone.key;
  else if (running) stageKey = progressStages.find(stage => states[stage.key] === 'pending')?.key ?? 'understand';
  const stage = stageKey ? { key: stageKey, label: progressStages.find(s => s.key === stageKey)!.label } : null;

  // Current readable action: waiting/finished statuses override; while running the newest recorded action wins.
  const cleanAt = iso(task.updated_at) ?? null;
  let action: { kind: string; text: string; at: string | null } | null = null;
  if (finished) {
    if (status === 'failed') action = { kind: 'failed', text: '任务失败，等待处理', at: cleanAt };
    else if (status === 'cancelled') action = { kind: 'cancelled', text: '任务已取消', at: cleanAt };
    else if (status === 'superseded') action = { kind: 'superseded', text: '任务已被替代', at: cleanAt };
    else if (status === 'pr_opened') action = { kind: 'done', text: '已交付 PR，等待后续流程', at: cleanAt };
    else action = { kind: 'done', text: '任务已完成', at: cleanAt };
  } else if (waitingStatuses.has(status)) {
    if (status === 'paused') action = { kind: 'paused', text: '任务已暂停', at: cleanAt };
    else action = { kind: 'waiting', text: status === 'queued' ? '任务排队中，等待执行资源' : '任务等待中', at: cleanAt };
  } else if (status === 'publishing') {
    action = { kind: 'publishing', text: '正在发布到 GitHub', at: cleanAt };
  } else if (running) {
    const newest = actions.slice().sort((a, b) => timeOf(b.at) - timeOf(a.at) || b.order - a.order)[0];
    if (newest) action = { kind: newest.kind, text: newest.text, at: newest.at };
    else {
      const fallback = ({ prepare: { kind: 'waiting', text: '正在准备工作区' }, model: { kind: 'working', text: '正在理解任务' },
        validate: { kind: 'verifying', text: '正在本地验证' }, acceptance: { kind: 'qa', text: '正在独立 QA 验收' },
        publish: { kind: 'publishing', text: '正在发布到 GitHub' } } as Record<string, { kind: string; text: string }>)[phase];
      action = fallback ? { ...fallback, at: cleanAt } : { kind: 'working', text: '正在执行任务', at: cleanAt };
    }
  } else if (status) {
    action = { kind: 'waiting', text: '任务等待中', at: cleanAt };
  }

  // Elapsed time follows the task's runtime clock (runtime_ms plus the open active interval), not wall time since creation.
  const runtimeMs = Number.isFinite(Number(task.runtime_ms)) ? Math.max(0, Number(task.runtime_ms)) : 0;
  const activeSince = task.active_since ? timeOf(task.active_since) : 0;
  const elapsed = Math.max(0, Math.round(runtimeMs + (activeSince ? Math.max(0, now - activeSince) : 0)));

  const verificationLatest = verifications.slice().sort((a, b) => timeOf(b.at) - timeOf(a.at) || b.order - a.order).slice(0, 5)
    .map(({ command, state, exit_code, at }) => ({ command, state, exit_code, at }));
  const verification = {
    total: verifications.length,
    passed: verifications.filter(item => item.state === 'passed').length,
    failed: verifications.filter(item => item.state === 'failed').length,
    running: verifications.filter(item => item.state === 'running').length,
    latest: verificationLatest,
  };

  const fileList = () => ({
    proposed: [...proposed.keys()].sort().slice(0, 100),
    changed: [...changed.keys()].sort().slice(0, 100),
  });

  return {
    task_id: String(task.id ?? ''),
    generated_at: new Date(now).toISOString(),
    elapsed_ms: elapsed,
    running,
    stage,
    stages: progressStages.map(({ key, label }) => ({ key, label, state: states[key] })),
    current_action: action ? { kind: action.kind, text: clean(action.text, 180), at: action.at } : null,
    files: fileList(),
    verification,
  };
}

/**
 * Reads the facts `deriveTaskProgress` needs. Model messages, raw outputs and log bodies are never selected: task logs
 * come from whitelisted structured types and tool history from bounded SQL field extraction.
 */
export async function readTaskProgress(store: Store, taskId: string, options: { now?: number } = {}): Promise<TaskProgress | null> {
  const sql = store.pg.sql;
  const [task] = await sql`SELECT id,repository_id,kind,status,phase,runtime_ms,active_since,result,created_at,updated_at
    FROM tasks WHERE id=${taskId}`;
  if (!task) return null;
  const redactor = configuredRedactor(store, String(task.repository_id));
  const [progressRow] = await sql`SELECT milestones FROM issue_development_progress WHERE task_id=${taskId}`;
  let milestones: Record<string, any> | null = null;
  if (progressRow?.milestones) {
    try { const parsed = JSON.parse(String(progressRow.milestones)); if (parsed && typeof parsed === 'object') milestones = parsed; } catch { milestones = null; }
  }
  const logRows = await sql`SELECT content,created_at FROM task_logs
    WHERE task_id=${taskId} AND task_history_json(content)->>'type' IN ('tool','command','phase','fault','prepared','published','publication_decision')
    ORDER BY seq DESC LIMIT 250`;
  const logs: ProgressLog[] = [];
  for (const row of [...logRows].reverse()) {
    let value: any; try { value = JSON.parse(String(row.content ?? '')); } catch { continue; }
    if (validLogType(value)) logs.push({ at: iso(row.created_at), value });
  }
  const historyRows = await sql`SELECT id,type,created_at,
      task_history_field(data,'name') AS name,
      task_history_field(data,'call_id') AS call_id,
      task_history_field(data,'observation_error') AS observation_error,
      left(task_history_json(data)->'arguments'->>'path', 512) AS arg_path,
      left(task_history_json(data)->'arguments'->>'file_path', 512) AS arg_file_path,
      left(task_history_json(data)->'arguments'->>'command', 1024) AS arg_command,
      task_history_json(data)->'observation'->>'exit_code' AS exit_code,
      task_history_json(data)->'observation'->'data'->>'exit_code' AS data_exit_code,
      task_history_json(data)->'observation'->>'error' AS error,
      task_history_json(data)->'observation'->'data'->>'error' AS data_error
    FROM task_history WHERE task_id=${taskId} AND type IN ('tool_started','tool_observation')
    ORDER BY id DESC LIMIT 400`;
  const history: ProgressHistory[] = [];
  for (const row of [...historyRows].reverse()) {
    const name = row.name === null || row.name === undefined ? undefined : String(row.name);
    const callId = row.call_id === null || row.call_id === undefined ? undefined : String(row.call_id);
    const argumentsValue: Record<string, string> = {};
    if (row.arg_path != null) argumentsValue.path = String(row.arg_path);
    else if (row.arg_file_path != null) argumentsValue.path = String(row.arg_file_path);
    if (row.arg_command != null) argumentsValue.command = String(row.arg_command);
    const observation: Record<string, any> = {};
    const exit = row.exit_code ?? row.data_exit_code;
    if (exit !== null && exit !== undefined && /^-?\d+$/.test(String(exit))) observation.exit_code = Number(exit);
    const error = row.error ?? row.data_error;
    if (error) observation.error = String(error);
    const observationError = String(row.observation_error ?? '').toLowerCase() === 'true';
    history.push({
      at: iso(row.created_at), type: String(row.type),
      data: { ...(name !== undefined ? { name } : {}), ...(callId !== undefined ? { call_id: callId } : {}),
        ...(row.type === 'tool_started' ? { arguments: argumentsValue } : {}),
        ...(row.type === 'tool_observation' ? { observation, ...(observationError ? { observation_error: true } : {}) } : {}) },
    });
  }
  const runs = await sql`SELECT role,status FROM task_runs WHERE task_id=${taskId} AND role IS NOT NULL ORDER BY seq LIMIT 100`;
  return deriveTaskProgress({
    task: { ...task, id: String(task.id), runtime_ms: task.runtime_ms, active_since: task.active_since, updated_at: iso(task.updated_at) },
    milestones, logs, history, runs: runs.map(row => ({ role: row.role === null ? null : String(row.role), status: row.status === null ? null : String(row.status) })),
    now: options.now,
  }, redactor);
}
