# Base images come from this organization's GHCR mirror at the digests pinned in .github/workflows/mirror.yml, not
# from Docker Hub. A build that cannot reach GHCR can pass another base, e.g. --build-arg NODE_IMAGE=node:22-bookworm-slim.
ARG NODE_IMAGE=ghcr.io/thinkflowlab/mirror/node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ARG CLOUDFLARED_IMAGE=ghcr.io/thinkflowlab/mirror/cloudflared:2026.10.3@sha256:faa8e0a1475f137c910be6025f43c8e4092fdd35461b31e19fd1390657a1ff39
FROM ${CLOUDFLARED_IMAGE} AS connector
FROM ${NODE_IMAGE}
COPY --from=connector /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY tunnel/main.mjs /app/main.mjs
USER 10001:10001
CMD ["node", "/app/main.mjs"]
