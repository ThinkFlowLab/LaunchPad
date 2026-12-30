import {digest} from '../../../../dist/core/security.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import {historyData} from '../../../../dist/storage/payloads.js';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {roleTaskCaller,taskToolAllowed} from '../../../../dist/tasks/management.js';
import {assertRequestPullRequest} from '../../../../dist/tasks/pull-request.js';
import {taskPermissions} from '../../../../dist/tasks/configuration.js';
import {TaskError} from '../../../../dist/agent/common.js';
import {roleConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
async function fixture(t){
 const s=await openStore(':memory:',Buffer.alloc(32,7));t.after(()=>s.close());
 await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','1','a')");await scriptedRoles(s,'r');
 await seed(s, "INSERT INTO policies(repository_id,enabled,development_enabled) VALUES('r',1,1)");
 const cfg=(await liveRoleConfiguration(s, 'r'));cfg.enabled=true;await seedRoleHead(s, 'r', cfg);
 await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('parent','r','development.issue','running','Full roadmap','{}')");
 await new TaskRecords(s).contract('parent',{goal:'Full roadmap',scope:['Full roadmap'],criteria:['Both capabilities and integration'],endpoint:'reviewable_pull_request'});
 const caller=(await roleTaskCaller(s,'r','manager',{source_task_id:'parent',guard(){if(copyGet(s, "SELECT status FROM tasks WHERE id='parent'").status==='cancelled')throw new TaskError('task_claim_revoked','cancelled');}}));
 return {s,caller,commands:new TaskCommands(s),args:{request:'Deliver an independent capability',criteria:['Executable tests and working capability'],endpoint:'reviewable_pull_request'}};
}
test('D admission uses ordinary development authority, with identical independent and child execution',async t=>{
 const {s,caller,commands,args}=await fixture(t);assert.equal(copyGet(s, 'SELECT work_settings FROM policies').work_settings,'{}');
 const plain=await commands.tool(caller,'create_task',args),child=await commands.tool(caller,'create_task',{...args,as_child:true});
 assert.ok(plain.id);assert.ok(child.id);assert.notEqual(plain.id,child.id);
 for(const result of [plain,child]){const task=copyGet(s, 'SELECT * FROM tasks WHERE id=?',result.id);assert.equal(task.kind,'task.request');assert.deepEqual(JSON.parse(copyGet(s, 'SELECT writes FROM task_write_grants WHERE task_id=?',task.id).writes),['pull_request']);assert.equal(task.object_number,null);await assertRequestPullRequest(s,task);assert.deepEqual((await taskPermissions(s,task)).writes,['code','pull_request']);assert.equal(copyGet(s, 'SELECT executor_role FROM task_origins WHERE task_id=?',task.id).executor_role,null);assert.equal(await taskToolAllowed(s,task,'dev','write_file'),true);assert.equal((await commands.tool(caller,'create_task',{...args,...(result===child?{as_child:true}:{})})).id,result.id);}
 assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,1);
 const report=await commands.tool(caller,'create_task',{request:'Observe repository facts',criteria:['Factual report']});assert.equal(copyGet(s, 'SELECT kind FROM tasks WHERE id=?',report.id).kind,'task.request');
 // An ordinary task inherits the capability ceiling (#850) for its own checkout; a PR needs a grant (#814).
 assert.deepEqual((await taskPermissions(s,copyGet(s, 'SELECT * FROM tasks WHERE id=?',report.id))).writes,['code']);
});
test('refused development creation returns useful feedback, leaves no task and allows a different decision',async t=>{
 const {s,caller,commands,args}=await fixture(t);await seed(s, "UPDATE policies SET capability_ceiling='comment'");const before=copyGet(s, 'SELECT count(*) n FROM tasks').n;
 const refused=await commands.tool(caller,'create_task',{...args,as_child:true});assert.equal(refused.error,'capability_ceiling');assert.equal(refused.needed,'develop');assert.equal(refused.ceiling,'comment');assert.equal(refused.created,false);assert.match(refused.instruction,/capability ceiling/);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,before);assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,0);
 assert.ok((await commands.tool(caller,'create_task',{request:'Report missing development setup',criteria:['Name missing setup']})).id);
});
test('development intent and parent linkage cannot turn an ordinary report into source write authority',async t=>{
 // Ordinary tasks inherit the ceiling (#850); one an administrator narrowed to no writes lends none.
 const {s,commands,args}=await fixture(t);await seed(s, "UPDATE tasks SET kind='task.request' WHERE id='parent'");await seed(s, `UPDATE policies SET work_settings='{"task.request":{"writes":[]}}'`);
 const caller=(await roleTaskCaller(s,'r','manager',{source_task_id:'parent',guard(){}}));
 for(const as_child of [false,true])assert.equal((await commands.tool(caller,'create_task',{...args,as_child})).error,'task_external_write_forbidden');
 assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,1);
});
test('task creation feedback never swallows live cancellation; ordinary development can be revoked',async t=>{
 const {s,caller,commands,args}=await fixture(t);const {id}=await commands.tool(caller,'create_task',args);await seed(s, "UPDATE policies SET capability_ceiling='comment'");await assert.rejects(()=>assertRequestPullRequest(s,copyGet(s, 'SELECT * FROM tasks WHERE id=?',id)),{code:'granted_write_lowered',state:'waiting_permission'});
 await seed(s, "UPDATE tasks SET status='cancelled' WHERE id='parent'");await assert.rejects(()=>commands.tool(caller,'create_task',args),{code:'task_claim_revoked'});
});

test('an upgraded create retry reuses a legacy software request instead of duplicating it',async t=>{
 const {s,caller,commands,args}=await fixture(t);const first=await commands.tool(caller,'create_task',args);
 const contract={goal:args.request,criteria:args.criteria,scope:[args.request],endpoint:args.endpoint};
 const revision=copyGet(s, "SELECT revision FROM task_records WHERE task_id='parent'").revision;
 const key='managed:'+digest(JSON.stringify([caller.owner_key,caller.source_message,caller.source_task_id,revision,args.request,contract,caller.role]));
 await seed(s, "UPDATE tasks SET kind='task.request',unique_key=? WHERE id=?",key,first.id);
 const retry=await commands.tool(caller,'create_task',args);assert.equal(retry.id,first.id);assert.equal(retry.replayed,true);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,2);
});

test('a native Manager observes admission failure and finishes a coordination turn without a runtime retry',async t=>{
 const {createServer}=await import('node:http'),{once}=await import('node:events');
 const {runRole}=await import('../../../../dist/roles/run.js'),{Redactor}=await import('../../../../dist/agent/common.js');
 const {s}=await fixture(t);let requests=0;
 const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);requests++;
  const observations=body.messages.filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}});
  const error=observations.find(m=>m.error==='invalid_task_endpoint');
  const name=error?'finish_coordination':'create_task',args=error?{action:'continue',reason:'Keep the full parent goal; correct the endpoint and continue planning.'}:{request:'Invalid endpoint combination',criteria:['Working code'],intent:'development',endpoint:'report',as_child:true};
  if(error){assert.equal(error.created,false);assert.equal(error.source_ref,'task:parent');}
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'call-'+requests,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r',?,'fixture',?,'now')",'http://127.0.0.1:'+server.address().port+'/v1',s.secrets.seal({value:'fixture'},'model:m'));await seed(s, "UPDATE policies SET model_id='m'");
 const task=copyGet(s, "SELECT * FROM tasks WHERE id='parent'");
 const result=await runRole({store:s,task,redactor:new Redactor(),guard:async()=>{},system:'Coordinate without accepting or publishing. Preserve the full parent goal.',prompt:'Use tool feedback to continue this coordination turn.',tools:[{type:'function',function:{name:'finish_coordination',description:'Return a coordination note, without completing the task.',parameters:{type:'object',properties:{action:{type:'string'},reason:{type:'string'}},required:['action','reason']}}}],execute:async()=>{throw Error('unexpected tool');},finish:{name:'finish_coordination',validate:x=>x}},'manager');
 assert.match(result.result.reason,/full parent goal/);assert.equal(requests,2);assert.equal(copyGet(s, 'SELECT count(*) n FROM tasks').n,1);assert.equal(copyGet(s, 'SELECT count(*) n FROM task_children').n,0);assert.equal(copyGet(s, "SELECT count(*) n FROM task_runs WHERE role='manager' AND status='fault'").n,0);assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='parent'").status,'running');
 const observations=copyAll(s, "SELECT type,data FROM task_history WHERE task_id='parent' AND type='tool_observation'");
 assert.ok((await Promise.all(observations.map(row=>historyData(s,row)))).some(data=>data.includes('invalid_task_endpoint')));
});

test('ManagementService target-less multi-issue cohesive task.create runs end-to-end through push_bot_branch, multi-Closes PR creation, and settlement (#536)', { timeout: 120000 }, async t => {
 const { createServer } = await import('node:http');
 const { once } = await import('node:events');
 const { ManagementService } = await import('../../../../dist/management/service.js');
 const { RuleService } = await import('../../../../dist/rules/service.js');
 const { TaskEngine } = await import('../../../../dist/agent/engine.js');
 const { resolvePrincipalActor } = await import('../../../../dist/identity/authorization.js');
 const { extractLinkedIssueNumbers, queryRepositoryActiveWork } = await import('../../../../dist/review/pr-overlap.js');
 const { threadKey } = await import('../../../../dist/dispatch/threads.js');
 const { authorizeKnowledgeTask } = await import('../../../fixtures/knowledge-fixture.mjs');
 const { call, createRealGitHubFixture } = await import('../../../fixtures/controlled-git-push-pr-fixture.mjs');

 const fx = await createRealGitHubFixture(t, {
  app: true,
  installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' },
 });
 await seed(fx.store, "INSERT INTO users VALUES('admin','admin','hash','super_admin',1)");
 await seed(fx.store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) VALUES('a','101','fixture/repo','10',1,'now')");

 let devSystemSeen = '';
 let devPromptSeen = null;
 let devToolsSeen = [];
 let managerToolsSeen = [];
 let pushResultSeen = null;
 let openedPrSeen = null;

 const modelServer = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const tools = (body.tools ?? []).map(x => x.function.name);
  const msgs = body.messages;
  const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
  const assistantCalls = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
  let message;

  if (tools.includes('submit_acceptance')) {
   message = call('submit_acceptance', { pass: true, issues: [] });
  } else if (tools.includes('delegate_role')) {
   managerToolsSeen = tools;
   const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
   message = delegated
    ? call('nominate_delivery', { result_ref: delegated.result_ref })
    : call('delegate_role', { role: 'dev', purpose: 'Fix Issues #101 and #102 together in calc.mjs, open one PR closing both, and submit_report', refs: [] });
  } else {
   devSystemSeen = String(msgs.find(m => m.role === 'system')?.content ?? '');
   if (!devPromptSeen) {
    devToolsSeen = tools;
    const userMsg = msgs.find(m => m.role === 'user')?.content;
    try { devPromptSeen = JSON.parse(String(userMsg)); } catch { devPromptSeen = null; }
   }
   const step = assistantCalls.length;
   if (step === 0) {
    message = call('run_command', {
     command: "printf 'export const add = (a, b) => Number(a) + Number(b);\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: resolve #101 and #102 in calc.mjs' && git rev-parse HEAD",
    });
   } else if (step === 1) {
    message = call('push_bot_branch', { test_command: 'node --test', summary: 'Fix calc.mjs for #101 and #102.' });
   } else if (step === 2) {
    pushResultSeen = toolMsgs.at(-1);
    message = call('github_write', {
     method: 'POST',
     path: '/pulls',
     body: {
      title: 'fix(calc): resolve #101 and #102 in calc.mjs',
      head: pushResultSeen.branch,
      base: pushResultSeen.base_branch,
      body: `Cohesive batch fix for shared calc.mjs validation and sum logic.\n\nCloses #101\nCloses #102\nRefs #103\n\nCommit: \`${pushResultSeen.remote_sha}\``,
     },
     key: 'open-batch-pr',
    });
   } else {
    openedPrSeen = toolMsgs.at(-1);
    message = call('submit_report', { summary: `Opened cohesive PR #${openedPrSeen.number} closing #101 and #102.`, artifacts: [] });
   }
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message }] }));
 });
 modelServer.listen(0, '127.0.0.1');
 await once(modelServer, 'listening');
 t.after(() => new Promise(r => { modelServer.close(r); modelServer.closeAllConnections(); }));

 await seed(
  fx.store,
  "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101',?,'fixture',?,'now')",
  `http://127.0.0.1:${modelServer.address().port}/v1`,
  fx.store.secrets.seal({ value: 'fixture-key' }, 'model:m'),
 );
 await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

 const commands = new TaskCommands(fx.store);
 const management = new ManagementService(fx.store, new RuleService(fx.store, fx.computer, fx.apiUrl), commands, fx.computer, fx.apiUrl);
 const actor = resolvePrincipalActor(fx.store, 'admin', null, null);
 const rev = await management.revision({ project_id: '101' });

 // 1. Submit target-less multi-issue cohesive development task.create through ManagementService.
 const receipt = await management.submit(actor, {
  operation: 'task.create',
  target: { project_id: '101' },
  arguments: {
   request: 'Batch fix closely related calc.mjs Issues #101 (wrong operator) and #102 (numeric coercion) in one PR; note partial follow-up #103.',
   intent: 'development',
   writes: ['pull_request'],
   contract: {
    goal: 'Fix Issues #101 and #102 together in calc.mjs and deliver one cohesive PR closing #101 and #102 (Refs #103).',
    scope: ['calc.mjs', 'calc.test.mjs', 'Issues #101, #102, #103'],
    criteria: ['Fix #101 and #102 in calc.mjs', 'PR body explicitly lists Closes #101, Closes #102, and Refs #103'],
    endpoint: 'reviewable_pull_request',
   },
  },
  expected_revision: rev,
  idempotency_key: 'multi-issue-batch-536',
  source_conversation: 'conv-536',
  source_message: 'msg-536',
 });
 assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
 const taskId = receipt.result.id;
 assert.ok(taskId);

 const createdRow = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
 assert.equal(createdRow.kind, 'task.request');
 assert.equal(createdRow.object_number, null, 'target-less multi-issue task must leave object_number null');
 assert.equal(JSON.parse(createdRow.input).target, undefined, 'target-less multi-issue task must not forge a single-Issue target');
 assert.deepEqual(JSON.parse(copyGet(fx.store, 'SELECT writes FROM task_write_grants WHERE task_id=?', taskId).writes), ['pull_request']);

 // 2. Run the target-less task end-to-end through TaskEngine -> push_bot_branch -> POST /pulls -> settlement.
 await authorizeKnowledgeTask(fx.store, taskId);
 const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
 t.after(() => engine.close());
 await engine.tick();
 await Promise.all(engine.active.values());

 const doneRow = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
 assert.equal(doneRow.status, 'pr_opened', JSON.stringify({ status: doneRow.status, error: doneRow.error_code, result: doneRow.result }));
 const finalResult = JSON.parse(doneRow.result);
 assert.equal(finalResult.pr_number, 10);
 assert.equal(finalResult.branch, `bot/task-${taskId}`);

 // Verify prompts & tools received by Dev / Manager for a target-less development task.
 assert.ok(devPromptSeen, 'dev must receive structured task prompt');
 assert.equal(devPromptSeen.delivery_context.target, null);
 assert.equal(devPromptSeen.delivery_context.intended_delivery, 'pull_request');
 assert.equal(devPromptSeen.delivery_context.base_branch, 'main');
 assert.match(devPromptSeen.delivery_context.pr_base_semantics, /Closes #<N>.*Fixes #<N>.*every resolved Issue named in the contract or request/i);
 assert.match(devPromptSeen.delivery_context.pr_base_semantics, /PATCH \/pulls\/\{n\}/);
 assert.match(devPromptSeen.contract.goal, /#101.*#102/);
 assert.match(JSON.parse(devPromptSeen.source_context).request, /#101.*#102/);
 assert.ok(!managerToolsSeen.includes('report_development_milestone'), 'target-less multi-issue task must not offer single-Issue milestone tool to Manager');
 assert.ok(!devToolsSeen.includes('report_development_milestone'), 'target-less multi-issue task must not offer single-Issue milestone tool to Dev');
 assert.match(devSystemSeen, /Closes #<N>.*Fixes #<N>/);

 // Verify push_bot_branch output, bot_pull_requests registration, multi-Closes parsing, active work summary, and thread key.
 assert.equal(pushResultSeen.ok, true);
 assert.equal(pushResultSeen.branch, `bot/task-${taskId}`);
 assert.match(pushResultSeen.next_step, /every resolved Issue named in the contract or request/i);
 const botPrRow = copyGet(fx.store, 'SELECT * FROM bot_pull_requests WHERE repository_id=? AND number=?', '101', 10);
 assert.equal(botPrRow.source_task_id, taskId);
 assert.equal(botPrRow.branch, `bot/task-${taskId}`);
 const [{ n: progressCount }] = await fx.store.pg.sql`SELECT count(*)::int AS n FROM issue_development_progress WHERE task_id=${taskId}`;
 assert.equal(progressCount, 0);

 const openedPr = fx.state.prs.find(p => p.number === 10);
 assert.ok(openedPr, 'opened PR #10 must exist in fixture GitHub');
 assert.deepEqual(extractLinkedIssueNumbers(openedPr.body, 'fixture/repo', 10), [101, 102]);
 const activeWork = await queryRepositoryActiveWork(fx.store, '101');
 assert.ok(activeWork.open_bot_pull_requests.some(p => p.number === 10 && p.source_task_id === taskId && p.root_issue_number === null));
 assert.equal(await threadKey(fx.store, { repository_id: '101', object_type: 'pr', object_number: 10 }), '101:pr:10');
});

test('target-less development tasks honor policies.base_branch and fall back to default branch when missing (#536)', { timeout: 120000 }, async t => {
 const { createServer } = await import('node:http');
 const { once } = await import('node:events');
 const { writeFileSync } = await import('node:fs');
 const { join } = await import('node:path');
 const { ManagementService } = await import('../../../../dist/management/service.js');
 const { RuleService } = await import('../../../../dist/rules/service.js');
 const { TaskEngine } = await import('../../../../dist/agent/engine.js');
 const { resolvePrincipalActor } = await import('../../../../dist/identity/authorization.js');
 const { git } = await import('../../../fixtures/git-server.mjs');
 const { authorizeKnowledgeTask } = await import('../../../fixtures/knowledge-fixture.mjs');
 const { call, createRealGitHubFixture } = await import('../../../fixtures/controlled-git-push-pr-fixture.mjs');

 const fx = await createRealGitHubFixture(t, {
  app: true,
  installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' },
 });
 await seed(fx.store, "INSERT INTO users VALUES('admin','admin','hash','super_admin',1)");
 await seed(fx.store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) VALUES('a','101','fixture/repo','10',1,'now')");

 // Create a custom base branch `release-next` whose commit differs from `main`.
 git(fx.seedDir, 'checkout', '-b', 'release-next');
 writeFileSync(join(fx.seedDir, 'release-marker.txt'), 'release-next-base\n');
 git(fx.seedDir, 'add', 'release-marker.txt');
 git(fx.seedDir, 'commit', '-m', 'chore: diverge release-next from main');
 git(fx.seedDir, 'push', 'origin', 'release-next');
 const releaseNextSha = fx.readRef('release-next');
 assert.ok(releaseNextSha && releaseNextSha !== fx.mainSha, 'release-next must diverge from main');

 async function runCase(configuredBase, idempotencyKey, fileName) {
  await seed(fx.store, "UPDATE policies SET base_branch=? WHERE repository_id='101'", configuredBase);
  let checkedOutParentSha = null;
  let devPromptSeen = null;
  let pushResultSeen = null;
  let openedPrSeen = null;

  const modelServer = createServer(async (req, res) => {
   let raw = '';
   for await (const chunk of req) raw += chunk;
   const body = JSON.parse(raw);
   const tools = (body.tools ?? []).map(x => x.function.name);
   const msgs = body.messages;
   const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
   const assistantCalls = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
   let message;

   if (tools.includes('submit_acceptance')) {
    message = call('submit_acceptance', { pass: true, issues: [] });
   } else if (tools.includes('delegate_role')) {
    const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
    message = delegated
     ? call('nominate_delivery', { result_ref: delegated.result_ref })
     : call('delegate_role', { role: 'dev', purpose: 'Commit a small change and open PR from current base.', refs: [] });
   } else {
    if (!devPromptSeen) {
     try { devPromptSeen = JSON.parse(String(msgs.find(m => m.role === 'user')?.content ?? '')); } catch { devPromptSeen = null; }
    }
    const step = assistantCalls.length;
    if (step === 0) {
     message = call('run_command', {
      command: `PARENT=$(git rev-parse HEAD) && echo "PARENT_SHA=$PARENT" && printf 'ok\\n' > ${fileName} && git add ${fileName} && git commit -m 'fix: ${fileName}' && git rev-parse HEAD`,
     });
    } else if (step === 1) {
     const lastTool = toolMsgs.at(-1) ?? {};
     const cmdOut = String(lastTool.stdout ?? lastTool.output ?? '');
     checkedOutParentSha = /PARENT_SHA=([a-f0-9]{40})/.exec(cmdOut)?.[1] ?? null;
     message = call('push_bot_branch', { test_command: 'true', summary: `Add ${fileName}.` });
    } else if (step === 2) {
     pushResultSeen = toolMsgs.at(-1);
     message = call('github_write', {
      method: 'POST',
      path: '/pulls',
      body: {
       title: `fix: ${fileName}`,
       head: pushResultSeen.branch,
       base: pushResultSeen.base_branch,
       body: `Closes #201\nCloses #202\n\nCommit: \`${pushResultSeen.remote_sha}\``,
      },
      key: `open-pr-${idempotencyKey}`,
     });
    } else {
     openedPrSeen = toolMsgs.at(-1);
     message = call('submit_report', { summary: `Opened PR #${openedPrSeen.number}.`, artifacts: [] });
    }
   }
   res.writeHead(200, { 'Content-Type': 'application/json' });
   res.end(JSON.stringify({ choices: [{ message }] }));
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  try {
   await seed(
    fx.store,
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,'101',?,'fixture',?,'now')",
    `m-${idempotencyKey}`,
    `http://127.0.0.1:${modelServer.address().port}/v1`,
    fx.store.secrets.seal({ value: 'fixture-key' }, `model:m-${idempotencyKey}`),
   );
   await seed(fx.store, "UPDATE policies SET model_id=? WHERE repository_id='101'", `m-${idempotencyKey}`);

   const commands = new TaskCommands(fx.store);
   const management = new ManagementService(fx.store, new RuleService(fx.store, fx.computer, fx.apiUrl), commands, fx.computer, fx.apiUrl);
   const actor = resolvePrincipalActor(fx.store, 'admin', null, null);
   const rev = await management.revision({ project_id: '101' });
   const receipt = await management.submit(actor, {
    operation: 'task.create',
    target: { project_id: '101' },
    arguments: {
     request: `Batch fix #201 and #202 on ${configuredBase}`,
     intent: 'development',
     writes: ['pull_request'],
     contract: {
      goal: `Resolve #201 and #202 together via one PR on ${configuredBase}`,
      scope: [fileName],
      criteria: ['Closes #201 and Closes #202'],
      endpoint: 'reviewable_pull_request',
     },
    },
    expected_revision: rev,
    idempotency_key: idempotencyKey,
    source_conversation: 'conv-base-536',
    source_message: `msg-${idempotencyKey}`,
   });
   assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
   const taskId = receipt.result.id;
   await authorizeKnowledgeTask(fx.store, taskId);
   const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
   try {
    await engine.tick();
    await Promise.all(engine.active.values());
   } finally {
    engine.close();
   }
   const doneRow = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
   assert.equal(doneRow.status, 'pr_opened', JSON.stringify({ status: doneRow.status, error: doneRow.error_code }));
   const result = JSON.parse(doneRow.result);
   const pr = fx.state.prs.find(p => p.number === result.pr_number);
   const pushedParentSha = git(fx.bareDir, 'rev-parse', `refs/heads/${result.branch}^`);
   return { checkedOutParentSha: checkedOutParentSha ?? pushedParentSha, pushedParentSha, devPromptSeen, pushResultSeen, pr, input: JSON.parse(doneRow.input) };
  } finally {
   await new Promise(r => { modelServer.close(r); modelServer.closeAllConnections(); });
  }
 }

 // 1. Existing custom policy.base_branch is checked out, exposed in delivery_context, and used as PR base.
 const custom = await runCase('release-next', 'custom-base-536', 'custom-base.txt');
 assert.equal(custom.checkedOutParentSha, releaseNextSha, 'must check out policies.base_branch SHA rather than default branch');
 assert.equal(custom.pushedParentSha, releaseNextSha, 'pushed bot branch commit must descend directly from policies.base_branch SHA');
 assert.equal(custom.devPromptSeen.delivery_context.base_branch, 'release-next');
 assert.equal(custom.pushResultSeen.base_branch, 'release-next');
 assert.equal(custom.pr.base.ref, 'release-next');
 assert.equal(custom.input.base_branch, 'release-next');
 assert.equal(custom.input.base_ref_sha, releaseNextSha);

 // 2. Missing policy.base_branch ref falls back cleanly to github.defaultBranch (`main`).
 const fallback = await runCase('missing-branch', 'missing-base-536', 'fallback-base.txt');
 assert.equal(fallback.checkedOutParentSha, fx.mainSha, 'missing policies.base_branch must fall back to default branch SHA');
 assert.equal(fallback.pushedParentSha, fx.mainSha, 'fallback bot branch commit must descend directly from default branch SHA');
 assert.equal(fallback.devPromptSeen.delivery_context.base_branch, 'main');
 assert.equal(fallback.pushResultSeen.base_branch, 'main');
 assert.equal(fallback.pr.base.ref, 'main');
 assert.equal(fallback.input.base_branch, 'main');
 assert.equal(fallback.input.base_ref_sha, fx.mainSha);
});
