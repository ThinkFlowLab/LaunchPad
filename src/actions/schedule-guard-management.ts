import type { Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import type { ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import type { ActionsScheduleGuard } from './schedule-guard.js';
import {
  buildActionsScheduleGuardView,
  computeScheduleGuardPreflight,
  formatCancelRecord,
  formatDispatchRecord,
  requestScheduleGuardScan,
  updateActionsScheduleGuardSettings,
  type UpdateActionsScheduleGuardInput,
} from './schedule-guard-storage.js';

export async function runActionsScheduleGuardManagementQuery(
  store: Store,
  _actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, unknown>,
  revision: string,
): Promise<Json> {
  const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20) || 20));
  const offset = Math.max(0, Number(args.offset ?? 0) || 0);

  if (operation === 'get_actions_schedule_guard') {
    return await buildActionsScheduleGuardView(store, projectId, revision, { limit }) as unknown as Json;
  }

  if (operation === 'list_actions_schedule_guard_dispatches') {
    const db = oldSql(store.pg);
    const dispatchRows = await db.all(
      'SELECT * FROM actions_schedule_guard_dispatches WHERE repository_id=? ORDER BY cycle_at_ms DESC, created_at DESC LIMIT ? OFFSET ?',
      projectId,
      limit + 1,
      offset,
    );
    const more = dispatchRows.length > limit;
    dispatchRows.splice(limit);
    const cancels = (await db.all(
      'SELECT * FROM actions_schedule_guard_cancels WHERE repository_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      projectId,
      limit,
      offset,
    )).map(formatCancelRecord);
    return {
      project_id: projectId,
      revision,
      dispatches: dispatchRows.map(formatDispatchRecord),
      cancels,
      next_offset: more ? offset + limit : null,
    } as unknown as Json;
  }

  return fail(400, 'unknown_management_query');
}

export async function executeActionsScheduleGuardManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, unknown>,
  guardService?: ActionsScheduleGuard,
): Promise<Json> {
  if (operation === 'actions_schedule_guard.update') {
    const patch: UpdateActionsScheduleGuardInput = {};
    if (args.enabled !== undefined) patch.enabled = args.enabled as boolean;
    if (args.grace_minutes !== undefined) patch.grace_minutes = args.grace_minutes as number;
    if (args.cancel_late_duplicate !== undefined) patch.cancel_late_duplicate = args.cancel_late_duplicate as boolean;
    if (args.excluded_workflows !== undefined) patch.excluded_workflows = args.excluded_workflows as string[];
    if (args.exclude_workflow !== undefined) patch.exclude_workflow = args.exclude_workflow as string;
    if (args.include_workflow !== undefined) patch.include_workflow = args.include_workflow as string;
    if (!Object.keys(patch).length) {
      return fail(400, 'invalid_actions_schedule_guard_settings');
    }
    const settings = await updateActionsScheduleGuardSettings(store, projectId, patch, actor.principal_id);
    if (settings.enabled) guardService?.wake();
    return {
      saved: true,
      settings,
      preflight: await computeScheduleGuardPreflight(store, projectId),
      configuration_url: `#/projects/${projectId}/automation`,
    } as unknown as Json;
  }

  if (operation === 'actions_schedule_guard.scan') {
    await requestScheduleGuardScan(store, projectId, Date.now(), false);
    if (guardService) {
      const scanResult = await guardService.scanRepository(projectId, { force: true });
      const view = await buildActionsScheduleGuardView(store, projectId, '');
      return {
        scanned: scanResult.scanned,
        queued: false,
        error: scanResult.error ?? null,
        scan: view.scan,
        summary: view.summary,
        preflight: view.preflight,
        workflows: view.workflows,
        configuration_url: `#/projects/${projectId}/automation`,
      } as unknown as Json;
    }
    const view = await buildActionsScheduleGuardView(store, projectId, '');
    return {
      scanned: false,
      queued: true,
      error: null,
      scan: view.scan,
      summary: view.summary,
      preflight: view.preflight,
      workflows: view.workflows,
      configuration_url: `#/projects/${projectId}/automation`,
    } as unknown as Json;
  }

  return fail(409, operation.replaceAll('.', '_') + '_not_registered');
}
