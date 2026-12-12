-- Console users and their sessions, the principals that hold authority (a user's, or a service's), their grants and
-- external identities, the tenants (GitHub accounts that own projects) and the one-time states of logins and bindings.

CREATE TABLE tenants (
  id text PRIMARY KEY,                    -- 'github.com:<owner_id>'
  github_host text NOT NULL,
  github_account_id text NOT NULL CHECK (github_account_id ~ '^[1-9][0-9]*$'),
  display_name text NOT NULL,
  UNIQUE (github_host, github_account_id)
);
-- NULL: the owner is not a numeric GitHub id, and the project stays quarantined.
ALTER TABLE repositories ADD COLUMN tenant_id text REFERENCES tenants (id);
CREATE INDEX repositories_tenant ON repositories (tenant_id);

CREATE TABLE users (
  id text PRIMARY KEY,
  username text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('super_admin', 'project_admin')),
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX users_username ON users (lower(username));

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf text NOT NULL,
  tenant_id text,
  identity_id text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expires ON sessions (expires_at);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_identity ON sessions (identity_id) WHERE identity_id IS NOT NULL;

CREATE TABLE principals (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('human', 'service')),
  user_id text UNIQUE REFERENCES users (id) ON DELETE SET NULL,
  -- Raised only when the principal loses authority; it fences background work and makes console requests recheck.
  authorization_revision bigint NOT NULL DEFAULT 1,
  active boolean NOT NULL DEFAULT true,
  project_id text, tenant_id text,
  maintenance text                        -- who maintains a service principal, e.g. 'channel:<employee>'
);

CREATE TABLE scoped_grants (
  id text PRIMARY KEY,
  principal_id text NOT NULL REFERENCES principals (id),
  tenant_id text, project_id text,
  scope text NOT NULL CHECK (scope IN ('platform', 'tenant', 'project')),
  role text NOT NULL,
  capabilities jsonb NOT NULL,
  source text NOT NULL, policy text NOT NULL,
  grantor_id text,
  evidence text NOT NULL,
  verified_at timestamptz,                -- NULL: a manual delegation from before verification times
  -- At or before now (the epoch, for one never verified): pending verification.
  expires_at timestamptz,
  revoked_at timestamptz,
  installation_ref text, installation_revision bigint
);
CREATE INDEX scoped_grants_principal ON scoped_grants (principal_id);
CREATE INDEX scoped_grants_installation ON scoped_grants (installation_ref) WHERE source = 'github_derived' AND revoked_at IS NULL;

CREATE TABLE external_identities (
  id text PRIMARY KEY,
  principal_id text NOT NULL REFERENCES principals (id),
  provider text NOT NULL, host text NOT NULL, connector text NOT NULL,
  external_tenant text NOT NULL, external_actor text NOT NULL,
  display_name text NOT NULL,
  credentials text,                       -- sealed, scope 'identity:<id>'
  status text NOT NULL,
  verification_issues jsonb,              -- [{installation, code}] of the latest uncertain check, never a credential
  verified_at timestamptz NOT NULL,
  expires_at timestamptz, refresh_expires_at timestamptz,
  UNIQUE (provider, host, connector, external_tenant, external_actor)
);
CREATE INDEX external_identities_principal ON external_identities (principal_id, provider);

-- Manual project administration: single repositories (installed, perhaps not started yet) and whole organizations.
CREATE TABLE project_admin_assignments (
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  repository_id text NOT NULL,
  PRIMARY KEY (user_id, repository_id)
);
CREATE TABLE project_admin_organizations (
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  owner_id text NOT NULL,
  PRIMARY KEY (user_id, owner_id)
);

CREATE TABLE github_oauth_states (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  session_hash text, principal_id text,
  verifier text NOT NULL,                 -- sealed, scope 'oauth:<state digest>'
  mode text NOT NULL,
  setup_state text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX github_oauth_states_expires ON github_oauth_states (expires_at);

CREATE TABLE bind_challenges (
  challenge_hash text PRIMARY KEY,
  principal_id text NOT NULL, session_hash text NOT NULL, tenant_id text NOT NULL,
  provider text NOT NULL, host text NOT NULL, connector text NOT NULL,
  external_tenant text NOT NULL, external_actor text NOT NULL,
  verified_origin boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  identity_id text,
  proof_id text UNIQUE
);
