-- M2 (#422): Unified Project Automation Rules Engine, Lossless Migration of standing_rules /
-- project_event_triggers / actions_failures_enabled / policy review switches, 0-LLM Offline
-- Rule Suggestions (`automation_rule_suggestions`), and Unified Rule Run Audit View (`automation_rule_runs_v`).

-- 1. Evolve `project_event_triggers` into the single unified project automation rules store.
ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_event_type_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_event_type_check
  CHECK (event_type IN (
    -- CI / Check / Status / Board Data webhook & platform events
    'workflow_run',
    'workflow_job',
    'status',
    'check_run',
    'board_data.uploaded',
    -- Dispatch / Issue / PR / Actions / Release / Schedule events (formerly standing_rules + actions_failures_enabled)
    'issue.opened',
    'issue.updated',
    'issue.mention',
    'issue.labeled',
    'issue.linked_pull_request',
    'pull_request.opened',
    'pull_request.synchronize',
    'pull_request.updated',
    'pull_request.mention',
    'pull_request.labeled',
    'pull_request.checks_failed',
    'pull_request.conflicted',
    'pull_request.patrol',
    'review.published',
    'development.stopped',
    'release.manual',
    'actions.run_failed',
    'schedule.due'
  ));

ALTER TABLE project_event_triggers
  ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS rule_origin text NOT NULL DEFAULT 'custom',
  ADD COLUMN IF NOT EXISTS builtin_key text DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS standing_rule_id text DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS source_suggestion_id text DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS stop_on_match boolean NOT NULL DEFAULT true;

ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_priority_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_priority_check
  CHECK (priority >= 1 AND priority <= 10000);

ALTER TABLE project_event_triggers DROP CONSTRAINT IF EXISTS project_event_triggers_rule_origin_check;
ALTER TABLE project_event_triggers ADD CONSTRAINT project_event_triggers_rule_origin_check
  CHECK (rule_origin IN ('custom', 'builtin', 'migrated_standing', 'suggested'));

CREATE INDEX IF NOT EXISTS idx_project_event_triggers_match
  ON project_event_triggers(project_id, event_type, priority ASC, created_at ASC, id ASC)
  WHERE state = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_event_triggers_builtin_key
  ON project_event_triggers(project_id, builtin_key)
  WHERE builtin_key IS NOT NULL AND state <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_project_event_triggers_standing_id
  ON project_event_triggers(project_id, standing_rule_id)
  WHERE standing_rule_id IS NOT NULL AND state <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_project_event_triggers_suggestion
  ON project_event_triggers(source_suggestion_id)
  WHERE source_suggestion_id IS NOT NULL;

-- 2. Extend `project_event_trigger_runs` status check to record unified standing-rule continuations.
ALTER TABLE project_event_trigger_runs DROP CONSTRAINT IF EXISTS project_event_trigger_runs_status_check;
ALTER TABLE project_event_trigger_runs ADD CONSTRAINT project_event_trigger_runs_status_check
  CHECK (status IN (
    'created',
    'continued',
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

CREATE INDEX IF NOT EXISTS idx_project_event_trigger_runs_dispatch_event
  ON project_event_trigger_runs(dispatch_event_id)
  WHERE dispatch_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_project_event_trigger_runs_project_dedup
  ON project_event_trigger_runs(project_id, dedup_key, status);

-- 3. Lossless migration of existing repositories' policy switches -> 6 preset built-in rules
--    and latest `manager_rules` snapshots -> unified project automation rules.
DO $$
DECLARE
  rec record;
  now_ms bigint := (extract(epoch FROM now()) * 1000)::bigint;
  ev_filters jsonb;
  v_issue_opened boolean;
  v_pr_opened boolean;
  v_pr_push boolean;
  v_issue_updated boolean;
  v_pr_updated boolean;
  v_actions_failed boolean;
  latest_rev integer;
  latest_rules_text text;
  rules_arr jsonb;
  rule_item jsonb;
  rule_idx integer;
  r_id text;
  r_event text;
  r_action text;
  r_role text;
  r_work text;
  r_writes jsonb;
  r_reason text;
  r_enabled boolean;
  r_when jsonb;
  r_action_mode text;
  r_tier text;
  r_caps jsonb;
  r_spec jsonb;
  r_state text;
  r_row_id text;
  present_builtins text[];
  b_key text;
BEGIN
  FOR rec IN
    SELECT r.id AS repo_id,
           COALESCE(
             NULLIF(r.tenant_id, ''),
             CASE WHEN r.owner_id ~ '^[0-9]+$' THEN 'github.com:' || r.owner_id ELSE NULLIF(r.owner_id, '') END,
             'default'
           ) AS tenant_id,
           p.review_issues,
           p.review_pull_requests,
           p.review_pr_updates,
           p.review_issue_updates,
           p.review_pr_discussion,
           p.actions_failures_enabled,
           p.event_filters
      FROM repositories r
      LEFT JOIN policies p ON p.repository_id = r.id
  LOOP
    BEGIN
      ev_filters := COALESCE(NULLIF(rec.event_filters, ''), '{}')::jsonb;
      IF jsonb_typeof(ev_filters) <> 'object' THEN ev_filters := '{}'::jsonb; END IF;
    EXCEPTION WHEN others THEN
      ev_filters := '{}'::jsonb;
    END;

    v_issue_opened := COALESCE(rec.review_issues, 1) <> 0;
    v_pr_opened := COALESCE(rec.review_pull_requests, 1) <> 0;
    v_pr_push := COALESCE(rec.review_pr_updates, 1) <> 0;
    v_issue_updated := CASE
      WHEN jsonb_typeof(ev_filters -> 'issue.updated') = 'boolean' THEN (ev_filters ->> 'issue.updated')::boolean
      ELSE v_issue_opened AND COALESCE(rec.review_issue_updates, 1) <> 0
    END;
    v_pr_updated := CASE
      WHEN jsonb_typeof(ev_filters -> 'pull_request.updated') = 'boolean' THEN (ev_filters ->> 'pull_request.updated')::boolean
      ELSE v_pr_opened AND COALESCE(rec.review_pr_discussion, 1) <> 0
    END;
    v_actions_failed := COALESCE(rec.actions_failures_enabled, 0) <> 0;

    -- Insert the 6 preset built-in rules (idempotent via unique builtin_key index).
    INSERT INTO project_event_triggers (
      id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
      script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
      standing_rule_id, stop_on_match,
      creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
      grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
    ) VALUES
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':issue-opened', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：新 Issue 自动检视', 'issue.opened', 'task', 'none',
      0, 'auto_apply', 500, 'builtin', 'issue-opened', 'issue-opened', true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：新 Issue 自动检视', 'enabled', v_issue_opened, 'event', 'issue.opened',
        'action_mode', 'task', 'dispatch_action', 'create', 'writes', jsonb_build_array('review'),
        'permissions', jsonb_build_object('github_write_tier', 'none', 'capabilities', jsonb_build_array('review')),
        'reason', '常设规则：新 Issue 交由 Manager 团队检视。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_issue_opened THEN 'active' ELSE 'paused' END,
      CASE WHEN v_issue_opened THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    ),
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':pull-request-opened', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：新 PR 自动检视', 'pull_request.opened', 'task', 'none',
      0, 'auto_apply', 510, 'builtin', 'pull-request-opened', 'pull-request-opened', true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：新 PR 自动检视', 'enabled', v_pr_opened, 'event', 'pull_request.opened',
        'action_mode', 'task', 'dispatch_action', 'create', 'writes', jsonb_build_array('review'),
        'permissions', jsonb_build_object('github_write_tier', 'none', 'capabilities', jsonb_build_array('review')),
        'reason', '常设规则：新 PR 交由 Manager 团队检视。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_pr_opened THEN 'active' ELSE 'paused' END,
      CASE WHEN v_pr_opened THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    ),
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':pull-request-push', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：PR 推送新提交续接或检视', 'pull_request.synchronize', 'task', 'none',
      0, 'auto_apply', 520, 'builtin', 'pull-request-push', 'pull-request-push', true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：PR 推送新提交续接或检视', 'enabled', v_pr_push, 'event', 'pull_request.synchronize',
        'action_mode', 'task', 'dispatch_action', 'continue_or_create', 'writes', jsonb_build_array('review'),
        'permissions', jsonb_build_object('github_write_tier', 'none', 'capabilities', jsonb_build_array('review')),
        'reason', '常设规则：新提交并入进行中的 PR 检视，否则交由 Manager 团队检视当前 head。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_pr_push THEN 'active' ELSE 'paused' END,
      CASE WHEN v_pr_push THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    ),
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':issue-update', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：Issue 更新并入活跃任务', 'issue.updated', 'task', 'none',
      0, 'auto_apply', 530, 'builtin', 'issue-update', 'issue-update', true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：Issue 更新并入活跃任务', 'enabled', v_issue_updated, 'event', 'issue.updated',
        'action_mode', 'task', 'dispatch_action', 'continue_active',
        'permissions', jsonb_build_object('github_write_tier', 'none', 'capabilities', jsonb_build_array()),
        'reason', '常设规则：更新并入还在进行的 Issue 任务。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_issue_updated THEN 'active' ELSE 'paused' END,
      CASE WHEN v_issue_updated THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    ),
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':pull-request-update', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：PR 讨论更新并入活跃任务', 'pull_request.updated', 'task', 'none',
      0, 'auto_apply', 540, 'builtin', 'pull-request-update', 'pull-request-update', true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：PR 讨论更新并入活跃任务', 'enabled', v_pr_updated, 'event', 'pull_request.updated',
        'action_mode', 'task', 'dispatch_action', 'continue_active',
        'permissions', jsonb_build_object('github_write_tier', 'none', 'capabilities', jsonb_build_array()),
        'reason', '常设规则：更新并入还在进行的 PR 任务。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_pr_updated THEN 'active' ELSE 'paused' END,
      CASE WHEN v_pr_updated THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    ),
    (
      'rule_bi_' || substr(encode(sha256(convert_to(rec.repo_id || ':actions-run-failed', 'UTF8')), 'hex'), 1, 16),
      rec.tenant_id, rec.repo_id, '内置：默认分支/标签 Actions 失败排查', 'actions.run_failed', 'dispatch_ai', 'issue',
      0, 'auto_apply', 550, 'builtin', 'actions-run-failed', NULL, true,
      'system', 'system', 'system', 'system', NULL, 0, '{}',
      jsonb_build_object(
        'name', '内置：默认分支/标签 Actions 失败排查', 'enabled', v_actions_failed, 'event', 'actions.run_failed',
        'action_mode', 'dispatch_ai',
        'permissions', jsonb_build_object('github_write_tier', 'issue', 'capabilities', jsonb_build_array('actions_rerun')),
        'reason', '默认分支与版本标签 Actions 失败统一排查（配合 10 分钟补扫器）。',
        'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
        'filters', '{}'::jsonb,
        'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
      )::text,
      1, CASE WHEN v_actions_failed THEN 'active' ELSE 'paused' END,
      CASE WHEN v_actions_failed THEN NULL ELSE 'policy_disabled' END,
      NULL, now_ms, now_ms
    )
    ON CONFLICT DO NOTHING;

    -- Migrate latest saved `manager_rules` snapshot if present for this repository.
    SELECT mr.revision, mr.rules
      INTO latest_rev, latest_rules_text
      FROM manager_rules mr
     WHERE mr.repository_id = rec.repo_id
     ORDER BY mr.revision DESC
     LIMIT 1;

    IF FOUND AND latest_rules_text IS NOT NULL THEN
      BEGIN
        rules_arr := latest_rules_text::jsonb;
      EXCEPTION WHEN others THEN
        rules_arr := '[]'::jsonb;
      END;

      IF jsonb_typeof(rules_arr) = 'array' THEN
        present_builtins := ARRAY[]::text[];
        rule_idx := 0;
        FOR rule_item IN SELECT value FROM jsonb_array_elements(rules_arr)
        LOOP
          r_id := COALESCE(rule_item ->> 'id', '');
          r_event := COALESCE(rule_item ->> 'event', '');
          r_action := COALESCE(rule_item ->> 'action', 'ignore');
          r_role := NULLIF(btrim(COALESCE(rule_item ->> 'role', '')), '');
          r_work := NULLIF(btrim(COALESCE(rule_item ->> 'work', '')), '');
          r_writes := CASE WHEN jsonb_typeof(rule_item -> 'writes') = 'array' THEN rule_item -> 'writes' ELSE NULL END;
          r_reason := COALESCE(rule_item ->> 'reason', '');
          r_enabled := CASE WHEN jsonb_typeof(rule_item -> 'enabled') = 'boolean' THEN (rule_item ->> 'enabled')::boolean ELSE true END;
          r_when := CASE WHEN jsonb_typeof(rule_item -> 'when') = 'object' THEN rule_item -> 'when' ELSE '{}'::jsonb END;

          IF r_id <> '' AND r_event IN (
            'workflow_run', 'workflow_job', 'status', 'check_run', 'board_data.uploaded',
            'issue.opened', 'issue.updated', 'issue.mention', 'issue.labeled', 'issue.linked_pull_request',
            'pull_request.opened', 'pull_request.synchronize', 'pull_request.updated', 'pull_request.mention',
            'pull_request.labeled', 'pull_request.checks_failed', 'pull_request.conflicted', 'pull_request.patrol',
            'review.published', 'development.stopped', 'release.manual', 'actions.run_failed', 'schedule.due'
          ) THEN
            IF r_action IN ('create', 'continue_or_create') AND r_role IS NULL AND r_work IS NOT NULL THEN
              IF r_work LIKE 'review.%' OR r_work = 'review' THEN
                r_role := 'reviewer'; r_writes := COALESCE(r_writes, jsonb_build_array('review'));
              ELSIF r_work = 'reply' THEN
                r_role := 'reviewer'; r_writes := COALESCE(r_writes, jsonb_build_array('github'));
              ELSIF r_work = 'actions.failures' THEN
                r_role := 'dev'; r_writes := COALESCE(r_writes, jsonb_build_array('actions_rerun', 'github'));
              ELSE
                r_role := 'reviewer'; r_writes := COALESCE(r_writes, '[]'::jsonb);
              END IF;
            END IF;
            r_writes := COALESCE(r_writes, CASE WHEN r_role = 'reviewer' THEN jsonb_build_array('review') ELSE '[]'::jsonb END);
            r_action_mode := CASE WHEN r_action = 'ignore' THEN 'ignore' ELSE 'task' END;
            r_tier := CASE WHEN r_action_mode = 'task' AND (r_writes ? 'github') THEN 'issue' ELSE 'none' END;
            r_caps := COALESCE(
              (SELECT jsonb_agg(w) FROM jsonb_array_elements_text(r_writes) AS w WHERE w IN ('review', 'actions_rerun')),
              '[]'::jsonb
            );
            IF r_action_mode = 'ignore' THEN r_caps := '[]'::jsonb; END IF;

            r_spec := jsonb_build_object(
              'name', CASE WHEN r_id IN ('issue-opened', 'pull-request-opened', 'pull-request-push', 'issue-update', 'pull-request-update')
                           THEN '常设规则：' || r_id ELSE r_id END,
              'enabled', r_enabled,
              'event', r_event,
              'action_mode', r_action_mode,
              'dispatch_action', r_action,
              'standing_revision', latest_rev,
              'standing_bypass', false,
              'permissions', jsonb_build_object('github_write_tier', r_tier, 'capabilities', r_caps),
              'reason', r_reason,
              'actor_id', 'system', 'owner_id', 'system', 'maintainer_id', 'system',
              'filters', r_when,
              'guardrails', jsonb_build_object('exclude_bot_dispatched', true, 'cooldown_ms', 0, 'max_runs_per_day', 500, 'concurrency', 10, 'overlap_policy', 'queue')
            );
            IF r_role IS NOT NULL AND r_action IN ('create', 'continue_or_create') THEN
              r_spec := r_spec || jsonb_build_object('role', r_role);
            END IF;
            IF r_action IN ('create', 'continue_or_create') THEN
              r_spec := r_spec || jsonb_build_object('writes', r_writes);
            END IF;
            r_state := CASE WHEN r_enabled THEN 'active' ELSE 'paused' END;

            IF r_id IN ('issue-opened', 'pull-request-opened', 'pull-request-push', 'issue-update', 'pull-request-update') THEN
              present_builtins := array_append(present_builtins, r_id);
              UPDATE project_event_triggers
                 SET event_type = r_event,
                     action_mode = r_action_mode,
                     github_write_tier = r_tier,
                     priority = 200 + rule_idx,
                     spec = r_spec::text,
                     state = r_state,
                     updated_at = now_ms
               WHERE project_id = rec.repo_id
                 AND builtin_key = r_id
                 AND state <> 'deleted';
            ELSE
              r_row_id := 'rule_ms_' || substr(encode(sha256(convert_to(rec.repo_id || ':' || r_id, 'UTF8')), 'hex'), 1, 16);
              INSERT INTO project_event_triggers (
                id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
                script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
                standing_rule_id, stop_on_match,
                creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
                grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
              ) VALUES (
                r_row_id, rec.tenant_id, rec.repo_id, r_id, r_event, r_action_mode, r_tier,
                0, 'auto_apply', 200 + rule_idx, 'migrated_standing', NULL, r_id, true,
                'system', 'system', 'system', 'system', NULL, 0, '{}',
                r_spec::text, 1, r_state, NULL, NULL, now_ms, now_ms
              )
              ON CONFLICT (id) DO UPDATE SET
                event_type = EXCLUDED.event_type,
                action_mode = EXCLUDED.action_mode,
                github_write_tier = EXCLUDED.github_write_tier,
                priority = EXCLUDED.priority,
                spec = EXCLUDED.spec,
                state = EXCLUDED.state,
                updated_at = now_ms;
            END IF;
            rule_idx := rule_idx + 1;
          END IF;
        END LOOP;

        -- Any built-in standing rule omitted from an explicit saved `manager_rules` snapshot is marked
        -- `standing_bypass = true` so those events still flow to Object Manager AI without flipping policies.review_*.
        FOREACH b_key IN ARRAY ARRAY['issue-opened', 'pull-request-opened', 'pull-request-push', 'issue-update', 'pull-request-update']
        LOOP
          IF NOT (b_key = ANY(present_builtins)) THEN
            UPDATE project_event_triggers
               SET spec = (spec::jsonb || jsonb_build_object('standing_bypass', true, 'standing_revision', latest_rev))::text,
                   updated_at = now_ms
             WHERE project_id = rec.repo_id
               AND builtin_key = b_key
               AND state <> 'deleted';
          END IF;
        END LOOP;
      END IF;
    END IF;
  END LOOP;
END $$;

-- 4. 0-LLM Offline Rule Suggestions table (`automation_rule_suggestions`).
CREATE TABLE IF NOT EXISTS automation_rule_suggestions (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pattern_fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'adopted', 'dismissed', 'expired')),
  event_type text NOT NULL,
  pattern_json text NOT NULL DEFAULT '{}',
  decision_kind text NOT NULL CHECK (decision_kind IN ('ignore', 'create', 'continue', 'continue_active', 'continue_or_create')),
  suggested_role text,
  suggested_writes_json text NOT NULL DEFAULT '[]',
  suggested_permissions_json text NOT NULL DEFAULT '{"github_write_tier":"none","capabilities":[]}',
  candidate_rule_json text NOT NULL,
  window_days integer NOT NULL CHECK (window_days >= 1 AND window_days <= 30),
  configured_retention_days integer,
  window_start_at timestamptz NOT NULL,
  window_end_at timestamptz NOT NULL,
  total_matches integer NOT NULL CHECK (total_matches >= 1),
  consistent_matches integer NOT NULL CHECK (consistent_matches >= 1),
  consistency_ratio double precision NOT NULL CHECK (consistency_ratio >= 0 AND consistency_ratio <= 1),
  estimated_ai_calls_saved integer NOT NULL CHECK (estimated_ai_calls_saved >= 0),
  sample_events_json text NOT NULL DEFAULT '[]',
  config_snapshot_hash text NOT NULL,
  adopted_rule_id text REFERENCES project_event_triggers(id) ON DELETE SET NULL,
  adopted_by text,
  adopted_at timestamptz,
  dismissed_by text,
  dismissed_at timestamptz,
  dismiss_reason text,
  cooldown_until_ms bigint,
  expired_reason text,
  expired_at timestamptz,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_automation_rule_suggestions_project_status
  ON automation_rule_suggestions(project_id, status, updated_at_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_automation_rule_suggestions_fingerprint
  ON automation_rule_suggestions(project_id, pattern_fingerprint, status);

CREATE INDEX IF NOT EXISTS idx_automation_rule_suggestions_cooldown
  ON automation_rule_suggestions(project_id, pattern_fingerprint, cooldown_until_ms DESC)
  WHERE status = 'dismissed' AND cooldown_until_ms IS NOT NULL;

-- 5. Unified Rule Run Audit View (`automation_rule_runs_v`):
--    Unifies rule hits, skips, deterministic script runs, script failure fallbacks,
--    standing-rule matches, and AI dispatches without double counting linked `dispatch_event_id` rows.
CREATE OR REPLACE VIEW automation_rule_runs_v AS
SELECT
  r.id AS run_id,
  'automation_rule'::text AS source_kind,
  r.project_id AS project_id,
  r.trigger_id AS rule_id,
  t.name AS rule_name,
  t.rule_origin AS rule_origin,
  t.builtin_key AS builtin_key,
  t.standing_rule_id AS standing_rule_id,
  t.priority AS priority,
  r.event_type AS event_type,
  r.dedup_key AS dedup_key,
  r.delivery_id AS delivery_id,
  COALESCE(r.action_mode, t.action_mode) AS action_mode,
  r.status AS status,
  CASE
    WHEN r.status IN ('created', 'continued') THEN 'matched'
    WHEN r.status = 'script_done' THEN 'script_done'
    WHEN r.status = 'script_skipped' THEN 'skipped'
    WHEN r.status IN ('script_escalated', 'script_failed_fallback') THEN 'script_fallback'
    WHEN r.status = 'dispatched_ai' THEN 'dispatched_ai'
    WHEN r.status = 'ignored' THEN 'ignored'
    ELSE 'skipped'
  END AS outcome_category,
  r.reason AS reason,
  r.task_id AS task_id,
  r.dispatch_event_id AS dispatch_event_id,
  de.model AS model,
  de.decision AS dispatch_decision,
  r.script_decision AS script_decision,
  r.script_outcome AS script_outcome,
  r.script_revision AS script_revision,
  r.script_duration_ms AS script_duration_ms,
  r.script_error_code AS script_error_code,
  r.script_error_line AS script_error_line,
  de.object_type AS object_type,
  de.object_number AS object_number,
  r.facts_json AS facts_json,
  r.created_at_ms AS created_at_ms,
  r.created_at AS created_at
FROM project_event_trigger_runs r
LEFT JOIN project_event_triggers t ON t.id = r.trigger_id
LEFT JOIN dispatch_events de ON de.id = r.dispatch_event_id
UNION ALL
SELECT
  'de:' || d.id AS run_id,
  CASE
    WHEN d.state = 'filtered' THEN 'filtered'
    WHEN d.rule IS NOT NULL THEN 'standing_rule'
    ELSE 'dispatch_ai'
  END AS source_kind,
  d.repository_id AS project_id,
  CASE
    WHEN d.rule IS NOT NULL AND left(d.rule, 1) = '{' THEN (d.rule::jsonb ->> 'id')
    ELSE NULL
  END AS rule_id,
  CASE
    WHEN d.rule IS NOT NULL AND left(d.rule, 1) = '{' THEN (d.rule::jsonb ->> 'id')
    ELSE NULL
  END AS rule_name,
  CASE
    WHEN d.rule IS NOT NULL THEN 'migrated_standing'
    ELSE NULL
  END AS rule_origin,
  NULL::text AS builtin_key,
  CASE
    WHEN d.rule IS NOT NULL AND left(d.rule, 1) = '{' THEN (d.rule::jsonb ->> 'id')
    ELSE NULL
  END AS standing_rule_id,
  NULL::integer AS priority,
  d.type AS event_type,
  d.event_key AS dedup_key,
  d.delivery_id AS delivery_id,
  CASE
    WHEN d.state = 'filtered' THEN 'ignore'
    WHEN d.rule IS NOT NULL AND d.decision = 'ignore' THEN 'ignore'
    WHEN d.rule IS NOT NULL THEN 'task'
    ELSE 'dispatch_ai'
  END AS action_mode,
  CASE
    WHEN d.state = 'decided' THEN COALESCE(d.decision, 'decided')
    ELSE d.state
  END AS status,
  CASE
    WHEN d.state = 'filtered' THEN 'skipped'
    WHEN d.state = 'failed' THEN 'failed'
    WHEN d.state IN ('pending', 'dispatching') THEN 'dispatched_ai'
    WHEN d.rule IS NOT NULL AND d.decision = 'ignore' THEN 'ignored'
    WHEN d.rule IS NOT NULL THEN 'matched'
    WHEN d.decision = 'ignore' THEN 'dispatched_ai'
    ELSE 'dispatched_ai'
  END AS outcome_category,
  d.reason AS reason,
  CASE
    WHEN d.result IS NOT NULL AND left(d.result, 1) = '{' THEN COALESCE(
      NULLIF(d.result::jsonb -> 'created' ->> 0, ''),
      NULLIF(d.result::jsonb -> 'continued' ->> 0, '')
    )
    ELSE NULL
  END AS task_id,
  d.id AS dispatch_event_id,
  d.model AS model,
  d.decision AS dispatch_decision,
  NULL::text AS script_decision,
  NULL::text AS script_outcome,
  NULL::integer AS script_revision,
  NULL::integer AS script_duration_ms,
  NULL::text AS script_error_code,
  NULL::integer AS script_error_line,
  d.object_type AS object_type,
  d.object_number AS object_number,
  d.facts AS facts_json,
  CASE
    WHEN d.created_at ~ '^\d{4}-\d{2}-\d{2}T' THEN (extract(epoch FROM (d.created_at::timestamptz)) * 1000)::bigint
    ELSE 0
  END AS created_at_ms,
  CASE
    WHEN d.created_at ~ '^\d{4}-\d{2}-\d{2}T' THEN d.created_at::timestamptz
    ELSE now()
  END AS created_at
FROM dispatch_events d
WHERE NOT EXISTS (
  SELECT 1 FROM project_event_trigger_runs r WHERE r.dispatch_event_id = d.id
);
