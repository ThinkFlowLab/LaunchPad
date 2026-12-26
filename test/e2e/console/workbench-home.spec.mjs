import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';

async function signIn(page, h, password, hash = '') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}

// #50 S1: the bare address lands on the read-only daily workbench; the three sections load independently,
// keep `#/projects` reachable, and fit a 390px viewport without horizontal overflow.
test('#50 日常工作台是默认首页，三个区块独立读取且保留项目入口', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), acc = await account(admin);
    await repository(admin, acc.id, '101');
    const now = new Date().toISOString();
    await seed(h.store,
      `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,result,object_number,created_at,updated_at)
       VALUES('wb-decision','101','task.request','needs_help','P1','确认工作台首屏默认范围',?,101,?,?)`,
      JSON.stringify({
        human_decision: {
          kind: 'decision',
          question: '工作台首页默认进入哪三个区块？',
          context: 'Product 采用默认方案。',
          options: [{ id: 'A', title: '待我处理、进行中 Bot、项目健康速览', recommended: true }],
        },
      }), now, now);
    await seed(h.store,
      `INSERT INTO tasks(id,repository_id,kind,status,phase,priority,summary,object_number,created_at,updated_at)
       VALUES('wb-running','101','development.issue','implementing','implement','P1','实现日常工作台首页',50,?,?)`,
      now, now);

    await page.setViewportSize({ width: 1440, height: 1000 });
    await signIn(page, h, password);
    await expect(page).toHaveURL(/#\/workbench$/);
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    await expect(page).toHaveTitle('工作台 · launchpad 管理');

    const home = page.getByTestId('workbench-home');
    await expect(home.getByRole('heading', { name: '待我处理', exact: true })).toBeVisible();
    await expect(home.getByRole('heading', { name: '进行中 Bot', exact: true })).toBeVisible();
    await expect(home.getByRole('heading', { name: '项目健康速览', exact: true })).toBeVisible();

    const action = home.getByTestId('workbench-home-action');
    await expect(action).toContainText('确认工作台首屏默认范围');
    await expect(action).toContainText('待我决定 · 1 项');
    await expect(action.locator('.wb-reply-form')).toHaveCount(0);
    await expect(action.getByRole('button', { name: /回复/ })).toHaveCount(0);
    await expect(action.getByRole('link', { name: '查看全部待处理 →' })).toHaveAttribute('href', '#/inbox');

    const running = home.getByTestId('workbench-home-running');
    await expect(running).toContainText('实现日常工作台首页');
    await expect(running).toContainText('1 运行中');
    await expect(running.getByRole('link', { name: '查看任务', exact: true })).toHaveAttribute('href', '#/tasks/wb-running');

    const projects = home.getByTestId('workbench-home-projects');
    await expect(projects).toContainText('fixture/project-101');
    await expect(projects.getByRole('link', { name: 'fixture/project-101', exact: true })).toHaveAttribute('href', '#/projects/101/overview');
    await expect(projects.getByRole('link', { name: '查看全部项目 →' })).toHaveAttribute('href', '#/projects');
    await expect(projects.getByTestId('workbench-headline')).toHaveCount(0);

    // A failing snapshot read keeps the action and running sections usable, and retry recovers only that section.
    await page.route('**/api/pr-metrics/cross-repo-snapshot*', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal_error' }) }));
    await page.reload();
    await expect(page.getByTestId('workbench-home-action')).toContainText('确认工作台首屏默认范围');
    await expect(page.getByTestId('workbench-home-running')).toContainText('实现日常工作台首页');
    const failedProjects = page.getByTestId('workbench-home-projects');
    await expect(failedProjects).toContainText('项目健康速览未能读取');
    await page.unroute('**/api/pr-metrics/cross-repo-snapshot*');
    await failedProjects.getByTestId('console-state-retry').click();
    await expect(page.getByTestId('workbench-home-projects')).toContainText('fixture/project-101');

    // Existing project routes stay reachable from the workbench.
    await page.getByTestId('workbench-home-projects').getByRole('link', { name: '查看全部项目 →' }).click();
    await expect(page).toHaveURL(/#\/projects$/);
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
    await expect(page.locator('#rows')).toContainText('fixture/project-101');

    // 390px: all three sections stay inside the viewport without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/workbench');
    await expect(page.getByTestId('workbench-home-action')).toContainText('确认工作台首屏默认范围');
    await expect(page.getByTestId('workbench-home-running')).toContainText('实现日常工作台首页');
    await expect(page.getByTestId('workbench-home-projects')).toContainText('fixture/project-101');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
