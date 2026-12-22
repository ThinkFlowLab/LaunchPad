-- Phase 2: Reuse the unified Event JSON Schema + QuickJS WASM filter_script sandbox
-- for Project Event Triggers (`project_event_trigger_runs`) and Personal Delegates (`personal_delegates`, `personal_delegate_runs`).

-- 1. Extend project_event_trigger_runs with four-state script skip statuses and diagnostics.
ALTER TABLE project_event_trigger_runs DROP CONSTRAINT IF EXISTS project_event_trigger_runs_status_check;
ALTER TABLE project_event_trigger_runs ADD CONSTRAINT project_event_trigger_runs_status_check
  CHECK (status IN (
    'created',
    'skipped_bot_dispatched',
    'skipped_cooldown',
    'skipped_budget',
    'skipped_overlap',
    'skipped_no_pr',
    'skipped_disabled',
    'skipped_auth',
    'skipped_script',
    'skipped_script_error_folded',
    'skipped_script_error_circuit_open'
  ));

ALTER TABLE project_event_trigger_runs
  ADD COLUMN IF NOT EXISTS script_decision text,
  ADD COLUMN IF NOT EXISTS script_reason text,
  ADD COLUMN IF NOT EXISTS script_tags text,
  ADD COLUMN IF NOT EXISTS script_error_code text,
  ADD COLUMN IF NOT EXISTS script_error_line integer,
  ADD COLUMN IF NOT EXISTS script_error_fingerprint text;

-- 2. Extend personal_delegates with optional executable filter_script and daily error circuit breaker cap.
ALTER TABLE personal_delegates
  ADD COLUMN IF NOT EXISTS filter_script text,
  ADD COLUMN IF NOT EXISTS max_script_error_escalations_per_day integer NOT NULL DEFAULT 5;

ALTER TABLE personal_delegates DROP CONSTRAINT IF EXISTS personal_delegates_script_err_cap_check;
ALTER TABLE personal_delegates ADD CONSTRAINT personal_delegates_script_err_cap_check
  CHECK (max_script_error_escalations_per_day >= 1 AND max_script_error_escalations_per_day <= 20);

-- 3. Extend personal_delegate_runs with four-state script diagnostics.
ALTER TABLE personal_delegate_runs
  ADD COLUMN IF NOT EXISTS script_decision text,
  ADD COLUMN IF NOT EXISTS script_reason text,
  ADD COLUMN IF NOT EXISTS script_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS script_error_code text,
  ADD COLUMN IF NOT EXISTS script_error_line integer,
  ADD COLUMN IF NOT EXISTS script_error_fingerprint text;
