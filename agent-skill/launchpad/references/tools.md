# Launchpad Agent API — Curated Tool Reference

All tools below are available through:
- **Web API Tool Call**: `POST /api/agent/v1/tools/<tool_name>` with `Authorization: Bearer <token>` and `Content-Type: application/json`
- **MCP Streamable HTTP**: `POST /api/agent/v1/mcp` (`tools/list`, `tools/call`)
- **REST Aliases**: listed in the REST column where provided (`:project` accepts numeric ID or URL-encoded `owner%2Frepo`).

> Fetch the exact live JSON Schema for any tool at runtime via `GET /api/agent/v1/tools/<tool_name>` or `tools/list`.

## Scope Model

| Scope | Granted Capabilities | Intended Use |
| --- | --- | --- |
| `read` | `tasks.read`, `knowledge.read`, `audit.read` | Read projects, config, tasks/logs, knowledge, skills, overview/goals, computer status, schedules, usage, audit. **Personal events self-service exception**: also permits managing your own personal Agent event subscriptions (`events_subscription_save`/`delete`, marked `read_only: false`), 48h inbox consumption/ACK (`events_ack`, marked `read_only: false`), and WebSocket/SSE push strictly within your readable projects (never mutates project config or GitHub). |
| `tasks` | `tasks.write`, `tasks.manage_own` | Create/control governed tasks, manage overview goals/findings/caretaking evaluations, and upload personal hosted images (`media_upload`) as the project user. |
| `knowledge` | `knowledge.write` | Create/update/delete/restore versioned project knowledge files. |
| `board` | `config.write` (human admin only) | Read/update public board settings, manage board scripts & data (`$BOARD_SCRIPTS_DIR` / `$BOARD_DATA_DIR`), configure GitHub Actions OIDC upload rules and AI task board-data write rules, and configure/dry-run/publish/delete custom static-site tabs. |
| `config` | `config.write`, `roles.edit`, `schedules.manage` | Update project policy/Manager/skills/computer overlay, create/update/control schedules and project event-triggered AI task rules, list/add-only project secret placeholders. |

Explicitly **excluded** from Agent API (even for `super_admin` tokens):
- Token minting/revocation, login/OAuth/session management, role delegation (`platform.manage`, `grants.manage`).
- Reading or overwriting secret plaintext values, model API keys, or GitHub App private keys.
- Deleting repositories or modifying global platform compute defaults.

## Tool Catalog

### 1. Identity & Projects

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `whoami` | *(any valid token)* | Read | `GET /api/agent/v1/whoami` | Inspect authenticated user, token metadata, scopes, accessible projects, and enabled tools. |
| `projects_list` | `read` | Read | `GET /api/agent/v1/projects` | List accessible projects with enabled state, capability ceiling, and config gaps. |
| `project_get_config` | `read` | Read | `GET /api/agent/v1/projects/:project/config` | Read effective project config, `revision`, Manager prompt/rules, roles, and skill summary. |

### 2. Tasks & Execution

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `personal_jobs_list` | `tasks` | Read | `POST /api/agent/v1/tools/personal_jobs_list` | List private assignments for this token in `project`. Never relay them to shared channels. |
| `personal_job_update` | `tasks` | Write | `POST /api/agent/v1/tools/personal_job_update` | Provide `project`, `job_id`, `expected_revision` and `action`. Claim before work. Use progress, complete or fail with a summary. Only complete accepts an optional existing PR number. |
| `tasks_list` | `read` | Read | `GET /api/agent/v1/projects/:project/tasks` | List recent tasks for a project (or all accessible projects). |
| `task_get` | `read` | Read | `GET /api/agent/v1/projects/:project/tasks/:taskId` | Read task `detail`, `logs`, `runs`, `events`, or `roles` (`section` param). |
| `task_create` | `tasks` | Write | `POST /api/agent/v1/projects/:project/tasks` | Create a governed task with `request` + `contract` (`goal`, `scope`, `criteria`, `endpoint`), optional `writes` (including narrow `workflow_dispatch` / `board_data`), `workflow_dispatch_policy`, and `board_data_rule_ids`. |
| `task_control` | `tasks` | Write | `POST /api/agent/v1/projects/:project/tasks/:taskId/control` | Control a task: `action` in `pause`, `cancel`, `retry`, `adopt-config`, `priority`, `instructions`, `contract`, `relate`. |
| `media_upload` | `tasks` | Write | `POST /api/agent/v1/projects/:project/media` (raw image bytes; preferred) | Upload a PNG/JPEG/GIF/WebP image (≤5 MiB, detected by file header, ignores `Content-Type`) and return `{url, markdown, format, bytes}`. Unified tool/MCP uses `project` + `content_base64` (prefer raw REST or `launchpad.py media-upload` for normal images). Links are public to anyone holding them (even for private repos) and returned only once; upload to the repository where the image will be used for `fetch_github_media`. Per-person rolling quota: 180 images/hour and 1 GiB/24h across tokens and projects. |

### 3. Public Board & Custom Static-Site Tabs

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `board_get_config` | `board` | Read | `GET /api/agent/v1/projects/:project/board` | Read board settings, independent board origin, built-in tabs, branch lines, publish status. |
| `board_update_settings` | `board` | Write | `PATCH /api/agent/v1/projects/:project/board` | Update subtitle, SLA/stale thresholds, branch lines, internal contributors, built-in tabs. |
| `board_scripts_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/scripts` | List files in `$BOARD_SCRIPTS_DIR` with byte sizes and quota limits. |
| `board_script_read` | `board` | Read | `GET /api/agent/v1/projects/:project/board/scripts?path=...` | Read one script/asset from `$BOARD_SCRIPTS_DIR`. |
| `board_script_save` | `board` | Write | `PUT /api/agent/v1/projects/:project/board/scripts` | Save/overwrite a file in `$BOARD_SCRIPTS_DIR` (`encoding`: `utf8` or `base64`; scanned fail-closed). |
| `board_script_delete` | `board` | Delete | `DELETE /api/agent/v1/projects/:project/board/scripts` | Delete a file from `$BOARD_SCRIPTS_DIR`. |
| `board_data_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/data` | List files in `$BOARD_DATA_DIR` (supports `prefix`, `offset`, `limit`) with quota usage. |
| `board_data_read` | `board` | Read | `GET /api/agent/v1/projects/:project/board/data?path=...` | Read one data file from `$BOARD_DATA_DIR`. |
| `board_data_save` | `board` | Write | `PUT /api/agent/v1/projects/:project/board/data` | Save/overwrite a file in `$BOARD_DATA_DIR` (`encoding`: `utf8` or `base64`; scanned fail-closed including gzip). |
| `board_data_delete` | `board` | Delete | `DELETE /api/agent/v1/projects/:project/board/data` | Delete a file from `$BOARD_DATA_DIR`. |
| `board_oidc_rules_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/oidc-rules` | List GitHub Actions OIDC upload rules, canonical `audience`, ingest endpoints, allowed events, and limits. |
| `board_oidc_rule_save` | `board` | Write | `PUT /api/agent/v1/projects/:project/board/oidc-rules` | Create (omit `id`) or update (pass `id`) a GitHub Actions OIDC upload rule (workflow, refs, non-PR events, prefix, `trigger_extensions`). |
| `board_oidc_rule_delete` | `board` | Delete | `DELETE /api/agent/v1/projects/:project/board/oidc-rules/:ruleId` | Delete a GitHub Actions OIDC board upload rule. |
| `board_oidc_uploads_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/oidc-uploads` | List recent GitHub Actions OIDC upload receipts (workflow, ref, `run_id`, paths, bytes, triggered tabs). |
| `board_task_data_rules_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/task-data-rules` | List AI task `$BOARD_DATA_DIR` write rules, allowed data extensions, and quota limits. |
| `board_task_data_rule_save` | `board` | Write | `PUT /api/agent/v1/projects/:project/board/task-data-rules` | Create (omit `id`) or update (pass `id`) an AI task `$BOARD_DATA_DIR` write rule (non-empty `path_prefix`, data extensions, `allow_overwrite`, `trigger_extensions`). |
| `board_task_data_rule_delete` | `board` | Delete | `DELETE /api/agent/v1/projects/:project/board/task-data-rules/:ruleId` | Delete an AI task board data write rule. |
| `board_task_data_writes_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/task-data-writes` | List recent AI task `write_board_data` audit receipts (both `written` and `rejected`). |
| `board_extensions_list` | `board` | Read | `GET /api/agent/v1/projects/:project/board/extensions` | List custom static-site tabs configured for a project. |
| `board_extension_get` | `board` | Read | `GET /api/agent/v1/projects/:project/board/extensions/:slug` | Get tab config + recent runs (`limit` default 10). |
| `board_extension_save` | `board` | Write | `PUT /api/agent/v1/projects/:project/board/extensions/:slug` | Create/update custom static-site tab (`command`, `runtime`, `triggers`, `routing_mode`, `sort_order`). |
| `board_extension_run` | `board` | Write | `POST /api/agent/v1/projects/:project/board/extensions/:slug/runs` | Run deterministic build: `mode: "dry_run"` (preview only) or `mode: "publish"` (atomic publish). |
| `board_extension_delete` | `board` | Delete | `DELETE /api/agent/v1/projects/:project/board/extensions/:slug` | Delete a custom tab and its published output (preserves `$BOARD_SCRIPTS_DIR`). |

### 4. Knowledge Base

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `knowledge_search` | `read` | Read | `GET /api/agent/v1/projects/:project/knowledge?query=...` | Search versioned project knowledge files. |
| `knowledge_read` | `read` | Read | `GET /api/agent/v1/projects/:project/knowledge?id=...` | Read a knowledge file (or version list when `versions: true`). |
| `knowledge_revise` | `knowledge` | Write | `PUT /api/agent/v1/projects/:project/knowledge` | Create, save, delete, or restore a knowledge file using exact `revision`. |

### 5. Repository Overview, Caretaking & Goals

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `overview_get` | `read` | Read | `GET /api/agent/v1/projects/:project/overview` | Read overview summary, health findings, goals (`view: overview|goals|goal|run`). |
| `overview_goal_save` | `tasks` | Write | — | Create or update an internal project goal. |
| `overview_goal_link` | `tasks` | Write | — | Link, pin, exclude, or remove an Issue/PR/task on a goal. |
| `overview_goal_status` | `tasks` | Write | — | Update goal status (`active`, `paused`, `achieved`, `archived`). |
| `overview_finding_state` | `tasks` | Write | — | Set caretaking finding state (`open`, `dismissed`, `snoozed`). |
| `overview_evaluate_now` | `tasks` | Write | — | Trigger a read-only caretaking evaluation run. |

### 6. Project Settings, Skills, Secrets & Computer

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `project_update` | `config` | Write | `PATCH /api/agent/v1/projects/:project/config` | Update default model, capability ceiling, auto-merge policy, switches, labels. |
| `manager_update` | `config` | Write | — | Update Manager prompt, standing rules, and event routing (`expected_revision` integer). |
| `skills_list` | `read` | Read | `GET /api/agent/v1/projects/:project/skills` | List project/built-in skills and cached repository skills. |
| `skill_get` | `read` | Read | — | Read a skill detail (`include_content`) or immutable version list (`list_versions`). |
| `skill_save` | `config` | Write | — | Create (`slug`) or update (`id` + `expected_version`) a project console skill. |
| `skill_import` | `config` | Write | — | Import `.agents/skills/<name>/**` from the trusted base branch. |
| `skill_delete` | `config` | Delete | — | Delete an unreferenced project skill. |
| `secrets_list` | `config` | Read | `GET /api/agent/v1/projects/:project/secrets` | List secret environments & variable metadata (never returns secret plaintext). |
| `secrets_add` | `config` | Write | `POST /api/agent/v1/projects/:project/secrets` | Add new environment or variable names/placeholders (never overwrites filled secrets). |
| `environment_get` | `read` | Read | — | Inspect project Docker computer status and precompiled image state. |
| `environment_configure` | `config` | Write | — | Update project computer overlay (`packages`, `setup_script`, non-sensitive `env`, `rebuild`). |
| `environment_lifecycle` | `config` | Write | — | `start`, `stop`, or `reset` the project Docker computer. |

### 7. Schedules, Event Triggers, Usage & Audit

| Tool | Scope | Mode | REST Alias | Purpose |
| --- | --- | --- | --- | --- |
| `schedules_list` | `read` | Read | `GET /api/agent/v1/projects/:project/schedules` | List schedules, subscriptions, occurrences, deliveries, destinations, or schedule audit (`view`). |
| `schedule_save` | `config` | Write | `PUT /api/agent/v1/projects/:project/schedules` | Create (omit `id`) or update (pass `id` + `expected_revision`) a project schedule (supports `actor_id: "auto"`). |
| `schedule_control` | `config` | Write | `POST /api/agent/v1/projects/:project/schedules/:id/:action` | `pause`, `resume`, `delete`, or `run-now` a schedule, or `pause`/`resume`/`delete` a subscription. |
| `event_trigger_list` | `read` | Read | `GET /api/agent/v1/projects/:project/event-triggers` | List legacy 5-event project triggers (`view: "triggers"`), runs (`view: "runs"`), or script revisions (`view: "script_revisions"`). |
| `event_trigger_save` | `config` | Write | `PUT /api/agent/v1/projects/:project/event-triggers` | Create (omit `id`) or update (pass `id` + `expected_revision`) a project event trigger (`workflow_run`, `workflow_job`, `status`, `check_run`, `board_data.uploaded`). |
| `event_trigger_control` | `config` | Write | `POST /api/agent/v1/projects/:project/event-triggers/:id/:action` | `pause`, `resume`, `delete`, `rollback_script`, or `apply_script_proposal` on a trigger or unified automation rule. |
| `automation_rules_list` | `read` | Read | `GET /api/agent/v1/projects/:project/automation-rules` | List all unified project automation rules (all 24 event types including 6 preset built-ins, `view: "rules"`) or query the unified rule & AI dispatch audit ledger (`view: "runs"`, alias `GET .../automation-rules/runs`). |
| `automation_rule_save` | `config` | Write | `PUT /api/agent/v1/projects/:project/automation-rules` | Create or update any unified project automation rule with explicit priority, four exits (`ignore`/`script`/`task`/`dispatch_ai`), double-capped `GithubPermissionGrant`, and Chinese `permission_display`. |
| `automation_rule_reorder` | `config` | Write | `POST /api/agent/v1/projects/:project/automation-rules/reorder` | Batch-update explicit priority order for unified project automation rules. |
| `rule_suggestions_list` | `read` | Read | `GET /api/agent/v1/projects/:project/rule-suggestions` | List 0-LLM offline rule suggestions mined from the last 14 days of non-development AI dispatch decisions (pass `id` or `GET .../rule-suggestions/:id` for full samples and draft). |
| `rule_suggestion_adopt` | `config` | Write | `POST /api/agent/v1/projects/:project/rule-suggestions/:id/adopt` | Adopt a pending offline rule suggestion (with optional tweaked `overrides`) after double-cap authorization and mandatory 7-day zero-LLM dry-run validation. |
| `rule_suggestion_dismiss` | `config` | Write | `POST /api/agent/v1/projects/:project/rule-suggestions/:id/dismiss` | Dismiss a pending offline rule suggestion with a 7-day cooldown against re-surfacing. |
| `automation_script_sdk_describe` | `read` | Read | `GET /api/agent/v1/events/automation-script-sdk` | Fetch the single-source-of-truth QuickJS deterministic script SDK contract and templates. |
| `usage_get` | `read` | Read | `GET /api/agent/v1/projects/:project/usage` | Read aggregated model requests, tokens, and costs. |
| `audit_list` | `read` | Read | `GET /api/agent/v1/projects/:project/audit` | Read recent management command audit receipts. |

### 8. Personal Agent Event Subscriptions, 48h Inbox & Real-Time Streams

All tools below require only the `read` scope. Mutating operations (`events_subscription_save`, `events_subscription_delete`, `events_ack`) explicitly declare `read_only: false` (`readOnlyHint: false` in MCP) as a self-service personal exception scoped strictly to the caller's own subscriptions/cursors and live readable projects.

| Tool / Stream | Scope | Mode | REST / Stream Endpoint | Purpose |
| --- | --- | --- | --- | --- |
| `events_subscriptions_list` | `read` | Read | `GET /api/agent/v1/events/subscriptions` | List your personal Agent event subscriptions visible to this token, limits, and 33 available event types. |
| `events_subscription_save` | `read` | Write (`read_only: false`) | `POST /api/agent/v1/events/subscriptions` / `PATCH /api/agent/v1/events/subscriptions/:id` | Create (omit `id`) or update (pass `id` + `expected_revision`) a personal subscription (`project_scope: "all_accessible" \| "selected"`, optional `target_token_id`, `personal_filters`, `filters`, optional QuickJS `filter_script`). |
| `events_subscription_delete` | `read` | Delete (`read_only: false`) | `DELETE /api/agent/v1/events/subscriptions/:id` | Delete your personal Agent event subscription and its associated inbox items. |
| `events_subscription_dry_run` | `read` | Read | `POST /api/agent/v1/events/subscriptions/dry-run` | Zero-LLM dry-run of candidate or saved rules against recent recorded events (up to 7 days). |
| `events_inbox` | `read` | Read | `GET /api/agent/v1/events/inbox` | Fetch 48h inbox items (`consumer_id`, `after_seq`, `since`, `project`, `subscription_id`, `limit`); resumes from `last_acked_seq` when `after_seq` is omitted and reports `expired_gap`. |
| `events_ack` | `read` | Write (`read_only: false`) | `POST /api/agent/v1/events/ack` | Monotonically advance `token:<token_id>` or `consumer:<consumer_id>` cursor within visible inbox watermark. |
| *(WebSocket stream)* | `read` | Stream | `GET /api/agent/v1/events/ws` | Full-duplex RFC 6455 push (`hello`, `event`, `ack`/`ack_ok`, `ping`/`pong`, `error`, `closing`). Bearer header only (query tokens forbidden). |
| *(SSE stream)* | `read` | Stream | `GET /api/agent/v1/events/stream` | Server-Sent Events stream (`Last-Event-ID`, `after_seq`, `consumer_id`, `subscription_id`, `project`, 25s `: keepalive`). Bearer header only. |

## Standard Error Codes

| HTTP | `error` | Meaning & Recovery |
| --- | --- | --- |
| `400` | `invalid_management_arguments` / `unexpected_management_field` | Input failed closed JSON Schema validation; fetch `GET /api/agent/v1/tools/<name>` to verify required fields. |
| `400` | `query_token_forbidden` | A token was passed in URL query parameters on `/events/ws` or `/events/stream`; always send `Authorization: Bearer <token>`. |
| `400` | `agent_event_ack_out_of_range` | Submitted `seq` exceeds the highest visible sequence (`detail.max_ackable_seq`) for this principal and token. |
| `400` | `media_upload_invalid_format` / `media_upload_invalid_base64` / `media_upload_credential_detected` | Uploaded image is not PNG/JPEG/GIF/WebP, `content_base64` is invalid, or the image contains a registered credential. |
| `403` | `media_upload_installation_unavailable` | Target project's GitHub installation is disabled or unavailable for execution. |
| `409` | `media_upload_origin_missing` | This deployment has no public HTTPS origin configured; hosted image links cannot be issued. |
| `401` | `agent_token_required` / `invalid_agent_token` | Missing, malformed, expired, or revoked `bpat_...` Bearer token, or owner account disabled. |
| `403` | `token_scope_forbidden` | Token lacks the tool's required scope (`detail.required_scope`). Create a token with that scope. |
| `403` | `token_project_forbidden` | Token is pinned to specific `project_ids` that exclude the requested project. |
| `403` | `capability_forbidden` | Token owner currently lacks the underlying GitHub/delegated permission on that project. |
| `404` | `agent_tool_not_found` / `repository_not_found` / `task_not_found` / `agent_event_subscription_not_found` | Unknown tool name, inaccessible project, or missing resource. |
| `409` | `management_revision_conflict` / `agent_event_subscription_revision_conflict` | Stale `expected_revision`; inspect `detail.current_revision`, re-read current state, and retry. |
| `413` | `payload_too_large` | Request body exceeds the limit (1 MiB default; 16 MiB for large-body tools/MCP; 5 MiB for image uploads). |
| `429` | `agent_event_connection_limit_reached` | Exceeded per-user concurrent WS + SSE stream limit (5 connections). |
| `429` | `media_upload_hourly_limit` / `media_upload_daily_limit` | Per-person rolling hosted image quota exceeded (180 images/hour or 1 GiB/24h across all tokens and projects). |
