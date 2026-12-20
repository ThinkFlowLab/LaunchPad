// One throwaway PostgreSQL server per test run. test/framework/test-sets.mjs starts it before the first set, builds one
// template database per migration target (control, manager) with every migration applied, and passes the server and
// template names to the sets in the environment. When the server user is a superuser (the default Docker container and
// standard CI service containers), each template also carries an isolated `_launchpad_test` reset helper and DDL event
// trigger so worker slots and test processes can reuse cloned databases via a fast in-database DELETE + sequence reset
// instead of cloning ~20 MB through WAL on every test; any DDL or `schema_migrations` change forces a clean drop and
// re-clone (`STRATEGY = FILE_COPY`). The server keeps its data in tmpfs with fsync off: nothing in it outlives the run.
//
// BOT_TEST_DATABASE_URL set before the run points at an existing server instead (a CI service container); the run
// then only creates and drops its own templates there. When both BOT_TEST_DATABASE_URL and the template env vars are
// already set (a nested test-sets run inside a framework test), the existing server and templates are reused directly.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { postgresImage } from './images.mjs';

// PostgreSQL 18 keeps PGDATA under /var/lib/postgresql/18/docker, so the tmpfs covers /var/lib/postgresql.
export { postgresImage };
const label = 'launchpad-test=postgres';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function dockerAvailable() {
  try { docker('version', '--format', '{{.Server.Version}}'); return true; } catch { return false; }
}

/**
 * Starts the server; `stop()` removes the container. Container names avoid the `bot-` prefix of the test instance.
 * Throwaway settings eliminate durability/background-maintenance overhead (fsync, autovacuum, bgwriter, replication
 * WAL) while keeping ample connections and shared buffers inside the 512 MB shm / 4 GB tmpfs budget.
 */
export async function startPostgres(id, { image = postgresImage, timeoutMs = 120_000 } = {}) {
  const name = `launchpad-test-pg-${id}`, password = randomBytes(18).toString('hex');
  docker('run', '-d', '--rm', '--name', name, '--label', label, '-e', `POSTGRES_PASSWORD=${password}`,
    '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql:rw,size=4g', '--shm-size', '512m', image,
    '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
    '-c', 'max_connections=1000', '-c', 'shared_buffers=256MB',
    '-c', 'max_wal_size=256MB', '-c', 'min_wal_size=64MB', '-c', 'checkpoint_timeout=1h',
    '-c', 'autovacuum=off', '-c', 'bgwriter_lru_maxpages=0',
    '-c', 'wal_level=minimal', '-c', 'max_wal_senders=0');
  const stop = () => { try { docker('rm', '-f', name); } catch {} };
  try {
    // "127.0.0.1:49153", possibly followed by an IPv6 line.
    const port = docker('port', name, '5432/tcp').split('\n')[0].split(':').at(-1);
    const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
    await waitReady(url, timeoutMs);
    return { url, name, stop };
  } catch (error) { stop(); throw error; }
}

// The image's init script runs a temporary server on the Unix socket only, so the first TCP connection that works is to
// the real server.
async function waitReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sql = postgres(url, { max: 1, connect_timeout: 2, fetch_types: false, onnotice: () => {} });
    try { await sql`SELECT 1`; return; }
    catch (error) { if (Date.now() > deadline) throw new Error(`PostgreSQL did not accept connections within ${timeoutMs} ms: ${error.message}`); }
    finally { await sql.end({ timeout: 1 }).catch(() => {}); }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** Database URL with another database name. */
export function databaseUrl(serverUrl, database) {
  const url = new URL(serverUrl);
  url.pathname = '/' + encodeURIComponent(database);
  return url.href;
}

/** Clones `name` from `template` using FILE_COPY to avoid WAL_LOG write amplification of the full template. */
export async function cloneDatabase(adminSql, name, template) {
  try {
    await adminSql.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}" STRATEGY = FILE_COPY`);
  } catch (error) {
    // Fall back only if an external server is older than PostgreSQL 15 (no STRATEGY clause).
    if (error?.code !== '42601') throw error;
    await adminSql.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  }
}

function sqlLiteral(value, dataType) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return `'${value.toISOString().replace(/'/g, "''")}'::timestamptz`;
  if (value instanceof Uint8Array) return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  const quoted = `'${text.replace(/'/g, "''")}'`;
  return dataType === 'jsonb' ? `${quoted}::jsonb` : dataType === 'json' ? `${quoted}::json` : quoted;
}

/**
 * Installs a private `_launchpad_test` schema (zero tables, so `pg_stat_user_tables` and `public` schema views remain
 * identical to production) containing a DDL event trigger and fast in-database reset function. Returns true when
 * installed, or false when the connected role lacks superuser privileges (graceful fallback to clone/drop).
 */
async function installResetHelper(sql) {
  const [{ superuser }] = await sql`SELECT current_setting('is_superuser') = 'on' AS superuser`;
  if (!superuser) return false;
  const [{ digest }] = await sql`SELECT coalesce(md5(string_agg(version::text || ':' || checksum, ',' ORDER BY version)), '') AS digest FROM public.schema_migrations`;
  const seededTables = await sql`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations' AND pg_relation_size(c.oid) > 0 ORDER BY c.relname`;
  const restoreStatements = [];
  for (const { relname } of seededTables) {
    const cols = await sql`SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${relname} ORDER BY ordinal_position`;
    const rows = await sql.unsafe(`SELECT * FROM public."${relname}"`);
    for (const row of rows) {
      const colList = cols.map(c => `"${c.column_name}"`).join(', ');
      const valList = cols.map(c => sqlLiteral(row[c.column_name], c.data_type)).join(', ');
      restoreStatements.push(`  INSERT INTO public."${relname}" (${colList}) VALUES (${valList});`);
    }
  }
  const restoreBlock = restoreStatements.join('\n');
  const expectedDigest = String(digest).replace(/'/g, "''");
  const [{ hasClearStats }] = await sql`SELECT to_regprocedure('pg_catalog.pg_clear_relation_stats(text,text)') IS NOT NULL AS "hasClearStats"`;
  const clearStatsBody = `
      PERFORM set_config('launchpad_test.resetting', 'on', true);
      FOR r IN
        SELECT c.oid, c.relname,
               EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND pg_relation_size(i.indexrelid) > 16384) AS bloated
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY(string_to_array(touched, ','))
      LOOP
        IF r.bloated THEN EXECUTE format('REINDEX TABLE public.%I', r.relname); END IF;
        DELETE FROM pg_catalog.pg_statistic WHERE starelid = r.oid;
${hasClearStats ? `        PERFORM pg_catalog.pg_clear_relation_stats('public', r.relname);` : ''}
      END LOOP;${hasClearStats ? `
      FOR r IN
        SELECT ic.relname FROM pg_index i
        JOIN pg_class tc ON tc.oid = i.indrelid
        JOIN pg_namespace tn ON tn.oid = tc.relnamespace
        JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE tn.nspname = 'public' AND tc.relname = ANY(string_to_array(touched, ','))
          AND (ic.reltuples >= 0 OR ic.relpages > 0)
      LOOP
        PERFORM pg_catalog.pg_clear_relation_stats('public', r.relname);
      END LOOP;` : ''}`;
  await sql.unsafe(`
    CREATE SCHEMA _launchpad_test;
    CREATE SEQUENCE _launchpad_test.ddl_dirty;
    CREATE FUNCTION _launchpad_test.mark_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('launchpad_test.resetting', true) IS DISTINCT FROM 'on' THEN
        PERFORM nextval('_launchpad_test.ddl_dirty');
      END IF;
    END $$;
    CREATE FUNCTION _launchpad_test.clear_stats(touched text) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE
      r record;
    BEGIN${clearStatsBody}
    END $$;
    CREATE FUNCTION _launchpad_test.reset() RETURNS text LANGUAGE plpgsql AS $$
    DECLARE
      dirty boolean;
      mig_digest text;
      r record;
      has_row boolean;
      touched text[] := ARRAY[]::text[];
    BEGIN
      SELECT is_called INTO dirty FROM _launchpad_test.ddl_dirty;
      IF dirty THEN RETURN NULL; END IF;
      SELECT coalesce(md5(string_agg(version::text || ':' || checksum, ',' ORDER BY version)), '') INTO mig_digest FROM public.schema_migrations;
      IF mig_digest IS DISTINCT FROM '${expectedDigest}' THEN RETURN NULL; END IF;
      PERFORM pg_terminate_backend(pid)
        FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND (application_name <> 'bot-test-copies' OR state <> 'idle');
      PERFORM set_config('launchpad_test.resetting', 'on', true);
      SET LOCAL session_replication_role = replica;
      FOR r IN
        SELECT * FROM (
          SELECT c.oid, c.relname, c.reltuples, pg_relation_size(c.oid) AS sz
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
        ) t WHERE t.sz > 0 OR t.reltuples >= 0
      LOOP
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)', r.relname) INTO has_row;
        IF has_row THEN EXECUTE format('DELETE FROM public.%I', r.relname); END IF;
        -- Only vacuum/clear stats when a table grew past one 8 KiB heap page, was ANALYZE/VACUUMed,
        -- accumulated column statistics, or has a multi-leaf index (> 16 KiB: metapage + 1 leaf page).
        IF r.sz > 8192
           OR r.reltuples >= 0
           OR EXISTS (SELECT 1 FROM pg_catalog.pg_statistic st WHERE st.starelid = r.oid)
           OR EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = r.oid AND pg_relation_size(i.indexrelid) > 16384)
        THEN
          touched := array_append(touched, r.relname);
        END IF;
      END LOOP;
      FOR r IN
        SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL
      LOOP
        EXECUTE format('ALTER SEQUENCE public.%I RESTART', r.sequencename);
      END LOOP;
${restoreBlock}
      RETURN array_to_string(touched, ',');
    END $$;
    CREATE EVENT TRIGGER _launchpad_test_ddl ON ddl_command_end EXECUTE FUNCTION _launchpad_test.mark_ddl();
  `);
  return true;
}

/**
 * Resets a pooled database in place via `_launchpad_test.reset()`, runs `VACUUM` on only the tables touched by the
 * ended test (truncating empty heap pages to zero), and clears `pg_statistic`, multi-page index bloat and planner
 * relation metadata (`reltuples = -1`) via `_launchpad_test.clear_stats` so physical layout and query plans match a
 * fresh template clone. Returns true when clean and ready for reuse; returns false if any DDL/migration change
 * occurred or the reset failed (caller must drop and discard the database).
 */
export async function resetDatabase(sql) {
  try {
    const [row] = await sql`SELECT _launchpad_test.reset() AS touched`;
    if (row?.touched === null || row?.touched === undefined) return false;
    if (row.touched.length > 0) {
      const tables = row.touched.split(',');
      await sql.unsafe(`VACUUM ${tables.map(name => `public."${name}"`).join(', ')}`);
      await sql`SELECT _launchpad_test.clear_stats(${row.touched})`;
    }
    return true;
  } catch {
    return false;
  }
}

/** Creates `name` with every migration of `target` applied and marks it a template; needs a built dist/. */
export async function createTemplate(serverUrl, name, target, adminSql) {
  const { loadMigrations, migrate, migrationsDir } = await import('../../dist/db/migrate.js');
  const admin = adminSql ?? postgres(serverUrl, { max: 1, fetch_types: false, onnotice: () => {} });
  let poolReady = false;
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const sql = postgres(databaseUrl(serverUrl, name), { max: 1, fetch_types: false, onnotice: () => {} });
    try {
      await migrate(sql, loadMigrations(migrationsDir(target)), () => {});
      poolReady = await installResetHelper(sql);
    } finally { await sql.end(); }
    await admin.unsafe(`ALTER DATABASE "${name}" IS_TEMPLATE true`);
    return { poolReady };
  } finally {
    if (!adminSql) await admin.end();
  }
}

export async function dropDatabases(serverUrl, names, adminSql) {
  if (!names.length) return;
  const sql = adminSql ?? postgres(serverUrl, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    for (const name of names) {
      await sql.unsafe(`ALTER DATABASE "${name}" IS_TEMPLATE false`).catch(() => {});
      await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  } finally {
    if (!adminSql) await sql.end();
  }
}

/** Drops every database whose name starts with `prefix_`: what one test set's processes left behind. */
export async function dropDatabasePrefix(serverUrl, prefix, adminSql) {
  if (!/^[a-z0-9_]+$/.test(prefix)) throw new Error(`invalid database prefix ${prefix}`);
  const sql = adminSql ?? postgres(serverUrl, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    const rows = await sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${prefix + '_'})`;
    for (const { datname } of rows) await sql.unsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    return rows.length;
  } finally {
    if (!adminSql) await sql.end();
  }
}

/**
 * The database side of one test run: the server (started here, or BOT_TEST_DATABASE_URL), one template per migration
 * target, a persistent admin connection, and worker-slot reset/cleanup helpers. Without Docker and without a URL the
 * run goes on with a warning; only the tests that ask for a database fail, each saying why.
 */
export async function testRunDatabase(log = line => console.log(line)) {
  const id = `${process.pid}-${randomBytes(3).toString('hex')}`;
  let server = process.env.BOT_TEST_DATABASE_URL, container = null;
  const inheritedTemplates = Boolean(
    server && process.env.BOT_TEST_DATABASE_TEMPLATE_CONTROL && process.env.BOT_TEST_DATABASE_TEMPLATE_MANAGER,
  );
  if (!server) {
    if (!dockerAvailable()) {
      log('# PostgreSQL: Docker is not available and BOT_TEST_DATABASE_URL is not set; tests that need a database fail');
      return {
        env: {},
        poolEnabled: false,
        runTag: id.replace('-', '_'),
        stop: async () => {},
        stopSync: () => {},
        dropPrefix: async () => 0,
        resetSlot: async () => false,
        dropSlot: async () => {},
      };
    }
    const started = Date.now();
    container = await startPostgres(id);
    server = container.url;
    log(`# PostgreSQL ${postgresImage} in container ${container.name}, ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  const runTag = id.replace('-', '_');
  const admin = postgres(server, { max: 4, idle_timeout: 60, fetch_types: false, onnotice: () => {} });
  const templates = inheritedTemplates
    ? { control: process.env.BOT_TEST_DATABASE_TEMPLATE_CONTROL, manager: process.env.BOT_TEST_DATABASE_TEMPLATE_MANAGER }
    : { control: `tpl_control_${runTag}`, manager: `tpl_manager_${runTag}` };
  let poolEnabled = inheritedTemplates ? process.env.BOT_TEST_DATABASE_POOL === '1' : false;
  if (!inheritedTemplates) {
    try {
      const results = await Promise.all(
        Object.entries(templates).map(([target, name]) => createTemplate(server, name, target, admin)),
      );
      poolEnabled = results.every(r => r.poolReady);
    } catch (error) {
      await admin.end({ timeout: 2 }).catch(() => {});
      if (container) container.stop(); else await dropDatabases(server, Object.values(templates)).catch(() => {});
      throw error;
    }
  }
  const slotClients = new Map();
  const createdSlots = new Set();

  const closeSlotClient = async name => {
    const client = slotClients.get(name);
    if (!client) return;
    slotClients.delete(name);
    await client.end({ timeout: 2 }).catch(() => {});
  };

  return {
    env: {
      BOT_TEST_DATABASE_URL: server,
      BOT_TEST_DATABASE_TEMPLATE_CONTROL: templates.control,
      BOT_TEST_DATABASE_TEMPLATE_MANAGER: templates.manager,
      BOT_TEST_DATABASE_POOL: poolEnabled ? '1' : '0',
    },
    poolEnabled,
    runTag,
    async resetSlot(name) {
      createdSlots.add(name);
      if (!poolEnabled) {
        await closeSlotClient(name);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
        return false;
      }
      let client = slotClients.get(name);
      if (!client) {
        client = postgres(databaseUrl(server, name), { max: 1, idle_timeout: 60, fetch_types: false, onnotice: () => {} });
        slotClients.set(name, client);
      }
      const ok = await resetDatabase(client);
      if (!ok) {
        await closeSlotClient(name);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
      }
      return ok;
    },
    async dropSlot(name) {
      createdSlots.delete(name);
      await closeSlotClient(name);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    },
    dropPrefix: prefix => dropDatabasePrefix(server, prefix, admin),
    async closeClients() {
      await Promise.all([...slotClients.values()].map(client => client.end({ timeout: 2 }).catch(() => {})));
      slotClients.clear();
      await admin.end({ timeout: 2 }).catch(() => {});
    },
    async stop() {
      await Promise.all([...slotClients.values()].map(client => client.end({ timeout: 2 }).catch(() => {})));
      slotClients.clear();
      if (container) {
        await admin.end({ timeout: 2 }).catch(() => {});
        container.stop();
      } else {
        const toDrop = [...createdSlots, ...(inheritedTemplates ? [] : Object.values(templates))];
        await dropDatabases(server, toDrop, admin).catch(() => {});
        await admin.end({ timeout: 2 }).catch(() => {});
      }
    },
    // From a signal handler: removing the container is enough; templates on a shared server stay behind then.
    stopSync() { container?.stop(); },
  };
}
