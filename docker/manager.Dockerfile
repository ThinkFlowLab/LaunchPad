# Base images come from this organization's GHCR mirror at the digests pinned in .github/workflows/mirror.yml, not
# from Docker Hub. A build that cannot reach GHCR can pass another base, e.g. --build-arg NODE_IMAGE=node:22-bookworm-slim.
ARG NODE_IMAGE=ghcr.io/thinkflowlab/mirror/node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
# The manager reuses the control plane's PostgreSQL access (src/db: connection, migrations, the manager.sqlite import);
# only those modules are compiled here.
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY public-board/dashboard/package.json ./public-board/dashboard/package.json
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src/db/database.ts src/db/migrate.ts ./src/db/
COPY src/db/import/engine.ts src/db/import/convert.ts src/db/import/manager.ts src/db/import/manager-main.ts ./src/db/import/
RUN npx tsc -p tsconfig.json

FROM ${NODE_IMAGE}
WORKDIR /app
# package.json marks dist/*.js as ES modules; postgres has no dependencies of its own.
COPY package.json ./package.json
COPY --from=build /app/node_modules/postgres ./node_modules/postgres
COPY --from=build /app/dist/db ./dist/db
# Schema migrations, read by dist/db/migrate.js when the manager starts.
COPY db/migrations/manager ./db/migrations/manager
COPY manager ./manager
COPY runner/notes.mjs runner/note-path.mjs runner/note-catalog.mjs runner/image-budget.mjs runner/result-owner.mjs runner/filesystem-id.mjs runner/cli-config.mjs runner/command-policy.mjs runner/wire-protocol.mjs runner/node-protocol.mjs runner/sync-client.mjs runner/sensitive-paths.mjs runner/ssh-config.mjs runner/secret-config.mjs ./runner/
RUN for file in manager/*.mjs; do node --check "$file"; done
# node --check does not resolve imports; load the modules that pull in runner/ and dist/db so a missing file fails the
# image build. Do not import manager/main.mjs: it reads a token and starts the server.
RUN node --input-type=module -e "await import('./manager/projects.mjs'); await import('./manager/assistant-computers.mjs'); await import('./manager/runner-client.mjs'); await import('./manager/database.mjs'); await import('./manager/compute-driver.mjs'); await import('./manager/node-sync.mjs'); await import('./manager/node-model-proxy.mjs'); await import('./manager/node-agent.mjs'); await import('./dist/db/import/manager.js');"
COPY LICENSE ./LICENSE
COPY NOTICE ./NOTICE
RUN mkdir -p /data /opt/agent-tools /project-tools /skill-store /assistant-homes /tool-results /run/model-gateway /run/bot-runner && chown 10001:10001 /opt/agent-tools /project-tools /skill-store /assistant-homes /tool-results /run/model-gateway /run/bot-runner && chmod 700 /data && chmod 755 /opt/agent-tools /project-tools /skill-store /assistant-homes /tool-results /run/model-gateway && chmod 770 /run/bot-runner
USER 0:10001
CMD ["node", "manager/main.mjs"]
