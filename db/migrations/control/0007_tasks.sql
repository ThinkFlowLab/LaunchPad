-- Task engine (design/postgresql W2): tasks and their state, claims, runs and leases, the timeline and side-effect
-- ledgers, parent/child links and the per-task configuration rows. The trajectory index tables follow in W2d.
-- Tables that domains still on SQLite read through a keyed copy carry `mirror_version` (0006), removed in W11.

-- Queue tickets: a task entering a claimable state takes the next value (replaces the single-row task_queue_counter).
CREATE SEQUENCE task_queue_seq;

CREATE TABLE tasks (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id),
  kind text NOT NULL,
  status text NOT NULL,
  priority text NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
  queue_seq bigint NOT NULL DEFAULT 0,
  phase text NOT NULL DEFAULT 'prepare',
  summary text NOT NULL,
  unique_key text UNIQUE,
  input jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  target_type text,                       -- input.target.type, kept by the repository
  wait_for_task_id text,                  -- input.wait_for_review, kept by the repository
  object_number bigint,
  head_sha text,
  source_task_id text,
  source_delivery_id text,
  workflow_id text,
  generation bigint,
  workspace_id text,
  claim_token text,
  error_code text,
  attempt integer NOT NULL DEFAULT 1,
  next_run_at timestamptz NOT NULL DEFAULT 'epoch',
  retry_count integer NOT NULL DEFAULT 0,
  retry_error_code text,
  retry_cycle_started_at timestamptz,
  wait_count integer NOT NULL DEFAULT 0,
  rate_limit_bucket text,
  review_update_cursor bigint NOT NULL DEFAULT 0,
  model_started boolean NOT NULL DEFAULT false,
  publication_started boolean NOT NULL DEFAULT false,
  -- Run time (was task_metrics): runtime_ms accumulates closed intervals, active_since opens the current one.
  runtime_ms bigint NOT NULL DEFAULT 0,
  active_since timestamptz,
  runtime_complete boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX tasks_repo_created ON tasks (repository_id, created_at DESC, id DESC);
CREATE INDEX tasks_object ON tasks (repository_id, object_number, kind, created_at DESC);
CREATE INDEX tasks_source_delivery ON tasks (source_delivery_id) WHERE source_delivery_id IS NOT NULL;
CREATE INDEX tasks_source_task ON tasks (source_task_id) WHERE source_task_id IS NOT NULL;
CREATE INDEX tasks_wait_for ON tasks (wait_for_task_id) WHERE wait_for_task_id IS NOT NULL;
-- The engine's candidates: only claimable rows and the waiting states it sweeps are indexed.
CREATE INDEX tasks_queue ON tasks (repository_id, priority, queue_seq, id)
  WHERE status IN ('queued', 'retry_wait', 'waiting_configuration', 'waiting_environment', 'waiting_pr_head');
CREATE INDEX tasks_waiting ON tasks (status, next_run_at)
  WHERE status IN ('waiting_coordination', 'waiting_event', 'waiting_permission', 'needs_replan');
CREATE INDEX tasks_running ON tasks (repository_id) WHERE status = 'running';
CREATE TRIGGER tasks_mirror_version BEFORE INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();
-- Columns of a task derived from its own row, kept in the statement that writes it. Rows in other tables that follow a
-- write (timeline rows, child events, ...) are the repository's (src/tasks/repo/).
--  - queue ticket: a new task, a changed priority, or entering a claimable state takes the next ticket, except a task the
--    user paused resuming, or a task preempted (#476) or paused for maintenance (#1463) at the same attempt and priority;
--  - run time: an interval opens when the task enters an active state and is added to runtime_ms when it leaves;
--  - target_type and wait_for_task_id mirror input.target.type and input.wait_for_review for the scheduler's filters.
CREATE FUNCTION tasks_derive() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claimable constant text[] := ARRAY['queued', 'retry_wait', 'waiting_configuration', 'waiting_environment', 'waiting_pr_head'];
  active constant text[] := ARRAY['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'];
BEGIN
  NEW.target_type := NEW.input #>> '{target,type}';
  NEW.wait_for_task_id := nullif(nullif(NEW.input ->> 'wait_for_review', ''), '0');
  IF TG_OP = 'INSERT' THEN
    -- An imported row keeps its ticket; the import moves the sequence past them.
    IF NEW.queue_seq = 0 THEN NEW.queue_seq := nextval('task_queue_seq'); END IF;
    IF NEW.status = ANY (active) THEN NEW.active_since := coalesce(NEW.active_since, now()); END IF;
    RETURN NEW;
  END IF;
  IF OLD.priority <> NEW.priority OR (OLD.status <> NEW.status AND NEW.status = ANY (claimable)
      AND NOT (OLD.status = 'paused' AND coalesce(OLD.error_code, '') = 'user_pause' AND NEW.attempt = OLD.attempt)
      AND NOT (coalesce(NEW.error_code, '') IN ('preempted_by_priority', 'maintenance_paused') AND NEW.attempt = OLD.attempt AND NEW.priority = OLD.priority)) THEN
    NEW.queue_seq := nextval('task_queue_seq');
  END IF;
  IF OLD.status <> NEW.status THEN
    IF OLD.active_since IS NOT NULL AND NOT (NEW.status = ANY (active)) THEN
      NEW.runtime_ms := NEW.runtime_ms + greatest(0, (extract(epoch FROM now() - OLD.active_since) * 1000)::bigint);
    END IF;
    NEW.active_since := CASE WHEN NEW.status = ANY (active) THEN coalesce(OLD.active_since, now()) END;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER tasks_derive BEFORE INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_derive();

CREATE TABLE task_records (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  contract jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  completed jsonb NOT NULL DEFAULT '[]',
  next_action text,
  selections jsonb NOT NULL DEFAULT '[]',
  candidate text,
  acceptance text,
  pending text,
  rounds integer NOT NULL DEFAULT 0,
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE TRIGGER task_records_mirror_version BEFORE INSERT OR UPDATE ON task_records FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

-- A claim names the engine instance that holds it; an instance is alive while it holds its session advisory lock.
CREATE TABLE task_claims (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  token text NOT NULL,
  owner text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX task_claims_repository ON task_claims (repository_id);
CREATE INDEX task_claims_owner ON task_claims (owner);
CREATE TRIGGER task_claims_mirror_version BEFORE INSERT OR UPDATE ON task_claims FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

CREATE TABLE task_origins (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  source_kind text NOT NULL,
  project_id text NOT NULL,
  source_role text,
  principal_id text,
  conversation_id text,
  source_message text,
  source_task_id text,
  source_run_id text,
  owner_key text NOT NULL,
  executor_role text,
  permissions text,
  config_revision integer NOT NULL,
  authorization_revision integer,
  principal_capabilities text,
  created_at timestamptz NOT NULL DEFAULT now(),
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX task_origins_owner ON task_origins (project_id, owner_key);
CREATE TRIGGER task_origins_mirror_version BEFORE INSERT OR UPDATE ON task_origins FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

-- Written once when a task is created on someone's behalf; never changed.
CREATE TABLE task_authorizations (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  principal_id text NOT NULL,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  capability text NOT NULL,
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE TRIGGER task_authorizations_mirror_version BEFORE INSERT OR UPDATE ON task_authorizations FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

CREATE TABLE task_write_grants (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  writes jsonb NOT NULL,
  revision integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE TRIGGER task_write_grants_mirror_version BEFORE INSERT OR UPDATE ON task_write_grants FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

-- One row per run; `seq` is the insertion order that "the latest run" and cursors use (was SQLite's rowid).
CREATE TABLE task_runs (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  kind text NOT NULL,
  attempt integer NOT NULL,
  revision integer NOT NULL,
  candidate_id text,
  parent_run_id text,
  previous_run_id text,
  resume_from_run_id text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  status text NOT NULL,
  stop_reason text,
  context_snapshot text NOT NULL,
  config_snapshot text NOT NULL,
  role_instance_id text,
  role text,
  role_version text,
  harness text,
  harness_version text,
  cli_version text,
  assignment_id text,
  recovery_mode text,
  role_snapshot text,
  lease_scope text,
  lease_epoch integer,
  run_context text,
  admission text,
  protocol_recovery text,
  operation_id text,
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX task_runs_task ON task_runs (task_id, seq);
CREATE INDEX task_runs_running ON task_runs (started_at, id) WHERE status = 'running';
CREATE INDEX task_runs_role_instance ON task_runs (role_instance_id) WHERE role_instance_id IS NOT NULL;
CREATE INDEX task_runs_operation ON task_runs (operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX task_runs_lease_scope ON task_runs (lease_scope, status) WHERE lease_scope IS NOT NULL;
CREATE TRIGGER task_runs_mirror_version BEFORE INSERT OR UPDATE ON task_runs FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

CREATE TABLE role_run_leases (
  scope text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  epoch integer NOT NULL,
  run_id text NOT NULL,
  claim_token text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, epoch)
);

CREATE TABLE role_run_tokens (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  run_id text NOT NULL,
  lease_epoch integer NOT NULL,
  role text,
  capabilities jsonb NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text
);
CREATE INDEX role_run_tokens_run ON role_run_tokens (run_id);
CREATE INDEX role_run_tokens_task ON role_run_tokens (task_id);

CREATE TABLE role_run_events (
  run_id text NOT NULL,
  seq integer NOT NULL,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  lease_epoch integer NOT NULL,
  type text NOT NULL,
  category text NOT NULL,
  operation_id text,
  source_version text NOT NULL,
  digest text NOT NULL,
  history_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);
CREATE UNIQUE INDEX role_run_events_operation ON role_run_events (run_id, type, operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX role_run_events_task ON role_run_events (task_id, type, category);

-- The timeline. Appends to one task are serialized by a per-task transaction lock, so ids of one task become visible
-- in id order and readers can follow `id > cursor`. `data` stays text: evidence digests are computed over its bytes.
CREATE TABLE task_history (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  run_id text,
  type text NOT NULL,
  actor text NOT NULL DEFAULT 'legacy_unknown',
  source_ref text,
  caused_by jsonb NOT NULL DEFAULT '[]',
  data text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_history_task ON task_history (task_id, id);
CREATE INDEX task_history_task_type ON task_history (task_id, type, id);
CREATE INDEX task_history_run_type ON task_history (run_id, type, id) WHERE run_id IS NOT NULL;

-- A scalar of a timeline body for SQL filters, whether the body is inline JSON or the header of a body stored as a blob
-- (src/storage/history-bodies.ts keeps the filterable fields in that header). NULL for a body that is not JSON.
CREATE FUNCTION task_history_field(data text, key text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN NOT pg_input_is_valid(data, 'jsonb') THEN NULL
    WHEN starts_with(data, '{"$historyBody":') THEN data::jsonb -> 'fields' ->> key
    WHEN key = 'observation_error' THEN CASE WHEN coalesce(data::jsonb #> '{observation,data,error}', data::jsonb #> '{observation,error}', 'null'::jsonb)
      IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb) THEN 'false' ELSE 'true' END
    ELSE data::jsonb ->> key
  END
$$;
-- A timeline body as JSON for nested reads (`task_history_json(data) #>> '{verdict,outcome}'`); NULL for one that is not
-- JSON, so a filter never fails on a row of another type whose body is plain text.
CREATE FUNCTION task_history_json(data text) RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN pg_input_is_valid(data, 'jsonb') THEN data::jsonb END
$$;

-- Logs are read per task, per run or per project, newest first. `seq` orders them and has no index of its own: a global
-- one would let the planner walk every project's logs backwards for one quiet project's newest entries.
CREATE TABLE task_logs (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  run_id text,
  role text,
  content text NOT NULL,
  content_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_logs_task ON task_logs (task_id, seq);
CREATE INDEX task_logs_run ON task_logs (task_id, run_id, seq);
CREATE INDEX task_logs_repository ON task_logs (repository_id, seq);

-- Tool calls and GitHub writes are recorded before they run and finished after, so a retried run replays them.
-- `request` stays text: request_sha256 is computed over its bytes.
CREATE TABLE task_tools (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  state text NOT NULL,
  request text NOT NULL,
  request_ref text,
  request_sha256 text,
  result text,
  result_ref text
);
CREATE INDEX task_tools_task ON task_tools (task_id);

CREATE TABLE github_effects (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  kind text NOT NULL,
  request text NOT NULL,
  state text NOT NULL,
  response text,
  marker text NOT NULL
);
CREATE INDEX github_effects_task_kind ON github_effects (task_id, kind);

CREATE TABLE task_children (
  child_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  parent_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_children_parent ON task_children (parent_id);

-- Written under the parent's timeline lock, so the parent's `id > after_event_id` cursor never skips an event.
CREATE TABLE task_child_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  parent_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  child_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  status text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_child_events_parent ON task_child_events (parent_id, id);

CREATE TABLE task_child_waits (
  parent_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  after_event_id bigint NOT NULL
);

CREATE TABLE task_relations (
  source_task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  candidate_id text NOT NULL,
  residual_key text NOT NULL,
  target_task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  relationship text NOT NULL,
  reason text NOT NULL,
  evidence text NOT NULL,
  issue_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_task_id, candidate_id, residual_key)
);
CREATE INDEX task_relations_target ON task_relations (target_task_id);

CREATE TABLE task_followups (
  parent_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  candidate_id text NOT NULL,
  issue_key text NOT NULL,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  PRIMARY KEY (parent_id, candidate_id, issue_key)
);
CREATE INDEX task_followups_task ON task_followups (task_id);

CREATE TABLE task_followup_plans (
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  candidate_id text NOT NULL,
  revision integer NOT NULL,
  plan text NOT NULL,
  manager_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, candidate_id)
);

CREATE TABLE task_permission_waits (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  write text NOT NULL,
  missing text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resumed_at timestamptz
);

CREATE TABLE task_merge_requests (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  expected_sha text NOT NULL,
  method text NOT NULL,
  actor text NOT NULL,
  revision integer NOT NULL,
  state text NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT 'epoch',
  error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_merge_requests_due ON task_merge_requests (next_run_at) WHERE state IN ('waiting', 'queued', 'cancelling');

CREATE TABLE task_execution_configs (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  revision integer NOT NULL,
  snapshot text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE task_development_basis (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  kind text NOT NULL,
  detail text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- Which task used which workspace on a project computer; kept after the task ends for the cleanup sweep.
CREATE TABLE task_workspaces (
  repository_id text NOT NULL,
  workspace_id text NOT NULL,
  task_id text NOT NULL,
  task_kind text,
  object_number bigint,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text,
  freed_bytes bigint,
  PRIMARY KEY (repository_id, workspace_id, task_id)
);
CREATE INDEX task_workspaces_released ON task_workspaces (repository_id, released_at);
