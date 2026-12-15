// The evaluation bank, feedback box, memory consolidation, caretaking and file sync tables that moved to PostgreSQL without
// a SQLite copy (design/postgresql W9b), as their SQLite tables had them, for tests written against those tables:
// copyGet/copyAll read them and `seed` writes them through TEMP tables (identity-copies.mjs). Times come back as ISO text,
// JSON as text. `seq` (SQLite's rowid) is left out: a seeded row takes the next one.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  // The column names are the first word of each definition, table constraints left out.
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => column.split(/\s+/)[0]).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const projectOperationsCopies = {
  project_caretaking_settings: copy('project_caretaking_settings', `repository_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 1,
    target_scores_json TEXT NOT NULL DEFAULT '{}',schedule_id TEXT,goals_revision INTEGER NOT NULL DEFAULT 1,revision INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT,updated_at TEXT NOT NULL`, 'repository_id'),
  eval_sets: copy('eval_sets', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,
    created_by TEXT`, 'id'),
  eval_tasks: copy('eval_tasks', `id TEXT PRIMARY KEY,set_id TEXT NOT NULL,repository_id TEXT NOT NULL,split TEXT NOT NULL,task_key TEXT NOT NULL,title TEXT NOT NULL,
    prompt TEXT NOT NULL,context TEXT NOT NULL DEFAULT '{}',expected TEXT NOT NULL DEFAULT '{}',source TEXT NOT NULL,source_ref TEXT,tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL,created_by TEXT,UNIQUE(set_id,task_key)`, 'id'),
  feedback_entries: copy('feedback_entries', `id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'open',category TEXT NOT NULL,severity TEXT NOT NULL DEFAULT 'medium',
    title TEXT NOT NULL,source_kind TEXT NOT NULL,repository_id TEXT,repository_full_name TEXT,role_id TEXT,harness_id TEXT,model_name TEXT,task_id TEXT,run_id TEXT,
    conversation_id TEXT,untrusted_context INTEGER NOT NULL DEFAULT 0,target_ref TEXT,idempotency_scope TEXT NOT NULL,idempotency_key TEXT,payload_relpath TEXT NOT NULL,
    payload_bytes INTEGER NOT NULL,payload_sha256 TEXT NOT NULL,triage_note TEXT,triaged_by TEXT,triaged_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL`, 'id'),
  memory_consolidation_state: copy('memory_consolidation_state', `scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,enabled_override INTEGER,model_id TEXT,
    last_run_id TEXT,last_logical_day TEXT,last_completed_at TEXT,last_status TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(scope_kind,scope_id)`, 'scope_kind,scope_id'),
  memory_consolidation_runs: copy('memory_consolidation_runs', `id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,logical_day TEXT NOT NULL,
    trigger TEXT NOT NULL,status TEXT NOT NULL,model_id TEXT,started_at TEXT NOT NULL,finished_at TEXT,summary TEXT,changed_files_json TEXT NOT NULL DEFAULT '[]',
    deleted_files_json TEXT NOT NULL DEFAULT '[]',error_code TEXT,error_detail TEXT`, 'seq'),
  project_caretaking_runs: copy('project_caretaking_runs', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,task_id TEXT,trigger_source TEXT NOT NULL,status TEXT NOT NULL,
    skip_reason TEXT,base_branch TEXT,head_sha TEXT,overall_score INTEGER,dim_scores_json TEXT,findings_open_count INTEGER NOT NULL DEFAULT 0,payload_path TEXT,
    payload_sha256 TEXT,payload_bytes INTEGER NOT NULL DEFAULT 0,created_by TEXT,created_at TEXT NOT NULL,finished_at TEXT`, 'created_at,id'),
  project_caretaking_goals: copy('project_caretaking_goals', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,kind TEXT NOT NULL,dimension_key TEXT,status TEXT NOT NULL,
    title TEXT NOT NULL,target_date TEXT,progress_pct INTEGER,health_state TEXT,latest_summary TEXT,finding_fingerprint TEXT,source_run_id TEXT,last_evaluated_run_id TEXT,
    payload_path TEXT NOT NULL,payload_sha256 TEXT NOT NULL,payload_bytes INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,created_by TEXT,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL`, 'id'),
  project_caretaking_goal_snapshots: copy('project_caretaking_goal_snapshots', `goal_id TEXT NOT NULL,run_id TEXT NOT NULL,repository_id TEXT NOT NULL,progress_pct INTEGER,
    health_state TEXT,evaluated_at TEXT NOT NULL,PRIMARY KEY(goal_id,run_id)`, 'goal_id,run_id'),
  project_caretaking_goal_links: copy('project_caretaking_goal_links', `goal_id TEXT NOT NULL,repository_id TEXT NOT NULL,object_type TEXT NOT NULL,object_ref TEXT NOT NULL,
    source TEXT NOT NULL,object_state TEXT,object_title TEXT,relation_note TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(goal_id,object_type,object_ref)`,
  'goal_id,object_type,object_ref'),
  project_caretaking_findings: copy('project_caretaking_findings', `repository_id TEXT NOT NULL,fingerprint TEXT NOT NULL,primary_ref TEXT NOT NULL,dimension_key TEXT NOT NULL,
    state TEXT NOT NULL,snoozed_until TEXT,dismiss_reason TEXT,goal_id TEXT,first_run_id TEXT,last_run_id TEXT,updated_by TEXT,updated_at TEXT NOT NULL,
    PRIMARY KEY(repository_id,fingerprint)`, 'repository_id,fingerprint'),
  sync_conflicts: copy('sync_conflicts', `id TEXT PRIMARY KEY,namespace TEXT NOT NULL,scope TEXT NOT NULL,path TEXT NOT NULL,mode TEXT NOT NULL,resolution TEXT NOT NULL,
    actor TEXT NOT NULL,base_revision INTEGER NOT NULL,current_revision INTEGER NOT NULL,base_sha256 TEXT,current_sha256 TEXT,local_sha256 TEXT,conflict_path TEXT,
    reason TEXT NOT NULL,created_at TEXT NOT NULL`, 'seq'),
  sync_scope_revisions: copy('sync_scope_revisions', `namespace TEXT NOT NULL,scope TEXT NOT NULL,digest TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL,
    PRIMARY KEY(namespace,scope)`, 'namespace,scope'),
  sync_scope_entries: copy('sync_scope_entries', `namespace TEXT NOT NULL,scope TEXT NOT NULL,path TEXT NOT NULL,fingerprint TEXT NOT NULL,scope_rev INTEGER NOT NULL,
    PRIMARY KEY(namespace,scope,path)`, 'namespace,scope,path'),
  sync_blob_refs: copy('sync_blob_refs', `namespace TEXT NOT NULL,scope TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,staged INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,PRIMARY KEY(namespace,scope,sha256)`, 'namespace,scope,sha256'),
  sync_tokens: copy('sync_tokens', `id TEXT PRIMARY KEY,secret_hash TEXT NOT NULL,actor TEXT NOT NULL,actor_tag TEXT NOT NULL,grants TEXT NOT NULL,expires_at INTEGER NOT NULL,
    revoked_at INTEGER,created_at TEXT NOT NULL,created_by TEXT NOT NULL`, 'seq'),
};
