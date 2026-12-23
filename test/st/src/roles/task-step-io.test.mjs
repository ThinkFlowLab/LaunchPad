import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';

import { seed, pgStatements } from '../../../fixtures/store.mjs';
import { traceEvent, withRunTraceScope } from '../../../../dist/tasks/trace.js';
import { insertTaskLog } from '../../../../dist/storage/payloads.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
const longOutput = 'A'.repeat(6990) + 'LONG-END';

async function runSteps(admin, taskId, runId) {
  const response = await admin(`/api/tasks/${taskId}/runs/${runId}/steps`);
  assert.equal(response.status, 200, JSON.stringify(response.value));
  return response.value;
}

async function fixture(t) {
  const h = await harness(t, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-io','101','development.issue','running','#1207 step input and output','model','2026-11-24T08:00:00Z','2026-11-24T08:10:00Z')",
  );
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-io','t-io','execution',1,1,'2026-11-24T08:00:05Z','2026-11-24T08:09:00Z','succeeded','{}','{}','dev','pi')",
  );
  const baseInput = [
    { role: 'developer', content: [{ type: 'input_text', text: '你是开发。' }] },
    { role: 'user', content: '请修复登录按钮。' },
  ];
  const responsesRequest = (input) => JSON.stringify({ model: 'gpt-5.4', stream: true, input });
  const summaryResponse = (id, content, toolCalls = []) => JSON.stringify({
    id, model: 'gpt-5.4', content, thinking: '', tool_calls: toolCalls,
    stop_reason: toolCalls.length ? 'tool_use' : 'completed', usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: null },
  });
  await seed(h.store,
    `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
     VALUES('mr-1','t-io','101','req-1','model-1','gpt-5.4','2026-11-24T08:01:00Z','2026-11-24T08:01:05Z',200,'received',?,?)`,
    responsesRequest(baseInput),
    summaryResponse('resp-1', '', [{ id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) }]),
  );
  await seed(h.store,
    `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
     VALUES('mr-2','t-io','101','req-2','model-1','gpt-5.4','2026-11-24T08:01:10Z','2026-11-24T08:01:15Z',200,'received',?,?)`,
    responsesRequest([
      ...baseInput,
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) },
      { type: 'function_call_output', call_id: 'call_1', output: 'first file body' },
    ]),
    summaryResponse('resp-2', '已完成修复。'),
  );
  const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
    VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
  await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c1', name: 'read_file', arguments: { path: 'src/login.ts' } }), '2026-11-24T08:00:30Z', 'run-io', 'agent');
  await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c1', observation: { data: { content: 'first file body' } } }), '2026-11-24T08:00:31Z', 'run-io', 'agent');
  await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c2', name: 'read_file', arguments: { path: 'src/login.ts' } }), '2026-11-24T08:00:40Z', 'run-io', 'agent');
  await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c2', observation: { data: { content: 'second file body' } } }), '2026-11-24T08:00:41Z', 'run-io', 'agent');
  await insHist.run('t-io', 'model_request', JSON.stringify({
    request_id: 'mr-1', state: 'received', http_status: 200,
    request_source: 'model_requests:mr-1:request', response_source: 'model_requests:mr-1:response',
  }), '2026-11-24T08:01:05Z', 'run-io', 'framework');
  await insHist.run('t-io', 'model_request', JSON.stringify({
    request_id: 'mr-2', state: 'received', http_status: 200,
    request_source: 'model_requests:mr-2:request', response_source: 'model_requests:mr-2:response',
  }), '2026-11-24T08:01:15Z', 'run-io', 'framework');
  await insHist.run('t-io', 'role_run_event', JSON.stringify({ type: 'message', data: { text: longOutput } }), '2026-11-24T08:02:00Z', 'run-io', 'agent');
  // A receipt written the way recordExternalModelRequest writes it, plus one failure state and one unknown state.
  const insModel = { run: (...values) => seed(h.store,
    `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, ...values) };
  for (const [id, state] of [['mr-ex', 'external_received'], ['mr-exu', 'external_usage_unknown'], ['mr-http', 'http_error'], ['mr-odd', 'queued']]) {
    await insModel.run(id, 't-io', '101', 'req-' + id, 'model-1', 'gpt-5.4', '2026-11-24T08:03:00Z', '2026-11-24T08:03:05Z', 200, state,
      responsesRequest([{ role: 'user', content: 'external ' + id }]),
      summaryResponse('resp-' + id, 'done ' + id));
    await insHist.run('t-io', 'model_request', JSON.stringify({
      request_id: id, state, http_status: 200,
      request_source: `model_requests:${id}:request`, response_source: `model_requests:${id}:response`,
    }), '2026-11-24T08:03:05Z', 'run-io', 'framework');
  }
  // Two tool calls whose own body is over the 64 KiB detail limit, one on the call, one on its observation.
  const bigArgsId = Number((await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c-big-args', name: 'write_big', arguments: { blob: 'G'.repeat(70000) } }), '2026-11-24T08:04:00Z', 'run-io', 'agent')).lastInsertRowid);
  await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c-big-args', observation: { data: { content: 'small acknowledgement' } } }), '2026-11-24T08:04:01Z', 'run-io', 'agent');
  await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c-big-out', name: 'read_big', arguments: { path: 'big.txt' } }), '2026-11-24T08:04:10Z', 'run-io', 'agent');
  const bigOutId = Number((await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c-big-out', observation: { data: { content: 'H'.repeat(70000) } } }), '2026-11-24T08:04:11Z', 'run-io', 'agent')).lastInsertRowid);
  // A masked call whose observation is small and reports an error: the failure must not hide behind the over-limit row.
  const bigErrId = Number((await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c-big-err', name: 'write_failed', arguments: { blob: 'F'.repeat(70000) } }), '2026-11-24T08:04:20Z', 'run-io', 'agent')).lastInsertRowid);
  await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c-big-err', observation: { data: { error: { message: 'disk full' } } } }), '2026-11-24T08:04:21Z', 'run-io', 'agent');
  return { admin, h, ids: { bigArgsId, bigOutId, bigErrId } };
}

test('#1207: a recorded model request is its own step with separate input and output sources', async t => {
  const { admin } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  assert.equal(detail.status, 200);
  const run = detail.value.role_runs.find(item => item.run_id === 'run-io');
  assert.ok(run, 'the run is listed');
  assert.equal(run.steps_loaded, false, 'completed runs load their steps per run on demand');
  assert.deepEqual(run.history_steps, []);
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;

  const requests = steps.filter(step => step.kind === 'model' && step.input_source);
  assert.ok(requests.length >= 2, 'adjacent model_request steps are present');
  const [request, next] = requests;
  assert.equal(request.input_source, 'model_requests:mr-1:request');
  assert.equal(request.output_source, 'model_requests:mr-1:response');
  assert.equal(request.model, 'gpt-5.4');
  assert.notEqual(request.input_source, next.input_source);

  const input = await admin('/api/tasks/t-io/source?ref=model_requests:mr-1:request');
  assert.equal(input.status, 200);
  assert.deepEqual(input.value.source.input.map(item => item.role), ['developer', 'user']);
  assert.equal(input.value.source.input[1].content, '请修复登录按钮。');
  const output = await admin('/api/tasks/t-io/source?ref=model_requests:mr-1:response');
  assert.equal(output.status, 200);
  assert.equal(output.value.source.content, '');
  assert.equal(output.value.source.tool_calls[0].name, 'read_file');
  // The next persisted request carries the tool call and its returned result, so the UI can show only the added entries.
  const nextInput = await admin('/api/tasks/t-io/source?ref=model_requests:mr-2:request');
  assert.equal(nextInput.status, 200);
  const added = nextInput.value.source.input.slice(2);
  assert.deepEqual(added.map(item => item.type), ['function_call', 'function_call_output']);
  assert.equal(added[0].name, 'read_file');
  assert.equal(added[1].output, 'first file body');
  const nextOutput = await admin('/api/tasks/t-io/source?ref=model_requests:mr-2:response');
  assert.equal(nextOutput.status, 200);
  assert.equal(nextOutput.value.source.content, '已完成修复。');
});

test('#1207: model messages survive native tool rows and keep the whole text readable through their source', async t => {
  const { admin } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  const run = detail.value.role_runs.find(item => item.run_id === 'run-io');
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;
  const message = steps.find(step => step.kind === 'model' && !step.input_source);
  assert.ok(message, 'the model message is still a step when tool_started rows exist');
  assert.equal(message.input_missing, true);
  assert.equal(message.output.length, 6000);
  assert.equal(message.output_truncated, true);
  assert.match(message.output_source, /^task_history:\d+$/);

  const full = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(message.output_source)}`);
  assert.equal(full.status, 200);
  assert.equal(full.value.source.data.data.text, longOutput);
});

test('#1207: two steps with the same tool name keep their own input and output', async t => {
  const { admin } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  assert.ok(detail.value.role_runs.find(item => item.run_id === 'run-io'));
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;
  const reads = steps.filter(step => step.kind === 'tool' && step.tool === 'read_file');
  assert.equal(reads.length, 2);
  assert.notEqual(reads[0].id, reads[1].id);
  assert.notEqual(reads[0].input_source, reads[1].input_source);
  assert.notEqual(reads[0].output_source, reads[1].output_source);
  assert.equal(reads[0].output.content, 'first file body');
  assert.equal(reads[1].output.content, 'second file body');
  for (const step of reads) {
    const own = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(step.output_source)}`);
    assert.equal(own.status, 200);
    const expected = step.output.content;
    assert.equal(own.value.source.data.observation.data.content, expected);
  }
});

test('#1207: a request state maps to ok, error or unknown instead of comparing against received alone', async t => {
  const { admin } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  assert.ok(detail.value.role_runs.find(item => item.run_id === 'run-io'));
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;
  const step = id => steps.find(item => item.kind === 'model' && item.input_source === `model_requests:${id}:request`);

  assert.equal(step('mr-ex').status, 'ok', 'an externally accounted request is not a failure');
  assert.equal(step('mr-ex').output_preview, 'done mr-ex', 'visible model text ships with the step list');
  assert.equal(step('mr-ex').output_preview_truncated, false);
  assert.equal(step('mr-exu').status, 'ok', 'an unknown external usage is not a failure');
  assert.equal(step('mr-http').status, 'error');
  assert.equal(step('mr-odd').status, 'unknown', 'an unrecognised state is not turned into an error');
});

test('#1207: a tool row over 64 KiB keeps its step and its readable input or output', async t => {
  const { admin, ids } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  assert.ok(detail.value.role_runs.find(item => item.run_id === 'run-io'));
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;

  const bigCall = steps.find(item => item.kind === 'tool' && item.input_source === `task_history:${ids.bigArgsId}`);
  assert.ok(bigCall, 'a tool call whose arguments exceed the detail limit keeps a step');
  assert.notEqual(bigCall.status, 'running');
  assert.equal(bigCall.arguments, null);
  assert.equal(bigCall.input_omitted, true);
  assert.equal(bigCall.oversize, true);
  const callBody = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(bigCall.input_source)}`);
  assert.equal(callBody.status, 200);
  assert.equal(callBody.value.source.data.arguments.blob.length, 70000);

  const bigOutput = steps.find(item => item.kind === 'tool' && item.tool === 'read_big');
  assert.ok(bigOutput, 'a tool call whose observation exceeds the detail limit keeps its step');
  assert.notEqual(bigOutput.status, 'running');
  assert.equal(bigOutput.output_source, `task_history:${ids.bigOutId}`);
  assert.equal(bigOutput.output, null);
  assert.equal(bigOutput.output_omitted, true);
  assert.equal(bigOutput.oversize, true);
  const outputBody = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(bigOutput.output_source)}`);
  assert.equal(outputBody.status, 200);
  assert.equal(outputBody.value.source.data.observation.data.content.length, 70000);
});

test('#1207: a masked call whose observation failed is an error, not a success', async t => {
  const { admin, ids } = await fixture(t);
  const detail = await admin('/api/tasks/t-io');
  assert.ok(detail.value.role_runs.find(item => item.run_id === 'run-io'));
  const steps = (await runSteps(admin, 't-io', 'run-io')).history_steps;

  const failed = steps.find(item => item.kind === 'tool' && item.input_source === `task_history:${ids.bigErrId}`);
  assert.ok(failed, 'a call whose arguments exceed the detail limit keeps its step');
  assert.equal(failed.status, 'error', 'a failed observation is not reported as success just because the argument row was masked');

  const kept = steps.find(item => item.kind === 'tool' && item.input_source === `task_history:${ids.bigArgsId}`);
  assert.equal(kept.status, 'ok', 'a successful observation stays ok');
});

test('#296: QA runs link acceptance by verification parent_run_id and keep multi-round candidates, verdicts and writer candidates separate', async t => {
  const { admin, h } = await fixture(t);
  const contract = { goal: '修复登录按钮', scope: ['src/'], criteria: ['按钮可点击'], endpoint: 'report', source: {} };
  const candidateA = { id: 'cand-A', revision: 1, created_at: '2026-11-24T08:00:00Z', claims: {}, artifacts: [{ kind: 'code', reference: 'candidate', version: 'v1' }], evidence: [] };
  const candidateB = { id: 'cand-B', revision: 2, created_at: '2026-11-24T08:09:30Z', claims: {}, artifacts: [{ kind: 'code', reference: 'candidate', version: 'v2', content: { files: { $blob: 'f'.repeat(64), bytes: 64 } } }], evidence: [] };
  await seed(h.store, "UPDATE task_records SET revision=1, contract=?, candidate=? WHERE task_id='t-io'", JSON.stringify(contract), JSON.stringify(candidateA));
  await seed(h.store, "UPDATE task_runs SET candidate_id='cand-A' WHERE id='run-io'");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness,candidate_id) VALUES('run-dev-b','t-io','execution',1,2,'2026-11-24T08:09:00Z','2026-11-24T08:09:05Z','succeeded','{}','{}','dev','pi','cand-B')");
  // New writer runs start with the existing candidate already on task_records; they must not inherit its output.
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness,candidate_id) VALUES('run-dev-running','t-io','execution',1,2,'2026-11-24T08:12:00Z',NULL,'running','{}','{}','dev','pi','cand-B')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness,candidate_id) VALUES('run-dev-failed','t-io','execution',1,2,'2026-11-24T08:12:10Z','2026-11-24T08:12:15Z','fault','{}','{}','dev','pi','cand-B')");

  const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
    VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
  const at = second => new Date(Date.UTC(2026, 10, 24, 8, 10, second)).toISOString();
  const verdict1 = { outcome: 'return', pass: false, reason: '缺少回归测试', gaps: ['缺少回归测试'], issues: ['缺少回归测试'], residuals: [], core_complete: false, required_evidence_complete: false, acceptable_risk: true };
  const verdict2 = { outcome: 'pass', pass: true, reason: 'Lightweight gatekeeper QA passed.', gaps: [], issues: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true };

  const addQaRound = async ({ n, candidateId, revision, verdict, withAcceptance = true, withRoleResult = true }) => {
    const verifyId = `run-verify-${n}`, qaId = `run-qa-${n}`;
    await seed(h.store,
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,candidate_id) VALUES(?,?, 'verification',1,?,?,?, 'succeeded','{}','{}',NULL,?)",
      verifyId, 't-io', revision, at(n * 10), at(n * 10 + 1), candidateId);
    await seed(h.store,
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness,parent_run_id,candidate_id) VALUES(?,?, 'acceptance',1,?,?,?, 'succeeded','{}','{}','qa','pi',?,?)",
      qaId, 't-io', revision, at(n * 10 + 2), at(n * 10 + 6), verifyId, candidateId);
    if (withRoleResult) await insHist.run('t-io', 'role_result', JSON.stringify({ instance_id: 'inst-qa', role: 'qa', assignment_id: null, result: verdict }), at(n * 10 + 5), qaId, 'role:qa');
    if (withAcceptance) {
      await insHist.run('t-io', 'acceptance_evaluated', JSON.stringify({ evaluation_id: `ev-${n}`, candidate_id: candidateId, revision, elapsed_ms: 10, verdict, method: 'gatekeeper' }), at(n * 10 + 5), verifyId, 'framework');
      await insHist.run('t-io', 'acceptance', JSON.stringify({ ...verdict, candidate_id: candidateId, revision, followups: [], created_at: at(n * 10 + 6) }), at(n * 10 + 6), verifyId, 'framework');
    }
  };

  await addQaRound({ n: 1, candidateId: 'cand-A', revision: 1, verdict: verdict1 });
  await addQaRound({ n: 2, candidateId: 'cand-B', revision: 2, verdict: verdict2 });
  // Round 3 has a QA execution run but no acceptance row: it must not fall back to round 2's latest acceptance.
  await addQaRound({ n: 3, candidateId: 'cand-C', revision: 2, verdict: verdict2, withAcceptance: false, withRoleResult: false });
  await insHist.run('t-io', 'candidate', JSON.stringify(candidateB), '2026-11-24T08:09:05Z', 'run-dev-b', 'executor');
  await seed(h.store, "UPDATE task_records SET revision=2, contract=?, candidate=? WHERE task_id='t-io'", JSON.stringify(contract), JSON.stringify(candidateB));

  const detail = await admin('/api/tasks/t-io');
  assert.equal(detail.status, 200);
  const run = id => detail.value.role_runs.find(item => item.run_id === id);

  const qa1 = run('run-qa-1');
  assert.ok(qa1, 'round 1 QA run is listed');
  assert.equal(qa1.summary, '缺少回归测试');
  assert.equal(qa1.run_input.candidate.id, 'cand-A');
  assert.equal(qa1.run_input.candidate.revision, 1);
  assert.deepEqual(qa1.run_input.candidate.artifacts, [], 'current candidate artifacts are not attached to an earlier QA candidate');
  assert.equal(qa1.run_output.verdict.pass, false);
  assert.deepEqual(qa1.run_output.verdict.issues, ['缺少回归测试']);
  assert.equal(qa1.run_output.verdict.reason, '缺少回归测试');
  assert.deepEqual(qa1.run_input.checklist, [
    '1. Missing tests: Did a code behavior change or bug fix unintentionally omit or skip regression tests?',
    '2. Obvious mistakes: Did the candidate modify the wrong target, leave obvious syntax/logic/debug errors, or fail to answer the requested goal?',
    '3. Data safety: Does the diff, review or report leak credentials, tokens or private internal paths/data?',
    '4. UI visual evidence & severe breakage (when touching user-visible UI or attaching UI screenshots): Are before/after screenshots genuinely captured from full-application renders of real base and real head at matching viewports (not static HTML via renderToStaticMarkup/file://*.html/page.setContent, fake-CSS single-component harnesses, page.route/addStyleTag/flag-toggled fake before on post-fix builds, or reused stale PR screenshots; honest environment blockers requesting human real-device verification are acceptable), and are the raw images free of obvious severe layout breakage, overlap/occlusion, clipping, missing app chrome, or silently hidden/missing labels or controls?',
  ]);

  const qa2 = run('run-qa-2');
  assert.ok(qa2, 'round 2 QA run is listed');
  assert.equal(qa2.summary, 'QA 判定通过，未给出说明');
  assert.equal(qa2.run_input.candidate.id, 'cand-B');
  assert.equal(qa2.run_input.candidate.revision, 2);
  assert.equal(qa2.run_input.candidate.artifacts[0].kind, 'code');
  assert.equal(qa2.run_input.candidate.artifacts[0].version, 'v2');
  assert.equal(qa2.run_output.verdict.pass, true);
  assert.equal(qa2.run_output.verdict.reason, null);
  assert.equal(qa2.run_output.verdict.reason_was_default, true);
  assert.deepEqual(qa2.run_output.verdict.issues, []);

  const qa3 = run('run-qa-3');
  assert.ok(qa3, 'round 3 QA run is listed');
  assert.equal(qa3.summary, null, 'no fallback to the latest acceptance from another QA run');
  assert.equal(qa3.run_output.verdict, null);
  assert.equal(qa3.run_input.candidate.id, 'cand-C');
  assert.equal(qa3.run_input.candidate.revision, 2);
  assert.deepEqual(qa3.run_input.candidate.artifacts, [], 'unrelated candidate artifacts are not attached');

  // A writer run only carries the candidate it actually produced; earlier, new running and failed dev runs stay without it.
  assert.equal(run('run-io').run_output.candidate, undefined);
  assert.equal(run('run-dev-running').run_output.candidate, undefined, 'a running run that started with the existing candidate did not produce it');
  assert.equal(run('run-dev-failed').run_output.candidate, undefined, 'a failed run that started with the existing candidate did not produce it');
  const writerB = run('run-dev-b');
  assert.equal(writerB.run_output.candidate.id, 'cand-B');
  assert.equal(writerB.run_output.candidate.revision, 2);
  assert.equal(writerB.run_output.candidate.artifacts[0].version, 'v2');

  // Polling `/roles` without trace must not read or expand the candidate blob (missing blob here would throw if expanded).
  const rolesPoll = await admin('/api/tasks/t-io/roles');
  assert.equal(rolesPoll.status, 200);
  assert.equal(rolesPoll.value.role_runs, undefined);

  // `/api/tasks/:id/roles?trace=1` loads task summary and task_records contract/candidate for complete run_input.
  const rolesTrace = await admin('/api/tasks/t-io/roles?trace=1');
  assert.equal(rolesTrace.status, 200);
  const tracedQa2 = rolesTrace.value.role_runs.find(item => item.run_id === 'run-qa-2');
  assert.ok(tracedQa2, 'trace includes the QA run');
  assert.equal(tracedQa2.run_input.goal, '修复登录按钮');
  assert.deepEqual(tracedQa2.run_input.criteria, ['按钮可点击']);
  assert.equal(tracedQa2.run_input.candidate.id, 'cand-B');
  assert.equal(tracedQa2.run_input.candidate.revision, 2);
  assert.equal(tracedQa2.run_input.candidate.artifacts[0].version, 'v2');
  assert.equal(tracedQa2.run_output.verdict.pass, true);
});


test('#296: per-run step loading keeps an older run complete past the retired 500-row task-wide limit and ships bounded model text previews', async t => {
  const { admin, h } = await fixture(t);
  const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
    VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-old','t-io','execution',1,1,'2026-11-23T08:00:00Z','2026-11-23T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const fullModelText = 'OLD-VISIBLE-' + 'P'.repeat(1100) + '-END';
  await seed(h.store,
    `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
     VALUES('mr-old','t-io','101','req-old','model-1','gpt-5.4','2026-11-23T08:01:00Z','2026-11-23T08:01:05Z',200,'received',?,?)`,
    JSON.stringify({ model: 'gpt-5.4', input: [{ role: 'developer', content: 'old prompt' }, { role: 'user', content: 'old task' }] }),
    JSON.stringify({ id: 'resp-old', model: 'gpt-5.4', content: fullModelText, thinking: 'SECRET', tool_calls: [], stop_reason: 'completed', usage: {} }),
  );
  await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'old-c', name: 'read_file', arguments: { path: 'src/old.ts' } }), '2026-11-23T08:01:02Z', 'run-old', 'agent');
  await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'old-c', observation: { data: { content: 'old file body' } } }), '2026-11-23T08:01:03Z', 'run-old', 'agent');
  await insHist.run('t-io', 'model_request', JSON.stringify({ request_id: 'mr-old', state: 'received', http_status: 200,
    request_source: 'model_requests:mr-old:request', response_source: 'model_requests:mr-old:response' }), '2026-11-23T08:01:05Z', 'run-old', 'framework');
  await insHist.run('t-io', 'role_result', JSON.stringify({ role: 'dev', result: { summary: '较早一棒完成', findings: [] } }), '2026-11-23T08:05:00Z', 'run-old', 'role:dev');
  // More than 500 later step rows in another run must not hide the older run's history.
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-filler','t-io','execution',1,1,'2026-11-25T08:00:00Z','2026-11-25T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const fillerStarted = [], fillerObservations = [];
  for (let i = 0; i < 260; i++) {
    fillerStarted.push(['t-io', 'tool_started', JSON.stringify({ call_id: 'fc-' + i, name: 'read_file', arguments: { path: 'src/f' + i + '.ts' } }), '2026-11-25T08:01:00Z', 'run-filler', 'agent']);
    fillerObservations.push(['t-io', 'tool_observation', JSON.stringify({ call_id: 'fc-' + i, observation: { data: { content: 'body ' + i } } }), '2026-11-25T08:01:01Z', 'run-filler', 'agent']);
  }
  for (const rows of [fillerStarted, fillerObservations]) {
    await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
      SELECT * FROM unnest(${rows.map(r => r[0])}::text[], ${rows.map(r => r[1])}::text[], ${rows.map(r => r[2])}::text[], ${rows.map(r => r[3])}::timestamptz[], ${rows.map(r => r[4])}::text[], ${rows.map(r => r[5])}::text[])`;
  }

  const detail = await admin('/api/tasks/t-io');
  assert.equal(detail.status, 200);
  const oldBlock = detail.value.role_runs.find(item => item.run_id === 'run-old');
  assert.ok(oldBlock, 'the older run is listed');
  assert.equal(oldBlock.steps_loaded, false);
  assert.deepEqual(oldBlock.history_steps, []);
  const oldSteps = await runSteps(admin, 't-io', 'run-old');
  assert.equal(oldSteps.run_id, 'run-old');
  assert.ok(oldSteps.history_steps.length >= 3, 'older run steps load per run despite >500 later task rows');
  const model = oldSteps.history_steps.find(step => step.kind === 'model' && step.input_source);
  assert.ok(model, 'the older model request is present');
  assert.equal(model.output_preview.length, 1000, 'model-visible text ships as a bounded preview');
  assert.equal(model.output_preview_truncated, true);
  assert.ok(model.output_preview.startsWith('OLD-VISIBLE-'));
  assert.ok(!JSON.stringify(oldSteps).includes('SECRET'));
  const full = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(model.output_source)}`);
  assert.equal(full.status, 200);
  assert.equal(full.value.source.content, fullModelText, 'the full model text stays readable on demand');
  const tool = oldSteps.history_steps.find(step => step.kind === 'tool' && step.tool === 'read_file');
  assert.equal(tool.output.content, 'old file body');
  assert.ok(oldSteps.history_steps.some(step => step.kind === 'role_result'));

  // The newer run loads its own steps from the same per-run endpoint.
  const fillerSteps = await runSteps(admin, 't-io', 'run-filler');
  assert.ok(fillerSteps.history_steps.length >= 260);
  assert.equal(fillerSteps.history_steps[0].arguments.path, 'src/f0.ts');
  const missing = await admin('/api/tasks/t-io/runs/no-such-run/steps');
  assert.equal(missing.status, 404);
});

test('#296: Manager reruns carry the worker result as wake reason while worker input keeps the delegation and steering phases stay grouped per run', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-wake','101','development.issue','running','#296 handoff','model','2026-11-26T08:00:00Z','2026-11-26T08:10:00Z')");
  await seed(h.store, "UPDATE task_records SET revision=1, contract=? WHERE task_id='t-wake'",
    JSON.stringify({ goal: '修复登录按钮', scope: ['src/'], criteria: ['按钮可用'], endpoint: 'reviewable_pull_request', source: {} }));
  const insRun = (...vals) => seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,assignment_id,harness) VALUES(?,?, 'execution',1,1,?,?,?,'{}','{}',?,?,?)", ...vals);
  await insRun('mgr-1', 't-wake', '2026-11-26T08:00:05Z', '2026-11-26T08:00:20Z', 'succeeded', 'manager', null, 'pi');
  await insRun('dev-1', 't-wake', '2026-11-26T08:00:25Z', '2026-11-26T08:04:00Z', 'succeeded', 'dev', 'asg-dev-1', 'pi');
  await insRun('mgr-2', 't-wake', '2026-11-26T08:04:10Z', '2026-11-26T08:04:30Z', 'succeeded', 'manager', null, 'pi');
  const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
    VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
  await insHist.run('t-wake', 'role_handoff', JSON.stringify({ assignment_id: 'asg-dev-1', role: 'dev', purpose: '修复登录按钮并补测试', refs: ['task_history:1'] }), '2026-11-26T08:00:25Z', 'mgr-1', 'role:manager');
  await insHist.run('t-wake', 'role_result', JSON.stringify({ role: 'dev', assignment_id: 'asg-dev-1', result: { summary: '已修复登录按钮并通过测试', findings: [] } }), '2026-11-26T08:04:00Z', 'dev-1', 'role:dev');
  await insHist.run('t-wake', 'live_steering', JSON.stringify({ guidance_id: 'g-1', instruction: '补一条回归测试', actor: 'u-1', source: 'console' }), '2026-11-26T08:02:00Z', 'dev-1', 'u-1');
  await insHist.run('t-wake', 'steering_delivered', JSON.stringify({ guidance_id: 'g-1', attempt: 1, role: 'dev', actor: 'role:dev', mode: 'tool_turn_boundary' }), '2026-11-26T08:02:10Z', 'dev-1', 'role:dev');
  await insHist.run('t-wake', 'steering_absorbed', JSON.stringify({ guidance_id: 'g-1', summary: '先补回归测试再继续', role: 'dev', actor: 'role:dev', source: 'executing_role_reply' }), '2026-11-26T08:02:20Z', 'dev-1', 'role:dev');

  const detail = await admin('/api/tasks/t-wake');
  assert.equal(detail.status, 200);
  const run = id => detail.value.role_runs.find(item => item.run_id === id);
  const dev = run('dev-1');
  assert.equal(dev.run_input.purpose, '修复登录按钮并补测试');
  assert.deepEqual(dev.run_input.refs, ['task_history:1']);
  assert.equal(run('mgr-1').run_input.wake_reason, undefined, 'the first manager turn has the task goal, not a wake reason');
  const mgr2 = run('mgr-2');
  assert.match(mgr2.run_input.wake_reason, /Developer 交回结果：已修复登录按钮并通过测试/);
  assert.equal(mgr2.run_input.wake_source, 'dev');

  const devSteps = await runSteps(admin, 't-wake', 'dev-1');
  assert.equal(devSteps.steering.length, 1);
  assert.equal(devSteps.steering[0].instruction, '补一条回归测试');
  assert.equal(devSteps.steering[0].status, 'absorbed');
  assert.deepEqual(devSteps.steering[0].phases.map(phase => phase.phase), ['submitted', 'delivered', 'absorbed']);
  assert.equal(devSteps.steering[0].summary, '先补回归测试再继续');
});


test('#296: collapsed step summaries match normalized per-run steps for lifecycle events, stored event headers, native dedupe and protocol results', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-summary','101','development.issue','completed','#296 summary parity','done','2026-11-27T08:00:00Z','2026-11-27T08:10:00Z')");
  const insRun = (...vals) => seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,'execution',1,1,?,?,?,'{}','{}',?,'pi')", ...vals);
  await insRun('run-events', 't-summary', '2026-11-27T08:00:01Z', '2026-11-27T08:01:00Z', 'succeeded', 'dev');
  await insRun('run-native', 't-summary', '2026-11-27T08:01:01Z', '2026-11-27T08:02:00Z', 'succeeded', 'dev');
  await insRun('run-protocol', 't-summary', '2026-11-27T08:02:01Z', '2026-11-27T08:03:00Z', 'succeeded', 'qa');
  const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
    VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
  const event = (runId, type, data, at) => insHist.run('t-summary', 'role_run_event', JSON.stringify(data), at, runId, 'harness');
  // Only message and harness tool_call events are execution steps; lifecycle and tool_result rows are not.
  await event('run-events', 'role_run_event', { type: 'run_started', data: { assignment_id: 'a1' } }, '2026-11-27T08:00:01Z');
  await event('run-events', 'role_run_event', { type: 'tool_call', data: { harness_event: 'tool', name: 'read_file', input: { path: 'src/a.ts' }, status: 'ok' } }, '2026-11-27T08:00:02Z');
  await event('run-events', 'role_run_event', { type: 'tool_result', data: { harness_event: 'tool', name: 'read_file', phase: 'completed' } }, '2026-11-27T08:00:03Z');
  await event('run-events', 'role_run_event', { type: 'message', data: { text: 'hello from events' } }, '2026-11-27T08:00:04Z');
  await event('run-events', 'role_run_event', { type: 'ended', data: { status: 'completed' } }, '2026-11-27T08:00:05Z');
  // A blob-stored role_run_event keeps its classification in the header so metadata counts the same message step.
  const largeText = 'LARGE-VISIBLE-' + 'M'.repeat(3000) + '-END';
  const largeRef = await traceEvent(h.store, 't-summary', 'role_run_event', { type: 'message', data: { text: largeText } }, 'run-events', 'harness', [], new Date('2026-11-27T08:00:06Z'));
  const storedHeader = copyGet(h.store, "SELECT data FROM task_history WHERE id=CAST(substr(?,14) AS bigint)", largeRef);
  assert.ok(storedHeader.data.startsWith('{"$historyBody":'), 'the large event body is stored through its header');
  const header = JSON.parse(storedHeader.data);
  assert.equal(header.fields.type, 'message');
  assert.equal(header.fields.event_has_text, true);
  await insHist.run('t-summary', 'role_result', JSON.stringify({ role: 'dev', result: { summary: 'events done', findings: [] } }), '2026-11-27T08:00:07Z', 'run-events', 'role:dev');

  // Native tool rows are authoritative; a harness tool_call event for the same run must not double-count.
  await insHist.run('t-summary', 'tool_started', JSON.stringify({ call_id: 'n1', name: 'read_file', arguments: { path: 'src/n.ts' } }), '2026-11-27T08:01:02Z', 'run-native', 'agent');
  await insHist.run('t-summary', 'tool_observation', JSON.stringify({ call_id: 'n1', observation: { data: { content: 'native body' } } }), '2026-11-27T08:01:03Z', 'run-native', 'agent');
  await insHist.run('t-summary', 'tool_started', JSON.stringify({ call_id: 'n2', name: 'run_command', arguments: { command: 'npm test' } }), '2026-11-27T08:01:04Z', 'run-native', 'agent');
  await insHist.run('t-summary', 'tool_observation', JSON.stringify({ call_id: 'n2', observation: { data: { error: 'boom' } } }), '2026-11-27T08:01:05Z', 'run-native', 'agent');
  await event('run-native', 'role_run_event', { type: 'tool_call', data: { harness_event: 'tool', name: 'read_file', input: { path: 'src/dup.ts' }, status: 'ok' } }, '2026-11-27T08:01:06Z');
  await insHist.run('t-summary', 'model_request', JSON.stringify({ request_id: 'm-http', state: 'http_error', http_status: 500,
    request_source: 'model_requests:m-http:request', response_source: 'model_requests:m-http:response' }), '2026-11-27T08:01:07Z', 'run-native', 'framework');
  await insHist.run('t-summary', 'role_result', JSON.stringify({ role: 'dev', result: { summary: 'native done', findings: [] } }), '2026-11-27T08:01:08Z', 'run-native', 'role:dev');

  await insHist.run('t-summary', 'role_result', JSON.stringify({ role: 'qa', result: { summary: '通过', findings: [] } }), '2026-11-27T08:02:02Z', 'run-protocol', 'role:qa');
  await insHist.run('t-summary', 'acceptance_evaluated', JSON.stringify({ outcome: 'pass', verdict: { pass: true } }), '2026-11-27T08:02:03Z', 'run-protocol', 'framework');
  await insHist.run('t-summary', 'acceptance', JSON.stringify({ outcome: 'pass', pass: true }), '2026-11-27T08:02:04Z', 'run-protocol', 'framework');

  const detail = await admin('/api/tasks/t-summary');
  assert.equal(detail.status, 200);
  const expected = {
    'run-events': { steps: 4, tools: 1, commands: 0, has_error: false },
    'run-native': { steps: 4, tools: 1, commands: 1, has_error: true },
    'run-protocol': { steps: 3, tools: 0, commands: 0, has_error: false },
  };
  for (const [runId, summary] of Object.entries(expected)) {
    const block = detail.value.role_runs.find(item => item.run_id === runId);
    assert.ok(block, runId);
    assert.deepEqual(block.steps_summary, summary, `${runId} collapsed summary counts only normalized steps`);
    assert.equal(block.steps_loaded, false);
    const loaded = await runSteps(admin, 't-summary', runId);
    assert.equal(loaded.steps_summary.steps, summary.steps, `${runId} loaded steps match`);
    assert.deepEqual(block.steps_summary, loaded.steps_summary, `${runId} collapsed and expanded summaries are identical`);
  }
});

test('#296: a role_run_event over 64 KiB stays a readable source-backed step and counts once in summaries', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-huge-event','t-io','execution',1,1,'2026-11-28T08:00:00Z','2026-11-28T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const hugeText = 'HUGE-EVENT-START-' + 'Q'.repeat(70000) + '-HUGE-EVENT-END';
  const ref = await traceEvent(h.store, 't-io', 'role_run_event', { type: 'message', data: { text: hugeText } }, 'run-huge-event', 'harness', [], new Date('2026-11-28T08:01:00Z'));
  const detail = await admin('/api/tasks/t-io');
  const block = detail.value.role_runs.find(item => item.run_id === 'run-huge-event');
  assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false });
  const loaded = await runSteps(admin, 't-io', 'run-huge-event');
  assert.deepEqual(loaded.steps_summary, block.steps_summary);
  assert.equal(loaded.history_steps.length, 1);
  const step = loaded.history_steps[0];
  assert.equal(step.kind, 'event');
  assert.equal(step.body_omitted, true);
  assert.equal(step.oversize, true);
  assert.equal(step.source_ref, ref);
  assert.equal(step.arguments, null);
  assert.equal(step.output, null);
  const full = await admin(`/api/tasks/t-io/source?ref=${encodeURIComponent(ref)}`);
  assert.equal(full.status, 200);
  assert.equal(full.value.source.data.data.text, hugeText);
});

test('#296: Pi native started/completed bullet events merge arguments, result and failure into one tool step', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-pi','101','development.issue','completed','#296 Pi native tool events','done','2026-11-29T08:00:00Z','2026-11-29T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-pi-native','t-pi','execution',1,1,'2026-11-29T08:00:05Z','2026-11-29T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const insertEvent = async (data, at) => {
    const [row] = await h.store.pg.sql`INSERT INTO task_history (task_id,type,data,created_at,run_id,actor)
      VALUES ('t-pi','role_run_event',${JSON.stringify(data)},${at},'run-pi-native','harness') RETURNING id`;
    return Number(row.id);
  };
  // These rows reproduce appendRunEvent() for runner/pi-entry.mjs: a started event carries `arguments`; a completed
  // event carries `result`/`isError`, and the two are linked by `call_id`.
  const readStart = await insertEvent({ type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'read', call_id: 'pi-read-1', arguments: { path: 'src/pi.ts' } } }, '2026-11-29T08:01:00Z');
  const readEnd = await insertEvent({ type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'read', call_id: 'pi-read-1', result: { content: [{ type: 'text', text: 'PI-FILE-BODY' }] }, isError: false, duration_ms: 12 } }, '2026-11-29T08:01:01Z');
  const cmdStart = await insertEvent({ type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'bash', call_id: 'pi-cmd-2', arguments: { command: 'npm test' } } }, '2026-11-29T08:02:00Z');
  const cmdEnd = await insertEvent({ type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'bash', call_id: 'pi-cmd-2', result: { content: [{ type: 'text', text: 'PI-FAIL-BODY' }] }, isError: true, duration_ms: 25 } }, '2026-11-29T08:02:01Z');

  const detail = await admin('/api/tasks/t-pi');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-pi-native');
  assert.deepEqual(block.steps_summary, { steps: 2, tools: 1, commands: 1, has_error: true }, 'collapsed summary merges start/completion pairs');
  const loaded = await runSteps(admin, 't-pi', 'run-pi-native');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'expanded and collapsed summaries agree');
  assert.equal(loaded.history_steps.length, 2, 'start and completion events are one step, never two');
  const read = loaded.history_steps.find(step => step.tool === 'read');
  assert.ok(read);
  assert.equal(read.call_id, 'pi-read-1');
  assert.equal(read.status, 'ok');
  assert.equal(read.arguments.path, 'src/pi.ts');
  assert.equal(read.output.content[0].text, 'PI-FILE-BODY');
  assert.equal(read.input_source, `task_history:${readStart}`);
  assert.equal(read.output_source, `task_history:${readEnd}`, 'input and output point to their own event rows');
  const cmd = loaded.history_steps.find(step => step.tool === 'bash');
  assert.ok(cmd);
  assert.equal(cmd.status, 'error');
  assert.equal(cmd.arguments.command, 'npm test');
  assert.equal(cmd.output.content[0].text, 'PI-FAIL-BODY');
  assert.equal(cmd.input_source, `task_history:${cmdStart}`);
  assert.equal(cmd.output_source, `task_history:${cmdEnd}`);
});

test('#296: legacy role_run_event blob headers without classifier fields still agree with per-run steps', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-legacy','101','development.issue','completed','#296 legacy header','done','2026-11-30T08:00:00Z','2026-11-30T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-legacy','t-legacy','execution',1,1,'2026-11-30T08:00:05Z','2026-11-30T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const legacyText = 'LEGACY-HEADER-' + 'L'.repeat(3000) + '-END';
  const ref = await traceEvent(h.store, 't-legacy', 'role_run_event', { type: 'message', data: { text: legacyText } }, 'run-legacy', 'harness', [], new Date('2026-11-30T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  const header = JSON.parse(stored.data);
  assert.ok(header.fields.type === 'message' && header.fields.event_has_text, 'new blob headers carry classification fields');
  // Simulate a header written before event type/name/error fields were stored, while keeping the referenced body.
  const oldFields = {};
  if (header.fields.candidate_id !== undefined) oldFields.candidate_id = header.fields.candidate_id;
  if (header.fields.revision !== undefined) oldFields.revision = header.fields.revision;
  header.fields = oldFields;
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;

  const detail = await admin('/api/tasks/t-legacy');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-legacy');
  assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false }, 'old blob header still counts its one step');
  const loaded = await runSteps(admin, 't-legacy', 'run-legacy');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'collapsed and expanded summaries stay identical for old headers');
  assert.equal(loaded.history_steps.length, 1);
  const step = loaded.history_steps[0];
  assert.equal(step.kind, 'model');
  assert.equal(step.status, 'ok');
  assert.ok(String(step.output ?? step.output_preview).startsWith('LEGACY-HEADER-'));
});

test('#296: >64 KiB Pi native tool completions merge with their call and keep failure status and summaries', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-pi-huge','101','development.issue','completed','#296 Pi oversized tool events','done','2026-12-01T08:00:00Z','2026-12-01T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-pi-huge','t-pi-huge','execution',1,1,'2026-12-01T08:00:05Z','2026-12-01T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const insRow = async data => {
    const [row] = await h.store.pg.sql`INSERT INTO task_history (task_id,type,data,created_at,run_id,actor)
      VALUES ('t-pi-huge','role_run_event',${JSON.stringify(data)},'2026-12-01T08:01:00Z','run-pi-huge','harness') RETURNING id`;
    return Number(row.id);
  };
  const hugeText = 'HUGE-PI-RESULT-' + 'X'.repeat(70000) + '-END';
  const hugeArgs = 'HUGE-PI-ARGS-' + 'Y'.repeat(70000) + '-END';

  const okStart = await insRow({ type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'read', call_id: 'huge-ok', arguments: { path: 'big.txt' } } });
  const okEndRef = await traceEvent(h.store, 't-pi-huge', 'role_run_event', { type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'read', call_id: 'huge-ok', result: { content: [{ type: 'text', text: hugeText }] }, isError: false } }, 'run-pi-huge', 'harness', [], new Date('2026-12-01T08:01:10Z'));
  const failStart = await insRow({ type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'bash', call_id: 'huge-fail', arguments: { command: 'npm test' } } });
  const failEndRef = await traceEvent(h.store, 't-pi-huge', 'role_run_event', { type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'bash', call_id: 'huge-fail', result: { content: [{ type: 'text', text: hugeText }] }, isError: true } }, 'run-pi-huge', 'harness', [], new Date('2026-12-01T08:01:20Z'));
  const argStartRef = await traceEvent(h.store, 't-pi-huge', 'role_run_event', { type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'write', call_id: 'huge-args', arguments: { path: 'big-out.txt', content: hugeArgs } } }, 'run-pi-huge', 'harness', [], new Date('2026-12-01T08:01:30Z'));
  const argEnd = await insRow({ type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'write', call_id: 'huge-args', result: { content: [{ type: 'text', text: 'WRITE-OK' }] }, isError: false } });
  const idOf = ref => Number(ref.slice('task_history:'.length));

  const detail = await admin('/api/tasks/t-pi-huge');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-pi-huge');
  assert.deepEqual(block.steps_summary, { steps: 3, tools: 2, commands: 1, has_error: true }, 'oversized completions still merge and report failure');
  const loaded = await runSteps(admin, 't-pi-huge', 'run-pi-huge');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'collapsed and expanded summaries agree for oversized events');
  assert.equal(loaded.history_steps.length, 3, 'each native call is one merged step, never a second generic event');
  const byTool = new Map(loaded.history_steps.map(step => [step.tool, step]));
  const read = byTool.get('read');
  assert.ok(read);
  assert.equal(read.status, 'ok');
  assert.equal(read.arguments.path, 'big.txt');
  assert.equal(read.output, null);
  assert.equal(read.output_omitted, true);
  assert.equal(read.oversize, true);
  assert.equal(read.input_source, `task_history:${okStart}`);
  assert.equal(read.output_source, okEndRef, 'the oversized completion stays readable through its own source');
  const bash = byTool.get('bash');
  assert.ok(bash);
  assert.equal(bash.status, 'error', 'an oversized isError completion marks the merged step failed');
  assert.equal(bash.arguments.command, 'npm test');
  assert.equal(bash.output_omitted, true);
  assert.equal(bash.input_source, `task_history:${failStart}`);
  assert.equal(bash.output_source, failEndRef);
  const write = byTool.get('write');
  assert.ok(write);
  assert.equal(write.status, 'ok');
  assert.equal(write.arguments, null);
  assert.equal(write.input_omitted, true);
  assert.equal(write.input_source, argStartRef, 'oversized arguments remain readable through their own source');
  assert.equal(write.output.content[0].text, 'WRITE-OK');
  assert.equal(write.output_source, `task_history:${argEnd}`);
  const source = await admin(`/api/tasks/t-pi-huge/source?ref=${encodeURIComponent(okEndRef)}`);
  assert.equal(source.status, 200);
  assert.ok(JSON.stringify(source.value).includes('HUGE-PI-RESULT-'));
});

test('#296: legacy >64 KiB role_run_event headers recover tool classification, merge and failure status', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-legacy-huge','101','development.issue','completed','#296 legacy oversized tool event','done','2026-11-30T09:00:00Z','2026-11-30T09:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-legacy-huge','t-legacy-huge','execution',1,1,'2026-11-30T09:00:05Z','2026-11-30T09:05:00Z','succeeded','{}','{}','dev','pi')");
  const stripFields = async ref => {
    const id = Number(ref.slice('task_history:'.length));
    const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
    const header = JSON.parse(stored.data);
    const oldFields = {};
    if (header.fields?.candidate_id !== undefined) oldFields.candidate_id = header.fields.candidate_id;
    if (header.fields?.revision !== undefined) oldFields.revision = header.fields.revision;
    header.fields = oldFields;
    await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;
    return id;
  };
  const startRef = await traceEvent(h.store, 't-legacy-huge', 'role_run_event', {
    type: 'tool_call', data: { harness_event: 'tool', phase: 'started', name: 'bash', call_id: 'legacy-huge', arguments: { command: 'npm test' } },
  }, 'run-legacy-huge', 'harness', [], new Date('2026-11-30T09:01:00Z'));
  const startId = await stripFields(startRef);
  const hugeText = 'LEGACY-HUGE-' + 'Z'.repeat(70000) + '-END';
  const endRef = await traceEvent(h.store, 't-legacy-huge', 'role_run_event', {
    type: 'tool_result', data: { harness_event: 'tool', phase: 'completed', name: 'bash', call_id: 'legacy-huge', result: { content: [{ type: 'text', text: hugeText }] }, isError: true },
  }, 'run-legacy-huge', 'harness', [], new Date('2026-11-30T09:01:01Z'));
  const endId = await stripFields(endRef);

  const detail = await admin('/api/tasks/t-legacy-huge');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-legacy-huge');
  assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 1, has_error: true }, 'legacy oversized completion merges its start and keeps the error flag');
  const loaded = await runSteps(admin, 't-legacy-huge', 'run-legacy-huge');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'collapsed and expanded summaries agree for legacy oversized events');
  assert.equal(loaded.history_steps.length, 1, 'legacy start and oversized completion are one tool step');
  const step = loaded.history_steps[0];
  assert.equal(step.kind, 'tool');
  assert.equal(step.tool, 'bash');
  assert.equal(step.status, 'error');
  assert.equal(step.arguments.command, 'npm test');
  assert.equal(step.output, null);
  assert.equal(step.output_omitted, true);
  assert.equal(step.oversize, true);
  assert.equal(step.input_source, `task_history:${startId}`);
  assert.equal(step.output_source, `task_history:${endId}`);
  const source = await admin(`/api/tasks/t-legacy-huge/source?ref=${encodeURIComponent(endRef)}`);
  assert.equal(source.status, 200);
  assert.ok(JSON.stringify(source.value).includes('LEGACY-HUGE-'));
});

test('#296: task detail summaries merge same-category log-only steps and old control transport ids', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-mix','101','development.issue','completed','#296 mixed step summaries','done','2026-12-02T08:00:00Z','2026-12-02T08:10:00Z')");
  for (const [id, role] of [['run-mix-cmd', 'dev'], ['run-mix-tool', 'dev'], ['run-mix-control', 'manager']]) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-mix','execution',1,1,'2026-12-02T08:00:05Z','2026-12-02T08:05:00Z','succeeded','{}','{}',?,'pi')", id, role);
  }
  const insHistory = async (runId, type, data, at) => {
    await h.store.pg.sql`INSERT INTO task_history (task_id,type,data,created_at,run_id,actor)
      VALUES ('t-mix',${type},${JSON.stringify(data)},${at},${runId},'harness')`;
  };
  const insLog = async (id, runId, content, at) => {
    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
      VALUES (${id},'t-mix','101',${runId},${JSON.stringify(content)},${at})`;
  };

  // command A in history + command B only in task_logs: both count in the same command category.
  await insHistory('run-mix-cmd', 'tool_started', { name: 'run_command', call_id: 'hist-cmd', arguments: { command: 'npm test' } }, '2026-12-02T08:01:00Z');
  await insHistory('run-mix-cmd', 'tool_observation', { call_id: 'hist-cmd', observation: { data: { content: 'tests passed' } } }, '2026-12-02T08:01:01Z');
  await insLog('log-cmd', 'run-mix-cmd', { type: 'command', command: 'npm run lint', output: 'lint ok', exit_code: 0 }, '2026-12-02T08:01:30Z');

  // tool A in history + a distinct tool B only in task_logs: both count in the same tool category.
  await insHistory('run-mix-tool', 'tool_started', { name: 'read_file', call_id: 'hist-tool', arguments: { path: 'src/a.ts' } }, '2026-12-02T08:02:00Z');
  await insHistory('run-mix-tool', 'tool_observation', { call_id: 'hist-tool', observation: { data: { content: 'A' } } }, '2026-12-02T08:02:01Z');
  await insLog('log-tool', 'run-mix-tool', { type: 'tool', name: 'read_file', call_id: 'log-tool', arguments: { path: 'src/b.ts' }, result: { content: 'B' } }, '2026-12-02T08:02:30Z');

  // Pi control-plane tool: history kept the mailbox request id while task_logs used the Pi SDK call id.
  await insHistory('run-mix-control', 'tool_started', { name: 'delegate_role', call_id: 'a'.repeat(48), transport: 'mailbox', arguments: { role: 'dev', reason: 'implement' } }, '2026-12-02T08:03:00Z');
  await insHistory('run-mix-control', 'tool_observation', { call_id: 'a'.repeat(48), observation: { data: { content: 'delegated' } } }, '2026-12-02T08:03:01Z');
  await insLog('log-control', 'run-mix-control', { type: 'tool', name: 'delegate_role', call_id: 'pi-control-1', arguments: { role: 'dev', reason: 'implement' }, result: { content: 'delegated' } }, '2026-12-02T08:03:02Z');

  const detail = await admin('/api/tasks/t-mix');
  assert.equal(detail.status, 200);
  const blocks = new Map(detail.value.role_runs.map(block => [block.run_id, block]));
  assert.deepEqual(blocks.get('run-mix-cmd').steps_summary, { steps: 2, tools: 0, commands: 2, has_error: false }, 'command+command summary includes both log-only and history steps');
  assert.deepEqual(blocks.get('run-mix-tool').steps_summary, { steps: 2, tools: 2, commands: 0, has_error: false }, 'tool+tool summary includes both log-only and history steps');
  assert.deepEqual(blocks.get('run-mix-control').steps_summary, { steps: 1, tools: 1, commands: 0, has_error: false }, 'one Pi control call is one step across transport ids');
  for (const runId of ['run-mix-cmd', 'run-mix-tool', 'run-mix-control']) {
    const loaded = await runSteps(admin, 't-mix', runId);
    assert.deepEqual(loaded.steps_summary, blocks.get(runId).steps_summary, `${runId} expanded and collapsed summaries agree`);
    assert.equal(loaded.history_steps.length, 1, `${runId} keeps its one normalized history step`);
  }
});


test('#296: >2 KiB task_logs behind content_ref still match compact history steps for both detail and loaded summaries', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-large-log','101','development.issue','completed','#296 large task logs','done','2026-12-03T08:00:00Z','2026-12-03T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-large-log','t-large-log','execution',1,1,'2026-12-03T08:00:05Z','2026-12-03T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const largeText = 'LARGE-MODEL-' + 'A'.repeat(3000) + '-END';
  await traceEvent(h.store, 't-large-log', 'role_run_event', { type: 'message', data: { text: largeText } }, 'run-large-log', 'harness', [], new Date('2026-12-03T08:01:00Z'));
  const taskRow = copyGet(h.store, "SELECT * FROM tasks WHERE id='t-large-log'");
  await withRunTraceScope('t-large-log', 'run-large-log', 'dev', () => insertTaskLog(
    h.store, taskRow, JSON.stringify({ type: 'model', content: largeText }), '2026-12-03T08:01:00Z', 'log-large-model',
  ));
  const [modelRow] = await h.store.pg.sql`SELECT content, content_ref FROM task_logs WHERE id='log-large-model'`;
  assert.ok(modelRow.content_ref, 'the large model log is stored behind content_ref');
  assert.ok(!String(modelRow.content).includes('LARGE-MODEL-'), 'the SQL header drops the long model text');

  const longPath = 'src/' + 'p'.repeat(300) + '.ts';
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
    ('t-large-log','tool_started',${JSON.stringify({ name: 'read_file', call_id: 'hist-big-path', transport: 'mailbox', arguments: { path: longPath } })},'2026-12-03T08:02:00Z','run-large-log','harness'),
    ('t-large-log','tool_observation',${JSON.stringify({ call_id: 'hist-big-path', observation: { data: { content: 'ok' } } })},'2026-12-03T08:02:01Z','run-large-log','harness')`;
  await withRunTraceScope('t-large-log', 'run-large-log', 'dev', () => insertTaskLog(
    h.store, taskRow, JSON.stringify({ type: 'tool', name: 'read_file', call_id: 'pi-big-path', arguments: { path: longPath }, result: { content: 'R'.repeat(3000) } }),
    '2026-12-03T08:02:02Z', 'log-large-tool',
  ));
  const [toolRow] = await h.store.pg.sql`SELECT content, content_ref FROM task_logs WHERE id='log-large-tool'`;
  assert.ok(toolRow.content_ref);
  assert.ok(!String(toolRow.content).includes(longPath), 'the SQL header drops the long tool path');

  const expected = { steps: 2, tools: 1, commands: 0, has_error: false };
  const detail = await admin('/api/tasks/t-large-log');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-large-log');
  assert.deepEqual(block.steps_summary, expected, 'large model/tool logs do not inflate the detail summary');
  const loaded = await runSteps(admin, 't-large-log', 'run-large-log');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'loaded summary matches the detail summary');
  assert.equal(loaded.history_steps.length, 2);
});

test('#296: legacy task_logs with NULL run_id follow the same run-time attribution in detail and loaded summaries', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-null-run','101','development.issue','completed','#296 legacy null run log','done','2026-12-04T08:00:00Z','2026-12-04T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-null','t-null-run','execution',1,1,'2026-12-04T08:00:05Z','2026-12-04T08:05:00Z','succeeded','{}','{}','dev','pi')");
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
    ('t-null-run','tool_started',${JSON.stringify({ name: 'run_command', call_id: 'hist-null-cmd', arguments: { command: 'npm test' } })},'2026-12-04T08:01:00Z','run-null','harness'),
    ('t-null-run','tool_observation',${JSON.stringify({ call_id: 'hist-null-cmd', observation: { data: { content: 'tests passed' } } })},'2026-12-04T08:01:01Z','run-null','harness')`;
  const taskRow = copyGet(h.store, "SELECT * FROM tasks WHERE id='t-null-run'");
  await insertTaskLog(h.store, taskRow, JSON.stringify({ type: 'command', command: 'npm run lint', output: 'lint ok', exit_code: 0 }), '2026-12-04T08:01:30Z', 'log-null-run');
  const [legacyRow] = await h.store.pg.sql`SELECT run_id FROM task_logs WHERE id='log-null-run'`;
  assert.equal(legacyRow.run_id, null, 'the legacy task log has no run_id');

  const expected = { steps: 2, tools: 0, commands: 2, has_error: false };
  const detail = await admin('/api/tasks/t-null-run');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-null');
  assert.deepEqual(block.steps_summary, expected, 'detail summary includes a legacy NULL-run_id log assigned by run time span');
  const loaded = await runSteps(admin, 't-null-run', 'run-null');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'loaded summary uses the same attribution');
});

test('#296: task detail builds compact summaries for many completed runs without per-run history queries or model snapshots', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-perf','101','development.issue','completed','#296 detail summary budget','done','2026-12-05T08:00:00Z','2026-12-05T08:20:00Z')");
  for (let i = 0; i < 8; i++) {
    const runId = `run-perf-${i}`;
    const started = `2026-12-05T08:0${i}:05Z`;
    const ended = `2026-12-05T08:0${i}:50Z`;
    const at = `2026-12-05T08:0${i}:20Z`;
    const logAt = `2026-12-05T08:0${i}:25Z`;
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-perf','execution',1,1,?,?,?,'{}','{}','dev','pi')", runId, started, ended, 'succeeded');
    await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
      ('t-perf','model_request',${JSON.stringify({ request_id: `req-perf-${i}`, state: 'received', http_status: 200, request_source: `model_requests:req-perf-${i}:request`, response_source: `model_requests:req-perf-${i}:response` })},${at},${runId},'framework')`;
    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
      (${`log-perf-${i}`},'t-perf','101',${runId},${JSON.stringify({ type: 'model', content: `MODEL-TEXT-${i}` })},${logAt})`;
  }
  const { result: detail, seen } = await pgStatements(h.store, () => admin('/api/tasks/t-perf'));
  assert.equal(detail.status, 200);
  for (let i = 0; i < 8; i++) {
    const block = detail.value.role_runs.find(item => item.run_id === `run-perf-${i}`);
    assert.ok(block, `run-perf-${i}`);
    assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false }, `run-perf-${i} summary keeps one model step`);
    assert.equal(block.steps_loaded, false);
  }
  const modelSnapshotQueries = seen.filter(statement => /response_snapshot\s*,\s*response_ref\s+FROM\s+model_requests/i.test(statement));
  assert.equal(modelSnapshotQueries.length, 0, 'detail summary never reads model response snapshots for completed runs');
  assert.ok(seen.filter(statement => /\bFROM\s+model_requests\b/i.test(statement)).length <= 1, 'only the task-level metrics aggregate may touch model_requests');
  const perRunHistoryQueries = seen.filter(statement => /FROM\s+task_history\s+WHERE\s+task_id=\$\d+\s+AND\s+run_id=\$\d+/i.test(statement));
  assert.equal(perRunHistoryQueries.length, 0, 'detail summary does not run per-run task_history queries');
  const historyQueries = seen.filter(statement => /\bFROM\s+task_history\b/i.test(statement));
  assert.ok(historyQueries.length <= 9, `detail summary keeps history queries constant, saw ${historyQueries.length}`);
});

test('#296: compact model matching keeps distinct message logs and matches model_request by request time', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-distinct-model','101','development.issue','completed','#296 distinct model logs','done','2026-12-06T08:00:00Z','2026-12-06T08:10:00Z')");
  for (const [id, role] of [['run-distinct-message', 'dev'], ['run-request-model', 'dev'], ['run-distinct-blob', 'dev'], ['run-distinct-old-preview', 'dev']]) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-distinct-model','execution',1,1,'2026-12-06T08:00:05Z','2026-12-06T08:05:00Z','succeeded','{}','{}',?,'pi')", id, role);
  }
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
    ('t-distinct-model','role_run_event',${JSON.stringify({ type: 'message', data: { text: 'HISTORY-A' } })},'2026-12-06T08:01:00Z','run-distinct-message','harness'),
    ('t-distinct-model','model_request',${JSON.stringify({ request_id: 'req-request-model', state: 'received', http_status: 200, request_source: 'model_requests:req-request-model:request', response_source: 'model_requests:req-request-model:response' })},'2026-12-06T08:01:00Z','run-request-model','framework')`;
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
    ('log-distinct-model','t-distinct-model','101','run-distinct-message',${JSON.stringify({ type: 'model', content: 'DISTINCT-LOG-B' })},'2026-12-06T08:01:10Z'),
    ('log-request-model','t-distinct-model','101','run-request-model',${JSON.stringify({ type: 'model', content: 'FIRSTBLOCKSECONDBLOCK' })},'2026-12-06T08:01:10Z')`;

  const blobRef = await traceEvent(h.store, 't-distinct-model', 'role_run_event', { type: 'message', data: { text: 'HISTORY-BLOB-' + 'H'.repeat(3000) } }, 'run-distinct-blob', 'harness', [], new Date('2026-12-06T08:03:00Z'));
  const blobId = Number(blobRef.slice('task_history:'.length));
  const [blobStored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${blobId}`;
  const blobHeader = JSON.parse(blobStored.data);
  assert.ok(String(blobHeader.fields.event_text_preview ?? '').startsWith('HISTORY-BLOB-'), 'blob role event headers keep a bounded text preview');
  const oldRef = await traceEvent(h.store, 't-distinct-model', 'role_run_event', { type: 'message', data: { text: 'HISTORY-OLD-' + 'O'.repeat(3000) } }, 'run-distinct-old-preview', 'harness', [], new Date('2026-12-06T08:04:00Z'));
  const oldId = Number(oldRef.slice('task_history:'.length));
  const [oldStored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${oldId}`;
  const oldHeader = JSON.parse(oldStored.data);
  delete oldHeader.fields.event_text_preview;
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(oldHeader)} WHERE id=${oldId}`;
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
    ('log-distinct-blob','t-distinct-model','101','run-distinct-blob',${JSON.stringify({ type: 'model', content: 'DISTINCT-BLOB-LOG' })},'2026-12-06T08:03:10Z'),
    ('log-distinct-old-preview','t-distinct-model','101','run-distinct-old-preview',${JSON.stringify({ type: 'model', content: 'DISTINCT-OLD-LOG' })},'2026-12-06T08:04:10Z')`;

  const detail = await admin('/api/tasks/t-distinct-model');
  assert.equal(detail.status, 200);
  const byRun = new Map(detail.value.role_runs.map(block => [block.run_id, block]));
  assert.deepEqual(byRun.get('run-distinct-message').steps_summary, { steps: 2, tools: 0, commands: 0, has_error: false }, 'distinct log-only model step must not be hidden behind message HISTORY-A');
  const messageSteps = await runSteps(admin, 't-distinct-model', 'run-distinct-message');
  assert.deepEqual(messageSteps.steps_summary, byRun.get('run-distinct-message').steps_summary, 'loaded summary keeps both distinct model steps');
  for (const runId of ['run-distinct-blob', 'run-distinct-old-preview']) {
    assert.deepEqual(byRun.get(runId).steps_summary, { steps: 2, tools: 0, commands: 0, has_error: false }, `${runId} keeps both distinct model steps`);
    const loaded = await runSteps(admin, 't-distinct-model', runId);
    assert.deepEqual(loaded.steps_summary, byRun.get(runId).steps_summary, `${runId} loaded summary agrees`);
  }
  assert.deepEqual(byRun.get('run-request-model').steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false }, 'model_request and its public model log are one step by request time');
  const requestSteps = await runSteps(admin, 't-distinct-model', 'run-request-model');
  assert.deepEqual(requestSteps.steps_summary, byRun.get('run-request-model').steps_summary, 'loaded model_request summary matches detail');
});

test('#296: role_run_event rawOutput failures keep has_error and expanded error status aligned', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-raw-output','101','development.issue','completed','#296 rawOutput failure','done','2026-12-07T08:00:00Z','2026-12-07T08:10:00Z')");
  for (const id of ['run-raw-blob', 'run-raw-inline']) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-raw-output','execution',1,1,'2026-12-07T08:00:05Z','2026-12-07T08:05:00Z','succeeded','{}','{}','dev','pi')", id);
  }
  const ref = await traceEvent(h.store, 't-raw-output', 'role_run_event', {
    type: 'tool_call',
    data: { harness_event: 'tool', name: 'bash', call_id: 'raw-blob-1', rawOutput: { error: 'boom', detail: 'D'.repeat(2500) } },
  }, 'run-raw-blob', 'harness', [], new Date('2026-12-07T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  assert.ok(String(stored.data).startsWith('{"$historyBody":'), 'the large rawOutput event uses a blob header');
  const header = JSON.parse(stored.data);
  assert.equal(header.fields.event_is_error, true, 'role event header records rawOutput failures');
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
    ('t-raw-output','role_run_event',${JSON.stringify({ type: 'tool_call', data: { harness_event: 'tool', name: 'bash', call_id: 'raw-inline-2', rawOutput: { error: 'boom-inline' } } })},'2026-12-07T08:02:00Z','run-raw-inline','harness')`;

  const detail = await admin('/api/tasks/t-raw-output');
  assert.equal(detail.status, 200);
  for (const runId of ['run-raw-blob', 'run-raw-inline']) {
    const block = detail.value.role_runs.find(item => item.run_id === runId);
    assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 1, has_error: true }, `${runId} summary reports rawOutput failure`);
    const loaded = await runSteps(admin, 't-raw-output', runId);
    assert.deepEqual(loaded.steps_summary, block.steps_summary, `${runId} loaded summary agrees`);
    assert.equal(loaded.history_steps.length, 1);
    assert.equal(loaded.history_steps[0].status, 'error', `${runId} expanded step is marked error`);
  }
});

test('#296: repeated task detail polls reuse legacy header decoding and log scanning until new rows arrive', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-poll-cache','101','development.issue','completed','#296 detail poll cache','done','2026-12-08T08:00:00Z','2026-12-08T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-poll-cache','t-poll-cache','execution',1,1,'2026-12-08T08:00:05Z','2026-12-08T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const legacyText = 'POLL-LEGACY-' + 'L'.repeat(3000) + '-END';
  const ref = await traceEvent(h.store, 't-poll-cache', 'role_run_event', { type: 'message', data: { text: legacyText } }, 'run-poll-cache', 'harness', [], new Date('2026-12-08T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  const header = JSON.parse(stored.data);
  header.fields = {};
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;

  const trajectories = h.store.trajectories;
  const originalGetBlob = trajectories.getBlob;
  let blobReads = 0;
  trajectories.getBlob = function (...args) { blobReads++; return originalGetBlob.apply(this, args); };
  try {
    const firstWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(firstWait.result.status, 200);
    const firstBlock = firstWait.result.value.role_runs.find(item => item.run_id === 'run-poll-cache');
    assert.deepEqual(firstBlock.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false });
    const firstReads = blobReads;
    assert.ok(firstReads >= 1, 'the first poll decodes the legacy blob header');

    const secondWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(secondWait.result.status, 200);
    assert.equal(blobReads, firstReads, 'unchanged poll reuses the cached legacy decode');
    assert.ok(!secondWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'unchanged poll skips the metadata scan');
    assert.ok(!secondWait.seen.some(statement => /task_history_json\(content\)->>'type' IN/i.test(statement)), 'unchanged poll skips the full task_logs step scan');

    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
      ('log-poll-new','t-poll-cache','101','run-poll-cache',${JSON.stringify({ type: 'command', command: 'npm run lint', exit_code: 0 })},'2026-12-08T08:01:30Z')`;
    const thirdWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(thirdWait.result.status, 200);
    assert.equal(blobReads, firstReads, 'appended task_logs rows reuse the cached legacy history decode');
    const thirdBlock = thirdWait.result.value.role_runs.find(item => item.run_id === 'run-poll-cache');
    assert.deepEqual(thirdBlock.steps_summary, { steps: 2, tools: 0, commands: 1, has_error: false }, 'new log sequence updates the cached summary');
    const stepLogQueries = thirdWait.seen.filter(statement => /task_history_json\(content\)->>'type' IN/i.test(statement));
    assert.ok(stepLogQueries.length >= 1, 'the new log row is loaded');
    assert.ok(stepLogQueries.every(statement => /seq>\$\d+/.test(statement)), 'new log polls load only rows after the cached max(seq)');
    assert.ok(!thirdWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'a task_logs append does not rescan task_history metadata');
  } finally {
    trajectories.getBlob = originalGetBlob;
  }
});

test('#296: active task detail cache incrementally loads appended logs and only the affected run metadata', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-poll-active','101','development.issue','running','#296 active poll cache','work','2026-12-09T08:00:00Z','2026-12-09T08:10:00Z')");
  for (const [id, at] of [['run-poll-old', '2026-12-09T08:00:05Z'], ['run-poll-active', '2026-12-09T08:02:05Z']]) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-poll-active','execution',1,1,?,?,'succeeded','{}','{}','dev','pi')", id, at, '2026-12-09T08:05:00Z');
  }
  const legacyRef = await traceEvent(h.store, 't-poll-active', 'role_run_event', { type: 'message', data: { text: 'ACTIVE-OLD-' + 'O'.repeat(3000) } }, 'run-poll-old', 'harness', [], new Date('2026-12-09T08:01:00Z'));
  const legacyId = Number(legacyRef.slice('task_history:'.length));
  const [legacyStored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${legacyId}`;
  const legacyHeader = JSON.parse(legacyStored.data);
  legacyHeader.fields = {};
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(legacyHeader)} WHERE id=${legacyId}`;
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-poll-active','role_run_event',${JSON.stringify({ type: 'message', data: { text: 'ACTIVE-INITIAL' } })},'2026-12-09T08:03:00Z','run-poll-active','harness')`;

  const trajectories = h.store.trajectories;
  const originalGetBlob = trajectories.getBlob;
  let blobReads = 0;
  trajectories.getBlob = function (...args) { blobReads++; return originalGetBlob.apply(this, args); };
  try {
    const firstWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(firstWait.result.status, 200);
    const firstBlock = firstWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(firstBlock.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false });
    const firstBlobReads = blobReads;
    assert.ok(firstBlobReads >= 1, 'first detail decodes the earlier legacy header');

    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
      VALUES('log-poll-active','t-poll-active','101','run-poll-active',${JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 })},'2026-12-09T08:03:10Z')`;
    const logWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(logWait.result.status, 200);
    const logBlock = logWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(logBlock.steps_summary, { steps: 2, tools: 0, commands: 1, has_error: false });
    assert.equal(blobReads, firstBlobReads, 'an appended log does not touch earlier run metadata');
    assert.ok(!logWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'an appended log skips task_history metadata scans');
    const logStepQueries = logWait.seen.filter(statement => /task_history_json\(content\)->>'type' IN/i.test(statement));
    assert.ok(logStepQueries.some(statement => /seq>\$\d+/.test(statement)), 'the cache loads only the appended log rows');

    await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
      VALUES('t-poll-active','role_run_event',${JSON.stringify({ type: 'message', data: { text: 'ACTIVE-SECOND' } })},'2026-12-09T08:03:20Z','run-poll-active','harness')`;
    const historyWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(historyWait.result.status, 200);
    const historyBlock = historyWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(historyBlock.steps_summary, { steps: 3, tools: 0, commands: 1, has_error: false });
    assert.equal(blobReads, firstBlobReads, 'appending to the active run keeps earlier legacy runs cached');
    assert.ok(historyWait.seen.some(statement => /SELECT DISTINCT run_id FROM task_history/i.test(statement)), 'new history rows identify only affected runs');
    const metaQueries = historyWait.seen.filter(statement => /body_characters|legacy_header/.test(statement));
    assert.ok(metaQueries.length >= 1, 'the affected run metadata is refreshed');
    assert.ok(metaQueries.every(statement => /run_id=\$\d+/.test(statement)), 'history metadata refresh is limited to the affected run');
  } finally {
    trajectories.getBlob = originalGetBlob;
  }
});

test('#296: task detail cache evicts least-recently-used entries at its capacity limit', async t => {
  const { admin, h } = await fixture(t);
  for (let i = 0; i < 33; i++) {
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','completed','cache limit','done','2026-12-10T08:00:00Z','2026-12-10T08:10:00Z')", `t-cache-${i}`);
  }
  for (let i = 0; i < 33; i++) {
    const response = await admin(`/api/tasks/t-cache-${i}`);
    assert.equal(response.status, 200, `task ${i}`);
  }
  const evicted = await pgStatements(h.store, () => admin('/api/tasks/t-cache-0'));
  assert.equal(evicted.result.status, 200);
  assert.ok(evicted.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'the oldest task was evicted and rescans metadata');
  const cached = await pgStatements(h.store, () => admin('/api/tasks/t-cache-0'));
  assert.equal(cached.result.status, 200);
  assert.ok(!cached.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'a repeated recent request hits the cache');
});

test('#296: task detail cache does not retain entries over its row size limit', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-cache-big','101','development.issue','completed','cache size limit','done','2026-12-13T08:00:00Z','2026-12-13T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-cache-big','t-cache-big','execution',1,1,'2026-12-13T08:00:05Z','2026-12-13T08:05:00Z','succeeded','{}','{}','dev','pi')");
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
    SELECT 'log-cache-big-' || i, 't-cache-big', '101', 'run-cache-big',
      jsonb_build_object('type', 'command', 'command', 'echo ' || i, 'exit_code', 0)::text, '2026-12-13T08:01:00Z'
    FROM generate_series(1, 5001) AS i`;
  const first = await pgStatements(h.store, () => admin('/api/tasks/t-cache-big'));
  assert.equal(first.result.status, 200);
  const block = first.result.value.role_runs.find(item => item.run_id === 'run-cache-big');
  assert.equal(block.steps_summary.steps, 5001);
  const second = await pgStatements(h.store, () => admin('/api/tasks/t-cache-big'));
  assert.equal(second.result.status, 200);
  const fullLogScan = second.seen.some(statement => /FROM task_logs[\s\S]*task_history_json\(content\)->>'type' IN/i.test(statement)
    && !/seq>\$/.test(statement));
  assert.ok(fullLogScan, 'an oversized cache entry is not retained and is rebuilt on the next poll');
});

test('#296: pre-classifier blob headers with rawOutput failures keep has_error and expanded error status aligned', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-legacy-raw','101','development.issue','completed','#296 legacy rawOutput failure','done','2026-12-11T08:00:00Z','2026-12-11T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-legacy-raw','t-legacy-raw','execution',1,1,'2026-12-11T08:00:05Z','2026-12-11T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const ref = await traceEvent(h.store, 't-legacy-raw', 'role_run_event', {
    type: 'tool_call',
    data: { harness_event: 'tool', name: 'bash', call_id: 'legacy-raw-1', rawOutput: { error: 'legacy-boom', detail: 'D'.repeat(2500) } },
  }, 'run-legacy-raw', 'harness', [], new Date('2026-12-11T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  assert.ok(String(stored.data).startsWith('{"$historyBody":'), 'the large event uses a blob header');
  const header = JSON.parse(stored.data);
  delete header.fields.event_is_error;
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;

  const detail = await admin('/api/tasks/t-legacy-raw');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-legacy-raw');
  assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 1, has_error: true }, 'pre-classifier header still recovers rawOutput failure');
  const loaded = await runSteps(admin, 't-legacy-raw', 'run-legacy-raw');
  assert.deepEqual(loaded.steps_summary, block.steps_summary, 'loaded summary agrees with the detail summary');
  assert.equal(loaded.history_steps.length, 1);
  assert.equal(loaded.history_steps[0].status, 'error');
});

test('#296: 1200-char shared-prefix distinct messages stay two model steps in detail and loaded summaries', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-shared-prefix','101','development.issue','completed','#296 shared prefix messages','done','2026-12-12T08:00:00Z','2026-12-12T08:10:00Z')");
  for (const id of ['run-shared-inline', 'run-shared-blob']) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-shared-prefix','execution',1,1,'2026-12-12T08:00:05Z','2026-12-12T08:05:00Z','succeeded','{}','{}','dev','pi')", id);
  }
  const prefix = 'P'.repeat(1200);
  const inlineA = `${prefix}A`;
  const inlineB = `${prefix}A-EXTRA`;
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-shared-prefix','role_run_event',${JSON.stringify({ type: 'message', data: { text: inlineA } })},'2026-12-12T08:01:00Z','run-shared-inline','harness')`;
  const taskRow = copyGet(h.store, "SELECT * FROM tasks WHERE id='t-shared-prefix'");
  await withRunTraceScope('t-shared-prefix', 'run-shared-inline', 'dev', () => insertTaskLog(
    h.store, taskRow, JSON.stringify({ type: 'model', content: inlineB }), '2026-12-12T08:01:05Z', 'log-shared-inline',
  ));
  const blobA = `${'Q'.repeat(3000)}A`;
  const blobB = `${'Q'.repeat(3000)}A-EXTRA`;
  const blobRef = await traceEvent(h.store, 't-shared-prefix', 'role_run_event', { type: 'message', data: { text: blobA } }, 'run-shared-blob', 'harness', [], new Date('2026-12-12T08:02:00Z'));
  const blobId = Number(blobRef.slice('task_history:'.length));
  const [blobStored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${blobId}`;
  const blobHeader = JSON.parse(blobStored.data);
  assert.ok(String(blobHeader.fields.event_text_hash ?? '').length > 0, 'blob history header stores a bounded full-text identity');
  await withRunTraceScope('t-shared-prefix', 'run-shared-blob', 'dev', () => insertTaskLog(
    h.store, taskRow, JSON.stringify({ type: 'model', content: blobB }), '2026-12-12T08:02:05Z', 'log-shared-blob',
  ));
  const [blobLog] = await h.store.pg.sql`SELECT content, content_ref FROM task_logs WHERE id='log-shared-blob'`;
  assert.ok(blobLog.content_ref, 'the large shared-prefix log is stored behind content_ref');
  assert.ok(String(JSON.parse(blobLog.content).model_text_hash ?? '').length > 0, 'large model log header keeps a bounded full-text identity');

  const detail = await admin('/api/tasks/t-shared-prefix');
  assert.equal(detail.status, 200);
  for (const runId of ['run-shared-inline', 'run-shared-blob']) {
    const block = detail.value.role_runs.find(item => item.run_id === runId);
    assert.deepEqual(block.steps_summary, { steps: 2, tools: 0, commands: 0, has_error: false }, `${runId} keeps both shared-prefix messages`);
    const loaded = await runSteps(admin, 't-shared-prefix', runId);
    assert.deepEqual(loaded.steps_summary, block.steps_summary, `${runId} loaded summary agrees`);
  }
});
test('#296: detail cache log snapshot race never duplicates rows across polls', async t => {
  const { admin, h } = await fixture(t);
  for (const id of ['t-race-cold', 't-race-inc']) {
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','completed','race snapshot','done','2026-12-14T08:00:00Z','2026-12-14T08:10:00Z')", id);
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,'execution',1,1,'2026-12-14T08:00:05Z','2026-12-14T08:05:00Z','succeeded','{}','{}','dev','pi')", `run-${id}`, id);
  }
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
    VALUES('log-race-inc-1','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo first', exit_code: 0 })},'2026-12-14T08:01:00Z')`;
  const originalSql = h.store.pg.sql;
  let armed = null;
  const proxy = new Proxy(originalSql, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, target, args);
      if (armed && Array.isArray(args[0]) && args[0].join('').includes('AS history_max')) {
        const run = armed;
        armed = null;
        return (async () => { const value = await result; await run(originalSql); return value; })();
      }
      return result;
    },
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  Object.defineProperty(h.store.pg, 'sql', { configurable: true, get: () => proxy });
  try {
    let coldInjected = false;
    armed = async sql => {
      await sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
        VALUES('log-race-cold','t-race-cold','101','run-t-race-cold',${JSON.stringify({ type: 'command', command: 'echo cold', exit_code: 0 })},'2026-12-14T08:01:00Z')`;
      coldInjected = true;
    };
    const coldFirst = await admin('/api/tasks/t-race-cold');
    assert.equal(coldFirst.status, 200);
    assert.equal(coldInjected, true, 'the row was inserted after the cold version snapshot');
    assert.deepEqual(coldFirst.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false },
      'the cold response includes the raced row once and advances its cursor');
    for (let i = 0; i < 3; i++) {
      const response = await admin('/api/tasks/t-race-cold');
      assert.equal(response.status, 200);
      assert.deepEqual(response.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false },
        `cold race row stays counted once on poll ${i + 1}`);
    }

    const incFirst = await admin('/api/tasks/t-race-inc');
    assert.equal(incFirst.status, 200);
    assert.deepEqual(incFirst.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false });
    await originalSql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
      VALUES('log-race-inc-2','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo second', exit_code: 0 })},'2026-12-14T08:01:10Z')`;
    let incInjected = false;
    armed = async sql => {
      await sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
        VALUES('log-race-inc-3','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo third', exit_code: 0 })},'2026-12-14T08:01:20Z')`;
      incInjected = true;
    };
    const incSecond = await admin('/api/tasks/t-race-inc');
    assert.equal(incSecond.status, 200);
    assert.equal(incInjected, true, 'the third row was inserted after the incremental version snapshot');
    assert.deepEqual(incSecond.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false },
      'incremental load includes the raced row once and advances its cursor');
    const incThird = await admin('/api/tasks/t-race-inc');
    assert.equal(incThird.status, 200);
    assert.deepEqual(incThird.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false },
      'the raced row is not appended again on the next poll');
    const incFourth = await admin('/api/tasks/t-race-inc');
    assert.equal(incFourth.status, 200);
    assert.deepEqual(incFourth.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false });
  } finally {
    delete h.store.pg.sql;
  }
});

test('#296: read-only run steps omit model text identity while summaries stay consistent', async t => {
  const { admin, h } = await fixture(t);
  const taskId = 't-acl-hash', runId = 'run-acl-hash';
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','completed','read-only identity','done','2026-12-15T08:00:00Z','2026-12-15T08:10:00Z')", taskId);
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,'execution',1,1,'2026-12-15T08:00:05Z','2026-12-15T08:05:00Z','succeeded','{}','{}','dev','pi')", runId, taskId);
  const secretText = `SECRET-MODEL-MESSAGE-${'S'.repeat(40)}`;
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES(${taskId},'role_run_event',${JSON.stringify({ type: 'message', data: { text: secretText } })},'2026-12-15T08:01:00Z',${runId},'harness')`;
  const taskRow = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  await withRunTraceScope(taskId, runId, 'dev', () => insertTaskLog(
    h.store, taskRow, JSON.stringify({ type: 'model', content: secretText }), '2026-12-15T08:01:05Z', 'log-acl-model',
  ));
  const pw = testPassword();
  const created = await admin('/api/users', 'POST', { username: 'ro-acl-hash', password: pw, repository_ids: ['101'] });
  const principal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', created.value.user.id);
  await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), principal.id);
  const viewer = h.client();
  const login = await viewer('/api/auth/login', 'POST', { username: 'ro-acl-hash', password: pw });
  assert.equal(login.status, 200);
  const expected = { steps: 1, tools: 0, commands: 0, has_error: false };
  const viewerDetail = await viewer(`/api/tasks/${taskId}`);
  assert.equal(viewerDetail.status, 200);
  assert.deepEqual(viewerDetail.value.role_runs[0].steps_summary, expected);
  const viewerSteps = await viewer(`/api/tasks/${taskId}/runs/${runId}/steps`);
  assert.equal(viewerSteps.status, 200);
  assert.deepEqual(viewerSteps.value.steps_summary, expected);
  const step = viewerSteps.value.history_steps.find(item => item.kind === 'model');
  assert.ok(step);
  assert.equal(step.body_omitted, true);
  assert.equal(step.output, null);
  assert.equal(step.output_preview, undefined);
  assert.equal(step.output_text_hash, undefined);
  assert.equal('output_text_hash' in step, false);
  assert.equal(step.output_source, null);
  assert.equal(step.source_ref, null);
  const serialized = JSON.stringify(viewerSteps.value);
  assert.equal(serialized.includes('output_text_hash'), false, 'read-only response exposes no text identity');
  assert.equal(serialized.includes(secretText), false, 'read-only response exposes no private text');
  const adminSteps = await runSteps(admin, taskId, runId);
  assert.deepEqual(adminSteps.steps_summary, expected);
  const adminStep = adminSteps.history_steps.find(item => item.kind === 'model');
  assert.equal(adminStep.output, secretText);
  assert.equal(typeof adminStep.output_text_hash, 'string', 'authorized responses keep the text identity for summary matching');
});

test('#296: oversized pre-classifier blob headers recover rawOutput failures in detail and expanded steps', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-oversize-legacy-raw','101','development.issue','completed','#296 oversize legacy failure','done','2026-12-16T08:00:00Z','2026-12-16T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-oversize-legacy-raw','t-oversize-legacy-raw','execution',1,1,'2026-12-16T08:00:05Z','2026-12-16T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const ref = await traceEvent(h.store, 't-oversize-legacy-raw', 'role_run_event', {
    type: 'tool_call',
    data: { harness_event: 'tool', name: 'bash', call_id: 'legacy-oversize-raw-1', rawOutput: { error: 'boom-oversize', detail: 'D'.repeat(70000) } },
  }, 'run-oversize-legacy-raw', 'harness', [], new Date('2026-12-16T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  assert.ok(String(stored.data).startsWith('{"$historyBody":'), 'the oversized event uses a blob header');
  const header = JSON.parse(stored.data);
  delete header.fields.event_is_error;
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;

  const expected = { steps: 1, tools: 0, commands: 1, has_error: true };
  const detail = await admin('/api/tasks/t-oversize-legacy-raw');
  assert.equal(detail.status, 200);
  const block = detail.value.role_runs.find(item => item.run_id === 'run-oversize-legacy-raw');
  assert.deepEqual(block.steps_summary, expected);
  const loaded = await runSteps(admin, 't-oversize-legacy-raw', 'run-oversize-legacy-raw');
  assert.deepEqual(loaded.steps_summary, expected, 'detail and loaded summaries agree on oversized legacy rawOutput failure');
  assert.equal(loaded.history_steps.length, 1);
  const step = loaded.history_steps[0];
  assert.equal(step.kind, 'tool');
  assert.equal(step.status, 'error');
  assert.equal(step.oversize, true);
  assert.equal(step.output, null);
  assert.equal(step.source_ref, ref);
  const full = await admin(`/api/tasks/t-oversize-legacy-raw/source?ref=${encodeURIComponent(ref)}`);
  assert.equal(full.status, 200);
  assert.equal(full.value.source.data.data.rawOutput.error, 'boom-oversize');
});
test('#296: backend matched_log_ids keep read-only hidden model steps and public logs consistent', async t => {
  const { admin, h } = await fixture(t);
  const taskId = 't-acl-matched';
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','running','read-only matched ids','work','2026-12-17T08:00:00Z','2026-12-17T08:10:00Z')", taskId);
  for (const [id, role, status, started, ended] of [
    ['run-hidden-distinct', 'dev', 'succeeded', '2026-12-17T08:00:05Z', '2026-12-17T08:00:30Z'],
    ['run-hidden-same', 'dev', 'succeeded', '2026-12-17T08:01:05Z', '2026-12-17T08:01:30Z'],
    ['run-hidden-live', 'dev', 'running', '2026-12-17T08:02:05Z', null],
  ]) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,'execution',1,1,?,?,?,'{}','{}',?,'pi')", id, taskId, started, ended, status, role);
  }
  const hiddenDistinct = `HIDDEN-SECRET-DISTINCT-${'X'.repeat(20)}`;
  const hiddenSame = `HIDDEN-SECRET-SAME-${'Y'.repeat(20)}`;
  const hiddenLive = `HIDDEN-SECRET-LIVE-${'Z'.repeat(20)}`;
  const events = [
    ['run-hidden-distinct', hiddenDistinct, '2026-12-17T08:00:10Z'],
    ['run-hidden-same', hiddenSame, '2026-12-17T08:01:10Z'],
    ['run-hidden-live', hiddenLive, '2026-12-17T08:02:10Z'],
  ];
  for (const [runId, text, at] of events) {
    await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
      VALUES(${taskId},'role_run_event',${JSON.stringify({ type: 'message', data: { text } })},${at},${runId},'harness')`;
  }
  const taskRow = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const logs = [
    ['log-hidden-distinct', 'run-hidden-distinct', 'PUBLIC-DISTINCT-MODEL-LOG', '2026-12-17T08:00:20Z'],
    ['log-hidden-same', 'run-hidden-same', hiddenSame, '2026-12-17T08:01:20Z'],
    ['log-hidden-live', 'run-hidden-live', 'PUBLIC-LIVE-DISTINCT-LOG', '2026-12-17T08:02:20Z'],
  ];
  for (const [id, runId, content, at] of logs) {
    await withRunTraceScope(taskId, runId, 'dev', () => insertTaskLog(h.store, taskRow, JSON.stringify({ type: 'model', content }), at, id));
  }
  const pw = testPassword();
  const created = await admin('/api/users', 'POST', { username: 'ro-acl-matched', password: pw, repository_ids: ['101'] });
  const principal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', created.value.user.id);
  await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), principal.id);
  const viewer = h.client();
  assert.equal((await viewer('/api/auth/login', 'POST', { username: 'ro-acl-matched', password: pw })).status, 200);

  const detail = await viewer(`/api/tasks/${taskId}`);
  assert.equal(detail.status, 200);
  const blocks = new Map(detail.value.role_runs.map(block => [block.run_id, block]));
  const distinctSummary = { steps: 2, tools: 0, commands: 0, has_error: false };
  const sameSummary = { steps: 1, tools: 0, commands: 0, has_error: false };
  assert.deepEqual(blocks.get('run-hidden-distinct').steps_summary, distinctSummary);
  assert.deepEqual(blocks.get('run-hidden-distinct').matched_log_ids, []);
  assert.deepEqual(blocks.get('run-hidden-same').steps_summary, sameSummary);
  assert.deepEqual(blocks.get('run-hidden-same').matched_log_ids, ['log-hidden-same']);
  assert.equal(blocks.get('run-hidden-live').steps_loaded, true);
  assert.deepEqual(blocks.get('run-hidden-live').steps_summary, distinctSummary);
  assert.deepEqual(blocks.get('run-hidden-live').matched_log_ids, []);

  for (const [runId, summary, matched, privateText] of [
    ['run-hidden-distinct', distinctSummary, [], hiddenDistinct],
    ['run-hidden-same', sameSummary, ['log-hidden-same'], hiddenSame],
  ]) {
    const steps = await viewer(`/api/tasks/${taskId}/runs/${runId}/steps`);
    assert.equal(steps.status, 200);
    assert.deepEqual(steps.value.steps_summary, summary, `${runId} summary counts history and distinct logs`);
    assert.deepEqual(steps.value.matched_log_ids, matched, `${runId} reports matched log ids from the same merge`);
    const step = steps.value.history_steps.find(item => item.kind === 'model');
    assert.ok(step);
    assert.equal(step.body_omitted, true);
    assert.equal(step.output, null);
    assert.equal(step.output_source, null);
    assert.ok(step.input_source == null, 'hidden message step carries no input source');
    assert.equal(step.source_ref, null);
    assert.equal(step.output_preview, undefined);
    assert.equal('output_text_hash' in step, false);
    const serialized = JSON.stringify(steps.value);
    assert.equal(serialized.includes('output_text_hash'), false);
    assert.equal(serialized.includes(privateText), false);
  }
  const liveDetail = JSON.stringify(detail.value.role_runs.find(b => b.run_id === 'run-hidden-live'));
  assert.equal(liveDetail.includes('output_text_hash'), false);
  assert.equal(liveDetail.includes(hiddenLive), false);
});
