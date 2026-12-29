-- Phase 1 of #288: track delivery completeness settlement on the Issue development progress row.
-- `developed_on` records whether the settlement applied `bot-developed`, so partial deliveries can remove a
-- previously misapplied label; closing-keyword fields record the last completed-PR check so settlement can hold
-- the label, remind once on the PR, and settle once the target Issue's closing keyword lands. `closing_keyword_polls`
-- counts consecutive open-PR missing-keyword rechecks for capped exponential backoff (reset when the row settles).
ALTER TABLE issue_development_progress
  ADD COLUMN IF NOT EXISTS developed_on integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closing_keyword_pr bigint,
  ADD COLUMN IF NOT EXISTS closing_keyword_ok integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closing_keyword_checked_at text,
  ADD COLUMN IF NOT EXISTS closing_keyword_reminder_pr bigint,
  ADD COLUMN IF NOT EXISTS closing_keyword_polls integer NOT NULL DEFAULT 0;

-- Existing rows that already handed off to a PR were settled by the old rule, which applied `bot-developed`
-- unconditionally; mark that label as present so the next settlement can remove it when the delivery is not
-- a complete delivery with a closing keyword.
UPDATE issue_development_progress SET developed_on = 1 WHERE handoff_pr IS NOT NULL AND developed_on = 0;
