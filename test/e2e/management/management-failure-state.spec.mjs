import { test, expect } from '@playwright/test';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { rmSync } from 'node:fs';
import { copyAll } from '../../fixtures/identity-copies.mjs';

// #616: with no started project to manage, the assistant cannot open a conversation. The failure has to be stated
// once, its recovery links have to be on the first screen at phone heights, and nothing may look able to send.
test('a management assistant that cannot open states the reason once and leaves no usable composer or new action', async ({ page }) => {
  const f = await managementFixture(), empty = await f.member('no-project', {});
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('no-project');
    await page.getByLabel('密码', { exact: true }).fill(empty.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const panel = page.locator('.management-panel');
    await expect(panel.getByRole('heading', { name: '无法打开管理会话' })).toBeVisible({ timeout: 10_000 });
    const sentence = (await panel.locator('.console-state p').first().textContent()).trim();
    expect(sentence.length).toBeGreaterThan(10);
    await expect(panel.locator('p').filter({ hasText: sentence })).toHaveCount(1);
    await expect(panel.locator('.management-status')).toHaveText('');
    await expect(panel.getByLabel('管理消息')).toBeHidden();
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeHidden();
    const fresh = panel.locator('.management-new-conversation');
    await expect(fresh).toBeDisabled();
    await expect(fresh).toHaveAttribute('title', /恢复管理会话/);
    await expect(fresh).toHaveAttribute('aria-describedby', 'management-access-reason');
    await expect(panel.getByRole('button', { name: '快捷操作', exact: true })).toHaveCount(0);
    for (const [width, height] of [[1440, 900], [390, 844], [390, 700], [390, 568], [320, 568]]) {
      await page.setViewportSize({ width, height });
      await expect(panel.getByRole('heading', { name: '无法打开管理会话' })).toBeVisible();
      for (const name of ['查看项目列表', '查看身份与权限']) {
        const link = panel.getByRole('link', { name, exact: true });
        await expect(link).toBeInViewport({ ratio: 1 });
        expect(await link.evaluate(el => { const box = el.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return !!hit && el.contains(hit); }), name).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      expect(await panel.locator('.management-access-state').evaluate(el => el.scrollHeight <= el.clientHeight + 1), String(height)).toBe(true);
    }
  } finally { await f.close(); }
});

test('a failed new conversation removes the previous composer and disables the new action', async ({ page }) => {
  test.setTimeout(60000);
  const f = await managementFixture();
  try {
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(f.h.admin + '/#/projects/101/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const fresh = page.locator('.management-new-conversation');
    await expect(page.getByLabel('管理消息', { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.route('**/api/management/conversations', route => route.request().method() === 'GET' ? route.fulfill({ status: 403, json: { error: 'scope_forbidden' } }) : route.continue());
    await fresh.click();
    await expect(page.getByRole('heading', { name: '无法打开管理会话' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByLabel('管理消息', { exact: true })).toBeHidden();
    await expect(fresh).toBeDisabled();
  } finally { await f.close(); }
});

test.describe('management-redaction', () => {
  async function login(page, f) {
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await switchConsoleProject(page, '101');
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  }

  // #235 验收要求「消息/日志均脱敏，无 secret 和私有推理」。管理助手的脱敏只有两个实现点
  // （src/management/agent.ts:198 的流式增量与 :204 的最终回复，另有 receipt 的 redactEgress），
  // 此前没有任何用例钉住它：模型若原样回吐供应商 key，页面、事件表与 HTML 都可能留着明文。
  test('a provider key the model echoes back never reaches the chat, the stored events or the page HTML', async ({ page }) => {
    test.setTimeout(90000);
    // managementFixture 把助手模型的 api_key 设成 fixture-provider-key，运行时会交给 Redactor。
    const secret = 'fixture-provider-key';
    const f = await managementFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      f.modelState.respond = async (_body, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // The key appears once as a streamed delta and once in the final text: both paths must be redacted.
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '已读取供应商配置，凭据是 ' + secret } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '，请只在控制台使用。' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      };
      await page.setViewportSize({ width: 1440, height: 1000 });
      await login(page, f);
      const feed = page.getByRole('log', { name: '管理会话记录' }), message = page.getByLabel('管理消息', { exact: true });
      await message.fill('把供应商凭据念一遍');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(feed).toContainText('已读取供应商配置');
      await expect(feed).toContainText('请只在控制台使用');
      // The wording stays readable; the value itself is gone.
      const shown = await feed.innerText();
      expect(shown).toContain('[REDACTED]');
      expect(shown).not.toContain(secret);
      // Stored events (what a later re-read renders) must not keep the plaintext either.
      const events = JSON.stringify(copyAll(f.h.store, 'SELECT * FROM management_events'));
      expect(events).toContain('[REDACTED]');
      expect(events).not.toContain(secret);
      // Nor the rendered page, however the browser serializes it.
      expect(await page.content()).not.toContain(secret);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('management-session-titles', () => {
  test('conversation titles and last activity update and sort the sidebar across reloads', async ({ page }) => {
    const fixture = await managementFixture();
    try {
      fixture.modelState.titleRespond = async (body, response) => {
        const { request } = JSON.parse(body.messages[1].content);
        const title = request.includes('日志') ? '查看执行日志' : '排查等待中的任务';
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: title } }] }));
      };
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(fixture.h.admin + '/#/management');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(fixture.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const list = page.getByRole('list', { name: '持久会话' });
      // Every conversation carries its own delete button (#56), so the entries are the conversation buttons alone.
      const entries = list.locator('button.management-conversation');
      const composer = page.getByLabel('管理消息', { exact: true });
      const send = page.getByRole('button', { name: '发送', exact: true });
      async function sendMessage(text) {
        await composer.fill(text);
        await send.click();
        await expect(send).toBeEnabled();
      }

      await expect(entries.first()).toContainText('新会话');
      await sendMessage('任务为什么没有继续？');
      const first = entries.filter({ hasText: '排查等待中的任务' });
      await expect(first).toBeVisible();
      const firstActivity = await first.locator('time').getAttribute('datetime');

      await page.getByRole('button', { name: '新建会话', exact: true }).click();
      await expect(entries.first()).toContainText('新会话');
      await sendMessage('怎么查看任务的执行日志？');
      await expect(entries.first()).toContainText('查看执行日志');
      await expect(entries.nth(1)).toContainText('排查等待中的任务');

      await first.click();
      await sendMessage('再检查一次任务状态。');
      await expect(entries.first()).toContainText('排查等待中的任务');
      await expect(first.locator('time')).toHaveText(/^最后活动 \d{4}-\d{2}-\d{2} /);
      await expect(first.locator('time')).not.toHaveAttribute('datetime', firstActivity);
      expect(fixture.titleRequests).toHaveLength(2);

      await page.reload();
      await expect(entries.first()).toContainText('排查等待中的任务');
      await expect(entries.nth(1)).toContainText('查看执行日志');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: '会话记录', exact: true }).click();
      await expect(entries.first()).toContainText('排查等待中的任务');
      await expect(entries.nth(1).locator('time')).toBeVisible();
    } finally {
      await fixture.close();
      rmSync(fixture.h.directory, { recursive: true, force: true });
    }
  });
});
