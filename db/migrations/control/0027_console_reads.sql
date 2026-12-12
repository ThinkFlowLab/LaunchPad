-- The console's reads that left their SQLite copies (design/postgresql W11c). Neither index holds a column that a task
-- update changes without changing status (already in other task indexes), so neither costs a HOT update.
--
-- Each project's running and queued tasks (projectActivity: the project list, the installations page), counted among
-- the few tasks in those states instead of every task (at 200k tasks: 30-80 ms without the index, 1 ms with it).
CREATE INDEX tasks_activity ON tasks (repository_id, status)
  WHERE status IN ('running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready', 'queued');

-- The task list across every project (a super administrator's) pages by creation time, newest first: without the
-- index each page sorted every task (at 200k tasks: about 0.1 s, 1 ms with it). created_at never changes.
CREATE INDEX tasks_created ON tasks (created_at DESC, id DESC);
