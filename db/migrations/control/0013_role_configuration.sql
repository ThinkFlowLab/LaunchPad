CREATE TABLE policies (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  model_id text,
  review_enabled integer NOT NULL DEFAULT 0,
  development_enabled integer NOT NULL DEFAULT 0,
  enabled integer NOT NULL DEFAULT 1,
  test_command text NOT NULL DEFAULT '',
  base_branch text NOT NULL DEFAULT '',
  max_revisions integer NOT NULL DEFAULT 3,
  review_label text NOT NULL DEFAULT '',
  automation text NOT NULL DEFAULT '{}',
  auto_merge_policy text NOT NULL DEFAULT 'disallow',
  direct_branch_writes integer NOT NULL DEFAULT 0,
  review_issues integer NOT NULL DEFAULT 1,
  review_pull_requests integer NOT NULL DEFAULT 1,
  review_pr_updates integer NOT NULL DEFAULT 1,
  review_issue_updates integer NOT NULL DEFAULT 1,
  review_pr_discussion integer NOT NULL DEFAULT 1,
  review_language text NOT NULL DEFAULT 'auto',
  review_instructions text NOT NULL DEFAULT '',
  rule_overrides text NOT NULL DEFAULT '{}',
  task_concurrency integer,
  task_models text NOT NULL DEFAULT '{}',
  role_concurrency text NOT NULL DEFAULT '{}',
  command_timeout_seconds integer,
  actions_failures_enabled integer NOT NULL DEFAULT 0,
  work_settings text NOT NULL DEFAULT '{}',
  event_filters text NOT NULL DEFAULT '{}',
  delivery_gates text NOT NULL DEFAULT '{}',
  capability_ceiling text
);
CREATE INDEX policies_model ON policies(model_id) WHERE model_id IS NOT NULL;

CREATE TABLE role_config_heads (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  follows_default boolean NOT NULL,
  config text NOT NULL
);
CREATE TABLE role_config_revisions (
  repository_id text NOT NULL,
  revision integer NOT NULL,
  config text NOT NULL,
  hash text NOT NULL,
  actor text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(repository_id, revision)
);
CREATE TABLE role_snapshots (
  id text PRIMARY KEY,
  repository_id text NOT NULL,
  role text NOT NULL,
  config_revision integer NOT NULL,
  role_revision integer NOT NULL,
  snapshot text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX role_snapshots_repository ON role_snapshots(repository_id);

CREATE TABLE skills (
  id text PRIMARY KEY,
  scope_kind text NOT NULL,
  repository_id text,
  slug text NOT NULL,
  origin text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  latest_version integer NOT NULL DEFAULT 0,
  source_path text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by text,
  updated_by text,
  CHECK (
    (scope_kind = 'builtin' AND repository_id IS NULL AND origin = 'builtin')
    OR (scope_kind = 'project' AND repository_id IS NOT NULL AND origin IN ('repository','console'))
  )
);
CREATE UNIQUE INDEX skills_builtin_slug ON skills(slug) WHERE scope_kind = 'builtin';
CREATE UNIQUE INDEX skills_project_origin_slug ON skills(repository_id, origin, slug) WHERE scope_kind = 'project';
CREATE INDEX skills_repository ON skills(repository_id) WHERE repository_id IS NOT NULL;
CREATE TABLE skill_versions (
  skill_id text NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version integer NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  content_hash text NOT NULL,
  files text NOT NULL,
  file_count integer NOT NULL,
  total_bytes integer NOT NULL,
  source_meta text NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  created_by text,
  PRIMARY KEY(skill_id, version)
);
CREATE INDEX skill_versions_skill_hash ON skill_versions(skill_id, content_hash);
CREATE TABLE skill_bundle_revisions (
  repository_id text NOT NULL,
  id text NOT NULL,
  revision integer NOT NULL,
  source text NOT NULL,
  files text NOT NULL,
  content_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(repository_id, id, revision)
);
CREATE INDEX skill_bundle_revision_hash ON skill_bundle_revisions(repository_id, id, content_hash, revision DESC);

CREATE TABLE manager_revisions (
  repository_id text NOT NULL,
  revision integer NOT NULL,
  content text NOT NULL,
  work_settings text NOT NULL DEFAULT '{}',
  event_filters text NOT NULL,
  source text NOT NULL,
  actor text,
  import_operation text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(repository_id, revision)
);
CREATE UNIQUE INDEX manager_import_operation ON manager_revisions(repository_id,import_operation)
  WHERE import_operation IS NOT NULL;
CREATE TABLE manager_dispatch_prompts (
  repository_id text NOT NULL,
  revision integer NOT NULL,
  content text NOT NULL,
  PRIMARY KEY(repository_id, revision)
);
CREATE TABLE manager_rules (
  repository_id text NOT NULL,
  revision integer NOT NULL,
  rules text NOT NULL,
  PRIMARY KEY(repository_id, revision)
);
CREATE TABLE manager_migrations (
  repository_id text PRIMARY KEY,
  migrated_at timestamptz NOT NULL,
  archive text NOT NULL,
  report text NOT NULL
);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['policies','role_config_heads','role_config_revisions','role_snapshots',
    'skills','skill_versions','skill_bundle_revisions','manager_revisions','manager_dispatch_prompts','manager_rules','manager_migrations']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN mirror_version bigint NOT NULL DEFAULT 0', relation);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mirror_version_bump()',
      relation || '_mirror_version', relation);
  END LOOP;
END $$;

-- Receipts for policy effects whose source or destination still belongs to SQLite.
CREATE TABLE policy_model_grants (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  PRIMARY KEY(repository_id, model_id)
);
CREATE TABLE policy_environment_operations (
  operation_id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  enabled boolean NOT NULL
);

CREATE FUNCTION notify_project_configuration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('project_configuration', CASE WHEN TG_OP = 'DELETE' THEN OLD.repository_id ELSE NEW.repository_id END);
  RETURN NULL;
END $$;
CREATE TRIGGER policies_configuration_notify AFTER INSERT OR UPDATE OR DELETE ON policies
  FOR EACH ROW EXECUTE FUNCTION notify_project_configuration();
CREATE TRIGGER role_heads_configuration_notify AFTER INSERT OR UPDATE OR DELETE ON role_config_heads
  FOR EACH ROW EXECUTE FUNCTION notify_project_configuration();
