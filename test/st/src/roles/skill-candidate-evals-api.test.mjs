import { oldSql } from '../../../../dist/db/old-sql.js';
// HTTP-surface and engine tests for the paired skill-variant evaluation
// (src/roles/skill-candidate-evals.ts), driven in-process through skillCandidateEvalsApi exactly
// as src/server.ts dispatches it, against a real loopback model upstream.
//
// Pinned here, per the experimental-feature contract: with either switch off every pairing
// endpoint fails closed (409) and nothing anywhere changes — no pairing rows, no moved candidate,
// no upstream call; the pairing runs arm-by-arm in one synchronous start call, recording per-arm
// results that are never merged; the stored proposal is re-validated with the same pure scope gate
// and must reproduce its content hash; the baseline skill's latest_version is frozen while the
// candidate is evaluating; and the task bank's own run history plus the production model_requests
// ledger never see a single row from any of this.
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdFirstCompletion } from '../../../fixtures/eval-run-fixture.mjs';
import {
  createDraftCandidate,
  httpError,
  near,
  pairingFixture,
  routeByArm,
  seedBank,
  SLUG,
  skillMd,
} from '../../../fixtures/skill-candidate-eval-fixture.mjs';
import { settingsApi } from '../../../../dist/app/settings.js';
import { createSkillCandidate } from '../../../../dist/roles/skill-candidates.js';
import { deleteProjectSkill, getSkill, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';

function proposalFilesFor(description) {
  return [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, description) },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
  ];
}

const candidatesPath = skillId => `/api/repositories/101/skills/${encodeURIComponent(skillId)}/candidates`;
const pairingPath = (skillId, candidateId) => `${candidatesPath(skillId)}/${candidateId}`;

function pairingRoutes(skillId, candidateId) {
  const base = pairingPath(skillId, candidateId);
  return [
    ['POST', `${base}/evaluate`, { set_id: 'set-1' }],
    ['GET', `${base}/evaluations`, {}],
    ['GET', `${base}/evaluations/eval-1`, {}],
    ['GET', `${base}/evaluations/eval-1/report`, {}],
    ['POST', `${base}/evaluations/eval-1/cancel`, {}],
    ['GET', `${base}/evaluations/eval-1/results/result-1`, {}],
  ];
}

test('default deployment: every pairing endpoint fails closed and nothing anywhere changes', async t => {
  const fx = await pairingFixture(t, { switches: 'none' });
  // With both switches off the candidates API is closed too, so the candidate row is seeded
  // directly — the pairing gate must still fire first, before any candidate lookup.
  const candidate = await createSkillCandidate(fx.store, '101', fx.skillId, { files: proposalFilesFor('Proposed v2.') }, 'admin');
  const latestBefore = (await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version;

  for (const [method, path, input] of pairingRoutes(fx.skillId, candidate.id)) {
    const error = await httpError(fx, method, path, input);
    assert.equal(error.status, 409, `${method} ${path} must fail closed with 409 while the switch is off, got ${error.status}`);
    assert.equal(error.code, 'skill_candidate_pairing_disabled', `${method} ${path} must report skill_candidate_pairing_disabled, got ${error.code}`);
  }
  // Zero behavior change: no pairing rows, no state move, no audit row, no upstream call, and the
  // task bank's own surfaces are untouched.
  for (const table of ['skill_candidate_evals', 'skill_candidate_eval_results', 'skill_candidate_eval_usage', 'eval_runs', 'model_requests']) {
    assert.equal((await oldSql(fx.store.pg).get(`SELECT count(*) n FROM ${table}`)).n, 0, `${table} must stay empty`);
  }
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, latestBefore);
  assert.equal((await oldSql(fx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'draft');
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM audit WHERE action LIKE 'skill_candidate_eval%'")).n, 0);
  assert.equal(fx.upstream.requests.length, 0);

  // The switch can only be flipped by the audited super-admin settings PATCH, and the global
  // settings view keeps its exact pre-flag shape: the flag rides /api/auth/me only.
  await assert.rejects(
    settingsApi(fx.store, fx.projectAdmin, 'PATCH', '/api/settings', { eval_skill_variants_pairing: true }),
    /super_admin_required/,
  );
  await settingsApi(fx.store, fx.superUser, 'PATCH', '/api/settings', { eval_skill_variants_pairing: true });
  assert.equal((await oldSql(fx.store.pg).get("SELECT value FROM settings WHERE key='eval.skill_variants_pairing'"))?.value, 1);
  await fx.store.auditWritten();
  assert.deepEqual(
    (await oldSql(fx.store.pg).all("SELECT action, resource_id FROM audit WHERE action='settings.updated' AND resource_id='eval.skill_variants_pairing'"))
      .map(row => [row.action, row.resource_id]),
    [['settings.updated', 'eval.skill_variants_pairing']],
  );
  const view = await settingsApi(fx.store, fx.superUser, 'GET', '/api/settings');
  assert.equal('eval_skill_variants_pairing' in view.settings, false, 'the settings view must not grow a new field');
  assert.equal('eval_skill_candidates_ui' in view.settings, false);
});

test('switches are independent: pairing on but candidates off still fails closed, and vice versa', async t => {
  const pairingOnly = await pairingFixture(t, { switches: 'pairing-only' });
  const candidate = await createSkillCandidate(pairingOnly.store, '101', pairingOnly.skillId, { files: proposalFilesFor('Proposed v2.') }, 'admin');
  for (const [method, path, input] of pairingRoutes(pairingOnly.skillId, candidate.id)) {
    const error = await httpError(pairingOnly, method, path, input);
    assert.equal(error.code, 'skill_candidates_disabled', `${method} ${path} must report skill_candidates_disabled, got ${error.code}`);
  }

  const candidatesOnly = await pairingFixture(t, { switches: 'candidates-only' });
  const other = await createDraftCandidate(candidatesOnly);
  const error = await httpError(candidatesOnly, 'POST', `${pairingPath(candidatesOnly.skillId, other.id)}/evaluate`, { set_id: 'set-1' });
  assert.equal(error.code, 'skill_candidate_pairing_disabled');
});

test('non-super-admins are rejected before the feature even admits to existing: 403, never 409', async t => {
  const fx = await pairingFixture(t);
  const candidate = await createDraftCandidate(fx);
  for (const [method, path, input] of pairingRoutes(fx.skillId, candidate.id)) {
    const error = await httpError(fx, method, path, input, fx.projectAdmin);
    assert.equal(error.status, 403, `${method} ${path} must reject a project admin with 403, got ${error.status}`);
    assert.equal(error.code, 'super_admin_required');
  }
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_evals')).n, 0);
});

test('a pairing executes both arms per task, records them separately and writes the outcome back', async t => {
  const fx = await pairingFixture(t);
  const candidate = await createDraftCandidate(fx);
  const { set } = await seedBank(fx);
  routeByArm(fx);

  const finished = await fx.callApi('POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.candidate_id, candidate.id);
  assert.equal(finished.model_id, 'model-1');
  assert.equal(finished.model_name, 'fixture-model');
  assert.equal(finished.baseline_version, 1);
  assert.equal(finished.tasks_total, 3);
  assert.equal(finished.tasks_skipped, 1, 'the task without a checks contract is skipped for both arms, never read as a zero');
  // Baseline: task 1 scores 0.25 (ACK only), task 2 scores 1. The candidate passes everything.
  assert.equal(finished.baseline_scored, 2);
  assert.equal(finished.baseline_failed, 0);
  assert.equal(finished.baseline_passed, 1);
  assert.ok(near(finished.baseline_score_sum, 1.25), `baseline score_sum must be 1.25, got ${finished.baseline_score_sum}`);
  assert.ok(near(finished.baseline_valid, 0.625), `baseline valid must be 0.625, got ${finished.baseline_valid}`);
  assert.equal(finished.baseline_complete, 1);
  assert.equal(finished.candidate_scored, 2);
  assert.equal(finished.candidate_failed, 0);
  assert.equal(finished.candidate_passed, 2);
  assert.ok(near(finished.candidate_score_sum, 2.0), `candidate score_sum must be 2.0, got ${finished.candidate_score_sum}`);
  assert.ok(near(finished.candidate_valid, 1.0));
  assert.ok(near(finished.coverage, 2 / 3), `coverage counts contracted tasks over the roster, got ${finished.coverage}`);
  assert.ok(finished.started_at && finished.finished_at);

  // Exactly one upstream call per arm per contracted task, and the arms are blind: the baseline
  // prompt replays the seeded version, the candidate prompt the proposal, nothing else differs.
  assert.equal(fx.upstream.requests.length, 4);
  const prompts = fx.upstream.requests.map(request => request.body.messages[0].content);
  const baselinePrompts = prompts.filter(prompt => prompt.includes('Seeded v1.'));
  const candidatePrompts = prompts.filter(prompt => prompt.includes('Proposed v2.'));
  assert.equal(baselinePrompts.length, 2);
  assert.equal(candidatePrompts.length, 2);
  for (const prompt of baselinePrompts) {
    assert.ok(!prompt.includes('Proposed v2.'), 'the baseline arm must never see the variant content');
    assert.ok(prompt.includes('<skill name="deploy-ops">'), 'the skill block names the skill');
    assert.ok(!prompt.includes('<skill-files>'), 'the baseline has no extra files to manifest');
  }
  for (const prompt of candidatePrompts) {
    assert.ok(!prompt.includes('Seeded v1.'), 'the candidate arm must never see the baseline content');
    assert.ok(prompt.includes('<skill-files>'), 'the candidate block manifests its extra files');
    assert.ok(prompt.includes('- references/runbook.md (10 bytes)'), `the manifest lists the reference file with its size`);
  }
  for (const prompt of prompts) {
    assert.ok(prompt.includes('Route the incident to the on-call owner') || prompt.includes('Reproduce and fix the flaky release check'),
      'every arm prompt carries its bank prompt verbatim');
    assert.ok(!prompt.includes('expected'), 'run prompts never carry the benchmark-private field name');
  }

  // Isolation: the pairing owns its artifacts; the bank's history and the production ledger are
  // never written.
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_runs')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_run_results')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_run_usage')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM model_requests')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_evals')).n, 1);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_eval_results')).n, 6, 'three tasks x two arms');
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_eval_usage')).n, 4, 'one metered call per arm per contracted task');

  // The candidate entity carries the whole story: status, transitions and the outcome summary.
  const detail = await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}`);
  assert.equal(detail.status, 'evaluating');
  const events = (await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}/events`)).events;
  assert.deepEqual(events.map(event => event.event), ['created', 'eval_started', 'eval_finished']);
  const started = events.find(event => event.event === 'eval_started');
  assert.equal(started.from_status, 'draft');
  assert.equal(started.to_status, 'evaluating');
  const outcome = JSON.parse(JSON.stringify(events.find(event => event.event === 'eval_finished').detail));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.baseline_version, 1);
  assert.equal(outcome.baseline.passed, 1);
  assert.equal(outcome.candidate.passed, 2);
  await fx.store.auditWritten();
  assert.deepEqual(
    (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate.created', 'skill_candidate.evaluation_started', 'skill_candidate_eval.started'],
  );

  // The list and detail views serve the same summary.
  const list = await fx.callApi('GET', `${pairingPath(fx.skillId, candidate.id)}/evaluations`);
  assert.equal(list.total, 1);
  assert.equal(list.evals[0].id, finished.id);
  assert.equal((await fx.callApi('GET', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${finished.id}`)).id, finished.id);

  // The report pairs the arms per task: two separately recorded results, never merged.
  const report = await fx.callApi('GET', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${finished.id}/report`);
  assert.equal(report.eval.id, finished.id);
  assert.equal(report.results.length, 3);
  const scoredPairs = report.results.filter(pair => pair.baseline?.status === 'scored' && pair.candidate?.status === 'scored');
  assert.equal(scoredPairs.length, 2);
  const improvedPair = scoredPairs.find(pair => !near(pair.baseline.score, pair.candidate.score));
  assert.ok(improvedPair, 'task 1 must show a real score gap between the arms');
  assert.ok(near(improvedPair.baseline.score, 0.25), `baseline arm of the improved task must score 0.25, got ${improvedPair.baseline.score}`);
  assert.ok(near(improvedPair.candidate.score, 1.0), `candidate arm of the improved task must score 1.0, got ${improvedPair.candidate.score}`);
  assert.equal(improvedPair.baseline.passed, false);
  assert.equal(improvedPair.candidate.passed, true);
  assert.ok(improvedPair.baseline.layers.every(layer => layer.pass === (layer.id === 'ack')), 'baseline layers report the honest picture');
  for (const pair of report.results) {
    for (const arm of ['baseline', 'candidate']) {
      assert.equal(pair[arm] === null || !('observed' in pair[arm]), true, 'report summaries never carry the raw observed payload');
    }
  }
  const skippedPair = report.results.find(pair => pair.baseline?.status === 'skipped');
  assert.ok(skippedPair && skippedPair.candidate?.status === 'skipped', 'the contract-less task is skipped on both arms');

  // Usage is per arm, metered with the same cost formula as the run engine.
  assert.equal(report.usage.baseline.calls, 2);
  assert.equal(report.usage.candidate.calls, 2);
  assert.equal(report.usage.baseline.received, 2);
  assert.equal(report.usage_rows.length, 4);
  const baselineRow = report.usage_rows.find(row => row.arm === 'baseline');
  const candidateRow = report.usage_rows.find(row => row.arm === 'candidate');
  assert.ok(near(baselineRow.cost, 525 / 1e6), `baseline call cost must be 0.000525, got ${baselineRow.cost}`);
  assert.ok(near(candidateRow.cost, 645 / 1e6), `candidate call cost must be 0.000645, got ${candidateRow.cost}`);
  assert.equal(baselineRow.input_tokens, 100);
  assert.equal(candidateRow.input_tokens, 120);

  // The single observed read: one arm's raw payload, scoped to its own pairing.
  const resultId = improvedPair.candidate.id;
  const resultDetail = await fx.callApi('GET', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${finished.id}/results/${resultId}`);
  assert.equal(resultDetail.arm, 'candidate');
  assert.deepEqual(resultDetail.observed.output, 'ACK IMPROVED runbook');
  const crossRead = await httpError(fx, 'GET', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${finished.id}/results/missing-result`);
  assert.equal(crossRead.code, 'eval_pairing_result_not_found');

  // Evaluating is a one-way door in this stage: no second pairing, no withdrawal, and the
  // baseline is frozen against every write path the library has.
  const again = await httpError(fx, 'POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  assert.equal(again.code, 'skill_candidate_not_draft');
  await assert.rejects(
    fx.callCandidateApi('POST', `${pairingPath(fx.skillId, candidate.id)}/withdraw`, { reason: 'superseded' }),
    error => error.code === 'skill_candidate_not_draft',
  );
  await assert.rejects(
    () => updateConsoleSkill(fx.store, '101', fx.skillId, { expected_version: 1, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Bumped v2.') }] }, 'admin'),
    error => error.code === 'skill_baseline_frozen',
  );
  await assert.rejects(
    () => deleteProjectSkill(fx.store, '101', fx.skillId, 1, 'admin'),
    error => error.code === 'skill_baseline_frozen',
  );
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, 1, 'latest_version did not move');
  // promoted stays a reserved bit: nothing wrote it.
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM skill_candidates WHERE status='promoted'")).n, 0);
});

test('the stored proposal is re-validated at eval start: out-of-scope tampering and content drift fail closed', async t => {
  const fx = await pairingFixture(t);
  const { set } = await seedBank(fx);
  const candidate = await createDraftCandidate(fx);

  // 1. A stored proposal whose files left the skill's own directory is refused by the same scope
  //    gate that governed creation — the stored rows are never trusted as declarations.
  await oldSql(fx.store.pg).run('UPDATE skill_candidates SET files=? WHERE id=?', JSON.stringify([
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.'), sha256: 'a'.repeat(64), bytes: 64, encoding: 'utf8' },
    { path: 'src/server.ts', content: 'platform source', sha256: 'b'.repeat(64), bytes: 14, encoding: 'utf8' },
  ]), candidate.id);
  const scopeError = await httpError(fx, 'POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  assert.equal(scopeError.status, 400);
  assert.equal(scopeError.code, 'skill_candidate_invalid_scope');
  await fx.store.auditWritten();
  assert.deepEqual(
    (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate_eval%'")).map(row => row.action),
    ['skill_candidate_eval.scope_rejected'],
  );

  // 2. In-scope but mutated content no longer hashes to the stored identity: refused.
  await oldSql(fx.store.pg).run('UPDATE skill_candidates SET files=? WHERE id=?', JSON.stringify([
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2. TAMPERED'), sha256: 'c'.repeat(64), bytes: 73, encoding: 'utf8' },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n', sha256: 'd'.repeat(64), bytes: 10, encoding: 'utf8' },
  ]), candidate.id);
  const driftError = await httpError(fx, 'POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  assert.equal(driftError.status, 409);
  assert.equal(driftError.code, 'skill_candidate_content_drift');
  await fx.store.auditWritten();
  assert.deepEqual(
    (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate_eval%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate_eval.scope_rejected', 'skill_candidate_eval.content_drift'],
  );

  // Both refusals leave zero pairing rows and the candidate in draft.
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_evals')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'draft');
  assert.equal(fx.upstream.requests.length, 0);
});

test('a stale proposal, an empty bank, a foreign set and a broken model reference all refuse before anything moves', async t => {
  const fx = await pairingFixture(t);
  const candidate = await createDraftCandidate(fx);
  const { set } = await seedBank(fx);
  const evaluate = `${pairingPath(fx.skillId, candidate.id)}/evaluate`;

  // Empty bank: a pairing on a set without active tasks is refused at start.
  const emptySet = await fx.callEvalApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Empty bank' });
  const emptyError = await httpError(fx, 'POST', evaluate, { set_id: emptySet.id, model_id: 'model-1' });
  assert.equal(emptyError.code, 'eval_run_no_tasks');

  // The bank must belong to the candidate's repository.
  const foreignSet = await fx.callEvalApi('POST', '/api/eval/sets', { repository_id: '102', name: 'Beta bank' });
  const foreignError = await httpError(fx, 'POST', evaluate, { set_id: foreignSet.id, model_id: 'model-1' });
  assert.equal(foreignError.code, 'eval_set_repository_mismatch');

  // Strict model resolution: no silent fallback, invalid inputs surface as the bank's own codes.
  const missingModel = await httpError(fx, 'POST', evaluate, { set_id: set.id, model_id: 'missing-model' });
  assert.equal(missingModel.code, 'model_not_found');
  const badSplit = await httpError(fx, 'POST', evaluate, { set_id: set.id, split: 'staging' });
  assert.equal(badSplit.code, 'eval_invalid_split');
  const noSet = await httpError(fx, 'POST', evaluate, {});
  assert.equal(noSet.code, 'eval_invalid_set_id');
  const smuggled = await httpError(fx, 'POST', evaluate, { set_id: set.id, status: 'promoted' });
  assert.equal(smuggled.code, 'unknown_field');

  // A skill that moved after the draft was created would compare the variant against a version it
  // was not derived from: refused instead of silently re-anchored.
  await updateConsoleSkill(fx.store, '101', fx.skillId, { expected_version: 1, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v2.') }] }, 'admin');
  const staleError = await httpError(fx, 'POST', evaluate, { set_id: set.id, model_id: 'model-1' });
  assert.equal(staleError.code, 'skill_candidate_base_stale');
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_evals')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'draft');
});

test('cancelling a pairing keeps what happened, measures nothing and freezes the terminal state', async t => {
  const fx = await pairingFixture(t);
  const candidate = await createDraftCandidate(fx);
  const { set, tasks } = await seedBank(fx);
  const { started } = await holdFirstCompletion(fx, tasks.t1, 500);
  const pending = fx.callApi('POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  await started;
  const evalId = (await oldSql(fx.store.pg).get('SELECT id FROM skill_candidate_evals'))?.id;
  assert.ok(evalId, 'the pairing row must exist while the start call is executing');
  await fx.callApi('POST', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${evalId}/cancel`);
  const finished = await pending;
  assert.equal(finished.status, 'cancelled');
  assert.equal(finished.error, 'eval_run_cancelled');
  assert.equal(finished.coverage, null, 'a cancelled pairing measures nothing');
  assert.equal(finished.baseline_valid, null);
  assert.equal(finished.candidate_valid, null);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_candidate_eval_results')).n, 0, 'the aborted in-flight attempt leaves no result row');
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM skill_candidate_eval_usage WHERE state='cancelled'")).n, 1, 'the aborted attempt still meters its usage');
  const terminal = await httpError(fx, 'POST', `${pairingPath(fx.skillId, candidate.id)}/evaluations/${evalId}/cancel`);
  assert.equal(terminal.code, 'eval_pairing_not_cancellable');
  const events = (await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}/events`)).events;
  assert.equal(events.find(event => event.event === 'eval_finished').detail.status, 'cancelled');
  // The task bank's history stays untouched here too.
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_runs')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM model_requests')).n, 0);
});

test('route and method discipline: unsupported verbs, unknown sub-actions and cross-candidate reads fail loudly', async t => {
  const fx = await pairingFixture(t);
  const { set } = await seedBank(fx);
  routeByArm(fx);
  const first = await createDraftCandidate(fx, 'Proposed v2.');
  const finished = await fx.callApi('POST', `${pairingPath(fx.skillId, first.id)}/evaluate`, { set_id: set.id, model_id: 'model-1' });

  const put = await httpError(fx, 'PUT', `${pairingPath(fx.skillId, first.id)}/evaluate`, {});
  assert.equal(put.code, 'method_not_allowed');
  const postList = await httpError(fx, 'POST', `${pairingPath(fx.skillId, first.id)}/evaluations`, {});
  assert.equal(postList.code, 'method_not_allowed');
  const deleteDetail = await httpError(fx, 'DELETE', `${pairingPath(fx.skillId, first.id)}/evaluations/${finished.id}`, {});
  assert.equal(deleteDetail.code, 'method_not_allowed');
  const postReport = await httpError(fx, 'POST', `${pairingPath(fx.skillId, first.id)}/evaluations/${finished.id}/report`, {});
  assert.equal(postReport.code, 'method_not_allowed');
  const getCancel = await httpError(fx, 'GET', `${pairingPath(fx.skillId, first.id)}/evaluations/${finished.id}/cancel`);
  assert.equal(getCancel.code, 'method_not_allowed');
  const postResult = await httpError(fx, 'POST', `${pairingPath(fx.skillId, first.id)}/evaluations/${finished.id}/results/whatever`, {});
  assert.equal(postResult.code, 'method_not_allowed');
  const unknownAction = await httpError(fx, 'GET', `${pairingPath(fx.skillId, first.id)}/evaluations/${finished.id}/promote`);
  assert.equal(unknownAction.status, 404);
  const deepJunk = await httpError(fx, 'POST', `${pairingPath(fx.skillId, first.id)}/evaluate/junk`, {});
  assert.equal(deepJunk.status, 404);
  const missingEval = await httpError(fx, 'GET', `${pairingPath(fx.skillId, first.id)}/evaluations/does-not-exist`);
  assert.equal(missingEval.code, 'eval_pairing_not_found');
  const badPagination = await httpError(fx, 'GET', `${pairingPath(fx.skillId, first.id)}/evaluations?offset=-1`);
  assert.equal(badPagination.code, 'invalid_pagination');

  // Cross-candidate reads answer 404: a pairing of one candidate does not exist for another.
  const second = await createDraftCandidate(fx, 'Proposed v3.');
  const cross = await httpError(fx, 'GET', `${pairingPath(fx.skillId, second.id)}/evaluations/${finished.id}`);
  assert.equal(cross.code, 'eval_pairing_not_found');
  const crossReport = await httpError(fx, 'GET', `${pairingPath(fx.skillId, second.id)}/evaluations/${finished.id}/report`);
  assert.equal(crossReport.code, 'eval_pairing_not_found');

  // Cross-repository reads answer 404 too: the candidate does not exist for repo 102.
  const crossRepo = await httpError(fx, 'GET', `/api/repositories/102/skills/${encodeURIComponent(fx.skillId)}/candidates/${first.id}/evaluations`);
  assert.equal(crossRepo.code, 'skill_candidate_not_found');
});
