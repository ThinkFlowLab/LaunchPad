import { threadKey } from '../../dist/dispatch/threads.js';
import { messagesChanged } from '../../dist/management/repo.js';
import { channelSourcesChanged, channelTables, loadChannelCredentials } from '../../dist/channels/repo.js';
import { credentialView } from '../../dist/core/credential-view.js';
import { pgText } from '../../dist/db/old-sql.js';
import { modelCatalog } from '../../dist/models/catalog.js';
import { clusterView } from '../../dist/cluster/view.js';
import { sshTargetView } from '../../dist/projects/ssh-view.js';
import { serviceRoleDirectory } from '../../dist/service-roles/view.js';
// A Store for tests (src/storage/database.ts). Every store gets a PostgreSQL database cloned from the run's template:
//
//   const store = await openStore(':memory:', key);   // a fresh database, dropped when the store closes
//   const store = await openStore(path, key);         // reopening the same path later reaches the same database,
//                                                     // as a restarted control plane does
//
// Under the test runner, stores a test leaves open are closed after the last test of the file, so a forgotten close()
// never keeps the process alive through its PostgreSQL connections. A plain script (a live probe) closes its own
// stores: importing node:test there would turn it into a test file. The database of a file store stays while its file's
// directory does; once a test removed that directory, the next new database drops it (dropOrphans), and whatever is
// left goes when the test set ends (test/framework/test-sets.mjs drops them by prefix).
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { Store } from '../../dist/storage/database.js';
import { guardStates } from '../../dist/tasks/guard-state.js';
import { loadBuiltinSkillCatalog } from '../../dist/roles/skill-library.js';
import { Database } from '../../dist/db/database.js';
import { importTime } from '../../dist/db/import/convert.js';
import { grantDelegations, raiseRevisions } from '../../dist/identity/records.js';
import { deleteUser } from '../../dist/identity/users.js';
import { oldRow } from '../../dist/tasks/repo/shape.js';
import { taskChanged, taskCreated } from '../../dist/tasks/repo/tasks.js';
import { traceOperation, tracePublication } from '../../dist/tasks/trace.js';
import { closeTestDatabasePools, testDatabase } from './postgres.mjs';
import { copiesIn, identityCopies, loadCopies, registerStoreDatabase, withCopies } from './identity-copies.mjs';

const files = new Map(), open = new Set(), openPaths = new Map();
// The releases of closed file stores still finishing (their pools write the last audit rows and index entries), by path:
// a reopen waits for them, as a restarted control plane starts after the old process ended.
const releasing = new Map();

// Each clone of the template is about 20 MB, and a test set may run hundreds of tests that each open a file store in a
// directory of their own and remove it when they end. Keeping all those databases until the set ends filled the test
// server's tmpfs with eight sets in parallel, so a file store's database goes once its directory is gone and no store
// still has it open: nothing can open that file again.
async function dropOrphans() {
  for (const [path, target] of files) {
    if (existsSync(dirname(path))) continue;
    // Wait for a synchronous store.close() whose directory was already removed so the released slot database can be
    // recycled immediately instead of racing into an overflow clone.
    const pending = releasing.get(path);
    if (pending?.size) await Promise.all([...pending]);
    if (openPaths.has(path)) continue;
    files.delete(path);
    await target.drop().catch(() => {});
  }
}
// postgres.js keeps a LISTEN connection alive with a real setInterval that only the real clearInterval ends; a store
// closed while a test mocks them leaves the interval behind and the test process never exits.
const realClearInterval = globalThis.clearInterval;
const warnMockedTimers = () => {
  if (globalThis.clearInterval !== realClearInterval) console.error('[test store] closed while setInterval/clearInterval are mocked: call t.mock.timers.reset() before the store closes, or this process never exits');
};

// Drain both forgotten stores and releases that a synchronous close() started but did not await.
export async function releaseTestStores() {
  for (const entry of [...open]) await entry.release();
}

if (process.env.NODE_TEST_CONTEXT || /\.test\.m?js$/.test(process.argv[1] ?? '')) {
  const { after } = await import('node:test');
  after(async () => {
    await releaseTestStores();
    await closeTestDatabasePools();
  });
}

/** `options` are the Store options other than the database (plus optional `poolMax`, default 4). */
export async function openStore(path, key, options = {}) {
  const { poolMax = 4, ...storeOptions } = options;
  if (path !== ':memory:') await Promise.all(releasing.get(path) ?? []);
  let target = path === ':memory:' ? null : files.get(path);
  if (!target) {
    await dropOrphans();
    target = await testDatabase(null);
    if (path !== ':memory:') files.set(path, target);
  }
  openPaths.set(path, (openPaths.get(path) ?? 0) + 1);
  let recorder = null;
  const database = new Database({ url: target.url, applicationName: 'bot-test', max: poolMax, log: () => {}, onStatement: (statement, parameters) => recorder?.(statement, parameters) });
  let store;
  const closed = () => { const left = openPaths.get(path) - 1; if (left) openPaths.set(path, left); else openPaths.delete(path); };
  try { store = await Store.open(path, key, { ...storeOptions, database }); }
  catch (error) { closed(); await database.close(); if (path === ':memory:') await target.drop(); throw error; }
  registerStoreDatabase(store, target.url);
  statementRecorders.set(store, fn => { recorder = fn; });
  // Closing the store also closes its pool, and drops the database of an in-memory store, which nothing can reopen.
  const close = store.close.bind(store), closeAsync = store.closeAsync.bind(store);
  // An in-memory drop can open a reset client. Keep the entry visible to file teardown until that drop finishes.
  let released;
  const entry = {
    release: () => released ??= (async () => {
      await closeAsync().catch(() => {});
      await database.close();
      closed();
      if (path === ':memory:') await target.drop();
    })().finally(() => open.delete(entry)),
  };
  open.add(entry);
  store.close = () => {
    warnMockedTimers(); close();
    const released = entry.release().catch(error => console.error('[test store] release failed:', error));
    if (path === ':memory:') return;
    const pending = releasing.get(path) ?? new Set();
    releasing.set(path, pending.add(released));
    void released.finally(() => { pending.delete(released); if (!pending.size && releasing.get(path) === pending) releasing.delete(path); });
  };
  store.closeAsync = async () => { warnMockedTimers(); await closeAsync(); await entry.release(); };
  return store;
}

const statementRecorders = new WeakMap();
/**
 * What `run` returns, and each PostgreSQL statement the store sent meanwhile (any caller's): `seen` holds their text,
 * `calls` the text with the parameters.
 */
export async function pgStatements(store, run) {
  const seen = [], calls = [], record = statementRecorders.get(store);
  record((statement, parameters) => { seen.push(statement); calls.push({ statement, parameters }); });
  try { return { result: await run(), seen, calls }; } finally { record(null); }
}

/**
 * The generic plan PostgreSQL makes for a statement, with sequential scans as the last resort: on a test's few rows the
 * planner would rather scan any table, so this shows whether the statement can reach its rows through an index.
 */
export async function pgPlan(store, statement, { bitmap = true } = {}) {
  return store.pg.transaction(async sql => {
    await sql`SET LOCAL enable_seqscan = off`;
    // A test table holds a handful of rows: a bitmap scan then sorts them more cheaply than an ordered index scan would
    // read them, which a full table would not. `bitmap: false` asks whether the index gives the order.
    if (!bitmap) await sql`SET LOCAL enable_bitmapscan = off`;
    return (await sql.unsafe(`EXPLAIN (GENERIC_PLAN) ${statement}`)).map(row => row['QUERY PLAN']).join('\n');
  });
}

/** Installs an old-format role definition as the control import would. */
export async function seedRoleHead(store, repositoryId, config) {
  return await seed(store, `INSERT INTO role_config_heads(repository_id,revision,follows_default,config) VALUES (?,?,?,?)
    ON CONFLICT(repository_id) DO UPDATE SET revision=excluded.revision,follows_default=excluded.follows_default,config=excluded.config`,
  repositoryId, config.revision ?? 0, Number(config.schema === 2 && !Array.isArray(config.roles)), JSON.stringify(config));
}

/**
 * Makes PostgreSQL refuse a write as a full disk or a crash would: a trigger `name` BEFORE `on` (e.g. 'INSERT ON
 * channel_messages') raising `message` while `when` holds. Returns its removal.
 */
export async function pgFault(store, name, on, message, when = 'true') {
  await store.pg.sql.unsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      IF ${when} THEN RAISE EXCEPTION '${message}'; END IF; RETURN NEW; END$$;
    CREATE TRIGGER ${name} BEFORE ${on} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  return () => store.pg.sql.unsafe(`DROP TRIGGER ${name} ON ${on.split(' ON ')[1]}; DROP FUNCTION ${name}()`);
}

/** The URL of the PostgreSQL database behind a file store opened earlier, for tests that read it directly. */
export function storeDatabaseUrl(path) { return files.get(path)?.url; }

/**
 * The URL of the PostgreSQL database a file store at `path` opens, created now if no store opened it yet. A test that
 * builds an SQLite file of an older version writes there the rows the import (src/db/import/) would have moved.
 */
export async function storeDatabase(path) {
  if (!files.has(path)) { await dropOrphans(); files.set(path, await testDatabase(null)); }
  return files.get(path).url;
}

// Test data for tables that moved to PostgreSQL. A test still writes them with SQL, as before the move:
//
//   await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
//
// The SQL runs in a test-only in-memory database. The rows it changes are then written to PostgreSQL. Values convert by the PostgreSQL column type; a
// time that is not one ('now', '') becomes the current time. Columns only PostgreSQL has keep their defaults. Copies whose
// PostgreSQL shape differs are mapped as the import maps them: `installed_repositories.hidden` becomes `repository_visibility`, a trust without a capability ceiling
// gets the level its development choice meant. What the identity writers do as explicit steps follows the rows a test
// writes (identityEffects): a user comes with its principal, a project with its owner's tenant, a manual delegation with
// its grant; `identity_projects` sets the project's `tenant_id`. The identity tables have no SQLite copy any more: the
// SQL runs on the TEMP copies of identity-copies.mjs, loaded in this seed's view of PostgreSQL.
//
// The task tables are written as their repository writes them (src/tasks/repo/): a task table writes back only the rows
// the SQL changed, and of a changed row only the columns it changed, so what PostgreSQL alone holds stays; a new task
// comes with its record, `created` row
// and inherited origin, a task's change of state with its timeline rows and child events (taskCreated, taskChanged);
// `task_metrics` is the run time of `tasks`; a runner call (`task_tools`) or a GitHub write (`github_effects`) comes with its
// timeline row (traceSeeded). A new timeline or child event row takes the next id of PostgreSQL.
const writes = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["`]?(\w+)/gi;
const shapes = new Map();
// Ids PostgreSQL gives new rows (the column, `id` unless named); a seed's new row takes the next one, after the rows the
// repository wrote in this seed.
const generatedIds = new Map([...['task_history', 'task_child_events', 'review_updates', 'role_conversation_events', 'service_harness_events'].map(table => [table, 'id']),
  ['management_events', 'sequence'], ['webhook_inbox', 'seq'], ['external_events', 'sequence'], ['channel_service_events', 'sequence'], ['worktree_bindings', 'id'],
  ['schedule_events', 'sequence'], ['schedule_audit', 'id'], ['notification_attempts', 'id']]);
export async function seed(store, sql, ...params) {
  const named = new Set([...sql.matchAll(writes)].map(match => match[1].toLowerCase()));
  // Channel tables have no SQLite copy (W11b): their statements run in PostgreSQL as written, one at a time.
  if ([...named].some(table => channelTables.includes(table))) {
    const statements = params.length ? [sql] : splitStatements(sql);
    let result;
    for (const statement of statements) {
      const tables = [...statement.matchAll(writes)].map(match => match[1].toLowerCase());
      if (!tables.some(table => channelTables.includes(table))) { result = await seed(store, statement, ...params); continue; }
      if (tables.some(table => !channelTables.includes(table))) throw new Error(`seed: one statement writes channel and other tables: ${statement.slice(0, 80)}`);
      const written = await store.pg.sql.unsafe(pgText(await replaced(store.pg.sql, statement)), params.map(value => value === undefined ? null : value));
      result = { changes: written.count, lastInsertRowid: 0 };
      if (tables.includes('channel_credentials')) await store.pg.afterCommit(() => loadChannelCredentials(store));
      // A running channel service sees seeded connections and chat states as it sees the console's writes.
      if (tables.some(table => table === 'channel_connectors' || table === 'channel_chats')) await channelSourcesChanged(store);
    }
    return result;
  }
  // Every identity or task table the SQL names, also one it only reads (a subquery), is there as its copy.
  const loaded = await loadCopies(store, copiesIn(sql));
  const { result, before, after } = withCopies(loaded, db =>
    params.length ? db.prepare(sql).run(...params.map(value => value ?? null)) : db.exec(sql));
  // The accounts first: `repositories` references them in PostgreSQL.
  const tables = [...new Set(['accounts', ...Object.keys(identityCopies)])].filter(table => named.has(table));
  if (!tables.length) return result;
  // The rows a table has after the SQL. Of an identity or task table only the rows the SQL changed are written back
  // (`was` holds their rows before), and only the ones it deleted are deleted: what others write meanwhile stays.
  const current = table => after.get(table) ?? [];
  const changed = (table, key) => {
    if (!before.has(table)) return { rows: current(table), gone: null, was: new Map() };
    const id = row => JSON.stringify(key.map(column => String(row[column])));
    const was = new Map(before.get(table).map(row => [id(row), row])), now = new Set(after.get(table).map(id));
    return { rows: after.get(table).filter(row => JSON.stringify(was.get(id(row))) !== JSON.stringify(row)), gone: new Set([...was.keys()].filter(row => !now.has(row))),
      was: new Map(after.get(table).filter(row => was.has(id(row))).map(row => [row, was.get(id(row))])) };
  };
  const synced = new Set(tables);
  await store.pg.transaction(async pg => {
    const shaped = new Map(), generic = tables.filter(table => !adapted[table]);
    for (const table of generic) shaped.set(table, await shape(pg, table));
    const users = tables.includes('users') ? await pg`SELECT id, active, role FROM users` : [];
    // A removed user goes as deleteUser takes it: its principal stays inactive, its identities revoked.
    if (tables.includes('users')) {
      const { gone } = changed('users', ['id']);
      for (const row of users) if (gone ? gone.has(JSON.stringify([row.id])) : !current('users').some(user => String(user.id) === row.id)) await deleteUser(pg, row.id);
    }
    // Children first for deletes, parents first for writes, as the foreign keys need.
    for (const table of [...generic].reverse()) {
      const { key } = shaped.get(table), { gone } = changed(table, key), have = new Set(current(table).map(row => JSON.stringify(key.map(column => String(row[column])))));
      for (const row of await pg`SELECT ${pg(key)} FROM ${pg(table)}`) {
        const id = JSON.stringify(key.map(column => String(row[column])));
        if (gone ? gone.has(id) : !have.has(id)) await pg`DELETE FROM ${pg(table)} WHERE ${key.map((column, index) => pg`${index ? pg`AND` : pg``} ${pg(column)} = ${row[column]}`)}`;
      }
    }
    for (const table of tables) {
      if (adapted[table]) { await adapted[table](pg, store, changed); continue; }
      const { key, types } = shaped.get(table), { rows: all, was } = changed(table, key);
      if (table === 'installed_repositories') await visibility(pg, current(table));
      const value = (row, column) => pgValue(pg, types.get(column), row[column]);
      // A row that was there changes the columns the SQL changed; a new one is written whole, as a writer creates it.
      for (const row of all.filter(row => was.has(row))) {
        const previous = was.get(row), columns = Object.keys(row).filter(column => types.has(column) && JSON.stringify(row[column]) !== JSON.stringify(previous[column]));
        if (!columns.length) continue;
        const set = pg(Object.fromEntries(columns.map(column => [column, value(row, column)])), columns);
        const where = key.map((column, index) => pg`${index ? pg`AND` : pg``} ${pg(column)} = ${row[column]}`);
        if (table !== 'tasks') { await pg`UPDATE ${pg(table)} SET ${set} WHERE ${where}`; await traceSeeded(store, table, row, columns); continue; }
        const [{ previous_status, previous_priority, previous_phase, previous_attempt, previous_error_code, previous_queue_seq, ...task }] = await pg`UPDATE tasks SET ${set}
          WHERE ${where} RETURNING old.status AS previous_status, old.priority AS previous_priority, old.phase AS previous_phase, old.attempt AS previous_attempt,
            old.error_code AS previous_error_code, old.queue_seq AS previous_queue_seq, new.*`;
        await taskChanged(store, pg, Object.assign(oldRow(task), { previous: { status: previous_status, priority: previous_priority, phase: previous_phase,
          attempt: previous_attempt, error_code: previous_error_code, queue_seq: previous_queue_seq } }));
      }
      const rows = [];
      for (const row of all.filter(row => !was.has(row))) rows.push(await (fix[table] ?? (row => row))(row, pg, store));
      if (!rows.length) continue;
      if (table === 'tasks' || generatedIds.has(table)) {
        for (const row of rows) {
          // A task's queue ticket of 0 is the default: PostgreSQL gives the next one, as a writer's insert gets it.
          const columns = Object.keys(row).filter(column => types.has(column) && generatedIds.get(table) !== column && !(column === 'queue_seq' && !Number(row[column])));
          const [created] = await pg`INSERT INTO ${pg(table)} ${pg(Object.fromEntries(columns.map(column => [column, value(row, column)])), columns)} RETURNING *`;
          if (table === 'tasks') await taskCreated(store, pg, created);
        }
        continue;
      }
      const columns = Object.keys(rows[0]).filter(column => types.has(column)), others = columns.filter(column => !key.includes(column));
      const values = rows.map(row => Object.fromEntries(columns.map(column => [column, value(row, column)])));
      await pg`INSERT INTO ${pg(table)} ${pg(values, columns)} ON CONFLICT (${pg(key)}) DO ${others.length
        ? pg`UPDATE SET ${others.map((column, index) => pg`${index ? pg`,` : pg``} ${pg(column)} = excluded.${pg(column)}`)}` : pg`NOTHING`}`;
      for (const row of rows) await traceSeeded(store, table, row, null);
    }
    for (const table of await identityEffects(pg, store, tables, users, current)) synced.add(table);
  });
  // The copies read PostgreSQL outside any transaction: within a caller's (a seed in createManagedTask's callback) they are
  // refreshed once it commits, as a repository module's changedRows does; until then they keep what the SQL wrote.
  const refresh = async () => {
    await store.directory.refresh([...synced]);
    if (synced.has('settings')) await store.settings.start();
    // The redactor's credentials follow their tables, and a turn this process runs its message, as after their writers' commits.
    if (['accounts', 'endpoints', 'project_secret_variables'].some(table => synced.has(table))) await credentialView(store).refreshAll();
    if (synced.has('management_messages')) await messagesChanged(store, current('management_messages').map(row => String(row.id)));
    // What is kept per project and the built-in skill catalog follow as after a configuration writer's commit.
    if (synced.has('policies') || synced.has('role_config_heads')) guardStates(store).invalidateProjects();
    if (synced.has('skills') || synced.has('skill_versions')) await loadBuiltinSkillCatalog(store);
    // The in-memory views follow their tables (and what a project's removal cascades to), as after their writers' commits.
    const any = (...names) => names.some(table => synced.has(table));
    if (any('compute_nodes', 'repository_node_bindings', 'repositories')) await clusterView(store).refreshAll();
    if (any('ssh_targets', 'ssh_target_projects', 'repositories')) await sshTargetView(store).refreshAll();
    if (any('service_roles', 'service_role_own_tasks')) await serviceRoleDirectory(store).refreshAll();
    if (any('models', 'model_projects', 'model_pricing', 'model_catalog_overrides')) await modelCatalog(store).reload();
  };
  if (store.pg.inTransaction) await store.pg.afterCommit(refresh); else await refresh();
  return result;
}
/** SQL text split into statements at semicolons outside quotes. */
function splitStatements(sql) {
  const statements = []; let start = 0, quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === ';') { statements.push(sql.slice(start, i)); start = i + 1; }
  }
  statements.push(sql.slice(start));
  return statements.filter(statement => statement.trim());
}
/** SQLite's INSERT OR REPLACE as PostgreSQL's upsert on the primary key: every other column takes the new row's value. */
async function replaced(pg, statement) {
  const match = /^\s*(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+(\w+)/i.exec(statement);
  if (!match) return statement;
  const table = match[1];
  const key = (await pg`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = ${table}::regclass AND i.indisprimary`).map(row => row.attname);
  const columns = (await pg`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table}
    AND is_identity = 'NO' ORDER BY ordinal_position`).map(row => row.column_name).filter(column => !key.includes(column));
  const update = columns.length ? `UPDATE SET ${columns.map(column => `"${column}"=excluded."${column}"`).join(',')}` : 'NOTHING';
  return statement.replace(/^\s*(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO/i, 'INSERT INTO') + ` ON CONFLICT (${key.map(column => `"${column}"`).join(',')}) DO ${update}`;
}
// What the writers of runner calls and GitHub writes put on the timeline (src/agent/workspace.ts, src/github/publisher.ts),
// as SQLite triggers did for rows tests wrote: a call's new state, every change of a GitHub write. `columns` are the
// columns an update changed, null for a new row.
async function traceSeeded(store, table, row, columns) {
  if (table === 'task_tools' && (!columns || columns.includes('state')))
    await traceOperation(store, String(row.task_id), { id: String(row.id), state: String(row.state), request: String(row.request), result: row.result != null || row.result_ref != null });
  if (table === 'github_effects') await tracePublication(store, row);
}
const identityTables = ['repositories', 'installed_repositories', 'tenants', 'identity_projects', 'users', 'project_admin_assignments', 'project_admin_organizations'];
// The identity writers' explicit steps (src/identity/records.ts, users.ts) for the rows a seed wrote; returns the tables
// whose copies they changed.
async function identityEffects(pg, store, tables, before, current) {
  if (!tables.some(table => identityTables.includes(table))) return [];
  if (tables.includes('users')) {
    await pg`INSERT INTO principals (id, kind, user_id) SELECT u.id, 'human', u.id FROM users u
      WHERE NOT EXISTS (SELECT 1 FROM principals p WHERE p.user_id = u.id) ON CONFLICT (id) DO NOTHING`;
    await pg`UPDATE principals p SET active = u.active FROM users u WHERE p.user_id = u.id AND p.active <> u.active`;
    // Disabling or demoting a user is lost authority.
    const now = new Map((await pg`SELECT id, active, role FROM users`).map(row => [row.id, row]));
    await raiseRevisions(pg, before.filter(row => now.has(row.id) && (row.active && !now.get(row.id).active
      || row.role === 'super_admin' && now.get(row.id).role !== 'super_admin')).map(row => row.id));
  }
  // A project's owner with a numeric id is its tenant, as registering the project or seeing it installed makes it.
  await pg`INSERT INTO tenants (id, github_host, github_account_id, display_name)
    SELECT 'github.com:' || owner_id, 'github.com', owner_id, min(owner) FROM (
      SELECT owner_id, split_part(full_name, '/', 1) AS owner FROM repositories
      UNION ALL SELECT owner_id, COALESCE(NULLIF(owner_login, ''), split_part(full_name, '/', 1)) FROM installed_repositories) o
    WHERE owner_id ~ '^[1-9][0-9]*$' GROUP BY owner_id ON CONFLICT DO NOTHING`;
  // As the old per-request projection did, a project's tenant follows its owner unless the test names it.
  await pg`UPDATE repositories SET tenant_id = t.id FROM (SELECT r.id AS project, CASE WHEN r.owner_id ~ '^[1-9][0-9]*$' THEN 'github.com:' || r.owner_id END AS id
    FROM repositories r) t WHERE repositories.id = t.project AND repositories.tenant_id IS DISTINCT FROM t.id`;
  if (tables.includes('identity_projects')) await projectTenants(pg, current('identity_projects'));
  // Manual delegations' grants follow their rows: gone with them (lost authority), granted once a tenant exists.
  const stale = await pg`DELETE FROM scoped_grants g WHERE g.policy = 'legacy' AND NOT EXISTS (
      SELECT 1 FROM project_admin_assignments a WHERE g.id = 'legacy:repo:' || a.user_id || ':' || a.repository_id)
    AND NOT EXISTS (SELECT 1 FROM project_admin_organizations a WHERE g.id = 'legacy:org:' || a.user_id || ':' || a.owner_id) RETURNING principal_id`;
  await raiseRevisions(pg, [...new Set(stale.map(row => String(row.principal_id)))]);
  await grantDelegations(pg);
  return ['tenants', 'identity_projects', 'principals', 'scoped_grants', 'users', 'sessions', 'external_identities'];
}
// `identity_projects` is each project's `tenant_id` now; a tenant a test names gets its row when it is a GitHub id.
async function projectTenants(pg, rows) {
  for (const row of rows) {
    const tenant = row.tenant_id == null ? null : String(row.tenant_id), account = tenant?.match(/^github\.com:([1-9][0-9]*)$/)?.[1];
    if (account) await pg`INSERT INTO tenants (id, github_host, github_account_id, display_name) VALUES (${tenant}, 'github.com', ${account}, ${account}) ON CONFLICT DO NOTHING`;
    await pg`UPDATE repositories SET tenant_id = ${account ? tenant : null} WHERE id = ${String(row.project_id)}`;
  }
  await pg`UPDATE repositories SET tenant_id = NULL WHERE id <> ALL(${rows.map(row => String(row.project_id))}::text[])`;
}
const fix = {
  dispatch_events: async (row, _pg, store) => ({ ...row, thread_key: await threadKey(store, row) }),
  trusted_organizations: row => ({ ...row, capability_ceiling: row.capability_ceiling ?? (Number(row.development_enabled) ? 'merge' : 'issue') }),
  // A seeded claim belongs to no live engine instance: an engine that starts takes its task back, as it did every claim.
  task_claims: row => ({ owner: 'seed', ...row }),
  task_logs: async (row, pg) => ({ ...row, repository_id: (await pg`SELECT repository_id FROM tasks WHERE id = ${String(row.task_id)}`)[0]?.repository_id ?? '' }),
};
const adapted = {
  // Written by identityEffects, which needs the other tables first.
  async identity_projects() {},
  // A task's run time is kept in `tasks`.
  async task_metrics(pg, store, changed) {
    // A task whose clock row is deleted has no measured run time, as the import takes it: incomplete.
    const { rows, gone } = changed('task_metrics', ['task_id']);
    for (const id of gone ?? []) await pg`UPDATE tasks SET runtime_ms = 0, active_since = NULL, runtime_complete = false WHERE id = ${JSON.parse(id)[0]}`;
    for (const row of rows) await pg`UPDATE tasks SET runtime_ms = ${Number(row.runtime_ms ?? 0)},
      active_since = ${row.active_since == null ? null : importTime(row.active_since) ?? null}, runtime_complete = ${Boolean(Number(row.complete ?? 1))}
      WHERE id = ${String(row.task_id)}`;
  },
};
// Hiding belongs to the repository, whichever account's row a test marked.
async function visibility(pg, rows) {
  const hidden = [...new Set(rows.filter(row => Number(row.hidden) === 1).map(row => String(row.repository_id)))];
  await pg`DELETE FROM repository_visibility WHERE repository_id <> ALL(${hidden}::text[])`;
  for (const id of hidden) await pg`INSERT INTO repository_visibility (repository_id, hidden_by) VALUES (${id}, 'seed') ON CONFLICT DO NOTHING`;
}
async function shape(pg, table) {
  if (!shapes.has(table)) {
    const types = new Map((await pg`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table}`)
      .map(row => [row.column_name, row.data_type]));
    const key = (await pg`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = ${table}::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`).map(row => row.attname);
    shapes.set(table, { types, key });
  }
  return shapes.get(table);
}
function pgValue(pg, type, value) {
  if (value === null || value === undefined) return null;
  if (type === 'timestamp with time zone') return importTime(value) ?? new Date();
  if (type === 'boolean') return Boolean(Number(value));
  if (type === 'bytea') return Buffer.from(value);
  if (type === 'jsonb') { let parsed = value; try { parsed = JSON.parse(value); } catch {} return pg.json(parsed); }
  if (type === 'bigint' || type === 'integer') return Number(value);
  if (type === 'text') return String(value);
  return value;
}
