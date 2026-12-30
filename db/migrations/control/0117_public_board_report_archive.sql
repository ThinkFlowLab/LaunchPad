-- Historical weekly report archival: immutable seal timestamp/actor and frozen R&D/test metrics snapshot.
ALTER TABLE public_board_reports
  ADD COLUMN IF NOT EXISTS sealed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sealed_by TEXT,
  ADD COLUMN IF NOT EXISTS archive_snapshot_json TEXT;
