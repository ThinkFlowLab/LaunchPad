-- Decision items (#55, slice 2): the durable projection of what a project is waiting for a person to decide, who each
-- item is routed to, and what happened to it. A decision is never answered here: `POST /api/tasks/:id/respond-decision`
-- stays the business write, and a successful answer resolves the item in that same transaction.
--
-- A read materializes nothing: no GET writes a row and none calls GitHub. The projection is kept by the sync worker
-- (src/decisions/projection.ts), which the dirty marks below ask to run; every mark is part of the transaction that
-- changed the source, so a committed change is never lost, and the five-minute sweep only compensates for what a mark
-- could not see. Times are timestamptz, ids are the platform's random text ids, revisions are bigint (decimal strings
-- on the wire). Nothing here is a capability: `scoped_grants` stays the authority, and routing only explains.

-- One item per decision a source asks for. `source_key` is the stable source id (`issue:<repository_id>:<number>`,
-- `pr:<repository_id>:<number>`, `task:<task_id>`); a source has at most one item that is not terminal, and a new
-- question about the same source is the next `generation` rather than a revival of the old one.
-- `status` holds the lifecycle; `overdue` is derived on every read from `due_at` (now() >= due_at), so nothing has to
-- write a row to say an item is late, and being late never approves anything.
CREATE TABLE decision_items (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  source_key text NOT NULL,
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  source_fingerprint text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('issue', 'pr', 'task')),
  object_number bigint CHECK (object_number IS NULL OR object_number > 0),
  task_id text REFERENCES tasks (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'overdue', 'resolved', 'superseded', 'closed', 'expired')),
  priority text NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  route_epoch bigint NOT NULL DEFAULT 1,
  escalation_level integer NOT NULL DEFAULT 0 CHECK (escalation_level >= 0),
  architecture_required boolean NOT NULL DEFAULT false,
  component_override jsonb,
  resolved_at timestamptz,
  terminal_reason text,
  UNIQUE (repository_id, source_key, generation),
  UNIQUE (id, repository_id)                  -- so a component link can only point at an item of its own project
);
CREATE UNIQUE INDEX decision_items_live_source ON decision_items (repository_id, source_key)
  WHERE status IN ('active', 'overdue');
-- The project backlog and the personal queue both read newest first, then by id.
CREATE INDEX decision_items_project_recent ON decision_items (repository_id, first_seen_at DESC, id DESC);
CREATE INDEX decision_items_task ON decision_items (task_id) WHERE task_id IS NOT NULL;

-- The components an item belongs to, as the project's rules matched its persisted facts.
CREATE TABLE decision_item_components (
  item_id text NOT NULL,
  repository_id text NOT NULL,
  component_id text NOT NULL,
  PRIMARY KEY (item_id, component_id),
  FOREIGN KEY (item_id, repository_id) REFERENCES decision_items (id, repository_id) ON DELETE CASCADE,
  FOREIGN KEY (component_id, repository_id) REFERENCES project_components (id, repository_id)
);

-- Who an item is routed to now, and who it was routed to before: a reroute ends a row, it never rewrites one. Several
-- people of one layer share the item; one answer ends every live row. `unassigned` is no row at all.
CREATE TABLE decision_assignments (
  id text PRIMARY KEY,
  item_id text NOT NULL REFERENCES decision_items (id) ON DELETE CASCADE,
  principal_id text NOT NULL REFERENCES principals (id),
  route_epoch bigint NOT NULL DEFAULT 1,
  reason_code text NOT NULL CHECK (reason_code IN ('explicit_assignee', 'component_se', 'architect', 'owner_fallback')),
  assigned_by text REFERENCES principals (id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  ended_reason text
);
CREATE UNIQUE INDEX decision_assignments_live ON decision_assignments (item_id, principal_id) WHERE ended_at IS NULL;
CREATE INDEX decision_assignments_live_principal ON decision_assignments (principal_id, item_id) WHERE ended_at IS NULL;
CREATE INDEX decision_assignments_item ON decision_assignments (item_id, assigned_at DESC, id DESC);

-- What happened to an item, in order: enumerated reasons, ids and versions only, never a copy of the decision itself.
CREATE TABLE decision_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id text NOT NULL REFERENCES decision_items (id) ON DELETE CASCADE,
  kind text NOT NULL,
  actor_id text REFERENCES principals (id),
  at timestamptz NOT NULL DEFAULT now(),
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX decision_events_item ON decision_events (item_id, seq);

-- The durable dirty signal of a project, merged: one row per project, its lease, and when it may be attempted again.
CREATE TABLE decision_sync_jobs (
  repository_id text PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  dirty_revision bigint NOT NULL DEFAULT 0,
  processed_revision bigint NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  lease text,
  lease_until timestamptz,
  last_error text
);
CREATE INDEX decision_sync_jobs_pending ON decision_sync_jobs (next_attempt) WHERE dirty_revision > processed_revision;

-- Marks one project as needing a new snapshot. A project that is being deleted marks nothing.
CREATE FUNCTION decision_mark_dirty(repo text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO decision_sync_jobs (repository_id, dirty_revision, next_attempt)
  SELECT r.id, 1, now() FROM repositories r WHERE r.id = repo
  ON CONFLICT (repository_id) DO UPDATE
    SET dirty_revision = decision_sync_jobs.dirty_revision + 1, next_attempt = now();
$$;

-- Marks every project a grant of this scope can reach: the project itself, else the tenant's projects, else all of them.
-- The rows are written in id order, so two marks that overlap (a login while a sweep runs, two control planes starting)
-- take the `decision_sync_jobs` rows in the same order and never deadlock on them.
CREATE FUNCTION decision_mark_scope_dirty(tenant text, project text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO decision_sync_jobs (repository_id, dirty_revision, next_attempt)
  SELECT r.id, 1, now() FROM repositories r
  WHERE (project IS NOT NULL AND r.id = project)
    OR (project IS NULL AND (tenant IS NULL OR r.tenant_id = tenant))
  ORDER BY r.id
  ON CONFLICT (repository_id) DO UPDATE
    SET dirty_revision = decision_sync_jobs.dirty_revision + 1, next_attempt = now();
$$;

-- Every mark below is a deferred constraint trigger: it runs when the transaction that changed the source commits, so
-- the row of `decision_sync_jobs` it locks is held for a moment at the end, after every other lock of the transaction
-- is taken. Two transactions of one project can therefore never deadlock on the mark, whatever order they touch tasks,
-- objects and grants in.

-- A task may start, change or stop waiting for a decision: its status is part of every source.
CREATE FUNCTION decision_tasks_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM decision_mark_dirty(OLD.repository_id);
  ELSE PERFORM decision_mark_dirty(NEW.repository_id);
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_tasks_insert AFTER INSERT ON tasks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION decision_tasks_dirty();
CREATE CONSTRAINT TRIGGER decision_tasks_status AFTER UPDATE OF status ON tasks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION decision_tasks_dirty();
CREATE CONSTRAINT TRIGGER decision_tasks_delete AFTER DELETE ON tasks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION decision_tasks_dirty();

-- What a task asks is kept in its record: a new question or a new revision of it is a new decision, even when the task
-- stays in the same status. Only those two columns are read by a source's fingerprint, so only they mark a project.
CREATE FUNCTION decision_task_records_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  project text;
BEGIN
  IF TG_OP = 'DELETE' THEN SELECT repository_id INTO project FROM tasks WHERE id = OLD.task_id;
  ELSE SELECT repository_id INTO project FROM tasks WHERE id = NEW.task_id;
  END IF;
  IF project IS NOT NULL THEN PERFORM decision_mark_dirty(project); END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_task_records_created AFTER INSERT OR DELETE ON task_records DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION decision_task_records_dirty();
CREATE CONSTRAINT TRIGGER decision_task_records_changed AFTER UPDATE OF revision, acceptance ON task_records DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision OR OLD.acceptance IS DISTINCT FROM NEW.acceptance)
  EXECUTE FUNCTION decision_task_records_dirty();

-- An object that appears, closes or reopens changes which decisions exist.
CREATE FUNCTION decision_objects_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM decision_mark_dirty(NEW.repository_id);
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_objects_insert AFTER INSERT ON board_objects DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION decision_objects_dirty();
CREATE CONSTRAINT TRIGGER decision_objects_state AFTER UPDATE OF github_state ON board_objects DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.github_state IS DISTINCT FROM NEW.github_state) EXECUTE FUNCTION decision_objects_dirty();

-- Components and responsibilities route decisions; archiving a component and revoking a responsibility included.
CREATE FUNCTION decision_configuration_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM decision_mark_dirty(OLD.repository_id);
  ELSE
    PERFORM decision_mark_dirty(NEW.repository_id);
    IF TG_OP = 'UPDATE' AND OLD.repository_id IS DISTINCT FROM NEW.repository_id THEN PERFORM decision_mark_dirty(OLD.repository_id); END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_components_changed AFTER INSERT OR UPDATE OR DELETE ON project_components
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_configuration_dirty();
CREATE CONSTRAINT TRIGGER decision_responsibilities_changed AFTER INSERT OR UPDATE OR DELETE ON project_responsibilities
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_configuration_dirty();

-- Authority decides who may be routed to and who may still see an item. A grant counts when it is created, revoked,
-- expires, changes what it grants or where; refreshing its verification time or its evidence changes nothing.
CREATE FUNCTION decision_grants_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM decision_mark_scope_dirty(OLD.tenant_id, OLD.project_id);
  ELSE
    PERFORM decision_mark_scope_dirty(NEW.tenant_id, NEW.project_id);
    IF TG_OP = 'UPDATE' AND (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.project_id IS DISTINCT FROM NEW.project_id)
      THEN PERFORM decision_mark_scope_dirty(OLD.tenant_id, OLD.project_id);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_grants_created AFTER INSERT OR DELETE ON scoped_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_grants_dirty();
CREATE CONSTRAINT TRIGGER decision_grants_changed AFTER UPDATE ON scoped_grants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.capabilities IS DISTINCT FROM NEW.capabilities OR OLD.principal_id IS DISTINCT FROM NEW.principal_id
    OR OLD.scope IS DISTINCT FROM NEW.scope OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
    OR OLD.project_id IS DISTINCT FROM NEW.project_id OR OLD.installation_revision IS DISTINCT FROM NEW.installation_revision)
  EXECUTE FUNCTION decision_grants_dirty();

-- What a grant is worth also depends on the account behind it, on the GitHub proof of its holder, on the installation
-- that derived it and on the organization it belongs to: any of them can take the right to be routed to away.
CREATE FUNCTION decision_authority_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM decision_mark_scope_dirty(NULL, NULL);
  RETURN NULL;
END
$$;
-- A trigger's WHEN clause cannot read TG_OP, so a delete and an update are two triggers of the same function.
CREATE CONSTRAINT TRIGGER decision_principals_active AFTER UPDATE OF active ON principals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active)
  EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_principals_deleted AFTER DELETE ON principals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_users_active AFTER UPDATE OF active ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active)
  EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_users_deleted AFTER DELETE ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_identities_status AFTER INSERT OR DELETE ON external_identities
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_identities_changed AFTER UPDATE OF status ON external_identities
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_installations_changed AFTER INSERT OR DELETE ON github_installations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_installations_state AFTER UPDATE OF status, scope_pending, revision ON github_installations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.scope_pending IS DISTINCT FROM NEW.scope_pending OR OLD.revision IS DISTINCT FROM NEW.revision)
  EXECUTE FUNCTION decision_authority_dirty();
CREATE CONSTRAINT TRIGGER decision_tenants_changed AFTER UPDATE OR DELETE ON tenants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_authority_dirty();

-- Whether an installation currently includes a repository, and which organization a project belongs to.
CREATE FUNCTION decision_repository_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM decision_mark_dirty(OLD.repository_id);
  ELSE
    PERFORM decision_mark_dirty(NEW.repository_id);
    IF TG_OP = 'UPDATE' AND OLD.repository_id IS DISTINCT FROM NEW.repository_id THEN PERFORM decision_mark_dirty(OLD.repository_id); END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_presence_created AFTER INSERT OR DELETE ON installation_repositories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION decision_repository_dirty();
CREATE CONSTRAINT TRIGGER decision_presence_changed AFTER UPDATE OF present ON installation_repositories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.present IS DISTINCT FROM NEW.present)
  EXECUTE FUNCTION decision_repository_dirty();

CREATE FUNCTION decision_project_tenant_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM decision_mark_dirty(OLD.id);
  PERFORM decision_mark_dirty(NEW.id);
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER decision_project_tenant AFTER UPDATE OF tenant_id ON repositories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id)
  EXECUTE FUNCTION decision_project_tenant_dirty();
