import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { openRoleAdvanced, openRoleFromList, openRoleFormAdvanced } from '../helpers/open-role-advanced.mjs';
import { promptEditor, promptReading } from '../helpers/prompt-editor.mjs';
import { consoleSave, compareWithServer, confirmDiscard } from '../helpers/console-save.mjs';

async function loginRoles(page, h, password) {
  await page.goto(h.admin + '/#/projects/101/roles');
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await openRoleAdvanced(page);
}

test('#569 角色页用满内容区，不裁切文字；必需角色写明不能关闭的原因', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');

    await page.setViewportSize({ width: 1440, height: 900 });
    await loginRoles(page, h, password);
    const table = page.getByRole('table', { name: '角色解析结果', exact: true });
    await expect(table.getByRole('link', { name: 'Developer', exact: true })).toBeVisible();

    const layout = await page.evaluate(() => {
      const pageEl = document.querySelector('.project-page');
      const content = document.querySelector('.project-content');
      const nav = document.querySelector('.console-nav, #tabs, .console-sidebar, aside');
      const pb = pageEl?.getBoundingClientRect();
      const cb = content?.getBoundingClientRect();
      const clipped = [...document.querySelectorAll('.console-link, .roles-page a, .roles-page h2, .roles-page h3')]
        .filter(el => el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).textOverflow !== 'ellipsis')
        .map(el => el.textContent.trim().slice(0, 40));
      return {
        contentWidth: cb?.width || 0,
        pageWidth: pb?.width || 0,
        ratio: cb && pb ? cb.width / pb.width : 0,
        overflow: document.documentElement.scrollWidth,
        clipped,
        pageOverflow: pageEl ? getComputedStyle(pageEl).overflow : '',
      };
    });
    expect(layout.pageOverflow).not.toBe('clip');
    expect(layout.ratio).toBeGreaterThan(0.88);
    expect(layout.overflow).toBeLessThanOrEqual(1440);
    expect(layout.clipped).toEqual([]);
    // Every locked row's aria-describedby resolves to its own reason (no spaces, no shared ids).
    const described = await page.evaluate(() => [...document.querySelectorAll('input[type=checkbox][aria-describedby]')]
      .map(input => ({ id: input.getAttribute('aria-describedby'), text: document.getElementById(input.getAttribute('aria-describedby'))?.textContent || '' })));
    expect(described.length).toBeGreaterThan(0);
    for (const { id, text } of described) { expect(id).not.toMatch(/\s/); expect(text).toContain('不能关闭'); }
    expect(new Set(described.map(entry => entry.id)).size).toBe(described.length);

    await openRoleFromList(page, 'Manager');
    await expect(page.getByLabel('启用角色', { exact: true })).toBeDisabled();
    await expect(page.getByTestId('role-enable-reason')).toContainText('Manager是必需角色，不能关闭');
    const requiredBox = await page.evaluate(() => {
      const input = document.querySelector('.role-form input[type=checkbox]:disabled, .roles-page input[type=checkbox]:disabled');
      return { cursor: input ? getComputedStyle(input).cursor : 'missing', width: input?.getBoundingClientRect().width };
    });
    expect(requiredBox.cursor).toBe('not-allowed');
    expect(requiredBox.width).toBeGreaterThanOrEqual(16);

    await page.getByTestId('role-list-link').click();
    await openRoleFromList(page, 'Developer');
    const enable = page.getByLabel('启用角色', { exact: true });
    await expect(enable).toBeEnabled();
    await expect(page.getByTestId('role-enable-reason')).toHaveCount(0);
    const editable = await page.evaluate(() => {
      const input = [...document.querySelectorAll('.roles-page input[type=checkbox]')].find(el => !el.disabled);
      const cs = getComputedStyle(input);
      return { cursor: cs.cursor, opacity: Number(cs.opacity), width: input.getBoundingClientRect().width };
    });
    expect(editable.cursor).toBe('pointer');
    expect(editable.opacity).toBeGreaterThan(0.9);
    expect(editable.width).toBeGreaterThanOrEqual(16);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.getByRole('heading', { name: /Developer/ })).toBeVisible();
    await expect(enable).toBeVisible();
    const firstScreen = await page.evaluate(() => {
      const heading = [...document.querySelectorAll('h2, h3')].find(el => /Developer/.test(el.textContent));
      const input = document.querySelector('.role-form-head input[type=checkbox]') || document.querySelector('.roles-page input[type=checkbox]');
      const bar = 64;
      const hb = heading.getBoundingClientRect(), ib = input.getBoundingClientRect();
      return {
        headingIn: hb.top >= 0 && hb.bottom <= 844 - bar,
        enableIn: ib.top >= 0 && ib.bottom <= 844 - bar,
        overflow: document.documentElement.scrollWidth,
      };
    });
    expect(firstScreen.headingIn).toBe(true);
    expect(firstScreen.enableIn).toBe(true);
    expect(firstScreen.overflow).toBeLessThanOrEqual(390);

    await page.getByTestId('role-list-link').click();
    await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible();
  } finally { await h.stop(); }
});

test.describe('role-list-form', () => {
  test('角色概览是列表，点名称打开单页表单，没有两排标签，保存后仍在', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(h.admin + '/#/projects/101/roles');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await openRoleAdvanced(page);
      const table = page.getByRole('table', { name: '角色解析结果' });
      await expect(table).toBeVisible();
      await expect(table.getByRole('columnheader', { name: '角色', exact: true })).toBeVisible();
      await expect(table.getByRole('columnheader', { name: '启用', exact: true })).toBeVisible();
      await expect(table.getByRole('columnheader', { name: '职责', exact: true })).toBeVisible();
      await expect(table.getByRole('columnheader', { name: '状态', exact: true })).toBeVisible();
      await expect(table.getByRole('columnheader', { name: 'Agent 后端', exact: true })).toHaveCount(0);
      await expect(table.getByRole('columnheader', { name: '模型', exact: true })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: '角色设置分区' })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: '角色列表' }).getByRole('link', { name: 'Manager', exact: true })).toHaveCount(0);

      await openRoleFromList(page, 'Developer');
      await expect(page).toHaveURL(/\/roles\/dev$/);
      await expect(page.getByTestId('role-form')).toBeVisible();
      await expect(page.getByRole('heading', { name: '基本信息', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Agent 与模型', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '技能', exact: true })).toBeVisible();
      await expect(page.getByRole('group', { name: 'dev 技能', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '提示词', exact: true })).toBeVisible();
      await expect(page.getByLabel('dev Agent 后端', { exact: true })).toBeVisible();
      await expect(promptReading(page, '角色提示词')).toBeVisible();
      const advanced = page.getByTestId('role-form-advanced');
      await expect(advanced).toBeVisible();
      expect(await advanced.evaluate(el => el.open)).toBe(false);
      await expect(page.getByTestId('role-id')).toBeHidden();
      await expect(page.getByRole('navigation', { name: '角色设置分区' })).toHaveCount(0);
      const crumb = page.getByTestId('role-list-link');
      await expect(crumb).toHaveText('← 团队角色');
      await expect(page.getByRole('navigation', { name: '角色列表' }).getByRole('link', { name: 'Developer', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('navigation', { name: '角色列表' }).getByRole('link', { name: 'Manager', exact: true })).toHaveCount(0);
      await page.getByLabel('dev Agent 后端', { exact: true }).selectOption('codex');
      await (await promptEditor(page, '角色提示词')).fill('先读复现，再改代码。');
      const save = consoleSave(page);
      await expect(save).toBeVisible();
      await save.click();
      await expect(page.locator('.flash')).toContainText('角色配置已保存');
      const saved = (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'dev');
      expect(saved.persona_prompt).toBe('先读复现，再改代码。');

      await page.setViewportSize({ width: 390, height: 844 });
      await crumb.click();
      await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await openRoleFromList(page, 'Developer');
      await expect(page.getByTestId('role-form')).toBeVisible();
      await expect(page.getByLabel('角色提示词', { exact: true })).toHaveValue('先读复现，再改代码。');
      await openRoleFormAdvanced(page);
      await expect(page.getByRole('group', { name: 'dev 技能', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
