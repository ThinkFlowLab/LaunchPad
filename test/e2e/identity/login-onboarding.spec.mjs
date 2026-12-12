import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { identityFixture, openIdentityAdvanced } from '../../fixtures/identity-fixture.mjs';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

test.beforeEach(async ({ page }) => {
  await page.route('https://avatars.githubusercontent.com/**', route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#16636b"/></svg>' }));
});

test('the first paint is a loading line, not an empty page, and the login card is usable on a phone', async ({ page }) => {
  const h = await harness();
  try {
    await setup(h);
    // The shell used to stay empty until /api/setup and /api/auth/me came back; the boot line covers that gap.
    await page.goto(h.admin + '/');
    await expect(page.getByRole('status').first()).toBeHidden();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(page.locator('#boot')).toBeHidden();
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      const form = page.locator('#access');
      await expect(form).toBeVisible();
      // 44px is the touch floor this slice promises on the only screen used before any styling context exists.
      for (const control of [page.getByLabel('用户名', { exact: true }), page.getByLabel('密码', { exact: true }), page.getByRole('button', { name: '登录', exact: true })]) {
        const box = await control.boundingBox();
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      expect(await page.getByLabel('用户名', { exact: true }).evaluate(el => getComputedStyle(el.closest('label')).fontSize)).toBe('14px');
      await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  } finally { await h.stop(); }
});

test('a pending grant says which condition it waits on, and an older server without the field still renders', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(f.h.admin); await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();
    await openIdentityAdvanced(page);
    await expect(page.getByRole('heading', { name: '当前角色与授权来源' })).toBeVisible();
    const grant = copyGet(f.h.store, "SELECT * FROM scoped_grants WHERE source='github_derived'");
    await seed(f.h.store, 'UPDATE github_installations SET revision=revision+1 WHERE ref=?', grant.installation_ref);
    await page.evaluate(() => start());
    await expect(page.locator('#identity-panel')).toContainText('安装待同步');

    await seed(f.h.store, "UPDATE external_identities SET status='pending_verification' WHERE principal_id=?", grant.principal_id);
    await page.evaluate(() => start());
    await expect(page.locator('#identity-panel')).toContainText('待验证／权限不足，请重新授权');
    await expect(page.locator('#identity-panel')).not.toContainText('安装待同步');
    await expect(page.getByRole('button', { name: '重新验证 GitHub 权限' })).toBeVisible();
    await seed(f.h.store, "UPDATE external_identities SET status='active' WHERE principal_id=?", grant.principal_id);
    await page.evaluate(() => start());
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#identity-panel')).toContainText('安装待同步');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });

    await seed(f.h.store, 'UPDATE github_installations SET revision=?, scope_pending=1 WHERE ref=?', grant.installation_revision, grant.installation_ref);
    await page.evaluate(() => start());
    await expect(page.locator('#identity-panel')).toContainText('安装或权限待核验');
    await expect(page.locator('#identity-panel')).not.toContainText('安装仍有效');
    await seed(f.h.store, "UPDATE github_installations SET scope_pending=0, status='suspended' WHERE ref=?", grant.installation_ref);
    await page.evaluate(() => start());
    await expect(page.locator('#identity-panel')).toContainText('安装或权限待核验');
    await expect(page.locator('#identity-panel')).not.toContainText('安装仍有效');
    await seed(f.h.store, "UPDATE github_installations SET status='active' WHERE ref=?", grant.installation_ref);

    // Backward compatibility: a server that predates the field sends no reason, and the console keeps its sentence.
    await page.route('**/api/identity', async route => {
      const response = await route.fetch(), body = await response.json();
      for (const scope of body.scopes) delete scope.reason;
      await route.fulfill({ response, json: body });
    });
    await seed(f.h.store, 'UPDATE github_installations SET revision=revision+1 WHERE ref=?', grant.installation_ref);
    await page.evaluate(() => start());
    await expect(page.locator('#identity-panel')).toContainText('待验证／权限不足，请重新授权');
    await expect(page.locator('#identity-panel')).not.toContainText('安装待同步');
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('the boot state waits for setup and then opens initialization', async ({ page }) => {
  const h = await harness();
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await page.route('**/api/setup', async route => {
      if (route.request().method() === 'GET') await gate;
      await route.continue();
    });
    await page.goto(h.admin + '/');
    await expect(page.locator('#boot')).toBeVisible();
    await expect(page.locator('#boot-message')).toHaveText('正在载入…');
    await expect(page.locator('#access')).toBeHidden();
    release();
    await expect(page.locator('#boot')).toBeHidden();
    await expect(page.getByRole('heading', { name: '创建第一名管理员', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '初始化并登录', exact: true })).toBeVisible();
  } finally { release(); await h.stop(); }
});

test('a setup failure replaces loading with an error and retries into the login page at every supported width', async ({ page }) => {
  const h = await harness(); await setup(h);
  let failSetup = true, setupRequests = 0;
  try {
    await page.route('**/api/setup', route => {
      if (route.request().method() !== 'GET') return route.continue();
      setupRequests++;
      if (failSetup) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'setup_unavailable' }) });
      return route.continue();
    });
    await page.goto(h.admin + '/');
    const bootError = page.locator('#boot-message'), retry = page.getByRole('button', { name: '重试', exact: true });
    await expect(bootError).toHaveAttribute('role', 'alert');
    await expect(bootError).toContainText('控制台载入失败：503 · setup_unavailable');
    await expect(bootError).not.toContainText('正在载入');
    await expect(page.locator('#access')).toBeHidden();
    await expect(page.locator('#message')).toBeEmpty();
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await expect(retry).toBeVisible(); await expect(retry).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    failSetup = false; await retry.click();
    await expect(page.locator('#boot')).toBeHidden();
    await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    expect(setupRequests).toBe(2);
  } finally { await h.stop(); }
});

test.describe('identity-errors', () => {
  // #225 residual: the GitHub login callback hands the console a stable error code (?auth_error=<code>). The page mapped
  // nine of them and printed "GitHub 身份暂时无法验证" for everything else, which tells the person nothing about a network
  // failure, an expired grant or a pending installation approval. Unknown codes must still fall back, without echoing the
  // raw code the server sent.
  test('登录回调错误码显示具体中文；未知 code 落到兜底且不回显原始 code', async ({ page }) => {
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { password } = await setup(h), message = page.locator('#message');
      // A real callback code that used to fall into the generic sentence: an expired or revoked GitHub grant.
      await page.goto(h.admin + '/?auth_error=github_reauthorization_required');
      await expect(message).toContainText('需要重新授权');
      await expect(message).not.toContainText('GitHub 身份暂时无法验证');
      // An unknown code keeps the fallback and never shows the raw code to the person.
      await page.goto(h.admin + '/?auth_error=some_raw_code');
      await expect(message).toContainText('GitHub 身份暂时无法验证');
      await expect(message).not.toContainText('some_raw_code');
      // The same mapping holds on the identity page after login, where the callback normally lands.
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.goto(h.admin + '/?auth_error=github_verification_unavailable#/identity');
      await expect(message).toContainText('连接 GitHub 失败');
      await expect(message).not.toContainText('github_verification_unavailable');
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
