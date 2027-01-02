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
  await page.goto(f.h.admin + '/#/projects/101/tasks/all?each=1');
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
const open = (page, id) => page.locator(`.workbench-task-row[data-task-id="${id}"] [data-attention-task]`).click();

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
  const longOutput = 'B'.repeat(700) + 'LONG-RESULT-END';

  async function fixture() {
    const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase,created_at,updated_at) VALUES('t-io','101','development.issue','completed','#296 类 Agent 对话视图',296,'done','2026-11-24T08:00:00Z','2026-11-24T08:10:00Z')");
    const candidate = { id: 'cand-1', revision: 1, created_at: '2026-11-24T08:03:50Z', claims: {}, artifacts: [{ kind: 'code', reference: 'candidate', version: 'v1' }], evidence: [] };
    await seed(h.store, "UPDATE task_records SET revision=1, contract=?, candidate=? WHERE task_id='t-io'",
      JSON.stringify({ goal: '修复登录按钮', scope: ['src/login.ts'], criteria: ['按钮可点击', '补充回归测试'], endpoint: 'reviewable_pull_request', source: { type: 'issue', number: 296 } }),
      JSON.stringify(candidate));
    await seed(h.store,
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,assignment_id,harness,candidate_id) VALUES('run-mgr','t-io','execution',1,1,'2026-11-24T08:00:05Z','2026-11-24T08:01:00Z','succeeded','{}','{}','manager',NULL,'pi',NULL)");
    await seed(h.store,
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,assignment_id,harness,candidate_id) VALUES('run-dev','t-io','execution',1,1,'2026-11-24T08:01:05Z','2026-11-24T08:04:00Z','succeeded','{}','{}','dev','asg-dev','pi','cand-1')");
    await seed(h.store,
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,assignment_id,harness,candidate_id) VALUES('run-qa','t-io','execution',1,1,'2026-11-24T08:04:10Z','2026-11-24T08:04:20Z','succeeded','{}','{}','qa',NULL,'pi','cand-1')");
    const baseInput = [
      { role: 'developer', content: [{ type: 'input_text', text: '你是开发。' }] },
      { role: 'user', content: '请修复登录按钮。' },
    ];
    const responsesRequest = input => JSON.stringify({ model: 'gpt-5.4', stream: true, input });
    const summaryResponse = (id, content, toolCalls = []) => JSON.stringify({
      id, model: 'gpt-5.4', content, thinking: 'SECRET_THINKING', tool_calls: toolCalls,
      stop_reason: toolCalls.length ? 'tool_use' : 'completed', usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: null },
    });
    const insModelRequest = async (id, runId, input, response) => {
      await seed(h.store,
        `INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,request_snapshot,response_snapshot,run_id)
         VALUES(?,?,?,?,?,?,?,?,200,'received',?,?,?)`,
        id, 't-io', '101', 'req-' + id, 'model-1', 'gpt-5.4', '2026-11-24T08:01:00Z', '2026-11-24T08:01:05Z', input, response, runId);
    };
    const insHist = { run: async (task_id, type, data, created_at, run_id, actor) => ({ lastInsertRowid: Number((await h.store.pg.sql`INSERT INTO task_history (task_id, type, data, created_at, run_id, actor)
      VALUES (${task_id}, ${type}, ${data}, ${created_at}, ${run_id}, ${actor}) RETURNING id`)[0].id) }) };

    // Manager run: model visible text + delegation handoff.
    await insModelRequest('mr-mgr', 'run-mgr', responsesRequest([{ role: 'developer', content: 'manager prompt' }, { role: 'user', content: '任务目标' }]),
      summaryResponse('resp-mgr', '我会委派 dev 修复登录按钮。'));
    await insHist.run('t-io', 'model_request', JSON.stringify({ request_id: 'mr-mgr', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-mgr:request', response_source: 'model_requests:mr-mgr:response' }), '2026-11-24T08:00:50Z', 'run-mgr', 'framework');
    await insHist.run('t-io', 'role_handoff', JSON.stringify({ assignment_id: 'asg-dev', role: 'dev', purpose: '修复登录按钮并补充回归测试', refs: [] }), '2026-11-24T08:00:55Z', 'run-mgr', 'role:manager');
    await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'mgr-c1', name: 'delegate_role', arguments: { role: 'dev', purpose: '修复登录按钮并补充回归测试' } }), '2026-11-24T08:00:55Z', 'run-mgr', 'agent');
    await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'mgr-c1', observation: { data: { result_ref: 'task_history:99', summary: '已委派 dev 修复登录按钮并补充回归测试', findings: [] } } }), '2026-11-24T08:00:56Z', 'run-mgr', 'agent');

    // Dev run: real Responses request/response pairs and tool rows.
    await insModelRequest('mr-1', 'run-dev', responsesRequest(baseInput),
      summaryResponse('resp-1', '', [{ id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) }]));
    await insModelRequest('mr-2', 'run-dev', responsesRequest([
      ...baseInput,
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: JSON.stringify({ path: 'src/login.ts' }) },
      { type: 'function_call_output', call_id: 'call_1', output: longOutput },
    ]), summaryResponse('resp-2', '已完成修复并补充测试。'));
    await insHist.run('t-io', 'tool_started', JSON.stringify({ call_id: 'c1', name: 'read_file', arguments: { path: 'src/login.ts' } }), '2026-11-24T08:01:10Z', 'run-dev', 'agent');
    await insHist.run('t-io', 'tool_observation', JSON.stringify({ call_id: 'c1', observation: { data: { content: longOutput } } }), '2026-11-24T08:01:11Z', 'run-dev', 'agent');
    await insHist.run('t-io', 'model_request', JSON.stringify({ request_id: 'mr-1', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-1:request', response_source: 'model_requests:mr-1:response' }), '2026-11-24T08:01:05Z', 'run-dev', 'framework');
    await insHist.run('t-io', 'model_request', JSON.stringify({ request_id: 'mr-2', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-2:request', response_source: 'model_requests:mr-2:response' }), '2026-11-24T08:01:15Z', 'run-dev', 'framework');
    await insHist.run('t-io', 'live_steering', JSON.stringify({ guidance_id: 'g-1', instruction: '请补充 390px 回归测试', actor: 'u-1', source: 'console' }), '2026-11-24T08:01:20Z', 'run-dev', 'u-1');
    await insHist.run('t-io', 'steering_delivered', JSON.stringify({ guidance_id: 'g-1', attempt: 1, role: 'dev', actor: 'role:dev', mode: 'tool_turn_boundary' }), '2026-11-24T08:01:30Z', 'run-dev', 'role:dev');
    await insHist.run('t-io', 'steering_absorbed', JSON.stringify({ guidance_id: 'g-1', summary: '先补回归测试再继续', role: 'dev', actor: 'role:dev', source: 'executing_role_reply' }), '2026-11-24T08:01:40Z', 'run-dev', 'role:dev');
    await insHist.run('t-io', 'candidate', JSON.stringify(candidate), '2026-11-24T08:03:50Z', 'run-dev', 'executor');
    await insHist.run('t-io', 'role_result', JSON.stringify({ role: 'dev', assignment_id: 'asg-dev', result: { summary: '已完成修复并补充测试', findings: [] } }), '2026-11-24T08:04:00Z', 'run-dev', 'role:dev');

    // Independent QA run: candidate + checklist input, default-pass conclusion without platform sentence.
    await insModelRequest('mr-qa', 'run-qa', responsesRequest([{ role: 'developer', content: 'qa prompt' }, { role: 'user', content: '验收候选' }]),
      summaryResponse('resp-qa', '已核对候选与检查清单。'));
    await insHist.run('t-io', 'model_request', JSON.stringify({ request_id: 'mr-qa', state: 'received', http_status: 200,
      request_source: 'model_requests:mr-qa:request', response_source: 'model_requests:mr-qa:response' }), '2026-11-24T08:04:15Z', 'run-qa', 'framework');
    const verdict = { pass: true, issues: [], outcome: 'pass', reason: 'Lightweight gatekeeper QA passed.', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true };
    await insHist.run('t-io', 'role_result', JSON.stringify({ role: 'qa', assignment_id: null, result: verdict }), '2026-11-24T08:04:18Z', 'run-qa', 'role:qa');
    await insHist.run('t-io', 'acceptance', JSON.stringify({ ...verdict, candidate_id: 'cand-1', revision: 1, followups: [], created_at: '2026-11-24T08:04:20Z' }), '2026-11-24T08:04:20Z', 'run-qa', 'framework');
    return { h, password, close: async () => { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); } };
  }

  async function login(page, f) {
    await page.goto(f.h.admin + '/#/projects/101/tasks');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('task detail presents Manager -> dev -> QA as a conversation: visible input/output, folded execution record, previews and steering', async ({ page }) => {
    const f = await fixture();
    const errors = [], sourceRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().includes('/source?ref=')) sourceRequests.push(request.url()); });
    try {
      await login(page, f);
      await page.goto(f.h.admin + '/#/tasks/t-io');
      const detail = page.locator('#task-view');
      await expect(detail).toContainText('#296 类 Agent 对话视图');
      await page.locator('#task-diagnostics-summary').click();
      const runs = detail.locator('#role-runs-list > details.role-run-fold');
      await expect(runs).toHaveCount(3);

      // Every completed role shows input and output directly, without expanding the run first.
      for (const index of [0, 1, 2]) {
        const run = runs.nth(index);
        expect(await run.evaluate(el => el.open)).toBe(true);
        await expect(run.locator('.role-run-input')).toBeVisible();
        await expect(run.locator('.role-run-output')).toBeVisible();
        const middle = run.locator('details.role-middle-fold');
        await expect(middle).toHaveCount(1);
        expect(await middle.evaluate(el => el.open)).toBe(false);
        await expect(middle.locator('summary')).toContainText('中间过程');
        await expect(middle.locator('summary')).toContainText('步');
        await expect(middle.locator('summary')).toContainText('工具');
        await expect(middle.locator('summary')).toContainText('命令');
        await expect(middle.locator('summary')).toContainText('未出现错误');
      }

      // Manager: task goal input, delegation output and execution record.
      const manager = runs.nth(0);
      await expect(manager.locator('.role-run-input')).toContainText('任务目标：修复登录按钮');
      await expect(manager.locator('.role-run-input')).toContainText('验收标准：按钮可点击；补充回归测试');
      await expect(manager.locator('.role-run-output')).toContainText('已委派：');
      await expect(manager.locator('.role-run-output')).toContainText('dev：修复登录按钮并补充回归测试');
      await manager.locator('details.role-middle-fold summary').click();
      await expect(manager.locator('details.role-middle-fold')).toContainText('我会委派 dev 修复登录按钮。');
      await expect(manager.locator('details.role-middle-fold')).toContainText('delegate_role（委派角色执行）');
      const managerResult = manager.locator('details.role-middle-fold .exec-tool-result');
      await expect(managerResult).toContainText('结果记录：task_history:99');
      await expect(managerResult).toContainText('摘要：已委派 dev 修复登录按钮并补充回归测试');
      await expect(managerResult).not.toContainText('"result_ref"');
      const managerRaw = manager.locator('details.role-middle-fold details.step-raw-record');
      await expect(managerRaw).toHaveCount(1);
      await expect(managerRaw).not.toHaveAttribute('open', '');

      // Dev: delegation input, candidate output, interleaved model text/tool call/result, folded long result and steering.
      const dev = runs.nth(1);
      await expect(dev.locator('.role-run-input')).toContainText('委派说明：修复登录按钮并补充回归测试');
      await expect(dev.locator('.role-run-output')).toContainText('本棒结论：已完成修复并补充测试');
      await expect(dev.locator('.role-run-output')).toContainText('候选：cand-1 · 修订 1');
      const devMiddle = dev.locator('details.role-middle-fold');
      await devMiddle.locator('summary').click();
      await expect(devMiddle).toContainText('已完成修复并补充测试。');
      await expect(devMiddle).toContainText('read_file（读取文件）');
      await expect(devMiddle).toContainText('路径：src/login.ts');
      await expect(devMiddle).toContainText('用户消息 · 运行中指导');
      await expect(devMiddle).toContainText('请补充 390px 回归测试');
      await expect(devMiddle).toContainText('已投递');
      await expect(devMiddle).toContainText('已吸收');
      await expect(devMiddle).toContainText('先补回归测试再继续');
      await expect(devMiddle).not.toContainText('SECRET_THINKING');
      await expect(devMiddle).not.toContainText('模型未输出文字。');
      await expect(devMiddle.locator('.exec-model-empty')).toHaveCount(1);
      await expect(devMiddle.locator('.exec-model-empty')).toContainText('本回合未输出可见文字。');
      const resultFold = devMiddle.locator('details.exec-result-fold').filter({ hasText: '查看结果全文' }).first();
      await expect(resultFold).not.toHaveAttribute('open', '');
      await resultFold.locator('summary').click();
      await expect(resultFold).toContainText('LONG-RESULT-END');
      expect(sourceRequests, 'expanding the middle process uses previews and does not fetch every step source').toEqual([]);

      // QA: candidate and checklist input, default-pass conclusion without raw JSON or platform default sentence.
      const qa = runs.nth(2);
      await expect(qa.locator('.role-run-input')).toContainText('候选：cand-1 · 修订 1');
      await expect(qa.locator('.role-run-input')).toContainText('检查清单：');
      await expect(qa.locator('.role-run-input')).toContainText('Missing tests');
      await expect(qa.locator('.role-run-output')).toContainText('QA 判定：通过');
      await expect(qa.locator('.role-run-output')).toContainText('QA 判定通过，未给出说明');
      await expect(qa).not.toContainText('Lightweight gatekeeper QA passed.');
      await expect(qa.locator('.role-run-output')).toContainText('原始记录');
      const qaMiddle = qa.locator('details.role-middle-fold');
      const qaSummaryBefore = await qaMiddle.locator(':scope > summary').innerText();
      await expect(qaMiddle.locator(':scope > summary')).toContainText('3 步');
      await expect(qaMiddle.locator(':scope > summary')).toContainText('工具 0');
      await qaMiddle.locator(':scope > summary').click();
      await expect(qaMiddle).toContainText('已核对候选与检查清单。');
      expect(await qaMiddle.locator(':scope > summary').innerText()).toBe(qaSummaryBefore, 'expanding QA middle process keeps the exact same summary');
      const qaResult = qaMiddle.locator('.exec-tool-result').first();
      await expect(qaResult).toContainText('QA 判定：通过');
      await expect(qaResult).not.toContainText('"outcome"');

      // Full prompt remains available on demand once from the input card.
      const promptFold = dev.locator('details.role-run-prompt-fold');
      await expect(promptFold).toHaveCount(1);
      await expect(promptFold).not.toHaveAttribute('open', '');
      await promptFold.locator('summary').click();
      await expect(promptFold).toContainText('你是开发。');
      await expect(promptFold).toContainText('请修复登录按钮。');

      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await expect(detail).toBeVisible();
        expect(await detail.evaluate(node => node.scrollWidth <= node.clientWidth), String(width)).toBe(true);
        await expect(devMiddle).toContainText('已完成修复并补充测试。');
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });

  test('a lazy step response arriving after a refresh still fills the same completed run', async ({ page }) => {
    const f = await fixture();
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    try {
      await login(page, f);
      await page.goto(f.h.admin + '/#/tasks/t-io');
      await page.locator('#task-diagnostics-summary').click();
      await page.route('**/api/tasks/t-io/runs/run-dev/steps', async route => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      });
      const dev = page.locator('#role-runs-list > details.role-run-fold').nth(1);
      const middle = dev.locator('details.role-middle-fold');
      await middle.locator(':scope > summary').click();
      await expect(middle).toContainText('正在读取本棒中间过程');
      // A refresh advances the task read version while the per-run steps request is still in flight.
      await page.getByRole('button', { name: '刷新任务', exact: true }).click();
      release();
      const refreshedMiddle = page.locator('#role-runs-list > details.role-run-fold').nth(1).locator('details.role-middle-fold');
      await expect(refreshedMiddle).toContainText('已完成修复并补充测试。');
      await expect(refreshedMiddle).not.toContainText('展开后读取本棒中间过程');
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
      await f.close();
    }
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
