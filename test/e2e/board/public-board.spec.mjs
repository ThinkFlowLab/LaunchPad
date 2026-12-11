import { test, expect } from '@playwright/test';
import { nextFrames } from '../helpers/settle.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { calendarRuns, panoramaWorkflows, publicBoardFixture, scheduledNightly } from '../../fixtures/public-board-fixtures.mjs';
import { testPassword } from '../../fixtures/helpers.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';

test.use({ locale: 'zh-CN' });

test('public dashboard and repository board show generic data without console login (#938)', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  // The browser and collectors use only this test's local services.
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const capture = async (name, focus) => {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      // Charts are drawn again at the new width on the animation frame after a resize.
      await nextFrames(page, 2);
      if (focus) await focus.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: `${name} ${width}` }).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    scheduledNightly(f.state);
    await f.hook('browser-first'); await f.boards.drain();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/dashboard/');
    const repoLink = page.getByRole('link', { name: /octo\/hello/ }).first();
    await expect(repoLink).toBeVisible();
    await expect(page.locator('a[href*="github.io"]')).toHaveCount(0);
    // The gate pages and the template examples are gone; the sidebar leads to the repository boards instead.
    const sidebar = page.locator('[data-sidebar="sidebar"]').first();
    for (const text of ['质量门禁', '接入门禁']) await expect(sidebar.getByText(text, { exact: true })).toHaveCount(0);
    await capture('dashboard');
    await page.goto(f.boardOrigin + '/dashboard/#/about');
    await expect(page.locator('main').getByText('单仓看板', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'docker/control-plane.Dockerfile' })).toHaveAttribute('href', 'https://github.com/agent-CI-Infra/bot/blob/main/docker/control-plane.Dockerfile');
    await expect(page.getByText('质量门禁')).toHaveCount(0);
    await capture('about');
    for (const route of ['gate', 'gate-onboarding', 'sign-in', 'tasks', 'users', 'chats', 'apps', 'settings']) {
      await page.goto(f.boardOrigin + `/dashboard/#/${route}`);
      await expect(page.getByRole('link', { name: /octo\/hello/ })).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 }).first()).not.toHaveText(/门禁|Sign in|Tasks|Users|Chats|Apps|Settings/);
    }
    await page.goto(f.boardOrigin + '/dashboard/');
    await page.getByRole('link', { name: '单仓看板', exact: true }).click();
    await expect(page).toHaveURL(f.boardOrigin + '/boards/');
    await page.locator('a.card').click();
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);
    await expect(page.locator('#meta')).not.toContainText('载入中');
    await expect(page.locator('#tab-overview')).toContainText('流水线');
    await expect(page.locator('#tab-overview')).toContainText('CI');
    await capture('board-overview');
    await page.locator('[data-tab="ci"]').click();
    await expect(page.locator('#tab-ci')).toBeVisible();
    await expect(page.locator('#tab-ci')).toContainText('触发与依赖全景图');
    await expect(page.locator('#tab-ci')).toContainText('全景运行日历');
    await expect(page.locator('#tab-ci')).not.toContainText('质量门禁');
    await capture('board-ci-panorama', page.locator('#tab-ci .ci-cal-card'));
    // Drill down into the scheduled Nightly workflow: exclusive job health, metric trend chart, and metric selector.
    await page.locator('#tab-ci .ci-sidebar [data-ci-select="40"]').click();
    await expect(page.locator('#tab-ci [data-ci-mode="single"]')).toBeVisible();
    await expect(page.locator('#tab-ci')).toContainText('Nightly 专属 Job 健康');
    await expect(page.locator('#tab-ci .ci-job-table')).toContainText('npm test ×1');
    const metricChart = page.locator('#tab-ci [data-wf-chart="40"]');
    await expect(metricChart.locator('svg circle.trend-dot')).toHaveCount(7);
    await expect(metricChart.locator('svg circle.sched-miss')).toHaveCount(1);
    const metricSelect = page.locator('#tab-ci select[data-wf-metric="40"]');
    await expect(metricSelect).toHaveValue('m:tests');
    await metricSelect.selectOption('duration');
    await expect(metricChart.locator('svg')).toHaveAttribute('aria-label', /运行耗时/);
    await metricSelect.selectOption('m:tests');
    await capture('board-ci-single', metricChart);
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('the Actions calendar shows run details and keeps the date a reader scrolled to', async ({ page }, testInfo) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const firstSnapshot = Promise.withResolvers(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    f.state.failRunBackfill = true;
    calendarRuns(f.state);
    await f.hook('run-calendar'); await f.boards.drain();
    // An existing board can serve a schema 2 snapshot (no ci.catalog) until its next collection.
    const legacy = (await f.get('/boards/octo/hello/data/snapshot.json')).data;
    legacy.schema_version = 2;
    delete legacy.sections.ci.data.catalog;
    delete legacy.sections.ci.data.topology;
    delete legacy.sections.ci.data.alerts;
    delete legacy.sections.ci.data.workflow_shards;
    legacy.sections.ci.data.lanes = { zone: 'Asia/Shanghai', days: ['2026-01-01'], lanes: {}, order: [] };
    await page.route('**/data/snapshot.json?*', async route => {
      await firstSnapshot.promise;
      await route.fulfill({ json: legacy });
    }, { times: 1 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/boards/');
    await page.locator('a.card').click();
    await page.locator('[data-tab="ci"]').click();
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    firstSnapshot.resolve();
    const legacyCalendar = page.getByRole('table', { name: '近 30 天运行记录' });
    await expect(page.locator('#tab-ci')).toContainText('Workflow 健康');
    expect(errors).toEqual([]);
    await expect(legacyCalendar).toHaveCount(0);
    await page.getByRole('button', { name: '刷新视图' }).click();
    const calendar = page.getByRole('table', { name: '全景运行日历' });
    await expect(calendar).toBeVisible();
    // Switch to 30-day window so uncollected days and horizontal scroll retention are exercised.
    await page.locator('#tab-ci [data-ci-win="30"]').click();
    const latestAttempt = calendar.getByRole('link', { name: /Build packages · pull_request/ });
    await expect(latestAttempt).toHaveText('45s');
    await expect(latestAttempt).toHaveClass(/success/);
    await latestAttempt.hover();
    await expect(page.locator('#tooltip')).toContainText('分支 topic · bcdef01');
    await latestAttempt.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(latestAttempt).toBeFocused();
    await expect(page.locator('#tooltip')).toContainText('23:59:00（Asia/Shanghai）');
    await expect(calendar.locator('.ci-pill.failure').first()).toBeVisible();
    await expect(calendar.locator('td.uncollected').first()).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.locator('.ci-cal-card').scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await latestAttempt.hover();
      await expect(page.locator('#tooltip')).toBeVisible();
    }
    const scroll = page.locator('.ci-panorama-scroll');
    await expect.poll(() => scroll.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    const initialRight = await scroll.evaluate(el => el.scrollLeft);
    await scroll.evaluate(el => { el.scrollLeft = Math.max(0, Math.floor(el.scrollLeft / 2)); });
    const away = await scroll.evaluate(el => el.scrollLeft);
    expect(away).toBeLessThan(initialRight);
    const oldTable = await calendar.elementHandle();
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect.poll(() => oldTable.evaluate(el => el.isConnected)).toBe(false);
    expect(await scroll.evaluate(el => el.scrollLeft)).toBeCloseTo(away, 0);
  } finally { firstSnapshot.resolve(); for (const fn of cleanup.reverse()) await fn(); }
});

test('repository list switches replace legacy board execution and control public visibility before activation', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    f.state.private = true; f.h.store.run('UPDATE installed_repositories SET private=1');
    f.h.store.run(`INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
      VALUES(?,'202','octo/public-project','10','octo',0,1,?)`, f.owner.id, new Date().toISOString());
    await page.goto(f.h.admin + '/#/settings/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const row = id => page.locator(`.global-project-row[data-repository-id="${id}"]`);
    const privateSwitch = row('101').getByRole('switch', { name: 'octo/hello 看板', exact: true });
    const publicSwitch = row('202').getByRole('switch', { name: 'octo/public-project 看板', exact: true });
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(privateSwitch).toBeEnabled();
    await expect(publicSwitch).toHaveAttribute('aria-checked', 'true');
    let writes = 0;
    page.on('request', request => { if (request.method() === 'PATCH' && /\/api\/installations\/\d+\/board$/.test(request.url())) writes++; });
    await privateSwitch.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('项目：octo/hello'); await expect(dialog).toContainText('允许无需登录访问');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
      await expect(dialog.getByRole('button', {name: '取消', exact: true})).toBeInViewport();
    }
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false'); expect(writes).toBe(0);
    await dialog.getByRole('button', {name: '取消', exact: true}).click();
    await expect(row('101').getByRole('status')).toHaveText('已取消公开看板变更'); expect(writes).toBe(0);
    await expect(row('101')).toContainText('未启动');
    // Gate onboarding is gone (#931): the row offers no CI entry of its own.
    await expect(row('101').getByRole('button', { name: '接入门禁', exact: true })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 }); await row('101').scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.route('**/api/installations/101/board', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporary_unavailable"}' }));
    await privateSwitch.click();
    await dialog.getByRole('button', {name: '开启公开看板', exact: true}).click();
    await expect(row('101').getByRole('status')).toContainText('看板保存失败');
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    await page.unroute('**/api/installations/101/board');
    await publicSwitch.click(); await dialog.getByRole('button', {name: '关闭公开看板', exact: true}).click(); await expect(publicSwitch).toHaveAttribute('aria-checked', 'false');
    await privateSwitch.click(); await dialog.getByRole('button', {name: '开启公开看板', exact: true}).click(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(row('101').getByRole('status')).toHaveText('看板已开启；数据公开可访问');
    await f.boards.drain(); await page.reload();
    await expect(row('101').getByRole('link', { name: '查看看板', exact: true })).toBeVisible({ timeout: 10000 });
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(200);
    await page.reload(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'true'); await expect(publicSwitch).toHaveAttribute('aria-checked', 'false');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(privateSwitch).toBeVisible();
    const previousWrites = writes;
    await privateSwitch.click(); await expect(dialog).toContainText('保存后停止对外提供本项目看板');
    await dialog.getByRole('button', {name: '取消', exact: true}).click();
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'true'); expect(writes).toBe(previousWrites);
    await privateSwitch.click(); await dialog.getByRole('button', {name: '关闭公开看板', exact: true}).click(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(404);
    expect((await f.get('/dashboard/data/index.json')).data.repos).toEqual([]);
    expect(f.h.store.get('SELECT count(*) n FROM repositories').n).toBe(0);
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('a public-board choice cannot write after leaving the page that opened it', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  try {
    f.state.private = true; f.h.store.run('UPDATE installed_repositories SET private=1');
    await page.goto(f.h.admin + '/#/settings/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    let writes = 0; page.on('request', request => { if (request.method() === 'PATCH' && request.url().endsWith('/api/installations/101/board')) writes++; });
    await page.getByRole('switch', { name: 'octo/hello 看板', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '开启公开看板？', exact: true }); await expect(dialog).toBeVisible();
    await page.evaluate(() => { location.hash = '#/costs'; }); await expect(page).toHaveURL(/#\/costs$/);
    await dialog.getByRole('button', { name: '开启公开看板', exact: true }).click(); await expect(dialog).toHaveCount(0);
    expect(writes).toBe(0); expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(404);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('project board settings customize title, branch lines, thresholds and tab visibility/order across super_admin and project_admin', async ({ page }) => {
  const cleanup = [];
  let listenerUrl = '';
  const f = await publicBoardFixture(
    { after: fn => cleanup.push(fn) },
    undefined,
    { independentOrigin: false },
    store => ({
      onboarding: new Onboarding(store, {
        probe: async url => {
          const parsed = new URL(url);
          if (parsed.origin !== 'https://boards.example.com') return { status: 502, body: 'unreachable' };
          const res = await fetch(listenerUrl + parsed.pathname + parsed.search, {
            headers: { Connection: 'close' },
          });
          return { status: res.status, body: await res.text() };
        },
      }),
    }),
  );
  listenerUrl = f.h.webhook;
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    // Activate octo/hello as a managed project and seed a project_admin scoped to repo 101.
    const overviewUrl = f.h.admin + '/#/projects/101/overview/health';
    const overviewBoard = page.getByRole('region', { name: '公开看板', exact: true });
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const editorPassword = testPassword();
    const editorRes = await f.admin('/api/users', 'POST', {
      username: 'board-editor',
      password: editorPassword,
      role: 'project_admin',
      repository_ids: ['101'],
    });
    expect(editorRes.status).toBe(201);

    // Add a release/1.2 CI run so branch_lines customization shows the branch-line switcher on the CI tab.
    const now = new Date().toISOString();
    f.state.extraRuns.push({
      id: 950,
      name: 'Release CI',
      workflow_id: 21,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      head_branch: 'release/1.2',
      head_sha: 'b'.repeat(40),
      run_attempt: 1,
      created_at: now,
      run_started_at: now,
      updated_at: now,
      html_url: 'https://github.com/octo/hello/actions/runs/950',
      pull_requests: [],
    });

    // 1. Super admin configures and clears independent board origin on #/settings/access.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/settings/access');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const boardOriginCard = page.locator('#settings-panel .side-card').filter({
      has: page.getByRole('heading', { name: '公开看板独立域名', exact: true }),
    });
    await expect(boardOriginCard).toContainText('未配置（公开看板未启用）');
    // Without an independent board origin, console host serves 404 on board paths (no single-domain fallback).
    expect((await fetch(f.h.webhook + '/boards/octo/hello/')).status).toBe(404);
    await boardOriginCard.getByLabel('公开看板独立 HTTPS 域名', { exact: true }).fill('https://boards.example.com');
    await boardOriginCard.getByRole('button', { name: '检查并保存', exact: true }).click();
    await expect(boardOriginCard).toContainText('https://boards.example.com');
    await expect(boardOriginCard).toContainText('控制台已验证地址');
    await boardOriginCard.getByRole('button', { name: '清除独立域名', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '清除', exact: true }).click();
    await expect(boardOriginCard).toContainText('未配置（公开看板未启用）');
    expect((await fetch(f.h.webhook + '/boards/octo/hello/')).status).toBe(404);

    await page.goto(overviewUrl);
    await expect(overviewBoard).toContainText('已启用 · 暂不可用');
    await expect(overviewBoard).toContainText('待配置独立看板域名');
    await expect(overviewBoard.getByRole('link')).toHaveCount(1);

    // Point independent board origin at local http://localhost:<port> so the browser can exercise the live public board.
    const localBoardOrigin = f.h.webhook.replace('://127.0.0.1:', '://localhost:');
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: localBoardOrigin, checked_at: new Date().toISOString() }),
    );

    // 2. Super admin customizes project board settings on #/projects/101/members?tab=board (legacy #/projects/101/board redirects).
    await page.goto(f.h.admin + '/#/projects/101/board');
    await expect(page).toHaveURL(/#\/projects\/101\/members\?tab=board$/);
    await expect(page.getByRole('heading', { name: '公开状态与访问入口', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '基础看板配置', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();
    await expect(page.locator('.project-board-page a[href="#/settings/access"]')).toHaveCount(0);

    const maxTitle = 'A'.repeat(64);
    await page.getByLabel('看板副标题 / 部署标签', { exact: true }).fill(maxTitle);
    await page.getByLabel('陈旧 Issue 天数', { exact: true }).fill('45');
    await page.getByLabel('PR 待评审超期天数', { exact: true }).fill('5');
    await page.getByLabel('PR 闲置天数', { exact: true }).fill('21');
    await page.getByRole('button', { name: '添加分支线', exact: true }).click();
    await page.getByLabel('标识符 #1', { exact: true }).fill('release-1-2');
    await page.getByLabel('分支名 #1', { exact: true }).fill('release/1.2');
    await page.getByLabel('GitHub 用户名列表', { exact: true }).fill('alice\nbob');

    // Hide Issue tab and move CI tab to the top.
    await page.locator('[data-board-tab="issues"] input[type="checkbox"]').uncheck();
    for (let i = 0; i < 3; i++) {
      await page.locator('[data-board-tab="ci"] button[data-move="up"]').click();
    }

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `board-settings-${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: '保存看板配置', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('看板配置已保存');
    await page.reload();
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue(maxTitle);
    await expect(page.getByLabel('标识符 #1', { exact: true })).toHaveValue('release-1-2');
    await f.boards.drain();

    // Super admin controls public visibility inside #/projects/101/admin.
    await page.goto(f.h.admin + '/#/projects/101/admin');
    await expect(page.getByTestId('admin-board-visibility').getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();

    // 3. Single-repo public board & /boards/ index render max-length title_label without horizontal overflow at 390px and 1440px,
    // plus customized tab order/visibility, branch lines, and legacy 404 manifest fallback.
    await page.goto(localBoardOrigin + '/boards/');
    await expect(page.locator('.card .label')).toHaveText(maxTitle);
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `boards-index-${width}`).toBe(true);
    }
    await page.goto(localBoardOrigin + '/boards/octo/hello/');
    await expect(page.locator('.brand-title')).toHaveText(`${maxTitle} · GitHub 状态看板`);
    await expect(page.locator('#tabs a')).toHaveText(['CI', '总览', 'PR']);
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#tab-ci')).toBeVisible();
    await expect(page.locator('#tab-ci [data-line="main"]')).toBeVisible();
    await expect(page.locator('#tab-ci [data-line="release-1-2"]')).toBeVisible();
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `board-max-title-${width}`).toBe(true);
    }

    // Navigating to a hidden tab hash snaps cleanly to the first enabled tab (#ci).
    await page.goto(localBoardOrigin + '/boards/octo/hello/#issues');
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    await expect(page).toHaveURL(/#ci$/);

    // Legacy snapshot fallback: when manifest.json returns 404, all 4 built-in tabs still render cleanly.
    await page.route('**/data/manifest.json?*', route => route.fulfill({ status: 404, body: 'not found' }), { times: 1 });
    await page.goto(localBoardOrigin + '/boards/octo/hello/');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);

    // 4. project_admin can self-service toggle public board visibility (with confirmation dialog),
    // manage basic config and reset defaults, without seeing any global settings link.
    await page.context().clearCookies();
    await page.goto(overviewUrl);
    await page.getByLabel('用户名', { exact: true }).fill('board-editor');
    await page.getByLabel('密码', { exact: true }).fill(editorPassword);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const boardUrl = localBoardOrigin + '/boards/octo/hello/';
    const boardLink = overviewBoard.getByRole('link', { name: boardUrl, exact: true });
    await expect(overviewBoard).toContainText('已启用');
    await expect(boardLink).toHaveAttribute('href', boardUrl);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(boardLink).toBeVisible();
      expect(await overviewBoard.evaluate(el => el.scrollWidth <= el.clientWidth), `overview-board-${width}`).toBe(true);
    }
    const [publicPage] = await Promise.all([page.waitForEvent('popup'), boardLink.click()]);
    await expect(publicPage).toHaveURL(boardUrl);
    await publicPage.close();
    await overviewBoard.getByRole('link', { name: '看板设置', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/members\?tab=board$/);
    await expect(page.getByRole('heading', { name: '基础看板配置', exact: true })).toBeVisible();
    const closeBoardBtn = page.getByRole('button', { name: '关闭公开看板', exact: true });
    await expect(closeBoardBtn).toBeVisible();
    await expect(page.locator('.project-board-page a[href="#/settings/access"]')).toHaveCount(0);
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue(maxTitle);

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `project-admin-open-${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Cancel inside confirmation dialog must not issue a write.
    const visibilityWrites = [];
    page.on('request', req => {
      if (req.method() === 'PATCH' && req.url().endsWith('/api/repositories/101/board')) visibilityWrites.push(req.url());
    });
    await closeBoardBtn.click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toContainText('项目：octo/hello');
    await expect(confirmDialog).toContainText('保存后停止对外提供本项目看板');
    await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(closeBoardBtn).toBeVisible();
    expect(visibilityWrites).toHaveLength(0);

    // Confirm closing public board -> switches button to 开启公开看板, hides 立即重新采集, and stops public serving.
    await closeBoardBtn.click();
    await confirmDialog.getByRole('button', { name: '关闭公开看板', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('已关闭公开看板');
    const openBoardBtn = page.getByRole('button', { name: '开启公开看板', exact: true });
    await expect(openBoardBtn).toBeVisible();
    await expect(page.getByRole('button', { name: '立即重新采集', exact: true })).toHaveCount(0);
    expect(visibilityWrites).toHaveLength(1);
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(404);

    await page.goto(overviewUrl);
    await expect(overviewBoard).toContainText('已关闭');
    await expect(overviewBoard.getByRole('link')).toHaveCount(1);
    await overviewBoard.getByRole('link', { name: '看板设置', exact: true }).click();

    // Re-enable public board with confirmation dialog -> restores direct link, collect button, and live snapshot.
    await openBoardBtn.click();
    await expect(confirmDialog).toContainText('允许无需登录访问');
    await confirmDialog.getByRole('button', { name: '开启公开看板', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('已开启公开看板');
    await expect(page.getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '立即重新采集', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '打开 octo/hello 公开看板' })).toBeVisible();
    expect(visibilityWrites).toHaveLength(2);
    await f.boards.drain();
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(200);

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `project-admin-reopen-${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: '恢复默认配置', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '恢复并保存', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('已恢复默认看板配置');
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue('');

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('independent public board origin redirects console board routes and isolates cookies and APIs', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    await f.hook('independent-origin-init');
    await f.boards.drain();
    const port = new URL(f.h.webhook).port;
    const boardOrigin = `http://localhost:${port}`;
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
    );

    // Log in on the console origin (127.0.0.1) so the browser holds a live console session cookie.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/settings/access');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText(boardOrigin);
    expect((await page.context().cookies(f.h.admin)).length).toBeGreaterThan(0);

    // Visiting a public board path on the console origin redirects 307 to the independent board origin.
    await page.goto(f.h.admin + '/boards/octo/hello/?tab=ci');
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/\\?tab=ci`));
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);

    // Independent board origin carries zero console cookies and rejects all console/API routes with 404.
    expect(await page.context().cookies(boardOrigin)).toEqual([]);
    const apiStatus = await page.evaluate(async () => (await fetch('/api/auth/me')).status);
    expect(apiStatus).toBe(404);
    const healthStatus = await page.evaluate(async () => (await fetch('/healthz')).status);
    expect(healthStatus).toBe(404);

    // Root path on the independent board origin redirects to /dashboard/ on the same origin.
    await page.goto(boardOrigin + '/');
    await expect(page).toHaveURL(boardOrigin + '/dashboard/');
    await expect(page.getByRole('link', { name: /octo\/hello/ }).first()).toBeVisible();
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('console manages project board scripts and custom static-site tabs end-to-end without horizontal overflow', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const port = new URL(f.h.webhook).port;
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: `http://localhost:${port}`, checked_at: new Date().toISOString() }),
    );
    await f.hook('console-static-tabs-init');
    await f.boards.drain();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/projects/101/board');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const scriptsCard = page.getByTestId('board-scripts-card');
    const extCard = page.getByTestId('board-extensions-card');
    await expect(scriptsCard).toBeVisible();
    await expect(extCard).toBeVisible();

    // 1. Create and edit a script inside the project-level independent board scripts directory.
    await page.getByTestId('board-script-create-btn').click();
    await expect(page.getByTestId('board-script-editor')).toBeVisible();
    await scriptsCard.locator('input[name="board_script_path"]').fill('scripts/build.sh');
    await scriptsCard.locator('input[name="board_script_exec"]').check();
    await scriptsCard.locator('textarea[name="board_script_content"]').fill('#!/usr/bin/env bash\nmkdir -p "$BOARD_OUT_DIR"\necho "<h1>OK</h1>" > "$BOARD_OUT_DIR/index.html"\n');
    await page.getByTestId('board-script-save-btn').click();
    await expect(scriptsCard).toContainText('已保存看板脚本 scripts/build.sh');
    await expect(scriptsCard.locator('[data-script-path="scripts/build.sh"]')).toContainText('可执行 (+x)');

    // 2. Create a custom static-site tab referencing $BOARD_SCRIPTS_DIR with push paths filter and SPA routing.
    await page.getByTestId('board-ext-create-btn').click();
    const editor = page.getByTestId('board-extension-editor');
    await expect(editor).toBeVisible();
    await editor.locator('input[name="ext_slug"]').fill('docs');
    await editor.locator('input[name="ext_title"]').fill('项目文档');
    await editor.locator('select[name="ext_routing_mode"]').selectOption('spa');
    await editor.locator('input[name="ext_command"]').fill('bash "$BOARD_SCRIPTS_DIR/scripts/build.sh"');
    await editor.locator('input[name="ext_output_dir"]').fill('dist');
    await editor.locator('input[name="ext_cron"]').fill('30 2 * * *');
    await editor.getByRole('button', { name: '添加 Webhook 规则', exact: true }).click();
    await editor.locator('input[name="wh_paths_0"]').fill('docs/**, README.md');

    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `static-tab-editor-${width}`).toBe(true);
    }

    await page.getByTestId('board-ext-save-btn').click();
    await expect(editor).toContainText('静态标签「项目文档」已创建');
    await editor.getByRole('button', { name: '← 返回静态标签列表', exact: true }).click();
    await expect(extCard.locator('[data-ext-slug="docs"]')).toContainText('SPA 回退');
    await expect(extCard.locator('[data-ext-slug="docs"]')).toContainText('$BOARD_REPO_DIR/dist');
    await expect(extCard.locator('[data-ext-slug="docs"]')).toContainText('push(docs/**, README.md)');

    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `static-tab-list-${width}`).toBe(true);
    }

    // 3. Delete the board script cleanly via confirm dialog.
    await scriptsCard.locator('[data-script-path="scripts/build.sh"]').getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(scriptsCard).toContainText('已删除脚本 scripts/build.sh');
    await expect(scriptsCard.locator('[data-script-path="scripts/build.sh"]')).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('custom static-site tabs support zero-intrusive ResizeObserver auto-height, static/spa hosting, optional postMessage bridge, and shared-origin isolation', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const port = new URL(f.h.webhook).port;
    const boardOrigin = `http://localhost:${port}`;
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
    );
    await f.hook('static-tabs-e2e-init');
    await f.boards.drain();

    // 1. Register two custom static-site tabs: a plain static docs site (no postMessage code) and an SPA app with optional postMessage bridge.
    const plainCreated = await f.admin('/api/repositories/101/board/extensions', 'POST', {
      slug: 'plain-docs',
      title: '纯静态文档',
      sort_order: 10,
      enabled: true,
      command: 'echo ok',
      routing_mode: 'static',
    });
    expect(plainCreated.status).toBe(201);

    const spaCreated = await f.admin('/api/repositories/101/board/extensions', 'POST', {
      slug: 'prod-metrics',
      title: '生产监控',
      sort_order: 20,
      enabled: true,
      command: 'echo ok',
      routing_mode: 'spa',
    });
    expect(spaCreated.status).toBe(201);

    // 2. Seed published static sites under board/apps/<slug>/ in the active snapshot.
    const activeJob = f.h.store.get('SELECT active_path FROM public_board_jobs WHERE repository_id=?', '101');
    const plainDir = join(String(activeJob.active_path), 'board/apps/plain-docs');
    const spaDir = join(String(activeJob.active_path), 'board/apps/prod-metrics');
    await mkdir(join(plainDir, 'guide'), { recursive: true });
    await mkdir(spaDir, { recursive: true });

    // Plain static HTML page with ZERO postMessage calls: tests zero-intrusive parent ResizeObserver auto-height (grow & shrink).
    await writeFile(
      join(plainDir, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>纯静态文档</title></head>
<body style="margin:0;padding:16px;font-family:system-ui,sans-serif">
  <h1>零侵入自适应静态页</h1>
  <button id="toggle-tall" type="button">切换展开</button>
  <div id="tall-box" style="height:260px;background:#eef2f7;margin-top:12px">compact</div>
  <script>
    let expanded = false;
    document.getElementById('toggle-tall').addEventListener('click', () => {
      expanded = !expanded;
      const box = document.getElementById('tall-box');
      box.style.height = expanded ? '980px' : '260px';
      box.textContent = expanded ? 'expanded' : 'compact';
    });
  </script>
</body>
</html>`,
      'utf8',
    );
    await writeFile(join(plainDir, 'guide/index.html'), '<!doctype html><html><body><h1 id="guide-ok">嵌套文档指南</h1></body></html>', 'utf8');
    await writeFile(join(plainDir, '404.html'), '<!doctype html><html><body><h1 id="custom-404">自定义 404 页面</h1></body></html>', 'utf8');

    // Interactive SPA static site using optional board:hash + board:resize postMessage bridge & local JSON asset.
    await writeFile(
      join(spaDir, 'metrics.json'),
      JSON.stringify({ service: 'gateway', p99_ms: 42 }),
      'utf8',
    );
    await writeFile(
      join(spaDir, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>生产监控</title></head>
<body style="margin:0;padding:16px;font-family:system-ui,sans-serif">
  <h1 id="app-title">生产实时监控</h1>
  <div id="metrics">loading</div>
  <div id="active-view">overview</div>
  <button id="go-errors" type="button">查看异常详情</button>
  <script src="./app.js"></script>
</body>
</html>`,
      'utf8',
    );
    await writeFile(
      join(spaDir, 'app.js'),
      `(async () => {
  const slug = location.pathname.split('/apps/')[1]?.split('/')[0] || '';
  const viewEl = document.getElementById('active-view');
  const metricsEl = document.getElementById('metrics');
  const applyView = (raw) => {
    const view = (raw || '').replace(/^#/, '') || 'overview';
    viewEl.textContent = 'view:' + view;
    const height = view === 'errors' ? 1120 : 780;
    window.parent.postMessage({ type: 'board:resize', slug, height }, location.origin);
  };
  const res = await fetch('./metrics.json', { cache: 'no-store' });
  const data = await res.json();
  metricsEl.textContent = data.service + ' p99=' + data.p99_ms + 'ms';
  applyView(location.hash);
  document.getElementById('go-errors').addEventListener('click', () => {
    history.replaceState(null, '', '#errors');
    applyView('errors');
    window.parent.postMessage({ type: 'board:hash', slug, hash: 'errors', push: true }, location.origin);
  });
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data?.type === 'board:hash' && typeof ev.data.hash === 'string') {
      const target = ev.data.hash ? '#' + ev.data.hash : '';
      if (location.hash !== target) history.replaceState(null, '', target || (location.pathname + location.search));
      applyView(ev.data.hash);
    }
  });
})();`,
      'utf8',
    );
    await f.boards.syncManifestAndPruneExtension('101');

    // 3. Log in on the console origin (127.0.0.1) so the browser holds a live console session cookie.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/projects/101/board');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByTestId('board-extensions-card')).toBeVisible();
    expect((await page.context().cookies(f.h.admin)).length).toBeGreaterThan(0);

    // 4. Open the plain static tab: verify zero-intrusive ResizeObserver grows AND shrinks iframe height without postMessage!
    await page.goto(`${boardOrigin}/boards/octo/hello/#plain-docs`);
    await expect(page.locator('#tabs a[data-tab="plain-docs"]')).toHaveText('纯静态文档');
    const plainFrameEl = page.locator('iframe[data-ext-app-frame="plain-docs"]');
    const plainFrame = page.frameLocator('iframe[data-ext-app-frame="plain-docs"]');
    await expect(plainFrame.locator('#tall-box')).toHaveText('compact');
    await expect(page.locator('[data-ext-app-loading="plain-docs"]')).toBeHidden();

    const compactHeight = await plainFrameEl.evaluate(el => parseInt(getComputedStyle(el).height, 10));
    expect(compactHeight).toBeGreaterThanOrEqual(280);
    expect(compactHeight).toBeLessThan(650);

    await plainFrame.locator('#toggle-tall').click();
    await expect(plainFrame.locator('#tall-box')).toHaveText('expanded');
    await expect.poll(() => plainFrameEl.evaluate(el => parseInt(getComputedStyle(el).height, 10))).toBeGreaterThan(1000);

    await plainFrame.locator('#toggle-tall').click();
    await expect(plainFrame.locator('#tall-box')).toHaveText('compact');
    await expect.poll(() => plainFrameEl.evaluate(el => parseInt(getComputedStyle(el).height, 10))).toBeLessThan(650);

    // 5. Switch to the SPA tab and verify postMessage board:hash / board:resize, keep-alive, cookie isolation, and responsive layout.
    await page.goto(`${boardOrigin}/boards/octo/hello/#prod-metrics/overview`);
    await expect(page.locator('#tabs a[data-tab="prod-metrics"]')).toHaveText('生产监控');
    const spaFrameEl = page.locator('iframe[data-ext-app-frame="prod-metrics"]');
    const spaFrame = page.frameLocator('iframe[data-ext-app-frame="prod-metrics"]');
    await expect(spaFrame.locator('#metrics')).toHaveText('gateway p99=42ms');
    await expect(spaFrame.locator('#active-view')).toHaveText('view:overview');
    await expect(spaFrameEl).toHaveCSS('height', '780px');

    expect(await page.context().cookies(boardOrigin)).toEqual([]);
    const iframeApiStatus = await spaFrame.locator('body').evaluate(async () => (await fetch('/api/auth/me')).status);
    expect(iframeApiStatus).toBe(404);

    await spaFrameEl.evaluate((el) => { el.dataset.liveStamp = 'keep-alive-1'; });
    await spaFrame.locator('#go-errors').click();
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/#prod-metrics/errors$`));
    await expect(spaFrameEl).toHaveCSS('height', '1120px');
    await expect(page.locator('a[data-ext-app-open="prod-metrics"]')).toHaveAttribute('href', /#errors$/);
    expect(await spaFrameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/#prod-metrics/overview$`));
    await expect(spaFrame.locator('#active-view')).toHaveText('view:overview');
    await expect(spaFrameEl).toHaveCSS('height', '780px');
    expect(await spaFrameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect(spaFrame.locator('#metrics')).toHaveText('gateway p99=42ms');
    expect(await spaFrameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: `static-tab-${width}` }).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Explicit reload replaces the iframe cleanly.
    await page.locator('[data-ext-app-reload="prod-metrics"]').click();
    await expect(spaFrame.locator('#metrics')).toHaveText('gateway p99=42ms');
    expect(await spaFrameEl.getAttribute('data-live-stamp')).toBeNull();

    // 6. Direct static hosting checks: subdir default index.html, static 404.html, and SPA fallback route.
    await page.goto(`${boardOrigin}/boards/octo/hello/apps/plain-docs/guide`);
    await expect(page).toHaveURL(`${boardOrigin}/boards/octo/hello/apps/plain-docs/guide/`);
    await expect(page.locator('#guide-ok')).toHaveText('嵌套文档指南');

    const res404 = await page.goto(`${boardOrigin}/boards/octo/hello/apps/plain-docs/does-not-exist`);
    expect(res404?.status()).toBe(404);
    await expect(page.locator('#custom-404')).toHaveText('自定义 404 页面');

    const spaRouteRes = await page.goto(`${boardOrigin}/boards/octo/hello/apps/prod-metrics/deep/client/route`);
    expect(spaRouteRes?.status()).toBe(200);
    await expect(page.locator('#app-title')).toHaveText('生产实时监控');

    // 7. Clearing the independent board origin immediately returns 404 across ALL board routes (zero single-domain fallback).
    f.h.store.run("DELETE FROM settings WHERE key='public_board.origin'");
    const clearedBoardRes = await page.goto(`${f.h.webhook}/boards/octo/hello/#prod-metrics`);
    expect(clearedBoardRes?.status()).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/`)).status).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/apps/prod-metrics/`)).status).toBe(404);
    expect((await fetch(`${f.h.webhook}/dashboard/`)).status).toBe(404);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('CI panorama displays trigger topology, expandable calendar, single workflow drill-down and Schema 5 fallback at 1440px and 390px', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const contrastRatio = (fg, bg) => {
    const parseRgb = (css) => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css || '');
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    };
    const lum = ([r, g, b]) => {
      const [rl, gl, bl] = [r, g, b].map(v => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
    };
    const l1 = lum(parseRgb(fg)), l2 = lum(parseRgb(bg));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  try {
    panoramaWorkflows(f.state);
    await f.hook('panorama-e2e');
    await f.boards.drain();

    // 1. Schema 5 legacy snapshot gracefully degrades without throwing.
    const liveSnap = (await f.get('/boards/octo/hello/data/snapshot.json')).data;
    const schema5 = structuredClone(liveSnap);
    schema5.schema_version = 5;
    delete schema5.sections.ci.data.catalog;
    delete schema5.sections.ci.data.topology;
    delete schema5.sections.ci.data.alerts;
    delete schema5.sections.ci.data.workflow_shards;
    await page.route('**/data/snapshot.json?*', route => route.fulfill({ json: schema5 }), { times: 1 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/boards/octo/hello/#ci');
    await expect(page.locator('#tab-ci')).toContainText('Workflow 健康');
    await expect(page.locator('#tab-ci .ci-shell')).toHaveCount(0);

    // 2. Live Schema 6 Panorama at 1440px.
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="panorama"]')).toBeVisible();
    const sidebar = page.locator('#tab-ci .ci-sidebar');
    await expect(sidebar.locator('.ci-side-all')).toHaveAttribute('aria-current', 'page');
    await expect(sidebar).toContainText('CI Checks');
    await expect(sidebar).toContainText('Nightly E2E');
    await expect(sidebar).toContainText('_reusable-unit.yml');
    await expect(sidebar).toContainText('Stale Check');
    await expect(sidebar).toContainText('Legacy Bench');

    // Top CI alert strip shows independent Nightly E2E main streak + disabled_inactivity Stale Check + isolated YAML error badge.
    const alerts = page.locator('#tab-ci .ci-alert-strip');
    await expect(alerts).toContainText('Nightly E2E');
    await expect(alerts).toContainText('连败 2 次');
    await expect(alerts).toContainText('Stale Check');
    await expect(alerts).toContainText('1 个 YAML 解析异常');

    // Compact SVG topology renders 3 columns, supports filter + collapse/expand + hover linkage.
    const topoSvg = page.locator('#tab-ci .ci-topo-svg');
    await expect(topoSvg).toBeVisible();
    await expect(topoSvg).toContainText('workflow_call');
    await expect(topoSvg).toContainText('workflow_run');
    await page.locator('#tab-ci .ci-topo-card [data-ci-topo-filter="scheduled"]').click();
    await expect(topoSvg.locator('.topo-wf[data-wf-key="102"]')).toHaveCount(1);
    await expect(topoSvg.locator('.topo-wf[data-wf-key="101"]')).toHaveCount(0);
    await page.locator('#tab-ci .ci-topo-card [data-ci-topo-filter="all"]').click();
    await page.locator('#tab-ci [data-ci-topo-toggle]').click();
    await expect(topoSvg).toHaveCount(0);
    await page.locator('#tab-ci [data-ci-topo-toggle]').click();
    await expect(topoSvg).toBeVisible();

    // Panorama calendar: Nightly E2E auto-expanded with event x branch sub-rows and inline aligned Publish Report downstream row.
    const cal = page.locator('#tab-ci .ci-panorama-table');
    await expect(cal.locator('.ci-sub-row[data-parent-wf="102"]')).toHaveCount(3);
    await expect(cal.locator('.ci-sub-downstream[data-parent-wf="102"]')).toContainText('Publish Report');
    await expect(cal).toContainText('Docs Preview');
    await expect(cal).toContainText('近 30 天未触发');

    // Switch grouping to by-branch and flat, then back to trigger.
    await page.locator('#tab-ci [data-ci-group="branch"]').click();
    await expect(cal).toContainText('release/2.0');
    await page.locator('#tab-ci [data-ci-group="flat"]').click();
    await expect(cal.locator('.ci-cal-row')).toHaveCount(8);
    await page.locator('#tab-ci [data-ci-group="trigger"]').click();

    // Sidebar search and quick filter chips.
    await sidebar.locator('[data-ci-search]').fill('nightly');
    await expect(sidebar.locator('.ci-side-item')).toHaveCount(1);
    await sidebar.locator('[data-ci-search]').fill('');
    await sidebar.locator('[data-ci-sfilter="gate"]').click();
    await expect(sidebar.locator('.ci-side-item')).toHaveCount(1);
    await expect(sidebar.locator('.ci-side-item')).toContainText('CI Checks');
    await sidebar.locator('[data-ci-sfilter="all"]').click();

    // Verify WCAG AA contrast on active sidebar item & run pills.
    const contrastSample = await page.evaluate(() => {
      const sideAll = document.querySelector('#tab-ci .ci-side-all.active');
      const okPill = document.querySelector('#tab-ci .ci-pill.success');
      const badPill = document.querySelector('#tab-ci .ci-pill.failure');
      const read = (el) => {
        if (!el) return null;
        const s = getComputedStyle(el);
        return { fg: s.color, bg: s.backgroundColor };
      };
      return { sideAll: read(sideAll), okPill: read(okPill), badPill: read(badPill) };
    });
    expect(contrastRatio(contrastSample.sideAll.fg, contrastSample.sideAll.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(contrastSample.okPill.fg, contrastSample.okPill.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(contrastSample.badPill.fg, contrastSample.badPill.bg)).toBeGreaterThanOrEqual(4.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 3. Drill into Single Workflow Detail (Nightly E2E -> #ci/102).
    await sidebar.locator('[data-ci-select="102"]').click();
    await expect(page).toHaveURL(/#ci\/102$/);
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="single"]')).toBeVisible();
    await expect(page.locator('#tab-ci .ci-wf-header')).toContainText('每日 02:00');
    await expect(page.locator('#tab-ci .ci-wf-header')).toContainText('uses: _reusable-unit.yml');
    await expect(page.locator('#tab-ci .ci-wf-header')).toContainText('触发 → Publish Report');
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('2次');
    await expect(page.locator('#tab-ci .ci-job-table')).toContainText('e2e-real-scenarios');
    await expect(page.locator('#tab-ci .ci-job-table')).toContainText('Run scenario suite ×2');
    await expect(page.locator('#tab-ci [data-wf-chart="102"] svg')).toBeVisible();
    await expect(page.locator('#tab-ci .ci-run-detail-row')).toHaveCount(1);

    // Filter Single Workflow by branch release/2.0 -> KPIs and calendar update dynamically to 100% / 0 streak.
    await page.locator('#tab-ci [data-ci-dbranch="release/2.0"]').click();
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('100.0%');
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('0次');
    await page.locator('#tab-ci [data-ci-dbranch=""]').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 4. Narrow screen 390px: zero horizontal overflow, mobile switcher >= 44px, drawer toggles cleanly across both views.
    for (const [width, height] of [[390, 844], [390, 640]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `single-${width}x${height}`).toBe(true);
      const mobileToggle = page.locator('#tab-ci [data-ci-mobile-drawer]');
      await expect(mobileToggle).toBeVisible();
      const box = await mobileToggle.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await page.locator('#tab-ci [data-ci-mobile-drawer]').click();
    await expect(sidebar).toBeVisible();
    await sidebar.locator('.ci-side-all').click();
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="panorama"]')).toBeVisible();
    await nextFrames(page, 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'panorama-390').toBe(true);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});
