-- Unified Feishu event subscriptions (#310, Phase 3):
-- Purely additive evolution of `channel_event_subscriptions` into the single source of truth for both
-- deterministic zero-LLM notifications (`delivery_mode = 'direct_template'`) and strict read-only
-- assistant analysis callbacks (`delivery_mode = 'assistant_readonly'`).
-- Legacy `notification_subscriptions` and `schedule_events` remain intact for Slice 3A rollback safety.

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'assistant_readonly'
  CHECK (delivery_mode IN ('direct_template', 'assistant_readonly'));

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS destination_id text;

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS project_ids text[] NOT NULL DEFAULT '{}';

-- Backfill `project_ids` from existing JSON text `projects` column.
UPDATE channel_event_subscriptions
SET project_ids = COALESCE(
  (SELECT array_agg(elem) FROM jsonb_array_elements_text(projects::jsonb) AS elem),
  ARRAY[]::text[]
)
WHERE projects IS NOT NULL AND projects <> '' AND project_ids = '{}';

-- Keep `project_ids` synchronized automatically with `projects` on every insert or update,
-- so GIN-indexed project-view lookups and ManagementService.revision stay consistent even for raw SQL writes.
CREATE OR REPLACE FUNCTION channel_event_subscriptions_sync_project_ids()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.projects IS NOT NULL AND NEW.projects <> '' THEN
    NEW.project_ids := COALESCE(
      (SELECT array_agg(elem) FROM jsonb_array_elements_text(NEW.projects::jsonb) AS elem),
      ARRAY[]::text[]
    );
  ELSE
    NEW.project_ids := ARRAY[]::text[];
  END IF;
  RETURN NEW;
EXCEPTION WHEN others THEN
  NEW.project_ids := ARRAY[]::text[];
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS channel_event_subscriptions_project_ids_sync ON channel_event_subscriptions;
CREATE TRIGGER channel_event_subscriptions_project_ids_sync
  BEFORE INSERT OR UPDATE OF projects ON channel_event_subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION channel_event_subscriptions_sync_project_ids();

-- GIN index supporting fast project-view projection (`WHERE project_ids @> ARRAY[$1]::text[] AND state <> 'deleted'`).
CREATE INDEX IF NOT EXISTS channel_event_subscriptions_project_ids_gin
  ON channel_event_subscriptions USING GIN (project_ids)
  WHERE state <> 'deleted';

-- Partial index supporting fast mode-filtered active probes for Scheduler (`direct_template`) and
-- ChannelEventSubscriptions (`assistant_readonly`).
CREATE INDEX IF NOT EXISTS channel_event_subscriptions_active_mode
  ON channel_event_subscriptions (delivery_mode, id)
  WHERE state = 'active';

-- Idempotent startup migration report for moving legacy `notification_subscriptions` rows into
-- unified `channel_event_subscriptions (delivery_mode = 'direct_template')` (mirrors #1027 `schedule_migrations`).
CREATE TABLE IF NOT EXISTS notification_subscription_migrations (
  subscription_id text PRIMARY KEY,
  project_id text NOT NULL,
  subscription_name text NOT NULL,
  source_state text NOT NULL,
  destination_id text,
  chat_id text,
  chat_type text,
  unified_subscription_id text,
  outcome text NOT NULL CHECK (outcome IN ('migrated', 'failed', 'skipped')),
  reason text,
  detail text NOT NULL,
  created_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS notification_subscription_migrations_project
  ON notification_subscription_migrations (project_id, created_at);
