-- Evaluation bank, feedback box, memory consolidation, project caretaking and file sync (design/postgresql W9b). Their
-- readers read PostgreSQL; only caretaking's settings and active runs keep SQLite copies (src/storage/repo/
-- project-operations-sqlite.ts). Payload files (feedback bodies, caretaking run and goal payloads, sync blobs) stay on
-- disk as before; the rows here index them.

-- The evaluation task bank (src/eval/): one set per repository groups tasks; a prompt occupies one split of a set
-- (task_key is its content hash), so a validation prompt never leaks into the test split.
CREATE TABLE eval_sets (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  created_by text
);
CREATE INDEX eval_sets_repository ON eval_sets(repository_id);
CREATE INDEX eval_sets_created ON eval_sets(created_at DESC, id DESC);

CREATE TABLE eval_tasks (
  id text PRIMARY KEY,
  set_id text NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  split text NOT NULL CHECK (split IN ('train', 'validation', 'test')),
  task_key text NOT NULL,
  title text NOT NULL,
  prompt text NOT NULL,
  context jsonb NOT NULL DEFAULT '{}',
  expected jsonb NOT NULL DEFAULT '{}',
  source text NOT NULL CHECK (source IN ('task_history', 'failure', 'manual')),
  source_ref text,
  tags jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL,
  created_by text,
  UNIQUE (set_id, task_key)
);
CREATE INDEX eval_tasks_set_split ON eval_tasks(set_id, split, status);
CREATE INDEX eval_tasks_repository ON eval_tasks(repository_id, status);

-- The platform feedback box (src/feedback/): an index row per submission; the body and environment snapshot are a gzipped
-- JSON file under the feedback directory. No foreign key: feedback outlives its project, with the name frozen at submission.
-- A submission takes the advisory lock of its idempotency scope, so the per-run cap counts what was committed before it.
CREATE TABLE feedback_entries (
  id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaged', 'resolved', 'dismissed')),
  category text NOT NULL CHECK (category IN ('skill', 'tool', 'prompt', 'workflow', 'environment', 'other')),
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
  title text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('project_role', 'dispatch_manager', 'role_conversation', 'management_assistant', 'group_assistant', 'memory_consolidation')),
  repository_id text,
  repository_full_name text,
  role_id text,
  harness_id text,
  model_name text,
  task_id text,
  run_id text,
  conversation_id text,
  untrusted_context integer NOT NULL DEFAULT 0 CHECK (untrusted_context IN (0, 1)),
  target_ref text,
  idempotency_scope text NOT NULL,
  idempotency_key text,
  payload_relpath text NOT NULL,
  payload_bytes bigint NOT NULL,
  payload_sha256 text NOT NULL,
  triage_note text,
  triaged_by text,
  triaged_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX feedback_entries_status_created ON feedback_entries(status, created_at DESC, id DESC);
CREATE INDEX feedback_entries_repo_created ON feedback_entries(repository_id, created_at DESC, id DESC);
CREATE INDEX feedback_entries_source_created ON feedback_entries(source_kind, created_at DESC, id DESC);
CREATE INDEX feedback_entries_created ON feedback_entries(created_at DESC, id DESC);
CREATE UNIQUE INDEX feedback_entries_idempotency ON feedback_entries(idempotency_scope, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX feedback_entries_scope_created ON feedback_entries(idempotency_scope, created_at DESC);

-- Nightly and manual memory consolidation (src/memory/): per scope (a project, a group assistant or a person) its
-- overrides and last outcome, and the runs. A scope has at most one running run, and at most one nightly run per logical
-- day: two starts of the same run get one row. The global settings stay in SQLite's `settings`.
CREATE TABLE memory_consolidation_state (
  scope_kind text NOT NULL CHECK (scope_kind IN ('project', 'group_assistant', 'personal_assistant')),
  scope_id text NOT NULL,
  enabled_override integer CHECK (enabled_override IN (0, 1)),
  model_id text,
  last_run_id text,
  last_logical_day text,
  last_completed_at timestamptz,
  last_status text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (scope_kind, scope_id)
);
CREATE INDEX memory_consolidation_state_model ON memory_consolidation_state(model_id) WHERE model_id IS NOT NULL;

CREATE TABLE memory_consolidation_runs (
  id text PRIMARY KEY,
  -- The order runs were recorded in, for runs that started at the same time (SQLite's rowid).
  seq bigint GENERATED BY DEFAULT AS IDENTITY UNIQUE,
  scope_kind text NOT NULL CHECK (scope_kind IN ('project', 'group_assistant', 'personal_assistant')),
  scope_id text NOT NULL,
  logical_day text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('nightly', 'manual')),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'skipped')),
  model_id text,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  summary text,
  changed_files_json jsonb NOT NULL DEFAULT '[]',
  deleted_files_json jsonb NOT NULL DEFAULT '[]',
  error_code text,
  error_detail text
);
CREATE UNIQUE INDEX memory_consolidation_nightly_day ON memory_consolidation_runs(scope_kind, scope_id, logical_day) WHERE trigger = 'nightly';
CREATE UNIQUE INDEX memory_consolidation_running ON memory_consolidation_runs(scope_kind, scope_id) WHERE status = 'running';
CREATE INDEX memory_consolidation_runs_scope ON memory_consolidation_runs(scope_kind, scope_id, started_at DESC);
CREATE INDEX memory_consolidation_runs_started ON memory_consolidation_runs(started_at);

-- Repository overview and daily caretaking (src/caretaking/): per project its settings, evaluation runs, goals with their
-- progress snapshots and linked objects, and the triage state of each finding. The run snapshots and goal definitions are
-- immutable JSON files under the caretaking directory. Every write of a project takes its advisory lock first
-- (`caretaking:<repository>`), and a run is created once per task under the task's lock (`caretaking-run:<task>`).
-- The settings and the queued or running runs keep SQLite copies for the schedules, which check them synchronously.
CREATE TABLE project_caretaking_settings (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  target_scores_json jsonb NOT NULL DEFAULT '{}',
  schedule_id text,
  goals_revision bigint NOT NULL DEFAULT 1,
  revision bigint NOT NULL DEFAULT 1,
  updated_by text,
  updated_at timestamptz NOT NULL
);

CREATE TABLE project_caretaking_runs (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  task_id text,
  trigger_source text NOT NULL,
  status text NOT NULL,
  skip_reason text,
  base_branch text,
  head_sha text,
  overall_score integer,
  dim_scores_json jsonb,
  findings_open_count integer NOT NULL DEFAULT 0,
  payload_path text,
  payload_sha256 text,
  payload_bytes bigint NOT NULL DEFAULT 0,
  created_by text,
  created_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX caretaking_runs_repo_time ON project_caretaking_runs(repository_id, created_at DESC, id DESC);
CREATE INDEX caretaking_runs_task ON project_caretaking_runs(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX caretaking_runs_active ON project_caretaking_runs(repository_id) WHERE status IN ('queued', 'running');

CREATE TABLE project_caretaking_goals (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  kind text NOT NULL,
  dimension_key text,
  status text NOT NULL,
  title text NOT NULL,
  target_date text,
  progress_pct integer,
  health_state text,
  latest_summary text,
  finding_fingerprint text,
  source_run_id text,
  last_evaluated_run_id text,
  payload_path text NOT NULL,
  payload_sha256 text NOT NULL,
  payload_bytes bigint NOT NULL DEFAULT 0,
  revision bigint NOT NULL DEFAULT 1,
  created_by text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX caretaking_goals_repo_status ON project_caretaking_goals(repository_id, status, updated_at DESC);
-- One active or paused goal adopts a finding.
CREATE UNIQUE INDEX caretaking_goals_repo_fingerprint ON project_caretaking_goals(repository_id, finding_fingerprint)
  WHERE finding_fingerprint IS NOT NULL AND status IN ('active', 'paused');

CREATE TABLE project_caretaking_goal_snapshots (
  goal_id text NOT NULL REFERENCES project_caretaking_goals(id) ON DELETE CASCADE,
  run_id text NOT NULL REFERENCES project_caretaking_runs(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  progress_pct integer,
  health_state text,
  evaluated_at timestamptz NOT NULL,
  PRIMARY KEY (goal_id, run_id)
);
CREATE INDEX caretaking_goal_snapshots_goal_time ON project_caretaking_goal_snapshots(goal_id, evaluated_at DESC);
CREATE INDEX caretaking_goal_snapshots_run ON project_caretaking_goal_snapshots(run_id);

CREATE TABLE project_caretaking_goal_links (
  goal_id text NOT NULL REFERENCES project_caretaking_goals(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  object_type text NOT NULL,
  object_ref text NOT NULL,
  source text NOT NULL,
  object_state text,
  object_title text,
  relation_note text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (goal_id, object_type, object_ref)
);
CREATE INDEX caretaking_goal_links_repo_obj ON project_caretaking_goal_links(repository_id, object_type, object_ref);

CREATE TABLE project_caretaking_findings (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  primary_ref text NOT NULL,
  dimension_key text NOT NULL,
  state text NOT NULL,
  snoozed_until timestamptz,
  dismiss_reason text,
  goal_id text REFERENCES project_caretaking_goals(id) ON DELETE SET NULL,
  first_run_id text,
  last_run_id text,
  updated_by text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, fingerprint)
);
CREATE INDEX caretaking_findings_repo_ref ON project_caretaking_findings(repository_id, dimension_key, primary_ref);
CREATE INDEX caretaking_findings_goal ON project_caretaking_findings(goal_id) WHERE goal_id IS NOT NULL;

-- FileSyncEngine (src/sync/): conflicts kept for audit, each scope's manifest revision and the revision each path last
-- changed at, the blobs each scope references, and the scoped sync tokens. Scopes are names of other domains' objects (a
-- project, an assistant HOME generation, a tool-results owner), not foreign keys: their deletions delete these rows. Two
-- manifests of one scope reconcile under the scope's advisory lock. Blob references are registered under the shared
-- `sync-blobs` lock, which the orphan sweep holds exclusively while it reads them and removes the files.
CREATE TABLE sync_conflicts (
  id text PRIMARY KEY,
  -- The order conflicts were recorded in, for conflicts recorded at the same time (SQLite's rowid).
  seq bigint GENERATED BY DEFAULT AS IDENTITY UNIQUE,
  namespace text NOT NULL,
  scope text NOT NULL,
  path text NOT NULL,
  mode text NOT NULL,
  resolution text NOT NULL,
  actor text NOT NULL,
  base_revision bigint NOT NULL,
  current_revision bigint NOT NULL,
  base_sha256 text,
  current_sha256 text,
  local_sha256 text,
  conflict_path text,
  reason text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX sync_conflicts_ns_scope ON sync_conflicts(namespace, scope, created_at DESC);
CREATE INDEX sync_conflicts_created ON sync_conflicts(created_at);

CREATE TABLE sync_scope_revisions (
  namespace text NOT NULL,
  scope text NOT NULL,
  digest text NOT NULL,
  revision bigint NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, scope)
);

CREATE TABLE sync_scope_entries (
  namespace text NOT NULL,
  scope text NOT NULL,
  path text NOT NULL,
  fingerprint text NOT NULL,
  scope_rev bigint NOT NULL,
  PRIMARY KEY (namespace, scope, path)
);
CREATE INDEX sync_scope_entries_rev ON sync_scope_entries(namespace, scope, scope_rev);

CREATE TABLE sync_blob_refs (
  namespace text NOT NULL,
  scope text NOT NULL,
  sha256 text NOT NULL,
  bytes bigint NOT NULL,
  staged integer NOT NULL DEFAULT 0 CHECK (staged IN (0, 1)),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, scope, sha256)
);
CREATE INDEX sync_blob_refs_sha ON sync_blob_refs(sha256);
CREATE INDEX sync_blob_refs_staged ON sync_blob_refs(staged, updated_at);

-- Expiry and revocation stay epoch milliseconds, as the token checks compare them with the clock.
CREATE TABLE sync_tokens (
  id text PRIMARY KEY,
  seq bigint GENERATED BY DEFAULT AS IDENTITY UNIQUE,
  secret_hash text NOT NULL,
  actor text NOT NULL,
  actor_tag text NOT NULL,
  grants jsonb NOT NULL,
  expires_at bigint NOT NULL,
  revoked_at bigint,
  created_at timestamptz NOT NULL,
  created_by text NOT NULL
);
CREATE INDEX sync_tokens_expires ON sync_tokens(expires_at);
CREATE INDEX sync_tokens_actor ON sync_tokens(actor) WHERE revoked_at IS NULL;
