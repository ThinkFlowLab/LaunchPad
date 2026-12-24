-- Personal Agent event subscriptions, 48-hour inbox, retention watermarks, and consumer cursors (#340).
-- Purely additive migration strictly isolated from external executors (`src/external/`) and cloud personal delegates.

CREATE TABLE IF NOT EXISTS agent_event_subscriptions (
  id text PRIMARY KEY,
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  project_scope text NOT NULL CHECK (project_scope IN ('all_accessible', 'selected')),
  project_ids text[] NOT NULL DEFAULT '{}',
  target_token_id text REFERENCES agent_api_tokens(id) ON DELETE CASCADE,
  events text[] NOT NULL,
  personal_filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  filter_script text,
  created_feed_id bigint NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_event_subscriptions_principal
  ON agent_event_subscriptions (principal_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_agent_event_subscriptions_enabled
  ON agent_event_subscriptions (principal_id, id)
  WHERE enabled = true;

CREATE TABLE IF NOT EXISTS agent_event_inbox (
  seq BIGSERIAL PRIMARY KEY,
  id text NOT NULL UNIQUE,
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  subscription_id text NOT NULL REFERENCES agent_event_subscriptions(id) ON DELETE CASCADE,
  target_token_id text,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  event_type text NOT NULL,
  match_reasons text[] NOT NULL DEFAULT '{}',
  payload_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_event_inbox_dedup
  ON agent_event_inbox (principal_id, subscription_id, event_key);

CREATE INDEX IF NOT EXISTS idx_agent_event_inbox_principal_seq
  ON agent_event_inbox (principal_id, seq);

CREATE INDEX IF NOT EXISTS idx_agent_event_inbox_expires
  ON agent_event_inbox (expires_at);

-- Tracks highest pruned/evicted seq per visibility tuple so `expired_gap` and monotonic `ack`
-- remain exact per principal/token/subscription/repository without cross-principal or cross-token leakage.
CREATE TABLE IF NOT EXISTS agent_event_inbox_watermarks (
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  subscription_id text NOT NULL REFERENCES agent_event_subscriptions(id) ON DELETE CASCADE,
  target_token_key text NOT NULL DEFAULT '',
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  max_pruned_seq bigint NOT NULL DEFAULT 0,
  max_pruned_created_at timestamptz NOT NULL DEFAULT to_timestamp(0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, subscription_id, target_token_key, repository_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_event_inbox_watermarks_principal
  ON agent_event_inbox_watermarks (principal_id, max_pruned_seq DESC);

CREATE TABLE IF NOT EXISTS agent_event_cursors (
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  consumer_key text NOT NULL,
  last_acked_seq bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, consumer_key)
);

-- Seed the independent `channel_event_feed` consumer cursor at the current high-water mark so
-- upgrading an existing instance never replays historical events into new personal subscriptions.
INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
VALUES (
  'agent_event_subscriptions',
  COALESCE((SELECT MAX(id) FROM channel_event_feed), 0),
  (extract(epoch FROM clock_timestamp()) * 1000)::bigint
)
ON CONFLICT (consumer_id) DO NOTHING;

-- Statement-level AFTER INSERT trigger on `channel_event_feed` so any committed feed event
-- (webhook intake, platform event, task trigger) wakes personal event consumers immediately.
CREATE OR REPLACE FUNCTION notify_channel_event_feed_inserted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('channel_event_feed', '');
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS channel_event_feed_inserted_notify ON channel_event_feed;
CREATE TRIGGER channel_event_feed_inserted_notify
  AFTER INSERT ON channel_event_feed
  FOR EACH STATEMENT
  EXECUTE FUNCTION notify_channel_event_feed_inserted();
