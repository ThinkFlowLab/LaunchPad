import { test, expect } from '@playwright/test';
import { nextFrames } from '../helpers/settle.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';

test.use({ locale: 'zh-CN' });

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
