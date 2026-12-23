-- Hot-table autovacuum tuning and retention indexes (#301):
-- 1. Trigger autoanalyze on high-churn queue tables after a fixed row delta (~500 rows) rather than 10% of the full
--    table, keeping planner statistics fresh even when historical terminal rows accumulate, and tighten vacuum scale
--    factors to keep dead tuples and index bloat bounded.
ALTER TABLE dispatch_events SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 500,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 500
);

ALTER TABLE webhook_inbox SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 500,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 500
);

-- 2. Disjoint partial indexes for bounded retention sweeps of decided dispatch_events:
--    - subscription.check events (default 7-day retention)
--    - all other decided events (default 30-day retention)
--    Every decided row appears in at most one of these two indexes.
CREATE INDEX dispatch_events_decided_sub_check
  ON dispatch_events (repository_id, COALESCE(decided_at, created_at), seq)
  WHERE state = 'decided' AND type = 'subscription.check';

CREATE INDEX dispatch_events_decided_other
  ON dispatch_events (repository_id, COALESCE(decided_at, created_at), seq)
  WHERE state = 'decided' AND type <> 'subscription.check';

-- 3. Partial index for sweeping legacy one-shot subscription.check shell threads without scanning active object threads.
CREATE INDEX dispatch_threads_sub_check
  ON dispatch_threads (repository_id, updated_at, thread_key)
  WHERE thread_key LIKE '%:event:subscription.check:%';

-- 4. Timestamp and covering index on processed_deliveries so webhook idempotency receipts age out cleanly (14 days).
--    PostgreSQL 11+ evaluates non-volatile DEFAULT now() once in catalog metadata without rewriting existing rows.
ALTER TABLE processed_deliveries
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX processed_deliveries_created
  ON processed_deliveries (created_at, account_id, endpoint_id, delivery_id);
