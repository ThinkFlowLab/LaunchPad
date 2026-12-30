-- Personal local harness (#56): a companion process on the user's own machine runs their locally
-- installed and logged-in Codex / Claude Code CLI for web management-assistant turns.
--
-- 1. Devices. One row per paired executor device. The one-time pairing token and the long-lived
--    device bearer token exist only as hashes; the plaintext pairing token is shown once in the
--    console and the bearer token is returned once to the device at pair time.
CREATE TABLE personal_executors (
  id text PRIMARY KEY,
  principal_id text NOT NULL,
  label text NOT NULL,
  harness text NOT NULL CHECK (harness IN ('codex', 'claude_code')),
  state text NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
  -- HMAC-SHA256 of the one-time pairing token, keyed by a per-row random key that is sealed with the control
  -- plane's master key (pairing_key) and cleared once paired; neither hash nor key is a usable token.
  pairing_hash text,
  pairing_key text,
  pairing_expires_at timestamptz,
  -- SHA-256 of the 256-bit device bearer token; null while still pending.
  token_hash text,
  protocol_version integer NOT NULL DEFAULT 1,
  cli_version text,
  last_seen_at timestamptz,
  -- Incremented by each /hello: a turn claimed under an older epoch is fenced as interrupted.
  connection_epoch bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX personal_executors_principal ON personal_executors(principal_id, created_at);
CREATE INDEX personal_executors_pending ON personal_executors(pairing_expires_at) WHERE state = 'pending';

-- 2. Per-principal routing preference for web console turns only. Defaults to platform Pi.
--    `revision` is the optimistic-concurrency counter the console sends back on save.
CREATE TABLE personal_assistant_preferences (
  principal_id text PRIMARY KEY,
  mode text NOT NULL DEFAULT 'platform_pi' CHECK (mode IN ('platform_pi', 'personal_executor')),
  executor_id text,
  revision bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL
);

-- 3. One row per management message routed to a personal executor. `management_message_id` is
--    unique: a message is one turn and is never re-queued after its lease is lost.
CREATE TABLE personal_executor_turns (
  id text PRIMARY KEY,
  management_message_id text NOT NULL UNIQUE,
  executor_id text NOT NULL,
  principal_id text NOT NULL,
  conversation_id text NOT NULL,
  -- Authorization snapshot at send time: device tool calls run within this revision only.
  lifecycle_revision bigint NOT NULL DEFAULT 1,
  authorization_revision integer NOT NULL,
  connection_epoch bigint NOT NULL,
  lease_token_hash text,
  lease_until timestamptz,
  state text NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed', 'interrupted')),
  expected_event_seq integer NOT NULL DEFAULT 1,
  -- SHA-256 digest of the last accepted device event payload: a retried submission of it is an idempotent ack.
  last_event_digest text,
  created_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX personal_executor_turns_executor ON personal_executor_turns(executor_id, created_at);
CREATE INDEX personal_executor_turns_state ON personal_executor_turns(executor_id) WHERE state IN ('queued', 'running');
CREATE INDEX personal_executor_turns_message ON personal_executor_turns(management_message_id);

-- 4. Idempotent receipts of tool calls the control plane executed on behalf of a device turn.
--    The device never executes platform tools itself; it requests an execution and the platform
--    runs it with the turn's authorization snapshot and returns the receipt.
CREATE TABLE personal_executor_tool_calls (
  turn_id text NOT NULL,
  call_id text NOT NULL,
  args_digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
  receipt_json text,
  PRIMARY KEY (turn_id, call_id)
);
