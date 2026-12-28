---
name: launchpad
description: Operate a Launchpad (agent-CI-Infra/bot) instance using a Personal Agent API Token via MCP Streamable HTTP, standard Web API, WebSocket/SSE real-time personal event streams, or the bundled zero-dependency CLI helper. Use when inspecting projects/tasks/knowledge/overview goals, uploading hosted images for Issue/PR Markdown, subscribing to and consuming personal GitHub/platform events (48h inbox + live push), creating governed tasks, configuring project settings/skills/schedules, adding project secret placeholders, or customizing and publishing public-board static-site tabs.
---

# Launchpad Agent API Skill

Use this skill to operate a Launchpad control plane safely and deterministically on behalf of an authenticated user via a Personal Agent API Token (`bpat_...`).

## 1. Prerequisites & Security Rules

Required environment variables (ask the user to configure them if missing — never hardcode or echo tokens):

- `LAUNCHPAD_URL`: Base origin of the Launchpad control plane, e.g. `https://bot.example.com` (no trailing slash).
- `LAUNCHPAD_TOKEN`: Personal Agent API Token created in Launchpad Console under **Personal Settings -> Agent API & Skill** (`#/identity/agent-tokens`), formatted `bpat_<12hex>.<48hex>`.

Strict safety rules:
- **Never print, log, commit, or embed `LAUNCHPAD_TOKEN`** in command output, repository files, knowledge notes, or board scripts.
- **Respect token scope boundaries**: every token carries explicit scopes (`read`, `tasks`, `knowledge`, `board`, `config`) and optional `project_ids`. Call `whoami` first to verify what this token is allowed to do.
- **Hosted images are public by link**: anyone with a `/pr-media/` link can view the uploaded image, including for private repositories. Inspect screenshots for credentials or private content before uploading; links are returned only once and cannot be listed later.
- **Dry-run before publish** for public board custom tabs: always run `board_extension_run` with `mode: "dry_run"` and inspect `log_excerpt` before `mode: "publish"`.
- **Never attempt to mint tokens, read secret plaintext, or call internal console `/api/*` routes**: Personal Agent API Tokens are intentionally restricted to `/api/agent/v1/*`.

## 2. Three Ways to Call Launchpad (Same Curated Tool Surface)

All three transports expose the **exact same curated tools, schemas, and permissions**:

1. **MCP Streamable HTTP (Recommended if your client supports HTTP MCP)**:
   - Endpoint: `POST ${LAUNCHPAD_URL}/api/agent/v1/mcp`
   - Header: `Authorization: Bearer ${LAUNCHPAD_TOKEN}`
   - Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`
2. **Standard Web API (Direct HTTP / curl / fetch / any language)**:
   - Discovery: `GET ${LAUNCHPAD_URL}/api/agent/v1` (unauthenticated)
   - Identity & scopes: `GET ${LAUNCHPAD_URL}/api/agent/v1/whoami`
   - Tool catalog: `GET ${LAUNCHPAD_URL}/api/agent/v1/tools` (add `?category=board` or `?all=1`)
   - Tool schema: `GET ${LAUNCHPAD_URL}/api/agent/v1/tools/<tool_name>`
   - Invoke any tool: `POST ${LAUNCHPAD_URL}/api/agent/v1/tools/<tool_name>` with JSON arguments (optional `Idempotency-Key` header)
   - Personal Event Subscriptions & 48h Inbox (`read` scope): `/api/agent/v1/events/subscriptions`, `/api/agent/v1/events/subscriptions/dry-run`, `/api/agent/v1/events/inbox`, `/api/agent/v1/events/ack`
   - Real-Time Push (Bearer header ONLY; never pass tokens in URL query strings): WebSocket `GET ${LAUNCHPAD_URL}/api/agent/v1/events/ws` and SSE `GET ${LAUNCHPAD_URL}/api/agent/v1/events/stream`
   - Ergonomic REST aliases also exist under `/api/agent/v1/projects/:project/...` (see `references/tools.md`).
3. **Bundled Zero-Dependency Python CLI (`scripts/launchpad.py`)**:
   ```sh
   python3 scripts/launchpad.py whoami
   python3 scripts/launchpad.py tools
   python3 scripts/launchpad.py schema board_extension_save
   python3 scripts/launchpad.py call projects_list '{"limit": 20}'
   python3 scripts/launchpad.py events-stream --consumer-id laptop-reviewer
   python3 scripts/launchpad.py board-upload owner/repo ./local-board-bundle
   python3 scripts/launchpad.py media-upload owner/repo ./screenshot.png
   ```

## 3. Core Workflow Rules

1. **Always start with discovery**:
   - Call `whoami` to confirm `user`, `token.scopes`, `token.project_ids`, `projects`, and `enabled_tools`.
   - Every project-scoped tool accepts `project` as **either** numeric repository ID (`"1410235820"`) **or** `"owner/repo"`.
2. **Read before mutating**:
   - Before updating project config, Manager prompt, knowledge notes, skills, or schedules, read the current state (`project_get_config`, `knowledge_read`, `skill_get`, `schedules_list`) to obtain exact revision numbers (`revision` / `expected_revision` / `expected_version`).
   - On HTTP `409 management_revision_conflict`, inspect `detail.current_revision`, re-read the changed state, and retry explicitly.
3. **Idempotency for writes**:
   - Pass `idempotency_key` (or `Idempotency-Key` header) when retrying mutating calls (`task_create`, `board_extension_run`, `knowledge_revise`) to prevent duplicate side effects.
4. **Task creation contracts (`task_create`)**:
   - `contract` MUST include `goal`, `scope` (string array), `criteria` (non-empty string array), and `endpoint` (`"report"`, `"review"`, or `"reviewable_pull_request"`).
   - Match `intent` and `writes` to `endpoint`: development tasks use `endpoint: "reviewable_pull_request"`, `intent: "development"`, `writes: ["pull_request"]`; review tasks use `endpoint: "review"`, `intent: "review"`, `writes: ["review"]`.
5. **Project secrets (`secrets_list` / `secrets_add`)**:
   - `secrets_list` returns metadata only (names, `filled` / `pending` status, descriptions) — never secret values.
   - `secrets_add` only adds new environments or new variables (pass `"value": null, "is_secret": true` to create placeholders for a human to fill in the console). It never overwrites existing filled values.
6. **Hosted image upload (`media_upload`, `tasks` scope)**:
   - Prefer raw bytes: `python3 scripts/launchpad.py media-upload owner/repo ./screenshot.png` or `curl -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/media" -H "Authorization: Bearer $LAUNCHPAD_TOKEN" -H "Content-Type: image/png" --data-binary @screenshot.png`. Both return `url` / `markdown` / `format` / `bytes` (CLI prints Markdown).
   - The unified tool/MCP variant uses `project` + `content_base64`; prefer raw REST or the CLI for normal images because model base64 output is large. Only PNG/JPEG/GIF/WebP up to 5 MiB are accepted (detected by file header, ignoring `Content-Type`/extension). Per-person rolling limits: 180 images/hour and 1 GiB/24h across all tokens and projects.
   - Upload to the same repository where the image will be used (`fetch_github_media` only resolves hosted images for their own repository). Uploaded images stay readable after token revocation or account disable, and become 404 after project deletion. If a reverse proxy fronts Launchpad, allow at least 8 MiB request bodies.
7. **Personal Agent Event Subscriptions & 48h Inbox (`read` scope)**:
   - Self-service subscription CRUD (`events_subscription_save`, `events_subscription_delete`) and cursor acknowledgement (`events_ack`) are marked `read_only: false` and allowed under the `read` scope as a personal self-service exception (they never write project config or GitHub).
   - LaunchPad only matches and relays sanitized events; any GitHub review/comment/decision writeback is performed locally by your own Agent.
   - Always test rules with `events_subscription_dry_run` before saving, send Bearer tokens exclusively in the `Authorization` header (never in query parameters), and advance your cursor with `events_ack` (or WS `{"type":"ack","seq":...}`) after processing events. Check `expired_gap: true` to detect events aged beyond the 48-hour inbox retention window.

## 4. Reference Guides

Read these files in this skill directory (or fetch them directly via `${LAUNCHPAD_URL}/docs/...` when operating without a local skill installation) when you need exact schemas or end-to-end recipes:
- `references/tools.md` (`${LAUNCHPAD_URL}/docs/agent-skill/references/tools.md`) — Complete curated tool catalog grouped by scope & category, REST aliases, and error codes.
- `references/workflows.md` (`${LAUNCHPAD_URL}/docs/agent-skill/references/workflows.md`) — Ready-to-run examples for MCP client setup, curl/Web API calls, task creation, and custom public-board static-site deployment.
- `scripts/launchpad.py` (`${LAUNCHPAD_URL}/docs/agent-skill/scripts/launchpad.py`) — Executable zero-dependency Python 3 CLI wrapper.
- `${LAUNCHPAD_URL}/docs/agent-bootstrap.md` & `${LAUNCHPAD_URL}/docs/agent-api.md` — Instance-scoped single-URL bootstrap guide and full manual.
