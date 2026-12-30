-- Tighten autovacuum/autoanalyze thresholds on `deliveries` (#550) so tiered CI delivery payload stripping
-- and row-level pruning reclaim dead tuples promptly and keep planner statistics fresh without waiting for
-- 20% of a multi-million-row table to churn.
ALTER TABLE deliveries SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 5000,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 5000
);
