import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { nextFrames } from '../helpers/settle.mjs';

// #365: a console page must never be loaded as a generic list row source. A console tab used to reach the list renderer,
// which turns the tab name into an endpoint (`GET /api/more`, no such endpoint): a 404 whose failure hides #workspace,
// so `syncConsoleShell()` keeps `#console-mobile-nav` hidden. The race is timing-only, so the second test widens the
// window by holding one list read open instead of hoping a local server is slow enough.
// #1369: the 更多功能 page itself is gone; its saved address opens the console home of the current scope.
const watch = (page, tabs, errors) => {
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/\/api\/(?:more|inbox)(?:[?#/]|$)/.test(request.url())) tabs.push(`${request.method()} ${request.url()}`); });
};
async function signIn(page, h, password, hash) {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('#1369 旧地址 #/more 打开工作台首页，不请求 /api/more', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(), errors = [], tabs = [];
  watch(page, tabs, errors);
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await page.setViewportSize({ width: 320, height: 900 });
    // A first visit has no remembered scope: #/more starts on the workbench home, like a bare address.
    await signIn(page, h, password, '#/more');
    await expect(page).toHaveURL(/#\/workbench$/);
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    await expect(page.locator('#console-mobile-nav')).toBeVisible();
    await expect(page.locator('#boot-message')).toBeHidden();
    await expect(page.locator('[data-page-not-found]')).toHaveCount(0);
    // Inside a project the same address still opens the global workbench home, and Back does not revisit the redirect.
    await page.evaluate(() => { location.hash = '#/projects/101/knowledge'; });
    await expect(page.locator('#project-page .project-head h1')).toHaveText('项目知识');
    await page.evaluate(() => { location.hash = '#/more'; });
    await expect(page).toHaveURL(/#\/workbench$/);
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/#\/projects\/101\/knowledge$/);
    // Whatever a saved link appended to the address redirects the same way.
    for (const saved of ['#/more/', '#/more/old-entry', '#/more?from=bookmark']) {
      await page.evaluate(hash => { location.hash = hash; }, saved);
      await expect(page).toHaveURL(/#\/workbench$/);
      await expect(page.locator('[data-page-not-found]')).toHaveCount(0);
    }
    // A fresh load of a saved #/more still opens the global workbench. page.goto() to an address that differs only in its
    // fragment would stay in the same document, so a new tab of the same session (same localStorage) does the real load.
    for (const saved of ['#/more', '#/more?from=bookmark']) {
      const fresh = await page.context().newPage();
      watch(fresh, tabs, errors);
      await fresh.goto(h.admin + '/' + saved);
      await expect(fresh).toHaveURL(/#\/workbench$/);
      await expect(fresh.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
      await fresh.close();
    }
    expect(tabs.join('\n')).toBe('');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('列表读还在进行时切到控制台页，六轮都不按 tab 名请求接口且导航保持可见', async ({ page }) => {
  test.setTimeout(120000);
  const h = await harness(), errors = [], tabs = [];
  watch(page, tabs, errors);
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await page.setViewportSize({ width: 320, height: 900 });
    await signIn(page, h, password, '#/inbox');
    await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
    await expect(page.locator('#console-mobile-nav')).toBeVisible();
    // The projects list reads gate/dashboard status before it builds its row address; holding that read open with an
    // explicit promise gate deterministically reproduces the slow-connection window without fixed sleeps.
    // A held read may be abandoned by the page when the address changes; releasing it twice is not a failure of this test.
    let onRequested = null, releaseGate = null;
    await page.route('**/api/integrations', async route => {
      onRequested?.();
      onRequested = null;
      const gate = new Promise(done => { releaseGate = done; });
      await gate;
      await route.continue().catch(() => {});
    });
    for (let round = 0; round < 6; round++) {
      const requested = new Promise(done => { onRequested = done; });
      await page.evaluate(() => { location.hash = '#/projects'; });
      await requested;
      await page.evaluate(() => { location.hash = '#/inbox'; });
      await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
      await expect(page.locator('#console-mobile-nav')).toBeVisible();
      // Let the held read finish: a request that arrives after the test ends is not evidence either way.
      const finished = page.waitForResponse(res => new URL(res.url()).pathname === '/api/integrations', { timeout: 5000 }).catch(() => {});
      releaseGate?.();
      releaseGate = null;
      await finished;
      await nextFrames(page, 2);
    }
    releaseGate?.();
    await page.unroute('**/api/integrations');
    expect(tabs.join('\n')).toBe('');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('关闭 store 时 #/workbench 的在途聚合读取不会产生 unhandledRejection', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness();
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  let blocker;
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await repository(admin, a.id, '102');
    await signIn(page, h, password, '#/projects');
    await expect(page.locator('#workspace')).toBeVisible();

    // Hold the PR aggregate table locked so the workbench's eager cross-repo snapshot/observability reads are
    // deterministically in flight when the store closes, reproducing the teardown `CONNECTION_ENDED` failures.
    blocker = h.store.pg.ownerSession(() => {});
    await blocker`BEGIN`;
    await blocker`LOCK TABLE pr_lifecycle_metrics IN ACCESS EXCLUSIVE MODE`;
    // Synchronize on the server-side read launches instead of polling activity views: every counted query targets the
    // locked table, so once enough of them were issued they are guaranteed to be pending on the lock.
    const pool = h.store.pg.pool;
    const originalUnsafe = pool.unsafe;
    let issued = 0, signalIssued;
    const readsInFlight = new Promise(resolve => { signalIssued = resolve; });
    pool.unsafe = function (text, ...rest) {
      if (String(text).includes('pr_lifecycle_metrics') && ++issued >= 4) signalIssued();
      return originalUnsafe.call(this, text, ...rest);
    };
    const requested = page.waitForRequest(r => r.url().includes('/api/pr-metrics/cross-repo-snapshot'));
    await page.evaluate(() => { location.hash = '#/workbench'; });
    await requested;
    await Promise.race([
      readsInFlight,
      new Promise((_, reject) => setTimeout(() => reject(new Error('workbench aggregate reads did not start')), 10000)),
    ]);
    // The issued reads must actually be waiting on the table lock before teardown kills the pool.
    await expect.poll(async () => {
      const rows = await blocker`SELECT count(*)::int AS n FROM pg_locks
        WHERE NOT granted AND relation = 'pr_lifecycle_metrics'::regclass`;
      return rows[0].n;
    }, { timeout: 10000 }).toBeGreaterThan(0);

    // Real teardown: stop the server and store while those reads are still in flight; every one of them rejects
    // when the pool is closed, and none may escape as an unhandled rejection.
    // Keep teardown bounded: spare pool connections let shutdown's own queries finish while the four reads are
    // blocked (no 60s idle-in-transaction deadlock), and a capped pool close destroys the blocked reads promptly.
    pool.options.max = Math.max(Number(pool.options.max) || 4, 8);
    const database = h.store.pg;
    const closeDatabase = database.close.bind(database);
    database.close = (timeout = 10) => closeDatabase(Math.min(timeout, 1));
    await blocker`SET LOCAL idle_in_transaction_session_timeout = '5000ms'`;
    await h.stop();
    await new Promise(resolve => setTimeout(resolve, 150));
    const leaked = unhandled.map(reason => reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason));
    expect(leaked).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await blocker?.end({ timeout: 1 }).catch(() => {});
    await h.stop().catch(() => {});
  }
});
