// A fresh PostgreSQL database for one test, cloned from the run's template (see test/framework/postgres.mjs).
//
//   const { url } = await testDatabase(t);              // control schema, dropped/recycled after the test
//   const { url } = await testDatabase(t, { target: 'manager' });
//   const { url } = await testDatabase(t, { empty: true });   // no migrations, for tests of the migrator itself
//
// npm test and the browser run (test/e2e/global-setup.mjs) start one server for the run. When the template includes the
// `_launchpad_test` reset helper (BOT_TEST_DATABASE_POOL=1), released non-empty databases are reset in place via a fast
// DELETE + sequence restart and returned to this process's pool (and the worker slot's persistent database across sets
// in test-sets.mjs); any DDL or `schema_migrations` mutation triggers a fail-closed DROP DATABASE. A script run on its
// own (node --test <file>, npm run test:commands:docker) has no pre-started server; the first database it asks for
// starts one in Docker for this process, removed when the process exits.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import postgres from 'postgres';
import { cloneDatabase, databaseUrl, resetDatabase, testRunDatabase } from '../framework/postgres.mjs';

let adminServer = null, adminSql = null;
const resetClients = new Map();
const pools = { control: [], manager: [] };
const slotState = { control: null, manager: null };
let slotsInitialized = false;
let activeCount = 0;
let fileEnded = false;
const marked = new Set();

function markUsage(tag) {
  const marker = process.env.BOT_TEST_DATABASE_MARKER;
  if (!marker || marked.has(tag)) return;
  marked.add(tag);
  try { appendFileSync(marker, `${tag}\n`); } catch { /* best-effort marker */ }
}

function initSlots() {
  if (slotsInitialized) return;
  slotsInitialized = true;
  if (process.env.BOT_TEST_DATABASE_POOL !== '1') return;
  for (const target of ['control', 'manager']) {
    const key = target.toUpperCase();
    const name = process.env[`BOT_TEST_DATABASE_SLOT_${key}`];
    if (name) {
      slotState[target] = {
        name,
        ready: process.env[`BOT_TEST_DATABASE_SLOT_${key}_READY`] === '1',
        claimed: false,
        isSlot: true,
      };
    }
  }
}

function getAdmin(server) {
  if (adminSql && adminServer === server) return adminSql;
  if (adminSql) void adminSql.end({ timeout: 1 }).catch(() => {});
  adminServer = server;
  adminSql = postgres(server, { max: 2, idle_timeout: 60, fetch_types: false, onnotice: () => {} });
  return adminSql;
}

function getResetClient(server, name) {
  let client = resetClients.get(name);
  if (!client) {
    client = postgres(databaseUrl(server, name), { max: 1, idle_timeout: 60, fetch_types: false, onnotice: () => {} });
    resetClients.set(name, client);
  }
  return client;
}

async function closeResetClient(name) {
  const client = resetClients.get(name);
  if (!client) return;
  resetClients.delete(name);
  await client.end({ timeout: 1 }).catch(() => {});
}

/** Closes persistent admin and reset connections so test processes exit promptly without waiting for idle_timeout. */
export async function closeTestDatabasePools() {
  const tasks = [...resetClients.values()].map(client => client.end({ timeout: 1 }).catch(() => {}));
  resetClients.clear();
  if (adminSql) {
    const current = adminSql;
    adminSql = null;
    adminServer = null;
    tasks.push(current.end({ timeout: 1 }).catch(() => {}));
  }
  await Promise.all(tasks);
}

if (process.env.NODE_TEST_CONTEXT || /\.test\.m?js$/.test(process.argv[1] ?? '')) {
  const { after } = await import('node:test');
  after(async () => {
    fileEnded = true;
    if (activeCount === 0) await closeTestDatabasePools();
  });
}

// A synchronous store.close() can overlap the next fixture. Keep the slot claimed until its
// name is safe to clone again. If DROP fails, use overflow databases for the rest of the set.
export async function discardTestDatabase(admin, entry) {
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${entry.name}" WITH (FORCE)`);
  } catch { return; }
  if (entry.isSlot) {
    entry.ready = false;
    entry.claimed = false;
  }
}

export async function testDatabase(t, { target = 'control', empty = false } = {}) {
  if (!process.env.BOT_TEST_DATABASE_URL) await ownServer();
  const server = process.env.BOT_TEST_DATABASE_URL;
  if (!server) throw new Error('BOT_TEST_DATABASE_URL is not set and Docker is not available: start PostgreSQL in Docker or point BOT_TEST_DATABASE_URL at a server');
  const template = empty ? 'template0' : process.env[`BOT_TEST_DATABASE_TEMPLATE_${target.toUpperCase()}`];
  if (!template) throw new Error(`no template database for ${target}`);
  const owner = t ? undefined : await playwrightTest();
  if (owner !== undefined && owner !== browserTests.current) {
    for (const ended of browserTests.handles.splice(0)) {
      // Each handle belongs to an ended test in this worker, never to another worker or the template.
      await ended.drop().catch(() => {});
    }
    browserTests.current = owner;
  }

  const poolEnabled = !empty && process.env.BOT_TEST_DATABASE_POOL === '1' && Object.hasOwn(pools, target);
  if (poolEnabled) initSlots();

  let entry = null;
  if (poolEnabled && pools[target].length > 0) {
    entry = pools[target].pop();
  } else if (poolEnabled && slotState[target] && !slotState[target].claimed) {
    const slot = slotState[target];
    slot.claimed = true;
    markUsage(`slot:${target}`);
    if (!slot.ready) {
      await cloneDatabase(getAdmin(server), slot.name, template);
      slot.ready = true;
    }
    entry = slot;
  } else {
    // The prefix names the test set (test/framework/test-sets.mjs), which drops whatever a set left behind once it ends.
    const name = `${process.env.BOT_TEST_DATABASE_PREFIX || `t_${process.pid}`}_${randomBytes(5).toString('hex')}`;
    markUsage('overflow');
    await cloneDatabase(getAdmin(server), name, template);
    entry = { name, isSlot: false };
  }

  const { name } = entry;
  activeCount++;
  let dropped = false;
  const drop = async () => {
    if (dropped) return;
    dropped = true;
    try {
      if (poolEnabled) {
        const ok = await resetDatabase(getResetClient(server, name));
        if (ok) {
          pools[target].push(entry);
          return;
        }
        await closeResetClient(name);
      }
      await discardTestDatabase(getAdmin(server), entry);
    } finally {
      activeCount = Math.max(0, activeCount - 1);
      if (fileEnded && activeCount === 0) await closeTestDatabasePools();
    }
  };
  const handle = { name, url: databaseUrl(server, name), drop };
  if (owner !== undefined) browserTests.handles.push(handle);
  t?.after?.(drop);
  return handle;
}

// Browser tests open their stores without `t`, and test/fixtures/store.mjs keeps a file's database so the file can be
// opened again. A Playwright worker runs one test at a time (one server for the run: test/e2e/global-setup.mjs), so
// when a test asks for its first database the worker's earlier tests have ended, and their databases are reset and
// returned to this worker's pool then.
const browserTests = { current: undefined, handles: [] };
async function playwrightTest() {
  if (!process.env.TEST_WORKER_INDEX) return undefined;
  const { test } = await import('@playwright/test');
  try { return test.info().testId; } catch { return undefined; }
}

let starting;
function ownServer() {
  if (!starting) {
    // The container is named after this process (test/framework/postgres.mjs), so it can go even while it still starts.
    // A signal ends the process without 'exit': remove it, then end the way the signal would have.
    const remove = () => {
      try {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `name=^launchpad-test-pg-${process.pid}-`], { encoding: 'utf8' }).split('\n').filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });
      } catch { /* Docker is gone too */ }
    };
    process.once('exit', remove);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { remove(); process.kill(process.pid, signal); });
    starting = testRunDatabase(() => {}).then(async run => {
      Object.assign(process.env, run.env);
      // ownServer only needs the container and templates; process exit removes the container.
      await run.closeClients?.();
    });
  }
  return starting;
}
