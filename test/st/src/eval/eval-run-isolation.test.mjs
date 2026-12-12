// Guards the benchmark answer-isolation boundary across the evaluation RUN surfaces
// (src/eval/run-service.ts, src/eval/run-storage.ts) — the P6 extension for evolution step 2.
//
// The `expected` payload of an eval task is benchmark-private. Task reads already pin that promise
// (eval-isolation.test.mjs); the run engine reads every task's `expected` internally to score
// results, which makes every run surface a new leak candidate: run lists, run summaries, run
// reports, result rows and usage rows must never carry the key — not at the top level and not
// nested. No run surface returns `expected` at all; GET /api/eval/tasks/:id stays the one read
// that does. Write echoes (create/start/cancel) are derived from stored rows, so they are walked
// like reads. Design background: docs/design/evaluation-and-rsi.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evalApi } from '../../../../dist/eval/api.js';
import { HttpError } from '../../../../dist/core/security.js';
import { evalRunFixture } from '../../../fixtures/eval-run-fixture.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const SECRET = 'sk-fixture-secret';
const PROMPT = 'Route the incident to the on-call owner';
const ANSWER = 'All checks green.\n{"verdict":"complete"}';

// The exact key set of a run summary (src/eval/run-storage.ts EvalRunSummary) and its children.
// This snapshot is deliberate friction, same as the task-summary snapshot in eval-isolation.test.mjs:
// a change that wants a new field must update it here on purpose and prove the field never carries
// (or nests) the benchmark-private expected payload or the raw observed answer.
const RUN_KEYS = ['complete', 'coverage', 'created_at', 'created_by', 'error', 'finished_at', 'id', 'model_id',
  'model_name', 'repository_id', 'score_sum', 'set_id', 'split', 'started_at', 'status', 'tasks_failed',
  'tasks_passed', 'tasks_scored', 'tasks_skipped', 'tasks_total', 'valid'].sort();
const RUN_RESULT_KEYS = ['error', 'finished_at', 'id', 'layers', 'passed', 'run_id', 'score', 'split',
  'started_at', 'status', 'task_id'].sort();
const RUN_USAGE_KEYS = ['cached_input_tokens', 'cost', 'currency', 'duration_ms', 'error', 'http_status', 'id',
  'input_tokens', 'model_id', 'model_name', 'output_tokens', 'request_id', 'requested_at', 'run_id', 'state',
  'task_id'].sort();
const REPORT_KEYS = ['results', 'run', 'usage', 'usage_rows'].sort();

// Recursively walks a whole JSON response: a leak could hide in any nested object, not just at the
// top level, so a flat top-level check would not be enough.
function assertNoExpectedKey(payload, surface) {
  const walk = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert.notEqual(key, 'expected', `${surface} leaked a key named "expected" at ${path || '(root)'}: no run surface may return the benchmark-private expected payload`);
      walk(child, path ? `${path}.${key}` : key);
    }
  };
  walk(payload, '');
}

// The contract deliberately nests the forbidden key inside a JSON-path literal: if a refactor ever
// inlines an expected payload (or a raw task row) into a run response, the walk catches the leak
// even though it does not sit at the top level.
const CONTRACT = {
  verdict: 'complete',
  grader: { expected: 'the router paged exactly once' },
  checks: [
    { id: 'ack', kind: 'contains', value: 'All checks green', weight: 2 },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'complete' } },
    { id: 'config', kind: 'json_path_equals', value: { path: '$.grader.expected', equals: 'the router paged exactly once' } },
  ],
};

async function seedCompletedRun(t, { upstreamAnswer } = {}) {
  const fx = await evalRunFixture(t);
  const set = await fx.callApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Run isolation bank' });
  const task = await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'test', title: 'Route the incident', prompt: PROMPT, expected: CONTRACT });
  if (upstreamAnswer) {
    fx.upstream.state.handler = (record, res) =>
      fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, upstreamAnswer, { input: 100, output: 20, cached: 10 }));
  }
  const created = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  const finished = await fx.callApi('POST', `/api/eval/runs/${created.id}/start`);
  return { fx, set, task, created, finished };
}

test('no run surface ever carries the benchmark-private expected payload (response-surface matrix)', async t => {
  const { fx, created, finished } = await seedCompletedRun(t);
  assert.equal(finished.status, 'completed', 'the matrix must walk a completed run, otherwise the surfaces below would be walked empty');

  // [method, path, non-vacuousness proof]: every surface must return real data before its walk
  // means anything.
  const surfaces = [
    ['GET', `/api/eval/runs?set_id=${created.set_id}`, payload => assert.equal(payload.runs.length, 1)],
    ['GET', `/api/eval/runs/${created.id}`, payload => assert.equal(payload.id, created.id)],
    ['GET', `/api/eval/runs/${created.id}/report`, payload => {
      assert.equal(payload.results.length, 1);
      assert.equal(payload.usage_rows.length, 1);
      assert.deepEqual(Object.keys(payload).sort(), REPORT_KEYS, 'the report key set changed: update REPORT_KEYS deliberately and confirm the new field never carries (or nests) the benchmark-private expected payload');
    }],
  ];
  for (const [method, path, proof] of surfaces) {
    const payload = await fx.callApi(method, path);
    proof(payload);
    assertNoExpectedKey(payload, `${method} ${path}`);
  }

  // The report's result rows are summaries: they never carry the raw observed answer either —
  // the observed payload exists only on the per-result detail read.
  const report = await fx.callApi('GET', `/api/eval/runs/${created.id}/report`);
  const summary = report.results[0];
  assert.equal(summary.status, 'scored');
  assert.ok(!('observed' in summary), 'run report result rows must not carry the raw observed payload: it exists only on GET /api/eval/run-results/:id');
  assert.deepEqual(Object.keys(summary).sort(), RUN_RESULT_KEYS, 'the run result summary key set changed: update RUN_RESULT_KEYS deliberately and confirm the new field never carries (or nests) the benchmark-private expected payload');
  for (const row of report.usage_rows) {
    assert.deepEqual(Object.keys(row).sort(), RUN_USAGE_KEYS, 'the run usage row key set changed: update RUN_USAGE_KEYS deliberately and confirm the new field never carries (or nests) the benchmark-private expected payload');
  }

  // The one observed-bearing read: still benchmark-private-free.
  const detail = await fx.callApi('GET', `/api/eval/run-results/${summary.id}`);
  assert.equal(detail.observed.output, ANSWER, 'the detail read returns the observed payload handed to the scorer');
  assert.deepEqual(Object.keys(detail).sort(), [...RUN_RESULT_KEYS, 'observed'].sort(), 'the result detail must be exactly one result summary plus observed: any extra field is a new leak candidate and needs an explicit decision here');
  assertNoExpectedKey(detail, `GET /api/eval/run-results/${summary.id}`);

  // Write echoes are derived from stored rows, so they must respect the same isolation as reads.
  assertNoExpectedKey(finished, 'POST /api/eval/runs/:id/start echo');
  const runSummary = await fx.callApi('GET', `/api/eval/runs/${created.id}`);
  assert.deepEqual(Object.keys(runSummary).sort(), RUN_KEYS, 'the run summary key set changed: update RUN_KEYS deliberately and confirm the new field never carries (or nests) the benchmark-private expected payload');

  // The opened model key never appears on any run surface: reports go to the console, not to logs.
  assert.ok(!JSON.stringify(report).includes(SECRET), 'the run report must never echo the model credential');
  assert.ok(!JSON.stringify(detail).includes(SECRET), 'the result detail must never echo the model credential');
});

test('a model echoing an "expected" field cannot smuggle the forbidden key into a run surface', async t => {
  // The prompt asks for JSON; a chatty model may echo the task's own private vocabulary. The
  // observed merge drops the reserved `expected` name at the root instead of storing it, so the
  // forbidden key cannot enter the results table through model output either.
  const echoed = '{"expected":{"grader":"the router paged exactly once"},"verdict":"complete","extra":1}';
  const { fx, created } = await seedCompletedRun(t, { upstreamAnswer: echoed });

  const report = await fx.callApi('GET', `/api/eval/runs/${created.id}/report`);
  assert.equal(report.results[0].status, 'scored', 'the run still scores: dropping the reserved key does not fail the task');
  const detail = await fx.callApi('GET', `/api/eval/run-results/${report.results[0].id}`);
  assert.equal(detail.observed.output, echoed, 'observed.output stays the raw completion text — the raw text is the authority');
  assert.ok(!('expected' in detail.observed), 'the merged observed payload must not carry a key named "expected", whatever the model echoed');
  assert.equal(detail.observed.verdict, 'complete', 'non-reserved echoed fields merge at the root so json_path checks can walk them');
  assert.equal(detail.observed.extra, 1);
  assertNoExpectedKey(report, `GET /api/eval/runs/${created.id}/report (model echoed expected)`);
  assertNoExpectedKey(detail, `GET /api/eval/run-results/:id (model echoed expected)`);
});

test('a skipped task surfaces as a real result row with no observed payload', async t => {
  const fx = await evalRunFixture(t);
  const set = await fx.callApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Skip bank' });
  await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'train', title: 'No contract yet', prompt: PROMPT, expected: { verdict: 'complete', grader: { expected: 'humans still verify this' } } });
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  const finished = await fx.callApi('POST', `/api/eval/runs/${run.id}/start`);
  assert.equal(finished.tasks_skipped, 1);
  assert.equal(finished.coverage, 0, 'a roster with no contract measures nothing: coverage is defined but zero');

  const report = await fx.callApi('GET', `/api/eval/runs/${run.id}/report`);
  assert.equal(report.results.length, 1, 'the skipped task is a real result row, not a silent hole');
  assert.equal(report.results[0].status, 'skipped');
  assert.equal(report.results[0].score, null, 'a skipped task is never read as a zero score');
  assert.equal(report.usage_rows.length, 0, 'a skipped task never spends a model call');
  assert.equal(report.usage.calls, 0);
  assert.equal(fx.upstream.requests.length, 0);
  assert.equal(finished.valid, null, 'valid has no denominator here: null, not zero');
  assertNoExpectedKey(report, 'GET /api/eval/runs/:id/report (skipped task)');
});

test('run routes refuse non-super-admin actors before touching any run surface', async t => {
  const fx = await evalRunFixture(t);
  const set = await fx.callApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Gate bank' });
  await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'train', title: 'Route the incident', prompt: PROMPT, expected: CONTRACT });
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });

  // A project admin of the same repository is still refused: the run engine is platform
  // infrastructure for RSI, exclusive to the super-admin API.
  const projectAdmin = { id: 'pm-1', role: 'project_admin', repositories: [fx.repositoryId] };
  for (const [method, path] of [
    ['GET', '/api/eval/runs'],
    ['POST', '/api/eval/runs'],
    ['GET', `/api/eval/runs/${run.id}`],
    ['POST', `/api/eval/runs/${run.id}/start`],
    ['POST', `/api/eval/runs/${run.id}/cancel`],
    ['GET', `/api/eval/runs/${run.id}/report`],
  ]) {
    try {
      await evalApi(fx.store, projectAdmin, method, new URL('http://control-plane.test' + path), {});
      assert.fail(`${method} ${path} was expected to be refused for a non-super-admin actor`);
    } catch (error) {
      assert.ok(error instanceof HttpError, `${method} ${path} threw ${error?.constructor?.name} instead of an HttpError: ${error?.message}`);
    }
  }
  assert.equal(copyGet(fx.store, "SELECT count(*) AS n FROM eval_runs WHERE status!='pending'").n, 0, 'a refused actor must not move any run out of pending: starts stay exclusive to the super-admin API');
  assert.equal(copyGet(fx.store, 'SELECT count(*) AS n FROM eval_run_usage').n, 0, 'a refused actor must not meter anything');
});
