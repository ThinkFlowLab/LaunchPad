import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';
import { MAX_CHECKPOINT_RESTORE_ATTEMPTS, checkpoint } from '../../../../dist/tasks/checkpoint.js';
import { server as github } from '../../../fixtures/agent-server.mjs';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { pinLegacyTaskConfiguration, randomWorkspaceId } from '../../../fixtures/helpers.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const passVerdict = {
  outcome: 'pass',
  reason: 'Verified clean fallback delivery',
  gaps: [],
  residuals: [],
  core_complete: true,
  required_evidence_complete: true,
  acceptable_risk: true,
};

const call = (name, args, id) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

async function setupEngineFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bot-ckpt-engine-'));
  const store = await openStore(':memory:', randomBytes(32));
  const manager = new LocalManager('101', root);
  await manager.call('PUT', '/v1/projects/101');
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  const gh = 'http://127.0.0.1:' + github.address().port;
  await fetch(gh + '/fixture/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ github_token: 'fixture-github-token' }),
  });

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const b of req) raw += b;
    const body = JSON.parse(raw);
    const messages = body.messages;
    const send = message => replyChatCompletion(res, message, { stream: Boolean(body.stream) });
    const names = messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => c.function.name);
    if (messages[0].content.includes('independent delivery acceptance evaluator')) {
      return send({ role: 'assistant', content: JSON.stringify(passVerdict) });
    }
    if (body.tools?.some(tool => tool.function.name === 'delegate_role')) {
      const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'));
      const input = messages.filter(m => m.role === 'user').map(m => { try { return JSON.parse(m.content); } catch { return null; } }).findLast(v => v?.task_ref);
      const ref = turn.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } }).find(r => r.result_ref)?.result_ref;
      const read = turn.some(m => m.tool_calls?.some(c => c.function.name === 'read_task_record'));
      return send(!ref
        ? call('delegate_role', { role: 'dev', purpose: 'Write report from clean baseline', refs: [input.task_ref] }, 'delegate')
        : !read
          ? call('read_task_record', { ref }, 'read-result')
          : call('nominate_delivery', { result_ref: ref }, 'nominate'));
    }
    if (!names.includes('write_file')) {
      return send(call('write_file', { path: 'report.md', content: 'Rebuilt cleanly from head_sha.' }, 'write'));
    }
    return send(call('submit_delivery', { summary: 'Delivered cleanly after checkpoint fallback', artifacts: [{ path: 'report.md', description: 'Clean report' }], evidence: [], unknowns: [] }, 'submit'));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');

  await seed(store, 'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)', 'a', 'fixture', 'bot_account', null, store.secrets.seal({ token: 'fixture-github-token' }, 'account:a'), 'now');
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  await scriptedRoles(store, '101');
  await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', 'http://127.0.0.1:' + model.address().port + '/v1', 'fixture', store.secrets.seal({ value: 'fixture-model-token' }, 'model:m'), 'now');
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");

  const engine = new TaskEngine(store, manager, gh + '/github');
  t.after(async () => {
    await engine.close();
    await manager.recover();
    await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); });
    await new Promise(resolve => { github.close(resolve); github.closeAllConnections(); });
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store, manager, engine, gh };
}

test('TaskEngine automatically drops a permanently missing checkpoint, runs from clean head_sha, and completes without waiting_environment loop', async t => {
  const { root, store, manager, engine, gh } = await setupEngineFixture(t);
  const taskId = randomBytes(24).toString('hex');
  const oldWs = randomWorkspaceId();
  const refRes = await fetch(gh + '/github/repos/fixture/project-101/git/ref/heads/trunk', {
    headers: { authorization: 'Bearer fixture-github-token' },
  });
  const baseSha = (await refRes.json()).object.sha;
  assert.match(baseSha, /^[a-f0-9]{40}$/);
  const contract = { goal: 'Write report cleanly', scope: ['report'], criteria: ['Report exists'], endpoint: 'report', source: 'request' };

  // Create an old workspace and save a real checkpoint on it
  const execOld = request => manager.call('POST', '/v1/projects/101/execute', {
    operation_id: randomBytes(24).toString('hex'),
    generation: 1,
    request: { workspace_id: oldWs, ...request },
  });
  await execOld({ type: 'workspace_init' });
  await execOld({ type: 'workspace_command', command: "git init -q && printf 'stale' > stale.txt && git add stale.txt && git -c user.name=Test -c user.email=test@example.invalid commit -qm init", timeout_ms: 10000 });

  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES(?,'101','task.request','running','model','fallback test',?,?,1,?,'init-claim')",
    taskId, JSON.stringify({ request: 'Write clean report', contract, snapshot_sha: baseSha }), oldWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES(?,'101','init-claim','now')", taskId);
  await new TaskRecords(store).contract(taskId, { ...contract, completeness: 'explicit' });
  await authorizeKnowledgeTask(store, taskId);

  const oldTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const oldSpace = new Workspace(store, manager, oldTask, new Redactor(), async () => {}, () => {});
  const saved = await checkpoint(store, oldTask, oldSpace);
  assert.ok(saved?.sha);

  // Delete the old source workspace directory on disk (simulating workspace cleanup / container reset)
  rmSync(join(root, 'tasks', oldWs), { recursive: true, force: true });

  // Place task into waiting_environment / checkpoint_unavailable with fresh prepare state
  await seed(store, 'DELETE FROM task_claims WHERE task_id=?', taskId);
  await seed(store, "UPDATE tasks SET status='waiting_environment',error_code='checkpoint_unavailable',phase='prepare',workspace_id=NULL,generation=NULL,head_sha=NULL,claim_token=NULL,next_run_at=0,attempt=attempt+1 WHERE id=?",
    taskId,
  );
  await pinLegacyTaskConfiguration(store, taskId);

  // One engine tick must recover from missing checkpoint, run cleanly from head_sha, and finish completed
  await engine.tick();
  await Promise.all(engine.active.values());

  const finalTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(finalTask.status, 'completed', JSON.stringify(copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', taskId)));
  assert.equal(JSON.parse(finalTask.input).recovery, undefined, 'cleared recovery must stay cleared and not be resurrected by later input updates');
  const notRestored = copyGet(store, "SELECT data FROM task_history WHERE task_id=? AND type='checkpoint_not_restored'", taskId);
  assert.ok(notRestored);
  assert.equal(JSON.parse(notRestored.data).reason, 'checkpoint_source_missing');
  const logs = copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', taskId).map(r => JSON.parse(r.content));
  assert.ok(logs.some(l => l.type === 'checkpoint_fallback' && l.reason === 'checkpoint_source_missing'));
  assert.equal(logs.filter(l => l.type === 'fault' && l.code === 'checkpoint_unavailable').length, 0);
});

test('TaskEngine converges a legacy follow-up task with permanently missing parent workspace to failed without infinite retries', async t => {
  const { store, engine, gh } = await setupEngineFixture(t);
  const parentId = randomBytes(24).toString('hex');
  const childId = randomBytes(24).toString('hex');
  const missingParentWs = randomWorkspaceId();
  const refRes = await fetch(gh + '/github/repos/fixture/project-101/git/ref/heads/trunk', {
    headers: { authorization: 'Bearer fixture-github-token' },
  });
  const baseSha = (await refRes.json()).object.sha;
  assert.match(baseSha, /^[a-f0-9]{40}$/);
  const localSha = '2222222222222222222222222222222222222222';
  const treeSha = '3333333333333333333333333333333333333333';

  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha) VALUES(?,'101','task.request','running','model','parent','{}',?,1,?)",
    parentId, missingParentWs, baseSha,
  );
  const records = new TaskRecords(store);
  await records.contract(parentId, { goal: 'Parent goal', scope: ['report'], criteria: ['Done'], endpoint: 'report', source: 'request' });
  const parentCand = await records.submit(
    parentId,
    [{ kind: 'code', reference: `task:${parentId}:candidate`, version: treeSha, content: { local_sha: localSha, tree_sha: treeSha, base_sha: baseSha } }],
    [],
    { summary: 'Unpushed local candidate' },
  );
  await seed(store, "UPDATE tasks SET status='completed',phase='done' WHERE id=?", parentId);

  const childContract = {
    goal: 'Follow-up depending on unpushed parent artifact',
    scope: ['report'],
    criteria: ['Extend parent report'],
    endpoint: 'artifact',
    completeness: 'inherited',
    source: { parent_task: parentId, candidate_id: parentCand.id, residual: 'follow-1' },
  };
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,source_task_id,next_run_at) VALUES(?,'101','task.request','queued','prepare','child followup',?,?,0)",
    childId, JSON.stringify({ request: 'Extend parent', contract: childContract }), parentId,
  );
  await seed(store, 'UPDATE task_records SET contract=? WHERE task_id=?', JSON.stringify(childContract), childId);
  await seed(store, 'INSERT INTO task_followups VALUES(?,?,?,?)', parentId, parentCand.id, 'follow-1', childId);
  await authorizeKnowledgeTask(store, childId);
  await pinLegacyTaskConfiguration(store, childId);

  await engine.tick();
  await Promise.all(engine.active.values());

  const failedChild = copyGet(store, 'SELECT * FROM tasks WHERE id=?', childId);
  assert.equal(failedChild.status, 'failed');
  assert.equal(failedChild.error_code, 'inherited_artifact_unavailable');
  const hist = copyGet(store, "SELECT data FROM task_history WHERE task_id=? AND type='inherited_artifact_not_restored'", childId);
  assert.ok(hist);
  assert.equal(JSON.parse(hist.data).reason, 'checkpoint_source_missing');

  // Subsequent ticks MUST NOT re-claim or retry this failed task
  await seed(store, 'UPDATE tasks SET next_run_at=0 WHERE id=?', childId);
  await engine.tick();
  assert.equal(engine.active.size, 0, 'converged failed follow-up must not be re-claimed by TaskEngine');
  assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?', childId).status, 'failed');
});

test('TaskEngine bounds transient workspace_restore manager_unavailable retries and falls back cleanly on exhaustion', async t => {
  const { store, manager, engine, gh } = await setupEngineFixture(t);
  const taskId = randomBytes(24).toString('hex');
  const oldWs = randomWorkspaceId();
  const refRes = await fetch(gh + '/github/repos/fixture/project-101/git/ref/heads/trunk', {
    headers: { authorization: 'Bearer fixture-github-token' },
  });
  const baseSha = (await refRes.json()).object.sha;
  const contract = { goal: 'Write report after transient outage', scope: ['report'], criteria: ['Report exists'], endpoint: 'report', source: 'request' };

  const execOld = request => manager.call('POST', '/v1/projects/101/execute', {
    operation_id: randomBytes(24).toString('hex'),
    generation: 1,
    request: { workspace_id: oldWs, ...request },
  });
  await execOld({ type: 'workspace_init' });
  await execOld({ type: 'workspace_command', command: "git init -q && printf 'v1' > stale.txt && git add stale.txt && git -c user.name=Test -c user.email=test@example.invalid commit -qm init", timeout_ms: 10000 });

  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES(?,'101','task.request','running','model','transient fallback test',?,?,1,?,'init-claim')",
    taskId, JSON.stringify({ request: 'Write clean report', contract, snapshot_sha: baseSha }), oldWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES(?,'101','init-claim','now')", taskId);
  await new TaskRecords(store).contract(taskId, { ...contract, completeness: 'explicit' });
  await authorizeKnowledgeTask(store, taskId);

  const oldTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const oldSpace = new Workspace(store, manager, oldTask, new Redactor(), async () => {}, () => {});
  const saved = await checkpoint(store, oldTask, oldSpace);
  assert.ok(saved?.sha);

  await seed(store, 'DELETE FROM task_claims WHERE task_id=?', taskId);
  await seed(store, "UPDATE tasks SET status='queued',phase='prepare',workspace_id=NULL,generation=NULL,head_sha=NULL,claim_token=NULL,next_run_at=0,attempt=attempt+1 WHERE id=?",
    taskId,
  );
  await pinLegacyTaskConfiguration(store, taskId);

  // Intercept only workspace_restore with transient manager_unavailable
  let restoreCalls = 0;
  const origCall = manager.call.bind(manager);
  manager.call = async (method, path, body, timeoutMs) => {
    if (method === 'POST' && path.endsWith('/execute') && body?.request?.type === 'workspace_restore') {
      restoreCalls++;
      throw new HttpError(503, 'manager_unavailable');
    }
    return origCall(method, path, body, timeoutMs);
  };

  for (let i = 1; i < MAX_CHECKPOINT_RESTORE_ATTEMPTS; i++) {
    await seed(store, 'UPDATE tasks SET next_run_at=0 WHERE id=?', taskId);
    await engine.tick();
    await Promise.all(engine.active.values());
    const waiting = copyGet(store, 'SELECT status,error_code,input FROM tasks WHERE id=?', taskId);
    assert.equal(waiting.status, 'waiting_environment');
    assert.equal(waiting.error_code, 'checkpoint_unavailable');
    assert.equal(JSON.parse(waiting.input).recovery.restore_failures, i);
  }

  // Final attempt hits cap, clears recovery, and completes cleanly from head_sha
  await seed(store, 'UPDATE tasks SET next_run_at=0 WHERE id=?', taskId);
  await engine.tick();
  await Promise.all(engine.active.values());

  const done = copyGet(store, 'SELECT status,input FROM tasks WHERE id=?', taskId);
  assert.equal(done.status, 'completed', JSON.stringify(copyAll(store, 'SELECT content FROM task_logs WHERE task_id=?', taskId)));
  assert.equal(restoreCalls, MAX_CHECKPOINT_RESTORE_ATTEMPTS);
  assert.equal(JSON.parse(done.input).recovery, undefined);
  const notRestored = copyGet(store, "SELECT data FROM task_history WHERE task_id=? AND type='checkpoint_not_restored'", taskId);
  assert.equal(JSON.parse(notRestored.data).reason, 'checkpoint_restore_exhausted');
});
