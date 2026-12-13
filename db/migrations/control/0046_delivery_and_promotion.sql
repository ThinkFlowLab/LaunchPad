-- Preserve same-instant transitions in append order, including imported SQLite events.
ALTER TABLE skill_candidate_events ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;
DROP INDEX skill_candidate_events_candidate;
CREATE INDEX skill_candidate_events_candidate ON skill_candidate_events (candidate_id, created_at, seq);

ALTER TABLE eval_tasks DROP CONSTRAINT eval_tasks_source_check;
ALTER TABLE eval_tasks ADD CONSTRAINT eval_tasks_source_check
  CHECK (source IN ('task_history', 'failure', 'manual', 'outcome', 'outcome_escape'));

CREATE TABLE pr_lifecycle_metrics (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  pr_node_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK(state IN ('open','closed','merged')),
  is_draft smallint NOT NULL DEFAULT 0 CHECK (is_draft IN (0,1)),
  is_bot_pr smallint NOT NULL DEFAULT 0 CHECK (is_bot_pr IN (0,1)),
  author_github_id TEXT,
  author_login TEXT,
  base_ref TEXT NOT NULL DEFAULT '',
  target_is_default_branch smallint NOT NULL DEFAULT 1 CHECK (target_is_default_branch IN (0,1)),
  head_ref TEXT NOT NULL DEFAULT '',
  head_sha TEXT,
  merge_commit_sha TEXT,
  mergeable_state TEXT NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL,
  ready_for_review_at timestamptz,
  first_push_at timestamptz,
  first_ai_review_at timestamptz,
  first_human_review_at timestamptz,
  first_approved_at timestamptz,
  merged_at timestamptz,
  closed_at timestamptz,
  deployed_at timestamptz,
  push_count INTEGER NOT NULL DEFAULT 0,
  review_rounds INTEGER NOT NULL DEFAULT 0,
  ai_review_rounds INTEGER NOT NULL DEFAULT 0,
  human_approver_ids jsonb NOT NULL DEFAULT '[]',
  bot_approver_ids jsonb NOT NULL DEFAULT '[]',
  formal_non_author_approved smallint NOT NULL DEFAULT 0 CHECK (formal_non_author_approved IN (0,1)),
  human_approvals_count INTEGER NOT NULL DEFAULT 0,
  human_participants_tier TEXT CHECK(human_participants_tier IN ('zero','one','two_plus')),
  is_high_risk smallint NOT NULL DEFAULT 0 CHECK (is_high_risk IN (0,1)),
  high_risk_source TEXT,
  high_risk_reasons jsonb NOT NULL DEFAULT '[]',
  latest_ai_review_verdict TEXT,
  latest_security_verdict TEXT,
  approval_policy_mode TEXT,
  policy_required_humans INTEGER,
  policy_risk_types jsonb NOT NULL DEFAULT '[]',
  is_revert smallint NOT NULL DEFAULT 0 CHECK (is_revert IN (0,1)),
  reverts_pr_number INTEGER,
  reverted_by_pr_number INTEGER,
  reverted_at timestamptz,
  fix_forward_of_pr_number INTEGER,
  fixed_forward_by_count INTEGER NOT NULL DEFAULT 0,
  linked_incident_count INTEGER NOT NULL DEFAULT 0,
  changed_files INTEGER,
  additions INTEGER,
  deletions INTEGER,
  source TEXT NOT NULL DEFAULT 'webhook' CHECK(source IN ('webhook','backfill')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, pr_number)
);
CREATE INDEX pr_metrics_repo_merged
  ON pr_lifecycle_metrics(repository_id, target_is_default_branch, merged_at)
  WHERE state = 'merged';
CREATE INDEX pr_metrics_repo_open
  ON pr_lifecycle_metrics(repository_id, is_draft, is_high_risk, ready_for_review_at)
  WHERE state = 'open';
CREATE INDEX pr_metrics_repo_merge_sha
  ON pr_lifecycle_metrics(repository_id, merge_commit_sha)
  WHERE merge_commit_sha IS NOT NULL;
CREATE INDEX pr_metrics_repo_reverted
  ON pr_lifecycle_metrics(repository_id, reverted_at)
  WHERE reverted_by_pr_number IS NOT NULL;

CREATE TABLE pr_lifecycle_events (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN (
    'opened','ready_for_review','converted_to_draft','synchronize',
    'ai_review_completed','bot_approved',
    'human_review_commented','human_changes_requested','human_approved','review_dismissed',
    'sticky_approval_preserved','merged','closed','reopened','deployed'
  )),
  actor_github_id TEXT,
  actor_is_bot smallint NOT NULL DEFAULT 0 CHECK (actor_is_bot IN (0,1)),
  head_sha TEXT,
  external_ref TEXT NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL,
  UNIQUE(repository_id, pr_number, event_type, external_ref)
);
CREATE INDEX pr_events_repo_pr_time
  ON pr_lifecycle_events(repository_id, pr_number, occurred_at, seq);

CREATE TABLE pr_outcome_attributions (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  target_pr_number INTEGER NOT NULL,
  outcome_kind TEXT NOT NULL CHECK(outcome_kind IN ('revert','fix_forward','incident_issue','nightly_regression','release_block')),
  evidence_type TEXT NOT NULL CHECK(evidence_type IN ('pr','issue','commit','workflow_run','release','manual')),
  evidence_ref TEXT NOT NULL,
  confidence TEXT NOT NULL CHECK(confidence IN ('deterministic','inferred','manual_confirmed','manual_dismissed')),
  reason TEXT NOT NULL DEFAULT '',
  detected_at timestamptz NOT NULL,
  reviewed_by TEXT,
  reviewed_at timestamptz,
  UNIQUE(repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref)
);
CREATE INDEX pr_outcomes_repo_target
  ON pr_outcome_attributions(repository_id, target_pr_number, confidence);
CREATE INDEX pr_outcomes_repo_detected
  ON pr_outcome_attributions(repository_id, outcome_kind, detected_at);

CREATE TABLE repository_delivery_health (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  main_ci_status TEXT NOT NULL DEFAULT 'unknown' CHECK(main_ci_status IN ('healthy','broken','recovering','unknown')),
  main_ci_broken_since timestamptz,
  main_ci_broken_sha TEXT,
  main_ci_failing_workflows jsonb NOT NULL DEFAULT '[]',
  main_ci_workflow_states jsonb NOT NULL DEFAULT '{}',
  main_ci_last_green_at timestamptz,
  main_ci_last_green_sha TEXT,
  release_cadence_days INTEGER,
  next_planned_release_at timestamptz,
  last_release_tag TEXT,
  last_release_at timestamptz,
  release_overdue_days double precision,
  merge_p90_target_hours INTEGER NOT NULL DEFAULT 72,
  conflict_ratio_target_pct INTEGER NOT NULL DEFAULT 20,
  high_risk_sla_hours INTEGER NOT NULL DEFAULT 24,
  main_ci_red_sla_hours double precision NOT NULL DEFAULT 2,
  high_risk_patterns jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL
);

CREATE TABLE repository_nightly_health (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  workflow_path TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  is_primary smallint NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  enabled smallint NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  runs_7d_total INTEGER NOT NULL DEFAULT 0,
  runs_7d_passed INTEGER NOT NULL DEFAULT 0,
  distinct_days_7d INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_run_id bigint,
  last_run_conclusion TEXT,
  last_run_at timestamptz,
  last_success_at timestamptz,
  last_success_sha TEXT,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, workflow_path)
);

CREATE TABLE repository_nightly_runs (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  workflow_path TEXT NOT NULL,
  run_id bigint NOT NULL,
  event TEXT NOT NULL DEFAULT 'schedule',
  head_branch TEXT NOT NULL DEFAULT '',
  head_sha TEXT,
  conclusion TEXT NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, workflow_path, run_id)
);
CREATE INDEX repo_nightly_runs_lookup
  ON repository_nightly_runs(repository_id, workflow_path, occurred_at DESC);

CREATE TABLE pr_metrics_backfill_jobs (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('pending','running','completed','paused','failed')),
  lookback_days INTEGER NOT NULL DEFAULT 180,
  cursor TEXT,
  scanned_prs INTEGER NOT NULL DEFAULT 0,
  attributed_outcomes INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_run_at bigint NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL
);
