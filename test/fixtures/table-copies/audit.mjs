// The audit and the ledger of the legacy project memory migration, which moved to PostgreSQL without a SQLite copy
// (design/postgresql W11a), as their SQLite tables had them, for tests written against those tables: copyGet/copyAll
// read them and `seed` writes them through TEMP tables (identity-copies.mjs). Times come back as ISO text, rows in the
// order they were written (the audit's `seq`, SQLite's rowid before). An audit row written outside a transaction is
// written in the background: read it with auditAll/auditGet, which wait for those writes first.
import { oldShape as mirrorRows } from '../../../dist/db/old-sql.js';

export const auditCopies = {
  audit: {
    columns: 'id TEXT PRIMARY KEY, user_id TEXT NOT NULL, repository_id TEXT, action TEXT NOT NULL, resource_id TEXT NOT NULL, created_at TEXT NOT NULL',
    read: async pg => mirrorRows(await pg`SELECT id, user_id, repository_id, action, resource_id, created_at FROM audit ORDER BY seq`),
  },
  project_memory_migrations: {
    columns: 'memory_id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, note_path TEXT, status TEXT NOT NULL, migrated_at TEXT NOT NULL',
    read: async pg => mirrorRows(await pg`SELECT memory_id, repository_id, note_path, status, migrated_at FROM project_memory_migrations ORDER BY migrated_at, memory_id`),
  },
};
