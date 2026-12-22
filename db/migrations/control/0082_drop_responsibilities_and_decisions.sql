-- Remove project responsibilities (#55 slice 1, migration 0052) and durable decision items (#55 slice 2, migration 0068).
-- Historical migrations 0052 and 0068 stay untouched; this migration drops their triggers, functions and tables idempotently.

-- 1. Drop deferred constraint triggers created by 0068_decision_items.sql.
DROP TRIGGER IF EXISTS decision_tasks_insert ON tasks;
DROP TRIGGER IF EXISTS decision_tasks_status ON tasks;
DROP TRIGGER IF EXISTS decision_tasks_delete ON tasks;
DROP TRIGGER IF EXISTS decision_task_records_created ON task_records;
DROP TRIGGER IF EXISTS decision_task_records_changed ON task_records;
DROP TRIGGER IF EXISTS decision_objects_insert ON board_objects;
DROP TRIGGER IF EXISTS decision_objects_state ON board_objects;
DROP TRIGGER IF EXISTS decision_components_changed ON project_components;
DROP TRIGGER IF EXISTS decision_responsibilities_changed ON project_responsibilities;
DROP TRIGGER IF EXISTS decision_grants_created ON scoped_grants;
DROP TRIGGER IF EXISTS decision_grants_changed ON scoped_grants;
DROP TRIGGER IF EXISTS decision_principals_active ON principals;
DROP TRIGGER IF EXISTS decision_principals_deleted ON principals;
DROP TRIGGER IF EXISTS decision_users_active ON users;
DROP TRIGGER IF EXISTS decision_users_deleted ON users;
DROP TRIGGER IF EXISTS decision_identities_status ON external_identities;
DROP TRIGGER IF EXISTS decision_identities_changed ON external_identities;
DROP TRIGGER IF EXISTS decision_installations_changed ON github_installations;
DROP TRIGGER IF EXISTS decision_installations_state ON github_installations;
DROP TRIGGER IF EXISTS decision_tenants_changed ON tenants;
DROP TRIGGER IF EXISTS decision_presence_created ON installation_repositories;
DROP TRIGGER IF EXISTS decision_presence_changed ON installation_repositories;
DROP TRIGGER IF EXISTS decision_project_tenant ON repositories;

-- 2. Drop trigger and dirty-marking functions created by 0068_decision_items.sql.
DROP FUNCTION IF EXISTS decision_tasks_dirty();
DROP FUNCTION IF EXISTS decision_task_records_dirty();
DROP FUNCTION IF EXISTS decision_objects_dirty();
DROP FUNCTION IF EXISTS decision_configuration_dirty();
DROP FUNCTION IF EXISTS decision_grants_dirty();
DROP FUNCTION IF EXISTS decision_authority_dirty();
DROP FUNCTION IF EXISTS decision_repository_dirty();
DROP FUNCTION IF EXISTS decision_project_tenant_dirty();
DROP FUNCTION IF EXISTS decision_mark_scope_dirty(text, text);
DROP FUNCTION IF EXISTS decision_mark_dirty(text);

-- 3. Drop tables created by 0068_decision_items.sql (children before parents).
DROP TABLE IF EXISTS decision_events;
DROP TABLE IF EXISTS decision_assignments;
DROP TABLE IF EXISTS decision_item_components;
DROP TABLE IF EXISTS decision_items;
DROP TABLE IF EXISTS decision_sync_jobs;

-- 4. Drop tables created by 0052_project_responsibilities.sql (children before parents).
DROP TABLE IF EXISTS project_responsibilities;
DROP TABLE IF EXISTS project_components;
DROP TABLE IF EXISTS project_responsibility_sets;
