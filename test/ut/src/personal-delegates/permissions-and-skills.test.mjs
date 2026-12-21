import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  createPersonalSkill,
  deletePersonalSkill,
  getPersonalSkill,
  listPersonalSkills,
  listPersonalSkillVersions,
  listSkills,
  readPersonalSkillBundle,
  updatePersonalSkill,
} from '../../../../dist/roles/skill-library.js';
import {
  ensurePersonalSkillScope,
  materializeSkillSet,
  personalSkillScope,
} from '../../../../dist/roles/skill-store.js';
import {
  evaluatePersonalGitHubPermission,
  listPersonalGitHubPermissions,
  savePersonalGitHubPermissions,
} from '../../../../dist/personal-delegates/permissions.js';

const sampleSkill = (name = 'My Review Rubric', body = 'Check invariants.') => ([
  {
    path: 'SKILL.md',
    content: `---\nname: ${name}\ndescription: Personal codeowner rubric\n---\n\n# ${name}\n\n${body}\n`,
  },
]);

test('personal skills are strictly isolated per owner principal, invisible to project skill lists, and mount under personal/<principal>', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 5));
  t.after(() => store.close());
  const skillRoot = mkdtempSync(join(tmpdir(), 'ut-personal-skills-'));
  t.after(() => rmSync(skillRoot, { recursive: true, force: true }));

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','Work App','github_app','1001',?,'2026-12-21T00:00:00Z')",
    store.secrets.seal({ private_key: 'k' }, 'account:acc-1'));
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/widget','5000','acc-1')");

  // Alice creates a personal skill (v1) and updates it (v2).
  const created = await createPersonalSkill(store, 'p-alice', {
    slug: 'codeowner-check',
    files: sampleSkill('Alice Rubric', 'Step 1'),
  }, 'p-alice');
  assert.equal(created.skill.id, 'personal:p-alice:codeowner-check');
  assert.equal(created.skill.scope_kind, 'personal');
  assert.equal(created.skill.origin, 'personal');
  assert.equal(created.skill.owner_principal_id, 'p-alice');
  assert.equal(created.skill.can_edit, true);
  assert.equal(created.version.version, 1);

  const updated = await updatePersonalSkill(store, 'p-alice', 'codeowner-check', {
    expected_version: 1,
    files: sampleSkill('Alice Rubric v2', 'Step 2'),
  }, 'p-alice');
  assert.equal(updated.version.version, 2);
  assert.equal((await listPersonalSkillVersions(store, 'p-alice', 'codeowner-check')).versions.length, 2);

  // Strict isolation: Bob sees zero of Alice's skills and cannot read/update/delete by slug or full ID.
  assert.equal((await listPersonalSkills(store, 'p-bob')).skills.length, 0);
  await assert.rejects(() => getPersonalSkill(store, 'p-bob', 'codeowner-check'), err => err.code === 'skill_not_found');
  await assert.rejects(() => getPersonalSkill(store, 'p-bob', created.skill.id), err => err.code === 'skill_not_found');
  await assert.rejects(() => updatePersonalSkill(store, 'p-bob', created.skill.id, { expected_version: 2, files: sampleSkill() }, 'p-bob'), err => err.code === 'skill_not_found');
  await assert.rejects(() => deletePersonalSkill(store, 'p-bob', created.skill.id, 2, 'p-bob'), err => err.code === 'skill_not_found');

  // Project skill listing NEVER leaks personal skills.
  const projSkills = await listSkills(store, 'repo-1', { include_builtin: true });
  assert.equal(projSkills.skills.some(s => s.scope_kind === 'personal'), false);

  // Materialize into isolated personal/<principal_id>/sets/<hash> directory.
  const bundle = await readPersonalSkillBundle(store, 'p-alice', ['codeowner-check']);
  assert.equal(bundle.versions.length, 1);
  assert.equal(bundle.versions[0].version, 2);
  ensurePersonalSkillScope(skillRoot, 'p-alice');
  const mat = materializeSkillSet({ root: skillRoot, scope: personalSkillScope('p-alice'), files: bundle.files });
  assert.ok(mat);
  assert.equal(mat.scope, 'personal/p-alice');
  assert.equal(existsSync(join(mat.hostSkillsDir, 'codeowner-check', 'SKILL.md')), true);

  // Deleting a personal skill in use by an owner's delegate is rejected with 409 skill_in_use.
  await store.pg.sql`
    INSERT INTO personal_delegates(id, owner_principal_id, name, skill_ids)
    VALUES ('pd-1', 'p-alice', 'My Delegate', ${store.pg.sql.json([created.skill.id])})
  `;
  await assert.rejects(() => deletePersonalSkill(store, 'p-alice', 'codeowner-check', 2, 'p-alice'), err => err.code === 'skill_in_use');
  await store.pg.sql`DELETE FROM personal_delegates WHERE id = 'pd-1'`;
  const del = await deletePersonalSkill(store, 'p-alice', 'codeowner-check', 2, 'p-alice');
  assert.equal(del.deleted, true);
  assert.equal((await listPersonalSkills(store, 'p-alice')).skills.length, 0);
});

test('channel-agnostic source personal_github_permissions enforces default deny, repo override, custom label allowlist, and forbids autonomous merge', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 6));
  t.after(() => store.close());

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','Work App','github_app','1001',?,'2026-12-21T00:00:00Z')",
    store.secrets.seal({ private_key: 'k' }, 'account:acc-1'));
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/a','5000','acc-1')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-2','acme/b','5000','acc-1')");

  // 1. Default deny when nothing is configured.
  const def = await evaluatePersonalGitHubPermission(store, {
    principalId: 'p-alice',
    accountId: 'acc-1',
    repositoryId: 'repo-1',
    capability: 'pr.review.approve',
    triggerMode: 'autonomous',
  });
  assert.equal(def.allowed, false);
  assert.equal(def.reason, 'personal_capability_disabled');

  // 2. pr.merge with autonomous is rejected at validation AND DB constraint level.
  await assert.rejects(
    () => savePersonalGitHubPermissions(store, 'p-alice', [{
      account_id: 'acc-1',
      capability: 'pr.merge',
      grant_mode: 'autonomous',
    }], 'p-alice'),
    err => err.code === 'personal_merge_autonomous_forbidden',
  );
  await assert.rejects(
    () => store.pg.sql`
      INSERT INTO personal_github_permissions(id,principal_id,account_id,repository_id,capability,grant_mode)
      VALUES ('pgp-bad','p-alice','acc-1',NULL,'pr.merge','autonomous')
    `,
  );

  // 3. Save app-level defaults + per-repo overrides (custom label allowlist, zero hardcoded label names).
  await savePersonalGitHubPermissions(store, 'p-alice', [
    { account_id: 'acc-1', repository_id: null, capability: 'pr.review.approve', grant_mode: 'autonomous' },
    { account_id: 'acc-1', repository_id: 'repo-2', capability: 'pr.review.approve', grant_mode: 'disabled' },
    { account_id: 'acc-1', repository_id: 'repo-1', capability: 'pr.label.write', grant_mode: 'autonomous', constraints: { label_allowlist: ['ready-for-l2', 'reviewed'] } },
    { account_id: 'acc-1', repository_id: null, capability: 'pr.merge', grant_mode: 'interactive' },
  ], 'p-alice');

  const all = await listPersonalGitHubPermissions(store, 'p-alice', { accountId: 'acc-1' });
  assert.equal(all.length, 4);

  // App default autonomous approve allows both autonomous & interactive on repo-1, overridden to disabled on repo-2.
  assert.equal((await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.review.approve', triggerMode: 'autonomous' })).allowed, true);
  assert.equal((await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.review.approve', triggerMode: 'interactive' })).allowed, true);
  assert.equal((await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-2', capability: 'pr.review.approve', triggerMode: 'autonomous' })).allowed, false);

  // Label allowlist permits configured custom labels (case-insensitive) and rejects others.
  assert.equal((await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.label.write', triggerMode: 'autonomous', labels: ['READY-FOR-L2'] })).allowed, true);
  const badLabel = await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.label.write', triggerMode: 'autonomous', labels: ['other-label'] });
  assert.equal(badLabel.allowed, false);
  assert.equal(badLabel.reason, 'personal_label_not_allowlisted');

  // pr.merge interactive succeeds for interactive triggers, refused for autonomous triggers.
  assert.equal((await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.merge', triggerMode: 'interactive' })).allowed, true);
  const autoMerge = await evaluatePersonalGitHubPermission(store, { principalId: 'p-alice', accountId: 'acc-1', repositoryId: 'repo-1', capability: 'pr.merge', triggerMode: 'autonomous' });
  assert.equal(autoMerge.allowed, false);
  assert.equal(autoMerge.reason, 'personal_merge_autonomous_forbidden');
});
