import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { LocalManager } from '../../../dist/projects/local-manager.js';
import { server as github } from '../../fixtures/agent-server.mjs';
import { scriptedHarness } from '../../fixtures/scripted-driver.mjs';
import { emptyRepositoryFixture } from '../../fixtures/empty-repository-helpers.mjs';
import { copyGet, copyAll } from '../../fixtures/identity-copies.mjs';
import { seed } from '../../fixtures/store.mjs';

const reportText = 'Observed repository fact: calc.mjs contains the arithmetic implementation.';
const send = (res, message) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
};
const call = (name, args, id) => ({ role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'console-request-')), manager = new LocalManager('101', root);
  let h, engine, advance = false, releaseQA, startedQA;
  const qaGate = new Promise(resolve => { releaseQA = resolve; });
  const qaStarted = new Promise(resolve => { startedQA = resolve; });
  const requests = [];
  const provider = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()), accepting = body.tools.some(t => t.function.name === 'submit_acceptance');
    requests.push({ accepting, body });
    const names = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => c.function.name);
    if (body.tools.some(t => t.function.name === 'delegate_role')) {
      const results = body.messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
      const ref = results.find(result => result.result_ref)?.result_ref;
      if (!ref) return send(res, call('delegate_role', { role: 'dev', purpose: 'Produce the observed report', refs: [JSON.parse(body.messages[1].content).task_ref] }, 'delegate-report'));
      if (!names.includes('read_task_record')) return send(res, call('read_task_record', { ref }, 'read-report'));
      return send(res, call('nominate_delivery', { result_ref: ref }, 'nominate-report'));
    }
    if (accepting) {
      startedQA(); await qaGate;
      if (!names.includes('read_file')) return send(res, call('read_file', { path: 'report.md' }, 'qa-read'));
      const read = body.messages.some(m => m.role === 'tool' && m.content.includes(reportText));
      return send(res, call('submit_acceptance', { outcome: read ? 'pass' : 'insufficient_evidence',
        reason: read ? 'Read the report from the fixed candidate.' : 'The report could not be inspected.',
        gaps: read ? [] : ['Read the actual report'], residuals: [], core_complete: read,
        required_evidence_complete: read, acceptable_risk: read }, 'qa-verdict'));
    }
    if (!names.includes('read_file')) return send(res, call('read_file', { path: 'calc.mjs' }, 'read-source'));
    if (!names.includes('write_file')) return send(res, call('write_file', { path: 'report.md', content: reportText }, 'write-report'));
    return send(res, call('submit_report', { summary: 'Observed repository report', artifacts: [{ path: 'report.md', description: 'Repository observation' }], evidence: [], unknowns: [] }, 'deliver-report'));
  });
  const closeServer = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  const close = async () => {
    releaseQA(); await engine?.close(); await manager.recover(); await h?.stop();
    await closeServer(provider); await closeServer(github); rmSync(root, { recursive: true, force: true });
  };
  try {
    github.listen(0, '127.0.0.1'); await once(github, 'listening');
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    const githubUrl = 'http://127.0.0.1:' + github.address().port;
    h = await harness(undefined, manager, store => {
      engine = new TaskEngine(store, manager, githubUrl + '/github');
      const tick = engine.tick.bind(engine);
      // Hold scheduling until the real pause/retry round trip has completed; never fabricate task states.
      engine.tick = () => advance ? tick() : Promise.resolve();
      return { engine };
    });
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await fetch(githubUrl + '/fixture/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ github_token: a.token }) });
    const model = await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Lifecycle fixture',
      api_url: 'http://127.0.0.1:' + provider.address().port + '/v1', api_key: 'fixture-model-key' });
    expect(model.status).toBe(201);
    expect((await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.value.model.id, development_enabled: true })).status).toBe(200);
    const roles = (await admin('/api/repositories/101/roles')).value;
    expect((await admin('/api/repositories/101/roles', 'PUT', { expected_revision: roles.revision, enabled: false,
      // In process, on the test-only scripted driver (Manager and QA run only on Pi in production, #1337).
      roles: ['manager', 'dev', 'qa'].map(role_id => ({ role_id, harness_ref: { id: scriptedHarness } })) })).status).toBe(200);
    return { h, admin, password, requests, qaStarted, releaseQA, close,
      async startQueuedTasks() {
        advance = true;
        await engine.tick();
        // Keep the task promise in the array: completion depends on the test releasing QA.
        const work = engine.working('101');
        expect(work).toHaveLength(1);
        return work;
      } };
  } catch (error) { await close(); throw error; }
}

for (const width of [1440, 390]) test(`a new report survives pause/retry and shows its actual candidate, evidence and independent QA (${width}px)`, async ({ page }) => {
  test.setTimeout(60000);
  const f = await fixture(), errors = []; let running;
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width, height: 900 }); await page.goto(f.h.admin + '/#/projects/101/new-task');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByLabel('原始需求', { exact: true }).fill('Read the current repository and produce an observed report.');
    await page.getByLabel('任务目标', { exact: true }).fill('Report an inspected repository fact.');
    await page.getByLabel('工作范围（每行一项）', { exact: true }).fill('calc.mjs');
    await page.getByLabel('验收条件（每行一项）', { exact: true }).fill('The report names its source and passes independent inspection.');
    await page.getByRole('button', { name: '提交任务', exact: true }).click();
    await expect(page.getByRole('heading', { name: '任务已创建', exact: true })).toBeVisible();
    const commands = copyAll(f.h.store, "SELECT * FROM management_commands WHERE operation='task.create'"); expect(commands).toHaveLength(1);
    const id = JSON.parse(commands[0].result).id;
    await page.getByRole('button', { name: '查看已创建的任务', exact: true }).click();
    expect((await f.admin('/api/tasks/' + id + '/pause', 'POST', {})).status).toBe(201);
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    await expect(page.locator('#task-badges')).toContainText('已暂停');
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page.locator('#task-badges')).toContainText('待执行');
    [running] = await f.startQueuedTasks(); await f.qaStarted;
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    const dialog = page.locator('#task-view');
    await expect(dialog).toContainText('独立 QA 正在新的上下文里验收候选');
    const candidate = (await f.admin('/api/tasks/' + id)).value.task.structured.candidate;
    expect(candidate.artifacts.some(a => a.kind === 'report')).toBe(true);
    expect(candidate.evidence.some(e => e.source.startsWith('task_history:'))).toBe(true);
    f.releaseQA(); await running;
    await page.getByRole('button', { name: '刷新任务', exact: true }).click();
    await expect(page.locator('#task-badges')).toContainText('已完成');
    await expect(dialog).toContainText('独立 QA 对当前候选的验收已通过');
    await expect(dialog.locator('#role-runs-list .role-run-fold')).toHaveCount(3);
    await dialog.locator('#task-archive-summary').click();
    await expect(dialog).toContainText('没有写到 GitHub');
    await expect(dialog.getByRole('heading', { name: '任务结果', exact: true })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: '开发结果', exact: true })).toHaveCount(0);
    await expect(dialog.locator('.task-execution')).toContainText('主控 Manager');
    expect(copyAll(f.h.store, 'SELECT DISTINCT role FROM task_runs WHERE task_id=? AND role IS NOT NULL ORDER BY role', id).map(row => row.role)).toEqual(['dev', 'manager', 'qa']);
    await expect(dialog.locator('.task-execution')).not.toContainText('Pi 进程');
    const result = (await f.admin('/api/tasks/' + id)).value.task;
    expect(result.structured.acceptance.candidate_id).toBe(candidate.id);
    expect(result.structured.acceptance.outcome).toBe('pass');
    expect(f.requests.filter(r => r.accepting).some(r => r.body.messages.some(m => m.role === 'tool' && m.content.includes(reportText)))).toBe(true);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n).toBe(1);
    expect(copyGet(f.h.store, 'SELECT count(*) n FROM github_effects WHERE task_id=?', id).n).toBe(0);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.locator('.task-execution').evaluate(el => el.scrollIntoView({ block: 'start' }));
    if (width === 1440) {
      // At 200% desktop zoom the same 1440 physical pixels have 720 CSS pixels and DPR 2.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 450, deviceScaleFactor: 2, mobile: false });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => ({ width: innerWidth, dpr: devicePixelRatio }))).toEqual({ width: 720, dpr: 2 });
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(page.getByRole('button', { name: '关闭', exact: true })).toBeInViewport();
      await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach();
    }
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await page.goto(f.h.admin + '/#/projects/101/overview/tasks.all');
    const row = page.locator('.workbench-task-row').filter({ hasText: 'Read the current repository and produce an observed report.' });
    await expect(row).toHaveCount(1); await row.locator('button').first().click();
    await expect(page.locator('#task-badges')).toContainText('已完成'); expect(errors).toEqual([]);
  } finally { f.releaseQA(); await running; await f.close(); }
});

test.describe('failure-retry', () => {
  test('GitHub 写入返回 500 后，过程写明原因和处理办法，点「重试」只发布一次',async({page})=>{
    let fail=true;const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const h=await emptyRepositoryFixture(undefined,{github(path,send,res){
      if(!fail||!path.endsWith('/issues/1/comments')||res.req.method!=='POST')return false;
      fail=false;res.setHeader('X-GitHub-Request-Id','C5D4:3A2B:1');send({message:'Server Error'},500);return true;
    }});
    try{
      h.setBranch('ready');await h.run();await h.due();await h.run();
      await page.goto(h.adminBase);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(h.password);await page.getByRole('button',{name:'登录',exact:true}).click();
      await page.goto(h.adminBase+'/#/projects/101/overview/tasks');
      const row=page.locator('.workbench-task-row').first();await expect(row).toContainText('发布待确认');
      await row.locator('button').first().click();
      const timeline=page.locator('#role-runs-list');
      await expect(timeline).toContainText('暂停或失败 · 外部服务或网络波动');
      await expect(timeline).toContainText('GitHub 请求 POST /repos/fixture/project-101/issues/1/comments 返回 HTTP 500，写入结果尚未确认：Server Error（GitHub 请求 ID：C5D4:3A2B:1）');
      await expect(timeline).toContainText('暂停或失败 · GitHub 写入结果未知');
      await expect(page.locator('#task-side')).toContainText('点「重试」会先再查一次，确实没有才重新发送');
      await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await page.setViewportSize({width:1280,height:900});
      await page.locator('#task-actions').getByRole('button',{name:'重试',exact:true}).click();
      await expect(page.locator('#task-badges')).toContainText('已完成',{timeout:20000});expect(h.comments).toHaveLength(1);
      expect(errors).toEqual([]);
    }finally{await h.close();}
  });
});

test.describe('obsolete-attention', () => {
  // #713: a task the bot moved out of 待处理 says why in its timeline and its next step, and can still be retried by hand.
  test('自动移出待处理的任务写明原因，详情里仍可点「重试」',async({page})=>{
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const h=await emptyRepositoryFixture(undefined);
    try{
      h.setBranch('ready');
      await seed(h.store, "INSERT INTO tasks(id,repository_id,object_number,kind,status,error_code,summary,input,created_at,updated_at) VALUES('older-401','101',1,'task.request','waiting_permission','github_permission_401','First issue',?,'2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z')",JSON.stringify({generic:true,intent:'review',target:{type:'issue',number:1},title:'First issue'}));
      await seed(h.store, "INSERT INTO task_logs(id,task_id,content,created_at) VALUES('older-fault','older-401',?,'2026-11-01T00:00:00.000Z')",JSON.stringify({type:'fault',state:'waiting_permission',code:'github_permission_401',detail:'GitHub 请求 GET /repos/fixture/project-101/issues/1 返回 HTTP 401：Bad credentials'}));
      // The newer review of the same Issue starts and takes the older wait out of 待处理.
      await h.run();
      await page.goto(h.adminBase);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(h.password);await page.getByRole('button',{name:'登录',exact:true}).click();
      await page.goto(h.adminBase+'/#/tasks/older-401');
      const timeline=page.locator('#timeline'),obsolete=timeline.locator('.step-obsolete');
      // The original failure stays next to the dismissal, which names the state and code it left.
      await expect(timeline).toContainText('Bad credentials');
      await expect(obsolete).toContainText('自动移出待处理');await expect(obsolete).toContainText('原状态 waiting_permission（github_permission_401）');
      await expect(obsolete).toContainText('原因码 obsolete_superseded');
      await expect(page.locator('#task-next')).toContainText('已自动移出待处理，无需处理');
      await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await page.setViewportSize({width:1280,height:900});
      await page.locator('#task-actions').getByRole('button',{name:'重试',exact:true}).click();
      await expect(page.locator('#task-badges')).not.toContainText('已取消',{timeout:20000});
      expect(errors).toEqual([]);
    }finally{await h.close();}
  });
});

test.describe('workspace-choice', () => {
  // #769: the timeline shows which worktree a task worked in and who chose it: its agent, or the system at the first file it
  // needed.
  test('任务时间线写明用了哪个工作区、谁选的',async({page})=>{
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const h=await emptyRepositoryFixture(undefined);
    try{
      const log=async (task,n,content)=>await seed(h.store, 'INSERT INTO task_logs(id,task_id,content,created_at) VALUES(?,?,?,?)',`${task}-${n}`,task,JSON.stringify(content),`2026-11-15T13:0${n}:00.000Z`);
      const task=async (id,number,title)=>await seed(h.store, "INSERT INTO tasks(id,repository_id,object_number,kind,status,summary,input,created_at,updated_at) VALUES(?,'101',?,'review.issue','succeeded',?,'{}','2026-11-15T13:00:00.000Z','2026-11-15T13:09:00.000Z')",id,number,title);
      await task('chose-own',1,'Review with a reused worktree');await task('system-choice',3,'Review the system bound');
      await log('chose-own',1,{type:'workspace_chosen',decided_by:'agent',choice:'use',worktree_id:'7'.repeat(48),mode:'write',head:'a'.repeat(40),on_changes:'reset',saved_changes:{path:'../context/saved-changes-777777777777-aaaaaaaaaaaa.patch',count:2},
        detail:'执行 agent 选用 worktree 777777777777（写，提交 aaaaaaa），先还原，原有改动（2 个文件）已保存到 ../context/saved-changes-777777777777-aaaaaaaaaaaa.patch。'});
      await log('system-choice',1,{type:'workspace_chosen',decided_by:'system',choice:'create',worktree_id:'8'.repeat(48),mode:'read',head:'a'.repeat(40),detail:'系统新建 worktree 888888888888（读，提交 aaaaaaa）。'});
      await page.goto(h.adminBase);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(h.password);await page.getByRole('button',{name:'登录',exact:true}).click();
      await page.goto(h.adminBase+'/#/tasks/chose-own');
      const own=page.locator('#timeline li').filter({hasText:'选用 worktree'});
      await expect(own).toContainText('工作区');await expect(own).toContainText('自选');await expect(own).toContainText('原有改动（2 个文件）已保存到 ../context/saved-changes-');
      await page.goto(h.adminBase+'/#/tasks/system-choice');
      const system=page.locator('#timeline li').filter({hasText:'系统新建 worktree'});
      await expect(system).toContainText('工作区');await expect(system).toContainText('系统选择');
      await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    }finally{await h.close();}
  });
});

test.describe('empty-repository', () => {
  test('空仓库在列表和过程中等待首次提交，之后同一任务自动完成',async({page})=>{
    const h=await emptyRepositoryFixture(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    try{
      await h.run();await page.goto(h.adminBase);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(h.password);await page.getByRole('button',{name:'登录',exact:true}).click();await page.goto(h.adminBase+'/#/projects/101/overview/tasks');
      const row=page.locator('.workbench-task-row').first();await expect(row).toContainText('仓库还没有提交');await expect(row).not.toContainText('github_http_409');
      await row.locator('button').first().click();await expect(page.locator('#task-badges')).toContainText('仓库还没有提交');await expect(page.locator('#timeline')).toContainText('等待首次提交');await expect(page.locator('#timeline-live')).toHaveText('仓库还没有提交；默认分支出现提交后会自动继续。');await expect(page.locator('#timeline')).not.toContainText('任务暂停或失败');
      await expect(page.locator('#timeline .step-waiting')).toHaveCount(1);await expect(page.locator('#timeline .step-fault')).toHaveCount(0);await expect(page.locator('#task-side')).toContainText('等待原因');
      await page.setViewportSize({width:1440,height:1000});
      await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      // The detail view of a waiting task refreshes every 5 s, so allow more than one refresh to show the result.
      h.setBranch('ready');await h.due();await h.run();await expect(page.locator('#task-badges')).toContainText('已完成',{timeout:15000});await expect(page.locator('#role-runs-list')).toContainText('发布到 GitHub');expect(h.comments).toHaveLength(1);expect(copyGet(h.store, 'SELECT count(*) n FROM tasks').n).toBe(1);
      expect(errors).toEqual([]);
    }finally{await h.close();}
  });
});
