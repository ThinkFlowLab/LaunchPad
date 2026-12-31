-- Add 3-state weekly cycle lifecycle (`draft` / `active` / `archived`) and per-draft dismissed lineage tracking to public board management reports.
ALTER TABLE public_board_reports
  ADD COLUMN IF NOT EXISTS cycle_state TEXT NOT NULL DEFAULT 'active'
    CHECK (cycle_state IN ('draft', 'active', 'archived')),
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS started_by TEXT,
  ADD COLUMN IF NOT EXISTS dismissed_lineages_json TEXT NOT NULL DEFAULT '[]';

UPDATE public_board_reports
   SET cycle_state = 'archived'
 WHERE sealed_at IS NOT NULL AND cycle_state <> 'archived';
