import type { Row, Store } from '../../storage/database.js';
import { appendPlatformEvent } from '../../events/feed.js';
import {
  DEFAULT_HOTSPOT_SETTINGS,
  parseJsonValue,
  type HotspotSettings,
} from './policy.js';

const iso = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

function mapSettings(row: Row | undefined): HotspotSettings {
  if (!row) return { ...DEFAULT_HOTSPOT_SETTINGS };
  return {
    hotspot_window_days: Number(row.hotspot_window_days ?? DEFAULT_HOTSPOT_SETTINGS.hotspot_window_days),
    hotspot_top_n: Number(row.hotspot_top_n ?? DEFAULT_HOTSPOT_SETTINGS.hotspot_top_n),
    hotspot_min_hits: Number(row.hotspot_min_hits ?? DEFAULT_HOTSPOT_SETTINGS.hotspot_min_hits),
    hotspot_concurrency_threshold: Number(row.hotspot_concurrency_threshold ?? DEFAULT_HOTSPOT_SETTINGS.hotspot_concurrency_threshold),
  };
}

export async function readPruningSettings(store: Store, repositoryId: string): Promise<HotspotSettings> {
  const [row] = await store.pg.sql`
    SELECT hotspot_window_days, hotspot_top_n, hotspot_min_hits, hotspot_concurrency_threshold
    FROM review_pruning_settings WHERE repository_id=${repositoryId}`;
  return mapSettings(row);
}

export async function writePruningSettings(store: Store, repositoryId: string, settings: HotspotSettings, nowIso: string): Promise<HotspotSettings> {
  const [row] = await store.pg.sql`
    INSERT INTO review_pruning_settings(
      repository_id, hotspot_window_days, hotspot_top_n, hotspot_min_hits, hotspot_concurrency_threshold, created_at, updated_at
    ) VALUES(
      ${repositoryId}, ${settings.hotspot_window_days}, ${settings.hotspot_top_n}, ${settings.hotspot_min_hits},
      ${settings.hotspot_concurrency_threshold}, ${nowIso}, ${nowIso}
    )
    ON CONFLICT (repository_id) DO UPDATE SET
      hotspot_window_days=EXCLUDED.hotspot_window_days,
      hotspot_top_n=EXCLUDED.hotspot_top_n,
      hotspot_min_hits=EXCLUDED.hotspot_min_hits,
      hotspot_concurrency_threshold=EXCLUDED.hotspot_concurrency_threshold,
      updated_at=EXCLUDED.updated_at
    RETURNING hotspot_window_days, hotspot_top_n, hotspot_min_hits, hotspot_concurrency_threshold`;
  return mapSettings(row);
}

export interface ClusterView {
  id: string;
  repository_id: string;
  signature: string;
  category: string;
  rule_id: string;
  normalized_path: string;
  occurrences: number;
  first_seen_at: string | null;
  last_seen_at: string | null;
  sample_finding_ids: string[];
  status: 'pending' | 'confirmed' | 'dismissed';
  resolved_by: string | null;
  resolved_at: string | null;
  reason: string;
  created_at: string;
  updated_at: string;
}

export function mapCluster(row: Row): ClusterView {
  const parsedSamples = parseJsonValue(row.sample_finding_ids);
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    signature: String(row.signature),
    category: String(row.category),
    rule_id: String(row.rule_id),
    normalized_path: String(row.normalized_path),
    occurrences: Number(row.occurrences ?? 0),
    first_seen_at: iso(row.first_seen_at),
    last_seen_at: iso(row.last_seen_at),
    sample_finding_ids: Array.isArray(parsedSamples) ? parsedSamples.map(String) : [],
    status: row.status === 'confirmed' || row.status === 'dismissed' ? row.status : 'pending',
    resolved_by: row.resolved_by ? String(row.resolved_by) : null,
    resolved_at: iso(row.resolved_at),
    reason: String(row.reason ?? ''),
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

export async function listClusters(store: Store, repositoryId: string): Promise<ClusterView[]> {
  const rows = await store.pg.sql`
    SELECT * FROM review_defect_clusters WHERE repository_id=${repositoryId}
    ORDER BY (status = 'pending') DESC, occurrences DESC, last_seen_at DESC, id ASC`;
  return rows.map(mapCluster);
}

export async function readCluster(store: Store, repositoryId: string, clusterId: string): Promise<ClusterView | undefined> {
  const [row] = await store.pg.sql`
    SELECT * FROM review_defect_clusters WHERE repository_id=${repositoryId} AND id=${clusterId}`;
  return row ? mapCluster(row) : undefined;
}

export interface RollupView {
  repository_id: string;
  rule_id: string;
  bucket_month: string;
  exposures: number;
  adopted: number;
  dismissed: number;
  updated_at: string;
}

export async function listRollups(store: Store, repositoryId: string, limit = 120): Promise<RollupView[]> {
  const rows = await store.pg.sql`
    SELECT * FROM review_rule_rollups WHERE repository_id=${repositoryId}
    ORDER BY bucket_month DESC, rule_id ASC LIMIT ${limit}`;
  return rows.map(row => ({
    repository_id: String(row.repository_id),
    rule_id: String(row.rule_id),
    bucket_month: String(row.bucket_month),
    exposures: Number(row.exposures ?? 0),
    adopted: Number(row.adopted ?? 0),
    dismissed: Number(row.dismissed ?? 0),
    updated_at: iso(row.updated_at) ?? '',
  }));
}

export async function emitScheduleEvent(store: Store, input: {
  eventKey: string;
  projectId: string;
  type: 'review.pruning.suggested' | 'review.hotspot.concurrency';
  incident: string;
  payload: Record<string, unknown>;
  createdAt: number;
}): Promise<boolean> {
  const inserted = await appendPlatformEvent(store.pg.sql, {
    event_key: input.eventKey,
    project_id: input.projectId,
    event_type: input.type,
    dedup_key: input.eventKey,
    incident: input.incident,
    payload: JSON.stringify(input.payload),
    created_at: input.createdAt,
  });
  return inserted !== null;
}
