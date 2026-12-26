import { seed, seedRoleHead } from '../../fixtures/store.mjs';
import { test, expect } from '@playwright/test';
import { promptEditor, promptReading } from '../helpers/prompt-editor.mjs';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { consoleSave } from '../helpers/console-save.mjs';
import { rmSync } from 'node:fs';

async function screenshots(page, role, name, target) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 }); await target.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}
for (const role of ['super_admin', 'project_admin']) test(`${role} configures project-wide listeners outside Manager and preserves other settings`, async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [], roleReads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/\/api\/repositories\/101\/roles(?:\?|$)/.test(request.url())) roleReads.push(request.url()); });
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'project-manager', password: memberPassword, repository_ids: ['101'] });
    const { configuration } = (await admin('/api/repositories/101/roles')).value;
    await seedRoleHead(h.store, '101', { ...configuration, enabled: false, controller: { role: 'manager', entries: { development: false, request: false, review: false, actions: false } } });
    // Legacy #/projects/101/triggers redirects cleanly to #/projects/101/automation (自动化规则).
    await page.goto(h.admin + '/#/projects/101/triggers');
    await page.getByLabel('用户名', { exact: true }).fill(role === 'super_admin' ? 'administrator' : 'project-manager');
    await page.getByLabel('密码', { exact: true }).fill(role === 'super_admin' ? password : memberPassword);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(page.getByRole('navigation', { name: '项目设置类别' }).getByRole('link', { name: '自动化规则', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: '监听的事件来源', exact: true })).toBeVisible();
    expect(roleReads).toEqual([]); // Project listeners do not need to load any role definition.
    // Navigate to 基本与自动化 for capability ceiling, auto-merge policy, and direct branch writes.
    await page.getByRole('navigation', { name: '项目设置类别' }).getByRole('link', { name: '基本与自动化', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
    await expect(page.getByLabel('兜底 AI 分派策略提示词', { exact: true })).toHaveCount(0);
    // Capability ceiling, auto-merge policy, and direct branch writes share one unified PATCH /policy form (#1555),
    // rendered as compact left-to-right segmented controls with escalating icons and hover work-mode tooltips.
    const ceilingLadder = page.locator('.project-ceiling-choices');
    const autoMergeLadder = page.locator('.project-auto-merge-choices');
    await expect(ceilingLadder.locator('.automation-ladder-icon')).toHaveCount(5);
    await expect(autoMergeLadder.locator('.automation-ladder-icon')).toHaveCount(3);
    const ceilingXs = await ceilingLadder.locator('.automation-ladder-step').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().x));
    expect(ceilingXs.every((x, i) => i === 0 || x > ceilingXs[i - 1])).toBe(true);
    const mergeXs = await autoMergeLadder.locator('.automation-ladder-step').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().x));
    expect(mergeXs.every((x, i) => i === 0 || x > mergeXs[i - 1])).toBe(true);
    const ceilingTrackBox = await ceilingLadder.locator('[data-ladder-track]').boundingBox();
    const mergeTrackBox = await autoMergeLadder.locator('[data-ladder-track]').boundingBox();
    expect(ceilingTrackBox.height).toBeLessThanOrEqual(48);
    expect(mergeTrackBox.height).toBeLessThanOrEqual(48);
    // Hovering a step reveals its work-mode tooltip without causing horizontal overflow.
    const mergeStep = ceilingLadder.locator('.automation-ladder-step[data-value="merge"]');
    await mergeStep.hover();
    await expect(mergeStep.locator('.automation-ladder-tip')).toBeVisible();
    await expect(mergeStep.locator('.automation-ladder-tip')).toContainText('按下方的自动合并策略合并 PR');
    const readOnly = page.getByLabel('只读', { exact: true }), development = page.getByLabel('可开 PR', { exact: true });
    await expect(readOnly).toBeChecked();
    for (const tier of ['可评论', '可提 Issue', '可合并']) await expect(page.getByLabel(tier, { exact: true })).not.toBeChecked();
    await development.check();
    await expect(ceilingLadder.locator('.automation-ladder-step.is-passed')).toHaveCount(3);
    await expect(ceilingLadder.locator('.automation-ladder-step.is-current')).toHaveAttribute('data-value', 'develop');
    await expect(ceilingLadder.locator('[data-ladder-summary]')).toContainText('交付 bot PR');
    await consoleSave(page).click();
    await expect(page.locator('#project-page .flash')).toHaveText('已保存');
    expect((await admin('/api/repositories/101/policy')).value.policy.capability_ceiling).toBe('develop');
    // Auto-merge policy and direct branch writes live in the same card and save cleanly via the unified save bar.
    const disallow = page.getByLabel('不允许自动合并', { exact: true }), nonBot = page.getByLabel('不自动合并 bot 开发的 PR', { exact: true });
    await expect(disallow).toBeChecked(); await expect(nonBot).not.toBeChecked(); await expect(page.getByLabel('允许所有自动合并', { exact: true })).not.toBeChecked();
    const allowAllStep = autoMergeLadder.locator('.automation-ladder-step[data-value="allow_all"]');
    await allowAllStep.hover();
    await expect(allowAllStep.locator('.automation-ladder-tip')).toBeVisible();
    await expect(allowAllStep.locator('.automation-ladder-tip')).toContainText('包括 bot 自己的 PR');
    await nonBot.check();
    await expect(autoMergeLadder.locator('.automation-ladder-step.is-passed')).toHaveCount(1);
    await expect(autoMergeLadder.locator('[data-ladder-summary]')).toContainText('其他 PR 满足仓库规则时');
    const directWrites = page.getByLabel('允许直接写分支', { exact: true });
    await expect(directWrites).not.toBeChecked();
    await expect(page.getByTestId('policy-merge-cap-hint')).toContainText('当前权限上限是「可开 PR」，低于「可合并」');
    await directWrites.check();
    const [policySaved] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/repositories/101/policy') && response.request().method() === 'PATCH'),
      consoleSave(page).click(),
    ]);
    expect(policySaved.ok()).toBe(true);
    await expect(page.locator('#project-page .flash')).toHaveText('已保存');
    expect((await admin('/api/repositories/101/policy')).value.policy.auto_merge_policy).toBe('non_bot_only');
    expect((await admin('/api/repositories/101/policy')).value.policy.direct_branch_writes).toBe(1);
    expect((await admin('/api/repositories/101/policy')).value.policy.capability_ceiling).toBe('develop');
    await expect(nonBot).toBeChecked(); await expect(disallow).not.toBeChecked();
    await screenshots(page, role, 'policy', nonBot);
    // Switch to 自动化规则 via the callout link to manage event intake switches and fallback AI dispatch prompt.
    await page.getByTestId('basic-automation-rules-link').click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    const actions = page.getByLabel('接收默认分支和版本标签的 Actions 失败事件', { exact: true });
    await expect(actions).not.toBeChecked(); await actions.check();
    await page.getByLabel('PR 推送新提交', { exact: true }).uncheck();
    await page.getByRole('button', { name: '保存事件开关', exact: true }).click();
    await expect(page.locator('#project-page .flash')).toContainText('已保存事件开关');
    await page.reload(); await expect(actions).toBeChecked();
    await expect(page.getByLabel('PR 推送新提交', { exact: true })).not.toBeChecked();

    // Fallback AI dispatch prompt lives at the bottom of 自动化规则 (reached from AI 团队 → 角色池 → 自动化规则 too).
    await page.locator('#tabs').getByRole('link', { name: '角色池', exact: true }).click();
    await page.getByTestId('ai-pool-manager-link').click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(promptReading(page, '兜底 AI 分派策略提示词')).toBeVisible();
    await expect(readOnly).toHaveCount(0); await expect(development).toHaveCount(0);
    await (await promptEditor(page, '兜底 AI 分派策略提示词')).fill('Choose useful work within the project authority.');
    await page.getByRole('button', { name: '保存兜底 AI 分派提示词', exact: true }).click();
    await expect(page.getByText('已保存兜底 AI 分派提示词', { exact: true })).toBeVisible();
    await screenshots(page, role, 'manager', page.getByRole('heading', { name: '兜底 AI 分派策略提示词', exact: true }));
    await page.locator('#tabs').getByRole('link', { name: '角色池', exact: true }).click();
    await page.getByTestId('ai-pool-all-roles').click();
    await page.getByTestId('role-list-manager').click();
    await page.getByLabel('职责', { exact: true }).fill('Coordinate the task.'); await consoleSave(page).click();
    await expect(page.locator('.flash')).toHaveText('角色配置已保存，新任务使用新配置；收回权限会阻止后续调用');
    await page.getByTestId('manager-tab-shortcut').click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(actions).toBeChecked();
    await actions.uncheck(); await page.getByRole('button', { name: '保存事件开关', exact: true }).click();
    await expect(page.locator('#project-page .flash')).toContainText('已保存事件开关');
    await page.getByRole('navigation', { name: '项目设置类别' }).getByRole('link', { name: '基本与自动化', exact: true }).click();
    await expect(development).toBeChecked();
    await readOnly.check(); await consoleSave(page).click();
    await expect(page.locator('#project-page .flash')).toHaveText('已保存');
    await page.reload(); await expect(readOnly).toBeChecked(); await expect(development).not.toBeChecked();
    expect((await admin('/api/repositories/101/policy')).value.policy.capability_ceiling).toBe('read');
    expect((await admin('/api/repositories/101/manager')).value.manager.events['pull_request.synchronize']).toBe(false);
    await page.getByTestId('basic-automation-rules-link').click();
    await expect(actions).not.toBeChecked();
    await screenshots(page, role, 'events', page.getByRole('heading', { name: '监听的事件来源', exact: true }));
    await page.locator('#tabs').getByRole('link', { name: '角色池', exact: true }).click();
    await page.getByTestId('ai-pool-all-roles').click();
    await expect(page.getByLabel('开启角色协调', { exact: true })).toHaveCount(0);
    await expect(page.getByText(/交给主控（/)).toHaveCount(0);
    await screenshots(page, role, 'roles', page.getByRole('link', { name: /基本与自动化设置/ }));
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('project listeners load without the role engine, retry failed reads and reject conflicting saves', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    let failRead = true;
    await page.route('**/api/repositories/101/manager', route => failRead ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.continue());
    await page.goto(h.admin + '/#/projects/101/triggers');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(page.getByRole('heading', { name: '事件来源配置读取失败', exact: true })).toBeVisible();
    failRead = false; await page.locator('[data-overview-anchor="automation-event-intake"]').getByRole('button', { name: '重新读取', exact: true }).click();
    const actions = page.getByLabel('接收默认分支和版本标签的 Actions 失败事件', { exact: true }); await expect(actions).not.toBeChecked();
    const { manager } = (await admin('/api/repositories/101/manager')).value;
    expect((await admin('/api/repositories/101/manager', 'PUT', { expected_revision: manager.prompt.revision, prompt: 'Updated elsewhere.' })).status).toBe(200);
    await actions.check(); await page.getByRole('button', { name: '保存事件开关', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: '项目配置已被修改' })).toBeVisible();
    expect((await admin('/api/repositories/101')).value.policy.actions_failures_enabled).toBe(0);
    await page.reload(); await expect(actions).not.toBeChecked();
  } finally { await h.stop(); }
});

test.describe('actions-failures', () => {
  test('项目默认关闭 Actions 失败处理，保存开关并清晰显示独立配置错误', async ({ page }) => {
    const h = await harness(undefined, undefined, store=>({engine:new TaskEngine(store,{call:async()=>null})})), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      await page.goto(h.admin + '/#/projects/101/triggers');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
      // Failed Actions runs are an event source, configured inside 自动化规则.
      const toggle=page.getByLabel('接收默认分支和版本标签的 Actions 失败事件',{exact:true}), save=page.getByRole('button',{name:'保存事件开关',exact:true});
      await expect(toggle).not.toBeChecked();
      const status = page.locator('[data-actions-status]');
      await expect(status).toHaveText('Actions 失败补扫：未开启。');
      await toggle.check(); await save.click();
      await expect(page.locator('#project-page .flash')).toContainText('已保存事件开关');
      expect((await admin('/api/repositories/101')).value.policy.actions_failures_enabled).toBe(1);
      expect((await admin('/api/repositories/101')).value.policy.development_enabled).toBe(0);
      await expect(toggle).toBeChecked();
      await expect(status).toContainText('配置检查通过后');
      // This harness leaves the scanner stopped: the saved switch started the scan, whose checks the rows below simulate.
      await seed(h.store, "UPDATE actions_failure_scans SET error='actions_workflow_run_subscription_missing'");
      await expect(status).toContainText('此仓库使用的 App 安装未订阅 Webhook 事件「Workflow run」', { timeout: 10000 }); await expect(status).toContainText('失败运行无法生成排查事件');
      await expect(status).toContainText('保存后即生效，不必再接受新权限'); await expect(status).not.toContainText('Review request'); await expect(status).not.toContainText('Accept new permissions');
      // The subscription needs only Actions read; the message must not send people after the Workflows permission.
      await expect(status).toContainText('不是 Workflows 权限'); await expect(status).toContainText('Actions「Read-only」');
      await seed(h.store, "UPDATE actions_failure_scans SET error='actions_permission_missing'");
      await expect(status).toContainText('此仓库使用的 App 安装没有 Actions 权限', { timeout: 10000 }); await expect(status).toContainText('为 Actions 授予至少只读（Read-only）'); await expect(status).toContainText('不需要 Workflows 权限');
      await expect(status).toContainText('Review request'); await expect(status).toContainText('Accept new permissions');
      await status.scrollIntoViewIfNeeded();
      await page.setViewportSize({ width: 390, height: 844 }); await status.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.setViewportSize({ width: 1440, height: 1000 });
      // Saving the Actions switch leaves the review work types alone.
      await toggle.uncheck();
      const [disabled] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/repositories/101/manager') && response.request().method() === 'PUT'),
        save.click(),
      ]);
      expect(disabled.ok()).toBe(true);
      await expect(page.locator('#project-page .flash')).toContainText('已保存事件开关');
      expect((await admin('/api/repositories/101')).value.policy.actions_failures_enabled).toBe(0);
      await expect(toggle).not.toBeChecked();
      await expect(page.getByText('此仓库使用的 App 安装没有 Actions 权限', { exact: false })).not.toBeVisible();
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
