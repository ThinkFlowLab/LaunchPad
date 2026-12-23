-- Unified platform event feed and multi-consumer cursors (#308, Phase 1):
-- 1. Purely additive evolution of `channel_event_feed` with `incident` column and supporting indexes
--    for per-project consumer scans (`project_id, id`) and CI recovery lookups (`project_id, event_type, incident`).
-- 2. Multi-consumer cursor table `event_feed_cursors (consumer_id, sequence, updated_at)` seeded from
--    existing `channel_event_cursor` and `notification_subscriptions.event_cursor`.
-- 3. Backfill recent or unread `schedule_events` rows into `channel_event_feed` so in-flight
--    `ci.failed` -> `ci.recovered` transitions and unread alert events survive the cutover seamlessly
--    while retaining legacy `schedule_events` intact for rollback safety.
-- 4. Merge redundant `schedule_task_event` into `channel_event_tasks_on_change` so `task.failed` writes
--    atomically into `channel_event_feed`, and drop `schedule_ci_event` on `deliveries` (moved to
--    application-layer `processWebhookDelivery` reusing `NormalizedWebhookContext`).

ALTER TABLE channel_event_feed ADD COLUMN IF NOT EXISTS incident text;

CREATE INDEX IF NOT EXISTS channel_event_feed_incident
  ON channel_event_feed (project_id, event_type, incident)
  WHERE incident IS NOT NULL;

CREATE INDEX IF NOT EXISTS channel_event_feed_project_id
  ON channel_event_feed (project_id, id);

CREATE TABLE IF NOT EXISTS event_feed_cursors (
  consumer_id text PRIMARY KEY,
  sequence bigint NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL DEFAULT 0
);

-- Seed Feishu channel subscriptions consumer cursor from legacy single-row `channel_event_cursor` BEFORE backfill
-- so it never skips unconsumed channel events (the backfilled alert types are skipped in O(1) by Stage 1).
INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
SELECT 'channel_event_subscriptions', COALESCE(sequence, 0), (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM channel_event_cursor
WHERE id = 1
ON CONFLICT (consumer_id) DO NOTHING;

INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
VALUES ('channel_event_subscriptions', 0, (extract(epoch FROM clock_timestamp()) * 1000)::bigint)
ON CONFLICT (consumer_id) DO NOTHING;

-- Backfill recent (14-day window) or still-unread legacy `schedule_events` rows into `channel_event_feed`
-- ordered by original sequence so `ci.failed` -> `ci.recovered` history and unread subscription events carry over.
INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
SELECT
  se.event_key,
  se.project_id,
  se.type,
  se.event_key,
  se.incident,
  se.payload,
  se.created_at
FROM schedule_events se
WHERE se.created_at >= ((extract(epoch FROM clock_timestamp()) * 1000)::bigint - 14 * 86400000)
   OR EXISTS (
     SELECT 1 FROM notification_subscriptions ns
     WHERE ns.project_id = se.project_id
       AND ns.state <> 'deleted'
       AND se.sequence > ns.event_cursor
   )
ORDER BY se.sequence ASC
ON CONFLICT (event_key) DO NOTHING;

-- Map each non-deleted notification subscription's cursor onto `channel_event_feed.id`.
-- If the subscription had unread legacy events that were backfilled, position its cursor right before the earliest one;
-- otherwise position it at the current high-water mark of `channel_event_feed`.
WITH high_water AS (
  SELECT COALESCE(MAX(id), 0) AS max_id FROM channel_event_feed
),
mapped AS (
  SELECT
    ns.id AS subscription_id,
    COALESCE(
      (
        SELECT MIN(f.id) - 1
        FROM schedule_events se
        JOIN channel_event_feed f ON f.event_key = se.event_key
        WHERE se.project_id = ns.project_id
          AND se.sequence > ns.event_cursor
      ),
      (SELECT max_id FROM high_water)
    ) AS mapped_cursor
  FROM notification_subscriptions ns
  WHERE ns.state <> 'deleted'
)
INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
SELECT
  'notification_subscriptions:' || mapped.subscription_id,
  GREATEST(mapped.mapped_cursor, 0),
  (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM mapped
ON CONFLICT (consumer_id) DO NOTHING;

-- Synchronize `notification_subscriptions.event_cursor` to the new unified feed coordinate for active/paused subscriptions.
UPDATE notification_subscriptions ns
SET event_cursor = c.sequence
FROM event_feed_cursors c
WHERE c.consumer_id = 'notification_subscriptions:' || ns.id
  AND ns.state <> 'deleted';

-- Merge redundant `schedule_task_event` into `channel_event_tasks_on_change`:
-- atomically records `task.failed` into `channel_event_feed` under the shared advisory lock AND enqueues
-- async enrichment into `channel_event_task_queue` in a single trigger firing.
CREATE OR REPLACE FUNCTION channel_event_enqueue_task() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF NEW.status = 'failed' AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('channel_event_feed', 0));
    INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES (
      'task:' || NEW.id || ':' || NEW.attempt,
      NEW.repository_id,
      'task.failed',
      'task:' || NEW.id || ':' || NEW.attempt,
      'task:' || NEW.id,
      json_build_object(
        'task_id', NEW.id,
        'status', NEW.status,
        'error', NEW.error_code,
        'attempt', NEW.attempt
      )::text,
      now_ms
    )
    ON CONFLICT (event_key) DO NOTHING;
  END IF;

  INSERT INTO channel_event_task_queue (task_id, task_status, created_at)
  VALUES (NEW.id, NEW.status, now_ms);

  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS schedule_task_event ON tasks;
DROP TRIGGER IF EXISTS schedule_ci_event ON deliveries;
