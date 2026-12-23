-- Per-subscription fallback evaluation counter for fuzzy subscription.check budget enforcement (#300).
ALTER TABLE event_subscriptions
  ADD COLUMN IF NOT EXISTS fallback_eval_count integer NOT NULL DEFAULT 0;
