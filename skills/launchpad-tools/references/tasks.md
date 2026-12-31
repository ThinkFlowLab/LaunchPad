# Project Tasks, Own Tasks & Repository Checkout

## 1. Project Task Mutations (`tasks/create`, `tasks/manage`)

Read-only task inspection stays direct (`list_project_tasks`, `read_project_task`). Creating or modifying project tasks goes through `platform_call`:

### Delegate New Work (`tasks/create`)

```json
{
  "action": "call",
  "endpoint": "tasks/create",
  "arguments": {
    "repository": "owner/repo",
    "request": "Investigate and fix issue #42 with regression tests.",
    "intent": "development",
    "target": { "type": "issue", "number": 42 },
    "contract": {
      "goal": "Fix issue #42 without regressing existing behavior",
      "scope": ["src/", "test/"],
      "criteria": ["Root cause fixed", "Regression test passes"],
      "endpoint": "reviewable_pull_request"
    }
  }
}
```

- `contract.endpoint`: `"report"` (written report), `"review"` (formal GitHub review), or `"reviewable_pull_request"` (required for `intent: "development"`).
- Pass `target` (`issue`, `pr`, `branch`, or `commit`) for a single specific object. When batching multiple closely related Issues into one cohesive PR, omit `target` and list all Issue numbers and `Closes #<N>` requirements in `request` and `contract`.
- Check `repository_github_write` first: development tasks require `develop` or `merge` tier.

### Update an Existing Task (`tasks/manage`)

Read the task's current `revision` via `read_project_task` first, then call `tasks/manage`:

```json
{
  "action": "call",
  "endpoint": "tasks/manage",
  "arguments": {
    "repository": "owner/repo",
    "task_id": "<task_id>",
    "operation": "instructions",
    "instruction": "Also verify the mobile viewport.",
    "expected_revision": "<current_revision>"
  }
}
```

- Supported `operation` values: `"pause"`, `"cancel"`, `"retry"`, `"instructions"`, `"contract"`.
- Under `create` task mode, only `instructions` and `cancel` on tasks created by this group binding are permitted.

## 2. Assistant Own Tasks (`own_tasks/*`)

Use own tasks to isolate side investigations that would clutter the main conversation; only the final conclusion returns.

- `own_tasks/start`: `{ "title": "...", "instruction": "..." }`
- `own_tasks/continue`: `{ "task_id": "...", "instruction": "..." }`
- `own_tasks/list`: `{ "offset": 0 }`
- `own_tasks/read`: `{ "task_id": "..." }`
- `own_tasks/manage`: `{ "task_id": "...", "operation": "pause" | "cancel" }`

Own tasks inherit the host turn's permissions without widening them and cannot nest further own tasks or send Feishu cards/progress messages.

## 3. Repository Checkout (`computer/checkout`)

When an assistant computer and `contents: read` are available, check out a repository or PR into the workspace for local inspection/scripts:

```json
{
  "action": "call",
  "endpoint": "computer/checkout",
  "arguments": {
    "repository": "owner/repo",
    "destination": "/tmp/repo"
  }
}
```

Call `action: "describe"`, `endpoint: "computer/checkout"` to see optional `ref` (branch, tag, commit SHA, or `pr/<N>`), `destination`, and `overwrite` parameters.
