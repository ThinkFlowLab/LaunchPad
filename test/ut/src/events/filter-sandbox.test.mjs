import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  closeEventFilterSandbox,
  configureEventFilterSandboxForTest,
  dryRunFilterScript,
  evaluateFilterScript,
  getEventFilterSandboxStatsForTest,
  PLATFORM_EVENT_SCHEMA_REGISTRY,
  validateFilterScript,
} from '../../../../dist/events/index.js';
import { startScriptClock } from '../../../../dist/events/sandbox-worker.js';

after(async () => {
  await closeEventFilterSandbox();
});

const prEnvelope = PLATFORM_EVENT_SCHEMA_REGISTRY['pull_request.opened'].example;
const wfEnvelope = PLATFORM_EVENT_SCHEMA_REGISTRY['workflow_run.completed'].example;

test('QuickJS WASM sandbox evaluates all four states (ignore/match/unknown/error) and built-in pure helpers', async () => {
  const script = `
    function filter(event, helpers) {
      if (event.event_type === 'pull_request.opened') {
        if (helpers.hasLabel(event.data.labels, 'SECURITY') && helpers.anyPathMatch(event.data.changed_files, ['src/auth/**'])) {
          return { decision: 'match', reason: 'Auth security PR matched', tags: ['security', 'auth'] };
        }
        return { decision: 'ignore', reason: 'Non-security PR' };
      }
      if (helpers.glob(event.data.workflow_run_name, 'L3 UI E2E*', true)) {
        return { decision: 'unknown', reason: 'Needs assistant triage for flaky E2E', tags: ['e2e'] };
      }
      return { decision: 'error', reason: 'Unexpected workflow shape' };
    }
  `;

  const check = await validateFilterScript(script);
  assert.equal(check.valid, true, check.reason);
  assert.deepEqual(check.dependencies, ['pr.changed_files']);

  const rMatch = await evaluateFilterScript(script, prEnvelope);
  assert.equal(rMatch.decision, 'match');
  assert.equal(rMatch.reason, 'Auth security PR matched');
  assert.deepEqual(rMatch.tags, ['security', 'auth']);

  const rIgnore = await evaluateFilterScript(script, {
    ...prEnvelope,
    data: { ...prEnvelope.data, labels: ['docs'], changed_files: ['README.md'] },
  });
  assert.equal(rIgnore.decision, 'ignore');

  const rUnknown = await evaluateFilterScript(script, wfEnvelope);
  assert.equal(rUnknown.decision, 'unknown');
  assert.deepEqual(rUnknown.tags, ['e2e']);

  const rError = await evaluateFilterScript(script, {
    ...wfEnvelope,
    data: { ...wfEnvelope.data, workflow_run_name: 'Unit' },
  });
  assert.equal(rError.decision, 'error');
  assert.ok(rError.fingerprint);
});

test('QuickJS WASM sandbox blocks infinite loops, ReDoS, memory bombs, and deep recursion within tight bounds', async () => {
  // 1. Infinite loop killed in ~80ms
  const startedLoop = Date.now();
  const loopRes = await evaluateFilterScript(
    'function filter() { while (true) {} }',
    prEnvelope,
    { timeoutMs: 60 },
  );
  const loopElapsed = Date.now() - startedLoop;
  assert.equal(loopRes.decision, 'error');
  assert.equal(loopRes.error_code, 'timeout');
  assert.ok(loopElapsed < 2000, `infinite loop took too long (${loopElapsed}ms)`);

  // 2. Catastrophic backtracking ReDoS killed by interrupt handler
  const startedRedos = Date.now();
  const redosRes = await evaluateFilterScript(
    'function filter() { /^(a+)+$/.test("a".repeat(32) + "!"); return { decision: "match", reason: "ok" }; }',
    prEnvelope,
    { timeoutMs: 60 },
  );
  const redosElapsed = Date.now() - startedRedos;
  assert.equal(redosRes.decision, 'error');
  assert.equal(redosRes.error_code, 'timeout');
  assert.ok(redosElapsed < 2000, `ReDoS took too long (${redosElapsed}ms)`);

  // 3. Memory bombs (strings + TypedArrays) hit hard WASM linear memory & QuickJS 16 MiB cap
  const strOomRes = await evaluateFilterScript(
    'function filter() { const arr = []; for (let i = 0; i < 200; i++) arr.push(String(i) + "x".repeat(512 * 1024)); return { decision: "match", reason: "ok" }; }',
    prEnvelope,
    { timeoutMs: 100 },
  );
  assert.equal(strOomRes.decision, 'error');
  assert.ok(strOomRes.error_code === 'memory_limit' || strOomRes.error_code === 'timeout', `unexpected code: ${strOomRes.error_code}`);

  const bufOomRes = await evaluateFilterScript(
    'function filter() { const arr = []; for (let i = 0; i < 64; i++) arr.push(new Uint8Array(1024 * 1024).fill(i)); return { decision: "match", reason: "ok" }; }',
    prEnvelope,
    { timeoutMs: 100 },
  );
  assert.equal(bufOomRes.decision, 'error');
  assert.equal(bufOomRes.error_code, 'memory_limit');

  // Verify sandbox recovers cleanly after OOM
  const afterOomRes = await evaluateFilterScript(
    'function filter() { return { decision: "match", reason: "recovered" }; }',
    prEnvelope,
  );
  assert.equal(afterOomRes.decision, 'match');
  assert.equal(afterOomRes.reason, 'recovered');

  // 4. Deep recursion hits 512 KiB stack cap
  const stackRes = await evaluateFilterScript(
    'function recurse(n) { return recurse(n + 1); } function filter() { recurse(0); }',
    prEnvelope,
    { timeoutMs: 80 },
  );
  assert.equal(stackRes.decision, 'error');
  assert.equal(stackRes.error_code, 'memory_limit');
});

// Older Node.js versions keep the wall time limit.
const cpuLimit = { skip: !process.threadCpuUsage && 'process.threadCpuUsage needs Node.js 22.19' };
test('the script time limit counts CPU time, so waiting for a core does not use it up', cpuLimit, () => {
  // Atomics.wait blocks this thread without using CPU, as a busy machine does to a sandbox worker.
  const waitWithoutCpu = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  const waiting = startScriptClock(50);
  waitWithoutCpu(200);
  assert.equal(waiting(), false, 'waited 200 ms, used almost no CPU');

  const working = startScriptClock(50);
  const cpuAtStart = process.threadCpuUsage();
  let used;
  do used = process.threadCpuUsage(cpuAtStart);
  while (used.user + used.system < 60_000);
  assert.equal(working(), true, 'used 60 ms of CPU');

  const stalled = startScriptClock(50);
  waitWithoutCpu(1_050);
  assert.equal(stalled(), true, 'the wall time limit of one second still applies');
});

test('QuickJS WASM sandbox prevents host escape, freezes inputs, and leaves zero state across executions', async () => {
  // No host globals (process, require, fetch, setTimeout, Buffer, WebAssembly) and constructor escape fails.
  const escapeRes = await evaluateFilterScript(`
    function filter(event, helpers) {
      const present = [];
      for (const name of ['process', 'require', 'fetch', 'setTimeout', 'setInterval', 'Buffer', 'WebAssembly', 'Deno', 'Bun']) {
        if (typeof globalThis[name] !== 'undefined') present.push(name);
      }
      if (present.length) return { decision: 'error', reason: 'leaked:' + present.join(',') };
      let escaped = false;
      try {
        const fn = ({}).constructor.constructor('return typeof process !== "undefined"');
        escaped = Boolean(fn());
      } catch {}
      if (escaped) return { decision: 'error', reason: 'constructor_escape' };
      // Frozen event & helpers cannot be mutated
      try { event.data.title = 'mutated'; } catch {}
      if (event.data.title === 'mutated') return { decision: 'error', reason: 'event_not_frozen' };
      try { helpers.glob = null; } catch {}
      if (typeof helpers.glob !== 'function') return { decision: 'error', reason: 'helpers_not_frozen' };
      // Attempt prototype pollution & global mutation (must NOT leak to next execution!)
      Object.prototype.__sandboxPolluted = 'yes';
      globalThis.__sandboxLeaked = 'secret';
      return { decision: 'match', reason: 'sandbox clean' };
    }
  `, prEnvelope);
  assert.equal(escapeRes.decision, 'match', escapeRes.reason);

  // Verify subsequent execution runs in a brand-new Runtime/Context with zero leftover prototype or global state.
  const isolationRes = await evaluateFilterScript(`
    function filter() {
      if (({}).__sandboxPolluted || globalThis.__sandboxLeaked) {
        return { decision: 'error', reason: 'cross_execution_leak' };
      }
      return { decision: 'ignore', reason: 'clean isolated context' };
    }
  `, prEnvelope);
  assert.equal(isolationRes.decision, 'ignore', isolationRes.reason);
});

test('QuickJS WASM sandbox normalizes syntax errors with line numbers, invalid returns, async functions, and size caps', async () => {
  // Syntax error & exact line number
  const syntaxRes = await validateFilterScript('const a = 1;\nfunction filter(event) {\n  return { ;\n}');
  assert.equal(syntaxRes.valid, false);
  assert.equal(syntaxRes.error_code, 'syntax_error');
  assert.equal(syntaxRes.line, 3);

  // Missing filter function
  const missingFn = await validateFilterScript('const x = 42;');
  assert.equal(missingFn.valid, false);
  assert.equal(missingFn.error_code, 'missing_filter_function');

  // Runtime error reports exact 1-indexed line in filter.js for throws and invalid calls
  const throwRes = await evaluateFilterScript(
    'function filter(event) {\n  const x = null;\n  throw new TypeError("missing field");\n}',
    prEnvelope,
  );
  assert.equal(throwRes.decision, 'error');
  assert.equal(throwRes.error_code, 'runtime_error');
  assert.equal(throwRes.line, 3);
  assert.ok(throwRes.fingerprint);

  const nullPropRes = await evaluateFilterScript(
    'function filter(event) {\n  const x = null;\n  return x.missing.prop;\n}',
    prEnvelope,
  );
  assert.equal(nullPropRes.decision, 'error');
  assert.equal(nullPropRes.error_code, 'runtime_error');
  assert.ok(typeof nullPropRes.line === 'number' && nullPropRes.line >= 1);
  assert.ok(nullPropRes.fingerprint);

  // Invalid return shapes & async function returning Promise
  for (const badScript of [
    'function filter() { return null; }',
    'function filter() { return []; }',
    'function filter() { return { decision: "allow", reason: "wrong enum" }; }',
    'function filter() { return { decision: "match", reason: "   " }; }',
    'function filter() { return { decision: "match", reason: "ok", tags: "not-array" }; }',
    'async function filter() { return { decision: "match", reason: "async forbidden" }; }',
  ]) {
    const res = await evaluateFilterScript(badScript, prEnvelope);
    assert.equal(res.decision, 'error', `expected error for ${badScript}`);
    assert.equal(res.error_code, 'invalid_return', `expected invalid_return for ${badScript}, got ${res.error_code}`);
  }

  // Script > 16 KiB rejected
  const hugeScript = 'function filter() { return { decision: "match", reason: "' + 'a'.repeat(17 * 1024) + '" }; }';
  const hugeCheck = await validateFilterScript(hugeScript);
  assert.equal(hugeCheck.valid, false);
  assert.equal(hugeCheck.error_code, 'script_too_large');

  // Event > 128 KiB rejected
  const hugeEnvelope = {
    ...prEnvelope,
    data: { ...prEnvelope.data, body_excerpt: 'z'.repeat(140 * 1024) },
  };
  const hugeEventRes = await evaluateFilterScript('function filter() { return { decision: "match", reason: "ok" }; }', hugeEnvelope);
  assert.equal(hugeEventRes.decision, 'error');
  assert.equal(hugeEventRes.error_code, 'event_too_large');
});

test('dryRunFilterScript returns accurate four-state counts and stable error fingerprints across batch events', async () => {
  const script = `
    function filter(event) {
      const n = event.data.pr_number;
      if (n === 1) return { decision: 'ignore', reason: 'ignored #1' };
      if (n === 2) return { decision: 'match', reason: 'matched #2', tags: ['hot'] };
      if (n === 3) return { decision: 'unknown', reason: 'unclear #3' };
      throw new TypeError('boom on pr ' + n);
    }
  `;
  const envs = [1, 2, 3, 4, 5].map(n => ({
    ...prEnvelope,
    dedup_key: `pr:${n}:opened`,
    data: { ...prEnvelope.data, pr_number: n },
  }));
  const summary = await dryRunFilterScript(script, envs);
  assert.equal(summary.total, 5);
  assert.equal(summary.evaluated, 5);
  assert.equal(summary.truncated_by_budget, false);
  assert.deepEqual(summary.counts, { ignore: 1, match: 1, unknown: 1, error: 2 });
  assert.equal(summary.results[3].decision, 'error');
  assert.equal(summary.results[4].decision, 'error');
  assert.equal(
    summary.results[3].fingerprint,
    summary.results[4].fingerprint,
    'identical runtime error on different PR numbers must fold to the same fingerprint',
  );
});

test('EventFilterSandboxPool enforces bounded queue limit and rejects overflow cleanly', async t => {
  await configureEventFilterSandboxForTest({ maxWorkers: 1, maxQueueSize: 1 });
  t.after(async () => {
    await configureEventFilterSandboxForTest(null);
  });

  // Occupy the single worker with a slow-spinning script so concurrent submissions pile into the queue.
  const slowScript = 'function filter() { const end = Date.now() + 120; while (Date.now() < end) {} return { decision: "match", reason: "slow" }; }';
  const fastScript = 'function filter() { return { decision: "match", reason: "fast" }; }';

  const jobs = [
    evaluateFilterScript(slowScript, prEnvelope, { timeoutMs: 250 }),
    evaluateFilterScript(fastScript, prEnvelope, { timeoutMs: 250 }),
    evaluateFilterScript(fastScript, prEnvelope, { timeoutMs: 250 }),
    evaluateFilterScript(fastScript, prEnvelope, { timeoutMs: 250 }),
  ];
  const results = await Promise.all(jobs);
  const overflowed = results.filter(r => r.decision === 'error' && r.error_code === 'sandbox_error' && /queue limit exceeded/i.test(r.reason));
  assert.ok(overflowed.length >= 1, `expected at least one queue overflow rejection, got: ${JSON.stringify(results)}`);
  assert.ok(getEventFilterSandboxStatsForTest().rejectedOverflow >= 1);

  // Pool remains healthy after overflow rejections.
  const recovered = await evaluateFilterScript(fastScript, prEnvelope);
  assert.equal(recovered.decision, 'match');
});

test('the first script of a freshly started sandbox worker does not pay the module set-up inside its own budget', async () => {
  // A fresh pool spawns a worker whose QuickJS WASM module has never run. Without a warm-up run at module load, the
  // first script pays the one-time WebAssembly compilation and runtime set-up (about 40 ms on an arm64 host) out of
  // its own 50 ms budget, so a script that needs a few milliseconds reports a timeout and a subscription that should
  // match silently turns into an error diagnostic.
  await closeEventFilterSandbox();
  const script = 'function filter(event) { return { decision: "match", reason: "warm" }; }';

  const first = await evaluateFilterScript(script, prEnvelope);
  assert.equal(first.decision, 'match', first.reason);
  const second = await evaluateFilterScript(script, prEnvelope);
  assert.equal(second.decision, 'match', second.reason);
  assert.ok(
    first.duration_ms <= second.duration_ms + 30,
    `the first script took ${first.duration_ms} ms, the next one ${second.duration_ms} ms`,
  );
});

test('the first script of a freshly started sandbox worker matches a delivery-sized event inside the task-wait budget', async () => {
  // The task-wait matcher evaluates every subscription script with a 50 ms budget. A fresh worker spent about 38 ms of
  // that budget on the one-time QuickJS module set-up, so the first delivery after a start-up reported a timeout for a
  // script that needs about 10 ms, and the subscription resolved as an error diagnostic instead of waking its task.
  await closeEventFilterSandbox();
  const changedFiles = Array.from({ length: 1500 }, (_, i) => `src/features/module-${i}/component-${i}.tsx`);
  const envelope = {
    ...prEnvelope,
    data: { ...prEnvelope.data, changed_files: changedFiles, body: 'x'.repeat(60_000) },
  };
  const script = `
    function filter(event, helpers) {
      const files = event.data.changed_files;
      for (let i = 0; i < files.length; i++) {
        if (helpers.anyPathMatch([files[i]], ['src/features/**'])) {
          return { decision: 'match', reason: 'touched a feature module', tags: ['feature'] };
        }
      }
      return { decision: 'ignore', reason: 'no feature module touched' };
    }
  `;

  const first = await evaluateFilterScript(script, envelope, { timeoutMs: 50 });
  assert.equal(first.decision, 'match', `${first.error_code ?? ''} ${first.reason ?? ''}`.trim());
});
