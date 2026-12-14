import { Database, databaseConfigFromEnv } from '../database.js';
import { loadMigrations, migrate, migrationsDir } from '../migrate.js';
import { importControl } from './control.js';

// node dist/db/import/main.js /data/control.sqlite
// With the control plane stopped: applies the migrations, imports the SQLite file into the empty PostgreSQL database
// that BOT_DATABASE_URL names, and prints the report as JSON. Nothing is written unless the whole import succeeds.
const [source] = process.argv.slice(2);
if (!source) { console.error('usage: node dist/db/import/main.js <control.sqlite>'); process.exit(2); }
const database = new Database({ ...databaseConfigFromEnv('BOT', process.env, 'bot-import'), statementTimeoutMs: 0, idleInTransactionTimeoutMs: 0 });
try {
  const migrations = loadMigrations(migrationsDir('control'));
  const log = (line: string) => console.error(line);
  await migrate(database.pool, migrations, log);
  console.log(JSON.stringify(await importControl(source, database, { migrations, log }), null, 2));
} catch (error) {
  console.error('[import] failed, nothing written:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally { await database.close(); }
