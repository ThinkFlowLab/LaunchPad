import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { clickAccountMenuEntry, openAccountMenu } from '../helpers/console-navigation.mjs';
import { seed } from '../../fixtures/store.mjs';

async function login(page, h, password, hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click(); await expect(page.locator('#workspace')).toBeVisible();
}

test('the shared shell groups projects by organization and keeps the selected project permission state in the nav', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
    // Two owners can install repositories with the same name; the picker has to show which organization a project came from.
    for (const [id, full, owner] of [['101', 'alpha/project-101', 'alpha'], ['102', 'beta/project-102', 'beta']]) {
      await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', full, id);
      await seed(h.store, 'UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', full, owner, id);
    }
    // A bot account with read-only role has real access gaps, and the installation snapshot the console already reads reports them.
    await seed(h.store, 'UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    // The searchable list keeps the organization grouping without reading permission snapshots per option.
    await expect(page.locator('#console-scope-projects [role=group]')).toHaveCount(2);
    await expect(page.locator('#console-scope-org-0 [role=option]')).toHaveText(['project-101']);
    await expect(page.locator('#console-scope-org-1 [role=option]')).toHaveText(['project-102']);
    // The sidebar scope picker names the organization and the project, and a project whose permissions are short of a feature says so there.
    await expect(page.locator('#console-project')).toContainText('project-101');
    await expect(page.locator('#console-project')).toContainText('alpha');
    const permission = page.locator('#console-permission [data-permission]');
    await expect(permission).toBeVisible(); await expect(permission).toContainText('权限不足');
    // The badge opens the same gap dialog the project list uses, and Escape returns to it.
    await permission.click();
    const gapDialog = page.getByRole('dialog', { name: '权限与事件缺口 · alpha/project-101', exact: true });
    await expect(gapDialog).toContainText('权限与事件缺口 · alpha/project-101');
    await page.keyboard.press('Escape'); await expect(gapDialog).toBeHidden();
    await expect(permission).toBeFocused();
    // Switching to a project whose snapshot has not answered yet must clear the previous project's badge at once: the
    // badge names a project and opens its dialog, so keeping it would describe something other than the scope text.
    // The snapshot is delayed here, because an assertion that retries cannot tell a cleared badge from a late answer.
    await page.route('**/api/installations?repository_id=102', async route => { await new Promise(resolve => setTimeout(resolve, 2500)); await route.continue(); });
    await page.evaluate(() => {
      const pageEl = document.querySelector('#project-page'), transitions = [];
      const observer = new MutationObserver(() => transitions.push(!!pageEl.querySelector('.project-head')));
      observer.observe(pageEl, { childList: true, subtree: true });
      window.navCapabilityTransitions = { observer, transitions };
    });
    const read102 = page.waitForResponse(response => new URL(response.url()).pathname === '/api/installations' && new URL(response.url()).searchParams.get('repository_id') === '102');
    await switchConsoleProject(page, '102');
    await expect(page.locator('#console-project')).toContainText('project-102');
    await expect(page.locator('#console-project')).toContainText('beta');
    await expect(page.locator('.workbench-top .workbench-tabs')).toHaveAttribute('data-project-id', '102');
    expect(await page.locator('#console-permission [data-permission]').count()).toBe(0);
    await read102;
    expect(await page.evaluate(() => window.navCapabilityTransitions.transitions)).toContain(false);
    await page.evaluate(() => window.navCapabilityTransitions.observer.disconnect());
    await page.unroute('**/api/installations?repository_id=102');
    // Re-reading the installation list drops the snapshot the navigation cached earlier, so the badge on returning to
    // the project comes from the new read instead of the page session's first answer.
    let snapshotReads = 0;
    page.on('request', request => { if (/\/api\/installations\?repository_id=101$/.test(request.url())) snapshotReads += 1; });
    // The sync answers here, so the assertion tests the order of the clear rather than the harness's missing installation
    // client: before the answer the cache still holds the old row, after it the bar reads the project again.
    await page.route('**/api/installations/sync', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [] }) }));
    await switchConsoleProject(page, '');
    await page.goto(h.admin + '/#/settings/github');
    const sync = page.getByRole('button', { name: '同步安装列表', exact: true });
    await expect(sync).toBeVisible(); await sync.click(); await expect(sync).toBeEnabled();
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(page.locator('#console-permission [data-permission]')).toBeVisible();
    expect(snapshotReads).toBeGreaterThanOrEqual(1);
    // A project with nothing missing keeps the scope clean of any permission badge.
    await page.goto(h.admin + '/#/projects/102/overview');
    await expect(page.locator('#console-project')).toContainText('project-102');
    await expect(page.locator('#console-permission [data-permission]')).toHaveCount(0);
    // No breakpoint gains a page-level horizontal scrollbar from the scope text and badge.
    for (const width of [390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(h.admin + '/#/projects/101/overview');
      await expect(page.locator('#console-permission [data-permission]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width < 768) expect(await page.locator('#console-mobile-nav a').count()).toBe(3);
    }
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a background permission check reaches the scope bar without a fresh project read', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', 'alpha/project-101', '101');
    await seed(h.store, 'UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', 'alpha/project-101', 'alpha', '101');
    await seed(h.store, 'UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    // Grants older than the freshness window make the list run the background check by itself when it opens.
    await seed(h.store, 'UPDATE installed_repositories SET permissions_at=? WHERE repository_id=?', '2020-01-01T00:00:00.000Z', '101');
    await page.route('**/api/installations/permissions/check', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ repositories: [{ id: '101', full_name: 'alpha/project-101', owner_login: 'alpha', access_gaps: [] }] })
    }));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    const badge = page.locator('#console-permission [data-permission]');
    await expect(badge).toBeVisible();
    // Open the list so the check answers, then come back: the bar has to show what the check returned, not the row it
    // cached before that answer. A fresh project read would bring the old gap back, so no read may be needed here.
    await page.evaluate(() => { location.hash = '#/projects'; });
    await expect(page.locator('#rows .project-list-row')).toHaveCount(1);
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(page.locator('#console-project')).toContainText('project-101');
    await expect(badge).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a sync that answers after a project was opened still reaches the scope bar', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', 'alpha/project-101', '101');
    await seed(h.store, 'UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', 'alpha/project-101', 'alpha', '101');
    await seed(h.store, 'UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    // The GitHub round trip is modelled here: the snapshot only loses its gap once the sync has answered.
    let synced = false;
    await page.route('**/api/installations/sync', async route => {
      await new Promise(resolve => setTimeout(resolve, 1500));
      synced = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [] }) });
    });
    await page.route('**/api/installations?repository_id=101', route => synced
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ repositories: [{ id: '101', full_name: 'alpha/project-101', owner_login: 'alpha', access_gaps: [] }] }) })
      : route.continue());
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    const badge = page.locator('#console-permission [data-permission]');
    await expect(badge).toBeVisible();
    // Open the list, start the sync, and open the project again while the answer is still in flight: that read caches
    // the pre-sync row, so the answer itself has to drop it after it lands, not before it starts.
    await page.goto(h.admin + '/#/settings/github');
    await page.getByRole('button', { name: '同步安装列表', exact: true }).click();
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(badge).toBeVisible();
    await expect(badge).toHaveCount(0, { timeout: 15000 });
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('admin-area', () => {
  async function login(page, h, username, password, hash = '#/projects') {
    await page.goto(h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible();
    await expect(page.locator('#rows .row')).toHaveCount(1);
  }

  // System Settings is unified across all roles and filtered by capability; Personal Settings holds pure personal items only.
  test('#550 #1369 系统设置按能力过滤分类，个人设置仅保留纯个人项；桌面与手机导航完整且不越权', async ({ page, browser }) => {
    test.setTimeout(90000);
    const h = await harness();
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const memberPassword = testPassword();
      expect((await admin('/api/users', 'POST', { username: 'admin-area-member', password: memberPassword, repository_ids: ['101'] })).status).toBe(201);

      // Super administrator: 系统设置 lists all 10 business pages across 3 groups, and reruns onboarding via header action.
      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, h, 'administrator', password);
      await page.locator('.console-settings-nav').getByRole('link', { name: '系统设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/settings\/access$/);
      const platformNav = page.getByRole('navigation', { name: '系统设置类别' });
      await expect(platformNav.getByRole('link')).toHaveText(['公网接入', 'GitHub 接入', '飞书接入', '共享模型', '平台助手与记忆', '工作电脑与工具', '计算节点与 SSH', '组织与用户', '监控与存储', '角色意见箱']);
      await page.getByTestId('settings-rerun-onboarding').click();
      await expect(page).toHaveURL(/#\/settings\/onboarding/);
      await expect(page.locator('#onboarding-panel')).toBeVisible();
      // 个人设置 holds only the 8 pure personal pages for every role; legacy #/storage redirects cleanly to 系统设置 → 监控与存储.
      await page.locator('.console-settings-nav').getByRole('link', { name: '个人设置', exact: true }).click();
      const superPersonalNav = page.getByRole('navigation', { name: '个人设置类别' });
      await expect(superPersonalNav.getByRole('link')).toHaveText(['身份与权限', '我的 Skill', '个人代理与授权', '我的授权', '个人画像', '我的飞书', '个人助手记忆', 'Agent API 与令牌']);
      await page.goto(h.admin + '/#/storage');
      await expect(page).toHaveURL(/#\/settings\/storage$/);
      await expect(page.locator('#settings-panel')).toBeVisible();
      await expect(page.locator('.console-settings-nav').getByRole('link', { name: '系统设置', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('navigation', { name: '系统设置类别' }).getByRole('link', { name: '监控与存储', exact: true })).toHaveAttribute('aria-current', 'page');

      // On the phone the account menu carries Agent API 与 Skill, 个人设置, and 系统设置.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects');
      await clickAccountMenuEntry(page, '系统设置', ['个人画像', 'Agent API 与 Skill', '个人设置', '系统设置', '飞书会话']);
      await expect(page).toHaveURL(/#\/settings\/access$/);
      const picker = page.getByLabel('当前页面', { exact: true });
      await expect(picker).toBeVisible();
      for (const key of ['access', 'github', 'feishu', 'models', 'assistant', 'computers', 'nodes', 'organizations', 'storage', 'feedback']) {
        await expect(picker.locator(`option[value="#/settings/${key}"]`)).toHaveCount(1);
      }
      await page.getByTestId('settings-rerun-onboarding').click();
      await expect(page.locator('#onboarding-panel')).toBeVisible();
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);

      // Project administrator: sees 系统设置 with capability-filtered categories (飞书接入, 监控与存储); forbidden routes (including 公网接入) show settings-forbidden without restricted API calls.
      const context = await browser.newContext(), member = await context.newPage();
      try {
        await member.setViewportSize({ width: 1440, height: 900 });
        await login(member, h, 'admin-area-member', memberPassword);
        await expect(member.locator('.console-settings-nav a')).toHaveText(['Agent API 与 Skill', '个人设置', '系统设置']);
        await expect(member.locator('#console-sidebar').getByRole('button', { name: '仓库事件', exact: true })).toHaveCount(0);
        await member.locator('.console-settings-nav').getByRole('link', { name: '系统设置', exact: true }).click();
        await expect(member).toHaveURL(/#\/settings\/feishu$/);
        await expect(member.getByRole('navigation', { name: '系统设置类别' }).getByRole('link')).toHaveText(['飞书接入', '监控与存储']);
        // A typed super-admin-only settings address stays safely on the settings-forbidden card without calling restricted APIs.
        await member.goto(h.admin + '/#/settings/access');
        await expect(member.getByTestId('settings-forbidden')).toBeVisible();
        await member.goto(h.admin + '/#/settings/onboarding');
        await expect(member.getByTestId('settings-forbidden')).toBeVisible();
        await expect(member.locator('#onboarding-panel')).toBeHidden();

        await member.setViewportSize({ width: 390, height: 844 });
        await member.goto(h.admin + '/#/projects');
        await openAccountMenu(member, ['个人画像', 'Agent API 与 Skill', '个人设置', '系统设置', '飞书会话']);
        await expect(member.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);

        // Remaining management addresses still open. #/events is not a page.
        await member.goto(h.admin + '/#/costs');
        await expect(member.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
        await member.goto(h.admin + '/#/events');
        const missing = member.locator('[data-page-not-found="console"]');
        await expect(missing).toBeVisible();
        await expect(missing.getByRole('heading', { name: '找不到这个页面', exact: true })).toBeVisible();
        await expect(member.locator('[data-delivery-record]')).toHaveCount(0);
        await expect(member.getByRole('button', { name: '查看详情', exact: true })).toHaveCount(0);
      } finally { await context.close(); }
    } finally { await h.stop(); }
  });
});

test.describe('primary-nav', () => {
  async function login(page, h, username, password, hash = '#/projects') {
    await page.goto(h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible();
  }

  async function visiblePrimaryCaptions(page) {
    return page.locator('#console-sidebar').evaluate(root => {
      const nodes = [...root.querySelectorAll('.console-primary-nav [data-tab], .console-primary-nav a, .console-settings-nav a, #identity [data-console-nav]')]
        .filter(node => {
          const style = getComputedStyle(node);
          return style.display !== 'none' && style.visibility !== 'hidden' && !node.hidden && node.getClientRects().length;
        });
      return nodes.map(node => (node.textContent || '').trim()).filter(Boolean);
    });
  }

  // #549, #1369, #50 S2: a project administrator's navigation is a super administrator's without 全局设置. The all-projects
  // rail carries the four top-level pages plus the pinned entries; 用量与成本 sits in the project work navigation and 存储
  // under 个人设置.
  test('#549 #1369 项目管理员侧栏没有更多功能，用量与成本和存储有可见入口，1440/768/390 无横向溢出', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness();
    try {
      const { admin } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const password = testPassword();
      const created = await admin('/api/users', 'POST', { username: 'nav-member', password, repository_ids: ['101'] });
      expect(created.status).toBe(201);
      const personal = ['身份与权限', '我的 Skill', '个人代理与授权', '我的授权', '个人画像', '我的飞书', '个人助手记忆', 'Agent API 与令牌'];

      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, h, 'nav-member', password);
      expect(await visiblePrimaryCaptions(page)).toEqual(['工作台', '项目', '助手', '飞书会话', 'Agent API 与 Skill', '个人设置', '系统设置']);
      for (const name of ['更多功能', '存储', '全局设置']) await expect(page.locator('#console-sidebar').getByRole('link', { name, exact: true })).toHaveCount(0);
      await expect(page.locator('#console-sidebar').getByRole('button', { name: '仓库事件', exact: true })).toHaveCount(0);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(1440);

      const sidebar = page.locator('#console-sidebar');
      // #50 S2: 用量与成本 lives in the project work navigation; the all-projects rail carries the four top-level pages.
      await switchConsoleProject(page, '101');
      await sidebar.getByRole('link', { name: '用量与成本', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects\/101\/costs$/);
      await expect(page.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: '用量与成本', exact: true })).toHaveAttribute('aria-current', 'page');
      // 个人设置 opens #/identity with the 5 pure personal entries.
      await sidebar.getByRole('link', { name: '个人设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity$/);
      const personalNav = page.getByRole('navigation', { name: '个人设置类别' });
      await expect(personalNav.getByRole('link')).toHaveText(personal);
      // 系统设置 opens the first accessible category (#/settings/feishu) and lets project admins reach 监控与存储 cleanly.
      await sidebar.getByRole('link', { name: '系统设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/settings\/feishu$/);
      const settingsNav = page.getByRole('navigation', { name: '系统设置类别' });
      await expect(settingsNav.getByRole('link', { name: '监控与存储', exact: true })).toBeVisible();
      await settingsNav.getByRole('link', { name: '监控与存储', exact: true }).click();
      await expect(page).toHaveURL(/#\/settings\/storage$/);
      await expect(page.locator('#settings-panel')).toContainText('这里统计');
      await expect(settingsNav.getByRole('link', { name: '监控与存储', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(sidebar.getByRole('link', { name: '系统设置', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('#page-title')).toHaveText('系统设置');

      // The all-projects rail is checked again at tablet width; switch the retained project scope back to all projects.
      await switchConsoleProject(page, '');
      await page.setViewportSize({ width: 768, height: 900 });
      await expect(page.locator('#console-sidebar')).toBeVisible();
      expect(await visiblePrimaryCaptions(page)).toEqual(['工作台', '项目', '助手', '飞书会话', 'Agent API 与 Skill', '个人设置', '系统设置']);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(768);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects');
      await expect(page.locator('#console-sidebar')).toBeHidden();
      await expect(page.locator('#console-mobile-nav')).toBeVisible();
      await expect(page.locator('#console-mobile-nav a')).toHaveText(['工作台', '项目', '助手']);
      const boxes = await page.locator('#console-mobile-nav a').evaluateAll(nodes =>
        nodes.map(n => ({ width: n.getBoundingClientRect().width, height: n.getBoundingClientRect().height })));
      expect(boxes.every(b => b.width >= 44 && b.height >= 44)).toBe(true);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
      await page.locator('#console-mobile-nav').getByRole('link', { name: '工作台', exact: true }).click();
      await expect(page.getByTestId('workbench-home')).toBeVisible();
      // The phone reaches 个人设置 and 系统设置 from the account menu, and 监控与存储 from 系统设置's page picker.
      await page.locator('#console-account').click();
      await page.locator('#console-account-menu').getByRole('link', { name: '个人设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity$/);
      const picker = page.getByLabel('当前页面', { exact: true });
      await expect(picker.locator('option')).toHaveText(personal);
      await clickAccountMenuEntry(page, '系统设置', ['个人画像', 'Agent API 与 Skill', '个人设置', '系统设置', '飞书会话']);
      await expect(page).toHaveURL(/#\/settings\/feishu$/);
      await expect(picker.locator('option[value="#/settings/storage"]')).toHaveText('监控与存储');
      await picker.selectOption('#/settings/storage');
      await expect(page.locator('#settings-panel')).toContainText('这里统计');
      await expect(picker).toHaveValue('#/settings/storage');
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
    } finally { await h.stop(); }
  });
});

test.describe('nav-shell', () => {
  test('scope work links open real pages and the assistant deep link survives reload', async({page})=>{
    const h=await harness(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    try {
      const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
      await page.goto(h.admin+'/#/projects/101/overview');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.workspace-overview')).toBeVisible();
      for(const [key,caption] of [['release','发版本'],['knowledge','项目知识'],['ai/history','历史记录'],['overview','项目总览']]) {
        await page.locator('#tabs').getByRole('link',{name:caption,exact:true}).click();await expect(page).toHaveURL(new RegExp('#/projects/101/'+key+'$'));
        await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
        await expect(page.locator('#tabs [aria-current=page]')).toHaveText(caption);await expect(page.locator('#console-secondary-nav')).toBeHidden();
      }
      await page.locator('#tabs').getByRole('link',{name:'管理助手',exact:true}).click();await expect(page.locator('#management-chat')).toBeVisible();await expect(page).toHaveURL(/#\/projects\/101\/management$/);
      await page.reload();await expect(page.locator('#management-chat')).toBeVisible();await expect(page.locator('#tabs [aria-current=page]')).toHaveText('管理助手');
      expect(errors).toEqual([]);
    }finally{await h.stop();}
  });
});
