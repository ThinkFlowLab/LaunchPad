// The event intake tables (design/postgresql W5) as their SQLite tables had them, for tests written against those
// tables: copyGet/copyAll read them and `seed` writes them through TEMP tables (identity-copies.mjs). Times come back as
// ISO text, flags as 0/1; the inbox's lease and a delivery's arrival order are PostgreSQL's own columns.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

const copy = (table, columns, order) => ({
  columns,
  // The column names are the first word of each definition, table constraints left out.
  read: async pg => mirrorRows(await pg.unsafe(`SELECT ${columns.split(/,(?![^()]*\))/).map(column => column.trim())
    .filter(column => !/^(PRIMARY|UNIQUE)\b/.test(column)).map(column => column.split(/\s+/)[0]).join(',')} FROM ${table} ORDER BY ${order}`)),
});

export const eventIntakeCopies = {
  processed_deliveries: copy('processed_deliveries', 'account_id TEXT NOT NULL,endpoint_id TEXT NOT NULL,delivery_id TEXT NOT NULL,PRIMARY KEY(account_id,endpoint_id,delivery_id)',
    'account_id,endpoint_id,delivery_id'),
  webhook_inbox: copy('webhook_inbox', `seq INTEGER PRIMARY KEY,delivery_record_id TEXT NOT NULL UNIQUE,queue_key TEXT NOT NULL,account_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,repository_id TEXT,delivery_id TEXT NOT NULL,event TEXT NOT NULL,action TEXT NOT NULL DEFAULT '',state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,last_error TEXT,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL`, 'seq'),
  event_subscriptions: copy('event_subscriptions', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,task_id TEXT NOT NULL,thread_key TEXT,object_type TEXT,
    object_number INTEGER,events TEXT NOT NULL,hints TEXT NOT NULL DEFAULT '{}',note TEXT NOT NULL DEFAULT '',state TEXT NOT NULL DEFAULT 'active',
    timeout_at INTEGER NOT NULL,wake_reason TEXT,matched_delivery_id TEXT,matched_event TEXT,matched_summary TEXT,created_by TEXT NOT NULL DEFAULT 'agent',
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL,resolved_at TEXT`, 'seq'),
};
