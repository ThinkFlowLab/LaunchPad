import { bool, obj, str } from '../management/catalog-base.js';
import { BOARD_DATA_LIMITS } from '../public-board/data.js';
import { EVENT_FILTER_LIMITS } from '../events/types.js';
import {
  EVENT_TRIGGER_ALLOWED_WRITES,
  EVENT_TRIGGER_BOARD_DATA_SOURCES,
  EVENT_TRIGGER_CONCLUSIONS,
  EVENT_TRIGGER_LIMITS,
  EVENT_TRIGGER_OVERLAP_POLICIES,
  EVENT_TRIGGER_TARGET_MODES,
  EVENT_TRIGGER_TYPES,
  WORKFLOW_DISPATCH_LIMITS,
} from './types.js';

export const eventTriggerCommands = {
  'event_trigger.save': {
    capability: 'schedules.manage',
    arguments: obj({
      id: { ...str, maxLength: 80 },
      revision: { type: 'integer', minimum: 1 },
      name: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_name_length },
      enabled: bool,
      event: { type: 'string', enum: [...EVENT_TRIGGER_TYPES] },
      actor_id: { ...str, maxLength: 120 },
      owner_id: { ...str, maxLength: 120 },
      maintainer_id: { ...str, maxLength: 120 },
      filters: obj({
        action: { type: 'string', enum: ['completed'] },
        workflow: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_workflow_length },
        job_name: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_job_name_length },
        branch: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_branch_length },
        conclusions: { type: 'array', maxItems: EVENT_TRIGGER_CONCLUSIONS.length, items: { type: 'string', enum: [...EVENT_TRIGGER_CONCLUSIONS] } },
        trigger_events: { type: 'array', maxItems: 16, items: { ...str, maxLength: 64 } },
        path_prefix: { type: 'string', maxLength: BOARD_DATA_LIMITS.max_path_length },
        rule_ids: { type: 'array', maxItems: 20, items: { ...str, maxLength: 120 } },
        sources: { type: 'array', minItems: 1, maxItems: EVENT_TRIGGER_BOARD_DATA_SOURCES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_BOARD_DATA_SOURCES] } },
      }),
      filter_script: {
        anyOf: [
          { type: 'string', maxLength: EVENT_FILTER_LIMITS.max_script_bytes },
          { type: 'null' },
        ],
        description: 'Optional synchronous ES2020+ JavaScript filter script executed in isolated QuickJS WASM sandbox. Must define function filter(event, helpers) returning { decision: "ignore"|"match"|"unknown"|"error", reason, tags? }. Set null or empty to clear.',
      },
      max_script_error_escalations_per_day: {
        type: 'integer',
        minimum: 1,
        maximum: EVENT_TRIGGER_LIMITS.max_script_error_escalations_per_day,
        description: 'Daily cap (1-20, default 5) on distinct script error fingerprints escalated into tasks before circuit breaking.',
      },
      guardrails: obj({
        exclude_bot_dispatched: bool,
        cooldown_ms: { type: 'integer', minimum: 0, maximum: EVENT_TRIGGER_LIMITS.max_cooldown_ms },
        max_runs_per_day: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_runs_per_day_cap },
        concurrency: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_concurrency },
        overlap_policy: { type: 'string', enum: [...EVENT_TRIGGER_OVERLAP_POLICIES] },
      }),
      task: obj({
        instruction: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_instruction_length },
        summary_template: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_summary_length },
        target_mode: { type: 'string', enum: [...EVENT_TRIGGER_TARGET_MODES], description: '任务目标模式：branch（默认，按分支检出）或 pull_request（从 workflow_run/workflow_job 透传关联 PR 与 head_sha，配 writes:["review"] 时直接按正式 PR 检视执行；无关联 PR 的运行记为 skipped_no_pr）。' },
        target_branch: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_branch_length },
        writes: { type: 'array', maxItems: EVENT_TRIGGER_ALLOWED_WRITES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_ALLOWED_WRITES] } },
        workflow_dispatch_policy: obj({
          allowed_workflows: { type: 'array', minItems: 1, maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_workflows, items: { ...str, maxLength: 180 } },
          allowed_refs: { type: 'array', maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_refs, items: { ...str, maxLength: WORKFLOW_DISPATCH_LIMITS.max_ref_length } },
          max_dispatches: { type: 'integer', minimum: 1, maximum: WORKFLOW_DISPATCH_LIMITS.max_dispatches_cap },
        }, ['allowed_workflows']),
        board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } },
        file_issues: bool,
        executor_role: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
      }, ['instruction']),
    }),
    description: '创建（省略 id）或按 revision 更新项目级事件触发 AI 任务规则（支持 workflow_run、workflow_job 完成与 board_data.uploaded；内置防自递归、幂等去重、冷却、每日预算、受控 workflow_dispatch 白名单、受窄 board_data 写入绑定，以及返回 GitHub App Webhook 订阅前置体检 preflight.warnings）。',
  },
  ...Object.fromEntries(['pause', 'resume', 'delete'].map(action => [
    'event_trigger.' + action,
    {
      capability: 'schedules.manage',
      arguments: obj({ id: { ...str, maxLength: 80 }, revision: { type: 'integer', minimum: 1 } }, ['id']),
      description: '显式' + action + '项目事件触发 AI 任务规则。',
    },
  ])),
};
