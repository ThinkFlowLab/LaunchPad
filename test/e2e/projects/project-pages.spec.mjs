import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { nextFrames } from '../helpers/settle.mjs';

const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };

test('every project page has one title and the sidebar names the project; the checkup keeps the board and its way back', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, manager), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/overview/ops');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [key, title, entry] of [['tasks', '任务'], ['release', '发布'], ['knowledge', '知识库'], ['ai/roles', 'AI 团队'], ['automation', '自动化'], ['schedules', '自动化', 'automation'], ['activity', '自动化', 'automation'],
        ['health', '项目体检', 'tasks'], ['basic', '基本与自动化'], ['audit', '操作记录', 'basic']]) {
        await page.goto(h.admin + '/#/projects/101/' + key);
        await expect(page.locator('h1:visible')).toHaveText([title]);
        await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
        await expect(page.locator('.console-scope-trigger:visible')).toContainText('project-101');
        if (width === 1440) await expect(page.locator('#tabs [aria-current=page]')).toHaveAttribute('href', '#/projects/101/' + (entry || key));
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${key} ${width}px`).toBe(true);
      }
    }
    // 任务 → 更多 → 项目体检: the public board above the checkup, and back to 任务.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/tasks');
    await page.locator('.work-more > summary').click();
    const menu = page.getByRole('navigation', { name: '更多', exact: true });
    await expect(menu.getByRole('link')).toHaveText(['项目体检', 'GitHub 仓库']);
    await menu.getByRole('link', { name: '项目体检', exact: true }).click();
    await expect(page.getByTestId('overview-board-open-editor')).toHaveText('可视化编辑公开看板');
    await expect(page.locator('.overview-public-board + [data-testid="project-caretaking-overview"]')).toHaveCount(1);
    await page.getByRole('link', { name: '← 返回任务', exact: true }).click();
    await expect(page.locator('.work-page')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('project-subpage-loading', () => {
  // #697: switching to another page of the same project shows that page's loading state at once, and the 当前页面 picker
  // follows the address. The previous page must not stay on screen under the new address while the project is re-read.
  async function holdProject(page) {
    const waiting = [];
    let notifyIntercepted = null;
    const gate = {
      held: false,
      waitIntercepted: () => new Promise(resolve => { notifyIntercepted = resolve; }),
      release: () => { waiting.splice(0).forEach(resolve => resolve()); },
    };
    await page.route(/\/api\/repositories\/101$/, async route => {
      if (!gate.held) return route.continue();
      notifyIntercepted?.();
      notifyIntercepted = null;
      await new Promise(resolve => { waiting.push(resolve); });
      await route.continue();
    });
    return gate;
  }

  test('同一项目内切换子页面立即显示新页面的加载态，「当前页面」同步，同页刷新不闪', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, manager), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await h.projects.reconcile();
      const password = testPassword();
      expect((await admin('/api/users', 'POST', { username: 'member', password, role: 'project_admin', repository_ids: ['101'] })).status).toBe(201);
      await page.setViewportSize({ width: 390, height: 844 });
      const gate = await holdProject(page);
      await page.goto(h.admin + '/#/projects/101/members');
      await page.getByLabel('用户名', { exact: true }).fill('member');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const body = page.locator('#project-page');
      await expect(body.getByText('项目成员与授权来源', { exact: true })).toBeVisible();
      const picker = page.getByRole('combobox', { name: '当前页面', exact: true });
      await expect(picker).toHaveValue('#/projects/101/members');

      // 390: choose 发布 from the picker while the project read is held.
      gate.held = true;
      await picker.selectOption('#/projects/101/release');
      await expect(page).toHaveURL(/#\/projects\/101\/release$/);
      const loading = body.getByTestId('console-state-loading');
      await expect(loading).toBeVisible();
      await expect(loading.getByRole('heading', { name: '正在打开「发布」', exact: true })).toBeVisible();
      await expect(body.getByText('项目成员与授权来源', { exact: true })).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');
      await expect(body.getByRole('heading', { name: '发布', level: 1, exact: true })).toBeVisible();
      gate.held = false; gate.release();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');

      // Going back to the page already rendered while another page's read is out names that page again at once.
      gate.held = true;
      await picker.selectOption('#/projects/101/model');
      await expect(loading.getByRole('heading', { name: '正在打开「模型」', exact: true })).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/#\/projects\/101\/release$/);
      await expect(loading.getByRole('heading', { name: '正在打开「发布」', exact: true })).toBeVisible();
      await expect(body.getByText('正在打开「模型」', { exact: true })).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');
      gate.held = false; gate.release();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');

      // 1440: the same through the address (sidebar breadcrumb instead of the picker).
      await page.setViewportSize({ width: 1440, height: 900 });
      gate.held = true;
      await page.evaluate(() => { location.hash = '#/projects/101/model'; });
      await expect(loading.getByRole('heading', { name: '正在打开「模型」', exact: true })).toBeVisible();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: '项目设置类别' }).locator('[aria-current=page]')).toHaveText('模型');
      gate.held = false; gate.release();
      await expect(loading).toHaveCount(0);
      await expect(body.getByText('正在打开「模型」', { exact: true })).toHaveCount(0);

      // A re-render of the page already on screen keeps it while the read is out (no flash to a loading state).
      await page.evaluate(() => { location.hash = '#/projects/101/release'; });
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      gate.held = true;
      const intercepted = gate.waitIntercepted();
      const again = page.evaluate(() => renderProject({ id: '101', section: 'release' }));
      await intercepted;
      await nextFrames(page, 2);
      await expect(loading).toHaveCount(0);
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      gate.held = false; gate.release(); await again;
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
