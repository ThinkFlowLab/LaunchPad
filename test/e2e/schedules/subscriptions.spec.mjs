import { test, expect } from '@playwright/test';
import { openSubscriptionAdvanced, scheduleButton } from '../helpers/open-schedule-folds.mjs';
import { rmSync } from 'node:fs';
import { channelFixture, privateChat, registerDestination } from '../../fixtures/channel-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { seed } from '../../fixtures/store.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
async function environment(register=true){let now=Date.now();const f=await channelFixture(undefined,{schedules:{automatic:false,clock:()=>now}});const chat=await privateChat(f);f.chat=chat;f.destination=register?await registerDestination(f.admin,chat):'chat:'+chat.id;await f.service.tick();f.query=async(op,args={})=>(await f.admin('/api/management/query','POST',{operation:op,target:{project_id:'101'},arguments:args})).value;
 f.command=async(op,args)=>{const {revision}=await f.query('list_subscriptions'),key=crypto.randomUUID();const r=await f.admin('/api/management/commands','POST',{operation:op,target:{project_id:'101'},arguments:args,expected_revision:revision,idempotency_key:key,source_conversation:'subscription-browser-fixture',source_message:key});expect(r.value.state).toBe('succeeded');return r.value.result;};return f;}
async function login(page,f,username='administrator',password=f.password){await page.goto(f.h.admin+'/#/projects/101/schedules');await page.getByLabel('用户名',{exact:true}).fill(username);await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await scheduleButton(page,'飞书通知').click();await expect(scheduleButton(page,'新建订阅')).toBeEnabled();}
async function keepPlan(page, name) {
 await scheduleButton(page,'定时任务').click();
 await scheduleButton(page,'新建计划').click();
 await page.getByLabel('计划名称',{exact:true}).fill(name);
 await page.keyboard.press('Escape');
 await scheduleButton(page,'飞书通知').click();
 await scheduleButton(page,'新建订阅').click();
}
async function resumePlan(page) {
 await scheduleButton(page,'定时任务').click();
 await scheduleButton(page,'继续编辑草稿').click();
}

const editor=page=>page.getByRole('region',{name:'事件订阅管理',exact:true});
const spec=(f,change={})=>({name:'Existing event watch',destination_id:f.destination,events:['task.failed'],projects:['101'],aggregate_ms:300000,timezone:'Asia/Shanghai',enabled:true,...change});
const close=async f=>{await f.close();rmSync(f.h.directory,{recursive:true,force:true});};
const subCount=async f=>Number((await f.h.store.pg.sql`SELECT count(*) AS n FROM channel_event_subscriptions WHERE state<>'deleted'`)[0].n);

test('events preview server time without creating work, then save, pause, resume and show a responsive editor',async({page})=>{const f=await environment(),errors=[];page.on('pageerror',e=>errors.push(e.message));try{
 await login(page,f);await scheduleButton(page,'新建订阅').click();await page.getByLabel('订阅名称',{exact:true}).fill('Incident window');await page.getByRole('checkbox',{name:'CI 失败',exact:true}).check();await page.getByRole('checkbox',{name:'CI 恢复',exact:true}).check();
 await page.getByRole('button',{name:'预览事件订阅时间',exact:true}).click();await expect(page.getByLabel('事件订阅时间预览',{exact:true})).toContainText('假设此刻收到一条事件');await expect(page.getByLabel('事件订阅时间预览',{exact:true})).toContainText('Asia/Shanghai');
 expect(await subCount(f)).toBe(0);expect(copyGet(f.h.store, 'select count(*) n from notification_outbox').n).toBe(0);
 await page.getByRole('button',{name:'保存事件订阅',exact:true}).click();await expect(editor(page).getByText('事件订阅已保存',{exact:true})).toBeVisible();const row=editor(page).getByRole('article',{name:'Incident window',exact:true});await expect(row).toContainText('CI 恢复');await expect(row).toContainText('直发通知 · 0 AI 成本');
 await row.locator('summary').click();await row.getByRole('button',{name:'暂停订阅',exact:true}).click();await expect(row).toContainText('已暂停');await row.locator('summary').click();await row.getByRole('button',{name:'恢复订阅',exact:true}).click();await expect(row).toContainText('订阅已启用');
 await scheduleButton(row,'编辑订阅').click();
 for(const width of [320,390,768,1024,1440,1920]){await page.setViewportSize({width,height:900});await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);const save=page.getByRole('button',{name:'保存事件订阅',exact:true});await save.scrollIntoViewIfNeeded();await expect.poll(()=>save.evaluate(node=>{const box=node.getBoundingClientRect();return node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));})).toBe(true);if([390,1440].includes(width)){await page.getByRole('button',{name:'预览事件订阅时间',exact:true}).click();await expect(page.getByLabel('事件订阅时间预览',{exact:true})).toContainText('假设此刻收到一条事件');if(width===390)await page.getByRole('form',{name:'事件订阅编辑',exact:true}).scrollIntoViewIfNeeded();else {await page.setViewportSize({width,height:1100});await editor(page).evaluate(node=>node.scrollIntoView({block:'start'}));}}}
 expect(errors).toEqual([]);expect(await subCount(f)).toBe(1);
 }finally{await close(f);}});

test('a lost subscription save reuses the original receipt key and preserves a separate plan draft',async({page})=>{const f=await environment(),keys=[];let lost=false;try{
 await login(page,f);await keepPlan(page,'keep the plan draft');await page.getByLabel('订阅名称',{exact:true}).fill('one logical subscription');
 await page.route('**/api/management/commands',async route=>{const body=route.request().postDataJSON();if(body.operation!=='notification.register'){await route.continue();return;}keys.push(body.idempotency_key);if(!lost){lost=true;await route.fetch();await route.abort('failed');}else await route.continue();});
 await page.getByRole('button',{name:'保存事件订阅',exact:true}).click();await expect(page.getByRole('button',{name:'核对同一次订阅操作',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'保存事件订阅',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'核对同一次订阅操作',exact:true}).click();await expect(editor(page).getByText('事件订阅已保存',{exact:true})).toBeVisible();await resumePlan(page);await expect(page.getByLabel('计划名称',{exact:true})).toHaveValue('keep the plan draft');expect(keys.length).toBe(2);expect(keys[0]).toBe(keys[1]);expect(await subCount(f)).toBe(1);
 }finally{await close(f);}});

test('a stale subscription version retains its draft and requires comparison before a new save',async({page})=>{const f=await environment();try{
 const saved=await f.command('notification.register',{subscription:spec(f)});await login(page,f);await editor(page).getByRole('article',{name:spec(f).name,exact:true}).getByRole('button',{name:'编辑订阅',exact:true}).click();await page.getByLabel('订阅名称',{exact:true}).fill('my retained draft');
 await f.command('subscription.update',{id:saved.subscription.id,revision:1,subscription:spec(f,{name:'server changed name'})});await page.getByRole('button',{name:'保存事件订阅',exact:true}).click();await page.getByRole('button',{name:'重新读取订阅并比较',exact:true}).click();
 await expect(page.getByLabel('订阅名称',{exact:true})).toHaveValue('my retained draft');await expect(editor(page).getByRole('alert').filter({hasText:'订阅版本或项目配置已变化'})).toContainText('server changed name');await expect(page.getByRole('button',{name:'保存事件订阅',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'比较后保留订阅草稿并采用当前版本',exact:true}).click();await page.getByRole('button',{name:'保留订阅草稿',exact:true}).click();await page.getByRole('button',{name:'保存事件订阅',exact:true}).click();await expect(editor(page).getByText('事件订阅已保存',{exact:true})).toBeVisible();const [updated]=await f.h.store.pg.sql`SELECT name, revision FROM channel_event_subscriptions WHERE id=${saved.subscription.id}`;expect(updated.name).toBe('my retained draft');expect(Number(updated.revision)).toBe(3);
 }finally{await close(f);}});

test('a project reader can inspect another identity subscription without editing it',async({page})=>{const f=await environment();try{
 await f.command('notification.register',{subscription:spec(f)});const observer=await f.member('subscription-viewer',{repository_ids:['101']});await login(page,f,'subscription-viewer',observer.password);const row=editor(page).getByRole('article',{name:spec(f).name,exact:true});await row.getByRole('button',{name:'查看订阅',exact:true}).click();await expect(page.getByLabel('订阅名称',{exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'保存事件订阅',exact:true})).toBeDisabled();await expect(row.locator('.schedule-more')).toHaveCount(0);await expect(editor(page)).toContainText('只读：这条订阅由其他身份创建');
 }finally{await close(f);}});

test('a stale time preview cannot overwrite edited inputs and an invalid destination preserves both drafts',async({page})=>{const f=await environment();let release;try{
 await login(page,f);await keepPlan(page,'plan survives destination refusal');await page.getByLabel('订阅名称',{exact:true}).fill('private destination draft');let entered;const seen=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 await page.route('**/api/management/query',async route=>{if(route.request().postDataJSON().operation!=='preview_subscription'){await route.continue();return;}const response=await route.fetch();entered();await gate;await route.fulfill({response});});await page.getByRole('button',{name:'预览事件订阅时间',exact:true}).click();await seen;await openSubscriptionAdvanced(page);await page.getByLabel('订阅时区',{exact:true}).fill('Europe/London');release();await page.unrouteAll({behavior:'wait'});await expect(page.getByLabel('事件订阅时间预览',{exact:true})).toContainText('草稿已修改');
 await seed(f.h.store, "update channel_outbox set state='blocked' where id=?",f.destination);await page.getByRole('button',{name:'预览事件订阅时间',exact:true}).click();await expect(editor(page).getByRole('alert')).toContainText('目的地或受众需要重新核验');await expect(page.getByLabel('订阅名称',{exact:true})).toHaveValue('private destination draft');await page.keyboard.press('Escape');await resumePlan(page);await expect(page.getByLabel('计划名称',{exact:true})).toHaveValue('plan survives destination refusal');expect(await subCount(f)).toBe(0);
 }finally{release?.();await close(f);}});

test('subscription list recovers from a failed read and rejects a late response after authority was withdrawn',async({page})=>{const f=await environment();let release;let mode='ok',held=false,entered;const seen=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});try{
 await f.command('notification.register',{subscription:spec(f)});await login(page,f);await page.route('**/api/management/query',async route=>{if(route.request().postDataJSON().operation!=='list_subscriptions'){await route.continue();return;}if(mode==='fail'){await route.fulfill({status:503,json:{error:'subscription_read_unavailable'}});return;}if(mode==='hold'&&!held){held=true;const response=await route.fetch();entered();await gate;await route.fulfill({response});return;}if(mode==='forbid'){await route.fulfill({status:403,json:{error:'authorization_changed'}});return;}await route.continue();});
 mode='fail';await page.getByRole('button',{name:'重新读取事件订阅',exact:true}).click();await expect(editor(page).getByRole('status').filter({hasText:'最新状态未知'})).toContainText('保留上次读取的 1 条');await expect(editor(page).getByRole('article')).toHaveCount(1);await expect(editor(page).locator('.schedule-more button').filter({hasText:'暂停订阅'})).toBeDisabled();await expect(editor(page).locator('.schedule-more button').filter({hasText:'解除订阅'})).toBeDisabled();await expect(scheduleButton(page,'新建订阅')).toBeDisabled();
 mode='ok';await page.getByRole('button',{name:'重新读取事件订阅',exact:true}).click();await expect(editor(page).getByRole('status').filter({hasText:'已读取 1 条'})).toBeVisible();await expect(editor(page).locator('.schedule-more button').filter({hasText:'暂停订阅'})).toBeEnabled();mode='hold';await page.getByRole('button',{name:'重新读取事件订阅',exact:true}).click();await seen;await expect(editor(page).locator('.schedule-more button').filter({hasText:'暂停订阅'})).toBeDisabled();await expect(scheduleButton(page,'新建订阅')).toBeDisabled();
 mode='forbid';await page.getByRole('button',{name:'刷新定时与通知',exact:true}).click();await expect(page.getByText('计划访问权限已失效，请按当前授权重新进入。',{exact:true})).toBeVisible();const late=page.waitForResponse(response=>response.request().postDataJSON()?.operation==='list_subscriptions'&&response.status()===201);release();await(await late).finished();await expect(page.getByLabel('订阅名称',{exact:true})).toHaveCount(0);await expect(page.getByLabel('计划名称',{exact:true})).toHaveCount(0);
 }finally{release?.();await close(f);}});

test('pagination and reopening a selected older subscription read its exact authorized record',async({page})=>{const f=await environment(),ids=[];try{
 const saved=await f.command('notification.register',{subscription:spec(f)});
 await f.h.store.pg.transaction(async sql => {
   for(let i=0;i<20;i++){
     const copyId='subscription-copy-'+i;
     const sealed=f.h.store.secrets.seal({prompt:''},'channel-event-sub:'+copyId);
     await sql`INSERT INTO channel_event_subscriptions
       (id,chat_id,kind,owner_id,created_by,name,delivery_mode,destination_id,prompt,filter_script,projects,events,filters,has_semantic_filter,
        timezone,aggregate_ms,cooldown_ms,quiet_start,quiet_end,quiet_policy,max_triggers_per_day,max_script_error_escalations_per_day,
        write_policy,state,reason,revision,conversation_id,last_triggered_at,created_at,updated_at)
       SELECT ${copyId},chat_id,kind,owner_id,created_by,${'Newer subscription '+i},delivery_mode,destination_id,${sealed},filter_script,projects,events,filters,has_semantic_filter,
         timezone,aggregate_ms,cooldown_ms,quiet_start,quiet_end,quiet_policy,max_triggers_per_day,max_script_error_escalations_per_day,
         write_policy,state,reason,revision,conversation_id,last_triggered_at,created_at+${i+1},updated_at
       FROM channel_event_subscriptions WHERE id=${saved.subscription.id}`;
   }
 });
 await page.route('**/api/management/query',async route=>{const body=route.request().postDataJSON();if(body.operation==='list_subscriptions'&&body.arguments.id)ids.push(body.arguments.id);await route.continue();});await login(page,f);await expect(editor(page).getByRole('article')).toHaveCount(20);await page.getByRole('button',{name:'加载更多订阅',exact:true}).click();await expect(editor(page).getByRole('article')).toHaveCount(21);await expect(page.getByRole('button',{name:'加载更多订阅',exact:true})).toBeHidden();
 await editor(page).getByRole('article',{name:spec(f).name,exact:true}).getByRole('button',{name:'编辑订阅',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('button',{name:'刷新定时与通知',exact:true}).click();await scheduleButton(page,'编辑订阅').last().click();await expect(page.getByLabel('订阅名称',{exact:true})).toHaveValue(spec(f).name);expect(ids).toContain(saved.subscription.id);
 }finally{await close(f);}});

test('a bound chat can be chosen directly and previewing it never registers or sends anything',async({page})=>{const f=await environment(false);try{
 await login(page,f);await scheduleButton(page,'新建订阅').click();await expect(page.getByLabel('订阅目的地',{exact:true})).toHaveValue(f.destination);await page.getByLabel('订阅名称',{exact:true}).fill('Direct bound chat');const count=async ()=>(await channelGet(f.h.store, "select count(*) n from channel_outbox where state='registered'")).n;expect((await count())).toBe(0);
 await page.getByRole('button',{name:'预览事件订阅时间',exact:true}).click();await expect(page.getByLabel('事件订阅时间预览',{exact:true})).toContainText('假设此刻收到一条事件');expect((await count())).toBe(0);expect(copyGet(f.h.store, 'select count(*) n from notification_outbox').n).toBe(0);
 await page.getByRole('button',{name:'保存事件订阅',exact:true}).click();await expect(editor(page).getByText('事件订阅已保存',{exact:true})).toBeVisible();expect((await count())).toBe(1);const [saved]=await f.h.store.pg.sql`SELECT destination_id FROM channel_event_subscriptions`;expect(saved.destination_id.startsWith('chat:')).toBe(false);await scheduleButton(page,'编辑订阅').click();await expect(page.getByLabel('订阅目的地',{exact:true})).toHaveValue(saved.destination_id);
 }finally{await close(f);}});

test('dual-view projection keeps project Feishu notifications and conversation event subscriptions on the same single record', async ({ page }) => {
 const f = await environment();
 const errors = [];
 page.on('pageerror', e => errors.push(e.message));
 try {
   await login(page, f);
   // 1. Create a direct_template subscription from Project View (#/projects/101/schedules -> 飞书通知).
   await scheduleButton(page, '新建订阅').click();
   await page.getByRole('button', { name: '使用失败时通知模板', exact: true }).click();
   await page.getByRole('button', { name: '保存事件订阅', exact: true }).click();
   const projectRow = editor(page).getByRole('article', { name: '失败时通知', exact: true });
   await expect(projectRow).toBeVisible();
   await expect(projectRow).toContainText('直发通知 · 0 AI 成本');

   // 2. Navigate via the 会话视图 link to #/conversations/:chatId?section=subscriptions and see the exact same record.
   await projectRow.getByRole('link', { name: '会话视图', exact: true }).click();
   await expect(page).toHaveURL(new RegExp(`#/conversations/${f.chat.id}\\?section=subscriptions$`));
   const convPanel = page.locator('.channel-event-subscriptions-details');
   const convCard = convPanel.getByRole('article', { name: '事件订阅 失败时通知' });
   await expect(convCard).toBeVisible();
   await expect(convCard).toContainText('直发通知 · 0 AI 成本');

   // 3. Create an assistant_readonly subscription in Conversation View and verify it immediately appears in Project View.
   const convForm = convPanel.getByTestId('channel-event-subscription-form');
   await convForm.getByRole('button', { name: '套用：关键 PR/CI 助手汇报', exact: true }).click();
   await convForm.getByTestId('event-sub-submit-btn').click();
   await expect(convPanel.getByRole('article', { name: '事件订阅 关键 PR/CI 助手汇报' })).toContainText('助手分析汇报');

   await page.goto(f.h.admin + '/#/projects/101/schedules');
   await scheduleButton(page, '飞书通知').click();
   await expect(editor(page).getByRole('article', { name: '失败时通知', exact: true })).toContainText('直发通知 · 0 AI 成本');
   await expect(editor(page).getByRole('article', { name: '关键 PR/CI 助手汇报', exact: true })).toContainText('助手分析汇报');
   expect(await subCount(f)).toBe(2);
   expect(errors).toEqual([]);
 } finally { await close(f); }
});

test('personal DM all_accessible + personal_filters quick template saves cleanly and projects read-only into project view', async ({ page }) => {
 const f = await environment();
 const errors = [];
 page.on('pageerror', e => errors.push(e.message));
 try {
   await seed(
     f.h.store,
     `INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at)
      VALUES(?,?,'github','github.com','github_oauth','','1001','admin-gh','active',?)`,
     crypto.randomUUID(),
     f.principal,
     Date.now(),
   );
   await login(page, f);
   await page.goto(`${f.h.admin}/#/conversations/${f.chat.id}?section=subscriptions`);
   const convPanel = page.locator('.channel-event-subscriptions-details');
   const convForm = convPanel.getByTestId('channel-event-subscription-form');
   await expect(convForm).toBeVisible();
   await expect(convForm.getByTestId('event-sub-project-scope')).toBeVisible();
   await expect(convForm.getByTestId('event-sub-personal-filters')).toContainText('@admin-gh');

   await convForm.getByRole('button', { name: '套用：全仓 GitHub @我与待检视直发提醒', exact: true }).click();
   await expect(convForm.getByTestId('event-sub-project-scope')).toHaveValue('all_accessible');
   await expect(convForm.getByTestId('event-sub-projects')).toBeHidden();
   await convForm.getByTestId('event-sub-submit-btn').click();

   const dmCard = convPanel.getByRole('article', { name: '事件订阅 全仓 GitHub @我与待检视提醒' });
   await expect(dmCard).toBeVisible();
   await expect(dmCard).toContainText('全部有权限项目');
   await expect(dmCard).toContainText('个人匹配：@我 · 请求我检视 · 排除本人操作');

   // Verify dual-view projection in Project View (#/projects/101/schedules) shows badge and opens read-only.
   await page.goto(f.h.admin + '/#/projects/101/schedules');
   await scheduleButton(page, '飞书通知').click();
   const projRow = editor(page).getByRole('article', { name: '全仓 GitHub @我与待检视提醒', exact: true });
   await expect(projRow).toBeVisible();
   await expect(projRow).toContainText('全部有权限项目');
   await expect(projRow).toContainText('个人筛选：@我 / 请求我检视');
   await projRow.getByRole('button', { name: '查看订阅', exact: true }).click();
   await expect(editor(page)).toContainText('只读：全部有权限项目订阅请在对应飞书会话视图中编辑');
   await expect(page.getByRole('button', { name: '保存事件订阅', exact: true })).toBeDisabled();
   expect(errors).toEqual([]);
 } finally { await close(f); }
});
