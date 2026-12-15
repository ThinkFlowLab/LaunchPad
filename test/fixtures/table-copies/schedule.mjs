// The schedule and notification tables that moved to PostgreSQL without a SQLite copy (design/postgresql W7), as their
// SQLite tables had them, for tests written against those tables: copyGet/copyAll read them and `seed` writes them through
// TEMP tables (identity-copies.mjs). Their values are the same in both (milliseconds, JSON text). Plans keep a real copy
// (src/schedules/copies.ts), which `seed` writes as any mirrored table.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  // The column names are the first word of each definition, table constraints left out; quoted, as `authorization` is
  // reserved in PostgreSQL.
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => `"${column.split(/\s+/)[0]}"`).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const scheduleCopies = {
  notification_subscriptions: copy('notification_subscriptions', `id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,spec TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT,event_cursor INTEGER NOT NULL,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL`, 'id'),
  schedule_occurrences: copy('schedule_occurrences', `id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,logical_key TEXT NOT NULL,logical_at INTEGER NOT NULL,scheduled_at INTEGER NOT NULL,source TEXT NOT NULL,
    snapshot TEXT NOT NULL,authorization TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL,reason TEXT,result TEXT,
    lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER,finished_at INTEGER,UNIQUE(schedule_id,logical_key)`, 'id'),
  schedule_business_runs: copy('schedule_business_runs', `id TEXT PRIMARY KEY,occurrence_id TEXT NOT NULL UNIQUE,workflow TEXT NOT NULL,
    category TEXT NOT NULL,state TEXT NOT NULL,result TEXT,created_at INTEGER NOT NULL`, 'id'),
  schedule_events: copy('schedule_events', `sequence INTEGER PRIMARY KEY,event_key TEXT NOT NULL UNIQUE,project_id TEXT NOT NULL,type TEXT NOT NULL,
    incident TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL`, 'sequence'),
  notification_outbox: copy('notification_outbox', `id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,destination_id TEXT NOT NULL,
    schedule_id TEXT,occurrence_id TEXT,subscription_id TEXT,subscription_revision INTEGER,actor_id TEXT NOT NULL,authorization TEXT NOT NULL,
    logical_key TEXT NOT NULL UNIQUE,incident TEXT NOT NULL,parent_id TEXT,payload TEXT NOT NULL,state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,manual_retries INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,remote_message_id TEXT,created_at INTEGER NOT NULL,sent_at INTEGER`, 'id'),
  notification_attempts: copy('notification_attempts', `id INTEGER PRIMARY KEY,outbox_id TEXT NOT NULL,attempt INTEGER NOT NULL,worker TEXT NOT NULL,
    state TEXT NOT NULL,error TEXT,started_at INTEGER NOT NULL,finished_at INTEGER,authorization TEXT NOT NULL DEFAULT '{}',UNIQUE(outbox_id,attempt)`, 'id'),
  schedule_operations: copy('schedule_operations', 'effect_key TEXT PRIMARY KEY,project_id TEXT NOT NULL,result TEXT NOT NULL', 'effect_key'),
  schedule_audit: copy('schedule_audit', `id INTEGER PRIMARY KEY,project_id TEXT NOT NULL,resource_id TEXT NOT NULL,initiator TEXT NOT NULL,
    actor_id TEXT NOT NULL,authorization_revision INTEGER NOT NULL,revision INTEGER NOT NULL,source TEXT NOT NULL,action TEXT NOT NULL,
    detail TEXT NOT NULL,created_at INTEGER NOT NULL`, 'id'),
  schedule_budgets: copy('schedule_budgets', `scope TEXT NOT NULL,scope_id TEXT NOT NULL,category TEXT NOT NULL,limits TEXT NOT NULL,
    PRIMARY KEY(scope,scope_id,category)`, 'scope,scope_id,category'),
  schedule_usage: copy('schedule_usage', `scope TEXT NOT NULL,scope_id TEXT NOT NULL,category TEXT NOT NULL,day INTEGER NOT NULL,
    runs INTEGER NOT NULL DEFAULT 0,model_calls INTEGER NOT NULL DEFAULT 0,cost_micros INTEGER NOT NULL DEFAULT 0,
    notifications INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,scope_id,category,day)`, 'scope,scope_id,category,day'),
  schedule_notification_slots: copy('schedule_notification_slots', `scope TEXT NOT NULL,scope_id TEXT NOT NULL,minute INTEGER NOT NULL,
    used INTEGER NOT NULL,PRIMARY KEY(scope,scope_id,minute)`, 'scope,scope_id,minute'),
  notification_channel_limits: copy('notification_channel_limits', 'connector_id TEXT PRIMARY KEY,next_at INTEGER NOT NULL', 'connector_id'),
  schedule_migrations: copy('schedule_migrations', `schedule_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,plan_name TEXT NOT NULL,
    plan_state TEXT NOT NULL,destination_id TEXT,chat_id TEXT,chat_type TEXT,channel_schedule_id TEXT,
    outcome TEXT NOT NULL CHECK(outcome IN ('migrated','failed','skipped')),reason TEXT,detail TEXT NOT NULL,created_at INTEGER NOT NULL`, 'schedule_id'),
};
