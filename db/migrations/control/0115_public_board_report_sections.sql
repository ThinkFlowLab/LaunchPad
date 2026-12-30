-- Extend public board management reporting tables with:
-- 1) filter_groups_json on public_board_report_settings (project-level PR/Issue boolean label filter groups).
-- 2) legacy_issues_json and quality_tasks_json on public_board_reports (per-period editable Legacy Issues and Quality Hardening Tasks).

ALTER TABLE public_board_report_settings
  ADD COLUMN IF NOT EXISTS filter_groups_json text NOT NULL DEFAULT '{}';

ALTER TABLE public_board_reports
  ADD COLUMN IF NOT EXISTS legacy_issues_json text NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS quality_tasks_json text NOT NULL DEFAULT '[]';
