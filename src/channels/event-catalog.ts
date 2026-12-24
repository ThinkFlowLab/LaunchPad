import type { Json } from '../core/security.js';
import {
  PERSONAL_EVENT_FILTERS_SCHEMA,
  type PersonalEventFilters,
} from '../events/personal-filters.js';
import {
  EVENT_FILTER_LIMITS,
  GITHUB_FEED_EVENT_TYPES,
  PLATFORM_ALERT_EVENT_TYPES,
} from '../events/types.js';

export const DELIVERY_MODES = ['direct_template', 'assistant_readonly'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];
export const DELIVERY_MODE_SET: ReadonlySet<string> = new Set(DELIVERY_MODES);

export const PROJECT_SCOPES = ['selected', 'all_accessible'] as const;
export type ProjectScope = (typeof PROJECT_SCOPES)[number];
export const PROJECT_SCOPE_SET: ReadonlySet<string> = new Set(PROJECT_SCOPES);

export const GITHUB_CHANNEL_EVENT_TYPES = GITHUB_FEED_EVENT_TYPES;

export const PLATFORM_ALERT_CHANNEL_EVENT_TYPES = PLATFORM_ALERT_EVENT_TYPES;

export const PLATFORM_CHANNEL_EVENT_TYPES = [
  'task.needs_human',
  'task.completed',
  'review.published',
  'board_data.uploaded',
  ...PLATFORM_ALERT_EVENT_TYPES,
] as const;

export const CHANNEL_EVENT_TYPES = [
  ...GITHUB_CHANNEL_EVENT_TYPES,
  ...PLATFORM_CHANNEL_EVENT_TYPES,
] as const;

export type ChannelEventType = typeof CHANNEL_EVENT_TYPES[number];
export const CHANNEL_EVENT_TYPE_SET: ReadonlySet<string> = new Set(CHANNEL_EVENT_TYPES);

/**
 * Compatibility aliases mapping GitHub/personal-delegate event names to canonical `channel_event_feed`
 * channel event types so callers never trigger missing-match or duplicate deliveries for the same comment/review.
 */
export const CHANNEL_EVENT_TYPE_ALIASES: Readonly<Record<string, ChannelEventType>> = {
  'issue_comment.created': 'issue.commented',
  'pull_request_review.submitted': 'pull_request.review_submitted',
};

export const CHANNEL_EVENT_CONCLUSIONS = [
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
  'success',
  'neutral',
  'skipped',
] as const;

export const CHANNEL_EVENT_TRIGGER_EVENTS = [
  'schedule',
  'push',
  'pull_request',
  'workflow_dispatch',
  'release',
  'merge_group',
  'workflow_call',
  'repository_dispatch',
] as const;

export const CHANNEL_EVENT_TASK_OUTCOMES = [
  'needs_human',
  'waiting_permission',
  'waiting_configuration',
  'waiting_environment',
  'waiting_publication',
  'needs_replan',
  'issue_filed',
  'human_decision',
  'failed',
  'pr_opened',
  'completed',
  'cancelled',
] as const;

export const CHANNEL_EVENT_TASK_SOURCES = [
  'actions.run_failed',
  'event_trigger',
  'issue_dev',
  'pr_dev',
  'review',
  'schedule',
  'manual',
  'dispatch',
] as const;

export const CHANNEL_EVENT_REVIEW_CONCLUSIONS = [
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
  'ready_for_development',
  'needs_information',
  'human_decision_required',
  'no_code_change',
  'must_fix',
  'suggestions_only',
  'clean',
] as const;

export const CHANNEL_EVENT_BOARD_SOURCES = ['oidc', 'task'] as const;

export const CHANNEL_EVENT_LIMITS = {
  max_subscriptions_per_chat: 30,
  max_projects_per_subscription: 50,
  max_events_per_subscription: CHANNEL_EVENT_TYPES.length,
  max_aggregate_ms: 3_600_000,
  max_aggregate_ms_direct: 86_400_000,
  max_cooldown_ms: 86_400_000,
  min_triggers_per_day: 1,
  max_triggers_per_day: 100,
  max_triggers_per_day_direct: 500,
  default_triggers_per_day: 20,
  default_triggers_per_day_direct: 100,
  min_script_error_escalations_per_day: EVENT_FILTER_LIMITS.min_error_escalations_per_day,
  max_script_error_escalations_per_day: EVENT_FILTER_LIMITS.max_error_escalations_per_day,
  default_script_error_escalations_per_day: EVENT_FILTER_LIMITS.default_error_escalations_per_day,
  max_filter_script_bytes: EVENT_FILTER_LIMITS.max_script_bytes,
  max_batch_size: 20,
  max_array_filter_items: 30,
  max_filter_item_length: 120,
  max_name_length: 100,
  max_prompt_length: 8000,
  feed_retention_ms: 14 * 86_400_000,
  dry_run_window_ms: 7 * 86_400_000,
  dry_run_scan_limit: 500,
  delivery_retention_ms: 30 * 86_400_000,
  min_deliveries_retained_per_sub: 200,
} as const;

export interface ChannelEventFilters {
  workflow?: string;
  workflow_run_name?: string;
  job_name?: string;
  branch?: string;
  conclusions?: string[];
  trigger_events?: string[];
  exclude_bot_dispatched?: boolean;
  labels_any?: string[];
  labels_none?: string[];
  authors?: string[];
  assignees?: string[];
  base_branch?: string;
  path_patterns?: string[];
  keywords_any?: string[];
  exclude_actors?: string[];
  task_outcomes?: string[];
  task_sources?: string[];
  review_conclusions?: string[];
  board_sources?: string[];
  rule_ids?: string[];
}

export type QuietPolicy = 'defer' | 'drop';

export interface ChannelEventSubscriptionSpec {
  name: string;
  delivery_mode: DeliveryMode;
  prompt: string;
  filter_script: string | null;
  project_scope: ProjectScope;
  projects: string[];
  events: ChannelEventType[];
  filters: ChannelEventFilters;
  personal_filters: PersonalEventFilters;
  timezone: string;
  aggregate_ms: number;
  cooldown_ms: number;
  quiet_start: string | null;
  quiet_end: string | null;
  quiet_policy: QuietPolicy;
  max_triggers_per_day: number;
  max_script_error_escalations_per_day: number;
  write_policy: 'read_only';
}

export interface ChannelEventDeliveryLink {
  number: number | null;
  url: string;
  title?: string | null;
  state?: string | null;
}

export interface ChannelNormalizedEvent {
  event_key: string;
  project_id: string;
  repository: string;
  event_type: ChannelEventType;
  dedup_key: string;
  created_at: number;
  payload: Json;
}

export const CHANNEL_EVENT_METADATA: Readonly<Record<ChannelEventType, { category: 'github' | 'platform'; label: string; alert?: boolean }>> = {
  'issue.opened': { category: 'github', label: 'Issue 新建' },
  'issue.labeled': { category: 'github', label: 'Issue 打标签' },
  'issue.closed': { category: 'github', label: 'Issue 关闭' },
  'issue.commented': { category: 'github', label: 'Issue/PR 评论' },
  'issue.assigned': { category: 'github', label: 'Issue 指派' },
  'issue.edited': { category: 'github', label: 'Issue 编辑' },
  'issue.reopened': { category: 'github', label: 'Issue 重新打开' },
  'pull_request.opened': { category: 'github', label: 'PR 新建' },
  'pull_request.ready_for_review': { category: 'github', label: 'PR 转为待检视' },
  'pull_request.merged': { category: 'github', label: 'PR 已合入' },
  'pull_request.closed': { category: 'github', label: 'PR 未合入关闭' },
  'pull_request.review_submitted': { category: 'github', label: 'PR 检视提交' },
  'pull_request_review_comment.created': { category: 'github', label: 'PR 行内评审评论' },
  'pull_request.synchronize': { category: 'github', label: 'PR 推送新提交' },
  'pull_request.review_requested': { category: 'github', label: 'PR 请求检视' },
  'pull_request.labeled': { category: 'github', label: 'PR 打标签' },
  'pull_request.assigned': { category: 'github', label: 'PR 指派' },
  'pull_request.edited': { category: 'github', label: 'PR 编辑' },
  'pull_request.reopened': { category: 'github', label: 'PR 重新打开' },
  'workflow_run.completed': { category: 'github', label: 'Actions 工作流完成' },
  'workflow_job.completed': { category: 'github', label: 'Actions 作业完成' },
  'check_run.completed': { category: 'github', label: 'PR 检查完成' },
  'release.published': { category: 'github', label: 'Release 发布' },
  'task.needs_human': { category: 'platform', label: '平台任务需人工处理' },
  'task.completed': { category: 'platform', label: '平台任务完成' },
  'review.published': { category: 'platform', label: 'AI 检视已发布' },
  'board_data.uploaded': { category: 'platform', label: '看板数据已上传' },
  'task.failed': { category: 'platform', label: '任务失败', alert: true },
  'ci.failed': { category: 'platform', label: 'CI 失败', alert: true },
  'ci.recovered': { category: 'platform', label: 'CI 恢复', alert: true },
  'approval.tightened': { category: 'platform', label: '审批门禁收紧', alert: true },
  'review.pruning.suggested': { category: 'platform', label: '检视规则裁剪建议', alert: true },
  'review.hotspot.concurrency': { category: 'platform', label: '热点目录并发预警', alert: true },
};

export const FILTER_PROPERTIES_SCHEMA: Json = {
  workflow: { type: 'string', maxLength: 160, description: 'Glob matching workflow name or .github/workflows/*.yml path.' },
  workflow_run_name: { type: 'string', maxLength: 160, description: 'Case-insensitive glob matching dynamic workflow run_name / display_title (e.g. "L3 UI E2E*"). Works for workflow_run.completed, workflow_job.completed, and task.* events linked to a workflow run.' },
  job_name: { type: 'string', maxLength: 160, description: 'Case-insensitive glob matching workflow_job name.' },
  branch: { type: 'string', maxLength: 160, description: 'Glob matching branch name (head_branch / base_branch / tag).' },
  conclusions: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...CHANNEL_EVENT_CONCLUSIONS] } },
  trigger_events: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...CHANNEL_EVENT_TRIGGER_EVENTS] }, description: 'Workflow trigger events (schedule also matches Actions Schedule Guard fallback runs).' },
  exclude_bot_dispatched: { type: 'boolean', description: 'Exclude workflow runs dispatched by AI tasks/github_write while keeping human runs and Actions Schedule Guard fallbacks.' },
  labels_any: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
  labels_none: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
  authors: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
  assignees: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
  base_branch: { type: 'string', maxLength: 160 },
  path_patterns: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 160 }, description: 'Glob patterns matching changed files or board data paths.' },
  keywords_any: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 }, description: 'Case-insensitive substring keywords matching title, summary, body excerpt, or run title.' },
  exclude_actors: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
  task_outcomes: { type: 'array', maxItems: 12, items: { type: 'string', enum: [...CHANNEL_EVENT_TASK_OUTCOMES] } },
  task_sources: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...CHANNEL_EVENT_TASK_SOURCES] } },
  review_conclusions: { type: 'array', maxItems: 12, items: { type: 'string', enum: [...CHANNEL_EVENT_REVIEW_CONCLUSIONS] } },
  board_sources: { type: 'array', maxItems: 2, items: { type: 'string', enum: [...CHANNEL_EVENT_BOARD_SOURCES] } },
  rule_ids: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } },
};

export const conversationSubscriptionName = 'conversation_subscriptions';

function buildSubscriptionTool(forManagementAssistant: boolean) {
  const actions = forManagementAssistant
    ? ['groups', 'describe_schema', 'list', 'preview_dry_run', 'create', 'update', 'pause', 'resume', 'delete', 'history']
    : ['describe_schema', 'list', 'preview_dry_run', 'create', 'update', 'pause', 'resume', 'delete', 'history'];
  return {
    type: 'function' as const,
    function: {
      name: conversationSubscriptionName,
      description:
        `Unified Feishu event subscriptions supporting two delivery_mode options across all ${CHANNEL_EVENT_TYPES.length} GitHub and LaunchPad platform/alert events: `
        + '(1) "direct_template" (deterministic zero-LLM Chinese template notifications via notification_outbox with personal hit tags like @你/请求你检视/指派给你/命中 CODEOWNERS, personal profile quiet-hours dual clocks, incident aggregation, ci.failed->ci.recovered parent_id linking, unknown-delivery manual retry, optional Stage 1 filters, personal_filters on private chats, and optional QuickJS filter_script; prompt is optional/omitted — recommended default for personal @me / review-request / assignment reminders). '
        + '(2) "assistant_readonly" (default when omitted; wakes this chat\'s assistant in strict read-only mode to analyze, report with Markdown or a Feishu card, or stay_silent; prompt is required; never write actions during subscription turns). '
        + (forManagementAssistant
          ? 'In a Feishu private chat, omit group_id to manage this private chat\'s personal subscriptions; call action "groups" to list bound Feishu groups you may manage, your active personal chats, and your GitHub identity binding status, and pass group_id (or chat_id from Web console) to manage a specific chat\'s subscriptions. '
            + 'For private chats (p2p) ONLY: set project_scope="all_accessible" (omitting projects or passing []) to dynamically cover all repositories you currently have access to within this Feishu app connector\'s allowed tenant scope (updates automatically on permission changes), or project_scope="selected" (default) with explicit projects; and optionally set personal_filters ({mentions_me, review_requested_for_me, assigned_to_me, codeowner_me, authored_by_me, exclude_self?}) to match events personally relevant to your bound GitHub account (positive conditions combine with OR; exclude_self defaults to true; requires a bound GitHub identity when any positive condition is enabled — if missing, guide the user to bind GitHub at #/identity first). Group chats strictly forbid project_scope="all_accessible" and personal_filters and require explicit projects in the group\'s bound scope. '
          : 'Manages this bound group\'s own event subscriptions; subscribed projects are strictly restricted to this group\'s bound scope (list_projects). Always specify explicit projects (repository full_name owner/repo, never wildcard). ')
        + `Always specify explicit events from the ${CHANNEL_EVENT_TYPES.length}-event catalog (including issue.opened/labeled/closed/commented/assigned/edited/reopened, pull_request.opened/ready_for_review/merged/closed/review_submitted/synchronize/review_requested/labeled/assigned/edited/reopened, pull_request_review_comment.created, workflow_run.completed, workflow_job.completed, check_run.completed, release.published, and platform/alert events). `
        + 'Use filters (and personal_filters for private chats) for deterministic narrowing first, and optionally add a pure JavaScript filter_script (QuickJS WASM sandbox, <= 16 KiB, zero I/O) defining `function filter(event, helpers)` returning `{ decision: "ignore" | "match" | "unknown" | "error", reason: string, tags?: string[] }`. '
        + 'Call action "describe_schema" first before authoring or editing filter_script so you use exact Event JSON Schema fields and helpers rather than guessing; then call preview_dry_run to verify matches over the last 7 days of recorded events with zero LLM cost. '
        + 'Actions: '
        + (forManagementAssistant ? 'groups (list manageable groups, personal chats & GitHub binding status), ' : '')
        + (forManagementAssistant
          ? 'describe_schema {events?}, list, preview_dry_run {delivery_mode?, project_scope?, projects?, events, filters?, personal_filters?, filter_script?, aggregate_ms?, quiet_start?, quiet_end?, quiet_policy?, timezone?}, '
            + 'create {name, delivery_mode?, prompt?, filter_script?, project_scope?, projects?, events, filters?, personal_filters?, timezone?, aggregate_ms?, cooldown_ms?, quiet_start?, quiet_end?, quiet_policy?, max_triggers_per_day?, max_script_error_escalations_per_day?, enabled?}, '
          : 'describe_schema {events?}, list, preview_dry_run {delivery_mode?, projects, events, filters?, filter_script?, aggregate_ms?, quiet_start?, quiet_end?, quiet_policy?, timezone?}, '
            + 'create {name, delivery_mode?, prompt?, filter_script?, projects, events, filters?, timezone?, aggregate_ms?, cooldown_ms?, quiet_start?, quiet_end?, quiet_policy?, max_triggers_per_day?, max_script_error_escalations_per_day?, enabled?}, ')
        + 'update {id, plus only changed fields}, pause {id}, resume {id}, delete {id}, history {id, limit?}. '
        + 'For assistant_readonly, write prompt as clear handling instructions for the read-only assistant callback (what to summarize, links to include, and when to call stay_silent).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: actions },
          ...(forManagementAssistant
            ? {
                group_id: { type: 'string', maxLength: 64, description: 'Target bound group id (internal id or Feishu oc_... chat_id from action "groups") when managing a Feishu group subscription.' },
                chat_id: { type: 'string', maxLength: 64, description: 'Target Feishu chat id (internal id or Feishu oc_... chat_id for a group or personal chat from action "groups").' },
              }
            : {}),
          id: { type: 'string', maxLength: 64, description: 'Subscription ID for update/pause/resume/delete/history.' },
          name: { type: 'string', maxLength: CHANNEL_EVENT_LIMITS.max_name_length },
          delivery_mode: {
            type: 'string',
            enum: [...DELIVERY_MODES],
            description: '"direct_template" for zero-LLM deterministic Chinese template notifications (recommended default for personal @me/review/assignee alerts; supports personal quiet hours, incident recovery linking, and unknown manual retry), or "assistant_readonly" (default when omitted) for read-only assistant analysis & reporting.',
          },
          prompt: {
            type: 'string',
            maxLength: CHANNEL_EVENT_LIMITS.max_prompt_length,
            description: 'Required for delivery_mode="assistant_readonly"; omitted or empty for delivery_mode="direct_template".',
          },
          filter_script: {
            anyOf: [
              {
                type: 'string',
                maxLength: CHANNEL_EVENT_LIMITS.max_filter_script_bytes,
                description: 'Optional ES2020 JavaScript defining `function filter(event, helpers)` returning `{ decision: "ignore" | "match" | "unknown" | "error", reason: string, tags?: string[] }`. Runs in isolated QuickJS WASM sandbox (<= 16 KiB, 16 MiB RAM, 80 ms hard interrupt, zero I/O). Reference `event.data.changed_files` or add `// @requires pr.changed_files` to trigger on-demand PR file fetching.',
              },
              { type: 'null' },
            ],
          },
          ...(forManagementAssistant
            ? {
                project_scope: {
                  type: 'string',
                  enum: [...PROJECT_SCOPES],
                  description: 'Private chat (p2p) only: "selected" (default, explicit projects array required) or "all_accessible" (dynamically matches all repositories you currently have access to within this Feishu app connector\'s allowed tenant scope; omit projects or pass []). Group chats only allow "selected".',
                },
              }
            : {}),
          projects: {
            type: 'array',
            minItems: forManagementAssistant ? 0 : 1,
            maxItems: CHANNEL_EVENT_LIMITS.max_projects_per_subscription,
            items: { type: 'string', maxLength: 200 },
            description: forManagementAssistant
              ? 'Explicit repository full names (owner/name) or project IDs in scope. Required (>= 1 item) when project_scope="selected" or for any group chat; omit or pass [] when project_scope="all_accessible" in a private chat. Wildcards are forbidden.'
              : 'Explicit repository full names (owner/name) or project IDs in scope. Wildcards are forbidden.',
          },
          events: {
            type: 'array',
            minItems: 1,
            maxItems: CHANNEL_EVENT_LIMITS.max_events_per_subscription,
            items: { type: 'string', enum: [...CHANNEL_EVENT_TYPES] },
          },
          filters: {
            type: 'object',
            properties: FILTER_PROPERTIES_SCHEMA,
            additionalProperties: false,
          },
          ...(forManagementAssistant
            ? {
                personal_filters: {
                  ...PERSONAL_EVENT_FILTERS_SCHEMA,
                  description: 'Private chat (p2p) only: personal GitHub semantic filters matching your bound GitHub identity (positive conditions combine with OR; exclude_self defaults to true when any positive condition is enabled). Group chats strictly forbid personal_filters.',
                },
              }
            : {}),
          timezone: { type: 'string', maxLength: 64 },
          aggregate_ms: { type: 'integer', minimum: 0, maximum: CHANNEL_EVENT_LIMITS.max_aggregate_ms_direct },
          cooldown_ms: { type: 'integer', minimum: 0, maximum: CHANNEL_EVENT_LIMITS.max_cooldown_ms },
          quiet_start: { anyOf: [{ type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, { type: 'null' }] },
          quiet_end: { anyOf: [{ type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, { type: 'null' }] },
          quiet_policy: { type: 'string', enum: ['defer', 'drop'] },
          max_triggers_per_day: { type: 'integer', minimum: CHANNEL_EVENT_LIMITS.min_triggers_per_day, maximum: CHANNEL_EVENT_LIMITS.max_triggers_per_day_direct },
          max_script_error_escalations_per_day: {
            type: 'integer',
            minimum: CHANNEL_EVENT_LIMITS.min_script_error_escalations_per_day,
            maximum: CHANNEL_EVENT_LIMITS.max_script_error_escalations_per_day,
            description: 'Daily cap on waking the assistant (or failing open in direct_template) for distinct filter_script errors before circuit-breaking (default 5).',
          },
          enabled: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
  };
}

export const groupConversationSubscriptionTool = buildSubscriptionTool(false);
export const managementConversationSubscriptionTool = buildSubscriptionTool(true);

export const eventFilterScriptAssistName = 'event_filter_script_assist';

/**
 * Strict read-only + controlled-proposal tool offered ONLY during read-only Feishu event subscription callback turns.
 * Prevents prompt injection from mutating subscriptions directly while allowing the assistant to inspect canonical
 * Event JSON Schemas, verify a proposed script patch via 7-day dry-run, and emit a Feishu confirmation card that
 * requires a real authorized human click to apply.
 */
export const eventFilterScriptAssistTool = {
  type: 'function' as const,
  function: {
    name: eventFilterScriptAssistName,
    description:
      'Read-only helper available during event subscription callback turns (especially when filter_script returned "unknown" or "error"). '
      + 'Never directly modifies any subscription. Actions: '
      + '1) describe_schema {events?}: inspect exact Event JSON Schema (Draft 2020-12), helpers API, and examples. '
      + '2) preview_dry_run {filter_script}: test a candidate filter_script against the last 7 days of recorded events for THIS subscription (zero LLM cost, returns before/after four-state comparison). '
      + '3) propose_script_update {filter_script, summary}: send at most ONE interactive Feishu confirmation card with a controlled "应用更新后的筛选脚本" button so an authorized human maintainer can review the diff + 7-day dry-run comparison and click to apply.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['describe_schema', 'preview_dry_run', 'propose_script_update'] },
        events: {
          type: 'array',
          minItems: 1,
          maxItems: CHANNEL_EVENT_LIMITS.max_events_per_subscription,
          items: { type: 'string', enum: [...CHANNEL_EVENT_TYPES] },
          description: 'Optional event types to inspect for describe_schema (defaults to the current subscription events).',
        },
        filter_script: {
          type: 'string',
          maxLength: CHANNEL_EVENT_LIMITS.max_filter_script_bytes,
          description: 'Candidate JavaScript filter_script defining function filter(event, helpers) for preview_dry_run or propose_script_update.',
        },
        summary: {
          type: 'string',
          maxLength: 300,
          description: 'Concise Simplified Chinese summary of what this script update fixes or refines (required for propose_script_update).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
};
