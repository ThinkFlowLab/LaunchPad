-- #506: who receives platform alerts in Feishu, and which alerts were pushed to each person.

-- A super administrator's own switch. Without a row the person receives alerts. It is kept apart from the user profile,
-- which its owner can clear: clearing it must not turn a switched-off push back on.
CREATE TABLE platform_alert_preferences (
  principal_id text PRIMARY KEY REFERENCES principals (id) ON DELETE CASCADE,
  receive boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The alerts of each kind queued to each person, one row per push, kept for the latest incident that was pushed. They
-- limit how often the same kind is pushed, across incidents and restarts, and say which recovery the person is told about.
CREATE TABLE platform_alert_pushes (
  -- The channel_outbox row of the push. A row that ended as `failed` never reached the person, so it does not count.
  outbox_id text PRIMARY KEY,
  principal_id text NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  alert_key text NOT NULL,
  incident_id text NOT NULL,
  pushed_at timestamptz NOT NULL
);
CREATE INDEX platform_alert_pushes_person ON platform_alert_pushes (principal_id, alert_key, pushed_at DESC);
