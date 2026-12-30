import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { harness, setup } from '../../fixtures/helpers.mjs';

// #218: the project has one visible name, launchpad. These assertions are the regression guard for the
// user-visible brand: a later copy change cannot quietly bring the old name back without a red CI.
const brand = 'launchpad';

test('浏览器标题与页头品牌在登录页和管理控制台都是 launchpad', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { password } = await setup(h);
    await page.goto(h.admin);
    await expect(page).toHaveTitle(brand + ' 管理');
    await expect(page.locator('header .brand strong')).toHaveText(brand);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
    // The console route keeps the same title and brand; the name is not only on the login page.
    // #737: the console page names itself in front of the brand, so a tab reads as the page it belongs to. A first
    // sign-in with no robot account lands on the access wizard, which is a global-settings page.
    await expect(page).toHaveTitle('系统设置 · ' + brand + ' 管理');
    await expect(page.locator('#console-sidebar .console-sidebar-brand strong')).toHaveText(brand);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});
