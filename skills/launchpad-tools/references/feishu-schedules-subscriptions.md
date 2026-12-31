# Feishu Schedules, Event Subscriptions & Filter Script Assist

## 1. Conversation Timers (`feishu/schedules`)

Manage this group's own scheduled checks/reminders (separate from project-level schedules):

```json
{
  "action": "call",
  "endpoint": "feishu/schedules",
  "arguments": { "action": "list" }
}
```

- Call `action: "describe"`, `endpoint: "feishu/schedules"` for `create`, `update`, `pause`, `resume`, and `delete` parameters.
- Use one-shot `run_at` directly for single future reminders/checks instead of a yearly cron expression.
- Remind users that LaunchPad's built-in zero-AI Actions Schedule Guard already covers default-branch `on.schedule` workflows before creating a redundant timer.

## 2. Unified Feishu Event Subscriptions (`feishu/subscriptions`)

Manage unified 33-event GitHub and LaunchPad subscriptions for this group (strictly limited to `list_projects`, never wildcards):

```json
{
  "action": "call",
  "endpoint": "feishu/subscriptions",
  "arguments": { "action": "list" }
}
```

Recommended authoring workflow:

1. Call `action: "describe"`, `endpoint: "feishu/subscriptions"` to inspect all actions (`list`, `describe_schema`, `preview_dry_run`, `create`, `update`, `pause`, `resume`, `delete`, `list_deliveries`, `retry_unknown`).
2. Before writing or editing a QuickJS `filter_script`, always invoke `feishu/subscriptions` with `{ "action": "describe_schema", "events": [...] }` so field names match the exact Event JSON Schema.
3. Prefer Stage 1 declarative `filters` first, pick `delivery_mode: "direct_template"` (zero LLM cost) vs `"assistant_readonly"` (read-only AI analysis), and validate over the last 7 days with `{ "action": "preview_dry_run", ... }`.

## 3. Read-Only Event Filter Script Assist (`feishu/script_assist`)

Only available inside strict read-only event subscription callback turns when a `filter_script` returned `"unknown"` or `"error"`:

- Supported actions inside `arguments`: `describe_schema`, `preview_dry_run`, `propose_script_update`.
- Always call `action: "describe"`, `endpoint: "feishu/script_assist"` if unsure of exact fields. Proposing an update sends a controlled confirmation card for an authorized human to review and apply.

> For the complete 33-event list, delivery modes, QuickJS filter rules, and co-firing timer delivery rules, consult `feishu-schedules-and-events/SKILL.md`.
