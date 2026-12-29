import type { Store } from '../storage/database.js';

// Who receives platform alerts in Feishu, and how often (#506). The alert trackers (src/core/platform-alerts.ts) decide
// when an alert is raised, logged and audited. What is kept here only decides whether one person is told about it.

/** A person receives platform alerts until they turn them off. */
export async function receivesPlatformAlerts(store: Store, principalId: string): Promise<boolean> {
  const [row] = await store.pg.sql<{ receive: boolean }[]>`SELECT receive FROM platform_alert_preferences WHERE principal_id = ${principalId}`;
  return row?.receive ?? true;
}

export async function setReceivesPlatformAlerts(store: Store, principalId: string, receive: boolean): Promise<void> {
  await store.pg.sql`INSERT INTO platform_alert_preferences (principal_id, receive) VALUES (${principalId}, ${receive})
    ON CONFLICT (principal_id) DO UPDATE SET receive = EXCLUDED.receive, updated_at = now()`;
}

/** The latest push of this kind of alert to this person. One whose delivery failed never reached them and is left out. */
export async function lastPlatformAlertPush(store: Store, principalId: string, alertKey: string): Promise<{ incidentId: string; pushedAtMs: number } | undefined> {
  const [row] = await store.pg.sql<{ incident_id: string; pushed_at: Date | string }[]>`
    SELECT p.incident_id, p.pushed_at FROM platform_alert_pushes p LEFT JOIN channel_outbox o ON o.id = p.outbox_id
    WHERE p.principal_id = ${principalId} AND p.alert_key = ${alertKey} AND o.state IS DISTINCT FROM 'failed'
    ORDER BY p.pushed_at DESC LIMIT 1`;
  return row && { incidentId: row.incident_id, pushedAtMs: new Date(row.pushed_at).getTime() };
}

/** Records a push and drops those of earlier incidents, which no longer decide anything. */
export async function recordPlatformAlertPush(store: Store, principalId: string, alertKey: string, push: { incidentId: string; pushedAtMs: number; outboxId: string }): Promise<void> {
  await store.pg.sql`DELETE FROM platform_alert_pushes WHERE principal_id = ${principalId} AND alert_key = ${alertKey} AND incident_id <> ${push.incidentId}`;
  await store.pg.sql`INSERT INTO platform_alert_pushes (outbox_id, principal_id, alert_key, incident_id, pushed_at)
    VALUES (${push.outboxId}, ${principalId}, ${alertKey}, ${push.incidentId}, ${new Date(push.pushedAtMs).toISOString()}) ON CONFLICT (outbox_id) DO NOTHING`;
}

/** What became of an incident's pushes to this person: `pending` while one is still being sent, `delivered` when any
 * reached them, even if a later reminder failed, and otherwise `failed`. */
export async function platformAlertDelivery(store: Store, principalId: string, alertKey: string, incidentId: string): Promise<'pending' | 'delivered' | 'failed'> {
  const rows = await store.pg.sql<{ state: string | null }[]>`
    SELECT o.state FROM platform_alert_pushes p LEFT JOIN channel_outbox o ON o.id = p.outbox_id
    WHERE p.principal_id = ${principalId} AND p.alert_key = ${alertKey} AND p.incident_id = ${incidentId}`;
  if (rows.some(row => row.state && row.state !== 'sent' && row.state !== 'failed')) return 'pending';
  return rows.some(row => row.state !== 'failed') ? 'delivered' : 'failed';
}
