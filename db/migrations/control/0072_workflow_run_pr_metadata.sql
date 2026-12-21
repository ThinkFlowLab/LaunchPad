-- Preserve the PR number carried on workflow_run webhooks so workflow_job triggers and PR-targeted event triggers can resolve the PR without extra GitHub API calls.
ALTER TABLE workflow_run_metadata ADD COLUMN IF NOT EXISTS pr_number integer;

ALTER TABLE project_event_trigger_runs DROP CONSTRAINT IF EXISTS project_event_trigger_runs_status_check;
ALTER TABLE project_event_trigger_runs ADD CONSTRAINT project_event_trigger_runs_status_check
  CHECK (status IN (
    'created', 'skipped_bot_dispatched', 'skipped_cooldown', 'skipped_budget',
    'skipped_overlap', 'skipped_no_pr', 'skipped_disabled', 'skipped_auth'
  ));
