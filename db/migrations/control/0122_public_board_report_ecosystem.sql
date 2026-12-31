-- Add fixed ecosystem & customer progress section storage to public_board_reports.
ALTER TABLE public_board_reports
  ADD COLUMN IF NOT EXISTS ecosystem_section_json TEXT NOT NULL DEFAULT '{}';
