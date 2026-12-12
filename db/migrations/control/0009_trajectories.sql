-- The index of what the control plane keeps on disk beside the database (design/postgresql W2 §4.6): trajectory files
-- (append-only JSONL, one per run, dispatch or conversation turn), content-addressed blobs, their totals per project,
-- and temporary tool result files. The bodies stay in files; these rows locate them. No foreign keys: rows outlive or
-- precede the rows that refer to them, and project removal deletes them explicitly (src/storage/repo/trajectories.ts).

CREATE TABLE trajectory_files (
  id text PRIMARY KEY,
  repository_id text,
  task_id text,
  run_id text,
  conversation_id text,
  turn_id text,
  path text NOT NULL,
  -- The engine instance (src/tasks/repo/claims.ts) whose process writes the file while it is open; NULL for a file
  -- imported from SQLite. The sealer closes an open file only when that instance is gone.
  owner text,
  created_at timestamptz NOT NULL,
  closed_at timestamptz,
  bytes bigint,
  records integer,
  last_sha256 text,
  -- Records and bytes per record type, [count, bytes]; `unverified: true` for a file sealed with a broken chain.
  counts jsonb,
  -- Retention by days (#671): expired_at: refs read as expired; deleted_at: the file is gone from disk.
  expired_at timestamptz,
  deleted_at timestamptz
);
-- Files left open by a process that stopped, which the sealer closes; few rows at any time.
CREATE INDEX trajectory_files_open ON trajectory_files (created_at) WHERE closed_at IS NULL;
CREATE INDEX trajectory_files_repository ON trajectory_files (repository_id, created_at);
CREATE INDEX trajectory_files_conversation ON trajectory_files (conversation_id) WHERE conversation_id IS NOT NULL;
-- Closed files of tasks and dispatches that may still expire, per project in closed_at order.
CREATE INDEX trajectory_files_expiry ON trajectory_files (repository_id, closed_at, id)
  WHERE expired_at IS NULL AND closed_at IS NOT NULL AND conversation_id IS NULL;
-- Expired files whose file is still to be removed.
CREATE INDEX trajectory_files_removal ON trajectory_files (expired_at) WHERE expired_at IS NOT NULL AND deleted_at IS NULL;

-- Content-addressed blobs, one row per project that stored one. A blob's file is shared by content and removed with the
-- last project that holds it.
CREATE TABLE trajectory_blobs (
  repository_id text NOT NULL,
  sha256 text NOT NULL,
  bytes bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, sha256)
);
CREATE INDEX trajectory_blobs_hash ON trajectory_blobs (sha256);

-- Totals per project ('' for none) for the storage page: kind 'files' counts closed files and their bytes,
-- 'records:<type>' lines and their bytes, 'blobs' and 'expired' likewise. Each process adds its changes in batches.
CREATE TABLE trajectory_usage (
  repository_id text NOT NULL,
  kind text NOT NULL,
  count bigint NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, kind)
);
-- The batches of totals already added, by the id their writer gave them: a batch retried after an answer that never
-- came is not added twice. Kept for a day.
CREATE TABLE trajectory_usage_batches (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Temporary immutable tool results (src/storage/tool-results.ts), kept for a day and their rows seven more.
CREATE TABLE tool_result_files (
  file text PRIMARY KEY,
  owner text NOT NULL,
  source text NOT NULL,
  repository_id text,
  task_id text,
  conversation_id text,
  bytes bigint NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (owner, source)
);
CREATE INDEX tool_result_files_repository ON tool_result_files (repository_id);
CREATE INDEX tool_result_files_conversation ON tool_result_files (conversation_id);
CREATE INDEX tool_result_files_expiry ON tool_result_files (expires_at);
CREATE INDEX tool_result_files_owner ON tool_result_files (owner, expires_at);
