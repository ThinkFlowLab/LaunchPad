// The last SQLite copies, dropped once their readers all read PostgreSQL (design/postgresql W12c, retireUnreadCopies):
// the registered projects, the task tables, the dispatch events, the deliveries, the models with their ledger, and the
// plans. They come back here as those copies had them, for tests written against them: copyGet/copyAll read them and
// `seed` writes them through TEMP tables (identity-copies.mjs). Each row is converted as its copy converted it (task
// times in milliseconds where SQLite kept them so, flags as 0/1, JSON as text). Parents come before their children, the
// order `seed` writes them in; the columns keep their old defaults, which a seeded row without them takes. Rows come in
// their insertion order where PostgreSQL keeps one (`seq`), else by time, so a test's `ORDER BY rowid` reads them as the
// copy had them.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';
import { oldRows } from '../../../dist/tasks/repo/shape.js';

const names = columns => columns.split(/,(?![^()]*\))/).map(column => column.trim())
  .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => column.split(/\s+/)[0]);
// `projection` overrides the selected expression of a column whose PostgreSQL shape differs; `convert` is the copy's own
// conversion of a PostgreSQL row.
const copy = (table, columns, order, { projection = {}, convert = mirrorRows } = {}) => ({
  columns,
  read: async pg => convert(await pg.unsafe(`SELECT ${names(columns).map(column => projection[column] ? `${projection[column]} AS "${column}"` : `"${column}"`).join(',')}
    FROM ${table} ORDER BY ${order}`)),
});
const task = (table, columns, order, projection) => copy(table, columns, order, { projection, convert: oldRows });

export const unreadCopies = {
  repositories: copy('repositories', 'id TEXT PRIMARY KEY,full_name TEXT NOT NULL COLLATE NOCASE UNIQUE,owner_id TEXT NOT NULL,account_id TEXT NOT NULL', 'id'),
  // `messages` was never copied (PostgreSQL has no such column); a seed may still name it.
  tasks: task('tasks', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,summary TEXT NOT NULL,unique_key TEXT,
    input TEXT NOT NULL DEFAULT '{}',result TEXT,phase TEXT NOT NULL DEFAULT 'prepare',object_number INTEGER,head_sha TEXT,source_task_id TEXT,
    source_delivery_id TEXT,generation INTEGER,workspace_id TEXT,messages TEXT,claim_token TEXT,error_code TEXT,attempt INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER NOT NULL DEFAULT 0,retry_count INTEGER NOT NULL DEFAULT 0,retry_error_code TEXT,retry_cycle_started_at INTEGER,
    created_at TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL DEFAULT '',wait_count INTEGER NOT NULL DEFAULT 0,rate_limit_bucket TEXT,
    review_update_cursor INTEGER NOT NULL DEFAULT 0,model_started INTEGER NOT NULL DEFAULT 0,publication_started INTEGER NOT NULL DEFAULT 0,
    workflow_id TEXT,priority TEXT NOT NULL DEFAULT 'P2' CHECK(priority IN ('P0','P1','P2','P3')),queue_seq INTEGER NOT NULL DEFAULT 0`,
  'created_at, queue_seq, id COLLATE "C"', { messages: 'NULL::text' }),
  task_records: task('task_records', `task_id TEXT PRIMARY KEY,contract TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,completed TEXT NOT NULL DEFAULT '[]',
    next_action TEXT,selections TEXT NOT NULL DEFAULT '[]',candidate TEXT,acceptance TEXT,pending TEXT,rounds INTEGER NOT NULL DEFAULT 0`, 'task_id COLLATE "C"'),
  task_claims: task('task_claims', 'task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,token TEXT NOT NULL,claimed_at TEXT NOT NULL', 'claimed_at, task_id COLLATE "C"'),
  task_origins: task('task_origins', `task_id TEXT PRIMARY KEY,source_kind TEXT NOT NULL,project_id TEXT NOT NULL,source_role TEXT,principal_id TEXT,
    conversation_id TEXT,source_message TEXT,source_task_id TEXT,source_run_id TEXT,owner_key TEXT NOT NULL,executor_role TEXT,permissions TEXT,
    config_revision INTEGER NOT NULL,authorization_revision INTEGER,created_at TEXT NOT NULL,principal_capabilities TEXT`, 'created_at, task_id COLLATE "C"'),
  task_authorizations: task('task_authorizations', `task_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,
    capability TEXT NOT NULL`, 'task_id COLLATE "C"'),
  task_write_grants: task('task_write_grants', 'task_id TEXT PRIMARY KEY,writes TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL', 'task_id COLLATE "C"'),
  task_runs: task('task_runs', `id TEXT PRIMARY KEY,task_id TEXT NOT NULL,kind TEXT NOT NULL,attempt INTEGER NOT NULL,revision INTEGER NOT NULL,candidate_id TEXT,
    parent_run_id TEXT,previous_run_id TEXT,started_at TEXT NOT NULL,ended_at TEXT,status TEXT NOT NULL,stop_reason TEXT,context_snapshot TEXT NOT NULL,
    config_snapshot TEXT NOT NULL,role_instance_id TEXT,role TEXT,role_version TEXT,harness TEXT,harness_version TEXT,assignment_id TEXT,recovery_mode TEXT,
    role_snapshot TEXT,lease_scope TEXT,lease_epoch INTEGER,resume_from_run_id TEXT,run_context TEXT,admission TEXT,protocol_recovery TEXT,operation_id TEXT,
    cli_version TEXT`, 'seq'),
  // A task's run time is kept in `tasks` (seed writes it there, store.mjs).
  task_metrics: task('tasks', 'task_id TEXT PRIMARY KEY,runtime_ms INTEGER NOT NULL DEFAULT 0,active_since INTEGER,complete INTEGER NOT NULL DEFAULT 1',
    'id COLLATE "C"', { task_id: 'id', complete: 'runtime_complete' }),
  dispatch_events: copy('dispatch_events', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,event_key TEXT NOT NULL UNIQUE,type TEXT NOT NULL,source TEXT NOT NULL,
    object_type TEXT,object_number INTEGER,delivery_id TEXT,summary TEXT NOT NULL,facts TEXT NOT NULL,options TEXT NOT NULL,merge TEXT,
    state TEXT NOT NULL DEFAULT 'pending',decision TEXT,reason TEXT,brief TEXT,result TEXT,model TEXT,attempts INTEGER NOT NULL DEFAULT 0,lease TEXT,
    lease_until INTEGER,next_run_at INTEGER NOT NULL DEFAULT 0,error TEXT,created_at TEXT NOT NULL,decided_at TEXT,refusals TEXT,rule TEXT,
    answer_round INTEGER NOT NULL DEFAULT 0,thread_key TEXT`, 'seq'),
  // An emptied body was copied as empty text: SQLite binds an empty Uint8Array as NULL, which `payload` refuses.
  deliveries: copy('deliveries', `id TEXT PRIMARY KEY,account_id TEXT,endpoint_id TEXT,repository_id TEXT,delivery_id TEXT NOT NULL,event TEXT NOT NULL,
    route TEXT NOT NULL,status TEXT NOT NULL,duplicate INTEGER NOT NULL,received_at TEXT NOT NULL,http_status INTEGER NOT NULL,request_headers TEXT NOT NULL,
    payload BLOB NOT NULL,body_complete INTEGER NOT NULL,response TEXT NOT NULL,payload_sha256 TEXT,payload_bytes INTEGER,payload_removed_at TEXT,
    payload_ref TEXT,payload_summary TEXT,dispatch_payload_sha256 TEXT`, 'received_at, id COLLATE "C"',
  { convert: rows => oldRows(rows).map(row => ({ ...row, payload: row.payload.length ? row.payload : '' })) }),
  models: copy('models', `id TEXT PRIMARY KEY,repository_id TEXT,api_url TEXT NOT NULL,model_name TEXT NOT NULL,api_key TEXT,version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,restricted INTEGER NOT NULL DEFAULT 0,provider_name TEXT`, 'id COLLATE "C"'),
  model_projects: copy('model_projects', 'model_id TEXT NOT NULL,repository_id TEXT NOT NULL,PRIMARY KEY(model_id,repository_id)', 'model_id COLLATE "C", repository_id COLLATE "C"'),
  model_pricing: copy('model_pricing', `model_id TEXT PRIMARY KEY,currency TEXT NOT NULL,input_per_million REAL NOT NULL,output_per_million REAL NOT NULL,
    cache_per_million REAL NOT NULL`, 'model_id COLLATE "C"'),
  model_catalog_overrides: copy('model_catalog_overrides', `model_id TEXT PRIMARY KEY,mode TEXT NOT NULL DEFAULT 'auto',catalog_ref TEXT,
    capabilities TEXT NOT NULL DEFAULT '{}',pricing TEXT,interface_type TEXT,auth_header TEXT`, 'model_id COLLATE "C"'),
  model_requests: task('model_requests', `id TEXT PRIMARY KEY,task_id TEXT,repository_id TEXT,request_id TEXT NOT NULL,model_id TEXT NOT NULL,model_name TEXT NOT NULL,
    requested_at TEXT NOT NULL,finished_at TEXT,http_status INTEGER,state TEXT NOT NULL DEFAULT 'pending',input_tokens INTEGER,output_tokens INTEGER,
    cached_input_tokens INTEGER,currency TEXT,input_per_million REAL,output_per_million REAL,cache_per_million REAL,cost REAL,service_role_id TEXT,
    request_ref TEXT,response_ref TEXT,run_id TEXT,request_snapshot TEXT,response_snapshot TEXT,conversation_id TEXT,role_id TEXT,source_message TEXT,
    external_key TEXT,accounting_source TEXT NOT NULL DEFAULT 'native'`, 'requested_at, id COLLATE "C"'),
  schedules: copy('schedules', `id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,creator_id TEXT NOT NULL,owner_id TEXT NOT NULL,
    maintainer_id TEXT NOT NULL,actor_id TEXT NOT NULL,kind TEXT NOT NULL,approver_id TEXT,authorization_revision INTEGER NOT NULL,grant_snapshot TEXT NOT NULL,
    spec TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT,next_at INTEGER,last_success INTEGER,created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL`, 'id COLLATE "C"'),
};
