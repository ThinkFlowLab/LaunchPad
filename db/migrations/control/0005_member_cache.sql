-- What the GitHub App last saw of who may do what: each installation's organization owners, and each repository's
-- collaborators and assignees, with the ETags that let the next check answer 304. Caches of GitHub, refreshed by the
-- member sync; derived grants follow them. `dirty` counts the changes heard of since the last sync began: a sync
-- clears it only if it did not change meanwhile, so a change heard during a sync is checked again.

-- No foreign keys: a cache outlives neither its installation nor its repository by more than one sync.
CREATE TABLE github_installation_member_cache (
  installation_ref text PRIMARY KEY,
  target_id text NOT NULL,
  target_type text NOT NULL,
  repository_selection text NOT NULL,
  installation_revision bigint NOT NULL DEFAULT 0,
  owners_etag text,
  owners_uncertain text,
  synced_at timestamptz,
  checked_at timestamptz,
  dirty integer NOT NULL DEFAULT 1,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  next_retry_at timestamptz                -- NULL: no retry wait
);

CREATE TABLE github_installation_owners (
  installation_ref text NOT NULL,
  github_user_id text NOT NULL,
  login text NOT NULL,
  PRIMARY KEY (installation_ref, github_user_id)
);
CREATE INDEX github_installation_owners_user ON github_installation_owners (github_user_id);

CREATE TABLE github_repository_member_cache (
  installation_ref text NOT NULL,
  repository_id text NOT NULL,
  owner_id text NOT NULL,
  full_name text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('full', 'admin')),
  in_installation boolean NOT NULL DEFAULT true,
  private boolean NOT NULL DEFAULT true,
  sync_mode text NOT NULL DEFAULT 'collaborators' CHECK (sync_mode IN ('collaborators', 'assignees', 'degraded_metadata')),
  etag text,
  assignees_etag text,
  synced_at timestamptz,
  checked_at timestamptz,
  dirty integer NOT NULL DEFAULT 1,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  next_retry_at timestamptz,
  PRIMARY KEY (installation_ref, repository_id)
);
CREATE INDEX github_repository_member_cache_repo ON github_repository_member_cache (repository_id);

CREATE TABLE github_repository_collaborators (
  installation_ref text NOT NULL,
  repository_id text NOT NULL,
  github_user_id text NOT NULL,
  login text NOT NULL,
  role text NOT NULL,
  role_etag text,
  source text NOT NULL DEFAULT 'collaborators' CHECK (source IN ('collaborators', 'permission', 'none')),
  PRIMARY KEY (installation_ref, repository_id, github_user_id)
);
CREATE INDEX github_repository_collaborators_user ON github_repository_collaborators (github_user_id);
CREATE INDEX github_repository_collaborators_repo ON github_repository_collaborators (repository_id);

CREATE TABLE github_repository_assignees (
  installation_ref text NOT NULL,
  repository_id text NOT NULL,
  github_user_id text NOT NULL,
  login text NOT NULL,
  PRIMARY KEY (installation_ref, repository_id, github_user_id)
);
CREATE INDEX github_repository_assignees_user ON github_repository_assignees (github_user_id);
CREATE INDEX github_repository_assignees_repo ON github_repository_assignees (repository_id);
