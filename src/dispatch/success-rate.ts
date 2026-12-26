import type { Store } from '../storage/database.js';
import type { TransactionSql as Sql } from '../db/database.js';
import { fail } from '../core/security.js';

/**
 * Online dispatch success rate, definition `dispatch-success-rate/1`: the one place the metric is declared.
 * `docs/design/dispatch-and-tasks.md` restates the definition and `docs/features/deployment-and-operations.md`
 * says how operations produce evidence with it.
 *
 * A window is half-open `[since, until)` and an event belongs to the window of its outcome:
 *   - a `decided` event by `decided_at`;
 *   - a `failed` event by the time of its latest `dispatch_failures` row, or by its own `created_at` once retention
 *     has removed every failure row of the event.
 * An event that failed attempts and was then decided is a success: the user-visible outcome is that the event was
 * handled. Its failed attempts are reported as `attempt_failures` and never enter the rate.
 *
 * Events still in flight (dispatching, or waiting for a retry after a failed attempt) have no outcome yet. They are
 * counted separately as `in_flight`, a snapshot at evaluation time, and never enter the rate. That keeps a settled
 * window reproducible: computed again, it yields the same numbers. Both rules are the proposed default, pending
 * Owner sign-off.
 *
 * Online events are the events of webhook deliveries: the source of the webhook producer plus the delivery id.
 * Events the control plane, schedules and backfill create carry no delivery id and do not count. `filtered` events
 * never reached dispatch and are not a dispatch outcome.
 *
 * The reads take the repository list, so that they go through the repository-scoped indexes of `dispatch_events`
 * instead of scanning the table by time.
 */
export const DISPATCH_SUCCESS_RATE_DEFINITION = 'dispatch-success-rate/1';
export const DISPATCH_SUCCESS_RATE_WINDOWS = { '24h': 86_400_000, '7d': 7 * 86_400_000 } as const;
export type DispatchSuccessRateWindow = keyof typeof DISPATCH_SUCCESS_RATE_WINDOWS;
/** Share of decided events the 7-day window must reach (the target of the issue). */
export const DISPATCH_SUCCESS_RATE_TARGET = 0.999;
/** Share below which the 24-hour window alerts (proposed default, pending Owner sign-off). */
export const DISPATCH_SUCCESS_RATE_ALERT = 0.995;
/** Event source of the webhook producer (`webhookEvent`), the only producer that records the delivery id. */
export const DISPATCH_SUCCESS_RATE_ONLINE_SOURCES = ['github'] as const;
/** Event sources that never count as online dispatch: the control plane, schedules and backfill. */
export const DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES = ['control_plane', 'schedule', 'release', 'review', 'actions', 'github_download', 'event_trigger'] as const;
/**
 * Retired event type, kept for 7 days after its decision: shorter than the 7-day window, so rows at the start of the
 * window may already be gone. No producer writes it; it is left out so that retention cannot change the window.
 */
export const DISPATCH_SUCCESS_RATE_EXCLUDED_TYPES = ['subscription.check'] as const;
/** How many event types the failure breakdown lists. */
export const DISPATCH_SUCCESS_RATE_FAILURE_TYPES = 10;

export interface DispatchSuccessRateOptions {
  /** `24h` or `7d`; defaults to `7d`. */
  window?: string;
  /** End of the window (ISO 8601). Defaults to now; pass it to reproduce a window measured before. */
  until?: string;
  now?: number;
}

export interface DispatchSuccessRateRepository {
  repository_id: string;
  numerator: number;
  denominator: number;
  success_rate: number | null;
  in_flight: number;
}

export interface DispatchSuccessRateReport {
  definition: string;
  generated_at: string;
  window: { name: DispatchSuccessRateWindow; since: string; until: string };
  /** How many repositories the window covers. */
  repositories: number;
  /** Decided events of the window. */
  numerator: number;
  /** Decided plus failed events of the window. */
  denominator: number;
  /** `numerator / denominator` rounded to 6 decimals; null when the window holds no event (unmeasured, not 0 or 1). */
  success_rate: number | null;
  failed: number;
  /** Failed events of the window dated by `created_at`, because retention removed their failure rows. */
  failed_without_failure_record: number;
  /** Events that entered dispatch and have no outcome yet, at evaluation time. */
  in_flight: number;
  /** Failed attempts recorded in the window, for diagnosis. Successful attempts are not recorded, so this is a count. */
  attempt_failures: number;
  failure_by_type: { type: string; count: number }[];
  by_repository: DispatchSuccessRateRepository[];
  /** Evaluated on the exact `numerator / denominator`, before rounding; null when unmeasured. */
  target: { threshold: number; met: boolean | null };
  /** Evaluated on the 24-hour window only; null on other windows and when unmeasured. */
  alert: { window: '24h'; threshold: number; breached: boolean | null };
}

type Count = { repository_id: string; type: string; count: number };
type Flight = { repository_id: string; count: number };

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
const sum = (rows: Count[]) => rows.reduce((total, row) => total + Number(row.count), 0);

/**
 * The success rate of one window. Read-only: one statement takes the repository list, the others count by time range
 * through the indexes of `dispatch_events` and `dispatch_failures`.
 */
export async function dispatchSuccessRate(store: Store, options: DispatchSuccessRateOptions = {}): Promise<DispatchSuccessRateReport> {
  const name = options.window ?? '7d';
  if (!Object.hasOwn(DISPATCH_SUCCESS_RATE_WINDOWS, name)) fail(400, 'invalid_window');
  const untilMs = options.until === undefined ? (options.now ?? Date.now()) : Date.parse(options.until);
  if (!Number.isFinite(untilMs)) fail(400, 'invalid_until');
  const until = new Date(untilMs).toISOString();
  const since = new Date(untilMs - DISPATCH_SUCCESS_RATE_WINDOWS[name as DispatchSuccessRateWindow]).toISOString();
  const online = [...DISPATCH_SUCCESS_RATE_ONLINE_SOURCES], excluded = [...DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES];
  const repositoryIds = (await store.pg.sql<{ id: string }[]>`SELECT id FROM repositories ORDER BY id`).map(row => row.id);
  let decided: Count[] = [], failed: Count[] = [], fallback: Count[] = [], flights: Flight[] = [], attemptFailures = 0;
  if (repositoryIds.length) {
    await store.pg.transaction(async sql => {
      // Plain comparisons, so that the planner can match the partial index of decided events.
      const notRetired = (sql: Sql) => DISPATCH_SUCCESS_RATE_EXCLUDED_TYPES.map(type => sql`e.type <> ${type}`).reduce((all, part) => sql`${all} AND ${part}`);
      const onlineEvent = () => sql`e.delivery_id IS NOT NULL AND e.source = ANY(${online}::text[]) AND e.source <> ALL(${excluded}::text[]) AND ${notRetired(sql)}`;
      const inRepository = () => sql`e.repository_id = ANY(${repositoryIds}::text[])`;
      const [decidedRows, failedRows, fallbackRows, flightRows, attemptRows] = await Promise.all([
        sql<Count[]>`SELECT e.repository_id, e.type, count(*)::int AS count FROM dispatch_events e
          WHERE ${inRepository()} AND e.state = 'decided' AND ${onlineEvent()}
            AND COALESCE(e.decided_at, e.created_at) >= ${since} AND COALESCE(e.decided_at, e.created_at) < ${until}
          GROUP BY e.repository_id, e.type`,
        sql<Count[]>`SELECT e.repository_id, e.type, count(*)::int AS count FROM dispatch_failures f JOIN dispatch_events e ON e.id = f.event_id
          WHERE f.created_at >= ${since} AND f.created_at < ${until} AND ${inRepository()} AND e.state = 'failed' AND ${onlineEvent()}
            AND NOT EXISTS (SELECT 1 FROM dispatch_failures newer WHERE newer.event_id = f.event_id AND newer.attempt > f.attempt)
          GROUP BY e.repository_id, e.type`,
        sql<Count[]>`SELECT e.repository_id, e.type, count(*)::int AS count FROM dispatch_events e
          WHERE ${inRepository()} AND e.state = 'failed' AND e.created_at >= ${since} AND e.created_at < ${until} AND ${onlineEvent()}
            AND NOT EXISTS (SELECT 1 FROM dispatch_failures f WHERE f.event_id = e.id)
          GROUP BY e.repository_id, e.type`,
        sql<Flight[]>`SELECT repository_id, sum(count)::int AS count FROM (
            SELECT e.repository_id, count(*)::int AS count FROM dispatch_events e
              WHERE ${inRepository()} AND e.state = 'dispatching' AND ${onlineEvent()} GROUP BY e.repository_id
            UNION ALL
            SELECT e.repository_id, count(*)::int AS count FROM dispatch_events e
              WHERE ${inRepository()} AND e.state = 'pending' AND e.attempts >= 1 AND ${onlineEvent()} GROUP BY e.repository_id
          ) flight GROUP BY repository_id`,
        sql<{ count: number }[]>`SELECT count(*)::int AS count FROM dispatch_failures f JOIN dispatch_events e ON e.id = f.event_id
          WHERE f.created_at >= ${since} AND f.created_at < ${until} AND ${inRepository()} AND ${onlineEvent()}`,
      ]);
      decided = decidedRows ?? []; failed = failedRows ?? []; fallback = fallbackRows ?? []; flights = flightRows ?? [];
      attemptFailures = Number(attemptRows?.[0]?.count ?? 0);
    }, { isolation: 'repeatable read' });
  }
  const numerator = sum(decided), failedCount = sum(failed) + sum(fallback), denominator = numerator + failedCount;
  const rate = denominator === 0 ? null : numerator / denominator;
  const met = rate === null ? null : rate >= DISPATCH_SUCCESS_RATE_TARGET;
  const failures = [...failed, ...fallback];
  const byType = new Map<string, number>();
  for (const row of failures) byType.set(row.type, (byType.get(row.type) ?? 0) + Number(row.count));
  const repositories = new Map<string, { numerator: number; failed: number; in_flight: number }>();
  const tally = (row: Count | Flight, field: 'numerator' | 'failed' | 'in_flight') => {
    const entry = repositories.get(row.repository_id) ?? { numerator: 0, failed: 0, in_flight: 0 };
    entry[field] += Number(row.count); repositories.set(row.repository_id, entry);
  };
  for (const row of decided) tally(row, 'numerator');
  for (const row of failures) tally(row, 'failed');
  for (const row of flights) tally(row, 'in_flight');
  return {
    definition: DISPATCH_SUCCESS_RATE_DEFINITION,
    generated_at: new Date(options.now ?? Date.now()).toISOString(),
    window: { name: name as DispatchSuccessRateWindow, since, until },
    repositories: repositoryIds.length,
    numerator, denominator,
    success_rate: rate === null ? null : round6(rate),
    failed: failedCount,
    failed_without_failure_record: sum(fallback),
    in_flight: flights.reduce((total, row) => total + Number(row.count), 0),
    attempt_failures: attemptFailures,
    failure_by_type: [...byType].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : 1)).slice(0, DISPATCH_SUCCESS_RATE_FAILURE_TYPES),
    by_repository: [...repositories].map(([repository_id, entry]) => ({ repository_id, numerator: entry.numerator, denominator: entry.numerator + entry.failed,
      success_rate: entry.numerator + entry.failed === 0 ? null : round6(entry.numerator / (entry.numerator + entry.failed)), in_flight: entry.in_flight }))
      .sort((a, b) => b.denominator - a.denominator || (a.repository_id < b.repository_id ? -1 : 1)),
    target: { threshold: DISPATCH_SUCCESS_RATE_TARGET, met },
    alert: { window: '24h', threshold: DISPATCH_SUCCESS_RATE_ALERT, breached: name === '24h' ? (rate === null ? null : rate < DISPATCH_SUCCESS_RATE_ALERT) : null },
  };
}
