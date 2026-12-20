// #138: two pull requests that each add the next migration number only collide in one tree (the merge group), where
// every process would then refuse to start (`two migrations share version N`). `npm run check` runs
// scripts/check-migrations.mjs, which applies the loader's own rules to db/migrations before any test runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrationFileName, migrationProblems } from '../../../scripts/check-migrations.mjs';

const script = join(process.cwd(), 'scripts/check-migrations.mjs');

// A checkout whose db/migrations holds the given files ({ target: [file, ...] }); returns its root.
function checkout(t, targets) {
  const root = mkdtempSync(join(tmpdir(), 'migration-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [target, files] of Object.entries(targets)) {
    mkdirSync(join(root, 'db/migrations', target), { recursive: true });
    for (const file of files) writeFileSync(join(root, 'db/migrations', target, file), 'SELECT 1;\n');
  }
  return root;
}
const check = cwd => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });

test('npm run check fails on a version that two files of one target share, naming both', t => {
  const root = checkout(t, { control: ['0054_delivery.sql', '0055_pr_steward.sql', '0055_review_learnings.sql'] });
  assert.deepEqual(migrationProblems(join(root, 'db/migrations')), ['control: version 0055 is shared by 0055_pr_steward.sql, 0055_review_learnings.sql']);
  const run = check(root);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /^Migration control: version 0055 is shared by 0055_pr_steward\.sql, 0055_review_learnings\.sql$/m);
  assert.ok(JSON.parse(readFileSync('package.json', 'utf8')).scripts.check.includes('node scripts/check-migrations.mjs'));
});

test('a .sql file the loader would refuse by its name fails too; other files are ignored', t => {
  const root = checkout(t, { control: ['0001_ok.sql', '0002-hyphen.sql', '3_short.sql', '0004_Upper.sql', 'README.md'] });
  assert.deepEqual(migrationProblems(join(root, 'db/migrations')), ['0002-hyphen.sql', '0004_Upper.sql', '3_short.sql']
    .map(file => `control/${file} is not named NNNN_<lowercase_name>.sql`));
  assert.equal(check(root).status, 1);
});

test('gaps, and the same version in different targets, are fine', t => {
  const root = checkout(t, { control: ['0001_a.sql', '0003_after_gap.sql'], manager: ['0001_manager.sql'] });
  const run = check(root);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /Migration file names and versions are unique/);
});

test('the repository passes, under the same file name rule as the loader', () => {
  assert.deepEqual(migrationProblems(join(process.cwd(), 'db/migrations')), []);
  const loader = /^const fileName = \/(.+)\/;$/m.exec(readFileSync('src/db/migrate.ts', 'utf8'));
  assert.equal(loader?.[1], migrationFileName.source, 'scripts/check-migrations.mjs and src/db/migrate.ts use one rule');
});
