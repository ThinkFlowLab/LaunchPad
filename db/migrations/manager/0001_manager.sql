-- The manager's state (design/postgresql W10): project computers, their resources and runner-call ledger, settings,
-- the last work volume scans, the index of the runner-call trajectory files with their totals, and the precompiled
-- images. The bodies of runner calls stay in the trajectory files under the manager's data volume; rows keep refs.
-- No foreign keys: a project registered again deletes its old rows explicitly (manager/projects.mjs register).

CREATE TABLE projects (
  repository_id text PRIMARY KEY,
  generation integer NOT NULL,
  state text NOT NULL CHECK (state IN ('provisioning','recovering','resetting','ready','busy','stopped','deleted','failed','reset_failed')),
  desired text NOT NULL CHECK (desired IN ('ready','stopped','deleted')),
  error text,
  -- Docker's State.StartedAt of the current container, verbatim (nanoseconds): compared with the container's own value.
  started_at text,
  -- Bumped by every state change; the control plane orders its reads of a project by it.
  revision bigint NOT NULL DEFAULT 0,
  -- The values the project set itself (resources, egress, packages, env, setup script), and which keys the last
  -- configure sent.
  spec jsonb,
  spec_revision integer NOT NULL DEFAULT 0,
  configured_keys jsonb,
  -- The last precompiled image build and setup script run, as the console shows them.
  build jsonb,
  setup jsonb,
  -- The resources the current container was created with, so a changed default shows as pending.
  applied jsonb,
  -- How many runner calls may share the computer.
  parallel integer NOT NULL DEFAULT 1,
  -- A committed deletion whose notes volume could not be removed owes that cleanup (#774).
  notes_purge boolean NOT NULL DEFAULT false,
  -- The project tools revision wanted, and the one the current container mounted (#1322).
  tools_revision integer,
  applied_tools_revision integer,
  -- Whether the current container mounted the project's skills read-only (#1359).
  applied_skills_mounted boolean NOT NULL DEFAULT false
);

-- The approved or precompiled image of each generation's computer.
CREATE TABLE resources (
  repository_id text NOT NULL,
  generation integer NOT NULL,
  image text NOT NULL,
  PRIMARY KEY (repository_id, generation)
);

-- One row per recorded runner call or lifecycle action, so a call repeated with the same id replays its result instead
-- of running again. The input and result are lines of a trajectory file; the row keeps the input's header and hash and
-- the refs "<file>:<offset>:<length>:<sha256>".
CREATE TABLE operations (
  id text PRIMARY KEY,
  repository_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('start','stop','reset','delete','execute','configure','refresh')),
  generation integer NOT NULL,
  input jsonb NOT NULL,
  input_sha256 text NOT NULL,
  input_ref text NOT NULL,
  state text NOT NULL CHECK (state IN ('running','completed','interrupted')),
  result_ref text,
  CHECK (state <> 'completed' OR result_ref IS NOT NULL)
);
-- The calls in flight: all that recovery and the trajectory expiry need from the ledger.
CREATE INDEX operations_running ON operations (repository_id) WHERE state = 'running';
CREATE INDEX operations_repository ON operations (repository_id);

-- The global defaults of computers, the global precompiled image and its build, Docker's disk usage, the trajectory
-- retention and expiry, and the assistant computer settings.
CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);

-- The last answer of each computer's work volume scan (#671).
CREATE TABLE computer_storage (
  repository_id text PRIMARY KEY,
  generation integer NOT NULL,
  scanned_at timestamptz NOT NULL,
  result jsonb NOT NULL
);

-- One entry per trajectory file: inserted when the file opens, updated once when it closes (its anchor: bytes, records,
-- the last line's hash, records and bytes per type) or when a later start seals it.
CREATE TABLE trajectory_files (
  id text PRIMARY KEY,
  repository_id text NOT NULL,
  workspace_id text,
  path text NOT NULL,
  created_at timestamptz NOT NULL,
  closed_at timestamptz,
  bytes bigint,
  records integer,
  last_sha256 text,
  counts jsonb,
  -- Retention by days (#671): expired_at: refs read as expired; deleted_at: the file is gone from disk.
  expired_at timestamptz,
  deleted_at timestamptz
);
-- Files left open by a stopped process, which the next start seals; few rows at any time.
CREATE INDEX trajectory_files_open ON trajectory_files (created_at) WHERE closed_at IS NULL;
-- Closed files that may still expire, in closed_at order.
CREATE INDEX trajectory_files_expiry ON trajectory_files (closed_at, id) WHERE expired_at IS NULL AND closed_at IS NOT NULL;
-- Expired files whose file is still to be removed.
CREATE INDEX trajectory_files_removal ON trajectory_files (expired_at) WHERE expired_at IS NOT NULL AND deleted_at IS NULL;

-- Totals per project for the storage page: kind 'files' counts closed files and their bytes, 'records:<type>' lines and
-- their bytes, 'expired' the files removed after their window. Changed in the transaction that closes, seals or expires
-- a file, so each file counts once.
CREATE TABLE trajectory_usage (
  repository_id text NOT NULL,
  kind text NOT NULL,
  count bigint NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, kind)
);

-- Precompiled image layers (global defaults, project overlay), content-addressed by image_key.
CREATE TABLE precompiled_images (
  image_key text PRIMARY KEY,
  tag text NOT NULL,
  kind text NOT NULL,
  parent_image_id text,
  base_image_id text NOT NULL,
  spec jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','building','cancelling','ready','failed','cancelled')),
  output text,
  size_bytes bigint,
  last_used_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  finished_at timestamptz
);
