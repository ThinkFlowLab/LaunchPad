import { test, expect } from '@playwright/test';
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

// #50 S2 / #408: retired #/efficiency and #/projects/:id/overview/delivery redirect smoothly to workbench / project
// overview, the workbench card keeps public-board link for published repos without efficiency lamps, and the command
// palette opens via Ctrl+K without an efficiency group at both 1440px and 390px.
test('#50 S2 快捷命令面板可用、旧效率与交付路由平滑重定向且工作台项目卡无效率灯', async ({ page }) => {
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

    // Desktop sidebar no longer carries 效率.
    await expect(page.locator('.console-primary-nav').getByRole('link', { name: '效率', exact: true })).toHaveCount(0);

    // Workbench project cards show public-board links only for published repos and render no efficiency lamps.
    await page.route('**/api/pr-metrics/cross-repo-snapshot*', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        window: '7d',
        totals: { repositories: 2, breached: 0, attention: 0, healthy: 2, merged_7d: 6, high_risk_stale_total: 0 },
        repositories: [
          { repository_id: '101', full_name: 'fixture/project-101', health_status: 'healthy', breaches: [], attention_count: 0, merged_7d: 4, reverts_7d_count: 0, high_risk_stale_count: 0, conflicted_count: 0, open_non_draft_count: 1, main_ci_status: 'healthy', main_ci_red_hours: 0, public_board_url: 'https://boards.example.test/boards/fixture/project-101/' },
          { repository_id: '202', full_name: 'fixture/project-202', health_status: 'healthy', breaches: [], attention_count: 0, merged_7d: 2, reverts_7d_count: 0, high_risk_stale_count: 0, conflicted_count: 0, open_non_draft_count: 0, main_ci_status: 'healthy', main_ci_red_hours: 0, public_board_url: null },
        ],
      }),
    }));
    await page.goto(h.admin + '/#/efficiency?window=30d');
    await expect(page).toHaveURL(/#\/workbench$/);
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    const projects = page.getByTestId('workbench-home-projects');
    const card101 = projects.locator('.wb-home-project[data-project-id="101"]');
    const card202 = projects.locator('.wb-home-project[data-project-id="202"]');
    await expect(card101).toBeVisible();
    await expect(card202).toBeVisible();
    await expect(projects.locator('.eff-lamp')).toHaveCount(0);
    await expect(projects.getByTestId('workbench-headline')).toHaveCount(0);
    const boardLink101 = card101.getByTestId('workbench-project-board-link');
    await expect(boardLink101).toHaveAttribute('href', 'https://boards.example.test/boards/fixture/project-101/#overview');
    await expect(boardLink101).toHaveAttribute('target', '_blank');
    await expect(card202.getByTestId('workbench-project-board-link')).toHaveCount(0);
    await page.unroute('**/api/pr-metrics/cross-repo-snapshot*');

    // Retired #/projects/:id/overview/delivery (with query params) smoothly redirects to #/projects/:id/overview.
    await page.goto(h.admin + '/#/projects/101/overview/delivery?window=30d&metric=missing_metric');
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    await expect(page.getByTestId('project-collaboration-workbench')).toBeVisible();
    await expect(page.locator('.workbench-tabs [data-workbench-view]')).toHaveCount(3);
    await expect(page.getByTestId('project-delivery-metrics')).toHaveCount(0);

    // Existing hash routes stay reachable.
    await page.goto(h.admin + '/#/inbox');
    await expect(page.locator('.console-inbox')).toBeVisible();
    await page.goto(h.admin + '/#/costs');
    await expect(page.locator('#cost-body').getByRole('heading', { name: '项目占比', exact: true })).toBeVisible();
    await page.goto(h.admin + '/#/projects/101/overview');
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    await expect(page.getByRole('heading', { name: 'fixture/project-101', exact: true })).toBeVisible();

    // Command palette: Ctrl+K opens without an efficiency group, and returns focus on Escape.
    const kbd = page.locator('.console-scope-kbd');
    await expect(kbd).toBeVisible();
    const trigger = page.locator('#locale-trigger');
    await trigger.focus();
    await page.keyboard.press('Control+k');
    const palette = page.locator('#command-palette');
    await expect(palette).toBeVisible();
    await expect(page.locator('#command-palette-input')).toBeFocused();
    await expect.poll(() => page.locator('.command-palette-group').evaluateAll(groups => groups.map(group => group.dataset.group)))
      .toEqual(['commands', 'projects']);
    await expect(palette.locator('.command-palette-group[data-group="efficiency"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Control+k');
    await expect(page.locator('.command-palette-option').first()).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#command-palette-option-1')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/management$/);

    // 390px: retired #/efficiency redirects to workbench and the palette fits without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/efficiency');
    await expect(page).toHaveURL(/#\/workbench$/);
    await expect(page.getByTestId('workbench-home')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(page.locator('#console-mobile-nav').getByRole('link', { name: '工作台', exact: true })).toHaveAttribute('aria-current', 'page');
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
    const { admin } = await setup(h), acc = await account(admin);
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
    expect(groups).toEqual(expect.arrayContaining(['commands', 'projects', 'tasks']));
    expect(groups).not.toContain('actions');
    expect(groups).not.toContain('efficiency');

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
