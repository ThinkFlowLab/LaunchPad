-- The tables DigMate added on SQLite that W12a kept there (design/postgresql W12a §3): the Actions schedule guard and the
-- bot's workflow dispatches, project event triggers with their runs and the workflow run metadata they resolve jobs by,
-- evaluation runs, the public board's OIDC and task data ingest, personal agent API tokens and the review publish pacing.
-- Columns keep the shapes the code reads through oldSql (src/db/old-sql.ts): epoch milliseconds as bigint, 0/1 flags as
-- integer, JSON as text; ISO text times become timestamptz. A project's rows cascade from its registration.

-- Actions schedule guard (src/actions/schedule-guard*.ts).
CREATE TABLE actions_schedule_guard_settings (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  enabled integer NOT NULL DEFAULT 1,
  grace_minutes integer NOT NULL DEFAULT 15,
  cancel_late_duplicate integer NOT NULL DEFAULT 1,
  excluded_workflows text NOT NULL DEFAULT '[]',
  revision integer NOT NULL DEFAULT 1,
  updated_by text,
  updated_at timestamptz NOT NULL
);
CREATE TABLE actions_schedule_guard_state (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  activated_at_ms bigint NOT NULL,
  default_branch text,
  last_scanned_sha text,
  last_scanned_at_ms bigint NOT NULL DEFAULT 0,
  next_scan_at_ms bigint NOT NULL DEFAULT 0,
  scan_needed integer NOT NULL DEFAULT 1,
  account_type text,
  actions_permission text,
  contents_permission text,
  has_workflow_run_webhook integer,
  has_push_webhook integer,
  last_error text,
  lease text,
  lease_until bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL
);
CREATE TABLE actions_schedule_guard_workflows (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  workflow_path text NOT NULL,
  workflow_basename text NOT NULL,
  workflow_name text NOT NULL,
  crons_json text NOT NULL,
  invalid_crons_json text NOT NULL DEFAULT '[]',
  has_workflow_dispatch integer NOT NULL DEFAULT 0,
  required_inputs_missing_default_json text NOT NULL DEFAULT '[]',
  event_branch_mismatch_jobs_json text NOT NULL DEFAULT '[]',
  has_concurrency integer NOT NULL DEFAULT 0,
  concurrency_group text,
  cancel_in_progress text NOT NULL DEFAULT 'unset',
  has_schedule_guard integer NOT NULL DEFAULT 0,
  parse_error text,
  first_seen_at_ms bigint NOT NULL,
  last_seen_sha text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, workflow_path)
);
-- A workflow_job webhook names its workflow by name only when its run is unknown (resolveWorkflowJobMetadata).
CREATE INDEX actions_schedule_guard_workflows_name ON actions_schedule_guard_workflows(repository_id, lower(workflow_name));
CREATE TABLE actions_schedule_guard_dispatches (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  workflow_path text NOT NULL,
  workflow_basename text NOT NULL,
  default_branch text NOT NULL,
  cycle_key text NOT NULL,
  cycle_at_ms bigint NOT NULL,
  next_cycle_at_ms bigint NOT NULL,
  grace_minutes integer NOT NULL,
  state text NOT NULL CHECK (state IN ('inflight', 'dispatched', 'skipped', 'failed', 'unknown')),
  reason text,
  bot_dispatch_id text,
  dispatch_run_id bigint,
  dispatch_html_url text,
  observed_run_id bigint,
  dispatched_at_ms bigint,
  dispatched_at timestamptz,
  last_late_check_at_ms bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (repository_id, workflow_path, cycle_key)
);
CREATE INDEX idx_asg_dispatches_repo_created ON actions_schedule_guard_dispatches(repository_id, cycle_at_ms DESC, created_at DESC);
CREATE INDEX idx_asg_dispatches_repo_wf_active ON actions_schedule_guard_dispatches(repository_id, workflow_path, state, next_cycle_at_ms);
-- Every workflow_run / workflow_job webhook looks up the fallback dispatch of its run.
CREATE INDEX idx_asg_dispatches_repo_run ON actions_schedule_guard_dispatches(repository_id, dispatch_run_id) WHERE dispatch_run_id IS NOT NULL;
-- Fallback dispatches are a small share of the rows (most record observed schedule runs): a webhook finds the fallback
-- of its workflow's cycle, and each tick the dispatches to poll for late runs, without walking the repository's cycles.
CREATE INDEX idx_asg_dispatches_repo_path_active ON actions_schedule_guard_dispatches(repository_id, lower(workflow_path), cycle_at_ms DESC)
  WHERE state IN ('inflight', 'dispatched', 'unknown');
CREATE INDEX idx_asg_dispatches_late_poll ON actions_schedule_guard_dispatches(repository_id, dispatched_at_ms DESC) WHERE state = 'dispatched';
CREATE TABLE actions_schedule_guard_cancels (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  dispatch_id text NOT NULL REFERENCES actions_schedule_guard_dispatches(id) ON DELETE CASCADE,
  workflow_path text NOT NULL,
  cycle_key text NOT NULL,
  late_run_id bigint NOT NULL,
  late_run_created_at text NOT NULL,
  late_run_html_url text,
  dispatch_run_id bigint,
  dispatch_run_status text,
  dispatch_run_conclusion text,
  decision text NOT NULL CHECK (decision IN ('pending', 'cancelled', 'preserved_run_a_cancelled', 'preserved_run_a_failed',
    'preserved_run_a_unconfirmed', 'preserved_cancel_disabled', 'preserved_permission_missing', 'already_completed', 'cancel_failed')),
  detail text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (repository_id, late_run_id)
);
CREATE INDEX idx_asg_cancels_repo_created ON actions_schedule_guard_cancels(repository_id, created_at DESC);
CREATE INDEX idx_asg_cancels_pending ON actions_schedule_guard_cancels(decision, updated_at);
CREATE INDEX idx_asg_cancels_dispatch ON actions_schedule_guard_cancels(dispatch_id);

-- The bot's own workflow_dispatch calls (src/tasks/workflow-dispatch.ts).
CREATE TABLE bot_workflow_dispatches (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  task_id text,
  trigger_id text,
  source text NOT NULL DEFAULT 'task' CHECK (source IN ('task', 'github_write', 'schedule_guard')),
  dispatch_key text NOT NULL,
  workflow text NOT NULL,
  workflow_basename text NOT NULL,
  ref text NOT NULL,
  inputs_digest text NOT NULL DEFAULT '',
  state text NOT NULL CHECK (state IN ('inflight', 'sent', 'failed', 'unknown')),
  run_id bigint,
  html_url text,
  dispatched_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX idx_bot_workflow_dispatches_repo_run ON bot_workflow_dispatches(repository_id, run_id);
CREATE INDEX idx_bot_workflow_dispatches_repo_match ON bot_workflow_dispatches(repository_id, workflow_basename, ref, dispatched_at_ms DESC);
CREATE INDEX idx_bot_workflow_dispatches_task ON bot_workflow_dispatches(task_id, state);
-- A workflow_dispatch webhook without a known run correlates with the recent dispatches GitHub answered without one.
CREATE INDEX idx_bot_workflow_dispatches_unclaimed ON bot_workflow_dispatches(repository_id, dispatched_at_ms DESC) WHERE run_id IS NULL;

-- Project event triggers (src/triggers/*).
CREATE TABLE project_event_triggers (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('workflow_run', 'workflow_job', 'board_data.uploaded')),
  creator_id text NOT NULL,
  owner_id text NOT NULL,
  maintainer_id text NOT NULL,
  actor_id text NOT NULL,
  approver_id text,
  authorization_revision bigint NOT NULL,
  grant_snapshot text NOT NULL,
  spec text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL CHECK (state IN ('active', 'paused', 'deleted')),
  reason text,
  last_triggered_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX idx_project_event_triggers_project ON project_event_triggers(project_id, state, event_type);
CREATE TABLE project_event_trigger_runs (
  id text PRIMARY KEY,
  trigger_id text NOT NULL REFERENCES project_event_triggers(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  dedup_key text NOT NULL,
  event_type text NOT NULL,
  delivery_id text,
  task_id text,
  status text NOT NULL CHECK (status IN ('created', 'skipped_bot_dispatched', 'skipped_cooldown', 'skipped_budget', 'skipped_overlap',
    'skipped_disabled', 'skipped_auth')),
  reason text,
  facts_json text NOT NULL DEFAULT '{}',
  day integer NOT NULL,
  created_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (trigger_id, dedup_key)
);
CREATE INDEX idx_project_event_trigger_runs_trigger_day ON project_event_trigger_runs(trigger_id, day, status);
CREATE INDEX idx_project_event_trigger_runs_project ON project_event_trigger_runs(project_id, created_at_ms DESC, id DESC);
-- The tasks a trigger created, whose live status its concurrency limit counts.
CREATE INDEX idx_project_event_trigger_runs_created ON project_event_trigger_runs(trigger_id, task_id) WHERE status = 'created' AND task_id IS NOT NULL;
-- (repository, run) → workflow path, name and event, recorded from workflow_run webhooks for the workflow_job ones that
-- omit workflow.path.
CREATE TABLE workflow_run_metadata (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  workflow_path text,
  workflow_name text,
  trigger_event text,
  head_branch text,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (repository_id, run_id)
);
CREATE INDEX idx_workflow_run_metadata_repo_updated ON workflow_run_metadata(repository_id, updated_at_ms DESC, run_id DESC);
CREATE INDEX workflow_run_metadata_name ON workflow_run_metadata(repository_id, lower(workflow_name)) WHERE workflow_path IS NOT NULL;

-- Evaluation runs (src/eval/run-*.ts); a run goes with its evaluation set, as it did before the set moved (W9b).
CREATE TABLE eval_runs (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  set_id text NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  model_name text NOT NULL,
  split text CHECK (split IS NULL OR split IN ('train', 'validation', 'test')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  tasks_total integer NOT NULL DEFAULT 0,
  tasks_scored integer NOT NULL DEFAULT 0,
  tasks_skipped integer NOT NULL DEFAULT 0,
  tasks_failed integer NOT NULL DEFAULT 0,
  tasks_passed integer NOT NULL DEFAULT 0,
  score_sum double precision,
  coverage double precision,
  complete double precision,
  valid double precision,
  error text,
  created_at timestamptz NOT NULL,
  created_by text,
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX eval_runs_repository ON eval_runs(repository_id, created_at);
CREATE INDEX eval_runs_set ON eval_runs(set_id, created_at);
CREATE INDEX eval_runs_running ON eval_runs(id) WHERE status = 'running';
CREATE TABLE eval_run_results (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  split text NOT NULL CHECK (split IN ('train', 'validation', 'test')),
  status text NOT NULL CHECK (status IN ('scored', 'skipped', 'failed')),
  passed integer,
  score double precision,
  layers text,
  observed text,
  error text,
  started_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX eval_run_results_run ON eval_run_results(run_id, started_at);
CREATE INDEX eval_run_results_task ON eval_run_results(task_id);
CREATE TABLE eval_run_usage (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  task_id text,
  model_id text NOT NULL,
  model_name text NOT NULL,
  request_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  duration_ms bigint,
  http_status integer,
  state text NOT NULL CHECK (state IN ('received', 'failed', 'timeout', 'cancelled')),
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  currency text,
  input_per_million double precision,
  output_per_million double precision,
  cache_per_million double precision,
  cost double precision,
  error text
);
CREATE INDEX eval_run_usage_run ON eval_run_usage(run_id, requested_at);

-- The public board's GitHub Actions OIDC ingest (src/public-board/oidc.ts).
CREATE TABLE public_board_oidc_rules (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  workflow text NOT NULL,
  refs_json text NOT NULL,
  events_json text NOT NULL,
  environment text,
  path_prefix text NOT NULL DEFAULT '',
  allow_overwrite integer NOT NULL DEFAULT 1 CHECK (allow_overwrite IN (0, 1)),
  trigger_extensions_json text NOT NULL DEFAULT '[]',
  max_file_bytes bigint NOT NULL DEFAULT 10485760,
  last_used_at bigint,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX idx_public_board_oidc_rules_repo ON public_board_oidc_rules(repository_id, enabled, created_at);
CREATE TABLE public_board_oidc_uploads (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  rule_id text NOT NULL,
  rule_name text NOT NULL,
  paths_json text NOT NULL,
  file_count integer NOT NULL,
  total_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  workflow_ref text NOT NULL,
  git_ref text NOT NULL,
  commit_sha text,
  event_name text NOT NULL,
  run_id text,
  run_attempt text,
  actor text,
  triggered_extensions_json text NOT NULL DEFAULT '[]',
  created_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX idx_public_board_oidc_uploads_repo ON public_board_oidc_uploads(repository_id, created_at_ms DESC, id DESC);
-- The per-rule hourly upload limit.
CREATE INDEX idx_public_board_oidc_uploads_rule ON public_board_oidc_uploads(repository_id, rule_id, created_at_ms);

-- Board data written by tasks (src/public-board/task-data.ts).
CREATE TABLE public_board_task_data_rules (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled integer NOT NULL DEFAULT 1,
  path_prefix text NOT NULL,
  allow_overwrite integer NOT NULL DEFAULT 1,
  allowed_extensions_json text NOT NULL DEFAULT '[".json",".md"]',
  max_file_bytes bigint NOT NULL DEFAULT 2097152,
  trigger_extensions_json text NOT NULL DEFAULT '[]',
  last_used_at bigint,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX idx_public_board_task_data_rules_repo ON public_board_task_data_rules(repository_id, enabled, created_at);
CREATE TABLE public_board_task_data_writes (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  rule_id text NOT NULL,
  rule_name text NOT NULL,
  task_id text NOT NULL,
  path text NOT NULL,
  bytes bigint NOT NULL DEFAULT 0,
  sha256 text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('written', 'rejected')),
  error_code text,
  triggered_extensions_json text NOT NULL DEFAULT '[]',
  created_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX idx_public_board_task_data_writes_repo ON public_board_task_data_writes(repository_id, created_at_ms DESC, id DESC);
CREATE INDEX idx_public_board_task_data_writes_task ON public_board_task_data_writes(task_id, status);

-- Personal agent API tokens (src/agent-api/tokens.ts). Users and principals live here, so a token goes with its user in
-- the transaction that deletes the user. Revoked tokens are deleted; each deletion is announced, so a request a token
-- authorized stops at its next authorization in every process.
CREATE TABLE agent_api_tokens (
  id text PRIMARY KEY,
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  token_encrypted text,
  scopes text NOT NULL,
  project_ids text,
  expires_at bigint NOT NULL,
  last_used_at bigint,
  revoked_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX idx_agent_api_tokens_user ON agent_api_tokens(user_id, created_at DESC);
CREATE INDEX agent_api_tokens_principal ON agent_api_tokens(principal_id);
CREATE FUNCTION agent_api_token_revoked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agent_token_revoked', OLD.id);
  RETURN NULL;
END$$;
CREATE TRIGGER agent_api_tokens_revoked AFTER DELETE ON agent_api_tokens FOR EACH ROW EXECUTE FUNCTION agent_api_token_revoked();
CREATE TRIGGER agent_api_tokens_revoked_at AFTER UPDATE OF revoked_at ON agent_api_tokens FOR EACH ROW
  WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION agent_api_token_revoked();

-- Each Issue/PR's last review publications, for the review pacing (src/review/pacing.ts).
CREATE TABLE review_publish_state (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  object_number bigint NOT NULL,
  content_sha text,
  last_published_at bigint NOT NULL DEFAULT 0,
  recent_publishes text NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, object_number)
);
