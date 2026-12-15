// The cluster tables, SSH targets and service roles, which lost their SQLite copies (design/postgresql W11e3), as those
// copies had them, for tests written against them: copyGet/copyAll read them and `seed` writes them through TEMP tables
// (identity-copies.mjs). Their PostgreSQL columns keep the SQLite shapes (W9c); times come back as the copies held them
// (ISO text, milliseconds), flags as 0/1. A seed refreshes the in-memory views that follow them (store.mjs).
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => `"${column.split(/\s+/)[0]}"`).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const clusterCopies = {
  compute_nodes: copy('compute_nodes', `id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,driver TEXT NOT NULL DEFAULT 'docker',
    os TEXT NOT NULL DEFAULT 'linux',arch TEXT NOT NULL DEFAULT 'amd64',labels TEXT NOT NULL DEFAULT '{}',status TEXT NOT NULL DEFAULT 'pending',
    transport TEXT NOT NULL DEFAULT 'websocket',direct_url TEXT,protocol_version INTEGER,agent_version TEXT,auth_type TEXT NOT NULL DEFAULT 'pairing_token',
    credential_hash TEXT,public_key TEXT,pairing_expires_at INTEGER,paired_at TEXT,last_heartbeat_at TEXT,metrics TEXT NOT NULL DEFAULT '{}',
    drain_requested_at TEXT,drain_timeout_ms INTEGER,drained_at TEXT,revoked_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL`, 'id'),
  repository_node_bindings: copy('repository_node_bindings', `repository_id TEXT PRIMARY KEY,node_id TEXT NOT NULL DEFAULT 'local',target_node_id TEXT,
    previous_node_id TEXT,label_selector TEXT NOT NULL DEFAULT '{}',state TEXT NOT NULL DEFAULT 'active',binding_epoch INTEGER NOT NULL DEFAULT 1,
    notes_node_id TEXT NOT NULL DEFAULT 'local',updated_at TEXT NOT NULL`, 'repository_id'),
  assistant_placements: copy('assistant_placements', `owner TEXT PRIMARY KEY,node_id TEXT NOT NULL,epoch INTEGER NOT NULL DEFAULT 1,
    generation INTEGER NOT NULL DEFAULT 1,turn TEXT,state TEXT NOT NULL DEFAULT 'idle',lease_expires_at INTEGER NOT NULL DEFAULT 0,
    affinity_until INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL`, 'owner'),
  assistant_homes: copy('assistant_homes', `owner TEXT PRIMARY KEY,kind TEXT NOT NULL,subject TEXT NOT NULL,tenant TEXT NOT NULL,generation INTEGER NOT NULL,
    binding_id TEXT,service_role_id TEXT,repositories TEXT NOT NULL,bytes INTEGER,files INTEGER,measured_at INTEGER,over_limit INTEGER NOT NULL DEFAULT 0,
    active_at INTEGER NOT NULL,created_at INTEGER NOT NULL`, 'owner'),
  assistant_home_sealed: copy('assistant_home_sealed', `owner TEXT NOT NULL,generation INTEGER NOT NULL,sealed_at INTEGER NOT NULL,reason TEXT NOT NULL,
    bytes INTEGER,PRIMARY KEY(owner,generation)`, 'owner, generation'),
  project_environments: copy('project_environments', `repository_id TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'provisioning',desired TEXT NOT NULL DEFAULT 'ready',error TEXT,started_at TEXT,revision INTEGER NOT NULL DEFAULT 0,
    toolchain_pending INTEGER NOT NULL DEFAULT 0`, 'repository_id'),
  environment_operations: copy('environment_operations', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,action TEXT NOT NULL,input TEXT NOT NULL,
    state TEXT NOT NULL,result TEXT`, 'id'),
  ssh_targets: copy('ssh_targets', `id TEXT PRIMARY KEY,owner_project TEXT,alias TEXT NOT NULL COLLATE NOCASE,host TEXT NOT NULL,port INTEGER NOT NULL,
    username TEXT NOT NULL,host_key_sha256 TEXT NOT NULL,auth TEXT NOT NULL,sealed TEXT NOT NULL,route TEXT NOT NULL DEFAULT 'tunnel',jump_id TEXT,
    allowed_roles TEXT NOT NULL DEFAULT '[]',allow_untrusted_pr INTEGER NOT NULL DEFAULT 0,public_key TEXT,relay_node TEXT,jump_host TEXT,jump_port INTEGER,
    jump_username TEXT,jump_host_key_sha256 TEXT,verified INTEGER NOT NULL DEFAULT 0,verified_at TEXT`, 'id'),
  ssh_target_projects: copy('ssh_target_projects', 'repository_id TEXT NOT NULL,target_id TEXT NOT NULL,PRIMARY KEY(repository_id,target_id)',
    'repository_id, target_id'),
  service_roles: copy('service_roles', `id TEXT PRIMARY KEY,builtin INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,name TEXT NOT NULL,
    responsibility TEXT NOT NULL DEFAULT '',prompt TEXT NOT NULL DEFAULT '',model_id TEXT,permissions TEXT,budget TEXT,revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL,harness TEXT NOT NULL DEFAULT 'pi',project_id TEXT,skill_bundle_ids TEXT,skill_ids TEXT`, 'id'),
};
