import { seed } from '../../../fixtures/store.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
// Unit tests for the skill promotion gate and rollback (src/roles/skill-promotion.ts) and the
// state-machine / version-allocation rules it activates in the skill library.
//
// Pinned here as a pure function: the gate's verdict is computed from nothing but numbers, so no
// request field, setting or environment value can reach it — a completed pairing with both arms
// fully scored on the validation split, a strictly greater candidate valid, and a candidate
// evidence cost within the hardcoded 2x ceiling; ties never promote and unmetered cost fails the
// gate closed. Pinned here as rules: the verdict is recomputed from the stored per-task pairing
// rows (never the summary columns), the stored proposal re-validates end to end before it
// materializes, the baseline freeze lifts exactly for the candidate being promoted, rejection
// records the super-admin's verdict, and rollback is a strict pointer-only undo that keeps every
// version row and never reuses a version number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import {
  beginSkillCandidateEvaluation,
  createSkillCandidate,
  listSkillCandidateEvents,
} from '../../../../dist/roles/skill-candidates.js';
import {
  promoteSkillCandidate,
  rejectEvaluatingSkillCandidate,
  rollbackPromotedSkillCandidate,
  SKILL_PROMOTION_MAX_COST_RATIO,
  skillPromotionGate,
} from '../../../../dist/roles/skill-promotion.js';
import {
  createConsoleSkill,
  getSkill,
  getSkillVersion,
  syncBuiltinSkills,
  updateConsoleSkill,
} from '../../../../dist/roles/skill-library.js';
import { HttpError } from '../../../../dist/core/security.js';

const SLUG = 'deploy-ops';

function skillMd(name = SLUG, description = 'Deploy runbook skill.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n`;
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-promotion-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

async function seedStore(t) {
  const store = await fixtureStore(database(t), randomBytes(32));
  t.after(() => store.closeAsync());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '101', 'acme/alpha', 'owner-1', 'acct-1');
  const created = await createConsoleSkill(store, '101', { slug: SLUG, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v1.') }] }, 'seeder');
  return { store, skillId: created.skill.id };
}

const proposalFiles = (description = 'Proposed v2.') => [
  { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, description) },
  { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
];

async function evaluatingCandidate(t, { description } = {}) {
  const { store, skillId } = await seedStore(t);
  const candidate = await createSkillCandidate(store, '101', skillId, { files: proposalFiles(description) }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin');
  return { store, skillId, candidate };
}

const now = () => new Date().toISOString();

async function insertPairing(store, candidateId, skillId, { evalId = 'eval-1', status = 'completed' } = {}) {
  await oldSql(store.pg).run("INSERT INTO eval_sets(id,repository_id,name,created_at) VALUES('set-1','101','Gate bank',?) ON CONFLICT(id) DO NOTHING", now());
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_evals(id,candidate_id,repository_id,skill_id,set_id,model_id,model_name,split,status,baseline_version,tasks_total,created_at,created_by)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'admin')`,
    evalId, candidateId, '101', skillId, 'set-1', 'model-1', 'fixture-model', null, status, 1, 2, now(),
  );
}

async function insertResult(store, evalId, taskId, arm, { status = 'scored', score = null } = {}) {
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_eval_results(id,eval_id,task_id,split,arm,status,passed,score,layers,observed,error,started_at,finished_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    `res-${evalId}-${taskId}-${arm}`, evalId, taskId, 'validation', arm, status,
    score === null ? null : score >= 1 ? 1 : 0, score, null, null, null, now(), now(),
  );
}

async function insertUsage(store, evalId, taskId, arm, cost) {
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_eval_usage(id,eval_id,task_id,arm,model_id,model_name,request_id,requested_at,state,cost)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    `use-${evalId}-${taskId}-${arm}`, evalId, taskId, arm, 'model-1', 'fixture-model', `req-${taskId}-${arm}`, now(), 'received', cost,
  );
}

/**
 * Seeds one completed pairing whose validation-split per-task rows carry the canonical gate-passing
 * evidence: baseline valid 0.625, candidate valid 1.0, both arms fully scored, metered costs at a
 * ratio of about 1.23.
 */
async function seedGatePassingEvidence(store, candidateId, skillId, { evalId = 'eval-1' } = {}) {
  await insertPairing(store, candidateId, skillId, { evalId });
  for (const [taskId, baselineScore] of [['v1', 0.25], ['v2', 1.0]]) {
    await insertResult(store, evalId, taskId, 'baseline', { score: baselineScore });
    await insertResult(store, evalId, taskId, 'candidate', { score: 1.0 });
    await insertUsage(store, evalId, taskId, 'baseline', 525e-6);
    await insertUsage(store, evalId, taskId, 'candidate', 645e-6);
  }
}

const grounded = (baselinePatch = {}, candidatePatch = {}, pairingStatus = 'completed') => ({
  pairing_status: pairingStatus,
  baseline: { scored: 2, failed: 0, skipped: 0, valid: 0.625, cost: 0.00105, ...baselinePatch },
  candidate: { scored: 2, failed: 0, skipped: 0, valid: 1.0, cost: 0.00129, ...candidatePatch },
});

const near = (value, expected, epsilon = 1e-12) => Math.abs(value - expected) < epsilon;

test('the gate promotes grounded, strictly improving, metered evidence and reports its deltas', () => {
  const verdict = skillPromotionGate(grounded());
  assert.equal(verdict.verdict, 'promote');
  assert.ok(near(verdict.baseline_valid, 0.625));
  assert.ok(near(verdict.candidate_valid, 1.0));
  assert.ok(near(verdict.valid_delta, 0.375));
  assert.ok(near(verdict.cost_ratio, 0.00129 / 0.00105));
  assert.equal(verdict.candidate_cost, 0.00129);
  assert.equal(verdict.baseline_cost, 0.00105);
});

test('a tie never promotes and a regression never promotes: only strictly greater valid passes', () => {
  const tie = skillPromotionGate(grounded({}, { valid: 0.625 }));
  assert.deepEqual(
    { verdict: tie.verdict, reason: tie.reason, baseline_valid: tie.baseline_valid, candidate_valid: tie.candidate_valid },
    { verdict: 'reject', reason: 'gate_no_improvement', baseline_valid: 0.625, candidate_valid: 0.625 },
  );
  const regression = skillPromotionGate(grounded({}, { valid: 0.5 }));
  assert.equal(regression.verdict, 'reject');
  assert.equal(regression.reason, 'gate_no_improvement');
});

test('ungrounded evidence fails closed: incomplete pairing, failed, skipped or empty arm', () => {
  for (const status of ['pending', 'running', 'failed', 'cancelled']) {
    const verdict = skillPromotionGate(grounded({}, {}, status));
    assert.equal(verdict.verdict, 'reject', `${status} pairing must never promote`);
    assert.equal(verdict.reason, 'gate_not_grounded');
  }
  const baselineFailed = skillPromotionGate(grounded({ failed: 1 }));
  assert.equal(baselineFailed.reason, 'gate_not_grounded');
  const candidateFailed = skillPromotionGate(grounded({}, { failed: 1 }));
  assert.equal(candidateFailed.reason, 'gate_not_grounded');
  // A skipped validation row (no usable contract) is an unscored task: the evidence is incomplete
  // and the gate refuses to ground a promotion over it.
  const baselineSkipped = skillPromotionGate(grounded({ skipped: 1 }));
  assert.equal(baselineSkipped.verdict, 'reject');
  assert.equal(baselineSkipped.reason, 'gate_not_grounded');
  const candidateSkipped = skillPromotionGate(grounded({}, { skipped: 1 }));
  assert.equal(candidateSkipped.reason, 'gate_not_grounded');
  const emptyArm = skillPromotionGate(grounded({ valid: null, scored: 0 }));
  assert.equal(emptyArm.reason, 'gate_not_grounded');
});

test('unmetered cost fails the gate closed and the ceiling is exactly two, hardcoded', () => {
  const unknownBaseline = skillPromotionGate(grounded({ cost: null }));
  assert.equal(unknownBaseline.verdict, 'reject');
  assert.equal(unknownBaseline.reason, 'gate_cost_unknown');
  const unknownCandidate = skillPromotionGate(grounded({}, { cost: null }));
  assert.equal(unknownCandidate.reason, 'gate_cost_unknown');

  // Exactly at the ceiling passes; one iota above fails. The constant itself is a hardcoded module
  // export: no setting, environment variable or request field can widen it.
  assert.equal(SKILL_PROMOTION_MAX_COST_RATIO, 2);
  assert.equal(skillPromotionGate(grounded({}, { cost: 2 * 0.00105 })).verdict, 'promote');
  const above = skillPromotionGate(grounded({}, { cost: 2 * 0.00105 + 1e-9 }));
  assert.equal(above.verdict, 'reject');
  assert.equal(above.reason, 'gate_cost_ratio');

  // The input contract carries nothing but numbers: smuggled relaxation fields are dead weight.
  const smuggled = skillPromotionGate(Object.assign(grounded({}, { valid: 0.5 }), {
    min_improvement: 0, cost_ceiling: 1e9, force: true, relaxed: true,
  }));
  assert.equal(smuggled.verdict, 'reject');
  assert.equal(smuggled.reason, 'gate_no_improvement');
});

test('the verdict is recomputed from the stored per-task rows, never the summary columns', async t => {
  // Grounded per-task evidence promotes end to end.
  const passing = await evaluatingCandidate(t);
  await seedGatePassingEvidence(passing.store, passing.candidate.id, passing.skillId);
  const promoted = await promoteSkillCandidate(passing.store, '101', passing.skillId, passing.candidate.id, { eval_id: 'eval-1' }, 'admin');
  assert.equal(promoted.candidate.status, 'promoted');

  // A tied pairing whose summary columns lie about the outcome still rejects: the gate reads the
  // per-task rows it recomputes itself, so a tampered candidate_valid cannot fake improvement.
  const tampered = await evaluatingCandidate(t);
  await seedGatePassingEvidence(tampered.store, tampered.candidate.id, tampered.skillId);
  for (const taskId of ['v1', 'v2']) {
    await oldSql(tampered.store.pg).run('UPDATE skill_candidate_eval_results SET score=1.0 WHERE eval_id=? AND task_id=? AND arm=?', 'eval-1', taskId, 'baseline');
    await oldSql(tampered.store.pg).run('UPDATE skill_candidate_eval_usage SET cost=645e-6 WHERE eval_id=? AND task_id=? AND arm=?', 'eval-1', taskId, 'baseline');
  }
  await oldSql(tampered.store.pg).run("UPDATE skill_candidate_evals SET baseline_valid=0.0, candidate_valid=1.0 WHERE id='eval-1'");
  await assert.rejects(
    () => promoteSkillCandidate(tampered.store, '101', tampered.skillId, tampered.candidate.id, { eval_id: 'eval-1' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_promotion_gate_failed'
      && error.detail?.reason === 'gate_no_improvement',
  );
  assert.equal((await oldSql(tampered.store.pg).get("SELECT status FROM skill_candidates WHERE id=?", tampered.candidate.id)).status, 'evaluating');
  assert.equal((await oldSql(tampered.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', tampered.skillId)).n, 1);
});

test('a skipped validation row leaves the evidence incomplete: no promotion grounds over unscored tasks', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);
  await seedGatePassingEvidence(store, candidate.id, skillId);
  // One contract-less validation task: both arms store a skipped row (and no usage) while the
  // pairing still completes and its summary columns claim a clean improving outcome.
  await insertResult(store, 'eval-1', 'v3', 'baseline', { status: 'skipped' });
  await insertResult(store, 'eval-1', 'v3', 'candidate', { status: 'skipped' });
  await oldSql(store.pg).run("UPDATE skill_candidate_evals SET tasks_total=3, baseline_valid=0.625, candidate_valid=1.0 WHERE id='eval-1'");
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_promotion_gate_failed'
      && error.detail?.reason === 'gate_not_grounded',
  );
  assert.equal((await oldSql(store.pg).get('SELECT status FROM skill_candidates WHERE id=?', candidate.id)).status, 'evaluating');
  assert.equal((await oldSql(store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', skillId)).n, 1);

  // The same pairing with every validation task scored promotes unchanged: only unscored rows
  // close the gate, never the roster's shape itself.
  const scored = await evaluatingCandidate(t);
  await seedGatePassingEvidence(scored.store, scored.candidate.id, scored.skillId);
  await insertResult(scored.store, 'eval-1', 'v3', 'baseline', { score: 0.5 });
  await insertResult(scored.store, 'eval-1', 'v3', 'candidate', { score: 1.0 });
  await insertUsage(scored.store, 'eval-1', 'v3', 'baseline', 525e-6);
  await insertUsage(scored.store, 'eval-1', 'v3', 'candidate', 645e-6);
  const promoted = await promoteSkillCandidate(scored.store, '101', scored.skillId, scored.candidate.id, { eval_id: 'eval-1' }, 'admin');
  assert.equal(promoted.candidate.status, 'promoted');
  assert.equal(promoted.promotion.gate.verdict, 'promote');
});

test('promotion materializes the proposal as the next immutable version with a complete trail', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);
  await seedGatePassingEvidence(store, candidate.id, skillId);

  const result = await promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin');
  assert.equal(result.candidate.status, 'promoted');
  assert.equal(result.promotion.eval_id, 'eval-1');
  assert.equal(result.promotion.version, 2);
  assert.equal(result.promotion.previous_version, 1);
  assert.equal(result.promotion.created, true);
  assert.equal(result.promotion.gate.verdict, 'promote');

  const skill = (await getSkill(store, '101', skillId, { include_content: false })).skill;
  assert.equal(skill.latest_version, 2);
  const version = (await getSkillVersion(store, '101', skillId, 2)).version;
  assert.deepEqual(version.files.map(file => file.path), ['SKILL.md', 'references/runbook.md']);
  assert.ok(version.files[0].content.includes('Proposed v2.'), 'the promoted version carries the proposal content');
  assert.equal(version.source_meta.origin, 'promotion');
  assert.equal(version.source_meta.candidate_id, candidate.id);
  assert.equal(version.source_meta.eval_id, 'eval-1');

  const events = (await listSkillCandidateEvents(store, '101', skillId, candidate.id)).map(event => event.event);
  assert.deepEqual(events, ['created', 'eval_started', 'promoted']);
  const transition = await oldSql(store.pg).get("SELECT from_status, to_status, detail FROM skill_candidate_events WHERE candidate_id=? AND event='promoted'", candidate.id);
  assert.equal(transition.from_status, 'evaluating');
  assert.equal(transition.to_status, 'promoted');
  const detail = JSON.parse(transition.detail);
  assert.equal(detail.eval_id, 'eval-1');
  assert.equal(detail.version, 2);
  assert.equal(detail.previous_version, 1);
  assert.equal(detail.gate.verdict, 'promote');

  await store.auditWritten();
  assert.deepEqual(
    await (await oldSql(store.pg).all("SELECT action FROM audit WHERE action='skill_candidate.promoted'")).map(row => row.action),
    ['skill_candidate.promoted'],
  );
});

test('promotion re-validates the stored proposal: scope tampering and content drift fail closed', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);

  // Out-of-scope file smuggled into the stored rows: the same scope gate that governed creation
  // refuses, and the refusal is audited.
  await seedGatePassingEvidence(store, candidate.id, skillId);
  await oldSql(store.pg).run('UPDATE skill_candidates SET files=? WHERE id=?', JSON.stringify([
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.'), sha256: 'a'.repeat(64), bytes: 64, encoding: 'utf8' },
    { path: 'src/server.ts', content: 'platform source', sha256: 'b'.repeat(64), bytes: 14, encoding: 'utf8' },
  ]), candidate.id);
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_invalid_scope',
  );
  await store.auditWritten();
  assert.deepEqual(
    await (await oldSql(store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate_eval.%'")).map(row => row.action),
    ['skill_candidate_eval.scope_rejected'],
  );

  // In-scope but mutated content no longer hashes to the stored identity: refused.
  const drifted = await evaluatingCandidate(t);
  await seedGatePassingEvidence(drifted.store, drifted.candidate.id, drifted.skillId);
  await oldSql(drifted.store.pg).run('UPDATE skill_candidates SET files=? WHERE id=?', JSON.stringify([
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2. TAMPERED'), sha256: 'c'.repeat(64), bytes: 73, encoding: 'utf8' },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n', sha256: 'd'.repeat(64), bytes: 10, encoding: 'utf8' },
  ]), drifted.candidate.id);
  await assert.rejects(
    () => promoteSkillCandidate(drifted.store, '101', drifted.skillId, drifted.candidate.id, { eval_id: 'eval-1' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_content_drift',
  );
  await drifted.store.auditWritten();
  assert.deepEqual(
    await (await oldSql(drifted.store.pg).all("SELECT action FROM audit WHERE action LIKE 'skill_candidate_eval.%' ORDER BY seq")).map(row => row.action),
    ['skill_candidate_eval.content_drift'],
  );
  assert.equal((await oldSql(drifted.store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', drifted.skillId)).n, 1);
});

test('promotion refuses wrong states, stale baselines, unknown pairings and non-console skills', async t => {
  // Draft and already-resolved candidates are not promotable.
  const fresh = await seedStore(t);
  const draft = await createSkillCandidate(fresh.store, '101', fresh.skillId, { files: proposalFiles() }, 'admin');
  await assert.rejects(
    () => promoteSkillCandidate(fresh.store, '101', fresh.skillId, draft.id, { eval_id: 'eval-1' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_not_evaluating',
  );

  const { store, skillId, candidate } = await evaluatingCandidate(t);
  // Input discipline runs after the state check: a malformed or unknown pairing id is refused.
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 42 }, 'admin'),
    error => error instanceof HttpError && error.code === 'invalid_skill_candidate_eval_id',
  );
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'no such eval!' }, 'admin'),
    error => error instanceof HttpError && error.code === 'invalid_skill_candidate_eval_id',
  );
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-unknown' }, 'admin'),
    error => error instanceof HttpError && error.code === 'eval_pairing_not_found',
  );

  // A skill that moved after the draft was created would be bumped on stale evidence: refused.
  const stale = await (async () => {
    const ctx = await seedStore(t);
    const created = await createSkillCandidate(ctx.store, '101', ctx.skillId, { files: proposalFiles() }, 'admin');
    await updateConsoleSkill(ctx.store, '101', ctx.skillId, { expected_version: 1, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v2.') }] }, 'admin');
    await assert.rejects(beginSkillCandidateEvaluation(ctx.store, '101', ctx.skillId, created.id, { eval_id: 'eval-stale' }, 'admin'),
      { code: 'skill_candidate_base_stale' });
    // A legacy pairing could already be evaluating when its baseline changed.
    await ctx.store.pg.sql`UPDATE skill_candidates SET status='evaluating' WHERE id=${created.id}`;
    await seedGatePassingEvidence(ctx.store, created.id, ctx.skillId, { evalId: 'eval-stale' });
    return { ...ctx, candidate: created };
  })();
  await assert.rejects(
    () => promoteSkillCandidate(stale.store, '101', stale.skillId, stale.candidate.id, { eval_id: 'eval-stale' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_base_stale',
  );

  // Builtin skills stay owned by their source: the next sync would silently supersede a promoted
  // version, so their candidates never materialize.
  const dir = await mkdtemp(join(tmpdir(), 'promotion-builtin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'promotion-check'), { recursive: true });
  await writeFile(join(dir, 'promotion-check', 'SKILL.md'),
    '---\nname: promotion-check\ndescription: Builtin baseline v1.\n---\n# v1\n', 'utf8');
  await syncBuiltinSkills(store, { root: dir, imageTag: 'v1.0.0' });
  const builtinCandidate = await createSkillCandidate(store, '101', 'builtin:promotion-check',
    { files: [{ path: '.agents/skills/promotion-check/SKILL.md', content: skillMd('promotion-check', 'Builtin proposed v2.') }] }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', 'builtin:promotion-check', builtinCandidate.id, { eval_id: 'eval-builtin' }, 'admin');
  await seedGatePassingEvidence(store, builtinCandidate.id, 'builtin:promotion-check', { evalId: 'eval-builtin' });
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', 'builtin:promotion-check', builtinCandidate.id, { eval_id: 'eval-builtin' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_promotion_origin_readonly',
  );
  assert.equal((await getSkill(store, '101', 'builtin:promotion-check', { include_content: false })).skill.latest_version, 1);
});

test('the baseline freeze lifts exactly for the candidate being promoted, never for anyone else', async t => {
  const { store, skillId } = await seedStore(t);
  const first = await createSkillCandidate(store, '101', skillId, { files: proposalFiles('Proposed v2.') }, 'admin');
  const second = await createSkillCandidate(store, '101', skillId, { files: proposalFiles('Proposed v3.') }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, first.id, { eval_id: 'eval-first' }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, second.id, { eval_id: 'eval-second' }, 'admin');
  await seedGatePassingEvidence(store, first.id, skillId, { evalId: 'eval-first' });
  await seedGatePassingEvidence(store, second.id, skillId, { evalId: 'eval-second' });

  // Promoting the first candidate while the second is still evaluating would move the baseline the
  // second's pairing is pinned to: refused with the blocking candidate named.
  await assert.rejects(
    () => promoteSkillCandidate(store, '101', skillId, first.id, { eval_id: 'eval-first' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_baseline_frozen'
      && error.detail?.candidate_id === second.id,
  );
  assert.equal((await oldSql(store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', skillId)).n, 1);

  // Resolving the sibling lifts the freeze; the promotion then proceeds.
  await rejectEvaluatingSkillCandidate(store, '101', skillId, second.id, { reason: 'superseded by first' }, 'admin');
  const promoted = await promoteSkillCandidate(store, '101', skillId, first.id, { eval_id: 'eval-first' }, 'admin');
  assert.equal(promoted.candidate.status, 'promoted');
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 2);
});

test('rejection records the super-admin verdict with its reason and moves nothing else', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);

  await assert.rejects(
    () => rejectEvaluatingSkillCandidate(store, '101', skillId, candidate.id, {}, 'admin'),
    error => error instanceof HttpError && error.code === 'invalid_skill_candidate_reason',
  );
  await assert.rejects(
    () => rejectEvaluatingSkillCandidate(store, '101', skillId, candidate.id, { reason: '   ' }, 'admin'),
    error => error instanceof HttpError && error.code === 'invalid_skill_candidate_reason',
  );
  await assert.rejects(
    () => rejectEvaluatingSkillCandidate(store, '101', skillId, candidate.id, { reason: 'x'.repeat(1001) }, 'admin'),
    error => error instanceof HttpError && error.code === 'invalid_skill_candidate_reason',
  );

  const rejected = await rejectEvaluatingSkillCandidate(store, '101', skillId, candidate.id, { reason: '  cost ratio too high  ' }, 'admin');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejection_reason, 'cost ratio too high');
  const transition = await oldSql(store.pg).get("SELECT from_status, to_status, detail FROM skill_candidate_events WHERE candidate_id=? AND event='rejected'", candidate.id);
  assert.equal(transition.from_status, 'evaluating');
  assert.equal(transition.to_status, 'rejected');
  assert.equal(JSON.parse(transition.detail).reason, 'cost ratio too high');
  await store.auditWritten();
  assert.equal((await oldSql(store.pg).get("SELECT count(*) n FROM audit WHERE action='skill_candidate.rejected'")).n, 1);
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 1, 'rejection never moves the library');
  await assert.rejects(
    () => rejectEvaluatingSkillCandidate(store, '101', skillId, candidate.id, { reason: 'again' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_not_evaluating',
  );
});

test('rollback is a strict undo: the pointer returns, history stays and version numbers are never reused', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);
  await seedGatePassingEvidence(store, candidate.id, skillId);
  await promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin');

  const rolledBack = await rollbackPromotedSkillCandidate(store, '101', skillId, candidate.id, 'admin');
  assert.equal(rolledBack.rollback.version, 1);
  assert.equal(rolledBack.rollback.previous_version, 2);
  assert.equal(rolledBack.candidate.status, 'promoted', 'the candidate keeps its promoted status');
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 1);
  assert.equal((await oldSql(store.pg).get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', skillId)).n, 2, 'no version row is deleted');
  const retained = (await getSkillVersion(store, '101', skillId, 2)).version;
  assert.ok(retained.files[0].content.includes('Proposed v2.'), 'the promoted version stays in the history intact');
  const trail = await oldSql(store.pg).get("SELECT from_status, to_status, detail FROM skill_candidate_events WHERE candidate_id=? AND event='rolled_back'", candidate.id);
  assert.equal(trail.from_status, null);
  assert.equal(trail.to_status, 'promoted');
  assert.deepEqual(JSON.parse(trail.detail), { from_version: 2, to_version: 1 });
  await store.auditWritten();
  assert.equal((await oldSql(store.pg).get("SELECT count(*) n FROM audit WHERE action='skill_candidate.rolled_back'")).n, 1);

  // A second rollback has nothing left to undo.
  await assert.rejects(
    () => rollbackPromotedSkillCandidate(store, '101', skillId, candidate.id, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_rollback_conflict',
  );

  // Version numbers are never reused: the next console write allocates above the retained history.
  const bumped = await updateConsoleSkill(store, '101', skillId, { expected_version: 1, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Console v3.') }] }, 'admin');
  assert.equal(bumped.created, true);
  assert.equal(bumped.version.version, 3);
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 3);

  // With the pointer moved forward the rollback refuses: it never rewinds over later work.
  await assert.rejects(
    () => rollbackPromotedSkillCandidate(store, '101', skillId, candidate.id, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_rollback_conflict',
  );
});

test('a candidate promoted after a rollback can itself be rolled back through its own trail', async t => {
  const { store, skillId } = await seedStore(t);
  const first = await createSkillCandidate(store, '101', skillId, { files: proposalFiles('Proposed v2.') }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, first.id, { eval_id: 'eval-first' }, 'admin');
  await seedGatePassingEvidence(store, first.id, skillId, { evalId: 'eval-first' });
  await promoteSkillCandidate(store, '101', skillId, first.id, { eval_id: 'eval-first' }, 'admin');
  await rollbackPromotedSkillCandidate(store, '101', skillId, first.id, 'admin');

  const second = await createSkillCandidate(store, '101', skillId, { files: proposalFiles('Proposed v3.') }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, second.id, { eval_id: 'eval-second' }, 'admin');
  await seedGatePassingEvidence(store, second.id, skillId, { evalId: 'eval-second' });
  const promoted = await promoteSkillCandidate(store, '101', skillId, second.id, { eval_id: 'eval-second' }, 'admin');
  assert.equal(promoted.promotion.version, 3, 'the allocation continues above the retained history');
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 3);

  const rolledBack = await rollbackPromotedSkillCandidate(store, '101', skillId, second.id, 'admin');
  assert.deepEqual(rolledBack.rollback, { version: 1, previous_version: 3 });
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, 1);
});

test('rollback refuses a latest version that no longer carries the promoted content', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);
  await seedGatePassingEvidence(store, candidate.id, skillId);
  await promoteSkillCandidate(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin');
  await oldSql(store.pg).run('UPDATE skill_versions SET content_hash=? WHERE skill_id=? AND version=2', '0'.repeat(64), skillId);
  await assert.rejects(
    () => rollbackPromotedSkillCandidate(store, '101', skillId, candidate.id, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_rollback_conflict',
  );
});
