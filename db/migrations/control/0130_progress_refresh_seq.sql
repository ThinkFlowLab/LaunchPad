-- Monotonic refresh request counter on issue_development_progress so a settlement finishing an older GitHub write
-- never clears pending=1 / final=0 set by a concurrent PR state refresh or milestone update (#608).
ALTER TABLE issue_development_progress
  ADD COLUMN IF NOT EXISTS refresh_seq bigint NOT NULL DEFAULT 0;
