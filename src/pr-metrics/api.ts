import { metrics } from './repo.js';
import { myContributions } from './contributions.js';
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
import {
  computeDeliveryComparison,
  computeDeliveryObservability,
  listAiReviewFindings,
  listCiGateRuns,
  listIssueLifecycle,
  observabilityDefinitions,
  observabilityMetricValue,
} from './observability.js';
import { PR_METRICS_DEFINITIONS } from './definitions.js';
import { csvCell } from './math.js';
import { parseWorkFlowWindow, queryRepositoryWorkFlow } from './work-flow.js';
import type { DeliveryWindowRange } from './types.js';

function parseRangeMs(name: string, raw: string | null): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) fail(400, 'pr_metrics_invalid_window', name);
  return ms;
}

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

  // Versioned metric definitions shared by console, exports and public board (#42).
  if (method === 'GET' && path === '/api/pr-metrics/definitions') {
    return observabilityDefinitions() as unknown as Json;
  }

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

  if (method === 'GET' && tail === 'my-contributions') {
    repository(store, user, repoId);
    return myContributions(store, user, repoId);
  }

  if (method === 'GET' && tail === 'overview') {
    repository(store, user, repoId);
    const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
    const includeTimeseries = url.searchParams.get('include_timeseries') === '1';
    // The trend range is fixed at 180d and independent of the snapshot window, so both reads can run together.
    // allSettled observes both reads from launch: if one fails, the other is still awaited before the error is
    // thrown, so a store teardown cannot leave a sibling read as an unhandled rejection.
    const [timeseriesResult, snapshotResult] = await Promise.allSettled([
      includeTimeseries
        ? getRepositoryDeliveryTimeseries(store, repoId, { window: '180d' })
        : Promise.resolve(null),
      getRepositoryDeliverySnapshot(store, repoId, { window }),
    ]);
    if (snapshotResult.status === 'rejected') throw snapshotResult.reason;
    if (timeseriesResult.status === 'rejected') throw timeseriesResult.reason;
    const snapshot = snapshotResult.value;
    const timeseries = timeseriesResult.value;
    const permissions = {
      can_write_tasks: canCapability(user, repoId, 'tasks.write'),
      can_configure: canCapability(user, repoId, 'config.write'),
    };
    if (timeseries) {
      return { ...snapshot, timeseries, permissions } as unknown as Json;
    }
    return { ...snapshot, permissions } as unknown as Json;
  }

  // Internal Issue/PR daily flow for the Issue & PR overview tab (#54), using the same facts as the
  // public board's work_trend contract but without requiring the public board to be enabled.
  if (method === 'GET' && tail === 'issue-pr-flow') {
    repository(store, user, repoId);
    const window = parseWorkFlowWindow(url.searchParams.get('window'));
    if (!window) {
      fail(400, 'pr_metrics_invalid_window', 'window');
      return undefined;
    }
    const flow = await queryRepositoryWorkFlow(store, repoId, { window });
    return flow as unknown as Json;
  }

  if (method === 'GET' && (tail === 'timeseries' || tail === 'trends')) {
    repository(store, user, repoId);
    const bucket = url.searchParams.get('bucket') || 'week';
    if (bucket !== 'week') fail(400, 'pr_metrics_invalid_bucket', 'bucket');
    const window = parseDeliveryWindow(url.searchParams.get('window'), '180d');
    const metric = url.searchParams.get('metric') || undefined;
    if (metric && !PR_METRICS_DEFINITIONS.some(d => d.id === metric)) {
      fail(400, 'pr_metrics_invalid_metric', 'metric');
    }
    const points = await getRepositoryDeliveryTimeseries(store, repoId, { window });
    return {
      repository_id: repoId,
      bucket: 'week',
      window,
      definitions_version: observabilityDefinitions().definitions_version,
      metric: metric ?? null,
      points,
    } as unknown as Json;
  }

  if (method === 'GET' && tail === 'compare') {
    repository(store, user, repoId);
    const nowMs = Date.now();
    const compareTo = parseRangeMs('compare_to', url.searchParams.get('compare_to')) ?? nowMs;
    const compareFrom = parseRangeMs('compare_from', url.searchParams.get('compare_from')) ?? compareTo - 7 * 86_400_000;
    const baseTo = parseRangeMs('base_to', url.searchParams.get('base_to')) ?? compareFrom;
    const baseFrom = parseRangeMs('base_from', url.searchParams.get('base_from')) ?? baseTo - 7 * 86_400_000;
    for (const [from, to, label] of [
      [baseFrom, baseTo, 'base'],
      [compareFrom, compareTo, 'compare'],
    ] as const) {
      if (from > to) fail(400, 'pr_metrics_invalid_window', `${label}_from`);
      if (to - from > 366 * 86_400_000) fail(400, 'pr_metrics_invalid_window', label);
    }
    const base: DeliveryWindowRange = { from: new Date(baseFrom).toISOString(), to: new Date(baseTo).toISOString() };
    const compare: DeliveryWindowRange = { from: new Date(compareFrom).toISOString(), to: new Date(compareTo).toISOString() };
    const result = await computeDeliveryComparison(store, repoId, base, compare, nowMs);
    return result as unknown as Json;
  }

  if (method === 'GET' && tail === 'drilldown') {
    repository(store, user, repoId);
    const kind = url.searchParams.get('kind') || '';
    const allowed = ['aging', 'conflict_hotspots', 'ai_findings', 'issues', 'ci_runs', 'reverts', 'bot_vs_human'];
    if (!allowed.includes(kind)) fail(400, 'pr_metrics_invalid_drilldown', 'kind');
    const window = parseDeliveryWindow(url.searchParams.get('window'), '30d');
    const limitRaw = Number(url.searchParams.get('limit') || 50);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    const snapshot = await getRepositoryDeliverySnapshot(store, repoId, { window });
    const obs = snapshot.observability;
    const fromIso = obs.window.from;
    const toIso = obs.window.to;
    if (kind === 'aging') {
      return { kind, repository_id: repoId, window, definitions_version: obs.definitions_version, items: obs.wip.oldest } as unknown as Json;
    }
    if (kind === 'conflict_hotspots') {
      return {
        kind,
        repository_id: repoId,
        window,
        definitions_version: obs.definitions_version,
        available: obs.conflicts.hotspots_available,
        items: obs.conflicts.hotspots,
      } as unknown as Json;
    }
    if (kind === 'ai_findings') {
      const items = await listAiReviewFindings(store, repoId, { limit, fromIso, toIso });
      return {
        kind,
        repository_id: repoId,
        window,
        definitions_version: obs.definitions_version,
        available: obs.ai_review.available,
        items,
      } as unknown as Json;
    }
    if (kind === 'issues') {
      const stateRaw = url.searchParams.get('state');
      const state = stateRaw === 'open' || stateRaw === 'closed' ? stateRaw : undefined;
      const items = await listIssueLifecycle(store, repoId, { limit, state });
      return {
        kind,
        repository_id: repoId,
        window,
        definitions_version: obs.definitions_version,
        available: obs.issues.available,
        items,
      } as unknown as Json;
    }
    if (kind === 'ci_runs') {
      const items = await listCiGateRuns(store, repoId, { limit });
      return {
        kind,
        repository_id: repoId,
        window,
        definitions_version: obs.definitions_version,
        available: obs.ci_gate.available,
        items,
      } as unknown as Json;
    }
    if (kind === 'reverts') {
      const reverts = await listRepositoryPrMetrics(store, repoId, { filter: 'reverted', limit });
      const fixForward = await listRepositoryPrMetrics(store, repoId, { filter: 'fix_forward', limit });
      return {
        kind,
        repository_id: repoId,
        window,
        definitions_version: obs.definitions_version,
        items: reverts.prs,
        fix_forward: fixForward.prs,
      } as unknown as Json;
    }
    return {
      kind,
      repository_id: repoId,
      window,
      definitions_version: obs.definitions_version,
      items: [],
      funnel: { human: obs.funnel.human, bot: obs.funnel.bot },
    } as unknown as Json;
  }

  if (method === 'GET' && tail === 'export') {
    repository(store, user, repoId);
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    if (format !== 'json' && format !== 'csv') fail(400, 'pr_metrics_invalid_export_format', 'format');
    const window = parseDeliveryWindow(url.searchParams.get('window'), '30d');
    const snapshot = await getRepositoryDeliverySnapshot(store, repoId, { window });
    const obs = snapshot.observability;
    const generatedAt = new Date().toISOString();
    if (format === 'csv') {
      const header = ['metric_id', 'label', 'category', 'unit', 'value', 'samples', 'definitions_version', 'window_from', 'window_to'];
      const lines = [header.join(',')];
      for (const def of PR_METRICS_DEFINITIONS) {
        const val = observabilityMetricValue(obs, def.id);
        lines.push([
          def.id,
          def.label,
          def.category,
          def.unit,
          val.value,
          val.samples,
          obs.definitions_version,
          obs.window.from,
          obs.window.to,
        ].map(csvCell).join(','));
      }
      return {
        format: 'csv',
        filename: `pr-metrics-${repoId}-${obs.window.to.slice(0, 10)}.csv`,
        content_type: 'text/csv; charset=utf-8',
        content: `${lines.join('\r\n')}\r\n`,
      } as unknown as Json;
    }
    return {
      format: 'json',
      filename: `pr-metrics-${repoId}-${obs.window.to.slice(0, 10)}.json`,
      generated_at: generatedAt,
      repository_id: repoId,
      definitions_version: obs.definitions_version,
      window: { name: window, from: obs.window.from, to: obs.window.to },
      definitions: observabilityDefinitions().metrics,
      observability: obs,
    } as unknown as Json;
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
