-- Support merging concurrent/overlapping group schedule runs into a live compatible group turn (#379),
-- with durable per-turn lifecycle tracking (pending -> injected -> answered / released) and safe re-dispatch.
ALTER TABLE channel_schedule_runs ADD COLUMN IF NOT EXISTS pending_dispatch bigint NOT NULL DEFAULT 0;
ALTER TABLE channel_schedule_runs ADD COLUMN IF NOT EXISTS was_injected bigint NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS channel_schedule_runs_pending_dispatch
  ON channel_schedule_runs (created_at, seq)
  WHERE state = 'running' AND pending_dispatch = 1;

CREATE TABLE IF NOT EXISTS channel_turn_schedule_inputs (
  turn_id text NOT NULL,
  run_id text NOT NULL REFERENCES channel_schedule_runs (id) ON DELETE CASCADE,
  schedule_id text NOT NULL REFERENCES channel_schedules (id),
  chat_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'injected', 'answered', 'released')),
  created_at bigint NOT NULL,
  injected_at bigint,
  outbox_id text,
  PRIMARY KEY (turn_id, run_id)
);
CREATE INDEX IF NOT EXISTS channel_turn_schedule_inputs_run ON channel_turn_schedule_inputs (run_id);
CREATE INDEX IF NOT EXISTS channel_turn_schedule_inputs_chat ON channel_turn_schedule_inputs (chat_id, turn_id);
CREATE INDEX IF NOT EXISTS channel_turn_schedule_inputs_active ON channel_turn_schedule_inputs (turn_id) WHERE state IN ('pending', 'injected');
