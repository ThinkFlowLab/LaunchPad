import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { clickAccountMenuEntry, openAccountMenu } from '../helpers/console-navigation.mjs';

// #56: a conversation is deleted from the console itself, after a second confirmation that says what the deletion
// removes and what it keeps. The server side of the same deletion (rows, files, channel rows) is covered by
// test/st/src/management/conversation-delete.test.mjs; this spec covers what a person sees and can do.
test('a conversation is deleted after a second confirmation, an emptied scope stays empty, and Feishu conversations have their own entry', async ({ page }) => {
  test.setTimeout(90000);
  const f = await managementFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const scoped = async () => (await f.admin('/api/management/conversations')).value.conversations.filter(item => item.scope === 'project:101').map(item => item.id);
  const messages = id => copyGet(f.h.store, 'SELECT count(*) n FROM management_messages WHERE conversation_id=?', id).n;
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await switchConsoleProject(page, '101');
    const feed = page.getByRole('log', { name: '管理会话记录' });
    const message = page.getByLabel('管理消息', { exact: true }), send = page.getByRole('button', { name: '发送', exact: true });
    const current = page.locator('.management-conversation[aria-current=true]');
    const removeFor = id => page.locator(`.management-conversation-delete[data-delete-conversation-id="${id}"]`);
    const dialog = page.locator('dialog.confirm-dialog');

    await message.fill('任务为什么没有继续？'); await send.click();
    await expect(feed).toContainText('任务正在等待项目电脑');
    const first = await current.getAttribute('data-conversation-id');
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(page.locator('.management-conversation')).toHaveCount(2);
    const second = await current.getAttribute('data-conversation-id');
    expect(second).not.toBe(first);
    // The assistant panel no longer carries a second way to the Feishu conversations page.
    await expect(page.locator('#management-chat a[href="#/conversations"]')).toHaveCount(0);

    // Cancelling the second confirmation changes nothing, on screen or on the server.
    await expect(removeFor(first)).toHaveAccessibleName(/^删除会话「/);
    await removeFor(first).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('删除后无法恢复');
    await expect(dialog).toContainText('保留：用量与成本统计');
    await expect(dialog).toContainText('不受影响：飞书聊天记录');
    await expect(dialog).toContainText('正在执行的回合会立即中止');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.management-conversation')).toHaveCount(2);
    expect(await scoped()).toEqual(expect.arrayContaining([first, second]));
    expect(messages(first)).toBe(1);

    // Confirming removes a conversation that is not open: it leaves the list and the server keeps no message of it.
    await removeFor(first).click();
    await dialog.getByRole('button', { name: '删除会话', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(removeFor(first)).toHaveCount(0);
    await expect(current).toHaveAttribute('data-conversation-id', second);
    expect(await scoped()).toEqual([second]);
    expect((await f.admin('/api/management/conversations/' + first + '/events')).status).toBe(404);
    expect(messages(first)).toBe(0);
    expect(messages(second)).toBe(0);
    // A tombstone stays, without the title the conversation had.
    expect(copyGet(f.h.store, 'SELECT title FROM management_conversations WHERE id=?', first)).toEqual({ title: null });

    // Deleting the open conversation while another one remains opens that one.
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(page.locator('.management-conversation')).toHaveCount(2);
    const third = await current.getAttribute('data-conversation-id');
    expect(third).not.toBe(second);
    await removeFor(third).click();
    await dialog.getByRole('button', { name: '删除会话', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(current).toHaveAttribute('data-conversation-id', second);
    await expect(send).toBeEnabled();
    expect(await scoped()).toEqual([second]);

    // Deleting the last conversation leaves an empty scope: nothing is created on the reader's behalf.
    await removeFor(second).click();
    await dialog.getByRole('button', { name: '删除会话', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.management-conversation')).toHaveCount(0);
    await expect(message).toBeDisabled(); await expect(send).toBeDisabled();
    await expect(page.locator('.management-status')).toContainText('这个范围已没有会话');
    await expect(page.getByRole('button', { name: '新建会话', exact: true })).toBeEnabled();
    expect(await scoped()).toEqual([]);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM management_messages').n).toBe(0);
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(send).toBeEnabled();
    await expect(page.locator('.management-conversation')).toHaveCount(1);

    // Feishu conversations are an entry of their own: the desktop rail and the phone account menu, never the bottom bar.
    const rail = page.locator('#console-sidebar .console-primary-nav').getByRole('link', { name: '飞书会话', exact: true });
    await expect(rail).toHaveAttribute('href', '#/conversations');
    await rail.click();
    await expect(page).toHaveURL(/#\/conversations$/);
    await expect(page.getByRole('heading', { name: '飞书会话', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#console-mobile-nav a')).toHaveText(['待处理', '项目', '任务', '助手']);
    const menuLinks = ['个人画像', 'Agent API 与 Skill', '个人设置', '系统设置', '用量', '飞书会话'];
    await openAccountMenu(page, menuLinks);
    await expect(page.locator('#console-account-menu').getByRole('link', { name: '飞书会话', exact: true })).toHaveAttribute('href', '#/conversations');
    await clickAccountMenuEntry(page, '飞书会话', menuLinks);
    await expect(page).toHaveURL(/#\/conversations$/);
    await expect(page.getByRole('heading', { name: '飞书会话', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
