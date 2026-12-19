// The identity tables as their SQLite copies had them (epoch milliseconds, 0/1, JSON text), for tests written against
// those copies. The tables live in PostgreSQL only (design/postgresql W1); a test still reads or seeds them with its old
// SQL, which runs in a test-only in-memory database loaded from PostgreSQL for each read or seed.
//
//   const grant = copyGet(h.store, 'SELECT * FROM scoped_grants WHERE id=?', id);
//   const rows = copyAll(h.store, 'SELECT c.id FROM channel_chats c JOIN external_identities e ON ...');
//
// They read synchronously, as the copies could be read: a worker queries PostgreSQL while the caller waits, so they
// see what committed, never an open transaction's writes.
// `seed` (store.mjs) writes through the same copies, reading them in the caller's transaction.
//
// The other domains' table definitions and PostgreSQL reads live in table-copies/. Their order here matters
// when store.mjs seeds rows that reference one another.
import { DatabaseSync } from 'node:sqlite';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { taskCopies } from './table-copies/task.mjs';
import { deliveryCopies } from './table-copies/delivery.mjs';
import { roleRuntimeCopies } from './table-copies/role-runtime.mjs';
import { managementCopies } from './table-copies/management.mjs';
import { eventIntakeCopies } from './table-copies/event-intake.mjs';
import { projectConfigurationCopies } from './table-copies/project-configuration.mjs';
import { projectOperationsCopies } from './table-copies/project-operations.mjs';
import { scheduleCopies } from './table-copies/schedule.mjs';
import { auditCopies } from './table-copies/audit.mjs';
import { boardCopies } from './table-copies/board.mjs';
import { roleConfigurationCopies } from './table-copies/role-configuration.mjs';
import { oldShape as mirrorRows } from '../../dist/db/old-sql.js';
import { clusterCopies } from './table-copies/cluster.mjs';
import { automationCopies } from './table-copies/automation.mjs';
import { projectReadCopies } from './table-copies/project-read.mjs';
import { unreadCopies } from './table-copies/unread.mjs';

const ms = column => `floor(extract(epoch FROM ${column}) * 1000)::bigint`;

/** Each copy: its old SQLite columns (without foreign keys) and the PostgreSQL query that fills it in the old shape. */
export const identityCopies = {
  // First: the accounts are the parents of the copies below and of `repositories`, the parent of the tasks, models and
  // deliveries (store.mjs writes in this order).
  ...projectReadCopies,
  ...unreadCopies,
  settings: {
    columns: 'key TEXT PRIMARY KEY, value TEXT NOT NULL',
    read: pg => pg`SELECT key, value::text AS value FROM settings ORDER BY key`,
  },
  users: {
    columns: `id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('super_admin','project_admin')), active INTEGER NOT NULL DEFAULT 1`,
    read: pg => pg`SELECT id, username, password_hash, role, active FROM users ORDER BY id`,
  },
  sessions: {
    columns: 'token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL, tenant_id TEXT, identity_id TEXT',
    read: pg => pg.unsafe(`SELECT token_hash, user_id, csrf, ${ms('expires_at')} AS expires_at, tenant_id, identity_id FROM sessions ORDER BY token_hash`),
  },
  tenants: {
    columns: 'id TEXT PRIMARY KEY, github_host TEXT NOT NULL, github_account_id TEXT NOT NULL, display_name TEXT NOT NULL, UNIQUE(github_host,github_account_id)',
    read: pg => pg`SELECT id, github_host, github_account_id, display_name FROM tenants ORDER BY id`,
  },
  // Each project's `repositories.tenant_id`.
  identity_projects: {
    columns: 'project_id TEXT PRIMARY KEY, tenant_id TEXT',
    read: pg => pg`SELECT id AS project_id, tenant_id FROM repositories ORDER BY id`,
  },
  principals: {
    columns: `id TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT UNIQUE, authorization_revision INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1, project_id TEXT, tenant_id TEXT, maintenance TEXT`,
    read: pg => pg`SELECT id, kind, user_id, authorization_revision, active, project_id, tenant_id, maintenance FROM principals ORDER BY id`,
  },
  // A manual delegation's missing verification time was 0.
  scoped_grants: {
    columns: `id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, tenant_id TEXT, project_id TEXT, scope TEXT NOT NULL, role TEXT NOT NULL,
      capabilities TEXT NOT NULL, source TEXT NOT NULL, grantor_id TEXT, policy TEXT NOT NULL, evidence TEXT NOT NULL, verified_at INTEGER NOT NULL,
      expires_at INTEGER, revoked_at INTEGER, installation_ref TEXT, installation_revision INTEGER`,
    read: pg => pg.unsafe(`SELECT id, principal_id, tenant_id, project_id, scope, role, capabilities, source, grantor_id, policy, evidence,
      COALESCE(${ms('verified_at')}, 0) AS verified_at, ${ms('expires_at')} AS expires_at, ${ms('revoked_at')} AS revoked_at, installation_ref,
      installation_revision FROM scoped_grants ORDER BY id`),
  },
  external_identities: {
    columns: `id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, provider TEXT NOT NULL, host TEXT NOT NULL, connector TEXT NOT NULL,
      external_tenant TEXT NOT NULL, external_actor TEXT NOT NULL, display_name TEXT NOT NULL, credentials TEXT, status TEXT NOT NULL,
      verified_at INTEGER NOT NULL, expires_at INTEGER, refresh_expires_at INTEGER, verification_issues TEXT,
      UNIQUE(provider,host,connector,external_tenant,external_actor)`,
    read: pg => pg.unsafe(`SELECT id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, credentials, status,
      ${ms('verified_at')} AS verified_at, ${ms('expires_at')} AS expires_at, ${ms('refresh_expires_at')} AS refresh_expires_at, verification_issues
      FROM external_identities ORDER BY id`),
  },
  project_admin_assignments: {
    columns: 'user_id TEXT NOT NULL, repository_id TEXT NOT NULL, PRIMARY KEY(user_id,repository_id)',
    read: pg => pg`SELECT user_id, repository_id FROM project_admin_assignments ORDER BY user_id, repository_id`,
  },
  project_admin_organizations: {
    columns: 'user_id TEXT NOT NULL, owner_id TEXT NOT NULL, PRIMARY KEY(user_id,owner_id)',
    read: pg => pg`SELECT user_id, owner_id FROM project_admin_organizations ORDER BY user_id, owner_id`,
  },
  // The GitHub member caches; a missing retry wait was 0.
  github_installation_member_cache: {
    columns: `installation_ref TEXT PRIMARY KEY, target_id TEXT NOT NULL, target_type TEXT NOT NULL, repository_selection TEXT NOT NULL,
      installation_revision INTEGER NOT NULL DEFAULT 0, owners_etag TEXT, owners_uncertain TEXT, synced_at INTEGER, checked_at INTEGER,
      dirty INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_retry_at INTEGER NOT NULL DEFAULT 0`,
    read: pg => pg.unsafe(`SELECT installation_ref, target_id, target_type, repository_selection, installation_revision, owners_etag, owners_uncertain,
      ${ms('synced_at')} AS synced_at, ${ms('checked_at')} AS checked_at, dirty, failures, last_error, COALESCE(${ms('next_retry_at')}, 0) AS next_retry_at
      FROM github_installation_member_cache ORDER BY installation_ref`),
  },
  github_installation_owners: {
    columns: 'installation_ref TEXT NOT NULL, github_user_id TEXT NOT NULL, login TEXT NOT NULL, PRIMARY KEY(installation_ref,github_user_id)',
    read: pg => pg`SELECT installation_ref, github_user_id, login FROM github_installation_owners ORDER BY installation_ref, github_user_id`,
  },
  github_repository_member_cache: {
    columns: `installation_ref TEXT NOT NULL, repository_id TEXT NOT NULL, owner_id TEXT NOT NULL, full_name TEXT NOT NULL, tier TEXT NOT NULL,
      in_installation INTEGER NOT NULL DEFAULT 1, private INTEGER NOT NULL DEFAULT 1, sync_mode TEXT NOT NULL DEFAULT 'collaborators', etag TEXT,
      assignees_etag TEXT, synced_at INTEGER, checked_at INTEGER, dirty INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      next_retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(installation_ref,repository_id)`,
    read: pg => pg.unsafe(`SELECT installation_ref, repository_id, owner_id, full_name, tier, in_installation, private, sync_mode, etag, assignees_etag,
      ${ms('synced_at')} AS synced_at, ${ms('checked_at')} AS checked_at, dirty, failures, last_error, COALESCE(${ms('next_retry_at')}, 0) AS next_retry_at
      FROM github_repository_member_cache ORDER BY installation_ref, repository_id`),
  },
  github_repository_collaborators: {
    columns: `installation_ref TEXT NOT NULL, repository_id TEXT NOT NULL, github_user_id TEXT NOT NULL, login TEXT NOT NULL, role TEXT NOT NULL,
      role_etag TEXT, source TEXT NOT NULL DEFAULT 'collaborators', PRIMARY KEY(installation_ref,repository_id,github_user_id)`,
    read: pg => pg`SELECT installation_ref, repository_id, github_user_id, login, role, role_etag, source FROM github_repository_collaborators
      ORDER BY installation_ref, repository_id, github_user_id`,
  },
  github_repository_assignees: {
    columns: 'installation_ref TEXT NOT NULL, repository_id TEXT NOT NULL, github_user_id TEXT NOT NULL, login TEXT NOT NULL, PRIMARY KEY(installation_ref,repository_id,github_user_id)',
    read: pg => pg`SELECT installation_ref, repository_id, github_user_id, login FROM github_repository_assignees ORDER BY installation_ref, repository_id, github_user_id`,
  },
  // An account's webhook entries (W11c), ordered by creation as the old copy's rowid was.
  endpoints: {
    columns: 'id TEXT, account_id TEXT NOT NULL, secret TEXT NOT NULL, PRIMARY KEY(id)',
    read: pg => pg`SELECT id, account_id, secret FROM endpoints ORDER BY created_at, id`,
  },
  // Whom each account acts as on GitHub (W11e2), its time as the old copy's ISO text.
  github_actors: {
    columns: 'account_id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, login TEXT NOT NULL, updated_at TEXT NOT NULL',
    read: async pg => mirrorRows(await pg`SELECT account_id, actor_id, login, updated_at FROM github_actors ORDER BY account_id`),
  },
  ...taskCopies,
  ...deliveryCopies,
  ...roleRuntimeCopies,
  ...managementCopies,
  ...eventIntakeCopies,
  ...projectConfigurationCopies,
  ...projectOperationsCopies,
  ...scheduleCopies,
  ...auditCopies,
  ...boardCopies,
  ...roleConfigurationCopies,
  ...clusterCopies,
  ...automationCopies,
};

/** The copies `sql` names, matched once via token extraction instead of compiling hundreds of RegExps per call. */
const copyTableOrder = Object.keys(identityCopies);
export const copiesIn = sql => {
  const tokens = new Set(sql.toLowerCase().match(/[a-z0-9_]+/g));
  return copyTableOrder.filter(table => tokens.has(table));
};

// A PostgreSQL value as the old SQLite column held it.
const old = value => value === null || value === undefined ? null : typeof value === 'boolean' ? (value ? 1 : 0)
  : typeof value === 'object' && !(value instanceof Uint8Array) ? JSON.stringify(value) : value;
/** A PostgreSQL row of a copy's query as the old SQLite row. */
export const oldRow = row => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, old(value)]));
/** The rows of `tables` in the old shape, read from PostgreSQL in one snapshot (in `pg`'s transaction). */
export const readCopies = (pg, tables) => Promise.all(tables.map(async table => [table, (await identityCopies[table].read(pg)).map(oldRow)]));

/** The rows of `tables` in the old shape, read in the caller's PostgreSQL transaction or a snapshot of their own. */
export async function loadCopies(store, tables) {
  if (!tables.length) return new Map();
  // A single-table read outside an active transaction is already a consistent snapshot without BEGIN/COMMIT round-trips.
  if (!store.pg.inTransaction && tables.length === 1) return new Map(await readCopies(store.pg.sql, tables));
  return new Map(await store.pg.transaction(pg => readCopies(pg, tables), { isolation: 'repeatable read', readOnly: true }));
}

// The PostgreSQL database of each store a fixture opened (openStore registers it).
const urls = new WeakMap();
export const registerStoreDatabase = (store, url) => urls.set(store, url);
let worker;
/** loadCopies, synchronously: the worker reads what committed while this thread waits for its answer. */
export function loadCopiesNow(store, tables) {
  if (!tables.length) return new Map();
  const url = urls.get(store);
  if (!url) throw new Error('identity copies: the store was not opened by test/fixtures/store.mjs');
  if (!worker) { worker = new Worker(new URL('./identity-copies-worker.mjs', import.meta.url)); worker.unref(); }
  const { port1, port2 } = new MessageChannel(), done = new Int32Array(new SharedArrayBuffer(4));
  worker.postMessage({ url, tables, port: port2, done }, [port2]);
  const waited = Atomics.wait(done, 0, 0, 30_000);
  const answer = receiveMessageOnPort(port1)?.message;
  port1.close();
  if (waited === 'timed-out' || !answer) throw new Error('identity copies: PostgreSQL did not answer within 30 s');
  if (answer.error) throw new Error('identity copies: ' + answer.error);
  return new Map(answer.rows);
}

/**
 * Runs `fn` synchronously in a test-only in-memory SQLite database populated from `loaded`. `fn` may change them; the
 * rows they held before and after are returned next to its result, for `seed` to write back what changed.
 */
export function withCopies(loaded, fn, trackChanges = true) {
  const db = new DatabaseSync(':memory:');
  try {
    for (const [table, rows] of loaded) {
      db.exec(`CREATE TABLE "${table}"(${identityCopies[table].columns})`);
      if (!rows.length) continue;
      const columns = Object.keys(rows[0]), insert = db.prepare(`INSERT INTO "${table}"(${columns.map(column => `"${column}"`).join(',')})
        VALUES(${columns.map(() => '?').join(',')})`);
      for (const row of rows) insert.run(...columns.map(column => row[column]));
    }
    if (!trackChanges) return { result: fn(db) };
    const rows = () => new Map([...loaded.keys()].map(table => [table, db.prepare(`SELECT * FROM "${table}"`).all()]));
    const before = rows(), result = fn(db);
    return { result, before, after: rows() };
  } finally { db.close(); }
}

/** The first row `sql` reads, with the identity tables it names read from PostgreSQL in their old shapes. */
export function copyGet(store, sql, ...params) {
  return withCopies(loadCopiesNow(store, copiesIn(sql)), db => db.prepare(sql).get(...params), false).result;
}
/** Every row `sql` reads, as copyGet. */
export function copyAll(store, sql, ...params) {
  return withCopies(loadCopiesNow(store, copiesIn(sql)), db => db.prepare(sql).all(...params), false).result;
}
/** copyAll and copyGet once the audit rows the store writes in the background (Store.audit outside a transaction) are written. */
export async function auditAll(store, sql, ...params) { await store.auditWritten(); return copyAll(store, sql, ...params); }
export async function auditGet(store, sql, ...params) { await store.auditWritten(); return copyGet(store, sql, ...params); }
