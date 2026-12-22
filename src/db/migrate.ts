import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from './database.js';

// Versioned schema migrations. Each database (control, manager) has a directory of files named NNNN_<name>.sql that
// run once, in order, recorded in schema_migrations. A process runs them at start, before it serves anything; a session
// advisory lock lets only one process migrate at a time. A file that already ran must never change: its checksum is
// compared on every start and a mismatch stops the process.
//
// A file whose first line is `-- migrate: no-transaction` runs outside a transaction (CREATE INDEX CONCURRENTLY,
// ALTER TYPE … ADD VALUE). Such a file holds exactly one statement, and must be safe to run again, because a crash
// after the statement and before its row in schema_migrations runs it a second time.
//
// A version below the highest recorded one never runs. A migration merged after migrations with higher numbers is
// therefore moved to the next free number, its name and content unchanged, and its old number is never reused. A
// database that recorded it under the old number still matches it by name and checksum: the row takes the new number
// and the file does not run again.

export type MigrationTarget = 'control' | 'manager';
export interface Migration { version: number; name: string; file: string; sql: string; checksum: string; transactional: boolean }
export interface MigrationResult { applied: string[]; current: number }

/** `db/migrations/<target>/` in the repository, and beside `dist/` in the images. */
export function migrationsDir(target: MigrationTarget): string {
  return fileURLToPath(new URL(`../../db/migrations/${target}/`, import.meta.url));
}

const fileName = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const noTransaction = /^--\s*migrate:\s*no-transaction\s*$/;

export function loadMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const match = fileName.exec(file);
    if (!match) throw new Error(`migration file ${file} is not named NNNN_<lowercase_name>.sql`);
    const sql = readFileSync(join(dir, file), 'utf8');
    const version = Number(match[1]);
    if (migrations.at(-1)?.version === version) throw new Error(`two migrations share version ${match[1]}`);
    migrations.push({
      version, name: match[2]!, file, sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
      transactional: !noTransaction.test(sql.split('\n', 1)[0]!.trim()),
    });
  }
  return migrations;
}

// Advisory locks are per database, so the control and manager databases migrate independently. "botm" as an int4.
const lockKey = 0x626f746d;

export async function migrate(pool: Sql, migrations: Migration[], log: (line: string) => void = line => console.error(line)): Promise<MigrationResult> {
  const reserved = await pool.reserve();
  try {
    // A migration may build an index on a large table: no statement limit while migrating.
    await reserved`SET statement_timeout = 0`;
    await reserved`SELECT pg_advisory_lock(${lockKey})`;
    try {
      await reserved`CREATE TABLE IF NOT EXISTS schema_migrations(
        version integer PRIMARY KEY,
        name text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`;
      const rows = await reserved<{ version: number; name: string; checksum: string }[]>`SELECT version, name, checksum FROM schema_migrations ORDER BY version`;
      const known = new Map(migrations.map(m => [m.version, m]));
      const done = new Set(rows.map(row => row.version)), moves: { from: number; to: Migration }[] = [];
      for (const row of rows) {
        const migration = known.get(row.version);
        if (!migration) {
          // A renumbered migration: the same name and content under a higher version that is not recorded yet.
          const moved = migrations.find(m => m.version > row.version && m.name === row.name && m.checksum === row.checksum && !done.has(m.version));
          // Any other version this build does not know means the database was migrated by a newer release: running an
          // older build on it would read tables it does not understand.
          if (!moved) throw new Error(`database has migration ${row.version} (${row.name}) that this build does not know; refusing to start an older build on a newer schema`);
          done.add(moved.version);
          moves.push({ from: row.version, to: moved });
          continue;
        }
        if (migration.checksum !== row.checksum) throw new Error(`migration ${migration.file} changed after it ran (checksum ${row.checksum.slice(0, 12)} → ${migration.checksum.slice(0, 12)}); add a new migration instead`);
      }
      // Order is judged by the versions recorded before any move, so a database that stopped at a migration's old
      // number still runs the ones numbered between its old and new number. Nothing is written until all checks pass.
      const highest = rows.at(-1)?.version ?? 0, pending = migrations.filter(m => !done.has(m.version));
      const early = pending.find(m => m.version < highest);
      if (early) throw new Error(`migration ${early.file} would run out of order; assign a new version`);
      if (moves.length) {
        await reserved`BEGIN`;
        try {
          for (const { from, to } of moves) await reserved`UPDATE schema_migrations SET version = ${to.version} WHERE version = ${from}`;
          await reserved`COMMIT`;
        } catch (error) {
          await reserved`ROLLBACK`.catch(() => {});
          throw error;
        }
        for (const { from, to } of moves) log(`[db] migration ${to.file} already ran as version ${from}; recorded under its new version`);
      }
      const applied: string[] = [];
      for (const migration of pending) {
        const started = Date.now();
        if (migration.transactional) {
          await reserved`BEGIN`;
          try {
            await reserved.unsafe(migration.sql).simple();
            await reserved`INSERT INTO schema_migrations(version, name, checksum) VALUES (${migration.version}, ${migration.name}, ${migration.checksum})`;
            await reserved`COMMIT`;
          } catch (error) {
            await reserved`ROLLBACK`.catch(() => {});
            throw new Error(`migration ${migration.file} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          }
        } else {
          try { await reserved.unsafe(migration.sql).simple(); }
          catch (error) { throw new Error(`migration ${migration.file} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
          await reserved`INSERT INTO schema_migrations(version, name, checksum) VALUES (${migration.version}, ${migration.name}, ${migration.checksum})`;
        }
        applied.push(migration.file);
        log(`[db] applied migration ${migration.file} in ${Date.now() - started} ms`);
      }
      return { applied, current: migrations.at(-1)?.version ?? 0 };
    } finally {
      await reserved`SELECT pg_advisory_unlock(${lockKey})`.catch(() => {});
      await reserved`RESET statement_timeout`.catch(() => {});
    }
  } finally {
    reserved.release();
  }
}
