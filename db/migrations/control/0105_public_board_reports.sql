-- Public board "management" (项目管理) reporting tables:
-- 1) public_board_report_settings: per-repository ongoing Roadmap milestones and defaults.
-- 2) public_board_reports: per-repository, per-period archived weekly/management reports
--    including weekly plan, next week plan, highlights, and 0..N generic full-width custom sections.

CREATE TABLE IF NOT EXISTS public_board_report_settings (
  repository_id text PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  roadmap_json text NOT NULL DEFAULT '[]',
  defaults_json text NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE TABLE IF NOT EXISTS public_board_reports (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  period_key text NOT NULL,
  period_label text NOT NULL DEFAULT '',
  health_status text NOT NULL DEFAULT 'on_track'
    CHECK (health_status IN ('on_track', 'at_risk', 'attention')),
  executive_summary text NOT NULL DEFAULT '',
  highlights_json text NOT NULL DEFAULT '{}',
  weekly_plan_json text NOT NULL DEFAULT '[]',
  next_week_plan_json text NOT NULL DEFAULT '[]',
  custom_sections_json text NOT NULL DEFAULT '[]',
  roadmap_snapshot_json text,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (repository_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_public_board_reports_repo_period
  ON public_board_reports (repository_id, period_key DESC);
