-- A scheduled workflow's state on GitHub (#88): `active`, or `disabled_manually`, `disabled_inactivity`, `disabled_fork`.
-- GitHub runs neither the schedule nor a workflow_dispatch of a workflow that is not active (the dispatch answers 422),
-- so the schedule guard reads the states on every scan and does not dispatch such a workflow.
-- github_state stays NULL until a scan finds the workflow in GitHub's list; github_state_at is the workflow's
-- updated_at there, which moves when it is disabled or enabled. github_enabled_at_ms is when a scan saw a workflow
-- that was not active turn active again: the cycles it missed meanwhile are not dispatched afterwards.
ALTER TABLE actions_schedule_guard_workflows
  ADD COLUMN github_state text,
  ADD COLUMN github_state_at timestamptz,
  ADD COLUMN github_enabled_at_ms bigint NOT NULL DEFAULT 0;
