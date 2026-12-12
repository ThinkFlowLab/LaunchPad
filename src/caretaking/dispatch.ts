import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { readTask } from '../tasks/repo/tasks.js';
import { fail, randomId } from '../core/security.js';
import { recordEvent, registerPostgresDispatchHook } from '../dispatch/store.js';
import { eventTaskActive } from '../tasks/event-adapters.js';
import {
  ensureRunForTask,
  getActiveCaretakingRun,
  getCaretakingRunByTask,
  getCaretakingSettings,
  markCaretakingRunEnded,
} from './storage.js';
import type { CaretakingRunRow, CaretakingTriggerSource } from './types.js';

export const CARETAKING_ADAPTER_ID = 'caretaking.evaluate' as const;
export const CARETAKING_MANUAL_EVENT_TYPE = 'caretaking.manual' as const;

export interface ActiveCaretakingTask {
  run: CaretakingRunRow;
  task: Row;
  /** The dedupe key suffix used in `tasks.unique_key` (`<repo>:caretaking.evaluate:<key>`). */
  key: string;
}

/** The dedupe key of an active run's task, or null when that task is no longer active. */
function activeTaskKey(repositoryId: string, runId: string, task: Row | undefined): string | null {
  if (!task || !eventTaskActive(task)) return null;
  const prefix = `${repositoryId}:${CARETAKING_ADAPTER_ID}:`;
  const unique = String(task.unique_key ?? '');
  return unique.startsWith(prefix) ? unique.slice(prefix.length) : runId;
}

/**
 * The repository's active caretaking evaluation task, for a manual trigger to reuse rather than start a second one. A run
 * whose task already ended is reconciled here.
 */
export async function activeCaretakingTask(store: Store, repositoryId: string): Promise<ActiveCaretakingTask | null> {
  const run = await getActiveCaretakingRun(store, repositoryId);
  if (!run?.task_id) return null;
  const found = await readTask(store, run.task_id), task = found && String(found.repository_id) === repositoryId ? found as Row : undefined;
  const key = activeTaskKey(repositoryId, run.id, task);
  if (key === null) {
    await markCaretakingRunEnded(store, run.task_id, 'failed', 'task_not_active');
    return null;
  }
  return { run, task: task!, key };
}

export interface TriggerCaretakingResult {
  triggered: boolean;
  already_running: boolean;
  event_key: string | null;
  task_id: string | null;
  run: CaretakingRunRow | null;
}

/**
 * Triggers a manual or assistant-initiated repository overview caretaking evaluation via the unified
 * `recordEvent` -> deterministic rule decision -> `enqueueEventTask` -> `caretaking.evaluate` hook pipeline.
 */
export async function triggerCaretakingEvaluation(
  store: Store,
  repositoryId: string,
  options: {
    source?: Extract<CaretakingTriggerSource, 'manual' | 'assistant'>;
    actorId?: string | null;
    reason?: string | null;
    instruction?: string | null;
    key?: string;
  } = {},
): Promise<TriggerCaretakingResult> {
  registerCaretakingDispatchHook();
  const project = await oldSql(store.pg).get(`SELECT r.id, p.enabled FROM repositories r LEFT JOIN policies p ON p.repository_id=r.id
    WHERE r.id=?`, repositoryId);
  if (!project) return fail(404, 'repository_not_found');
  if (!project.enabled) return fail(409, 'project_disabled');
  const settings = await getCaretakingSettings(store, repositoryId);
  if (!settings.enabled) return fail(409, 'caretaking_disabled');

  const active = await activeCaretakingTask(store, repositoryId);
  if (active) {
    return {
      triggered: false,
      already_running: true,
      event_key: null,
      task_id: String(active.task.id),
      run: active.run,
    };
  }

  const triggerSource: Extract<CaretakingTriggerSource, 'manual' | 'assistant'> = options.source ?? 'manual';
  const taskKey = options.key?.trim() || `${triggerSource}:${randomId()}`;
  const eventKey = `${repositoryId}:${CARETAKING_MANUAL_EVENT_TYPE}:${taskKey}`;
  const reason = typeof options.reason === 'string' && options.reason.trim() ? options.reason.trim().slice(0, 500) : null;
  const instruction = typeof options.instruction === 'string' && options.instruction.trim() ? options.instruction.trim().slice(0, 4000) : null;
  const summary = triggerSource === 'assistant' ? '管理助手发起仓库概览评估' : '手动发起仓库概览评估';

  await recordEvent(store, {
    repositoryId,
    key: eventKey,
    type: CARETAKING_MANUAL_EVENT_TYPE,
    source: triggerSource,
    summary,
    facts: {
      trigger_source: triggerSource,
      ...(options.actorId ? { actor_id: options.actorId } : {}),
      ...(reason ? { reason } : {}),
    },
    options: [
      {
        id: 'caretaking',
        work: CARETAKING_ADAPTER_ID,
        title: '仓库概览评估',
        default: true,
        hook: CARETAKING_ADAPTER_ID,
        ref: {
          repository_id: repositoryId,
          trigger_source: triggerSource,
          created_by: options.actorId ?? null,
          key: eventKey,
        },
        spec: {
          type: 'event',
          kind: CARETAKING_ADAPTER_ID,
          taskKind: 'task.request',
          writes: [],
          key: taskKey,
          sha: '',
          input: {
            trigger_source: triggerSource,
            created_by: options.actorId ?? null,
            ...(reason ? { reason } : {}),
            ...(instruction ? { instruction } : {}),
          },
          summary,
        },
      },
    ],
  });

  // In synchronous test mode (`decideImmediately`) the task & run may already exist immediately; in async mode
  // the dispatcher picks up the rule-decided event on the next tick.
  const event = await oldSql(store.pg).get('SELECT result FROM dispatch_events WHERE event_key=?', eventKey);
  const createdTaskId = (() => {
    try { return JSON.parse(String(event?.result || '{}'))?.created?.[0] ?? null; } catch { return null; }
  })();
  const run = createdTaskId
    ? await getCaretakingRunByTask(store, String(createdTaskId))
    : await getActiveCaretakingRun(store, repositoryId);

  return {
    triggered: true,
    already_running: false,
    event_key: eventKey,
    task_id: createdTaskId ? String(createdTaskId) : (run?.task_id ?? null),
    run,
  };
}

let dispatchHookRegistered = false;

/**
 * Registers the `caretaking.evaluate` dispatch hook idempotently without executing cross-module side effects
 * during ESM module evaluation (avoiding initialization-order cycles with `dispatch/store` and `management/service`).
 * The hook runs in the transaction that delivers the decision's handoff, so the run row commits with its receipt.
 */
export function registerCaretakingDispatchHook(): void {
  if (dispatchHookRegistered) return;
  dispatchHookRegistered = true;
  registerPostgresDispatchHook(CARETAKING_ADAPTER_ID, async (store, action) => {
    // No pre-created run row exists when dispatch declines the event.
    if (action.kind !== 'created') return;
    const ref = action.ref as any;
    const triggerSource: CaretakingTriggerSource =
      ref?.trigger_source === 'schedule' || ref?.trigger_source === 'assistant' ? ref.trigger_source : 'manual';
    const createdBy = typeof ref?.created_by === 'string' && ref.created_by ? ref.created_by : null;
    // Idempotent: reuses an existing project_caretaking_runs row if this task was deduplicated from an active run.
    await ensureRunForTask(store, String(action.event.repository_id), action.taskId, { triggerSource, createdBy, status: 'queued' });
  });
}
