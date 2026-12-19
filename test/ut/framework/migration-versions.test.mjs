// The migration loader rejects two files with the same four-digit version prefix when a process starts, which turns a
// parallel-PR version collision into a startup failure after merge. The pre-merge check catches that collision in
// `npm run check` instead, while still accepting version gaps left by removed or renumbered migrations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDuplicateMigrationVersions } from '../../../scripts/check-migrations.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'scripts/check-migrations.mjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-versions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function migration(dir, target, file, sql = 'SELECT 1;\n') {
  const targetDir = join(dir, 'db', 'migrations', target);
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, file), sql);
}

function cli(cwd) {
  return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
}

test('duplicate four-digit versions are reported with their target directory and conflicting files', t => {
  const dir = fixture(t);
  migration(dir, 'control', '0001_alpha.sql');
  migration(dir, 'control', '0002_other.sql');
  migration(dir, 'control', '0001_gamma.sql');

  assert.deepEqual(findDuplicateMigrationVersions(join(dir, 'db', 'migrations')), [
    { target: 'control', version: '0001', dir: join(dir, 'db', 'migrations', 'control'), files: ['0001_alpha.sql', '0001_gamma.sql'] },
  ]);

  const result = cli(dir);
  assert.notEqual(result.status, 0, `duplicate versions must fail the check:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /control/);
  assert.match(result.stderr, /0001_alpha\.sql/);
  assert.match(result.stderr, /0001_gamma\.sql/);
  assert.doesNotMatch(result.stderr, /0002_other\.sql/);
});

test('version gaps and identical versions in separate target directories pass', t => {
  const dir = fixture(t);
  for (const file of ['0001_alpha.sql', '0003_gap.sql', '0052_tail.sql']) migration(dir, 'control', file);
  migration(dir, 'manager', '0001_manager.sql');

  assert.deepEqual(findDuplicateMigrationVersions(join(dir, 'db', 'migrations')), []);
  const result = cli(dir);
  assert.equal(result.status, 0, `valid migrations must pass:\n${result.stdout}\n${result.stderr}`);
});

test('the repository migration directories pass the check', () => {
  assert.deepEqual(findDuplicateMigrationVersions(join(root, 'db', 'migrations')), []);
  const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `repository migrations must pass:\n${result.stdout}\n${result.stderr}`);
});
