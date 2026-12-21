import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';

// #56: console image attachments. What the server accepts, who may read a picture, what a message binds and what a
// deletion or the sweep removes are covered by test/st/src/management/resources.test.mjs; this spec covers what a person
// sees and can do in the console.
const pngChunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
/** A picture a browser really decodes: `size` × `size` opaque pixels, so a thumbnail has a width to show. */
const picture = (size, red) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const pixel = Buffer.from([red, 0x60, 0x90, 255]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => pixel))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), pngChunk('IEND', Buffer.alloc(0))]);
};
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>', 'utf8');

test('a picture is attached, previewed, removed before sending, and shown with its message after a reload', async ({ page }) => {
  test.setTimeout(90000);
  const f = await managementFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  f.modelState.respond = (body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '图片已收到。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const rows = async () => Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM management_resources`)[0].n);
  const file = (name, mimeType, buffer) => ({ name, mimeType, buffer });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await switchConsoleProject(page, '101');
    const feed = page.getByRole('log', { name: '管理会话记录' });
    const message = page.getByLabel('管理消息', { exact: true }), send = page.getByRole('button', { name: '发送', exact: true });
    const attach = page.getByRole('button', { name: '添加图片', exact: true }), list = page.locator('.management-attachments');
    const choose = async files => {
      const chooser = page.waitForEvent('filechooser');
      await attach.click();
      await (await chooser).setFiles(files);
    };
    await expect(attach).toBeEnabled();

    // A file that is not one of the three image formats is refused beside itself; nothing is kept for it, and it does not
    // stand in the way of the message box.
    await choose([file('diagram.svg', 'image/svg+xml', svg)]);
    await expect(list.locator('.management-attachment')).toHaveAttribute('data-state', 'failed');
    await expect(list.getByRole('alert')).toHaveText('只支持 PNG、JPEG、WebP 图片，未添加。');
    await expect(page.getByRole('button', { name: '重试上传 diagram.svg', exact: true })).toBeVisible();
    await expect(send).toBeEnabled();
    expect(await rows()).toBe(0);
    await page.getByRole('button', { name: '移除图片 diagram.svg', exact: true }).click();
    await expect(list).toBeHidden();

    // Two pictures are uploaded as they are chosen and shown as thumbnails the browser really decodes.
    await choose([file('截图.png', 'image/png', picture(2, 0x20)), file('示意图.png', 'image/png', picture(3, 0x60))]);
    await expect(list.locator('.management-attachment[data-state=ready]')).toHaveCount(2);
    const thumbs = list.locator('.management-attachment-thumb');
    await expect(list.locator('.management-attachment-name').first()).toContainText('截图.png');
    await expect.poll(() => thumbs.first().evaluate(image => image.naturalWidth)).toBe(2);
    await expect.poll(() => thumbs.nth(1).evaluate(image => image.naturalWidth)).toBe(3);
    expect(await rows()).toBe(2);

    // One of them is removed before sending: it leaves the composer and the server.
    const removed = await thumbs.nth(1).getAttribute('src');
    expect(removed).toMatch(/^\/api\/management\/resources\/[a-f0-9]{48}$/);
    await page.getByRole('button', { name: '移除图片 示意图.png', exact: true }).click();
    await expect(list.locator('.management-attachment')).toHaveCount(1);
    // The browser's own session reads it back: until the removal has landed the answer is the picture itself, after it
    // a 404, so only the status is read.
    await expect.poll(async () => (await page.request.get(f.h.admin + removed)).status()).toBe(404);
    expect(await rows()).toBe(1);

    // The controls are reachable from the keyboard: the picture's own controls come before the message box, the button
    // that adds a picture after it.
    const remove = page.getByRole('button', { name: '移除图片 截图.png', exact: true });
    await message.focus(); await page.keyboard.press('Shift+Tab');
    await expect(remove).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(message).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(attach).toBeFocused();

    // On a phone the composer still fits: the picture and its controls are on screen and nothing overflows.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(message).toBeInViewport(); await expect(attach).toBeInViewport();
    await expect(remove).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Sending takes the picture with the message: it is shown with it, and the composer is empty again.
    await message.fill('这张图里有什么？'); await send.click();
    const sent = feed.locator('.management-turn-attachments');
    await expect(sent.getByRole('link', { name: '查看原图 截图.png', exact: true })).toBeVisible();
    await expect.poll(() => sent.locator('img').first().evaluate(image => image.naturalWidth)).toBe(2);
    await expect(list).toBeHidden();
    await expect(feed.locator('.management-turn-state')).toHaveText('已完成');
    await expect(feed).toContainText('图片已收到。');

    // After a reload the same message still shows its picture.
    await page.reload();
    await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope', 'project:101');
    await switchConsoleProject(page, '101');
    await expect(feed.locator('.management-turn-attachments img')).toHaveCount(1);
    await expect.poll(() => feed.locator('.management-turn-attachments img').first().evaluate(image => image.naturalWidth)).toBe(2);
    await expect(feed).toContainText('图片已收到。');
    expect(await rows()).toBe(1);
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
