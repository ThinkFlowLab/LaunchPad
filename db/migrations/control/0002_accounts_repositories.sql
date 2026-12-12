-- Accounts that act on GitHub (a GitHub App, or a bot user's token), their webhook entries and whom each acts as on
-- GitHub; and the registered projects. Tenants, and the tenant of each project, follow with the identity tables.
CREATE TABLE accounts (
  id text PRIMARY KEY,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('github_app', 'bot_account')),
  app_id text CHECK (app_id ~ '^[1-9][0-9]*$'),
  credentials text NOT NULL,              -- sealed, scope 'account:<id>'
  -- Raised by every change of `credentials`: a sealed value differs at each sealing, the revision only when it changed.
  credentials_revision bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- An organization's own GitHub App: only projects of that GitHub owner may use it. NULL: shared by the platform.
  scope_owner_id text,
  created_by text,                        -- the user who added it; NULL for accounts from before
  CHECK (type <> 'github_app' OR app_id IS NOT NULL)
);
CREATE INDEX accounts_app ON accounts (app_id) WHERE app_id IS NOT NULL;
CREATE INDEX accounts_scope_owner ON accounts (scope_owner_id) WHERE scope_owner_id IS NOT NULL;

CREATE TABLE endpoints (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  secret text NOT NULL,                   -- sealed, scope 'endpoint:<id>'
  -- The account's first entry is the one the App's webhook points at.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX endpoints_account ON endpoints (account_id, created_at);

CREATE TABLE github_actors (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  actor_id text NOT NULL,                 -- '' until the numeric id is known
  login text NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE repositories (
  id text PRIMARY KEY,                    -- GitHub's numeric repository id
  full_name text NOT NULL,
  owner_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id)
);
CREATE UNIQUE INDEX repositories_full_name ON repositories (lower(full_name));
CREATE INDEX repositories_account ON repositories (account_id);
