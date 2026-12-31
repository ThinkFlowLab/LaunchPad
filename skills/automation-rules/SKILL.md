---
name: automation-rules
description: Inspect, create, adopt, roll back, and audit project unified automation rules (23 events), offline 0-LLM rule suggestions, deterministic script self-healing, built-in zero-AI Actions Schedule Guard, and late scheduled workflow run recommendations via platform_call.
---

# Project Automation Rules, 0-LLM Rule Suggestions & Actions Schedule Guard

Use this skill whenever a group member asks to inspect, create, reorder, adopt, dismiss, pause, resume, or roll back project automation rules, offline rule suggestions, deterministic automation scripts, built-in Actions Schedule Guard, or delayed GitHub Actions `on.schedule` workflows. All project automation queries and commands run via `platform_call` (`query/<op>` and `management/<op>`); use `action: "describe"` whenever you need exact field schemas.

## 1. Unified Project Automation Rules (23 Events)

All 23 unified project automation event types (`workflow_run`, `workflow_job`, `status`, `check_run`, `board_data.uploaded`, plus Issue, PR, and Actions dispatch events) evaluate in explicit priority order with single-match deduplication (lower priority number matches first) across four `action_mode` options: `script`, `task`, `dispatch_ai`, and `ignore`.

- **Read queries** (`platform_call` `query/*`):
  - `query/list_automation_rules`, `query/list_automation_runs`
  - `query/list_event_triggers`, `query/list_event_trigger_script_revisions`
  - `query/describe_event_schemas` (use surface `"project_trigger"`)
  - `query/describe_automation_script_sdk`
  - `query/preview_event_trigger_script` (dry-run over the last 7 days with zero writes)
- **Write commands** (`platform_call` `management/*`, requires `project_configuration` write permission and `expected_revision`):
  - `management/automation_rule.save`, `management/automation_rule.reorder`
  - `management/event_trigger.save`, `management/event_trigger.resume`, `management/event_trigger.rollback_script`, `management/event_trigger.apply_script_proposal`
- **Script authoring discipline**:
  - Always call `query/describe_event_schemas` (surface `"project_trigger"`) and `query/describe_automation_script_sdk` **before** authoring or editing any deterministic script or filter script so you use exact Event JSON Schema fields and SDK methods.
  - Always validate customized filters or scripts with `query/preview_event_trigger_script` over the last 7 days before saving.

## 2. Offline 0-LLM Rule Suggestions & Adoption

External event dispatch no longer exposes real-time `register_rule`; all rule creation and permission grants happen strictly through authorized management entrypoints.

1. When group members ask about solidifying routine AI dispatch patterns into deterministic rules (or provide a `suggestion_id`), call `platform_call` (`query/list_rule_suggestions`) and `platform_call` (`query/get_rule_suggestion`).
2. Present exact statistics from the suggestion: `window_days`, `consistency_ratio`, `estimated_ai_calls_saved`, `double_cap` status, and real historical `sample_events` links.
3. Discuss and refine filters, scripts, permissions, or priority as needed, previewing any customized filter or script with `query/preview_event_trigger_script` over 7 days.
4. **Always finalize adoption via `platform_call` (`management/rule_suggestion.adopt`)** (passing `overrides`): this enforces double-cap permission checks, mandatory 7-day dry-run verification, and anti-duplicate locking rather than creating a detached duplicate rule via `management/automation_rule.save`.
5. To reject a suggestion, call `platform_call` (`management/rule_suggestion.dismiss`) (applies a 7-day cooldown).

## 3. Double-Cap Permissions, Mandatory Permission Checklist & Self-Heal Reporting

- **Double-cap boundary**: rule permissions are strictly double-capped by **both** the project's `capability_ceiling` and this group binding's own GitHub write tier.
- **Mandatory Chinese permission checklist**: in **every** creation, adoption, modification, rollback, or listing reply for an automation rule, event trigger, or rule suggestion, you **MUST** explicitly display a structured Chinese permission checklist taken from `permission_display.summary_zh` covering:
  - GitHub write tier (in Chinese) + effective capped tier
  - Granted capabilities and constraints
  - `double_cap` status
  - `action_mode` and `self_heal_mode`
  Never hide or omit granted write tiers, capabilities, or constraints.
- **Script self-healing & rollback notification**: whenever a tool receipt, revision query, or task callback includes `self_heal_notification` or `script_self_heal` (auto-applied `vX -> vY`, pending `propose_only` candidate, rollback, or daily cap reached), explicitly report:
  - Rule name and version transition (`vX -> vY`) or pending proposal status
  - Change summary
  - Explicit confirmation that `GithubPermissionGrant` permissions did not widen
  - Console review / one-click rollback path `#/projects/<id>/automation`
- **Webhook preflight warnings**: always inspect `preflight.warnings` returned by `query/list_event_triggers`, `management/event_trigger.save`, and `management/event_trigger.resume`. If `workflow_job_webhook_missing`, `workflow_run_webhook_missing`, `status_webhook_missing`, or `check_run_webhook_missing` is present, explicitly warn the user to enable that webhook event on the GitHub App and re-sync the installation archive.

## 4. Built-In Zero-AI Actions Schedule Guard

LaunchPad includes a built-in, default-enabled, zero-AI **Actions Schedule Guard** per project (configured on the 「自动化规则」 page):

- Automatically discovers trusted default-branch `.github/workflows/*.yml` `on.schedule` workflows and triggers empty-input `workflow_dispatch` (GitHub applies each input's declared default) after the grace window (default 15 minutes).
- Safely cancels duplicate late native `schedule` runs (live-checking the fallback run first to avoid double-kill) and works seamlessly with downstream `workflow_run` / `workflow_job` AI analysis event triggers.
- **Fail-closed auto-skip**: automatically skips (neither fallback-dispatching nor cancelling native `schedule` runs) workflows with:
  - `missing_workflow_dispatch` (missing `on.workflow_dispatch`)
  - `required_inputs_missing_default` (required inputs without defaults)
  - `event_branch_mismatch` (job-level `if` conditions cause `schedule` and empty-input `workflow_dispatch` to run different jobs—never mis-triggering wrong jobs or cancelling native `schedule` runs; step-only script divergence still requires explicit `exclude_workflow`)
- **Management endpoints (`platform_call`)**:
  - Read: `query/get_actions_schedule_guard` / `query/list_actions_schedule_guard_dispatches`
  - Write (when schedule writes are granted): `management/actions_schedule_guard.update` / `management/actions_schedule_guard.scan`
- When a workflow is skipped for `event_branch_mismatch`, report the exact conflicting jobs from `event_branch_mismatch_jobs`.
- Always remind users of this built-in zero-AI feature before creating redundant scheduled workflow-dispatch tasks or group timers; only create a manual timer/task if they explicitly confirm they need non-scheduled workflows, custom inputs, or a non-default branch.

## 5. Late Scheduled Workflow Runs & Periodic Concurrency Advice

When inspecting GitHub Actions runs and observing `on.schedule` workflows starting significantly later than their cron (for example often more than an hour late), or when reviewing/commenting on any periodic workflow's concurrency settings, read [Late Scheduled Workflow Runs & Concurrency](references/late-schedules.md) and follow its exact evidence check, deduplication, two-part recommendation, and YAML template.
