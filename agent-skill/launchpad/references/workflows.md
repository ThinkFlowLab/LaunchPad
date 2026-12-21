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
