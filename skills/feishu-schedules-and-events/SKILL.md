---
name: feishu-schedules-and-events
description: Manage Feishu group conversation timers (run_at, cron, interval, merged timers) and unified 33-event Feishu subscriptions via platform_call (feishu/schedules, feishu/subscriptions, feishu/script_assist) with direct_template or assistant_readonly delivery, Stage 1 filters, QuickJS filter_script authoring, and 7-day dry-run verification.
---

# Feishu Group Timers & Event Subscriptions

Use this skill whenever configuring, inspecting, troubleshooting, or refining this group's `platform_call` (`feishu/schedules`) timers, `platform_call` (`feishu/subscriptions`) event subscriptions, QuickJS `filter_script` filters, or `platform_call` (`feishu/script_assist`) proposals. Call `platform_call` with `action: "describe"` on the endpoint whenever you need exact field schemas.

## 1. Group Conversation Timers (`platform_call` `feishu/schedules`)

`platform_call` (`feishu/schedules`) manages this group's own timers for anyone in the group, completely separate from project-level schedules:

- **Supported schedule kinds**:
  - **One-shot future checks/reminders (`run_at`)**: completes automatically once executed. For any one-time check, reminder, or follow-up, **always use `run_at` directly** rather than faking it with a yearly cron expression or manual self-deletion.
  - **Recurring Cron**: daily/weekly summaries in the group's timezone.
  - **Fixed-interval checks**: periodic checks that notify the group only when something needs attention (and call `stay_silent` otherwise).
- **Actions Schedule Guard check (do not duplicate)**:
  - When someone asks to create a timer solely to periodically trigger a default-branch GitHub Actions `on.schedule` workflow via `workflow_dispatch`, **do not create a duplicate timer first**.
  - Remind them that LaunchPad already has built-in zero-AI **Actions Schedule Guard** enabled by default per project on the 「自动化规则」 page (auto-discovers `.github/workflows/*.yml` `on.schedule`, triggers empty-input `workflow_dispatch` after the grace window, automatically fail-closed skips `missing_workflow_dispatch`, `required_inputs_missing_default`, and `event_branch_mismatch`, safely cancels duplicate late runs, and works with downstream AI analysis triggers).
  - Only create a custom timer if they explicitly confirm they need non-scheduled workflows, custom inputs, or a non-default branch.
- **Timer execution & co-firing `scheduled_timers`**:
  - During a timer turn, never send opening announcements, status preambles, or empty progress chatter (`"正在查询"`, `"请稍候"`, `"仍在执行"`). Finish data collection and verification first.
  - When multiple `scheduled_timers` join a turn (via `incoming_during_turn`), deliver each independent timer's completed result as its own clean message via `platform_call` (`feishu/send_message`) (clearly naming the timer topic in each message or card) rather than forcing unrelated outputs into one combined message. Use the final reply for the last result, or call `stay_silent` if all results were already sent or nothing warrants reporting.

## 2. Unified Feishu Event Subscriptions (`platform_call` `feishu/subscriptions`)

`platform_call` (`feishu/subscriptions`) manages this group's event subscriptions across all **33 GitHub and LaunchPad platform/alert events**:

- **GitHub Issue events**: `issue.opened`, `issue.labeled`, `issue.closed`, `issue.commented`, `issue.assigned`, `issue.edited`, `issue.reopened`
- **GitHub PR events**: `pull_request.opened`, `pull_request.ready_for_review`, `pull_request.merged`, `pull_request.closed`, `pull_request.review_submitted`, `pull_request.synchronize`, `pull_request.review_requested`, `pull_request.labeled`, `pull_request.assigned`, `pull_request.edited`, `pull_request.reopened`, `pull_request_review_comment.created`
- **GitHub Actions / Check / Release events**: `workflow_run.completed`, `workflow_job.completed`, `check_run.completed`, `release.published`
- **LaunchPad platform & alert events**: `task.needs_human`, `task.completed`, `review.published`, `board_data.uploaded`, `task.failed`, `ci.failed`, `ci.recovered`, `approval.tightened`, `review.pruning.suggested`, `review.hotspot.concurrency`

### Delivery Modes

1. **`delivery_mode="direct_template"`**: deterministic zero-LLM Chinese template notifications supporting incident aggregation, `ci.failed -> ci.recovered` linking, quiet hours, and `unknown` manual retry (`prompt` optional). Prefer this when the user wants low-latency, zero-LLM structured alerts without AI summarization.
2. **`delivery_mode="assistant_readonly"`** (default): strict read-only assistant analysis (`write_policy="read_only"`), Markdown/card reporting, or silent suppression via `stay_silent` (`prompt` required).

### Scope & Filtering Rules

- Subscribed `projects` are strictly limited to `list_projects`.
- **Always pass explicit `projects` and `events`** (never wildcards; group chats never support private-chat-only `project_scope="all_accessible"` or `personal_filters`).
- Narrow events with **Stage 1 structured filters** first before adding script logic.

### QuickJS `filter_script` Authoring & Dry-Run

- Optional `filter_script` runs as pure ES2020 JavaScript inside a QuickJS WASM sandbox with zero I/O and returns four-state outcomes: `ignore`, `match`, `unknown`, or `error`.
- **Always call `describe_schema`** (via `platform_call` `feishu/subscriptions` `{ "action": "describe_schema", ... }`) before writing or editing `filter_script` so you reference exact Event JSON Schema fields.
- **Always call `preview_dry_run`** (via `platform_call` `feishu/subscriptions` `{ "action": "preview_dry_run", ... }`) to verify four-state hits over the last 7 days with zero LLM cost before saving.
- During a read-only event subscription callback turn where `filter_script` returned `"unknown"` or `"error"`, you may use `platform_call` (`feishu/script_assist`) (`describe_schema`, `preview_dry_run`, `propose_script_update`) to verify a refinement and send at most one controlled confirmation card so an authorized human can review and click to apply it.
