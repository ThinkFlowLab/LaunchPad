import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { goRolePage, openRoleFormAdvanced } from '../helpers/open-role-advanced.mjs';
import { consoleSave, compareWithServer } from '../helpers/console-save.mjs';
import { RuleService } from '../../../dist/rules/service.js';
import { syncBuiltinSkills } from '../../../dist/roles/skill-library.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Skill Library CRUD/import, legacy ?view=skills redirect, direct role skill_refs with presets & upgrades, and management assistant skills work end-to-end (#1359, #1555)', async ({ page }) => {
  test.setTimeout(120000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const upgradeDir = await mkdtemp(join(tmpdir(), 'e2e-skill-upgrade-'));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    const rules = new RuleService(h.store);
    rules.cache('101', 'c'.repeat(40), {
      '.agents/skills/repo-ops/SKILL.md': '---\nname: repo-ops\ndescription: Repository operations checklist.\n---\n# Repo Ops\nRun smoke checks.',
      '.agents/skills/repo-ops/references/runbook.md': 'Verify healthz endpoint.',
    });

    // Save a custom role config first so built-in skill_refs are pinned at v1.
    const seeded = await admin('/api/repositories/101/roles', 'PUT', {
      expected_revision: 0,
      roles: [{ role_id: 'dev', responsibility: 'Custom dev note.' }],
    });
    expect(seeded.status).toBe(200);
    expect(seeded.value.configuration.skills).toEqual([]);

    // Mint v2 of built-in `test-driven-development` so upgrade notice triggers on overview & dev role.
    await mkdir(join(upgradeDir, 'test-driven-development'), { recursive: true });
    await writeFile(
      join(upgradeDir, 'test-driven-development', 'SKILL.md'),
      '---\nname: test-driven-development\ndescription: Upgraded TDD workflow v2.\n---\n# TDD v2\nWrite failing test first.\n',
      'utf8',
    );
    await syncBuiltinSkills(h.store, { root: upgradeDir, imageTag: 'v2.0.0' });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/roles');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // 1. Roles Overview: no 技能包目录 nav link; shows built-in skill upgrade banner with one-click upgrade + tab 技能.
    await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('roles-tab-library')).toBeVisible();
    await expect(page.getByTestId('role-skills-link')).toHaveCount(0);
    await expect(page.getByTestId('overview-skill-upgrades')).toContainText('test-driven-development');
    await expect(page.getByTestId('upgrade-all-builtin-skills')).toBeVisible();

    // Legacy ?view=skills URL redirects cleanly to ?tab=library without 404.
    await page.evaluate(() => { location.hash = '#/projects/101/roles?view=skills'; });
    const lib = page.getByTestId('skill-library-workspace');
    await expect(lib).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(/tab=library$/);
    await expect(lib).toContainText('test-driven-development');
    await expect(lib).toContainText('roadmap-decomposition');
    await expect(lib).toContainText('project-cognition');
    await expect(lib).toContainText('issue-feature-review');

    // 2. Skill Library (?view=library): create console skill v1, edit to v2, switch back to v1, import from repo cache.
    await page.getByTestId('create-console-skill-btn').click();
    await lib.getByLabel('Skill slug', { exact: true }).fill('release-notes');
    await lib.getByLabel('文件内容 1', { exact: true }).fill('---\nname: release-notes\ndescription: Release notes checklist.\n---\n# Release Notes v1\nList breaking changes.');
    await page.getByTestId('submit-create-skill').click();
    await expect(lib).toContainText('已创建控制台 Skill「release-notes」（v1）');

    await page.getByTestId('edit-console-skill-btn').click();
    await lib.getByLabel('编辑文件内容 1', { exact: true }).fill('---\nname: release-notes\ndescription: Release notes checklist v2.\n---\n# Release Notes v2\nInclude migration guide.');
    await page.getByTestId('save-console-skill-edit').click();
    await expect(lib).toContainText('已发布 release-notes v2');
    await expect(lib.locator('.skill-file-preview')).toContainText('Release Notes v2');
    await lib.getByLabel('查看技能版本', { exact: true }).selectOption('1');
    await expect(lib.locator('.skill-file-preview')).toContainText('Release Notes v1');

    await page.getByTestId('import-repo-skill-btn').click();
    await page.getByTestId('import-all-cached-skills').click();
    await expect(lib).toContainText('已扫描 1 个仓库 Skill');
    await expect(lib).toContainText('repo-ops');

    // 3. One-click upgrade all built-in skills directly from Roles Overview.
    await goRolePage(page);
    await page.getByTestId('upgrade-all-builtin-skills').click();
    await expect(page.getByTestId('overview-skill-upgrades')).toHaveCount(0);

    // 4. Role Editor (/roles/dev): direct Skill checkboxes, quick-select presets, version picker, effective preview, no removed dropdowns.
    await goRolePage(page, { role: 'Dev' });
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('运行环境', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('输出结果', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型 API', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型支持工具调用', { exact: true })).toHaveCount(0);

    const roleSkills = page.getByTestId('role-skills');
    await expect(roleSkills).toBeVisible();
    await expect(roleSkills.locator('input[data-skill-id="builtin:test-driven-development"]')).toBeChecked();
    await expect(roleSkills.locator('select[data-skill-version-select="builtin:test-driven-development"]')).toHaveValue('2');
    await expect(roleSkills.locator('input[data-skill-id="builtin:layered-ci-gates"]')).toBeChecked();

    // Quick-select preset ("规划与拆分") ticks roadmap-decomposition in one click, and new cognition/review presets are visible.
    const presetBar = page.getByTestId('role-skill-presets');
    await expect(presetBar.locator('button[data-skill-preset="project-cognition"]')).toBeVisible();
    await expect(presetBar.locator('button[data-skill-preset="issue-review"]')).toBeVisible();
    await expect(presetBar.locator('button[data-skill-preset="scenario-acceptance"]')).toBeVisible();
    await presetBar.locator('button[data-skill-preset="planning"]').click();
    await expect(roleSkills.locator('input[data-skill-id="builtin:roadmap-decomposition"]')).toBeChecked();

    // Directly tick our console skill `release-notes` and pin version 1.
    const consoleSkillId = 'console:101:release-notes';
    await roleSkills.locator(`input[data-skill-id="${consoleSkillId}"]`).check();
    await roleSkills.locator(`select[data-skill-version-select="${consoleSkillId}"]`).selectOption('1');
    await expect(page.getByTestId('role-effective-skills')).toContainText('release-notes');
    await expect(page.getByTestId('role-effective-skills')).toContainText('v1');
    await expect(page.getByTestId('role-effective-skills')).toContainText('.agents/skills/repo-ops');

    await consoleSave(page).click();
    await expect(page.locator('.flash')).toContainText('角色配置已保存');
    const afterSave = (await admin('/api/repositories/101/roles')).value;
    expect(afterSave.skill_upgrades).toEqual([]);
    const devSaved = afterSave.configuration.roles.find(r => r.role_id === 'dev');
    expect(devSaved.skill_refs.map(ref => `${ref.skill_id}@${ref.version}`)).toEqual(expect.arrayContaining([
      'builtin:layered-ci-gates@1',
      'builtin:test-driven-development@2',
      'builtin:roadmap-decomposition@1',
      `${consoleSkillId}@1`,
    ]));

    // Deletion protection on directly bound console skill.
    await goRolePage(page, { view: 'library' });
    await lib.locator(`button[data-skill-id="${consoleSkillId}"]`).click();
    await page.getByTestId('delete-project-skill-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(lib.getByRole('alert')).toContainText('仍被当前角色配置引用');

    // Mobile 390px viewport overflow check across library and role direct skill picker.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await goRolePage(page, { role: 'Dev' });
    await openRoleFormAdvanced(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 5. Global Management Assistant settings: direct service skills (`skill_ids`), zero bundle jargon.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { location.hash = '#/settings/management-assistant'; });
    const mgmtSkills = page.getByTestId('service-role-skills');
    await expect(mgmtSkills).toBeVisible({ timeout: 15000 });
    await expect(mgmtSkills.locator('input[data-skill-id="layered-ci-gates"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="feishu-cards"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="public-board-customization"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="public-board-design"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="launchpad-tools"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="merge-digest"]')).toBeChecked();
    await expect(mgmtSkills.locator('input[data-skill-id="project-cognition"]')).toBeChecked();
    await mgmtSkills.locator('input[data-skill-id="feishu-cards"]').uncheck();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.locator('main')).toContainText('已保存');
    const srAfter = (await admin('/api/service-roles')).value;
    expect(srAfter.service_roles[0].skill_ids).toEqual(['layered-ci-gates', 'public-board-customization', 'public-board-design', 'launchpad-tools', 'merge-digest', 'project-cognition']);

    // Mobile 390px overflow check on management assistant skills.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    await rm(upgradeDir, { recursive: true, force: true });
    await h.stop();
  }
});

test('a direct role skill draft survives a version conflict, while permission loss clears private draft state', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/roles/dev');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByTestId('role-form')).toBeVisible();
    await openRoleFormAdvanced(page);

    const tddBox = page.getByTestId('role-skills').locator('input[data-skill-id="builtin:test-driven-development"]');
    await expect(tddBox).toBeChecked();
    await tddBox.uncheck();

    const before = (await admin('/api/repositories/101/roles')).value;
    await admin('/api/repositories/101/roles', 'PUT', {
      expected_revision: before.revision,
      roles: [{ role_id: 'reviewer', responsibility: 'Concurrent reviewer edit.' }],
    });
    await consoleSave(page).click();
    await expect(page.getByRole('alert').filter({ hasText: '角色配置已被别人修改' })).toBeVisible();
    await expect(tddBox).not.toBeChecked();

    await page.route('**/api/repositories/101/roles', route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"forbidden"}' }));
    await compareWithServer(page);
    await expect(page.locator('#project-page')).toContainText('已清空本页草稿');
    await expect(page.getByTestId('role-skills')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
