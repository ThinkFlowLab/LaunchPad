-- A running task's guard state is kept in memory by the process that runs it (design/postgresql W2 §4.3,
-- src/tasks/guard-state.ts). A change of what the guard checks notifies channel `task` with the task's id, in the
-- transaction that makes it, so every process hears of it once it commits: the task row changed or went, its claim was
-- taken or released, a run lease was taken over, a run token was revoked. Notifications with the same payload in one
-- transaction are delivered once. A new task is nobody's running task yet, so inserts of `tasks` do not notify.

CREATE FUNCTION tasks_guard_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('task', OLD.id);
  RETURN NULL;
END $$;
CREATE TRIGGER tasks_guard_notify AFTER UPDATE OR DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_guard_notify();

CREATE FUNCTION task_rows_guard_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM pg_notify('task', OLD.task_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM pg_notify('task', NEW.task_id); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER task_claims_guard_notify AFTER INSERT OR UPDATE OR DELETE ON task_claims FOR EACH ROW EXECUTE FUNCTION task_rows_guard_notify();
CREATE TRIGGER role_run_leases_guard_notify AFTER INSERT OR UPDATE OR DELETE ON role_run_leases FOR EACH ROW EXECUTE FUNCTION task_rows_guard_notify();
-- A token's sliding expiry is extended by the process that holds it; only its revocation concerns the others.
CREATE TRIGGER role_run_tokens_guard_notify AFTER UPDATE OF revoked_at ON role_run_tokens FOR EACH ROW
  WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at) EXECUTE FUNCTION task_rows_guard_notify();
