-- M1 (#423): Unified GithubPermissionGrant model, status/check_run event triggers,
-- action_mode exits (task/script/dispatch_ai/ignore), and automation_script_revisions ledger.

-- 1. Extend task_write_grants with explicit github_write_tier (NULL = legacy grant; fully backward compatible).
ALTER TABLE task_write_grants
  ADD COLUMN IF NOT EXISTS github_write_tier text DEFAULT NULL;

ALTER TABLE task_write_grants DROP CONSTRAINT IF EXISTS task_write_grants_github_write_tier_check;
ALTER TABLE task_write_grants ADD CONSTRAINT task_write_grants_github_write_tier_check
  CHECK (github_write_tier IS NULL OR github_write_tier IN ('none', 'comment', 'issue', 'develop', 'merge'));

-- 2. Extend project_event_triggers with status/check_run event types, action_mode, explicit github_write_tier,
--    script_revision, and script_self_heal_mode.
ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_event_type_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_event_type_check
  CHECK (event_type IN ('workflow_run', 'workflow_job', 'board_data.uploaded', 'status', 'check_run'));

ALTER TABLE project_event_triggers
  ADD COLUMN IF NOT EXISTS action_mode text NOT NULL DEFAULT 'task',
  ADD COLUMN IF NOT EXISTS github_write_tier text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS script_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS script_self_heal_mode text NOT NULL DEFAULT 'auto_apply';

ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_action_mode_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_action_mode_check
  CHECK (action_mode IN ('task', 'script', 'dispatch_ai', 'ignore'));

ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_github_write_tier_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_github_write_tier_check
  CHECK (github_write_tier IN ('none', 'comment', 'issue', 'develop', 'merge'));

ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_script_self_heal_mode_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_script_self_heal_mode_check
  CHECK (script_self_heal_mode IN ('auto_apply', 'propose_only', 'disabled'));

-- Backfill existing triggers that held legacy writes:["github"] to safe issue-tier cap (never inheriting manager merge).
UPDATE project_event_triggers
   SET github_write_tier = CASE
     WHEN jsonb_typeof(spec::jsonb -> 'task' -> 'writes') = 'array'
      AND (spec::jsonb -> 'task' -> 'writes') ? 'github'
     THEN 'issue'
     ELSE 'none'
   END
 WHERE github_write_tier = 'none'
   AND jsonb_typeof(spec::jsonb -> 'task' -> 'writes') = 'array'
   AND (spec::jsonb -> 'task' -> 'writes') ? 'github';

-- 3. Extend project_event_trigger_runs for script outcomes, dispatch_ai, ignore, and script execution diagnostics.
ALTER TABLE project_event_trigger_runs DROP CONSTRAINT IF EXISTS project_event_trigger_runs_status_check;
ALTER TABLE project_event_trigger_runs ADD CONSTRAINT project_event_trigger_runs_status_check
  CHECK (status IN (
    'created',
    'script_done',
    'script_skipped',
    'script_escalated',
    'script_failed_fallback',
    'dispatched_ai',
    'ignored',
    'skipped_bot_dispatched',
    'skipped_cooldown',
    'skipped_budget',
    'skipped_overlap',
    'skipped_dev_active',
    'skipped_no_pr',
    'skipped_disabled',
    'skipped_auth',
    'skipped_script',
    'skipped_script_error_folded',
    'skipped_script_error_circuit_open'
  ));

ALTER TABLE project_event_trigger_runs
  ADD COLUMN IF NOT EXISTS action_mode text,
  ADD COLUMN IF NOT EXISTS script_outcome text,
  ADD COLUMN IF NOT EXISTS script_revision integer,
  ADD COLUMN IF NOT EXISTS script_duration_ms integer,
  ADD COLUMN IF NOT EXISTS dispatch_event_id text;

-- 4. Full revision history for deterministic automation scripts (manual saves, auto-heal commits, proposals, rollbacks).
CREATE TABLE IF NOT EXISTS automation_script_revisions (
  id text PRIMARY KEY,
  trigger_id text NOT NULL REFERENCES project_event_triggers(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  script_revision integer,
  previous_revision integer,
  source_kind text NOT NULL CHECK (source_kind IN ('manual', 'auto_heal', 'proposal', 'rollback')),
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'proposed', 'rejected', 'rolled_back')),
  script text NOT NULL,
  previous_script text,
  script_digest text NOT NULL,
  summary text NOT NULL,
  diff_text text,
  source_task_id text,
  failed_event_json text,
  dry_run_comparison_json text,
  actor_id text NOT NULL,
  day integer NOT NULL,
  created_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_script_revisions_trigger_rev
  ON automation_script_revisions(trigger_id, script_revision)
  WHERE script_revision IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_automation_script_revisions_trigger_created
  ON automation_script_revisions(trigger_id, created_at_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_automation_script_revisions_auto_heal_day
  ON automation_script_revisions(trigger_id, source_kind, status, day);

CREATE INDEX IF NOT EXISTS idx_automation_script_revisions_project
  ON automation_script_revisions(project_id, created_at_ms DESC);
