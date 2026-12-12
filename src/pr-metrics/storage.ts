import type { Store } from '../storage/database.js';
import type { ReadStore, Row } from '../storage/sql-telemetry.js';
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

export function prMetricsStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS pr_lifecycle_metrics (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL,
      pr_node_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK(state IN ('open','closed','merged')),
      is_draft INTEGER NOT NULL DEFAULT 0,
      is_bot_pr INTEGER NOT NULL DEFAULT 0,
      author_github_id TEXT,
      author_login TEXT,
      base_ref TEXT NOT NULL DEFAULT '',
      target_is_default_branch INTEGER NOT NULL DEFAULT 1,
      head_ref TEXT NOT NULL DEFAULT '',
      head_sha TEXT,
      merge_commit_sha TEXT,
      mergeable_state TEXT NOT NULL DEFAULT 'unknown',
      created_at TEXT NOT NULL,
      ready_for_review_at TEXT,
      first_push_at TEXT,
      first_ai_review_at TEXT,
      first_human_review_at TEXT,
      first_approved_at TEXT,
      merged_at TEXT,
      closed_at TEXT,
      deployed_at TEXT,
      push_count INTEGER NOT NULL DEFAULT 0,
      review_rounds INTEGER NOT NULL DEFAULT 0,
      ai_review_rounds INTEGER NOT NULL DEFAULT 0,
      human_approver_ids TEXT NOT NULL DEFAULT '[]',
      bot_approver_ids TEXT NOT NULL DEFAULT '[]',
      formal_non_author_approved INTEGER NOT NULL DEFAULT 0,
      human_approvals_count INTEGER NOT NULL DEFAULT 0,
      human_participants_tier TEXT CHECK(human_participants_tier IN ('zero','one','two_plus')),
      is_high_risk INTEGER NOT NULL DEFAULT 0,
      high_risk_source TEXT,
      high_risk_reasons TEXT NOT NULL DEFAULT '[]',
      latest_ai_review_verdict TEXT,
      latest_security_verdict TEXT,
      approval_policy_mode TEXT,
      policy_required_humans INTEGER,
      policy_risk_types TEXT NOT NULL DEFAULT '[]',
      is_revert INTEGER NOT NULL DEFAULT 0,
      reverts_pr_number INTEGER,
      reverted_by_pr_number INTEGER,
      reverted_at TEXT,
      fix_forward_of_pr_number INTEGER,
      fixed_forward_by_count INTEGER NOT NULL DEFAULT 0,
      linked_incident_count INTEGER NOT NULL DEFAULT 0,
      changed_files INTEGER,
      additions INTEGER,
      deletions INTEGER,
      source TEXT NOT NULL DEFAULT 'webhook' CHECK(source IN ('webhook','backfill')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repository_id, pr_number)
    );
    CREATE INDEX IF NOT EXISTS pr_metrics_repo_merged
      ON pr_lifecycle_metrics(repository_id, target_is_default_branch, merged_at)
      WHERE state = 'merged';
    CREATE INDEX IF NOT EXISTS pr_metrics_repo_open
      ON pr_lifecycle_metrics(repository_id, is_draft, is_high_risk, ready_for_review_at)
      WHERE state = 'open';
    CREATE INDEX IF NOT EXISTS pr_metrics_repo_merge_sha
      ON pr_lifecycle_metrics(repository_id, merge_commit_sha)
      WHERE merge_commit_sha IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pr_metrics_repo_reverted
      ON pr_lifecycle_metrics(repository_id, reverted_at)
      WHERE reverted_by_pr_number IS NOT NULL;

    CREATE TABLE IF NOT EXISTS pr_lifecycle_events (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'opened','ready_for_review','converted_to_draft','synchronize',
        'ai_review_completed','bot_approved',
        'human_review_commented','human_changes_requested','human_approved','review_dismissed',
        'sticky_approval_preserved','merged','closed','reopened','deployed'
      )),
      actor_github_id TEXT,
      actor_is_bot INTEGER NOT NULL DEFAULT 0,
      head_sha TEXT,
      external_ref TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT NOT NULL,
      UNIQUE(repository_id, pr_number, event_type, external_ref)
    );
    CREATE INDEX IF NOT EXISTS pr_events_repo_pr_time
      ON pr_lifecycle_events(repository_id, pr_number, occurred_at);

    CREATE TABLE IF NOT EXISTS pr_outcome_attributions (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      target_pr_number INTEGER NOT NULL,
      outcome_kind TEXT NOT NULL CHECK(outcome_kind IN ('revert','fix_forward','incident_issue','nightly_regression','release_block')),
      evidence_type TEXT NOT NULL CHECK(evidence_type IN ('pr','issue','commit','workflow_run','release','manual')),
      evidence_ref TEXT NOT NULL,
      confidence TEXT NOT NULL CHECK(confidence IN ('deterministic','inferred','manual_confirmed','manual_dismissed')),
      reason TEXT NOT NULL DEFAULT '',
      detected_at TEXT NOT NULL,
      reviewed_by TEXT,
      reviewed_at TEXT,
      UNIQUE(repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref)
    );
    CREATE INDEX IF NOT EXISTS pr_outcomes_repo_target
      ON pr_outcome_attributions(repository_id, target_pr_number, confidence);
    CREATE INDEX IF NOT EXISTS pr_outcomes_repo_detected
      ON pr_outcome_attributions(repository_id, outcome_kind, detected_at);

    CREATE TABLE IF NOT EXISTS repository_delivery_health (
      repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
      default_branch TEXT NOT NULL DEFAULT 'main',
      main_ci_status TEXT NOT NULL DEFAULT 'unknown' CHECK(main_ci_status IN ('healthy','broken','recovering','unknown')),
      main_ci_broken_since TEXT,
      main_ci_broken_sha TEXT,
      main_ci_failing_workflows TEXT NOT NULL DEFAULT '[]',
      main_ci_workflow_states TEXT NOT NULL DEFAULT '{}',
      main_ci_last_green_at TEXT,
      main_ci_last_green_sha TEXT,
      release_cadence_days INTEGER,
      next_planned_release_at TEXT,
      last_release_tag TEXT,
      last_release_at TEXT,
      release_overdue_days REAL,
      merge_p90_target_hours INTEGER NOT NULL DEFAULT ${DEFAULT_MERGE_P90_TARGET_HOURS},
      conflict_ratio_target_pct INTEGER NOT NULL DEFAULT ${DEFAULT_CONFLICT_RATIO_TARGET_PCT},
      high_risk_sla_hours INTEGER NOT NULL DEFAULT ${DEFAULT_HIGH_RISK_SLA_HOURS},
      main_ci_red_sla_hours REAL NOT NULL DEFAULT ${DEFAULT_MAIN_CI_RED_SLA_HOURS},
      high_risk_patterns TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repository_nightly_health (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      workflow_path TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      runs_7d_total INTEGER NOT NULL DEFAULT 0,
      runs_7d_passed INTEGER NOT NULL DEFAULT 0,
      distinct_days_7d INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_run_id INTEGER,
      last_run_conclusion TEXT,
      last_run_at TEXT,
      last_success_at TEXT,
      last_success_sha TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repository_id, workflow_path)
    );

    CREATE TABLE IF NOT EXISTS repository_nightly_runs (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      workflow_path TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      event TEXT NOT NULL DEFAULT 'schedule',
      head_branch TEXT NOT NULL DEFAULT '',
      head_sha TEXT,
      conclusion TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL,
      PRIMARY KEY (repository_id, workflow_path, run_id)
    );
    CREATE INDEX IF NOT EXISTS repo_nightly_runs_lookup
      ON repository_nightly_runs(repository_id, workflow_path, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS pr_metrics_backfill_jobs (
      repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('pending','running','completed','paused','failed')),
      lookback_days INTEGER NOT NULL DEFAULT 180,
      cursor TEXT,
      scanned_prs INTEGER NOT NULL DEFAULT 0,
      attributed_outcomes INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_run_at INTEGER NOT NULL DEFAULT 0,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

export function safeJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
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

export function resolveRepositoryDefaultBranch(store: ReadStore, repositoryId: string, fallback = 'main'): string {
  if (store.hasTable('repository_delivery_health')) {
    const row = store.get('SELECT default_branch FROM repository_delivery_health WHERE repository_id=?', repositoryId);
    const branch = typeof row?.default_branch === 'string' ? row.default_branch.trim() : '';
    if (branch) return branch;
  }
  if (store.hasTable('policies')) {
    const policy = store.get('SELECT base_branch FROM policies WHERE repository_id=?', repositoryId);
    const branch = typeof policy?.base_branch === 'string' ? policy.base_branch.trim() : '';
    if (branch) return branch;
  }
  if (store.hasTable('actions_schedule_guard_state')) {
    const guard = store.get('SELECT default_branch FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId);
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

export function readDeliveryHealthRow(store: ReadStore, repositoryId: string): RepositoryDeliveryHealthRow {
  const fallback = resolveRepositoryDefaultBranch(store, repositoryId);
  if (!store.hasTable('repository_delivery_health')) return mapDeliveryHealthRow(undefined, repositoryId, fallback);
  const row = store.get('SELECT * FROM repository_delivery_health WHERE repository_id=?', repositoryId);
  return mapDeliveryHealthRow(row, repositoryId, fallback);
}

export function ensureDeliveryHealthRow(store: Store, repositoryId: string, defaultBranch?: string, nowIso = new Date().toISOString()): RepositoryDeliveryHealthRow {
  const resolved = (defaultBranch && defaultBranch.trim()) || resolveRepositoryDefaultBranch(store, repositoryId);
  const existing = store.get('SELECT * FROM repository_delivery_health WHERE repository_id=?', repositoryId);
  if (!existing) {
    store.run(
      `INSERT OR IGNORE INTO repository_delivery_health(repository_id, default_branch, updated_at)
       VALUES(?, ?, ?)`,
      repositoryId,
      resolved,
      nowIso,
    );
  } else if (defaultBranch && defaultBranch.trim() && existing.default_branch !== defaultBranch.trim()) {
    store.run(
      'UPDATE repository_delivery_health SET default_branch=?, updated_at=? WHERE repository_id=?',
      defaultBranch.trim(),
      nowIso,
      repositoryId,
    );
  }
  return readDeliveryHealthRow(store, repositoryId);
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

export function updateDeliveryMetricsSettings(
  store: Store,
  repositoryId: string,
  patch: DeliveryMetricsSettingsPatch,
  nowIso = new Date().toISOString(),
): { health: RepositoryDeliveryHealthRow; nightly_workflows: RepositoryNightlyHealthRow[] } {
  return store.transaction(() => {
    const current = ensureDeliveryHealthRow(store, repositoryId, patch.default_branch, nowIso);
    const nextDefaultBranch = patch.default_branch ?? current.default_branch;
    const nextCadence = patch.release_cadence_days !== undefined ? patch.release_cadence_days : current.release_cadence_days;
    const nextPlanned = patch.next_planned_release_at !== undefined ? patch.next_planned_release_at : current.next_planned_release_at;
    const nextP90 = patch.merge_p90_target_hours ?? current.merge_p90_target_hours;
    const nextConflict = patch.conflict_ratio_target_pct ?? current.conflict_ratio_target_pct;
    const nextHighRisk = patch.high_risk_sla_hours ?? current.high_risk_sla_hours;
    const nextMainRed = patch.main_ci_red_sla_hours ?? current.main_ci_red_sla_hours;
    const nextPatterns = patch.high_risk_patterns !== undefined ? patch.high_risk_patterns : current.high_risk_patterns;

    store.run(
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
      store.run(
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
        store.run('UPDATE repository_nightly_health SET is_primary=0 WHERE repository_id=?', repositoryId);
      }
      for (const wf of patch.nightly_workflows) {
        const existing = store.get(
          'SELECT workflow_name, is_primary, enabled FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
          repositoryId,
          wf.workflow_path,
        );
        if (existing) {
          store.run(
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
          store.run(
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

    const health = readDeliveryHealthRow(store, repositoryId);
    const nightlyRows = store
      .all('SELECT * FROM repository_nightly_health WHERE repository_id=? ORDER BY is_primary DESC, workflow_name ASC', repositoryId)
      .map(mapNightlyHealthRow);
    return { health, nightly_workflows: nightlyRows };
  });
}
