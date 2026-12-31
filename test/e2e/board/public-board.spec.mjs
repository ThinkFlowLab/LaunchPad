import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { nextFrames } from '../helpers/settle.mjs';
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
    await expect(page.locator('#tabs a')).toHaveText(['总览', '项目管理', 'Issue', 'PR', 'CI']);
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
    // Status columns share the board width instead of a fixed 290px: on desktop every column
    // takes (board width - gaps) / columns, and on a narrow viewport only the board scrolls.
    const board = page.locator('#tab-issues .board');
    const boardLayout = () => board.evaluate((el) => {
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const columns = [...el.querySelectorAll(':scope > .bcol')].map((col) => col.getBoundingClientRect().width);
      return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, gap, columns };
    });
    const desktop = await boardLayout();
    expect(desktop.columns.length).toBeGreaterThan(0);
    expect(desktop.scrollWidth).toBeLessThanOrEqual(desktop.clientWidth);
    const shared = (desktop.clientWidth - desktop.gap * (desktop.columns.length - 1)) / desktop.columns.length;
    for (const width of desktop.columns) expect(Math.abs(width - shared)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await nextFrames(page, 2);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: 'issues-board-390' }).toBe(true);
    await expect.poll(() => board.evaluate((el) => el.scrollWidth > el.clientWidth), { message: 'issues-board-390-scroll' }).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await nextFrames(page, 2);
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
    await expect(page.locator('#tabs a')).toHaveText(['总览', '项目管理', 'Issue', 'PR', 'CI']);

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

    // Concurrency & Queue Monitor sits directly below Problems and above CI List; runner_name/runner_id never leak.
    const rawSnapStr = JSON.stringify(liveSnap);
    expect(rawSnapStr).not.toContain('secret-host-10-0-0-99');
    expect(rawSnapStr).not.toContain('runner_name');
    expect(rawSnapStr).not.toContain('runner_id');
    const capacity = page.getByTestId('ci-capacity-monitor');
    await expect(capacity).toBeVisible();
    await expect(capacity).toContainText('并发与排队监控');
    await expect(capacity).toContainText('当前快照负载');
    await expect(capacity.getByTestId('ci-capacity-queued-now')).toContainText('CodeQL');
    await expect(capacity.locator('.ci-cap-svg')).toBeVisible();
    await expect(capacity.locator('.ci-hm-cell')).toHaveCount(168);
    // Clicking a Runner pool row filters trend + heatmap and toggles active state; clicking Top sort switches ranking.
    const armPoolRow = capacity.locator('[data-ci-cap-pool-row="self-hosted, arm64"]');
    await armPoolRow.click();
    await expect(armPoolRow).toHaveAttribute('aria-pressed', 'true');
    await expect(capacity).toContainText('恢复全部');
    await armPoolRow.click();
    await expect(armPoolRow).toHaveAttribute('aria-pressed', 'false');
    await capacity.locator('[data-ci-cap-top-sort="hours"]').click();
    await expect(capacity.locator('[data-ci-cap-top-sort="hours"]')).toHaveAttribute('aria-pressed', 'true');
    await capacity.locator('[data-ci-cap-top-sort="queue"]').click();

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

    // The topology sits unfolded below the list with no fold toggle; it filters and highlights the matching list row.
    const topoSvg = page.locator('#tab-ci .ci-topo-svg');
    await expect(topoSvg).toBeVisible();
    await expect(page.locator('#tab-ci [data-ci-topo-toggle]')).toHaveCount(0);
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
    const wfQueueCard = page.getByTestId('ci-wf-queue-details');
    await expect(wfQueueCard).toBeVisible();
    await expect(wfQueueCard).toContainText('本 Workflow 并发峰值');
    await expect(wfQueueCard).toContainText('self-hosted, arm64');
    await expect(wfQueueCard).toContainText('e2e-real-scenarios');
    const shard102Str = JSON.stringify((await f.get('/boards/octo/hello/data/ci/wf-102.json')).data);
    expect(shard102Str).not.toContain('secret-host-10-0-0-99');
    expect(shard102Str).not.toContain('runner_name');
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

test('embedded custom static-site Issue iframe aligns drawer and settings dialog to outer viewport while following host scroll without height loops (#289)', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());

  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const port = new URL(f.h.webhook).port;
    const boardOrigin = `http://localhost:${port}`;
    await f.h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: new Date().toISOString() });

    const longBody = (idx) => `### Issue #${idx} Opening Summary\n\nFirst visible line for embedded iframe viewport check.\n\n`
      + Array.from({ length: 18 }, (_, p) => `Detail paragraph ${p + 1} for issue #${idx}: verifying drawer internal scrolling without pushing iframe bounds.`).join('\n\n');
    for (let num = 21; num <= 36; num += 1) {
      f.state.extraIssues.push({
        number: num,
        title: `Embedded Iframe Issue #${num}`,
        html_url: `https://github.com/octo/hello/issues/${num}`,
        state: 'open',
        user: { login: 'alice', type: 'User' },
        labels: [{ name: 'bug', color: 'd73a4a' }],
        assignees: num % 2 === 0 ? [{ login: 'alice' }] : [],
        milestone: null,
        comments: 1,
        created_at: new Date(Date.now() - (num - 10) * 3600_000).toISOString(),
        updated_at: new Date(Date.now() - (num - 20) * 600_000).toISOString(),
        closed_at: null,
        body: longBody(num),
        reactions: { total_count: 0 },
      });
    }

    await f.hook('embedded-iframe-drawer-init');
    await f.boards.drain();

    const created = await f.admin('/api/repositories/101/board/extensions', 'POST', {
      slug: 'issue-ext',
      title: 'Issue 扩展',
      sort_order: 15,
      enabled: true,
      command: 'echo ok',
      routing_mode: 'static',
    });
    expect(created.status).toBe(201);

    const [activeJob] = await f.h.store.pg.sql`SELECT active_path FROM public_board_jobs WHERE repository_id='101'`;
    const activePath = activeJob?.active_path;
    expect(isAbsolute(activePath ?? '')).toBe(true);
    const extDir = join(activePath, 'board/apps/issue-ext');
    await mkdir(extDir, { recursive: true });
    // Mirror a custom static-site Issue tab (like DI-augmented Issue board) reusing platform style.css, app.js, and board.js inside a tall stretched iframe.
    await writeFile(
      join(extDir, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<base href="../../">
<title>自定义 Issue 看板</title>
<link rel="stylesheet" href="./style.css">
<style>
  .topbar { display: none; }
  .custom-di-hero { height: 1100px; margin: 16px 20px 0; padding: 16px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand"><span class="brand-title">Issue</span><a id="repo-link" href="#">—</a></div>
  <nav class="tabs" id="tabs"><a href="#issues" data-tab="issues">Issue</a></nav>
  <div class="topbar-status"><div class="meta"><time id="meta">载入中…</time></div><button id="refresh-btn" class="btn" type="button">刷新视图</button></div>
</header>
<div id="global-banner" class="banner hidden"></div>
<section class="custom-di-hero"><h2>自定义指标区（撑高 iframe 以复现滚动后打开侧栏）</h2></section>
<main id="main">
  <section id="tab-overview" class="tab"></section>
  <section id="tab-issues" class="tab active"></section>
  <section id="tab-prs" class="tab"></section>
  <section id="tab-ci" class="tab"></section>
</main>
<aside id="drawer" class="drawer hidden" aria-label="卡片详情"></aside>
<dialog id="board-settings" class="settings"></dialog>
<div id="tooltip" class="tooltip hidden"></div>
<script>if (!location.hash) history.replaceState(null, '', location.pathname + location.search + '#issues');</script>
<script src="./board-local.js"></script>
<script src="./static-tab.js"></script>
<script src="./ci-view.js"></script>
<script src="./app.js"></script>
<script src="./board.js"></script>
</body>
</html>`,
      'utf8',
    );
    await f.boards.syncManifestAndPruneExtension('101');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${boardOrigin}/boards/octo/hello/#issue-ext`);
    const frameEl = page.locator('iframe[data-ext-app-frame="issue-ext"]');
    const frame = page.frameLocator('iframe[data-ext-app-frame="issue-ext"]');
    await expect(frame.locator('.custom-di-hero')).toBeVisible();
    await expect(frame.locator('#tab-issues')).toContainText('Embedded Iframe Issue #21');

    // Switch to Kanban view inside the embedded iframe and wait for the host ResizeObserver to stretch the iframe tall.
    await frame.locator('#tab-issues [data-work-view="issues"] button[data-val="board"]').click();
    await expect(frame.locator('#tab-issues .bcard[data-id="issue:21"]')).toBeVisible();
    await expect.poll(() => frameEl.evaluate(el => Math.round(el.getBoundingClientRect().height))).toBeGreaterThan(2500);
    const stretchedHeight = await frameEl.evaluate(el => Math.round(el.getBoundingClientRect().height));

    // Scroll outer host page down past the custom hero into the Kanban board area.
    await page.evaluate(() => window.scrollTo(0, 1800));
    await nextFrames(page, 2);
    const topbarBottom = await page.locator('header.topbar').evaluate(el => el.getBoundingClientRect().bottom);
    expect(topbarBottom).toBeGreaterThan(20);

    // Click Issue #21 card: drawer header, close button, and body opening must immediately appear inside the visible browser viewport.
    await frame.locator('#tab-issues .bcard[data-id="issue:21"] [data-open="issue:21"]').click();
    const drawer = frame.locator('#drawer');
    const drawerTop = drawer.locator('.drawer-top');
    const drawerScroll = drawer.locator('.drawer-scroll');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('First visible line for embedded iframe viewport check.');

    const assertDrawerInViewport = async (label) => {
      await nextFrames(page, 2);
      const vpH = await page.evaluate(() => window.innerHeight);
      const tbBottom = await page.locator('header.topbar').evaluate(el => el.getBoundingClientRect().bottom);
      const drawerBox = await drawer.boundingBox();
      const topBox = await drawerTop.boundingBox();
      const titleBox = await drawerTop.locator('.drawer-title').boundingBox();
      const closeBox = await drawerTop.locator('[data-baction="close-drawer"]').boundingBox();
      const scrollBox = await drawerScroll.boundingBox();
      expect(drawerBox, `${label} drawer box`).toBeTruthy();
      expect(topBox, `${label} drawer-top box`).toBeTruthy();
      expect(titleBox, `${label} title box`).toBeTruthy();
      expect(closeBox, `${label} close box`).toBeTruthy();
      expect(scrollBox, `${label} scroll box`).toBeTruthy();
      expect(drawerBox.y, `${label} drawer top >= topbar bottom`).toBeGreaterThanOrEqual(tbBottom - 1);
      expect(drawerBox.y + drawerBox.height, `${label} drawer bottom <= viewport`).toBeLessThanOrEqual(vpH + 1);
      expect(topBox.y, `${label} drawer-top visible below topbar`).toBeGreaterThanOrEqual(tbBottom - 1);
      expect(topBox.y + topBox.height, `${label} drawer-top inside viewport`).toBeLessThan(vpH);
      expect(closeBox.y, `${label} close button clickable below topbar`).toBeGreaterThanOrEqual(tbBottom - 1);
      expect(scrollBox.y, `${label} drawer-scroll starts below drawer-top`).toBeGreaterThanOrEqual(topBox.y + topBox.height - 1);
      expect(scrollBox.height, `${label} drawer-scroll has visible height`).toBeGreaterThan(150);

      // Hard invariant: inline top + height must never exceed iframe height (no ResizeObserver growth loop).
      const bounds = await frame.locator('#drawer').evaluate((el) => {
        const inlineTop = parseFloat(el.style.top || '0');
        const inlineHeight = parseFloat(el.style.height || '0');
        return { inlineTop, inlineHeight, innerH: window.innerHeight };
      });
      expect(bounds.inlineTop, `${label} inline top >= 0`).toBeGreaterThanOrEqual(0);
      expect(bounds.inlineTop + bounds.inlineHeight, `${label} inline top + height <= iframe height`).toBeLessThanOrEqual(bounds.innerH);
    };

    await assertDrawerInViewport('scrolled-mid');
    expect(await drawerScroll.evaluate(el => el.scrollTop)).toBe(0);

    // Verify iframe height does not inflate in a ResizeObserver feedback loop while drawer is open.
    await nextFrames(page, 4);
    const heightWithDrawer = await frameEl.evaluate(el => Math.round(el.getBoundingClientRect().height));
    expect(Math.abs(heightWithDrawer - stretchedHeight)).toBeLessThanOrEqual(2);

    // Scroll outer host page further down to the bottom: drawer follows smoothly and stays aligned inside viewport & iframe bounds.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await assertDrawerInViewport('scrolled-bottom');

    // Scroll back slightly up to another position: drawer continues to follow.
    await page.evaluate(() => window.scrollTo(0, 1500));
    await assertDrawerInViewport('scrolled-up');

    // Scroll drawer body internally, then switch to Issue #23 (same leftmost column, uncovered by drawer): .drawer-scroll must reset to 0.
    const scrolledInner = await drawerScroll.evaluate((el) => {
      el.scrollTop = 260;
      return el.scrollTop;
    });
    expect(scrolledInner).toBeGreaterThan(100);
    await frame.locator('#tab-issues .bcard[data-id="issue:23"] [data-open="issue:23"]').click();
    await expect(drawer).toContainText('Embedded Iframe Issue #23');
    await expect.poll(() => drawerScroll.evaluate(el => el.scrollTop)).toBe(0);

    // Close drawer: hidden and inline viewport styles cleared.
    await drawerTop.locator('[data-baction="close-drawer"]').click();
    await expect(drawer).toBeHidden();
    const clearedDrawerStyles = await frame.locator('#drawer').evaluate((el) => ({
      top: el.style.top,
      height: el.style.height,
      bottom: el.style.bottom,
    }));
    expect(clearedDrawerStyles).toEqual({ top: '', height: '', bottom: '' });

    // Open board settings dialog while scrolled down inside the tall iframe: dialog must stay inside outer visible viewport.
    await page.evaluate(() => window.scrollTo(0, 1650));
    await nextFrames(page, 2);
    await frame.locator('#tab-issues [data-baction="settings"]').click();
    const dlg = frame.locator('#board-settings');
    await expect(dlg).toBeVisible();
    await nextFrames(page, 2);
    const dlgBox = await dlg.boundingBox();
    const hostVp = await page.evaluate(() => ({
      scrollY: window.scrollY,
      vh: window.innerHeight,
      tbBottom: document.querySelector('header.topbar').getBoundingClientRect().bottom,
    }));
    expect(hostVp.scrollY).toBeGreaterThan(1000);
    expect(dlgBox).toBeTruthy();
    expect(dlgBox.y).toBeGreaterThanOrEqual(hostVp.tbBottom - 1);
    expect(dlgBox.y + dlgBox.height).toBeLessThanOrEqual(hostVp.vh + 1);
    await dlg.locator('[data-baction="cancel-settings"]').click();
    await expect(dlg).toBeHidden();
    const clearedDlgStyles = await frame.locator('#board-settings').evaluate((el) => ({
      top: el.style.top,
      maxHeight: el.style.maxHeight,
    }));
    expect(clearedDlgStyles).toEqual({ top: '', maxHeight: '' });

    // Check zero horizontal overflow on desktop and mobile while drawer is open in embedded iframe.
    await frame.locator('#tab-issues .bcard[data-id="issue:21"] [data-open="issue:21"]').click();
    await expect(drawer).toBeVisible();
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: `embedded-drawer-${width}` }).toBe(true);
    }

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});

test('public board Management (#management) tab renders one-page report, extension summary.json, period switcher, instant updates, and zero admin labels at 1440px & 390px', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    scheduledNightly(f.state);
    const nowMs = Date.now();
    f.state.extraIssues.push(
      {
        number: 41,
        title: 'Support streaming export',
        html_url: 'https://github.com/octo/hello/issues/41',
        state: 'open',
        user: { login: 'alice', type: 'User' },
        labels: [{ name: 'type/feature', color: '1d76db' }],
        assignees: [],
        milestone: null,
        comments: 1,
        created_at: new Date(nowMs - 4 * 86_400_000).toISOString(),
        updated_at: new Date(nowMs - 86_400_000).toISOString(),
        closed_at: null,
        body: 'Feature spec',
        reactions: { total_count: 0 },
      },
      {
        number: 42,
        title: 'Fix retry loop under timeout',
        html_url: 'https://github.com/octo/hello/issues/42',
        state: 'open',
        user: { login: 'bob', type: 'User' },
        labels: [{ name: 'type/bug', color: 'd73a4a' }],
        assignees: [],
        milestone: null,
        comments: 0,
        created_at: new Date(nowMs - 18 * 86_400_000).toISOString(),
        updated_at: new Date(nowMs - 2 * 86_400_000).toISOString(),
        closed_at: null,
        body: 'Bug report',
        reactions: { total_count: 0 },
      },
    );
    await f.h.store.pg.sql`
      INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, target_is_default_branch, mergeable_state, created_at, ready_for_review_at, updated_at)
      VALUES
        ('101', 101, 'Open PR waiting review', 'open', 0, 1, 'clean', ${new Date(nowMs - 2 * 86_400_000).toISOString()}, ${new Date(nowMs - 2 * 86_400_000).toISOString()}, ${new Date(nowMs).toISOString()}),
        ('101', 102, 'Open PR with conflict', 'open', 0, 1, 'dirty', ${new Date(nowMs - 10 * 86_400_000).toISOString()}, ${new Date(nowMs - 10 * 86_400_000).toISOString()}, ${new Date(nowMs).toISOString()})
      ON CONFLICT (repository_id, pr_number) DO NOTHING`;
    await f.h.store.pg.sql`
      INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, created_at, first_effective_response_at, first_response_kind, closed_at, labels, updated_at)
      VALUES
        ('101', 41, 'Support streaming export', 'open', ${new Date(nowMs - 4 * 86_400_000).toISOString()}, ${new Date(nowMs - 4 * 86_400_000 + 3 * 3_600_000).toISOString()}, 'human', NULL, '["type/feature"]'::jsonb, ${new Date(nowMs).toISOString()}),
        ('101', 42, 'Fix retry loop under timeout', 'open', ${new Date(nowMs - 18 * 86_400_000).toISOString()}, NULL, NULL, NULL, '["type/bug"]'::jsonb, ${new Date(nowMs).toISOString()}),
        ('101', 43, 'Closed bug sample', 'closed', ${new Date(nowMs - 3 * 86_400_000).toISOString()}, ${new Date(nowMs - 3 * 86_400_000 + 3_600_000).toISOString()}, 'human', ${new Date(nowMs - 2 * 86_400_000).toISOString()}, '["bug"]'::jsonb, ${new Date(nowMs).toISOString()})
      ON CONFLICT (repository_id, issue_number) DO NOTHING`;
    await f.hook('mgmt-tab-init');
    await f.boards.drain();

    // Seed an enabled custom static tab with summary.json in the active published snapshot.
    const now = new Date().toISOString();
    await f.h.store.pg.sql`INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,created_by,updated_by,created_at,updated_at)
      VALUES('ext-nightly','101','nightly','Nightly',10,1,'echo ok','u1','u1',${now},${now})`;
    const [jobRow] = await f.h.store.pg.sql`SELECT active_path FROM public_board_jobs WHERE repository_id='101' LIMIT 1`;
    const nightlyDir = join(String(jobRow.active_path), 'board/apps/nightly');
    await mkdir(nightlyDir, { recursive: true });
    await writeFile(join(nightlyDir, 'index.html'), '<!doctype html><html><body><h1>Nightly Report</h1></body></html>');
    await writeFile(join(nightlyDir, 'summary.json'), JSON.stringify({
      title: 'Nightly 回归',
      status: 'good',
      headline: { value: '98.2%', label: 'Nightly 通过 (164/167)' },
      badges: [{ text: '3 用例失败待查', tone: 'warn' }],
      notes: ['12/27 04:00 完成 · 3 项 GPU 边缘用例失败'],
      updated_at: '2026-12-27T04:00:00Z',
    }));

    // Persist Roadmap, PR/Issue label filter groups, and two weekly reports via console REST API (instant, zero container rebuild).
    const rmSave = await f.admin('/api/repositories/101/board/reports/roadmap', 'PUT', {
      expected_revision: 1,
      roadmap: [
        { id: 'm1', title: 'M1 · 统一调度引擎重构', target_date: '2026-12', status: 'done', progress: 100, summary: '完成 72h 压测' },
        { id: 'm2', title: 'M2 · v2.4 稳定版发布', target_date: '2027-01', status: 'on_track', progress: 75, summary: 'RC1 已发版' },
      ],
      filter_groups: {
        prs: [
          {
            id: 'prg_1',
            title: '重点跟踪 PR 组',
            scope: 'all',
            rule: { op: 'not', rule: { op: 'label', label: 'nonexistent-exclude' } },
            max_items: 20,
          },
        ],
        issues: [
          {
            id: 'isg_1',
            title: '非排除类开放 Issue',
            scope: 'open',
            rule: {
              op: 'and',
              rules: [
                { op: 'not', rule: { op: 'label', label: 'wontfix' } },
                { op: 'not', rule: { op: 'label', label: 'duplicate' } },
              ],
            },
            max_items: 20,
          },
        ],
      },
    });
    expect(rmSave.status).toBe(200);

    const w51Save = await f.admin('/api/repositories/101/board/reports/2026-W51', 'PUT', {
      expected_revision: 0,
      period_label: '12/14 – 12/20',
      health_status: 'at_risk',
      executive_summary: '上周 W51 存在跨机房压测抖动，正在定位根因。',
      weekly_plan: [{ title: '压测环境搭建', status: 'done', progress: 100, note: '就绪', refs: [] }],
      next_week_plan: [{ title: '完成多节点调度核心重构', target: 'P99 下降 20%', owner: '内核组' }],
      custom_sections: [],
    });
    expect(w51Save.status).toBe(200);

    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    );
    const assetUpload = await f.admin('/api/repositories/101/board/report-assets', 'POST', {
      content_base64: `data:image/png;base64,${png1x1.toString('base64')}`,
      filename: 'perf-trend.png',
    });
    expect(assetUpload.status).toBe(201);
    expect(assetUpload.value?.url).toMatch(/^\.\/data\/report-assets\/[0-9a-f]{64}\.png$/);

    const activeSave = await f.admin('/api/repositories/101/board/reports/2099-W01', 'PUT', {
      expected_revision: 0,
      period_label: '1/1 – 1/7',
      health_status: 'on_track',
      executive_summary: `本周完成多节点调度核心重构与 v2.4.0-rc1 回归，聚焦正式版发版。\n\n![压测曲线](${assetUpload.value.url})`,
      legacy_issues: [
        { id: 'leg_1', title: '跨机房心跳偶发超时遗留追踪', status: 'at_risk', progress: 45, owner: '内核组', note: '等待网关窗口联调', refs: ['#29'] },
      ],
      weekly_plan: [
        { title: '完成多节点调度核心重构并上线压测', status: 'done', progress: 100, note: 'P99 延迟下降 28%', refs: ['#412'] },
        { title: 'SDK Python 3.12 全平台兼容适配', status: 'in_progress', progress: 65, note: 'Windows 依赖收尾中', refs: ['#395'] },
      ],
      next_week_plan: [
        { title: '完成 v2.4.0 正式版发布与灰度观测', target: '0 阻塞回归', owner: '发版组' },
      ],
      quality_tasks: [
        { id: 'qt_1', title: '补齐 72h 内存泄漏与混沌压测门禁', status: 'in_progress', progress: 60, owner: '质量组', note: '覆盖 32 节点压测场景', refs: [] },
        { id: 'qt_2', title: 'PR 阶段耗时监控与超时告警看板接入', status: 'done', progress: 100, owner: '效能组', note: '已上线 4 阶段耗时分解统计', refs: [] },
      ],
      ecosystem_section: {
        layout: 'items',
        badges: [],
        items: [],
        markdown: '',
      },
      custom_sections: [
        {
          id: 'sec_eco',
          title: '生态建设',
          enabled: true,
          layout: 'items',
          badges: [{ text: '外部贡献者 +2', tone: 'neutral' }],
          items: [{ title: '开源社区与文档体系', status_label: '进展良好', tone: 'good', detail: '新增 2 位外部贡献者提交 PR', owner: '生态组', url: null }],
        },
        {
          id: 'sec_cust',
          title: '客户情况介绍',
          enabled: true,
          layout: 'markdown',
          badges: [{ text: '试点终验 1', tone: 'good' }],
          markdown: '| 客户 / 场景 | 当前阶段 | 本周进展 |\n| --- | --- | --- |\n| **试点客户 A** | 终验阶段 | 稳定运行 10 天 <script>window.__xss=1</script> |',
        },
        {
          id: 'sec_hidden',
          title: '隐藏板块草稿',
          enabled: false,
          layout: 'markdown',
          markdown: '不应出现在公开看板',
        },
      ],
    });
    expect(activeSave.status).toBe(200);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/boards/octo/hello/#management');

    const mgmtPanel = page.locator('#tab-management');
    await expect(mgmtPanel).toBeVisible();
    await expect(page.locator('#tabs a[data-tab="management"]')).toHaveAttribute('aria-current', 'page');
    await expect(mgmtPanel).toContainText('本周完成多节点调度核心重构与 v2.4.0-rc1 回归');
    await expect(mgmtPanel.getByTestId('mgmt-exec-summary-rich')).toBeVisible();
    const summaryImgBtn = mgmtPanel.locator('.mgmt-exec-summary [data-mgmt-lightbox-src]').first();
    await expect(summaryImgBtn).toBeVisible();
    await summaryImgBtn.click();
    await expect(page.locator('dialog.mgmt-lightbox[open]')).toBeVisible();
    await page.locator('dialog.mgmt-lightbox .mgmt-lightbox-close').click();
    await expect(page.locator('dialog.mgmt-lightbox[open]')).toHaveCount(0);
    await expect(mgmtPanel.getByTestId('mgmt-sec-legacy')).toContainText('跨机房心跳偶发超时遗留追踪');
    await expect(mgmtPanel.getByTestId('mgmt-sec-quality')).toContainText('补齐 72h 内存泄漏与混沌压测门禁');
    await expect(mgmtPanel.getByTestId('mgmt-sec-ecosystem')).toHaveAttribute('data-empty', 'true');
    await expect(mgmtPanel.getByTestId('mgmt-pr-gate-summary')).toContainText('PR / 提交门禁总览');
    await expect(mgmtPanel.getByTestId('mgmt-pr-stage-timing')).toContainText('PR 各阶段处理时间统计');
    await expect(mgmtPanel.getByTestId('mgmt-pr-waiting-breakdown')).toContainText('开放 PR 等待与阻塞分布');
    await expect(mgmtPanel.getByTestId('mgmt-pr-waiting-breakdown')).not.toContainText('>7 天');
    await expect(mgmtPanel.getByTestId('mgmt-pr-aging-breakdown')).toContainText('开放 PR 滞留时间分布');
    await expect(mgmtPanel.getByTestId('mgmt-pr-aging-breakdown')).toContainText('> 7 天');
    await expect(mgmtPanel.getByTestId('mgmt-issue-time-breakdown')).toContainText('Issue 时间统计（总计 / Feature / Bug）');
    await expect(mgmtPanel.getByTestId('mgmt-issue-time-total')).toContainText('总计');
    await expect(mgmtPanel.getByTestId('mgmt-issue-time-feature')).toContainText('Feature');
    await expect(mgmtPanel.getByTestId('mgmt-issue-time-bug')).toContainText('Bug');
    await expect(mgmtPanel.getByTestId('mgmt-pr-trend')).toBeVisible();
    await expect(mgmtPanel.getByTestId('mgmt-issue-trend')).toBeVisible();
    await expect(mgmtPanel.getByTestId('mgmt-filter-group-prs-0')).toContainText('重点跟踪 PR 组');
    await expect(mgmtPanel.getByTestId('mgmt-filter-group-issues-0')).toContainText('非排除类开放 Issue');
    await expect(mgmtPanel.getByTestId('mgmt-pulse-tests')).toContainText('98.2%');
    await expect(mgmtPanel.getByTestId('mgmt-pulse-tests')).toContainText('3 用例失败待查');
    await expect(mgmtPanel).toContainText('M1 · 统一调度引擎重构');
    await expect(mgmtPanel).toContainText('完成多节点调度核心重构并上线压测');
    await expect(mgmtPanel).toContainText('完成 v2.4.0 正式版发布与灰度观测');
    await expect(mgmtPanel).toContainText('生态建设');
    await expect(mgmtPanel).toContainText('客户情况介绍');
    await expect(mgmtPanel).toContainText('试点客户 A');
    await expect(mgmtPanel).not.toContainText('隐藏板块草稿');

    // Verify top-to-bottom sequential vertical ordering (no 2x2 pulse grid, no side-by-side weekly/next-week).
    const sectionOrderOk = await page.evaluate(() => {
      const ids = [
        'mgmt-sec-legacy',
        'mgmt-sec-roadmap',
        'mgmt-sec-weekly',
        'mgmt-sec-next-week',
        'mgmt-sec-quality',
        'mgmt-sec-ecosystem',
        'mgmt-sec-prs',
        'mgmt-sec-issues',
        'mgmt-sec-tests',
        'mgmt-sec-block-0',
      ];
      const tops = ids.map(id => document.getElementById(id)?.getBoundingClientRect().top ?? -1);
      return tops.every((t, i) => t > 0 && (i === 0 || t > tops[i - 1]));
    });
    expect(sectionOrderOk).toBe(true);

    // Public board must NEVER expose internal management/admin tags and must neutralize raw script tags.
    for (const forbidden of ['自定义', '可编辑', '自动采集', '扩展板块']) {
      await expect(mgmtPanel).not.toContainText(forbidden);
    }
    expect(await page.evaluate(() => Boolean(window.__xss))).toBe(false);

    // TOC jump button keeps #management hash intact.
    await mgmtPanel.locator('[data-mgmt-jump="mgmt-sec-block-1"]').click();
    await expect(page).toHaveURL(/#management$/);

    // Period switcher loads archived elapsed 2026-W51 truthfully: no late-fabricated snapshot, shows 未采集 without leaking live Roadmap/stats.
    await mgmtPanel.locator('[data-mgmt-period]').selectOption('2026-W51');
    await expect(mgmtPanel).toContainText('上周 W51 存在跨机房压测抖动');
    await expect(mgmtPanel).toContainText('存在风险');
    await expect(mgmtPanel.getByTestId('mgmt-archive-banner')).toHaveAttribute('data-archive-state', 'none');
    await expect(mgmtPanel.getByTestId('mgmt-pulse-prs')).toContainText('未采集');
    await expect(mgmtPanel).not.toContainText('M1 · 统一调度引擎重构');

    // Elapsed historical 2026-W51 is permanently locked against ANY edits or deletion!
    const w51Blocked = await f.admin('/api/repositories/101/board/reports/2026-W51', 'PUT', {
      expected_revision: 1,
      period_label: '12/14 – 12/20',
      health_status: 'on_track',
      executive_summary: '尝试修改已过封存时间的历史周报',
      weekly_plan: [],
      next_week_plan: [],
      custom_sections: [],
    });
    expect(w51Blocked.status).toBe(400);
    expect(w51Blocked.value?.error).toBe('board_report_period_locked');

    const w51DelBlocked = await f.admin('/api/repositories/101/board/reports/2026-W51', 'DELETE', {});
    expect(w51DelBlocked.status).toBe(400);
    expect(w51DelBlocked.value?.error).toBe('board_report_period_delete_forbidden');

    // Switch back to active 2099-W01 and toggle 30d window.
    await mgmtPanel.locator('[data-mgmt-period]').selectOption('2099-W01');
    await expect(mgmtPanel).toContainText('本周完成多节点调度核心重构与 v2.4.0-rc1 回归');
    await mgmtPanel.locator('[data-mgmt-window="30d"]').click();
    await expect(mgmtPanel.getByTestId('mgmt-pulse-prs')).toContainText('近 30 天合入');

    // Roll over active 2099-W01 -> 2099-W02: seals 2099-W01 with a COMPLETE frozen archive snapshot & enables <1s hot updates on active 2099-W02.
    const rollToActive = await f.admin('/api/repositories/101/board/reports/2099-W02/rollover', 'POST', {
      source_period_key: '2099-W01',
      period_label: '1/8 – 1/14',
    });
    expect(rollToActive.status).toBe(201);

    const activeUpdate = await f.admin('/api/repositories/101/board/reports/2099-W02', 'PUT', {
      expected_revision: 1,
      period_label: '1/8 – 1/14',
      health_status: 'on_track',
      executive_summary: '秒级热更新验证通过。',
      legacy_issues: [
        { id: 'leg_1', title: '跨机房心跳偶发超时遗留追踪', status: 'at_risk', progress: 45, owner: '内核组', note: '等待网关窗口联调', refs: ['#29'] },
      ],
      weekly_plan: rollToActive.value.report.weekly_plan,
      quality_tasks: [
        { id: 'qt_1', title: '补齐 72h 内存泄漏与混沌压测门禁', status: 'in_progress', progress: 60, owner: '质量组', note: '覆盖 32 节点压测场景', refs: [] },
        { id: 'qt_2', title: 'PR 阶段耗时监控与超时告警看板接入', status: 'done', progress: 100, owner: '效能组', note: '已上线 4 阶段耗时分解统计', refs: [] },
      ],
      custom_sections: [],
    });
    expect(activeUpdate.status).toBe(200);
    // Refresh brings the newly rolled-over 2099-W02 into the period selector; selecting 2099-W02 verifies <1s hot-update on active period.
    await page.locator('#refresh-btn').click();
    await mgmtPanel.locator('[data-mgmt-period]').selectOption('2099-W02');
    await expect(mgmtPanel).toContainText('秒级热更新验证通过。');

    const activeHotUpdate = await f.admin('/api/repositories/101/board/reports/2099-W02', 'PUT', {
      expected_revision: 2,
      period_label: '1/8 – 1/14',
      health_status: 'on_track',
      executive_summary: '秒级热更新二次验证通过。',
      legacy_issues: [
        { id: 'leg_1', title: '跨机房心跳偶发超时遗留追踪', status: 'at_risk', progress: 45, owner: '内核组', note: '等待网关窗口联调', refs: ['#29'] },
      ],
      weekly_plan: rollToActive.value.report.weekly_plan,
      quality_tasks: [
        { id: 'qt_1', title: '补齐 72h 内存泄漏与混沌压测门禁', status: 'in_progress', progress: 60, owner: '质量组', note: '覆盖 32 节点压测场景', refs: [] },
        { id: 'qt_2', title: 'PR 阶段耗时监控与超时告警看板接入', status: 'done', progress: 100, owner: '效能组', note: '已上线 4 阶段耗时分解统计', refs: [] },
      ],
      custom_sections: [],
    });
    expect(activeHotUpdate.status).toBe(200);
    await page.locator('#refresh-btn').click();
    await expect(mgmtPanel).toContainText('秒级热更新二次验证通过。');

    // Switching back to sealed historical 2099-W01 displays immutable complete archive banner with full frozen snapshot!
    await mgmtPanel.locator('[data-mgmt-period]').selectOption('2099-W01');
    await expect(mgmtPanel.getByTestId('mgmt-archive-banner')).toBeVisible();
    await expect(mgmtPanel.getByTestId('mgmt-archive-banner')).toHaveAttribute('data-archive-state', 'complete');
    await expect(mgmtPanel.getByTestId('mgmt-archive-banner')).toHaveAttribute('data-has-snapshot', 'true');
    await expect(mgmtPanel).toContainText('本周完成多节点调度核心重构与 v2.4.0-rc1 回归');
    await expect(mgmtPanel).toContainText('M1 · 统一调度引擎重构');
    await mgmtPanel.locator('[data-mgmt-period]').selectOption('2099-W02');
    await expect(mgmtPanel).toContainText('秒级热更新二次验证通过。');

    // Responsive zero horizontal overflow check at 1440px and 390px, and task progress labels stay inside cards.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), { message: `management-tab-${width}` }).toBe(true);
      const taskProgCheck = await page.evaluate(() => {
        const progs = [...document.querySelectorAll('#tab-management .mgmt-task-prog')];
        let missingPct = 0;
        const overflowed = progs.filter((prog) => {
          const card = prog.closest('.card');
          if (!card) return false;
          const cardRight = card.getBoundingClientRect().right;
          const progRight = prog.getBoundingClientRect().right;
          const pctEl = prog.querySelector('.mgmt-weekly-pct');
          if (!pctEl) { missingPct++; return true; }
          const pctRight = pctEl.getBoundingClientRect().right;
          return progRight > cardRight + 0.5 || pctRight > cardRight + 0.5;
        }).length;
        return { count: progs.length, overflowed, missingPct };
      });
      expect(taskProgCheck.count, `task progress bars rendered at ${width}px`).toBeGreaterThan(0);
      expect(taskProgCheck.missingPct, `every task progress bar has .mgmt-weekly-pct at ${width}px`).toBe(0);
      expect(taskProgCheck.overflowed, `task progress stays inside card at ${width}px`).toBe(0);
    }

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});
