import { seed } from '../../../fixtures/store.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
// HTTP-surface tests for the skill promotion gate and rollback
// (src/roles/skill-promotion.ts), driven in-process through skillPromotionApi exactly as
// src/server.ts dispatches it, over real paired evaluations executed against a loopback model
// upstream.
//
// Pinned here, per the experimental-feature contract: with the switch off every promotion,
// rejection and rollback endpoint fails closed (409) and nothing anywhere changes — no moved
// candidate, no bumped version, no audit row, no upstream call; the gate verdict is recomputed
// from the stored per-task pairing rows on the validation split (train-only evidence, ties,
// unmetered costs and lying summary columns all reject); a passing promotion materializes the
// stored proposal as the skill's next immutable version through the library's ordinary version
// write; and rollback rewinds the pointer while keeping every trace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDraftCandidate,
  httpError,
  near,
  pairingFixture,
  seedBank,
  SLUG,
  skillMd,
  superUser,
} from '../../../fixtures/skill-candidate-eval-fixture.mjs';
import { settingsApi } from '../../../../dist/app/settings.js';
import { skillPromotionApi } from '../../../../dist/roles/skill-promotion.js';
import { beginSkillCandidateEvaluation, createSkillCandidate } from '../../../../dist/roles/skill-candidates.js';
import { getSkill, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';

function proposalFilesFor(description) {
  return [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, description) },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
  ];
}

const candidatesPath = skillId => `/api/repositories/101/skills/${encodeURIComponent(skillId)}/candidates`;
const pairingPath = (skillId, candidateId) => `${candidatesPath(skillId)}/${candidateId}`;
const actionPath = (skillId, candidateId, action) => `${pairingPath(skillId, candidateId)}/${action}`;

function promotionRoutes(skillId, candidateId) {
  return [
    ['POST', actionPath(skillId, candidateId, 'promote'), { eval_id: 'eval-1' }],
    ['POST', actionPath(skillId, candidateId, 'reject'), { reason: 'not good enough' }],
    ['POST', actionPath(skillId, candidateId, 'rollback'), {}],
  ];
}

/**
 * The promotion fixture: a paired-evaluation scenario plus (by default) the promotion switch and an
 * API caller wired the same way src/server.ts dispatches the promotion surface.
 */
async function promotionFixture(t, { switches = 'both', promotion = true } = {}) {
  const fx = await pairingFixture(t, { switches });
  if (promotion) {
    await fx.store.settings.set('eval.skill_promotion', true, 'admin');
  }
  fx.callPromotionApi = async (method, path, input = {}, actor = superUser) =>
    skillPromotionApi(fx.store, actor, method, new URL('http://control-plane.test' + path), input);
  return fx;
}

async function promotionError(fx, method, path, input = {}, actor) {
  try {
    await fx.callPromotionApi(method, path, input, actor);
  } catch (error) {
    return error;
  }
  throw new Error(`${method} ${path} was expected to be rejected but succeeded`);
}

/**
 * Seeds the standard pairing bank (one improving train task, one tying validation task, one
 * contract-less test task) plus a second validation task the baseline arm fails: the validation
 * split then carries a strictly greater candidate valid, with metered costs at a ratio of about
 * 1.32.
 */
async function seedPromotionBank(fx) {
  const { set } = await seedBank(fx);
  await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'validation', title: 'Run the promotion drill', prompt: 'Run the promotion drill to the letter',
    expected: { verdict: 'complete', checks: [{ id: 'ack', kind: 'contains', value: 'ACK', weight: 2 }] },
  });
  return set;
}

/** Routes the loopback upstream per arm and per task: the baseline only fails the promotion drill. */
function routePromotion(fx, texts = {}) {
  const baselineStandard = texts.baseline ?? 'ACK standard runbook';
  const candidateText = texts.candidate ?? 'ACK IMPROVED runbook';
  const baselineDrill = texts.baselineDrill ?? 'nothing useful here';
  const candidateUsage = texts.candidateUsage ?? { input: 120, output: 25, cached: 10 };
  fx.upstream.state.handler = (record, res) => {
    const prompt = record.body?.messages?.[0]?.content ?? '';
    if (prompt.includes('Run the promotion drill')) {
      if (prompt.includes('Seeded v1.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, baselineDrill, { input: 90, output: 15, cached: 0 }));
      return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, candidateText, candidateUsage));
    }
    if (prompt.includes('Seeded v1.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, baselineStandard, { input: 100, output: 20, cached: 10 }));
    if (prompt.includes('Proposed v2.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, candidateText, candidateUsage));
    fx.upstream.answer(res, 500, { error: { message: 'unrouted prompt' } });
  };
}

/** Creates a draft candidate and runs one full pairing against the loopback upstream. */
async function evaluatedCandidate(fx, { split = null, set } = {}) {
  const candidate = await createDraftCandidate(fx);
  const input = { set_id: set.id, model_id: 'model-1' };
  if (split) input.split = split;
  const pairing = await fx.callApi('POST', `${pairingPath(fx.skillId, candidate.id)}/evaluate`, input);
  return { candidate, pairing };
}

test('default deployment: every promotion endpoint fails closed and nothing anywhere changes', async t => {
  const fx = await promotionFixture(t, { switches: 'none', promotion: false });
  // With the promotion switch off the whole surface is closed, so the candidate row is seeded
  // directly — the switch gate must still fire first, before any candidate lookup.
  const candidate = await createSkillCandidate(fx.store, '101', fx.skillId, { files: proposalFilesFor('Proposed v2.') }, 'admin');
  const latestBefore = (await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version;

  for (const [method, path, input] of promotionRoutes(fx.skillId, candidate.id)) {
    const error = await promotionError(fx, method, path, input);
    assert.equal(error.status, 409, `${method} ${path} must fail closed with 409 while the switch is off, got ${error.status}`);
    assert.equal(error.code, 'skill_promotion_disabled', `${method} ${path} must report skill_promotion_disabled, got ${error.code}`);
  }
  // Even a bogus candidate id learns nothing beyond the closed switch.
  const bogus = await promotionError(fx, 'POST', actionPath(fx.skillId, 'no-such-candidate', 'promote'), { eval_id: 'eval-1' });
  assert.equal(bogus.code, 'skill_promotion_disabled');

  // Zero behavior change: no moved candidate, no bumped version, no audit row, no upstream call.
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, latestBefore);
  assert.equal((await oldSql(fx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'draft');
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM skill_candidates WHERE status='promoted'")).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', fx.skillId)).n, 1);
  await fx.store.auditWritten();
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM audit WHERE action LIKE 'skill_candidate.promoted' OR action LIKE 'skill_candidate.rejected' OR action LIKE 'skill_candidate.rolled_back' OR action LIKE 'skill_candidate_eval.%'")).n, 0);
  assert.equal(fx.upstream.requests.length, 0);

  // The switch can only be flipped by the audited super-admin settings PATCH, and the global
  // settings view keeps its exact pre-flag shape: the flag rides /api/auth/me only.
  await assert.rejects(
    settingsApi(fx.store, fx.projectAdmin, 'PATCH', '/api/settings', { eval_skill_promotion: true }),
    /super_admin_required/,
  );
  await settingsApi(fx.store, fx.superUser, 'PATCH', '/api/settings', { eval_skill_promotion: true });
  assert.equal(fx.store.settings.get('eval.skill_promotion'), true);
  await fx.store.auditWritten();
  assert.deepEqual(
    await (await oldSql(fx.store.pg).all("SELECT action, resource_id FROM audit WHERE action='settings.updated' AND resource_id='eval.skill_promotion'"))
      .map(row => [row.action, row.resource_id]),
    [['settings.updated', 'eval.skill_promotion']],
  );
  const view = await settingsApi(fx.store, fx.superUser, 'GET', '/api/settings');
  assert.equal('eval_skill_promotion' in view.settings, false, 'the settings view must not grow a new field');
});

test('the switches stay independent: promotion on but candidates off still fails closed, and vice versa', async t => {
  const fx = await promotionFixture(t, { switches: 'pairing-only' });
  const candidate = await createSkillCandidate(fx.store, '101', fx.skillId, { files: proposalFilesFor('Proposed v2.') }, 'admin');
  for (const [method, path, input] of promotionRoutes(fx.skillId, candidate.id)) {
    const error = await promotionError(fx, method, path, input);
    assert.equal(error.code, 'skill_candidates_disabled', `${method} ${path} must report skill_candidates_disabled, got ${error.code}`);
  }

  // The promotion switch is its own gate: with the other two switches on but promotion off, the
  // whole surface still fails closed with skill_promotion_disabled.
  const promotionOff = await promotionFixture(t, { switches: 'both', promotion: false });
  const seeded = await createSkillCandidate(promotionOff.store, '101', promotionOff.skillId, { files: proposalFilesFor('Proposed v2.') }, 'admin');
  for (const [method, path, input] of promotionRoutes(promotionOff.skillId, seeded.id)) {
    const error = await promotionError(promotionOff, method, path, input);
    assert.equal(error.code, 'skill_promotion_disabled', `${method} ${path} must report skill_promotion_disabled, got ${error.code}`);
  }

  // The pairing switch is not part of the promotion gate: rejection is the super-admin's explicit
  // verdict and reaches business logic (here: the draft-state refusal) without it.
  const candidatesOnly = await promotionFixture(t, { switches: 'candidates-only' });
  const draft = await createDraftCandidate(candidatesOnly);
  const business = await promotionError(candidatesOnly, 'POST', actionPath(candidatesOnly.skillId, draft.id, 'reject'), { reason: 'parked' });
  assert.equal(business.code, 'skill_candidate_not_evaluating');
});

test('non-super-admins are rejected before the feature even admits to existing: 403, never 409', async t => {
  const fx = await promotionFixture(t);
  const candidate = await createDraftCandidate(fx);
  for (const [method, path, input] of promotionRoutes(fx.skillId, candidate.id)) {
    const error = await promotionError(fx, method, path, input, fx.projectAdmin);
    assert.equal(error.status, 403, `${method} ${path} must reject a project admin with 403, got ${error.status}`);
    assert.equal(error.code, 'super_admin_required');
  }
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM skill_candidates WHERE status<>'draft'")).n, 0);
});

test('a gate-passing promotion materializes the proposal as the next immutable version', async t => {
  const fx = await promotionFixture(t);
  const set = await seedPromotionBank(fx);
  routePromotion(fx);
  const { candidate, pairing } = await evaluatedCandidate(fx, { set });

  assert.equal(pairing.status, 'completed');
  // The pairing summary aggregates every contracted split; the gate's evidence is validation-only,
  // so the two legitimately differ.
  assert.ok(near(pairing.baseline_valid, 1.25 / 3), `the pairing summary must cover all splits, got ${pairing.baseline_valid}`);
  assert.ok(near(pairing.candidate_valid, 1.0));
  const promoted = await fx.callPromotionApi('POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: pairing.id });
  assert.equal(promoted.candidate.status, 'promoted');
  assert.equal(promoted.promotion.eval_id, pairing.id);
  assert.equal(promoted.promotion.version, 2);
  assert.equal(promoted.promotion.previous_version, 1);
  assert.equal(promoted.promotion.created, true);
  assert.equal(promoted.promotion.gate.verdict, 'promote');
  assert.ok(near(promoted.promotion.gate.baseline_valid, 0.5), `the gate must read the validation split only, got ${promoted.promotion.gate.baseline_valid}`);
  assert.ok(near(promoted.promotion.gate.candidate_valid, 1.0));
  assert.ok(near(promoted.promotion.gate.valid_delta, 0.5));
  assert.ok(near(promoted.promotion.gate.cost_ratio, 1290e-6 / 975e-6), `the cost ratio must come from the validation-split usage, got ${promoted.promotion.gate.cost_ratio}`);

  const skill = (await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill;
  assert.equal(skill.latest_version, 2, 'the library pointer moved exactly one version');
  const versionRow = await oldSql(fx.store.pg).get('SELECT files, source_meta FROM skill_versions WHERE skill_id=? AND version=2', fx.skillId);
  const files = JSON.parse(versionRow.files);
  assert.deepEqual(files.map(file => file.path), ['SKILL.md', 'references/runbook.md']);
  assert.ok(files[0].content.includes('Proposed v2.'), 'the promoted version carries the proposal content');
  const sourceMeta = JSON.parse(versionRow.source_meta);
  assert.equal(sourceMeta.origin, 'promotion');
  assert.equal(sourceMeta.candidate_id, candidate.id);

  // The whole story is traceable: candidate trail, transition detail and audit log.
  const detail = await fx.callCandidateApi('GET', pairingPath(fx.skillId, candidate.id));
  assert.equal(detail.status, 'promoted');
  const events = (await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}/events`)).events;
  assert.deepEqual(events.map(event => event.event), ['created', 'eval_started', 'eval_finished', 'promoted']);
  const transition = events.find(event => event.event === 'promoted');
  assert.equal(transition.from_status, 'evaluating');
  assert.equal(transition.to_status, 'promoted');
  assert.equal(transition.detail.version, 2);
  assert.equal(transition.detail.eval_id, pairing.id);
  assert.equal(transition.detail.gate.verdict, 'promote');
  await fx.store.auditWritten();
  assert.deepEqual(
    await (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate.created', 'skill_candidate.evaluation_started', 'skill_candidate_eval.started', 'skill_candidate.promoted'],
  );

  // Isolation holds through promotion too: the task bank history and the production ledger stay empty.
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_runs')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_run_results')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM eval_run_usage')).n, 0);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM model_requests')).n, 0);

  // The resolution is terminal: no second promotion, no withdrawal.
  const again = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: pairing.id });
  assert.equal(again.code, 'skill_candidate_not_evaluating');
  await assert.rejects(
    fx.callCandidateApi('POST', `${pairingPath(fx.skillId, candidate.id)}/withdraw`, { reason: 'too late' }),
    error => error.code === 'skill_candidate_not_draft',
  );
});

test('the gate rejects train-only evidence, ties and unmetered costs; summary columns cannot fake it', async t => {
  // The validation split is the gate's split: a completed pairing pinned to train carries no
  // validation evidence, so even a clear train-split improvement never promotes.
  const trainFx = await promotionFixture(t);
  const trainSet = await seedPromotionBank(trainFx);
  routePromotion(trainFx);
  const { candidate: trainCandidate, pairing: trainPairing } = await evaluatedCandidate(trainFx, { set: trainSet, split: 'train' });
  assert.equal(trainPairing.status, 'completed');
  assert.ok(trainPairing.baseline_valid < trainPairing.candidate_valid, 'the train split really did improve');
  const trainError = await promotionError(trainFx, 'POST', actionPath(trainFx.skillId, trainCandidate.id, 'promote'), { eval_id: trainPairing.id });
  assert.equal(trainError.status, 409);
  assert.equal(trainError.code, 'skill_promotion_gate_failed');
  assert.equal(trainError.detail.reason, 'gate_not_grounded');
  assert.equal((await oldSql(trainFx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", trainCandidate.id)).status, 'evaluating');
  assert.equal((await oldSql(trainFx.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', trainFx.skillId)).n, 1);

  // A tie on the validation split is a rejection — equality never promotes.
  const tieFx = await promotionFixture(t);
  const { set: tieSet } = await seedBank(tieFx);
  routePromotion(tieFx);
  const { candidate: tieCandidate, pairing: tiePairing } = await evaluatedCandidate(tieFx, { set: tieSet, split: 'validation' });
  assert.ok(near(tiePairing.baseline_valid, tiePairing.candidate_valid), 'the validation split ties on the standard texts');
  const tieError = await promotionError(tieFx, 'POST', actionPath(tieFx.skillId, tieCandidate.id, 'promote'), { eval_id: tiePairing.id });
  assert.equal(tieError.code, 'skill_promotion_gate_failed');
  assert.equal(tieError.detail.reason, 'gate_no_improvement');

  // Tampering the pairing's summary columns to fake an improvement changes nothing: the verdict
  // is recomputed from the stored per-task rows.
  await oldSql(tieFx.store.pg).run('UPDATE skill_candidate_evals SET baseline_valid=0.0, candidate_valid=1.0 WHERE id=?', tiePairing.id);
  const tampered = await promotionError(tieFx, 'POST', actionPath(tieFx.skillId, tieCandidate.id, 'promote'), { eval_id: tiePairing.id });
  assert.equal(tampered.code, 'skill_promotion_gate_failed');
  assert.equal(tampered.detail.reason, 'gate_no_improvement');

  // Unmetered cost fails the gate closed: arms that scored but could not be priced never promote.
  const unpriced = await promotionFixture(t);
  const unpricedSet = await seedPromotionBank(unpriced);
  await seed(unpriced.store, 'DELETE FROM model_pricing WHERE model_id=?', 'model-1');
  routePromotion(unpriced);
  const { candidate: unpricedCandidate, pairing: unpricedPairing } = await evaluatedCandidate(unpriced, { set: unpricedSet });
  assert.ok(near(unpricedPairing.candidate_valid, 1.0), 'the arms still scored without pricing');
  const costError = await promotionError(unpriced, 'POST', actionPath(unpriced.skillId, unpricedCandidate.id, 'promote'), { eval_id: unpricedPairing.id });
  assert.equal(costError.code, 'skill_promotion_gate_failed');
  assert.equal(costError.detail.reason, 'gate_cost_unknown');
  assert.equal((await oldSql(unpriced.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', unpriced.skillId)).n, 1);

  // A cost ratio above the hardcoded ceiling of two rejects, and nothing in the request can relax it.
  const expensive = await promotionFixture(t);
  const expensiveSet = await seedPromotionBank(expensive);
  routePromotion(expensive, { candidateUsage: { input: 1000, output: 400, cached: 0 } });
  const { candidate: expensiveCandidate, pairing: expensivePairing } = await evaluatedCandidate(expensive, { set: expensiveSet });
  for (const relax of [
    { eval_id: expensivePairing.id, min_improvement: 0 },
    { eval_id: expensivePairing.id, cost_ceiling: 1e9 },
    { eval_id: expensivePairing.id, force: true },
  ]) {
    const error = await promotionError(expensive, 'POST', actionPath(expensive.skillId, expensiveCandidate.id, 'promote'), relax);
    assert.equal(error.status, 400, 'a smuggled relaxation field must be an input error before the gate');
    assert.equal(error.code, 'unknown_field');
  }
  const ratioError = await promotionError(expensive, 'POST', actionPath(expensive.skillId, expensiveCandidate.id, 'promote'), { eval_id: expensivePairing.id });
  assert.equal(ratioError.code, 'skill_promotion_gate_failed');
  assert.equal(ratioError.detail.reason, 'gate_cost_ratio');
  assert.equal((await oldSql(expensive.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", expensiveCandidate.id)).status, 'evaluating');
});

test('a contract-less validation task leaves the pairing ungrounded: skipped rows fail the gate closed', async t => {
  const fx = await promotionFixture(t);
  const set = await seedPromotionBank(fx);
  // One more validation task with no usable contract (no checks): the pairing executes it as a
  // skipped row on each arm without spending an upstream call, and still completes.
  await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'validation', title: 'No contract here either', prompt: 'Write the handover note', expected: { verdict: 'complete' },
  });
  routePromotion(fx);
  const { candidate, pairing } = await evaluatedCandidate(fx, { set });
  assert.equal(pairing.status, 'completed');
  assert.equal(
    (await oldSql(fx.store.pg).get("SELECT count(*) n FROM skill_candidate_eval_results WHERE eval_id=? AND split='validation' AND status='skipped'", pairing.id)).n,
    2, 'both arms stored exactly one skipped row for the contract-less validation task',
  );
  assert.equal(fx.upstream.requests.filter(request => request.body?.messages?.[0]?.content?.includes('Write the handover note')).length, 0,
    'a contract-less task must never reach the upstream');

  const error = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: pairing.id });
  assert.equal(error.status, 409);
  assert.equal(error.code, 'skill_promotion_gate_failed');
  assert.equal(error.detail.reason, 'gate_not_grounded');
  assert.equal((await oldSql(fx.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'evaluating');
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', fx.skillId)).n, 1);

  // The verdict stays recomputed from the rows: lying summary columns cannot ground it either.
  await oldSql(fx.store.pg).run('UPDATE skill_candidate_evals SET baseline_valid=0.0, candidate_valid=1.0 WHERE id=?', pairing.id);
  const tampered = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: pairing.id });
  assert.equal(tampered.code, 'skill_promotion_gate_failed');
  assert.equal(tampered.detail.reason, 'gate_not_grounded');
});

test('rejection resolves an evaluating candidate without consulting the gate', async t => {
  const fx = await promotionFixture(t);
  const set = await seedPromotionBank(fx);
  routePromotion(fx);
  const { candidate, pairing } = await evaluatedCandidate(fx, { set, split: 'validation' });

  await assert.rejects(
    fx.callPromotionApi('POST', actionPath(fx.skillId, candidate.id, 'reject'), {}, undefined),
    error => error.code === 'invalid_skill_candidate_reason',
  );
  const rejected = await fx.callPromotionApi('POST', actionPath(fx.skillId, candidate.id, 'reject'), { reason: 'cost ratio too high for the gain' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejection_reason, 'cost ratio too high for the gain');
  const events = (await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}/events`)).events;
  const transition = events.find(event => event.event === 'rejected');
  assert.equal(transition.from_status, 'evaluating');
  assert.equal(transition.to_status, 'rejected');
  await fx.store.auditWritten();
  assert.deepEqual(
    await (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate.created', 'skill_candidate.evaluation_started', 'skill_candidate_eval.started', 'skill_candidate.rejected'],
  );
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, 1, 'rejection never moves the library');

  const again = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'reject'), { reason: 'twice' });
  assert.equal(again.code, 'skill_candidate_not_evaluating');
});

test('rollback rewinds the pointer, keeps every trace and refuses anything that is not the last step', async t => {
  const fx = await promotionFixture(t);
  const set = await seedPromotionBank(fx);
  routePromotion(fx);
  const { candidate, pairing } = await evaluatedCandidate(fx, { set });
  await fx.callPromotionApi('POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: pairing.id });
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, 2);

  const rolledBack = await fx.callPromotionApi('POST', actionPath(fx.skillId, candidate.id, 'rollback'), {});
  assert.equal(rolledBack.rollback.version, 1);
  assert.equal(rolledBack.rollback.previous_version, 2);
  assert.equal(rolledBack.candidate.status, 'promoted', 'the candidate keeps its promoted status');
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, 1);
  assert.equal((await oldSql(fx.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', fx.skillId)).n, 2, 'no version row is deleted');
  const retained = JSON.parse((await oldSql(fx.store.pg).get('SELECT files FROM skill_versions WHERE skill_id=? AND version=2', fx.skillId)).files);
  assert.ok(retained[0].content.includes('Proposed v2.'), 'the promoted version stays in the history intact');
  const events = (await fx.callCandidateApi('GET', `${pairingPath(fx.skillId, candidate.id)}/events`)).events;
  const trail = events.find(event => event.event === 'rolled_back');
  assert.deepEqual(trail.detail, { from_version: 2, to_version: 1 });
  await fx.store.auditWritten();
  assert.deepEqual(
    await (await oldSql(fx.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate.created', 'skill_candidate.evaluation_started', 'skill_candidate_eval.started', 'skill_candidate.promoted', 'skill_candidate.rolled_back'],
  );

  // A second rollback has nothing left to undo.
  const twice = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'rollback'), {});
  assert.equal(twice.code, 'skill_rollback_conflict');

  // Version numbers are never reused: the next console write allocates above the retained history.
  const bumped = await updateConsoleSkill(fx.store, '101', fx.skillId, { expected_version: 1, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Console v3.') }] }, 'admin');
  assert.equal(bumped.version.version, 3);
  assert.equal((await getSkill(fx.store, '101', fx.skillId, { include_content: false })).skill.latest_version, 3);

  // With the pointer moved forward the rollback refuses: it never rewinds over later work.
  const moved = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'rollback'), {});
  assert.equal(moved.code, 'skill_rollback_conflict');
});

test('route and input discipline: wrong verbs, unknown pairings and cross-scope reads fail loudly', async t => {
  const fx = await promotionFixture(t);
  const set = await seedPromotionBank(fx);
  routePromotion(fx);
  const { candidate, pairing } = await evaluatedCandidate(fx, { set });

  for (const verb of ['GET', 'PUT', 'DELETE']) {
    const error = await promotionError(fx, verb, actionPath(fx.skillId, candidate.id, 'promote'), {});
    assert.equal(error.code, 'method_not_allowed', `${verb} promote must answer 405, got ${error.code}`);
  }
  const getReject = await promotionError(fx, 'GET', actionPath(fx.skillId, candidate.id, 'reject'), {});
  assert.equal(getReject.code, 'method_not_allowed');
  const getRollback = await promotionError(fx, 'GET', actionPath(fx.skillId, candidate.id, 'rollback'), {});
  assert.equal(getRollback.code, 'method_not_allowed');

  // Input discipline on promote: eval_id is required, typed and must belong to this candidate.
  const noEval = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), {});
  assert.equal(noEval.code, 'invalid_skill_candidate_eval_id');
  const badEval = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: 'not a valid id!' });
  assert.equal(badEval.code, 'invalid_skill_candidate_eval_id');
  const unknownEval = await promotionError(fx, 'POST', actionPath(fx.skillId, candidate.id, 'promote'), { eval_id: 'eval-does-not-exist' });
  assert.equal(unknownEval.code, 'eval_pairing_not_found');

  // A pairing of one candidate does not exist for another: a second evaluating candidate cannot
  // promote through the first one's pairing.
  const second = await createDraftCandidate(fx, 'Proposed v3.');
  await beginSkillCandidateEvaluation(fx.store, '101', fx.skillId, second.id, { eval_id: 'eval-second' }, 'admin');
  const cross = await promotionError(fx, 'POST', actionPath(fx.skillId, second.id, 'promote'), { eval_id: pairing.id });
  assert.equal(cross.code, 'eval_pairing_not_found');

  // Cross-repository reads answer 404: the candidate does not exist for repo 102.
  const crossRepo = await promotionError(fx, 'POST', `/api/repositories/102/skills/${encodeURIComponent(fx.skillId)}/candidates/${candidate.id}/promote`, { eval_id: pairing.id });
  assert.equal(crossRepo.code, 'skill_candidate_not_found');

  // Unmatched routes fall through to the rest of the dispatch chain, here the candidates API.
  assert.equal(await fx.callPromotionApi('POST', `${pairingPath(fx.skillId, candidate.id)}/frobnicate`, {}), undefined);
});
