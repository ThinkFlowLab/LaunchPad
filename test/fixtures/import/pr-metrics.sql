-- Legacy SQLite columns and defaults used by the delivery tracker before cutover.
CREATE TABLE pr_lifecycle_metrics (
  repository_id TEXT, pr_number INTEGER, pr_node_id TEXT, title TEXT DEFAULT '', state TEXT, is_draft INTEGER
  DEFAULT 0, is_bot_pr INTEGER DEFAULT 0, author_github_id TEXT, author_login TEXT, base_ref TEXT DEFAULT '',
  target_is_default_branch INTEGER DEFAULT 1, head_ref TEXT DEFAULT '', head_sha TEXT, merge_commit_sha TEXT,
  mergeable_state TEXT DEFAULT 'unknown', created_at TEXT, ready_for_review_at TEXT, first_push_at TEXT,
  first_ai_review_at TEXT, first_human_review_at TEXT, first_approved_at TEXT, merged_at TEXT, closed_at TEXT,
  deployed_at TEXT, push_count INTEGER DEFAULT 0, review_rounds INTEGER DEFAULT 0, ai_review_rounds INTEGER
  DEFAULT 0, human_approver_ids TEXT DEFAULT '[]', bot_approver_ids TEXT DEFAULT '[]',
  formal_non_author_approved INTEGER DEFAULT 0, human_approvals_count INTEGER DEFAULT 0, human_participants_tier
  TEXT, is_high_risk INTEGER DEFAULT 0, high_risk_source TEXT, high_risk_reasons TEXT DEFAULT '[]',
  latest_ai_review_verdict TEXT, latest_security_verdict TEXT, approval_policy_mode TEXT, policy_required_humans
  INTEGER, policy_risk_types TEXT DEFAULT '[]', is_revert INTEGER DEFAULT 0, reverts_pr_number INTEGER,
  reverted_by_pr_number INTEGER, reverted_at TEXT, fix_forward_of_pr_number INTEGER, fixed_forward_by_count
  INTEGER DEFAULT 0, linked_incident_count INTEGER DEFAULT 0, changed_files INTEGER, additions INTEGER,
  deletions INTEGER, source TEXT DEFAULT 'webhook', updated_at TEXT
);
CREATE TABLE pr_lifecycle_events (
  id TEXT, repository_id TEXT, pr_number INTEGER, event_type TEXT, actor_github_id TEXT, actor_is_bot INTEGER
  DEFAULT 0, head_sha TEXT, external_ref TEXT, meta TEXT DEFAULT '{}', occurred_at TEXT
);
CREATE TABLE pr_outcome_attributions (
  id TEXT, repository_id TEXT, target_pr_number INTEGER, outcome_kind TEXT, evidence_type TEXT, evidence_ref
  TEXT, confidence TEXT, reason TEXT DEFAULT '', detected_at TEXT, reviewed_by TEXT, reviewed_at TEXT
);
CREATE TABLE repository_delivery_health (
  repository_id TEXT, default_branch TEXT DEFAULT 'main', main_ci_status TEXT DEFAULT 'unknown',
  main_ci_broken_since TEXT, main_ci_broken_sha TEXT, main_ci_failing_workflows TEXT DEFAULT '[]',
  main_ci_workflow_states TEXT DEFAULT '{}', main_ci_last_green_at TEXT, main_ci_last_green_sha TEXT,
  release_cadence_days INTEGER, next_planned_release_at TEXT, last_release_tag TEXT, last_release_at TEXT,
  release_overdue_days REAL, merge_p90_target_hours INTEGER DEFAULT 72, conflict_ratio_target_pct INTEGER
  DEFAULT 20, high_risk_sla_hours INTEGER DEFAULT 24, main_ci_red_sla_hours REAL DEFAULT 2, high_risk_patterns
  TEXT DEFAULT '[]', updated_at TEXT
);
CREATE TABLE repository_nightly_health (
  repository_id TEXT, workflow_path TEXT, workflow_name TEXT, is_primary INTEGER DEFAULT 0, enabled INTEGER
  DEFAULT 1, runs_7d_total INTEGER DEFAULT 0, runs_7d_passed INTEGER DEFAULT 0, distinct_days_7d INTEGER DEFAULT
  0, consecutive_failures INTEGER DEFAULT 0, last_run_id INTEGER, last_run_conclusion TEXT, last_run_at TEXT,
  last_success_at TEXT, last_success_sha TEXT, updated_at TEXT
);
CREATE TABLE repository_nightly_runs (
  repository_id TEXT, workflow_path TEXT, run_id INTEGER, event TEXT DEFAULT 'schedule', head_branch TEXT
  DEFAULT '', head_sha TEXT, conclusion TEXT DEFAULT '', occurred_at TEXT
);
CREATE TABLE pr_metrics_backfill_jobs (
  repository_id TEXT, status TEXT, lookback_days INTEGER DEFAULT 180, cursor TEXT, scanned_prs INTEGER DEFAULT
  0, attributed_outcomes INTEGER DEFAULT 0, last_error TEXT, next_run_at INTEGER DEFAULT 0, started_at TEXT,
  finished_at TEXT, updated_at TEXT
);
INSERT INTO settings VALUES ('eval.skill_promotion','1');
INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,state,created_at,updated_at,high_risk_reasons)
  VALUES ('101',42,'open','2026-01-01','2026-01-02','["workflow"]');
INSERT INTO pr_lifecycle_events(id,repository_id,pr_number,event_type,external_ref,meta,occurred_at)
  VALUES ('z','101',42,'opened','evt-1','{}','2026-01-01'), ('a','101',42,'synchronize','evt-2','{"push":1}','2026-01-01');
INSERT INTO pr_outcome_attributions(id,repository_id,target_pr_number,outcome_kind,evidence_type,evidence_ref,confidence,detected_at)
  VALUES ('link','101',42,'incident_issue','issue','99','manual_confirmed','2026-01-01');
INSERT INTO repository_delivery_health(repository_id,main_ci_workflow_states,release_overdue_days,updated_at)
  VALUES ('101','{"ci":"broken"}',3.14159265,'2026-01-01');
INSERT INTO repository_nightly_health(repository_id,workflow_path,workflow_name,last_run_id,updated_at)
  VALUES ('101','nightly.yml','tests',12345678901,'2026-01-01');
INSERT INTO repository_nightly_runs(repository_id,workflow_path,run_id,occurred_at)
  VALUES ('101','nightly.yml',12345678901,'2026-01-01');
INSERT INTO pr_metrics_backfill_jobs(repository_id,status,cursor,next_run_at,updated_at)
  VALUES ('101','paused','continue-here',1797152690926,'2026-01-01');
