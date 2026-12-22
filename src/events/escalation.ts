import type { Store } from '../storage/database.js';
import { EVENT_FILTER_LIMITS, type EventFilterErrorCode, type EventSurface } from './types.js';

export type ScriptErrorEscalationOutcome =
  | {
      action: 'escalate';
      occurrences: number;
      escalated_today: number;
      max_per_day: number;
    }
  | {
      action: 'fold';
      occurrences: number;
      escalated_today: number;
      max_per_day: number;
    }
  | {
      action: 'circuit_open';
      first_trip: boolean;
      occurrences: number;
      escalated_today: number;
      max_per_day: number;
    };

export interface ScriptErrorEscalationInput {
  scope_kind: EventSurface;
  scope_id: string;
  day: number;
  fingerprint: string;
  error_code: EventFilterErrorCode | string;
  error_line: number | null;
  sample_reason: string;
  max_escalations_per_day?: number;
  now_ms?: number;
}

/**
 * Atomically enforces same-fingerprint error folding and daily per-scope error escalation circuit breaking.
 * - First occurrence of a fingerprint while `escalated_today < max_per_day` -> `escalate` (wake agent with Schema).
 * - Repeated occurrences of an already-escalated fingerprint on the same day -> `fold` (zero LLM tokens).
 * - Distinct new fingerprints once `escalated_today >= max_per_day` -> `circuit_open` (zero LLM tokens; `first_trip=true`
 *   once per day so the platform can notify the maintainer without spamming).
 */
export async function recordAndEvaluateScriptErrorEscalation(
  store: Store,
  input: ScriptErrorEscalationInput,
): Promise<ScriptErrorEscalationOutcome> {
  const now = input.now_ms ?? Date.now();
  const maxPerDay = Math.max(
    EVENT_FILTER_LIMITS.min_error_escalations_per_day,
    Math.min(
      EVENT_FILTER_LIMITS.max_error_escalations_per_day,
      Math.round(input.max_escalations_per_day ?? EVENT_FILTER_LIMITS.default_error_escalations_per_day),
    ),
  );
  const sampleReason = input.sample_reason.slice(0, EVENT_FILTER_LIMITS.max_reason_chars);

  return store.pg.transaction(async sql => {
    // Serialize error-bucket decisions per (scope_kind, scope_id, day) to keep daily counts exact under concurrency.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ef_err:${input.scope_kind}:${input.scope_id}:${input.day}`}, 0))`;

    const existingRows = await sql`
      SELECT fingerprint, occurrences, escalated, circuit_notified
      FROM event_filter_error_buckets
      WHERE scope_kind = ${input.scope_kind}
        AND scope_id = ${input.scope_id}
        AND day = ${input.day}
    `;

    let escalatedToday = 0;
    let circuitAlreadyNotified = false;
    let existingMatch: { occurrences: number; escalated: boolean; circuit_notified: boolean } | null = null;
    for (const row of existingRows) {
      if (row.escalated === true) escalatedToday++;
      if (row.circuit_notified === true) circuitAlreadyNotified = true;
      if (String(row.fingerprint) === input.fingerprint) {
        existingMatch = {
          occurrences: Number(row.occurrences ?? 1),
          escalated: row.escalated === true,
          circuit_notified: row.circuit_notified === true,
        };
      }
    }

    if (existingMatch) {
      const nextOccurrences = existingMatch.occurrences + 1;
      await sql`
        UPDATE event_filter_error_buckets
        SET occurrences = ${nextOccurrences},
            sample_reason = ${sampleReason},
            last_seen_at = ${now}
        WHERE scope_kind = ${input.scope_kind}
          AND scope_id = ${input.scope_id}
          AND day = ${input.day}
          AND fingerprint = ${input.fingerprint}
      `;
      if (existingMatch.escalated) {
        return {
          action: 'fold',
          occurrences: nextOccurrences,
          escalated_today: escalatedToday,
          max_per_day: maxPerDay,
        };
      }
      return {
        action: 'circuit_open',
        first_trip: false,
        occurrences: nextOccurrences,
        escalated_today: escalatedToday,
        max_per_day: maxPerDay,
      };
    }

    if (escalatedToday < maxPerDay) {
      await sql`
        INSERT INTO event_filter_error_buckets (
          scope_kind, scope_id, day, fingerprint, error_code, error_line,
          sample_reason, occurrences, escalated, circuit_notified, first_seen_at, last_seen_at
        ) VALUES (
          ${input.scope_kind}, ${input.scope_id}, ${input.day}, ${input.fingerprint},
          ${String(input.error_code)}, ${input.error_line}, ${sampleReason},
          1, true, false, ${now}, ${now}
        )
      `;
      return {
        action: 'escalate',
        occurrences: 1,
        escalated_today: escalatedToday + 1,
        max_per_day: maxPerDay,
      };
    }

    const firstTrip = !circuitAlreadyNotified;
    await sql`
      INSERT INTO event_filter_error_buckets (
        scope_kind, scope_id, day, fingerprint, error_code, error_line,
        sample_reason, occurrences, escalated, circuit_notified, first_seen_at, last_seen_at
      ) VALUES (
        ${input.scope_kind}, ${input.scope_id}, ${input.day}, ${input.fingerprint},
        ${String(input.error_code)}, ${input.error_line}, ${sampleReason},
        1, false, ${firstTrip}, ${now}, ${now}
      )
    `;
    return {
      action: 'circuit_open',
      first_trip: firstTrip,
      occurrences: 1,
      escalated_today: escalatedToday,
      max_per_day: maxPerDay,
    };
  });
}

/** Prunes expired error buckets older than retention window (default 30 days). */
export async function pruneScriptErrorBuckets(store: Store, nowMs = Date.now(), retentionMs = 30 * 86_400_000): Promise<void> {
  const cutoff = nowMs - retentionMs;
  await store.pg.sql`DELETE FROM event_filter_error_buckets WHERE last_seen_at < ${cutoff}`;
}
