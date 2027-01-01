// test-set-exclusive: compare first and subsequent script wall times without competing test sets.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { closeEventFilterSandbox, evaluateFilterScript, PLATFORM_EVENT_SCHEMA_REGISTRY } from '../../../../dist/events/index.js';

after(() => closeEventFilterSandbox());

const prEnvelope = PLATFORM_EVENT_SCHEMA_REGISTRY['pull_request.opened'].example;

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
