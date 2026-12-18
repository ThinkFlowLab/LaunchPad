import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import type { ActorContext } from '../identity/authorization.js';
import type { ManagementService } from '../management/service.js';
import type { ScheduleService } from '../schedules/service.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';
import { insertTask, readTask, updateTask } from '../tasks/repo/tasks.js';
import { insertTaskLog, storedInput } from '../storage/payloads.js';
import { TaskRecords } from '../tasks/service.js';
import { setGrant } from '../tasks/grants.js';
import { captureTaskConfiguration } from '../tasks/configuration.js';
import { defaultLimits } from '../schedules/types.js';
import { saveEventTrigger, controlEventTrigger } from '../triggers/service.js';
import {
  createBoardTaskDataRule,
  deleteBoardTaskDataRule,
  getBoardTaskDataRule,
  updateBoardTaskDataRule,
} from './task-data.js';
import {
  blockTypeLabel,
  deriveAiStepPrefix,
  findManagedBoardBlock,
  MANAGED_AI_STEP_DATA_EXTENSIONS,
  type ManagedBoardAiStep,
  type ManagedBoardDocument,
} from './managed-schema.js';
import type { ManagedBoardAiStepRuntimeStatus } from './managed-renderer.js';

export const MANAGED_BOARD_SCHEDULE_WORKFLOW = 'board.ai_step' as const;

const ACTIVE_TASK_STATUSES = new Set([
  'queued',
  'preparing',
  'running',
  'implementing',
  'validating',
  'publishing',
  'result_ready',
  'retry_wait',
  'waiting_coordination',
  'waiting_event',
  'waiting_pr_head',
]);

const SUCCEEDED_TASK_STATUSES = new Set(['succeeded', 'completed', 'pr_opened']);

interface StepBindingRow {
  repository_id: string;
  step_id: string;
  task_data_rule_id: string | null;
  schedule_id: string | null;
  event_trigger_id: string | null;
  last_task_id: string | null;
  last_status: 'idle' | 'queued' | 'running' | 'succeeded' | 'failed';
  last_triggered_at: number | null;
  last_completed_at: number | null;
  last_success_at: number | null;
  last_error: string | null;
  updated_at: string;
}

/**
 * Builds lightly-constrained, prompt-guided instructions for a managed board AI refresh step:
 * tells the AI what to analyze, which board blocks it refreshes, and where to write via `write_board_data`.
 */
export function buildManagedAiStepInstruction(step: ManagedBoardAiStep, doc: ManagedBoardDocument): string {
  const targetLines = step.target_block_ids.length
    ? step.target_block_ids.map(id => {
        const found = findManagedBoardBlock(doc, id);
        return found
          ? `- ${id} (${blockTypeLabel(found.block.type)}: ${found.meta.title})`
          : `- ${id}`;
      }).join('\n')
    : '- (board-wide analysis)';

  const isJson = step.output_path.toLowerCase().endsWith('.json');
  const formatHint = isJson
    ? 'Write a clean UTF-8 JSON object to the target path (recommended fields for ai_insight_card: { "headline": string, "updated_at": ISO-8601 string, "summary": string, "root_causes": [{ "title": string, "detail": string, "impact": string, "action": string, "evidence_links": [{ "label": string, "href": "https://..." }] }], "recommendations": string[] }). Adapt fields naturally if the bound block expects another shape.'
    : 'Write concise, well-structured Markdown/text in Simplified Chinese with clear headline, root causes, evidence links, and concrete next actions.';

  return [
    `Public Board AI Refresh Step: "${step.name}" (step_id: ${step.id})`,
    '',
    '1. What to analyze (administrator prompt):',
    step.prompt,
    '',
    '2. Target board blocks to refresh:',
    targetLines,
    '',
    `3. Where to write results ($BOARD_DATA_DIR target path): ${step.output_path}`,
    `Call write_board_data(path="${step.output_path}", content=...) to persist your analysis. ${formatHint}`,
    'Never include credentials, API keys, private keys, or cloud presigned URLs in the output. Rely on read-only repository/CI/board data tools only; do not attempt GitHub writes.',
  ].join('\n');
}

async function readStepBindings(store: Store, repositoryId: string): Promise<Map<string, StepBindingRow>> {
  const rows = await oldSql(store.pg).all(
    'SELECT * FROM public_board_managed_step_bindings WHERE repository_id=? ORDER BY step_id ASC',
    repositoryId,
  );
  const map = new Map<string, StepBindingRow>();
  for (const row of rows) {
    map.set(String(row.step_id), {
      repository_id: String(row.repository_id),
      step_id: String(row.step_id),
      task_data_rule_id: row.task_data_rule_id ? String(row.task_data_rule_id) : null,
      schedule_id: row.schedule_id ? String(row.schedule_id) : null,
      event_trigger_id: row.event_trigger_id ? String(row.event_trigger_id) : null,
      last_task_id: row.last_task_id ? String(row.last_task_id) : null,
      last_status: (['idle', 'queued', 'running', 'succeeded', 'failed'].includes(String(row.last_status))
        ? String(row.last_status)
        : 'idle') as StepBindingRow['last_status'],
      last_triggered_at: row.last_triggered_at != null ? Number(row.last_triggered_at) : null,
      last_completed_at: row.last_completed_at != null ? Number(row.last_completed_at) : null,
      last_success_at: row.last_success_at != null ? Number(row.last_success_at) : null,
      last_error: row.last_error ? String(row.last_error) : null,
      updated_at: String(row.updated_at || ''),
    });
  }
  return map;
}

async function deleteManagedScheduleIfPresent(
  store: Store,
  management: ManagementService | undefined,
  actor: ActorContext | undefined,
  repositoryId: string,
  scheduleId: string | null,
): Promise<void> {
  if (!scheduleId) return;
  const [row] = await store.pg.sql`SELECT id, state, revision FROM schedules WHERE id=${scheduleId} AND project_id=${repositoryId}`;
  if (!row || row.state === 'deleted') return;
  if (management && actor) {
    try {
      const expectedRev = await management.revision({ project_id: repositoryId });
      await management.submit(actor, {
        operation: 'schedule.delete',
        target: { project_id: repositoryId },
        arguments: { id: scheduleId, revision: Number(row.revision) },
        expected_revision: expectedRev,
        idempotency_key: `board-ai-step:del-sched:${scheduleId}:${Date.now()}:${randomId().slice(0, 8)}`,
        source_conversation: 'console:board-editor',
        source_message: actor.request_id,
      });
      return;
    } catch {
      // Fall back to marking deleted directly if management revision raced.
    }
  }
  await store.pg.sql`UPDATE schedules SET state='deleted', reason='managed_board_step_updated', revision=revision+1, updated_at=${Date.now()} WHERE id=${scheduleId} AND project_id=${repositoryId}`;
}

async function syncManagedSchedule(
  store: Store,
  management: ManagementService | undefined,
  actor: ActorContext | undefined,
  repositoryId: string,
  step: ManagedBoardAiStep,
  ruleId: string,
  instruction: string,
  existingScheduleId: string | null,
): Promise<string | null> {
  if (step.trigger.kind !== 'schedule' || !step.trigger.cron) {
    await deleteManagedScheduleIfPresent(store, management, actor, repositoryId, existingScheduleId);
    return null;
  }
  if (!management || !actor) {
    return existingScheduleId;
  }

  const existingRow = existingScheduleId
    ? (await store.pg.sql`SELECT id, state, revision, actor_id, owner_id, maintainer_id FROM schedules WHERE id=${existingScheduleId} AND project_id=${repositoryId}`)[0]
    : undefined;

  const basePlan = {
    name: `看板 AI 刷新 · ${step.name}`.slice(0, 120),
    kind: 'project' as const,
    actor_id: existingRow && existingRow.state !== 'deleted' ? String(existingRow.actor_id) : 'auto',
    owner_id: existingRow && existingRow.state !== 'deleted' ? String(existingRow.owner_id) : 'self',
    maintainer_id: 'self',
    workflow: MANAGED_BOARD_SCHEDULE_WORKFLOW,
    parameters: {
      step_id: step.id,
      step_name: step.name,
      output_path: step.output_path,
      task_data_rule_id: ruleId,
      instruction,
    },
    timezone: step.trigger.timezone || 'Asia/Shanghai',
    cron: step.trigger.cron,
    start_at: Date.now(),
    enabled: step.enabled,
    misfire: 'skip' as const,
    grace_ms: 600_000,
    limits: {
      ...defaultLimits,
      concurrency: 1,
      runs: step.trigger.max_runs_per_day,
    },
  };

  if (existingRow && existingRow.state !== 'deleted') {
    const expectedRev = await management.revision({ project_id: repositoryId });
    const receipt = await management.submit(actor, {
      operation: 'schedule.update',
      target: { project_id: repositoryId },
      arguments: { id: existingScheduleId, revision: Number(existingRow.revision), plan: basePlan },
      expected_revision: expectedRev,
      idempotency_key: `board-ai-step:upd-sched:${step.id}:${Date.now()}:${randomId().slice(0, 8)}`,
      source_conversation: 'console:board-editor',
      source_message: actor.request_id,
    });
    if (receipt.state !== 'succeeded') {
      const err = receipt.result as Record<string, unknown> | null;
      fail(Number(err?.http_status ?? 400), String(err?.error ?? 'managed_ai_step_schedule_failed'), typeof err?.field === 'string' ? err.field : undefined);
    }
    return existingScheduleId;
  }

  const expectedRev = await management.revision({ project_id: repositoryId });
  const receipt = await management.submit(actor, {
    operation: 'schedule.register',
    target: { project_id: repositoryId },
    arguments: { plan: basePlan },
    expected_revision: expectedRev,
    idempotency_key: `board-ai-step:reg-sched:${step.id}:${Date.now()}:${randomId().slice(0, 8)}`,
    source_conversation: 'console:board-editor',
    source_message: actor.request_id,
  });
  if (receipt.state !== 'succeeded') {
    const err = receipt.result as Record<string, unknown> | null;
    fail(Number(err?.http_status ?? 400), String(err?.error ?? 'managed_ai_step_schedule_failed'), typeof err?.field === 'string' ? err.field : undefined);
  }
  const result = receipt.result as Record<string, any> | null;
  return typeof result?.schedule?.id === 'string' ? result.schedule.id : (typeof result?.id === 'string' ? result.id : null);
}

async function deleteManagedEventTriggerIfPresent(
  store: Store,
  actor: ActorContext | undefined,
  repositoryId: string,
  triggerId: string | null,
): Promise<void> {
  if (!triggerId) return;
  const [row] = await store.pg.sql`SELECT id, state, revision FROM project_event_triggers WHERE id=${triggerId} AND project_id=${repositoryId}`;
  if (!row || row.state === 'deleted') return;
  if (actor) {
    try {
      await controlEventTrigger(store, actor, repositoryId, 'delete', triggerId, Number(row.revision));
      return;
    } catch {
      // Fall back to direct soft delete on race.
    }
  }
  await store.pg.sql`UPDATE project_event_triggers SET state='deleted', reason='managed_board_step_updated', revision=revision+1, updated_at=${Date.now()} WHERE id=${triggerId} AND project_id=${repositoryId}`;
}

async function syncManagedEventTrigger(
  store: Store,
  actor: ActorContext | undefined,
  repositoryId: string,
  step: ManagedBoardAiStep,
  ruleId: string,
  instruction: string,
  existingTriggerId: string | null,
): Promise<string | null> {
  const isEventKind = step.trigger.kind === 'workflow_run'
    || step.trigger.kind === 'workflow_job'
    || step.trigger.kind === 'board_data.uploaded';
  if (!isEventKind) {
    await deleteManagedEventTriggerIfPresent(store, actor, repositoryId, existingTriggerId);
    return null;
  }
  if (!actor) return existingTriggerId;

  let filters: Record<string, unknown>;
  if (step.trigger.kind === 'board_data.uploaded') {
    filters = {
      path_prefix: step.trigger.source_path_prefix,
      // Strict anti-self-recursion: board_data.uploaded AI steps only react to external OIDC uploads by default.
      sources: ['oidc'],
    };
  } else {
    filters = {
      action: 'completed',
      ...(step.trigger.workflow ? { workflow: step.trigger.workflow } : {}),
      ...(step.trigger.kind === 'workflow_job' && step.trigger.job_name ? { job_name: step.trigger.job_name } : {}),
      ...(step.trigger.branch ? { branch: step.trigger.branch } : {}),
      ...(step.trigger.conclusions?.length ? { conclusions: step.trigger.conclusions } : {}),
    };
  }

  let existingId: string | undefined;
  let existingRevision: number | undefined;
  if (existingTriggerId) {
    const [row] = await store.pg.sql`SELECT id, state, revision, event_type FROM project_event_triggers WHERE id=${existingTriggerId} AND project_id=${repositoryId}`;
    if (row && row.state !== 'deleted' && String(row.event_type) === step.trigger.kind) {
      existingId = String(row.id);
      existingRevision = Number(row.revision);
    } else if (row && row.state !== 'deleted') {
      await deleteManagedEventTriggerIfPresent(store, actor, repositoryId, existingTriggerId);
    }
  }

  const saved = await saveEventTrigger(store, actor, repositoryId, {
    ...(existingId ? { id: existingId, revision: existingRevision } : {}),
    name: `看板 AI 刷新 · ${step.name}`.slice(0, 120),
    enabled: step.enabled,
    event: step.trigger.kind,
    ...(!existingId ? { actor_id: 'auto', owner_id: 'self', maintainer_id: 'self' } : { maintainer_id: 'self' }),
    filters,
    guardrails: {
      exclude_bot_dispatched: true,
      cooldown_ms: step.trigger.cooldown_ms,
      max_runs_per_day: step.trigger.max_runs_per_day,
      concurrency: 1,
      overlap_policy: 'skip',
    },
    task: {
      instruction,
      summary_template: `看板 AI 刷新：${step.name}`.slice(0, 150),
      writes: ['board_data'],
      board_data_rule_ids: [ruleId],
    },
  });
  return saved.trigger.id;
}

/**
 * Reconciles all configured AI refresh steps of a managed board with their narrow `public_board_task_data_rules`,
 * optional `schedules`, and optional `project_event_triggers`, cleaning up removed steps cleanly.
 */
export async function reconcileManagedBoardAiSteps(
  store: Store,
  repositoryId: string,
  doc: ManagedBoardDocument,
  actorId: string,
  options: { actorContext?: ActorContext; management?: ManagementService } = {},
): Promise<void> {
  const existingBindings = await readStepBindings(store, repositoryId);
  const activeStepIds = new Set(doc.ai_steps.map(s => s.id));
  const nowIso = new Date().toISOString();

  // 1. Reconcile active / updated steps.
  for (const step of doc.ai_steps) {
    const prev = existingBindings.get(step.id);
    const prefix = deriveAiStepPrefix(step.output_path);
    const ruleName = `看板 AI 步骤 · ${step.name}`.slice(0, 80);
    let ruleId = prev?.task_data_rule_id ?? null;

    if (ruleId) {
      const existingRule = await getBoardTaskDataRule(store, repositoryId, ruleId);
      if (existingRule) {
        await updateBoardTaskDataRule(
          store,
          repositoryId,
          ruleId,
          {
            name: ruleName,
            enabled: step.enabled,
            path_prefix: prefix,
            allow_overwrite: true,
            allowed_extensions: [...MANAGED_AI_STEP_DATA_EXTENSIONS],
            max_file_bytes: 1024 * 1024,
          },
          actorId,
        );
      } else {
        ruleId = null;
      }
    }
    if (!ruleId) {
      const created = await createBoardTaskDataRule(
        store,
        repositoryId,
        {
          name: ruleName,
          enabled: step.enabled,
          path_prefix: prefix,
          allow_overwrite: true,
          allowed_extensions: [...MANAGED_AI_STEP_DATA_EXTENSIONS],
          max_file_bytes: 1024 * 1024,
        },
        actorId,
      );
      ruleId = created.id;
    }

    const instruction = buildManagedAiStepInstruction(step, doc);
    const scheduleId = await syncManagedSchedule(
      store,
      options.management,
      options.actorContext,
      repositoryId,
      step,
      ruleId,
      instruction,
      prev?.schedule_id ?? null,
    );
    const eventTriggerId = await syncManagedEventTrigger(
      store,
      options.actorContext,
      repositoryId,
      step,
      ruleId,
      instruction,
      prev?.event_trigger_id ?? null,
    );

    await store.pg.sql`INSERT INTO public_board_managed_step_bindings
        (repository_id, step_id, task_data_rule_id, schedule_id, event_trigger_id,
         last_task_id, last_status, last_triggered_at, last_completed_at, last_success_at, last_error, updated_at)
       VALUES (${repositoryId}, ${step.id}, ${ruleId}, ${scheduleId}, ${eventTriggerId},
               ${prev?.last_task_id ?? null}, ${prev?.last_status ?? 'idle'},
               ${prev?.last_triggered_at ?? null}, ${prev?.last_completed_at ?? null},
               ${prev?.last_success_at ?? null}, ${prev?.last_error ?? null}, ${nowIso})
       ON CONFLICT (repository_id, step_id) DO UPDATE SET
         task_data_rule_id = excluded.task_data_rule_id,
         schedule_id = excluded.schedule_id,
         event_trigger_id = excluded.event_trigger_id,
         updated_at = excluded.updated_at`;
  }

  // 2. Clean up removed steps and their managed rules / triggers / schedules.
  for (const [stepId, prev] of existingBindings.entries()) {
    if (activeStepIds.has(stepId)) continue;
    await deleteManagedScheduleIfPresent(store, options.management, options.actorContext, repositoryId, prev.schedule_id);
    await deleteManagedEventTriggerIfPresent(store, options.actorContext, repositoryId, prev.event_trigger_id);
    if (prev.task_data_rule_id) {
      await deleteBoardTaskDataRule(store, repositoryId, prev.task_data_rule_id, actorId).catch(() => {});
    }
    await store.pg.sql`DELETE FROM public_board_managed_step_bindings WHERE repository_id=${repositoryId} AND step_id=${stepId}`;
  }
}

export interface TriggerManagedAiStepResult {
  triggered: boolean;
  already_running: boolean;
  task_id: string;
  step_id: string;
  output_path: string;
}

/**
 * Enqueues a single narrow-permission (`writes: ['board_data']`) AI task for a managed board AI step.
 * Used both by manual "立即运行" and by the scheduled `'board.ai_step'` handler.
 */
export async function enqueueManagedBoardAiStepTask(
  store: Store,
  repositoryId: string,
  step: ManagedBoardAiStep,
  doc: ManagedBoardDocument,
  options: {
    actorId: string;
    principalId: string;
    tenantId: string;
    source: 'manual' | 'schedule';
    dedupKey?: string;
    scheduleId?: string;
    occurrenceId?: string;
    nowMs?: number;
    wakeEngine?: () => void;
  },
): Promise<TriggerManagedAiStepResult> {
  const nowMs = options.nowMs ?? Date.now();
  const bindings = await readStepBindings(store, repositoryId);
  let binding = bindings.get(step.id);

  // Check anti-overlap against currently active task for this step.
  if (binding?.last_task_id) {
    const existingTask = await readTask(store, binding.last_task_id);
    if (existingTask && ACTIVE_TASK_STATUSES.has(String(existingTask.status))) {
      return {
        triggered: false,
        already_running: true,
        task_id: String(existingTask.id),
        step_id: step.id,
        output_path: step.output_path,
      };
    }
  }

  // Ensure the narrow Task Board Data Rule exists and is enabled for this run.
  let ruleId = binding?.task_data_rule_id ?? null;
  let rule = ruleId ? await getBoardTaskDataRule(store, repositoryId, ruleId) : null;
  if (!rule) {
    const created = await createBoardTaskDataRule(
      store,
      repositoryId,
      {
        name: `看板 AI 步骤 · ${step.name}`.slice(0, 80),
        enabled: true,
        path_prefix: deriveAiStepPrefix(step.output_path),
        allow_overwrite: true,
        allowed_extensions: [...MANAGED_AI_STEP_DATA_EXTENSIONS],
        max_file_bytes: 1024 * 1024,
      },
      options.actorId,
    );
    rule = created;
    ruleId = created.id;
  } else if (!rule.enabled) {
    rule = await updateBoardTaskDataRule(store, repositoryId, rule.id, { enabled: true }, options.actorId);
  }

  const instruction = buildManagedAiStepInstruction(step, doc);
  const summary = `看板 AI 刷新：${step.name}`.slice(0, 150);
  const uniqueKey = options.dedupKey
    ? `${repositoryId}:board.ai_step:${step.id}:${options.dedupKey}`
    : `${repositoryId}:board.ai_step:${step.id}:${randomId().slice(0, 12)}`;

  const contract = {
    goal: instruction,
    scope: [`managed_board:${step.id}`, step.output_path],
    criteria: [
      `Analyze the requested metrics/anomalies and persist the result to "${step.output_path}" via write_board_data.`,
      'Do not include any credentials, private keys, or presigned URLs in the written board data.',
    ],
    endpoint: 'report',
    source: {
      type: 'managed_board_ai_step',
      step_id: step.id,
      step_name: step.name,
      trigger_source: options.source,
      ...(options.scheduleId ? { schedule_id: options.scheduleId } : {}),
    },
    completeness: 'explicit' as const,
  };

  const taskPayload: Record<string, unknown> = {
    generic: true,
    request: instruction,
    contract,
    board_data_rule_ids: [ruleId],
    managed_board_step_id: step.id,
    managed_board_output_path: step.output_path,
    trigger: {
      kind: 'managed_board_ai_step',
      source: options.source,
      step_id: step.id,
      step_name: step.name,
      output_path: step.output_path,
      target_block_ids: step.target_block_ids,
      ...(options.scheduleId ? { schedule_id: options.scheduleId } : {}),
      ...(options.occurrenceId ? { occurrence_id: options.occurrenceId } : {}),
    },
  };

  const taskId = randomId();
  const nowIso = new Date(nowMs).toISOString();
  const inserted = await insertTask(store, {
    id: taskId,
    repository_id: repositoryId,
    kind: 'task.request',
    status: 'queued',
    summary,
    unique_key: uniqueKey,
    input: await storedInput(store, taskPayload, repositoryId),
    head_sha: null,
    source_delivery_id: null,
    created_at: nowIso,
    updated_at: nowIso,
  }, { ignoreConflict: true });

  if (!inserted) {
    const [existing] = await store.pg.sql`SELECT id FROM tasks WHERE unique_key=${uniqueKey}`;
    return {
      triggered: false,
      already_running: true,
      task_id: String(existing?.id ?? taskId),
      step_id: step.id,
      output_path: step.output_path,
    };
  }

  const records = new TaskRecords(store);
  await records.contract(taskId, contract as any);
  await updateTask(store, taskId, {
    input: await storedInput(store, { ...taskPayload, contract: (await records.get(taskId)).contract }, repositoryId),
  });
  // Narrow write grant: strictly `board_data` ONLY — never widens GitHub write permissions.
  await setGrant(store, { id: taskId, repository_id: repositoryId }, ['board_data'], options.actorId, `managed_board_ai_step:${step.id}`);
  await store.pg.sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
    VALUES (${taskId}, ${options.principalId}, ${options.tenantId}, ${repositoryId}, 'tasks.write')`;
  await captureTaskConfiguration(store, taskId);
  await insertTaskLog(store, { id: taskId, repository_id: repositoryId }, JSON.stringify({
    type: 'queued',
    repository_id: repositoryId,
    step_id: step.id,
    step_name: step.name,
    output_path: step.output_path,
    detail: `看板 AI 刷新步骤「${step.name}」已排队执行，完成后将自动写入 ${step.output_path} 并刷新公开看板。`,
  }), nowIso);

  await store.pg.sql`INSERT INTO public_board_managed_step_bindings
      (repository_id, step_id, task_data_rule_id, schedule_id, event_trigger_id,
       last_task_id, last_status, last_triggered_at, last_completed_at, last_success_at, last_error, updated_at)
     VALUES (${repositoryId}, ${step.id}, ${ruleId}, ${binding?.schedule_id ?? null}, ${binding?.event_trigger_id ?? null},
             ${taskId}, 'queued', ${nowMs}, ${binding?.last_completed_at ?? null}, ${binding?.last_success_at ?? null}, NULL, ${nowIso})
     ON CONFLICT (repository_id, step_id) DO UPDATE SET
       task_data_rule_id = excluded.task_data_rule_id,
       last_task_id = excluded.last_task_id,
       last_status = 'queued',
       last_triggered_at = excluded.last_triggered_at,
       last_error = NULL,
       updated_at = excluded.updated_at`;

  store.audit(options.actorId, 'repository.board.managed_ai_step_run', `${repositoryId}/${step.id}:${taskId}`, repositoryId);
  options.wakeEngine?.();

  return {
    triggered: true,
    already_running: false,
    task_id: taskId,
    step_id: step.id,
    output_path: step.output_path,
  };
}

/**
 * Records a successful `write_board_data` write against any matching managed board AI step binding,
 * marking `last_status = 'succeeded'` and advancing `last_success_at` while preserving fault isolation.
 */
export async function recordManagedBoardAiStepWrite(
  store: Store,
  repositoryId: string,
  writtenPaths: readonly string[],
  taskId: string | null,
  nowMs = Date.now(),
): Promise<string[]> {
  if (!writtenPaths.length) return [];
  const [boardRow] = await store.pg.sql`SELECT draft_json, published_json FROM public_board_managed WHERE repository_id=${repositoryId}`;
  if (!boardRow) return [];
  const stepPaths = new Map<string, string>();
  for (const rawJson of [boardRow.draft_json, boardRow.published_json]) {
    if (typeof rawJson !== 'string' || !rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as { ai_steps?: Array<{ id?: string; output_path?: string }> };
      for (const s of parsed.ai_steps ?? []) {
        if (typeof s.id === 'string' && typeof s.output_path === 'string') {
          stepPaths.set(s.id, s.output_path);
        }
      }
    } catch { /* ignore */ }
  }
  const matched: string[] = [];
  const pathSet = new Set(writtenPaths);
  const nowIso = new Date(nowMs).toISOString();
  for (const [stepId, outPath] of stepPaths.entries()) {
    if (!pathSet.has(outPath)) continue;
    matched.push(stepId);
    await store.pg.sql`UPDATE public_board_managed_step_bindings
       SET last_status = 'succeeded',
           last_task_id = COALESCE(${taskId}, last_task_id),
           last_completed_at = ${nowMs},
           last_success_at = ${nowMs},
           last_error = NULL,
           updated_at = ${nowIso}
       WHERE repository_id = ${repositoryId} AND step_id = ${stepId}`;
  }
  return matched;
}

/**
 * Computes live runtime status of every configured AI refresh step by reconciling persisted bindings,
 * event-trigger latest runs, live `tasks` state, and actual `$BOARD_DATA_DIR` file mtime.
 */
export async function listManagedBoardAiStepStatuses(
  store: Store,
  repositoryId: string,
  steps: readonly ManagedBoardAiStep[],
  boardDirectory?: string | null,
): Promise<ManagedBoardAiStepRuntimeStatus[]> {
  if (!steps.length) return [];
  const bindings = await readStepBindings(store, repositoryId);
  const out: ManagedBoardAiStepRuntimeStatus[] = [];

  for (const step of steps) {
    const b = bindings.get(step.id);
    let taskId = b?.last_task_id ?? null;
    let status: ManagedBoardAiStepRuntimeStatus['status'] = b?.last_status ?? 'idle';
    let lastTriggeredAt = b?.last_triggered_at ?? null;
    let lastCompletedAt = b?.last_completed_at ?? null;
    let lastSuccessAt = b?.last_success_at ?? null;
    let lastError = b?.last_error ?? null;

    // Also inspect latest task launched by this step's managed event trigger if newer.
    if (b?.event_trigger_id) {
      const [latestRun] = await store.pg.sql`SELECT task_id, created_at_ms FROM project_event_trigger_runs
        WHERE trigger_id=${b.event_trigger_id} AND task_id IS NOT NULL
        ORDER BY created_at_ms DESC LIMIT 1`;
      if (latestRun?.task_id && (!lastTriggeredAt || Number(latestRun.created_at_ms) >= lastTriggeredAt)) {
        taskId = String(latestRun.task_id);
        lastTriggeredAt = Number(latestRun.created_at_ms);
      }
    }

    if (taskId) {
      const task = await readTask(store, taskId);
      if (task) {
        const ts = String(task.status);
        if (ts === 'queued') {
          status = 'queued';
          lastError = null;
        } else if (ACTIVE_TASK_STATUSES.has(ts)) {
          status = 'running';
          lastError = null;
        } else if (SUCCEEDED_TASK_STATUSES.has(ts)) {
          status = 'succeeded';
          const updatedMs = Date.parse(String(task.updated_at || ''));
          if (Number.isFinite(updatedMs)) {
            lastCompletedAt = Math.max(lastCompletedAt ?? 0, updatedMs);
            if (!lastSuccessAt) lastSuccessAt = updatedMs;
          }
          lastError = null;
        } else {
          // Failed / cancelled / stalled: preserve lastSuccessAt so the board keeps showing last-good analysis!
          status = 'failed';
          lastError = typeof task.error_code === 'string' && task.error_code ? task.error_code : ts;
          const updatedMs = Date.parse(String(task.updated_at || ''));
          if (Number.isFinite(updatedMs)) lastCompletedAt = Math.max(lastCompletedAt ?? 0, updatedMs);
        }
      }
    }

    let dataUpdatedAt: string | null = null;
    if (boardDirectory && step.output_path) {
      try {
        const full = join(boardDirectory, 'data', repositoryId, ...step.output_path.split('/'));
        const info = await stat(full);
        if (info.isFile()) {
          dataUpdatedAt = new Date(info.mtimeMs).toISOString();
          if (!lastSuccessAt) lastSuccessAt = Math.round(info.mtimeMs);
        }
      } catch { /* no file yet */ }
    }

    out.push({
      step_id: step.id,
      name: step.name,
      enabled: step.enabled,
      output_path: step.output_path,
      trigger_kind: step.trigger.kind,
      status,
      last_task_id: taskId,
      last_triggered_at: lastTriggeredAt,
      last_completed_at: lastCompletedAt,
      last_success_at: lastSuccessAt,
      last_error: lastError,
      data_updated_at: dataUpdatedAt,
    });
  }

  return out;
}

/** Registers the `'board.ai_step'` scheduled workflow handler on `ScheduleService`. */
export function registerManagedBoardScheduleHandler(
  schedules: ScheduleService,
  options: { wakeEngine?: () => void } = {},
): void {
  if (schedules.handlers.has(MANAGED_BOARD_SCHEDULE_WORKFLOW)) return;
  schedules.register(MANAGED_BOARD_SCHEDULE_WORKFLOW, {
    capability: 'tasks.write',
    async dispatch(trigger, actor, guard) {
      guard();
      const params = (trigger.parameters ?? {}) as Record<string, unknown>;
      const stepId = typeof params.step_id === 'string' ? params.step_id.trim().toLowerCase() : '';
      if (!stepId) return { run_id: trigger.run_id, state: 'cancelled' };

      const [boardRow] = await schedules.store.pg.sql`SELECT draft_json, published_json FROM public_board_managed WHERE repository_id=${trigger.project_id}`;
      if (!boardRow) return { run_id: trigger.run_id, state: 'cancelled' };

      const rawDoc = typeof boardRow.published_json === 'string' && boardRow.published_json
        ? boardRow.published_json
        : String(boardRow.draft_json);
      let doc: ManagedBoardDocument;
      try {
        doc = JSON.parse(rawDoc) as ManagedBoardDocument;
      } catch {
        return { run_id: trigger.run_id, state: 'failed' };
      }
      const step = (doc.ai_steps ?? []).find(s => s.id === stepId && s.enabled);
      if (!step) return { run_id: trigger.run_id, state: 'cancelled' };

      const enqueued = await enqueueManagedBoardAiStepTask(schedules.store, trigger.project_id, step, doc, {
        actorId: `service:${actor.principal_id}`,
        principalId: actor.principal_id,
        tenantId: trigger.tenant_id,
        source: 'schedule',
        dedupKey: trigger.occurrence_id,
        scheduleId: trigger.schedule_id,
        occurrenceId: trigger.occurrence_id,
        nowMs: trigger.logical_at,
      });

      return {
        run_id: enqueued.task_id || trigger.run_id,
        state: 'succeeded',
        committed: async () => {
          options.wakeEngine?.();
        },
      };
    },
  });
}

export function isHttpConflict(err: unknown): boolean {
  return err instanceof HttpError && err.status === 409;
}

export type ManagedStepBindingJson = Json;
