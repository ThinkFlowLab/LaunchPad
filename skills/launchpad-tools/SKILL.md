---
name: launchpad-tools
description: Discover, inspect, and invoke LaunchPad platform capabilities through the unified platform_call tool (list, describe, call) across management queries/commands, GitHub writes, project task mutations, Feishu messaging/cards/schedules/subscriptions, own tasks, media attachments, repository checkout, and feedback.
---

# LaunchPad Unified Platform Tool (`platform_call`)

LaunchPad keeps high-frequency, lightweight read-only lookups as direct first-class tools and consolidates heavy or lower-frequency platform operations behind a single unified entry tool: **`platform_call`**.

## 1. Three-Step Workflow (`list` -> `describe` -> `call`)

`platform_call` accepts:

```json
{
  "action": "list" | "describe" | "call",
  "domain": "<optional domain filter for list>",
  "endpoint": "<domain>/<name> (required for describe and call)",
  "arguments": { "...": "endpoint-specific arguments for call" }
}
```

1. **Discover authorized endpoints (`action: "list"`)**:
   - Returns **only** the endpoints currently permitted by live binding/role permissions, repository scope, turn mode (e.g. strict read-only event subscriptions), and feature flags.
   - Pass `"domain"` (for example `"management"`, `"query"`, `"feishu"`, `"tasks"`, `"github"`, `"own_tasks"`, `"media"`, `"computer"`, `"feedback"`) to keep listings short.
2. **Inspect exact schema on demand (`action: "describe"`)**:
   - Pass `"endpoint": "<domain>/<name>"` before calling an unfamiliar or complex endpoint.
   - Returns `arguments_schema` (exact JSON Schema) and a concrete `example`.
   - Unauthorized or unavailable endpoints return `tool_not_allowed` without exposing their schemas.
3. **Invoke (`action: "call"`)**:
   - Executes directly through the platform's single-source permission, ceiling, revision, idempotency, redaction, and audit guards.
   - If any argument is missing or invalid, the error response includes `expected_arguments` (required fields, schema, and example) so you can self-correct in one turn.

## 2. Direct Tools vs `platform_call`

Keep calling lightweight direct tools in parallel on turn 1 whenever answering read-only questions:

- **Scope & chat**: `list_projects`, `list_chat_members`, `search_conversation_history`, `read_conversation_summary`, `read_conversation_message`
- **GitHub read-only**: `github_read`, `github_search`, `read_job_log`, `list_open_pull_requests`
- **Task read-only**: `list_project_tasks`, `read_project_task`
- **Media viewing**: `list_message_resources`, `read_message_text`, `read_message_resource`, `view_message_image`, `view_workspace_image`
- **Runtime / web / computer**: `read_tool_result`, `read_skill`, `stay_silent`, `web_search`, `web_read`, and assistant computer basics (`run_command`, `read_file`, `write_file`, `list_files`, `delete_file` — or native Pi tools)

Use **`platform_call`** for the domain endpoints below.

## 3. Command Domain Quick Reference

| Domain | Endpoints | Typical Use | Reference Guide |
|---|---|---|---|
| `query` | `query/<operation>` | Scoped management facts (`get_effective_config`, `search_knowledge`, `get_repo_overview`, `get_pr_metrics`, `list_automation_rules`, `get_actions_schedule_guard`, `list_schedules`, etc.) | [Management Queries & Commands](references/management.md) |
| `management` | `management/<operation>` | Authorized configuration, roles, skills, knowledge, automation rules, schedules, overview goals, and PR metrics commands (requires `expected_revision`) | [Management Queries & Commands](references/management.md) |
| `github` | `github/write` | Scoped GitHub REST writes (Issues, comments, reviews, labels, assignees, workflow dispatches, authorized merges, hosted media) | [GitHub Writes & Media](references/github-write.md) |
| `tasks` | `tasks/create`, `tasks/manage` | Delegate new project team tasks or pause/cancel/retry/update instructions/contracts | [Project Tasks, Own Tasks & Checkout](references/tasks.md) |
| `own_tasks` | `own_tasks/start`, `own_tasks/continue`, `own_tasks/list`, `own_tasks/read`, `own_tasks/manage` | Side-question background sub-conversations returning concise conclusions | [Project Tasks, Own Tasks & Checkout](references/tasks.md) |
| `computer` | `computer/checkout` | Check out an authorized repository/ref onto your assistant computer | [Project Tasks, Own Tasks & Checkout](references/tasks.md) |
| `feishu` | `feishu/card`, `feishu/reply_target`, `feishu/send_message`, `feishu/personal_pr_merge` | Feishu Card JSON 2.0 staging, explicit reply targeting, progress messages, personal PR merge confirmation cards | [Feishu Messaging, Cards & Media](references/feishu-messaging-cards.md) |
| `feishu` | `feishu/schedules`, `feishu/subscriptions`, `feishu/script_assist` | Chat timers, unified 33-event Feishu subscriptions, read-only filter-script repair assistance | [Feishu Schedules & Subscriptions](references/feishu-schedules-subscriptions.md) |
| `media` | `media/import_resource`, `media/attach_resource`, `media/attach_workspace_file`, `media/create_reply_file` | Import Feishu attachments to computer or attach files to the final reply | [Feishu Messaging, Cards & Media](references/feishu-messaging-cards.md) |
| `feedback` | `feedback/submit` | Submit write-only product/platform feedback with automatic diagnostic snapshot | [Feishu Messaging, Cards & Media](references/feishu-messaging-cards.md) |

> **Note for Management Assistant (`management-assistant`)**: On the management assistant surface, `platform_call` registers only the `query/*` and `management/*` domains (while `management_query`, `management_command`, `github_write`, Feishu cards/schedules/subscriptions, own tasks, media, and feedback remain direct tools). Call `platform_call` with `action: "list"` or `action: "describe"` on `query/<op>` / `management/<op>` whenever you need exact per-operation argument schemas before calling either interface.
