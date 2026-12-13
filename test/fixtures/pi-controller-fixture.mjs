import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRecords } from '../../dist/tasks/service.js';
import { roleApi } from '../../dist/roles/api.js';
import { Redactor, stop } from '../../dist/agent/common.js';
import { Workspace } from '../../dist/agent/workspace.js';
import { LocalManager } from '../../dist/projects/local-manager.js';
import { fixtureStore } from './database-fixture.mjs';
import { seed as seedTable } from './store.mjs';
import { authorizeKnowledgeTask } from './knowledge-fixture.mjs';
import { replyChatCompletion } from './openai-sse.mjs';
import './scripted-driver.mjs';
import { copyGet } from './identity-copies.mjs';

export async function createPiTestStore(root) {
  return await fixtureStore(join(root, 'control.sqlite'), randomBytes(32), { readWorkers: 0 });
}

// The real Pi SDK (runner/node_modules) in a real runner workspace, driven by the control plane through the task mailbox.
// CI installs the runner dependencies and sets BOT_REQUIRE_PI=1, so a missing SDK fails there instead of skipping.
export const sdk = existsSync('runner/node_modules/@earendil-works/pi-coding-agent/package.json');
export const skip = !sdk && process.env.BOT_REQUIRE_PI !== '1' ? 'Pi SDK not installed: npm ci --prefix runner --omit=dev --ignore-scripts' : false;
export const text = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : '';
export const results = messages => messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(text(m.content)); } catch { return { raw: text(m.content) }; } });
export const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

export async function entryFixture(t, kind, respond, controlled = false) {
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-entry-')), store = await fixtureStore(join(root, 'control.sqlite'), randomBytes(32), { readWorkers: 0 }), manager = new LocalManager('101', root), bodies = [], logs = [];
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    replyChatCompletion(res, respond(body), { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); await store.closeAsync(); rmSync(root, { recursive: true, force: true }); });
  await seedTable(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); await seedTable(store, "INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  await seedTable(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'entry-fixture-key' }, 'model:m'), 'now');
  await seedTable(store, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  await seedTable(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', kind, 'running', 'Validate entry submission', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  await new TaskRecords(store).contract('t', { goal: 'Inspect supplied facts', scope: ['report'], criteria: ['Valid factual report'], endpoint: 'report' });
  if (controlled) {
    await authorizeKnowledgeTask(store);
    await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
      { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'scripted' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  } else {
    await authorizeKnowledgeTask(store);
    await roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
      { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  }
  // Recording a new contract invalidates the old workspace; the engine allocates its replacement afterwards.
  await seedTable(store, "UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  const initialized = await workspace.call('init', { type: 'workspace_init' });
  assert.equal(initialized.initialized, true);
  return { store, task, workspace, redactor, guard, bodies, logs, root };
}

export const finishReviewTool = {
  type: 'function',
  function: {
    name: 'finish_review',
    description: 'Submit the validated review.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' }, findings: { type: 'array', items: { type: 'object' } } },
      required: ['summary', 'findings'],
      additionalProperties: true,
    },
  },
};
export const validateReviewSubmission = value => {
  if (!value || typeof value.summary !== 'string' || value.summary.length > 16000) stop('model_review_invalid', 'retry_wait', 'summary exceeds 16000 characters');
  if (Array.isArray(value.findings) && value.findings.some(f => f?.format === 'inline' && !Number.isSafeInteger(f?.line))) stop('model_review_invalid', 'retry_wait', 'inline finding line must be an integer');
  return value;
};

