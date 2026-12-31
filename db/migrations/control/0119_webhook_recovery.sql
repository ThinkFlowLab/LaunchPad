-- Persists per-(account_id, guid) automatic webhook recovery redelivery attempts and per-account scan continuation
-- state (#566) so control-plane restarts and periodic sweeps enforce retry caps/cooldowns and continue busy-App scans
-- across sweeps without silently missing older in-window failures.

CREATE TABLE IF NOT EXISTS webhook_recovery_attempts (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  guid text NOT NULL,
  last_delivery_id bigint,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_attempt_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, guid)
);

CREATE INDEX IF NOT EXISTS webhook_recovery_attempts_last_attempt
  ON webhook_recovery_attempts (last_attempt_at, account_id, guid);

CREATE TABLE IF NOT EXISTS webhook_recovery_state (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  resume_cursor text,
  resume_cutoff_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
