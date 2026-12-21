-- Personal GitHub working-App delegations, channel-agnostic source personal permission table,
-- GitHub team member cache (for CODEOWNERS @org/team expansion), and personal delegate definitions/runs.

ALTER TABLE github_oauth_states ADD COLUMN IF NOT EXISTS account_id text;
ALTER TABLE github_oauth_states ADD COLUMN IF NOT EXISTS return_to text;

CREATE TABLE IF NOT EXISTS personal_github_delegations (
  id text PRIMARY KEY,
  principal_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  auth_kind text NOT NULL CHECK (auth_kind IN ('login_app_reuse', 'working_app_oauth')),
  identity_id text REFERENCES external_identities(id) ON DELETE SET NULL,
  github_user_id text NOT NULL,
  github_login text NOT NULL,
  app_id text NOT NULL,
  credentials text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (principal_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_personal_github_delegations_principal
  ON personal_github_delegations(principal_id, status);

CREATE INDEX IF NOT EXISTS idx_personal_github_delegations_account_user
  ON personal_github_delegations(account_id, github_user_id)
  WHERE status = 'active';

-- Channel-agnostic source personal permission table: every channel (Feishu, Web, autonomous personal delegates)
-- checks this single table before exercising any personal GitHub write capability.
CREATE TABLE IF NOT EXISTS personal_github_permissions (
  id text PRIMARY KEY,
  principal_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  repository_id text REFERENCES repositories(id) ON DELETE CASCADE,
  capability text NOT NULL CHECK (capability IN (
    'pr.review.comment',
    'pr.review.approve',
    'pr.review.request_changes',
    'pr.label.write',
    'pr.merge'
  )),
  grant_mode text NOT NULL DEFAULT 'disabled' CHECK (grant_mode IN ('disabled', 'interactive', 'autonomous')),
  constraints jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Platform safety floor: pr.merge can never be enabled for unattended autonomous delegates.
  CONSTRAINT personal_github_permissions_no_auto_merge CHECK (NOT (capability = 'pr.merge' AND grant_mode = 'autonomous'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_github_permissions_unique
  ON personal_github_permissions(principal_id, account_id, COALESCE(repository_id, ''), capability);

CREATE INDEX IF NOT EXISTS idx_personal_github_permissions_lookup
  ON personal_github_permissions(principal_id, account_id, capability);

-- Lightweight GitHub team membership cache for resolving CODEOWNERS @org/team entries to numeric GitHub user IDs.
CREATE TABLE IF NOT EXISTS github_team_members (
  installation_ref text NOT NULL,
  org_id text NOT NULL,
  team_slug text NOT NULL,
  github_user_id text NOT NULL,
  github_login text NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_ref, org_id, team_slug, github_user_id)
);

CREATE INDEX IF NOT EXISTS idx_github_team_members_org_team
  ON github_team_members(org_id, team_slug);

CREATE TABLE IF NOT EXISTS personal_delegates (
  id text PRIMARY KEY,
  owner_principal_id text NOT NULL,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  mode text NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow', 'active')),
  repository_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  skill_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  instruction text NOT NULL DEFAULT '',
  model_override jsonb,
  trigger_events jsonb NOT NULL DEFAULT '[]'::jsonb,
  trigger_conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  allowed_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  human_only_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  max_changed_lines integer,
  notify_mode text NOT NULL DEFAULT 'escalations_only' CHECK (notify_mode IN ('always', 'escalations_only', 'silent')),
  max_runs_per_day integer NOT NULL DEFAULT 50 CHECK (max_runs_per_day >= 1 AND max_runs_per_day <= 500),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_personal_delegates_owner
  ON personal_delegates(owner_principal_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS personal_delegate_runs (
  id text PRIMARY KEY,
  delegate_id text NOT NULL REFERENCES personal_delegates(id) ON DELETE CASCADE,
  owner_principal_id text NOT NULL,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number integer NOT NULL,
  head_sha text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  trigger_event text NOT NULL,
  delivery_id text,
  mode text NOT NULL CHECK (mode IN ('shadow', 'active')),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'escalated', 'skipped', 'failed')),
  decision jsonb,
  executed_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  escalation_reason text,
  github_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  skill_versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (delegate_id, repository_id, pr_number, head_sha, attempt)
);

CREATE INDEX IF NOT EXISTS idx_personal_delegate_runs_delegate
  ON personal_delegate_runs(delegate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_personal_delegate_runs_owner_day
  ON personal_delegate_runs(owner_principal_id, created_at DESC);
