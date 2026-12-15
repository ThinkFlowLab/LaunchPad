// The public board's tables, which lost their SQLite copies (design/postgresql W11f), as those copies had them, for tests
// written against them: copyGet/copyAll read them and `seed` writes them through TEMP tables (identity-copies.mjs). Times
// come back as the copies held them (ISO text, milliseconds), flags as 0/1.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => `"${column.split(/\s+/)[0]}"`).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const boardCopies = {
  public_board_consents: copy('public_board_consents', 'account_id TEXT NOT NULL,repository_id TEXT NOT NULL,PRIMARY KEY(account_id,repository_id)',
    'account_id, repository_id'),
  public_board_jobs: copy('public_board_jobs', `account_id TEXT NOT NULL,repository_id TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1,
    collected_generation INTEGER NOT NULL DEFAULT 0,active_path TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,last_collected_at INTEGER NOT NULL DEFAULT 0,dirty_scopes TEXT NOT NULL DEFAULT '',redaction_fingerprint TEXT,
    PRIMARY KEY(account_id,repository_id)`, 'account_id, repository_id'),
  public_board_settings: copy('public_board_settings', `repository_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL,
    enabled_explicit INTEGER NOT NULL DEFAULT 1,config_json TEXT NOT NULL DEFAULT '{}',revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT,
    updated_by TEXT`, 'repository_id'),
  public_board_extensions: copy('public_board_extensions', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,slug TEXT NOT NULL,title TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 100,enabled INTEGER NOT NULL DEFAULT 1,command TEXT NOT NULL DEFAULT '',output_dir TEXT,
    routing_mode TEXT NOT NULL DEFAULT 'static',revision INTEGER NOT NULL DEFAULT 1,triggers_json TEXT NOT NULL DEFAULT '{}',
    runtime_json TEXT NOT NULL DEFAULT '{}',next_scheduled_at INTEGER,pending_trigger_json TEXT,pending_trigger_at INTEGER,
    last_collected_at INTEGER,last_status TEXT,last_error TEXT,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,UNIQUE(repository_id,slug)`, 'id'),
  public_board_extension_runs: copy('public_board_extension_runs', `id TEXT PRIMARY KEY,extension_id TEXT NOT NULL,repository_id TEXT NOT NULL,
    mode TEXT NOT NULL,trigger_kind TEXT NOT NULL,trigger_ref TEXT,status TEXT NOT NULL,started_at INTEGER,finished_at INTEGER,duration_ms INTEGER,
    output_bytes INTEGER NOT NULL DEFAULT 0,output_files INTEGER NOT NULL DEFAULT 0,log_excerpt TEXT,preview_json TEXT,error_code TEXT,
    error_message TEXT,created_at TEXT NOT NULL`, 'id'),
};
