-- Personal work is never picked up by the shared project scheduler. Revoking the
-- assigned token removes its access while leaving the owner's private record intact.
CREATE TABLE personal_agent_jobs (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  token_id text REFERENCES agent_api_tokens(id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('queued','running','completed','failed','cancelled')),
  revision integer NOT NULL DEFAULT 1,
  payload text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX personal_agent_jobs_owner ON personal_agent_jobs (principal_id, repository_id, updated_at DESC);
CREATE INDEX personal_agent_jobs_token ON personal_agent_jobs (token_id, repository_id, updated_at DESC);
CREATE INDEX personal_agent_jobs_project ON personal_agent_jobs (repository_id);
