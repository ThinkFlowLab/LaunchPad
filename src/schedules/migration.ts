import type { Row } from '../storage/database.js';
import { digest, fail, HttpError, type Json } from '../core/security.js';
import type { ScheduleService } from './service.js';
import type { Queryable } from '../db/database.js';
import { channelGet } from '../channels/repo.js';
import { CHANNEL_EVENT_LIMITS, CHANNEL_EVENT_TYPE_SET } from '../channels/event-catalog.js';
import { notificationSubscriptionConsumerId } from '../events/feed.js';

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

/**
 * #310 (Phase 3): idempotently migrates legacy `notification_subscriptions` rows into the unified
 * `channel_event_subscriptions` table (`delivery_mode = 'direct_template'`), preserving each row's exact `id`,
 * `revision`, `state`, `reason`, `destination_id`, quiet/aggregate timing, and `event_feed_cursors` position
 * so existing `notification_outbox` rows, `parent_id` recovery links, and `unknown` manual retries remain 100%
 * intact with zero lost subscriptions and zero duplicate deliveries.
 *
 * Mirrors #1027 `migrateDailyReports`: each legacy row gets one report entry in `notification_subscription_migrations`,
 * runs at startup without repeating itself, exempts migrated rows from the 30-per-chat creation limit, and isolates
 * single-row faults so one corrupt record never blocks migrating the rest or starting the control plane.
 */
export async function migrateNotificationSubscriptions(service: ScheduleService): Promise<Row[]> {
  const { store } = service;
  const report: Row[] = [];
  const candidates = await store.pg.sql`SELECT id FROM notification_subscriptions ns
    WHERE NOT EXISTS (SELECT 1 FROM notification_subscription_migrations m WHERE m.subscription_id = ns.id)
    ORDER BY created_at ASC, id ASC`;
  for (const { id } of candidates) {
    let row: Row | null = null;
    try {
      row = await migrateOneNotificationSubscription(service, String(id));
    } catch (error) {
      try {
        row = await store.pg.transaction(sql =>
          recordNotificationMigration(sql, service, String(id), 'failed', 'migration_step_failed', null, null, {
            error: error instanceof Error ? error.message.slice(0, 500) : String(error),
          }),
        );
      } catch (again) {
        console.error(`[schedules] notification subscription ${id}: migration could not be recorded:`, again);
      }
    }
    if (row) report.push(row);
  }
  return report;
}

async function recordNotificationMigration(
  sql: Queryable,
  service: ScheduleService,
  id: string,
  outcome: 'migrated' | 'failed' | 'skipped',
  reason: string | null,
  chat: Row | null,
  unifiedId: string | null,
  extra: Json = {},
): Promise<Row | null> {
  const [legacy] = await sql`SELECT * FROM notification_subscriptions WHERE id=${id} FOR UPDATE`;
  if (!legacy || (await sql`SELECT 1 FROM notification_subscription_migrations WHERE subscription_id=${id}`).length) return null;
  const now = service.clock();
  let spec: Json = {};
  try { spec = JSON.parse(String(legacy.spec)); } catch { /* malformed spec still gets a report row */ }
  const detail = {
    ...extra,
    source_revision: Number(legacy.revision ?? 1),
    source_reason: legacy.reason ?? null,
    principal_id: legacy.principal_id,
    event_cursor: Number(legacy.event_cursor ?? 0),
  };
  const [row] = await sql`INSERT INTO notification_subscription_migrations
      (subscription_id, project_id, subscription_name, source_state, destination_id, chat_id, chat_type,
       unified_subscription_id, outcome, reason, detail, created_at)
    VALUES (
      ${id},
      ${String(legacy.project_id)},
      ${String(spec.name ?? id).slice(0, 100)},
      ${String(legacy.state)},
      ${typeof spec.destination_id === 'string' ? spec.destination_id : null},
      ${chat?.id ? String(chat.id) : null},
      ${chat?.chat_type ? String(chat.chat_type) : null},
      ${unifiedId},
      ${outcome},
      ${reason},
      ${JSON.stringify(detail)},
      ${now}
    )
    ON CONFLICT (subscription_id) DO NOTHING
    RETURNING *`;
  if (!row) return null;
  await service.audit(
    sql,
    { ...legacy, actor_id: legacy.principal_id },
    'migration.notification_subscription.' + outcome,
    null,
    'migration:310',
    { unified_subscription_id: unifiedId, chat_id: chat?.id ?? null, reason },
  );
  return row;
}

async function migrateOneNotificationSubscription(service: ScheduleService, id: string): Promise<Row | null> {
  const { store } = service;
  const [legacy] = await store.pg.sql`SELECT * FROM notification_subscriptions WHERE id=${id}`;
  if (!legacy || (await store.pg.sql`SELECT 1 FROM notification_subscription_migrations WHERE subscription_id=${id}`).length) {
    return null;
  }

  const spec = JSON.parse(String(legacy.spec)) as Json;
  if (legacy.state === 'deleted') {
    return store.pg.transaction(sql =>
      recordNotificationMigration(sql, service, id, 'skipped', 'subscription_deleted', null, null),
    );
  }

  let chat: Row | undefined;
  let ownerId: string | null = null;
  let failureReason: string | null = null;
  const destinationId = typeof spec.destination_id === 'string' ? spec.destination_id : '';
  try {
    const registration = destinationId ? await channelGet(store, 'SELECT * FROM channel_outbox WHERE id=?', destinationId) : undefined;
    if (!registration) fail(404, 'schedule_destination_unavailable');
    const payload = store.secrets.open(registration!.payload, 'channel-outbox:' + registration!.id);
    const protection = (payload.protection ?? {}) as Json;
    const event = (payload.event ?? {}) as Json;
    chat = (await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?', String(protection.chat_id ?? '')))
      ?? (await channelGet(
        store,
        'SELECT * FROM channel_chats WHERE app_id=? AND installation_tenant=? AND chat_id=?',
        String(event.app_id ?? ''),
        String(event.installation_tenant ?? ''),
        String(event.chat_id ?? ''),
      ));
    if (!chat) fail(404, 'channel_chat_not_found');
    if (chat!.chat_type === 'p2p') {
      ownerId = String(protection.principal_id ?? legacy.principal_id);
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    failureReason = error.code;
  }

  if (failureReason || !chat) {
    return store.pg.transaction(sql =>
      recordNotificationMigration(sql, service, id, 'failed', failureReason ?? 'channel_chat_not_found', null, null),
    );
  }

  const projects = Array.isArray(spec.projects) && spec.projects.length
    ? [...new Set(spec.projects.map(String))]
    : [String(legacy.project_id)];
  const rawEvents = Array.isArray(spec.events) ? spec.events.map(String) : [];
  const events = [...new Set(rawEvents.filter(e => CHANNEL_EVENT_TYPE_SET.has(e)))];
  const state = legacy.state === 'active' && events.length > 0 ? 'active' : 'paused';
  const reason = state === 'active' ? null : (legacy.reason ? String(legacy.reason) : (events.length === 0 ? 'no_supported_events' : 'user_paused'));
  const timezone = typeof spec.timezone === 'string' && spec.timezone.trim() ? spec.timezone.trim().slice(0, 64) : 'Asia/Shanghai';
  const aggregateMs = Number.isSafeInteger(Number(spec.aggregate_ms))
    ? Math.max(0, Math.min(Number(spec.aggregate_ms), CHANNEL_EVENT_LIMITS.max_aggregate_ms_direct))
    : 0;
  const quietStart = typeof spec.quiet_start === 'string' && spec.quiet_start.trim() ? spec.quiet_start.trim() : null;
  const quietEnd = typeof spec.quiet_end === 'string' && spec.quiet_end.trim() ? spec.quiet_end.trim() : null;
  const sealedPrompt = store.secrets.seal({ prompt: '' }, 'channel-event-sub:' + id);
  const name = String(spec.name ?? id).trim().slice(0, CHANNEL_EVENT_LIMITS.max_name_length) || id;
  const revision = Math.max(1, Number(legacy.revision ?? 1));
  const createdAt = Number(legacy.created_at ?? service.clock());
  const updatedAt = Number(legacy.updated_at ?? createdAt);
  const kind = chat.chat_type === 'p2p' ? 'personal' : 'group';
  const cursorSeq = Math.max(0, Number(legacy.event_cursor ?? 0));

  const reportRow = await store.pg.transaction(async sql => {
    const [lockedLegacy] = await sql`SELECT * FROM notification_subscriptions WHERE id=${id} FOR UPDATE`;
    if (!lockedLegacy || (await sql`SELECT 1 FROM notification_subscription_migrations WHERE subscription_id=${id}`).length) {
      return null;
    }
    await sql`INSERT INTO channel_event_subscriptions
        (id, chat_id, kind, owner_id, created_by, name, delivery_mode, destination_id, prompt, filter_script,
         projects, events, filters, has_semantic_filter, timezone, aggregate_ms, cooldown_ms,
         quiet_start, quiet_end, quiet_policy, max_triggers_per_day, max_script_error_escalations_per_day,
         write_policy, state, reason, revision, conversation_id, last_triggered_at, created_at, updated_at)
      VALUES (
        ${id}, ${String(chat!.id)}, ${kind}, ${ownerId}, ${String(legacy.principal_id)},
        ${name}, 'direct_template', ${destinationId}, ${sealedPrompt}, ${null},
        ${JSON.stringify(projects)}, ${JSON.stringify(events)}, '{}', 0,
        ${timezone}, ${aggregateMs}, 0,
        ${quietStart}, ${quietEnd}, 'defer', ${CHANNEL_EVENT_LIMITS.default_triggers_per_day_direct},
        ${CHANNEL_EVENT_LIMITS.default_script_error_escalations_per_day},
        'read_only', ${state}, ${reason}, ${revision}, ${null}, ${null}, ${createdAt}, ${updatedAt}
      )
      ON CONFLICT (id) DO NOTHING`;

    // Preserve the subscription's exact unified feed cursor so zero events are missed or re-sent.
    await sql`INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
      VALUES (${notificationSubscriptionConsumerId(id)}, ${cursorSeq}, ${service.clock()})
      ON CONFLICT (consumer_id) DO NOTHING`;

    return recordNotificationMigration(sql, service, id, 'migrated', null, chat!, id, {
      events,
      projects,
      delivery_mode: 'direct_template',
    });
  });

  if (reportRow) {
    store.audit(String(legacy.principal_id), 'channel.event_subscription.migrated', id, String(chat.id));
  }
  return reportRow;
}
