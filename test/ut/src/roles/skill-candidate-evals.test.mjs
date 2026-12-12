import { seed } from '../../../fixtures/store.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
// Unit tests for the paired skill-variant evaluation primitives (src/roles/skill-candidate-evals.ts)
// and the state-machine / baseline-freeze rules it activates in the candidate pipeline.
//
// Pinned here as pure functions: the injected skill block is deterministic, identical in shape for
// both arms and carries no version or arm marker that could bias the model; the prompt assembly
// order is stable. Pinned here as rules: `draft -> evaluating` is the only transition this stage
// activates, `promoted` stays unreachable, an evaluating candidate freezes the baseline skill's
// `latest_version` (console edits, deletes and builtin re-syncs all refuse with
// skill_baseline_frozen), and the stored proposal re-validates to its own content hash.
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
  recordSkillCandidateEvent,
  validateSkillCandidateProposal,
} from '../../../../dist/roles/skill-candidates.js';
import {
  evalPairingPrompt,
  skillCandidateEvalsStorage,
  skillInjectionBlock,
  storedProposalFiles,
} from '../../../../dist/roles/skill-candidate-evals.js';
import { createConsoleSkill, deleteProjectSkill, getSkill, syncBuiltinSkills, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { HttpError } from '../../../../dist/core/security.js';

const SLUG = 'deploy-ops';

function skillMd(name = SLUG, description = 'Deploy runbook skill.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n`;
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-candidate-evals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

async function seedStore(t) {
  const store = await fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '101', 'acme/alpha', 'owner-1', 'acct-1');
  const created = await createConsoleSkill(store, '101', { slug: SLUG, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v1.') }] }, 'seeder');
  return { store, skillId: created.skill.id, latestVersion: created.skill.latest_version };
}

async function evaluatingCandidate(t) {
  const { store, skillId } = await seedStore(t);
  const proposal = [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.') },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
  ];
  const candidate = await createSkillCandidate(store, '101', skillId, { files: proposal }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, candidate.id, { eval_id: 'eval-1' }, 'admin');
  return { store, skillId, candidate };
}

const blockFiles = (description) => [
  { path: 'SKILL.md', content: skillMd(SLUG, description), sha256: 'a'.repeat(64), bytes: 64, encoding: 'utf8' },
  { path: 'scripts/run.sh', content: 'echo hi', sha256: 'b'.repeat(64), bytes: 8, encoding: 'utf8' },
  { path: 'references/runbook.md', content: '# Runbook', sha256: 'c'.repeat(64), bytes: 9, encoding: 'utf8' },
];

test('the injected skill block is deterministic, arm-blind and sorted', () => {
  const first = skillInjectionBlock(SLUG, blockFiles('Baseline v1.'));
  const second = skillInjectionBlock(SLUG, blockFiles('Baseline v1.'));
  assert.equal(first, second, 'same input must produce the same bytes');
  assert.ok(first.startsWith(`<skill name="${SLUG}">`), 'the block opens with the skill slug only');
  assert.ok(first.endsWith('</skill>'));
  assert.ok(first.includes(skillMd(SLUG, 'Baseline v1.').trimEnd()), 'SKILL.md content rides verbatim');
  const manifest = first.slice(first.indexOf('<skill-files>'));
  assert.ok(manifest.includes('- references/runbook.md (9 bytes)'), `manifest must list the reference file, got ${manifest}`);
  assert.ok(manifest.includes('- scripts/run.sh (8 bytes)'), `manifest must list the script, got ${manifest}`);
  assert.ok(manifest.indexOf('references/runbook.md') < manifest.indexOf('scripts/run.sh'), 'manifest entries are sorted by path');
  assert.equal(/\bversion\b/.test(first), false, 'no version marker may leak into the prompt');
  assert.equal(/baseline|candidate/.test(first), false, 'no arm marker may leak into the prompt');
  // Only the content differs between arms; the block shape never does.
  const other = skillInjectionBlock(SLUG, blockFiles('Proposed v2.'));
  assert.equal(
    first.replace(skillMd(SLUG, 'Baseline v1.').trimEnd(), 'X'),
    other.replace(skillMd(SLUG, 'Proposed v2.').trimEnd(), 'X'),
    'both arms receive the identical block shape',
  );
});

test('the pairing prompt appends the skill block after the bank prompt and context', () => {
  const block = '<skill name="x"></skill>';
  assert.equal(evalPairingPrompt('Do the thing', {}, block), 'Do the thing\n\n' + block);
  assert.equal(
    evalPairingPrompt('Do the thing', { repo: 'acme/alpha' }, block),
    'Do the thing\n\n<context>\n{"repo":"acme/alpha"}\n</context>\n\n' + block,
  );
});

test('draft -> evaluating is the only new transition, and evaluating candidates refuse everything else', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);

  const transitions = (await oldSql(store.pg).all('SELECT event, from_status, to_status FROM skill_candidate_events WHERE candidate_id=? ORDER BY created_at, ctid', candidate.id))
    .map(row => `${row.event}:${row.from_status}->${row.to_status}`);
  assert.deepEqual(transitions, ['created:null->draft', 'eval_started:draft->evaluating']);
  const started = JSON.parse((await oldSql(store.pg).get("SELECT detail FROM skill_candidate_events WHERE candidate_id=? AND event='eval_started'", candidate.id)).detail);
  assert.equal(started.eval_id, 'eval-1');

  // The candidate entity carries the evaluation outcome as non-transition events.
  await recordSkillCandidateEvent(store, candidate.id, 'eval_finished', 'evaluating', { eval_id: 'eval-1', status: 'completed' }, 'admin');
  const events = (await oldSql(store.pg).all('SELECT event FROM skill_candidate_events WHERE candidate_id=? ORDER BY created_at, ctid', candidate.id)).map(row => row.event);
  assert.deepEqual(events, ['created', 'eval_started', 'eval_finished']);

  // No second evaluation and no withdrawal: evaluating is frozen for this stage.
  await assert.rejects(() => beginSkillCandidateEvaluation(store, '101', skillId, candidate.id, { eval_id: 'eval-2' }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_candidate_not_draft');
  assert.equal((await oldSql(store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'evaluating');

  // promoted stays a reserved bit: nothing wrote it, and no code path can record the transition.
  assert.equal((await oldSql(store.pg).get("SELECT count(*) n FROM skill_candidates WHERE status='promoted'")).n, 0);
  assert.equal((await oldSql(store.pg).get("SELECT count(*) n FROM skill_candidate_events WHERE to_status='promoted'")).n, 0);
});

test('the stored proposal re-validates to its own content hash (scope gate reuse)', async t => {
  const { store, skillId } = await seedStore(t);
  const proposal = [{ path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.') }];
  const candidate = await createSkillCandidate(store, '101', skillId, { files: proposal }, 'admin');
  const revalidated = validateSkillCandidateProposal(candidate.slug, storedProposalFiles(candidate.files));
  assert.equal(revalidated.content_hash, candidate.content_hash, 're-validation must reproduce the stored identity');
  assert.deepEqual(revalidated.files.map(file => file.path), [`.agents/skills/${SLUG}/SKILL.md`]);
});

test('an evaluating candidate freezes the baseline: console edits and deletes refuse with skill_baseline_frozen', async t => {
  const { store, skillId, candidate } = await evaluatingCandidate(t);
  const latestBefore = (await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version;

  await assert.rejects(
    () => updateConsoleSkill(store, '101', skillId, { expected_version: latestBefore, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Bumped v2.') }] }, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_baseline_frozen',
  );
  await assert.rejects(
    () => deleteProjectSkill(store, '101', skillId, latestBefore, 'admin'),
    error => error instanceof HttpError && error.code === 'skill_baseline_frozen',
  );
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, latestBefore, 'latest_version did not move');
  assert.equal((await oldSql(store.pg).get("SELECT status FROM skill_candidates WHERE id=?", candidate.id)).status, 'evaluating');

  // Once the candidate is no longer evaluating the freeze lifts.
  await oldSql(store.pg).run("UPDATE skill_candidates SET status='rejected' WHERE id=?", candidate.id);
  const bumped = await updateConsoleSkill(store, '101', skillId, { expected_version: latestBefore, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Bumped v2.') }] }, 'admin');
  assert.equal(bumped.created, true);
  assert.equal(bumped.skill.latest_version, latestBefore + 1);
});

test('builtin re-sync keeps a frozen baseline and reports it instead of crashing startup', async t => {
  const { store } = await seedStore(t);
  const dir = await mkdtemp(join(tmpdir(), 'builtin-freeze-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'freeze-check'), { recursive: true });
  await writeFile(join(dir, 'freeze-check', 'SKILL.md'),
    '---\nname: freeze-check\ndescription: Frozen baseline v1.\n---\n# v1\n', 'utf8');
  const first = await syncBuiltinSkills(store, { root: dir, imageTag: 'v1.0.0' });
  assert.equal(first.created, 1);
  const skillId = 'builtin:freeze-check';
  const latestBefore = (await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version;

  const proposal = [{ path: `.agents/skills/freeze-check/SKILL.md`, content: skillMd('freeze-check', 'Proposed freeze v2.') }];
  const candidate = await createSkillCandidate(store, '101', skillId, { files: proposal }, 'admin');
  await beginSkillCandidateEvaluation(store, '101', skillId, candidate.id, { eval_id: 'eval-builtin' }, 'admin');

  await writeFile(join(dir, 'freeze-check', 'SKILL.md'),
    '---\nname: freeze-check\ndescription: Frozen baseline v2.\n---\n# v2\n', 'utf8');
  const resync = await syncBuiltinSkills(store, { root: dir, imageTag: 'v2.0.0' });
  assert.equal(resync.updated, 0, 'the changed builtin must not bump while its candidate is evaluating');
  assert.deepEqual(resync.errors, [{ slug: 'freeze-check', error: 'skill_baseline_frozen' }]);
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, latestBefore);
});

test('the pairing storage migration fails orphaned pairings closed and writes the outcome back', async t => {
  const { store, skillId } = await seedStore(t);
  const proposal = [{ path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.') }];
  const candidate = await createSkillCandidate(store, '101', skillId, { files: proposal }, 'admin');
  const now = new Date().toISOString();
  await oldSql(store.pg).run("INSERT INTO eval_sets(id,repository_id,name,created_at) VALUES('set-1','101','bank',?)", now);
  await skillCandidateEvalsStorage(store);
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_evals(id,candidate_id,repository_id,skill_id,set_id,model_id,model_name,split,status,baseline_version,created_at,created_by)
     VALUES('orphan-run',?,?,?,'set-1','model-1','fixture-model',NULL,'running',1,?,'admin')`,
    candidate.id, '101', skillId, now,
  );
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_evals(id,candidate_id,repository_id,skill_id,set_id,model_id,model_name,split,status,baseline_version,created_at,created_by)
     VALUES('orphan-pending',?,?,?,'set-1','model-1','fixture-model',NULL,'pending',1,?,'admin')`,
    candidate.id, '101', skillId, now,
  );
  await skillCandidateEvalsStorage(store);
  const rows = (await oldSql(store.pg).all('SELECT id,status,error FROM skill_candidate_evals ORDER BY id')).reduce((map, row) => map.set(row.id, row), new Map());
  assert.equal(rows.get('orphan-run').status, 'failed');
  assert.equal(rows.get('orphan-run').error, 'eval_run_interrupted');
  assert.equal(rows.get('orphan-pending').status, 'failed');
  const events = (await oldSql(store.pg).all("SELECT detail FROM skill_candidate_events WHERE candidate_id=? AND event='eval_finished' ORDER BY created_at, ctid", candidate.id));
  assert.equal(events.length, 2, 'each interrupted pairing wrote its outcome onto the candidate trail');
  assert.equal(JSON.parse(events[0].detail).error, 'eval_run_interrupted');
  // A terminal row is never touched again by the sweep.
  await oldSql(store.pg).run("UPDATE skill_candidate_evals SET status='completed', finished_at=? WHERE id='orphan-run'", now);
  await skillCandidateEvalsStorage(store);
  assert.equal((await oldSql(store.pg).get("SELECT status FROM skill_candidate_evals WHERE id='orphan-run'")).status, 'completed');
});
