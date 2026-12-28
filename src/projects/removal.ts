import { clearBindingModels } from '../service-roles/roles.js';
import { deleteOnboarding } from '../management/storage.js';
import { clearPolicyModels, lockProjectConfiguration, patchPolicy } from './repo/configuration.js';
import { changedModelRequests, changedModels } from '../models/repo.js';
import { clearServiceRoleModels } from '../service-roles/repo.js';
import { type Store } from '../storage/database.js';
import { removeProjectDeliveryBodies } from '../storage/webhook-bodies.js';
import { type Actor, superAdmin } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { type InstallationSync } from '../app/installations.js';
import { dropUninstalledIntegrations } from './integrations.js';
import { markRemoving, unmarkRemoving, unregisterRepository } from './registry.js';
import { engineInstance } from '../tasks/repo/claims.js';
import { readRepository } from '../tasks/repo/reads.js';
import { forgetInstalledRepository } from '../installations/repositories.js';
import { forgetRepositoryDelegations } from '../identity/records.js';
import { forgetRepositoryMemberCache } from '../identity/storage.js';
import { type ProjectService } from './service.js';
import { type ProjectToolsService } from './tools.js';
import { removeBrowserEvidence } from '../browser/evidence.js';
import { removeProjectSkillStore, resolveSkillStoreRoot } from '../roles/skill-store.js';
import { clearConsolidationModels, deleteConsolidationScope, releaseConsolidationModels } from '../memory/consolidation-storage.js';
import { deleteProjectSyncData, sweepUnreferencedSyncBlobs } from '../sync/storage.js';
import { removeProjectCaretakingFiles } from '../caretaking/storage.js';
import { sshAccess } from './ssh-access.js';
import { invalidateNodeVolumeCache } from '../cluster/storage.js';
import { updateTasks } from '../tasks/repo/tasks.js';
import { secretAccess } from './secret-access.js';
import { clusterSql } from '../cluster/repo.js';
import { serviceRolesChanged } from '../service-roles/view.js';
import { invalidateBoardReportCache } from '../public-board/reports.js';

// The task engine's running work on a repository's computer; a deletion waits for it before removing task rows.
export interface RunningTasks { working(repositoryId: string): Promise<unknown>[] }
export interface RunningConsolidations {
  stopScope(scopeKind: 'project', scopeId: string): Promise<unknown>;
  workingForProject(repositoryId: string): Promise<unknown>[];
}
export interface RunningWebhooks {
  workingForProject(repositoryId: string): Promise<unknown>[];
}
export interface RunningBoards {
  workingForProject(repositoryId: string): Promise<unknown>[];
  removeProject?(repositoryId: string): Promise<void>;
}
const finished = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];

/** Removes the registration and its data. The audit survives, and the caller cleans up evidence after commit. */
async function releaseRepository(store: Store, id: string, audit?: () => void): Promise<string[]> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, id);
    audit?.();
    // A role a group binding still names stays (disabled below).
    const removedRoles = await sql`DELETE FROM service_roles WHERE project_id=${id}
      AND id NOT IN (SELECT service_role_id FROM channel_service_bindings) RETURNING id`;
    const disabledRoles = await sql`UPDATE service_roles SET enabled=0 WHERE project_id=${id} AND enabled<>0 RETURNING id`;
    await serviceRolesChanged(store, [...removedRoles, ...disabledRoles].map(row => row.id));
    for (const table of ['role_config_heads', 'role_config_revisions', 'role_snapshots', 'skill_bundle_revisions',
      'manager_revisions', 'manager_dispatch_prompts', 'manager_rules', 'manager_migrations', 'policies'])
      await sql`DELETE FROM ${sql(table)} WHERE repository_id=${id}`;
    await sql`DELETE FROM settings WHERE key = ${'roles:' + id}`;
    await store.changes.changed('role_config_heads', 'policies');
    await sql`DELETE FROM skill_versions WHERE skill_id IN (SELECT id FROM skills WHERE repository_id=${id})`;
    await sql`DELETE FROM skills WHERE repository_id=${id}`;

    for (const table of ['bot_pull_requests', 'bot_pr_states']) await sql`DELETE FROM ${sql(table)} WHERE repository_id=${id}`;
    // Review tables without a copy (W11d); a development's progress also goes with its task.
    await sql`DELETE FROM review_objects WHERE repository_id=${id}`;
    await sql`DELETE FROM issue_development_progress WHERE repository_id=${id}`;
    await sql`DELETE FROM review_summaries WHERE repository_id=${id}`;
    await deleteOnboarding(sql, id);
    await sql`DELETE FROM bot_pr_requests WHERE repository_id=${id}`;
    await sql`DELETE FROM bot_branches WHERE repository_id=${id}`;
    await sql`DELETE FROM bot_branch_qa_passes WHERE repository_id=${id}`;
    // Project configuration (W9a) cascades from the registration (`unregisterRepository`); what an installation checked of
    // the repository's integrations does not reference it.
    await sql`DELETE FROM repo_integrations WHERE repository_id=${id}`;
    // Event intake (W5): the project's external clients take their grants, subscriptions, cursors and forwards with them,
    // its deliveries their inbox rows and event feed (foreign keys cascade).
    await sql`DELETE FROM external_clients WHERE repository_id=${id}`;
    await sql`DELETE FROM external_deliveries WHERE repository_id=${id}`;
    await sql`DELETE FROM external_events WHERE repository_id=${id}`;
    await sql`DELETE FROM event_subscriptions WHERE repository_id=${id}`;
    await sql`DELETE FROM webhook_inbox WHERE repository_id=${id}`;
    await sql`DELETE FROM deliveries WHERE repository_id=${id}`;
    await sql`DELETE FROM dispatch_events WHERE repository_id=${id}`;
    await sql`DELETE FROM dispatch_threads WHERE repository_id=${id}`;
    // Its model requests and the models only it could use (their prices, grants and catalog choices cascade); a shared
    // model only loses its grant. A reference to one of its models elsewhere is cleared as a model deletion clears it.
    await changedModelRequests(store, (await sql`DELETE FROM model_requests WHERE repository_id=${id}
      OR task_id IN (SELECT t.id FROM tasks t WHERE t.repository_id=${id}) RETURNING id`).map(row => row.id));
    const models = (await sql`DELETE FROM models WHERE repository_id=${id} RETURNING id`).map(row => String(row.id));
    await sql`DELETE FROM model_projects WHERE repository_id=${id}`;
    await clearPolicyModels(store, models);
    await clearServiceRoleModels(store, models);
    await clearBindingModels(store, models, 'system');
    await clearConsolidationModels(store, models);
    await releaseConsolidationModels(store, models, 'system');
    await deleteConsolidationScope(store, 'project', id);
    // What the legacy memory migration recorded of the project, and the revisions of its board scripts and board data.
    await sql`DELETE FROM project_memory_migrations WHERE repository_id=${id}`;
    await sql`DELETE FROM project_memories WHERE repository_id=${id}`;
    await store.settings.removeIds('board_scripts_rev:', [id]);
    await store.settings.removeIds('board_data_rev:', [id]);
    await changedModels(store);
    // The file sync's rows of the project's scopes (W9b); its blobs go with the files (`removeProjectRecords`).
    await deleteProjectSyncData(store, id, { files: false });
    // The retired Kanban's values and the public board's reports, settings, extensions (their runs cascade), consents and jobs.
    await sql`DELETE FROM board_values WHERE repository_id=${id}`;
    for (const table of ['public_board_reports', 'public_board_report_settings', 'public_board_extensions', 'public_board_settings', 'public_board_consents', 'public_board_jobs'] as const) {
      await sql`DELETE FROM ${sql(table)} WHERE repository_id=${id}`;
    }
    // Schedules and notifications (W7), children and scoped accounting before the plans and subscriptions they name.
    await sql`DELETE FROM notification_attempts WHERE outbox_id IN (SELECT id FROM notification_outbox WHERE project_id=${id})`;
    await sql`DELETE FROM schedule_business_runs WHERE occurrence_id IN (SELECT id FROM schedule_occurrences WHERE project_id=${id})`;
    for (const table of ['schedule_usage', 'schedule_notification_slots', 'schedule_budgets'] as const)
      await sql`DELETE FROM ${sql(table)} WHERE (scope='project' AND scope_id=${id}) OR (scope='schedule' AND (scope_id IN (SELECT id FROM schedules WHERE project_id=${id})
        OR scope_id IN (SELECT id FROM notification_subscriptions WHERE project_id=${id})
        OR scope_id IN (SELECT id FROM channel_event_subscriptions WHERE project_ids = ARRAY[${id}]::text[])))`;
    await sql`DELETE FROM schedule_occurrences WHERE project_id=${id}`;
    await sql`DELETE FROM event_feed_cursors WHERE consumer_id IN (SELECT 'notification_subscriptions:' || id FROM notification_subscriptions WHERE project_id=${id})`;
    for (const table of ['notification_outbox', 'schedules', 'notification_subscriptions', 'schedule_events', 'schedule_operations', 'schedule_audit', 'schedule_migrations', 'notification_subscription_migrations'] as const)
      await sql`DELETE FROM ${sql(table)} WHERE project_id=${id}`;
    await sql`DELETE FROM channel_event_deliveries WHERE project_id=${id}`;
    await sql`DELETE FROM channel_event_feed WHERE project_id=${id}`;
    const eventSubs = await sql`SELECT id, projects, state, delivery_mode FROM channel_event_subscriptions WHERE project_ids @> ARRAY[${id}]::text[] AND state <> 'deleted'`;
    const nowMs = Date.now();
    for (const sub of eventSubs) {
      let projects: string[] = [];
      try { projects = JSON.parse(String(sub.projects || '[]')); } catch { continue; }
      if (!Array.isArray(projects) || !projects.includes(id)) continue;
      const remaining = projects.filter(p => p !== id);
      if (remaining.length === 0) {
        await sql`UPDATE channel_event_subscriptions
          SET projects='[]', state='paused', reason='project_deleted', revision=revision+1, updated_at=${nowMs}
          WHERE id=${String(sub.id)}`;
        if (sub.delivery_mode === 'direct_template') {
          await sql`DELETE FROM event_feed_cursors WHERE consumer_id=${'notification_subscriptions:' + String(sub.id)}`;
        }
      } else {
        await sql`UPDATE channel_event_subscriptions
          SET projects=${JSON.stringify(remaining)}, revision=revision+1, updated_at=${nowMs}
          WHERE id=${String(sub.id)}`;
      }
    }
    // The project computer, its operations, node binding and volumes, its own SSH targets and the bindings of shared
    // ones (W9c), by name so the in-memory views of the bindings and SSH targets forget them.
    for (const statement of [
      'DELETE FROM environment_operation_nodes WHERE operation_id IN (SELECT id FROM environment_operations WHERE repository_id=?)',
      'DELETE FROM environment_operations WHERE repository_id=?', 'DELETE FROM project_environments WHERE repository_id=?',
      'DELETE FROM repository_node_bindings WHERE repository_id=?', 'DELETE FROM repository_node_volumes WHERE repository_id=?',
      'DELETE FROM ssh_target_projects WHERE repository_id=? OR target_id IN (SELECT id FROM ssh_targets WHERE owner_project=?)',
      'DELETE FROM ssh_targets WHERE owner_project=?',
    ]) await clusterSql.run(store, statement, ...Array<string>((statement.match(/\?/g) ?? []).length).fill(id));
    invalidateNodeVolumeCache(store, id);
    const tasks = (await sql`DELETE FROM tasks WHERE repository_id=${id} RETURNING id`).map(row => String(row.id));
    await sql`DELETE FROM task_workspaces WHERE repository_id=${id}`;
    // Configuration, trigger, evaluation and board data keyed by the registration cascade from it.
    await unregisterRepository(store, id);
    await store.changes.changed('project_secret_variables');
    await forgetInstalledRepository(store, id);
    await forgetRepositoryDelegations(store, id);
    await forgetRepositoryMemberCache(store, id);
    invalidateBoardReportCache(store, id);
    return tasks;
  });
}

/** Deletes a project's rows before removing any files they used. */
export async function removeProjectRecords(store: Store, id: string, options: { files?: boolean } = {}): Promise<void> {
  const taskIds = await releaseRepository(store, id);
  if (options.files === true) await store.pg.afterCommit(async () => {
    removeProjectDeliveryBodies(store, id);
    removeProjectCaretakingFiles(store, id);
    removeBrowserEvidence(store, taskIds);
    await sweepUnreferencedSyncBlobs(store);
    await store.trajectories.remove({ repository_id: id });
  });
}

// Both project-removal endpoints share environment and record cleanup. Off-installation removal first checks GitHub.
export class ProjectRemoval {
  constructor(readonly store: Store, readonly installations?: InstallationSync, readonly projects?: ProjectService, readonly engine?: RunningTasks,
    readonly settleMs = 120_000, readonly projectTools?: ProjectToolsService, readonly consolidation?: RunningConsolidations, readonly webhooks?: RunningWebhooks, readonly boards?: RunningBoards) {}
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    // The legacy local removal endpoint must also remove the environment and notes, rather than only database rows.
    const local = /^\/api\/projects\/([1-9]\d*)$/.exec(url.pathname);
    if (local && method === 'DELETE') {
      superAdmin(user); fields(input, ['confirm']);
      const id = local[1]!;
      if (!await readRepository(this.store, id)) fail(404, 'repository_not_found');
      if (await clusterSql.get(this.store, "SELECT 1 FROM environment_operations WHERE repository_id=? AND state='pending'", id)) fail(409, 'project_account_pending');
      await this.removeRegistered(user, id); return { deleted: true };
    }
    // The console's GitHub-checked project deletion. Plain DELETE /api/installations/:id only hides a list row.
    const match = /^\/api\/installations\/([1-9]\d*)\/removal$/.exec(url.pathname);
    if (!match || method !== 'DELETE') return undefined;
    superAdmin(user); fields(input, ['confirm']); if (input.confirm !== true) fail(400, 'confirmation_required');
    return this.remove(user, match[1]!);
  }
  private async remove(user: Actor, id: string): Promise<Json> {
    const registered = await readRepository(this.store, id);
    const listed = (await this.store.pg.sql`SELECT account_id FROM installed_repositories WHERE repository_id=${id}
      ORDER BY account_id COLLATE "C"`).map(row => String(row.account_id));
    if (!registered && !listed.length) return fail(404, 'repository_not_found');
    if (!this.installations) return fail(503, 'sync_not_configured');
    // The project's own account decides; a repository never started needs every account that lists it to have lost it.
    for (const account of registered ? [String(registered.account_id)] : listed) {
      const access = await this.installations.access(account, id);
      if (access.state !== 'gone') fail(409, access.state === 'limited' ? 'repository_permissions_insufficient' : 'repository_still_accessible');
    }
    if (!registered) {
      if (await readRepository(this.store, id)) fail(409, 'repository_started');
      // Audited with the removal of what the accounts saw of the repository; a start that registered it meanwhile wins.
      await this.store.pg.transaction(async sql => {
        await lockProjectConfiguration(sql, id);
        if ((await sql`SELECT 1 FROM repositories WHERE id=${id}`).length) fail(409, 'repository_started');
        await deleteOnboarding(sql, id);
        await forgetInstalledRepository(this.store, id);
        this.store.audit(user.id, 'repository.removed', id, id);
      });
      const removed = { deleted: true, repository_id: id, registered: false };
      await dropUninstalledIntegrations(this.store.pg.sql);
      // A grant made before the repository was enabled goes with it, as a project's grants go with the project.
      await forgetRepositoryDelegations(this.store, id);
      await forgetRepositoryMemberCache(this.store, id);
      sshAccess.reconcile();
      secretAccess.reconcile();
      return removed;
    }
    return this.removeRegistered(user, id);
  }
  private async removeRegistered(user: Actor, id: string): Promise<Json> {
    // The removal fence (src/projects/registry.ts): from the mark on, no process claims a task, queues a computer
    // operation or binds the computer for this project, and whatever did before has committed. A second removal of the
    // same project, in any process, is refused while this one runs.
    const owner = engineInstance(this.store).id;
    await markRemoving(this.store, id, owner);
    this.projects?.beginRemoval(id);
    let removedRows = false;
    try {
      // Every unfinished task is cancelled: a running one stops at its next checkpoint and can no longer write its own
      // status back. The project is also disabled, so it stays without work should this removal not finish.
      await patchPolicy(this.store, id, { enabled: 0 });
      this.store.audit(user.id, 'repository.deleting', id, id);
      await updateTasks(this.store, sql => sql`repository_id=${id} AND status<>ALL(${finished})`,
        { status: 'cancelled', error_code: 'repository_deleted', claim_token: null, updated_at: new Date().toISOString() });
      await this.consolidation?.stopScope('project', id);
      // Stopping the computer also interrupts the command a running task is waiting for.
      await this.projects?.removeEnvironment(id, this.settleMs);
      if (!await this.settled(id) || this.working(id).length) fail(409, 'tasks_still_stopping');
      const taskIds = await releaseRepository(this.store, id, () => {
        if (this.working(id).length) fail(409, 'tasks_still_stopping');
        this.store.audit(user.id, 'repository.deleted', id, id);
      });
      removedRows = true;
      sshAccess.reconcile();
      secretAccess.reconcile();
      // The notes volume goes only once the rows are committed: a refusal before or inside the transaction leaves the
      // project, its notes and its evidence intact, and a manager that cannot delete the volume no longer turns a
      // committed deletion into an error. The failure is recorded, and the volume may be left behind.
      try { await this.projects?.removeNotes(id, this.settleMs); }
      catch { this.store.audit(user.id, 'repository.notes_removal_failed', id, id); }
      // The evidence files go only once the rows are committed: a refused commit keeps the trajectory files and blobs on
      // disk, so what a failed deletion leaves behind still explains itself. A cleanup that fails is recorded, not
      // reported as the deletion having been rolled back (trajectories.remove audits through the store's cleanup hook).
      try {
        await this.store.trajectories.remove({ repository_id: id });
        removeProjectDeliveryBodies(this.store, id);
        removeProjectCaretakingFiles(this.store, id);
        removeBrowserEvidence(this.store, taskIds);
      }
      catch { this.store.audit(user.id, 'repository.evidence_removal_failed', id, id); }
      try { await this.projectTools?.removeProject(id); }
      catch { this.store.audit(user.id, 'repository.project_tools_removal_failed', id, id); }
      try {
        const skillRoot = resolveSkillStoreRoot(this.store);
        if (skillRoot) removeProjectSkillStore(skillRoot, id);
      }
      catch { this.store.audit(user.id, 'repository.skill_store_removal_failed', id, id); }
      try { await sweepUnreferencedSyncBlobs(this.store); }
      catch { this.store.audit(user.id, 'repository.sync_blobs_removal_failed', id, id); }
      try { await this.boards?.removeProject?.(id); }
      catch { this.store.audit(user.id, 'repository.public_board_removal_failed', id, id); }
      return { deleted: true, repository_id: id, registered: true };
    } finally {
      this.projects?.endRemoval(id);
      // A removal that stopped short lets the project's work start again once re-enabled; a finished one took the mark
      // with the row.
      if (!removedRows) await unmarkRemoving(this.store, id, owner).catch(error => console.error('[projects] removal mark not cleared:', id, error));
    }
  }
  private working(id: string): Promise<unknown>[] {
    return [...(this.engine?.working(id) || []), ...(this.consolidation?.workingForProject(id) || []), ...(this.webhooks?.workingForProject(id) || []), ...(this.boards?.workingForProject(id) || [])];
  }
  private async settled(id: string): Promise<boolean> {
    const work = this.working(id); if (!work.length) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(work), new Promise(resolve => { timer = setTimeout(resolve, this.settleMs); })]); clearTimeout(timer);
    return !this.working(id).length;
  }
}
