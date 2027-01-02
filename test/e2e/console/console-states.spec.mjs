import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { consoleNavigate } from '../helpers/console-navigation.mjs';
import { nextFrames } from '../helpers/settle.mjs';
import { rmSync } from 'node:fs';

// #553: empty, loading and error share consoleState(). A failed read must not
// look like an empty list, and a retry button must recover the page.
test('#553 项目列表空状态与读取失败可区分，失败可重试，1440 与 390 无溢出', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
    await page.goto(h.admin + '/#/projects');

    const empty = page.locator('[data-testid=console-state-empty]');
    await expect(empty.getByRole('heading', { name: '还没有仓库', exact: true })).toBeVisible();
    await expect(empty).toContainText('不是读取失败');
    await expect(empty).toHaveAttribute('role', 'status');
    await expect(page.locator('[data-testid=console-state-error]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(empty.getByRole('heading', { name: '还没有仓库', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.route('**/api/installations*', route => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'upstream failed' }),
    }));
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    const failed = page.locator('[data-testid=console-state-error]');
    await expect(failed.getByRole('heading', { name: '项目列表未能读取', exact: true })).toBeVisible();
    await expect(failed).toContainText('这不是空列表');
    await expect(failed).toHaveAttribute('role', 'alert');
    await expect(page.locator('[data-testid=console-state-empty]')).toHaveCount(0);
    const retry = page.getByTestId('console-state-retry');
    await expect(retry).toHaveText('重新加载');
    const headingColor = await failed.locator('h2').evaluate(el => getComputedStyle(el).color);
    const danger = await page.evaluate(() => {
      const el = document.createElement('div');
      el.style.color = 'var(--color-danger)';
      document.body.append(el);
      const c = getComputedStyle(el).color;
      el.remove();
      return c;
    });
    expect(headingColor).toBe(danger);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.unroute('**/api/installations*');
    await retry.click();
    await expect(page.locator('[data-testid=console-state-empty]').getByRole('heading', { name: '还没有仓库', exact: true })).toBeVisible();
    await expect(page.locator('[data-testid=console-state-error]')).toHaveCount(0);

    await page.goto(h.admin + '/#/design');
    await expect(page.locator('#design-empty')).toHaveAttribute('data-testid', 'console-state-empty');
    await expect(page.locator('#design-loading')).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('#design-error').getByRole('button', { name: '重新加载', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally { await h.stop(); }
});

test('#553 统计页读取失败显示错误状态而不是红条，可重试', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();

    await page.route('**/api/costs*', route => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'costs upstream failed' }),
    }));
    await page.goto(h.admin + '/#/costs');
    const failed = page.locator('#cost-body [data-testid=console-state-error]');
    await expect(failed.getByRole('heading', { name: '统计未能读取', exact: true })).toBeVisible();
    await expect(failed).toContainText('这不是空结果');
    await expect(page.locator('#message')).toHaveText('');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.unroute('**/api/costs*');
    await page.getByTestId('console-state-retry').click();
    await expect(page.locator('#cost-body [data-testid=console-state-error]')).toHaveCount(0);
    await expect(page.locator('#cost-body .cost-summary')).toBeVisible();
    await expect(page.getByRole('heading', { name: '没有模型请求记录', exact: true })).toBeVisible();
  } finally { await h.stop(); }
});

// #876: the identity branch of render() cleared #rows' aria-busy without asking whether its own request was still the
// newest. Leaving the identity page while its read is still out therefore ended the loading state of the list the reader
// had just opened: a screen reader was told that page had loaded before its data arrived.
test('#876 身份页读取未返回时切到项目列表，旧请求不会提前清掉新列表的 aria-busy', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  let releaseIdentity = () => {}, releaseProjects = () => {};
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
    // The identity page's read is held; the list read the reader switches to is held as well.
    const identityHeld = new Promise(resolve => { releaseIdentity = resolve; });
    const projectsHeld = new Promise(resolve => { releaseProjects = resolve; });
    await page.route('**/api/identity', async route => { await identityHeld; await route.continue(); });
    await page.goto(h.admin + '/#/identity');
    await expect(page.locator('#identity-panel')).toContainText('正在读取身份与权限');
    const rows = page.locator('#rows');
    await expect(rows).toHaveAttribute('aria-busy', 'true');
    await page.route('**/api/installations*', async route => { await projectsHeld; await route.continue(); });
    await consoleNavigate(page, '项目');
    await expect(page).toHaveURL(/#\/projects$/);
    await expect(rows).toHaveAttribute('aria-busy', 'true');
    // The identity read, which nobody is waiting for any more, answers now: the list has not loaded, and must keep saying so.
    const identityAnswered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/identity');
    releaseIdentity(); await identityAnswered; await nextFrames(page, 2);
    await expect(rows).toHaveAttribute('aria-busy', 'true');
    // The state the guard keeps, at each width: the list says it is loading while its own read is out.
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    // The list's own read answers: now, and only now, the loading state ends.
    releaseProjects();
    await expect(rows).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('[data-testid=console-state-empty]').getByRole('heading', { name: '还没有仓库', exact: true })).toBeVisible();
  } finally { releaseIdentity(); releaseProjects(); await h.stop(); }
});

test.describe('confirm-description', () => {
  // #749: the console's confirmation dialog named itself (`aria-labelledby="confirm-title"`) but never described itself, so a
  // screen reader announced the title and the buttons and dropped the body — including the list of what a delete stops or
  // removes. The body container now has a fixed id, the dialog points `aria-describedby` at it when there is a body, and the
  // attribute is removed when there is none (an input's own label keeps naming the field either way).
  test('#749: the confirmation dialog describes its body, and leaves no dangling description without one', async ({ page }) => {
    const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    try {
      await page.goto(h.admin + '/#/projects/101/tasks');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.locator('#workspace')).toBeVisible({ timeout: 15000 });

      // A real product confirmation: deleting the fixture account carries three paragraphs, all of them body.
      await page.goto(h.admin + '/#/settings/accounts');
      const dialog = page.locator('dialog.confirm-dialog');
      await page.locator('tr.gh-account-row').filter({ hasText: 'Test account' })
        .getByRole('button', { name: '删除', exact: true }).first().click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName(/删除.*Test account/);
      await expect(dialog).toHaveAccessibleDescription(/只从本系统移除/);
      await expect(dialog).toHaveAccessibleDescription(/不会在 GitHub 上卸载 App/);
      await expect(dialog).toHaveAccessibleDescription(/还有项目使用这个账号时不能删除/);
      // The description is the one body container: a fixed id, never a second one, never an empty reference.
      expect(await dialog.getAttribute('aria-describedby')).toBe('confirm-description');
      expect(await page.locator('#confirm-description').count()).toBe(1);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // Body items are paragraphs; an array item is a bulleted list. The same component the product calls, so the list
      // branch (what a delete stops or removes) is described item by item instead of being dropped.
      await page.evaluate(() => { void confirmDialog({ title: '删除项目 fixture/project-101？', action: '删除', danger: true,
        body: ['删除前会当场向 GitHub 核对：仍能访问时记录保留。', ['这个项目从项目列表消失', '正在执行的任务会停止', '操作审计保留']] }); });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName('删除项目 fixture/project-101？');
      await expect(dialog).toHaveAccessibleDescription(/删除前会当场向 GitHub 核对/);
      await expect(dialog).toHaveAccessibleDescription(/这个项目从项目列表消失/);
      await expect(dialog).toHaveAccessibleDescription(/正在执行的任务会停止/);
      await expect(dialog).toHaveAccessibleDescription(/操作审计保留/);
      expect(await page.locator('#confirm-description').count()).toBe(1);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // A body-less request (with an input, the case that keeps its own label) must not leave a dangling description.
      await page.evaluate(() => { void confirmDialog({ title: '没有正文的确认', action: '知道了', input: { label: '新名称' } }); });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName('没有正文的确认');
      expect(await dialog.getAttribute('aria-describedby')).toBeNull();
      await expect(dialog).toHaveAccessibleDescription('');
      await expect(dialog.getByLabel('新名称', { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});

test.describe('console-reload-failure', () => {
  // #873: a reload of a signed-in console reads the project list before it can draw anything. When that read fails the
  // page now stops on the boot card the signed-out boot already used, instead of leaving an empty workspace behind.
  const failRepositories = route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"fixture_unavailable"}' });

  async function signIn(page, password) {
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible();
  }

  test('signed-in reload whose project list read fails stops on the boot card and recovers through its retry', async ({ page }) => {
    const h = await harness(), { password, admin } = await setup(h), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      // A real project: the recovery has to bring the list back, not only the empty shell around it.
      await repository(admin, (await account(admin)).id, '101');
      await page.goto(h.admin); await signIn(page, password);
      await page.route('**/api/repositories', failRepositories);
      await page.reload();
      const boot = page.locator('#boot'), message = page.locator('#boot-message'), retry = page.locator('#boot-retry');
      await expect(boot).toBeVisible();
      await expect(message).toHaveAttribute('role', 'alert');
      await expect(message).toContainText('控制台载入失败：500 · fixture_unavailable');
      // The workspace it could not fill is off the screen, and so is the login form: this is not a signed-out console.
      await expect(page.locator('#workspace')).toBeHidden();
      await expect(page.locator('#tabs')).toBeHidden();
      await expect(page.locator('#access')).toBeHidden();
      // The session survives (#873): the header still names the reader, so a failure to read one list does not look like a
      // sign-out and 退出登录 stays reachable.
      await expect(page.locator('#identity')).toBeVisible();
      await expect(page.locator('#who')).toContainText('administrator');
      // One failure, one retry: the shared message strip holds no second copy, and no second retry button appears.
      await expect(page.getByText('控制台载入失败')).toHaveCount(1);
      await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(1);
      for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(page.locator('#boot-message')).toBeInViewport();
        await expect(retry).toBeInViewport();
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      // A retry that fails again leaves the same card and its button usable instead of a disabled retry under a stale page.
      await retry.click();
      await expect(boot).toBeVisible();
      await expect(message).toHaveAttribute('role', 'alert');
      await expect(retry).toBeVisible(); await expect(retry).toBeEnabled();
      await page.unroute('**/api/repositories');
      await retry.click();
      await expect(boot).toBeHidden();
      await expect(page.locator('#workspace')).toBeVisible();
      await expect(page.locator('#tabs')).toBeVisible();
      await expect(page).toHaveURL(/#\/workbench$/);
      await page.goto(h.admin + '/#/projects');
      await expect(page.locator('#rows')).toContainText('fixture/project-101');
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
