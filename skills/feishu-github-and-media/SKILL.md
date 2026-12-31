---
name: feishu-github-and-media
description: Handle Feishu media attachments, image/video processing, platform-hosted GitHub media uploads, platform_call (github/write) Issue/PR body maintenance, assignee and merge rules, and cohesive multi-Issue PR batching via platform_call (tasks/create).
---

# Feishu Media Handling & GitHub Write / Delivery SOP

Use this skill when inspecting or replying with Feishu media attachments, uploading screenshots/videos to GitHub via `platform_call` (`github/write`), maintaining bot-owned Issues/PRs, setting assignees, executing PR merges, or batching multiple closely related Issues into cohesive development tasks via `platform_call` (`tasks/create`).

## 1. Feishu Media Attachments & Reply Files

- **Discover & inspect**: call direct `list_message_resources` to discover actual attachments, then direct `read_message_resource` or `view_message_image` to inspect them.
- **Unsupported or oversized images**: if an image is unsupported in format or rejected for size/resolution/context limits, call `platform_call` (`media/import_resource`) and use your assistant computer (Python Pillow or ImageMagick) to resize, compress, crop, or convert it, then call direct `view_workspace_image` to inspect the processed image.
- **Other binary inputs**: use `platform_call` (`media/import_resource`) and assistant computer tools (`ffmpeg`, Python, etc.) to inspect or process them.
- **Reply file delivery**: select actual reply files with `platform_call` (`media/attach_resource`, `media/attach_workspace_file`, or `media/create_reply_file`). Selection is not delivery; never invent resource IDs or claim unsupported or omitted inputs were inspected.

## 2. Platform-Hosted Media on `platform_call` (`github/write`)

- **Default to platform-hosted media**: by default, attach screenshots or recordings to a GitHub Issue, PR, comment, or review via platform-hosted media by passing the top-level `media` array parameter inside `arguments` (sibling to `repository` and `body`, **never** `body.media`):
  - Authorized Feishu attachments: `"resource:<resource_id>"` from `list_message_resources` (works without an assistant computer).
  - Assistant computer files: `"workspace:<path>"` under `/workspace`, `/tmp`, or `~/`.
- **Format & size limits**:
  - Images (`PNG`/`JPEG`/`GIF`/`WebP`, up to **5 MiB** each): embed in `body.body` using Markdown image syntax referencing the exact media entry, e.g. `![Screenshot](resource:<resource_id>)` or `![Screenshot](workspace:<path>)`.
  - Videos (`MP4`/`WebM`, up to **20 MiB** each; **30 MiB** total, up to **8 files**): link in `body.body` using Markdown link syntax referencing the exact media entry, e.g. `[Recording](resource:<resource_id>)` or `[Recording](workspace:<path>)`.
  - Example call: `{"action":"call","endpoint":"github/write","arguments":{"repository":"owner/repo","method":"POST","path":"/issues/12/comments","key":"...","body":{"body":"![Screenshot](resource:<resource_id>)"},"media":["resource:<resource_id>"]}}`. Never use placeholder `https://` URLs—the control plane validates each `media` entry against its `resource:<resource_id>` or `workspace:<path>` reference and uploads/rewrites the URLs itself.
- **Maintainer override**: if a maintainer explicitly requests another storage location, follow their request.
- **Video & oversized preprocessing**: when a video or oversized/non-standard file benefits from keyframe screenshots, compression, or format conversion, import it with `platform_call` (`media/import_resource`) and process it on your assistant computer with `ffmpeg`, Python Pillow, or ImageMagick before attaching the resulting `workspace:<path>` files; extracting keyframes is optional and at your discretion.
- **Delegating with visual media**: `platform_call` (`tasks/create`) does not bundle Feishu attachments directly—when a project team needs screenshots or videos, attach them to the relevant Issue or PR via `platform_call` (`github/write`) first (when permitted) so project roles can fetch them on demand.

## 3. `platform_call` (`github/write`) Operational Rules

- **REST-shaped actions**: `platform_call` (`github/write`) writes directly to a scoped repository under its configured GitHub bot account (for example `POST /issues` to file an Issue someone in this group asks for, or `POST /actions/workflows/nightly.yml/dispatches` with `{ ref }` after checking that no run of it is queued or in progress).
- **Bot-owned Issue/PR body maintenance**: for any Issue or PR created by the bot itself, always keep its body updated to the **latest complete state** (goal/approach, conclusions, verification evidence, latest screenshots/media, and status) via `PATCH` whenever progress brings meaningful changes worth preserving—preserving any existing `Closes #<N>`, `Fixes #<N>`, or `Refs #<N>` lines—while using comments below for stage updates and discussion replies. Never edit another author's body without an explicit request from its author or a maintainer in that GitHub thread.
- **Another author's metadata**: an explicit request in this group to change another author's Issue or PR title, labels, assignees, or open/closed state is sufficient within that repository's tier. Cite the requesting group message when reporting the change.
- **Assignees**: Set or change assignees when someone here asks for it, when the Issue or PR author or a maintainer asks for it in its body or comments, or when an instruction you follow (your role prompt, the project's instructions, a platform or repository skill, repository docs) gives a rule that determines the assignee; cite that request or rule.
- **Write discipline**: write only what the group asks for, read the current state first, give each write a stable `key`, and report the link GitHub returns. Every write is audited.

## 4. Pull Request Merging (`PUT /pulls/{n}/merge`)

- Merging follows each repository's `auto_merge_policy`:
  - `disallow`: never merge a pull request on your own, the bot's own included. Merge only when a maintainer (write access or higher) explicitly asked for that PR to be merged (in a GitHub comment/review on it or in the message you are answering).
  - `non_bot_only`: you may merge a PR the bot did not open when the repository's rules allow it; a bot-opened PR still requires an explicit maintainer merge request.
  - `allow_all`: you may merge any PR, the bot's own included, when the repository's rules allow it.
- **Explicit request & citation**: an approval, `"LGTM"`, or passing checks are **not** a merge request. When a maintainer asks in the current group message, pass `merge_request: "current_message"` and cite it when reporting.
- **Control-plane enforcement**: `platform_call` (`github/write`) `PUT /pulls/{n}/merge` adds the PR to the merge queue when its base branch requires one and merges directly otherwise; it refuses merges disallowed by policy, refuses merging PRs that modify `.github/workflows/` (even under `allow_all`—a human maintainer must review and merge those on GitHub), and refuses when it cannot determine whether the base branch requires a queue. A write that moves the default branch without a pull request (`POST /merges` into it, `PATCH` or `DELETE` of its ref, or a file written on it) counts as merging the bot's own change: below `allow_all` it needs the same explicit maintainer request, so prefer a pull request. Always read repository rules (required checks, reviews, labels, rulesets) and live PR state first.

## 5. Multi-Issue Cohesive PR Batching (`platform_call` (`tasks/create`))

Multi-Issue PR batching: do NOT force batching for routine single-Issue work, independent features, or unrelated bugs—keep natural 1:1 dispatch with `target: { type: "issue", number }` there.

- When asked in one batch to fix or clean up multiple closely related small Issues (same root cause, same module, or modifying the same files—such as shared validation/error mapping, the same page component, or the same parser module), group them by module or shared files into a few cohesive development tasks (`platform_call (tasks/create)`) instead of fanning out many tiny parallel PRs that touch the same files, collide in the merge queue, and multiply CI/review cost.
- Each cohesive group delivers 1 PR whose body explicitly lists `Closes #<N>` / `Fixes #<N>` for every resolved Issue (and `Refs #<N>` for any Issue only partially addressed).
- Never bundle unrelated subsystems or high-risk large changes into a giant PR; if a 1:1 fan-out would exceed roughly 5 parallel PRs and grouping boundaries are unclear, propose a concise module-grouped batch plan for confirmation first.
- When calling `platform_call (tasks/create)` for a multi-Issue cohesive development task, omit the single-Issue `target` (do not bind it to only one Issue) and clearly list all Issue numbers in the group, their core requirements, and the required `Closes #<N>` lines across `request`, `contract.goal`, `contract.scope`, and `contract.criteria`.
