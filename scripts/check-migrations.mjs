// Read-only pre-merge check of the versioned schema migrations in db/migrations/<target>/. At process start,
// loadMigrations() in src/db/migrate.ts refuses a .sql file that is not named NNNN_<lowercase_name>.sql and two files that
// share a version. Two pull requests that each add the next free number pass on their own and only collide once both are
// in one tree, which is the merge group of the second. There this check (part of `npm run check`) fails and names the
// files, instead of every database test failing to build its template. Gaps in the numbering are allowed.
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The file name rule of loadMigrations() in src/db/migrate.ts; a test keeps the two equal. */
export const migrationFileName = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** One line per problem in the target directories under `root`: a misnamed .sql file, or a version of several files. */
export function migrationProblems(root) {
  const problems = [];
  const targets = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  for (const target of targets) {
    const byVersion = new Map();
    for (const file of readdirSync(join(root, target)).filter(name => name.endsWith('.sql')).sort()) {
      const version = migrationFileName.exec(file)?.[1];
      if (version) byVersion.set(version, [...byVersion.get(version) ?? [], file]);
      else problems.push(`${target}/${file} is not named NNNN_<lowercase_name>.sql`);
    }
    for (const [version, files] of byVersion)
      if (files.length > 1) problems.push(`${target}: version ${version} is shared by ${files.join(', ')}`);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = migrationProblems(resolve('db/migrations'));
  for (const problem of problems) console.error(`Migration ${problem}`);
  if (problems.length) process.exitCode = 1;
  else console.log('Migration file names and versions are unique');
}
