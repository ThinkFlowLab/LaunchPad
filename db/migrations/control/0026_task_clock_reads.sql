-- The reads of projects, roles, management, Agent and GitHub that left their SQLite copies (design/postgresql W11e).
--
-- Every 30 s the task engine checks whether some task's run clock is running (active_since IS NOT NULL) and then
-- checkpoints those tasks. SQLite read that from its task_metrics copy; in PostgreSQL the clock is on tasks, where only
-- the few running tasks have it set.
CREATE INDEX tasks_clock_running ON tasks (id) WHERE active_since IS NOT NULL;
