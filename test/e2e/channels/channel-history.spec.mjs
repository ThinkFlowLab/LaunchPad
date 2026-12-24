import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { bindFixture, channelFixture, envelope, post, inGroup, until, shareAssistantModel, boundGroup, repositoryAssistant, scriptedModel, finished } from '../../fixtures/channel-fixture.mjs';
import { scriptedGroup } from '../../fixtures/scripted-roles.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { login } from '../helpers/channel-console-login.mjs';

import { seed } from '../../fixtures/store.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`local chat history, connector filter, explicit resync and retention in Feishu conversations at ${viewport.width}px (#1228)`, async ({ page }) => {
    test.setTimeout(90000);
    const f = await channelFixture(), { h, service, id, wire } = f, errors = [];
    page.on('pageerror', e => errors.push(e.message));
    service.historySync.close();
    try {
      wire.state.appName = '研发协作助手'; wire.state.tenantName = '示例企业';
      await seed(h.store, "UPDATE channel_connectors SET app_name='研发协作助手',tenant_name='示例企业' WHERE id=?", id);
      for (let i = 0; i < 125; i++) {
        const e = envelope(`discussion ${String(i).padStart(3, '0')}`, { sender: { sender_id: { open_id: 'user-' + i % 3 } },
          message: { chat_id: 'oc_continuous', chat_type: 'group', thread_id: i % 2 ? 'omt_fixture' : '', create_time: String(Date.now() - (130 - i) * 86400000) } });
        if(i===0)Object.assign(e.event.message,{message_type:'post',content:JSON.stringify({title:'',content:[[{tag:'text',text:'discussion 000'}],[{tag:'img',image_key:'img_browser_fixture'}]]})});
        expect((await post(h, id, e)).status).toBe(200);
      }
      const secret = envelope('确认绑定 fixture-private-confirmation', { message: { chat_id: 'oc_continuous', chat_type: 'group' } });
      await post(h, id, secret);
      const chat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_continuous'"));
      expect(chat).toBeTruthy();

      // Step 1: Feishu app detail page no longer embeds the large local-history form; for super_admin it links to #/settings/feishu/conversations?connector=<id>.
      await page.setViewportSize(viewport);
      await page.goto(h.admin + '/#/settings/feishu/' + id);
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(f.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '连接健康与收发记录', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '本地消息与历史同步' })).toHaveCount(0);
      const convLink = page.getByRole('link', { name: '查看该应用的飞书会话', exact: true });
      await expect(convLink).toHaveAttribute('href', '#/settings/feishu/conversations?connector=' + id);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await convLink.evaluate(node => node.scrollIntoView({ block: 'center' }));

      // Step 2: Follow the link into #/settings/feishu/conversations?connector=<id>, verify debug banner, active connector filter and open the chat.
      await convLink.click();
      await expect(page).toHaveURL(new RegExp('#/settings/feishu/conversations\\?connector=' + id + '$'));
      await expect(page.getByTestId('channel-admin-debug-banner')).toContainText('平台全局调试视角（仅超级管理员）');
      await expect(page.locator('.channel-filter-banner')).toContainText('按应用筛选：研发协作助手 · 示例企业');
      await expect(page.getByRole('link', { name: '显示全部会话', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator('.channel-chat-choice').first().click();
      await expect(page).toHaveURL(new RegExp('#/settings/feishu/conversations/' + chat.id + '\\?connector=' + id + '$'));

      // Step 3: Expand local search inside the conversation and verify full search, pagination, attachments, and redaction.
      const searchFold = page.locator('.channel-local-search');
      await searchFold.locator('summary').click();
      const results = page.getByLabel('本地消息搜索结果');
      await expect(results).toContainText('discussion 000');
      await expect(results.locator('article')).toHaveCount(50);
      await expect(results).toContainText('附件：image-1 · 待下载');
      expect(wire.state.resourceRequests).toHaveLength(0);
      await page.getByRole('button', { name: '读取下一页本地消息' }).click();
      await expect(results.locator('article')).toHaveCount(100);
      await page.getByRole('button', { name: '读取下一页本地消息' }).click();
      await expect(results.locator('article')).toHaveCount(126);
      await expect(results).toContainText('discussion 124');
      await expect(results).not.toContainText('fixture-private-confirmation');
      await page.getByLabel('发送者 ID', { exact: true }).fill('user-1');
      await page.getByRole('button', { name: '搜索本地记录', exact: true }).click();
      await expect(results.locator('article')).toHaveCount(42);
      await page.getByLabel('消息关键词', { exact: true }).fill('not-in-local-cache');
      await page.getByRole('button', { name: '搜索本地记录', exact: true }).click();
      await expect(results).toContainText('这不代表飞书历史中从未存在');
      expect(wire.state.historyRequests).toHaveLength(0);

      // Step 4: Expand sync & usage details and trigger explicit visible-history resync.
      const syncFold = page.locator('.channel-sync-details');
      await syncFold.locator('summary').click();
      await syncFold.getByRole('button', { name: '显式重新同步可见历史', exact: true }).click();
      await expect(syncFold.getByRole('status')).toContainText('同步：正在同步');
      await syncFold.evaluate(node => node.scrollIntoView({ block: 'center' }));

      // Step 5: Expand super-admin retention & cleanup panel, save retention days, and perform confirmed cleanup.
      const retentionFold = page.locator('.channel-retention-details');
      await retentionFold.locator('summary').click();
      await retentionFold.getByLabel('保留天数（留空保留至显式清理）').fill('30');
      await retentionFold.getByRole('button', { name: '保存本地保留策略', exact: true }).click();
      await expect(retentionFold.getByRole('status')).toContainText('保留策略：30 天');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await retentionFold.evaluate(node => node.scrollIntoView({ block: 'center' }));
      // Perform explicit cleanup before 100 days ago and verify confirm dialog, deletion, and formatted policy text.
      const cutoff = new Date(Date.now() - 100 * 86400000);
      const pad = n => String(n).padStart(2, '0');
      const localValue = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())}T${pad(cutoff.getHours())}:${pad(cutoff.getMinutes())}`;
      await retentionFold.getByLabel('显式清理此时间之前的记录').fill(localValue);
      await retentionFold.getByRole('button', { name: '清理指定时间之前的本地记录', exact: true }).click();
      const cleanDialog = page.getByRole('dialog');
      await expect(cleanDialog).toContainText('清理本地消息记录');
      await cleanDialog.getByRole('button', { name: '确认清理', exact: true }).click();
      await expect(retentionFold.getByRole('status')).toContainText('已清理');
      await expect(retentionFold.getByRole('status')).toContainText('保留策略：30 天');
      await expect(retentionFold.getByRole('status')).not.toContainText('undefined');
      expect((await channelGet(h.store, 'SELECT count(*) n FROM channel_messages WHERE chat_id=?', chat.id)).n).toBeLessThan(126);
      expect((await channelGet(h.store, 'SELECT retained_after FROM channel_chats WHERE id=?', chat.id)).retained_after).toBeGreaterThan(0);
      expect(wire.state.historyRequests).toHaveLength(0);
      expect(wire.sent).toHaveLength(0);

      // Step 6: Non-super-admin personal chat owner sees local search & resync, but NEVER sees super-admin retention/cleanup.
      const ordinary = await f.member('conv-owner-e2e', { repository_ids: ['101'] });
      await bindFixture(h, id, ordinary.id, 'ou_e2e_owner');
      await post(h, id, envelope('my private message', { sender: { sender_id: { open_id: 'ou_e2e_owner' } }, message: { chat_id: 'oc_e2e_owner', chat_type: 'p2p' } }));
      const p2pChat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_e2e_owner'"));
      await page.evaluate(() => api('/api/auth/logout', 'POST', {}));
      await page.goto(h.admin + '/#/conversations/' + p2pChat.id);
      await page.reload();
      await page.getByLabel('用户名', { exact: true }).fill('conv-owner-e2e');
      await page.getByLabel('密码', { exact: true }).fill(ordinary.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '飞书会话', exact: true })).toBeVisible();
      await expect(page.locator('.channel-retention-details')).toBeHidden();
      await page.locator('.channel-sync-details summary').click();
      await expect(page.getByRole('button', { name: '显式重新同步可见历史', exact: true })).toBeVisible();
      await page.locator('.channel-local-search summary').click();
      await expect(page.getByLabel('本地消息搜索结果')).toContainText('my private message');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator('.channel-local-search').evaluate(node => node.scrollIntoView({ block: 'start' }));
      expect(errors).toEqual([]);
    } finally { await f.close(); rmSync(h.directory, { recursive: true, force: true }); }
  });
}

test.describe('channel-conversation', () => {
  for (const width of [1440, 390]) test(`continuous group assistant and private management conversations open from unified bindings list at ${width}px (protocol/model fixtures)`, async ({ page }) => {
    const f = await channelFixture(undefined, store => ({ engine: new TaskEngine(store, { call: async () => ({ state: 'stopped' }) }) })), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await shareAssistantModel(f);
      const quiet = inGroup('', 'ou_alice'); quiet.event.message.mentions = []; quiet.event.message.content = JSON.stringify({ text: '未 @ 的共同决定：先核对本地证据' }); await post(f.h, f.id, quiet);
      const chat = (await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'"));
      expect((await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', { model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: 0 })).status).toBe(200);
      // The scripted test driver: the fixture model answers in process (#1256).
      await scriptedGroup(f.h.store, chat.id);
      f.modelState.respond = async (body, res) => {
        const content = body.tools.some(t => t.function.name === 'management_command') ? '你好！可按项目名称管理任务，私信沿用同一会话。' : '本群可用 admin-fixture-101，已按本地记录回答。';
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
      };
      const receipt = await post(f.h, f.id, inGroup('我们刚才的决定是什么？', 'ou_bob'));
      await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', receipt.value.operation_id)), r => r?.state === 'completed');
      const privateReceipt = await post(f.h, f.id, envelope('你好'));
      await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', privateReceipt.value.operation_id)), r => r?.state === 'completed');
      await page.setViewportSize({ width, height: 900 }); await page.goto(f.h.admin + '/#/identity/feishu');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const binding = page.getByRole('article', { name: '群聊助手绑定' });
      await expect(binding).toBeVisible();
      await binding.getByRole('link', { name: '查看聊天记录', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`#/conversations/${chat.id}$`));
      const timeline = page.getByLabel('消息与执行时间线');
      const sentReply = timeline.getByRole('article', { name: '机器人消息', exact: true });
      const reply = '本群可用 admin-fixture-101，已按本地记录回答。';
      await expect(timeline).toContainText('未 @ 的共同决定：先核对本地证据');
      await expect(sentReply).toContainText(reply);
      const recall = await post(f.h, f.id, {
        header: { ...quiet.header, event_id: 'recall-' + quiet.header.event_id, event_type: 'im.message.recalled_v1' },
        event: { chat_id: chat.chat_id, message_id: quiet.event.message.message_id, recall_time: String(Date.now()) },
      });
      expect(recall.status).toBe(200);
      await page.reload();
      await expect(timeline.getByRole('article', { name: '成员消息', exact: true }).filter({ hasText: '消息已撤回' })).toBeVisible();
      await expect(sentReply).toContainText(reply);
      await sentReply.scrollIntoViewIfNeeded();
      await page.getByText('本轮生成的回答', { exact: true }).click();
      await expect(page.getByLabel('消息与执行时间线')).toContainText('本群可用 admin-fixture-101，已按本地记录回答。');
      await expect(page.getByText(/当前群绑定：模型 Management fixture/)).toBeVisible();
      await page.getByRole('link', { name: '返回飞书绑定', exact: true }).click();
      const personal = page.getByLabel('我的飞书账号', { exact: true });
      await expect(personal.getByRole('link', { name: '查看聊天记录', exact: true })).toBeVisible();
      await personal.locator('.feishu-row-title strong').click();
      await expect(page.getByLabel('消息与执行时间线')).toContainText('你好');
      await expect(page.getByLabel('消息与执行时间线')).toContainText('你好！可按项目名称管理任务，私信沿用同一会话。');
      await expect(page.getByRole('link', { name: '打开管理助手与执行记录', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('silent-turns', () => {
  // A group answer that ends with stay_silent (#489) shows in the console as kept quiet on purpose, with the assistant's reason.
  async function login(page, f, hash) {
    await page.goto(f.h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('a turn ended with stay_silent shows its reason in the console and sends nothing to the group (#489)', async ({ page }) => {
    const f = await channelFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await repositoryAssistant(f); const chat = await boundGroup(f);
      const binding = (await f.service.serviceBindings.get(chat.id));
      expect((await f.admin(`/api/channels/chats/${chat.id}/service-binding`, 'PUT', {
        scope: { kind: 'repositories', repositories: ['101'] }, participation: 'all', enabled: true, expected_revision: binding.revision })).status).toBe(200);
      f.modelState.respond = async (_body, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '（无需回复）',
          tool_calls: [{ id: 'quiet', type: 'function', function: { name: 'stay_silent', arguments: JSON.stringify({ reason: '群友在闲聊午饭' }) } }] } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
      };
      const lunch = inGroup('大家中午吃什么？', 'ou_bob'); lunch.event.message.mentions = [];
      const receipt = await post(f.h, f.id, lunch);
      await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', receipt.value.operation_id))?.state === 'completed');
      expect(f.wire.sent.filter(s => JSON.stringify(s.content).includes('无需回复'))).toEqual([]);
      // The binding links to its chat history, where the turn says it stayed quiet and why.
      await page.setViewportSize({ width: 1440, height: 1000 }); await login(page, f, '#/identity/feishu/groups');
      await page.getByRole('article', { name: '群聊助手绑定' }).getByRole('link', { name: '查看聊天记录', exact: true }).click();
      for (const width of [1440, 390]) {
        if (width === 390) { await page.setViewportSize({ width, height: 844 }); await page.goto(f.h.admin + '/#/conversations/' + chat.id); }
        await expect(page.getByText('本轮保持安静，未发送回答：群友在闲聊午饭', { exact: true })).toBeVisible();
        await expect(page.getByText('本轮生成的回答', { exact: true })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('step-timing', () => {
  // The console prints a measured duration in milliseconds or, above one second, in tenths of a second.
  const shownMs = text => {
    const seconds = /耗时 ([0-9.]+) 秒/.exec(text); if (seconds) return Math.round(Number(seconds[1]) * 1000);
    const millis = /耗时 ([0-9.]+) 毫秒/.exec(text); if (millis) return Number(millis[1]);
    return text.includes('耗时不足 1 毫秒') ? 0 : null;
  };

  test('each tool call shows its own duration, and a call with no result is never paired by name (#1313)', async ({ page }) => {
    const f = await channelFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await repositoryAssistant(f); const group = await boundGroup(f);
      // The assistant calls the same tool twice in a row: only a per-call identity keeps the two steps apart.
      scriptedModel(f, [['list_projects', {}], ['list_projects', {}], '两次范围都核对完了。']);
      const receipt = await post(f.h, f.id, inGroup('连续核对两次项目范围。', 'ou_bob'));
      expect((await finished(f.h, receipt.value.operation_id)).state).toBe('completed');
      const turn = (await channelGet(f.h.store, 'SELECT * FROM channel_service_turns WHERE chat_id=?', group.id));
      const at = Date.now();
      // A step recorded before the timing columns existed: no call id, no clock readings.
      await seed(f.h.store, "INSERT INTO channel_service_events(turn_id,type,name,created_at) VALUES(?,'tool_call','list_projects',?)", turn.id, at);
      // A call whose result never arrives (an edited turn restarts the session), followed by another call of the same tool:
      // pairing by name or by the nearest later result would hand it the second call's end, so it must stay unrecorded.
      await seed(f.h.store, "INSERT INTO channel_service_events(turn_id,type,name,call_id,started_at,created_at) VALUES(?,'tool_call','list_projects','orphan',?,?)", turn.id, at, at);
      await seed(f.h.store, "INSERT INTO channel_service_events(turn_id,type,name,call_id,started_at,created_at) VALUES(?,'tool_call','list_projects','later',?,?)", turn.id, at + 10, at + 10);
      await seed(f.h.store, "INSERT INTO channel_service_events(turn_id,type,name,call_id,ended_at,created_at) VALUES(?,'tool_result','list_projects','later',?,?)", turn.id, at + 30, at + 30);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await login(page, f, '#/conversations/' + group.id);
      await page.getByText('查看执行过程', { exact: true }).click();
      const calls = page.locator('.channel-step').filter({ hasText: '调用工具 · 查看项目范围' });
      await expect(calls).toHaveCount(5);
      // Order: the two real calls, the pre-migration row, the call without a result, the later call.
      await expect(calls.nth(2)).toContainText('耗时未记录');
      await expect(calls.nth(3)).toContainText('耗时未记录');
      await expect(calls.nth(4)).toContainText('耗时 20 毫秒');
      const texts = await calls.allInnerTexts();
      const shown = [texts[0], texts[1], texts[4]].map(shownMs);
      expect(shown.every(ms => ms !== null), JSON.stringify(texts)).toBe(true);
      const events = (await f.admin(`/api/channels/chats/${group.id}/turns/${turn.id}`)).value.events
        .filter(event => event.type === 'tool_call' && event.duration_ms !== null);
      expect(events).toHaveLength(3); expect(new Set(events.map(event => event.call_id)).size).toBe(3);
      // Each line is its own call's measured time (tenths of a second round by up to 50 ms), and together they cover the window.
      for (const ms of shown) expect(events.some(event => Math.abs(event.duration_ms - ms) <= 50), `${ms} vs ${events.map(event => event.duration_ms)}`).toBe(true);
      // A step line ends at its duration: no tool arguments, results or model reasoning follow it.
      for (const text of [texts[0], texts[1], texts[4]]) expect(text).toMatch(/ · 调用工具 · 查看项目范围 · 耗时[^·]*$/);
      for (const width of [1440, 768, 390]) {
        await page.setViewportSize({ width, height: 1000 }); await calls.first().scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
        await expect(calls).toHaveCount(5);
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});
