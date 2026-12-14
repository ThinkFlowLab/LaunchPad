import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { roleConfiguration, resolveRole, saveConfiguration, liveRoleConfiguration, readSkillFiles } from '../../../../dist/roles/definition.js';
import { roleApi } from '../../../../dist/roles/api.js';
import {
  loadBuiltinBundles,
  defaultProjectRoleBundleIds,
  defaultProjectRoleSkillSlugs,
  defaultServiceRoleBundleIds,
  defaultServiceRoleSkillSlugs,
  projectBuiltinSkillPresets,
  serviceBuiltinSkills,
  detectBuiltinSkillUpgrades,
} from '../../../../dist/roles/builtin-bundles.js';
import { createConsoleSkill, updateConsoleSkill, syncBuiltinSkills, listSkills, deleteProjectSkill } from '../../../../dist/roles/skill-library.js';
import { listServiceRoles, managementAssistant, groupAssistant, serviceRole, updateServiceRole } from '../../../../dist/service-roles/roles.js';
import {
  parseStoredServiceSkillIds,
  resolveServiceRoleSkills,
  readSkill,
} from '../../../../dist/service-roles/skills.js';
import {
  ChannelServiceBindings,
} from '../../../../dist/channels/service-bindings.js';
import { ChannelEmployees } from '../../../../dist/channels/employees.js';
import { digest } from '../../../../dist/core/security.js';
import { normalizePermissions } from '../../../../dist/roles/permissions.js';
import { auditGet, copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';

async function baseStore(t) {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/bundles','o','a')");
  await seed(s,
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','https://fixture.invalid/v1','fixture',?,'now')",
    s.secrets.seal({ value: 'fixture' }, 'model:m'),
  );
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");
  return s;
}

const adminActor = { id: 'admin', role: 'super_admin', repositoryIds: ['r'] };

test('skills/bundles.json declares built-in quick-select presets and exact default direct skill bindings (#1359, #1541, #1555)', () => {
  const bundles = loadBuiltinBundles();
  const legacyProject = ['planning', 'ci-gates', 'dev-practices'];
  const repositoryPresets = ['repository-bootstrap', 'repository-development', 'repository-review'];
  assert.deepEqual(bundles.map(b => b.id), [...legacyProject, 'feishu-cards', 'public-board', ...repositoryPresets]);
  assert.deepEqual(projectBuiltinSkillPresets().map(p => p.id), [...legacyProject, ...repositoryPresets]);
  assert.deepEqual(defaultProjectRoleBundleIds('manager'), ['planning', 'ci-gates', 'repository-bootstrap', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('manager'), ['roadmap-decomposition', 'layered-ci-gates', 'repository-bootstrap', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('dev'), ['layered-ci-gates', 'test-driven-development', 'systematic-debugging', 'repository-development']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('reviewer'), ['layered-ci-gates', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('test'), ['test-driven-development', 'systematic-debugging', 'repository-development']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('ux'), []);
  assert.deepEqual(defaultProjectRoleSkillSlugs('qa'), []);
  assert.deepEqual(defaultServiceRoleBundleIds(managementAssistant), ['ci-gates', 'feishu-cards', 'public-board', 'repository-bootstrap']);
  assert.deepEqual(defaultServiceRoleSkillSlugs(managementAssistant), ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(defaultServiceRoleSkillSlugs(groupAssistant), ['feishu-cards']);
  assert.deepEqual(serviceBuiltinSkills().find(s => s.id === 'feishu-cards').channels, ['feishu']);
  assert.equal(serviceBuiltinSkills().find(s => s.id === 'public-board-customization').name, '公开看板定制');
});

test('direct role skill_refs work, enforce deletion protection, and reject conflicting slug versions with 400 skill_version_conflict (#1555)', async t => {
  const s = await baseStore(t);
  const v1 = await createConsoleSkill(s, 'r', {
    slug: 'deploy-flow',
    files: [{ path: 'SKILL.md', content: '---\nname: deploy-flow\ndescription: v1 deploy.\n---\nStep 1.' }],
  }, 'admin');
  const v2 = await createConsoleSkill(s, 'r', {
    slug: 'extra-check',
    files: [{ path: 'SKILL.md', content: '---\nname: extra-check\ndescription: Extra checks.\n---\nCheck logs.' }],
  }, 'admin');

  const updatedDeploy = await updateConsoleSkill(s, 'r', v1.skill.id, {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: '---\nname: deploy-flow\ndescription: v2 deploy.\n---\nStep 2.' }],
  }, 'admin');
  assert.equal(updatedDeploy.version.version, 2);

  // Direct binding with duplicate exact ref (deduped cleanly) + built-in skill.
  const ok = await saveConfiguration(s, 'r', {
    expected_revision: 0,
    roles: [{
      role_id: 'dev',
      skill_refs: [
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v2.skill.id, version: 1 },
        { skill_id: 'builtin:layered-ci-gates', version: 1 },
      ],
    }],
  }, 'admin');
  assert.deepEqual(
    ok.roles.find(r => r.role_id === 'dev').skill_refs.map(r => `${r.skill_id}@${r.version}`),
    [`${v1.skill.id}@1`, `${v2.skill.id}@1`, 'builtin:layered-ci-gates@1'],
  );
  assert.deepEqual(ok.skills, []);
  const devSnap = (await resolveRole(s, 'r', 'dev', 'task.request')).snapshot.skills;
  assert.ok(devSnap.files.some(f => f.path === 'project/deploy-flow/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'project/extra-check/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'defaults/layered-ci-gates/SKILL.md'));

  // Deletion protection rejects deleting a skill referenced directly in role.skill_refs.
  await assert.rejects(
    () => deleteProjectSkill(s, 'r', v1.skill.id, 2, 'admin'),
    err => err.status === 409 && err.code === 'skill_in_use',
  );

  // Conflicting versions of the same slug directly on the same role -> 400 skill_version_conflict.
  await assert.rejects(() => saveConfiguration(s, 'r', {
    expected_revision: ok.revision,
    roles: [{
      role_id: 'dev',
      skill_refs: [
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v1.skill.id, version: 2 },
      ],
    }],
  }, 'admin'), err => err.status === 400 && err.code === 'skill_version_conflict' && err.detail?.slug === 'deploy-flow');
});

test('follows_default auto-follows latest built-in skill versions while custom projects pin v1 in skill_refs and surface skill_upgrades (#1555)', async t => {
  const s = await baseStore(t);
  await seed(s, "INSERT INTO repositories VALUES('r2','fixture/custom','o','a')");
  await seed(s,
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m2','r2','https://fixture.invalid/v1','fixture',?,'now')",
    s.secrets.seal({ value: 'fixture' }, 'model:m2'),
  );
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r2','m2',1)");
  const customSaved = await saveConfiguration(s, 'r2', {
    expected_revision: 0,
    roles: [{ role_id: 'dev', responsibility: 'Custom developer responsibility.' }],
  }, 'admin');
  assert.equal(customSaved.follows_default, undefined);
  assert.equal(customSaved.skills.length, 0);
  assert.equal(
    customSaved.roles.find(r => r.role_id === 'dev').skill_refs.find(sr => sr.skill_id === 'builtin:test-driven-development').version,
    1,
  );

  const dir = await mkdtemp(join(tmpdir(), 'builtin-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'test-driven-development'), { recursive: true });
  await writeFile(
    join(dir, 'test-driven-development', 'SKILL.md'),
    '---\nname: test-driven-development\ndescription: Upgraded TDD workflow v2.\n---\n# TDD v2\nAlways write a failing test first.\n',
    'utf8',
  );
  const synced = await syncBuiltinSkills(s, { root: dir, imageTag: 'v2.0.0' });
  assert.equal(synced.updated, 1);

  // 1. follows_default project `r` automatically resolves v2 without any manual migration.
  const defaultCfg = (await liveRoleConfiguration(s, 'r'));
  assert.equal(defaultCfg.follows_default, true);
  assert.equal(
    defaultCfg.roles.find(r => r.role_id === 'dev').skill_refs.find(i => i.skill_id === 'builtin:test-driven-development').version,
    2,
  );
  const rView = await roleApi(s, adminActor, 'GET', new URL('http://local/api/repositories/r/roles'), {});
  assert.deepEqual(rView.skill_upgrades, []);

  // 2. Saved custom project `r2` stays pinned to v1 and reports an explicit skill_upgrades notice.
  const customCfg = (await liveRoleConfiguration(s, 'r2'));
  assert.equal(
    customCfg.roles.find(r => r.role_id === 'dev').skill_refs.find(i => i.skill_id === 'builtin:test-driven-development').version,
    1,
  );
  const upgrades = detectBuiltinSkillUpgrades(s, customCfg.roles);
  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].skill_id, 'builtin:test-driven-development');
  assert.equal(upgrades[0].pinned_version, 1);
  assert.equal(upgrades[0].latest_version, 2);
  assert.deepEqual(upgrades[0].role_ids, ['dev', 'test']);

  const r2View = await roleApi(s, { ...adminActor, repositoryIds: ['r2'] }, 'GET', new URL('http://local/api/repositories/r2/roles'), {});
  assert.equal(r2View.skill_upgrades.length, 1);

  // 3. One-click upgrade saves v2 cleanly and clears the upgrade notice.
  const upgradedRoles = customCfg.roles
    .filter(r => r.skill_refs.some(sr => sr.skill_id === 'builtin:test-driven-development'))
    .map(r => ({
      role_id: r.role_id,
      skill_refs: r.skill_refs.map(sr => sr.skill_id === 'builtin:test-driven-development'
        ? { skill_id: sr.skill_id, version: 2 }
        : { skill_id: sr.skill_id, version: sr.version }),
    }));
  await saveConfiguration(s, 'r2', { expected_revision: customCfg.revision, roles: upgradedRoles }, 'admin');
  const r2After = await roleApi(s, { ...adminActor, repositoryIds: ['r2'] }, 'GET', new URL('http://local/api/repositories/r2/roles'), {});
  assert.deepEqual(r2After.skill_upgrades, []);
  const devFiles = (await readSkillFiles(s, 'r2', (await resolveRole(s, 'r2', 'dev', 'task.request')).snapshot.skills));
  assert.match(devFiles.find(f => f.path === 'defaults/test-driven-development/SKILL.md').content, /# TDD v2/);
});

test('service roles configure direct skill_ids, accept legacy skill_bundle_ids, and filter Feishu-only skills on Web console turns (#1555)', async t => {
  const s = await baseStore(t);


  const webDefault = resolveServiceRoleSkills(s, null, managementAssistant, 'web');
  assert.deepEqual(webDefault.skillIds, ['layered-ci-gates', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(webDefault.skills.map(sk => sk.slug), webDefault.skillIds);
  assert.match(readSkill({ path: 'repository-bootstrap/scripts/scaffold.mjs' }, webDefault).content, /function main\(/);
  assert.match(readSkill({ path: 'repository-bootstrap/references/bootstrap-blueprint.yaml' }, webDefault).content, /authorize_publish:/);
  assert.match(readSkill({ path: 'repository-bootstrap/templates/node-ts/.github/workflows/checks.yml' }, webDefault).content, /merge_group/);

  const feishuDefault = resolveServiceRoleSkills(s, null, managementAssistant, 'feishu');
  assert.deepEqual(feishuDefault.skillIds, ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(feishuDefault.skills.map(sk => sk.slug), feishuDefault.skillIds);
  assert.match(readSkill({ path: 'feishu-cards/SKILL.md' }, feishuDefault).content, /feishu/i);
  assert.throws(() => readSkill({ path: 'feishu-cards/SKILL.md' }, webDefault), err => err.status === 400 && err.code === 'skill_file_not_found');

  const listBefore = await listServiceRoles(s);
  assert.ok(listBefore.skills.some(sk => sk.id === 'feishu-cards' && sk.channels?.includes('feishu')));
  const mgmt = serviceRole(s, managementAssistant);
  const updated = await updateServiceRole(s, 'admin', managementAssistant, { expected_revision: mgmt.revision, skill_ids: [] });
  assert.deepEqual(updated.skill_ids, []);
  assert.deepEqual(updated.effective_skill_ids, []);
  const rowEmpty = serviceRole(s, managementAssistant);
  const webEmpty = resolveServiceRoleSkills(s, parseStoredServiceSkillIds(rowEmpty.skill_ids, rowEmpty.skill_bundle_ids), managementAssistant, 'web');
  assert.deepEqual(webEmpty.skills, []);

  await assert.rejects(updateServiceRole(s, 'admin', managementAssistant, {
    expected_revision: updated.revision,
    skill_ids: ['non-existent-skill'],
  }), err => err.status === 400 && err.code === 'skill_not_found');

  // Legacy skill_bundle_ids input expands seamlessly into direct skill_ids.
  const viaLegacy = await updateServiceRole(s, 'admin', managementAssistant, {
    expected_revision: updated.revision,
    skill_bundle_ids: ['dev-practices'],
  });
  assert.deepEqual(viaLegacy.skill_ids, ['test-driven-development', 'systematic-debugging']);

  const restored = await updateServiceRole(s, 'admin', managementAssistant, { expected_revision: viaLegacy.revision, skill_ids: null });
  assert.equal(restored.skill_ids, null);
  assert.deepEqual(restored.effective_skill_ids, ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
});

test('legacy repository-assistant binding keeps default feishu-cards and conflicting inline bundle paths are rejected (#1359, #1555)', async t => {
  const s = await baseStore(t);

  // 1. Untouched pre-#1249 group binding carrying legacy `repository-assistant` service_role_id with NULL skill_ids.
  assert.deepEqual(defaultServiceRoleSkillSlugs('repository-assistant'), ['feishu-cards']);
  const legacyGroupSkills = resolveServiceRoleSkills(s, null, 'repository-assistant', 'feishu');
  assert.deepEqual(legacyGroupSkills.skillIds, ['feishu-cards']);
  assert.deepEqual(legacyGroupSkills.skills.map(sk => sk.slug), ['feishu-cards']);
  assert.ok(legacyGroupSkills.files.some(f => f.path === 'feishu-cards/SKILL.md'));
  assert.ok(!legacyGroupSkills.files.some(f => f.path.endsWith('LICENSE')));

  // 2. Two bound legacy inline bundles with conflicting content at the same path (`SKILL.md`) are rejected at save time.
  const cfg = (await liveRoleConfiguration(s, 'r'));
  await assert.rejects(
    () => saveConfiguration(s, 'r', {
      expected_revision: cfg.revision,
      skills: [
        { id: 'legacy-a', source: { type: 'inline', files: [{ path: 'SKILL.md', content: '# Bundle A\n' }] } },
        { id: 'legacy-b', source: { type: 'inline', files: [{ path: 'SKILL.md', content: '# Bundle B\n' }] } },
      ],
      roles: [{ role_id: 'dev', skill_bundle_refs: [{ id: 'legacy-a' }, { id: 'legacy-b' }] }],
    }, 'admin'),
    err => err?.status === 400 && err?.code === 'skill_version_conflict',
  );
});
