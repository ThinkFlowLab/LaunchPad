// The manager's PostgreSQL database for one test (manager schema, cloned from the run's template): open, then closed and
// dropped after the test. Pass it to Projects/AssistantComputers as `db`; a restarted manager in the same test reuses it.
//
//   const db = await managerDatabase(t);
//   const projects = new Projects({ db, data: directory, docker, deployment: 'fixture', image: 'approved' });
import { Database } from '../../dist/db/database.js';
import { testDatabase } from './postgres.mjs';

export async function managerDatabase(t, applicationName = 'manager-test') {
  const { url, drop } = await testDatabase(undefined, { target: 'manager' });
  const db = new Database({ url, applicationName }), hooks = [];
  db.url = url;
  // db.beforeClose(hook): work that still writes (files closing, a second pool) ends before the pool closes.
  db.beforeClose = hook => { hooks.push(hook); };
  // The pool closes before the database goes, so no query of the test is cut off by the drop.
  t.after(async () => { for (const hook of hooks) await hook(); await db.close(); await drop(); });
  return db;
}
