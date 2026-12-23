import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { authorizeKnowledgeTask } from '../../fixtures/knowledge-fixture.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { TaskCommands } from '../../../dist/tasks/commands.js';
import { executeTaskSubscriptionTool } from '../../../dist/tasks/event-subscriptions.js';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
async function fixture() {
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  for (const id of ['trace-page', 'other-trace']) await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase) VALUES(?,'101','review.pr','failed',?,7,'model')", id, id);
  const logs = Array.from({ length: 215 }, (_, i) => ['line-' + i, 'trace-page',
    JSON.stringify({ type: 'model', step: i + 1, content: 'Public output ' + i, reasoning: 'PRIVATE_REASONING_SENTINEL' }), '2026-11-11T00:00:00Z']);
  await seed(h.store, 'INSERT INTO task_logs(id,task_id,content,created_at) VALUES ' + logs.map(() => '(?,?,?,?)').join(','), ...logs.flat());
  await seed(h.store, "INSERT INTO task_logs(id,task_id,content) VALUES('other-line','other-trace',?)", JSON.stringify({ type: 'model', content: 'Other task public output' }));
  return { h, password, close: async () => { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); } };
}
async function login(page, f) {
  await page.goto(f.h.admin + '/#/projects/101/inbox');
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
const open = (page, id) => page.locator(`[data-task-id="${id}"]`).getByRole('button', { name: '查看任务', exact: true }).click();

test('task logs load a bounded recent page, load earlier evidence on demand and retain expanded output', async ({ page }) => {
  const f = await fixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
  try {
    await login(page, f); await open(page, 'trace-page');
    await page.locator('#task-diagnostics-summary').click();
    await expect(page.locator('#timeline .step')).toHaveCount(100);
    await expect(page.locator('#timeline')).not.toContainText('Public output 0');
    await expect(page.locator('#timeline')).toContainText('Public output 214');
    await expect(page.locator('#task-view')).not.toContainText('PRIVATE_REASONING_SENTINEL');
    await expect(page.locator('#task-log-controls')).toContainText('还有更早记录');
    await page.getByRole('button', { name: '加载更早日志', exact: true }).click();
    await expect(page.locator('#timeline .step')).toHaveCount(200);
    await page.getByRole('button', { name: '加载更早日志', exact: true }).click();
    await expect(page.locator('#timeline .step')).toHaveCount(215);
    await expect(page.getByRole('button', { name: '加载更早日志', exact: true })).toBeHidden();
    await seed(f.h.store, "INSERT INTO task_logs(id,task_id,content) VALUES('increment','trace-page',?)", JSON.stringify({ type: 'command', command: 'npm test', output: 'Incremental public result', exit_code: 0 }));
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    const output = page.locator('#timeline details').filter({ hasText: 'Incremental public result' });
    await expect(output).toHaveAttribute('open', '');
    await page.getByRole('button', { name: '刷新任务', exact: true }).click(); await expect(output).toHaveAttribute('open', '');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.locator('#task-view').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('a log outage keeps readable evidence, while a revoked task read clears all previous private detail', async ({ page }) => {
  const f = await fixture();
  await page.clock.install();
  try {
    await login(page, f); await open(page, 'trace-page'); await page.locator('#task-diagnostics-summary').click(); await expect(page.locator('#timeline .step')).toHaveCount(100);
    await page.route('**/api/tasks/trace-page/logs?*', route => route.fulfill({ status: 503, json: { error: 'logs_unavailable' } }));
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    await expect(page.locator('#task-log-controls [role=alert]')).toContainText('logs_unavailable');
    await expect(page.locator('#timeline .step')).toHaveCount(100);
    await page.unroute('**/api/tasks/trace-page/logs?*'); await page.getByRole('button', { name: '重新读取日志', exact: true }).click();
    await expect(page.locator('#task-log-controls [role=alert]')).toBeEmpty();
    await page.route('**/api/tasks/trace-page/retry', route => route.fulfill({ status: 409, json: { error: 'task_already_running' } }));
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page.getByRole('button', { name: '重试', exact: true })).toBeEnabled();
    await expect(page.locator('#task-error')).toContainText('不用再次重试');
    await page.route('**/api/tasks/trace-page', route => route.fulfill({ status: 403, json: { error: 'repository_forbidden' } }));
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    await expect(page.getByRole('heading', { name: '任务暂不可访问', exact: true })).toBeVisible();
    await expect(page.locator('#timeline .step')).toHaveCount(0); await expect(page.locator('#task-side')).toBeEmpty();
    await page.unroute('**/api/tasks/trace-page');
    // A terminal answer ends the poll, so nothing is read again until the person asks for it.
    let reads = 0; page.on('request', request => { if (new URL(request.url()).pathname === '/api/tasks/trace-page') reads++; });
    await page.clock.runFor(6500);
    expect(reads, 'a terminal read failure must not poll again').toBe(0);
    // The explicit read in the same open dialog rebuilds the logs and the complete action bar.
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await expect(page.locator('#timeline .step')).toHaveCount(100, { timeout: 10000 });
    await expect(page.getByRole('button', { name: '刷新任务', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '重试', exact: true })).toBeVisible();
    await expect(page.locator('#task-side')).not.toBeEmpty();
    await page.keyboard.press('Escape'); await open(page, 'trace-page');
    await expect(page.locator('#timeline .step')).toHaveCount(100);
    await expect(page.getByRole('button', { name: '刷新任务', exact: true })).toBeVisible();
  } finally { await f.close(); }
});

test('a log response received after closing the dialog cannot repaint the next selected task', async ({ page }) => {
  const f = await fixture(); let release = () => {};
  try {
    await login(page, f);
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/tasks/trace-page/logs', async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); });
    await open(page, 'trace-page'); await expect(page.locator('#task-view')).toBeVisible();
    await page.keyboard.press('Escape'); await expect(page.locator('#task-view')).toBeHidden();
    await open(page, 'other-trace'); await expect(page.locator('#timeline')).toContainText('Other task public output');
    release(); await page.unrouteAll({ behavior: 'wait' });
    await expect(page.locator('#timeline')).toContainText('Other task public output');
    await expect(page.locator('#timeline')).not.toContainText('Public output 214');
  } finally { release(); await f.close(); }
});

test.describe('task-step-io', () => {
  const longOutput = 'A'.repeat(6990) + 'LONG-END';

  async function fixture() {
    const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase,created_at,updated_at) VALUES('t-io','101','development.issue','failed','#1207 每一步的输入与输出',1207,'model','2026-11-24T08:00:00Z','2026-11-24T08:10:00Z')",
    );
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-io','t-io','execution',1,1,'2026-11-24T08:00:05Z','2026-11-24T08:09:00Z','succeeded','{}','{}','dev','pi')",
    );
    const baseInput = [
      { role: 'developer', content: [{ type: 'input_text', text: '你是开发。' }] },
      { role: 'user', content: '请修复登录按钮。' },
    ];
    const responsesRequest = input => JSON.stringify({ model: 'gpt-5.4', stream: true, input });
    const summaryResponse = (id, content, toolCalls = []) => JSON.stringify({
      id, model: 'gpt-5.4', content, thinking: 'SECRET_THINKING', tool_calls: toolCalls,
      stop_reason: toolCalls.length ? 'tool_use' : 'completed', usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: null },
    });
    await seed(h.store,
      `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
       VALUES('mr-1','t-io','101','req-1','model-1','gpt-5.4','2026-11-24T08:01:00Z','2026-11-24T08:01:05Z',200,'received',?,?)`,
      responsesRequest(baseInput),
      summaryResponse('resp-1', '', [{ id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) }]),
    );
    await seed(h.store,
      `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
       VALUES('mr-2','t-io','101','req-2','model-1','gpt-5.4','2026-11-24T08:01:10Z','2026-11-24T08:01:15Z',200,'received',?,?)`,
      responsesRequest([
        ...baseInput,
        { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) },
        { type: 'function_call_output', call_id: 'call_1', output: 'first file body' },
      ]),
      summaryResponse('resp-2', '已完成修复。'),
    );
    const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
      VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };
    await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c1', name: 'read_file', arguments: { path: 'src/login.ts' } }), '2026-11-24T08:00:30Z', 'run-io', 'agent');
    await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c1', observation: { data: { content: 'first file body' } } }), '2026-11-24T08:00:31Z', 'run-io', 'agent');
    await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c2', name: 'read_file', arguments: { path: 'src/login.ts' } }), '2026-11-24T08:00:40Z', 'run-io', 'agent');
    await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c2', observation: { data: { content: 'second file body' } } }), '2026-11-24T08:00:41Z', 'run-io', 'agent');
    await insHist.run('t-io', 'model_request', JSON.stringify({
      request_id: 'mr-1', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-1:request', response_source: 'model_requests:mr-1:response',
    }), '2026-11-24T08:01:05Z', 'run-io', 'framework');
    await insHist.run('t-io', 'model_request', JSON.stringify({
      request_id: 'mr-2', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-2:request', response_source: 'model_requests:mr-2:response',
    }), '2026-11-24T08:01:15Z', 'run-io', 'framework');
    // A request whose body was never captured: the expanded step must say why instead of calling JSON the full text.
    await seed(h.store,
      `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
       VALUES('mr-none','t-io','101','req-none','model-1','gpt-5.4','2026-11-24T08:02:30Z','2026-11-24T08:02:35Z',200,'external_received',NULL,NULL)`,
    );
    await insHist.run('t-io', 'model_request', JSON.stringify({
      request_id: 'mr-none', state: 'external_received', http_status: 200,
      request_source: 'model_requests:mr-none:request', response_source: 'model_requests:mr-none:response',
    }), '2026-11-24T08:02:35Z', 'run-io', 'framework');
    // A body kept only up to the capture limit: the preview it still holds must stay readable under the note.
    await seed(h.store,
      `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot)
       VALUES('mr-prev','t-io','101','req-prev','model-1','gpt-5.4','2026-11-24T08:02:40Z','2026-11-24T08:02:45Z',200,'received',?,NULL)`,
      JSON.stringify({ schema_version: 1, sha256: 'x', original_bytes: 3000000, complete: false, missing_reason: 'capture_limit_exceeded', data: { content_preview: 'PREVIEW-ONLY-BODY 这段预览仍可读。' } }),
    );
    await insHist.run('t-io', 'model_request', JSON.stringify({
      request_id: 'mr-prev', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-prev:request', response_source: 'model_requests:mr-prev:response',
    }), '2026-11-24T08:02:45Z', 'run-io', 'framework');
    await insHist.run('t-io', 'role_run_event', JSON.stringify({ type: 'message', data: { text: longOutput } }), '2026-11-24T08:03:00Z', 'run-io', 'agent');
    return { h, password, close: async () => { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); } };
  }

  async function login(page, f) {
    await page.goto(f.h.admin + '/#/projects/101/inbox');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('a task step states its own input and output, keeps the full text readable and never mixes same-named steps', async ({ page }) => {
    const f = await fixture();
    try {
      await login(page, f);
      await page.goto(f.h.admin + '/#/projects/101/inbox');
      await page.locator('[data-task-id="t-io"]').getByRole('button', { name: '查看任务', exact: true }).click();
      const detail = page.locator('#task-view');
      await expect(detail).toContainText('#1207 每一步的输入与输出');
      await page.locator('#task-diagnostics-summary').click();
      const runs = detail.locator('#role-runs-list > details.role-run-fold');
      await expect(runs).toHaveCount(1);
      await runs.locator('summary').first().click();
      const steps = runs.locator('details.step-fold');
      await expect(steps).toHaveCount(7);
      for (const step of await steps.all()) expect(await step.evaluate(el => el.open)).toBe(false);

      // Request titles include their ordinal and are distinguishable even when responses look alike.
      const requests = steps.filter({ hasText: '模型请求' });
      await expect(requests).toHaveCount(4);
      await expect(requests.nth(0)).toContainText('模型请求 #1');
      await expect(requests.nth(0)).toContainText('调用 read_file');
      await expect(requests.nth(1)).toContainText('模型请求 #2');
      await expect(requests.nth(1)).toContainText('已完成修复。');

      // The recorded request pair is one step whose expanded body separates the prompt from the answer.
      const request = requests.nth(0);
      await expect(request).not.toContainText('请修复登录按钮。');
      await request.locator('summary').click();
      await expect(request).toContainText('这一步的输入');
      await expect(request).toContainText('这一步的输出');
      // The first request points at 本棒输入 instead of repeating the full prompt inline.
      await expect(request).toContainText('首轮完整提示词见本棒输入');
      await expect(request).not.toContainText('系统提示');
      await expect(request).not.toContainText('请修复登录按钮。');
      const firstFullRequest = request.locator('.step-io-block').first().locator('details.raw-request-fold');
      await expect(firstFullRequest).not.toHaveAttribute('open', '');
      await firstFullRequest.locator('summary').click();
      await expect(firstFullRequest).toContainText('系统提示');
      await expect(firstFullRequest).toContainText('请修复登录按钮。');
      await expect(request).toContainText('未输出文字，调用了 read_file');
      await expect(request).toContainText('src/login.ts');
      await expect(request).not.toContainText('SECRET_THINKING');
      await expect(request).not.toContainText('stop_reason');

      // The next request only shows the newly added tool call and its result; the full request stays expandable.
      const secondRequest = requests.nth(1);
      await secondRequest.locator('summary').click();
      const secondInput = secondRequest.locator('.step-io-block').first();
      await expect(secondInput).toContainText('沿用前文，完整上下文见本棒输入。');
      const directEntries = secondInput.locator('.step-io-body > .io-entry');
      await expect(directEntries).toHaveCount(2);
      await expect(directEntries.nth(0)).toContainText('工具调用');
      await expect(directEntries.nth(0)).toContainText('read_file（读取文件）');
      await expect(directEntries.nth(0)).toContainText('src/login.ts');
      await expect(directEntries.nth(1)).toContainText('工具返回');
      await expect(directEntries.nth(1)).toContainText('first file body');
      const fullRequest = secondInput.locator('details.raw-request-fold');
      await expect(fullRequest).not.toHaveAttribute('open', '');
      await expect(fullRequest).not.toContainText('请修复登录按钮。');
      await fullRequest.locator('summary').click();
      await expect(fullRequest).toContainText('请修复登录按钮。');
      await expect(secondRequest).toContainText('已完成修复。');

      // A model message without a recorded request says so instead of showing an empty output.
      const message = steps.filter({ hasText: '模型消息' });
      await message.locator('summary').click();
      await expect(message).toContainText('这一步没有留下输入记录。');
      await expect(message).toContainText('以上是留下的全文。');
      await expect(message).toContainText('LONG-END');

      // A request whose body was never captured says so; JSON that merely records the gap is not the full text.
      const uncaptured = requests.nth(2);
      await uncaptured.locator('summary').click();
      await expect(uncaptured).toContainText('这一步的输入');
      // Wait for the on-demand read to land: either the note or the missing-reason line appears at that point.
      await expect(uncaptured.locator('.step-io-note, .step-io-missing').first()).toBeVisible();
      await expect(uncaptured).not.toContainText('以上是留下的全文。');
      await expect(uncaptured).not.toContainText('missing_reason');
      await expect(uncaptured).toContainText('这一步没有留下全文记录');

      // A record kept up to the capture limit says so and still shows the preview it kept.
      const previewed = requests.nth(3);
      await previewed.locator('summary').click();
      await expect(previewed.locator('.step-io-missing').first()).toBeVisible();
      await expect(previewed).toContainText('原始记录超过捕获上限');
      await expect(previewed).toContainText('PREVIEW-ONLY-BODY');
      await expect(previewed).not.toContainText('以上是留下的全文。');

      // Two read_file steps with the same title keep their own bodies.
      const reads = steps.filter({ hasText: '读取文件：src/login.ts' });
      await expect(reads).toHaveCount(2);
      await reads.nth(0).locator('summary').click();
      await expect(reads.nth(0)).toContainText('first file body');
      await expect(reads.nth(0)).not.toContainText('second file body');
      await reads.nth(1).locator('summary').click();
      await expect(reads.nth(1)).toContainText('second file body');
      await expect(reads.nth(1)).not.toContainText('first file body');

      for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(detail).toBeVisible();
        expect(await detail.evaluate(node => node.scrollWidth <= node.clientWidth), String(width)).toBe(true);
        await expect(request).toContainText('这一步的输入');
        await expect(request).toContainText('这一步的输出');
      }
    } finally { await f.close(); }
  });
});

test.describe('event-subscriptions', () => {
  const login = async (page, url, password) => {
    await page.goto(url);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  };

  test('task detail displays waiting event subscription state, hints, note, timeout_at and allows cancelling (#1168)', async ({ page }) => {
    const h = await harness(undefined);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');
      await seed(h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");

      const operator = { id: 'administrator', role: 'super_admin', repositories: [] };
      const commands = new TaskCommands(h.store);
      const { id } = await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
        repository_id: '101',
        request: '触发 nightly.yml 工作流并等待运行完成后汇总产物报告',
        contract: {
          goal: '触发 nightly.yml 工作流并等待运行完成后汇总产物报告',
          scope: ['.github/workflows/nightly.yml'],
          criteria: ['工作流完成后读取产物并给出报告'],
          endpoint: 'report',
        },
      });
      await authorizeKnowledgeTask(h.store, id);

      const task = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id);
      const subRes = await executeTaskSubscriptionTool(h.store, task, 'subscribe_event', {
        events: ['workflow_run', 'check_suite'],
        run_id: 94021,
        workflow: 'nightly.yml',
        head_sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        branch: 'main',
        note: '等待 nightly.yml 构建与制品归档完成后继续读取报告',
        timeout_seconds: 1800,
        release_slot: false,
      });
      await seed(h.store, "UPDATE tasks SET status='waiting_event', phase='model', error_code='event_subscription_pending' WHERE id=?",
        id,
      );

      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, h.admin + '/#/projects/101/overview/all', password);
      await page.locator(`[data-task-id="${id}"] a, [data-task-id="${id}"] button`).first().click();

      await expect(page.locator('#task-badges')).toContainText('等待事件');
      const topBarSub = page.getByTestId('task-subscriptions-bar');
      await expect(topBarSub).toBeVisible();
      await expect(topBarSub).toContainText('等待触发');
      await expect(topBarSub).toContainText('workflow_run/check_suite');
      await expect(topBarSub).toContainText('run_id=94021');
      await expect(topBarSub).toContainText('超时唤醒');

      // Expand folded detail archive to verify the full 事件订阅 card as well
      await page.locator('details.task-archive-fold > summary').click();
      const card = page.getByTestId('task-subscriptions-card');
      await expect(card).toBeVisible();
      await expect(card).toContainText('当前有 1 条待触发订阅');
      await expect(card).toContainText('workflow_run / check_suite');
      await expect(card).toContainText('run_id=94021');
      await expect(card).toContainText('workflow=nightly.yml');
      await expect(card).toContainText('等待 nightly.yml 构建与制品归档完成后继续读取报告');

      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await topBarSub.scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await card.scrollIntoViewIfNeeded();
        expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }

      // Verify cancel control is horizontal (not single-character vertically collapsed) and unoccluded on short mobile viewport (390x640)
      const cancelBtn = page.getByTestId('cancel-subscription-' + subRes.subscription.id);
      await page.setViewportSize({ width: 390, height: 640 });
      await cancelBtn.scrollIntoViewIfNeeded();
      const geom = await cancelBtn.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { width: rect.width, height: rect.height, unoccluded: !!hit && (hit === el || el.contains(hit)) };
      });
      expect(geom.width).toBeGreaterThan(geom.height);
      expect(geom.unoccluded).toBe(true);

      // Cancel active subscription from the UI card and verify status updates
      await page.setViewportSize({ width: 1440, height: 900 });
      await cancelBtn.click();
      await expect(card).toContainText('已取消');
      await expect(card).toContainText('人工取消订阅');
      await expect(page.locator('#task-badges')).toContainText('待执行');
      expect(errors).toEqual([]);
    } finally {
      await h.stop();
      rmSync(h.directory, { recursive: true, force: true });
    }
  });
});
