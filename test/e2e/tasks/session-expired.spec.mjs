import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';

import { seed } from '../../fixtures/store.mjs';
// #715: once the session expires every page says 登录已过期 with 重新登录, one banner covers the console, the header stops
// naming a role, and signing in again comes back to the page that was open.
test('登录过期后各页显示登录已过期与重新登录，只有一条横幅，重新登录后回到原页面', async ({ page }) => {
  test.setTimeout(60000);
  const f = await identityFixture(), errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    await page.route('https://avatars.githubusercontent.com/**', route => route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#16636b"/></svg>' }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin); await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#who')).toContainText('管理 1 个项目');
    await seed(f.h.store, 'DELETE FROM sessions');
    const banner = page.locator('.session-expired-banner');
    for (const [name, hash] of [['projects', '#/projects'], ['identity', '#/identity'], ['costs', '#/costs'], ['inbox', '#/projects/101/tasks']]) {
      await page.evaluate(h => { location.hash = h; }, hash);
      const card = page.locator('[data-session-expired]:visible').first();
      await expect(card.getByRole('heading', { name: '登录已过期' })).toBeVisible();
      await expect(card).toContainText('当前登录已失效，请重新登录后再查看。');
      await expect(card.getByRole('button', { name: '重新登录' })).toBeVisible();
      await expect(card.getByRole('button', { name: '重新加载' })).toHaveCount(0);
      expect(await page.locator('main').innerText()).not.toContain('login_required');
      await expect(banner).toHaveCount(1);
      await expect(banner).toHaveText(/登录已过期，请重新登录后继续。/);
      await expect(page.locator('#who')).not.toContainText('管理 1 个项目');
      await expect(page.locator('#who')).toContainText('登录已过期');
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await expect(banner.getByRole('button', { name: '重新登录' })).toBeInViewport();
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    // The raw code is still there for support, folded under 技术信息.
    const card = page.locator('[data-session-expired]:visible').first();
    await card.locator('summary', { hasText: '技术信息' }).click();
    await expect(card.locator('details code')).toContainText('login_required');
    // 重新登录 goes through GitHub sign-in and comes back to the inbox, not to #/identity.
    await banner.getByRole('button', { name: '重新登录' }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
    await expect(page.locator('#who')).toContainText('管理 1 个项目');
    await expect(banner).toHaveCount(0);
    await expect(page.locator('[data-session-expired]')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test.describe('session-end', () => {
  // #779: deleting your own account ends the session, so it must clean up exactly like signing out: the sign-in screen
  // carries the chrome name, the previous reader's page is not announced to the next one, and their address is gone.
  // A project render still in flight when the session ends must not rename the sign-in screen either.
  const zh = ' · launchpad 管理';

  async function signIn(page, password) {
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('#779 自助删号与登出走同一套会话清理：标题回到界面名，播报与地址清掉，下一位管理员登录的第一页不播报', async ({ page }) => {
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const h = await harness();
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      // Deleting yourself is allowed only while another active super administrator remains.
      const second = testPassword();
      expect((await admin('/api/users', 'POST', { username: 'second', password: second, role: 'super_admin' })).status).toBe(201);
      await page.goto(h.admin + '/#/settings/users');
      await signIn(page, password);
      await expect(page).toHaveTitle('系统设置' + zh);
      const row = page.locator('#settings-panel .users-table tbody tr', { hasText: 'administrator' });
      await row.getByRole('button', { name: '删除', exact: true }).click();
      const confirm = page.getByRole('dialog').filter({ hasText: '删除你自己的账号' });
      await confirm.getByRole('button', { name: '删除', exact: true }).click();
      // The account is gone with the session: the sign-in screen is shown without a logout round trip.
      await expect(page.locator('#access')).toBeVisible();
      await expect(page).toHaveTitle('launchpad 管理');
      await expect(page).toHaveURL(h.admin + '/');
      expect(await page.evaluate(() => location.hash)).toBe('');
      // The next reader starts from no announced page at all, not from the page this one left.
      expect(await page.evaluate(() => announcedPage)).toBe(null);
      // A project render still in flight cannot rename the sign-in screen (#779 second defect).
      await page.evaluate(() => { applyDocumentTitle(false, { id: '101', section: 'overview' }); });
      await expect(page).toHaveTitle('launchpad 管理');
      // The next administrator lands on the default page, drawn and named but not announced: the first page of a sign-in
      // is not a navigation, so focus stays where the browser put it.
      await page.getByLabel('用户名', { exact: true }).fill('second');
      await page.getByLabel('密码', { exact: true }).fill(second);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page).toHaveTitle('工作台' + zh);
      // route() names the page before its asynchronous render; announcement records that render's completion.
      await expect.poll(() => page.evaluate(() => announcedPage)).toBe('page:workbench');
      expect(await page.evaluate(() => !!document.activeElement?.closest('#project-page, #console-page, #settings-panel'))).toBe(false);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
