import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { transport, connector, envelope, inGroup, post, finished, credentials, bindFixture, until, channelFixture, privateChat } from '../../fixtures/channel-fixture.mjs';
import { harness, setup } from '../../fixtures/helpers.mjs';
import { FEISHU_SCOPES } from '../../../dist/channels/feishu.js';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
async function login(page, h, password, username = 'administrator') {
  await page.getByLabel('用户名', { exact: true }).fill(username); await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
for (const width of [1440, 390]) test(`name lookup reports the missing directory endpoint grant and recovers after publication at ${width}px`, async ({ page }) => {
  const f = await channelFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const chat = await privateChat(f);
    await seed(f.h.store, "UPDATE external_identities SET external_tenant='install-tenant',display_name='' WHERE principal_id=?", f.principal);
    await seed(f.h.store, "UPDATE channel_personal_owners SET actor_tenant='install-tenant' WHERE chat_id=?", chat.id);
    f.wire.state.profileCode = 99991672; f.wire.state.profileStatus = 400;
    f.wire.state.scopes = FEISHU_SCOPES.filter(s => s.scope !== 'contact:contact.base:readonly').map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(f.h.admin + '/#/settings/feishu'); await login(page, f.h, f.password);
    // List page stays clean without auto-probing; opening the app's detail page checks its scopes.
    const row = page.getByRole('group', { name: 'cli_fixture', exact: true });
    await expect(row).toContainText('已启用');
    await row.getByRole('link', { name: '管理', exact: true }).click();
    const grants = page.getByLabel('飞书权限检查');
    await expect(grants).toContainText('contact:contact.base:readonly');
    await expect(grants).toContainText('缺少 1 项');
    const scopes = JSON.parse(await grants.getByLabel('完整权限 JSON', { exact: true }).inputValue());
    expect(scopes.scopes.tenant).toEqual(expect.arrayContaining(['contact:contact.base:readonly', 'contact:user.base:readonly']));
    await page.goto(f.h.admin + '/#/identity/feishu');
    const binding = page.getByLabel('我的飞书账号', { exact: true });
    await expect(binding).toContainText('导入完整权限 JSON');
    await expect(binding).toContainText('系统设置 → 飞书接入');
    await expect(binding).not.toContainText('fixture-only');
    await page.goto(f.h.admin + '/#/identity/feishu/conversations');
    const conversation = page.getByLabel('可查看的飞书会话').locator('article').first();
    await conversation.getByText('会话信息', { exact: true }).click();
    await conversation.getByRole('button', { name: '刷新飞书姓名', exact: true }).click();
    await expect(conversation).toContainText('读取飞书姓名所需的权限尚未生效');
    await expect(conversation).toContainText('系统设置 → 飞书接入');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    f.wire.state.profileCode = 0; f.wire.state.profileStatus = 200;
    await conversation.getByRole('button', { name: '刷新飞书姓名', exact: true }).click();
    await expect(conversation).toContainText('张小明'); await expect(conversation).toContainText('名称已更新');
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
test('missing reaction permission gives an administrator an actionable hint on desktop and mobile', async ({ page }) => {
  const wire = transport(), h = await harness(null, undefined, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false } });
  try {
    const { admin, password } = await setup(h), id = await connector(admin);
    wire.state.scopes = FEISHU_SCOPES.filter(s => s.scope !== 'im:message.reactions:write_only').map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
    // The reply waits for the processing indicator's attempt: a reply sent first ends the message's need for one, and the
    // indicator is then never tried.
    let tried; const reacted = new Promise(resolve => { tried = resolve; });
    wire.state.reactionHandler = request => { if (request.method !== 'POST') return undefined; tried(); return Response.json({ code: 99991672 }, { status: 403 }); };
    wire.state.sendHandler = async () => { await reacted; };
    const receipt = await post(h, id, envelope('/identity'));
    await finished(h, receipt.value.operation_id);
    await until(async () => (await channelGet(h.store, 'SELECT state FROM channel_reactions WHERE source_event=?', receipt.value.operation_id))?.state === 'failed');
    await page.goto(h.admin + '/#/settings/feishu'); await login(page, h, password);
    await page.getByRole('group', { name: 'cli_fixture', exact: true }).getByRole('link', { name: '管理', exact: true }).click();
    await expect(page.getByLabel('飞书权限检查')).toContainText('im:message.reactions:write_only');
    await expect(page.getByText('处理中表情暂不可用：', { exact: false })).toContainText('im:message.reactions:write_only');
    await expect(page.getByText('处理中表情暂不可用：', { exact: false })).toContainText('普通消息回复不受影响');
    for (const [name, width, height] of [['desktop', 1440, 1100], ['mobile', 390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});
test('global administrator connects an app through the 3-step wizard, manages it in-place, toggles and deletes it (#1220)', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), h = await harness(null, undefined, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false } });
  const f = { h, ...await setup(h), close: () => h.stop() };
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(f.h.admin + '/#/settings/feishu'); await login(page, f.h, f.password);
    await expect(page.getByRole('heading', { name: '飞书应用连接', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '配置管理助手', exact: true })).toBeVisible();
    await page.getByRole('link', { name: '新增飞书应用连接' }).click();
    await expect(page.getByRole('navigation', { name: '飞书连接步骤' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '飞书连接步骤' }).getByRole('button')).toHaveCount(3);
    // Step 1 combines owner, type, transport, full scope JSON and credentials.
    await expect(page.getByLabel('应用所属', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('应用所属', { exact: true }).locator('option')).toHaveText(['全平台共用（所有用户可见）']);
    await page.getByRole('combobox', { name: '应用类型', exact: true }).selectOption('saas');
    await expect(page.getByLabel('事件接收方式')).toHaveValue('http');
    const scopes = JSON.parse(await page.getByLabel('完整权限 JSON').inputValue());
    expect(scopes.scopes.tenant).toEqual(['im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly', 'im:message:send_as_bot', 'im:resource', 'im:message.reactions:write_only', 'cardkit:card:write',
      'im:message.group_msg', 'im:message:readonly', 'im:chat:read', 'im:chat.members:bot_access', 'im:chat.members:read', 'contact:contact.base:readonly', 'contact:user.base:readonly']);
    expect(scopes.scopes.tenant).not.toContain('admin:app.info:readonly');
    expect(scopes.scopes.user).toEqual([]);
    await page.getByRole('combobox', { name: '应用类型', exact: true }).selectOption('enterprise');
    await page.getByLabel('事件接收方式', { exact: true }).selectOption('http');
    // Non-secret wizard choices survive a browser reload.
    await page.reload();
    await expect(page.getByRole('combobox', { name: '应用类型', exact: true })).toHaveValue('enterprise');
    await expect(page.getByLabel('事件接收方式', { exact: true })).toHaveValue('http');
    const enterpriseScopes = JSON.parse(await page.getByLabel('完整权限 JSON').inputValue());
    expect(enterpriseScopes.scopes.tenant).toEqual(FEISHU_SCOPES.map(s => s.scope));
    expect(enterpriseScopes.scopes.tenant).toContain('im:message.group_msg.include_bot:read');
    expect(enterpriseScopes.scopes.tenant).toContain('admin:app.info:readonly');
    expect(enterpriseScopes.scopes.tenant).not.toContain('application:application:self_manage');
    expect(enterpriseScopes.scopes.user).toEqual([]);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { window.copiedFeishuScopes = value; } } }));
    await page.getByRole('button', { name: '复制完整权限 JSON', exact: true }).click();
    expect(JSON.parse(await page.evaluate(() => window.copiedFeishuScopes))).toEqual(enterpriseScopes);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM tenants').n).toBe(0);
    await expect(page.getByLabel('项目所属组织')).toHaveCount(0);
    await page.getByLabel('App ID', { exact: true }).fill('cli_wizard'); await page.getByLabel('App Secret', { exact: true }).fill(credentials.app_secret);
    wire.state.authCode = 10003; await page.getByRole('button', { name: '检查凭据并读取机器人' }).click();
    await expect(page.getByRole('alert')).toContainText('无法通过鉴权');
    wire.state.authCode = 0; await page.getByRole('button', { name: '检查凭据并读取机器人' }).click();
    await expect(page.getByLabel('机器人 open_id', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('凭据已验证');
    await expect(page.getByLabel('应用安装租户 tenant_key')).toBeHidden();
    await page.getByLabel('Verification Token', { exact: true }).fill(credentials.verification_token);
    await page.getByLabel('Encrypt Key', { exact: true }).fill(credentials.encrypt_key);
    wire.state.authCode = 10003;
    await page.getByRole('button', { name: '保存连接并继续' }).click();
    await expect(page.getByRole('alert')).toContainText('无法通过鉴权');
    expect((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_connectors')).n).toBe(0);
    wire.state.authCode = 0; wire.state.botOpenId = 'ou_automatic_save';
    wire.state.tenantCode = 1184001;
    await page.getByRole('button', { name: '保存连接并继续' }).click();
    await expect(page.getByRole('alert')).toContainText('tenant:tenant:readonly');
    expect((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_connectors')).n).toBe(0);
    expect((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_credentials')).n).toBe(0);
    wire.state.tenantCode = 0;
    await page.getByRole('button', { name: '保存连接并继续' }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu\/[a-f0-9]{48}\/setup\/1$/);
    await expect(page.getByLabel('HTTP 回调地址')).toHaveValue(/https:\/\/console.example.test\/hooks\/feishu\/[a-f0-9]{48}/);
    const steps = page.getByRole('list', { name: '事件与回调配置步骤' }).getByRole('listitem');
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(0).getByLabel('HTTP 回调地址')).toBeVisible();
    await expect(steps.nth(0)).toContainText('将事件发送至开发者服务器');
    await expect(steps.nth(1)).toContainText('card.action.trigger，推荐');
    const c = (await channelGet(f.h.store, "SELECT * FROM channel_connectors WHERE app_id='cli_wizard'")); expect(c.enabled).toBe(1); expect(c.transport).toBe('http'); expect(c.bot_open_id).toBe('ou_automatic_save'); expect(c.installation_tenant).toBe('install-tenant');
    await page.getByRole('button', { name: '检查已发布的机器人与权限', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '凭据已验证' })).toContainText('尚未验证事件投递');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: '完成配置，进入绑定与试用' }).click();
    await expect(page).toHaveURL(new RegExp(c.id + '/setup/2$'));
    await expect(page.getByText('绑定后直接在私聊发送', { exact: false })).toContainText('确认收到助手回复后即完成接入');
    await expect(page.getByText('/project', { exact: false })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('link', { name: '进入应用管理页', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/#/settings/feishu/' + c.id + '$'));
    // Management detail page edits credentials in-place without forcing a step jump.
    await expect(page.getByRole('heading', { name: '连接配置与凭据', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '连接健康与收发记录', exact: true })).toBeVisible();
    await expect(page.getByLabel('App Secret（留空保留）')).toHaveValue('');
    await expect(page.getByLabel('Verification Token（留空保留）')).toHaveValue('');
    await page.getByLabel('App Secret（留空保留）').fill('rotated-fixture-secret');
    await page.getByRole('button', { name: '保存配置', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('连接配置已保存');
    await expect(page).toHaveURL(new RegExp('/#/settings/feishu/' + c.id + '$'));
    const updated = (await channelGet(f.h.store, 'SELECT * FROM channel_connectors WHERE id=?', c.id)), sealed = (await channelGet(f.h.store, 'SELECT sealed FROM channel_credentials WHERE id=?', updated.credential_ref));
    expect(f.h.store.secrets.open(sealed.sealed, 'channel-credential:' + updated.credential_ref)).toEqual({ ...credentials, app_secret: 'rotated-fixture-secret' });
    // Stale revision conflict is reported in-place.
    await f.admin('/api/channels/connectors/' + c.id, 'PATCH', { expected_revision: updated.revision, enabled: false });
    await page.getByRole('button', { name: '保存配置', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('连接已被其他操作更新');
    // List page shows enabled/disabled + live activity badges, supports one-click toggle and confirmed deletion.
    await page.getByRole('link', { name: '返回连接列表', exact: true }).click();
    const listRow = page.getByRole('group', { name: 'cli_wizard', exact: true });
    await expect(listRow).toContainText('已停用');
    await expect(listRow).toContainText('未运行');
    await listRow.getByRole('button', { name: '启用', exact: true }).click();
    await expect(listRow).toContainText('已启用');
    await expect(listRow).toContainText('HTTP 回调待收事件');
    // Add a second disabled websocket connector to show varied statuses in list screenshots.
    await connector(f.admin, { app_id: 'cli_ws_list', transport: 'websocket', enabled: true });
    await seed(f.h.store, "UPDATE channel_connectors SET connection_state='connected',app_name='研发值班助手',tenant_name='示例企业' WHERE app_id='cli_ws_list'");
    await page.reload();
    await expect(page.getByRole('group', { name: 'cli_ws_list', exact: true })).toContainText('已连接');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Delete cli_wizard from the list via the confirm dialog.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('group', { name: 'cli_wizard', exact: true }).getByRole('button', { name: '删除', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('删除飞书应用连接');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(page.getByRole('group', { name: 'cli_wizard', exact: true })).toHaveCount(0);
    expect((await channelGet(f.h.store, "SELECT * FROM channel_connectors WHERE app_id='cli_wizard'"))).toBeUndefined();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('app management detail refreshes current app names even when bot metadata is stale, with permission diagnostics on desktop and mobile', async ({ page }) => {
  const wire = transport(), f = await managementFixture(null, { channels: { fetch: wire.fetch, longConnections: false } });

  try {
    const id = await connector(f.admin);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/settings/feishu'); await login(page, f.h, f.password);
    // List page does not auto-probe connectors on load; opening the detail page runs the check.
    const authBefore = wire.state.authRequests.length;
    const listRow = page.getByRole('group', { name: 'cli_fixture', exact: true });
    await expect(listRow.getByText('应用名称待获取', { exact: true })).toBeVisible();
    await expect(listRow).toContainText('已启用');
    expect(wire.state.authRequests.length).toBe(authBefore);
    await listRow.getByRole('link', { name: '管理', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/#/settings/feishu/' + id + '$'));
    const status = page.getByRole('status').first();
    await expect(status).toHaveText('应用与企业信息已检查。');
    await expect(page.getByRole('heading', { name: 'Fixture bot', exact: true })).toBeVisible();
    wire.state.currentAppName = '研发协作助手'; wire.state.tenantName = '示例研发企业';
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(status).toHaveText('应用与企业信息已检查。');
    await expect(page.getByRole('heading', { name: '研发协作助手', exact: true })).toBeVisible();
    await expect(page.getByText('示例研发企业', { exact: true })).toBeVisible();
    await expect(page.getByText('App ID：cli_fixture', { exact: true })).toBeVisible();
    const grants = page.locator('.feishu-scope-check');
    await expect(grants).toContainText(`所需的 ${FEISHU_SCOPES.length} 项均已开通`);
    expect((await channelGet(f.h.store, 'SELECT revision FROM channel_connectors WHERE id=?', id)).revision).toBe(1);
    const requests = wire.state.authRequests.length;
    await page.reload();
    await expect(page.getByText('示例研发企业', { exact: true })).toBeVisible();
    await expect(status).toHaveText('应用与企业信息已检查。');
    expect(wire.state.authRequests.length).toBeGreaterThan(requests);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A granted self_manage also satisfies the app-name scope, without entering the required import list.
    wire.state.scopes = FEISHU_SCOPES.filter(s => s.scope !== 'admin:app.info:readonly').map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
    wire.state.scopes.push({ scope_name: 'application:application:self_manage', grant_status: 1, scope_type: 'tenant' });
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(grants).toContainText(`所需的 ${FEISHU_SCOPES.length} 项均已开通`);
    expect(JSON.parse(await grants.getByLabel('完整权限 JSON').inputValue()).scopes.tenant).not.toContain('application:application:self_manage');
    // A partly configured app lists what is missing, links Feishu's request page for exactly those scopes and offers the full import JSON.
    wire.state.scopes = FEISHU_SCOPES.filter(s => !['im:resource', 'im:message.group_msg', 'im:message.group_msg.include_bot:read', 'im:chat.members:read'].includes(s.scope)).map(s => ({ scope_name: s.scope, grant_status: 1, scope_type: 'tenant' }));
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(grants).toContainText('缺少 4 项');
    await expect(grants.getByRole('listitem')).toHaveText([/^im:resource · 获取与上传消息中的图片和文件/, /^im:message\.group_msg · /, /^im:message\.group_msg\.include_bot:read · 接收群内用户及其他机器人消息/, /^im:chat\.members:read · 核验群成员/]);
    const request = new URL(await grants.getByRole('link', { name: '在飞书开通缺少的权限' }).getAttribute('href'));
    expect(request.origin + request.pathname).toBe('https://open.feishu.cn/app/cli_fixture/auth');
    expect(request.searchParams.get('q')).toBe('im:resource,im:message.group_msg,im:message.group_msg.include_bot:read,im:chat.members:read');
    expect(JSON.parse(await grants.getByLabel('完整权限 JSON').inputValue()).scopes.tenant).toEqual(FEISHU_SCOPES.map(s => s.scope));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    wire.state.scopeCode = 99991663;
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(grants).toContainText('暂时无法自动检查飞书权限');
    await expect(status).toHaveText('应用与企业信息已检查。');
    wire.state.scopeCode = 0; wire.state.scopes = null;
    wire.state.applicationCode = 99991672;
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(status).toContainText('admin:app.info:readonly');
    await expect(status).toContainText('飞书机器人接口可能仍返回旧名称');
    await expect(page.getByRole('heading', { name: '研发协作助手', exact: true })).toBeVisible();
    wire.state.applicationCode = 0; wire.state.tenantCode = 1184001;
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(status).toContainText('tenant:tenant:readonly');
    await expect(page.getByText('示例研发企业', { exact: true })).toBeVisible();
    wire.state.tenantCode = 0; wire.state.authCode = 10003;
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(status).toContainText('无法通过鉴权');
    await expect(page.getByRole('heading', { name: '研发协作助手', exact: true })).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain(credentials.app_secret);
    wire.state.authCode = 0; wire.state.currentAppName = null; wire.state.appName = '<img src=x onerror=alert(1)> 研发协作助手';
    wire.state.tenantName = '跨团队持续交付与基础设施研发企业'.repeat(8);
    await page.getByRole('button', { name: '刷新应用信息与权限', exact: true }).click();
    await expect(page.getByRole('heading', { name: wire.state.appName, exact: true })).toBeVisible();
    await expect(page.locator('#settings-panel img')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('store apps save without manual bot identity and synchronize it after receiving the installation ticket', async ({ page }) => {
  const wire = transport(), h = await harness(null, undefined, { channels: { fetch: wire.fetch, longConnections: false } });
  const f = { h, ...await setup(h) };
  try {
    await page.goto(h.admin + '/#/settings/feishu/new/0'); await login(page, h, f.password);
    await page.getByRole('combobox', { name: '应用类型', exact: true }).selectOption('saas');
    await expect(page.getByLabel('机器人 open_id')).toHaveCount(0);
    await page.getByLabel('App ID', { exact: true }).fill('cli_store_wizard');
    await page.getByLabel('App Secret', { exact: true }).fill(credentials.app_secret);
    await page.getByLabel('应用安装租户 tenant_key').fill('install-tenant');
    await expect(page.locator('input[name="actor_tenants"]')).toHaveCount(0);
    await page.getByLabel('Verification Token', { exact: true }).fill(credentials.verification_token);
    await page.getByLabel('Encrypt Key', { exact: true }).fill(credentials.encrypt_key);
    await page.getByRole('button', { name: '保存连接并继续' }).click();
    await expect(page.getByRole('heading', { name: '订阅事件与发布', exact: true })).toBeVisible();
    const events = page.getByRole('list', { name: '事件与回调配置步骤' }).getByRole('listitem').nth(0);
    await expect(events.getByRole('link', { name: '配置公网 HTTPS 地址' })).toBeVisible();
    await expect(events).toContainText('app_ticket');
    const c = (await channelGet(h.store, "SELECT * FROM channel_connectors WHERE app_id='cli_store_wizard'")); expect(c.bot_open_id).toBe('');
    await page.getByRole('button', { name: '检查已发布的机器人与权限', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '尚未收到有效的商店应用票据' })).toBeVisible();
    const ticket = { ts: String(Date.now() / 1000), uuid: 'wizard-ticket', token: credentials.verification_token, type: 'event_callback',
      event: { type: 'app_ticket', app_id: 'cli_store_wizard', app_ticket: 'fixture-store-ticket' } };
    expect((await post(h, c.id, ticket, { encrypted: true })).value.state).toBe('completed');
    for (let i = 0; i < 2; i++) {
      await page.getByRole('button', { name: '检查已发布的机器人与权限', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: '机器人身份已自动同步' })).toBeVisible();
    }
    const updated = (await channelGet(h.store, 'SELECT * FROM channel_connectors WHERE id=?', c.id));
    expect(updated.bot_open_id).toBe('ou_bot'); expect(updated.revision).toBe(2);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('enterprise long connections show collapsible event/callback guide and delete controls on the detail page (#1220)', async ({ page }) => {
  const wire = transport(), f = await managementFixture(null, { channels: { fetch: wire.fetch, longConnections: false } });
  try {
    const id = await connector(f.admin, { transport: 'websocket' });
    await page.setViewportSize({ width: 1440, height: 1000 });
    // Legacy /<id>/2 opens the detail page with the Feishu configuration guide expanded.
    await page.goto(f.h.admin + '/#/settings/feishu/' + id + '/2'); await login(page, f.h, f.password);
    const steps = page.getByRole('list', { name: '事件与回调配置步骤' }).getByRole('listitem');
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(0)).toContainText('等待上方活跃状态显示「已连接」');
    await expect(steps.nth(0)).toContainText('使用长连接接收事件');
    await expect(steps.nth(0)).toContainText('im.message.receive_v1');
    await expect(steps.nth(0)).toContainText('im.chat.member.user.deleted_v1');
    await steps.nth(0).getByRole('button', { name: '刷新连接状态' }).click();
    await expect(steps.nth(1)).toContainText('使用长连接接收回调');
    await expect(steps.nth(1)).toContainText('card.action.trigger，推荐');
    await expect(steps.nth(1)).toContainText('card.action.trigger_v1），旧版不支持长连接');
    const guide = page.locator('.feishu-guide-details');
    const scopes = JSON.parse(await guide.getByLabel('完整权限 JSON').inputValue());
    expect(scopes.scopes.tenant).toContain('cardkit:card:write');
    await guide.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -80); });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await guide.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -80); });
    const current = (await channelGet(f.h.store, 'SELECT revision FROM channel_connectors WHERE id=?', id));
    await f.admin('/api/channels/connectors/' + id, 'PATCH', { expected_revision: current.revision, enabled: false });
    await page.reload();
    await expect(steps.nth(0).getByRole('button', { name: '立即启用连接' })).toBeVisible();
    // Capture detail page diagnostics/history and delete danger zone at 1440px and 390px.
    const diagHeading = page.getByRole('heading', { name: '连接健康与收发记录', exact: true });
    const dangerCard = page.locator('.feishu-danger-zone');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await diagHeading.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -80); });
    await dangerCard.evaluate(node => { node.scrollIntoView({ block: 'end' }); });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await diagHeading.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -80); });
    await dangerCard.evaluate(node => { node.scrollIntoView({ block: 'center' }); });
    // Delete from detail page danger zone redirects back to the list.
    await page.getByRole('button', { name: '删除此飞书应用连接', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('删除飞书应用连接');
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu$/);
    expect((await channelGet(f.h.store, 'SELECT * FROM channel_connectors WHERE id=?', id))).toBeUndefined();
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('the detail and completion step send group scope to the group assistant binding instead of a per-project group form', async ({ page }) => {
  const wire = transport(), f = await managementFixture(null, { channels: { fetch: wire.fetch, longConnections: false } });
  try {
    const id = await connector(f.admin);
    await page.goto(f.h.admin + '/#/settings/feishu/' + id + '/4'); await login(page, f.h, f.password);
    await expect(page.getByRole('heading', { name: '连接健康与收发记录' })).toBeVisible();
    await expect(page.getByRole('button', { name: '批准或更新群范围' })).toHaveCount(0);
    await expect(page.getByLabel('群 chat_id')).toHaveCount(0);
    await page.goto(f.h.admin + '/#/settings/feishu/' + id + '/setup/2');
    await expect(page.getByText('在「个人设置 → 我的飞书」点击「创建群绑定」', { exact: false })).toBeVisible();
    expect((await f.admin('/api/channels/connectors/' + id + '/groups')).status).toBe(404);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('ordinary users see connected bot cards and private-chat links, bind with an 8-char code and get an administrator contact empty state', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), f = await managementFixture(null, { channels: { fetch: wire.fetch, longConnections: false } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const local = await f.member('code-browser-user', {});
    await page.goto(f.h.admin + '/#/identity/feishu'); await login(page, f.h, local.password, 'code-browser-user');
    const identity = page.locator('#feishu-identity');
    await expect(identity.getByText('暂无你可以使用的飞书应用。请联系管理员配置。', { exact: true })).toBeVisible();
    await expect(identity.getByRole('link', { name: '连接或管理本组织的飞书应用' })).toHaveCount(0);
    await expect(identity.getByRole('link', { name: '管理员：连接或管理飞书应用' })).toHaveCount(0);
    await expect(identity.locator('.feishu-legacy-binding')).toHaveCount(0);
    const id = await connector(f.admin, { installation_tenant: undefined, bot_open_id: undefined });
    await page.getByRole('button', { name: '刷新飞书绑定状态' }).click();
    await expect(identity.getByLabel('可绑定的飞书应用')).toContainText('Fixture bot');
    await expect(identity.getByLabel('可绑定的飞书应用')).toContainText('Fixture enterprise');
    await expect(identity.getByRole('link', { name: '打开机器人私聊' })).toHaveAttribute('href', 'https://applink.feishu.cn/client/bot/open?appId=cli_fixture');
    await expect(identity.getByLabel('可绑定的飞书应用')).not.toContainText('cli_fixture');
    await expect(identity.getByRole('link', { name: '管理员：连接或管理飞书应用' })).toHaveCount(0);
    // Generate an 8-char code in the console and send it bare in Feishu DM.
    const issueReply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
    await identity.getByRole('button', { name: '生成绑定码', exact: true }).click();
    const issued = await (await issueReply).json();
    await expect(identity.locator('.channel-binding-console code')).toHaveText(issued.code);
    await page.setViewportSize({ width: 1440, height: 1100 });
    const grants = copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n;
    const sent = await post(f.h, id, envelope(issued.code, { sender: { sender_id: { open_id: 'ou_code_browser' } } }));
    expect((await finished(f.h, sent.value.operation_id)).state).toBe('completed');
    await expect(identity).toContainText('code-browser-user 的飞书账号', { timeout: 15000 });
    await expect(identity.getByLabel('我的飞书账号', { exact: true })).toContainText('已绑定');
    expect(copyGet(f.h.store, "SELECT principal_id FROM external_identities WHERE provider='feishu'").principal_id).toBe(local.id);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n).toBe(grants);
    // Legacy confirm endpoint is retired.
    expect(await page.evaluate(input => fetch('/api/channels/bindings/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: JSON.stringify(input) }).then(r => r.status), { code: issued.code, connector_id: id })).toBe(404);
    expect(await page.evaluate(async () => (await fetch('/api/channels/setup')).status)).toBe(403);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => api('/api/auth/logout', 'POST', {})); await page.reload(); await login(page, f.h, f.password);
    await expect(identity.getByRole('link', { name: '管理员：连接或管理飞书应用' })).toHaveCount(0);
    const superAppsLink = identity.getByRole('link', { name: '管理飞书应用接入' });
    await expect(superAppsLink).toBeVisible();
    await expect(superAppsLink).toHaveAttribute('href', '#/settings/feishu');
    await superAppsLink.click();
    await expect(page).toHaveURL(/#\/settings\/feishu$/);
    await expect(page.getByRole('heading', { name: '飞书应用连接', exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('a repository admin connects an app for their organization from the identity page on a long connection only; it stays inside that organization (#424)', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), f = await managementFixture(null, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    await connector(f.admin);
    const maintainer = await f.member('org-app-maintainer', { repository_ids: ['101'] }), outsider = await f.member('org-app-outsider', { repository_ids: ['201'] });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto(f.h.admin + '/#/identity/feishu'); await login(page, f.h, maintainer.password, 'org-app-maintainer');
    const identity = page.locator('#feishu-identity');
    await expect(identity.getByRole('link', { name: '管理员：连接或管理飞书应用' })).toHaveCount(0);
    await identity.getByRole('link', { name: '管理飞书应用接入' }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu$/);
    await expect(page.getByRole('heading', { name: '飞书应用连接', exact: true })).toBeVisible();
    await expect(page.getByText('你还没有可管理的飞书应用', { exact: false })).toBeVisible();
    await expect(page.getByRole('group', { name: 'cli_fixture' })).toHaveCount(0);
    await page.getByRole('link', { name: '新增飞书应用连接' }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu\/new\/0$/);
    // Only an enterprise app on a long connection: HTTP callbacks and store apps stay with super administrators.
    await expect(page.getByLabel('应用类型', { exact: true })).toHaveValue('enterprise');
    await expect(page.getByLabel('事件接收方式', { exact: true })).toHaveValue('websocket');
    await expect(page.getByLabel('应用类型', { exact: true }).locator('option[value="saas"]')).toHaveJSProperty('disabled', true);
    await expect(page.getByLabel('事件接收方式', { exact: true }).locator('option[value="http"]')).toHaveJSProperty('disabled', true);
    await expect(page.getByText('组织的应用只能是企业自建应用', { exact: false })).toBeVisible();
    await expect(page.getByLabel('应用所属', { exact: true }).locator('option')).toHaveText(['组织 agent-test-zone']);
    await page.getByLabel('App ID', { exact: true }).fill('cli_org_wizard'); await page.getByLabel('App Secret', { exact: true }).fill(credentials.app_secret);
    await page.getByRole('button', { name: '保存连接并继续' }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu\/[a-f0-9]{48}\/setup\/1$/);
    const c = (await channelGet(f.h.store, "SELECT * FROM channel_connectors WHERE app_id='cli_org_wizard'"));
    expect([c.owner_tenant, c.created_by, c.transport, c.application_type]).toEqual(['github.com:10', maintainer.id, 'websocket', 'enterprise']);
    await page.getByRole('link', { name: '返回连接列表' }).click();
    const row = page.getByRole('group', { name: 'cli_org_wizard' });
    await expect(row).toContainText('组织 agent-test-zone 的应用 · 创建人 org-app-maintainer');
    await expect(row).toContainText('已启用');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await row.getByRole('link', { name: '管理', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/#/settings/feishu/' + c.id + '$'));
    await expect(page.getByLabel('App ID', { exact: true })).toHaveAttribute('readonly', '');
    await expect(page.getByLabel('应用所属', { exact: true })).toHaveCount(0);
    await page.goto(f.h.admin + '/#/identity/feishu');
    await expect(identity.getByLabel('可绑定的飞书应用')).toContainText('仅限组织 agent-test-zone');
    await expect(identity.locator(`[data-binding-connector="${c.id}"]`)).toContainText('仅限 agent-test-zone 组织内权限（超级管理员经此机器人也会剥离平台权限');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Another organization's admin neither sees nor manages it.
    await page.evaluate(() => api('/api/auth/logout', 'POST', {})); await page.reload(); await login(page, f.h, outsider.password, 'org-app-outsider');
    await expect(identity.getByLabel('可绑定的飞书应用')).not.toContainText('组织 agent-test-zone');
    await page.goto(f.h.admin + '/#/identity/feishu-apps/' + c.id + '/1');
    await expect(page.getByText('连接不存在，或你没有权限管理它。', { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('a linked account shows readable names without blocking on directory lookup, and preserves names when lookup is unavailable', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), f = await managementFixture(null, { channels: { fetch: wire.fetch, longConnections: false } });
  let release; wire.state.profileGate = new Promise(resolve => { release = resolve; });
  wire.state.appName = '项目协作助手'; wire.state.tenantName = '示例企业';
   const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const id = await connector(f.admin, { installation_tenant: undefined, bot_open_id: undefined }), local = await f.member('readable-user', {});
    await bindFixture(f.h, id, local.id, 'ou_unreadable', 'install-tenant');
    await page.goto(f.h.admin + '/#/identity/feishu'); await login(page, f.h, local.password, 'readable-user');
    const binding = page.getByLabel('我的飞书账号', { exact: true });
    await expect(binding).toContainText('readable-user 的飞书账号');
    await expect(binding).toContainText('已绑定');
    await expect(binding).toContainText('机器人：项目协作助手；所属企业：示例企业');
    await expect(binding.getByRole('button', { name: '刷新飞书姓名' })).toBeDisabled();
    await expect(binding).not.toContainText('ou_unreadable');
    await expect(binding).not.toContainText('cli_fixture');
    await expect(binding).not.toContainText('install-tenant');
    release();
    await expect(binding).toContainText('张小明');
    await expect(binding).toContainText('已绑定');
    await expect(binding).toContainText('关联平台账户：readable-user');
    await page.setViewportSize({ width: 1440, height: 1100 });
    wire.state.profileCode = 99991672;
    await binding.getByRole('button', { name: '刷新飞书姓名' }).click();
    await expect(binding).toContainText('保留上次读取的姓名');
    await expect(binding).toContainText('导入完整权限 JSON');
    await expect(binding).toContainText('张小明');
    await expect(binding).toContainText('已绑定');
    expect(await binding.innerText()).not.toContain('fixture-only-access-token');
    wire.state.profileCode = 0; wire.state.profileName = '<img src=x onerror=alert(1)> 张小明';
    await binding.getByRole('button', { name: '刷新飞书姓名' }).click();
    await expect(binding).toContainText(wire.state.profileName);
    await expect(binding).toContainText('已绑定');
    await expect(binding.locator('img')).toHaveCount(0);
    wire.state.profileName = '张小明';
    await binding.getByRole('button', { name: '刷新飞书姓名' }).click();
    await expect(binding).toContainText('张小明');
    await expect(binding).toContainText('已绑定');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await binding.getByRole('button', { name: '解除飞书绑定' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认解除', exact: true }).click();
    await expect(binding).toContainText('已解绑'); await expect(binding).not.toContainText('ou_unreadable');
    await expect(binding.getByRole('button', { name: '刷新飞书姓名' })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { release(); await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('personal Feishu ?bind= deep link survives GitHub OAuth sign-in, auto-issues 8-char code and unlinks cleanly', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), f = await identityFixture(null, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const id = await connector(f.admin, { installation_tenant: undefined, bot_open_id: undefined }), started = await post(f.h, id, envelope('/bind')); await finished(f.h, started.value.operation_id);
    const outbox = (await channelGet(f.h.store, 'SELECT * FROM channel_outbox WHERE source_event=?', started.value.operation_id));
    const body = f.h.store.secrets.open(outbox.payload, 'channel-outbox:' + outbox.id);
    expect(JSON.stringify(body.delivery)).toContain(`#/identity/feishu?bind=${id}`);
    expect(JSON.stringify(body.delivery)).not.toContain('ou_alice');
    await page.goto(f.h.admin + '/#/identity/feishu?bind=' + id);
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    const issueReply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
    await page.getByRole('link', { name: '使用 GitHub 登录', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/identity/feishu\\?bind=${id}$`));
    await expect(page.getByRole('heading', { name: '飞书身份绑定' })).toBeVisible();
    const issued = await (await issueReply).json();
    const card = page.locator(`[data-binding-connector="${id}"]`);
    await expect(card).toContainText('当前锁定');
    await expect(card.locator('.channel-binding-console code')).toHaveText(issued.code);
    expect(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE provider='feishu'").n).toBe(0);
    const grants = copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n;
    await expect(page.getByRole('link', { name: '管理员：连接或管理飞书应用' })).toHaveCount(0);
    await expect(page.locator('input[name="app_secret"]')).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 1100 });
    const confirming = await post(f.h, id, envelope(issued.code)); expect((await finished(f.h, confirming.value.operation_id)).state).toBe('completed');
    await expect(page.getByLabel('我的飞书账号', { exact: true })).toContainText('已绑定', { timeout: 15000 });
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    await expect(page.getByLabel('我的飞书账号', { exact: true })).not.toContainText('ou_alice');
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n).toBe(grants);
    // A repository admin may add apps for their own organization (#424) under System Settings -> 飞书接入, never seeing platform-wide connectors.
    const own = await page.evaluate(async () => (await fetch('/api/channels/setup')).json()); expect([own.platform, own.connectors]).toEqual([false, []]);
    await page.goto(f.h.admin + '/#/settings/feishu'); await expect(page.getByRole('heading', { name: '飞书应用连接', exact: true })).toBeVisible();
    await expect(page.getByText('你还没有可管理的飞书应用', { exact: false })).toBeVisible();
    await page.goto(f.h.admin + '/#/settings/users'); await expect(page.getByTestId('settings-forbidden')).toBeVisible();
    await page.goto(f.h.admin + '/#/channels'); await expect(page).toHaveURL(/#\/identity\/feishu$/);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const unlinkResponse = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/identity/bindings/'));
    await page.getByRole('button', { name: '解除飞书绑定' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认解除', exact: true }).click();
    const unlinkResult = await (await unlinkResponse).json();
    expect(unlinkResult).toEqual({ ok: true });
    await expect(page.getByLabel('我的飞书账号', { exact: true })).toContainText('已解绑');
    await expect(page.locator('#feishu-identity')).toContainText('重新绑定'); expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('a local account completes Feishu ?bind= deep-link binding without GitHub login and keeps its existing repository scope', async ({ page }) => {
  test.setTimeout(90000);
  const wire = transport(), f = await managementFixture(null, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const id = await connector(f.admin), local = await f.member('local-feishu-user', { repository_ids: ['101'] });
    const actor = { sender: { sender_id: { open_id: 'ou_local_browser' } } };
    const started = await post(f.h, id, envelope('你好', actor)); expect((await finished(f.h, started.value.operation_id)).error).toBe('external_binding_required');
    // The receipt is settled before its reply is queued: the failed inbox row is written first and the binding prompt
    // goes into channel_outbox afterwards, so wait for the row the settled receipt does not promise yet.
    const outbox = await until(() => channelGet(f.h.store, 'SELECT * FROM channel_outbox WHERE source_event=?', started.value.operation_id));
    const body = f.h.store.secrets.open(outbox.payload, 'channel-outbox:' + outbox.id);
    expect(JSON.stringify(body)).toContain(`#/identity/feishu?bind=${id}`);
    await page.goto(f.h.admin + '/#/identity/feishu?bind=' + id);
    await expect(page.getByRole('link', { name: '使用 GitHub 登录', exact: true })).toBeHidden();
    const issueReply = page.waitForResponse(r => new URL(r.url()).pathname === '/api/channels/bindings/issue' && r.request().method() === 'POST');
    await login(page, f.h, local.password, 'local-feishu-user');
    await expect(page.getByRole('heading', { name: '飞书身份绑定' })).toBeVisible();
    await expect(page.locator('#feishu-identity')).toContainText('当前将绑定到平台账户：local-feishu-user');
    await expect(page.getByText('先在上方关联 GitHub 账号', { exact: false })).toHaveCount(0);
    const issued = await (await issueReply).json();
    await expect(page.locator(`[data-binding-connector="${id}"] .channel-binding-console code`)).toHaveText(issued.code);
    expect(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE provider='feishu'").n).toBe(0);
    const grants = copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n;
    await page.setViewportSize({ width: 1440, height: 1100 });
    const confirmed = await post(f.h, id, envelope(issued.code, actor));
    expect((await finished(f.h, confirmed.value.operation_id)).state).toBe('completed');
    await expect(page.locator('#feishu-identity')).toContainText('local-feishu-user 的飞书账号', { timeout: 15000 });
    await expect(page.getByLabel('我的飞书账号', { exact: true })).toContainText('已绑定');
    expect(copyGet(f.h.store, "SELECT principal_id FROM external_identities WHERE provider='feishu'").principal_id).toBe(local.id);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM scoped_grants').n).toBe(grants);
    expect(copyGet(f.h.store, "SELECT count(*) n FROM external_identities WHERE provider='github'").n).toBe(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A repository admin may add apps for their own organization (#424), but never sees the platform-wide app's configuration.
    const own = await page.evaluate(async () => (await fetch('/api/channels/setup')).json());
    expect([own.platform, own.connectors]).toEqual([false, []]); expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('super administrator creates multi-org allowlist Feishu app, adjusts scope in-place with shrink warnings, and group editor enforces shrunk app scope (#293)', async ({ page }) => {
  test.setTimeout(90000);
  let service;
  const wire = transport(), f = await managementFixture(null, { channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false }, onChannels: s => { service = s; } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    await seed(f.h.store, "UPDATE repositories SET full_name='second-fixture/admin-fixture-201',owner_id='20' WHERE id='201'");
    await seed(f.h.store, "UPDATE installed_repositories SET full_name='second-fixture/admin-fixture-201',owner_id='20',owner_login='second-fixture' WHERE repository_id='201'");
    const org10Admin = await f.member('e2e-org10-293', { organization_ids: ['10'] });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/settings/feishu/new/0');
    await login(page, f.h, f.password);

    // Super admin selects multi-organization allowlist mode and picks both organizations.
    const scopeMode = page.getByLabel('应用所属', { exact: true });
    await expect(scopeMode.locator('option')).toHaveText(['全平台共用（所有用户可见）', '指定组织（可多选白名单）']);
    await scopeMode.selectOption('orgs');
    const picker = page.getByTestId('feishu-org-scope-picker');
    await expect(picker).toBeVisible();
    await picker.getByLabel('agent-test-zone', { exact: true }).check();
    await picker.getByLabel('second-fixture', { exact: true }).check();
    await expect(picker).toContainText('已勾选 2 / 2 个组织');
    await page.getByLabel('App ID', { exact: true }).fill('cli_multi_e2e');
    await page.getByLabel('App Secret', { exact: true }).fill(credentials.app_secret);
    await page.getByRole('button', { name: '保存连接并继续', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/feishu\/[a-f0-9]{48}\/setup\/1$/);
    const c = await channelGet(f.h.store, "SELECT * FROM channel_connectors WHERE app_id='cli_multi_e2e'");
    expect(c.owner_tenants).toBe('["github.com:10","github.com:20"]');

    // List view displays multi-org summary.
    await page.getByRole('link', { name: '返回连接列表', exact: true }).click();
    const listRow = page.getByRole('group', { name: 'cli_multi_e2e', exact: true });
    await expect(listRow).toContainText('指定组织（agent-test-zone、second-fixture）的应用');

    // Open detail page: super admin sees pre-checked multi-org scope, shrink warning when removing an org, and can save in-place.
    await listRow.getByRole('link', { name: '管理', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/#/settings/feishu/' + c.id + '$'));
    const detailPicker = page.getByTestId('feishu-org-scope-picker');
    await expect(detailPicker.getByLabel('agent-test-zone', { exact: true })).toBeChecked();
    await expect(detailPicker.getByLabel('second-fixture', { exact: true })).toBeChecked();

    // Unchecking second-fixture shows a live shrink impact warning before saving.
    await detailPicker.getByLabel('second-fixture', { exact: true }).uncheck();
    const impact = page.getByTestId('feishu-scope-impact');
    await expect(impact).toBeVisible();
    await expect(impact).toContainText('移出组织（second-fixture）属于缩小范围');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Switch back to platform-wide -> expand impact note -> save in-place.
    await page.getByLabel('应用所属', { exact: true }).selectOption('');
    await expect(impact).toContainText('扩大范围不会中断现有群绑定');
    await page.getByRole('button', { name: '保存配置', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('连接配置已保存');
    expect((await channelGet(f.h.store, 'SELECT owner_tenants,owner_tenant FROM channel_connectors WHERE id=?', c.id)).owner_tenants).toBe('[]');

    // Bind admin + group covering repos 101 (org 10) and 201 (org 20), then switch app to multi-org [10, 20] and verify personal binding UI.
    const adminPrincipal = (await f.admin('/api/auth/me')).value.id;
    await bindFixture(f.h, c.id, adminPrincipal, 'ou_alice', 'actor-tenant', 'cli_multi_e2e');
    const groupEvent = envelope('group init', {
      header: { app_id: 'cli_multi_e2e' },
      sender: { sender_id: { open_id: 'ou_alice' } },
      message: { chat_id: 'oc_multi_group_293', chat_type: 'group', mentions: [] },
    });
    await service.receiveLongConnection(c.id, groupEvent);
    const groupChat = await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE connector_id=? AND chat_id='oc_multi_group_293'", c.id);
    const groupBind = await f.admin('/api/channels/chats/' + groupChat.id + '/service-binding', 'PUT', {
      scope: { kind: 'repositories', repositories: ['101', '201'] }, enabled: true, expected_revision: 0,
    });
    expect(groupBind.status).toBe(200);

    // Switch app scope to multi-org [10, 20] and inspect personal binding page badges & notices.
    const toMulti = await f.admin('/api/channels/connectors/' + c.id, 'PATCH', { owner_tenants: ['github.com:10', 'github.com:20'], expected_revision: 2 });
    expect(toMulti.status).toBe(200);
    await page.goto(f.h.admin + '/#/identity/feishu?create=personal');
    const card = page.locator(`[data-binding-connector="${c.id}"]`);
    await expect(card).toContainText('仅限指定组织（agent-test-zone、second-fixture）');
    await expect(card).toContainText('仅限指定组织（agent-test-zone、second-fixture）内权限（超级管理员经此机器人也会剥离平台权限');

    // Shrink app scope in-place to [10] only -> group list & group edit page warn that 201 is outside app scope and hide org 20 repos.
    const toSingle = await f.admin('/api/channels/connectors/' + c.id, 'PATCH', { owner_tenants: ['github.com:10'], expected_revision: 3 });
    expect(toSingle.status).toBe(200);
    await page.goto(f.h.admin + '/#/identity/feishu');
    await expect(page.locator('#feishu-group-bindings')).toContainText('超出飞书应用允许组织范围（已阻断/暂停，请点击「配置群聊助手」调整范围）：second-fixture/admin-fixture-201');
    await page.goto(f.h.admin + '/#/identity/feishu/groups/' + groupChat.id);
    const groupWarning = page.getByTestId('group-scope-outside-app-warning');
    await expect(groupWarning).toBeVisible();
    await expect(groupWarning).toContainText('second-fixture/admin-fixture-201');
    await expect(page.locator('input[name="binding_repository:201"]')).toBeHidden();
    await expect(page.locator('input[name="binding_repository:101"]')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Switch app back to multi-org [10, 20]: non-super-admin cannot see or manage it in #/settings/feishu.
    await f.admin('/api/channels/connectors/' + c.id, 'PATCH', { owner_tenants: ['github.com:10', 'github.com:20'], expected_revision: 4 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => api('/api/auth/logout', 'POST', {}));
    await page.reload();
    await login(page, f.h, org10Admin.password, 'e2e-org10-293');
    await page.goto(f.h.admin + '/#/settings/feishu');
    await expect(page.getByRole('group', { name: 'cli_multi_e2e', exact: true })).toHaveCount(0);
    await page.goto(f.h.admin + '/#/settings/feishu/' + c.id);
    await expect(page.getByText('连接不存在，或你没有权限管理它。', { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
