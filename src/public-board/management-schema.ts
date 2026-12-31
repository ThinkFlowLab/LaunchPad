import type { Json } from '../core/security.js';
import { bool, obj, str } from '../management/catalog-base.js';
import { BOARD_CONFIG_LIMITS, BOARD_EXTENSION_LIMITS, type BOARD_MANAGEMENT_COMMANDS, BUILTIN_BOARD_TABS } from './config.js';
import { BOARD_SCRIPTS_LIMITS } from './scripts.js';
import {
  BOARD_DATA_LIMITS,
  BOARD_OIDC_ALLOWED_EVENTS,
  BOARD_OIDC_LIMITS,
  BOARD_TASK_DATA_ALLOWED_EXTENSIONS,
  BOARD_TASK_DATA_LIMITS,
} from './data.js';
import {
  BOARD_REPORT_BADGE_TONES,
  BOARD_REPORT_HEALTH_STATUSES,
  BOARD_REPORT_ISSUE_FILTER_SCOPES,
  BOARD_REPORT_LIMITS,
  BOARD_REPORT_PR_FILTER_SCOPES,
  BOARD_REPORT_ROADMAP_STATUSES,
  BOARD_REPORT_SECTION_LAYOUTS,
  BOARD_REPORT_TASK_STATUSES,
  BOARD_REPORT_WEEKLY_STATUSES,
  BOARD_REPORT_WIDGET_PLACEMENTS,
} from './reports.js';

const boardExtensionWebhookSchema = obj({
  event: { type: 'string', enum: ['workflow_run', 'release', 'push'] },
  action: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
  workflow: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
  branch: { anyOf: [{ type: 'string', maxLength: 160 }, { type: 'null' }] },
  conclusions: { anyOf: [{ type: 'array', maxItems: 12, items: { type: 'string', maxLength: 32 } }, { type: 'null' }] },
  paths: { anyOf: [{ type: 'array', maxItems: BOARD_EXTENSION_LIMITS.max_paths_per_webhook, items: { ...str, maxLength: 200 } }, { type: 'null' }] },
}, ['event']);
const boardExtensionTriggersSchema = obj({
  webhooks: { type: 'array', maxItems: BOARD_EXTENSION_LIMITS.max_webhooks_per_extension, items: boardExtensionWebhookSchema },
  schedule: { anyOf: [obj({ cron: { ...str, maxLength: 120 }, timezone: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'null' }] } }, ['cron']), { type: 'null' }] },
  cooldown_ms: { type: 'integer', minimum: 0, maximum: BOARD_EXTENSION_LIMITS.max_cooldown_ms },
});
const boardExtensionRuntimeSchema = obj({
  timeout_seconds: { type: 'integer', minimum: BOARD_EXTENSION_LIMITS.min_timeout_seconds, maximum: BOARD_EXTENSION_LIMITS.max_timeout_seconds },
  secret_environment: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
  ssh_target_aliases: { type: 'array', maxItems: BOARD_EXTENSION_LIMITS.max_ssh_targets_per_extension, items: { ...str, maxLength: 64 } },
  github_read: bool,
  max_output_bytes: { type: 'integer', minimum: BOARD_EXTENSION_LIMITS.min_max_output_bytes, maximum: BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin },
});

export const boardScriptChangeSchema = obj({
  op: { type: 'string', enum: ['upsert', 'delete'] },
  path: { type: 'string', minLength: 1, maxLength: BOARD_SCRIPTS_LIMITS.max_path_length },
  content: { type: 'string' },
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  executable: bool,
}, ['op', 'path']);

export const boardExtensionPatchSchema = obj({
  title: { ...str, maxLength: BOARD_EXTENSION_LIMITS.title_max_length },
  sort_order: { type: 'integer', minimum: 0, maximum: 10000 },
  enabled: bool,
  command: { ...str, maxLength: BOARD_EXTENSION_LIMITS.command_max_length },
  output_dir: { anyOf: [{ type: 'string', maxLength: BOARD_EXTENSION_LIMITS.output_dir_max_length }, { type: 'null' }] },
  routing_mode: { type: 'string', enum: ['static', 'spa'] },
  triggers: boardExtensionTriggersSchema,
  runtime: boardExtensionRuntimeSchema,
});
const boardBranchLineSchema = obj({
  key: { ...str, maxLength: 31 },
  ref: { ...str, maxLength: 128 },
  historical_refs: {
    type: 'array',
    maxItems: BOARD_CONFIG_LIMITS.max_historical_refs_per_line,
    items: obj({
      ref: { ...str, maxLength: 128 },
      before: { ...str, maxLength: 40 },
    }, ['ref', 'before']),
  },
}, ['key', 'ref']);
const boardBuiltinTabSchema = obj({
  id: { type: 'string', enum: [...BUILTIN_BOARD_TABS] },
  enabled: bool,
}, ['id', 'enabled']);

const boardReportRoadmapItemSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  target_date: { type: 'string', maxLength: 40 },
  status: { type: 'string', enum: [...BOARD_REPORT_ROADMAP_STATUSES] },
  progress: { type: 'integer', minimum: 0, maximum: 100 },
  summary: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
}, ['title']);

const boardReportProgressUpdateSchema = obj({
  id: { type: 'string', maxLength: 64 },
  at: { type: 'string', maxLength: 40 },
  text: { ...str, maxLength: BOARD_REPORT_LIMITS.max_progress_update_length },
}, ['text']);

const boardReportPlanChangeLogSchema = obj({
  id: { type: 'string', maxLength: 64 },
  at: { type: 'string', maxLength: 40 },
  action: { type: 'string', enum: ['adjust', 'defer', 'close'] },
  reason: { ...str, maxLength: BOARD_REPORT_LIMITS.max_change_reason_length },
  adjusted_title: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_title_length },
}, ['action', 'reason']);

const boardReportWeeklyItemSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  status: { type: 'string', enum: [...BOARD_REPORT_WEEKLY_STATUSES] },
  progress: { type: 'integer', minimum: 0, maximum: 100 },
  note: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
  refs: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_refs_per_item, items: { ...str, maxLength: 64 } },
  locked_plan: bool,
  origin_period_key: { anyOf: [{ type: 'string', maxLength: BOARD_REPORT_LIMITS.max_period_key_length }, { type: 'null' }] },
  origin_item_id: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
  original_title: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_title_length },
  original_target: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
  original_owner: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_owner_length },
  progress_updates: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_progress_updates_per_item, items: boardReportProgressUpdateSchema },
  change_log: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_change_log_per_item, items: boardReportPlanChangeLogSchema },
}, ['title']);

const boardReportNextWeekItemSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  target: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
  owner: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_owner_length },
}, ['title']);

const boardReportTaskItemSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  status: { type: 'string', enum: [...BOARD_REPORT_TASK_STATUSES] },
  progress: { type: 'integer', minimum: 0, maximum: 100 },
  owner: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_owner_length },
  note: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
  refs: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_refs_per_item, items: { ...str, maxLength: 64 } },
}, ['title']);

const boardReportLabelRuleSchema: Json = obj({
  op: { type: 'string', enum: ['label', 'and', 'or', 'not'] },
  label: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_filter_label_length },
  rules: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: true } },
  rule: { type: 'object', additionalProperties: true },
}, ['op']);

const boardReportPrFilterGroupSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  scope: { type: 'string', enum: [...BOARD_REPORT_PR_FILTER_SCOPES] },
  rule: boardReportLabelRuleSchema,
  max_items: { type: 'integer', minimum: 1, maximum: BOARD_REPORT_LIMITS.max_filter_group_items },
}, ['title', 'rule']);

const boardReportIssueFilterGroupSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  scope: { type: 'string', enum: [...BOARD_REPORT_ISSUE_FILTER_SCOPES] },
  rule: boardReportLabelRuleSchema,
  max_items: { type: 'integer', minimum: 1, maximum: BOARD_REPORT_LIMITS.max_filter_group_items },
}, ['title', 'rule']);

const boardReportFilterGroupsSchema = obj({
  prs: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_filter_groups_per_kind, items: boardReportPrFilterGroupSchema },
  issues: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_filter_groups_per_kind, items: boardReportIssueFilterGroupSchema },
});

const boardReportBadgeSchema = obj({
  text: { ...str, maxLength: 48 },
  tone: { type: 'string', enum: [...BOARD_REPORT_BADGE_TONES] },
}, ['text']);

const boardReportCustomItemSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  status_label: { type: 'string', maxLength: 40 },
  tone: { type: 'string', enum: [...BOARD_REPORT_BADGE_TONES] },
  detail: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_note_length },
  owner: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_owner_length },
  url: { anyOf: [{ type: 'string', maxLength: BOARD_REPORT_LIMITS.max_url_length }, { type: 'null' }] },
}, ['title']);

const boardReportEmbeddedWidgetSchema = obj({
  id: { type: 'string', maxLength: 64 },
  slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
  title: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_title_length },
  entry: { type: 'string', maxLength: 240 },
  placement: { type: 'string', enum: [...BOARD_REPORT_WIDGET_PLACEMENTS] },
  height: { type: 'integer', minimum: 240, maximum: 2400 },
}, ['slug']);

const boardReportEcosystemSectionSchema = obj({
  layout: { type: 'string', enum: [...BOARD_REPORT_SECTION_LAYOUTS] },
  badges: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_custom_section_badges, items: boardReportBadgeSchema },
  items: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_custom_section_items, items: boardReportCustomItemSchema },
  markdown: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_markdown_length },
});

const boardReportCustomSectionSchema = obj({
  id: { type: 'string', maxLength: 64 },
  title: { ...str, maxLength: BOARD_REPORT_LIMITS.max_title_length },
  subtitle: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_subtitle_length },
  enabled: bool,
  layout: { type: 'string', enum: [...BOARD_REPORT_SECTION_LAYOUTS] },
  badges: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_custom_section_badges, items: boardReportBadgeSchema },
  items: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_custom_section_items, items: boardReportCustomItemSchema },
  markdown: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_markdown_length },
}, ['title']);

const boardReportHighlightsSchema = obj({
  prs: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_highlights_per_kind, items: { type: 'integer', minimum: 1 } },
  issues: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_highlights_per_kind, items: { type: 'integer', minimum: 1 } },
});

export const boardCommands = {
  'board.settings.update': {
    capability: 'config.write',
    arguments: obj({
      title_label: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
      stale_days: { type: 'integer', minimum: 1, maximum: 3650 },
      review_sla_days: { type: 'integer', minimum: 1, maximum: 365 },
      pr_idle_days: { type: 'integer', minimum: 1, maximum: 3650 },
      branch_lines: { type: 'array', maxItems: 20, items: boardBranchLineSchema },
      internal_contributors: { anyOf: [{ type: 'array', maxItems: 500, items: { ...str, maxLength: 64 } }, { type: 'null' }] },
      builtin_tabs: { type: 'array', minItems: BUILTIN_BOARD_TABS.length, maxItems: BUILTIN_BOARD_TABS.length, items: boardBuiltinTabSchema },
    }),
    description: '更新项目公开看板的基础配置（副标题、Issue/PR 阈值、多分支线、内部贡献者名单与内置 5 页签显隐顺序）；仅项目管理员与超管个人管理助手可用。',
  },
  'board.script.save': {
    capability: 'config.write',
    arguments: obj({
      path: { type: 'string', minLength: 1, maxLength: BOARD_SCRIPTS_LIMITS.max_path_length },
      content: { type: 'string' },
      encoding: { type: 'string', enum: ['utf8', 'base64'] },
      executable: bool,
    }, ['path', 'content']),
    description: '在项目级独立看板脚本目录中新建或覆盖保存脚本文件（仅在构建自定义静态标签时以只读目录 $BOARD_SCRIPTS_DIR 注入，不挂载到日常项目电脑；保存前强制执行凭据防泄漏校验，仅个人管理助手可用）。',
  },
  'board.script.delete': {
    capability: 'config.write',
    arguments: obj({
      path: { type: 'string', minLength: 1, maxLength: BOARD_SCRIPTS_LIMITS.max_path_length },
    }, ['path']),
    description: '删除项目级独立看板脚本目录中的指定脚本文件（仅个人管理助手可用）。',
  },
  'board.data.save': {
    capability: 'config.write',
    arguments: obj({
      path: { type: 'string', minLength: 1, maxLength: BOARD_DATA_LIMITS.max_path_length },
      content: { type: 'string' },
      encoding: { type: 'string', enum: ['utf8', 'base64'] },
    }, ['path', 'content']),
    description: '向项目看板数据存储目录（$BOARD_DATA_DIR，在构建自定义静态标签时以只读非可执行方式注入）写入或覆盖数据文件；写入前强制执行凭据防泄漏校验（仅个人管理助手可用）。',
  },
  'board.data.delete': {
    capability: 'config.write',
    arguments: obj({
      path: { type: 'string', minLength: 1, maxLength: BOARD_DATA_LIMITS.max_path_length },
    }, ['path']),
    description: '删除项目看板数据存储目录（$BOARD_DATA_DIR）中的指定数据文件（仅个人管理助手可用）。',
  },
  'board.oidc_rule.save': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80 },
      name: { ...str, maxLength: BOARD_OIDC_LIMITS.max_name_length },
      enabled: bool,
      workflow: { ...str, maxLength: BOARD_OIDC_LIMITS.max_workflow_length },
      refs: { type: 'array', minItems: 1, maxItems: BOARD_OIDC_LIMITS.max_refs_per_rule, items: { ...str, maxLength: BOARD_OIDC_LIMITS.max_ref_length } },
      events: { type: 'array', minItems: 1, maxItems: BOARD_OIDC_ALLOWED_EVENTS.length, items: { type: 'string', enum: [...BOARD_OIDC_ALLOWED_EVENTS] } },
      environment: { anyOf: [{ type: 'string', maxLength: BOARD_OIDC_LIMITS.max_environment_length }, { type: 'null' }] },
      path_prefix: { type: 'string', maxLength: BOARD_DATA_LIMITS.max_path_length },
      allow_overwrite: bool,
      trigger_extensions: { type: 'array', maxItems: BOARD_OIDC_LIMITS.max_trigger_extensions, items: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length } },
      max_file_bytes: { type: 'integer', minimum: BOARD_OIDC_LIMITS.min_file_bytes, maximum: BOARD_OIDC_LIMITS.max_file_bytes },
    }),
    description: '创建（省略 id）或更新（传 id）GitHub Actions OIDC 看板数据上传规则，限定允许写入 $BOARD_DATA_DIR 的 workflow、分支/标签 ref、非 PR 事件、可选 environment、目录前缀与自动触发重建的自定义静态标签（仅个人管理助手可用）。',
  },
  'board.oidc_rule.delete': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80 },
    }, ['id']),
    description: '删除指定的 GitHub Actions OIDC 看板数据上传规则（仅个人管理助手可用）。',
  },
  'board.task_data_rule.save': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80 },
      name: { ...str, maxLength: BOARD_TASK_DATA_LIMITS.max_name_length },
      enabled: bool,
      path_prefix: { ...str, maxLength: BOARD_DATA_LIMITS.max_path_length },
      allow_overwrite: bool,
      allowed_extensions: { type: 'array', minItems: 1, maxItems: BOARD_TASK_DATA_ALLOWED_EXTENSIONS.length, items: { type: 'string', enum: [...BOARD_TASK_DATA_ALLOWED_EXTENSIONS] } },
      max_file_bytes: { type: 'integer', minimum: BOARD_TASK_DATA_LIMITS.min_file_bytes, maximum: BOARD_TASK_DATA_LIMITS.max_file_bytes },
      trigger_extensions: { type: 'array', maxItems: BOARD_TASK_DATA_LIMITS.max_trigger_extensions, items: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length } },
    }),
    description: '创建（省略 id）或更新（传 id）AI 任务受窄写入 $BOARD_DATA_DIR 的授权规则（限定非空 path_prefix、安全数据扩展名、大小与覆写策略、以及写入后自动重建的 trigger_extensions；仅个人管理助手与管理员可用）。',
  },
  'board.task_data_rule.delete': {
    capability: 'config.write',
    arguments: obj({
      id: { ...str, maxLength: 80 },
    }, ['id']),
    description: '删除指定的 AI 任务看板数据写入规则（仅个人管理助手与管理员可用）。',
  },
  'board.extension.save': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
      title: { ...str, maxLength: BOARD_EXTENSION_LIMITS.title_max_length },
      sort_order: { type: 'integer', minimum: 0, maximum: 10000 },
      enabled: bool,
      command: { ...str, maxLength: BOARD_EXTENSION_LIMITS.command_max_length },
      output_dir: { anyOf: [{ type: 'string', maxLength: BOARD_EXTENSION_LIMITS.output_dir_max_length }, { type: 'null' }] },
      routing_mode: { type: 'string', enum: ['static', 'spa'] },
      triggers: boardExtensionTriggersSchema,
      runtime: boardExtensionRuntimeSchema,
    }, ['slug']),
    description: '创建或更新项目公开看板自定义静态站标签配置（构建命令、产物目录、static/spa 路由模式、Webhook/定时触发器与窄授权；每次构建默认检出可信默认分支并只读注入 $BOARD_SCRIPTS_DIR；仅个人管理助手可用）。',
  },
  'board.extension.run': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
      mode: { type: 'string', enum: ['dry_run', 'publish'] },
      draft: obj({
        command: { ...str, maxLength: BOARD_EXTENSION_LIMITS.command_max_length },
        output_dir: { anyOf: [{ type: 'string', maxLength: BOARD_EXTENSION_LIMITS.output_dir_max_length }, { type: 'null' }] },
        routing_mode: { type: 'string', enum: ['static', 'spa'] },
        runtime: boardExtensionRuntimeSchema,
      }),
    }, ['slug']),
    description: '在项目电脑隔离工作区确定性构建自定义静态站标签（零 LLM Token）：mode=dry_run 试跑返回脱敏日志与产物文件清单预览且不改动线上站点；mode=publish 校验通过后原子发布上线（仅个人管理助手可用）。',
  },
  'board.extension.delete': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
    }, ['slug']),
    description: '删除项目公开看板自定义静态标签及其运行记录、私有增量状态目录与线上静态站产物（不影响项目看板脚本目录；仅个人管理助手可用）。',
  },
  'board.report.roadmap.save': {
    capability: 'config.write',
    arguments: obj({
      roadmap: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_roadmap_items, items: boardReportRoadmapItemSchema },
      defaults: obj({
        show_roadmap: bool,
        default_window: { type: 'string', enum: ['7d', '30d'] },
        embedded_widgets: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_embedded_widgets, items: boardReportEmbeddedWidgetSchema },
      }),
      filter_groups: boardReportFilterGroupsSchema,
    }),
    description: 'Save project-level Roadmap milestones, default display preferences (including optional embedded custom static widgets from this repository), and PR/Issue boolean label filter groups (AND/OR/NOT label combinations) for the public board Management (#management) tab. Fails closed on secret/credential detection; takes effect immediately without container rebuilds.',
  },
  'board.report.period.save': {
    capability: 'config.write',
    arguments: obj({
      period_key: { ...str, maxLength: BOARD_REPORT_LIMITS.max_period_key_length },
      period_label: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_period_label_length },
      health_status: { type: 'string', enum: [...BOARD_REPORT_HEALTH_STATUSES] },
      executive_summary: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_executive_summary_length },
      highlights: boardReportHighlightsSchema,
      legacy_issues: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_legacy_issues, items: boardReportTaskItemSchema },
      weekly_plan: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_weekly_plan_items, items: boardReportWeeklyItemSchema },
      next_week_plan: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_next_week_plan_items, items: boardReportNextWeekItemSchema },
      quality_tasks: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_quality_tasks, items: boardReportTaskItemSchema },
      ecosystem_section: boardReportEcosystemSectionSchema,
      custom_sections: { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_custom_sections, items: boardReportCustomSectionSchema },
      roadmap_snapshot: {
        anyOf: [
          { type: 'array', maxItems: BOARD_REPORT_LIMITS.max_roadmap_items, items: boardReportRoadmapItemSchema },
          { type: 'null' },
        ],
      },
    }, ['period_key']),
    description: 'Create or update a weekly/periodic report for the public board Management (#management) tab (overall health, rich Markdown executive summary with optional uploaded bitmap images, legacy issues, weekly plan progress, next week plan, fixed quality hardening tasks and ecosystem/customer progress section, highlights, and 0..N generic full-width custom_sections in items or safe Markdown mode). Ad-hoc weekly_plan items not planned in the previous period may be added freely during an active period (with locked_plan omitted/false and no origin_period_key) and are displayed on the board as newly added; locked_plan=true and origin_period_key are reserved for items rolled over from an earlier period\'s next_week_plan. Committed weekly_plan items carried over from an earlier period (locked_plan=true) cannot be silently edited or deleted: append progress_updates to log progress, or record an explicit change_log entry with action (adjust/defer/close) and reason when adjusting or closing. Once a period has passed the global seal cutoff (default: Monday 00:00 Asia/Shanghai), has been superseded by a newer period, or was sealed, the entire historical period is permanently read-only and rejects edits. Omitted fields preserve existing values when updating an active period; fails closed on secret detection and updates data/report.json immediately.',
  },
  'board.report.period.rollover': {
    capability: 'config.write',
    arguments: obj({
      period_key: { ...str, maxLength: BOARD_REPORT_LIMITS.max_period_key_length },
      source_period_key: { anyOf: [{ ...str, maxLength: BOARD_REPORT_LIMITS.max_period_key_length }, { type: 'null' }] },
      period_label: { type: 'string', maxLength: BOARD_REPORT_LIMITS.max_period_label_length },
      overwrite: bool,
      clear_section_content: bool,
    }, ['period_key']),
    description: 'Create a new management report period by rolling over an earlier period: atomically seals the source period with frozen Roadmap, filter-group, R&D/test metrics and extension summaries, carries over previous next_week_plan items into this period\'s locked weekly_plan, carries over unfinished legacy_issues and quality_tasks, and preserves custom_sections ordering and structure.',
  },
  'board.report.period.delete': {
    capability: 'config.write',
    arguments: obj({
      period_key: { ...str, maxLength: BOARD_REPORT_LIMITS.max_period_key_length },
    }, ['period_key']),
    description: 'Delete an active, unsealed draft management report period without committed or recorded history from the public board Management (#management) tab. Sealed, elapsed, superseded, or audited historical periods cannot be deleted.',
  },
} satisfies Record<(typeof BOARD_MANAGEMENT_COMMANDS)[number], {
  capability: 'config.write';
  arguments: Json;
  description: string;
}>;
