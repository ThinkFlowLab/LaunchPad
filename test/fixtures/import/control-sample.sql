-- A small control.sqlite of the last SQLite version, for test/st/src/db/import-control.test.mjs. Table definitions are
-- those of main at the start of the move (38c295d6f); rows cover each special conversion and each reason to skip a row.
-- Each domain adds its tables here when its import step lands.

CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Moved, as the old settings API stored them: the text of a number.
INSERT INTO settings VALUES('tasks.concurrency', '4');
-- Moved key whose value no longer validates: skipped, so the default applies.
INSERT INTO settings VALUES('project_tools.quota_gb', '500');
-- The sealed GitHub login configuration: moved as it is, a JSON string.
INSERT INTO settings VALUES('identity.github_login', 'sealed-login');
-- The platform wizard's JSON text (W4c): an App object and a flag move; a cleared tunnel token (JSON null) is no row.
INSERT INTO settings VALUES('onboarding.app', '{"account_id":"app","app_id":"1001","slug":"launchpad"}');
INSERT INTO settings VALUES('onboarding.complete', 'true');
INSERT INTO settings VALUES('onboarding.tunnel', 'null');
-- Not platform settings: project configuration, a one-time marker, a job cursor.
INSERT INTO settings VALUES('roles:101', '{"enabled":true}');
INSERT INTO settings VALUES('initialized', '1');
INSERT INTO settings VALUES('migration:1540:capability-ceiling-ladder', '2026-11-20T00:00:00.000Z');
INSERT INTO settings VALUES('channel_service_bindings_migrated', '2026-06-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:705:retire-acp-task-configs', '2026-06-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1121:retire-isolated-profiles', '2026-06-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1255:native-to-pi', '2026-06-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1257:retire-native-roles', '2026-06-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1337:assistants-on-pi', '2026-11-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1338:retire-process', '2026-11-01T00:00:00.000Z');
INSERT INTO settings VALUES('migration:1339:retire-container-acp', '2026-11-01T00:00:00.000Z');
-- The payload migration (src/storage/migration.ts) finished a pass over every task table.
INSERT INTO settings VALUES('trajectory_migration', '{"started_at":"2026-06-01T00:00:00.000Z","updated_at":"2026-06-02T00:00:00.000Z","rate":0,"phases":{"deliveries":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_runs":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_records_files":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"tasks_context_files":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_tools":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_logs":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"tasks":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_history":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_history_candidates":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_history_copies":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_records_bodies":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_history_candidate_bodies":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"tasks_input_values":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_execution_configs":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"},"task_history_large_bodies":{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"}}}');
INSERT INTO settings VALUES('retention_cleanup', '{"at":"2026-12-01T00:00:00Z"}');
-- Moved in W11a: objects, counts kept as text, times kept as text, keys with an id after a prefix. Skipped: text that is not
-- the JSON its key holds. Not moved: a key that only matches the prefix as a LIKE pattern would.
INSERT INTO settings VALUES('model_probe:model-1', '{"ok":true,"version":1,"checked_at":"2026-03-01T00:00:00.000Z"}');
INSERT INTO settings VALUES('board_scripts_rev:101', '3');
INSERT INTO settings VALUES('task_metrics_v1', '2026-03-01T00:00:00.000Z');
INSERT INTO settings VALUES('feedback_box', 'not json');
INSERT INTO settings VALUES('modelXprobe:model-1', '{}');

CREATE TABLE accounts(id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('github_app','bot_account')),
  app_id TEXT, credentials TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE endpoints(id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), secret TEXT NOT NULL);
CREATE TABLE repositories(id TEXT PRIMARY KEY, full_name TEXT NOT NULL COLLATE NOCASE UNIQUE, owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id));
CREATE TABLE github_actors(account_id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,login TEXT NOT NULL,updated_at TEXT NOT NULL);
-- An App and a bot account; sealed values move as they are.
INSERT INTO accounts VALUES('app', 'Launchpad', 'github_app', '1001', 'sealed-app', '2026-03-01T08:00:00.000Z');
INSERT INTO accounts VALUES('bot', 'Reviewer', 'bot_account', NULL, 'sealed-bot', '2026-03-02T08:00:00.000Z');
-- Skipped: a GitHub App without an app_id, and a creation time that is not one.
INSERT INTO accounts VALUES('no-app-id', 'Broken', 'github_app', NULL, 'sealed', '2026-03-03T08:00:00.000Z');
INSERT INTO accounts VALUES('bad-time', 'Broken', 'bot_account', NULL, 'sealed', 'yesterday');
-- The App's first entry by rowid is 'hook-first', though its id sorts after 'hook-again'.
INSERT INTO endpoints VALUES('hook-first', 'app', 'sealed-1');
INSERT INTO endpoints VALUES('hook-again', 'app', 'sealed-2');
INSERT INTO endpoints VALUES('hook-bot', 'bot', 'sealed-3');
-- Skipped with its account.
INSERT INTO endpoints VALUES('hook-orphan', 'no-app-id', 'sealed-4');
INSERT INTO github_actors VALUES('app', '7001', 'launchpad[bot]', '2026-03-04T08:00:00.000Z');
-- The old table had no foreign key: an actor of an account deleted since is skipped.
INSERT INTO github_actors VALUES('deleted', '7002', 'gone[bot]', '2026-03-04T08:00:00.000Z');
CREATE TABLE tenants(id TEXT PRIMARY KEY,github_host TEXT NOT NULL,github_account_id TEXT NOT NULL,display_name TEXT NOT NULL,
  UNIQUE(github_host,github_account_id));
CREATE TABLE identity_projects(project_id TEXT PRIMARY KEY,tenant_id TEXT);
INSERT INTO repositories VALUES('101', 'acme/widgets', '9001', 'app');
INSERT INTO repositories VALUES('102', 'acme/gadgets', '9001', 'no-app-id');
-- An owner known only by name has no tenant; 106 was never projected and takes its owner's.
INSERT INTO repositories VALUES('106', 'acme/new', '9001', 'bot');
INSERT INTO repositories VALUES('107', 'legacy/tool', 'legacy', 'bot');
INSERT INTO tenants VALUES('github.com:9001', 'github.com', '9001', 'acme');
-- Skipped: not an account id.
INSERT INTO tenants VALUES('github.com:legacy', 'github.com', 'legacy', 'legacy');
INSERT INTO identity_projects VALUES('101', 'github.com:9001');
INSERT INTO identity_projects VALUES('107', NULL);

CREATE TABLE installed_repositories(account_id TEXT NOT NULL REFERENCES accounts(id),repository_id TEXT NOT NULL,
  installation_id TEXT,full_name TEXT NOT NULL,owner_id TEXT NOT NULL,owner_login TEXT NOT NULL DEFAULT '',private INTEGER NOT NULL DEFAULT 0,
  installed INTEGER NOT NULL DEFAULT 1,synced_at TEXT NOT NULL,
  permissions TEXT, events TEXT, permissions_at TEXT, hidden INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id,repository_id));
CREATE TABLE installation_syncs(account_id TEXT PRIMARY KEY REFERENCES accounts(id),synced_at TEXT,error TEXT,repositories INTEGER);
CREATE TABLE github_installations(
  ref TEXT PRIMARY KEY,github_host TEXT NOT NULL,app_id TEXT NOT NULL,installation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,target_id TEXT,target_type TEXT,target_login TEXT,
  repository_selection TEXT,permissions TEXT NOT NULL DEFAULT '{}',events TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending_sync',completeness TEXT NOT NULL DEFAULT 'pending',
  revision INTEGER NOT NULL DEFAULT 0,scope_version INTEGER NOT NULL DEFAULT 0,permissions_version INTEGER NOT NULL DEFAULT 0,
  scope_pending INTEGER NOT NULL DEFAULT 1,
  last_success_at TEXT,last_error TEXT,history_missing INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL,
  UNIQUE(github_host,app_id,installation_id));
CREATE TABLE installation_repositories(
  installation_ref TEXT NOT NULL,repository_id TEXT NOT NULL,full_name TEXT NOT NULL,owner_id TEXT NOT NULL,
  owner_login TEXT NOT NULL,private INTEGER NOT NULL,present INTEGER NOT NULL,last_success_at TEXT,
  PRIMARY KEY(installation_ref,repository_id));
CREATE TABLE installation_events(
  id TEXT PRIMARY KEY,installation_ref TEXT NOT NULL,account_id TEXT NOT NULL,endpoint_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,event TEXT NOT NULL,action TEXT NOT NULL,signature_verified INTEGER NOT NULL,
  received_at TEXT NOT NULL,payload_hash TEXT NOT NULL,payload TEXT NOT NULL,sender TEXT,requester TEXT,
  evidence_type TEXT NOT NULL,result TEXT NOT NULL,revision INTEGER NOT NULL,
  UNIQUE(installation_ref,delivery_id));
CREATE TABLE installation_sync_jobs(
  account_id TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0,completed_generation INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,last_error TEXT);
CREATE TABLE trusted_organizations(owner_id TEXT PRIMARY KEY,owner_login TEXT NOT NULL,trusted_by TEXT NOT NULL,
  trusted_at TEXT NOT NULL,model_id TEXT,development_enabled INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL, capability_ceiling TEXT);
-- An installation of the App, and one whose permissions are not JSON (skipped, with the repository it lists).
INSERT INTO github_installations VALUES('github.com/1001/77','github.com','1001','77','app','9001','Organization','acme','selected',
  '{"metadata":"read","contents":"write"}','["push"]','active','complete',3,2,1,0,'2026-03-05T08:00:00.000Z',NULL,1,'2026-03-05T08:00:00.000Z');
INSERT INTO github_installations VALUES('github.com/1001/78','github.com','1001','78','app','9002','User','beta','all',
  'not json','[]','active','complete',1,1,1,0,NULL,NULL,1,'2026-03-05T08:00:00.000Z');
INSERT INTO installation_repositories VALUES('github.com/1001/77','101','acme/widgets','9001','acme',0,1,'2026-03-05T08:00:00.000Z');
INSERT INTO installation_repositories VALUES('github.com/1001/78','103','beta/tools','9002','beta',1,1,'2026-03-05T08:00:00.000Z');
-- An absent requester was stored as the text 'null'; an event whose time is not one is skipped.
INSERT INTO installation_events VALUES('event-1','github.com/1001/77','app','hook-first','delivery-1','installation','created',1,
  '2026-03-05T07:00:00.000Z','hash-1','sealed-event-1','{"id":"5","login":"octo","type":"User"}','null','signed_webhook','synchronized',1);
INSERT INTO installation_events VALUES('event-2','github.com/1001/77','app','hook-first','delivery-2','installation','suspend',1,
  'later','hash-2','sealed-event-2','null','null','signed_webhook','waiting_sync',2);
-- Repository 101 is hidden through the bot's row, 104 through a row skipped with its account; 105's events are damaged.
INSERT INTO installed_repositories VALUES('app','101','77','acme/widgets','9001','acme',0,1,'2026-03-05T08:00:00.000Z','{"contents":"write"}','["push"]','2026-03-05T08:00:00.000Z',0);
INSERT INTO installed_repositories VALUES('bot','101',NULL,'acme/widgets','9001','acme',0,1,'2026-03-05T08:00:00.000Z','{"push":true}',NULL,'2026-03-05T08:00:00.000Z',1);
INSERT INTO installed_repositories VALUES('no-app-id','104',NULL,'acme/hidden','9001','acme',1,1,'2026-03-05T08:00:00.000Z',NULL,NULL,NULL,1);
INSERT INTO installed_repositories VALUES('bot','105',NULL,'acme/broken','9001','acme',0,1,'2026-03-05T08:00:00.000Z',NULL,'broken',NULL,0);
-- A sync running at the switch starts over; a retry keeps its due time; an outcome without a queue row is idle.
INSERT INTO installation_sync_jobs VALUES('app',4,3,'running',1,0,'lease',1772697600000,NULL);
INSERT INTO installation_sync_jobs VALUES('bot',2,2,'retry',3,1772697600000,NULL,0,'github_http_502');
INSERT INTO installation_syncs VALUES('app','2026-03-05T08:00:00.000Z',NULL,1);
INSERT INTO installation_syncs VALUES('bot',NULL,'github_http_502',NULL);
INSERT INTO installation_syncs VALUES('no-app-id','2026-03-05T08:00:00.000Z',NULL,0);
-- Trusts from before the ceiling get the level their development choice meant; an unknown level is skipped.
INSERT INTO trusted_organizations VALUES('9001','acme','admin','2026-03-06T08:00:00.000Z',NULL,1,'2026-03-06T08:00:00.000Z',NULL);
INSERT INTO trusted_organizations VALUES('9002','beta','admin','2026-03-06T08:00:00.000Z','model-1',0,'2026-03-06T08:00:00.000Z','develop');
INSERT INTO trusted_organizations VALUES('9003','gamma','admin','2026-03-06T08:00:00.000Z',NULL,0,'2026-03-06T08:00:00.000Z','everything');
INSERT INTO trusted_organizations VALUES('9004','delta','admin','2026-03-06T08:00:00.000Z',NULL,0,'2026-03-06T08:00:00.000Z',NULL);

CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('super_admin','project_admin')), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL,
  tenant_id TEXT, identity_id TEXT);
CREATE TABLE project_admin_assignments(user_id TEXT NOT NULL REFERENCES users(id), repository_id TEXT NOT NULL,
  PRIMARY KEY(user_id,repository_id));
CREATE TABLE project_admin_organizations(user_id TEXT NOT NULL REFERENCES users(id), owner_id TEXT NOT NULL,
  PRIMARY KEY(user_id,owner_id));
CREATE TABLE identity_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL,report TEXT NOT NULL);
CREATE TABLE principals(id TEXT PRIMARY KEY,kind TEXT NOT NULL,user_id TEXT UNIQUE,
  authorization_revision INTEGER NOT NULL DEFAULT 1,active INTEGER NOT NULL DEFAULT 1,project_id TEXT,tenant_id TEXT,maintenance TEXT);
CREATE TABLE scoped_grants(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT,project_id TEXT,scope TEXT NOT NULL,
  role TEXT NOT NULL,capabilities TEXT NOT NULL,source TEXT NOT NULL,grantor_id TEXT,policy TEXT NOT NULL,
  evidence TEXT NOT NULL,verified_at INTEGER NOT NULL,expires_at INTEGER,revoked_at INTEGER,installation_ref TEXT,installation_revision INTEGER);
CREATE TABLE external_identities(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,provider TEXT NOT NULL,host TEXT NOT NULL,
  connector TEXT NOT NULL,external_tenant TEXT NOT NULL,external_actor TEXT NOT NULL,display_name TEXT NOT NULL,
  credentials TEXT,status TEXT NOT NULL,verified_at INTEGER NOT NULL,expires_at INTEGER,refresh_expires_at INTEGER,verification_issues TEXT);
INSERT INTO identity_migrations VALUES(1, '2026-04-01T00:00:00.000Z', '{}');
INSERT INTO users VALUES('admin', 'Admin', 'hash-admin', 'super_admin', 1);
INSERT INTO users VALUES('pat', 'pat', 'hash-pat', 'project_admin', 0);
-- Only valid sessions move (4102444800000 is 2100-01-01).
INSERT INTO sessions VALUES('session-live', 'admin', 'csrf-1', 4102444800000, 'github.com:9001', NULL);
INSERT INTO sessions VALUES('session-old', 'admin', 'csrf-2', 1772697600000, NULL, NULL);
-- A deleted user's principal stays without its user; a kind nobody knows is skipped with its grants.
INSERT INTO principals VALUES('admin', 'human', 'admin', 3, 1, NULL, NULL, NULL);
INSERT INTO principals VALUES('pat', 'human', 'pat', 2, 0, NULL, NULL, NULL);
INSERT INTO principals VALUES('gone', 'human', 'gone', 5, 0, NULL, NULL, NULL);
INSERT INTO principals VALUES('svc', 'service', NULL, 1, 1, '101', 'github.com:9001', 'project automation');
INSERT INTO principals VALUES('robot', 'robot', NULL, 1, 1, NULL, NULL, NULL);
-- A manual delegation from before verification times (0), a derived grant waiting for verification (expiry 0), and the
-- skips: damaged capabilities, an unknown scope, and the principal skipped above.
INSERT INTO scoped_grants VALUES('legacy:repo:pat:101', 'pat', 'github.com:9001', '101', 'project', 'project_admin', '["config.write"]',
  'explicit_delegation', NULL, 'legacy', 'legacy manual repository grant', 0, NULL, NULL, NULL, NULL);
INSERT INTO scoped_grants VALUES('derived-1', 'admin', 'github.com:9001', '101', 'project', 'maintainer', '["tasks.read","tasks.write"]',
  'github_derived', NULL, 'github_permission', 'installation permission', 1772697600000, 0, NULL, 'github.com/1001/77', 3);
INSERT INTO scoped_grants VALUES('svc-grant', 'svc', 'github.com:9001', '101', 'project', 'service', '["tasks.read"]',
  'explicit_delegation', 'admin', 'tenant_maintained', 'project automation', 1772697600000, NULL, 1772784000000, NULL, NULL);
INSERT INTO scoped_grants VALUES('bad-capabilities', 'admin', NULL, NULL, 'platform', 'super_admin', 'all', 'console', NULL, 'role', 'role', 1772697600000, NULL, NULL, NULL, NULL);
INSERT INTO scoped_grants VALUES('bad-scope', 'admin', NULL, NULL, 'galaxy', 'super_admin', '[]', 'console', NULL, 'role', 'role', 1772697600000, NULL, NULL, NULL, NULL);
INSERT INTO scoped_grants VALUES('robot-grant', 'robot', NULL, NULL, 'platform', 'service', '[]', 'console', NULL, 'role', 'role', 1772697600000, NULL, NULL, NULL, NULL);
INSERT INTO external_identities VALUES('identity-gh', 'admin', 'github', 'github.com', 'oauth', 'github.com', '5', 'octo', 'sealed-identity', 'active',
  1772697600000, 4102444800000, NULL, '[{"installation":"github.com/1001/77","code":"github_rate_limited"}]');
INSERT INTO external_identities VALUES('identity-bad', 'admin', 'feishu', 'open.feishu.cn', 'c1:a1', 't1', 'u1', 'Bad', NULL, 'active',
  1772697600000, NULL, NULL, 'not json');
INSERT INTO project_admin_assignments VALUES('pat', '101');
INSERT INTO project_admin_organizations VALUES('pat', '9001');

-- GitHub member caches, as identityStorage() creates them (#1158). A retry wait of 0 is none; dirty counts stay.
CREATE TABLE github_installation_member_cache(
  installation_ref TEXT PRIMARY KEY,target_id TEXT NOT NULL,target_type TEXT NOT NULL,repository_selection TEXT NOT NULL,
  installation_revision INTEGER NOT NULL DEFAULT 0,owners_etag TEXT,owners_uncertain TEXT,
  synced_at INTEGER,checked_at INTEGER,dirty INTEGER NOT NULL DEFAULT 1,failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,next_retry_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE github_installation_owners(
  installation_ref TEXT NOT NULL,github_user_id TEXT NOT NULL,login TEXT NOT NULL,
  PRIMARY KEY(installation_ref,github_user_id));
CREATE TABLE github_repository_member_cache(
  installation_ref TEXT NOT NULL,repository_id TEXT NOT NULL,owner_id TEXT NOT NULL,full_name TEXT NOT NULL,
  tier TEXT NOT NULL,in_installation INTEGER NOT NULL DEFAULT 1,private INTEGER NOT NULL DEFAULT 1,
  sync_mode TEXT NOT NULL DEFAULT 'collaborators',etag TEXT,assignees_etag TEXT,
  synced_at INTEGER,checked_at INTEGER,dirty INTEGER NOT NULL DEFAULT 1,failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,next_retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(installation_ref,repository_id));
CREATE TABLE github_repository_collaborators(
  installation_ref TEXT NOT NULL,repository_id TEXT NOT NULL,github_user_id TEXT NOT NULL,login TEXT NOT NULL,
  role TEXT NOT NULL,role_etag TEXT,source TEXT NOT NULL DEFAULT 'collaborators',
  PRIMARY KEY(installation_ref,repository_id,github_user_id));
CREATE TABLE github_repository_assignees(
  installation_ref TEXT NOT NULL,repository_id TEXT NOT NULL,github_user_id TEXT NOT NULL,login TEXT NOT NULL,
  PRIMARY KEY(installation_ref,repository_id,github_user_id));
INSERT INTO github_installation_member_cache VALUES('github.com/1001/77', '9001', 'Organization', 'selected', 3, '"owners"', NULL,
  1772697600000, 1772784000000, 2, 0, NULL, 0);
INSERT INTO github_installation_member_cache VALUES('github.com/1001/78', '9002', 'Organization', 'all', 1, NULL, 'membership_unreadable',
  NULL, 1772784000000, 1, 3, 'github_rate_limited', 1772870400000);
INSERT INTO github_installation_member_cache VALUES('github.com/1001/79', '9003', 'User', 'all', 1, NULL, NULL, 'soon', NULL, 1, 0, NULL, 0);
INSERT INTO github_installation_owners VALUES('github.com/1001/77', '5', 'octo');
INSERT INTO github_repository_member_cache VALUES('github.com/1001/77', '101', '9001', 'acme/widgets', 'full', 1, 0, 'assignees', '"collab"', '"assign"',
  1772697600000, 1772697600000, 0, 0, NULL, 0);
INSERT INTO github_repository_member_cache VALUES('github.com/1001/77', '103', '9001', 'acme/other', 'everyone', 1, 1, 'collaborators', NULL, NULL,
  NULL, NULL, 1, 0, NULL, 0);
INSERT INTO github_repository_collaborators VALUES('github.com/1001/77', '101', '5', 'octo', 'maintain', '"role"', 'permission');
INSERT INTO github_repository_collaborators VALUES('github.com/1001/77', '101', '6', 'mona', 'write', NULL, 'guess');
INSERT INTO github_repository_assignees VALUES('github.com/1001/77', '101', '5', 'octo');

-- The task engine's tables as the last SQLite version left them (design/postgresql W2), without foreign keys so that
-- rows of tasks that do not import can be written.
CREATE TABLE tasks(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,summary TEXT NOT NULL,unique_key TEXT,
  input TEXT NOT NULL DEFAULT '{}',result TEXT,phase TEXT NOT NULL DEFAULT 'prepare',object_number INTEGER,head_sha TEXT,source_task_id TEXT,
  source_delivery_id TEXT,generation INTEGER,workspace_id TEXT,messages TEXT,claim_token TEXT,error_code TEXT,attempt INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL DEFAULT 0,retry_count INTEGER NOT NULL DEFAULT 0,retry_error_code TEXT,retry_cycle_started_at INTEGER,
  created_at TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL DEFAULT '',wait_count INTEGER NOT NULL DEFAULT 0,rate_limit_bucket TEXT,
  review_update_cursor INTEGER NOT NULL DEFAULT 0,model_started INTEGER NOT NULL DEFAULT 0,publication_started INTEGER NOT NULL DEFAULT 0,
  workflow_id TEXT,priority TEXT NOT NULL DEFAULT 'P2',queue_seq INTEGER NOT NULL DEFAULT 0);
CREATE TABLE task_metrics(task_id TEXT PRIMARY KEY,runtime_ms INTEGER NOT NULL DEFAULT 0,active_since INTEGER,complete INTEGER NOT NULL DEFAULT 1);
CREATE TABLE task_queue_counter(id INTEGER PRIMARY KEY,value INTEGER NOT NULL);
CREATE TABLE task_records(task_id TEXT PRIMARY KEY,contract TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,completed TEXT NOT NULL DEFAULT '[]',
  next_action TEXT,selections TEXT NOT NULL DEFAULT '[]',candidate TEXT,acceptance TEXT,pending TEXT,rounds INTEGER NOT NULL DEFAULT 0);
CREATE TABLE task_claims(task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,token TEXT NOT NULL,claimed_at TEXT NOT NULL);
CREATE TABLE task_children(parent_id TEXT NOT NULL,child_id TEXT PRIMARY KEY,created_at TEXT NOT NULL);
CREATE TABLE task_child_events(id INTEGER PRIMARY KEY,parent_id TEXT NOT NULL,child_id TEXT NOT NULL,status TEXT NOT NULL,reason TEXT,created_at TEXT NOT NULL);
CREATE TABLE task_merge_requests(task_id TEXT PRIMARY KEY,expected_sha TEXT NOT NULL,method TEXT NOT NULL,actor TEXT NOT NULL,revision INTEGER NOT NULL,
  state TEXT NOT NULL,next_run_at INTEGER NOT NULL DEFAULT 0,error TEXT,updated_at TEXT NOT NULL);
CREATE TABLE role_run_leases(scope TEXT PRIMARY KEY,task_id TEXT NOT NULL,epoch INTEGER NOT NULL,run_id TEXT NOT NULL,claim_token TEXT,updated_at TEXT NOT NULL);
CREATE TABLE role_run_tokens(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,lease_epoch INTEGER NOT NULL,role TEXT,capabilities TEXT NOT NULL,issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
  revoked_at INTEGER,revoke_reason TEXT);
CREATE TABLE task_history(id INTEGER PRIMARY KEY,task_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL,run_id TEXT,
  actor TEXT NOT NULL DEFAULT 'legacy_unknown',source_ref TEXT,caused_by TEXT NOT NULL DEFAULT '[]',schema_version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE task_logs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT '',content_ref TEXT,run_id TEXT,role TEXT);
-- A queued review waiting for the running task, never updated (its update time is empty), with the ticket it has.
INSERT INTO tasks(id,repository_id,kind,status,summary,input,next_run_at,created_at,updated_at,model_started,queue_seq,priority) VALUES('t-review','101','review','queued',
  'Review #5','{"target":{"type":"pull_request","number":5},"wait_for_review":"t-run"}',1772697600000,'2026-03-06T08:00:00.000Z','',1,7,'P1');
-- A running task with its run time; a ticket of 0 stays 0 until it enters the queue again.
INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,created_at,updated_at,claim_token) VALUES('t-run','101','develop','running','Develop',
  '{"target":{"type":"issue","number":6}}','{"ok":true}','2026-03-06T09:00:00.000Z','2026-03-06T09:30:00.000Z','claim-1');
INSERT INTO task_metrics VALUES('t-run',5000,1772787600000,0);
-- Skipped: a project that did not import, input that is not JSON, JSON PostgreSQL refuses, an unknown priority.
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at) VALUES('t-orphan','102','review','queued','Orphan','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at) VALUES('t-text','101','review','failed','Text','not json','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at) VALUES('t-nul','101','review','failed','Nul','{"a":"\u0000"}','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,priority) VALUES('t-urgent','101','review','queued','Urgent','2026-03-06T08:00:00.000Z','P9');
-- Creation times that do not read: the update time stands in, then the first audit entry naming the project, then the epoch.
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('t-undated','101','review','completed','Undated','','2026-03-07T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('t-registered','106','review','completed','Registered','yesterday','');
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('t-unknown','107','review','completed','Unknown','','');
CREATE TABLE audit(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, repository_id TEXT, action TEXT NOT NULL, resource_id TEXT NOT NULL, created_at TEXT NOT NULL);
INSERT INTO audit VALUES('audit-2','admin','106','repository.policy','106','2026-02-02T08:00:00.000Z');
INSERT INTO audit VALUES('audit-1','admin','106','repository.added','106','2026-02-01T08:00:00.000Z');
INSERT INTO audit VALUES('audit-0','admin','106','repository.added','106','');
-- The ledger of the legacy project memory migration, kept for projects whose memories have not all moved yet.
CREATE TABLE project_memory_migrations(memory_id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, note_path TEXT, status TEXT NOT NULL, migrated_at TEXT NOT NULL);
INSERT INTO project_memory_migrations VALUES('memory-1','101','memory/widgets.md','migrated','2026-03-01T08:00:00.000Z');
INSERT INTO project_memory_migrations VALUES('memory-2','101',NULL,'skipped','2026-03-01T08:00:01.000Z');
INSERT INTO project_memory_migrations VALUES('memory-3','101',NULL,'skipped','later');
INSERT INTO task_queue_counter VALUES(1,9);
INSERT INTO task_records(task_id,contract,completed) VALUES('t-review','{"goal":"Review #5","scope":[]}','["read"]');
INSERT INTO task_records(task_id,contract) VALUES('t-orphan','{"goal":"Orphan"}');
-- Not imported: the first start takes back what was running.
INSERT INTO task_claims VALUES('t-run','101','claim-1','2026-03-06T09:00:00.000Z');
INSERT INTO task_children VALUES('t-review','t-run','2026-03-06T09:00:00.000Z');
INSERT INTO task_child_events VALUES(5,'t-review','t-run','running',NULL,'2026-03-06T09:00:00.000Z');
INSERT INTO task_child_events VALUES(6,'t-text','t-run','failed','bad','2026-03-06T09:00:00.000Z');
INSERT INTO task_merge_requests VALUES('t-review','abc','squash','octo',1,'waiting',0,NULL,'2026-03-06T08:00:00.000Z');
-- Epochs are unique per task: a second scope with the same one is skipped.
INSERT INTO role_run_leases VALUES('scope-a','t-run',1,'run-1','claim-1','2026-03-06T09:00:00.000Z');
INSERT INTO role_run_leases VALUES('scope-b','t-run',1,'run-2',NULL,'2026-03-06T09:00:00.000Z');
INSERT INTO role_run_tokens VALUES('token-1','hash-1','github.com:9001','101','t-run','run-1',1,'developer','["github.read"]',1772787600000,1772791200000,NULL,NULL);
INSERT INTO task_history VALUES(10,'t-review','created','{"status":"queued"}','2026-03-06T08:00:00.000Z',NULL,'system',NULL,'[]',1);
INSERT INTO task_history VALUES(11,'t-review','progress','{"status":"queued","phase":"prepare"}','2026-03-06T08:00:01.000Z',NULL,'engine',NULL,'[{"id":10}]',1);
INSERT INTO task_history VALUES(12,'t-text','created','{}','2026-03-06T08:00:00.000Z',NULL,'system',NULL,'[]',1);
INSERT INTO task_history VALUES(13,'t-run','created','{}','yesterday',NULL,'system',NULL,'[]',1);
-- Logs keep their rowid order, which their ids do not have.
INSERT INTO task_logs VALUES('log-b','t-run','first','2026-03-06T09:00:00.000Z',NULL,'run-1','developer');
INSERT INTO task_logs VALUES('log-a','t-run','second','2026-03-06T09:00:01.000Z',NULL,'run-1','developer');
-- The trajectory index (W2 §4.6), as trajectories.ts and tool-results.ts created it. A file left open is imported without
-- an owner, for the first sealer; counts that do not parse and a blob time that does not read skip their rows; a tool
-- result's source_context is not kept.
CREATE TABLE trajectory_files(id TEXT PRIMARY KEY,repository_id TEXT,task_id TEXT,run_id TEXT,conversation_id TEXT,turn_id TEXT,
  path TEXT NOT NULL,created_at TEXT NOT NULL,closed_at TEXT,bytes INTEGER,records INTEGER,last_sha256 TEXT,counts TEXT,expired_at TEXT,deleted_at TEXT);
INSERT INTO trajectory_files VALUES('f-open','101','t-run','run-1',NULL,NULL,'101/t-run/run-1-a.jsonl','2026-03-06T09:00:00.000Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO trajectory_files VALUES('f-closed','101','t-run','run-1',NULL,NULL,'101/t-run/run-1-b.jsonl','2026-03-06T09:00:00.000Z','2026-03-06T10:00:00.000Z',120,2,'aa','{"event":[2,120]}','2026-04-06T00:00:00.000Z',NULL);
INSERT INTO trajectory_files VALUES('f-bad','101',NULL,NULL,'chat-1','turn-1','conversations/chat-1/turn-1.jsonl','2026-03-06T09:00:00.000Z','2026-03-06T09:10:00.000Z',10,1,'bb','{broken',NULL,NULL);
CREATE TABLE trajectory_usage(repository_id TEXT NOT NULL,kind TEXT NOT NULL,count INTEGER NOT NULL DEFAULT 0,bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(repository_id,kind));
INSERT INTO trajectory_usage VALUES('101','files',1,120);
INSERT INTO trajectory_usage VALUES('101','records:event',2,120);
CREATE TABLE trajectory_blobs(repository_id TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(repository_id,sha256));
INSERT INTO trajectory_blobs VALUES('101','1111111111111111111111111111111111111111111111111111111111111111',33,'2026-03-06T09:00:00.000Z');
INSERT INTO trajectory_blobs VALUES('101','2222222222222222222222222222222222222222222222222222222222222222',10,'later');
CREATE TABLE tool_result_files(file TEXT PRIMARY KEY,owner TEXT NOT NULL,source TEXT NOT NULL,repository_id TEXT,task_id TEXT,conversation_id TEXT,
  bytes INTEGER NOT NULL,created_at TEXT NOT NULL,source_context TEXT NOT NULL,expires_at TEXT,UNIQUE(owner,source));
INSERT INTO tool_result_files VALUES('result:aaaa','owner-1','run_command:op-1','101','t-run',NULL,500,'2026-03-06T09:00:00.000Z','{}','2026-03-07T09:00:00.000Z');
-- Management commands, conversations and onboarding (W4c), as management/storage.ts and onboarding/service.ts created them.
-- A command left waiting for the retired approval fails; a running message is interrupted; messages and start requests keep
-- their rowid order as seq; an event whose message is not imported goes with it; an exchanging manifest state failed.
CREATE TABLE management_policies(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 1,approval_operations TEXT NOT NULL DEFAULT '[]',
  role_fields TEXT NOT NULL DEFAULT '["enabled","controller","roles","skills"]');
INSERT INTO management_policies VALUES('github.com:9001',2,'[]','["enabled","roles"]');
CREATE TABLE management_commands(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT,project_id TEXT NOT NULL,channel TEXT NOT NULL,
  operation TEXT NOT NULL,target TEXT NOT NULL,arguments TEXT NOT NULL,expected_revision TEXT NOT NULL,idempotency_key TEXT NOT NULL,parameter_hash TEXT NOT NULL,
  authorization_revision INTEGER NOT NULL,execution_fence TEXT NOT NULL,source_conversation TEXT NOT NULL,source_message TEXT NOT NULL,state TEXT NOT NULL,result TEXT,
  before_revision TEXT,after_revision TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(principal_id,idempotency_key));
INSERT INTO management_commands VALUES('cmd-done','p1','github.com:9001','101','web','project.update','{"project_id":"101"}','{}','r1','k1','h1',1,'f','conv-1','m1','succeeded','{"ok":true}','r1','r2','2026-03-06T09:00:00.000Z','2026-03-06T09:00:01.000Z');
INSERT INTO management_commands VALUES('cmd-wait','p1','github.com:9001','101','web','project.update','{"project_id":"101"}','{}','r1','k2','h2',1,'f','conv-1','m1','awaiting_approval',NULL,'r1',NULL,'2026-03-06T09:01:00.000Z','2026-03-06T09:01:00.000Z');
CREATE TABLE management_conversations(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,tenant_id TEXT NOT NULL,scope TEXT NOT NULL,created_at TEXT NOT NULL,title TEXT,title_revision INTEGER);
INSERT INTO management_conversations VALUES('conv-1','p1','github.com:9001','platform','2026-03-06T08:59:00.000Z','Setup',1);
CREATE TABLE management_messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES management_conversations(id),source_message TEXT NOT NULL,input TEXT NOT NULL,
  state TEXT NOT NULL,authorization_revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,input_hash TEXT,UNIQUE(conversation_id,source_message));
INSERT INTO management_messages(rowid,id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,input_hash) VALUES(7,'msg-z','conv-1','m1','{"content":"hi"}','completed',1,'2026-03-06T09:00:00.000Z','2026-03-06T09:00:02.000Z','ih');
INSERT INTO management_messages(rowid,id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,input_hash) VALUES(9,'msg-a','conv-1','m2','{"content":"more"}','running',1,'2026-03-06T09:05:00.000Z','2026-03-06T09:05:00.000Z',NULL);
INSERT INTO management_messages(rowid,id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at,input_hash) VALUES(11,'msg-bad','conv-1','m3','{}','completed',1,'soon','2026-03-06T09:05:00.000Z',NULL);
CREATE TABLE management_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL REFERENCES management_messages(id),type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);
INSERT INTO management_events VALUES(40,'msg-z','reply','{"text":"hello"}','2026-03-06T09:00:02.000Z');
INSERT INTO management_events VALUES(41,'msg-bad','reply','{"text":"lost"}','2026-03-06T09:05:01.000Z');
CREATE TABLE onboarding_sessions(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,conversation_id TEXT NOT NULL,state TEXT NOT NULL,questions TEXT,
  created_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,closed_by TEXT,closed_at TEXT);
INSERT INTO onboarding_sessions VALUES('s1','103','conv-1','closed',NULL,'p1','2026-03-05T09:00:00.000Z','2026-03-05T10:00:00.000Z','p1','2026-03-05T10:00:00.000Z');
CREATE TABLE onboarding_plans(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES onboarding_sessions(id),repository_id TEXT NOT NULL,version INTEGER NOT NULL,
  plan TEXT NOT NULL,message_id TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(repository_id,version));
INSERT INTO onboarding_plans VALUES('plan-1','s1','103',1,'{"capability_ceiling":{"value":"issue"}}','msg-z','p1','2026-03-05T09:30:00.000Z');
CREATE TABLE onboarding_applications(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL UNIQUE REFERENCES onboarding_plans(id),repository_id TEXT NOT NULL,version INTEGER NOT NULL,
  confirmed_by TEXT NOT NULL,confirmed_at TEXT NOT NULL,changes TEXT NOT NULL,options TEXT NOT NULL);
INSERT INTO onboarding_applications VALUES('app-1','plan-1','103',1,'p1','2026-03-05T09:40:00.000Z','[]','{}');
CREATE TABLE onboarding_receipts(application_id TEXT NOT NULL REFERENCES onboarding_applications(id),item TEXT NOT NULL,position INTEGER NOT NULL,state TEXT NOT NULL,
  error TEXT,detail TEXT,executed_by TEXT,attempts INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,PRIMARY KEY(application_id,item));
INSERT INTO onboarding_receipts VALUES('app-1','start',0,'pending','start_approval_pending','{"request_id":"req-1"}','p1',1,'2026-03-05T09:40:00.000Z');
INSERT INTO onboarding_receipts VALUES('app-1','labels',1,'running',NULL,NULL,'p1',1,'2026-03-05T09:40:01.000Z');
CREATE TABLE onboarding_requests(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,application_id TEXT REFERENCES onboarding_applications(id),requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,state TEXT NOT NULL,decided_by TEXT,decided_at TEXT,reason TEXT,decision TEXT,summary TEXT,updated_at TEXT NOT NULL);
INSERT INTO onboarding_requests(rowid,id,repository_id,application_id,requested_by,requested_at,state,decided_by,decided_at,reason,decision,summary,updated_at)
  VALUES(5,'req-1','103','app-1','p1','2026-03-05T09:40:00.000Z','pending',NULL,NULL,NULL,NULL,NULL,'2026-03-05T09:40:00.000Z');
CREATE TABLE app_manifest_states(state TEXT PRIMARY KEY,user_id TEXT NOT NULL,account_id TEXT NOT NULL,endpoint_id TEXT NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL,
  scope_owner_id TEXT,mode TEXT NOT NULL DEFAULT 'onboarding',return_path TEXT);
INSERT INTO app_manifest_states VALUES('manifest-1','u1','app','hook-first',1772800000000,'exchanging',NULL,'onboarding','/#/settings/onboarding/2');
-- Event intake (design/postgresql W5), as the last SQLite version left it. Rows of project 102 (not imported) are
-- skipped with everything that references them; the stopped process's claims are released, terminal rows stay.
CREATE TABLE deliveries(id TEXT PRIMARY KEY,account_id TEXT,endpoint_id TEXT,repository_id TEXT,delivery_id TEXT NOT NULL,event TEXT NOT NULL,
  route TEXT NOT NULL,status TEXT NOT NULL,duplicate INTEGER NOT NULL,received_at TEXT NOT NULL,http_status INTEGER NOT NULL,request_headers TEXT NOT NULL,
  payload BLOB NOT NULL,body_complete INTEGER NOT NULL,response TEXT NOT NULL,payload_sha256 TEXT,payload_bytes INTEGER,payload_removed_at TEXT,
  payload_ref TEXT,payload_summary TEXT,dispatch_payload_sha256 TEXT);
CREATE TABLE processed_deliveries(account_id TEXT NOT NULL,endpoint_id TEXT NOT NULL,delivery_id TEXT NOT NULL,PRIMARY KEY(account_id,endpoint_id,delivery_id));
CREATE TABLE webhook_inbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,delivery_record_id TEXT NOT NULL UNIQUE,queue_key TEXT NOT NULL,account_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,repository_id TEXT,delivery_id TEXT NOT NULL,event TEXT NOT NULL,action TEXT NOT NULL DEFAULT '',state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE TABLE event_subscriptions(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,task_id TEXT NOT NULL,thread_key TEXT,object_type TEXT,object_number INTEGER,
  events TEXT NOT NULL,hints TEXT NOT NULL DEFAULT '{}',note TEXT NOT NULL DEFAULT '',state TEXT NOT NULL DEFAULT 'active',timeout_at INTEGER NOT NULL,
  wake_reason TEXT,matched_delivery_id TEXT,matched_event TEXT,matched_summary TEXT,created_by TEXT NOT NULL DEFAULT 'agent',created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,resolved_at TEXT);
CREATE TABLE external_clients(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,auth_type TEXT NOT NULL,secret_hash TEXT,trust TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,version INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,public_key TEXT,permissions TEXT NOT NULL DEFAULT '{}');
CREATE TABLE external_grants(id TEXT PRIMARY KEY,client_id TEXT NOT NULL,request_id TEXT NOT NULL,identity TEXT,created_at INTEGER NOT NULL,state TEXT NOT NULL,
  token_hash TEXT,expires_at TEXT,UNIQUE(client_id,request_id));
CREATE TABLE external_subscriptions(id TEXT PRIMARY KEY,client_id TEXT NOT NULL,repository_id TEXT NOT NULL,name TEXT NOT NULL,url TEXT NOT NULL,
  secret TEXT NOT NULL,filters TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,version INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL);
CREATE TABLE external_deliveries(id TEXT PRIMARY KEY,subscription_id TEXT NOT NULL,repository_id TEXT NOT NULL,source_id TEXT NOT NULL,version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,http_status INTEGER,error TEXT,
  created_at TEXT NOT NULL,UNIQUE(subscription_id,source_id));
CREATE TABLE external_event_cursors(client_id TEXT PRIMARY KEY,last_sequence INTEGER NOT NULL DEFAULT 0);
CREATE TABLE external_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,source_id TEXT NOT NULL,repository_id TEXT NOT NULL,delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,UNIQUE(repository_id,delivery_id));
-- A body kept in its row, one in its own file, a refused request of no project whose body was removed; skipped: a project
-- that did not import, a time that does not read.
INSERT INTO deliveries(rowid,id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,
  body_complete,response) VALUES(11,'d-kept','app','hook-first','101','gh-1','issues','app','accepted',0,'2026-12-06T08:00:00.000Z',202,'{}',X'7B226E223A317D',1,'{"ok":true}');
INSERT INTO deliveries VALUES('d-file','app','hook-first','101','gh-2','pull_request','app','accepted',0,'2026-12-06T08:01:00.000Z',202,'{}',X'',1,'{}',
  'abc',4096,NULL,'101/d-/d-file','{"action":"opened"}','def');
INSERT INTO deliveries VALUES('d-refused',NULL,'hook-first',NULL,'gh-3','push','app','rejected',0,'2026-12-06T08:02:00.000Z',401,'{}',X'',0,'{}',
  NULL,NULL,'2026-12-07T08:00:00.000Z',NULL,NULL,NULL);
INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,
  body_complete,response) VALUES('d-orphan','app','hook-first','102','gh-4','issues','app','accepted',0,'2026-12-06T08:03:00.000Z',202,'{}',X'7B7D',1,'{}');
INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,
  body_complete,response) VALUES('d-undated','app','hook-first','101','gh-5','issues','app','accepted',0,'later',202,'{}',X'7B7D',1,'{}');
INSERT INTO processed_deliveries VALUES('app','hook-first','gh-1');
INSERT INTO processed_deliveries VALUES('app','hook-first','gh-2');
-- The head the stopped process was handling waits again; a completed row stays; an orphan's row goes with it.
INSERT INTO webhook_inbox VALUES(5,'d-kept','repo:101','app','hook-first','101','gh-1','issues','opened','processing',1,0,NULL,1765008000000,1765008000001);
INSERT INTO webhook_inbox VALUES(7,'d-file','repo:101','app','hook-first','101','gh-2','pull_request','opened','completed',1,0,NULL,1765008060000,1765008060001);
INSERT INTO webhook_inbox VALUES(9,'d-orphan','repo:102','app','hook-first','102','gh-4','issues','','pending',0,0,NULL,1765008180000,1765008180000);
INSERT INTO event_subscriptions(rowid,id,repository_id,task_id,events,timeout_at,created_at,updated_at) VALUES(3,'sub-active','101','t-run','["issues"]',
  1765094400000,'2026-12-06T08:00:00.000Z','2026-12-06T08:00:00.000Z');
INSERT INTO event_subscriptions(rowid,id,repository_id,task_id,events,state,timeout_at,matched_delivery_id,created_at,updated_at,resolved_at) VALUES(4,
  'sub-matched','101','t-review','["pull_request"]','matched',1765094400000,'gh-2','2026-12-06T08:00:00.000Z','2026-12-06T08:01:00.000Z','2026-12-06T08:01:00.000Z');
INSERT INTO event_subscriptions(id,repository_id,task_id,events,timeout_at,created_at,updated_at) VALUES('sub-orphan','102','t-orphan','["issues"]',
  1765094400000,'2026-12-06T08:00:00.000Z','2026-12-06T08:00:00.000Z');
INSERT INTO external_clients VALUES('client-1','101','CI','private_key_jwt',NULL,'trusted',1,2,'2026-12-01T00:00:00.000Z','PUBLIC KEY','{"issues":"write"}');
INSERT INTO external_clients VALUES('client-orphan','102','Gone','private_key_jwt',NULL,'trusted',1,1,'2026-12-01T00:00:00.000Z',NULL,'{}');
-- A grant's creation stays in milliseconds (the quota counts in them); its expiry becomes a time.
INSERT INTO external_grants VALUES('grant-1','client-1','req-1','jti-1',1764979200000,'issued','hash-1','2026-12-06T01:00:00.000Z');
INSERT INTO external_grants VALUES('grant-2','client-1','req-2',NULL,1764979300000,'failed',NULL,NULL);
INSERT INTO external_grants VALUES('grant-orphan','client-orphan','req-1',NULL,1764979200000,'failed',NULL,NULL);
INSERT INTO external_subscriptions VALUES('xsub-1','client-1','101','Hook','https://ci.example/hook','sealed-secret','{}',1,1,'2026-12-01T00:00:00.000Z');
-- A send the stopped process had started is retried.
INSERT INTO external_deliveries VALUES('xd-1','xsub-1','101','d-kept',1,'sending',1,0,NULL,NULL,'2026-12-06T08:00:00.000Z');
INSERT INTO external_deliveries VALUES('xd-orphan','xsub-1','101','d-orphan',1,'pending',0,0,NULL,NULL,'2026-12-06T08:03:00.000Z');
INSERT INTO external_event_cursors VALUES('client-1',3);
INSERT INTO external_event_cursors VALUES('client-orphan',1);
INSERT INTO external_events VALUES(3,'d-kept','101','gh-1','2026-12-06T08:00:00.000Z');
INSERT INTO external_events VALUES(4,'d-orphan','102','gh-4','2026-12-06T08:03:00.000Z');

-- Models, metering and the public board (W8).
CREATE TABLE models(id TEXT PRIMARY KEY,repository_id TEXT,api_url TEXT NOT NULL,model_name TEXT NOT NULL,api_key TEXT,version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,restricted INTEGER NOT NULL DEFAULT 0,provider_name TEXT);
CREATE TABLE model_projects(model_id TEXT NOT NULL,repository_id TEXT NOT NULL,PRIMARY KEY(model_id,repository_id));
CREATE TABLE model_pricing(model_id TEXT PRIMARY KEY,currency TEXT NOT NULL,input_per_million REAL NOT NULL,output_per_million REAL NOT NULL,cache_per_million REAL NOT NULL);
CREATE TABLE model_catalog_overrides(model_id TEXT PRIMARY KEY,mode TEXT NOT NULL DEFAULT 'auto',catalog_ref TEXT,capabilities TEXT NOT NULL DEFAULT '{}',pricing TEXT,
  interface_type TEXT,auth_header TEXT);
CREATE TABLE model_catalog_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL DEFAULT 0,fetched_at TEXT,last_attempt_at TEXT,last_error TEXT,
  rejected INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,data TEXT);
CREATE TABLE model_requests(id TEXT PRIMARY KEY,task_id TEXT,repository_id TEXT,request_id TEXT NOT NULL,model_id TEXT NOT NULL,model_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,finished_at TEXT,http_status INTEGER,state TEXT NOT NULL DEFAULT 'pending',input_tokens INTEGER,output_tokens INTEGER,
  cached_input_tokens INTEGER,currency TEXT,input_per_million REAL,output_per_million REAL,cache_per_million REAL,cost REAL,service_role_id TEXT,
  run_id TEXT,request_snapshot TEXT,response_snapshot TEXT,request_ref TEXT,response_ref TEXT,conversation_id TEXT,role_id TEXT,source_message TEXT,
  external_key TEXT,accounting_source TEXT NOT NULL DEFAULT 'native');
CREATE TABLE board_fields(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL);
CREATE TABLE board_options(id TEXT PRIMARY KEY,field_id TEXT NOT NULL,name TEXT NOT NULL,position INTEGER NOT NULL,UNIQUE(field_id,name),UNIQUE(field_id,id));
CREATE TABLE board_values(user_id TEXT NOT NULL,repository_id TEXT NOT NULL,object_type TEXT NOT NULL,object_number INTEGER NOT NULL,field_id TEXT NOT NULL,
  option_id TEXT NOT NULL,PRIMARY KEY(user_id,repository_id,object_type,object_number,field_id));
CREATE TABLE board_views(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL,group_by TEXT NOT NULL DEFAULT 'bot_stage',filters TEXT NOT NULL DEFAULT '[]',
  hidden_columns TEXT NOT NULL DEFAULT '[]');
CREATE TABLE public_board_consents(account_id TEXT NOT NULL,repository_id TEXT NOT NULL,PRIMARY KEY(account_id,repository_id));
CREATE TABLE public_board_jobs(account_id TEXT NOT NULL,repository_id TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1,collected_generation INTEGER NOT NULL DEFAULT 0,
  active_path TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,last_error TEXT,last_collected_at INTEGER NOT NULL DEFAULT 0,
  dirty_scopes TEXT NOT NULL DEFAULT '',redaction_fingerprint TEXT,PRIMARY KEY(account_id,repository_id));
CREATE TABLE public_board_settings(repository_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL,enabled_explicit INTEGER NOT NULL DEFAULT 1,config_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT,updated_by TEXT);
CREATE TABLE public_board_extensions(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,slug TEXT NOT NULL,title TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,command TEXT NOT NULL DEFAULT '',output_dir TEXT,routing_mode TEXT NOT NULL DEFAULT 'static',revision INTEGER NOT NULL DEFAULT 1,
  triggers_json TEXT NOT NULL DEFAULT '{}',runtime_json TEXT NOT NULL DEFAULT '{}',next_scheduled_at INTEGER,pending_trigger_json TEXT,pending_trigger_at INTEGER,
  last_collected_at INTEGER,last_status TEXT,last_error TEXT,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
  UNIQUE(repository_id,slug));
CREATE TABLE public_board_extension_runs(id TEXT PRIMARY KEY,extension_id TEXT NOT NULL,repository_id TEXT NOT NULL,mode TEXT NOT NULL,trigger_kind TEXT NOT NULL,
  trigger_ref TEXT,status TEXT NOT NULL,started_at INTEGER,finished_at INTEGER,duration_ms INTEGER,output_bytes INTEGER NOT NULL DEFAULT 0,
  output_files INTEGER NOT NULL DEFAULT 0,log_excerpt TEXT,preview_json TEXT,error_code TEXT,error_message TEXT,created_at TEXT NOT NULL);
INSERT INTO models VALUES('m-shared',NULL,'https://api.example.com/v1','gpt-x','sealed-key',2,'2026-12-01T08:00:00.000Z',1,'example');
INSERT INTO models VALUES('m-101','101','https://llm.acme.test/v1','acme-1',NULL,1,'2026-12-01T09:00:00.000Z',0,'acme');
INSERT INTO models VALUES('m-orphan','102','https://llm.acme.test/v1','acme-2','sealed',1,'2026-12-01T09:00:00.000Z',0,'acme');
INSERT INTO models VALUES('m-undated',NULL,'https://api.example.com/v1','gpt-y','sealed',1,'someday',0,'example');
INSERT INTO model_projects VALUES('m-shared','101');
INSERT INTO model_projects VALUES('m-shared','102');
INSERT INTO model_projects VALUES('m-orphan','101');
INSERT INTO model_pricing VALUES('m-101','USD',1.25,2.5,0.125);
INSERT INTO model_pricing VALUES('m-orphan','CNY',1,2,0.1);
INSERT INTO model_catalog_overrides VALUES('m-shared','manual','example/gpt-x','{"reasoning":true}',NULL,'openai-responses','bearer');
INSERT INTO model_catalog_snapshot VALUES(1,4,'2026-12-05T08:00:00.000Z','2026-12-06T08:00:00.000Z','catalog_http_503',2,1,'[{"ref":"example/gpt-x"}]');
INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,input_tokens,output_tokens,
  cached_input_tokens,currency,input_per_million,output_per_million,cache_per_million,cost,run_id,request_snapshot)
  VALUES('r-task','t-run','101','req-1','m-101','acme-1','2026-12-06T08:00:00.000Z','2026-12-06T08:00:02.500Z',200,'succeeded',1200,300,100,'USD',1.25,2.5,0.125,0.0022375,'run-1','{"messages":[]}');
INSERT INTO model_requests(id,repository_id,service_role_id,request_id,model_id,model_name,requested_at,state,conversation_id,role_id,source_message,external_key,accounting_source)
  VALUES('r-service',NULL,'management-assistant','req-2','m-shared','gpt-x','2026-12-06T08:01:00.000Z','pending','conv-1','management-assistant','msg-1','codex:1','codex_events');
INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state) VALUES('r-gone','t-missing','101','req-3','m-101','acme-1','2026-12-06T08:02:00.000Z','failed');
INSERT INTO model_requests(id,repository_id,request_id,model_id,model_name,requested_at,state) VALUES('r-orphan','102','req-4','m-orphan','acme-2','2026-12-06T08:03:00.000Z','succeeded');
INSERT INTO model_requests(id,repository_id,request_id,model_id,model_name,requested_at,state) VALUES('r-undated','101','req-5','m-101','acme-1','later','succeeded');
INSERT INTO board_fields VALUES('field-1','admin','Priority');
INSERT INTO board_options VALUES('option-1','field-1','High',0);
INSERT INTO board_values VALUES('admin','101','issue',5,'field-1','option-1');
INSERT INTO board_values VALUES('admin','101','issue',6,'field-1','option-gone');
INSERT INTO board_views VALUES('view-1','admin','Mine','bot_stage','[]','["done"]');
INSERT INTO public_board_consents VALUES('app','101');
INSERT INTO public_board_consents VALUES('no-app-id','104');
INSERT INTO public_board_jobs VALUES('app','101',7,6,'/data/public-boards/app/101/snapshot-a',0,1765008000000,NULL,1765007000000,'issues,pulls','fp-1');
INSERT INTO public_board_jobs VALUES('no-app-id','104',1,0,NULL,0,0,NULL,0,'all',NULL);
INSERT INTO public_board_settings VALUES('101',1,1,'{"stale_days":14}',3,'2026-12-01T08:00:00.000Z','admin');
INSERT INTO public_board_settings VALUES('106',0,0,'{}',1,NULL,NULL);
INSERT INTO public_board_extensions(id,repository_id,slug,title,command,triggers_json,pending_trigger_json,pending_trigger_at,created_by,updated_by,created_at,updated_at)
  VALUES('ext-1','101','stats','Stats','npm run stats','{"webhooks":[]}','{"triggerKind":"webhook"}',1765008000000,'admin','admin','2026-12-01T08:00:00.000Z','2026-12-02T08:00:00.000Z');
INSERT INTO public_board_extensions(id,repository_id,slug,title,created_by,updated_by,created_at,updated_at)
  VALUES('ext-undated','101','later','Later','admin','admin','soon','2026-12-02T08:00:00.000Z');
INSERT INTO public_board_extension_runs VALUES('run-1','ext-1','101','publish','manual',NULL,'running',1765008000000,NULL,NULL,0,0,NULL,NULL,NULL,NULL,'2026-12-06T08:00:00.000Z');
INSERT INTO public_board_extension_runs VALUES('run-2','ext-1','101','dry_run','manual',NULL,'succeeded',1765007000000,1765007005000,5000,1024,3,'ok','{"files":3}',NULL,NULL,'2026-12-06T07:43:20.000Z');
INSERT INTO public_board_extension_runs VALUES('run-orphan','ext-undated','101','publish','schedule',NULL,'failed',1765007000000,NULL,NULL,0,0,NULL,NULL,'x','y','2026-12-06T07:43:20.000Z');
UPDATE settings SET value=json_set(value,'$.phases.model_requests',json('{"cursor":0,"finished_at":"2026-06-02T00:00:00.000Z"}')) WHERE key='trajectory_migration';
-- Chat channels: a connector, a group and its ledger; the inbox row, send, sync lease, turn and task-result callback the stopped
-- process held are released, rows that do not fit or lost their parent are skipped.
CREATE TABLE channel_credentials(id TEXT PRIMARY KEY,sealed TEXT NOT NULL);
INSERT INTO channel_credentials VALUES('cred-1','sealed-feishu-credential');
CREATE TABLE channel_connectors(id TEXT PRIMARY KEY,provider TEXT NOT NULL,app_id TEXT NOT NULL,installation_tenant TEXT NOT NULL,bot_open_id TEXT NOT NULL,
  application_type TEXT NOT NULL,transport TEXT NOT NULL,credential_ref TEXT NOT NULL,enabled INTEGER NOT NULL,revision INTEGER NOT NULL,last_received_at INTEGER,
  last_error TEXT,created_at INTEGER NOT NULL);
INSERT INTO channel_connectors VALUES('conn-1','feishu','cli_app','tenant-1','ou_bot','enterprise','http','cred-1',1,3,NULL,NULL,1772600000000);
CREATE TABLE channel_inbox(id TEXT PRIMARY KEY,connector_id TEXT NOT NULL,event_id TEXT NOT NULL,dedup_key TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,
  error TEXT,conversation_id TEXT,message_id TEXT,created_at INTEGER NOT NULL,chat_ref TEXT);
INSERT INTO channel_inbox VALUES('in-done','conn-1','ev-1','message:om_1','sealed-event-1','completed',NULL,NULL,NULL,1772600000001,'chat-1');
INSERT INTO channel_inbox VALUES('in-run','conn-1','ev-2','message:om_2','sealed-event-2','running',NULL,NULL,NULL,1772600000002,'chat-1');
CREATE TABLE channel_outbox(id TEXT PRIMARY KEY,connector_id TEXT NOT NULL,idempotency_key TEXT NOT NULL UNIQUE,source_event TEXT,payload TEXT NOT NULL,
  state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL,last_error TEXT,remote_message_id TEXT,created_at INTEGER NOT NULL);
INSERT INTO channel_outbox VALUES('out-send','conn-1','key-1','in-run','sealed-outbox','sending',1,1772600600000,NULL,NULL,1772600000003);
CREATE TABLE channel_chats(id TEXT PRIMARY KEY,provider TEXT NOT NULL,app_id TEXT NOT NULL,installation_tenant TEXT NOT NULL,chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,connector_id TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,last_received_at INTEGER NOT NULL);
INSERT INTO channel_chats VALUES('chat-1','feishu','cli_app','tenant-1','oc_group','group','conn-1','active',2,1772600000000,1772600000002);
CREATE TABLE channel_personal_tasks(task_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,principal_id TEXT NOT NULL,source_message TEXT NOT NULL,command_id TEXT NOT NULL,
  created_at INTEGER NOT NULL);
INSERT INTO channel_personal_tasks VALUES('t-run','chat-1','admin','in-done','cmd-1',1772600000007);
INSERT INTO channel_personal_tasks VALUES('t-orphan','chat-1','admin','in-done','cmd-2',1772600000008);
CREATE TABLE channel_messages(chat_id TEXT NOT NULL,message_id TEXT NOT NULL,sender_id TEXT NOT NULL,sender_tenant TEXT NOT NULL,sender_type TEXT NOT NULL,
  message_type TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,observed_at INTEGER NOT NULL,source TEXT NOT NULL,parent_id TEXT NOT NULL,
  root_id TEXT NOT NULL,thread_id TEXT NOT NULL,deleted INTEGER NOT NULL,sensitive INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(chat_id,message_id));
INSERT INTO channel_messages VALUES('chat-1','om_1','ou_a','tenant-a','user','text',1772600000001,1772600000001,1772600000001,'live','','','',0,0,'sealed-message-1');
INSERT INTO channel_messages VALUES('chat-1','om_bin','ou_a','tenant-a','user','text',1772600000002,1772600000002,1772600000002,'live','','','',0,0,X'00ff');
INSERT INTO channel_messages VALUES('chat-gone','om_3','ou_a','tenant-a','user','text',1772600000003,1772600000003,1772600000003,'live','','','',0,0,'sealed-message-3');
CREATE TABLE channel_message_scopes(chat_id TEXT NOT NULL,message_id TEXT NOT NULL,project_id TEXT NOT NULL,fence TEXT,PRIMARY KEY(chat_id,message_id));
INSERT INTO channel_message_scopes VALUES('chat-1','om_1','101','f1');
INSERT INTO channel_message_scopes VALUES('chat-1','om_bin','101','f1');
CREATE TABLE channel_sync_jobs(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,container_type TEXT NOT NULL,container_id TEXT NOT NULL,state TEXT NOT NULL,
  start_time INTEGER NOT NULL,end_time INTEGER NOT NULL,next_attempt INTEGER NOT NULL DEFAULT 0,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL);
INSERT INTO channel_sync_jobs VALUES('job-1','chat-1','chat','oc_group','running',0,1772600000000,0,'held-lease',1772600120000,1772600000000);
CREATE TABLE channel_service_turns(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,binding_id TEXT NOT NULL,binding_revision INTEGER NOT NULL,service_role_id TEXT NOT NULL,
  source_message TEXT NOT NULL,fence TEXT NOT NULL,state TEXT NOT NULL,reply TEXT,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
INSERT INTO channel_service_turns VALUES('turn-run','chat-1','bind-1',1,'group','in-run','f1','running',NULL,NULL,1772600000004,1772600000004);
INSERT INTO channel_service_turns VALUES('turn-done','chat-1','bind-1',1,'group','task_result:5','f1','completed','sealed-reply',NULL,1772600000005,1772600000006);
CREATE TABLE channel_service_events(sequence INTEGER PRIMARY KEY,turn_id TEXT NOT NULL,type TEXT NOT NULL,name TEXT NOT NULL,created_at INTEGER NOT NULL);
INSERT INTO channel_service_events VALUES(17,'turn-run','tool_call','github_read',1772600000005);
INSERT INTO channel_service_events VALUES(18,'turn-gone','tool_call','github_read',1772600000006);
CREATE TABLE channel_task_results(id INTEGER PRIMARY KEY,task_id TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL,next_attempt INTEGER NOT NULL,
  last_error TEXT,outbox_id TEXT,turn_id TEXT,snapshot_key TEXT);
INSERT INTO channel_task_results VALUES(5,'t-run','running',1,0,NULL,NULL,'turn-done',NULL);
INSERT INTO channel_task_results VALUES(6,'t-review','running',0,0,NULL,NULL,NULL,NULL);
INSERT INTO channel_task_results VALUES(7,'t-orphan','pending',0,0,NULL,NULL,NULL,NULL);
CREATE TABLE channel_result_cursor(id INTEGER PRIMARY KEY,sequence INTEGER NOT NULL);
INSERT INTO channel_result_cursor VALUES(1,42);
-- Project configuration, rules and the board's projections (W9a). Rows of repository 102 (not imported), of a worktree or
-- environment that did not come over, of task t-orphan, and values that do not convert are skipped.
INSERT INTO settings VALUES('computer.own_resources', '1');
INSERT INTO settings VALUES('rules:trusted_sha:101', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
CREATE TABLE worktrees(repository_id TEXT NOT NULL,id TEXT NOT NULL,generation INTEGER NOT NULL,head_sha TEXT NOT NULL,
  tree_sha TEXT NOT NULL,mode TEXT NOT NULL,state TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,used_at TEXT NOT NULL,state_reason TEXT,
  PRIMARY KEY(repository_id,id));
CREATE TABLE worktree_bindings(id INTEGER PRIMARY KEY,repository_id TEXT NOT NULL,worktree_id TEXT NOT NULL,task_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,mode TEXT NOT NULL,head_sha TEXT NOT NULL,tree_sha TEXT NOT NULL,bound_at TEXT NOT NULL,released_at TEXT,release_reason TEXT);
CREATE TABLE worktree_plans(task_id TEXT NOT NULL,workspace_id TEXT NOT NULL,repository_id TEXT NOT NULL,head_sha TEXT NOT NULL,tree_sha TEXT NOT NULL,
  mode TEXT NOT NULL,author_email TEXT,state TEXT NOT NULL,decided_by TEXT,reason TEXT,created_at TEXT NOT NULL,decided_at TEXT,PRIMARY KEY(task_id,workspace_id));
CREATE TABLE project_tool_state(repository_id TEXT PRIMARY KEY,active_revision INTEGER,next_revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL,updated_by TEXT);
CREATE TABLE project_tool_revisions(repository_id TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,mode TEXT NOT NULL,files_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,manifest TEXT NOT NULL,sha256 TEXT NOT NULL,actor TEXT NOT NULL,source TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,
  PRIMARY KEY(repository_id,revision));
CREATE TABLE project_secret_environments(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,name_lower TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',allow_untrusted_pr INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(repository_id,name_lower));
CREATE TABLE project_secret_variables(id TEXT PRIMARY KEY,environment_id TEXT NOT NULL,repository_id TEXT NOT NULL,name TEXT NOT NULL,
  name_lower TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',is_secret INTEGER NOT NULL DEFAULT 0,has_value INTEGER NOT NULL DEFAULT 0,value_plain TEXT,
  value_sealed TEXT,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(environment_id,name_lower));
CREATE TABLE project_labels(repository_id TEXT PRIMARY KEY,review_label TEXT NOT NULL,development_label TEXT NOT NULL,developing_label TEXT,needs_human_label TEXT);
CREATE TABLE repository_rule_sources(repository_id TEXT PRIMARY KEY,sha TEXT NOT NULL,files TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE rule_imports(repository_id TEXT PRIMARY KEY,sha TEXT,imported_at TEXT,pending INTEGER NOT NULL DEFAULT 0,report TEXT NOT NULL,computer TEXT);
CREATE TABLE project_context(repository_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 1,facts TEXT NOT NULL DEFAULT '[]',updated_at TEXT NOT NULL);
CREATE TABLE computer_console_specs(repository_id TEXT PRIMARY KEY,spec TEXT NOT NULL);
CREATE TABLE repo_integrations(repository_id TEXT PRIMARY KEY,gate_state TEXT NOT NULL DEFAULT 'unknown',gate_detail TEXT NOT NULL DEFAULT '',
  dashboard_state TEXT NOT NULL DEFAULT 'unknown',dashboard_detail TEXT NOT NULL DEFAULT '',checked_at TEXT NOT NULL);
CREATE TABLE commit_checks(repository_id TEXT NOT NULL,head_sha TEXT NOT NULL,check_key TEXT NOT NULL,name TEXT NOT NULL,status TEXT NOT NULL,
  conclusion TEXT,details_url TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(repository_id,head_sha,check_key));
CREATE TABLE board_objects(repository_id TEXT NOT NULL,object_type TEXT NOT NULL,object_number INTEGER NOT NULL,title TEXT,github_state TEXT,draft INTEGER,
  title_at TEXT NOT NULL DEFAULT '',state_at TEXT NOT NULL DEFAULT '',draft_at TEXT NOT NULL DEFAULT '',last_seen TEXT NOT NULL,
  PRIMARY KEY(repository_id,object_type,object_number));
CREATE TABLE board_issue_tasks(task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,object_number INTEGER NOT NULL,role_kind TEXT NOT NULL,status TEXT NOT NULL,
  error_code TEXT,conclusion TEXT,recommendation TEXT,human_action TEXT,pr_number INTEGER,pr_url TEXT,no_changes INTEGER NOT NULL DEFAULT 0,summary TEXT,
  created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE board_pr_tasks(task_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,object_number INTEGER NOT NULL,role_kind TEXT NOT NULL,status TEXT NOT NULL,
  error_code TEXT,conclusion TEXT,recommendation TEXT,human_action TEXT,head_sha TEXT,no_changes INTEGER NOT NULL DEFAULT 0,summary TEXT,
  created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
INSERT INTO worktrees VALUES('101','wt-1',3,'1111111111111111111111111111111111111111','2222222222222222222222222222222222222222','branch','ready','t-run','2026-12-01T08:00:00.000Z','2026-12-02T08:00:00.000Z',NULL);
INSERT INTO worktrees VALUES('102','wt-gone',1,'1111111111111111111111111111111111111111','2222222222222222222222222222222222222222','branch','ready','t-orphan','2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z',NULL);
INSERT INTO worktree_bindings VALUES(7,'101','wt-1','t-run','ws-1','branch','1111111111111111111111111111111111111111','2222222222222222222222222222222222222222','2026-12-02T08:00:00.000Z',NULL,NULL);
INSERT INTO worktree_bindings VALUES(8,'102','wt-gone','t-orphan','ws-2','branch','1111111111111111111111111111111111111111','2222222222222222222222222222222222222222','2026-12-01T08:00:00.000Z',NULL,NULL);
INSERT INTO worktree_plans VALUES('t-review','ws-3','101','1111111111111111111111111111111111111111','2222222222222222222222222222222222222222','branch',NULL,'planned',NULL,NULL,'2026-12-02T09:00:00.000Z','');
INSERT INTO project_tool_state VALUES('101',2,3,'2026-12-03T08:00:00.000Z','admin');
INSERT INTO project_tool_revisions VALUES('101',2,'active','replace',1,4096,'[{"path":"bin/tool"}]','abc','admin','console','','2026-12-03T08:00:00.000Z');
INSERT INTO project_secret_environments VALUES('env-1','101','Deploy','deploy','',1,4,'admin','admin','2026-12-01T08:00:00.000Z','2026-12-04T08:00:00.000Z');
INSERT INTO project_secret_variables VALUES('var-1','env-1','101','TOKEN','token','',1,1,NULL,'sealed-token','admin','admin','2026-12-01T08:00:00.000Z','2026-12-04T08:00:00.000Z');
INSERT INTO project_secret_variables VALUES('var-bad','env-1','101','LEAK','leak','',1,1,'plain','sealed-leak','admin','admin','2026-12-01T08:00:00.000Z','2026-12-04T08:00:00.000Z');
INSERT INTO project_secret_variables VALUES('var-gone','env-gone','101','X','x','',0,1,'1',NULL,'admin','admin','2026-12-01T08:00:00.000Z','2026-12-04T08:00:00.000Z');
INSERT INTO project_labels VALUES('101','bot-reviewed','bot-develop','bot-developing',NULL);
INSERT INTO repository_rule_sources VALUES('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','{".agents/skills/x/SKILL.md":"x"}','2026-12-05T08:00:00.000Z');
INSERT INTO rule_imports VALUES('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','2026-12-05T09:00:00.000Z',0,'{"files":[]}',NULL);
INSERT INTO project_context VALUES('101',2,'["uses pnpm"]','2026-12-05T10:00:00.000Z');
INSERT INTO computer_console_specs VALUES('101','{"cpus":2}');
INSERT INTO repo_integrations VALUES('104','ok','','missing','no dashboard','2026-12-05T11:00:00.000Z');
INSERT INTO commit_checks VALUES('101','1111111111111111111111111111111111111111','check:ci','ci','completed','success',NULL,'2026-12-05T12:00:00.000Z');
INSERT INTO commit_checks VALUES('101','1111111111111111111111111111111111111111','check:late','late','queued',NULL,NULL,'tomorrow');
INSERT INTO board_objects VALUES('101','issue',6,'Widgets break','open',NULL,'2026-12-05T08:00:00.000Z','2026-12-05T08:00:00.000Z','','2026-12-05T08:00:00.000Z');
INSERT INTO board_objects VALUES('102','pr',9,'Gone','open',0,'','','','2026-12-05T08:00:00.000Z');
INSERT INTO board_issue_tasks VALUES('t-run','101',6,'development','running',NULL,NULL,NULL,NULL,NULL,NULL,0,'Develop','2026-03-06T09:00:00.000Z','2026-03-06T09:30:00.000Z');
INSERT INTO board_issue_tasks VALUES('t-orphan','102',3,'review','queued',NULL,NULL,NULL,NULL,NULL,NULL,0,'Orphan','2026-03-06T08:00:00.000Z','2026-03-06T08:00:00.000Z');
INSERT INTO board_pr_tasks VALUES('t-review','101',5,'review','queued',NULL,NULL,NULL,NULL,NULL,0,'Review #5','2026-03-06T08:00:00.000Z','2026-03-06T08:00:00.000Z');
-- Evaluation, feedback, memory consolidation, caretaking and file sync (W9b).
CREATE TABLE eval_sets(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,created_by TEXT);
CREATE TABLE eval_tasks(id TEXT PRIMARY KEY,set_id TEXT NOT NULL,repository_id TEXT NOT NULL,split TEXT NOT NULL,task_key TEXT NOT NULL,title TEXT NOT NULL,prompt TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '{}',expected TEXT NOT NULL DEFAULT '{}',source TEXT NOT NULL,source_ref TEXT,tags TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,created_by TEXT,UNIQUE(set_id,task_key));
CREATE TABLE feedback_entries(id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'open',category TEXT NOT NULL,severity TEXT NOT NULL DEFAULT 'medium',title TEXT NOT NULL,
  source_kind TEXT NOT NULL,repository_id TEXT,repository_full_name TEXT,role_id TEXT,harness_id TEXT,model_name TEXT,task_id TEXT,run_id TEXT,conversation_id TEXT,
  untrusted_context INTEGER NOT NULL DEFAULT 0,target_ref TEXT,idempotency_scope TEXT NOT NULL,idempotency_key TEXT,payload_relpath TEXT NOT NULL,payload_bytes INTEGER NOT NULL,
  payload_sha256 TEXT NOT NULL,triage_note TEXT,triaged_by TEXT,triaged_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE memory_consolidation_runs(id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,logical_day TEXT NOT NULL,trigger TEXT NOT NULL,status TEXT NOT NULL,
  model_id TEXT,started_at TEXT NOT NULL,finished_at TEXT,summary TEXT,changed_files_json TEXT NOT NULL DEFAULT '[]',deleted_files_json TEXT NOT NULL DEFAULT '[]',error_code TEXT,error_detail TEXT);
CREATE TABLE project_caretaking_goals(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,kind TEXT NOT NULL,dimension_key TEXT,status TEXT NOT NULL,title TEXT NOT NULL,target_date TEXT,
  progress_pct INTEGER,health_state TEXT,latest_summary TEXT,finding_fingerprint TEXT,source_run_id TEXT,last_evaluated_run_id TEXT,payload_path TEXT NOT NULL,payload_sha256 TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,created_by TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE project_caretaking_findings(repository_id TEXT NOT NULL,fingerprint TEXT NOT NULL,primary_ref TEXT NOT NULL,dimension_key TEXT NOT NULL,state TEXT NOT NULL,snoozed_until TEXT,
  dismiss_reason TEXT,goal_id TEXT,first_run_id TEXT,last_run_id TEXT,updated_by TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(repository_id,fingerprint));
CREATE TABLE sync_tokens(id TEXT PRIMARY KEY,secret_hash TEXT NOT NULL,actor TEXT NOT NULL,actor_tag TEXT NOT NULL,grants TEXT NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,
  created_at TEXT NOT NULL,created_by TEXT NOT NULL);
INSERT INTO eval_sets VALUES('set-1','101','Bank','', '2026-12-01T08:00:00.000Z','admin');
INSERT INTO eval_sets VALUES('set-gone','102','Gone','', '2026-12-01T08:00:00.000Z','admin');
INSERT INTO eval_tasks VALUES('et-1','set-1','101','test','k1','Fix it','Do it','{"files":1}','{"answer":2}','manual',NULL,'["a"]','active','2026-12-01T08:00:00.000Z','admin');
INSERT INTO eval_tasks VALUES('et-gone','set-gone','102','test','k1','Gone','Do it','{}','{}','manual',NULL,'[]','active','2026-12-01T08:00:00.000Z','admin');
INSERT INTO feedback_entries VALUES('fb-1','open','skill','high','Skill drift','project_role','102','fixture/gone','dev','pi','m',NULL,NULL,NULL,0,NULL,'run:1','k1',
  'fb/fb-1.json.gz',120,'abc',NULL,NULL,NULL,'2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO memory_consolidation_runs VALUES('mc-old','project','101','2026-12-01','nightly','running',NULL,'2026-12-01T02:00:00.000Z',NULL,NULL,'[]','[]',NULL,NULL);
INSERT INTO memory_consolidation_runs VALUES('mc-new','project','101','2026-12-02','manual','running',NULL,'2026-12-02T02:00:00.000Z',NULL,NULL,'[{"path":"INDEX.md"}]','[]',NULL,NULL);
INSERT INTO project_caretaking_goals VALUES('gl-gone','102','milestone',NULL,'active','Gone',NULL,NULL,NULL,NULL,'fp-1',NULL,NULL,'102/goals/gl-gone/r1.json','abc',10,1,'admin',
  '2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO project_caretaking_findings VALUES('101','fp-1','repo:docs','docs','adopted',NULL,NULL,'gl-gone',NULL,NULL,'admin','2026-12-01T08:00:00.000Z');
INSERT INTO sync_tokens VALUES('aaaaaaaaaaaa','hash','node:n1','node-n1','[{"namespace":"*","scope":"*","mode":"ro"}]',1772697600000,NULL,'2026-12-01T08:00:00.000Z','admin');

-- Schedules and notifications (W7): rows move unchanged; a row of repository 102 is skipped, and so are its children.
CREATE TABLE schedules(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,creator_id TEXT NOT NULL,owner_id TEXT NOT NULL,maintainer_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,kind TEXT NOT NULL,approver_id TEXT,authorization_revision INTEGER NOT NULL,grant_snapshot TEXT NOT NULL,spec TEXT NOT NULL,revision INTEGER NOT NULL,
  state TEXT NOT NULL,reason TEXT,next_at INTEGER,last_success INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE TABLE schedule_occurrences(id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL,
  logical_key TEXT NOT NULL,logical_at INTEGER NOT NULL,scheduled_at INTEGER NOT NULL,source TEXT NOT NULL,snapshot TEXT NOT NULL,authorization TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL,reason TEXT,result TEXT,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,started_at INTEGER,finished_at INTEGER,UNIQUE(schedule_id,logical_key));
CREATE TABLE schedule_business_runs(id TEXT PRIMARY KEY,occurrence_id TEXT NOT NULL UNIQUE,workflow TEXT NOT NULL,category TEXT NOT NULL,state TEXT NOT NULL,
  result TEXT,created_at INTEGER NOT NULL);
CREATE TABLE notification_subscriptions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,principal_id TEXT NOT NULL,spec TEXT NOT NULL,
  revision INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT,event_cursor INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE TABLE schedule_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL UNIQUE,project_id TEXT NOT NULL,type TEXT NOT NULL,
  incident TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE notification_outbox(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,destination_id TEXT NOT NULL,schedule_id TEXT,occurrence_id TEXT,
  subscription_id TEXT,subscription_revision INTEGER,actor_id TEXT NOT NULL,authorization TEXT NOT NULL,logical_key TEXT NOT NULL UNIQUE,incident TEXT NOT NULL,
  parent_id TEXT,payload TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,manual_retries INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL,
  lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,last_error TEXT,remote_message_id TEXT,created_at INTEGER NOT NULL,sent_at INTEGER);
-- An attempt table from before attempts kept their authorization.
CREATE TABLE notification_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,outbox_id TEXT NOT NULL,attempt INTEGER NOT NULL,worker TEXT NOT NULL,state TEXT NOT NULL,
  error TEXT,started_at INTEGER NOT NULL,finished_at INTEGER,UNIQUE(outbox_id,attempt));
CREATE TABLE schedule_operations(effect_key TEXT PRIMARY KEY,project_id TEXT NOT NULL,result TEXT NOT NULL);
CREATE TABLE schedule_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT NOT NULL,resource_id TEXT NOT NULL,initiator TEXT NOT NULL,actor_id TEXT NOT NULL,
  authorization_revision INTEGER NOT NULL,revision INTEGER NOT NULL,source TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE schedule_budgets(scope TEXT NOT NULL,scope_id TEXT NOT NULL,category TEXT NOT NULL,limits TEXT NOT NULL,PRIMARY KEY(scope,scope_id,category));
CREATE TABLE schedule_usage(scope TEXT NOT NULL,scope_id TEXT NOT NULL,category TEXT NOT NULL,day INTEGER NOT NULL,runs INTEGER NOT NULL DEFAULT 0,
  model_calls INTEGER NOT NULL DEFAULT 0,cost_micros INTEGER NOT NULL DEFAULT 0,notifications INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,scope_id,category,day));
CREATE TABLE schedule_notification_slots(scope TEXT NOT NULL,scope_id TEXT NOT NULL,minute INTEGER NOT NULL,used INTEGER NOT NULL,PRIMARY KEY(scope,scope_id,minute));
CREATE TABLE notification_channel_limits(connector_id TEXT PRIMARY KEY,next_at INTEGER NOT NULL);
CREATE TABLE schedule_migrations(schedule_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,plan_name TEXT NOT NULL,plan_state TEXT NOT NULL,destination_id TEXT,chat_id TEXT,
  chat_type TEXT,channel_schedule_id TEXT,outcome TEXT NOT NULL,reason TEXT,detail TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE schedule_dispatch_handoffs(event_key TEXT PRIMARY KEY,occurrence_id TEXT NOT NULL,input TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,lease TEXT);
INSERT INTO schedules VALUES('sch-1','t1','101','p-admin','p-admin','p-admin','svc-101','project','p-admin',3,'{"capabilities":[]}','{"name":"Nightly","workflow":"manager.check"}',
  2,'active',NULL,1765008000000,1765000000000,1764900000000,1765000000000);
INSERT INTO schedules VALUES('sch-gone','t1','102','p-admin','p-admin','p-admin','svc-102','project','p-admin',1,'{}','{}',1,'active',NULL,NULL,NULL,1764900000000,1764900000000);
INSERT INTO schedule_occurrences VALUES('occ-1','sch-1','t1','101',2,'time:1765000000000',1765000000000,1765000000100,'timer','{"plan":{}}','{"actor_id":"svc-101"}',
  'run-1','running',NULL,NULL,'w1:lease',1765000030000,1,0,1765000000100,NULL);
INSERT INTO schedule_occurrences VALUES('occ-gone','sch-gone','t1','102',1,'time:1',1,1,'timer','{}','{}','run-gone','pending',NULL,NULL,NULL,0,0,0,NULL,NULL);
INSERT INTO schedule_business_runs VALUES('run-1','occ-1','manager.check','development','queued','{"run_id":"run-1"}',1765000000200);
INSERT INTO schedule_business_runs VALUES('run-gone','occ-gone','manager.check','development','queued',NULL,1);
INSERT INTO notification_subscriptions VALUES('sub-1','t1','101','p-admin','{"events":["ci.failed"]}',1,'active',NULL,7,1764900000000,1764900000000);
INSERT INTO schedule_events VALUES(7,'ci:d-old','101','ci.failed','ci:workflow_run:55','{"run_id":55}',1765000000000);
INSERT INTO schedule_events VALUES(9,'ci:d-gone','102','ci.failed','ci:workflow_run:56','{"run_id":56}',1765000000000);
INSERT INTO notification_outbox VALUES('msg-1','t1','101','dest-1',NULL,NULL,'sub-1',1,'p-admin','{}','sub:sub-1:1:ci:workflow_run:55:incident:failure',
  'ci:workflow_run:55',NULL,'{"text":"x"}','sending',1,0,1765000000000,'w1:lease',1765000060000,NULL,NULL,1765000000000,NULL);
INSERT INTO notification_attempts VALUES(3,'msg-1',1,'w1','sending',NULL,1765000000000,NULL);
INSERT INTO notification_attempts VALUES(4,'msg-gone',1,'w1','sent',NULL,1,2);
INSERT INTO schedule_operations VALUES('key-1','101','{"schedule":{"id":"sch-1"}}');
INSERT INTO schedule_audit VALUES(11,'101','sch-1','p-admin','svc-101',3,2,'key-1','schedule.register','{}',1764900000000);
INSERT INTO schedule_budgets VALUES('project','101','development','{"runs":5}');
INSERT INTO schedule_usage VALUES('project','101','development',20428,1,0,0,0);
INSERT INTO schedule_notification_slots VALUES('subscription','sub-1',29416666,1);
INSERT INTO notification_channel_limits VALUES('conn-1',1765000100000);
INSERT INTO schedule_migrations VALUES('sch-old','101','Daily','active','dest-1','chat-1','group','cs-1','migrated',NULL,'{}',1764900000000);
INSERT INTO schedule_dispatch_handoffs VALUES('101:schedule.due:occ-1','occ-1','{}',0,0,NULL);
-- Compute nodes, project computers, SSH targets and assistant homes (W9c).
CREATE TABLE compute_nodes(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,driver TEXT NOT NULL DEFAULT 'docker',os TEXT NOT NULL DEFAULT 'linux',
  arch TEXT NOT NULL DEFAULT 'amd64',labels TEXT NOT NULL DEFAULT '{}',status TEXT NOT NULL DEFAULT 'pending',transport TEXT NOT NULL DEFAULT 'websocket',direct_url TEXT,
  protocol_version INTEGER,agent_version TEXT,auth_type TEXT NOT NULL DEFAULT 'pairing_token',credential_hash TEXT,public_key TEXT,pairing_expires_at INTEGER,paired_at TEXT,
  last_heartbeat_at TEXT,metrics TEXT NOT NULL DEFAULT '{}',drain_requested_at TEXT,drain_timeout_ms INTEGER,drained_at TEXT,revoked_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE compute_node_sessions(id TEXT PRIMARY KEY,node_id TEXT NOT NULL,token_hash TEXT NOT NULL,transport TEXT NOT NULL DEFAULT 'websocket',expires_at INTEGER NOT NULL,
  revoked_at INTEGER,created_at TEXT NOT NULL,last_seen_at TEXT NOT NULL);
CREATE TABLE repository_node_bindings(repository_id TEXT PRIMARY KEY,node_id TEXT NOT NULL DEFAULT 'local',target_node_id TEXT,previous_node_id TEXT,label_selector TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'active',binding_epoch INTEGER NOT NULL DEFAULT 1,notes_node_id TEXT,updated_at TEXT NOT NULL);
CREATE TABLE project_environments(repository_id TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 1,state TEXT NOT NULL DEFAULT 'provisioning',desired TEXT NOT NULL DEFAULT 'ready',
  error TEXT,started_at TEXT,revision INTEGER NOT NULL DEFAULT 0,toolchain_pending INTEGER NOT NULL DEFAULT 0);
CREATE TABLE environment_operations(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,action TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL,result TEXT);
CREATE TABLE environment_operation_nodes(operation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL DEFAULT 'local',binding_epoch INTEGER NOT NULL DEFAULT 1);
CREATE TABLE ssh_targets(id TEXT PRIMARY KEY,owner_project TEXT,alias TEXT NOT NULL COLLATE NOCASE,host TEXT NOT NULL,port INTEGER NOT NULL,username TEXT NOT NULL,
  host_key_sha256 TEXT NOT NULL,auth TEXT NOT NULL,sealed TEXT NOT NULL,route TEXT NOT NULL DEFAULT 'tunnel',jump_id TEXT,allowed_roles TEXT NOT NULL DEFAULT '[]',
  allow_untrusted_pr INTEGER NOT NULL DEFAULT 0,public_key TEXT,relay_node TEXT,jump_host TEXT,jump_port INTEGER,jump_username TEXT,jump_host_key_sha256 TEXT,
  verified INTEGER NOT NULL DEFAULT 0,verified_at TEXT);
CREATE TABLE ssh_target_projects(repository_id TEXT NOT NULL,target_id TEXT NOT NULL,PRIMARY KEY(repository_id,target_id));
CREATE TABLE assistant_homes(owner TEXT PRIMARY KEY,kind TEXT NOT NULL,subject TEXT NOT NULL,tenant TEXT NOT NULL,generation INTEGER NOT NULL,binding_id TEXT,service_role_id TEXT,
  repositories TEXT NOT NULL,bytes INTEGER,files INTEGER,measured_at INTEGER,over_limit INTEGER NOT NULL DEFAULT 0,active_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE assistant_home_sealed(owner TEXT NOT NULL,generation INTEGER NOT NULL,sealed_at INTEGER NOT NULL,reason TEXT NOT NULL,bytes INTEGER,PRIMARY KEY(owner,generation));
INSERT INTO compute_nodes(id,name,kind,status,transport,auth_type,created_at,updated_at) VALUES('local','本机节点 (local)','local','online','local','local','2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO compute_nodes(id,name,kind,status,auth_type,public_key,pairing_expires_at,created_at,updated_at)
  VALUES('n1','Remote','remote','online','public_key','pem',NULL,'2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO compute_node_sessions VALUES('s1','n1','hash','websocket',1772697600000,NULL,'2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO compute_node_sessions VALUES('s-gone','n-gone','hash','websocket',1772697600000,NULL,'2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO repository_node_bindings VALUES('101','n1',NULL,'local','{}','bound',2,'local','2026-12-01T08:00:00.000Z');
INSERT INTO repository_node_bindings VALUES('102','local',NULL,NULL,'{}','active',1,'local','2026-12-01T08:00:00.000Z');
INSERT INTO project_environments VALUES('101',3,'ready','ready',NULL,'2026-12-01T08:00:00.000Z',5955722,1);
INSERT INTO environment_operations VALUES('op-1','101','refresh','{"operation_id":"op-1","generation":3}','pending',NULL);
INSERT INTO environment_operations VALUES('op-gone','102','start','{}','completed','{}');
INSERT INTO environment_operation_nodes VALUES('op-1','n1',2);
INSERT INTO environment_operation_nodes VALUES('op-gone','local',1);
INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,public_key,verified,verified_at)
  VALUES('t-shared',NULL,'Build','build.example',22,'ci','sha','key','sealed-key','ssh-ed25519 AAAA',1,'2026-12-01T08:00:00.000Z');
INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,public_key)
  VALUES('t-gone','102','own','own.example',22,'ci','','key','sealed-own','ssh-ed25519 BBBB');
INSERT INTO ssh_target_projects VALUES('101','t-shared');
INSERT INTO ssh_target_projects VALUES('101','t-gone');
INSERT INTO assistant_homes VALUES('group:feishu:t1:c1','group','c1','t1',2,'b1','group-assistant','["101"]',4096,3,1772697600000,0,1772697600000,1772600000000);
INSERT INTO assistant_home_sealed VALUES('group:feishu:t1:c1',1,1772697600000,'scope_narrowed',1024);

-- The tables DigMate added (W12b), as the last SQLite version left them, without foreign keys. Rows of repository 102 are
-- skipped with what references them; a revoked token is skipped (that version deleted them at every start). The schedule
-- guard's workflows and the bot's dispatches come from a file older than their last column: the column takes its default,
-- the guard's projects scan again, and a dispatch's source follows from its key.
CREATE TABLE actions_schedule_guard_settings(repository_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 1,grace_minutes INTEGER NOT NULL DEFAULT 15,
  cancel_late_duplicate INTEGER NOT NULL DEFAULT 1,excluded_workflows TEXT NOT NULL DEFAULT '[]',revision INTEGER NOT NULL DEFAULT 1,updated_by TEXT,updated_at TEXT NOT NULL);
CREATE TABLE actions_schedule_guard_state(repository_id TEXT PRIMARY KEY,activated_at_ms INTEGER NOT NULL,default_branch TEXT,last_scanned_sha TEXT,
  last_scanned_at_ms INTEGER NOT NULL DEFAULT 0,next_scan_at_ms INTEGER NOT NULL DEFAULT 0,scan_needed INTEGER NOT NULL DEFAULT 1,account_type TEXT,actions_permission TEXT,
  contents_permission TEXT,has_workflow_run_webhook INTEGER,has_push_webhook INTEGER,last_error TEXT,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
CREATE TABLE actions_schedule_guard_workflows(repository_id TEXT NOT NULL,workflow_path TEXT NOT NULL,workflow_basename TEXT NOT NULL,workflow_name TEXT NOT NULL,
  crons_json TEXT NOT NULL,invalid_crons_json TEXT NOT NULL DEFAULT '[]',has_workflow_dispatch INTEGER NOT NULL DEFAULT 0,required_inputs_missing_default_json TEXT NOT NULL DEFAULT '[]',
  has_concurrency INTEGER NOT NULL DEFAULT 0,concurrency_group TEXT,cancel_in_progress TEXT NOT NULL DEFAULT 'unset',has_schedule_guard INTEGER NOT NULL DEFAULT 0,parse_error TEXT,
  first_seen_at_ms INTEGER NOT NULL,last_seen_sha TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(repository_id,workflow_path));
CREATE TABLE actions_schedule_guard_dispatches(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,workflow_path TEXT NOT NULL,workflow_basename TEXT NOT NULL,
  default_branch TEXT NOT NULL,cycle_key TEXT NOT NULL,cycle_at_ms INTEGER NOT NULL,next_cycle_at_ms INTEGER NOT NULL,grace_minutes INTEGER NOT NULL,state TEXT NOT NULL,
  reason TEXT,bot_dispatch_id TEXT,dispatch_run_id INTEGER,dispatch_html_url TEXT,observed_run_id INTEGER,dispatched_at_ms INTEGER,dispatched_at TEXT,
  last_late_check_at_ms INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(repository_id,workflow_path,cycle_key));
CREATE TABLE actions_schedule_guard_cancels(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,dispatch_id TEXT NOT NULL,workflow_path TEXT NOT NULL,cycle_key TEXT NOT NULL,
  late_run_id INTEGER NOT NULL,late_run_created_at TEXT NOT NULL,late_run_html_url TEXT,dispatch_run_id INTEGER,dispatch_run_status TEXT,dispatch_run_conclusion TEXT,
  decision TEXT NOT NULL,detail TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(repository_id,late_run_id));
CREATE TABLE bot_workflow_dispatches(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,task_id TEXT,trigger_id TEXT,dispatch_key TEXT NOT NULL,workflow TEXT NOT NULL,
  workflow_basename TEXT NOT NULL,ref TEXT NOT NULL,inputs_digest TEXT NOT NULL DEFAULT '',state TEXT NOT NULL,run_id INTEGER,html_url TEXT,dispatched_at_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE project_event_triggers(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,name TEXT NOT NULL,event_type TEXT NOT NULL,creator_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,maintainer_id TEXT NOT NULL,actor_id TEXT NOT NULL,approver_id TEXT,authorization_revision INTEGER NOT NULL,grant_snapshot TEXT NOT NULL,spec TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,state TEXT NOT NULL,reason TEXT,last_triggered_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE TABLE project_event_trigger_runs(id TEXT PRIMARY KEY,trigger_id TEXT NOT NULL,project_id TEXT NOT NULL,dedup_key TEXT NOT NULL,event_type TEXT NOT NULL,delivery_id TEXT,
  task_id TEXT,status TEXT NOT NULL,reason TEXT,facts_json TEXT NOT NULL DEFAULT '{}',day INTEGER NOT NULL,created_at_ms INTEGER NOT NULL,created_at TEXT NOT NULL,
  UNIQUE(trigger_id,dedup_key));
CREATE TABLE workflow_run_metadata(repository_id TEXT NOT NULL,run_id INTEGER NOT NULL,workflow_path TEXT,workflow_name TEXT,trigger_event TEXT,head_branch TEXT,
  updated_at_ms INTEGER NOT NULL,PRIMARY KEY(repository_id,run_id));
CREATE TABLE eval_runs(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,set_id TEXT NOT NULL,model_id TEXT NOT NULL,model_name TEXT NOT NULL,split TEXT,
  status TEXT NOT NULL DEFAULT 'pending',tasks_total INTEGER NOT NULL DEFAULT 0,tasks_scored INTEGER NOT NULL DEFAULT 0,tasks_skipped INTEGER NOT NULL DEFAULT 0,
  tasks_failed INTEGER NOT NULL DEFAULT 0,tasks_passed INTEGER NOT NULL DEFAULT 0,score_sum REAL,coverage REAL,complete REAL,valid REAL,error TEXT,created_at TEXT NOT NULL,
  created_by TEXT,started_at TEXT,finished_at TEXT);
CREATE TABLE eval_run_results(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_id TEXT NOT NULL,split TEXT NOT NULL,status TEXT NOT NULL,passed INTEGER,score REAL,layers TEXT,
  observed TEXT,error TEXT,started_at TEXT NOT NULL,finished_at TEXT);
CREATE TABLE eval_run_usage(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_id TEXT,model_id TEXT NOT NULL,model_name TEXT NOT NULL,request_id TEXT NOT NULL,requested_at TEXT NOT NULL,
  duration_ms INTEGER,http_status INTEGER,state TEXT NOT NULL,input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,currency TEXT,input_per_million REAL,
  output_per_million REAL,cache_per_million REAL,cost REAL,error TEXT);
CREATE TABLE public_board_oidc_rules(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,workflow TEXT NOT NULL,
  refs_json TEXT NOT NULL,events_json TEXT NOT NULL,environment TEXT,path_prefix TEXT NOT NULL DEFAULT '',allow_overwrite INTEGER NOT NULL DEFAULT 1,
  trigger_extensions_json TEXT NOT NULL DEFAULT '[]',max_file_bytes INTEGER NOT NULL DEFAULT 10485760,last_used_at INTEGER,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE public_board_oidc_uploads(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,rule_id TEXT NOT NULL,rule_name TEXT NOT NULL,paths_json TEXT NOT NULL,
  file_count INTEGER NOT NULL,total_bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,workflow_ref TEXT NOT NULL,git_ref TEXT NOT NULL,commit_sha TEXT,event_name TEXT NOT NULL,
  run_id TEXT,run_attempt TEXT,actor TEXT,triggered_extensions_json TEXT NOT NULL DEFAULT '[]',created_at_ms INTEGER NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE public_board_task_data_rules(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,path_prefix TEXT NOT NULL,
  allow_overwrite INTEGER NOT NULL DEFAULT 1,allowed_extensions_json TEXT NOT NULL DEFAULT '[".json",".md"]',max_file_bytes INTEGER NOT NULL DEFAULT 2097152,
  trigger_extensions_json TEXT NOT NULL DEFAULT '[]',last_used_at INTEGER,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE public_board_task_data_writes(id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,rule_id TEXT NOT NULL,rule_name TEXT NOT NULL,task_id TEXT NOT NULL,path TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,sha256 TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,error_code TEXT,triggered_extensions_json TEXT NOT NULL DEFAULT '[]',
  created_at_ms INTEGER NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE agent_api_tokens(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,token_prefix TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,
  token_encrypted TEXT,scopes TEXT NOT NULL,project_ids TEXT,expires_at INTEGER NOT NULL,last_used_at INTEGER,revoked_at INTEGER,created_at INTEGER NOT NULL);
CREATE TABLE review_publish_state(repository_id TEXT NOT NULL,object_number INTEGER NOT NULL,content_sha TEXT,last_published_at INTEGER NOT NULL DEFAULT 0,
  recent_publishes TEXT NOT NULL DEFAULT '[]',updated_at TEXT NOT NULL,PRIMARY KEY(repository_id,object_number));
INSERT INTO actions_schedule_guard_settings VALUES('101',1,20,0,'["nightly.yml"]',3,'admin','2026-12-01T08:00:00.000Z');
INSERT INTO actions_schedule_guard_settings VALUES('102',1,15,1,'[]',1,NULL,'2026-12-01T08:00:00.000Z');
INSERT INTO actions_schedule_guard_state VALUES('101',1764576000000,'main','abc',1764576000000,1764579600000,0,'Organization','write','read',1,1,NULL,NULL,0,'2026-12-01T08:00:00.000Z');
INSERT INTO actions_schedule_guard_workflows VALUES('101','.github/workflows/nightly.yml','nightly.yml','Nightly','["0 3 * * *"]','[]',1,'[]',0,NULL,'unset',0,NULL,
  1764576000000,'abc','2026-12-01T08:00:00.000Z');
-- A dispatch whose creation time does not read is skipped with its cancel.
INSERT INTO actions_schedule_guard_dispatches VALUES('asd-1','101','.github/workflows/nightly.yml','nightly.yml','main','2026-12-01T03:00',1764558000000,1764644400000,20,
  'dispatched',NULL,'bwd-1',7001,'https://github.com/acme/widgets/actions/runs/7001',NULL,1764559200000,'2026-12-01T03:20:00.000Z',0,'2026-12-01T03:20:00.000Z','2026-12-01T03:21:00.000Z');
INSERT INTO actions_schedule_guard_dispatches VALUES('asd-bad','101','.github/workflows/nightly.yml','nightly.yml','main','2026-12-02T03:00',1764644400000,1764730800000,20,
  'inflight',NULL,NULL,NULL,NULL,NULL,NULL,NULL,0,'never','2026-12-02T03:20:00.000Z');
INSERT INTO actions_schedule_guard_cancels VALUES('asc-1','101','asd-1','.github/workflows/nightly.yml','2026-12-01T03:00',7002,'2026-12-01T03:40:00Z',NULL,7001,'completed',
  'success','cancelled',NULL,'2026-12-01T03:41:00.000Z','2026-12-01T03:41:00.000Z');
INSERT INTO actions_schedule_guard_cancels VALUES('asc-bad','101','asd-bad','.github/workflows/nightly.yml','2026-12-02T03:00',7003,'2026-12-02T03:40:00Z',NULL,NULL,NULL,
  NULL,'pending',NULL,'2026-12-02T03:41:00.000Z','2026-12-02T03:41:00.000Z');
INSERT INTO bot_workflow_dispatches VALUES('bwd-1','101',NULL,NULL,'schedule_guard:asd-1','.github/workflows/nightly.yml','nightly.yml','main','','sent',7001,NULL,1764559200000,
  '2026-12-01T03:20:00.000Z','2026-12-01T03:20:01.000Z');
INSERT INTO bot_workflow_dispatches VALUES('bwd-gone','102','t-gone',NULL,'k','ci.yml','ci.yml','main','','failed',NULL,NULL,1764559200000,
  '2026-12-01T03:20:00.000Z','2026-12-01T03:20:00.000Z');
-- Trigger times are milliseconds; a run of a trigger that did not come over is skipped.
INSERT INTO project_event_triggers VALUES('trg-1','github.com:9001','101','On CI failure','workflow_run','admin','admin','admin','svc',NULL,3,'{"capabilities":[]}',
  '{"filters":{}}',2,'active',NULL,1764576000000,1764500000000,1764576000000);
INSERT INTO project_event_triggers VALUES('trg-gone','github.com:9001','102','Gone','workflow_job','admin','admin','admin','svc',NULL,1,'{}','{}',1,'paused',NULL,NULL,
  1764500000000,1764500000000);
INSERT INTO project_event_trigger_runs VALUES('trr-1','trg-1','101','run:7001','workflow_run','d-1','task-trg','created',NULL,'{"run_id":7001}',20423,1764576000000,
  '2026-12-01T08:00:00.000Z');
INSERT INTO project_event_trigger_runs VALUES('trr-gone','trg-gone','101','run:7002','workflow_job','d-2',NULL,'skipped_cooldown',NULL,'{}',20423,1764576000000,
  '2026-12-01T08:00:00.000Z');
INSERT INTO workflow_run_metadata VALUES('101',7001,'.github/workflows/nightly.yml','Nightly','schedule','main',1764576000000);
INSERT INTO workflow_run_metadata VALUES('102',7005,'.github/workflows/ci.yml','CI','push','main',1764576000000);
-- A run the stopped process left running stays running (the start fails it); a run of a set deleted since is skipped with
-- its results and usage.
INSERT INTO eval_runs VALUES('evr-1','101','set-1','m-1','gpt','test','completed',1,1,0,0,1,0.75,1.0,1.0,1.0,NULL,'2026-12-01T08:00:00.000Z','admin',
  '2026-12-01T08:00:01.000Z','2026-12-01T08:10:00.000Z');
INSERT INTO eval_runs VALUES('evr-live','101','set-1','m-1','gpt',NULL,'running',1,0,0,0,0,NULL,NULL,NULL,NULL,NULL,'2026-12-02T08:00:00.000Z','admin',
  '2026-12-02T08:00:01.000Z',NULL);
INSERT INTO eval_runs VALUES('evr-orphan','101','set-deleted','m-1','gpt',NULL,'completed',0,0,0,0,0,NULL,NULL,NULL,NULL,NULL,'2026-12-01T08:00:00.000Z','admin',NULL,NULL);
INSERT INTO eval_run_results VALUES('evres-1','evr-1','et-1','test','scored',1,0.75,'{"tests":1}','{"answer":2}',NULL,'2026-12-01T08:00:02.000Z','2026-12-01T08:09:00.000Z');
INSERT INTO eval_run_results VALUES('evres-orphan','evr-orphan','et-1','test','failed',NULL,NULL,NULL,NULL,'gone','2026-12-01T08:00:02.000Z',NULL);
INSERT INTO eval_run_usage VALUES('evu-1','evr-1','et-1','m-1','gpt','req-1','2026-12-01T08:00:03.000Z',1200,200,'received',1000,200,100,'USD',2.5,10,0.5,0.00455,NULL);
INSERT INTO public_board_oidc_rules VALUES('oidc-1','101','Bench',1,'bench.yml','["refs/heads/main"]','["push"]',NULL,'bench',0,'["bench"]',10485760,1764576000000,
  'admin','admin','2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z');
INSERT INTO public_board_oidc_rules VALUES('oidc-gone','102','Gone',0,'ci.yml','[]','[]',NULL,'',1,'[]',10485760,NULL,'admin','admin','2026-12-01T08:00:00.000Z',
  '2026-12-01T08:00:00.000Z');
INSERT INTO public_board_oidc_uploads VALUES('oidcu-1','101','oidc-1','Bench','["bench/a.json"]',1,42,'sha','acme/widgets/.github/workflows/bench.yml@refs/heads/main',
  'refs/heads/main','abc','push','7001','1','someone','["bench"]',1764576000000,'2026-12-01T08:00:00.000Z');
INSERT INTO public_board_task_data_rules VALUES('tdr-1','101','Results',1,'results',1,'[".json",".md"]',2097152,'[]',NULL,'admin','admin','2026-12-01T08:00:00.000Z',
  '2026-12-01T08:00:00.000Z');
INSERT INTO public_board_task_data_writes VALUES('tdw-1','101','tdr-1','Results','t-run','results/a.json',12,'sha','written',NULL,'[]',1764576000000,'2026-12-01T08:00:00.000Z');
INSERT INTO public_board_task_data_writes VALUES('tdw-gone','102','tdr-gone','Gone','t-orphan','x.json',0,'','rejected','too_large','[]',1764576000000,'2026-12-01T08:00:00.000Z');
-- Tokens keep their sealed secret and millisecond times; a token of a user that did not come over is skipped.
INSERT INTO agent_api_tokens VALUES('tok-1','admin','admin','CLI','lpat_abcd','hash-1','sealed-1','["projects:read"]','["101"]',4102444800000,1764576000000,NULL,1764500000000);
INSERT INTO agent_api_tokens VALUES('tok-revoked','pat','pat','Old','lpat_efgh','hash-2',NULL,'["projects:read"]',NULL,4102444800000,NULL,1764576000000,1764500000000);
INSERT INTO agent_api_tokens VALUES('tok-gone','gone','gone','Gone','lpat_ijkl','hash-3',NULL,'["projects:read"]',NULL,4102444800000,NULL,NULL,1764500000000);
INSERT INTO review_publish_state VALUES('101',5,'sha-5',1764576000000,'[1764572400000,1764576000000]','2026-12-01T08:00:00.000Z');
INSERT INTO review_publish_state VALUES('102',9,NULL,0,'[]','2026-12-01T08:00:00.000Z');
