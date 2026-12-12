import type { Row } from '../storage/database.js';
import { digest, fail, HttpError, type Json } from '../core/security.js';
import type { ScheduleService } from './service.js';
import type { Queryable } from '../db/database.js';
import { channelGet } from '../channels/repo.js';

/** The plan state a retired daily report keeps: it stays readable, but no longer runs, resumes or saves (#1027). */
const stopped = (migrated: boolean) => migrated ? 'migrated_to_chat_schedule' : 'daily_report_retired';
const minute = 60000;

/** What a migrated timer asks the chat's assistant: the old report's window, its facts, and nothing more. */
function prompt(repository: string, windowMs: number): string {
  const span = windowMs % 3600000 === 0 ? `${windowMs / 3600000} 小时` : `${Math.round(windowMs / minute)} 分钟`;
  return `汇报项目 ${repository} 过去 ${span}的情况：这段时间更新过的任务和它们现在的状态，失败的任务和原因，CI 与 GitHub Actions 的失败。`
    + '只写查到的事实并附上链接，查不到的写明没有记录，不要推测；只汇报，不要提 Issue、评论或修改任何东西。';
}

/**
 * #1027: a project no longer sends scheduled messages to Feishu. Each daily report plan becomes a timer on the chat it
 * was sent to, run by that chat's own assistant (the owner's management assistant in a private chat, the group's assistant
 * in a group), and the plan stops: paused with a reason, its saved spec kept as it was so it can be read back. Every
 * daily report plan gets one row in schedule_migrations, the migration report, whether it moved, failed or was skipped;
 * a plan with a row is never touched again, so this runs at every start and in every process without repeating itself.
 * One plan's unexpected fault (an undecryptable destination, a malformed spec) is recorded as that plan's failure and
 * never stops the others or the control plane's start.
 */
export async function migrateDailyReports(service: ScheduleService): Promise<Row[]> {
  const { store } = service, report: Row[] = [];
  // The daily report plans; a malformed spec that mentions the workflow is taken too (and reported failed), not read as JSON.
  const candidates = await store.pg.sql`SELECT id, spec FROM schedules WHERE spec LIKE '%report.daily%'
    AND NOT EXISTS(SELECT 1 FROM schedule_migrations m WHERE m.schedule_id=schedules.id) ORDER BY created_at,id`;
  const plans = candidates.filter(row => { try { return JSON.parse(row.spec)?.workflow === 'report.daily'; } catch { return true; } });
  for (const { id } of plans) {
    let row: Row | null = null;
    try { row = await migrateOne(service, String(id)); }
    catch (error) {
      // The plan's report was not written; record the fault in a transaction of its own.
      try { row = await store.pg.transaction(sql => record(sql, service, String(id), 'failed', 'migration_step_failed', null, null, { error: error instanceof Error ? error.message.slice(0, 500) : String(error) })); }
      catch (again) { console.error(`[schedules] daily report plan ${id}: migration could not be recorded:`, again); }
    }
    if (row) report.push(row);
  }
  return report;
}

/**
 * Stops a plan that is not already finished and writes its report row; returns the row, or null if another process did.
 * The plan's row is locked first, so two processes never both report it.
 */
async function record(sql: Queryable, service: ScheduleService, id: string, outcome: string, reason: string | null, chat: Row | null, created: Row | null, extra: Json = {}): Promise<Row | null> {
  const [plan] = await sql`SELECT * FROM schedules WHERE id=${id} FOR UPDATE`, now = service.clock();
  if (!plan || (await sql`SELECT 1 FROM schedule_migrations WHERE schedule_id=${id}`).length) return null;
  let spec: Json = {};
  try { spec = JSON.parse(plan.spec); } catch { /* A malformed spec is still reported, by id. */ }
  if (outcome !== 'skipped') {
    await sql`UPDATE schedules SET state='paused',reason=${stopped(outcome === 'migrated')},revision=revision+1,updated_at=${now} WHERE id=${id} AND state NOT IN ('deleted','expired')`;
    await sql`UPDATE notification_outbox SET state='blocked',last_error='schedule_notifications_retired' WHERE schedule_id=${id} AND state IN ('pending','retry')`;
  }
  const detail = { ...extra, plan_revision: plan.revision, plan_reason: plan.reason ?? null, plan_kind: plan.kind, plan_owner_id: plan.owner_id, author_id: created?.created_by ?? null };
  const [row] = await sql`INSERT INTO schedule_migrations(schedule_id,project_id,plan_name,plan_state,destination_id,chat_id,chat_type,channel_schedule_id,outcome,reason,detail,created_at)
    VALUES(${id},${plan.project_id},${String(spec.name ?? id)},${plan.state},${typeof spec.destination_id === 'string' ? spec.destination_id : null},
      ${chat?.id ?? null},${chat?.chat_type ?? null},${created?.id ?? null},${outcome},${reason},${JSON.stringify(detail)},${now}) RETURNING *`;
  await service.audit(sql, (await sql`SELECT * FROM schedules WHERE id=${id}`)[0]!, 'migration.' + outcome, null, 'migration:1027', { channel_schedule_id: created?.id ?? null, chat_id: chat?.id ?? null, reason });
  return row!;
}

async function migrateOne(service: ScheduleService, id: string): Promise<Row | null> {
  const { store, channels } = service, [plan] = await store.pg.sql`SELECT * FROM schedules WHERE id=${id}`;
  if (!plan || (await store.pg.sql`SELECT 1 FROM schedule_migrations WHERE schedule_id=${id}`).length) return null; // Another process got here first.
  const spec = JSON.parse(plan.spec), notes: string[] = [];
  const repository = store.directory.project(String(plan.project_id))?.full_name ?? String(plan.project_id);
  const windowMs = Number.isSafeInteger(spec.parameters?.window_ms) ? Number(spec.parameters.window_ms) : 86400000;
  const timer: Json = { name: `${spec.name}（${repository}）`.slice(0, 100), prompt: prompt(repository, windowMs), timezone: spec.timezone, enabled: plan.state === 'active' };
  if (spec.cron) timer.cron = spec.cron;
  else {
    // A chat timer runs at least five minutes apart, in whole minutes, and counts its interval from now.
    const minutes = Math.max(5, Math.ceil(Number(spec.interval_ms) / minute));
    if (minutes * minute !== spec.interval_ms) notes.push('interval_rounded');
    timer.interval_minutes = minutes;
  }
  if (spec.end_at !== undefined) notes.push('end_at_not_carried');
  let outcome = 'migrated', reason: string | null = null, chat: Row | undefined, created: Row | undefined;
  if (plan.state === 'deleted' || plan.state === 'expired') { outcome = 'skipped'; reason = 'plan_' + plan.state; }
  else try {
    // The destination registration names the chat; its registrant owns a private chat's timer.
    const registration = (await channelGet(store, 'SELECT * FROM channel_outbox WHERE id=?', spec.destination_id));
    if (!registration) fail(404, 'schedule_destination_unavailable');
    const payload = store.secrets.open(registration!.payload, 'channel-outbox:' + registration!.id), protection = (payload.protection ?? {}) as Json;
    const event = payload.event as Json;
    chat = (await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?', String(protection.chat_id ?? '')))
      ?? (await channelGet(store, 'SELECT * FROM channel_chats WHERE app_id=? AND installation_tenant=? AND chat_id=?', String(event?.app_id ?? ''), String(event?.installation_tenant ?? ''), String(event?.chat_id ?? '')));
    if (!chat) fail(404, 'channel_chat_not_found');
    const p2p = chat!.chat_type === 'p2p', by = String(p2p ? protection.principal_id : plan.owner_id);
    if (p2p && !(await channelGet(store, 'SELECT 1 FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat!.id, by))) fail(409, 'channel_schedule_owner_unavailable');
    if (!p2p && !(await channelGet(store, 'SELECT 1 FROM channel_service_bindings WHERE chat_id=?', chat!.id))) fail(409, 'channel_service_binding_missing');
    // The timer commits before the plan's report, in a transaction of its own: its id derives from the plan, so a start
    // that stopped between the two finds the same timer again instead of making a second one.
    created = await channels.schedules.adopt(chat!, by, timer, digest('daily-report:' + id).slice(0, 48));
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    outcome = 'failed'; reason = error.code;
  }
  return store.pg.transaction(sql => record(sql, service, id, outcome, reason, chat ?? null, created ?? null, { timer, notes }));
}
