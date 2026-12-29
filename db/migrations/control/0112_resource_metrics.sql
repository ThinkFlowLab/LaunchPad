-- Resource, queue and throughput samples for the storage page's monitoring charts.

-- One row per sampling period (about five minutes): `at` is its last sample, `data` holds the average and peak of each
-- series, the counts of the period, and the cursor the next period counts from. Kept for seven days.
CREATE TABLE resource_samples (
  at timestamptz PRIMARY KEY,
  data jsonb NOT NULL
);

-- When a task reached the final state it is in, NULL while it has none (a retried task loses it again). `updated_at`
-- cannot tell this: some changes of state leave it, and later writes move it. Tasks finished before this column keep NULL.
ALTER TABLE tasks ADD COLUMN finished_at timestamptz;
CREATE INDEX tasks_finished ON tasks (finished_at) WHERE finished_at IS NOT NULL;

CREATE FUNCTION tasks_finish() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (NEW.status = ANY (ARRAY['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'])) THEN
    NEW.finished_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    -- A task written as finished (an import) finished when it was last changed.
    NEW.finished_at := coalesce(NEW.finished_at, NEW.updated_at);
  ELSIF OLD.status <> NEW.status THEN
    NEW.finished_at := now();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER tasks_finish BEFORE INSERT OR UPDATE OF status ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_finish();

-- The events decided and the chat messages received in a period; without these each count reads the whole table.
CREATE INDEX dispatch_events_decided_time ON dispatch_events (decided_at) WHERE decided_at IS NOT NULL;
CREATE INDEX channel_inbox_created ON channel_inbox (created_at);
