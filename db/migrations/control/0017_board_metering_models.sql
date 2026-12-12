-- Models, metering and the public board (design/postgresql W8). Models and their prices, project grants and catalog
-- choices are configuration read on every model request; the SQLite copies (src/models/repo.ts) serve the domains still on
-- SQLite that join them. API keys stay sealed text exactly as before: PostgreSQL never holds a key in the clear.

CREATE TABLE models (
  id text PRIMARY KEY,
  repository_id text REFERENCES repositories(id),
  provider_name text,
  api_url text NOT NULL,
  model_name text NOT NULL,
  api_key text,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL,
  -- A shared model serves every project unless a super administrator restricted it to model_projects (#850).
  restricted boolean NOT NULL DEFAULT false
);
CREATE INDEX models_scope_provider ON models(repository_id, provider_name);

CREATE TABLE model_projects (
  model_id text NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  PRIMARY KEY (model_id, repository_id)
);
CREATE INDEX model_projects_repository ON model_projects(repository_id);

CREATE TABLE model_pricing (
  model_id text PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
  currency text NOT NULL,
  input_per_million double precision NOT NULL,
  output_per_million double precision NOT NULL,
  cache_per_million double precision NOT NULL
);

CREATE TABLE model_catalog_overrides (
  model_id text PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'auto',
  catalog_ref text,
  capabilities text NOT NULL DEFAULT '{}',
  pricing text,
  interface_type text,
  auth_header text
);

-- One row: the models.dev catalog as last fetched, read by every model resolution through its SQLite copy.
CREATE TABLE model_catalog_snapshot (
  id integer PRIMARY KEY CHECK (id = 1),
  revision integer NOT NULL DEFAULT 0,
  fetched_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  rejected integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  data text
);
INSERT INTO model_catalog_snapshot(id) VALUES (1);

-- One row per provider request. A project run bills its repository; a service role run bills the role (repository_id
-- NULL). The keyed SQLite copy follows each written row (mirror_version).
CREATE TABLE model_requests (
  id text PRIMARY KEY,
  task_id text REFERENCES tasks(id) ON DELETE SET NULL,
  repository_id text REFERENCES repositories(id),
  service_role_id text,
  request_id text NOT NULL,
  model_id text NOT NULL,
  model_name text NOT NULL,
  requested_at timestamptz NOT NULL,
  finished_at timestamptz,
  http_status integer,
  state text NOT NULL DEFAULT 'pending',
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  currency text,
  input_per_million double precision,
  output_per_million double precision,
  cache_per_million double precision,
  cost double precision,
  run_id text,
  request_snapshot text,
  response_snapshot text,
  request_ref text,
  response_ref text,
  conversation_id text,
  role_id text,
  source_message text,
  external_key text,
  accounting_source text NOT NULL DEFAULT 'native',
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX model_request_task ON model_requests(task_id);
CREATE INDEX model_request_date ON model_requests(requested_at, repository_id);
CREATE INDEX model_request_repo_date ON model_requests(repository_id, requested_at);
CREATE INDEX model_request_repo_model ON model_requests(repository_id, model_id, requested_at);
CREATE INDEX model_request_service_role ON model_requests(service_role_id, requested_at) WHERE service_role_id IS NOT NULL;
CREATE INDEX model_conversation_scope ON model_requests(conversation_id, role_id, requested_at);
CREATE INDEX model_request_run ON model_requests(run_id) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX external_model_request ON model_requests(external_key) WHERE external_key IS NOT NULL;
CREATE TRIGGER model_requests_mirror_version BEFORE INSERT OR UPDATE ON model_requests
  FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

-- The retired console Kanban's saved fields, options, values and views (#1222): no endpoint reads them any longer; they
-- are kept, and go with their user or project.
CREATE TABLE board_fields (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL
);
CREATE INDEX board_user_fields ON board_fields(user_id);
CREATE TABLE board_options (
  id text PRIMARY KEY,
  field_id text NOT NULL REFERENCES board_fields(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL,
  UNIQUE (field_id, name),
  UNIQUE (field_id, id)
);
CREATE TABLE board_values (
  user_id text NOT NULL,
  repository_id text NOT NULL,
  object_type text NOT NULL,
  object_number bigint NOT NULL,
  field_id text NOT NULL REFERENCES board_fields(id) ON DELETE CASCADE,
  option_id text NOT NULL,
  PRIMARY KEY (user_id, repository_id, object_type, object_number, field_id),
  FOREIGN KEY (field_id, option_id) REFERENCES board_options(field_id, id) ON DELETE CASCADE
);
CREATE INDEX board_values_repository ON board_values(repository_id);
CREATE TABLE board_views (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  group_by text NOT NULL DEFAULT 'bot_stage',
  filters text NOT NULL DEFAULT '[]',
  hidden_columns text NOT NULL DEFAULT '[]'
);
CREATE INDEX board_user_views ON board_views(user_id);

-- Public board publication. Times the collector compares with Date.now() stay milliseconds (bigint). The SQLite copies
-- (src/public-board/repo.ts) serve the collector's and the console's synchronous reads: the settings, consents and
-- extensions whole, the jobs and runs by the rows a writer names (mirror_version).
CREATE TABLE public_board_consents (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  PRIMARY KEY (account_id, repository_id)
);
-- One collection job per account and repository: a webhook bumps generation and merges its dirty scopes; the collector
-- claims a due job by its generation and records the collected one.
CREATE TABLE public_board_jobs (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  collected_generation bigint NOT NULL DEFAULT 0,
  active_path text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL DEFAULT 0,
  last_error text,
  last_collected_at bigint NOT NULL DEFAULT 0,
  dirty_scopes text NOT NULL DEFAULT '',
  redaction_fingerprint text,
  mirror_version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, repository_id)
);
CREATE TRIGGER public_board_jobs_mirror_version BEFORE INSERT OR UPDATE ON public_board_jobs
  FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();
CREATE TABLE public_board_settings (
  repository_id text PRIMARY KEY,
  enabled integer NOT NULL CHECK (enabled IN (0, 1)),
  enabled_explicit integer NOT NULL DEFAULT 1 CHECK (enabled_explicit IN (0, 1)),
  config_json text NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz,
  updated_by text
);
CREATE TABLE public_board_extensions (
  id text PRIMARY KEY,
  repository_id text NOT NULL,
  slug text NOT NULL,
  title text NOT NULL,
  sort_order integer NOT NULL DEFAULT 100,
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  command text NOT NULL DEFAULT '',
  output_dir text,
  routing_mode text NOT NULL DEFAULT 'static' CHECK (routing_mode IN ('static', 'spa')),
  revision integer NOT NULL DEFAULT 1,
  triggers_json text NOT NULL DEFAULT '{}',
  runtime_json text NOT NULL DEFAULT '{}',
  next_scheduled_at bigint,
  pending_trigger_json text,
  pending_trigger_at bigint,
  last_collected_at bigint,
  last_status text,
  last_error text,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (repository_id, slug)
);
CREATE INDEX idx_public_board_extensions_repo ON public_board_extensions(repository_id, sort_order, slug);
CREATE INDEX idx_public_board_extensions_schedule ON public_board_extensions(enabled, next_scheduled_at);
CREATE INDEX idx_public_board_extensions_pending ON public_board_extensions(enabled, pending_trigger_at);
CREATE TABLE public_board_extension_runs (
  id text PRIMARY KEY,
  extension_id text NOT NULL REFERENCES public_board_extensions(id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('publish', 'dry_run')),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('webhook', 'schedule', 'manual', 'assistant')),
  trigger_ref text,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'rejected')),
  started_at bigint,
  finished_at bigint,
  duration_ms bigint,
  output_bytes bigint NOT NULL DEFAULT 0,
  output_files integer NOT NULL DEFAULT 0,
  log_excerpt text,
  preview_json text,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL,
  mirror_version bigint NOT NULL DEFAULT 0
);
CREATE INDEX idx_public_board_ext_runs_ext ON public_board_extension_runs(extension_id, started_at DESC, id DESC);
CREATE INDEX idx_public_board_ext_runs_repo ON public_board_extension_runs(repository_id, status, started_at DESC);
CREATE TRIGGER public_board_extension_runs_mirror_version BEFORE INSERT OR UPDATE ON public_board_extension_runs
  FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

-- Policy model grants are written with the policy now that both live here (src/projects/repo/configuration.ts); the
-- wizard's model adoption commits with the setting, and the import applies adoptions an older release left pending.
DROP TABLE policy_model_grants;
DROP TABLE service_model_adoption_receipts;
