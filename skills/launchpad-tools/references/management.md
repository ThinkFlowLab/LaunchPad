# Management Queries (`query/*`) & Commands (`management/*`)

All management queries and commands come from the single control-plane catalog (`src/management/catalog.ts`). Permissions are checked live on every call; group assistants never see or execute `board.*` or `project_secrets.*` operations.

## 1. Calling Pattern

### Read (`query/<operation>`)

```json
{
  "action": "call",
  "endpoint": "query/get_effective_config",
  "arguments": {
    "target": { "project_id": "owner/repo" },
    "arguments": {}
  }
}
```

- Always inspect exact fields for unfamiliar queries with `action: "describe"`, `endpoint: "query/<operation>"`.
- Common read domains:
  - **Config & roles**: `query/get_effective_config`, `query/list_skills`, `query/get_skill`, `query/list_skill_versions`, `query/get_environment`, `query/get_usage`, `query/list_audit`
  - **Project knowledge**: `query/search_knowledge`, `query/read_knowledge`, `query/knowledge_versions`
  - **Automation & triggers**: `query/list_automation_rules`, `query/list_automation_runs`, `query/list_rule_suggestions`, `query/get_rule_suggestion`, `query/list_event_triggers`, `query/list_event_trigger_runs`, `query/describe_event_schemas`, `query/describe_automation_script_sdk`, `query/preview_event_trigger_script`, `query/list_event_trigger_script_revisions`
  - **Actions schedule guard & schedules**: `query/get_actions_schedule_guard`, `query/list_actions_schedule_guard_dispatches`, `query/list_schedules`, `query/list_subscriptions`, `query/list_occurrences`, `query/list_schedule_destinations`, `query/preview_schedule`, `query/preview_subscription`
  - **Overview & PR metrics**: `query/get_repo_overview`, `query/list_repo_goals`, `query/get_repo_goal`, `query/get_caretaking_run`, `query/get_pr_metrics`, `query/get_delivery_weekly_report`
  - **Public board & secrets (management assistant only)**: `query/get_board_config`, `query/get_board_report`, `query/list_board_extensions`, `query/get_board_extension`, `query/preview_board_extension_change`, `query/list_project_secrets`

### Write (`management/<operation>`)

Every management command requires `target`, `arguments`, and `expected_revision` (read first from `query/get_effective_config`, `query/get_task`, or the relevant query):

```json
{
  "action": "call",
  "endpoint": "management/actions_schedule_guard.update",
  "arguments": {
    "target": { "project_id": "owner/repo" },
    "arguments": { "enabled": true, "grace_minutes": 15 },
    "expected_revision": "<revision-from-query>"
  }
}
```

## 2. Revision Conflicts & Idempotency

- Always read the current revision first; never fabricate `expected_revision`.
- If a command returns `management_revision_conflict`, check `detail.current_revision`, verify the change still fits the updated state, and retry once with that revision.
- Only a succeeded command receipt proves the effect took place.

## 3. Common Command Groups

- **Project & roles**: `management/project.update`, `management/manager.update`, `management/roles.update`, `management/skill.save`, `management/skill.import`, `management/skill.delete`
- **Knowledge**: `management/knowledge.revise`
- **Automation & rule suggestions**: `management/automation_rule.save`, `management/automation_rule.reorder`, `management/rule_suggestion.adopt`, `management/rule_suggestion.dismiss`, `management/event_trigger.save`, `management/event_trigger.pause`, `management/event_trigger.resume`, `management/event_trigger.delete`, `management/event_trigger.rollback_script`, `management/event_trigger.apply_script_proposal`
- **Schedules & Actions Schedule Guard**: `management/actions_schedule_guard.update`, `management/actions_schedule_guard.scan`, `management/schedule.register`, `management/schedule.update`, `management/schedule.pause`, `management/schedule.resume`, `management/schedule.delete`, `management/schedule.run-now`, `management/notification.register`, `management/subscription.update`, `management/subscription.pause`, `management/subscription.resume`, `management/subscription.delete`, `management/notification.retry`
- **Overview & metrics**: `management/overview.goal_save`, `management/overview.goal_link`, `management/overview.goal_status`, `management/overview.finding_state`, `management/overview.evaluate_now`, `management/pr_metrics.settings.update`, `management/delivery_weekly_report.update`, `management/delivery_weekly_report.send_now`
- **Board & secrets (management assistant only)**: `management/board.*`, `management/project_secrets.add`

Call `platform_call` with `action: "describe"` and `endpoint: "management/<operation>"` before submitting any unfamiliar command so every required and nested field matches the closed schema on the first attempt. For project automation rules, 0-LLM rule suggestions, mandatory Chinese permission checklists, and Actions Schedule Guard SOPs, consult `automation-rules/SKILL.md`.
