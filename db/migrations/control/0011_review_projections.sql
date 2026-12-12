CREATE TABLE review_objects (
  repository_id text NOT NULL REFERENCES repositories(id),
  kind text NOT NULL,
  object_number bigint NOT NULL,
  closed_at bigint,
  observed_at bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, kind, object_number)
);

CREATE TABLE review_summaries (
  repository_id text NOT NULL REFERENCES repositories(id),
  object_number bigint NOT NULL,
  comment_id text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (repository_id, object_number)
);

CREATE TABLE bot_branches (
  repository_id text NOT NULL,
  branch text NOT NULL,
  task_id text NOT NULL,
  PRIMARY KEY (repository_id, branch)
);

CREATE TABLE bot_pull_requests (
  repository_id text NOT NULL,
  number bigint NOT NULL,
  pr_id text NOT NULL,
  author_id text NOT NULL,
  head_repository_id text NOT NULL,
  branch text NOT NULL,
  sha text NOT NULL,
  source_task_id text NOT NULL,
  revisions integer NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, number)
);
CREATE INDEX bot_pull_requests_source_task ON bot_pull_requests (source_task_id);
CREATE INDEX bot_pull_requests_branch ON bot_pull_requests (repository_id, branch);

CREATE TABLE bot_pr_revision_heads (
  repository_id text NOT NULL,
  number bigint NOT NULL,
  sha text NOT NULL,
  PRIMARY KEY (repository_id, number, sha),
  FOREIGN KEY (repository_id, number) REFERENCES bot_pull_requests (repository_id, number) ON DELETE CASCADE
);

CREATE TABLE bot_pr_states (
  repository_id text NOT NULL,
  number bigint NOT NULL,
  state text NOT NULL DEFAULT 'open',
  draft integer NOT NULL DEFAULT 0,
  base_ref text,
  base_sha text,
  head_sha text,
  mergeable integer,
  mergeable_state text,
  title text,
  html_url text,
  updated_at text NOT NULL,
  head_updated_at text,
  observed_at bigint NOT NULL DEFAULT 0,
  remote_updated_at bigint,
  observation_version bigint NOT NULL DEFAULT 0,
  last_patrol_at text,
  last_patrol_event_at text,
  patrol_env_fingerprint text,
  patrol_env_summary text,
  patrol_head_sha text,
  patrol_base_sha text,
  patrol_status text,
  conflict_suppressed_head_sha text,
  conflict_suppressed_env text,
  conflict_suppressed_at text,
  conflict_suppressed_reason text,
  reconcile_at bigint,
  reconcile_due_at bigint,
  reconcile_interval_ms bigint,
  reconcile_fingerprint text,
  reconcile_env text,
  reconcile_token text,
  reconcile_lease_until bigint,
  merged integer NOT NULL DEFAULT 0,
  closed_at text,
  branch_delete_due_at bigint,
  branch_cleanup_status text,
  branch_cleanup_reason text,
  branch_cleanup_at text,
  branch_cleanup_attempts integer NOT NULL DEFAULT 0,
  branch_cleanup_token text,
  branch_cleanup_lease_until bigint,
  PRIMARY KEY (repository_id, number)
);
CREATE INDEX bot_pr_states_open ON bot_pr_states (repository_id, number) WHERE state = 'open' AND draft = 0;
CREATE INDEX bot_pr_states_reconcile ON bot_pr_states (reconcile_due_at, repository_id, number) WHERE state = 'open' AND draft = 0;
CREATE INDEX bot_pr_states_branch_cleanup_due ON bot_pr_states (branch_delete_due_at, repository_id, number)
  WHERE branch_cleanup_status = 'pending' AND branch_delete_due_at IS NOT NULL;
CREATE INDEX bot_pr_states_branch_cleanup_legacy_closed ON bot_pr_states (repository_id, number)
  WHERE lower(state) = 'closed' AND branch_cleanup_status IS NULL;

CREATE TABLE bot_pr_requests (
  repository_id text NOT NULL,
  number bigint NOT NULL,
  source_type text NOT NULL,
  source_id text NOT NULL,
  author text NOT NULL,
  author_id text NOT NULL,
  author_type text NOT NULL,
  url text NOT NULL,
  state text NOT NULL,
  task_id text,
  created_at text NOT NULL,
  PRIMARY KEY (repository_id, number, source_type, source_id)
);
CREATE INDEX bot_pr_requests_state ON bot_pr_requests (repository_id, number, state);

CREATE TABLE issue_development_progress (
  task_id text PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  repository_id text NOT NULL,
  number bigint NOT NULL,
  language text NOT NULL,
  label text,
  label_on integer NOT NULL DEFAULT 0,
  needs_human_label text,
  needs_human_on integer NOT NULL DEFAULT 0,
  comment_id text,
  posting integer NOT NULL DEFAULT 0,
  milestones text NOT NULL DEFAULT '{}',
  body_sha text,
  settled_status text,
  pending integer NOT NULL DEFAULT 1,
  final integer NOT NULL DEFAULT 0,
  failures integer NOT NULL DEFAULT 0,
  next_at bigint NOT NULL DEFAULT 0,
  error text,
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX issue_development_progress_open ON issue_development_progress (next_at, task_id) WHERE final = 0;
CREATE INDEX issue_development_progress_issue ON issue_development_progress (repository_id, number, created_at, seq);

CREATE TABLE issue_progress_claims (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  number bigint NOT NULL,
  token text NOT NULL,
  lease_until bigint NOT NULL,
  PRIMARY KEY (repository_id, number)
);

-- SQLite readers that still join these projections follow their committed keys.
DO $$
DECLARE
  projection text;
BEGIN
  FOREACH projection IN ARRAY ARRAY[
    'review_objects', 'bot_pull_requests',
    'bot_pr_states', 'issue_development_progress'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN mirror_version bigint NOT NULL DEFAULT 0', projection);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mirror_version_bump()',
      projection || '_mirror_version', projection);
  END LOOP;
END;
$$;
