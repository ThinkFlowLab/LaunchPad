-- Project responsibilities (#55, slice 1): the components a project is made of and who is responsible for what.
-- A responsibility routes and explains decisions; it never grants a capability (scoped_grants stays the authority), and
-- it never imports a GitHub assignee. Nobody is appointed here: a deployment starts with no Owner.
-- Times are timestamptz, ids are the platform's random text ids, revisions are bigint (decimal strings on the wire).

-- One row per project that configured anything: its row is locked to serialize every change of the tables below, and
-- its revision is what a writer sends back to prove it saw the configuration it replaces.
CREATE TABLE project_responsibility_sets (
  repository_id text PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A component: what an item belongs to, by GitHub label or by repository-relative POSIX path prefix. An archived
-- component keeps its row (history and old items keep pointing at it) but matches nothing and holds no SE.
CREATE TABLE project_components (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  name text NOT NULL,
  name_key text NOT NULL,                    -- the name folded without case, for the unique index below
  description text NOT NULL DEFAULT '',
  github_labels jsonb NOT NULL DEFAULT '[]'::jsonb,
  path_prefixes jsonb NOT NULL DEFAULT '[]'::jsonb,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, repository_id)                 -- so a responsibility can only point at a component of its own project
);
CREATE UNIQUE INDEX project_components_active_name ON project_components (repository_id, name_key) WHERE archived_at IS NULL;

-- Who holds which responsibility now, and who held it before: a revocation ends a row, it never rewrites one.
CREATE TABLE project_responsibilities (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  principal_id text NOT NULL REFERENCES principals (id),
  role text NOT NULL CHECK (role IN ('project_owner', 'architect', 'component_se')),
  component_id text,                         -- only a component_se names one
  assigned_by text NOT NULL REFERENCES principals (id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT project_responsibilities_component_role CHECK ((role = 'component_se') = (component_id IS NOT NULL)),
  FOREIGN KEY (component_id, repository_id) REFERENCES project_components (id, repository_id)
);
-- At most one Owner per project, one architect row per person, one SE row per person and component; all among the rows
-- that were not revoked.
CREATE UNIQUE INDEX project_responsibilities_active_owner ON project_responsibilities (repository_id)
  WHERE role = 'project_owner' AND revoked_at IS NULL;
CREATE UNIQUE INDEX project_responsibilities_active_architect ON project_responsibilities (repository_id, principal_id)
  WHERE role = 'architect' AND revoked_at IS NULL;
CREATE UNIQUE INDEX project_responsibilities_active_se ON project_responsibilities (repository_id, component_id, principal_id)
  WHERE role = 'component_se' AND revoked_at IS NULL;
CREATE INDEX project_responsibilities_active_project ON project_responsibilities (repository_id, role) WHERE revoked_at IS NULL;
