import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { roleConfiguration, resolveRole, saveConfiguration, liveRoleConfiguration, readSkillFiles } from '../../../../dist/roles/definition.js';
import { materializeSkillSet, projectSkillScope } from '../../../../dist/roles/skill-store.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function fixture(t) {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/manager','o','a')");
  await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','https://fixture.invalid/v1','fixture',?,'now')", s.secrets.seal({ value: 'fixture' }, 'model:m'));
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");
  return s;
}
const resolve = (s, options) => resolveRole(s, 'r', 'manager', 'development.issue', options);
const source = content => ({
  id: 'custom',
  source: {
    type: 'inline',
    files: [
      { path: 'SKILL.md', content: '---\nname: project\ndescription: Project conventions.\n---\n' + content },
      { path: 'notes.txt', content: 'Keep this relative reference.' },
    ],
  },
});
const planningInput = {
  id: 'planning',
  origin: 'builtin',
  source: { type: 'library', origin: 'builtin', builtin_id: 'planning', items: [{ skill_id: 'builtin:roadmap-decomposition', version: 1 }] },
};
const bindManagerWithPlanning = async (s, bundle) => saveConfiguration(s, 'r', {
  expected_revision: (await liveRoleConfiguration(s, 'r')).revision,
  skills: [planningInput, bundle],
  roles: [{ role_id: 'manager', skill_bundle_refs: [{ id: 'planning' }, { id: bundle.id }] }],
}, 'fixture');

test('default projects directly bind built-in skill_refs per role without writing previews or changing prompts (#1359, #1555)', async t => {
  const s = await fixture(t), before = (await liveRoleConfiguration(s, 'r'));
  assert.deepEqual(before.skills, []);
  assert.deepEqual(before.roles.find(r => r.role_id === 'manager').skill_refs.map(r => r.slug), ['roadmap-decomposition', 'layered-ci-gates', 'project-cognition', 'issue-feature-review', 'issue-bug-triage']);
  assert.deepEqual(before.roles.find(r => r.role_id === 'dev').skill_refs.map(r => r.slug), ['layered-ci-gates', 'test-driven-development', 'systematic-debugging', 'project-cognition', 'scenario-acceptance-and-refactor']);
  assert.deepEqual(before.roles.find(r => r.role_id === 'reviewer').skill_refs.map(r => r.slug), ['layered-ci-gates', 'project-cognition', 'issue-feature-review', 'issue-bug-triage', 'scenario-acceptance-and-refactor']);
  assert.deepEqual(before.roles.find(r => r.role_id === 'test').skill_refs.map(r => r.slug), ['test-driven-development', 'systematic-debugging', 'project-cognition', 'scenario-acceptance-and-refactor']);
  assert.deepEqual(before.roles.find(r => r.role_id === 'ux').skill_refs.map(r => r.slug), ['project-cognition', 'scenario-acceptance-and-refactor']);
  assert.deepEqual(before.roles.find(r => r.role_id === 'qa').skill_refs, []);

  const preview = await resolve(s, { persist: false });
  assert.ok(preview.snapshot.skills.files.some(f => f.path === 'defaults/roadmap-decomposition/SKILL.md'));
  assert.ok(preview.snapshot.skills.files.some(f => f.path === 'defaults/layered-ci-gates/SKILL.md'));
  assert.equal(copyGet(s, 'SELECT count(*) n FROM skill_bundle_revisions').n, 0, 'preview stores no skill revisions');
  assert.equal(copyGet(s, 'SELECT count(*) n FROM role_snapshots').n, 0);

  const persisted = await resolve(s);
  assert.equal(persisted.id, preview.id);
  assert.deepEqual(persisted.definition.permissions, before.roles.find(r => r.role_id === 'manager').permissions);
  assert.ok(!persisted.system.includes('Progressive roadmap decomposition'), 'body stays out of the system prompt');
  assert.deepEqual((await liveRoleConfiguration(s, 'r')), before);

  // Saving without skills keeps direct built-in skill_refs pinned without creating legacy bundle objects.
  const saved = await saveConfiguration(s, 'r', { expected_revision: 0, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }] }, 'fixture');
  const stored = copyGet(s, "SELECT config AS value FROM role_config_heads WHERE repository_id='r'").value;
  assert.deepEqual(saved.skills, []);
  assert.deepEqual(saved.roles.find(r => r.role_id === 'manager').skill_refs.map(r => r.slug), ['roadmap-decomposition', 'layered-ci-gates', 'project-cognition', 'issue-feature-review', 'issue-bug-triage']);
  const current = await resolve(s);
  assert.ok(current.snapshot.skills);
  assert.equal(copyGet(s, "SELECT config AS value FROM role_config_heads WHERE repository_id='r'").value, stored);

  // Dev receives layered-ci-gates + TDD + systematic-debugging explicitly; QA has no skills by default.
  const devSnap = (await resolveRole(s, 'r', 'dev', 'development.issue')).snapshot.skills;
  assert.ok(devSnap.files.some(f => f.path === 'defaults/test-driven-development/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'defaults/systematic-debugging/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'defaults/layered-ci-gates/SKILL.md'));
  assert.equal((await resolveRole(s, 'r', 'qa', 'development.issue')).snapshot.skills, null);

  // Explicitly clearing skill_refs on Manager removes built-in skills (no hidden hardcoded fallback).
  await saveConfiguration(s, 'r', { expected_revision: saved.revision, roles: [{ role_id: 'manager', skill_refs: [] }] }, 'fixture');
  assert.equal((await resolve(s)).snapshot.skills, null);
});

test('multi-bundle project files coexist with built-in bundles and old snapshots retain their pinned contents', async t => {
  const s = await fixture(t), first = await bindManagerWithPlanning(s, source('Original project material.'));
  const customRef = first.roles.find(r => r.role_id === 'manager').skill_bundle_refs.find(r => r.id === 'custom');
  const old = await resolve(s), files = (await readSkillFiles(s, 'r', old.snapshot.skills));
  assert.equal(files.find(f => f.path === 'project/SKILL.md').content, (await readSkillFiles(s, 'r', customRef)).find(f => f.path === 'SKILL.md').content);
  assert.equal(files.find(f => f.path === 'project/notes.txt').content, 'Keep this relative reference.');
  assert.equal(files.some(f => f.path === 'defaults/roadmap-decomposition/SKILL.md'), true);
  assert.deepEqual(old.snapshot.skills.source.bundles.map(b => b.id), ['planning', 'custom']);

  await bindManagerWithPlanning(s, source('Updated project material.'));
  const count = copyGet(s, 'SELECT count(*) n FROM skill_bundle_revisions').n;
  const preview = await resolve(s, { persist: false });
  assert.equal(copyGet(s, 'SELECT count(*) n FROM skill_bundle_revisions').n, count);
  const next = await resolve(s);
  assert.equal(next.id, preview.id);
  assert.notEqual(next.id, old.id);
  assert.match((await readSkillFiles(s, 'r', next.snapshot.skills)).find(f => f.path === 'project/SKILL.md').content, /Updated project material/);
  assert.match((await readSkillFiles(s, 'r', old.snapshot.skills)).find(f => f.path === 'project/SKILL.md').content, /Original project material/);
  assert.equal(copyGet(s, 'SELECT snapshot FROM role_snapshots WHERE id=?', old.id).snapshot, JSON.stringify(old.snapshot));
  const savedCount = copyGet(s, 'SELECT count(*) n FROM skill_bundle_revisions').n;
  assert.equal((await resolve(s, { configuration: first })).id, old.id, 'a frozen older task reuses its exact effective snapshot');
  assert.equal((await resolve(s)).id, next.id, 'alternating old and new tasks does not churn skill revisions');
  assert.equal(copyGet(s, 'SELECT count(*) n FROM skill_bundle_revisions').n, savedCount);
  assert.deepEqual((await liveRoleConfiguration(s, 'r')).roles.find(r => r.role_id === 'manager').skill_bundle_refs.map(r => r.id), ['planning', 'custom']);
});

test('native Pi discovers built-in bundle skills beside a project root SKILL and keeps its support files', async t => {
  const s = await fixture(t);
  await bindManagerWithPlanning(s, source('Read notes.txt relative to this Skill.'));
  const root = await mkdtemp(join(tmpdir(), 'manager-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { loadSkillsFromDir } = await import('../../../../runner/node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js');
  const set = materializeSkillSet({ root, scope: projectSkillScope('r'), files: (await readSkillFiles(s, 'r', (await resolve(s)).snapshot.skills)) });
  const loaded = loadSkillsFromDir({ dir: set.hostSkillsDir, source: 'user' });
  assert.deepEqual(loaded.skills.map(s => s.name).sort(), ['project', 'roadmap-decomposition']);
});

test('repository skill roots stay discoverable beside built-in direct skill_refs rather than hiding below .agents', async t => {
  const s = await fixture(t), path = '.agents/skills/team/SKILL.md', content = '---\nname: team\ndescription: Team guidance.\n---\nProject guidance.';
  const { createHash } = await import('node:crypto'), sha256 = createHash('sha256').update(content).digest('hex');
  const files = [{ path, content, sha256, bytes: Buffer.byteLength(content) }], ref = { id: 'repo', revision: 1, content_hash: 'pinned-repository-files' };
  const config = (await liveRoleConfiguration(s, 'r')), bundle = { ...ref, source: { type: 'repository', commit: 'a'.repeat(40), paths: [path] }, files: files.map(({ content, ...f }) => f) };
  await seed(s, 'INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)', 'r', ref.id, 1, JSON.stringify(bundle.source), JSON.stringify(files), ref.content_hash, 'now');
  const managerDefaults = config.roles.find(r => r.role_id === 'manager').skill_refs.filter(sr => sr.slug === 'roadmap-decomposition');
  const configuration = {
    ...config,
    skills: [bundle],
    roles: config.roles.map(r => r.role_id === 'manager' ? { ...r, skill_refs: managerDefaults, skill_bundle_ref: ref, skill_bundle_refs: [ref] } : r),
  };
  const resolved = await resolve(s, { configuration }), root = await mkdtemp(join(tmpdir(), 'manager-repo-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const set = materializeSkillSet({ root, scope: projectSkillScope('r'), files: (await readSkillFiles(s, 'r', resolved.snapshot.skills)) });
  const { loadSkillsFromDir } = await import('../../../../runner/node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js');
  assert.deepEqual(loadSkillsFromDir({ dir: set.hostSkillsDir, source: 'user' }).skills.map(s => s.name).sort(), ['roadmap-decomposition', 'team']);
});

test('built-in ci-gates bundle explicitly supplies layered-ci-gates to Manager, Dev and Reviewer and can be combined with project skills (#1359)', async t => {
  const s = await fixture(t);
  for (const roleId of ['manager', 'dev', 'reviewer']) {
    const resolved = await resolveRole(s, 'r', roleId, 'development.issue');
    const paths = resolved.snapshot.skills.files.map(f => f.path);
    assert.ok(paths.includes('defaults/layered-ci-gates/SKILL.md'), `${roleId} includes layered-ci-gates`);
    assert.ok(paths.includes('defaults/layered-ci-gates/references/layers.md'), `${roleId} includes references`);
    const files = await readSkillFiles(s, 'r', resolved.snapshot.skills);
    assert.match(files.find(f => f.path === 'defaults/layered-ci-gates/references/report.md').content, /# Recommendation report/);
    assert.ok(files.some(f => f.path === 'defaults/layered-ci-gates/references/pr-flow.md' && f.content), `${roleId} can read the PR decision guide`);
  }
  assert.equal((await resolveRole(s, 'r', 'qa', 'development.issue')).snapshot.skills, null, 'QA stays clean by default');

  // Combining ci-gates + custom project bundle on Dev discovers both in native Pi with zero diagnostics.
  const ciInput = {
    id: 'ci-gates',
    origin: 'builtin',
    source: { type: 'library', origin: 'builtin', builtin_id: 'ci-gates', items: [{ skill_id: 'builtin:layered-ci-gates', version: 1 }] },
  };
  await saveConfiguration(s, 'r', {
    expected_revision: 0,
    skills: [ciInput, { ...source('Project CI conventions.'), id: 'dev-custom' }],
    roles: [{ role_id: 'dev', skill_bundle_refs: [{ id: 'ci-gates' }, { id: 'dev-custom' }] }],
  }, 'fixture');
  const bound = await resolveRole(s, 'r', 'dev', 'development.issue');
  const files = (await readSkillFiles(s, 'r', bound.snapshot.skills));
  assert.equal(files.find(f => f.path === 'project/notes.txt').content, 'Keep this relative reference.');
  const root = await mkdtemp(join(tmpdir(), 'ci-change-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { loadSkillsFromDir } = await import('../../../../runner/node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js');
  const set = materializeSkillSet({ root, scope: projectSkillScope('r'), files });
  const loaded = loadSkillsFromDir({ dir: set.hostSkillsDir, source: 'user' });
  assert.deepEqual(loaded.skills.map(s => s.name).sort(), ['layered-ci-gates', 'project']);
  assert.deepEqual(loaded.diagnostics ?? [], []);
});

test('configured custom skill bundles on non-QA roles coexist with trusted base-branch .agents/skills/ while QA stays excluded (#1359)', async t => {
  const s = await fixture(t);
  const config = await bindManagerWithPlanning(s, { ...source('Custom Dev conventions.'), id: 'dev-custom' });
  await saveConfiguration(s, 'r', {
    expected_revision: config.revision,
    roles: [
      { role_id: 'dev', skill_bundle_ref: { id: 'dev-custom' } },
      { role_id: 'reviewer', skill_bundle_ref: { id: 'dev-custom' } },
      { role_id: 'qa', skill_bundle_ref: { id: 'dev-custom' } },
    ],
  }, 'fixture');
  const repositorySkills = { sha: 'b'.repeat(40), files: { '.agents/skills/repo-ops/SKILL.md': '---\nname: repo-ops\ndescription: Trusted repo operations.\n---\nRun repo checks.' } };
  for (const roleId of ['dev', 'reviewer', 'manager']) {
    const resolved = await resolveRole(s, 'r', roleId, 'task.request', { repositorySkills });
    const paths = resolved.snapshot.skills.files.map(f => f.path);
    assert.ok(paths.includes('repository/repo-ops/SKILL.md'), `${roleId} must auto-overlay trusted .agents/skills/ alongside configured bundle`);
    assert.ok(paths.includes('project/SKILL.md'), `${roleId} must retain configured custom bundle`);
  }
  const qa = await resolveRole(s, 'r', 'qa', 'task.request', { repositorySkills });
  const qaPaths = qa.snapshot.skills.files.map(f => f.path);
  assert.ok(qaPaths.includes('SKILL.md'), 'QA retains explicit custom bundle');
  assert.ok(!qaPaths.some(p => p.includes('repo-ops')), 'QA (evaluator) must not auto-overlay repository .agents/skills/');
});

test('roleSkills reuses skill_bundle_revisions and role_snapshots across unrelated repo commits while creating a new revision when skill files change', async t => {
  const s = await fixture(t);
  const v1Files = { '.agents/skills/repo-ops/SKILL.md': '---\nname: repo-ops\ndescription: Ops v1.\n---\nRun checks v1.' };
  const v2Files = { '.agents/skills/repo-ops/SKILL.md': '---\nname: repo-ops\ndescription: Ops v2.\n---\nRun checks v2.' };

  const r1 = await resolveRole(s, 'r', 'manager', 'development.issue', { repositorySkills: { sha: '1'.repeat(40), files: v1Files } });
  const r2 = await resolveRole(s, 'r', 'manager', 'development.issue', { repositorySkills: { sha: '2'.repeat(40), files: v1Files } });
  const preview = await resolveRole(s, 'r', 'manager', 'development.issue', { persist: false, repositorySkills: { sha: '3'.repeat(40), files: v1Files } });

  assert.equal(r2.snapshot.skills.revision, r1.snapshot.skills.revision, 'unchanged .agents/skills across commits must reuse the same bundle revision');
  assert.equal(r2.snapshot.skills.content_hash, r1.snapshot.skills.content_hash);
  assert.equal(r2.id, r1.id, 'unchanged .agents/skills across commits must reuse the same role snapshot');
  assert.equal(preview.id, r1.id, 'preview and persisted resolution stay identical');
  assert.equal(copyGet(s, "SELECT count(*) n FROM skill_bundle_revisions WHERE repository_id='r' AND id='@role-skills/manager'").n, 1);
  assert.equal(copyGet(s, "SELECT count(*) n FROM role_snapshots WHERE repository_id='r' AND role='manager'").n, 1);

  const r3 = await resolveRole(s, 'r', 'manager', 'development.issue', { repositorySkills: { sha: '4'.repeat(40), files: v2Files } });
  assert.equal(r3.snapshot.skills.revision, r1.snapshot.skills.revision + 1, 'changed skill content must create a new revision');
  assert.notEqual(r3.id, r1.id);
  assert.equal(copyGet(s, "SELECT count(*) n FROM skill_bundle_revisions WHERE repository_id='r' AND id='@role-skills/manager'").n, 2);
  const storedSource = JSON.parse(copyGet(s, "SELECT source FROM skill_bundle_revisions WHERE repository_id='r' AND id='@role-skills/manager' AND revision=?", r3.snapshot.skills.revision).source);
  assert.equal(storedSource.repository.commit, '4'.repeat(40), 'stored revision row retains introducing commit SHA as metadata');
});
