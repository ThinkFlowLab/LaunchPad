import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRecords } from '../../dist/tasks/service.js';
import { roleApi } from '../../dist/roles/api.js';
import { Redactor } from '../../dist/agent/common.js';
import { fixtureStore } from './database-fixture.mjs';
import { seed } from './store.mjs';
import './scripted-driver.mjs';
import { copyGet } from './identity-copies.mjs';

export const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } } });
export const call = (name, args, id = 'c' + randomBytes(3).toString('hex')) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
export const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
export const rolesUrl = new URL('http://local/api/repositories/r/roles');
export const results = messages => messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
export const isController = body => body.tools?.some(tool => tool.function.name === 'delegate_role');

/** One project r with its own models m (default), m2 and m3, another project with model other, and a running task t. */
export async function fixture(t, handler) {
  const dbDir = mkdtempSync(join(tmpdir(), 'roles-v2-db-'));
  const s = await fixtureStore(join(dbDir, 'control.sqlite'), randomBytes(32), { readWorkers: 0 }), requests = [];
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/OpenToday','o','a')"); await seed(s, "INSERT INTO repositories VALUES('other','private/other','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES('t','r','task.request','running','implement fixture','{}',1,1)");
  const records = new TaskRecords(s); await records.contract('t', { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
  const server = createServer(async (req, res) => {
    try { let raw = ''; for await (const c of req) raw += c; const body = JSON.parse(raw); requests.push(body); const message = await handler(body, requests.length); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }] })); }
    catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  for (const [id, repo, name, mUrl] of [['m', 'r', 'fixture', url], ['m2', 'r', 'reviewer-model', url], ['m_codex', 'r', 'codex-model', url + '/responses'], ['m3', 'r', 'workflow-model', url], ['other', 'other', 'private-model', url]])
    await seed(s, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', id, repo, mUrl, name, s.secrets.seal({ value: 'fixture-private-value-' + id }, 'model:' + id), 'now');
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await s.closeAsync();
    rmSync(dbDir, { recursive: true, force: true });
  });
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  // These scenarios run their workers on the in-process scripted driver; new-backend defaults have separate coverage.
  const put = async body => {
    const given = body.roles ?? [], ids = ['dev', 'test', 'reviewer', 'ux', 'qa'];
    const roles = [...ids.map(role_id => ({ role_id, harness_ref: { id: 'scripted' }, ...given.find(r => r.role_id === role_id) })), ...given.filter(r => !ids.includes(r.role_id))];
    return (await roleApi(s, admin, 'PUT', rolesUrl, { expected_revision: (await roleApi(s, admin, 'GET', rolesUrl, {})).revision, enabled: true, ...body, roles })).configuration;
  };
  return { s, records, task, requests, put, spec: { store: s, task, redactor: new Redactor(), guard: async () => {}, system: 'Task execution', prompt: '{}', tools: [tool('finish')], finish: { name: 'finish', validate: v => v }, maxTurns: 8 } };
}

export const rejects = (fn, code, field) => assert.rejects(fn, e => { assert.equal(e.code, code); if (field) assert.equal(e.field, field); return true; });
