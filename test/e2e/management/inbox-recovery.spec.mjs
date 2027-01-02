import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { rmSync } from 'node:fs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { copyGet, auditAll } from '../../fixtures/identity-copies.mjs';

import { seed } from '../../fixtures/store.mjs';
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
    await expect(page).toHaveURL(/#\/inbox\?offset=50$/); await expect(item(page)).toBeVisible();
    // A phone shows the list first; a wide window has the only thing of this page open beside it.
    if (width < 1100) await item(page).click();
    await expect(open(page)).toBeVisible(); return { h, admin };
  } catch (error) { await h.stop(); throw error; }
}
const item = page => page.locator('.inbox-row[data-work-key="task:inbox-50"]');
const open = page => page.getByTestId('inbox-detail').getByRole('button', { name: '查看任务', exact: true });
const detail = page => page.locator('#task-view');

for (const width of [390, 1440]) test(`configuration recovery returns to the same thing in the inbox and waits for a real retry receipt (${width}px)`, async ({ page }) => {
  const { h, admin } = await prepared(page, width), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Recovery model', api_url: 'http://127.0.0.1:9/v1', api_key: testPassword() })).value.model;
    const before = (await auditAll(h.store, 'SELECT * FROM audit'));
    const address = page.url(); await expect(page.getByTestId('inbox-detail')).toContainText('检查项目的模型地址、模型名和 API Key');
    await open(page).click(); await detail(page).getByRole('button', { name: '打开项目模型配置', exact: true }).click();
    await expect(detail(page)).toBeHidden(); await expect(page).toHaveURL(/#\/projects\/101\/model$/);
    expect((await auditAll(h.store, 'SELECT * FROM audit'))).toEqual(before);
    await page.getByRole('combobox', { name: '默认模型', exact: true }).selectOption(model.id);
    await consoleSave(page).click();
    await expect(page.getByText('已保存模型设置', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: '返回待处理', exact: false }).click();
    await expect(page).toHaveURL(address); await expect(open(page)).toBeFocused();
    // Saving configuration does not prove this task resumed; it stays until its task record actually changes.
    expect(copyGet(h.store, "SELECT status FROM tasks WHERE id='inbox-50'").status).toBe('waiting_configuration');
    await open(page).click();
    await detail(page).getByRole('button', { name: '重试', exact: true }).click();
    await expect(detail(page).locator('#task-badges')).toContainText('待执行');
    await detail(page).getByRole('button', { name: '关闭', exact: true }).click();
    // It no longer waits for anybody: the page is the list again, with a way to the pages before.
    await expect(item(page)).toHaveCount(0); await expect(page.getByTestId('inbox-detail')).toBeHidden();
    await expect(page).toHaveURL(/#\/inbox\?offset=50$/); await expect(page.getByTestId('inbox-tab-all')).toContainText('50');
    await page.getByRole('link', { name: '回到第一页', exact: true }).click(); await expect(page.locator('.inbox-row')).toHaveCount(50);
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
    await page.keyboard.press('Escape'); await expect(open(page)).toBeFocused();
    for (const [code, caption, section] of [['role_disabled', '打开角色配置', 'roles'], ['environment_not_ready', '检查项目电脑', 'machine']]) {
      await seed(h.store, "UPDATE tasks SET error_code=? WHERE id='inbox-50'", code);
      await open(page).click(); await detail(page).getByRole('button', { name: caption, exact: true }).click();
      await expect(page).toHaveURL(new RegExp('#/projects/101/' + section + '$'));
      await page.getByRole('link', { name: '返回待处理', exact: false }).click(); await expect(open(page)).toBeFocused();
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
        if (url.pathname !== '/api/board/delivery-progress') return original(...args);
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
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible(); await page.goto(h.admin + '/#/inbox');
    await page.getByLabel('用户名', { exact: true }).fill('inbox-member'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible(); await page.goto(h.admin + '/#/inbox');
    await page.locator('.inbox-row[data-work-key="task:inbox-0"]').click(); await open(page).click();
    const member = copyGet(h.store, "SELECT id FROM users WHERE username='inbox-member'");
    await admin('/api/project-admin-assignments', 'PUT', { user_id: member.id, repository_ids: [] });
    await page.keyboard.press('Escape'); await expect(page.locator('#task-view')).toBeHidden();
    await expect(page.getByTestId('inbox')).toContainText('没有等你处理的事');
    await expect(page.locator('.inbox-row')).toHaveCount(0); await expect(page.getByTestId('inbox-detail')).toBeHidden();
  } finally { await h.stop(); }
});

test.describe('inbox-priority', () => {
  // #226: every waiting item must say how long it has waited, and mark what is urgent, so a person can decide what to
  // open next without reading each task.
  test('待处理列表标出紧急程度与等待时长，急的在前', async ({ page }) => {
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const ago = ms => new Date(Date.now() - ms).toISOString();
      const insert = (id, status, priority, time, summary) => seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,priority,created_at,updated_at) VALUES(?,'101','task.request',?,?,?,?,?)", id, status, summary, priority, time, time);
      await insert('configuration', 'waiting_configuration', 'P2', ago(30 * 60e3), '任务 C 等待配置');
      await insert('permission', 'waiting_permission', 'P1', ago(5 * 3600e3), '任务 B 等待权限');
      await insert('failed', 'failed', 'P0', ago(3 * 24 * 3600e3), '任务 A 执行失败');
      await insert('queued', 'queued', 'P0', ago(4 * 24 * 3600e3), '任务 D 排队');
      await insert('done', 'succeeded', 'P0', ago(6 * 24 * 3600e3), '任务 E 已完成');
      await page.goto(h.admin + '/#/inbox');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const rows = page.locator('.inbox-row');
      // Queued and completed work does not wait for a person, so the three waiting tasks are the only rows.
      await expect(rows).toHaveText([/任务 A 执行失败.*任务执行失败.*P0.*3 天/, /任务 B 等待权限.*等待权限确认.*P1.*5 小时/, /任务 C 等待配置.*缺少项目配置.*30 分钟/]);
      for (const [width, height] of [[390, 844], [768, 900], [1440, 900]]) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(rows.nth(0).getByText('P0', { exact: true })).toBeVisible();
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

  test('待处理为空时给出下一步（#690、#1222）', async ({ page }) => {
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await login(page, h.admin + '/#/inbox', password);
      const inbox = page.getByTestId('inbox'), next = inbox.getByRole('link', { name: '看进行中的任务', exact: true });
      await expect(inbox.getByRole('heading', { name: '没有等你处理的事', exact: true })).toBeVisible();
      await expect(next).toHaveAttribute('href', '#/tasks'); await expect(page.getByTestId('inbox-detail')).toBeHidden();
      // Hit-test the link on the first screen: toBeInViewport() alone misses a link covered by the fixed bottom bar of a phone.
      for (const [width, height] of [[390, 844], [390, 667], [1440, 900]]) {
        await page.setViewportSize({ width, height });
        expect(await next.evaluate(a => { const box = a.getBoundingClientRect(); return a.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)); }), `${width}×${height}`).toBe(true);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await switchConsoleProject(page, '101');
      await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
      await expect(page.locator('.work-rows')).toContainText('没有等你处理的任务');
      const newTask = page.locator('.work-page').getByRole('link', { name: '新建任务', exact: true });
      await expect(newTask).toHaveAttribute('href', '#/projects/101/new-task');
      await newTask.click();
      await expect(page).toHaveURL(/#\/projects\/101\/new-task$/);
      await expect(page.locator('#console-page h1')).toHaveText('新建任务');
      await expect(page.getByRole('button', { name: '提交任务', exact: true })).toBeEnabled();
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });

  test('待处理有事项时不出现空状态（#690）', async ({ page }) => {
    const h = await harness();
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const time = new Date().toISOString();
      await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,priority,created_at,updated_at)
        VALUES('fail-0','101','review.issue','failed','任务失败',1,'P0',?,?)`, time, time);
      await login(page, h.admin + '/#/inbox', password);
      await expect(page.locator('.inbox-row')).toHaveCount(1);
      await expect(page.getByTestId('inbox').locator('.console-state')).toHaveCount(0);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
