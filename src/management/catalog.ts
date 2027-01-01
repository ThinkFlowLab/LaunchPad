import { fail, type Json } from '../core/security.js';
import { bool, str, obj } from './catalog-base.js';
import { planSchema, subscriptionSchema, schedulingCommands } from '../schedules/schema.js';
import { MAX_SKILL_BUNDLES, SKILL_MAX_FILES } from '../roles/builtin-skills.js';
import { taskEndpoints, taskEndpointDescription } from '../tasks/endpoints.js';
import { BOARD_EXTENSION_LIMITS, BOARD_MANAGEMENT_QUERIES } from '../public-board/config.js';
import { BOARD_SCRIPTS_LIMITS } from '../public-board/scripts.js';
import { BOARD_DATA_LIMITS } from '../public-board/data.js';
import { BOARD_REPORT_LIMITS } from '../public-board/reports.js';
import { boardCommands, boardExtensionPatchSchema, boardScriptChangeSchema } from '../public-board/management-schema.js';
import {
  automationRuleCommands,
  eventTriggerCommands,
  ruleSuggestionCommands,
} from '../triggers/management-schema.js';
import {
  AUTOMATION_RULE_EVENT_TYPES,
  AUTOMATION_RULE_MANAGEMENT_QUERIES,
  AUTOMATION_RULE_ORIGINS,
  EVENT_TRIGGER_ACTION_MODES,
  EVENT_TRIGGER_MANAGEMENT_QUERIES,
  RULE_SUGGESTION_MANAGEMENT_QUERIES,
  RULE_SUGGESTION_STATUSES,
  WORKFLOW_DISPATCH_LIMITS,
} from '../triggers/types.js';
import { AUTOMATION_SCRIPT_LIMITS } from '../events/action-script-sdk.js';
import { EVENT_FILTER_LIMITS, EVENT_SURFACES } from '../events/types.js';
import {
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_EVIDENCE_KINDS,
  CARETAKING_GOAL_KINDS,
  CARETAKING_GOAL_STATUSES,
  CARETAKING_LINK_OBJECT_TYPES,
  CARETAKING_LINK_SOURCES,
} from '../caretaking/types.js';
import { CARETAKING_MANAGEMENT_QUERIES } from '../caretaking/management.js';
import {
  ACTIONS_SCHEDULE_GUARD_DEFAULTS,
  ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERIES,
} from '../actions/schedule-guard-storage.js';
import { PR_METRICS_MANAGEMENT_QUERIES } from '../pr-metrics/management.js';
import { DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERIES } from '../pr-metrics/weekly-report.js';
import { DELIVERY_WINDOWS } from '../pr-metrics/types.js';

export { str, obj } from './catalog-base.js';
const integer = { type: 'integer', minimum: 0 };
const num = { type: 'number', minimum: 0 };
const strings = { type: 'array', items: str, maxItems: 100 };
const envMap = { type: 'object', additionalProperties: true };
const nullableNum = { anyOf: [num, { type: 'null' }] };
const nullableInt = { anyOf: [integer, { type: 'null' }] };
const skillFileSchema = obj({
  path: { type: 'string', minLength: 1, maxLength: 220 },
  content: { type: 'string' },
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  executable: bool,
}, ['path', 'content']);
const caretakingEvidenceSchema = obj({
  kind: { type: 'string', enum: [...CARETAKING_EVIDENCE_KINDS] },
  ref: { ...str, maxLength: 500 },
  note: { ...str, maxLength: 1000 },
}, ['kind', 'ref', 'note']);
const caretakingPinnedLinkSchema = obj({
  object_type: { type: 'string', enum: [...CARETAKING_LINK_OBJECT_TYPES] },
  object_ref: { ...str, maxLength: 120 },
  object_number: { type: 'integer', minimum: 1 },
  relation_note: { type: 'string', maxLength: 500 },
}, ['object_type']);

const computerArgs = obj({
  cpus: nullableNum,
  memory_mb: nullableInt,
  pids: nullableInt,
  tmp_mb: nullableInt,
  egress: bool,
  packages: strings,
  setup_script: { type: 'string', maxLength: 16384 },
  env: envMap,
  rebuild: bool,
});
const taskContractProperties = { goal: str, scope: strings, criteria: { ...strings, minItems: 1 } };
export const contractSchema = obj({ ...taskContractProperties, endpoint: { ...str, description: taskEndpointDescription } }, ['goal', 'scope', 'criteria', 'endpoint']);
/**
 * The schema a model sees when it creates a task (#1560): the enum states the accepted values, while a stored or revised
 * contract keeps the free string so a legacy endpoint stays revisable and an unknown one still reaches the named
 * `invalid_task_endpoint` refusal instead of a generic schema error.
 */
export const taskCreationContractSchema = obj({ ...taskContractProperties, endpoint: { type: 'string', enum: [...taskEndpoints], description: taskEndpointDescription } }, ['goal', 'scope', 'criteria', 'endpoint']);
export const taskTargetSchema = obj({ type: { type: 'string', enum: ['issue', 'pr', 'branch', 'commit'] }, number: { type: 'integer', minimum: 1 }, ref: { ...str, maxLength: 256 } }, ['type']);
export const targetSchema = obj({ project_id: str, task_id: str }, ['project_id']);
export const commands: Record<string, { capability: string; arguments: Json; description: string }> = {
  'project.update': { capability:'config.write',arguments:obj({model_id:{anyOf:[str,{type:'null'}]},capability_ceiling:{type:'string',enum:['read','comment','issue','develop','merge'],description:'项目权限上限（GitHub 写入档位，每档包含上一档）：read 只读，comment 可评论（评论、检视），issue 可提 Issue（建 Issue、改标题正文和开关、标签、指派、重跑 Actions），develop 可开 PR（改代码开 PR、触发和取消 Actions），merge 可合并（按自动合并策略合并 PR；允许直接写分支时可直接写分支）'},review_enabled:bool,development_enabled:bool,actions_failures_enabled:bool,steward_enabled:bool,enabled:bool,base_branch:{type:'string',maxLength:256},review_issues:bool,review_pull_requests:bool,review_pr_updates:bool,review_issue_updates:bool,review_pr_discussion:bool,review_language:{type:'string',enum:['auto','zh','en']},review_learning_mode:{type:'string',enum:['confirm','direct'],description:'检视经验（Learnings）由维护者 PR 回复沉淀后的生效方式：confirm 先存为待确认（默认，在项目知识页确认）；direct 仅对维护者的显式指令直写为生效。两类模式都受确定性红线拒绝清单约束，凭据、工作流与权限策略边界永不沉淀。'},task_concurrency:{anyOf:[integer,{type:'null'}],description:'单项目同时运行的任务并发上限（1–32），null 表示跟随平台单项目默认并发数。'},review_reserved_slots:{anyOf:[{type:'integer',minimum:0,maximum:31},{type:'null'}],description:'单项目工作保守检视保底槽位数（默认 null 等价 0；合法范围 0 <= R < 生效项目并发数）。非检视任务最多占用 N - R 槽，检视任务在空闲时可用满 N 槽；下调总并发时会自动夹紧。'},command_timeout_seconds:{anyOf:[{type:'integer',minimum:10,maximum:7200},{type:'null'}]},role_concurrency:{type:'object'},delivery_gates:obj({pull_request_qa:{...bool,description:'普通任务开 PR 前是否需要独立 QA 通过（默认 true）'},review_check_blocking_conclusion:{type:'string',enum:['failure','action_required'],description:'PR 检视出现阻塞缺陷或被否决时写入 launchpad/code-review Check Run 的结论（默认 action_required 橙色感叹号；可选 failure 红叉，两者都会让必需检查不通过）'},review_check_fail_closed:{...bool,description:'PR 检视任务未发布即异常终止或取消时，是否将进行中的 Check Run 收口为 failure 红灯（默认 true）'},review_request_changes_on_veto:{...bool,description:'PR 检视阻塞或被否决时是否同步提交正式 REQUEST_CHANGES 评审，并在后续转绿时自动撤销旧阻塞评审（默认 false）'}}),review_label:{type:'string',description:'检视发布后 bot 加的标签；空字符串表示不加'},development_label:{type:'string',description:'人加上它表示要求 bot 开发这个 Issue'},developing_label:{type:'string',description:'bot 开发 Issue 期间加在 Issue 上的标签，开出 PR 或停下时去掉；空字符串表示不加'},needs_human_label:{type:'string',description:'Issue 缺信息、需人工决定或开发受阻未开出 PR 时 bot 加的标签，进入开发或开出 PR 后去掉；空字符串表示不加'},max_partial_prs:{type:'integer',minimum:1,maximum:10,description:'单 Issue 连续部分交付 PR 上限（默认 3，1–10；达到上限后自动续接停止并转 bot-needs-human）。'},auto_merge_policy:{type:'string',enum:['disallow','non_bot_only','allow_all'],description:'自动合并策略（#1170）：disallow 不自动合并，只有仓库写权限的维护者明确要求合并某条 PR 时才合并（默认）；non_bot_only 不自动合并 bot 开发的 PR，其他 PR 可按仓库规则自动合并；allow_all 包括 bot 自己的 PR 都可按仓库规则自动合并。合并与入队（Merge Queue）同一策略。'},direct_branch_writes:{type:'boolean',description:'允许直接写分支（#1540，默认 false）：项目角色在「可合并」档能否用 github_write 直接写文件、建 Git 对象、改分支引用或 POST /merges；控制面为开 PR 推的 bot/* 分支不算，助手和群永不开放。'}}),description:'更新项目默认模型、权限上限、自动合并策略、是否允许直接写分支、触发开关、检视与开发标签、部分交付 PR 预算和其他配置；运行中任务保留行为快照。' },
  'manager.update': { capability: 'config.write', arguments: obj({ expected_revision: integer, content: { type: 'string' }, prompt: { type: 'string' }, events: { type: 'object' }, standing_rules: { type: 'array', maxItems: 50, items: { type: 'object' }, description: '常设规则（#815）：例行事件按规则直接派给对应角色，不调用模型；整份替换，空数组表示所有事件都交给 Manager。' } }, []), description: '修改项目 Manager：提示词（项目统一分派与协作规则）、常设规则、哪些事件交给 Manager；只影响之后的分派和新任务。提示词不能授予写入。' },
  'roles.update': { capability:'roles.edit',arguments:obj({expected_revision:integer,enabled:bool,controller:obj({role:str,entries:obj({development:bool,request:bool,review:bool,actions:bool})}),roles:{type:'array',maxItems:32,items:{type:'object'}},skills:{type:'array',maxItems:MAX_SKILL_BUNDLES,items:{type:'object'}},deleted_roles:{type:'array',maxItems:32,items:str},follow_default:{type:'boolean',description:'只与 expected_revision 一起提交 true：把项目自己的角色配置恢复为跟随内置默认（#1068）。'}},['expected_revision']),description:'通过 RoleDefinitionV2 修改组织允许的角色默认设置（角色直接绑定技能库条目 skill_refs: [{ skill_id, version }]，无需维护中间技能包）；保留角色 revision、模型、Skill 和 Pi 配置。角色的 GitHub 写入是 permissions.github_write 一个档位（read/comment/issue/develop/merge，#1540），各资源 github_* 只取 none/read。保存后是项目自己的配置，不再跟随内置默认。' },
  'skill.save': { capability: 'roles.edit', arguments: obj({ slug: str, id: str, expected_version: { type: 'integer', minimum: 1 }, files: { type: 'array', minItems: 1, maxItems: SKILL_MAX_FILES, items: skillFileSchema } }, ['files']), description: '在项目技能库创建（传 slug）或更新（传 id 与 expected_version）控制台标准 SKILL.md Skill；内容变化时生成新的不可变版本，凭据自动脱敏。' },
  'skill.import': { capability: 'roles.edit', arguments: obj({ path: str, slug: str, all: bool, commit: str, source: { type: 'string', enum: ['live', 'cache'] } }), description: '从项目受信任基准分支整目录导入 .agents/skills/<name>/** 到项目技能库（保留同目录 references/、scripts/ 与受控资源，内容变化才出新版本）。' },
  'skill.delete': { capability: 'roles.edit', arguments: obj({ id: str, expected_version: { type: 'integer', minimum: 1 } }, ['id', 'expected_version']), description: '删除未被当前活跃角色配置引用的项目级 Skill（内置 Skill 不可删除）。' },
  'task.create': { capability: 'tasks.write', arguments: obj({ request: str, contract: contractSchema, target: taskTargetSchema, executor_role: str, intent:{type:'string',enum:['report','development','review','test']},
    writes:{type:'array',items:{type:'string',enum:['pull_request','review','github','actions_rerun','workflow_dispatch','board_data']},maxItems:6,description:'授予任务的写入：pull_request 开 PR、review 发检视、github 评论标签等、actions_rerun 单次重跑失败运行、workflow_dispatch 受控白名单触发 Workflow、board_data 按规则受窄写入公开看板数据；不填只能交报告。开发意图或 PR 端点授予 pull_request，检视意图授予 review。'},
    workflow_dispatch_policy: obj({
      allowed_workflows: { type: 'array', minItems: 1, maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_workflows, items: { ...str, maxLength: 180 } },
      allowed_refs: { type: 'array', maxItems: WORKFLOW_DISPATCH_LIMITS.max_allowed_refs, items: { ...str, maxLength: WORKFLOW_DISPATCH_LIMITS.max_ref_length } },
      max_dispatches: { type: 'integer', minimum: 1, maximum: WORKFLOW_DISPATCH_LIMITS.max_dispatches_cap },
    }, ['allowed_workflows']),
    board_data_rule_ids: { type: 'array', minItems: 1, maxItems: 20, items: { ...str, maxLength: 80 } } }, ['request','contract']),
    description: '创建有目标与验收条件的通用任务（可选绑定单个 PR、Issue、分支或提交检出对象；单个 PR 同时解决同模块多个相关 Issue 时可省略 target，并在 request 与 contract 中列清全部 Issue 编号及 Closes #<N> 要求）；执行者按授予的写入调用交付工具（交报告、开 PR、发检视、写 GitHub、单次重跑 Actions），都在项目权限上限和来源权限之内。contract.endpoint 取 report（书面报告）、review（正式检视）或 reviewable_pull_request（改代码并开 PR，开发任务必须用它），intent 与 endpoint 必须一致。' },
  ...Object.fromEntries(['pause','cancel','retry','adopt-config'].map(action => ['task.'+action, { capability: 'tasks.write', arguments: obj({}), description: action==='adopt-config'?'明确采用新配置：先暂停并等待旧 run 结束，创建新配置 revision 并使旧候选和验收失效。':'通过现有 Task 服务执行 '+action+' 并回读。' }])),
  'task.relate': {capability:'tasks.write',arguments:obj({task_id:str,key:str,relationship:{type:'string',enum:['same_problem','related','recurrence']},reason:str,evidence:str},['task_id','key','relationship','reason','evidence']),description:'登记同项目相似/关联/复现任务，保留证据；仅记录关联关系，不挂起任务，不按标题自动合并。'},
  'task.priority': {capability:'tasks.write',arguments:obj({priority:{type:'string',enum:['P0','P1','P2','P3']},reason:str},['priority','reason']),description:'按统一严重性标准调整任务优先级并记录证据与理由；改级进入新级队尾，严格更高优先级可抢占运行中的低优先级任务，被抢占任务保留原排队序号与尝试次数。'},
  'task.instructions': { capability: 'tasks.write', arguments: obj({ instruction: str }, ['instruction']), description: '追加当前任务补充指令，供后续步骤读取，不改目标或旧 run 快照。' },
  'task.contract': { capability: 'tasks.write', arguments: obj({ contract: contractSchema }, ['contract']), description: '显式修改目标、范围或验收条件并增加 contract revision，使旧候选与验收失效。' },
  'knowledge.revise': { capability: 'knowledge.write', arguments: obj({ id: str, path: str, revision: integer, body: str, content: str, reason: str, action: { type: 'string', enum: ['save', 'delete', 'restore'] }, target_revision: { type: 'integer', minimum: 1 } }, ['revision']), description: '按精确 revision 创建、更新、删除或恢复项目知识物理文件（../notes/）；支持传入文件 id 或相对路径 path，写入自动脱敏已登记凭据。' },
  'computer.update_defaults': { capability: 'config.write', arguments: computerArgs, description: '更新全局虚拟电脑默认环境（默认 CPU/内存/进程数、外网开关、预装软件包、非特权初始化脚本、全局容器环境变量），仅超级管理员可用（target.project_id 固定填 "platform"）；工作电脑与管理/群助手电脑统一继承此基准，修改软件包或脚本后自动排队预编译并缓存镜像。' },
  'computer.cancel_build': { capability: 'config.write', arguments: obj({}), description: '手动停止正在排队或构建中的全局默认预编译镜像任务，仅超级管理员可用（target.project_id 固定填 "platform"）；不影响运行中的容器。' },
  'environment.configure': { capability: 'config.write', arguments: computerArgs, description: '配置单个项目的虚拟电脑叠加环境：项目管理员可配置增量 packages、setup_script（非特权安装到 /opt/preinstalled）、rebuild 以及用于构建期/容器兼容的非敏感 env（项目运行时普通变量与密钥应优先使用 project_secrets.add 写入「环境与密钥」）；CPU/内存/进程数/tmp/egress 仅超级管理员可修改。' },
  'environment.cancel_build': { capability: 'config.write', arguments: obj({}), description: '手动停止当前项目正在排队或构建中的预编译镜像任务；项目管理员与超级管理员可用，不影响正在运行的项目电脑。' },
  'environment.lifecycle': { capability: 'config.write', arguments: obj({ action: { type: 'string', enum: ['start', 'stop', 'reset'] } }, ['action']), description: '启停或重置项目电脑（start / stop / reset）；reset 时直接复用已缓存的预编译镜像，不重复运行初始化脚本。' },
  'project_secrets.add': {
    capability: 'config.write',
    arguments: obj({
      environment: { ...str, maxLength: 64 },
      description: { type: 'string', maxLength: 500 },
      variables: {
        type: 'array',
        maxItems: 100,
        items: obj({
          name: { ...str, maxLength: 128 },
          description: { type: 'string', maxLength: 500 },
          is_secret: bool,
          value: { anyOf: [{ type: 'string', maxLength: 65536 }, { type: 'null' }] },
        }, ['name', 'is_secret']),
      },
    }, ['environment', 'variables']),
    description: '为项目新建环境或在已有环境中新增变量（仅项目管理员与超管个人管理助手可用）。支持不填 value（或填 null）只登记名称待人在控制台补填；永不覆盖已填变量，密文值不写入确认记录或审计。',
  },
  ...boardCommands,
  'overview.goal_save': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      kind: { type: 'string', enum: [...CARETAKING_GOAL_KINDS] },
      title: { ...str, maxLength: 240 },
      description: { type: 'string', maxLength: 8000 },
      criteria: { type: 'array', maxItems: 30, items: { ...str, maxLength: 500 } },
      target_date: { anyOf: [{ ...str, maxLength: 16 }, { type: 'null' }] },
      dimension_key: { anyOf: [{ type: 'string', enum: [...CARETAKING_DIMENSION_KEYS] }, { type: 'null' }] },
      finding_fingerprint: { anyOf: [{ ...str, maxLength: 180 }, { type: 'null' }] },
      source_run_id: { anyOf: [{ ...str, maxLength: 120 }, { type: 'null' }] },
      source_evidence: { type: 'array', maxItems: 30, items: caretakingEvidenceSchema },
      pinned_links: { type: 'array', maxItems: 50, items: caretakingPinnedLinkSchema },
      expected_goal_revision: { type: 'integer', minimum: 1 },
    }),
    description: '在项目「仓库概览」中创建（省略 goal_id）或更新（传 goal_id）内部目标（Roadmap Milestone 或不足项改进目标），支持按 finding_fingerprint 幂等采纳与版本化不可变存储。传 goal_id 更新定义时仅接受 title / description / criteria / target_date / dimension_key / expected_goal_revision；kind、finding_fingerprint、source_run_id、source_evidence 与 pinned_links 仅用于新建目标，关联增删请使用 overview.goal_link。',
  },
  'overview.goal_link': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      action: { type: 'string', enum: ['link', 'pin', 'exclude', 'remove'] },
      object_type: { type: 'string', enum: [...CARETAKING_LINK_OBJECT_TYPES] },
      object_ref: { ...str, maxLength: 120 },
      object_number: { type: 'integer', minimum: 1 },
      source: { type: 'string', enum: [...CARETAKING_LINK_SOURCES] },
      object_state: { anyOf: [{ type: 'string', maxLength: 32 }, { type: 'null' }] },
      object_title: { anyOf: [{ type: 'string', maxLength: 300 }, { type: 'null' }] },
      relation_note: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
    }, ['goal_id', 'object_type']),
    description: '为项目内部目标关联、钉选、排除或移除外部 Issue / PR / 任务引用（例如通过 github_write 创建或查重命中 Issue 后立即回链，天然幂等可重试）。',
  },
  'overview.goal_status': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      status: { type: 'string', enum: [...CARETAKING_GOAL_STATUSES] },
    }, ['goal_id', 'status']),
    description: '更新项目内部目标的状态（active / paused / achieved / archived），仅更新索引状态不改写目标定义文件。',
  },
  'overview.finding_state': {
    capability: 'tasks.write',
    arguments: obj({
      fingerprint: { ...str, maxLength: 180 },
      state: { type: 'string', enum: ['open', 'dismissed', 'snoozed'] },
      snoozed_until: { anyOf: [{ ...str, maxLength: 40 }, { type: 'null' }] },
      dismiss_reason: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] },
      primary_ref: { ...str, maxLength: 240 },
      dimension_key: { type: 'string', enum: [...CARETAKING_DIMENSION_KEYS] },
    }, ['fingerprint', 'state']),
    description: '更新仓库健康评估不足项的处理状态（open / dismissed 忽略 / snoozed 暂缓至指定 ISO 时间）。',
  },
  'overview.evaluate_now': {
    capability: 'tasks.write',
    arguments: obj({
      reason: { type: 'string', maxLength: 500 },
      instruction: { type: 'string', maxLength: 4000 },
    }),
    description: '经统一分派链路立即触发一次只读仓库概览与日常看护评估（已有排队/运行中评估时自动去重复用）。',
  },
  ...eventTriggerCommands,
  ...automationRuleCommands,
  ...ruleSuggestionCommands,
  'actions_schedule_guard.update': {
    capability: 'schedules.manage',
    arguments: obj({
      enabled: bool,
      grace_minutes: {
        type: 'integer',
        minimum: ACTIONS_SCHEDULE_GUARD_DEFAULTS.min_grace_minutes,
        maximum: ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_grace_minutes,
      },
      cancel_late_duplicate: bool,
      excluded_workflows: {
        type: 'array',
        maxItems: ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_excluded_workflows,
        items: { ...str, maxLength: 220 },
      },
      exclude_workflow: { ...str, maxLength: 220 },
      include_workflow: { ...str, maxLength: 220 },
    }),
    description: '更新项目「定时 GitHub Actions 延迟兜底触发」配置：开关总控、延迟宽限分钟数（默认 15）、迟到重复 schedule 安全自动取消开关，以及按黑名单排除或恢复单条 workflow。',
  },
  'actions_schedule_guard.scan': {
    capability: 'schedules.manage',
    arguments: obj({}),
    description: '立即从项目可信默认分支扫描 .github/workflows/*.yml 中的 on.schedule 定时工作流，刷新 workflow_dispatch、必填 inputs、schedule 与无参 workflow_dispatch 事件分支一致性（event_branch_mismatch）、concurrency 就绪状态与前置权限体检。',
  },
  'delivery_weekly_report.update': {
    capability: 'config.write',
    arguments: obj({
      revision: { type: 'integer', minimum: 0 },
      enabled: bool,
      chat_id: { type: 'string', maxLength: 200 },
      binding_id: { type: 'string', maxLength: 200 },
      weekday: { type: 'integer', minimum: 1, maximum: 7 },
      send_time: { ...str, maxLength: 5 },
      timezone: { ...str, maxLength: 64 },
    }, ['revision']),
    description: '更新项目「交付周报（飞书）」配置：开关、目标飞书群与绑定、周期（ISO 星期 1-7）、发送时间（HH:MM）和 IANA 时区；启用或切换目标群前校验群仍已绑定、启用且可读取该项目。仅具备 config.write 的账号可读写。',
  },
  'delivery_weekly_report.send_now': {
    capability: 'config.write',
    arguments: obj({}),
    description: '手动立即生成并排队发送当前期次的项目交付周报（飞书）；与定时投递共用同一期次幂等键、脱敏模板与发送前权限复核，同一期已发送时拒绝重复。仅具备 config.write 的账号可执行。',
  },
  'pr_metrics.settings.update': {
    capability: 'config.write',
    arguments: obj({
      default_branch: { ...str, maxLength: 200 },
      release_cadence_days: { anyOf: [{ type: 'integer', minimum: 1, maximum: 365 }, { type: 'null' }] },
      next_planned_release_at: { anyOf: [{ ...str, maxLength: 64 }, { type: 'null' }] },
      merge_p90_target_hours: { type: 'integer', minimum: 1, maximum: 720 },
      conflict_ratio_target_pct: { type: 'integer', minimum: 1, maximum: 100 },
      high_risk_sla_hours: { type: 'integer', minimum: 1, maximum: 720 },
      main_ci_red_sla_hours: { type: 'number', minimum: 0.25, maximum: 168 },
      high_risk_patterns: { type: 'array', maxItems: 40, items: { ...str, maxLength: 200 } },
      nightly_workflows: {
        type: 'array',
        maxItems: 30,
        items: obj({
          workflow_path: { ...str, maxLength: 240 },
          workflow_name: { ...str, maxLength: 160 },
          is_primary: bool,
          enabled: bool,
        }, ['workflow_path']),
      },
    }),
    description: '更新项目 PR 交付效能与质量健康指标阈值（合入耗时 P90 目标、开放冲突占比阈值、高风险滞留 SLA、主干 CI 红灯告警时长、发版周期/计划发版日、敏感路径规则及关注的定时回归 Nightly 工作流清单）。',
  },
  ...schedulingCommands,
};
export const schedulingQueries = ['list_schedules','list_subscriptions','list_occurrences','list_notification_deliveries','list_schedule_audit','list_schedule_destinations','preview_schedule','preview_subscription','list_schedule_migrations'];
export const queries = ['list_projects','list_tasks','get_task','get_effective_config','list_skills','get_skill','list_skill_versions','get_usage','list_audit','get_capabilities','search_knowledge','read_knowledge','knowledge_versions','get_computer_defaults','get_environment','list_precompiled_images','list_project_secrets',...BOARD_MANAGEMENT_QUERIES, ...CARETAKING_MANAGEMENT_QUERIES, ...PR_METRICS_MANAGEMENT_QUERIES, ...EVENT_TRIGGER_MANAGEMENT_QUERIES, ...AUTOMATION_RULE_MANAGEMENT_QUERIES, ...RULE_SUGGESTION_MANAGEMENT_QUERIES, ...ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERIES, ...DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERIES, ...schedulingQueries] as const;
export const querySchema = obj({ operation: { type:'string', enum: queries }, target: obj({ project_id: str, task_id: str }), arguments: obj({ offset: integer, limit: { type:'integer',minimum:1,maximum:100 }, section: { type:'string',enum:['detail','logs','runs','events','roles','source'] }, source: str, query: str, id:str, suggestion_id: { ...str, maxLength: 120 }, path: { type:'string', minLength:1, maxLength: BOARD_SCRIPTS_LIMITS.max_path_length }, prefix: { type:'string', maxLength: BOARD_DATA_LIMITS.max_path_length }, goal_id: { ...str, maxLength: 120 }, run_id: { ...str, maxLength: 120 }, trigger_id: { ...str, maxLength: 120 }, rule_id: { ...str, maxLength: 120 }, status: { type:'string', enum: [...new Set([...CARETAKING_GOAL_STATUSES, ...RULE_SUGGESTION_STATUSES, 'all', 'created', 'continued', 'script_done', 'script_skipped', 'script_escalated', 'script_failed_fallback', 'dispatched_ai', 'ignored', 'skipped_script', 'skipped_cooldown', 'skipped_budget', 'skipped_overlap', 'skipped_bot_dispatched', 'skipped_disabled', 'skipped_auth', 'skipped_dev_active', 'skipped_no_pr', 'failed', 'filtered'])] }, kind: { type:'string', enum: [...CARETAKING_GOAL_KINDS] }, slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length }, period_key: { ...str, maxLength: BOARD_REPORT_LIMITS.max_period_key_length }, environment: { ...str, maxLength: 64 }, revision:{type:'integer',minimum:1}, expected_revision:{type:'integer',minimum:1}, expected_scripts_revision:{type:'integer',minimum:0}, script_changes:{ type:'array', minItems:0, maxItems:20, items: boardScriptChangeSchema }, extension_patch: boardExtensionPatchSchema, run_dry_run: bool, include_dry_run: bool, summary:{ ...str, maxLength: 240 }, version:{type:'integer',minimum:1}, origin:{type:'string',enum:['builtin','repository','console']}, rule_origin:{type:'string',enum:[...AUTOMATION_RULE_ORIGINS]}, include_builtin:bool, include_content:bool, include_files:bool, include_deleted:bool, include_all:bool, refresh:bool, window: { type:'string', enum: [...DELIVERY_WINDOWS] }, include_timeseries: bool, only_breached: bool, baseline:str, plan: planSchema, subscription: subscriptionSchema, schedule_id: str, surface: { type:'string', enum:[...EVENT_SURFACES] }, events: { type:'array', minItems:0, maxItems:30, items:{ ...str, maxLength:80 } }, include_examples: bool, include_templates: bool, event: { type:'string', enum:[...AUTOMATION_RULE_EVENT_TYPES] }, event_type: { type:'string', maxLength: 80 }, source_kind: { type:'string', enum:['all','automation_rule','dispatch_ai','standing_rule','filtered'] }, outcome_category: { type:'string', enum:['all','matched','script_done','script_fallback','dispatched_ai','ignored','skipped','failed'] }, from_ms: integer, until_ms: integer, action_mode: { type:'string', enum:[...EVENT_TRIGGER_ACTION_MODES] }, filters: { type:'object' }, permissions: { type:'object' }, filter_script: { anyOf:[{ type:'string', maxLength: EVENT_FILTER_LIMITS.max_script_bytes }, { type:'null' }] }, script: { anyOf:[{ type:'string', maxLength: AUTOMATION_SCRIPT_LIMITS.max_script_bytes }, { type:'object' }, { type:'null' }] }, window_days: { type:'integer', minimum:1, maximum:7 } }) }, ['operation','target','arguments']);
export const commandSchema = obj({ operation: { type:'string',enum:Object.keys(commands) }, target: targetSchema, arguments: { type:'object' }, expected_revision: str,
  idempotency_key: { ...str,maxLength:240 }, source_conversation: { ...str,maxLength:240 }, source_message: { ...str,maxLength:240 } }, ['operation','target','arguments','expected_revision','idempotency_key','source_conversation','source_message']);

/** A small closed-schema validator shared by direct API and model tools; unknown authority fields are rejected. */
export function validate(schema: Json, value: any): void {
  if(schema.anyOf){if(!(schema.anyOf as Json[]).some(s=>{try{validate(s,value);return true;}catch{return false;}}))fail(400,'invalid_management_arguments');return;}
  if(schema.enum&&!(schema.enum as unknown[]).includes(value))fail(400,'invalid_management_arguments');
  switch(schema.type){
    case 'object': {
      if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'invalid_management_arguments');
      const properties=(schema.properties??{}) as Json;
      if((schema.required as string[]??[]).some(k=>!Object.hasOwn(value,k)))fail(400,'invalid_management_arguments');
      // `__proto__` is never a legitimate key. A closed schema also refuses `constructor`/`prototype`, but an open map
      // (additionalProperties !== false, such as the role-id keyed `role_concurrency`) may legally be keyed by either:
      // they are ordinary role names, and refusing them would make such a role impossible to configure.
      const open=schema.additionalProperties!==false;
      for(const [key,v] of Object.entries(value)){if(key==='__proto__'||!open&&['constructor','prototype'].includes(key))fail(400,'unexpected_management_field');if(Object.hasOwn(properties,key))validate(properties[key] as Json,v);else if(!open)fail(400,'unexpected_management_field');}
      break;
    }
    case 'string': if(typeof value!=='string'||value.includes('\0')||value.length<Number(schema.minLength??0)||value.length>Number(schema.maxLength??Number.MAX_SAFE_INTEGER))fail(400,'invalid_management_arguments');break;
    case 'integer': if(!Number.isSafeInteger(value)||value<Number(schema.minimum??0)||value>Number(schema.maximum??Number.MAX_SAFE_INTEGER))fail(400,'invalid_management_arguments');break;
    case 'number': if(typeof value!=='number'||!Number.isFinite(value)||value<Number(schema.minimum??-Infinity)||value>Number(schema.maximum??Infinity))fail(400,'invalid_management_arguments');break;
    case 'boolean': if(typeof value!=='boolean')fail(400,'invalid_management_arguments');break;
    case 'null': if(value!==null)fail(400,'invalid_management_arguments');break;
    case 'array': if(!Array.isArray(value)||value.length<Number(schema.minItems??0)||value.length>Number(schema.maxItems??100))fail(400,'invalid_management_arguments');else if(schema.items)for(const item of value)validate(schema.items as Json,item);break;
  }
}
const toolCommandBaseSchema = obj({
  operation: (commandSchema.properties as Json).operation,
  target: targetSchema,
  arguments: { type: 'object', description: 'Operation-specific arguments object. Call platform_call with action="describe" and endpoint="management/<operation>" to inspect exact fields and examples.' },
  expected_revision: str,
}, ['operation', 'target', 'arguments', 'expected_revision']);

export const toolQueryEnvelopeSchema = obj({
  operation: { type: 'string', enum: queries },
  target: obj({ project_id: str, task_id: str }),
  arguments: { type: 'object', description: 'Operation-specific query arguments object (pass {} when none are needed). Call platform_call with action="describe" and endpoint="query/<operation>" to inspect exact fields.' },
}, ['operation', 'target', 'arguments']);

export const toolCommandEnvelopeSchema = toolCommandBaseSchema;

/** Validates a management query against the full closed querySchema (shared by direct API, management_query, and platform_call). */
export function validateManagementQuery(value: unknown): void {
  validate(querySchema, value);
}

/**
 * Validates a management command envelope and its per-operation arguments schema in O(1) without shipping an
 * inline anyOf across all 70+ commands in every model request. Enforces the exact same closed-schema rules.
 */
export function validateManagementCommand(value: unknown): void {
  validate(toolCommandEnvelopeSchema, value);
  const record = value as Record<string, unknown>;
  const entry = commands[String(record.operation)];
  if (!entry) return fail(400, 'invalid_management_arguments');
  validate(entry.arguments, record.arguments);
}

interface ManagementQueryMeta {
  summary: string;
  targetRequired?: boolean;
  taskTarget?: boolean;
  argKeys?: readonly string[];
  requiredArgs?: readonly string[];
  argOverrides?: Record<string, Json>;
  exampleArgs?: Json;
}

const queryArgProperties = ((querySchema.properties as Json).arguments as Json).properties as Record<string, Json>;
const automationRuleStatusSchema: Json = { type: 'string', enum: ['active', 'paused', 'all'] };
const automationRunStatusSchema: Json = {
  type: 'string',
  enum: [
    'all', 'created', 'continued', 'script_done', 'script_skipped', 'script_escalated',
    'script_failed_fallback', 'dispatched_ai', 'ignored', 'skipped_script', 'skipped_cooldown',
    'skipped_budget', 'skipped_overlap', 'skipped_bot_dispatched', 'skipped_disabled',
    'skipped_auth', 'skipped_dev_active', 'skipped_no_pr', 'failed', 'filtered',
  ],
};
const caretakingGoalStatusSchema: Json = { type: 'string', enum: [...CARETAKING_GOAL_STATUSES] };
const ruleSuggestionStatusSchema: Json = { type: 'string', enum: [...RULE_SUGGESTION_STATUSES] };

const managementQueryMeta: Record<string, ManagementQueryMeta> = {
  list_projects: { summary: 'List authorized projects (and unstarted repositories administered by the user).', targetRequired: false, argKeys: ['offset', 'limit'] },
  list_tasks: { summary: 'List tasks for a project (or all authorized projects on management assistant) with status and revisions.', targetRequired: false, argKeys: ['offset', 'limit'] },
  get_task: { summary: 'Read one project task (detail, logs, runs, events, roles, or source).', targetRequired: true, taskTarget: true, argKeys: ['section', 'source', 'offset', 'limit'] },
  get_effective_config: { summary: 'Read effective project configuration, policies, labels, roles, and revision.', targetRequired: true, argKeys: [] },
  list_skills: { summary: 'List built-in, repository, and console skills available to a project.', targetRequired: true, argKeys: ['origin', 'query', 'include_builtin', 'offset', 'limit'] },
  get_skill: { summary: 'Read one skill and optionally its file contents.', targetRequired: true, argKeys: ['id', 'version', 'include_content'], requiredArgs: ['id'] },
  list_skill_versions: { summary: 'List immutable version history of one project skill.', targetRequired: true, argKeys: ['id', 'offset', 'limit'], requiredArgs: ['id'] },
  get_usage: { summary: 'Read model token and cost usage metrics for a project or authorized scope.', targetRequired: false, argKeys: ['offset', 'limit'] },
  list_audit: { summary: 'List management audit events for a project or authorized scope.', targetRequired: false, argKeys: ['offset', 'limit'] },
  get_capabilities: { summary: 'Inspect current actor capabilities and effective access.', targetRequired: false, argKeys: [] },
  search_knowledge: { summary: 'Search LaunchPad Project Knowledge notes for a project.', targetRequired: true, argKeys: ['query', 'offset', 'limit'] },
  read_knowledge: { summary: 'Read a LaunchPad Project Knowledge note by id.', targetRequired: true, argKeys: ['id', 'revision', 'baseline'], requiredArgs: ['id'] },
  knowledge_versions: { summary: 'List revision history of a LaunchPad Project Knowledge note by id.', targetRequired: true, argKeys: ['id', 'revision', 'baseline'], requiredArgs: ['id'] },
  get_computer_defaults: { summary: 'Read global virtual computer defaults (super_admin).', targetRequired: false, argKeys: [] },
  get_environment: { summary: 'Read a project virtual computer overlay configuration and status.', targetRequired: true, argKeys: [] },
  list_precompiled_images: { summary: 'List cached precompiled computer images and build status (super_admin).', targetRequired: false, argKeys: [] },
  list_project_secrets: { summary: 'List project secret environment metadata (never values).', targetRequired: true, argKeys: ['environment'] },
  get_board_config: { summary: 'Read public board visibility, origin, settings, and revision.', targetRequired: true, argKeys: [] },
  list_board_scripts: { summary: 'List scripts in the project independent board scripts directory.', targetRequired: true, argKeys: [] },
  read_board_script: { summary: 'Read one project board script file by path.', targetRequired: true, argKeys: ['path'], requiredArgs: ['path'] },
  list_board_data: { summary: 'List data files in the project public board data directory.', targetRequired: true, argKeys: ['prefix', 'offset', 'limit'] },
  read_board_data: { summary: 'Read one project board data file by path.', targetRequired: true, argKeys: ['path'], requiredArgs: ['path'] },
  list_board_oidc_rules: { summary: 'List GitHub Actions OIDC board data upload rules.', targetRequired: true, argKeys: [] },
  list_board_oidc_uploads: { summary: 'List recent OIDC board data uploads.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_board_task_data_rules: { summary: 'List task-scoped board data write rules.', targetRequired: true, argKeys: [] },
  list_board_task_data_writes: { summary: 'List recent task-scoped board data writes.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_board_extensions: { summary: 'List custom static-site public board extension tabs.', targetRequired: true, argKeys: [] },
  get_board_extension: { summary: 'Read configuration and status of one board extension tab.', targetRequired: true, argKeys: ['slug'], requiredArgs: ['slug'] },
  list_board_extension_runs: { summary: 'List recent dry-run and publish runs of a board extension.', targetRequired: true, argKeys: ['slug', 'offset', 'limit'], requiredArgs: ['slug'] },
  preview_board_extension_change: { summary: 'Preview board script/extension edits with live dry-run and diff.', targetRequired: true, argKeys: ['slug', 'expected_revision', 'expected_scripts_revision', 'summary', 'script_changes', 'extension_patch', 'run_dry_run'], requiredArgs: ['slug'] },
  get_board_report: { summary: 'Read public board Management tab roadmap and periodic reports.', targetRequired: true, argKeys: ['period_key'] },
  get_repo_overview: { summary: 'Read repository health overview, dimensions, and latest findings.', targetRequired: true, argKeys: [] },
  list_repo_goals: { summary: 'List repository internal roadmap milestones and improvement goals.', targetRequired: true, argKeys: ['status', 'kind'], argOverrides: { status: caretakingGoalStatusSchema } },
  get_repo_goal: { summary: 'Read one repository goal with evidence and linked objects (pass goal_id or id).', targetRequired: true, argKeys: ['goal_id', 'id'], exampleArgs: { goal_id: '<goal_id>' } },
  get_caretaking_run: { summary: 'Read details of one repository caretaking evaluation run (pass run_id or id).', targetRequired: true, argKeys: ['run_id', 'id'], exampleArgs: { run_id: '<run_id>' } },
  get_pr_metrics: { summary: 'Read PR delivery efficiency, merge P90, conflict ratio, and nightly health.', targetRequired: true, argKeys: ['window', 'include_timeseries'] },
  get_cross_repo_delivery_snapshot: { summary: 'Read cross-repository PR delivery metrics snapshot.', targetRequired: false, argKeys: ['window', 'only_breached'] },
  list_event_triggers: { summary: 'List project event triggers and webhook preflight warnings.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_event_trigger_runs: { summary: 'List recent execution runs of project event triggers.', targetRequired: true, argKeys: ['trigger_id', 'offset', 'limit'] },
  describe_event_schemas: { summary: 'Return exact Event JSON Schemas for automation or subscription scripts.', targetRequired: false, argKeys: ['surface', 'events', 'include_examples'] },
  describe_automation_script_sdk: { summary: 'Return deterministic QuickJS automation script SDK contract and templates.', targetRequired: false, argKeys: ['include_templates'] },
  preview_event_trigger_script: { summary: 'Dry-run a trigger filter or automation script over the last 7 days of historical events.', targetRequired: true, argKeys: ['event', 'action_mode', 'filters', 'permissions', 'filter_script', 'script'], requiredArgs: ['event'] },
  list_event_trigger_script_revisions: { summary: 'List script version history and self-heal proposals for an event trigger.', targetRequired: true, argKeys: ['trigger_id', 'offset', 'limit'], requiredArgs: ['trigger_id'] },
  list_automation_rules: { summary: 'List unified project automation rules ordered by priority.', targetRequired: true, argKeys: ['event_type', 'rule_origin', 'action_mode', 'status', 'include_deleted', 'offset', 'limit'], argOverrides: { status: automationRuleStatusSchema } },
  list_automation_runs: { summary: 'List unified project automation audit runs.', targetRequired: true, argKeys: ['rule_id', 'trigger_id', 'event_type', 'source_kind', 'outcome_category', 'status', 'from_ms', 'until_ms', 'offset', 'limit'], argOverrides: { status: automationRunStatusSchema } },
  list_rule_suggestions: { summary: 'List 0-LLM offline automation rule suggestions mined from dispatch history.', targetRequired: true, argKeys: ['status', 'event_type', 'refresh', 'offset', 'limit'], argOverrides: { status: ruleSuggestionStatusSchema } },
  get_rule_suggestion: { summary: 'Read detailed statistics, sample events, and candidate rule for one suggestion (pass id or suggestion_id).', targetRequired: true, argKeys: ['id', 'suggestion_id'], exampleArgs: { suggestion_id: '<suggestion_id>' } },
  get_actions_schedule_guard: { summary: 'Read Actions Schedule Guard settings, discovered workflows, and readiness.', targetRequired: true, argKeys: ['limit'] },
  list_actions_schedule_guard_dispatches: { summary: 'List recent Actions Schedule Guard fallback dispatches and late cancels.', targetRequired: true, argKeys: ['offset', 'limit'] },
  get_delivery_weekly_report: { summary: 'Read project Feishu delivery weekly report settings and recent runs.', targetRequired: true, argKeys: ['limit'] },
  list_schedules: { summary: 'List project-level scheduled tasks.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_subscriptions: { summary: 'List project-level event notification subscriptions.', targetRequired: true, argKeys: ['id', 'offset', 'limit'] },
  list_occurrences: { summary: 'List upcoming and recent occurrences of project schedules.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_notification_deliveries: { summary: 'List recent project notification delivery records.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_schedule_audit: { summary: 'List audit entries for project schedules and notifications.', targetRequired: true, argKeys: ['offset', 'limit'] },
  list_schedule_destinations: { summary: 'List authorized Feishu chat destinations with names and chat_ids.', targetRequired: true, argKeys: [] },
  preview_schedule: { summary: 'Preview next run times and validation for a project schedule plan.', targetRequired: true, argKeys: ['plan', 'schedule_id'], requiredArgs: ['plan'] },
  preview_subscription: { summary: 'Preview matching behavior for a project notification subscription.', targetRequired: true, argKeys: ['subscription', 'include_dry_run'], requiredArgs: ['subscription'] },
  list_schedule_migrations: { summary: 'List notification subscription migration records for a project.', targetRequired: true, argKeys: ['offset', 'limit'] },
};

/**
 * Recursively synthesizes a schema-valid example value for `describe` output so every published
 * query/command example strictly satisfies `validate()` on the first attempt.
 */
export function synthesizeSchemaExample(schema: Json, fieldName = 'value'): unknown {
  if (!schema || typeof schema !== 'object') return `<${fieldName}>`;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branches = schema.anyOf as Json[];
    const preferred = branches.find(branch => branch?.type !== 'null') ?? branches[0]!;
    return synthesizeSchemaExample(preferred, fieldName);
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  switch (schema.type) {
    case 'object': {
      const properties = (schema.properties ?? {}) as Record<string, Json>;
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      const out: Json = {};
      for (const key of required) {
        out[key] = Object.hasOwn(properties, key)
          ? synthesizeSchemaExample(properties[key]!, key)
          : `<${key}>`;
      }
      return out;
    }
    case 'array': {
      const minItems = Number(schema.minItems ?? 0);
      if (minItems <= 0) return [];
      const itemSchema = (schema.items ?? str) as Json;
      return Array.from({ length: minItems }, () => synthesizeSchemaExample(itemSchema, fieldName));
    }
    case 'integer': {
      const min = typeof schema.minimum === 'number' ? Math.ceil(schema.minimum) : 0;
      const max = typeof schema.maximum === 'number' ? Math.floor(schema.maximum) : Number.MAX_SAFE_INTEGER;
      if (min > 0) return Math.min(min, max);
      return Math.min(1, max);
    }
    case 'number': {
      const min = typeof schema.minimum === 'number' ? schema.minimum : 0;
      const max = typeof schema.maximum === 'number' ? schema.maximum : Number.MAX_SAFE_INTEGER;
      if (min > 0) return Math.min(min, max);
      return Math.min(1, max);
    }
    case 'boolean':
      return true;
    case 'null':
      return null;
    case 'string': {
      const minLen = typeof schema.minLength === 'number' ? schema.minLength : 0;
      const maxLen = typeof schema.maxLength === 'number' ? schema.maxLength : 200;
      const namedSamples: Record<string, string> = {
        send_time: '09:00',
        timezone: 'Asia/Shanghai',
        slug: 'example-tab',
        period_key: '2026-W01',
        cron: '0 9 * * 1',
        path: 'index.js',
      };
      let sample = namedSamples[fieldName] ?? `<${fieldName}>`;
      if (sample.length > maxLen) sample = sample.slice(0, maxLen);
      if (sample.length < minLen) sample = sample.padEnd(minLen, 'x');
      return sample;
    }
    default:
      return `<${fieldName}>`;
  }
}

export function managementQuerySummary(operation: string): string {
  return managementQueryMeta[operation]?.summary ?? `Run management query "${operation}".`;
}

/** Focused JSON Schema and example for one management query (`platform_call` action="describe" endpoint="query/<op>"). */
export function describeManagementQuery(
  operation: string,
  options: { requireProjectTarget?: boolean } = {},
): { summary: string; schema: Json; example: Json } | null {
  if (!(queries as readonly string[]).includes(operation)) return null;
  const meta = managementQueryMeta[operation];
  const argProps: Record<string, Json> = meta?.argKeys
    ? Object.fromEntries(meta.argKeys.filter(k => Object.hasOwn(queryArgProperties, k)).map(k => [k, meta.argOverrides?.[k] ?? queryArgProperties[k]!]))
    : queryArgProperties;
  const requiredArgs = [...(meta?.requiredArgs ?? [])];
  const targetRequired = options.requireProjectTarget === true || meta?.targetRequired !== false;
  const targetObj = meta?.taskTarget
    ? obj({ project_id: str, task_id: str }, ['project_id', 'task_id'])
    : targetRequired
      ? obj({ project_id: str }, ['project_id'])
      : obj({ project_id: str, task_id: str });
  const argsSchema = obj(argProps, requiredArgs);
  const topRequired: string[] = [];
  if (targetRequired) topRequired.push('target');
  if (requiredArgs.length > 0) topRequired.push('arguments');
  const schema = obj({
    target: targetObj,
    arguments: argsSchema,
  }, topRequired);
  const exampleTarget = meta?.taskTarget
    ? { project_id: '<project_id_or_owner/repo>', task_id: '<task_id>' }
    : targetRequired
      ? { project_id: '<project_id_or_owner/repo>' }
      : {};
  const exampleArgs: Json = meta?.exampleArgs
    ? { ...meta.exampleArgs }
    : (synthesizeSchemaExample(argsSchema, 'arguments') as Json);
  return {
    summary: managementQuerySummary(operation),
    schema,
    example: { target: exampleTarget, arguments: exampleArgs },
  };
}

/** Focused JSON Schema and example for one management command (`platform_call` action="describe" endpoint="management/<op>"). */
export function describeManagementCommand(operation: string): { summary: string; description: string; capability: string; schema: Json; example: Json } | null {
  const entry = commands[operation];
  if (!entry) return null;
  const isTaskOp = operation.startsWith('task.') && operation !== 'task.create';
  const isPlatformOp = operation === 'computer.update_defaults' || operation === 'computer.cancel_build';
  const cmdTarget = isTaskOp ? obj({ project_id: str, task_id: str }, ['project_id', 'task_id']) : targetSchema;
  const schema = obj({
    target: cmdTarget,
    arguments: entry.arguments,
    expected_revision: str,
  }, ['target', 'arguments', 'expected_revision']);
  const sampleArgs = synthesizeSchemaExample(entry.arguments, 'arguments') as Json;
  return {
    summary: entry.description.split(/[。；;]/)[0]?.trim() || entry.description,
    description: entry.description,
    capability: entry.capability,
    schema,
    example: {
      target: isPlatformOp
        ? { project_id: 'platform' }
        : isTaskOp
          ? { project_id: '<project_id_or_owner/repo>', task_id: '<task_id>' }
          : { project_id: '<project_id_or_owner/repo>' },
      arguments: sampleArgs,
      expected_revision: '<current_revision>',
    },
  };
}

export const managementTools = [
  { type:'function',function:{name:'management_query',description:'Read scoped persisted management facts. Never invent status, logs, costs or configuration. Call platform_call with action="describe" and endpoint="query/<operation>" for exact argument fields when needed. list_schedule_destinations gives each Feishu chat its chat_id and name (the group name, or the Feishu name of the person in a private chat; null when none is known yet). Chat names and chat_ids are not secrets: show them as returned, never shorten or mask them, and refer to chats by name. When a name is null, say it is not known yet instead of guessing one.',parameters:toolQueryEnvelopeSchema} },
  { type:'function',function:{name:'management_command',description:'Execute an authorized business command. Read its current revision first. Call platform_call with action="describe" and endpoint="management/<operation>" to inspect exact per-operation arguments before unfamiliar writes. Authorized commands execute directly without an approval step. A management_revision_conflict refusal means the configuration changed after your read; its detail.current_revision is the current revision: check that your command still fits the current configuration, then retry once with that revision.',parameters:toolCommandEnvelopeSchema} },
];
