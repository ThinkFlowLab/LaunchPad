// Read-only pre-merge check for versioned schema migrations. `src/db/migrate.ts` loads each target directory
// (`control`, `manager`) in filename order and refuses two files that share a four-digit version prefix
// (`two migrations share version N`). Parallel pull requests can each pick the same next number and only collide after
// merge, at process start. This check catches that collision in `npm run check`; it deliberately does not require
// consecutive versions because gaps are allowed when a migration is removed or renumbered.
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The filename rule enforced by `loadMigrations()` in `src/db/migrate.ts`. */
export const migrationFileName = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/**
 * Find four-digit migration version prefixes used by more than one file in the same target directory.
 * Returns groups ordered by target and version, each with the target directory and its conflicting filenames.
 */
export function findDuplicateMigrationVersions(migrationsRoot) {
  const duplicates = [];
  if (!existsSync(migrationsRoot)) return duplicates;
  const targets = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const target of targets) {
    const dir = join(migrationsRoot, target.name);
    const byVersion = new Map();
    for (const file of readdirSync(dir).sort()) {
      const match = migrationFileName.exec(file);
      if (!match) continue;
      const version = match[1];
      const files = byVersion.get(version) ?? [];
      files.push(file);
      byVersion.set(version, files);
    }
    for (const [version, files] of [...byVersion].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      if (files.length > 1) duplicates.push({ target: target.name, version, dir, files });
    }
  }
  return duplicates;
}

export function checkMigrationVersions(migrationsRoot = resolve(process.cwd(), 'db/migrations')) {
  return findDuplicateMigrationVersions(migrationsRoot);
}

function main() {
  try {
    const duplicates = checkMigrationVersions();
    if (duplicates.length) {
      for (const duplicate of duplicates)
        console.error(`Migration version ${duplicate.version} is shared by multiple files in ${duplicate.dir}: ${duplicate.files.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    console.log('Migration version prefixes are unique');
  } catch (error) {
    console.error(`Migration version check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
