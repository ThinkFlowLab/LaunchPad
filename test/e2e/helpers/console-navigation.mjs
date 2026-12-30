// Exercise the visible navigation at each breakpoint, rather than clicking a hidden desktop menu.
// All roles share the same left-rail entries (Agent API 与 Skill, 系统设置, 个人设置); System Settings filters
// categories by backend capability, and Personal Settings holds pure personal items only.
// If the visible nav does not carry the destination, the helper follows the address (permissions are unchanged).
import { expect } from '@playwright/test';

const addresses = {
  '系统设置': '#/settings/access', '全局设置': '#/settings/access',
  '外部执行端': '#/settings/access?tab=external', '存储': '#/settings/storage', '存储与清理': '#/settings/storage', '监控与存储': '#/settings/storage',
  '身份与权限': '#/identity', '我的 Skill': '#/me/skills', '个人代理与授权': '#/me/delegates', '个人画像': '#/identity/profile', 'Agent API 与 Skill': '#/identity/agent-tokens', 'Agent API 与令牌': '#/identity/agent-tokens',
  '个人助手记忆': '#/identity/memory', '我的飞书': '#/identity/feishu', '飞书绑定': '#/identity/feishu',
  '个人本机执行器': '#/identity/assistant',
  '设置': '#/preferences', '个人设置': '#/identity',
  '飞书会话': '#/conversations', '用量与成本': '#/costs', '管理助手': '#/management', '助手': '#/management', '项目': '#/projects', '工作台': '#/workbench'
};
const personalAliases = { '飞书绑定': '我的飞书', 'Agent API 与 Skill': 'Agent API 与令牌' };
const personal = ['身份与权限', '我的 Skill', '个人代理与授权', '个人画像', '我的飞书', '个人助手记忆', 'Agent API 与令牌', '个人本机执行器'];
const systemSubpages = { '存储': '#/settings/storage', '存储与清理': '#/settings/storage', '监控与存储': '#/settings/storage', '外部执行端': '#/settings/access?tab=external' };
const accountMenu = page => page.locator('#console-account-menu');
const accountLinks = page => page.locator('#console-account-menu .console-link:visible');

// #1391: an asynchronous shell re-sync closes the phone's account menu after it was opened. The breakpoint change from
// setViewportSize() and the background permission refresh after the project list renders both call syncConsoleShell(),
// which hides the menu (static/shell.js). Because that can happen after the links were read, each attempt re-opens the
// menu and re-asserts its visible entries instead of waiting out the test timeout on a closed menu.
export async function openAccountMenu(page, expectedLinks, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!await accountMenu(page).isVisible()) await page.locator('#console-account').click();
    try {
      await expect(accountLinks(page).first()).toBeVisible({ timeout: 2000 });
      if (expectedLinks) await expect(accountLinks(page)).toHaveText(expectedLinks, { timeout: 2000 });
      return;
    } catch (err) {
      lastError = err;
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  throw lastError;
}

// Re-open + re-assert before every click, so an entry that disappeared between reading the menu and clicking it is
// retried rather than exhausting the whole test timeout.
export async function clickAccountMenuEntry(page, name, expectedLinks, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    await openAccountMenu(page, expectedLinks);
    try {
      await accountMenu(page).getByRole('link', { name, exact: true }).click({ timeout: 2000 });
      return;
    } catch (err) {
      lastError = err;
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  throw lastError;
}

export async function openLocaleMenu(page) {
  const menu = page.locator('#locale-menu');
  if (!await menu.isVisible()) await page.locator('#locale-trigger').click();
  await expect(menu).toBeVisible();
  return menu;
}

export async function selectLocale(page, name, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const menu = await openLocaleMenu(page);
    try {
      await menu.getByRole('button', { name, exact: true }).click({ timeout: 2000 });
      await expect(menu).toBeHidden();
      return;
    } catch (err) {
      lastError = err;
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  throw lastError;
}

export async function consoleNavigate(page, name) {
  const address = addresses[name];
  const goHash = async (target = address) => {
    if (!target) throw new Error('Unknown console navigation: ' + name);
    await page.evaluate(hash => { location.hash = hash; }, target);
  };
  const resolvedPersonal = personalAliases[name] || name;
  const isSystemRoot = name === '系统设置' || name === '全局设置';
  if (!await page.evaluate(() => matchMedia('(max-width:767px)').matches)) {
    if (name === 'Agent API 与 Skill') {
      const link = page.locator('#console-sidebar .console-settings-nav').getByRole('link', { name: 'Agent API 与 Skill', exact: true });
      if (await link.isVisible()) { await link.click(); return; }
      return goHash();
    }
    if (isSystemRoot) {
      const link = page.locator('#console-sidebar .console-settings-nav').getByRole('link', { name: '系统设置', exact: true });
      if (await link.isVisible()) { await link.click(); return; }
      return goHash();
    }
    if (systemSubpages[name]) {
      const link = page.locator('#console-sidebar .console-settings-nav').getByRole('link', { name: '系统设置', exact: true });
      if (await link.isVisible()) {
        await link.click();
        if (name === '存储' || name === '存储与清理' || name === '监控与存储') {
          await page.locator('#console-secondary-nav .project-nav').getByRole('link', { name: '监控与存储', exact: true }).click();
          return;
        }
        return goHash(systemSubpages[name]);
      }
      return goHash(systemSubpages[name]);
    }
    if (personal.includes(resolvedPersonal)) {
      const prefs = page.locator('#console-sidebar [data-console-nav=preferences]');
      if (await prefs.isVisible()) {
        await prefs.click();
        await page.locator('#console-secondary-nav .project-nav').getByRole('link', { name: resolvedPersonal, exact: true }).click();
        return;
      }
      return goHash();
    }
    if (name === '设置' || name === '个人设置') {
      const prefs = page.locator('#console-sidebar [data-console-nav=preferences]');
      if (await prefs.isVisible()) { await prefs.click(); return; }
      return goHash();
    }
    const desktop = page.locator('#tabs').getByRole('link', { name, exact: true });
    if (await desktop.isVisible()) { await desktop.click(); return; }
    return goHash();
  }
  const bar = page.locator('#console-mobile-nav').getByRole('link', { name, exact: true });
  if (['工作台', '项目', '助手'].includes(name) && await bar.isVisible()) { await bar.click(); return; }
  const settingsEntry = name === 'Agent API 与 Skill'
    ? 'Agent API 与 Skill'
    : (isSystemRoot || systemSubpages[name])
      ? '系统设置'
      : (personal.includes(resolvedPersonal) || name === '设置' || name === '个人设置')
        ? '个人设置'
        : null;
  if (!settingsEntry) return goHash();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await openAccountMenu(page);
    } catch {
      return goHash();
    }
    const entry = page.locator('#console-account-menu').getByRole('link', { name: settingsEntry, exact: true });
    if (!await entry.isVisible()) { await page.keyboard.press('Escape'); return goHash(); }
    try {
      await entry.click({ timeout: 2000 });
      break;
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
  if (settingsEntry === '个人设置' && address !== '#/identity' && address !== '#/preferences') {
    await page.getByLabel('当前页面', { exact: true }).selectOption(address);
  } else if (settingsEntry === '系统设置' && systemSubpages[name]) {
    if (name === '存储' || name === '存储与清理' || name === '监控与存储') {
      await page.getByLabel('当前页面', { exact: true }).selectOption('#/settings/storage');
    } else {
      await goHash(systemSubpages[name]);
    }
  }
}
