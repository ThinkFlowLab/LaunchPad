-- Persist GitHub issue labels on issue_lifecycle_metrics so issue response and
-- close-cycle time observability can be broken down by Total / Feature / Bug.
-- Keep the column nullable so pre-upgrade rows whose labels have not been
-- collected yet remain NULL instead of being miscounted as 0 Feature / 0 Bug.
ALTER TABLE issue_lifecycle_metrics
  ADD COLUMN labels jsonb;

-- Re-queue completed backfill jobs once for repositories that already have
-- issue_lifecycle_metrics rows with uncollected labels (labels IS NULL), so
-- existing repositories populate issue labels automatically after upgrade.
UPDATE pr_metrics_backfill_jobs j
   SET status = 'pending',
       cursor = NULL,
       scanned_prs = 0,
       attributed_outcomes = 0,
       last_error = NULL,
       next_run_at = 0,
       started_at = NULL,
       finished_at = NULL,
       updated_at = now()
 WHERE j.status = 'completed'
   AND EXISTS (
     SELECT 1 FROM issue_lifecycle_metrics i
      WHERE i.repository_id = j.repository_id
        AND i.labels IS NULL
   );
