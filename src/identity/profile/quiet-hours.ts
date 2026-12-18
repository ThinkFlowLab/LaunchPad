import type { QuietWindow } from './schema.js';

export interface SubscriptionQuietPolicy { timezone: string; quiet_start?: string; quiet_end?: string }
export interface QuietPolicy { timezone: string; quiet_hours?: readonly QuietWindow[]; subscription?: SubscriptionQuietPolicy | null }

const MAX_FORMATTERS = 128;
const formatters = new Map<string, Intl.DateTimeFormat>();
const weekdays: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timezone);
  if (existing) {
    formatters.delete(timezone); formatters.set(timezone, existing);
    return existing;
  }
  const created = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (formatters.size >= MAX_FORMATTERS) {
    const oldest = formatters.keys().next().value;
    if (oldest !== undefined) formatters.delete(oldest);
  }
  formatters.set(timezone, created);
  return created;
}

/** The local ISO weekday (1 Monday..7 Sunday) and minute of day for an instant in an IANA timezone. */
export function localMinute(at: number, timezone: string): { day: number; minute: number } {
  const parts = formatterFor(timezone).formatToParts(at);
  let day = 1, hour = 0, minute = 0;
  for (const part of parts) {
    if (part.type === 'weekday') day = weekdays[part.value] ?? 1;
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { day, minute: hour * 60 + minute };
}

const minutesOf = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
const validTime = (value: unknown): value is string => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

/** Whether an instant falls inside any quiet-hours window (a window belongs to the weekday it starts on). */
export function isQuietAt(at: number, timezone: string, quietHours: readonly QuietWindow[] = []): boolean {
  if (!quietHours.length) return false;
  const { day, minute } = localMinute(at, timezone);
  const previousDay = day === 1 ? 7 : day - 1;
  for (const window of quietHours) {
    const start = minutesOf(window.start), end = minutesOf(window.end);
    if (start === end) continue;
    if (start < end) {
      if (window.days.includes(day) && minute >= start && minute < end) return true;
    } else if (window.days.includes(day) && minute >= start) {
      return true;
    } else if (window.days.includes(previousDay) && minute < end) {
      return true;
    }
  }
  return false;
}

function isSubscriptionQuiet(at: number, subscription: SubscriptionQuietPolicy | null | undefined): boolean {
  if (!subscription || !validTime(subscription.quiet_start) || !validTime(subscription.quiet_end)) return false;
  const start = minutesOf(subscription.quiet_start), end = minutesOf(subscription.quiet_end);
  if (start === end) return false;
  const { minute } = localMinute(at, subscription.timezone);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

const allowedAt = (policy: QuietPolicy, at: number): boolean =>
  !isQuietAt(at, policy.timezone, policy.quiet_hours ?? []) && !isSubscriptionQuiet(at, policy.subscription);

/**
 * The next instant at or after `now` when both the personal profile and the subscription policy allow delivery.
 * Returns `now` when already allowed; otherwise scans UTC minutes for at most 8 days (DST gaps and folds need no local
 * conversion), and returns null when no common allowed window exists in that horizon (caller re-evaluates in 24h).
 */
export function nextAllowedTime(now: number, policy: QuietPolicy): number | null {
  if (allowedAt(policy, now)) return now;
  const horizon = now + 8 * 24 * 3600_000;
  const first = Math.floor(now / 60000) * 60000 + 60000;
  for (let at = first; at <= horizon; at += 60000) if (allowedAt(policy, at)) return at;
  return null;
}

export function isAllowedAt(now: number, policy: QuietPolicy): boolean {
  return allowedAt(policy, now);
}
