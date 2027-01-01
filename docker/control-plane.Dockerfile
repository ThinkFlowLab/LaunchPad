# Base images come from this organization's GHCR mirror at the digests pinned in .github/workflows/mirror.yml, not
# from Docker Hub. A build that cannot reach GHCR can pass another base, e.g. --build-arg NODE_IMAGE=node:22-bookworm-slim.
ARG NODE_IMAGE=ghcr.io/thinkflowlab/mirror/node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ARG GO_IMAGE=ghcr.io/thinkflowlab/mirror/golang:1.24.13-alpine@sha256:8bee1901f1e530bfb4a7850aa7a479d17ae3a18beb6e09064ed54cfd245b7191
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY public-board/dashboard/package.json ./public-board/dashboard/package.json
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY runner/agent-products.mjs runner/agent-products.d.mts runner/acp-products.mjs runner/acp-products.d.mts runner/acp-install-worker.mjs runner/acp-install-worker.d.mts runner/cli-config.mjs runner/cli-config.d.mts runner/command-policy.mjs runner/command-policy.d.mts runner/command-output.mjs runner/command-output.d.mts runner/image-budget.mjs runner/image-budget.d.mts runner/result-owner.mjs runner/result-owner.d.mts runner/credential-redaction.mjs runner/credential-redaction.d.mts runner/paths.mjs runner/disk.mjs runner/artifact-zip.mjs runner/artifact-zip.d.mts runner/notes.mjs runner/notes.d.mts runner/note-catalog.mjs runner/note-path.mjs runner/note-path.d.mts runner/sensitive-paths.mjs runner/sensitive-paths.d.mts runner/wire-protocol.mjs runner/wire-protocol.d.mts runner/node-protocol.mjs runner/node-protocol.d.mts runner/secret-config.mjs runner/secret-config.d.mts ./runner/
COPY manager/storage-footprint.mjs manager/storage-footprint.d.mts manager/storage-schedule.mjs manager/storage-schedule.d.mts manager/file-tree.mjs manager/file-tree.d.mts ./manager/
COPY public-board ./public-board
RUN npm run build

# Production dependencies only; the runtime image has no compiler or dev tooling.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY public-board/dashboard/package.json ./public-board/dashboard/package.json
RUN npm ci --omit=dev --ignore-scripts

# Zero-dependency pure-Go cross-compilation of the lightweight reverse SSH relay binaries (#1443).
FROM ${GO_IMAGE} AS relay-builder
WORKDIR /src
COPY relay ./relay
COPY scripts/build-relay-binaries.sh ./scripts/build-relay-binaries.sh
RUN sh ./scripts/build-relay-binaries.sh /out/relay-bin

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
# git keeps the repository mirrors (/data/git-cache) that tasks copy their files from.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 tzdata && rm -rf /var/lib/apt/lists/*
RUN groupadd --gid 10001 bot && useradd --uid 10001 --gid bot --no-create-home bot \
    && mkdir -p /tool-results /data /keys /internal /tunnel /spool /assistant-homes /opt/agent-tools /project-tools /skill-store /run/model-gateway /web-read /database-keys/postgres /database-keys/bot /database-keys/manager \
    && chown bot:bot /tool-results /data /keys /internal /tunnel /spool /assistant-homes /opt/agent-tools /project-tools /skill-store /run/model-gateway /web-read /database-keys/postgres /database-keys/bot /database-keys/manager \
    && chmod 700 /data /keys /tunnel /spool /database-keys/bot && chmod 750 /internal /assistant-homes /database-keys/manager && chmod 755 /tool-results /opt/agent-tools /project-tools /skill-store /run/model-gateway /web-read /database-keys/postgres
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=relay-builder /out/relay-bin ./relay-bin
COPY static ./static
COPY public-board ./public-board
COPY --from=build /app/public-board/dashboard/dist ./public-board/dashboard/dist
COPY docs/agent-api.md ./docs/agent-api.md
COPY agent-skill ./agent-skill
# The built-in rule files; dist/rules/service.js reads them at startup.
COPY docs/prompts ./docs/prompts
# Schema migrations, read by dist/db/migrate.js at start.
COPY db/migrations/control ./db/migrations/control
COPY skills ./skills
# Runner modules the control plane imports directly (tool volumes, command policy, notes, disk checks).
COPY runner/agent-products.mjs runner/acp-products.mjs runner/acp-install-worker.mjs runner/cli-config.mjs runner/command-policy.mjs runner/command-output.mjs runner/image-budget.mjs runner/result-owner.mjs runner/filesystem-id.mjs runner/credential-redaction.mjs runner/paths.mjs runner/disk.mjs runner/artifact-zip.mjs runner/notes.mjs runner/note-catalog.mjs runner/note-path.mjs runner/sensitive-paths.mjs runner/wire-protocol.mjs runner/node-protocol.mjs runner/secret-config.mjs ./runner/
# Manager modules the control plane imports directly (storage footprint, scan schedule, notes file tree).
COPY manager/storage-footprint.mjs manager/storage-schedule.mjs manager/file-tree.mjs ./manager/
RUN node --input-type=module -e "await import('./dist/core/single-flight.js'); await import('./dist/core/platform-alerts.js'); await import('./dist/core/runtime-health.js'); await import('./dist/app/storage.js'); await import('./dist/app/webhook-processor.js'); await import('./dist/app/webhook-recovery.js'); await import('./dist/github/pacer.js'); await import('./dist/github/gateway.js'); await import('./dist/review/pacing.js'); await import('./dist/agent/workspace.js'); await import('./dist/projects/local-manager.js'); await import('./dist/projects/permission-grant.js'); await import('./dist/projects/tools.js'); await import('./dist/projects/secrets.js'); await import('./dist/projects/secret-access.js'); await import('./dist/projects/relay-binaries.js'); await import('./dist/feedback/index.js'); await import('./dist/caretaking/index.js'); await import('./dist/pr-metrics/index.js'); await import('./dist/eval/outcome-miner.js'); await import('./dist/roles/flat-routing.js'); await import('./dist/roles/skill-store.js'); await import('./dist/roles/skill-library.js'); await import('./dist/roles/skill-library-api.js'); await import('./dist/roles/builtin-bundles.js'); await import('./dist/sync/index.js'); await import('./dist/cluster/index.js'); await import('./dist/public-board/config.js'); await import('./dist/public-board/security-scan.js'); await import('./dist/public-board/scripts.js'); await import('./dist/public-board/task-data.js'); await import('./dist/public-board/extensions.js'); await import('./dist/public-board/extension-triggers.js'); await import('./dist/public-board/extension-runner.js'); await import('./dist/public-board/editor-preview.js'); await import('./dist/public-board/editor-templates.js'); await import('./dist/public-board/editor-change.js'); await import('./dist/public-board/api.js'); await import('./dist/public-board/report-assets.js'); await import('./dist/public-board/widget-archive.js'); await import('./dist/public-board/reports.js'); await import('./dist/public-board/management.js'); await import('./dist/public-board/service.js'); await import('./dist/public-board/redaction-worker.js'); await import('./dist/tasks/workflow-dispatch.js'); await import('./dist/triggers/service.js'); await import('./dist/triggers/engine.js'); await import('./dist/triggers/script-host.js'); await import('./dist/triggers/script-assist.js'); await import('./dist/triggers/builtin-rules.js'); await import('./dist/triggers/dispatch-envelope.js'); await import('./dist/triggers/automation-rules.js'); await import('./dist/triggers/suggestions.js'); await import('./dist/triggers/suggestions-worker.js'); await import('./dist/triggers/management.js'); await import('./dist/actions/schedule-guard.js'); await import('./dist/actions/schedule-guard-management.js'); await import('./dist/events/index.js'); await import('./dist/events/action-script-sdk.js'); await import('./dist/events/action-script-sandbox.js'); await import('./dist/events/sandbox-worker.js'); await import('./dist/agent-api/index.js'); await import('./dist/subscriptions/api.js'); await import('./dist/subscriptions/gateway.js'); await import('./dist/harness/antigravity.js'); await import('./dist/github/merge-dispatch.js'); await import('./dist/merge-queue/index.js');"
# The entry gateway service runs from this image too (node webhook/main.mjs), as its own container.
COPY webhook/main.mjs webhook/spool.mjs ./webhook/
RUN node --input-type=module -e "await import('./webhook/main.mjs'); await import('./webhook/spool.mjs');"
COPY LICENSE ./LICENSE
COPY NOTICE ./NOTICE
USER 10001:10001
EXPOSE 8791
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s \
  CMD ["node", "--input-type=module", "-e", "const r = await fetch('http://127.0.0.1:8791/healthz'); if (!r.ok) process.exit(1)"]
CMD ["node", "dist/main.js"]
