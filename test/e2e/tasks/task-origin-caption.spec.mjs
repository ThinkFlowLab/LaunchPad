import { test, expect } from '@playwright/test';
import { taskTab } from '../helpers/task-page.mjs';
import { openTaskFromRow } from '../helpers/project-tasks.mjs';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { boardFixtures } from '../../fixtures/board-fixtures.mjs';
import { rmSync } from 'node:fs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { recordBasis } from '../../../dist/dispatch/basis.js';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
// #699: the origin line on a board card (and in the task detail) is one plain sentence: where the work came from and which
// role took it, with the role page's names. Stored kinds (event / operator / role), role ids and conversation ids stay out.
const origin = async (store, task, kind, from, to, conversation = null, project = '101') => await seed(store, `INSERT INTO task_origins(task_id,source_kind,project_id,source_role,conversation_id,owner_key,executor_role,config_revision,created_at)
  VALUES(?,?,?,?,?,?,?,1,?)`, task, kind, project, from, conversation, 'fixture', to, '2026-10-01T12:00:00.000Z');

test('任务详情和待处理列表的来源用白话写明从哪来、交给了谁', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101'); await repository(admin, a.id, '202'); await boardFixtures(h.store);
    const saved = await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 0, roles: [
      { role_id: 'manager', name: '调度组' }, { role_id: 'dev', name: 'Dev' },
      { role_id: 'custom-checker', name: '复核小组' },
    ] });
    expect(saved.status).toBe(200);
    await origin(h.store, 'foreign-review', 'role', 'manager', 'dev', null, '202');
    await origin(h.store, 'developing', 'event', 'manager', 'dev');
    await origin(h.store, 'source-review', 'role', 'manager', 'retired-role');
    await origin(h.store, 'reviewing', 'operator', null, 'reviewer');
    await origin(h.store, 'developed', 'role', 'dev', 'dev', 'chat-7f3c0000000000000000');
    await origin(h.store, 'failed-review', 'role', 'manager', null);
    await origin(h.store, 'reviewed', 'mystery', 'manager', 'qa');
    await origin(h.store, 'developed-review', 'role', 'manager', 'custom-checker');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/tasks/developing');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const expected = [
      ['foreign-review', '来源：角色委派 · Manager 交给 Developer'],
      ['developing', '来源：GitHub 事件 · 调度组交给 Dev'],
      ['source-review', '来源：角色委派 · 调度组交给 retired-role'],
      ['reviewing', '来源：有人手动创建 · 交给 Reviewer'],
      ['developed', '来源：连续会话 · Dev 自己执行'],
      ['failed-review', '来源：角色委派 · 由 Project controller 处理'],
      ['reviewed', '来源：其他来源 · 调度组交给 Independent QA'],
      ['developed-review', '来源：角色委派 · 调度组交给复核小组']
    ];
    for (const [taskId, caption] of expected) {
      await page.goto(h.admin + '/#/tasks/' + taskId);
      await expect(page.locator('#task-view').getByText(caption, { exact: true }).first()).toBeVisible();
      for (const raw of ['event', 'operator', 'mystery', 'manager →', '→ dev', '（委派）', 'chat-7f3c']) {
        await expect(page.locator('[data-entry="created"]')).not.toContainText(raw);
      }
    }
    // The inbox receives task origin data and shows the same plain-language caption.
    await seed(h.store, "UPDATE tasks SET status='needs_help' WHERE id='developing'");
    await page.goto(h.admin + '/#/inbox/all');
    await page.locator('.inbox-row').filter({ hasText: '#3' }).first().click();
    await expect(page.getByTestId('inbox-detail')).toContainText('来源：GitHub 事件 · 调度组交给 Dev');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('inbox-detail')).toContainText('来源：GitHub 事件 · 调度组交给 Dev');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('task-development-basis', () => {
  // #815: a development's task page says why it was allowed to start.
  test('a development shows its basis: the maintainer\'s comment, who wrote it and their permission', async ({ page }) => {
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      const now = new Date().toISOString();
      await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,object_number,created_at,updated_at) VALUES('dev-basis','101','development.issue','paused','development.issue #5','101:development.issue:5:update:d','{}',5,?,?)", now, now);
      await recordBasis(h.store, 'dev-basis', { kind: 'maintainer_request', comment_id: '77', author: 'maria', permission: 'triage', url: 'https://github.example/fixture/project-101/issues/5#issuecomment-77', excerpt: 'Please implement the CRLF fix now; the last line of a CRLF file is lost.' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects/101/tasks');
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await openTaskFromRow(page, 'dev-basis');
      await taskTab(page, '记录');
      const card = page.locator('#task-side section').filter({ hasText: '开发依据' });
      await expect(card).toBeVisible();
      await expect(card).toContainText('维护者在评论里要求'); await expect(card).toContainText('maria（triage）'); await expect(card).toContainText('Please implement the CRLF fix now');
      await expect(card.getByRole('link', { name: '打开这条评论', exact: true })).toHaveAttribute('href', /issuecomment-77/);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 }); await card.scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});

test.describe('task-priority', () => {
  test('任务详情展示持久化优先级，调整后进入新级队尾并保留理由',async({page})=>{
   const errors=[];page.on('pageerror',e=>errors.push(e.message));
   const h=await harness(undefined,undefined,store=>({engine:new TaskEngine(store,{call:async()=>null})}));
   try{
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('priority-ui','101','task.request','queued','检查文档与交付优先级','{}')");
    const before=copyGet(h.store, "SELECT queue_seq FROM tasks WHERE id='priority-ui'").queue_seq;
    await page.goto(h.admin);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.getByRole('button',{name:'退出登录',exact:true})).toBeVisible();await page.goto(h.admin+'/#/projects/101/activity');await expect(page.getByRole('heading',{name:'自动化',level:1,exact:true})).toBeVisible();
    await page.evaluate(()=>openTask('priority-ui'));
    await expect(page).toHaveURL(/#\/tasks\/priority-ui$/);
    const facts=page.locator('#task-external-bar'),dialog=page.getByRole('dialog',{name:'修改优先级',exact:true});
    await expect(facts).toContainText('P2正常开发');await facts.getByRole('button',{name:'修改',exact:true}).click();
    await expect(dialog.getByRole('combobox',{name:'优先级',exact:true})).toHaveValue('P2');
    await dialog.getByRole('combobox',{name:'优先级',exact:true}).selectOption('P3');await dialog.getByLabel('修改原因',{exact:true}).fill('仅文档措辞；功能和必需测试已经通过，不阻塞交付');await dialog.getByRole('button',{name:'保存',exact:true}).click();
    await expect(dialog).toBeHidden();await expect(facts).toContainText('P3非核心完善');
    await expect(page.locator('#role-runs-list')).toContainText('你把优先级从 P2 改成 P3');
    const row=copyGet(h.store, "SELECT priority,queue_seq FROM tasks WHERE id='priority-ui'");expect(row.priority).toBe('P3');expect(row.queue_seq).toBeGreaterThan(before);
    expect(copyGet(h.store, "SELECT data FROM task_history WHERE task_id='priority-ui' AND type='priority_changed'").data).toContain('不阻塞交付');
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);expect(errors).toEqual([]);
   }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
  });
});

test.describe('task-source-delivery', () => {
  // #238: a task created by a webhook delivery keeps that delivery as its source. The task page must name it and open the
  // delivery detail, so the chain delivery → dispatch → task → run can be walked in both directions without copying an id.
  test('task detail names the webhook delivery that created it and opens its detail', async ({ page }) => {
    const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await h.hook(a.path, a.secret, 'delivery-source', { repository: { id: 101, full_name: 'fixture/project-101' }, action: 'opened', issue: { number: 1, title: 'Review' } });
    // Tasks keep the archived delivery row's id, not the GitHub delivery string, so read it back from the store.
    const event = copyGet(h.store, "SELECT id FROM deliveries WHERE delivery_id='delivery-source'");
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase,source_delivery_id,created_at,updated_at) VALUES('source-task','101','review.issue','failed','Review from webhook',1,'complete',?, '2026-10-01T12:00:00.000Z','2026-10-01T12:00:00.000Z')", event.id);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    try {
      await page.goto(h.admin + '/#/projects/101/tasks');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await openTaskFromRow(page, 'source-task');
      await expect(page).toHaveURL(/#\/tasks\/source-task$/);
      await taskTab(page, '记录');
      const source = page.locator('#task-side [data-source-delivery]');
      await expect(source).toBeVisible();
      await expect(source).toContainText('来源投递');
      await source.getByRole('button', { name: '查看投递', exact: true }).click();
      const detail = page.locator('#detail');
      await expect(detail).toBeVisible();
      await expect(detail.locator('[data-delivery-id]')).toHaveText('delivery-source');
      await expect(detail.locator('[data-detail-section="reception"]')).toContainText('已接收');
      // The delivery names the task it created, so both directions agree about the same pair.
      await expect(detail.locator('.delivery-tasks')).toContainText('检视 Issue #1');
      await page.locator('#close-detail').click();
      await expect(detail).toBeHidden();
      await expect(page.locator('#task-view')).toBeVisible();
      // #936: if `#detail` is open when route changes, it closes instead of lingering over the next page.
      await source.getByRole('button', { name: '查看投递', exact: true }).click();
      await expect(detail).toBeVisible();
      await page.evaluate(() => { location.hash = '#/projects/101/tasks'; });
      await expect(detail).toBeHidden();
      await page.goBack();
      await expect(page.locator('#task-view')).toBeVisible();
      // The same facts stay readable at 390px without horizontal scrolling.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(source).toContainText('来源投递');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
