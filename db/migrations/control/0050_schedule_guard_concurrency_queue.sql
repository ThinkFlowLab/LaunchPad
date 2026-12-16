-- A scheduled workflow's top-level `concurrency.queue` (#89): `single`, `max`, `expression` (may evaluate to `max`) or
-- `unset`. With `max` GitHub keeps every pending run of the group instead of letting a newer one replace it, so a
-- periodic workflow whose run outlasts its period builds a backlog; the schedule guard recommends removing it.
-- Stored workflows were parsed before the column existed: their repositories scan again at once to fill it in.
ALTER TABLE actions_schedule_guard_workflows
  ADD COLUMN concurrency_queue text NOT NULL DEFAULT 'unset';
UPDATE actions_schedule_guard_state SET scan_needed=1, last_scanned_sha=NULL, next_scan_at_ms=0
  WHERE repository_id IN (SELECT DISTINCT repository_id FROM actions_schedule_guard_workflows);
