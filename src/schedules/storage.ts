import type { Store } from '../storage/database.js';

/**
 * Upgrades of saved plans and subscriptions, at every start (idempotent): a file imported from an older version brings
 * them as it had them. The tables live in PostgreSQL (db/migrations/control/0021_schedules_notifications.sql).
 */
export async function repairLegacySchedules(store: Store): Promise<void> {
  // Subscriptions drop retired events: approval.waiting (#312) and project.daily (#1027, it came only from daily report
  // plans). One left with no event pauses with a reason instead of silently never firing. The revision moves so an editor
  // holding the old version gets a conflict.
  const retiredEvents: Record<string, string> = { 'approval.waiting': 'approval_event_retired', 'project.daily': 'daily_report_retired' };
  const sql = store.pg.sql;
  for (const { id } of await sql`SELECT id FROM notification_subscriptions WHERE spec LIKE '%approval.waiting%' OR spec LIKE '%project.daily%'`) {
    await store.pg.transaction(async sql => {
      const [row] = await sql`SELECT spec FROM notification_subscriptions WHERE id=${id} FOR UPDATE`;
      let spec: { events?: string[] };
      try { spec = JSON.parse(row!.spec); } catch { return; } // A malformed spec is left for its owner to see; it never blocks the start.
      const before: string[] = Array.isArray(spec.events) ? spec.events : [], events = before.filter(e => !retiredEvents[e]);
      if (events.length === before.length) return;
      const reason = before.map(e => retiredEvents[e]).find(Boolean)!;
      await sql`UPDATE notification_subscriptions SET spec=${JSON.stringify({ ...spec, events })},revision=revision+1,updated_at=${Date.now()},
        state=${events.length ? sql`state` : 'paused'},reason=${events.length ? sql`reason` : reason} WHERE id=${id}`;
    });
  }
  // Project plans have no Feishu destination any more (#1027). A daily report plan keeps its saved spec, destination
  // included, as the record its migration reads; every other plan drops the field, which it never used to run.
  for (const { id } of await sql`SELECT id FROM schedules WHERE spec LIKE '%destination_id%'`) {
    await store.pg.transaction(async sql => {
      const [row] = await sql`SELECT spec FROM schedules WHERE id=${id} FOR UPDATE`;
      let spec: Record<string, unknown>;
      try { spec = JSON.parse(row!.spec); } catch { return; }
      if (!spec || typeof spec !== 'object' || spec.workflow === 'report.daily' || spec.destination_id === undefined) return;
      const { destination_id: _dropped, ...kept } = spec;
      await sql`UPDATE schedules SET spec=${JSON.stringify(kept)} WHERE id=${id}`;
    });
  }
}
