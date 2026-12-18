import { channel } from 'node:diagnostics_channel';

export type ProfileMetricName =
  | 'profile_read_total'
  | 'profile_write_total'
  | 'profile_resolve_duration_ms'
  | 'profile_injection_total'
  | 'profile_notification_deferred_total'
  | 'profile_notification_delay_seconds';

const profileChannel = channel('launchpad.profile.metrics');

/** Publishes a profile metric with finite enum tags only (no user ids, repository ids or profile text). */
export function profileMetric(name: ProfileMetricName, tags: Record<string, string | number> = {}): void {
  if (!profileChannel.hasSubscribers) return;
  try { profileChannel.publish({ name, ...tags }); } catch { /* Diagnostics must never affect the request. */ }
}
