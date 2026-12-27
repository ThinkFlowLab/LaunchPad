import { readFileSync } from 'node:fs';
import { seed } from '../../fixtures/store.mjs';
import { test, expect } from '@playwright/test';
import { promptEditor, promptReading } from '../helpers/prompt-editor.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { goRolePage } from '../helpers/open-role-advanced.mjs';
import { RuleService } from '../../../dist/rules/service.js';
import { configureDispatch, ruleDecider } from '../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../dist/review/queue.js';
import { copyAll, copyGet } from '../../fixtures/identity-copies.mjs';

// The Manager role owns its prompt/decisions; project listeners own event subscriptions.
test('the Manager edits its prompt and decisions, while project listeners own event intake', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({engine:new TaskEngine(store,{call:async()=>null})})), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
    await new RuleService(h.store).cache('101', 'a'.repeat(40), { '.bot/rules/pr-review.md': '' });
    // One decided event and one the Manager could not decide, as the dispatcher leaves them.
    configureDispatch(null);
    await queueWebhook(h.store, '101', 'issues', { action: 'opened', sender: { type: 'User', login: 'alice', id: 5 }, issue: { number: 3, state: 'open', title: 'Parser drops a line', body: 'x', user: { id: 5 } } }, 'opened-3');
    await queueWebhook(h.store, '101', 'issues', { action: 'opened', sender: { type: 'User', login: 'alice', id: 5 }, issue: { number: 4, state: 'open', title: 'Crash on start', body: 'y', user: { id: 5 } } }, 'opened-4');
    const [decided, failed] = copyAll(h.store, 'SELECT id FROM dispatch_events ORDER BY created_at,rowid');
    await seed(h.store, "UPDATE dispatch_events SET state='decided',decision='ignore',reason='重复的问题，已有 Issue 在处理',decided_at=? WHERE id=?", new Date().toISOString(), decided.id);
    await seed(h.store, "UPDATE dispatch_events SET state='failed',attempts=8,error=? WHERE id=?", JSON.stringify({ code: 'model_not_configured', detail: '仓库 101 未配置可用模型' }), failed.id);

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/#/projects/101/workflows/review.pr');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    // An old workflows address redirects to the unified 自动化规则 project settings category (#421).
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('项目设置');
    await expect(page.getByRole('navigation', { name: '项目设置类别' }).locator('[aria-current=page]')).toHaveText('自动化规则');
    const prompt=page.getByLabel('兜底 AI 分派策略提示词',{exact:true});
    // A new project shows the built-in prompt verbatim. Textareas normalize line endings to LF.
    const builtIn = readFileSync(new URL('../../../docs/prompts/manager-dispatch.md', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
    expect(builtIn.trim()).not.toBe('');
    await expect(prompt).toHaveValue(builtIn);
    await expect(page.getByText(/^章节与内置文本/)).toHaveCount(0);
    await expect(page.getByText('工作类型：开关、写入与设置',{exact:true})).toHaveCount(0);
    const plain='按项目目标安排任务。\n\n## 普通标题 `custom.heading`\n遇到重复请求时续接。';
    await (await promptEditor(page,'兜底 AI 分派策略提示词')).fill(plain);
    await page.locator('#tabs').getByRole('link', { name: '角色池', exact: true }).click();
    await page.getByTestId('ai-pool-all-roles').click();
    await goRolePage(page, { role: 'Dev' });
    await page.goto(h.admin + '/#/projects/101/automation');
    await expect(prompt).toHaveValue(plain);
    await page.getByRole('button',{name:'保存兜底 AI 分派提示词',exact:true}).click();
    await expect(prompt).toHaveValue(plain);await page.reload();await expect(prompt).toHaveValue(plain);
    expect((await admin('/api/repositories/101/manager')).value.manager.prompt.content).toBe(plain);

    // Event intake switches live alongside rules and fallback AI dispatch prompt inside 自动化规则.
    await page.getByLabel('PR 推送新提交', { exact: true }).uncheck();
    await page.getByLabel('有人给 Issue 加上这些标签时', { exact: true }).fill('needs-triage, docs');
    await page.getByRole('button', { name: '保存事件开关', exact: true }).click();
    await expect(page.getByText('已保存事件开关', { exact: false })).toBeVisible();
    const events = (await admin('/api/repositories/101/manager')).value.manager.events;
    expect([events['pull_request.synchronize'], events['issue.labels']]).toEqual([false, ['needs-triage', 'docs']]);

    // Recent Manager dispatch decisions moved out of settings into project 运行状态 (#/projects/101/activity, #1555).
    await page.goto(h.admin + '/#/projects/101/activity');
    const decisions = page.locator('.manager-dispatch');
    await expect(decisions.locator(`[data-dispatch-event="${decided.id}"]`)).toContainText('重复的问题，已有 Issue 在处理');
    const stuck = decisions.locator(`[data-dispatch-event="${failed.id}"]`);
    await expect(stuck).toContainText('等待人工重试'); await expect(stuck).toContainText('model_not_configured');
    await stuck.getByRole('button', { name: '查看分派详情', exact: true }).click();
    const dispatchDetail = page.getByRole('dialog', { name: '分派详情', exact: true });
    await dispatchDetail.getByRole('button', { name: '重试这条分派', exact: true }).click();
    await expect(dispatchDetail).toContainText('原轮尝试 8 次');
    await dispatchDetail.getByRole('button', { name: '关闭分派详情', exact: true }).click();
    await expect(decisions.locator(`[data-dispatch-event="${failed.id}"]`)).toContainText('等待或自动重试');
    expect(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', failed.id).state).toBe('pending');

    // The models page shows the project default model and links to Roles without per-work-type overrides.
    await page.evaluate(() => { location.hash = '#/projects/101/model'; });
    await expect(page.getByRole('heading', { name: '项目默认模型', exact: true })).toBeVisible();
    await expect(page.getByTestId('model-overrides')).toHaveCount(0);
    await expect(page.locator('[data-task-kind]')).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/projects/101/roles?tab=manager');
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(promptReading(page, '兜底 AI 分派策略提示词')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect(errors).toEqual([]);
  } finally { configureDispatch(ruleDecider); await h.stop(); }
});
