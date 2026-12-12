import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { authorize, invalidate } from '../../../../dist/identity/authorization.js';
import { taskTraceAccess } from '../../../../dist/memory/access.js';
import { roleConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { defaultPermissions, migratePermissions, permissionTools, updatePermissions } from '../../../../dist/roles/permissions.js';
import { assertManagedTask, assertManagedExecution, assertTaskRole, assertTaskExternalEffect, roleTaskCaller, taskToolAllowed, taskManagementTools } from '../../../../dist/tasks/management.js';
import { runRole } from '../../../../dist/roles/run.js';
import { taskGithubWrite } from '../../../../dist/tasks/github-write.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { recordEvent, applyDecision } from '../../../../dist/dispatch/store.js';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet, copyAll, auditAll } from '../../../fixtures/identity-copies.mjs';

async function fixture(t) {
  const s = await openStore(':memory:', Buffer.alloc(32, 2)); t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", s.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  for (const id of ['r', 'other']) {
    await seed(s, 'INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, '10', 'a');
    await seed(s, 'INSERT INTO policies(repository_id,enabled,review_enabled,development_enabled) VALUES(?,1,1,1)', id);
  }
  const config = (await liveRoleConfiguration(s, 'r')); config.enabled = true;
  const save = async (role, permissions, extra = {}) => {
    const def = config.roles.find(r => r.role_id === role); Object.assign(def, extra); def.permissions = updatePermissions(def.permissions,permissions);
    await seedRoleHead(s, 'r', config);
  };
  await save('reviewer', { computer: 'deny', github_issues:'read',github_pull_requests:'read', task_management:'write', delegation: 'deny', github: 'read' }, { harness_ref: { id: 'scripted', version: 'test' } });
  const commands = new TaskCommands(s), caller = (source = {}) => roleTaskCaller(s, 'r', 'reviewer', { conversation_id: 'chat-a', source_message: 'message-a', guard() {}, ...source });
  const create = async (c = caller(), request = 'Inspect the logs', extra = {}) => {c=await c;const result=await commands.tool(c, 'create_task', { request, criteria: ['Report actual observations'], ...extra });if(result.error)throw Object.assign(new Error(result.error),{code:result.error});return result;};
  return { s, config, save, commands, caller, create };
}

test('ordinary workers cannot create, list or manage tasks through old toggles or direct API calls', async t => {
  const { s, save, caller, commands, create } = await fixture(t);
  for (const mode of ['none','read','write']) {
    await save('reviewer',{task_management:mode,delegation:'deny'});
    const source=await caller({source_task_id:'parent'});
    for (const [name,args] of [['create_task',{request:'New task',criteria:['Proof']}],['list_managed_tasks',{}],['manage_task',{task_id:'parent',action:'pause'}]]) {
      await assert.rejects(()=>commands.tool(source,name,args),{code:'task_management_forbidden'});
      assert.ok(!permissionTools(source.permissions).includes(name));
    }
    await assert.rejects(()=>commands.api({id:'role',role:'project_admin',repositories:['r']},'POST',new URL('http://local/api/tasks'),{repository_id:'r',request:'Bypass'},source),{code:'task_management_forbidden'});
    assert.ok(permissionTools(source.permissions).includes('read_managed_task'));
  }
  assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,0);
});

test('delegation is independent of removed task toggles; explicit targets must exist and remain enabled',async t=>{
  const {s,save,caller,create}=await fixture(t);
  await save('reviewer',{task_management:'none',delegation:'allow'});
  const source=await caller(),task=await create(source,'Delegate explicitly',{executor_role:'dev'});
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',task.id).executor_role,null);
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?',task.id).input).suggested_role,'dev');
  await assert.rejects(()=>create(source,'Missing',{executor_role:'invented'}),{code:'task_executor_unavailable'});
  await save('reviewer',{task_management:'none',delegation:'deny'});
  const isolated=await create(caller(),'Self isolated');
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',isolated.id).executor_role,'reviewer');
  await save('reviewer',{}, {enabled:false});
  await assert.rejects(()=>assertManagedExecution(s,copyGet(s, 'SELECT * FROM tasks WHERE id=?',isolated.id)),{code:'task_management_forbidden'});
});

test('a task caller cannot recover management tools outside its pinned delegation tool ceiling',async t=>{
  const {save,caller,create}=await fixture(t);await save('reviewer',{delegation:'allow'});
  const narrowed=await caller({source_task_id:'parent',allowed_tools:['read_managed_task','delegate_role','delegate_roles','create_project_task']});
  await assert.rejects(()=>create(narrowed),{code:'task_management_forbidden'});
});

test('caller objects cannot be serialized/forged; models cannot choose owners, principals, scopes or source roles', async t => {
  const { s, caller, commands, create } = await fixture(t), source = await caller();
  await assert.rejects(() => create(JSON.parse(JSON.stringify(source))), { code: 'task_caller_untrusted' });
  for (const field of ['owner_key', 'principal_id', 'project_id', 'source_role', 'conversation_id', 'permissions']) {
    await assert.rejects(() => commands.tool(source, 'create_task', { request: 'Injected', criteria: ['Proof'], [field]: 'forged' }), { code: 'unknown_field' });
  }
  assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n, 0);
});

test('task ownership separates conversations and projects; task write cannot modify another caller’s item', async t => {
  const { s, caller, commands, create } = await fixture(t), source = await caller(), task = await create(source);
  const foreign = await caller({ conversation_id: 'chat-b' });
  await assert.rejects(() => commands.tool(foreign, 'read_managed_task', { task_id: task.id }), { code: 'task_not_owned' });
  await assert.rejects(() => commands.tool(foreign, 'manage_task', { task_id: task.id, action: 'cancel' }), { code: 'task_not_owned' });
  assert.equal((await commands.tool(foreign, 'list_managed_tasks', {})).tasks.length, 0);
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('foreign-project','other','task.request','queued','foreign')");
  await assert.rejects(() => commands.tool(source, 'read_managed_task', { task_id: 'foreign-project' }), { code: 'task_not_found' });
  await commands.tool(await caller({ source_message: 'later-message' }), 'manage_task', { task_id: task.id, action: 'instructions', instruction: 'Continue from the retained observations.',reason:'Preserve useful evidence' });
  assert.equal(JSON.parse(copyGet(s, "SELECT data FROM task_history WHERE task_id=? AND type='management_reason'",task.id).data).reason,'Preserve useful evidence');
  assert.ok(copyGet(s, "SELECT 1 FROM task_history WHERE task_id=? AND type='supplemental_instruction'", task.id));
});

test('a live worker assignment grants reads only, even with explicit management permission', async t => {
  const {s,commands,save}=await fixture(t),user={id:'operator',role:'project_admin',repositories:['r']};
  const {id}=await commands.api(user,'POST',new URL('http://local/api/tasks'),{repository_id:'r',request:'Managed parent',contract:{goal:'Managed parent',scope:['r'],criteria:['Proof'],endpoint:'report'}});
  await seed(s, "UPDATE tasks SET status='running' WHERE id=?",id);
  await seed(s, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,role,context_snapshot,config_snapshot) VALUES('assigned',?,'execution',1,1,'now','running','reviewer','{}','{}')",id);
  const caller=()=>roleTaskCaller(s,'r','reviewer',{source_task_id:id,source_run_id:'assigned',guard(){}});
  const before=JSON.stringify({task:copyGet(s, 'SELECT * FROM tasks WHERE id=?',id),history:copyAll(s, 'SELECT * FROM task_history WHERE task_id=?',id)});
  for (const delegation of ['deny','allow']) {
    await save('reviewer',{delegation});const source=await caller();
    assert.ok((await commands.tool(source,'read_managed_task',{task_id:id})).task.contract);
    for (const action of ['pause','cancel','instructions','retry','integrate']) {
      const args={task_id:id,action,...(action==='instructions'?{instruction:'Overrule Manager'}:action==='integrate'?{base_ref:'task_history:1',reason:'Overrule Manager'}:{})};
      const code=delegation==='allow'?'task_not_owned':'task_management_forbidden';
      await assert.rejects(()=>assertManagedTask(s,source,id,true),{code});
      await assert.rejects(()=>commands.tool(source,'manage_task',args),{code});
      await assert.rejects(()=>commands.api(user,'POST',new URL('http://local/api/tasks/'+id+'/'+action),{},source),{code});
    }
  }
  assert.equal(JSON.stringify({task:copyGet(s, 'SELECT * FROM tasks WHERE id=?',id),history:copyAll(s, 'SELECT * FROM task_history WHERE task_id=?',id)}),before);
  // The current controller retains authority even when the operator, rather than the controller, owns the task.
  await seed(s, "UPDATE task_runs SET role='manager' WHERE id='assigned'");
  const manager=(await roleTaskCaller(s,'r','manager',{source_task_id:id,source_run_id:'assigned',guard(){}}));
  await commands.tool(manager,'manage_task',{task_id:id,action:'instructions',instruction:'Continue the authorized plan'});
  assert.ok(copyGet(s, "SELECT 1 FROM task_history WHERE task_id=? AND type='supplemental_instruction'",id));
});

test('replayed task intent reuses one task, while new goals create related independent records', async t => {
  const { s, caller, commands, create } = await fixture(t), source = await caller();
  const one = await create(source), replay = await create(caller());
  assert.equal(replay.id, one.id); assert.equal(replay.replayed, true);
  assert.notEqual((await create(source, 'A new goal')).id, one.id);
  await commands.tool(source, 'manage_task', { task_id: one.id, action: 'cancel' });
  await assert.rejects(() => commands.tool(source, 'manage_task', { task_id: one.id, action: 'retry' }), { code: 'task_not_retryable' });
  assert.equal(copyGet(s, 'SELECT count(*) n FROM task_origins').n, 2);
});

test('live revocation and pinned ceilings survive recovery; granting a newer permission cannot widen an old caller', async t => {
  const { s, save, caller, create } = await fixture(t);
  await save('reviewer', { delegation: 'deny' }); const old = await caller();
  await save('reviewer', { task_management: 'write', delegation: 'allow' });
  await assert.rejects(() => create(old,'Delegated work',{executor_role:'dev'}), { code: 'task_delegation_forbidden' });
  const id = (await create(caller(), 'Delegated work', { executor_role: 'dev' })).id, task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', id);
  await assertManagedExecution(s, task); await save('reviewer', { delegation: 'deny' });
  await assert.rejects(() => assertManagedExecution(s, task), { code: 'task_delegation_forbidden' });
  await save('reviewer', { delegation: 'allow', task_management: 'none' });
  await assert.doesNotReject(() => assertManagedExecution(s, task));
  let valid = true; const guarded = await caller({ guard() { if (!valid) throw Error('source_revoked'); } });
  valid = false; await assert.rejects(() => create(guarded), /source_revoked/);
});

test('a source role cannot lend GitHub writes or another role through its own task', async t => {
  const { s, caller, create, save } = await fixture(t);
  // Ordinary tasks inherit the capability ceiling (#850); this project narrowed them to no writes.
  await seed(s, `UPDATE policies SET work_settings='{"task.request":{"writes":[]}}'`);
  await save('reviewer', { task_management: 'write', subagents: 'deny', issues: 'deny' });
  const task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', (await create(caller())).id);
  assert.equal(await taskToolAllowed(s, task, 'reviewer', 'start_agent'), true);
  for (const name of ['github_write', 'delegate_role']) assert.equal(await taskToolAllowed(s, task, 'reviewer', name), false, name);
  await assert.rejects(() => assertTaskRole(s, task, 'manager'), { code: 'task_delegation_forbidden' });
  // A PR is a framework delivery (#381): the project's work type decides, and this task's work type was narrowed to no PR write.
  await assert.rejects(() => assertTaskExternalEffect(s, task, 'pull_request'), { code: 'task_external_write_forbidden' });
  await assertTaskRole(s, task, 'qa'); assert.equal(await taskToolAllowed(s, task, 'qa', 'submit_acceptance'), true);
  await save('reviewer', { github_issues: 'write' });
  assert.equal(await taskToolAllowed(s, task, 'reviewer', 'github_write'), false, 'old request ceiling is retained');
});

test('a persisted principal ceiling cannot acquire later knowledge grants through recovery or a derived task', async t => {
  const { s, caller, create } = await fixture(t);
  const actor = await knowledgeActor(s, 'scoped', 'r', ['tasks.read', 'tasks.manage_own', 'knowledge.read']);
  const id = (await create(caller({ actor }))).id;
  const before = copyGet(s, 'SELECT principal_capabilities FROM task_origins WHERE task_id=?', id).principal_capabilities;
  await seed(s, "UPDATE scoped_grants SET capabilities=? WHERE id='scoped:r'", JSON.stringify(['tasks.read', 'tasks.manage_own', 'knowledge.read', 'knowledge.write']));
  await invalidate(s, 'scoped', 'test_additional_grant');
  const task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', id);
  let access = await taskTraceAccess(s, task);
  assert.throws(() => authorize(access.actor, 'knowledge.write', { project_id: 'r' }), { code: 'capability_forbidden' });
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,source_task_id) VALUES('derived','r','task.request','paused','follow-up',?)", id);
  assert.equal(copyGet(s, "SELECT principal_capabilities FROM task_origins WHERE task_id='derived'").principal_capabilities, before);
  access = await taskTraceAccess(s, copyGet(s, "SELECT * FROM tasks WHERE id='derived'"));
  assert.throws(() => authorize(access.actor, 'knowledge.write', { project_id: 'r' }), { code: 'capability_forbidden' });
});

test('a delegated role cannot escape a live ancestor permission ceiling by creating another task', async t => {
  const { s, caller, create, save, commands } = await fixture(t);
  await save('reviewer', { delegation: 'allow', issues: 'deny' }); await save('dev', { task_management: 'write', delegation: 'allow', issues: 'allow' });
  const parent = (await create(caller(), 'Root delegated task', { executor_role: 'dev' })).id;
  const childCaller = (await roleTaskCaller(s, 'r', 'dev', { source_task_id: parent, guard() {} }));
  const child = (await commands.tool(childCaller, 'create_task', { request: 'Nested task', criteria: ['Keep root authority'] })).id;
  const task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', child);
  await assertManagedExecution(s, task); assert.equal(await taskToolAllowed(s, task, 'dev', 'github_write'), false);
  await save('reviewer', { delegation: 'deny' });
  await assert.rejects(() => assertManagedExecution(s, task), { code: 'task_delegation_forbidden' });
  await save('reviewer', { delegation: 'allow', task_management: 'none' });
  await assert.doesNotReject(() => assertManagedExecution(s, task));
});

test('event Manager and role callers use the same task-management boundary and independent delegation check', async t => {
  const { s, save } = await fixture(t);
  const input = { repositoryId: 'r', key: 'event-1', type: 'issue.opened', source: 'fixture', summary: 'Review', facts: {},
    options: [{ id: 'review', work: 'review.issue', title: 'Inspect', spec: { type: 'object', kind: 'review.issue', number: 1, head: null, input: {}, delivery: null } }] };
  await recordEvent(s, input);
  const event = copyGet(s, 'SELECT * FROM dispatch_events'), decision = { decision: 'create', option_ids: ['review'], reason: 'Inspect eligible issue' };
  await save('manager', { task_management: 'read' });
  await save('manager',{delegation:'deny'});
  await assert.rejects(() => applyDecision(s, event, decision, null), { code: 'task_delegation_forbidden', state: 'waiting_configuration' });
  await save('manager', { task_management: 'write', delegation: 'deny' });
  await assert.rejects(() => applyDecision(s, event, decision, null), { code: 'task_delegation_forbidden', state: 'waiting_configuration' });
  await save('manager', { delegation: 'allow' });
  const result = await applyDecision(s, event, decision, null);
  assert.equal(result.created.length, 1);
  const origin = copyGet(s, 'SELECT * FROM task_origins WHERE task_id=?', result.created[0]);
  assert.equal(origin.source_kind, 'event'); assert.equal(origin.source_role, 'manager'); assert.equal(origin.executor_role, null);
});

test('human project API retains explicit operator authority without synthesizing a role', async t => {
  const { s, commands } = await fixture(t), user = { id: 'operator', role: 'project_admin', repositories: ['r'] };
  const result = await commands.api(user, 'POST', new URL('http://local/api/tasks'), { repository_id: 'r', request: 'Human task', contract: { goal: 'Human task', scope: ['r'], criteria: ['Proof'], endpoint: 'report' } });
  assert.equal(copyGet(s, 'SELECT source_kind FROM task_origins WHERE task_id=?', result.id).source_kind, 'operator');
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', result.id).executor_role, null);
  await assert.rejects(() => commands.api({ ...user, repositories: [] }, 'POST', new URL('http://local/api/tasks/' + result.id + '/cancel'), {}), { code: 'repository_forbidden' });
});

test('an explicitly authorized role creates owned work but recovers from a refused write to its assignment', async t => {
  const { s, save } = await fixture(t); let calls = 0; const offered = [], observations=[];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); offered.push(body.tools.map(t => t.function.name));
    observations.push(...body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content)));
    const name = ['create_task','manage_task','finish'][calls++];
    const args = name === 'create_task' ? { request: 'Read old records', criteria: ['Return sources'], execute: false } : name === 'manage_task' ? {task_id:'parent',action:'cancel'} : { summary: 'Recorded task' };
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c' + calls, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }));
  }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')", 'http://127.0.0.1:' + server.address().port + '/v1', s.secrets.seal({ value: 'fixture-provider-key' }, 'model:m'));
  await seed(s, "UPDATE policies SET model_id='m' WHERE repository_id='r'");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('parent','r','task.request','running','parent')");
  await save('reviewer', {delegation:'allow'}, { harness_ref: { id: 'scripted', version: 'test' } });
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='parent'");
  await runRole({ store: s, task, redactor: new Redactor(), guard: async () => {}, system: 'Inspect', prompt: '{}', maxTurns: 4,
    tools: [{ type: 'function', function: { name: 'finish', parameters: { type: 'object' } } }], finish: { name: 'finish', validate: v => v } }, 'reviewer', undefined, 'scripted');
  const child = copyGet(s, "SELECT * FROM task_origins WHERE source_task_id='parent'");
  assert.equal(child.source_role, 'reviewer'); assert.equal(child.executor_role, null); assert.ok(child.source_run_id);
  assert.equal(copyGet(s, 'SELECT status FROM tasks WHERE id=?', child.task_id).status, 'paused');
  // The last turns offer only the finishing tool (the finalization reserve); delegate_role is never offered.
  assert.ok(offered[0].includes('create_task') && offered.every(names => !names.includes('delegate_role')));
  assert.ok(observations.some(value=>value.error==='task_not_owned'&&value.instruction.includes('refused')));
  assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='parent'").status,'running');
  assert.equal(copyGet(s, "SELECT status FROM task_runs WHERE task_id='parent'").status,'succeeded');
  assert.ok(taskManagementTools.every(t => t.function.parameters.additionalProperties === false));
});

test('github_write from a task files an Issue once per key, sends mentions and code as written, redacts secrets and follows the live role', async t => {
  const { s, save, caller, create } = await fixture(t); let writes = 0, failOnce = true; const issues = [], requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = raw ? JSON.parse(raw) : null;
    const path = new URL(req.url, 'http://fixture').pathname; requests.push({ method: req.method, path, body });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/repos/fixture/r/issues' && req.method === 'POST') {
      writes++; const issue = { ...body, number: writes, state: 'open', html_url: 'https://example.invalid/issues/' + writes, user: { id: 9 } }; issues.push(issue);
      if (failOnce) { failOnce = false; req.socket.destroy(); return; } return send(issue, 201);
    }
    send({ message: 'Not Found' }, 404);
  }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  await save('reviewer', { github_issues: 'write' });
  const task = copyGet(s, 'SELECT * FROM tasks WHERE id=?', (await create(caller(), 'Report Issue')).id), url = 'http://127.0.0.1:' + server.address().port;
  const write = taskGithubWrite(s, task, new Redactor(), async () => {}, url), body = { title: 'Observed\ndefect', body: 'Report to @maintainer; seen with fixture-bot-token.\n\n```yaml\n- uses: actions/checkout@v4\n```' };
  // An answer that never arrived: the key is held as unknown and never sent again.
  const lost = await write({ method: 'POST', path: '/issues', key: 'report-1', body });
  assert.equal(lost.error, 'github_response_unknown'); assert.match(lost.instruction, /new key/);
  assert.equal((await write({ method: 'POST', path: '/issues', key: 'report-1', body })).error, 'github_write_unknown'); assert.equal(writes, 1);
  const filed = await write({ method: 'POST', path: '/issues', key: 'report-2', body });
  assert.deepEqual([filed.number, filed.html_url, filed.status, filed.replayed], [2, 'https://example.invalid/issues/2', 201, undefined]);
  assert.deepEqual(await write({ method: 'POST', path: '/issues', key: 'report-2', body }), { ...filed, replayed: true }); assert.equal(writes, 2);
  // People's text as written, `@` included, so a mention reaches the person and a code block stays valid; the title on one
  // line; every known credential redacted.
  assert.equal(issues[1].title, 'Observed defect');
  assert.match(issues[1].body, /^Report to @maintainer; seen with \[REDACTED\]\.\n\n```yaml\n- uses: actions\/checkout@v4\n```\n\n<!-- dept-bot-write:[a-f0-9]{24} -->$/);
  assert.equal(await queueWebhook(s, 'r', 'issues', { action: 'opened', issue: { ...issues[1], state: 'open' }, sender: { id: 9, type: 'User', login: 'fixture-bot' } }, 'echo'), 0);
  assert.equal((await write({ method: 'POST', path: '/issues', key: 'report-2', body: { ...body, title: 'Changed intent' } })).error, 'github_write_key_conflict');
  // Who, where and what, for every call.
  const ledger = copyAll(s, 'SELECT * FROM github_writes WHERE scope=? ORDER BY rowid', 'task:' + task.id);
  assert.deepEqual(ledger.map(row => [row.key, row.state, row.status]), [['report-1', 'unknown', null], ['report-2', 'sent', 201]]);
  assert.deepEqual(JSON.parse(ledger[1].actor), { kind: 'task', role: 'reviewer', task_id: task.id });
  assert.ok(ledger.every(row => row.repository_id === 'r' && row.method === 'POST' && row.path === '/issues' && /^[a-f0-9]{64}$/.test(row.request_digest)));
  assert.deepEqual((await auditAll(s, "SELECT action FROM audit WHERE action LIKE 'github.write.%' ORDER BY rowid")).map(row => row.action), ['github.write.unknown', 'github.write.sent']);
  // Unsupported routes and other resources are refused before anything reaches GitHub; so is a revoked permission.
  const before = requests.length;
  assert.equal((await write({ method: 'POST', path: '/releases', key: 'release', body: { tag_name: 'v1' } })).error, 'github_write_route_unsupported');
  assert.equal((await write({ method: 'PUT', path: '/contents/a.md', key: 'file', body: { message: 'm', content: 'YQ==' } })).error, 'github_write_tier_insufficient');
  for (const path of ['/issues?x=1', '/../repos/other/issues', 'https://api.github.com/repos/other/x/issues', '/issues/%2e%2e/1'])
    assert.equal((await write({ method: 'POST', path, key: 'bad', body })).error, 'invalid_arguments', path);
  await save('reviewer', { github_issues: 'read' });
  assert.equal((await write({ method: 'POST', path: '/issues', key: 'report-3', body })).error, 'github_write_tier_insufficient');
  assert.equal(requests.length, before);
  assert.equal(copyGet(s, "SELECT count(*) n FROM github_writes WHERE state='refused'").n, 3);
});

test('software request endpoint is explicit, bounded by project capability ceiling and executor availability',async t=>{
  const {s,save,commands,caller,create}=await fixture(t),{assertRequestPullRequest,publishRequestPullRequest}=await import('../../../../dist/tasks/pull-request.js');
  const before=copyGet(s, 'SELECT count(*) n FROM tasks').n;
  await seed(s, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='r'");
  await assert.rejects(()=>create(caller(),'Deliver a PR',{endpoint:'reviewable_pull_request'}),{code:'capability_ceiling'});
  assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,before,'rejected admission rolls back task/origin/config records');
  await seed(s, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='r'");
  // The source must reach develop too (#1540, replacing #381): a reviewer that only reads cannot ask for a PR.
  await assert.rejects(()=>create(caller(),'Deliver a PR',{endpoint:'reviewable_pull_request'}),{code:'task_external_write_forbidden'});
  await save('reviewer',{github_pull_requests:'write'});
  const id=(await create(caller(),'Deliver an explicitly authorized PR',{endpoint:'reviewable_pull_request',execute:false})).id;
  const task=copyGet(s, 'SELECT * FROM tasks WHERE id=?',id);assert.equal(JSON.parse(task.input).contract.endpoint,'reviewable_pull_request');await assertRequestPullRequest(s,task);
  await assert.rejects(publishRequestPullRequest(s,task,new Redactor(),async()=>{},()=>{},'http://127.0.0.1:1'),{code:'acceptance_required'});
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',id).executor_role,'reviewer');
  // The PR is a framework delivery: the executing role needs no PR write of its own, but its source's tier is read live
  // (#1540): the reviewer created it, so dropping the reviewer to issue makes it wait, and restoring develop lets it go on.
  await save('reviewer',{github_pull_requests:'read',github_issues:'write'});
  await assert.rejects(()=>assertRequestPullRequest(s,task),{code:'granted_write_lowered',state:'waiting_permission'});
  await save('reviewer',{github_pull_requests:'write'});await assertRequestPullRequest(s,task);
  await save('reviewer',{},{enabled:false});
  await assert.rejects(()=>assertRequestPullRequest(s,task),{code:'task_management_forbidden'});
  await save('reviewer',{},{enabled:true});
  const report=(await create(caller(),'A report still does not ask for publication',{execute:false})).id;
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?',report).input).contract.endpoint,'report');
  const record=await new TaskRecords(s).get(report);
  await assert.rejects(async()=>commands.api({id:'operator',role:'project_admin',repositories:['r']},'PATCH',new URL('http://local/api/tasks/'+report+'/contract'),{expected_revision:record.revision,contract:{...record.contract,endpoint:'reviewable_pull_request'}},await caller()),{code:'delivery_not_granted'});
  assert.equal((await new TaskRecords(s).get(report)).contract.endpoint,'report');
  assert.equal((await commands.tool(await caller(),'create_task',{request:'Unknown endpoint',criteria:['Valid result'],endpoint:'merge'})).error,'invalid_task_endpoint');
  // The refusal names every accepted value (#1560), so a model corrects the field instead of guessing.
  const guessed=await commands.tool(await caller(),'create_task',{request:'Unknown endpoint',criteria:['Valid result'],endpoint:'merge'});
  assert.deepEqual(guessed.accepted,['report','review','reviewable_pull_request']);
  for(const value of ['report','review','reviewable_pull_request'])assert.match(guessed.instruction,new RegExp(value));
  // intent and endpoint must agree, and that refusal names the values too.
  const mismatched=await commands.tool(await caller(),'create_task',{request:'Deliver a report',criteria:['Valid result'],intent:'development',endpoint:'report'});
  assert.equal(mismatched.error,'invalid_task_endpoint');assert.deepEqual(mismatched.accepted,['report','review','reviewable_pull_request']);
});


test('managed-task context keeps large candidate bodies as references and reads scoped originals in bounded chunks',async t=>{
  const {s,commands,caller,create}=await fixture(t),source=await caller(),id=(await create(source)).id,records=new TaskRecords(s),{observation}=await import('../../../../dist/tasks/evidence.js');
  const raw=JSON.stringify({execution:'bounded-context',name:'read_file',version:'v1',result:{content:'raw-evidence-marker'.repeat(20000)}});
  await records.history(id,'execution_evidence',JSON.parse(raw));const history=copyGet(s, 'SELECT id FROM task_history WHERE task_id=? ORDER BY id DESC LIMIT 1',id).id;
  await records.submit(id,[{kind:'report',reference:'task:'+id+':report',version:'v1',content:{body:'artifact-body-marker'.repeat(20000)}}],[observation('task_history:'+history,'v1',raw)],{summary:'The retained result is available by reference'});
  const context=await commands.tool(source,'read_managed_task',{task_id:id});const text=JSON.stringify(context);
  assert.ok(!text.includes('raw-evidence-marker'));assert.ok(!text.includes('artifact-body-marker'));assert.equal(context.task.candidate.evidence[0].source,'task_history:'+history);
  const original=(await commands.tool(source,'read_managed_task',{task_id:id,source:'task_history:'+history,offset:raw.indexOf('raw-evidence-marker'),length:96})).evidence;
  assert.equal(original.chunk.length,96);assert.ok(original.chunk.startsWith('raw-evidence-marker'));assert.equal(original.total,raw.length);
  const other=(await create(source,'A separate item')).id;
  assert.equal((await commands.tool(source,'read_managed_task',{task_id:other,source:'task_history:'+history})).evidence.error,'evidence_not_offered');
  await assert.rejects(()=>commands.tool(source,'read_managed_task',{task_id:id,offset:1}),{code:'evidence_source_required'});
  assert.ok(JSON.stringify(await records.get(id)).includes('artifact-body-marker'),'original task audit is preserved');
});

test('managed shared publication facts are readable while non-offered records remain private',async t=>{
  const {s,commands,caller,create}=await fixture(t),source=await caller(),id=(await create(source)).id,records=new TaskRecords(s);
  await records.history(id,'repository_evolved',{pr:7,head_sha:'a'.repeat(40),merge_sha:'b'.repeat(40)});
  const offered='task_history:'+copyGet(s, 'SELECT max(id) id FROM task_history WHERE task_id=?',id).id;
  const original=await commands.tool(source,'read_managed_task',{task_id:id,source:offered,length:1200});
  assert.equal(original.record.type,'repository_evolved');assert.equal(JSON.parse(original.record.chunk).data.merge_sha,'b'.repeat(40));
  await records.history(id,'runtime_log',{private_transcript:'must-not-be-offered'});const hidden='task_history:'+copyGet(s, 'SELECT max(id) id FROM task_history WHERE task_id=?',id).id;
  const denied=await commands.tool(source,'read_managed_task',{task_id:id,source:hidden});assert.equal(denied.evidence.error,'evidence_not_offered');assert.ok(!JSON.stringify(denied).includes('must-not-be-offered'));
});

test('task facts separate recorded acceptance, a changed workspace checkpoint, publication and failure refs',async t=>{
  const {s,commands,caller,create}=await fixture(t),source=await caller(),id=(await create(source)).id,records=new TaskRecords(s);
  const candidate=await records.submit(id,[{kind:'report',reference:'delivery',version:'v1',content:{private_body:'large-body-must-stay-out'}}],[],{});
  await records.decide(id,candidate.id,candidate.revision,{outcome:'pass',reason:'v1 only',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true},'completed');
  await records.history(id,'artifact_checkpoint',{tree_sha:'v2',base_sha:'base',revision:candidate.revision});await records.history(id,'retry_failure',{code:'test_failure',group:'execution',count:1,attempt:2,detail:'full-observation-not-in-brief'});
  await seed(s, "INSERT INTO bot_pull_requests VALUES('r',7,'7','bot','r','bot/facts',?,?,0)", 'a'.repeat(40), id);
  const context=(await commands.tool(source,'read_managed_task',{task_id:id})).task,facts=context.facts;
  assert.equal(facts.acceptance.candidate_id,candidate.id);assert.equal(facts.workspace_checkpoint.tree_sha,'v2');assert.equal(facts.publication.pr_number,7);assert.equal(facts.recent_failures[0].code,'test_failure');
  assert.equal(facts.history.tool,'read_task_history');assert.ok(!JSON.stringify(context).includes('large-body-must-stay-out'));assert.ok(!JSON.stringify(facts).includes('full-observation-not-in-brief'));
});

test('all delegating callers unify created tasks onto the Task Manager team with optional suggested_role; non-delegating roles stay self-executing', async t => {
  const { s, commands, caller, save, create } = await fixture(t);
  const description = taskManagementTools.find(tool => tool.function.name === 'create_task').function.description;
  assert.match(description, /Every task is one generic task \(`task\.request`\) coordinated in unified Task Manager team mode/);
  assert.match(description, /Omit executor_role \(every project task enters the Task Manager team; an optional role hint is advisory only unless the caller lacks delegation\)/);
  const manager = (await roleTaskCaller(s, 'r', 'manager', { conversation_id: 'chat-m', source_message: 'message-m', guard() {} }));
  const named = await create(manager, 'Fix the parser', { executor_role: 'manager' }), omitted = await create(manager, 'Fix the formatter');
  for (const task of [named, omitted]) {
    assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', task.id).executor_role, null);
    assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?', task.id).input).executor_role, undefined);
  }
  // Passing executor_role='dev' from Manager also unifies onto the Manager team with suggested_role='dev'.
  const dev = await create(manager, 'Fix a typo', { executor_role: 'dev' });
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', dev.id).executor_role, null);
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?', dev.id).input).executor_role, undefined);
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?', dev.id).input).suggested_role, 'dev');
  // PR development task also unifies onto the Task Manager team even if executor_role='dev' is passed.
  await seed(s, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='r'");
  const prDev = await create(manager, 'Implement feature PR', { executor_role: 'dev', intent: 'development', endpoint: 'reviewable_pull_request', writes: ['pull_request'] });
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', prDev.id).executor_role, null);
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?', prDev.id).input).executor_role, undefined);
  // A delegating worker role creating a task also unifies onto the Manager team; a non-delegating role keeps its own executor_role.
  const selfOnly = await create(caller(), 'Self-isolated check');
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', selfOnly.id).executor_role, 'reviewer');
  await save('reviewer', { delegation: 'allow' });
  const other = await create(caller(), 'Coordinate elsewhere', { executor_role: 'manager' });
  assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?', other.id).executor_role, null);
  assert.equal(JSON.parse(copyGet(s, 'SELECT input FROM tasks WHERE id=?', other.id).input).executor_role, undefined);
  void commands;
});
