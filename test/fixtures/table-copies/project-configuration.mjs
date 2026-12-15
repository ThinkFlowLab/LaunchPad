// The project configuration tables that moved to PostgreSQL without a SQLite copy (design/postgresql W9a), as their SQLite
// tables had them, for tests written against those tables: copyGet/copyAll read them and `seed` writes them through TEMP
// tables (identity-copies.mjs). Times come back as ISO text. The labels, console specs, secrets and rule sources keep real
// copies (src/storage/repo/project-configuration-sqlite.ts), which `seed` writes as any mirrored table.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  // The column names are the first word of each definition, table constraints left out.
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => column.split(/\s+/)[0]).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const projectConfigurationCopies = {
  worktrees: copy('worktrees', `repository_id TEXT NOT NULL,id TEXT NOT NULL,generation INTEGER NOT NULL,head_sha TEXT NOT NULL,tree_sha TEXT NOT NULL,
    mode TEXT NOT NULL,state TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,used_at TEXT NOT NULL,state_reason TEXT,PRIMARY KEY(repository_id,id)`,
  'repository_id,id'),
  worktree_bindings: copy('worktree_bindings', `id INTEGER PRIMARY KEY,repository_id TEXT NOT NULL,worktree_id TEXT NOT NULL,task_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,mode TEXT NOT NULL,head_sha TEXT NOT NULL,tree_sha TEXT NOT NULL,bound_at TEXT NOT NULL,released_at TEXT,release_reason TEXT`, 'id'),
  worktree_plans: copy('worktree_plans', `task_id TEXT NOT NULL,workspace_id TEXT NOT NULL,repository_id TEXT NOT NULL,head_sha TEXT NOT NULL,tree_sha TEXT NOT NULL,
    mode TEXT NOT NULL,author_email TEXT,state TEXT NOT NULL,decided_by TEXT,reason TEXT,created_at TEXT NOT NULL,decided_at TEXT,PRIMARY KEY(task_id,workspace_id)`,
  'task_id,workspace_id'),
  project_tool_state: copy('project_tool_state', `repository_id TEXT PRIMARY KEY,active_revision INTEGER,next_revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,updated_by TEXT`, 'repository_id'),
  project_tool_revisions: copy('project_tool_revisions', `repository_id TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,mode TEXT NOT NULL,
    files_count INTEGER NOT NULL,total_bytes INTEGER NOT NULL,manifest TEXT NOT NULL,sha256 TEXT NOT NULL,actor TEXT NOT NULL,source TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,PRIMARY KEY(repository_id,revision)`, 'repository_id,revision'),
  rule_imports: copy('rule_imports', `repository_id TEXT PRIMARY KEY,sha TEXT,imported_at TEXT,pending INTEGER NOT NULL DEFAULT 0,report TEXT NOT NULL,computer TEXT`,
    'repository_id'),
  project_context: copy('project_context', `repository_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 1,facts TEXT NOT NULL DEFAULT '[]',updated_at TEXT NOT NULL`,
    'repository_id'),
  repo_integrations: copy('repo_integrations', `repository_id TEXT PRIMARY KEY,gate_state TEXT NOT NULL DEFAULT 'unknown',gate_detail TEXT NOT NULL DEFAULT '',
    dashboard_state TEXT NOT NULL DEFAULT 'unknown',dashboard_detail TEXT NOT NULL DEFAULT '',checked_at TEXT NOT NULL`, 'repository_id'),
  commit_checks: copy('commit_checks', `repository_id TEXT NOT NULL,head_sha TEXT NOT NULL,check_key TEXT NOT NULL,name TEXT NOT NULL,status TEXT NOT NULL,
    conclusion TEXT,details_url TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(repository_id,head_sha,check_key)`, 'repository_id,head_sha,check_key'),
  board_objects: copy('board_objects', `repository_id TEXT NOT NULL,object_type TEXT NOT NULL,object_number INTEGER NOT NULL,title TEXT,github_state TEXT,
    draft INTEGER,title_at TEXT,state_at TEXT,draft_at TEXT,last_seen TEXT NOT NULL,PRIMARY KEY(repository_id,object_type,object_number)`,
  'repository_id,object_type,object_number'),
  board_issue_tasks: copy('board_issue_tasks', `task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,object_number INTEGER NOT NULL,role_kind TEXT NOT NULL,
    status TEXT NOT NULL,error_code TEXT,conclusion TEXT,recommendation TEXT,human_action TEXT,pr_number INTEGER,pr_url TEXT,no_changes INTEGER NOT NULL DEFAULT 0,
    summary TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL`, 'task_id'),
  board_pr_tasks: copy('board_pr_tasks', `task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,object_number INTEGER NOT NULL,role_kind TEXT NOT NULL,
    status TEXT NOT NULL,error_code TEXT,conclusion TEXT,recommendation TEXT,human_action TEXT,head_sha TEXT,no_changes INTEGER NOT NULL DEFAULT 0,
    summary TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL`, 'task_id'),
};
