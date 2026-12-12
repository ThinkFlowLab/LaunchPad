import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { SafeShutdown, safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { harness, setup } from '../../../fixtures/helpers.mjs';
import { auditGet } from '../../../fixtures/identity-copies.mjs';

// The deploy's CLI (#1463) runs next to the control plane and talks to it only through PostgreSQL: it writes a
// request, the running process takes it up and writes its progress back.
async function cliFixture(t, work, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'safe-shutdown-')), database = join(directory, 'control.sqlite');
  const store = await openStore(database, randomBytes(32)), pause = new SafeShutdown({ log: () => {}, graceMs: 200, ...options });
  await pause.attach(store, 100); pause.provide('engine', work);
  t.after(() => { pause.reset(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  // onOutput sees the CLI's progress as it is printed, so a test can change the work only after the CLI saw it.
  const cli = (args, onOutput = () => {}) => new Promise(resolve => {
    const child = spawn(process.execPath, ['dist/safe-shutdown.js', ...args], { env: { ...process.env, BOT_DATABASE_URL: storeDatabaseUrl(database) } });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += chunk; onOutput(out); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
  return { pause, cli };
}

test('the CLI exits 0 once everything paused, and the pause stays on until the process goes', async t => {
  let work = [{ kind: 'task', id: 't1', detail: 'model' }];
  const f = await cliFixture(t, () => work);
  const { code, out } = await f.cli(['--wait', '30s'], seen => { if (/still working: task t1/.test(seen)) work = []; });
  assert.equal(code, 0, out);
  assert.match(out, /still working: task t1/);
  assert.match(out, /everything paused/);
  assert.equal(f.pause.pausing, true);
  // A second call follows the pause already on instead of starting another.
  const again = await f.cli(['--wait', '30s']);
  assert.equal(again.code, 0); assert.match(again.out, /following the pause already on \(paused, by cli\)/);
});

test('the CLI exits 3 at the limit and names, as Actions warnings, what did not pause; --cancel lifts the pause', async t => {
  const f = await cliFixture(t, () => [{ kind: 'task', id: 'long', label: 'task.request #7', detail: 'running npm test' }]);
  const { code, out } = await f.cli(['--wait', '1s', '--annotate']);
  assert.equal(code, 3, out);
  assert.match(out, /not paused: task long task\.request #7 \(running npm test\)/);
  assert.match(out, /^::warning title=Safe shutdown: not paused::task long task\.request #7 \(running npm test\) keeps the interrupted handling of a restart$/m);
  const cancelled = await f.cli(['--cancel']);
  assert.equal(cancelled.code, 0, cancelled.out);
  assert.match(cancelled.out, /pause lifted/);
  assert.equal(f.pause.pausing, false);
  const none = await f.cli(['--cancel']);
  assert.deepEqual([none.code, /no pause is on/.test(none.out)], [0, true]);
});

test('the CLI refuses a bad limit', async t => {
  const f = await cliFixture(t, () => []);
  for (const args of [['--wait', 'soon'], ['--wait', '0s'], ['--bogus']]) {
    const { code, out } = await f.cli(args);
    assert.equal(code, 1, args.join(' ') + ': ' + out);
  }
  assert.equal(f.pause.pausing, false);
});

test('super administrators pause and lift through the admin API', async t => {
  t.after(() => safeShutdown.reset());
  const h = await harness(t), { admin } = await setup(h);
  assert.equal((await admin('/api/maintenance/safe-shutdown', 'POST', { wait_seconds: 0 })).status, 400);
  const started = await admin('/api/maintenance/safe-shutdown', 'POST', { wait_seconds: 600 });
  assert.equal(started.status, 202, JSON.stringify(started.value));
  assert.equal(started.value.pausing, true);
  assert.ok(started.value.status.deadline - started.value.status.requested_at === 600_000);
  const read = await admin('/api/maintenance/safe-shutdown', 'GET');
  assert.deepEqual([read.status, read.value.pausing], [200, true]);
  const lifted = await admin('/api/maintenance/safe-shutdown', 'DELETE', {});
  assert.deepEqual([lifted.status, lifted.value.pausing, lifted.value.status.state], [200, false, 'cancelled']);
  assert.ok((await auditGet(h.store, "SELECT 1 FROM audit WHERE action='maintenance.safe_shutdown' AND resource_id='pause'")));
});
