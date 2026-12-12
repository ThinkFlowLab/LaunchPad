// HTTP-surface tests for the skill-candidate API (src/roles/skill-candidates.ts), driven in-process
// through skillCandidatesApi exactly as src/server.ts dispatches it.
//
// Pinned here, per the experimental-feature contract: the switch locks the API, not just the UI —
// with eval.skill_candidates_ui off every candidate endpoint fails closed (409
// skill_candidates_disabled) and the skill library's latest_version cannot move; the only way in is
// the audited super-admin settings PATCH; non-super-admins get 403 and learn nothing about the
// feature; and the reserved evaluating/promoted states have no trigger path on any endpoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { skillCandidatesApi } from '../../../../dist/roles/skill-candidates.js';
import { evalSkillCandidatesUiEnabled, settingsApi } from '../../../../dist/app/settings.js';
import { createConsoleSkill, getSkill } from '../../../../dist/roles/skill-library.js';
import { HttpError } from '../../../../dist/core/security.js';

const superUser = { id: 'admin-1', username: 'admin', role: 'super_admin', csrf: 'csrf', repositories: ['101'] };
const projectAdmin = { id: 'proj-1', username: 'pm', role: 'project_admin', csrf: 'csrf', repositories: ['101'] };
const SLUG = 'deploy-ops';

function skillMd(name = SLUG, description = 'Proposed runbook update.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n`;
}

function proposalFiles(description) {
  return [{ path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, description) }];
}

async function seedFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-candidates-api-'));
  const store = await openStore(join(directory, 'control.sqlite'), randomBytes(32));
  t.after(() => store.close());
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '101', 'acme/alpha', 'owner-1', 'acct-1');
  const created = await createConsoleSkill(store, '101', { slug: SLUG, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v1.') }] }, 'seeder');
  const skillId = created.skill.id;
  return { store, skillId };
}

// The route segment carries the skill id URL-encoded, matching what a browser sends.
const skillPath = skillId => `/api/repositories/101/skills/${encodeURIComponent(skillId)}/candidates`;

function callApi(store, user, method, path, input = {}) {
  return skillCandidatesApi(store, user, method, new URL('http://control-plane.test' + path), input);
}

async function httpError(store, user, method, path, input = {}) {
  try {
    await callApi(store, user, method, path, input);
  } catch (error) {
    assert.ok(error instanceof HttpError, `${method} ${path} threw ${error?.constructor?.name} instead of an HttpError: ${error?.message}`);
    return error;
  }
  assert.fail(`${method} ${path} was expected to be rejected but succeeded`);
}

const candidateRoutes = skillId => [
  ['POST', skillPath(skillId), { files: proposalFiles('x') }],
  ['GET', `${skillPath(skillId)}?status=draft`, {}],
  ['GET', `${skillPath(skillId)}/some-candidate`, {}],
  ['GET', `${skillPath(skillId)}/some-candidate/events`, {}],
  ['POST', `${skillPath(skillId)}/some-candidate/withdraw`, { reason: 'x' }],
];

test('switch off: every candidate endpoint fails closed and the skill library stays untouched', async t => {
  const { store, skillId } = await seedFixture(t);
  const latestBefore = (await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version;

  for (const [method, path, input] of candidateRoutes(skillId)) {
    const error = await httpError(store, superUser, method, path, input);
    assert.equal(error.status, 409, `${method} ${path} must fail closed with 409 while the switch is off, got ${error.status}`);
    assert.equal(error.code, 'skill_candidates_disabled', `${method} ${path} must report skill_candidates_disabled, got ${error.code}`);
  }
  // Zero behavior change: no candidate row, no audit row, and the library version did not move.
  assert.equal((await store.pg.sql`SELECT count(*) n FROM skill_candidates`)[0].n, 0);
  assert.equal((await store.pg.sql`SELECT count(*) n FROM audit WHERE action LIKE 'skill_candidate%'`)[0].n, 0);
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, latestBefore);

  // There is no widening path through the candidate surface itself, and the switch can only be
  // flipped by the audited super-admin settings PATCH.
  await assert.rejects(
    settingsApi(store, projectAdmin, 'PATCH', '/api/settings', { eval_skill_candidates_ui: true }),
    /super_admin_required/,
  );
  assert.equal((await store.pg.sql`SELECT value FROM settings WHERE key='eval.skill_candidates_ui'`)[0]?.value, undefined);

  await settingsApi(store, superUser, 'PATCH', '/api/settings', { eval_skill_candidates_ui: true });
  // The switch lives in the settings table (audited) and reads as on from the module getter.
  assert.equal((await store.pg.sql`SELECT value FROM settings WHERE key='eval.skill_candidates_ui'`)[0]?.value, true);
  assert.equal(evalSkillCandidatesUiEnabled(store), true);
  assert.deepEqual(
    (await store.pg.sql`SELECT action, resource_id FROM audit WHERE action='settings.updated' AND resource_id='eval.skill_candidates_ui'`)
      .map(row => [row.action, row.resource_id]),
    [['settings.updated', 'eval.skill_candidates_ui']],
  );
  // The /api/settings view keeps its exact pre-flag shape: the flag rides /api/auth/me only.
  const view = await settingsApi(store, superUser, 'GET', '/api/settings');
  assert.equal('eval_skill_candidates_ui' in view.settings, false);
  assert.equal(evalSkillCandidatesUiEnabled(store), true);

  // Immediately after the flip the same surface serves the draft lifecycle.
  const created = await callApi(store, superUser, 'POST', skillPath(skillId), { files: proposalFiles('Enabled flow.') });
  assert.equal(created.status, 'draft');
});

test('flag on: create, detail, status-filtered list, withdraw and the audit trail work end to end', async t => {
  const { store, skillId } = await seedFixture(t);
  await store.settings.set('eval.skill_candidates_ui', true);

  const created = await callApi(store, superUser, 'POST', skillPath(skillId), { files: proposalFiles('Proposed v2.') });
  assert.equal(created.status, 'draft');
  assert.equal(created.skill_id, skillId);
  assert.equal(created.slug, SLUG);
  assert.equal(created.base_version, 1);
  assert.equal(created.base_version_id, `${skillId}@1`);
  assert.deepEqual(created.files.map(file => file.path), [`.agents/skills/${SLUG}/SKILL.md`]);
  assert.ok(created.files[0].content.includes('Proposed v2.'));

  const detail = await callApi(store, superUser, 'GET', `${skillPath(skillId)}/${created.id}`);
  assert.equal(detail.id, created.id);
  assert.deepEqual(detail.files, created.files);

  assert.equal((await callApi(store, superUser, 'GET', `${skillPath(skillId)}?status=draft`)).total, 1);
  assert.equal((await callApi(store, superUser, 'GET', `${skillPath(skillId)}?status=rejected`)).total, 0);
  const badFilter = await httpError(store, superUser, 'GET', `${skillPath(skillId)}?status=archived`);
  assert.equal(badFilter.code, 'invalid_skill_candidate_status');

  assert.deepEqual(
    (await callApi(store, superUser, 'GET', `${skillPath(skillId)}/${created.id}/events`)).events.map(event => event.event),
    ['created'],
  );

  const withdrawn = await callApi(store, superUser, 'POST', `${skillPath(skillId)}/${created.id}/withdraw`, { reason: 'superseded' });
  assert.equal(withdrawn.status, 'rejected');
  assert.equal(withdrawn.rejection_reason, 'superseded');
  assert.deepEqual(
    (await callApi(store, superUser, 'GET', `${skillPath(skillId)}/${created.id}/events`)).events.map(event => [event.event, event.to_status]),
    [['created', 'draft'], ['withdrawn', 'rejected']],
  );
  assert.deepEqual(
    (await store.pg.sql`SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq`).map(row => row.action),
    ['skill_candidate.created', 'skill_candidate.withdrawn'],
  );

  // Rejected is terminal on the HTTP surface too, and unknown fields are rejected everywhere.
  const again = await httpError(store, superUser, 'POST', `${skillPath(skillId)}/${created.id}/withdraw`, { reason: 'twice' });
  assert.equal(again.code, 'skill_candidate_not_draft');
  const smuggled = await httpError(store, superUser, 'POST', skillPath(skillId), { files: proposalFiles('x'), status: 'promoted' });
  assert.equal(smuggled.code, 'unknown_field');
  const smuggledWithdraw = await httpError(store, superUser, 'POST', `${skillPath(skillId)}/${created.id}/withdraw`, { reason: 'x', status: 'promoted' });
  assert.equal(smuggledWithdraw.code, 'unknown_field');
  // The reserved promoted state stays unreachable: nothing ever wrote it.
  assert.equal((await store.pg.sql`SELECT count(*) n FROM skill_candidates WHERE status IN ('evaluating','promoted')`)[0].n, 0);
});

test('flag on: out-of-scope proposals are rejected with 400 and audited; non-super-admins are invisible', async t => {
  const { store, skillId } = await seedFixture(t);
  await store.settings.set('eval.skill_candidates_ui', true);
  const latestBefore = (await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version;

  for (const path of ['src/server.ts', '.agents/skills/other-skill/SKILL.md', '.github/workflows/ci.yml']) {
    const error = await httpError(store, superUser, 'POST', skillPath(skillId), { files: [{ path, content: 'x' }] });
    assert.equal(error.status, 400);
    assert.equal(error.code, 'skill_candidate_invalid_scope', `${path} must fail with skill_candidate_invalid_scope, got ${error.code}`);
  }
  await store.auditWritten();
  assert.deepEqual(
    (await store.pg.sql`SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY seq`).map(row => row.action),
    ['skill_candidate.scope_rejected', 'skill_candidate.scope_rejected', 'skill_candidate.scope_rejected'],
  );
  assert.equal((await store.pg.sql`SELECT count(*) n FROM skill_candidates`)[0].n, 0);
  assert.equal((await getSkill(store, '101', skillId, { include_content: false })).skill.latest_version, latestBefore);

  // Non-super-admins are rejected before the feature even admits to existing: 403, never 409.
  for (const [method, path, input] of candidateRoutes(skillId)) {
    const error = await httpError(store, projectAdmin, method, path, input);
    assert.equal(error.status, 403, `${method} ${path} must reject a project admin with 403, got ${error.status}`);
    assert.equal(error.code, 'super_admin_required');
  }
  assert.equal((await store.pg.sql`SELECT count(*) n FROM skill_candidates`)[0].n, 0);

  // Method and route discipline once the flag is on: unsupported verbs and unknown actions fail loudly.
  const methodError = await httpError(store, superUser, 'PUT', skillPath(skillId), {});
  assert.equal(methodError.code, 'method_not_allowed');
  const unknownAction = await httpError(store, superUser, 'GET', `${skillPath(skillId)}/candidate-1/promote`, {});
  assert.equal(unknownAction.status, 404);
  const missingSkill = await httpError(store, superUser, 'POST', skillPath('console:101:missing'), { files: proposalFiles('x') });
  assert.equal(missingSkill.code, 'skill_not_found');
});
