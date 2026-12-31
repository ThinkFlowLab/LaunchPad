import { metrics, writeMetrics } from './repo.js';
import type { Store } from '../storage/database.js';
import type { Row } from '../storage/database.js';
import { fail } from '../core/security.js';
import {
  DEFAULT_CONFLICT_RATIO_TARGET_PCT,
  DEFAULT_HIGH_RISK_SLA_HOURS,
  DEFAULT_MAIN_CI_RED_SLA_HOURS,
  DEFAULT_MERGE_P90_TARGET_HOURS,
  type BackfillJobRow,
  type DeliveryMetricsSettingsPatch,
  type MainCiStatus,
  type PrOutcomeAttributionRow,
  type RepositoryDeliveryHealthRow,
  type RepositoryNightlyHealthRow,
} from './types.js';

export function safeJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw !== 'string' || !raw.trim() || raw === '[]') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function safeJsonRecord<T = unknown>(raw: unknown): Record<string, T> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

export async function resolveRepositoryDefaultBranch(store: Store, repositoryId: string, fallback = 'main'): Promise<string> {
  {
    const row = await metrics.get(store, 'SELECT default_branch FROM repository_delivery_health WHERE repository_id=?', repositoryId);
    const branch = typeof row?.default_branch === 'string' ? row.default_branch.trim() : '';
    if (branch) return branch;
  }
  {
    const policy = await metrics.get(store, 'SELECT base_branch FROM policies WHERE repository_id=?', repositoryId);
    const branch = typeof policy?.base_branch === 'string' ? policy.base_branch.trim() : '';
    if (branch) return branch;
  }
  {
    const guard = await metrics.get(store, 'SELECT default_branch FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId);
    const branch = typeof guard?.default_branch === 'string' ? guard.default_branch.trim() : '';
    if (branch) return branch;
  }
  return fallback;
}

export function mapDeliveryHealthRow(row: Row | undefined, repositoryId: string, fallbackDefaultBranch = 'main'): RepositoryDeliveryHealthRow {
  const rawStatus = String(row?.main_ci_status || 'unknown');
  const mainCiStatus: MainCiStatus = rawStatus === 'healthy' || rawStatus === 'broken' || rawStatus === 'recovering' ? rawStatus : 'unknown';
  return {
    repository_id: repositoryId,
    default_branch: typeof row?.default_branch === 'string' && row.default_branch.trim() ? row.default_branch.trim() : fallbackDefaultBranch,
    main_ci_status: mainCiStatus,
    main_ci_broken_since: typeof row?.main_ci_broken_since === 'string' ? row.main_ci_broken_since : null,
    main_ci_broken_sha: typeof row?.main_ci_broken_sha === 'string' ? row.main_ci_broken_sha : null,
    main_ci_failing_workflows: safeJsonArray(row?.main_ci_failing_workflows),
    main_ci_workflow_states: safeJsonRecord(row?.main_ci_workflow_states),
    main_ci_last_green_at: typeof row?.main_ci_last_green_at === 'string' ? row.main_ci_last_green_at : null,
    main_ci_last_green_sha: typeof row?.main_ci_last_green_sha === 'string' ? row.main_ci_last_green_sha : null,
    release_cadence_days: typeof row?.release_cadence_days === 'number' && Number.isFinite(row.release_cadence_days) ? row.release_cadence_days : null,
    next_planned_release_at: typeof row?.next_planned_release_at === 'string' ? row.next_planned_release_at : null,
    last_release_tag: typeof row?.last_release_tag === 'string' ? row.last_release_tag : null,
    last_release_at: typeof row?.last_release_at === 'string' ? row.last_release_at : null,
    release_overdue_days: typeof row?.release_overdue_days === 'number' && Number.isFinite(row.release_overdue_days) ? row.release_overdue_days : null,
    merge_p90_target_hours: typeof row?.merge_p90_target_hours === 'number' && row.merge_p90_target_hours > 0 ? row.merge_p90_target_hours : DEFAULT_MERGE_P90_TARGET_HOURS,
    conflict_ratio_target_pct: typeof row?.conflict_ratio_target_pct === 'number' && row.conflict_ratio_target_pct > 0 ? row.conflict_ratio_target_pct : DEFAULT_CONFLICT_RATIO_TARGET_PCT,
    high_risk_sla_hours: typeof row?.high_risk_sla_hours === 'number' && row.high_risk_sla_hours > 0 ? row.high_risk_sla_hours : DEFAULT_HIGH_RISK_SLA_HOURS,
    main_ci_red_sla_hours: typeof row?.main_ci_red_sla_hours === 'number' && row.main_ci_red_sla_hours > 0 ? row.main_ci_red_sla_hours : DEFAULT_MAIN_CI_RED_SLA_HOURS,
    high_risk_patterns: safeJsonArray(row?.high_risk_patterns),
    updated_at: typeof row?.updated_at === 'string' ? row.updated_at : new Date(0).toISOString(),
  };
}

export async function readDeliveryHealthRow(store: Store, repositoryId: string): Promise<RepositoryDeliveryHealthRow> {
  const fallback = await resolveRepositoryDefaultBranch(store, repositoryId);
  const row = await metrics.get(store, 'SELECT * FROM repository_delivery_health WHERE repository_id=?', repositoryId);
  return mapDeliveryHealthRow(row, repositoryId, fallback);
}

export async function ensureDeliveryHealthRow(store: Store, repositoryId: string, defaultBranch?: string, nowIso = new Date().toISOString()): Promise<RepositoryDeliveryHealthRow> {
  const trimmedDefault = defaultBranch && defaultBranch.trim() ? defaultBranch.trim() : '';
  const existing = await metrics.get(store, 'SELECT * FROM repository_delivery_health WHERE repository_id=?', repositoryId);
  if (existing) {
    if (trimmedDefault && existing.default_branch !== trimmedDefault) {
      await metrics.run(store,
        'UPDATE repository_delivery_health SET default_branch=?, updated_at=? WHERE repository_id=?',
        trimmedDefault,
        nowIso,
        repositoryId,
      );
      return mapDeliveryHealthRow({ ...existing, default_branch: trimmedDefault, updated_at: nowIso }, repositoryId, trimmedDefault);
    }
    return mapDeliveryHealthRow(existing, repositoryId, trimmedDefault || String(existing.default_branch || 'main'));
  }
  const resolved = trimmedDefault || await resolveRepositoryDefaultBranch(store, repositoryId);
  await metrics.run(store,
    `INSERT OR IGNORE INTO repository_delivery_health(repository_id, default_branch, updated_at)
     VALUES(?, ?, ?)`,
    repositoryId,
    resolved,
    nowIso,
  );
  const created = await metrics.get(store, 'SELECT * FROM repository_delivery_health WHERE repository_id=?', repositoryId);
  return mapDeliveryHealthRow(created, repositoryId, resolved);
}

export function mapNightlyHealthRow(row: Row): RepositoryNightlyHealthRow {
  return {
    repository_id: String(row.repository_id),
    workflow_path: String(row.workflow_path),
    workflow_name: String(row.workflow_name || row.workflow_path),
    is_primary: Number(row.is_primary) === 1,
    enabled: Number(row.enabled) !== 0,
    runs_7d_total: Number(row.runs_7d_total || 0),
    runs_7d_passed: Number(row.runs_7d_passed || 0),
    distinct_days_7d: Number(row.distinct_days_7d || 0),
    consecutive_failures: Number(row.consecutive_failures || 0),
    last_run_id: row.last_run_id == null ? null : Number(row.last_run_id),
    last_run_conclusion: typeof row.last_run_conclusion === 'string' ? row.last_run_conclusion : null,
    last_run_at: typeof row.last_run_at === 'string' ? row.last_run_at : null,
    last_success_at: typeof row.last_success_at === 'string' ? row.last_success_at : null,
    last_success_sha: typeof row.last_success_sha === 'string' ? row.last_success_sha : null,
    updated_at: String(row.updated_at || ''),
  };
}

export function mapAttributionRow(row: Row): PrOutcomeAttributionRow {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    target_pr_number: Number(row.target_pr_number),
    outcome_kind: String(row.outcome_kind) as PrOutcomeAttributionRow['outcome_kind'],
    evidence_type: String(row.evidence_type) as PrOutcomeAttributionRow['evidence_type'],
    evidence_ref: String(row.evidence_ref),
    confidence: String(row.confidence) as PrOutcomeAttributionRow['confidence'],
    reason: String(row.reason || ''),
    detected_at: String(row.detected_at),
    reviewed_by: typeof row.reviewed_by === 'string' ? row.reviewed_by : null,
    reviewed_at: typeof row.reviewed_at === 'string' ? row.reviewed_at : null,
  };
}

export function mapBackfillJobRow(row: Row): BackfillJobRow {
  return {
    repository_id: String(row.repository_id),
    status: String(row.status) as BackfillJobRow['status'],
    lookback_days: Number(row.lookback_days || 180),
    cursor: typeof row.cursor === 'string' ? row.cursor : null,
    scanned_prs: Number(row.scanned_prs || 0),
    attributed_outcomes: Number(row.attributed_outcomes || 0),
    last_error: typeof row.last_error === 'string' ? row.last_error : null,
    next_run_at: Number(row.next_run_at || 0),
    started_at: typeof row.started_at === 'string' ? row.started_at : null,
    finished_at: typeof row.finished_at === 'string' ? row.finished_at : null,
    updated_at: String(row.updated_at || ''),
  };
}

export function validateDeliverySettingsPatch(input: Record<string, unknown>): DeliveryMetricsSettingsPatch {
  const out: DeliveryMetricsSettingsPatch = {};
  if (input.default_branch !== undefined) {
    if (typeof input.default_branch !== 'string' || !input.default_branch.trim() || input.default_branch.length > 200 || /[\0\r\n]/.test(input.default_branch)) {
      return fail(400, 'pr_metrics_invalid_default_branch', 'default_branch');
    }
    out.default_branch = input.default_branch.trim();
  }
  if (input.release_cadence_days !== undefined) {
    if (input.release_cadence_days === null) {
      out.release_cadence_days = null;
    } else if (typeof input.release_cadence_days === 'number' && Number.isInteger(input.release_cadence_days) && input.release_cadence_days >= 1 && input.release_cadence_days <= 365) {
      out.release_cadence_days = input.release_cadence_days;
    } else {
      return fail(400, 'pr_metrics_invalid_release_cadence_days', 'release_cadence_days');
    }
  }
  if (input.next_planned_release_at !== undefined) {
    if (input.next_planned_release_at === null || input.next_planned_release_at === '') {
      out.next_planned_release_at = null;
    } else if (typeof input.next_planned_release_at === 'string' && Number.isFinite(Date.parse(input.next_planned_release_at))) {
      out.next_planned_release_at = new Date(Date.parse(input.next_planned_release_at)).toISOString();
    } else {
      return fail(400, 'pr_metrics_invalid_next_planned_release_at', 'next_planned_release_at');
    }
  }
  if (input.merge_p90_target_hours !== undefined) {
    if (typeof input.merge_p90_target_hours !== 'number' || !Number.isInteger(input.merge_p90_target_hours) || input.merge_p90_target_hours < 1 || input.merge_p90_target_hours > 720) {
      return fail(400, 'pr_metrics_invalid_merge_p90_target_hours', 'merge_p90_target_hours');
    }
    out.merge_p90_target_hours = input.merge_p90_target_hours;
  }
  if (input.conflict_ratio_target_pct !== undefined) {
    if (typeof input.conflict_ratio_target_pct !== 'number' || !Number.isInteger(input.conflict_ratio_target_pct) || input.conflict_ratio_target_pct < 1 || input.conflict_ratio_target_pct > 100) {
      return fail(400, 'pr_metrics_invalid_conflict_ratio_target_pct', 'conflict_ratio_target_pct');
    }
    out.conflict_ratio_target_pct = input.conflict_ratio_target_pct;
  }
  if (input.high_risk_sla_hours !== undefined) {
    if (typeof input.high_risk_sla_hours !== 'number' || !Number.isInteger(input.high_risk_sla_hours) || input.high_risk_sla_hours < 1 || input.high_risk_sla_hours > 720) {
      return fail(400, 'pr_metrics_invalid_high_risk_sla_hours', 'high_risk_sla_hours');
    }
    out.high_risk_sla_hours = input.high_risk_sla_hours;
  }
  if (input.main_ci_red_sla_hours !== undefined) {
    if (typeof input.main_ci_red_sla_hours !== 'number' || !Number.isFinite(input.main_ci_red_sla_hours) || input.main_ci_red_sla_hours < 0.25 || input.main_ci_red_sla_hours > 168) {
      return fail(400, 'pr_metrics_invalid_main_ci_red_sla_hours', 'main_ci_red_sla_hours');
    }
    out.main_ci_red_sla_hours = Number(input.main_ci_red_sla_hours.toFixed(2));
  }
  if (input.high_risk_patterns !== undefined) {
    if (!Array.isArray(input.high_risk_patterns) || input.high_risk_patterns.length > 40) {
      return fail(400, 'pr_metrics_invalid_high_risk_patterns', 'high_risk_patterns');
    }
    const clean: string[] = [];
    for (const raw of input.high_risk_patterns) {
      if (typeof raw !== 'string') return fail(400, 'pr_metrics_invalid_high_risk_patterns', 'high_risk_patterns');
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.length > 200 || /[\0\r\n]/.test(trimmed)) return fail(400, 'pr_metrics_invalid_high_risk_patterns', 'high_risk_patterns');
      // Validate safe regex compilation (avoid catastrophic nesting patterns)
      try { new RegExp(trimmed, 'i'); } catch { return fail(400, 'pr_metrics_invalid_high_risk_patterns', 'high_risk_patterns'); }
      if (!clean.includes(trimmed)) clean.push(trimmed);
    }
    out.high_risk_patterns = clean;
  }
  if (input.nightly_workflows !== undefined) {
    if (!Array.isArray(input.nightly_workflows) || input.nightly_workflows.length > 30) {
      return fail(400, 'pr_metrics_invalid_nightly_workflows', 'nightly_workflows');
    }
    const items: NonNullable<DeliveryMetricsSettingsPatch['nightly_workflows']> = [];
    const seen = new Set<string>();
    for (const entry of input.nightly_workflows) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return fail(400, 'pr_metrics_invalid_nightly_workflows', 'nightly_workflows');
      }
      const obj = entry as Record<string, unknown>;
      const rawPath = typeof obj.workflow_path === 'string' ? obj.workflow_path.trim() : '';
      if (!rawPath || rawPath.length > 240 || /[\0\r\n]/.test(rawPath) || rawPath.includes('..')) {
        return fail(400, 'pr_metrics_invalid_nightly_workflows', 'nightly_workflows');
      }
      if (seen.has(rawPath)) continue;
      seen.add(rawPath);
      const rawName = typeof obj.workflow_name === 'string' && obj.workflow_name.trim() ? obj.workflow_name.trim().slice(0, 160) : undefined;
      items.push({
        workflow_path: rawPath,
        ...(rawName ? { workflow_name: rawName } : {}),
        ...(typeof obj.is_primary === 'boolean' ? { is_primary: obj.is_primary } : {}),
        ...(typeof obj.enabled === 'boolean' ? { enabled: obj.enabled } : {}),
      });
    }
    out.nightly_workflows = items;
  }
  return out;
}

export async function updateDeliveryMetricsSettings(
  store: Store,
  repositoryId: string,
  patch: DeliveryMetricsSettingsPatch,
  nowIso = new Date().toISOString(),
): Promise<{ health: RepositoryDeliveryHealthRow; nightly_workflows: RepositoryNightlyHealthRow[] }> {
  return writeMetrics(store, repositoryId, async () => {
    const current = await ensureDeliveryHealthRow(store, repositoryId, patch.default_branch, nowIso);
    const nextDefaultBranch = patch.default_branch ?? current.default_branch;
    const nextCadence = patch.release_cadence_days !== undefined ? patch.release_cadence_days : current.release_cadence_days;
    const nextPlanned = patch.next_planned_release_at !== undefined ? patch.next_planned_release_at : current.next_planned_release_at;
    const nextP90 = patch.merge_p90_target_hours ?? current.merge_p90_target_hours;
    const nextConflict = patch.conflict_ratio_target_pct ?? current.conflict_ratio_target_pct;
    const nextHighRisk = patch.high_risk_sla_hours ?? current.high_risk_sla_hours;
    const nextMainRed = patch.main_ci_red_sla_hours ?? current.main_ci_red_sla_hours;
    const nextPatterns = patch.high_risk_patterns !== undefined ? patch.high_risk_patterns : current.high_risk_patterns;

    await metrics.run(store,
      `UPDATE repository_delivery_health
       SET default_branch=?, release_cadence_days=?, next_planned_release_at=?,
           merge_p90_target_hours=?, conflict_ratio_target_pct=?,
           high_risk_sla_hours=?, main_ci_red_sla_hours=?,
           high_risk_patterns=?, updated_at=?
       WHERE repository_id=?`,
      nextDefaultBranch,
      nextCadence,
      nextPlanned,
      nextP90,
      nextConflict,
      nextHighRisk,
      nextMainRed,
      JSON.stringify(nextPatterns),
      nowIso,
      repositoryId,
    );

    if (patch.default_branch && patch.default_branch !== current.default_branch) {
      await metrics.run(store,
        `UPDATE pr_lifecycle_metrics
         SET target_is_default_branch = CASE WHEN base_ref = ? THEN 1 ELSE 0 END,
             updated_at = ?
         WHERE repository_id = ?`,
        nextDefaultBranch,
        nowIso,
        repositoryId,
      );
    }

    if (patch.nightly_workflows !== undefined) {
      const hasPrimary = patch.nightly_workflows.some(w => w.is_primary === true && w.enabled !== false);
      if (hasPrimary) {
        await metrics.run(store, 'UPDATE repository_nightly_health SET is_primary=0 WHERE repository_id=?', repositoryId);
      }
      for (const wf of patch.nightly_workflows) {
        const existing = await metrics.get(store,
          'SELECT workflow_name, is_primary, enabled FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
          repositoryId,
          wf.workflow_path,
        );
        if (existing) {
          await metrics.run(store,
            `UPDATE repository_nightly_health
             SET workflow_name=?, is_primary=?, enabled=?, updated_at=?
             WHERE repository_id=? AND workflow_path=?`,
            wf.workflow_name ?? String(existing.workflow_name),
            wf.is_primary !== undefined ? (wf.is_primary ? 1 : 0) : Number(existing.is_primary || 0),
            wf.enabled !== undefined ? (wf.enabled ? 1 : 0) : Number(existing.enabled ?? 1),
            nowIso,
            repositoryId,
            wf.workflow_path,
          );
        } else {
          await metrics.run(store,
            `INSERT INTO repository_nightly_health(
               repository_id, workflow_path, workflow_name, is_primary, enabled, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?)`,
            repositoryId,
            wf.workflow_path,
            wf.workflow_name ?? wf.workflow_path.split('/').pop() ?? wf.workflow_path,
            wf.is_primary ? 1 : 0,
            wf.enabled === false ? 0 : 1,
            nowIso,
          );
        }
      }
    }

    const health = await readDeliveryHealthRow(store, repositoryId);
    const nightlyRows = (await metrics.all(store, 'SELECT * FROM repository_nightly_health WHERE repository_id=? ORDER BY is_primary DESC, workflow_name ASC', repositoryId)).map(mapNightlyHealthRow);
    return { health, nightly_workflows: nightlyRows };
  });
}
