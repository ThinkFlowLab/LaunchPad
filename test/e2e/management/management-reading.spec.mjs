import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { seed } from '../../fixtures/store.mjs';

const chunk = (res, text) => res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] }) + '\n\n');

async function start(page, fixture) {
  await page.goto(fixture.h.admin + '/#/management');
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(fixture.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await switchConsoleProject(page, '101');
  const send = page.getByRole('button', { name: '发送', exact: true });
  await expect(send).toBeEnabled();
  const message = page.getByLabel('管理消息', { exact: true });
  await message.fill('读取项目进展');
  await send.click();
  const feed = page.getByRole('log', { name: '管理会话记录' });
  await expect(feed).toContainText('第 60 项');
  await expect.poll(() => feed.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(3);
  return { feed, message, send, latest: page.getByRole('button', { name: '↓ 回到最新消息', exact: true }) };
}

function respond(fixture, finishedOutput) {
  fixture.modelState.respond = async (_body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(res, Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 项：已读取项目事实。\n\n`).join(''));
    await finishedOutput;
    chunk(res, '\n\n' + Array.from({ length: 30 }, (_, i) => `新增记录 ${i + 1}：保持正在阅读的位置。\n\n`).join('') + '**最后一条新进展**');
    res.end('data: [DONE]\n\n');
  };
}

async function holdCompletedHistory(page, release) {
  // The stream can show the completed turn before the final history read restores the recommendation bar.
  await page.route(/\/api\/management\/conversations\/[^/]+\/events\?after=[1-9]\d*$/, async route => {
    const response = await route.fetch();
    if (response.ok()) {
      const history = await response.json();
      if (!history.has_more && !history.messages.some(message => ['pending', 'running'].includes(message.state))) await release;
    }
    await route.fulfill({ response });
  });
}

test('drafting a follow-up pauses automatic scrolling and only new output shows the latest action', async ({ page }) => {
  test.setTimeout(60000);
  const fixture = await managementFixture();
  const output = Promise.withResolvers(), history = Promise.withResolvers();
  respond(fixture, output.promise);
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const { feed, latest, message, send } = await start(page, fixture);
    const last = feed.getByText('最后一条新进展', { exact: true });
    const draft = '下一条尚未发送的草稿';
    await message.fill(draft);
    await expect(latest).toBeHidden();
    const at = await feed.evaluate(node => node.scrollTop);

    await holdCompletedHistory(page, history.promise);
    output.resolve();
    await expect(feed.locator('.management-turn-state')).toHaveText('已完成');
    await expect(feed).toContainText('最后一条新进展');
    await expect(latest).toBeVisible();
    expect(await feed.evaluate(node => node.scrollTop)).toBe(at);
    await expect(message).toHaveValue(draft);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(message).toBeInViewport();
    await expect(latest).toBeVisible();
    await latest.click();
    await expect(last).toBeInViewport();

    history.resolve();
    await expect(send).toBeEnabled();
    await expect(last).toBeInViewport();
    await expect(latest).toBeHidden();
    await expect(message).toHaveValue(draft);
    expect(copyGet(fixture.h.store, 'select count(*) n from management_messages').n).toBe(1);
  } finally {
    output.resolve();
    history.resolve();
    await fixture.close();
    rmSync(fixture.h.directory, { recursive: true, force: true });
  }
});

test('streaming keeps selected answer text intact until the reader releases it and explicitly returns to latest', async ({ page }) => {
  test.setTimeout(60000);
  const fixture = await managementFixture();
  const output = Promise.withResolvers(), history = Promise.withResolvers();
  respond(fixture, output.promise);
  try {
    const { feed, latest, send } = await start(page, fixture);
    const last = feed.getByText('最后一条新进展', { exact: true });
    const selected = await feed.evaluate(node => {
      const paragraphs = node.querySelectorAll('.management-markdown p');
      const range = document.createRange();
      range.selectNodeContents(paragraphs[paragraphs.length - 1]);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    expect(selected).toContain('第 60 项');
    const at = await feed.evaluate(node => node.scrollTop);

    await holdCompletedHistory(page, history.promise);
    output.resolve();
    await expect(feed.locator('.management-turn-state')).toHaveText('已完成');
    await expect(latest).toBeVisible();
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(selected);
    expect(await feed.evaluate(node => node.scrollTop)).toBe(at);
    await expect(feed).not.toContainText('最后一条新进展');

    await page.evaluate(() => window.getSelection().removeAllRanges());
    await expect(feed).toContainText('最后一条新进展');
    expect(await feed.evaluate(node => node.scrollTop)).toBe(at);
    await latest.focus();
    await page.keyboard.press('Enter');
    await expect(last).toBeInViewport();

    history.resolve();
    await expect(send).toBeEnabled();
    await expect(last).toBeInViewport();
    await expect(latest).toBeHidden();
    expect(copyGet(fixture.h.store, 'select count(*) n from management_messages').n).toBe(1);
  } finally {
    output.resolve();
    history.resolve();
    await fixture.close();
    rmSync(fixture.h.directory, { recursive: true, force: true });
  }
});

test('long management conversation loads latest page first, prepends older pages on upward scroll with stable anchor, supports retry/live/switching, and keeps light/dark responsive contrast', async ({ page }) => {
  test.setTimeout(90000);
  const fixture = await managementFixture();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let releaseDelayedOlder = null;
  try {
    const convA = (await fixture.admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
    const convB = (await fixture.admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
    const adminUser = copyGet(fixture.h.store, "SELECT id FROM users WHERE username='administrator'");
    const principal = copyGet(fixture.h.store, 'SELECT id,authorization_revision FROM principals WHERE user_id=?', adminUser.id);
    const baseTime = Date.parse('2026-11-22T00:00:00.000Z');
    {
      await seed(fixture.h.store, 'UPDATE management_conversations SET title=?,title_revision=? WHERE id=?', '长历史会话', principal.authorization_revision, convA);
      await seed(fixture.h.store, 'UPDATE management_conversations SET title=?,title_revision=? WHERE id=?', '对照短会话', principal.authorization_revision, convB);
      for (let i = 1; i <= 35; i++) {
        const id = `hist-${String(i).padStart(3, '0')}`;
        const at = new Date(baseTime + i * 1000).toISOString();
        await seed(fixture.h.store, 'INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
          id, convA, `src-${i}`, JSON.stringify({ content: `历史问题 #${i}` }), 'completed', principal.authorization_revision, at, at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'running', '{}', at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'model_start', JSON.stringify({ turn: 0 }), at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'text', JSON.stringify({ delta: `增量-${i}`, provisional: true }), at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'reply', JSON.stringify({ text: `**历史回答 #${i}**\n\n第 ${i} 轮详细核对记录，包含段落与要点：\n- 条目 ${i}-A\n- 条目 ${i}-B` }), at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'done', JSON.stringify({ state: 'completed' }), at);
      }
      for (let j = 1; j <= 2; j++) {
        const id = `short-${j}`;
        const at = new Date(baseTime + j * 1000).toISOString();
        await seed(fixture.h.store, 'INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
          id, convB, `short-src-${j}`, JSON.stringify({ content: `短会话问题 #${j}` }), 'completed', principal.authorization_revision, at, at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'reply', JSON.stringify({ text: `短会话回答 #${j}` }), at);
        await seed(fixture.h.store, 'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)', id, 'done', JSON.stringify({ state: 'completed' }), at);
      }
    }

    const eventRequests = [];
    page.on('request', req => {
      const u = new URL(req.url());
      if (u.pathname === `/api/management/conversations/${convA}/events`) eventRequests.push(u.search);
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(fixture.h.admin + '/#/projects/101/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(fixture.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const feed = page.getByRole('log', { name: '管理会话记录' });
    const send = page.getByRole('button', { name: '发送', exact: true });
    const latest = page.getByRole('button', { name: '↓ 回到最新消息', exact: true });
    const historyBar = feed.locator('.management-history-bar');

    await expect(send).toBeEnabled();
    await expect(feed.locator('.management-turn')).toHaveCount(15);
    await expect(feed.locator('.management-user p').first()).toHaveText('历史问题 #21');
    await expect(feed.locator('.management-user p').last()).toHaveText('历史问题 #35');
    await expect(latest).toBeHidden();
    await expect(historyBar).toHaveAttribute('data-state', 'more');
    await expect(historyBar.getByRole('button', { name: '加载更早记录', exact: true })).toBeVisible();
    // First paint requested ONLY latest page (?limit=15), never ?after=0.
    expect(eventRequests).toEqual(['?limit=15']);
    await expect.poll(() => feed.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(3);

    // Check WCAG AA contrast + layout of history bar ("more") across light & dark OS preference and 1440 / 390 viewports.
    const checkBarContrast = async () => page.evaluate(() => {
      const parseRgb = str => {
        const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(str || '');
        return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) } : null;
      };
      const lum = ({ r, g, b }) => {
        const c = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
      };
      const bgOf = el => {
        for (let cur = el; cur; cur = cur.parentElement) {
          const bg = parseRgb(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.5) return bg;
        }
        return { r: 255, g: 255, b: 255, a: 1 };
      };
      const bar = document.querySelector('.management-history-bar');
      const targets = [...bar.querySelectorAll('button, .management-history-text')];
      return targets.map(el => {
        const fg = parseRgb(getComputedStyle(el).color), bg = bgOf(el);
        const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg));
        return { text: el.textContent.trim(), ratio: Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100, height: Math.round(el.getBoundingClientRect().height) };
      });
    });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const items = await checkBarContrast();
        expect(items.length).toBeGreaterThan(0);
        for (const item of items) {
          expect(item.ratio, `${scheme} ${viewport.width} ${item.text}`).toBeGreaterThanOrEqual(4.5);
          if (viewport.width === 390) expect(item.height, `mobile touch target ${item.text}`).toBeGreaterThanOrEqual(44);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      }
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 900 });

    // Hold page 2 briefly to measure turn #21's exact visual anchor right before prepend AND verify repeated scrolling does not duplicate requests.
    const page2Gate = Promise.withResolvers();
    let page2Entered;
    const page2Arrived = new Promise(resolve => { page2Entered = resolve; });
    await page.route(`**/conversations/${convA}/events?before=*`, async route => {
      const response = await route.fetch();
      page2Entered();
      await page2Gate.promise;
      await route.fulfill({ response });
    }, { times: 1 });

    // Scroll up to near top to trigger automatic upward loading.
    await feed.evaluate(node => { node.scrollTop = 60; });
    await page2Arrived;
    await expect(historyBar).toHaveAttribute('data-state', 'loading');
    // Repeated upward scrolls while loading must NOT fire extra requests.
    await feed.evaluate(node => { node.scrollTop = 20; });
    await feed.evaluate(node => { node.scrollTop = 0; });
    const anchorBefore = await feed.locator('.management-turn').first().evaluate(el => el.getBoundingClientRect().top);
    page2Gate.resolve();

    await expect(feed.locator('.management-turn')).toHaveCount(30);
    const turn21Index = 15; // 15 older turns (#6..#20) were prepended before #21.
    await expect(feed.locator('.management-user p').nth(turn21Index)).toHaveText('历史问题 #21');
    const anchorAfter = await feed.locator('.management-turn').nth(turn21Index).evaluate(el => el.getBoundingClientRect().top);
    expect(Math.abs(anchorAfter - anchorBefore), `anchor moved from ${anchorBefore} to ${anchorAfter}`).toBeLessThanOrEqual(2);
    await expect(latest).toBeHidden();
    expect(eventRequests.filter(s => s.includes('before=')).length).toBe(1);

    // Fail the next older page once to verify localized error + retry while composer stays usable.
    await page.route(`**/conversations/${convA}/events?before=*`, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'history_backend_busy' }) }), { times: 1 });
    await feed.evaluate(node => { node.scrollTop = 30; });
    await expect(historyBar).toHaveAttribute('data-state', 'error');
    await expect(historyBar).toContainText('history_backend_busy');
    await expect(send).toBeEnabled();
    for (const item of await checkBarContrast()) expect(item.ratio).toBeGreaterThanOrEqual(4.5);

    // Retry loads the final 5 turns (#1..#5) and shows "已显示全部历史".
    await historyBar.getByRole('button', { name: '重试', exact: true }).click();
    await expect(feed.locator('.management-turn')).toHaveCount(35);
    await expect(feed.locator('.management-user p').first()).toHaveText('历史问题 #1');
    await expect(feed.locator('.management-user p').last()).toHaveText('历史问题 #35');
    await expect(historyBar).toHaveAttribute('data-state', 'end');
    await expect(historyBar).toContainText('已显示全部历史');
    await expect(latest).toBeHidden();

    // Sending a live message after loading history streams cleanly without duplicating any earlier turns.
    await page.getByLabel('管理消息', { exact: true }).fill('任务为什么没有继续？');
    await send.click();
    await expect(feed.locator('.management-turn')).toHaveCount(36);
    await expect(feed.locator('.management-turn').last()).toContainText('任务正在等待项目电脑');
    await expect(send).toBeEnabled();

    // Reload convA (back to 15 latest turns + has_older=true), send a new turn BEFORE loading older pages to prove
    // incremental ?after= sync never appends unloaded older turns, then verify switching conversations discards stale older loads.
    await page.reload();
    await expect(feed.locator('.management-turn')).toHaveCount(15);
    await expect(historyBar).toHaveAttribute('data-state', 'more');
    await page.getByLabel('管理消息', { exact: true }).fill('刷新后继续追问');
    await send.click();
    await expect(feed.locator('.management-turn')).toHaveCount(16);
    await expect(feed.locator('.management-turn').last()).toContainText('任务正在等待项目电脑');
    await expect(send).toBeEnabled();
    await expect(feed.locator('.management-user p').first()).toHaveText('历史问题 #22');
    await expect(feed.locator('.management-user p').nth(13)).toHaveText('历史问题 #35');
    await expect(feed.locator('.management-user p').nth(14)).toHaveText('任务为什么没有继续？');
    await expect(feed.locator('.management-user p').nth(15)).toHaveText('刷新后继续追问');
    await expect(historyBar).toHaveAttribute('data-state', 'more');

    const staleGate = Promise.withResolvers(), staleDone = Promise.withResolvers();
    releaseDelayedOlder = staleGate.resolve;
    let staleHit;
    const staleArrived = new Promise(resolve => { staleHit = resolve; });
    await page.route(`**/conversations/${convA}/events?before=*`, async route => {
      try {
        const response = await route.fetch();
        staleHit();
        await staleGate.promise;
        try { await route.fulfill({ response }); } catch { /* Aborted on conversation switch. */ }
      } finally { staleDone.resolve(); }
    }, { times: 1 });
    // Trigger the older-page load by scrolling to the top instead of clicking the bar button: the click's own
    // scrollIntoViewIfNeeded raced the TOP_LOAD_THRESHOLD auto-load, which replaced the button with the loading
    // text mid-click and left the click waiting for a node that no longer exists under CI load.
    await feed.evaluate(node => { node.scrollTop = 0; });
    await expect(historyBar).toHaveAttribute('data-state', 'loading');
    await staleArrived;
    await page.locator(`.management-conversation[data-conversation-id="${convB}"]`).click();
    await expect(feed.locator('.management-turn')).toHaveCount(2);
    await expect(feed.locator('.management-user p').first()).toHaveText('短会话问题 #1');
    staleGate.resolve();
    await staleDone.promise;
    await expect(feed.locator('.management-turn')).toHaveCount(2);
    await expect(feed).not.toContainText('历史问题');
    expect(errors).toEqual([]);
  } finally {
    releaseDelayedOlder?.();
    await page.unrouteAll({ behavior: 'wait' });
    await fixture.close();
    rmSync(fixture.h.directory, { recursive: true, force: true });
  }
});
