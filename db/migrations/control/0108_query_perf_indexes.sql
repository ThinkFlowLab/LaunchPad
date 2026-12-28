-- Query performance indexes for control-plane analytics and rule-suggestion mining (#479):
-- 1. Covering partial index on `model_requests` for `computeAiTaskRoi` (`repository_id`, `requested_at`, `task_id`
--    with `INCLUDE (currency, input_tokens, cached_input_tokens, cost) WHERE task_id IS NOT NULL`), enabling
--    index-only scans without touching snapshot-heavy heap pages.
-- 2. Partial index on `dispatch_events` for `mineProjectRuleSuggestions` covering only AI-decided non-retired rows
--    in exact keyset-pagination order `(repository_id, COALESCE(decided_at, created_at) DESC, seq DESC)`.

CREATE INDEX IF NOT EXISTS model_request_repo_task_date
  ON model_requests (repository_id, requested_at, task_id)
  INCLUDE (currency, input_tokens, cached_input_tokens, cost)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS dispatch_events_ai_decided_mine
  ON dispatch_events (repository_id, COALESCE(decided_at, created_at) DESC, seq DESC)
  WHERE state = 'decided'
    AND model IS NOT NULL
    AND btrim(model) <> ''
    AND rule IS NULL
    AND decision IN ('ignore', 'create', 'continue')
    AND type <> 'subscription.check';
