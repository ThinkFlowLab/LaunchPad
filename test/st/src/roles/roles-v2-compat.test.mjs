import { legacySkillBinding } from '../../../fixtures/skill-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspace as runnerWorkspace } from '../../../../runner/workspace.mjs';
import { historyData } from '../../../../dist/storage/payloads.js';
import { runRole, roleInstance, roleConfig } from '../../../../dist/roles/run.js';
import { runTeam } from '../../../../dist/roles/team.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { resolveRole, readSkillFiles } from '../../../../dist/roles/definition.js';
import { roleTemplate, systemInstructions } from '../../../../dist/roles/pool.js';
import { roleAssignmentContext } from '../../../../dist/agent/profiles.js';
import { controllerWorkspace } from '../../../../dist/roles/workspace.js';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { openModel } from '../../../../dist/agent/model.js';
import { roleHarness, harnesses } from '../../../../dist/roles/harness.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { fakeRunner } from '../../../fixtures/pi-mailbox.mjs';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { planWorktree } from '../../../../dist/projects/worktrees.js';
import { environment } from '../../../../runner/command.mjs';
import { git } from '../../../fixtures/git-server.mjs';
import { tool, call, admin, rolesUrl, results, isController, fixture, rejects } from '../../../fixtures/roles-v2-fixture.mjs';
import { seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

test('task defaults pin V2 roles and model snapshots while new tasks take the new defaults', async t => {
  const f=await fixture(t,body=>call('finish',{prompt:body.messages[0].content}));
  const original=await f.put({roles:[{role_id:'reviewer',persona_prompt:'Pinned task persona.',model_profile_ref:{model_id:'m2'}}]});
  await captureTaskConfiguration(f.s,'t');
  await f.put({roles:[{role_id:'reviewer',persona_prompt:'Future task persona.',model_profile_ref:{model_id:'m3'}}]});
  await seed(f.s, "UPDATE policies SET model_id='m3' WHERE repository_id='r'");
  const first=await runRole(f.spec,'reviewer',undefined,undefined,{prepare:async(instance,resolved)=>{
    assert.ok(instance.snapshot_id);assert.equal(instance.config_revision,original.revision);
    assert.equal(resolved.snapshot.model.id,'m2');
  }});
  assert.ok(first.result.prompt.includes('Pinned task persona.'));assert.equal(f.requests[0].model,'reviewer-model');
  assert.equal((await roleConfig(f.s,f.task)).revision,original.revision);
  await runRole(f.spec,'reviewer');assert.equal(f.requests[1].model,'reviewer-model');
  await seed(f.s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('new','r','task.request','running','New task','{}')");
  await captureTaskConfiguration(f.s,'new');const next=await runRole({...f.spec,task:copyGet(f.s, "SELECT * FROM tasks WHERE id='new'")},'reviewer');
  assert.ok(next.result.prompt.includes('Future task persona.'));assert.equal(f.requests[2].model,'workflow-model');
});

test('explicit V2 apply continues a pinned task at a checkpoint and keeps the applied revision for later assignments', async t => {
  let f,applied;
  f=await fixture(t,async (body,n)=>{
    if(n===1){
      assert.ok(body.messages[0].content.includes('Creation revision.'));
      applied=await f.put({roles:[{role_id:'reviewer',persona_prompt:'Explicit revision.'}]});
      assert.equal((await roleApi(f.s,admin,'POST',new URL('http://local/api/tasks/t/roles/apply'),{role:'reviewer',expected_revision:applied.revision})).pending,true);
      return call('read_file',{path:'README.md'});
    }
    assert.ok(body.messages[0].content.includes('Explicit revision.'));return call('finish',{ok:true});
  });
  await f.put({roles:[{role_id:'reviewer',persona_prompt:'Creation revision.'}]});await captureTaskConfiguration(f.s,'t');
  const result=await runRole({...f.spec,tools:[tool('read_file'),tool('finish')],execute:async()=>({content:'Observed file'})},'reviewer');
  const instance=copyGet(f.s, 'SELECT * FROM role_instances WHERE id=?',result.instance_id);assert.equal(instance.config_revision,applied.revision);
  const runs=copyAll(f.s, 'SELECT * FROM task_runs WHERE role_instance_id=? ORDER BY rowid',result.instance_id);
  assert.equal(runs[0].stop_reason,'role_revision_checkpoint');assert.notEqual(runs[0].role_snapshot,runs[1].role_snapshot);
  await f.put({roles:[{role_id:'reviewer',persona_prompt:'Future defaults only.'}]});
  assert.equal((await runRole(f.spec,'reviewer')).instance_id,result.instance_id);
  assert.equal(copyGet(f.s, 'SELECT config_revision FROM role_instances WHERE id=?',result.instance_id).config_revision,applied.revision);
});

for (const action of ['continue','wait','needs_help']) test(`Manager can finish ${action} without nominating or publishing`,async t=>{
 const f=await fixture(t,()=>call('finish_coordination',{action,reason:'Investigation is complete; no delivery intended',help_from:'project owner',resume_condition:'CI account budget restored',delay_seconds:30}));await f.put({roles:[{role_id:'manager',harness_ref:{id:'scripted'}}]});
 await assert.rejects(runTeam(f.spec,{prepare:async()=>{}}),error=>error.code===(action==='needs_help'?'manager_needs_help':'manager_deferred')&&error.state===(action==='needs_help'?'needs_help':'retry_wait'));
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='delivery_nominated'").n,0);
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='manager_disposition'").n,1);
 assert.equal(copyGet(f.s, "SELECT status FROM task_runs WHERE role='manager' ORDER BY rowid DESC LIMIT 1").status,'succeeded');
});

test('Manager final reserved turn still permits non-delivery disposition instead of forcing nomination',async t=>{
 const f=await fixture(t,(body,n)=>n<32?call('read_task_history',{limit:1}):call('finish_coordination',{action:'continue',reason:'Preserve investigation and continue later',delay_seconds:30}));await f.put({roles:[{role_id:'manager',harness_ref:{id:'scripted'}}]});
 await assert.rejects(runTeam(f.spec,{prepare:async()=>{}}),e=>e.code==='manager_deferred');
 assert.equal(f.requests.at(-1).tool_choice,'auto');assert.ok(f.requests.at(-1).tools.some(t=>t.function.name==='finish_coordination'));
 assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='delivery_nominated'").n,0);
});


test('legacy bound files reopen and save as ordinary Skills without losing provenance or widening permissions', async t => {
  const f = await fixture(t, () => call('finish', {})), path = 'playbooks/review.md', content = 'Previously pinned instructions, not a current catalog.';
  const initial = await f.put({ skills: [{ id: 'legacy', source: { type: 'inline', files: [{ path, content }] } }], roles: [{ role_id: 'reviewer', skill_bundle_ref: { id: 'legacy' } }] });
  const old = await legacySkillBinding(f.s, 'r', initial, 'legacy'), original = structuredClone(old.skills[0]);
  const reopened = await roleApi(f.s, admin, 'GET', rolesUrl, {});
  assert.equal(reopened.playbooks, undefined); assert.deepEqual(reopened.skill_inputs[0].source, { type: 'inline', files: [{ path, content }] });
  assert.equal(reopened.configuration.skills[0].source.type, 'inline');
  assert.equal(reopened.configuration.skills[0].source.origin.content_hash, original.content_hash);
  assert.equal(reopened.configuration.skills[0].content_hash, original.content_hash);
  assert.equal(JSON.parse(copyGet(f.s, "SELECT source FROM skill_bundle_revisions WHERE id='legacy' AND revision=1").source).type, 'builtin');
  const before = (await resolveRole(f.s, 'r', 'reviewer', 'task.request')).snapshot;
  const saved = await f.put({ skills: [{ id: 'legacy', source: { type: 'builtin', playbooks: ['review'] } }], roles: [{ role_id: 'reviewer', skill_bundle_ref: { id: 'legacy' }, permissions: { ...initial.roles.find(r => r.role_id === 'reviewer').permissions, playbooks: 'write' } }] });
  assert.equal(saved.skills[0].revision, 2); assert.equal(saved.skills[0].source.type, 'inline'); assert.deepEqual(saved.skills[0].files, original.files);
  assert.equal(saved.skills[0].source.origin.content_hash, original.content_hash);
  const after = (await resolveRole(f.s, 'r', 'reviewer', 'task.request')).snapshot;
  assert.deepEqual(before.capability.tools, after.capability.tools); assert.equal(after.capability.permissions.playbooks, undefined);
  assert.deepEqual((await readSkillFiles(f.s, 'r', before.skills)), (await readSkillFiles(f.s, 'r', after.skills)));
  const roundTrip = await roleApi(f.s, admin, 'GET', rolesUrl, {});
  const again = await f.put({ skills: roundTrip.skill_inputs, roles: [{ role_id: 'reviewer', skill_bundle_ref: { id: 'legacy' } }] });
  assert.deepEqual(again.skills, saved.skills);
  await rejects(() => f.put({ expected_revision: 1 }), 'role_configuration_conflict', 'expected_revision');
  for (const input of [{ id: 'new-binding', source: { type: 'builtin', playbooks: ['review'] } }, { id: 'legacy', source: { type: 'builtin', playbooks: ['research'] } }])
    await rejects(() => f.put({ skills: [input] }), 'retired_skill_source', 'skills[0].source.type');
});

test('a frozen legacy task and role snapshot rebuild from facts and read the actual pinned Skill through read_skill', async t => {
  const path = 'playbooks/review.md', content = 'Retain the ORIGINAL fixed instructions.';
  const f = await fixture(t, body => {
    assert.ok(!body.tools.some(t => ['read_playbook','select_playbooks'].includes(t.function.name)));
    assert.ok(!/playbook_catalog|playbook_request|Discover optional playbooks/.test(JSON.stringify(body.messages.slice(0, 2))));
    const observed = results(body.messages).find(r => r.path === path);
    if (!observed) return call('read_skill', { path });
    assert.equal(observed.content, content); assert.equal(observed.sha256, createHash('sha256').update(content).digest('hex'));
    return call('finish', { summary: 'Read the fixed original content.' });
  });
  const initial = await f.put({ skills: [{ id: 'legacy', source: { type: 'inline', files: [{ path, content }] } }], roles: [{ role_id: 'reviewer', skill_bundle_ref: { id: 'legacy' }, persona_prompt: 'Inspect actual boundaries. Discover optional playbooks.' }] });
  const old = await legacySkillBinding(f.s, 'r', initial, 'legacy');
  await captureTaskConfiguration(f.s, 't');
  const fixed = JSON.parse(copyGet(f.s, "SELECT snapshot FROM task_execution_configs WHERE task_id='t'").snapshot); fixed.roles = old;
  await seed(f.s, "UPDATE task_execution_configs SET snapshot=? WHERE task_id='t'", JSON.stringify(fixed));
  const instance = await roleInstance(f.s, f.task, 'reviewer'), previous = (await resolveRole(f.s, 'r', 'reviewer', 'task.request')).snapshot;
  previous.capability.tools.push('read_playbook', 'select_playbooks'); previous.skills.source = old.skills[0].source;
  await seed(f.s, 'INSERT INTO role_snapshots VALUES(?,?,?,?,?,?,?)', 'previous-snapshot', 'r', 'reviewer', 1, 1, JSON.stringify(previous), 'now');
  await seed(f.s, "UPDATE role_instances SET snapshot_id='previous-snapshot',session=?,harness_state=?,runtime=?,sequence=1 WHERE id=?", JSON.stringify([{ role: 'user', content: 'playbook_catalog: obsolete' }]), '{"session_id":"obsolete"}', '{"workspace_id":"obsolete"}', instance.id);
  await f.records.progress('t', ['Original checkpoint retained'], 'Read fixed skill');
  // Current project content may change; the interrupted task still owns its original source/version.
  await f.put({ skills: [{ id: 'legacy', source: { type: 'inline', files: [{ path, content: 'NEW instructions for new tasks' }] } }], roles: [{ role_id: 'reviewer', skill_bundle_ref: { id: 'legacy' } }] });
  const input = { playbook_catalog: ['obsolete'], playbook_request: ['review'], task: await f.records.context('t') };
  const run = await runRole({ ...f.spec, prompt: JSON.stringify(input) }, 'reviewer');
  assert.equal(run.instance_id, instance.id); assert.equal(run.result.summary, 'Read the fixed original content.');
  const read = JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE type='skill_read'").data);
  assert.equal(read.bundle.revision, old.skills[0].revision); assert.equal(read.bundle.content_hash, old.skills[0].content_hash);
  assert.equal(read.bundle.source.type, 'inline'); assert.equal(read.bundle.source.origin.type, 'builtin');
  assert.ok(copyGet(f.s, "SELECT 1 FROM task_history WHERE type='role_guidance_migrated'"));
  assert.deepEqual((await f.records.get('t')).progress.completed, ['Original checkpoint retained']);
  assert.equal(JSON.parse(copyGet(f.s, "SELECT snapshot FROM role_snapshots WHERE id='previous-snapshot'").snapshot).skills.source.type, 'builtin');
});


test('an old live Pi session is rejected before any provider request, allowing normal workspace recovery', async t => {
  const f = await fixture(t, () => call('finish', {}));
  const runner = fakeRunner(), workspace = new Workspace(f.s, runner.manager, { ...f.task, workspace_id: 'f'.repeat(48) }, f.spec.redactor, async () => {}, () => {});
  const config = { system: 'Old runtime', prompt: JSON.stringify({ playbook_catalog: ['old'] }), tools: [tool('read_playbook'), tool('finish')] };
  await workspace.call('legacy-config', { type: 'workspace_agent_config', base64: Buffer.from(JSON.stringify(config)).toString('base64'), offset: 0, final: true });
  await workspace.call('legacy-start', { type: 'workspace_agent_start' });
  let requests = 0;
  const session = roleHarness('pi').createSession({ ...f.spec, pi: { workspace, resume: true } }, { guard: async () => {}, model: {}, request: async () => { requests++; throw Error('must not reach provider'); } });
  await assert.rejects(session.run(), e => e.code === 'execution_interrupted' && e.state === 'waiting_environment');
  await session.close(); assert.equal(requests, 0); assert.equal(f.requests.length, 0);
  assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='t'").status, 'running');
});

test('pre-snapshot role instances rebuild obsolete guidance while preserving task and role identity', async t => {
  const f = await fixture(t, body => { assert.ok(!JSON.stringify(body.messages).includes('Discover optional playbooks')); return call('finish', { summary: 'continued' }); });
  await seedRoleHead(f.s, 'r', { enabled: true, harnesses: { manager: 'scripted' } });
  const instance = await roleInstance(f.s, f.task, 'manager');
  const old = JSON.parse(instance.definition); old.prompt += ' Discover optional playbooks.';
  await seed(f.s, "UPDATE role_instances SET snapshot_id=NULL,definition=?,session=?,sequence=1 WHERE id=?", JSON.stringify(old), JSON.stringify([{ role: 'user', content: 'playbook_catalog: obsolete' }]), instance.id);
  const run = await runRole(f.spec, 'manager'); assert.equal(run.instance_id, instance.id); assert.equal(run.result.summary, 'continued');
  assert.ok(copyGet(f.s, "SELECT 1 FROM task_history WHERE type='role_guidance_migrated'"));
});


test('rebuilding an old Pi role reaps its obsolete live mailbox before starting a new session', async t => {
 const f=await fixture(t,()=>call('finish',{summary:'continued'}));await f.put({roles:[{role_id:'manager',harness_ref:{id:'pi'}}]});
 const runner=fakeRunner(),workspace=new Workspace(f.s,runner.manager,{...f.task,workspace_id:'e'.repeat(48)},f.spec.redactor,async()=>{},()=>{});
 const config={system:'Old runtime',prompt:'Old catalog',tools:[tool('read_playbook'),tool('finish')]};
 await workspace.call('legacy-config',{type:'workspace_agent_config',base64:Buffer.from(JSON.stringify(config)).toString('base64'),offset:0,final:true});
 await workspace.call('legacy-start',{type:'workspace_agent_start'});
 const instance=await roleInstance(f.s,f.task,'manager'),row=copyGet(f.s, 'SELECT snapshot FROM role_snapshots WHERE id=?',instance.snapshot_id),snapshot=JSON.parse(row.snapshot);snapshot.capability.tools.push('read_playbook');
 await seed(f.s, 'INSERT INTO role_snapshots VALUES(?,?,?,?,?,?,?)','old-pi-snapshot','r','manager',1,1,JSON.stringify(snapshot),'now');
 await seed(f.s, "UPDATE role_instances SET snapshot_id='old-pi-snapshot',runtime=?,sequence=1,source_fence='',knowledge_fence='' WHERE id=?",JSON.stringify({workspace_id:workspace.task.workspace_id,generation:f.task.generation}),instance.id);
 const run=await runRole(f.spec,'manager',undefined,undefined,{prepare:controllerWorkspace(workspace)});
 assert.equal(run.result.summary,'continued');assert.equal(run.instance_id,instance.id);assert.equal(runner.spaces.get(workspace.task.workspace_id).alive,false);
 assert.ok(f.requests.every(body=>!body.tools.some(t=>['read_playbook','select_playbooks'].includes(t.function.name))));
});

test('#1358 role save and resolve enforce backend model protocol compatibility while keeping local_config orthogonal', async t => {
  const f = await fixture(t, () => call('finish', { summary: 'ok' }));
  await seed(f.s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m-anth','r','http://127.0.0.1:1/v1/messages','claude-sonnet-4-5',?,'now')", f.s.secrets.seal({ value: 'k' }, 'model:m-anth'));

  // 1. Codex rejects inherited openai-chat-completions and explicit anthropic-messages, accepts openai-responses.
  await rejects(() => f.put({ roles: [{ role_id: 'dev', harness_ref: { id: 'codex' } }] }), 'harness_model_api_unsupported', 'roles.dev.model_profile_ref.api');
  await rejects(() => f.put({ roles: [{ role_id: 'dev', harness_ref: { id: 'codex' }, model_profile_ref: { model_id: 'm-anth' } }] }), 'harness_model_api_unsupported', 'roles.dev.model_profile_ref.api');
  const codexSaved = await f.put({ roles: [{ role_id: 'dev', harness_ref: { id: 'codex' }, model_profile_ref: { model_id: 'm_codex' } }] });
  assert.equal(codexSaved.roles.find(r => r.role_id === 'dev').model_profile_ref.api, 'openai-responses');

  // 2. Claude Code rejects openai-responses and openai-chat-completions, accepts anthropic-messages.
  await rejects(() => f.put({ roles: [{ role_id: 'reviewer', harness_ref: { id: 'claude_code' }, model_profile_ref: { model_id: 'm_codex' } }] }), 'harness_model_api_unsupported', 'roles.reviewer.model_profile_ref.api');
  const claudeSaved = await f.put({ roles: [{ role_id: 'reviewer', harness_ref: { id: 'claude_code' }, model_profile_ref: { model_id: 'm-anth' } }] });
  assert.equal(claudeSaved.roles.find(r => r.role_id === 'reviewer').model_profile_ref.api, 'anthropic-messages');

  // 3. Pi accepts all 3 protocols.
  for (const [modelId, expectedApi] of [['m', 'openai-chat-completions'], ['m_codex', 'openai-responses'], ['m-anth', 'anthropic-messages']]) {
    const saved = await f.put({ roles: [{ role_id: 'test', harness_ref: { id: 'pi' }, model_profile_ref: { model_id: modelId } }] });
    assert.equal(saved.roles.find(r => r.role_id === 'test').model_profile_ref.api, expectedApi);
  }

  // 4. local_config is completely orthogonal to platform model protocol (succeeds even when project default is chat-completions).
  const localSaved = await f.put({ roles: [{ role_id: 'dev', harness_ref: { id: 'codex', model_source: 'local_config' }, model_profile_ref: null }] });
  assert.equal(localSaved.roles.find(r => r.role_id === 'dev').harness_ref.model_source, 'local_config');
  const resolved = await resolveRole(f.s, 'r', 'dev', 'task.request');
  assert.equal(resolved.snapshot.model.source, 'local_config');

  // 5. GET /api/repositories/r/roles exposes model protocol & backend supported_model_apis.
  const view = await roleApi(f.s, admin, 'GET', rolesUrl, {});
  assert.equal(view.models.find(m => m.id === 'm_codex').protocol.interface_type, 'openai-responses');
  assert.equal(view.models.find(m => m.id === 'm-anth').protocol.interface_type, 'anthropic-messages');
  assert.deepEqual(view.backends.find(b => b.id === 'codex').supported_model_apis, ['openai-responses']);
  assert.deepEqual(view.backends.find(b => b.id === 'claude_code').supported_model_apis, ['anthropic-messages']);
  assert.deepEqual(view.backends.find(b => b.id === 'pi').supported_model_apis, ['openai-chat-completions', 'openai-responses', 'anthropic-messages']);
});

test('#1358 legacy stored cross-protocol roles surface harness_model_api_unsupported on resolveRole and preview API', async t => {
  const f = await fixture(t, () => call('finish', { summary: 'ok' }));
  await seed(f.s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m-anth','r','http://127.0.0.1:1/v1/messages','claude-sonnet-4-5',?,'now')", f.s.secrets.seal({ value: 'k' }, 'model:m-anth'));

  // Capture a valid profile_hash for chat-completions model `m`, plus valid Codex/Claude Code harness refs.
  const base = await f.put({
    roles: [
      { role_id: 'test', harness_ref: { id: 'pi' }, model_profile_ref: { model_id: 'm' } },
      { role_id: 'dev', harness_ref: { id: 'codex' }, model_profile_ref: { model_id: 'm_codex' } },
      { role_id: 'reviewer', harness_ref: { id: 'claude_code' }, model_profile_ref: { model_id: 'm-anth' } },
      { role_id: 'ux', harness_ref: { id: 'codex', model_source: 'local_config' }, model_profile_ref: null },
    ],
  });
  const chatProfileRef = base.roles.find(r => r.role_id === 'test').model_profile_ref;

  // Simulate a legacy saved configuration persisted before #1358:
  // - dev (codex) explicitly bound to chat-completions model `m`
  // - reviewer (claude_code) inheriting project default `m` (chat-completions)
  // - ux (codex local_config) stays completely orthogonal and previewable
  const legacySaved = {
    ...base,
    roles: base.roles.map(r => {
      if (r.role_id === 'dev') return { ...r, model_profile_ref: chatProfileRef };
      if (r.role_id === 'reviewer') return { ...r, model_profile_ref: null };
      return r;
    }),
  };
  await seedRoleHead(f.s, 'r', legacySaved);
  await seed(f.s, "UPDATE role_config_revisions SET config=? WHERE repository_id='r' AND revision=?", JSON.stringify(legacySaved), base.revision);

  // Direct resolveRole (preview mode, persist: false) rejects both incompatible roles with harness_model_api_unsupported.
  await assert.rejects(
    () => resolveRole(f.s, 'r', 'dev', 'task.request', { persist: false }),
    err => err instanceof TaskError && err.code === 'harness_model_api_unsupported' && /openai-chat-completions/.test(err.detail),
  );
  await assert.rejects(
    () => resolveRole(f.s, 'r', 'reviewer', 'task.request', { persist: false }),
    err => err instanceof TaskError && err.code === 'harness_model_api_unsupported' && /openai-chat-completions/.test(err.detail),
  );
  const uxResolved = await resolveRole(f.s, 'r', 'ux', 'task.request', { persist: false });
  assert.equal(uxResolved.snapshot.model.source, 'local_config');

  // Role configuration GET preview API surfaces harness_model_api_unsupported without breaking the rest of the preview.
  const view = await roleApi(f.s, admin, 'GET', rolesUrl, {});
  const devPreview = view.preview.find(entry => entry.role === 'dev');
  const reviewerPreview = view.preview.find(entry => entry.role === 'reviewer');
  const uxPreview = view.preview.find(entry => entry.role === 'ux');
  assert.equal(devPreview.error, 'harness_model_api_unsupported');
  assert.match(devPreview.detail || '', /openai-chat-completions/);
  assert.equal(reviewerPreview.error, 'harness_model_api_unsupported');
  assert.match(reviewerPreview.detail || '', /openai-chat-completions/);
  assert.equal(uxPreview.error, undefined);
  assert.equal(uxPreview.model.source, 'local_config');
});
