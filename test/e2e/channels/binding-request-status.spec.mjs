import { test, expect } from '@playwright/test';
import { channelFixture, connector, envelope, post, finished } from '../../fixtures/channel-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { seed } from '../../fixtures/store.mjs';
import { channelGet } from '../../../dist/channels/repo.js';

const CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;

async function login(page, f, user, hash = '#/identity/feishu') {
  await page.goto(f.h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(user.name);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
const app = (page, id) => page.locator('[data-binding-connector="' + id + '"]');
async function issue(page, id, keyboard = false) {
  const reply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
  const button = app(page, id).getByRole('button', { name: /^(生成绑定码|重新绑定)$/ });
  if (keyboard) { await button.focus(); await page.keyboard.press('Enter'); } else await button.click();
  const issued = await (await reply).json();
  expect(issued.code).toMatch(CODE_RE);
  await expect(app(page, id).locator('.channel-binding-console code')).toContainText(issued.code);
  return issued;
}
async function redeem(f, text, actor, id = f.id, appId = 'cli_fixture') {
  const sent = await post(f.h, id, envelope(text, { header: { app_id: appId, tenant_key: f.service.connector(id).installation_tenant },
    sender: { sender_id: { open_id: actor } }, message: { chat_id: 'oc_' + actor } }));
  expect(sent.status).toBe(200);
  expect((await finished(f.h, sent.value.operation_id)).state).toBe('completed');
}

for (const width of [1440, 390]) {
  test(`one bare 8-char DM binds and rebinds the same identity, with personal and group bindings unified on one page (${width}px)`, async ({ page }) => {
    test.setTimeout(60000);
    const f = await channelFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const name = 'binding-user-with-a-long-account-name-for-rebind-' + width, user = { ...await f.member(name, { repository_ids: ['101'] }), name };
      const actor = 'ou_browser_' + width, grants = copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n;
      await page.setViewportSize({ width, height: 844 }); await login(page, f, user);
      await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
      await expect(page.locator('#count')).toHaveText('');
      await expect(page.getByRole('link', { name: '管理员：连接或管理飞书应用', exact: true })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: '飞书群聊助手', exact: true })).toBeVisible();
      await expect(page.locator('#feishu-group-editor')).toBeHidden();
      await expect(page.locator('.feishu-legacy-binding')).toHaveCount(0);
      const first = await issue(page, f.id), slot = app(page, f.id).locator('.channel-binding-console');
      await expect(slot.locator('code')).toHaveText(first.code);
      await slot.getByRole('button', { name: '复制绑定码', exact: true }).click();
      await expect(page.getByLabel('我的飞书账号', { exact: true })).toHaveCount(0);
      // Unbound user sends bare 8-char code without prefix -> binds directly.
      await redeem(f, first.code.toLowerCase().replace('-', ''), actor);
      const binding = page.getByLabel('我的飞书账号', { exact: true });
      await expect(binding).toContainText('已绑定', { timeout: 15000 });
      const identity = copyGet(f.h.store, 'SELECT id FROM external_identities WHERE external_actor=?', actor);
      const count = copyGet(f.h.store, 'SELECT count(*) n FROM external_identities').n;
      // Once bound, the creator collapses so existing bindings lead; clicking 创建个人绑定 opens it with 重新绑定.
      await expect(page.locator('#feishu-personal-creator')).toBeHidden();
      await page.getByRole('button', { name: '创建个人绑定', exact: true }).click();
      await expect(page.locator('.feishu-binding-steps')).toBeHidden();
      await expect(app(page, f.id).getByRole('button', { name: '重新绑定', exact: true })).toBeVisible();
      await binding.getByRole('button', { name: '解除飞书绑定', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '确认解除', exact: true }).click();
      await expect(binding).toContainText('已解绑');
      const next = await issue(page, f.id, width === 390); await redeem(f, next.code, actor);
      const activeBinding = page.getByLabel('个人飞书绑定列表').getByRole('article', { name: '我的飞书账号' });
      await expect(activeBinding).toContainText('已绑定', { timeout: 15000 });
      await expect(page.locator('#feishu-identity .feishu-history-fold > summary')).toHaveText('历史绑定记录（1）');
      const rebound = copyGet(f.h.store, "SELECT id FROM external_identities WHERE external_actor=? AND status='active'", actor);
      expect(rebound.id).not.toBe(identity.id);
      expect(copyGet(f.h.store, 'SELECT status FROM external_identities WHERE id=?', identity.id).status).toBe('revoked');
      expect(copyGet(f.h.store, 'SELECT count(*) n FROM external_identities').n).toBe(count + 1);
      expect(copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n).toBe(grants);
      await expect(app(page, f.id).locator('.channel-binding-console code')).toHaveCount(0);
      await page.goto(f.h.admin + '/#/projects'); await page.goto(f.h.admin + '/#/identity/feishu');
      await expect(activeBinding).toContainText('已绑定');
      await expect(page.locator('#console-secondary-nav .project-nav [aria-current=page]')).toHaveText('我的飞书');
      await page.getByRole('link', { name: '创建群绑定', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity\/feishu\/groups\/new$/);
      await expect(page.getByRole('heading', { name: '尚无可绑定的群', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
}

test('another bot completing a binding cannot complete the request this page is waiting for', async ({ page }) => {
  const f = await channelFixture();
  try {
    const other = await connector(f.admin, { app_id: 'cli_other', installation_tenant: 'install-other', bot_open_id: 'ou_bot_other' });
    const name = 'two-bots-user', user = { ...await f.member(name, { repository_ids: ['101'] }), name };
    await login(page, f, user);
    await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
    const waiting = await issue(page, f.id);
    const separate = (await user.client('/api/channels/bindings/issue', 'POST', { connector_id: other })).value;
    await redeem(f, separate.code, 'ou_other_bot', other, 'cli_other');
    const read = await page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/requests/' + waiting.request_id));
    expect((await read.json()).state).toBe('pending'); await read.finished();
    await expect(app(page, f.id).locator('.channel-binding-console code')).toHaveText(waiting.code);
    await expect(app(page, f.id).locator('.channel-binding-console')).toContainText('等待飞书中直接发送');
    expect((await user.client('/api/channels/bindings/requests/' + separate.request_id)).value.state).toBe('completed');
  } finally { await f.close(); }
});

test('all visible bots render as cards directly without a dropdown, ?bind= auto-locks and issues, and group read failure stays isolated', async ({ page }) => {
  const f = await channelFixture();
  try {
    const other = await connector(f.admin, { app_id: 'cli_other', installation_tenant: 'install-other', bot_open_id: 'ou_bot_other' });
    await seed(f.h.store, "UPDATE channel_connectors SET app_name='第二个协作机器人',tenant_name='第二企业' WHERE id=?", other);
    const name = 'separate-entry-user', user = { ...await f.member(name, {}), name };
    await page.route('**/api/channels/service-bindings', route => route.fulfill({ status: 503, json: { error: 'fixture_groups_unavailable' } }));
    await page.setViewportSize({ width: 390, height: 844 });
    // Deep link ?bind=<other> survives local login, locks that robot card and auto-issues an 8-char code.
    const issueReply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
    await login(page, f, user, '#/identity/feishu?bind=' + other);
    await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
    const issued = await (await issueReply).json();
    expect(issued.code).toMatch(CODE_RE);
    // Both bot cards are directly visible without a dropdown.
    await expect(app(page, f.id)).toBeVisible();
    await expect(app(page, other)).toBeVisible();
    await expect(app(page, other)).toContainText('当前锁定');
    await expect(app(page, other).locator('.channel-binding-console code')).toHaveText(issued.code);
    await expect(page.locator('#feishu-group-bindings').getByRole('heading', { name: '飞书群绑定读取失败', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await f.close(); }
});

test('group join-card deep link completes missing personal binding in place and automatically opens the group editor', async ({ page }) => {
  test.setTimeout(60000);
  const f = await channelFixture(), errors = [];
  page.on('pageerror', err => errors.push(err.message));
  try {
    const name = 'inline-group-maintainer', user = { ...await f.member(name, { repository_ids: ['101'] }), name };
    const joined = envelope(); joined.header.event_type = 'im.chat.member.bot.added_v1'; joined.event = { chat_id: 'oc_inline_group' };
    await finished(f.h, (await post(f.h, f.id, joined)).value.operation_id);
    const chat = await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_inline_group'");
    f.wire.state.audience = url => url.pathname.endsWith('/is_in_chat')
      ? Response.json({ code: 0, data: { is_in_chat: true } })
      : Response.json({ code: 0, data: { items: [{ member_id_type: 'open_id', member_id: 'ou_inline_maintainer', tenant_key: 'actor-tenant' }], has_more: false } });
    const issueReply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
    await login(page, f, user, '#/identity/feishu/groups/' + chat.id);
    await expect(page.getByRole('heading', { name: '先完成个人飞书绑定，再继续配置此群', exact: true })).toBeVisible();
    const issued = await (await issueReply).json();
    await expect(page.locator('#feishu-group-inline-bind code')).toHaveText(issued.code);
    await expect(page.locator('#feishu-group-inline-bind').getByRole('link', { name: '打开机器人私聊', exact: true })).toHaveAttribute('href', 'https://applink.feishu.cn/client/bot/open?appId=cli_fixture');
    // User sends bare 8-char code in DM -> group page automatically re-verifies and opens the group binding editor.
    await redeem(f, issued.code, 'ou_inline_maintainer');
    await expect(page.getByRole('heading', { name: /创建群绑定/ })).toBeVisible({ timeout: 15000 });
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('expired and inaccessible requests clear the code; weak reads and late results never claim success', async ({ page }) => {
  test.setTimeout(60000);
  const f = await channelFixture(), urls = []; let release;
  page.on('request', request => urls.push(request.url()));
  try {
    const name = 'binding-recovery-user', user = { ...await f.member(name, { repository_ids: ['101'] }), name };
    await page.setViewportSize({ width: 390, height: 844 }); await login(page, f, user);
    await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
    const first = await issue(page, f.id);
    await seed(f.h.store, 'UPDATE channel_bind_requests SET expires_at=0 WHERE challenge_hash=?', first.request_id);
    const slot = () => app(page, f.id).locator('.channel-binding-console');
    await expect(slot()).toContainText('绑定码已过期', { timeout: 10000 }); await expect(slot().locator('code')).toHaveCount(0);
    const second = await issue(page, f.id, true); let mode = 'down', entered;
    const seen = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/channels/bindings/requests/' + second.request_id, async route => {
      if (mode === 'down') { await route.fulfill({ status: 503, json: { error: 'fixture_read_unavailable' } }); return; }
      entered(); await gate; await route.fulfill({ json: { request_id: second.request_id, state: 'completed', identity_id: 'stale-result' } });
    });
    await expect(slot()).toContainText('暂时无法读取服务端绑定状态', { timeout: 10000 });
    await expect(page.getByLabel('我的飞书账号', { exact: true })).toHaveCount(0);
    mode = 'hold'; await seen;
    const latest = await issue(page, f.id), returned = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/requests/' + second.request_id));
    release(); await (await returned).finished();
    await expect(slot().locator('code')).toHaveText(latest.code);
    await page.route('**/api/channels/bindings/requests/' + latest.request_id, route => route.fulfill({ status: 403, json: { error: 'authorization_changed' } }));
    await expect(slot()).toContainText('无法继续读取这次绑定', { timeout: 10000 }); await expect(slot().locator('code')).toHaveCount(0);
    await expect(slot().getByRole('button', { name: '复制绑定码', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('我的飞书账号', { exact: true })).toHaveCount(0);
    expect(urls.some(url => url.includes(first.code) || url.includes(latest.code))).toBe(false);
  } finally { release?.(); await f.close(); }
});
