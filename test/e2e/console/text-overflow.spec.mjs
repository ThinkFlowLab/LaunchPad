import { test, expect } from '@playwright/test';
import { openRoleAdvanced } from '../helpers/open-role-advanced.mjs';
import { resolve } from 'node:path';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { seed } from '../../fixtures/store.mjs';
import { projectRow } from '../helpers/project-list.mjs';

// #561: long titles and notes ellipsize; 390 keeps 设置 visible and 退出登录 reachable in the #481 account menu; 1440 does not over-truncate medium names.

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

const longName = 'fixture/an-extraordinarily-long-repository-name-used-to-verify-ellipsis-truncation-on-narrow-screens';

/** The name of a project, its marks and the commands at the end of its line never share pixels. */
async function assertNameSeparated(page, id) {
  const list = await page.evaluate(id => {
    const row = document.querySelector(`.project-list-row[data-repository-id="${id}"]`), title = row.querySelector('.project-title'), actions = row.querySelector('.project-actions'), style = getComputedStyle(title);
    const controls = [...actions.querySelectorAll('button, summary, a')].filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect()), name = title.getBoundingClientRect();
    return { title: title.title, ellipsis: style.textOverflow, nowrap: style.whiteSpace, truncated: title.scrollWidth > title.clientWidth + 1, controls: controls.length,
      covered: controls.some(box => box.left < name.right && name.left < box.right && box.top < name.bottom && name.top < box.bottom), outside: controls.some(box => box.right > innerWidth), overflow: document.documentElement.scrollWidth };
  }, id);
  expect(list).toMatchObject({ covered: false, outside: false }); expect(list.controls).toBeGreaterThan(0);
  return list;
}

test('#561 长文本截断，窄屏不遮挡主操作，桌面不误截中等名称', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h);
    const a = await account(admin);
    await repository(admin, a.id, '101');
    const long = await repository(admin, a.id, '202');
    await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', longName, '202');
    await seed(h.store, 'UPDATE installed_repositories SET full_name=? WHERE repository_id=?', longName, '202');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect.poll(() => page.evaluate(() => announcedPage)).toBe('page:inbox');
    // After #481, 390 hides the inline 退出登录 and puts it in the account menu; the control itself must stay on-screen.
    const accountBtn = page.locator('#console-account');
    await expect(accountBtn).toBeVisible();
    await accountBtn.click();
    const accountMenu = page.locator('#console-account-menu');
    await expect(accountMenu.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
    await expect(accountMenu.locator('#console-account-role')).toHaveText('管理员');
    await page.keyboard.press('Escape');
    await expect(accountMenu).toBeHidden();
    await page.goto(h.admin + '/#/projects');
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
    await expect(projectRow(page, '202').locator('.project-title')).toBeVisible();

    const header = await page.evaluate(() => {
      const account = document.getElementById('console-account');
      const ab = account.getBoundingClientRect();
      return {
        accountVisible: ab.width > 0 && ab.height >= 44 && ab.right <= 390.5 && ab.top >= 0 && ab.bottom > 0,
        overflow: document.documentElement.scrollWidth,
      };
    });
    expect(header.accountVisible).toBe(true);
    expect(header.overflow).toBe(390);

    const list = await assertNameSeparated(page, '202');
    expect(list).toMatchObject({ title: longName, ellipsis: 'ellipsis', nowrap: 'nowrap', truncated: true, overflow: 390 });

    await page.setViewportSize({ width: 320, height: 700 });
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
    await assertNameSeparated(page, '202');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/settings/organizations');
    await expect(page.getByTestId('settings-organizations-projects-strip')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Folded state first: the page's primary action stays visible and no note is drawn over it (F5).
    await page.goto(h.admin + '/#/identity');
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible({ timeout: 15000 });
    const primary = page.locator('.identity-primary').first();
    await expect(primary).toBeVisible();
    const folded = await primary.evaluate(btn => {
      const bb = btn.getBoundingClientRect();
      const notes = [...document.querySelectorAll('.identity-layout .muted, .identity-overview .muted')].filter(n => n.getClientRects().length);
      return {
        width: bb.width, height: bb.height, right: bb.right,
        overlaps: notes.some(n => { const nb = n.getBoundingClientRect(); return !(nb.right <= bb.left || bb.right <= nb.left || nb.bottom <= bb.top + 1 || bb.bottom <= nb.top); }),
      };
    });
    expect(folded.overlaps).toBe(false);
    expect(folded.height).toBeGreaterThanOrEqual(44);
    expect(folded.right).toBeLessThanOrEqual(390.5);
    await readyIdentity(page, h.admin + '/#/identity');
    const identity = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '切换组织');
      const notes = [...document.querySelectorAll('.identity-layout .muted, .identity-overview .muted')];
      const bb = btn.getBoundingClientRect();
      const overlaps = notes.some(n => {
        const nb = n.getBoundingClientRect();
        return !(nb.right <= bb.left || bb.right <= nb.left || nb.bottom <= bb.top + 1 || bb.bottom <= nb.top);
      });
      const clamp = notes.map(n => getComputedStyle(n).webkitLineClamp);
      return {
        overlaps,
        clamp,
        btnVisible: bb.height > 0 && bb.width > 0,
        accountRight: document.getElementById('console-account').getBoundingClientRect().right,
        overflow: document.documentElement.scrollWidth,
      };
    });
    expect(identity.overlaps).toBe(false);
    expect(identity.btnVisible).toBe(true);
    expect(identity.accountRight).toBeLessThanOrEqual(390.5);
    expect(identity.overflow).toBe(390);
    expect(identity.clamp.some(v => v === '4')).toBeTruthy();

    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto(h.admin + '/#/projects');
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
    await expect(projectRow(page, '101')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await assertNameSeparated(page, '101')).toMatchObject({ title: 'fixture/project-101', truncated: false, overflow: 1440 });
    await expect(page.locator('.current-user-role').first()).toBeVisible();

    await readyIdentity(page, h.admin + '/#/identity');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);

    await page.goto(h.admin + '/#/projects/101/roles');
    await openRoleAdvanced(page);
    await expect(page.getByRole('heading', { name: '角色概览' })).toBeVisible();
    await expect(page.locator('table[aria-label="角色解析结果"]')).toBeVisible();
    const roles = await page.evaluate(() => {
      // The duty column, not the #569 required-role reason in the 启用 column.
      const muted = document.querySelector('.roles-page .project-table td[data-label="职责"] .muted');
      if (!muted) return { missing: true };
      const cs = getComputedStyle(muted);
      const reason = document.querySelector('.roles-page .project-table .role-enable-reason');
      return { clamp: cs.webkitLineClamp, overflow: cs.overflow, title: muted.title, text: muted.textContent,
        reasonClamp: reason ? getComputedStyle(reason).webkitLineClamp : null };
    });
    expect(roles.missing).toBeFalsy();
    expect(roles.clamp).toBe('2');
    // The clamped duty keeps its full text in title, with no textContent fallback in the assertion.
    expect(roles.title).toBeTruthy();
    expect(roles.title).toBe(roles.text);
    // The required-role reason explains a locked switch and is never clipped.
    expect(roles.reasonClamp === null || roles.reasonClamp === 'none').toBeTruthy();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/projects/101/roles');
    await openRoleAdvanced(page);
    await expect(page.getByRole('heading', { name: '角色概览' })).toBeVisible();
  } finally {
    await h.stop();
  }
});
