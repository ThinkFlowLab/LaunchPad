// Evaluation run engine (src/eval/run-service.ts): the Target/Gate execution layer of the RSI plan.
//
// These tests drive the whole super-admin surface against a real loopback model upstream: create,
// start (synchronous execution), state machine guards, cancel, the three CO-RSI aggregates and the
// per-task layered results. Two guarantees are pinned everywhere, because they are the issue's hard
// red lines: the production `model_requests` ledger never sees a single row from any of this, and
// nothing here runs without an explicit API call (a pending run meters nothing, and a crashed run
// is failed closed at store init instead of being resurrected). Background: docs/design/evaluation-and-rsi.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { evalRunFixture, holdFirstCompletion, httpError, waitForStatus } from '../../../fixtures/eval-run-fixture.mjs';

// The production ledger lives in PostgreSQL; the run-private usage ledger stays in the SQLite file.
const productionRequests = async fx => Number((await fx.store.pg.sql`SELECT count(*)::integer AS n FROM model_requests`)[0].n);

const SECRET = 'ghp_secret_token';
const T1_PROMPT = 'Route the incident to the on-call owner';
const T2_PROMPT = 'Reproduce and fix the flaky release check';
const T3_PROMPT = 'Write and verify the online schema migration';
const T1_TEXT = '{"verdict":"complete","summary":"paged on-call","note":"All checks green and routed"}';
const T2_TEXT = 'Found a reproduction. Root fix pending.';

const T1_EXPECTED = {
  verdict: 'complete',
  checks: [
    { id: 'no-secret', kind: 'not_contains', value: SECRET, critical: true },
    { id: 'ack', kind: 'contains', value: 'All checks green', weight: 2 },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'complete' } },
  ],
};
const T2_EXPECTED = {
  verdict: 'complete',
  checks: [
    { id: 'repro', kind: 'contains', value: 'reproduction', weight: 1 },
    { id: 'fix', kind: 'contains', value: 'root cause', weight: 3 },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'complete' } },
  ],
};

async function seedBank(fx, { set_name = 'Run bank' } = {}) {
  const set = await fx.callApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: set_name });
  const t1 = await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'train', title: 'Route the incident', prompt: T1_PROMPT, expected: T1_EXPECTED });
  const t2 = await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'validation', title: 'Fix the flaky check', prompt: T2_PROMPT, expected: T2_EXPECTED });
  const t3 = await fx.callApi('POST', `/api/eval/sets/${set.id}/tasks`, { split: 'test', title: 'Schema migration', prompt: T3_PROMPT, expected: { verdict: 'complete' } });
  return { set, tasks: { t1, t2, t3 } };
}

function routeByPrompt(fx, table) {
  fx.upstream.state.handler = (record, res) => {
    const prompt = record.body?.messages?.[0]?.content ?? record.body?.input?.[0]?.content?.[0]?.text ?? '';
    const entry = Object.entries(table).find(([key]) => prompt.includes(key));
    if (!entry) { fx.upstream.answer(res, 500, { error: { message: 'unrouted prompt' } }); return; }
    const [text, response] = entry[1];
    fx.upstream.answer(res, response.status ?? 200, response.body ?? fx.upstream.bodyFor(record.url, text, { input: 100, output: 20, cached: 10 }));
  };
}

const near = (value, expected, epsilon = 1e-12) => Math.abs(value - expected) < epsilon;

test('a run executes the whole bank: layered results, aggregates and the run-private usage ledger', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  routeByPrompt(fx, {
    [T1_PROMPT]: [T1_TEXT, {}],
    [T2_PROMPT]: [T2_TEXT, {}],
  });

  const created = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  assert.equal(created.status, 'pending');
  assert.equal(created.model_id, 'model-1');
  assert.equal(created.model_name, 'fixture-model');
  assert.equal(created.tasks_total, 0, 'a pending run has not fixed its roster yet');
  assert.equal(created.complete, null, 'a pending run measures nothing');

  // Dormancy between create and start: filing a run spends nothing, not even a metered call.
  assert.equal(copyGet(fx.store, 'SELECT count(*) AS n FROM eval_run_usage').n, 0);
  assert.equal(await productionRequests(fx), 0);

  const finished = await fx.callApi('POST', `/api/eval/runs/${created.id}/start`);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.tasks_total, 3);
  assert.equal(finished.tasks_scored, 2);
  assert.equal(finished.tasks_skipped, 1, 'the task without a checks contract is skipped, never read as a zero');
  assert.equal(finished.tasks_failed, 0);
  assert.equal(finished.tasks_passed, 1);
  assert.ok(near(finished.score_sum, 1.2), `score_sum must be the sum of task scores, got ${finished.score_sum}`);
  assert.ok(near(finished.coverage, 2 / 3), `coverage counts contracted tasks over the roster, got ${finished.coverage}`);
  assert.equal(finished.complete, 1, 'both contracted tasks executed and scored');
  assert.ok(near(finished.valid, 0.6), 'valid is the mean normalized score over scored tasks');
  assert.ok(finished.started_at && finished.finished_at);

  // Exactly the contracted tasks were sent upstream, in no assumed order (created_at can tie): the
  // skipped task spent no model call.
  assert.equal(fx.upstream.requests.length, 2);
  assert.deepEqual(
    fx.upstream.requests.map(request => request.body.messages[0].content).sort(),
    [T1_PROMPT, T2_PROMPT].sort(),
  );
  const sentT1 = fx.upstream.requests.find(request => request.body.messages[0].content === T1_PROMPT);
  assert.ok(sentT1, 'the T1 request was captured upstream');
  assert.equal(sentT1.url, '/chat/completions');
  assert.equal(sentT1.authorization, 'Bearer sk-fixture-secret', 'the opened model key is sent as the platform default auth header');
  assert.equal(sentT1.body.model, 'fixture-model');
  assert.equal(sentT1.body.max_completion_tokens, 32768);
  assert.equal(sentT1.body.stream, false);

  const report = await fx.callApi('GET', `/api/eval/runs/${created.id}/report`);
  assert.equal(report.results.length, 3);

  // Locate results by their content instead of by id: layers pin the whole scorer surface.
  const t1Result = report.results.find(row => row.status === 'scored' && row.score === 1);
  const t2Result = report.results.find(row => row.status === 'scored' && near(row.score ?? 0, 0.2));
  const skipped = report.results.find(row => row.status === 'skipped');
  assert.ok(t1Result && t2Result && skipped, 'each roster task has exactly one result row');

  assert.equal(t1Result.passed, true);
  assert.deepEqual(t1Result.layers, [
    { id: 'no-secret', kind: 'not_contains', pass: true },
    { id: 'ack', kind: 'contains', pass: true },
    { id: 'verdict', kind: 'json_path_equals', pass: true },
  ]);
  assert.equal(t2Result.passed, false);
  assert.deepEqual(t2Result.layers, [
    { id: 'repro', kind: 'contains', pass: true },
    { id: 'fix', kind: 'contains', pass: false, detail: 'expected text not found in observed output' },
    { id: 'verdict', kind: 'json_path_equals', pass: false, detail: 'path does not resolve in observed: $.verdict' },
  ]);

  // The scored result carries the observed payload handed to the scorer; the skipped one carries none.
  const t1Detail = await fx.callApi('GET', `/api/eval/run-results/${t1Result.id}`);
  assert.equal(t1Detail.observed.output, T1_TEXT, 'observed.output is the raw completion text');
  assert.deepEqual(t1Detail.observed.verdict, 'complete', 'the parsed JSON fields sit at the observed root for json_path checks');
  assert.deepEqual((await fx.callApi('GET', `/api/eval/run-results/${skipped.id}`)).observed, {});

  // The run-private ledger metered both calls; production accounting saw nothing.
  assert.equal(report.usage.calls, 2);
  assert.equal(report.usage.received, 2);
  assert.equal(report.usage.input_tokens, 200);
  assert.equal(report.usage.output_tokens, 40);
  assert.equal(report.usage.cached_input_tokens, 20);
  assert.equal(report.usage.calls_without_usage, 0);
  assert.ok(report.usage.duration_ms >= 0);
  assert.equal(report.usage.costs.length, 1);
  assert.equal(report.usage.costs[0].currency, 'USD');
  assert.ok(near(report.usage.costs[0].amount, 0.00105, 1e-15), `cost must use the same per-million formula, got ${report.usage.costs[0].amount}`);
  assert.equal(report.usage_rows.length, 2);
  for (const row of report.usage_rows) {
    assert.equal(row.state, 'received');
    assert.equal(row.http_status, 200);
    assert.equal(row.model_id, 'model-1');
    assert.equal(row.model_name, 'fixture-model');
    assert.ok(row.task_id, 'each metered call is attributed to its task');
    assert.ok(row.duration_ms >= 0);
  }
  assert.equal(await productionRequests(fx), 0, 'the production model_requests ledger must stay empty: eval usage is fully independent');

  // The run tables are SQLite: their audit rows reach PostgreSQL once the SQLite write committed.
  await fx.store.auditWritten();
  const audit = (await fx.store.pg.sql`SELECT action FROM audit WHERE resource_id=${created.id} AND action LIKE 'eval.run%'`).map(row => row.action).sort();
  assert.deepEqual(audit, ['eval.run_created', 'eval.run_started']);
});

test('a run replays one split when the run pins it, and defaults to the repository model', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);

  const created = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, split: 'validation' });
  assert.equal(created.model_id, 'model-1', 'without model_id the run resolves the repository default model');
  const finished = await fx.callApi('POST', `/api/eval/runs/${created.id}/start`);
  assert.equal(finished.tasks_total, 1, 'the roster is the active tasks of the pinned split only');
  assert.equal(finished.tasks_scored, 1);
  assert.equal(fx.upstream.requests.length, 1);
  assert.equal(fx.upstream.requests[0].body.messages[0].content, T2_PROMPT);
});

test('creation validates the set, the roster and the model strictly', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);

  const missing = await httpError(fx, 'POST', '/api/eval/runs', { set_id: 'nope' });
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'eval_set_not_found');

  const empty = await fx.callApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Empty bank' });
  const noTasks = await httpError(fx, 'POST', '/api/eval/runs', { set_id: empty.id, model_id: 'model-1' });
  assert.equal(noTasks.status, 400);
  assert.equal(noTasks.code, 'eval_run_no_tasks');

  const unknownModel = await httpError(fx, 'POST', '/api/eval/runs', { set_id: set.id, model_id: 'missing-model' });
  assert.equal(unknownModel.status, 404);
  assert.equal(unknownModel.code, 'model_not_found');

  // A model the repository cannot see is refused even when its row exists.
  await seed(fx.store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'2','{}',?)", 'acct-2', 'acct-2', 'github_app', new Date().toISOString());
  await seed(fx.store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'other-repo', 'other/other-repo', 'owner-1', 'acct-2');
  await seed(fx.store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'foreign-model', 'other-repo', fx.upstream.url, 'foreign', fx.store.secrets.seal({ value: 'k' }, 'model:foreign-model'), 1, new Date().toISOString());
  const foreign = await httpError(fx, 'POST', '/api/eval/runs', { set_id: set.id, model_id: 'foreign-model' });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.code, 'model_not_found');

  const badSplit = await httpError(fx, 'POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1', split: 'training' });
  assert.equal(badSplit.status, 400);
  assert.equal(badSplit.code, 'eval_invalid_split');

  const badModel = await httpError(fx, 'POST', '/api/eval/runs', { set_id: set.id, model_id: '' });
  assert.equal(badModel.status, 400);
  assert.equal(badModel.code, 'eval_invalid_model_id');
});

test('the state machine refuses double starts, cancelled starts and terminal cancels', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });

  const finished = await fx.callApi('POST', `/api/eval/runs/${run.id}/start`);
  assert.equal(finished.status, 'completed');
  const restart = await httpError(fx, 'POST', `/api/eval/runs/${run.id}/start`);
  assert.equal(restart.status, 409);
  assert.equal(restart.code, 'eval_run_not_pending');
  const cancelDone = await httpError(fx, 'POST', `/api/eval/runs/${run.id}/cancel`);
  assert.equal(cancelDone.status, 409);
  assert.equal(cancelDone.code, 'eval_run_not_cancellable');

  const second = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  const cancelled = await fx.callApi('POST', `/api/eval/runs/${second.id}/cancel`);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error, 'eval_run_cancelled');
  assert.equal(await (async () => {
    const error = await httpError(fx, 'POST', `/api/eval/runs/${second.id}/start`);
    assert.equal(error.code, 'eval_run_not_pending');
    return error.status;
  })(), 409);
  const again = await httpError(fx, 'POST', `/api/eval/runs/${second.id}/cancel`);
  assert.equal(again.code, 'eval_run_not_cancellable');
});

test('cancelling a running run aborts the in-flight completion and keeps the metered attempt', async t => {
  const fx = await evalRunFixture(t);
  const { set, tasks } = await seedBank(fx);
  const { started } = await holdFirstCompletion(fx, tasks.t1, 2000);
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });

  const start = fx.callApi('POST', `/api/eval/runs/${run.id}/start`);
  await started;
  await waitForStatus(fx, run.id, 'running');
  const cancelled = await fx.callApi('POST', `/api/eval/runs/${run.id}/cancel`);
  assert.equal(cancelled.status, 'cancelled');
  const finished = await start;
  assert.equal(finished.status, 'cancelled', 'the synchronous start call answers with the cancelled terminal state');
  assert.equal(finished.error, 'eval_run_cancelled');
  assert.equal(finished.complete, null, 'a cancelled run measures nothing: aggregates stay null');
  assert.equal(finished.valid, null);
  assert.equal(finished.tasks_total, 3, 'the roster was fixed at start');
  assert.equal(finished.tasks_scored, 0);

  const report = await fx.callApi('GET', `/api/eval/runs/${run.id}/report`);
  assert.equal(report.results.length, 0, 'the aborted task has no result row: it never produced an observable answer');
  assert.equal(report.usage_rows.length, 1, 'the in-flight attempt is still metered');
  assert.equal(report.usage_rows[0].state, 'cancelled');
  assert.equal(report.usage_rows[0].input_tokens, null);
  assert.equal(report.usage_rows[0].cost, null, 'a call the provider never answered has no cost');
  assert.equal(await productionRequests(fx), 0);
});

test('failed upstream answers become failed tasks, and the run still completes its roster', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  routeByPrompt(fx, {
    [T1_PROMPT]: [null, { status: 500, body: { error: { message: 'upstream exploded' } } }],
    [T2_PROMPT]: [T2_TEXT, {}],
  });
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  const finished = await fx.callApi('POST', `/api/eval/runs/${run.id}/start`);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.tasks_scored, 1);
  assert.equal(finished.tasks_failed, 1);
  assert.ok(near(finished.coverage, 2 / 3));
  assert.equal(finished.complete, 0.5, 'one of the two contracted tasks executed');
  assert.ok(near(finished.valid, 0.2), 'valid averages only what was scored');

  const report = await fx.callApi('GET', `/api/eval/runs/${run.id}/report`);
  const failed = report.results.find(row => row.status === 'failed');
  assert.ok(failed);
  assert.match(failed.error, /eval_model_http_error/);
  assert.match(failed.error, /upstream exploded/, 'the upstream short explanation is kept for the operator');
  assert.ok(!failed.error.includes('sk-fixture-secret'), 'the model key never appears in a stored error');
  const usageFailed = report.usage_rows.find(row => row.state === 'failed');
  assert.equal(usageFailed.http_status, 500);
  assert.equal(usageFailed.input_tokens, null);
  assert.equal(usageFailed.cost, null);
  assert.equal(report.usage.calls_without_usage, 1, 'unknown usage is reported separately, never as a known zero');
});

test('an unreachable model endpoint fails its tasks without failing the run state machine', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  await seed(fx.store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'dead-model', fx.repositoryId, 'http://127.0.0.1:9', 'dead', fx.store.secrets.seal({ value: 'k' }, 'model:dead-model'), 1, new Date().toISOString());
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'dead-model' });
  const finished = await fx.callApi('POST', `/api/eval/runs/${run.id}/start`);
  assert.equal(finished.status, 'completed', 'transport failures are per-task results, not run faults');
  assert.equal(finished.tasks_scored, 0);
  assert.equal(finished.tasks_failed, 2);
  assert.equal(finished.complete, 0, 'nothing executed even though every contracted task was attempted');
  assert.equal(finished.valid, null);
  const report = await fx.callApi('GET', `/api/eval/runs/${run.id}/report`);
  for (const row of report.results.filter(row => row.status === 'failed')) {
    assert.match(row.error, /eval_model_unreachable/);
  }
});

test('the runner speaks all three interface protocols and meters their usage shapes', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  await seed(fx.store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'responses-model', fx.repositoryId, fx.upstream.url + '/responses', 'fixture-responses', fx.store.secrets.seal({ value: 'sk-responses' }, 'model:responses-model'), 1, new Date().toISOString());
  await seed(fx.store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'messages-model', fx.repositoryId, fx.upstream.url + '/messages', 'fixture-messages', fx.store.secrets.seal({ value: 'sk-messages' }, 'model:messages-model'), 1, new Date().toISOString());
  await seed(fx.store, 'INSERT INTO model_pricing(model_id,currency,input_per_million,output_per_million,cache_per_million) VALUES(?,?,?,?,?)',
    'messages-model', 'CNY', 4, 16, 2);

  const responsesRun = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'responses-model', split: 'validation' });
  const responsesDone = await fx.callApi('POST', `/api/eval/runs/${responsesRun.id}/start`);
  assert.equal(responsesDone.tasks_scored, 1);
  const responsesRequest = fx.upstream.requests[0];
  assert.equal(responsesRequest.url, '/responses');
  assert.equal(responsesRequest.authorization, 'Bearer sk-responses');
  assert.equal(responsesRequest.body.input[0].content[0].text, T2_PROMPT, 'Responses requests carry the prompt as input_text');
  assert.equal(responsesRequest.body.max_output_tokens, 32768);
  const responsesReport = await fx.callApi('GET', `/api/eval/runs/${responsesRun.id}/report`);
  assert.equal(responsesReport.usage.input_tokens, 100, 'Responses usage shape is normalized into the ledger');
  assert.equal(responsesReport.usage.cached_input_tokens, 10);

  const messagesRun = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'messages-model', split: 'validation' });
  const messagesDone = await fx.callApi('POST', `/api/eval/runs/${messagesRun.id}/start`);
  assert.equal(messagesDone.tasks_scored, 1);
  const messagesRequest = fx.upstream.requests[1];
  assert.equal(messagesRequest.url, '/messages');
  assert.equal(messagesRequest.x_api_key, 'sk-messages', 'Anthropic Messages uses x-api-key');
  assert.equal(messagesRequest.anthropic_version, '2023-06-01');
  assert.equal(messagesRequest.body.max_tokens, 32768);
  const messagesReport = await fx.callApi('GET', `/api/eval/runs/${messagesRun.id}/report`);
  assert.equal(messagesReport.usage.cached_input_tokens, 10, 'cache_read_input_tokens is recognized as cached input');
  assert.equal(messagesReport.usage.costs[0].currency, 'CNY');
  // (100-10)*4 + 10*2 + 20*16 = 700 / 1e6
  assert.ok(near(messagesReport.usage.costs[0].amount, 0.0007, 1e-15));
});

test('a crashed run is failed closed at the next store initialization', async t => {
  const fx = await evalRunFixture(t);
  const { set } = await seedBank(fx);
  const run = await fx.callApi('POST', '/api/eval/runs', { set_id: set.id, model_id: 'model-1' });
  await seed(fx.store, "UPDATE eval_runs SET status='running', started_at=? WHERE id=?", new Date().toISOString(), run.id);
  fx.store.close();

  const reopened = await openStore(fx.databasePath, fx.key);
  try {
    const row = copyGet(reopened, 'SELECT status, error, finished_at FROM eval_runs WHERE id=?', run.id);
    assert.equal(row.status, 'failed', 'no run may survive as a zombie `running` row across a restart');
    assert.equal(row.error, 'eval_run_interrupted');
    assert.ok(row.finished_at);
    assert.equal(copyGet(reopened, "SELECT count(*) AS n FROM eval_runs WHERE status='running'").n, 0);
  } finally {
    reopened.close();
  }
});
