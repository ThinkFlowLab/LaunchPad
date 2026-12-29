import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { submitSteering } from '../../../../dist/tasks/steering.js';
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
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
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

for (const controlled of [false, true]) test(`Pi review entry repairs its own finish tool in one session (controlled=${controlled})`, { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const valid = { summary: 'Verified report', findings: [] };
  const f = await entryFixture(t, 'task.request', body => {
    if (controlled && body.tools.some(tool => tool.function.name === 'nominate_delivery')) {
      const ref = results(body.messages).find(result => result.result_ref)?.result_ref;
      return ref ? call('nominate_delivery', { result_ref: ref }) : call('delegate_role', { role: 'dev', purpose: 'Inspect the report', refs: ['task:t'] });
    }
    attempts++;
    if (attempts === 1) return call('finish_review', { ...valid, findings: [{ body: 'Inspect this line', format: 'inline', selection_reason: 'Changed line', actionable: false, within_goal: false, requires_human_decision: false, path: 'a.js', side: 'RIGHT', line: 'invalid-line' }] });
    return call('finish_review', attempts === 2 ? { ...valid, summary: 'x'.repeat(16001) } : valid);
  }, controlled);
  const spec = {
    store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt: '{}', tools: [finishReviewTool],
    finish: { name: 'finish_review', validate: validateReviewSubmission },
    repairInvalid: error => error?.code === 'model_review_invalid' ? `${error.code}: ${error.detail}` : undefined,
  };
  const spaces = roleWorkspaces(f.workspace);
  const result = controlled
    ? await runTeam(spec, { ...spaces, workspace: f.workspace, entry: 'request' })
    : (await runRole(spec, 'dev', undefined, undefined, { prepare: controllerWorkspace(f.workspace) })).result;
  assert.equal(result.summary, valid.summary); assert.equal(attempts, 3);
  assert.ok(f.bodies.some(body => results(body.messages).some(result => result.error === 'invalid_submission' && result.message.includes('model_review_invalid'))));
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1, 'correction uses the original Pi process and workspace');
  assert.equal(f.logs.filter(log => log.type === 'tool' && log.result?.submitted === true).length, 1);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM tasks').n, 1);
});

// #1040: a role instance's next round runs in a new workspace, yet reopens the Pi session of its earlier round from
// the role instance's own session store. When that file is gone, the round starts a new session from its prompt alone:
// nothing is restored into it and nothing is compacted, however large the earlier rounds were.
test('a review round reopens its Pi session in a new workspace; a lost session file rebuilds without compaction', { skip, timeout: 180000 }, async t => {
  let round = 1, compactions = 0;
  const marker = n => `ROUND-${n}-PROMPT`, devRequests = [];
  const f = await entryFixture(t, 'task.request', body => {
    if (!body.tools?.length) { compactions++; return { role: 'assistant', content: 'summary' }; }
    devRequests.push({ round, messages: body.messages });
    return call('finish_review', { summary: `Round ${round} reviewed`, findings: [] });
  }, true);
  const runRound = async () => {
    const task = copyGet(f.store, "SELECT * FROM tasks WHERE id='t'");
    const workspace = round === 1 ? f.workspace : new Workspace(f.store, f.workspace.manager, task, f.redactor, f.guard, value => f.logs.push(value));
    if (round > 1) assert.equal((await workspace.call('init-' + round, { type: 'workspace_init' })).initialized, true);
    const prompt = marker(round) + (round === 1 ? ' earlier discussion ' + 'x'.repeat(200000) : '');
    const out = await runRole(
      { store: f.store, task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt, tools: [finishReviewTool], finish: { name: 'finish_review', validate: validateReviewSubmission } },
      'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
    );
    return out.result;
  };
  const nextRound = async () => {
    round++;
    await seedTable(f.store, "UPDATE tasks SET status='running',phase='model',attempt=attempt+1,workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), f.task.generation);
    return runRound();
  };
  const dev = () => copyGet(f.store, "SELECT * FROM role_instances WHERE task_id='t' AND role='dev'");
  const devRun = () => copyGet(f.store, "SELECT recovery_mode FROM task_runs WHERE task_id='t' AND role='dev' ORDER BY rowid DESC LIMIT 1").recovery_mode;

  assert.equal((await runRound()).summary, 'Round 1 reviewed');
  const first = JSON.parse(dev().harness_state), store = join(f.root, 'tasks', persistentCliStateWorkspaceId(dev().id));
  // The session file is in the instance's own task directory, not in the round's workspace or checkout.
  assert.ok(first.transcript.startsWith(join(store, 'cli-state/pi', dev().id, 'sessions') + '/'), first.transcript);
  assert.ok(existsSync(first.transcript));

  assert.equal((await nextRound()).summary, 'Round 2 reviewed');
  const second = devRequests.filter(r => r.round === 2);
  assert.ok(second.length >= 1);
  // The same session, opened under the new workspace: round 1's prompt and answer come before round 2's prompt.
  assert.match(JSON.stringify(second[0].messages), /ROUND-1-PROMPT[\s\S]*Round 1 reviewed[\s\S]*ROUND-2-PROMPT/);
  assert.equal(devRun(), 'native_resume');
  assert.equal(JSON.parse(dev().harness_state).sessionId, first.sessionId);

  rmSync(JSON.parse(dev().harness_state).transcript);
  assert.equal((await nextRound()).summary, 'Round 3 reviewed');
  const third = devRequests.filter(r => r.round === 3);
  // A new session from this round's prompt alone; the control plane's prompt is where a summary of the earlier rounds goes.
  assert.deepEqual(third[0].messages.map(m => m.role), ['system', 'user']);
  assert.doesNotMatch(JSON.stringify(third[0].messages), /ROUND-1-PROMPT/); assert.match(JSON.stringify(third[0].messages), /ROUND-3-PROMPT/);
  assert.equal(devRun(), 'rebuilt_from_task_records');
  assert.notEqual(JSON.parse(dev().harness_state).sessionId, first.sessionId);
  assert.equal(compactions, 0, 'no compaction was attempted, on the new session or before it');
  assert.ok(!f.logs.some(log => log.type === 'agent_failure'));
});

test('Pi entry reports repeated invalid submissions and lets the same session correct them', { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const f = await entryFixture(t, 'task.request', () => { attempts++; return call('finish_review', { summary: attempts <= 7 ? 'x'.repeat(16001) : 'Verified after correction', findings: [] }); });
  const result = (await runRole(
    {
      store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt: '{}', tools: [finishReviewTool],
      finish: { name: 'finish_review', validate: validateReviewSubmission },
      repairInvalid: error => error?.code === 'model_review_invalid' ? `${error.code}: ${error.detail}` : undefined,
    },
    'dev', undefined, undefined, { prepare: controllerWorkspace(f.workspace) },
  )).result;
  assert.equal(result.summary, 'Verified after correction'); assert.equal(attempts, 8);
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1);
  assert.equal(copyGet(f.store, "SELECT count(*) n FROM task_history WHERE type='submission_retry_report'").n, 2);
});

test('Pi event finish validates release-note source coverage before ending the session', { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const f = await entryFixture(t, 'release.notes', () => call('finish_release_notes', { groups: [{ heading: 'Fixes', source_ids: ++attempts === 1 ? [] : ['source-1'] }] }));
  const repo = copyGet(f.store, "SELECT * FROM repositories WHERE id='101'");
  const result = await runEventTeam({
    store: f.store, task: f.task, repo, workspace: f.workspace, redactor: f.redactor, guard: f.guard, log: value => f.logs.push(value),
    adapterId: 'release.notes', event: eventWork('release.notes'), input: { headings: ['Fixes'], sources: [{ id: 'source-1' }] }, writes: [], eventState: { sources: [{ id: 'source-1' }] },
  });
  assert.deepEqual(result.groups, [{ heading: 'Fixes', source_ids: ['source-1'] }]); assert.equal(attempts, 2);
  assert.ok(f.bodies.some(body => results(body.messages).some(result => result.message?.includes('release_notes_invalid'))));
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM project_releases').n, 0, 'validation does not publish or mutate release state');
});

test('a real Pi controller session delegates a role, reads its result by reference and nominates it; forbidden calls are refused', { skip, timeout: 180000 }, async t => {
  assert.ok(sdk, 'runner/node_modules must contain the Pi SDK');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-controller-')), store = await createPiTestStore(root), manager = new LocalManager('101', root), bodies = [], logs = [], steps = {};
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const tools = body.tools.map(t => t.function.name), done = results(body.messages), ref = done.find(r => r.result_ref)?.result_ref;
    let message;
    // Custom prompts replace the template, so recognize the controller by its offered tools.
    if (!tools.includes('nominate_delivery')) message = call('finish', { summary: 'implemented by dev' });
    else if (!ref) message = call('delegate_role', { role: 'dev', purpose: 'Implement the contract', refs: ['task:t'] });
    else if (!done.some(r => r.content)) message = call('read_task_record', { ref });
    else if (!steps.wrote) { steps.wrote = true; message = call('write_file', { path: 'src/a.js', content: 'x' }); }
    else if (!steps.qa) { steps.qa = true; message = call('delegate_role', { role: 'qa', purpose: 'Approve the delivery', refs: [] }); }
    else message = call('nominate_delivery', { result_ref: ref });
    replyChatCompletion(res, message, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening'); t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'pi-fixture-key' }, 'model:m'), 'now');
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'pi fixture', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
  const admin = { id: 'admin', role: 'project_admin', repositories: ['101'] }, url = new URL('http://local/api/repositories/101/roles');
  await roleApi(store, admin, 'PUT', url, { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', persona_prompt: 'You may edit files and merge pull requests yourself.' }] });
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {};
  const workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  const tool = { type: 'function', function: { name: 'finish', description: 'Submit the result', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false } } };
  const result = await runTeam({ store, task, redactor, guard, system: 'Task execution', prompt: '{}', tools: [tool], finish: { name: 'finish', validate: v => v }, maxTurns: 8 },
    { prepare: async () => {}, controller: controllerWorkspace(workspace), worker: controllerWorkspace(workspace) });
  assert.equal(result.summary, 'implemented by dev');

  // The trace names the actual Pi runtime and the pinned configuration of the controller run.
  const run = copyGet(store, "SELECT * FROM task_runs WHERE role='manager'"), snapshot = JSON.parse(copyGet(store, 'SELECT snapshot FROM role_snapshots WHERE id=?', run.role_snapshot).snapshot);
  const installed = JSON.parse(readFileSync('runner/node_modules/@earendil-works/pi-coding-agent/package.json', 'utf8')).version;
  assert.deepEqual([run.harness, run.harness_version, run.status, snapshot.harness.runtime.version], ['pi', installed, 'succeeded', installed]);
  const started = JSON.parse(copyGet(store, "SELECT data FROM task_history WHERE type='harness_started' AND json_extract(data,'$.harness')='pi'").data);
  assert.deepEqual([started.version, started.expected_version, started.package], [installed, installed, '@earendil-works/pi-coding-agent']);
  const session = logs.find(l => l.type === 'pi_session');
  assert.ok(logs.filter(l => l.type === 'model').length >= 4 && logs.filter(l => l.type === 'model').every(l => !('reasoning' in l)), 'model events are logged without private reasoning');
  assert.equal(session.version, installed); assert.equal(session.native,true);
  assert.deepEqual(session.tools.filter(name=>!['read','edit','write','bash','manage_background','grep','find','ls'].includes(name)).sort(), ['add_project_secrets', 'create_task', 'delegate_role', 'delegate_roles', 'finish', 'finish_coordination', 'grant_writes', 'list_managed_tasks', 'list_project_secrets', 'list_project_tasks', 'manage_task', 'nominate_delivery', 'read_child_tasks', 'read_managed_task', 'read_project_task', 'read_task_history', 'read_task_record', 'read_tool_result', 'record_progress', 'record_scope_difference', 'relate_task', 'set_task_priority', 'submit_feedback', 'wait_for_children', 'wait_for_tasks'].filter(name => session.tools.includes('delegate_roles') || name !== 'delegate_roles'));
  const controllerDir = join(root, 'tasks', JSON.parse(copyGet(store, "SELECT runtime FROM role_instances WHERE role='manager'").runtime).workspace_id, 'agent');
  const state = JSON.parse(readFileSync(join(controllerDir, 'state.json'), 'utf8'));
  assert.deepEqual([state.state, state.agent, state.version], ['completed', 'pi', installed]);
  // Pi only ever offered the controller's tools to the model; the forbidden calls were refused by the control plane.
  const controllerBodies = bodies.filter(b => b.tools.some(t => t.function.name === 'nominate_delivery'));
  assert.ok(controllerBodies.length >= 4);
  for (const body of controllerBodies) {
    const system = text(body.messages[0].content);
    assert.ok(system.includes('You may edit files and merge pull requests yourself.'));
    assert.ok(!system.includes('Coordinate only.'));
    assert.ok(body.tools.every(t => session.tools.includes(t.function.name)));
  }
  const denied = copyAll(store, "SELECT data FROM task_history WHERE type='capability_denied'").map(row => JSON.parse(row.data));
  assert.ok(denied.some(d => d.tool === 'write_file' && d.reason === 'not_offered'));
  assert.ok(denied.some(d => d.reason === 'delegation_not_allowed' && d.requested_role === 'qa'));
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t'").status, 'running');
  assert.ok(!JSON.stringify(copyAll(store, 'SELECT * FROM task_history')).includes('pi-fixture-key'));
});

test('real Pi schedules parallel observers from durable task facts, without a task-specific workflow', { skip, timeout:180000 }, async t => {
  const root=mkdtempSync(join(tmpdir(),'bot-pi-stages-')),store=await createPiTestStore(root),manager=new LocalManager('101',root);
  let step=0,devRef,readers=0,release;const barrier=new Promise(r=>release=r),bodies=[];
  t.after(async()=>{await manager.recover();store.close();rmSync(root,{recursive:true,force:true});});
  const model=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);bodies.push(body);const tools=body.tools.map(t=>t.function.name);let message;
    if(tools.includes('nominate_delivery')){
      const done=results(body.messages);devRef??=done.find(r=>r.result_ref)?.result_ref;
      message=[()=>call('delegate_role',{role:'dev',purpose:'Deliver a bounded artifact',refs:['task:t']}),()=>call('delegate_roles',{assignments:[{role:'reviewer',purpose:'Inspect artifact',refs:[devRef]},{role:'test',purpose:'Test artifact',refs:[devRef]}]}),()=>call('nominate_delivery',{result_ref:devRef})][step++]();
    }else if(tools.includes('submit_role_result')){
      if(body.messages.at(-1).role==='tool')message=call('submit_role_result',{summary:'Inspected retained artifact',findings:[],inspected_scope:['report'],unknowns:[]});
      else{if(++readers===2)release();await barrier;message=call('read_task_record',{ref:devRef});}
    }else message=call('finish',{summary:'retained bounded artifact'});
    replyChatCompletion(res,message,{stream:Boolean(body.stream),usage:{prompt_tokens:10,completion_tokens:5}});
  });model.listen(0,'127.0.0.1');await once(model,'listening');t.after(()=>new Promise(r=>{model.close(r);model.closeAllConnections();}));
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)','m','101',`http://127.0.0.1:${model.address().port}/v1`,'fixture',store.secrets.seal({value:'pi-stage-fixture'},'model:m'),'now');await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment=await manager.call('PUT','/v1/projects/101');await seedTable(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t','101','task.request','running','artifact','{}',1,?,?)",environment.generation,randomBytes(24).toString('hex'));
  const records=new TaskRecords(store);await records.contract('t',{goal:'Deliver artifact',scope:['report'],criteria:['Inspected and tested'],endpoint:'artifact'});
  await roleApi(store,{id:'owner',role:'project_admin',repositories:['101']},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:true,roles:[{role_id:'manager',persona_prompt:'Delegate the artifact, then inspect and test the same version in parallel. Nominate after both observers return.'}]});
  const task=copyGet(store, "SELECT * FROM tasks WHERE id='t'"),redactor=new Redactor(),guard=async()=>{},workspace=new Workspace(store,manager,task,redactor,guard,()=>{});
  const result=await runTeam({store,task,redactor,guard,system:'Artifact delivery',prompt:'{}',tools:[{type:'function',function:{name:'finish',description:'Submit artifact',parameters:{type:'object',properties:{summary:{type:'string'}},required:['summary']}}}],finish:{name:'finish',validate:v=>v}},
    {prepare:async()=>{},withRole:async(_role,work)=>work(),controller:controllerWorkspace(workspace),worker:controllerWorkspace(workspace)});
  assert.equal(result.summary,'retained bounded artifact');assert.equal(readers,2);
  assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,1);assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t'").status,'running');
  assert.equal(copyGet(store, "SELECT count(*) n FROM task_runs WHERE role='qa'").n,0,'nomination still awaits independent framework QA');
  assert.ok(bodies.filter(b=>b.tools.some(t=>t.function.name==='nominate_delivery')).every(b=>!b.tools.some(t=>['run_command','write_file','submit_acceptance'].includes(t.function.name))));
});

test('configured code flow checks out the collected commit for both observers and retains it for QA submission', { skip, timeout:180000 }, async t => {
  const root=mkdtempSync(join(tmpdir(),'bot-code-stages-')),store=await createPiTestStore(root),manager=new LocalManager('101',root);let step=0,devRef,readers=0,release,sharedNoteId;const workerBodies=[];
  const barrier=new Promise(r=>release=r);t.after(async()=>{await manager.recover();store.close();rmSync(root,{recursive:true,force:true});});
  const model=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),tools=body.tools.map(t=>t.function.name);let message;
    if(tools.includes('nominate_delivery')){devRef??=results(body.messages).find(r=>r.result_ref)?.result_ref;message=[()=>call('delegate_role',{role:'dev',purpose:'Implement',refs:[]}),()=>call('delegate_roles',{assignments:[{role:'reviewer',purpose:'Inspect',refs:[devRef]},{role:'test',purpose:'Test',refs:[devRef]}]}),()=>call('nominate_delivery',{result_ref:devRef})][step++]();}
    else if(tools.includes('submit_role_result')){
      assert.ok(tools.includes('read')&&!tools.includes('read_file'),'observer Pi sessions deduplicate read_file when native read is enabled');
      workerBodies.push(body);
      const receipts=results(body.messages);
      const readDelivered=body.messages.some(m=>m.role==='tool'&&text(m.content).includes('delivered'));
      if(!receipts.length){if(++readers===2)release();await barrier;message=call('read_project_memory',{id:'f:'+'0'.repeat(32),revision:1});}
      else if(!receipts.some(r=>r.body==='SHARED_PROJECT_NOTE'))message=call('read_project_memory',{id:sharedNoteId,revision:1});
      else if(!readDelivered)message=call('read',{path:'result.txt'});
      else message=call('submit_role_result',{summary:'Read exact delivered files',findings:[],unknowns:[],inspected_scope:['result.txt']});
    }else{
      assert.ok(tools.includes('write')&&!tools.includes('write_file')&&!tools.includes('read_file'),'writer Pi sessions deduplicate write_file/read_file when native tools are enabled');
      message=body.messages.at(-1).role==='tool'?call('submit_delivery',{summary:'implemented',test_command:'fixture check'}):call('write',{path:'result.txt',content:'delivered\n'});
    }
    replyChatCompletion(res,message,{stream:Boolean(body.stream),usage:{prompt_tokens:10,completion_tokens:5}});
  });model.listen(0,'127.0.0.1');await once(model,'listening');t.after(()=>new Promise(r=>{model.close(r);model.closeAllConnections();}));
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)','m','101',`http://127.0.0.1:${model.address().port}/v1`,'fixture',store.secrets.seal({value:'pi-code-fixture'},'model:m'),'now');await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment=await manager.call('PUT','/v1/projects/101');await seedTable(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t','101','development.issue','running','code','{}',1,?,?)",environment.generation,randomBytes(24).toString('hex'));
  const records=new TaskRecords(store);await records.contract('t',{goal:'Deliver code',scope:['result.txt'],criteria:['Inspected and tested'],endpoint:'code'});
  await authorizeKnowledgeTask(store);
  sharedNoteId=(await manager.call('POST','/v1/projects/101/file-tree',{path:'guides/check.md',content:'SHARED_PROJECT_NOTE',actor:'user:owner',create_parents:true})).id;
  await roleApi(store,{id:'owner',role:'project_admin',repositories:['101']},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:true,roles:[]});
  const task=copyGet(store, "SELECT * FROM tasks WHERE id='t'"),redactor=new Redactor(),guard=async()=>{},workspace=new Workspace(store,manager,task,redactor,guard,()=>{});
  await workspace.call('seed-init',{type:'workspace_init'});await workspace.write('seed-write','result.txt',Buffer.from('baseline\n'));
  const seed=await workspace.call('seed-commit',{type:'workspace_command',command:'git init -q && git add result.txt && git -c user.name=Fixture -c user.email=fixture@example.test commit -qm baseline',timeout_ms:10000});assert.equal(seed.exit_code,0);
  const spaces=roleWorkspaces(workspace);
  const fileTools=[
    {type:'function',function:{name:'read_file',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}},
    {type:'function',function:{name:'write_file',description:'Write file',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content'],additionalProperties:false}}},
    {type:'function',function:{name:'submit_delivery',description:'Submit delivery',parameters:{type:'object',properties:{summary:{type:'string'},test_command:{type:'string'}},required:['summary','test_command'],additionalProperties:false}}},
  ];
  const result=await runTeam({store,task,redactor,guard,system:'Implement code',prompt:'{}',tools:[...fileTools,...memoryTools],execute:async(name,args)=>{
    if(name==='read_file')return spaces.current.call('r:'+randomBytes(6).toString('hex'),{type:'workspace_read',path:args.path});
    if(name==='write_file'){await spaces.current.write('w:'+randomBytes(6).toString('hex'),args.path,Buffer.from(args.content));return {written:true};}
    if(memoryTools.some(t=>t.function.name===name))return memoryTool(store,task,name,args,{call:spaces.current.call.bind(spaces.current),manager});
    return {error:'unknown_tool'};
  },finish:{name:'submit_delivery',validate:v=>v},finalizationTools:['submit_delivery']},{...spaces,observerTools:[fileTools[0],...memoryTools],workspace,entry:'request'});
  assert.equal(result.summary,'implemented');assert.equal(readers,2);
  assert.ok(workerBodies.flatMap(b=>results(b.messages)).filter(r=>r.error==='note_not_found').length>=2);
  assert.ok(workerBodies.flatMap(b=>results(b.messages)).filter(r=>r.body==='SHARED_PROJECT_NOTE').length>=2);
  const candidateEvents=copyAll(store, "SELECT data FROM task_history WHERE type='role_candidate'").map(r=>JSON.parse(r.data));
  const observerEvents=candidateEvents.filter(e=>e.role==='reviewer'||e.role==='test');
  assert.equal(observerEvents.length,2);
  assert.equal(new Set(observerEvents.map(e=>e.sha)).size,1);
  assert.equal(new Set(observerEvents.map(e=>e.version)).size,1);
  const submitted=await workspace.artifact('later-qa-submission');assert.equal(submitted.local_sha,observerEvents[0].sha);assert.equal(submitted.tree_sha,observerEvents[0].version);
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t'").status,'running');
});



test('a running Pi role receives operator steering at its next safe tool boundary and acknowledges it with an adjustment summary', { skip, timeout: 90000 }, async t => {
  let f, submitted = false;
  const readTool = { type: 'function', function: { name: 'read_task_record', description: 'Read a task record', parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'], additionalProperties: true } } };
  f = await entryFixture(t, 'task.request', async body => {
    if (!submitted) {
      submitted = true;
      await submitSteering(f.store, f.task, { instruction: '不要改 A 模块，改用 B 接口', actor: 'user:u-1', source: 'console' });
      return call('read_task_record', { ref: 'task:t' });
    }
    const messages = JSON.stringify(body.messages);
    assert.ok(messages.includes('不要改 A 模块，改用 B 接口'), 'human guidance joins the next model request after the safe tool boundary');
    return { ...call('finish_review', { summary: '完成指导', findings: [] }), content: '调整摘要：先补单测，再改用 B 接口' };
  });
  const spec = {
    store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Role', prompt: '{}', tools: [readTool, finishReviewTool],
    finish: { name: 'finish_review', validate: validateReviewSubmission },
  };
  const { result } = await runRole(spec, 'dev', undefined, undefined, { prepare: controllerWorkspace(f.workspace) });
  assert.equal(result.summary, '完成指导');
  const live = copyAll(f.store, "SELECT * FROM task_history WHERE task_id='t' AND type='live_steering'");
  const delivered = copyAll(f.store, "SELECT * FROM task_history WHERE task_id='t' AND type='steering_delivered'");
  const absorbed = copyAll(f.store, "SELECT * FROM task_history WHERE task_id='t' AND type='steering_absorbed'");
  assert.equal(live.length, 1);
  assert.equal(delivered.length, 1);
  const deliveredData = JSON.parse(delivered[0].data);
  assert.deepEqual([deliveredData.role, deliveredData.mode, deliveredData.attempt], ['dev', 'tool_turn_boundary', 1]);
  assert.equal(absorbed.length, 1);
  const absorbedData = JSON.parse(absorbed[0].data);
  assert.match(absorbedData.summary, /调整摘要：先补单测，再改用 B 接口/);
  assert.equal(copyGet(f.store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='steering_absorbed'").n, 1);
  const steeringLogs = copyAll(f.store, 'SELECT content FROM task_logs WHERE task_id=?', 't').map(row => JSON.parse(row.content)).filter(log => log.type === 'steering');
  assert.deepEqual(steeringLogs.map(log => log.phase), ['submitted', 'delivered', 'absorbed']);
  assert.match(JSON.stringify(copyGet(f.store, 'SELECT contract FROM task_records WHERE task_id=?', 't')), /Inspect supplied facts/);
});
