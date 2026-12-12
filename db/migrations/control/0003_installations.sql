-- What GitHub says each account may see: App installations with their repositories and the signed events about them,
-- the repositories each account lists, the console's hidden flag, the per-account sync queue, the browser's setup
-- round trip and the owners trusted to start their own repositories.

-- No foreign keys to accounts: installation facts outlive the credentials that observed them.
CREATE TABLE github_installations (
  ref text PRIMARY KEY,                   -- '<host>/<app_id>/<installation_id>'
  github_host text NOT NULL,
  app_id text NOT NULL,
  installation_id text NOT NULL,
  account_id text NOT NULL,
  target_id text,
  target_type text,
  target_login text,
  repository_selection text CHECK (repository_selection IN ('all', 'selected')),
  permissions jsonb NOT NULL DEFAULT '{}',
  events jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'pending_sync' CHECK (status IN ('active', 'pending_sync', 'suspended', 'deleted')),
  completeness text NOT NULL DEFAULT 'pending' CHECK (completeness IN ('pending', 'stale', 'error', 'complete')),
  revision bigint NOT NULL DEFAULT 0,
  scope_version bigint NOT NULL DEFAULT 0,
  permissions_version bigint NOT NULL DEFAULT 0,
  scope_pending boolean NOT NULL DEFAULT true,
  history_missing boolean NOT NULL DEFAULT true,
  last_success_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL,
  UNIQUE (github_host, app_id, installation_id)
);
CREATE INDEX github_installations_account ON github_installations (account_id);

CREATE TABLE installation_repositories (
  installation_ref text NOT NULL REFERENCES github_installations (ref),
  repository_id text NOT NULL,
  full_name text NOT NULL,
  owner_id text NOT NULL,
  owner_login text NOT NULL,
  private boolean NOT NULL,
  present boolean NOT NULL,
  last_success_at timestamptz,
  PRIMARY KEY (installation_ref, repository_id)
);
CREATE INDEX installation_repositories_repository ON installation_repositories (repository_id) WHERE present;

CREATE TABLE installation_events (
  id text PRIMARY KEY,
  installation_ref text NOT NULL,
  account_id text NOT NULL,
  endpoint_id text NOT NULL,
  delivery_id text NOT NULL,
  event text NOT NULL,
  action text NOT NULL,
  signature_verified boolean NOT NULL,
  received_at timestamptz NOT NULL,
  payload_hash text NOT NULL,
  payload text NOT NULL,                  -- sealed, scope 'installation-event:<id>'
  sender jsonb,
  requester jsonb,
  evidence_type text NOT NULL,
  result text NOT NULL,
  revision bigint NOT NULL,
  UNIQUE (installation_ref, delivery_id)
);
CREATE INDEX installation_events_delivery ON installation_events (delivery_id);
CREATE INDEX installation_events_ref ON installation_events (installation_ref, received_at);

-- The repositories each account sees on GitHub; a bot account's only source. Seeing one registers nothing.
CREATE TABLE installed_repositories (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  installation_id text,
  full_name text NOT NULL,
  owner_id text NOT NULL,
  owner_login text NOT NULL DEFAULT '',
  private boolean NOT NULL DEFAULT false,
  installed boolean NOT NULL DEFAULT true,
  permissions jsonb,
  events jsonb,
  permissions_at timestamptz,
  synced_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, repository_id)
);
CREATE INDEX installed_repositories_repository ON installed_repositories (repository_id) WHERE installed;
CREATE INDEX installed_repositories_owner ON installed_repositories (owner_id);

-- A repository an administrator hid from the console's list, whichever accounts see it.
CREATE TABLE repository_visibility (
  repository_id text PRIMARY KEY,
  hidden_by text NOT NULL,
  hidden_at timestamptz NOT NULL DEFAULT now()
);

-- One row per account: the sync queue with its lease, and the outcome of the last sync.
CREATE TABLE account_syncs (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  generation bigint NOT NULL DEFAULT 0,
  completed_generation bigint NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'retry', 'idle')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT '-infinity',
  lease_token text,
  lease_until timestamptz,
  last_error text,
  synced_at timestamptz,
  sync_error text,
  repositories integer
);
CREATE INDEX account_syncs_due ON account_syncs (next_attempt) WHERE state IN ('pending', 'retry');

CREATE TABLE installation_setup_states (
  state_hash text PRIMARY KEY,
  account_id text NOT NULL,
  identity_session text,                  -- the sealed session reference that bound it, which resume verifies on GitHub
  identity_session_hash text,             -- digest of that session: sealing the same session twice differs, this does not
  installation_id text,
  expected_target_id text,
  setup_action text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE trusted_organizations (
  owner_id text PRIMARY KEY,
  owner_login text NOT NULL,
  trusted_by text NOT NULL,
  trusted_at timestamptz NOT NULL,
  model_id text,                          -- a shared model; no foreign key until models move
  capability_ceiling text NOT NULL CHECK (capability_ceiling IN ('read', 'comment', 'issue', 'develop', 'merge')),
  updated_at timestamptz NOT NULL
);
