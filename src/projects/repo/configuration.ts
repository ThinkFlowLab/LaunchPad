import { changedModels } from '../../models/repo.js';
import type { Queryable } from '../../db/database.js';
import type { Row, Store } from '../../storage/database.js';
import { oldRow } from '../../tasks/repo/shape.js';

export const policyColumns = [
  'repository_id', 'model_id', 'review_enabled', 'development_enabled', 'enabled', 'test_command',
  'base_branch', 'max_revisions', 'review_label', 'automation', 'auto_merge_policy', 'direct_branch_writes',
  'review_issues', 'review_pull_requests', 'review_pr_updates', 'review_issue_updates', 'review_pr_discussion',
  'review_language', 'review_learning_mode', 'review_instructions', 'rule_overrides', 'task_concurrency', 'review_reserved_slots', 'task_models',
  'role_concurrency', 'command_timeout_seconds', 'actions_failures_enabled', 'work_settings', 'event_filters',
  'delivery_gates', 'capability_ceiling', 'steward_enabled', 'max_partial_prs',
] as const;

/** The configuration tables keyed by project, with their primary keys (the copies of some follow them, see below). */
export const configurationKeys: Record<string, string[]> = {
  policies: ['repository_id'], role_config_heads: ['repository_id'], role_config_revisions: ['repository_id', 'revision'],
  role_snapshots: ['id'], skill_bundle_revisions: ['repository_id', 'id', 'revision'], manager_revisions: ['repository_id', 'revision'],
  manager_dispatch_prompts: ['repository_id', 'revision'], manager_rules: ['repository_id', 'revision'], manager_migrations: ['repository_id'],
};

/** The configuration tables the import (src/db/import/configuration.ts) moves besides policies and the heads. */
export const configurationTables = [
  ['role_config_revisions', ['repository_id', 'revision'], ['config', 'hash', 'actor', 'created_at']],
  ['role_snapshots', ['id'], ['repository_id', 'role', 'config_revision', 'role_revision', 'snapshot', 'created_at']],
  ['skills', ['id'], ['scope_kind', 'repository_id', 'slug', 'origin', 'name', 'description', 'latest_version', 'source_path', 'created_at', 'updated_at', 'created_by', 'updated_by']],
  ['skill_versions', ['skill_id', 'version'], ['name', 'description', 'content_hash', 'files', 'file_count', 'total_bytes', 'source_meta', 'created_at', 'created_by']],
  ['skill_bundle_revisions', ['repository_id', 'id', 'revision'], ['source', 'files', 'content_hash', 'created_at']],
  ['manager_revisions', ['repository_id', 'revision'], ['content', 'work_settings', 'event_filters', 'source', 'actor', 'created_at']],
  ['manager_dispatch_prompts', ['repository_id', 'revision'], ['content']],
  ['manager_rules', ['repository_id', 'revision'], ['rules']],
  ['manager_migrations', ['repository_id'], ['migrated_at', 'archive', 'report']],
] as const;

// The policy columns the management revision and a plan's configuration hash cover (the columns the SQLite copy had).
// The configuration tables have no copy since every reader reads PostgreSQL (W11e2, W12d).
export const policyCopyColumns = policyColumns.filter(column => !['test_command', 'max_revisions', 'automation', 'task_models', 'review_instructions'].includes(column));

/** The retired role configuration and skill library tables, children before parents. */
export const retiredRoleTables = ['role_config_heads', 'role_config_revisions', 'role_snapshots', 'skill_bundle_revisions', 'skill_versions', 'skills'];

/** Project configuration writes always acquire this lock before locking a policy or a dependent row. */
export async function lockProjectConfiguration(sql: Queryable, repositoryId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'project-config:' + repositoryId}, 0))`;
}

/** Holds the configuration revision steady for a reader while allowing other readers of the same project. */
export async function lockProjectConfigurationForRead(sql: Queryable, repositoryId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'project-config:' + repositoryId}, 0))`;
}

export async function readPolicy(store: Store, repositoryId: string): Promise<Row | undefined> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT ${sql([...policyColumns])} FROM policies WHERE repository_id=${repositoryId}`;
  return row ? oldRow(row) : undefined;
}

type PolicyPatch = Partial<Record<Exclude<(typeof policyColumns)[number], 'repository_id'>, string | number | null>>;

export async function patchPolicy(store: Store, repositoryId: string, patch: PolicyPatch): Promise<void> {
  if (!Object.keys(patch).length) return;
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    await writePolicy(store, sql, repositoryId, patch);
  });
}

/** Called under the project configuration lock, in the caller's transaction. */
export async function writePolicy(store: Store, sql: Queryable, repositoryId: string, patch: PolicyPatch): Promise<void> {
  if (!Object.keys(patch).length) return;
  await sql`UPDATE policies SET ${sql(patch)} WHERE repository_id=${repositoryId}`;
  await store.changes.changed('policies');
}

export async function clearPolicyModels(store: Store, modelIds: string[]): Promise<string[]> {
  if (!modelIds.length) return [];
  return store.pg.transaction(async sql => {
    const affected = await sql`SELECT repository_id FROM policies WHERE model_id=ANY(${modelIds}::text[]) ORDER BY repository_id`;
    const cleared: string[] = [];
    for (const { repository_id } of affected) {
      await lockProjectConfiguration(sql, repository_id);
      const result = await sql`UPDATE policies SET model_id=NULL WHERE repository_id=${repository_id} AND model_id=ANY(${modelIds}::text[])`;
      if (result.count) {
        cleared.push(repository_id);
        await store.changes.changed('policies');
      }
    }
    return cleared;
  });
}

/**
 * Grants a shared model to the project whose policy now names it, in the caller's transaction under the project lock. A
 * model deleted meanwhile is not granted (the caller held it, src/models/repo.ts holdModel).
 */
export async function grantPolicyModel(store: Store, repositoryId: string, modelId: string): Promise<void> {
  const granted = await store.pg.sql`INSERT INTO model_projects(model_id,repository_id)
    SELECT id,${repositoryId} FROM models WHERE id=${modelId} AND repository_id IS NULL ON CONFLICT DO NOTHING RETURNING model_id`;
  if (granted.length) await changedModels(store, 'model_projects');
}

/** A pending machine operation may be sent again after restart. Its policy change only applies once. */
export async function applyEnvironmentPolicy(store: Store, repositoryId: string, operationId: string, enabled: boolean): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const result = await sql`INSERT INTO policy_environment_operations(operation_id,repository_id,enabled)
      VALUES(${operationId},${repositoryId},${enabled}) ON CONFLICT (operation_id) DO NOTHING`;
    if (result.count) await writePolicy(store, sql, repositoryId, { enabled: Number(enabled) });
  });
}
