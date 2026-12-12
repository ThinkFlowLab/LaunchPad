CREATE TABLE actions_failure_scans (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  enabled_at text NOT NULL,
  cursor bigint NOT NULL DEFAULT 0,
  windows text NOT NULL DEFAULT '[]',
  page_data text,
  next_scan bigint NOT NULL DEFAULT 0,
  error text,
  configured_at text,
  lease text,
  lease_until bigint NOT NULL DEFAULT 0,
  reconciled_at bigint NOT NULL DEFAULT 0
);
CREATE INDEX actions_scan_due ON actions_failure_scans (next_scan, repository_id);

CREATE TABLE actions_failure_runs (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  retry_state text NOT NULL DEFAULT 'none',
  before_attempt integer,
  expected_attempt integer,
  retry_at bigint,
  head_sha text,
  head_branch text,
  tracking integer NOT NULL DEFAULT 1,
  PRIMARY KEY (repository_id, run_id)
);
CREATE INDEX actions_tracking_runs ON actions_failure_runs (repository_id, run_id) WHERE tracking = 1;

CREATE TABLE actions_failure_attempts (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  attempt integer NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  classification text,
  data text,
  PRIMARY KEY (repository_id, run_id, attempt)
);
CREATE INDEX actions_pending_attempts ON actions_failure_attempts (repository_id, run_id, attempt) WHERE state = 'pending';

CREATE TABLE actions_failure_issues (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  number bigint NOT NULL,
  signature text NOT NULL,
  classification text NOT NULL,
  mirror_version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, number)
);
CREATE INDEX actions_failure_signature ON actions_failure_issues (repository_id, signature);
CREATE TRIGGER actions_failure_issues_mirror_version BEFORE INSERT OR UPDATE ON actions_failure_issues
  FOR EACH ROW EXECUTE FUNCTION mirror_version_bump();

CREATE TABLE actions_failure_reports (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  attempt integer NOT NULL,
  signature text NOT NULL,
  classification text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  issue_number bigint,
  body text NOT NULL,
  title text NOT NULL,
  cause text,
  workflow_id bigint
);
CREATE INDEX actions_report_cause ON actions_failure_reports (repository_id, signature, state);
CREATE INDEX actions_report_attempt ON actions_failure_reports (repository_id, run_id, attempt);
CREATE INDEX actions_report_workflow ON actions_failure_reports (repository_id, workflow_id, state);

CREATE TABLE release_preflights (
  token text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  fingerprint text NOT NULL,
  data text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX release_preflight_expiry ON release_preflights (expires_at);

CREATE TABLE project_releases (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  version text NOT NULL,
  target_sha text NOT NULL,
  actor_id text NOT NULL,
  stage text NOT NULL,
  active integer NOT NULL DEFAULT 1,
  revision bigint NOT NULL DEFAULT 1,
  data text NOT NULL,
  lease text,
  lease_until bigint NOT NULL DEFAULT 0,
  next_poll bigint NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  UNIQUE (repository_id, version)
);
CREATE UNIQUE INDEX release_repository_active ON project_releases (repository_id) WHERE active = 1;
CREATE INDEX release_poll_due ON project_releases (next_poll, id)
  WHERE active = 1 AND stage IN ('tagging','waiting_run','running','preparing_notes','creating_draft','publishing');

CREATE TABLE release_effects (
  id text PRIMARY KEY,
  release_id text NOT NULL REFERENCES project_releases(id) ON DELETE CASCADE,
  kind text NOT NULL,
  request_hash text NOT NULL,
  state text NOT NULL,
  response text,
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX release_effects_release ON release_effects (release_id);

CREATE TABLE release_attempts (
  release_id text NOT NULL REFERENCES project_releases(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  attempt integer NOT NULL,
  data text NOT NULL,
  PRIMARY KEY (release_id, run_id, attempt)
);

CREATE TABLE github_writes (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  scope text NOT NULL,
  key text NOT NULL,
  repository_id text NOT NULL,
  actor text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  request_digest text NOT NULL,
  state text NOT NULL,
  status integer,
  html_url text,
  response text,
  error text,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  marker text NOT NULL DEFAULT ''
);
CREATE INDEX github_writes_key ON github_writes (scope, key, seq);
CREATE INDEX github_writes_repository ON github_writes (repository_id, created_at);
CREATE INDEX github_writes_marker ON github_writes (marker, repository_id) WHERE marker <> '';

CREATE TABLE github_write_claims (
  scope text NOT NULL,
  key text NOT NULL,
  write_id text REFERENCES github_writes(id),
  frozen boolean NOT NULL DEFAULT false,
  PRIMARY KEY (scope, key),
  CHECK (frozen <> (write_id IS NOT NULL))
);

CREATE TABLE hosted_pr_media (
  token_hash text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  blob_hash text NOT NULL,
  format text NOT NULL,
  bytes bigint NOT NULL
);
CREATE INDEX hosted_pr_media_repository ON hosted_pr_media (repository_id);

CREATE TABLE github_rate_limits (
  bucket text NOT NULL,
  resource text NOT NULL,
  kind text NOT NULL,
  account_id text NOT NULL,
  installation_id text,
  owner text,
  quota bigint,
  remaining bigint,
  used bigint,
  reset_at bigint,
  limited_until bigint,
  observed_at text NOT NULL,
  PRIMARY KEY (bucket, resource)
);
