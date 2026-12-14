import { Database, databaseConfigFromEnv } from '../database.js';
import { loadMigrations, migrate, migrationsDir } from '../migrate.js';
import { importManager } from './manager.js';

// node dist/db/import/manager-main.js /data/manager.sqlite
// With the manager stopped: applies the manager's migrations, imports manager.sqlite into the empty PostgreSQL database
// that MANAGER_DATABASE_URL names, and prints the report as JSON. Nothing is written unless the whole import succeeds;
// the manager keeps the source in place and checks the committed marker on subsequent starts.
const [source] = process.argv.slice(2);
if (!source) { console.error('usage: node dist/db/import/manager-main.js <manager.sqlite>'); process.exit(2); }
const database = new Database({ ...databaseConfigFromEnv('MANAGER', process.env, 'bot-manager-import'), statementTimeoutMs: 0, idleInTransactionTimeoutMs: 0 });
try {
  const migrations = loadMigrations(migrationsDir('manager'));
  const log = (line: string) => console.error(line);
  await migrate(database.pool, migrations, log);
  console.log(JSON.stringify(await importManager(source, database, { migrations, log }), null, 2));
} catch (error) {
  console.error('[import] failed, nothing written:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally { await database.close(); }
