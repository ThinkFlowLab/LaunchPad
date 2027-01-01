import { bool, obj, str } from '../management/catalog-base.js';
import { BOARD_DATA_LIMITS } from '../public-board/data.js';
import { EVENT_FILTER_LIMITS } from '../events/types.js';
import {
  GITHUB_GRANT_CAPABILITIES,
  GITHUB_WRITE_GRANT_TIERS,
} from '../projects/permission-grant.js';
import {
  AUTOMATION_RULE_EVENT_TYPES,
  AUTOMATION_SCRIPT_SELF_HEAL_MODES,
  DISPATCH_RULE_ACTIONS,
  EVENT_TRIGGER_ACTION_MODES,
  EVENT_TRIGGER_ALLOWED_WRITES,
  EVENT_TRIGGER_BOARD_DATA_SOURCES,
  EVENT_TRIGGER_CONCLUSIONS,
  EVENT_TRIGGER_LIMITS,
  EVENT_TRIGGER_OVERLAP_POLICIES,
  EVENT_TRIGGER_STATUS_STATES,
  EVENT_TRIGGER_TARGET_MODES,
  EVENT_TRIGGER_TYPES,
  WORKFLOW_DISPATCH_LIMITS,
} from './types.js';

const workflowDispatchPolicySchema = obj({
  allowed_workflows: { type: 'array', minItems: 1, maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_workflows, items: { ...str, maxLength: 180 } },
  allowed_refs: { type: 'array', maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_refs, items: { ...str, maxLength: WORKFLOW_DISPATCH_LIMITS.max_ref_length } },
  max_dispatches: { type: 'integer', minimum: 1, maximum: WORKFLOW_DISPATCH_LIMITS.max_dispatches_cap },
}, ['allowed_workflows']);

export const eventTriggerCommands = {
  'event_trigger.save': {
    capability: 'schedules.manage',
    arguments: obj({
      id: { ...str, maxLength: 80 },
      revision: { type: 'integer', minimum: 1 },
      name: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_name_length },
      enabled: bool,
      priority: {
        type: 'integer',
        minimum: EVENT_TRIGGER_LIMITS.min_rule_priority,
        maximum: EVENT_TRIGGER_LIMITS.max_rule_priority,
        description: '显式匹配优先级（1-10000，数字越小越优先，默认 100；同事件按优先级单次匹配去重）。',
      },
      stop_on_match: {
        ...bool,
        description: '命中并结算当前事件后是否停止后续低优先级规则匹配（默认 true，消除重复扇出）。',
      },
      event: { type: 'string', enum: [...EVENT_TRIGGER_TYPES] },
      action_mode: {
        type: 'string',
        enum: [...EVENT_TRIGGER_ACTION_MODES],
        description: '规则执行出口：task（默认，确定性建任务）、script（QuickJS 确定性脚本，失败或主动 escalate 时直转 dev 任务兜底）、dispatch_ai（转交 AI 分派按 task_type 最小权限建任务）、ignore（静默忽略）。',
      },
      permissions: obj({
        github_write_tier: {
          type: 'string',
          enum: [...GITHUB_WRITE_GRANT_TIERS],
          description: '统一 GitHub 写档位：none（只读）、comment（可评论）、issue（可提 Issue/标签）、develop（可开 PR/管理分支）、merge（可合并/直写）。运行期严格按 min(项目 capability_ceiling, 规则 github_write_tier) 封顶，保存时须 <= 操作人/群绑定的自身档位与项目上限。',
        },
        capabilities: {
          type: 'array',
          maxItems: GITHUB_GRANT_CAPABILITIES.length,
          items: { type: 'string', enum: [...GITHUB_GRANT_CAPABILITIES] },
          description: '专项能力数组：review、pull_request（仅 task 模式）、actions_rerun、workflow_dispatch、board_data。',
        },
      }),
      actor_id: { ...str, maxLength: 120 },
      owner_id: { ...str, maxLength: 120 },
      maintainer_id: { ...str, maxLength: 120 },
      filters: obj({
        action: { type: 'string', enum: ['completed'] },
        workflow: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_workflow_length },
        job_name: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_job_name_length },
        context: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_context_length, description: 'status 事件 Commit Status context 精确或 glob 匹配（如 "Gate / Merge"）。' },
        state: { type: 'string', enum: [...EVENT_TRIGGER_STATUS_STATES], description: 'status 事件单个目标状态（pending|success|failure|error）。' },
        states: { type: 'array', maxItems: EVENT_TRIGGER_STATUS_STATES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_STATUS_STATES] } },
        check_name: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_check_name_length, description: 'check_run completed 事件检查名称精确或 glob 匹配。' },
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
        target_mode: { type: 'string', enum: [...EVENT_TRIGGER_TARGET_MODES], description: '任务目标模式：branch（默认，按分支检出）或 pull_request（从 workflow_run/workflow_job/check_run 透传关联 PR 与 head_sha，配 writes:["review"] 时直接按正式 PR 检视执行；无关联 PR 的运行记为 skipped_no_pr）。' },
        target_branch: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_branch_length },
        writes: { type: 'array', maxItems: EVENT_TRIGGER_ALLOWED_WRITES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_ALLOWED_WRITES] } },
        workflow_dispatch_policy: workflowDispatchPolicySchema,
        board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } },
        file_issues: bool,
        executor_role: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
      }, ['instruction']),
      script: obj({
        code: { ...str, maxLength: 32 * 1024, description: 'Deterministic automation script source (<= 32 KiB) defining async function run(event, ctx). Read describe_automation_script_sdk before writing.' },
        fallback_role: { ...str, maxLength: 64, description: 'Optional execution role for script failure/escalate fallback task (default: dev).' },
        self_heal_mode: { type: 'string', enum: [...AUTOMATION_SCRIPT_SELF_HEAL_MODES], description: '脚本自愈模式：auto_apply（默认，通过门禁后自动写入新版本并支持一键回滚）、propose_only（仅留存候选修订）、disabled（禁止自愈改写）。' },
        max_auto_heals_per_day: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_script_auto_heals_per_day },
        updated_summary: { anyOf: [{ type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_script_summary_length }, { type: 'null' }] },
        workflow_dispatch_policy: workflowDispatchPolicySchema,
        board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } },
      }, ['code']),
      dispatch_ai: obj({
        instruction: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_dispatch_instruction_length },
      }),
    }),
    description: '创建（省略 id）或按 revision 更新项目级事件触发规则（支持 workflow_run、workflow_job、status、check_run、board_data.uploaded；支持 task/script/dispatch_ai/ignore 四种出口与统一 GithubPermissionGrant 双重封顶权限模型；内置防自递归、幂等去重、冷却、每日预算、受控 workflow_dispatch 白名单、受窄 board_data 写入绑定，并返回完整权限清单与 GitHub App Webhook 订阅前置体检 preflight.warnings）。',
  },
  ...Object.fromEntries(['pause', 'resume', 'delete'].map(action => [
    'event_trigger.' + action,
    {
      capability: 'schedules.manage',
      arguments: obj({ id: { ...str, maxLength: 80 }, revision: { type: 'integer', minimum: 1 } }, ['id']),
      description: '显式' + action + '项目事件触发规则。',
    },
  ])),
  'event_trigger.rollback_script': {
    capability: 'schedules.manage',
    arguments: obj({
      id: { ...str, maxLength: 80, description: '事件触发规则 ID。' },
      target_script_revision: { type: 'integer', minimum: 1, description: '要一键回滚到的历史脚本版本号（automation_script_revisions.script_revision）。' },
      reason: { type: 'string', maxLength: 500 },
    }, ['id', 'target_script_revision']),
    description: '将 action_mode=script 的确定性脚本一键回滚到指定历史脚本版本，生成新的 rollback 修订版本并记录审计日志（绝不修改规则权限或护栏）。',
  },
  'event_trigger.apply_script_proposal': {
    capability: 'schedules.manage',
    arguments: obj({
      id: { ...str, maxLength: 80, description: '事件触发规则 ID。' },
      revision_id: { ...str, maxLength: 80, description: 'propose_only 留存的候选脚本修订记录 ID。' },
      reason: { type: 'string', maxLength: 500 },
    }, ['id', 'revision_id']),
    description: '审批并应用一条 propose_only 模式留存的确定性脚本候选修订，生成新的生效版本并记录审计日志（仅替换脚本代码，绝不修改权限或护栏）。',
  },
};

const unifiedRuleFiltersSchema = obj({
  action: { type: 'string', enum: ['completed'] },
  workflow: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_workflow_length },
  job_name: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_job_name_length },
  context: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_context_length },
  state: { type: 'string', enum: [...EVENT_TRIGGER_STATUS_STATES] },
  states: { type: 'array', maxItems: EVENT_TRIGGER_STATUS_STATES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_STATUS_STATES] } },
  check_name: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_check_name_length },
  branch: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_branch_length },
  conclusions: { type: 'array', maxItems: EVENT_TRIGGER_CONCLUSIONS.length, items: { type: 'string', enum: [...EVENT_TRIGGER_CONCLUSIONS] } },
  trigger_events: { type: 'array', maxItems: 16, items: { ...str, maxLength: 64 } },
  path_prefix: { type: 'string', maxLength: BOARD_DATA_LIMITS.max_path_length },
  rule_ids: { type: 'array', maxItems: 20, items: { ...str, maxLength: 120 } },
  sources: { type: 'array', minItems: 1, maxItems: EVENT_TRIGGER_BOARD_DATA_SOURCES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_BOARD_DATA_SOURCES] } },
  labels_any: { type: 'array', maxItems: 20, items: { ...str, maxLength: 50 } },
  labels_none: { type: 'array', maxItems: 20, items: { ...str, maxLength: 50 } },
  actor: { type: 'string', maxLength: 120 },
});

const unifiedPermissionsSchema = obj({
  github_write_tier: {
    type: 'string',
    enum: [...GITHUB_WRITE_GRANT_TIERS],
    description: '统一 GitHub 写档位（none/comment/issue/develop/merge）；保存时强制双重封顶校验（<= 项目上限 且 <= 操作人或群绑定自身写档位）。',
  },
  capabilities: {
    type: 'array',
    maxItems: GITHUB_GRANT_CAPABILITIES.length,
    items: { type: 'string', enum: [...GITHUB_GRANT_CAPABILITIES] },
  },
});

const unifiedScriptSchema = obj({
  code: { ...str, maxLength: 32 * 1024 },
  fallback_role: { ...str, maxLength: 64 },
  self_heal_mode: { type: 'string', enum: [...AUTOMATION_SCRIPT_SELF_HEAL_MODES] },
  max_auto_heals_per_day: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_script_auto_heals_per_day },
  updated_summary: { anyOf: [{ ...str, maxLength: EVENT_TRIGGER_LIMITS.max_script_summary_length }, { type: 'null' }] },
  workflow_dispatch_policy: workflowDispatchPolicySchema,
  board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } },
}, ['code']);

const unifiedTaskSchema = obj({
  instruction: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_instruction_length },
  summary_template: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_summary_length },
  target_mode: { type: 'string', enum: [...EVENT_TRIGGER_TARGET_MODES] },
  target_branch: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_branch_length },
  writes: { type: 'array', maxItems: EVENT_TRIGGER_ALLOWED_WRITES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_ALLOWED_WRITES] } },
  workflow_dispatch_policy: workflowDispatchPolicySchema,
  board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } },
  file_issues: bool,
  executor_role: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
}, ['instruction']);

const unifiedGuardrailsSchema = obj({
  exclude_bot_dispatched: bool,
  cooldown_ms: { type: 'integer', minimum: 0, maximum: EVENT_TRIGGER_LIMITS.max_cooldown_ms },
  max_runs_per_day: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_runs_per_day_cap },
  concurrency: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_concurrency },
  overlap_policy: { type: 'string', enum: [...EVENT_TRIGGER_OVERLAP_POLICIES] },
});

export const automationRuleCommands = {
  'automation_rule.save': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80 },
      revision: { type: 'integer', minimum: 1 },
      name: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_name_length },
      enabled: bool,
      priority: { type: 'integer', minimum: EVENT_TRIGGER_LIMITS.min_rule_priority, maximum: EVENT_TRIGGER_LIMITS.max_rule_priority },
      stop_on_match: bool,
      event: { type: 'string', enum: [...AUTOMATION_RULE_EVENT_TYPES] },
      action_mode: { type: 'string', enum: [...EVENT_TRIGGER_ACTION_MODES] },
      dispatch_action: { type: 'string', enum: [...DISPATCH_RULE_ACTIONS] },
      permissions: unifiedPermissionsSchema,
      role: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
      writes: { type: 'array', maxItems: EVENT_TRIGGER_ALLOWED_WRITES.length, items: { type: 'string', enum: [...EVENT_TRIGGER_ALLOWED_WRITES] } },
      reason: { type: 'string', maxLength: 500 },
      actor_id: { ...str, maxLength: 120 },
      owner_id: { ...str, maxLength: 120 },
      maintainer_id: { ...str, maxLength: 120 },
      filters: unifiedRuleFiltersSchema,
      filter_script: { anyOf: [{ type: 'string', maxLength: EVENT_FILTER_LIMITS.max_script_bytes }, { type: 'null' }] },
      max_script_error_escalations_per_day: { type: 'integer', minimum: 1, maximum: EVENT_TRIGGER_LIMITS.max_script_error_escalations_per_day },
      guardrails: unifiedGuardrailsSchema,
      task: unifiedTaskSchema,
      script: unifiedScriptSchema,
      dispatch_ai: obj({ instruction: { type: 'string', maxLength: EVENT_TRIGGER_LIMITS.max_dispatch_instruction_length } }),
    }),
    description: '统一创建或更新项目自动化规则（覆盖全部 24 类事件：CI Webhook、看板数据上传与 Issue/PR/Actions 分派事件），按显式 priority 单次匹配去重并强制执行双重权限封顶；修改预置规则启停自动投影至项目策略开关。',
  },
  'automation_rule.reorder': {
    capability: 'config.write',
    arguments: obj({
      priorities: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: obj({
          id: { ...str, maxLength: 80 },
          priority: { type: 'integer', minimum: EVENT_TRIGGER_LIMITS.min_rule_priority, maximum: EVENT_TRIGGER_LIMITS.max_rule_priority },
        }, ['id', 'priority']),
      },
    }, ['priorities']),
    description: '批量原子调整项目自动化规则的显式匹配优先级（数字越小越优先）。',
  },
};

export const ruleSuggestionCommands = {
  'rule_suggestion.adopt': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80, description: '待采纳离线规则建议 ID（ars_...）。' },
      overrides: obj({
        name: { ...str, maxLength: EVENT_TRIGGER_LIMITS.max_name_length },
        enabled: bool,
        priority: { type: 'integer', minimum: EVENT_TRIGGER_LIMITS.min_rule_priority, maximum: EVENT_TRIGGER_LIMITS.max_rule_priority },
        stop_on_match: bool,
        action_mode: { type: 'string', enum: [...EVENT_TRIGGER_ACTION_MODES] },
        dispatch_action: { type: 'string', enum: [...DISPATCH_RULE_ACTIONS] },
        filters: unifiedRuleFiltersSchema,
        filter_script: { anyOf: [{ type: 'string', maxLength: EVENT_FILTER_LIMITS.max_script_bytes }, { type: 'null' }] },
        permissions: unifiedPermissionsSchema,
        role: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
        reason: { type: 'string', maxLength: 500 },
        guardrails: unifiedGuardrailsSchema,
        script: unifiedScriptSchema,
        task: unifiedTaskSchema,
      }),
    }, ['id']),
    description: '采纳一条 0 LLM 离线规则建议并转正为项目自动化规则：支持携带人类与助手讨论微调后的过滤条件/脚本/权限/优先级 overrides，强制执行创建定权双重封顶校验、7 天历史事件干跑校验与并发防重复采纳，返回完整 permission_display 与干跑摘要。',
  },
  'rule_suggestion.dismiss': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80, description: '待采纳离线规则建议 ID（ars_...）。' },
      reason: { type: 'string', maxLength: 500, description: '可选驳回原因。' },
    }, ['id']),
    description: '驳回一条待采纳离线规则建议并进入 7 天冷却期，避免同类模式短期重复推送。',
  },
};
