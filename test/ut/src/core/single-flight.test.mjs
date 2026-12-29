import test from 'node:test';
import assert from 'node:assert/strict';
import { SingleFlightRunner } from '../../../../dist/core/single-flight.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('SingleFlightRunner coalesces 200 concurrent callers with O(1) shared queued promise and zero overlap', async () => {
  let runs = 0;
  let active = 0;
  let maxConcurrent = 0;
  const gates = [deferred(), deferred()];

  const runner = new SingleFlightRunner(async () => {
    const idx = runs++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    try {
      await (gates[idx]?.promise ?? Promise.resolve());
    } finally {
      active--;
    }
  });

  const promises = Array.from({ length: 200 }, () => runner.run());
  assert.equal(runs, 1);
  assert.equal(active, 1);
  assert.equal(runner.active, true);
  assert.notEqual(promises[0], promises[1]);
  for (let i = 2; i < promises.length; i++) {
    assert.equal(promises[i], promises[1], `caller #${i} must share the exact same queued promise`);
  }

  gates[0].resolve();
  await promises[0];
  // Wait a microtask so the coalesced follow-up has entered work().
  await Promise.resolve();
  assert.equal(runs, 2);
  assert.equal(active, 1);

  gates[1].resolve();
  await Promise.all(promises);
  assert.equal(runs, 2);
  assert.equal(maxConcurrent, 1);
  assert.equal(runner.active, false);

  // Subsequent call after idle runs cleanly.
  await runner.run();
  assert.equal(runs, 3);
  assert.equal(maxConcurrent, 1);
});

test('SingleFlightRunner coalesces a second burst during follow-up into one additional run', async () => {
  let runs = 0;
  let active = 0;
  let maxConcurrent = 0;
  const gates = [deferred(), deferred(), deferred()];
  const entered = [deferred(), deferred(), deferred()];

  const runner = new SingleFlightRunner(async () => {
    const idx = runs++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    entered[idx].resolve();
    try {
      await gates[idx].promise;
    } finally {
      active--;
    }
  });

  const wave1 = Array.from({ length: 50 }, () => runner.run());
  await entered[0].promise;
  gates[0].resolve();
  await entered[1].promise;

  // Wave 2 arrives while the coalesced run #2 is executing.
  const wave2 = Array.from({ length: 50 }, () => runner.run());
  for (let i = 1; i < wave2.length; i++) {
    assert.equal(wave2[i], wave2[0]);
  }
  assert.notEqual(wave2[0], wave1[1]);

  gates[1].resolve();
  await Promise.all(wave1);
  await entered[2].promise;
  gates[2].resolve();
  await Promise.all(wave2);

  assert.equal(runs, 3);
  assert.equal(maxConcurrent, 1);
  assert.equal(runner.active, false);
});

test('SingleFlightRunner coalesces synchronous re-entrancy inside work without overlapping', async () => {
  let runs = 0;
  let active = 0;
  let maxConcurrent = 0;
  let reentrantPromise;

  const runner = new SingleFlightRunner(async () => {
    const idx = runs++;
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    try {
      if (idx === 0) reentrantPromise = runner.run();
      await Promise.resolve();
    } finally {
      active--;
    }
  });

  await runner.run();
  await reentrantPromise;
  assert.equal(runs, 2);
  assert.equal(maxConcurrent, 1);
  assert.equal(runner.active, false);
});

test('SingleFlightRunner recovers cleanly from async rejections and sync throws without stranding queued waiters', async () => {
  let runs = 0;
  const firstGate = deferred();
  const runner = new SingleFlightRunner(async () => {
    const idx = runs++;
    if (idx === 0) {
      await firstGate.promise;
      throw new Error('run-0-boom');
    }
  });

  const first = runner.run();
  const waiters = Array.from({ length: 20 }, () => runner.run());
  assert.equal(waiters[0], waiters[19]);

  firstGate.resolve();
  await assert.rejects(first, /run-0-boom/);
  // All coalesced waiters still trigger run #2 and resolve cleanly.
  await Promise.all(waiters);
  assert.equal(runs, 2);
  assert.equal(runner.active, false);

  // Sync throw followed by async rejection never leaves queued stuck on a rejected promise.
  let throwRuns = 0;
  const flaky = new SingleFlightRunner(() => {
    const idx = throwRuns++;
    if (idx === 0) throw new Error('sync-boom');
    if (idx === 1) return Promise.reject(new Error('async-boom'));
    return Promise.resolve();
  });

  const p0 = flaky.run();
  const p1 = flaky.run();
  await assert.rejects(p0, /sync-boom/);
  await assert.rejects(p1, /async-boom/);
  assert.equal(flaky.active, false);
  await flaky.run();
  assert.equal(throwRuns, 3);
  assert.equal(flaky.active, false);

  // onError forwards failures without rejecting callers and still executes queued follow-up.
  const seenErrors = [];
  let sinkRuns = 0;
  const sinkGate = deferred();
  const withSink = new SingleFlightRunner(async () => {
    const idx = sinkRuns++;
    if (idx === 0) {
      await sinkGate.promise;
      throw new Error('sink-boom');
    }
  }, { onError: error => { seenErrors.push(error.message); } });

  const s0 = withSink.run();
  const s1 = withSink.run();
  sinkGate.resolve();
  await Promise.all([s0, s1]);
  assert.deepEqual(seenErrors, ['sink-boom']);
  assert.equal(sinkRuns, 2);
  assert.equal(withSink.active, false);
});

test('SingleFlightRunner respects stop() and isStopped() without launching queued follow-ups', async () => {
  let runs = 0;
  const gate = deferred();
  const runner = new SingleFlightRunner(async () => {
    runs++;
    await gate.promise;
  });

  const first = runner.run();
  const waiters = Array.from({ length: 50 }, () => runner.run());
  runner.stop();

  // Calls after stop() resolve immediately without running work.
  await runner.run();
  gate.resolve();
  await Promise.all([first, ...waiters]);
  await runner.drain();
  assert.equal(runs, 1);
  assert.equal(runner.active, false);

  // External isStopped predicate prevents follow-ups and future runs too.
  let externalStopped = false;
  let extRuns = 0;
  const extGate = deferred();
  const extRunner = new SingleFlightRunner(async () => {
    extRuns++;
    await extGate.promise;
  }, { isStopped: () => externalStopped });

  const e0 = extRunner.run();
  const e1 = extRunner.run();
  externalStopped = true;
  extGate.resolve();
  await Promise.all([e0, e1]);
  await extRunner.run();
  assert.equal(extRuns, 1);
  assert.equal(extRunner.active, false);

  // drain() resolves cleanly even if an in-flight run rejects.
  const errGate = deferred();
  const errRunner = new SingleFlightRunner(async () => {
    await errGate.promise;
    throw new Error('drain-error');
  });
  const failing = errRunner.run();
  failing.catch(() => {});
  const draining = errRunner.drain();
  errGate.resolve();
  await draining;
  assert.equal(errRunner.active, false);
});
