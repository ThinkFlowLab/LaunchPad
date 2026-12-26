import { test, expect } from '@playwright/test';
import { useSetupSession } from '../helpers/setup-session.mjs';
import { openScheduleTimeRules, openScheduleIdentity, scheduleButton, editPlan, planAction } from '../helpers/open-schedule-folds.mjs';
import { rmSync, writeFileSync } from 'node:fs';
import { randomId } from '../../../dist/core/security.js';
import { defaultLimits } from '../../../dist/schedules/types.js';
import { migrateDailyReports } from '../../../dist/schedules/migration.js';
import { channelFixture, privateChat, boundGroup, registerDestination } from '../../fixtures/channel-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

import { seed } from '../../fixtures/store.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
import { choose, expectChosen, segments } from '../helpers/segments.mjs';
async function environment({ privateDestination = false } = {}) {
  let now = Date.now(), worker;
  const f = await channelFixture(undefined, { schedules: { automatic: false, clock: () => now }, onSchedules: s => { worker = s; } });
  now = Date.now(); f.worker = worker; f.advance = ms => { now += ms; }; f.now = () => now;
  // A project scheduled task (manager.check) runs while its project is on (#1027).
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  // Keep a real destination for delivery, revocation and migration checks.
  if (privateDestination) {
    f.destination = await registerDestination(f.admin, await privateChat(f));
    await f.service.tick();
  }
  return f;
}
async function login(page, f, username, password = f.password) {
  if (!username) await useSetupSession(page, f.admin);
  await page.goto(f.h.admin + '/#/projects/101/schedules');
  if (username) {
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(scheduleButton(page, '新建计划')).toBeVisible();
}
const read = async (f, operation) => (await f.admin('/api/management/query', 'POST', { operation, target: { project_id: '101' }, arguments: {} })).value;
test('user previews and creates a timezone-aware project scheduled task, then explicitly runs and stops it; nothing goes to Feishu', async ({ page }) => {
  test.setTimeout(90000); const f = await environment({ privateDestination: true }), errors = [];
  page.on('pageerror', e => errors.push(e.message));  try {
    await page.setViewportSize({ width: 1440, height: 1100 }); await login(page, f, 'administrator'); await scheduleButton(page, '新建计划').click();
    // #1027: a project plan has no Feishu destination and one kind of work, written as what to do.
    await expect(page.getByLabel('计划目的地', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: '执行内容', exact: true })).toHaveCount(0);
    await page.getByLabel('计划名称', { exact: true }).fill('每日 Nightly 检查');
    await page.getByRole('textbox', { name: '要做什么', exact: true }).fill('检查 Nightly 的结果，指标变差就分析原因并提 Issue。');
    await openScheduleTimeRules(page);
    await page.getByLabel('计划时区', { exact: true }).fill('Asia/Shanghai'); await page.getByLabel('Cron 表达式', { exact: true }).fill('0 9 * * *');
    await page.getByRole('button', { name: '预览触发时间', exact: true }).click();
    await expect(page.getByLabel('计划预览')).toContainText('Asia/Shanghai'); await expect(page.getByLabel('计划预览')).toContainText('未来触发');
    await page.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedules`)[0].n).toBe(1);
    const plan = (await read(f, 'list_schedules')).schedules[0];
    expect([plan.spec.workflow, plan.spec.destination_id, plan.spec.parameters.instruction]).toEqual(['manager.check', undefined, '检查 Nightly 的结果，指标变差就分析原因并提 Issue。']);
    await planAction(page, plan.id, '立即运行一次');
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedule_occurrences`)[0].n).toBe(1); const sends = f.wire.sent.length; await f.worker.tick();
    const run = (await read(f, 'list_occurrences')).records[0];
    // The due task is handed to the project's Manager; its results stay in the project, never in a chat.
    expect(run.state).toBe('succeeded'); expect(JSON.parse(copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE type='schedule.due'").facts).instruction).toBe(plan.spec.parameters.instruction);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM notification_outbox').n).toBe(0); expect(f.wire.sent.length).toBe(sends);
    const store = f.h.store;
    const taskFor = occurrenceId => JSON.parse(copyGet(store, 'SELECT result FROM dispatch_events WHERE event_key=?', '101:schedule.due:' + occurrenceId).result).created[0];
    const manual = taskFor(run.id);
    await seed(store, "UPDATE tasks SET status='completed' WHERE id=?", manual);
    f.advance(copyGet(store, 'SELECT next_at FROM schedules WHERE id=?', plan.id).next_at - f.now());
    await f.worker.tick();
    const timed = taskFor(copyGet(store, "SELECT id FROM schedule_occurrences WHERE source='timer'").id);
    await seed(store, "UPDATE tasks SET status='completed' WHERE id=?", timed);

    await page.goto(f.h.admin + '/#/projects/101/overview');
    await page.getByRole('link', { name: '全部任务表 →', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/tasks$/);
    const badge = page.getByRole('button', { name: /^定时触发/ });
    const manualRow = page.locator(`.workbench-task-row[data-task-id="${manual}"]`);
    const timedRow = page.locator(`.workbench-task-row[data-task-id="${timed}"]`);
    await expect(manualRow).toBeVisible();
    await expect(badge).toHaveAttribute('aria-pressed', 'false');
    await expect(badge.locator('strong')).toHaveText('1');
    await page.locator('[data-task-group="queued"]').click();
    await expect(badge.locator('strong')).toHaveText('0');
    await page.locator('[data-task-group="all"]').click();
    await expect(badge.locator('strong')).toHaveText('1');
    await badge.press('Enter');
    await expect(badge).toHaveAttribute('aria-pressed', 'true');
    await expect(timedRow).toBeVisible();
    await expect(badge.locator('strong')).toHaveText('1');
    await expect(manualRow).toHaveCount(0);
    await expect(page.locator('[data-task-group="completed"] strong')).toHaveText('1');
    await expect(page.locator('[data-workbench-view="tasks"] .workbench-tab-count')).toHaveText('3');

    const search = page.getByRole('searchbox', { name: '搜索任务' });
    await search.fill('No matching task');
    await expect(badge.locator('strong')).toHaveText('0');
    await search.fill('Nightly');
    await expect(page).toHaveURL(/trigger=scheduled&q=Nightly$/);
    await expect(badge.locator('strong')).toHaveText('1');
    await page.locator('[data-task-group="completed"]').click();
    await expect(page).toHaveURL(/overview\/completed\?trigger=scheduled&q=Nightly$/);
    await timedRow.locator('[data-attention-task]').click();
    await expect(page).toHaveURL(new RegExp(`/#/tasks/${timed}$`));
    await page.locator('#task-back-link').click();
    await expect(page).toHaveURL(/overview\/completed\?trigger=scheduled&q=Nightly$/);
    await expect(search).toHaveValue('Nightly');
    await expect(timedRow.locator('[data-attention-task]')).toBeFocused();
    await page.setViewportSize({ width: 390, height: 640 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await badge.click();
    await expect(badge).toHaveAttribute('aria-pressed', 'false');
    await expect(manualRow).toBeVisible();

    await page.goto(f.h.admin + '/#/projects/101/schedules');
    await planAction(page, plan.id, '暂停计划');
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT state FROM schedules`)[0].state).toBe('paused');
    await page.setViewportSize({ width: 390, height: 844 });
    const filter = page.getByRole('combobox', { name:'按状态筛选' });
    await expect(page.locator('.schedule-row .schedule-state')).toHaveText('已暂停');
    await filter.selectOption('active');
    await expect(page.locator('.schedule-row')).toBeHidden();
    await filter.selectOption('paused');
    await editPlan(page, plan.id);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
test('user personal schedule pauses after revocation and its queued run never starts', async ({ page }) => {
  test.setTimeout(90000); const f = await environment({ privateDestination: true });  try {
    // The same human can own a personal schedule and later lose their project authorization.
    await login(page, f); await scheduleButton(page, '新建计划').click(); await page.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedules`)[0].n).toBe(1);
    const plan = (await read(f, 'list_schedules')).schedules[0];
    await planAction(page, plan.id, '立即运行一次');
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedule_occurrences`)[0].n).toBe(1); const before = f.wire.sent.length;
    await seed(f.h.store, 'UPDATE users SET active=0 WHERE id=?', f.principal); await f.worker.tick();
    const schedule = copyGet(f.h.store, 'SELECT id,state,reason FROM schedules'), occurrence = copyGet(f.h.store, 'SELECT id,state,reason FROM schedule_occurrences');
    expect(schedule.state).toBe('paused'); expect(occurrence.state).toBe('blocked'); expect(f.wire.sent.length).toBe(before);
    expect(copyGet(f.h.store, "SELECT count(*) n FROM dispatch_events WHERE type='schedule.due'").n).toBe(0);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
test('a group destination of an event subscription stops at preview and before delivery once its binding no longer reaches the project', async ({ page }) => {
  test.setTimeout(90000); const f = await environment({ privateDestination: true });  try {
    const chat = await boundGroup(f, ['101']), groupDestination = await registerDestination(f.admin, chat); await f.service.tick();
    await login(page, f); await scheduleButton(page, '飞书通知').click(); await scheduleButton(page, '新建订阅').click(); const editor = page.getByRole('region', { name: '事件订阅管理', exact: true });
    await page.getByLabel('订阅目的地', { exact: true }).selectOption(groupDestination); await page.getByLabel('订阅名称', { exact: true }).fill('群里的失败通知');
    await page.getByRole('button', { name: '保存事件订阅', exact: true }).click(); await expect(editor.getByText('事件订阅已保存', { exact: true })).toBeVisible();
    expect((await f.h.store.pg.sql`SELECT destination_id, delivery_mode FROM channel_event_subscriptions`)[0]).toMatchObject({ destination_id: groupDestination, delivery_mode: 'direct_template' });
    await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key,project_id,event_type,dedup_key,incident,payload,created_at) VALUES('browser-group-failure','101','task.failed','browser-group-failure','task:browser-group-failure',${JSON.stringify({ task_id: 'browser-group-failure', status: 'failed' })},${f.now()})`;
    await f.worker.fanout(); expect(copyGet(f.h.store, 'SELECT state FROM notification_outbox').state).toBe('pending');
    const binding = (await channelGet(f.h.store, 'SELECT revision FROM channel_service_bindings'));
    expect((await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', { scope: { kind: 'repositories', repositories: ['102'] }, enabled: true, expected_revision: binding.revision })).status).toBe(200);
    await editor.getByRole('article', { name: '群里的失败通知', exact: true }).getByRole('button', { name: '编辑订阅', exact: true }).click();
    await page.getByRole('button', { name: '预览事件订阅时间', exact: true }).click();
    await expect(editor.getByRole('alert')).toContainText('目的地或受众需要重新核验');
    // The editor's default five-minute aggregation window has passed: the queued notification is checked before sending.
    const before = f.wire.sent.length; f.advance(300000); await f.worker.tick(); const delivery = copyGet(f.h.store, 'SELECT id,state,last_error FROM notification_outbox');
    expect(delivery.state).toBe('blocked'); expect(f.wire.sent.length).toBe(before);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('an administrator previews and saves a maintainer handover after the project owner leaves', async ({ page }) => {
  test.setTimeout(90000); const f = await environment();
  try {
    const successor = await f.member('handover-admin-browser', { role: 'super_admin' }), maintainer = await f.member('handover-maintainer-browser', { repository_ids: ['101'] });
    const service = randomId(), capabilities = JSON.stringify(['tasks.read', 'schedules.manage', 'tasks.write']);
    await seed(f.h.store, "INSERT INTO principals(id,kind,project_id,tenant_id,maintenance) VALUES(?,'service','101','github.com:10','project maintainers')", service);
    await seed(f.h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at)
      VALUES(?,?,'github.com:10','101','project','service',?,'explicit_delegation',?,'schedule','fixture approval',?)`, randomId(), service, capabilities, f.principal, Date.now());
    await login(page, f); await scheduleButton(page, '新建计划').click(); await openScheduleIdentity(page); await choose(segments(page, '执行身份类型'), 'project');
    await page.getByLabel('项目服务身份', { exact: true }).selectOption(service); await page.getByLabel('项目维护人', { exact: true }).selectOption(f.principal);
    await page.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedules`)[0].n).toBe(1); const original = (await read(f, 'list_schedules')).schedules[0];
    expect((await successor.client('/api/users/' + f.principal, 'PATCH', { active: false })).status).toBe(200); await f.worker.tick();
    expect(copyGet(f.h.store, 'SELECT state FROM schedules').state).toBe('paused');
    await page.context().clearCookies(); await page.reload(); await login(page, f, 'handover-admin-browser', successor.password);
    await editPlan(page, original.id); await openScheduleIdentity(page); await page.getByLabel('项目维护人', { exact: true }).selectOption(maintainer.id);
    await page.getByRole('button', { name: '预览触发时间', exact: true }).click(); await expect(page.getByLabel('计划预览')).toContainText('Asia/Shanghai');
    await page.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT maintainer_id FROM schedules`)[0].maintainer_id).toBe(maintainer.id);
    const saved = copyGet(f.h.store, 'SELECT * FROM schedules'); expect(saved.owner_id).toBe(original.owner_id); expect(saved.creator_id).toBe(original.creator_id); expect(saved.actor_id).toBe(service);
    expect(JSON.parse(saved.grant_snapshot).capabilities).toEqual(original.grant_snapshot.capabilities);
    expect(copyGet(f.h.store, 'SELECT capabilities FROM scoped_grants WHERE principal_id=?', service).capabilities).toBe(capabilities);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('a lost schedule write is reconciled with its original key and creates only one plan',async({page})=>{
 const f=await environment(),keys=[];let lost=false;
 try{
  await login(page,f); await scheduleButton(page, '新建计划').click();await page.route('**/api/management/commands',async route=>{
   const body=route.request().postDataJSON();if(body.operation!=='schedule.register'){await route.continue();return;}
   keys.push(body.idempotency_key);if(!lost){lost=true;await route.fetch();await route.abort('failed');}else await route.continue();
  });
  await page.getByLabel('计划名称',{exact:true}).fill('one logical plan');await page.getByRole('button',{name:'保存计划',exact:true}).click();await expect(page.getByRole('button',{name:'核对同一次计划操作',exact:true})).toBeVisible();await expect(page.getByLabel('计划名称',{exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'核对同一次计划操作',exact:true}).click();await expect(page.getByRole('region',{name:'项目定时任务列表'})).toContainText('one logical plan');expect(copyGet(f.h.store, 'select count(*) n from schedules').n).toBe(1);expect(keys.length).toBe(2);expect(keys[1]).toBe(keys[0]);
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('a delayed preview cannot replace the current timezone or an edited form',async({page})=>{
 const f=await environment();let release;
 try{
  await login(page,f); await scheduleButton(page, '新建计划').click();let entered;const seen=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/management/query',async route=>{
   const body=route.request().postDataJSON();if(body.operation==='preview_schedule'&&body.arguments.plan.timezone==='Pacific/Auckland'){const response=await route.fetch();entered();await gate;await route.fulfill({response});}else await route.continue();
  });
  await openScheduleTimeRules(page);
  await page.getByLabel('计划时区',{exact:true}).fill('Pacific/Auckland');await page.getByRole('button',{name:'预览触发时间',exact:true}).click();await seen;await page.getByLabel('计划时区',{exact:true}).fill('UTC');await page.getByRole('button',{name:'预览触发时间',exact:true}).click();await expect(page.getByLabel('计划预览')).toContainText('时区：UTC');
  const finished=page.waitForEvent('requestfinished',request=>request.url().endsWith('/query')&&request.postData()?.includes('Pacific/Auckland'));release();await finished;await page.evaluate(()=>new Promise(requestAnimationFrame));await expect(page.getByLabel('计划预览')).toContainText('时区：UTC');await expect(page.getByLabel('计划预览')).not.toContainText('Auckland');expect(copyGet(f.h.store, 'select count(*) n from schedules').n).toBe(0);
 }finally{release?.();await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('schedule tabs, compact lists and the keyboard-accessible editor fit six widths',async({page})=>{
 const f=await environment(),errors=[];page.on('pageerror',error=>errors.push(error.message));
 try{
  await login(page,f);
  const tabs=page.getByRole('navigation',{name:'定时与通知分类'});
  await expect(tabs.getByRole('button')).toHaveText(['定时任务','飞书通知']);
  for(const width of [320,390,768,1024,1440,1920]){
   await page.setViewportSize({width,height:1000});
   await expect(page.getByRole('region',{name:'项目定时任务列表'})).toBeVisible();
   await expect(page.getByLabel('计划名称',{exact:true})).toBeHidden();
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),String(width)).toBe(true);
   await scheduleButton(page, '新建计划').press('Enter');
   const dialog=page.getByRole('dialog',{name:'新建计划'});
   await expect(dialog).toBeVisible();
   await expect(scheduleButton(dialog,'预览触发时间')).toBeInViewport();
   await expect(segments(dialog, '执行身份类型')).toBeHidden();
   expect(await dialog.locator('.schedule-drawer-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
   await page.keyboard.press('Escape');
   await expect(scheduleButton(page,'新建计划')).toBeFocused();
  }
  expect(errors).toEqual([]);expect(copyGet(f.h.store, 'select count(*) n from schedules').n).toBe(0);
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('a schedule version conflict retains the draft and requires comparison before saving against the new version',async({page})=>{
 const f=await environment();
 try{
  await login(page,f); await scheduleButton(page, '新建计划').click();await page.getByRole('button',{name:'保存计划',exact:true}).click();await expect.poll(async () => (await f.h.store.pg.sql`select count(*)::int n from schedules`)[0].n).toBe(1);
  const before=await read(f,'list_schedules'),plan=before.schedules[0];await editPlan(page, plan.id);await page.getByLabel('计划名称',{exact:true}).fill('my preserved draft');
  const key=randomId(),receipt=await f.admin('/api/management/commands','POST',{operation:'schedule.update',target:{project_id:'101'},arguments:{id:plan.id,revision:plan.revision,plan:{...plan.spec,name:'another maintainer'}},expected_revision:before.revision,idempotency_key:key,source_conversation:'fixture',source_message:key});expect(receipt.value.state).toBe('succeeded');
  await page.getByRole('button',{name:'保存计划',exact:true}).click();await expect(page.getByLabel('计划名称',{exact:true})).toHaveValue('my preserved draft');await expect(page.getByRole('button',{name:'保存计划',exact:true})).toBeDisabled();
  const editor = page.getByRole('dialog', { name: '编辑计划' });
  await scheduleButton(editor, '刷新定时与通知').click();
  await expect(editor.locator('.schedule-conflict')).toContainText('another maintainer');
  await expect(editor.getByLabel('计划名称',{exact:true})).toHaveValue('my preserved draft');
  await scheduleButton(editor, '比较后保留草稿并采用当前版本').click();
  await scheduleButton(page, '保留草稿').click();
  await scheduleButton(editor, '保存计划').click();
  await expect.poll(async()=>(await read(f,'list_schedules')).schedules[0].spec.name).toBe('my preserved draft');

  // A refresh with the draft closed must also require comparison, even before a stale save.
  await editPlan(page, plan.id);
  await editor.getByLabel('计划名称', {exact:true}).fill('unsaved on refresh');
  await scheduleButton(editor, '关闭').click();
  const current = await read(f, 'list_schedules');
  const saved = current.schedules[0];
  const updateKey = randomId();
  const update = await f.admin('/api/management/commands', 'POST', {
    operation: 'schedule.update', target: {project_id:'101'},
    arguments: {id:saved.id, revision:saved.revision, plan:{...saved.spec, name:'new server name'}},
    expected_revision:current.revision, idempotency_key:updateKey, source_conversation:'fixture', source_message:updateKey,
  });
  expect(update.value.state).toBe('succeeded');
  await scheduleButton(page, '刷新定时与通知').click();
  await expect(page.getByRole('article', {name:'new server name'})).toBeVisible();
  await scheduleButton(page, '继续编辑草稿').click();
  await expect(editor.locator('.schedule-conflict')).toContainText('new server name');
  await expect(editor.getByLabel('计划名称',{exact:true})).toHaveValue('unsaved on refresh');
  await expect(scheduleButton(editor, '保存计划')).toBeDisabled();
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('a failed initial schedule read reports unknown state and recovers without creating work',async({page})=>{
 const f=await environment();let fail=true;
 try{
  await page.route('**/api/management/query',async route=>{if(fail&&route.request().postDataJSON().operation==='list_schedules')await route.fulfill({status:503,json:{error:'fixture_schedule_read_down'}});else await route.continue();});
  await page.goto(f.h.admin+'/#/projects/101/schedules');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(f.password);await page.getByRole('button',{name:'登录',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'数量及状态未知'})).toBeVisible();await expect(page.getByRole('button',{name:'保存计划',exact:true})).toHaveCount(0);fail=false;await page.getByRole('button',{name:'重新读取计划上下文',exact:true}).click();await scheduleButton(page, '新建计划').click();await expect(page.getByRole('button',{name:'保存计划',exact:true})).toBeVisible();expect(copyGet(f.h.store, 'select count(*) n from schedules').n).toBe(0);
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('running a saved plan preserves an unrelated unsaved edit in its form',async({page})=>{
 const f=await environment();
 try{
  await login(page,f); await scheduleButton(page, '新建计划').click();await page.getByRole('button',{name:'保存计划',exact:true}).click();await expect.poll(async () => (await f.h.store.pg.sql`select count(*)::int n from schedules`)[0].n).toBe(1);
  const plan=(await read(f,'list_schedules')).schedules[0];await editPlan(page, plan.id);await page.getByLabel('计划名称',{exact:true}).fill('keep this unsaved name');
  await scheduleButton(page, '关闭').click(); await planAction(page, plan.id, '立即运行一次');await expect.poll(async () => (await f.h.store.pg.sql`select count(*)::int n from schedule_occurrences`)[0].n).toBe(1);
  await scheduleButton(page, '继续编辑草稿').click(); await expect(page.getByLabel('计划名称',{exact:true})).toHaveValue('keep this unsaved name');expect((await read(f,'list_schedules')).schedules[0].spec.name).toBe(plan.spec.name);
  await scheduleButton(page, '关闭').click(); await scheduleButton(page, '新建计划').click();await expect(page.getByRole('dialog')).toContainText('未保存修改');await page.getByRole('dialog').getByRole('button',{name:'取消',exact:true}).click();await scheduleButton(page, '继续编辑草稿').click();await expect(page.getByLabel('计划名称',{exact:true})).toHaveValue('keep this unsaved name');
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

test('common time presets and instructions persist; a stored plan of a workflow nothing handles is listed but cannot be edited or saved',async({page})=>{
 const f=await environment();
 try{
  await login(page,f); await scheduleButton(page, '新建计划').click();await page.getByRole('textbox',{name:'要做什么',exact:true}).fill('Inspect blocked work without changing its scope');await choose(segments(page, '常用触发时间'), '0 18 * * *');
  await page.getByRole('button',{name:'保存计划',exact:true}).click();await expect.poll(async () => (await f.h.store.pg.sql`select count(*)::int n from schedules`)[0].n).toBe(1);let plan=(await read(f,'list_schedules')).schedules[0];expect(plan.spec.workflow).toBe('manager.check');expect(plan.spec.cron).toBe('0 18 * * *');expect(plan.spec.parameters.instruction).toBe('Inspect blocked work without changing its scope');expect(plan.spec.parameters.file_issues).toBeUndefined();expect(copyGet(f.h.store, 'select count(*) n from schedule_occurrences').n).toBe(0);
  await editPlan(page, plan.id);await expect(page.getByRole('textbox',{name:'要做什么',exact:true})).toHaveValue(plan.spec.parameters.instruction);
  // #1027: only the project scheduled task can be saved; a release plan is refused on the server.
  const {revision}=await read(f,'list_schedules'),key=randomId(),refused=await f.admin('/api/management/commands','POST',{operation:'schedule.register',target:{project_id:'101'},arguments:{plan:{...plan.spec,workflow:'release.scheduled'}},expected_revision:revision,idempotency_key:key,source_conversation:'fixture',source_message:key});
  expect(refused.value.result?.error??refused.value.error).toBe('schedule_workflow_unsupported');
  // A plan an older version saved for such a workflow stays listed, without an edit entry.
  await scheduleButton(page, '关闭').click();
  await seed(f.h.store, 'update schedules set spec=json_set(spec,\'$.workflow\',\'release.scheduled\') where id=?',plan.id);await page.getByRole('button',{name:'刷新定时与通知',exact:true}).click();
  await expect(page.getByRole('region',{name:'项目定时任务列表'})).toContainText('release.scheduled（不支持）');await expect(page.locator('.schedule-row .schedule-more')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'编辑计划：'+plan.spec.name,exact:true})).toHaveCount(0);
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});


test('a missing schedules capability is explained as missing authority rather than expired project access',async({page})=>{
 const f=await environment();
 try{
  await login(page,f);
  await page.route('**/api/management/query',async route=>{if(route.request().postDataJSON().operation==='list_schedules')await route.fulfill({status:403,json:{error:'capability_forbidden'}});else await route.continue();});
  await page.getByRole('button',{name:'刷新定时与通知',exact:true}).click();
  await expect(page.getByText('当前账号没有计划管理权限，请联系项目管理员核对授权。',{exact:true})).toBeVisible();
  await expect(page.getByText('计划访问权限已失效，请按当前授权重新进入。',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'保存计划',exact:true})).toHaveCount(0);
  expect(copyGet(f.h.store, 'select count(*) n from schedules').n).toBe(0);
 }finally{await f.close();rmSync(f.h.directory,{recursive:true,force:true});}
});

for (const surface of ['management', 'project']) {
  test(`mobile ${surface} editor saves on the first press while an input is focused, then follows the plan to its run`, async ({ page }) => {
    test.setTimeout(90000);
    const f = await environment(), errors = [], commands = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.url().endsWith('/api/management/commands')) commands.push(request.postDataJSON().operation);
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      if (surface === 'management') await login(page, f);
      else {
        await page.goto(f.h.admin + '/#/projects/101/schedules');
        await page.getByLabel('用户名', { exact: true }).fill('administrator');
        await page.getByLabel('密码', { exact: true }).fill(f.password);
        await page.getByRole('button', { name: '登录', exact: true }).click();
      }
      await scheduleButton(page,'新建计划').click();
      await page.getByLabel('计划名称', { exact: true }).fill('Mobile delivery');
      await openScheduleTimeRules(page);
      await page.getByLabel('计划时区', { exact: true }).fill('America/Argentina/Buenos_Aires');
      await page.getByRole('button', { name: '预览触发时间', exact: true }).click();
      await expect(page.getByLabel('计划预览')).toContainText('America/Argentina/Buenos_Aires');
      await expect(page.getByLabel('计划预览')).toContainText('未来触发');
      await page.getByRole('button', { name: '保存计划', exact: true }).click();
      await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedules`)[0].n).toBe(1);
      const plan = (await read(f, 'list_schedules')).schedules[0];
      await editPlan(page, plan.id);
      // A reduced viewport models the space left by a keyboard. The pointer press must not lose its target on blur.
      await page.setViewportSize({ width: 390, height: 360 });
      const name = page.getByLabel('计划名称', { exact: true }), save = page.getByRole('button', { name: '保存计划', exact: true });
      await name.fill('Saved from the focused editor'); await name.focus(); await expect(name).toBeFocused();
      // #481: the bar no longer disappears behind the keyboard, so it must not sit between the reader and the control
      // they are about to press: the press has to land on the button itself.
      await save.scrollIntoViewIfNeeded(); await expect(save).toBeInViewport();
      expect(await save.evaluate(el => { const b = el.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!hit && (el === hit || el.contains(hit)); })).toBe(true);
      await save.click();
      await expect.poll(async () => (await read(f, 'list_schedules')).schedules[0].spec.name).toBe('Saved from the focused editor');
      expect(commands.filter(operation => operation === 'schedule.update')).toHaveLength(1);
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [label, state] of [['暂停计划', 'paused'], ['恢复计划', 'active']]) {
        await planAction(page, plan.id, label);
        await expect.poll(async () => (await f.h.store.pg.sql`SELECT state FROM schedules`)[0].state).toBe(state);
      }
      await planAction(page, plan.id, '立即运行一次');
      await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedule_occurrences`)[0].n).toBe(1);
      await f.worker.tick();
      const occurrence = (await read(f, 'list_occurrences')).records[0];
      expect(occurrence.state).toBe('succeeded'); expect(copyGet(f.h.store, 'SELECT count(*) n FROM notification_outbox').n).toBe(0);
      const record = page.locator('.schedule-record').first();
      await page.getByRole('button', { name: '运行记录', exact: true }).click();
      await record.locator(':scope > summary').click();
      await expect(record).toHaveAttribute('data-record-id', occurrence.id); await expect(record).toContainText('执行成功');
      expect(commands.filter(operation => operation === 'schedule.register')).toHaveLength(1);
      expect(commands.filter(operation => operation === 'schedule.run-now')).toHaveLength(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
  });
}
// #234 验收第 2、3、4 条：预览里的下一触发必须与服务端 nextTime 一致（换时区后同样），有效期结束后不再给出时间；
// 键盘能到时间预览与主操作并用 Enter 触发；390px 下长时区与长目的地要能读全，不能被省略号截断。
test('schedule preview matches the server after a timezone change, is reachable by keyboard and keeps long names readable at 390px', async ({ page }) => {
  test.setTimeout(180000); const f = await environment();
  try {
    await page.setViewportSize({ width: 1440, height: 1300 }); await login(page, f); await scheduleButton(page, '新建计划').click();
    const start = new Date(Date.now() - 86400000).toISOString();
    await page.getByLabel('计划名称', { exact: true }).fill('跨时区长名称计划：大西洋两岸的日报协调');
    await openScheduleTimeRules(page);
    await page.getByLabel('计划时区', { exact: true }).fill('America/Argentina/ComodRivadavia');
    await page.getByLabel('有效期开始', { exact: true }).fill(start);
    // 键盘：从计划名称开始按 Tab 能到「预览触发时间」，Enter 触发预览。
    await page.getByLabel('计划名称', { exact: true }).focus();
    let reached = false;
    for (let i = 0; i < 60 && !reached; i++) { await page.keyboard.press('Tab'); reached = await page.evaluate(() => document.activeElement?.textContent?.trim() === '预览触发时间'); }
    expect(reached).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('计划预览')).toContainText('未来触发');
    // 换时区后，预览列的每条未来时间必须等于服务端 preview_schedule 的 nextTime 结果。
    await openScheduleTimeRules(page);
    await page.getByLabel('计划时区', { exact: true }).fill('Europe/Berlin');
    await page.getByRole('button', { name: '预览触发时间', exact: true }).click();
    await expect(page.getByLabel('计划预览')).toContainText('Europe/Berlin');
    const plan = { name: '跨时区长名称计划：大西洋两岸的日报协调', kind: 'personal', actor_id: f.principal, owner_id: f.principal, maintainer_id: f.principal,
      workflow: 'manager.check', parameters: { instruction: '' }, timezone: 'Europe/Berlin', cron: '0 9 * * *', start_at: Date.parse(start), enabled: true,
      misfire: 'skip', grace_ms: 60000, limits: { ...defaultLimits } };
    const server = (await f.admin('/api/management/query', 'POST', { operation: 'preview_schedule', target: { project_id: '101' }, arguments: { plan } })).value;
    const ui = (await page.getByLabel('计划预览').innerText()).split('\n').filter(line => line.includes('Europe/Berlin') && !line.startsWith('时区：') && !line.startsWith('时间窗口'));
    const expected = [];
    // Independent oracle: the test builds the reading itself instead of asking the page for it, so a broken helper
    // cannot agree with itself. The shape is the one docs/design/console-and-api.md asks for: YYYY-MM-DD HH:mm:ss, 24-hour.
    const clockAt = (ts, zone) => {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ts));
      const part = type => parts.find(item => item.type === type).value;
      return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')} · ${zone}`;
    };
    for (const at of server.future) expected.push(clockAt(at, 'Europe/Berlin'));
    expect(ui).toEqual(expected);
    // 有效期结束后不再显示某个时间。
    await page.getByLabel('有效期结束（可留空）', { exact: true }).fill(new Date(Date.now() - 3600000).toISOString());
    await page.getByRole('button', { name: '预览触发时间', exact: true }).click();
    await expect(page.getByLabel('计划预览')).toContainText('无下一次触发');
    // 390px：长时区和长名称能读全，页面不横向溢出（项目定时任务没有飞书目的地，#1027）。
    await openScheduleTimeRules(page);
    await page.getByLabel('计划时区', { exact: true }).fill('America/Argentina/ComodRivadavia');
    await page.setViewportSize({ width: 390, height: 900 });
    const context = page.locator('.schedule-context');
    await expect(context).toContainText('America/Argentina/ComodRivadavia');
    expect(await context.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    const name = page.getByLabel('计划名称', { exact: true });
    expect(await name.evaluate(node => node.getBoundingClientRect().right <= innerWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

// #1027: daily report plans of an older version are moved to their chats' timers at start; the page lists each one.
test('the daily report migration report lists every moved plan and the stopped plan cannot be edited', async ({ page }) => {
  test.setTimeout(90000); const f = await environment({ privateDestination: true }), errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const spec = { name: '项目日报', kind: 'personal', actor_id: f.principal, owner_id: f.principal, maintainer_id: f.principal, workflow: 'report.daily', parameters: {},
      timezone: 'Asia/Shanghai', cron: '0 9 * * *', start_at: f.now(), enabled: true, misfire: 'skip', grace_ms: 60000, destination_id: f.destination, limits: defaultLimits };
    for (const [id, destination] of [['daily-moved', f.destination], ['daily-lost', 'no-such-registration']]) await seed(f.h.store, `INSERT INTO schedules(id,tenant_id,project_id,creator_id,owner_id,maintainer_id,actor_id,kind,approver_id,
      authorization_revision,grant_snapshot,spec,revision,state,reason,next_at,created_at,updated_at) VALUES(?,'github.com:10','101',?,?,?,?,'personal',NULL,1,'{"capabilities":[],"grants":[]}',?,1,'active',NULL,?,?,?)`,
      id, f.principal, f.principal, f.principal, f.principal, JSON.stringify({ ...spec, destination_id: destination }), f.now() + 60000, f.now(), f.now());
    const moved = await migrateDailyReports(f.worker.service);
    expect(moved.map(row => [row.schedule_id, row.outcome]).sort()).toEqual([['daily-lost', 'failed'], ['daily-moved', 'migrated']]);
    await page.setViewportSize({ width: 1440, height: 1100 }); await page.goto(f.h.admin + '/#/projects/101/schedules');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await scheduleButton(page,'项目日报迁移记录').click();
    const report = page.getByRole('region', { name: '项目日报迁移记录', exact: true });
    await expect(report).toBeVisible(); await expect(report.getByRole('article')).toHaveCount(2);
    await expect(report).toContainText('已迁移'); await expect(report).toContainText('私聊'); await expect(report).toContainText('项目日报（agent-test-zone/admin-fixture-101）');
    await expect(report).toContainText('未迁移'); await expect(report).toContainText('原来的通知目的地已不存在');
    await scheduleButton(page,'关闭').click();
    const list = page.getByRole('region', { name: '项目定时任务列表', exact: true });
    await expect(list).toContainText('项目日报（已停用）'); await expect(list).toContainText('已迁移到飞书会话的定时任务');
    await expect(list.getByRole('button', { name: /^编辑计划：/ })).toHaveCount(0);
    await scheduleButton(page,'项目日报迁移记录').click();
    await report.scrollIntoViewIfNeeded();
    await page.setViewportSize({ width: 390, height: 844 }); await report.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
     expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('#744: a hand-edited Cron or a 重复方式 switch keeps 常用触发时间 and the advanced fold in step', async ({ page }) => {
  test.setTimeout(90000);
  const f = await environment();
  try {
    await page.setViewportSize({ width: 1440, height: 1100 });
    await login(page, f); await scheduleButton(page, '新建计划').click();
    const preset = segments(page, '常用触发时间');
    const fold = page.getByTestId('schedule-time-rules');
    const cron = page.getByLabel('Cron 表达式', { exact: true });
    const recurrence = segments(page, '重复方式');
    await expectChosen(preset, '0 9 * * *');
    await expect(fold).not.toHaveAttribute('open', '');

    await openScheduleTimeRules(page);
    // A Cron the presets do not know must stop claiming a preset.
    await cron.fill('30 10 * * *');
    await expectChosen(preset, 'custom');
    await expect(fold).toHaveAttribute('open', '');

    // A hand-typed Cron that does match a preset must show that preset.
    await cron.fill('0 18 * * *');
    await expectChosen(preset, '0 18 * * *');

    // Leaving Cron and coming back recomputes from the Cron still in the form.
    await choose(recurrence, 'interval');
    await expectChosen(preset, 'custom');
    await choose(recurrence, 'cron');
    await expectChosen(preset, '0 18 * * *');

    // Picking a preset collapses the advanced fold, and an edit that no longer
    // matches re-expands it: the fold never disagrees with the summary.
    await choose(preset, '0 9 * * *');
    await expect(cron).toHaveValue('0 9 * * *');
    await expect(fold).not.toHaveAttribute('open', '');
    await openScheduleTimeRules(page);
    await cron.fill('15 6 * * *');
    await expectChosen(preset, 'custom');
    await expect(fold).toHaveAttribute('open', '');

    // The payload is unchanged: what the operator sees saved is the Cron shown.
    await page.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM schedules`)[0].n).toBe(1);
    const plan = (await f.admin('/api/management/query', 'POST', { operation: 'list_schedules', target: { project_id: '101' }, arguments: {} })).value.schedules[0];
    expect(plan.spec.cron).toBe('15 6 * * *');
    expect(plan.spec.interval_ms).toBeUndefined();

    // Loading the saved plan keeps the summary and the fold consistent: custom
    // Cron opens the advanced rules and shows 自定义.
    await editPlan(page, plan.id);
    await expectChosen(preset, 'custom');
    await expect(fold).toHaveAttribute('open', '');
    await expect(cron).toHaveValue('15 6 * * *');
  } finally { await f.close(); }
});

test('actions schedule guard panel renders preflight, workflows, recommendations, audit records, saves settings and workflow exclusions cleanly at 1440px and 390px', async ({ page }) => {
  test.setTimeout(90000);
  const f = await environment();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const store = f.h.store;
    const nowIso = '2026-12-08T02:25:00.000Z';
    const nowMs = Date.parse(nowIso);
    const repoRow = copyGet(store, "SELECT account_id FROM repositories WHERE id='101'");
    // Accounts, installations, policies and the guard's own tables (below) live in PostgreSQL.
    await seed(store, "UPDATE accounts SET type='github_app', app_id='123' WHERE id=?", repoRow.account_id);
    await seed(store,
      'UPDATE installed_repositories SET events=? WHERE account_id=? AND repository_id=?',
      JSON.stringify(['push', 'workflow_run']),
      repoRow.account_id,
      '101',
    );
    await seed(store, "UPDATE policies SET enabled=1, capability_ceiling='issue' WHERE repository_id='101'");
    await seed(store,
      `INSERT INTO actions_schedule_guard_state
        (repository_id, activated_at_ms, default_branch, last_scanned_sha, last_scanned_at_ms, next_scan_at_ms,
         scan_needed, account_type, actions_permission, contents_permission, has_workflow_run_webhook, has_push_webhook, updated_at)
       VALUES ('101', ?, 'main', ?, ?, ?, 0, 'github_app', 'write', 'read', 1, 1, ?)`,
      nowMs - 3600_000,
      'a'.repeat(40),
      nowMs - 60_000,
      nowMs + 1800_000,
      nowIso,
    );
    await seed(store,
      `INSERT INTO actions_schedule_guard_workflows
        (repository_id, workflow_path, workflow_basename, workflow_name, crons_json, invalid_crons_json,
         has_workflow_dispatch, required_inputs_missing_default_json, event_branch_mismatch_jobs_json,
         has_concurrency, concurrency_group, cancel_in_progress, has_schedule_guard, parse_error,
         first_seen_at_ms, last_seen_sha, updated_at)
       VALUES
        ('101', '.github/workflows/nightly.yml', 'nightly.yml', 'Nightly CI', '["0 2 * * *"]', '[]', 1, '[]', '[]', 1, 'nightly', 'true', 0, NULL, ?, ?, ?),
        ('101', '.github/workflows/needs-input.yml', 'needs-input.yml', 'Deploy Nightly', '["0 3 * * *"]', '[]', 1, '["target_env"]', '[]', 0, NULL, 'unset', 0, NULL, ?, ?, ?),
        ('101', '.github/workflows/ci-operations.yml', 'ci-operations.yml', 'CI Operations', '["*/30 * * * *"]', '[]', 1, '[]', ?, 0, NULL, 'unset', 0, NULL, ?, ?, ?)`,
      nowMs - 3600_000, 'a'.repeat(40), nowIso,
      nowMs - 3600_000, 'a'.repeat(40), nowIso,
      JSON.stringify([
        { job_id: 'arkts-lint', job_name: '2 · ArkTS Lint', kind: 'dispatch_only' },
        { job_id: 'automation-limits-audit', job_name: 'Automation Limits periodic audit', kind: 'schedule_only' },
      ]),
      nowMs - 3600_000, 'a'.repeat(40), nowIso,
    );
    await seed(store,
      `INSERT INTO actions_schedule_guard_dispatches
        (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
         cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, dispatch_run_id, dispatch_html_url,
         dispatched_at_ms, dispatched_at, created_at, updated_at)
       VALUES ('asgd_e2e_1', '101', '.github/workflows/nightly.yml', 'nightly.yml', 'main', '2026-12-08T02:00:00.000Z',
               ?, ?, 15, 'dispatched', 'delayed_schedule_fallback', 9101, 'https://github.com/fixture/project-101/actions/runs/9101',
               ?, '2026-12-08T02:15:05.000Z', '2026-12-08T02:15:05.000Z', '2026-12-08T02:15:05.000Z')`,
      Date.parse('2026-12-08T02:00:00.000Z'),
      Date.parse('2026-12-09T02:00:00.000Z'),
      Date.parse('2026-12-08T02:15:05.000Z'),
    );
    await seed(store,
      `INSERT INTO actions_schedule_guard_cancels
        (id, repository_id, dispatch_id, workflow_path, cycle_key, late_run_id, late_run_created_at,
         late_run_html_url, dispatch_run_id, dispatch_run_status, dispatch_run_conclusion, decision, detail, created_at, updated_at)
       VALUES ('asgc_e2e_1', '101', 'asgd_e2e_1', '.github/workflows/nightly.yml', '2026-12-08T02:00:00.000Z',
               9102, '2026-12-08T02:19:00.000Z', 'https://github.com/fixture/project-101/actions/runs/9102',
               9101, 'completed', 'cancelled', 'preserved_run_a_cancelled',
               '实时核验发现补触发运行 #9101 已被取消，已放行迟到 schedule 运行 #9102 防止双杀。',
               '2026-12-08T02:19:02.000Z', '2026-12-08T02:19:02.000Z')`,
    );

    // Create a workflow_job event trigger while GitHub App only subscribes to push/workflow_run,
    // then reload to verify both list-level and live form-level webhook preflight warnings.
    const trigRev = (await read(f, 'list_event_triggers')).revision;
    const trigKey = randomId();
    const trigRes = await f.admin('/api/management/commands', 'POST', {
      operation: 'event_trigger.save',
      target: { project_id: '101' },
      expected_revision: trigRev,
      idempotency_key: trigKey,
      source_conversation: 'test:schedules-e2e',
      source_message: trigKey,
      arguments: {
        actor_id: 'auto',
        owner_id: 'self',
        maintainer_id: 'self',
        name: 'GAIA Job Preflight Check',
        enabled: true,
        event: 'workflow_job',
        filters: { workflow: '.github/workflows/nightly.yml', job_name: 'run*' },
        task: { instruction: 'Analyze Nightly job.' },
      },
    });
    expect(trigRes.status).toBe(201);
    expect(trigRes.value.result.preflight.warnings.map(w => w.code)).toEqual(['workflow_job_webhook_missing']);

    // Seed recent channel_event_feed rows so the Event Trigger 7-day four-state dry-run exercises real QuickJS WASM execution.
    for (const [idx, conclusion, title] of [
      [1, 'failure', 'nightly bench e2e'],
      [2, 'skipped', 'doc lint'],
      [3, 'success', 'unclassified run'],
    ]) {
      await store.pg.sql`
        INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
        VALUES (
          ${'ev-e2e-et-wf-' + idx},
          '101',
          'workflow_run.completed',
          ${'e2e-et-wf-' + idx},
          ${JSON.stringify({
            repository: 'fixture/project-101',
            event_type: 'workflow_run.completed',
            workflow_name: 'Nightly CI',
            workflow_path: '.github/workflows/nightly.yml',
            display_title: title,
            branch: 'main',
            conclusion,
          })},
          ${Date.now() - idx * 60_000}
        )
      `;
    }

    await page.setViewportSize({ width: 1440, height: 1100 });
    await login(page, f);
    // Legacy schedules?tab=events redirects cleanly to the unified 自动化规则 page.
    await page.goto(f.h.admin + '/#/projects/101/schedules?tab=events');
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);

    const triggersSection = page.getByTestId('event-triggers-section');
    await expect(triggersSection.getByTestId('event-trigger-preflight-warning')).toContainText('未订阅 workflow_job');
    await triggersSection.getByTestId('automation-new-rule-btn').click();
    const triggerForm = triggersSection.getByTestId('event-trigger-form');
    await expect(triggerForm.getByTestId('event-trigger-form-webhook-warning')).toBeHidden();
    await triggerForm.locator('select').first().selectOption('workflow_job');
    await expect(triggerForm.getByTestId('event-trigger-form-webhook-warning')).toBeVisible();
    await expect(triggerForm.getByTestId('event-trigger-form-webhook-warning')).toContainText('未订阅 workflow_job');
    await triggerForm.locator('select').first().selectOption('workflow_run');

    // Interactive Draft 2020-12 Event JSON Schema viewer + QuickJS WASM 7-day four-state dry-run in event trigger form.
    await triggerForm.getByText('筛选脚本与试跑', {exact:true}).click();
    const schemaViewer = triggerForm.getByTestId('event-trigger-schema-viewer');
    await schemaViewer.locator('summary').first().click();
    await expect(schemaViewer).toContainText('event.data.conclusion');
    await expect(schemaViewer).toContainText('helpers.includesAny');
    await triggerForm.getByTestId('event-trigger-insert-template-btn').click();
    await expect(triggerForm.getByTestId('event-trigger-script-bytes')).not.toContainText('0 / 16384 B');
    await triggerForm.getByTestId('event-trigger-dry-run-btn').click();
    const dryRunRes = triggerForm.getByTestId('event-trigger-dry-run-result');
    await expect(dryRunRes).toContainText('扫描 3 条事件');
    await expect(dryRunRes).toContainText('命中放行');
    await expect(dryRunRes).toContainText('未知交 AI');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 1100 });
    await triggerForm.getByRole('button', { name: '取消', exact: true }).click();

    await scheduleButton(page,'放弃修改').click();
    const section = page.getByTestId('actions-schedule-guard-section');
    await section.scrollIntoViewIfNeeded();
    await expect(section).toBeVisible();
    await expect(section).toContainText('前置就绪');
    await scheduleButton(section,'前置体检').click();
    await expect(section.getByTestId('asg-preflight')).toContainText('可提 Issue (issue)');
    await scheduleButton(page,'关闭').click();
    await expect(section.getByTestId('asg-workflows')).toContainText('Nightly CI');
    await expect(section.getByTestId('asg-workflows')).toContainText('target_env');
    await expect(section.getByTestId('asg-workflows')).toContainText('事件分支不一致（已跳过）');
    await expect(section.getByTestId('asg-workflows')).toContainText('arkts-lint（仅无参 dispatch 运行）');
    await expect(section.getByTestId('asg-workflows')).toContainText('automation-limits-audit（仅 schedule 运行）');
    await expect(section.getByTestId('asg-workflows')).toContainText('cancel-in-progress: true');
    await scheduleButton(section,'兜底记录').click();
    await expect(section.getByTestId('asg-records')).toBeVisible();
    await expect(section.getByTestId('asg-records')).toContainText('补触发 run #9101');
    await scheduleButton(page,'关闭').click();
    await expect(section.getByTestId('asg-records')).toContainText('已放行防双杀');

    // Expand recommended YAML snippet on Nightly CI card.
    const nightlyCard = section.locator('[data-workflow-path=".github/workflows/nightly.yml"]');
    await scheduleButton(nightlyCard,'查看').click();
    await nightlyCard.locator('summary').click();
    await expect(nightlyCard.locator('.asg-snippet')).toContainText('cancel-in-progress: false');

    // Exclude Nightly CI via single-workflow button and verify persistence.
    await nightlyCard.getByRole('button', { name: '排除托管', exact: true }).click();
    await expect.poll(async () => JSON.parse((await store.pg.sql`SELECT excluded_workflows FROM actions_schedule_guard_settings WHERE repository_id='101'`)[0]?.excluded_workflows || '[]')).toEqual(['.github/workflows/nightly.yml']);
    await expect(section.locator('[data-workflow-path=".github/workflows/nightly.yml"]')).toContainText('已排除');

    // Restore Nightly CI.
    await scheduleButton(nightlyCard,'查看').click();
    await section.locator('[data-workflow-path=".github/workflows/nightly.yml"]').getByRole('button', { name: '恢复托管', exact: true }).click();
    await expect.poll(async () => JSON.parse((await store.pg.sql`SELECT excluded_workflows FROM actions_schedule_guard_settings WHERE repository_id='101'`)[0]?.excluded_workflows || '[]')).toEqual([]);

    // The database changes before the command receipt replaces the panel. Work with the restored form.
    await expect(nightlyCard.locator('.schedule-state')).toContainText('托管中');
    await scheduleButton(section,'兜底设置').click();
    const grace = section.getByTestId('asg-grace-minutes');
    const savedGrace = await grace.inputValue();
    await grace.fill('42');
    await page.keyboard.press('Escape');
    await scheduleButton(page, '放弃修改').click();
    await expect(grace).toHaveValue(savedGrace);
    await scheduleButton(section, '兜底设置').click();
    const submittedForm = await section.getByTestId('asg-settings-form').elementHandle();
    await section.getByTestId('asg-grace-minutes').fill('25');
    await section.getByTestId('asg-cancel-late').uncheck();
    await section.getByRole('button', { name: '保存兜底配置', exact: true }).click();
    await expect.poll(() => {
      const row = copyGet(store, "SELECT grace_minutes, cancel_late_duplicate FROM actions_schedule_guard_settings WHERE repository_id='101'");
      return row ? { grace_minutes: row.grace_minutes, cancel_late_duplicate: row.cancel_late_duplicate } : null;
    }).toEqual({ grace_minutes: 25, cancel_late_duplicate: 0 });
    await expect.poll(() => submittedForm.evaluate(form => form.isConnected)).toBe(false);
    await scheduleButton(section,'兜底设置').click();
    await expect(section.getByTestId('asg-grace-minutes')).toHaveValue('25');
    await expect(section.getByTestId('asg-cancel-late')).not.toBeChecked();

    await scheduleButton(page,'关闭').click();
    // Responsive layout & zero horizontal overflow at both 1440px and 390px.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await section.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
