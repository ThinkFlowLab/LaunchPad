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
import { readRepository } from '../tasks/repo/reads.js';
import { TaskRecords } from '../tasks/service.js';
import { summarizeTaskTitle } from '../tasks/summary.js';
import { insertTaskLog, storedInput } from '../storage/payloads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { projectCeiling } from '../projects/ceiling.js';
import {
  capGrantTierByCeiling,
  permissionGrantFromWrites,
  permissionGrantToWrites,
  type GithubPermissionGrant,
  type GithubWriteGrantTier,
} from '../projects/permission-grant.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import type { PublicBoards } from '../public-board/service.js';
import { findObjectDevelopmentContinuation, recordEvent } from '../dispatch/store.js';
import {
  EVENT_TRIGGER_LIMITS,
  type BoardDataUploadedTriggerEvent,
  type EventTriggerActionMode,
  type EventTriggerRunStatus,
  type EventTriggerSpec,
} from './types.js';
import {
  buildEventEnvelopeSchema,
  describeAutomationScriptSdk,
  evaluateFilterScript,
  fromProjectTriggerFacts,
  recordAndEvaluateScriptErrorEscalation,
  resolveCanonicalEventType,
  runAutomationScript,
  type AutomationScriptHostHandlers,
  type AutomationScriptRuleContext,
  type AutomationScriptRunResult,
  type CanonicalEventEnvelope,
  type EventFilterResult,
  type NormalizedWebhookContext,
} from '../events/index.js';
import {
  recordWorkflowRunMetadata,
  resolveWorkflowJobMetadata,
  type ResolvedWorkflowJobMetadata,
} from './storage.js';
import { createAutomationScriptHostHandlers, readTriggerWriteReceipts } from './script-host.js';
import { reasonCodeOf, verifyTriggerExecutionActor } from './service.js';

// Only actively executing, queued, or engine-managed wait states count toward concurrency overlap.
const ACTIVE_TRIGGER_TASK_STATUSES =
  "('queued','preparing','running','implementing','validating','publishing','result_ready','retry_wait','waiting_coordination','waiting_event','waiting_pr_head')";

const BUDGET_COUNTED_RUN_STATUSES =
  "('created','script_done','script_escalated','script_failed_fallback','dispatched_ai')";

const SUPPORTED_WEBHOOK_TRIGGER_EVENTS = new Set(['workflow_run', 'workflow_job', 'status', 'check_run']);

let wakeEngineCallback: (() => void) | null = null;
export function onEventTriggerTaskCreated(cb: (() => void) | null): void {
  wakeEngineCallback = cb;
}
function notifyEngine(store: Store): void {
  if (wakeEngineCallback) store.pg.outside(() => queueMicrotask(() => wakeEngineCallback?.()));
}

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
  outcome?: 'done' | 'skip' | 'escalate' | 'error' | null;
  revision?: number | null;
  durationMs?: number | null;
  reason?: string | null;
  tags?: string[];
  errorCode?: string | null;
  errorLine?: number | null;
  errorFingerprint?: string | null;
}

function resolveSpecActionMode(row: Row, spec: EventTriggerSpec): EventTriggerActionMode {
  const raw = String(row.action_mode || spec.action_mode || 'task');
  if (raw === 'script' || raw === 'dispatch_ai' || raw === 'ignore') return raw;
  return 'task';
}

function resolveSpecPermissions(row: Row, spec: EventTriggerSpec): GithubPermissionGrant {
  if (spec.permissions) return spec.permissions;
  const rawTier = row.github_write_tier ? (String(row.github_write_tier) as GithubWriteGrantTier) : null;
  return permissionGrantFromWrites(spec.task?.writes ?? [], rawTier, 'issue');
}

/** Records a firing's outcome in the caller's transaction; false when the trigger already has a run for the event. */
export async function recordTriggerRun(
  store: Store,
  input: {
    triggerId: string;
    projectId: string;
    dedupKey: string;
    eventType: string;
    deliveryId: string | null;
    taskId: string | null;
    dispatchEventId?: string | null;
    actionMode?: EventTriggerActionMode | null;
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
       action_mode, script_decision, script_outcome, script_revision, script_duration_ms, dispatch_event_id,
       script_reason, script_tags, script_error_code, script_error_line, script_error_fingerprint,
       facts_json, day, created_at_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    input.actionMode ?? null,
    s?.decision ?? null,
    s?.outcome ?? null,
    s?.revision ?? null,
    s?.durationMs ?? null,
    input.dispatchEventId ?? null,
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
  fallbackPrefix?: string,
): string {
  if (!fallbackPrefix && spec.task?.summary_template) {
    const rendered = spec.task.summary_template.replace(/\{([a-z_]+)\}/g, (_m, key) => {
      const val = facts[key];
      return val === undefined || val === null ? '' : String(val);
    }).trim();
    if (rendered) return summarizeTaskTitle(rendered, 160);
  }
  const tag = fallbackPrefix ? `[${spec.name} · ${fallbackPrefix}]` : `[${spec.name}]`;
  if (facts.event === 'workflow_run') {
    const wf = facts.workflow || facts.workflow_path || 'workflow';
    const prTag = Number.isSafeInteger(Number(facts.pr_number)) && Number(facts.pr_number) >= 1 ? ` PR #${Number(facts.pr_number)}` : '';
    const branch = !prTag && facts.branch ? `@${facts.branch}` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    const run = facts.run_id ? ` #${facts.run_id}` : '';
    return summarizeTaskTitle(`${tag}${prTag} ${wf}${branch}${run}${concl}`, 160);
  }
  if (facts.event === 'workflow_job') {
    const job = facts.job_name || 'job';
    const prTag = Number.isSafeInteger(Number(facts.pr_number)) && Number(facts.pr_number) >= 1 ? ` PR #${Number(facts.pr_number)}` : '';
    const wf = facts.workflow ? `${facts.workflow} / ` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    return summarizeTaskTitle(`${tag}${prTag} ${wf}${job}${concl}`, 160);
  }
  if (facts.event === 'status') {
    const ctx = facts.context || 'status';
    const st = facts.state ? ` (${facts.state})` : '';
    const shaShort = typeof facts.head_sha === 'string' ? ` ${facts.head_sha.slice(0, 8)}` : '';
    return summarizeTaskTitle(`${tag} ${ctx}${st}${shaShort}`, 160);
  }
  if (facts.event === 'check_run') {
    const name = facts.check_name || 'check_run';
    const prTag = Number.isSafeInteger(Number(facts.pr_number)) && Number(facts.pr_number) >= 1 ? ` PR #${Number(facts.pr_number)}` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    return summarizeTaskTitle(`${tag}${prTag} ${name}${concl}`, 160);
  }
  const firstPath = Array.isArray(facts.paths) && facts.paths.length ? String(facts.paths[0]) : '';
  return summarizeTaskTitle(`${tag} ${firstPath || spec.task?.instruction || 'event'}`, 160);
}

function buildTriggerCriteria(
  writes: readonly string[],
  reviewEndpoint = false,
  developmentEndpoint = false,
  hasScriptEscalation = false,
): string[] {
  const criteria: string[] = [
    'Analyze the triggering event facts using verified logs, artifacts, and repository evidence.',
  ];
  if (hasScriptEscalation) {
    criteria.push('This event was escalated by filter_script (decision="unknown" or "error"): handle the event normally AND include a concise suggested filter_script refinement in your report based on trigger.filter_script_context (do not auto-mutate trigger configuration from untrusted event input).');
  }
  if (writes.includes('workflow_dispatch')) {
    criteria.push('Use dispatch_workflow (within allowed_workflows and max_dispatches) and subscribe_event (waiting_event) instead of polling when triggering and waiting for rerun verification.');
  }
  if (writes.includes('board_data')) {
    criteria.push('Publish structured, secret-free diagnostic results via write_board_data to the authorized path_prefix when ready.');
  }
  if (developmentEndpoint) {
    criteria.push('Implement the required fix, pass verification, push to a bot/* branch via push_bot_branch, and open/update the bot pull request via github_write.');
  } else if (reviewEndpoint) {
    criteria.push('Publish the Pull Request review via post_review (updating the PR check run).');
  } else {
    criteria.push('Finish with a concise verified report via submit_report.');
  }
  return criteria;
}

async function activeTriggerTaskCount(store: Store, triggerId: string): Promise<number> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT count(*)::int AS count FROM project_event_trigger_runs r JOIN tasks t ON t.id = r.task_id
    WHERE r.trigger_id = ${triggerId} AND r.status IN ('created','script_escalated','script_failed_fallback')
      AND r.task_id IS NOT NULL AND t.status IN ${sql.unsafe(ACTIVE_TRIGGER_TASK_STATUSES)}`;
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
  if (spec.task?.target_mode === 'pull_request') {
    if (!resolvedPrNumber) return undefined;
    return { type: 'pr', number: resolvedPrNumber, ...(headSha ? { ref: headSha } : {}) };
  }
  const configured = spec.task?.target_branch;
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

async function fireSingleTrigger(
  store: Store,
  triggerId: string,
  input: {
    eventType: string;
    deliveryId: string | null;
    match: (spec: EventTriggerSpec) => TriggerHit | null;
    bot: (spec: EventTriggerSpec) => Promise<BotDispatchMatch> | BotDispatchMatch;
    scriptEval?: TriggerScriptEvaluation | null;
    actionScriptOutcome?: {
      envelope: CanonicalEventEnvelope;
      scriptRevision: number;
      result: AutomationScriptRunResult;
    } | null;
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
      actionScriptOutcome: input.actionScriptOutcome ?? null,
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
    actionScriptOutcome: {
      envelope: CanonicalEventEnvelope;
      scriptRevision: number;
      result: AutomationScriptRunResult;
    } | null;
    nowMs: number;
  },
): Promise<FireOutcome> {
  const triggerId = String(row.id);
  const projectId = String(row.project_id);
  const actionMode = resolveSpecActionMode(row, spec);
  const permissions = resolveSpecPermissions(row, spec);
  const day = Math.floor(input.nowMs / 86_400_000);
  const scriptMeta = input.scriptEval?.meta ?? null;

  const skip = async (status: EventTriggerRunStatus, reason: string, extraScript?: TriggerScriptMetadata | null): Promise<FireOutcome> => {
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      actionMode,
      status,
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
      script: extraScript ?? scriptMeta,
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

  // 2. Anti-self-recursion guardrail.
  if (input.botDispatchMatch && (input.botDispatchMatch.matched_by === 'self_trigger' || spec.guardrails.exclude_bot_dispatched)) {
    return skip('skipped_bot_dispatched', `bot_dispatched:${input.botDispatchMatch.dispatch_id} (${input.botDispatchMatch.matched_by})`);
  }

  // 2b. Four-state filter_script gate.
  if (input.scriptEval && !input.scriptEval.proceed && input.scriptEval.skipStatus) {
    return skip(input.scriptEval.skipStatus, input.scriptEval.skipReason ?? input.scriptEval.skipStatus);
  }

  // Exit 1: action_mode === 'ignore' (zero LLM, zero task, zero budget consumed).
  if (actionMode === 'ignore') {
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      actionMode,
      status: 'ignored',
      reason: 'rule_action_mode_ignore',
      facts: input.facts,
      nowMs: input.nowMs,
      script: scriptMeta,
    });
    return { createdTaskId: null, status: 'ignored', reason: 'rule_action_mode_ignore' };
  }

  // 3. Re-verify project enabled + service principal delegation live.
  try {
    await verifyTriggerExecutionActor(store, row, spec);
  } catch (err) {
    const code = reasonCodeOf(err);
    return skip(code === 'event_trigger_project_disabled' ? 'skipped_disabled' : 'skipped_auth', code);
  }

  // 4. Cooldown guardrail.
  const lastAt = row.last_triggered_at != null ? Number(row.last_triggered_at) : 0;
  if (lastAt > 0 && spec.guardrails.cooldown_ms > 0 && input.nowMs - lastAt < spec.guardrails.cooldown_ms) {
    const remainingMs = spec.guardrails.cooldown_ms - (input.nowMs - lastAt);
    return skip('skipped_cooldown', `cooldown_active (${Math.ceil(remainingMs / 1000)}s remaining)`);
  }

  // 5. Daily budget guardrail.
  const [budget] = await sql`SELECT count(*)::int AS count FROM project_event_trigger_runs
    WHERE trigger_id=${triggerId} AND day=${day} AND status IN ${sql.unsafe(BUDGET_COUNTED_RUN_STATUSES)}`;
  const usedToday = Number(budget?.count ?? 0);
  if (usedToday >= spec.guardrails.max_runs_per_day) {
    return skip('skipped_budget', `daily_budget_exhausted (${usedToday}/${spec.guardrails.max_runs_per_day})`);
  }

  const headSha = typeof input.facts.head_sha === 'string' && /^[a-f0-9]{40}$/i.test(input.facts.head_sha)
    ? input.facts.head_sha
    : null;

  // Exit 2: action_mode === 'dispatch_ai' (hand off to persistent Object Manager dispatch_events).
  if (actionMode === 'dispatch_ai') {
    const resolvedPr = await resolveAssociatedPrNumber(store, projectId, input.facts, headSha);
    const eventKey = `event_trigger:${triggerId}:${input.dedupKey}`;
    const summary = renderSummary(spec, input.facts);
    await recordEvent(
      store,
      {
        repositoryId: projectId,
        key: eventKey,
        type: `event_trigger.${input.eventType}`,
        source: 'event_trigger',
        summary,
        facts: {
          ...input.facts,
          trigger_id: triggerId,
          trigger_name: spec.name,
          ...(spec.dispatch_ai?.instruction ? { instruction: spec.dispatch_ai.instruction } : {}),
        } as Json,
        object: resolvedPr ? { type: 'pr', number: resolvedPr } : null,
        delivery: input.deliveryId,
        options: [
          {
            id: 'task',
            work: 'task.request',
            title: spec.name,
            spec: { type: 'generic' },
          },
        ],
      },
      true,
    );
    const [dispatchedRow] = await sql`SELECT id FROM dispatch_events WHERE event_key=${eventKey} LIMIT 1`;
    const dispatchEventId = dispatchedRow ? String(dispatchedRow.id) : null;
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      dispatchEventId,
      actionMode,
      status: 'dispatched_ai',
      reason: dispatchEventId ? `dispatch_event:${dispatchEventId}` : 'dispatched_ai',
      facts: input.facts,
      nowMs: input.nowMs,
      script: scriptMeta,
    });
    await sql`UPDATE project_event_triggers SET last_triggered_at=${input.nowMs} WHERE id=${triggerId}`;
    store.audit(`service:${row.actor_id}`, 'event_trigger.dispatched_ai', `${triggerId} -> ${dispatchEventId ?? eventKey}`, projectId);
    return { createdTaskId: null, status: 'dispatched_ai', reason: dispatchEventId ? `dispatch_event:${dispatchEventId}` : 'dispatched_ai' };
  }

  // Exit 3: action_mode === 'script' (QuickJS deterministic script + direct dev fallback on error/escalate).
  if (actionMode === 'script' && input.actionScriptOutcome) {
    const { envelope, scriptRevision, result: scriptRes } = input.actionScriptOutcome;
    const actionMeta: TriggerScriptMetadata = {
      ...(scriptMeta ?? {}),
      outcome: scriptRes.outcome,
      revision: scriptRevision,
      durationMs: scriptRes.duration_ms,
      reason: scriptRes.outcome === 'done' ? (scriptRes.summary ?? null) : (scriptRes.reason ?? null),
      errorCode: scriptRes.error_code ?? null,
      errorLine: scriptRes.line ?? null,
      errorFingerprint: scriptRes.fingerprint ?? null,
    };

    if (scriptRes.outcome === 'done') {
      await recordTriggerRun(store, {
        triggerId,
        projectId,
        dedupKey: input.dedupKey,
        eventType: input.eventType,
        deliveryId: input.deliveryId,
        taskId: null,
        actionMode,
        status: 'script_done',
        reason: scriptRes.summary ?? 'done',
        facts: input.facts,
        nowMs: input.nowMs,
        script: actionMeta,
      });
      await sql`UPDATE project_event_triggers SET last_triggered_at=${input.nowMs} WHERE id=${triggerId}`;
      store.audit(`service:${row.actor_id}`, 'event_trigger.script_done', `${triggerId}@v${scriptRevision} (${input.dedupKey})`, projectId);
      return { createdTaskId: null, status: 'script_done', reason: scriptRes.summary ?? 'done' };
    }

    if (scriptRes.outcome === 'skip') {
      await recordTriggerRun(store, {
        triggerId,
        projectId,
        dedupKey: input.dedupKey,
        eventType: input.eventType,
        deliveryId: input.deliveryId,
        taskId: null,
        actionMode,
        status: 'script_skipped',
        reason: scriptRes.reason ?? 'skip',
        facts: input.facts,
        nowMs: input.nowMs,
        script: actionMeta,
      });
      return { createdTaskId: null, status: 'script_skipped', reason: scriptRes.reason ?? 'skip' };
    }

    // Script failed ('error') or explicitly returned 'escalate':
    // Error path runs fingerprint folding + daily circuit breaker before creating fallback task.
    if (scriptRes.outcome === 'error') {
      const fingerprint = scriptRes.fingerprint || `${scriptRes.error_code ?? 'runtime_error'}:${scriptRes.line ?? 0}`;
      const escalation = await recordAndEvaluateScriptErrorEscalation(store, {
        scope_kind: 'project_trigger',
        scope_id: triggerId,
        day,
        fingerprint,
        error_code: scriptRes.error_code ?? 'runtime_error',
        error_line: scriptRes.line ?? null,
        sample_reason: scriptRes.reason ?? 'script error',
        max_escalations_per_day: spec.max_script_error_escalations_per_day ?? EVENT_TRIGGER_LIMITS.default_script_error_escalations_per_day,
        now_ms: input.nowMs,
      });
      if (escalation.action === 'fold') {
        return skip('skipped_script_error_folded', `script_error_folded:${scriptRes.reason ?? fingerprint}`, actionMeta);
      }
      if (escalation.action === 'circuit_open') {
        if (escalation.first_trip) {
          store.audit(`service:${row.actor_id}`, 'event_trigger.script_circuit_open', `${triggerId}:${fingerprint}`, projectId);
        }
        return skip('skipped_script_error_circuit_open', `script_error_circuit_open:${scriptRes.reason ?? fingerprint}`, actionMeta);
      }
    }

    // Check concurrency overlap before creating fallback dev task.
    const activeCount = await activeTriggerTaskCount(store, triggerId);
    if (activeCount >= spec.guardrails.concurrency && spec.guardrails.overlap_policy === 'skip') {
      return skip('skipped_overlap', `concurrency_busy (${activeCount}/${spec.guardrails.concurrency})`, actionMeta);
    }

    const uniqueKey = `${projectId}:event_trigger:${triggerId}:${input.dedupKey}`;
    const [known] = await sql`SELECT id FROM tasks WHERE unique_key=${uniqueKey}`;
    if (known) {
      const status: EventTriggerRunStatus = scriptRes.outcome === 'escalate' ? 'script_escalated' : 'script_failed_fallback';
      await recordTriggerRun(store, {
        triggerId,
        projectId,
        dedupKey: input.dedupKey,
        eventType: input.eventType,
        deliveryId: input.deliveryId,
        taskId: String(known.id),
        actionMode,
        status,
        reason: 'duplicate_task_key',
        facts: input.facts,
        nowMs: input.nowMs,
        script: actionMeta,
      });
      return { createdTaskId: null, status, reason: 'duplicate_task_key' };
    }

    // Strict permission inheritance: NEVER widen beyond min(projectCeiling, rule.permissions)!
    const policy = await readPolicy(store, projectId);
    const ceiling = projectCeiling(store, projectId, policy);
    const inheritedTier = capGrantTierByCeiling(permissions.github_write_tier, ceiling);
    const inheritedGrant: GithubPermissionGrant = {
      github_write_tier: inheritedTier,
      capabilities: permissions.capabilities.filter(c => c !== 'pull_request' && !projectRefusal(store, projectId, c, policy)),
    };
    const inheritedWrites = permissionGrantToWrites(inheritedGrant).filter(w => !projectRefusal(store, projectId, w, policy));
    const writeReceipts = await readTriggerWriteReceipts(store, triggerId, input.dedupKey);
    const canonicalType = resolveCanonicalEventType(input.eventType);
    const fallbackRole = spec.script?.fallback_role || 'dev';
    const selfHealMode = spec.script?.self_heal_mode ?? 'auto_apply';

    const scriptFallbackContext = {
      kind: scriptRes.outcome === 'escalate' ? 'escalate' : 'error',
      rule_id: triggerId,
      rule_name: spec.name,
      script_revision: scriptRevision,
      self_heal_mode: selfHealMode,
      script_code: spec.script?.code ?? '',
      event: envelope,
      event_schema: canonicalType ? buildEventEnvelopeSchema(canonicalType) : null,
      script_sdk_contract: describeAutomationScriptSdk({ include_templates: false }),
      error_code: scriptRes.error_code ?? null,
      error_message: scriptRes.reason ?? null,
      error_line: scriptRes.line ?? null,
      error_column: scriptRes.column ?? null,
      error_stack: scriptRes.stack ?? null,
      error_fingerprint: scriptRes.fingerprint ?? null,
      hints: scriptRes.hints ?? null,
      logs: scriptRes.logs,
      reads_count: scriptRes.reads_count,
      writes_count: scriptRes.writes_count,
      write_receipts: writeReceipts,
      inherited_permissions: inheritedGrant,
    };

    const resolvedPrNumber = await resolveAssociatedPrNumber(store, projectId, input.facts, headSha);
    const effectiveFacts: Record<string, unknown> = resolvedPrNumber
      ? { ...input.facts, pr_number: resolvedPrNumber }
      : input.facts;
    const goal = scriptRes.outcome === 'escalate'
      ? `Deterministic automation script "${spec.name}" (v${scriptRevision}) escalated event ${input.dedupKey}: ${scriptRes.reason ?? 'manual/dev handling requested'}. First inspect script_fallback_context.write_receipts to avoid duplicating already-confirmed writes, complete the required handling within the inherited permissions, and if the script can handle this case deterministically in future runs, test and submit a fix via automation_script_assist.`
      : `Deterministic automation script "${spec.name}" (v${scriptRevision}) failed on event ${input.dedupKey} (${scriptRes.error_code ?? 'runtime_error'}${scriptRes.line ? ` at line ${scriptRes.line}` : ''}): ${scriptRes.reason ?? 'error'}. First inspect script_fallback_context.write_receipts to avoid duplicating already-confirmed writes, complete the intended handling within the inherited permissions, and repair the script via automation_script_assist (dry-run replay on the failed event + 7-day regression check required).`;
    const summary = renderSummary(spec, effectiveFacts, scriptRes.outcome === 'escalate' ? '脚本升级' : '脚本兜底');
    const contract = {
      goal,
      scope: [spec.name, `script_fallback:${triggerId}@v${scriptRevision}`],
      criteria: [
        'Inspect script_fallback_context.write_receipts before performing any GitHub write so already-sent writes are never duplicated.',
        'Complete the immediate handling for this triggering event strictly within the inherited permissions (never request or assume wider permissions).',
        ...(selfHealMode !== 'disabled'
          ? ['When the failure is caused by a deterministic script bug or unhandled edge case, verify and submit a fixed script via automation_script_assist (passing failed-event replay and 7-day historical dry-run).']
          : []),
        'Finish with a clear summary of actions taken and any script revision created via submit_report.',
      ],
      endpoint: 'report' as const,
      source: {
        type: 'event_trigger_script_fallback',
        trigger_id: triggerId,
        trigger_name: spec.name,
        event: input.eventType,
        script_revision: scriptRevision,
      },
      completeness: 'explicit' as const,
    };

    const boardRules = Array.isArray(spec.script?.board_data_rule_ids)
      ? (await Promise.all(spec.script!.board_data_rule_ids!.map(id => getBoardTaskDataRule(store, projectId, id))))
          .filter((r): r is NonNullable<typeof r> => Boolean(r && r.enabled))
      : [];
    const taskPayload: Record<string, unknown> = {
      generic: true,
      request: goal,
      contract,
      source_rule_id: triggerId,
      direct_executor_role: fallbackRole,
      script_fallback_context: scriptFallbackContext,
      trigger: {
        kind: 'event_trigger_script_fallback',
        trigger_id: triggerId,
        trigger_name: spec.name,
        ...effectiveFacts,
        ...(spec.script?.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.script.workflow_dispatch_policy } : {}),
        ...(boardRules.length ? { board_data_rules: boardRules.map(r => ({ id: r.id, name: r.name, path_prefix: r.path_prefix, allowed_extensions: r.allowed_extensions, allow_overwrite: r.allow_overwrite, max_file_bytes: r.max_file_bytes, trigger_extensions: r.trigger_extensions })) } : {}),
      },
      event_trigger_id: triggerId,
      ...(resolvedPrNumber ? { target: { type: 'pr', number: resolvedPrNumber, ...(headSha ? { ref: headSha } : {}) } } : {}),
      ...(spec.script?.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.script.workflow_dispatch_policy } : {}),
      ...(spec.script?.board_data_rule_ids?.length ? { board_data_rule_ids: spec.script.board_data_rule_ids } : {}),
      executor_role: fallbackRole,
    };

    const taskId = randomId();
    const nowIso = new Date(input.nowMs).toISOString();
    if (!await insertTask(store, {
      id: taskId,
      repository_id: projectId,
      kind: 'task.request',
      status: 'queued',
      summary,
      unique_key: uniqueKey,
      input: await storedInput(store, taskPayload, projectId),
      ...(resolvedPrNumber ? { object_number: resolvedPrNumber } : {}),
      head_sha: headSha,
      source_delivery_id: input.deliveryId,
      created_at: nowIso,
      updated_at: nowIso,
    }, { ignoreConflict: true })) {
      const status: EventTriggerRunStatus = scriptRes.outcome === 'escalate' ? 'script_escalated' : 'script_failed_fallback';
      return { createdTaskId: null, status, reason: 'duplicate_task_key' };
    }
    const records = new TaskRecords(store);
    await records.contract(taskId, contract as any);
    await updateTask(store, taskId, { input: await storedInput(store, { ...taskPayload, contract: (await records.get(taskId)).contract }, projectId) });
    await setGrant(
      store,
      { id: taskId, repository_id: projectId },
      inheritedWrites,
      `service:${row.actor_id}`,
      `event_trigger_script_fallback:${triggerId}`,
      { githubWriteTier: inheritedTier },
    );
    await sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
      VALUES (${taskId}, ${String(row.actor_id)}, ${String(row.tenant_id)}, ${projectId}, 'tasks.write')`;
    await captureTaskConfiguration(store, taskId);
    await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
      type: 'queued',
      repository_id: projectId,
      trigger_id: triggerId,
      trigger_name: spec.name,
      event: input.eventType,
      script_revision: scriptRevision,
      fallback_role: fallbackRole,
      detail: scriptRes.outcome === 'escalate'
        ? `确定性脚本「${spec.name}」v${scriptRevision} 主动 escalate，已直转 ${fallbackRole} 任务兜底…`
        : `确定性脚本「${spec.name}」v${scriptRevision} 执行失败（${scriptRes.error_code ?? 'error'}），已直转 ${fallbackRole} 任务兜底与自愈…`,
    }), nowIso);

    const runStatus: EventTriggerRunStatus = scriptRes.outcome === 'escalate' ? 'script_escalated' : 'script_failed_fallback';
    await recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId,
      actionMode,
      status: runStatus,
      reason: scriptRes.reason ?? runStatus,
      facts: effectiveFacts,
      nowMs: input.nowMs,
      script: actionMeta,
    });
    await sql`UPDATE project_event_triggers SET last_triggered_at=${input.nowMs} WHERE id=${triggerId}`;
    store.audit(`service:${row.actor_id}`, `event_trigger.${runStatus}`, `${triggerId}@v${scriptRevision} -> task:${taskId} (${input.dedupKey})`, projectId);
    await store.pg.afterCommit(() => notifyEngine(store));
    return { createdTaskId: taskId, status: runStatus, reason: scriptRes.reason ?? null };
  }

  if (actionMode === 'script') {
    return skip('skipped_disabled', 'missing_script_outcome');
  }

  // Exit 4: action_mode === 'task' (deterministic task creation with unified GithubPermissionGrant).
  if (!spec.task) {
    return skip('skipped_disabled', 'missing_task_config');
  }

  const policy = await readPolicy(store, projectId);
  const ceiling = projectCeiling(store, projectId, policy);
  const cappedTier = capGrantTierByCeiling(permissions.github_write_tier, ceiling);
  const effectiveGrant: GithubPermissionGrant = {
    github_write_tier: cappedTier,
    capabilities: permissions.capabilities.filter(c => !projectRefusal(store, projectId, c, policy)),
  };
  const initialWrites = permissionGrantToWrites(effectiveGrant).filter(w => !projectRefusal(store, projectId, w, policy));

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

  // Pull request protection & single active dev lock when pull_request capability is granted!
  // Checked before generic rule concurrency overlap so non-bot PRs and active object dev locks report exact reasons.
  if (initialWrites.includes('pull_request') && target?.type === 'pr') {
    const isOwnedBotPr = (await sql`SELECT 1 FROM bot_pull_requests WHERE repository_id=${projectId} AND number=${target.number}`).length > 0;
    if (!isOwnedBotPr) {
      return skip('skipped_auth', 'non_bot_pr_write_forbidden');
    }
    const existingDev = await findObjectDevelopmentContinuation(store, projectId, 'pr', target.number);
    if (existingDev) {
      return skip('skipped_dev_active', `${existingDev.code}:${existingDev.task.id}`);
    }
  }

  // 6. Concurrency / overlap guardrail.
  const activeCount = await activeTriggerTaskCount(store, triggerId);
  if (activeCount >= spec.guardrails.concurrency && spec.guardrails.overlap_policy === 'skip') {
    return skip('skipped_overlap', `concurrency_busy (${activeCount}/${spec.guardrails.concurrency})`);
  }

  // 7. Create generic task.request with structured trigger context & narrow unified write grants.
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
      actionMode,
      status: 'created',
      reason: 'duplicate_task_key',
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'created', reason: 'duplicate_task_key' };
  }

  const boardRules = Array.isArray(spec.task.board_data_rule_ids)
    ? (await Promise.all(spec.task.board_data_rule_ids.map(id => getBoardTaskDataRule(store, projectId, id))))
        .filter((r): r is NonNullable<typeof r> => Boolean(r && r.enabled))
    : [];

  const goal = spec.task.instruction;
  const summary = renderSummary(spec, effectiveFacts);
  const developmentEndpoint = initialWrites.includes('pull_request');
  const reviewEndpoint = !developmentEndpoint && target?.type === 'pr' && initialWrites.includes('review');

  const hasScriptEscalation = Boolean(input.scriptEval?.scriptContext);
  const contract = {
    goal,
    scope: [spec.name],
    criteria: buildTriggerCriteria(initialWrites, reviewEndpoint, developmentEndpoint, hasScriptEscalation),
    endpoint: developmentEndpoint ? 'reviewable_pull_request' : reviewEndpoint ? 'review' : 'report',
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
    ...(developmentEndpoint ? { intent: 'development' } : reviewEndpoint ? { intent: 'review' } : {}),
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
    return { createdTaskId: null, status: 'created', reason: 'duplicate_task_key' };
  }
  const records = new TaskRecords(store);
  await records.contract(taskId, contract as any);
  await updateTask(store, taskId, { input: await storedInput(store, { ...taskPayload, contract: (await records.get(taskId)).contract }, projectId) });
  await setGrant(
    store,
    { id: taskId, repository_id: projectId },
    initialWrites,
    `service:${row.actor_id}`,
    `event_trigger:${triggerId}`,
    { githubWriteTier: cappedTier },
  );
  await sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
    VALUES (${taskId}, ${String(row.actor_id)}, ${String(row.tenant_id)}, ${projectId}, 'tasks.write')`;
  await captureTaskConfiguration(store, taskId);
  await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
    type: 'queued',
    repository_id: projectId,
    trigger_id: triggerId,
    trigger_name: spec.name,
    event: input.eventType,
    detail: `事件触发器「${spec.name}」命中 ${input.eventType}，已排队创建任务…`,
  }), nowIso);

  await recordTriggerRun(store, {
    triggerId,
    projectId,
    dedupKey: input.dedupKey,
    eventType: input.eventType,
    deliveryId: input.deliveryId,
    taskId,
    actionMode,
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
  await store.pg.afterCommit(() => notifyEngine(store));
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

  if (event === 'status') {
    const rawState = normalized?.status_state ?? (typeof p?.state === 'string' ? p.state.trim().toLowerCase() : '');
    if (!rawState || !['pending', 'success', 'failure', 'error'].includes(rawState)) return null;
    const context = normalized?.status_context ?? (typeof p?.context === 'string' ? p.context.trim() : '');
    const branches: string[] = normalized?.status_branches?.length
      ? [...normalized.status_branches]
      : Array.isArray(p?.branches)
        ? p.branches.map((b: any) => (typeof b?.name === 'string' ? b.name.trim() : '')).filter(Boolean).slice(0, 20)
        : [];
    const sha = normalized?.head_sha ?? (typeof p?.sha === 'string' ? p.sha.trim() : null);

    if (spec.filters.context && !matchesBranchPattern(context.toLowerCase(), spec.filters.context.toLowerCase())) return null;
    const allowedStates = spec.filters.states?.length
      ? spec.filters.states
      : spec.filters.state
        ? [spec.filters.state]
        : [];
    if (allowedStates.length && !allowedStates.includes(rawState as any)) return null;
    if (spec.filters.branch && !branches.some(b => matchesBranchPattern(b, spec.filters.branch!))) return null;

    const statusId = normalized?.status_id ?? (Number.isSafeInteger(Number(p?.id)) && Number(p?.id) > 0 ? Number(p.id) : null);
    const dedupKey = statusId ? `status:${statusId}` : `status:${sha || 'na'}:${context || 'default'}:${rawState}`;
    return {
      dedupKey,
      facts: {
        event: 'status',
        status_id: statusId,
        context: context || null,
        state: rawState,
        conclusion: rawState,
        description: typeof p?.description === 'string' ? p.description.slice(0, 300) : null,
        sha,
        head_sha: sha,
        branch: branches[0] ?? null,
        branches,
        target_url: typeof p?.target_url === 'string' ? p.target_url : null,
        html_url: typeof p?.target_url === 'string' ? p.target_url : null,
        actor: normalized?.actor ?? (typeof p?.sender?.login === 'string' ? p.sender.login : null),
        created_at: typeof p?.created_at === 'string' ? p.created_at : null,
        updated_at: typeof p?.updated_at === 'string' ? p.updated_at : null,
      },
    };
  }

  const action = normalized ? (normalized.action ?? '') : (typeof p?.action === 'string' ? p.action.toLowerCase() : '');
  const wantedAction = spec.filters.action || 'completed';
  if (action !== wantedAction) return null;

  if (event === 'check_run') {
    const checkRun = p?.check_run;
    if (!checkRun || typeof checkRun !== 'object') return null;
    const checkRunId = normalized?.check_run_id ?? Number(checkRun.id);
    if (!Number.isSafeInteger(checkRunId) || checkRunId < 1) return null;
    const checkName = normalized?.check_name ?? String(checkRun.name || '');
    const branch = normalized?.branch ?? String(checkRun.check_suite?.head_branch || '');
    const conclusion = normalized?.conclusion ?? (typeof checkRun.conclusion === 'string' ? checkRun.conclusion.toLowerCase() : '');

    if (spec.filters.check_name && !matchesBranchPattern(checkName.toLowerCase(), spec.filters.check_name.toLowerCase())) return null;
    if (spec.filters.branch && !matchesBranchPattern(branch, spec.filters.branch)) return null;
    if (spec.filters.conclusions?.length && (!conclusion || !spec.filters.conclusions.includes(conclusion))) return null;

    const rawPrs = Array.isArray(checkRun.pull_requests) && checkRun.pull_requests.length
      ? checkRun.pull_requests
      : Array.isArray(checkRun.check_suite?.pull_requests)
        ? checkRun.check_suite.pull_requests
        : [];
    const pullRequests = rawPrs
      .filter((pr: any) => pr && Number.isSafeInteger(Number(pr.number)) && Number(pr.number) >= 1)
      .slice(0, 10)
      .map((pr: any) => ({
        number: Number(pr.number),
        ...(typeof pr.head?.sha === 'string' ? { head_sha: pr.head.sha } : {}),
        ...(typeof pr.base?.ref === 'string' ? { base_ref: pr.base.ref } : {}),
      }));
    const prNumber = pullRequests[0]?.number ?? null;
    return {
      dedupKey: `check_run:${checkRunId}`,
      facts: {
        event: 'check_run',
        action,
        check_run_id: checkRunId,
        run_id: checkRunId,
        check_name: checkName || null,
        check_conclusion: conclusion || null,
        status: typeof checkRun.status === 'string' ? checkRun.status.toLowerCase() : 'completed',
        conclusion: conclusion || null,
        branch: branch || null,
        head_sha: normalized?.head_sha ?? (typeof checkRun.head_sha === 'string' ? checkRun.head_sha : null),
        pr_number: prNumber,
        ...(pullRequests.length ? { pull_requests: pullRequests } : {}),
        html_url: typeof checkRun.html_url === 'string' ? checkRun.html_url : null,
        started_at: typeof checkRun.started_at === 'string' ? checkRun.started_at : null,
        completed_at: typeof checkRun.completed_at === 'string' ? checkRun.completed_at : null,
        actor: normalized?.actor ?? (typeof p?.sender?.login === 'string' ? p.sender.login : null),
      },
    };
  }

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
  settled?: boolean;
  settledRuleId?: string | null;
}

const NON_SETTLING_RUN_STATUSES = new Set<EventTriggerRunStatus>(['skipped_script', 'skipped_disabled']);

function isSettledTriggerOutcome(outcome: FireOutcome | null): boolean {
  return Boolean(outcome && !NON_SETTLING_RUN_STATUSES.has(outcome.status));
}

/**
 * True when a higher-priority unified automation rule already settled this `(run_id, run_attempt)`
 * (preventing duplicate fan-out into `actions.run_failed` from both webhook intake and the 10-min sweeper).
 */
export async function hasSettledWorkflowRunRule(
  store: Store,
  projectId: string,
  runId: number,
  runAttempt: number,
): Promise<{ settled: boolean; ruleId: string | null; status: string | null }> {
  const dedupKey = `workflow_run:${runId}:${runAttempt}`;
  const [row] = await store.pg.sql`
    SELECT trigger_id, status
      FROM project_event_trigger_runs
     WHERE project_id = ${projectId}
       AND dedup_key = ${dedupKey}
       AND status NOT IN ('skipped_script', 'skipped_disabled')
     ORDER BY created_at_ms DESC, id DESC
     LIMIT 1
  `;
  if (!row) return { settled: false, ruleId: null, status: null };
  return { settled: true, ruleId: String(row.trigger_id), status: String(row.status) };
}

/**
 * Executes a deterministic `action_mode="script"` automation rule for a dispatch event
 * (reusing the exact M1 QuickJS WASM sandbox, host SDK, direct dev fallback, write receipts, and circuit breaker).
 */
export async function executeDispatchScriptRule(
  store: Store,
  row: Row,
  spec: EventTriggerSpec,
  input: {
    eventType: string;
    dispatchEventId: string;
    deliveryId: string | null;
    facts: Record<string, unknown>;
    envelope?: CanonicalEventEnvelope;
    nowMs: number;
    options?: EvaluateTriggersOptions;
  },
): Promise<FireOutcome | null> {
  const triggerId = String(row.id);
  const dedupKey = `dispatch:${input.dispatchEventId}`;
  const hit: TriggerHit = { dedupKey, facts: input.facts };
  const outcome = await withTriggerScriptLock(store, triggerId, async () => {
    const actionScriptOutcome = await runActionScriptOutsideLock(store, row, spec, hit, {
      eventType: input.eventType,
      nowMs: input.nowMs,
      envelope: input.envelope,
      options: input.options,
    });
    // Always run fireSingleTrigger so dedup, auth, cooldown, and daily budget skips are recorded and returned
    // instead of returning null and silently falling through to lower-priority rules or Manager AI.
    return fireSingleTrigger(store, triggerId, {
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      match: () => hit,
      bot: () => null,
      scriptEval: null,
      actionScriptOutcome,
      nowMs: input.nowMs,
    });
  });
  if (outcome) {
    await store.pg.sql`
      UPDATE project_event_trigger_runs
         SET dispatch_event_id = ${input.dispatchEventId}
       WHERE trigger_id = ${triggerId}
         AND dedup_key = ${dedupKey}
         AND dispatch_event_id IS NULL
    `;
  }
  return outcome;
}

export interface EvaluateTriggersOptions {
  now?: number;
  normalized?: NormalizedWebhookContext | null;
  githubUrl?: string;
  boards?: PublicBoards;
  scriptHandlersFactory?: (input: {
    triggerId: string;
    scriptRevision: number;
    dedupKey: string;
    spec: EventTriggerSpec;
    permissions: GithubPermissionGrant;
    envelope: CanonicalEventEnvelope;
  }) => { handlers: AutomationScriptHostHandlers; dispose?: () => Promise<void> };
}

const triggerScriptLocks = new Map<string, Promise<void>>();

/**
 * Serializes `action_mode="script"` admission, QuickJS execution, and locked settlement per trigger
 * both within a process and across multiple control-plane processes without holding a database
 * transaction open while the script runs:
 * - An in-process per-trigger queue runs in front so concurrent CI shards in one process reserve at
 *   most one pool connection per trigger.
 * - A PostgreSQL session-level advisory lock (`pg_advisory_lock`) on that reserved connection enforces
 *   cross-process mutual exclusion until `fireSingleTrigger` commits `last_triggered_at` and the run row.
 */
async function withTriggerScriptLock<T>(store: Store, triggerId: string, fn: () => Promise<T>): Promise<T> {
  const dbName = String((store.pg.pool as any)?.options?.database ?? '');
  const key = `${dbName}:${triggerId}`;
  const prev = triggerScriptLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => current);
  triggerScriptLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    const advisoryKey = `trigger_script:${triggerId}`;
    const reserved = await store.pg.pool.reserve();
    let locked = false;
    try {
      await reserved`SELECT pg_advisory_lock(hashtextextended(${advisoryKey}, 0))`;
      locked = true;
      return await fn();
    } finally {
      if (locked) {
        await reserved`SELECT pg_advisory_unlock(hashtextextended(${advisoryKey}, 0))`.catch(() => {});
      }
      reserved.release();
    }
  } finally {
    release();
    if (triggerScriptLocks.get(key) === tail) {
      triggerScriptLocks.delete(key);
    }
  }
}

/**
 * Re-reads the trigger row and checks whether a deterministic action script should run (active, not
 * duplicate, authorized, not in cooldown/budget). Invoked inside `withTriggerScriptLock` without holding
 * a DB transaction open so skipped deliveries spend zero sandbox/API cost and concurrent shards always
 * observe the committed `last_triggered_at` and daily run count of earlier executions.
 */
async function shouldExecuteActionScript(
  store: Store,
  triggerId: string,
  dedupKey: string,
  nowMs: number,
): Promise<{ row: Row; spec: EventTriggerSpec } | null> {
  const row = await oldSql(store.pg).get('SELECT * FROM project_event_triggers WHERE id=?', triggerId);
  if (!row || row.state !== 'active') return null;
  let spec: EventTriggerSpec;
  try {
    spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
  } catch {
    return null;
  }
  if (!spec.enabled || resolveSpecActionMode(row, spec) !== 'script' || !spec.script?.code) {
    return null;
  }
  const [dup] = await store.pg.sql`SELECT 1 FROM project_event_trigger_runs WHERE trigger_id=${triggerId} AND dedup_key=${dedupKey} LIMIT 1`;
  if (dup) return null;
  try {
    await verifyTriggerExecutionActor(store, row, spec);
  } catch {
    return null;
  }
  const lastAt = row.last_triggered_at != null ? Number(row.last_triggered_at) : 0;
  if (lastAt > 0 && spec.guardrails.cooldown_ms > 0 && nowMs - lastAt < spec.guardrails.cooldown_ms) {
    return null;
  }
  const day = Math.floor(nowMs / 86_400_000);
  const [budget] = await store.pg.sql`SELECT count(*)::int AS count FROM project_event_trigger_runs
    WHERE trigger_id=${triggerId} AND day=${day} AND status IN ${store.pg.sql.unsafe(BUDGET_COUNTED_RUN_STATUSES)}`;
  if (Number(budget?.count ?? 0) >= spec.guardrails.max_runs_per_day) {
    return null;
  }
  return { row, spec };
}

async function runActionScriptOutsideLock(
  store: Store,
  row: Row,
  spec: EventTriggerSpec,
  hit: TriggerHit,
  input: {
    eventType: string;
    nowMs: number;
    botDispatched?: boolean;
    raw?: Json;
    envelope?: CanonicalEventEnvelope;
    options?: EvaluateTriggersOptions;
  },
): Promise<{ envelope: CanonicalEventEnvelope; scriptRevision: number; result: AutomationScriptRunResult } | null> {
  const actionMode = resolveSpecActionMode(row, spec);
  if (actionMode !== 'script' || !spec.script?.code) return null;
  const triggerId = String(row.id);
  const fresh = await shouldExecuteActionScript(store, triggerId, hit.dedupKey, input.nowMs);
  if (!fresh) return null;
  const freshRow = fresh.row;
  const freshSpec = fresh.spec;
  if (!freshSpec.script?.code) return null;

  const projectId = String(freshRow.project_id);
  const repository = (await readRepository(store, projectId)) ?? {
    id: projectId,
    full_name: String(store.directory.project(projectId)?.full_name ?? projectId),
    account_id: '',
  };
  const repositoryName = String(repository.full_name);
  const permissions = resolveSpecPermissions(freshRow, freshSpec);
  const scriptRevision = Math.max(1, Number(freshRow.script_revision || 1));

  const envelope = input.envelope ?? fromProjectTriggerFacts({
    project_id: projectId,
    repository: repositoryName,
    event_type: input.eventType,
    dedup_key: hit.dedupKey,
    facts: hit.facts,
    occurred_at_ms: input.nowMs,
    bot_dispatched: input.botDispatched,
    raw: input.raw,
    store,
  });

  const ruleContext: AutomationScriptRuleContext = {
    id: triggerId,
    name: freshSpec.name,
    revision: Number(freshRow.revision || 1),
    script_revision: scriptRevision,
    dry_run: false,
    project_id: projectId,
    repository: repositoryName,
    permissions,
  };

  const session = input.options?.scriptHandlersFactory
    ? input.options.scriptHandlersFactory({
        triggerId,
        scriptRevision,
        dedupKey: hit.dedupKey,
        spec: freshSpec,
        permissions,
        envelope,
      })
    : createAutomationScriptHostHandlers({
        store,
        repository,
        triggerId,
        scriptRevision,
        dedupKey: hit.dedupKey,
        spec: freshSpec,
        permissions,
        dryRun: false,
        githubUrl: input.options?.githubUrl,
        boards: input.options?.boards,
        now: () => input.nowMs,
      });

  try {
    const result = await runAutomationScript({
      script: freshSpec.script.code,
      envelope,
      rule: ruleContext,
      handlers: session.handlers,
      dryRun: false,
    });
    return { envelope, scriptRevision, result };
  } finally {
    await session.dispose?.().catch(() => {});
  }
}

/**
 * Evaluates active project event triggers for an accepted GitHub webhook delivery
 * (`workflow_run`, `workflow_job`, `status`, or `check_run`).
 */
export async function evaluateWebhookEventTriggers(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: EvaluateTriggersOptions = {},
): Promise<EvaluateTriggersResult> {
  const result: EvaluateTriggersResult = { matched: 0, createdTaskIds: [], skipped: [] };
  if (!SUPPORTED_WEBHOOK_TRIGGER_EVENTS.has(event)) return result;
  const nowMs = options.now ?? Date.now();
  const normalized = options.normalized ?? null;
  if (event === 'workflow_run' && !normalized) {
    await recordWorkflowRunMetadata(store, repositoryId, event, payload, nowMs);
  }

  const rows = await activeTriggers(store, repositoryId, event);
  if (!rows.length) return result;

  const isWorkflowEvent = event === 'workflow_run' || event === 'workflow_job';
  const payloadObj = payload as any;
  const webhookRunIdRaw = event === 'workflow_run' ? payloadObj?.workflow_run?.id : event === 'workflow_job' ? payloadObj?.workflow_job?.run_id : null;
  const webhookRunId = isWorkflowEvent
    ? (normalized?.run_id ?? (Number.isSafeInteger(Number(webhookRunIdRaw)) && Number(webhookRunIdRaw) > 0 ? Number(webhookRunIdRaw) : null))
    : null;
  const scheduleGuardFallback = isWorkflowEvent
    ? (normalized?.enriched ? normalized.scheduleGuardFallback : await findScheduleGuardFallbackByRunId(store, repositoryId, webhookRunId))
    : null;
  const resolvedJobMeta = event === 'workflow_job'
    ? (normalized?.enriched ? normalized.resolvedJobMeta : await resolveWorkflowJobMetadata(store, repositoryId, payload))
    : null;

  let botMatch: Promise<BotDispatchMatch> | null = null;
  const getBotMatch = (): Promise<BotDispatchMatch> => {
    if (!isWorkflowEvent || scheduleGuardFallback) return Promise.resolve(null);
    if (normalized?.botDispatchResolved) return Promise.resolve(normalized.botDispatch);
    botMatch ??= matchBotDispatchedWebhook(store, repositoryId, event, payload, nowMs, { resolvedJobMeta });
    return botMatch;
  };
  const match = (spec: EventTriggerSpec) => matchWebhookTrigger(spec, event, payload, scheduleGuardFallback, resolvedJobMeta, normalized);

  for (const { row, spec } of rows) {
    const hit = match(spec);
    if (!hit) continue;
    const triggerId = String(row.id);
    const botInfo = isWorkflowEvent && spec.guardrails.exclude_bot_dispatched ? await getBotMatch() : null;
    const scriptEval = botInfo
      ? null
      : await evaluateTriggerScriptOutsideLock(store, row, spec, hit, {
          eventType: event,
          nowMs,
          botDispatched: Boolean(botInfo),
          raw: payload,
        });
    const runTrigger = async () => {
      const actionScriptOutcome = (!botInfo && (!scriptEval || scriptEval.proceed))
        ? await runActionScriptOutsideLock(store, row, spec, hit, {
            eventType: event,
            nowMs,
            botDispatched: Boolean(botInfo),
            raw: payload,
            options,
          })
        : null;
      return fireSingleTrigger(store, triggerId, {
        eventType: event,
        deliveryId,
        match,
        bot: locked => (isWorkflowEvent && locked.guardrails.exclude_bot_dispatched ? getBotMatch() : null),
        scriptEval,
        actionScriptOutcome,
        nowMs,
      });
    };
    const outcome = resolveSpecActionMode(row, spec) === 'script'
      ? await withTriggerScriptLock(store, triggerId, runTrigger)
      : await runTrigger();
    collectOutcome(result, triggerId, outcome);
    if (isSettledTriggerOutcome(outcome)) {
      result.settled = true;
      result.settledRuleId ??= triggerId;
      const stopOnMatch = row.stop_on_match === undefined || row.stop_on_match === null
        ? (spec.stop_on_match !== false)
        : Boolean(row.stop_on_match);
      if (stopOnMatch) break;
    }
  }
  return result;
}

async function activeTriggers(store: Store, projectId: string, eventType: string): Promise<Array<{ row: Row; spec: EventTriggerSpec }>> {
  const rows = await oldSql(store.pg).all(
    "SELECT * FROM project_event_triggers WHERE project_id=? AND state='active' AND event_type=? ORDER BY priority ASC, created_at ASC, id ASC",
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
  options: EvaluateTriggersOptions = {},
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

  for (const { row, spec } of rows) {
    const hit = match(spec);
    if (!hit) continue;
    const triggerId = String(row.id);
    const selfTriggered = Boolean(notice.source_trigger_id && notice.source_trigger_id === triggerId);
    const scriptEval = selfTriggered
      ? null
      : await evaluateTriggerScriptOutsideLock(store, row, spec, hit, {
          eventType: 'board_data.uploaded',
          nowMs: notice.created_at_ms,
        });
    const runTrigger = async () => {
      const actionScriptOutcome = (!selfTriggered && (!scriptEval || scriptEval.proceed))
        ? await runActionScriptOutsideLock(store, row, spec, hit, {
            eventType: 'board_data.uploaded',
            nowMs: notice.created_at_ms,
            options,
          })
        : null;
      return fireSingleTrigger(store, triggerId, {
        eventType: 'board_data.uploaded',
        deliveryId: null,
        match,
        bot: () => selfTriggered
          ? { dispatch_id: notice.upload_id, task_id: notice.task_id ?? null, trigger_id: notice.source_trigger_id ?? null, matched_by: 'self_trigger' }
          : null,
        scriptEval,
        actionScriptOutcome,
        nowMs: notice.created_at_ms,
      });
    };
    const outcome = resolveSpecActionMode(row, spec) === 'script'
      ? await withTriggerScriptLock(store, triggerId, runTrigger)
      : await runTrigger();
    collectOutcome(result, triggerId, outcome);
    if (isSettledTriggerOutcome(outcome)) {
      result.settled = true;
      result.settledRuleId ??= triggerId;
      const stopOnMatch = row.stop_on_match === undefined || row.stop_on_match === null
        ? (spec.stop_on_match !== false)
        : Boolean(row.stop_on_match);
      if (stopOnMatch) break;
    }
  }
  return result;
}
