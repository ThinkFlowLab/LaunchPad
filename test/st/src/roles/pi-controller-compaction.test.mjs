import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { evaluateDelivery } from '../../../../dist/tasks/acceptance.js';
import { runRole } from '../../../../dist/roles/run.js';
import { runTeam } from '../../../../dist/roles/team.js';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { roleApi } from '../../../../dist/roles/api.js';
import { controllerWorkspace, roleWorkspaces } from '../../../../dist/roles/workspace.js';
import { Redactor, stop } from '../../../../dist/agent/common.js';
import { commandTool, resolveCommandTimeout, runCommand } from '../../../../dist/agent/command.js';
import { runAgent } from '../../../../dist/agent/runtime.js';
import { piAdapter } from '../../../../dist/agent/pi.js';
import { memoryTool, memoryTools } from '../../../../dist/memory/project.js';
import { taskTraceAccess } from '../../../../dist/memory/access.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { persistentCliStateWorkspaceId } from '../../../../dist/harness/container-session.js';
import { eventWork } from '../../../../dist/tasks/event-adapters.js';
import { runEventTeam } from '../../../../dist/tasks/event-run.js';
import '../../../../dist/releases/notes.js';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import { seed as seedTable } from '../../../fixtures/store.mjs';
import '../../../fixtures/scripted-driver.mjs';
import {
  sdk,
  skip,
  text,
  results,
  call,
  entryFixture,
  finishReviewTool,
  validateReviewSubmission,
  createPiTestStore,
} from '../../../fixtures/pi-controller-fixture.mjs';

test('Pi local command execution honors the configured cap, reports it, and retains background servers', { skip, timeout: 90000 }, async t => {
  const previous = process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS;
  process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS = '450';
  t.after(() => { if (previous === undefined) delete process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS; else process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS = previous; });
  const commands = [
    { command: 'cat ../agent/live.json' },
    { command: 'cat ../agent/live.json', timeout_seconds: 400 },
    { command: 'cat ../agent/live.json', timeout_seconds: 900 },
    { command: `node -e 'const fs=require("node:fs"),s=require("node:http").createServer((q,r)=>r.end("pi-ready"));s.listen(0,"127.0.0.1",()=>fs.writeFileSync("port",String(s.address().port)))' > service.log 2>&1`, keep_background: true, timeout_seconds: 400 },
    // The background snapshot can precede the listen callback that publishes the port.
    {
      command: `until [ -s port ]; do sleep 0.05; done
        node -e 'fetch("http://127.0.0.1:"+require("node:fs").readFileSync("port","utf8")).then(r=>r.text()).then(console.log)'`,
      timeout_seconds: 10,
    },
    { command: 'until [ -f worker-go ]; do sleep 0.05; done; printf worker-complete; exit 8', keep_background: true, timeout_seconds: 30 },
    { command: 'touch worker-go; sleep 1; printf independent' },
  ];
  let received = false;
  const f = await entryFixture(t, 'task.request', body => {
    received ||= body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Background command update') && JSON.stringify(m.content).includes('worker-complete'));
    const count = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === 'run_command').length;
    return count < commands.length ? call('run_command', commands[count]) : call('finish_review', { summary: 'Verified local commands', findings: [] });
  });
  const cmdTool = commandTool(null, 'Run verification commands.', 450);
  const out = await runAgent({
    store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Verify commands', prompt: '{}',
    tools: [cmdTool, finishReviewTool],
    adapter: piAdapter({
      store: f.store, taskId: f.task.id, task: f.task, guard: f.guard, workspace: f.workspace, redactor: f.redactor,
      config: {
        system: 'Verify commands', prompt: '{}', tools: [cmdTool, finishReviewTool], finish_tools: ['finish_review'], control_tools: [],
        workspace_id: f.task.workspace_id,
        capabilities: { workspace: { read: true, write: true, notes: false, shell: true }, github: { permissions: {}, publication: 'none' }, agents: false, writes: [] },
        command_timeout: { default_seconds: null, max_seconds: 450 },
      },
      offered: name => ['run_command', 'finish_review'].includes(name),
      complete: state => state.result,
    }),
  });
  assert.equal(out.summary, 'Verified local commands');
  const done = f.logs.filter(l => l.type === 'tool' && l.name === 'run_command').map(l => l.result);
  assert.equal(done.length, 7);
  assert.equal(done[5].running, true);
  assert.equal(done[6].output.trim(), 'independent');
  assert.equal(received, true);
  const updates = f.logs.filter(l => l.type === 'background_command');
  assert.deepEqual(updates.map(event => [event.reason, event.exit_code]), [['exit', 8]]);
  assert.equal(copyAll(f.store, "SELECT data FROM task_history WHERE task_id=? AND type='background_command'", f.task.id).length, 1);
  assert.equal((await auditAll(f.store, "SELECT action FROM audit WHERE action='task.background_command'")).length, 1);
  assert.deepEqual(done.slice(0, 3).map(r => JSON.parse(r.output).timeout_ms), [null, 400000, 450000]);
  assert.equal(done[2].timeout_notice.requested_seconds, 900); assert.equal(done[2].timeout_notice.max_seconds, 450);
  assert.equal(done[3].running, true); assert.equal(done[4].output.trim(), 'pi-ready');
});

// The SDK reads the generated file, so this covers the actual runner contract as well as the provider boundary.
import {ModelCatalog} from '../../../../dist/models/catalog.js';
import { auditAll, copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
for (const matched of [false,true]) test(`Pi receives selected model capabilities and output budget (catalog=${matched})`, {skip,timeout:90000}, async t=>{
  const f=await entryFixture(t,'task.request',()=>call('finish_review',{summary:'Verified report',findings:[]}));
  if(matched){
    await seedTable(f.store, "UPDATE models SET model_name='deepseek-flash' WHERE id='m'");
    const catalog=new ModelCatalog(f.store,async()=>new Response(JSON.stringify({deepseek:{models:{'deepseek-flash':{id:'deepseek-flash',name:'DeepSeek Flash',canonical_model_id:'deepseek/deepseek-flash',attachment:false,reasoning:true,limit:{context:1048576,output:393216},modalities:{input:['text'],output:['text']}}}}})));await catalog.refresh();
  }
  await runRole(
    {store:f.store,task:f.task,redactor:f.redactor,guard:f.guard,system:'Review',prompt:'{}',tools:[finishReviewTool],finish:{name:'finish_review',validate:v=>v}},
    'dev',undefined,undefined,{prepare:controllerWorkspace(f.workspace)},
  );
  const runtime=JSON.parse(copyGet(f.store, "SELECT runtime FROM role_instances WHERE task_id='t' AND role='dev'").runtime);
  const config=JSON.parse(readFileSync(`${f.root}/tasks/${runtime.workspace_id}/agent/models.json`,'utf8')).providers['department-proxy'].models[0];
  assert.equal(config.contextWindow,matched?1048576:128000);assert.equal(config.maxTokens,matched?393216:32768);assert.equal(config.reasoning,matched);
  assert.equal(f.bodies[0].max_completion_tokens??f.bodies[0].max_tokens,matched?393216:32768);
});

// Safe shutdown (#1463) with the real Pi SDK: the update is requested while Dev's tool call runs. The call finishes and
// its result is recorded; Dev's next model request is held and never sent; Dev and the Manager waiting on its delegation
// stop with their sessions saved. After the restart the Manager's session reopens, its delegation is answered with Dev's
// real result (Dev's own session reopened and continued from its recorded result), and both continue with the short
// continue message instead of their full prompts. No tool runs twice and no model request is lost.
test('a real Pi Manager and Dev paused mid-delegation continue after a restart without repeating a tool', { skip, timeout: 180000 }, async t => {
  const { safeShutdown, maintenanceResumeMessage } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-pause-')), store = await createPiTestStore(root), manager = new LocalManager('101', root), bodies = [];
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const lastUser = body => text(body.messages.filter(m => m.role === 'user').at(-1)?.content);
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const tools = body.tools.map(t => t.function.name), done = results(body.messages), ref = done.find(r => r.result_ref)?.result_ref;
    let message;
    if (tools.includes('nominate_delivery')) message = ref ? call('nominate_delivery', { result_ref: ref }) : call('delegate_role', { role: 'dev', purpose: 'Implement the contract', refs: ['task:t'] });
    else if (!done.length) {
      // The update is requested while Dev's first step is on its way: the tool call it carries still runs.
      if (!safeShutdown.pausing) safeShutdown.begin({ waitMs: 120000, by: 'test' });
      message = call('read_task_record', { ref: /task_history:\d+/.exec(JSON.stringify(body.messages))[0] });
    } else message = call('finish', { summary: 'implemented by dev' });
    replyChatCompletion(res, message, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening'); t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'pi-pause-key' }, 'model:m'), 'now');
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'pi pause fixture', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
  await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'), { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager' }] });
  const reads = () => copyGet(store, "SELECT count(*) n FROM task_history WHERE type='role_record_read'").n;
  const finish = { type: 'function', function: { name: 'finish', description: 'Submit the result', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false } } };
  const team = () => {
    const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {};
    const workspace = new Workspace(store, manager, task, redactor, guard, () => {});
    return runTeam({ store, task, redactor, guard, system: 'Task execution', prompt: '{}', tools: [finish], finish: { name: 'finish', validate: v => v }, maxTurns: 8 },
      { prepare: async () => {}, controller: controllerWorkspace(workspace), worker: controllerWorkspace(workspace) });
  };

  await assert.rejects(team(), error => error.code === 'maintenance_paused');
  const devBodies = () => bodies.filter(b => !b.tools.some(t => t.function.name === 'nominate_delivery'));
  assert.equal(reads(), 1, 'the tool call the delivered response carried ran');
  assert.equal(devBodies().length, 1, 'Dev\'s next request was held, never sent');
  const runs = copyAll(store, 'SELECT role,status,stop_reason FROM task_runs WHERE role IS NOT NULL ORDER BY rowid');
  assert.deepEqual(runs.map(r => [r.role, r.status, r.stop_reason]), [['manager', 'stopped', 'maintenance_paused'], ['dev', 'stopped', 'maintenance_paused']]);
  assert.equal(copyGet(store, "SELECT status FROM role_assignments").status, 'paused');
  for (const role of ['manager', 'dev']) {
    const instance = copyGet(store, 'SELECT harness_state,runtime FROM role_instances WHERE role=?', role), state = JSON.parse(instance.harness_state);
    assert.ok(state.sessionId && existsSync(state.transcript), `${role} keeps its session binding and file`);
    const agent = JSON.parse(readFileSync(join(root, 'tasks', JSON.parse(instance.runtime).workspace_id, 'agent', 'state.json'), 'utf8'));
    assert.equal(agent.state, 'stopped', `${role}'s Pi process was stopped at its safe point`);
  }

  safeShutdown.reset();
  const result = await team();
  assert.equal(result.summary, 'implemented by dev');
  assert.equal(reads(), 1, 'no tool ran twice');
  const resumedDev = devBodies().at(-1);
  assert.equal(devBodies().length, 2);
  assert.equal(lastUser(resumedDev), maintenanceResumeMessage, 'Dev continues with the continue message');
  assert.deepEqual(results(resumedDev.messages).map(r => typeof r.content), ['string'], 'Dev\'s recorded tool result is in its reopened session');
  const resumedManager = bodies.filter(b => b.tools.some(t => t.function.name === 'nominate_delivery')).at(-1);
  assert.equal(lastUser(resumedManager), maintenanceResumeMessage);
  assert.ok(results(resumedManager.messages).some(r => typeof r.result_ref === 'string'), 'the Manager gets its delegation\'s real result, not a synthetic one');
  assert.ok(!JSON.stringify(resumedManager.messages).includes('No result provided'));
  assert.deepEqual(copyAll(store, 'SELECT status FROM role_assignments').map(r => r.status), ['completed'], 'the same assignment continued');
  const recovered = copyAll(store, "SELECT role,recovery_mode FROM task_runs WHERE role IS NOT NULL AND status='succeeded' ORDER BY rowid");
  assert.deepEqual(recovered.map(r => [r.role, r.recovery_mode]), [['manager', 'native_resume'], ['dev', 'native_resume']]);
});

// #428: Independent QA (evaluator on Pi) paused during safe shutdown resumes its own paused Pi session cleanly instead
// of failing admission with unsupported_capability: fresh_context; legacy pre-upgrade paused state (without run_id)
// also resumes via session_bound proof, while a changed candidate discards stale state and starts a fresh evaluation.
test('real Pi independent QA paused during safe shutdown resumes without fresh_context refusal and isolates new candidates (#428)', { skip, timeout: 180000 }, async t => {
  const { safeShutdown, maintenanceResumeMessage } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-qa-pause-')), store = await createPiTestStore(root), manager = new LocalManager('101', root), bodies = [];
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const lastUser = body => text(body.messages.filter(m => m.role === 'user').at(-1)?.content);
  let pauseNextToolTurn = false;
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const done = results(body.messages);
    let message;
    if (!done.length) {
      if (pauseNextToolTurn && !safeShutdown.pausing) {
        pauseNextToolTurn = false;
        safeShutdown.begin({ waitMs: 120000, by: 'test' });
      }
      message = call('read_task_history', { offset: 0, limit: 5 });
    } else {
      message = call('submit_acceptance', { pass: true, issues: [] });
    }
    replyChatCompletion(res, message, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening'); t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi-qa','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'pi-qa-pause-key' }, 'model:m'), 'now');
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  const workspaceId = randomBytes(24).toString('hex');
  await seedTable(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,attempt,generation,workspace_id) VALUES('t','101','task.request','running','acceptance','qa pause fixture','{}',1,?,?)", environment.generation, workspaceId);
  const records = new TaskRecords(store);
  await records.contract('t', { goal: 'verify fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'report' });
  await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'), { expected_revision: 0, enabled: true, roles: [{ role_id: 'qa' }] });
  const initTask = copyGet(store, "SELECT * FROM tasks WHERE id='t'");
  assert.equal((await new Workspace(store, manager, initTask, new Redactor(), async () => {}, () => {}).call('init', { type: 'workspace_init' })).initialized, true);
  const runQa = () => {
    const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {};
    const workspace = new Workspace(store, manager, task, redactor, guard, () => {});
    return evaluateDelivery(store, task, workspace, redactor, guard, false);
  };
  const evidenceCount = () => Number(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='acceptance_evidence'").n);

  // Scenario 1: QA paused mid-evaluation resumes its own Pi session cleanly without repeating tool calls or recording acceptance_fault.
  await records.submit('t', [{ kind: 'report', reference: 'report-1.md', version: 'v1', content: { summary: 'first report' } }], [], { summary: 'first report' });
  pauseNextToolTurn = true;
  await assert.rejects(runQa(), error => error.code === 'maintenance_paused');
  assert.equal(bodies.length, 1, 'QA paused before its second model request');
  assert.equal(evidenceCount(), 1, 'the in-flight QA inspection tool completed before pausing');
  assert.equal(Number(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='acceptance_fault'").n), 0, 'maintenance pause is not an acceptance fault');
  assert.equal(Number(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='acceptance_paused'").n), 1);
  const pausedQaRun = copyGet(store, "SELECT id,status,stop_reason FROM task_runs WHERE task_id='t' AND role='qa' ORDER BY rowid DESC LIMIT 1");
  const pausedVerificationRun = copyGet(store, "SELECT status,stop_reason FROM task_runs WHERE task_id='t' AND kind='verification' ORDER BY rowid DESC LIMIT 1");
  assert.deepEqual([pausedQaRun.status, pausedQaRun.stop_reason], ['stopped', 'maintenance_paused']);
  assert.deepEqual([pausedVerificationRun.status, pausedVerificationRun.stop_reason], ['stopped', 'maintenance_paused']);
  const pausedInstance = copyGet(store, "SELECT harness_state FROM role_instances WHERE task_id='t' AND role='qa'");
  const pausedState = JSON.parse(pausedInstance.harness_state);
  assert.ok(pausedState.sessionId && existsSync(pausedState.transcript), 'QA keeps its Pi session binding and transcript file');
  assert.equal(pausedState.run_id, pausedQaRun.id, 'evaluator harness_state is stamped with its run_id');

  safeShutdown.reset();
  const verdict1 = await runQa();
  assert.equal(verdict1.outcome, 'pass');
  assert.equal(bodies.length, 2);
  assert.equal(evidenceCount(), 1, 'resumed QA did not repeat its completed read_task_history tool');
  assert.equal(lastUser(bodies.at(-1)), maintenanceResumeMessage, 'resumed QA continues with the maintenance resume message');
  const resumedQaRun = copyGet(store, "SELECT id,status,recovery_mode,protocol_recovery,resume_from_run_id,admission FROM task_runs WHERE task_id='t' AND role='qa' ORDER BY rowid DESC LIMIT 1");
  assert.deepEqual([resumedQaRun.status, resumedQaRun.recovery_mode, resumedQaRun.protocol_recovery, resumedQaRun.resume_from_run_id], ['succeeded', 'native_resume', 'native_resume', pausedQaRun.id]);
  const resumedAdmission = JSON.parse(resumedQaRun.admission);
  assert.equal(resumedAdmission.admitted, true);
  assert.equal(resumedAdmission.provided.fresh_context.ok, true);
  assert.equal(resumedAdmission.provided.fresh_context.basis, 'maintenance_paused_resume:' + pausedQaRun.id);

  // Scenario 2: Legacy pre-upgrade paused QA state (no run_id in harness_state) still resumes via session_bound proof.
  await records.submit('t', [{ kind: 'report', reference: 'report-2.md', version: 'v2', content: { summary: 'second report' } }], [], { summary: 'second report' });
  pauseNextToolTurn = true;
  await assert.rejects(runQa(), error => error.code === 'maintenance_paused');
  const legacyState = JSON.parse(copyGet(store, "SELECT harness_state FROM role_instances WHERE task_id='t' AND role='qa'").harness_state);
  delete legacyState.run_id;
  await seedTable(store, "UPDATE role_instances SET harness_state=? WHERE task_id='t' AND role='qa'", JSON.stringify(legacyState));
  safeShutdown.reset();
  const verdict2 = await runQa();
  assert.equal(verdict2.outcome, 'pass');
  assert.equal(lastUser(bodies.at(-1)), maintenanceResumeMessage);
  assert.equal(copyGet(store, "SELECT recovery_mode FROM task_runs WHERE task_id='t' AND role='qa' ORDER BY rowid DESC LIMIT 1").recovery_mode, 'native_resume');

  // Scenario 3: If the candidate changes after QA was maintenance_paused, QA discards the old candidate's session
  // and starts a clean fresh_evaluation instead of resuming stale context or failing admission.
  await records.submit('t', [{ kind: 'report', reference: 'report-3.md', version: 'v3', content: { summary: 'third report' } }], [], { summary: 'third report' });
  pauseNextToolTurn = true;
  await assert.rejects(runQa(), error => error.code === 'maintenance_paused');
  const staleSessionId = JSON.parse(copyGet(store, "SELECT harness_state FROM role_instances WHERE task_id='t' AND role='qa'").harness_state).sessionId;
  await records.submit('t', [{ kind: 'report', reference: 'report-4.md', version: 'v4', content: { summary: 'fourth report' } }], [], { summary: 'fourth report' });
  safeShutdown.reset();
  const bodiesBeforeFresh = bodies.length;
  const verdict4 = await runQa();
  assert.equal(verdict4.outcome, 'pass');
  const freshRun = copyGet(store, "SELECT recovery_mode,admission FROM task_runs WHERE task_id='t' AND role='qa' ORDER BY rowid DESC LIMIT 1");
  assert.equal(freshRun.recovery_mode, 'fresh_evaluation');
  assert.equal(JSON.parse(freshRun.admission).provided.fresh_context.basis, 'empty_session');
  assert.notEqual(lastUser(bodies[bodiesBeforeFresh]), maintenanceResumeMessage, 'new candidate receives full fresh QA prompt');
  assert.notEqual(JSON.parse(copyGet(store, "SELECT harness_state FROM role_instances WHERE task_id='t' AND role='qa'").harness_state).sessionId, staleSessionId, 'new candidate starts a brand new Pi session');
});

test('Pi gives unmatched reasoning model variants 32768 output ceiling and transparently downgrades on upstream 400 max_tokens limit', { skip, timeout: 90000 }, async t => {
  const { clearOutputTokenCapCache } = await import('../../../../dist/models/output-limit.js');
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const root = mkdtempSync(join(tmpdir(), 'bot-pi-downgrade-')), store = await createPiTestStore(root), manager = new LocalManager('101', root);
  const bodies = [], logs = [];
  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway never forwards internal x-bot-compaction header upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const limit = body.max_completion_tokens ?? body.max_tokens;
    if (limit > 8192) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]' } }));
      return;
    }
    replyChatCompletion(res, call('finish_review', { summary: 'Downgraded cleanly', findings: [] }), { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 }, model: body.model });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'entry-fixture-key' }, 'model:m'), 'now');
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'reasoning default', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'Check downgrade', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  await authorizeKnowledgeTask(store);
  await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  await seedTable(store, "UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runRole(
    { store, task, redactor, guard, system: 'Review', prompt: '{}', tools: [finishReviewTool], finish: { name: 'finish_review', validate: v => v } },
    'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
  );
  assert.equal(out.result.summary, 'Downgraded cleanly');
  const runtime = JSON.parse(copyGet(store, "SELECT runtime FROM role_instances WHERE task_id='t' AND role='dev'").runtime);
  const config = JSON.parse(readFileSync(`${root}/tasks/${runtime.workspace_id}/agent/models.json`, 'utf8')).providers['department-proxy'].models[0];
  assert.equal(config.maxTokens, 32768);
  assert.equal(config.reasoning, true);
  assert.equal(bodies.length, 2, 'first request sent 32768, second transparently retried with 8192');
  assert.equal(bodies[0].max_completion_tokens ?? bodies[0].max_tokens, 32768);
  assert.equal(bodies[1].max_completion_tokens ?? bodies[1].max_tokens, 8192);
});

test('Pi compaction falls back deterministically when LLM summarization truncates at token cap and finishes the run instead of failing with agent_compaction_failed', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-fallback-')), store = await createPiTestStore(root), manager = new LocalManager('101', root);
  const bodies = [], logs = [];
  let mainTurn = 0, compactionAttempts = 0;

  const sendSse = (res, delta, finishReason, usage, modelName) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-compact', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-compact', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  };

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk and return a reference handle.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway never forwards internal x-bot-compaction header upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      compactionAttempts++;
      // Simulate a reasoning model burning its entire output cap on thinking and hitting finish_reason='length'.
      sendSse(res, { reasoning_content: 'long reasoning chain that hits token limit...', content: '' }, 'length', { prompt_tokens: 4000, completion_tokens: 8192 }, body.model);
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    if (mainTurn === 5) {
      // Trigger Pi overflow recovery compaction.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 70000 tokens.' } }));
      return;
    }
    // After deterministic fallback compaction, the checkpoint notice and preserved handle must appear in context!
    const allText = body.messages.map(m => text(m.content)).join('\n');
    assert.match(allText, /Context Compaction Fallback Notice/);
    assert.match(allText, /results\/chunk-1\.utf8/);
    replyChatCompletion(res, call('finish_review', { summary: 'Completed after deterministic compaction fallback', findings: [] }), { stream: Boolean(body.stream), usage: { prompt_tokens: 2000, completion_tokens: 40 }, model: body.model });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'compact-fixture-key' }, 'model:m'), 'now');
  await saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'compaction fallback', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'Continue past compaction failure', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  await authorizeKnowledgeTask(store);
  await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  await seedTable(store, "UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runRole(
    {
      store, task, redactor, guard,
      system: 'Review and finish.',
      prompt: 'Inspect chunks 1..4 and finish_review.',
      maxTurns: 6,
      tools: [inspectTool, finishReviewTool],
      grants: name => name === 'inspect_chunk' ? true : undefined,
      execute: async (name, args) => name === 'inspect_chunk'
        ? { file: `results/chunk-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'a'.repeat(24000), tail: 'end' }
        : { error: 'unknown' },
      finish: { name: 'finish_review', validate: v => v },
    },
    'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
  );
  assert.equal(out.result.summary, 'Completed after deterministic compaction fallback');
  assert.ok(compactionAttempts >= 1, 'Pi attempted LLM compaction');
  assert.ok(logs.some(event => event.type === 'compaction_fallback'), 'compaction_fallback event was recorded in task logs');
});

test('Pi still fails with agent_context_too_large when the request still overflows after deterministic fallback compaction', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-overflow-')), store = await createPiTestStore(root), manager = new LocalManager('101', root);
  const logs = [];
  let mainTurn = 0;

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking...' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 3000, completion_tokens: 8192 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    // Always overflow both before and after fallback compaction -> must fail as agent_context_too_large.
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 75000 tokens.' } }));
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'overflow-fixture-key' }, 'model:m'), 'now');
  await saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'double overflow', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'Verify true overflow', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  await authorizeKnowledgeTask(store);
  await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  await seedTable(store, "UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  await assert.rejects(
    runRole(
      {
        store, task, redactor, guard,
        system: 'Review.',
        prompt: 'Inspect chunks 1..4.',
        tools: [inspectTool, finishReviewTool],
        grants: name => name === 'inspect_chunk' ? true : undefined,
        execute: async (_name, args) => ({ file: `results/big-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'b'.repeat(24000), tail: 'end' }),
        finish: { name: 'finish_review', validate: v => v },
      },
      'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
    ),
    error => error.code === 'agent_context_too_large' && error.state === 'failed',
  );
  assert.ok(logs.some(event => event.type === 'compaction_fallback'));
});

test('Pi compaction sends x-bot-compaction to gateway, suppressing service.text/service.responded and request accounting without leaking the header upstream', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-service-')), store = await createPiTestStore(root), manager = new LocalManager('101', root);
  const logs = [], streamedTexts = [];
  let mainTurn = 0, compactionAttempts = 0, sawCompactionResponse = false, checkingCompactionResponse = false, compactionCalledResponded = false;

  const sendSse = (res, delta, finishReason, usage, modelName) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-svc', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-svc', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  };

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway strips internal x-bot-compaction before forwarding upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      compactionAttempts++;
      // Return a valid visible compaction summary so Pi completes LLM compaction and streams text through the gateway.
      sendSse(res, { content: '## Goal\nINTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM\n## Progress\nChecked chunks 1..4.' }, 'stop', { prompt_tokens: 3000, completion_tokens: 60 }, body.model);
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    if (mainTurn === 5) {
      // Trigger Pi overflow recovery compaction.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 70000 tokens.' } }));
      return;
    }
    sendSse(res, { content: 'FINAL_SERVICE_REPLY' }, 'stop', { prompt_tokens: 1800, completion_tokens: 20 }, body.model);
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'svc-fixture-key' }, 'model:m'), 'now');
  await saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'service compaction suppression', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runAgent({
    store, task, redactor, guard, system: 'Service assistant.', prompt: 'Inspect chunks 1..4 then answer.',
    tools: [inspectTool],
    adapter: piAdapter({
      store, taskId: task.id, task, guard, workspace, redactor,
      maxRequests: 6,
      config: {
        system: 'Service assistant.', prompt: 'Inspect chunks 1..4 then answer.',
        accept_turn_result: true,
        tools: [inspectTool], finish_tools: [], control_tools: ['inspect_chunk'],
        workspace_id: task.workspace_id,
        capabilities: { workspace: { read: false, write: false, notes: false, shell: false }, github: { permissions: {}, publication: 'none' }, agents: false, writes: [] },
      },
      offered: name => name === 'inspect_chunk',
      control: async (_name, args) => ({ result: { file: `results/svc-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'c'.repeat(24000), tail: 'end' } }),
      inspect: msg => {
        if (String(msg?.content ?? '').includes('INTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM')) {
          sawCompactionResponse = true;
          checkingCompactionResponse = true;
          queueMicrotask(() => { checkingCompactionResponse = false; });
        }
      },
      service: {
        steer: () => [],
        boundary: async () => ({}),
        text: async delta => { streamedTexts.push(delta); },
        responded: () => {
          if (checkingCompactionResponse) compactionCalledResponded = true;
        },
        retry: async () => {},
      },
      complete: state => state.result,
    }),
  });
  assert.ok(compactionAttempts >= 1, 'Pi ran LLM compaction through the gateway');
  assert.equal(sawCompactionResponse, true, 'gateway observed the compaction response completion');
  assert.match(String(out?.text ?? out), /FINAL_SERVICE_REPLY/);
  const combinedStream = streamedTexts.join('');
  assert.match(combinedStream, /FINAL_SERVICE_REPLY/, 'normal assistant reply still streams to service.text');
  assert.doesNotMatch(combinedStream, /INTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM/, 'compaction summary must never stream to service.text');
  assert.equal(compactionCalledResponded, false, 'onResponseComplete must not call service.responded for compaction responses');
});

test('Pi compaction enforces unified 8192 wire cap across service/project roles, injects overwrite instructions, and bounds oversized summaries (#575)', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const { MAX_COMPACTION_SUMMARY_CHARS } = await import('../../../../runner/compaction-fallback.mjs');
  const runCase = async ({ reasoning, serviceTurn = true, summarizerMode = 'compact' }) => {
    const root = mkdtempSync(join(tmpdir(), `bot-pi-compact-cap-${serviceTurn ? 'svc' : 'proj'}-${reasoning ? 'reason' : 'plain'}-${summarizerMode}-`));
    const store = await createPiTestStore(root), manager = new LocalManager('101', root);
    const logs = [], summarizerRequests = [];
    let mainTurn = 0;

    const sendSse = (res, delta, finishReason, usage, modelName) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-cap', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-cap', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
      res.end('data: [DONE]\n\n');
    };

    const inspectTool = {
      type: 'function',
      function: {
        name: 'inspect_chunk',
        description: 'Inspect a fixture chunk.',
        parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
      },
    };

    const model = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
      const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
      if (isSummarizer) {
        const requestedMax = body.max_completion_tokens ?? body.max_tokens;
        const promptText = body.messages.map(m => text(m.content)).join('\n');
        summarizerRequests.push({
          max_tokens: requestedMax,
          reasoning_effort: body.reasoning_effort ?? null,
          hasOverwriteInstructions: promptText.includes('Overwrite-in-place compact checkpoint') && promptText.includes('## Open Items & Current Goal'),
        });
        if (summarizerMode === 'length_truncate') {
          sendSse(res, { content: '## Open Items & Current Goal\nTruncated at 8K' }, 'length', { prompt_tokens: 3000, completion_tokens: requestedMax }, body.model);
          return;
        }
        if (summarizerMode === 'oversized') {
          const bloated = `## Open Items & Current Goal\nHEAD_ANCHOR_575\n\n${'z'.repeat(24000)}\n\n## Todo & Status\nTAIL_ANCHOR_575`;
          sendSse(res, { content: bloated }, 'stop', { prompt_tokens: 3000, completion_tokens: 6500 }, body.model);
          return;
        }
        sendSse(res, { content: '## Open Items & Current Goal\nCOMPACT_UNIFIED_SUMMARY_8K' }, 'stop', { prompt_tokens: 3000, completion_tokens: 600 }, body.model);
        return;
      }
      mainTurn++;
      if (mainTurn <= 4) {
        replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
        return;
      }
      if (mainTurn === 5) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 70000 tokens.' } }));
        return;
      }
      const serialized = JSON.stringify(body.messages);
      if (summarizerMode === 'length_truncate') {
        assert.match(serialized, /Context Compaction Fallback Notice/);
      } else if (summarizerMode === 'oversized') {
        assert.match(serialized, /HEAD_ANCHOR_575/);
        assert.match(serialized, /TAIL_ANCHOR_575/);
        assert.match(serialized, /compaction summary trimmed to stay bounded/);
        const summaryMsg = body.messages.find(m => text(m.content).includes('HEAD_ANCHOR_575'));
        assert.ok(summaryMsg && text(summaryMsg.content).length <= MAX_COMPACTION_SUMMARY_CHARS + 512, 'persisted compaction summary stays bounded');
      } else {
        assert.match(serialized, /COMPACT_UNIFIED_SUMMARY_8K/);
        assert.doesNotMatch(serialized, /Context Compaction Fallback Notice/);
      }
      if (serviceTurn) {
        sendSse(res, { content: 'FINAL_WIRE_VERIFIED_REPLY' }, 'stop', { prompt_tokens: 1800, completion_tokens: 20 }, body.model);
      } else {
        replyChatCompletion(res, call('finish_review', { summary: 'FINAL_WIRE_VERIFIED_REPLY', findings: [] }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1800, completion_tokens: 20 }, model: body.model });
      }
    });
    model.listen(0, '127.0.0.1'); await once(model, 'listening');
    try {
      await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
      await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
      await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'wide-model', store.secrets.seal({ value: 'svc-fixture-key' }, 'model:m'), 'now');
      await saveModelMetadata(store, 'm', { capabilities: { context_window: 600000, max_output_tokens: 65536, reasoning } });
      await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
      const environment = await manager.call('PUT', '/v1/projects/101');
      await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'service compaction wire cap', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
      const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
      assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

      const out = await runAgent({
        store, task, redactor, guard, system: serviceTurn ? 'Service assistant.' : 'Project reviewer.', prompt: 'Inspect chunks 1..4 then answer.',
        tools: serviceTurn ? [inspectTool] : [inspectTool, finishReviewTool],
        adapter: piAdapter({
          store, taskId: task.id, task, guard, workspace, redactor,
          maxRequests: 6,
          config: {
            system: serviceTurn ? 'Service assistant.' : 'Project reviewer.', prompt: 'Inspect chunks 1..4 then answer.',
            accept_turn_result: serviceTurn,
            tools: serviceTurn ? [inspectTool] : [inspectTool, finishReviewTool],
            finish_tools: serviceTurn ? [] : ['finish_review'],
            control_tools: ['inspect_chunk'],
            workspace_id: task.workspace_id,
            capabilities: { workspace: { read: false, write: false, notes: false, shell: false }, github: { permissions: {}, publication: 'none' }, agents: false, writes: [] },
          },
          offered: name => name === 'inspect_chunk' || (!serviceTurn && name === 'finish_review'),
          control: async (_name, args) => ({ result: { file: `results/svc-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'd'.repeat(24000), tail: 'end' } }),
          ...(serviceTurn ? { service: { steer: () => [], boundary: async () => ({}), text: async () => {}, responded: () => {}, retry: async () => {} } } : {}),
          complete: state => state.result,
        }),
      });
      assert.match(String(out?.summary ?? out?.text ?? out), /FINAL_WIRE_VERIFIED_REPLY/);
      assert.deepEqual(summarizerRequests.map(r => r.max_tokens), [8192]);
      assert.ok(summarizerRequests.every(r => r.reasoning_effort === null), 'openai-chat-completions disables reasoning_effort on the wire');
      assert.ok(summarizerRequests.every(r => r.hasOverwriteInstructions), 'summarizer receives overwrite-in-place compact instructions');
      if (summarizerMode === 'length_truncate') {
        assert.equal(logs.some(e => e.type === 'compaction_fallback'), true, 'truncating at unified 8192 falls back without 32K retry');
        assert.equal(logs.some(e => e.type === 'compaction_retry'), false, 'must not expand cap to 32768');
      } else if (summarizerMode === 'oversized') {
        assert.equal(logs.some(e => e.type === 'compaction_summary_trimmed'), true, 'oversized LLM summary records compaction_summary_trimmed');
        assert.equal(logs.some(e => e.type === 'compaction_fallback'), false);
      } else {
        assert.equal(logs.some(e => e.type === 'compaction_fallback'), false, 'compact model summary persists cleanly');
        assert.equal(logs.some(e => e.type === 'compaction_retry'), false);
      }
    } finally {
      await manager.recover();
      await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); });
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

  // 1. Chat-completions reasoning service turn uses unified 8192 cap (no 32768 escape hatch) and receives overwrite instructions.
  await runCase({ reasoning: true, serviceTurn: true, summarizerMode: 'compact' });
  // 2. Chat-completions non-reasoning service turn truncating at 8192 falls back directly without expanding to 32768.
  await runCase({ reasoning: false, serviceTurn: true, summarizerMode: 'length_truncate' });
  // 3. Project role (serviceTurn: false) also uses unified 8192 cap and overwrite instructions.
  await runCase({ reasoning: false, serviceTurn: false, summarizerMode: 'compact' });
  // 4. Oversized LLM summary (> 12K chars) is clamped before persistence instead of snowballing.
  await runCase({ reasoning: true, serviceTurn: true, summarizerMode: 'oversized' });
});
