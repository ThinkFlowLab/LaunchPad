import { test, expect } from '@playwright/test';
import { nextFrames } from '../helpers/settle.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { calendarRuns, panoramaWorkflows, publicBoardFixture, scheduledNightly } from '../../fixtures/public-board-fixtures.mjs';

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
    f.state.extraIssues.push({
      number: 7,
      title: 'On-demand Kanban Card',
      html_url: 'https://github.com/octo/hello/issues/7',
      state: 'open',
      user: { login: 'alice', type: 'User' },
      labels: [{ name: 'perf', color: '0e8a16' }],
      assignees: [],
      milestone: null,
      comments: 1,
      created_at: new Date(Date.now() - 86400_000).toISOString(),
      updated_at: new Date().toISOString(),
      closed_at: null,
      body: 'Lazy detail drawer markdown body',
      reactions: { total_count: 0 },
    });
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
    const boardDataRequests = [];
    page.on('request', req => {
      const u = req.url();
      if (u.includes('/boards/octo/hello/data/')) boardDataRequests.push(u);
    });
    await page.getByRole('link', { name: '单仓看板', exact: true }).click();
    await expect(page).toHaveURL(f.boardOrigin + '/boards/');
    await page.locator('a.card').click();
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);
    await expect(page.locator('#meta')).not.toContainText('载入中');
    await expect(page.locator('#tab-overview')).toContainText('流水线');
    await expect(page.locator('#tab-overview')).toContainText('CI');
    // Overview & table views must not eagerly fetch split board.json or details.json.
    expect(boardDataRequests.some(u => u.includes('/data/board.json'))).toBe(false);
    expect(boardDataRequests.some(u => u.includes('/data/details.json'))).toBe(false);
    await capture('board-overview');
    // Switching Issues list to Kanban view lazily fetches versioned board.json, and opening a card drawer lazily fetches details.json.
    await page.locator('[data-tab="issues"]').click();
    await expect(page.locator('#tab-issues')).toContainText('On-demand Kanban Card');
    expect(boardDataRequests.some(u => u.includes('/data/board.json'))).toBe(false);
    await page.locator('#tab-issues [data-work-view="issues"] button[data-val="board"]').click();
    await expect(page.locator('#tab-issues .bcard[data-id="issue:7"]')).toBeVisible();
    expect(boardDataRequests.some(u => /\/data\/board\.json\?v=/.test(u))).toBe(true);
    expect(boardDataRequests.some(u => u.includes('/data/details.json'))).toBe(false);
    await page.locator('#tab-issues .bcard[data-id="issue:7"] [data-open="issue:7"]').click();
    await expect(page.locator('#drawer')).toContainText('Lazy detail drawer markdown body');
    expect(boardDataRequests.some(u => /\/data\/details\.json\?v=/.test(u))).toBe(true);
    await page.locator('#drawer [data-baction="close-drawer"]').click();
    await page.locator('#tab-issues [data-work-view="issues"] button[data-val="table"]').click();
    await page.locator('[data-tab="ci"]').click();
    await expect(page.locator('#tab-ci')).toBeVisible();
    // The CI tab opens on the health overview and the CI list; the topology stays below.
    await expect(page.getByTestId('ci-health-overview')).toContainText('个启用中的 CI');
    await expect(page.getByTestId('ci-list')).toContainText('Nightly');
    await expect(page.locator('#tab-ci')).toContainText('触发与依赖全景图');
    await expect(page.locator('#tab-ci')).not.toContainText('质量门禁');
    await capture('board-ci-overview', page.getByTestId('ci-list'));
    // Drill down into the scheduled Nightly workflow: exclusive job health, metric trend chart, and metric selector.
    await page.getByTestId('ci-list').locator('[data-ci-select="40"]').click();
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
    // The live snapshot opens on the CI list; the calendar is one click away.
    await page.locator('#tab-ci [data-ci-list-view="calendar"]').click();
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
    await f.h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: new Date().toISOString() });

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
    await f.h.store.settings.set('public_board.origin', { origin: `http://localhost:${port}`, checked_at: new Date().toISOString() });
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
    await f.h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: new Date().toISOString() });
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
    const [activeJob] = await f.h.store.pg.sql`SELECT active_path FROM public_board_jobs WHERE repository_id='101'`;
    const activePath = activeJob?.active_path;
    expect(isAbsolute(activePath ?? ''), 'Board collection must publish a snapshot before seeding static sites').toBe(true);
    const plainDir = join(activePath, 'board/apps/plain-docs');
    const spaDir = join(activePath, 'board/apps/prod-metrics');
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

    // 4. Open the plain static tab: verify zero-intrusive ResizeObserver grows AND shrinks iframe height without postMessage,
    //    AND verify staying on a custom extension tab only fetches manifest.json (skips snapshot.json & delivery-health.json)!
    const extDataRequests = [];
    page.on('request', req => {
      const u = req.url();
      if (u.includes('/boards/octo/hello/data/')) extDataRequests.push(u);
    });
    await page.goto(`${boardOrigin}/boards/octo/hello/#plain-docs`);
    await expect(page.locator('#tabs a[data-tab="plain-docs"]')).toHaveText('纯静态文档');
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#meta')).not.toContainText('载入中');
    const plainFrameEl = page.locator('iframe[data-ext-app-frame="plain-docs"]');
    const plainFrame = page.frameLocator('iframe[data-ext-app-frame="plain-docs"]');
    await expect(plainFrame.locator('#tall-box')).toHaveText('compact');
    await expect(page.locator('[data-ext-app-loading="plain-docs"]')).toBeHidden();
    expect(extDataRequests.some(u => u.includes('/data/manifest.json'))).toBe(true);
    expect(extDataRequests.some(u => u.includes('/data/snapshot.json'))).toBe(false);
    expect(extDataRequests.some(u => u.includes('/data/delivery-health.json'))).toBe(false);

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

    // Switching back from a custom extension tab to a built-in tab lazily loads snapshot.json?v=...
    await page.locator('#tabs a[data-tab="overview"]').click();
    await expect(page.locator('#tab-overview')).toContainText('流水线');
    expect(extDataRequests.some(u => /\/data\/snapshot\.json\?v=/.test(u))).toBe(true);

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
    await f.h.store.settings.remove('public_board.origin');
    const clearedBoardRes = await page.goto(`${f.h.webhook}/boards/octo/hello/#prod-metrics`);
    expect(clearedBoardRes?.status()).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/`)).status).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/apps/prod-metrics/`)).status).toBe(404);
    expect((await fetch(`${f.h.webhook}/dashboard/`)).status).toBe(404);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('CI tab leads from health overview and problems to the CI list, calendar, topology and single workflow detail, with Schema 5 fallback at 1440px and 390px', async ({ page }) => {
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

    // 2. The live snapshot opens on the health overview, the problem list and the CI list, without the sidebar.
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="overview"]')).toBeVisible();
    await expect(page.locator('#tab-ci .ci-sidebar')).toHaveCount(0);
    await expect(page.locator('#tab-ci [data-testid="public-board-delivery-ci"]')).toHaveCount(0);
    const overview = page.getByTestId('ci-health-overview');
    await expect(overview).toContainText('1 项严重问题');
    await expect(overview).toContainText('1 个 YAML 解析异常');
    await overview.locator('[data-ci-owin="7d"]').click();
    await expect(overview).toContainText('近 7 天共运行');

    // Only the scheduled Nightly E2E is in trouble: its two failures in a row on main are the one problem.
    const problems = page.getByTestId('ci-problem-list');
    await expect(problems.locator('.ci-problem')).toHaveCount(1);
    await expect(problems).toContainText('Nightly E2E');
    await expect(problems).toContainText('main 上连续失败 2 次');

    // CI list grouped by trigger scenario; disabled, idle and reusable-only CI fold under the table.
    const list = page.getByTestId('ci-list');
    const nightlyRow = list.locator('.ci-list-row[data-wf-key="102"]');
    await expect(list.locator('.ci-group-row[data-scenario="schedule"]')).toContainText('1 个有问题');
    await expect(nightlyRow).toContainText('每日 02:00');
    await expect(nightlyRow.locator('.ci-day')).toHaveCount(14);
    await expect(list.locator('.ci-list-row[data-wf-key="103"]')).toContainText('Nightly E2E 完成后');
    await expect(list).not.toContainText('Stale Check');
    await list.locator('[data-ci-folded-toggle]').click();
    for (const name of ['Stale Check', 'Legacy Bench', 'Docs Preview', '_reusable-unit.yml']) await expect(list).toContainText(name);
    await list.locator('[data-ci-list-search]').fill('nightly');
    await expect(list.locator('.ci-list-row')).toHaveCount(1);
    await list.locator('[data-ci-list-search]').fill('');
    await list.locator('[data-ci-problems-only]').check();
    await expect(list.locator('.ci-list-row')).toHaveCount(1);
    await list.locator('[data-ci-problems-only]').uncheck();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The calendar is one click away: Nightly E2E expands into event x branch rows with Publish Report aligned.
    await page.locator('#tab-ci [data-ci-list-view="calendar"]').click();
    const cal = page.locator('#tab-ci .ci-panorama-table');
    await expect(cal.locator('.ci-sub-row[data-parent-wf="102"]')).toHaveCount(3);
    await expect(cal.locator('.ci-sub-downstream[data-parent-wf="102"]')).toContainText('Publish Report');
    await expect(cal).toContainText('Docs Preview');
    await expect(cal).toContainText('近 30 天未触发');
    await page.locator('#tab-ci [data-ci-group="branch"]').click();
    await expect(cal).toContainText('release/2.0');
    await page.locator('#tab-ci [data-ci-group="flat"]').click();
    await expect(cal.locator('.ci-cal-row')).toHaveCount(8);
    await page.locator('#tab-ci [data-ci-group="trigger"]').click();
    // WCAG AA contrast on run pills.
    const pillColors = await page.evaluate(() => [...['.ci-pill.success', '.ci-pill.failure']].map((sel) => {
      const st = getComputedStyle(document.querySelector(`#tab-ci ${sel}`));
      return { fg: st.color, bg: st.backgroundColor };
    }));
    for (const { fg, bg } of pillColors) expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
    await page.locator('#tab-ci [data-ci-list-view="list"]').click();

    // The topology starts collapsed below the list; expanded, it filters and highlights the matching list row.
    const topoSvg = page.locator('#tab-ci .ci-topo-svg');
    await expect(topoSvg).toHaveCount(0);
    await page.locator('#tab-ci [data-ci-topo-toggle]').click();
    await expect(topoSvg).toBeVisible();
    await expect(topoSvg).toContainText('workflow_call');
    await expect(topoSvg).toContainText('workflow_run');
    await page.locator('#tab-ci .ci-topo-card [data-ci-topo-filter="scheduled"]').click();
    await expect(topoSvg.locator('.topo-wf[data-wf-key="102"]')).toHaveCount(1);
    await expect(topoSvg.locator('.topo-wf[data-wf-key="101"]')).toHaveCount(0);
    await page.locator('#tab-ci .ci-topo-card [data-ci-topo-filter="all"]').click();
    await topoSvg.locator('.topo-wf[data-wf-key="102"]').hover();
    await expect(nightlyRow).toHaveClass(/is-linked/);
    await page.mouse.move(1, 1);
    await expect(nightlyRow).not.toHaveClass(/is-linked/);

    // 3. Single workflow detail (Nightly E2E -> #ci/102): when, what, how well and where it fails.
    await nightlyRow.locator('[data-ci-select="102"]').click();
    await expect(page).toHaveURL(/#ci\/102$/);
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="single"]')).toBeVisible();
    const sidebar = page.locator('#tab-ci .ci-sidebar');
    await expect(sidebar.locator('.ci-side-item.active')).toHaveAttribute('aria-current', 'page');
    const sideColors = await sidebar.locator('.ci-side-item.active').evaluate((el) => ({ fg: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor }));
    expect(contrastRatio(sideColors.fg, sideColors.bg)).toBeGreaterThanOrEqual(4.5);
    await expect(page.locator('#tab-ci .ci-wf-header')).toContainText('uses: _reusable-unit.yml');
    await expect(page.locator('#tab-ci .ci-wf-header')).toContainText('触发 → Publish Report');
    const explain = page.locator('#tab-ci .ci-wf-explain');
    await expect(explain).toContainText('每日 02:00');
    await expect(explain.locator('.ci-def-jobs')).toContainText('e2e-real-scenarios');
    await expect(explain.locator('.ci-def-jobs')).toContainText('ubuntu-latest');
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('2次');
    await expect(page.locator('#tab-ci .ci-daily-svg')).toHaveCount(2);
    await expect(page.locator('#tab-ci .ci-hotspot-table')).toContainText('Run scenario suite');
    await expect(page.locator('#tab-ci .ci-job-table')).toContainText('e2e-real-scenarios');
    await expect(page.locator('#tab-ci .ci-job-table')).toContainText('Run scenario suite ×2');
    await expect(page.locator('#tab-ci [data-wf-chart="102"] svg')).toBeVisible();
    await expect(page.locator('#tab-ci .ci-run-detail-row')).toHaveCount(1);

    // Filter by branch release/2.0 -> KPIs and calendar update dynamically to 100% / 0 streak.
    await page.locator('#tab-ci [data-ci-dbranch="release/2.0"]').click();
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('100.0%');
    await expect(page.locator('#tab-ci .ci-wf-kpis')).toContainText('0次');
    await page.locator('#tab-ci [data-ci-dbranch=""]').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 4. Narrow screen 390px: zero horizontal overflow, mobile switcher >= 44px, the drawer leads back to the overview.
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
    await expect(page.locator('#tab-ci .ci-shell[data-ci-mode="overview"]')).toBeVisible();
    await nextFrames(page, 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overview-390').toBe(true);
    // The CI list turns into one card per CI: the numbers sit under the name instead of in a scrolled-away column.
    const nameBox = await nightlyRow.locator('.ci-list-name').boundingBox();
    const rateBox = await nightlyRow.locator('td[data-label="成功率"]').boundingBox();
    expect(rateBox.y).toBeGreaterThan(nameBox.y + nameBox.height - 1);
    expect(rateBox.x + rateBox.width).toBeLessThanOrEqual(390);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('single-repo board supports browser-direct Issue field editing from list and Kanban views without sending PAT to control plane', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const fakePat = 'github_pat_e2e_browser_only_secret_8842';
  const controlPlaneRequests = [];
  const boardDataRequests = [];
  const ghRequests = [];

  // Stateful mock GitHub Issues behind https://api.github.com/** (browser-direct only).
  const ghIssues = {
    7: {
      number: 7,
      title: 'Direct Edit Issue Alpha',
      html_url: 'https://github.com/octo/hello/issues/7',
      state: 'open',
      state_reason: null,
      user: { login: 'alice', type: 'User' },
      labels: [
        { name: 'perf', color: '0e8a16' },
        { name: 'priority:P2', color: 'fbca04' },
      ],
      assignees: [{ login: 'alice' }, { login: 'bob' }],
      milestone: { number: 9, title: 'v0.9-closed', state: 'closed' },
      comments: 2,
      created_at: new Date(Date.now() - 2 * 86400_000).toISOString(),
      updated_at: new Date(Date.now() - 3600_000).toISOString(),
      closed_at: null,
      body: '### Summary\n\nKeep original summary intact.\n\n### Target Completion Date (完成时间)\n\n2026-12-20\n\n### Extra\n\nKeep trailing section.\n\n'
        + Array.from({ length: 18 }, (_, idx) => `Paragraph ${idx + 1}: long issue detail content to ensure the drawer body scrolls cleanly while the top bar stays fixed.`).join('\n\n'),
      reactions: { total_count: 0 },
    },
    8: {
      number: 8,
      title: 'Direct Edit Issue Beta',
      html_url: 'https://github.com/octo/hello/issues/8',
      state: 'open',
      state_reason: null,
      user: { login: 'carol', type: 'User' },
      labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'bug/p1', color: 'e11d21' }],
      assignees: [],
      milestone: null,
      comments: 0,
      created_at: new Date(Date.now() - 86400_000).toISOString(),
      updated_at: new Date(Date.now() - 1800_000).toISOString(),
      closed_at: null,
      body: 'Beta issue description without due date.',
      reactions: { total_count: 0 },
    },
  };
  const ghRepoLabels = [
    { name: 'bug', color: 'd73a4a' },
    { name: 'docs', color: '0075ca' },
    { name: 'perf', color: '0e8a16' },
    { name: 'live-from-github', color: '5319e7' },
    { name: 'priority:P0', color: 'b60205' },
    { name: 'priority:P1', color: 'd93f0b' },
    { name: 'priority:P2', color: 'fbca04' },
    { name: 'priority:P3', color: 'cfd3d7' },
  ];
  const ghOpenMilestones = [
    { number: 11, title: 'v1.0', state: 'open' },
    { number: 12, title: 'v2.0', state: 'open' },
  ];

  await page.route('**/*', async route => {
    const req = route.request();
    const u = new URL(req.url());
    if (['127.0.0.1', 'localhost'].includes(u.hostname)) {
      controlPlaneRequests.push({
        url: req.url(),
        method: req.method(),
        headers: req.headers(),
        postData: req.postData() || '',
      });
      if (u.pathname.includes('/boards/octo/hello/data/')) boardDataRequests.push(req.url());
      return route.continue();
    }
    if (u.origin === 'https://api.github.com') {
      const auth = req.headers().authorization || '';
      const rawBody = req.postData();
      const parsedBody = rawBody ? JSON.parse(rawBody) : null;
      ghRequests.push({ method: req.method(), path: u.pathname + u.search, auth, body: parsedBody });
      const corsHeaders = { 'content-type': 'application/json', 'access-control-allow-origin': '*' };
      if (req.method() === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: { ...corsHeaders, 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,PATCH,OPTIONS' } });
      }
      if (u.pathname === '/user') {
        if (auth !== `Bearer ${fakePat}`) {
          return route.fulfill({ status: 401, headers: corsHeaders, body: JSON.stringify({ message: 'Bad credentials' }) });
        }
        return route.fulfill({ status: 200, headers: corsHeaders, body: JSON.stringify({ login: 'octomaintainer' }) });
      }
      if (u.pathname === '/repos/octo/hello/labels') {
        const pageNum = Number(u.searchParams.get('page') || 1);
        return route.fulfill({ status: 200, headers: corsHeaders, body: JSON.stringify(pageNum === 1 ? ghRepoLabels : []) });
      }
      if (u.pathname === '/repos/octo/hello/milestones') {
        return route.fulfill({ status: 200, headers: corsHeaders, body: JSON.stringify(ghOpenMilestones) });
      }
      const issueMatch = /^\/repos\/octo\/hello\/issues\/(\d+)$/.exec(u.pathname);
      if (issueMatch) {
        const num = Number(issueMatch[1]);
        const issue = ghIssues[num];
        if (!issue) return route.fulfill({ status: 404, headers: corsHeaders, body: JSON.stringify({ message: 'Not Found' }) });
        if (req.method() === 'GET') {
          return route.fulfill({ status: 200, headers: corsHeaders, body: JSON.stringify(issue) });
        }
        if (req.method() === 'PATCH') {
          if (auth !== `Bearer ${fakePat}`) {
            return route.fulfill({ status: 401, headers: corsHeaders, body: JSON.stringify({ message: 'Bad credentials' }) });
          }
          if (Array.isArray(parsedBody?.assignees)) {
            const validUsers = new Set(['alice', 'bob', 'carol', 'dave', 'octomaintainer']);
            issue.assignees = parsedBody.assignees.filter(login => validUsers.has(login.toLowerCase())).map(login => ({ login }));
          }
          if (Array.isArray(parsedBody?.labels)) {
            issue.labels = parsedBody.labels.map(name => ghRepoLabels.find(l => l.name.toLowerCase() === name.toLowerCase()) || { name, color: 'ededed' });
          }
          if (typeof parsedBody?.body === 'string') {
            issue.body = parsedBody.body;
          }
          if (parsedBody && Object.hasOwn(parsedBody, 'milestone')) {
            issue.milestone = parsedBody.milestone == null ? null : (ghOpenMilestones.find(m => m.number === parsedBody.milestone) || null);
          }
          if (parsedBody?.state) {
            issue.state = parsedBody.state;
            issue.state_reason = parsedBody.state_reason || null;
            issue.closed_at = parsedBody.state === 'closed' ? new Date().toISOString() : null;
          }
          issue.updated_at = new Date(Date.now() + 5000).toISOString();
          return route.fulfill({ status: 200, headers: corsHeaders, body: JSON.stringify(issue) });
        }
      }
      return route.fulfill({ status: 404, headers: corsHeaders, body: JSON.stringify({ message: 'Not Found' }) });
    }
    return route.abort();
  });

  try {
    f.state.labels = [
      { name: 'bug', color: 'd73a4a' },
      { name: 'docs', color: '0075ca' },
      { name: 'perf', color: '0e8a16' },
      { name: 'priority:P0', color: 'b60205' },
      { name: 'priority:P1', color: 'd93f0b' },
      { name: 'priority:P2', color: 'fbca04' },
    ];
    f.state.extraIssues.push(structuredClone(ghIssues[7]), structuredClone(ghIssues[8]));
    await f.hook('issue-direct-edit-init');
    await f.boards.drain();

    // 1. Open Issue list (table view): verify zero eager fetches for board.json / details.json and presence of compact drawer trigger.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${f.boardOrigin}/boards/octo/hello/#issues`);
    await expect(page.locator('#tab-issues')).toContainText('Direct Edit Issue Alpha');
    await expect(page.locator('#tab-issues')).toContainText('📅 2026-12-20');
    expect(boardDataRequests.some(u => u.includes('/data/board.json'))).toBe(false);
    expect(boardDataRequests.some(u => u.includes('/data/details.json'))).toBe(false);

    // 2. Verify external ↗ link points to GitHub (and does not open drawer), while clicking Issue title/row opens drawer lazily.
    const row7 = page.locator('#tab-issues .work-table tr[data-row-open="issue:7"]');
    const row7GhLink = row7.locator('a.ext-link-btn');
    await expect(row7GhLink).toHaveText('↗');
    await expect(row7GhLink).toHaveAttribute('href', 'https://github.com/octo/hello/issues/7');
    await expect(row7GhLink).toHaveAttribute('target', '_blank');
    await row7GhLink.evaluate((el) => { el.addEventListener('click', (e) => e.preventDefault(), { once: true }); });
    await row7GhLink.click();
    const drawer = page.locator('#drawer');
    await expect(drawer).toBeHidden();
    expect(boardDataRequests.some(u => u.includes('/data/board.json'))).toBe(false);

    // Click Issue #7 title in table view: lazily loads board.json & details.json and opens drawer with GitHub sync panel.
    await row7.locator('.issue-title-btn[data-open="issue:7"]').click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Keep original summary intact.');
    await expect(drawer).toContainText('同步到 GitHub Issue');
    expect(boardDataRequests.some(u => /\/data\/board\.json\?v=/.test(u))).toBe(true);
    expect(boardDataRequests.some(u => /\/data\/details\.json\?v=/.test(u))).toBe(true);

    // Drawer opens wider by default (~720px), keeps its top header (title / GitHub link / close button) fixed during body scroll,
    // and supports drag-resizing with width persisted in browser localStorage.
    const initialDrawerBox = await drawer.boundingBox();
    expect(initialDrawerBox.width).toBeGreaterThanOrEqual(700);
    expect(initialDrawerBox.width).toBeLessThanOrEqual(740);
    const drawerTop = drawer.locator('.drawer-top');
    const drawerScroll = drawer.locator('.drawer-scroll');
    const topBeforeScroll = await drawerTop.boundingBox();
    const scrolledTop = await drawerScroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(scrolledTop).toBeGreaterThan(100);
    const topAfterScroll = await drawerTop.boundingBox();
    expect(Math.abs(topAfterScroll.y - topBeforeScroll.y)).toBeLessThanOrEqual(1);
    await expect(drawerTop.locator('.drawer-title')).toBeVisible();
    await expect(drawerTop.locator('a.drawer-gh-link')).toBeVisible();
    await expect(drawerTop.locator('[data-baction="close-drawer"]')).toBeVisible();

    const resizerBox = await drawer.locator('[data-drawer-resize]').boundingBox();
    await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + 160);
    await page.mouse.down();
    await page.mouse.move(resizerBox.x - 160, resizerBox.y + 160, { steps: 6 });
    await page.mouse.up();
    const resizedDrawerBox = await drawer.boundingBox();
    expect(resizedDrawerBox.width).toBeGreaterThanOrEqual(850);
    const persistedWidth = Number(await page.evaluate(() => localStorage.getItem('gsb.drawer.width')));
    expect(persistedWidth).toBeGreaterThanOrEqual(850);

    // Closing and clicking another non-link cell on the row also opens the drawer directly at the persisted width.
    await drawer.locator('[data-baction="close-drawer"]').click();
    await expect(drawer).toBeHidden();
    await row7.locator('td').nth(2).click();
    await expect(drawer).toBeVisible();
    expect((await drawer.boundingBox()).width).toBeGreaterThanOrEqual(850);
    // Multi-assignee input preserves both existing assignees, closed milestone stays protected as __current__,
    // and browser-local iteration / priority fields remain available alongside GitHub sync.
    await expect(drawer.locator('[data-dfield="priority"]')).toBeVisible();
    await expect(drawer.locator('[data-dfield="iteration"]')).toBeVisible();
    // Editing a local field re-renders the same drawer item while preserving .drawer-scroll position.
    await drawer.locator('[data-dfield="iteration"]').fill('2026-W51');
    await drawerScroll.evaluate((el) => {
      el.scrollTop = 180;
      el.dataset.beforeRerender = '1';
    });
    await drawer.locator('[data-dfield="iteration"]').blur();
    await expect.poll(() => drawer.locator('.drawer-scroll').getAttribute('data-before-rerender')).toBeNull();
    await expect(drawer.locator('[data-dfield="iteration"]')).toHaveValue('2026-W51');
    expect(await drawer.locator('.drawer-scroll').evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(150);
    await expect(drawer.locator('[data-ghfield="assignees"]')).toHaveValue('alice, bob');
    await expect(drawer.locator('[data-ghfield="due"]')).toHaveValue('2026-12-20');
    await expect(drawer.locator('[data-ghfield="priority"]')).toHaveValue('priority:P2');
    await expect(drawer.locator('[data-ghfield="milestone"]')).toHaveValue('__current__');
    await expect(drawer.locator('#gh-token-details')).toHaveAttribute('open', '');

    // 3. Verify memory-only PAT mode (never writes localStorage) and then save PAT to localStorage for reload test.
    await drawer.locator('#gh-token-input').fill(fakePat);
    await drawer.locator('[data-baction="gh-session-token"]').click();
    await expect(drawer.locator('#gh-sync-status')).toContainText('仅保存在当前页面内存');
    expect(await page.evaluate(() => localStorage.getItem('gsb.github.pat.v1'))).toBeNull();
    await drawer.locator('#gh-token-details summary').click();
    await drawer.locator('[data-baction="gh-test-token"]').click();
    await expect(drawer.locator('#gh-sync-status')).toContainText('验证成功：当前认证账号 @octomaintainer');
    await drawer.locator('#gh-token-input').fill(fakePat);
    await drawer.locator('[data-baction="gh-save-token"]').click();
    await expect(drawer.locator('#gh-sync-status')).toContainText('仅保存在本浏览器');
    await expect(drawer.locator('#gh-token-details')).not.toHaveAttribute('open', '');
    await expect(drawer.locator('[data-ghfield="label-pick"] option[value="live-from-github"]')).toHaveCount(1);

    // 4. Simulate concurrent GitHub edits on Issue #7 (label + assignee added after snapshot),
    // then edit due date, priority, add carol, swap labels, leave closed milestone untouched, and sync.
    ghIssues[7].labels.push({ name: 'concurrent-tag', color: 'ededed' });
    ghIssues[7].assignees.push({ login: 'dave' });
    await drawer.locator('[data-ghfield="due"]').fill('2026-12-28');
    await drawer.locator('[data-ghfield="priority"]').selectOption('priority:P0');
    await drawer.locator('[data-ghfield="assignee-pick"]').selectOption('carol');
    await expect(drawer.locator('[data-ghfield="assignees"]')).toHaveValue('alice, bob, carol');
    await drawer.locator('[data-gh-rm-label="perf"]').click();
    await drawer.locator('[data-ghfield="label-pick"]').selectOption('live-from-github');
    await drawer.locator('[data-baction="gh-sync-issue"]').click();
    await expect(drawer.locator('#gh-sync-status')).toContainText('✓ 已同步到 GitHub Issue #7');

    const patch7 = ghRequests.filter(r => r.method === 'PATCH' && r.path === '/repos/octo/hello/issues/7').at(-1);
    expect(patch7).toBeTruthy();
    expect(patch7.body.assignees).toEqual(['alice', 'bob', 'dave', 'carol']);
    expect(patch7.body.labels).toEqual(['concurrent-tag', 'live-from-github', 'priority:P0']);
    expect(patch7.body.body).toContain('Keep original summary intact.');
    expect(patch7.body.body).toContain('2026-12-28');
    expect(patch7.body.body).toContain('Keep trailing section.');
    expect('milestone' in patch7.body).toBe(false);
    expect('state' in patch7.body).toBe(false);

    // Local board export must never contain the PAT; table view updated immediately.
    const exportedJson = await page.evaluate(() => window.GSBLocalBoard.export());
    expect(exportedJson).not.toContain(fakePat);
    await expect(page.locator('#tab-issues .work-table')).toContainText('live-from-github');
    await expect(page.locator('#tab-issues .work-table')).toContainText('concurrent-tag');
    await expect(page.locator('#tab-issues .work-table')).toContainText('alice, bob, dave, carol');
    await expect(page.locator('#tab-issues .work-table')).toContainText('📅 2026-12-28');

    // Check zero horizontal overflow with drawer open on desktop 1440x900 and mobile 390x844.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: `drawer-edit-${width}` }).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await drawer.locator('[data-baction="close-drawer"]').click();

    // 5. Reload page: table view keeps synced fields from browser overlay without eagerly fetching board.json.
    boardDataRequests.length = 0;
    await page.reload();
    await expect(page.locator('#tab-issues .work-table')).toContainText('live-from-github');
    await expect(page.locator('#tab-issues .work-table')).toContainText('alice, bob, dave, carol');
    await expect(page.locator('#tab-issues .work-table')).toContainText('📅 2026-12-28');
    expect(boardDataRequests.some(u => u.includes('/data/board.json'))).toBe(false);

    // 6. Switch to Kanban view, verify synced card #7 + reloaded drawer body & local iteration,
    // then edit Issue #8 state/milestone/partial-invalid-assignee while keeping legacy bug/p1 untouched.
    await page.locator('#tab-issues [data-work-view="issues"] button[data-val="board"]').click();
    const card7 = page.locator('#tab-issues .bcard[data-id="issue:7"]');
    await expect(card7).toBeVisible();
    await expect(card7).toContainText('priority:P0');
    await expect(card7).toContainText('📅 2026-12-28');
    await expect(card7).toContainText('live-from-github');
    await expect(card7).toContainText('2026-W51');
    const card7GhLink = card7.locator('a.ext-link-btn');
    await expect(card7GhLink).toHaveText('↗');
    await expect(card7GhLink).toHaveAttribute('href', 'https://github.com/octo/hello/issues/7');
    await expect(card7GhLink).toHaveAttribute('target', '_blank');
    await card7GhLink.evaluate((el) => { el.addEventListener('click', (e) => e.preventDefault(), { once: true }); });
    await card7GhLink.click();
    await expect(drawer).toBeHidden();

    await card7.locator('[data-open="issue:7"]').click();
    await expect(drawer).toBeVisible();
    // Width preference persisted across page.reload(), and double-clicking the resize handle resets to default 720px.
    expect((await drawer.boundingBox()).width).toBeGreaterThanOrEqual(850);
    await drawer.locator('[data-drawer-resize]').dblclick();
    await expect.poll(async () => Math.round((await drawer.boundingBox()).width)).toBe(720);
    expect(await page.evaluate(() => localStorage.getItem('gsb.drawer.width'))).toBe('720');
    await expect(drawer.locator('#drawer-body-slot')).toContainText('2026-12-28');
    await expect(drawer.locator('#drawer-body-slot')).not.toContainText('2026-12-20');
    await expect(drawer.locator('[data-dfield="iteration"]')).toHaveValue('2026-W51');
    await drawer.locator('[data-baction="close-drawer"]').click();

    // Clicking Kanban card #8 body directly opens the drawer.
    await page.locator('#tab-issues .bcard[data-id="issue:8"] .bcard-foot').click();
    await expect(drawer).toContainText('Beta issue description without due date.');
    await expect(drawer.locator('[data-ghfield="priority"]')).toHaveValue('priority:P1');
    await expect(drawer.locator('[data-ghfield="milestone"] option[value="11"]')).toHaveCount(1);
    // Set local manual priority P3, then sync non-priority label + state + milestone without touching GitHub priority:
    // legacy bug/p1 must remain untouched and manual local priority P3 must be preserved.
    await drawer.locator('[data-dfield="priority"]').selectOption('P3');
    await expect(drawer.locator('[data-dfield="priority"]')).toHaveValue('P3');
    await drawer.locator('[data-ghfield="label-pick"]').selectOption('docs');
    await drawer.locator('[data-ghfield="state"]').selectOption('closed:not_planned');
    await drawer.locator('[data-ghfield="milestone"]').selectOption('11');
    await drawer.locator('[data-ghfield="assignees"]').fill('alice, ghost-nope');
    await drawer.locator('[data-baction="gh-sync-issue"]').click();
    await expect(drawer.locator('#gh-sync-status')).toContainText('ghost-nope');

    const patch8 = ghRequests.filter(r => r.method === 'PATCH' && r.path === '/repos/octo/hello/issues/8').at(-1);
    expect(patch8).toBeTruthy();
    expect(patch8.body.state).toBe('closed');
    expect(patch8.body.state_reason).toBe('not_planned');
    expect(patch8.body.milestone).toBe(11);
    expect(patch8.body.labels).toEqual(['bug', 'bug/p1', 'docs']);
    expect('body' in patch8.body).toBe(false);
    await expect(drawer).toContainText('里程碑 v1.0');
    await expect(drawer.locator('[data-ghfield="state"]')).toHaveValue('closed:not_planned');
    await expect(drawer).toContainText('bug/p1');
    await expect(drawer.locator('[data-dfield="priority"]')).toHaveValue('P3');

    // Hard security invariant: the user PAT must NEVER appear in any control-plane HTTP request.
    for (const req of controlPlaneRequests) {
      const serialized = JSON.stringify({ url: req.url, headers: req.headers, postData: req.postData });
      expect(serialized, `control plane request must never see PAT: ${req.url}`).not.toContain(fakePat);
    }
    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});
