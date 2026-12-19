-- Immutable daily Stage 2 semantic evaluation budget counter per subscription & local day (YYYYMMDD),
-- decoupled from mutable delivery day/reason fields so cross-midnight defers, edits, and suppressions
-- can neither double-count nor bypass max_semantic_evals_per_day.

CREATE TABLE channel_event_semantic_usage (
  subscription_id text NOT NULL REFERENCES channel_event_subscriptions (id) ON DELETE CASCADE,
  day integer NOT NULL,
  eval_count integer NOT NULL DEFAULT 0 CHECK (eval_count >= 0),
  updated_at bigint NOT NULL,
  PRIMARY KEY (subscription_id, day)
);
CREATE INDEX channel_event_semantic_usage_day ON channel_event_semantic_usage (day);
