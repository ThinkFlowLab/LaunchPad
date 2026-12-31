# Feishu Messaging, Cards, Media Attachments & Feedback

## 1. Rich / Interactive Cards (`feishu/card`)

Stage a Card JSON 2.0 reply via `platform_call`:

```json
{
  "action": "call",
  "endpoint": "feishu/card",
  "arguments": {
    "card": {
      "header": { "title": "Status Overview", "template": "blue" },
      "elements": [
        { "tag": "markdown", "content": "**Build**: green" }
      ]
    },
    "fallback_text": "Status Overview: Build green"
  }
}
```

- Consult skill `feishu-cards/SKILL.md` for component limits, VChart recipes, and interactive patterns.
- Call `action: "describe"`, `endpoint: "feishu/card"` to check whether reply-target fields (`reply_to_message_id`, `reply_in_thread`) are active on the current turn.

## 2. Explicit Reply Targeting (`feishu/reply_target`)

The platform never auto-attaches reply targets. When answering a specific message or thread in a busy group, call `feishu/reply_target` in parallel with your first batch of read-only calls:

```json
{
  "action": "call",
  "endpoint": "feishu/reply_target",
  "arguments": {
    "reply_to_message_id": "<message_id>",
    "reply_in_thread": false
  }
}
```

## 3. Staged Progress / Multi-Result Messages (`feishu/send_message`)

Available in interactive turns and group timer turns (never in read-only event subscriptions, task-result callbacks, or own tasks):

```json
{
  "action": "call",
  "endpoint": "feishu/send_message",
  "arguments": {
    "text": "Completed CI log check; now verifying the PR diff."
  }
}
```

## 4. Interactive Personal PR Merge (`feishu/personal_pr_merge`)

When a human explicitly asks in Feishu to merge or enqueue a PR under their own GitHub permission grant (see skill `merge-digest/SKILL.md`):

```json
{
  "action": "call",
  "endpoint": "feishu/personal_pr_merge",
  "arguments": {
    "repository": "owner/repo",
    "pr_number": 123
  }
}
```

## 5. Media Import & Reply Attachments (`media/*`)

Read/view media tools (`list_message_resources`, `read_message_text`, `read_message_resource`, `view_message_image`, `view_workspace_image`) remain direct. Use `platform_call` for import and reply-attachment operations:

- `media/import_resource`: `{ "resource_id": "<id>", "path": "/tmp/input.png" }` (requires assistant computer)
- `media/attach_resource`: `{ "resource_id": "<id>" }`
- `media/attach_workspace_file`: `{ "path": "/tmp/output.png" }` (requires assistant computer)
- `media/create_reply_file`: `{ "name": "summary.md", "content": "..." }`

## 6. Product Feedback (`feedback/submit`)

Write-only feedback channel (never widens permissions):

```json
{
  "action": "call",
  "endpoint": "feedback/submit",
  "arguments": {
    "title": "Concise platform issue summary",
    "category": "tool",
    "context": "What you were doing when the issue occurred.",
    "problem": "Concrete observed mismatch or limitation.",
    "suggestion": "Actionable improvement for launchpad."
  }
}
```

Valid `category` values: `"skill"`, `"tool"`, `"prompt"`, `"workflow"`, `"environment"`, `"other"`. Call `action: "describe"`, `endpoint: "feedback/submit"` for optional fields (`severity`, `target_ref`, `evidence_refs`, `idempotency_key`).
