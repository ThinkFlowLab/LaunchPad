// A fresh PostgreSQL database for one test, cloned from the run's template (see test/framework/postgres.mjs).
//
//   const { url } = await testDatabase(t);              // control schema, dropped after the test
//   const { url } = await testDatabase(t, { target: 'manager' });
//   const { url } = await testDatabase(t, { empty: true });   // no migrations, for tests of the migrator itself
//
// npm test and the browser run (test/e2e/global-setup.mjs) start one server for the run. A script run on its own
// (node --test <file>, npm run test:commands:docker) has none; the first database it asks for starts one in Docker for
// this process, removed when the process exits.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { databaseUrl, testRunDatabase } from '../framework/postgres.mjs';

export async function testDatabase(t, { target = 'control', empty = false } = {}) {
  if (!process.env.BOT_TEST_DATABASE_URL) await ownServer();
  const server = process.env.BOT_TEST_DATABASE_URL;
  if (!server) throw new Error('BOT_TEST_DATABASE_URL is not set and Docker is not available: start PostgreSQL in Docker or point BOT_TEST_DATABASE_URL at a server');
  const template = empty ? 'template0' : process.env[`BOT_TEST_DATABASE_TEMPLATE_${target.toUpperCase()}`];
  if (!template) throw new Error(`no template database for ${target}`);
  // The prefix names the test set (test/framework/test-sets.mjs), which drops whatever a set left behind once it ends.
  const name = `${process.env.BOT_TEST_DATABASE_PREFIX || `t_${process.pid}`}_${randomBytes(5).toString('hex')}`;
  const owner = t ? undefined : await playwrightTest();
  const admin = postgres(server, { max: 1, onnotice: () => {} });
  try {
    if (owner !== undefined && owner !== browserTests.current) {
      for (const ended of browserTests.names.splice(0)) {
        // Without FORCE: a store that an ended test left open keeps its database, which goes with the run's server.
        await admin.unsafe(`DROP DATABASE IF EXISTS "${ended}"`).catch(() => {});
      }
      browserTests.current = owner;
    }
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  } finally { await admin.end(); }
  if (owner !== undefined) browserTests.names.push(name);
  const drop = async () => {
    const sql = postgres(server, { max: 1, onnotice: () => {} });
    try { await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } finally { await sql.end(); }
  };
  t?.after?.(drop);
  return { name, url: databaseUrl(server, name), drop };
}

// Browser tests open their stores without `t`, and test/fixtures/store.mjs keeps a file's database so the file can be
// opened again. A Playwright worker runs one test at a time (one server for the run: test/e2e/global-setup.mjs), so
// when a test asks for its first database the worker's earlier tests have ended, and their databases go then.
const browserTests = { current: undefined, names: [] };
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
    starting = testRunDatabase(() => {}).then(run => { Object.assign(process.env, run.env); });
  }
  return starting;
}
