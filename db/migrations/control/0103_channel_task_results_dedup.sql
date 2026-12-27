-- Deduplicate task result callback rows emitted by channel_task_result_rows() and suppress
-- unrequested external GitHub auto-continuation callbacks for group-delegated tasks:
-- 1. Emit at most one row per task update even when a task matches multiple linkage tables.
-- 2. Once a group-delegated task (`channel_service_tasks`) has already completed at least one
--    callback report (`delivered` or `silent`), later terminal updates produced purely by
--    external GitHub auto-continuation (`task_history.type = 'task_continued'` with no newer
--    explicit `task.*` management command from that group) do not enqueue new rows.
-- 3. Skip inserting another untouched pending row when one already exists for this task
--    (e.g. back-to-back updates to status/result/error_code within the same transaction or
--    before the consumer claims it). Locking the untouched pending row FOR UPDATE serializes
--    against a concurrent consumer claim so an update racing with claim still inserts a fresh row.
CREATE OR REPLACE FUNCTION channel_task_result_rows() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  service_chat_id text;
  last_continued_at timestamptz;
  should_enqueue boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('channel_task_results', 0));

  SELECT s.chat_id INTO service_chat_id
    FROM channel_service_tasks s
   WHERE s.task_id = NEW.id;

  IF service_chat_id IS NOT NULL THEN
    should_enqueue := true;
    IF EXISTS (
      SELECT 1
        FROM channel_task_results r
       WHERE r.task_id = NEW.id
         AND r.state IN ('delivered', 'silent')
    ) THEN
      SELECT max(h.created_at) INTO last_continued_at
        FROM task_history h
       WHERE h.task_id = NEW.id
         AND h.type = 'task_continued';
      IF last_continued_at IS NOT NULL AND NOT EXISTS (
        SELECT 1
          FROM management_commands m
         WHERE m.channel = 'im'
           AND m.source_conversation = service_chat_id
           AND m.state IN ('pending', 'executing', 'succeeded')
           AND m.operation LIKE 'task.%'
           AND m.operation <> 'task.create'
           AND pg_input_is_valid(m.target, 'jsonb')
           AND m.target::jsonb ->> 'task_id' = NEW.id
           AND m.updated_at >= last_continued_at
      ) THEN
        should_enqueue := false;
      END IF;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM channel_personal_tasks WHERE task_id = NEW.id)
     OR EXISTS (SELECT 1 FROM task_origins o JOIN channel_chats c ON c.id = o.conversation_id WHERE o.task_id = NEW.id AND o.source_kind = 'role')
  THEN
    should_enqueue := true;
  END IF;

  IF NOT should_enqueue THEN
    RETURN NULL;
  END IF;

  PERFORM 1
    FROM channel_task_results
   WHERE task_id = NEW.id
     AND state = 'pending'
     AND attempts = 0
     AND next_attempt = 0
     AND last_error IS NULL
     AND outbox_id IS NULL
     AND turn_id IS NULL
     AND snapshot_key IS NULL
   ORDER BY id
   FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO channel_task_results (task_id) VALUES (NEW.id);
  END IF;
  RETURN NULL;
END $$;
