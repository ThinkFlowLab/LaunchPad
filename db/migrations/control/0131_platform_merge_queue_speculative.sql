-- Issue #622 (follow-up to #609): Upgrade LaunchPad platform merge queue to GitHub-native-parity
-- speculative parallel verification (`build_concurrency`, default 5) and drop Mode B (`pr_checks_reverify`).

ALTER TABLE merge_queue_configs
  ADD COLUMN IF NOT EXISTS build_concurrency INTEGER NOT NULL DEFAULT 5
    CHECK (build_concurrency >= 1 AND build_concurrency <= 100);

UPDATE merge_queue_configs
SET
  validation_mode = 'temp_branch',
  reverify_workflow = NULL,
  reverify_workflow_inputs = '{}'::jsonb
WHERE validation_mode <> 'temp_branch'
   OR reverify_workflow IS NOT NULL
   OR reverify_workflow_inputs <> '{}'::jsonb;

ALTER TABLE merge_queue_entries
  ADD COLUMN IF NOT EXISTS speculative_parent_entry_id TEXT;

ALTER TABLE merge_queue_entries
  ADD COLUMN IF NOT EXISTS base_tree_sha TEXT;

ALTER TABLE merge_queue_entries
  ADD COLUMN IF NOT EXISTS checks_passed BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE merge_queue_entries
SET validation_mode = 'temp_branch'
WHERE validation_mode <> 'temp_branch';

-- Relax single-inflight constraint to single-merging: head-of-line merge remains strictly serialized (<= 1 merging
-- per branch), while up to `build_concurrency` entries may verify speculatively in parallel on stacked temp branches.
DROP INDEX IF EXISTS merge_queue_entries_single_inflight;

CREATE UNIQUE INDEX IF NOT EXISTS merge_queue_entries_single_merging
  ON merge_queue_entries(repository_id, base_branch)
  WHERE state = 'merging';
