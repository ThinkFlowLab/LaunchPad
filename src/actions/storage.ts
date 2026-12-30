import { stop } from '../agent/common.js';
import { randomId } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import type { Row, Store } from '../storage/database.js';
import { lockProjectConfiguration, readPolicy } from '../projects/repo/configuration.js';
import { oldRow } from '../tasks/repo/shape.js';

/** Starts the next generation under the project configuration lock, preserving attempts and rerun budgets. */
export async function activateActions(store: Store, id: string, now = new Date().toISOString()): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, id);
    const [previous] = await sql`SELECT enabled_at FROM actions_failure_scans WHERE repository_id=${id}`;
    const latest = previous ? Date.parse(String(oldRow(previous).enabled_at)) : 0;
    const stamp = new Date(Math.max(Date.parse(now), latest + 1)).toISOString();
    await advanceActionsGeneration(sql, id, stamp);
  });
}

/** Moves the scan to the generation enabled at `enabledAt`; one enabled no later than the scan's own changes nothing. */
export async function advanceActionsGeneration(sql: Queryable, id: string, enabledAt: string): Promise<void> {
  await sql`INSERT INTO actions_failure_scans AS scan (repository_id,enabled_at) VALUES (${id},${enabledAt})
    ON CONFLICT (repository_id) DO UPDATE SET enabled_at=excluded.enabled_at,cursor=0,windows='[]',page_data=NULL,
      next_scan=0,error=NULL,configured_at=NULL,lease=NULL,lease_until=0,reconciled_at=0
    WHERE scan.enabled_at<excluded.enabled_at`;
}

export async function readActionsScan(store: Store, id: string): Promise<Row | undefined> {
  const [scan] = await store.pg.sql`SELECT * FROM actions_failure_scans WHERE repository_id=${id}`;
  return scan ? oldRow(scan) : undefined;
}

export async function actionsScanView(store: Store, id: string) {
  const [row] = await store.pg.sql`SELECT enabled_at,next_scan,error FROM actions_failure_scans WHERE repository_id=${id}`;
  return row ? oldRow(row) : null;
}

const leaseMs = 120_000;

export async function claimActionsScan(store: Store, id: string): Promise<string | undefined> {
  if (!await actionsWorkflowOn(store, id)) return;
  const sql = store.pg.sql, now = Date.now(), lease = randomId();
  await sql`INSERT INTO actions_failure_scans (repository_id,enabled_at) VALUES (${id},${new Date(now).toISOString()})
    ON CONFLICT (repository_id) DO NOTHING`;
  const changed = await sql`UPDATE actions_failure_scans AS scan SET lease=${lease},lease_until=${now + leaseMs}
    WHERE repository_id=${id} AND lease_until<=${now}
      AND (next_scan<=${now} OR (error IS NULL AND (windows<>'[]' OR EXISTS (
        SELECT 1 FROM actions_failure_attempts a WHERE a.repository_id=scan.repository_id AND a.state='pending'))))`;
  return changed.count ? lease : undefined;
}

export async function withActionsScan<T>(store: Store, id: string, lease: string, work: (sql: Queryable, scan: Row) => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, id);
    const [scan] = await sql`SELECT * FROM actions_failure_scans WHERE repository_id=${id} AND lease=${lease}
      AND lease_until>${Date.now()} FOR UPDATE`;
    if (!await actionsWorkflowOn(store, id)) stop('actions_failures_disabled');
    if (!scan || Number(scan.lease_until) <= Date.now()) return stop('actions_lease_lost');
    return await work(sql, oldRow(scan));
  });
}

export async function renewActionsScan(store: Store, id: string, lease: string): Promise<void> {
  await withActionsScan(store, id, lease, async sql => {
    await sql`UPDATE actions_failure_scans SET lease_until=${Date.now() + leaseMs} WHERE repository_id=${id}`;
  });
}

type ScanPatch = Partial<Pick<Record<string, string | number | null>,
  'windows' | 'page_data' | 'cursor' | 'error' | 'configured_at' | 'next_scan' | 'reconciled_at'>>;

export async function patchActionsScan(store: Store, id: string, lease: string, patch: ScanPatch): Promise<void> {
  await withActionsScan(store, id, lease, async sql => {
    await sql`UPDATE actions_failure_scans SET ${sql(patch)} WHERE repository_id=${id}`;
  });
}

export async function releaseActionsScan(store: Store, id: string, lease: string, failure?: { code: string; next: number }): Promise<void> {
  const sql = store.pg.sql;
  await sql`UPDATE actions_failure_scans SET lease=NULL,lease_until=0
    ${failure ? sql`,error=${failure.code},next_scan=${failure.next}` : sql``}
    WHERE repository_id=${id} AND lease=${lease} AND lease_until>${Date.now()}`;
}

/** A task's read of installation settings can flag configuration. An active scanner owns its own scan status. */
export async function recordActionsConfigurationError(store: Store, repository: string, error: string): Promise<void> {
  await store.pg.sql`UPDATE actions_failure_scans SET error=${error},configured_at=NULL
    WHERE repository_id=${repository} AND lease_until<=${Date.now()}`;
}

export async function recordActionsRun(sql: Queryable, id: string, run: any): Promise<void> {
  if (!Number.isSafeInteger(run?.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return;
  await sql`INSERT INTO actions_failure_runs (repository_id,run_id) VALUES (${id},${run.id})
    ON CONFLICT (repository_id,run_id) DO UPDATE SET tracking=1 WHERE actions_failure_runs.tracking<>1`;
  if (run.status === 'completed') await sql`INSERT INTO actions_failure_attempts (repository_id,run_id,attempt)
    VALUES (${id},${run.id},${run.run_attempt}) ON CONFLICT DO NOTHING`;
}

export async function actionsWebhook(store: Store, id: string, event: string, payload: any, options: { policy?: Row | null } = {}): Promise<void> {
  if (event !== 'workflow_run' || payload.action !== 'completed' || !await actionsWorkflowOn(store, id, options.policy)) return;
  await store.pg.transaction(async sql => {
    await sql`SELECT repository_id FROM actions_failure_scans WHERE repository_id=${id} FOR UPDATE`;
    await recordActionsRun(sql, id, payload.workflow_run);
    // Only a fresh delivery brings a backed-off scan forward.
    await sql`UPDATE actions_failure_scans SET next_scan=0 WHERE repository_id=${id} AND error IS NOT NULL AND lease_until<=${Date.now()}`;
  });
}

// Both rerunning a workflow and filing an Issue require the issue tier.
export async function actionsWorkflowOn(store: Store, id: string, preloadedPolicy?: Row | null) {
  const policy = preloadedPolicy !== undefined ? preloadedPolicy : await readPolicy(store, id);
  return !!policy?.enabled && !!policy.actions_failures_enabled && covers(projectCeiling(store, id, policy ?? undefined), 'issue');
}
