-- Imported history from the memory store that preceded project notes. Runtime writes notes and the migration ledger,
-- while these records let old evidence references keep resolving and unfinished notes migrations retry safely.
CREATE TABLE project_memories (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  fact_key text NOT NULL,
  revision integer NOT NULL,
  data text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX project_memories_repository ON project_memories(repository_id, fact_key, id);

CREATE TABLE project_memory_versions (
  memory_id text NOT NULL REFERENCES project_memories(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  data text NOT NULL,
  actor text NOT NULL,
  reason text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(memory_id, revision)
);
