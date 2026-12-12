import type { Store } from '../storage/database.js';
import type { ScheduleService } from '../schedules/service.js';
import { recordEvent, type Decision, type DispatchContext } from './store.js';
import {
  activeCaretakingTask,
  CARETAKING_ADAPTER_ID,
  CARETAKING_MANUAL_EVENT_TYPE,
  registerCaretakingDispatchHook,
} from '../caretaking/dispatch.js';
import { getCaretakingSettings } from '../caretaking/storage.js';

export const scheduledCheck = 'manager.check';

/** A due plan runs while the project is enabled (#1122: work-type switches are retired). */
export async function scheduleGateOpen(store: Store, projectId: string, _plan?: string) {
  return (await store.pg.sql`SELECT 1 FROM policies WHERE repository_id=${projectId} AND enabled=1`).length > 0;
}

/**
 * A due check is a dispatch event the project's Manager decides on. The event commits with its occurrence, in the
 * occurrence's PostgreSQL transaction (W7): a check that commits has its event, one that rolls back has none.
 */
export function registerScheduledChecks(schedules: ScheduleService) {
  registerCaretakingDispatchHook();
  schedules.register(scheduledCheck, {
    capability: 'tasks.write',
    async dispatch(trigger, actor, guard) {
      guard();
      const params = (trigger.parameters ?? {}) as Record<string, unknown>;
      const mode = params.mode === 'overview_caretaking' ? 'overview_caretaking' : 'default';
      const instruction = String(params.instruction ?? '').trim().slice(0, 4000);
      const file_issues = typeof params.file_issues === 'boolean' ? Boolean(params.file_issues) : undefined;

      if (mode === 'overview_caretaking') {
        registerCaretakingDispatchHook();
        if (!(await getCaretakingSettings(schedules.store, trigger.project_id)).enabled) {
          return { run_id: trigger.run_id, state: 'cancelled' };
        }
        // Pure local short transaction: zero remote GitHub requests; deduplicate if an active run is already queued/running.
        const active = await activeCaretakingTask(schedules.store, trigger.project_id);
        await recordEvent(schedules.store, {
          repositoryId: trigger.project_id,
          key: `${trigger.project_id}:schedule.due:${trigger.occurrence_id}`,
          type: 'schedule.due',
          source: 'schedule',
          summary: `定时仓库概览评估到期${instruction ? '：' + instruction.slice(0, 100) : ''}`,
          facts: {
            ...(trigger.schedule_id ? { schedule_id: trigger.schedule_id } : {}),
            occurrence_id: trigger.occurrence_id,
            logical_at: new Date(trigger.logical_at).toISOString(),
            mode: 'overview_caretaking',
            instruction: instruction || null,
          },
          options: [
            {
              id: 'caretaking',
              work: CARETAKING_ADAPTER_ID,
              title: '仓库概览评估',
              default: true,
              hook: CARETAKING_ADAPTER_ID,
              ref: {
                repository_id: trigger.project_id,
                trigger_source: 'schedule',
                schedule_id: trigger.schedule_id ?? null,
                occurrence_id: trigger.occurrence_id,
                created_by: actor.principal_id,
              },
              spec: {
                type: 'event',
                kind: CARETAKING_ADAPTER_ID,
                taskKind: 'task.request',
                writes: [],
                key: active?.key ?? trigger.occurrence_id,
                sha: '',
                input: {
                  trigger_source: 'schedule',
                  schedule_id: trigger.schedule_id ?? null,
                  occurrence_id: trigger.occurrence_id,
                  created_by: actor.principal_id,
                  ...(instruction ? { instruction } : {}),
                },
                summary: `仓库概览评估${instruction ? '：' + instruction.slice(0, 100) : ''}`,
              },
            },
          ],
        }, true);
        return { run_id: trigger.run_id, state: 'succeeded' };
      }

      await recordEvent(schedules.store, {
        repositoryId: trigger.project_id,
        key: `${trigger.project_id}:schedule.due:${trigger.occurrence_id}`,
        type: 'schedule.due',
        source: 'schedule',
        summary: `定时检查到期${instruction ? '：' + instruction.slice(0, 100) : ''}`,
        facts: {
          ...(trigger.schedule_id ? { schedule_id: trigger.schedule_id } : {}),
          occurrence_id: trigger.occurrence_id,
          logical_at: new Date(trigger.logical_at).toISOString(),
          instruction: instruction || null,
          ...(file_issues !== undefined ? { file_issues } : {}),
        },
        options: [
          {
            id: 'check',
            work: 'task.request',
            title: '定时检查',
            default: Boolean(instruction),
            spec: {
              type: 'request',
              key: trigger.occurrence_id,
              request: instruction || '按 Manager 提示词对本项目执行定时检查，只报告发现。',
              principal: { principal_id: actor.principal_id, tenant_id: trigger.tenant_id },
              ...(file_issues !== undefined ? { file_issues } : {}),
            },
          },
        ],
      }, true);
      return { run_id: trigger.run_id, state: 'succeeded' };
    },
  });
}

export function scheduledCheckDecision(context: DispatchContext): Decision | null {
  const type = String(context.event.type);
  if (type !== 'schedule.due' && type !== CARETAKING_MANUAL_EVENT_TYPE) return null;
  const chosen = context.options.filter(option => option.default);
  if (!chosen.length) return null;
  if (type === CARETAKING_MANUAL_EVENT_TYPE) {
    return { decision: 'create', option_ids: chosen.map(option => option.id), reason: '手动或助手发起仓库概览评估，按规则直接入队执行。', model: 'rule' };
  }
  const isCaretaking = chosen.some(option => option.work === CARETAKING_ADAPTER_ID);
  return {
    decision: 'create',
    option_ids: chosen.map(option => option.id),
    reason: isCaretaking ? '定时仓库概览评估到期，按规则直接入队执行。' : '到期检查已写明内容，按计划发起定时检查。',
    model: 'rule',
  };
}
