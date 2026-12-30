import { metrics } from './repo.js';
import { parse as parseYaml } from 'yaml';
import type { Store } from '../storage/database.js';
import {
  DEFAULT_NIGHTLY_CONSECUTIVE_FAILURES_THRESHOLD,
  DEFAULT_NIGHTLY_MIN_DAYS_7D,
  DEFAULT_NIGHTLY_STALE_GAP_HOURS,
  type MainCiStatus,
  type RepositoryDeliveryHealthRow,
  type RepositoryNightlyHealthRow,
} from './types.js';
import { ensureDeliveryHealthRow, mapNightlyHealthRow, readDeliveryHealthRow } from './storage.js';

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const IGNORED_CONCLUSIONS = new Set(['cancelled', 'skipped', 'neutral', 'stale', '']);
const SCORED_NIGHTLY_CONCLUSIONS = new Set(['success', 'failure', 'timed_out', 'startup_failure', 'action_required']);

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function shanghaiDateKey(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  return SHANGHAI_DATE_FMT.format(new Date(ms));
}

export interface DiscoveredScheduledWorkflow {
  workflow_path: string;
  workflow_name: string;
  crons: string[];
}

/**
 * Parses a GitHub Actions workflow YAML file and returns scheduled workflow metadata
 * if `on.schedule` contains at least one cron expression.
 */
export function parseScheduledWorkflowFromYaml(workflowPath: string, yamlContent: string): DiscoveredScheduledWorkflow | null {
  let doc: unknown;
  try {
    doc = parseYaml(yamlContent);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const record = doc as Record<string, unknown>;
  const onField = record.on ?? record.true;
  if (!onField || typeof onField !== 'object' || Array.isArray(onField)) return null;
  const schedule = (onField as Record<string, unknown>).schedule;
  if (!Array.isArray(schedule)) return null;

  const crons: string[] = [];
  for (const item of schedule) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const cron = (item as Record<string, unknown>).cron;
      if (typeof cron === 'string' && cron.trim()) crons.push(cron.trim());
    }
  }
  if (!crons.length) return null;

  const rawName = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : workflowPath.split('/').pop() || workflowPath;
  return {
    workflow_path: normalizeWorkflowPath(workflowPath),
    workflow_name: rawName.slice(0, 160),
    crons,
  };
}

export function normalizeWorkflowPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '');
  return trimmed || 'unknown-workflow';
}

export async function registerDiscoveredNightlyWorkflows(
  store: Store,
  repositoryId: string,
  workflows: DiscoveredScheduledWorkflow[],
  nowIso = new Date().toISOString(),
): Promise<void> {
  if (!workflows.length) return;
  for (const wf of workflows) {
    const existing = await metrics.get(store,
      'SELECT workflow_path FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
      repositoryId,
      wf.workflow_path,
    );
    if (existing) {
      await metrics.run(store,
        'UPDATE repository_nightly_health SET workflow_name=?, updated_at=? WHERE repository_id=? AND workflow_path=?',
        wf.workflow_name,
        nowIso,
        repositoryId,
        wf.workflow_path,
      );
    } else {
      await metrics.run(store,
        `INSERT INTO repository_nightly_health(
           repository_id, workflow_path, workflow_name, is_primary, enabled, updated_at
         ) VALUES(?, ?, ?, 0, 1, ?)`,
        repositoryId,
        wf.workflow_path,
        wf.workflow_name,
        nowIso,
      );
    }
  }
  await ensurePrimaryNightlyWorkflow(store, repositoryId, nowIso);
}

export async function ensurePrimaryNightlyWorkflow(store: Store, repositoryId: string, nowIso = new Date().toISOString()): Promise<void> {
  const rows = (await metrics.all(store, 'SELECT * FROM repository_nightly_health WHERE repository_id=? AND enabled=1', repositoryId)).map(mapNightlyHealthRow);
  if (!rows.length) return;
  if (rows.some(r => r.is_primary)) return;

  // Prefer workflows explicitly named/pathed "nightly", else highest 7d run count, else lexicographical path.
  const sorted = [...rows].sort((a, b) => {
    const aNightly = /nightly/i.test(a.workflow_path) || /nightly/i.test(a.workflow_name) ? 1 : 0;
    const bNightly = /nightly/i.test(b.workflow_path) || /nightly/i.test(b.workflow_name) ? 1 : 0;
    if (aNightly !== bNightly) return bNightly - aNightly;
    if (a.runs_7d_total !== b.runs_7d_total) return b.runs_7d_total - a.runs_7d_total;
    return a.workflow_path.localeCompare(b.workflow_path);
  });
  const chosen = sorted[0];
  if (chosen) {
    await metrics.run(store,
      'UPDATE repository_nightly_health SET is_primary=1, updated_at=? WHERE repository_id=? AND workflow_path=?',
      nowIso,
      repositoryId,
      chosen.workflow_path,
    );
  }
}

export interface NightlyRunInput {
  workflowPath: string;
  workflowName: string;
  runId: number;
  event: string;
  headBranch: string;
  headSha: string | null;
  conclusion: string;
  occurredAt: string;
}

/**
 * Records a completed workflow run into Nightly tracking if:
 * - event === 'schedule' (auto-discovers new scheduled workflows), OR
 * - the workflow is already registered and enabled in `repository_nightly_health` and ran on the default branch.
 */
export async function recordNightlyWorkflowRun(
  store: Store,
  repositoryId: string,
  run: NightlyRunInput,
  nowMs = Date.now(),
  options: { health?: RepositoryDeliveryHealthRow } = {},
): Promise<boolean> {
  const wfPath = normalizeWorkflowPath(run.workflowPath);
  const conclusion = String(run.conclusion || '').toLowerCase();
  if (!conclusion || !Number.isSafeInteger(run.runId) || run.runId < 1) return false;

  const isSchedule = run.event === 'schedule';
  const isWorkflowDispatch = run.event === 'workflow_dispatch';
  if (!isSchedule && !isWorkflowDispatch) return false;

  const health = options.health ?? await ensureDeliveryHealthRow(store, repositoryId, undefined, new Date(nowMs).toISOString());
  if (!isSchedule && run.headBranch !== health.default_branch) return false;

  const existing = await metrics.get(store,
    'SELECT enabled, workflow_name FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
    repositoryId,
    wfPath,
  );

  const isTrackedDefaultBranchDispatch = !!existing && Number(existing.enabled) !== 0
    && run.headBranch === health.default_branch
    && (isWorkflowDispatch || isSchedule);

  if (!isSchedule && !isTrackedDefaultBranchDispatch) return false;

  const nowIso = new Date(nowMs).toISOString();
  const wfName = (run.workflowName || (existing ? String(existing.workflow_name) : '') || wfPath.split('/').pop() || wfPath).slice(0, 160);

  if (!existing) {
    await metrics.run(store,
      `INSERT OR IGNORE INTO repository_nightly_health(
         repository_id, workflow_path, workflow_name, is_primary, enabled, updated_at
       ) VALUES(?, ?, ?, 0, 1, ?)`,
      repositoryId,
      wfPath,
      wfName,
      nowIso,
    );
  } else if (wfName && wfName !== existing.workflow_name) {
    await metrics.run(store,
      'UPDATE repository_nightly_health SET workflow_name=?, updated_at=? WHERE repository_id=? AND workflow_path=?',
      wfName,
      nowIso,
      repositoryId,
      wfPath,
    );
  }

  await metrics.run(store,
    `INSERT INTO repository_nightly_runs(
       repository_id, workflow_path, run_id, event, head_branch, head_sha, conclusion, occurred_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id, workflow_path, run_id) DO UPDATE SET
       conclusion=excluded.conclusion,
       head_sha=COALESCE(excluded.head_sha, repository_nightly_runs.head_sha),
       occurred_at=excluded.occurred_at`,
    repositoryId,
    wfPath,
    run.runId,
    run.event,
    run.headBranch || '',
    run.headSha,
    conclusion,
    run.occurredAt,
  );

  // Retain 30 days of rolling nightly runs for accurate recomputation
  const pruneCutoff = new Date(nowMs - 30 * 86_400_000).toISOString();
  await metrics.run(store,
    'DELETE FROM repository_nightly_runs WHERE repository_id=? AND workflow_path=? AND occurred_at < ?',
    repositoryId,
    wfPath,
    pruneCutoff,
  );

  await recomputeNightlyWorkflowHealth(store, repositoryId, wfPath, nowMs);
  await ensurePrimaryNightlyWorkflow(store, repositoryId, nowIso);
  return true;
}

export async function recomputeNightlyWorkflowHealth(
  store: Store,
  repositoryId: string,
  workflowPath: string,
  nowMs = Date.now(),
): Promise<RepositoryNightlyHealthRow | null> {
  const existing = await metrics.get(store,
    'SELECT * FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
    repositoryId,
    workflowPath,
  );
  if (!existing) return null;

  const runs = await metrics.all(store,
    `SELECT run_id, conclusion, occurred_at, head_sha
     FROM repository_nightly_runs
     WHERE repository_id=? AND workflow_path=?
     ORDER BY occurred_at DESC, run_id DESC`,
    repositoryId,
    workflowPath,
  );

  const windowStartMs = nowMs - 7 * 86_400_000;
  let runs7dTotal = 0;
  let runs7dPassed = 0;
  const distinctDays = new Set<string>();
  let consecutiveFailures = 0;
  let streakDone = false;
  let lastRunId: number | null = null;
  let lastRunConclusion: string | null = null;
  let lastRunAt: string | null = null;
  let lastSuccessAt: string | null = null;
  let lastSuccessSha: string | null = null;

  for (const row of runs) {
    const conclusion = String(row.conclusion || '').toLowerCase();
    const occurredAt = String(row.occurred_at || '');
    const occurredMs = Date.parse(occurredAt);
    const runId = Number(row.run_id);

    if (SCORED_NIGHTLY_CONCLUSIONS.has(conclusion) && lastRunAt === null && occurredAt) {
      lastRunId = runId;
      lastRunConclusion = conclusion || null;
      lastRunAt = occurredAt;
    }

    if (conclusion === 'success' && lastSuccessAt === null && occurredAt) {
      lastSuccessAt = occurredAt;
      lastSuccessSha = typeof row.head_sha === 'string' ? row.head_sha : null;
    }

    if (!streakDone && !IGNORED_CONCLUSIONS.has(conclusion)) {
      if (FAILING_CONCLUSIONS.has(conclusion)) {
        consecutiveFailures++;
      } else {
        streakDone = true;
      }
    }

    if (Number.isFinite(occurredMs) && occurredMs >= windowStartMs && occurredMs <= nowMs + 60_000) {
      if (SCORED_NIGHTLY_CONCLUSIONS.has(conclusion)) {
        runs7dTotal++;
        if (conclusion === 'success') runs7dPassed++;
        distinctDays.add(shanghaiDateKey(occurredAt));
      }
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  await metrics.run(store,
    `UPDATE repository_nightly_health
     SET runs_7d_total=?, runs_7d_passed=?, distinct_days_7d=?, consecutive_failures=?,
         last_run_id=?, last_run_conclusion=?, last_run_at=?, last_success_at=?, last_success_sha=?,
         updated_at=?
     WHERE repository_id=? AND workflow_path=?`,
    runs7dTotal,
    runs7dPassed,
    distinctDays.size,
    consecutiveFailures,
    lastRunId,
    lastRunConclusion,
    lastRunAt,
    lastSuccessAt,
    lastSuccessSha,
    nowIso,
    repositoryId,
    workflowPath,
  );

  const updated = await metrics.get(store,
    'SELECT * FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?',
    repositoryId,
    workflowPath,
  );
  return updated ? mapNightlyHealthRow(updated) : null;
}

/**
 * Computes fresh Nightly rolling metrics on read without updating the stored snapshot.
 * Uses `repository_nightly_runs` when available so aging beyond 7d updates immediately even without new webhooks!
 */
export async function evaluateNightlyHealthLive(
  store: Store,
  row: RepositoryNightlyHealthRow,
  nowMs: number,
): Promise<{
  runs_7d_total: number;
  runs_7d_passed: number;
  pass_rate_7d: number | null;
  distinct_days_7d: number;
  consecutive_failures: number;
  last_run_id: number | null;
  last_run_conclusion: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_success_sha: string | null;
  hours_since_last_run: number | null;
  consecutive_failures_breached: boolean;
  stale_gap_breached: boolean;
  under_run_7d_breached: boolean;
  breached: boolean;
}> {
  let runs7dTotal = row.runs_7d_total;
  let runs7dPassed = row.runs_7d_passed;
  let distinctDays7d = row.distinct_days_7d;
  let consecutiveFailures = row.consecutive_failures;
  let lastRunId = row.last_run_id;
  let lastRunConclusion = row.last_run_conclusion;
  let lastRunAt = row.last_run_at;
  let lastSuccessAt = row.last_success_at;
  let lastSuccessSha = row.last_success_sha;

  {
    const runs = await metrics.all(store,
      `SELECT run_id, conclusion, occurred_at, head_sha
       FROM repository_nightly_runs
       WHERE repository_id=? AND workflow_path=?
       ORDER BY occurred_at DESC, run_id DESC`,
      row.repository_id,
      row.workflow_path,
    );
    if (runs.length > 0) {
      const windowStartMs = nowMs - 7 * 86_400_000;
      runs7dTotal = 0;
      runs7dPassed = 0;
      const days = new Set<string>();
      consecutiveFailures = 0;
      let streakDone = false;
      lastRunId = null;
      lastRunConclusion = null;
      lastRunAt = null;
      lastSuccessAt = null;
      lastSuccessSha = null;

      for (const r of runs) {
        const conclusion = String(r.conclusion || '').toLowerCase();
        const occurredAt = String(r.occurred_at || '');
        const occurredMs = Date.parse(occurredAt);
        if (SCORED_NIGHTLY_CONCLUSIONS.has(conclusion) && lastRunAt === null && occurredAt) {
          lastRunId = Number(r.run_id);
          lastRunConclusion = conclusion || null;
          lastRunAt = occurredAt;
        }
        if (conclusion === 'success' && lastSuccessAt === null && occurredAt) {
          lastSuccessAt = occurredAt;
          lastSuccessSha = typeof r.head_sha === 'string' ? r.head_sha : null;
        }
        if (!streakDone && !IGNORED_CONCLUSIONS.has(conclusion)) {
          if (FAILING_CONCLUSIONS.has(conclusion)) consecutiveFailures++;
          else streakDone = true;
        }
        if (Number.isFinite(occurredMs) && occurredMs >= windowStartMs && occurredMs <= nowMs + 60_000) {
          if (SCORED_NIGHTLY_CONCLUSIONS.has(conclusion)) {
            runs7dTotal++;
            if (conclusion === 'success') runs7dPassed++;
            days.add(shanghaiDateKey(occurredAt));
          }
        }
      }
      distinctDays7d = days.size;
    }
  }

  const lastRunMs = lastRunAt ? Date.parse(lastRunAt) : NaN;
  const hoursSinceLastRun = Number.isFinite(lastRunMs)
    ? Math.max(0, Number(((nowMs - lastRunMs) / 3_600_000).toFixed(2)))
    : null;
  const passRate7d = runs7dTotal > 0 ? Number(((runs7dPassed / runs7dTotal) * 100).toFixed(1)) : null;

  const consecutiveFailuresBreached = consecutiveFailures >= DEFAULT_NIGHTLY_CONSECUTIVE_FAILURES_THRESHOLD;
  const staleGapBreached = hoursSinceLastRun === null || hoursSinceLastRun > DEFAULT_NIGHTLY_STALE_GAP_HOURS;
  const underRun7dBreached = distinctDays7d < DEFAULT_NIGHTLY_MIN_DAYS_7D;
  const breached = row.enabled && (consecutiveFailuresBreached || staleGapBreached || underRun7dBreached);

  return {
    runs_7d_total: runs7dTotal,
    runs_7d_passed: runs7dPassed,
    pass_rate_7d: passRate7d,
    distinct_days_7d: distinctDays7d,
    consecutive_failures: consecutiveFailures,
    last_run_id: lastRunId,
    last_run_conclusion: lastRunConclusion,
    last_run_at: lastRunAt,
    last_success_at: lastSuccessAt,
    last_success_sha: lastSuccessSha,
    hours_since_last_run: hoursSinceLastRun,
    consecutive_failures_breached: row.enabled && consecutiveFailuresBreached,
    stale_gap_breached: row.enabled && staleGapBreached,
    under_run_7d_breached: row.enabled && underRun7dBreached,
    breached,
  };
}

export interface MainBranchCiInput {
  workflowKey: string;
  workflowName: string;
  event: string;
  headBranch: string;
  headSha: string | null;
  conclusion: string;
  concludedAt: string;
  defaultBranch?: string;
}

/**
 * Updates default-branch continuous red-light duration state machine.
 * Schedule-triggered Nightly runs are excluded here (they live in `repository_nightly_health`).
 */
export async function recordMainBranchCiResult(
  store: Store,
  repositoryId: string,
  input: MainBranchCiInput,
  nowMs = Date.now(),
  options: { health?: RepositoryDeliveryHealthRow } = {},
): Promise<RepositoryDeliveryHealthRow | null> {
  const nowIso = new Date(nowMs).toISOString();
  const health = options.health ?? await ensureDeliveryHealthRow(store, repositoryId, input.defaultBranch, nowIso);
  if (!input.headBranch || input.headBranch !== health.default_branch) return null;
  if (input.event === 'schedule') return null;

  const conclusion = String(input.conclusion || '').toLowerCase();
  if (IGNORED_CONCLUSIONS.has(conclusion)) return null;

  const isFailing = FAILING_CONCLUSIONS.has(conclusion);
  const isSuccess = conclusion === 'success';
  if (!isFailing && !isSuccess) return null;

  const states = { ...health.main_ci_workflow_states };
  const prev = states[input.workflowKey];
  if (prev && Date.parse(prev.concluded_at) > Date.parse(input.concludedAt)) {
    // Ignore stale out-of-order conclusion older than the workflow's latest recorded result.
    return health;
  }

  states[input.workflowKey] = {
    status: isFailing ? 'failing' : 'healthy',
    sha: input.headSha,
    concluded_at: input.concludedAt,
    name: input.workflowName || input.workflowKey,
  };

  const failingEntries = Object.values(states).filter(s => s.status === 'failing');
  const failingNames = [...new Set(failingEntries.map(s => s.name))].sort();

  let nextStatus: MainCiStatus;
  let brokenSince = health.main_ci_broken_since;
  let brokenSha = health.main_ci_broken_sha;
  let lastGreenAt = health.main_ci_last_green_at;
  let lastGreenSha = health.main_ci_last_green_sha;

  if (failingNames.length > 0) {
    nextStatus = 'broken';
    if (health.main_ci_status !== 'broken' || !brokenSince) {
      // Anchor red-light clock to the earliest currently failing workflow conclusion
      const earliestFail = failingEntries
        .map(e => e.concluded_at)
        .filter(Boolean)
        .sort()[0] || input.concludedAt;
      brokenSince = earliestFail;
      brokenSha = input.headSha ?? brokenSha;
    } else if (Date.parse(input.concludedAt) < Date.parse(brokenSince)) {
      brokenSince = input.concludedAt;
    }
  } else {
    nextStatus = 'healthy';
    brokenSince = null;
    brokenSha = null;
    if (!lastGreenAt || Date.parse(input.concludedAt) >= Date.parse(lastGreenAt)) {
      lastGreenAt = input.concludedAt;
      lastGreenSha = input.headSha;
    }
  }

  await metrics.run(store,
    `UPDATE repository_delivery_health
     SET main_ci_status=?, main_ci_broken_since=?, main_ci_broken_sha=?,
         main_ci_failing_workflows=?, main_ci_workflow_states=?,
         main_ci_last_green_at=?, main_ci_last_green_sha=?, updated_at=?
     WHERE repository_id=?`,
    nextStatus,
    brokenSince,
    brokenSha,
    JSON.stringify(failingNames),
    JSON.stringify(states),
    lastGreenAt,
    lastGreenSha,
    nowIso,
    repositoryId,
  );

  return await readDeliveryHealthRow(store, repositoryId);
}

export function computeReleaseOverdueDays(health: Pick<RepositoryDeliveryHealthRow, 'release_cadence_days' | 'next_planned_release_at' | 'last_release_at'>, nowMs: number): number | null {
  const lastReleaseMs = health.last_release_at ? Date.parse(health.last_release_at) : NaN;
  if (health.next_planned_release_at) {
    const plannedMs = Date.parse(health.next_planned_release_at);
    if (!Number.isFinite(plannedMs)) return null;
    if (Number.isFinite(lastReleaseMs) && lastReleaseMs >= plannedMs) return 0;
    const overdue = Math.max(0, (nowMs - plannedMs) / 86_400_000);
    return Number(overdue.toFixed(2));
  }
  if (health.release_cadence_days && health.release_cadence_days > 0 && Number.isFinite(lastReleaseMs)) {
    const expectedMs = lastReleaseMs + health.release_cadence_days * 86_400_000;
    const overdue = Math.max(0, (nowMs - expectedMs) / 86_400_000);
    return Number(overdue.toFixed(2));
  }
  return null;
}

export async function recordReleasePublished(
  store: Store,
  repositoryId: string,
  release: { tagName: string; publishedAt: string; draft?: boolean; prerelease?: boolean },
  nowMs = Date.now(),
): Promise<void> {
  if (release.draft || release.prerelease) return;
  if (!release.tagName || !Number.isFinite(Date.parse(release.publishedAt))) return;
  const nowIso = new Date(nowMs).toISOString();
  const health = await ensureDeliveryHealthRow(store, repositoryId, undefined, nowIso);
  const existingMs = health.last_release_at ? Date.parse(health.last_release_at) : -Infinity;
  const nextMs = Date.parse(release.publishedAt);
  if (nextMs < existingMs) return;

  const updatedHealth = {
    ...health,
    last_release_tag: release.tagName,
    last_release_at: new Date(nextMs).toISOString(),
  };
  const overdue = computeReleaseOverdueDays(updatedHealth, nowMs);

  await metrics.run(store,
    `UPDATE repository_delivery_health
     SET last_release_tag=?, last_release_at=?, release_overdue_days=?, updated_at=?
     WHERE repository_id=?`,
    updatedHealth.last_release_tag,
    updatedHealth.last_release_at,
    overdue,
    nowIso,
    repositoryId,
  );
}
