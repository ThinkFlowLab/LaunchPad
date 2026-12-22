-- Unified executable filter scripts (QuickJS WASM sandbox), four-state delivery diagnostics,
-- platform-wide error fingerprint folding & daily circuit-breaking buckets, Feishu controlled
-- script-update card proposals, and clean retirement of Stage 2 semantic filtering (`match_prompt`).

-- 1. Extend channel_event_subscriptions with optional filter_script & daily error escalation cap.
ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS filter_script text;

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS max_script_error_escalations_per_day integer NOT NULL DEFAULT 5
  CHECK (max_script_error_escalations_per_day >= 1 AND max_script_error_escalations_per_day <= 20);

UPDATE channel_event_subscriptions
SET has_semantic_filter = 0
WHERE has_semantic_filter <> 0;

-- 2. Smooth upgrade for in-flight legacy Stage 2 deliveries: atomically promote `pending_semantic` rows
--    to `pending` so zero queued events are dropped during upgrade.
UPDATE channel_event_deliveries
SET state = 'pending', engine_owner = NULL
WHERE state = 'pending_semantic';

ALTER TABLE channel_event_deliveries
  DROP CONSTRAINT IF EXISTS channel_event_deliveries_state_check;

ALTER TABLE channel_event_deliveries
  ADD CONSTRAINT channel_event_deliveries_state_check
  CHECK (state IN (
    'filtered_script',
    'filtered_semantic',
    'pending',
    'batched',
    'running',
    'delivered',
    'silent',
    'suppressed',
    'failed'
  ));

DROP INDEX IF EXISTS channel_event_deliveries_due;
CREATE INDEX channel_event_deliveries_due
  ON channel_event_deliveries (state, deliver_after, created_at, seq)
  WHERE state = 'pending';

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_decision text
  CHECK (script_decision IS NULL OR script_decision IN ('ignore', 'match', 'unknown', 'error'));

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_reason text;

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_tags text;

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_error_code text;

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_error_line integer;

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_error_fingerprint text;

ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS script_digest text;

-- 3. Retire Stage 2 semantic usage ledger table.
DROP TABLE IF EXISTS channel_event_semantic_usage;

-- 4. Platform-wide error fingerprint folding & daily error escalation circuit breaker
--    (shared by Feishu event subscriptions, project event triggers, and personal delegates).
CREATE TABLE IF NOT EXISTS event_filter_error_buckets (
  scope_kind text NOT NULL CHECK (scope_kind IN ('channel_subscription', 'project_trigger', 'personal_delegate')),
  scope_id text NOT NULL,
  day integer NOT NULL,
  fingerprint text NOT NULL,
  error_code text NOT NULL,
  error_line integer,
  sample_reason text NOT NULL,
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  escalated boolean NOT NULL DEFAULT false,
  circuit_notified boolean NOT NULL DEFAULT false,
  first_seen_at bigint NOT NULL,
  last_seen_at bigint NOT NULL,
  PRIMARY KEY (scope_kind, scope_id, day, fingerprint)
);

CREATE INDEX IF NOT EXISTS event_filter_error_buckets_scope_day
  ON event_filter_error_buckets (scope_kind, scope_id, day);

CREATE INDEX IF NOT EXISTS event_filter_error_buckets_last_seen
  ON event_filter_error_buckets (last_seen_at);

-- 5. Controlled Feishu card proposals for applying filter_script updates after human click confirmation.
CREATE TABLE IF NOT EXISTS channel_event_script_proposals (
  id text PRIMARY KEY,
  subscription_id text NOT NULL REFERENCES channel_event_subscriptions (id) ON DELETE CASCADE,
  chat_id text NOT NULL REFERENCES channel_chats (id) ON DELETE CASCADE,
  connector_id text NOT NULL,
  expected_revision bigint NOT NULL,
  current_script text,
  proposed_script text NOT NULL,
  summary text NOT NULL,
  dry_run_summary jsonb,
  source_delivery_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'dismissed', 'expired')),
  expires_at bigint NOT NULL,
  consumed_at bigint,
  consumed_by_principal_id text,
  created_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS channel_event_script_proposals_sub
  ON channel_event_script_proposals (subscription_id, created_at DESC);

CREATE INDEX IF NOT EXISTS channel_event_script_proposals_expires
  ON channel_event_script_proposals (expires_at)
  WHERE status = 'pending';
