import { test, expect } from '@playwright/test';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { testPassword } from '../../fixtures/helpers.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

test('repository list switches replace legacy board execution and control public visibility before activation', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    f.state.private = true; await seed(f.h.store, 'UPDATE installed_repositories SET private=1');
    await seed(f.h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
      VALUES(?,'202','octo/public-project','10','octo',0,1,?)`, f.owner.id, new Date().toISOString());
    await page.goto(f.h.admin + '/#/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const row = id => page.locator(`#rows .project-list-row[data-repository-id="${id}"]`);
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
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM repositories').n).toBe(0);
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('a public-board choice cannot write after leaving the page that opened it', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  try {
    f.state.private = true; await seed(f.h.store, 'UPDATE installed_repositories SET private=1');
    await page.goto(f.h.admin + '/#/projects');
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
    await expect(overviewBoard.locator('.overview-public-board-address a')).toHaveCount(0);
    await expect(overviewBoard.getByRole('link')).toHaveCount(2);

    // Point independent board origin at local http://localhost:<port> so the browser can exercise the live public board.
    const localBoardOrigin = f.h.webhook.replace('://127.0.0.1:', '://localhost:');
    await f.h.store.settings.set('public_board.origin', { origin: localBoardOrigin, checked_at: new Date().toISOString() });

    // 2. Super admin customizes project board settings on #/projects/101/integrations?tab=board (legacy #/projects/101/board redirects).
    await page.goto(f.h.admin + '/#/projects/101/board');
    await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/);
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

    // Hide Issue tab and move CI tab to the top (5 built-in tabs: overview, management, issues, prs, ci -> 4 moves).
    await page.locator('[data-board-tab="issues"] input[type="checkbox"]').uncheck();
    for (let i = 0; i < 4; i++) {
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

    // Super admin controls public visibility directly on #/projects/101/integrations?tab=board (no duplicate admin card).
    await expect(page.getByTestId('project-board-visibility').getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();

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
    await expect(page.locator('#tabs a')).toHaveText(['CI', '总览', '项目管理', 'PR']);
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

    // Legacy snapshot fallback: when manifest.json returns 404, all 5 built-in tabs still render cleanly.
    await page.route('**/data/manifest.json*', route => route.fulfill({ status: 404, body: 'not found' }), { times: 1 });
    await page.goto(localBoardOrigin + '/boards/octo/hello/');
    await expect(page.locator('#tabs a')).toHaveText(['总览', '项目管理', 'Issue', 'PR', 'CI']);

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
    await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/);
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
    await expect(overviewBoard.locator('.overview-public-board-address a')).toHaveCount(0);
    await expect(overviewBoard.getByRole('link')).toHaveCount(2);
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
