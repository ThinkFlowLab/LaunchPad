// The accounts, installations, project configuration, management and secret tables that lost their SQLite copies
// (design/postgresql W12d), as those copies had them, for tests written against them: copyGet/copyAll read them and
// `seed` writes them through TEMP tables (identity-copies.mjs). Times come back as ISO text, flags as 0/1, JSON as text.
// Parents come before their children, the order `seed` writes them in.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const names = columns => columns.split(/,(?![^()]*\))/).map(column => column.trim())
  .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => column.split(/\s+/)[0]);
// `projection` overrides the selected expression of a column whose PostgreSQL shape differs.
const copy = (table, columns, order, projection = {}) => ({
  columns,
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${names(columns).map(column => projection[column] ? `${projection[column]} AS "${column}"` : `"${column}"`).join(',')}
    FROM ${table} ORDER BY ${order}`)),
});

export const projectReadCopies = {
  accounts: copy('accounts', `id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('github_app','bot_account')),app_id TEXT,
    credentials TEXT NOT NULL,created_at TEXT NOT NULL,scope_owner_id TEXT,created_by TEXT`, 'created_at, id COLLATE "C"'),
  github_installations: copy('github_installations', `ref TEXT PRIMARY KEY,github_host TEXT NOT NULL,app_id TEXT NOT NULL,installation_id TEXT NOT NULL,
    account_id TEXT NOT NULL,target_id TEXT,target_type TEXT,target_login TEXT,repository_selection TEXT,permissions TEXT NOT NULL DEFAULT '{}',
    events TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT 'pending_sync',completeness TEXT NOT NULL DEFAULT 'pending',
    revision INTEGER NOT NULL DEFAULT 0,scope_version INTEGER NOT NULL DEFAULT 0,permissions_version INTEGER NOT NULL DEFAULT 0,
    scope_pending INTEGER NOT NULL DEFAULT 1,last_success_at TEXT,last_error TEXT,history_missing INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL,
    UNIQUE(github_host,app_id,installation_id)`, 'ref'),
  installation_repositories: copy('installation_repositories', `installation_ref TEXT NOT NULL,repository_id TEXT NOT NULL,full_name TEXT NOT NULL,
    owner_id TEXT NOT NULL,owner_login TEXT NOT NULL,private INTEGER NOT NULL,present INTEGER NOT NULL,last_success_at TEXT,
    PRIMARY KEY(installation_ref,repository_id)`, 'installation_ref, repository_id'),
  // Hiding belongs to the repository (repository_visibility); the old copy kept it on every account's row.
  installed_repositories: copy('installed_repositories', `account_id TEXT NOT NULL,repository_id TEXT NOT NULL,installation_id TEXT,full_name TEXT NOT NULL,
    owner_id TEXT NOT NULL,owner_login TEXT NOT NULL DEFAULT '',private INTEGER NOT NULL DEFAULT 0,installed INTEGER NOT NULL DEFAULT 1,synced_at TEXT NOT NULL,
    permissions TEXT,events TEXT,permissions_at TEXT,hidden INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,repository_id)`, 'account_id, repository_id',
  { hidden: 'EXISTS (SELECT 1 FROM repository_visibility v WHERE v.repository_id = installed_repositories.repository_id)' }),
  trusted_organizations: copy('trusted_organizations', `owner_id TEXT PRIMARY KEY,owner_login TEXT NOT NULL,trusted_by TEXT NOT NULL,trusted_at TEXT NOT NULL,
    model_id TEXT,development_enabled INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,capability_ceiling TEXT`, 'owner_id',
  { development_enabled: "capability_ceiling IN ('develop', 'merge')" }),
  policies: copy('policies', `repository_id TEXT PRIMARY KEY,model_id TEXT,review_enabled INTEGER NOT NULL DEFAULT 0,development_enabled INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,test_command TEXT NOT NULL DEFAULT '',base_branch TEXT NOT NULL DEFAULT '',max_revisions INTEGER NOT NULL DEFAULT 3,
    review_label TEXT NOT NULL DEFAULT '',automation TEXT NOT NULL DEFAULT '{}',auto_merge_policy TEXT NOT NULL DEFAULT 'disallow',
    direct_branch_writes INTEGER NOT NULL DEFAULT 0,review_issues INTEGER NOT NULL DEFAULT 1,review_pull_requests INTEGER NOT NULL DEFAULT 1,
    review_pr_updates INTEGER NOT NULL DEFAULT 1,review_issue_updates INTEGER NOT NULL DEFAULT 1,review_pr_discussion INTEGER NOT NULL DEFAULT 1,
    review_language TEXT NOT NULL DEFAULT 'auto',review_learning_mode TEXT NOT NULL DEFAULT 'confirm',review_instructions TEXT NOT NULL DEFAULT '',rule_overrides TEXT NOT NULL DEFAULT '{}',task_concurrency INTEGER,review_reserved_slots INTEGER,
    task_models TEXT NOT NULL DEFAULT '{}',role_concurrency TEXT NOT NULL DEFAULT '{}',command_timeout_seconds INTEGER,
    actions_failures_enabled INTEGER NOT NULL DEFAULT 0,delivery_gates TEXT NOT NULL DEFAULT '{}',work_settings TEXT NOT NULL DEFAULT '{}',
    event_filters TEXT NOT NULL DEFAULT '{}',capability_ceiling TEXT,steward_enabled INTEGER NOT NULL DEFAULT 0,max_partial_prs INTEGER NOT NULL DEFAULT 3`, 'repository_id'),
  manager_revisions: copy('manager_revisions', `repository_id TEXT NOT NULL,revision INTEGER NOT NULL,content TEXT NOT NULL,work_settings TEXT NOT NULL DEFAULT '{}',
    event_filters TEXT NOT NULL,source TEXT NOT NULL,actor TEXT,created_at TEXT NOT NULL,PRIMARY KEY(repository_id,revision)`, 'repository_id, revision'),
  manager_dispatch_prompts: copy('manager_dispatch_prompts', 'repository_id TEXT NOT NULL,revision INTEGER NOT NULL,content TEXT NOT NULL,PRIMARY KEY(repository_id,revision)',
    'repository_id, revision'),
  manager_rules: copy('manager_rules', 'repository_id TEXT NOT NULL,revision INTEGER NOT NULL,rules TEXT NOT NULL,PRIMARY KEY(repository_id,revision)',
    'repository_id, revision'),
  manager_migrations: copy('manager_migrations', 'repository_id TEXT PRIMARY KEY,migrated_at TEXT NOT NULL,archive TEXT NOT NULL,report TEXT NOT NULL', 'repository_id'),
  project_labels: copy('project_labels', 'repository_id TEXT PRIMARY KEY,review_label TEXT NOT NULL,development_label TEXT NOT NULL,developing_label TEXT,needs_human_label TEXT',
    'repository_id'),
  repository_rule_sources: copy('repository_rule_sources', 'repository_id TEXT PRIMARY KEY,sha TEXT NOT NULL,files TEXT NOT NULL,updated_at TEXT NOT NULL',
    'repository_id'),
  management_conversations: copy('management_conversations', `id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT NOT NULL,scope TEXT NOT NULL,
    created_at TEXT NOT NULL,title TEXT,title_revision INTEGER`, 'created_at, id COLLATE "C"'),
  management_messages: copy('management_messages', `id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,source_message TEXT NOT NULL,input TEXT NOT NULL,
    state TEXT NOT NULL,authorization_revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,input_hash TEXT,
    UNIQUE(conversation_id,source_message)`, 'seq'),
  management_commands: copy('management_commands', `id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT,project_id TEXT NOT NULL,channel TEXT NOT NULL,
    operation TEXT NOT NULL,target TEXT NOT NULL,arguments TEXT NOT NULL,expected_revision TEXT NOT NULL,idempotency_key TEXT NOT NULL,
    parameter_hash TEXT NOT NULL,authorization_revision INTEGER NOT NULL,execution_fence TEXT NOT NULL,source_conversation TEXT NOT NULL,
    source_message TEXT NOT NULL,state TEXT NOT NULL,result TEXT,before_revision TEXT,after_revision TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    UNIQUE(principal_id,idempotency_key)`, 'created_at, id COLLATE "C"'),
  project_secret_environments: copy('project_secret_environments', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,name_lower TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',allow_untrusted_pr INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(repository_id,name_lower)`, 'created_at, id COLLATE "C"'),
  project_secret_variables: copy('project_secret_variables', `id TEXT PRIMARY KEY,environment_id TEXT NOT NULL,repository_id TEXT NOT NULL,name TEXT NOT NULL,
    name_lower TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',is_secret INTEGER NOT NULL DEFAULT 0,has_value INTEGER NOT NULL DEFAULT 0,value_plain TEXT,
    value_sealed TEXT,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(environment_id,name_lower)`,
  'created_at, id COLLATE "C"'),
};
