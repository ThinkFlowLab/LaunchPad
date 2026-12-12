// One throwaway PostgreSQL server per test run. test/framework/test-sets.mjs starts it before the first set, builds one
// template database per migration target (control, manager) with every migration applied, and passes the server and
// template names to the sets in the environment; test/fixtures/postgres.mjs then clones a fresh database from a template
// for each test that needs one (CREATE DATABASE … TEMPLATE takes tens of milliseconds). The server keeps its data in
// tmpfs with fsync off: nothing in it outlives the run.
//
// BOT_TEST_DATABASE_URL set before the run points at an existing server instead (a CI service container); the run
// then only creates and drops its own templates there.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';

// PostgreSQL 18 keeps PGDATA under /var/lib/postgresql/18/docker, so the tmpfs covers /var/lib/postgresql.
export const postgresImage = 'postgres:18.7-alpine';
const label = 'launchpad-test=postgres';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function dockerAvailable() {
  try { docker('version', '--format', '{{.Server.Version}}'); return true; } catch { return false; }
}

/**
 * Starts the server; `stop()` removes the container. Container names avoid the `bot-` prefix of the test instance.
 * Each database a test clones writes the whole template (about 20 MB) to the WAL, so the default 1 GB `max_wal_size`
 * let the WAL alone take up to about 2 GB of the tmpfs; with fsync off, the more frequent checkpoints cost little.
 */
export async function startPostgres(id, { image = postgresImage, timeoutMs = 120_000 } = {}) {
  const name = `launchpad-test-pg-${id}`, password = randomBytes(18).toString('hex');
  docker('run', '-d', '--rm', '--name', name, '--label', label, '-e', `POSTGRES_PASSWORD=${password}`,
    '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql:rw,size=4g', '--shm-size', '512m', image,
    '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=500',
    '-c', 'max_wal_size=256MB', '-c', 'min_wal_size=64MB');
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
    const sql = postgres(url, { max: 1, connect_timeout: 2, onnotice: () => {} });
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

/** Creates `name` with every migration of `target` applied and marks it a template; needs a built dist/. */
export async function createTemplate(serverUrl, name, target) {
  const { loadMigrations, migrate, migrationsDir } = await import('../../dist/db/migrate.js');
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try { await admin.unsafe(`CREATE DATABASE "${name}"`); } finally { await admin.end(); }
  const sql = postgres(databaseUrl(serverUrl, name), { max: 1, onnotice: () => {} });
  try { await migrate(sql, loadMigrations(migrationsDir(target)), () => {}); } finally { await sql.end(); }
  const finish = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try { await finish.unsafe(`ALTER DATABASE "${name}" IS_TEMPLATE true`); } finally { await finish.end(); }
}

export async function dropDatabases(serverUrl, names) {
  const sql = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    for (const name of names) {
      await sql.unsafe(`ALTER DATABASE "${name}" IS_TEMPLATE false`).catch(() => {});
      await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  } finally { await sql.end(); }
}

/** Drops every database whose name starts with `prefix_`: what one test set's processes left behind. */
export async function dropDatabasePrefix(serverUrl, prefix) {
  if (!/^[a-z0-9_]+$/.test(prefix)) throw new Error(`invalid database prefix ${prefix}`);
  const sql = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${prefix + '_'})`;
    for (const { datname } of rows) await sql.unsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    return rows.length;
  } finally { await sql.end(); }
}

/**
 * The database side of one test run: the server (started here, or BOT_TEST_DATABASE_URL), one template per migration
 * target, and the environment that tells the sets about them. Without Docker and without a URL the run goes on with
 * a warning; only the tests that ask for a database fail, each saying why.
 */
export async function testRunDatabase(log = line => console.log(line)) {
  const id = `${process.pid}-${randomBytes(3).toString('hex')}`;
  let server = process.env.BOT_TEST_DATABASE_URL, container = null;
  if (!server) {
    if (!dockerAvailable()) {
      log('# PostgreSQL: Docker is not available and BOT_TEST_DATABASE_URL is not set; tests that need a database fail');
      return { env: {}, stop: async () => {}, stopSync: () => {}, dropPrefix: async () => 0 };
    }
    const started = Date.now();
    container = await startPostgres(id);
    server = container.url;
    log(`# PostgreSQL ${postgresImage} in container ${container.name}, ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  const templates = { control: `tpl_control_${id.replace('-', '_')}`, manager: `tpl_manager_${id.replace('-', '_')}` };
  try {
    for (const [target, name] of Object.entries(templates)) await createTemplate(server, name, target);
  } catch (error) {
    if (container) container.stop(); else await dropDatabases(server, Object.values(templates)).catch(() => {});
    throw error;
  }
  return {
    env: { BOT_TEST_DATABASE_URL: server, BOT_TEST_DATABASE_TEMPLATE_CONTROL: templates.control, BOT_TEST_DATABASE_TEMPLATE_MANAGER: templates.manager },
    async stop() { if (container) container.stop(); else await dropDatabases(server, Object.values(templates)).catch(() => {}); },
    dropPrefix: prefix => dropDatabasePrefix(server, prefix),
    // From a signal handler: removing the container is enough; templates on a shared server stay behind then.
    stopSync() { container?.stop(); },
  };
}
