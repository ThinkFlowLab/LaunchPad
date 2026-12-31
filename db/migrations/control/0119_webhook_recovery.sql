-- Persists per-(account_id, guid) automatic webhook recovery redelivery attempts (and verified URL-mismatch skips)
-- plus per-account scan continuation state (#566) so control-plane restarts and periodic sweeps enforce retry caps,
-- bounded detail inspections, and cross-sweep continuation without silently missing or livelocking on older failures.

CREATE TABLE IF NOT EXISTS webhook_recovery_attempts (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  guid text NOT NULL,
  last_delivery_id bigint,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  skip_reason text,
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
