# Launchpad Agent API — Workflows & Client Setup

## 1. Connect via MCP Streamable HTTP

Any MCP client supporting Streamable HTTP (Claude Code, Codex, Cursor, Antigravity, etc.) can connect directly to Launchpad without running a local proxy:

```json
{
  "mcpServers": {
    "launchpad": {
      "type": "http",
      "url": "https://<your-launchpad-host>/api/agent/v1/mcp",
      "headers": {
        "Authorization": "Bearer ${LAUNCHPAD_TOKEN}"
      }
    }
  }
}
```

Quick MCP JSON-RPC 2.0 smoke test with `curl`:

```sh
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/mcp" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq '.result.tools | length'
```

## 2. Standard Web API (`curl`)

### Check identity and accessible projects

```sh
curl -fsS "$LAUNCHPAD_URL/api/agent/v1/whoami" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" | jq '{user, token: .token.scopes, projects}'
```

### List tools enabled for your token

```sh
curl -fsS "$LAUNCHPAD_URL/api/agent/v1/tools" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" | jq '.tools[] | {name, scope, rest}'
```

### Work on a private assignment from the owner (`tasks` scope)

Call `personal_jobs_list` with `project`. Only act on the job the owner explicitly requested. Verify its repository, Issue, constraints and acceptance criteria. With read permission, check `project_get_config` and `knowledge_search` for relevant rules. Call `personal_job_update` with `project`, `job_id`, `expected_revision` from the latest response and `action: "claim"`. Start only after a successful claim. Report `progress` with a short `summary`, then `complete` or `fail` with the outcome. If already authorized to publish, you can reference an existing PR via `pr_number` on completion. On cancellation, conflict or lost access, stop and check the current state. Never share private content or credentials in group chats.

### Create a governed development task (`tasks` scope)

```sh
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/tools/task_create" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: fix-issue-42-attempt-1" \
  -d '{
    "project": "owner/repo",
    "request": "Fix flaky timeout in integration test and add regression coverage.",
    "intent": "development",
    "writes": ["pull_request"],
    "target": { "type": "issue", "number": 42 },
    "contract": {
      "goal": "Eliminate flaky timeout in CI test suite",
      "scope": ["test/st/"],
      "criteria": ["npm run check passes", "Regression test added and passes"],
      "endpoint": "reviewable_pull_request"
    }
  }'
```

### Poll task status and read sanitized logs (`read` scope)

```sh
python3 scripts/launchpad.py call task_get '{"project":"owner/repo","task_id":"<task_id>","section":"detail"}'
python3 scripts/launchpad.py call task_get '{"project":"owner/repo","task_id":"<task_id>","section":"logs","limit":50}'
```

## 2b. Upload an Image for Issue/PR Markdown (`tasks` scope)

Upload a PNG, JPEG, GIF or WebP screenshot (≤5 MiB) and paste the returned Markdown into any Issue, PR, or comment:

```sh
# Preferred: CLI prints paste-ready Markdown
python3 scripts/launchpad.py media-upload owner/repo ./screenshot.png

# Or raw HTTP upload (server detects format from file bytes; Content-Type is ignored)
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/media" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: image/png" \
  --data-binary @screenshot.png
```

Response (`201`): `{"ok":true,"tool":"media_upload","result":{"url":"https://<host>/pr-media/<token>","markdown":"![image](https://<host>/pr-media/<token>)","format":"png","bytes":183204}}`.

MCP and `POST /api/agent/v1/tools/media_upload` accept `project` + `content_base64`; prefer the raw upload or CLI for normal images because base64 must be emitted by the model.

- **Public link**: anyone with the link can view the image, even if the repository is private. Check the screenshot for credentials or private content before uploading.
- **One-time link**: the random URL is returned only once; there is no list/lookup API. Upload again if you lose it.
- **Same project**: upload to the repository where the image will be used; `fetch_github_media` only resolves hosted images for their own repository.
- **Limits**: PNG/JPEG/GIF/WebP only (SVG/HTML/video refused), ≤5 MiB per image; per-person rolling quota of 180 images/hour (`media_upload_hourly_limit`) and 1 GiB/24h (`media_upload_daily_limit`) across all your tokens and projects.
- **Retention**: revoking the token or disabling the account keeps already-posted images readable; deleting the project makes its links return 404. Self-hosted reverse proxies should allow request bodies of at least 8 MiB (nginx defaults to 1 MiB).
- **Slow links**: the whole body must reach the instance within 120 seconds; otherwise the connection closes with a `408` that has no body. Compress the image and retry.

## 3. Customize & Publish a Public Board Static-Site Tab (`board` scope)

1. Upload scripts and static assets into `$BOARD_SCRIPTS_DIR`:
   ```sh
   python3 scripts/launchpad.py board-upload owner/repo ./my-board-bundle
   ```
   Or upload a single file via Web API:
   ```sh
   curl -fsS -X PUT "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/board/scripts" \
     -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"path":"builders/build_metrics.py","encoding":"utf8","content":"#!/usr/bin/env python3\n..."}'
   ```
2. Register or update the custom tab (`board_extension_save`):
   ```sh
   python3 scripts/launchpad.py call board_extension_save '{
     "project": "owner/repo",
     "slug": "metrics",
     "title": "Metrics",
     "routing_mode": "static",
     "command": "python3 \"$BOARD_SCRIPTS_DIR/builders/build_metrics.py\"",
     "runtime": { "github_read": true, "timeout_seconds": 300 },
     "triggers": {
       "webhooks": [{ "event": "workflow_run", "action": "completed", "workflow": "nightly.yml" }],
       "schedule": { "cron": "30 */2 * * *", "timezone": "UTC" }
     }
   }'
   ```
   *(Tip: whenever data comes from CI, prefer `$BOARD_DATA_DIR` via GitHub Actions OIDC ingest in Section 3b and incremental caching in `$BOARD_STATE_DIR` to conserve the shared GitHub quota pool. When `runtime.github_read: true` is needed, always send GitHub API requests to `$GITHUB_API_URL` / `$BOT_GITHUB_API_URL` with `$GITHUB_TOKEN` — never hardcode `https://api.github.com` — so requests stay inside Launchpad's unified GitHub gateway & quota pool.)*

3. **Dry-run first**, inspect logs and output preview:
   ```sh
   python3 scripts/launchpad.py call board_extension_run '{"project":"owner/repo","slug":"metrics","mode":"dry_run"}'
   ```
4. **Publish atomically** after verifying dry-run succeeded:
   ```sh
   python3 scripts/launchpad.py call board_extension_run '{"project":"owner/repo","slug":"metrics","mode":"publish"}'
   ```

## 3b. Push CI Data from GitHub Actions via OIDC (Zero Long-Lived Secrets)

Allow a GitHub Actions workflow to upload benchmark / E2E / report files directly into `$BOARD_DATA_DIR` (mounted read-only into custom static-site tab builds) and optionally trigger a tab rebuild automatically:

1. Create a scoped OIDC rule (`board` scope) and read the canonical `audience`:
   ```sh
   python3 scripts/launchpad.py call board_oidc_rule_save '{
     "project": "owner/repo",
     "name": "Nightly Bench Upload",
     "workflow": ".github/workflows/bench.yml",
     "refs": ["refs/heads/main", "refs/heads/release/*"],
     "events": ["push", "schedule", "workflow_dispatch"],
     "path_prefix": "bench",
     "allow_overwrite": true,
     "trigger_extensions": ["metrics"]
   }'
   python3 scripts/launchpad.py call board_oidc_rules_list '{"project":"owner/repo"}'
   ```
2. In `.github/workflows/bench.yml`, request a short-lived GitHub Actions OIDC token (`id-token: write`) with that `audience` and upload via `PUT` (single raw file) or `POST` (batch JSON):
   ```yaml
   permissions:
     contents: read
     id-token: write

   steps:
     - name: Upload bench result to Launchpad Board Storage
       run: |
         AUDIENCE="https://<your-launchpad-host>/api/board-ingest/v1"
         OIDC_TOKEN=$(curl -fsSL \
           -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
           "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${AUDIENCE}" \
           | jq -r '.value')

         curl -fsSL -X PUT \
           -H "Authorization: Bearer ${OIDC_TOKEN}" \
           -H "Content-Type: application/json" \
           --data-binary @results/bench.json \
           "https://<your-launchpad-host>/api/board-ingest/v1/files/bench/run-${GITHUB_RUN_ID}.json"
   ```
3. Inside your custom board build script, read the uploaded files from `$BOARD_DATA_DIR/bench/...` (non-executable, read-only).

## 4. Register Secret Placeholders for Human Admins (`config` scope)

When a board script or workflow needs a secret that a human must provide in the console:

```sh
python3 scripts/launchpad.py call secrets_add '{
  "project": "owner/repo",
  "environment": "board-metrics",
  "description": "Credentials for the custom Metrics public board tab",
  "variables": [
    { "name": "API_ENDPOINT", "is_secret": false, "value": "https://metrics.internal" },
    { "name": "API_TOKEN", "is_secret": true, "value": null, "description": "Fill in Launchpad Console -> Project Secrets" }
  ]
}'
```

## 5. Personal Agent Event Subscriptions, 48h Inbox & Real-Time Streams (`read` scope)

Receive near-real-time GitHub `@me`, review requests, assignments, `CODEOWNERS` hits, and platform alerts on your local Agent without polling GitHub API (LaunchPad relays sanitized events only; your local Agent handles any GitHub actions itself):

1. **Dry-run your rule against recent recorded events (zero LLM cost)**:
   ```sh
   python3 scripts/launchpad.py call events_subscription_dry_run '{
     "project_scope": "all_accessible",
     "events": ["pull_request.review_requested", "issue.commented", "pull_request_review_comment.created"],
     "personal_filters": { "mentions_me": true, "review_requested_for_me": true, "codeowner_me": true, "exclude_self": true }
   }'
   ```
2. **Create a personal subscription**:
   ```sh
   python3 scripts/launchpad.py call events_subscription_save '{
     "name": "Local Codeowner Watcher",
     "project_scope": "all_accessible",
     "events": ["pull_request.review_requested", "issue.commented", "pull_request_review_comment.created"],
     "personal_filters": { "mentions_me": true, "review_requested_for_me": true, "codeowner_me": true, "exclude_self": true }
   }'
   ```
3. **Stream live events via SSE (or connect via WebSocket `/api/agent/v1/events/ws` with `Authorization: Bearer $LAUNCHPAD_TOKEN`)**:
   ```sh
   python3 scripts/launchpad.py events-stream --consumer-id laptop-reviewer
   ```
4. **Pull 48-hour catch-up inbox and monotonically acknowledge your consumer cursor**:
   ```sh
   python3 scripts/launchpad.py call events_inbox '{"consumer_id":"laptop-reviewer","limit":50}'
   python3 scripts/launchpad.py call events_ack '{"consumer_id":"laptop-reviewer","seq":121}'
   ```
   *(If `expired_gap: true` is returned, one or more events in your visibility scope aged beyond the 48-hour retention window or 5,000-item per-user cap before your cursor reached them; perform a full reconciliation and acknowledge `next_seq`.)*
