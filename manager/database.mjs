import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database, databaseConfigFromEnv } from '../dist/db/database.js';
import { loadMigrations, migrate, migrationsDir } from '../dist/db/migrate.js';

// The manager's PostgreSQL database (bot_manager, design/postgresql W10), shared code with the control plane's access
// layer (src/db/). Opened once per process before anything reads it: the migrations of db/migrations/manager run under
// an advisory lock. If a manager.sqlite is still present, PostgreSQL must have the completed import marker.

/**
 * url: a connection string (tests); without one, MANAGER_DATABASE_URL and the other MANAGER_DATABASE_* settings.
 * data: the manager's data directory, where an old manager.sqlite may be.
 */
export async function openManagerDatabase({ url, env = process.env, data, applicationName = 'bot-manager', log = line => console.log('[manager] ' + line) } = {}) {
  const db = new Database(url ? { url, applicationName } : databaseConfigFromEnv('MANAGER', env, applicationName));
  try {
    await migrate(db.pool, loadMigrations(migrationsDir('manager')), log);
    const legacy = data && join(data, 'manager.sqlite');
    if (legacy && existsSync(legacy) && !(await db.sql`SELECT 1 FROM settings WHERE key = 'sqlite_import'`).length)
      throw new Error(`${legacy} was never imported into PostgreSQL: stop the manager and run node dist/db/import/manager-main.js ${legacy}`);
    return db;
  } catch (error) { await db.close(); throw error; }
}
