-- Persist GitHub issue labels on issue_lifecycle_metrics so issue response and
-- close-cycle time observability can be broken down by Total / Feature / Bug.
ALTER TABLE issue_lifecycle_metrics
  ADD COLUMN labels jsonb NOT NULL DEFAULT '[]'::jsonb;
