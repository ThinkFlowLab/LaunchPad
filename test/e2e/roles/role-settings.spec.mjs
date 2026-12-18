import { test, expect } from '@playwright/test';
import { promptEditor } from '../helpers/prompt-editor.mjs';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed, seedRoleHead } from '../../fixtures/store.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { openRoleAdvanced, goRolePage, openRoleFormAdvanced } from '../helpers/open-role-advanced.mjs';
import { consoleSave, compareWithServer, confirmDiscard, consoleSaveStatus } from '../helpers/console-save.mjs';
import { rmSync } from 'node:fs';
import { RuleService } from '../../../dist/rules/service.js';

test('角色概览和详情通过表单保存模型、提示词、预算、技能和阶段，保留草稿并拒绝过期保存', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Coding model', api_url: 'http://127.0.0.1:9/v1/responses', api_key: testPassword() })).value.model;
    await page.goto(h.admin + '/#/projects/101/roles');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    // Role configuration belongs under AI 团队 → 角色池, with a direct back link and no 项目设置类别 bar.
    await expect(page.locator('#console-sidebar .ai-toggle')).toHaveText('AI 团队');
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('角色池');
    await expect(page.getByRole('navigation', { name: '项目设置类别' })).toHaveCount(0);
    await expect(page.getByTestId('roles-back-to-pool')).toHaveAttribute('href', '#/projects/101/ai/roles');
    await expect(page.locator('[data-role-version]').first()).toHaveText('正在使用默认配置，内置默认更新时自动跟随。');
    await openRoleAdvanced(page);
    await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible();
    await expect(page.locator('textarea[name=role_configuration]')).toHaveCount(0);
    await expect(page.getByText('工作类型：开关、写入与设置', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('roles-tab-library')).toBeVisible();
    await expect(page.getByRole('link', { name: '技能包目录', exact: true })).toHaveCount(0);
    await goRolePage(page, { role: 'dev' });
    await expect(page).toHaveURL(/\/roles\/dev$/);
    await page.getByLabel('dev Agent 后端', { exact: true }).selectOption('codex');
    await page.getByLabel('dev 模型', { exact: true }).selectOption(model.id);
    await (await promptEditor(page, '角色提示词')).fill('先读复现，再修改代码并验证。');
    await expect(page.getByLabel('系统提示词', { exact: true })).toHaveAttribute('readonly', '');
    await expect(page.getByText('查看固定职责与任务记录规则', { exact: true })).toHaveCount(0);
    await expect(page.getByText('能力策略', { exact: true })).toHaveCount(0);
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('dev 使用虚拟电脑权限', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('dev 使用任务浏览器权限', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('运行环境', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('输出结果', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型 API', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型支持工具调用', { exact: true })).toHaveCount(0);
    await page.getByLabel('dev 项目任务与协作权限', { exact: true }).selectOption('write');
    await page.getByLabel('dev 指派其他角色权限', { exact: true }).selectOption('deny');
    await page.getByLabel('预算方式', { exact: true }).selectOption('custom');
    await expect(page.getByText('留空项沿用任务与模型默认上限', { exact: false })).toBeVisible();
    await page.getByLabel('单次运行最多模型轮数', { exact: true }).fill('200');
    await page.getByLabel('单次输出最多 token', { exact: true }).fill('32768');
    await goRolePage(page, { role: 'test' });
    await goRolePage(page, { role: 'dev' });
    await expect(page.getByLabel('角色提示词', { exact: true })).toHaveValue('先读复现，再修改代码并验证。');
    await expect(page.getByLabel('dev 模型', { exact: true })).toHaveValue(model.id);
    await consoleSave(page).click();
    // The first save leaves the defaults (#1068).
    await expect(page.locator('.flash')).toHaveText('角色配置已保存为自定义配置，不再跟随内置默认。新任务使用新配置；收回权限会阻止后续调用');
    let saved = (await admin('/api/repositories/101/roles')).value.configuration, dev = saved.roles.find(role => role.role_id === 'dev');
    expect(dev.persona_prompt).toBe('先读复现，再修改代码并验证。'); expect(dev.model_profile_ref.model_id).toBe(model.id);
    expect(dev.permissions).toMatchObject({ project_tasks: 'write', delegation: 'deny' });
    expect(dev.permissions.computer).toBeUndefined();
    expect(dev.permissions.browser).toBeUndefined();
    expect(dev.capability_policy_ref).toBeUndefined();
    expect(dev.budget_policy_ref).toMatchObject({ id: 'bounded', max_turns: 200, max_output_tokens: 32768 });
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('预算方式', { exact: true })).toHaveValue('custom');
    await expect(page.locator('input[name=max_cost]')).toHaveCount(0);
    await expect(page.getByText('任务累计金额上限（留空不设置）', { exact: true })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.getByLabel('预算方式', { exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByLabel('单次运行最多模型轮数', { exact: true })).toHaveValue('200');
      await expect(page.getByLabel('单次输出最多 token', { exact: true })).toHaveValue('32768');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByLabel('任务累计秒数', { exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByLabel('任务累计秒数', { exact: true })).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await goRolePage(page, { view: 'library' });
    await page.getByTestId('create-console-skill-btn').click();
    const lib = page.getByTestId('skill-library-workspace');
    await lib.getByLabel('Skill slug', { exact: true }).fill('test-evidence');
    await lib.getByLabel('文件内容 1', { exact: true }).fill('---\nname: test-evidence\ndescription: Record test evidence.\n---\n记录测试证据。');
    await page.getByTestId('submit-create-skill').click();
    await expect(lib).toContainText('已创建控制台 Skill「test-evidence」（v1）');
    await goRolePage(page, { role: 'dev' });
    await openRoleFormAdvanced(page);
    await page.getByTestId('role-skills').locator('input[data-skill-id="console:101:test-evidence"]').check();
    await goRolePage(page);
    await expect(page.getByRole('button', { name: '添加阶段', exact: true })).toHaveCount(0);
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    saved = (await admin('/api/repositories/101/roles')).value.configuration;
    expect(saved.roles.find(role => role.role_id === 'dev').skill_refs.map(ref => ref.skill_id)).toContain('console:101:test-evidence');
    await page.reload(); await expect(page.locator('.role-stage')).toHaveCount(0);
    await goRolePage(page, { role: 'dev' });
    await page.getByLabel('职责', { exact: true }).fill('保留这份未保存的职责。');
    await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 2, enabled: false, roles: [] });
    await consoleSave(page).click();
    await expect(page.getByRole('alert').filter({ hasText: '角色配置已被别人修改' })).toBeVisible();
    await expect(page.getByLabel('职责', { exact: true })).toHaveValue('保留这份未保存的职责。');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByLabel('dev 项目任务与协作权限', { exact: true })).toHaveValue('write');
    await expect(page.getByLabel('dev 指派其他角色权限', { exact: true })).toHaveValue('deny');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await goRolePage(page);
    await expect(page.getByRole('table', { name: '角色解析结果' })).toBeVisible();
    await expect(page.locator('[data-role-version]')).toHaveText(`有未保存的更改`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('新增角色、删除内置角色并重载，只有 Manager 和 QA 两个必需角色不可删除', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/roles');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await openRoleAdvanced(page);
    await page.getByLabel('新角色标识', { exact: true }).fill('security');
    await page.getByRole('button', { name: '添加角色', exact: true }).click();
    await goRolePage(page, { role: 'security' });
    await (await promptEditor(page, '角色提示词')).fill('检查输入边界并记录证据。');
    await openRoleFormAdvanced(page);
    await page.getByLabel('security Agent 后端', { exact: true }).selectOption('icode');
    await page.getByLabel('security 项目任务与协作权限', { exact: true }).selectOption('read');
    await consoleSave(page).click();
    // The first save leaves the defaults (#1068).
    await expect(page.locator('.flash')).toHaveText('角色配置已保存为自定义配置，不再跟随内置默认。新任务使用新配置；收回权限会阻止后续调用');
    for (const name of ['Manager', 'Independent QA']) {
      await goRolePage(page, { role: name });
      await openRoleFormAdvanced(page);
      await expect(page.getByRole('button', { name: '删除这个角色', exact: true })).toHaveCount(0);
    }
    await expect(page.getByTestId('role-list-coordinator')).toHaveCount(0);
    await goRolePage(page, { role: 'Reviewer' });
    await openRoleFormAdvanced(page);
    await page.getByRole('button', { name: '删除这个角色', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除角色', exact: true }).click();
    await expect(page.getByTestId('role-list-reviewer')).toHaveCount(0);
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    await page.reload();
    await goRolePage(page);
    await expect(page.getByTestId('role-list-reviewer')).toHaveCount(0);
    await page.getByTestId('role-list-security').click();
    await expect(page.getByLabel('角色提示词', { exact: true })).toHaveValue('检查输入边界并记录证据。');
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('security 项目任务与协作权限', { exact: true })).toHaveValue('read');
    await page.getByRole('button', { name: '删除这个角色', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除角色', exact: true }).click();
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(3);
    const roles = (await admin('/api/repositories/101/roles')).value.configuration.roles.map(role => role.role_id);
    expect(roles).not.toContain('reviewer'); expect(roles).not.toContain('security');
  } finally { await h.stop(); }
});


test('旧权限明确显示原动作，保存其他字段保留授权，选择新等级才迁移',async({page})=>{
  test.setTimeout(90000);
  const h=await harness(undefined,undefined,store=>({engine:new TaskEngine(store,{call:async()=>null})}));
  try{
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    await admin('/api/repositories/101/roles','PUT',{expected_revision:0,enabled:true,roles:[]});
    const [head]=await h.store.pg.sql`SELECT config FROM role_config_heads WHERE repository_id='101'`;
    const config=JSON.parse(head.config);
    config.roles.find(r=>r.role_id==='dev').permissions={repository:'read',commands:'deny',github:'none',issues:'allow',pull_request:'deny',submission:'deny'};
    const raw=JSON.stringify(config);await seedRoleHead(h.store,'101',config);
    await page.goto(h.admin+'/#/projects/101/roles/dev');
    await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await expect(page.getByTestId('role-form')).toBeVisible();
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('dev 使用虚拟电脑权限',{exact:true})).toHaveCount(0);
    const issues=page.getByLabel('dev Issue权限',{exact:true});
    await expect(issues).toHaveValue('custom');
    await expect(page.locator('.role-permissions')).toContainText('旧配置保留的能力：创建');
    const [unchanged]=await h.store.pg.sql`SELECT config FROM role_config_heads WHERE repository_id='101'`;
    expect(unchanged.config).toBe(raw);
    await page.getByLabel('职责',{exact:true}).fill('保留旧授权');
    await consoleSave(page).click();
    await expect.poll(async()=>(await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    let saved=(await admin('/api/repositories/101/roles')).value.configuration.roles.find(r=>r.role_id==='dev').permissions;
    expect(saved.computer).toBeUndefined();expect(saved.legacy_issues_create).toBe('allow');expect(saved.legacy_issues_read).toBe('deny');expect(saved.legacy_issues_reply).toBe('deny');
    // Revision 2 can be readable while the save response is still replacing the form.
    await expect(consoleSaveStatus(page)).toHaveText('已保存');
    await openRoleFormAdvanced(page);
    await issues.selectOption('read');
    await consoleSave(page).click();
    await expect.poll(async()=>(await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(3);
    saved=(await admin('/api/repositories/101/roles')).value.configuration.roles.find(r=>r.role_id==='dev').permissions;
    expect(saved.github_issues).toBe('read');expect(saved.legacy_repository).toBeUndefined();expect(saved.legacy_issues_create).toBeUndefined();
  }finally{await h.stop();}
});

test('GitHub 写入是一个档位：Manager 默认可合并，其他内置角色只读；选择档位后各资源只保留读取（#1540）', async ({ page, browser }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/roles/manager');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await openRoleFormAdvanced(page);
    const box = page.locator('.role-permissions'), tier = page.getByRole('group', { name: 'manager GitHub 写入', exact: true });
    // The built-in Manager wrote every resource: it reads as merge, and its saved writes are shown as counting through the tier.
    await expect(tier.getByLabel('可合并', { exact: true })).toBeChecked();
    await expect(tier.locator('.automation-ladder-title')).toHaveText(['只读', '可评论', '可提 Issue', '可开 PR', '可合并']);
    for (const label of ['Issue', 'Pull Request', 'Contents', 'Actions'])
      await expect(page.getByLabel('manager ' + label + '权限', { exact: true })).toHaveValue('write');
    await expect(box).toContainText('这个角色的档位是按旧的逐项读写推算的');
    await expect(box).toContainText('查看工作流运行、job、日志并下载构建产物到任务工作区。');
    await expect(box).toContainText('默认仅 Manager 可写');
    await expect(box).toContainText('不需要这里的写入档位');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await tier.evaluate(node => { node.scrollIntoView({ block: 'center' }); });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (width === 390) {
        const heights = await tier.locator('.automation-ladder-input').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
        expect(heights.every(height => height >= 44)).toBe(true);
      }
    }
    // Coarse-pointer touch devices (768px tablet & 390px phone) keep >= 44px hit targets on both compact and standard segmented controls.
    const touchCtx = await browser.newContext({ hasTouch: true, locale: 'zh-CN', viewport: { width: 768, height: 1024 } });
    try {
      const touchPage = await touchCtx.newPage();
      await touchPage.goto(h.admin + '/#/projects/101/basic');
      await touchPage.getByLabel('用户名', { exact: true }).fill('administrator');
      await touchPage.getByLabel('密码', { exact: true }).fill(password);
      await touchPage.getByRole('button', { name: '登录', exact: true }).click();
      await expect(touchPage.locator('.project-ceiling-choices')).toBeVisible();
      for (const width of [768, 390]) {
        await touchPage.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
        const standardHeights = await touchPage.locator('.project-ceiling-choices .automation-ladder-input').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
        expect(standardHeights.every(height => height >= 44)).toBe(true);
      }
      await touchPage.goto(h.admin + '/#/projects/101/roles/manager');
      await openRoleFormAdvanced(touchPage);
      const compactTier = touchPage.getByRole('group', { name: 'manager GitHub 写入', exact: true });
      await expect(compactTier).toBeVisible();
      for (const width of [768, 390]) {
        await touchPage.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
        const compactHeights = await compactTier.locator('.automation-ladder-input').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
        expect(compactHeights.every(height => height >= 44)).toBe(true);
      }
    } finally { await touchCtx.close(); }
    await page.setViewportSize({ width: 1280, height: 720 });
    // Choosing a tier describes it right away in the active summary, and saving keeps only each resource's read.
    const summary = tier.locator('[data-ladder-summary]');
    await expect(summary).toContainText('另外可以按项目的自动合并策略合并 PR');
    await tier.getByLabel('可开 PR', { exact: true }).check();
    await expect(summary).toContainText('另外可以改代码（经控制面推 bot 分支）、开 PR'); await expect(summary).not.toContainText('另外可以按项目的自动合并策略合并 PR');
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'manager').permissions.github_write).toBe('develop');
    const saved = (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'manager').permissions;
    expect([saved.github_issues, saved.github_pull_requests, saved.github_contents, saved.github_actions]).toEqual(['read', 'read', 'read', 'read']);
    await goRolePage(page, { role: 'Dev' });
    await openRoleFormAdvanced(page);
    await expect(page.getByRole('group', { name: 'dev GitHub 写入', exact: true }).getByLabel('只读', { exact: true })).toBeChecked();
    for (const label of ['Issue', 'Pull Request', 'Contents', 'Actions', 'Checks', 'Commit Status'])
      await expect(page.getByLabel('dev ' + label + '权限', { exact: true })).toHaveValue('read');
  } finally { await h.stop(); }
});

test.describe('role-defaults', () => {
  const following = '正在使用默认配置，内置默认更新时自动跟随。';

  // #1068: without a configuration of its own a project shows the defaults in force; saving a change makes it the
  // project's own; restoring the defaults returns to them. Each screen at 1440 and 390.
  test('#1068 未配置时直接展示生效的默认配置，保存后为自定义，可恢复默认', async ({ page }) => {
    test.setTimeout(150000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    const shoot = async name => {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1100 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
      await page.setViewportSize({ width: 1440, height: 1100 });
    };
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const status = page.locator('[data-role-version]').first(), table = page.getByRole('table', { name: '角色解析结果' });

      // 1. The first screen: the role list of the defaults in force, which the API reports too.
      const fresh = (await admin('/api/repositories/101/roles')).value;
      expect([fresh.configured, fresh.configuration.follows_default]).toEqual([false, true]);
      expect(fresh.configuration.roles.map(role => role.harness_ref.id)).toEqual(fresh.configuration.roles.map(() => fresh.recommended_backend));
      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.goto(h.admin + '/#/projects/101/roles');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(status).toHaveText(following, { timeout: 15000 });
      await expect(consoleSaveStatus(page)).toHaveText(following);
      await expect(consoleSave(page)).toBeHidden();
      await expect(table).toBeVisible();
      await expect(table.locator('tr[data-role]')).toHaveCount(fresh.configuration.roles.length);
      for (const role of fresh.configuration.roles) await expect(table.locator(`tr[data-role=${role.role_id}]`)).toContainText('默认配置');
      // No intro, fold or empty bar in front of it, and no way back to defaults it already follows.
      await expect(page.getByRole('button', { name: '使用推荐配置', exact: true })).toHaveCount(0);
      await expect(page.locator('details.role-advanced')).toHaveCount(0);
      await expect(page.locator('.roles-page > .actions.role-save')).toHaveCount(1);
      await expect(page.locator('.roles-page > .actions.role-save')).toHaveAttribute('data-testid', 'console-save-bar');
      await expect(page.getByTestId('restore-default-roles')).toHaveCount(0);
      // A role page shows the same backend the server runs; its fold draws a marker.
      await page.getByTestId('role-list-manager').click();
      // The Manager runs only on Pi (#1337), the recommended backend: the page names it instead of offering a choice.
      expect(fresh.recommended_backend).toBe('pi');
      await expect(page.getByTestId('role-form').getByText('Agent 后端：Pi（这个角色固定使用 Pi，不能切换）', { exact: true })).toBeVisible();
      await expect(page.getByTestId('role-form').getByText(/^默认配置 · /)).toBeVisible();
      const marker = await page.getByTestId('role-form-advanced').locator(':scope > summary').evaluate(el => getComputedStyle(el, '::before').content);
      expect(marker).toBe('"▸"');
      await page.getByTestId('role-list-link').click();
      await expect(status).toHaveText(following);
      await shoot('defaults');

      // 2. A change to save says it leaves the defaults; afterwards the configuration is the project's own.
      await table.locator('tr[data-role=ux]').getByRole('checkbox').uncheck();
      await expect(consoleSaveStatus(page)).toHaveText('有未保存的更改。保存后成为自定义配置，不再跟随内置默认；正在运行的任务不受影响。');
      await consoleSave(page).click();
      await expect(page.locator('.flash')).toHaveText('角色配置已保存为自定义配置，不再跟随内置默认。新任务使用新配置；收回权限会阻止后续调用');
      await expect(status).toHaveText('已保存');
      await expect(table.locator('tr[data-role=ux]')).toContainText('已关闭 · 已保存');
      await expect(page.getByTestId('role-config-source')).toContainText('这是项目自己的配置，内置默认更新时不会改变。');
      const custom = (await admin('/api/repositories/101/roles')).value;
      expect([custom.configured, custom.configuration.follows_default, custom.revision]).toEqual([true, undefined, 1]);
      expect(custom.configuration.roles.find(role => role.role_id === 'ux').enabled).toBe(false);
      await shoot('custom');

      // 3. Restoring the defaults asks first; cancelling keeps the custom configuration.
      await page.getByTestId('restore-default-roles').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('恢复默认配置？');
      await expect(dialog).toContainText('当前配置保留在修订历史里；正在运行的任务继续使用开始时的配置。');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await expect(status).toHaveText('已保存');
      expect((await admin('/api/repositories/101/roles')).value.revision).toBe(1);
      await page.getByTestId('restore-default-roles').click();
      await page.getByRole('dialog').getByRole('button', { name: '恢复默认', exact: true }).click();
      await expect(page.locator('.flash')).toHaveText('已恢复默认配置。新任务按内置默认运行，内置默认更新时自动跟随');
      await expect(status).toHaveText(following);
      await expect(table.locator('tr[data-role=ux]')).toContainText('已启用 · 默认配置');
      await expect(page.getByTestId('restore-default-roles')).toHaveCount(0);
      const restored = (await admin('/api/repositories/101/roles')).value;
      expect([restored.configured, restored.configuration.follows_default, restored.revision]).toEqual([false, true, 2]);
      expect(restored.revisions.map(row => row.revision)).toEqual([2, 1]);
      await shoot('restored');
    } finally { await h.stop(); }
  });
});

test.describe('retired-rules', () => {
  // A project upgraded from a version that read the repositories' .bot/ files (#935): the files were imported once, the
  // project pages say they can be deleted, the labels are settings and the Manager page lists the skills and the import.
  test('an upgraded project shows its imported .bot/ files as deletable, its labels as settings and its skills on the Manager page', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      // The store as the previous version left it, then the upgrade.
      await h.store.settings.remove('rules.bot_imported'); await seed(h.store, 'DELETE FROM rule_imports'); await seed(h.store, 'DELETE FROM project_labels');
      await seed(h.store, 'INSERT INTO repository_rule_sources VALUES(?,?,?,?)', '101', 'a'.repeat(40), JSON.stringify({
        '.bot/rules/labels.md': 'review_label: team-reviewed\n\n# Labels\nUse type/* labels.\n', '.bot/rules/pr-review.md': 'Review the public API first.\n',
        '.bot/computer.yaml': 'packages: [jq]\n', '.agents/skills/ci/SKILL.md': '---\ndescription: Diagnose the CI pipeline.\n---\n# CI\nRun the checks.\n' }), new Date().toISOString());
      await new RuleService(h.store).imported;
      // No console spec was saved: the imported computer fields are the project's spec until it is first saved.
      expect((await admin('/api/repositories/101/rules')).value.rules.computer.packages).toEqual(['jq']);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/basic');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const notice = page.locator('[data-retired-rules]');
      await expect(notice).toContainText('仓库里的 .bot/ 文件已迁入角色配置，可以删除');
      await expect(notice).toContainText('.bot/rules/labels.md'); await expect(notice).toContainText('升级时已导入');
      await expect(page.getByLabel('检视标签', { exact: true })).toHaveValue('team-reviewed');
      await expect(page.getByLabel('开发标签', { exact: true })).toHaveValue('bot-develop');
      // The labels save through the page's save bar; an empty review label means none, and so does an empty developing label (#1047).
      await page.getByLabel('检视标签', { exact: true }).fill('');
      await page.getByLabel('开发中标签', { exact: true }).fill('');
      await consoleSave(page).click();
      // The save redraws the page after its reads are back (the flash marks the redraw); the notice is replaced by then.
      await expect(page.locator('#project-page .flash')).toBeVisible();
      await expect.poll(async () => (await admin('/api/repositories/101/policy')).value.policy.review_label).toBe('');
      await expect.poll(async () => (await admin('/api/repositories/101/policy')).value.policy.developing_label).toBe('');
      await page.setViewportSize({ width: 390, height: 844 }); await page.evaluate(() => window.scrollTo(0, 0));
      await notice.scrollIntoViewIfNeeded(); await expect(notice).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByLabel('检视标签', { exact: true }).scrollIntoViewIfNeeded();

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/roles?tab=manager');
      const skills = page.getByRole('table', { name: '仓库 skill', exact: true });
      await expect(page.getByRole('heading', { name: '仓库 skill', exact: true })).toHaveCount(1);
      await expect(skills).toContainText('.agents/skills/ci/SKILL.md');
      await expect(page.locator('#project-page [data-retired-rules]')).toContainText('.bot/computer.yaml');
      const record = page.locator('[data-overview-anchor="rule-import"]');
      await expect(record).toContainText('.bot/ 规则文件导入记录');
      await expect(record).toContainText('.bot/rules/pr-review.md'); await expect(record).toContainText('team-reviewed'); await expect(record).toContainText('packages');
      await expect(page.getByLabel('Manager 提示词', { exact: true })).toHaveValue(/由 `\.bot\/rules\/pr-review\.md` 导入/);
      await expect(page.locator('#project-page')).not.toContainText('控制台覆盖');
      await page.locator('[data-rule-file=".agents/skills/ci/SKILL.md"]').getByRole('button', { name: '查看内容', exact: true }).click();
      await expect(page.locator('#project-detail .rule-card')).toContainText('Run the checks.');
      await expect(page.getByRole('heading', { name: 'skill ci', exact: true }).first()).toBeVisible();
      // Full viewports at the changed cards: the skills card, then the import record.
      const card = page.locator('[data-overview-anchor="rule-sources"]');
      await card.evaluate(node => node.scrollIntoView({ block: 'start' })); await page.evaluate(() => window.scrollBy(0, -120));
      await record.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await card.evaluate(node => node.scrollIntoView({ block: 'start' })); await page.evaluate(() => window.scrollBy(0, -120));
      await record.evaluate(node => node.scrollIntoView({ block: 'center' }));
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});

test.describe('standing-rules', () => {
  // #815: 角色 → Manager lists the standing rules in force, saves an edited list, and the dispatch records name the rule.
  test('the standing rules card shows the built-in rules, saves an edited list, and a record says which rule decided', async ({ page }) => {
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      await seed(h.store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,result,rule,attempts,created_at,decided_at)
        VALUES('ruled','101','ruled','issue.opened','github','issue',5,'Issue 打开：Parser drops the last line #5','{}','[]','decided','create','常设规则：新 Issue 交给 Issue 检视。','{"created":[],"continued":[],"declined":[]}','{"id":"issue-opened","revision":0}',1,'2026-11-16T10:00:00.000Z','2026-11-16T10:00:00.000Z')`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/roles?tab=manager');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const rules = page.locator('[data-overview-anchor="standing-rules"]');
      await expect(rules).toContainText('现在用内置规则');
      await expect(rules.locator('[data-standing-rule-index]')).toHaveCount(5);
      await expect(rules).toContainText('只续接还在进行的任务');
      // Structured toggle & edit: disable the first rule via checkbox and verify JSON stays synced.
      const firstToggle = rules.getByLabel('启用规则 issue-opened', { exact: true });
      await expect(firstToggle).toBeChecked();
      await firstToggle.uncheck();
      await expect(rules.locator('[data-standing-rule-index="0"]')).toContainText('（停用）');
      // Advanced JSON mode starts collapsed and can be opened for raw JSON editing.
      const advanced = rules.getByTestId('standing-rules-advanced');
      expect(await advanced.evaluate(el => el.open)).toBe(false);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await rules.scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      // Expand Advanced JSON mode: a rule that would start development is refused with the reason, and nothing is saved.
      await advanced.locator('summary').click();
      const editor = page.getByLabel('常设规则（JSON）', { exact: true });
      await editor.fill(JSON.stringify([{ id: 'dev', event: 'issue.opened', action: 'create', work: 'development.issue', reason: '开发' }]));
      await rules.getByRole('button', { name: '保存常设规则', exact: true }).click();
      await expect(rules).toContainText('常设规则不能启动开发');
      // Keeping only the pull request rules saves a new Manager revision.
      await editor.fill(JSON.stringify([{ id: 'pull-request-opened', event: 'pull_request.opened', action: 'create', work: 'review.pr', reason: '常设规则：新 PR 交给 PR 检视。' }]));
      await rules.getByRole('button', { name: '保存常设规则', exact: true }).click();
      await expect(page.getByText('已保存常设规则', { exact: true })).toBeVisible();
      await expect(rules).toContainText('项目规则，随 Manager 配置第');
      await expect(rules.locator('[data-standing-rule-index]')).toHaveCount(1);
      expect((await admin('/api/repositories/101/manager')).value.manager.standing_rules.rules.map(rule => rule.id)).toEqual(['pull-request-opened']);
      // Dispatch records now live in project 运行状态 (#/projects/101/activity).
      await page.goto(h.admin + '/#/projects/101/activity');
      const reader = page.getByRole('region', { name: 'Manager 分派记录', exact: true });
      await expect(reader.locator('[data-dispatch-event="ruled"]')).toContainText('按常设规则 issue-opened（第 0 版）分派，没有调用模型');
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
