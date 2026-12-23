-- Task wait unified deterministic matcher and subscription.check LLM fallback retirement (#309, Phase 2):
-- 1. Purely additive columns on `event_subscriptions` for optional QuickJS WASM `filter_script` and
--    sanitized diagnostic summary `last_filter_error` (preserving legacy `fallback_eval_count` for rollback safety).
-- 2. Dedicated partial index on active non-timer webhook subscriptions for bounded webhook hot-path lookups.
-- 3. Smoothly retire any pre-existing non-terminal `subscription.check` rows in `dispatch_events`
--    (`pending`, `dispatching`, `failed`) as `filtered` (`subscription_fallback_retired`) so upgrades
--    drain cleanly with zero blocking or backlog alerts while active `event_subscriptions` remain valid.

ALTER TABLE event_subscriptions ADD COLUMN IF NOT EXISTS filter_script text;
ALTER TABLE event_subscriptions ADD COLUMN IF NOT EXISTS last_filter_error text;

CREATE INDEX IF NOT EXISTS event_subscriptions_repo_webhook_active
  ON event_subscriptions (repository_id, timeout_at, seq)
  WHERE state = 'active' AND events <> '[]';

UPDATE dispatch_events
SET state = 'filtered',
    decision = 'ignore',
    reason = 'subscription_fallback_retired',
    result = '{"filtered":"subscription_fallback_retired"}',
    lease = NULL,
    lease_owner = NULL,
    lease_until = NULL,
    next_run_at = 0,
    error = NULL,
    decided_at = COALESCE(decided_at, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
WHERE type = 'subscription.check'
  AND state IN ('pending', 'dispatching', 'failed');
