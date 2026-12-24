// #342: a fixture that fails between starting its HTTP server and registering its cleanup used to leave the server
// listening, so the set process never exited and the runner had to stop it at BOT_TEST_SET_TIMEOUT. Fixtures now
// register their cleanup before the first step that can throw. This runs both shared fixtures in a nested test set
// whose BOT_TEST_DATABASE_URL points at a closed port, so each fixture call fails exactly when it opens its
// database; the set must end with a failure of its own, and the runner must not report a set still running after
// its limit. If the early cleanup registration of a shared fixture is ever moved back behind the database open,
// the leaked server keeps this nested run alive until the runner stops it and this test fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url)), runner = join(root, 'test/framework/test-sets.mjs');
const isWindows = process.platform === 'win32';

// Import specifiers must be file URLs: a plain join() path is parsed as a URL on Windows (drive letter = scheme).
const fixtureFile = `import { test } from 'node:test';
import { emptyRepositoryFixture } from ${JSON.stringify(pathToFileURL(join(root, 'test/fixtures/empty-repository-helpers.mjs')).href)};
import { createRealGitHubFixture } from ${JSON.stringify(pathToFileURL(join(root, 'test/fixtures/controlled-git-push-pr-fixture.mjs')).href)};
test('emptyRepositoryFixture fails and releases its server when the database is unreachable', async t => { await emptyRepositoryFixture(t); });
test('createRealGitHubFixture fails and releases its server when the database is unreachable', async t => { await createRealGitHubFixture(t); });
`;

// The runner works in the fixture directory, so its .tmp/ (timings, run directories) stays out of the checkout's own.
// If the nested runner never ends, the deadline kills it (POSIX: the process group, Windows: the whole tree with
// taskkill) and the test fails on its assertions instead of hanging this file's set.
function treeKill(pid) {
  if (isWindows) { try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ } }
  else try { process.kill(-pid, 'SIGKILL'); } catch {}
}

function start(dir, files, timeout) {
  // Nothing listens on port 1, and the template names let the nested runner skip its own server setup
  // (test/framework/postgres.mjs), so every fixture fails when it opens its database, without Docker.
  const env = { ...process.env, BOT_TEST_SET_TIMEOUT: String(timeout), BOT_TEST_JOBS: '1',
    BOT_TEST_DATABASE_URL: 'postgres://postgres:launchpad@127.0.0.1:1/postgres',
    BOT_TEST_DATABASE_TEMPLATE_CONTROL: 'tpl_control_unreachable', BOT_TEST_DATABASE_TEMPLATE_MANAGER: 'tpl_manager_unreachable',
    BOT_TEST_DATABASE_POOL: '0' };
  // A nested runner must not inherit the outer node --test context, or the fixtures are reported as skipped.
  delete env.NODE_TEST_CONTEXT; delete env.NODE_OPTIONS; delete env.BOT_TEST_REPORT; delete env.BOT_TEST_SUMMARY; delete env.BOT_TEST_SHARD;
  const child = spawn(process.execPath, [runner, ...files], { cwd: dir, env, windowsHide: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] }), output = [];
  const deadline = setTimeout(() => treeKill(child.pid), 90_000);
  child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
  const ended = new Promise((resolve, reject) => {
    child.on('error', error => { clearTimeout(deadline); reject(error); });
    child.on('close', code => { clearTimeout(deadline); resolve({ code, output: Buffer.concat(output).toString() }); });
  });
  return { child, ended };
}

test('a shared fixture that fails before its cleanup is registered releases its server instead of hanging the set', { timeout: 120_000 }, async t => {
  mkdirSync(join(root, '.tmp'), { recursive: true });
  const dir = mkdtempSync(join(root, '.tmp', 'fixture-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture-release.test.mjs');
  writeFileSync(file, fixtureFile);
  const { code, output } = await start(dir, [file], 30).ended;
  assert.equal(code, 1, output);
  assert.doesNotMatch(output, /^# set \S+ still running after/m);
  assert.match(output, /^# set fixture-release \(\S*fixture-release\.test\.mjs\) failed \(exit 1\), /m);
  assert.match(output, /^not ok \d+ - emptyRepositoryFixture fails and releases its server when the database is unreachable$/m);
  assert.match(output, /^not ok \d+ - createRealGitHubFixture fails and releases its server when the database is unreachable$/m);
  assert.match(output, /^# fail 2$/m);
});
