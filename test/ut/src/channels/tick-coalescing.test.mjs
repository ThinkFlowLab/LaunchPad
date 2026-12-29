import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelEventSubscriptions } from '../../../../dist/channels/event-subscriptions.js';
import { ChannelSchedules } from '../../../../dist/channels/schedules.js';
import { ChannelEmployees } from '../../../../dist/channels/employees.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeSqlStore(onQuery) {
  return {
    pg: {
      sql: {
        unsafe: async (query, params) => onQuery(query, params),
      },
    },
  };
}

test('ChannelEventSubscriptions.tick() coalesces 200 concurrent callers, recovers from errors, and stops on close()', async () => {
  const store = fakeSqlStore(() => []);
  const host = { chatBusy: () => false };
  const subs = new ChannelEventSubscriptions(store, host, () => Date.now());

  let calls = 0;
  let active = 0;
  let maxConcurrent = 0;
  let gates = [deferred(), deferred()];
  let failOnCall = -1;

  subs.fanOut = async () => {
    const idx = calls++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    try {
      await (gates[idx]?.promise ?? Promise.resolve());
      if (idx === failOnCall) throw new Error(`fanout-failed-${idx}`);
      return 0;
    } finally {
      active--;
    }
  };

  // 1. 200 concurrent tick() calls share one queued promise and execute runTick() at most twice.
  const promises = Array.from({ length: 200 }, () => subs.tick());
  assert.equal(calls, 1);
  assert.equal(active, 1);
  assert.notEqual(promises[0], promises[1]);
  for (let i = 2; i < promises.length; i++) {
    assert.equal(promises[i], promises[1], `waiter #${i} must share the single coalesced promise`);
  }

  gates[0].resolve();
  await promises[0];
  await Promise.resolve();
  assert.equal(calls, 2);

  gates[1].resolve();
  await Promise.all(promises);
  assert.equal(calls, 2);
  assert.equal(maxConcurrent, 1);

  // 2. Error in first run rejects its caller while coalesced waiters still recover in the follow-up run.
  calls = 0;
  gates = [deferred(), deferred()];
  failOnCall = 0;
  const failing = subs.tick();
  const recovering = Array.from({ length: 20 }, () => subs.tick());
  gates[0].resolve();
  await assert.rejects(failing, /fanout-failed-0/);
  gates[1].resolve();
  await Promise.all(recovering);
  assert.equal(calls, 2);
  assert.equal(maxConcurrent, 1);

  // 3. close() stops any queued follow-up from starting while letting waiters and drain() finish cleanly.
  calls = 0;
  failOnCall = -1;
  gates = [deferred()];
  const inFlight = subs.tick();
  const queued = Array.from({ length: 20 }, () => subs.tick());
  subs.close();
  gates[0].resolve();
  await Promise.all([inFlight, ...queued]);
  await subs.drain();
  await subs.tick();
  assert.equal(calls, 1);
  assert.equal(maxConcurrent, 1);
});

test('ChannelSchedules.tick() prevents overlapping re-entrant scans and stops follow-up on close()', async () => {
  let queries = 0;
  let active = 0;
  let maxConcurrent = 0;
  // Each empty runTick() issues 2 queries (Phase 1 pending_dispatch + Phase 2 due active schedules).
  let firstGate = deferred();
  const store = fakeSqlStore(async () => {
    const idx = queries++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    try {
      if (idx === 0) await firstGate.promise;
      return [];
    } finally {
      active--;
    }
  });
  const schedules = new ChannelSchedules(store, { chatBusy: () => false }, () => Date.now());

  const promises = Array.from({ length: 50 }, () => schedules.tick());
  assert.equal(queries, 1);
  assert.equal(active, 1);
  for (let i = 2; i < promises.length; i++) {
    assert.equal(promises[i], promises[1]);
  }

  firstGate.resolve();
  await Promise.all(promises);
  // 2 passes (run #1 + 1 coalesced follow-up) * 2 queries per pass = 4 queries total, zero overlap.
  assert.equal(queries, 4);
  assert.equal(maxConcurrent, 1);

  // close() cancels any queued follow-up pass.
  queries = 0;
  firstGate = deferred();
  const p0 = schedules.tick();
  const p1 = schedules.tick();
  schedules.close();
  firstGate.resolve();
  await Promise.all([p0, p1]);
  await schedules.drain();
  await schedules.tick();
  // Phase 1 returned after close() so Phase 2 and the queued follow-up never run.
  assert.equal(queries, 1);
  assert.equal(maxConcurrent, 1);
});

test('ChannelEmployees.tick() prevents overlapping re-entrant scans and stops follow-up on close()', async () => {
  let queries = 0;
  let active = 0;
  let maxConcurrent = 0;
  let firstGate = deferred();
  const store = fakeSqlStore(async () => {
    const idx = queries++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    try {
      if (idx === 0) await firstGate.promise;
      return [];
    } finally {
      active--;
    }
  });
  const employees = new ChannelEmployees(store, () => { throw new Error('adapter should not be called'); });

  const promises = Array.from({ length: 50 }, () => employees.tick());
  assert.equal(queries, 1);
  assert.equal(active, 1);
  for (let i = 2; i < promises.length; i++) {
    assert.equal(promises[i], promises[1]);
  }

  firstGate.resolve();
  await Promise.all(promises);
  assert.equal(queries, 2);
  assert.equal(maxConcurrent, 1);

  // close() cancels any queued follow-up pass.
  queries = 0;
  firstGate = deferred();
  const p0 = employees.tick();
  const p1 = employees.tick();
  employees.close();
  firstGate.resolve();
  await Promise.all([p0, p1]);
  await employees.drain();
  await employees.tick();
  assert.equal(queries, 1);
  assert.equal(maxConcurrent, 1);
});
