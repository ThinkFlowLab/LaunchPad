import type { Store } from '../../storage/database.js';
import type { Queryable } from '../../db/database.js';
import { loadStoredProfile } from './repository.js';
import { resolveDelivery } from './resolver.js';
import { nextAllowedTime, type SubscriptionQuietPolicy } from './quiet-hours.js';
import { profileMetric } from './metrics.js';

export interface DeliveryPolicyDecision {
  kind: 'allowed' | 'quiet' | 'unavailable';
  /** Profile quiet-hours deferral clock (0 when the profile allows now). */
  profileUntil: number;
  /** Subscription policy deferral clock (0 when the subscription allows now or there is none). */
  policyUntil: number;
  /** First instant both policies allow (or the 24h re-evaluation horizon when no common window exists). */
  combinedUntil: number;
  delaySeconds: number;
}

const DAY_MS = 24 * 3600_000;

/**
 * Evaluates a verified recipient's delivery policy against the current profile and (optionally) an event subscription
 * policy. The two clocks stay separate so a profile change never clears the subscription clock and vice versa; the
 * common allowed time is searched across both timezones. A storage/key failure is fail-closed (never assume allowed).
 */
export async function decideDeferredDelivery(
  store: Store, recipientId: string, now: number, subscription?: SubscriptionQuietPolicy | null,
  sql: Queryable = store.pg.sql, queue: 'notification' | 'channel' = 'notification',
): Promise<DeliveryPolicyDecision> {
  let stored;
  try {
    stored = await loadStoredProfile(store, sql, recipientId);
  } catch {
    profileMetric('profile_notification_deferred_total', { queue, outcome: 'unavailable' });
    return { kind: 'unavailable', profileUntil: 0, policyUntil: 0, combinedUntil: 0, delaySeconds: 0 };
  }
  const delivery = resolveDelivery(stored.profile);
  const profileNext = nextAllowedTime(now, { timezone: delivery.timezone, quiet_hours: delivery.quiet_hours });
  const profileUntil = profileNext === null ? now + DAY_MS : profileNext > now ? profileNext : 0;
  let policyUntil = 0;
  if (subscription) {
    const policyNext = nextAllowedTime(now, { timezone: subscription.timezone, subscription });
    policyUntil = policyNext === null ? now + DAY_MS : policyNext > now ? policyNext : 0;
  }
  const combinedNext = subscription
    ? nextAllowedTime(now, { timezone: delivery.timezone, quiet_hours: delivery.quiet_hours, subscription })
    : profileNext;
  const allowed = combinedNext !== null && combinedNext <= now;
  if (allowed) return { kind: 'allowed', profileUntil: 0, policyUntil: 0, combinedUntil: now, delaySeconds: 0 };
  // No common allowed window in the next 8 days: re-evaluate in 24 hours, never force delivery. Both clocks are
  // capped at the same horizon so a near-full-week quiet profile cannot defer the row for days.
  if (combinedNext === null) {
    const horizon = now + DAY_MS;
    // Profile deferral holds the 24h re-evaluation horizon (reset on profile changes). Keep a subscription clock that
    // already allows now at 0 instead of fabricating a policy deferral that a profile edit cannot clear.
    const profileClock = profileUntil === 0 ? horizon : Math.min(profileUntil, horizon);
    const policyClock = policyUntil === 0 ? 0 : Math.min(policyUntil, horizon);
    const delaySeconds = Math.max(0, Math.round((horizon - now) / 1000));
    profileMetric('profile_notification_deferred_total', { queue, outcome: 'quiet_hours' });
    profileMetric('profile_notification_delay_seconds', { queue, outcome: 'quiet_hours', value: delaySeconds });
    return { kind: 'quiet', profileUntil: profileClock, policyUntil: policyClock, combinedUntil: horizon, delaySeconds };
  }
  const combinedUntil = combinedNext;
  const effective = Math.max(combinedUntil, profileUntil, policyUntil);
  const delaySeconds = Math.max(0, Math.round((effective - now) / 1000));
  profileMetric('profile_notification_deferred_total', { queue, outcome: 'quiet_hours' });
  profileMetric('profile_notification_delay_seconds', { queue, outcome: 'quiet_hours', value: delaySeconds });
  return { kind: 'quiet', profileUntil, policyUntil, combinedUntil: effective, delaySeconds };
}

/** 60s-based exponential backoff for repeated profile read failures, without consuming send attempts/budget. */
export function profileUnavailableBackoff(previousError: unknown, now: number): { until: number; lastError: string } {
  const match = /^profile_unavailable:(\d+)$/.exec(String(previousError ?? ''));
  const failures = Math.min(6, match ? Number(match[1]) + 1 : 1);
  return { until: now + 60_000 * 2 ** (failures - 1), lastError: `profile_unavailable:${failures}` };
}
