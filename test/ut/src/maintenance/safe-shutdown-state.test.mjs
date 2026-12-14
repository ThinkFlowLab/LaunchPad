import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore } from '../../../fixtures/store.mjs';
import { SafeShutdown, readPauseStatus, requestPause, statusKey, requestKey, writePauseRow } from '../../../../dist/maintenance/safe-shutdown.js';

const quiet = { log: () => {} };
async function savedStatus(pause, store) {
  await pause.saved();
  return readPauseStatus(store);
}
const fixture = async t => { const store = await openStore(':memory:', randomBytes(32)); t.after(() => store.close()); return store; };

test('a pause closes admission, waits for the work it is given, and reports what paused', async t => {
  const store = await fixture(t), pause = new SafeShutdown(quiet); t.after(() => pause.reset());
  await pause.attach(store, 60_000);
  let work = [{ kind: 'task', id: 't1', detail: 'model' }, { kind: 'task', id: 't2' }];
  pause.provide('engine', () => work);
  assert.equal(pause.pausing, false);
  const started = pause.begin({ waitMs: 60_000, by: 'test' });
  assert.equal(pause.pausing, true);
  assert.equal(started.state, 'pausing');
  assert.deepEqual((await savedStatus(pause, store)).working.map(w => w.id), ['t1', 't2']);
  work = [work[1]]; pause.noted({ kind: 'task', id: 't1' }); pause.tick();
  assert.equal((await savedStatus(pause, store)).state, 'pausing');
  work = []; pause.noted({ kind: 'task', id: 't2' }); pause.tick();
  const status = (await savedStatus(pause, store));
  assert.equal(status.state, 'paused');
  assert.deepEqual(status.paused.map(p => p.id), ['t1', 't2']);
  // Admission stays closed after everything paused: only the next process, or a lifted pause, starts work again.
  assert.equal(pause.pausing, true);
});

test('at the limit the waiting runs are cut, and what still works is reported as not paused', async t => {
  const store = await fixture(t), pause = new SafeShutdown({ ...quiet, graceMs: 1000 }); t.after(() => pause.reset());
  await pause.attach(store, 60_000);
  pause.provide('engine', () => [{ kind: 'task', id: 'long', detail: 'running npm test' }]);
  let cuts = 0; pause.onLimit(() => cuts++);
  const { requested_at } = pause.begin({ waitMs: 1000, by: 'test' });
  pause.tick(requested_at + 500); assert.equal(cuts, 0);
  pause.tick(requested_at + 1000); assert.equal(cuts, 1);
  pause.tick(requested_at + 1500); assert.equal((await savedStatus(pause, store)).state, 'pausing');
  const settled = pause.settled();
  pause.tick(requested_at + 2100);
  assert.equal(await settled, 'timed_out');
  const status = (await savedStatus(pause, store));
  assert.equal(status.state, 'timed_out');
  assert.deepEqual(status.working.map(w => [w.id, w.detail]), [['long', 'running npm test']]);
  assert.equal(cuts, 1, 'a run is cut once');
  // A run that registers after the limit is cut at once.
  pause.onLimit(() => cuts++); await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(cuts, 2);
});

test('requests come through their own row; a cancel lifts the pause and wakes the listeners', { timeout: 15_000 }, async t => {
  const store = await fixture(t), pause = new SafeShutdown(quiet); t.after(() => pause.reset());
  await pause.attach(store, 60_000);
  // A notification may already own the poll. Wait for the pause and its cancellation whichever poll took them.
  const started = Promise.withResolvers();
  pause.provide('engine', () => { started.resolve(); return [{ kind: 'task', id: 'busy' }]; });
  let resumed = 0; pause.onResume(() => resumed++);
  const request = await requestPause(store, { action: 'pause', wait_ms: 120_000, by: 'cli' });
  await pause.poll();
  await started.promise;
  const status = (await savedStatus(pause, store));
  assert.deepEqual([status.id, status.state, status.by, status.deadline - status.requested_at], [request.id, 'pausing', 'cli', 120_000]);
  // The same request is not taken twice; a second pause request while one is on keeps the first one's limit.
  await pause.poll(); assert.equal((await savedStatus(pause, store)).id, request.id);
  const settled = pause.settled();
  const cancel = await requestPause(store, { action: 'cancel', by: 'cli' });
  await pause.poll();
  assert.equal(await settled, 'cancelled');
  assert.equal(pause.pausing, false);
  assert.equal(resumed, 1);
  assert.deepEqual([(await savedStatus(pause, store)).state, (await savedStatus(pause, store)).cancel_request], ['cancelled', cancel.id]);
});

test('a new process never starts paused: it closes the old status and ignores a request older than itself', async t => {
  const store = await fixture(t);
  await writePauseRow(store.pg.pool, statusKey, { id: 'old', state: 'paused', by: 'cli', paused: [{ kind: 'task', id: 't' }], working: [] });
  await writePauseRow(store.pg.pool, requestKey, { id: 'stale', action: 'pause', by: 'cli', at: Date.now() - 60_000 });
  const lines = [], pause = new SafeShutdown({ log: line => lines.push(line) }); t.after(() => pause.reset());
  await pause.attach(store, 60_000); pause.tick();
  assert.equal(pause.pausing, false);
  assert.deepEqual([(await savedStatus(pause, store)).id, (await savedStatus(pause, store)).state], ['old', 'ended']);
  assert.match(lines.join('\n'), /previous pause old \(paused, by cli\) ended by start-up: 1 paused/);
});

test('a process the deploy never replaced lifts its own pause after the release interval', async t => {
  const store = await fixture(t), pause = new SafeShutdown({ ...quiet, releaseAfterMs: 5000 }); t.after(() => pause.reset());
  await pause.attach(store, 60_000);
  pause.provide('engine', () => []);
  const { requested_at } = pause.begin({ waitMs: 60_000, by: 'cli' });
  assert.equal((await savedStatus(pause, store)).state, 'paused');
  const finished = (await savedStatus(pause, store)).finished_at;
  pause.tick(finished + 4000); assert.equal(pause.pausing, true);
  pause.tick(finished + 5000);
  assert.equal(pause.pausing, false);
  assert.match((await savedStatus(pause, store)).reason, /not_replaced/);
  assert.ok(requested_at <= finished);
});

test('a work source that fails counts as still working, so a broken report never reads as everything paused', async t => {
  const store = await fixture(t), lines = [], pause = new SafeShutdown({ log: line => lines.push(line) }); t.after(() => pause.reset());
  await pause.attach(store, 60_000);
  let broken = true;
  pause.provide('engine', () => { if (broken) throw new Error('no such column: active_role'); return []; });
  pause.begin({ waitMs: 60_000, by: 'test' });
  const status = (await savedStatus(pause, store));
  assert.equal(status.state, 'pausing');
  assert.deepEqual(status.working.map(w => [w.kind, w.id]), [['source_error', 'engine']]);
  assert.match(lines.join('\n'), /work source engine failed: no such column: active_role/);
  broken = false; pause.tick();
  assert.equal((await savedStatus(pause, store)).state, 'paused');
});
