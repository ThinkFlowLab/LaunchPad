-- Keep workbench reads on the small projected rows, including tasks written before the upgrade.
-- Only the states counted by computeRepoStatusData. A broad NOT IN predicate also matches
-- active Issue/PR reads and can make them scan a repository instead of using tasks_object.
CREATE INDEX board_tasks_open_repo_status ON tasks(repository_id,status,updated_at DESC,created_at DESC,id)
  WHERE status IN ('running','preparing','implementing','validating','publishing','result_ready',
    'queued','retry_wait','waiting_coordination','waiting_event','waiting_pr_head',
    'failed','paused','waiting_configuration','waiting_environment','waiting_permission','waiting_publication',
    'needs_help','needs_replan');
CREATE INDEX board_tasks_open_status_updated ON tasks(status,updated_at,id,repository_id)
  WHERE status IN ('running','preparing','implementing','validating','publishing','result_ready',
    'queued','retry_wait','waiting_coordination','waiting_event','waiting_pr_head',
    'failed','paused','waiting_configuration','waiting_environment','waiting_permission','waiting_publication',
    'needs_help','needs_replan');
CREATE INDEX board_tasks_done_repo_updated ON tasks(repository_id,updated_at DESC,id DESC)
  WHERE status IN ('succeeded','completed','pr_opened');
CREATE INDEX commit_checks_repo_updated ON commit_checks(repository_id,updated_at DESC);
CREATE INDEX dispatch_events_repo_ignore ON dispatch_events(repository_id,created_at DESC,seq DESC) WHERE decision='ignore';

ALTER TABLE board_issue_tasks
  ADD COLUMN human_decision_json text,
  ADD COLUMN diff_files_count bigint,
  ADD COLUMN workflows_touched integer NOT NULL DEFAULT 0,
  ADD COLUMN delivered_at timestamptz;
ALTER TABLE board_pr_tasks
  ADD COLUMN human_decision_json text,
  ADD COLUMN diff_files_count bigint,
  ADD COLUMN workflows_touched integer NOT NULL DEFAULT 0,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN findings_count integer NOT NULL DEFAULT 0,
  ADD COLUMN actionable_findings_count integer NOT NULL DEFAULT 0;

CREATE FUNCTION board_diff_count(result jsonb) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(
    CASE WHEN result->'diff_files_count' = '0'::jsonb THEN 0 ELSE board_number(result->'diff_files_count') END,
    CASE WHEN result->'changed_files_count' = '0'::jsonb THEN 0 ELSE board_number(result->'changed_files_count') END,
    CASE WHEN jsonb_typeof(result->'files') = 'array' THEN jsonb_array_length(result->'files') END)
$$;

CREATE FUNCTION board_touches_workflows(result jsonb, input jsonb) RETURNS integer LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN result->>'workflows_touched' IN ('true','1')
    OR (jsonb_typeof(result->'workflow_files') = 'array' AND result->'workflow_files' <> '[]'::jsonb)
    OR (jsonb_typeof(input->'workflow_files') = 'array' AND input->'workflow_files' <> '[]'::jsonb)
    THEN 1 ELSE 0 END
$$;

-- Direct imports can carry projections whose task bodies have already been pruned. Task-trigger inserts
-- and older imports omit workflows_touched; a BEFORE trigger fills it before the NOT NULL check.
ALTER TABLE board_issue_tasks ALTER COLUMN workflows_touched DROP DEFAULT;
ALTER TABLE board_pr_tasks ALTER COLUMN workflows_touched DROP DEFAULT;
CREATE FUNCTION board_workbench_fields() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payload jsonb; request jsonb; decision jsonb;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.workflows_touched IS NOT NULL THEN RETURN NEW; END IF;
  SELECT result, input INTO payload, request FROM tasks WHERE id=NEW.task_id;
  decision := CASE WHEN jsonb_typeof(payload->'human_decision') = 'object' THEN payload->'human_decision'
    WHEN jsonb_typeof(payload#>'{review_delivery,human_decision}') = 'object' THEN payload#>'{review_delivery,human_decision}' END;
  NEW.human_decision_json := substr(decision::text, 1, 8000);
  -- Keep the original human_action (including NULL) when reading back a direct legacy import.
  IF TG_OP = 'UPDATE' OR pg_trigger_depth() > 1 THEN
    NEW.human_action := substr(coalesce(NEW.human_action, nullif(trim(decision->>'question'),''),
      nullif(trim(board_text(payload->'human_action')),''), nullif(trim(board_text(payload#>'{review_delivery,human_action}')),'')), 1, 500);
  END IF;
  NEW.diff_files_count := board_diff_count(payload);
  NEW.workflows_touched := board_touches_workflows(payload, request);
  NEW.delivered_at := CASE WHEN NEW.status IN ('succeeded','completed','pr_opened') THEN NEW.updated_at END;
  IF TG_TABLE_NAME = 'board_pr_tasks' THEN
    SELECT count(*), count(*) FILTER (WHERE f->'actionable' IN ('true'::jsonb, '1'::jsonb))
      INTO NEW.findings_count, NEW.actionable_findings_count
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'findings') = 'array' THEN payload->'findings'
        WHEN jsonb_typeof(payload#>'{review_delivery,findings}') = 'array' THEN payload#>'{review_delivery,findings}' ELSE '[]'::jsonb END) f
      WHERE jsonb_typeof(f) = 'object';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER board_issue_workbench BEFORE INSERT OR UPDATE ON board_issue_tasks
  FOR EACH ROW EXECUTE FUNCTION board_workbench_fields();
CREATE TRIGGER board_pr_workbench BEFORE INSERT OR UPDATE ON board_pr_tasks
  FOR EACH ROW EXECUTE FUNCTION board_workbench_fields();

UPDATE board_issue_tasks SET status=status;
UPDATE board_pr_tasks SET status=status;
