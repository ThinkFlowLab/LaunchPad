-- Phase 2 of #288: dependency-aware multi-PR continuation, consecutive partial-PR budget, and legacy re-settlement.

-- Per-project consecutive partial-PR budget (default 3; Owner-adjustable 1..10).
ALTER TABLE policies
  ADD COLUMN IF NOT EXISTS max_partial_prs integer NOT NULL DEFAULT 3
    CHECK (max_partial_prs >= 1 AND max_partial_prs <= 10);

-- Escalation marker on the Issue's latest development progress row: settlement applies bot-needs-human, updates the
-- status comment/card with the partial PR chain and remaining work, and never auto-continues beyond the budget.
ALTER TABLE issue_development_progress
  ADD COLUMN IF NOT EXISTS budget_escalated integer NOT NULL DEFAULT 0;

-- Internal control-plane continuation event for the Issue Manager.
ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_event_type_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_event_type_check
  CHECK (event_type IN (
    'workflow_run', 'workflow_job', 'status', 'check_run', 'board_data.uploaded',
    'issue.opened', 'issue.updated', 'issue.mention', 'issue.labeled', 'issue.linked_pull_request',
    'pull_request.opened', 'pull_request.synchronize', 'pull_request.updated', 'pull_request.mention',
    'pull_request.labeled', 'pull_request.checks_failed', 'pull_request.conflicted', 'pull_request.patrol',
    'review.published', 'development.stopped', 'development.continuation',
    'release.manual', 'actions.run_failed', 'schedule.due'
  ));

-- One-time re-settlement of rows settled by the old rule (0113 marked every handed-off PR row developed_on=1):
-- any row whose completed declaration is not a complete delivery is reopened so normal settlement removes a
-- misapplied bot-developed label and refreshes the Issue/PR progress card. Rows with a complete declaration are left
-- untouched; after settlement final returns to 1, so this does not loop.
UPDATE issue_development_progress p
SET pending=1, final=0, next_at=0, settled_status=NULL, updated_at=to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE p.handoff_pr IS NOT NULL
  AND p.developed_on=1
  AND NOT coalesce(
    pg_input_is_valid(p.milestones, 'jsonb')
      AND jsonb_typeof(p.milestones::jsonb)='object'
      AND jsonb_typeof(p.milestones::jsonb->'completed')='object'
      AND jsonb_typeof(p.milestones::jsonb->'completed'->'delivery_status')='string'
      AND (p.milestones::jsonb->'completed'->>'delivery_status')='complete',
    false
  );
