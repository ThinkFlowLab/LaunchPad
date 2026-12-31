-- Persists per-(account_id, guid) automatic webhook recovery redelivery attempts (#566) so control-plane restarts
-- and periodic sweeps enforce retry caps and cooldown windows without re-triggering permanently failing deliveries.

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
