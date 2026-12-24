// Third-party images that tests start. Like the deployment, they come from this organization's GHCR mirror at the
// digests pinned in .github/workflows/mirror.yml, never from Docker Hub; test/ut/workflows/mirror-images.test.mjs keeps
// the two equal.
export const postgresImage = 'ghcr.io/thinkflowlab/mirror/postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5';
export const nodeImage = 'ghcr.io/thinkflowlab/mirror/node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e';

// Server settings of that PostgreSQL. A test run throws its data away, so they drop durability and background-maintenance
// overhead (fsync, autovacuum, bgwriter, replication WAL) while keeping ample connections and shared buffers inside the
// 512 MB shm / 4 GB tmpfs budget of its container.
export const postgresSettings = ['fsync=off', 'synchronous_commit=off', 'full_page_writes=off', 'max_connections=1000',
  'shared_buffers=256MB', 'max_wal_size=256MB', 'min_wal_size=64MB', 'checkpoint_timeout=1h', 'autovacuum=off',
  'bgwriter_lru_maxpages=0', 'wal_level=minimal', 'max_wal_senders=0'];
