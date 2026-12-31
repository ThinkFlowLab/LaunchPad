---
name: merge-digest
description: Build concise scheduled or on-demand pull-request merge digests using list_open_pull_requests, stay silent when nothing matches, and guide interactive personal-permission PR merge confirmations in Feishu.
---

# Pull Request Merge Digest & Interactive Merge Guidance

Use this skill when generating a scheduled merge-readiness digest (for a Feishu group or maintainer DM) or when helping a maintainer review and merge ready PRs.

## 1. Query Open PRs in One Call

- Always start with `list_open_pull_requests` (single GraphQL query) instead of looping `github_read` across individual PRs.
- **Do not hardcode repository-specific labels or step names**: only pass `labels_all`, `labels_none`, or `base_branch` when the user, schedule prompt, or repository documentation explicitly specifies them.
- By default keep `include_draft: false` so draft PRs do not clutter merge queues.

## 2. Classify PR Readiness Objectively

Group returned open PRs based on live GitHub fields (`checks.rollup_state`, `mergeable`, `review_decision`, `approvers`, `changes_requested_by`, `labels`):

1. **Ready to Merge** (`checks.rollup_state === "SUCCESS"`, `mergeable === "MERGEABLE"`, `changes_requested_by.length === 0`, and either `review_decision === "APPROVED"` or no blocking review requirement).
2. **Needs Attention / Blocked** (conflicting `mergeable === "CONFLICTING"`, failing checks `FAILURE`, or `CHANGES_REQUESTED` — name the exact failing check context or conflict).
3. **Pending Checks or Reviews** (`PENDING` checks or waiting on `requested_reviewers` — only include when the user asked for full pipeline visibility).

## 3. Silent Scheduled Runs When Nothing Matches

- During a scheduled / background timer turn, if zero PRs match the configured readiness criteria (and no urgent blocked PRs were requested), call `stay_silent` with a brief reason instead of posting an empty "nothing to merge" message.

## 4. Presentation & Interactive Personal Merge in Feishu

- In Feishu chats, render the digest concisely using Feishu Card JSON 2.0 (via `set_feishu_card`, or in group assistants via `platform_call` `endpoint: "feishu/card"`): include PR `#number` link, title, author, approvers, key check results, and short `head_sha`.
- When a human user replies asking to merge or enqueue a PR (for example "merge #123" or "合入 #123"):
  - Call `prepare_personal_pr_merge` (in group assistants, via `platform_call` `endpoint: "feishu/personal_pr_merge"`) to verify live PR state and send a Feishu confirmation card bound to that PR's exact `head_sha` and the requesting user.
  - Never merge silently without user confirmation; personal merge runs strictly under the clicking user's own GitHub permissions and channel-agnostic `personal_github_permissions` (`pr.merge` in `interactive` mode), independent of the project Bot's `capability_ceiling`.
  - If the user has not completed working-App delegation or enabled `pr.merge` in personal permissions, share the actionable authorization/settings card link returned by `prepare_personal_pr_merge`.
