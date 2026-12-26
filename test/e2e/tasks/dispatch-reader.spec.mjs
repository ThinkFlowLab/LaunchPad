import { test, expect } from '@playwright/test';
import { promptReading } from '../helpers/prompt-editor.mjs';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
async function prepared(page) {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
    const add = async (id, values = {}) => {
      const v = { state: 'decided', decision: 'ignore', type: 'issue.opened', ...values };
      await seed(h.store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,created_at,state,decision,reason,model,error,attempts)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, '101', id, v.type, 'github', 'Visible event ' + id, '{}', '[]', '2026-11-11T10:00:00.000Z', v.state, v.decision,
        'Existing request already covers this event.', 'Recorded fixture model', v.state === 'failed' ? '{"code":"invalid_decision","detail":"No offered option matched."}' : null, v.state === 'failed' ? 8 : 1);
    };
    for (let i = 0; i < 25; i++) await add('event-' + String(i).padStart(2, '0'));
    await add('created', { decision: 'create', type: 'review.published' }); await add('failed', { state: 'failed', decision: null });
    await add('pending-old', { state: 'pending', decision: null });
    await seed(h.store, "UPDATE dispatch_events SET created_at=? WHERE id='pending-old'", new Date(Date.now() - 15 * 60_000).toISOString());
    await add('dispatching-now', { state: 'dispatching', decision: null });
    await page.goto(h.admin + '/#/projects/101/activity');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
    const reader = page.getByRole('region', { name: '自动化规则与 AI 分派记录', exact: true }); await expect(reader.locator('[data-dispatch-event]')).toHaveCount(20);
    return { h, admin, add, reader };
  } catch (error) { await h.stop(); throw error; }
}
const detail = page => page.getByRole('dialog', { name: '分派详情', exact: true });

test('dispatch filters and recorded detail remain usable at six widths, with a shareable event address', async ({ page }) => {
  const { h, reader } = await prepared(page), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const queueSummary = reader.getByTestId('dispatch-queue-summary');
    await expect(queueSummary).toBeVisible();
    await expect(queueSummary).toContainText('等待处理 1 条 · 处理中 1 条');
    await expect(queueSummary).toContainText('最老等待');
    await reader.getByRole('combobox', { name: '分派结果', exact: true }).selectOption('create');
    await reader.getByLabel('开始时间（含）', { exact: true }).fill('2026-11-11T00:00');
    await reader.getByLabel('结束时间（不含）', { exact: true }).fill('2026-11-10T00:00');
    await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click(); await expect(reader).toContainText('结束时间必须晚于开始时间');
    await reader.getByLabel('结束时间（不含）', { exact: true }).fill('2026-11-12T00:00');
    await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click();
    await expect(reader.locator('[data-dispatch-event]')).toHaveCount(1); await expect(reader).toContainText('Visible event created');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 950 }); await reader.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await reader.getByRole('button', { name: '查看分派详情', exact: true }).click();
      await expect(detail(page)).toContainText('Recorded fixture model'); await expect(detail(page)).toContainText('触发事件'); await expect(detail(page)).toContainText('当前没有可读取的关联任务');
      expect(await detail(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await detail(page).getByRole('button', { name: '关闭分派详情', exact: true }).click();
    }
    await reader.getByRole('combobox', { name: '分派结果', exact: true }).selectOption('ignore'); await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click();
    await expect(reader.locator('[data-dispatch-event]').first()).toContainText('不分派任务'); await reader.getByRole('button', { name: '查看分派详情', exact: true }).first().click();
    await expect(detail(page)).toContainText('工具操作应结合已保存理由与实际记录核对'); await detail(page).getByRole('button', { name: '关闭分派详情', exact: true }).click();
    await reader.getByRole('combobox', { name: '分派结果', exact: true }).selectOption('create'); await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click();
    await expect(reader.locator('[data-dispatch-event]')).toHaveCount(1); await expect(reader.locator('[data-dispatch-event="created"]')).toBeVisible();
    await reader.getByRole('button', { name: '查看分派详情', exact: true }).click(); await expect(page).toHaveURL(/dispatch=created/);
    await page.reload(); await expect(detail(page)).toContainText('Visible event created'); await expect(detail(page)).toContainText('Recorded fixture model');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a newer arrival cannot duplicate an older cursor page; a failed read keeps records and retries without losing filters', async ({ page }) => {
  const { h, add, reader } = await prepared(page);
  try {
    await add('new-arrival'); await reader.getByRole('button', { name: '更早的分派', exact: true }).click();
    await expect(reader.locator('[data-dispatch-event]')).toHaveCount(29);
    const ids = await reader.locator('[data-dispatch-event]').evaluateAll(nodes => nodes.map(el => el.dataset.dispatchEvent)); expect(new Set(ids).size).toBe(29); expect(ids).not.toContain('new-arrival');
    await page.route('**/api/repositories/101/dispatch?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture_unavailable"}' }));
    await reader.getByRole('button', { name: '重新读取分派', exact: true }).click(); await expect(reader).toContainText('保留上次读取的记录'); await expect(reader.locator('[data-dispatch-event]')).toHaveCount(29);
    await page.unroute('**/api/repositories/101/dispatch?*'); await reader.getByRole('button', { name: '重新读取分派', exact: true }).click();
    await expect(reader.locator('[data-dispatch-event="new-arrival"]')).toBeVisible();
    await page.route('**/api/repositories/101/dispatch?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture_unavailable"}' }));
    await page.reload(); const again = page.getByRole('region', { name: '自动化规则与 AI 分派记录', exact: true }); await expect(again).toContainText('读取失败，分派状态未知');
    await page.unroute('**/api/repositories/101/dispatch?*'); await again.getByRole('button', { name: '重新读取分派', exact: true }).click(); await expect(again.locator('[data-dispatch-event]')).toHaveCount(20);
  } finally { await h.stop(); }
});

test('retry retains the original failure and event identity, and repeated clicks submit once', async ({ page }) => {
  const { h, reader } = await prepared(page); let release, writes = 0;
  try {
    await reader.locator('[data-dispatch-event="failed"]').getByRole('button', { name: '查看分派详情', exact: true }).click(); await expect(detail(page)).toContainText('No offered option matched.');
    const gate = new Promise(resolve => release = resolve);
    await page.route('**/api/repositories/101/dispatch/failed/retry', async route => { writes++; await gate; await route.continue(); });
    const retry = detail(page).getByRole('button', { name: '重试这条分派', exact: true }); await retry.click(); await expect(retry).toBeDisabled(); await retry.evaluate(el => el.click()); expect(writes).toBe(1); release();
    await expect(detail(page)).toContainText('原轮尝试 8 次'); await expect(detail(page).getByRole('status')).toHaveText('已请求重试，仍使用同一条分派记录。'); await expect(detail(page)).toContainText('等待或自动重试'); await expect(retry).toBeHidden();
    expect((await h.store.pg.sql`SELECT count(*) n FROM dispatch_retries WHERE event_id='failed'`)[0].n).toBe(1); expect(copyGet(h.store, 'SELECT count(*) n FROM tasks').n).toBe(0);
    await page.reload(); await expect(detail(page)).toContainText('原轮尝试 8 次'); await expect(detail(page)).toContainText('invalid_decision');
  } finally { release?.(); await h.stop(); }
});

test('a permission failure clears the list and detail, rejecting an older successful list response', async ({ page }) => {
  const { h, reader } = await prepared(page); let release;
  try {
    const old = await page.evaluate(() => window.api('/api/repositories/101/dispatch?limit=20'));
    const gate = new Promise(resolve => release = resolve);
    await page.route('**/api/repositories/101/dispatch?*', async route => { await gate; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(old) }); });
    await reader.getByRole('button', { name: '重新读取分派', exact: true }).click();
    await page.route('**/api/repositories/101/dispatch/failed', route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"forbidden"}' }));
    await reader.locator('[data-dispatch-event="failed"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
    await expect(reader).toContainText('当前身份无法读取分派'); await expect(detail(page)).toBeHidden(); release();
    await expect(reader.locator('[data-dispatch-event]')).toHaveCount(0); await expect(reader.getByRole('button', { name: '重新读取分派', exact: true })).toBeEnabled();
    await page.unroute('**/api/repositories/101/dispatch?*'); await page.unroute('**/api/repositories/101/dispatch/failed');
    await reader.getByRole('button', { name: '重新读取分派', exact: true }).click(); await expect(reader.locator('[data-dispatch-event]')).toHaveCount(20);
  } finally { release?.(); await h.stop(); }
});

test('a late detail for one project cannot appear in another project', async ({ page }) => {
  const { h, reader } = await prepared(page); let release;
  try {
    const old = await page.evaluate(() => window.api('/api/repositories/101/dispatch/failed'));
    const gate = new Promise(resolve => release = resolve);
    await page.route('**/api/repositories/101/dispatch/failed', async route => { await gate; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(old) }); });
    await reader.locator('[data-dispatch-event="failed"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
    await page.goto(h.admin + '/#/projects/102/activity'); await expect(page.getByRole('region', { name: '自动化规则与 AI 分派记录', exact: true })).toContainText('当前筛选没有分派记录'); release();
    await expect(page.locator('dialog.dispatch-detail')).toHaveCount(1); await expect(detail(page)).toBeHidden(); await expect(page.locator('#project-page')).not.toContainText('Visible event failed');
  } finally { release?.(); await h.stop(); }
});


test('opening a linked task reports a rejected read without an unhandled rejection', async ({ page }) => {
  const { h, reader } = await prepared(page), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)', 'linked-failure', '101', 'review.issue', 'succeeded', 'Linked fixture task');
    await seed(h.store, 'INSERT INTO task_events(task_id,event_id,relation,created_at) VALUES(?,?,?,?)', 'linked-failure', 'created', 'created', new Date().toISOString());
    await reader.locator('[data-dispatch-event="created"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
    await page.evaluate(() => { window.linkedTaskRequests = []; window.openTask = async id => { window.linkedTaskRequests.push(id); throw new Error('fixture_task_open_failed'); }; });
    await detail(page).getByRole('button', { name: /^新建 · review.issue · linked-/ }).click();
    await expect(page.locator('#message')).toContainText('fixture_task_open_failed');
    expect(await page.evaluate(() => window.linkedTaskRequests)).toEqual(['linked-failure']); expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('cooling-down dispatch exposes paged recovery evidence and an immediate retry without resetting attempts', async ({page})=>{
 const {h,reader}=await prepared(page);
 const capture=async state=>{for(const width of [1440,390]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);expect(await detail(page).evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);}await page.setViewportSize({width:1440,height:900});};
 try{
  await seed(h.store, "UPDATE dispatch_events SET state='pending',attempts=9,error=?,next_run_at=? WHERE id='failed'",JSON.stringify({code:'invalid_decision',detail:'Recoverable decision failure'}),Date.now()+600000);
  for(let attempt=1;attempt<=9;attempt++)await h.store.pg.sql`INSERT INTO dispatch_failures VALUES('failed',${attempt},${new Date().toISOString()},${JSON.stringify({code:'invalid_decision',detail:'Attempt evidence '+attempt})},${Date.now()+600000},${attempt%3===0?1:0})`;
  await reader.locator('[data-dispatch-event="failed"]').getByRole('button',{name:'查看分派详情',exact:true}).click();
  await expect(detail(page)).toContainText('已记录重复失败提醒');await expect(detail(page)).toContainText('Attempt evidence 9');await expect(detail(page).getByRole('button',{name:'重试这条分派',exact:true})).toBeEnabled();await capture('cooldown-list');
  await detail(page).getByRole('button',{name:'读取更早的恢复记录',exact:true}).click();await expect(detail(page)).toContainText('Attempt evidence 1');await capture('older-page');
  await detail(page).getByRole('button',{name:'重试这条分派',exact:true}).click();await expect(detail(page).getByRole('status')).toHaveText('已请求重试，仍使用同一条分派记录。');await capture('retry-receipt');
  expect(copyGet(h.store, "SELECT attempts FROM dispatch_events WHERE id='failed'").attempts).toBe(9);expect((await h.store.pg.sql`SELECT count(*) n FROM dispatch_failures WHERE event_id='failed'`)[0].n).toBe(9);
 }finally{await h.stop();}
});

test('an explicitly cancelled dispatch has no manual retry action and the API cannot revive it',async({page})=>{
 const {h,reader,admin}=await prepared(page);
 try{await seed(h.store, "UPDATE dispatch_events SET state='failed',error=? WHERE id='failed'",JSON.stringify({code:'dispatch_cancelled',detail:'Explicit user stop',terminal:true}));await reader.locator('[data-dispatch-event="failed"]').getByRole('button',{name:'查看分派详情',exact:true}).click();await expect(detail(page)).toContainText('Explicit user stop');await expect(detail(page).getByRole('button',{name:'重试这条分派',exact:true})).toBeHidden();for(const width of [1440,390]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}expect((await admin('/api/repositories/101/dispatch/failed/retry','POST',{})).status).toBe(409);expect(copyGet(h.store, "SELECT state FROM dispatch_events WHERE id='failed'").state).toBe('failed');}finally{await h.stop();}
});

test('dispatch filter and detail query updates keep activity environment polling alive', async ({ page }) => {
  await page.clock.install();
  const { h, reader } = await prepared(page);
  let release;
  try {
    let envCalls = 0;
    const heldGate = new Promise(resolve => { release = resolve; });
    let holdNext = false;
    await page.route('**/api/environments/101', async route => {
      envCalls++;
      if (holdNext) {
        holdNext = false;
        await heldGate;
      }
      await route.continue();
    });
    // Trigger one poll, hold it in flight while opening a dispatch dialog (?dispatch=created mutates location.hash).
    holdNext = true;
    await page.clock.runFor(5200);
    await expect.poll(() => envCalls).toBe(1);
    await reader.locator('[data-dispatch-event="created"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
    await expect(page).toHaveURL(/dispatch=created/);
    await expect(detail(page)).toContainText('Visible event created');
    // Release the held response while ?dispatch=created is still in location.hash.
    const heldResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/environments/101');
    release();
    await heldResponse;
    // Let refreshProjectStatus() parse JSON and schedule the next 5s projectTimer before advancing the fake clock.
    await page.clock.runFor(100);
    const nextPoll = page.waitForResponse(r => new URL(r.url()).pathname === '/api/environments/101');
    await page.clock.runFor(5200);
    await nextPoll;
    expect(envCalls).toBeGreaterThanOrEqual(2);
    await detail(page).getByRole('button', { name: '关闭分派详情', exact: true }).click();
  } finally {
    release?.();
    await h.stop();
  }
});

test.describe('dispatch-answer-round', () => {
  // Repeated dispatch failures remain recoverable; stopped development remains a separate event.
  test('dispatch records show retained retry evidence without a terminal attempt cap and a stopped development', async ({ page }) => {
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { password } = await setup(h).then(async value => { const a = await account(value.admin); await repository(value.admin, a.id, '101'); return value; });
      const add = async (id, values) => await seed(h.store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,result,error,model,attempts,answer_round,next_run_at,created_at,decided_at)
        VALUES(?,'101',?,?,?,'issue',5,?,'{}','[]',?,?,?,?,?,?,?,?,?,?,?)`, id, id, values.type, values.source, values.summary, values.state, values.decision ?? null, values.reason ?? null, values.result ?? null,
        values.error ?? null, values.model ?? null, values.attempts, values.answer_round ?? 0, values.next_run_at ?? 0, values.at, values.decided_at ?? null);
      await add('stopped', { type: 'development.stopped', source: 'control_plane', summary: '开发停下：Issue #5 不再满足开发条件', state: 'decided', decision: 'ignore',
        reason: '已在 Issue 上说明开发因标签被去掉而停下', model: 'Recorded fixture model', result: JSON.stringify({ created: [], continued: [], declined: [] }), attempts: 1,
        at: '2026-11-16T10:00:00.000Z', decided_at: '2026-11-16T10:00:20.000Z' });
      await add('answer', { type: 'issue.mention', source: 'github', summary: '提到 bot：Parser drops the last line #5', state: 'pending', attempts: 8, answer_round: 1,
        error: JSON.stringify({ code: 'dispatch_option_not_offered', detail: 'continue:nothing' }), next_run_at: Date.parse('2026-11-16T10:20:00.000Z'), at: '2026-11-16T10:05:00.000Z' });
      for (const attempt of [3,6,8]) await h.store.pg.sql`INSERT INTO dispatch_failures VALUES('answer',${attempt},'2026-11-16T10:10:00.000Z',${JSON.stringify({code:'dispatch_option_not_offered',detail:'continue:nothing'})},${Date.parse('2026-11-16T10:20:00.000Z')},${attempt%3===0?1:0})`;
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/activity');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
      const reader = page.getByRole('region', { name: '自动化规则与 AI 分派记录', exact: true });
      await expect(reader.locator('[data-dispatch-event]')).toHaveCount(2);
      await expect(reader.locator('[data-dispatch-event="stopped"]')).toContainText('开发停下');
      const detail = page.getByRole('dialog', { name: '分派详情', exact: true });
      await reader.locator('[data-dispatch-event="answer"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
      await expect(detail).toContainText('重复失败只触发提醒与退避；尚未决定分派结果。');
      await expect(detail).toContainText('第 8 次 · dispatch_option_not_offered');
      await expect(detail).toContainText('第 6 次 · dispatch_option_not_offered · continue:nothing · 已记录重复失败提醒');
      await expect(detail).not.toContainText('自动尝试已用完');
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.keyboard.press('Escape');
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await reader.locator('[data-dispatch-event="stopped"]').evaluate(node => node.scrollIntoView({ block: 'center' }));
      }
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});

test.describe('dispatch-refusals', () => {
  // #815: the Manager's dispatch records show what the control plane refused and why, and the events its filters stopped.
  test('dispatch records show refusals with their reasons and filtered events with why nothing happened', async ({ page }) => {
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      const add = async (id, values) => await seed(h.store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,result,refusals,model,attempts,created_at,decided_at)
        VALUES(?,'101',?,?,'github','issue',5,?,'{}','[]',?,?,?,?,?,?,1,?,?)`, id, id, values.type, values.summary, values.state, values.decision, values.reason, values.result, values.refusals ?? null,
        values.model ?? null, values.at, values.at);
      await add('refused', { type: 'issue.labeled', summary: '开发标签：Parser drops the last line #5', state: 'decided', decision: 'ignore', reason: '这个 Issue 已在开发中，已在 Issue 上回复', model: 'Recorded fixture model',
        result: JSON.stringify({ created: [], continued: [], declined: [] }), at: '2026-11-16T10:00:00.000Z',
        refusals: JSON.stringify([{ work: 'development.issue', code: 'development_active', reason: '这个 Issue 已有未结束的开发任务（running）。', task_id: 'dev-running', tool: 'create_task', at: '2026-11-16T10:00:01.000Z' }]) });
      await add('filtered', { type: 'issue.updated', summary: 'Parser drops the last line #5（mallory）', state: 'filtered', decision: 'ignore', reason: '评论人在仓库里没有角色，也不是作者；外人的评论只有提到 bot 时才交给 Manager。',
        result: JSON.stringify({ filtered: 'outsider_comment' }), at: '2026-11-16T10:05:00.000Z' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/activity');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
      const reader = page.getByRole('region', { name: '自动化规则与 AI 分派记录', exact: true });
      await expect(reader.locator('[data-dispatch-event]')).toHaveCount(2);
      const refused = reader.locator('[data-dispatch-event="refused"]'), filtered = reader.locator('[data-dispatch-event="filtered"]');
      await expect(refused).toContainText('控制面拒绝 1 次：这个 Issue 已有未结束的开发任务（running）。');
      await expect(filtered).toContainText('被过滤'); await expect(filtered).toContainText('外人的评论');
      // The state filter finds what the filters stopped.
      await reader.getByRole('combobox', { name: '分派状态', exact: true }).selectOption('filtered');
      await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click();
      await expect(reader.locator('[data-dispatch-event]')).toHaveCount(1); await expect(reader.locator('[data-dispatch-event="filtered"]')).toBeVisible();
      const detail = page.getByRole('dialog', { name: '分派详情', exact: true });
      await reader.locator('[data-dispatch-event="filtered"]').getByRole('button', { name: '查看分派详情', exact: true }).click();
      await expect(detail).toContainText('控制面过滤（未交给 AI 分派）'); await expect(detail).toContainText('外人的评论');
      // Nothing was decided for it: the detail shows the reason code and when it was recorded, not a decision time or attempts.
      await expect(detail).toContainText('outsider_comment'); await expect(detail).toContainText('记录时间');
      await expect(detail).not.toContainText('决定时间'); await expect(detail).not.toContainText('当前轮尝试次数');
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press('Escape');
      await reader.getByRole('combobox', { name: '分派状态', exact: true }).selectOption('');
      await reader.getByRole('button', { name: '应用分派筛选', exact: true }).click();
      await expect(reader.locator('[data-dispatch-event]')).toHaveCount(2);
      await refused.getByRole('button', { name: '查看分派详情', exact: true }).click();
      await expect(detail).toContainText('控制面拒绝'); await expect(detail).toContainText('development.issue · development_active：这个 Issue 已有未结束的开发任务（running）。');
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.keyboard.press('Escape');
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
