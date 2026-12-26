import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeLogStepsIntoSummary, stepTimeMs, summarizeHistorySteps } from '../../../../dist/roles/step-summary.js';

const at = '2026-01-01T00:00:00Z';
const start = Date.parse(at);

test('a history call covers all its source rows once and leaves a different failed call visible', () => {
  const history = [{ kind: 'tool', tool: 'bash', call_id: 'a', arguments: { command: 'pwd' }, created_at: at }];
  const call = { type: 'tool', name: 'run_command', command: 'pwd', callId: 'a', atMs: start, rowIds: ['start', 'end'] };
  const logs = [{ ...call, callId: 'b', failed: true, rowIds: ['other'] }, call];
  assert.deepEqual(mergeLogStepsIntoSummary(history, logs), {
    summary: { steps: 2, tools: 0, commands: 2, has_error: true },
    matchedLogIds: ['start', 'end'],
  });
  assert.deepEqual(summarizeHistorySteps(history), { steps: 1, tools: 0, commands: 1, has_error: false });
});

test('request matching includes the minute boundary, takes priority over text and consumes each step once', () => {
  const history = [
    { kind: 'model', output_preview: 'answer', created_at: at },
    { kind: 'model', model_request: true, created_at: new Date(at) },
  ];
  const log = (id, delta, content) => ({ type: 'model', content, atMs: start + delta, rowIds: [id] });
  const logs = [
    log('outside', 60001, 'answer'), log('request', 60000, 'answer'),
    log('different', 0, 'another result'), log('text', 0, 'answer'), log('extra', 0, 'answer'),
  ];
  assert.deepEqual(mergeLogStepsIntoSummary(history, logs), {
    summary: { steps: 5, tools: 0, commands: 0, has_error: false },
    matchedLogIds: ['request', 'text'],
  });
  assert.equal(stepTimeMs(at), stepTimeMs(new Date(at)));
  assert.ok(Number.isNaN(stepTimeMs('invalid')));
});
