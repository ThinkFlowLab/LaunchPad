-- Managed structured public board per repository (draft, optimistic revision, publish history,
-- and one-stop AI refresh step bindings). Coexists cleanly with public_board_extensions.
CREATE TABLE public_board_managed (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  slug text NOT NULL DEFAULT 'custom-board',
  title text NOT NULL DEFAULT '项目公开看板',
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order integer NOT NULL DEFAULT 0,
  draft_json text NOT NULL,
  draft_revision integer NOT NULL DEFAULT 1,
  published_json text,
  published_revision integer,
  published_at bigint,
  published_by text,
  last_publish_status text CHECK (last_publish_status IS NULL OR last_publish_status IN ('succeeded', 'failed', 'rejected')),
  last_publish_error text,
  updated_by text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE public_board_managed_revisions (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('publish', 'snapshot', 'restore')),
  document_json text NOT NULL,
  summary text,
  created_by text NOT NULL,
  created_at_ms bigint NOT NULL,
  created_at text NOT NULL
);

CREATE INDEX idx_public_board_managed_rev_repo
  ON public_board_managed_revisions(repository_id, created_at_ms DESC, id DESC);

CREATE TABLE public_board_managed_step_bindings (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  step_id text NOT NULL,
  task_data_rule_id text,
  schedule_id text,
  event_trigger_id text,
  last_task_id text,
  last_status text NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'queued', 'running', 'succeeded', 'failed')),
  last_triggered_at bigint,
  last_completed_at bigint,
  last_success_at bigint,
  last_error text,
  updated_at text NOT NULL,
  PRIMARY KEY (repository_id, step_id)
);

CREATE INDEX idx_public_board_managed_steps_task
  ON public_board_managed_step_bindings(last_task_id)
  WHERE last_task_id IS NOT NULL;
