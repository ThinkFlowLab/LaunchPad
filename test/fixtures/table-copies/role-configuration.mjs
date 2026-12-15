// The role configuration, the skill library and the console specs, which lost their SQLite copies (design/postgresql
// W11e2), as those copies had them, for tests written against them: copyGet/copyAll read them and `seed` writes them
// through TEMP tables (identity-copies.mjs). Times come back as the copies held them (ISO text), flags as 0/1.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => `"${column.split(/\s+/)[0]}"`).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const roleConfigurationCopies = {
  role_config_heads: copy('role_config_heads', 'repository_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,follows_default INTEGER NOT NULL,config TEXT NOT NULL',
    'repository_id'),
  role_config_revisions: copy('role_config_revisions', `repository_id TEXT NOT NULL,revision INTEGER NOT NULL,config TEXT NOT NULL,hash TEXT NOT NULL,
    actor TEXT,created_at TEXT NOT NULL,PRIMARY KEY(repository_id,revision)`, 'repository_id, revision'),
  role_snapshots: copy('role_snapshots', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,role TEXT NOT NULL,config_revision INTEGER NOT NULL,
    role_revision INTEGER NOT NULL,snapshot TEXT NOT NULL,created_at TEXT NOT NULL`, 'id'),
  skill_bundle_revisions: copy('skill_bundle_revisions', `repository_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,source TEXT NOT NULL,
    files TEXT NOT NULL,content_hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(repository_id,id,revision)`, 'repository_id, id, revision'),
  skills: copy('skills', `id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,repository_id TEXT,slug TEXT NOT NULL,origin TEXT NOT NULL,name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',latest_version INTEGER NOT NULL DEFAULT 0,source_path TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    created_by TEXT,updated_by TEXT`, 'id'),
  skill_versions: copy('skill_versions', `skill_id TEXT NOT NULL,version INTEGER NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,files TEXT NOT NULL,file_count INTEGER NOT NULL,total_bytes INTEGER NOT NULL,source_meta TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,created_by TEXT,PRIMARY KEY(skill_id,version)`, 'skill_id, version'),
  computer_console_specs: copy('computer_console_specs', 'repository_id TEXT PRIMARY KEY,spec TEXT NOT NULL,spec_revision INTEGER NOT NULL DEFAULT 0',
    'repository_id'),
};
