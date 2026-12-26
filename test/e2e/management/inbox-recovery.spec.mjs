import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { rmSync } from 'node:fs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { copyGet, auditAll } from '../../fixtures/identity-copies.mjs';

import { seed, seed as seedTable } from '../../fixtures/store.mjs';
async function prepared(page, width = 390) {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    // One statement, so the 51 tasks commit together.
    const rows = Array.from({ length: 51 }, (_, i) => ['inbox-' + i, 'Configure task ' + i, `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`]);
    await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,phase,error_code,updated_at)
      VALUES ${rows.map(() => "(?,'101','review.issue','waiting_configuration',?,'model','model_not_configured',?)").join(',')}`, ...rows.flat());
    await page.setViewportSize({ width, height: 844 }); await page.goto(h.admin + '/#/inbox/all/50');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(item(page)).toBeVisible(); return { h, admin };
  } catch (error) { await h.stop(); throw error; }
}
const item = page => page.locator('.console-inbox [data-task-id="inbox-50"]');
const open = page => item(page).getByRole('button', { name: '查看任务', exact: true });
const detail = page => page.locator('#task-view');

for (const width of [390, 1440]) test(`configuration recovery returns to the same inbox page and waits for a real retry receipt (${width}px)`, async ({ page }) => {
  const { h, admin } = await prepared(page, width), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Recovery model', api_url: 'http://127.0.0.1:9/v1', api_key: testPassword() })).value.model;
    const before = (await auditAll(h.store, 'SELECT * FROM audit'));
    await expect(item(page)).toContainText('检查项目的模型地址、模型名和 API Key');
    await open(page).click(); await detail(page).getByRole('button', { name: '打开项目模型配置', exact: true }).click();
    await expect(detail(page)).toBeHidden(); await expect(page).toHaveURL(/#\/projects\/101\/model$/);
    expect((await auditAll(h.store, 'SELECT * FROM audit'))).toEqual(before);
    await page.getByRole('combobox', { name: '默认模型', exact: true }).selectOption(model.id);
    await consoleSave(page).click();
    await expect(page.getByText('已保存模型设置', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: '返回待处理列表', exact: false }).click();
    await expect(page).toHaveURL(/#\/inbox\/all\/50$/); await expect(open(page)).toBeFocused();
    // Saving configuration does not prove this task resumed; it stays until its task record actually changes.
    await expect(item(page)).toBeVisible(); expect(copyGet(h.store, "SELECT status FROM tasks WHERE id='inbox-50'").status).toBe('waiting_configuration');
    await open(page).click();
    await detail(page).getByRole('button', { name: '重试', exact: true }).click();
    await expect(detail(page).locator('#task-badges')).toContainText('待执行');
    await detail(page).getByRole('button', { name: '关闭', exact: true }).click();
    await expect(item(page)).toHaveCount(0); await expect(page.getByRole('button', { name: '刷新待处理', exact: true })).toBeFocused();
    await expect(page).toHaveURL(/#\/inbox\/all\/50$/);
    expect((await auditAll(h.store, "SELECT * FROM audit WHERE action='task.retry'"))).toHaveLength(1);
    expect(copyGet(h.store, "SELECT status FROM tasks WHERE id='inbox-50'").status).toBe('queued');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a rejected retry keeps the item and return focus, and recorded failures choose only their applicable configuration page', async ({ page }) => {
  const { h } = await prepared(page);
  try {
    await open(page).click();
    await page.route('**/api/tasks/inbox-50/retry', route => route.fulfill({ status: 409, json: { error: 'task_already_running' } }));
    await detail(page).getByRole('button', { name: '重试', exact: true }).click();
    await expect(detail(page).locator('#task-error')).toContainText('不用再次重试');
    await page.keyboard.press('Escape'); await expect(open(page)).toBeFocused(); await expect(item(page)).toBeVisible();
    for (const [code, caption, section] of [['role_disabled', '打开角色配置', 'roles'], ['environment_not_ready', '检查项目电脑', 'machine']]) {
      await seed(h.store, "UPDATE tasks SET error_code=? WHERE id='inbox-50'", code);
      await open(page).click(); await detail(page).getByRole('button', { name: caption, exact: true }).click();
      await expect(page).toHaveURL(new RegExp('#/projects/101/' + section + '$'));
      await page.getByRole('link', { name: '返回待处理列表', exact: false }).click(); await expect(open(page)).toBeFocused();
    }
    await seed(h.store, "UPDATE tasks SET error_code='model_unavailable' WHERE id='inbox-50'");
    await open(page).click(); await expect(detail(page).getByRole('button', { name: /打开项目模型配置|打开角色配置|检查项目电脑/ })).toHaveCount(0);
    expect((await auditAll(h.store, "SELECT * FROM audit WHERE action='task.retry'"))).toHaveLength(0);
  } finally { await h.stop(); }
});

test('a late inbox refresh after closing cannot replace a new page or steal its focus', async ({ page }) => {
  // This case spans setup, dialog dismissal, a gated response and navigation. Keep each asynchronous boundary explicit
  // so a missing refresh fails at its receipt check rather than an unbounded wait.
  test.setTimeout(120000);
  const { h } = await prepared(page);
  try {
    // Hold the parsed result, not a Playwright route that the browser can cancel during navigation.
    await page.evaluate(() => {
      const original = window.fetch;
      const { promise, resolve } = Promise.withResolvers();
      const refresh = { requests: 0, ready: false, release() { window.fetch = original; resolve(); } };
      window.inboxRefresh = refresh;
      window.fetch = async (...args) => {
        const url = new URL(args[0] instanceof Request ? args[0].url : args[0], location.href);
        if (url.pathname !== '/api/workbench') return original(...args);
        refresh.requests++;
        const response = await original(...args);
        const json = response.json.bind(response);
        response.json = async () => {
          const result = await json();
          refresh.ready = response.ok;
          await promise;
          return result;
        };
        return response;
      };
    });
    await open(page).click(); await expect(detail(page)).toBeVisible();
    expect(await page.evaluate(() => window.inboxRefresh.requests), 'opening the task must not refresh the inbox').toBe(0);
    await page.keyboard.press('Escape');
    await expect(detail(page)).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.inboxRefresh.ready), {
      timeout: 30000, message: 'closing the task must receive a successful inbox refresh',
    }).toBe(true);
    await page.locator('#console-mobile-nav').getByRole('link', { name: '项目', exact: true }).click();
    const heading = page.getByRole('heading', { name: '项目', exact: true }); await expect(heading).toBeVisible();
    const focus = page.locator('#console-mobile-nav').getByRole('link', { name: '助手', exact: true }); await focus.focus();
    await page.evaluate(async () => {
      window.inboxRefresh.release();
      // Let the API and inbox continuations run before checking the new page.
      await new Promise(requestAnimationFrame);
    });
    await expect(heading).toBeVisible(); await expect(focus).toBeFocused(); await expect(item(page)).toHaveCount(0);
  } finally {
    try {
      if (!page.isClosed()) await page.evaluate(() => window.inboxRefresh?.release());
    } finally { await h.stop(); }
  }
});

test('access revoked during an open task clears the returned inbox instead of retaining private rows', async ({ page }) => {
  const { h, admin } = await prepared(page);
  try {
    const password = testPassword(); await admin('/api/users', 'POST', { username: 'inbox-member', password, repository_ids: ['101'] });
    // #481: below the phone breakpoint sign-out lives in the account menu; wide screens keep the inline button.
    if (await page.locator('#console-account').isVisible()) { await page.locator('#console-account').click(); await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click(); }
    else await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible(); await page.goto(h.admin + '/#/projects/101/inbox');
    await page.getByLabel('用户名', { exact: true }).fill('inbox-member'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible(); await page.goto(h.admin + '/#/projects/101/inbox');
    const selected = page.locator('.console-inbox [data-task-id="inbox-0"]'); await selected.getByRole('button', { name: '查看任务', exact: true }).click();
    const member = copyGet(h.store, "SELECT id FROM users WHERE username='inbox-member'");
    await admin('/api/project-admin-assignments', 'PUT', { user_id: member.id, repository_ids: [] });
    await page.keyboard.press('Escape'); await expect(page.getByRole('heading', { name: '没有权限打开这个项目', exact: true })).toBeVisible();
    await expect(page.locator('.console-inbox [data-task-id]')).toHaveCount(0); await expect(page.locator('[data-project-unavailable=forbidden]')).toContainText('403');
    await expect(page.locator('.console-scope-trigger:visible')).toHaveAttribute('data-project-id', '');
  } finally { await h.stop(); }
});

test.describe('inbox-priority', () => {
  // #226 待我处理: every waiting item must say how urgent it is and how long it has waited, oldest first, so a person
  // can decide what to open next without reading each task.
  test('待处理列表显示优先级与已等待时长，并按状态变更时间从早到晚排列', async ({ page }) => {
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const ago = ms => new Date(Date.now() - ms).toISOString();
      const seed = async (id, status, priority, time, summary) => await seedTable(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,priority,created_at,updated_at)
        VALUES(?,?,'review.issue',?,'fixture',?,?,?,?)`, id, '101', status, Number(id.replace(/\D/g, '')) || 1, priority, time, time);
      await seed('fail-0', 'failed', 'P0', ago(3 * 24 * 3600e3), '任务 A 执行失败'); await seedTable(h.store, "UPDATE tasks SET summary='任务 A 执行失败' WHERE id='fail-0'");
      await seed('perm-1', 'waiting_permission', 'P1', ago(5 * 3600e3), '任务 B 等待权限'); await seedTable(h.store, "UPDATE tasks SET summary='任务 B 等待权限' WHERE id='perm-1'");
      await seed('conf-2', 'waiting_configuration', 'P2', ago(30 * 60e3), '任务 C 等待配置'); await seedTable(h.store, "UPDATE tasks SET summary='任务 C 等待配置' WHERE id='conf-2'");
      await seed('queue-3', 'queued', 'P0', ago(4 * 24 * 3600e3), '任务 D 排队');
      await seed('done-4', 'succeeded', 'P0', ago(6 * 24 * 3600e3), '任务 E 已完成');
      await page.goto(h.admin + '/#/inbox');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const rows = page.locator('.console-inbox [data-task-id]');
      await expect(rows).toHaveCount(3);
      // Queue order and completed work are not attention items, so the three waiting tasks are the only rows.
      await expect(rows).toHaveText([/任务 A 执行失败/, /任务 B 等待权限/, /任务 C 等待配置/]);
      // Each row names its urgency in the wording the task detail uses, and how long it has been waiting.
      await expect(rows.nth(0)).toContainText('P0 紧急止损');
      await expect(rows.nth(1)).toContainText('P1 核心阻塞');
      await expect(rows.nth(2)).toContainText('P2 正常开发');
      await expect(rows.nth(0)).toContainText('已等待 3 天');
      await expect(rows.nth(1)).toContainText('已等待 5 小时');
      await expect(rows.nth(2)).toContainText('已等待 30 分钟');
      // The waiting line keeps the timestamp it was computed from.
      await expect(rows.nth(0)).toContainText('最近状态变更');
      for (const [width, name] of [[390, 'inbox-390'], [768, 'inbox-768'], [1440, 'inbox-1440']]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(rows.nth(0).locator('text=/P0 紧急止损/')).toBeVisible();
        await expect(rows.nth(0).getByRole('button', { name: '查看任务', exact: true })).toBeVisible();
      }
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});

test.describe('inbox-empty-cta', () => {
  async function login(page, url, password) {
    await page.goto(url);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('待处理为空时给出项目列表/项目总览和新建任务的下一步（#690、#1222）', async ({ page }) => {
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await login(page, h.admin + '/#/inbox', password);
      const empty = page.locator('.console-inbox [data-testid=console-state-empty]');
      await expect(empty.getByRole('heading', { name: '当前范围没有待处理任务', exact: true })).toBeVisible();
      const next = page.locator('.console-inbox-next');
      await expect(next.getByRole('link', { name: '查看项目列表', exact: true })).toHaveAttribute('href', '#/projects');
      await expect(next.getByRole('link', { name: '新建任务', exact: true })).toHaveAttribute('href', '#/new-task');
      for (const [width, height, name] of [[390, 844, 'empty-390'], [1440, 900, 'empty-1440']]) {
        await page.setViewportSize({ width, height });
        // Hit-test each link centre on the first screen: toBeInViewport() alone misses a link covered by the fixed mobile bottom bar.
        const layout = await page.evaluate(() => {
          const card = document.querySelector('.console-inbox [data-testid=console-state-empty]').getBoundingClientRect();
          const links = [...document.querySelectorAll('.console-inbox-next a')].map(a => {
            const box = a.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return { text: hit?.closest('a')?.textContent.trim(), top: box.top, left: box.left, right: box.right };
          });
          return { links, cardCentre: card.left + card.width / 2 };
        });
        expect(layout.links.map(link => link.text)).toEqual(['查看项目列表', '新建任务']);
        // One centred row, lined up under the centred empty-state heading.
        expect(Math.abs(layout.links[0].top - layout.links[1].top)).toBeLessThan(1);
        const rowCentre = (layout.links[0].left + layout.links[1].right) / 2;
        expect(Math.abs(rowCentre - layout.cardCentre)).toBeLessThan(2);
      }
      // Shorter 390 screens (390x667) put the row behind the bottom bar on the first screen; the page still scrolls far enough
      // that each link clears the bar and takes the click, so it is never a dead end.
      await page.setViewportSize({ width: 390, height: 667 });
      for (const name of ['查看项目列表', '新建任务']) {
        const hit = await next.getByRole('link', { name, exact: true }).evaluate(a => {
          a.scrollIntoView({ block: 'center' });
          const box = a.getBoundingClientRect(), bar = document.querySelector('#console-mobile-nav').getBoundingClientRect().top;
          return { text: document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('a')?.textContent.trim(), aboveBar: box.bottom <= bar + 1 };
        });
        expect(hit).toEqual({ text: name, aboveBar: true });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await switchConsoleProject(page, '101');
      await expect(page).toHaveURL(/#\/projects\/101\/inbox$/);
      await expect(empty.getByRole('heading', { name: '当前范围没有待处理任务', exact: true })).toBeVisible();
      await expect(page.locator('.console-inbox-next').getByRole('link', { name: '查看项目总览', exact: true })).toHaveAttribute('href', '#/projects/101/overview');
      const newTask = page.locator('.console-inbox-next').getByRole('link', { name: '新建任务', exact: true });
      await expect(newTask).toHaveAttribute('href', '#/projects/101/new-task');
      await newTask.click();
      await expect(page).toHaveURL(/#\/projects\/101\/new-task$/);
      await expect(page.locator('#console-page h1')).toHaveText('新建任务');
      await expect(page.getByRole('button', { name: '提交任务', exact: true })).toBeEnabled();
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });

  test('待处理有事项时不出现空状态下一步（#690）', async ({ page }) => {
    const h = await harness();
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const time = new Date().toISOString();
      await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,priority,created_at,updated_at)
        VALUES('fail-0','101','review.issue','failed','任务失败',1,'P0',?,?)`, time, time);
      await login(page, h.admin + '/#/inbox', password);
      await expect(page.locator('.console-inbox [data-task-id="fail-0"]')).toBeVisible();
      await expect(page.locator('.console-inbox-next')).toHaveCount(0);
      await expect(page.locator('.console-inbox [data-testid=console-state-empty]')).toHaveCount(0);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
