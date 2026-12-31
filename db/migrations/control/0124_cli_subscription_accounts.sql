-- Generic platform-level CLI subscription accounts (starting with Antigravity CLI).
-- Real OAuth credentials stay AES-256-GCM sealed on the control plane (`credentials_enc`, AAD `cli-subscription:<id>`)
-- and never enter project computer containers, logs, trajectories, or browser responses.

CREATE TABLE cli_subscription_accounts (
  id text PRIMARY KEY,
  cli text NOT NULL,
  label text NOT NULL,
  email text,
  auth_method text,
  project_id text,
  region text,
  user_tier text,
  status text NOT NULL DEFAULT 'active',
  status_detail text,
  credentials_enc text NOT NULL,
  token_expires_at timestamptz,
  usage_snapshot_json text,
  usage_checked_at timestamptz,
  models_snapshot_json text,
  models_checked_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX cli_subscription_accounts_cli_enabled
  ON cli_subscription_accounts (cli, enabled, created_at);

CREATE TRIGGER cli_subscription_accounts_credential_view_notify
  AFTER INSERT OR DELETE OR UPDATE OF credentials_enc ON cli_subscription_accounts
  FOR EACH ROW EXECUTE FUNCTION credential_view_notify('u');
