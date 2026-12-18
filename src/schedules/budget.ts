import type { Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { fail } from '../core/security.js';
import { defaultLimits, type Limits, type Plan } from './types.js';

/** Notifications budget as 'report', as the retired daily report plans did (#1027); plan runs as 'development'. */
export const notificationWorkflow = 'notification';
export const categoryOf = (plan: Plan): string => plan.workflow === notificationWorkflow || plan.workflow === 'report.daily' ? 'report' : 'development';
/** A business run in one of these states is over. Written out (not a parameter) so the open-run index applies (0021). */
export const terminalRunStates = "('succeeded','completed','failed','cancelled','blocked','budget_exhausted','dead')";
export interface BudgetScope { scope: string; id: string; limits: Limits }

/** The plan's own limits, then its project's and tenant's, configured or the defaults; always in this order. */
export async function budgetScopes(sql: Queryable, row: Row, plan: Plan): Promise<BudgetScope[]> {
  const category = categoryOf(plan), project = row.project_id ?? null, tenant = row.tenant_id ?? null;
  const configured = await sql`SELECT scope, limits FROM schedule_budgets WHERE category=${category}
    AND ((scope='project' AND scope_id=${project}) OR (scope='tenant' AND scope_id=${tenant}))`;
  return [{ scope: 'schedule', id: String(row.schedule_id ?? row.id), limits: plan.limits },
    ...['project', 'tenant'].map(scope => {
      const found = configured.find(entry => entry.scope === scope);
      return { scope, id: row[scope + '_id'] ?? null, limits: found ? JSON.parse(found.limits) as Limits : { ...defaultLimits, concurrency: scope === 'tenant' ? 10 : 3, runs: 1000, notifications_per_minute: 30 } };
    })];
}

// A scope's usage and running count are checked and changed under its advisory lock, held to the end of the transaction,
// so two control planes never both take the last unit. Scopes lock in budgetScopes' order (plan, project, tenant).
const scopeLock = (scope: BudgetScope) => `schedule-scope:${scope.scope}:${scope.id}`;
export async function lockScopes(sql: Queryable, scopes: BudgetScope[]): Promise<void> {
  for (const scope of scopes) await sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeLock(scope)}, 0))`;
}
/** Without waiting: a claim that walks many rows in one transaction never waits for a lock while holding others. */
export async function tryLockScopes(sql: Queryable, scopes: BudgetScope[]): Promise<boolean> {
  for (const scope of scopes) {
    const [row] = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${scopeLock(scope)}, 0)) AS locked`;
    if (!row!.locked) return false;
  }
  return true;
}

/** Called inside the same transaction as claiming a new action. Attempts retain the occurrence's
 * original day; retrying across midnight must never grant a fresh run/model/cost allowance. */
export async function reserve(sql: Queryable, row: Row, plan: Plan, now: number, action: 'runs' | 'model_calls' | 'cost_micros', amount = 1): Promise<void> {
  const day = Math.floor(Number(row.logical_at ?? row.created_at ?? now) / 86400000), category = categoryOf(plan), scopes = await budgetScopes(sql, row, plan);
  await lockScopes(sql, scopes);
  for (const s of scopes) {
    const [used] = await sql`SELECT ${sql(action)} AS n FROM schedule_usage WHERE scope=${s.scope} AND scope_id=${s.id} AND category=${category} AND day=${day}`;
    if (Number(used?.n ?? 0) + amount > s.limits[action]) fail(409, 'schedule_budget_exhausted');
  }
  for (const s of scopes) await sql`INSERT INTO schedule_usage ${sql({ scope: s.scope, scope_id: s.id, category, day, [action]: amount })}
    ON CONFLICT (scope, scope_id, category, day) DO UPDATE SET ${sql(action)} = schedule_usage.${sql(action)} + excluded.${sql(action)}`;
}

/** Whether each scope has a free slot; the caller holds the scopes' locks. An expired claim still counts until reclaimed. */
export async function concurrencyAvailable(sql: Queryable, scopes: BudgetScope[], plan: Plan): Promise<boolean> {
  const report = categoryOf(plan) === 'report';
  for (const s of scopes) {
    const column = sql(s.scope === 'schedule' ? 'schedule_id' : s.scope + '_id');
    const [busy] = await sql`SELECT count(*) AS n FROM (
        SELECT o.id, o.snapshot FROM schedule_occurrences o WHERE o.state='running' AND o.${column}=${s.id}
        UNION SELECT o.id, o.snapshot FROM schedule_business_runs b JOIN schedule_occurrences o ON o.id=b.occurrence_id
          WHERE b.state NOT IN ${sql.unsafe(terminalRunStates)} AND o.${column}=${s.id}) busy
      WHERE (busy.snapshot::jsonb #>> '{plan,workflow}') ${report ? sql`= 'report.daily'` : sql`<> 'report.daily'`}`;
    if (Number(busy!.n) >= s.limits.concurrency) return false;
  }
  return true;
}

/** Gives back one of this minute's notification slots (used when a claim defers before any remote request). */
export async function releaseNotificationSlot(sql: Queryable, scopes: BudgetScope[], plan: Plan, at: number): Promise<void> {
  const minute = Math.floor(at / 60000), category = categoryOf(plan);
  for (const s of scopes) await sql`UPDATE schedule_notification_slots SET used = used - 1 WHERE scope=${s.scope} AND scope_id=${s.id} AND minute=${minute} AND used > 0`;
  for (const s of scopes) await sql`UPDATE schedule_usage SET notifications = GREATEST(notifications - 1, 0)
    WHERE scope=${s.scope} AND scope_id=${s.id} AND category=${category} AND day=${Math.floor(at / 86400000)} AND notifications > 0`;
}

/** Takes one of this minute's notification slots in every scope, or none; the caller holds the scopes' locks. */
export async function notificationSlot(sql: Queryable, scopes: BudgetScope[], plan: Plan, now: number): Promise<boolean> {
  const minute = Math.floor(now / 60000), category = categoryOf(plan);
  for (const s of scopes) {
    const [slot] = await sql`SELECT used FROM schedule_notification_slots WHERE scope=${s.scope} AND scope_id=${s.id} AND minute=${minute}`;
    if (Number(slot?.used ?? 0) >= s.limits.notifications_per_minute) return false;
  }
  for (const s of scopes) await sql`INSERT INTO schedule_notification_slots VALUES (${s.scope}, ${s.id}, ${minute}, 1)
    ON CONFLICT (scope, scope_id, minute) DO UPDATE SET used = schedule_notification_slots.used + 1`;
  for (const s of scopes) await sql`INSERT INTO schedule_usage (scope, scope_id, category, day, notifications) VALUES (${s.scope}, ${s.id}, ${category}, ${Math.floor(now / 86400000)}, 1)
    ON CONFLICT (scope, scope_id, category, day) DO UPDATE SET notifications = schedule_usage.notifications + 1`;
  return true;
}
