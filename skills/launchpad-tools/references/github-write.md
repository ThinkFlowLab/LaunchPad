# GitHub Writes (`github/write`)

Endpoint: `github/write` via `platform_call` (subject to live repository write tier = `min(binding_tier, project_capability_ceiling)` on the ladder `read < comment < issue < develop < merge`).

## 1. Calling Pattern

```json
{
  "action": "call",
  "endpoint": "github/write",
  "arguments": {
    "repository": "owner/repo",
    "method": "POST",
    "path": "/issues",
    "key": "file-issue-bug-login-timeout",
    "body": {
      "title": "Fix login timeout on mobile",
      "body": "## Background\n..."
    }
  }
}
```

- **`key` (idempotency)**: Always provide a deterministic, descriptive `key` per logical write so retries never duplicate comments or Issues.
- **Read before writing**: Inspect current Issue/PR/workflow state with direct `github_read` first.
- **Describe on demand**: Call `platform_call` with `action: "describe"`, `endpoint: "github/write"` for the full route list and parameter constraints.

## 2. Tier Ladder & Boundaries

- **`comment`**: Issue/PR comments, PR reviews, review replies.
- **`issue`**: Filing/editing Issues, editing PR titles/bodies/open-closed state, labels, assignees, milestones, review requests, Actions reruns.
- **`develop`**: Triggering (`POST /actions/workflows/{id}/dispatches`) and cancelling workflow runs (assistants still never push branches or open PRs directly; delegate development via `tasks/create`).
- **`merge`**: Merging or enqueueing PRs under the repository's `auto_merge_policy`. When someone asks to merge a PR in the current message, pass `"merge_request": "current_message"`.
- **Never** edits `.github/workflows/` via `platform_call` (`github/write`) and **never** auto-merges PRs touching workflows.

## 3. Platform-Hosted Media & Detailed Operational Rules

- Pass the **top-level `media` array** inside `arguments` (sibling to `repository` and `body`, **never** inside `body.media`) using `"resource:<resource_id>"` or `"workspace:<path>"`.
- For full Feishu media preprocessing, size limits, bot-owned Issue/PR body maintenance, assignee rules, and merge policy details, consult `feishu-github-and-media/SKILL.md`.
