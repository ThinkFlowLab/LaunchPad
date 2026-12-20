// Third-party images that tests start. Like the deployment, they come from this organization's GHCR mirror at the
// digests pinned in .github/workflows/mirror.yml, never from Docker Hub; test/ut/workflows/mirror-images.test.mjs keeps
// the two equal.
export const postgresImage = 'ghcr.io/thinkflowlab/mirror/postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5';
export const nodeImage = 'ghcr.io/thinkflowlab/mirror/node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e';
