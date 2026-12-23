import type { Row, Store } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { oldSql } from '../db/old-sql.js';
import { randomId, type Json } from '../core/security.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import { matchBotDispatchedWebhook } from '../tasks/workflow-dispatch.js';
import { findScheduleGuardFallbackByRunId, type ScheduleGuardFallbackMatch } from '../actions/schedule-guard-storage.js';
import { captureTaskConfiguration } from '../tasks/configuration.js';
import { projectRefusal, setGrant } from '../tasks/grants.js';
import { insertTask, updateTask } from '../tasks/repo/tasks.js';
import { TaskRecords } from '../tasks/service.js';
import { summarizeTaskTitle } from '../tasks/summary.js';
import { insertTaskLog, storedInput } from '../storage/payloads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import {
  EVENT_TRIGGER_LIMITS,
  type BoardDataUploadedTriggerEvent,
  type EventTriggerRunStatus,
  type EventTriggerSpec,
} from './types.js';
import {
  buildEventEnvelopeSchema,
  evaluateFilterScript,
  fromProjectTriggerFacts,
  recordAndEvaluateScriptErrorEscalation,
  resolveCanonicalEventType,
  type EventFilterResult,
  type NormalizedWebhookContext,
} from '../events/index.js';
import {
  recordWorkflowRunMetadata,
  resolveWorkflowJobMetadata,
  type ResolvedWorkflowJobMetadata,
} from './storage.js';
import { reasonCodeOf, verifyTriggerExecutionActor } from './service.js';

// Only actively executing, queued, or engine-managed wait states count toward concurrency overlap.
// Parked human-intervention states (waiting_permission, waiting_configuration, waiting_environment,
// waiting_publication, needs_replan, needs_help, paused) must not permanently wedge an event trigger.
const ACTIVE_TRIGGER_TASK_STATUSES =
  "('queued','preparing','running','implementing','validating','publishing','result_ready','retry_wait','waiting_coordination','waiting_event','waiting_pr_head')";

let wakeEngineCallback: (() => void) | null = null;
export function onEventTriggerTaskCreated(cb: (() => void) | null): void {
  wakeEngineCallback = cb;
}
function notifyEngine(): void {
  if (wakeEngineCallback) queueMicrotask(() => wakeEngineCallback?.());
}

// Keeps a project's newest runs. Housekeeping, run after the firing commits so it takes no row locks inside it.
async function pruneTriggerRuns(store: Store, projectId: string): Promise<void> {
  await oldSql(store.pg).run(
    `DELETE FROM project_event_trigger_runs
      WHERE project_id=?
        AND id NOT IN (
          SELECT id FROM project_event_trigger_runs
           WHERE project_id=?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?
        )`,
    projectId,
    projectId,
    EVENT_TRIGGER_LIMITS.max_runs_retained_per_repo,
  );
}

interface TriggerScriptMetadata {
  decision?: 'ignore' | 'match' | 'unknown' | 'error' | null;
  reason?: string | null;
  tags?: string[];
  errorCode?: string | null;
  errorLine?: number | null;
  errorFingerprint?: string | null;
}

/** Records a firing's outcome in the caller's transaction; false when the trigger already has a run for the event. */
async function recordTriggerRun(
  store: Store,
  input: {
    triggerId: string;
    projectId: string;
    dedupKey: string;
    eventType: string;
    deliveryId: string | null;
    taskId: string | null;
    status: EventTriggerRunStatus;
    reason: string | null;
    facts: Record<string, unknown>;
    nowMs: number;
    script?: TriggerScriptMetadata | null;
  },
): Promise<boolean> {
  const id = `etr_${randomId().slice(0, 16)}`;
  const day = Math.floor(input.nowMs / 86_400_000);
  const s = input.script ?? null;
  const res = await oldSql(store.pg).run(
    `INSERT INTO project_event_trigger_runs
      (id, trigger_id, project_id, dedup_key, event_type, delivery_id, task_id, status, reason,
       script_decision, script_reason, script_tags, script_error_code, script_error_line, script_error_fingerprint,
       facts_json, day, created_at_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (trigger_id, dedup_key) DO NOTHING`,
    id,
    input.triggerId,
    input.projectId,
    input.dedupKey,
    input.eventType,
    input.deliveryId,
    input.taskId,
    input.status,
    input.reason,
    s?.decision ?? null,
    s?.reason ?? null,
    s?.tags && s.tags.length ? JSON.stringify(s.tags) : null,
    s?.errorCode ?? null,
    s?.errorLine ?? null,
    s?.errorFingerprint ?? null,
    JSON.stringify(input.facts),
    day,
    input.nowMs,
    new Date(input.nowMs).toISOString(),
  );
  if (res.changes > 0) {
    await store.pg.afterCommit(() => pruneTriggerRuns(store, input.projectId));
    return true;
  }
  return false;
}

function renderSummary(
  spec: EventTriggerSpec,
  facts: Record<string, unknown>,
): string {
  if (spec.task.summary_template) {
    const rendered = spec.task.summary_template.replace(/\{([a-z_]+)\}/g, (_m, key) => {
      const val = facts[key];
      return val === undefined || val === null ? '' : String(val);
    }).trim();
    if (rendered) return summarizeTaskTitle(rendered, 160);
  }
  if (facts.event === 'workflow_run') {
    const wf = facts.workflow || facts.workflow_path || 'workflow';
    const prTag = Number.isSafeInteger(Number(facts.pr_number)) && Number(facts.pr_number) >= 1 ? ` PR #${Number(facts.pr_number)}` : '';
    const branch = !prTag && facts.branch ? `@${facts.branch}` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    const run = facts.run_id ? ` #${facts.run_id}` : '';
    return summarizeTaskTitle(`[${spec.name}]${prTag} ${wf}${branch}${run}${concl}`, 160);
  }
  if (facts.event === 'workflow_job') {
    const job = facts.job_name || 'job';
    const prTag = Number.isSafeInteger(Number(facts.pr_number)) && Number(facts.pr_number) >= 1 ? ` PR #${Number(facts.pr_number)}` : '';
    const wf = facts.workflow ? `${facts.workflow} / ` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    return summarizeTaskTitle(`[${spec.name}]${prTag} ${wf}${job}${concl}`, 160);
  }
  const firstPath = Array.isArray(facts.paths) && facts.paths.length ? String(facts.paths[0]) : '';
  return summarizeTaskTitle(`[${spec.name}] ${firstPath || spec.task.instruction}`, 160);
}

function buildTriggerCriteria(spec: EventTriggerSpec, reviewEndpoint = false, hasScriptEscalation = false): string[] {
  const criteria: string[] = [
    'Analyze the triggering event facts using verified logs, artifacts, and repository evidence.',
  ];
  if (hasScriptEscalation) {
    criteria.push('This event was escalated by filter_script (decision="unknown" or "error"): handle the event normally AND include a concise suggested filter_script refinement in your report based on trigger.filter_script_context (do not auto-mutate trigger configuration from untrusted event input).');
  }
  if (spec.task.writes.includes('workflow_dispatch')) {
    criteria.push('Use dispatch_workflow (within allowed_workflows and max_dispatches) and subscribe_event (waiting_event) instead of polling when triggering and waiting for rerun verification.');
  }
  if (spec.task.writes.includes('board_data')) {
    criteria.push('Publish structured, secret-free diagnostic results via write_board_data to the authorized path_prefix when ready.');
  }
  if (reviewEndpoint) {
    criteria.push('Publish the Pull Request review via post_review (updating the PR check run).');
  } else {
    criteria.push('Finish with a concise verified report via submit_report.');
  }
  return criteria;
}

async function activeTriggerTaskCount(store: Store, triggerId: string): Promise<number> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT count(*)::int AS count FROM project_event_trigger_runs r JOIN tasks t ON t.id = r.task_id
    WHERE r.trigger_id = ${triggerId} AND r.status = 'created' AND r.task_id IS NOT NULL AND t.status IN ${sql.unsafe(ACTIVE_TRIGGER_TASK_STATUSES)}`;
  return Number(row?.count ?? 0);
}

async function resolveAssociatedPrNumber(
  store: Store,
  projectId: string,
  facts: Record<string, unknown>,
  headSha: string | null,
): Promise<number | null> {
  const direct = Number(facts.pr_number);
  if (Number.isSafeInteger(direct) && direct >= 1) return direct;
  if (!headSha) return null;
  const sql = store.pg.sql;
  const [metric] = await sql`SELECT pr_number FROM pr_lifecycle_metrics
    WHERE repository_id = ${projectId} AND head_sha = ${headSha} AND state = 'open'
    ORDER BY updated_at DESC LIMIT 1`;
  if (metric && Number.isSafeInteger(Number(metric.pr_number)) && Number(metric.pr_number) >= 1) {
    return Number(metric.pr_number);
  }
  const [botPr] = await sql`SELECT number FROM bot_pull_requests
    WHERE repository_id = ${projectId} AND sha = ${headSha}
    ORDER BY number DESC LIMIT 1`;
  if (botPr && Number.isSafeInteger(Number(botPr.number)) && Number(botPr.number) >= 1) {
    return Number(botPr.number);
  }
  const [priorTask] = await sql`SELECT object_number FROM tasks
    WHERE repository_id = ${projectId} AND head_sha = ${headSha} AND object_number IS NOT NULL
      AND (kind = 'review.pr' OR target_type = 'pr')
    ORDER BY created_at DESC LIMIT 1`;
  if (priorTask && Number.isSafeInteger(Number(priorTask.object_number)) && Number(priorTask.object_number) >= 1) {
    return Number(priorTask.object_number);
  }
  return null;
}

function resolveTaskTarget(
  spec: EventTriggerSpec,
  facts: Record<string, unknown>,
  resolvedPrNumber: number | null,
  headSha: string | null,
): { type: 'branch'; ref: string } | { type: 'pr'; number: number; ref?: string } | undefined {
  if (spec.task.target_mode === 'pull_request') {
    if (!resolvedPrNumber) return undefined;
    return { type: 'pr', number: resolvedPrNumber, ...(headSha ? { ref: headSha } : {}) };
  }
  const configured = spec.task.target_branch;
  if (!configured) return undefined;
  if (configured === 'trigger') {
    const branch = typeof facts.branch === 'string' && facts.branch.trim()
      ? facts.branch.trim().replace(/^refs\/heads\//, '')
      : typeof facts.git_ref === 'string' && facts.git_ref.startsWith('refs/heads/')
        ? facts.git_ref.slice('refs/heads/'.length)
        : '';
    if (!branch || /[\x00-\x1f\x7f\s\\~^:?[\]*]/.test(branch) || branch.includes('..')) return undefined;
    return { type: 'branch', ref: branch };
  }
  return { type: 'branch', ref: configured };
}

type TriggerHit = { dedupKey: string; facts: Record<string, unknown> };
type BotDispatchMatch = { dispatch_id: string; task_id: string | null; trigger_id: string | null; matched_by: string } | null;
type FireOutcome = { createdTaskId: string | null; status: EventTriggerRunStatus; reason: string | null };

interface TriggerScriptEvaluation {
  proceed: boolean;
  skipStatus?: 'skipped_script' | 'skipped_script_error_folded' | 'skipped_script_error_circuit_open';
  skipReason?: string;
  meta: TriggerScriptMetadata | null;
  scriptContext?: Record<string, unknown> | null;
}

async function evaluateTriggerScriptOutsideLock(
  store: Store,
  row: Row,
  spec: EventTriggerSpec,
  hit: TriggerHit,
  input: { eventType: string; nowMs: number; botDispatched?: boolean; raw?: Json },
): Promise<TriggerScriptEvaluation> {
  const script = typeof spec.filter_script === 'string' && spec.filter_script.trim() ? spec.filter_script : null;
  if (!script) return { proceed: true, meta: null, scriptContext: null };

  const triggerId = String(row.id);
  const projectId = String(row.project_id);
  const repository = String(store.directory.project(projectId)?.full_name ?? projectId);
  const canonicalType = resolveCanonicalEventType(input.eventType);
  const envelope = fromProjectTriggerFacts({
    project_id: projectId,
    repository,
    event_type: input.eventType,
    dedup_key: hit.dedupKey,
    facts: hit.facts,
    occurred_at_ms: input.nowMs,
    bot_dispatched: input.botDispatched,
    raw: input.raw,
    store,
  });

  const res: EventFilterResult = await evaluateFilterScript(script, envelope);
  const meta: TriggerScriptMetadata = {
    decision: res.decision,
    reason: res.reason,
    tags: res.tags,
    errorCode: res.error_code ?? null,
    errorLine: res.line ?? null,
    errorFingerprint: res.fingerprint ?? null,
  };

  if (res.decision === 'ignore') {
    return {
      proceed: false,
      skipStatus: 'skipped_script',
      skipReason: res.reason,
      meta,
      scriptContext: null,
    };
  }

  if (res.decision === 'match') {
    return { proceed: true, meta, scriptContext: null };
  }

  const eventSchema = canonicalType ? buildEventEnvelopeSchema(canonicalType) : null;
  if (res.decision === 'unknown') {
    return {
      proceed: true,
      meta,
      scriptContext: {
        decision: 'unknown',
        reason: res.reason,
        tags: res.tags,
        current_filter_script: script,
        event_schema: eventSchema,
      },
    };
  }

  // decision === 'error': apply same-fingerprint folding + daily escalation cap circuit breaker.
  const day = Math.floor(input.nowMs / 86_400_000);
  const fingerprint = res.fingerprint || `${res.error_code ?? 'runtime_error'}:${res.line ?? 0}`;
  const escalation = await recordAndEvaluateScriptErrorEscalation(store, {
    scope_kind: 'project_trigger',
    scope_id: triggerId,
    day,
    fingerprint,
    error_code: res.error_code ?? 'runtime_error',
    error_line: res.line ?? null,
    sample_reason: res.reason,
    max_escalations_per_day: spec.max_script_error_escalations_per_day ?? EVENT_TRIGGER_LIMITS.default_script_error_escalations_per_day,
    now_ms: input.nowMs,
  });

  if (escalation.action === 'fold') {
    return {
      proceed: false,
      skipStatus: 'skipped_script_error_folded',
      skipReason: `script_error_folded:${res.reason}`,
      meta,
      scriptContext: null,
    };
  }

  if (escalation.action === 'circuit_open') {
    if (escalation.first_trip) {
      store.audit(`service:${row.actor_id}`, 'event_trigger.script_circuit_open', `${triggerId}:${fingerprint}`, projectId);
    }
    return {
      proceed: false,
      skipStatus: 'skipped_script_error_circuit_open',
      skipReason: `script_error_circuit_open:${res.reason}`,
      meta,
      scriptContext: null,
    };
  }

  return {
    proceed: true,
    meta,
    scriptContext: {
      decision: 'error',
      error_code: res.error_code ?? 'runtime_error',
      line: res.line ?? null,
      fingerprint,
      reason: res.reason,
      current_filter_script: script,
      event_schema: eventSchema,
    },
  };
}

/**
 * Fires one trigger for one event in a transaction (a savepoint of the caller's) holding the trigger's row lock: firings
 * of one trigger take turns, so the dedup, cooldown, daily budget and concurrency checks each see what an earlier firing
 * committed, and the task, its run and last_triggered_at commit together with them. `match` and `bot` see the locked
 * row's spec; null when the trigger stopped being active or matching meanwhile.
 */
async function fireSingleTrigger(
  store: Store,
  triggerId: string,
  input: {
    eventType: string;
    deliveryId: string | null;
    match: (spec: EventTriggerSpec) => TriggerHit | null;
    bot: (spec: EventTriggerSpec) => Promise<BotDispatchMatch> | BotDispatchMatch;
    scriptEval?: TriggerScriptEvaluation | null;
    nowMs: number;
  },
): Promise<FireOutcome | null> {
  return store.pg.transaction(async sql => {
    const row = await oldSql(store.pg).get('SELECT * FROM project_event_triggers WHERE id=? FOR UPDATE', triggerId);
    if (!row || row.state !== 'active') return null;
    let spec: EventTriggerSpec;
    try {
      spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
    } catch {
      return null;
    }
    if (!spec.enabled) return null;
    const hit = input.match(spec);
    if (!hit) return null;
    return fireLocked(store, sql, row, spec, {
      ...hit,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      botDispatchMatch: await input.bot(spec),
      scriptEval: input.scriptEval ?? null,
      nowMs: input.nowMs,
    });
  });
}

async function fireLocked(
  store: Store,
  sql: TransactionSql,
  row: Row,
  spec: EventTriggerSpec,
  input: TriggerHit & {
    eventType: string;
    deliveryId: string | null;
    botDispatchMatch: BotDispatchMatch;
    scriptEval: TriggerScriptEvaluation | null;
    nowMs: number;
  },
): Promise<FireOutcome> {
  const triggerId = String(row.id);
  const projectId = String(row.project_id);
  const day = Math.floor(input.nowMs / 86_400_000);
  const scriptMeta = input.scriptEval?.meta ?? null;
  const skip = async (status: EventTriggerRunStatus, reason: string): Promise<FireOutcome> => {
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status,
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
      script: scriptMeta,
    });
    return { createdTaskId: null, status, reason };
  };

  // 1. Idempotency check: same (trigger_id, dedup_key) never fires twice.
  const [existingRun] = await sql`SELECT status, task_id, reason FROM project_event_trigger_runs
    WHERE trigger_id=${triggerId} AND dedup_key=${input.dedupKey}`;
  if (existingRun) {
    return {
      createdTaskId: null,
      status: String(existingRun.status) as EventTriggerRunStatus,
      reason: existingRun.reason ? String(existingRun.reason) : 'duplicate',
    };
  }

  // 2. Anti-self-recursion guardrail: always block direct self-triggering, and exclude bot-dispatched runs when enabled.
  if (input.botDispatchMatch && (input.botDispatchMatch.matched_by === 'self_trigger' || spec.guardrails.exclude_bot_dispatched)) {
    return skip('skipped_bot_dispatched', `bot_dispatched:${input.botDispatchMatch.dispatch_id} (${input.botDispatchMatch.matched_by})`);
  }

  // 2b. Four-state filter_script gate (ignore / folded error / circuit-open stop here with 0 task created & 0 budget spent).
  if (input.scriptEval && !input.scriptEval.proceed && input.scriptEval.skipStatus) {
    return skip(input.scriptEval.skipStatus, input.scriptEval.skipReason ?? input.scriptEval.skipStatus);
  }

  // 3. Re-verify project enabled + service principal delegation live.
  try {
    await verifyTriggerExecutionActor(store, row, spec);
  } catch (err) {
    const code = reasonCodeOf(err);
    return skip(code === 'event_trigger_project_disabled' ? 'skipped_disabled' : 'skipped_auth', code);
  }

  // 4. Cooldown guardrail, from the locked row: an earlier firing's last_triggered_at has committed.
  const lastAt = row.last_triggered_at != null ? Number(row.last_triggered_at) : 0;
  if (lastAt > 0 && spec.guardrails.cooldown_ms > 0 && input.nowMs - lastAt < spec.guardrails.cooldown_ms) {
    const remainingMs = spec.guardrails.cooldown_ms - (input.nowMs - lastAt);
    return skip('skipped_cooldown', `cooldown_active (${Math.ceil(remainingMs / 1000)}s remaining)`);
  }

  // 5. Daily budget guardrail.
  const [budget] = await sql`SELECT count(*)::int AS count FROM project_event_trigger_runs
    WHERE trigger_id=${triggerId} AND day=${day} AND status='created'`;
  const usedToday = Number(budget?.count ?? 0);
  if (usedToday >= spec.guardrails.max_runs_per_day) {
    return skip('skipped_budget', `daily_budget_exhausted (${usedToday}/${spec.guardrails.max_runs_per_day})`);
  }

  // 6. Concurrency / overlap guardrail.
  const activeCount = await activeTriggerTaskCount(store, triggerId);
  if (activeCount >= spec.guardrails.concurrency && spec.guardrails.overlap_policy === 'skip') {
    return skip('skipped_overlap', `concurrency_busy (${activeCount}/${spec.guardrails.concurrency})`);
  }

  // 7. Create generic task.request with structured trigger context & narrow write grants. A task that has the run's unique
  // key but no run (pruned, or from a version that committed the task before its run) gets the run recorded, not a twin.
  const uniqueKey = `${projectId}:event_trigger:${triggerId}:${input.dedupKey}`;
  const [known] = await sql`SELECT id FROM tasks WHERE unique_key=${uniqueKey}`;
  if (known) {
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: String(known.id),
      status: 'created',
      reason: 'duplicate_task_key',
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'created', reason: 'duplicate_task_key' };
  }

  // Only grant writes currently allowed by project ceiling (narrowing gracefully if ceiling dropped after rule save).
  const policy = await readPolicy(store, projectId);
  const initialWrites = spec.task.writes.filter(w => !projectRefusal(store, projectId, w, policy));
  const boardRules = Array.isArray(spec.task.board_data_rule_ids)
    ? (await Promise.all(spec.task.board_data_rule_ids.map(id => getBoardTaskDataRule(store, projectId, id))))
        .filter((r): r is NonNullable<typeof r> => Boolean(r && r.enabled))
    : [];

  const headSha = typeof input.facts.head_sha === 'string' && /^[a-f0-9]{40}$/i.test(input.facts.head_sha)
    ? input.facts.head_sha
    : null;
  const resolvedPrNumber = spec.task.target_mode === 'pull_request'
    ? await resolveAssociatedPrNumber(store, projectId, input.facts, headSha)
    : (Number.isSafeInteger(Number(input.facts.pr_number)) && Number(input.facts.pr_number) >= 1 ? Number(input.facts.pr_number) : null);
  if (spec.task.target_mode === 'pull_request' && !resolvedPrNumber) {
    return skip('skipped_no_pr', 'no_associated_pull_request');
  }
  const effectiveFacts: Record<string, unknown> = resolvedPrNumber
    ? { ...input.facts, pr_number: resolvedPrNumber }
    : input.facts;

  const target = resolveTaskTarget(spec, effectiveFacts, resolvedPrNumber, headSha);
  const goal = spec.task.instruction;
  const summary = renderSummary(spec, effectiveFacts);
  const reviewEndpoint = target?.type === 'pr' && initialWrites.includes('review');

  const hasScriptEscalation = Boolean(input.scriptEval?.scriptContext);
  const contract = {
    goal,
    scope: [spec.name],
    criteria: buildTriggerCriteria(spec, reviewEndpoint, hasScriptEscalation),
    endpoint: reviewEndpoint ? 'review' : 'report',
    source: {
      type: 'event_trigger',
      trigger_id: triggerId,
      trigger_name: spec.name,
      event: input.eventType,
      ...(spec.task.file_issues !== undefined ? { file_issues: spec.task.file_issues } : {}),
    },
    completeness: 'explicit' as const,
  };

  const triggerContext: Record<string, unknown> = {
    kind: 'event_trigger',
    trigger_id: triggerId,
    trigger_name: spec.name,
    ...effectiveFacts,
    ...(input.scriptEval?.scriptContext ? { filter_script_context: input.scriptEval.scriptContext } : {}),
    ...(spec.task.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.task.workflow_dispatch_policy } : {}),
    ...(boardRules.length
      ? {
          board_data_rules: boardRules.map(r => ({
            id: r.id,
            name: r.name,
            path_prefix: r.path_prefix,
            allowed_extensions: r.allowed_extensions,
            allow_overwrite: r.allow_overwrite,
            max_file_bytes: r.max_file_bytes,
            trigger_extensions: r.trigger_extensions,
          })),
        }
      : {}),
  };

  const taskPayload: Record<string, unknown> = {
    generic: true,
    request: goal,
    contract,
    trigger: triggerContext,
    event_trigger_id: triggerId,
    ...(reviewEndpoint ? { intent: 'review' } : {}),
    ...(target ? { target } : {}),
    ...(spec.task.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.task.workflow_dispatch_policy } : {}),
    ...(spec.task.board_data_rule_ids?.length ? { board_data_rule_ids: spec.task.board_data_rule_ids } : {}),
    ...(spec.task.file_issues !== undefined ? { file_issues: spec.task.file_issues } : {}),
    ...(spec.task.executor_role ? { executor_role: spec.task.executor_role } : {}),
  };

  const taskId = randomId();
  const nowIso = new Date(input.nowMs).toISOString();
  if (!await insertTask(store, {
    id: taskId, repository_id: projectId, kind: 'task.request', status: 'queued', summary, unique_key: uniqueKey,
    input: await storedInput(store, taskPayload, projectId),
    ...(target?.type === 'pr' ? { object_number: target.number } : {}),
    head_sha: headSha, source_delivery_id: input.deliveryId,
    created_at: nowIso, updated_at: nowIso,
  }, { ignoreConflict: true })) {
    // Unreachable while the trigger's row lock is held (the unique key was free above); kept as the insert's contract.
    return { createdTaskId: null, status: 'created', reason: 'duplicate_task_key' };
  }
  const records = new TaskRecords(store);
  await records.contract(taskId, contract as any);
  await updateTask(store, taskId, { input: await storedInput(store, { ...taskPayload, contract: (await records.get(taskId)).contract }, projectId) });
  await setGrant(store, { id: taskId, repository_id: projectId }, initialWrites, `service:${row.actor_id}`, `event_trigger:${triggerId}`);
  await sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
    VALUES (${taskId}, ${String(row.actor_id)}, ${String(row.tenant_id)}, ${projectId}, 'tasks.write')`;
  await captureTaskConfiguration(store, taskId);
  await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
    type: 'queued',
    repository_id: projectId,
    trigger_id: triggerId,
    trigger_name: spec.name,
    event: input.eventType,
    detail: `事件触发器「${spec.name}」命中 ${input.eventType}，已排队创建 AI 分析任务…`,
  }), nowIso);

  await recordTriggerRun(store, {
    triggerId,
    projectId,
    dedupKey: input.dedupKey,
    eventType: input.eventType,
    deliveryId: input.deliveryId,
    taskId,
    status: 'created',
    reason: input.scriptEval?.scriptContext
      ? `script_${String(input.scriptEval.scriptContext.decision)}:${String(input.scriptEval.scriptContext.reason ?? '')}`
      : null,
    facts: effectiveFacts,
    nowMs: input.nowMs,
    script: scriptMeta,
  });
  await sql`UPDATE project_event_triggers SET last_triggered_at=${input.nowMs} WHERE id=${triggerId}`;
  store.audit(`service:${row.actor_id}`, 'event_trigger.fired', `${triggerId} -> task:${taskId} (${input.dedupKey})`, projectId);
  await store.pg.afterCommit(notifyEngine);
  return { createdTaskId: taskId, status: 'created', reason: null };
}

function matchWebhookTrigger(
  spec: EventTriggerSpec,
  event: string,
  payload: Json,
  scheduleGuardFallback: ScheduleGuardFallbackMatch | null = null,
  resolvedJobMeta: ResolvedWorkflowJobMetadata | null = null,
  normalized: NormalizedWebhookContext | null = null,
): { dedupKey: string; facts: Record<string, unknown> } | null {
  if (spec.event !== event) return null;
  const p = payload as any;
  const action = normalized ? (normalized.action ?? '') : (typeof p?.action === 'string' ? p.action.toLowerCase() : '');
  const wantedAction = spec.filters.action || 'completed';
  if (action !== wantedAction) return null;

  if (event === 'workflow_run') {
    const run = p?.workflow_run;
    if (!run || typeof run !== 'object') return null;
    const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;
    const wfName = normalized ? (normalized.workflow_name ?? '') : String(wf?.name || run.name || '');
    const wfPath = normalized ? (normalized.workflow_path ?? '') : String(wf?.path || run.path || '');
    const branch = normalized ? (normalized.branch ?? '') : String(run.head_branch || '');
    const conclusion = normalized ? (normalized.conclusion ?? '') : (typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : '');
    const triggerEvent = normalized ? (normalized.trigger_event ?? '') : (typeof run.event === 'string' ? run.event.toLowerCase() : '');

    if (spec.filters.workflow && !matchesWorkflowPattern(wfName, wfPath, spec.filters.workflow)) return null;
    if (spec.filters.branch && !matchesBranchPattern(branch, spec.filters.branch)) return null;
    if (spec.filters.conclusions?.length && (!conclusion || !spec.filters.conclusions.includes(conclusion))) return null;
    if (spec.filters.trigger_events?.length) {
      const eventMatched = Boolean(triggerEvent && spec.filters.trigger_events.includes(triggerEvent));
      const fallbackMatchesSchedule = Boolean(
        scheduleGuardFallback
        && triggerEvent === 'workflow_dispatch'
        && spec.filters.trigger_events.includes('schedule'),
      );
      if (!eventMatched && !fallbackMatchesSchedule) return null;
    }

    const runId = normalized?.run_id ?? Number(run.id);
    if (!Number.isSafeInteger(runId) || runId < 1) return null;
    const attempt = Number.isSafeInteger(Number(run.run_attempt)) && Number(run.run_attempt) >= 1 ? Number(run.run_attempt) : 1;
    const pullRequests = Array.isArray(run.pull_requests)
      ? run.pull_requests
          .filter((pr: any) => pr && Number.isSafeInteger(Number(pr.number)) && Number(pr.number) >= 1)
          .slice(0, 10)
          .map((pr: any) => ({
            number: Number(pr.number),
            ...(typeof pr.head?.sha === 'string' ? { head_sha: pr.head.sha } : {}),
            ...(typeof pr.base?.ref === 'string' ? { base_ref: pr.base.ref } : {}),
          }))
      : [];
    const prNumber = pullRequests[0]?.number ?? null;
    return {
      dedupKey: `workflow_run:${runId}:${attempt}`,
      facts: {
        event: 'workflow_run',
        action,
        workflow: wfName || wfPath || null,
        workflow_name: wfName || null,
        workflow_path: wfPath || null,
        display_title: normalized?.display_title ?? (typeof run.display_title === 'string' && run.display_title.trim()
          ? run.display_title.trim()
          : (wfName || wfPath || null)),
        run_name: normalized?.run_name ?? (typeof run.name === 'string' && run.name.trim() ? run.name.trim() : (wfName || null)),
        workflow_id: run.workflow_id ?? wf?.id ?? null,
        run_id: runId,
        run_number: run.run_number ?? null,
        run_attempt: attempt,
        branch: branch || null,
        head_sha: normalized?.head_sha ?? (typeof run.head_sha === 'string' ? run.head_sha : null),
        pr_number: prNumber,
        ...(pullRequests.length ? { pull_requests: pullRequests } : {}),
        conclusion: conclusion || null,
        trigger_event: triggerEvent || null,
        ...(scheduleGuardFallback
          ? {
              schedule_guard_fallback: true,
              schedule_guard_dispatch_id: scheduleGuardFallback.dispatch_id,
              schedule_guard_cycle_key: scheduleGuardFallback.cycle_key,
            }
          : {}),
        html_url: typeof run.html_url === 'string' ? run.html_url : null,
        created_at: typeof run.created_at === 'string' ? run.created_at : null,
        updated_at: typeof run.updated_at === 'string' ? run.updated_at : null,
        actor: normalized?.actor ?? (run.triggering_actor?.login ?? run.actor?.login ?? p?.sender?.login ?? null),
      },
    };
  }

  if (event === 'workflow_job') {
    const job = p?.workflow_job;
    if (!job || typeof job !== 'object') return null;
    const wfName = normalized ? (normalized.workflow_name ?? '') : String(job.workflow_name || p?.workflow?.name || resolvedJobMeta?.workflow_name || '');
    const wfPath = normalized ? (normalized.workflow_path ?? '') : String(p?.workflow?.path || resolvedJobMeta?.workflow_path || '');
    const jobName = normalized ? (normalized.job_name ?? '') : String(job.name || '');
    const branch = normalized ? (normalized.branch ?? '') : String(job.head_branch || '');
    const conclusion = normalized ? (normalized.conclusion ?? '') : (typeof job.conclusion === 'string' ? job.conclusion.toLowerCase() : '');

    if (spec.filters.workflow && !matchesWorkflowPattern(wfName, wfPath, spec.filters.workflow)) return null;
    if (spec.filters.job_name && !matchesBranchPattern(jobName.toLowerCase(), spec.filters.job_name.toLowerCase())) return null;
    if (spec.filters.branch && !matchesBranchPattern(branch, spec.filters.branch)) return null;
    if (spec.filters.conclusions?.length && (!conclusion || !spec.filters.conclusions.includes(conclusion))) return null;

    const jobId = normalized?.job_id ?? Number(job.id);
    if (!Number.isSafeInteger(jobId) || jobId < 1) return null;
    const runId = normalized?.run_id ?? (Number.isSafeInteger(Number(job.run_id)) && Number(job.run_id) > 0 ? Number(job.run_id) : null);
    const triggerEvent = normalized?.trigger_event ?? resolvedJobMeta?.trigger_event ?? null;
    return {
      dedupKey: `workflow_job:${jobId}`,
      facts: {
        event: 'workflow_job',
        action,
        workflow: wfName || wfPath || null,
        workflow_path: wfPath || null,
        job_id: jobId,
        job_name: jobName || null,
        run_id: runId,
        branch: branch || null,
        head_sha: normalized?.head_sha ?? (typeof job.head_sha === 'string' ? job.head_sha : null),
        pr_number: resolvedJobMeta?.pr_number ?? null,
        conclusion: conclusion || null,
        ...(triggerEvent ? { trigger_event: triggerEvent } : {}),
        ...(scheduleGuardFallback
          ? {
              schedule_guard_fallback: true,
              schedule_guard_dispatch_id: scheduleGuardFallback.dispatch_id,
              schedule_guard_cycle_key: scheduleGuardFallback.cycle_key,
            }
          : {}),
        html_url: typeof job.html_url === 'string' ? job.html_url : null,
        started_at: typeof job.started_at === 'string' ? job.started_at : null,
        completed_at: typeof job.completed_at === 'string' ? job.completed_at : null,
        runner_name: typeof job.runner_name === 'string' ? job.runner_name : null,
      },
    };
  }

  return null;
}

export interface EvaluateTriggersResult {
  matched: number;
  createdTaskIds: string[];
  skipped: Array<{ triggerId: string; status: EventTriggerRunStatus; reason: string | null }>;
}

/**
 * Evaluates active project event triggers for an accepted GitHub webhook delivery
 * (`workflow_run` or `workflow_job`), before the delivery's own transaction: the tasks it creates commit in PostgreSQL,
 * and a retried delivery finds them again by trigger and dedup key.
 */
export async function evaluateWebhookEventTriggers(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: { now?: number; normalized?: NormalizedWebhookContext | null } = {},
): Promise<EvaluateTriggersResult> {
  const result: EvaluateTriggersResult = { matched: 0, createdTaskIds: [], skipped: [] };
  if (event !== 'workflow_run' && event !== 'workflow_job') return result;
  const nowMs = options.now ?? Date.now();
  const normalized = options.normalized ?? null;
  if (event === 'workflow_run' && !normalized) {
    await recordWorkflowRunMetadata(store, repositoryId, event, payload, nowMs);
  }

  const rows = await activeTriggers(store, repositoryId, event);
  if (!rows.length) return result;

  const payloadObj = payload as any;
  const webhookRunIdRaw = event === 'workflow_run' ? payloadObj?.workflow_run?.id : payloadObj?.workflow_job?.run_id;
  const webhookRunId = normalized?.run_id ?? (Number.isSafeInteger(Number(webhookRunIdRaw)) && Number(webhookRunIdRaw) > 0
    ? Number(webhookRunIdRaw)
    : null);
  const scheduleGuardFallback = normalized?.enriched
    ? normalized.scheduleGuardFallback
    : await findScheduleGuardFallbackByRunId(store, repositoryId, webhookRunId);
  const resolvedJobMeta = event === 'workflow_job'
    ? (normalized?.enriched ? normalized.resolvedJobMeta : await resolveWorkflowJobMetadata(store, repositoryId, payload))
    : null;

  // Resolve bot-dispatched status once per webhook delivery (and backfill run_id if correlated).
  let botMatch: Promise<BotDispatchMatch> | null = null;
  const getBotMatch = (): Promise<BotDispatchMatch> => {
    if (scheduleGuardFallback) return Promise.resolve(null);
    if (normalized?.botDispatchResolved) return Promise.resolve(normalized.botDispatch);
    botMatch ??= matchBotDispatchedWebhook(store, repositoryId, event, payload, nowMs, { resolvedJobMeta });
    return botMatch;
  };
  const match = (spec: EventTriggerSpec) => matchWebhookTrigger(spec, event, payload, scheduleGuardFallback, resolvedJobMeta, normalized);

  // Each trigger fires in its own transaction (a delivery's webhook processing has none around this).
  for (const { row, spec } of rows) {
    const hit = match(spec);
    if (!hit) continue;
    // Resolved before the trigger's lock is taken; inside it only a spec that changed meanwhile asks again.
    const botInfo = spec.guardrails.exclude_bot_dispatched ? await getBotMatch() : null;
    const scriptEval = botInfo
      ? null
      : await evaluateTriggerScriptOutsideLock(store, row, spec, hit, {
          eventType: event,
          nowMs,
          botDispatched: Boolean(botInfo),
          raw: payload,
        });
    const outcome = await fireSingleTrigger(store, String(row.id), {
      eventType: event,
      deliveryId,
      match,
      bot: locked => locked.guardrails.exclude_bot_dispatched ? getBotMatch() : null,
      scriptEval,
      nowMs,
    });
    collectOutcome(result, String(row.id), outcome);
  }
  return result;
}

/** A project's enabled active triggers for an event, oldest first so that concurrent evaluations lock them in one order. */
async function activeTriggers(store: Store, projectId: string, eventType: string): Promise<Array<{ row: Row; spec: EventTriggerSpec }>> {
  const rows = await oldSql(store.pg).all(
    "SELECT * FROM project_event_triggers WHERE project_id=? AND state='active' AND event_type=? ORDER BY created_at ASC, id ASC",
    projectId,
    eventType,
  );
  const triggers: Array<{ row: Row; spec: EventTriggerSpec }> = [];
  for (const row of rows) {
    try {
      const spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
      if (spec.enabled) triggers.push({ row, spec });
    } catch { /* an unreadable spec never fires */ }
  }
  return triggers;
}

function collectOutcome(result: EvaluateTriggersResult, triggerId: string, outcome: FireOutcome | null): void {
  if (!outcome) return;
  result.matched++;
  if (outcome.createdTaskId) {
    result.createdTaskIds.push(outcome.createdTaskId);
  } else if (outcome.status !== 'created') {
    result.skipped.push({ triggerId, status: outcome.status, reason: outcome.reason });
  }
}

/**
 * Evaluates active `board_data.uploaded` project event triggers when data is written via
 * GitHub Actions OIDC ingest or an authorized task's `write_board_data`.
 */
export async function evaluateBoardDataUploadedTriggers(
  store: Store,
  notice: BoardDataUploadedTriggerEvent,
): Promise<EvaluateTriggersResult> {
  const result: EvaluateTriggersResult = { matched: 0, createdTaskIds: [], skipped: [] };
  const rows = await activeTriggers(store, notice.repository_id, 'board_data.uploaded');
  if (!rows.length) return result;

  const pathMatchesPrefix = (p: string, prefix: string): boolean => p === prefix || p.startsWith(`${prefix}/`);
  const facts: Record<string, unknown> = {
    event: 'board_data.uploaded',
    upload_id: notice.upload_id,
    source: notice.source,
    rule_id: notice.rule_id,
    rule_name: notice.rule_name,
    paths: notice.paths,
    total_bytes: notice.total_bytes,
    sha256: notice.sha256,
    ...(notice.task_id ? { source_task_id: notice.task_id } : {}),
    ...(notice.workflow_ref ? { workflow_ref: notice.workflow_ref } : {}),
    ...(notice.git_ref ? { git_ref: notice.git_ref } : {}),
    ...(notice.commit_sha ? { head_sha: notice.commit_sha } : {}),
    ...(notice.event_name ? { trigger_event: notice.event_name } : {}),
    ...(notice.run_id ? { run_id: Number(notice.run_id) || notice.run_id } : {}),
    ...(notice.run_attempt ? { run_attempt: Number(notice.run_attempt) || notice.run_attempt } : {}),
    ...(notice.actor ? { actor: notice.actor } : {}),
  };
  const match = (spec: EventTriggerSpec): TriggerHit | null => {
    const sources = spec.filters.sources?.length ? spec.filters.sources : ['oidc'];
    if (!sources.includes(notice.source)) return null;
    if (spec.filters.rule_ids?.length && !spec.filters.rule_ids.includes(notice.rule_id)) return null;
    if (spec.filters.path_prefix && !notice.paths.some(p => pathMatchesPrefix(p, spec.filters.path_prefix!))) return null;
    return { dedupKey: `board_data:${notice.upload_id}`, facts };
  };

  // Inside the caller's transaction (the upload's receipt) each trigger is a savepoint of it, so the tasks commit with
  // the upload that caused them.
  for (const { row, spec } of rows) {
    const hit = match(spec);
    if (!hit) continue;
    const triggerId = String(row.id);
    // Hard anti-self-recursion: a task created by trigger X writing board data NEVER re-triggers X.
    const selfTriggered = Boolean(notice.source_trigger_id && notice.source_trigger_id === triggerId);
    const scriptEval = selfTriggered
      ? null
      : await evaluateTriggerScriptOutsideLock(store, row, spec, hit, {
          eventType: 'board_data.uploaded',
          nowMs: notice.created_at_ms,
        });
    const outcome = await fireSingleTrigger(store, triggerId, {
      eventType: 'board_data.uploaded',
      deliveryId: null,
      match,
      bot: () => selfTriggered
        ? { dispatch_id: notice.upload_id, task_id: notice.task_id ?? null, trigger_id: notice.source_trigger_id ?? null, matched_by: 'self_trigger' }
        : null,
      scriptEval,
      nowMs: notice.created_at_ms,
    });
    collectOutcome(result, triggerId, outcome);
  }
  return result;
}
