import { metrics } from './repo.js';
import type { Store } from '../storage/database.js';
import { repository, scope, type Actor } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import {
  updateDeliveryMetricsSettings,
  validateDeliverySettingsPatch,
} from './storage.js';
import {
  createManualAttribution,
  listRepositoryAttributions,
  reviewAttribution,
} from './attribution.js';
import {
  getCrossRepoDeliverySnapshot,
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  listRepositoryPrMetrics,
  parseDeliveryWindow,
} from './snapshot.js';
import { queueRepositoryBackfill, type PrMetricsBackfillWorker } from './backfill.js';

function canCapability(user: Actor, repositoryId: string, capability: string): boolean {
  try {
    if (user.context) authorize(user.context, capability, { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

export async function prMetricsApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  backfill?: PrMetricsBackfillWorker,
): Promise<Json | undefined> {
  const path = url.pathname;

  // Cross-repo daily delivery health snapshot (scoped to authorized repositories)
  if (method === 'GET' && path === '/api/pr-metrics/cross-repo-snapshot') {
    const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
    const onlyBreached = url.searchParams.get('only_breached') === '1' || url.searchParams.get('only_breached') === 'true';
    const includeDisabled = url.searchParams.get('include_disabled') === '1';

    let allowedIds: string[] | null;
    if (user.role === 'super_admin' && !user.context?.project_id) {
      const scoped = scope(user, 'id');
      if (scoped.sql === '1=1') {
        allowedIds = null;
      } else {
        const rows = await metrics.all(store, `SELECT id FROM repositories WHERE ${scoped.sql}`, ...scoped.args);
        allowedIds = rows.map(r => String(r.id));
      }
    } else {
      allowedIds = user.repositories.filter(id => {
        try {
          if (user.context) authorize(user.context, 'tasks.read', { project_id: id });
          return true;
        } catch {
          return false;
        }
      });
    }

    return await getCrossRepoDeliverySnapshot(store, allowedIds, { window, onlyBreached, includeDisabled }) as unknown as Json;
  }

  const repoMatch = /^\/api\/repositories\/([^/]+)\/pr-metrics(?:\/(.*))?$/.exec(path);
  if (!repoMatch) return undefined;

  const repoId = decodeURIComponent(repoMatch[1]!);
  const tail = repoMatch[2] || '';

  if (method === 'GET' && tail === 'overview') {
    repository(store, user, repoId);
    const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
    const includeTimeseries = url.searchParams.get('include_timeseries') === '1';
    const snapshot = await getRepositoryDeliverySnapshot(store, repoId, { window });
    const permissions = {
      can_write_tasks: canCapability(user, repoId, 'tasks.write'),
      can_configure: canCapability(user, repoId, 'config.write'),
    };
    if (includeTimeseries) {
      const timeseries = await getRepositoryDeliveryTimeseries(store, repoId, { window: '180d' });
      return { ...snapshot, timeseries, permissions } as unknown as Json;
    }
    return { ...snapshot, permissions } as unknown as Json;
  }

  if (method === 'GET' && tail === 'timeseries') {
    repository(store, user, repoId);
    const bucket = url.searchParams.get('bucket') || 'week';
    if (bucket !== 'week') fail(400, 'pr_metrics_invalid_bucket', 'bucket');
    const window = parseDeliveryWindow(url.searchParams.get('window'), '180d');
    const points = await getRepositoryDeliveryTimeseries(store, repoId, { window });
    return { repository_id: repoId, bucket: 'week', window, points } as unknown as Json;
  }

  if (method === 'GET' && tail === 'prs') {
    repository(store, user, repoId);
    const filter = url.searchParams.get('filter') || 'all';
    if (!['all', 'high_risk_stale', 'conflicted', 'reverted', 'fix_forward'].includes(filter)) {
      fail(400, 'pr_metrics_invalid_filter', 'filter');
    }
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    return await listRepositoryPrMetrics(store, repoId, {
      filter,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    }) as unknown as Json;
  }

  if (method === 'GET' && tail === 'attributions') {
    repository(store, user, repoId);
    const confidence = url.searchParams.get('confidence') || undefined;
    const outcomeKind = url.searchParams.get('outcome_kind') || undefined;
    const targetPrRaw = url.searchParams.get('target_pr_number');
    const targetPr = targetPrRaw ? Number(targetPrRaw) : undefined;
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    return await listRepositoryAttributions(store, repoId, {
      confidence,
      outcomeKind,
      targetPr: targetPr && Number.isSafeInteger(targetPr) ? targetPr : undefined,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    }) as unknown as Json;
  }

  if ((method === 'PATCH' || method === 'PUT') && tail === 'settings') {
    repository(store, user, repoId);
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const patch = validateDeliverySettingsPatch(input);
    const updated = await updateDeliveryMetricsSettings(store, repoId, patch);
    store.audit(user.username, 'pr_metrics.settings.updated', repoId, repoId);
    return {
      ok: true,
      repository_id: repoId,
      settings: updated.health,
      nightly_workflows: updated.nightly_workflows,
      snapshot: await getRepositoryDeliverySnapshot(store, repoId, { window: '7d' }),
    } as unknown as Json;
  }

  if (method === 'POST' && tail === 'attributions') {
    repository(store, user, repoId);
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const attribution = await createManualAttribution(store, repoId, input, user.username);
    store.audit(user.username, 'pr_metrics.attribution.created', `${repoId}:${attribution.id}`, repoId);
    return { attribution } as unknown as Json;
  }

  const attrMatch = /^attributions\/([A-Za-z0-9_-]{1,80})$/.exec(tail);
  if (method === 'PATCH' && attrMatch) {
    repository(store, user, repoId);
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const attribution = await reviewAttribution(store, repoId, attrMatch[1]!, input, user.username);
    store.audit(user.username, 'pr_metrics.attribution.reviewed', `${repoId}:${attribution.id}`, repoId);
    return { attribution } as unknown as Json;
  }

  if (method === 'POST' && tail === 'backfill') {
    repository(store, user, repoId);
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const lookbackRaw = input.lookback_days !== undefined ? Number(input.lookback_days) : undefined;
    if (lookbackRaw !== undefined && (!Number.isInteger(lookbackRaw) || lookbackRaw < 7 || lookbackRaw > 365)) {
      fail(400, 'pr_metrics_invalid_lookback_days', 'lookback_days');
    }
    const job = await queueRepositoryBackfill(store, repoId, {
      lookbackDays: lookbackRaw,
      force: input.force !== false,
    });
    store.audit(user.username, 'pr_metrics.backfill.queued', repoId, repoId);
    if (backfill) {
      // Trigger async low-priority pickup without blocking HTTP response
      void backfill.tick().catch(() => {});
    }
    return { job } as unknown as Json;
  }

  return undefined;
}
