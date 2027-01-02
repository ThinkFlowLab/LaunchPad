import { test, expect } from '@playwright/test';
import { harness, setup, account, testPassword, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { seed } from '../../fixtures/store.mjs';

// #224-A: the sample page stays out of navigation, and a project administrator who
// opens #/design does not see it. The catalog itself is not a product surface.
test('#224-A 导航没有指向样例页的链接，项目管理员打开 #/design 看不到样例页', async ({ page, browser }) => {
  test.setTimeout(60000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h);
    await account(admin);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();

    await expect(page.locator('#tabs').getByRole('button', { name: '设计', exact: true })).toHaveCount(0);
    expect(await page.locator('a[href="#/design"]').count()).toBe(0);

    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'member', password: memberPassword, role: 'project_admin', repository_ids: [] });
    const context = await browser.newContext(), member = await context.newPage();
    await member.goto(h.admin + '/#/design');
    await member.getByLabel('用户名', { exact: true }).fill('member');
    await member.getByLabel('密码', { exact: true }).fill(memberPassword);
    await member.getByRole('button', { name: '登录', exact: true }).click();
    await expect(member.locator('#design-page')).toBeHidden();
    await expect(member.locator('#tabs [aria-current=page]')).toHaveText('项目');
    await context.close();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

// #224-A made loading visible; #553 draws it with consoleState({ tone: 'loading' }) instead of ::after,
// so a held request shows the loading component (and not an empty-list message).
test('#224-A 列表加载中显示「正在加载列表」，加载完成后忙碌态解除', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness();
  try {
    const { admin, password } = await setup(h);
    await account(admin);
    // The projects list is served by /api/installations (the shell's own /api/repositories call happens earlier);
    // hold that one request so the loading state can be observed instead of raced.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/installations*', async route => { await held; return route.continue(); });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    // The default home is the global workbench; the project list is opened explicitly.
    await page.getByRole('link', { name: '项目', exact: true }).click();
    const rows = page.locator('#rows');
    await expect(rows).toHaveAttribute('aria-busy', 'true');
    await expect(rows.locator('[data-testid=console-state-loading]')).toBeVisible();
    await expect(rows.getByRole('heading', { name: '正在加载列表', exact: true })).toBeVisible();
    await expect(rows.locator('[data-testid=console-state-empty]')).toHaveCount(0);
    release();
    await expect(rows).not.toHaveAttribute('aria-busy', 'true');
    await expect(rows.locator('[data-testid=console-state-loading]')).toHaveCount(0);
    await expect(rows.getByRole('heading', { name: '还没有仓库', exact: true })).toBeVisible();
  } finally { await h.stop(); }
});

test.describe('one-primary', () => {
  // #555: projects, identity and management each show at most one enabled primary on the first screen.
  async function login(page, h, password) {
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  }

  async function enabledPrimaries(page) {
    return page.evaluate(() => [...document.querySelectorAll('button, a.button-link, a.btn-primary')].filter(el => {
      if (el.disabled || el.hidden) return false;
      if (el.id === 'logout') return false;
      if (el.closest('header, #console-sidebar, .console-mobile-nav, dialog:not([open])')) return false;
      const fold = el.closest('details');
      if (fold && !fold.open) return false;
      if (el.classList.contains('quiet') || el.classList.contains('btn-secondary') || el.classList.contains('btn-text') || el.classList.contains('btn-danger') || el.classList.contains('status')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
        const s = getComputedStyle(n);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || n.hidden) return false;
      }
      return true;
    }).map(el => (el.textContent || '').replace(/\s+/g, ' ').trim()));
  }

  test('#555 项目、对话、身份页首屏各至多一个主按钮，次要筛选和诊断默认折叠', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');

      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1100 });
        if (width === 1440) await login(page, h, password);

        await page.goto(h.admin + '/#/projects');
        await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
        const filtersFold = page.getByTestId('project-filters-fold');
        await expect(filtersFold).toBeVisible();
        expect(await filtersFold.evaluate(el => el.open)).toBe(false);
        await expect(page.locator('#filters')).toBeHidden();
        await expect(page.getByRole('button', { name: '设置' }).first()).toBeVisible();
        expect(await enabledPrimaries(page)).toEqual([]);
        await filtersFold.locator('summary').click();
        await expect(page.getByRole('button', { name: '筛选', exact: true })).toBeVisible();
        await filtersFold.locator('summary').click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await page.goto(h.admin + '/#/identity');
        await expect(page.locator('#identity-panel')).toBeVisible();
        await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible({ timeout: 15000 });
        const advanced = page.locator('details.identity-advanced');
        await expect(advanced).toBeVisible();
        expect(await advanced.evaluate(el => el.open)).toBe(false);
        await expect(page.getByRole('button', { name: '切换组织' })).toBeHidden();
        await expect(page.getByRole('button', { name: '刷新身份与授权' })).toBeHidden();
        const feishuMore = page.getByTestId('feishu-more-actions');
        await expect(feishuMore).toBeVisible();
        expect(await feishuMore.evaluate(el => el.open)).toBe(false);
        await expect(page.getByRole('link', { name: '创建个人绑定' })).toBeHidden();
        await expect(page.getByRole('link', { name: '管理飞书绑定' })).toBeVisible();
        const identityPrimaries = await enabledPrimaries(page);
        expect(identityPrimaries.length).toBeLessThanOrEqual(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await page.goto(h.admin + '/#/management');
        await expect(page.getByRole('region', { name: '管理助手', exact: true })).toBeVisible({ timeout: 15000 });
        await expect(page.getByRole('button', { name: '全屏显示管理助手' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: '快捷操作', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
        if (width === 390) await page.getByRole('button', { name: '会话记录', exact: true }).click();
        await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible();
        if (width === 390) await page.getByRole('button', { name: '关闭会话列表', exact: true }).click();
        // The shell appears before its conversation has opened and enabled the composer.
        await expect.poll(() => enabledPrimaries(page)).toEqual(['发送']);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
    } finally { await h.stop(); }
  });
});

test.describe('type-hierarchy', () => {
  // #558: projects, identity, usage and login each show one visible h1.
  // The identity page's context is 「个人设置」 and does not repeat the title.
  const loginAndOpen = async (page, h, password, hash) => {
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
    await page.goto(h.admin + '/' + hash);
  };

  test('#558 项目、身份、用量、登录各只有一个可见 h1，身份页上下文是个人设置', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness();
    try {
      const { password } = await setup(h);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await loginAndOpen(page, h, password, '#/projects');
      await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
      expect(await page.locator('h1:visible').count()).toBe(1);

      await page.goto(h.admin + '/#/identity');
      await expect(page.getByRole('heading', { name: '身份与权限', exact: true })).toBeVisible();
      expect(await page.getByRole('heading', { name: '身份与权限', exact: true }).count()).toBe(1);
      await expect(page.locator('#console-sidebar').getByRole('link', { name: '个人设置', exact: true })).toHaveAttribute('aria-current', 'page');
      expect(await page.locator('h1:visible').count()).toBe(1);

      await page.goto(h.admin + '/#/costs');
      await expect(page.getByRole('heading', { name: '用量', exact: true })).toBeVisible();
      expect(await page.locator('h1:visible').count()).toBe(1);

      await page.getByRole('button', { name: '退出登录' }).click();
      await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible();
      expect(await page.locator('#access h1:visible').count()).toBe(1);
    } finally { await h.stop(); }
  });
});

test.describe('table-density', () => {
  // #560: numbers right, text left; role duty clamped; 390 stacks. Does not restyle the project list (#544).
  test('#560 角色概览与统计表列对齐，390 下角色表按列堆叠', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');
      // One finished task so the statistics summary has a count whose drill-down can be opened.
      const now = new Date().toISOString();
      await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,created_at,updated_at) VALUES(?,?,?,?,'task',?,?,?)",
        'density-task', '101', 'review.issue', 'succeeded', '表格密度样例任务', now, now);
      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.goto(h.admin + '/');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();

      await page.goto(h.admin + '/#/costs');
      await expect(page.getByRole('heading', { name: '用量', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '任务统计' })).toBeVisible();
      // start() may route again after login; resolve the cells again if that redraw replaces the table.
      const summary = page.locator('.statistics-task-summary');
      const headers = summary.locator('th');
      const cells = summary.locator('tbody tr').first().locator('td');
      await expect(headers).toHaveText(['任务类别', '任务数', '累计执行耗时']);
      await expect(cells).toHaveCount(3);
      for (const row of [headers, cells]) {
        await expect(row.nth(0)).toHaveCSS('text-align', /^(left|start)$/);
        for (const column of [1, 2]) await expect(row.nth(column)).toHaveCSS('text-align', 'right');
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);

      // The drill-down under a task count lists text; it must not inherit the numeric right alignment.
      await page.locator('#costs-panel .statistics-task-summary tr[data-kind="review.issue"] button').click();
      const drill = page.locator('.statistics-drill-body .cost-table-scroll');
      await expect(drill.locator('tbody tr').first()).toBeVisible({ timeout: 10000 });
      const drillAlign = await drill.evaluate(table => [...table.querySelectorAll('th, tbody tr:first-child td')].map(el => getComputedStyle(el).textAlign));
      expect(drillAlign.length).toBeGreaterThan(1);
      expect(drillAlign.every(align => align === 'left' || align === 'start')).toBeTruthy();

      await page.goto(h.admin + '/#/projects/101/roles');
      // A fresh project shows the default configuration in force directly (#1068).
      await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible({ timeout: 15000 });
      const table = page.locator('.project-table[aria-label="角色解析结果"]');
      await expect(table).toBeVisible({ timeout: 10000 });
      const roles = await page.evaluate(() => {
        const table = document.querySelector('.project-table[aria-label="角色解析结果"]');
        const duty = table.querySelector('td[data-label="职责"] > *');
        const cs = duty ? getComputedStyle(duty) : {};
        const clamp = duty ? (cs.webkitLineClamp || cs.lineClamp || getComputedStyle(duty).getPropertyValue('-webkit-line-clamp')) : '';
        const rows = [...table.querySelectorAll('tbody tr')];
        const heights = rows.map(r => Math.round(r.getBoundingClientRect().height));
        return {
          clamp: String(clamp),
          overflow: duty ? getComputedStyle(duty).overflow : '',
          hasDutyTitle: [...table.querySelectorAll('td[data-label="职责"] > *')].some(el => el.title),
          colCount: table.querySelectorAll('thead th').length,
          rowHeights: heights,
        };
      });
      expect(roles.clamp === '2' || roles.overflow === 'hidden').toBeTruthy();
      // Role list after the #566 rewrite: 角色 / 启用 / 职责 / 状态.
      expect(roles.colCount).toBe(4);
      expect(roles.hasDutyTitle).toBe(true);
      // rows should not wildly diverge just from padding (content still varies; all at least a control height)
      expect(roles.rowHeights.every(h => h >= 40)).toBeTruthy();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects/101/roles');
      await expect(page.locator('.project-table[aria-label="角色解析结果"]')).toBeVisible({ timeout: 15000 });
      const mobile = await page.evaluate(() => {
        const table = document.querySelector('.project-table[aria-label="角色解析结果"]');
        const thead = getComputedStyle(table.querySelector('thead')).display;
        const td = table.querySelector('td');
        const display = getComputedStyle(td).display;
        return { thead, display, overflow: document.documentElement.scrollWidth };
      });
      expect(mobile.thead).toBe('none');
      expect(mobile.display).toBe('block');
      expect(mobile.overflow).toBe(390);
      await page.goto(h.admin + '/#/costs');
      await expect(page.getByRole('heading', { name: '用量', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    } finally { await h.stop(); }
  });
});

test.describe('plain-copy', () => {
  // #556: first-screen copy uses everyday words; jargon lives in closed 高级说明.
  /** After #514 the org-scope card lives inside a closed 高级／诊断 fold. Open it when present. */
  async function readyIdentity(page, url) {
    if (url) await page.goto(url);
    await expect(page.locator('#identity-panel')).toBeVisible();
    const org = page.getByRole('heading', { name: '当前组织与项目范围' });
    const github = page.getByRole('heading', { name: '我的 GitHub 连接' });
    const legacy = page.getByRole('heading', { name: '我的身份与有效权限' });
    await expect(github.or(org).or(legacy).first()).toBeVisible({ timeout: 15000 });
    if (await org.isVisible()) return;
    const summary = page.locator('details.identity-advanced > summary');
    if (await summary.count()) {
      await summary.first().click();
      await expect(org).toBeVisible({ timeout: 10000 });
    }
    const switcher = page.getByRole('button', { name: '切换组织' });
    if (await switcher.count()) await switcher.first().scrollIntoViewIfNeeded();
  }

  const terms = ['授权版本', '显式委派', '仓库 ID', '超级管理员', 'token', 'Token'];

  async function visibleTerms(page) {
    return page.evaluate((terms) => {
      const found = {};
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const el = walker.currentNode.parentElement;
        if (!el) continue;
        if (el.closest('details:not([open])')) continue;
        if (el.closest('[hidden], script, style, noscript')) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const text = walker.currentNode.textContent || '';
        for (const term of terms) {
          if (text.includes(term)) (found[term] ||= []).push(text.trim().replace(/\s+/g, ' ').slice(0, 100));
        }
      }
      return found;
    }, terms);
  }

  async function login(page, h, password) {
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  }

  test('#556 登录、项目、身份、统计、成员首屏不再出现术语，登录页重复句合并为一句', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');

      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.goto(h.admin + '/');
      await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible();
      const loginCopy = await page.evaluate(() => ({
        description: document.getElementById('access-description')?.textContent || '',
        provider: document.getElementById('access-provider-note')?.textContent || '',
        recovery: document.querySelector('.access-recovery-note')?.textContent || '',
      }));
      expect(loginCopy.description).toBe('登录后进入你有权管理的项目。');
      expect(loginCopy.provider).toBe('');
      expect(loginCopy.description).not.toMatch(/使用本系统账号进入你有权访问的仓库/);
      expect(loginCopy.recovery).not.toMatch(/超级管理员/);
      expect(await visibleTerms(page)).toEqual({});
      await page.setViewportSize({ width: 390, height: 844 });

      await page.setViewportSize({ width: 1440, height: 1100 });
      await login(page, h, password);

      await page.goto(h.admin + '/#/projects');
      await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
      await expect(page.locator('.project-list-row, .row').first()).toBeVisible();
      const projects = await visibleTerms(page);
      expect(projects).toEqual({});
      await expect(page.locator('#count')).not.toContainText('看板公开可访问');
      await expect(page.locator('#count')).not.toContainText('仓库 ID');
      // The repository number left the first screen but stays on hover, even for a row without a detail line.
      await expect(page.locator('#rows .row-content[title="编号 101"]')).toHaveCount(1);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await visibleTerms(page)).toEqual({});
      // On a phone the account menu is the only place that names the signed-in role (F4).
      await page.locator('#console-account').click();
      await expect(page.locator('#console-account-role')).toHaveText('管理员');
      await page.keyboard.press('Escape');

      await page.setViewportSize({ width: 1440, height: 1100 });
      await readyIdentity(page, h.admin + '/#/identity');
      expect(await visibleTerms(page)).toEqual({});
      const advanced = page.getByTestId('advanced-help').filter({ hasText: '高级说明' }).first();
      await expect(advanced).toBeVisible();
      await expect(advanced).not.toHaveAttribute('open', /.*/);
      await advanced.locator('summary').click();
      await expect(advanced).toContainText('权限记录版本');
      await advanced.locator('summary').click();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await visibleTerms(page)).toEqual({});

      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.goto(h.admin + '/#/costs');
      await expect(page.getByRole('heading', { name: '用量', exact: true })).toBeVisible();
      // trigger load
      const view = page.getByRole('button', { name: '查看统计', exact: true });
      if (await view.isVisible()) await view.click();
      await expect(page.locator('#cost-body, #costs-panel, #count')).not.toHaveCount(0);
      expect(await visibleTerms(page)).toEqual({});
      const costHelp = page.getByTestId('advanced-help').filter({ hasText: '统计说明' });
      if (await costHelp.count()) {
        await expect(costHelp.first()).toBeVisible();
        await costHelp.first().locator('summary').click();
        await expect(costHelp.first()).toContainText('通过本系统发出的模型请求');
        await costHelp.first().locator('summary').click();
      }
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await visibleTerms(page)).toEqual({});

      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.goto(h.admin + '/#/projects/101/members');
      await expect(page.getByRole('heading', { name: '项目成员与授权来源' })).toBeVisible();
      expect(await visibleTerms(page)).toEqual({});
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await visibleTerms(page)).toEqual({});
    } finally {
      await h.stop();
    }
  });
});
