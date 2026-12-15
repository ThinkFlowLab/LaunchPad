// The task tables that have no SQLite copy any more (they live in PostgreSQL only, design/postgresql W2), as their SQLite
// tables had them, for tests written against those tables: copyGet/copyAll read them and `seed` writes them through
// TEMP tables, as the identity tables (identity-copies.mjs). Times in milliseconds, 0/1 and JSON text come back as
// the repository's own old-shape reads return them (src/tasks/repo/shape.ts).
import { oldRows } from '../../../dist/tasks/repo/shape.js';
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

/** Each copy: its old SQLite columns (without foreign keys) and the PostgreSQL query that fills it in the old shape. */
export const taskCopies = {
  // A task's dispatch events (W11c), in the order they were linked.
  task_events: {
    columns: 'task_id TEXT NOT NULL, event_id TEXT NOT NULL, relation TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,event_id)',
    read: async pg => oldRows(await pg`SELECT task_id, event_id, relation, created_at FROM task_events ORDER BY created_at, task_id, event_id`),
  },
  bot_branches: {
    columns: 'repository_id TEXT NOT NULL, branch TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(repository_id,branch)',
    read: async pg => oldRows(await pg`SELECT repository_id,branch,task_id FROM bot_branches ORDER BY repository_id,branch`),
  },
  role_run_leases: {
    columns: `scope TEXT, task_id TEXT NOT NULL, epoch INTEGER NOT NULL, run_id TEXT NOT NULL, claim_token TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(scope)`,
    read: async pg => oldRows(await pg`SELECT scope, task_id, epoch, run_id, claim_token, updated_at FROM role_run_leases ORDER BY scope`),
  },
  role_run_tokens: {
    columns: `id TEXT, token_hash TEXT NOT NULL, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      run_id TEXT NOT NULL, lease_epoch INTEGER NOT NULL, role TEXT, capabilities TEXT NOT NULL, issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, revoked_at INTEGER, revoke_reason TEXT, PRIMARY KEY(id), UNIQUE(token_hash)`,
    read: async pg => oldRows(await pg`SELECT id, token_hash, tenant_id, project_id, task_id, run_id, lease_epoch, role, capabilities, issued_at,
      expires_at, revoked_at, revoke_reason FROM role_run_tokens ORDER BY id`),
  },
  role_run_events: {
    columns: `run_id TEXT NOT NULL, seq INTEGER NOT NULL, task_id TEXT NOT NULL, lease_epoch INTEGER NOT NULL, type TEXT NOT NULL,
      category TEXT NOT NULL, operation_id TEXT, source_version TEXT NOT NULL, digest TEXT NOT NULL, history_ref TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(run_id,seq)`,
    read: async pg => oldRows(await pg`SELECT run_id, seq, task_id, lease_epoch, type, category, operation_id, source_version, digest, history_ref,
      created_at FROM role_run_events ORDER BY run_id, seq`),
  },
  task_history: {
    columns: `id INTEGER, task_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, run_id TEXT,
      actor TEXT NOT NULL DEFAULT 'legacy_unknown', source_ref TEXT, caused_by TEXT NOT NULL DEFAULT '[]',
      schema_version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(id)`,
    read: async pg => oldRows(await pg`SELECT id, task_id, type, data, created_at, run_id, actor, source_ref, caused_by, schema_version FROM task_history ORDER BY id`),
  },
  task_logs: {
    columns: `id TEXT, task_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '', content_ref TEXT, run_id TEXT,
      role TEXT, PRIMARY KEY(id)`,
    read: async pg => oldRows(await pg`SELECT id, task_id, content, created_at, content_ref, run_id, role FROM task_logs ORDER BY seq`),
  },
  task_tools: {
    columns: `id TEXT, task_id TEXT NOT NULL, request TEXT NOT NULL, result TEXT, state TEXT NOT NULL, request_ref TEXT, result_ref TEXT,
      request_sha256 TEXT, PRIMARY KEY(id)`,
    read: async pg => oldRows(await pg`SELECT id, task_id, request, result, state, request_ref, result_ref, request_sha256 FROM task_tools ORDER BY id`),
  },
  github_effects: {
    columns: `id TEXT, task_id TEXT NOT NULL, kind TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL, response TEXT,
      marker TEXT NOT NULL, PRIMARY KEY(id)`,
    read: async pg => oldRows(await pg`SELECT id, task_id, kind, request, state, response, marker FROM github_effects ORDER BY id`),
  },
  task_children: {
    columns: `parent_id TEXT NOT NULL, child_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY(child_id)`,
    read: async pg => oldRows(await pg`SELECT parent_id, child_id, created_at FROM task_children ORDER BY child_id`),
  },
  task_child_events: {
    columns: `id INTEGER, parent_id TEXT NOT NULL, child_id TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY(id)`,
    read: async pg => oldRows(await pg`SELECT id, parent_id, child_id, status, reason, created_at FROM task_child_events ORDER BY id`),
  },
  task_child_waits: {
    columns: `parent_id TEXT, after_event_id INTEGER NOT NULL, PRIMARY KEY(parent_id)`,
    read: async pg => oldRows(await pg`SELECT parent_id, after_event_id FROM task_child_waits ORDER BY parent_id`),
  },
  task_relations: {
    columns: `source_task_id TEXT NOT NULL, candidate_id TEXT NOT NULL, residual_key TEXT NOT NULL, target_task_id TEXT NOT NULL,
      relationship TEXT NOT NULL, reason TEXT NOT NULL, evidence TEXT NOT NULL, issue_url TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY(source_task_id,candidate_id,residual_key)`,
    read: async pg => oldRows(await pg`SELECT source_task_id, candidate_id, residual_key, target_task_id, relationship, reason, evidence, issue_url,
      created_at FROM task_relations ORDER BY source_task_id, candidate_id, residual_key`),
  },
  task_followups: {
    columns: `parent_id TEXT NOT NULL, candidate_id TEXT NOT NULL, issue_key TEXT NOT NULL, task_id TEXT NOT NULL,
      PRIMARY KEY(parent_id,candidate_id,issue_key)`,
    read: async pg => oldRows(await pg`SELECT parent_id, candidate_id, issue_key, task_id FROM task_followups ORDER BY parent_id, candidate_id, issue_key`),
  },
  task_followup_plans: {
    columns: `task_id TEXT NOT NULL, candidate_id TEXT NOT NULL, revision INTEGER NOT NULL, plan TEXT NOT NULL, manager_ref TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(task_id,candidate_id)`,
    read: async pg => oldRows(await pg`SELECT task_id, candidate_id, revision, plan, manager_ref, created_at FROM task_followup_plans ORDER BY task_id, candidate_id`),
  },
  task_permission_waits: {
    columns: `task_id TEXT, write TEXT NOT NULL, missing TEXT NOT NULL, created_at TEXT NOT NULL, resumed_at TEXT, PRIMARY KEY(task_id)`,
    read: async pg => oldRows(await pg`SELECT task_id, write, missing, created_at, resumed_at FROM task_permission_waits ORDER BY task_id`),
  },
  task_merge_requests: {
    columns: `task_id TEXT, expected_sha TEXT NOT NULL, method TEXT NOT NULL, actor TEXT NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL, next_run_at INTEGER NOT NULL DEFAULT 0, error TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(task_id)`,
    read: async pg => oldRows(await pg`SELECT task_id, expected_sha, method, actor, revision, state, next_run_at, error, updated_at FROM task_merge_requests ORDER BY task_id`),
  },
  task_execution_configs: {
    columns: `task_id TEXT, revision INTEGER NOT NULL, snapshot TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id)`,
    read: async pg => oldRows(await pg`SELECT task_id, revision, snapshot, created_at FROM task_execution_configs ORDER BY task_id`),
  },
  task_development_basis: {
    columns: `task_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(task_id)`,
    read: async pg => oldRows(await pg`SELECT task_id, kind, detail, recorded_at FROM task_development_basis ORDER BY task_id`),
  },
  task_workspaces: {
    columns: `repository_id TEXT NOT NULL, workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, task_kind TEXT, object_number INTEGER,
      kind TEXT NOT NULL, created_at TEXT NOT NULL, released_at TEXT, release_reason TEXT, freed_bytes INTEGER,
      PRIMARY KEY(repository_id,workspace_id,task_id)`,
    read: async pg => oldRows(await pg`SELECT repository_id, workspace_id, task_id, task_kind, object_number, kind, created_at, released_at,
      release_reason, freed_bytes FROM task_workspaces ORDER BY repository_id, workspace_id, task_id`),
  },
  // Dispatch copies nothing reads any more (W11f).
  dispatch_threads: {
    columns: `thread_key TEXT, repository_id TEXT NOT NULL, object_type TEXT NOT NULL, object_number INTEGER, messages TEXT NOT NULL DEFAULT '[]',
      summary TEXT, active_task_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(thread_key)`,
    read: async pg => oldRows(await pg`SELECT thread_key, repository_id, object_type, object_number, messages, summary, active_task_id, updated_at
      FROM dispatch_threads ORDER BY thread_key`),
  },
  review_updates: {
    columns: 'id INTEGER, task_id TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL, PRIMARY KEY(id)',
    read: async pg => oldRows(await pg`SELECT id, task_id, event_key, data FROM review_updates ORDER BY id`),
  },
  // Nothing reads these copies either since W11e2; the bot pull request tables come back as their copies held them.
  development_candidates: {
    columns: 'task_id TEXT, data TEXT NOT NULL, PRIMARY KEY(task_id)',
    read: async pg => oldRows(await pg`SELECT task_id, data FROM development_candidates ORDER BY task_id`),
  },
  bot_pull_requests: {
    columns: `repository_id TEXT NOT NULL, number INTEGER NOT NULL, pr_id TEXT NOT NULL, author_id TEXT NOT NULL, head_repository_id TEXT NOT NULL,
      branch TEXT NOT NULL, sha TEXT NOT NULL, source_task_id TEXT NOT NULL, revisions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repository_id,number)`,
    read: async pg => mirrorRows(await pg`SELECT repository_id, number, pr_id, author_id, head_repository_id, branch, sha, source_task_id, revisions
      FROM bot_pull_requests ORDER BY repository_id, number`),
  },
  bot_pr_states: {
    columns: `repository_id TEXT NOT NULL, number INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open', draft INTEGER NOT NULL DEFAULT 0, base_ref TEXT,
      base_sha TEXT, head_sha TEXT, mergeable INTEGER, mergeable_state TEXT, title TEXT, html_url TEXT, updated_at TEXT NOT NULL, head_updated_at TEXT,
      last_patrol_at TEXT, last_patrol_event_at TEXT, patrol_env_fingerprint TEXT, patrol_env_summary TEXT, patrol_head_sha TEXT, patrol_base_sha TEXT,
      patrol_status TEXT, conflict_suppressed_head_sha TEXT, conflict_suppressed_env TEXT, conflict_suppressed_at TEXT, conflict_suppressed_reason TEXT,
      reconcile_at INTEGER, reconcile_due_at INTEGER, reconcile_interval_ms INTEGER, reconcile_fingerprint TEXT, reconcile_env TEXT,
      merged INTEGER NOT NULL DEFAULT 0, closed_at TEXT, branch_delete_due_at INTEGER, branch_cleanup_status TEXT, branch_cleanup_reason TEXT,
      branch_cleanup_at TEXT, branch_cleanup_attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repository_id,number)`,
    read: async pg => mirrorRows(await pg`SELECT repository_id, number, state, draft, base_ref, base_sha, head_sha, mergeable, mergeable_state, title,
      html_url, updated_at, head_updated_at, last_patrol_at, last_patrol_event_at, patrol_env_fingerprint, patrol_env_summary, patrol_head_sha,
      patrol_base_sha, patrol_status, conflict_suppressed_head_sha, conflict_suppressed_env, conflict_suppressed_at, conflict_suppressed_reason,
      reconcile_at, reconcile_due_at, reconcile_interval_ms, reconcile_fingerprint, reconcile_env, merged, closed_at, branch_delete_due_at,
      branch_cleanup_status, branch_cleanup_reason, branch_cleanup_at, branch_cleanup_attempts FROM bot_pr_states ORDER BY repository_id, number`),
  },
};
