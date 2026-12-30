import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';


async function login(page, h, password) {
  await page.goto(h.admin + '/#/projects');
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}

async function desktopFrame(page, height = 900) {
  await Promise.all([
    expect(page.locator('body > header')).toBeHidden(),
    expect(page.locator('#main-content')).toBeVisible(),
    expect(page.locator('#console-sidebar > .console-sidebar-brand')).toBeVisible(),
    expect(page.locator('#console-sidebar > .console-sidebar-brand #locale-switch #locale-trigger')).toBeVisible(),
    expect(page.locator('#console-sidebar-meta #locale-switch')).toHaveCount(0),
    expect(page.locator('#console-sidebar #identity')).toBeVisible(),
    expect(page.locator('#console-sidebar .console-settings-nav [data-console-nav=agent-tokens]')).toBeVisible(),
    expect(page.locator('#console-sidebar .console-settings-nav [data-console-nav=assistant-executor]')).toBeVisible(),
    expect(page.locator('#console-sidebar .console-settings-nav [data-console-nav=preferences]')).toBeVisible(),
    expect(page.locator('#console-sidebar #identity [data-console-nav]')).toHaveCount(0),
    expect(page.locator('#console-sidebar #logout')).toBeVisible(),
  ]);
  // Read the whole frame from one layout on each route, including the scroll boundary.
  const { sidebar, agentTokens, assistant, prefs, settings, main, header, fits } = await page.evaluate(() => {
    function box(selector) {
      const nodes = document.querySelectorAll(selector);
      if (nodes.length !== 1) throw new Error(`Expected one ${selector}, found ${nodes.length}`);
      return nodes[0].getBoundingClientRect().toJSON();
    }
    return {
      sidebar: box('#console-sidebar'),
      agentTokens: box('#console-sidebar .console-settings-nav [data-console-nav=agent-tokens]'),
      assistant: box('#console-sidebar .console-settings-nav [data-console-nav=assistant-executor]'),
      prefs: box('#console-sidebar .console-settings-nav [data-console-nav=preferences]'),
      settings: box('#console-sidebar .console-settings-nav [data-console-nav=settings]'),
      main: box('#main-content'),
      header: getComputedStyle(document.body).getPropertyValue('--console-header').trim(),
      fits: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  });
  expect(sidebar.y).toBe(0);
  expect(Math.round(sidebar.height)).toBe(height);
  // Agent API 与 Skill is permanently pinned, 个人本机执行器 sits directly below it, then 个人设置, then 系统设置, with matching column and row size.
  expect(Math.abs(agentTokens.x - assistant.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(agentTokens.width - assistant.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(agentTokens.height - assistant.height)).toBeLessThanOrEqual(1);
  expect(assistant.y - (agentTokens.y + agentTokens.height)).toBeGreaterThanOrEqual(0);
  expect(assistant.y - (agentTokens.y + agentTokens.height)).toBeLessThanOrEqual(2);
  expect(Math.abs(assistant.x - prefs.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(assistant.width - prefs.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(assistant.height - prefs.height)).toBeLessThanOrEqual(1);
  expect(prefs.y - (assistant.y + assistant.height)).toBeGreaterThanOrEqual(0);
  expect(prefs.y - (assistant.y + assistant.height)).toBeLessThanOrEqual(2);
  expect(Math.abs(agentTokens.x - prefs.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(agentTokens.width - prefs.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(agentTokens.height - prefs.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(prefs.x - settings.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(prefs.width - settings.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(prefs.height - settings.height)).toBeLessThanOrEqual(1);
  expect(settings.y - (prefs.y + prefs.height)).toBeGreaterThanOrEqual(0);
  expect(settings.y - (prefs.y + prefs.height)).toBeLessThanOrEqual(2);
  expect(Math.abs(main.x - sidebar.width)).toBeLessThanOrEqual(1);
  expect(header).toBe('0px');
  expect(fits).toBe(true);
}

async function mobileHeader(page) {
  await expect(page.locator('body > header')).toBeVisible();
  await expect(page.locator('body > header > .brand')).toBeVisible();
  await expect(page.locator('body > header #locale-switch #locale-trigger')).toBeVisible();
  await expect(page.locator('body > header #console-account')).toBeVisible();
  const localeBox = await page.locator('body > header #locale-trigger').boundingBox();
  const accountBox = await page.locator('body > header #console-account').boundingBox();
  expect(Math.abs(localeBox.width - accountBox.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(localeBox.height - accountBox.height)).toBeLessThanOrEqual(1);
  await expect(page.locator('#console-sidebar')).toBeHidden();
  await expect(page.locator('#console-mobile-nav')).toBeVisible();
  const box = await page.locator('body > header').boundingBox();
  expect(box.y).toBe(0);
  expect(box.height).toBeLessThanOrEqual(68);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

test('desktop removes the top bar and places brand, scope, permission, language, and account in the full-height rail', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, 'UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password);
    await page.goto(h.admin + '/#/projects/101/inbox');
    await expect(page.locator('.console-inbox')).toBeVisible();
    await expect(page.locator('.console-page-head .eyebrow')).toContainText('fixture / project-101');
    await expect(page.locator('#console-sidebar #console-permission [data-permission]')).toBeVisible();
    await desktopFrame(page);

    await page.goto(h.admin + '/#/projects/101/basic');
    await expect(page.locator('#project-page > .project-head h1')).toHaveText('基本与自动化');
    await expect(page.locator('#project-page > .project-head .project-head-scope')).toHaveText('fixture / project-101');
    await expect(page.locator('#console-sidebar #console-permission [data-permission]')).toBeVisible();
    await expect(page.getByRole('navigation', { name: '项目设置类别' })).toBeVisible();
    await desktopFrame(page);

    await page.setViewportSize({ width: 1440, height: 600 });
    // The resize can trigger a shell re-sync that resets the scroll position after this scrollTo; retry the
    // interaction itself instead of racing the redraw (the same flake reproduces on current main).
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, 500));
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
    }).toPass();
    await expect(page.locator('body > header')).toBeHidden();
    expect((await page.locator('#console-sidebar').boundingBox()).y).toBe(0);
    await page.evaluate(() => scrollTo(0, 0));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/overview');
    await expect(page.locator('.workspace-overview')).toBeVisible();
    await expect(page.locator('#project-page > .project-head h1')).toHaveText('fixture/project-101');
    await expect(page.locator('.workbench-top .workbench-tabs')).toBeVisible();
    await desktopFrame(page);

    await page.setViewportSize({ width: 1440, height: 360 });
    await page.goto(h.admin + '/#/settings/users');
    await expect(page.locator('#settings-panel')).toBeVisible();
    const rail = await page.locator('#console-sidebar').boundingBox();
    expect(rail.y).toBe(0);
    expect(Math.round(rail.height)).toBe(360);
    await expect(page.locator('#console-sidebar')).toHaveCSS('overflow-y', 'auto');
    expect(await page.locator('.console-primary-nav').evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  } finally { await h.stop(); }
});

test('mobile keeps a compact single-row sticky header and attaches permission badge to mobile scope', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, 'UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    await login(page, h, password);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(h.admin + '/#/projects/101/inbox');
      await expect(page.locator('.console-inbox')).toBeVisible();
      await expect(page.locator('.console-page-head .eyebrow')).toContainText('fixture / project-101');
      await expect(page.locator('#console-mobile-scope #console-permission [data-permission]')).toBeVisible();
      await mobileHeader(page);

      await page.goto(h.admin + '/#/projects/101/basic');
      await expect(page.locator('#project-page > .project-head h1')).toHaveText('基本与自动化');
      await expect(page.locator('#console-section-region')).toBeVisible();
      await expect(page.getByLabel('当前页面', { exact: true })).toBeVisible();
      await mobileHeader(page);
      await page.evaluate(() => scrollTo(0, 300));
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
      expect((await page.locator('body > header').boundingBox()).y).toBe(0);
      await page.evaluate(() => scrollTo(0, 0));

      await page.goto(h.admin + '/#/projects/101/overview');
      await expect(page.locator('.workspace-overview')).toBeVisible();
      await expect(page.locator('#project-page > .project-head h1')).toHaveText('fixture/project-101');
      await expect(page.locator('.workbench-top .workbench-tabs')).toBeVisible();
      await mobileHeader(page);
      const mobileHeaderHeight = Math.round((await page.locator('body > header').boundingBox()).height);
      await expect.poll(() => page.evaluate(() => Math.round(parseFloat(getComputedStyle(document.body).getPropertyValue('--console-header'))))).toBe(mobileHeaderHeight);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/basic');
    await expect(page.getByRole('button', { name: '刷新项目设置', exact: true })).toBeVisible();
    await desktopFrame(page);
  } finally { await h.stop(); }
});

test('all console route families keep clean page tops without a desktop top bar', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password);
    const routes = [
      '#/projects', '#/board', '#/inbox', '#/costs', '#/identity', '#/design', '#/management',
      '#/settings/computers', '#/settings/models', '#/settings/organizations', '#/settings/organizations?tab=users',
      '#/projects/101/overview', '#/projects/101/board', '#/projects/101/inbox', '#/projects/101/new-task',
      '#/projects/101/release', '#/projects/101/knowledge', '#/projects/101/activity', '#/projects/101/costs',
      '#/projects/101/basic', '#/projects/101/triggers', '#/projects/101/machine', '#/projects/101/model',
      '#/projects/101/roles', '#/projects/101/integrations', '#/projects/101/members', '#/projects/101/admin'
    ];
    for (const route of routes) {
      await page.goto(h.admin + '/' + route);
      await desktopFrame(page);
      await expect(page.locator('#project-page > .console-state-loading, #project-page .project-content > .console-state-loading, #console-page > .console-state-loading')).toHaveCount(0);
    }
  } finally { await h.stop(); }
});
