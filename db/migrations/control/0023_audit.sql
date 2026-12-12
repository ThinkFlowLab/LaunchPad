-- The audit and the last state the SQLite file still owned (design/postgresql W11a). Platform settings and the control
-- plane's own small state (job results, counters, markers) are rows of `settings` (0001); what is left here has a table
-- of its own.

-- Who did what to which resource. A row commits in the transaction of the change it records (src/storage/database.ts,
-- Store.audit). It outlives the users and repositories it names, so it references neither, and is kept without limit.
-- `seq` is the order rows were written in (SQLite's rowid before), for rows of the same time.
CREATE TABLE audit (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  user_id text NOT NULL,
  repository_id text,
  action text NOT NULL,
  resource_id text NOT NULL,
  created_at timestamptz NOT NULL
);
-- The console lists the newest rows, of every repository or of one; the notes reclaim looks rows up by action.
CREATE INDEX audit_created ON audit (created_at DESC, seq DESC);
CREATE INDEX audit_repository_created ON audit (repository_id, created_at DESC);
CREATE INDEX audit_action_repository ON audit (action, repository_id, created_at);

-- What the move of legacy project memories into the notes volume did with each memory (src/memory/migration.ts): the
-- memories themselves are old rows of the SQLite file, read only; a row here means one is done and never tried again.
CREATE TABLE project_memory_migrations (
  memory_id text PRIMARY KEY,
  repository_id text NOT NULL,
  note_path text,
  status text NOT NULL,
  migrated_at timestamptz NOT NULL
);
CREATE INDEX project_memory_migrations_repository ON project_memory_migrations (repository_id);
