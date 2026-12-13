import { metrics } from './repo.js';
import type { Store } from '../storage/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { updateDeliveryMetricsSettings, validateDeliverySettingsPatch } from './storage.js';
import {
  getCrossRepoDeliverySnapshot,
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  parseDeliveryWindow,
} from './snapshot.js';

export const PR_METRICS_MANAGEMENT_QUERIES = [
  'get_pr_metrics',
  'get_cross_repo_delivery_snapshot',
] as const;

export const PR_METRICS_MANAGEMENT_COMMANDS = [
  'pr_metrics.settings.update',
] as const;

export const PR_METRICS_MANAGEMENT_QUERY_SET = new Set<string>(PR_METRICS_MANAGEMENT_QUERIES);
export const PR_METRICS_MANAGEMENT_COMMAND_SET = new Set<string>(PR_METRICS_MANAGEMENT_COMMANDS);

export async function runPrMetricsManagementQuery(
  store: Store,
  actor: ActorContext,
  operation: string,
  targetProjectId: string | undefined,
  authorizedProjectIds: string[],
  args: Record<string, any>,
  projectRevision?: string,
): Promise<Json> {
  if (operation === 'get_pr_metrics') {
    if (!targetProjectId || targetProjectId === 'platform') {
      return fail(400, 'project_target_required');
    }
    authorize(actor, 'tasks.read', { project_id: targetProjectId });
    const repo = await metrics.get(store, 'SELECT id, full_name FROM repositories WHERE id=?', targetProjectId);
    if (!repo) return fail(404, 'repository_not_found');

    const window = parseDeliveryWindow(typeof args.window === 'string' ? args.window : undefined, '7d');
    const snapshot = await getRepositoryDeliverySnapshot(store, targetProjectId, { window });
    const includeTimeseries = args.include_timeseries === true;
    return {
      ...snapshot,
      ...(includeTimeseries ? { timeseries: await getRepositoryDeliveryTimeseries(store, targetProjectId, { window: '180d' }) } : {}),
      project_id: targetProjectId,
      project_name: String(repo.full_name),
      revision: projectRevision ?? null,
      console_path: `#/projects/${targetProjectId}/overview/delivery`,
    } as unknown as Json;
  }

  if (operation === 'get_cross_repo_delivery_snapshot') {
    const window = parseDeliveryWindow(typeof args.window === 'string' ? args.window : undefined, '7d');
    const onlyBreached = args.only_breached === true;
    const ids = targetProjectId && targetProjectId !== 'platform'
      ? [targetProjectId]
      : authorizedProjectIds;
    for (const id of ids) authorize(actor, 'tasks.read', { project_id: id });
    const snapshot = await getCrossRepoDeliverySnapshot(store, ids, { window, onlyBreached });
    return {
      ...snapshot,
      console_path: '#/projects',
    } as unknown as Json;
  }

  return fail(400, 'invalid_management_arguments');
}

export async function executePrMetricsManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
): Promise<Json> {
  if (operation !== 'pr_metrics.settings.update') {
    return fail(400, 'invalid_management_arguments');
  }
  authorize(actor, 'config.write', { project_id: projectId });
  const repo = await metrics.get(store, 'SELECT id, full_name FROM repositories WHERE id=?', projectId);
  if (!repo) return fail(404, 'repository_not_found');

  const patch = validateDeliverySettingsPatch(args);
  const updated = await updateDeliveryMetricsSettings(store, projectId, patch);
  return {
    ok: true,
    project_id: projectId,
    project_name: String(repo.full_name),
    settings: updated.health,
    nightly_workflows: updated.nightly_workflows,
    snapshot: await getRepositoryDeliverySnapshot(store, projectId, { window: '7d' }),
    console_path: `#/projects/${projectId}/overview/delivery`,
  } as unknown as Json;
}
