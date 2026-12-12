-- Compute nodes, project placement and volumes, assistant placements, project computers and their operations, SSH
-- targets and assistant homes (design/postgresql W9c). Columns keep the names, integer millisecond times, ISO text
-- times, 0/1 flags and JSON text they had in SQLite, so the SQLite copies (keyed by `mirror_version`, removed with
-- SQLite in W11) and the import need no conversion.

CREATE TABLE compute_nodes (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('local','remote')),
  driver text NOT NULL DEFAULT 'docker' CHECK (driver IN ('docker','host','relay')),
  os text NOT NULL DEFAULT 'linux',
  arch text NOT NULL DEFAULT 'amd64',
  labels text NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','online','draining','offline','revoked')),
  transport text NOT NULL DEFAULT 'websocket' CHECK (transport IN ('local','websocket','long_poll','direct')),
  direct_url text,
  protocol_version integer,
  agent_version text,
  auth_type text NOT NULL DEFAULT 'pairing_token' CHECK (auth_type IN ('local','pairing_token','public_key')),
  credential_hash text,
  public_key text,
  pairing_expires_at bigint,
  paired_at text,
  last_heartbeat_at text,
  metrics text NOT NULL DEFAULT '{}',
  drain_requested_at text,
  drain_timeout_ms bigint,
  drained_at text,
  revoked_at text,
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX compute_nodes_status ON compute_nodes (status, kind);

CREATE TABLE compute_node_sessions (
  id text PRIMARY KEY,
  node_id text NOT NULL REFERENCES compute_nodes (id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  transport text NOT NULL DEFAULT 'websocket',
  expires_at bigint NOT NULL,
  revoked_at bigint,
  created_at text NOT NULL,
  last_seen_at text NOT NULL
);
CREATE INDEX compute_node_sessions_node ON compute_node_sessions (node_id, revoked_at, expires_at);

-- Nonces of node assertions already exchanged for a session, kept while an assertion could still pass the clock-skew
-- check: an assertion opens one session, whichever control plane it reaches. No SQLite copy.
CREATE TABLE compute_node_assertions (
  node_id text NOT NULL REFERENCES compute_nodes (id) ON DELETE CASCADE,
  nonce text NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (node_id, nonce)
);
CREATE INDEX compute_node_assertions_expiry ON compute_node_assertions (expires_at);

CREATE TABLE repository_node_bindings (
  repository_id text PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  node_id text NOT NULL DEFAULT 'local' REFERENCES compute_nodes (id),
  target_node_id text REFERENCES compute_nodes (id),
  previous_node_id text REFERENCES compute_nodes (id),
  label_selector text NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('bound','active','draining','offline','rebinding')),
  binding_epoch integer NOT NULL DEFAULT 1,
  notes_node_id text NOT NULL DEFAULT 'local',
  updated_at text NOT NULL
);
CREATE INDEX repository_node_bindings_node ON repository_node_bindings (node_id, state);

-- A volume row may name a project that is gone (a reclaim still owed on a node), so it has no foreign key.
CREATE TABLE repository_node_volumes (
  repository_id text NOT NULL,
  node_id text NOT NULL,
  volume_kind text NOT NULL CHECK (volume_kind IN ('notes','workspace')),
  volume_name text NOT NULL,
  created_at text,
  reclaim_pending integer NOT NULL DEFAULT 0,
  updated_at text NOT NULL,
  PRIMARY KEY (repository_id, node_id, volume_kind)
);
CREATE INDEX repository_node_volumes_reclaim ON repository_node_volumes (reclaim_pending, node_id);

CREATE TABLE assistant_placements (
  owner text PRIMARY KEY,
  node_id text NOT NULL REFERENCES compute_nodes (id),
  epoch integer NOT NULL DEFAULT 1,
  generation integer NOT NULL DEFAULT 1,
  turn text,
  state text NOT NULL DEFAULT 'idle' CHECK (state IN ('acquiring','busy','idle','migrating','releasing')),
  lease_expires_at bigint NOT NULL DEFAULT 0,
  affinity_until bigint NOT NULL DEFAULT 0,
  updated_at text NOT NULL
);
CREATE INDEX assistant_placements_node ON assistant_placements (node_id, state, lease_expires_at);

CREATE TABLE assistant_placement_turns (
  owner text NOT NULL REFERENCES assistant_placements (owner) ON DELETE CASCADE,
  turn text NOT NULL,
  state text NOT NULL CHECK (state IN ('acquiring','busy')),
  lease_expires_at bigint NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (owner, turn)
);
CREATE INDEX assistant_placement_turns_owner_exp ON assistant_placement_turns (owner, lease_expires_at);

CREATE TABLE project_environments (
  repository_id text PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  generation integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'provisioning',
  desired text NOT NULL DEFAULT 'ready',
  error text,
  started_at text,
  revision bigint NOT NULL DEFAULT 0,
  toolchain_pending integer NOT NULL DEFAULT 0
);

CREATE TABLE environment_operations (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  action text NOT NULL,
  input text NOT NULL,
  state text NOT NULL,
  result text
);
-- Claims and the reconcile pass look for a project's pending operation under the project lock.
CREATE INDEX environment_operations_pending ON environment_operations (repository_id) WHERE state = 'pending';

CREATE TABLE environment_operation_nodes (
  operation_id text PRIMARY KEY REFERENCES environment_operations (id) ON DELETE CASCADE,
  node_id text NOT NULL DEFAULT 'local',
  binding_epoch integer NOT NULL DEFAULT 1
);

CREATE TABLE ssh_targets (
  id text PRIMARY KEY,
  owner_project text REFERENCES repositories (id) ON DELETE CASCADE,
  alias text NOT NULL,
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username text NOT NULL,
  host_key_sha256 text NOT NULL,
  auth text NOT NULL CHECK (auth IN ('key','password')),
  sealed text NOT NULL,
  route text NOT NULL DEFAULT 'tunnel' CHECK (route IN ('direct','proxy_jump','tunnel')),
  jump_id text REFERENCES ssh_targets (id),
  allowed_roles text NOT NULL DEFAULT '[]',
  allow_untrusted_pr integer NOT NULL DEFAULT 0 CHECK (allow_untrusted_pr IN (0,1)),
  public_key text,
  relay_node text,
  jump_host text,
  jump_port integer CHECK (jump_port IS NULL OR jump_port BETWEEN 1 AND 65535),
  jump_username text,
  jump_host_key_sha256 text,
  verified integer NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  verified_at text,
  CHECK ((route = 'proxy_jump') = (jump_id IS NOT NULL)),
  CHECK ((auth = 'key') = (public_key IS NOT NULL)),
  CHECK (relay_node IS NULL OR route = 'tunnel')
);
-- SQLite compared aliases with COLLATE NOCASE.
CREATE UNIQUE INDEX ssh_target_alias ON ssh_targets (coalesce(owner_project, ''), lower(alias));
CREATE UNIQUE INDEX ssh_target_public_key ON ssh_targets (public_key) WHERE public_key IS NOT NULL;

CREATE TABLE ssh_target_projects (
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  target_id text NOT NULL REFERENCES ssh_targets (id) ON DELETE CASCADE,
  PRIMARY KEY (repository_id, target_id)
);

CREATE TABLE assistant_homes (
  owner text PRIMARY KEY,
  kind text NOT NULL,
  subject text NOT NULL,
  tenant text NOT NULL,
  generation integer NOT NULL,
  binding_id text,
  service_role_id text,
  repositories text NOT NULL,
  bytes bigint,
  files bigint,
  measured_at bigint,
  over_limit integer NOT NULL DEFAULT 0,
  active_at bigint NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE assistant_home_sealed (
  owner text NOT NULL,
  generation integer NOT NULL,
  sealed_at bigint NOT NULL,
  reason text NOT NULL,
  bytes bigint,
  PRIMARY KEY (owner, generation)
);

-- The SQLite copies follow every table by row version.
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['compute_nodes','compute_node_sessions','repository_node_bindings','repository_node_volumes',
    'assistant_placements','assistant_placement_turns','project_environments','environment_operations','environment_operation_nodes',
    'ssh_targets','ssh_target_projects','assistant_homes','assistant_home_sealed']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN mirror_version bigint NOT NULL DEFAULT 0', relation);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mirror_version_bump()',
      relation || '_mirror_version', relation);
  END LOOP;
END $$;
