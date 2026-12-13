-- Task and role guards inspect the claim, cancellation and preemption. Clock-only writes do not change them.
DROP TRIGGER tasks_guard_notify ON tasks;
CREATE TRIGGER tasks_guard_notify AFTER UPDATE OF status, claim_token, error_code OR DELETE ON tasks
  FOR EACH ROW EXECUTE FUNCTION tasks_guard_notify();

CREATE OR REPLACE FUNCTION board_workbench_fields() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payload jsonb; request jsonb; decision jsonb;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.workflows_touched IS NOT NULL THEN RETURN NEW; END IF;
  -- board_project_task_role has already projected EXCLUDED in BEFORE INSERT.
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 THEN RETURN NEW; END IF;
  SELECT result, input INTO payload, request FROM tasks WHERE id=NEW.task_id;
  decision := CASE WHEN jsonb_typeof(payload->'human_decision') = 'object' THEN payload->'human_decision'
    WHEN jsonb_typeof(payload#>'{review_delivery,human_decision}') = 'object' THEN payload#>'{review_delivery,human_decision}' END;
  NEW.human_decision_json := CASE WHEN length(decision::text) > 8000
    THEN jsonb_build_object('kind', left(decision->>'kind', 64), 'question', left(decision->>'question', 500))::text
    ELSE decision::text END;
  -- Keep the original human_action (including NULL) when reading back a direct legacy import.
  IF TG_OP = 'UPDATE' OR pg_trigger_depth() > 1 THEN
    NEW.human_action := substr(coalesce(NEW.human_action, nullif(trim(decision->>'question'),''),
      nullif(trim(board_text(payload->'human_action')),''), nullif(trim(board_text(payload#>'{review_delivery,human_action}')),'')), 1, 500);
  END IF;
  NEW.diff_files_count := board_diff_count(payload);
  NEW.workflows_touched := board_touches_workflows(payload, request);
  NEW.delivered_at := CASE WHEN NEW.status IN ('succeeded','completed','pr_opened') THEN
    CASE WHEN TG_OP='UPDATE' THEN coalesce(OLD.delivered_at, NEW.updated_at) ELSE NEW.updated_at END END;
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

CREATE OR REPLACE FUNCTION board_project_task_role(t tasks) RETURNS void LANGUAGE plpgsql AS $$
DECLARE issue_role text; pr_role text; conclusion text; recommendation text;
BEGIN
  IF t.repository_id IS NULL OR t.object_number IS NULL OR t.object_number < 1 OR t.object_number > 9007199254740991 THEN RETURN; END IF;
  issue_role := board_task_role(t, false);
  pr_role := board_task_role(t, true);
  IF issue_role IS NULL AND pr_role IS NULL THEN RETURN; END IF;
  conclusion := substr(coalesce(board_text(t.result -> 'conclusion'), board_text(t.result -> 'review_delivery' -> 'conclusion')), 1, 64);
  recommendation := substr(coalesce(board_text(t.result -> 'recommendation'), board_text(t.result -> 'review_delivery' -> 'recommendation')), 1, 500);
  IF issue_role IS NOT NULL THEN
    INSERT INTO board_issue_tasks AS b (task_id, repository_id, object_number, role_kind, status, error_code, conclusion, recommendation, human_action,
      pr_number, pr_url, no_changes, summary, created_at, updated_at)
    VALUES (t.id, t.repository_id, t.object_number, issue_role, t.status, t.error_code, conclusion, recommendation, board_human_action(t.result),
      board_number(t.result -> 'pr_number'), substr(board_text(t.result -> 'pr_url'), 1, 500), CASE WHEN t.result ->> 'status' = 'no_changes' THEN 1 ELSE 0 END,
      substr(t.summary, 1, 300), t.created_at, t.updated_at)
    ON CONFLICT (task_id) DO UPDATE SET repository_id = excluded.repository_id, object_number = excluded.object_number, role_kind = excluded.role_kind,
      human_decision_json = excluded.human_decision_json, diff_files_count = excluded.diff_files_count,
      workflows_touched = excluded.workflows_touched,
      delivered_at = CASE WHEN excluded.delivered_at IS NOT NULL THEN coalesce(b.delivered_at, excluded.delivered_at) END,
      status = excluded.status, error_code = excluded.error_code, conclusion = excluded.conclusion, recommendation = excluded.recommendation,
      human_action = excluded.human_action, pr_number = excluded.pr_number, pr_url = excluded.pr_url, no_changes = excluded.no_changes,
      summary = excluded.summary, updated_at = excluded.updated_at;
  END IF;
  IF pr_role IS NOT NULL THEN
    INSERT INTO board_pr_tasks AS b (task_id, repository_id, object_number, role_kind, status, error_code, conclusion, recommendation, human_action,
      head_sha, no_changes, summary, created_at, updated_at)
    VALUES (t.id, t.repository_id, t.object_number, pr_role, t.status, t.error_code, conclusion, recommendation, board_human_action(t.result),
      substr(nullif(trim(t.head_sha), ''), 1, 64), CASE WHEN t.result ->> 'status' = 'no_changes' THEN 1 ELSE 0 END,
      substr(t.summary, 1, 300), t.created_at, t.updated_at)
    ON CONFLICT (task_id) DO UPDATE SET repository_id = excluded.repository_id, object_number = excluded.object_number, role_kind = excluded.role_kind,
      human_decision_json = excluded.human_decision_json, diff_files_count = excluded.diff_files_count,
      workflows_touched = excluded.workflows_touched,
      delivered_at = CASE WHEN excluded.delivered_at IS NOT NULL THEN coalesce(b.delivered_at, excluded.delivered_at) END,
      status = excluded.status, error_code = excluded.error_code, conclusion = excluded.conclusion, recommendation = excluded.recommendation,
      findings_count = excluded.findings_count, actionable_findings_count = excluded.actionable_findings_count,
      human_action = excluded.human_action, head_sha = excluded.head_sha, no_changes = excluded.no_changes, summary = excluded.summary,
      updated_at = excluded.updated_at;
  END IF;
END
$$;
