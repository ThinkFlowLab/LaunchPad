import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { roleTaskCaller } from '../../../../dist/tasks/management.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { observeMeasurements } from '../../../../dist/db/query-stats.js';
import { server as github } from '../../../fixtures/agent-server.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// What a guard check and a model request cost in database statements (design/postgresql W2 §4.3): a role run of a few
// turns through the engine, with every guard check and model request measured (src/db/query-stats.ts).

const turns = 6;

test('a running role\'s guard checks and model requests read the guard state from memory', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-queries-')), store = await openStore(':memory:', Buffer.alloc(32, 5)), manager = new LocalManager('101', root);
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  github.listen(0, '127.0.0.1'); await once(github, 'listening');
  t.after(() => new Promise(r => { github.close(r); github.closeAllConnections(); }));
  const gh = 'http://127.0.0.1:' + github.address().port;
  await fetch(gh + '/fixture/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ github_token: 'fixture-task-token' }) });
  let requests = 0;
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); requests++;
    const names = body.tools.map(tool => tool.function.name), done = body.messages.filter(m => m.role === 'tool').length;
    const accepting = names.includes('submit_acceptance');
    // The role reads its task a few times before it reports, so the run has several turns and guard checks.
    const [name, args] = accepting ? ['submit_acceptance', { outcome: 'pass', reason: 'Inspected the report', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true }]
      : done < turns - 1 ? ['read_managed_task', {}] : ['submit_report', { summary: 'Report', artifacts: [], evidence: [], unknowns: [] }];
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call-' + requests, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  }); model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-task-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101',?,'fixture',?,'now')", 'http://127.0.0.1:' + model.address().port + '/v1', store.secrets.seal({ value: 'fixture-model-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,0)");
  await roleApi(store, { id: 'operator', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'), {
    expected_revision: 0, enabled: false, roles: [
      { role_id: 'reviewer', harness_ref: { id: 'scripted' }, permissions: { task_management: 'write', delegation: 'deny' } },
      { role_id: 'qa', harness_ref: { id: 'scripted' } }
    ]
  });
  const source = (await roleTaskCaller(store, '101', 'reviewer', { conversation_id: 'chat', source_message: 'incoming-1', guard() {} }));
  const { id } = await new TaskCommands(store).tool(source, 'create_task', { request: 'Produce a bounded report', criteria: ['Return the report'] });
  await seed(store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(store, "INSERT INTO task_claims VALUES(?,'101','claim','now')", id);
  const measured = [];
  const stop = observeMeasurements(measurement => measured.push(measurement));
  try { await new TaskEngine(store, manager, gh + '/github').run(id, 'claim'); } finally { stop(); }
  assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?', id).status, 'completed');
  const summary = Object.fromEntries(['task_guard', 'role_guard', 'model_request'].map(kind => {
    const calls = measured.filter(m => m.kind === kind);
    const total = calls.reduce((n, m) => n + m.pg, 0);
    return [kind, { calls: calls.length, pg: { mean: +(total / calls.length).toFixed(2), max: Math.max(...calls.map(m => m.pg)) } }];
  }));
  t.diagnostic(JSON.stringify(summary));
  // A check reads only when something it keeps changed (the first check, a write of the task); the role guard includes the
  // task guard. Before, a task guard sent 3 PostgreSQL and 7 SQLite statements, a role guard 9 and 10, a model request 31 and 49.
  for (const kind of ['task_guard', 'role_guard']) {
    assert.ok(summary[kind].calls >= turns, kind);
    assert.ok(summary[kind].pg.mean < 0.5, `${kind}: ${JSON.stringify(summary[kind])}`);
  }
  // A model request writes its ledger row in PostgreSQL (begin, request and response refs, finish: one statement each, the
  // finish after reading the row's prices), then records the timeline row in one transaction (begin, lock, insert, commit).
  // Before it, one statement reads the model the request may use and whether its task row exists.
  assert.equal(summary.model_request.calls, requests);
  assert.ok(summary.model_request.pg.max <= 14, JSON.stringify(summary.model_request));
});
