import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';

async function signIn(page, h, password, username = 'administrator', hash = '') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect.poll(() => page.evaluate(() => announcedPage)).not.toBeNull();
}

function snapshotFixture() {
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 86_400_000);
  const baselineTo = from;
  const baselineFrom = new Date(baselineTo.getTime() - 30 * 86_400_000);
  return {
    window: { name: '30d', from: from.toISOString(), to: to.toISOString() },
    repositories: [{
      repository_id: 101,
      full_name: 'fixture/project-101',
      public_board_url: 'https://boards.example.test/boards/fixture/project-101/',
      breaches: [],
      attention: [],
      headline: {
        window: {
          name: '30d',
          from: from.toISOString(),
          to: to.toISOString(),
          baseline_from: baselineFrom.toISOString(),
          baseline_to: baselineTo.toISOString(),
        },
        merged_current: 12,
        merged_baseline: 10,
        sufficient: true,
        rollback_escape: false,
        metrics: [
          { key: 'ready_to_merge', label: 'Ready→合入耗时', unit: 'hours', higher_is_better: false, value: 5.2, baseline: 6.1, ratio: 0.85, status: 'green' },
          { key: 'review_round_trip', label: '检视响应与往返', unit: 'hours', higher_is_better: false, value: 7.5, baseline: 6.0, ratio: 1.25, status: 'yellow' },
          { key: 'ai_review_dismissal', label: 'AI 检视采纳/驳回', unit: 'pct', higher_is_better: true, value: 20, baseline: 40, ratio: 0.5, status: 'red' },
          { key: 'ci_first_pass', label: 'CI 首次通过率', unit: 'pct', higher_is_better: true, value: null, baseline: null, ratio: null, status: 'gray' },
        ],
      },
    }],
  };
}

// #50 S2: the Efficiency page renders four health lamps per project linking to published public-board tabs
// (or board settings when unpublished), retires #/projects/:id/overview/delivery via redirect, keeps existing
// hash routes working, and stays overflow-free at 390px.
test('#50 S2 效率看板健康灯按公开看板状态直达对应页签或看板设置，旧交付路由平滑重定向且 390px 布局可用', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await signIn(page, h, password);
    await expect(page).toHaveURL(/#\/workbench$/);

    const fixture = snapshotFixture();
    fixture.repositories.push({
      ...fixture.repositories[0],
      repository_id: 202,
      full_name: 'fixture/project-202',
      public_board_url: null,
    });
    await page.route('**/api/pr-metrics/cross-repo-snapshot*', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify(fixture),
    }));
    await page.locator('.console-primary-nav').getByRole('link', { name: '效率', exact: true }).click();
    await expect(page).toHaveURL(/#\/efficiency$/);
    await expect(page.getByRole('heading', { name: '效率', exact: true })).toBeVisible();
    const efficiency = page.getByTestId('efficiency-page');
    await expect(efficiency.getByTestId('efficiency-project-card')).toHaveCount(2);
    await expect(efficiency).toContainText('对比窗口：近 30 天');
    await expect(efficiency).toContainText('已合 PR 12 / 基线 10');

    // Published repository lamps and card action link directly to matching public-board tabs in a new tab.
    const card101 = efficiency.locator('[data-testid="efficiency-project-card"][data-project-id="101"]');
    await expect(card101.locator('.eff-lamp')).toHaveCount(4);
    await expect(card101.locator('a.eff-lamp[data-metric-key="ready_to_merge"]')).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#prs');
    await expect(card101.locator('a.eff-lamp[data-metric-key="review_round_trip"]')).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#prs');
    await expect(card101.locator('a.eff-lamp[data-metric-key="ai_review_dismissal"]')).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#prs');
    const ciLamp101 = card101.locator('a.eff-lamp[data-metric-key="ci_first_pass"]');
    await expect(ciLamp101).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#ci');
    await expect(ciLamp101).toHaveAttribute('target', '_blank');
    await expect(ciLamp101).toHaveAttribute('rel', 'noopener');
    const boardLink101 = card101.getByTestId('efficiency-project-delivery-link');
    await expect(boardLink101).toHaveText('公开看板 →');
    await expect(boardLink101).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#overview');
    await expect(boardLink101).toHaveAttribute('target', '_blank');

    // Unpublished repository falls back cleanly to project public-board settings.
    const card202 = efficiency.locator('[data-testid="efficiency-project-card"][data-project-id="202"]');
    const ciLamp202 = card202.locator('a.eff-lamp[data-metric-key="ci_first_pass"]');
    await expect(ciLamp202).toHaveAttribute('href', '#/projects/202/integrations?tab=board');
    const boardLink202 = card202.getByTestId('efficiency-project-delivery-link');
    await expect(boardLink202).toHaveText('公开看板设置 →');
    await expect(boardLink202).toHaveAttribute('href', '#/projects/202/integrations?tab=board');
    await boardLink202.click();
    await expect(page).toHaveURL(/#\/projects\/202\/integrations\?tab=board$/);

    // Retired #/projects/:id/overview/delivery (with query params) smoothly redirects to #/projects/:id/overview.
    await page.goto(h.admin + '/#/projects/101/overview/delivery?window=30d&metric=missing_metric');
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    await expect(page.getByTestId('project-collaboration-workbench')).toBeVisible();
    await expect(page.locator('.workbench-tabs [data-workbench-view]')).toHaveCount(3);
    await expect(page.getByTestId('project-delivery-metrics')).toHaveCount(0);

    // Existing hash routes stay reachable after the four-destination navigation change.
    await page.goto(h.admin + '/#/inbox');
    await expect(page.locator('.console-inbox')).toBeVisible();
    await page.goto(h.admin + '/#/costs');
    await expect(page.locator('#cost-body').getByRole('heading', { name: '项目占比', exact: true })).toBeVisible();
    await page.goto(h.admin + '/#/projects/101/overview');
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    await expect(page.getByRole('heading', { name: 'fixture/project-101', exact: true })).toBeVisible();

    // Command palette: Ctrl+K opens, keeps global 效率看板 without retired per-project delivery entries, and returns focus on Escape.
    const kbd = page.locator('.console-scope-kbd');
    await expect(kbd).toBeVisible();
    const trigger = page.locator('#locale-trigger');
    await trigger.focus();
    await page.keyboard.press('Control+k');
    const palette = page.locator('#command-palette');
    await expect(palette).toBeVisible();
    await expect(page.locator('#command-palette-input')).toBeFocused();
    await expect.poll(() => page.locator('.command-palette-group').evaluateAll(groups => groups.map(group => group.dataset.group)))
      .toEqual(['commands', 'projects', 'efficiency']);
    await expect(palette.locator('.command-palette-group[data-group="efficiency"] .command-palette-option')).toHaveCount(1);
    await expect(palette.locator('.command-palette-group[data-group="efficiency"]')).toContainText('全局效率看板');
    await expect(palette.locator('.command-palette-group[data-group="efficiency"]')).not.toContainText('交付指标');
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Control+k');
    await expect(page.locator('.command-palette-option').first()).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#command-palette-option-1')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/management$/);

    // 390px: the efficiency page and the palette fit without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/efficiency');
    await expect(page.getByTestId('efficiency-page')).toContainText('fixture/project-101');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(page.locator('#console-mobile-nav').getByRole('link', { name: '效率', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.keyboard.press('Control+k');
    await expect(page.locator('#command-palette')).toBeVisible();
    await expect(page.locator('.command-palette-option').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(page.locator('.command-palette-dialog')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

// #50 S2: palette results come from permission-scoped endpoints, so a member never sees projects, tasks or actions
// outside their repository permissions even though the palette itself is global chrome.
test('#50 S2 快捷命令面板按权限过滤项目、任务与待处理事项', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');
    const now = new Date().toISOString();
    await seed(h.store,
      `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,object_number,created_at,updated_at)
       VALUES('palette-visible','101','development.issue','implementing','P1','可访问项目的进行中任务',51,?,?)`, now, now);
    await seed(h.store,
      `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,object_number,created_at,updated_at)
       VALUES('palette-hidden','202','development.issue','implementing','P1','绝密项目202任务',52,?,?)`, now, now);
    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'palette-member', password: memberPassword, repository_ids: ['101'] });

    await page.setViewportSize({ width: 1440, height: 1000 });
    await signIn(page, h, memberPassword, 'palette-member');
    await page.keyboard.press('Control+k');
    const palette = page.locator('#command-palette');
    await expect(palette).toBeVisible();
    await expect(page.locator('.command-palette-option').first()).toBeVisible();
    const results = page.locator('#command-palette-results');
    await expect(results).toContainText('fixture/project-101');
    await expect(results).toContainText('可访问项目的进行中任务');
    await expect(results).not.toContainText('fixture/project-202');
    await expect(results).not.toContainText('绝密项目202任务');
    const groups = await page.locator('.command-palette-group').evaluateAll(items => items.map(item => item.dataset.group));
    expect(groups).toEqual(expect.arrayContaining(['commands', 'projects', 'tasks', 'efficiency']));
    expect(groups).not.toContain('actions');

    // Searching names the hidden project and the hidden task. A bare `202` is no good query: visible projects are also
    // searched by their account id, 48 random hex characters, which contain `202` in about 1% of runs (#205).
    for (const query of ['project-202', '绝密项目']) {
      await page.locator('#command-palette-input').fill(query);
      await expect(page.locator('.command-palette-empty')).toBeVisible();
      await expect(page.locator('.command-palette-option')).toHaveCount(0);
    }
    await page.locator('#command-palette-input').fill('fixture');
    await expect(results).toContainText('fixture/project-101');
    await expect(results).not.toContainText('fixture/project-202');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});


// #42 A2: the efficiency dashboard offers explicit JSON/CSV export buttons per project. They call the existing
// authenticated export endpoint with that card's repository id and the displayed 30d window, then download the
// returned file envelope as a browser blob without adding a new API or bypassing repository authorization.
test('#42 A2 效率看板按项目导出 JSON/CSV 并复用带鉴权的既有导出端点', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');
    await signIn(page, h, password);
    const fixture = snapshotFixture();
    fixture.repositories.push({ ...fixture.repositories[0], repository_id: 202, full_name: 'fixture/project-202' });
    await page.route('**/api/pr-metrics/cross-repo-snapshot*', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify(fixture),
    }));
    await page.goto(h.admin + '/#/efficiency');
    const efficiency = page.getByTestId('efficiency-page');
    await expect(efficiency.getByTestId('efficiency-project-card')).toHaveCount(2);
    const card101 = efficiency.locator('[data-testid="efficiency-project-card"][data-project-id="101"]');
    const card202 = efficiency.locator('[data-testid="efficiency-project-card"][data-project-id="202"]');
    await expect(card101.getByTestId('efficiency-export-json')).toHaveAttribute('aria-label', 'fixture/project-101 导出 JSON');
    await expect(card202.getByTestId('efficiency-export-csv')).toHaveAttribute('aria-label', 'fixture/project-202 导出 CSV');

    const jsonRequest = page.waitForRequest(request => request.url().includes('/api/repositories/101/pr-metrics/export?format=json&window=30d'));
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      card101.getByTestId('efficiency-export-json').click(),
      jsonRequest,
    ]);
    expect(jsonDownload.suggestedFilename()).toMatch(/^pr-metrics-101-\d{4}-\d{2}-\d{2}\.json$/);
    const json = JSON.parse(await readFile(await jsonDownload.path(), 'utf8'));
    expect(json).toMatchObject({ format: 'json', repository_id: '101', window: { name: '30d' } });
    expect(Array.isArray(json.definitions)).toBe(true);
    expect(typeof json.observability).toBe('object');
    await expect(card101.getByTestId('efficiency-export-status')).toHaveText(`已导出 ${jsonDownload.suggestedFilename()}`);

    const csvRequest = page.waitForRequest(request => request.url().includes('/api/repositories/202/pr-metrics/export?format=csv&window=30d'));
    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      card202.getByTestId('efficiency-export-csv').click(),
      csvRequest,
    ]);
    expect(csvDownload.suggestedFilename()).toMatch(/^pr-metrics-202-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = await readFile(await csvDownload.path(), 'utf8');
    expect(csv.startsWith('metric_id,label,category,unit,value,samples,definitions_version,window_from,window_to\r\n')).toBe(true);
    expect(csv.trimEnd().split('\r\n').length).toBeGreaterThan(1);
    await expect(card202.getByTestId('efficiency-export-status')).toHaveText(`已导出 ${csvDownload.suggestedFilename()}`);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
