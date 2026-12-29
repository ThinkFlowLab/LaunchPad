import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';

// #879: the three save forms on the settings page used one live region for both outcomes — 存储清理 and 外部执行兑换地址
// kept role=status (polite) even when the save failed, and 同时运行的任务 kept role=alert even for a success. A reader that
// depends on the role either missed the failure or heard a success announced assertively. The rule this pins: a failure is
// role=alert, a success is role=status, and the region carries the new role when the new sentence arrives.
//
// The failure text is asserted against what `readErrorText()` produces, not against the browser's own message: the
// dropped-connection case must read 网络连接失败，请稍后重试 instead of "Failed to fetch". If a form ever goes back to
// writing `err.message` straight into the region, the first assertion fails on the English text.
const regionOf = form => form.locator(':scope > p').last();
const reading = async form => ({ role: await regionOf(form).getAttribute('role'), text: (await regionOf(form).textContent()).trim() });

test('#879 设置页三张保存表单：失败用 alert 播报，成功回到 status', async ({ page }) => {
  test.setTimeout(180000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Each write is routed to a switch instead of a mock: the same page then saves for real once the switch is off, so the
  // success reading comes from the real handler rather than from a second stub.
  const faults = { retention: true, external: true, concurrency: true };
  await page.route(url => url.pathname === '/api/storage/retention', route => route.request().method() === 'PUT'
    ? (faults.retention ? route.abort('failed') : route.continue()) : route.continue());
  await page.route(url => url.pathname === '/api/external/settings', route => route.request().method() === 'PUT'
    ? (faults.external ? route.fulfill({ status: 500, json: { error: 'external_audience_rejected' } }) : route.continue()) : route.continue());
  await page.route(url => url.pathname === '/api/settings', route => route.request().method() === 'PATCH'
    ? (faults.concurrency ? route.fulfill({ status: 500, json: { error: 'settings_write_failed' } }) : route.continue()) : route.continue());
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/#/settings/storage?tab=storage');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('body.console-ready')).toHaveCount(1);

    // 1. 按天数清理 — the failure never reached the service, so the sentence is readErrorText's network wording.
    await page.goto(h.admin + '/#/settings/storage?tab=storage');
    await page.getByText('保留天数与项目设置', { exact: true }).click();
    const retention = page.locator('form').filter({ has: page.getByRole('button', { name: '保存清理设置', exact: true }) });
    await expect(retention).toBeVisible();
    await retention.getByRole('button', { name: '保存清理设置', exact: true }).click();
    await expect.poll(async () => (await reading(retention)).role).toBe('alert');
    expect((await reading(retention)).text).toBe('网络连接失败，请稍后重试');
    faults.retention = false;
    await retention.getByRole('button', { name: '保存清理设置', exact: true }).click();
    // A click first empties the region as a status; the sentence follows once the save answers, so both are awaited.
    await expect.poll(() => reading(retention)).toEqual({ role: 'status', text: '已保存，下一次每日清理按新设置执行。' });

    // 2. 外部执行兑换地址 — a service failure keeps the service's own code, again through readErrorText.
    await page.goto(h.admin + '/#/settings/access');
    const external = page.locator('form').filter({ has: page.getByRole('button', { name: '保存兑换地址', exact: true }) });
    await expect(external).toBeVisible();
    await external.getByLabel('兑换地址').fill('https://receiver.invalid/external/token');
    await external.getByRole('button', { name: '保存兑换地址', exact: true }).click();
    await expect.poll(async () => (await reading(external)).role).toBe('alert');
    expect((await reading(external)).text).toBe('500 · external_audience_rejected');
    faults.external = false;
    await external.getByRole('button', { name: '保存兑换地址', exact: true }).click();
    await expect.poll(() => reading(external)).toEqual({ role: 'status', text: '兑换地址已保存。' });

    // 3. 同时运行的任务 — this form was the reverse: alert for everything, including a success.
    await page.goto(h.admin + '/#/settings/work-computers');
    const concurrency = page.locator('form').filter({ has: page.getByLabel('单项目默认并发数', { exact: true }) });
    const field = concurrency.getByLabel('单项目默认并发数', { exact: true });
    await expect(concurrency).toBeVisible();
    const [min, max] = [Number(await field.getAttribute('min')), Number(await field.getAttribute('max'))];
    await field.fill(String(min - 1));
    await concurrency.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(async () => (await reading(concurrency)).role).toBe('alert');
    expect((await reading(concurrency)).text).toBe(`单项目默认并发数需要 ${min}–${max} 之间的整数`);
    await field.fill(String(max));
    await concurrency.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(async () => (await reading(concurrency)).role).toBe('alert');
    expect((await reading(concurrency)).text).toBe('500 · settings_write_failed');
    faults.concurrency = false;
    await concurrency.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => reading(concurrency)).toEqual({ role: 'status', text: `已保存：单项目默认并发 ${max}（未设平台全局护栏）` });

    // Narrow screen: the roles are viewport-independent, but a region whose role changed must not start overflowing.
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(h.admin + '/#/settings/access');
    await expect(external).toBeVisible();
    expect((await reading(external)).role).toBe('status');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('settings-load-error', () => {
  // #976: the three global settings tabs (项目管理 / 存储 / 模型) drew 正在加载… and then awaited their loader with no
  // catch. Any refused read rejected renderSettings as a whole, so the placeholder stayed on the page forever: no error
  // card, no retry, only a transient strip message. #/costs and #/identity already replaced their panel with the shared
  // consoleState error; the settings panel now fails the same way, once, for every tab.
  const outage = route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture outage"}' });

  async function signIn(page, base, password) {
    await page.goto(base + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('body.console-ready')).toHaveCount(1);
  }

  // A refused read replaces the category's placeholder with the shared error card; the retry has to bring the real card
  // back once the service answers again, so the page is never left on the failure after one bad read.
  async function readFailureRecovers(page, base, { hash, patterns, heading, recovered }) {
    for (const pattern of patterns) await page.route(pattern, outage);
    await page.goto(base + '/');
    await page.evaluate(target => { location.hash = target; }, hash);
    // A signed-in reload is the harshest path: the settings panel is drawn from the first render with the read already
    // failing, which is the case the report measured.
    await page.reload();
    const panel = page.locator('#settings-panel');
    const failed = panel.locator('[data-testid=console-state-error]');
    await expect(failed.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(failed).toContainText('这不是空结果');
    await expect(failed).toContainText('503 · fixture outage');
    // The tab it replaced is named, and the placeholder it replaced is gone.
    await expect(panel).not.toContainText('正在加载…');
    await expect(page.locator('#count')).toHaveText('读取失败');
    const retry = failed.getByTestId('console-state-retry');
    await expect(retry).toHaveText('重新加载');
    await expect(retry).toBeEnabled();
    for (const pattern of patterns) await page.unroute(pattern);
    await retry.click();
    await expect(panel.locator('[data-testid=console-state-error]')).toHaveCount(0);
    await expect(panel).toContainText(recovered);
    await expect(panel).not.toContainText('正在加载…');
  }

  test('全局设置各页与对照页读取失败显示错误卡，并在点击重新加载后恢复', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(), { password, admin } = await setup(h), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      // One real project so 项目管理 and 存储 bring real tables back on recovery.
      await repository(admin, (await account(admin)).id, '101');
      await signIn(page, h.admin, password);

      await readFailureRecovers(page, h.admin, {
        hash: '#/settings/organizations?tab=users', patterns: [/\/api\/users(\?|$)/],
        heading: '用户与授权读取失败', recovered: 'administrator'
      });

      await readFailureRecovers(page, h.admin, {
        hash: '#/settings/storage?tab=storage', patterns: [/\/api\/storage(\?|$)/],
        heading: '监控与存储读取失败', recovered: '这里统计'
      });
      await expect(page.locator('.storage-share-table')).toContainText('fixture/project-101');
      await page.getByText('查看采集、回收与项目明细', { exact: true }).click();
      await expect(page.locator('#settings-panel .storage-projects').first()).toBeVisible();

      // The models tab reads two endpoints together; both refused is the reported shape of the failure.
      await readFailureRecovers(page, h.admin, {
        hash: '#/settings/models', patterns: [/\/api\/onboarding(\?|$)/, /\/api\/models(\?|$)/],
        heading: '共享模型读取失败', recovered: '默认共享模型'
      });

      // Control pages (用量与成本 / 身份与权限) keep their own error cards and retry recovery.
      await page.route('**/api/costs*', outage);
      await page.evaluate(() => { location.hash = '#/costs'; });
      const costs = page.locator('#cost-body [data-testid=console-state-error]');
      await expect(costs.getByRole('heading', { name: '统计未能读取', exact: true })).toBeVisible();
      await expect(costs.getByTestId('console-state-retry')).toHaveText('重新加载');
      await page.unroute('**/api/costs*');
      await costs.getByTestId('console-state-retry').click();
      await expect(page.locator('#cost-body [data-testid=console-state-error]')).toHaveCount(0);
      await expect(page.locator('#cost-body .cost-summary')).toBeVisible();

      await page.route('**/api/identity', outage);
      await page.evaluate(() => { location.hash = '#/identity'; });
      await expect(page.getByRole('heading', { name: '身份与权限读取失败', exact: true })).toBeVisible();
      await page.unroute('**/api/identity');
      await page.getByRole('button', { name: '重新加载', exact: true }).click();
      await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();

      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
