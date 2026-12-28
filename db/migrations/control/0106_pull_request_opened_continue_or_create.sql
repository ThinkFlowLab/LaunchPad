-- Upgrade existing built-in `pull-request-opened` automation rules from `create` to `continue_or_create`
-- so PR `ready_for_review` events continue an existing review task (preserving Pi sessions and incremental
-- `changed_since` diffs) instead of spawning a fresh round=1 full review.
-- Idempotent: only updates non-deleted built-in `pull-request-opened` task rows whose persisted
-- `spec.dispatch_action` is still `'create'`; rows manually customized to another action/mode stay untouched.

UPDATE project_event_triggers
   SET spec = (
         CASE
           WHEN (spec::jsonb ->> 'reason') = '常设规则：新 PR 交由 Manager 团队检视。'
           THEN spec::jsonb || jsonb_build_object(
                  'dispatch_action', 'continue_or_create',
                  'reason', '常设规则：PR 打开或转为 Ready 时续接已有检视，否则交由 Manager 团队检视当前 head。'
                )
           ELSE spec::jsonb || jsonb_build_object('dispatch_action', 'continue_or_create')
         END
       )::text,
       revision = revision + 1,
       updated_at = (extract(epoch FROM now()) * 1000)::bigint
 WHERE builtin_key = 'pull-request-opened'
   AND state <> 'deleted'
   AND action_mode = 'task'
   AND pg_input_is_valid(spec, 'jsonb')
   AND (spec::jsonb ->> 'dispatch_action') = 'create';
