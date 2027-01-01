import { login } from '../helpers/channel-console-login.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { test, expect } from '@playwright/test';
import { channelFixture, boundGroup, privateChat, bindFixture, repositoryAssistant, scriptedModel, inGroup, envelope, post, finished, until } from '../../fixtures/channel-fixture.mjs';
import { scriptedGroup } from '../../fixtures/scripted-roles.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { writeFileSync, rmSync } from 'node:fs';

import { seed } from '../../fixtures/store.mjs';
import { channelGet, channelRun } from '../../../dist/channels/repo.js';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { TaskError } from '../../../dist/agent/common.js';
test('an edited supplemental message has a Chinese status in the conversation at desktop and phone widths', async ({page}) => {
  const f=await channelFixture(),errors=[];let release,executing=false,calls=0;
  page.on('pageerror',error=>errors.push(error.message));
  const held=new Promise(resolve=>{release=resolve;});
  try {
    await repositoryAssistant(f);await boundGroup(f);
    f.service.serviceSessions.own.invoke=async()=>{executing=true;await held;return {conclusion:'核对完成'};};
    f.modelState.respond=async(_body,res)=>{
      const message=++calls===1?{role:'assistant',content:null,tool_calls:[{id:'own',type:'function',function:{name:'platform_call',arguments:JSON.stringify({action:'call',endpoint:'own_tasks/start',arguments:{}})}}]}
        :{role:'assistant',content:'已根据当前消息回答。'};
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message}]}));
    };
    const original=await post(f.h,f.id,inGroup('先核对项目。'));await until(()=>executing);
    const supplemental=await post(f.h,f.id,inGroup('补充问题原文。','ou_bob'));
    expect(supplemental.value.state).toBe('merged');
    const row=(await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?',supplemental.value.operation_id)),event=f.service.turnMessages.event(row);
    await f.service.ledger.accept({...event,content:'补充问题已编辑。',raw_content:JSON.stringify({text:'补充问题已编辑。'}),updated_at:Date.now()+1});
    release();await until(async ()=>(await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?',original.value.operation_id))?.state==='completed');
    expect((await channelGet(f.h.store, "SELECT count(*) n FROM channel_turn_inputs WHERE state='changed'")).n).toBe(1);
    await login(page,f,'#/conversations');
    await page.getByLabel('可查看的飞书会话').getByRole('link',{name:/群聊/}).click();
    const incoming=page.getByLabel('回合并入的消息');await incoming.getByText('并入的消息（1）',{exact:true}).click();
    await expect(incoming).toContainText('原消息已变更');await expect(incoming).not.toContainText(' · changed');
    for(const width of [1440,390]) {
      await page.setViewportSize({width,height:1000});await incoming.scrollIntoViewIfNeeded();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await expect(incoming.getByText(/原消息已变更/)).toBeVisible();
    }
    expect(errors).toEqual([]);
  }finally{release?.();await f.close();}
});

test('conversation shows the actual messages merged into a running turn on wide and narrow screens (#458)', async ({ page }) => {
  const f = await channelFixture(); let release, calls = 0, executing = false;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await repositoryAssistant(f); const chat = await boundGroup(f);
    f.wire.state.members = f.wire.state.members.map(m => ({ ...m, name: m.member_id === 'ou_bob' ? 'Bob' : 'Alice' }));
    f.service.serviceSessions.own.invoke = async () => { executing = true; await held; return { conclusion: '核对完成' }; };
    f.modelState.respond = async (_body, res) => {
      calls++;
      const message = calls === 1 ? { role: 'assistant', content: null, tool_calls: [{ id: 'own', type: 'function', function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'own_tasks/start', arguments: {} }) } }] }
        : { role: 'assistant', content: '已一并回应两位提问人。' };
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
    };
    const original = await post(f.h, f.id, inGroup('请查一下项目。')); await until(() => executing);
    const followup = inGroup('顺便看看我的问题。', 'ou_bob');
    expect((await post(f.h, f.id, followup)).value.state).toBe('merged');
    await login(page, f, '#/conversations/' + chat.id);
    const inputs = page.getByLabel('回合并入的消息'); await inputs.getByText('并入的消息（1）', { exact: true }).click();
    await expect(inputs).toContainText(followup.event.message.message_id); await expect(inputs).toContainText('Bob（ou_bob）');
    await expect(inputs).toContainText('@助手');
    release(); await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_inbox WHERE id=?', original.value.operation_id))?.state === 'completed');
    await page.getByRole('button', { name: '刷新会话', exact: true }).click();
    await page.getByLabel('回合并入的消息').getByText('并入的消息（1）', { exact: true }).click();
    await page.getByText('本轮生成的回答', { exact: true }).click(); await expect(page.getByLabel('消息与执行时间线')).toContainText('已一并回应两位提问人。');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(calls).toBe(2); expect((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_service_turns')).n).toBe(1);
  } finally { release?.(); await f.close(); }
});

for (const width of [1440, 390]) test(`Feishu console shows real messages, steps and binding counts at ${width}px`, async ({ page }) => {
  const f = await channelFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await repositoryAssistant(f); const group = await boundGroup(f); await privateChat(f);
    await seed(f.h.store, "UPDATE channel_connectors SET app_name='研发助手',tenant_name='示例企业' WHERE id=?", f.id);
    scriptedModel(f, [['list_projects', {}], '根据群里的讨论，先核对项目证据。']);
    const receipt = await post(f.h, f.id, inGroup('大家先核对当前的项目范围。', 'ou_bob'));
    expect((await finished(f.h, receipt.value.operation_id)).state).toBe('completed');
    expect((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', {
      scope: { kind: 'repositories', repositories: ['102'] }, enabled: true, expected_revision: 1
    })).status).toBe(200);
    await page.setViewportSize({ width, height: 1000 }); await login(page, f, '#/conversations/' + group.id);
    const thread = page.getByRole('region', { name: '当前飞书会话' });
    await expect(page.getByLabel('消息与执行时间线')).toContainText('大家先核对当前的项目范围。');
    await page.getByText('查看执行过程', { exact: true }).click();
    // The steps a group turn records on Pi (here the scripted driver): each model request as it starts, no separate return.
    await expect(page.locator('.channel-step')).toContainText(['开始执行', '请求模型', '调用工具 · 查看项目范围', '工具已返回 · 查看项目范围', '请求模型', '本轮完成']);
    await page.getByText('本轮生成的回答', { exact: true }).click();
    await expect(page.getByLabel('消息与执行时间线')).toContainText('根据群里的讨论，先核对项目证据。');
    await expect(page.getByLabel('会话派生任务')).toContainText('项目任务');
    await expect(thread).not.toContainText('来源或授权范围已变化');
    if (width === 1440) for (const breakpoint of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width: breakpoint, height: 1000 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(breakpoint)).toBe(true);
    }
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => scrollTo(0, 0));
    await page.goto(f.h.admin + '/#/identity/feishu');
    await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '飞书群聊助手', exact: true })).toBeVisible();
    await expect(page.getByLabel('个人飞书绑定列表')).toContainText('私聊会话已建立');
    await expect(page.getByLabel('飞书群绑定列表')).toContainText('项目讨论群');
    await expect(page.getByLabel('飞书群绑定列表').getByRole('link', { name: '配置群聊助手', exact: true })).toBeVisible();
    await page.evaluate(() => { document.activeElement?.blur(); scrollTo(0, 0); });
    await page.goto(f.h.admin + '/#/preferences'); await expect(page.getByRole('heading', { name: '身份与权限', exact: true })).toBeVisible();
    await expect(page.locator('#console-secondary-nav .project-nav [aria-current=page]')).toHaveText('身份与权限');
    const identityOverview = page.getByRole('region', { name: '飞书绑定概览' });
    await identityOverview.getByText('查看维护的群与绑定范围', { exact: true }).click();
    await expect(identityOverview).toContainText('项目讨论群');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('project tasks, independent conclusions and private assistant answers remain reachable from the conversation', async ({ page }) => {
  const f = await channelFixture();
  try {
    await repositoryAssistant(f, { project_tasks: 'create' });
    const chat = await boundGroup(f);
    f.modelState.respond = async (body, res) => {
      let message;
      if (body.messages[0].content.includes('You are now working on one of your own independent tasks')) message = { role: 'assistant', content: '文档核对结论：入口已列出。' };
      else {
        const done = body.messages.filter(m => m.role === 'tool').length;
        const steps = [['platform_call', { action: 'call', endpoint: 'own_tasks/start', arguments: { title: '核对入口文档', instruction: '整理入口文档并给出结论。' } }],
          ['platform_call', { action: 'call', endpoint: 'tasks/create', arguments: { repository: 'agent-test-zone/admin-fixture-101', request: '核对群助手页面入口并提交报告', contract: { goal: '核对页面入口', scope: ['static/channels.js'], criteria: ['记录实际入口'], endpoint: '提交报告' } } }]];
        message = done < steps.length ? { role: 'assistant', content: null, tool_calls: [{ id: 'step-' + done, type: 'function', function: { name: steps[done][0], arguments: JSON.stringify(steps[done][1]) } }] }
          : { role: 'assistant', content: '文档已核对，项目任务已创建。' };
      }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
    };
    const receipt = await post(f.h, f.id, inGroup('请先核对文档，再创建项目任务。', 'ou_bob'));
    expect((await finished(f.h, receipt.value.operation_id)).state).toBe('completed');
    await login(page, f, '#/conversations/' + chat.id);
    const related = page.getByLabel('会话派生任务'); await expect(related).toContainText('核对群助手页面入口'); await expect(related).toContainText('核对入口文档');
    await related.getByText('查看最近结论', { exact: true }).click(); await expect(related).toContainText('文档核对结论：入口已列出。');
    await related.getByRole('button', { name: '查看任务过程', exact: true }).click(); await expect(page.locator('#task-view')).toBeVisible(); await page.keyboard.press('Escape');
    scriptedModel(f, ['这是本人私聊的管理助手回答。']);
    const privateReceipt = await post(f.h, f.id, envelope('你好，请继续私聊。')); expect((await finished(f.h, privateReceipt.value.operation_id)).state).toBe('completed');
    const personal = (await channelGet(f.h.store, "SELECT id FROM channel_chats WHERE chat_type='p2p'"));
    await page.goto(f.h.admin + '/#/conversations/' + personal.id);
    await expect(page.getByLabel('消息与执行时间线').getByText('这是本人私聊的管理助手回答。', { exact: true })).toBeVisible();
  } finally { await f.close(); }
});

test('settings keep platform mutations in global settings and project administrators retain their settings', async ({ page }) => {
  const f = await channelFixture();
  try {
    await login(page, f, '#/projects/101/basic');
    await expect(page.getByRole('button', { name: '停用项目', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '删除项目', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    const password = testPassword(); await f.admin('/api/users', 'POST', { username: 'project-owner', password, repository_ids: ['101'] });
    await page.getByLabel('用户名', { exact: true }).fill('project-owner'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click(); await page.goto(f.h.admin + '/#/preferences');
    const prefs = page.locator('#console-sidebar [data-console-nav=preferences]');
    await expect(prefs).toHaveCount(1);
    await expect(prefs).toHaveAttribute('aria-current', 'page');
    // Both roles share left-rail entries; System Settings filters categories by capability.
    await expect(page.locator('#tabs [data-console-nav=efficiency]')).toHaveCount(0);
    await expect(page.locator('#tabs [data-console-nav=workbench]')).toBeVisible();
    await expect(page.locator('.console-settings-nav [data-console-nav=settings]')).toBeVisible();
    await switchConsoleProject(page, '101');
    await expect(page.locator('#tabs [data-console-nav=costs]')).toBeVisible();
    await page.evaluate(() => { location.hash = '#/projects/101/basic'; });
    await expect(page.getByLabel('基准分支', { exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: '删除项目', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '停用项目', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('project-danger-readonly')).toBeVisible();
    await expect(page.getByTestId('project-nav-admin')).toHaveCount(0);
    await page.goto(f.h.admin + '/#/projects/101/admin');
    await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
    await page.goto(f.h.admin + '/#/settings/projects/101'); await expect(page.locator('#settings-panel')).toBeHidden();
    await page.goto(f.h.admin + '/#/settings/work-computers'); await expect(page.getByTestId('settings-forbidden')).toBeVisible();
  } finally { await f.close(); }
});

test('conversation refresh reports stale data, clears revoked content and ignores a late response after navigation', async ({ page }) => {
  const f = await channelFixture();
  try {
    const chat = await boundGroup(f); await login(page, f, '#/conversations/' + chat.id);
    await expect(page.getByLabel('消息与执行时间线')).toContainText('Group discussion');
    await page.route('**/timeline?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture_unavailable' }) }));
    await page.getByRole('button', { name: '刷新会话', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '刷新失败' })).toContainText('旧记录');
    await expect(page.getByLabel('消息与执行时间线')).toContainText('Group discussion'); await page.unroute('**/timeline?*');
    let release; const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/timeline?*', async route => { await gate; await route.continue().catch(() => {}); });
    await page.getByRole('button', { name: '刷新会话', exact: true }).click();
    await page.goto(f.h.admin + '/#/preferences'); release(); await expect(page.getByRole('heading', { name: '身份与权限', exact: true })).toBeVisible();
    await expect(page.getByLabel('消息与执行时间线')).toHaveCount(0); await page.unroute('**/timeline?*');
    await page.goto(f.h.admin + '/#/conversations/' + chat.id); await expect(page.getByLabel('消息与执行时间线')).toContainText('Group discussion');
    await page.clock.install(); let revokedReads = 0;
    await page.route('**/timeline?*', route => { revokedReads++; return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'channel_history_forbidden' }) }); });
    // The 403 response removes the checkbox during its change handler; dispatch the click without waiting on the removed control.
    await page.getByLabel('自动刷新（5 秒）', { exact: true }).evaluate(control => control.click());
    await expect(page.getByRole('heading', { name: '会话访问已变化', exact: true })).toBeVisible();
    await expect(page.getByLabel('消息与执行时间线')).toHaveCount(0); await expect(page.getByLabel('会话派生任务')).toHaveCount(0);
    await page.clock.runFor(15000); expect(revokedReads).toBe(1);
  } finally { await f.close(); }
});


test('binding generation remains available while optional group metadata is slow and late metadata cannot replace another page', async ({ page }) => {
  const f = await channelFixture(); let release;
  try {
    await seed(f.h.store, "UPDATE external_identities SET status='revoked' WHERE principal_id=? AND provider='feishu'", f.principal);
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/channels/service-bindings', async route => { await gate; await route.continue().catch(() => {}); });
    await login(page, f, '#/identity/feishu');
    await expect(page.getByRole('button', { name: '生成绑定码', exact: true })).toBeVisible();
    await page.goto(f.h.admin + '/#/preferences'); release();
    await expect(page.getByRole('heading', { name: '身份与权限', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '生成绑定码', exact: true })).toHaveCount(0);
  } finally { release?.(); await f.close(); }
});


test('conversation workspace shows a running group progress message and lets its manager confirm stopping the answer', async ({ page }) => {
  const f = await channelFixture(undefined, store => ({ engine: new TaskEngine(store, { call: async () => ({ state: 'stopped' }) }) }));
  try {
    await repositoryAssistant(f); const chat = await boundGroup(f);
    f.modelState.respond = async (body, res) => {
      if (body.messages.some(m => m.role === 'tool')) return await new Promise(() => {});
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'progress', type: 'function', function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'feishu/send_message', arguments: { text: '正在核对项目证据，请稍等。' } }) } }] } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
    };
    await post(f.h, f.id, inGroup('请核对项目证据。', 'ou_bob'));
    await until(() => f.wire.sent.find(row => JSON.stringify(row.content).includes('正在核对项目证据')));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, f, '#/conversations/' + chat.id);
    const progress = page.getByRole('region', { name: '助手进展消息' });
    await expect(progress).toContainText('正在核对项目证据，请稍等。'); await expect(progress).toContainText('已发送至飞书');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: '停止回答', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '停止回答', exact: true }).click();
    await expect(page.locator('.channel-run .status')).toHaveText('已停止');
    await expect(progress).toContainText('正在核对项目证据，请稍等。');
    await expect(page.getByRole('button', { name: '停止回答', exact: true })).toHaveCount(0);
    await until(() => f.wire.sent.find(row => JSON.stringify(row.content).includes('已在控制台停止')));
    await page.getByText('查看执行过程', { exact: true }).click();
    await expect(page.locator('.channel-step').last()).toContainText('已停止');
  } finally { await f.close(); }
});


test('binding overview pairs private chats with their exact Feishu identity and removes only the revoked identity from current counts', async ({ page }) => {
  const f = await channelFixture();
  try {
    const first = await privateChat(f);
    await bindFixture(f.h, f.id, f.principal, 'ou_second');
    const second = await privateChat(f, 'ou_second', f.principal, 'oc_second');
    await login(page, f, '#/identity/feishu');
    const listRows = page.getByLabel('个人飞书绑定列表').getByRole('article', { name: '我的飞书账号' });
    await expect(listRows).toHaveCount(2);
    for (const row of await listRows.all()) await expect(row.getByRole('link', { name: '查看聊天记录', exact: true })).toHaveCount(1);
    expect(new Set(await listRows.getByRole('link', { name: '查看聊天记录', exact: true }).evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))))).toEqual(new Set(['#/conversations/' + first.id, '#/conversations/' + second.id]));
    await page.goto(f.h.admin + '/#/identity');
    const identityOverview = page.getByRole('region', { name: '飞书绑定概览' });
    const identities = identityOverview.locator('.feishu-bound-summary > .feishu-summary-row');
    await expect(identities).toHaveCount(2);
    for (const row of await identities.all()) await expect(row.getByRole('link', { name: '打开私聊会话', exact: true })).toHaveCount(1);
    expect(new Set(await identities.locator('a').evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))))).toEqual(new Set(['#/conversations/' + first.id, '#/conversations/' + second.id]));
    await seed(f.h.store, "UPDATE external_identities SET status='revoked' WHERE principal_id=? AND provider='feishu' AND external_actor='ou_second'", f.principal);
    await page.reload();
    await expect(identityOverview.locator('.feishu-metric')).toContainText(['已绑定身份1', '本人私聊1']);
    await expect(identityOverview).toContainText('另有 1 个历史会话');
    await expect(identityOverview.getByRole('link', { name: '打开私聊会话', exact: true })).toHaveAttribute('href', '#/conversations/' + first.id);
    await page.goto(f.h.admin + '/#/identity/feishu');
    await expect(page.getByLabel('个人飞书绑定列表').getByRole('article', { name: '我的飞书账号' })).toHaveCount(1);
    await expect(page.locator('#feishu-identity .feishu-history-fold > summary')).toHaveText('历史绑定记录（1）');
  } finally { await f.close(); }
});

for (const width of [1440, 390]) test(`regular conversations isolate super_admin & read-only group members while super_admin debugs platform-wide via #/settings/feishu/conversations at ${width}px`, async ({ page, browser }) => {
  const f = await channelFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await repositoryAssistant(f);
    const group = await boundGroup(f, ['101', '102']);
    scriptedModel(f, ['群聊助手已记录本群讨论。']);
    const groupReceipt = await post(f.h, f.id, inGroup('请同步一下群里的进展', 'ou_bob'));
    expect((await finished(f.h, groupReceipt.value.operation_id)).state).toBe('completed');

    // Member 1: private DM owner (bound via short code without a second ordinary message first, then sends a DM).
    const owner = await f.member('private-conversation-owner', { repository_ids: ['101'] });
    const issued = (await owner.client('/api/channels/bindings/issue', 'POST', { connector_id: f.id })).value;
    const bindReceipt = await post(f.h, f.id, envelope(issued.code, { sender: { sender_id: { open_id: 'ou_console_owner' } }, message: { chat_id: 'oc_console_owner' } }));
    expect((await finished(f.h, bindReceipt.value.operation_id)).state).toBe('completed');
    await seed(f.h.store, "UPDATE external_identities SET display_name='李明' WHERE principal_id=?", owner.id);
    // Immediately after short-code binding (before any second DM), owner already sees their DM in /api/channels/conversations.
    const immediateConvs = (await owner.client('/api/channels/conversations')).value.conversations;
    expect(immediateConvs.some(c => c.chat_id === 'oc_console_owner')).toBe(true);
    scriptedModel(f, [['send_message', { text: '正在核对私聊的问题。' }], '这是成员私聊中已经生成的完整回答。']);
    const receipt = await post(f.h, f.id, envelope('请核对我的项目问题', { sender: { sender_id: { open_id: 'ou_console_owner' } }, message: { chat_id: 'oc_console_owner' } }));
    expect((await finished(f.h, receipt.value.operation_id)).state).toBe('completed');
    const chat = (await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_console_owner'"));
    await seed(f.h.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE id=?', chat.id);
    await seed(f.h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', owner.id);

    // 1. Super_admin in regular #/conversations does NOT see another user's private chat (私聊 · 李明).
    await page.setViewportSize({ width, height: 1000 });
    await login(page, f, '#/conversations');
    await expect(page.getByLabel('可查看的飞书会话')).toContainText('项目讨论群');
    await expect(page.getByLabel('可查看的飞书会话')).not.toContainText('私聊 · 李明');

    // 2. Super_admin navigates to System Settings -> 飞书接入 -> 全局会话调试 and reads 李明's complete private history.
    await page.goto(f.h.admin + '/#/settings/feishu');
    await page.getByTestId('settings-tab-feishu-conversations').click();
    await expect(page).toHaveURL(/#\/settings\/feishu\/conversations$/);
    await expect(page.getByTestId('channel-admin-debug-banner')).toContainText('平台全局调试视角（仅超级管理员）');
    await page.getByLabel('全平台飞书会话').getByRole('link', { name: /私聊 · 李明/ }).click();
    await expect(page).toHaveURL(new RegExp(`#/settings/feishu/conversations/${chat.id}$`));
    const timeline = page.getByLabel('消息与执行时间线');
    await expect(timeline).toContainText('请核对我的项目问题');
    await expect(timeline).toContainText('这是成员私聊中已经生成的完整回答。');
    await expect(timeline).toContainText('正在核对私聊的问题。');
    await timeline.getByText('查看执行过程', { exact: true }).click();
    await expect(timeline.locator('.channel-step')).not.toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 3. Ordinary in-group member (ou_bob, read-only) views the group in #/conversations read-only and is blocked from #/settings/feishu/conversations.
    if (width === 1440) {
      const groupMember = await f.member('group-ro-e2e', { repository_ids: [] });
      const tenant101 = copyGet(f.h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
      expect((await f.admin('/api/identity/grants', 'POST', { principal_id: groupMember.id, tenant_id: tenant101, project_id: '101', capabilities: ['tasks.read'] })).status).toBe(201);
      await bindFixture(f.h, f.id, groupMember.id, 'ou_bob');
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const mp = await ctx.newPage();
      mp.on('pageerror', error => errors.push(error.message));
      try {
        await mp.goto(f.h.admin + '/#/conversations/' + group.id);
        await mp.getByLabel('用户名', { exact: true }).fill('group-ro-e2e');
        await mp.getByLabel('密码', { exact: true }).fill(groupMember.password);
        await mp.getByRole('button', { name: '登录', exact: true }).click();
        await expect(mp.getByTestId('channel-readonly-badge')).toBeVisible();
        await expect(mp.getByLabel('消息与执行时间线')).toContainText('请同步一下群里的进展');
        await expect(mp.getByRole('link', { name: '配置群聊助手', exact: true })).toHaveCount(0);
        await expect(mp.locator('.channel-schedules-details')).toBeHidden();
        await expect(mp.locator('.channel-event-subscriptions-details')).toBeHidden();
        await expect(mp.locator('.channel-retention-details')).toBeHidden();
        await mp.locator('.channel-sync-details summary').click();
        await expect(mp.getByRole('button', { name: '显式重新同步可见历史', exact: true })).toBeHidden();
        await mp.goto(f.h.admin + '/#/settings/feishu/conversations');
        await expect(mp.getByTestId('settings-forbidden')).toBeVisible();
      } finally { await ctx.close(); }

      // 4. When super_admin is no longer a Feishu member of the group, group binding links in #/identity/feishu and #/preferences
      // automatically route to #/settings/feishu/conversations/<groupId> (including ?section=schedules|subscriptions) instead of 403.
      f.wire.state.members = f.wire.state.members.filter(m => m.member_id !== 'ou_alice');
      const leftEvent = envelope('', { header: { event_type: 'im.chat.member.user.deleted_v1' } });
      leftEvent.event = { chat_id: group.chat_id, users: [{ user_id: { open_id: 'ou_alice' } }] };
      expect((await post(f.h, f.id, leftEvent)).status).toBe(200);
      await page.goto(f.h.admin + '/#/identity/feishu');
      const groupRow = page.getByRole('article', { name: '群聊助手绑定' }).first();
      await expect(groupRow.getByRole('link', { name: '查看聊天记录', exact: true })).toHaveAttribute('href', `#/settings/feishu/conversations/${group.id}`);
      await expect(groupRow.getByRole('link', { name: '定时任务', exact: true })).toHaveAttribute('href', `#/settings/feishu/conversations/${group.id}?section=schedules`);
      await expect(groupRow.getByRole('link', { name: '事件订阅', exact: true })).toHaveAttribute('href', `#/settings/feishu/conversations/${group.id}?section=subscriptions`);
      await groupRow.getByRole('link', { name: '定时任务', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`#/settings/feishu/conversations/${group.id}\\?section=schedules$`));
      await expect(page.getByTestId('channel-admin-debug-banner')).toBeVisible();
      await expect(page.locator('.channel-schedules-details')).toBeVisible();
      await page.goto(f.h.admin + '/#/preferences');
      const overview = page.getByRole('region', { name: '飞书绑定概览' });
      await overview.getByText('查看维护的群与绑定范围', { exact: true }).click();
      await expect(overview.getByRole('link', { name: '查看聊天记录', exact: true })).toHaveAttribute('href', `#/settings/feishu/conversations/${group.id}`);
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

for (const type of ['text', 'post']) test(`a mention-only ${type} message remains visible and gives the assistant its group name and preceding question`, async ({ page }) => {
  const f = await channelFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await repositoryAssistant(f);
    const question = inGroup(''); question.event.message.mentions = [];
    question.event.message.content = JSON.stringify({ text: '你可以创建 issue 吗？' });
    await post(f.h, f.id, question);
    const chat = (await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'"));
    expect((await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', {
      model_id: f.assistantModel.id, scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: 0
    })).status).toBe(200);
    // The scripted test driver: the fixture model answers in process (#1256).
    await scriptedGroup(f.h.store, chat.id);
    scriptedModel(f, [(done, input) => {
      expect(input.request).toBe('@LaunchPad-Test');
      expect(input.context.bot_identity.name).toBe('LaunchPad-Test');
      expect(input.context.current_message.is_direct_mention).toBe(true);
      expect(input.context.recent_messages.some(m => m.content === '你可以创建 issue 吗？')).toBe(true);
      return '我看到了你在 @LaunchPad-Test，刚才的问题是创建 Issue 的能力。';
    }]);
    const call = inGroup(''); call.event.message.message_type = type;
    call.event.message.content = JSON.stringify(type === 'text' ? { text: '@_user_1' } : { zh_cn: { content: [[{ tag: 'at', user_id: '@_user_1' }]] } });
    call.event.message.mentions[0].name = 'LaunchPad-Test';
    const receipt = await post(f.h, f.id, call); expect((await finished(f.h, receipt.value.operation_id)).state).toBe('completed');
    await login(page, f, '#/conversations/' + chat.id);
    const timeline = page.getByLabel('消息与执行时间线');
    await expect(timeline.getByText('@LaunchPad-Test', { exact: true })).toBeVisible();
    await expect(timeline).toContainText('你可以创建 issue 吗？');
    await timeline.getByText('本轮生成的回答', { exact: true }).click();
    await expect(timeline).toContainText('我看到了你在 @LaunchPad-Test');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('个人设置仅列出纯个人项，系统设置按能力过滤可见分类，目录文案与实际落点一致', async ({ page, browser }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(h.admin + '/#/identity');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const nav = page.getByRole('navigation', { name: '个人设置类别' });
    await expect(nav).toBeVisible();
    await expect(nav.locator('p')).toHaveCount(0);
    await expect(nav.locator(':scope > :not(a)')).toHaveCount(0);
    await expect(nav.getByRole('link')).toHaveText(['身份与权限', '我的 Skill', '个人代理与授权', '我的授权', '个人画像', '我的飞书', '个人助手记忆', 'Agent API 与令牌']);
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto(h.admin + '/#/identity');
    await expect(page.locator('#console-secondary-nav')).toBeHidden();
    const sectionPicker = page.locator('#console-section');
    await expect(sectionPicker).toBeVisible(); await expect(sectionPicker).toHaveAccessibleName('当前页面');
    await expect(sectionPicker.locator('option')).toHaveText(['身份与权限', '我的 Skill', '个人代理与授权', '我的授权', '个人画像', '我的飞书', '个人助手记忆', 'Agent API 与令牌']);
    await expect(sectionPicker.locator('optgroup')).toHaveCount(0);
    await expect(sectionPicker).not.toContainText('个人设置');
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(h.admin + '/#/identity');
    const identityEntry = nav.locator('a[href="#/identity"]');
    await expect(identityEntry).toHaveCount(1); await expect(identityEntry).toHaveText('身份与权限');
    await expect(page.locator('#console-sidebar a[href="#/preferences"]')).toHaveCount(0);
    // Project administrator opens unified System Settings -> 监控与存储 (#/settings/storage, legacy #/storage redirects).
    const memberPassword = testPassword(); await admin('/api/users', 'POST', { username: 'member', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });
    const context = await browser.newContext(), member = await context.newPage(); await member.goto(h.admin + '/#/storage');
    await member.getByLabel('用户名', { exact: true }).fill('member'); await member.getByLabel('密码', { exact: true }).fill(memberPassword);
    await member.getByRole('button', { name: '登录', exact: true }).click();
    await expect(member).toHaveURL(/#\/settings\/storage$/);
    await expect(member.locator('#settings-panel')).toBeVisible();
    const settingsNav = member.getByRole('navigation', { name: '系统设置类别' });
    await expect(settingsNav.getByRole('link', { name: '监控与存储', exact: true })).toHaveAttribute('aria-current', 'page');
    // Repository admins can manage Feishu apps for their organization and storage, while 公网接入 is super-admin-only.
    await expect(settingsNav.getByRole('link')).toHaveText(['飞书接入', '监控与存储']);
    await expect(member.locator('#settings-panel')).not.toContainText('模型、助手与算力');
    await member.setViewportSize({ width: 390, height: 844 });
    const memberPicker = member.locator('#console-section');
    await expect(memberPicker).toBeVisible(); await expect(memberPicker).toHaveValue('#/settings/storage');
    await expect(memberPicker).not.toContainText('模型、助手与算力');
    await context.close();
  } finally { await h.stop(); }
});

test.describe('channels-console-binding', () => {
  // #236 & #112: the console issues an 8-char short code for the chosen bot, and the page shows 已绑定 only after the
  // private-chat message carrying it has been accepted and read back from the server. Copying alone is never a success.
  test('the console issues an 8-char short code and only the server-confirmed binding is shown', async ({ page }) => {
    test.setTimeout(90000);
    const f = await channelFixture(), { h, admin, password, id } = f, errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const identities = () => copyGet(h.store, "SELECT count(*) n FROM external_identities WHERE external_actor='ou_console'").n;
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(h.admin + '/#/channels');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '飞书身份绑定' })).toBeVisible();
      await page.getByRole('button', { name: '创建个人绑定', exact: true }).click();
      await page.getByRole('button', { name: /^(生成绑定码|重新绑定)$/ }).first().click();
      const issued = page.locator('.channel-binding-console code').first();
      await expect(issued).toHaveText(/^(?:重新绑定 )?[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
      const previous = (await issued.textContent()).trim();
      await expect(page.getByText(/等待飞书中.*发送/, { exact: false })).toBeVisible();
      // The code is issued, not bound: copying it changes only the clipboard.
      expect(identities()).toBe(0);
      await page.getByRole('button', { name: '复制绑定码', exact: true }).first().click();
      // Copying only touches the clipboard; a blocked clipboard is reported as a failed copy, never as a binding.
      await expect(page.getByText(/已复制。复制只影响剪贴板|复制失败，请选中上面的文字手动复制。/)).toBeVisible();
      expect(identities()).toBe(0);
      // Asking for another code replaces the one on screen instead of stacking a second box, and the newer code wins.
      await page.getByRole('button', { name: /^(生成绑定码|重新绑定)$/ }).first().click();
      await expect(page.locator('.channel-binding-console')).toHaveCount(1);
      await expect(page.locator('.channel-binding-console code')).toHaveCount(1);
      await expect(page.locator('.channel-binding-console code')).not.toHaveText(previous, { timeout: 15000 });
      const command = (await page.locator('.channel-binding-console code').textContent()).trim();
      expect(command).not.toBe(previous);
      // The private-chat message carrying the console's 8-char code is the proof; one message binds.
      const sent = await post(h, id, envelope(command, { sender: { sender_id: { open_id: 'ou_console' } }, message: { chat_id: 'oc_console' } }));
      expect((await finished(h, sent.value.operation_id)).state).toBe('completed');
      expect(identities()).toBe(1);
      // Only after the server confirms does the page show the new binding, and it names the bound account.
      await expect(page.getByLabel('我的飞书账号', { exact: true }).filter({ hasText: '已绑定' })).toHaveCount(2, { timeout: 15000 });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByLabel('我的飞书账号', { exact: true }).filter({ hasText: '已绑定' })).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const first = page.getByLabel('我的飞书账号', { exact: true }).filter({ hasText: '已绑定' }).first();
      await first.scrollIntoViewIfNeeded();
      const bound = await first.evaluate(el => {
        const b = el.getBoundingClientRect(), hit = document.elementFromPoint(b.left + 8, b.top + b.height / 2);
        return { top: b.top, bottom: b.bottom, hit: !!hit && el.contains(hit), inside: b.top >= 0 && b.top <= innerHeight - 40 };
      });
      expect(bound.hit).toBe(true); expect(bound.inside).toBe(true);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('channels', () => {
  test('Feishu user scenarios show the same management operation in Web and refuse unproved binding and private group data', async ({ page }) => {
    test.setTimeout(90000);
    const f = await channelFixture(), { h, admin, password, wire, id } = f, errors = [];
    page.on('pageerror', e => errors.push(e.message));  try {
      await page.setViewportSize({ width: 1440, height: 1100 }); await page.goto(h.admin + '/#/channels');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '飞书身份绑定' })).toBeVisible();
      await expect(page).toHaveURL(/#\/identity\/feishu$/);
      await expect(page.getByRole('button', { name: '消息渠道', exact: true })).toHaveCount(0);
      await page.goto(h.admin + '/#/settings/feishu/' + id + '/2');
      await expect(page.getByLabel('HTTP 回调地址', { exact: true })).toBeVisible();
      const query = await post(h, id, envelope('看看 blocked 任务的进展')); const queried = await finished(h, query.value.operation_id);
      const changed = await post(h, id, envelope('修改 agent-test-zone/admin-fixture-101 项目的提示词')); const result = await finished(h, changed.value.operation_id);
      const operation = copyGet(h.store, "SELECT * FROM management_commands WHERE channel='im'"); expect(operation.state).toBe('succeeded');
      await until(() => wire.sent.some(s => JSON.stringify(s.content).includes('已执行')));
      await page.locator('.console-primary-nav').getByRole('link', { name: '助手', exact: true }).click();
      await switchConsoleProject(page, '');
      await page.locator(`.management-conversation[data-conversation-id="${result.conversation_id}"]`).click();
      const feed = page.getByRole('log', { name: '管理会话记录' });
      await expect(feed).toContainText(operation.id); await expect(feed).toContainText('操作 更新 AI 分派配置 · 已执行');
      const configured = (await admin('/api/management/query', 'POST', { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} })).value;
      expect(configured.manager.prompt.effective).toBe('Inspect evidence and cite the original logs.');
      const grantsBefore = copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n;
      const unproved = await post(h, id, envelope('绑定 2345-6789'));
      const unprovedResult = await finished(h, unproved.value.operation_id);
      expect(unprovedResult.error).toBe('binding_code_invalid'); expect(copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n).toBe(grantsBefore);
      await seed(h.store, "UPDATE installed_repositories SET private=1 WHERE repository_id='101'");
      // A group without a service role binding only learns how to bind one; it runs no management request.
      const group = await post(h, id, inGroup('/project 101 看看 blocked 任务')); const refused = await finished(h, group.value.operation_id);
      expect(refused.state).toBe('completed');
      await until(() => wire.sent.some(s => s.receive_id === 'oc_group' && JSON.stringify(s.content).includes('本群尚未绑定群聊助手')));
      const groupReplies = wire.sent.filter(s => s.receive_id === 'oc_group');
      expect(JSON.stringify(groupReplies)).not.toMatch(/Project computer is stopped|environment_not_ready|Inspect task facts/);
      await page.goto(h.admin + '/#/settings/feishu/' + id + '/4');
      await expect(page.getByRole('heading', { name: '连接健康与收发记录' })).toBeVisible();
      await expect(page.getByText('群聊的项目范围、权限、模型与提示词在「个人设置 → 我的飞书」中为每个群单独设置', { exact: false })).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const web = (await admin('/api/management/commands/' + operation.id)).value;
      expect(web.state).toBe('succeeded');
      expect(errors).toEqual([]);
    } finally { await f.close(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});

test('Feishu conversation event subscriptions support deep link, Event JSON Schema viewer, 7-day four-state script preview, CRUD and delivery history at desktop and phone widths', async ({ page }) => {
  const f = await channelFixture(), errors = [];
  page.on('pageerror', err => errors.push(err.message));
  try {
    await repositoryAssistant(f);
    const group = await boundGroup(f);
    const personal = await privateChat(f);
    const now = Date.now();
    // Seed 4 recent channel_event_feed events so the 7-day four-state dry-run exercises match, ignore, unknown, and error.
    await channelRun(
      f.h.store,
      `INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
       VALUES (?, '101', 'workflow_run.completed', 'wf:9001:1', ?, ?),
              (?, '101', 'workflow_run.completed', 'wf:9002:1', ?, ?),
              (?, '101', 'workflow_run.completed', 'wf:9003:1', ?, ?),
              (?, '101', 'workflow_run.completed', 'wf:9004:1', ?, ?)`,
      'e2e:wf:9001',
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        workflow_name: 'L3 E2E',
        workflow_path: '.github/workflows/l3-e2e.yml',
        workflow_run_name: 'L3 UI E2E Nightly',
        display_title: 'L3 UI E2E Nightly',
        branch: 'main',
        conclusion: 'failure',
        trigger_event: 'schedule',
        schedule_guard_fallback: true,
        bot_dispatched: false,
        title: 'L3 UI E2E Nightly',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9001',
      }),
      now - 3600_000,
      'e2e:wf:9002',
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        workflow_name: 'L3 E2E',
        workflow_path: '.github/workflows/l3-e2e.yml',
        workflow_run_name: 'L3 UI E2E Docs Only',
        display_title: 'L3 UI E2E Docs Only',
        branch: 'main',
        conclusion: 'failure',
        trigger_event: 'push',
        bot_dispatched: false,
        title: 'L3 UI E2E Docs Only',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9002',
      }),
      now - 2400_000,
      'e2e:wf:9003',
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        workflow_name: 'L3 E2E',
        workflow_path: '.github/workflows/l3-e2e.yml',
        workflow_run_name: 'L3 UI E2E Experimental',
        display_title: 'L3 UI E2E Experimental',
        branch: 'main',
        conclusion: 'failure',
        trigger_event: 'workflow_dispatch',
        bot_dispatched: false,
        title: 'L3 UI E2E Experimental',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9003',
      }),
      now - 1800_000,
      'e2e:wf:9004',
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        workflow_name: 'L3 E2E',
        workflow_path: '.github/workflows/l3-e2e.yml',
        workflow_run_name: 'L3 UI E2E CRASH_SAMPLE',
        display_title: 'L3 UI E2E CRASH_SAMPLE',
        branch: 'main',
        conclusion: 'failure',
        trigger_event: 'push',
        bot_dispatched: false,
        title: 'L3 UI E2E CRASH_SAMPLE',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9004',
      }),
      now - 900_000,
    );
    await f.h.store.pg.sql`UPDATE event_feed_cursors SET sequence = COALESCE((SELECT MAX(id) FROM channel_event_feed), 0) WHERE consumer_id = 'channel_event_subscriptions'`;
    await f.h.store.pg.sql`UPDATE channel_event_cursor SET sequence = COALESCE((SELECT MAX(id) FROM channel_event_feed), 0) WHERE id = 1`;

    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, f, '#/identity/feishu');
    // Both personal and group binding cards expose the 事件订阅 deep link.
    await expect(page.getByLabel('个人飞书绑定列表').getByRole('link', { name: '事件订阅', exact: true }))
      .toHaveAttribute('href', `#/conversations/${personal.id}?section=subscriptions`);
    const groupSubLink = page.getByLabel('飞书群绑定列表').getByRole('link', { name: '事件订阅', exact: true });
    await expect(groupSubLink).toHaveAttribute('href', `#/conversations/${group.id}?section=subscriptions`);
    await groupSubLink.click();

    await expect(page).toHaveURL(new RegExp(`#/conversations/${group.id}\\?section=subscriptions$`));
    const panel = page.locator('.channel-event-subscriptions-details');
    await expect(panel).toBeVisible();
    const form = panel.getByTestId('channel-event-subscription-form');
    await expect(form).toBeVisible();

    await form.getByLabel('订阅名称', { exact: true }).fill('L3 UI E2E 失败监控');
    const projectsField = form.getByTestId('event-sub-projects');
    await projectsField.getByLabel('agent-test-zone/admin-fixture-101', { exact: true }).check();
    const eventsField = form.getByTestId('event-sub-events');
    await eventsField.getByLabel('Actions 工作流完成（workflow_run.completed）', { exact: true }).check();
    await eventsField.getByLabel('平台任务需人工处理（task.needs_human）', { exact: true }).check();
    await form.getByLabel('助手处理提示词（强制只读唤醒）', { exact: true }).fill('汇总失败根因与已建 Issue/PR 链接；若仅为瞬时抖动则调用 stay_silent。');

    // Interactive Event JSON Schema viewer loads checked event schemas and refreshes when checking pull_request.opened.
    const schemaViewer = form.getByTestId('event-sub-schema-viewer');
    await schemaViewer.locator('> summary').click();
    await expect(schemaViewer).toContainText('helpers.glob');
    await expect(schemaViewer).toContainText('data.display_title');
    await expect(schemaViewer).toContainText('workflow_run.completed');
    await eventsField.getByLabel('PR 新建（pull_request.opened）', { exact: true }).check();
    await expect(schemaViewer).toContainText('pr.changed_files');
    await eventsField.getByLabel('PR 新建（pull_request.opened）', { exact: true }).uncheck();

    // Template insertion & byte counter work smoothly.
    await form.getByTestId('event-sub-insert-template-btn').click();
    await expect(form.getByTestId('event-sub-filter-script')).toHaveValue(/function filter\(event, helpers\)/);
    await expect(form.getByTestId('event-sub-script-bytes')).not.toHaveText(/^0 \/ 16384 B/);

    // Fill a four-state script that produces 1 match, 1 ignore, 1 unknown, and 1 error with line number.
    await form.getByLabel('筛选脚本（可选，QuickJS WASM 沙箱）', { exact: true }).fill([
      'function filter(event, helpers) {',
      '  const t = helpers.str(event.data.display_title);',
      '  if (t.includes("CRASH_SAMPLE")) throw new Error("simulated crash");',
      '  if (t.includes("Docs Only")) return { decision: "ignore", reason: "仅文档构建失败" };',
      '  if (t.includes("Nightly")) return { decision: "match", reason: "命中核心 L3 UI E2E 定时巡检失败", tags: ["l3", "nightly"] };',
      '  return { decision: "unknown", reason: "实验分支交助手确认" };',
      '}',
    ].join('\n'));

    const stage1 = form.getByTestId('event-sub-stage1-filters');
    await stage1.locator('> summary').click();
    await stage1.getByLabel('运行名称通配符（workflow_run_name）', { exact: true }).fill('L3 UI E2E*');
    await stage1.getByLabel('工作流/作业结论（逗号分隔）', { exact: true }).fill('failure');
    await stage1.getByLabel('排除 AI 任务自动派发的工作流运行（保留人工与定时巡检补跑）', { exact: true }).check();

    // Run 7-day dry-run preview (Stage 1 + QuickJS WASM four-state filter_script, 0 LLM cost).
    await form.getByTestId('event-sub-preview-btn').click();
    const preview = form.getByTestId('event-subscription-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('扫描近 7 天事件 4 条');
    await expect(preview).toContainText('基础过滤命中 4 条');
    await expect(preview).toContainText('筛选脚本评估 4 条（命中 1 / 忽略 1 / 未知 1 / 报错 1）');
    const countsGrid = preview.getByTestId('event-sub-preview-counts');
    await expect(countsGrid).toContainText('命中 (match)');
    await expect(countsGrid).toContainText('忽略 (ignore)');
    await expect(countsGrid).toContainText('未知交助手 (unknown)');
    await expect(countsGrid).toContainText('报错 (error)');
    await expect(preview).toContainText('命中核心 L3 UI E2E 定时巡检失败');
    await expect(preview).toContainText('#l3');
    await expect(preview).toContainText('第 3 行');
    await expect(preview.getByRole('link', { name: 'L3 UI E2E Nightly' })).toHaveAttribute(
      'href',
      'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9001',
    );

    // Save subscription and verify card + persisted database state.
    await form.getByTestId('event-sub-submit-btn').click();
    const card = panel.getByRole('article', { name: '事件订阅 L3 UI E2E 失败监控' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('生效中 · L3 UI E2E 失败监控');
    await expect(card).toContainText('只读唤醒');
    await expect(card).toContainText('筛选脚本');
    await expect(card).toContainText('运行名: L3 UI E2E*');
    await expect(card).toContainText('排除 AI 自身派发');

    const saved = await channelGet(f.h.store, 'SELECT id, kind, state, filter_script, write_policy, revision FROM channel_event_subscriptions WHERE chat_id=?', group.id);
    expect({ kind: saved.kind, state: saved.state, has_script: Boolean(saved.filter_script), write_policy: saved.write_policy, revision: Number(saved.revision) })
      .toEqual({ kind: 'group', state: 'active', has_script: true, write_policy: 'read_only', revision: 1 });

    // Seed delivery records (unknown with tags + error with line) and verify inline history drawer renders four-state badges cleanly.
    await channelRun(
      f.h.store,
      `INSERT INTO channel_event_deliveries
        (id, subscription_id, chat_id, project_id, event_type, dedup_key, event_payload, state, reason, script_decision, script_reason, script_tags, script_error_code, script_error_line, subscription_revision, deliver_after, attempts, day, created_at, updated_at)
       VALUES ('del_e2e_1', ?, ?, '101', 'workflow_run.completed', 'wf:9001:1', ?, 'delivered', 'script_unknown:待确认的新失败类型', 'unknown', '待确认的新失败类型', '["triage"]', NULL, NULL, 1, ?, 1, 20261219, ?, ?),
              ('del_e2e_2', ?, ?, '101', 'workflow_run.completed', 'wf:9004:1', ?, 'suppressed', 'script_error_circuit_open', 'error', 'Error: simulated crash', '[]', 'runtime_error', 3, 1, ?, 1, 20261219, ?, ?)`,
      saved.id,
      group.id,
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        title: 'L3 UI E2E Nightly',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9001',
      }),
      now - 1000,
      now - 1000,
      now - 1000,
      saved.id,
      group.id,
      JSON.stringify({
        repository: 'agent-test-zone/admin-fixture-101',
        title: 'L3 UI E2E CRASH_SAMPLE',
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/9004',
      }),
      now - 500,
      now - 500,
      now - 500,
    );
    await card.getByRole('button', { name: '投递记录', exact: true }).click();
    const history = card.getByTestId('event-subscription-history');
    await expect(history).toBeVisible();
    await expect(history).toContainText('已发送消息');
    await expect(history).toContainText('脚本未知（交助手）');
    await expect(history).toContainText('#triage');
    await expect(history).toContainText('脚本报错');
    await expect(history).toContainText('第 3 行');
    await expect(history).toContainText('脚本未知交助手：待确认的新失败类型');
    await expect(history.getByRole('link', { name: 'L3 UI E2E Nightly' })).toBeVisible();

    // Pause, edit, and verify layout has zero horizontal overflow at both desktop and phone widths.
    await card.getByRole('button', { name: '暂停', exact: true }).click();
    await expect(panel.getByRole('article', { name: '事件订阅 L3 UI E2E 失败监控' })).toContainText('已暂停 · L3 UI E2E 失败监控');
    expect((await channelGet(f.h.store, 'SELECT state, reason FROM channel_event_subscriptions WHERE id=?', saved.id))).toMatchObject({ state: 'paused', reason: 'user_paused' });

    await panel.getByRole('article', { name: '事件订阅 L3 UI E2E 失败监控' }).getByRole('button', { name: '编辑', exact: true }).click();
    await expect(form.getByLabel('订阅名称', { exact: true })).toHaveValue('L3 UI E2E 失败监控');
    await form.getByLabel('订阅名称', { exact: true }).fill('L3 UI E2E 监控（已更新）');
    await form.getByLabel('筛选脚本（可选，QuickJS WASM 沙箱）', { exact: true }).fill('');
    await form.getByLabel('保存后立即生效', { exact: true }).check();
    await form.getByTestId('event-sub-submit-btn').click();
    const updatedCard = panel.getByRole('article', { name: '事件订阅 L3 UI E2E 监控（已更新）' });
    await expect(updatedCard).toContainText('生效中 · L3 UI E2E 监控（已更新）');
    await expect(updatedCard).not.toContainText('筛选脚本');
    expect((await channelGet(f.h.store, 'SELECT filter_script FROM channel_event_subscriptions WHERE id=?', saved.id)).filter_script).toBeNull();

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }

    // Delete with confirmation dialog and verify soft-deleted DB state.
    await updatedCard.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(panel.getByRole('article', { name: '事件订阅 L3 UI E2E 监控（已更新）' })).toHaveCount(0);
    await expect(panel).toContainText('还没有事件订阅');
    expect((await channelGet(f.h.store, 'SELECT state FROM channel_event_subscriptions WHERE id=?', saved.id)).state).toBe('deleted');
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Feishu private chat console shows failure code and detail on turn card and execution steps without duplicating reply', async ({ page }) => {
  const f = await channelFixture();
  const assistants = f.service.management.service.assistants;
  const origTurn = assistants.turn.bind(assistants);
  assistants.turn = options => {
    const computer = origTurn(options);
    computer.sessionWorkspace = async () => {
      throw new TaskError('assistant_computer_disk_full', 'failed', '宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。');
    };
    return computer;
  };
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  try {
    const receipt = await post(f.h, f.id, envelope('帮我看下今天流水线状态'));
    expect((await finished(f.h, receipt.value.operation_id)).state).toBe('failed');
    await until(() => f.wire.sent.some(item => JSON.stringify(item.content).includes('系统设置 → 监控与存储')));
    const dmChat = await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_type='p2p'");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, f, '#/conversations/' + dmChat.id);

    const run = page.locator('.channel-run').first();
    await expect(run).toBeVisible();
    await expect(run).toContainText('宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。');
    await expect(run).toContainText('错误码：assistant_computer_disk_full');
    await expect(run).toContainText('原因：宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。');
    const bodyText = await run.innerText();
    expect(bodyText.split('系统设置 → 监控与存储').length - 1).toBe(1);

    await run.getByText('查看执行过程', { exact: true }).click();
    const steps = run.locator('.channel-step');
    await expect(steps).toHaveCount(2);
    await expect(steps.nth(0)).toContainText('开始执行');
    await expect(steps.nth(1)).toContainText('本轮失败');
    await expect(steps.nth(1)).toContainText('宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。');
    await expect(steps.nth(1)).toContainText('assistant_computer_disk_full');

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
